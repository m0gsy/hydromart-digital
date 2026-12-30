import type { GallonCustomerRow } from '../../application/ports/gallon-issue.repository';
import { Injectable } from '@nestjs/common';

import {
  GallonCustomerBalance,
  GallonDepotBalance,
  GallonIssueAgeRow,
  CreateGallonIssueData,
  CreateGallonIssueFromOrderData,
  GallonIssueDepotRow,
  GallonIssueRecord,
  GallonIssueRepository,
  GallonIssueSummary,
  OPENING_BALANCE_NOTE,
} from '../../application/ports/gallon-issue.repository';
import { PrismaService } from './prisma.service';

@Injectable()
export class GallonIssuePrismaRepository implements GallonIssueRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * I4: `depositHeld` is Decimal now, matching the return side. Prisma hands a Decimal
   * object back, and `GallonIssueRecord` promises a number — the same shape
   * `GallonReturnPrismaRepository.toRecord` has always had. Skipping this would put a
   * Decimal into arithmetic that expects a number and produce string concatenation.
   */
  private toRecord(row: { depositHeld: unknown }): GallonIssueRecord {
    return { ...(row as GallonIssueRecord), depositHeld: Number(row.depositHeld) };
  }

  async hasOpeningBalance(depotId: string, customerId: string): Promise<boolean> {
    const row = await this.prisma.gallonIssue.findFirst({
      where: { depotId, customerId, note: OPENING_BALANCE_NOTE },
      select: { id: true },
    });
    return row !== null;
  }

  async createOpeningOnce(
    data: CreateGallonIssueData,
  ): Promise<{ record: GallonIssueRecord; created: boolean }> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`gallonopen:${data.depotId}:${data.customerId}`}, 0))`;
      const existing = await tx.gallonIssue.findFirst({
        where: { depotId: data.depotId, customerId: data.customerId, note: OPENING_BALANCE_NOTE },
      });
      if (existing) return { record: this.toRecord(existing), created: false };
      return { record: this.toRecord(await tx.gallonIssue.create({ data })), created: true };
    });
  }

  async create(data: CreateGallonIssueData): Promise<GallonIssueRecord> {
    return this.toRecord(await this.prisma.gallonIssue.create({ data }));
  }

  async createKeyed(
    data: CreateGallonIssueData,
  ): Promise<{ record: GallonIssueRecord; created: boolean }> {
    try {
      return { record: await this.create(data), created: true };
    } catch (error) {
      if ((error as { code?: string })?.code !== 'P2002' || !data.idempotencyKey) throw error;
      const row = await this.prisma.gallonIssue.findFirst({
        where: { depotId: data.depotId, idempotencyKey: data.idempotencyKey },
      });
      if (!row) throw error;
      return { record: this.toRecord(row), created: false };
    }
  }

  /**
   * I1: `upsert` rather than create-if-absent, because two deliveries of the same
   * completion event can race and a check-then-write would let both through. `update: {}`
   * makes the second call a read: the ledger is append-only, and a booking that already
   * happened must not be restated at today's deposit rate.
   */
  async createFromOrder(data: CreateGallonIssueFromOrderData): Promise<GallonIssueRecord> {
    return this.toRecord(
      await this.prisma.gallonIssue.upsert({
        where: { orderId: data.orderId },
        create: data,
        update: {},
      }),
    );
  }

  async findByOrderId(orderId: string): Promise<GallonIssueRecord | null> {
    const row = await this.prisma.gallonIssue.findUnique({ where: { orderId } });
    return row ? this.toRecord(row) : null;
  }

  async listForDepot(
    depotId: string,
    page: number,
    limit: number,
  ): Promise<{ items: GallonIssueRecord[]; total: number }> {
    const [items, total] = await Promise.all([
      this.prisma.gallonIssue.findMany({
        where: { depotId },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.gallonIssue.count({ where: { depotId } }),
    ]);
    return { items: items.map((r) => this.toRecord(r)), total };
  }

  async listForCustomerAtDepot(
    depotId: string,
    customerId: string,
    limit: number,
  ): Promise<GallonIssueRecord[]> {
    const rows = await this.prisma.gallonIssue.findMany({
      where: { depotId, customerId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return rows.map((r) => this.toRecord(r));
  }

  async issuedInRange(depotId: string, from: Date, to: Date): Promise<number> {
    // Half-open, like the returns read beside it, so midnight belongs to one day only. Summed,
    // not counted: a void's reversal row is negative and takes its gallons back out.
    const agg = await this.prisma.gallonIssue.aggregate({
      where: { depotId, createdAt: { gte: from, lt: to } },
      _sum: { quantity: true },
    });
    return agg._sum.quantity ?? 0;
  }

  async summaryForDepot(depotId: string): Promise<GallonIssueSummary> {
    const [agg, issues] = await Promise.all([
      this.prisma.gallonIssue.aggregate({
        where: { depotId },
        _sum: { quantity: true, depositHeld: true },
      }),
      // HD-6: a void's reversal row is negative; it is not an issue event, so it is not counted.
      this.prisma.gallonIssue.count({ where: { depotId, quantity: { gt: 0 } } }),
    ]);
    return {
      issues,
      gallons: agg._sum.quantity ?? 0,
      depositHeld: Number(agg._sum.depositHeld ?? 0),
    };
  }

  /** I2: one customer's issued gallons and deposit held at one depot. */
  async summaryForCustomerAtDepot(
    depotId: string,
    customerId: string,
  ): Promise<GallonCustomerBalance> {
    const agg = await this.prisma.gallonIssue.aggregate({
      where: { depotId, customerId },
      _sum: { quantity: true, depositHeld: true },
    });
    return { gallons: agg._sum.quantity ?? 0, amountIdr: Number(agg._sum.depositHeld ?? 0) };
  }

  /** I5: one customer's issued gallons and deposit held, grouped by depot. */
  async perDepotForCustomer(customerId: string): Promise<GallonDepotBalance[]> {
    const grouped = await this.prisma.gallonIssue.groupBy({
      by: ['depotId'],
      where: { customerId },
      _sum: { quantity: true, depositHeld: true },
    });
    return grouped.map((g) => ({
      depotId: g.depotId,
      gallons: g._sum.quantity ?? 0,
      // I4: I5 opened this read while the column was still Int, so it never needed a cast.
      // It does now — and an uncast Decimal does not throw here, it reaches the customer's
      // own deposit screen and concatenates instead of adding.
      amountIdr: Number(g._sum.depositHeld ?? 0),
    }));
  }

  async newestIssuesForCustomers(
    depotId: string,
    customerIds: readonly string[],
    limit: number,
  ): Promise<GallonIssueAgeRow[]> {
    // Not asked at all for an empty set: `in: []` matches nothing, but it is still a round trip.
    if (customerIds.length === 0) return [];
    // HD-6: a voided sale's issue is no handover either. Its reversal row (key `void:<orderId>`,
    // negative) says so; leaving the issue in the walk would assign the still-out gallons to it
    // and understate how long they have really been out.
    const reversals = await this.prisma.gallonIssue.findMany({
      where: {
        depotId,
        customerId: { in: [...customerIds] },
        quantity: { lt: 0 },
        idempotencyKey: { startsWith: 'void:' },
      },
      select: { idempotencyKey: true },
    });
    const voidedOrders = reversals.map((r) => (r.idempotencyKey as string).slice('void:'.length));
    const rows = await this.prisma.gallonIssue.findMany({
      where: {
        depotId,
        customerId: { in: [...customerIds] },
        quantity: { gt: 0 },
        OR: [{ orderId: null }, { orderId: { notIn: voidedOrders } }],
      },
      select: { customerId: true, quantity: true, createdAt: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
    return rows.map((r) => ({
      customerId: r.customerId as string,
      quantity: r.quantity,
      createdAt: r.createdAt,
    }));
  }

  async perCustomerForDepot(depotId: string): Promise<GallonCustomerRow[]> {
    const grouped = await this.prisma.gallonIssue.groupBy({
      by: ['customerId'],
      where: { depotId, customerId: { not: null } },
      _sum: { quantity: true, depositHeld: true },
    });
    return grouped.map((g) => ({
      customerId: g.customerId as string,
      gallons: g._sum.quantity ?? 0,
      amountIdr: Number(g._sum.depositHeld ?? 0),
    }));
  }

  async networkSummary(): Promise<GallonIssueDepotRow[]> {
    const grouped = await this.prisma.gallonIssue.groupBy({
      by: ['depotId'],
      _sum: { quantity: true, depositHeld: true },
    });
    return grouped.map((g) => ({
      depotId: g.depotId,
      gallons: g._sum.quantity ?? 0,
      depositHeld: Number(g._sum.depositHeld ?? 0),
    }));
  }
}
