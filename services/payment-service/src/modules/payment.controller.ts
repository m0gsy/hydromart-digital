import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Logger,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
  UploadedFile,
  UseFilters,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiConsumes,
  ApiOkResponse,
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';

import {
  AuthenticatedUser,
  Can,
  CurrentUser,
  DomainError,
  InternalAuthGuard,
  InternalCallers,
  OwnerCan,
  Public,
  SelfScoped,
  SNIFFED_MIME,
  sniffFileType,
  UPLOAD_LIMITS,
} from '@hydromart/platform';

import { PAYMENT_TOKENS } from '../application/tokens';
import { StoragePort } from '../application/ports/storage.port';
import { proofKeyFromUrl } from '../domain/payment-proof';
import { PaymentProofRetentionService } from '../application/services/payment-proof-retention.service';
import { MulterExceptionFilter } from './multer-exception.filter';
import { ProofLinkInterceptor } from './proof-link.interceptor';
import { TrackedOrderGuard, TrackedRequest } from './tracked-order.guard';

import {
  PaymentExpirySweepResult,
  PaymentReminderSweepResult,
  PaymentUnconfirmedSweepResult,
  MoneyDepotRow,
  PaymentService,
  RefundQueueRow,
  RevenueMethodRow,
  UnsettledAging,
  PersonPaymentExport,
} from '../application/services/payment.service';
import {
  CashCollectedSummary,
  OrderCashRow,
  PaymentRecord,
  UnsettledMethodAggregate,
} from '../application/ports/payment.repository';
import { Page } from '../application/pagination';
import {
  CashByOrderDto,
  CashCollectedQueryDto,
  ConfirmPaymentDto,
  DepotCashQueryDto,
  VoidForOrderDto,
  PaymentForWaOrderDto,
  TrackedProofResponseDto,
  InitiatePaymentDto,
  ListPaymentsQueryDto,
  PaymentsForOrdersDto,
  PurgeProofsDto,
  DepotMoneyQueryDto,
  DepotMoneyRowsQueryDto,
  DepotRefundsQueryDto,
  RefundCountsQueryDto,
  PaymentWebhookDto,
  RefundPaymentDto,
  RejectRefundDto,
  StaffInitiatePaymentDto,
  UnsettledByMethodQueryDto,
  RefundRulesDto,
  ProofLinkResponseDto,
  PdpPaymentExportResponseDto,
  PdpSubjectDto,
} from './dto/payment.dto';
import {
  CashByOrderResponseDto,
  ExpirePendingPaymentsResponseDto,
  RemindPendingPaymentsResponseDto,
  FlagUnconfirmedPaymentsResponseDto,
  InternalExportRowsResponseDto,
  CashCollectedResponseDto,
  PagedPaymentResponseDto,
  PagedRefundQueueResponseDto,
  PaymentResponseDto,
  PurgeProofsResponseDto,
  DepotRefundsByOrderResponseDto,
  DepotRefundsResponseDto,
  RefundCountsResponseDto,
  UnsettledAgingResponseDto,
  UnsettledMethodAggregateResponseDto,
  Webhook3ResponseDto,
} from './dto/responses.generated.dto';

// Refunds, the refund-approval queue (feature 14a) and the HQ settlement dashboard
// (design 6a) used to carry hand-written role arrays here, invisible to the shared map
// and untunable by a super admin. They are now three capabilities — refundIssue stays
// deliberately wider than refundQueue so whoever raises a refund is not whoever signs
// it off. The franchise owner of the depot is outside that split (owner, 2026-12-29): it is their
// own money, so `ownerMoney` opens all of it at the depots they own, checked in the service.

/** A transfer receipt photographed on a phone. Same ceiling the PoD upload uses. */
const MAX_PROOF_BYTES = 5 * 1024 * 1024;

type ProofExt = Exclude<NonNullable<ReturnType<typeof sniffFileType>>, 'pdf'>;

/**
 * H-20: `file.mimetype` is whatever the client typed into the multipart part. Trust the bytes:
 * the bucket serves what lands there straight back to a browser, so an .html or an .svg wearing
 * an image/jpeg label is a stored XSS aimed at the operator opening it.
 */
function proofExt(file: Express.Multer.File): ProofExt {
  const sniffed = sniffFileType(file.buffer);
  if (!sniffed || sniffed === 'pdf') {
    throw new BadRequestException('unsupported file type (allowed: jpeg, png, webp)');
  }
  return sniffed;
}

