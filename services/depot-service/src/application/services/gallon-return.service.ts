import { Inject, Injectable, Logger } from '@nestjs/common';

import { Approval, ApprovalType } from '../../domain/approval';
import { GallonCondition } from '../../domain/gallon-return';
import { InventoryItemType } from '../../domain/inventory';
import { DepotNotFoundError, GallonOverReturnError } from '../../domain/errors';
import { DepotConfigService } from '../../config/depot-config.service';
import { buildPage, Page } from '../pagination';
import { DepotRepository } from '../ports/depot.repository';
import { GallonIssueRepository } from '../ports/gallon-issue.repository';
import {
  GallonReturnRecord,
  GallonReturnRepository,
  GallonReturnSummary,
} from '../ports/gallon-return.repository';
import { DEPOT_TOKENS } from '../tokens';
import { ApprovalService } from './approval.service';
import { InventoryService } from './inventory.service';

export interface RecordReturnInput {
  customerId?: string | null;
  quantity: number;
  condition?: GallonCondition;
  depositRefunded?: number;
  note?: string | null;
  /** DEP-07: one random value per form submission; the same one again returns the same row. */
  idempotencyKey?: string | null;
}

/** Courier handover return (design 2e): linked to an order, deposit derived from config. */
export interface CourierReturnInput {
  orderId: string;
  customerId?: string | null;
  quantity: number;
  condition?: GallonCondition;
  note?: string | null;
}

/**
 * HD-6 (#24-A): the empties a customer handed over at the counter while buying a refill,
 * booked from the sale that took them. Same shape as a courier handover; no condition (a
 * counter empty is accepted as it is) and no courier.
 */
export interface CounterReturnInput {
  orderId: string;
  customerId?: string | null;
  quantity: number;
}

/**
 * Empty-gallon returns / deposit refunds (PRD Module 11 retur galon). A depot-scoped
 * append-only ledger of empties handed back and the deposit refunded. Standalone —
 * it does not yet increment the depot's GALON stock line.
 *
 * ponytail: pure ledger. Wiring GOOD returns into GALON inventory (an ADJUSTMENT
 * movement per return) is the follow-up when ops wants reconciled empty-gallon stock.
 */
@Injectable()
export class GallonReturnService {
  constructor(
    @Inject(DEPOT_TOKENS.GallonReturnRepository) private readonly returns: GallonReturnRepository,
    @Inject(DEPOT_TOKENS.GallonIssueRepository) private readonly issues: GallonIssueRepository,
    @Inject(DEPOT_TOKENS.DepotRepository) private readonly depots: DepotRepository,
    private readonly config: DepotConfigService,
    private readonly approvals: ApprovalService,
    // CA-2-57: a return is empties coming BACK, so the physical GALON line goes up.
    private readonly inventory: InventoryService,
  ) {
    // DEP-05: a rejected deposit refund goes back on the customer's books (see below).
    this.approvals.registerReversal(ApprovalType.DEPOSIT_REFUND, (approval, decidedBy) =>
      this.reverseDepositRefund(approval, decidedBy),
    );
  }

  private readonly logger = new Logger(GallonReturnService.name);

  /**
   * DEP-05: HQ rejected a deposit refund that was already recorded. The refund is not undone in
   * cash (that money is gone); the deposit is put back on the customer's books as a CORRECTION
   * ROW in the issue ledger - no gallons, deposit held = what was refunded - so the balance says
   * the customer is deemed to hold that deposit again and finance can collect or write it off.
   * An approval raised before this change carries no customer id and is left alone.
   */
  private async reverseDepositRefund(approval: Approval, decidedBy: string): Promise<void> {
    const p = (approval.payload ?? {}) as {
      returnId?: unknown;
      customerId?: unknown;
      depositRefunded?: unknown;
    };
    if (typeof p.customerId !== 'string' || typeof p.depositRefunded !== 'number') return;
    if (p.depositRefunded <= 0) return;
    await this.issues.create({
      depotId: approval.depotId,
      customerId: p.customerId,
      quantity: 0,
      depositHeld: p.depositRefunded,
      note: `Koreksi: refund deposit ditolak HQ (retur ${typeof p.returnId === 'string' ? p.returnId : '-'})`,
      actorId: decidedBy,
    });
  }

