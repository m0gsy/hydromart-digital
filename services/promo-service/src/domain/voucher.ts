import { money } from '@hydromart/platform';

// Voucher discount domain rules (PRD FR-089 Coupon, FR-090 Voucher). Money is integer
// rupiah throughout, ROUNDED by the platform's shared `money()` and clamped to the
// subtotal. It used to say "floored", and it was — which is how a percentage voucher and a
// percentage membership discount could differ by a rupiah on the same basket.

import {
  MinSpendNotMetError,
  VoucherMinUnitsError,
  VoucherBudgetExhaustedError,
  VoucherCustomerLimitReachedError,
  VoucherExpiredError,
  VoucherInactiveError,
  VoucherLinesRequiredError,
  VoucherNeedsAppUpdateError,
  VoucherNotApplicableError,
  VoucherNotStartedError,
  VoucherNotYoursError,
  VoucherUsageExceededError,
  VoucherWrongDepotError,
} from './errors';

export enum DiscountType {
  PERCENTAGE = 'PERCENTAGE',
  FIXED = 'FIXED',
  FREE_SHIPPING = 'FREE_SHIPPING',
  /** Galon ke-6: `value` units of the scoped product are free (cheapest units first). */
  FREE_UNIT = 'FREE_UNIT',
}

/** The subset of a voucher the pure domain rules need. */
export interface VoucherRules {
  discountType: DiscountType;
  value: number;
  minSpend: number;
  maxDiscount: number | null;
  validFrom: Date | null;
  validUntil: Date | null;
  usageLimit: number | null;
  perCustomerLimit: number;
  budgetCap: number | null;
  active: boolean;
  /** CA-2-65: the depot this voucher belongs to; null = network-wide. */
  depotId?: string | null;
  /** Item 5 (B): the one product / category the discount is limited to; both null = whole order. */
  productId?: string | null;
  categoryId?: string | null;
  /** Several products at once; never together with productId / categoryId. */
  productIds?: string[];
  /** Units of the covered goods the basket must hold; needs a scope. */
  minUnits?: number | null;
  /** PRM-4: 'PUBLIC' (anybody who types the code) or 'GRANTED' (only its grantees). */
  audience?: string;
}

/** One basket line, as far as a scoped voucher cares: what it is and what it costs. */
export interface VoucherLine {
  productId: string;
  categoryId: string | null;
  lineTotal: number;
  /** FREE_UNIT only: units on the line. Absent from callers that predate FREE_UNIT. */
  quantity?: number;
  /** FREE_UNIT only: the priced unit AFTER automatic promos (a BOGO free row is 0). */
  unitPrice?: number;
}

type Scope = Pick<VoucherRules, 'productId' | 'productIds' | 'categoryId'>;

export function isScoped(v: Scope): boolean {
  return Boolean(v.productIds?.length || v.productId || v.categoryId);
}

/** The lines a scoped voucher covers: the picked products, else one product, else a category. */
function linesInScope(v: Scope, lines: readonly VoucherLine[]): VoucherLine[] {
  return lines.filter((l) => {
    if (v.productIds?.length) return v.productIds.includes(l.productId);
    return v.productId ? l.productId === v.productId : l.categoryId === v.categoryId;
  });
}

/** A line with no `quantity` / `unitPrice` is a caller from before unit pricing existed. */
function assertPricedLines(lines: readonly VoucherLine[]): void {
  if (lines.some((l) => !Number.isInteger(l.quantity) || !Number.isInteger(l.unitPrice))) {
    throw new VoucherNeedsAppUpdateError();
  }
}

/**
 * The part of the basket a voucher's discount is worked out on.
 *
 * An unscoped voucher takes the whole subtotal, as every voucher always did. A scoped one takes
 * only the matching lines (product wins if somehow both are set; creation forbids it). Without
 * line items the answer is an error, never the whole subtotal: guessing "whole order" for a
 * voucher that promised one product is exactly the over-discount this exists to stop.
 * Minimum spend is still judged on the whole basket by the caller.
 */
