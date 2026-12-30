import { PaymentMethod, PaymentStatus, RefundApproval } from '../../domain/payment';

export interface PaymentRecord {
  id: string;
  orderId: string;
  customerId: string;
  method: PaymentMethod;
  status: PaymentStatus;
  amount: number;
  reference: string | null;
  instruction: string | null;
  gatewayData: string | null;
  paidAt: Date | null;
  failedAt: Date | null;
  refundedAt: Date | null;
  refundReason: string | null;
  /** Who raised a refund that parked for HQ: a user id, or `order-service` for a cancellation. */
  refundRequestedBy: string | null;
  /** When the refund promise (3 working days from the request) falls due; null before it parks. */
  refundDueAt: Date | null;
  refundedAmount: number | null;
  refundApproval: RefundApproval;
  cashReceived: number | null;
  changeGiven: number | null;
  /** Depot whose drawer took the money; set only for a counter sale. */
  depotId: string | null;
  /** C2: the drawer this counter payment landed in. Null for delivery and for history. */
  cashierShiftId: string | null;
  /**
   * K2.1: the receipt the payer uploaded, or null when there is none.
   *
   * Most payments have none and should: CASH is handed over and witnessed, and EWALLET/VA
   * are not accepted at all (O5). Only TRANSFER and QRIS produce a receipt — and even
   * there the customer may pay and never upload. That last case is the point: an operator
   * must be able to SEE "belum diunggah" rather than guess it before pressing Konfirmasi.
   */
  proofUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreatePaymentData {
  orderId: string;
  customerId: string;
  method: PaymentMethod;
  amount: number;
  reference: string | null;
  instruction: string | null;
  gatewayData: string | null;
  depotId?: string | null;
  /** C2: the drawer this counter payment landed in. Null for delivery and for history. */
  cashierShiftId?: string | null;
}

export interface PaymentStatusPatch {
  status: PaymentStatus;
  paidAt?: Date | null;
  failedAt?: Date | null;
  refundedAt?: Date | null;
  refundSettledAt?: Date | null;
  refundReason?: string | null;
  refundRequestedBy?: string | null;
  refundDueAt?: Date | null;
  refundedAmount?: number | null;
  refundApproval?: RefundApproval;
  reference?: string | null;
  instruction?: string | null;
  gatewayData?: string | null;
  cashReceived?: number | null;
  changeGiven?: number | null;
}

export interface PaymentQuery {
  customerId?: string;
  orderId?: string;
  status?: PaymentStatus;
  page: number;
  limit: number;
  /** Opaque keyset cursor from the previous page's `nextCursor` (audit Q-16). */
  cursor?: string;
}

/** Unsettled money in one (method, age bucket) cell. */
export interface UnsettledAgingCell {
  method: PaymentMethod;
  /** Index into the boundaries the caller passed. */
  bucket: number;
  amount: number;
  count: number;
}

/** One method's unsettled (PENDING) total + transaction count, network-wide. */
export interface UnsettledMethodAggregate {
  method: PaymentMethod;
  amount: number;
  count: number;
}

/** COD cash a courier owes: PAID cash payments summed over a set of orders. */
export interface CashCollectedSummary {
  total: number;
  count: number;
}

/** PAID cash on one order (whole IDR), for callers that need the per-order split. */
export interface OrderCashRow {
  orderId: string;
  amountIdr: number;
}

/** HD-6 H2: what one order's payments came to, in one window, by method (and age for pending). */
export interface MoneyOrderRow {
  orderId: string;
  /** The depot whose drawer took it: set only for a counter sale, null for a delivery order. */
  counterDepotId: string | null;
  method: PaymentMethod;
  /** Age bucket of a pending payment (index into the caller's boundaries); 0 for the other kinds. */
  bucket: number;
  amountIdr: number;
  count: number;
  /** Collected only: the latest `paidAt` among the row's payments. Null or absent for the other kinds. */
  lastPaidAt?: Date | null;
}

export type MoneyKind = 'collected' | 'pending' | 'refunded';

export interface DateRange {
  from?: Date;
  to?: Date;
}

export interface PaymentRepository {
  /**
   * Attach a payer's receipt. Narrow on purpose: uploading a proof is not a status change,
   * and `update` demands a status — routing this through it would make every proof upload
   * rewrite the payment's state.
   */
  /**
   * Stores the receipt only if the payment has none yet (compare-and-set on proofUrl IS NULL).
   * `attached` is false when another upload got there first; the record returned is then the
   * existing one, untouched. The receipt is evidence, so the first one stands.
   * `onlyPending` (HD-4, the tracking link): also only while the payment is PENDING, so a receipt
   * never lands on a row a sweep, a cancellation or staff settled a moment earlier.
   */
  attachProofIfFirst(
    id: string,
    proofUrl: string,
    opts?: { onlyPending?: boolean },
  ): Promise<{ record: PaymentRecord; attached: boolean }>;

