import { Injectable } from '@nestjs/common';
import { StaleWriteError } from '@hydromart/platform';

import { DuplicateVoucherCodeError, VoucherNotFoundError } from '../../domain/errors';
import { DiscountType } from '../../domain/voucher';
import {
  CreateVoucherData,
  ExpiringGrant,
  RedemptionAnalytics,
  RedemptionInWindow,
  UpdateVoucherData,
  VoucherListFilter,
  VoucherRecord,
  VoucherRedemptionRecord,
  VoucherRepository,
} from '../../application/ports/voucher.repository';
import { DiscountType as PrismaDiscountType, Prisma } from '../../../prisma/generated/client';
import { PrismaService } from './prisma.service';

// Prisma generates an enum structurally distinct from the domain enum, so rows are
// typed with a `string` field and cast back to the domain enum here (infra only).
// Writes use the generated enum object for input typing.
interface VoucherRow {
  id: string;
  code: string;
  description: string | null;
  discountType: string;
  value: number;
  minSpend: number;
  maxDiscount: number | null;
  validFrom: Date | null;
  validUntil: Date | null;
  usageLimit: number | null;
  perCustomerLimit: number;
  budgetCap: number | null;
  /** CA-2-65: null = network-wide, which is every row written before 0008. */
  depotId: string | null;
  productId: string | null;
  categoryId: string | null;
  productIds: string[];
  minUnits: number | null;
  /** PRM-4: 'PUBLIC' or 'GRANTED'; every row written before this column is PUBLIC. */
  audience: string;
  appOnly: boolean;
  grantAfterAppGallons: number | null;
  usedCount: number;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

@Injectable()
export class VoucherPrismaRepository implements VoucherRepository {
  constructor(private readonly prisma: PrismaService) {}

  private toVoucher(row: VoucherRow): VoucherRecord {
    return { ...row, discountType: row.discountType as DiscountType };
  }

  private toRedemption(row: VoucherRedemptionRecord): VoucherRedemptionRecord {
    return { ...row };
  }

  async findById(id: string): Promise<VoucherRecord | null> {
    const row = await this.prisma.voucher.findUnique({ where: { id } });
    return row ? this.toVoucher(row) : null;
  }

  async findByCode(code: string): Promise<VoucherRecord | null> {
    const row = await this.prisma.voucher.findUnique({ where: { code } });
    return row ? this.toVoucher(row) : null;
  }

  async create(data: CreateVoucherData): Promise<VoucherRecord> {
    try {
      const row = await this.prisma.voucher.create({
        data: { ...data, discountType: data.discountType as PrismaDiscountType },
      });
      return this.toVoucher(row);
    } catch (error) {
      // `code` is unique. Two admins creating the same code at once both passed the service's
      // findByCode, and the loser's unique violation surfaced as a 500 instead of the
      // DuplicateVoucherCodeError the sequential case gives.
      if ((error as { code?: string })?.code === 'P2002') {
        throw new DuplicateVoucherCodeError(data.code);
      }
      throw error;
    }
  }

  async update(
    id: string,
    data: UpdateVoucherData,
    expectedUpdatedAt?: Date,
  ): Promise<VoucherRecord> {
    const patch = { ...data, discountType: data.discountType as PrismaDiscountType | undefined };
    if (expectedUpdatedAt) {
      const { count } = await this.prisma.voucher.updateMany({
        where: { id, updatedAt: expectedUpdatedAt },
        data: patch,
      });
      if (count === 0) throw new StaleWriteError();
      return this.toVoucher(await this.prisma.voucher.findUniqueOrThrow({ where: { id } }));
    }
    const row = await this.prisma.voucher.update({ where: { id }, data: patch });
    return this.toVoucher(row);
  }

  async search(
    page: number,
    limit: number,
    activeOnly: boolean,
    depotIds?: readonly string[],
    filter: VoucherListFilter = {},
  ): Promise<{ items: VoucherRecord[]; total: number }> {
    const q = filter.q?.trim();
    const and: Prisma.VoucherWhereInput[] = [
      // A scoped caller: own depots' vouchers + the network-wide ones. Never another depot's.
      ...(depotIds ? [{ OR: [{ depotId: { in: [...depotIds] } }, { depotId: null }] }] : []),
      ...(q
        ? [
            {
              OR: [
                { code: { contains: q, mode: 'insensitive' as const } },
                { description: { contains: q, mode: 'insensitive' as const } },
              ],
            },
          ]
        : []),
    ];
    const active = activeOnly ? true : filter.active;
    const where: Prisma.VoucherWhereInput = {
      ...(active === undefined ? {} : { active }),
      ...(and.length > 0 ? { AND: and } : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.voucher.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.voucher.count({ where }),
    ]);
    return { items: rows.map((r) => this.toVoucher(r)), total };
  }

