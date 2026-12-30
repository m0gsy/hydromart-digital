import { attentionText, closingPdf } from '../../src/application/services/closing-pdf';
import { ClosingService } from '../../src/application/services/closing.service';
import { AttentionItem, ClosingSources, SalesNota, composeClosing } from '../../src/domain/closing';
import { DailyCloseController } from '../../src/modules/daily-close.controller';

/**
 * pdfkit writes each text call as one `[<hex> kern <hex> …] TJ` operator. Rendering the PDF
 * uncompressed and reading those back gives the cells in draw order: enough to assert what is
 * on the sheet without a PDF parser (the same trick order-service's daily sheet uses).
 */
function cellsOf(pdf: Buffer): string[] {
  const out: string[] = [];
  for (const m of pdf.toString('latin1').matchAll(/\[([^\]]*)\]\s*TJ/g)) {
    out.push([...m[1].matchAll(/<([0-9a-f]*)>/g)].map((h) => Buffer.from(h[1], 'hex').toString('latin1')).join(''));
  }
  return out;
}
const pages = (pdf: Buffer): number => (pdf.toString('latin1').match(/\/Type \/Page\b(?!s)/g) ?? []).length;
// In WinAnsi, the encoding pdfkit's built-in Helvetica uses.
const DASH = '\x97';
const DOT = '\xb7';

const GALON = 'Air Galon 19L (Isi Ulang)';
const nota = (id: string, over: Partial<SalesNota> = {}): SalesNota => ({
  id,
  orderNumber: `HM-${id}`,
  createdAt: '2026-12-27T00:24:00.000Z', // 07:24 in Jakarta
  status: 'COMPLETED',
  countsAsSale: true,
  voidReason: null,
  isWalkIn: true,
  isPickup: true,
  customerId: `cust-${id}`,
  recipientName: 'Pembeli',
  cashierId: 'kasir-1',
  cashierName: 'Kasir Satu',
  driverId: null,
  driverName: null,
  subtotalIdr: 16000,
  deliveryFeeIdr: 0,
  discountIdr: 0,
  totalIdr: 16000,
  items: [{ productName: GALON, unitPriceIdr: 8000, quantity: 2, lineTotalIdr: 16000, isGallon: true }],
  ...over,
});

const sources = (over: Partial<ClosingSources> = {}): ClosingSources => ({
  depotName: 'Depot Satu',
  sales: {
    notas: [
      nota('a'),
      nota('b', { isPickup: false, driverId: 'kurir-1', driverName: 'Kurir Satu', deliveryFeeIdr: 2000, totalIdr: 18000 }),
      nota('c', { subtotalIdr: 40000, discountIdr: 10000, totalIdr: 30000, items: [{ productName: GALON, unitPriceIdr: 8000, quantity: 5, lineTotalIdr: 40000, isGallon: true }] }),
      nota('x', { status: 'VOIDED', countsAsSale: false, voidReason: 'Salah input' }),
    ],
    meter: {
      reading: { openingM3: 1354.733, closingM3: 1356.092, openedAt: '2026-12-27T00:05:00.000Z', closedAt: '2026-12-27T14:00:00.000Z', openingTankPct: null, closingTankPct: 60 },
      meterLiters: 1359,
      varianceLiters: 29,
      varianceGallons: 1.5,
      varianceIdr: 9700,
      referenceVolumeMl: 19000,
      overTolerance: false,
      gallonsSold: 9,
      tank: { levelPct: 60 },
      openedByName: 'Petugas Pagi',
      closedByName: null,
    },
  },
  money: [
    { orderId: 'a', channel: 'counter', method: 'CASH', amountIdr: 16000, count: 1, paidAt: '2026-12-27T00:24:00.000Z' },
    { orderId: 'b', channel: 'counter', method: 'QRIS', amountIdr: 18000, count: 1, paidAt: '2026-12-27T03:00:00.000Z' },
    { orderId: 'lama', channel: 'delivery', method: 'TRANSFER', amountIdr: 5000, count: 1, paidAt: '2026-12-27T04:00:00.000Z' },
  ],
  refunds: [],
  claims: [{ id: 'c-1', category: 'FUEL', amountIdr: 12000, description: 'Bensin', reviewedAt: '2026-12-27T04:51:00.000Z', courierId: 'kurir-1', reviewedBy: 'mgr-1' }],
  kasbon: [],
  pendingClaims: { items: [], truncated: false },
  pendingKasbon: { items: [], truncated: false },
  agenIds: ['cust-c'],
  courierDeposits: [],
  gallons: { returned: 9, damaged: 0, issued: 9 },
  names: { 'kurir-1': 'Kurir Satu', 'mgr-1': 'Manajer Satu' },
  // counted last night: the sheets below are for 27 Dec
  openingStock: { TUTUP: { qty: 500, date: '2026-12-26' } },
  ...over,
});

