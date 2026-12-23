import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/*
 * WhatsApp ordering (HD-3). Everything personal (number, name, pin, address) sits under `customer`:
 * the audit trail keeps top-level values only and writes a nested object as "[object]". The ids a
 * person may need to trace (quoteId, orderNumber, placeBy) stay at the top so the trail shows them.
 */

export class WaLocationDto {
  @ApiProperty({ example: -6.25 }) @IsNumber() @Min(-90) @Max(90) lat!: number;
  @ApiProperty({ example: 106.92 }) @IsNumber() @Min(-180) @Max(180) lng!: number;
}

// An Indonesian mobile in any common spelling (wa_id 628..., 08..., +628...): what auth and crm both
// accept. Any other number is a 400 here, not a 503 loop when crm or auth refuses it later.
const WA_MSISDN = /^(\+?62|0)8\d{7,11}$/;
const WA_MSISDN_MESSAGE = 'msisdn harus nomor HP Indonesia (628..., 08... atau +628...).';

export class WaCustomerDto {
  @ApiProperty({ example: '6281234567890', description: 'The WhatsApp number (wa_id) the buyer writes from.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  @Matches(WA_MSISDN, { message: WA_MSISDN_MESSAGE })
  msisdn!: string;

  @ApiPropertyOptional({ description: 'WhatsApp profile name; the recipient name on a new address.' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @ApiPropertyOptional({ type: WaLocationDto, description: 'The pin the buyer sent (Pesan baru).' })
  @IsOptional()
  @ValidateNested()
  @Type(() => WaLocationDto)
  location?: WaLocationDto;

  @ApiPropertyOptional({ description: 'Full address as typed (Pesan baru), 10-200 characters.' })
  @IsOptional()
  @IsString()
  @Length(10, 200)
  address?: string;

  @ApiPropertyOptional({ description: 'Landmark (patokan) as typed.' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  landmark?: string;
}

export class WaCatalogDto {
  @ApiProperty({ type: WaCustomerDto })
  @ValidateNested()
  @Type(() => WaCustomerDto)
  customer!: WaCustomerDto;
}

export class WaQuoteDto extends WaCatalogDto {
  @ApiProperty({ enum: ['REPEAT', 'NEW'], description: 'REPEAT = the last order again; NEW = one product to a sent pin.' })
  @IsIn(['REPEAT', 'NEW'])
  mode!: 'REPEAT' | 'NEW';

  @ApiPropertyOptional({ description: 'NEW only: the product picked from the catalog.' })
  @IsOptional()
  @IsUUID()
  productId?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 20, description: 'NEW only.' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  quantity?: number;
}

export class WaPlaceDto extends WaQuoteDto {
  @ApiProperty({ format: 'uuid', description: "The bot's id for this summary. One summary places at most one order." })
  @IsUUID()
  quoteId!: string;

  @ApiProperty({ example: '2026-12-24T03:02:00.000Z', description: 'No order is written after this instant; at most 5 minutes ahead.' })
  @IsISO8601({ strict: true })
  placeBy!: string;

  @ApiProperty({ enum: ['CASH', 'QRIS'] })
  @IsIn(['CASH', 'QRIS'])
  method!: 'CASH' | 'QRIS';

  @ApiProperty({ description: 'The total the summary showed (IDR).' })
  @IsInt()
  @Min(0)
  expectedTotal!: number;

  @ApiProperty({ example: 'ASAP', description: "The summary's expectedDelivery: 'ASAP' or the slot start (ISO)." })
  @IsString()
  @MaxLength(40)
  expectedDelivery!: string;
}

export class WaCancelCustomerDto {
  @ApiProperty({ example: '6281234567890' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  @Matches(WA_MSISDN, { message: WA_MSISDN_MESSAGE })
  msisdn!: string;
}

export class WaCancelDto {
  @ApiProperty({ example: 'HM-20261224-000123' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  orderNumber!: string;

  @ApiProperty({ type: WaCancelCustomerDto })
  @ValidateNested()
  @Type(() => WaCancelCustomerDto)
  customer!: WaCancelCustomerDto;
}

const KINDS =
  'CATALOG, QUOTE, QUOTE_CHANGED, PLACED, EXPIRED, NO_PREVIOUS_ORDER, NEED_LOCATION, ACCOUNT_BLOCKED, OUT_OF_AREA, ' +
  'DEPOT_NOT_ENABLED, DEPOT_ON_HOLD, DEPOT_CLOSED, PRODUCT_UNAVAILABLE, BELOW_MINIMUM, REPEAT_TOO_LARGE, PAYMENT_UNAVAILABLE, ' +
  'ALREADY_CANCELLED (a pay button tapped again after its order was cancelled)';

export class WaDeliveryDto {
  @ApiProperty({ enum: ['ASAP', 'SLOT'] }) kind!: 'ASAP' | 'SLOT';
  @ApiPropertyOptional({ description: 'SLOT: the slot start (ISO).' }) at?: string;
  @ApiPropertyOptional({ example: '09.00-11.00', description: 'SLOT: the window as the depot lists it.' }) window?: string;
}

export class WaNamedDto {
  @ApiProperty() name!: string;
}

export class WaProductDto {
  @ApiProperty() productId!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ description: "The depot's own retail price for one (IDR)." }) unitPrice!: number;
}

export class WaLineDto {
  @ApiProperty() productId!: string;
  @ApiProperty() name!: string;
  @ApiProperty() quantity!: number;
  @ApiProperty({ description: '0 for a free (promo) line.' }) unitPrice!: number;
  @ApiProperty() lineTotal!: number;
}

export class WaAddressDto {
  @ApiProperty() line!: string;
  @ApiProperty({ nullable: true, type: String }) landmark!: string | null;
}

export class WaOpenOrderDto {
  @ApiProperty() orderNumber!: string;
  @ApiProperty() total!: number;
}

export class WaOpenOrdersDto {
  @ApiProperty() count!: number;
  @ApiProperty({ type: WaOpenOrderDto, nullable: true }) latest!: WaOpenOrderDto | null;
}

export class WaConsentDto {
  @ApiProperty({ description: 'The consent sentence, exactly as the summary must show it.' }) text!: string;
  @ApiProperty({ description: 'This number said STOP to status updates.' }) stopped!: boolean;
}

/** One answer shape for catalog, quote and place: `kind` says which fields are present. */
export class WaOrderResultDto {
  @ApiProperty({ description: KINDS }) kind!: string;
  @ApiPropertyOptional({ type: WaNamedDto }) depot?: WaNamedDto;
  @ApiPropertyOptional({ type: [WaProductDto], description: 'CATALOG.' }) products?: WaProductDto[];
  @ApiPropertyOptional({ type: [WaLineDto], description: 'QUOTE, QUOTE_CHANGED.' }) items?: WaLineDto[];
  @ApiPropertyOptional() subtotal?: number;
  @ApiPropertyOptional() deliveryFee?: number;
  @ApiPropertyOptional() discount?: number;
  @ApiPropertyOptional({ description: 'QUOTE, QUOTE_CHANGED, PLACED (IDR).' }) total?: number;
  @ApiPropertyOptional({ type: WaDeliveryDto }) delivery?: WaDeliveryDto;
  @ApiPropertyOptional({ description: "'ASAP' or the slot start (ISO); send it back as place's expectedDelivery." })
  expectedDelivery?: string;
  @ApiPropertyOptional({ enum: ['CASH', 'QRIS'], isArray: true, description: 'The pay buttons to show.' })
  methods?: ('CASH' | 'QRIS')[];
  @ApiPropertyOptional({ type: WaAddressDto }) address?: WaAddressDto;
  @ApiPropertyOptional({ type: WaOpenOrdersDto }) openOrders?: WaOpenOrdersDto;
  @ApiPropertyOptional({ type: WaConsentDto }) consent?: WaConsentDto;
  @ApiPropertyOptional({ description: 'BELOW_MINIMUM: the depot minimum (IDR).' }) minimum?: number;
  @ApiPropertyOptional({ description: 'PLACED, ALREADY_CANCELLED.' }) orderNumber?: string;
  @ApiPropertyOptional({ description: 'PLACED: the /track?token= key.' }) trackingToken?: string;
  @ApiPropertyOptional({ enum: ['CASH', 'QRIS'], description: 'PLACED: the stored method.' }) method?: string;
  @ApiPropertyOptional({
    enum: ['RECORDED', 'STOPPED', 'FAILED'],
    description: 'PLACED: promise status updates only when RECORDED.',
  })
  updates?: string;
}

export class WaCancelResultDto {
  @ApiProperty({ enum: ['CANCELLED', 'ALREADY_CANCELLED', 'TOO_LATE', 'NEEDS_CS', 'NOT_WA_ORDER', 'NOT_FOUND', 'ACCOUNT_BLOCKED'] })
  kind!: string;
  @ApiProperty() orderNumber!: string;
  @ApiProperty({ enum: ['CASH', 'QRIS'], nullable: true, type: String }) method!: string | null;
}

/** HD-4: `GET orders/internal/track/:token`. */
export class TrackingSubjectResponseDto {
  @ApiProperty() orderId!: string;
  @ApiProperty() customerId!: string;
  @ApiProperty({ type: String, nullable: true }) depotId!: string | null;
  @ApiProperty() status!: string;
  @ApiProperty({ enum: ['CASH', 'QRIS'], nullable: true, type: String }) waPaymentMethod!: string | null;
  @ApiProperty({ description: 'IDR.' }) total!: number;
}