  /*
   * PRM-8: `releasedAt: null` on every count and sum below.
   *
   * The release used to DELETE the row, so "not released" and "not there" were the same
   * thing and no query had to say it. Keeping the row for reconciliation means every reader
   * must now exclude it, or a voided order would still spend the customer's allowance and
   * still count against the campaign's budget.
   */
  async countRedemptions(voucherId: string, customerId?: string): Promise<number> {
    return this.prisma.voucherRedemption.count({
      where: { voucherId, releasedAt: null, ...(customerId ? { customerId } : {}) },
    });
  }

  async sumRedemptionsFor(voucherId: string): Promise<number> {
    const agg = await this.prisma.voucherRedemption.aggregate({
      where: { voucherId, releasedAt: null },
      _sum: { discountApplied: true },
    });
    return agg._sum.discountApplied ?? 0;
  }

  async sumRedemptionsByVoucher(
    depotIds?: readonly string[],
  ): Promise<{ voucherId: string; burned: number }[]> {
    const grouped = await this.prisma.voucherRedemption.groupBy({
      by: ['voucherId'],
      // `{ in: [] }` matches no voucher, which is exactly what a caller with no depots means.
      where: depotIds
        ? { releasedAt: null, voucher: { depotId: { in: [...depotIds] } } }
        : { releasedAt: null },
      _sum: { discountApplied: true },
    });
    return grouped.map((g) => ({
      voucherId: g.voucherId,
      burned: g._sum.discountApplied ?? 0,
    }));
  }

