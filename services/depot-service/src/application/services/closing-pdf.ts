import { AttentionItem, ClosingReport, StockItem } from '../../domain/closing';

/**
 * The closing report as a PDF: the sheet an owner prints or forwards (owner decision 2026-12-30).
 *
 * It renders the SAME `ClosingReport` the screen draws, frozen or live, and computes nothing: a
 * figure the report could not read stays "—" on paper, never a zero that reads as a measurement.
 *
 * pdfkit is a plain dependency, typed by hand below as the renderers in order-service and
 * hr-service do: only a handful of calls are used.
 */
interface PdfDoc {
  page: { height: number; width: number };
  font(name: string): PdfDoc;
  fontSize(n: number): PdfDoc;
  text(s: string, x?: number, y?: number, opts?: Record<string, unknown>): PdfDoc;
  widthOfString(s: string): number;
  heightOfString(s: string, opts?: Record<string, unknown>): number;
  moveTo(x: number, y: number): PdfDoc;
  lineTo(x: number, y: number): PdfDoc;
  strokeColor(c: string): PdfDoc;
  stroke(): PdfDoc;
  addPage(): PdfDoc;
  on(event: string, cb: (chunk?: Buffer) => void): PdfDoc;
  end(): void;
}
type PdfModule = new (opts?: Record<string, unknown>) => PdfDoc;

export interface ClosingPdfInput {
  report: ClosingReport;
  /** Who closed the day and when; null while the day is open. */
  close: { closedAt: string; closedByName: string | null } | null;
  /** IANA zone the times are printed in. */
  timeZone: string;
}

const MARGIN = 40;
const LINE = 13;
const DASH = '—';

const KIND_LABEL = { KASIR: 'Kasir', ANTARAN: 'Antaran', AMBIL: 'Ambil sendiri', RESELLER: 'Reseller' } as const;
const STOCK_LABEL: Record<StockItem, string> = {
  GALON_KOSONG: 'Galon kosong',
  TUTUP: 'Tutup',
  SEGEL: 'Segel',
  TISU: 'Tisu',
};
const METHOD_LABEL: Record<string, string> = { CASH: 'Tunai', QRIS: 'QRIS', TRANSFER: 'Transfer' };
const OUT_LABEL = { FUEL: 'Bensin', KASBON: 'Kasbon', OTHER: 'Bon lain', ONGKIR: 'Ongkir kurir' } as const;
const SOURCE_LABEL: Record<string, string> = {
  sales: 'penjualan',
  payments: 'pembayaran',
  claims: 'bon',
  kasbon: 'kasbon',
  agen: 'daftar agen',
  refunds: 'pengembalian dana',
  pendingClaims: 'bon yang menunggu',
  pendingKasbon: 'kasbon yang menunggu',
  courierDeposits: 'setoran kurir',
};

const rupiah = (n: number): string =>
  `${n < 0 ? '-' : ''}Rp${Math.abs(Math.round(n)).toLocaleString('id-ID')}`;
const money = (n: number | null): string => (n === null ? DASH : rupiah(n));
const count = (n: number | null): string => (n === null ? DASH : n.toLocaleString('id-ID'));
const methodOf = (m: string): string => METHOD_LABEL[m] ?? m;