  /**
   * A queue write that must never roll back a return already recorded and stock already
   * moved. #592: an over-return (100000) wrote the return, moved the stock, and THEN 500'd
   * inside `queueVariance` (the approval amount overflowed Postgres's INT4) — the caller
   * saw an error for a change that had already happened, with the ledger showing it (`returned`
   * 6 -> 100006) and no way to tell from the response.
   *
   * The overflow itself is fixed (approval amounts are clamped, ApprovalService), but a
   * queue write is still one more database call after the fact this method exists to
   * record, and it can still fail for a reason that has nothing to do with the return —
   * this is what stops the NEXT such failure from becoming a 500 on a committed write
   * again. Same shape `warnIfReservationsUnbacked` already uses in InventoryService: the
   * primary fact stands, the side channel is logged rather than allowed to fail the
   * request. A full cross-repository transaction (return + stock + approval atomic or
   * none of them) was the alternative and was not built: this service holds no Prisma
   * client of its own, only the ApprovalService/InventoryService ports, and threading a
   * transaction through both would mean either the hexagonal boundary (ports depend only on
   * their own repository) or a new unit-of-work abstraction this codebase has never needed
   * before — for a gap that is a missed manager notification, not a lost fact.
   */
  private async queueBestEffort(what: string, write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (error) {
      this.logger.warn(`${what} not raised: ${(error as Error).message}`);
    }
  }

  /**
   * CA-2-57. GOOD only, and that is a decision worth stating rather than leaving in the
   * shape of an `if`.
   *
   * The GALON line counts bottles the depot can put back into service. A DAMAGED empty is
   * physically on the premises and is not one of those — booking it would inflate the count
   * with bottles nobody can fill, which is the same class of untruth this row is about.
   * A damaged return already goes to a manager as its own approval (`queueDamagedRefund`),
   * and that is where a broken bottle's fate belongs.
   *
   * No shortfall is possible on the way in, so unlike the issue side there is nothing to
   * queue — only the missing-line case, which is logged for the same reason.
   */
  private async moveStockIn(
    depotId: string,
    record: GallonReturnRecord,
    condition: GallonCondition,
    actorId: string,
    orderId?: string,
  ): Promise<void> {
    if (condition !== GallonCondition.GOOD) return;
    const moved = await this.inventory.moveRawLine(
      depotId,
      InventoryItemType.GALON,
      record.quantity,
      actorId,
      `Galon kembali (retur) ${record.id}`,
      orderId,
    );
    if (!moved) {
      this.logger.warn(
        `depot ${depotId} has no GALON inventory line; return ${record.id} booked in the ledger only`,
      );
    }
  }

  /** The balance a return is measured against: one customer at a depot, or the depot's pool. */
  private balanceKey(depotId: string, customerId: string | null | undefined): string {
    return `${depotId}:${customerId ?? 'depot'}`;
  }

  private async requireDepot(depotId: string): Promise<void> {
    if (!(await this.depots.exists(depotId))) {
      throw new DepotNotFoundError();
    }
  }

  /**
   * Measure a return against what the depot still has outstanding.
   *
   * M15-11: handing back more empties than the depot issued is a DISCREPANCY, not an
   * impossibility — the gallons are physically on the counter (a customer bought
   * elsewhere, an issue went unrecorded, a depot transfer was missed). Rejecting the
   * return loses that fact entirely. So the excess is reported back to the caller,
   * which records the return and queues a GALLON_VARIANCE approval for a manager.
   *
   * Money is treated differently: an operator-entered refund above the deposit still
   * held is a typo, not a physical fact, and is still refused outright.
   *
   * I2: measured PER CUSTOMER when the return names one, not depot-wide.
   *
   * Depot-wide was the leak. One customer's refund came out of the depot's pooled balance,
   * so a person who had never left a gallon or a rupiah here could be paid out of somebody
   * else's deposit — and the depot's own total still looked healthy, so nothing complained.
   * The per-customer rows this reads are the same ones the customer directory already
   * shows; only the cap was measured against the wrong set.
   *
   * A return with NO customer keeps the depot-wide measure. That is not a leftover: an
   * anonymous counter return has no person to hold a balance against, and refusing it
   * outright would lose a gallon that is physically on the counter. The depot total is the
   * only bound that exists for it.
   */
  private async measureAgainstOutstanding(
    depotId: string,
    quantity: number,
    customerId: string | null,
  ): Promise<{ excessGallons: number; depositLeft: number }> {
    // Both branches answer in the same shape, so the arithmetic below is written once.
    const [issued, returned] = customerId
      ? await Promise.all([
          this.issues.summaryForCustomerAtDepot(depotId, customerId),
          this.returns.summaryForCustomerAtDepot(depotId, customerId),
        ])
      : await Promise.all([
          this.issues
            .summaryForDepot(depotId)
            .then((r) => ({ gallons: r.gallons, amountIdr: r.depositHeld })),
          this.returns
            .summaryForDepot(depotId)
            .then((r) => ({ gallons: r.gallons, amountIdr: r.depositRefunded })),
        ]);
    const gallonsLeft = issued.gallons - returned.gallons;
    return {
      excessGallons: Math.max(0, quantity - Math.max(0, gallonsLeft)),
      depositLeft: Math.max(0, issued.amountIdr - returned.amountIdr),
    };
  }

