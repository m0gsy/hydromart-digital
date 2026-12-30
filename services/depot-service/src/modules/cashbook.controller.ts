import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';

import {
  AuthenticatedUser,
  Can,
  CurrentUser,
  InternalAuthGuard,
  Public,
  assertDepotAccess,
} from '@hydromart/platform';

import { CashDayService } from '../application/services/cash-day.service';
import { CashbookService, CashbookView } from '../application/services/cashbook.service';
import { DepotCosts, DepotCostsService } from '../application/services/depot-costs.service';
import { CashDay } from '../domain/cash-day';
import { CashbookEntry } from '../domain/cashbook';
import {
  CashDayQueryDto,
  CreateCashbookDto,
  DepotCostsQueryDto,
  ListCashbookQueryDto,
  ReverseCashbookDto,
} from './dto/cashbook.dto';
import {
  CashbookEntryResponseDto,
  CashbookResponseDto,
  DepotCostsResponseDto,
} from './dto/responses.generated.dto';

/** Depot cashbook / daily cash-flow ledger (design 14c). */
@ApiTags('Cashbook')
@ApiBearerAuth()
@Can('depotFinance')
@Controller({ path: 'cashbook', version: '1' })
export class CashbookController {
  constructor(
    private readonly cashbook: CashbookService,
    private readonly costs: DepotCostsService,
    private readonly cashDay: CashDayService,
  ) {}

  /**
   * The cost side of one depot's month, for order-service's monthly review (S2). Internal
   * key rather than `depotFinance`: the caller is a service composing a P&L and holds no
   * token for this depot's staff. `@Public()` short-circuits RolesGuard so the class-level
   * @Can cannot 403 a request that is deliberately identity-less. Declared FIRST so the
   * static `internal` segment wins.
   */
  @ApiOkResponse({ type: DepotCostsResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/depot-costs')
  @ApiOperation({ summary: "One depot's goods + operating cost over a window (internal)" })
  depotCosts(@Query() query: DepotCostsQueryDto): Promise<DepotCosts> {
    return this.costs.costsInRange(query.depotId, new Date(query.from), new Date(query.to));
  }

  @ApiOkResponse({ type: CashbookResponseDto })
  @Get()
  @ApiOperation({
    summary: "List a depot's cashbook entries (newest first) with in/out/net summary",
  })
  list(@Query() query: ListCashbookQueryDto): Promise<CashbookView> {
    return this.cashbook.list(query.depotId, {
      from: query.from ? new Date(query.from) : undefined,
      to: query.to ? new Date(query.to) : undefined,
    });
  }

  /**
   * The day's money as the owner reads it (2026-12-30): cash sales, non-cash sales, what was
   * approved out of the till, the net, and the cash to hand in. Read from the services that own
   * each figure; a figure that could not be read is null, never 0.
   *
   * `depotId` is in the query, so the depot scope guard holds a depot-bound reader to their own.
   */
  @ApiOkResponse({
    description:
      'CashDay: { depotId, date, cashIn, nonCash, out, netIdr, cashToDepositIdr }; a null figure could not be read',
  })
  @Get('day')
  @ApiOperation({ summary: "One depot's cash day: sales by method, approved claims and kasbon, cash to hand in" })
  day(@Query() query: CashDayQueryDto): Promise<CashDay> {
    return this.cashDay.day(query.depotId, query.date, query.fees === '1');
  }

  @ApiOkResponse({ type: CashbookEntryResponseDto })
  @Post()
  @ApiOperation({ summary: 'Record a cashbook entry' })
  record(
    @Body() dto: CreateCashbookDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CashbookEntry> {
    return this.cashbook.record(
      {
        depotId: dto.depotId,
        direction: dto.direction,
        category: dto.category,
        label: dto.label,
        amountIdr: dto.amountIdr,
        occurredAt: dto.occurredAt ? new Date(dto.occurredAt) : undefined,
      },
      user.sub,
    );
  }

  /**
   * CA-2-22: the correction path the book did not have.
   *
   * POST rather than PATCH or DELETE, and deliberately: this CREATES an entry — the
   * opposite leg — rather than changing one. A ledger you can edit is a ledger nobody can
   * audit, so the original stays exactly as posted and the pair explains itself.
   */
  @ApiOkResponse({ type: CashbookEntryResponseDto })
  @Post(':id/reverse')
  @ApiOperation({ summary: 'Correct an entry by posting its opposite (CA-2-22)' })
  async reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseCashbookDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CashbookEntry> {
    /*
     * AUTHZ-B2: a by-id route reachable by a depot-scoped role must assert the ROW's depot.
     *
     * `depotFinance` reaches several depot-scoped roles and `:id` is invisible to
     * DepotScopeGuard, so without this a finance user at depot A could correct depot B's
     * cashbook — write access to another depot's money, through the one route added to fix
     * a money bug. `scripts/check-depot-scope.mjs` caught it before it merged; the same
     * shape as `dispute.controller.ts`.
     */
    assertDepotAccess(user, (await this.cashbook.get(id)).depotId);
    return this.cashbook.reverse(id, dto.reason, user.sub);
  }
}