  /**
   * Retention: payments whose receipt photo is past its window, oldest first, bounded.
   *
   * The window runs from settlement (`paidAt`), falling back to `createdAt` for a transfer
   * that was never confirmed — a receipt uploaded against a payment nobody settled is still a
   * photograph of somebody's banking app, and it has no other clock. Only rows that STILL hold
   * a proof are returned, which is what makes the sweep resumable: a row leaves this list the
   * moment its pointer is cleared.
   *
   * PAY-1 (2026-12 audit): PENDING rows are never returned, however old. The receipt is the only
   * evidence that unconfirmed money may have arrived; purging it would also put the row back
   * under the expiry sweep, which fails every PENDING row that has no receipt.
   */
  findProofsSettledBefore(
    cutoff: Date,
    limit: number,
  ): Promise<{ id: string; proofUrl: string }[]>;
  /** Drop the receipt pointer once the object is gone. The payment row itself is kept. */
  clearProof(id: string): Promise<void>;

  create(data: CreatePaymentData): Promise<PaymentRecord>;
  findById(id: string): Promise<PaymentRecord | null>;
  /** Active = PENDING or PAID. Used to enforce one live payment per order. */
  findActiveByOrder(orderId: string): Promise<PaymentRecord | null>;
  findByReference(reference: string): Promise<PaymentRecord | null>;
  /**
   * K2.2: PENDING rows of the given methods created before `before`, oldest first.
   *
   * Bounded by `limit` because this is a sweep: the backlog on a stack that has never had
   * one is unbounded by definition, and a first run that tries to walk all of it in one
   * request is how a sweep times out and never completes at all. Whatever it does not
   * reach is still stale on the next tick.
   *
   * PAY-1 (2026-12 audit): a row that carries a receipt is never returned. The payer says they
   * paid, so the money has probably arrived; FAILED is a dead end (nothing refunds it), and only
   * a human may decide it. Such a row stays PENDING until staff confirm or reject it.
   */
  findStalePending(
    before: Date,
    methods: readonly PaymentMethod[],
    limit: number,
  ): Promise<PaymentRecord[]>;
  /**
   * PENDING rows of the given methods created in [after, before) that have not been reminded,
   * oldest first, bounded. Catch-up by design: a payment missed by one sweep is still due on
   * the next, until it ages out at `after` (when the expiry sweep takes it).
   *
   * PAY-1 (2026-12 audit): a row that carries a receipt is left out. The reminder asks the buyer to
   * complete the payment, and this one has already paid and is waiting for staff to check it.
   */
  findReminderDue(
    before: Date,
    after: Date,
    methods: readonly PaymentMethod[],
    limit: number,
  ): Promise<PaymentRecord[]>;
  /**
   * Claim the right to remind this payment: true for exactly one caller, and only while it is
   * still PENDING. The claim is made BEFORE the nudge is sent, so a nudge is never doubled; the
   * price is that a send that dies after the claim is not retried.
   */
  claimReminder(id: string): Promise<boolean>;
  /**
   * PAID rows of the given methods settled in [after, before) whose depot has not yet been
   * told the order is unconfirmed, oldest first, bounded.
   */
  findUnconfirmedCandidates(
    before: Date,
    after: Date,
    methods: readonly PaymentMethod[],
    limit: number,
  ): Promise<PaymentRecord[]>;
  /**
   * PAID rows settled since `after` that are not already waiting on an HQ refund decision, NEWEST
   * first, bounded. The pool the cancelled-order reconciliation checks against order status.
   */
  findPaidSince(after: Date, limit: number): Promise<PaymentRecord[]>;
  /** Claim the right to tell the depot about this payment; true for exactly one caller. */
  claimUnconfirmedNotice(id: string): Promise<boolean>;
  search(
    query: PaymentQuery,
  ): Promise<{ items: PaymentRecord[]; total: number; nextCursor: string | null }>;
  /**
   * Every payment recorded against these orders, newest first.
   *
   * Depot reconciliation reads it. The depot cannot come from the payment row: `depotId` is
   * set only for a counter sale (see the field note above), so filtering payments by depot
   * would answer with the till and call it the depot. The caller passes the ids of orders it
   * already read under its own depot scope instead, and this answers for exactly those.
   */
  findByOrderIds(orderIds: string[]): Promise<PaymentRecord[]>;
  /**
   * Customers with repeated refunds in a window — the one fraud signal this platform can
   * already answer without interpretation. A refund is a settled fact with a timestamp and an
   * owner; nothing has to be guessed about intent to count them.
   */
  /**
   * CA-2-59: money refunded per depot in a window, for the network P&L.
   *
   * By `refundedAt` and half-open `[from, to)` — the window is about when money went back,
   * and a month boundary belongs to exactly one month. Depots with no refunds are absent;
   * the caller reads that as zero.
   */
  refundedTotalByDepot(
    depotIds: readonly string[],
    from: Date,
    to: Date,
  ): Promise<Map<string, number>>;
  /**
   * PLP-13: the same refunds, one row per refunded payment with its order, so the P&L can
   * leave out refunds of orders that no longer count as sales (cancelled/voided orders are
   * already absent from revenue; subtracting their refund again counts it twice).
   */
  /**
   * HD-6 A3: everything refunded on ONE order, summed over its REFUNDED payments (an order can
   * carry several: a part-refund, then a re-take). The order records this total, so the notice is
   * a SET of the running sum and a retried webhook cannot double it.
   */
  refundedTotalForOrder(orderId: string): Promise<number>;
  refundedByOrder(
    depotIds: readonly string[],
    from: Date,
    to: Date,
    take: number,
  ): Promise<{ depotId: string; orderId: string; refundedIdr: number }[]>;
  refundCountsByCustomer(
    from: Date,
    to: Date,
    minRefunds: number,
  ): Promise<{ customerId: string; refunds: number; amountIdr: number }[]>;
  /** Cross-depot HQ queue: payments with a PENDING refund approval, newest first. */
  listPendingRefunds(query: { page: number; limit: number }): Promise<{
    items: PaymentRecord[];
    total: number;
  }>;
  /** Network-wide unsettled (PENDING) payments grouped by method over a date range. */
  aggregateUnsettledByMethod(range: DateRange): Promise<UnsettledMethodAggregate[]>;
  /**
   * PENDING payments by method and by AGE, aggregated in the database.
   *
   * Age is the number of WIB calendar days between the day the payment was made and the day of
   * `asOf`, never below 0. `maxDays[i]` is the oldest age that still belongs to bucket `i`; an
   * age past the last boundary falls in the bucket after it. Aggregated here, not in Node,
   * because pending rows never expire: reading them all would drop the newest once there were
   * enough of them, and those are the ones finance looks at first.
   */
  aggregateUnsettledAging(
    asOf: Date,
    tz: string,
    maxDays: readonly number[],
  ): Promise<UnsettledAgingCell[]>;
  /** Network-wide collected (PAID) revenue grouped by method over a date range. */
  aggregateRevenueByMethod(range: DateRange): Promise<UnsettledMethodAggregate[]>;
  /**
   * PAID cash over the given orders — the courier's COD deposit due — kept per order.
   *
   * Per order and not summed because both callers need the split: order-service's daily
   * report groups it by courier (and the courier is on the ORDER, not on the payment, so
   * the grouping cannot happen here), and delivery-service compares each order's PAID
   * cash against the COD on its delivery row (C1). Orders with no PAID cash payment are
   * simply absent rather than returned as zero rows.
   */
  cashByOrder(orderIds: string[]): Promise<OrderCashRow[]>;
  /**
   * Sum of PAID cash a depot took over a window, by `paidAt` — what should be in that
   * drawer. Bounded by settlement time, not creation: a sale rung up before the shift and
   * settled during it is cash this cashier is holding.
   */
  /**
   * C2: a depot's PAID cash. Given a shift id, it answers for THAT drawer — its own
   * payments, plus any that predate the column and fall in the window. Given none, it is
   * the whole depot over the window, which is what the daily report wants.
   */
  sumDepotCash(
    depotId: string,
    range: DateRange,
    cashierShiftId?: string,
  ): Promise<CashCollectedSummary>;
  /**
   * HD-6 H2: per-order money in `[from, to)`, newest rows not first: at most `limit` rows (the
   * caller asks for one more than it will take, to tell "exactly full" from "cut off").
   *  - collected: PAID and part-refunded payments by `paidAt`, at what was kept (KEPT_AMOUNT).
   *  - pending: PENDING payments by `createdAt`, aged in WIB days at `aging.asOf` into `aging` buckets.
   *  - refunded: SETTLED refunds by `refundedAt`, at the refunded part.
   * Counter payments are read only for `depotIds`; delivery payments (no depot of their own on this
   * table) are read NETWORK-WIDE and placed by order-service afterwards, so `limit` counts them all.
   * Upgrade path: an order-depot column on `payments` would let those be filtered here too.
   */
  moneyByOrder(
    kind: MoneyKind,
    window: { from: Date; to: Date },
    limit: number,
    aging: { asOf: Date; tz: string; maxDays: readonly number[] },
    depotIds: readonly string[],
  ): Promise<MoneyOrderRow[]>;
  update(id: string, patch: PaymentStatusPatch): Promise<PaymentRecord>;

