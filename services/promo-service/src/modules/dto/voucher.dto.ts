import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  ValidateNested,
  IsISO8601,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  MinLength,
  Min,
  ArrayUnique,
} from 'class-validator';
import { INT4_MAX } from '@hydromart/platform';

import { DiscountType, VoucherStatus } from '../../domain/voucher';
import { WalletVoucher } from '../../application/services/voucher.service';

/* ---------- Requests ---------- */

export class CreateVoucherDto {
  /*
   * PRM-7: a floor under how guessable a code is.
   *
   * `GET /vouchers/:code` is public by design (a customer types a code off a banner), so a
   * three-character code is a code anybody can find by trying. Six characters is the
   * shortest thing still worth printing, and it is what every campaign here already uses.
   */
  @ApiProperty({ example: 'HEMAT10', description: 'Unique voucher code (stored uppercase).' })
  @IsString()
  @IsNotEmpty()
  @MinLength(6)
  @MaxLength(64)
  code!: string;

  @ApiPropertyOptional({ example: '10% off your refill order.' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  description?: string;

  @ApiProperty({ enum: DiscountType })
  @IsEnum(DiscountType)
  discountType!: DiscountType;

  @ApiProperty({
    example: 10,
    description: 'PERCENTAGE: percent 1..100. FIXED: rupiah off. Ignored (0) for FREE_SHIPPING.',
  })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  value!: number;

  @ApiPropertyOptional({ example: 50000, default: 0, description: 'Minimum order subtotal (IDR).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  minSpend?: number;

  @ApiPropertyOptional({ example: 20000, description: 'Cap for PERCENTAGE discounts (IDR).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  @Max(INT4_MAX)
  maxDiscount?: number;

  @ApiPropertyOptional({ type: String, format: 'date-time' })
  @IsOptional()
  @IsDateString()
  validFrom?: string;

  @ApiPropertyOptional({ type: String, format: 'date-time' })
  @IsOptional()
  @IsDateString()
  validUntil?: string;

  @ApiPropertyOptional({ example: 1000, description: 'Global redemption cap.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  @Max(INT4_MAX)
  usageLimit?: number;

  @ApiPropertyOptional({ example: 1, default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  perCustomerLimit?: number = 1;

  @ApiPropertyOptional({
    example: 5000000,
    description: 'Total discount budget (IDR); null = unlimited.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  @Max(INT4_MAX)
  budgetCap?: number;

  @ApiPropertyOptional({ default: true, description: 'Set false to save the voucher as a draft.' })
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  /**
   * PRM-4: who may spend it. `PUBLIC` is a campaign code anybody may type; `GRANTED` belongs
   * to the customers it is given to and appears in nobody else's wallet.
   */
  @ApiPropertyOptional({ enum: ['PUBLIC', 'GRANTED'], default: 'PUBLIC' })
  @IsOptional()
  @IsIn(['PUBLIC', 'GRANTED'])
  audience?: 'PUBLIC' | 'GRANTED';

  /**
   * Item 5 (B): limit the discount to ONE product or ONE category (never both; the service
   * refuses that). Omitted = the whole order, as every voucher always was.
   */
  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @IsOptional()
  @IsUUID()
  productId?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @IsOptional()
  @IsUUID()
  categoryId?: string | null;

  /** Several products at once; send [] to clear. Not together with productId / categoryId. */
  @ApiPropertyOptional({ type: [String], format: 'uuid' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  productIds?: string[];

  @ApiPropertyOptional({ nullable: true, example: 2, description: 'Covered units the basket must hold.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(99)
  minUnits?: number | null;

  /** Galon ke-6 (D7): spendable on app orders only. */
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  appOnly?: boolean;

  /** Auto-grant after this many qualifying app gallons (1..1000). null = never. Needs audience GRANTED and a validFrom. */
  @ApiPropertyOptional({ nullable: true, minimum: 1, maximum: 1000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  grantAfterAppGallons?: number | null;

  /**
   * Where the code may be spent. Null/omitted = every depot, which only a network-wide role
   * may create: a depot-scoped author (MANAGER) must name a depot in their own scope.
   */
  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @IsOptional()
  @IsUUID()
  depotId?: string | null;
}

export class UpdateVoucherDto extends PartialType(CreateVoucherDto) {
  @ApiPropertyOptional({
    format: 'date-time',
    description:
      'CA-2-53: the `updatedAt` this edit started from. The write is refused (409) if the stored row has moved since.',
  })
  @IsOptional()
  @IsISO8601()
  seenUpdatedAt?: string;

  @ApiPropertyOptional({ description: 'Enable or disable the voucher.' })
  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

/** One basket line, so a product/category-scoped voucher can price only what it covers. */
export class VoucherLineDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  productId!: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @IsOptional()
  @IsUUID()
  categoryId?: string | null;

  @ApiProperty({ example: 40000, description: 'Line total in IDR, after any automatic promo.' })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  lineTotal!: number;

  @ApiPropertyOptional({ example: 2, description: 'FREE_UNIT: units on the line.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  quantity?: number;

  @ApiPropertyOptional({ example: 8000, description: 'FREE_UNIT: the priced unit after automatic promos (a free BOGO row is 0).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  unitPrice?: number;
}

export class QuoteVoucherDto {
  @ApiProperty({ example: 'HEMAT10' })
  @IsString()
  @IsNotEmpty()
  code!: string;

  @ApiProperty({ example: 60000, description: 'Order product subtotal in IDR.' })
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  @Max(INT4_MAX)
  subtotal!: number;

  @ApiPropertyOptional({
    example: 8000,
    description: 'Order delivery fee in IDR (for FREE_SHIPPING vouchers).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  shippingFee?: number;
  /*
   * CA-2-65: the depot the order is being placed at.
   *
   * Optional on the wire so an older client is not broken — but the domain REFUSES a
   * depot-scoped voucher when the caller could not say which depot, rather than waving it
   * through. Defaulting the unknown case to "allow" would leave the same hole under a new
   * name.
   */
  @ApiPropertyOptional({ format: 'uuid', description: 'Depot the order belongs to.' })
  @IsOptional()
  @IsString()
  depotId?: string;

  @ApiPropertyOptional({
    type: [VoucherLineDto],
    description: 'Basket lines. Required for a voucher limited to a product or category.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => VoucherLineDto)
  lines?: VoucherLineDto[];
}

/**
 * Counter sale: the wallet being quoted belongs to the buyer standing at the depot, not to
 * the staff token making the call, so the customer must be named explicitly.
 */
export class InternalQuoteVoucherDto extends QuoteVoucherDto {
  @ApiProperty({ format: 'uuid', description: 'Customer whose wallet the voucher lives in.' })
  @IsUUID()
  customerId!: string;
}

/** Spec 5h: grant a voucher to a specific customer's wallet. */
export class GrantVoucherDto {
  @ApiProperty({ format: 'uuid', description: 'Customer to grant the voucher to.' })
  @IsUUID()
  customerId!: string;
}

export class RedeemVoucherDto {
  @ApiProperty({ example: 'HEMAT10' })
  @IsString()
  @IsNotEmpty()
  code!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  customerId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  orderId!: string;

  @ApiProperty({ example: 60000, description: 'Order product subtotal in IDR.' })
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  @Max(INT4_MAX)
  subtotal!: number;

  @ApiPropertyOptional({
    example: 8000,
    description: 'Order delivery fee in IDR (for FREE_SHIPPING vouchers).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  shippingFee?: number;
  /*
   * CA-2-65: the depot the order is being placed at.
   *
   * Optional on the wire so an older client is not broken — but the domain REFUSES a
   * depot-scoped voucher when the caller could not say which depot, rather than waving it
   * through. Defaulting the unknown case to "allow" would leave the same hole under a new
   * name.
   */
  @ApiPropertyOptional({ format: 'uuid', description: 'Depot the order belongs to.' })
  @IsOptional()
  @IsString()
  depotId?: string;

  @ApiPropertyOptional({
    type: [VoucherLineDto],
    description: 'Basket lines. Required for a voucher limited to a product or category.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => VoucherLineDto)
  lines?: VoucherLineDto[];

  /** Galon ke-6: who is redeeming. Absent = a legacy caller (the till is already gated by quote/internal). */
  @ApiPropertyOptional({ enum: ['APP', 'COUNTER'] })
  @IsOptional()
  @IsIn(['APP', 'COUNTER'])
  channel?: 'APP' | 'COUNTER';
}

/* ---------- Responses ---------- */

/** One voucher in the customer's wallet (spec 4a "Voucher kamu"). */
/**
 * PRM-7: everything an unauthenticated caller may learn about a code — enough to decide
 * whether to type it, nothing about how the campaign is performing.
 */
export class PublicVoucherPreviewDto {
  @ApiProperty({ example: 'HEMAT10' })
  code!: string;
  @ApiPropertyOptional({ nullable: true, example: '10% off your refill order.' })
  description!: string | null;
  @ApiProperty({ enum: DiscountType })
  discountType!: DiscountType;
  @ApiProperty({ example: 10 })
  value!: number;
  @ApiProperty({ example: 50000 })
  minSpend!: number;
  @ApiPropertyOptional({ nullable: true, example: 20000 })
  maxDiscount!: number | null;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'date-time' })
  validUntil!: Date | null;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid', description: 'Limited to this product.' })
  productId!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid', description: 'Limited to this category.' })
  categoryId!: string | null;
  @ApiProperty({ type: [String], description: 'Limited to these products (several).' })
  productIds!: string[];
  @ApiPropertyOptional({ nullable: true, example: 2, description: 'Covered units required.' })
  minUnits!: number | null;
}

export class MyVoucherDto {
  @ApiProperty({ example: 'HEMAT10' })
  code!: string;
  @ApiPropertyOptional({ nullable: true, example: '10% off your refill order.' })
  description!: string | null;
  @ApiProperty({ enum: DiscountType })
  discountType!: DiscountType;
  @ApiProperty({ example: 10 })
  value!: number;
  @ApiProperty({ example: 50000 })
  minSpend!: number;
  @ApiPropertyOptional({ nullable: true, example: 20000 })
  maxDiscount!: number | null;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'date-time' })
  validUntil!: Date | null;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid', description: 'Limited to this product.' })
  productId!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid', description: 'Limited to this category.' })
  categoryId!: string | null;
  @ApiProperty({ type: [String], description: 'Limited to these products (several).' })
  productIds!: string[];
  @ApiPropertyOptional({ nullable: true, example: 2, description: 'Covered units required.' })
  minUnits!: number | null;
  @ApiProperty({ enum: ['AVAILABLE', 'USED', 'EXPIRED', 'UPCOMING', 'SOLD_OUT'] })
  status!: VoucherStatus;

  static from(w: WalletVoucher): MyVoucherDto {
    return {
      code: w.voucher.code,
      description: w.voucher.description,
      discountType: w.voucher.discountType,
      value: w.voucher.value,
      minSpend: w.voucher.minSpend,
      maxDiscount: w.voucher.maxDiscount,
      validUntil: w.voucher.validUntil,
      productId: w.voucher.productId,
      categoryId: w.voucher.categoryId,
      productIds: w.voucher.productIds ?? [],
      minUnits: w.voucher.minUnits ?? null,
      status: w.status,
    };
  }
}

export class CounterVouchersQueryDto {
  @ApiProperty({ format: 'uuid', description: 'The buyer the cashier identified.' })
  @IsUUID()
  customerId!: string;

  @ApiProperty({ format: 'uuid', description: 'The depot whose counter is asking.' })
  @IsUUID()
  depotId!: string;
}

export class BrowseQueryDto {
  /**
   * The admin list's own filters. The HQ list used to read page one and drop inactive rows in
   * the browser, so a draft vanished and a code past the 50th was unreachable; the count and
   * the pages have to be the server's.
   */
  @ApiPropertyOptional({ enum: ['active', 'inactive'] })
  @IsOptional()
  @IsIn(['active', 'inactive'])
  status?: 'active' | 'inactive';

  @ApiPropertyOptional({ description: 'Part of the code or the description, any case.' })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  q?: string;

  @ApiPropertyOptional({ default: 1, minimum: 1, maximum: 1000 })
  @IsInt()
  @Min(1)
  @Max(1000)
  @Type(() => Number)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 100 })
  @IsInt()
  @Min(1)
  @Max(100)
  @Type(() => Number)
  limit?: number = 20;
}

/** C4: which order's redemption to give back. Idempotent — the order id is the key. */
export class ReleaseVoucherDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  orderId!: string;

  /**
   * CHK-1: the code a failed checkout tried to redeem against this order id, with the buyer.
   * Given both, a release that finds no redemption keeps the order's slot, so a redeem still
   * running here cannot burn the voucher after the checkout gave up on it.
   */
  @ApiPropertyOptional({ example: 'HEMAT10', description: 'Code the failed checkout tried.' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  voucherCode?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Buyer of the failed checkout.' })
  @IsOptional()
  @IsUUID()
  customerId?: string;
}

/** C4: whether anything was actually given back, and how much. */
export class ReleaseResponseDto {
  @ApiProperty({
    example: true,
    description: 'False when the order had no redemption — the common case.',
  })
  released!: boolean;

  @ApiProperty({
    example: 15000,
    description: 'The discount the buyer gets back on their next use, in IDR.',
  })
  discountReturned!: number;
}
