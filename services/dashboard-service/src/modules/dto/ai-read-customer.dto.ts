import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, IsUUID } from 'class-validator';

import { PeriodQueryDto } from './ai-read.dto';

/** The customer route: a period, and which metric of the customer group. An id outside it is a 404, not a 400. */
export class CustomerQueryDto extends PeriodQueryDto {
  @ApiProperty({ example: 'C-01', description: 'A metric of the customer group (see the contract).' })
  @IsString()
  metric!: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'C-11 only (per ONE depot): the depot to answer for. Any other metric refuses it with 400.' })
  @IsOptional()
  @IsUUID()
  depotId?: string;
}

/** The delivery route: same shape, its own group. */
export class DeliveryQueryDto extends PeriodQueryDto {
  @ApiProperty({ example: 'K-01', description: 'A metric of the delivery group (see the contract).' })
  @IsString()
  metric!: string;
}

/** HD-16: the target route: same shape, its own group (target versus actual for one whole month). */
export class TargetQueryDto extends PeriodQueryDto {
  @ApiProperty({ example: 'T-01', description: 'A metric of the target group (see the contract).' })
  @IsString()
  metric!: string;
}

/** The gallon route: same shape, its own group. */
export class GallonQueryDto extends PeriodQueryDto {
  @ApiProperty({ example: 'G-01', description: 'A metric of the gallon group (see the contract).' })
  @IsString()
  metric!: string;
}
