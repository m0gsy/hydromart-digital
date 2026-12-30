import { Inject, Injectable, Logger, Optional, UnprocessableEntityException } from '@nestjs/common';
import {
  addLocalDays,
  addLocalMonths,
  dayStartUtc,
  labelWithoutPhone,
  localDayKey,
  localHour,
} from '@hydromart/platform';

import { ANONYMOUS_CUSTOMER_ID } from '../../domain/anonymous';
import { ORDER_STATUS_LABEL, OrderStatus } from '../../domain/order-status';
import {
  CashierSales,
  CustomerSales,
  DepotSales,
  DepotRating,
  DepotOrderDay,
  DepotRefund,
  DepotSalesSummary,
  DepotShipping,
  OrderRecord,
  OrderRepository,
  ProductRevenue,
  RefillSplit,
  ReportRange,
  SalesBucket,
  StatusSummaryRaw,
  RecentActivityRow,
} from '../ports/order.repository';
import { depotDailyPdf } from './depot-daily-pdf';
import { revenueExportPdf, type RevenueExportPdfInput } from './revenue-export-pdf';
import { AccountNamesPort } from '../ports/account-names.port';
import { DepotDirectoryPort } from '../ports/depot-directory.port';
import { NotificationPort } from '../ports/notification.port';
import { PaymentCashPort } from '../ports/payment-cash.port';
import { DeliverySlaPort } from '../ports/delivery-sla.port';
import { SalesImportService } from './sales-import.service';
import {
  DepotGovernanceFigures,
  DepotCostBreakdown,
  DepotCostsPort,
} from '../ports/depot-costs.port';
import { OrderConfigService } from '../../config/order-config.service';
import { ORDER_TOKENS } from '../tokens';

/**
 * One depot-SOP sales broadcast round (J7).
 *
 * `skipped` and `failed` were one number. A depot with no phone on file and a depot whose
 * gallon query threw both landed in `skipped`, so the twice-daily report could reach
 * nobody at all and answer with a body that reads like an ordinary quiet round — which
 * `sweep.sh` then wrote the scheduler heartbeat for.
 */
/**
 * The shape every scheduled-report dataset beyond the original revenue three is exchanged in
 * (admin-service reads it). Rows are arrays aligned to `columns`; `date` cells are ISO
 * strings, `money` is whole rupiah, `percent` is 0–100.
 */
export interface ReportTable {
  columns: { key: string; label: string; type: 'text' | 'int' | 'money' | 'date' | 'percent' }[];
  rows: (string | number | null)[][];
  truncated: boolean;
}

export interface DailySalesBroadcastResult {
  attempted: number;
  /** Depots with no number to send to — a configuration gap, not a failure. */
  skipped: number;
  /** Depots whose update threw on the way out. */
  failed: number;
  ok: boolean;
}

export interface ReportRangeView {
  from: string | null;
  to: string | null;
}

export interface SalesReport extends ReportRangeView {
  granularity: 'daily' | 'monthly';
  buckets: SalesBucket[];
}

/**
 * Order health for the insight dashboard. Definitions, because the numbers are only as honest
 * as what they count:
 * - `orders` / `revenue`: every order that is neither CANCELLED nor VOIDED, by the day it was
 *   PLACED, gross of refunds, unpaid ones and delivery fees included. Same as the sales series.
 * - `cancelRate`: cancelled / (orders + cancelled). A VOIDED sale is a cashier's undo at the
 *   till, not a customer cancelling, so it is in neither number. `null` with nothing placed.
 * - `refundRate`: refunded sales / sales. `null` with no sales.
 * - `live`: orders in flight RIGHT NOW whatever day they were placed; the window does not apply.
 *   `unrouted` is the part with no courier yet (CONFIRMED, PREPARING).
 */
export interface StatusSummaryReport extends ReportRangeView {
  window: {
    orders: number;
    revenue: number;
    aov: number | null;
    cancelled: number;
    voided: number;
    completed: number;
    walkIn: number;
    app: number;
    refundedOrders: number;
    refundedAmount: number;
    cancelRate: number | null;
    refundRate: number | null;
    /** Every status, zero when absent, so the shape never changes. */
    byStatus: Record<string, number>;
  };
  live: {
    inProgress: number;
    unrouted: number;
    byStatus: Record<string, number>;
  };
}

/**
 * When orders come in, and where they go. Sales only (neither cancelled nor voided), by the day
 * and hour they were PLACED in the business zone.
 * - `heat[weekday][hour]`: orders, `weekday` 0 = Monday .. 6 = Sunday, always 7 x 24.
 * - `byWeekday`: the same seven days with their revenue.
 * - `byArea`: the ten delivery cities with the most orders, then `otherAreas` for the rest.
 *   An area is the order's delivery city as typed; an order with none is in no area, so the
 *   areas can add up to fewer than `orders`.
 */
export interface TimeAreaReport extends ReportRangeView {
  orders: number;
  revenue: number;
  heat: number[][];
  byWeekday: { weekday: number; orders: number; revenue: number }[];
  byArea: { area: string; orders: number; revenue: number }[];
  otherAreas: { areas: number; orders: number; revenue: number } | null;
}

/** One line of the feed: where an order stands, never who it is for. */
export interface RecentActivityReport {
  items: (Omit<RecentActivityRow, 'updatedAt'> & { updatedAt: string })[];
}

const TOP_AREAS = 10;
const MAX_ACTIVITY = 50;

/** Statuses an order passes through before it is delivered; the keys of `live.byStatus`. */
const IN_FLIGHT_STATUSES = [
  OrderStatus.CREATED,
  OrderStatus.CONFIRMED,
  OrderStatus.PREPARING,
  OrderStatus.DRIVER_ASSIGNED,
  OrderStatus.PICKED_UP,
  OrderStatus.ON_DELIVERY,
];
/** Accepted, but no courier assigned yet. */
const UNROUTED_STATUSES = [OrderStatus.CONFIRMED, OrderStatus.PREPARING];
/** Not sales: an order that never happened, and a sale undone at the till. */
const NOT_A_SALE = [OrderStatus.CANCELLED, OrderStatus.VOIDED];

export interface RevenueByProductReport extends ReportRangeView {
  /** Always 'product' — order-service has no category column (see revenueByProduct). */
  grouping: 'product';
  items: (ProductRevenue & { share: number })[];
}

export interface RetentionCohortRow {
  /** Cohort's first-order month, 'YYYY-MM'. */
  label: string;
  cohortSize: number;
  /** Retention ratio 0..1 for month 0, 1, 2, … since the cohort month. */
  cells: number[];
}

export interface RetentionCohortReport extends ReportRangeView {
  rows: RetentionCohortRow[];
}

export interface CustomerSummary {
  customerId: string;
  orderCount: number;
  revenue: number;
  firstOrderAt: string | null;
  lastOrderAt: string | null;
  recentOrders: {
    id: string;
    orderNumber: string;
    status: string;
    total: number;
    createdAt: string;
  }[];
}

/** One depot's customer ratings aggregate for the ratings screen (design 14b). */
export interface DepotRatingsReport extends ReportRangeView {
  depotId: string;
  average: number | null;
  count: number;
  distribution: Record<'1' | '2' | '3' | '4' | '5', number>;
  recent: {
    orderId: string;
    customerId: string;
    customerName: string;
    stars: number;
    comment: string | null;
    createdAt: string;
  }[];
}

/** One courier's line in the depot daily report (design 2d). */
export interface DepotCourierDaily {
  name: string;
  completed: number;
  failed: number;
  /** Null when payment-service could not be read — not 0, which would read as "collected nothing". */
  codIdr: number | null;
}

/** One hour of the business day (0..23, business time zone) in a depot report. */
export interface HourBucket {
  hour: number;
  orders: number;
  revenueIdr: number;
}

/**
 * One cashier's counter sales in the depot daily report. `cashierId` null is the "not
 * recorded" line — counter sales rung before the order carried a cashier — kept as its own
 * row so the table still adds up to the day's counter total.
 */
export interface CashierDaily {
  cashierId: string | null;
  label: string | null;
  orders: number;
  revenueIdr: number;
  /**
   * Buyers this cashier sold to for the first time today. The same count the counter's daily
   * first-order ceiling enforces, so what the owner reads is what the cap acted on.
   */
  newBuyers: number;
}

/**
 * One order on the daily export. Cancelled rows are carried and flagged rather than
 * filtered: a file that quietly omits them cannot be reconciled against the till.
 */
export interface DepotDailyRow {
  orderNumber: string;
  createdAt: string;
  status: string;
  cancelled: boolean;
  recipientName: string;
  driverName: string | null;
  gallons: number;
  subtotalIdr: number;
  deliveryFeeIdr: number;
  discountIdr: number;
  totalIdr: number;
  isWalkIn: boolean;
  /** Collected at the depot ("ambil sendiri" or a counter pick-up): no courier, no delivery fee. */
  isPickup: boolean;
}

/** One nota of the closing report's sales side, cancelled and voided ones included and marked. */
export interface ClosingNota {
  id: string;
  orderNumber: string;
  createdAt: string;
  status: string;
  /** The daily report's rule: not CANCELLED, not VOIDED. */
  countsAsSale: boolean;
  voidReason: string | null;
  isWalkIn: boolean;
  isPickup: boolean;
  customerId: string;
  recipientName: string;
  cashierId: string | null;
  /** The cashier's account name; "Kasir tanpa nama" when it cannot be read; null with no cashier. */
  cashierName: string | null;
  driverId: string | null;
  driverName: string | null;
  subtotalIdr: number;
  deliveryFeeIdr: number;
  discountIdr: number;
  totalIdr: number;
  items: {
    productName: string;
    unitPriceIdr: number;
    quantity: number;
    lineTotalIdr: number;
    isGallon: boolean;
  }[];
}

