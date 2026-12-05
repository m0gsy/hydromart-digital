import {
  MilestoneCandidatesTruncatedError,
  VoucherAppOnlyError,
  VoucherLinesRequiredError,
  VoucherNeedsAppUpdateError,
  VoucherNotApplicableError,
} from '../../src/domain/errors';
import {
  DiscountType,
  VoucherLine,
  VoucherRules,
  computeDiscount,
  eligibleSubtotal,
  supportsFreeUnit,
} from '../../src/domain/voucher';

const GALON = 'p-galon';
const REFILL = 'p-refill';
const CAT = 'c-air';

const rules = (o: Partial<VoucherRules> = {}): VoucherRules => ({
  discountType: DiscountType.FREE_UNIT,
  value: 1,
  minSpend: 0,
  maxDiscount: null,
  validFrom: null,
  validUntil: null,
  usageLimit: null,
  perCustomerLimit: 1,
  budgetCap: null,
  active: true,
  productId: GALON,
  categoryId: null,
  ...o,
});
const line = (o: Partial<VoucherLine> & { productId: string }): VoucherLine => ({
  categoryId: CAT,
  lineTotal: 0,
  ...o,
});
/** What VoucherService.quote does: eligible subtotal first, then the discount on it. */
const price = (v: VoucherRules, lines: VoucherLine[]): number =>
  computeDiscount(
    v,
    eligibleSubtotal(v, lines.reduce((s, l) => s + l.lineTotal, 0), lines),
    0,
    lines,
  );

describe('computeDiscount · FREE_UNIT', () => {
  const two = [line({ productId: GALON, lineTotal: 16000, quantity: 2, unitPrice: 8000 })];

  it('gives one unit free on a single line', () => {
    expect(price(rules(), two)).toBe(8000);
  });

  it('gives `value` units free and never more units than the basket has', () => {
    expect(price(rules({ value: 2 }), two)).toBe(16000);
    expect(price(rules({ value: 5 }), two)).toBe(16000);
  });

  it('takes the cheapest units first across several matching lines', () => {
    const v = rules({ productId: null, categoryId: CAT });
    const lines = [
      line({ productId: 'a', lineTotal: 18000, quantity: 2, unitPrice: 9000 }),
      line({ productId: 'b', lineTotal: 7000, quantity: 1, unitPrice: 7000 }),
    ];
    expect(price(v, lines)).toBe(7000);
    expect(price({ ...v, value: 2 }, lines)).toBe(16000);
    expect(price({ ...v, value: 3 }, lines)).toBe(25000);
  });

  it('works on promo-priced lines and ignores zero-priced rows and empty quantities', () => {
    const lines = [
      line({ productId: GALON, lineTotal: 32000, quantity: 4, unitPrice: 8000 }),
      line({ productId: GALON, lineTotal: 0, quantity: 1, unitPrice: 0 }),
      line({ productId: GALON, lineTotal: 0, quantity: 0, unitPrice: 5000 }),
    ];
    expect(price(rules(), lines)).toBe(8000);
  });

  it('ignores lines outside the scope, even ones without quantity or price', () => {
    const lines = [
      line({ productId: REFILL, lineTotal: 5000 }),
      line({ productId: GALON, lineTotal: 8000, quantity: 1, unitPrice: 8000 }),
    ];
    expect(price(rules(), lines)).toBe(8000);
  });

  it('fails closed when a matching line has no quantity or no unit price', () => {
    expect(() => price(rules(), [line({ productId: GALON, lineTotal: 8000, unitPrice: 8000 })])).toThrow(
      VoucherNeedsAppUpdateError,
    );
    expect(() => price(rules(), [line({ productId: GALON, lineTotal: 8000, quantity: 1 })])).toThrow(
      VoucherNeedsAppUpdateError,
    );
    expect(new VoucherNeedsAppUpdateError()).toMatchObject({
      code: 'VOUCHER_NEEDS_APP_UPDATE',
      status: 422,
      message: 'Voucher ini butuh aplikasi versi terbaru. Perbarui aplikasi lalu coba lagi.',
    });
  });

  it('never exceeds the eligible subtotal it is handed', () => {
    expect(
      computeDiscount(rules(), 5000, 0, [line({ productId: GALON, lineTotal: 8000, quantity: 1, unitPrice: 8000 })]),
    ).toBe(5000);
  });

  it('fails closed on a fractional unit price or quantity (no fractional rupiah)', () => {
    expect(() =>
      price(rules(), [line({ productId: GALON, lineTotal: 7999, quantity: 1, unitPrice: 7999.5 })]),
    ).toThrow(VoucherNeedsAppUpdateError);
    expect(() =>
      price(rules(), [line({ productId: GALON, lineTotal: 8000, quantity: 1.5, unitPrice: 8000 })]),
    ).toThrow(VoucherNeedsAppUpdateError);
  });

  it('fails closed when value is not an integer >= 1', () => {
    for (const value of [0, -1, 1.5]) {
      expect(() => price(rules({ value }), two)).toThrow(VoucherNotApplicableError);
    }
  });

  it('caps at the order subtotal through the quote path', () => {
    const lines = [line({ productId: GALON, lineTotal: 14000, quantity: 2, unitPrice: 7000 })];
    const v = rules();
    const quote = (orderSubtotal: number): number =>
      computeDiscount(v, eligibleSubtotal(v, orderSubtotal, lines), 0, lines);
    expect(quote(12000)).toBe(7000);
    expect(quote(5000)).toBe(5000);
  });

  it('returns 0 when every matching line is zero-priced (quote refuses earlier in eligibleSubtotal)', () => {
    const lines = [line({ productId: GALON, lineTotal: 0, quantity: 1, unitPrice: 0 })];
    expect(computeDiscount(rules(), 8000, 0, lines)).toBe(0);
    expect(() => price(rules(), lines)).toThrow(VoucherNotApplicableError);
  });

  it('refuses an unscoped FREE_UNIT voucher and a call without lines', () => {
    expect(() => computeDiscount(rules({ productId: null, categoryId: null }), 8000, 0, two)).toThrow(
      VoucherNotApplicableError,
    );
    expect(() => computeDiscount(rules(), 8000)).toThrow(VoucherLinesRequiredError);
  });
});