  /**
   * Queue the discrepancy for a manager (M15-11). The rupiah at stake is the deposit
   * value of the unexplained empties, so the depot's existing auto-pass threshold
   * decides whether this needs a human at all.
   */
  private async queueVariance(
    depotId: string,
    excessGallons: number,
    returnId: string,
    actorId: string,
  ): Promise<void> {
    await this.approvals.createOnce(
      {
        depotId,
        type: ApprovalType.GALLON_VARIANCE,
        title: `Retur galon melebihi saldo beredar (${excessGallons} galon)`,
        subjectRef: returnId,
        amountIdr: this.config.gallonDepositIdr(depotId) * excessGallons,
        payload: { excessGallons, returnId },
      },
      actorId,
    );
  }

  /**
   * M15-04: a DAMAGED empty is a deposit decision, not an automatic refund. It goes to
   * the queue under the DEPOSIT_REFUND type that already exists, carrying the value the
   * operator proposes and the reason they gave. Small amounts still auto-pass on the
   * depot's threshold, so this adds a paper trail without adding friction.
   */
  private async queueDamagedRefund(
    depotId: string,
    record: GallonReturnRecord,
    reason: string | null,
    actorId: string,
  ): Promise<void> {
    // What the operator proposes to refund; falls back to the deposit value at stake
    // when they proposed nothing, so the manager still sees the real exposure.
    const proposed =
      record.depositRefunded > 0
        ? record.depositRefunded
        : this.config.gallonDepositIdr(depotId) * record.quantity;
    await this.approvals.createOnce(
      {
        depotId,
        type: ApprovalType.DEPOSIT_REFUND,
        title: `Retur galon rusak (${record.quantity} galon)`,
        subjectRef: record.id,
        amountIdr: proposed,
        payload: {
          returnId: record.id,
          // DEP-05: who the deposit belongs to, so a rejection can put it back on their books.
          customerId: record.customerId,
          quantity: record.quantity,
          depositRefunded: record.depositRefunded,
          reason,
        },
      },
      actorId,
    );
  }

  /**
   * CA-4-47: an unidentified return, queued so the deposit is somebody's decision.
   *
   * The empties are real and are recorded; the deposit is not paid, because it cannot be
   * attributed and paying it from the depot's pool takes it from customers who ARE
   * identified. This is what stops that being a silence: a manager sees the exposure, the
   * quantity and the courier, and rules on it.
   */
  private async queueUnidentifiedRefund(
    depotId: string,
    record: GallonReturnRecord,
    reason: string | null,
    actorId: string,
  ): Promise<void> {
    await this.approvals.createOnce(
      {
        depotId,
        type: ApprovalType.DEPOSIT_REFUND,
        title: `Retur galon tanpa pelanggan (${record.quantity} galon)`,
        subjectRef: record.id,
        // The exposure, not a proposal: nothing was paid, and this is what would be.
        amountIdr: this.config.gallonDepositIdr(depotId) * record.quantity,
        payload: {
          returnId: record.id,
          quantity: record.quantity,
          depositRefunded: 0,
          unidentified: true,
          reason,
        },
      },
      actorId,
    );
  }

