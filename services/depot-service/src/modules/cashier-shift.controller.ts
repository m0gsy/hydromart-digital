import { Body, Controller, ForbiddenException, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';

import {
  Can,
  CurrentUser,
  AuthenticatedUser,
  InternalAuthGuard,
  Public,
  maskedPhoneLabel,
} from '@hydromart/platform';
import { can } from '@hydromart/access';

import { CashierShiftService } from '../application/services/cashier-shift.service';
import { CashierShift } from '../domain/cashier-shift';
import { CloseShiftDto, OpenShiftDto, SettleLiabilityDto, ShiftQueryDto, ShiftVarianceQueryDto } from './dto/cashier-shift.dto';
import { CashierShiftResponseDto, ListResponseDto } from './dto/responses.generated.dto';

/**
 * Cashier shifts (counter chain of custody). Everything here is depot-money handling, so
 * it rides the same capability as the counter sale itself.
 */
@ApiTags('Cashier shift')
@ApiBearerAuth()
@Can('cashierShift')
@Controller({ path: 'cashier-shifts', version: '1' })
export class CashierShiftController {
  constructor(private readonly shifts: CashierShiftService) {}

  /** HD-6 H2: counted-minus-expected of the shifts closed in a window, short and over apart (internal key). */
  @ApiOkResponse({ description: '`{ shifts, shortfallIdr, surplusIdr }`' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/variance')
  @ApiOperation({ summary: 'Closed-shift cash variance in [from, to) (internal service auth)' })
  variance(@Query() query: ShiftVarianceQueryDto) {
    return this.shifts.varianceInWindow(query.depotId, new Date(query.from), new Date(query.to));
  }

  @ApiOkResponse({ type: CashierShiftResponseDto })
  @Post()
  @ApiOperation({ summary: 'Open a shift with the drawer float' })
  open(@Body() dto: OpenShiftDto, @CurrentUser() user: AuthenticatedUser): Promise<CashierShift> {
    // The token carries no display name, so the service asks auth-service for the account's.
    // This is what the shift says only when that lookup fails, and it is never the whole
    // number: the cashier line prints on the customer's receipt (owner decision 2026-12-20).
    return this.shifts.open(dto, {
      id: user.sub,
      name: (user.phone && maskedPhoneLabel(user.phone)) || 'Kasir',
    });
  }

  @ApiOkResponse({ type: CashierShiftResponseDto })
  @Get('current')
  @ApiOperation({ summary: "The caller's own open shift at a depot, or null" })
  current(
    @Query() query: ShiftQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CashierShift | null> {
    return this.shifts.current(query.depotId, user.sub);
  }

  @ApiOkResponse({ type: ListResponseDto })
  @Get()
  @ApiOperation({ summary: 'Open shifts at a depot plus the latest closed ones' })
  list(@Query() query: ShiftQueryDto): Promise<{ open: CashierShift[]; closed: CashierShift[] }> {
    return this.shifts.list(query.depotId);
  }

  @ApiOkResponse({ type: ListResponseDto })
  @Get('liabilities')
  @ApiOperation({ summary: 'Closed shifts at a depot whose rejected shortfall is still owed (managers)' })
  liabilities(
    @Query() query: ShiftQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CashierShift[]> {
    if (!can('depotFinance', user.role)) throw new ForbiddenException();
    return this.shifts.outstandingLiabilities(query.depotId, user);
  }

  @ApiOkResponse({ type: CashierShiftResponseDto })
  @Post(':id/liability/settle')
  @ApiOperation({ summary: "Settle or waive a cashier's recorded shortfall, with a reason (managers)" })
  settleLiability(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SettleLiabilityDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CashierShift> {
    if (!can('depotFinance', user.role)) throw new ForbiddenException();
    return this.shifts.settleLiability(id, dto.note, { id: user.sub }, user);
  }

  @ApiOkResponse({ type: CashierShiftResponseDto })
  @Post(':id/close')
  @ApiOperation({ summary: 'Count the drawer and close the shift (expected cash is server-side)' })
  close(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CloseShiftDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CashierShift> {
    return this.shifts.close(
      id,
      dto,
      {
        id: user.sub,
        // A cashier who walked out without closing still leaves a drawer to reconcile, so
        // whoever runs the depot may close it for them. Nobody else may.
        canCloseAnyShift: can('depotFinance', user.role),
      },
      // ...and only at a depot that is theirs (AUTHZ-A4).
      user,
    );
  }
}
