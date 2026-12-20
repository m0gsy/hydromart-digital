import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiQuery, ApiSecurity, ApiTags } from '@nestjs/swagger';

import {
  Can,
  AuthenticatedUser,
  CurrentUser,
  InternalAuthGuard,
  Public,
  Role,
  Roles,
  assertDepotAccess,
  depotScopeIds,
} from '@hydromart/platform';

import { Page } from '../application/pagination';
import {
  PublicVoucherPreview,
  VoucherOfferView,
  QuoteResult,
  RedeemResult,
  VoucherService,
} from '../application/services/voucher.service';
import { UpdateVoucherData, VoucherRecord } from '../application/ports/voucher.repository';
import {
  BrowseQueryDto,
  CounterVouchersQueryDto,
  CreateVoucherDto,
  GrantVoucherDto,
  InternalQuoteVoucherDto,
  MyVoucherDto,
  PublicVoucherPreviewDto,
  QuoteVoucherDto,
  RedeemVoucherDto,
  ReleaseResponseDto,
  ReleaseVoucherDto,
  UpdateVoucherDto,
  VoucherLineDto,
} from './dto/voucher.dto';
import { VoucherLine, supportsFreeUnit } from '../domain/voucher';
import {
  BurnSummary3ResponseDto,
  Grant3ResponseDto,
  MilestoneGrantsResponseDto,
  NotifyExpiringVouchersResponseDto,
  PagedVoucherResponseDto,
  QuoteResponseDto,
  RedeemResponseDto,
  VoucherResponseDto,
} from './dto/responses.generated.dto';

// Vouchers are authored by marketing/depot staff and previewed/redeemed by customers.
// RBAC role groups come from the shared @hydromart/access capability map (voucherRead/voucherWrite).
const toDate = (iso?: string): Date | undefined => (iso ? new Date(iso) : undefined);
const toLines = (lines?: VoucherLineDto[]): VoucherLine[] | undefined =>
  lines?.map((l) => ({
    productId: l.productId,
    categoryId: l.categoryId ?? null,
    lineTotal: l.lineTotal,
    quantity: l.quantity,
    unitPrice: l.unitPrice,
  }));

@ApiTags('Vouchers')
@Controller({ path: 'vouchers', version: '1' })
export class VoucherController {
  constructor(private readonly vouchers: VoucherService) {}

