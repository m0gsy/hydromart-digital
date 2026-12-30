/*
 * The words and number formats of the nightly closing report, shared by the screen and the
 * WhatsApp summary. They follow services/depot-service/src/application/services/closing-pdf.ts:
 * the screen, the PDF and the text must say the same thing in the same words.
 */
import type { ClosingAttentionItem, ClosingReport, ClosingView } from './types';
import { BUSINESS_TZ } from './wib';

export type Translate = (key: string, vars?: Record<string, string | number>) => string;

export const DASH = '—';

export const rupiah = (n: number): string =>
  `${n < 0 ? '-' : ''}Rp${Math.abs(Math.round(n)).toLocaleString('id-ID')}`;
export const money = (n: number | null): string => (n === null ? DASH : rupiah(n));
export const count = (n: number | null): string => (n === null ? DASH : n.toLocaleString('id-ID'));

/**
 * The rupiah somebody typed or pasted, read the way it is written here: "322.000",
 * "Rp 1.250.000", "431.000,00". Dots and commas between groups of three are thousands; a last
 * group of one or two digits is the cents and is dropped. Null when there is no figure in it.
 *
 * The closing form keeps what was typed and this reads it, instead of the field stripping as one types:
 * a field that strips needs a length limit, and the browser applies that limit to a pasted text
 * BEFORE any stripping, so "Rp1.250.000" would arrive cut to "Rp1.250.0" and read as 12.500.
 */
export function rupiahTyped(raw: string): number | null {
  const whole = raw
    .replace(/[^\d.,]/g, '')
    // "431.000,-" and a figure copied with the full stop that ended its sentence
    .replace(/[.,]+$/, '')
    .replace(/[.,]\d{1,2}$/, '');
  const figure = whole.replace(/\D/g, '');
  return figure === '' ? null : Number(figure);
}

const clockFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: BUSINESS_TZ,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
/** HH:MM in the business zone. */
export const clock = (iso: string | null): string => (iso === null ? DASH : clockFmt.format(new Date(iso)));

const listed = (detail: string | undefined, group: 'source' | 'stockItem', t: Translate): string =>
  (detail ?? '')
    .split(', ')
    .map((s) => t(`closing.${group}.${s}`))
    .join(', ');

/** One line of "Perlu dilihat", worded as the PDF's `attentionText()` words it. */
export function attentionText(item: ClosingAttentionItem, t: Translate): string {
  const vars = { n: item.count ?? 0, amount: rupiah(item.amountIdr ?? 0) };
  const say = (code: string, more: Record<string, string> = {}) =>
    t(`closing.attention.${code}`, { ...vars, ...more });
  switch (item.code) {
    case 'SOURCE_UNREADABLE':
      return say(item.code, { list: listed(item.detail, 'source', t) });
    case 'PENDING_CLAIMS':
    case 'PENDING_KASBON':
      // `detail` set: the list was cut, more are waiting than counted.
      return `${item.detail ? `${t('closing.moreThan')} ` : ''}${say(item.code)}`;
    case 'METER_OVER_TOLERANCE':
      return item.count === undefined
        ? say('METER_OVER_TOLERANCE_BARE')
        : say(item.code, { n: count(item.count) });
    case 'STOCK_DIFFERENCE':
      return say(item.code, { item: listed(item.detail, 'stockItem', t), n: count(item.count ?? 0) });
    case 'STOCK_NOT_COUNTED':
    case 'STOCK_OPENING_OLD':
      return say(item.code, { list: listed(item.detail, 'stockItem', t) });
    default:
      return say(item.code);
  }
}

/**
 * The plain-text summary a depot sends to WhatsApp, in the order of the report they typed by
 * hand. No buyer names and no nota list: it goes to a group. A block with nothing to say is
 * left out; a figure that could not be read says so.
 */
