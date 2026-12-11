import { ApiProperty, ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsIn,
  IsNotEmpty,
  ValidateNested,
  IsISO8601,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsObject,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { decimalMax } from '@hydromart/platform';

import { OwnershipType } from '../../domain/inventory';
import { noHold } from '../../domain/quality-hold';
import { DepotRecord } from '../../application/ports/depot.repository';

export class BrowseDepotsQueryDto {
  @ApiPropertyOptional({ description: 'Also return each depot drawn service area.' })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  includeArea?: boolean;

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

  @ApiPropertyOptional({ enum: OwnershipType })
  @IsOptional()
  @IsEnum(OwnershipType)
  ownershipType?: OwnershipType;

  @ApiPropertyOptional({ description: 'Search by depot name, code, or city.' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}

export class NearbyDepotsQueryDto {
  @ApiProperty({ example: -6.1944, description: 'Caller latitude.' })
  @Type(() => Number)
  @IsLatitude()
  lat!: number;

  @ApiProperty({ example: 106.8412, description: 'Caller longitude.' })
  @Type(() => Number)
  @IsLongitude()
  lng!: number;

  @ApiPropertyOptional({ default: 10, minimum: 1, maximum: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

/** One owner of a franchise depot and their share of its revenue. */
export class DepotOwnerShareDto {
  @ApiProperty({ description: 'Franchise owner account id.' })
  @IsUUID()
  ownerId!: string;

  @ApiProperty({
    description: 'Percent of revenue, above 0 and at most 100, two decimals.',
    example: 60,
  })
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(100)
  sharePct!: number;

  @ApiProperty({ description: 'Exactly one owner of a depot is the primary.' })
  @IsBoolean()
  isPrimary!: boolean;
}

export class CreateDepotDto {
  @ApiProperty({ example: 'JKT-01' })
  @IsString()
  @MaxLength(30)
  code!: string;

  @ApiProperty({ example: 'Depot Cikini' })
  @IsString()
  @MaxLength(150)
  name!: string;

  @ApiProperty({ enum: OwnershipType })
  @IsEnum(OwnershipType)
  ownershipType!: OwnershipType;

  @ApiProperty({ example: 'Jl. Cikini Raya No. 1' })
  @IsString()
  @MaxLength(300)
  address!: string;

  @ApiProperty({ example: 'Jakarta Pusat' })
  @IsString()
  @MaxLength(100)
  city!: string;

  @ApiProperty({ example: 'DKI Jakarta' })
  @IsString()
  @MaxLength(100)
  province!: string;

  @ApiProperty({ example: -6.1944 })
  @Type(() => Number)
  @IsLatitude()
  lat!: number;

  @ApiProperty({ example: 106.8412 })
  @Type(() => Number)
  @IsLongitude()
  lng!: number;

  @ApiPropertyOptional({ example: 5, description: 'Service/delivery radius in km.' })
  @IsOptional()
  @Type(() => Number)
  @IsPositive()
  serviceRadiusKm?: number;

  @ApiProperty({ example: 5000, description: 'Flat delivery fee in IDR.' })
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(decimalMax(12, 2))
  deliveryFee!: number;

  @ApiPropertyOptional({ example: 20000, description: 'Minimum order amount in IDR.' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(decimalMax(12, 2))
  minOrderAmount?: number;

  @ApiPropertyOptional({ description: 'Franchise owner (account id) who manages this depot.' })
  @IsOptional()
  @IsUUID()
  ownerId?: string;

  @ApiPropertyOptional({
    type: [DepotOwnerShareDto],
    description:
      'All owners and their shares (sum 100, one primary). Takes precedence over ownerId, which means a single owner at 100%.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => DepotOwnerShareDto)
  owners?: DepotOwnerShareDto[];

  @ApiPropertyOptional({
    description:
      "Depot's own WhatsApp number for operational messages (SOP sales update). Digits " +
      'only, optionally +-prefixed — crm-service rejects anything else, and the send path ' +
      'is fail-open, so a dashed number here would mean the depot silently never gets its ' +
      'report. Same rule as SendNotificationDto.phone, stated where it is typed.',
    example: '081234567890',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\+?[0-9]{8,15}$/, {
    message: 'contactPhone must be 8-15 digits, optionally prefixed with +',
  })
  @MaxLength(20)
  contactPhone?: string;

  @ApiPropertyOptional({ description: "Depot's bank name for direct payment.", example: 'BCA' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  paymentBankName?: string;

  @ApiPropertyOptional({ description: "Depot's bank account number.", example: '1234567890' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  paymentBankAccountNumber?: string;

  @ApiPropertyOptional({ description: "Depot's bank account holder name." })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  paymentBankAccountHolder?: string;

  @ApiPropertyOptional({ description: "URL of the depot's static QRIS image." })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  paymentQrisImageUrl?: string;

  // ponytail: JSON blobs validated shallowly (shape documented in schema.prisma); tighten to
  // nested DTOs if operators start submitting malformed hours/holidays.
  @ApiPropertyOptional({
    description:
      'Weekly hours, e.g. { "mon": { "open": "08:00", "close": "21:00", ' +
      '"breakStart": "12:00", "breakEnd": "13:00" } }. The break is optional per day — ' +
      'Friday simply carries an earlier breakStart, no special field.',
  })
  @IsOptional()
  @IsObject()
  operatingHours?: Record<
    string,
    { open: string; close: string; breakStart?: string; breakEnd?: string }
  >;

  @ApiPropertyOptional({ description: 'Closure dates, e.g. [{ "date": "2026-08-17" }].' })
  @IsOptional()
  @IsArray()
  holidays?: { date: string; label?: string }[];

  @ApiPropertyOptional({
    nullable: true,
    description:
      'Drawn service area: a list of polygons, each a list of { lat, lng }. When present it, ' +
      'not the radius, decides whether the depot serves a point. null or [] clears it (radius ' +
      'routing again). Refused if a polygon crosses itself, has under 3 or over 200 points, or ' +
      'there are more than 5.',
  })
  @IsOptional()
  @IsArray()
  serviceArea?: unknown[] | null;
}

export class UpdateDepotDto extends PartialType(CreateDepotDto) {
  @ApiPropertyOptional({
    format: 'date-time',
    description:
      'CA-2-53: the `updatedAt` this edit started from. The write is refused (409) if the stored row has moved since.',
  })
  @IsOptional()
  @IsISO8601()
  seenUpdatedAt?: string;
  // No `active` (2026-11-20): switching a depot off or on is DELETE and POST …/reactivate,
  // head office's (depotLifecycle), with their own checks and audit — not a field of an edit
  // its manager may send.
}

/**
 * `PUT /depots/:depotId/owners`: who owns a depot and how its revenue is split, set by head
 * office (depotLifecycle). The PATCH that edits a depot is its manager's (depotAdmin), so head
 * office, who may change owners, could not reach the one route that changed them.
 */
export class UpdateDepotOwnersDto {
  @ApiProperty({ enum: OwnershipType })
  @IsEnum(OwnershipType)
  ownershipType!: OwnershipType;

  @ApiProperty({
    type: [DepotOwnerShareDto],
    description: 'All owners and their shares (sum 100, one primary). Empty for HKP.',
  })
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => DepotOwnerShareDto)
  owners!: DepotOwnerShareDto[];

  @ApiProperty({
    format: 'date-time',
    description: 'The `updatedAt` this change started from; refused (409) if the depot moved since.',
  })
  @IsISO8601()
  seenUpdatedAt!: string;
}

/* ---------- Public projection ---------- */

/**
 * What an UNAUTHENTICATED caller may see about a depot: enough to browse, locate and
 * price a delivery, and nothing else.
 *
 * The full `DepotRecord` used to be served straight off the public browse/detail
 * routes, which published every depot's bank name, account number and account holder
 * to anyone who asked — scrapeable in bulk and ideal material for "transfer to this
 * account" fraud using a real depot's details. Payment destinations now live behind
 * `GET /depots/:id/payment-info` (any signed-in user, one depot at a time) and the
 * ownership/audit fields behind the staff route `GET /depots/manage/:id`.
 */
export class PublicDepotView {
  @ApiProperty() id!: string;
  @ApiProperty() code!: string;
  @ApiProperty() name!: string;
  @ApiProperty() address!: string;
  @ApiProperty() city!: string;
  @ApiProperty() province!: string;
  @ApiProperty() lat!: number;
  @ApiProperty() lng!: number;
  @ApiProperty() serviceRadiusKm!: number;
  @ApiProperty() deliveryFee!: number;
  @ApiProperty({ nullable: true }) minOrderAmount!: number | null;
  @ApiProperty() operatingHours!: unknown;
  @ApiProperty({ type: [Object] }) holidays!: unknown[];
  @ApiProperty() active!: boolean;
  /*
   * L2.3 — whether this depot can be paid that way, WITHOUT saying where the money goes.
   *
   * Payment is direct-to-depot: a transfer lands in this depot's own account and a QRIS is
   * this depot's own printed code, so "can I pay by transfer here" is a per-depot question
   * that the platform-wide `GET /payments/methods` cannot answer. Checkout was answering it
   * with a hardcoded yes, and production on 2026-08-26 had three active depots with neither.
   *
   * Booleans rather than the details themselves, deliberately: publishing the account
   * number on this anonymous route is the exact leak the class note below records closing.
   */
  @ApiProperty() acceptsTransfer!: boolean;
  @ApiProperty() acceptsQris!: boolean;
  /**
   * Whether a customer may order here and collect it at the depot ("ambil sendiri"). A per-depot
   * setting, so `from` cannot know it and says false; the controller fills in the real answer.
   */
  @ApiProperty() acceptsPickup!: boolean;
  /** HD-14: a held depot takes no orders. Only the fact and the day it began: never why. */
  @ApiProperty({ example: { active: false, since: null } }) qualityHold!: { active: boolean; since: string | null };
  /**
   * The drawn service area, ONLY when the caller asks for it (`?includeArea=true`): it can be
   * tens of KB per depot and the storefront never needs the shape, only `withinService`.
   * order-service asks, because it has to decide membership itself. Absent otherwise.
   */
  @ApiPropertyOptional({
    type: 'array',
    items: { type: 'array', items: { type: 'object' } },
    nullable: true,
  })
  serviceArea?: unknown[][] | null;

  /**
   * A single-parameter on purpose: it is passed straight to `Array.map`, which would hand a
   * second parameter the index — and every depot after the first would publish its polygons.
   * The variant that includes the area is a different function, `fromWithArea`.
   */
  static from(d: DepotRecord): PublicDepotView {
    return {
      id: d.id,
      code: d.code,
      name: d.name,
      address: d.address,
      city: d.city,
      province: d.province,
      lat: d.lat,
      lng: d.lng,
      serviceRadiusKm: d.serviceRadiusKm,
      deliveryFee: d.deliveryFee,
      minOrderAmount: d.minOrderAmount,
      operatingHours: d.operatingHours,
      holidays: d.holidays,
      active: d.active,
      // Trimmed: a field of spaces is not an account anyone can transfer to.
      acceptsTransfer: (d.paymentBankAccountNumber ?? '').trim().length > 0,
      acceptsQris: (d.paymentQrisImageUrl ?? '').trim().length > 0,
      acceptsPickup: false,
      qualityHold: d.qualityHold ?? noHold,
    };
  }
}

export function publicDepotWithArea(d: DepotRecord): PublicDepotView {
  return { ...PublicDepotView.from(d), serviceArea: d.serviceArea ?? null };
}

/** `?asOf=` on the internal owner route: the moment whose ownership split is wanted. */
export class InternalOwnerQueryDto {
  @ApiPropertyOptional({ description: 'ISO time; the owners that applied then. Default: now.' })
  @IsOptional()
  @IsISO8601()
  asOf?: string;
}

/** `?includeArea=true` on the browse and detail routes. */
export class IncludeAreaQueryDto {
  @ApiPropertyOptional({ description: 'Also return the drawn service area (serviceArea).' })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  includeArea?: boolean;
}

/**
 * The public projection plus the distance annotation, for `GET /depots/nearby`.
 *
 * That route was returning the whole `DepotRecord` — every depot's bank name, account
 * number and account holder, on an anonymous endpoint, which is the exact leak
 * `PublicDepotView` was introduced to close on `browse` next door. Same fix, same shape.
 */
export class NearbyDepotView extends PublicDepotView {
  @ApiProperty() distanceKm!: number;
  @ApiProperty() withinService!: boolean;

  static fromNearby(
    d: DepotRecord & { distanceKm: number; withinService: boolean },
  ): NearbyDepotView {
    return { ...PublicDepotView.from(d), distanceKm: d.distanceKm, withinService: d.withinService };
  }
}

/** Where to send money for ONE depot. Signed-in callers only. */
/**
 * One depot's own phone number, for the customer help screen.
 *
 * `contactPhone` is off `PublicDepotView` on purpose (see the anti-harvest note on
 * `internal/contacts`): anonymous and in bulk, it is a scrapeable directory of every
 * depot's line. One depot at a time, to a signed-in caller, is the same trade the bank
 * details already make in `DepotPaymentInfoView` — so it gets the same guard, not a
 * looser one. `name` rides along because the help card says "hubungi <nama depot>".
 */
export class DepotContactView {
  @ApiProperty() name!: string;
  @ApiProperty({ nullable: true }) contactPhone!: string | null;

  static from(d: DepotRecord): DepotContactView {
    return { name: d.name, contactPhone: d.contactPhone };
  }
}

/**
 * What a gallon deposit is at this depot, for the checkout summary. The rate is a per-depot
 * tunable, so it cannot be read off the depot record. Carries NO money flow: today the
 * deposit is a ledger entry booked at delivery, not a line in the order total.
 */
export class DepotGallonDepositView {
  @ApiProperty() gallonDepositIdr!: number;
}

export class DepotPaymentInfoView {
  /** Public anyway, and the payment panel reads "transfer masuk ke <nama depot>" — carrying
   *  it here saves the page a second fetch just to render the sentence. */
  @ApiProperty() name!: string;
  @ApiProperty({ nullable: true }) paymentBankName!: string | null;
  @ApiProperty({ nullable: true }) paymentBankAccountNumber!: string | null;
  @ApiProperty({ nullable: true }) paymentBankAccountHolder!: string | null;
  @ApiProperty({ nullable: true }) paymentQrisImageUrl!: string | null;

  static from(d: DepotRecord): DepotPaymentInfoView {
    return {
      name: d.name,
      paymentBankName: d.paymentBankName,
      paymentBankAccountNumber: d.paymentBankAccountNumber,
      paymentBankAccountHolder: d.paymentBankAccountHolder,
      paymentQrisImageUrl: d.paymentQrisImageUrl,
    };
  }
}

/**
 * One spreadsheet row. Everything but `code` is optional because an UPSERT row may fill in
 * only what it changes; for a CREATE row the service enforces the fields `CreateDepotDto`
 * requires and names the missing ones, so the person sees one message per row rather than
 * a validation wall.
 */
export class ImportDepotRowDto extends PartialType(OmitType(CreateDepotDto, ['code'] as const)) {
  @ApiProperty({ example: 'JKT-01' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(30)
  code!: string;

  @ApiPropertyOptional({
    description:
      'Per-depot settings by key (gallonDepositIdr, gallonMaxHoldDays, gallonReminderEveryDays, ' +
      'approvalAutoPassIdr). A blank value is skipped.',
  })
  @IsOptional()
  @IsObject()
  settings?: Record<string, string | number | null>;
}

/** GET /depots/import/export: import-shaped rows (Area-D14) and how many depots exist in all. */
export class DepotExportResponseDto {
  @ApiProperty({ type: 'array', items: { type: 'object', additionalProperties: true } })
  rows!: Record<string, unknown>[];
  @ApiProperty({ type: Number })
  total!: number;
}

export class ImportDepotsDto {
  @ApiProperty({
    enum: ['create', 'upsert'],
    description:
      '`create` skips codes that already exist. `upsert` also updates them from the filled ' +
      'cells (blank cells never clear a value) and needs the depot-admin capability too.',
  })
  @IsIn(['create', 'upsert'])
  mode!: 'create' | 'upsert';

  @ApiProperty({ type: [ImportDepotRowDto], description: 'Max 500 depots per file.' })
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ImportDepotRowDto)
  rows!: ImportDepotRowDto[];
}