  async record(
    depotId: string,
    input: RecordReturnInput,
    actorId: string,
  ): Promise<GallonReturnRecord> {
    await this.requireDepot(depotId);
    const depositRefunded = input.depositRefunded ?? 0;
    const condition = input.condition ?? GallonCondition.GOOD;
    // Measure and write under one lock per balance: two returns at once used to measure the
    // same outstanding deposit and both refund it.
    const { record, excessGallons } = await this.returns.serialized(
      this.balanceKey(depotId, input.customerId),
      async () => {
        // DEP-07: answered from the stored row, BEFORE the balance is measured. The first
        // booking already consumed the deposit, so measuring again would refuse an honest
        // replay as an over-return, or (with a second gallon outstanding) refund it twice.
        if (input.idempotencyKey) {
          const already = await this.returns.findByIdempotencyKey(depotId, input.idempotencyKey);
          if (already) return { record: already, excessGallons: 0, replayed: true };
        }
        const { excessGallons, depositLeft } = await this.measureAgainstOutstanding(
          depotId,
          input.quantity,
          input.customerId ?? null,
        );
        if (depositRefunded > depositLeft) {
          throw new GallonOverReturnError(
            'deposit',
            depositRefunded,
            depositLeft,
            input.customerId ? 'customer' : 'depot',
          );
        }
        const record = await this.returns.create({
          depotId,
          customerId: input.customerId ?? null,
          orderId: null,
          quantity: input.quantity,
          condition,
          depositRefunded,
          note: input.note ?? null,
          actorId,
          idempotencyKey: input.idempotencyKey ?? null,
        });
        return { record, excessGallons, replayed: false };
      },
    );
    // S4: the ledger row (with its refund) is committed; the shelf move and the approvals are
    // idempotent (keyed on the record id), so a replay finishes whatever the first call died
    // before. The one thing a replay cannot rebuild is the over-return `excessGallons`, which
    // is measured once, under the lock, and not stored.
    await this.moveStockIn(depotId, record, condition, actorId);
    if (excessGallons > 0) {
      await this.queueBestEffort(`variance approval for return ${record.id}`, () =>
        this.queueVariance(depotId, excessGallons, record.id, actorId),
      );
    }
    if (condition === GallonCondition.DAMAGED) {
      await this.queueBestEffort(`damaged-refund approval for return ${record.id}`, () =>
        this.queueDamagedRefund(depotId, record, input.note ?? null, actorId),
      );
    }
    return record;
  }

  /**
   * Courier records an empty-gallon return at delivery handover (design 2e). The refund is
   * derived server-side (GALLON_DEPOSIT_IDR × quantity) — the courier never supplies an
   * amount. DAMAGED empties still count for stock reconciliation but refund nothing.
   */
  async recordFromCourier(
    depotId: string,
    input: CourierReturnInput,
    courierId: string,
  ): Promise<GallonReturnRecord & { alreadyRecorded: boolean }> {
    return this.bookHandover(depotId, input, courierId, false);
  }

  /**
   * HD-6 (#24-A): a counter refill takes the empty back at the till, the moment it hands
   * the full gallon out. Booked through the SAME path a courier handover uses (one ledger,
   * one idempotency on the order, one stock move), with the three differences an exchange
   * at the counter has:
   *
   * - the refund is derived for an anonymous buyer too. The matching issue already put the
   *   deposit on the depot's pool, and no cash moves at an exchange, so leaving it unrefunded
   *   would grow the pool by one deposit per anonymous refill and queue a manager approval
   *   for every one of them;
   * - the stock move carries no order id: `moveRawLine` dedups on (line, order) regardless of
   *   direction, and this order's issue already moved that line;
   * - GOOD only: a counter empty is taken in as it is.
   */
  recordFromCounter(
    depotId: string,
    input: CounterReturnInput,
    actorId: string,
  ): Promise<GallonReturnRecord & { alreadyRecorded: boolean }> {
    return this.bookHandover(depotId, input, actorId, true);
  }

  /** The per-gallon deposit the order's own issue row was booked at; today's rate if none. */
  private async issueUnitDeposit(depotId: string, orderId: string): Promise<number> {
    const issue = await this.issues.findByOrderId(orderId);
    return issue && issue.quantity > 0
      ? issue.depositHeld / issue.quantity
      : this.config.gallonDepositIdr(depotId);
  }

