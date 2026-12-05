import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';

import { InternalAuthGuard, Public } from '@hydromart/platform';

import {
  APP_GALLON_BUYERS_REPOSITORY,
  AppGallonBuyers,
  AppGallonBuyersRepository,
} from '../application/ports/app-gallon-buyers.repository';
import { AppGallonBuyersDto } from './dto/app-gallon-buyers.dto';

/**
 * Galon ke-6: promo-service's milestone sweep asks who has bought enough paid gallons through app
 * orders. Customer ids only (no names, no phones), internal key only: the gateway deletes a
 * client-supplied x-internal-key, so nothing outside the stack can reach it.
 */
@ApiTags('Orders')
@Controller({ path: 'orders/internal', version: '1' })
export class AppGallonBuyersController {
  constructor(@Inject(APP_GALLON_BUYERS_REPOSITORY) private readonly buyers: AppGallonBuyersRepository) {}

  @ApiOkResponse({ description: 'customerIds (at most 10000) and whether the list was cut at that cap.' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('app-gallon-buyers')
  @ApiOperation({ summary: 'Customers with at least N paid gallons over app orders in a window (internal service auth)' })
  find(@Query() q: AppGallonBuyersDto): Promise<AppGallonBuyers> {
    return this.buyers.find({
      since: new Date(q.since),
      until: new Date(q.until),
      depotId: q.depotId ?? null,
      minGallons: q.minGallons,
    });
  }
}
