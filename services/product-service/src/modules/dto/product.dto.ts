import { ApiProperty, ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsISO8601,
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { decimalMax } from '@hydromart/platform';

export class BrowseProductsQueryDto {
  @ApiPropertyOptional({ default: 1, minimum: 1, maximum: 1000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  page?: number;

  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiPropertyOptional({ description: 'Search by product name or SKU.' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'The depot bought from: its own products are listed beside the network’s.',
  })
  @IsOptional()
  @IsUUID()
  depotId?: string;
}

export class CreateProductDto {
  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiProperty({ example: 'Air Galon 19L' })
  @IsString()
  @MaxLength(150)
  name!: string;

  @ApiProperty({ example: 'AIR-GALON-19L' })
  @IsString()
  @MaxLength(60)
  sku!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @ApiProperty({ example: 'Galon 19L' })
  @IsString()
  @MaxLength(50)
  unit!: string;

  @ApiPropertyOptional({
    example: 19000,
    description: 'Fill volume in millilitres. Omit for lines that hold nothing (caps, seals).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  @Max(100_000)
  volumeMl?: number;

  @ApiPropertyOptional({
    default: false,
    description:
      'Refillable galon line. Drives the per-galon delivery fee, so a 600ml bottle stays false even though it has a volume.',
  })
  @IsOptional()
  @IsBoolean()
  isGallon?: boolean;

  /*
   * A8: whole rupiah, enforced here rather than mopped up downstream.
   *
   * The column is `Decimal(12,2)` and this DTO only asked for positive, so `19999.5` was
   * accepted and stored — measured, 201 with `basePrice: 19999.5` in the response. Nothing
   * in the business can pay half a rupiah: no coin circulates, no receipt prints one, no
   * cashier hands one back. It used to leave the cart with a fractional subtotal, which the
   * voucher quote rejects (`@IsInt()` on `QuoteVoucherDto.subtotal`) as a 400 the screen
   * renders as "voucher tidak valid" — a price defect wearing a promo error's clothes.
   *
   * A1 since made the cart round every line through `money()`, so that chain is closed
   * downstream too. This is the source: a price nobody can pay should not be storable, and
   * silently rounding one on read is not the same as refusing to accept it.
   */
  @ApiProperty({ example: 20000, description: 'Base price in IDR, whole rupiah.' })
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  @Max(decimalMax(12, 2))
  basePrice!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  imageUrl?: string;

  @ApiPropertyOptional({
    type: [String],
    description: 'Additional gallery image URLs beyond imageUrl (the primary).',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @IsString({ each: true })
  @MaxLength(500, { each: true })
  images?: string[];

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Sold at this depot only. Omit for the network’s catalogue; a franchise owner must name one of theirs.',
  })
  @IsOptional()
  @IsUUID()
  depotId?: string;
}

/** Not `depotId`: a product does not change hands. */
export class UpdateProductDto extends PartialType(OmitType(CreateProductDto, ['depotId'] as const)) {
  @ApiPropertyOptional({
    format: 'date-time',
    description:
      'CA-2-53: the `updatedAt` this edit started from. The write is refused (409) if the stored row has moved since.',
  })
  @IsOptional()
  @IsISO8601()
  seenUpdatedAt?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

/** PRD-1: one recorded move of a product's base price. */
export class PriceChangeResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  productId!: string;

  @ApiProperty({ format: 'uuid', description: 'The staff account that made the change.' })
  changedBy!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'That staff member by name (the masked phone when the account has none). Null when auth-service could not name the account.',
  })
  changedByName!: string | null;

  @ApiProperty({ example: 20000, description: 'Base price before the change, in IDR.' })
  fromPrice!: number;

  @ApiProperty({ example: 22000, description: 'Base price after the change, in IDR.' })
  toPrice!: number;

  @ApiProperty({ type: String, format: 'date-time' })
  changedAt!: Date;
}

/** One spreadsheet row of the product import. The category is named by its slug, not an id. */
export class ImportProductRowDto {
  @IsString() @MaxLength(60) sku!: string;
  @IsString() @MaxLength(150) name!: string;
  @IsString() @MaxLength(50) unit!: string;
  @Type(() => Number) @IsInt() @Min(0) basePrice!: number;
  @IsOptional() @IsString() @MaxLength(120) categorySlug?: string;
  @IsOptional() @IsString() @MaxLength(1000) description?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) volumeMl?: number;
  @IsOptional() @IsBoolean() isGallon?: boolean;
}

export class ImportProductsDto {
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ImportProductRowDto)
  rows!: ImportProductRowDto[];
}

export class ImportRowResultResponseDto {
  @ApiProperty() row!: number;
  @ApiProperty({ enum: ['created', 'updated', 'skipped', 'failed'] }) status!: string;
  @ApiPropertyOptional() message?: string;
  @ApiPropertyOptional() id?: string;
}

/** What every bulk import answers: counts plus a verdict per row. */
export class ImportSummaryResponseDto {
  @ApiProperty() created!: number;
  @ApiProperty() updated!: number;
  @ApiProperty() skipped!: number;
  @ApiProperty() failed!: number;
  @ApiProperty({ type: [ImportRowResultResponseDto] }) results!: ImportRowResultResponseDto[];
}
