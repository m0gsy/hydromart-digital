// The nightly closing report (spec docs/superpowers/specs/2026-12-30-closing-report-design.md).
//
// One depot, one business day, twelve sections: what a depot used to type into WhatsApp by hand,
// added up here from the services that own each figure. Framework-free: no I/O, no clock.
//
// Three rules carry the money:
//   kind             Reseller, then Antaran, then Kasir, then Ambil sendiri. Kasir comes before
//                    Ambil sendiri because production flags a counter sale the buyer takes away
//                    as a pick-up too.
//   free gallons     a zero-price line, or whole gallons an order discount pays for, dearest
//                    first; what is left of the discount is "potongan lain".
//   cash to hand in  cash in - approved claims - approved kasbon - courier ongkir, from the
//                    same `composeCashDay` the cash book uses, so the two cannot disagree.
//
// A source that could not be read is `null`, and so is every figure built on it. A zero would
// read as a measurement, and somebody would hand in cash against it.

import {
  ApprovedClaim,
  ApprovedKasbon,
  CashDay,
  CashOutKind,
  CollectedRow,
  CourierFee,
  composeCashDay,
} from './cash-day';

export type ClosingKind = 'KASIR' | 'ANTARAN' | 'AMBIL' | 'RESELLER';

/** What a depot counts every night. Raw water is the tank level on the meter reading. */
export type StockItem = 'GALON_KOSONG' | 'TUTUP' | 'SEGEL' | 'TISU';
export const STOCK_ITEMS: readonly StockItem[] = ['GALON_KOSONG', 'TUTUP', 'SEGEL', 'TISU'];

export interface SalesNotaItem {
  productName: string;
  unitPriceIdr: number;
  quantity: number;
  lineTotalIdr: number;
  isGallon: boolean;
}

/** One nota of the day, as order-service's `reports/internal/closing-sales` answers it. */
export interface SalesNota {
  id: string;
  orderNumber: string;
  createdAt: string;
  status: string;
  countsAsSale: boolean;
  voidReason: string | null;
  isWalkIn: boolean;
  isPickup: boolean;
  customerId: string;
  recipientName: string;
  cashierId: string | null;
  cashierName: string | null;
  driverId: string | null;
  driverName: string | null;
  subtotalIdr: number;
  deliveryFeeIdr: number;
  discountIdr: number;
  totalIdr: number;
  items: SalesNotaItem[];
}

/** The day's meter reconciliation, the part of order-service's answer this report prints. */
export interface SalesMeter {
  reading: {
    openingM3: number;
    closingM3: number | null;
    openedAt: string;
    closedAt: string | null;
    openingTankPct: number | null;
    closingTankPct: number | null;
  } | null;
  meterLiters: number | null;
  varianceLiters: number | null;
  varianceGallons: number | null;
  varianceIdr: number | null;
  referenceVolumeMl: number;
  overTolerance: boolean;
  gallonsSold: number;
  tank: { levelPct: number | null };
  openedByName: string | null;
  closedByName: string | null;
}

/** One row of payment-service's `depot-money-rows`: an order's kept money by method. */
export interface MoneyRow {
  orderId: string;
  channel: 'counter' | 'delivery';
  method: string;
  amountIdr: number;
  count: number;
  paidAt: string;
}

export interface PendingClaim {
  id: string;
  category: string;
  amountIdr: number;
  description: string;
  courierId: string;
  createdAt: string;
}

export interface PendingKasbon {
  id: string;
  employeeName: string | null;
  amountIdr: number;
  createdAt: string;
}

export interface CourierDeposit {
  driverId: string;
  expectedIdr: number;
  depositedIdr: number;
  shortfallIdr: number;
  settlements: number;
}

export interface ClosingSources {
  depotName: string;
  sales: { notas: SalesNota[]; meter: SalesMeter } | null;
  money: MoneyRow[] | null;
  refunds: { orderId: string; refundedIdr: number }[] | null;
  claims: ApprovedClaim[] | null;
  kasbon: ApprovedKasbon[] | null;
  pendingClaims: { items: PendingClaim[]; truncated: boolean } | null;
  pendingKasbon: { items: PendingKasbon[]; truncated: boolean } | null;
  /** The day's buyers who are active agen. Null = could not be asked. */
  agenIds: string[] | null;
  courierDeposits: CourierDeposit[] | null;
  /** The depot's own gallon ledger for the day. */
  gallons: { returned: number; damaged: number; issued: number };
  /** Account id -> name, for whoever could be named. */
  names: Record<string, string>;
  /** Each item's count on the depot's most recent earlier close that holds one, and its day. */
  openingStock: Partial<Record<StockItem, StockCount>>;
}