@ApiTags('Payments')
@ApiBearerAuth()
// F-001: every payment row leaves with an expiring receipt link, never the stored address.
@UseInterceptors(ProofLinkInterceptor)
@Controller({ path: 'payments', version: '1' })
export class PaymentController {
  private readonly logger = new Logger(PaymentController.name);

  constructor(
    private readonly payments: PaymentService,
    private readonly proofRetention: PaymentProofRetentionService,
    @Inject(PAYMENT_TOKENS.Storage) private readonly storage: StoragePort,
  ) {}

  @ApiOkResponse({ type: PaymentResponseDto })
  @SelfScoped()
  @Post()
  @ApiOperation({ summary: 'Initiate a payment for an order' })
  initiate(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: InitiatePaymentDto,
  ): Promise<PaymentRecord> {
    return this.payments.initiate(user.sub, dto);
  }

  // Counter sale: the cashier records the payment for the buyer, so customerId comes from
  // the body rather than the token. A sibling route, not a branch inside the customer one —
  // the amount is still validated against the authoritative order total in the service.
  @ApiOkResponse({ type: PaymentResponseDto })
  @Post('staff')
  @Can('paymentSettle')
  @ApiOperation({ summary: 'Initiate a payment on behalf of a customer (counter sale)' })
  initiateForCustomer(
    @Body() dto: StaffInitiatePaymentDto,
    @Headers('authorization') authorization: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<PaymentRecord> {
    // C2: the cashier's own token, so the service can ask depot-service which drawer THEY
    // have open. Deliberately not a body field — see `CashierShiftPort`.
    // PAY-4: the cashier is not the buyer. Their right to open this payment is the
    // `paymentSettle` capability above, so the ownership check is told to stand down here
    // and only here.
    // And whose order it may be is the caller's depot (`staffActor`), set last so no body can name it.
    return this.payments.initiate(dto.customerId, {
      ...dto,
      atCounter: true,
      staffFor: true,
      authorization,
      staffActor: user,
    });
  }

  // Voiding a counter sale gives the buyer their money back. Internal-key only, and
  // deliberately not behind `refundIssue`: the cashier doing the void is not a manager, and
  // making them fetch one would leave the buyer waiting at the till with no refund.
  @ApiOkResponse({ type: PaymentResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/void-for-order')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Reverse a voided counter sale's payment (internal service auth)" })
  voidForOrder(@Body() dto: VoidForOrderDto): Promise<PaymentRecord | null> {
    return this.payments.voidForOrder(dto.orderId, dto.reason, dto.changedBy ?? 'order-service');
  }

  /**
   * WhatsApp ordering: order-service makes sure a WhatsApp order has its active payment (a
   * PENDING CASH row for the courier to collect, a PENDING QRIS row for the proof). Internal-key
   * only; the buyer and the total are read from the order, never from this body.
   */
  @ApiOkResponse({ type: PaymentResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/for-wa-order')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Ensure a WhatsApp order's active payment (internal service auth)" })
  forWaOrder(@Body() dto: PaymentForWaOrderDto): Promise<PaymentRecord> {
    return this.payments.ensureForWhatsAppOrder(dto.orderId, dto.method);
  }

  /**
   * K2.2: the stale-payment sweep, for the scheduler (crond holds no bearer).
   *
   * Not merely housekeeping — an abandoned PENDING attempt locks its order out of every
   * other payment method, because `initiate` refuses while an active one exists.
   */
  @ApiOkResponse({ type: ExpirePendingPaymentsResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/expire-pending')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Fail non-cash payments left PENDING too long (internal service auth)' })
  expirePending(): Promise<PaymentExpirySweepResult> {
    return this.payments.expireStalePending(new Date());
  }

  /** Paid for 30-90 minutes yet the order is still unconfirmed: tell the depot. Hourly. */
  @ApiOkResponse({ type: FlagUnconfirmedPaymentsResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/flag-unconfirmed')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Flag settled payments whose order never confirmed (internal service auth)',
  })
  flagUnconfirmed(): Promise<PaymentUnconfirmedSweepResult> {
    return this.payments.flagUnconfirmed(new Date());
  }

  /**
   * Halfway to expiry, nudge the buyer. Hourly; each payment falls in exactly one tick's
   * window of ages (see `remindStalePending`).
   */
  @ApiOkResponse({ type: RemindPendingPaymentsResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/remind-pending')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remind buyers of payments half-way to expiry (internal service auth)' })
  remindPending(): Promise<PaymentReminderSweepResult> {
    return this.payments.remindStalePending(new Date());
  }

  /**
   * UU PDP retention for transfer receipts, driven by admin-service's purge engine
   * (dataset `payment_proof`). The cutoff is the policy's, not this service's; the payment row
   * stays as a financial record and only the photo of somebody's banking app goes.
   */
  @ApiOkResponse({ type: PurgeProofsResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/purge-proofs')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete receipt photos older than the cutoff (internal, UU PDP)' })
  async purgeProofs(@Body() dto: PurgeProofsDto): Promise<{ purged: number }> {
    return this.proofRetention.purgeOlderThan(new Date(dto.cutoff));
  }

  /** F-019: one person's payments, for a PDP export. The receipt leaves as a link that expires. */
  @ApiOkResponse({ type: PdpPaymentExportResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/pdp-export')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "One person's payments, for a PDP export (internal service auth)" })
  pdpExport(
    @Body() dto: PdpSubjectDto,
  ): Promise<{ items: PersonPaymentExport[]; truncated: boolean }> {
    return this.payments.exportPerson(dto.customerId);
  }

  /**
   * K2.3: a cancelled order's money leg. Internal-key only — order-service is the caller.
   *
   * Separate from `void-for-order` on purpose: a counter void hands cash back at the till
   * and must not park for approval, while a delivery cancellation has no till and goes
   * through the normal refund path, HQ threshold and all.
   *
   * And separate from `expire-pending` above, which reaches the same PENDING row by AGE
   * rather than by decision: a cancellation settles it now, the sweep settles the ones
   * nobody ever cancelled.
   */
  @ApiOkResponse({ type: PaymentResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/cancel-for-order')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Settle a cancelled order's payment (internal service auth)" })
  cancelForOrder(@Body() dto: VoidForOrderDto): Promise<PaymentRecord | null> {
    return this.payments.cancelForOrder(dto.orderId, dto.reason, 'order-service');
  }

  /** D1: a failed delivery whose courier still holds the cash parks the refund for HQ. */
  @ApiOkResponse({ type: PaymentResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/request-refund-for-order')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Park the refund of a cancelled order for HQ (internal service auth)' })
  requestRefundForOrder(@Body() dto: VoidForOrderDto): Promise<PaymentRecord | null> {
    return this.payments.requestRefundForOrder(dto.orderId, dto.reason, 'order-service');
  }

  // Shift close asks this: how much cash should be in THIS depot's drawer right now.
  // Internal-key only — depot-service is the caller, and the answer decides whether a
  // cashier is short. Declared before ':id' so the static segment wins.
  @ApiOkResponse({ type: CashCollectedResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/depot-cash')
  @ApiOperation({ summary: "Sum a depot's PAID cash over a window (internal service auth)" })
  depotCash(@Query() query: DepotCashQueryDto): Promise<CashCollectedSummary> {
    return this.payments.depotCashCollected(
      query.depotId,
      {
        from: query.from ? new Date(query.from) : undefined,
        to: query.to ? new Date(query.to) : undefined,
      },
      // C2: when the caller names a shift it is asking for that DRAWER, not the depot.
      query.cashierShiftId,
    );
  }

  /**
   * The same collected-by-method aggregate as the bearer route below, for the scheduled
   * report sweep (design 15c). Internal-key because cron holds no token — not because the
   * figure is more open than `settlementRead` already makes it.
   *
   * Flattened to the label/orders/revenue shape order-service's export rows use, so the
   * sweep writes one spreadsheet layout no matter which grouping produced the numbers.
   */
  @ApiOkResponse({ type: InternalExportRowsResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/export-rows')
  @ApiOperation({ summary: 'Collected revenue per method as report rows (internal service auth)' })
  async internalExportRows(
    @Query() query: UnsettledByMethodQueryDto,
  ): Promise<{ rows: { label: string; orders: number; revenue: number }[] }> {
    const items = await this.payments.revenueByMethod({
      from: query.from ? new Date(query.from) : undefined,
      to: query.to ? new Date(query.to) : undefined,
    });
    return { rows: items.map((i) => ({ label: i.method, orders: i.count, revenue: i.amount })) };
  }

  // The depot daily report asks this: of the day's delivery orders, which ones did the
  // courier actually bring cash back for. Internal-key only, and a POST because the id set
  // is the request body — see CashByOrderDto. Declared before ':id' so the static wins.
  @ApiOkResponse({ type: CashByOrderResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @HttpCode(HttpStatus.OK)
  @Post('internal/cash-collected')
  @ApiOperation({ summary: 'PAID cash per order over a set of orders (internal service auth)' })
  cashCollectedByOrder(
    @Body() dto: CashByOrderDto,
  ): Promise<CashCollectedSummary & { byOrder: OrderCashRow[] }> {
    return this.payments.cashCollected(dto.orderIds);
  }

  /*
   * Depot payment reconciliation (`/dashboard/payment-recon`): the payments recorded
   * against a page of the depot's own orders.
   *
   * The depot cannot come from the payment row — `depotId` is set only for a counter sale,
   * deliberately, because a delivery order's money belongs to the order and not to a till.
   * Filtering payments by depot would therefore have answered with the till and labelled it
   * the depot. The caller sends the ids of orders it already read under its own depot scope,
   * and this answers for exactly those.
   *
   * `depotFinance` because that is the capability that opens the screen this serves;
   * `paymentSettle` would 403 the SUPERVISOR and DIREKTUR who may read it. POST with the id
   * set in the body, like `internal/cash-collected` above. Declared before ':id'.
   */
  @ApiOkResponse({ type: PaymentResponseDto, isArray: true })
  @InternalCallers('order')
  @Post('for-orders')
  @HttpCode(HttpStatus.OK)
  @Can('depotFinance')
  @ApiOperation({ summary: 'Payments recorded against a set of orders (depot reconciliation)' })
  listForOrders(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: PaymentsForOrdersDto,
  ): Promise<PaymentRecord[]> {
    return this.payments.listForOrders(dto.orderIds, user);
  }

  /*
   * Fraud scan (15b): customers with repeated settled refunds in a window.
   *
   * Internal-key — the caller is admin-service's scheduled scan, which holds no token. It
   * asks for a THRESHOLD rather than a list, so the answer is a review queue and never a
   * customer export. Declared before ':id'.
   */
  /**
   * CA-2-59: money refunded per depot in a window, for the head-office P&L.
   *
   * Internal key, not a user capability: the caller is dashboard-service composing a
   * network report and holds no token for any of these depots. Declared before ':id'.
   */
  @ApiOkResponse({ type: DepotRefundsResponseDto, isArray: true })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/depot-refunds')
  @ApiOperation({ summary: 'Refunded money per depot over a window (internal service auth)' })
  async depotRefunds(
    @Query() query: DepotRefundsQueryDto,
  ): Promise<{ depotId: string; refundedIdr: number }[]> {
    const ids = query.depotIds
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    return this.payments.refundedTotalByDepot(ids, new Date(query.from), new Date(query.to));
  }

  /** PLP-13: the same refunds per order, so the P&L can drop those of orders no longer counted. */
  @ApiOkResponse({ type: DepotRefundsByOrderResponseDto, isArray: true })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/depot-refunds-by-order')
  @ApiOperation({ summary: 'Refunded money per order over a window (internal service auth)' })
  async depotRefundsByOrder(
    @Query() query: DepotRefundsQueryDto,
  ): Promise<{ depotId: string; orderId: string; refundedIdr: number }[]> {
    const ids = query.depotIds
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    return this.payments.refundedByOrder(ids, new Date(query.from), new Date(query.to));
  }

  /**
   * HD-6 H2: collected / pending / refunded money by the depot of the ORDER (a counter sale names
   * its drawer; a delivery order's depot is read from order-service), for the AI read API. The
   * caller has already cut the depot list and the window to what the asker may read.
   */
  @ApiOkResponse({ description: '`{ rows, unplaced }`: rows by depot, channel, method (and age or order); unplaced = paid orders with no depot, counted nowhere.' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/depot-money')
  @ApiOperation({ summary: 'Money by depot of the order over a window (internal service auth)' })
  depotMoney(
    @Query() query: DepotMoneyQueryDto,
  ): Promise<{ rows: MoneyDepotRow[]; unplaced: { orders: number; amountIdr: number } }> {
    return this.payments.moneyByDepot(
      query.kind,
      query.depotIds.split(','),
      new Date(query.from),
      new Date(query.to),
    );
  }

  /**
   * The closing report's "Uang masuk": what `depot-money?kind=collected` sums for one depot, one
   * row per order and method, for depot-service. It carries order ids and amounts, no person.
   */
  @ApiOkResponse({ description: '`{ rows: [{ orderId, channel, method, amountIdr, count, paidAt }] }`' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/depot-money-rows')
  @ApiOperation({ summary: "One depot's collected money in a window, by order and method (internal service auth)" })
  depotMoneyRows(@Query() query: DepotMoneyRowsQueryDto) {
    return this.payments.moneyRowsForDepot(query.depotId, new Date(query.from), new Date(query.to));
  }

  /**
   * The closing report's "Perlu dilihat": what `depot-money?kind=refunded` sums for one depot, one
   * row per order and method, for depot-service. A delivery order's refund is in it, placed by
   * the order's depot. It carries order ids and amounts, no person.
   */
  @ApiOkResponse({ description: '`{ rows: [{ orderId, channel, method, amountIdr, count }] }`' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/depot-refund-rows')
  @ApiOperation({ summary: "One depot's refunded money in a window, by order and method (internal service auth)" })
  depotRefundRows(@Query() query: DepotMoneyRowsQueryDto) {
    return this.payments.refundRowsForDepot(query.depotId, new Date(query.from), new Date(query.to));
  }

  @ApiOkResponse({ type: RefundCountsResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/refund-counts')
  @ApiOperation({ summary: 'Customers with repeated refunds in a window (internal service auth)' })
  async refundCounts(
    @Query() query: RefundCountsQueryDto,
  ): Promise<{ customers: { customerId: string; refunds: number; amountIdr: number }[] }> {
    return {
      customers: await this.payments.refundCountsByCustomer(
        new Date(query.from),
        new Date(query.to),
        query.minRefunds,
      ),
    };
  }

  @ApiOkResponse({ type: PagedPaymentResponseDto })
  @SelfScoped()
  @Get()
  @ApiOperation({ summary: "List the current customer's payments" })
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListPaymentsQueryDto,
  ): Promise<Page<PaymentRecord>> {
    return this.payments.listForCustomer(user.sub, query);
  }

  // Staff: read an order's payments to confirm receipt. Declared before ':id' so the
  // static 'for-order' segment wins. Not customer-scoped (staff act across customers).
  /*
   * O5: which methods this deployment can take. Declared before ':id' so the static
   * segment wins, and public: the checkout screen asks before anyone has an order, and the
   * answer is a property of the platform's configuration, not of a customer.
   */
  @ApiOkResponse({ description: 'Payment methods this deployment can accept.' })
  @Public()
  @Get('methods')
  @ApiOperation({ summary: 'Which payment methods are available' })
  methods(): Promise<Record<string, boolean>> {
    return this.payments.availableMethods();
  }

  @ApiOkResponse({ type: PagedPaymentResponseDto })
  @Get('for-order/:orderId')
  // J9: reading is not settling. `paymentSettle` 403'd the SUPERVISOR and
  // ASSISTANT_SUPERVISOR that `orderQueue` had already let into the screen this serves.
  @Can('paymentRead')
  @ApiOperation({ summary: "List an order's payments (staff, for settlement)" })
  // AUTHZ-B2: the caller now rides along, because `paymentRead` reaches four depot-scoped
  // roles and `:orderId` is invisible to DepotScopeGuard. See `listForOrderAs`.
  listForOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId', ParseUUIDPipe) orderId: string,
  ): Promise<Page<PaymentRecord>> {
    return this.payments.listForOrderAs(orderId, user);
  }

  /*
   * The same read for delivery-service, which decides cash-on-delivery at assignment.
   *
   * It cannot use the staff route above: `paymentSettle` excludes SUPERVISOR and
   * ASSISTANT_SUPERVISOR, who are allowed to dispatch, so forwarding the dispatcher's
   * bearer 403s for exactly the callers that need it. Internal key instead, and the SAME
   * service method — a second query here is a second answer waiting to disagree.
   */
  @ApiOkResponse({ type: PagedPaymentResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/for-order/:orderId')
  @ApiOperation({ summary: "List an order's payments (internal service auth)" })
  listForOrderInternal(
    @Param('orderId', ParseUUIDPipe) orderId: string,
  ): Promise<Page<PaymentRecord>> {
    return this.payments.listAll({ orderId, limit: 20 });
  }

  // HQ settlement dashboard (design 6a): network-wide unsettled payments grouped by
  // method. Declared before ':id' so the static segment wins. Read-only aggregate.
  @ApiOkResponse({ type: UnsettledMethodAggregateResponseDto, isArray: true })
  @Get('unsettled-by-method')
  @Can('settlementRead')
  @ApiOperation({ summary: 'Network unsettled payments grouped by method (finance/super-admin)' })
  unsettledByMethod(
    @Query() query: UnsettledByMethodQueryDto,
  ): Promise<UnsettledMethodAggregate[]> {
    return this.payments.unsettledByMethod({
      from: query.from ? new Date(query.from) : undefined,
      to: query.to ? new Date(query.to) : undefined,
    });
  }

  // The same unsettled money by how long it has waited (finance heatmap). Static segment, declared
  // before ':id'. Network-wide on purpose: payments are only depot-tagged for counter sales, and
  // the capability is held by head office and finance, who are not depot-scoped.
  @ApiOkResponse({ type: UnsettledAgingResponseDto })
  @Get('unsettled-aging')
  @Can('settlementRead')
  @ApiOperation({ summary: 'Network unsettled payments by method and age in WIB days (finance)' })
  unsettledAging(): Promise<UnsettledAging> {
    return this.payments.unsettledAging();
  }

  // HQ report export (design 10a): network-wide collected (PAID) revenue grouped by
  // method. Declared before ':id' so the static segment wins. Read-only aggregate.
  //
  // Response type widened by one member ('OTHER') vs the Swagger doc below — see
  // RevenueMethodRow — for an imported historical row the method text didn't recognise.
  @ApiOkResponse({ type: UnsettledMethodAggregateResponseDto, isArray: true })
  @Get('revenue-by-method')
  @Can('settlementRead')
  @ApiOperation({ summary: 'Network collected revenue grouped by method (finance/super-admin)' })
  revenueByMethod(@Query() query: UnsettledByMethodQueryDto): Promise<RevenueMethodRow[]> {
    return this.payments.revenueByMethod({
      from: query.from ? new Date(query.from) : undefined,
      to: query.to ? new Date(query.to) : undefined,
    });
  }

  /*
   * Courier COD deposit (design 2d/slice 9): PAID cash over the courier's delivered
   * orders — the "how much" for an end-of-shift settlement. Bearer is forwarded from
   * delivery-service; settlement roles (incl. STAFF_DEPOT) may read. Declared before
   * ':id' so the static segment wins.
   *
   * C1: answers with the PER-ORDER split as well as the total, because the expected
   * deposit is now `max(codAmount, cash PAID)` decided ONE ORDER AT A TIME. Two sums
   * cannot answer that: a courier who skipped "Terima uang" on one order and collected
   * an extra prepaid one in the same shift is owed the sum of both, and the aggregate
   * max would report only the larger. `total` is byte-identical to the old aggregate;
   * `count` is now orders-with-PAID-cash rather than payment rows, which no caller
   * reads — delivery-service takes `total` and `byOrder` only.
   */
  @ApiOkResponse({ type: CashByOrderResponseDto })
  @Get('cash-collected')
  @Can('paymentSettle')
  @ApiOperation({
    summary: 'PAID cash over a set of orders, total + per order (courier COD deposit)',
  })
  cashCollected(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: CashCollectedQueryDto,
  ): Promise<CashCollectedSummary & { byOrder: OrderCashRow[] }> {
    return this.payments.cashCollected(query.orderIds, user);
  }

  /*
   * Declared with the queue and before `:id`, and guarded the same way: whoever may watch
   * the queue may read the rule that fills it.
   */
  @ApiOkResponse({ type: RefundRulesDto })
  @Get('refunds/rules')
  @Can('refundQueueRead')
  @OwnerCan('ownerMoney')
  @ApiOperation({ summary: 'The refund rules the HQ queue states' })
  refundRules(): RefundRulesDto {
    return this.payments.refundRules();
  }

  // HQ refund-approval queue (feature 14a): cross-depot pending refunds above the HQ
  // threshold, newest first. Declared before ':id' so the static segment wins.
  @ApiOkResponse({ type: PagedRefundQueueResponseDto })
  @Get('refunds/queue')
  // Watching the queue is not deciding it: approve/reject below keep `refundQueue`.
  @Can('refundQueueRead')
  @OwnerCan('ownerMoney')
  @ApiOperation({ summary: 'List refunds awaiting approval (an owner: their own depots)' })
  listRefundQueue(
    @Query() query: ListPaymentsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<Page<RefundQueueRow>> {
    return this.payments.listRefundQueue(query, user);
  }

  /**
   * K2.1b · the payer attaches their receipt.
   *
   * One endpoint, not the upload-then-submit pair the courier PoD uses: that pair exists
   * because a PoD is captured offline and flushed later, and its URL has to survive the
   * queue. A customer uploading a transfer receipt is online — they have just paid — so
   * two round trips would only add a way to leave an orphan object in the bucket.
   *
   * Declared before ':id' so the static segment cannot be read as a payment id.
   */
  @ApiOkResponse({ type: PaymentResponseDto })
  @SelfScoped()
  @Post(':id/proof')
  @ApiOperation({ summary: 'Upload the receipt for your own payment (TRANSFER/QRIS)' })
  @ApiConsumes('multipart/form-data')
  @UseFilters(MulterExceptionFilter)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('file', { limits: { ...UPLOAD_LIMITS, fileSize: MAX_PROOF_BYTES } }))
  async uploadProof(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file?: Express.Multer.File,
  ): Promise<PaymentRecord> {
    if (!file) {
      throw new BadRequestException('file is required');
    }
    // Ownership first, before the bytes are even inspected: a stranger guessing payment ids
    // gets the same PaymentNotFound whatever they attach, so the route tells them nothing
    // about which ids exist — and never spends work on a request it will refuse.
    const payment = await this.payments.getForCustomer(user.sub, id);
    const ext = proofExt(file);
    // HD-4 (PAY-5 bug): the first receipt wins (`attachProofIfFirst`), so a second upload never
    // replaced the first: it used to delete the receipt the row still named and leave the new
    // file pointing nowhere. A payment with a receipt now stores nothing more.
    if (payment.proofUrl) return payment;
    const url = await this.putProof(file, ext);
    const updated = await this.payments.attachProof(user.sub, id, url);
    if (updated.proofUrl !== url) await this.discardProof(url);
    return updated;
  }

  /**
   * HD-4 · a WhatsApp QRIS order's receipt, sent from its tracking link without login: the link
   * token is the credential, as on order-service's `orders/track/:token`. TrackedOrderGuard reads
   * the order before the upload is buffered. Nothing is written to the bucket unless the receipt
   * has a payment to go on that holds none yet, and one that loses the race to another receipt
   * is deleted again (the first receipt wins).
   *
   * ponytail: throttled per client only. A per-link limit would add nothing: a link takes one
   * receipt, and every later upload is answered without storing anything.
   */
  @ApiOkResponse({ type: TrackedProofResponseDto })
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseGuards(TrackedOrderGuard)
  @Post('track/:token/proof')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Upload the receipt of a WhatsApp QRIS order from its tracking link' })
  @ApiConsumes('multipart/form-data')
  @UseFilters(MulterExceptionFilter)
  // One file and nothing else: the first public multipart route, and multer buffers in memory.
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: MAX_PROOF_BYTES, files: 1, fields: 0, parts: 1 } }),
  )
  async uploadTrackedProof(
    @Req() req: TrackedRequest,
    @UploadedFile() file?: Express.Multer.File,
  ): Promise<{ outcome: 'SENT' | 'KEPT_CANCELLED' }> {
    if (!file) {
      throw new BadRequestException('file is required');
    }
    const ext = proofExt(file);
    const order = req.trackedOrder!;
    const target = await this.payments.trackedProofTarget(order);
    if (target.payment?.proofUrl) return { outcome: target.cancelled ? 'KEPT_CANCELLED' : 'SENT' };
    const url = await this.putProof(file, ext);
    let result: { attached: boolean; cancelled: boolean };
    try {
      result = await this.payments.attachTrackedProof(order, target, url);
    } catch (error) {
      // Refused (a domain error, thrown before anything names the file): nobody's evidence. Any
      // other failure may come after the row took it, so the file stays (an orphan is cheaper).
      if (error instanceof DomainError) await this.discardProof(url);
      throw error;
    }
    // Lost to another receipt: the first one stands.
    if (!result.attached) await this.discardProof(url);
    return { outcome: result.cancelled ? 'KEPT_CANCELLED' : 'SENT' };
  }

  private async putProof(file: Express.Multer.File, ext: ProofExt): Promise<string> {
    try {
      const { url } = await this.storage.put({
        body: file.buffer,
        contentType: SNIFFED_MIME[ext],
        ext,
      });
      return url;
    } catch (error) {
      this.logger.error(`Payment proof upload failed: ${(error as Error).message}`);
      // 503, not 500: the customer did nothing wrong and retrying in a moment works.
      throw new ServiceUnavailableException(
        'Penyimpanan bukti bayar sedang tidak tersedia. Coba lagi sebentar lagi.',
      );
    }
  }

  /** A receipt that lost the first-receipt-wins race is nobody's evidence; a refused delete is only logged. */
  private async discardProof(url: string): Promise<void> {
    const key = proofKeyFromUrl(url);
    if (!key) return;
    await this.storage
      .remove(key)
      .catch((error: Error) =>
        this.logger.error(`Unattached payment proof ${key} left behind: ${error.message}`),
      );
  }

  /*
   * PAY-1 — the receipt as a link that expires, for staff who may read this payment.
   *
   * Same shape as delivery's `proof-links` (CA-4-49): a redirect would lose the session cookie
   * across origins. Signed by ProofLinkInterceptor like every other row; what this route adds is
   * null for a receipt with no key to sign. Declared before ':id'-only routes resolve.
   */
  @ApiOkResponse({ type: ProofLinkResponseDto })
  @Get(':id/proof-link')
  @Can('paymentRead')
  @ApiOperation({ summary: 'Time-limited link to the payment proof (staff)' })
  async proofLink(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ proofUrl: string | null }> {
    const payment = await this.payments.getForStaff(id, user);
    const signable = payment.proofUrl !== null && proofKeyFromUrl(payment.proofUrl) !== null;
    return { proofUrl: signable ? payment.proofUrl : null };
  }

  @ApiOkResponse({ type: PaymentResponseDto })
  @SelfScoped()
  @Get(':id')
  @ApiOperation({ summary: "Get one of the current customer's payments" })
  get(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<PaymentRecord> {
    return this.payments.getForCustomer(user.sub, id);
  }

  @ApiOkResponse({ type: PaymentResponseDto })
  @Post(':id/confirm')
  @Can('paymentSettle')
  @ApiOperation({ summary: 'Confirm a payment as settled (staff, e.g. cash received)' })
  confirm(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConfirmPaymentDto,
  ): Promise<PaymentRecord> {
    return this.payments.confirm(
      id,
      user.sub,
      dto.cashReceived,
      // K2.9: only an offline-queued COD sends this. The service clamps it.
      dto.capturedAt ? new Date(dto.capturedAt) : undefined,
      user,
    );
  }

  @ApiOkResponse({ type: PaymentResponseDto })
  @Post(':id/fail')
  @Can('paymentSettle')
  @ApiOperation({ summary: 'Mark a pending payment as failed (staff)' })
  fail(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<PaymentRecord> {
    return this.payments.fail(id, user.sub, user);
  }

  @ApiOkResponse({ type: PaymentResponseDto })
  @Post(':id/refund')
  @Can('refundIssue')
  @OwnerCan('ownerMoney')
  @ApiOperation({ summary: 'Refund a paid payment (finance/manager, or the owner of the depot)' })
  refund(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RefundPaymentDto,
  ): Promise<PaymentRecord> {
    return this.payments.refund(id, user.sub, dto.reason, user, dto.amountIdr);
  }

  @ApiOkResponse({ type: PaymentResponseDto })
  @Post(':id/refund/approve')
  @Can('refundQueue')
  @OwnerCan('ownerMoney')
  @ApiOperation({ summary: 'Approve a queued refund → settles now (HQ, or the owner of the depot)' })
  approveRefund(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<PaymentRecord> {
    return this.payments.approveRefund(id, user.sub, {
      isSuperAdmin: user.role === 'SUPER_ADMIN',
      user,
    });
  }

  @ApiOkResponse({ type: PaymentResponseDto })
  @Post(':id/refund/reject')
  @Can('refundQueue')
  @OwnerCan('ownerMoney')
  @ApiOperation({
    summary:
      'Reject a queued refund → no money moves (HQ). Refused on a CANCELLED order: a ' +
      'cancelled order that was paid gets its money back (CA-2-34).',
  })
  rejectRefund(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectRefundDto,
  ): Promise<PaymentRecord> {
    // CA-2-34: the reason is required by the DTO, so the audit records the REJECTOR's
    // words rather than falling back to the requester's.
    return this.payments.rejectRefund(id, user.sub, dto.reason, user);
  }

  @ApiOkResponse({ type: Webhook3ResponseDto })
  @Public()
  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Provider settlement webhook (HMAC-signed, no bearer token)' })
  webhook(@Body() dto: PaymentWebhookDto): Promise<{ handled: boolean }> {
    return this.payments.handleWebhook(dto);
  }
}
