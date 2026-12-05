import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsISO8601, IsOptional, IsUUID, Max, Min } from 'class-validator';

import { IsNotBefore } from '@hydromart/platform';

/** Galon ke-6 sweep query. Both ends are inclusive instants. */
export class AppGallonBuyersDto {
  @ApiProperty({ description: 'Inclusive lower bound (ISO 8601): the voucher validFrom.' })
  @IsISO8601({ strict: true })
  since!: string;

  @ApiProperty({ description: 'Inclusive upper bound (ISO 8601): the voucher validUntil, or now.' })
  @IsISO8601({ strict: true })
  @IsNotBefore('since')
  until!: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Only orders of this depot. Absent = every depot.' })
  @IsOptional()
  @IsUUID()
  depotId?: string;

  @ApiProperty({ minimum: 1, maximum: 1000, description: 'Paid app gallons a customer needs.' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  minGallons!: number;
}
