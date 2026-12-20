/**
 * H-10: the durable record of a side effect an order still owes.
 *
 * Stock consume, the loyalty award, the referral qualification and the franchise-owner
 * credit used to be fire-and-forget HTTP calls behind a swallowed catch. A depot-service
 * blip left the checkout hold unsettled and the depot's sellable stock drifting down
 * forever; a payout-service blip meant an owner was never paid for a sale that happened.
 */
export type OutboxTopic =
  | 'INVENTORY_CONSUME'
  | 'LOYALTY_AWARD'
  | 'REFERRAL_QUALIFY'
  | 'FRANCHISE_REVENUE'
  /**
   * I1: book the empties this delivery carried out into the depot's gallon-issue ledger.
   * Durable rather than best-effort because it is the book every later deposit refund is
   * measured against — a lost write makes the next courier return refund Rp0.
   */
  | 'GALLON_ISSUE'
  /**
   * HD-6 (#24-A): a voided counter sale gives its gallons back — the issue and, for a refill,
   * the empty it took. Written with the VOIDED status, so a void cannot exist without the
   * reversal being owed. Owed BY a voided order, so exempt from the skip guard and from
   * `cancelForOrder`, like FRANCHISE_REVENUE_VOID.
   */
  | 'GALLON_ISSUE_VOID'
  /**
   * A cancelled order owes its customer the money back.
   *
   * Written in the SAME transaction as the CANCELLED status, so a cancellation cannot exist
   * without the reversal being owed — and retried until it lands. The reversal used to run
   * BEFORE the status write (fail closed), which lost the race to anyone moving the order in
   * between: the payment was already failed or refunded, the status write then threw
   * StaleOrderStatusError, and the order stayed live with its money gone.
   *
   * Unlike every other topic this one is owed BY a cancelled order, so the dispatcher must
   * not skip it for being cancelled.
   */
  | 'PAYMENT_REVERSAL'
  /**
   * D1: a cancellation whose courier still holds the cash. Takes the place of PAYMENT_REVERSAL
   * (never both): the refund is parked for HQ, the payment stays PAID. Owed BY a cancelled
   * order, so exempt from the skip guard and `cancelForOrder`, and retried as long.
   */
  | 'PAYMENT_REFUND_REQUEST'
  /**
   * A voided counter sale owes its franchise owner's ledger a reversal. Written in the same
   * transaction as the VOIDED status (the inline call stays, as the fast path) so a payout
   * blip can no longer leave the owner credited for money handed back over the counter.
   * Like PAYMENT_REVERSAL it is owed BY a voided order, so it is exempt from the skip guard
   * and from `cancelForOrder`.
   */
  | 'FRANCHISE_REVENUE_VOID'
  | 'REFERRAL_REVERSE'
  /**
   * VOID-1: a voided counter sale takes its points back. Written with the VOIDED status like
   * FRANCHISE_REVENUE_VOID (the inline call stays, as the fast path), so a loyalty-service blip
   * at the void no longer leaves the points standing for good. loyalty-service reverses once
   * per order and, when nothing was earned yet, leaves a tombstone that refuses the award.
   */
  | 'LOYALTY_REVERSE'
  /**
   * VOID-1 / INV-1: a voided counter sale puts its stock back, or releases its hold when the
   * sale never booked. Same shape as LOYALTY_REVERSE; depot-service compensates once per
   * (line, order), so the inline call and this row landing twice is harmless.
   */
  | 'INVENTORY_RESTOCK'
  /**
   * A cancelled order gives its voucher back (owner decision 2026-11-20). Written with the
   * CANCELLED status, beside PAYMENT_REVERSAL, so a promo-service that is down for a moment
   * cannot keep the voucher burned for good: a CANCELLED order never runs again, the row does.
   */
  | 'VOUCHER_RELEASE';

/**
 * The rows an order owes BECAUSE it was cancelled or voided. The dispatcher never skips them for
 * that status, and `cancelForOrder` (a void calling off what the sale no longer owes) never
 * cancels them. One list, so a new reversal cannot be exempted in one place and forgotten in the
 * other.
 */
