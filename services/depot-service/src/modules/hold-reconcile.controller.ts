import { Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiSecurity, ApiTags } from '@nestjs/swagger';

import { InternalAuthGuard, Public } from '@hydromart/platform';

import {
  HoldReconcileResult,
  HoldReconcileService,
} from '../application/services/hold-reconcile.service';

/** What one round did. Everything but `capped` and `ok` counts orders. */
export class HoldReconcileResponseDto implements HoldReconcileResult {
  @ApiProperty({ description: 'Orders holding stock past the threshold that were looked at.' })
  orders!: number;
  @ApiProperty({ description: 'Cancelled, voided or nonexistent orders whose holds were released.' })
  released!: number;
  @ApiProperty({ description: 'Orders still in flight, left alone.' })
  kept!: number;
  @ApiProperty({
    description: 'DELIVERED/COMPLETED orders still holding stock: not released, logged as an error.',
  })
  stuck!: number;
  @ApiProperty({ description: 'Orders that could not be judged or whose release failed.' })
  failed!: number;
  @ApiProperty({ description: 'The round was full; the rest wait for the next one.' })
  capped!: boolean;
  @ApiProperty({ description: 'False only when the round failed at something and did nothing.' })
  ok!: boolean;
}

/**
 * INV-2: the scheduler's hourly round (scripts/scheduler/crontab) that gives back stock holds
 * whose order was cancelled, voided or never written. Service-to-service: internal key only.
 */
@ApiTags('Inventory')
@Controller({ path: 'inventory', version: '1' })
export class HoldReconcileController {
  constructor(private readonly holds: HoldReconcileService) {}

  @ApiOkResponse({ type: HoldReconcileResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/reconcile-holds')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Release stock holds whose order was cancelled, voided or never created (scheduler)',
  })
  reconcile(): Promise<HoldReconcileResult> {
    return this.holds.reconcile();
  }
}
