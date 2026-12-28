import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  NotEquals,
} from 'class-validator';
import { INT4_MAX } from '@hydromart/platform';

import { MembershipTier, benefitFor } from '../../domain/membership';
import { PointsTxnType } from '../../domain/points';
import {
  LoyaltyAccountRecord,
  PointsTransactionRecord,
} from '../../application/ports/loyalty.repository';

/* ---------- Requests ---------- */

export class EarnPointsDto {
  @ApiProperty({ format: 'uuid', description: 'Customer whose account earns the points.' })
  @IsUUID()
  customerId!: string;

  @ApiProperty({
    format: 'uuid',
    description: 'Completed order that generated the points (BR-013).',
  })
  @IsUUID()
  orderId!: string;

  @ApiProperty({
    example: 60000,
    description: 'Order product subtotal in IDR (delivery excluded).',
  })
  @Type(() => Number)
  @IsPositive()
  subtotal!: number;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      "The order's depot, so a per-depot earn-rate/expiry override applies. Omitted = GLOBAL only.",
  })
  @IsOptional()
  @IsUUID()
  depotId?: string;
}

export class AdjustPointsDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  customerId!: string;

  @ApiProperty({ example: 100, description: 'Signed point delta; must not be zero.' })
  @Type(() => Number)
  @IsInt()
  @NotEquals(0)
  @Max(INT4_MAX)
  points!: number;

  @ApiProperty({ example: 'Goodwill credit for delayed delivery.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  reason!: string;
}

/** LOY-10: the subject of an erasure, as auth-service's registry sends it. */
export class PdpAnonymiseDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  customerId!: string;

  /**
   * Sent by the registry to every owner. The ledger is keyed on `customerId`, so it is not
   * read — but the global pipe is `forbidNonWhitelisted`, and an undeclared field made the
   * whole request 400 (G-150).
   */
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  phone?: string | null;
}

/** LOY-10: how many ledger rows lost their free-text note. */
export class PdpErasedResponseDto {
  @ApiProperty({ example: 12 })
  erased!: number;
}

/** A PDP export's points section: the balance, the ledger, and what the points were spent on. */
export class PdpLoyaltyExportResponseDto {
  @ApiProperty({ type: Object, nullable: true, description: 'Null when the person never had points.' })
  account!: unknown;

  @ApiProperty({ type: [Object] })
  transactions!: unknown[];

  @ApiProperty({ type: [Object] })
  redemptions!: unknown[];

  @ApiProperty({ description: 'True when the ledger stopped at its cap; the export then says so.' })
  truncated!: boolean;
}