  async redemptionsInWindow(from: Date, to: Date, limit: number): Promise<RedemptionInWindow[]> {
    return this.prisma.voucherRedemption.findMany({
      where: { releasedAt: null, createdAt: { gte: from, lt: to } },
      select: { voucherId: true, voucherCode: true, orderId: true, discountApplied: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
  }

  async listForCustomer(
    customerId: string,
  ): Promise<{ voucher: VoucherRecord; customerRedemptions: number; granted: boolean }[]> {
    const [rows, redemptions, grants] = await this.prisma.$transaction([
      /*
       * PRM-4: every wallet used to list every active code, so a voucher meant for one
       * customer was advertised to all of them. A PUBLIC code still shows to everybody —
       * that is what a campaign code is — and a GRANTED one shows only to its grantees.
       */
      this.prisma.voucher.findMany({
        where: {
          active: true,
          OR: [{ audience: 'PUBLIC' }, { grants: { some: { customerId } } }],
        },
        orderBy: { validUntil: 'asc' },
      }),
      // A customer has few redemptions (perCustomerLimit is small), so tallying in
      // memory is cheaper and simpler than a typed groupBy.
      this.prisma.voucherRedemption.findMany({
        // PRM-8: a redemption handed back by a voided order is not one the customer spent.
        where: { customerId, releasedAt: null },
        select: { voucherId: true },
      }),
      this.prisma.voucherGrant.findMany({ where: { customerId }, select: { voucherId: true } }),
    ]);
    const granted = new Set(grants.map((g) => g.voucherId));
    const byVoucher = new Map<string, number>();
    for (const r of redemptions) {
      byVoucher.set(r.voucherId, (byVoucher.get(r.voucherId) ?? 0) + 1);
    }
    return rows.map((r) => ({
      voucher: this.toVoucher(r),
      customerRedemptions: byVoucher.get(r.id) ?? 0,
      granted: granted.has(r.id),
    }));
  }

  async findRedemptionByOrder(orderId: string): Promise<VoucherRedemptionRecord | null> {
    const row = await this.prisma.voucherRedemption.findUnique({ where: { orderId } });
    return row ? this.toRedemption(row) : null;
  }

  async findRedemptionsFor(voucherId: string): Promise<VoucherRedemptionRecord[]> {
    const rows = await this.prisma.voucherRedemption.findMany({
      where: { voucherId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => this.toRedemption(row));
  }

  async redemptionAnalytics(
    voucherId: string,
    from: Date,
    to: Date,
    topCustomers: number,
    timeZone: string,
    orderIds?: readonly string[],
  ): Promise<RedemptionAnalytics> {
    // PLP-03: `releasedAt: null` everywhere, like every other counter here (PRM-8). A redemption
    // handed back by a voided order is not a use, and was still shown as one.
    const scoped = { releasedAt: null, ...(orderIds ? { orderId: { in: [...orderIds] } } : {}) };
    // `orderId` is TEXT: compare as text, never cast the parameter (PRM-3).
    const scopedSql = orderIds
      ? Prisma.sql`AND "orderId" = ANY(${[...orderIds]}::text[])`
      : Prisma.empty;
    // Four statements that each return a handful of rows, instead of the whole redemption
    // history and five passes over it in Node (audit S-14).
    const [totals, window, daily, top, orders] = await Promise.all([
      this.prisma.voucherRedemption.aggregate({
        where: { voucherId, ...scoped },
        _count: { _all: true },
        _sum: { discountApplied: true },
      }),
      this.prisma.voucherRedemption.count({
        where: { voucherId, ...scoped, createdAt: { gte: from, lt: to } },
      }),
      this.prisma.$queryRaw<{ day: string; uses: bigint }[]>(Prisma.sql`
        -- C2: two hops, not one. The column is a naive timestamp holding UTC, so a single
        -- AT TIME ZONE reads it as though it were ALREADY local and converts it the wrong
        -- way — the same seven hours, in the opposite direction from the bug H-16 fixed.
        -- Label it UTC first, then read it in the business zone.
        SELECT to_char("createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${timeZone}, 'YYYY-MM-DD') AS day,
               COUNT(*)::bigint AS uses
        FROM "voucher_redemptions"
        WHERE "voucherId" = ${voucherId} AND "createdAt" >= ${from} AND "createdAt" < ${to}
          AND "releasedAt" IS NULL
        ${scopedSql}
        GROUP BY 1
        ORDER BY 1`),
      this.prisma.voucherRedemption.groupBy({
        by: ['customerId'],
        where: { voucherId, ...scoped },
        _count: { _all: true },
        _sum: { discountApplied: true },
        // Most uses first, then biggest savings — the console's long-standing order.
        orderBy: [{ _count: { customerId: 'desc' } }, { _sum: { discountApplied: 'desc' } }],
        take: topCustomers,
      }),
      // GROUP BY, not Prisma's `distinct` — that one dedupes rows already fetched, so it
      // would read the whole history back into memory, which is the defect being fixed.
      // Ordered by first use, which is the order the console has always shown.
      this.prisma.$queryRaw<{ orderId: string }[]>(Prisma.sql`
        SELECT "orderId"
        FROM "voucher_redemptions"
        WHERE "voucherId" = ${voucherId} AND "releasedAt" IS NULL
        ${scopedSql}
        GROUP BY "orderId"
        ORDER BY MIN("createdAt") ASC`),
    ]);
    return {
      totalUses: totals._count._all,
      totalSavingsIdr: Number(totals._sum.discountApplied ?? 0),
      usesInWindow: window,
      dailyUses: daily.map((row) => ({ day: row.day, uses: Number(row.uses) })),
      topCustomers: top.map((row) => ({
        customerId: row.customerId,
        uses: row._count._all,
        savingsIdr: Number(row._sum.discountApplied ?? 0),
      })),
      orderIds: orders.map((row) => row.orderId),
    };
  }

  /**
   * H-1: serialize redemptions of one voucher so its caps cannot be beaten by sending the
   * requests at the same time.
   *
   * `FOR UPDATE` on the voucher row is the gate. A second redemption of the same code
   * blocks there until we commit, then re-reads counts that already include ours — so
   * usageLimit, the per-customer limit and the budget cap are all decided against
   * committed reality instead of a snapshot taken before the write.
   *
   * Same discipline as depot-service's reserveAtomic; only the lock target differs.
   */
  async redeemAtomic(
    input: { voucherId: string; voucherCode: string; customerId: string; orderId: string },
    decide: (counts: { usedCount: number; customerRedemptions: number; burned: number }) => number,
  ): Promise<VoucherRedemptionRecord> {
    return this.prisma
      .$transaction(async (tx) => {
        const locked = await tx.$queryRaw<{ usedCount: number }[]>`
        SELECT "usedCount" FROM "vouchers" WHERE "id" = ${input.voucherId} FOR UPDATE`;
        if (locked.length === 0) throw new VoucherNotFoundError();

        const [customerRedemptions, burnedAgg] = await Promise.all([
          tx.voucherRedemption.count({
            // PRM-8: a redemption handed back by a voided order is not one they spent.
            where: { voucherId: input.voucherId, customerId: input.customerId, releasedAt: null },
          }),
          tx.voucherRedemption.aggregate({
            where: { voucherId: input.voucherId, releasedAt: null },
            _sum: { discountApplied: true },
          }),
        ]);

        // Throws on any cap violation — the transaction rolls back and nothing is burned.
        const discountApplied = decide({
          usedCount: Number(locked[0].usedCount),
          customerRedemptions,
          burned: Number(burnedAgg._sum.discountApplied ?? 0),
        });

        const redemption = await tx.voucherRedemption.create({
          data: {
            voucherId: input.voucherId,
            voucherCode: input.voucherCode,
            customerId: input.customerId,
            orderId: input.orderId,
            discountApplied,
          },
        });
        await tx.voucher.update({
          where: { id: input.voucherId },
          data: { usedCount: { increment: 1 } },
        });
        return this.toRedemption(redemption);
      })
      .catch(async (error: unknown) => {
        /*
         * The lock serializes redemptions of one VOUCHER. It says nothing about one ORDER.
         *
         * `redeem` checks `findRedemptionByOrder` first, and that check is not the guard: a
         * retried checkout — a slow connection, a tapped button, an at-least-once caller —
         * has both attempts read "not redeemed", both queue on the voucher lock, and the
         * second one meet `@@unique([orderId])`. The transaction rolls back, so nothing is
         * double-burned; that part was already right.
         *
         * What was wrong is the answer. A raw P2002 is a 500 on a checkout that succeeded,
         * and the service already knows what to say instead — it says it one line earlier,
         * for the same case found one moment sooner:
         *
         *     if (existing) return { orderId: existing.orderId, discountApplied: ... }
         */
        if ((error as { code?: string })?.code !== 'P2002') throw error;
        const won = await this.prisma.voucherRedemption.findUnique({
          where: { orderId: input.orderId },
        });
        // A P2002 with nothing to read back is a different unique index, not this race.
        if (!won) throw error;
        return this.toRedemption(won);
      });
  }

  async releaseAtomic(
    orderId: string,
    tombstone?: { voucherId: string; voucherCode: string; customerId: string },
  ): Promise<VoucherRedemptionRecord | null> {
    return this.prisma.$transaction(async (tx) => {
      if (tombstone) {
        /*
         * CHK-1: the voucher row first, then the order's slot, the order `redeemAtomic` takes
         * them in. Taking the slot first deadlocked with a redeem still running: the tombstone
         * holds the slot while its foreign key waits for the voucher row that redeem has locked
         * FOR UPDATE, and the redeem waits for the slot. Postgres aborted one of the two.
         */
        await tx.$queryRaw`SELECT 1 FROM "vouchers" WHERE "id" = ${tombstone.voucherId} FOR UPDATE`;
      }
      // Locked the same way `redeemAtomic` locks, and for the same reason: the counter and
      // the row must move together or a concurrent redemption reads a count that disagrees
      // with the rows behind it.
      let redemption = await tx.voucherRedemption.findUnique({ where: { orderId } });
      if (!redemption && tombstone) {
        /*
         * CHK-1: nothing redeemed yet, but a redeem of this order may still be running. A
         * released row with no discount now holds the order's slot, so that redeem meets the
         * unique index, rolls back and reads this row back: nothing is burned. Every reader
         * of redemptions skips released rows, so it counts against no cap or report. If the
         * redeem is mid-commit, the insert waits for it on the index and skips; the row it
         * committed is read back below and released like any other.
         */
        const { count } = await tx.voucherRedemption.createMany({
          data: [{ ...tombstone, orderId, discountApplied: 0, releasedAt: new Date() }],
          skipDuplicates: true,
        });
        if (count === 1) return null;
        redemption = await tx.voucherRedemption.findUnique({ where: { orderId } });
      }
      if (!redemption) return null;

      await tx.$queryRaw`SELECT "usedCount" FROM "vouchers" WHERE "id" = ${redemption.voucherId} FOR UPDATE`;
      /*
       * PRM-8. Three things were wrong with deleting the row.
       *
       * It threw away the only evidence that a discount was burned and then returned, so a
       * burn report could not be reconciled against the money. A void replayed after a
       * timeout found no row the second time and answered `released: false` — correct by
       * accident — but two voids arriving TOGETHER both found the row, both deleted, and
       * the second raised P2025 out of the delete, which surfaced as a 500. And the comment
       * below claimed the counter was floored at zero, which `decrement: 1` never did.
       *
       * The release is now a flag, claimed conditionally: exactly one caller wins.
       */
      const { count } = await tx.voucherRedemption.updateMany({
        where: { orderId, releasedAt: null },
        data: { releasedAt: new Date() },
      });
      if (count === 0) return null;
      // GREATEST, so a counter already corrected by hand cannot be driven negative — which
      // is what the old comment promised and the old code did not do.
      await tx.$executeRaw`
        UPDATE "vouchers"
           SET "usedCount" = GREATEST(0, "usedCount" - 1),
               "updatedAt" = NOW()
         WHERE "id" = ${redemption.voucherId}
      `;
      return this.toRedemption(redemption);
    });
  }

  async hasGrant(voucherId: string, customerId: string): Promise<boolean> {
    const grant = await this.prisma.voucherGrant.findUnique({
      where: { voucherId_customerId: { voucherId, customerId } },
    });
    return grant !== null;
  }

  async findExpiringGrants(from: Date, to: Date, limit: number): Promise<ExpiringGrant[]> {
    const grants = await this.prisma.voucherGrant.findMany({
      where: {
        expiryNotifiedAt: null,
        voucher: { active: true, validUntil: { gte: from, lt: to } },
      },
      include: { voucher: { select: { code: true, description: true, validUntil: true } } },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    if (grants.length === 0) return [];
    // Spent vouchers are not worth a nudge. A redemption handed back by a voided order
    // (`releasedAt`) leaves the voucher usable again, so only unreleased ones count.
    const spent = await this.prisma.voucherRedemption.findMany({
      where: {
        releasedAt: null,
        voucherId: { in: grants.map((g) => g.voucherId) },
        customerId: { in: grants.map((g) => g.customerId) },
      },
      select: { voucherId: true, customerId: true },
    });
    const used = new Set(spent.map((r) => `${r.voucherId}:${r.customerId}`));
    return grants
      .filter((g) => !used.has(`${g.voucherId}:${g.customerId}`) && g.voucher.validUntil)
      .map((g) => ({
        voucherId: g.voucherId,
        customerId: g.customerId,
        code: g.voucher.code,
        description: g.voucher.description,
        validUntil: g.voucher.validUntil as Date,
      }));
  }

  async claimExpiryNotice(voucherId: string, customerId: string): Promise<boolean> {
    // The predicate is the claim: of two sweeps racing for the same grant, one sees count 1.
    const claimed = await this.prisma.voucherGrant.updateMany({
      where: { voucherId, customerId, expiryNotifiedAt: null },
      data: { expiryNotifiedAt: new Date() },
    });
    return claimed.count === 1;
  }

  async grantVoucher(voucherId: string, customerId: string): Promise<boolean> {
    // One statement: the unique (voucherId, customerId) is the arbiter, and a duplicate is
    // skipped rather than raised. The old findUnique-then-create let two concurrent grants
    // both pass the read, and the loser's P2002 came back as a 500 — while the winner's
    // "granted" decides whether the customer is notified, so exactly one caller must say true.
    const { count } = await this.prisma.voucherGrant.createMany({
      data: [{ voucherId, customerId }],
      skipDuplicates: true,
    });
    return count === 1;
  }

  async findMilestoneVouchers(now: Date): Promise<VoucherRecord[]> {
    const rows = await this.prisma.voucher.findMany({
      where: {
        active: true,
        audience: 'GRANTED',
        grantAfterAppGallons: { not: null },
        // A null validFrom never matches `lte`, which is the intent: the window start is the count start (D3).
        validFrom: { lte: now },
        OR: [{ validUntil: null }, { validUntil: { gte: now } }],
      },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => this.toVoucher(r));
  }
}