/** A stock count and the business day (YYYY-MM-DD) it was made on. */
export interface StockCount {
  qty: number;
  date: string;
}

/** What the person closing the day types. `null` as a whole = a close that carried no inputs. */
export interface ClosingInputs {
  depositedCashIdr: number | null;
  stock: { item: StockItem; counted: number | null; received: number | null }[];
  note: string | null;
}

export interface SalesLine {
  kind: Exclude<ClosingKind, 'RESELLER'>;
  productName: string;
  unitPriceIdr: number;
  quantity: number;
  amountIdr: number;
  isGallon: boolean;
}

export interface ClosingSales {
  lines: SalesLine[];
  /** Agen notas, at what was left after their discount. Null when the day had none. */
  reseller: {
    notas: number;
    gallons: number;
    otherUnits: number;
    amountIdr: number;
    /** Null when other goods ride along: the amount is then not gallons alone. */
    avgGallonPriceIdr: number | null;
  } | null;
  /** Units that cost nothing: zero-price lines and gallons a discount paid for. */
  free: { units: number; gallons: number };
  otherDiscountIdr: number;
  ongkir: { notas: number; gallons: number; amountIdr: number };
  /** Income the lines above do not explain. 0 unless a nota's lines do not add up to its total. */
  adjustmentIdr: number;
  gallons: number;
  revenueIdr: number;
}

export interface NotaRow {
  id: string;
  orderNumber: string;
  at: string;
  status: string;
  countsAsSale: boolean;
  voidReason: string | null;
  /** Null for a nota that is not a sale, and when the agen list could not be read. */
  kind: ClosingKind | null;
  buyer: string;
  gallons: number;
  freeGallons: number;
  totalIdr: number;
  /** Null = payments could not be read. Empty = nothing paid in this day. */
  methods: string[] | null;
  cashierName: string | null;
  courierName: string | null;
}

export interface CashierRow {
  cashierId: string;
  name: string;
  notas: number;
  gallons: number;
  revenueIdr: number;
  cashIdr: number | null;
  nonCashIdr: number | null;
}

export interface CourierRow {
  courierId: string;
  name: string;
  delivered: number;
  failed: number;
  gallons: number;
  ongkirIdr: number;
  /** Cash the courier took at the door on the day's notas. */
  cashCollectedIdr: number | null;
  expectedIdr: number | null;
  depositedIdr: number | null;
  shortfallIdr: number | null;
  settlements: number | null;
}

export interface MoneyOutItem {
  kind: CashOutKind;
  id: string;
  label: string;
  amountIdr: number;
  at: string | null;
  requestedBy: string | null;
  approvedBy: string | null;
  /** Ongkir only: the notas and gallons the amount was earned on. */
  notas: number | null;
  gallons: number | null;
}

export type AttentionCode =
  | 'SOURCE_UNREADABLE'
  | 'NOTAS_CANCELLED'
  | 'NOTAS_VOIDED'
  | 'NOTAS_NOT_FINISHED'
  | 'REFUNDS'
  | 'PENDING_CLAIMS'
  | 'PENDING_KASBON'
  | 'FEE_WITHOUT_COURIER'
  | 'SALES_DO_NOT_ADD_UP'
  | 'DEPOSIT_NOT_ENTERED'
  | 'CASH_DIFFERENCE'
  | 'METER_NOT_READ'
  | 'METER_NOT_CLOSED'
  | 'METER_OVER_TOLERANCE'
  | 'STOCK_DIFFERENCE'
  | 'STOCK_NOT_COUNTED'
  | 'STOCK_OPENING_OLD'
  | 'NO_NONCASH_PAYMENTS';

/** One line of "Perlu dilihat". The screen, the PDF and the WhatsApp text word it. */
export interface AttentionItem {
  code: AttentionCode;
  count?: number;
  amountIdr?: number;
  detail?: string;
}

export interface StockRow {
  item: StockItem;
  openingQty: number | null;
  /** The day the opening count was made. Not yesterday = days in between that nobody counted. */
  openingDate: string | null;
  receivedQty: number | null;
  usedQty: number | null;
  expectedQty: number | null;
  countedQty: number | null;
  differenceQty: number | null;
}

