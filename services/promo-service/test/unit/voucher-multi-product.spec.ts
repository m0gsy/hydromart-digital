import {
  VoucherMinUnitsError,
  VoucherNeedsAppUpdateError,
  VoucherNotApplicableError,
} from '../../src/domain/errors';
import {
  DiscountType,
  VoucherLine,
  VoucherRules,
  computeDiscount,
  eligibleSubtotal,
} from '../../src/domain/voucher';

const rules = (over: Partial<VoucherRules> = {}): VoucherRules => ({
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
  ...over,
});
const line = (productId: string, quantity: number, unitPrice: number): VoucherLine => ({
  productId,
  categoryId: 'c-1',
  quantity,
  unitPrice,
  lineTotal: quantity * unitPrice,
});
const CART = [line('p-19', 1, 8000), line('p-15', 1, 7000), line('p-other', 1, 1000)];
const MANY = { productIds: ['p-19', 'p-15'] };

describe('a voucher covering several products', () => {
  it('prices only the picked products', () => {
    expect(eligibleSubtotal(rules(MANY), 16000, CART)).toBe(15000);
  });
  it('frees the cheapest unit among the picked products, not the cheapest in the cart', () => {
    expect(computeDiscount(rules(MANY), 15000, 0, CART)).toBe(7000);
  });
  it('refuses a cart with none of them', () => {
    expect(() => eligibleSubtotal(rules(MANY), 1000, [line('p-other', 1, 1000)])).toThrow(
      VoucherNotApplicableError,
    );
  });
});

describe('minUnits (beli N galon)', () => {
  const bogo = rules({ ...MANY, minUnits: 2 });
  it('refuses one unit and accepts two, across the picked products', () => {
    expect(() => eligibleSubtotal(bogo, 8000, [line('p-19', 1, 8000)])).toThrow(VoucherMinUnitsError);
    expect(eligibleSubtotal(bogo, 15000, CART)).toBe(15000);
  });
  it('does not count a free row or a product outside the scope', () => {
    const cart = [line('p-19', 1, 8000), line('p-19', 1, 0), line('p-other', 5, 1000)];
    expect(() => eligibleSubtotal(bogo, 13000, cart)).toThrow(VoucherMinUnitsError);
  });
  it('asks an old client for an update instead of guessing the quantity', () => {
    const old = [{ productId: 'p-19', categoryId: 'c-1', lineTotal: 16000 }];
    expect(() => eligibleSubtotal(bogo, 16000, old)).toThrow(VoucherNeedsAppUpdateError);
  });
});
