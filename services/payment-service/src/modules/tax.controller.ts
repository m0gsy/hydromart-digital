import { Body, Controller, Get, ParseUUIDPipe, Put, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';

import {
  AuthenticatedUser,
  Can,
  CurrentUser,
  InternalAuthGuard,
  OwnerCan,
  Public,
  TaxRounding,
  assertRowDepot,
} from '@hydromart/platform';

import { TaxSettingsService } from '../application/services/tax-settings.service';
import { TaxSettingsDto, UpdateTaxSettingsDto } from './dto/tax-settings.dto';

// Tax & invoice settings (feature 19f). Finance owns billing configuration. Owner, 2026-12-29: a
// franchise owner sets the tax of their own depot, never the network's row (`assertRowDepot`). Asked about a
// depot without a row of its own, both get the network's: it is what that depot's invoices print.

/** `?depotId=`: which depot. Absent means the network. */
const DepotQuery = () => Query('depotId', new ParseUUIDPipe({ optional: true }));

/** What order-service needs to record the PPN inside an order's total — nothing else. */
export class TaxRateDto {
  @ApiProperty() ppnPercent!: number;
  @ApiProperty({ enum: TaxRounding }) taxRounding!: TaxRounding;
}

@ApiTags('Tax settings')
@ApiBearerAuth()
@Controller({ path: 'tax-settings', version: '1' })
export class TaxController {
  constructor(private readonly tax: TaxSettingsService) {}

  // Internal-key only: the rate, not the company identity (NPWP, address) the settings screen
  // carries. Declared before nothing path-shaped, so it cannot be shadowed.
  @ApiOkResponse({ type: TaxRateDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/rate')
  @ApiOperation({ summary: 'PPN rate and rounding method (internal service auth)' })
  async rate(@DepotQuery() depotId?: string): Promise<TaxRateDto> {
    const settings = TaxSettingsDto.from(await this.tax.get(depotId));
    return { ppnPercent: settings.ppnPercent, taxRounding: settings.taxRounding };
  }

  @ApiOkResponse({ type: TaxSettingsDto })
  @Get()
  @Can('taxSettings')
  @OwnerCan('ownerMoney')
  @ApiOperation({ summary: 'Get the tax & invoice settings of the network, or those that apply at a depot' })
  async get(
    @CurrentUser() user: AuthenticatedUser,
    @DepotQuery() depotId?: string,
  ): Promise<TaxSettingsDto> {
    assertRowDepot(user, depotId);
    return TaxSettingsDto.from(await this.tax.get(depotId));
  }

  @ApiOkResponse({ type: TaxSettingsDto })
  @Put()
  @Can('taxSettings')
  @OwnerCan('ownerMoney')
  @ApiOperation({ summary: 'Update the tax & invoice settings of the network, or give a depot its own' })
  async update(
    @Body() dto: UpdateTaxSettingsDto,
    @CurrentUser() user: AuthenticatedUser,
    @DepotQuery() depotId?: string,
  ): Promise<TaxSettingsDto> {
    assertRowDepot(user, depotId);
    // `seenUpdatedAt` is the version the client read, not a column.
    const { seenUpdatedAt, ...input } = dto;
    return TaxSettingsDto.from(await this.tax.update(input, seenUpdatedAt, depotId));
  }
}
