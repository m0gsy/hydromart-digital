import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

/* ---------- Query DTOs ---------- */

export class LimitQueryDto {
  @ApiPropertyOptional({ default: 10, minimum: 1, description: 'Max number of items to return.', maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  @Type(() => Number)
  limit?: number;
}

export class TrendingQueryDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Restrict to one depot; omit for all depots.' })
  @IsOptional()
  @IsUUID()
  depotId?: string;

  @ApiPropertyOptional({ default: 7, minimum: 1, description: 'Trending window, in days.', maximum: 366 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(366)
  @Type(() => Number)
  days?: number;

  @ApiPropertyOptional({ default: 10, minimum: 1, description: 'Max number of items to return.', maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  @Type(() => Number)
  limit?: number;
}

/**
 * Omitted first, not redeclared: a subclass keeps the parent's `@IsOptional()`, and a request with
 * no depot would then answer with the sales of the whole network.
 */
export class DepotTrendingQueryDto extends OmitType(TrendingQueryDto, ['depotId'] as const) {
  @ApiProperty({ format: 'uuid', description: 'The depot. Required: these are its sales.' })
  @IsUUID()
  depotId!: string;
}

export class RebuildQueryDto {
  @ApiPropertyOptional({ default: 100, minimum: 1, description: 'Max orders to pull per feed page.', maximum: 500 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  @Type(() => Number)
  limit?: number;

  @ApiPropertyOptional({
    description: 'REC-01: rebuild ONLY the daily-sales table (trending), bucketed by the business-zone day, instead of ingesting orders.',
  })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  dailySales?: boolean;
}

/* ---------- Ingest body ---------- */

export class IngestItemDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  productId!: string;

  @ApiProperty()
  @IsString()
  productName!: string;

  @ApiProperty()
  @IsString()
  sku!: string;

  @ApiProperty()
  @IsString()
  unit!: string;

  @ApiPropertyOptional({ description: 'Units on this line; trending counts units, not lines.' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10000)
  quantity?: number;

  @ApiPropertyOptional({
    description: "Price per unit; 0 on a promo's free row, which \"Beli lagi\" does not put back.",
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  unitPrice?: number;
}

export class IngestOrderDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  orderId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  customerId!: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, description: 'Null/omitted when the order has no depot.' })
  @IsOptional()
  @IsUUID()
  depotId?: string | null;

  @ApiProperty({ type: [IngestItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => IngestItemDto)
  items!: IngestItemDto[];
}