/** One depot's day of notas, for depot-service's closing report. */
export interface ClosingSales {
  depotId: string;
  /** The reported day, 'YYYY-MM-DD' in the business zone. */
  date: string;
  notas: ClosingNota[];
  /** True past CLOSING_NOTA_CAP notas: the caller treats the read as failed, never as a whole day. */
  truncated: boolean;
}

/** Depot Operator "Laporan harian" composite (design cell 2d). */
export interface DepotDailyReport {
  depotId: string;
  /** The reported day, 'YYYY-MM-DD' (UTC). */
  date: string;
  orders: number;
  revenueIdr: number;
  gallonsDelivered: number;
  // null (not 0) when the owning service could not be read. Consistent with ARCH-1: emit
  // null so the FE renders "—" rather than a fabricated zero that reads as a measurement.
  gallonsReturned: number | null;
  gallonsDamaged: number | null;
  /** Cash the couriers collected on the day's DELIVERY orders. Excludes counter sales. */
  codCollectedIdr: number | null;
  /** Counter cash payment-service booked against this depot in the same window. */
  cashInDrawerIdr: number | null;
  failedDeliveries: number;
  perCourier: DepotCourierDaily[];
  /** All 24 hours, empty ones included as zeros — the screen draws a fixed axis. */
  byHour: HourBucket[];
  /** Counter sales by the cashier who rang them, biggest first. Empty when nobody sold at the till. */
  perCashier: CashierDaily[];
  /** #27: the day's counter sales, split by whether an empty galon came back at the till. */
  refillSplit: RefillSplit;
}

/** One depot's row in the cross-depot comparison (design 14d compare). */
export interface DepotCompareRow {
  depotId: string;
  orders: number;
  revenueIdr: number;
  /** On-time share, 0..100 with one decimal. Null when delivery-service could not be read. */
  slaPct: number | null;
  /** Gallons that came back damaged in the window (depot-service). Null when unreadable. */
  wastageGallons: number | null;
  /** Revenue − goods − payroll − till. Null the moment any term is missing. */
  netProfitIdr: number | null;
}

/**
 * Cross-depot comparison over a window (design 14d).
 *
 * The three columns beyond orders/revenue used to be `value: () => null` in the CLIENT,
 * with a comment saying order-service could not join them. It still cannot — so it asks
 * the three services that own them, per depot, the same way the monthly review does. A
 * comparison screen where three of five rows are permanently "—" is a screen nobody opens.
 */
export interface DepotCompareReport extends ReportRangeView {
  /** False when the caller lacks payrollRead: payroll and every figure net of it are null. */
  payVisible: boolean;
  depots: DepotCompareRow[];
}

/**
 * Depot "Tinjauan ops bulanan" composite for the monthly review screen. orders/revenue/
 * activeCustomers are real order-service figures; SLA is read from delivery-service and
 * netProfit is still null (see the field); topCourier is derived from the order's own
 * driverName (delivered count, no rating).
 */
export interface DepotMonthlyReport {
  /** False when the caller lacks payrollRead: payroll and every figure net of it are null. */
  payVisible: boolean;
  depotId: string;
  /** Reported month, 'YYYY-MM'. */
  month: string;
  orders: number;
  /** Booked: what customers were charged on orders that count as sales (before refunds). */
  revenueIdr: number;
  /** ORD-08: money refunded on those same orders. */
  refundedIdr: number;
  /** ORD-08: `revenueIdr - refundedIdr` - the figure the profit below is computed from. */
  netRevenueIdr: number;
  /** Distinct customers with a non-cancelled order in the month. */
  activeCustomers: number;
  /**
   * Arus kas bersih (flow plan 5a, owner decision 2026-11-17): what the month's books took in
   * and paid out — (revenue − refunded) − purchases received − net payroll − cash-book outflows,
   * whole rupiah. It is NOT laba bersih: that is `netProfit` (@hydromart/platform), served by
   * dashboard-service's monthly P&L, and the monthly review shows the two side by side.
   *
   * **Null when ANY input is missing**, never a partial subtraction: a figure computed from
   * a payroll nobody could fetch is not a small error, it is the wrong number with a
   * confident face. `profitBreakdown` carries the terms so the screen can show the
   * arithmetic rather than assert a conclusion.
   */
  netCashFlowIdr: number | null;
  /**
   * DEPRECATED — the same number as netCashFlowIdr under its old name. The Ops app's monthly
   * review as installed (≤ mobile-v1.15.0) reads it and calls it "Laba bersih"; drop it once
   * mobile-v1.16.0 is the oldest app in use.
   */
  netProfitIdr: number | null;
  /**
   * The terms behind `netCashFlowIdr`, each null when its owning service could not be read.
   *
   * Present even when the net is null — knowing WHICH half failed is what turns "—" from a
   * dead end into something an operator can chase. `cogsIdr` is purchases received in the
   * month, not accrual cost of goods sold: the catalog has no per-unit cost price, and the
   * screen labels it as such rather than implying an accounting nobody performed.
   */
  profitBreakdown: DepotCostBreakdown & { revenueIdr: number };
  /**
   * On-time delivery share for the month, 0..100 with one decimal. Null when
   * delivery-service could not be read, or when nothing was delivered — a rate of 0 there
   * would describe a depot in crisis rather than a quiet month.
   */
  slaPct: number | null;
  // Depot SOP: the monthly review is read in GALLONS, against last month.
  /** Gallons delivered this month. */
  gallons: number;
  /** The same figure for the month before, which is what the SOP compares against. */
  prevGallons: number;
  /** gallons − prevGallons; negative when the depot sold less. */
  gallonsDelta: number;
  /** Percent change vs last month, or null when last month was 0 (no denominator). */
  growthPct: number | null;
  /** Gallons per elapsed day of the month — not per 30, which flatters a short month. */
  avgGallonsPerDay: number;
  topCourier?: { name: string; delivered: number };
  /**
   * The governance panel: approvals reviewed, stock-count variance, settlement variance.
   *
   * NULL means depot-service could not be read — not a clean month. The three used to be
   * literal '—' strings in the client, which is indistinguishable from a depot that never
   * closed its books.
   */
  governance: DepotGovernanceFigures | null;
}

/** Depot Operator "Laporan mingguan" composite (design cell 7d). */
export interface DepotWeeklyReport {
  depotId: string;
  from: string;
  to: string;
  orders: number;
  revenueIdr: number;
  avgPerDayIdr: number;
  revenueByDay: { day: string; revenueIdr: number }[];
  /** The window's orders by hour of day — when the depot is busy, not which day. */
  byHour: HourBucket[];
  topProducts: { label: string; qty: number }[];
  topCourier?: { name: string; delivered: number; rating?: number };
}

/** One reseller's monthly rollup (design: reseller achievement). All figures are gallons. */
export interface ResellerRollupRow {
  customerId: string;
  /**
   * J12: every delivered gallon this agen took, wherever it was fulfilled.
   *
   * This used to be the home depot's share only, and was then measured against
   * `monthlyTargetQty` — which is the AGEN's target, not the depot's. An agen who bought
   * from a sibling depot because home was out of stock had that volume disappear from
   * their own attainment and was told they were under.
   */
  volumeQty: number;
  /** The home depot's own share of the above. The depot still needs to know what it sold. */
  volumeAtDepotQty: number;
  prevVolumeQty: number;
  orderCount: number;
  lastOrderAt: string | null;
}

