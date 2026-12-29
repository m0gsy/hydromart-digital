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
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import {
  Can,
  AuthenticatedUser,
  CurrentUser,
  ImportSummary,
  assertDepotAccess,
  ownerCan,
} from '@hydromart/platform';

import {
  PriceOverrideProposalView,
  PriceOverrideService,
} from '../application/services/price-override.service';
import {
  PriceOverrideProposalRecord,
  PriceOverrideStatus,
} from '../domain/price-override-proposal';
import { Page } from '../application/pagination';
import { DecisionReasonDto } from './dto/franchise-application.dto';
import {
  ImportPriceOverridesDto,
  ListPriceOverridesQueryDto,
  ProposePriceOverrideDto,
} from './dto/price-override.dto';
import {
  CountByProductResponseDto,
  ImportResponseDto,
  PagedPriceOverrideProposalResponseDto,
  PriceOverrideProposalResponseDto,
} from './dto/responses.generated.dto';

/**
 * Depot-side propose (design 7a): a depot manager proposes a per-product price
 * override for their depot. Gated on depotAdmin. A franchise owner's is applied at once at a depot
 * they own (owner, 2026-12-29): there is nobody to propose it to.
 */
@ApiTags('Price overrides')
@ApiBearerAuth()
@Controller({ path: 'depots/:depotId/price-overrides', version: '1' })
export class DepotPriceOverrideController {
  constructor(private readonly overrides: PriceOverrideService) {}

  @ApiOkResponse({ type: PriceOverrideProposalResponseDto })
  @Post()
  @Can('depotAdmin')
  @ApiOperation({ summary: 'Propose a per-product price override for a depot (depot manager)' })
  propose(
    @CurrentUser() user: AuthenticatedUser,
    @Param('depotId', ParseUUIDPipe) depotId: string,
    @Body() dto: ProposePriceOverrideDto,
  ): Promise<PriceOverrideProposalRecord> {
    assertDepotAccess(user, depotId);
    return this.overrides.propose(
      depotId,
      user.sub,
      {
        productId: dto.productId,
        productName: dto.productName,
        currentPrice: dto.currentPrice,
        adjustType: dto.adjustType,
        value: dto.value,
        note: dto.note ?? null,
      },
      ownerCan(user, 'ownerPrice', depotId),
    );
  }

  @ApiOkResponse({ type: ImportResponseDto })
  @Post('import')
  @Can('depotAdmin')
  @ApiOperation({ summary: 'Bulk-propose per-product price overrides from the CSV wizard' })
  import(
    @CurrentUser() user: AuthenticatedUser,
    @Param('depotId', ParseUUIDPipe) depotId: string,
    @Body() dto: ImportPriceOverridesDto,
  ): Promise<ImportSummary> {
    assertDepotAccess(user, depotId);
    return this.overrides.importProposals(
      depotId,
      user.sub,
      dto.rows.map((row) => ({
        productId: row.productId,
        productName: row.productName,
        currentPrice: row.currentPrice,
        adjustType: row.adjustType,
        value: row.value,
        note: row.note ?? null,
      })),
      ownerCan(user, 'ownerPrice', depotId),
    );
  }
}

/**
 * HQ price-override approvals queue (design 7a right panel). HQ-only: HEAD_OFFICE +
 * SUPER_ADMIN. Lists the pending queue by default and decides each proposal.
 */
@ApiTags('Price overrides')
@ApiBearerAuth()
@Can('priceOverrideDecide')
@Controller({ path: 'price-overrides', version: '1' })
export class PriceOverrideController {
  constructor(private readonly overrides: PriceOverrideService) {}

  @ApiOkResponse({ type: PagedPriceOverrideProposalResponseDto })
  @Get()
  @ApiOperation({ summary: 'List override proposals (defaults to the pending queue)' })
  list(@Query() query: ListPriceOverridesQueryDto): Promise<Page<PriceOverrideProposalView>> {
    return this.overrides.list({
      page: query.page ?? 1,
      limit: query.limit ?? 20,
      status: query.status ?? PriceOverrideStatus.PENDING,
    });
  }

  // Per-product override counts for the 7a base-price list. Static path declared before
  // ':id/*' routes. Defaults to the PENDING queue.
  @ApiOkResponse({ type: CountByProductResponseDto, isArray: true })
  @Get('count-by-product')
  @ApiOperation({ summary: 'Override proposal counts grouped by product (defaults to pending)' })
  countByProduct(): Promise<{ productId: string; count: number }[]> {
    return this.overrides.countByProduct();
  }

  @ApiOkResponse({ type: PriceOverrideProposalResponseDto })
  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Approve → applies the override as a winning pricing rule' })
  async approve(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<PriceOverrideProposalRecord> {
    assertDepotAccess(user, (await this.overrides.get(id)).depotId);
    return this.overrides.approve(id, user.sub);
  }

  @ApiOkResponse({ type: PriceOverrideProposalResponseDto })
  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reject an override proposal (no price change)' })
  async reject(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecisionReasonDto,
  ): Promise<PriceOverrideProposalRecord> {
    assertDepotAccess(user, (await this.overrides.get(id)).depotId);
    return this.overrides.reject(id, user.sub, dto?.reason);
  }
}
