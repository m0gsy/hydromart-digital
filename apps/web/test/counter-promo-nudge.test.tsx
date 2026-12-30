// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/locale-context', async () => {
  const { id } = await import('@/lib/dictionaries/id');
  const lookup = (key: string, vars: Record<string, string | number> = {}) => {
    const raw = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], id);
    return String(raw ?? key).replace(/\{(\w+)\}/g, (_, v) => String(vars[v] ?? ''));
  };
  return { useT: () => ({ t: lookup }) };
});

import { CounterPromoStrip, counterPromoNudge, describeCounterPromo } from '@/components/dashboard/counter-promos';
import type { PromoRule } from '@/lib/types';

const t = (key: string, vars: Record<string, string | number> = {}) =>
  `${key}${JSON.stringify(vars)}`;
const name = (id: string) => (id === 'p-air' ? 'Air Galon 19L' : undefined);

const rule = (o: Partial<PromoRule>): PromoRule =>
  ({
    id: 'r-1',
    name: 'Promo',
    kind: 'BUY_X_GET_Y',
    productId: 'p-air',
    buyQty: 2,
    getQty: 1,
    minQty: 1,
    maxQty: null,
    minSubtotal: null,
    firstOrderOnly: false,
    ...o,
  }) as PromoRule;

const basket = (q: number, subtotal: number | null = null) => ({
  qtyOf: (id: string) => (id === 'p-air' ? q : 0),
  subtotal,
});

/*
 * PR-C. The sentence a cashier can say to sell a little more, only where the rule says exactly
 * what is missing.
 */
describe('counterPromoNudge', () => {
  it('names how many more earn the free unit', () => {
    expect(counterPromoNudge(rule({ name: 'Beli 2 Gratis 1' }), basket(1), t, name)).toBe(
      'opsFix.walkIn.nudgeAddMore{"n":1,"name":"Air Galon 19L","promo":"Beli 2 Gratis 1"}',
    );
  });

  it('points at the next bonus once past the first one', () => {
    expect(counterPromoNudge(rule({ buyQty: 3 }), basket(4), t, name)).toContain('"n":2');
  });

  it('says nothing for a product not in the basket, or a bonus already earned', () => {
    expect(counterPromoNudge(rule({}), basket(0), t, name)).toBeNull();
    expect(counterPromoNudge(rule({}), basket(2), t, name)).toBeNull();
  });

  it('never promises past the rule ceiling or to a buyer it cannot check', () => {
    expect(counterPromoNudge(rule({ kind: 'SPECIAL_PRICE', minQty: 3, maxQty: 2 }), basket(1), t, name)).toBeNull();
    expect(counterPromoNudge(rule({ firstOrderOnly: true }), basket(1), t, name)).toBeNull();
  });

  it('stops at the most a rule gives for free, however many are bought', () => {
    const r = rule({ buyQty: 1, getQty: 1, maxQty: 2, minQty: 1 });
    expect(counterPromoNudge(r, basket(2), t, name)).toBeNull();
    // Two of a "buy 2 get 1, at most 1 free" are in: the third and fourth earn nothing more.
    expect(counterPromoNudge(rule({ maxQty: 1 }), basket(3), t, name)).toBeNull();
    expect(counterPromoNudge(rule({ maxQty: 1 }), basket(1), t, name)).toContain('"n":1');
  });

  it('tells the cashier the most that is free', () => {
    expect(describeCounterPromo(rule({ buyQty: 1, maxQty: 2 }), t, name)).toContain('opsFix.walkIn.promoMaxFree{"max":2}');
    expect(describeCounterPromo(rule({ kind: 'SPECIAL_PRICE', maxQty: 2 }), t, name)).not.toContain('promoMaxFree');
  });

  it('counts a minimum quantity for a price promo', () => {
    expect(
      counterPromoNudge(rule({ kind: 'SPECIAL_PRICE', minQty: 3 }), basket(1), t, name),
    ).toContain('"n":2');
  });

  it('names the rupiah still missing for an order discount, from the priced subtotal only', () => {
    const r = rule({ kind: 'ORDER_DISCOUNT', productId: null, minSubtotal: 50000, name: 'Belanja Hemat' });
    expect(counterPromoNudge(r, basket(2, 40000), t, name)).toBe(
      'opsFix.walkIn.nudgeSpendMore{"amount":"Rp 10.000","promo":"Belanja Hemat"}',
    );
    expect(counterPromoNudge(r, basket(2, null), t, name)).toBeNull();
    expect(counterPromoNudge(r, basket(3, 60000), t, name)).toBeNull();
  });
});

