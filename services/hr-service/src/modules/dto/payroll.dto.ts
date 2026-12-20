import { ApiProperty, OmitType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { BonusType, DeductionType, PayrollStatus } from '../../../prisma/generated/client';

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;

/** HR-3: an approval is of the slip as the approver saw it, so the version they saw travels with it. */
export class ApprovePayrollDto {
  @ApiProperty({
    description: 'The updatedAt of the payroll the approver was looking at (ISO 8601).',
    example: '2026-12-01T03:00:00.000Z',
  })
  @IsDateString()
  seenUpdatedAt!: string;
}

export class UnapprovePayrollDto {
  @ApiProperty({ description: 'Why the approval is being taken back.' })
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class GeneratePayrollDto {
  @IsUUID() employeeId!: string;

  @Matches(PERIOD, { message: 'periodMonth harus format YYYY-MM' })
  periodMonth!: string;

  /** HR-06: re-read wage, jabatan and PTKP from the employee instead of replaying the draft's. */
  @IsOptional() @IsBoolean() refreshSnapshot?: boolean;
}

/**
 * D10: who did not get a draft, and why. Documented as a real shape rather than left to the
 * D-6 ratchet's `undocumented` pile — this is the half of the response an operator acts on,
 * and a client that cannot see it in the schema will not render it.
 */
export class GenerateBatchFailureDto {
  @ApiProperty() employeeId!: string;
  @ApiProperty() name!: string;
  @ApiProperty() reason!: string;
}

export class GenerateBatchResultDto {
  @ApiProperty({ description: 'How many DRAFT payrolls were written.' })
  generated!: number;

  @ApiProperty({
    type: [GenerateBatchFailureDto],
    description: 'Empty means everybody has a draft. Otherwise: the people to look at.',
  })
  failed!: GenerateBatchFailureDto[];
}

/** D10: one depot, one period. No `employeeId` — the batch is the whole active roster. */
export class GenerateBatchPayrollDto {
  @IsUUID() depotId!: string;

  @Matches(PERIOD, { message: 'periodMonth harus format YYYY-MM' })
  periodMonth!: string;
}

export class ListPayrollDto {
  @IsOptional() @Matches(PERIOD) periodMonth?: string;
  @IsOptional() @IsUUID() employeeId?: string;
  @IsOptional() @IsEnum(PayrollStatus) status?: PayrollStatus;
  /** Narrow to one depot. Rejected when it is outside the caller's own depots (D1). */
  @IsOptional() @IsUUID() depotId?: string;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) pageSize = 30;
}

export class CreateBonusDto {
  @IsUUID() employeeId!: string;
  @IsEnum(BonusType) type!: BonusType;
  // HR-09: the column is Decimal(12,2); above this the database answered 500.
  @IsInt() @IsPositive() @Max(9_999_999_999) amount!: number;
  @Matches(PERIOD) periodMonth!: string;
  @IsOptional() @IsString() @MaxLength(200) note?: string;
}

export class CreateDeductionDto {
  @IsUUID() employeeId!: string;
  @IsEnum(DeductionType) type!: DeductionType;
  @IsInt() @IsPositive() @Max(9_999_999_999) amount!: number;
  @Matches(PERIOD) periodMonth!: string;
  @IsOptional() @IsString() @MaxLength(200) note?: string;
}

/** One import row: the create fields, but keyed by staff code instead of a UUID. */
export class ImportDeductionRowDto extends OmitType(CreateDeductionDto, ['employeeId'] as const) {
  @IsString() @MaxLength(40) employeeCode!: string;
}

export class ImportDeductionsDto {
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ImportDeductionRowDto)
  rows!: ImportDeductionRowDto[];
}

export class AdjustmentQueryDto {
  @IsUUID() employeeId!: string;
  @Matches(PERIOD) periodMonth!: string;
}

export class ShareCorrectionDto {
  @IsUUID() depotId!: string;
  // Bounds: a column is Decimal(12,2) and `days` an Int32 - an absurd number must be a 400
  // here, not a 500 from the database after the sums already agreed.
  @IsInt() @Min(0) @Max(366) days!: number;
  @IsInt() @Min(0) @Max(9_999_999_999) gross!: number;
  @IsInt() @Min(0) @Max(9_999_999_999) bonus!: number;
  @IsInt() @Min(0) @Max(9_999_999_999) deduction!: number;
  @IsInt() @Min(0) @Max(9_999_999_999) shortfall!: number;
}

export class ReallocatePayrollDto {
  @IsString() @MinLength(3) @MaxLength(500) reason!: string;

  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => ShareCorrectionDto)
  shares!: ShareCorrectionDto[];
}

/** One depot's stored part of a payslip, as returned after a reallocation. */
export class PayrollShareResponseDto {
  @ApiProperty() depotId!: string;
  @ApiProperty() days!: number;
  @ApiProperty() gross!: number;
  @ApiProperty() bonus!: number;
  @ApiProperty() deduction!: number;
  @ApiProperty() shortfall!: number;
  @ApiProperty() net!: number;
}