/** Reversing a sale: the order says how much to take back, so no amount is accepted. */
export class ReverseEarnDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  customerId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  orderId!: string;

  @ApiProperty({ example: 'Penjualan konter dibatalkan.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  reason!: string;
}

export class ReverseReferralRewardDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  customerId!: string;

  @ApiProperty({ example: 'referral:00000000-0000-0000-0000-000000000000:referrer' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  idempotencyKey!: string;
}

export class RewardPointsDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  customerId!: string;

  @ApiProperty({
    example: 500,
    description: 'Positive points to grant (system reward, e.g. referral).',
  })
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  @Max(INT4_MAX)
  points!: number;

  @ApiProperty({ example: 'Referral reward: referred a new customer.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  reason!: string;

  @ApiPropertyOptional({
    example: 'birthday:2026',
    description: 'Makes the grant idempotent per customer: a repeat with the same key is a no-op.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  idempotencyKey?: string;
}

export class DepotSummaryQueryDto {
  @ApiProperty({ format: 'uuid', description: 'Depot to aggregate loyalty over.' })
  @IsUUID()
  depotId!: string;
}

/** Optional depot scope: which depot's membership ladder to answer against. */
export class TierScopeQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Depot whose ladder applies; omit for the global one.',
  })
  @IsOptional()
  @IsUUID()
  depotId?: string;
}

/**
 * The two program rules a screen is allowed to state out loud.
 *
 * Both are per-depot tunables. The settings schema that carries them is
 * `@Can('depotAdmin')`, which no customer has — so the rewards card and the help FAQ had
 * no way to read the numbers they were quoting, and quoted literals instead. This is the
 * customer-readable half of that schema: two numbers, no editing, no other settings.
 */
export class LoyaltyRulesDto {
  @ApiProperty({ description: 'Rupiah of order subtotal that earns one point (BR-013).' })
  earnRateRupiah!: number;

  @ApiProperty({ description: 'Months a point stays valid after it is earned (BR-014).' })
  pointExpiryMonths!: number;
}

export class ExpiringLotsQueryDto {
  @ApiProperty({ example: 7, description: 'Lots expiring within this many days from now (1..30).' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(30)
  withinDays!: number;
}

export class ListTransactionsQueryDto {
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

/* ---------- Responses ---------- */

export class LoyaltyAccountDto {
  @ApiProperty({ format: 'uuid' })
  customerId!: string;
  @ApiProperty({
    enum: MembershipTier,
    description: 'Tier at the queried depot; the global tier when no depotId was given.',
  })
  tier!: MembershipTier;
  @ApiProperty({ example: 1200 })
  pointsBalance!: number;
  @ApiProperty({ example: 6400 })
  lifetimePoints!: number;
  @ApiProperty({ example: 0.05, description: 'Membership discount rate for this tier (FR-032).' })
  discountRate!: number;

  /** `tier`/`discountRate` come from the caller's standing so a depot ladder can apply. */
  static from(
    account: LoyaltyAccountRecord,
    tier: MembershipTier = account.tier,
    discountRate: number = benefitFor(account.tier).discountRate,
  ): LoyaltyAccountDto {
    return {
      customerId: account.customerId,
      tier,
      pointsBalance: account.pointsBalance,
      lifetimePoints: account.lifetimePoints,
      discountRate,
    };
  }
}

export class ReverseReferralRewardResponseDto {
  @ApiProperty({ type: LoyaltyAccountDto })
  account!: LoyaltyAccountDto;
  @ApiProperty({ example: 400, description: 'Reward points already spent before reversal.' })
  uncollected!: number;
}

/**
 * The earn response: the account plus what THIS call awarded. order-service needs the
 * number to word its "you earned N points" message; computing it there again would
 * mirror an earn rate that is per-depot and would drift the moment a depot overrides it.
 */
export class EarnResultDto extends LoyaltyAccountDto {
  @ApiProperty({
    example: 60,
    description: 'Points this call awarded; 0 when already earned or the subtotal is too small.',
  })
  pointsEarned!: number;

  @ApiProperty({
    example: 60,
    description:
      'What the order has earned in all: the same as pointsEarned on the call that credited it, and the credited amount on the retry of a call whose answer was lost.',
  })
  pointsOnRecord!: number;

  @ApiProperty({
    enum: MembershipTier,
    nullable: true,
    description: 'The tier this earn lifted the customer into; null when it did not move them up.',
  })
  tierUpgradedTo!: MembershipTier | null;
}

export class PointsTransactionDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;
  @ApiProperty({ enum: PointsTxnType })
  type!: PointsTxnType;
  @ApiProperty({ example: 60 })
  points!: number;
  @ApiProperty({ nullable: true, format: 'uuid' })
  orderId!: string | null;
  @ApiProperty({ nullable: true })
  reason!: string | null;
  @ApiProperty({ nullable: true, type: String, format: 'date-time' })
  expiresAt!: Date | null;
  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  static from(txn: PointsTransactionRecord): PointsTransactionDto {
    return {
      id: txn.id,
      type: txn.type,
      points: txn.points,
      orderId: txn.orderId,
      reason: txn.reason,
      expiresAt: txn.expiresAt,
      createdAt: txn.createdAt,
    };
  }
}
