/**
 * Validates and redeems discount vouchers against the promo-service at checkout.
 *
 * `quote` is money-critical and fails CLOSED: if a voucher was supplied but cannot
 * be validated (invalid, or promo-service unreachable), checkout is rejected rather
 * than silently dropping the customer's voucher.
 *
 * `redeem` records the redemption after the order is persisted and fails OPEN: it is
 * idempotent per order on the promo side, so a failure only risks under-counting
 * usage, never blocking a paid order.
 */
/**
 * One post-promo basket line, for vouchers limited to a product or category (item 5 B).
 * Sent with every quote and redeem so promo-service can price only the lines a voucher covers.
 */
export interface VoucherLine {
  productId: string;
  categoryId: string | null;
  lineTotal: number;
  /** Units on this row. A BOGO free row carries its free quantity. FREE_UNIT vouchers price from it. */
  quantity: number;
  /** The priced unit AFTER auto-promos. A BOGO free row is 0 and FREE_UNIT ignores it. */
  unitPrice: number;
}

/** Where a redeem comes from. promo-service refuses an `appOnly` voucher on the COUNTER (D7). */
export type VoucherChannel = 'APP' | 'COUNTER';

export interface PromoPort {
  quote(
    code: string,
    customerId: string,
    subtotal: number,
    shippingFee: number,
    authorization: string,
    /**
     * CA-2-65: the depot fulfilling this order.
     *
     * A voucher a depot manager requested for their own area used to be spendable across
     * the whole network. The check belongs HERE, on the quote, and not on `redeem`: redeem
     * fails open by design so an order already priced with the discount would keep it.
     *
     * Optional on the wire only. promo-service REFUSES a depot-scoped voucher when the
     * caller could not say which depot — the unknown case is not the permissive one.
     */
    depotId?: string | null,
    /** Item 5 (B): the basket lines, so a product/category-scoped voucher prices only its own. */
    lines?: VoucherLine[],
  ): Promise<{ discount: number; discountType?: string }>;

  /**
   * The same quote for a named customer, over the internal service path. Used by the
   * counter sale, where the call carries the cashier's token: quoting by token there
   * would price the CASHIER's wallet and hand the buyer a voucher they never owned.
   * Fails CLOSED exactly like `quote`.
   */
  quoteFor(
    code: string,
    customerId: string,
    subtotal: number,
    shippingFee: number,
    /** CA-2-65: the depot the counter sale is rung up at. See `quote`. */
    depotId?: string | null,
    lines?: VoucherLine[],
  ): Promise<{ discount: number; discountType?: string }>;

  redeem(
    code: string,
    customerId: string,
    orderId: string,
    subtotal: number,
    shippingFee: number,
    authorization: string,
    /** CA-2-65: recorded with the redemption; the gate is `quote`. */
    depotId?: string | null,
    /** Item 5 (B): the SAME lines the quote saw, so redeem burns the figure the quote showed. */
    lines?: VoucherLine[],
    /** Galon ke-6: the path that spent it. The app checkout sends APP, the till COUNTER. */
    channel?: VoucherChannel,
  ): Promise<void>;

  /**
   * C4: give the buyer their voucher back when the sale it paid for is voided — and, since
   * 2026-11-20, when the order is cancelled (the VOUCHER_RELEASE outbox topic, which retries).
   * Throws on failure; the void and checkout paths catch it, the outbox retries it.
   *
   * This port had NO reversal method at all, so a voided counter sale returned the goods
   * and the money while the voucher stayed burned — a single-use voucher spent on a sale
   * that never happened, and nothing downstream could even ask for it back.
   *
   * Fails OPEN, unlike `redeem`. The asymmetry is deliberate and is the opposite of B-6's
   * reasoning: a failed BURN leaves money given away against a live voucher, so it must
   * fail the checkout; a failed RELEASE leaves a voucher un-returned on a sale that is
   * already reversed. Blocking the void over it would strand the buyer at the counter with
   * neither goods nor refund, to protect one voucher use. Idempotent per order, so the
   * retry that follows costs nothing.
   *
   * CHK-1: a checkout that gave up on its burn names the voucher it tried (`attempt`), so
   * promo-service keeps the order's slot when it finds nothing yet, and a redeem still
   * running there cannot burn the voucher afterwards. A void sends the order id alone.
   */
  release(orderId: string, attempt?: { code: string; customerId: string }): Promise<void>;
}
