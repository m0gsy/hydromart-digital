// Merges a promo-service auto-apply quote (item 5 fase 1) into already-priced order items.
// Pure — no I/O. Called right after `priceLines()` on both checkout paths, before any
// voucher/membership discount logic, so `subtotal` downstream already reflects the promo.

import { money } from '@hydromart/platform';

import { CreateOrderItemData } from '../application/ports/order.repository';
import { VoucherLine } from '../application/ports/promo.port';
import { AutoApplyAppliedLine, AutoApplyCartLine, AutoApplyQuoteResult } from '../application/ports/promo-auto-apply.port';
import { galonQuantity, PricedLines } from './pricing';

/**
 * The post-promo basket as a voucher sees it. Built from the FINAL items (free BOGO rows
 * included, at 0), so a scoped voucher is priced on what the customer is actually billed.
 */
export function voucherLinesFor(
  items: readonly { productId: string; lineTotal: number; quantity: number; unitPrice: number }[],
  categoryIdByProductId: ReadonlyMap<string, string | null>,
): VoucherLine[] {
  return items.map((i) => ({
    productId: i.productId,
    categoryId: categoryIdByProductId.get(i.productId) ?? null,
    lineTotal: i.lineTotal,
    quantity: i.quantity,
    unitPrice: i.unitPrice,
  }));
}

/**
 * One cart line for the promo quote, shared by checkout, counter and cart preview. `unitPrice`
 * is the NORMAL price and `currentPrice` the depot's dynamic one, sent only when they differ
 * so a depot with no dynamic rule sends exactly the body it always did.
 */
export function promoQuoteLine(
  item: { productId: string; quantity: number; unitPrice: number },
  normalUnitPrice: number,
  categoryId: string | null,
  skipPromo: boolean,
): AutoApplyCartLine {
  return {
    productId: item.productId,
    categoryId,
    quantity: item.quantity,
    unitPrice: normalUnitPrice,
    ...(item.unitPrice !== normalUnitPrice ? { currentPrice: item.unitPrice } : {}),
    skipPromo,
  };
}

export function applyPromoQuote(
  items: CreateOrderItemData[],
  quote: AutoApplyQuoteResult,
  /**
   * Products priced by a wholesale band. They are already at the depot's lowest price, so a
   * promo never touches them (the same rule that keeps reseller and membership discounts off
   * them) — and a promo that did would also leave `tierPricedTotal` stale against `subtotal`,
   * understating the reseller percentage base.
   */
  skipProductIds: ReadonlySet<string> = new Set(),
): { items: CreateOrderItemData[]; subtotal: number; appliedLines: AutoApplyAppliedLine[] } {
  const result: CreateOrderItemData[] = [];

  // Matched to `items` BY POSITION, not by productId. promo-service's quote() returns
  // `lines: input.lines.map((line) => evaluateLine(...))` — one entry per input line, same
  // order, always (confirmed in promo-rule.service.ts) — and both call sites in
  // order.service.ts build that request from the very same array they pass in here. A
  // productId-keyed Map (the old approach) collapsed two separate cart lines for the same
  // product (nothing stops a duplicate productId in `WalkInLineDto`) onto whichever quote
  // entry the Map happened to keep last, cross-applying one line's promo match to the other.
  const appliedLines: AutoApplyAppliedLine[] = items.map((original, i) => {
    const line = skipProductIds.has(original.productId) ? undefined : quote.lines[i];
    const worse = line !== undefined && line.unitPriceAfter > original.unitPrice && line.freeQty === 0;
    return {
      productId: original.productId,
      unitPrice: original.unitPrice,
      quantity: original.quantity,
      // ponytail: two guards, one story. An old promo-service rejects `currentPrice` with 400
      // (forbidNonWhitelisted), so `promoQuoteLine` omits it when it equals the normal price and a
      // depot without a dynamic rule keeps working. This min() clamp guards a mis-pricing
      // promo-service that answers above the dynamic price; with PR-A live it never fires.
      appliedRuleIds: worse ? [] : (line?.appliedRuleIds ?? []),
      unitPriceAfter: line ? Math.min(line.unitPriceAfter, original.unitPrice) : original.unitPrice,
      freeQty: line?.freeQty ?? 0,
    };
  });

  items.forEach((original, i) => {
    const line = skipProductIds.has(original.productId) ? undefined : quote.lines[i];
    if (!line) {
      result.push(original);
      return;
    }
    const applied = Math.min(line.unitPriceAfter, original.unitPrice);
    result.push({
      ...original,
      unitPrice: applied,
      lineTotal: money(applied * original.quantity),
    });
    if (line.freeQty > 0) {
      // A separate row, not a split within the same row — `CreateOrderItemData` carries one
      // unitPrice/quantity/lineTotal per row, so a free portion at a DIFFERENT price (zero)
      // has to be its own row. Same catalog identity as the paid row so stock, galon
      // counting (`isGallon`) and the receipt still recognise what product it is.
      result.push({
        ...original,
        unitPrice: 0,
        quantity: line.freeQty,
        lineTotal: money(0),
      });
    }
  });

  const subtotal = money(result.reduce((sum, i) => sum + i.lineTotal, 0));
  return { items: result, subtotal, appliedLines };
}

