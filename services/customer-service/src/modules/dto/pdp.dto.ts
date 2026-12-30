import { ApiProperty } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/** The closing report (depot-service): which of one day's buyers are agen. One depot-day, so 2,000 is ample. */
export class ResellersAmongDto {
  @ApiProperty({ type: [String], maxItems: 2000 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2000)
  @IsUUID('all', { each: true })
  customerIds!: string[];
}

/** F-018: the retention sweep's call (admin-service). Agen stopped before this instant lose their photo. */
export class PurgeResellerPhotosDto {
  @ApiProperty({ type: String, format: 'date-time' })
  @IsISO8601()
  cutoff!: string;
}

export class PurgeResellerPhotosResponseDto {
  @ApiProperty({ type: Number, description: 'Registration photos deleted on this call.' })
  purged!: number;
}

/** Body of the internal anonymise call (UU PDP tahap 1, item 13). */
export class PdpCustomerDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  customerId!: string;
}

/**
 * order-service reporting where a customer just bought water, so a self-registered
 * customer appears in that depot's directory (§I). Not a "set my favourite depot": the
 * service only writes it when there is none.
 */
export class ClaimFavoriteDepotDto {
  @IsUUID()
  customerId!: string;

  @IsUUID()
  depotId!: string;
}

/**
 * §I: resolve the counter buyer by phone. `depotId` is optional so a caller with no depot
 * context can still resolve an identity without claiming the customer for a depot.
 */
export class ResolveByPhoneDto {
  @ApiProperty({ example: '+6281234567890' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  phone!: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  fullName?: string;

  @ApiProperty({ required: false, format: 'uuid' })
  @IsOptional()
  @IsUUID()
  depotId?: string;
}
