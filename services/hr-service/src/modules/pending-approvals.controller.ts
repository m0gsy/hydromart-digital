import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';

import { can } from '@hydromart/access';
import { InternalAuthGuard, Public } from '@hydromart/platform';

import {
  LeavePendingFilter,
  PENDING_APPROVALS_READER,
  PendingApprovalsReader,
  PendingSummary,
} from '../application/ports/pending-approvals.reader';
import { SUPERVISION_PORT, SupervisionPort } from '../application/ports/supervision.port';
import { decidingAssistant } from '../application/services/assistant-decides';
import { EmployeeService } from '../application/services/employee.service';
import { LoanRequestService } from '../application/services/loan-request.service';
import { PendingSummaryQueryDto } from './dto/pending-approvals.dto';

/**
 * HD-11: dashboard-service asks, for one person, how many leave applications and kasbon
 * requests wait for their decision. Internal key only; the gateway strips that key, so none of
 * this is reachable from outside. The depots are the person's own, as the caller resolved them.
 */
@ApiTags('Pending approvals (internal)')
@Controller({ path: 'pending-approvals/internal', version: '1' })
export class PendingApprovalsController {
  constructor(
    @Inject(PENDING_APPROVALS_READER) private readonly reader: PendingApprovalsReader,
    private readonly employees: EmployeeService,
    private readonly loanRequests: LoanRequestService,
    @Inject(SUPERVISION_PORT) private readonly supervision: SupervisionPort,
  ) {}

  /**
   * The depots whose waiting leave somebody else alone decides (owner decision 2027-01-01), so
   * counting it here would send this person to a request that answers 403. The exception is that
   * somebody's own leave, which they cannot decide. Fails like `kasbon`: an unreachable depot-service
   * is an error, not "nobody decides".
   */
  private async decidedByAnother(
    actorId: string,
    depotIds?: readonly string[],
  ): Promise<Pick<LeavePendingFilter, 'notDepotIds' | 'unlessApplicants'>> {
    const waiting = await this.reader.leaveDepots(depotIds);
    const deciders = await Promise.all(waiting.map((d) => decidingAssistant(this.supervision, d)));
    const others = deciders.flatMap((who, i) => (who && who !== actorId ? [{ who, depotId: waiting[i]! }] : []));
    return {
      notDepotIds: others.map((o) => o.depotId),
      unlessApplicants: [...new Set(others.map((o) => o.who))],
    };
  }

  @ApiOkResponse({ description: '{ count, oldestAt }: leave applications at each stage this person decides' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('leave')
  @ApiOperation({ summary: "Leave applications waiting for this person's decision (internal)" })
  async leave(@Query() query: PendingSummaryQueryDto): Promise<PendingSummary> {
    // Both stages, as far as the person may decide them: stage 1 is the manager-decision route
    // (leaveApprove), stage 2 the hr-decision route (hrAdmin). HR holds both, so both count for
    // HR; a depot-level GRANT or DENY is read per depot, as RolesGuard reads it.
    const [me, except] = await Promise.all([
      this.employees.findByAuthSubjectId(query.actorId),
      this.decidedByAnother(query.actorId, query.depotIds),
    ]);
    const stages = [
      { status: 'PENDING_MANAGER', capability: 'leaveApprove', stageOneSigner: null },
      { status: 'PENDING_HR', capability: 'hrAdmin', stageOneSigner: query.actorId },
    ] as const;
    const parts = await Promise.all(
      stages.map(async (stage) => {
        const depotIds = query.depotIds
          ? query.depotIds.filter((d) => can(stage.capability, query.role, [d]))
          : undefined;
        // No depot given: only a person holding the capability network-wide decides this stage.
        if (depotIds ? depotIds.length === 0 : !can(stage.capability, query.role)) return null;
        return this.reader.leave({
          status: stage.status,
          depotIds,
          ...except,
          notEmployeeId: me?.id ?? null,
          notManagerDecidedBy: stage.stageOneSigner,
          items: query.items,
        });
      }),
    );
    const sum = parts.reduce<PendingSummary>(
      (acc, part) => ({
        count: acc.count + (part?.count ?? 0),
        oldestAt: part?.oldestAt && (!acc.oldestAt || part.oldestAt < acc.oldestAt) ? part.oldestAt : acc.oldestAt,
      }),
      { count: 0, oldestAt: null },
    );
    if (!query.items) return sum;
    // Each stage answered its own N oldest; the N oldest of both stages are among them.
    const items = parts
      .flatMap((p) => p?.items ?? [])
      .sort((a, b) => (a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt.localeCompare(b.createdAt)))
      .slice(0, query.items);
    return { ...sum, items };
  }

  @ApiOkResponse({ description: '{ count, oldestAt }: punches held PENDING that this person may decide (HR morning summary)' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('held-punches')
  @ApiOperation({ summary: "Punches held for HR that wait for this person's decision (internal)" })
  async heldPunches(@Query() query: PendingSummaryQueryDto): Promise<PendingSummary> {
    // Whoever holds `hrAdmin` decides a held punch (the attendance decide route), at the depots they hold
    // it for; a depot-level GRANT or DENY is read per depot, as RolesGuard reads it.
    const depotIds = query.depotIds ? query.depotIds.filter((d) => can('hrAdmin', query.role, [d])) : undefined;
    if (depotIds ? depotIds.length === 0 : !can('hrAdmin', query.role)) return { count: 0, oldestAt: null };
    const me = await this.employees.findByAuthSubjectId(query.actorId);
    return this.reader.heldPunches({ depotIds, notEmployeeId: me?.id ?? null });
  }

  @ApiOkResponse({ description: '{ count, oldestAt }: PENDING kasbon this person may decide (K1/K2)' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('kasbon')
  @ApiOperation({ summary: "Kasbon requests waiting for this person's decision (internal)" })
  kasbon(@Query() query: PendingSummaryQueryDto): Promise<PendingSummary> {
    return this.loanRequests.decidableSummary(query.actorId, query.depotIds, query.items);
  }
}
