import { describe, expect, it } from 'vitest';

import { emptyVoucherForm, voucherFormFrom, voucherFormProblem, voucherFormToPayload } from '@/lib/voucher-form';
import type { Voucher } from '@/lib/types';

const ok = {
  ...emptyVoucherForm(),
  code: 'GALON6JTW',
  discountType: 'FREE_UNIT' as const,
  value: '1',
  productIds: ['p-1'],
  audience: 'GRANTED' as const,
  validFrom: '2026-12-05',
};

describe('voucherFormProblem · FREE_UNIT and auto-grant', () => {
  it('accepts a scoped FREE_UNIT voucher', () => {
    expect(voucherFormProblem(ok, 'create', false)).toBeNull();
  });
  it('needs a product or a category, and 1..99 whole units', () => {
    expect(voucherFormProblem({ ...ok, productIds: [] }, 'create', false)).toBe('needScope');
    expect(voucherFormProblem({ ...ok, categoryId: 'c-1', productIds: [] }, 'create', false)).toBeNull();
    expect(voucherFormProblem({ ...ok, value: '100' }, 'create', false)).toBe('freeUnitRange');
    expect(voucherFormProblem({ ...ok, value: '1.5' }, 'create', false)).toBe('freeUnitRange');
    expect(voucherFormProblem({ ...ok, value: '0' }, 'create', false)).toBe('needValue');
  });
  it('checks the threshold range and needs a start date', () => {
    expect(voucherFormProblem({ ...ok, grantAfterAppGallons: '5' }, 'create', false)).toBeNull();
    expect(voucherFormProblem({ ...ok, grantAfterAppGallons: '0' }, 'create', false)).toBe('grantRange');
    expect(voucherFormProblem({ ...ok, grantAfterAppGallons: '1001' }, 'create', false)).toBe('grantRange');
    expect(voucherFormProblem({ ...ok, grantAfterAppGallons: '5', validFrom: '' }, 'create', false)).toBe('needStart');
  });
  it('lets a milestone voucher be spent once per customer only', () => {
    const g = { ...ok, grantAfterAppGallons: '5' };
    expect(voucherFormProblem({ ...g, perCustomerLimit: '2' }, 'create', false)).toBe('grantOncePerCustomer');
    expect(voucherFormProblem({ ...g, perCustomerLimit: '1' }, 'create', false)).toBeNull();
    expect(voucherFormProblem({ ...g, perCustomerLimit: '' }, 'create', false)).toBeNull();
    expect(voucherFormProblem({ ...ok, perCustomerLimit: '5' }, 'create', false)).toBeNull();
  });
  it('ignores a leftover threshold when the audience is public', () => {
    expect(voucherFormProblem({ ...ok, audience: 'PUBLIC', grantAfterAppGallons: '5', validFrom: '' }, 'create', false)).toBeNull();
  });
});

describe('voucherFormToPayload · galon ke-6', () => {
  it('sends type, scope, appOnly and the threshold, and no maxDiscount', () => {
    const p = voucherFormToPayload({ ...ok, appOnly: true, grantAfterAppGallons: '5', maxDiscount: '9999' }, 'create');
    expect(p).toMatchObject({
      discountType: 'FREE_UNIT',
      value: 1,
      productId: 'p-1',
      maxDiscount: null,
      appOnly: true,
      grantAfterAppGallons: 5,
      validFrom: '2026-12-04T17:00:00.000Z',
    });
  });
  it('sends null for a blank threshold, and clears it when the audience is public', () => {
    expect(voucherFormToPayload(ok, 'create').grantAfterAppGallons).toBeNull();
    expect(voucherFormToPayload({ ...ok, audience: 'PUBLIC', grantAfterAppGallons: '5' }, 'edit').grantAfterAppGallons).toBeNull();
  });
});

describe('voucherFormFrom · galon ke-6', () => {
  it('reads appOnly and the threshold back, defaulting both for an older record', () => {
    const v = {
      id: 'v1', code: 'GALON6JTW', description: null, discountType: 'FREE_UNIT', value: 1, minSpend: 0,
      maxDiscount: null, validFrom: null, validUntil: null, usageLimit: null, perCustomerLimit: 1,
      usedCount: 0, active: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    } as Voucher;
    expect(voucherFormFrom({ ...v, appOnly: true, grantAfterAppGallons: 5 })).toMatchObject({ appOnly: true, grantAfterAppGallons: '5' });
    expect(voucherFormFrom(v)).toMatchObject({ appOnly: false, grantAfterAppGallons: '' });
  });
});

