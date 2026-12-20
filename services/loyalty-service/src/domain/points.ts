// Points ledger domain rules (BR-013 earn on order completion, BR-014 expiry).

export enum PointsTxnType {
  EARN = 'EARN',
  EXPIRE = 'EXPIRE',
  ADJUST = 'ADJUST',
  // Flat system-granted bonus (e.g. referral rewards). Positive, counts toward
  // lifetime/tier like EARN, but is not tied to an order subtotal.
  REWARD = 'REWARD',
  // Negative spend against the redeem catalog (FR-015). Debits the balance but
  // must NOT touch lifetimePoints/tier — spending points can't raise a tier.
  REDEEM = 'REDEEM',
}

/**
 * VOID-1: the note on the zero-point ADJUST row an order leaves when it is reversed before its
 * points were earned. A row for an order with `points: 0` is that tombstone — nothing else
 * writes one — and `recordEarn` refuses the award that is still on its way.
 */
export const REVERSED_BEFORE_EARN_REASON = 'Order reversed before its points were earned';

/**
 * Points earned for an order (BR-013): one point per `earnRateRupiah` of the order
 * subtotal, floored. Only the product subtotal earns — delivery fees do not.
 */
export function pointsForOrder(subtotal: number, earnRateRupiah: number): number {
  if (subtotal <= 0 || earnRateRupiah <= 0) return 0;
  return Math.floor(subtotal / earnRateRupiah);
}

/** When a lot earned now expires (BR-014). */
export function expiryFrom(earnedAt: Date, months: number): Date {
  const expires = new Date(earnedAt.getTime());
  // UTC on purpose: `setMonth`/`getMonth` read the HOST's calendar, so the same lot expired on a
  // different instant depending on the container's TZ. A lot expires at an instant — N months
  // after it was earned — and that must not change with where the process happens to run.
  expires.setUTCMonth(expires.getUTCMonth() + months);
  return expires;
}