export interface ClosingReport {
  version: 1;
  depotId: string;
  depotName: string;
  /** The business day, YYYY-MM-DD. */
  date: string;
  summary: {
    gallonsSold: number | null;
    revenueIdr: number | null;
    cashToDepositIdr: number | null;
    depositedCashIdr: number | null;
    cashDifferenceIdr: number | null;
    meterVarianceGallons: number | null;
  };
  meter: {
    openingM3: number;
    closingM3: number | null;
    openedAt: string;
    closedAt: string | null;
    openedByName: string | null;
    closedByName: string | null;
    meterLiters: number | null;
    meterGallons: number | null;
    gallonsSold: number;
    varianceGallons: number | null;
    varianceIdr: number | null;
    overTolerance: boolean;
    tankPct: number | null;
  } | null;
  sales: ClosingSales | null;
  notas: NotaRow[] | null;
  cashiers: CashierRow[] | null;
  couriers: CourierRow[] | null;
  moneyIn: {
    cashCounterIdr: number;
    cashDeliveryIdr: number;
    cashIdr: number;
    qrisIdr: number;
    transferIdr: number;
    otherIdr: number;
    nonCashIdr: number;
    nonCashRows: { orderId: string; orderNumber: string | null; method: string; amountIdr: number; paidAt: string }[];
  } | null;
  moneyOut: {
    totalIdr: number;
    fuelIdr: number;
    kasbonIdr: number;
    otherIdr: number;
    ongkirIdr: number;
    items: MoneyOutItem[];
  } | null;
  deposit: {
    cashInIdr: number | null;
    outIdr: number | null;
    expectedIdr: number | null;
    depositedIdr: number | null;
    /** depositedIdr - expectedIdr: negative = short. */
    differenceIdr: number | null;
  };
  gallons: { returned: number; damaged: number; issued: number };
  stock: StockRow[];
  attention: AttentionItem[];
  note: string | null;
}

const KIND_ORDER: readonly ClosingKind[] = ['KASIR', 'ANTARAN', 'AMBIL', 'RESELLER'];

const sum = <T>(rows: readonly T[], pick: (row: T) => number): number =>
  rows.reduce((total, row) => total + pick(row), 0);

const gallonsOf = (n: SalesNota): number => sum(n.items, (i) => (i.isGallon ? i.quantity : 0));

function kindOf(n: SalesNota, agen: ReadonlySet<string>): ClosingKind {
  if (agen.has(n.customerId)) return 'RESELLER';
  if (n.deliveryFeeIdr > 0 || (!n.isWalkIn && !n.isPickup)) return 'ANTARAN';
  // Before AMBIL on purpose: a counter sale the buyer takes away is flagged isPickup too.
  if (n.isWalkIn) return 'KASIR';
  return 'AMBIL';
}

/**
 * One nota that is not a reseller's, split into what was paid for and what cost nothing.
 *
 * The lines it returns, less `otherDiscountIdr`, come to the nota's subtotal less its discount:
 * every rupiah of discount either frees a whole gallon or stays in "potongan lain".
 */
function splitNota(n: SalesNota): {
  paid: SalesNotaItem[];
  freeUnits: number;
  freeGallons: number;
  otherDiscountIdr: number;
} {
  const paid = n.items.filter((i) => i.unitPriceIdr > 0).map((i) => ({ ...i }));
  const zero = n.items.filter((i) => i.unitPriceIdr <= 0);
  let freeUnits = sum(zero, (i) => i.quantity);
  let freeGallons = sum(zero, (i) => (i.isGallon ? i.quantity : 0));
  let remaining = Math.max(0, n.discountIdr);
  const dearestFirst = paid.filter((i) => i.isGallon).sort((a, b) => b.unitPriceIdr - a.unitPriceIdr);
  for (const line of dearestFirst) {
    const moved = Math.min(line.quantity, Math.floor(remaining / line.unitPriceIdr));
    if (moved <= 0) continue;
    line.quantity -= moved;
    remaining -= moved * line.unitPriceIdr;
    freeUnits += moved;
    freeGallons += moved;
  }
  return { paid: paid.filter((i) => i.quantity > 0), freeUnits, freeGallons, otherDiscountIdr: remaining };
}

