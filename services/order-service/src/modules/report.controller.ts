import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { can } from '@hydromart/access';
import type { Response } from 'express';

import {
  AuthenticatedUser,
  Can,
  CurrentUser,
  InternalAuthGuard,
  InternalCallers,
  Public,
  OwnerCan,
  assertDepotAccess,
  depotScopeIds,
} from '@hydromart/platform';

import { DepotOrderDay, DepotSalesSummary, ReportRange } from '../application/ports/order.repository';
import { MeterService } from '../application/services/meter.service';
import { DailySalesBroadcastResult, ReportService } from '../application/services/report.service';
import {
  AudienceReachQueryDto,
  DepotCompareQueryDto,
  DepotDailyGallonsQueryDto,
  CountingOrdersDto,
  DepotDailyPdfQueryDto,
  DepotDailyQueryDto,
  DepotMonthlyQueryDto,
  DepotRatingsQueryDto,
  DepotSalesSummaryQueryDto,
  DepotWeeklyQueryDto,
  ExportRowsQueryDto,
  ReportTableQueryDto,
  RangeReportQueryDto,
  ResellerRollupQueryDto,
  RevenueExportPdfDto,
  SalesReportQueryDto,
  SegmentEstimateQueryDto,
  StatusSummaryQueryDto,
  TimeAreaQueryDto,
  RecentActivityQueryDto,
  TopReportQueryDto,
} from './dto/report.dto';
import {
  CustomerSummary,
  DepotCompareReport,
  DepotDailyReport,
  DepotMonthlyReport,
  DepotRatingsReport,
  DepotWeeklyReport,
  ReportRangeView,
  ResellerRollupReport,
  RetentionCohortReport,
  RevenueByProductReport,
  SalesReport,
  StatusSummaryReport,
  TimeAreaReport,
  RecentActivityReport,
  ReportTable,
} from '../application/services/report.service';
import {
  CustomerSales,
  DepotRating,
  DepotRefund,
  DepotSales,
  DepotShipping,
} from '../application/ports/order.repository';
import {
  InternalDailySalesBroadcastResponseDto,
  InternalCountingOrdersResponseDto,
  InternalDepotDailyGallonsResponseDto,
  InternalExportRowsResponseDto,
  InternalReportTableResponseDto,
  InternalSegmentCustomersResponseDto,
} from './dto/responses.generated.dto';
import {
  AudienceReach3ResponseDto,
  CustomerResponseDto,
  DepotCompareReportResponseDto,
  DepotDailyReportResponseDto,
  DepotDailyRowResponseDto,
  DepotMonthlyReportResponseDto,
  DepotRatingsReportResponseDto,
  DepotWeeklyReportResponseDto,
  RatingByDepotResponseDto,
  RefundsByDepotResponseDto,
  ResellerRollupReportResponseDto,
  RetentionCohortReportResponseDto,
  RevenueByProductReportResponseDto,
  StatusSummaryResponseDto,
  TimeAreaResponseDto,
  RecentActivityResponseDto,
  SalesReportResponseDto,
  SegmentEstimate3ResponseDto,
  ShippingByDepotResponseDto,
  TopCustomersResponseDto,
  TopDepotsResponseDto,
} from './dto/responses.generated.dto';

// Depot daily/weekly (2d/7d) are the operator's own console screens, so KEPALA_DEPOT
// joins the reporting roles for these two depot-scoped routes only.
// Customer 360 (17e) is HQ-only — no depot-manager access to a single customer's history.
// Broadcast reach + segment sizing (10d/21d) are marketing-led audience tools.

function toRange(q: { from?: string; to?: string }): ReportRange {
  return {
    from: q.from ? new Date(q.from) : undefined,
    to: q.to ? new Date(q.to) : undefined,
  };
}

@ApiTags('Reports')
@ApiBearerAuth()
@Can('orderReports')
@Controller({ path: 'reports', version: '1' })
export class ReportController {
  constructor(
    private readonly reports: ReportService,
    private readonly meter: MeterService,
  ) {}

