import { Injectable } from '@nestjs/common';

import { depotWhere, type PendingItem } from '@hydromart/platform';

import {
  HeldPunchFilter,
  LeavePendingFilter,
  PendingApprovalsReader,
  PendingSummary,
} from '../../application/ports/pending-approvals.reader';
import { PrismaService } from './prisma.service';
import { LEAVE_TYPE_WORD } from '../../domain/leave';

// HD-AK3a: the title is built from the leave type and the day count only, never from the reason.
// (words from LEAVE_TYPE_WORD, the same the leave notices use)

@Injectable()
export class PendingApprovalsPrismaReader implements PendingApprovalsReader {
  constructor(private readonly prisma: PrismaService) {}

  async heldPunches(filter: HeldPunchFilter): Promise<PendingSummary> {
    const agg = await this.prisma.attendance.aggregate({
      where: {
        status: 'PENDING',
        ...(filter.depotIds ? { depotId: depotWhere(filter.depotIds) } : {}),
        ...(filter.notEmployeeId ? { employeeId: { not: filter.notEmployeeId } } : {}),
      },
      _count: { _all: true },
      // The last write is when a row went (or last stood) PENDING: the same clock the 48-hour alarm uses.
      _min: { updatedAt: true },
    });
    return { count: agg._count._all, oldestAt: agg._min.updatedAt };
  }

  async leaveDepots(depotIds: readonly string[] | undefined): Promise<string[]> {
    const rows = await this.prisma.leaveRequest.findMany({
      where: {
        status: { in: ['PENDING_MANAGER', 'PENDING_HR'] },
        ...(depotIds ? { depotId: depotWhere(depotIds) } : {}),
      },
      distinct: ['depotId'],
      select: { depotId: true },
    });
    return rows.flatMap((r) => (r.depotId ? [r.depotId] : []));
  }

  async leave(filter: LeavePendingFilter): Promise<PendingSummary> {
    const where = {
      status: filter.status,
      // Spelled with the null: NOT IN alone drops the applications of no depot.
      ...(filter.notDepotIds?.length
        ? {
            AND: [
              {
                OR: [
                  { depotId: null },
                  { depotId: { notIn: [...filter.notDepotIds] } },
                  { employee: { authSubjectId: { in: [...(filter.unlessApplicants ?? [])] } } },
                ],
              },
            ],
          }
        : {}),
      ...(filter.depotIds ? { depotId: depotWhere(filter.depotIds) } : {}),
      ...(filter.notEmployeeId ? { employeeId: { not: filter.notEmployeeId } } : {}),
      // `not` alone would drop rows with no stage-1 decider (SQL NULL <> x is NULL).
      ...(filter.notManagerDecidedBy
        ? {
            OR: [
              { managerDecidedBy: null },
              { managerDecidedBy: { not: filter.notManagerDecidedBy } },
            ],
          }
        : {}),
    };
    const agg = await this.prisma.leaveRequest.aggregate({
      where,
      _count: { _all: true },
      _min: { createdAt: true },
    });
    const summary = { count: agg._count._all, oldestAt: agg._min.createdAt };
    if (!filter.items) return summary;
    const rows = await this.prisma.leaveRequest.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: filter.items,
      select: { id: true, depotId: true, type: true, workingDays: true, createdAt: true },
    });
    return {
      ...summary,
      items: rows.map(
        (r): PendingItem => ({
          id: r.id,
          title: `Cuti ${LEAVE_TYPE_WORD[r.type]}, ${r.workingDays} hari kerja`,
          amountRp: null,
          requesterRole: null, // the application records the employee, not their role
          createdAt: r.createdAt.toISOString(),
          depotId: r.depotId,
          href: '/hr/leave',
        }),
      ),
    };
  }
}
