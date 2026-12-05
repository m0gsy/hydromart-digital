import { describe, expect, it } from 'vitest';

import { emptyVoucherForm, voucherFormFrom, voucherFormProblem, voucherFormToPayload } from '@/lib/voucher-form';
import type { Voucher } from '@/lib/types';

const ok = {
  ...emptyVoucherForm(),
  code: 'GALON6JTW',
  discountType: 'FREE_UNIT' as const,
  value: '1',
  productId: 'p-1',
  audience: 'GRANTED' as const,
  validFrom: '2026-12-05',
};

describe('voucherFormProblem · FREE_UNIT and auto-grant', () => {
  it('accepts a scoped FREE_UNIT voucher', () => {
    expect(voucherFormProblem(ok, 'create', false)).toBeNull();
  });
  it('needs a product or a category, and 1..99 whole units', () => {
    expect(voucherFormProblem({ ...ok, productId: '' }, 'create', false)).toBe('needScope');
    expect(voucherFormProblem({ ...ok, categoryId: 'c-1', productId: '' }, 'create', false)).toBeNull();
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
