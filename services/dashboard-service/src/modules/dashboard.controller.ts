import { Controller, Get, Headers, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import { can } from '@hydromart/access';
import { AuthenticatedUser, Can, CurrentUser, OwnerCan, depotScopeIds } from '@hydromart/platform';

import {
  DashboardService,
  ExecutiveDashboard,
  FranchiseDashboard,
  NetworkDashboard,
  NetworkPnl,
  MonthlyOperationalPnl,
} from '../application/services/dashboard.service';
import { LegalEntityPnl, LegalEntityPnlService } from '../application/services/legal-entity-pnl.service';
import { ExecutiveQueryDto, MonthlyPnlQueryDto, NetworkPnlQueryDto } from './dto/dashboard.dto';
import { ExecutiveDashboardResponseDto, FranchiseDashboardResponseDto, MonthlyOperationalPnlResponseDto, NetworkDashboardResponseDto, NetworkPnlResponseDto } from './dto/responses.generated.dto';

@ApiTags('Dashboard')
@ApiBearerAuth()
@Can('dashboard')
@Controller({ path: 'dashboard', version: '1' })
export class DashboardController {
  constructor(
    private readonly dashboard: DashboardService,
    private readonly legalEntities: LegalEntityPnlService,
  ) {}

  /*
   * `dashboard` admits MANAGER, SUPERVISOR and ASSISTANT_SUPERVISOR — three depot-scoped
   * roles — and this endpoint carries no depotId, so DepotScopeGuard had nothing to compare
   * and served all three the whole network's revenue. The mobile manager home printed that
   * number under the name of a single depot.
   *
   * `depotScopeIds` gives the same answer the rest of the platform gives: the caller's own
   * depots, `undefined` for head office (the network, unchanged), a refusal for a scoped
   * account with no depots. An explicit `depotId` narrows within that set — a manager over
   * several depots asking about the one their screen names — and is refused outside it.
   */
  @ApiOkResponse({ type: ExecutiveDashboardResponseDto })
  @Can('dashboardFinance')
  @Get('executive')
  @ApiOperation({ summary: 'Executive operational dashboard (sales + top lists + delivery SLA)' })
  executive(
    @Query() query: ExecutiveQueryDto,
    @Headers('authorization') token: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ExecutiveDashboard> {
    return this.dashboard.executive(
      { from: query.from, to: query.to },
      token,
      depotScopeIds(user, query.depotId),
      // F1: names of customers only for roles that may open the CRM directory.
      can('depotCrm', user.role),
    );
  }

  // The owner of the depot reads its profit too (owner, 2026-12-29): DepotScopeGuard holds `depotId`
  // to the depots they own, and `network-pnl` below answers for those alone.
  @ApiOkResponse({ type: MonthlyOperationalPnlResponseDto })
  @Can('dashboard')
  @OwnerCan('franchise')
  @Get('monthly-pnl')
  @ApiOperation({
    summary: 'Depot operational monthly P&L with explicit revenue/cost source availability',
  })
  monthlyPnl(
    @Query() query: MonthlyPnlQueryDto,
    @Headers('authorization') token: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<MonthlyOperationalPnl> {
    // Owner decision 2026-11-19: payroll and net profit are payrollRead's. In a depot of three
    // or four people the payroll total is each person's pay, and net profit gives it away.
    // With the depot, so a per-depot GRANT or DENY of payrollRead decides, as @Can does.
    return this.dashboard.monthlyPnl(
      query.depotId,
      query.month,
      token,
      can('payrollRead', user.role, [query.depotId]),
    );
  }

  /**
   * CA-2-59: the network profit-and-loss, per depot and in total.
   *
   * `network` below reports revenue and no cost term, so the only question it can answer
   * is which depot sold the most — not which one earned anything. Same class-level
   * capability: whoever may read the network roll-up may read what it cost to make.
   */
  @ApiOkResponse({ type: NetworkPnlResponseDto })
  @Can('dashboard')
  @OwnerCan('franchise')
  @Get('network-pnl')
  @ApiOperation({
    summary: "Network profit-and-loss for a month, per depot, from recorded costs only",
  })
  networkPnl(
    @Query() query: NetworkPnlQueryDto,
    @Headers('authorization') token: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<NetworkPnl> {
    const scope = depotScopeIds(user);
    return this.dashboard.networkPnl(query.month, token, scope, can('payrollRead', user.role, scope));
  }

  /**
   * HD-16 PR-B (D22, D25): the network P&L grouped by legal entity. Same capability as the network P&L;
   * a depot that changed entity inside the month is listed under `excluded`, in no entity.
   */
  @ApiOkResponse({ description: 'LegalEntityPnl: entities[] with totals, excluded[] (moved mid-month), sources' })
  @Get('legal-entity-pnl')
  @ApiOperation({ summary: 'Monthly P&L per legal entity (depots held the whole month; movers left out and named)' })
  legalEntityPnl(
    @Query() query: NetworkPnlQueryDto,
    @Headers('authorization') token: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<LegalEntityPnl> {
    const scope = depotScopeIds(user);
    return this.legalEntities.legalEntityPnl(query.month, token, scope, can('payrollRead', user.role, scope));
  }

  @ApiOkResponse({ type: NetworkDashboardResponseDto })
  @Can('dashboardFinance')
  @Get('network')
  @ApiOperation({ summary: 'Network per-depot roll-up (revenue, orders, SLA, low stock per depot)' })
  network(
    @Query() query: ExecutiveQueryDto,
    @Headers('authorization') token: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<NetworkDashboard> {
    // DSH-1: same hole `executive` had — `dashboard` admits three depot-scoped roles and
    // neither roll-up names a depot. Every source below is read with the internal key
    // (DSH-2), so no downstream service can narrow it: this line is the only place the
    // caller's scope is applied.
    return this.dashboard.network({ from: query.from, to: query.to }, token, depotScopeIds(user));
  }

  // Method-level @Roles overrides the class-level roles (RolesGuard getAllAndOverride).
  @ApiOkResponse({ type: FranchiseDashboardResponseDto })
  @Can('franchise')
  @Get('franchise')
  @ApiOperation({ summary: "Franchise-owner dashboard scoped to the caller's depots" })
  franchise(
    @Query() query: ExecutiveQueryDto,
    @Headers('authorization') token: string,
  ): Promise<FranchiseDashboard> {
    return this.dashboard.franchise({ from: query.from, to: query.to }, token);
  }
}