  @ApiOkResponse({ type: PagedVoucherResponseDto })
  @ApiBearerAuth()
  @Can('voucherRead')
  @Get()
  @ApiOperation({ summary: 'List all vouchers (admin, includes inactive)' })
  browse(
    @Query() query: BrowseQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<Page<VoucherRecord>> {
    // `voucherRead` admits MANAGER, a depot-scoped role: narrow to their own depots (plus the
    // network-wide vouchers); only a network-wide role lists every depot's.
    return this.vouchers.browse(query.page, query.limit, false, depotScopeIds(user), {
      active: query.status === undefined ? undefined : query.status === 'active',
      q: query.q,
    });
  }

  // HQ voucher governance (14b): real burn per voucher + network total. Declared before the
  // by-code route below so "burn-summary" is not captured as a code.
  @ApiOkResponse({ type: BurnSummary3ResponseDto })
  @ApiBearerAuth()
  @Can('voucherRead')
  @Get('burn-summary')
  @ApiOperation({ summary: 'Rupiah discount burned per voucher + network total (admin)' })
  burnSummary(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ totalUsed: number; byVoucher: Record<string, number> }> {
    // `voucherRead` admits MANAGER, a depot-scoped role: narrow to their own depots; only a
    // network-wide role reads every voucher.
    return this.vouchers.burnSummary(depotScopeIds(user));
  }

  // Declared before the by-code route below so "me" is not captured as a code.
  @ApiOkResponse({ type: MyVoucherDto, isArray: true })
  @ApiBearerAuth()
  @Roles(Role.CUSTOMER)
  @Get('me')
  @ApiOperation({ summary: "The current customer's voucher wallet (spec 4a)" })
  @ApiQuery({
    name: 'supports',
    required: false,
    type: String,
    example: 'FREE_UNIT',
    description:
      'Comma-separated client capabilities. FREE_UNIT vouchers are returned only when this includes FREE_UNIT; unknown tokens are ignored.',
  })
  async myVouchers(
    @CurrentUser() user: AuthenticatedUser,
    // Clients opt in to FREE_UNIT with ?supports=FREE_UNIT. A client that does not send it (old app
    // builds, which would show "Diskon 1%") never sees one. Unknown tokens are ignored. Only this one
    // key is read (a DTO would 400 on `?foo=1` or a repeated `supports`; before it the route took none).
    @Query('supports') supports?: string | string[],
  ): Promise<MyVoucherDto[]> {
    const wallet = await this.vouchers.myVouchers(user.sub, !supportsFreeUnit(supports));
    return wallet.map((w) => MyVoucherDto.from(w));
  }

  // Declared before `@Get(':code')`. The cashier's one-tap list: the buyer's GRANTED codes only.
  @ApiOkResponse({ type: MyVoucherDto, isArray: true })
  @ApiBearerAuth()
  @Can('walkInSale')
  @Get('counter')
  @ApiOperation({
    summary: "An identified buyer's granted vouchers usable at this depot (cashier screen)",
  })
  async counterWallet(
    @Query() query: CounterVouchersQueryDto,
    @CurrentUser() user?: AuthenticatedUser,
  ): Promise<MyVoucherDto[]> {
    assertDepotAccess(user, query.depotId);
    const wallet = await this.vouchers.grantedForCounter(query.customerId, query.depotId);
    return wallet.map((w) => MyVoucherDto.from(w));
  }

  @ApiOkResponse({ type: QuoteResponseDto })
  @ApiBearerAuth()
  @Roles(Role.CUSTOMER)
  @Post('quote')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Preview the discount a voucher grants for the order (no side effect)' })
  quote(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: QuoteVoucherDto,
  ): Promise<QuoteResult> {
    return this.vouchers.quote(
      dto.code,
      user.sub,
      dto.subtotal,
      dto.shippingFee ?? 0,
      dto.depotId,
      toLines(dto.lines),
    );
  }

  // Same preview, for an order the buyer is not the caller of: a counter sale is rung up on
  // the cashier's token, and quoting against that token would price the CASHIER's wallet.
  // Internal-key only — a customer must never be able to quote someone else's voucher.
  @ApiOkResponse({ type: QuoteResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('quote/internal')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Preview a named customer's voucher discount (internal service auth)" })
  quoteFor(@Body() dto: InternalQuoteVoucherDto): Promise<QuoteResult> {
    return this.vouchers.quote(
      dto.code,
      dto.customerId,
      dto.subtotal,
      dto.shippingFee ?? 0,
      dto.depotId,
      toLines(dto.lines),
      'COUNTER', // the till's door; an app-only voucher is refused here
    );
  }

  // System-to-system call from order-service at checkout, authenticated by the shared
  // INTERNAL_SERVICE_KEY (not a customer token). Idempotent per orderId. Internal auth
  // closes the prior ceiling where a customer could inflate global usage via the wire.
  @ApiOkResponse({ type: RedeemResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('redeem')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Redeem a voucher for an order (internal service auth, idempotent per orderId)',
  })
  redeem(@Body() dto: RedeemVoucherDto): Promise<RedeemResult> {
    return this.vouchers.redeem(
      dto.code,
      dto.customerId,
      dto.orderId,
      dto.subtotal,
      dto.shippingFee ?? 0,
      dto.depotId,
      toLines(dto.lines),
      dto.channel,
    );
  }

  /**
   * C4: give the voucher back when the sale it paid for is voided.
   *
   * Internal key like `redeem`, and for the same reason: the caller is order-service, not a
   * person. Idempotent per orderId — a void retried after a timeout must not hand out a use
   * that was never taken.
   *
   * Declared before the `:code` GET so "release" is never read as a voucher code.
   */
  @ApiOkResponse({ type: ReleaseResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('release')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Release a voided order's voucher redemption (internal service auth, idempotent)",
  })
  release(
    @Body() dto: ReleaseVoucherDto,
  ): Promise<{ released: boolean; discountReturned: number }> {
    const attempt =
      dto.voucherCode && dto.customerId
        ? { code: dto.voucherCode, customerId: dto.customerId }
        : undefined;
    return this.vouchers.release(dto.orderId, attempt);
  }

  @ApiOkResponse({ type: VoucherResponseDto })
  @ApiBearerAuth()
  @Can('voucherWrite')
  @Post()
  @ApiOperation({ summary: 'Create a voucher (admin)' })
  create(
    @Body() dto: CreateVoucherDto,
    @CurrentUser() user?: AuthenticatedUser,
  ): Promise<VoucherRecord> {
    /*
     * 2026-11-17 owner decision: a depot-scoped author (MANAGER) writes vouchers for the
     * depots in their scope only. The write routes checked `voucherWrite` and nothing else,
     * so a manager's code was spendable across the whole network, and the same manager could
     * edit, deactivate or hand out head office's campaign codes. `assertDepotAccess` refuses
     * a scoped caller a null (network) depot, exactly as the promo-rule routes already do.
     */
    assertDepotAccess(user, dto.depotId ?? null);
    return this.vouchers.create({
      depotId: dto.depotId ?? null,
      code: dto.code,
      description: dto.description ?? null,
      discountType: dto.discountType,
      value: dto.value,
      minSpend: dto.minSpend ?? 0,
      maxDiscount: dto.maxDiscount ?? null,
      validFrom: toDate(dto.validFrom) ?? null,
      validUntil: toDate(dto.validUntil) ?? null,
      usageLimit: dto.usageLimit ?? null,
      perCustomerLimit: dto.perCustomerLimit ?? 1,
      budgetCap: dto.budgetCap ?? null,
      active: dto.active,
      audience: dto.audience,
      productId: dto.productId,
      categoryId: dto.categoryId,
      // null means "not sent": the column is a list and cannot hold it.
      productIds: dto.productIds ?? undefined,
      minUnits: dto.minUnits ?? null,
      appOnly: dto.appOnly,
      grantAfterAppGallons: dto.grantAfterAppGallons ?? null,
    });
  }

  // Hourly scheduler tick: tell wallet-voucher holders theirs lapses in about three days.
  // HD-24: crm-service reads the voucher a WhatsApp campaign offers (validity, depot, audience, used-up flag).
  // Internal key only; declared before the public `:code` route.
  @ApiOkResponse({ description: 'The voucher as a WhatsApp campaign needs it.' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/offer/:code')
  @ApiOperation({ summary: 'A voucher for a WhatsApp campaign offer (internal service auth)' })
  offer(@Param('code') code: string): Promise<VoucherOfferView> {
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(code)) throw new BadRequestException('Kode voucher tidak valid.');
    return this.vouchers.offerByCode(code);
  }

  @ApiOkResponse({ type: NotifyExpiringVouchersResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/notify-expiring')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remind holders of vouchers about to lapse (internal service auth)' })
  notifyExpiring(): Promise<{ notified: number; skipped: number; failed: number; ok: boolean }> {
    return this.vouchers.notifyExpiring(new Date());
  }

  // Galon ke-6: scheduler tick (PR-2 adds the crontab line). Grants each milestone voucher to the
  // customers order-service says reached its app-gallon threshold. Idempotent.
  @ApiOkResponse({ type: MilestoneGrantsResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/milestone-grants')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Grant milestone vouchers to customers who reached the app-gallon threshold (internal service auth)' })
  milestoneGrants(): Promise<{ vouchers: number; candidates: number; granted: number }> {
    return this.vouchers.grantMilestones(new Date());
  }

  @ApiOkResponse({ type: Grant3ResponseDto })
  @ApiBearerAuth()
  @Can('voucherWrite')
  @Post(':id/grant')
  @ApiOperation({ summary: "Grant a voucher to a customer's wallet (admin, spec 5h)" })
  async grant(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: GrantVoucherDto,
    @CurrentUser() user?: AuthenticatedUser,
  ): Promise<{ voucher: VoucherRecord; granted: boolean }> {
    assertDepotAccess(user, (await this.vouchers.getById(id)).depotId);
    return this.vouchers.grant(id, dto.customerId);
  }

  @ApiOkResponse({ type: VoucherResponseDto })
  @ApiBearerAuth()
  @Can('voucherWrite')
  @Patch(':id')
  @ApiOperation({ summary: 'Update a voucher (admin)' })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateVoucherDto,
    @CurrentUser() user?: AuthenticatedUser,
  ): Promise<VoucherRecord> {
    // The voucher as it is, and where it would move to: a scoped author may do neither for a
    // depot outside their reach, nor turn their own code into a network one.
    assertDepotAccess(user, (await this.vouchers.getById(id)).depotId);
    if (dto.depotId !== undefined) assertDepotAccess(user, dto.depotId ?? null);
    const patch: UpdateVoucherData = {
      depotId: dto.depotId,
      // Was never passed on: a code made PUBLIC by mistake could not be made the customers'.
      audience: dto.audience,
      description: dto.description,
      discountType: dto.discountType,
      value: dto.value,
      minSpend: dto.minSpend,
      maxDiscount: dto.maxDiscount,
      validFrom: toDate(dto.validFrom),
      validUntil: toDate(dto.validUntil),
      usageLimit: dto.usageLimit,
      perCustomerLimit: dto.perCustomerLimit,
      // PRM-6: the PATCH door silently dropped this. An editor lowering a campaign's budget
      // cap saw the form accept it and the cap never move — the voucher kept burning to the
      // old ceiling, which is the one number on this screen that is literally money.
      budgetCap: dto.budgetCap,
      productId: dto.productId,
      categoryId: dto.categoryId,
      // null means "not sent": the column is a list and cannot hold it.
      productIds: dto.productIds ?? undefined,
      minUnits: dto.minUnits,
      appOnly: dto.appOnly,
      grantAfterAppGallons: dto.grantAfterAppGallons,
      active: dto.active,
    };
    return this.vouchers.update(id, patch, dto.seenUpdatedAt);
  }

  @ApiOkResponse({ type: VoucherResponseDto })
  @ApiBearerAuth()
  @Can('voucherWrite')
  @Delete(':id')
  @ApiOperation({ summary: 'Deactivate a voucher (admin)' })
  async deactivate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user?: AuthenticatedUser,
  ): Promise<VoucherRecord> {
    assertDepotAccess(user, (await this.vouchers.getById(id)).depotId);
    return this.vouchers.deactivate(id);
  }

  /**
   * PRM-7: a public preview is a preview. It used to answer with the whole row — a draft
   * campaign not yet launched, a deactivated one, its budget cap and its usage counters —
   * to anybody who guessed a code.
   */
  @ApiOkResponse({ type: PublicVoucherPreviewDto })
  @Public()
  @Get(':code')
  @ApiOperation({ summary: 'Public voucher preview by code (FR-089/FR-090)' })
  getByCode(@Param('code') code: string): Promise<PublicVoucherPreview> {
    return this.vouchers.previewByCode(code);
  }
}
