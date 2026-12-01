/** ISO date-range filter forwarded verbatim to upstream report endpoints. */
export interface DateRange {
  from?: string;
  to?: string;
}

export interface SalesReport {
  granularity: string;
  from: string | null;
  to: string | null;
  buckets: { period: string; orderCount: number; revenue: number }[];
}

export interface TopCustomers {
  from: string | null;
  to: string | null;
  /**
   * `customerName` is not part of order-service's answer — dashboard-service fills it in
   * from auth-service before the card is served (§G-3). Null when there is no account name.
   */
  items: { customerId: string; customerName?: string | null; orderCount: number; revenue: number }[];
}

export interface TopDepots {
  from: string | null;
  to: string | null;
  /**
   * `revenue` is `subtotal + ongkir − discount`; `commissionBase` is the goods total before
   * discount, which is what payout-service charges the franchise percentage on (CA-2-09).
   * Two different numbers, and the reconciliation statement needs both.
   */
  items: { depotId: string; orderCount: number; revenue: number; commissionBase: number }[];
}

export interface DeliverySla {
  from: string | null;
  to: string | null;
  thresholdMinutes: number;
  totalDelivered: number;
  onTime: number;
  breached: number;
  slaRate: number | null;
  avgMinutes: number | null;
  /** Median delivery minutes; null when nothing was delivered. Screens show this one. */
  medianMinutes: number | null;
  failedCount: number;
}

/** A depot owned by the calling franchise owner (subset of depot-service DepotRecord). */
export interface FranchiseDepot {
  id: string;
  code: string;
  name: string;
  active: boolean;
}

/** A low-stock line (subset of depot-service ItemView); only the count is consumed. */
export interface LowStockLine {
  itemId: string;
  depotId: string;
}

/** Any depot in the network (subset of depot-service DepotRecord, incl. inactive). */
export interface NetworkDepot {
  id: string;
  code: string;
  name: string;
  active: boolean;
  ownershipType: string;
  /** The depot's map point (depot-service), absent when the list did not carry it. */
  lat?: number;
  lng?: number;
}

/** One depot's on-time SLA (subset of delivery-service DepotSlaRow). */
export interface DepotSlaRow {
  depotId: string;
  slaRate: number | null;
  /** Average delivered-order lead time in minutes, or null when none delivered. */
  avgMinutes: number | null;
  /** Median lead time in minutes (steady against one very late delivery), or null. */
  medianMinutes: number | null;
}

/** Per-depot SLA report (delivery-service GET /reports/sla-by-depot). */
export interface DepotSlaByDepot {
  from: string | null;
  to: string | null;
  depots: DepotSlaRow[];
}

/** Per-depot rating report (order-service GET /reports/rating-by-depot). */
export interface DepotRatingByDepot {
  items: { depotId: string; rating: number; reviewCount: number }[];
}

export interface DepotMonthlyRevenue {
  depotId: string;
  month: string;
  orders: number;
  revenueIdr: number;
}

export interface DepotOperationalCosts {
  depotId: string;
  from: string;
  to: string;
  reportType: 'OPERATIONAL_MANAGEMENT';
  disclaimer: string;
  cogs: {
    amountIdr: number | null;
    coveredAmountIdr: number;
    totalUnits: number;
    coveredUnits: number;
    uncoveredUnits: number;
    status: 'complete' | 'partial';
    valuationMethod: 'LATEST_RECEIVED_DIRECT_PRODUCT_COST';
    uncoveredItems: {
      itemId: string;
      itemType: string;
      label: string;
      units: number;
      reason: 'NO_MATCHING_RECEIVED_PO' | 'AMBIGUOUS_ITEM_LABEL' | 'AMBIGUOUS_PO_COST';
    }[];
  };
  opex: {
    amountIdr: number | null;
    coveredAmountIdr: number;
    status: 'complete' | 'partial';
    includedEntries: number;
    excludedProcurementAmountIdr: number;
    excludedProcurementEntries: number;
    unverifiedProcurementAmountIdr: number;
    unverifiedProcurementEntries: number;
    exclusionRule: 'NORMALIZED_CATEGORY_PO_AND_RECEIVED_PO_SOURCE_REF';
  };
}

/** One depot's HR summary (hr-service GET /hr-reports/internal/depot-summary), Fase 5. */
export interface HrDepotSummary {
  depotId: string;
  lateToday: number;
  absentToday: number;
  presentToday: number;
  payrollMtdNet: number;
  /**
   * CA-2-59: BASE + ALLOWANCE before deductions — the employer's wage cost.
   *
   * Optional on the wire so a dashboard-service running against an older hr-service reads
   * `undefined` and reports the payroll line as UNKNOWN, rather than as a very cheap month.
   */
  payrollMtdGross?: number;
  /**
   * Flow 5a: payslips generated for the period month. 0 while the depot has staff = the
   * month's payroll has not been run, so its wages are unknown. Optional on the wire for the
   * same reason as gross: an older hr-service reads as unknown, never as a month of free labour.
   */
  payrollCount?: number;
  /**
   * HD-6 H2: payslips of the month not yet APPROVED or PAID. The AI read API calls a month finished
   * only when `payrollCount > 0` and this is 0; absent (an older hr-service) it cannot say, so it
   * answers belum_ada.
   */
  payrollDraftCount?: number;
  /** HD-6 H2: employees with an APPROVED/PAID slip for the month, and employees the month waits for. */
  payrollFinalCount?: number;
  payrollExpectedCount?: number;
  activeHeadcount: number;
}