  private async bookHandover(
    depotId: string,
    input: CourierReturnInput,
    courierId: string,
    exchange: boolean,
  ): Promise<GallonReturnRecord & { alreadyRecorded: boolean }> {
    await this.requireDepot(depotId);
    const condition = input.condition ?? GallonCondition.GOOD;
    /*
     * CA-4-47: an unidentified return refunds NOTHING.
     *
     * `measureAgainstOutstanding` falls back to the DEPOT's totals when there is no
     * customer, so a handover with `customerId: null` was capped by everybody's gallons
     * rather than by this customer's — the deposit came out of the collective pool. Two
     * things follow, and both are wrong: the refund is not bounded by anything this person
     * ever paid, and the "excess" check passes as long as ANY gallons are out, so a return
     * from somebody who never took one looks legitimate.
     *
     * A deposit was taken FROM a customer. It cannot be paid back to a person nobody
     * named, out of money that belongs to the ones who were. The empties are still real,
     * so they are still recorded — the physical count and the stock ledger stay correct —
     * and the customer claims the deposit at the depot where they can be identified.
     *
     * Not a refusal: refusing the handover would leave the courier holding gallons the
     * depot has no record of, which is worse for everyone.
     */
    const identified = Boolean(input.customerId);
    // MONEY-04: idempotent on the order, because the courier's handover travels through the
    // offline queue and that queue is at-least-once. A lost response — 15s timeout at the
    // door, a 502 mid-deploy — is retried on the next flush, and the old bare `create`
    // booked a SECOND refund for the same handover.
    //
    // The issue side has had this since I1, with a comment saying exactly why. Only the
    // refund half was left open, which is the half that pays money out.
    // Measured and written under the balance's lock, so the refund is clamped to what is
    // really still held at the moment it is booked, not at the moment the request arrived.
    const { record, created, excessGallons } = await this.returns.serialized(
      this.balanceKey(depotId, input.customerId),
      async () => {
        const { excessGallons, depositLeft } = await this.measureAgainstOutstanding(
          depotId,
          input.quantity,
          input.customerId ?? null,
        );
        // HD-6: an exchange refunds at the rate its OWN issue was booked at, not today's, so the
        // refill nets the deposit to exactly zero even if the depot's rate changed between the
        // issue and an outbox retry of this return.
        const unitDeposit = exchange
          ? await this.issueUnitDeposit(depotId, input.orderId)
          : this.config.gallonDepositIdr(depotId);
        const depositRefunded =
          condition === GallonCondition.GOOD && (identified || exchange)
            ? Math.min(unitDeposit * input.quantity, depositLeft)
            : 0;
        const booked = await this.returns.createFromOrder({
          depotId,
          customerId: input.customerId ?? null,
          orderId: input.orderId,
          quantity: input.quantity,
          condition,
          depositRefunded,
          note: input.note ?? null,
          actorId: courierId,
        });
        return { ...booked, excessGallons };
      },
    );
    /*
     * Already booked. Return the refund that actually happened, and queue nothing: a second
     * variance approval for one handover is a manager asked to rule on the same gallons
     * twice.
     *
     * CA-4-31: but SAY SO. The idempotency key is the ORDER, which is right for the queue
     * replaying one handover and wrong for a genuine second one — a customer who returns
     * one empty now and another later, on the same order. That second return was swallowed
     * and the screen printed the FIRST return's quantity and refund as a fresh success, so
     * the courier walked away believing empties were booked that were not.
     *
     * Recording a second return per order is a rule nobody has decided; telling the truth
     * about what happened is not. The flag is what the screen reads.
     */
    if (!created) return { ...record, alreadyRecorded: true };
    // Only on a genuinely new record: `created === false` is the offline queue replaying one
    // handover, and stock must not move twice for empties that came back once.
    // Known residual risk: the row above and this shelf move are not one transaction. A crash
    // between them leaves the ledger right and the shelf short by `quantity`, and a retry sees
    // created=false and does not finish it. Shelf drift is what opname reconciles.
    await this.moveStockIn(depotId, record, condition, courierId, exchange ? undefined : input.orderId);
    if (excessGallons > 0) {
      await this.queueBestEffort(`variance approval for return ${record.id}`, () =>
        this.queueVariance(depotId, excessGallons, record.id, courierId),
      );
    }
    /*
     * CA-4-47: an unidentified GOOD return owes somebody a deposit, and this is the only
     * trace of it. Queued for a manager so the money is a decision with a name on it
     * rather than a silence — the same treatment a damaged return already gets.
     */
    if (condition === GallonCondition.GOOD && !identified && !exchange) {
      await this.queueBestEffort(`unidentified-refund approval for return ${record.id}`, () =>
        this.queueUnidentifiedRefund(depotId, record, input.note ?? null, courierId),
      );
    }
    if (condition === GallonCondition.DAMAGED) {
      await this.queueBestEffort(`damaged-refund approval for return ${record.id}`, () =>
        this.queueDamagedRefund(depotId, record, input.note ?? null, courierId),
      );
    }
    return { ...record, alreadyRecorded: false };
  }

