'use client';

import type { ReactNode } from 'react';

import { Card } from '@/components/ui';
import {
  DASH,
  attentionText,
  clock,
  count,
  money,
  rupiah,
  type Translate,
} from '@/lib/closing-text';
import { useT } from '@/lib/locale-context';
import type { ClosingNotaRow, ClosingReport, ClosingStockRow } from '@/lib/types';

/*
 * The twelve sections of the nightly closing report, in the PDF's order with the PDF's labels.
 * It draws the report and computes nothing: a figure that could not be read is a dash.
 */

function Section({ n, id, children }: { n: number; id: string; children: ReactNode }) {
  const { t } = useT();
  return (
    <Card className="flex flex-col gap-3 p-4">
      <section aria-labelledby={`closing-${id}`} className="flex flex-col gap-3">
        <h2 id={`closing-${id}`} className="text-sm font-extrabold">
          {n}. {t(`closing.section.${id}`)}
        </h2>
        {children}
      </section>
    </Card>
  );
}

const Line = ({ children }: { children: ReactNode }) => <p className="text-sm text-muted">{children}</p>;

/** Label and figure, one per row. */
function Pairs({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="m-0 flex flex-col gap-1 text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="flex justify-between gap-3">
          <dt className="min-w-0 text-muted">{label}</dt>
          <dd className="m-0 shrink-0 font-semibold tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

interface Row {
  key: string;
  cells: ReactNode[];
  /** A cancelled or voided nota: struck, and labelled in its own cell. */
  struck?: boolean;
  /** A line under the row, such as why it was voided. */
  extra?: string;
  /**
   * How the row reads on a phone when a labelled card is too much: what it is and its amount on
   * one line, the rest as one quiet line under it. A day has dozens of notas, and a card of eight
   * labelled cells for each made the page seventeen screens long.
   */
  compact?: { title: string; amount: string; rest: string[] };
}

/**
 * A table on a wide screen, one card per row on a phone: none of these fits 360px, and a page
 * that scrolls sideways hides the money column.
 */
function Rows({ head, rows }: { head: string[]; rows: Row[] }) {
  return (
    <>
      <div className="hidden overflow-x-auto sm:block">
        <table className="w-full text-left text-[12.5px]">
          <thead>
            <tr className="text-[11px] uppercase tracking-wide text-muted">
              {head.map((h) => (
                <th key={h} scope="col" className="px-1.5 py-1 font-semibold">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key} className="border-t border-app align-top">
                {row.cells.map((cell, i) => (
                  <td
                    key={head[i]}
                    className={`px-1.5 py-1.5 tabular-nums ${row.struck ? 'line-through' : ''}`}
                  >
                    {cell}
                    {i === 1 && row.extra && <span className="block text-muted">{row.extra}</span>}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="m-0 flex list-none flex-col divide-y divide-[color:var(--border)] p-0 sm:hidden">
        {rows.map((row) => (
          <li key={row.key} className="py-2 text-[12.5px]">
            {row.compact ? (
              <>
                <div className="flex items-baseline justify-between gap-3">
                  <span className={`min-w-0 break-words font-semibold tabular-nums ${row.struck ? 'line-through' : ''}`}>
                    {row.compact.title}
                  </span>
                  <span className={`shrink-0 font-semibold tabular-nums ${row.struck ? 'line-through' : ''}`}>
                    {row.compact.amount}
                  </span>
                </div>
                {/* Not struck: "Void" or "Batal" is among these words and has to stay readable. */}
                {/* Each part wraps as one piece and carries its own separator behind it, so a
                    line never starts with a dot and "3 galon" is never split across two lines. A
                    part longer than the line (a very long name) still breaks inside itself. */}
                <p className="m-0 break-words text-muted">
                  {row.compact.rest.map((part, i, all) => (
                    <span key={i}>
                      <span className="inline-block max-w-full">
                        {part}
                        {i < all.length - 1 ? ' ·' : ''}
                      </span>{' '}
                    </span>
                  ))}
                </p>
              </>
            ) : (
            <dl className="m-0 grid grid-cols-2 gap-x-3 gap-y-1">
              {row.cells.map((cell, i) =>
                // A cell with nothing in it (a discount has no quantity or price) gets no label on
                // a phone: a heading over an empty space reads as something missing.
                cell === '' ? null : (
                  // The last cell of a row is its amount: when cells before it were left out it
                  // keeps the right column, so the amounts of a list line up. A row that shows
                  // every cell is left as it falls.
                  <div
                    key={head[i]}
                    className={`min-w-0 ${i === row.cells.length - 1 && row.cells.includes('') ? 'col-start-2' : ''}`}
                  >
                    <dt className="text-[11px] uppercase text-muted">{head[i]}</dt>
                    {/* The strike is on the value alone: a struck label reads as a broken screen. */}
                    <dd className={`m-0 break-words tabular-nums ${row.struck ? 'line-through' : ''}`}>{cell}</dd>
                  </div>
                ),
              )}
            </dl>
            )}
            {row.extra && <p className="text-muted">{row.extra}</p>}
          </li>
        ))}
      </ul>
    </>
  );
}

function Meter({ report, t }: { report: ClosingReport; t: Translate }) {
  const m = report.meter;
  if (!m) {
    const unread = report.sales === null && report.notas === null;
    return <Line>{unread ? t('closing.unreadSection') : t('closing.meter.none')}</Line>;
  }
  return (
    <Pairs
      rows={[
        [t('closing.meter.morning', { time: clock(m.openedAt), name: m.openedByName ?? DASH }), count(m.openingM3)],
        [t('closing.meter.evening', { time: clock(m.closedAt), name: m.closedByName ?? DASH }), count(m.closingM3)],
        [t('closing.meter.liters'), count(m.meterLiters)],
        [t('closing.meter.gallons'), count(m.meterGallons)],
        [t('closing.meter.sold'), count(m.gallonsSold)],
        [t('closing.meter.variance'), count(m.varianceGallons)],
        [t('closing.meter.value'), money(m.varianceIdr)],
        [t('closing.meter.tank'), count(m.tankPct)],
      ]}
    />
  );
}

function Sales({ sales: s, t }: { sales: ClosingReport['sales']; t: Translate }) {
  if (!s) return <Line>{t('closing.unreadSection')}</Line>;
  const rows: Row[] = s.lines.map((l) => ({
    key: `${l.kind}-${l.productName}-${l.unitPriceIdr}-${l.isGallon}`,
    cells: [
      `${t(`closing.kind.${l.kind}`)} · ${l.productName}`,
      count(l.quantity),
      rupiah(l.unitPriceIdr),
      rupiah(l.amountIdr),
    ],
  }));
  const add = (key: string, label: string, qty: string, price: string, amount: number) =>
    rows.push({ key, cells: [label, qty, price, rupiah(amount)] });
  const r = s.reseller;
  if (r) {
    const others = r.otherUnits > 0 ? t('closing.sales.otherGoods', { n: r.otherUnits }) : '';
    add(
      'reseller',
      `${t('closing.sales.reseller', { n: r.notas })}${others}`,
      count(r.gallons),
      r.avgGallonPriceIdr === null ? DASH : t('closing.sales.average', { amount: rupiah(r.avgGallonPriceIdr) }),
      r.amountIdr,
    );
  }
  add('free', t('closing.sales.free'), count(s.free.units), rupiah(0), 0);
  if (s.otherDiscountIdr !== 0) add('discount', t('closing.otherDiscount'), '', '', -s.otherDiscountIdr);
  add('ongkir', t('closing.sales.ongkir', { n: s.ongkir.notas, gallons: s.ongkir.gallons }), '', '', s.ongkir.amountIdr);
  if (s.adjustmentIdr !== 0) add('adjustment', t('closing.adjustment'), '', '', s.adjustmentIdr);
  add('total', t('closing.sales.total', { n: s.gallons }), '', '', s.revenueIdr);
  return (
    <Rows
      head={[t('closing.sales.kind'), t('closing.sales.quantity'), t('closing.sales.price'), t('closing.sales.amount')]}
      rows={rows}
    />
  );
}

const methodName = (m: string, t: Translate): string =>
  m === 'CASH' || m === 'QRIS' || m === 'TRANSFER' ? t(`closing.method.${m}`) : m;

function notaRow(n: ClosingNotaRow, t: Translate): Row {
  const kind = n.countsAsSale
    ? n.kind
      ? t(`closing.kind.${n.kind}`)
      : DASH
    : n.status === 'VOIDED'
      ? t('closing.nota.void')
      : t('closing.nota.cancelled');
  const gallons =
    n.freeGallons > 0 ? t('closing.nota.free', { n: n.gallons, free: n.freeGallons }) : String(n.gallons);
  const paid =
    n.methods === null
      ? DASH
      : n.methods.length === 0
        ? t('closing.nota.unpaid')
        : n.methods.map((m) => methodName(m, t)).join('+');
  const by = n.courierName ?? n.cashierName ?? DASH;
  return {
    key: n.id,
    struck: !n.countsAsSale,
    extra: n.voidReason ? t('closing.nota.reason', { reason: n.voidReason }) : undefined,
    cells: [clock(n.at), n.orderNumber, n.buyer, kind, gallons, rupiah(n.totalIdr), paid, by],
    compact: {
      title: `${clock(n.at)} · ${n.orderNumber}`,
      amount: rupiah(n.totalIdr),
      // The line has no column headings, so payment says what it is: a bare "Belum" beside
      // "Antaran" reads as not delivered yet, and payments that could not be read must not
      // simply be missing. Other unknown parts (a dash) are left out; the table keeps them.
      rest: [
        n.buyer,
        kind,
        t('closing.nota.gallonsOf', { n: gallons }),
        n.methods === null
          ? t('closing.nota.payUnread')
          : n.methods.length === 0
            ? t('closing.nota.unpaidLong')
            : paid,
        by,
      ].filter((part) => part !== DASH),
    },
  };
}

function MoneyIn({ moneyIn: m, t }: { moneyIn: ClosingReport['moneyIn']; t: Translate }) {
  if (!m) return <Line>{t('closing.unreadSection')}</Line>;
  return (
    <>
      <Pairs
        rows={[
          [t('closing.moneyIn.cashCounter'), rupiah(m.cashCounterIdr)],
          [t('closing.moneyIn.cashDelivery'), rupiah(m.cashDeliveryIdr)],
          [t('closing.method.QRIS'), rupiah(m.qrisIdr)],
          [t('closing.method.TRANSFER'), rupiah(m.transferIdr)],
          [t('closing.other'), rupiah(m.otherIdr)],
          [t('closing.moneyIn.cash'), rupiah(m.cashIdr)],
          [t('closing.moneyIn.nonCash'), rupiah(m.nonCashIdr)],
        ]}
      />
      {m.nonCashRows.length > 0 && (
        <Rows
          head={[t('closing.moneyIn.time'), t('closing.moneyIn.number'), t('closing.moneyIn.method'), t('closing.moneyIn.amount')]}
          rows={m.nonCashRows.map((r) => ({
            key: `${r.orderId}-${r.method}`,
            cells: [
              clock(r.paidAt),
              r.orderNumber ?? t('closing.moneyIn.otherDay'),
              methodName(r.method, t),
              rupiah(r.amountIdr),
            ],
          }))}
        />
      )}
    </>
  );
}

function MoneyOut({ moneyOut: o, t }: { moneyOut: ClosingReport['moneyOut']; t: Translate }) {
  if (!o) return <Line>{t('closing.unreadSection')}</Line>;
  return (
    <>
      {o.items.length === 0 ? (
        <Line>{t('closing.moneyOut.none')}</Line>
      ) : (
        <Rows
          head={(['time', 'kind', 'what', 'requested', 'approved', 'amount'] as const).map((k) =>
            t(`closing.moneyOut.${k}`),
          )}
          rows={o.items.map((i) => ({
            key: `${i.kind}-${i.id}`,
            cells: [
              // Ongkir is owed for the day: it has no moment, nobody asked for it and nobody
              // approved it, so those cells are left empty and not dashed as if unknown.
              i.kind === 'ONGKIR' ? '' : clock(i.at),
              t(`closing.outKind.${i.kind}`),
              i.kind === 'ONGKIR'
                ? t('closing.moneyOut.ongkirWhat', { label: i.label, n: i.notas ?? DASH, gallons: i.gallons ?? DASH })
                : i.label,
              i.kind === 'ONGKIR' ? '' : (i.requestedBy ?? DASH),
              i.kind === 'ONGKIR' ? '' : (i.approvedBy ?? DASH),
              rupiah(i.amountIdr),
            ],
          }))}
        />
      )}
      <Pairs
        rows={[
          [t('closing.outKind.FUEL'), rupiah(o.fuelIdr)],
          [t('closing.outKind.KASBON'), rupiah(o.kasbonIdr)],
          [t('closing.outKind.OTHER'), rupiah(o.otherIdr)],
          [t('closing.outKind.ONGKIR'), rupiah(o.ongkirIdr)],
          [t('closing.moneyOut.total'), rupiah(o.totalIdr)],
        ]}
      />
    </>
  );
}

function Stock({ report, t }: { report: ClosingReport; t: Translate }) {
  // An opening count older than yesterday is shown with its day: nothing is expected against it.
  const old = new Set(
    report.attention.find((a) => a.code === 'STOCK_OPENING_OLD')?.detail?.split(', ') ?? [],
  );
  const label = (s: ClosingStockRow) => {
    const item = t(`closing.stockItem.${s.item}`);
    return old.has(s.item) && s.openingDate
      ? t('closing.stock.oldOpening', { item, day: `${s.openingDate.slice(8, 10)}/${s.openingDate.slice(5, 7)}` })
      : item;
  };
  return (
    <Rows
      head={(['item', 'opening', 'received', 'used', 'expected', 'counted', 'difference'] as const).map((k) =>
        t(`closing.stock.${k}`),
      )}
      rows={report.stock.map((s) => ({
        key: s.item,
        cells: [
          label(s),
          count(s.openingQty),
          count(s.receivedQty),
          count(s.usedQty),
          count(s.expectedQty),
          count(s.countedQty),
          count(s.differenceQty),
        ],
      }))}
    />
  );
}

export function ClosingReportSections({ report }: { report: ClosingReport }) {
  const { t } = useT();
  const { summary, deposit, notas, cashiers, couriers } = report;
  return (
    <>
      <Section n={1} id="summary">
        <Pairs
          rows={[
            [t('closing.summary.gallons'), count(summary.gallonsSold)],
            [t('closing.summary.revenue'), money(summary.revenueIdr)],
            [t('closing.summary.expected'), money(summary.cashToDepositIdr)],
            [t('closing.summary.deposited'), money(summary.depositedCashIdr)],
            [t('closing.summary.difference'), money(summary.cashDifferenceIdr)],
            [t('closing.summary.meter'), count(summary.meterVarianceGallons)],
          ]}
        />
      </Section>
      <Section n={2} id="meter">
        <Meter report={report} t={t} />
      </Section>
      <Section n={3} id="sales">
        <Sales sales={report.sales} t={t} />
      </Section>
      <Section n={4} id="notas">
        {!notas ? (
          <Line>{t('closing.unreadSection')}</Line>
        ) : notas.length === 0 ? (
          <Line>{t('closing.nota.none')}</Line>
        ) : (
          <Rows
            head={(['time', 'number', 'buyer', 'kind', 'gallons', 'total', 'pay', 'by'] as const).map((k) =>
              t(`closing.nota.${k}`),
            )}
            rows={notas.map((n) => notaRow(n, t))}
          />
        )}
      </Section>
      <Section n={5} id="cashiers">
        {!cashiers ? (
          <Line>{t('closing.unreadSection')}</Line>
        ) : cashiers.length === 0 ? (
          <Line>{t('closing.cashier.none')}</Line>
        ) : (
          <Rows
            head={(['name', 'notas', 'gallons', 'revenue', 'cash', 'nonCash'] as const).map((k) =>
              t(`closing.cashier.${k}`),
            )}
            rows={cashiers.map((c) => ({
              key: c.cashierId,
              cells: [c.name, String(c.notas), String(c.gallons), rupiah(c.revenueIdr), money(c.cashIdr), money(c.nonCashIdr)],
            }))}
          />
        )}
      </Section>
      <Section n={6} id="couriers">
        {!couriers ? (
          <Line>{t('closing.unreadSection')}</Line>
        ) : couriers.length === 0 ? (
          <Line>{t('closing.courier.none')}</Line>
        ) : (
          <Rows
            head={(['name', 'delivered', 'failed', 'gallons', 'ongkir', 'cod', 'deposited', 'short'] as const).map(
              (k) => t(`closing.courier.${k}`),
            )}
            rows={couriers.map((c) => ({
              key: c.courierId,
              cells: [
                c.name,
                String(c.delivered),
                String(c.failed),
                String(c.gallons),
                rupiah(c.ongkirIdr),
                money(c.cashCollectedIdr),
                money(c.depositedIdr),
                money(c.shortfallIdr),
              ],
            }))}
          />
        )}
      </Section>
      <Section n={7} id="moneyIn">
        <MoneyIn moneyIn={report.moneyIn} t={t} />
      </Section>
      <Section n={8} id="moneyOut">
        <MoneyOut moneyOut={report.moneyOut} t={t} />
      </Section>
      <Section n={9} id="deposit">
        <Pairs
          rows={[
            [t('closing.deposit.cashIn'), money(deposit.cashInIdr)],
            [t('closing.deposit.out'), money(deposit.outIdr)],
            [t('closing.deposit.expected'), money(deposit.expectedIdr)],
            [t('closing.deposit.deposited'), money(deposit.depositedIdr)],
            [t('closing.deposit.difference'), money(deposit.differenceIdr)],
          ]}
        />
        {report.note && (
          <p className="break-words text-sm">{t('closing.deposit.note', { note: report.note })}</p>
        )}
      </Section>
      <Section n={10} id="gallons">
        <Pairs
          rows={[
            [t('closing.gallons.returned'), count(report.gallons.returned)],
            [t('closing.gallons.damaged'), count(report.gallons.damaged)],
            [t('closing.gallons.issued'), count(report.gallons.issued)],
          ]}
        />
      </Section>
      <Section n={11} id="stock">
        <Stock report={report} t={t} />
      </Section>
      <Section n={12} id="attention">
        {report.attention.length === 0 ? (
          <Line>{t('closing.attentionNone')}</Line>
        ) : (
          <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-sm">
            {report.attention.map((a) => (
              <li key={`${a.code}-${a.detail ?? ''}`}>{attentionText(a, t)}</li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}
