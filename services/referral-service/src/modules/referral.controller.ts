import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';

import {
  AuthenticatedUser,
  Can,
  CurrentUser,
  depotScopeIds,
  InternalAuthGuard,
  OwnerCan,
  Public,
  SelfScoped,
} from '@hydromart/platform';

import { ReferralConfigService } from '../config/referral-config.service';
import { ReferralService } from '../application/services/referral.service';
import {
  DepotReferralSummaryDto,
  DepotSummaryQueryDto,
  QualifyReferralDto,
  RedeemReferralDto,
  ReferralDto,
  ReferralPageQueryDto,
  ReferralRulesDto,
  ReferralSummaryDto,
  VoidQualificationResponseDto,
} from './dto/referral.dto';
import { QualifyResult } from '../application/services/referral.service';
import { QualifyResponseDto, ReconcileResponseDto } from './dto/responses.generated.dto';

// Qualification is triggered when the referee's first order completes. It is a
// system-to-system call from order-service, authenticated by the shared
// INTERNAL_SERVICE_KEY, not a JWT.

@ApiTags('Referrals')
@Controller({ path: 'referrals', version: '1' })
export class ReferralController {
  constructor(
    private readonly referrals: ReferralService,
    private readonly config: ReferralConfigService,
  ) {}

  /**
   * CA-3-45 — the reward the /referral screen promises, read from the settings that pay it.
   *
   * `@Public()` for the same reason `GET loyalty/rules` is: the screen states these numbers
   * to a CUSTOMER, and a customer's role holds no `settingsRead`. No depotId — both values
   * are `global: true` in setting-defs.ts, so a depot parameter would be a lie.
   */
  @ApiOkResponse({ type: ReferralRulesDto })
  @Public()
  @Get('rules')
  @ApiOperation({ summary: 'Points a qualifying referral pays each side' })
  rules(): ReferralRulesDto {
    return { referrerPoints: this.config.referrerPoints, refereePoints: this.config.refereePoints };
  }

  // Static `me/...` routes are declared before any `:param` route to avoid capture.

  /*
   * `GET me/code` is GONE, and deleted rather than given a screen.
   *
   * Its whole answer was `ReferralCodeDto` — which is `ReferralSummaryDto.code`, a field of
   * `GET me` directly below, the route the app has always called. So it was a second door
   * onto one field of the first, reachable from no screen, and a screen for it would have
   * shown the customer something they were already looking at.
   *
   * The lazy-create it did still happens: `getMySummary` creates the code the same way.
   */

  @ApiOkResponse({ type: ReferralSummaryDto })
  @ApiBearerAuth()
  @SelfScoped()
  @Get('me')
  @ApiOperation({ summary: "Get the current customer's referral summary (code + referrals)" })
  async mySummary(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ReferralPageQueryDto,
  ): Promise<ReferralSummaryDto> {
    return ReferralSummaryDto.from(
      await this.referrals.getMySummary(user.sub, query.page, query.limit),
    );
  }

  @ApiOkResponse({ type: ReferralDto })
  @ApiBearerAuth()
  @SelfScoped()
  @Post()
  @ApiOperation({ summary: 'Redeem a referral code as a new customer (FR-092)' })
  async redeem(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: RedeemReferralDto,
  ): Promise<ReferralDto> {
    return ReferralDto.from(await this.referrals.redeem(user.sub, dto.code));
  }

  @ApiOkResponse({ type: QualifyResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('qualify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Qualify a referee's referral on order completion (internal service auth, idempotent)" })
  qualify(@Body() dto: QualifyReferralDto): Promise<QualifyResult> {
    // Reward is awarded via referral's own internal-key call to loyalty (no forwarded token).
    return this.referrals.qualify(dto.customerId, dto.orderId, '');
  }

  /** REF-03: the scheduler's door - qualify PENDING referrals whose order trigger was lost. */
  @ApiOkResponse({ type: ReconcileResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/reconcile')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Qualify referrals whose order trigger was lost (scheduler, internal service auth)' })
  async reconcile(): Promise<ReconcileResponseDto> {
    return { ...(await this.referrals.reconcilePending()), ok: true };
  }

  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/void-qualification')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: VoidQualificationResponseDto })
  async voidQualification(@Body() dto: QualifyReferralDto): Promise<VoidQualificationResponseDto> {
    await this.referrals.reverseForVoidedOrder(dto.customerId, dto.orderId);
    return { reversed: true };
  }

  @ApiOkResponse({ type: DepotReferralSummaryDto })
  @ApiBearerAuth()
  @Can('loyaltyRead')
  @OwnerCan('orderReportsDepot')
  @Get('depot-summary')
  @ApiOperation({ summary: 'Depot-scoped referral aggregate (staff): invited/qualified/points + top referrers' })
  async depotSummary(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: DepotSummaryQueryDto,
  ): Promise<DepotReferralSummaryDto> {
    return DepotReferralSummaryDto.from(await this.referrals.depotSummary(query.depotId, user.role));
  }

  @ApiOkResponse({ type: ReferralSummaryDto })
  @ApiBearerAuth()
  @Can('loyaltyRead')
  @Get('customers/:customerId')
  @ApiOperation({ summary: "Read a customer's referral summary (staff)" })
  async byCustomer(
    @CurrentUser() user: AuthenticatedUser,
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Query() query: ReferralPageQueryDto,
  ): Promise<ReferralSummaryDto> {
    return ReferralSummaryDto.from(
      await this.referrals.getCustomerSummary(
        customerId,
        query.page,
        query.limit,
        depotScopeIds(user),
      ),
    );
  }
}
