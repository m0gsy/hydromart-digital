import { Injectable } from '@nestjs/common';

import type { PendingItem } from '@hydromart/platform';

import { PaymentMethod, RefundApproval } from '../../domain/payment';
import {
  PendingApprovalsReader,
  PendingSummary,
} from '../../application/ports/pending-approvals.reader';
import { PrismaService } from './prisma.service';

// HD-AK3a: the title is built from the payment method only, never from the refund reason.
const METHOD_LABEL: Record<PaymentMethod, string> = {
  [PaymentMethod.CASH]: 'tunai',
  [PaymentMethod.TRANSFER]: 'transfer',
  [PaymentMethod.QRIS]: 'QRIS',
  [PaymentMethod.EWALLET]: 'e-wallet',
  [PaymentMethod.VA]: 'virtual account',
};

@Injectable()
export class PendingApprovalsPrismaReader implements PendingApprovalsReader {
  constructor(private readonly prisma: PrismaService) {}

  async refunds(notRequestedBy: string | null, items?: number): Promise<PendingSummary> {
    const where = {
      refundApproval: RefundApproval.PENDING,
      // `not` alone would drop the rows with no requester recorded (SQL NULL <> x is NULL).
      ...(notRequestedBy
        ? { OR: [{ refundRequestedBy: null }, { refundRequestedBy: { not: notRequestedBy } }] }
        : {}),
    };
    const agg = await this.prisma.payment.aggregate({
      where,
      _count: { _all: true },
      // No column records when a refund parked; the row's last write is that moment (or a
      // larger sum asked for later), which is also how the HQ queue orders itself.
      _min: { updatedAt: true },
    });
    const summary = { count: agg._count._all, oldestAt: agg._min.updatedAt };
    if (!items) return summary;
    const rows = await this.prisma.payment.findMany({
      where,
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: items,
      select: { id: true, method: true, refundedAmount: true, amount: true, updatedAt: true },
    });
    return {
      ...summary,
      items: rows.map(
        (r): PendingItem => ({
          id: r.id,
          title: `Pengembalian dana pembayaran ${METHOD_LABEL[r.method as PaymentMethod]}`,
          // `refundedAmount` is the sum asked for; the paid amount is the ceiling when unset.
          amountRp: Math.round(Number(r.refundedAmount ?? r.amount)),
          requesterRole: null, // `refundRequestedBy` is an account id: no role is recorded
          createdAt: r.updatedAt.toISOString(),
          depotId: null, // a network queue
          href: '/hq/refunds',
        }),
      ),
    };
  }
}
