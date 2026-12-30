import { createHmac, timingSafeEqual } from 'node:crypto';

import { Inject, Injectable, Logger, Optional, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import {
  AccountNameResolver,
  AuthenticatedUser,
  FeatureFlagReader,
  Role as PlatformRole,
  assertDepotAccess,
  depotScopeIds,
  isDepotScoped,
  money,
  ownerCan,
  recordAuditEvent,
} from '@hydromart/platform';

import {
  CashShortError,
  CodDisabledError,
  GatewayUnavailableError,
  InvalidPaymentTransitionError,
  InvalidWebhookSignatureError,
  OrderNotPayableError,
  PaymentAlreadyExistsError,
  PaymentAmountMismatchError,
  PaymentOrderNotYoursError,
  PaymentNotFoundError,
  InvalidRefundAmountError,
  PartialRefundOnCancelledOrderError,
  PaymentNotRefundableError,
  PickupCashAtCounterError,
  RefundNotPendingError,
  RefundSelfApprovalError,
  CourierDepositUnreadableError,
  RefundAwaitingCourierDepositError,
  RefundOnCancelledOrderError,
  RefundOrderUnreadableError,
  WhatsAppOrderUnreadableError,
  TrackedOrderNotPayableError,
  TrackedOrderPaidError,
  TrackedOrderRefundedError,
  TrackedPaymentChangedError,
} from '../../domain/errors';
import {
  EXPIRABLE_PENDING_METHODS,
  PaymentMethod,
  PaymentStatus,
  REFUND_PROMISE_WORKING_DAYS,
  RefundApproval,
  addWorkingDays,
  canTransition,
  computeChange,
  isOnlineMethod,
  isRefundable,
  isWebhookFresh,
  webhookSigningPayload,
  BUSINESS_TZ,
} from '../../domain/payment';
import { PaymentConfigService } from '../../config/payment-config.service';
import { Page, buildPage } from '../pagination';
import {
  CashCollectedSummary,
  OrderCashRow,
  CreatePaymentData,
  DateRange,
  PaymentRecord,
  MoneyKind,
  MoneyOrderRow,
  PaymentRepository,
  PaymentStatusPatch,
  UnsettledMethodAggregate,
} from '../ports/payment.repository';
import { PaymentGatewayPort } from '../ports/payment-gateway.port';
import {
  OrderCoordinationPort,
  TrackedOrder,
  UnknownOrdersError,
} from '../ports/order-coordination.port';
import { CASHIER_SHIFT_PORT, CashierShiftPort } from '../ports/cashier-shift.port';
import { PAYMENT_TOKENS } from '../tokens';
import { CourierDepositPort } from '../ports/courier-deposit.port';
import { RefundAlertPort } from '../ports/refund-alert.port';

/**
 * `UnsettledMethodAggregate` widened by exactly one member for the revenue-by-method
 * export: 'OTHER' is where a historical row's payment method normalised to (see
 * order-service's `normalizeMethod`) when it matched none of the five real methods.
 * Deliberately NOT added to the domain `PaymentMethod` enum — that enum also drives
 * what a customer may select at checkout, and 'OTHER' is not a real payment method.
 */
export type RevenueMethodRow = { method: PaymentMethod | 'OTHER'; amount: number; count: number };

export interface InitiatePaymentInput {
  orderId: string;
  method: PaymentMethod;
  amount: number;
  /** Counter sale: the buyer is at the depot, so no courier hands anything over. */
  atCounter?: boolean;
  /**
   * PAY-4: this payment is being rung up BY staff FOR somebody else.
   *
   * The ownership check exists because a customer could open a payment against any order
   * id at all. A cashier legitimately opens one against a buyer's order, and their right
   * to do it is the `paymentSettle` capability on the staff route — not ownership. Set only
   * by that route; a customer body cannot reach it (the DTO has no such field).
   */
  staffFor?: boolean;
  /**
   * The staff member ringing it up, set with `staffFor` and only by the staff route. `paymentSettle`
   * is a capability, not a right over every order: the order has to belong to a depot this caller
   * may act on. Left unset (an internal caller) the check does not apply.
   */
  staffActor?: AuthenticatedUser;
  /** Depot whose drawer takes the money. Counter sales only. */
  depotId?: string | null;
  /**
   * C2: the cashier's own bearer, used SERVER-side to look up which drawer they have open.
   * Never the shift id itself — a body that could name the shift could name somebody
   * else's, and this column exists precisely so the cash is answerable to a named person.
   */
  authorization?: string;
}

export interface ListPaymentsInput {
  orderId?: string;
  status?: PaymentStatus;
  page?: number;
  limit?: number;
  /** Keyset cursor from the previous page's `nextCursor` (audit Q-16). */
  cursor?: string;
}

/** Provider webhook event mapped to a settlement outcome. */
export type WebhookEvent = 'PAID' | 'FAILED';

/**
 * K2.2 — one run of the stale-payment sweep, in the shape J7 gave every sweep.
 *
 * `ok` is false only when the round failed at something and expired nothing;
 * `scripts/scheduler/sweep.sh` reads it and withholds the scheduler heartbeat.
 */
export interface PaymentExpirySweepResult {
  expired: number;
  failed: number;
  ok: boolean;
}

/** The unconfirmed-order round; `ok` follows the same rule as the expiry's. */
export interface PaymentUnconfirmedSweepResult {
  flagged: number;
  failed: number;
  /** PAID payments found on a cancelled/voided order and handed to the refund path. */
  reconciled: number;
  ok: boolean;
}

/** The pending-payment reminder round; `ok` follows the same rule as the expiry's. */
export interface PaymentReminderSweepResult {
  reminded: number;
  failed: number;
  ok: boolean;
}

export interface WebhookPayload {
  reference: string;
  event: WebhookEvent;
  /** Epoch milliseconds when the provider signed it — inside the HMAC, so it cannot be
   *  edited to refresh a captured request (Q-15). */
  timestamp: number;
  signature: string;
}

/**
 * auth-service's by-ids route takes v4 UUIDs only and refuses the whole batch for one other
 * value, and a refund can be filed by a system name ('order-service'), not an account.
 */
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A refund-queue row plus the order's human-readable number (§G-3). */
export type RefundQueueRow = PaymentRecord & {
  orderNumber: string | null;
  /** Who filed the refund, by name; null for a system request or when auth-service is silent. */
  refundRequestedByName: string | null;
  /**
   * CA-2-34: the order's status, or null when order-service could not be read.
   *
   * `CANCELLED` means the refusal button must not be drawn — a cancelled order that was
   * paid gets its money back. `null` means the same thing for a different reason: we
   * cannot prove it was not cancelled, and the server will refuse on exactly that basis.
   */
  orderStatus: string | null;
};

/**
 * How long unsettled money has waited, in the buckets the finance heatmap shows. They live HERE
 * so the screen cannot invent its own boundaries: `maxDays` is the oldest age (in WIB calendar
 * days) a payment may have and still belong to the bucket; the last one is open-ended.
 */
const AGING_BUCKETS: readonly { label: string; maxDays: number }[] = [
  { label: '0-1', maxDays: 1 },
  { label: '2-3', maxDays: 3 },
  { label: '4-7', maxDays: 7 },
  { label: '8+', maxDays: Number.POSITIVE_INFINITY },
];
/** HD-4: where a tracking-link receipt goes. `payment` null = a cancelled order with no live payment. */
export interface TrackedProofTarget {
  payment: PaymentRecord | null;
  cancelled: boolean;
}

/** HD-4: the audit actor of a receipt sent from a tracking link, which has no signed-in user. */
const TRACKING_LINK_ACTOR = 'tracking-link';

/** One row of {@link PaymentService.moneyByDepot}. */
export interface MoneyDepotRow {
  depotId: string;
  channel: 'counter' | 'delivery';
  method: PaymentMethod;
  /** Pending only: the age bucket label ('0-1', '2-3', '4-7', '8+'). */
  age?: string;
  /** Refunded only: the order the refund belongs to. */
  orderId?: string;
  amountIdr: number;
  count: number;
}

export const UNSETTLED_AGING_BUCKETS: readonly string[] = AGING_BUCKETS.map((b) => b.label);

/** Unsettled money by method and age. `amounts[i]` and `counts[i]` belong to `buckets[i]`. */
export interface UnsettledAging {
  asOf: string;
  buckets: string[];
  rows: { method: PaymentMethod; amounts: number[]; counts: number[] }[];
}

/** F-019: one payment as its payer gets it in a PDP export. */
export type PersonPaymentExport = Pick<
  PaymentRecord,
  | 'orderId'
  | 'method'
  | 'status'
  | 'amount'
  | 'reference'
  | 'paidAt'
  | 'refundedAt'
  | 'refundedAmount'
  | 'refundReason'
  | 'proofUrl'
  | 'createdAt'
>;

@Injectable()
export class PaymentService {
  /**
   * K2.9: how far back a queued COD may claim to have been collected.
   *
   * Matches the offline queue's own retention on the device — past that the job is dropped
   * there, so a `capturedAt` older than this did not come from a job that was waiting, it
   * came from a clock that is wrong.
   */
  private static readonly OFFLINE_CAPTURE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

  /** Clamp a claimed capture time into [now - window, now]; anything else yields now. */
  private static settledAt(capturedAt?: Date): Date {
    const now = new Date();
    if (!capturedAt || Number.isNaN(capturedAt.getTime())) return now;
    const ms = capturedAt.getTime();
    if (ms > now.getTime()) return now;
    if (now.getTime() - ms > PaymentService.OFFLINE_CAPTURE_WINDOW_MS) return now;
    return capturedAt;
  }

  /**
   * K2.2: rows per sweep tick. The backlog on a stack that never had this sweep is
   * unbounded by definition, so the first run must not try to walk all of it in one
   * request. Hourly at 500 clears a five-figure backlog in a day and steady state never
   * comes near it.
   */
  private static readonly EXPIRY_SWEEP_LIMIT = 500;
  /** How long a settled payment may sit beside an unconfirmed order before it is a problem. */
  private static readonly UNCONFIRMED_AFTER_MS = 30 * 60_000;
  /** How far back the reconciliation looks, so a first run does not walk all of history. */
  private static readonly UNCONFIRMED_LOOKBACK_MS = 48 * 3_600_000;
  private static readonly MAX_LIMIT = 100;
  private readonly logger = new Logger(PaymentService.name);

  constructor(
    @Inject(PAYMENT_TOKENS.PaymentRepository) private readonly payments: PaymentRepository,
    @Inject(PAYMENT_TOKENS.PaymentGateway) private readonly gateway: PaymentGatewayPort,
    @Inject(PAYMENT_TOKENS.OrderCoordination)
    private readonly orderCoordination: OrderCoordinationPort,
    private readonly config: PaymentConfigService,
    // C2: optional so a deployment that has not wired it keeps taking payments rather than
    // refusing them. Unwired means every counter payment stays unattributed, and the
    // reader's window rule still answers for it.
    @Optional()
    @Inject(CASHIER_SHIFT_PORT)
    private readonly cashierShift?: CashierShiftPort,
    // `payments.cash_on_delivery`: fail-open (the reader answers enabled when admin-service is
    // unreachable). Optional so an unwired deployment keeps taking cash.
    @Optional()
    @Inject(PAYMENT_TOKENS.FeatureFlags)
    private readonly flags?: FeatureFlagReader,
    // Flow 6b. Optional: without it a queued refund waits and nobody is woken, as before.
    @Optional()
    @Inject(PAYMENT_TOKENS.RefundAlert)
    private readonly refundAlert?: RefundAlertPort,
    // D1 follow-up. Optional: unwired = no deposit check, as before.
    @Optional()
    @Inject(PAYMENT_TOKENS.CourierDeposit)
    private readonly courierDeposit?: CourierDepositPort,
    // Names the person who filed a queued refund. Optional and fail-soft: no name, not no queue.
    @Optional()
    @Inject(PAYMENT_TOKENS.AccountNames)
    private readonly accountNames?: AccountNameResolver,
  ) {}

  /**
   * WhatsApp ordering: make sure a WhatsApp order has its active payment, and answer it.
   *
   * A cash order needs a PENDING CASH row, or the courier is never asked to collect and the
   * deposit counts Rp0; a QRIS order needs a PENDING QRIS row for the proof to land on.
   * order-service calls this when the order is placed, when a proof is uploaded and at the
   * accept gate, so a call that failed once is repaired by the next.
   *
   * An active row (PENDING or PAID) is returned as it is, whatever its method. Otherwise the
   * row is opened through `initiate` as an internal caller (`staffFor`, no actor): the buyer
   * and the total come from the ORDER, never from the body, the amount is still checked
   * against it, a CANCELLED/VOIDED order is refused, and no depot or till is named, so the
   * courier instruction is the delivery one. Two calls racing: the loser reads the winner.
   */
  async ensureForWhatsAppOrder(orderId: string, method: 'CASH' | 'QRIS'): Promise<PaymentRecord> {
    const active = await this.payments.findActiveByOrder(orderId);
    if (active) return active;
    const order = await this.orderCoordination.getOrderForPayment(orderId);
    // A WhatsApp order always has a buyer; an order with none (or none read) gets no row.
    if (!order?.customerId) throw new WhatsAppOrderUnreadableError();
    try {
      return await this.initiate(order.customerId, {
        orderId,
        method: method === 'CASH' ? PaymentMethod.CASH : PaymentMethod.QRIS,
        amount: order.total,
        staffFor: true,
      });
    } catch (error) {
      if (error instanceof PaymentAlreadyExistsError) {
        const winner = await this.payments.findActiveByOrder(orderId);
        if (winner) return winner;
      }
      throw error;
    }
  }

  /**
   * HD-4: where a receipt from a WhatsApp QRIS order's tracking link goes, decided before anything
   * is stored. CREATED: the order's active QRIS payment (opened if the last one failed or none was
   * recorded), refused once PAID. CANCELLED (also when it was cancelled after the guard read it):
   * the live payment if there is one; otherwise `payment` is null and the receipt opens a PENDING
   * row of its own, because the payment failed at cancellation is a dead end nothing refunds.
   * That is the state PAY-1 leaves a cancelled order's receipt in (`holdProofForReview`): staff
   * confirm it (the cancelled-order reconcile then returns the money) or reject it. A cancelled
   * order whose money was already refunded takes no receipt: a stale page re-sending the same
   * photo would otherwise open a row whose confirmation refunds the same transfer twice.
   */
  async trackedProofTarget(order: TrackedOrder): Promise<TrackedProofTarget> {
    if (order.status === 'CREATED') {
      try {
        const payment = await this.ensureForWhatsAppOrder(order.orderId, 'QRIS');
        if (payment.status === PaymentStatus.PAID) throw new TrackedOrderPaidError();
        return { payment, cancelled: false };
      } catch (error) {
        if (!(error instanceof OrderNotPayableError)) throw error;
      }
    } else if (order.status !== 'CANCELLED') {
      throw new TrackedOrderNotPayableError();
    }
    const active = await this.payments.findActiveByOrder(order.orderId);
    if (active?.status === PaymentStatus.PAID) throw new TrackedOrderPaidError();
    if (!active) {
      const history = await this.payments.findByOrderIds([order.orderId]);
      if (history.some((p) => p.status === PaymentStatus.REFUNDED)) {
        throw new TrackedOrderRefundedError();
      }
    }
    return { payment: active, cancelled: true };
  }

  /**
   * HD-4: attach a tracking-link receipt to the target (opening the cancelled order's PENDING row
   * when it has none), only while that payment is PENDING, and the first receipt wins. Recorded
   * on the audit trail and the depot is told. `attached` false: another receipt won.
   *
   * A payment settled while the photo uploaded (expired, rejected, failed by a cancellation) is
   * decided again once, from the order's status now: a cancel mid-upload then keeps the receipt
   * for staff instead of dropping it. Settled again, or the status unreadable: 409, reload.
   */
  async attachTrackedProof(
    order: TrackedOrder,
    target: TrackedProofTarget,
    proofUrl: string,
  ): Promise<{ attached: boolean; cancelled: boolean }> {
    let current = target;
    for (let attempt = 0; ; attempt += 1) {
      const payment = current.payment ?? (await this.openPaymentForLateReceipt(order));
      const { record, attached } = await this.payments.attachProofIfFirst(payment.id, proofUrl, {
        onlyPending: true,
      });
      if (attached) {
        await this.audit(TRACKING_LINK_ACTOR, 'payment.proof.tracking_link', record, {
          amountIdr: record.amount,
          method: record.method,
          cancelledOrder: current.cancelled,
        });
        await this.orderCoordination.notifyPaymentEvent(
          order.orderId,
          'PROOF_UPLOADED',
          record.amount,
        );
        return { attached: true, cancelled: current.cancelled };
      }
      if (record.proofUrl) return { attached: false, cancelled: current.cancelled };
      if (attempt > 0) throw new TrackedPaymentChangedError();
      const statuses = await this.orderCoordination.getOrderStatuses([order.orderId]);
      const status = statuses.get(order.orderId);
      if (!status) throw new TrackedPaymentChangedError();
      current = await this.trackedProofTarget({ ...order, status });
      if (current.payment?.proofUrl) return { attached: false, cancelled: current.cancelled };
    }
  }

  /** A PENDING QRIS row for a receipt that reached a cancelled order with no live payment. */
  private async openPaymentForLateReceipt(order: TrackedOrder): Promise<PaymentRecord> {
    try {
      return await this.payments.create({
        orderId: order.orderId,
        customerId: order.customerId,
        method: PaymentMethod.QRIS,
        amount: money(order.total),
        reference: null,
        instruction: this.offlineInstruction(PaymentMethod.QRIS, false),
        gatewayData: null,
      });
    } catch (error) {
      // A receipt racing this one opened it first: both go for its row, the first one wins.
      if (error instanceof PaymentAlreadyExistsError) {
        const winner = await this.payments.findActiveByOrder(order.orderId);
        if (winner) return winner;
      }
      throw error;
    }
  }

  /**
   * Starts a payment for an order. At most one active (PENDING/PAID) payment may
   * exist per order. Online methods get a gateway charge + reference; cash and
   * bank transfer are settled out-of-band and remain PENDING until confirmed.
   */
  async initiate(customerId: string, input: InitiatePaymentInput): Promise<PaymentRecord> {
    // COD means cash at the courier's hand-over. A counter sale is cash at the depot till
    // and is rung up by staff, so it is not what the flag governs.
    if (
      input.method === PaymentMethod.CASH &&
      !input.atCounter &&
      !input.staffFor &&
      !(await this.codEnabled())
    ) {
      throw new CodDisabledError();
    }
    const active = await this.payments.findActiveByOrder(input.orderId);
    if (active) {
      throw new PaymentAlreadyExistsError();
    }

    const amount = money(input.amount);
    /*
     * SEC-1: the amount is client-supplied. Validate it against the authoritative order
     * total before charging so a tampered price cannot be paid. `getOrderForPayment` returns
     * null only when coordination is disabled (dev); a configured-but-unreachable
     * order-service throws (fail closed) — a payment is never created at an unvalidated
     * amount.
     *
     * PAY-4: and the same answer says whose order it is. Validating only the amount meant a
     * payment could be opened against ANY order id — nothing checked ownership — and the
     * mismatch error then replied with the real total, which turns a walk of the id space
     * into a price list for other people's orders. `staffFor` is the counter sale: the
     * cashier is not the buyer, and their right to ring it up is the `paymentSettle`
     * capability on the route, not ownership of the order.
     */
    const order = await this.orderCoordination.getOrderForPayment(input.orderId);
    if (order && !input.staffFor && order.customerId !== customerId) {
      throw new PaymentOrderNotYoursError();
    }
    /*
     * ...and for the staff route it is the ORDER's depot that has to be the caller's, not the depot
     * named in the body (that one is only the till). Without this a cashier, or a franchise owner,
     * could open a PENDING cash payment on another depot's order: it blocks the real buyer
     * (PaymentAlreadyExistsError) and cash is not on the expiry sweep. An unrouted order has no
     * depot, so a depot-scoped caller has no claim on it.
     */
    if (order && input.staffFor) assertDepotAccess(input.staffActor, order.depotId);
    if (order) {
      /*
       * Refuse an order that is already over. Deliberately a deny-list, not "only CREATED
       * may pay": COD settles at the door, a walk-in is born COMPLETED and is paid at the
       * till, and a narrower allow-list would break those legitimate flows for the sake of a
       * race. `getOrderStatuses` fails soft (an unreachable order-service yields no entry),
       * so a missing status lets the payment through exactly as before.
       */
      const status = (await this.orderCoordination.getOrderStatuses([input.orderId])).get(
        input.orderId,
      );
      if (status === 'CANCELLED' || status === 'VOIDED') throw new OrderNotPayableError();
    }
    /*
     * Self-pickup: cash is only ever taken by staff across the depot counter (`staffFor`).
     * A pending cash payment the customer opened here would sit on the order and lock that
     * counter payment out — an order carries one active payment. Transfer and QRIS stay open
     * to the customer: they pay in advance and staff confirm the proof.
     */
    if (order?.isPickup && !input.staffFor && input.method === PaymentMethod.CASH) {
      throw new PickupCashAtCounterError();
    }
    if (order && money(order.total) !== amount) {
      // Deliberately NOT told which number was expected: the caller supplied one and it is
      // wrong, and the right one is the order's business, not the error message's.
      this.logger.warn(
        `Payment refused on order ${input.orderId}: sent ${amount}, order is ${money(order.total)}`,
      );
      throw new PaymentAmountMismatchError();
    }

    const base: CreatePaymentData = {
      orderId: input.orderId,
      customerId,
      method: input.method,
      amount,
      reference: null,
      instruction: this.offlineInstruction(input.method, input.atCounter ?? false),
      gatewayData: null,
      // Only a counter sale names a depot: that drawer is answerable for this cash at
      // shift close. A delivery order's payment belongs to the order's depot, not a till.
      // A pick-up rung up by staff is paid at ITS depot's counter whatever the client sent, so the
      // cash cannot fall out of the drawer (and the daily report's COD column) by an omitted field.
      depotId: order?.isPickup && input.staffFor ? (order.depotId ?? input.depotId ?? null) : (input.depotId ?? null),
      // C2: and WHICH drawer. `sumDepotCash` used to sum a depot over a time window with no
      // cashier dimension, so two shifts open at once each claimed the whole window.
      cashierShiftId: await this.resolveShift(input),
    };

    if (!isOnlineMethod(input.method)) {
      return this.payments.create(base);
    }

    /*
     * O5: refuse a gateway method BEFORE it costs a row.
     *
     * E-wallet and virtual account are the only methods that leave the building, and
     * `PAYMENT_GATEWAY_BASE_URL` is empty in production — so both are buttons that cannot
     * succeed. The refusal already existed, but it happened AFTER the payment row was
     * written: the adapter threw, the row was marked FAILED, and every attempt left one
     * behind on the order. Same answer to the customer, one less piece of debris in the
     * ledger, and one less "failed payment" for a depot to explain.
     */
    if (!this.gateway.isConfigured()) {
      this.logger.warn(`${input.method} refused: no payment gateway configured`);
      throw new GatewayUnavailableError();
    }

    // Online method: create the record first so the gateway can reference it,
    // then attach the charge. Fail closed if the gateway is unreachable.
    const payment = await this.payments.create(base);
    try {
      const charge = await this.gateway.createCharge({
        method: input.method,
        amount,
        orderId: input.orderId,
        paymentId: payment.id,
      });
      return this.payments.update(payment.id, {
        status: PaymentStatus.PENDING,
        reference: charge.reference,
        instruction: charge.instruction,
        gatewayData: charge.raw,
      });
    } catch (error) {
      this.logger.error(`Gateway charge failed for ${payment.id}: ${(error as Error).message}`);
      await this.payments.update(payment.id, {
        status: PaymentStatus.FAILED,
        failedAt: new Date(),
      });
      throw new GatewayUnavailableError();
    }
  }

  async getForCustomer(customerId: string, id: string): Promise<PaymentRecord> {
    const payment = await this.payments.findById(id);
    if (!payment || payment.customerId !== customerId) {
      throw new PaymentNotFoundError();
    }
    return payment;
  }

  /**
   * K2.1b: attach the payer's receipt to their own payment.
   *
   * Scoped through `getForCustomer`, which answers a stranger with PaymentNotFound rather
   * than Forbidden — telling somebody "that payment exists but is not yours" already tells
   * them it exists.
   *
   * Any status is allowed. A customer who transferred and only found the receipt after the
   * depot had already confirmed still has evidence worth keeping, and a payment that later
   * goes into dispute is exactly when somebody goes looking for it.
   */
  async attachProof(customerId: string, id: string, proofUrl: string): Promise<PaymentRecord> {
    const payment = await this.getForCustomer(customerId, id);
    // First receipt wins: a second upload (a double tap, a retry) gets the existing record
    // back instead of overwriting the evidence, and only the winner can notify the depot.
    const { record: updated, attached } = await this.payments.attachProofIfFirst(id, proofUrl);
    // Only a receipt on a payment still waiting to be checked is news to the depot. One
    // attached after the fact is evidence for a dispute, not a task.
    if (attached && payment.status === PaymentStatus.PENDING) {
      await this.orderCoordination.notifyPaymentEvent(
        payment.orderId,
        'PROOF_UPLOADED',
        payment.amount,
      );
    }
    return updated;
  }

  /**
   * AUTHZ-2 — refuse a depot-scoped caller a payment that is not their depot's.
   *
   * `confirm`, `fail` and `refund` took an id and settled it. `paymentSettle` is held by
   * KEPALA_DEPOT and STAFF_DEPOT and `refundIssue` by MANAGER, all of them depot-scoped, and
   * an order id is not a secret — the queue screens print them. Marking another depot's
   * transfer PAID confirms their order; marking it FAILED strands a customer who has paid.
   *
   * The payment row cannot answer whose money it is: `depotId` on it is the till of a
   * counter sale and is null for every delivery payment, and widening it would change what
   * shift close sums. The ORDER's depot is the answer, so it is read from order-service —
   * and only when the caller is depot-scoped, so the finance/HQ path is untouched.
   *
   * Fails CLOSED: an order whose depot cannot be read is not settleable by a depot-scoped
   * caller. Unscoped callers (FINANCE, SUPER_ADMIN) never reach the lookup at all.
   */
  private assertSettleableBy(
    user: AuthenticatedUser | undefined,
    payment: PaymentRecord,
  ): Promise<void> {
    return this.assertOrderDepotAccess(user, payment.orderId, payment.depotId);
  }

  /**
   * The same question one step earlier: may this caller touch the money on THIS ORDER?
   *
   * AUTHZ-B2 pulled it out of `assertSettleableBy` because reading an order's payments
   * needs it too and there is no payment row to start from — `GET for-order/:orderId` is
   * handed the order id and nothing else. `paymentDepotId` short-circuits the lookup when
   * a row is already in hand (a counter sale carries its own till).
   */
  private async assertOrderDepotAccess(
    user: AuthenticatedUser | undefined,
    orderId: string,
    paymentDepotId?: string | null,
  ): Promise<void> {
    if (!user || !isDepotScoped(user.role as PlatformRole)) return;
    const depotId = paymentDepotId ?? (await this.orderCoordination.getOrderDepot(orderId));
    assertDepotAccess(user, depotId);
  }

  /**
   * Is this the franchise owner of the payment's depot, deciding its refunds alone?
   *
   * Owner decision 2026-12-29: customers pay the depot's own account, so a refund there spends the
   * owner's money and needs nobody at head office. Refuses an owner the payment of another depot;
   * answers false for every other role, which keeps its own rules.
   */
  private async ownerDecidesRefund(
    user: AuthenticatedUser | undefined,
    payment: PaymentRecord,
  ): Promise<boolean> {
    if (user?.role !== PlatformRole.FRANCHISE_OWNER) return false;
    const depotId = payment.depotId ?? (await this.orderCoordination.getOrderDepot(payment.orderId));
    assertDepotAccess(user, depotId);
    return ownerCan(user, 'ownerMoney', depotId);
  }

  /**
   * An order's payments, for a STAFF caller — scoped to the order's depot.
   *
   * AUTHZ-B2. `listAll({ orderId })` behind `@Can('paymentRead')` was the whole route, and
   * `paymentRead` includes STAFF_DEPOT, KEPALA_DEPOT, SUPERVISOR and ASSISTANT_SUPERVISOR —
   * every one of them depot-scoped. `DepotScopeGuard` never saw it: the parameter is called
   * `orderId`, and the guard only reads `depotId`/`depotIds`. So a courier holding one order
   * UUID — a number the queue screens print — read any depot's payment history: amounts,
   * methods, transfer proof references, settlement state.
   *
   * Renaming the parameter cannot fix this one (an order id is not a depot id), so the
   * check goes where the depot can be learned: order-service, through the same internal
   * lookup `assertSettleableBy` already uses. Fails closed on an unreadable order.
   */
  async listForOrderAs(
    orderId: string,
    user: AuthenticatedUser | undefined,
  ): Promise<Page<PaymentRecord>> {
    await this.assertOrderDepotAccess(user, orderId);
    return this.listAll({ orderId, limit: 20 });
  }

  /** PAY-1: one payment for a staff caller, refused outside the caller's depots. */
  async getForStaff(id: string, user: AuthenticatedUser): Promise<PaymentRecord> {
    const payment = await this.getAny(id);
    await this.assertOrderDepotAccess(user, payment.orderId, payment.depotId);
    return payment;
  }

  async getAny(id: string): Promise<PaymentRecord> {
    const payment = await this.payments.findById(id);
    if (!payment) {
      throw new PaymentNotFoundError();
    }
    return payment;
  }

  async listForCustomer(
    customerId: string,
    input: ListPaymentsInput,
  ): Promise<Page<PaymentRecord>> {
    return this.search({ ...input, customerId });
  }

  /**
   * F-019: every payment of one person, for a PDP export. The till's columns and the gateway's raw
   * answer stay out. `proofUrl` leaves through ProofLinkInterceptor as a link that expires.
   */
  async exportPerson(
    customerId: string,
  ): Promise<{ items: PersonPaymentExport[]; truncated: boolean }> {
    // ponytail: one person's payments; the cap only bounds a pathological account, and says so.
    const { items, total } = await this.payments.search({ customerId, page: 1, limit: 1000 });
    return {
      items: items.map((p) => ({
        orderId: p.orderId,
        method: p.method,
        status: p.status,
        amount: p.amount,
        reference: p.reference,
        paidAt: p.paidAt,
        refundedAt: p.refundedAt,
        refundedAmount: p.refundedAmount,
        refundReason: p.refundReason,
        proofUrl: p.proofUrl,
        createdAt: p.createdAt,
      })),
      truncated: total > items.length,
    };
  }

  async listAll(input: ListPaymentsInput): Promise<Page<PaymentRecord>> {
    return this.search(input);
  }

  /**
   * CA-2-59: money refunded per depot in a window, for the network P&L.
   *
   * A refund is a cost line the owner named explicitly, and it is the only one of the five
   * that lives here. Bounded by the depots asked for and one window.
   */
  async refundedTotalByDepot(
    depotIds: readonly string[],
    from: Date,
    to: Date,
  ): Promise<{ depotId: string; refundedIdr: number }[]> {
    const map = await this.payments.refundedTotalByDepot(depotIds, from, to);
    return depotIds.map((depotId) => ({ depotId, refundedIdr: map.get(depotId) ?? 0 }));
  }

  /** HD-6 H2: the most orders one money read may cover; past it the answer is refused, never cut. */
  private static readonly MONEY_ORDER_CAP = 20_000;

  /**
   * HD-6 H2: money by DEPOT OF THE ORDER, for the AI read API. A counter payment names its depot; a
   * delivery payment does not (the order owns that), so those are looked up in order-service in
   * batches and a payment whose order cannot be placed in one of `depotIds` is left out.
   *
   *  - collected / pending: summed per (depot, channel, method[, age]).
   *  - refunded: kept per order, so the caller can set refunds of cancelled orders apart.
   *
   * Refused (422), never cut short, when the window holds more than MONEY_ORDER_CAP order rows.
   */
  async moneyByDepot(
    kind: MoneyKind,
    depotIds: readonly string[],
    from: Date,
    to: Date,
  ): Promise<{ rows: MoneyDepotRow[]; unplaced: { orders: number; amountIdr: number } }> {
    const { placed, unplaced } = await this.placedMoney(kind, depotIds, from, to);
    const rows = new Map<string, MoneyDepotRow>();
    for (const r of placed) {
      const age = kind === 'pending' ? AGING_BUCKETS[Math.min(r.bucket, AGING_BUCKETS.length - 1)].label : undefined;
      const key =
        kind === 'refunded' ? `${r.depotId}#${r.orderId}` : `${r.depotId}#${r.channel}#${r.method}#${age ?? ''}`;
      const row = rows.get(key) ?? {
        depotId: r.depotId,
        channel: r.channel,
        method: r.method,
        ...(age ? { age } : {}),
        ...(kind === 'refunded' ? { orderId: r.orderId } : {}),
        amountIdr: 0,
        count: 0,
      };
      row.amountIdr += r.amountIdr;
      row.count += r.count;
      rows.set(key, row);
    }
    return { rows: [...rows.values()], unplaced };
  }

  /**
   * The closing report's "Uang masuk": the rows `moneyByDepot('collected')` sums, for one depot,
   * one per order and method. Same query, same placement and same refusals, so the report's rows
   * and the cash book's totals cannot disagree.
   */
  async moneyRowsForDepot(
    depotId: string,
    from: Date,
    to: Date,
  ): Promise<{
    rows: {
      orderId: string;
      channel: 'counter' | 'delivery';
      method: PaymentMethod;
      amountIdr: number;
      count: number;
      paidAt: string;
    }[];
  }> {
    const { placed } = await this.placedMoney('collected', [depotId], from, to);
    return {
      rows: placed.map((r) => ({
        orderId: r.orderId,
        channel: r.channel,
        method: r.method,
        amountIdr: r.amountIdr,
        count: r.count,
        // A collected row always has one: the query keeps only payments with a paidAt.
        paidAt: (r.lastPaidAt as Date).toISOString(),
      })),
    };
  }

  /**
   * The closing report's refunds: the rows `moneyByDepot('refunded')` sums, for one depot, one
   * per order and method. A delivery or app payment names no depot and is placed by its order's,
   * which `refundedByOrder` (counter payments only) cannot do.
   */
  async refundRowsForDepot(
    depotId: string,
    from: Date,
    to: Date,
  ): Promise<{
    rows: {
      orderId: string;
      channel: 'counter' | 'delivery';
      method: PaymentMethod;
      amountIdr: number;
      count: number;
    }[];
  }> {
    const { placed } = await this.placedMoney('refunded', [depotId], from, to);
    return {
      rows: placed.map((r) => ({
        orderId: r.orderId,
        channel: r.channel,
        method: r.method,
        amountIdr: r.amountIdr,
        count: r.count,
      })),
    };
  }

  /** The window's money rows, each placed in the depot it belongs to. The readers above use it. */
  private async placedMoney(
    kind: MoneyKind,
    depotIds: readonly string[],
    from: Date,
    to: Date,
  ): Promise<{
    placed: (MoneyOrderRow & { depotId: string; channel: 'counter' | 'delivery' })[];
    unplaced: { orders: number; amountIdr: number };
  }> {
    const cap = PaymentService.MONEY_ORDER_CAP;
    const maxDays = AGING_BUCKETS.slice(0, -1).map((b) => b.maxDays);
    const raw = await this.payments.moneyByOrder(
      kind,
      { from, to },
      cap + 1,
      { asOf: new Date(), tz: BUSINESS_TZ, maxDays },
      depotIds,
    );
    if (raw.length > cap) {
      throw new UnprocessableEntityException(
        'Terlalu banyak transaksi pada rentang ini (batas ini berlaku untuk seluruh jaringan pada pembayaran antar); persempit periode.',
      );
    }
    const wanted = new Set(depotIds);
    let orderDepot = new Map<string, string | null>();
    const lookups = [...new Set(raw.filter((r) => !r.counterDepotId).map((r) => r.orderId))];
    try {
      if (lookups.length > 0) orderDepot = await this.orderCoordination.getOrderDepotsStrict(lookups);
    } catch (error) {
      // A delivery payment is placed in a depot only by order-service. A partial or failed read
      // must not turn into counter-only numbers that look complete: refuse, so the caller says belum_ada.
      if (error instanceof UnknownOrdersError) {
        // Ids only (no personal data), the first ten, so somebody can find the orphan payments.
        this.logger.warn(
          `Money report refused: ${error.orderIds.length} order(s) unknown to order-service, e.g. ${error.orderIds.slice(0, 10).join(', ')}`,
        );
        throw new ServiceUnavailableException(
          `Depot pesanan belum bisa dipastikan: ${error.orderIds.length} pesanan tidak dikenal order-service.`,
        );
      }
      this.logger.warn(`Order depots unavailable for the money report: ${(error as Error).message}`);
      throw new ServiceUnavailableException('Depot pesanan belum bisa dipastikan sekarang; coba lagi nanti.');
    }
    const placed: (MoneyOrderRow & { depotId: string; channel: 'counter' | 'delivery' })[] = [];
    // Paid orders that exist but have no depot: kept out of every depot's number, but counted so the answer can say so.
    const unplacedOrders = new Set<string>();
    let unplacedIdr = 0;
    for (const r of raw) {
      // null = the order exists and has no depot: it belongs to no depot's report, on purpose.
      const depotId = r.counterDepotId ?? orderDepot.get(r.orderId);
      if (!r.counterDepotId && orderDepot.get(r.orderId) === null) {
        unplacedOrders.add(r.orderId);
        unplacedIdr += r.amountIdr;
      }
      if (!depotId || !wanted.has(depotId)) continue;
      placed.push({ ...r, depotId, channel: r.counterDepotId ? 'counter' : 'delivery' });
    }
    return { placed, unplaced: { orders: unplacedOrders.size, amountIdr: unplacedIdr } };
  }

  /** PLP-13: refunds per order for the P&L. A month holds far fewer than this per network. */
  private static readonly REFUNDS_BY_ORDER_CAP = 5000;

  refundedByOrder(
    depotIds: readonly string[],
    from: Date,
    to: Date,
  ): Promise<{ depotId: string; orderId: string; refundedIdr: number }[]> {
    return this.payments.refundedByOrder(depotIds, from, to, PaymentService.REFUNDS_BY_ORDER_CAP);
  }

  /**
   * Customers with `minRefunds` or more settled refunds in a window (fraud scan, 15b).
   *
   * The bound is on the ANSWER, not on the query: a network-wide scan is the point, and
   * the filter is what keeps the result a review queue rather than a customer list.
   */
  async refundCountsByCustomer(
    from: Date,
    to: Date,
    minRefunds: number,
  ): Promise<{ customerId: string; refunds: number; amountIdr: number }[]> {
    return this.payments.refundCountsByCustomer(from, to, Math.max(2, minRefunds));
  }

  /**
   * The payments recorded against a set of orders — the depot reconciliation read.
   *
   * Duplicate ids are collapsed so a caller cannot spend its bound twice on one order; the
   * DTO caps the set, and this is the only place that decides what "the same order twice"
   * means.
   */
  async listForOrders(orderIds: string[], user?: AuthenticatedUser): Promise<PaymentRecord[]> {
    const unique = [...new Set(orderIds)];
    await this.assertOrdersInScope(user, unique);
    return this.payments.findByOrderIds(unique);
  }

  /**
   * PAY-2/PAY-3: every order in the set must belong to one of the caller's depots.
   *
   * Both batch reads trusted the id set because "the console sends ids it already read
   * under its own scope" — but the console is not the only thing that can send a body.
   * `depotFinance`/`paymentSettle` reach depot-scoped roles, and DepotScopeGuard never sees
   * an order id. One refused order refuses the batch: answering for the rest would tell
   * the caller which ids were someone else's. Unscoped callers cost no lookup.
   */
  private async assertOrdersInScope(
    user: AuthenticatedUser | undefined,
    orderIds: string[],
  ): Promise<void> {
    if (!user || !isDepotScoped(user.role as PlatformRole) || orderIds.length === 0) return;
    const depots = await this.orderCoordination.getOrderDepots(orderIds);
    for (const id of orderIds) assertDepotAccess(user, depots.get(id));
  }

  /**
   * Manually mark a payment settled (e.g. cash received on delivery). For COD the
   * driver may pass the cash handed over (design 7a): the change owed back is
   * computed and recorded, and underpayment is rejected (a COD payment cannot
   * settle short).
   */
  /**
   * The open shift of whoever is ringing this up, or null.
   *
   * Only for a counter sale: a delivery payment belongs to no till. Fails soft — see
   * `CashierShiftPort`. Optional dependency so a deployment that has not wired it keeps
   * taking payments rather than refusing them.
   */
  private async resolveShift(input: InitiatePaymentInput): Promise<string | null> {
    if (!input.depotId || !input.authorization || !this.cashierShift) return null;
    return this.cashierShift.openShiftId(input.depotId, input.authorization);
  }

  /**
   * K2.9: `capturedAt` is when the courier actually took the notes, not when the phone
   * managed to say so.
   *
   * COD confirmation now goes through the offline capture queue, because a courier in a
   * dead spot could previously queue the PROOF that they delivered and not the CASH they
   * had just been handed. That makes the sync time wrong for the one thing that reads
   * `paidAt`: shift close sums a depot's PAID cash over the shift WINDOW, so money taken at
   * 16:00 and synced at 19:00 would be booked to whichever drawer happened to be open at
   * 19:00 — one cashier short, another over, for money neither of them touched.
   *
   * Clamped, not trusted, the same rule the other offline jobs already follow: never later
   * than now (a device clock running fast must not book cash into the future) and never
   * older than the queue's own retention window (anything past that is a stale device, not
   * a late sync). Outside those, the sync time stands.
   */
  async confirm(
    id: string,
    changedBy: string,
    cashReceived?: number,
    capturedAt?: Date,
    user?: AuthenticatedUser,
  ): Promise<PaymentRecord> {
    const payment = await this.getAny(id);
    await this.assertSettleableBy(user, payment);

    /*
     * The replay of a confirmation that already landed.
     *
     * COD confirmation goes through the offline capture queue (K2.9), and the queue retries
     * a job it never got an answer for — which includes the answer that was lost AFTER the
     * server wrote PAID. On the second attempt `assertTransition` said "Cannot move a
     * payment from PAID to PAID", a 409, and `isRetryable` in offline-queue.ts correctly
     * does not retry a 409 — so the job was marked failed and the courier was shown an
     * error for cash that had been booked correctly the first time. That is the app lying
     * about money, which is the failure the queue exists to prevent.
     *
     * Answered as what it is: the payment IS paid, so return it. Narrow on purpose — only
     * when this confirmation says the same thing the recorded one does. A SECOND confirm
     * carrying a DIFFERENT `cashReceived` is not a replay; it is a cashier settling the
     * same order twice with different notes in their hand, and that must still conflict,
     * because the change owed to the customer was computed from the first figure.
     */
    if (payment.status === PaymentStatus.PAID) {
      const sameCapture = cashReceived == null || money(cashReceived) === payment.cashReceived;
      if (sameCapture) return payment;
    }

    this.assertTransition(payment.status, PaymentStatus.PAID);
    const patch: PaymentStatusPatch = {
      status: PaymentStatus.PAID,
      paidAt: PaymentService.settledAt(capturedAt),
    };
    if (cashReceived != null) {
      const received = money(cashReceived);
      const change = computeChange(payment.amount, received);
      if (change < 0) {
        throw new CashShortError(payment.amount, received);
      }
      patch.cashReceived = received;
      patch.changeGiven = change;
    }
    /*
     * Compare-and-set on PENDING, not a blind write after the read above. A cancel, the
     * expiry sweep or the webhook can settle this row between `getAny` and here; the old
     * `update({where:{id}})` then wrote PAID over a FAILED payment (or the reverse) with
     * nothing left to notice. The loser re-reads: if the row is PAID with the same capture
     * it is a replay (answered as one, per the block above); anything else is a conflict.
     */
    const updated = await this.payments.updateIfStatus(id, [PaymentStatus.PENDING], patch);
    if (!updated) {
      const current = await this.getAny(id);
      const sameCapture = cashReceived == null || money(cashReceived) === current.cashReceived;
      if (current.status === PaymentStatus.PAID && sameCapture) return current;
      throw new InvalidPaymentTransitionError(current.status, PaymentStatus.PAID);
    }
    this.logger.log(`Payment ${id} confirmed PAID by ${changedBy}`);
    // PPA-06: confirming is what releases an order for delivery; it belongs in the trail.
    await this.audit(changedBy, 'payment.confirmed', updated, {
      amountIdr: updated.amount,
      method: updated.method,
      ...(updated.cashReceived != null ? { cashReceivedIdr: updated.cashReceived } : {}),
    });
    // A settled payment confirms the order (CREATED→CONFIRMED). Fail-open, idempotent.
    await this.orderCoordination.confirmPaid(updated.orderId);
    return updated;
  }

  /**
   * Staff reject a payment (a receipt that does not match). The buyer is told, because
   * their order is waiting on money the depot says did not arrive. Cancellations reach the
   * same transition through `markFailed` and are NOT announced here - the order's own
   * cancellation notice already says what happened.
   */
  async fail(id: string, changedBy: string, user?: AuthenticatedUser): Promise<PaymentRecord> {
    const payment = await this.getAny(id);
    await this.assertSettleableBy(user, payment);
    this.assertTransition(payment.status, PaymentStatus.FAILED);
    // Compare-and-set (see `confirm`): the loser must not announce a rejection that did not happen.
    const failed = await this.payments.updateIfStatus(id, [PaymentStatus.PENDING], {
      status: PaymentStatus.FAILED,
      failedAt: new Date(),
    });
    if (!failed) {
      const current = await this.getAny(id);
      throw new InvalidPaymentTransitionError(current.status, PaymentStatus.FAILED);
    }
    this.logger.log(`Payment ${id} marked FAILED by ${changedBy}`);
    // success:false, like a rejected refund: the decision happened, the payment did not.
    await this.audit(changedBy, 'payment.rejected', failed, { amountIdr: failed.amount }, false);
    await this.orderCoordination.notifyPaymentEvent(
      failed.orderId,
      'FAILED',
      failed.amount,
      'REJECTED',
    );
    return failed;
  }

  /**
   * The cancellation paths' FAILED: no staff depot check (order-service is the caller), no notice.
   *
   * Compare-and-set on PENDING. Returns null when the payment is no longer PENDING — most
   * importantly when a cash confirmation landed PAID between the caller's read and this write.
   * The blind write it replaces turned that PAID into FAILED: money taken, payment no longer
   * "active", so nothing ever raised a refund. The callers treat null as "re-read and refund".
   *
   * `noProof` (PAY-1, 2026-12 audit): the write also declines a row that has a receipt by now, so
   * a payer who uploads between the caller's read and this write is not failed. Null then means
   * "re-read": the row is PENDING with a receipt and stays for a human.
   */
  private async markFailed(
    id: string,
    changedBy: string,
    noProof = false,
  ): Promise<PaymentRecord | null> {
    const failed = await this.payments.updateIfStatus(
      id,
      [PaymentStatus.PENDING],
      { status: PaymentStatus.FAILED, failedAt: new Date() },
      noProof ? { noProof: true } : undefined,
    );
    if (failed) this.logger.log(`Payment ${id} marked FAILED by ${changedBy}`);
    return failed;
  }

  /**
   * K2.2 — a payment nobody completed has to stop being live eventually.
   *
   * There was no sweep and no cron line, so a PENDING transfer or QRIS row stayed PENDING
   * for as long as the database did. That is not merely untidy: `initiate` refuses to
   * start a payment while an active (PENDING/PAID) one exists, and a partial UNIQUE index
   * enforces it, so the abandoned attempt locks its order out of EVERY other payment
   * method — permanently, with nothing anywhere saying why. Measured on the live stack
   * before this was written: 52 non-cash PENDING rows, the oldest created 26 July.
   *
   * CASH is excluded by `EXPIRABLE_PENDING_METHODS` and must stay excluded — a COD payment
   * is PENDING by design until the courier confirms at the door.
   *
   * Bounded per tick, and the write is a compare-and-set on PENDING: a customer who pays
   * in the same instant the sweep reaches their row wins, because their confirm moved the
   * status and `updateIfStatus` then declines to overwrite it.
   *
   * PAY-1 (2026-12 audit): a row that carries a receipt is never expired, however old. The payer
   * says they paid, so the money has probably arrived, and FAILED is a dead end: nothing refunds
   * it and nothing flags it. It stays PENDING until staff confirm it (and the PAID-on-cancelled
   * reconciliation returns the money if the order is gone) or reject it. The receipt is part of
   * the write too (`noProof`), so one that lands after the read keeps the row as well.
   */
  async expireStalePending(now: Date): Promise<PaymentExpirySweepResult> {
    const hours = this.config.pendingPaymentTtlHours;
    // Zero is the kill switch: it restores exactly what this service did before, which is
    // nothing. Reported as a clean round rather than a failure — a switch somebody turned
    // off on purpose is not an outage.
    if (hours <= 0) return { expired: 0, failed: 0, ok: true };

    const before = new Date(now.getTime() - hours * 3_600_000);
    const stale = await this.payments.findStalePending(
      before,
      EXPIRABLE_PENDING_METHODS,
      PaymentService.EXPIRY_SWEEP_LIMIT,
    );

    let expired = 0;
    let failed = 0;
    for (const payment of stale) {
      try {
        const moved = await this.payments.updateIfStatus(
          payment.id,
          [PaymentStatus.PENDING],
          { status: PaymentStatus.FAILED, failedAt: now },
          { noProof: true },
        );
        if (moved) {
          expired += 1;
          // After the compare-and-set, so a payment that landed in the same instant (and so
          // was NOT expired) is never announced as failed.
          await this.orderCoordination.notifyPaymentEvent(
            payment.orderId,
            'FAILED',
            payment.amount,
            'EXPIRED',
          );
        }
      } catch (error) {
        // One row's failure is its own; the rest of the batch still has to run. Counted,
        // because J7: a round that could not expire anything must not look like a round
        // with nothing to expire.
        failed += 1;
        this.logger.warn(
          `Expiring stale payment ${payment.id} failed: ${(error as Error).message}`,
        );
      }
    }
    if (expired > 0) {
      this.logger.log(`Expired ${expired} stale PENDING payment(s) older than ${hours}h`);
    }
    return { expired, failed, ok: failed === 0 || expired > 0 };
  }

  /**
   * A gentle nudge for a transfer/QRIS payment that is still PENDING halfway to its expiry.
   *
   * Catch-up, not a window: every payment past half its lifetime (and not yet past all of it,
   * when the expiry sweep takes over) that has not been reminded is due, so a sweep that was
   * skipped or failed is made good by the next. `claimReminder` is taken BEFORE the nudge goes
   * out, so two sweeps racing for a row remind it once; ponytail: a send that dies after the
   * claim is not retried - the same lose-rather-than-duplicate rule review requests follow.
   *
   * PAY-1 (2026-12 audit): not for a payment that carries a receipt. The message tells the buyer
   * to finish paying, and this buyer already has; what it waits on is staff.
   */
  async remindStalePending(now: Date): Promise<PaymentReminderSweepResult> {
    const hours = this.config.pendingPaymentTtlHours;
    // Same kill switch as the expiry: no TTL, nothing is about to expire, nothing to nudge.
    if (hours <= 0) return { reminded: 0, failed: 0, ok: true };

    const before = new Date(now.getTime() - (hours / 2) * 3_600_000);
    const after = new Date(now.getTime() - hours * 3_600_000);
    const due = await this.payments.findReminderDue(
      before,
      after,
      EXPIRABLE_PENDING_METHODS,
      PaymentService.EXPIRY_SWEEP_LIMIT,
    );

    let reminded = 0;
    let failed = 0;
    for (const payment of due) {
      try {
        if (!(await this.payments.claimReminder(payment.id))) continue; // someone else has it
        await this.orderCoordination.notifyPaymentEvent(
          payment.orderId,
          'REMINDER',
          payment.amount,
        );
        reminded += 1;
      } catch (error) {
        failed += 1;
        this.logger.warn(`Reminder for payment ${payment.id} failed: ${(error as Error).message}`);
      }
    }
    return { reminded, failed, ok: failed === 0 || reminded > 0 };
  }

  /**
   * Money that arrived for an order which never confirmed.
   *
   * A settled payment confirms its order through `confirmPaid`, which is fail-open on purpose:
   * the money is real, so an order-service hiccup must not undo it. The cost is that the two can
   * drift - paid here, still CREATED there - and nothing said so. This looks at transfer/QRIS
   * payments settled more than 30 minutes (and less than two days) ago whose depot has not been
   * told, and tells the depot about those whose order is still CREATED. The two-day floor keeps
   * the first run from reaching back through history; the claim keeps it to once per payment.
   *
   * An order whose status cannot be read is left alone: no answer is not evidence of a problem.
   */
  async flagUnconfirmed(now: Date): Promise<PaymentUnconfirmedSweepResult> {
    const before = new Date(now.getTime() - PaymentService.UNCONFIRMED_AFTER_MS);
    const after = new Date(now.getTime() - PaymentService.UNCONFIRMED_LOOKBACK_MS);
    const paid = await this.payments.findUnconfirmedCandidates(
      before,
      after,
      EXPIRABLE_PENDING_METHODS,
      PaymentService.EXPIRY_SWEEP_LIMIT,
    );
    const reconcile = await this.reconcileCancelledOrders(now);
    if (paid.length === 0) {
      return {
        flagged: 0,
        failed: reconcile.failed,
        reconciled: reconcile.reconciled,
        ok: reconcile.failed === 0 || reconcile.reconciled > 0,
      };
    }

    const statuses = await this.orderCoordination.getOrderStatuses(paid.map((p) => p.orderId));
    let flagged = 0;
    let failed = 0;
    for (const payment of paid) {
      if (statuses.get(payment.orderId) !== 'CREATED') continue;
      try {
        if (!(await this.payments.claimUnconfirmedNotice(payment.id))) continue;
        await this.orderCoordination.notifyPaymentEvent(
          payment.orderId,
          'UNCONFIRMED',
          payment.amount,
        );
        flagged += 1;
      } catch (error) {
        failed += 1;
        this.logger.warn(
          `Unconfirmed notice for payment ${payment.id} failed: ${(error as Error).message}`,
        );
      }
    }
    return {
      flagged,
      failed: failed + reconcile.failed,
      reconciled: reconcile.reconciled,
      ok: failed + reconcile.failed === 0 || flagged + reconcile.reconciled > 0,
    };
  }

  /**
   * Money that is PAID on an order that is already cancelled or voided.
   *
   * It should not exist: a cancel refunds what is PAID, and confirming a payment is a
   * compare-and-set from PENDING. But a payment started against an order that was cancelled in
   * the meantime (initiate has no order-status check) can still be paid afterwards, and then
   * nothing ever gives the money back. This looks for exactly that in the last two days and hands
   * it to `cancelForOrder`, which is idempotent and routes through the same refund rules (HQ
   * approval above the threshold) as an ordinary cancellation.
   *
   * An order whose status cannot be read is left alone: no answer is not evidence of a problem.
   * Only the newest payments are examined (bounded), which is where this appears: minutes after
   * the cancel, not weeks.
   */
  private async reconcileCancelledOrders(
    now: Date,
  ): Promise<{ reconciled: number; failed: number }> {
    const since = new Date(now.getTime() - PaymentService.UNCONFIRMED_LOOKBACK_MS);
    const paid = await this.payments.findPaidSince(since, PaymentService.EXPIRY_SWEEP_LIMIT);
    if (paid.length === 0) return { reconciled: 0, failed: 0 };
    const statuses = await this.orderCoordination.getOrderStatuses([
      ...new Set(paid.map((p) => p.orderId)),
    ]);
    let reconciled = 0;
    let failed = 0;
    for (const orderId of new Set(paid.map((p) => p.orderId))) {
      const status = statuses.get(orderId);
      // PPA-07: PAID but the order is still CREATED means the confirmation was lost (the call
      // is fail-open and only logged). It is idempotent on the order side, so send it again.
      if (status === 'CREATED') {
        await this.orderCoordination.confirmPaid(orderId);
        continue;
      }
      if (status !== 'CANCELLED' && status !== 'VOIDED') continue;
      try {
        await this.cancelForOrder(
          orderId,
          'Pembayaran masuk pada pesanan yang sudah dibatalkan',
          'reconciliation',
        );
        reconciled += 1;
      } catch (error) {
        failed += 1;
        this.logger.warn(
          `Reconciling the payment on cancelled order ${orderId} failed: ${(error as Error).message}`,
        );
      }
    }
    if (reconciled > 0) {
      this.logger.warn(`Refunded ${reconciled} payment(s) that were PAID on a cancelled order`);
    }
    return { reconciled, failed };
  }

  /**
   * BR: an online-paid order that is cancelled must be refunded. Refunds strictly
   * above the HQ threshold (feature 14a) do NOT settle here — they park in the
   * PENDING approval queue and settle only once HQ approves. At or below it, the
   * refund goes through immediately (unchanged behaviour).
   */
  /**
   * The refund rule the HQ queue states in prose, from the same config the queue is filled
   * from — so the subtitle and the branch below can never disagree.
   */
  refundRules(): { hqApprovalThresholdIdr: number } {
    return { hqApprovalThresholdIdr: this.config.refundApprovalThreshold };
  }

  async refund(
    id: string,
    changedBy: string,
    reason?: string,
    user?: AuthenticatedUser,
    /** DEP-26: part of the payment to return; omitted = all of it (the original behaviour). */
    amountIdr?: number,
    /** D1: park the refund for HQ whatever its size (cash the courier still holds). */
    forceQueue = false,
  ): Promise<PaymentRecord> {
    const payment = await this.getAny(id);
    await this.assertSettleableBy(user, payment);
    if (!isRefundable(payment.status)) {
      throw new PaymentNotRefundableError(payment.status);
    }
    if (
      amountIdr !== undefined &&
      (!Number.isInteger(amountIdr) || amountIdr < 1 || amountIdr > payment.amount)
    ) {
      throw new InvalidRefundAmountError(payment.amount);
    }
    const ownerDecides = !forceQueue && (await this.ownerDecidesRefund(user, payment));
    const waiting = payment.refundApproval === RefundApproval.PENDING;
    // What is actually going back. The HQ threshold, the queue row, the gateway and the order
    // all use THIS, never the payment total, so a part-refund is judged by its own size. An owner
    // who refunds a payment with a request waiting settles that request, for the sum it asks.
    const refundAmount =
      amountIdr ?? (ownerDecides && waiting ? payment.refundedAmount : null) ?? payment.amount;
    // Part-refund on a cancelled order: it is owed in full, and a payment can be refunded only
    // once, so a part would strand the rest with nothing able to return it.
    if (refundAmount < payment.amount) {
      const statuses = await this.orderCoordination.getOrderStatuses([payment.orderId]);
      if (statuses.get(payment.orderId) === 'CANCELLED') throw new PartialRefundOnCancelledOrderError();
    }
    // The depot's own franchise owner never waits on HQ, whatever the sum, and this also settles a
    // request somebody else queued. Where HQ would have looked, the courier's cash still counts.
    if (ownerDecides) {
      if (
        (waiting || refundAmount > this.config.refundApprovalThreshold) &&
        (await this.courierHoldsCash(payment))
      ) {
        throw new RefundAwaitingCourierDepositError();
      }
      return this.executeRefund(
        payment,
        changedBy,
        reason ?? payment.refundReason,
        waiting ? RefundApproval.APPROVED : RefundApproval.NONE,
        refundAmount,
      );
    }
    // Already waiting on HQ: the first request stands. Asking again must not slide the due date
    // the customer was promised, nor add another "requested" row to the audit trail.
    //
    // ...unless the new ask is for MORE (a cancellation after a part-refund was queued): then the
    // request grows to it, compare-and-set on what was read, so the customer is not left with the
    // smaller sum. The due date and requester stay as they were.
    if (waiting) {
      const queued = payment.refundedAmount ?? payment.amount;
      if (refundAmount <= queued) return payment;
      const grown = await this.payments.updateIfStatus(
        id,
        [payment.status],
        { status: payment.status, refundedAmount: refundAmount },
        { refundApproval: RefundApproval.PENDING },
      );
      await this.audit(changedBy, 'payment.refund.escalated', payment, {
        fromIdr: queued,
        toIdr: refundAmount,
        reason: reason ?? null,
      });
      // Flow 6b: whoever was told the smaller sum is told the new one before approving it.
      if (grown) this.tellDeciders(grown, refundAmount);
      return grown ?? (await this.getAny(id));
    }
    if (forceQueue || refundAmount > this.config.refundApprovalThreshold) {
      this.logger.log(
        `Refund for ${id} (${refundAmount}) queued for HQ approval by ${changedBy}`,
      );
      await this.audit(changedBy, 'payment.refund.requested', payment, {
        amountIdr: refundAmount,
        thresholdIdr: this.config.refundApprovalThreshold,
        reason: reason ?? null,
      });
      /*
       * Compare-and-set on what was read (status AND approval). The blind write it replaces
       * wrote `status: payment.status` back from a stale read: if a settlement had moved the
       * row to REFUNDED in between, this resurrected it as PAID with a pending request — a
       * second refund of money already returned.
       */
      const queued = await this.payments.updateIfStatus(
        id,
        [payment.status],
        {
          status: payment.status, // stays PAID until approved
          refundApproval: RefundApproval.PENDING,
          refundReason: reason ?? null,
          // Shown in the HQ queue as "diajukan oleh". Information only — nothing gates on it.
          refundRequestedBy: changedBy || null,
          refundDueAt: addWorkingDays(
            new Date(),
            REFUND_PROMISE_WORKING_DAYS,
            this.config.publicHolidays,
          ),
          refundedAmount: refundAmount,
        },
        { refundApproval: payment.refundApproval },
      );
      if (queued) {
        this.tellDeciders(queued, refundAmount);
        return queued;
      }
      const current = await this.getAny(id);
      // Lost to another request for the same refund: the first one stands (see above).
      if (current.refundApproval === RefundApproval.PENDING && isRefundable(current.status)) {
        return current;
      }
      throw new PaymentNotRefundableError(current.status);
    }
    return this.executeRefund(payment, changedBy, reason ?? null, RefundApproval.NONE, refundAmount);
  }

  /**
   * Flow 6b: a refund waiting in the queue is announced to the accounts that decide it. A delivery payment
   * names no depot, so the order is asked: a franchise owner decides the refunds of their own depots.
   */
  private tellDeciders({ id, orderId, depotId }: PaymentRecord, amount: number): void {
    const alert = this.refundAlert;
    if (!alert) return;
    void (async () => {
      const at = depotId ?? (await this.orderCoordination.getOrderDepot(orderId));
      await alert.requested({ paymentId: id, depotId: at, amount });
    })().catch((e: unknown) => this.logger.warn(`Refund alert for ${id} failed: ${(e as Error).message}`));
  }

  /**
   * Settlement dashboard (design 6a): network-wide unsettled (PENDING) payments
   * grouped by method with total amount + transaction count, over a date range.
   * Read-only aggregate — no pagination, one row per method with activity.
   */
  async unsettledByMethod(range: DateRange): Promise<UnsettledMethodAggregate[]> {
    return this.payments.aggregateUnsettledByMethod(range);
  }

  /**
   * Network-wide unsettled (PENDING) payments by method and AGE: how long the money has waited,
   * counted in WIB calendar days (a payment made at 03:00 WIB is yesterday in UTC, and aging it
   * by the UTC date would put it a day older than the people who made it). Aggregated in the
   * database, so every pending payment counts however many there are.
   */
  async unsettledAging(now: Date = new Date()): Promise<UnsettledAging> {
    const cells = await this.payments.aggregateUnsettledAging(
      now,
      BUSINESS_TZ,
      AGING_BUCKETS.slice(0, -1).map((b) => b.maxDays),
    );
    const byMethod = new Map<PaymentMethod, { amounts: number[]; counts: number[] }>();
    for (const c of cells) {
      const entry = byMethod.get(c.method) ?? {
        amounts: AGING_BUCKETS.map(() => 0),
        counts: AGING_BUCKETS.map(() => 0),
      };
      const bucket = Math.min(c.bucket, AGING_BUCKETS.length - 1);
      entry.amounts[bucket] = (entry.amounts[bucket] ?? 0) + c.amount;
      entry.counts[bucket] = (entry.counts[bucket] ?? 0) + c.count;
      byMethod.set(c.method, entry);
    }
    return {
      asOf: now.toISOString(),
      buckets: [...UNSETTLED_AGING_BUCKETS],
      rows: [...byMethod.entries()].map(([method, v]) => ({ method, ...v })),
    };
  }

  /**
   * Revenue-export grouping (design 10a): network-wide collected (PAID) revenue by
   * method with amount + transaction count, over a date range. Read-only aggregate.
   *
   * Owner decision, 2026-10-02: imported pre-Hydromart history counts here too.
   * order-service already normalised the old system's free text onto the five real
   * `PaymentMethod` values or 'OTHER' before answering, so the merge below is an exact
   * string match — never a guess at which enum member a label meant.
   */
  async revenueByMethod(range: DateRange): Promise<RevenueMethodRow[]> {
    const live = await this.payments.aggregateRevenueByMethod(range);
    const historical = await this.orderCoordination.getHistoricalRevenueByMethod(range);
    if (historical.length === 0) return live;
    const byMethod = new Map<string, RevenueMethodRow>(live.map((r) => [r.method, { ...r }]));
    for (const h of historical) {
      const existing = byMethod.get(h.method);
      if (existing) {
        existing.amount += h.revenue;
        existing.count += h.orders;
      } else {
        byMethod.set(h.method, {
          method: h.method as PaymentMethod | 'OTHER',
          amount: h.revenue,
          count: h.orders,
        });
      }
    }
    return [...byMethod.values()];
  }

  /**
   * COD deposit (design 2d/slice 9): PAID cash over a set of orders, as a total AND per
   * order. This is payment-service's word on "how much" — the settlement snapshots it so
   * a later refund can't silently move the debt.
   *
   * Two callers, one shape: order-service's daily report needs the split to say which
   * courier brought which part back, and delivery-service needs it because a shift's
   * expected deposit is `max(codAmount, cash PAID)` decided one order at a time (C1).
   * One answer for both means the figures on a screen cannot come from two reads that saw
   * the book at different moments.
   *
   * There used to be a second method here returning the total alone, off a second
   * aggregate query. C1 left it with no caller — the split answers both questions — so
   * it and its repository half are gone rather than kept warm.
   */
  async cashCollected(
    orderIds: string[],
    user?: AuthenticatedUser,
  ): Promise<CashCollectedSummary & { byOrder: OrderCashRow[] }> {
    await this.assertOrdersInScope(user, [...new Set(orderIds)]);
    const byOrder = await this.payments.cashByOrder(orderIds);
    return {
      total: byOrder.reduce((s, r) => s + r.amountIdr, 0),
      count: byOrder.length,
      byOrder,
    };
  }

  /**
   * Gives back the money for a counter sale being voided at the till.
   *
   * Called service-to-service by order-service, not by the cashier's token: reversing a
   * counter sale must not need a MANAGER standing at the depot, and `refundIssue` (rightly)
   * excludes the person who took the cash. A PENDING payment is failed rather than refunded
   * — nothing was ever collected to give back.
   *
   * Returns null when the order has no active payment: the sale was recorded and the money
   * leg never landed, which is exactly the case the cashier is now cleaning up.
   */
  async voidForOrder(
    orderId: string,
    reason: string,
    changedBy: string,
  ): Promise<PaymentRecord | null> {
    const active = await this.payments.findActiveByOrder(orderId);
    if (!active) return null;
    let target = active;
    if (active.status === PaymentStatus.PENDING) {
      const failed = await this.markFailed(active.id, changedBy);
      if (failed) return failed;
      // Lost to a confirmation that landed first: the money IS in, so refund it below.
      const current = await this.payments.findActiveByOrder(orderId);
      if (!current || current.status !== PaymentStatus.PAID) return current ?? null;
      target = current;
    }
    // Straight to REFUNDED, never the HQ approval queue: a counter void hands cash back
    // across the counter there and then, and parking it for approval would mean the buyer
    // has walked out with money the system still thinks it holds.
    return this.executeRefund(target, changedBy, reason, RefundApproval.NONE, target.amount);
  }

  /**
   * K2.3 — a cancelled order gives the money back, instead of a sentence saying it will.
   *
   * Cancellation never reached this service at all. The order flipped to CANCELLED, the
   * stock came back, and the customer's screen showed a red panel explaining the refund
   * rule — a paragraph, not a refund. A payment left PENDING stayed live and locked the
   * order out of every other method (K2.2); a payment left PAID stayed revenue the depot
   * no longer had.
   *
   * Deliberately NOT `voidForOrder`. That one settles straight to REFUNDED with no
   * approval because a cashier is handing cash across the counter there and then. A
   * delivery cancellation has no counter and no cashier, so it goes through `refund`,
   * which is what applies the HQ approval threshold (14a) — a high-value refund parks for
   * a human exactly as it does everywhere else.
   */
  async cancelForOrder(
    orderId: string,
    reason: string,
    changedBy: string,
  ): Promise<PaymentRecord | null> {
    const active = await this.payments.findActiveByOrder(orderId);
    // No active payment: the order was placed and the money leg never landed. Nothing owed...
    // unless a PART of it was already refunded: REFUNDED is terminal and the rest cannot go back
    // automatically. Say so on the audit trail, where finance looks, instead of reading as "nothing owed".
    if (!active) {
      const [latest] = await this.payments.findByOrderIds([orderId]);
      if (
        latest &&
        latest.status === PaymentStatus.REFUNDED &&
        latest.refundedAmount != null &&
        latest.refundedAmount < latest.amount
      ) {
        const remainderIdr = latest.amount - latest.refundedAmount;
        this.logger.error(
          `Order ${orderId} was cancelled after a part-refund: ${remainderIdr} of payment ${latest.id} is still owed to the customer`,
        );
        await this.audit(changedBy, 'payment.refund.remainder_owed', latest, { remainderIdr, reason });
      }
      return null;
    }
    if (active.status === PaymentStatus.PENDING) {
      // PAY-1 (2026-12 audit): a receipt means the money has probably arrived, so this is not
      // "nothing collected". See `holdProofForReview`.
      if (active.proofUrl) return this.holdProofForReview(active, changedBy, reason);
      // No receipt: nothing was ever collected, so there is nothing to hand back — but the row
      // must stop being active, or it goes on blocking the order it belongs to.
      const failed = await this.markFailed(active.id, changedBy, true);
      if (failed) return failed;
      // Lost the write: re-read what won it.
      const current = await this.payments.findActiveByOrder(orderId);
      // A receipt landed between the read and the write.
      if (current?.status === PaymentStatus.PENDING && current.proofUrl) {
        return this.holdProofForReview(current, changedBy, reason);
      }
      // A confirmation landed between the read and the write: the payment is PAID now and
      // must be refunded, not left as revenue on a cancelled order.
      if (!current || current.status !== PaymentStatus.PAID) return current ?? null;
      return this.refund(current.id, changedBy, reason);
    }
    return this.refund(active.id, changedBy, reason);
  }

  /**
   * PAY-1 (2026-12 audit): a cancelled order whose payment is PENDING with a receipt.
   *
   * The payer says they paid, so the money has probably reached the depot's account. Failing the
   * payment here was a dead end: `refund` needs PAID and `reconcileCancelledOrders` only reads
   * PAID, so the money ended with no order, no refund and no flag. The row stays PENDING and stays
   * on staff's screens; when they confirm it, it is PAID on a cancelled order and the next
   * `flagUnconfirmed` round hands it to `refund` (HQ approval above the threshold). When they
   * reject it, it is FAILED by a person. The trail says why it was left.
   *
   * And the depot is paged again, with the same PROOF_UPLOADED push a fresh receipt sends (it opens
   * the order, where "Konfirmasi lunas" and "Tandai gagal" are). The first push went out when the
   * receipt arrived, before this cancellation, and a cancelled order drops off the working queue, so
   * nothing else would put this payment in front of a person.
   *
   * The call is not guarded: whatever it throws makes `cancelForOrder` fail, and the PAYMENT_REVERSAL
   * outbox retries the cancel (idempotent; a replay pings again, which is fine). The HTTP adapter is
   * fail-open though (a failed push is logged, never thrown), so in production this is best-effort.
   */
  private async holdProofForReview(
    payment: PaymentRecord,
    changedBy: string,
    reason: string,
  ): Promise<PaymentRecord> {
    this.logger.warn(
      `Payment ${payment.id} on cancelled order ${payment.orderId} holds a receipt: left PENDING for staff to confirm or reject`,
    );
    await this.audit(changedBy, 'payment.cancel.proof_held', payment, {
      amountIdr: payment.amount,
      method: payment.method,
      reason,
    });
    await this.orderCoordination.notifyPaymentEvent(
      payment.orderId,
      'PROOF_UPLOADED',
      payment.amount,
    );
    return payment;
  }

  /**
   * D1 (owner, 3 Dec) — a failed delivery whose courier still holds the cash. The payment
   * stays PAID, so the courier's deposit still expects the notes, and the customer's refund
   * waits in the HQ queue for finance instead of vanishing as an instant REFUNDED.
   *
   * Only for CASH + PAID with no depotId. A counter-paid sale (depotId set) was never in a
   * courier's hands, and anything else (prepaid, PENDING, no row) has no held cash, so those
   * take the ordinary `cancelForOrder`. A replay finds the request already PENDING and
   * `refund` leaves it as it was.
   */
  async requestRefundForOrder(
    orderId: string,
    reason: string,
    changedBy: string,
  ): Promise<PaymentRecord | null> {
    const active = await this.payments.findActiveByOrder(orderId);
    if (
      active &&
      active.method === PaymentMethod.CASH &&
      active.status === PaymentStatus.PAID &&
      !active.depotId
    ) {
      // Until the courier deposits, the deposit reads this live PAID row: approving first would
      // make the held cash vanish again. The queue shows this reason beside "Setujui".
      const number = (await this.orderCoordination.getOrderNumbers([orderId]).catch(() => null))?.get(orderId);
      const held = `Uang tunai masih dipegang kurir — setujui setelah kurir menyetor (${number ?? orderId.slice(0, 8)}). ${reason}`;
      return this.refund(active.id, changedBy, held, undefined, undefined, true);
    }
    /*
     * "Ambil sendiri", paid, and now cancelled by the 24-hour sweep. Such an order is either
     * truly uncollected — or was collected and simply never handed over in the console. An
     * automatic refund would tell the customer their money is coming back for water they took, and
     * mark a payment the depot really received as returned. So it waits in the HQ queue, where
     * somebody who can ask the depot decides. A pick-up with nothing PAID has nothing to decide
     * and takes the ordinary cancellation below.
     *
     * The order is asked only after the cheap checks above fail to match, and a failed read throws
     * (the caller is an outbox row that retries) rather than guessing in favour of a refund.
     */
    if (active?.status === PaymentStatus.PAID && (await this.isPickupOrder(orderId))) {
      return this.refund(
        active.id,
        changedBy,
        `Pesanan ambil sendiri tidak diambil tepat waktu: setujui bila pelanggan memang tidak mengambil, tolak bila barang sudah diserahkan. ${reason}`,
        undefined,
        undefined,
        true,
      );
    }
    return this.cancelForOrder(orderId, reason, changedBy);
  }

  /** Whether order-service says this order is collected at the depot. Throws if it cannot say. */
  private async isPickupOrder(orderId: string): Promise<boolean> {
    return (await this.orderCoordination.getOrderForPayment(orderId))?.isPickup === true;
  }

  /**
   * What a depot's drawer should hold for a window: its PAID cash, by settlement time.
   * The cashier's shift close is measured against this, so it is deliberately the same
   * question `cashCollected` answers for a courier — asked by depot instead of by order.
   */
  async depotCashCollected(
    depotId: string,
    range: DateRange,
    cashierShiftId?: string,
  ): Promise<CashCollectedSummary> {
    return this.payments.sumDepotCash(depotId, range, cashierShiftId);
  }

  /**
   * HQ refund-approval queue (feature 14a): payments awaiting approval, newest first.
   *
   * Each row carries its order's HM-… number (§G-3). A payment row holds only the order
   * id, so this queue was the one screen that asked HQ to approve money against eight
   * hex characters while every other console showed the number.
   *
   * A franchise owner sees the requests of their own depots.
   */
  async listRefundQueue(
    input: { page?: number; limit?: number },
    user?: AuthenticatedUser,
  ): Promise<Page<RefundQueueRow>> {
    const page = Math.max(1, input.page ?? 1);
    const limit = Math.min(PaymentService.MAX_LIMIT, Math.max(1, input.limit ?? 20));
    const { items, total } =
      user?.role === PlatformRole.FRANCHISE_OWNER
        ? await this.pendingRefundsAt(depotScopeIds(user) ?? [], page, limit)
        : await this.payments.listPendingRefunds({ page, limit });
    const ids = items.map((i) => i.orderId);
    /*
     * CA-2-34: the status travels with the row so the console can say WHY a refusal is not
     * on offer, instead of drawing a button and letting the server refuse it. Same batch
     * route as the numbers, so this is one extra field, not one extra round trip.
     */
    const requesters = items.flatMap((i) =>
      i.refundRequestedBy && ACCOUNT_ID.test(i.refundRequestedBy) ? [i.refundRequestedBy] : [],
    );
    const [numbers, statuses, names] = await Promise.all([
      this.orderCoordination.getOrderNumbers(ids),
      this.orderCoordination.getOrderStatuses(ids),
      this.accountNames?.(requesters) ?? new Map<string, string>(),
    ]);
    const decorated = items.map((i) => ({
      ...i,
      orderNumber: numbers.get(i.orderId) ?? null,
      orderStatus: statuses.get(i.orderId) ?? null,
      refundRequestedByName: (i.refundRequestedBy && names.get(i.refundRequestedBy)) || null,
    }));
    return buildPage(decorated, total, page, limit);
  }

  /**
   * The waiting refunds of some depots, newest first. A delivery payment names no depot, so
   * order-service is asked; when it cannot answer, the queue fails instead of looking empty.
   *
   * ponytail: reads the whole network's queue (tens of rows). Store the order's depot on the
   * payment if that queue ever grows to thousands.
   */
  private async pendingRefundsAt(
    depotIds: readonly string[],
    page: number,
    limit: number,
  ): Promise<{ items: PaymentRecord[]; total: number }> {
    const mine: PaymentRecord[] = [];
    for (let p = 1, more = true; more; p += 1) {
      const batch = await this.payments.listPendingRefunds({ page: p, limit: PaymentService.MAX_LIMIT });
      const orderIds = batch.items.flatMap((i) => (i.depotId ? [] : [i.orderId]));
      const depots = await this.orderCoordination
        .getOrderDepotsStrict(orderIds)
        .catch((error: unknown) => {
          // One orphan payment must not close the queue for good: read the orders that do exist.
          if (error instanceof UnknownOrdersError) return this.orderCoordination.getOrderDepots(orderIds);
          this.logger.warn(`Order depots unavailable for the refund queue: ${(error as Error).message}`);
          throw new ServiceUnavailableException('Depot pesanan belum bisa dipastikan sekarang; coba lagi nanti.');
        });
      mine.push(...batch.items.filter((i) => depotIds.includes(i.depotId ?? depots.get(i.orderId) ?? '')));
      more = p * PaymentService.MAX_LIMIT < batch.total;
    }
    return { items: mine.slice((page - 1) * limit, page * limit), total: mine.length };
  }

  /**
   * D1 follow-up: does the courier still hold this order's cash? Fails CLOSED when nobody can say.
   */
  private async courierHoldsCash(payment: PaymentRecord): Promise<boolean> {
    if (!this.courierDeposit || payment.method !== PaymentMethod.CASH || payment.depotId) return false;
    const status = await this.courierDeposit.statusFor(payment.orderId).catch((error: unknown) => {
      this.logger.warn(`courier deposit lookup failed: ${(error as Error).message}`);
      throw new CourierDepositUnreadableError();
    });
    return status === 'AWAITING_DEPOSIT';
  }

  /**
   * HQ approves a queued refund → it settles now (finance/super-admin), or the franchise owner of
   * the depot does.
   */
  async approveRefund(
    id: string,
    changedBy: string,
    opts: { isSuperAdmin?: boolean; user?: AuthenticatedUser } = {},
  ): Promise<PaymentRecord> {
    const payment = await this.getAny(id);
    const isOwner = await this.ownerDecidesRefund(opts.user, payment);
    if (payment.refundApproval !== RefundApproval.PENDING) {
      throw new RefundNotPendingError();
    }
    // PPA-04: four-eyes. `refundRequestedBy` was recorded "information only", so whoever asked
    // for the money back could also release it. The superuser is the owner's stated exception, and
    // so is the franchise owner of the depot: it is their own money.
    if (
      payment.refundRequestedBy &&
      payment.refundRequestedBy === changedBy &&
      !opts.isSuperAdmin &&
      !isOwner
    ) {
      throw new RefundSelfApprovalError();
    }
    // D1 follow-up: cash the courier still holds stays PAID so the deposit asks for it. Approving
    // moves it to REFUNDED and the ask disappears, so wait until a deposit lists the order.
    // Fails CLOSED. The superuser may override for a courier who never deposits (audited).
    const beforeDeposit = await this.courierHoldsCash(payment);
    if (beforeDeposit && !opts.isSuperAdmin) throw new RefundAwaitingCourierDepositError();
    try {
      const refunded = await this.executeRefund(
        payment,
        changedBy,
        payment.refundReason,
        RefundApproval.APPROVED,
        // What the queue row recorded: the part that was asked for, or the whole payment.
        payment.refundedAmount ?? payment.amount,
      );
      if (beforeDeposit) {
        await this.audit(changedBy, 'payment.refund.approved_before_deposit', payment, {
          amountIdr: payment.refundedAmount ?? payment.amount,
        });
      }
      return refunded;
    } catch (error) {
      // The claim failed because a reject (or another approve) settled the request first:
      // from this caller's side the request is simply no longer pending.
      if (error instanceof PaymentNotRefundableError) throw new RefundNotPendingError();
      throw error;
    }
  }

  /**
   * HQ rejects a queued refund → no money moves; payment stays PAID.
   *
   * CA-2-34, the owner's rule: **a cancelled order that was paid gets its money back.**
   * Rejection used to be available on any queued row, so a refund raised against an order
   * that was already CANCELLED could simply be refused — and then the customer's money sat
   * with the business, the payment stayed PAID, and nothing was ever said to them. The
   * order was over; the money stayed. Refusal is for disputes on orders that are still
   * standing, not for orders nobody is going to fulfil.
   *
   * Reads the order's status through the batch route the refund queue already uses, and
   * **fails CLOSED**: if order-service cannot say, we cannot prove the order was not
   * cancelled, and refusing to reject is the answer that cannot take somebody's money by
   * accident. HQ retries; nothing is lost but a minute.
   */
  async rejectRefund(
    id: string,
    changedBy: string,
    reason: string,
    user?: AuthenticatedUser,
  ): Promise<PaymentRecord> {
    const payment = await this.getAny(id);
    // Refuses a franchise owner another depot's request.
    await this.ownerDecidesRefund(user, payment);
    if (payment.refundApproval !== RefundApproval.PENDING) {
      throw new RefundNotPendingError();
    }

    const statuses = await this.orderCoordination.getOrderStatuses([payment.orderId]);
    const status = statuses.get(payment.orderId);
    if (!status) throw new RefundOrderUnreadableError();
    if (status === 'CANCELLED') throw new RefundOnCancelledOrderError();

    // Claimed BEFORE the audit and on the approval state that was read: an approval that
    // settled the refund in between must win, not be overwritten back to PAID/REJECTED with
    // the customer already paid. The loser leaves no "rejected" row for a request that was not.
    const rejected = await this.payments.updateIfStatus(
      id,
      [PaymentStatus.PAID],
      {
        status: payment.status, // stays PAID
        refundApproval: RefundApproval.REJECTED,
        refundReason: reason,
        // The amount on a pending row was a REQUEST. Left behind it reads as money returned on a
        // payment that is still PAID.
        refundedAmount: null,
      },
      { refundApproval: RefundApproval.PENDING },
    );
    if (!rejected) throw new RefundNotPendingError();

    this.logger.log(`Refund ${id} rejected by ${changedBy}`);
    /*
     * success:false — a refused approval is a decision someone made, and the record of who
     * refused what is exactly as load-bearing as the record of who approved.
     *
     * CA-2-34: the REJECTOR's reason, with no fallback to `payment.refundReason`. That
     * fallback wrote the REQUESTER's words into the rejection record, so the audit read as
     * though the person refusing had given the reason the person asking had given.
     */
    await this.audit(
      changedBy,
      'payment.refund.rejected',
      payment,
      // DEP-26: the amount that was asked for, which for a part-refund is not the payment total.
      { amountIdr: payment.refundedAmount ?? payment.amount, reason },
      false,
    );
    return rejected;
  }

  /**
   * O5: which methods this deployment can actually take.
   *
   * The screen had no way to ask, so it offered all five and let two of them fail at the
   * gateway. Derived from configuration rather than stored per depot: what makes them
   * impossible today is one missing URL for the whole platform, and a per-depot switch
   * would be a lever that moves nothing until a gateway exists.
   */
  async availableMethods(): Promise<Record<PaymentMethod, boolean>> {
    const online = this.gateway.isConfigured();
    return {
      // Cash-on-delivery follows its feature flag; the rest are configuration facts.
      [PaymentMethod.CASH]: await this.codEnabled(),
      [PaymentMethod.TRANSFER]: true,
      [PaymentMethod.QRIS]: true,
      [PaymentMethod.EWALLET]: online,
      [PaymentMethod.VA]: online,
    };
  }

  private async codEnabled(): Promise<boolean> {
    return this.flags ? this.flags.isEnabled('payments.cash_on_delivery') : true;
  }

  /** Settles a refund: gateway call (online methods) then PAID → REFUNDED. */
  private async executeRefund(
    payment: PaymentRecord,
    changedBy: string,
    reason: string | null,
    approval: RefundApproval,
    /** DEP-26: the amount going back, stated by every caller (no default to misread). */
    amount: number,
  ): Promise<PaymentRecord> {
    const patch: PaymentStatusPatch = {
      status: PaymentStatus.REFUNDED,
      refundedAt: new Date(),
      refundReason: reason,
      refundedAmount: amount,
      refundApproval: approval,
    };

    // B-9: CLAIM FIRST. The status move used to happen after the gateway call and matched
    // on `id` alone, so two concurrent refunds both passed the isRefundable check and both
    // sent money back — the customer was paid twice and nothing recorded that it happened.
    // Moving the row out of a refundable status is what makes exactly one caller the
    // refunder, and it only counts if it happens before we spend anything.
    // The approval state read by the caller is part of the claim: a request that HQ rejected
    // (or another actor already settled) must not be executed from a stale read.
    const claimed = await this.payments.updateIfStatus(payment.id, [payment.status], patch, {
      refundApproval: payment.refundApproval,
    });
    if (!claimed) {
      throw new PaymentNotRefundableError(payment.status);
    }

    if (isOnlineMethod(payment.method) && payment.reference) {
      try {
        const result = await this.gateway.refund(payment.reference, amount);
        patch.gatewayData = result.raw;
      } catch (error) {
        // Hand the claim back so a retry is possible. A crash between the claim and this
        // revert leaves the payment REFUNDED without the money having moved — visible in
        // reconciliation and fixable, unlike paying the customer a second time.
        //
        // Restores what the claim overwrote, from the snapshot we read: a queued request
        // already carried its amount and reason, and HQ's approval was working from them.
        // Conditional on REFUNDED so it cannot clobber a state someone else moved it to, and
        // a failed revert is logged loudly instead of swallowed — a payment stuck REFUNDED
        // with no money moved is exactly what reconciliation has to be told about.
        const reverted = await this.payments
          .updateIfStatus(payment.id, [PaymentStatus.REFUNDED], {
            status: payment.status,
            refundedAt: null,
            refundApproval: payment.refundApproval,
            refundedAmount: payment.refundedAmount,
            refundReason: payment.refundReason,
          })
          .catch(() => null);
        if (!reverted) {
          this.logger.error(
            `Payment ${payment.id} is REFUNDED but the gateway refund failed and the claim could not be handed back — reconcile by hand`,
          );
        }
        this.logger.error(`Gateway refund failed for ${payment.id}: ${(error as Error).message}`);
        throw new GatewayUnavailableError();
      }
    }
    this.logger.log(`Payment ${payment.id} refunded by ${changedBy}`);
    // Still conditional on the row being the one we claimed; falls back to the claim's own
    // result (which already carries every field but the gateway's raw payload).
    // `refundSettledAt` is stamped only here, after the gateway answered: the order's refunded
    // total counts rows that carry it, so a claim handed back above never inflates the total.
    // A database error here, after the money moved, must not turn a settled refund into a 500
    // (a retry would meet PaymentNotRefundableError). The unmarked row is still counted by the
    // order total once it is older than the in-flight window.
    const updated =
      (await this.payments
        .updateIfStatus(payment.id, [PaymentStatus.REFUNDED], {
          ...patch,
          refundSettledAt: new Date(),
        })
        .catch((error: Error) => {
          this.logger.error(
            `Refund of payment ${payment.id} moved money but the settled stamp was not written: ${error.message}`,
          );
          return null;
        })) ?? claimed;
    // H-29: recorded AFTER the money moved, so the trail never claims a refund that the
    // gateway refused. `approval` distinguishes an HQ-approved settlement from one under
    // the threshold that needed nobody — that difference is the whole point of the queue.
    await this.audit(changedBy, 'payment.refund.settled', payment, {
      amountIdr: amount,
      method: payment.method,
      approval,
      reason,
    });
    // Record the refund on the order for per-depot reconciliation. Fail-open: the refund
    // is already settled, so a coordination hiccup must never surface as a payment error.
    // HD-6 A3: the ORDER'S refunded total, not just this payment's part. The order sets the value
    // it is given, so sending a lone amount let a second part-refund overwrite the first; the sum
    // over the order's refunded payments is the same on a retry, so it cannot double either.
    // The total is read inside the guard too: a database blip after the money moved must not turn
    // a settled refund into an error (a retry would then meet PaymentNotRefundableError).
    try {
      await this.orderCoordination.notifyRefunded(
        payment.orderId,
        await this.payments.refundedTotalForOrder(payment.orderId),
      );
    } catch (error) {
      this.logger.error(
        `Refund of payment ${payment.id} settled but the order was not told: ${(error as Error).message}`,
      );
    }
    return updated;
  }

  /**
   * Settles a payment from a signed provider webhook. Verifies the HMAC-SHA256
   * signature over `${reference}.${event}`, then applies the outcome. Unknown
   * references and already-settled payments are ignored (idempotent).
   */
  async handleWebhook(payload: WebhookPayload): Promise<{ handled: boolean }> {
    if (!this.verifySignature(payload)) {
      throw new InvalidWebhookSignatureError();
    }
    const payment = await this.payments.findByReference(payload.reference);
    if (!payment || payment.status !== PaymentStatus.PENDING) {
      return { handled: false };
    }
    // Compare-and-set (B-9): only the delivery that actually moves the payment out of PENDING
    // settles it. Two deliveries racing (a provider retry against its own first attempt) both
    // read PENDING above; the loser claims nothing, confirms nothing and is acknowledged.
    const claimed =
      payload.event === 'PAID'
        ? await this.payments.updateIfStatus(payment.id, [PaymentStatus.PENDING], {
            status: PaymentStatus.PAID,
            paidAt: new Date(),
          })
        : await this.payments.updateIfStatus(payment.id, [PaymentStatus.PENDING], {
            status: PaymentStatus.FAILED,
            failedAt: new Date(),
          });
    if (!claimed) return { handled: false };
    if (payload.event === 'PAID') {
      // A settled payment confirms the order (CREATED→CONFIRMED). Fail-open, idempotent.
      await this.orderCoordination.confirmPaid(payment.orderId);
    }
    return { handled: true };
  }

  /**
   * Records one refund decision to the shared audit trail (H-29).
   *
   * Fail-open by construction — see recordAuditEvent. The refund has already settled by
   * the time this runs, so it cannot be allowed to throw; a dropped entry is logged at
   * `error` rather than silently lost.
   */
  private async audit(
    changedBy: string,
    action: string,
    payment: PaymentRecord,
    metadata: Record<string, unknown>,
    success = true,
  ): Promise<void> {
    await recordAuditEvent(
      {
        authServiceUrl: this.config.authServiceUrl,
        internalServiceKey: this.config.internalServiceKey,
      },
      {
        action,
        // auth's ingest takes an account UUID only and answered 400 to a system name
        // ('reconciliation', 'tracking-link'), dropping the row; the name rides in metadata.
        actorId: ACCOUNT_ID.test(changedBy) ? changedBy : null,
        target: payment.reference ?? payment.id,
        success,
        /*
         * `depotId` is what the depot-scoped audit view (design 8b) filters on, and without
         * it every refund was HQ-only: a depot could not see a refund taken against its own
         * sale. ponytail: `payment.depotId` is set for counter sales only (see the schema
         * note on the column), so a refund on a DELIVERY order still reaches this trail
         * with a null depot and stays visible to head office alone. Fixing that means
         * asking order-service for the order's depot on the refund path — a round trip on
         * a money path, for a filter.
         */
        metadata: {
          ...metadata,
          ...(ACCOUNT_ID.test(changedBy) ? {} : { by: changedBy || 'system' }),
          paymentId: payment.id,
          orderId: payment.orderId,
          depotId: payment.depotId,
        },
      },
      this.logger,
    );
  }

  /**
   * Q-15: the HMAC used to cover `${reference}.${event}` only — two fields of the
   * request, and no timestamp. Any field the provider added later would have arrived
   * unauthenticated, and a captured PAID callback stayed valid forever. It now covers
   * every field except the signature, and the request must be fresh.
   */
  private verifySignature(payload: WebhookPayload, now = Date.now()): boolean {
    if (!isWebhookFresh(Number(payload.timestamp), now)) {
      this.logger.warn(
        `Webhook for ${payload.reference} rejected: timestamp ${payload.timestamp} outside the replay window`,
      );
      return false;
    }
    const expected = createHmac('sha256', this.config.webhookSecret)
      .update(webhookSigningPayload(payload as unknown as Record<string, unknown>))
      .digest('hex');
    const provided = payload.signature ?? '';
    if (provided.length !== expected.length) {
      return false;
    }
    return timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
  }

  private assertTransition(from: PaymentStatus, to: PaymentStatus): void {
    if (!canTransition(from, to)) {
      throw new InvalidPaymentTransitionError(from, to);
    }
  }

  private offlineInstruction(method: PaymentMethod, atCounter: boolean): string {
    switch (method) {
      case PaymentMethod.CASH:
        // A counter sale has no courier and no delivery — the cash is already on the till.
        return atCounter
          ? 'Tunai dibayar di kasir depot.'
          : 'Bayar tunai ke kurir saat pesanan tiba.';
      case PaymentMethod.TRANSFER:
        return 'Transfer ke rekening bank depot dan simpan bukti transfernya.';
      case PaymentMethod.QRIS:
        // Static QRIS displayed at the depot, paid directly to the depot and
        // confirmed by staff — no gateway, settles manually like TRANSFER.
        return 'Pindai QRIS depot lalu tunjukkan bukti bayar ke staf.';
      default:
        return 'Ikuti petunjuk pembayaran dari penyedia pembayaran.';
    }
  }

  private async search(
    input: ListPaymentsInput & { customerId?: string },
  ): Promise<Page<PaymentRecord>> {
    const page = Math.max(1, input.page ?? 1);
    const limit = Math.min(PaymentService.MAX_LIMIT, Math.max(1, input.limit ?? 20));
    const { items, total, nextCursor } = await this.payments.search({
      page,
      limit,
      cursor: input.cursor,
      customerId: input.customerId,
      orderId: input.orderId,
      status: input.status,
    });
    return buildPage(items, total, page, limit, nextCursor);
  }
}