  /**
   * HD-6 (#24-A): a voided counter sale never happened, so the gallons it moved go back.
   * Both ledgers are append-only, so the reversal is a pair of NEGATIVE rows (the issue and,
   * for a refill, the return) rather than a delete; every sum, balance and deposit total
   * reads them without change, and the list shows why the numbers moved.
   *
   * Idempotent on `void:<orderId>`, the key the reversal rows carry: a retried void finds
   * the rows and moves nothing twice. An order that never booked (its outbox row was
   * cancelled before it ran) has nothing to reverse and reports so.
   *
   * It reverses WHATEVER return is booked against the order, including one a courier recorded
   * for a counter delivery that was voided after it was delivered: the sale never happened, so
   * the empties it took go back to the buyer too. Intended; owner may overrule.
   *
   * Residual risk (same shape as `bookHandover`): the reversal row and the shelf move are not
   * one transaction, so a crash between them leaves the shelf unrestored and the retry sees
   * created=false. The original out-move may also have been clamped to what the shelf had, so
   * the restore can overshoot by that shortfall. Both are shelf-count drift for opname, never
   * a ledger or deposit error.
   */
  async reverseOrder(
    depotId: string,
    orderId: string,
    actorId: string,
  ): Promise<{ reversedIssue: boolean; reversedReturn: boolean }> {
    await this.requireDepot(depotId);
    const key = `void:${orderId}`;
    const note = 'Pembatalan penjualan kasir';
    let reversedIssue = false;
    const issue = await this.issues.findByOrderId(orderId);
    if (issue && issue.depotId === depotId) {
      const { record, created } = await this.issues.createKeyed({
        depotId,
        customerId: issue.customerId,
        quantity: -issue.quantity,
        depositHeld: -issue.depositHeld,
        note,
        actorId,
        idempotencyKey: key,
      });
      if (created) {
        await this.inventory.moveRawLine(
          depotId,
          InventoryItemType.GALON,
          issue.quantity,
          actorId,
          `Galon kembali (pembatalan kasir) ${record.id}`,
        );
      }
      reversedIssue = created;
    }
    let reversedReturn = false;
    const ret = await this.returns.findByOrderId(orderId);
    if (ret && ret.depotId === depotId) {
      // No balance lock: a reversal measures nothing, and the unique (depot, key) index is the
      // guard. Taking the lock here held a pooled connection per caller while the work needed
      // another, so five concurrent reversals exhausted a small pool (P2024/P2028 on CI).
      const { record, created } = await this.returns.createKeyed({
        depotId,
        customerId: ret.customerId,
        orderId: null,
        quantity: -ret.quantity,
        condition: ret.condition,
        depositRefunded: -ret.depositRefunded,
        note,
        actorId,
        idempotencyKey: key,
      });
      if (created && ret.condition === GallonCondition.GOOD) {
        // The empty went back to the buyer, so the shelf count drops by what the return added.
        await this.inventory.moveRawLine(
          depotId,
          InventoryItemType.GALON,
          -ret.quantity,
          actorId,
          `Galon keluar (pembatalan kasir) ${record.id}`,
        );
      }
      reversedReturn = created;
    }
    return { reversedIssue, reversedReturn };
  }

  async list(depotId: string, page: number, limit: number): Promise<Page<GallonReturnRecord>> {
    await this.requireDepot(depotId);
    const { items, total } = await this.returns.listForDepot(depotId, page, limit);
    return buildPage(items, total, page, limit);
  }

  async summary(depotId: string): Promise<GallonReturnSummary> {
    await this.requireDepot(depotId);
    return this.returns.summaryForDepot(depotId);
  }
}