const inputs = { depositedCashIdr: 1000, stock: [{ item: 'TUTUP' as const, counted: 490, received: 0 }], note: 'Selisih karena kasbon' };
const render = (over: Partial<ClosingSources> = {}, closed = true, typed: typeof inputs | null = inputs) =>
  closingPdf(
    {
      report: composeClosing('depot-1', '2026-12-27', sources(over), typed),
      close: closed ? { closedAt: '2026-12-27T14:05:00.000Z', closedByName: 'Kepala Depot' } : null,
      timeZone: 'Asia/Jakarta',
    },
    { compress: false },
  );

describe('closingPdf', () => {
  it('is a PDF, compressed unless asked otherwise', async () => {
    const report = composeClosing('depot-1', '2026-12-27', sources(), inputs);
    const pdf = await closingPdf({ report, close: null, timeZone: 'Asia/Jakarta' });
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(cellsOf(pdf)).toHaveLength(0);
  });

  it('heads the sheet with the depot, the day, and who closed it in the depot clock', async () => {
    const cells = cellsOf(await render());
    expect(cells.slice(0, 3)).toEqual([
      'Laporan Closing Depot',
      `Depot Satu ${DOT} 2026-12-27`,
      'Ditutup 21:05 oleh Kepala Depot',
    ]);
    expect(cellsOf(await render({}, false))).toContain('BELUM DITUTUP: angka masih bisa berubah');
  });

  it('prints all twelve sections with the figures of the report', async () => {
    const cells = cellsOf(await render());
    for (const title of ['1. Ringkasan', '2. Meter air', '3. Penjualan per jenis', '4. Tiap nota', '5. Per kasir', '6. Per kurir', '7. Uang masuk', '8. Uang keluar', '9. Setoran', '10. Galon kosong', '11. Stok', '12. Perlu dilihat']) {
      expect(cells).toContain(title);
    }
    const after = (label: string) => cells[cells.indexOf(label) + 1];
    // Cash 16.000 in, bensin 12.000 and ongkir 2.000 out.
    expect(after('Tunai yang harus disetor')).toBe('Rp2.000');
    expect(after('Tunai yang disetor')).toBe('Rp1.000');
    expect(after('Selisih setoran')).toBe('-Rp1.000');
    expect(cells).toContain(`Pagi (07:05, Petugas Pagi)`);
    expect(cells).toContain(`Malam (21:00, ${DASH})`);
    expect(after('Setara galon')).toBe('71,5');
    // sales by kind
    expect(cells).toContain(`Kasir ${DOT} ${GALON}`);
    expect(cells).toContain(`Antaran ${DOT} ${GALON}`);
    expect(cells).toContain(`Reseller ${DOT} 1 nota`);
    expect(cells).toContain('rata-rata Rp6.000');
    expect(cells).toContain(`Ongkir ${DOT} 1 nota, 2 galon`);
    expect(cells).toContain(`Total ${DOT} 9 galon`);
    // each nota, its kind and how it was paid; a void is marked, not dropped
    expect(cells).toContain('HM-a');
    expect(cells).toEqual(expect.arrayContaining(['Kasir', 'Antaran', 'Reseller', 'Void', 'Tunai', 'QRIS', 'Belum']));
    // money in and out, row by row
    expect(cells).toContain('nota hari lain');
    expect(cells).toContain(`Kurir Satu ${DOT} 1 nota, 2 galon`);
    expect(cells).toEqual(expect.arrayContaining(['Bensin', 'Ongkir kurir', 'Manajer Satu']));
    expect(cells).toContain('Catatan: Selisih karena kasbon');
    // stock: 500 caps, 9 gallons sold, 490 counted
    expect(cells).toEqual(expect.arrayContaining(['Tutup', '500', '491', '490', '-1']));
    expect(cells).toContain('- Selisih setoran -Rp1.000');
    expect(cells).toContain('- Stok Tutup selisih -1');
  });

  it('prints a figure it could not read as a dash and a section it could not read as such, never as zero', async () => {
    const cells = cellsOf(await render({ sales: null, money: null, claims: null }, false, null));
    expect(cells.filter((c) => c === 'Belum terbaca.').length).toBeGreaterThanOrEqual(6);
    const after = (label: string) => cells[cells.indexOf(label) + 1];
    expect(after('Galon terjual')).toBe(DASH);
    expect(after('Tunai yang harus disetor')).toBe(DASH);
    expect(cells).toContain('- Data belum terbaca: penjualan, pembayaran, bon');
    expect(cells).toContain('- Uang yang disetor belum diisi');
  });

  it('prints the rarer shapes of a day as they are', async () => {
    const LONG = 'Air Galon 19 Liter Isi Ulang Dengan Nama Produk Yang Sangat Panjang Sekali';
    const line = (quantity: number, unitPriceIdr: number, productName = GALON, isGallon = true) => ({
      productName,
      unitPriceIdr,
      quantity,
      lineTotalIdr: quantity * unitPriceIdr,
      isGallon,
    });
    const base = sources();
    const over: Partial<ClosingSources> = {
      sales: {
        notas: [
          // a discount too small to free a gallon, on a product with a long name
          nota('d', { items: [line(1, 8000, LONG)], subtotalIdr: 8000, discountIdr: 5000, totalIdr: 3000 }),
          // one paid gallon and one free, paid by a method with no label of its own
          nota('f', { items: [line(1, 8000), line(1, 0)], subtotalIdr: 8000, totalIdr: 8000 }),
          // lines that do not add up to the total
          nota('g', { items: [line(1, 8000)], subtotalIdr: 8000, totalIdr: 8500 }),
          // an agen who also took goods that are not gallons
          nota('r', { items: [line(10, 8000), line(4, 500, 'Tutup', false)], subtotalIdr: 82000, discountIdr: 20000, totalIdr: 62000 }),
          nota('x', { status: 'CANCELLED', countsAsSale: false }),
        ],
        meter: { ...base.sales!.meter, openedByName: null },
      },
      agenIds: ['cust-r'],
      money: [{ orderId: 'f', channel: 'counter', method: 'EWALLET', amountIdr: 8000, count: 1, paidAt: '2026-12-27T03:00:00.000Z' }],
    };
    const report = composeClosing('depot-1', '2026-12-27', sources(over), inputs);
    const cells = cellsOf(
      await closingPdf(
        { report, close: { closedAt: '2026-12-27T14:05:00.000Z', closedByName: null }, timeZone: 'Asia/Jakarta' },
        { compress: false },
      ),
    );
    expect(cells).toContain(`Ditutup 21:05 oleh ${DASH}`);
    expect(cells).toContain(`Pagi (07:05, ${DASH})`);
    expect(cells.some((c) => c.startsWith(`Kasir ${DOT} Air Galon 19 Liter`) && c.endsWith('\x85'))).toBe(true);
    expect(cells).toContain('Potongan lain');
    expect(cells).toContain('-Rp5.000');
    expect(cells).toContain('Selisih rincian nota');
    expect(cells).toContain(`Reseller ${DOT} 1 nota + 4 barang lain`);
    expect(cells).not.toContain('rata-rata Rp6.200');
    const rowOf = (all: string[], orderNumber: string) => all.slice(all.indexOf(orderNumber), all.indexOf(orderNumber) + 6);
    expect(rowOf(cells, 'HM-f')).toEqual(['HM-f', 'Pembeli', 'Kasir', '2 (1 gratis)', 'Rp8.000', 'EWALLET']);
    expect(rowOf(cells, 'HM-x').slice(0, 3)).toEqual(['HM-x', 'Pembeli', 'Batal']);

    // With no agen list and no payments read, a nota shows a dash for its kind and its method.
    const blind = cellsOf(await render({ ...over, agenIds: null, money: null }));
    expect(rowOf(blind, 'HM-f')).toEqual(['HM-f', 'Pembeli', DASH, '2 (1 gratis)', 'Rp8.000', DASH]);

    /*
     * A cell wider than its column is cut, never wrapped: pdfkit wraps onto a second line even with
     * `lineBreak: false`, and in a table that line lands on the row below. Six cells in, six cells
     * out, each on its own row.
     */
    const wide = cellsOf(
      await render({
        ...over,
        sales: {
          notas: [
            nota('w', {
              orderNumber: 'HM-20261227-000000123456789',
              recipientName: 'Nama Pembeli Yang Panjang Sekali Dari Ujung Ke Ujung',
              cashierName: 'Nama Kasir Yang Juga Sangat Panjang Sekali',
              items: [line(15, 8000), line(10, 0)],
              subtotalIdr: 120000,
              totalIdr: 120000,
            }),
          ],
          meter: base.sales!.meter,
        },
        agenIds: [],
        money: [],
      }),
    );
    const start = wide.findIndex((c) => c.startsWith('HM-2026'));
    const wideRow = wide.slice(start, start + 7);
    expect(wideRow[0].endsWith('\x85')).toBe(true);
    expect(wideRow[1]).toMatch(/^Nama Pembeli.*\x85$/);
    expect(wideRow.slice(2, 5)).toEqual(['Kasir', '25 (10 gratis)', 'Rp120.000']);
    expect(wideRow[5]).toBe('Belum');
    expect(wideRow[6]).toMatch(/^Nama Kasir.*\x85$/);

    // A long note wraps on purpose, and the next section still starts on its own line.
    const noted = composeClosing('depot-1', '2026-12-27', sources(), { ...inputs, note: 'Kasbon belum diajukan. '.repeat(20).trim() });
    const notedCells = cellsOf(await closingPdf({ report: noted, close: null, timeZone: 'Asia/Jakarta' }, { compress: false }));
    expect(notedCells.filter((c) => c.includes('Kasbon belum diajukan')).length).toBeGreaterThan(1);
    expect(notedCells).toContain('10. Galon kosong');

    // A sheet with nothing to look at says so.
    const calm = cellsOf(
      await closingPdf({ report: { ...report, attention: [], note: null }, close: null, timeZone: 'Asia/Jakarta' }, { compress: false }),
    );
    expect(calm[calm.indexOf('12. Perlu dilihat') + 1]).toBe('Tidak ada.');
  });

  // A bon typed on two lines must stay on its row: a second line would print over the row below.
  it('keeps a description typed on two lines on one row', async () => {
    const typedOnTwoLines = { id: 'c-2', category: 'OTHER', amountIdr: 5000, description: 'Plastik\n  kresek  besar', reviewedAt: '2026-12-27T05:10:00.000Z', courierId: 'kurir-1', reviewedBy: 'mgr-1' };
    const cells = cellsOf(await render({ claims: [typedOnTwoLines] }));
    expect(cells).toContain('Plastik kresek besar');
    expect(cells.some((c) => /[\r\n]/.test(c))).toBe(false);
  });

  it('shows the day of an opening count older than last night, and expects nothing against it', async () => {
    const cells = cellsOf(await render({ openingStock: { TUTUP: { qty: 500, date: '2026-12-24' } } }));
    const at = cells.indexOf('Tutup (awal 24/12)');
    expect(at).toBeGreaterThan(-1);
    // Awal, Masuk, Pakai, then no Seharusnya, the count, and no Selisih
    expect(cells.slice(at + 1, at + 7)).toEqual(['500', '0', '9', DASH, '490', DASH]);
    expect(cells).toContain('- Stok awal bukan hitungan kemarin (Tutup): selisih tidak dihitung, hitungan malam ini jadi patokan baru');
    expect(cells).not.toContain('- Stok Tutup selisih -1');
    // counted last night, the row carries no date
    expect(cellsOf(await render())).not.toEqual(expect.arrayContaining([expect.stringContaining('(awal')]));
  });

  it('says so on a quiet day instead of drawing empty tables', async () => {
    const quiet = sources({ money: [], claims: [], agenIds: [], gallons: { returned: 0, damaged: 0, issued: 0 } });
    quiet.sales = { notas: [], meter: { ...quiet.sales!.meter, reading: null, meterLiters: null, varianceGallons: null, varianceIdr: null, gallonsSold: 0, tank: { levelPct: null } } };
    const cells = cellsOf(
      await closingPdf(
        { report: composeClosing('depot-1', '2026-12-27', quiet, { depositedCashIdr: 0, stock: [], note: null }), close: null, timeZone: 'Asia/Jakarta' },
        { compress: false },
      ),
    );
    expect(cells).toEqual(
      expect.arrayContaining(['Meter tidak diisi hari ini.', 'Tidak ada nota pada hari ini.', 'Tidak ada penjualan konter.', 'Tidak ada antaran.', 'Tidak ada pengeluaran.']),
    );
  });

  it('repeats the nota table header on every page a long day runs onto', async () => {
    const many = Array.from({ length: 150 }, (_, i) => nota(`n${i}`));
    const pdf = await render({ sales: { notas: many, meter: sources().sales!.meter }, agenIds: [], money: [] });
    const cells = cellsOf(pdf);
    // 150 rows do not fit two pages: the header is drawn once per page the table touches.
    expect(pages(pdf)).toBeGreaterThan(2);
    expect(cells.filter((c) => c === 'No. nota').length).toBeGreaterThanOrEqual(3);
    expect(cells.filter((c) => c === 'HM-n0')).toHaveLength(1);
    expect(cells.filter((c) => c === 'HM-n149')).toHaveLength(1);
  });
});