  /**
   * The depots one of these three network reports may cover, decided from the CALLER.
   *
   * `orderReports` admits MANAGER, and a manager is a depot-SCOPED role: these routes were
   * handing them the whole network's revenue, its highest-spending customers and every
   * depot's takings, because the reports carry no depotId for DepotScopeGuard to compare.
   * `depotScopeIds` is the answer the rest of the platform already gives — the caller's own
   * set, `undefined` for head office, and a refusal for a scoped account with no depots.
   *
   * An explicit `depotIds=` narrows further; it never widens, because the guard has already
   * refused any id outside the caller's set before this method runs.
   */
  private static reportScope(
    user: AuthenticatedUser,
    requested?: string,
  ): readonly string[] | undefined {
    const asked = (requested ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    return asked.length > 0 ? asked : depotScopeIds(user);
  }

  @ApiOkResponse({ type: SalesReportResponseDto })
  @InternalCallers('dashboard')
  @Get('sales')
  @ApiOperation({ summary: 'Daily/monthly sales series (FR-095/096)' })
  sales(
    @Query() q: SalesReportQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<SalesReport> {
    return this.reports.sales(
      q.granularity ?? 'daily',
      toRange(q),
      ReportController.reportScope(user, q.depotIds),
    );
  }

  @ApiOkResponse({ type: StatusSummaryResponseDto })
  @Get('status-summary')
  @ApiOperation({
    summary:
      'Order health for a window (counts by status, cancel/refund rate, app vs counter) plus what is in flight now',
  })
  statusSummary(
    @Query() q: StatusSummaryQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<StatusSummaryReport> {
    return this.reports.statusSummary(toRange(q), ReportController.reportScope(user, q.depotIds));
  }

  @ApiOkResponse({ type: TimeAreaResponseDto })
  @Get('time-area')
  @ApiOperation({
    summary: 'Orders by weekday and hour, and by delivery city, for a window (sales only)',
  })
  timeArea(
    @Query() q: TimeAreaQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<TimeAreaReport> {
    return this.reports.timeArea(toRange(q), ReportController.reportScope(user, q.depotIds));
  }

  @ApiOkResponse({ type: RecentActivityResponseDto })
  @Get('recent-activity')
  @ApiOperation({
    summary: 'The orders touched most recently (number, status, total, channel; no customer data)',
  })
  recentActivity(
    @Query() q: RecentActivityQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<RecentActivityReport> {
    return this.reports.recentActivity(
      q.limit ?? 20,
      ReportController.reportScope(user, q.depotIds),
    );
  }

  @ApiOkResponse({ type: TopCustomersResponseDto })
  @InternalCallers('dashboard')
  @Get('top-customers')
  @ApiOperation({ summary: 'Highest-spending customers (FR-097)' })
  topCustomers(
    @Query() q: TopReportQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ReportRangeView & { items: CustomerSales[] }> {
    return this.reports.topCustomers(
      toRange(q),
      q.limit ?? 10,
      ReportController.reportScope(user, q.depotIds),
    );
  }

  @ApiOkResponse({ type: TopDepotsResponseDto })
  @InternalCallers('dashboard')
  @Get('top-depots')
  @ApiOperation({ summary: 'Highest-revenue depots (FR-098)' })
  topDepots(
    @Query() q: TopReportQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ReportRangeView & { items: DepotSales[] }> {
    return this.reports.topDepots(
      toRange(q),
      q.limit ?? 10,
      ReportController.reportScope(user, q.depotIds),
    );
  }

  @ApiOkResponse({ type: ShippingByDepotResponseDto })
  @Can('orderReportsFinance')
  @Get('shipping-by-depot')
  @ApiOperation({ summary: 'Shipping (ongkir) billed per depot (reconciliation 22a)' })
  shippingByDepot(
    @Query() q: RangeReportQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ReportRangeView & { items: DepotShipping[] }> {
    return this.reports.shippingByDepot(toRange(q), ReportController.reportScope(user));
  }

  @ApiOkResponse({ type: RefundsByDepotResponseDto })
  @Can('orderReportsFinance')
  @Get('refunds-by-depot')
  @ApiOperation({ summary: 'Refunds settled per depot (reconciliation 22a)' })
  refundsByDepot(
    @Query() q: RangeReportQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ReportRangeView & { items: DepotRefund[] }> {
    return this.reports.refundsByDepot(toRange(q), ReportController.reportScope(user));
  }

  // The three below also serve the owner of the depots asked about (owner, 2026-12-29), held to
  // their own by `reportScope` and by DepotScopeGuard.
  @ApiOkResponse({ type: RatingByDepotResponseDto })
  @Can('orderReports')
  @OwnerCan('orderReportsDepot')
  @InternalCallers('dashboard')
  @Get('rating-by-depot')
  @ApiOperation({ summary: 'Average customer rating per depot (compare 14d)' })
  ratingByDepot(
    @Query() q: RangeReportQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ReportRangeView & { items: DepotRating[] }> {
    return this.reports.ratingByDepot(toRange(q), ReportController.reportScope(user));
  }

  @ApiOkResponse({ type: DepotRatingsReportResponseDto })
  @Can('orderReports')
  @OwnerCan('orderReportsDepot')
  @Get('depot-ratings')
  @ApiOperation({
    summary: "One depot's ratings: average, star distribution, recent reviews (14b)",
  })
  depotRatings(@Query() q: DepotRatingsQueryDto): Promise<DepotRatingsReport> {
    return this.reports.depotRatings(q.depotId, toRange(q));
  }

  @ApiOkResponse({ type: RevenueByProductReportResponseDto })
  @Get('revenue-by-category')
  @ApiOperation({ summary: 'Revenue share per product (22b; per-product — no category column)' })
  revenueByCategory(
    @Query() q: TopReportQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<RevenueByProductReport> {
    return this.reports.revenueByProduct(
      toRange(q),
      q.limit ?? 10,
      ReportController.reportScope(user, q.depotIds),
    );
  }

  @ApiOkResponse({ type: RetentionCohortReportResponseDto })
  @Get('retention-cohort')
  @ApiOperation({ summary: 'Customer retention by first-order-month cohort (22b)' })
  retentionCohort(
    @Query() q: RangeReportQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<RetentionCohortReport> {
    return this.reports.retentionCohort(toRange(q), ReportController.reportScope(user));
  }

  @ApiOkResponse({ type: DepotDailyReportResponseDto })
  @Can('orderReportsDepot')
  @Get('depot-daily')
  @ApiOperation({ summary: 'Depot daily operations report (design 2d Laporan harian)' })
  // H-16 owns the "no date given" default (WIB today), in the service — not here.
  depotDaily(@Query() q: DepotDailyQueryDto): Promise<DepotDailyReport> {
    return this.reports.depotDaily(q.depotId, q.date);
  }

  /**
   * The day's orders, one row each, for the export button on the daily report.
   *
   * Returns rows rather than a rendered file: the console already owns CSV formatting (and
   * the locale that decides the separator), so a server-rendered file would be a second
   * place to keep those rules in step.
   *
   * B-8: `depotId` comes from the client and `DEPOT_REPORT_ROLES` includes KEPALA_DEPOT, so
   * this is checked against the CALLER. The neighbouring `depot-daily` has the same hole and
   * is left alone — that is main's surface — but it returns aggregates, while this returns
   * every customer's name and every courier's name for a day. Widening one depot's report
   * into another depot's customer list is a different order of mistake.
   */
  @ApiOkResponse({ type: DepotDailyRowResponseDto, isArray: true })
  @Can('orderReportsDepot')
  @Get('depot-daily/export')
  @ApiOperation({ summary: "The day's orders behind the daily report, one row per order" })
  // Same as depotDaily above: the "no date given" default is WIB today, decided in the
  // service. A `new Date().toISOString().slice(0,10)` here would be the UTC today, and
  // before 07:00 WIB the export would offer a different day than the screen it sits on.
  depotDailyExport(@Query() q: DepotDailyQueryDto, @CurrentUser() user: AuthenticatedUser) {
    assertDepotAccess(user, q.depotId);
    return this.reports.depotDailyRows(q.depotId, q.date);
  }

  /**
   * The daily report as a printable PDF.
   *
   * Gated exactly like the export above and for the same reason: it carries every customer's
   * and courier's name for the day, so `depotId` is checked against the CALLER, not trusted.
   */
  @ApiOkResponse({
    description: 'The daily report as a PDF.',
    content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } },
  })
  @Can('orderReportsDepot')
  @Get('depot-daily/pdf')
  @ApiOperation({ summary: 'The daily report as a printable PDF sheet' })
  async depotDailyPdf(
    @Query() q: DepotDailyPdfQueryDto,
    @CurrentUser() user: AuthenticatedUser,
    @Res() res: Response,
  ): Promise<void> {
    assertDepotAccess(user, q.depotId);
    const { file, day } = await this.reports.depotDailyPdf(q.depotId, q.date, q.label);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="laporan-harian-${day}.pdf"`);
    res.send(file);
  }

  /**
   * The /hq/reports/export table as a PDF. Same capability as the screen itself
   * (`orderReports`) — this carries no row the caller could not already read as Excel/CSV.
   */
  @ApiOkResponse({
    description: 'The revenue-export table as a PDF.',
    content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } },
  })
  @Can('orderReports')
  @Post('revenue-export/pdf')
  @ApiOperation({ summary: 'The HQ revenue-export table as a printable PDF sheet' })
  async revenueExportPdf(@Body() dto: RevenueExportPdfDto, @Res() res: Response): Promise<void> {
    const file = await this.reports.revenueExportPdf(dto);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="pendapatan-${dto.group}.pdf"`);
    res.send(file);
  }

  @ApiOkResponse({ type: DepotWeeklyReportResponseDto })
  @Can('orderReportsDepot')
  @Get('depot-weekly')
  @ApiOperation({ summary: 'Depot weekly operations report (design 7d Laporan mingguan)' })
  depotWeekly(@Query() q: DepotWeeklyQueryDto): Promise<DepotWeeklyReport> {
    return this.reports.depotWeekly(
      q.depotId,
      q.from ? new Date(q.from) : undefined,
      q.to ? new Date(q.to) : undefined,
    );
  }

  @ApiOkResponse({ type: DepotCompareReportResponseDto })
  @Can('orderReports')
  @OwnerCan('orderReportsDepot')
  @Get('depot-compare')
  @ApiOperation({ summary: 'Cross-depot comparison: orders + revenue per depot (design 14d)' })
  depotCompare(
    @Query() q: DepotCompareQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DepotCompareReport> {
    const ids = q.depotIds
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    // Net profit subtracts payroll: payrollRead's (owner decision 2026-11-19).
    return this.reports.reportsDepotCompare(ids, toRange(q), can('payrollRead', user.role, ids));
  }

  // `orderReportsDepot`, like its daily sibling: this is the monthly review the depot console's
  // "Tinjauan bulanan" door (a depot head's, `dailyClose`) opens, and the class-level
  // `orderReports` shut that role out with a 403 behind a door the menu drew. A depot head
  // reads THEIR depot only, so the row is checked against the caller — the daily report leaves
  // that to the scope guard, and a widened read should not rest on one layer.
  @ApiOkResponse({ type: DepotMonthlyReportResponseDto })
  @Can('orderReportsDepot')
  @InternalCallers('dashboard')
  @Get('depot-monthly')
  @ApiOperation({ summary: "One depot's monthly ops review (orders/revenue/active customers)" })
  depotMonthly(
    @Query() q: DepotMonthlyQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DepotMonthlyReport> {
    assertDepotAccess(user, q.depotId);
    // The payroll line, net cash flow and net profit are payrollRead's (owner decision
    // 2026-11-19). A depot head reads this review and does not hold it.
    return this.reports.reportsDepotMonthly(
      q.depotId,
      q.month,
      can('payrollRead', user.role, [q.depotId]),
    );
  }

  /**
   * Gallons delivered per local day, for hr-service's daily sales bonus (depot SOP).
   *
   * No end-user token — the caller is a payroll run, authenticated by the shared
   * INTERNAL_SERVICE_KEY. `@Public()` is required because this controller carries a
   * class-level `@Roles(...)`; InternalAuthGuard is then the sole (fail-closed) auth.
   */
  @ApiOkResponse({ type: InternalDepotDailyGallonsResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/depot-daily-gallons')
  @ApiOperation({ summary: 'Gallons delivered per local day for a depot (internal service auth)' })
  async internalDepotDailyGallons(
    @Query() q: DepotDailyGallonsQueryDto,
  ): Promise<{ depotId: string; days: { day: string; gallons: number }[] }> {
    return {
      depotId: q.depotId,
      days: await this.reports.depotDailyGallons(q.depotId, q.from, q.to),
    };
  }

  /**
   * The closing report's sales side and the day's meter, for depot-service. Internal key only:
   * it carries every buyer's name for the day, and depot-service has already checked that the
   * reader may see this depot.
   */
  @ApiOkResponse({ description: '`{ depotId, date, notas, truncated, meter }`; `truncated` = more than 2,000 notas.' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/closing-sales')
  @ApiOperation({ summary: "One depot's notas and meter for one day (internal service auth)" })
  async internalClosingSales(@Query() q: DepotDailyQueryDto) {
    const sales = await this.reports.closingSales(q.depotId, q.date);
    // The meter is read for the day the sales RESOLVED, not for a second "today" of its own.
    return { ...sales, meter: await this.meter.reconcileNamed(q.depotId, sales.date) };
  }

  /**
   * HD-6 H2: per-depot sales for the AI read API. Internal key only; the caller (dashboard-service)
   * has already narrowed the depot list to what the asker may read, per day range, so this route
   * answers for exactly the depots and instants it is given. Live orders only: no imported history.
   */
  @ApiOkResponse({ description: '`{ items: DepotSalesSummary[] }`; a depot with no orders is absent.' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/depot-sales-summary')
  @ApiOperation({ summary: 'Per-depot sales, cancelled and delivered counts for a window (internal service auth)' })
  internalDepotSalesSummary(
    @Query() q: DepotSalesSummaryQueryDto,
  ): Promise<{ items: DepotSalesSummary[] }> {
    return this.reports.depotSalesSummary(
      { from: new Date(q.from), to: new Date(q.to) },
      q.depotIds.split(','),
    );
  }

  /**
   * HD-AK1b: each depot's first and last order of every business-zone day in the window, for the AI read
   * API's D-01 (depot-day status). Internal key only; the caller has narrowed the depots to what the asker may read.
   */
  @ApiOkResponse({ description: '`{ items: DepotOrderDay[] }`; a depot-day with no counted order is absent.' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/depot-order-days')
  @ApiOperation({ summary: 'First and last order per depot and local day for a window (internal service auth)' })
  internalDepotOrderDays(@Query() q: DepotSalesSummaryQueryDto): Promise<{ items: DepotOrderDay[] }> {
    return this.reports.depotOrderDays({ from: new Date(q.from), to: new Date(q.to) }, q.depotIds.split(','));
  }

  /** HD-6 H2: every product's line value for the window (no top-N), for merging across stretches. */
  @ApiOkResponse({ description: '`{ items: ProductRevenue[] }`; 422 past 2000 products.' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/product-revenue-all')
  @ApiOperation({ summary: 'All products by line value for a window (internal service auth)' })
  internalProductRevenueAll(@Query() q: DepotSalesSummaryQueryDto) {
    return this.reports.productRevenueAll(
      { from: new Date(q.from), to: new Date(q.to) },
      q.depotIds.split(','),
    );
  }

  /** HD-6 H2: weekday x hour and EVERY delivery city for the window (no top-10), for merging across stretches. */
  @ApiOkResponse({ description: 'The time-area report with byArea holding every city; 422 past 2000 cities.' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/time-area-all')
  @ApiOperation({ summary: 'Orders by weekday, hour and every city for a window (internal service auth)' })
  internalTimeAreaAll(@Query() q: DepotSalesSummaryQueryDto) {
    return this.reports.timeAreaAll(
      { from: new Date(q.from), to: new Date(q.to) },
      q.depotIds.split(','),
    );
  }

  /**
   * HD-6 H2: one depot's month as arus kas (F2): the same figure the monthly review prints, with
   * the payroll term included. Internal key only, because the caller decides who may see payroll
   * (the asker's `payrollRead`) before it asks.
   */
  @ApiOkResponse({ description: '`{ depotId, month, netRevenueIdr, netCashFlowIdr }`; netCashFlowIdr is null when a cost term is unreadable.' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/depot-cash-flow')
  @ApiOperation({ summary: "One depot's net cash flow for a month (internal service auth)" })
  async internalDepotCashFlow(@Query() q: DepotMonthlyQueryDto): Promise<{
    depotId: string;
    month: string;
    netRevenueIdr: number;
    netCashFlowIdr: number | null;
  }> {
    const r = await this.reports.reportsDepotMonthly(q.depotId, q.month, true);
    return { depotId: q.depotId, month: q.month, netRevenueIdr: r.netRevenueIdr, netCashFlowIdr: r.netCashFlowIdr };
  }

  /**
   * PLP-13: of the given order ids, those that still count as sales. Internal-key only: the
   * caller is dashboard-service reconciling refunds against revenue for the network P&L.
   * POST because the list is long; it reads and changes nothing.
   */
  @ApiOkResponse({ type: InternalCountingOrdersResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/counting-orders')
  @HttpCode(200)
  @ApiOperation({ summary: 'Which of these orders still count as sales (internal service auth)' })
  async internalCountingOrders(
    @Body() body: CountingOrdersDto,
  ): Promise<{ orderIds: string[] }> {
    return { orderIds: await this.reports.countingOrderIds(body.orderIds) };
  }

  /**
   * Who is in an activity segment — the audience crm broadcasts to (design 21d).
   *
   * Internal-key only, and deliberately not a bearer route: the caller is crm resolving a
   * campaign audience, and the customers it gets back are a mailing list, not a report a
   * console should be able to page through. `truncated` says the segment outgrew the cap,
   * so crm can refuse rather than message part of it.
   */
  @ApiOkResponse({ type: InternalSegmentCustomersResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/segment-customers')
  @ApiOperation({ summary: 'Customer ids in an activity segment (internal service auth)' })
  internalSegmentCustomers(
    @Query() q: SegmentEstimateQueryDto,
  ): Promise<{ customerIds: string[]; truncated: boolean }> {
    return this.reports.segmentCustomers(q);
  }

  /**
   * The rows behind a scheduled revenue report, for admin-service's report sweep (15c).
   *
   * Internal-key: the caller is cron, which holds no bearer. The same aggregates are
   * already readable by the reporting roles through the routes above — this route exists
   * because a scheduler has no token, not because the data is more open.
   */
  @ApiOkResponse({ type: InternalExportRowsResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/export-rows')
  @ApiOperation({ summary: 'Revenue rows for a scheduled report (internal service auth)' })
  async internalExportRows(
    @Query() q: ExportRowsQueryDto,
  ): Promise<{
    rows: { key: string; label: string; orders: number; revenue: number }[];
    truncated: boolean;
  }> {
    return this.reports.exportRows(q.dataset, toRange(q));
  }

  /**
   * The table behind a scheduled ORDERS_DETAIL / NEW_VS_REPEAT report, in the shared
   * `{ columns, rows, truncated }` shape. Internal-key for the same reason as
   * `internal/export-rows`: the caller is cron and holds no bearer.
   */
  @ApiOkResponse({ type: InternalReportTableResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/report-table')
  @ApiOperation({ summary: 'Table rows for a scheduled report (internal service auth)' })
  internalReportTable(@Query() q: ReportTableQueryDto): Promise<ReportTable> {
    // Meter data is reconciled by MeterService; everything else is built from orders.
    return q.dataset === 'METER_READINGS'
      ? this.meter.reportTable(toRange(q))
      : this.reports.reportTable(q.dataset, toRange(q));
  }

  /**
   * Depot SOP: the twice-daily sales update, fired by cron (13:00 and 18:00 WIB).
   *
   * Internal-key only, like the gallon aggregate above — the caller is a scheduler, not a
   * signed-in user. Returns the counts so the cron log says what actually went out.
   */
  @ApiOkResponse({ type: InternalDailySalesBroadcastResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/daily-sales-broadcast/:slot')
  @ApiOperation({ summary: "Send each depot today's gallon count (internal service auth)" })
  internalDailySalesBroadcast(
    // A path segment, not a body: `sweep.sh` posts `--post-data=''` with no content-type,
    // so a body DTO would arrive empty and 400 on every cron tick. It also gives the two
    // slots separate sweep locks, which is what you want — siang must not block sore.
    @Param('slot') slot: string,
  ): Promise<DailySalesBroadcastResult> {
    if (slot !== 'pagi' && slot !== 'siang' && slot !== 'sore') {
      throw new BadRequestException('slot must be pagi, siang or sore');
    }
    return this.reports.broadcastDailySales(slot);
  }

  @ApiOkResponse({ type: AudienceReach3ResponseDto })
  @Can('audienceReach')
  @Get('audience-reach')
  @ApiOperation({ summary: 'Opt-in reachable customer count for a broadcast audience (10d)' })
  audienceReach(
    @Query() q: AudienceReachQueryDto,
  ): Promise<{ depotId: string | null; count: number }> {
    return this.reports.audienceReach(q.depotId);
  }

  @ApiOkResponse({ type: SegmentEstimate3ResponseDto })
  @Can('audienceReach')
  @Get('segment-estimate')
  @ApiOperation({
    summary: 'Live size of an activity-based segment: recency/frequency/depot (21d)',
  })
  segmentEstimate(@Query() q: SegmentEstimateQueryDto): Promise<{
    count: number;
    recencyDays: number | null;
    minOrders: number | null;
    depotId: string | null;
  }> {
    return this.reports.segmentEstimate(q);
  }

  @ApiOkResponse({ type: ResellerRollupReportResponseDto })
  @Get('reseller-rollup')
  @ApiOperation({ summary: 'Per-reseller monthly achievement rollup (volume/prev/orders/last)' })
  resellerRollup(@Query() q: ResellerRollupQueryDto): Promise<ResellerRollupReport> {
    const ids = q.customerIds
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return this.reports.resellerRollup(q.depotId, q.month, ids);
  }

  @ApiOkResponse({ type: CustomerResponseDto })
  @Can('hqBackOffice')
  @Get('customer/:customerId')
  @ApiOperation({ summary: 'One customer lifetime value + recent orders (17e Customer 360)' })
  customer(@Param('customerId', ParseUUIDPipe) customerId: string): Promise<CustomerSummary> {
    return this.reports.customerSummary(customerId);
  }
}