describe('galon ke-6 · form edges', () => {
  it('rejects a fractional threshold', () => {
    expect(voucherFormProblem({ ...ok, grantAfterAppGallons: '2.5' }, 'create', false)).toBe('grantRange');
  });

  it('switching away from FREE_UNIT drops the free-unit rules and keeps the user choices', () => {
    const pct = { ...ok, discountType: 'PERCENTAGE' as const, value: '10', maxDiscount: '5000', appOnly: true, grantAfterAppGallons: '5' };
    expect(voucherFormProblem(pct, 'create', false)).toBeNull();
    expect(voucherFormProblem({ ...pct, productIds: [] }, 'create', false)).toBeNull();
    expect(voucherFormProblem({ ...pct, value: '1.5' }, 'create', false)).toBeNull();
    const p = voucherFormToPayload(pct, 'create');
    expect(p).toMatchObject({ discountType: 'PERCENTAGE', value: 10, maxDiscount: 5000, appOnly: true, grantAfterAppGallons: 5 });

    const fixed = { ...pct, discountType: 'FIXED' as const, value: '2000' };
    expect(voucherFormProblem(fixed, 'create', false)).toBeNull();
    expect(voucherFormToPayload(fixed, 'create')).toMatchObject({ discountType: 'FIXED', value: 2000, maxDiscount: null, appOnly: true, grantAfterAppGallons: 5 });

    const pub = { ...pct, audience: 'PUBLIC' as const };
    expect(voucherFormToPayload(pub, 'edit')).toMatchObject({ appOnly: true, grantAfterAppGallons: null });
  });

  it('an old PERCENTAGE voucher round-trips with appOnly false and no threshold, rest unchanged', () => {
    const old = {
      id: 'v0', code: 'OLDPCT10', description: 'Diskon 10%', discountType: 'PERCENTAGE', value: 10, minSpend: 20000,
      maxDiscount: 5000, validFrom: '2025-12-31T17:00:00.000Z', validUntil: '2026-06-30T16:59:59.999Z', usageLimit: 100,
      perCustomerLimit: 2, usedCount: 3, active: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      audience: 'PUBLIC', productId: null, categoryId: 'c-9', budgetCap: 500000, depotId: 'd-1',
    } as Voucher;
    expect('appOnly' in old).toBe(false);
    expect('grantAfterAppGallons' in old).toBe(false);
    expect(voucherFormToPayload(voucherFormFrom(old), 'edit')).toEqual({
      description: 'Diskon 10%',
      audience: 'PUBLIC',
      discountType: 'PERCENTAGE',
      value: 10,
      minSpend: 20000,
      maxDiscount: 5000,
      validFrom: '2025-12-31T17:00:00.000Z',
      validUntil: '2026-06-30T16:59:59.999Z',
      usageLimit: 100,
      perCustomerLimit: 2,
      budgetCap: 500000,
      productId: null,
      productIds: [],
      categoryId: 'c-9',
      minUnits: null,
      depotId: 'd-1',
      appOnly: false,
      grantAfterAppGallons: null,
      active: true,
    });
  });
});

describe('several products and "beli N galon"', () => {
  const two = { ...ok, productIds: ['p-1', 'p-2'], minUnits: '2' };
  it('sends several as productIds and one as productId', () => {
    expect(voucherFormToPayload(two, 'create')).toMatchObject({ productId: null, productIds: ['p-1', 'p-2'], minUnits: 2 });
    expect(voucherFormToPayload(ok, 'create')).toMatchObject({ productId: 'p-1', productIds: [], minUnits: null });
  });
  it('reads a saved voucher of either shape back into the tick list', () => {
    const base = { discountType: 'FREE_UNIT', value: 1, code: 'BELI1GRATIS1' } as Voucher;
    expect(voucherFormFrom({ ...base, productIds: ['p-1', 'p-2'], minUnits: 2 })).toMatchObject({ productIds: ['p-1', 'p-2'], minUnits: '2' });
    expect(voucherFormFrom({ ...base, productId: 'p-1', productIds: [] }).productIds).toEqual(['p-1']);
  });
  it('needs a scope for a minimum, a whole number 1..99, and never products with a category', () => {
    const pct = { ...two, discountType: 'PERCENTAGE' as const, value: '10' };
    expect(voucherFormProblem({ ...pct, productIds: [] }, 'create', false)).toBe('needScope');
    expect(voucherFormProblem({ ...two, minUnits: '0' }, 'create', false)).toBe('minUnitsRange');
    expect(voucherFormProblem({ ...two, categoryId: 'c-1' }, 'create', false)).toBe('scopeBoth');
  });
});
