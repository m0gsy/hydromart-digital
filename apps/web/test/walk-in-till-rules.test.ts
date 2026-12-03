// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';

import {
  canPay,
  emptiesRefused,
  galonUnits,
  unpaidIsStale,
  unpaidOrder,
  loadUnpaid,
  saveUnpaid,
  soldBeforeShift,
  type PayInputs,
} from '@/app/dashboard/walk-in/till-rules';

const ready: PayInputs = {
  busy: false,
  depotOnHold: false,
  hasLines: true,
  shiftOpen: true,
  total: 24000,
  quoteFresh: true,
  mode: 'PICKUP',
  method: 'CASH',
  deliveryReady: true,
  freeShort: false,
};

describe('canPay', () => {
  it('is true when everything is chosen', () => {
    expect(canPay(ready)).toBe(true);
  });
  it('W1: refuses until a payment method is chosen', () => {
    expect(canPay({ ...ready, method: null })).toBe(false);
  });
  it('W6: refuses until AMBIL or ANTAR is chosen', () => {
    expect(canPay({ ...ready, mode: null })).toBe(false);
  });
  it('W6: ANTAR needs a complete address', () => {
    expect(canPay({ ...ready, mode: 'DELIVER', deliveryReady: false })).toBe(false);
    expect(canPay({ ...ready, mode: 'DELIVER', deliveryReady: true })).toBe(true);
  });
  it('W11: a Rp0 sale needs no payment method', () => {
    expect(canPay({ ...ready, total: 0, method: null })).toBe(true);
    expect(canPay({ ...ready, total: 0, method: null, mode: null })).toBe(false);
  });
  it('W12: a free-unit shortfall blocks Bayar', () => {
    expect(canPay({ ...ready, freeShort: true })).toBe(false);
  });
  it.each([
    { busy: true },
    { depotOnHold: true },
    { hasLines: false },
    { shiftOpen: false },
    { shiftOpen: undefined },
    { total: null },
    { quoteFresh: false },
  ] as Partial<PayInputs>[])('stays blocked for %o', (patch) => {
    expect(canPay({ ...ready, ...patch })).toBe(false);
  });
});

describe('galonUnits (W9)', () => {
  const isGallon = new Map([
    ['g', true],
    ['g2', true],
    ['x', false],
  ]);
  const lines = [
    { productId: 'g', quantity: 1 },
    { productId: 'x', quantity: 5 },
  ];
  it('counts the paid galon lines only without free units', () => {
    expect(galonUnits(lines, [], isGallon)).toBe(1);
  });
  it('BOGO 1 paid + 1 free of the same galon allows 2 empties', () => {
    expect(galonUnits(lines, [{ productId: 'g', quantity: 1 }], isGallon)).toBe(2);
  });
  it('a gift of another product does not raise the ceiling', () => {
    expect(galonUnits(lines, [{ productId: 'g2', quantity: 1 }], isGallon)).toBe(1);
    expect(galonUnits(lines, [{ productId: 'x', quantity: 1 }], isGallon)).toBe(1);
  });
});

describe('emptiesRefused (W9)', () => {
  it('refuses a blank box for a pick-up with galon', () => {
    expect(emptiesRefused({ mode: 'PICKUP', galon: 3, typed: '' })).toBe(true);
    expect(emptiesRefused({ mode: 'PICKUP', galon: 3, typed: '  ' })).toBe(true);
  });
  it('accepts 0 and a count within the galon sold', () => {
    expect(emptiesRefused({ mode: 'PICKUP', galon: 3, typed: '0' })).toBe(false);
    expect(emptiesRefused({ mode: 'PICKUP', galon: 3, typed: '3' })).toBe(false);
  });
  it('refuses a count above the galon sold or not a number', () => {
    expect(emptiesRefused({ mode: 'PICKUP', galon: 3, typed: '4' })).toBe(true);
    expect(emptiesRefused({ mode: 'PICKUP', galon: 3, typed: '-1' })).toBe(true);
  });
  it('asks nothing without galon, or for a delivery', () => {
    expect(emptiesRefused({ mode: 'PICKUP', galon: 0, typed: '' })).toBe(false);
    expect(emptiesRefused({ mode: 'DELIVER', galon: 3, typed: '' })).toBe(false);
  });
});

describe('soldBeforeShift (W10)', () => {
  const shift = { status: 'OPEN' as const, openedAt: '2026-12-03T08:00:00.000Z' };
  it('is true for a sale created before the open shift', () => {
    expect(soldBeforeShift('2026-12-03T07:59:00.000Z', shift)).toBe(true);
  });
  it('is false inside the shift, or with no open shift to compare', () => {
    expect(soldBeforeShift('2026-12-03T08:01:00.000Z', shift)).toBe(false);
    expect(soldBeforeShift('2026-12-03T07:00:00.000Z', null)).toBe(false);
    expect(soldBeforeShift('2026-12-03T07:00:00.000Z', undefined)).toBe(false);
  });
});

describe('unpaid housekeeping (W8)', () => {
  it('stores only what the card and the retry need', () => {
    const full = {
      id: 'o1',
      orderNumber: 'WI-1',
      total: 5,
      customerId: 'c1',
      customerName: 'Budi',
      addressLine: 'Jl. Dago',
      items: [],
    };
    expect(unpaidOrder(full)).toEqual({ id: 'o1', orderNumber: 'WI-1', total: 5, customerId: 'c1' });
  });
  it('is stale when the sale was voided/cancelled or a payment is already PAID', () => {
    expect(unpaidIsStale('VOIDED', [])).toBe(true);
    expect(unpaidIsStale('CANCELLED', [])).toBe(true);
    expect(unpaidIsStale('COMPLETED', [{ status: 'PAID' }])).toBe(true);
    expect(unpaidIsStale('COMPLETED', [{ status: 'PENDING' }])).toBe(false);
    expect(unpaidIsStale('COMPLETED', [])).toBe(false);
  });
});

describe('unpaid persistence (W8)', () => {
  beforeEach(() => localStorage.clear());
  const u = { order: { id: 'o1' }, method: 'CASH', cashReceived: 1, paymentId: null };
  it('round-trips per scope and clears on null', () => {
    saveUnpaid('d1.c1', u);
    expect(loadUnpaid('d1.c1')).toEqual(u);
    expect(loadUnpaid('d1.c2')).toBeNull();
    saveUnpaid('d1.c1', null);
    expect(loadUnpaid('d1.c1')).toBeNull();
  });
  it('ignores a corrupt entry', () => {
    localStorage.setItem('hm.walkin.unpaid.d1.c1', '{nope');
    expect(loadUnpaid('d1.c1')).toBeNull();
  });
});