export function eligibleSubtotal(
  v: Scope & Pick<VoucherRules, 'minUnits'>,
  subtotal: number,
  lines?: readonly VoucherLine[],
): number {
  if (!isScoped(v)) return subtotal;
  if (!lines) throw new VoucherLinesRequiredError();
  const matching = linesInScope(v, lines);
  const sum = matching.reduce((total, l) => total + l.lineTotal, 0);
  if (sum <= 0) throw new VoucherNotApplicableError();
  if (v.minUnits) {
    assertPricedLines(matching);
    // Paid units only: a free BOGO or gift row is not one the customer bought.
    const units = matching.reduce(
      (total, l) => total + ((l.unitPrice as number) > 0 ? (l.quantity as number) : 0),
      0,
    );
    if (units < v.minUnits) throw new VoucherMinUnitsError(v.minUnits);
  }
  return Math.min(sum, subtotal);
}

/**
 * Rupiah worth of the `value` cheapest paid units among the lines this voucher covers.
 *
 * Fail closed: a matching line without `quantity` or `unitPrice` is a caller from before FREE_UNIT
 * existed, and guessing would hand out a wrong gallon. Zero-priced rows (BOGO, gifts) are
 * skipped, so a free gallon never stacks a second free gallon. Walks the price-sorted lines
 * instead of expanding to units, so a large quantity costs nothing.
 */
export function freeUnitDiscount(
  v: Scope & Pick<VoucherRules, 'value'>,
  lines?: readonly VoucherLine[],
): number {
  if (!isScoped(v)) throw new VoucherNotApplicableError();
  if (!Number.isInteger(v.value) || v.value < 1) throw new VoucherNotApplicableError();
  if (!lines) throw new VoucherLinesRequiredError();
  const matching = linesInScope(v, lines);
  // The product IS in the cart: an old client just does not send quantity/unitPrice. Say so.
  assertPricedLines(matching);
  const priced = matching
    .map((l) => ({ qty: l.quantity as number, price: l.unitPrice as number }))
    .filter((l) => l.price > 0 && l.qty > 0)
    .sort((a, b) => a.price - b.price);
  let left = v.value;
  let total = 0;
  for (const { qty, price } of priced) {
    const take = Math.min(left, qty);
    total += take * price;
    left -= take;
    if (left === 0) break;
  }
  return total;
}

/**
 * Discount (rupiah) this voucher grants. PERCENTAGE takes `value`% of the
 * subtotal, rounded half-up by `money()`, capped by `maxDiscount` when set, never above the subtotal.
 * FIXED takes `value` rupiah off the subtotal. FREE_SHIPPING waives the delivery
 * fee (capped by `maxDiscount` when set) — it does not touch the subtotal, so the
 * caller must supply `shippingFee`. FREE_UNIT takes the cheapest `value` paid units off the covered
 * lines (see freeUnitDiscount), capped at the subtotal. Never negative.
 */
export function computeDiscount(
  v: VoucherRules,
  subtotal: number,
  shippingFee = 0,
  lines?: readonly VoucherLine[],
): number {
  let raw: number;
  switch (v.discountType) {
    case DiscountType.PERCENTAGE:
      /*
       * `money()`, not `Math.floor`.
       *
       * The platform has one rupiah rule — half-up `Math.round` — and its own header says
       * why: two private copies of a rounding rule is one copy away from two different
       * rounding rules. This was the copy. A membership discount of 15% on Rp4.999 came to
       * 750 (`money(subtotal * rate)`) and a 15% VOUCHER on the same basket came to 749,
       * because floor rounds the discount down and round does not.
       *
       * Nobody could see it: each mechanism is internally consistent end to end, and the
       * order total is what the payment is checked against either way (SEC-1). It only
       * shows up when the same customer compares the same percentage from two sources.
       *
       * The direction is one rupiah MORE discount, half the time. That is the shared rule,
       * and matching it is the point.
       */
      raw = Math.min(money((subtotal * v.value) / 100), v.maxDiscount ?? Infinity, subtotal);
      break;
    case DiscountType.FREE_SHIPPING:
      raw = Math.min(shippingFee, v.maxDiscount ?? Infinity);
      break;
    case DiscountType.FREE_UNIT:
      raw = Math.min(freeUnitDiscount(v, lines), subtotal);
      break;
    default: // FIXED
      raw = Math.min(v.value, subtotal);
  }
  return Math.max(0, raw);
}

/** Status of a voucher in a customer's wallet (spec 4a "Voucher kamu"). */
export type VoucherStatus = 'AVAILABLE' | 'USED' | 'EXPIRED' | 'UPCOMING' | 'SOLD_OUT';