describe('CounterPromoStrip', () => {
  it('ticks the promo the server applied to this basket and nudges the one it is close to', () => {
    render(
      <CounterPromoStrip
        rules={[
          rule({ id: 'a', name: 'Beli 2 Gratis 1' }),
          rule({ id: 'b', name: 'Beli 3 Gratis 2', buyQty: 3, getQty: 2 }),
        ]}
        productName={name}
        appliedIds={new Set(['a'])}
        basket={basket(2)}
      />,
    );
    expect(screen.getByText('✓ Berlaku')).toBeTruthy();
    expect(screen.getByText('Tambah 1 Air Galon 19L lagi → Beli 3 Gratis 2')).toBeTruthy();
  });

  // One promo per order: a lower price and free units never join, and which of the two wins at the
  // bigger quantity is the server's sum, so the cashier must not promise the other one.
  it.each([
    ['free units while a promo price is on the basket', 'price'],
    ['a promo price while free units are on the basket', 'free'],
  ])('does not nudge towards %s', (_, applied) => {
    render(
      <CounterPromoStrip
        rules={[
          rule({ id: 'price', name: 'Harga Jumat', kind: 'SPECIAL_PRICE', minQty: applied === 'price' ? 1 : 3 }),
          rule({ id: 'free', name: 'Beli 3 Gratis 1', buyQty: applied === 'free' ? 2 : 3 }),
        ]}
        productName={name}
        appliedIds={new Set([applied])}
        basket={basket(2)}
      />,
    );
    expect(screen.queryByText(/^Tambah/)).toBeNull();
  });

  // Owner decision 2026-12-30: the rule covers every kind, so none is promised beside another.
  it.each(['ORDER_DISCOUNT', 'BUNDLE_GIFT', 'BUY_X_GET_Y'] as const)(
    'does not nudge towards a %s while another kind of promo is on the basket',
    (kind) => {
      const other = rule({ id: 'other', name: 'Lain', kind, buyQty: 3, getQty: 1, minSubtotal: 50000 });
      const strip = (appliedIds: string[]) => (
        <CounterPromoStrip
          rules={[rule({ id: 'price', name: 'Harga Jumat', kind: 'SPECIAL_PRICE' }), other]}
          productName={name}
          appliedIds={new Set(appliedIds)}
          basket={basket(2, 40000)}
        />
      );
      const { rerender } = render(strip([]));
      expect(screen.getByText(/→ Lain$/)).toBeTruthy();
      rerender(strip(['price']));
      expect(screen.queryByText(/→ Lain$/)).toBeNull();
    },
  );

  it('still nudges towards a second promo price, which can join the first on another product', () => {
    render(
      <CounterPromoStrip
        rules={[
          rule({ id: 'a', name: 'Harga Jumat', kind: 'SPECIAL_PRICE' }),
          rule({ id: 'b', name: 'Hemat 10%', kind: 'PERCENTAGE_OFF', minQty: 3 }),
        ]}
        productName={name}
        appliedIds={new Set(['a'])}
        basket={basket(2)}
      />,
    );
    expect(screen.getByText(/→ Hemat 10%$/)).toBeTruthy();
  });
});
