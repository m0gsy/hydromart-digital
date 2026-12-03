import { Injectable } from '@nestjs/common';

import type { PendingItem } from '@hydromart/platform';

import { SettlementStatus } from '../../domain/settlement';
import {
  PendingApprovalsReader,
  PendingSummary,
} from '../../application/ports/pending-approvals.reader';
import { PrismaService } from './prisma.service';

@Injectable()
export class PendingApprovalsPrismaReader implements PendingApprovalsReader {
  constructor(private readonly prisma: PrismaService) {}

  async settlements(
    depotIds: readonly string[] | undefined,
    chargeApprover: string | null,
    items?: number,
  ): Promise<PendingSummary> {
    const where = {
      // A disputed deposit is parked, not closed: a cashier rules on it again (C10 `canResolve`).
      status: { in: [SettlementStatus.SUBMITTED, SettlementStatus.DISPUTED] },
      ...(depotIds ? { depotId: { in: [...depotIds] } } : {}),
      // No charge raised: any cashier may verify or dispute it. A raised charge waits for a
      // second person, never the one who raised it.
      OR: [
        { chargeRequestedBy: null },
        ...(chargeApprover ? [{ chargeRequestedBy: { not: chargeApprover } }] : []),
      ],
    };
    const agg = await this.prisma.cashSettlement.aggregate({
      where,
      _count: { _all: true },
      _min: { createdAt: true },
    });
    const summary = { count: agg._count._all, oldestAt: agg._min.createdAt };
    if (!items) return summary;
    const rows = await this.prisma.cashSettlement.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: items,
      select: { id: true, depotId: true, status: true, orderIds: true, depositedAmount: true, createdAt: true },
    });
    return {
      ...summary,
      items: rows.map(
        (r): PendingItem => ({
          id: r.id,
          title: `Setoran tunai kurir ${r.status === SettlementStatus.DISPUTED ? 'yang disengketakan' : 'menunggu verifikasi'}, ${r.orderIds.length} pesanan`,
          amountRp: r.depositedAmount,
          requesterRole: 'KURIR', // a settlement is raised by the courier at the end of a shift
          createdAt: r.createdAt.toISOString(),
          depotId: r.depotId,
          href: '/dashboard/settlements',
        }),
      ),
    };
  }
}
