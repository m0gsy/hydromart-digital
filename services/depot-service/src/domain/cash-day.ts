// The depot cash book's day (owner decision 2026-12-30).
//
// What a depot must hand in is not what somebody typed into the cash book: it is the cash its
// sales brought in, less the cash that left the till on an approval. Each figure is read from
// the service that owns it and put together here. Framework-free: no I/O, no clock.
//
//   Masuk (tunai)             CASH payments paid in the day, counter and courier COD
//   QRIS/Transfer             every other payment method paid in the day
//   Keluar                    expense claims and kasbon APPROVED in the day
//   Kas bersih                (Masuk + QRIS/Transfer) - Keluar
//   Tunai yang harus disetor  Masuk - Keluar
//
// A source that could not be read is `null`, and so is every figure computed from it. A zero
// would read as "nothing was sold" or "nothing was spent", and somebody would hand in cash
// against it.

/** One row of payment-service's `depot-money?kind=collected`. */
export interface CollectedRow {
  depotId: string;
  /** `counter` = rung up at the depot's till; `delivery` = brought back by a courier. */
  channel: 'counter' | 'delivery';
  /** payment-service's PaymentMethod: CASH, QRIS, TRANSFER, EWALLET, VA. */
  method: string;
  amountIdr: number;
  count: number;
}

/** One approved expense claim, as payout-service answers it. */
export interface ApprovedClaim {
  id: string;
  /** FUEL, PARKING_TOLL, VEHICLE_REPAIR or OTHER. */
  category: string;
  amountIdr: number;
  description: string;
  reviewedAt: string;
}

/** One approved kasbon, as hr-service answers it. */
export interface ApprovedKasbon {
  id: string;
  employeeName: string | null;
  amountIdr: number;
  decidedAt: string;
}

export interface CashDaySources {
  collected: CollectedRow[] | null;
  claims: ApprovedClaim[] | null;
  kasbon: ApprovedKasbon[] | null;
}

/** How "Keluar" is grouped on the screen: Bensin, Kasbon, Bon lain. */
export type CashOutKind = 'FUEL' | 'KASBON' | 'OTHER';

export interface CashDayOutItem {
  kind: CashOutKind;
  /** The claim's or the kasbon request's id. */
  id: string;
  /** A claim's description; a kasbon's employee. */
  label: string;
  amountIdr: number;
  /** When it was approved, ISO. */
  at: string;
}

export interface CashDay {
  depotId: string;
  /** The business day, YYYY-MM-DD. */
  date: string;
  cashIn: { totalIdr: number; counterIdr: number; deliveryIdr: number; count: number } | null;
  nonCash: {
    totalIdr: number;
    qrisIdr: number;
    transferIdr: number;
    /** E-wallet and virtual account. */
    otherIdr: number;
    count: number;
  } | null;
  out: {
    totalIdr: number;
    fuelIdr: number;
    kasbonIdr: number;
    otherIdr: number;
    items: CashDayOutItem[];
  } | null;
  /** (cashIn + nonCash) - out. */
  netIdr: number | null;
  /** cashIn - out: the cash the depot must hand in. */
  cashToDepositIdr: number | null;
}

function moneyIn(rows: CollectedRow[]): Pick<CashDay, 'cashIn' | 'nonCash'> {
  const cashIn = { totalIdr: 0, counterIdr: 0, deliveryIdr: 0, count: 0 };
  const nonCash = { totalIdr: 0, qrisIdr: 0, transferIdr: 0, otherIdr: 0, count: 0 };
  for (const r of rows) {
    if (r.method === 'CASH') {
      cashIn.totalIdr += r.amountIdr;
      cashIn.count += r.count;
      if (r.channel === 'counter') cashIn.counterIdr += r.amountIdr;
      else cashIn.deliveryIdr += r.amountIdr;
      continue;
    }
    nonCash.totalIdr += r.amountIdr;
    nonCash.count += r.count;
    if (r.method === 'QRIS') nonCash.qrisIdr += r.amountIdr;
    else if (r.method === 'TRANSFER') nonCash.transferIdr += r.amountIdr;
    else nonCash.otherIdr += r.amountIdr;
  }
  return { cashIn, nonCash };
}

function moneyOut(claims: ApprovedClaim[], kasbon: ApprovedKasbon[]): NonNullable<CashDay['out']> {
  const items: CashDayOutItem[] = [
    ...claims.map(
      (c): CashDayOutItem => ({
        kind: c.category === 'FUEL' ? 'FUEL' : 'OTHER',
        id: c.id,
        label: c.description,
        amountIdr: c.amountIdr,
        at: c.reviewedAt,
      }),
    ),
    ...kasbon.map(
      (k): CashDayOutItem => ({
        kind: 'KASBON',
        id: k.id,
        label: k.employeeName ?? 'Kasbon',
        amountIdr: k.amountIdr,
        at: k.decidedAt,
      }),
    ),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const sum = (kind: CashOutKind): number =>
    items.reduce((total, i) => (i.kind === kind ? total + i.amountIdr : total), 0);
  const fuelIdr = sum('FUEL');
  const kasbonIdr = sum('KASBON');
  const otherIdr = sum('OTHER');
  return { totalIdr: fuelIdr + kasbonIdr + otherIdr, fuelIdr, kasbonIdr, otherIdr, items };
}

export function composeCashDay(depotId: string, date: string, sources: CashDaySources): CashDay {
  // payment-service is asked for this depot alone; filtered again so another depot's money can
  // never be added here, whatever came back.
  const { cashIn, nonCash } = sources.collected
    ? moneyIn(sources.collected.filter((r) => r.depotId === depotId))
    : { cashIn: null, nonCash: null };
  const out = sources.claims && sources.kasbon ? moneyOut(sources.claims, sources.kasbon) : null;
  const known = cashIn !== null && nonCash !== null && out !== null;
  return {
    depotId,
    date,
    cashIn,
    nonCash,
    out,
    netIdr: known ? cashIn.totalIdr + nonCash.totalIdr - out.totalIdr : null,
    cashToDepositIdr: known ? cashIn.totalIdr - out.totalIdr : null,
  };
}
