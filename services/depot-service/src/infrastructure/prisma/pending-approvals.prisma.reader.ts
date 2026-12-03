import { Injectable } from '@nestjs/common';

import type { PendingItem } from '@hydromart/platform';

import { ApprovalStatus, ApprovalType } from '../../domain/approval';
import { FranchiseAppStage } from '../../domain/franchise-application';
import { PricingAdjustType } from '../../domain/pricing-rule';
import { overrideImpactIdr, PriceOverrideStatus } from '../../domain/price-override-proposal';
import {
  PendingApprovalsReader,
  PendingSummary,
} from '../../application/ports/pending-approvals.reader';
import { PrismaService } from './prisma.service';

/** The oldest first, ties by id: the order every holder of a queue answers `items` in. */
const OLDEST_FIRST = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

// HD-AK3a: titles come from these structured fields only, never from a typed note or a name.
const APPROVAL_LABEL: Record<ApprovalType, string> = {
  [ApprovalType.OPNAME_VARIANCE]: 'selisih stok opname',
  [ApprovalType.DEPOSIT_REFUND]: 'pengembalian deposit',
  [ApprovalType.COD_VARIANCE]: 'selisih COD',
  [ApprovalType.GALLON_VARIANCE]: 'selisih galon',
};
const STAGE_LABEL: Record<FranchiseAppStage, string> = {
  [FranchiseAppStage.PENDING]: 'baru masuk',
  [FranchiseAppStage.DOC_VERIFICATION]: 'verifikasi dokumen',
  [FranchiseAppStage.SURVEY]: 'survei',
  [FranchiseAppStage.APPROVED]: 'disetujui',
  [FranchiseAppStage.REJECTED]: 'ditolak',
};

const depotFilter = (depotIds: readonly string[] | undefined) =>
  depotIds ? { depotId: { in: [...depotIds] } } : {};

/** One aggregate per queue: the count and the oldest timestamp, read together. */
@Injectable()
export class PendingApprovalsPrismaReader implements PendingApprovalsReader {
  constructor(private readonly prisma: PrismaService) {}

  async priceOverrides(
    depotIds: readonly string[] | undefined,
    items?: number,
  ): Promise<PendingSummary> {
    const where = { status: PriceOverrideStatus.PENDING, ...depotFilter(depotIds) };
    const agg = await this.prisma.priceOverrideProposal.aggregate({
      where,
      _count: { _all: true },
      _min: { createdAt: true },
    });
    const summary = { count: agg._count._all, oldestAt: agg._min.createdAt };
    if (!items) return summary;
    const rows = await this.prisma.priceOverrideProposal.findMany({
      where,
      orderBy: OLDEST_FIRST,
      take: items,
      select: {
        id: true,
        depotId: true,
        depot: { select: { code: true } },
        productName: true,
        currentPrice: true,
        adjustType: true,
        value: true,
        createdAt: true,
      },
    });
    return {
      ...summary,
      items: rows.map(
        (r): PendingItem => ({
          id: r.id,
          title: `Ubah harga ${r.productName} di ${r.depot.code}`,
          amountRp: overrideImpactIdr(Number(r.currentPrice), r.adjustType as PricingAdjustType, Number(r.value)),
          requesterRole: null, // the proposal records who, not their role
          createdAt: r.createdAt.toISOString(),
          depotId: r.depotId,
          href: '/hq/pricing',
        }),
      ),
    };
  }

  async franchiseApplications(items?: number): Promise<PendingSummary> {
    const where = { stage: { notIn: [FranchiseAppStage.APPROVED, FranchiseAppStage.REJECTED] } };
    const agg = await this.prisma.franchiseApplication.aggregate({
      where,
      _count: { _all: true },
      _min: { submittedAt: true },
    });
    const summary = { count: agg._count._all, oldestAt: agg._min.submittedAt };
    if (!items) return summary;
    const rows = await this.prisma.franchiseApplication.findMany({
      where,
      orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }],
      take: items,
      select: { id: true, stage: true, submittedAt: true },
    });
    return {
      ...summary,
      items: rows.map(
        (r): PendingItem => ({
          id: r.id,
          title: `Pengajuan franchise, tahap ${STAGE_LABEL[r.stage as FranchiseAppStage]}`,
          amountRp: null,
          requesterRole: null, // an outside applicant, not a staff role
          createdAt: r.submittedAt.toISOString(),
          depotId: null,
          href: `/hq/applications/${r.id}`,
        }),
      ),
    };
  }

  async approvals(
    depotIds: readonly string[] | undefined,
    notSubmittedBy: string,
    items?: number,
  ): Promise<PendingSummary> {
    const where = {
      // A held item is still waiting on someone (the approvals screen lists both).
      status: { in: [ApprovalStatus.PENDING, ApprovalStatus.HELD] },
      ...depotFilter(depotIds),
      // CA-2-20: nobody decides an item they raised, so it never waits on them.
      submittedBy: { not: notSubmittedBy },
    };
    const agg = await this.prisma.approval.aggregate({
      where,
      _count: { _all: true },
      _min: { createdAt: true },
    });
    const summary = { count: agg._count._all, oldestAt: agg._min.createdAt };
    if (!items) return summary;
    const rows = await this.prisma.approval.findMany({
      where,
      orderBy: OLDEST_FIRST,
      take: items,
      select: {
        id: true,
        depotId: true,
        depot: { select: { code: true } },
        type: true,
        amountIdr: true,
        createdAt: true,
      },
    });
    return {
      ...summary,
      items: rows.map(
        (r): PendingItem => ({
          id: r.id,
          title: `Persetujuan ${APPROVAL_LABEL[r.type as ApprovalType]} di ${r.depot.code}`,
          amountRp: r.amountIdr,
          requesterRole: null, // raised by an operator or the system: no role is recorded
          createdAt: r.createdAt.toISOString(),
          depotId: r.depotId,
          href: `/dashboard/approvals/${r.id}`,
        }),
      ),
    };
  }
}
