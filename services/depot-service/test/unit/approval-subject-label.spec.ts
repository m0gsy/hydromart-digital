import { ApprovalType, subjectLabelOf } from '../../src/domain/approval';

const ID = '3f2a9c1e-0000-4000-8000-00000000000a';
// 03:00 UTC on 20 Dec is 10:00 WIB the same day; 18:00 UTC on the 19th is already the 20th in WIB.
const MORNING = new Date('2026-12-20T03:00:00.000Z');
const LATE_UTC = new Date('2026-12-19T18:00:00.000Z');

const label = (
  type: ApprovalType,
  subjectRef: string | null,
  payload: Record<string, unknown> = {},
  createdAt = MORNING,
) => subjectLabelOf({ type, subjectRef, payload, createdAt });

describe('subjectLabelOf: what an approval is about, in words', () => {
  it('says nothing when there is no subject', () => {
    expect(label(ApprovalType.COD_VARIANCE, null)).toBeNull();
  });

  it('tells a cashier shift by the WIB day it closed', () => {
    expect(label(ApprovalType.COD_VARIANCE, `shift:${ID}`)).toBe('Shift kasir · 20 Des 2026');
    expect(label(ApprovalType.COD_VARIANCE, `shift:${ID}`, {}, LATE_UTC)).toBe(
      'Shift kasir · 20 Des 2026',
    );
  });

  it('counts gallons for a return past the balance and for an issue past the stock', () => {
    expect(label(ApprovalType.GALLON_VARIANCE, ID, { excessGallons: 3 })).toBe(
      'Pengembalian galon · 3 unit',
    );
    expect(label(ApprovalType.GALLON_VARIANCE, ID, { shortfallGallons: 2 })).toBe(
      'Galon keluar · 2 unit',
    );
    // A zero or missing count is left out rather than printed as "0 unit".
    expect(label(ApprovalType.GALLON_VARIANCE, ID, { excessGallons: 0 })).toBe(
      'Pengembalian galon',
    );
  });

  it('says "Selisih galon" for a gallon variance whose payload has no count', () => {
    expect(label(ApprovalType.GALLON_VARIANCE, ID)).toBe('Selisih galon');
  });

  it('counts the gallons of a deposit refund, and says only the words without a count', () => {
    expect(label(ApprovalType.DEPOSIT_REFUND, ID, { quantity: 4 })).toBe(
      'Pengembalian galon · 4 unit',
    );
    expect(label(ApprovalType.DEPOSIT_REFUND, ID)).toBe('Pengembalian galon');
  });

  it('keeps the item label a stock count already carries', () => {
    expect(label(ApprovalType.OPNAME_VARIANCE, 'Galon 19L')).toBe('Galon 19L');
  });

  it('never returns an id: a bare id becomes the words for its kind', () => {
    expect(label(ApprovalType.OPNAME_VARIANCE, ID)).toBe('Hitung stok');
    expect(label(ApprovalType.COD_VARIANCE, ID)).toBe('Selisih kas');
  });
});