  /**
   * Compare-and-set on status: apply `patch` only if the row is still in one of
   * `expected`. Returns null when it was not — someone else moved it first.
   *
   * B-9: refund read the payment, checked isRefundable, called the gateway and THEN
   * updated on `id` alone. Two concurrent refunds both read PAID, both passed the check,
   * and both reached the gateway — the customer was paid back twice. A status predicate on
   * the write is what makes exactly one caller win, and it has to be claimed BEFORE the
   * gateway call, not after.
   *
   * `onlyIf.refundApproval` narrows the claim further: a refund request lives on a PAID row
   * (status does not move until HQ approves), so "still PAID" cannot tell an approved or
   * rejected request from the pending one the caller read. Without it a reject that read
   * PENDING could write over an approval that had already paid the customer.
   *
   * `onlyIf.noProof` (PAY-1, 2026-12 audit) is the same guard for an AUTOMATIC failure: the sweep
   * and the cancellation read the row before they write it, and a receipt can land in between.
   * Such a row stays PENDING for a human. A human's own reject never sets it.
   */
  updateIfStatus(
    id: string,
    expected: PaymentStatus[],
    patch: PaymentStatusPatch,
    onlyIf?: { refundApproval?: RefundApproval; noProof?: boolean },
  ): Promise<PaymentRecord | null>;
}