describe('attentionText', () => {
  it.each<[AttentionItem, string]>([
    [{ code: 'SOURCE_UNREADABLE', detail: 'sales, agen, lainnya' }, 'Data belum terbaca: penjualan, daftar agen, lainnya'],
    [{ code: 'NOTAS_CANCELLED', count: 2 }, '2 nota batal'],
    [{ code: 'NOTAS_VOIDED', count: 1 }, '1 nota di-void kasir'],
    [{ code: 'NOTAS_NOT_FINISHED', count: 2, amountIdr: 26000 }, '2 nota belum selesai (masih diproses atau diantar), Rp26.000'],
    [{ code: 'REFUNDS', count: 1, amountIdr: 9000 }, '1 pembayaran dikembalikan, Rp9.000'],
    [{ code: 'PENDING_CLAIMS', count: 2, amountIdr: 24000 }, '2 bon belum disetujui, Rp24.000'],
    [{ code: 'PENDING_CLAIMS', count: 200, amountIdr: 1, detail: 'more' }, 'Lebih dari 200 bon belum disetujui, Rp1'],
    [{ code: 'PENDING_KASBON', count: 1, amountIdr: 100000 }, '1 kasbon belum disetujui, Rp100.000'],
    [{ code: 'PENDING_KASBON', count: 200, amountIdr: 1, detail: 'more' }, 'Lebih dari 200 kasbon belum disetujui, Rp1'],
    [{ code: 'FEE_WITHOUT_COURIER', count: 1, amountIdr: 3000 }, '1 nota berongkir tanpa nama kurir, Rp3.000 tidak dibayarkan'],
    [{ code: 'SALES_DO_NOT_ADD_UP', amountIdr: 500 }, 'Rincian nota tidak sama dengan totalnya, selisih Rp500'],
    [{ code: 'DEPOSIT_NOT_ENTERED' }, 'Uang yang disetor belum diisi'],
    [{ code: 'CASH_DIFFERENCE', amountIdr: -109000 }, 'Selisih setoran -Rp109.000'],
    [{ code: 'METER_NOT_READ' }, 'Meter air tidak diisi'],
    [{ code: 'METER_NOT_CLOSED' }, 'Meter malam belum diisi'],
    [{ code: 'METER_OVER_TOLERANCE', count: 6.5 }, 'Selisih meter 6,5 galon, melewati batas depot'],
    [{ code: 'METER_OVER_TOLERANCE' }, 'Selisih meter melewati batas depot'],
    [{ code: 'STOCK_DIFFERENCE', detail: 'GALON_KOSONG', count: -1 }, 'Stok Galon kosong selisih -1'],
    [{ code: 'STOCK_NOT_COUNTED', detail: 'TUTUP, SEGEL, TISU' }, 'Stok tidak dihitung: Tutup, Segel, Tisu'],
    [{ code: 'STOCK_OPENING_OLD', detail: 'GALON_KOSONG, TISU' }, 'Stok awal bukan hitungan kemarin (Galon kosong, Tisu): selisih tidak dihitung, hitungan malam ini jadi patokan baru'],
    [{ code: 'NO_NONCASH_PAYMENTS' }, 'Tidak ada pembayaran transfer atau QRIS tercatat hari ini'],
    // An item that lost its detail still makes a sentence, never "undefined".
    [{ code: 'SOURCE_UNREADABLE' }, 'Data belum terbaca: '],
    [{ code: 'STOCK_NOT_COUNTED' }, 'Stok tidak dihitung: '],
    [{ code: 'STOCK_OPENING_OLD' }, 'Stok awal bukan hitungan kemarin (): selisih tidak dihitung, hitungan malam ini jadi patokan baru'],
    [{ code: 'NOTAS_CANCELLED' }, '0 nota batal'],
    [{ code: 'REFUNDS' }, '0 pembayaran dikembalikan, Rp0'],
  ])('%j', (item, text) => {
    expect(attentionText(item)).toBe(text);
  });
});

describe('the PDF route', () => {
  it('renders the view the screen reads, with the caller, and sends it as a file named for the day', async () => {
    const view = { frozen: true, close: null, report: composeClosing('depot-1', '2026-12-27', sources(), inputs) };
    // The real `pdf` method over a stubbed `view`: what the route sends is what the service renders.
    const state = { view: jest.fn(async () => view), config: { businessTimeZone: 'Asia/Jakarta' } };
    const closing = {
      pdf: (...args: Parameters<ClosingService['pdf']>) => ClosingService.prototype.pdf.apply(state as never, args),
    };
    const user = { sub: 'kd-1', role: 'KEPALA_DEPOT', phone: null, depotId: 'depot-1' } as never;
    const res = { setHeader: jest.fn(), send: jest.fn() };
    await new DailyCloseController({} as never, closing as never).reportPdf('depot-1', { businessDate: '2026-12-27' }, user, res as never);

    expect(state.view).toHaveBeenCalledWith(user, 'depot-1', '2026-12-27');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="closing-2026-12-27.pdf"');
    const file = res.send.mock.calls[0][0] as Buffer;
    expect(file.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });
});