export function closingText(
  report: ClosingReport,
  close: ClosingView['close'],
  t: Translate,
  /** False for a closed day with no stored sheet: its figures are today's reading of that day. */
  stored = true,
): string {
  const x = (key: string, vars?: Record<string, string | number>) => t(`closing.text.${key}`, vars);
  const unread = t('closing.unread');
  const rp = (n: number | null) => (n === null ? unread : rupiah(n));
  const num = (n: number | null) => (n === null ? unread : count(n));
  const [y, m, d] = report.date.split('-');

  const head = [
    `*${x('title', { depot: report.depotName.replace(/^depot\s+/i, '') })}*`,
    `${d}/${m}/${y} (${
      close
        ? `${x('closed', { time: clock(close.closedAt), name: close.closedByName ?? DASH })}${stored ? '' : `; ${x('recomputed')}`}`
        : x('open')
    })`,
  ];

  const sales = [
    x('sold', {
      n: report.summary.gallonsSold === null ? unread : x('gallons', { n: count(report.summary.gallonsSold) }),
    }),
    x('revenue', { amount: rp(report.summary.revenueIdr) }),
  ];
  const s = report.sales;
  if (!s) sales.push(`- ${x('salesUnread')}`);
  else {
    // A gallon line needs no product name; anything else would not say what was sold. So gallons
    // of one kind at one price are one line, as the depots write them ("23 x Rp8.000"): two gallon
    // products at the same price would otherwise read as the same line twice.
    const lines: { kind: string; what: string; unit: number; quantity: number; amount: number; gallon: boolean }[] = [];
    for (const l of s.lines) {
      const same = l.isGallon
        ? lines.find((row) => row.gallon && row.kind === l.kind && row.unit === l.unitPriceIdr)
        : undefined;
      if (same) {
        same.quantity += l.quantity;
        same.amount += l.amountIdr;
      } else {
        lines.push({
          kind: l.kind,
          what: l.isGallon ? '' : ` ${l.productName}`,
          unit: l.unitPriceIdr,
          quantity: l.quantity,
          amount: l.amountIdr,
          gallon: l.isGallon,
        });
      }
    }
    for (const l of lines) {
      sales.push(
        `- ${t(`closing.kind.${l.kind}`)}${l.what}: ${count(l.quantity)} x ${rupiah(l.unit)} = ${rupiah(l.amount)}`,
      );
    }
    const other = (n: number) => (n > 0 ? ` + ${x('otherGoods', { n })}` : '');
    if (s.reseller) {
      sales.push(
        `- ${t('closing.kind.RESELLER')}: ${x('gallons', { n: count(s.reseller.gallons) })}${other(s.reseller.otherUnits)} = ${rupiah(s.reseller.amountIdr)}`,
      );
    }
    if (s.free.units > 0) {
      sales.push(`- ${x('free')}: ${x('gallons', { n: count(s.free.gallons) })}${other(s.free.units - s.free.gallons)}`);
    }
    if (s.otherDiscountIdr !== 0) sales.push(`- ${t('closing.otherDiscount')}: ${rupiah(-s.otherDiscountIdr)}`);
    if (s.ongkir.amountIdr > 0) {
      sales.push(`- ${x('ongkir', { amount: rupiah(s.ongkir.amountIdr), n: s.ongkir.notas })}`);
    }
    if (s.adjustmentIdr !== 0) sales.push(`- ${t('closing.adjustment')}: ${rupiah(s.adjustmentIdr)}`);
  }

  const i = report.moneyIn;
  const moneyIn = i
    ? [
        t('closing.section.moneyIn'),
        `- ${t('closing.method.CASH')}: ${rupiah(i.cashIdr)}`,
        `- ${t('closing.method.QRIS')}: ${rupiah(i.qrisIdr)}`,
        `- ${t('closing.method.TRANSFER')}: ${rupiah(i.transferIdr)}`,
        ...(i.otherIdr > 0 ? [`- ${t('closing.other')}: ${rupiah(i.otherIdr)}`] : []),
      ]
    : [`${t('closing.section.moneyIn')}: ${unread}`];

  const o = report.moneyOut;
  const moneyOut = [
    `${t('closing.section.moneyOut')}: ${rp(o ? o.totalIdr : null)}`,
    ...(o?.items ?? []).map((it) => {
      const kind = t(`closing.outKind.${it.kind}`);
      const label = it.label.trim();
      // A kasbon is somebody's own advance: a group is told the amount, not whose it is (the
      // screen and the PDF, which only the depot's managers open, name them). A label that only
      // repeats the kind adds nothing.
      const said = it.kind === 'KASBON' || label === '' || label.toLowerCase() === kind.toLowerCase();
      return `- ${kind}: ${rupiah(it.amountIdr)}${said ? '' : ` (${label})`}`;
    }),
  ];

  const { expectedIdr, depositedIdr, differenceIdr } = report.deposit;
  // Not typed yet is not "could not be read".
  const notEntered = report.attention.some((a) => a.code === 'DEPOSIT_NOT_ENTERED');
  const deposit = [
    x('expected', { amount: rp(expectedIdr) }),
    x('deposited', { amount: notEntered ? x('notEntered') : rp(depositedIdr) }),
    ...(notEntered
      ? []
      : [x('difference', { amount: differenceIdr === 0 ? x('even') : rp(differenceIdr) })]),
  ];

  const tail: string[] = [];
  const meter = report.meter;
  if (!meter) {
    // Null with nothing read from the sales service = unreadable; otherwise nobody typed it.
    tail.push(
      x('meterLine', { value: report.sales === null && report.notas === null ? unread : x('meterNone') }),
    );
  } else if (meter.closingM3 === null) {
    tail.push(x('meterLine', { value: `${count(meter.openingM3)} -> ${x('notEntered')}` }));
  } else {
    tail.push(
      x('meterLine', {
        value: x('meterValue', {
          from: count(meter.openingM3),
          to: count(meter.closingM3),
          m3: num(meter.meterLiters === null ? null : meter.meterLiters / 1000),
          gallons: num(meter.meterGallons),
          diff: num(meter.varianceGallons),
        }),
      }),
    );
  }
  if (report.stock.some((row) => row.countedQty !== null)) {
    const list = report.stock
      .map((row) => `${t(`closing.stockItem.${row.item}`)} ${row.countedQty === null ? x('notCounted') : count(row.countedQty)}`)
      .join(', ');
    tail.push(x('stockLine', { list }));
  }

  const attention = report.attention.length
    ? [`${t('closing.section.attention')}:`, ...report.attention.map((a) => `- ${attentionText(a, t)}`)]
    : [];
  const note = report.note ? [x('note', { note: report.note })] : [];

  return [head, sales, moneyIn, moneyOut, deposit, tail, attention, note]
    .filter((block) => block.length > 0)
    .map((block) => block.join('\n'))
    .join('\n\n');
}