function salesSection(live: readonly SalesNota[], agen: ReadonlySet<string>): ClosingSales {
  const lines = new Map<string, SalesLine>();
  const reseller = { notas: 0, gallons: 0, otherUnits: 0, amountIdr: 0 };
  const free = { units: 0, gallons: 0 };
  let otherDiscountIdr = 0;
  for (const n of live) {
    const kind = kindOf(n, agen);
    if (kind === 'RESELLER') {
      reseller.notas += 1;
      reseller.gallons += gallonsOf(n);
      reseller.otherUnits += sum(n.items, (i) => (i.isGallon ? 0 : i.quantity));
      reseller.amountIdr += n.subtotalIdr - n.discountIdr;
      continue;
    }
    const split = splitNota(n);
    free.units += split.freeUnits;
    free.gallons += split.freeGallons;
    otherDiscountIdr += split.otherDiscountIdr;
    for (const p of split.paid) {
      const key = `${kind}#${p.productName}#${p.unitPriceIdr}#${p.isGallon}`;
      const line = lines.get(key) ?? {
        kind,
        productName: p.productName,
        unitPriceIdr: p.unitPriceIdr,
        quantity: 0,
        amountIdr: 0,
        isGallon: p.isGallon,
      };
      line.quantity += p.quantity;
      line.amountIdr += p.quantity * p.unitPriceIdr;
      lines.set(key, line);
    }
  }
  const sorted = [...lines.values()].sort(
    (a, b) =>
      KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
      a.productName.localeCompare(b.productName) ||
      b.unitPriceIdr - a.unitPriceIdr,
  );
  const withFee = live.filter((n) => n.deliveryFeeIdr > 0);
  const ongkir = {
    notas: withFee.length,
    gallons: sum(withFee, gallonsOf),
    amountIdr: sum(withFee, (n) => n.deliveryFeeIdr),
  };
  const revenueIdr = sum(live, (n) => n.totalIdr);
  const explained = sum(sorted, (l) => l.amountIdr) + reseller.amountIdr + ongkir.amountIdr - otherDiscountIdr;
  return {
    lines: sorted,
    reseller:
      reseller.notas === 0
        ? null
        : {
            ...reseller,
            avgGallonPriceIdr:
              reseller.otherUnits === 0 && reseller.gallons > 0
                ? Math.round(reseller.amountIdr / reseller.gallons)
                : null,
          },
    free,
    otherDiscountIdr,
    ongkir,
    adjustmentIdr: revenueIdr - explained,
    gallons: sum(live, gallonsOf),
    revenueIdr,
  };
}

function notaRows(
  notas: readonly SalesNota[],
  agen: ReadonlySet<string> | null,
  methodsBy: ReadonlyMap<string, string[]> | null,
): NotaRow[] {
  return [...notas]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.orderNumber.localeCompare(b.orderNumber))
    .map((n) => {
      const kind = n.countsAsSale && agen ? kindOf(n, agen) : null;
      // Without the agen list a discount cannot be told from an agen's price: only zero-price lines are certain.
      const freeGallons = !n.countsAsSale
        ? 0
        : kind === null
          ? sum(n.items, (i) => (i.isGallon && i.unitPriceIdr <= 0 ? i.quantity : 0))
          : kind === 'RESELLER'
            ? 0
            : splitNota(n).freeGallons;
      return {
        id: n.id,
        orderNumber: n.orderNumber,
        at: n.createdAt,
        status: n.status,
        countsAsSale: n.countsAsSale,
        voidReason: n.voidReason,
        kind,
        buyer: n.recipientName,
        gallons: gallonsOf(n),
        freeGallons,
        totalIdr: n.totalIdr,
        methods: methodsBy ? (methodsBy.get(n.id) ?? []) : null,
        cashierName: n.cashierName,
        courierName: n.driverName,
      };
    });
}

function cashierRows(live: readonly SalesNota[], money: readonly MoneyRow[] | null): CashierRow[] {
  const cashierOf = new Map(live.flatMap((n) => (n.cashierId ? [[n.id, n.cashierId] as const] : [])));
  const cash = new Map<string, number>();
  const nonCash = new Map<string, number>();
  for (const m of money ?? []) {
    const cashierId = cashierOf.get(m.orderId);
    if (!cashierId) continue;
    const into = m.method === 'CASH' ? cash : nonCash;
    into.set(cashierId, (into.get(cashierId) ?? 0) + m.amountIdr);
  }
  const rows = new Map<string, CashierRow>();
  for (const n of live) {
    if (!n.cashierId) continue;
    const row = rows.get(n.cashierId) ?? {
      cashierId: n.cashierId,
      name: n.cashierName ?? 'Kasir tanpa nama',
      notas: 0,
      gallons: 0,
      revenueIdr: 0,
      cashIdr: money ? (cash.get(n.cashierId) ?? 0) : null,
      nonCashIdr: money ? (nonCash.get(n.cashierId) ?? 0) : null,
    };
    row.notas += 1;
    row.gallons += gallonsOf(n);
    row.revenueIdr += n.totalIdr;
    rows.set(n.cashierId, row);
  }
  return [...rows.values()].sort((a, b) => b.revenueIdr - a.revenueIdr || a.name.localeCompare(b.name));
}