/** What a quote's order-level promos are worth on this order. promo-service knows neither number. */
export interface OrderPromoWorth {
  /** The depot's own per-galon delivery fee; 0 when nobody delivers this order. */
  deliveryFee: number;
  /** Rupiah value of the quote's free products (BUNDLE_GIFT) at this depot. */
  giftValue: number;
}

/**
 * `applyPromoQuote` under "one promo per order" (owner decisions 2026-12-29 and 2026-12-30), shared
 * by checkout, the till, WhatsApp and the cart preview. The candidates are the item promos (lower
 * prices or free units), an order discount, a gift and a cheaper ongkir. The one worth the most
 * rupiah to the customer is applied, the item promos on a tie, and the others are taken out of the
 * returned `quote`: read them from there, never from the quote that was passed in.
 *
 * The depot's price cut of the day is a promo to the customer too, so an order that takes a voucher
 * or any promo other than a lower price is sold at the normal price. A rule that RAISES the price is
 * simply the depot's price and stays.
 *
 * `base` is the basket the promo was applied to: what the screen lists and minimums are judged on.
 */
export function applyOnePromo(
  priced: Pick<PricedLines, 'items' | 'normalUnitPrices' | 'tieredProductIds'>,
  quote: AutoApplyQuoteResult,
  worth: OrderPromoWorth,
  hasVoucher = false,
): {
  base: Pick<PricedLines, 'items' | 'subtotal'>;
  quote: AutoApplyQuoteResult;
} & ReturnType<typeof applyPromoQuote> {
  const build = (atNormalPrice: boolean, lines: AutoApplyQuoteResult['lines']) => {
    const items = priced.items.map((i, idx) => {
      const unitPrice = atNormalPrice ? Math.max(i.unitPrice, priced.normalUnitPrices[idx]) : i.unitPrice;
      return { ...i, unitPrice, lineTotal: money(unitPrice * i.quantity) };
    });
    const subtotal = money(items.reduce((sum, i) => sum + i.lineTotal, 0));
    return { base: { items, subtotal }, ...applyPromoQuote(items, { ...quote, lines }, priced.tieredProductIds) };
  };
  const normal = build(true, []);
  const withItemPromos = build(hasVoucher || quote.lines.some((l) => l.freeQty > 0), quote.lines);

  const itemPromos =
    normal.subtotal -
    withItemPromos.subtotal +
    withItemPromos.appliedLines.reduce((sum, l, i) => sum + l.freeQty * normal.base.items[i].unitPrice, 0);
  const orderDiscount = Math.min(Math.max(0, quote.orderDiscountAmount ?? 0), normal.subtotal);
  const gifts = quote.gifts?.length ? worth.giftValue : 0;
  // The override may be above the depot's own fee: promo-service never learns that fee.
  const shipping =
    quote.shippingFeeOverride == null
      ? 0
      : Math.max(0, worth.deliveryFee - quote.shippingFeeOverride) * galonQuantity(normal.items);

  const best = Math.max(itemPromos, orderDiscount, gifts, shipping);
  const winner =
    best === itemPromos ? 'item' : best === orderDiscount ? 'order' : best === gifts ? 'gift' : 'shipping';
  return {
    ...(winner === 'item' ? withItemPromos : normal),
    quote: {
      ...quote,
      orderDiscountRuleId: winner === 'order' ? quote.orderDiscountRuleId : null,
      orderDiscountAmount: winner === 'order' ? orderDiscount : 0,
      gifts: winner === 'gift' ? quote.gifts : [],
      shippingAppliedRuleId: winner === 'shipping' ? quote.shippingAppliedRuleId : null,
      shippingFeeOverride: winner === 'shipping' ? quote.shippingFeeOverride : null,
    },
  };
}

