import { Injectable } from '@nestjs/common';

import type { PendingItem } from '@hydromart/platform';

import {
  PendingApprovalsReader,
  PendingSummary,
} from '../../application/ports/pending-approvals.reader';
import { PrismaService } from './prisma.service';

// HD-AK3a: the title is built from the category only, never from the claim's description.
const CATEGORY_LABEL: Record<string, string> = {
  FUEL: 'bahan bakar',
  PARKING_TOLL: 'parkir dan tol',
  VEHICLE_REPAIR: 'perbaikan kendaraan',
  OTHER: 'lainnya',
};

@Injectable()
export class PendingApprovalsPrismaReader implements PendingApprovalsReader {
  constructor(private readonly prisma: PrismaService) {}

  async expenses(depotIds: readonly string[] | undefined, items?: number): Promise<PendingSummary> {
    const where = {
      status: 'PENDING' as const,
      ...(depotIds ? { depotId: { in: [...depotIds] } } : {}),
    };
    const agg = await this.prisma.expenseClaim.aggregate({
      where,
      _count: { _all: true },
      _min: { createdAt: true },
    });
    const summary = { count: agg._count._all, oldestAt: agg._min.createdAt };
    if (!items) return summary;
    const rows = await this.prisma.expenseClaim.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: items,
      select: { id: true, depotId: true, category: true, amount: true, createdAt: true },
    });
    return {
      ...summary,
      items: rows.map(
        (r): PendingItem => ({
          id: r.id,
          title: `Klaim biaya ${CATEGORY_LABEL[r.category]}`,
          amountRp: Math.round(Number(r.amount)),
          requesterRole: 'KURIR', // only a courier raises an expense claim
          createdAt: r.createdAt.toISOString(),
          depotId: r.depotId,
          href: '/dashboard/expense-claims',
        }),
      ),
    };
  }
}
