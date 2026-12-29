import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';

import { SubscriptionResponseDto } from './responses.generated.dto';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDateString,
  IsDefined,
  IsEnum,
  IsIn,
  IsInt,
  IsISO8601,
  IsLatitude,
  IsLongitude,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { INT4_MAX, IsNotBefore, decimalMax } from '@hydromart/platform';

import { OrderStatus } from '../../domain/order-status';

/** Delivery address snapshot supplied at checkout (frozen onto the order). */
export class DeliveryAddressDto {
  @ApiProperty({ example: 'Budi Santoso' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  recipientName!: string;

  @ApiProperty({ example: '081234567890' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  phone!: string;

  @ApiProperty({ example: 'Jl. Merdeka No. 10, RT 01/RW 02' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  addressLine!: string;

  @ApiProperty({ example: 'Bandung' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  city!: string;

  /*
   * Optional since the form stopped asking. The column stays and old rows keep their value —
   * order snapshots print it and crm-service segments on the city beside it — so this accepts
   * a province when one is sent and never demands one.
   */
  @ApiPropertyOptional({ example: 'Jawa Barat' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  province?: string;

  @ApiPropertyOptional({ example: '40111' })
  @IsOptional()
  @IsString()
  @MaxLength(10)
  postalCode?: string;

  // A number, as on the address book: IsLatitude alone lets "-6.9" through as a string.
  @ApiPropertyOptional({ example: -6.9147 })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsLatitude()
  latitude?: number;

  @ApiPropertyOptional({ example: 107.6098 })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsLongitude()
  longitude?: number;

  @ApiPropertyOptional({ example: 'Titip ke satpam bila tidak ada orang.' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  notes?: string;
}

/** Who collects an "ambil sendiri" order, and from which depot (the customer chooses it). */
export class PickupDto {
  @ApiProperty({ format: 'uuid', description: 'The depot the customer will collect from.' })
  @IsUUID()
  depotId!: string;

  @ApiProperty({ example: 'Budi', description: 'Who will collect the order.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  recipientName!: string;

  @ApiProperty({ example: '081234567890' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  phone!: string;
}

export class CheckoutDto {
  @ApiPropertyOptional({
    type: DeliveryAddressDto,
    description: 'Where to deliver. Send this OR `pickup`, never both and never neither.',
  })
  // @ValidateNested() says nothing about a field that is absent: without @IsDefined() a body
  // with no address validates clean and reaches the service as `undefined` — a 500 for a
  // request that was only ever the wrong shape. Required unless this is a pick-up; a body with
  // both, or with neither, is refused by the service as ORDER_CHECKOUT_MODE.
  @ValidateIf((o: CheckoutDto) => !o.pickup)
  @IsDefined()
  @ValidateNested()
  @Type(() => DeliveryAddressDto)
  deliveryAddress?: DeliveryAddressDto;

  @ApiPropertyOptional({
    type: PickupDto,
    description:
      '"Ambil sendiri": the customer collects the order at this depot. No address, no delivery fee, ' +
      'no express or slot. The depot must offer pick-up and be open.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => PickupDto)
  pickup?: PickupDto;

  @ApiPropertyOptional({
    format: 'uuid',
    deprecated: true,
    description:
      'Ignored: the map pin decides the depot (an unpinned address is refused). Still accepted so app builds that send it are not refused by the whitelist.',
  })
  @IsOptional()
  @IsUUID()
  depotId?: string;

  @ApiPropertyOptional({ example: 'HEMAT10', description: 'Optional discount voucher code.' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  voucherCode?: string;

  @ApiPropertyOptional({
    example: true,
    description:
      'The client priced this basket with the voucher ALONE, without the automatic promos (one promo per order). ' +
      'Without it, a voucher on a basket an automatic promo touches is refused as ORDER_VOUCHER_WITH_PROMO.',
  })
  @IsOptional()
  @IsBoolean()
  voucherReplacesPromos?: boolean;

  @ApiPropertyOptional({
    example: '2026-07-20 09:00-12:00',
    description:
      'Optional customer-preferred delivery time-window (free-form label, not slot-checked).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  deliveryWindow?: string;

  @ApiPropertyOptional({
    example: '2026-09-01T02:00:00.000Z',
    description:
      "The instant the chosen delivery slot starts (ISO-8601). It must be the start of one of the depot's own slots, between 30 minutes and 4 days from now, and cannot be combined with express.",
  })
  @IsOptional()
  @IsISO8601()
  scheduledFor?: string;

  @ApiPropertyOptional({
    example: true,
    description:
      'Express ("antar sekarang") instead of a scheduled window. The surcharge is read from the depot\'s settings server-side; no price is accepted from the client.',
  })
  @IsOptional()
  @IsBoolean()
  express?: boolean;
}

export class InternalOrderStatusResponseDto {
  @ApiProperty({ enum: OrderStatus })
  status!: OrderStatus;
}

/** What the checkout screen may offer for delivery timing at one depot. */
export class DeliveryOptionsResponseDto {
  @ApiProperty({ example: ['09.00-11.00', '11.00-13.00'] })
  slots!: string[];

  @ApiProperty({ example: true })
  expressEnabled!: boolean;

  @ApiProperty({ example: 5000, description: 'Surcharge in IDR, charged on the order.' })
  expressFee!: number;

  @ApiProperty({ example: 30 })
  expressEtaMinMinutes!: number;

  @ApiProperty({ example: 60 })
  expressEtaMaxMinutes!: number;

  @ApiProperty({
    example: ['2026-09-03'],
    description:
      'Local days within the booking horizon on which this depot is shut (a holiday, or a weekday it does not trade). A scheduled order for one of them is refused.',
  })
  closedDates!: string[];
}

export class ListOrdersQueryDto {
  /**
   * C6: counter sales only. Opt-in — absent means "either", so no existing list moves.
   *
   * The till uses it to show its OWN recent sales, which is what makes the void endpoint
   * reachable after a refresh and what turns the same list into the void report the app
   * never had.
   */
  @ApiPropertyOptional({ type: Boolean, description: 'Counter sales only.' })
  @IsOptional()
  // class-transformer never invokes this for an absent key, so the `undefined` guard the
  // first draft carried was a branch nothing could reach. An absent `isWalkIn` stays
  // absent because the transform is not called at all — asserted below.
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  isWalkIn?: boolean;

  // Bound the OFFSET skip: page*limit is an offset, so an unbounded page (page=1e6)
  // would make Postgres walk ~100M rows. With limit<=100 and the (status|depot,
  // createdAt) composite indexes, page<=1000 caps the skip at ~100k rows.
  //
  // `cursor` below is the way past that ceiling without an offset at all (audit Q-16):
  // pass the previous response's `nextCursor` and the read seeks straight to that row.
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

  @ApiPropertyOptional({
    description:
      'Keyset cursor from the previous response (`nextCursor`). Reads the next page ' +
      'without an OFFSET; `page` is ignored when this is given.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  cursor?: string;

  @ApiPropertyOptional({ enum: OrderStatus })
  @IsOptional()
  @IsEnum(OrderStatus)
  status?: OrderStatus;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Restrict the staff queue to one depot (6a).',
  })
  @IsOptional()
  @IsUUID()
  depotId?: string;

  @ApiPropertyOptional({
    description:
      'HQ tray: only orders that reached no depot (legacy rows from when checkout failed open).',
  })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  unrouted?: boolean;

  // Audit F-12: HQ global search used to pull a page of orders and match order numbers
  // in the browser, so it only ever found the twenty most recent.
  @ApiPropertyOptional({ description: 'Case-insensitive substring of the order number.' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  orderNumber?: string;

  // Flow 8c-1: payment reconciliation totals a whole day, so it reads every order placed in
  // that day instead of summing whatever twenty rows came first. Half-open, as the reports are.
  @ApiPropertyOptional({ description: 'Placed at or after this instant (ISO 8601, inclusive).' })
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiPropertyOptional({ description: 'Placed before this instant (ISO 8601, exclusive).' })
  @IsOptional()
  @IsISO8601()
  @IsNotBefore('from')
  to?: string;
}

/** HQ fills in the fulfilling depot of an order that has none. */
export class AssignDepotDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  depotId!: string;
}

/** FR-034: the total the screen is about to show, to read the PPN inside it. */
export class TaxPreviewQueryDto {
  @ApiProperty({ example: 25000, description: 'The order total in IDR (PPN-inclusive).' })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000_000)
  total!: number;

  @ApiPropertyOptional({ format: 'uuid', description: 'The depot that will serve the order; its rate may differ.' })
  @IsOptional()
  @IsUUID()
  depotId?: string;
}

export class TaxPreviewResponseDto {
  @ApiProperty({ example: 2477, description: 'IDR already inside the total; 0 when none applies.' })
  amount!: number;

  @ApiProperty({ example: 11, nullable: true, type: Number })
  percent!: number | null;
}

/** 2026-11-20: the customer moves their own order to another address (same depot only). */
export class ChangeOrderAddressDto {
  @ApiProperty({ type: DeliveryAddressDto })
  @IsDefined()
  @ValidateNested()
  @Type(() => DeliveryAddressDto)
  deliveryAddress!: DeliveryAddressDto;
}

/** FR-052: the customer moves their own delivery to another slot. */
export class RescheduleOrderDto {
  @ApiProperty({
    example: '2026-09-01T04:00:00.000Z',
    description: "The instant the new delivery slot starts (ISO-8601), same rules as checkout's scheduledFor.",
  })
  @IsISO8601()
  scheduledFor!: string;
}

export class CancelOrderDto {
  @ApiPropertyOptional({
    example: 'Berubah pikiran.',
    description: 'Optional cancellation reason.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;
}

/** Internal (payment-service): a settled refund amount to record on the order (22a). */
export class InternalRefundDto {
  @ApiProperty({ example: 25000, description: 'Refunded amount in rupiah.' })
  @IsNumber()
  @Min(0)
  @Max(decimalMax(12, 2))
  amount!: number;
}

/** Internal (payment-service): something happened to an order's payment that someone must hear. */
export const PAYMENT_NOTICE_KINDS = ['FAILED', 'REMINDER', 'PROOF_UPLOADED', 'UNCONFIRMED'] as const;
export type PaymentNoticeKind = (typeof PAYMENT_NOTICE_KINDS)[number];

export class InternalPaymentNoticeDto {
  @ApiProperty({ enum: PAYMENT_NOTICE_KINDS })
  @IsIn(PAYMENT_NOTICE_KINDS as unknown as string[])
  kind!: PaymentNoticeKind;

  @ApiProperty({ example: 25000, description: 'The payment amount in rupiah.' })
  @IsNumber()
  @Min(0)
  @Max(decimalMax(12, 2))
  amount!: number;

  @ApiPropertyOptional({ enum: ['REJECTED', 'EXPIRED'], description: 'Why a FAILED payment failed.' })
  @IsOptional()
  @IsIn(['REJECTED', 'EXPIRED'])
  reason?: 'REJECTED' | 'EXPIRED';
}

/** Internal: batch-read the mean rating over a courier's delivered orders (design 4c). */
export class RatingBatchDto {
  @ApiProperty({
    type: [String],
    format: 'uuid',
    description: 'Order ids to average reviews over.',
  })
  @IsArray()
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  orderIds!: string[];
}

/** Internal: batch-read authoritative order totals for cross-service reporting. */
export class OrderValueBatchDto {
  @ApiProperty({ type: [String], format: 'uuid', minItems: 1, maxItems: 500, uniqueItems: true })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  orderIds!: string[];
}

export class OrderValueDto {
  @ApiProperty({ format: 'uuid' })
  orderId!: string;

  @ApiProperty({
    format: 'uuid',
    nullable: true,
    description:
      'PAY-4: the account this order belongs to, or null for a counter sale with no ' +
      'account. payment-service refuses to open a payment on somebody else’s order.',
  })
  customerId!: string | null;

  @ApiProperty({ example: 'HM-20260806-1000001', description: 'Human-readable order number.' })
  orderNumber!: string;

  @ApiProperty({ example: 50_000, description: 'Authoritative order total in integer IDR.' })
  totalIdr!: number;

  @ApiProperty({
    format: 'uuid',
    nullable: true,
    description:
      "The order's depot, or null while unassigned. payment-service scopes settlement on it.",
  })
  depotId!: string | null;

  @ApiProperty({
    example: 'CANCELLED',
    description:
      "The order's current status. payment-service refuses to REJECT a refund on a " +
      'cancelled order: a cancelled order that was paid gets its money back (CA-2-34).',
  })
  status!: string;
}

/** Spec 7b: set up a recurring galon delivery. */
export class CreateSubscriptionDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  productId!: string;

  @ApiProperty({ minimum: 1, description: 'Units delivered each cycle.' })
  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  quantity!: number;

  @ApiProperty({ enum: ['WEEKLY', 'BIWEEKLY', 'MONTHLY'] })
  @IsIn(['WEEKLY', 'BIWEEKLY', 'MONTHLY'])
  frequency!: 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY';

  @ApiProperty({ format: 'date-time', description: 'First scheduled delivery.' })
  @IsDateString()
  firstDeliveryAt!: string;

  @ApiProperty({ type: DeliveryAddressDto })
  // @ValidateNested() says nothing about a field that is absent: without @IsDefined() a body
  // with no address validates clean and reaches the service as `undefined` — a 500 for a
  // request that was only ever the wrong shape.
  @IsDefined()
  @ValidateNested()
  @Type(() => DeliveryAddressDto)
  deliveryAddress!: DeliveryAddressDto;

  /** P3-5: the saved address it was picked from; the plan then follows that address. */
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  addressId?: string;
}

/**
 * K1.9: move a standing plan to a different address.
 *
 * The whole snapshot, not an address-book id: the plan holds its own copy on purpose, so
 * that editing an address book entry cannot silently re-route a standing order or change
 * which depot prices it (D7). Sending the same shape the create route takes keeps those
 * two facts identical rather than nearly identical.
 */
export class ChangeSubscriptionAddressDto {
  @ApiProperty({ type: DeliveryAddressDto })
  // `@ValidateNested()` alone passes an ABSENT object — it validates what is there, and
  // nothing is there. The route then reads `.recipientName` off undefined and answers 500
  // to a request that is simply malformed. `@IsDefined()` is what makes it a 400.
  @IsDefined()
  @ValidateNested()
  @Type(() => DeliveryAddressDto)
  deliveryAddress!: DeliveryAddressDto;

  /** P3-5: the saved address it was picked from; the plan then follows that address. */
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  addressId?: string;
}

/**
 * D10: what depot-service sends when an operator sets a subscription up for a customer.
 *
 * Same shape as the customer's own, minus the address — the engine reads the customer's
 * primary one. An operator typing an address on somebody else's behalf is how the
 * unroutable plans D3 refuses were created.
 */
export class CreateSubscriptionForCustomerDto {
  @ApiProperty({ format: 'uuid', description: 'Registered customer the plan is for.' })
  @IsUUID()
  customerId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  productId!: string;

  @ApiProperty({ minimum: 1, description: 'Units delivered each cycle.' })
  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  quantity!: number;

  @ApiProperty({ enum: ['WEEKLY', 'BIWEEKLY', 'MONTHLY'] })
  @IsIn(['WEEKLY', 'BIWEEKLY', 'MONTHLY'])
  frequency!: 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY';

  @ApiProperty({ format: 'date-time', description: 'First scheduled delivery.' })
  @IsDateString()
  firstDeliveryAt!: string;

  /**
   * The depot typing it in. Informational: the plan belongs to the depot its pin routes to
   * (owner decision 2026-11-21), which the answer names as `servingDepotId`. Accepted so a
   * depot-service that sends it is not refused by the whitelist.
   */
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  depotId?: string;
}

/** P3-3: the depot change to dry-run against every active plan (absent = unchanged). */
export class SubscriptionReroutePreviewDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  depotId!: string;

  // `false` previews closing the depot; `true` previews reopening it, which needs where it
  // would serve from (lat, lng, serviceRadiusKm — checked in the handler).
  @ApiPropertyOptional({ description: '`false` previews closing the depot, `true` reopening it.' })
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @ApiPropertyOptional({ example: -6.9147 })
  @IsOptional()
  @IsLatitude()
  lat?: number;

  @ApiPropertyOptional({ example: 107.6098 })
  @IsOptional()
  @IsLongitude()
  lng?: number;

  @ApiPropertyOptional({ example: 5 })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(1000)
  serviceRadiusKm?: number;

  /** P3-4: a redrawn area (rings of {lat, lng}); null clears it. Shape checked in the handler. */
  @ApiPropertyOptional({ nullable: true, description: 'Rings of { lat, lng }; null clears the area.' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  serviceArea?: { lat: number; lng: number }[][] | null;
}

/** Optional depot scope: which depot's subscription discount to answer against. */
export class DepotScopeQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Depot whose rate applies; omit for the global one.',
  })
  @IsOptional()
  @IsUUID()
  depotId?: string;
}

/** Spec 7c: rate a delivered/completed order. */
export class CreateReviewDto {
  @ApiProperty({ minimum: 1, maximum: 5, description: 'Star rating.' })
  @IsInt()
  @Min(1)
  @Max(5)
  rating!: number;

  @ApiPropertyOptional({ type: [String], description: 'Positive aspects tapped by the customer.' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  aspects?: string[];

  @ApiPropertyOptional({ description: 'Free-text comment.' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  comment?: string;

  @ApiPropertyOptional({ minimum: 0, description: 'Optional courier tip in IDR.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  tipAmount?: number;
}

export class UpdateOrderStatusDto {
  @ApiProperty({ enum: OrderStatus, description: 'Target status (must be a legal next state).' })
  @IsEnum(OrderStatus)
  status!: OrderStatus;

  @ApiPropertyOptional({ example: 'Driver Andi assigned.', description: 'Optional note.' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  note?: string;

  @ApiPropertyOptional({ description: 'Courier display name (set on DRIVER_ASSIGNED).' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  driverName?: string;

  @ApiPropertyOptional({ description: 'Courier user id (set on DRIVER_ASSIGNED); groups reports.' })
  @IsOptional()
  @IsUUID()
  driverId?: string;

  @ApiPropertyOptional({
    description: 'Courier phone (set on DRIVER_ASSIGNED); lets the customer call the driver.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  driverPhone?: string;

  @ApiPropertyOptional({
    format: 'date-time',
    description: 'Customer-facing ETA (set on ON_DELIVERY by delivery-service).',
  })
  @IsOptional()
  @IsDateString()
  estimatedArrivalAt?: string;

  @ApiPropertyOptional({
    description:
      'CANCELLED only (delivery-service): the courier still holds the collected cash, so the refund is parked for HQ instead of reversed.',
  })
  @IsOptional()
  @IsBoolean()
  holdRefund?: boolean;

  @ApiPropertyOptional({
    description:
      'CANCELLED only: refuse an order a courier has, or has ever had. For screens undoing a wrong input, which may be looking at a stale copy.',
  })
  @IsOptional()
  @IsBoolean()
  onlyBeforeCourier?: boolean;
}

/** One line of a counter sale. */
export class WalkInLineDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  productId!: string;

  @ApiProperty({ example: 2, minimum: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(999)
  quantity!: number;
}

/** Cash sale at the depot counter. The buyer's phone is optional (anonymous sale). */
export class WalkInSaleDto {
  /**
   * C11: the buyer came to the depot and asked for it to be delivered.
   *
   * Optional on purpose — present means deliver, absent means today's behaviour exactly.
   * No new enum and no new route: the system had only two ways to create an order, and
   * neither could produce a counter sale a courier would carry.
   */
  @ApiPropertyOptional({ type: DeliveryAddressDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => DeliveryAddressDto)
  deliveryAddress?: DeliveryAddressDto;

  @ApiProperty({ format: 'uuid', description: 'Depot making the sale.' })
  @IsUUID()
  depotId!: string;

  @ApiProperty({ type: [WalkInLineDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => WalkInLineDto)
  lines!: WalkInLineDto[];

  @ApiPropertyOptional({
    example: 'Bayar sisanya besok',
    description: "The cashier's own note on this sale. Staff only: the buyer never sees it.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  counterNote?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Resolved customer. Omit for an anonymous sale — no points, no CRM row.',
  })
  @IsOptional()
  @IsUUID()
  customerId?: string;

  @ApiPropertyOptional({ example: 'Budi Santoso' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  customerName?: string;

  @ApiPropertyOptional({ example: '081234567890' })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  customerPhone?: string;

  @ApiPropertyOptional({
    example: 'HEMAT10',
    description: "Voucher from the buyer's wallet. Requires customerId — a voucher has an owner.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  voucherCode?: string;

  @ApiPropertyOptional({
    example: 2,
    description:
      '#27: empty galon the buyer handed over at this sale. Omit when not asked; the ' +
      'service refuses a count above the galon lines actually sold.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  emptiesReturned?: number;

  @ApiPropertyOptional({
    example: 45000,
    description:
      'The total the till showed and collected against. When the sale prices differently ' +
      '(the phone resolved to an agen or a new buyer the quote did not know), the sale is ' +
      'refused with ORDER_COUNTER_TOTAL_CHANGED before anything is held. Omit = no check.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  expectedTotalIdr?: number;
}

/** Reversing a counter sale. The reason is required: a short drawer needs its account. */
export class VoidSaleDto {
  @ApiProperty({ example: 'Pembeli salah pilih ukuran galon.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  reason!: string;
}

/**
 * C12: what the cashier screen asks the server to price.
 *
 * Deliberately NO phone field. Resolving a phone mints an account, so a quote that took
 * one would print a customer on every keystroke — people who never bought anything,
 * sitting in the broadcast audience, who will never turn the opt-out off because nobody is
 * behind them. `customerId` arrives only after the cashier taps to identify the buyer.
 */
export class CounterQuoteDto {
  @ApiProperty({ format: 'uuid', description: 'Depot pricing the basket.' })
  @IsUUID()
  depotId!: string;

  @ApiProperty({ type: [WalkInLineDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => WalkInLineDto)
  lines!: WalkInLineDto[];

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'The buyer, once the cashier has identified them.',
  })
  @IsOptional()
  @IsUUID()
  customerId?: string;

  @ApiPropertyOptional({ example: 'HEMAT10', description: 'Rejected here rather than at Bayar.' })
  /**
   * C11: the buyer asked for it to be delivered. Optional — absent quotes a pick-up, exactly
   * as before. Present makes the quote include the ongkir, so the number on the till is the
   * number the sale will charge.
   */
  @ApiPropertyOptional({ type: DeliveryAddressDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => DeliveryAddressDto)
  deliveryAddress?: DeliveryAddressDto;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  voucherCode?: string;
}

/** C12: the deliberate tap that identifies a counter buyer — the one call that may create an account. */
export class CounterIdentifyDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  depotId!: string;

  @ApiProperty({ example: '081234567890' })
  @IsString()
  @MaxLength(30)
  phone!: string;

  @ApiPropertyOptional({ example: 'Budi Santoso' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;
}

/** C12: the priced basket. `total` is what the till charges — the screen stops adding up. */
export class AppliedPromoDto {
  @ApiProperty({
    example: '3f1c2a9e-7b6d-4e5f-8a90-1b2c3d4e5f60',
    description: 'The promo rule, so the till can mark it as applied on its list of live promos.',
  })
  ruleId!: string;

  @ApiProperty({ example: 'Jumat Berkah' })
  name!: string;

  @ApiProperty({
    enum: ['PRICE', 'FREE', 'ORDER', 'SHIPPING', 'GIFT'],
    description: 'Where it lands: PRICE is out of the subtotal, ORDER inside the discount, SHIPPING inside the ongkir.',
  })
  effect!: 'PRICE' | 'FREE' | 'ORDER' | 'SHIPPING' | 'GIFT';

  @ApiProperty({ example: 6000, description: 'Rupiah this promo took off the basket.' })
  amountIdr!: number;
}

export class CounterFreeItemDto {
  @ApiProperty({ example: '0b8f7c1e-5d0a-4c3e-9a51-2f7e1d6b9c40' })
  productId!: string;

  @ApiProperty({ example: 1 })
  quantity!: number;
}

export class CounterQuoteResponseDto {
  @ApiProperty({
    example: 60000,
    description: 'Shelf prices at this depot, before the discount layer.',
  })
  subtotalIdr!: number;

  @ApiProperty({
    example: 15000,
    description: 'Tier, agen price or voucher — the layer only the server knows.',
  })
  discountIdr!: number;

  @ApiProperty({
    example: 45000,
    description: 'What the buyer pays. The cash guard and the change both use this.',
  })
  totalIdr!: number;

  /**
   * C11: the ongkir already inside `totalIdr`, 0 for a pick-up.
   *
   * Its own line because a cashier taking cash has to be able to say what the extra is for —
   * and because the quote and the sale must agree on it to the rupiah. They used to differ
   * by exactly this number: the sale charged `subtotal + ongkir - diskon` and the quote
   * answered `subtotal - diskon`.
   */
  @ApiProperty({ example: 5000, description: 'Delivery fee included in the total, in rupiah.' })
  shippingIdr!: number;

  @ApiProperty({ example: false, description: 'The agen band priced this basket.' })
  agen!: boolean;

  @ApiProperty({
    nullable: true,
    example: null,
    description: 'Set when depot prices were unreachable and the catalogue was used.',
  })
  catalogFallback!: string | null;

  @ApiProperty({
    example: false,
    description: 'promo-service could not be read: this basket is priced without any promo.',
  })
  promoUnavailable!: boolean;

  @ApiProperty({
    example: false,
    description: 'The buyer has no earlier active/completed order, so first-order-only promos apply.',
  })
  firstOrder!: boolean;

  @ApiProperty({
    example: false,
    description:
      "A new buyer who would have had the first-order promo, held back because this cashier reached the depot's daily ceiling.",
  })
  firstOrderCapped!: boolean;

  @ApiProperty({
    type: () => [AppliedPromoDto],
    description: 'The auto-apply promos that changed this basket, biggest first.',
  })
  appliedPromos!: AppliedPromoDto[];

  @ApiProperty({
    type: () => [CounterFreeItemDto],
    description:
      'Units handed over at no charge, per product: buy-X-get-Y units and bundle gifts. ' +
      'They come out of stock like any other unit, so the till has to hand them over and count them.',
  })
  freeItems!: CounterFreeItemDto[];

  static from(quote: {
    subtotal: number;
    discount: number;
    total: number;
    agen: boolean;
    catalogFallback: string | null;
    promoUnavailable: boolean;
    shippingFee: number;
    appliedPromos: AppliedPromoDto[];
    firstOrder: boolean;
    firstOrderCapped: boolean;
    items: readonly { productId: string; unitPrice: number; quantity: number }[];
    promoGifts: { items: readonly { productId: string; quantity: number }[] };
  }): CounterQuoteResponseDto {
    // Free rows are the price-0 rows the promo layer added (BOGO), plus the gift rows kept
    // apart until reserve. Summed per product: the till shows one "+N gratis" per product.
    const free = new Map<string, number>();
    for (const row of [...quote.items.filter((i) => i.unitPrice === 0), ...quote.promoGifts.items]) {
      free.set(row.productId, (free.get(row.productId) ?? 0) + row.quantity);
    }
    return {
      freeItems: [...free].map(([productId, quantity]) => ({ productId, quantity })),
      firstOrder: quote.firstOrder,
      firstOrderCapped: quote.firstOrderCapped,
      appliedPromos: quote.appliedPromos.map((p) => ({
        ruleId: p.ruleId,
        name: p.name,
        effect: p.effect,
        amountIdr: p.amountIdr,
      })),
      subtotalIdr: quote.subtotal,
      discountIdr: quote.discount,
      totalIdr: quote.total,
      shippingIdr: quote.shippingFee,
      agen: quote.agen,
      catalogFallback: quote.catalogFallback,
      promoUnavailable: quote.promoUnavailable,
    };
  }
}

/** The cashier's running tally for their own open shift: what they have rung up, nothing more. */
export class CounterShiftSummaryQueryDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  depotId!: string;

  @ApiProperty({ format: 'date-time', description: 'When the shift opened.' })
  @IsISO8601()
  from!: string;
}

export class CounterShiftSummaryResponseDto {
  @ApiProperty({ example: 12, description: 'Counter sales this cashier has rung up since `from`, voids excluded.' })
  orderCount!: number;

  @ApiProperty({ example: 480000, description: 'Their total, all payment methods together.' })
  revenueIdr!: number;
}

/** C12: who the cashier just identified. The screen re-quotes with this id. */
export class CounterBuyerResponseDto {
  @ApiProperty({ format: 'uuid' })
  customerId!: string;
}

/**
 * UU PDP item 13 — who to forget. `phone` is accepted for symmetry with the other erasure
 * endpoints; subscriptions are always keyed on `customerId`, so it is not read here.
 */
/** A PDP export's subscription section: every plan, and whether the list stopped at its cap. */
export class PdpSubscriptionExportResponseDto {
  @ApiProperty({ description: 'True when the list stopped at its cap; the export then says so.' })
  truncated!: boolean;

  @ApiProperty({ type: [Object], description: 'Each plan with the address and pin it delivers to.' })
  items!: unknown[];
}

/** A PDP export's order section: every order of one person, and whether the list stopped at its cap. */
export class PdpOrderExportResponseDto {
  @ApiProperty({ description: 'True when the list stopped at its cap; the export then says so.' })
  truncated!: boolean;

  @ApiProperty({ type: [Object], description: 'Each order: items, amounts, and where it was sent.' })
  items!: unknown[];
}

/** depot-service asking where the plans behind its console rows deliver from now. */
export class ServingDepotsDto {
  @ApiProperty({ type: [String], format: 'uuid', maxItems: 500 })
  @IsArray()
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  ids!: string[];
}

export class PdpAnonymiseDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  customerId!: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  phone?: string | null;
}

/** The internal create's answer: the plan, and the depot it belongs to (owner decision 2026-11-21). */
export class InternalSubscriptionResponseDto extends SubscriptionResponseDto {
  @ApiProperty({ type: String, description: 'The depot whose area the plan pin is in.' })
  servingDepotId!: string;
}

/** The counter hands an "ambil sendiri" order over. */
export class PickupHandoverDto {
  @ApiPropertyOptional({
    example: 2,
    minimum: 0,
    description:
      'Empty galon the customer handed back. Required when the order has gallons (0 is an ' +
      'answer); refused above the number of gallons sold.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  emptiesReturned?: number;
}
