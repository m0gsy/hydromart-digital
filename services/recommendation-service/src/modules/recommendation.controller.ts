import { Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import { AuthenticatedUser, Can, CurrentUser, Public, Role, Roles } from '@hydromart/platform';

import { RecItem, RecommendationService } from '../application/services/recommendation.service';
import { RebuildService } from '../application/services/rebuild.service';
import {
  DepotTrendingQueryDto,
  LimitQueryDto,
  RebuildQueryDto,
  TrendingQueryDto,
} from './dto/recommendation.dto';
import {
  RebuildNow3ResponseDto,
  RecItemResponseDto,
  ShopRecItemResponseDto,
} from './dto/responses.generated.dto';

const DEFAULT_LIMIT = 10;
const DEFAULT_TRENDING_DAYS = 7;
const DEFAULT_REBUILD_LIMIT = 100;

/**
 * F-024: what a shop rail gets. `score` on a trending row is units sold, so the public route told
 * anybody with a depot id what that depot sells per day. The order of the list is all a rail needs.
 */
type ShopRecItem = Omit<RecItem, 'score'>;
const forShop = (items: RecItem[]): ShopRecItem[] =>
  items.map(({ productId, name, sku, unit, lastQuantity }) => ({
    productId,
    name,
    sku,
    unit,
    lastQuantity,
  }));

@ApiTags('Recommendations')
@Controller({ path: 'recommendations', version: '1' })
export class RecommendationController {
  constructor(
    private readonly recommendations: RecommendationService,
    private readonly rebuild: RebuildService,
  ) {}

  // Static routes (reorder/trending/depot-trending/rebuild) are declared before the `:productId` route
  // below to avoid capture; `products/:productId/related` is unambiguous either way since
  // it starts with the distinct literal segment "products".

  @ApiOkResponse({ type: ShopRecItemResponseDto, isArray: true })
  @ApiBearerAuth()
  @Roles(Role.CUSTOMER)
  @Get('reorder')
  @ApiOperation({ summary: 'Products the current customer is likely to reorder' })
  async reorder(@CurrentUser() user: AuthenticatedUser, @Query() query: LimitQueryDto): Promise<ShopRecItem[]> {
    // Without order history this falls back to what sells network-wide, scores included.
    return forShop(await this.recommendations.reorder(user.sub, query.limit ?? DEFAULT_LIMIT));
  }

  @ApiOkResponse({ type: ShopRecItemResponseDto, isArray: true })
  @Public()
  @Get('trending')
  @ApiOperation({ summary: 'Trending products, optionally scoped to a depot' })
  async trending(@Query() query: TrendingQueryDto): Promise<ShopRecItem[]> {
    return forShop(
      await this.recommendations.trending(
        query.depotId ?? null,
        query.days ?? DEFAULT_TRENDING_DAYS,
        query.limit ?? DEFAULT_LIMIT,
      ),
    );
  }

  /** The same list with the units sold, for the depot screen. DepotScopeGuard holds the depot. */
  @ApiOkResponse({ type: RecItemResponseDto, isArray: true })
  @ApiBearerAuth()
  @Can('depotAdmin')
  @Get('depot-trending')
  @ApiOperation({ summary: "A depot's trending products with units sold (staff)" })
  async depotTrending(@Query() query: DepotTrendingQueryDto): Promise<RecItem[]> {
    return this.recommendations.trending(
      query.depotId,
      query.days ?? DEFAULT_TRENDING_DAYS,
      query.limit ?? DEFAULT_LIMIT,
    );
  }

  @ApiOkResponse({ type: RebuildNow3ResponseDto })
  @ApiBearerAuth()
  @Roles(Role.SUPER_ADMIN)
  @Post('rebuild')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rebuild the read model from order-service completed orders (backfill)' })
  async rebuildNow(
    @Query() query: RebuildQueryDto,
  ): Promise<{ ingested: number } | { orders: number; rows: number }> {
    // REC-01: `?dailySales=true` re-buckets the trending table from the order feed (see RebuildService).
    if (query.dailySales) return this.rebuild.rebucketDailySales(query.limit ?? DEFAULT_REBUILD_LIMIT);
    return this.rebuild.run(query.limit ?? DEFAULT_REBUILD_LIMIT);
  }

  @ApiOkResponse({ type: ShopRecItemResponseDto, isArray: true })
  @Public()
  @Get('products/:productId/related')
  @ApiOperation({ summary: 'Products frequently bought together with the given product' })
  async related(
    @Param('productId', ParseUUIDPipe) productId: string,
    @Query() query: LimitQueryDto,
  ): Promise<ShopRecItem[]> {
    return forShop(await this.recommendations.related(productId, query.limit ?? DEFAULT_LIMIT));
  }
}
