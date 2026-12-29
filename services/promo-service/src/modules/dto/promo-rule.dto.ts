import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { INT4_MAX } from '@hydromart/platform';

const KIND_VALUES = [
  'SPECIAL_PRICE',
  'BUY_X_GET_Y',
  'SHIPPING_DISCOUNT',
  'PERCENTAGE_OFF',
  'ORDER_DISCOUNT',
  'BUNDLE_GIFT',
] as const;
const CHANNEL_VALUES = ['APP', 'COUNTER'] as const;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export class CreatePromoRuleDto {
  @ApiProperty({ example: 'Jumat Berkah' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name!: string;

  @ApiProperty({ enum: KIND_VALUES })
  @IsIn(KIND_VALUES)
  kind!: (typeof KIND_VALUES)[number];

  @ApiPropertyOptional({ format: 'uuid', description: 'null = network-wide' })
  @IsOptional()
  @IsUUID()
  depotId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  productId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiPropertyOptional({ example: 6000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  // >= 1, not 0: order-service's collapsePromoFreeRows tells a BOGO free row apart from a
  // paid row by `unitPrice === 0`, so a SPECIAL_PRICE of exactly 0 would be misread as one.
  // A "free" product is a BUY_X_GET_Y, not a zero special price.
  @Min(1)
  @Max(INT4_MAX)
  specialPrice?: number;

  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  buyQty?: number;

  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  getQty?: number;

  @ApiPropertyOptional({ example: 1000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  shippingFeeOverride?: number;

  @ApiPropertyOptional({ example: 10, description: 'PERCENTAGE_OFF / ORDER_DISCOUNT: 1..99.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(99)
  percentOff?: number;

  @ApiPropertyOptional({ example: 100000, description: 'ORDER_DISCOUNT: subtotal at which it starts.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  minSubtotal?: number;

  @ApiPropertyOptional({ example: 10000, description: 'ORDER_DISCOUNT: rupiah off (or percentOff).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  discountAmount?: number;

  @ApiPropertyOptional({ format: 'uuid', description: 'BUNDLE_GIFT: the free (different) product.' })
  @IsOptional()
  @IsUUID()
  giftProductId?: string;

  @ApiPropertyOptional({ default: false, description: 'Only for a customer with no earlier order.' })
  @IsOptional()
  @IsBoolean()
  firstOrderOnly?: boolean;

  @ApiPropertyOptional({ type: String, format: 'date-time' })
  @IsOptional()
  @IsDateString()
  validFrom?: string;

  @ApiPropertyOptional({ type: String, format: 'date-time' })
  @IsOptional()
  @IsDateString()
  validUntil?: string;

  @ApiPropertyOptional({ type: [Number], example: [5], description: '0=Minggu..6=Sabtu' })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  daysOfWeek?: number[];

  @ApiPropertyOptional({ example: '09:00' })
  @IsOptional()
  @Matches(HHMM)
  startTime?: string;

  @ApiPropertyOptional({ example: '18:00' })
  @IsOptional()
  @Matches(HHMM)
  endTime?: string;

  @ApiPropertyOptional({ example: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  minQty?: number;

  @ApiPropertyOptional({
    example: 10,
    description:
      'The most bought for the rule to apply. On BUY_X_GET_Y: the most given free in one order; ' +
      'blank = once for a firstOrderOnly rule, no limit otherwise.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  maxQty?: number;

  @ApiPropertyOptional({ enum: CHANNEL_VALUES, isArray: true })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsEnum(CHANNEL_VALUES, { each: true })
  channels?: ('APP' | 'COUNTER')[];
}

export class UpdatePromoRuleDto extends PartialType(CreatePromoRuleDto) {
  @ApiPropertyOptional({
    format: 'date-time',
    description:
      'CA-2-53: the `updatedAt` this edit started from. The write is refused (409) if the stored row has moved since.',
  })
  @IsOptional()
  @IsISO8601()
  seenUpdatedAt?: string;

  // `name`/`kind` have no "clear to null" meaning (NOT NULL columns) — PartialType's
  // auto-added @IsOptional() skips validation for `undefined` AND explicit `null` alike,
  // so `PATCH {"name": null}` would sail past the DTO and crash Prisma with a raw 500
  // instead of a clean 400. @ValidateIf(value !== undefined) still allows omitting the
  // field (undefined = don't touch) but runs the full validator chain against `null`.
  @ApiPropertyOptional({ example: 'Jumat Berkah' })
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name?: string;

  @ApiPropertyOptional({ enum: KIND_VALUES })
  @ValidateIf((_, value) => value !== undefined)
  @IsIn(KIND_VALUES)
  kind?: (typeof KIND_VALUES)[number];

  // NOT NULL with a default, like minQty/active below: an explicit null must be a 400.
  @ApiPropertyOptional({ default: false })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  firstOrderOnly?: boolean;

  // Same NOT NULL-at-the-DB-level reasoning as name/kind above: minQty/daysOfWeek/channels/
  // active all have DB defaults, never a "clear to null" meaning. @ValidateIf(!== undefined)
  // still allows omitting the field (undefined = don't touch) but validates an explicit
  // `null`, instead of PartialType's auto @IsOptional() letting it through to crash Prisma.
  @ApiPropertyOptional({ example: 1, default: 1 })
  @ValidateIf((_, value) => value !== undefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  minQty?: number;

  @ApiPropertyOptional({ type: [Number], example: [5], description: '0=Minggu..6=Sabtu' })
  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  daysOfWeek?: number[];

  @ApiPropertyOptional({ enum: CHANNEL_VALUES, isArray: true })
  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayUnique()
  @IsEnum(CHANNEL_VALUES, { each: true })
  channels?: ('APP' | 'COUNTER')[];

  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  active?: boolean;
}

export class CartLineDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  productId!: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiProperty({ example: 2 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  quantity!: number;

  @ApiProperty({ example: 8000 })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  unitPrice!: number;

  @ApiPropertyOptional({
    example: 7500,
    description: 'Price after the depot dynamic rule; absent = unitPrice. Promos beat it or lose.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  currentPrice?: number;

  @ApiPropertyOptional({ description: 'A wholesale-band line: no promo applies, but it counts to the subtotal.' })
  @IsOptional()
  @IsBoolean()
  skipPromo?: boolean;
}

export class AutoApplyQuoteDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  depotId?: string;

  @ApiProperty({ enum: ['APP', 'COUNTER'] })
  @IsIn(['APP', 'COUNTER'])
  channel!: 'APP' | 'COUNTER';

  @ApiProperty({ type: [CartLineDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CartLineDto)
  lines!: CartLineDto[];

  @ApiPropertyOptional({ description: 'The customer has no earlier active/completed order.' })
  @IsOptional()
  @IsBoolean()
  firstOrder?: boolean;
}

/**
 * Admin "try it" for a basket: which rules would fire for this depot, channel and moment.
 * Same lines and answer as the internal quote, plus an optional moment to test a schedule at
 * (Friday 09:30 next week). Nothing is recorded.
 */
export class SimulatePromoRulesDto extends AutoApplyQuoteDto {
  @ApiPropertyOptional({ format: 'date-time', description: 'Moment to evaluate at; default now.' })
  @IsOptional()
  @IsISO8601()
  occurredAt?: string;
}

export class AppliedLineDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  productId!: string;

  @ApiProperty({ example: 8000, description: 'Price without a promo = the depot dynamic price (the quote currentPrice), not the catalogue price.' })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  unitPrice!: number;

  @ApiProperty({ example: 2 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  quantity!: number;

  @ApiProperty({ type: [String], description: "From the matching quote()'s LineResult." })
  @IsArray()
  // 'all', not '4': every other IsUUID() in this file (depotId, productId,
  // shippingAppliedRuleId, ...) accepts any UUID version, not just v4 — stay consistent.
  @IsUUID('all', { each: true })
  appliedRuleIds!: string[];

  @ApiProperty({ example: 6000 })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  unitPriceAfter!: number;

  @ApiProperty({ example: 0 })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  freeQty!: number;
}

/** A gift the order actually carries, with what it was worth. */
export class AppliedGiftDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  promoRuleId!: string;

  @ApiProperty({ format: 'uuid', description: 'The gift product.' })
  @IsUUID()
  productId!: string;

  @ApiProperty({ example: 8000, description: 'Quantity x unit price of the gift, in IDR.' })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  value!: number;
}

export class AutoApplyApplyDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  orderId!: string;

  @ApiProperty({ type: [AppliedLineDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AppliedLineDto)
  lines!: AppliedLineDto[];

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @IsOptional()
  @IsUUID()
  shippingAppliedRuleId?: string;

  @ApiPropertyOptional({ example: 1000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  shippingFeeOverride?: number;

  @ApiPropertyOptional({ example: 2000, description: 'Fee in effect before any override.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  originalShippingFee?: number;

  @ApiPropertyOptional({
    example: 5,
    description:
      'Total galon/unit count the shipping fee applies across (same quantity used to ' +
      'compute the delivery fee). Required whenever originalShippingFee is sent (0 is a ' +
      'valid value — e.g. a shipping-only order with no galon lines); omit both fields ' +
      'together when the order has no shipping-fee concept at all.',
  })
  @ValidateIf((o) => o.originalShippingFee != null)
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  shippingUnits?: number;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, description: 'ORDER_DISCOUNT rule that applied.' })
  @IsOptional()
  @IsUUID()
  orderDiscountRuleId?: string;

  @ApiPropertyOptional({ example: 10000, description: 'Rupiah the order discount took off.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  orderDiscountAmount?: number;

  @ApiPropertyOptional({ type: [AppliedGiftDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => AppliedGiftDto)
  gifts?: AppliedGiftDto[];
}

export class ActivePromoRulesQueryDto {
  @ApiProperty({ format: 'uuid', description: 'The depot whose counter is asking.' })
  @IsUUID()
  depotId!: string;
}

/** Datasets promotions/internal/report-table can answer (admin-service scheduled reports). */
export const REPORT_TABLE_DATASETS = ['PROMO_COST'] as const;

export class ReportTableQueryDto {
  @ApiProperty({ enum: REPORT_TABLE_DATASETS })
  @IsIn(REPORT_TABLE_DATASETS)
  dataset!: (typeof REPORT_TABLE_DATASETS)[number];

  @ApiProperty({ description: 'Window start, inclusive (ISO 8601).' })
  @IsISO8601()
  from!: string;

  @ApiProperty({ description: 'Window end, exclusive (ISO 8601).' })
  @IsISO8601()
  to!: string;
}
