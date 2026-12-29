import {
  BadRequestException,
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
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import {
  AuthenticatedUser,
  Can,
  CurrentUser,
  ImportSummary,
  OwnerCan,
  Public,
  Role,
  assertRowDepot,
  depotScopeIds,
} from '@hydromart/platform';

import { PriceChangeView, ProductService } from '../application/services/product.service';
import { ProductRecord } from '../application/ports/product.repository';
import { Page } from '../application/pagination';
import {
  BrowseProductsQueryDto,
  CreateProductDto,
  ImportProductsDto,
  UpdateProductDto,
} from './dto/product.dto';
import { PagedProductResponseDto, ProductResponseDto } from './dto/responses.generated.dto';
import { ImportSummaryResponseDto, PriceChangeResponseDto } from './dto/product.dto';


const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** Far above any cart or price list; a bound so one address cannot ask for a table scan. */
const MAX_BATCH_IDS = 200;

@ApiTags('Products')
@Controller({ path: 'products', version: '1' })
export class ProductController {
  constructor(private readonly products: ProductService) {}

  @ApiOkResponse({ type: PagedProductResponseDto })
  @Public()
  @Get()
  @ApiOperation({ summary: 'Browse the catalog (paginated, active products only)' })
  browse(@Query() query: BrowseProductsQueryDto): Promise<Page<ProductRecord>> {
    return this.products.browse(query, true);
  }

  // Deactivating a product hid it from the only list the console has, so an operator
  // who unticked "aktif" could never tick it back. Admins get the unfiltered set on
  // their own route rather than a flag on the public one — nothing extra leaks to the
  // shop. Declared above `:id` so 'all' is not parsed as a product id.
  @ApiOkResponse({ type: PagedProductResponseDto })
  @ApiBearerAuth()
  @Can('catalogWrite')
  @OwnerCan('ownerDepot')
  @Get('all')
  @ApiOperation({ summary: 'Browse every product, active or not (admin); a franchise owner, their own depots’' })
  browseAll(
    @Query() query: BrowseProductsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<Page<ProductRecord>> {
    const own = user.role === Role.FRANCHISE_OWNER ? depotScopeIds(user, query.depotId) : undefined;
    return this.products.browse(query, false, own ?? (query.depotId ? [query.depotId] : undefined));
  }

  // The batch of the route below (audit S-7): checkout resolves every cart line at once,
  // and used to open one HTTP call per line to do it. Declared above `:id` so 'batch' is
  // not parsed as a product id. Active only, same as the single-product route; an id that
  // does not exist is simply absent from the reply rather than failing the whole call.
  @ApiOkResponse({ type: ProductResponseDto, isArray: true })
  @Public()
  @Get('batch')
  @ApiOperation({ summary: 'Get many active products by id, comma-separated' })
  batch(@Query('ids') ids?: string | string[]): Promise<ProductRecord[]> {
    // F-008: public, so the ids are whatever a stranger typed. Something that is not a UUID names
    // no product, which this route already answers by leaving it out; it used to reach the UUID
    // column and come back as a 500 and an alert.
    const list = String(ids ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => UUID.test(id));
    if (list.length > MAX_BATCH_IDS) {
      throw new BadRequestException(`At most ${MAX_BATCH_IDS} ids at once.`);
    }
    return this.products.byIds(list);
  }

  @Public()
  @Get(':id')
  @ApiOperation({ summary: 'Get an active product by id' })
  @ApiOkResponse()
  get(@Param('id', ParseUUIDPipe) id: string): Promise<ProductRecord> {
    return this.products.get(id, true);
  }

  @ApiOkResponse({ type: ImportSummaryResponseDto })
  @ApiBearerAuth()
  @Can('catalogWrite')
  @Post('import')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Bulk-import products from a spreadsheet (admin)' })
  import(@Body() dto: ImportProductsDto): Promise<ImportSummary> {
    return this.products.importRows(dto.rows);
  }

  @ApiOkResponse({ type: ProductResponseDto })
  @ApiBearerAuth()
  @Can('catalogWrite')
  @OwnerCan('ownerDepot')
  @Post()
  @ApiOperation({ summary: 'Create a product (admin); a franchise owner, at a depot of theirs' })
  create(
    @Body() dto: CreateProductDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ProductRecord> {
    assertRowDepot(user, dto.depotId);
    return this.products.create({
      categoryId: dto.categoryId ?? null,
      name: dto.name,
      sku: dto.sku,
      description: dto.description ?? null,
      unit: dto.unit,
      volumeMl: dto.volumeMl ?? null,
      isGallon: dto.isGallon ?? false,
      basePrice: dto.basePrice,
      imageUrl: dto.imageUrl ?? null,
      images: dto.images ?? [],
      depotId: dto.depotId ?? null,
    });
  }

  /** Whose product it is. It never changes hands, so reading it before the write is no race. */
  private async assertMayWrite(id: string, user: AuthenticatedUser): Promise<void> {
    assertRowDepot(user, (await this.products.get(id, false)).depotId);
  }

  @ApiOkResponse({ type: ProductResponseDto })
  @ApiBearerAuth()
  @Can('catalogWrite')
  @OwnerCan('ownerDepot')
  @Patch(':id')
  @ApiOperation({ summary: 'Update a product (admin)' })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProductDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ProductRecord> {
    // PRD-1: who moved the price travels with the write. The catalog stays editable by a
    // depot manager (owner decision 2026-09-11); what was missing is the record.
    // `seenUpdatedAt` is the version the client read, a token for the freshness check and not a column:
    // it has to stop here. Forwarded with the rest of the patch it reached Prisma as an unknown field
    // ("Unknown argument `seenUpdatedAt`") and the save answered 500 — for every console form that
    // sends the stamp, which is what CA-2-53 made them all do.
    const { seenUpdatedAt, ...patch } = dto;
    await this.assertMayWrite(id, user);
    return this.products.update(id, patch, seenUpdatedAt, user.sub);
  }

  /**
   * PRD-1: what this product's base price has been, and who changed it.
   *
   * `catalogWrite`, not a read capability: the trail names staff accounts, and the people
   * who may see who changed a price are the people who may change one.
   */
  @ApiOkResponse({ type: PriceChangeResponseDto, isArray: true })
  @ApiBearerAuth()
  @Can('catalogWrite')
  @OwnerCan('ownerDepot')
  @Get(':id/price-history')
  @ApiOperation({ summary: 'Recorded base-price changes for a product (admin)' })
  async priceHistory(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<PriceChangeView[]> {
    await this.assertMayWrite(id, user);
    return this.products.priceHistory(id);
  }

  @ApiOkResponse({ type: ProductResponseDto })
  @ApiBearerAuth()
  @Can('catalogWrite')
  @OwnerCan('ownerDepot')
  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Deactivate a product (soft delete, admin)' })
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ProductRecord> {
    await this.assertMayWrite(id, user);
    return this.products.deactivate(id);
  }
}