export const OWED_BY_UNDONE_ORDER: readonly OutboxTopic[] = [
  'PAYMENT_REVERSAL',
  'PAYMENT_REFUND_REQUEST',
  'VOUCHER_RELEASE',
  'FRANCHISE_REVENUE_VOID',
  'REFERRAL_REVERSE',
  'GALLON_ISSUE_VOID',
  'LOYALTY_REVERSE',
  'INVENTORY_RESTOCK',
];

/**
 * C3: `CANCELLED` is a row the order stopped owing — a voided counter sale. It is not a
 * failure and must never be retried, which is why it is its own state rather than DEAD.
 *
 * The column is a plain `String` with a `PENDING` default, so this costs no migration.
 */
export type OutboxStatus = 'PENDING' | 'DONE' | 'DEAD' | 'CANCELLED';

export interface OutboxMessageRecord {
  id: string;
  topic: OutboxTopic;
  orderId: string;
  status: OutboxStatus;
  attempts: number;
  nextAttemptAt: Date;
  lastError: string | null;
  createdAt: Date;
  /**
   * When the row last changed. A sweep hands it back to `markDone` / `markFailed`, which only
   * act on a row that has not changed since it was read (see those methods).
   */
  updatedAt: Date;
}

/** What an order owes, written alongside the state change that earns it. */
export interface OutboxWrite {
  topic: OutboxTopic;
  orderId: string;
}

export interface OutboxRepository {
  /**
   * PENDING messages whose backoff has elapsed, oldest first.
   *
   * Not a lock: two sweeps overlapping would each pick up the same row, which is safe
   * because every handler is idempotent on the receiving side (keyed by order id) — the
   * same property that makes retrying safe at all.
   */
  findDue(now: Date, limit: number): Promise<OutboxMessageRecord[]>;
  /**
   * ORD-12: the due rows of ONE order. The inline path used to take the oldest batch of every
   * order's rows and filter in memory, so behind a backlog it saw none of its own.
   */
  findDueForOrder(orderId: string, now: Date, limit: number): Promise<OutboxMessageRecord[]>;
  /**
   * Owes this effect (again), due now. There is one row per (topic, order), so an existing one
   * is re-armed to PENDING with a fresh attempt count rather than duplicated: a row that already
   * ran as a no-op is exactly the one a late booking needs to run once more.
   */
  requeue(topic: OutboxTopic, orderId: string): Promise<void>;
  /**
   * The effect landed; the row is closed and never picked up again.
   *
   * Only if the row is still the one the sweep read (`seenUpdatedAt`): a `requeue` that landed
   * while the delivery was in flight owes the effect AGAIN, and this delivery's success must not
   * swallow that. A miss leaves the row PENDING, which is safe: every consumer is idempotent
   * (the queue is at-least-once), so the cost of a miss is one repeated call.
   */
  markDone(id: string, seenUpdatedAt: Date): Promise<void>;
  /**
   * The effect failed. Bumps the attempt count, records why, and either schedules the
   * next try or gives up — a row nobody will retry has to say so, not sit as PENDING
   * forever pretending it is still coming.
   */
  markFailed(
    id: string,
    error: string,
    nextAttemptAt: Date | null,
    seenUpdatedAt: Date,
  ): Promise<void>;
  /**
   * C3: the order stopped owing these. Cancels every row still PENDING for it and answers
   * how many, so the caller can say so rather than guess.
   *
   * Only PENDING rows: a DONE row already landed and is the void's problem to reverse (it
   * does, explicitly), and a DEAD one nobody will retry anyway.
   */
  cancelForOrder(orderId: string, reason: string): Promise<number>;
  /** Everything still owed, for the ops view of a sweep that is not keeping up. */
  countByStatus(): Promise<Record<OutboxStatus, number>>;
  /**
   * Franchise revenue still owed (credit or void, PENDING) for orders of one depot. Head office
   * may not change who owns a depot while any is (owner decision 2026-11-21): it is credited by
   * the owners as of the order's completion, and a moment before any owner generation falls
   * back to the CURRENT owners, so an HKP sale retried after the flip would pay the new owner.
   */
  countPendingRevenue(depotId: string): Promise<number>;
}
