import { Injectable } from '@nestjs/common';

import { ExpenseCategory, ExpenseClaimStatus } from '../../domain/expense-claim';
import {
  CreateExpenseClaimData,
  ExpenseClaimRecord,
  ExpenseClaimRepository,
  ReviewExpenseClaimData,
} from '../../application/ports/expense-claim.repository';
import { PrismaService } from './prisma.service';

interface ClaimRow {
  id: string;
  courierId: string;
  depotId: string | null;
  category: string;
  amount: unknown; // Prisma Decimal
  description: string;
  receiptUrl: string | null;
  status: string;
  reviewedBy: string | null;
  reviewedAt: Date | null;
  reviewNote: string | null;
  ledgerEntryId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

@Injectable()
export class ExpenseClaimPrismaRepository implements ExpenseClaimRepository {
  constructor(private readonly prisma: PrismaService) {}

  private toClaim(row: ClaimRow): ExpenseClaimRecord {
    return {
      id: row.id,
      courierId: row.courierId,
      depotId: row.depotId,
      category: row.category as ExpenseCategory,
      amount: Number(row.amount),
      description: row.description,
      receiptUrl: row.receiptUrl,
      status: row.status as ExpenseClaimStatus,
      reviewedBy: row.reviewedBy,
      reviewedAt: row.reviewedAt,
      reviewNote: row.reviewNote,
      ledgerEntryId: row.ledgerEntryId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async create(data: CreateExpenseClaimData): Promise<ExpenseClaimRecord> {
    const row = await this.prisma.expenseClaim.create({ data });
    return this.toClaim(row as unknown as ClaimRow);
  }

  async createCheckingReceipt(
    data: CreateExpenseClaimData,
    receiptToCheck: string | null,
  ): Promise<{ claim: ExpenseClaimRecord; receiptAlreadyUsed: boolean }> {
    if (!receiptToCheck) return { claim: await this.create(data), receiptAlreadyUsed: false };
    return this.prisma.$transaction(async (tx) => {
      // Transaction-scoped, so it releases on commit/rollback; 64-bit hash, prefixed so it
      // cannot collide with another feature's advisory key.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receipt:${receiptToCheck}`}, 0))`;
      const used = await tx.expenseClaim.count({ where: { receiptUrl: receiptToCheck } });
      const row = await tx.expenseClaim.create({ data });
      return { claim: this.toClaim(row as unknown as ClaimRow), receiptAlreadyUsed: used > 0 };
    });
  }

  async findById(id: string): Promise<ExpenseClaimRecord | null> {
    const row = await this.prisma.expenseClaim.findUnique({ where: { id } });
    return row ? this.toClaim(row as unknown as ClaimRow) : null;
  }

  async markReviewed(
    id: string,
    data: ReviewExpenseClaimData,
  ): Promise<ExpenseClaimRecord | null> {
    const { count } = await this.prisma.expenseClaim.updateMany({
      where: { id, status: 'PENDING' },
      data: {
        status: data.status,
        reviewedBy: data.reviewedBy,
        reviewNote: data.reviewNote,
        ledgerEntryId: data.ledgerEntryId ?? null,
        reviewedAt: new Date(),
      },
    });
    return count === 0 ? null : this.findById(id);
  }

  async approvedInWindow(depotId: string, from: Date, to: Date): Promise<ExpenseClaimRecord[]> {
    const rows = await this.prisma.expenseClaim.findMany({
      where: { depotId, status: 'APPROVED', reviewedAt: { gte: from, lt: to } },
      orderBy: { reviewedAt: 'asc' },
      // ponytail: no paging. The caller asks for one depot's day, a handful of rows; the cap only
      // keeps a mistaken wide window from reading the table. Page it if a caller ever needs months.
      take: 1000,
    });
    return rows.map((row) => this.toClaim(row as unknown as ClaimRow));
  }

  async pendingForDepot(depotId: string, limit: number): Promise<ExpenseClaimRecord[]> {
    const rows = await this.prisma.expenseClaim.findMany({
      where: { depotId, status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
      // ponytail: no paging. A depot's open claims are a handful; the caller's bound keeps a
      // depot that never decides anything from sending the table, and the caller says so.
      take: limit,
    });
    return rows.map((row) => this.toClaim(row as unknown as ClaimRow));
  }

  countAutoApprovedSince(courierId: string, since: Date): Promise<number> {
    return this.prisma.expenseClaim.count({
      where: { courierId, status: 'APPROVED', reviewedBy: null, createdAt: { gte: since } },
    });
  }

  countByReceiptUrl(receiptUrl: string): Promise<number> {
    return this.prisma.expenseClaim.count({ where: { receiptUrl } });
  }

  async listForCourier(
    courierId: string,
    page: number,
    limit: number,
  ): Promise<{ items: ExpenseClaimRecord[]; total: number }> {
    const [rows, total] = await Promise.all([
      this.prisma.expenseClaim.findMany({
        where: { courierId },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.expenseClaim.count({ where: { courierId } }),
    ]);
    return { items: rows.map((r) => this.toClaim(r as unknown as ClaimRow)), total };
  }

  async searchForDepot(
    depotIds: readonly string[] | null,
    status: ExpenseClaimStatus | null,
    page: number,
    limit: number,
  ): Promise<{ items: ExpenseClaimRecord[]; total: number }> {
    const where = {
      ...(depotIds ? { depotId: { in: [...depotIds] } } : {}),
      ...(status ? { status } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.expenseClaim.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.expenseClaim.count({ where }),
    ]);
    return { items: rows.map((r) => this.toClaim(r as unknown as ClaimRow)), total };
  }

  async approvedTotalByDepot(
    depotIds: readonly string[],
    from: Date,
    to: Date,
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (depotIds.length === 0) return out;
    const grouped = await this.prisma.expenseClaim.groupBy({
      by: ['depotId'],
      where: {
        depotId: { in: [...depotIds] },
        status: 'APPROVED',
        reviewedAt: { gte: from, lt: to },
      },
      _sum: { amount: true },
    });
    for (const g of grouped) {
      if (!g.depotId) continue;
      out.set(g.depotId, Number(g._sum.amount ?? 0));
    }
    return out;
  }
}
