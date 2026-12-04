import { describe, expect, it } from 'vitest';

import { auditChanges } from '@/lib/audit-changes';
import { id } from '@/lib/dictionaries/id';
import { en } from '@/lib/dictionaries/en';
import { formatDateTime } from '@/lib/format';

const dict = (d: unknown) => (key: string): string => {
  const got = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], d);
  return typeof got === 'string' ? got : key;
};
const t = dict(id);

const PRICING = {
  depotId: 'd1',
  productId: null,
  adjustType: 'FIXED',
  value: -1000,
  daysOfWeek: [] as number[],
  startMinute: null,
  endMinute: null,
  validFrom: null,
  validUntil: null,
  priority: 0,
  active: true,
  ruleId: 'r1',
};

describe('auditChanges', () => {
  it('reads the prod 17:42 promo row as exactly one line', () => {
    const before = { name: 'PB', kind: 'SPECIAL_PRICE', depotId: 'd1', specialPrice: '5000.00', active: false, ruleId: 'r' };
    const after = { ...before, active: true };
    expect(auditChanges('promo.rule.updated', { before, after, ruleId: 'r', depotId: 'd1', target: 'PB' }, t)).toEqual([
      'Status: Nonaktif → Aktif',
    ]);
  });

  it('prints a FIXED value change with signs and rupiah', () => {
    const m = { before: PRICING, after: { ...PRICING, value: -1500 } };
    expect(auditChanges('depot.pricing_rule.updated', m, t)).toEqual(['Nilai: −Rp 1.000 → −Rp 1.500']);
  });

  it('prints PERCENT and ABSOLUTE by the type of the same side', () => {
    const pct = { before: { ...PRICING, adjustType: 'PERCENT', value: -10 }, after: { ...PRICING, adjustType: 'PERCENT', value: 5 } };
    expect(auditChanges('depot.pricing_rule.updated', pct, t)).toEqual(['Nilai: −10% → +5%']);
    const abs = { before: { ...PRICING, adjustType: 'ABSOLUTE', value: 7000 }, after: { ...PRICING, adjustType: 'ABSOLUTE', value: '7500' } };
    expect(auditChanges('depot.pricing_rule.updated', abs, t)).toEqual(['Nilai: Rp 7.000 → Rp 7.500']);
    const kind = { before: PRICING, after: { ...PRICING, adjustType: 'PERCENT', value: 5 } };
    expect(auditChanges('depot.pricing_rule.updated', kind, t)).toEqual([
      'Jenis harga dinamis: Tambah-kurang Rp → Persen',
      'Nilai: −Rp 1.000 → +5%',
    ]);
  });

  it('prints days Monday-first and empty as every day, minutes as HH:MM', () => {
    const m = {
      before: PRICING,
      after: { ...PRICING, daysOfWeek: [5, 1], startMinute: 480, endMinute: 1050 },
    };
    expect(auditChanges('depot.pricing_rule.updated', m, t)).toEqual([
      'Hari: Setiap hari → Sen, Jum',
      'Jam mulai: — → 08:00',
      'Jam selesai: — → 17:30',
    ]);
    expect(auditChanges('depot.pricing_rule.updated', { before: m.after, after: PRICING }, t)[0]).toBe('Hari: Sen, Jum → Setiap hari');
  });

  it('treats money as number or numeric string alike', () => {
    const b = { name: 'X', specialPrice: '5000.00', minSubtotal: 0 };
    expect(auditChanges('promo.rule.updated', { before: b, after: { ...b, specialPrice: 5000 } }, t)).toEqual([]);
    expect(auditChanges('promo.rule.updated', { before: b, after: { ...b, specialPrice: '6000.00' } }, t)).toEqual([
      'Harga spesial: Rp 5.000 → Rp 6.000',
    ]);
  });

  it('shows a rename and a channel change', () => {
    const b = { name: 'A', channels: ['APP'] };
    expect(auditChanges('promo.rule.updated', { before: b, after: { name: 'B', channels: ['APP', 'COUNTER'] } }, t)).toEqual([
      'Nama: A → B',
      'Saluran: App → App, Kasir',
    ]);
  });

  it('lists the main settings of a created promo, skipping empties', () => {
    const lines = auditChanges(
      'promo.rule.created',
      {
        name: 'Harga Warlok', kind: 'SPECIAL_PRICE', depotId: 'd', productId: 'abcdef123456', categoryId: null,
        specialPrice: '4500.00', buyQty: null, firstOrderOnly: false, validFrom: null, daysOfWeek: [],
        startTime: '08:00', endTime: null, channels: ['COUNTER'], active: false, ruleId: 'r', target: 'x',
      },
      t,
    );
    expect(lines).toEqual([
      'Jenis promo: Harga spesial',
      'Produk: ID abcdef12',
      'Harga spesial: Rp 4.500',
      'Jam mulai: 08:00',
      'Saluran: Kasir',
      'Status: Nonaktif',
    ]);
    expect(auditChanges('promo.rule.deleted', { name: 'n', firstOrderOnly: true, active: true }, t)).toEqual([
      'Hanya order pertama: Ya',
      'Status: Aktif',
    ]);
  });

  it('lists a deleted pricing rule, all-products included', () => {
    expect(auditChanges('depot.pricing_rule.deleted', { ...PRICING, adjustType: 'PERCENT', value: -10 }, t)).toEqual([
      'Jenis harga dinamis: Persen',
      'Nilai: −10%',
      'Produk: Semua produk',
      'Prioritas: 0',
      'Status: Aktif',
    ]);
  });

  it('returns nothing for other actions, even with before/after', () => {
    expect(auditChanges('auth.login', { before: { a: 1 }, after: { a: 2 } }, t)).toEqual([]);
    expect(auditChanges('hr.employee.updated', { before: { active: false }, after: { active: true } }, t)).toEqual([]);
  });

  it('never throws on malformed metadata', () => {
    expect(auditChanges('promo.rule.updated', null, t)).toEqual([]);
    expect(auditChanges('promo.rule.updated', { before: 'x', after: {} }, t)).toEqual([]);
    expect(auditChanges('promo.rule.updated', { before: [], after: {} }, t)).toEqual([]);
    expect(auditChanges('promo.rule.updated', { after: {} }, t)).toEqual([]);
    expect(auditChanges('promo.rule.weird', { name: 'x' }, t)).toEqual([]);
    expect(auditChanges('depot.pricing_rule.created', { value: 'abc', daysOfWeek: 'x', startMinute: 'y' }, t)).toBeInstanceOf(Array);
  });

  it('has an English twin for every word', () => {
    const e = dict(en);
    const m = { before: { ...PRICING, daysOfWeek: [1] }, after: { ...PRICING, daysOfWeek: [5, 0], active: false, adjustType: 'ABSOLUTE' } };
    const lines = auditChanges('depot.pricing_rule.updated', m, e);
    expect(lines.join('\n')).not.toMatch(/hrFix\./);
    expect(lines).toContain('Days: Mon → Fri, Sun');
    expect(auditChanges('depot.pricing_rule.updated', { before: PRICING, after: { ...PRICING, daysOfWeek: [] } }, e)).toEqual([]);
  });

  it('has every auditChange word in English too', () => {
    const sub = (d: unknown) =>
      ['hrFix', 'auditChange'].reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], d);
    const keys = (o: unknown, pre = ''): string[] =>
      Object.entries(o as Record<string, unknown>).flatMap(([k, v]) =>
        typeof v === 'object' && v !== null ? keys(v, `${pre}${k}.`) : [`${pre}${k}`],
      );
    expect(keys(sub(id)).length).toBeGreaterThan(10);
    expect(keys(sub(en)).sort()).toEqual(keys(sub(id)).sort());
  });

  it('shows an unknown enum value as itself, never a dictionary path', () => {
    const lines = auditChanges(
      'promo.rule.updated',
      {
        before: { kind: 'SPECIAL_PRICE', channels: ['APP'], daysOfWeek: [1] },
        after: { kind: 'FLASH_SALE', channels: ['APP', 'KIOSK'], daysOfWeek: [1, 9] },
      },
      t,
    );
    expect(lines).toEqual(['Jenis promo: Harga spesial → FLASH_SALE', 'Hari: Sen → Sen, 9', 'Saluran: App → App, KIOSK']);
    expect(lines.join('\n')).not.toMatch(/hrFix\./);
  });

  it('returns nothing when only an unshown field changed', () => {
    const m = { before: PRICING, after: { ...PRICING, depotId: 'd2', ruleId: 'r9' } };
    expect(auditChanges('depot.pricing_rule.updated', m, t)).toEqual([]);
  });

  it('shows the time when a validity date moved within the same day', () => {
    const a = '2026-12-04T01:00:00.000Z';
    const b = '2026-12-04T05:00:00.000Z';
    const m = { before: { ...PRICING, validFrom: a }, after: { ...PRICING, validFrom: b } };
    expect(auditChanges('depot.pricing_rule.updated', m, t)).toEqual([
      `${t('hrFix.auditChange.label.validFrom')}: ${formatDateTime(a)} → ${formatDateTime(b)}`,
    ]);
    // The same instant written two ways is not a change.
    const same = { before: { ...PRICING, validFrom: a }, after: { ...PRICING, validFrom: '2026-12-04T01:00:00Z' } };
    expect(auditChanges('depot.pricing_rule.updated', same, t)).toEqual([]);
  });
});
