/** A completed order handed to payout-service as franchise revenue (design 6a). */
export interface OrderRevenueEvent {
  orderId: string;
  orderNumber: string;
  /** The primary owner; also what an older payout-service reads. */
  franchiseOwnerId: string;
  /** Every owner and their share as of completion; payout splits the order between them. */
  owners: { ownerId: string; sharePct: number; isPrimary: boolean }[];
  depotId: string | null;
  /** Order total in whole IDR — what the owner is credited. */
  amountIdr: number;
  /**
   * Goods subtotal BEFORE discount — what payout-service charges the franchise commission on.
   *
   * The commission used to be taken off `amountIdr`, i.e. subtotal + ongkir − discount, so HQ
   * took a cut of the delivery fee (money the depot pays a courier, not margin) and gave up its
   * cut of every voucher HQ itself funded.
   */
  commissionBaseIdr: number;
  completedAt: string;
}

/**
 * Posts completed orders to the franchise owner's payout ledger. Fails OPEN: payout being
 * down must never block an order from completing, and the push is idempotent on the payout
 * side (keyed by order id), so a later retry cannot double-credit.
 */
/**
 * What payout-service decided about a pushed order. `null` when the push did not land — it
 * fails OPEN, so an unreachable payout is not a commission finding.
 */
export interface RevenuePostResult {
  /** The commission percentage payout actually applied. */
  commissionPct: number;
  /** HQ entered that rate. False = no scheme row, so a 0 is a fallback nobody decided. */
  schemeSet: boolean;
}

export interface FranchiseRevenuePort {
  /**
   * Returns what payout decided, or null when the push could not be verified (outbox retries).
   *
   * It used to return void, and the adapter threw the response body away — which is the only
   * reason the caller could not see a franchise depot accruing 0%. payout-service has
   * returned `commissionPct` on this endpoint all along (payout.service.ts:122).
   */
  orderCompleted(event: OrderRevenueEvent): Promise<RevenuePostResult | null>;
  /**
   * Backs the revenue and commission out again when a counter sale is reversed. Without it
   * the franchise owner keeps being credited for money that was handed back to the buyer.
   *
   * Fails OPEN like the push, and is idempotent on the payout side. No amount is sent: the
   * figures come off the original ledger rows, so a commission-scheme change since the sale
   * cannot alter what is reversed.
   */
  orderVoided(orderId: string, reason: string): Promise<void>;
}
