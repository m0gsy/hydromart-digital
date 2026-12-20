import { describe, expect, it } from 'vitest';

import {
  campaignChannelLabel,
  campaignStatusLabel,
  churnRiskLabel,
  eventLabel,
  importRowLabel,
  itemTypeLabel,
  ownershipLabel,
  paymentMethodLabel,
  paymentStatusLabel,
  tierLabel,
} from '@/lib/code-labels';
import { en } from '@/lib/dictionaries/en';
import { id } from '@/lib/dictionaries/id';

/**
 * Screens printed the codes the server sends (CASH, PAID, GOLD, HIGH, AIR…). These helpers turn
 * each into a word through the app's own dictionaries, so the tests resolve against the REAL id
 * and en dictionaries: a code whose word is missing in either language answers with its key
 * (`labels.tier.GOLD`) and fails here.
 */
const resolver =
  (dict: unknown) =>
  (key: string): string => {
    const value = key
      .split('.')
      .reduce<unknown>((acc, part) => (acc as Record<string, unknown> | undefined)?.[part], dict);
    return typeof value === 'string' ? value : key;
  };
const tId = resolver(id);
const tEn = resolver(en);

type Helper = (t: (key: string) => string, code: string | null | undefined) => string;

/** Every code the server can send for each helper, with the Indonesian and English word. */
const TABLE: { name: string; helper: Helper; words: [code: string, id: string, en: string][] }[] = [
  {
    name: 'paymentMethodLabel',
    helper: paymentMethodLabel,
    words: [
      ['CASH', 'Tunai', 'Cash'],
      ['TRANSFER', 'Transfer bank', 'Bank transfer'],
      ['QRIS', 'QRIS', 'QRIS'],
      ['EWALLET', 'E-wallet', 'E-wallet'],
      ['VA', 'Virtual account', 'Virtual account'],
    ],
  },
  {
    name: 'paymentStatusLabel',
    helper: paymentStatusLabel,
    words: [
      ['PENDING', 'Menunggu pembayaran', 'Awaiting payment'],
      ['PAID', 'Lunas', 'Settled'],
      ['FAILED', 'Gagal', 'Failed'],
      ['CANCELLED', 'Dibatalkan', 'Cancelled'],
      ['REFUNDED', 'Dikembalikan', 'Refunded'],
    ],
  },
  {
    name: 'tierLabel',
    helper: tierLabel,
    words: [
      ['REGULAR', 'Reguler', 'Regular'],
      ['SILVER', 'Perak', 'Silver'],
      ['GOLD', 'Emas', 'Gold'],
      ['PLATINUM', 'Platinum', 'Platinum'],
    ],
  },
  {
    name: 'churnRiskLabel',
    helper: churnRiskLabel,
    words: [
      ['HIGH', 'Risiko tinggi', 'High risk'],
      ['MEDIUM', 'Risiko sedang', 'Medium risk'],
      ['LOW', 'Risiko rendah', 'Low risk'],
    ],
  },
  {
    name: 'itemTypeLabel',
    helper: itemTypeLabel,
    words: [
      ['AIR', 'Air', 'Water'],
      ['GALON', 'Galon', 'Gallon'],
      ['TUTUP', 'Tutup', 'Cap'],
      ['SEGEL', 'Segel', 'Seal'],
      ['PRODUK', 'Produk', 'Product'],
    ],
  },
  {
    name: 'campaignStatusLabel',
    helper: campaignStatusLabel,
    words: [
      ['DRAFT', 'Draf', 'Draft'],
      ['SENDING', 'Sedang dikirim', 'Sending'],
      ['SENT', 'Terkirim', 'Sent'],
      ['COMPLETED_WITH_FAILURES', 'Selesai, sebagian gagal', 'Finished, some failed'],
      ['CANCELLED', 'Dibatalkan', 'Cancelled'],
    ],
  },
  {
    name: 'campaignChannelLabel',
    helper: campaignChannelLabel,
    words: [
      ['WHATSAPP', 'WhatsApp', 'WhatsApp'],
      ['IN_APP', 'Notifikasi aplikasi', 'In-app notification'],
    ],
  },
  {
    name: 'ownershipLabel',
    helper: ownershipLabel,
    words: [
      ['HKP', 'Milik pusat', 'Central'],
      ['WARALABA', 'Waralaba', 'Franchise'],
    ],
  },
  {
    name: 'importRowLabel',
    helper: importRowLabel,
    words: [
      ['created', 'Dibuat', 'Created'],
      ['updated', 'Diperbarui', 'Updated'],
      ['skipped', 'Dilewati', 'Skipped'],
      ['failed', 'Gagal', 'Failed'],
    ],
  },
];

describe.each(TABLE)('$name', ({ helper, words }) => {
  it.each(words)('says %s as a word in Indonesian and in English', (code, indonesian, english) => {
    expect(helper(tId, code)).toBe(indonesian);
    expect(helper(tEn, code)).toBe(english);
  });

  it('shows a code it does not know as itself, never as a key or a blank', () => {
    expect(helper(tId, 'SOMETHING_NEW')).toBe('SOMETHING_NEW');
    expect(helper(tEn, 'SOMETHING_NEW')).toBe('SOMETHING_NEW');
    // A key of Object.prototype is not a code either.
    expect(helper(tId, 'constructor')).toBe('constructor');
    expect(helper(tId, 'toString')).toBe('toString');
  });

  it('answers an empty string for nothing', () => {
    expect(helper(tId, null)).toBe('');
    expect(helper(tId, undefined)).toBe('');
    expect(helper(tId, '')).toBe('');
  });

  it('never compares what t answered against the key, so a translator that echoes keys still works', () => {
    // The screens' tests stub `t` as `(k) => k`; the word for a known code is then the key.
    const [code] = words[0]!;
    expect(helper((k) => k, code)).toMatch(/^[a-zA-Z]+(\.[a-zA-Z_]+)+$/);
  });
});

describe('eventLabel', () => {
  it('says a notification event the way the inbox titles it', () => {
    expect(eventLabel(tId, 'ORDER_CONFIRMED')).toBe('Pesanan dikonfirmasi');
    expect(eventLabel(tEn, 'ORDER_CONFIRMED')).toBe('Order confirmed');
  });

  it('shows an event the dictionary does not have as itself', () => {
    expect(eventLabel(tId, 'BRAND_NEW_EVENT')).toBe('BRAND_NEW_EVENT');
  });

  it('answers an empty string for nothing', () => {
    expect(eventLabel(tId, null)).toBe('');
    expect(eventLabel(tId, undefined)).toBe('');
  });
});
