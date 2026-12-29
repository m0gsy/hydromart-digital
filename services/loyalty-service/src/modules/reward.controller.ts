import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import {
  AuthenticatedUser,
  Can,
  CurrentUser,
  OwnerCan,
  Public,
  Role,
  Roles,
  assertRowDepot,
  depotScopeIds,
} from '@hydromart/platform';

import { RewardService } from '../application/services/reward.service';
import {
  CreateRewardItemDto,
  RedeemRewardDto,
  RedeemResultDto,
  RedemptionDto,
  RedemptionListItemDto,
  RewardItemDto,
  UpdateRewardItemDto,
} from './dto/reward.dto';

// Catalogue management sits with the roles that already adjust points by hand. Owner, 2026-12-29: a
// franchise owner manages the rewards of their own depots; one of no depot is every depot's to hand
// over, so it stays with the network (`assertRowDepot`).

@ApiTags('Rewards')
@Controller({ path: 'rewards', version: '1' })
export class RewardController {
  constructor(private readonly rewards: RewardService) {}

  @ApiOkResponse({ type: RewardItemDto, isArray: true })
  @Public()
  @Get('catalog')
  @ApiOperation({ summary: 'List redeemable reward items (FR-015), with those of the depot named' })
  async catalog(
    @Query('depotId', new ParseUUIDPipe({ optional: true })) depotId?: string,
  ): Promise<RewardItemDto[]> {
    const items = await this.rewards.listCatalog(depotId);
    return items.map((i) => RewardItemDto.from(i));
  }

  // Catalogue management (design 15c). Until this shipped the table could only be edited
  // with SQL — stock and prices had no admin path at all.
  @ApiOkResponse({ type: RewardItemDto, isArray: true })
  @ApiBearerAuth()
  @Can('rewardCatalog')
  @OwnerCan('ownerDepot')
  @Get('items')
  @ApiOperation({ summary: 'List every reward item, retired ones included; a franchise owner, their own' })
  async items(
    @CurrentUser() user: AuthenticatedUser,
    @Query('depotId', new ParseUUIDPipe({ optional: true })) depotId?: string,
  ): Promise<RewardItemDto[]> {
    const items = await this.rewards.listAll(
      user.role === Role.FRANCHISE_OWNER ? depotScopeIds(user, depotId) : depotId ? [depotId] : undefined,
    );
    return items.map((i) => RewardItemDto.from(i));
  }

  @ApiOkResponse({ type: RewardItemDto })
  @ApiBearerAuth()
  @Can('rewardCatalog')
  @OwnerCan('ownerDepot')
  @Post('items')
  @ApiOperation({ summary: 'Add a reward item to the catalogue; a franchise owner, at a depot of theirs' })
  async createItem(
    @Body() dto: CreateRewardItemDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<RewardItemDto> {
    assertRowDepot(user, dto.depotId);
    return RewardItemDto.from(
      await this.rewards.createItem({
        name: dto.name,
        unit: dto.unit,
        pointsCost: dto.pointsCost,
        imageUrl: dto.imageUrl ?? null,
        stock: dto.stock ?? null,
        active: dto.active ?? true,
        depotId: dto.depotId ?? null,
      }),
    );
  }

  @ApiOkResponse({ type: RewardItemDto })
  @ApiBearerAuth()
  @Can('rewardCatalog')
  @OwnerCan('ownerDepot')
  @Patch('items/:id')
  @ApiOperation({ summary: 'Edit price/stock/label, or retire the item with active:false' })
  async updateItem(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRewardItemDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<RewardItemDto> {
    // Whose reward it is never changes, so reading it before the write is no race.
    assertRowDepot(user, (await this.rewards.getItem(id)).depotId);
    // `seenUpdatedAt` is the version the client read, a token for the freshness check and not a column:
    // it has to stop here. Forwarded with the rest of the patch it reached Prisma as an unknown field
    // ("Unknown argument `seenUpdatedAt`") and the save answered 500 — for every console form that
    // sends the stamp, which is what CA-2-53 made them all do.
    const { seenUpdatedAt, ...patch } = dto;
    return RewardItemDto.from(await this.rewards.updateItem(id, patch, seenUpdatedAt));
  }

  @ApiOkResponse({ type: RedeemResultDto })
  @ApiBearerAuth()
  @Roles(Role.CUSTOMER)
  @Post('redeem')
  @ApiOperation({ summary: 'Redeem points for a reward item (idempotent, FR-015)' })
  async redeem(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: RedeemRewardDto,
  ): Promise<RedeemResultDto> {
    const result = await this.rewards.redeem(
      user.sub,
      dto.rewardItemId,
      dto.idempotencyKey,
      dto.depotId,
    );
    return RedeemResultDto.from(result);
  }

  @ApiOkResponse({ type: RedemptionListItemDto, isArray: true })
  @ApiBearerAuth()
  @Roles(Role.CUSTOMER)
  @Get('redemptions/me')
  @ApiOperation({
    summary: 'Your own redemptions, newest first (M14-03)',
    description: 'ACTIVE rows are the ones you can still cancel.',
  })
  async myRedemptions(@CurrentUser() user: AuthenticatedUser): Promise<RedemptionListItemDto[]> {
    const rows = await this.rewards.listMine(user.sub);
    return rows.map((r) => RedemptionListItemDto.fromView(r));
  }

  @ApiOkResponse({ type: RedemptionListItemDto, isArray: true })
  @ApiBearerAuth()
  @Can('rewardHandover')
  @Get('redemptions/active')
  @ApiOperation({
    summary: 'Redemptions still waiting to be handed over, oldest first (M14-03)',
    description:
      'With ?depotId= the queue is that depot plus legacy rows that recorded no depot; without it, the caller scope — the whole network only for head office.',
  })
  async activeRedemptions(
    @CurrentUser() user: AuthenticatedUser,
    @Query('depotId') depotId?: string,
  ): Promise<RedemptionListItemDto[]> {
    // LOY-3: no `depotId` used to mean the whole network for anyone — including a kepala
    // depot, whose console sent none. DepotScopeGuard vets a named depot; this fills in
    // the caller's own set when none is named.
    const rows = await this.rewards.listAwaitingHandover(depotId ? [depotId] : depotScopeIds(user));
    return rows.map((r) => RedemptionListItemDto.fromView(r));
  }

  @ApiOkResponse({ type: RedeemResultDto })
  @ApiBearerAuth()
  @Roles(Role.CUSTOMER)
  @Post('redemptions/:id/cancel')
  @ApiOperation({
    summary: 'Cancel your own redemption and get the points back (M14-03)',
    description: 'Refused once staff marked the reward as handed over.',
  })
  async cancelRedemption(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<RedeemResultDto> {
    return RedeemResultDto.from(await this.rewards.cancel(user.sub, id));
  }

  @ApiOkResponse({ type: RedemptionDto })
  @ApiBearerAuth()
  @Can('rewardHandover')
  @Post('redemptions/:id/used')
  @ApiOperation({
    summary: 'Mark a redemption as handed over; closes the cancellation window (M14-03)',
  })
  async markRedemptionUsed(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<RedemptionDto> {
    // ...at the depot the customer left it for (AUTHZ-A6).
    return RedemptionDto.from(await this.rewards.markUsed(id, user));
  }
}
