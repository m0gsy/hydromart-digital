// Depot-manager approval queue (design cells 1c/2a-2c/10c/12a). A depot-scoped inbox of
// value decisions a manager must sign off — stock-count losses, deposit refunds, COD
// shortfalls. Mirrors the Prisma enums; the domain never imports the generated client.

import { BUSINESS_TIME_ZONE, localDayKey } from '@hydromart/platform';

export enum ApprovalType {
  OPNAME_VARIANCE = 'OPNAME_VARIANCE',
  DEPOSIT_REFUND = 'DEPOSIT_REFUND',
  COD_VARIANCE = 'COD_VARIANCE',
  /** M15-11: empty-gallon return beyond the depot's outstanding balance. */
  GALLON_VARIANCE = 'GALLON_VARIANCE',
}

export enum ApprovalStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  HELD = 'HELD',
}

/** JSON snapshot rendered on the detail screen (shape varies by type). */
export type ApprovalPayload = Record<string, unknown>;

/** A depot-scoped value decision awaiting (or past) a manager's sign-off. */
export interface Approval {
  id: string;
  depotId: string;
  type: ApprovalType;
  status: ApprovalStatus;
  title: string;
  /** Account id of the operator/system that raised the item. */
  submittedBy: string;
  /** Human subject of the decision (product / customer / courier name). */
  subjectRef: string | null;
  /** Signed rupiah at stake: loss (opname), refund (deposit), shortfall (COD). */
  amountIdr: number;
  /** Snapshot for the detail view: {system,physical,variance} | {condition,deposit} | {expected,received}. */
  payload: ApprovalPayload;
  /** At/under |amount| this item auto-passed without review. */
  autoPassThreshold: number;
  decisionNote: string | null;
  decidedBy: string | null;
  decidedAt: Date | null;
  createdAt: Date;
  /**
   * `subjectRef` in words ("Shift kasir · 20 Des 2026", "Pengembalian galon · 3 unit"), for
   * screens that must not print an id. Derived when the item is read, never stored, so items
   * raised before it existed get one too; null when there is nothing to say.
   */
  subjectLabel?: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

/** "20 Des 2026", the WIB day of `at`. Not Intl: a small-ICU Node would answer in English. */
function dayLabel(at: Date): string {
  const [year, month, day] = localDayKey(at, BUSINESS_TIME_ZONE).split('-');
  return `${Number(day)} ${MONTHS[Number(month) - 1]} ${year}`;
}

const gallons = (n: unknown): string =>
  typeof n === 'number' && n > 0 ? ` · ${n} unit` : '';

/** What to say about an item whose `subjectRef` is only an id, by what the item is. */
const WORDS_FOR_ID: Record<ApprovalType, string> = {
  [ApprovalType.OPNAME_VARIANCE]: 'Hitung stok',
  [ApprovalType.DEPOSIT_REFUND]: 'Pengembalian galon',
  [ApprovalType.COD_VARIANCE]: 'Selisih kas',
  [ApprovalType.GALLON_VARIANCE]: 'Selisih galon',
};

/**
 * What an approval is about, in words. A shift is told by the day it closed (the title already
 * carries the cashier's name); a gallon item by its unit count; a stock count by the item's
 * own label, which is what `subjectRef` holds for it. An id is never returned.
 */
export function subjectLabelOf(
  a: Pick<Approval, 'type' | 'subjectRef' | 'payload' | 'createdAt'>,
): string | null {
  const ref = a.subjectRef;
  if (!ref) return null;
  if (ref.startsWith('shift:')) return `Shift kasir · ${dayLabel(a.createdAt)}`;
  if (a.type === ApprovalType.GALLON_VARIANCE) {
    // Raised from two places: a return past the balance, and an issue past the stock.
    if (typeof a.payload.excessGallons === 'number') {
      return `Pengembalian galon${gallons(a.payload.excessGallons)}`;
    }
    if (typeof a.payload.shortfallGallons === 'number') {
      return `Galon keluar${gallons(a.payload.shortfallGallons)}`;
    }
  }
  if (a.type === ApprovalType.DEPOSIT_REFUND && UUID.test(ref)) {
    return `Pengembalian galon${gallons(a.payload.quantity)}`;
  }
  return UUID.test(ref) ? WORDS_FOR_ID[a.type] : ref;
}

/**
 * True when the value is large enough to need a human decision. Auto-passes (no review)
 * when the absolute amount is at or under the threshold — mirrors payout's isAutoApproved.
 */
export function needsApproval(amountIdr: number, threshold: number): boolean {
  return Math.abs(amountIdr) > threshold;
}
