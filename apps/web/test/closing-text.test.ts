import { describe, expect, it } from 'vitest';

import { attentionText, closingText, rupiahTyped } from '@/lib/closing-text';
import { translate } from '@/lib/locale-context';
import type { ClosingAttentionItem } from '@/lib/types';

import { closingReport, openReport, unreadReport } from './fixtures/closing-report';

const CLOSE = { closedAt: '2026-12-27T14:14:00.000Z', closedByName: 'Kepala Contoh' };

describe('rupiahTyped: the amount as somebody wrote it', () => {
  it.each([
    ['431000', 431000],
    ['431.000', 431000],
    ['Rp 431.000', 431000],
    ['Rp1.250.000', 1250000],
    ['1,250,000', 1250000],
    // a last group of one or two digits is the cents
    ['431.000,00', 431000],
    ['431,000.00', 431000],
    ['431.000,5', 431000],
    // the dash of "Rp 431.000,-", and punctuation copied along with the figure
    ['Rp 431.000,-', 431000],
    ['431.000,00,-', 431000],
    ['431.000,00.', 431000],
    ['431.000.', 431000],
    ['0', 0],
    ['Rp 0', 0],
  ])('%s is %d', (raw, value) => {
    expect(rupiahTyped(raw)).toBe(value);
  });

  it.each(['', '   ', 'Rp', 'tidak ada', ',', '.'])('finds no figure in %j', (raw) => {
    expect(rupiahTyped(raw)).toBeNull();
  });
});