/**
 * Classify an active voucher for a customer's wallet. Pure counterpart to
 * {@link validateVoucher}: it returns a status instead of throwing, so the
 * wallet can render every voucher (redeemable or not). Precedence: time window
 * first, then global sell-out, then the customer's own usage.
 */
export function classifyVoucherStatus(
  v: Pick<VoucherRules, 'validFrom' | 'validUntil' | 'usageLimit' | 'perCustomerLimit'> & {
    usedCount: number;
  },
  now: Date,
  customerRedemptionCount: number,
): VoucherStatus {
  if (v.validUntil !== null && now > v.validUntil) return 'EXPIRED';
  if (v.validFrom !== null && now < v.validFrom) return 'UPCOMING';
  if (v.usageLimit !== null && v.usedCount >= v.usageLimit) return 'SOLD_OUT';
  if (customerRedemptionCount >= v.perCustomerLimit) return 'USED';
  return 'AVAILABLE';
}

/**
 * Throws the appropriate domain error when the voucher may not be applied to
 * this order, otherwise returns void. Pure — the caller supplies `now` and the
 * usage counts so the function stays side-effect free.
 */
export function validateVoucher(
  v: VoucherRules,
  subtotal: number,
  now: Date,
  globalUsedCount: number,
  customerRedemptionCount: number,
  /** Total discount already burned on this voucher PLUS the discount now being applied. */
  burnedWithThis = 0,
  /**
   * CA-2-65: the depot this order belongs to, when the caller knows it.
   *
   * `undefined` means the caller could not say — an older client, or a path with no depot
   * — and a depot-scoped voucher is then REFUSED rather than allowed through. The whole
   * bug was a scoped voucher spending network-wide; defaulting the unknown case to "allow"
   * would leave the same hole open under a new name.
   */
  orderDepotId?: string | null,
  /** PRM-4: whether this customer holds a grant for the voucher. */
  grantedToCaller?: boolean,
): void {
  if (!v.active) throw new VoucherInactiveError();
  // PRM-4: a voucher that belongs to the people it was given to. `grantedToCaller` is
  // undefined when the caller could not say — same rule as the depot check below: unknown
  // is refused, because defaulting it to "allow" reopens the hole under a new name.
  if (v.audience === 'GRANTED' && grantedToCaller !== true) throw new VoucherNotYoursError();
  if (v.depotId != null && v.depotId !== orderDepotId) throw new VoucherWrongDepotError();
  if (v.validFrom !== null && now < v.validFrom) throw new VoucherNotStartedError();
  if (v.validUntil !== null && now > v.validUntil) throw new VoucherExpiredError();
  if (subtotal < v.minSpend) throw new MinSpendNotMetError(v.minSpend);
  if (v.usageLimit !== null && globalUsedCount >= v.usageLimit) {
    throw new VoucherUsageExceededError();
  }
  if (customerRedemptionCount >= v.perCustomerLimit) {
    throw new VoucherCustomerLimitReachedError();
  }
  // Hard budget: the caller passes the burn INCLUDING this redemption's discount, so the
  // order that would tip the campaign past its cap is the one rejected. A redemption that
  // lands exactly on the cap still goes through.
  if (v.budgetCap !== null && burnedWithThis > v.budgetCap) {
    throw new VoucherBudgetExhaustedError();
  }
}

/** Who is asking: the app (checkout, subscriptions) or the till. An absent channel is a legacy caller. */
export type VoucherChannel = 'APP' | 'COUNTER';

/** The capability token a client sends in `?supports=` to say it can render a FREE_UNIT voucher. */
export const CAPABILITY_FREE_UNIT = 'FREE_UNIT';

/**
 * True when the comma-separated `supports` list names FREE_UNIT. Unknown tokens are ignored. A client
 * that does not send it (every app build from before FREE_UNIT, which would show "Diskon 1%") is
 * treated as not supporting it, whatever its build number.
 */
export function supportsFreeUnit(supports: string | string[] | undefined): boolean {
  // A repeated `?supports=a&supports=b` arrives as an array; anything that is not a string is ignored.
  return [supports ?? '']
    .flat()
    .filter((s): s is string => typeof s === 'string')
    .some((s) => s.split(',').some((token) => token.trim() === CAPABILITY_FREE_UNIT));
}
