import { describe, expect, it } from 'vitest';

import { actionLabel, auditRoleLabel, readableTarget } from '@/lib/audit-action';
import { id } from '@/lib/dictionaries/id';

const t = (key: string): string => {
  const got = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], id);
  return typeof got === 'string' ? got : key;
};

describe('actionLabel', () => {
  it('reads known tokens as words', () => {
    expect(actionLabel('api-keys.rotate', t)).toBe('Kunci API diputar ulang');
    expect(actionLabel('settings.changed', t)).toBe('Pengaturan diubah');
    expect(actionLabel('feature-flags.express-fee.changed', t)).toBe('Feature flag · Biaya ekspres diubah');
  });
  it('reads the price and promo rule codes', () => {
    expect(actionLabel('depot.pricing_rule.created', t)).toBe('Depot · Aturan harga dinamis dibuat');
    expect(actionLabel('promo.rule.updated', t)).toBe('Promo · Aturan diubah');
  });
  it('still reads an unknown token, and never returns an empty string for a code', () => {
    expect(actionLabel('PAYROLL_UNAPPROVE', t)).toBe('PAYROLL UNAPPROVE');
    expect(actionLabel('', t)).toBe('');
  });
});

describe('readableTarget', () => {
  it('drops a bare id, which says nothing a person can use', () => {
    expect(readableTarget('3f2a9c1e-5b7d-4e8a-9c0b-1d2e3f4a5b6c')).toBe('');
    expect(readableTarget('3F2A9C1E-5B7D-4E8A-9C0B-1D2E3F4A5B6C')).toBe('');
    expect(readableTarget(' 3f2a9c1e-5b7d-4e8a-9c0b-1d2e3f4a5b6c ')).toBe('');
  });
  it('keeps a number or a code as it is', () => {
    expect(readableTarget('HM-261220-001')).toBe('HM-261220-001');
    expect(readableTarget('Jatiwaringin · PB')).toBe('Jatiwaringin · PB');
    expect(readableTarget('3f2a9c1e')).toBe('3f2a9c1e');
  });
  it('is empty when there is no target', () => {
    expect(readableTarget(null)).toBe('');
    expect(readableTarget(undefined)).toBe('');
  });
});

describe('auditRoleLabel', () => {
  it('reads a built-in role as its word and a custom role from its key', () => {
    expect(auditRoleLabel('SUPER_ADMIN', t)).toBe('Super admin');
    expect(auditRoleLabel('HEAD_OFFICE', t)).toBe('Head office');
    expect(auditRoleLabel('C_kasir_depot', t)).toBe('Kasir depot');
  });
  it('prints a role the dictionary does not know as it came, never as a missing key', () => {
    expect(auditRoleLabel('COURIER', t)).toBe('COURIER');
  });
});