describe('closingText: the WhatsApp summary', () => {
  it('writes a closed day in the order the depots type it', () => {
    const text = closingText(closingReport(), CLOSE, translate);
    expect(text).toBe(
      [
        '*Laporan closing depot Contoh*',
        '27/12/2026 (ditutup 21:14 oleh Kepala Contoh)',
        '',
        'Terjual: 70 galon',
        'Omzet: Rp475.000',
        '- Kasir: 23 x Rp8.000 = Rp184.000',
        '- Kasir: 3 x Rp7.000 = Rp21.000',
        '- Antaran: 11 x Rp8.000 = Rp88.000',
        '- Reseller: 25 galon = Rp150.000',
        '- Gratis/voucher: 8 galon',
        '- Ongkir: Rp32.000 (8 nota)',
        '',
        'Uang masuk',
        '- Tunai: Rp475.000',
        '- QRIS: Rp0',
        '- Transfer: Rp0',
        '',
        'Uang keluar: Rp44.000',
        '- Bensin: Rp12.000 (Bensin motor)',
        '- Ongkir kurir: Rp32.000 (Kurir Contoh)',
        '',
        'Harus disetor: Rp431.000',
        'Disetor: Rp322.000',
        'Selisih: -Rp109.000',
        '',
        'Meter: 1.354,733 -> 1.356,092 = 1,359 m3 (71,5 galon), selisih 1,5 galon',
        'Stok: Galon kosong 95, Tutup 425, Segel tidak dihitung, Tisu 3',
        '',
        'Perlu dilihat:',
        '- Selisih setoran -Rp109.000',
        '- Stok Tutup selisih -5',
        '',
        'Catatan: PB dan kasbon belum dicatat',
      ].join('\n'),
    );
    expect(text.length).toBeLessThan(1800);
    expect(text).not.toContain('Pembeli');
  });

  // The text goes to a WhatsApp group. A kasbon is somebody's own advance: the amount is said, not
  // whose it is. A bon whose description only repeats its kind is not said twice.
  it('names no employee on a kasbon line, and does not repeat a bon that is described by its kind', () => {
    const base = closingReport();
    const out = (kind: 'FUEL' | 'KASBON' | 'OTHER', id: string, label: string, amountIdr: number) => ({
      kind, id, label, amountIdr, at: '2026-12-27T05:00:00.000Z', requestedBy: null, approvedBy: null, notas: null, gallons: null,
    });
    const text = closingText(
      closingReport({
        moneyOut: {
          ...base.moneyOut!,
          items: [
            out('KASBON', 'k1', 'Karyawan Contoh', 50_000),
            out('FUEL', 'f2', ' bensin ', 12_000),
            out('OTHER', 'o1', 'Plastik kresek', 6_000),
          ],
        },
      }),
      CLOSE,
      translate,
    );
    expect(text).toContain('- Kasbon: Rp50.000\n');
    expect(text).not.toContain('Karyawan Contoh');
    expect(text).toContain('- Bensin: Rp12.000\n');
    expect(text).toContain('- Bon lain: Rp6.000 (Plastik kresek)');
  });

  // A gallon line carries no product name, so two gallon products of one kind at one price would
  // read as the same line twice. They are one line, as a depot writes it.
  it('adds up gallons of one kind at one price, and keeps other goods apart', () => {
    const base = closingReport();
    const line = (kind: 'KASIR' | 'ANTARAN', productName: string, unitPriceIdr: number, quantity: number, isGallon = true) => ({
      kind, productName, unitPriceIdr, quantity, amountIdr: unitPriceIdr * quantity, isGallon,
    });
    const text = closingText(
      closingReport({
        sales: {
          ...base.sales!,
          lines: [
            line('KASIR', 'Galon A', 7000, 1),
            line('KASIR', 'Galon A', 8000, 7),
            line('KASIR', 'Galon B', 7000, 4),
            line('ANTARAN', 'Galon B', 7000, 2),
            line('KASIR', 'Tutup galon', 7000, 3, false),
          ],
        },
      }),
      CLOSE,
      translate,
    );
    expect(text).toContain('- Kasir: 5 x Rp7.000 = Rp35.000\n- Kasir: 7 x Rp8.000 = Rp56.000\n- Antaran: 2 x Rp7.000 = Rp14.000\n- Kasir Tutup galon: 3 x Rp7.000 = Rp21.000');
    expect(text.match(/- Kasir: /g)).toHaveLength(2);
  });

  // A day closed by an older app has no sheet frozen with it: the figures are today's reading
  // of that day, and a text that goes to a group says so.
  it('says when the figures of a closed day were worked out now', () => {
    const text = closingText(closingReport(), CLOSE, translate, false);
    expect(text).toContain('27/12/2026 (ditutup 21:14 oleh Kepala Contoh; angka dihitung dari data sekarang)');
    expect(closingText(closingReport(), CLOSE, translate)).toContain('27/12/2026 (ditutup 21:14 oleh Kepala Contoh)');
    expect(closingText(openReport(), null, translate, false)).toContain('27/12/2026 (BELUM DITUTUP)');
  });

  it('says an open day is not closed, and that the cash is not entered rather than unreadable', () => {
    const text = closingText(openReport(), null, translate);
    expect(text).toContain('27/12/2026 (BELUM DITUTUP)');
    expect(text).toContain('Disetor: belum diisi');
    expect(text).not.toContain('Selisih: ');
    // Nothing counted, nothing to say about stock.
    expect(text).not.toContain('Stok:');
    expect(text).not.toContain('Catatan:');
  });

  it('prints "belum terbaca" for what could not be read, never 0', () => {
    const text = closingText(unreadReport(), null, translate);
    expect(text).toContain('Terjual: belum terbaca');
    expect(text).toContain('Omzet: belum terbaca');
    expect(text).toContain('- Rincian penjualan: belum terbaca');
    expect(text).toContain('Uang masuk: belum terbaca');
    expect(text).toContain('Uang keluar: belum terbaca');
    expect(text).toContain('Harus disetor: belum terbaca');
    expect(text).toContain('Meter: belum terbaca');
    expect(text).not.toContain('Rp0');
  });

  it('says "pas" when the cash handed in is exactly what was due', () => {
    const full = closingReport();
    const text = closingText(
      closingReport({ deposit: { ...full.deposit, depositedIdr: 431_000, differenceIdr: 0 } }),
      { ...CLOSE, closedByName: null },
      translate,
    );
    expect(text).toContain('Selisih: pas');
    expect(text).toContain('oleh —');
  });

  it('keeps other goods, other discounts and a gap in the nota lines visible', () => {
    const full = closingReport();
    const text = closingText(
      closingReport({
        sales: {
          ...full.sales!,
          lines: [{ kind: 'AMBIL', productName: 'Tisu basah', unitPriceIdr: 500, quantity: 2, amountIdr: 1000, isGallon: false }],
          reseller: { ...full.sales!.reseller!, otherUnits: 2 },
          free: { units: 3, gallons: 1 },
          otherDiscountIdr: 500,
          adjustmentIdr: -200,
        },
        moneyIn: { ...full.moneyIn!, otherIdr: 9000 },
        meter: { ...full.meter!, closingM3: null },
      }),
      CLOSE,
      translate,
    );
    expect(text).toContain('- Ambil sendiri Tisu basah: 2 x Rp500 = Rp1.000');
    expect(text).toContain('- Reseller: 25 galon + 2 barang lain = Rp150.000');
    expect(text).toContain('- Gratis/voucher: 1 galon + 2 barang lain');
    expect(text).toContain('- Potongan lain: -Rp500');
    expect(text).toContain('- Selisih rincian nota: -Rp200');
    expect(text).toContain('- Lainnya: Rp9.000');
    expect(text).toContain('Meter: 1.354,733 -> belum diisi');
    expect(closingText(closingReport({ meter: null }), CLOSE, translate)).toContain('Meter: tidak diisi');
  });
});