/** One line of "Perlu dilihat", in the words the depot reads. */
export function attentionText(item: AttentionItem): string {
  const n = item.count ?? 0;
  const amount = rupiah(item.amountIdr ?? 0);
  switch (item.code) {
    case 'SOURCE_UNREADABLE':
      return `Data belum terbaca: ${(item.detail ?? '')
        .split(', ')
        .map((s) => SOURCE_LABEL[s] ?? s)
        .join(', ')}`;
    case 'NOTAS_CANCELLED':
      return `${n} nota batal`;
    case 'NOTAS_VOIDED':
      return `${n} nota di-void kasir`;
    case 'NOTAS_NOT_FINISHED':
      return `${n} nota belum selesai (masih diproses atau diantar), ${amount}`;
    case 'REFUNDS':
      return `${n} pembayaran dikembalikan, ${amount}`;
    case 'PENDING_CLAIMS':
      return `${item.detail ? 'Lebih dari ' : ''}${n} bon belum disetujui, ${amount}`;
    case 'PENDING_KASBON':
      return `${item.detail ? 'Lebih dari ' : ''}${n} kasbon belum disetujui, ${amount}`;
    case 'FEE_WITHOUT_COURIER':
      return `${n} nota berongkir tanpa nama kurir, ${amount} tidak dibayarkan`;
    case 'SALES_DO_NOT_ADD_UP':
      return `Rincian nota tidak sama dengan totalnya, selisih ${amount}`;
    case 'DEPOSIT_NOT_ENTERED':
      return 'Uang yang disetor belum diisi';
    case 'CASH_DIFFERENCE':
      return `Selisih setoran ${amount}`;
    case 'METER_NOT_READ':
      return 'Meter air tidak diisi';
    case 'METER_NOT_CLOSED':
      return 'Meter malam belum diisi';
    case 'METER_OVER_TOLERANCE':
      return item.count === undefined
        ? 'Selisih meter melewati batas depot'
        : `Selisih meter ${count(item.count)} galon, melewati batas depot`;
    case 'STOCK_DIFFERENCE':
      return `Stok ${STOCK_LABEL[item.detail as StockItem]} selisih ${count(n)}`;
    case 'STOCK_NOT_COUNTED':
      return `Stok tidak dihitung: ${(item.detail ?? '')
        .split(', ')
        .map((s) => STOCK_LABEL[s as StockItem])
        .join(', ')}`;
    case 'STOCK_OPENING_OLD':
      return `Stok awal bukan hitungan kemarin (${(item.detail ?? '')
        .split(', ')
        .map((s) => STOCK_LABEL[s as StockItem])
        .join(', ')}): selisih tidak dihitung, hitungan malam ini jadi patokan baru`;
    case 'NO_NONCASH_PAYMENTS':
      return 'Tidak ada pembayaran transfer atau QRIS tercatat hari ini';
  }
}

interface Col {
  x: number;
  w: number;
  right?: boolean;
}

