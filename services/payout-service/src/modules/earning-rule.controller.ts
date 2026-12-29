import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';

import { AuthenticatedUser, Can, CurrentUser, OwnerCan, assertDepotAccess } from '@hydromart/platform';

import { CourierPayoutService } from '../application/services/courier-payout.service';
import { CourierEarningRuleRecord } from '../application/ports/courier-ledger.repository';
import { ApplyEarningRuleDto } from './dto/earning-rule.dto';
import { PayoutConfigService } from '../config/payout-config.service';
import { effectiveFrom } from '../domain/effective-date';
import { CourierEarningRuleResponseDto } from './dto/responses.generated.dto';

/**
 * Courier earning-rule editor (design 6b). Finance-owned config, gated on the roles
 * directly (like commission schemes, not the per-depot capability matrix). Rules are
 * append-only + effective-dated so historical pay stays reproducible.
 *
 * A franchise owner sets the pay of the depots they own (owner, 2026-12-29): every handler is fenced to
 * them, and the network default, which every depot without a rule of its own pays by, is theirs to read
 * and not to write.
 */
@ApiTags('Courier Earning Rules')
@ApiBearerAuth()
@Controller({ path: 'courier-earning-rules', version: '1' })
export class EarningRuleController {
  constructor(
    private readonly payout: CourierPayoutService,
    private readonly config: PayoutConfigService,
  ) {}

  @ApiOkResponse({ type: CourierEarningRuleResponseDto, isArray: true })
  @Get()
  @Can('earningRules')
  @OwnerCan('ownerMoney')
  @ApiOperation({ summary: 'List the earning rules the caller may see (network default + per-depot), newest first' })
  list(@CurrentUser() user: AuthenticatedUser): Promise<CourierEarningRuleRecord[]> {
    return this.payout.listEarningRules(user);
  }

  @ApiOkResponse({ type: CourierEarningRuleResponseDto })
  @Post()
  @Can('earningRules')
  @OwnerCan('ownerMoney')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Apply a new effective-dated earning rule' })
  apply(
    @Body() dto: ApplyEarningRuleDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CourierEarningRuleRecord> {
    // No depot named is the network default: refused to a caller tied to some depots.
    assertDepotAccess(user, dto.depotId);
    return this.payout.applyEarningRule({
      createdBy: user.sub,
      depotId: dto.depotId ?? null,
      baseFare: dto.baseFare,
      peakBonus: dto.peakBonus,
      onTimeBonus: dto.onTimeBonus,
      peakStartHour: dto.peakStartHour,
      peakEndHour: dto.peakEndHour,
      monthlyTarget: dto.monthlyTarget ?? 0,
      tiers: dto.tiers ?? [],
      effectiveDate: effectiveFrom(dto.effectiveDate, this.config.businessTimeZone),
    });
  }

  /*
   * Only a rule that has not taken effect yet. The service enforces that by date; this is
   * the door, not the rule.
   *
   * Before this existed a mistyped effective date was permanent: the editor could append
   * rules and nothing could remove one, so a rule dated 2030 by accident sat in the list
   * forever — and, until the query beside it was fixed, was the rule actually paying
   * couriers.
   */
  @ApiNoContentResponse({ description: 'Deleted. Refuses a rule whose effective date has passed.' })
  @Delete(':id')
  @Can('earningRules')
  @OwnerCan('ownerMoney')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a scheduled (not yet effective) earning rule' })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.payout.deleteScheduledRule(id, user);
  }
}
