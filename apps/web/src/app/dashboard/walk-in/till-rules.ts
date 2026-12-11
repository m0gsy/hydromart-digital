import type { CounterMethod } from '@/lib/counter-settle';

/** What a buyer can settle with at the counter. Defined beside the settle call that takes it. */
export type { CounterMethod };
/** W6: how the goods leave. Neither is preselected: the cashier asks every buyer. */
export type CounterMode = 'PICKUP' | 'DELIVER';

export interface PayInputs {
  busy: boolean;
  depotOnHold: boolean;
  hasLines: boolean;
  /** undefined = the shift bar has not answered yet. */
  shiftOpen: boolean | undefined;
  total: number | null;
  quoteFresh: boolean;
  mode: CounterMode | null;
  method: CounterMethod | null;
  deliveryReady: boolean;
  /** W12: a free unit the shelf cannot cover; the server refuses after the price is agreed. */
  freeShort: boolean;
}

/**
 * One definition for the Bayar button and for Enter in the cash box.
 *
 * W1/W6: method and mode are never defaulted, so a sticky QRIS cannot record a QRIS payment
 * for a cash buyer. W11: a Rp0 sale has no payment step, so it needs no method.
 */
export function canPay(i: PayInputs): boolean {
  if (i.busy || i.depotOnHold || !i.hasLines || i.shiftOpen !== true) return false;
  if (i.total === null || !i.quoteFresh || i.freeShort) return false;
  if (i.mode === null || (i.mode === 'DELIVER' && !i.deliveryReady)) return false;
  return i.total === 0 || i.method !== null;
}

/**
 * W9: the galon units the server accepts empties against. order.service.ts walkInSale checks
 * `emptiesReturned` against galonQuantity(items): paid lines plus BOGO price-0 rows, BEFORE the
 * promo gift rows are added. The quote's `freeItems` merges both kinds, but a BOGO unit is
 * always the same product as a paid line and a gift is another product, so only free units of
 * a paid galon product count. A same-product gift is the rare overshoot the server's refusal
 * (ORDER_EMPTIES_RETURNED_EXCEED_GALLONS) still catches.
 */
export function galonUnits(
  lines: readonly { productId: string; quantity: number }[],
  free: readonly { productId: string; quantity: number }[],
  isGallon: ReadonlyMap<string, boolean>,
): number {
  const paid = lines.filter((l) => isGallon.get(l.productId));
  const paidIds = new Set(paid.map((l) => l.productId));
  return (
    paid.reduce((sum, l) => sum + l.quantity, 0) +
    free.filter((f) => paidIds.has(f.productId)).reduce((sum, f) => sum + f.quantity, 0)
  );
}

/**
 * W9: a pick-up with galon must say how many empties came back (0 is an answer). Blank used
 * to be sent as "not asked", and the server booked every galon as issued with no return.
 */
export function emptiesRefused(i: { mode: CounterMode | null; galon: number; typed: string }) {
  if (i.mode !== 'PICKUP' || i.galon <= 0) return false;
  if (i.typed.trim() === '') return true;
  const n = Number(i.typed);
  return !Number.isInteger(n) || n < 0 || n > i.galon;
}

/** W10: the server refuses a void of a sale from before the open shift, so do not offer it. */
export function soldBeforeShift(
  createdAt: string,
  shift: { status: string; openedAt: string } | null | undefined,
): boolean {
  if (!shift || shift.status !== 'OPEN') return false;
  return new Date(createdAt).getTime() < new Date(shift.openedAt).getTime();
}

/** W8: the unpaid-sale card survives a reload, keyed by depot + cashier. */
const unpaidKey = (scope: string) => `hm.walkin.unpaid.${scope}`;

export function loadUnpaid<T>(scope: string): T | null {
  try {
    const raw = window.localStorage.getItem(unpaidKey(scope));
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function saveUnpaid(scope: string, value: unknown): void {
  try {
    if (value === null) window.localStorage.removeItem(unpaidKey(scope));
    else window.localStorage.setItem(unpaidKey(scope), JSON.stringify(value));
  } catch {
    // Storage full or blocked: the card still shows for this session.
  }
}

/** W8 / PII: the unpaid card and its retry need these four fields, not the whole order. */
export function unpaidOrder(o: {
  id: string;
  orderNumber: string;
  total: number;
  customerId: string;
}) {
  return { id: o.id, orderNumber: o.orderNumber, total: o.total, customerId: o.customerId };
}

/** W8: a restored entry is dead when the sale was undone or its money is already booked. */
export function unpaidIsStale(
  orderStatus: string,
  payments: readonly { status: string }[],
): boolean {
  return (
    orderStatus === 'VOIDED' ||
    orderStatus === 'CANCELLED' ||
    payments.some((p) => p.status === 'PAID')
  );
}