describe('supportsFreeUnit (client capability flag)', () => {
  it('is true only when the list names FREE_UNIT, among other tokens or alone', () => {
    expect(supportsFreeUnit('FREE_UNIT')).toBe(true);
    expect(supportsFreeUnit('FOO,FREE_UNIT')).toBe(true);
    expect(supportsFreeUnit('FREE_UNIT, FOO')).toBe(true);
  });

  it('is false when the flag is absent, empty, unknown tokens only, or a near miss', () => {
    expect(supportsFreeUnit(undefined)).toBe(false);
    expect(supportsFreeUnit('')).toBe(false);
    expect(supportsFreeUnit('FOO,BAR')).toBe(false);
    expect(supportsFreeUnit('free_unit')).toBe(false);
    expect(supportsFreeUnit('FREE_UNITS')).toBe(false);
  });

  it('reads a repeated param (an array): each element split on commas, non-strings ignored', () => {
    expect(supportsFreeUnit(['X', 'FREE_UNIT'])).toBe(true);
    expect(supportsFreeUnit(['X', 'A,FREE_UNIT'])).toBe(true);
    expect(supportsFreeUnit(['X', 'Y'])).toBe(false);
    expect(supportsFreeUnit([])).toBe(false);
    expect(supportsFreeUnit([7 as unknown as string, 'FREE_UNIT'])).toBe(true);
    expect(supportsFreeUnit([7 as unknown as string])).toBe(false);
  });
});

describe('MilestoneCandidatesTruncatedError', () => {
  it('is a plain Error that names the voucher code', () => {
    const e = new MilestoneCandidatesTruncatedError('GALON6JTW');
    expect(e).toBeInstanceOf(Error);
    expect(e.message).toContain('GALON6JTW');
    expect(e.voucherCode).toBe('GALON6JTW');
    expect(e.name).toBe('MilestoneCandidatesTruncatedError');
  });
});

describe('VoucherAppOnlyError', () => {
  it('is a 422 with its own code and the agreed message', () => {
    const e = new VoucherAppOnlyError();
    expect(e.status).toBe(422);
    expect(e.code).toBe('VOUCHER_APP_ONLY');
    expect(e.message).toBe('Voucher ini hanya untuk pesanan lewat aplikasi');
  });
});