/** One depot's CRM lifecycle summary (customer-service GET /customers/internal/crm-summary), Fase 5. */
export interface CrmDepotSummary {
  counts: { baru: number; aktif: number; inactive: number; total: number };
  repeatRatePct: number;
  followUps: { customerId: string }[];
}

/**
 * Reads report data from downstream services (order + delivery + depot). Each
 * method forwards the caller's bearer token and returns `null` on any failure
 * so the dashboard degrades gracefully rather than propagating a downstream blip.
 */
export interface DashboardSourcesPort {
  /**
   * `depotIds` scopes the report to a set of depots; omit for the whole network. The three
   * report reads below all take it, because the executive dashboard is served to depot
   * managers as well as head office and their answer must not be the same one.
   */
  sales(range: DateRange, token: string, depotIds?: string[]): Promise<SalesReport | null>;
  topCustomers(
    range: DateRange,
    limit: number,
    token: string,
    depotIds?: string[],
  ): Promise<TopCustomers | null>;
  topDepots(
    range: DateRange,
    limit: number,
    token: string,
    depotIds?: string[],
  ): Promise<TopDepots | null>;
  /** SLA over the window; `depotIds` scopes it per-franchise (omit for global). */
  deliverySla(range: DateRange, token: string, depotIds?: string[]): Promise<DeliverySla | null>;
  /** Depots owned by the calling franchise owner (depot-service GET /depots/mine). */
  myDepots(token: string): Promise<FranchiseDepot[] | null>;
  /** Low-stock lines for one depot (depot-service GET /inventory/low-stock?depotId=). */
  lowStock(depotId: string, token: string): Promise<LowStockLine[] | null>;
  /**
   * Low-stock lines for MANY depots in one call, keyed by depot id (audit S-1). The owner
   * dashboard used to fan out one request per owned depot.
   */
  lowStockMany(depotIds: string[], token: string): Promise<Map<string, LowStockLine[]> | null>;
  /** Every depot incl. inactive (depot-service GET /depots/manage); for the network roll-up. */
  allDepots(token: string): Promise<NetworkDepot[] | null>;
  /** On-time SLA grouped per depot (delivery-service GET /reports/sla-by-depot). */
  slaByDepot(range: DateRange, token: string): Promise<DepotSlaByDepot | null>;
  /** Average rating grouped per depot (order-service GET /reports/rating-by-depot). */
  ratingByDepot(range: DateRange, token: string): Promise<DepotRatingByDepot | null>;
  /** One depot's real order revenue for a YYYY-MM month. */
  depotMonthly(depotId: string, month: string, token: string): Promise<DepotMonthlyRevenue | null>;
  /** One depot's operational costs and source coverage over [from,to). */
  operationalCosts(
    depotId: string,
    range: Required<DateRange>,
    token: string,
  ): Promise<DepotOperationalCosts | null>;
  /** One depot's HR summary (late/absent today, payroll MTD); null when hr-service is unwired/down. */
  hrSummary(depotId: string): Promise<HrDepotSummary | null>;
  /**
   * CA-2-59: courier commission + approved expense claims per depot over a window.
   * `null` = payout-service is unwired or unreachable — the P&L says so rather than
   * reading a missing cost as zero.
   */
  payoutCosts(
    depotIds: string[],
    range: Required<DateRange>,
  ): Promise<Map<string, { commissionIdr: number; expenseClaimIdr: number }> | null>;
  /** CA-2-59: money refunded per depot over a window. `null` = unwired/unreachable. */
  depotRefunds(depotIds: string[], range: Required<DateRange>): Promise<Map<string, number> | null>;
  /**
   * HD-16: the fixed costs HQ imported, as the total per depot for a YYYY-MM month, in ONE call.
   * A depot with none entered is absent from the map; `null` = depot-service unreachable.
   */
  fixedCosts(depotIds: string[], month: string): Promise<Map<string, number> | null>;
  /** HR summaries for MANY depots in one call, in the order asked for (audit S-1). */
  hrSummaryMany(depotIds: string[], month?: string): Promise<(HrDepotSummary | null)[]>;
  /** One depot's CRM lifecycle summary; null when customer-service is unwired/down. */
  crmSummary(depotId: string): Promise<CrmDepotSummary | null>;
  /** CRM summaries for MANY depots in one call, in the order asked for (audit S-1). */
  crmSummaryMany(depotIds: string[]): Promise<(CrmDepotSummary | null)[]>;
}