function courierRows(
  notas: readonly SalesNota[],
  money: readonly MoneyRow[] | null,
  deposits: readonly CourierDeposit[] | null,
  names: Readonly<Record<string, string>>,
): CourierRow[] {
  // Cash taken at the door on the day's live notas, per courier.
  const courierOf = new Map(
    notas.flatMap((n) => (n.driverId && n.countsAsSale ? [[n.id, n.driverId] as const] : [])),
  );
  const collected = new Map<string, number>();
  for (const m of money ?? []) {
    const courierId = courierOf.get(m.orderId);
    if (!courierId || m.method !== 'CASH' || m.channel !== 'delivery') continue;
    collected.set(courierId, (collected.get(courierId) ?? 0) + m.amountIdr);
  }
  // Any nota that carries the courier's name names them, not only the first one met.
  const named = new Map(
    notas.flatMap((n) => (n.driverId && n.driverName ? [[n.driverId, n.driverName] as const] : [])).reverse(),
  );
  const rows = new Map<string, CourierRow>();
  const rowOf = (courierId: string): CourierRow => {
    const row = rows.get(courierId) ?? {
      courierId,
      name: named.get(courierId) ?? names[courierId] ?? 'Kurir',
      delivered: 0,
      failed: 0,
      gallons: 0,
      ongkirIdr: 0,
      cashCollectedIdr: money ? (collected.get(courierId) ?? 0) : null,
      expectedIdr: deposits ? 0 : null,
      depositedIdr: deposits ? 0 : null,
      shortfallIdr: deposits ? 0 : null,
      settlements: deposits ? 0 : null,
    };
    rows.set(courierId, row);
    return row;
  };
  for (const n of notas) {
    if (!n.driverId) continue;
    const row = rowOf(n.driverId);
    if (n.countsAsSale) {
      row.delivered += 1;
      row.gallons += gallonsOf(n);
      row.ongkirIdr += n.deliveryFeeIdr;
    } else if (n.status === 'CANCELLED') {
      row.failed += 1;
    }
  }
  // A courier who only handed in cash today (yesterday's deliveries) still has a row: the rows
  // then add up to the depot's own deposit figure.
  for (const d of deposits ?? []) {
    const row = rowOf(d.driverId);
    row.expectedIdr = d.expectedIdr;
    row.depositedIdr = d.depositedIdr;
    row.shortfallIdr = d.shortfallIdr;
    row.settlements = d.settlements;
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name) || a.courierId.localeCompare(b.courierId));
}

/**
 * The delivery fees of the day's live notas, per courier named on them: what is paid out in cash
 * tonight. Exported for the cash book, which counts the same ongkir from the same notas.
 */
export function courierFees(notas: readonly SalesNota[]): CourierFee[] {
  const fees = new Map<string, CourierFee>();
  for (const n of notas) {
    if (!n.countsAsSale || !n.driverId || n.deliveryFeeIdr <= 0) continue;
    const fee = fees.get(n.driverId) ?? {
      courierId: n.driverId,
      name: n.driverName,
      notas: 0,
      gallons: 0,
      amountIdr: 0,
    };
    // The first nota may have come without the courier's name and a later one with it.
    fee.name ??= n.driverName;
    fee.notas += 1;
    fee.gallons += gallonsOf(n);
    fee.amountIdr += n.deliveryFeeIdr;
    fees.set(n.driverId, fee);
  }
  return [...fees.values()];
}