/* The sentences of `attentionText()` in closing-pdf.ts, one per code. */
describe('attentionText', () => {
  const CASES: [ClosingAttentionItem, string][] = [
    [{ code: 'SOURCE_UNREADABLE', detail: 'sales, payments' }, 'Data belum terbaca: penjualan, pembayaran'],
    [{ code: 'NOTAS_CANCELLED', count: 2 }, '2 nota batal'],
    [{ code: 'NOTAS_VOIDED', count: 1 }, '1 nota di-void kasir'],
    [{ code: 'NOTAS_NOT_FINISHED', count: 3, amountIdr: 24_000 }, '3 nota belum selesai (masih diproses atau diantar), Rp24.000'],
    [{ code: 'REFUNDS', count: 1, amountIdr: 8000 }, '1 pembayaran dikembalikan, Rp8.000'],
    [{ code: 'PENDING_CLAIMS', count: 200, amountIdr: 1000, detail: 'more' }, 'Lebih dari 200 bon belum disetujui, Rp1.000'],
    [{ code: 'PENDING_KASBON', count: 1, amountIdr: 100_000 }, '1 kasbon belum disetujui, Rp100.000'],
    [{ code: 'FEE_WITHOUT_COURIER', count: 1, amountIdr: 2000 }, '1 nota berongkir tanpa nama kurir, Rp2.000 tidak dibayarkan'],
    [{ code: 'SALES_DO_NOT_ADD_UP', amountIdr: -500 }, 'Rincian nota tidak sama dengan totalnya, selisih -Rp500'],
    [{ code: 'DEPOSIT_NOT_ENTERED' }, 'Uang yang disetor belum diisi'],
    [{ code: 'CASH_DIFFERENCE', amountIdr: -109_000 }, 'Selisih setoran -Rp109.000'],
    [{ code: 'METER_NOT_READ' }, 'Meter air tidak diisi'],
    [{ code: 'METER_NOT_CLOSED' }, 'Meter malam belum diisi'],
    [{ code: 'METER_OVER_TOLERANCE', count: 6.5 }, 'Selisih meter 6,5 galon, melewati batas depot'],
    [{ code: 'METER_OVER_TOLERANCE' }, 'Selisih meter melewati batas depot'],
    [{ code: 'STOCK_DIFFERENCE', detail: 'SEGEL', count: -2 }, 'Stok Segel selisih -2'],
    [{ code: 'STOCK_NOT_COUNTED', detail: 'GALON_KOSONG, TISU' }, 'Stok tidak dihitung: Galon kosong, Tisu'],
    [
      { code: 'STOCK_OPENING_OLD', detail: 'TUTUP' },
      'Stok awal bukan hitungan kemarin (Tutup): selisih tidak dihitung, hitungan malam ini jadi patokan baru',
    ],
    [{ code: 'NO_NONCASH_PAYMENTS' }, 'Tidak ada pembayaran transfer atau QRIS tercatat hari ini'],
  ];

  it.each(CASES)('%o', (item, sentence) => {
    expect(attentionText(item, translate)).toBe(sentence);
  });

  it('covers all 18 codes', () => {
    expect(new Set(CASES.map(([item]) => item.code)).size).toBe(18);
  });
});
