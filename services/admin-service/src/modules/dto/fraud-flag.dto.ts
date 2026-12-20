import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayNotEmpty,
  IsArray,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { FraudEntityType, FraudLevel, FraudStatus } from '../../domain/fraud';
import { FraudFlagRecord } from '../../application/ports/fraud-flag.repository';

/* ---------- Requests ---------- */

/**
 * The reason a decider gives, recorded in the audit trail next to the decision.
 *
 * Optional on the wire (an approval rarely needs one) and bounded here. It is written to
 * the audit trail by AuditMutationsInterceptor and also persisted as `decisionReason` on
 * the decided row so the list can show it.
 */
export class DecisionReasonDto {
  @ApiPropertyOptional({ maxLength: 300, description: 'Why — shown in the audit trail.' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class FraudFlagQueryDto {
  @ApiPropertyOptional({ enum: FraudLevel })
  @IsOptional()
  @IsEnum(FraudLevel)
  level?: FraudLevel;

  @ApiPropertyOptional({ enum: FraudStatus })
  @IsOptional()
  @IsEnum(FraudStatus)
  status?: FraudStatus;
}

/** Flag posted by a scoring job (internal auth). Values are stored verbatim. */
export class IngestFraudFlagDto {
  @ApiProperty({ enum: FraudEntityType })
  @IsEnum(FraudEntityType)
  entityType!: FraudEntityType;

  @ApiProperty({ example: 'ORD-0261' })
  @IsString()
  @MaxLength(200)
  entityRef!: string;

  @ApiProperty({ minimum: 0, maximum: 100, example: 88 })
  @IsInt()
  @Min(0)
  @Max(100)
  score!: number;

  @ApiProperty({ enum: FraudLevel })
  @IsEnum(FraudLevel)
  level!: FraudLevel;

  @ApiProperty({ type: [String], example: ['Value well above average', 'New address'] })
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  signals!: string[];

  @ApiPropertyOptional({ enum: FraudStatus, default: FraudStatus.OPEN })
  @IsOptional()
  @IsEnum(FraudStatus)
  status?: FraudStatus;
}

/* ---------- Responses ---------- */

export class FraudFlagDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;
  @ApiProperty({ enum: FraudEntityType })
  entityType!: FraudEntityType;
  @ApiProperty()
  entityRef!: string;
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'What the reviewer reads in place of entityRef: the account name (masked phone when it has none) ' +
      'or a readable order reference. Null when only an id exists, or on a route that does not look it up.',
  })
  entityLabel!: string | null;
  @ApiProperty({ minimum: 0, maximum: 100 })
  score!: number;
  @ApiProperty({ enum: FraudLevel })
  level!: FraudLevel;
  @ApiProperty({ type: [String] })
  signals!: string[];
  @ApiProperty({ enum: FraudStatus })
  status!: FraudStatus;
  @ApiProperty({ type: String, nullable: true, description: 'Reason given with the last decision.' })
  decisionReason!: string | null;
  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  static from(record: FraudFlagRecord & { entityLabel?: string | null }): FraudFlagDto {
    return {
      id: record.id,
      entityType: record.entityType,
      entityRef: record.entityRef,
      entityLabel: record.entityLabel ?? null,
      score: record.score,
      level: record.level,
      signals: record.signals,
      status: record.status,
      decisionReason: record.decisionReason,
      createdAt: record.createdAt.toISOString(),
    };
  }
}

/** Mirrors `FraudScanResult` exactly — what one scheduled scan did. */
export class FraudScanResultDto {
  @ApiProperty({ type: Number })
  scanned!: number;
  @ApiProperty({ type: Number })
  flagged!: number;
  @ApiProperty({ type: Number })
  skipped!: number;
  @ApiProperty({
    type: Boolean,
    description: 'True = signals unreadable; `scanned` means nothing.',
  })
  unavailable!: boolean;
}