/** The cash book's "Keluar", each item with who asked, who approved, or what the ongkir was earned on. */
function moneyOutSection(
  out: NonNullable<CashDay['out']>,
  claims: readonly ApprovedClaim[],
  kasbon: readonly ApprovedKasbon[],
  fees: readonly CourierFee[],
  names: Readonly<Record<string, string>>,
): NonNullable<ClosingReport['moneyOut']> {
  const nameOf = (id: string | null | undefined): string | null => (id ? (names[id] ?? null) : null);
  const extra = new Map<string, Partial<MoneyOutItem>>();
  for (const c of claims) {
    extra.set(`CLAIM#${c.id}`, { requestedBy: nameOf(c.courierId), approvedBy: nameOf(c.reviewedBy) });
  }
  for (const k of kasbon) {
    extra.set(`KASBON#${k.id}`, { requestedBy: k.employeeName, approvedBy: nameOf(k.decidedBy) });
  }
  for (const f of fees) extra.set(`ONGKIR#${f.courierId}`, { notas: f.notas, gallons: f.gallons });
  return {
    totalIdr: out.totalIdr,
    fuelIdr: out.fuelIdr,
    kasbonIdr: out.kasbonIdr,
    otherIdr: out.otherIdr,
    ongkirIdr: sum(fees, (f) => f.amountIdr),
    items: out.items.map((item) => ({
      ...item,
      requestedBy: null,
      approvedBy: null,
      notas: null,
      gallons: null,
      // A claim is FUEL or OTHER on the sheet; kasbon and ongkir keep their own kind as the key.
      ...extra.get(`${item.kind === 'FUEL' || item.kind === 'OTHER' ? 'CLAIM' : item.kind}#${item.id}`),
    })),
  };
}

function collectedFrom(depotId: string, money: readonly MoneyRow[]): CollectedRow[] {
  const rows = new Map<string, CollectedRow>();
  for (const m of money) {
    const key = `${m.channel}#${m.method}`;
    const row = rows.get(key) ?? { depotId, channel: m.channel, method: m.method, amountIdr: 0, count: 0 };
    row.amountIdr += m.amountIdr;
    row.count += m.count;
    rows.set(key, row);
  }
  return [...rows.values()];
}

/** The day before a YYYY-MM-DD day. Calendar arithmetic only: a business day carries no clock. */
// tz-ok: the input is already a local business day; it is parsed and printed at UTC midnight, so no zone is crossed.
const dayBefore = (date: string): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

function stockRows(
  date: string,
  inputs: ClosingInputs | null,
  opening: ClosingSources['openingStock'],
  gallonsSold: number | null,
  gallons: ClosingSources['gallons'],
): StockRow[] {
  return STOCK_ITEMS.map((item) => {
    const typed = inputs?.stock.find((s) => s.item === item);
    const last = opening[item] ?? null;
    const openingQty = last?.qty ?? null;
    // Only yesterday's count carries over. An older one leaves days in between that nobody
    // counted: what was used and what came in on them is unknown, so nothing can be expected of
    // tonight's count. It is shown with its day, and tonight's count becomes the new baseline.
    const carried = last !== null && last.date === dayBefore(date);
    const countedQty = typed?.counted ?? null;
    // Goods in left blank beside a count means none came; with no row at all nobody said.
    const receivedQty = typed ? (typed.received ?? 0) : null;
    let usedQty: number | null;
    let expectedQty: number | null = null;
    if (item === 'TISU') {
      // No rule for tisu: what was used is what the counts imply.
      usedQty =
        carried && openingQty !== null && receivedQty !== null && countedQty !== null
          ? openingQty + receivedQty - countedQty
          : null;
    } else {
      // An empty gallon leaves when one is issued and comes back when a good one is returned;
      // a cap and a seal go on every gallon sold.
      usedQty = item === 'GALON_KOSONG' ? gallons.issued - (gallons.returned - gallons.damaged) : gallonsSold;
      expectedQty =
        carried && openingQty !== null && usedQty !== null ? openingQty + (receivedQty ?? 0) - usedQty : null;
    }
    return {
      item,
      openingQty,
      openingDate: last?.date ?? null,
      receivedQty,
      usedQty,
      expectedQty,
      countedQty,
      differenceQty: countedQty !== null && expectedQty !== null ? countedQty - expectedQty : null,
    };
  });
}

/**
 * Compose one depot's closing report for one business day.
 *
 * `inputs` is what the person closing typed; `null` for a day still open with nothing typed,
 * and for a close sent by an app build from before this report.
 */