/** Render the report. Resolves to the finished PDF bytes. */
export function closingPdf(input: ClosingPdfInput, opts: { compress?: boolean } = {}): Promise<Buffer> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const PDFDocument = require('pdfkit') as PdfModule;
  const doc = new PDFDocument({ size: 'A4', margin: MARGIN, compress: opts.compress ?? true });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve) => {
    doc.on('data', (c) => c && chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
  });

  const { report } = input;
  const left = MARGIN;
  const width = doc.page.width - MARGIN * 2;
  const bottom = doc.page.height - MARGIN;
  let y = MARGIN;

  const clock = (iso: string | null): string =>
    iso === null
      ? DASH
      : new Date(iso).toLocaleTimeString('en-GB', {
          timeZone: input.timeZone,
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        });

  /** Start a new page when `h` more points would run past the bottom margin. */
  const room = (h: number, repeat?: () => void): void => {
    if (y + h <= bottom) return;
    doc.addPage();
    y = MARGIN;
    repeat?.();
  };
  /**
   * A cell cut to its column, measured in the font it is drawn in. pdfkit wraps a text wider than
   * its `width` onto a second line even with `lineBreak: false`, and in a table that second line
   * lands on top of the next row.
   */
  const fit = (raw: string, w: number): string => {
    // One line per row: a description typed on two lines would print its second on the row below.
    const s = raw.replace(/\s+/g, ' ').trim();
    if (doc.widthOfString(s) <= w) return s;
    let cut = s;
    while (cut.length > 1 && doc.widthOfString(`${cut}…`) > w) cut = cut.slice(0, -1);
    return `${cut}…`;
  };
  const rowOf = (cols: Col[], values: string[], bold = false): void => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5);
    cols.forEach((c, i) =>
      doc.text(fit(values[i], c.w), c.x, y, { width: c.w, align: c.right ? 'right' : 'left', lineBreak: false }),
    );
    y += LINE;
  };
  const rule = (): void => {
    doc.strokeColor('#999999').moveTo(left, y).lineTo(left + width, y).stroke();
    y += 4;
  };
  const heading = (title: string): void => {
    room(LINE * 3);
    y += 8;
    doc.font('Helvetica-Bold').fontSize(10.5).text(title, left, y, { lineBreak: false });
    y += LINE + 2;
  };
  /** A table whose header row is repeated when it runs onto another page. */
  const table = (cols: Col[], header: string[], body: string[][]): void => {
    const head = (): void => {
      rowOf(cols, header, true);
      rule();
    };
    room(LINE * 3);
    head();
    for (const values of body) {
      room(LINE, head);
      rowOf(cols, values);
    }
  };
  const line = (text: string): void => {
    room(LINE);
    rowOf([{ x: left, w: width }], [text]);
  };
  const pairs = (rows: [string, string][]): void => {
    const cols: Col[] = [
      { x: left, w: 230 },
      { x: left + 240, w: 130, right: true },
    ];
    for (const row of rows) {
      room(LINE);
      rowOf(cols, row);
    }
  };
  /** Left-aligned first column, the rest right-aligned, spread over the page width. */
  const columns = (widths: number[]): Col[] => {
    let x = left;
    return widths.map((w, i) => {
      const col = { x, w: w - 6, right: i > 0 };
      x += w;
      return col;
    });
  };

  doc.font('Helvetica-Bold').fontSize(15).text('Laporan Closing Depot', left, y, { width, align: 'center' });
  y += 21;
  doc.font('Helvetica').fontSize(10).text(`${report.depotName} · ${report.date}`, left, y, {
    width,
    align: 'center',
    lineBreak: false,
  });
  y += 15;
  const status = input.close
    ? `Ditutup ${clock(input.close.closedAt)} oleh ${input.close.closedByName ?? DASH}`
    : 'BELUM DITUTUP: angka masih bisa berubah';
  doc.fontSize(9).text(status, left, y, { width, align: 'center', lineBreak: false });
  y += 16;
  rule();

  heading('1. Ringkasan');
  pairs([
    ['Galon terjual', count(report.summary.gallonsSold)],
    ['Omzet', money(report.summary.revenueIdr)],
    ['Tunai yang harus disetor', money(report.summary.cashToDepositIdr)],
    ['Tunai yang disetor', money(report.summary.depositedCashIdr)],
    ['Selisih setoran', money(report.summary.cashDifferenceIdr)],
    ['Selisih meter (galon)', count(report.summary.meterVarianceGallons)],
  ]);

  heading('2. Meter air');
  if (!report.meter) {
    line(report.sales === null && report.notas === null ? 'Belum terbaca.' : 'Meter tidak diisi hari ini.');
  } else {
    const m = report.meter;
    pairs([
      [`Pagi (${clock(m.openedAt)}, ${m.openedByName ?? DASH})`, count(m.openingM3)],
      [`Malam (${clock(m.closedAt)}, ${m.closedByName ?? DASH})`, count(m.closingM3)],
      ['Air lewat meter (liter)', count(m.meterLiters)],
      ['Setara galon', count(m.meterGallons)],
      ['Galon terjual', count(m.gallonsSold)],
      ['Selisih (galon)', count(m.varianceGallons)],
      ['Nilai selisih', money(m.varianceIdr)],
      ['Isi tangki air baku (%)', count(m.tankPct)],
    ]);
  }

  heading('3. Penjualan per jenis');
  if (!report.sales) {
    line('Belum terbaca.');
  } else {
    const s = report.sales;
    const body = s.lines.map((l) => [
      `${KIND_LABEL[l.kind]} · ${l.productName}`,
      count(l.quantity),
      rupiah(l.unitPriceIdr),
      rupiah(l.amountIdr),
    ]);
    if (s.reseller) {
      const others = s.reseller.otherUnits > 0 ? ` + ${s.reseller.otherUnits} barang lain` : '';
      body.push([
        `Reseller · ${s.reseller.notas} nota${others}`,
        count(s.reseller.gallons),
        s.reseller.avgGallonPriceIdr === null ? DASH : `rata-rata ${rupiah(s.reseller.avgGallonPriceIdr)}`,
        rupiah(s.reseller.amountIdr),
      ]);
    }
    body.push(['Gratis / voucher', count(s.free.units), rupiah(0), rupiah(0)]);
    if (s.otherDiscountIdr !== 0) body.push(['Potongan lain', '', '', rupiah(-s.otherDiscountIdr)]);
    body.push([`Ongkir · ${s.ongkir.notas} nota, ${s.ongkir.gallons} galon`, '', '', rupiah(s.ongkir.amountIdr)]);
    if (s.adjustmentIdr !== 0) body.push(['Selisih rincian nota', '', '', rupiah(s.adjustmentIdr)]);
    body.push([`Total · ${s.gallons} galon`, '', '', rupiah(s.revenueIdr)]);
    table(columns([270, 55, 95, 95]), ['Jenis', 'Jumlah', 'Harga', 'Rupiah'], body);
  }

  heading('4. Tiap nota');
  if (!report.notas) {
    line('Belum terbaca.');
  } else if (report.notas.length === 0) {
    line('Tidak ada nota pada hari ini.');
  } else {
    table(
      [
        { x: left, w: 30 },
        { x: left + 34, w: 82 },
        { x: left + 120, w: 78 },
        { x: left + 202, w: 56 },
        { x: left + 262, w: 68, right: true },
        { x: left + 334, w: 60, right: true },
        { x: left + 400, w: 48 },
        { x: left + 452, w: 63 },
      ],
      ['Jam', 'No. nota', 'Pembeli', 'Jenis', 'Gln', 'Total', 'Bayar', 'Kasir/Kurir'],
      report.notas.map((n) => [
        clock(n.at),
        n.orderNumber,
        n.buyer,
        n.countsAsSale
          ? n.kind
            ? KIND_LABEL[n.kind]
            : DASH
          : n.status === 'VOIDED'
            ? 'Void'
            : 'Batal',
        n.freeGallons > 0 ? `${n.gallons} (${n.freeGallons} gratis)` : String(n.gallons),
        rupiah(n.totalIdr),
        n.methods === null ? DASH : n.methods.length === 0 ? 'Belum' : n.methods.map(methodOf).join('+'),
        n.courierName ?? n.cashierName ?? DASH,
      ]),
    );
  }

  heading('5. Per kasir');
  if (!report.cashiers) line('Belum terbaca.');
  else if (report.cashiers.length === 0) line('Tidak ada penjualan konter.');
  else {
    table(
      columns([175, 50, 55, 85, 75, 75]),
      ['Kasir', 'Nota', 'Galon', 'Omzet', 'Tunai', 'Non-tunai'],
      report.cashiers.map((c) => [
        c.name,
        String(c.notas),
        String(c.gallons),
        rupiah(c.revenueIdr),
        money(c.cashIdr),
        money(c.nonCashIdr),
      ]),
    );
  }

  heading('6. Per kurir');
  if (!report.couriers) line('Belum terbaca.');
  else if (report.couriers.length === 0) line('Tidak ada antaran.');
  else {
    table(
      columns([125, 42, 42, 45, 62, 66, 66, 67]),
      ['Kurir', 'Antar', 'Gagal', 'Galon', 'Ongkir', 'COD dipegang', 'Disetor', 'Kurang'],
      report.couriers.map((c) => [
        c.name,
        String(c.delivered),
        String(c.failed),
        String(c.gallons),
        rupiah(c.ongkirIdr),
        money(c.cashCollectedIdr),
        money(c.depositedIdr),
        money(c.shortfallIdr),
      ]),
    );
  }

  heading('7. Uang masuk');
  if (!report.moneyIn) {
    line('Belum terbaca.');
  } else {
    const m = report.moneyIn;
    pairs([
      ['Tunai konter', rupiah(m.cashCounterIdr)],
      ['Tunai dari kurir', rupiah(m.cashDeliveryIdr)],
      ['QRIS', rupiah(m.qrisIdr)],
      ['Transfer', rupiah(m.transferIdr)],
      ['Lainnya', rupiah(m.otherIdr)],
      ['Total tunai', rupiah(m.cashIdr)],
      ['Total non-tunai', rupiah(m.nonCashIdr)],
    ]);
    if (m.nonCashRows.length > 0) {
      y += 4;
      table(
        columns([70, 170, 120, 155]),
        ['Jam', 'No. nota', 'Cara bayar', 'Rupiah'],
        m.nonCashRows.map((r) => [
          clock(r.paidAt),
          r.orderNumber ?? 'nota hari lain',
          methodOf(r.method),
          rupiah(r.amountIdr),
        ]),
      );
    }
  }

  heading('8. Uang keluar');
  if (!report.moneyOut) {
    line('Belum terbaca.');
  } else {
    const o = report.moneyOut;
    if (o.items.length === 0) line('Tidak ada pengeluaran.');
    else {
      table(
        [
          { x: left, w: 32 },
          { x: left + 36, w: 62 },
          { x: left + 102, w: 150 },
          { x: left + 256, w: 86 },
          { x: left + 346, w: 86 },
          { x: left + 436, w: 79, right: true },
        ],
        ['Jam', 'Jenis', 'Untuk apa', 'Diminta', 'Disetujui', 'Rupiah'],
        o.items.map((i) => [
          clock(i.at),
          OUT_LABEL[i.kind],
          i.kind === 'ONGKIR'
            ? `${i.label} · ${i.notas} nota, ${i.gallons} galon`
            : i.label,
          i.requestedBy ?? DASH,
          i.approvedBy ?? DASH,
          rupiah(i.amountIdr),
        ]),
      );
    }
    y += 4;
    pairs([
      ['Bensin', rupiah(o.fuelIdr)],
      ['Kasbon', rupiah(o.kasbonIdr)],
      ['Bon lain', rupiah(o.otherIdr)],
      ['Ongkir kurir', rupiah(o.ongkirIdr)],
      ['Total keluar', rupiah(o.totalIdr)],
    ]);
  }

  heading('9. Setoran');
  pairs([
    ['Tunai masuk', money(report.deposit.cashInIdr)],
    ['Keluar', money(report.deposit.outIdr)],
    ['Tunai yang harus disetor', money(report.deposit.expectedIdr)],
    ['Tunai yang disetor', money(report.deposit.depositedIdr)],
    ['Selisih', money(report.deposit.differenceIdr)],
  ]);
  if (report.note) {
    // The one text that wraps on purpose: measured in its own font, so the next section starts
    // below it however long the note is.
    const note = `Catatan: ${report.note}`;
    doc.font('Helvetica').fontSize(8.5);
    const height = doc.heightOfString(note, { width });
    room(height + 2);
    doc.text(note, left, y, { width });
    y += height + 2;
  }

  heading('10. Galon kosong');
  pairs([
    ['Kembali', count(report.gallons.returned)],
    ['Rusak', count(report.gallons.damaged)],
    ['Keluar', count(report.gallons.issued)],
  ]);

  heading('11. Stok');
  // An opening count older than yesterday is shown with its day: nothing is expected against it.
  const oldOpening = new Set(
    report.attention.find((a) => a.code === 'STOCK_OPENING_OLD')?.detail?.split(', ') ?? [],
  );
  table(
    columns([145, 60, 60, 60, 75, 60, 55]),
    ['Barang', 'Awal', 'Masuk', 'Pakai', 'Seharusnya', 'Dihitung', 'Selisih'],
    report.stock.map((s) => [
      oldOpening.has(s.item) && s.openingDate
        ? `${STOCK_LABEL[s.item]} (awal ${s.openingDate.slice(8, 10)}/${s.openingDate.slice(5, 7)})`
        : STOCK_LABEL[s.item],
      count(s.openingQty),
      count(s.receivedQty),
      count(s.usedQty),
      count(s.expectedQty),
      count(s.countedQty),
      count(s.differenceQty),
    ]),
  );

  heading('12. Perlu dilihat');
  if (report.attention.length === 0) line('Tidak ada.');
  for (const item of report.attention) line(`- ${attentionText(item)}`);

  doc.end();
  return done;
}