export interface ResellerRollupReport {
  depotId: string;
  /** Reported month, 'YYYY-MM'. */
  month: string;
  rows: ResellerRollupRow[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Gallon count off the line's snapshotted `isGallon` flag. Previously a /galon/i
 * test over the unit label and product name — the flag makes the answer stable
 * against catalog copy edits, and identical for historical rows (backfilled with
 * the union of both old predicates in 20260802120000_meter_reading).
 */
export function gallonQty(order: OrderRecord): number {
  return order.items.reduce((s, i) => s + (i.isGallon ? i.quantity : 0), 0);
}
// Exported so the meter reconciliation counts a day exactly the way depotDaily does.
// Two copies of "what counts as delivered" would drift, and the whole point of the
// reconciliation is that its sales side matches the daily report's.
export const isDelivered = (s: OrderStatus): boolean =>
  s === OrderStatus.DELIVERED || s === OrderStatus.COMPLETED;

/** Whole rupiah with Indonesian grouping, for a message a person reads: "Rp1.250.000". */
const rupiah = (amount: number): string => `Rp${Math.round(amount).toLocaleString('id-ID')}`;
/** What a figure that could not be read is called in a message — not a zero. */
const UNREADABLE = '—';

/**
 * Whether an order is part of what the depot actually sold.
 *
 * CANCELLED never happened; VOIDED is a counter sale reversed at the till with the money
 * handed back. The repository's own aggregates already exclude both (H-14) — these composites
 * fetch the raw rows and filter them here, and filtered only CANCELLED, so a reversed sale
 * still counted as an order and as revenue.
 */
const countsAsSale = (s: OrderStatus): boolean =>
  s !== OrderStatus.CANCELLED && s !== OrderStatus.VOIDED;

/** Sales/customer/depot aggregates over the order book (PRD Module 13, FR-095..098). */
@Injectable()
export class ReportService {
  /**
   * PLP-13: which of these orders still count as sales. The network P&L subtracts refunds
   * from revenue, and revenue already leaves out CANCELLED and VOIDED orders; the dashboard
   * asks here so it subtracts only the refunds of orders that are in the revenue figure.
   */
  async countingOrderIds(ids: readonly string[]): Promise<string[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    return this.orders.findCountingIds(unique);
  }

  private static readonly MAX_LIMIT = 100;
  /**
   * Ceiling on one segment resolution. A broadcast audience is a list of people, not a
   * report page, so this is sized for a real campaign rather than a screen — but it is
   * still a ceiling, because "every customer we have ever had" must not arrive as one
   * response body. Crossing it is reported, never silently trimmed.
   */
  private static readonly MAX_SEGMENT_CUSTOMERS = 5000;
  /**
   * Rows per scheduled export. A report is a spreadsheet somebody reads, not a data dump —
   * and the aggregates behind it are already top-N, so this is the N.
   */
  private static readonly EXPORT_ROWS = 100;
  /** Rows per `report-table` export, and ids per payment-service cash lookup. */
  private static readonly TABLE_ROWS = 5000;
  private static readonly CASH_BATCH = 500;
  /** The words depot-service and hr-service already use for a depot they cannot name. */
  private static readonly DEPOT_UNNAMED = 'Depot (nama tidak terbaca)';
  private readonly logger = new Logger(ReportService.name);

  constructor(
    @Inject(ORDER_TOKENS.OrderRepository) private readonly orders: OrderRepository,
    private readonly config: OrderConfigService,
    // Optional so every existing test double that builds a ReportService with two args
    // keeps compiling; the broadcast simply does nothing without them.
    @Optional()
    @Inject(ORDER_TOKENS.DepotDirectory)
    private readonly depotDirectory?: DepotDirectoryPort,
    @Optional()
    @Inject(ORDER_TOKENS.Notification)
    private readonly notifications?: NotificationPort,
    @Optional()
    @Inject(ORDER_TOKENS.PaymentCash)
    private readonly paymentCash?: PaymentCashPort,
    @Optional()
    @Inject(ORDER_TOKENS.DeliverySla)
    private readonly deliverySla?: DeliverySlaPort,
    @Optional()
    @Inject(ORDER_TOKENS.DepotCosts)
    private readonly depotCosts?: DepotCostsPort,
    /**
     * Owner decision, 2026-10-02: imported pre-Hydromart history counts toward revenue-by-
     * depot/product. Optional for the same reason as every other port above — a test double
     * built with fewer args just sees live-only totals, not a crash.
     */
    @Optional()
    private readonly salesImport?: SalesImportService,
    // The cashier's name on the day report. Optional: without it the stored label is shown.
    @Optional()
    @Inject(ORDER_TOKENS.AccountNames)
    private readonly accountNames?: AccountNamesPort,
  ) {}

  async sales(
    granularity: 'daily' | 'monthly',
    range: ReportRange,
    depotIds?: readonly string[],
  ): Promise<SalesReport> {
    const buckets = await this.orders.salesSeries(
      granularity,
      range,
      this.config.businessTimeZone,
      depotIds,
    );
    return { granularity, ...ReportService.rangeView(range), buckets };
  }

  async topCustomers(
    range: ReportRange,
    limit: number,
    depotIds?: readonly string[],
  ): Promise<ReportRangeView & { items: CustomerSales[] }> {
    const items = await this.orders.topCustomers(range, ReportService.clampLimit(limit), depotIds);
    return { ...ReportService.rangeView(range), items };
  }

  /**
   * Owner decision, 2026-10-02: a depot's imported pre-Hydromart history counts toward its
   * revenue here, merged by exact depotId (unambiguous — unlike the product merge below).
   * `commissionBase` on a merged row is left at the LIVE figure only: nothing pays a
   * franchise owner commission from this field (see the DepotSales doc), but a report that
   * implied a commission base for a sale made before the owner's agreement existed would be
   * the wrong kind of honest.
   */
  async topDepots(
    range: ReportRange,
    limit: number,
    depotIds?: readonly string[],
  ): Promise<ReportRangeView & { items: DepotSales[] }> {
    const items = await this.orders.topDepots(range, ReportService.clampLimit(limit), depotIds);
    const merged = await this.mergeHistoricalDepots(items, range, depotIds);
    return { ...ReportService.rangeView(range), items: merged };
  }

  private async mergeHistoricalDepots(
    items: DepotSales[],
    range: ReportRange,
    depotIds?: readonly string[],
  ): Promise<DepotSales[]> {
    if (!this.salesImport) return items;
    const historical = await this.salesImport.sumByDepot(range.from, range.to);
    const scoped = depotIds ? historical.filter((h) => depotIds.includes(h.depotId)) : historical;
    if (scoped.length === 0) return items;
    const byDepot = new Map(items.map((i) => [i.depotId, { ...i }]));
    for (const h of scoped) {
      const existing = byDepot.get(h.depotId);
      if (existing) {
        existing.orderCount += h.orders;
        existing.revenue += h.revenue;
      } else {
        byDepot.set(h.depotId, {
          depotId: h.depotId,
          orderCount: h.orders,
          revenue: h.revenue,
          commissionBase: 0,
        });
      }
    }
    return [...byDepot.values()].sort((a, b) => b.revenue - a.revenue);
  }

  async shippingByDepot(
    range: ReportRange,
    depotIds?: readonly string[],
  ): Promise<ReportRangeView & { items: DepotShipping[] }> {
    const items = await this.orders.shippingByDepot(range, depotIds);
    return { ...ReportService.rangeView(range), items };
  }

  /**
   * HD-6 H2: per-depot sales for the AI read API. The depot list is the caller's whole scope, so
   * it is bounded by that and not by a top-N cap; imported history is not read (it has no depot).
   */
  async depotSalesSummary(
    range: { from: Date; to: Date },
    depotIds: readonly string[],
  ): Promise<{ items: DepotSalesSummary[] }> {
    return { items: await this.orders.depotSalesSummary(range, depotIds) };
  }

  /** HD-AK1b: each depot's first and last counted order per business-zone day, for the AI read API's D-01. */
  async depotOrderDays(
    range: { from: Date; to: Date },
    depotIds: readonly string[],
  ): Promise<{ items: DepotOrderDay[] }> {
    return { items: await this.orders.depotOrderDays(range, depotIds, this.config.businessTimeZone) };
  }

  async refundsByDepot(
    range: ReportRange,
    depotIds?: readonly string[],
  ): Promise<ReportRangeView & { items: DepotRefund[] }> {
    const items = await this.orders.refundsByDepot(range, depotIds);
    return { ...ReportService.rangeView(range), items };
  }

  /** Order health for the insight dashboard; see {@link StatusSummaryReport} for the definitions. */
  async statusSummary(
    range: ReportRange,
    depotIds?: readonly string[],
  ): Promise<StatusSummaryReport> {
    const raw: StatusSummaryRaw = await this.orders.statusSummary(range, depotIds);
    const inWindow = (status: string): number =>
      raw.window.byStatus.filter((r) => r.status === status).reduce((n, r) => n + r.count, 0);
    const inFlight = (status: string): number =>
      raw.live.byStatus.filter((r) => r.status === status).reduce((n, r) => n + r.count, 0);
    const inFlightPickup = (status: string): number =>
      raw.live.pickupByStatus.filter((r) => r.status === status).reduce((n, r) => n + r.count, 0);

    const windowByStatus = Object.fromEntries(
      Object.values(OrderStatus).map((s) => [s, inWindow(s)]),
    );
    const sales = raw.window.byStatus.filter((r) => !NOT_A_SALE.includes(r.status as OrderStatus));
    const orders = sales.reduce((n, r) => n + r.count, 0);
    const revenue = sales.reduce((n, r) => n + r.revenue, 0);
    const cancelled = inWindow(OrderStatus.CANCELLED);
    const placed = orders + cancelled;
    const liveByStatus = Object.fromEntries(IN_FLIGHT_STATUSES.map((s) => [s, inFlight(s)]));

    return {
      ...ReportService.rangeView(range),
      window: {
        orders,
        revenue,
        // Whole rupiah: there is no smaller unit to report.
        aov: orders > 0 ? Math.round(revenue / orders) : null,
        cancelled,
        voided: inWindow(OrderStatus.VOIDED),
        completed: inWindow(OrderStatus.COMPLETED),
        walkIn: raw.window.channel.walkIn,
        app: raw.window.channel.app,
        refundedOrders: raw.window.refunds.orders,
        refundedAmount: raw.window.refunds.amount,
        cancelRate: placed > 0 ? cancelled / placed : null,
        refundRate: orders > 0 ? raw.window.refunds.orders / orders : null,
        byStatus: windowByStatus,
      },
      live: {
        inProgress: IN_FLIGHT_STATUSES.reduce((n, s) => n + inFlight(s), 0),
        // "Accepted, no courier yet": an "ambil sendiri" order sits in CONFIRMED until the customer
        // arrives and no courier is coming for it, so it is not waiting to be routed.
        unrouted: UNROUTED_STATUSES.reduce((n, s) => n + inFlight(s) - inFlightPickup(s), 0),
        byStatus: liveByStatus,
      },
    };
  }

  /** When orders come in and where they go; see {@link TimeAreaReport} for the definitions. */
  async timeArea(
    range: ReportRange,
    depotIds?: readonly string[],
    topAreas: number = TOP_AREAS,
  ): Promise<TimeAreaReport> {
    const raw = await this.orders.timeArea(range, this.config.businessTimeZone, depotIds);
    const heat = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
    const byWeekday = Array.from({ length: 7 }, (_, weekday) => ({
      weekday,
      orders: 0,
      revenue: 0,
    }));
    for (const cell of raw.heat) {
      const day = cell.weekday - 1;
      if (day < 0 || day > 6 || cell.hour < 0 || cell.hour > 23) continue;
      heat[day]![cell.hour]! += cell.orders;
      byWeekday[day]!.orders += cell.orders;
      byWeekday[day]!.revenue += cell.revenue;
    }
    const orders = byWeekday.reduce((n, d) => n + d.orders, 0);
    const revenue = byWeekday.reduce((n, d) => n + d.revenue, 0);
    const rest = raw.areas.slice(topAreas);
    return {
      ...ReportService.rangeView(range),
      orders,
      revenue,
      heat,
      byWeekday,
      byArea: raw.areas.slice(0, topAreas),
      otherAreas:
        rest.length === 0
          ? null
          : {
              areas: rest.length,
              orders: rest.reduce((n, a) => n + a.orders, 0),
              revenue: rest.reduce((n, a) => n + a.revenue, 0),
            },
    };
  }

  /**
   * HD-6 H2: the whole per-product and per-city breakdowns of a window, for the AI read API, which
   * merges several windows before it ranks, so a top-N cut here would drop items the merge needs.
   * Refused (422) past MAX_FULL_ROWS rows rather than cut short.
   */
  static readonly MAX_FULL_ROWS = 2000;

  async productRevenueAll(range: ReportRange, depotIds: readonly string[]): Promise<{ items: ProductRevenue[] }> {
    const items = await this.orders.revenueByProduct(range, ReportService.MAX_FULL_ROWS + 1, depotIds);
    if (items.length > ReportService.MAX_FULL_ROWS) throw new UnprocessableEntityException('Terlalu banyak produk pada rentang ini.');
    return { items };
  }

  async timeAreaAll(range: ReportRange, depotIds: readonly string[]): Promise<TimeAreaReport> {
    const report = await this.timeArea(range, depotIds, Number.POSITIVE_INFINITY);
    if (report.byArea.length > ReportService.MAX_FULL_ROWS) throw new UnprocessableEntityException('Terlalu banyak kota pada rentang ini.');
    return report;
  }

  /** The orders touched most recently, for the dashboard's feed. */
  async recentActivity(limit: number, depotIds?: readonly string[]): Promise<RecentActivityReport> {
    const rows = await this.orders.recentActivity(
      Math.min(MAX_ACTIVITY, Math.max(1, Math.floor(limit))),
      depotIds,
    );
    return { items: rows.map((r) => ({ ...r, updatedAt: r.updatedAt.toISOString() })) };
  }

  async ratingByDepot(
    range: ReportRange,
    depotIds?: readonly string[],
  ): Promise<ReportRangeView & { items: DepotRating[] }> {
    const items = await this.orders.ratingByDepot(range, depotIds);
    return { ...ReportService.rangeView(range), items };
  }

  /**
   * One depot's customer ratings for the ratings screen (design 14b): average, review
   * count, star distribution, and recent review cards — all real order-review data.
   */
  async depotRatings(depotId: string, range: ReportRange): Promise<DepotRatingsReport> {
    const d = await this.orders.depotRatings(depotId, range);
    return {
      depotId,
      ...ReportService.rangeView(range),
      average: d.average === null ? null : Math.round(d.average * 10) / 10,
      count: d.count,
      distribution: d.distribution,
      recent: d.recent.map((r) => ({
        orderId: r.orderId,
        customerId: r.customerId,
        customerName: r.customerName,
        stars: r.stars,
        comment: r.comment,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  /**
   * Owner decision, 2026-10-02: imported pre-Hydromart history counts here too, merged by
   * case-insensitive label match against the live catalogue's `productName` — the historical
   * row carries free text, never a real `productId`, since the old catalogue rarely maps
   * 1:1 onto this one. A label with no live match becomes its own row with `productId: ''`,
   * which is not a real id and never resolves to a product page; it is a display label only.
   */
  async revenueByProduct(
    range: ReportRange,
    limit: number,
    depotIds?: readonly string[],
  ): Promise<RevenueByProductReport> {
    const items = await this.orders.revenueByProduct(
      range,
      ReportService.clampLimit(limit),
      depotIds,
    );
    // Imported history is keyed by a free-text product label and carries no depot, so it cannot
    // be narrowed to a depot set. A depot-scoped report leaves it out rather than leaking the
    // whole network's history into one depot's numbers; head office (no scope) still gets it.
    const merged = depotIds ? items : await this.mergeHistoricalProducts(items, range);
    const total = merged.reduce((s, i) => s + i.revenue, 0);
    return {
      grouping: 'product',
      ...ReportService.rangeView(range),
      items: merged.map((i) => ({ ...i, share: total > 0 ? i.revenue / total : 0 })),
    };
  }

  private async mergeHistoricalProducts(
    items: ProductRevenue[],
    range: ReportRange,
  ): Promise<ProductRevenue[]> {
    if (!this.salesImport) return items;
    const historical = await this.salesImport.sumByProduct(range.from, range.to);
    if (historical.length === 0) return items;
    const byName = new Map(items.map((i) => [i.productName.trim().toLowerCase(), { ...i }]));
    for (const h of historical) {
      const key = h.productLabel.trim().toLowerCase();
      const existing = byName.get(key);
      if (existing) {
        existing.orderCount += h.orders;
        existing.revenue += h.revenue;
      } else {
        byName.set(key, {
          productId: '',
          productName: h.productLabel,
          orderCount: h.orders,
          revenue: h.revenue,
        });
      }
    }
    return [...byName.values()].sort((a, b) => b.revenue - a.revenue);
  }

  async retentionCohort(
    range: ReportRange,
    depotIds?: readonly string[],
  ): Promise<RetentionCohortReport> {
    const cells = await this.orders.retentionCohort(range, this.config.businessTimeZone, depotIds);
    const byCohort = new Map<string, Map<number, number>>();
    for (const c of cells) {
      const m = byCohort.get(c.cohort) ?? new Map<number, number>();
      m.set(c.monthIndex, c.customers);
      byCohort.set(c.cohort, m);
    }
    const rows: RetentionCohortRow[] = [...byCohort.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([label, m]) => {
        const size = m.get(0) ?? 0;
        const maxIndex = Math.max(...m.keys());
        const cellRatios: number[] = [];
        for (let i = 0; i <= maxIndex; i++) {
          cellRatios.push(size > 0 ? (m.get(i) ?? 0) / size : 0);
        }
        return { label, cohortSize: size, cells: cellRatios };
      });
    return { ...ReportService.rangeView(range), rows };
  }

  /**
   * Opt-in reachable audience for a broadcast (design 10d) — distinct customers with a
   * non-cancelled order, optionally scoped to one depot. Activity-based (every order has
   * a phone); it does NOT include registered customers who have never ordered.
   */
  async audienceReach(depotId?: string): Promise<{ depotId: string | null; count: number }> {
    const count = await this.orders.audienceReach(depotId);
    return { depotId: depotId ?? null, count };
  }

  /**
   * Live size of an activity-based segment (design 21d). Recency/frequency/depot are
   * resolved here; `tier` is loyalty-owned and not joinable, so the caller supplies only
   * the conditions this service can honour and badges `tier` itself.
   */
  async segmentEstimate(input: {
    recencyDays?: number;
    lapsedDays?: number;
    newWithinDays?: number;
    minOrders?: number;
    depotId?: string;
  }): Promise<{
    count: number;
    recencyDays: number | null;
    minOrders: number | null;
    depotId: string | null;
  }> {
    const daysAgo = (d: number): Date => new Date(Date.now() - d * 24 * 60 * 60 * 1000);
    const count = await this.orders.segmentEstimate({
      recencyCutoff: input.recencyDays != null ? daysAgo(input.recencyDays) : undefined,
      lapsedCutoff: input.lapsedDays != null ? daysAgo(input.lapsedDays) : undefined,
      firstOrderCutoff: input.newWithinDays != null ? daysAgo(input.newWithinDays) : undefined,
      minOrders: input.minOrders,
      depotId: input.depotId,
    });
    return {
      count,
      recencyDays: input.recencyDays ?? null,
      minOrders: input.minOrders ?? null,
      depotId: input.depotId ?? null,
    };
  }

  /**
   * The customers behind `segmentEstimate`, for crm to broadcast to. Same conditions, same
   * day arithmetic — the two are deliberately one code path apart so a screen cannot size
   * an audience one way and message a different one.
   *
   * `truncated` is the point of the cap: an audience larger than MAX_SEGMENT_CUSTOMERS is
   * reported as cut off rather than returned short, so the caller can refuse instead of
   * reaching part of a segment and calling it sent.
   */
  async segmentCustomers(
    input: {
      recencyDays?: number;
      lapsedDays?: number;
      newWithinDays?: number;
      minOrders?: number;
      depotId?: string;
    },
    limit = ReportService.MAX_SEGMENT_CUSTOMERS,
  ): Promise<{ customerIds: string[]; truncated: boolean }> {
    const daysAgo = (d: number): Date => new Date(Date.now() - d * 24 * 60 * 60 * 1000);
    const customerIds = await this.orders.segmentCustomerIds(
      {
        recencyCutoff: input.recencyDays != null ? daysAgo(input.recencyDays) : undefined,
        lapsedCutoff: input.lapsedDays != null ? daysAgo(input.lapsedDays) : undefined,
        firstOrderCutoff: input.newWithinDays != null ? daysAgo(input.newWithinDays) : undefined,
        minOrders: input.minOrders,
        depotId: input.depotId,
      },
      limit,
    );
    return { customerIds, truncated: customerIds.length >= limit };
  }

  /**
   * The rows behind a scheduled revenue report (design 15c), for admin-service's sweep.
   *
   * Same two aggregates the HQ export screen already draws, flattened to one label/orders/
   * revenue shape so a spreadsheet does not need to know which grouping produced it. Depot
   * rows are labelled with the depot's NAME when depot-service can be reached; a UUID in a
   * report somebody opens next quarter is not a label, but it is better than no report, so
   * the id is the fallback rather than a failure.
   */
  async exportRows(
    dataset: 'REVENUE_BY_DEPOT' | 'REVENUE_BY_PRODUCT',
    range: ReportRange,
  ): Promise<{
    rows: { key: string; label: string; orders: number; revenue: number }[];
    truncated: boolean;
  }> {
    /*
     * E-4: `truncated`, like `segmentCustomers` above already reports. EXPORT_ROWS is 100
     * and nothing said so: a network past its 100th depot handed finance a spreadsheet that
     * simply stopped, with no row, header or flag to say the rest existed. A short answer
     * and a cut-off answer look identical in a spreadsheet, and only one of them is a fact.
     */
    if (dataset === 'REVENUE_BY_PRODUCT') {
      const report = await this.revenueByProduct(range, ReportService.EXPORT_ROWS);
      return {
        rows: report.items.map((i) => ({
          // AAS-06: two products with the same name are two rows; the key is what a period comparison matches on.
          key: i.productId,
          label: i.productName,
          orders: i.orderCount,
          revenue: i.revenue,
        })),
        truncated: report.items.length >= ReportService.EXPORT_ROWS,
      };
    }
    const { items } = await this.topDepots(range, ReportService.EXPORT_ROWS);
    const contacts = (await this.depotDirectory?.listContacts()) ?? null;
    const names = new Map((contacts ?? []).map((d) => [d.id, d.name]));
    return {
      rows: items.map((i) => ({
        key: i.depotId,
        label: names.get(i.depotId) ?? i.depotId,
        orders: i.orderCount,
        revenue: i.revenue,
      })),
      truncated: items.length >= ReportService.EXPORT_ROWS,
    };
  }

  /**
   * The table behind a scheduled ORDERS_DETAIL / NEW_VS_REPEAT report, in the shared
   * `report-table` shape admin-service renders without knowing which dataset produced it.
   *
   * Capped like every export: one row past the cap is read to learn whether anything was cut,
   * and the caller is told rather than handed a spreadsheet that quietly stops.
   */
  async reportTable(
    dataset: 'ORDERS_DETAIL' | 'NEW_VS_REPEAT',
    range: ReportRange,
  ): Promise<ReportTable> {
    const cap = ReportService.TABLE_ROWS;
    const names = await this.depotNames();
    // A depot the directory could not name (deleted, or depot-service unreachable) reads as
    // words, never as its id: nobody reading an emailed sheet can do anything with a UUID.
    const depot = (id: string | null): string | null =>
      id ? (names.get(id) ?? ReportService.DEPOT_UNNAMED) : null;

    if (dataset === 'NEW_VS_REPEAT') {
      const rows = await this.orders.newVsRepeatByDepot(range, cap + 1);
      return {
        columns: [
          { key: 'depot', label: 'Depot', type: 'text' },
          { key: 'newCustomers', label: 'Pelanggan baru', type: 'int' },
          { key: 'repeatCustomers', label: 'Pelanggan repeat', type: 'int' },
          { key: 'orders', label: 'Pesanan', type: 'int' },
          { key: 'revenue', label: 'Pendapatan', type: 'money' },
          { key: 'repeatPct', label: 'Repeat (%)', type: 'percent' },
        ],
        rows: rows.slice(0, cap).map((r) => {
          const buyers = r.newCustomers + r.repeatCustomers;
          return [
            depot(r.depotId),
            r.newCustomers,
            r.repeatCustomers,
            r.orders,
            Math.round(r.revenue),
            buyers > 0 ? Math.round((r.repeatCustomers / buyers) * 1000) / 10 : 0,
          ];
        }),
        truncated: rows.length > cap,
      };
    }

    const fetched = await this.orders.ordersForTable(range, cap + 1);
    const shown = fetched.slice(0, cap);
    const cash = await this.cashPaidByOrder(shown.map((o) => o.id));
    // A label, not a name and not an id, on purpose: this table is emailed to whoever the
    // schedule lists, with no role check, and some roles may not see who a customer is. One
    // buyer keeps one number within a sheet, so repeat orders still read as one person; the
    // order number is the way back to the customer, through a screen that checks the reader.
    const buyerNumbers = new Map<string, number>();
    const buyer = (customerId: string): string => {
      if (customerId === ANONYMOUS_CUSTOMER_ID) return 'Pembeli konter';
      let n = buyerNumbers.get(customerId);
      if (n === undefined) {
        n = buyerNumbers.size + 1;
        buyerNumbers.set(customerId, n);
      }
      return `Pelanggan ke-${n}`;
    };
    return {
      columns: [
        { key: 'orderNumber', label: 'No. pesanan', type: 'text' },
        { key: 'createdAt', label: 'Dibuat', type: 'date' },
        { key: 'status', label: 'Status', type: 'text' },
        { key: 'channel', label: 'Kanal', type: 'text' },
        { key: 'depot', label: 'Depot', type: 'text' },
        { key: 'customer', label: 'Pelanggan', type: 'text' },
        { key: 'courier', label: 'Kurir', type: 'text' },
        // Payment METHOD lives in payment-service, not on the order. What this service can
        // truthfully say is the cash that service recorded as PAID; null = it was unreachable.
        { key: 'cashPaid', label: 'Dibayar tunai', type: 'money' },
        { key: 'subtotal', label: 'Subtotal', type: 'money' },
        { key: 'discount', label: 'Diskon', type: 'money' },
        { key: 'deliveryFee', label: 'Ongkir', type: 'money' },
        { key: 'total', label: 'Total', type: 'money' },
      ],
      rows: shown.map((o) => [
        o.orderNumber,
        o.createdAt.toISOString(),
        ORDER_STATUS_LABEL[o.status] ?? o.status,
        o.isWalkIn ? 'Kasir' : o.isPickup ? 'Ambil' : 'Antar',
        depot(o.depotId),
        buyer(o.customerId),
        o.driverName,
        cash ? (cash.get(o.id) ?? 0) : null,
        Math.round(o.subtotal),
        Math.round(o.discount),
        Math.round(o.deliveryFee),
        Math.round(o.total),
      ]),
      truncated: fetched.length > cap,
    };
  }

  private async depotNames(): Promise<Map<string, string>> {
    const contacts = (await this.depotDirectory?.listContacts()) ?? [];
    return new Map(contacts.map((d) => [d.id, d.name]));
  }

  /** PAID cash per order id, or null when payment-service could not answer for any batch. */
  private async cashPaidByOrder(ids: string[]): Promise<Map<string, number> | null> {
    if (!this.paymentCash) return null;
    const out = new Map<string, number>();
    for (let i = 0; i < ids.length; i += ReportService.CASH_BATCH) {
      const rows = await this.paymentCash.cashByOrder(ids.slice(i, i + ReportService.CASH_BATCH));
      if (!rows) return null;
      for (const r of rows) out.set(r.orderId, (out.get(r.orderId) ?? 0) + r.amountIdr);
    }
    return out;
  }

  async customerSummary(customerId: string): Promise<CustomerSummary> {
    const [life, recent] = await Promise.all([
      this.orders.customerLifetime(customerId),
      this.orders.search({ customerId, page: 1, limit: 5 }),
    ]);
    return {
      customerId,
      orderCount: life.orderCount,
      revenue: life.revenue,
      firstOrderAt: life.firstOrderAt ? life.firstOrderAt.toISOString() : null,
      lastOrderAt: life.lastOrderAt ? life.lastOrderAt.toISOString() : null,
      recentOrders: recent.items.map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        status: o.status,
        total: o.total,
        createdAt: o.createdAt.toISOString(),
      })),
    };
  }

  /**
   * Depot daily report (design 2d). orders/revenue/gallonsDelivered are real order-service
   * figures; failedDeliveries is a best-effort cancelled-count. codCollected, gallon
   * returned/damaged and the per-courier breakdown need delivery/depot/payment-service
   * data order-service can't join here (see the TODOs).
   */
  /**
   * The one definition of "a depot's day", shared by the report and its export (K-2).
   *
   * H-16: `${date}T00:00:00.000Z` is 07:00 WIB. A depot's "daily" report therefore started
   * mid-morning and swallowed seven hours of the day before — which is why the daily card
   * and the meter reconciliation could disagree about the same date. "Today" with no date
   * given is the WIB today for the same reason: before 07:00 WIB those are different days,
   * and the operator asking is in WIB.
   *
   * Private and shared rather than copied, because the export's own doc already promised
   * it "reads the exact window depotDaily reads" while quietly reading a different one.
   */
  private dayWindow(date?: string): { day: string; from: Date; to: Date } {
    const tz = this.config.businessTimeZone;
    const day = date ?? localDayKey(new Date(), tz);
    const from = dayStartUtc(day, tz);
    return { day, from, to: addLocalDays(from, 1, tz) };
  }

  async depotDaily(depotId: string, date?: string): Promise<DepotDailyReport> {
    const { day, from, to } = this.dayWindow(date);
    const rows = await this.orders.ordersForDepot(depotId, { from, to });
    const live = rows.filter((r) => countsAsSale(r.status));
    const delivered = live.filter((r) => isDelivered(r.status));

    // Courier COD is asked for over the day's DELIVERY orders only. A counter sale's
    // payment is booked against the depot, and `depotCash` already counts it — asking for
    // both would put the same rupiah in two columns of the same report. An "ambil sendiri"
    // order is paid at the same counter (POST /payments/staff books it against the depot), so
    // it is not a delivery either.
    const deliveryOrders = rows.filter((r) => r.isWalkIn !== true && r.isPickup !== true);
    const [cashRows, drawer, returns, cashiers, refillSplit, firstBuyers] = await Promise.all([
      deliveryOrders.length > 0 && this.paymentCash
        ? this.paymentCash.cashByOrder(deliveryOrders.map((r) => r.id))
        : Promise.resolve(this.paymentCash ? [] : null),
      this.paymentCash ? this.paymentCash.depotCash(depotId, from, to) : Promise.resolve(null),
      this.depotDirectory?.gallonReturns
        ? this.depotDirectory.gallonReturns(depotId, from, to)
        : Promise.resolve(null),
      this.orders.cashierSalesForDepot(depotId, { from, to }),
      this.orders.refillSplitForDepot(depotId, { from, to }),
      this.orders.firstTimeBuyersByCashier(depotId, { from, to }),
    ]);
    const newBuyersBy = new Map(firstBuyers.map((b) => [b.cashierId, b.count]));
    const cashBy = cashRows && new Map(cashRows.map((c) => [c.orderId, c.amountIdr]));

    return {
      depotId,
      date: day,
      orders: live.length,
      revenueIdr: Math.round(live.reduce((s, r) => s + r.total, 0)),
      gallonsDelivered: delivered.reduce((s, r) => s + gallonQty(r), 0),
      gallonsReturned: returns ? returns.gallons : null,
      gallonsDamaged: returns ? returns.damaged : null,
      codCollectedIdr: cashRows ? cashRows.reduce((s, c) => s + c.amountIdr, 0) : null,
      cashInDrawerIdr: drawer,
      // A pick-up nobody came for is not a delivery that failed.
      failedDeliveries: rows.filter((r) => r.status === OrderStatus.CANCELLED && r.isPickup !== true)
        .length,
      perCourier: ReportService.perCourier(rows, cashBy),
      byHour: this.hourBuckets(live),
      perCashier: await this.namedCashiers(cashiers, newBuyersBy),
      refillSplit,
    };
  }

  /**
   * The counter's takings per cashier, under the cashier's account name (owner decision
   * 2026-12-20). A sale keeps only a fallback label, and sales rung before that date kept the
   * cashier's phone number (or their account id), so the name is read now; when it cannot be
   * had, a phone label reads with its middle hidden and an id is never shown. One cashier whose
   * stored label changed within the day (the release day) is still one row.
   */
  private async namedCashiers(
    cashiers: readonly CashierSales[],
    newBuyersBy: ReadonlyMap<string | null, number>,
  ): Promise<CashierDaily[]> {
    const byCashier = new Map<string | null, CashierDaily>();
    for (const c of cashiers) {
      const seen = byCashier.get(c.cashierId);
      if (seen) {
        seen.orders += c.orderCount;
        seen.revenueIdr += Math.round(c.revenue);
        continue;
      }
      const stored = c.cashierLabel && c.cashierLabel !== c.cashierId ? c.cashierLabel : null;
      byCashier.set(c.cashierId, {
        cashierId: c.cashierId,
        label: stored && labelWithoutPhone(stored),
        orders: c.orderCount,
        revenueIdr: Math.round(c.revenue),
        newBuyers: c.cashierId ? (newBuyersBy.get(c.cashierId) ?? 0) : 0,
      });
    }
    const rows = [...byCashier.values()];
    const names = await Promise.all(
      rows.map((r) => (r.cashierId && this.accountNames ? this.accountNames.nameOf(r.cashierId) : null)),
    );
    rows.forEach((r, i) => {
      if (r.cashierId) r.label = names[i] ?? r.label ?? 'Kasir tanpa nama';
    });
    return rows.sort((a, b) => b.revenueIdr - a.revenueIdr);
  }

  /**
   * The orders spread over the 24 hours of the business day.
   *
   * The hour is read in the business zone, not UTC: a depot's morning rush is 07:00 WIB, and in
   * UTC it would land at 00:00 — on the wrong side of midnight from anything the operator sees
   * on the clock. Every hour is returned, empty ones as zeros, so the screen can draw a fixed
   * axis instead of guessing which hours are missing because nothing sold in them.
   */
  private hourBuckets(rows: OrderRecord[]): HourBucket[] {
    const tz = this.config.businessTimeZone;
    const seen = new Map<number, { orders: number; revenue: number }>();
    for (const r of rows) {
      const hour = localHour(r.createdAt, tz);
      const cur = seen.get(hour) ?? { orders: 0, revenue: 0 };
      cur.orders += 1;
      cur.revenue += r.total;
      seen.set(hour, cur);
    }
    return Array.from({ length: 24 }, (_, hour) => ({
      hour,
      orders: seen.get(hour)?.orders ?? 0,
      revenueIdr: Math.round(seen.get(hour)?.revenue ?? 0),
    }));
  }

  /**
   * The day's orders grouped by the courier who carried them.
   *
   * Grouped on the courier id the order carries (HD-6 A5), so two couriers sharing a
   * display name stay separate. Orders from before the id existed have none and group by
   * name; `topCourier` in the weekly/monthly reports still groups by name.
   *
   * `failed` is the cancelled orders that had already been assigned to that courier, which
   * is why cancelled rows are grouped too rather than filtered out first.
   */
  private static perCourier(
    rows: OrderRecord[],
    cashBy: Map<string, number> | null,
  ): DepotCourierDaily[] {
    const by = new Map<
      string,
      { name: string; completed: number; failed: number; codIdr: number }
    >();
    for (const o of rows) {
      if (!o.driverName) continue;
      // Keyed on the id when the order carries one, so two couriers who share a name stay
      // two rows. Older orders have no id and keep grouping by name, as before.
      const key = o.driverId ?? `n:${o.driverName}`;
      const cur = by.get(key) ?? { name: o.driverName, completed: 0, failed: 0, codIdr: 0 };
      if (o.status === OrderStatus.CANCELLED) cur.failed += 1;
      else if (isDelivered(o.status)) cur.completed += 1;
      cur.codIdr += cashBy?.get(o.id) ?? 0;
      by.set(key, cur);
    }
    return [...by.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((c) => ({
        name: c.name,
        completed: c.completed,
        failed: c.failed,
        codIdr: cashBy ? c.codIdr : null,
      }));
  }

  /**
   * The same day, order by order, for the "Ekspor" button on the daily report.
   *
   * Rows, not totals: the totals are already on screen, and what an export is for is the
   * arithmetic behind them — which order, which courier, how much, and whether it was
   * cancelled. Cancelled rows are INCLUDED and marked, because an export that silently
   * drops them cannot be reconciled against anything.
   *
   * Reads the exact window `depotDaily` reads, from the same method, so the file and the
   * screen can never disagree about which orders belong to the day.
   */
  async depotDailyRows(depotId: string, date?: string): Promise<DepotDailyRow[]> {
    const { from, to } = this.dayWindow(date);
    const rows = await this.orders.ordersForDepot(depotId, { from, to });
    return rows
      .slice()
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((r) => ({
        orderNumber: r.orderNumber,
        createdAt: r.createdAt.toISOString(),
        status: r.status,
        cancelled: r.status === OrderStatus.CANCELLED,
        recipientName: r.recipientName,
        driverName: r.driverName ?? null,
        gallons: gallonQty(r),
        subtotalIdr: Math.round(r.subtotal),
        deliveryFeeIdr: Math.round(r.deliveryFee),
        discountIdr: Math.round(r.discount),
        totalIdr: Math.round(r.total),
        isWalkIn: r.isWalkIn === true,
        isPickup: r.isPickup === true,
      }));
  }

  /** Past this many notas in one depot-day the closing read says so instead of sending part of a day. */
  static readonly CLOSING_NOTA_CAP = 2000;

  /**
   * The closing report's sales side: the day's notas with their lines, oldest first.
   *
   * Reads the window `depotDaily` reads, from the same method, so the two cannot disagree about
   * which notas belong to the day. Nothing is summed here: depot-service owns the report's
   * arithmetic, and a second place that adds notas up is a second answer.
   */
  async closingSales(depotId: string, date?: string): Promise<ClosingSales> {
    const { day, from, to } = this.dayWindow(date);
    const rows = (await this.orders.ordersForDepot(depotId, { from, to }))
      .slice()
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const cap = ReportService.CLOSING_NOTA_CAP;
    const kept = rows.slice(0, cap);
    const cashierIds = [...new Set(kept.flatMap((r) => (r.cashierId ? [r.cashierId] : [])))];
    const names = new Map(
      await Promise.all(
        cashierIds.map(
          async (id) => [id, this.accountNames ? await this.accountNames.nameOf(id) : null] as const,
        ),
      ),
    );
    return {
      depotId,
      date: day,
      truncated: rows.length > cap,
      notas: kept.map((r) => ({
        id: r.id,
        orderNumber: r.orderNumber,
        createdAt: r.createdAt.toISOString(),
        status: r.status,
        countsAsSale: countsAsSale(r.status),
        voidReason: r.voidReason ?? null,
        isWalkIn: r.isWalkIn === true,
        isPickup: r.isPickup === true,
        customerId: r.customerId,
        recipientName: r.recipientName,
        cashierId: r.cashierId ?? null,
        cashierName: r.cashierId ? (names.get(r.cashierId) ?? 'Kasir tanpa nama') : null,
        driverId: r.driverId ?? null,
        driverName: r.driverName ?? null,
        subtotalIdr: Math.round(r.subtotal),
        deliveryFeeIdr: Math.round(r.deliveryFee),
        discountIdr: Math.round(r.discount),
        totalIdr: Math.round(r.total),
        items: r.items.map((i) => ({
          productName: i.productName,
          unitPriceIdr: Math.round(i.unitPrice),
          quantity: i.quantity,
          lineTotalIdr: Math.round(i.lineTotal),
          isGallon: i.isGallon,
        })),
      })),
    };
  }

  /**
   * The daily report as a PDF sheet, for the button beside Excel and CSV.
   *
   * The rows are read for the day the report RESOLVED, not for a second "today": with no
   * date given, two independent defaults straddling midnight would put one day's totals
   * over another day's orders on the same page.
   */
  async depotDailyPdf(
    depotId: string,
    date?: string,
    depotLabel?: string,
  ): Promise<{ file: Buffer; day: string }> {
    const report = await this.depotDaily(depotId, date);
    const rows = await this.depotDailyRows(depotId, report.date);
    const file = await depotDailyPdf({
      report,
      rows,
      depotLabel,
      timeZone: this.config.businessTimeZone,
    });
    return { file, day: report.date };
  }

  /** The /hq/reports/export table as a PDF, for the button beside its Excel and CSV siblings. */
  revenueExportPdf(input: RevenueExportPdfInput): Promise<Buffer> {
    return revenueExportPdf(input);
  }

  /**
   * Depot weekly report (design 7d). Defaults to the trailing 7 days when the window is
   * open. orders/revenue/revenueByDay/topProducts are real; topCourier is derived from the
   * order's own driverName (delivered count, no rating). No SLA column: that lives in delivery-service.
   */
  async depotWeekly(depotId: string, from?: Date, to?: Date): Promise<DepotWeeklyReport> {
    const toDate = to ?? new Date();
    const fromDate = from ?? new Date(toDate.getTime() - 7 * DAY_MS);
    const rows = await this.orders.ordersForDepot(depotId, { from: fromDate, to: toDate });
    const live = rows.filter((r) => countsAsSale(r.status));
    const revenueIdr = Math.round(live.reduce((s, r) => s + r.total, 0));
    const days = Math.max(1, Math.round((toDate.getTime() - fromDate.getTime()) / DAY_MS));

    const byDay = new Map<string, number>();
    const byProduct = new Map<string, number>();
    const byCourier = new Map<string, number>();
    for (const o of live) {
      const day = localDayKey(o.createdAt, this.config.businessTimeZone);
      byDay.set(day, (byDay.get(day) ?? 0) + o.total);
      for (const i of o.items)
        byProduct.set(i.productName, (byProduct.get(i.productName) ?? 0) + i.quantity);
      if (isDelivered(o.status) && o.driverName)
        byCourier.set(o.driverName, (byCourier.get(o.driverName) ?? 0) + 1);
    }
    const topProducts = [...byProduct.entries()]
      .map(([label, qty]) => ({ label, qty }))
      .sort((a, b) => b.qty - a.qty)
      .slice(0, 5);
    const top = [...byCourier.entries()].sort((a, b) => b[1] - a[1])[0];

    return {
      depotId,
      from: fromDate.toISOString(),
      to: toDate.toISOString(),
      orders: live.length,
      revenueIdr,
      avgPerDayIdr: Math.round(revenueIdr / days),
      revenueByDay: [...byDay.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([day, r]) => ({ day, revenueIdr: Math.round(r) })),
      byHour: this.hourBuckets(live),
      topProducts,
      // topCourier from order-owned driverName (real delivered count); rating is review-owned.
      ...(top ? { topCourier: { name: top[0], delivered: top[1] } } : {}),
    };
  }

  /**
   * Cross-depot comparison (design 14d). One row per requested depot with real
   * orders/revenue (cancelled excluded); depots with no orders come back as zeroes so
   * every requested column renders. SLA/wastage are intentionally absent (no order source).
   */
  /** `payVisible`: the caller's payrollRead. Without it payroll is not read, so net profit is null. */
  async reportsDepotCompare(
    depotIds: string[],
    range: ReportRange,
    payVisible: boolean,
  ): Promise<DepotCompareReport> {
    // The window has to be closed to ask anyone else about it: SLA, costs and returns are
    // all range reads. An open-ended compare keeps the two real columns and leaves the
    // other three null rather than quietly reporting one depot's whole history.
    const bounded = range.from != null && range.to != null;
    const from = range.from as Date;
    const to = range.to as Date;
    // Payroll is booked per calendar month, so it only means something for a window that is
    // exactly one WIB month. Any other window gets no payroll (and so no net) rather than the
    // first month's payroll subtracted from a window of a different length (HD-6 A6).
    const tz = this.config.businessTimeZone;
    const month = bounded ? localDayKey(from, tz).slice(0, 7) : '';
    const wholeMonth =
      bounded &&
      from.getTime() === dayStartUtc(`${month}-01`, tz).getTime() &&
      to.getTime() === addLocalMonths(dayStartUtc(`${month}-01`, tz), 1, tz).getTime();

    const depots = await Promise.all(
      depotIds.map(async (depotId) => {
        const [rows, onTime, costs, payrollIdr, returns] = await Promise.all([
          this.orders.ordersForDepot(depotId, range),
          bounded && this.deliverySla
            ? this.deliverySla.onTimeRate(depotId, from, to)
            : Promise.resolve(null),
          bounded && this.depotCosts
            ? this.depotCosts.costs(depotId, from, to)
            : Promise.resolve(null),
          wholeMonth && this.depotCosts && payVisible
            ? this.depotCosts.payroll(depotId, month)
            : Promise.resolve(null),
          bounded && this.depotDirectory?.gallonReturns
            ? this.depotDirectory.gallonReturns(depotId, from, to)
            : Promise.resolve(null),
        ]);
        const live = rows.filter((r) => countsAsSale(r.status));
        const revenueIdr = Math.round(live.reduce((s, r) => s + r.total, 0));
        return {
          depotId,
          orders: live.length,
          revenueIdr,
          slaPct: onTime === null ? null : Math.round(onTime * 1000) / 10,
          wastageGallons: returns ? returns.damaged : null,
          netProfitIdr: ReportService.netCashFlow(revenueIdr, {
            cogsIdr: costs ? costs.cogsIdr : null,
            opexIdr: costs ? costs.opexIdr : null,
            payrollIdr,
          }),
        };
      }),
    );
    return { ...ReportService.rangeView(range), depots, payVisible };
  }

  /**
   * One depot's monthly ops review (monthly-review screen). `month` is 'YYYY-MM'; the
   * window is [first-of-month, first-of-next-month). orders/revenue/activeCustomers are
   * real; topCourier is derived from driverName. netProfit + SLA are null (see interface).
   */
  /**
   * `payVisible`: the caller's payrollRead (owner decision 2026-11-19). Without it payroll is
   * not read, so the payroll line, net cash flow and net profit come back null, and cogs/opex
   * alone cannot be subtracted into a payroll figure.
   */
  async reportsDepotMonthly(depotId: string, month: string, payVisible: boolean): Promise<DepotMonthlyReport> {
    const tz = this.config.businessTimeZone;
    const from = dayStartUtc(`${month}-01`, tz);
    const to = addLocalMonths(from, 1, tz);
    const prevFrom = addLocalMonths(from, -1, tz);
    // Last month is one more read of the same shape — the SOP reads the two side by side,
    // and a month of one depot's orders is far under the 20.000-row range bound.
    const [rows, prevRows, onTime, costs, payrollIdr, governance, refundedIdr] = await Promise.all([
      this.orders.ordersForDepot(depotId, { from, to }),
      this.orders.ordersForDepot(depotId, { from: prevFrom, to: from }),
      // Measured in delivery-service, which is the only place that knows when a delivery
      // actually arrived. An order's status says it was delivered, never whether it was late.
      this.deliverySla ? this.deliverySla.onTimeRate(depotId, from, to) : Promise.resolve(null),
      this.depotCosts ? this.depotCosts.costs(depotId, from, to) : Promise.resolve(null),
      this.depotCosts && payVisible
        ? this.depotCosts.payroll(depotId, month) : Promise.resolve(null),
      // Approvals, stock counts and the daily close all live in depot-service; one read.
      this.depotCosts ? this.depotCosts.governance(depotId, from, to) : Promise.resolve(null),
      this.orders.refundedOnSales(depotId, { from, to }),
    ]);
    const live = rows.filter((r) => countsAsSale(r.status));
    const byCourier = new Map<string, number>();
    for (const o of live) {
      if (isDelivered(o.status) && o.driverName)
        byCourier.set(o.driverName, (byCourier.get(o.driverName) ?? 0) + 1);
    }
    const top = [...byCourier.entries()].sort((a, b) => b[1] - a[1])[0];

    // Gallons count only what was actually DELIVERED, the same rule the daily report and
    // the reseller rollup use — a galon still on the truck has not been sold to anyone.
    const gallonsOf = (rs: typeof rows): number =>
      rs.filter((r) => isDelivered(r.status)).reduce((sum, r) => sum + gallonQty(r), 0);
    const gallons = gallonsOf(rows);
    const prevGallons = gallonsOf(prevRows);
    const revenueIdr = Math.round(live.reduce((s, r) => s + r.total, 0));
    const breakdown: DepotCostBreakdown = {
      cogsIdr: costs ? costs.cogsIdr : null,
      opexIdr: costs ? costs.opexIdr : null,
      payrollIdr,
    };
    // ORD-08: from the NET revenue, so a refunded sale does not read as money kept.
    const netCashFlowIdr = ReportService.netCashFlow(revenueIdr - refundedIdr, breakdown);

    return {
      depotId,
      month,
      orders: live.length,
      revenueIdr,
      refundedIdr,
      netRevenueIdr: revenueIdr - refundedIdr,
      // Named customers only: the walk-in sentinel is one shared id, not a buyer.
      activeCustomers: new Set(
        live.map((r) => r.customerId).filter((id) => id !== ANONYMOUS_CUSTOMER_ID),
      ).size,
      payVisible,
      netCashFlowIdr,
      netProfitIdr: netCashFlowIdr,
      profitBreakdown: { revenueIdr, ...breakdown },
      // Percent, to one decimal — the screen prints a percentage, and rounding to whole
      // points turns 87,6% into 88% right at the band the HQ dashboard reacts to.
      slaPct: onTime === null ? null : Math.round(onTime * 1000) / 10,
      gallons,
      prevGallons,
      gallonsDelta: gallons - prevGallons,
      // Null, not 0 and not Infinity: with nothing to grow from there is no percentage to
      // report, and "+100%" off a zero base is a number somebody would act on.
      growthPct: prevGallons > 0 ? Math.round(((gallons - prevGallons) / prevGallons) * 100) : null,
      avgGallonsPerDay: Math.round(gallons / ReportService.elapsedDays(from, to)),
      governance,
      ...(top ? { topCourier: { name: top[0], delivered: top[1] } } : {}),
    };
  }

  /**
   * Arus kas: revenue minus every cash term — or null the moment one term is missing. NOT laba
   * bersih, which is `netProfit` in @hydromart/platform (served by dashboard-service). The
   * depot comparison still labels this figure profit until flow 5b moves it.
   *
   * **Fail-closed on purpose.** Treating an unreachable hr-service as "payroll was zero"
   * would publish a profit inflated by the depot's entire wage bill, and it would look
   * exactly like a good month. The screen showing "—" next to a breakdown that names the
   * missing half is the honest version of not knowing.
   *
   * `cogsIdr` is purchases RECEIVED in the month, not accrual cost of goods sold — the
   * catalog carries no per-unit cost price, so a month with one big delivery reads as a
   * thin month. The breakdown is what lets a reader see that rather than be misled by it.
   */
  private static netCashFlow(revenueIdr: number, costs: DepotCostBreakdown): number | null {
    const terms = [costs.cogsIdr, costs.payrollIdr, costs.opexIdr];
    if (terms.some((t) => t === null)) return null;
    return terms.reduce((net: number, t) => net - (t as number), revenueIdr);
  }

  /**
   * Days of the month that have actually happened, for the per-day average.
   *
   * A finished month is its whole length; the CURRENT month is only as long as it has got
   * so far. Dividing this month's four days of sales by 31 reports a depot as collapsing
   * every time somebody opens the review early in the month.
   */
  private static elapsedDays(from: Date, to: Date): number {
    const now = new Date();
    const end = now < to ? now : to;
    // A day in progress counts (ceil): four and a half days in is day five, not day four.
    // Floor at 1 so a month that has not started yet averages 0 rather than dividing by 0.
    return Math.max(1, Math.ceil((end.getTime() - from.getTime()) / DAY_MS));
  }

  /**
   * Depot SOP: the twice-daily "laporan penjualan siang/sore" — how many gallons each
   * depot has delivered so far today, sent to the depot itself.
   *
   * Addressed to `contactPhone`, falling back to the HQ ops number so a depot that has
   * not filled its number in is still reported rather than silently skipped.
   *
   * NOT idempotent, on purpose: there is no table to record a send in, and `sweep.sh`
   * already holds a per-job lock, so a double send needs a manual run. The message is
   * informational, not a transaction — inventing a dedupe table for it would be the more
   * expensive mistake. Failures are per depot: one unreachable number must not stop the
   * rest of the round.
   *
   * The count is `attempted`, NOT `sent`. `NotificationPort` is fail-open by contract — its
   * adapter logs a crm outage and returns void — so this layer cannot know a message
   * actually left the building, and a cron line reading "sent 12" while WhatsApp was down
   * is the kind of false all-clear that keeps an outage quiet for a week.
   */
  async broadcastDailySales(slot: 'pagi' | 'siang' | 'sore'): Promise<DailySalesBroadcastResult> {
    // J7: a missing port is not "nothing to do". Both of these used to answer
    // `{ attempted: 0, skipped: 0 }` — the body of a clean, idle sweep — while the
    // broadcast could not be attempted at all, and the scheduler heartbeat was written
    // on the strength of the 200.
    if (!this.depotDirectory || !this.notifications) {
      return { attempted: 0, skipped: 0, failed: 0, ok: false };
    }
    const contacts = await this.depotDirectory.listContacts();
    if (!contacts) return { attempted: 0, skipped: 0, failed: 0, ok: false };

    // 'pagi' is the morning recap: YESTERDAY's finished figures, worded "kemarin" in the same
    // message. The siang/sore updates are today so far.
    const now = new Date();
    const today = localDayKey(
      slot === 'pagi' ? new Date(now.getTime() - DAY_MS) : now,
      this.config.businessTimeZone,
    );
    const slotLabel = slot === 'pagi' ? 'kemarin' : slot;
    const fallback = this.config.alertPhone;
    let attempted = 0;
    let skipped = 0;
    let failed = 0;
    for (const depot of contacts) {
      const phone = depot.contactPhone || fallback;
      if (!phone) {
        skipped++;
        continue;
      }
      try {
        // The very composite the operator reads on the daily report screen, so the message and
        // the screen cannot disagree about what the day sold. A cash figure payment-service
        // could not give is "—", never a zero: "Kas konter Rp0" would read as a drawer that
        // took nothing.
        const day = await this.depotDaily(depot.id, today);
        await this.notifications.notify(
          'DEPOT_SALES_UPDATE',
          phone,
          {
            slot: slotLabel,
            depot: depot.name,
            gallons: String(day.gallonsDelivered),
            orders: String(day.orders),
            revenue: rupiah(day.revenueIdr),
            counterCash: day.cashInDrawerIdr === null ? UNREADABLE : rupiah(day.cashInDrawerIdr),
            cod: day.codCollectedIdr === null ? UNREADABLE : rupiah(day.codCollectedIdr),
          },
          null,
          '',
          // The depot id is what makes crm push this to the depot's STAFF; without it the
          // update only reached the depot's phone number and the ops feed, never a device.
          depot.id,
        );
        attempted++;
      } catch (error) {
        // One depot's failure is its own; the round continues. In practice this catches the
        // gallon query, not the notify — see the note above.
        //
        // J7: counted apart from `skipped`. Both used to land in the same number, so a
        // sweep where every gallon query threw was indistinguishable from one where every
        // depot simply has no phone on file — and on this stack today the live sweep
        // answers `{"attempted":0,"skipped":60}`, which under the old shape said nothing
        // about which of the two it was.
        this.logger.warn(`Daily sales update failed for ${depot.id}: ${(error as Error).message}`);
        failed++;
      }
    }
    return { attempted, skipped, failed, ok: failed === 0 || attempted > 0 };
  }

  /**
   * Gallons delivered per local day, for hr-service's daily sales bonus (depot SOP).
   *
   * `fromDay`/`toDay` are inclusive 'YYYY-MM-DD' LOCAL day keys, matching the way
   * `Attendance.workDate` is stored — the bonus is paid per attended day, so the two must
   * cut the day at the same instant. Bucketing happens in SQL, in the same time zone.
   */
  async depotDailyGallons(
    depotId: string,
    fromDay: string,
    toDay: string,
  ): Promise<{ day: string; gallons: number }[]> {
    const tz = this.config.businessTimeZone;
    const from = dayStartUtc(fromDay, tz);
    const to = addLocalDays(dayStartUtc(toDay, tz), 1, tz);
    return this.orders.depotDailyGallons(depotId, from, to, tz);
  }

  /**
   * Per-reseller monthly achievement (design: reseller evaluation). For the requested
   * customerIds within one depot: delivered gallon volume this month + previous month
   * (drives growth), delivered order count, and the last delivered order time. Read-time
   * only — no stored actuals. Empty customerIds short-circuits to no rows.
   */
  async resellerRollup(
    depotId: string,
    month: string,
    customerIds: string[],
  ): Promise<ResellerRollupReport> {
    if (customerIds.length === 0) return { depotId, month, rows: [] };
    const wanted = new Set(customerIds);

    const tz = this.config.businessTimeZone;
    const from = dayStartUtc(`${month}-01`, tz);
    const to = addLocalMonths(from, 1, tz);
    const prevFrom = addLocalMonths(from, -1, tz);

    /*
     * J12: read by CUSTOMER, not by depot. The agen set is already bounded — it is the
     * depot's own registry, passed in — so this is the same shape of query with a
     * different, equally bounded predicate. `ordersForDepot` is still read for the home
     * share, because losing that number to fix the other one would just move the lie.
     */
    const [thisRows, prevRows, homeRows] = await Promise.all([
      this.orders.ordersForCustomers(customerIds, { from, to }),
      this.orders.ordersForCustomers(customerIds, { from: prevFrom, to: from }),
      this.orders.ordersForDepot(depotId, { from, to }),
    ]);

    const delivered = (rows: typeof thisRows) =>
      rows.filter((o) => wanted.has(o.customerId) && isDelivered(o.status));

    const homeVol = new Map<string, number>();
    for (const o of delivered(homeRows)) {
      homeVol.set(o.customerId, (homeVol.get(o.customerId) ?? 0) + gallonQty(o));
    }

    const prevVol = new Map<string, number>();
    for (const o of delivered(prevRows)) {
      prevVol.set(o.customerId, (prevVol.get(o.customerId) ?? 0) + gallonQty(o));
    }

    const agg = new Map<
      string,
      { volumeQty: number; orderCount: number; lastOrderAt: Date | null }
    >();
    for (const o of delivered(thisRows)) {
      const cur = agg.get(o.customerId) ?? { volumeQty: 0, orderCount: 0, lastOrderAt: null };
      cur.volumeQty += gallonQty(o);
      cur.orderCount += 1;
      if (!cur.lastOrderAt || o.createdAt > cur.lastOrderAt) cur.lastOrderAt = o.createdAt;
      agg.set(o.customerId, cur);
    }

    const rows: ResellerRollupRow[] = customerIds.map((customerId) => {
      const a = agg.get(customerId);
      return {
        customerId,
        volumeQty: a?.volumeQty ?? 0,
        volumeAtDepotQty: homeVol.get(customerId) ?? 0,
        prevVolumeQty: prevVol.get(customerId) ?? 0,
        orderCount: a?.orderCount ?? 0,
        lastOrderAt: a?.lastOrderAt ? a.lastOrderAt.toISOString() : null,
      };
    });

    return { depotId, month, rows };
  }

  private static clampLimit(limit: number): number {
    return Math.min(ReportService.MAX_LIMIT, Math.max(1, Math.floor(limit)));
  }

  private static rangeView(range: ReportRange): ReportRangeView {
    return {
      from: range.from ? range.from.toISOString() : null,
      to: range.to ? range.to.toISOString() : null,
    };
  }
}