export function composeClosing(
  depotId: string,
  date: string,
  sources: ClosingSources,
  inputs: ClosingInputs | null,
): ClosingReport {
  const notas = sources.sales?.notas ?? null;
  const live = notas?.filter((n) => n.countsAsSale) ?? null;
  const agen = sources.agenIds ? new Set(sources.agenIds) : null;
  const money = sources.money;

  // The cash book's own arithmetic, with ongkir asked for: `null` fees when the notas could not
  // be read, so "Keluar" goes unknown instead of reading as "no ongkir".
  // A courier no nota names is named from the account lookup, as "Per kurir" names them: the
  // ongkir row under "Keluar" must not say "Kurir" for somebody the row above knows.
  const fees = live
    ? courierFees(live).map((f) => ({ ...f, name: f.name ?? sources.names[f.courierId] ?? null }))
    : null;
  const cashDay = composeCashDay(depotId, date, {
    collected: money ? collectedFrom(depotId, money) : null,
    claims: sources.claims,
    kasbon: sources.kasbon,
    courierFees: fees,
  });

  const sales = live && agen ? salesSection(live, agen) : null;
  const gallonsSold = live ? sum(live, gallonsOf) : null;

  const methodsBy = money ? new Map<string, string[]>() : null;
  for (const m of money ?? []) {
    const seen = methodsBy!.get(m.orderId) ?? [];
    if (!seen.includes(m.method)) seen.push(m.method);
    methodsBy!.set(m.orderId, seen);
  }
  const numberOf = new Map((notas ?? []).map((n) => [n.id, n.orderNumber] as const));

  const reading = sources.sales?.meter.reading ?? null;
  const m = sources.sales?.meter ?? null;
  const meter: ClosingReport['meter'] =
    m && reading
      ? {
          openingM3: reading.openingM3,
          closingM3: reading.closingM3,
          openedAt: reading.openedAt,
          closedAt: reading.closedAt,
          openedByName: m.openedByName,
          closedByName: m.closedByName,
          meterLiters: m.meterLiters,
          meterGallons:
            m.meterLiters !== null && m.referenceVolumeMl > 0
              ? Math.round((m.meterLiters / (m.referenceVolumeMl / 1000)) * 10) / 10
              : null,
          gallonsSold: m.gallonsSold,
          varianceGallons: m.varianceGallons,
          varianceIdr: m.varianceIdr,
          overTolerance: m.overTolerance,
          tankPct: m.tank.levelPct,
        }
      : null;

  const moneyIn: ClosingReport['moneyIn'] =
    money && cashDay.cashIn && cashDay.nonCash
      ? {
          cashCounterIdr: cashDay.cashIn.counterIdr,
          cashDeliveryIdr: cashDay.cashIn.deliveryIdr,
          cashIdr: cashDay.cashIn.totalIdr,
          qrisIdr: cashDay.nonCash.qrisIdr,
          transferIdr: cashDay.nonCash.transferIdr,
          otherIdr: cashDay.nonCash.otherIdr,
          nonCashIdr: cashDay.nonCash.totalIdr,
          nonCashRows: money
            .filter((row) => row.method !== 'CASH')
            .sort((a, b) => a.paidAt.localeCompare(b.paidAt))
            .map((row) => ({
              orderId: row.orderId,
              // A payment of an earlier day's nota has no number on this sheet.
              orderNumber: numberOf.get(row.orderId) ?? null,
              method: row.method,
              amountIdr: row.amountIdr,
              paidAt: row.paidAt,
            })),
        }
      : null;

  // "Keluar" is known only when its three sources are; every item in it came from one of them.
  const moneyOut: ClosingReport['moneyOut'] =
    cashDay.out && sources.claims && sources.kasbon && fees
      ? moneyOutSection(cashDay.out, sources.claims, sources.kasbon, fees, sources.names)
      : null;

  const depositedIdr = inputs?.depositedCashIdr ?? null;
  const expectedIdr = cashDay.cashToDepositIdr;
  const differenceIdr = depositedIdr !== null && expectedIdr !== null ? depositedIdr - expectedIdr : null;

  const stock = stockRows(date, inputs, sources.openingStock, gallonsSold, sources.gallons);

  const attention: AttentionItem[] = [];
  const unread = (
    [
      ['sales', sources.sales],
      ['payments', sources.money],
      ['claims', sources.claims],
      ['kasbon', sources.kasbon],
      ['agen', sources.agenIds],
      ['refunds', sources.refunds],
      ['pendingClaims', sources.pendingClaims],
      ['pendingKasbon', sources.pendingKasbon],
      ['courierDeposits', sources.courierDeposits],
    ] as const
  ).flatMap(([name, value]) => (value === null ? [name] : []));
  if (unread.length > 0) attention.push({ code: 'SOURCE_UNREADABLE', detail: unread.join(', ') });

  const cancelled = notas?.filter((n) => n.status === 'CANCELLED').length ?? 0;
  if (cancelled > 0) attention.push({ code: 'NOTAS_CANCELLED', count: cancelled });
  const voided = notas?.filter((n) => n.status === 'VOIDED').length ?? 0;
  if (voided > 0) attention.push({ code: 'NOTAS_VOIDED', count: voided });
  // A sale still being prepared or on its way when the sheet is read. It is counted, and so is
  // its ongkir; whoever closes the day sees that the goods or the money may still be out.
  const unfinished = live?.filter((n) => n.status !== 'DELIVERED' && n.status !== 'COMPLETED') ?? [];
  if (unfinished.length > 0) {
    attention.push({
      code: 'NOTAS_NOT_FINISHED',
      count: unfinished.length,
      amountIdr: sum(unfinished, (n) => n.totalIdr),
    });
  }
  if (sources.refunds && sources.refunds.length > 0) {
    attention.push({
      code: 'REFUNDS',
      count: sources.refunds.length,
      amountIdr: sum(sources.refunds, (r) => r.refundedIdr),
    });
  }
  for (const [code, pending] of [
    ['PENDING_CLAIMS', sources.pendingClaims],
    ['PENDING_KASBON', sources.pendingKasbon],
  ] as const) {
    if (!pending || (pending.items.length === 0 && !pending.truncated)) continue;
    attention.push({
      code,
      count: pending.items.length,
      amountIdr: sum(pending.items as readonly { amountIdr: number }[], (p) => p.amountIdr),
      // The list was cut: more are waiting than these.
      ...(pending.truncated ? { detail: 'more' } : {}),
    });
  }
  const feeNoCourier = live?.filter((n) => n.deliveryFeeIdr > 0 && !n.driverId) ?? [];
  if (feeNoCourier.length > 0) {
    attention.push({
      code: 'FEE_WITHOUT_COURIER',
      count: feeNoCourier.length,
      amountIdr: sum(feeNoCourier, (n) => n.deliveryFeeIdr),
    });
  }
  if (sales && sales.adjustmentIdr !== 0) {
    attention.push({ code: 'SALES_DO_NOT_ADD_UP', amountIdr: sales.adjustmentIdr });
  }
  if (depositedIdr === null) attention.push({ code: 'DEPOSIT_NOT_ENTERED' });
  if (differenceIdr !== null && differenceIdr !== 0) {
    attention.push({ code: 'CASH_DIFFERENCE', amountIdr: differenceIdr });
  }
  if (m && !reading) attention.push({ code: 'METER_NOT_READ' });
  if (reading && reading.closingM3 === null) attention.push({ code: 'METER_NOT_CLOSED' });
  if (m && reading && m.overTolerance) {
    attention.push({
      code: 'METER_OVER_TOLERANCE',
      ...(m.varianceGallons !== null ? { count: m.varianceGallons } : {}),
    });
  }
  for (const row of stock) {
    if (row.differenceQty !== null && row.differenceQty !== 0) {
      attention.push({ code: 'STOCK_DIFFERENCE', detail: row.item, count: row.differenceQty });
    }
  }
  const uncounted = stock.filter((row) => row.countedQty === null).map((row) => row.item);
  if (uncounted.length > 0) attention.push({ code: 'STOCK_NOT_COUNTED', detail: uncounted.join(', ') });
  const oldOpening = stock
    .filter((row) => row.openingDate !== null && row.openingDate !== dayBefore(date))
    .map((row) => row.item);
  if (oldOpening.length > 0) attention.push({ code: 'STOCK_OPENING_OLD', detail: oldOpening.join(', ') });
  // A transfer rung as cash looks exactly like this: sales, and not one payment that is not cash.
  if (live && live.length > 0 && moneyIn && moneyIn.nonCashIdr === 0) {
    attention.push({ code: 'NO_NONCASH_PAYMENTS' });
  }

  return {
    version: 1,
    depotId,
    depotName: sources.depotName,
    date,
    summary: {
      gallonsSold,
      revenueIdr: live ? sum(live, (n) => n.totalIdr) : null,
      cashToDepositIdr: expectedIdr,
      depositedCashIdr: depositedIdr,
      cashDifferenceIdr: differenceIdr,
      meterVarianceGallons: meter?.varianceGallons ?? null,
    },
    meter,
    sales,
    notas: notas ? notaRows(notas, agen, methodsBy) : null,
    cashiers: live ? cashierRows(live, money) : null,
    couriers: notas ? courierRows(notas, money, sources.courierDeposits, sources.names) : null,
    moneyIn,
    moneyOut,
    deposit: {
      cashInIdr: cashDay.cashIn?.totalIdr ?? null,
      outIdr: cashDay.out?.totalIdr ?? null,
      expectedIdr,
      depositedIdr,
      differenceIdr,
    },
    gallons: sources.gallons,
    stock,
    attention,
    note: inputs?.note ?? null,
  };
}
