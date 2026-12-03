import type { FreeItem } from '@/lib/counter-free';

/** What a buyer can settle with at the counter. */
export type CounterMethod = 'CASH' | 'QRIS' | 'TRANSFER';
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

/** W9: galon units the server will count — paid lines plus free (bonus) units. */
export function galonUnits(
  lines: readonly FreeItem[],
  free: readonly FreeItem[],
  isGallon: ReadonlyMap<string, boolean>,
): number {
  return [...lines, ...free].reduce(
    (sum, l) => sum + (isGallon.get(l.productId) ? l.quantity : 0),
    0,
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