/**
 * Stock to move, summed by productId. Needed at every inventory-port call site because
 * `applyPromoQuote` can produce two `CreateOrderItemData` rows (paid + free) for one
 * product — a naive `.map()` would send inventory/depot-service two separate lines for the
 * same product, which: (consume) collides with depot-service's `@@unique([itemId, orderId])`
 * so the free units are never deducted; (restock on void) puts back BOTH quantities,
 * inflating stock; (reserve on reroute) collides with `StockReservation`'s own unique
 * constraint and fails the reroute outright. Used for reserve/release/consume/restock alike,
 * not just reservation — hence the name.
 */
export function stockLinesFor(
  items: CreateOrderItemData[],
): { productId: string; quantity: number }[] {
  const totals = new Map<string, number>();
  for (const item of items) {
    totals.set(item.productId, (totals.get(item.productId) ?? 0) + item.quantity);
  }
  return [...totals.entries()].map(([productId, quantity]) => ({ productId, quantity }));
}

/**
 * How a promo reaches the total, because the screen has to show each differently:
 * PRICE cuts the unit price (so it is already out of the subtotal the server quotes),
 * ORDER is inside `discount`, SHIPPING is inside the ongkir, FREE/GIFT add goods at no charge.
 */
export type AppliedPromoEffect = 'PRICE' | 'FREE' | 'ORDER' | 'SHIPPING' | 'GIFT';

/** One promo that changed this basket, as the cashier's screen lists it. */
export interface AppliedPromoSummary {
  /** The rule, so the till can tick it on the list of promos running now. */
  ruleId: string;
  name: string;
  effect: AppliedPromoEffect;
  /** Rupiah the promo took off (a free item is valued at what it would have cost). */
  amountIdr: number;
}

/**
 * The promos behind a counter quote, one entry per rule, biggest first.
 *
 * Reads the SAME result the price was built from, valuing each win the way promo-service's
 * `apply()` records it (a price cut = the unit drop x quantity; a free unit = at its
 * post-discount price) so the screen, the audit row and the report agree to the rupiah.
 * A rule whose name the promo-service did not send is left out rather than shown as an id.
 */
export function summarizeAppliedPromos(input: {
  appliedLines: readonly AutoApplyAppliedLine[];
  orderDiscount: { ruleId: string | null; amount: number };
  shipping: { ruleId: string | null; saved: number };
  gifts: readonly { promoRuleId: string; value: number }[];
  ruleNames: Readonly<Record<string, string>>;
}): AppliedPromoSummary[] {
  const byRule = new Map<string, { effect: AppliedPromoEffect; amount: number }>();
  const add = (ruleId: string | null, effect: AppliedPromoEffect, amount: number) => {
    if (!ruleId || amount <= 0) return;
    const hit = byRule.get(ruleId);
    byRule.set(ruleId, { effect, amount: (hit?.amount ?? 0) + amount });
  };

  for (const l of input.appliedLines) {
    const priceWon = l.unitPrice > l.unitPriceAfter;
    const bogoWon = l.freeQty > 0;
    // promo-service pushes the price winner first and the free-unit winner last; anything
    // else means the lines do not describe what they claim, and a wrong attribution on the
    // till is worse than a missing one.
    if (l.appliedRuleIds.length !== (priceWon ? 1 : 0) + (bogoWon ? 1 : 0)) continue;
    if (priceWon) add(l.appliedRuleIds[0], 'PRICE', (l.unitPrice - l.unitPriceAfter) * l.quantity);
    if (bogoWon) add(l.appliedRuleIds[l.appliedRuleIds.length - 1], 'FREE', l.freeQty * l.unitPriceAfter);
  }
  add(input.orderDiscount.ruleId, 'ORDER', input.orderDiscount.amount);
  add(input.shipping.ruleId, 'SHIPPING', input.shipping.saved);
  for (const g of input.gifts) add(g.promoRuleId, 'GIFT', g.value);

  return [...byRule.entries()]
    .filter(([id]) => input.ruleNames[id] !== undefined)
    .map(([id, v]) => ({ ruleId: id, name: input.ruleNames[id], effect: v.effect, amountIdr: money(v.amount) }))
    .sort((a, b) => b.amountIdr - a.amountIdr);
}
