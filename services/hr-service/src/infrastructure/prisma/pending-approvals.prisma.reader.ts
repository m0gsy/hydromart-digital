import { Injectable } from '@nestjs/common';

import { depotWhere, type PendingItem } from '@hydromart/platform';

import {
  LeavePendingFilter,
  PendingApprovalsReader,
  PendingSummary,
} from '../../application/ports/pending-approvals.reader';
import { PrismaService } from './prisma.service';

// HD-AK3a: the title is built from the leave type and the day count only, never from the reason.
const LEAVE_LABEL: Record<string, string> = {
  ANNUAL: 'tahunan',
  SICK: 'sakit',
  PERMISSION: 'izin',
  EMERGENCY: 'darurat',
};

@Injectable()
export class PendingApprovalsPrismaReader implements PendingApprovalsReader {
  constructor(private readonly prisma: PrismaService) {}

  async leave(filter: LeavePendingFilter): Promise<PendingSummary> {
    const where = {
      status: filter.status,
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
          title: `Cuti ${LEAVE_LABEL[r.type]}, ${r.workingDays} hari kerja`,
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
