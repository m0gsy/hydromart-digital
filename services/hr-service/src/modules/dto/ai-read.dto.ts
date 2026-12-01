import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsISO8601, IsUUID, Matches, Validate, ValidatorConstraint, ValidatorConstraintInterface } from 'class-validator';
import { IsNotBefore, IsWithinDays } from '@hydromart/platform';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

const ids = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string'
    ? value
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : value;

/** HD-AK1b: a day no later than tomorrow in WIB (UTC+7, no daylight saving): a head is asked for a real, near day. */
@ValidatorConstraint({ name: 'notAfterTomorrowWib' })
class NotAfterTomorrowWib implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    const limit = new Date(Date.now() + 7 * 3_600_000 + 86_400_000).toISOString().slice(0, 10); // tz-ok: WIB is a fixed +7 offset
    return typeof value === 'string' && value <= limit;
  }
  defaultMessage(): string {
    return 'date tidak boleh lebih dari besok';
  }
}

/** HD-6 H5: 1 to 100 depots, as the dashboard's other internal reads take them. */
class DepotsQueryDto {
  @ApiProperty({ description: 'Comma-separated depot ids (1 to 100).' })
  @Transform(ids)
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  depotIds!: string[];
}

export class AiAttendanceQueryDto extends DepotsQueryDto {
  @ApiProperty({ example: '2026-11-01', description: 'First day, YYYY-MM-DD.' })
  @Matches(DAY)
  @IsISO8601({ strict: true }) // a real calendar day: 2026-02-31 is a 400
  from!: string;

  @ApiProperty({ example: '2026-11-30', description: 'Last day (included), not before from, at most 366 days.' })
  @Matches(DAY)
  @IsISO8601({ strict: true })
  @IsNotBefore('from')
  @IsWithinDays('from')
  to!: string;
}

export class AiDayQueryDto extends DepotsQueryDto {
  @ApiProperty({ example: '2026-12-01', description: 'The day the head must be employed on, YYYY-MM-DD.' })
  @Matches(DAY)
  @IsISO8601({ strict: true })
  @Validate(NotAfterTomorrowWib)
  date!: string;
}

export class AiMonthQueryDto extends DepotsQueryDto {
  @ApiProperty({ example: '2026-11' })
  @Matches(MONTH, { message: 'month harus format YYYY-MM' })
  month!: string;
}

export class AiAttendanceResponseDto {
  @ApiProperty({ type: 'array', items: { type: 'object' } })
  rows!: Record<string, unknown>[];
  @ApiProperty({ type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } }, description: 'Opaque employee ids behind each count, over the whole window and call.' })
  heads!: Record<string, string[]>;
  @ApiProperty()
  rolledUp!: boolean;
}
