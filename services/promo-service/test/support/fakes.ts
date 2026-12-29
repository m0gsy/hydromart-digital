import { randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import { StaleWriteError, localDayKey } from '@hydromart/platform';
import { VoucherNotFoundError } from '../../src/domain/errors';

import { PromoConfigService } from '../../src/config/promo-config.service';
import {
  CreatePromotionData,
  PromotionRecord,
  PromotionRepository,
  UpdatePromotionData,
} from '../../src/application/ports/promotion.repository';
import {
  CreateVoucherData,
  UpdateVoucherData,
  VoucherRecord,
  VoucherRedemptionRecord,
  VoucherRepository,
  RedemptionAnalytics,
  RedemptionInWindow,
} from '../../src/application/ports/voucher.repository';

let seq = 0;
const nextDate = (): Date => new Date(1_800_000_000_000 + (seq += 1) * 1000);

export class InMemoryPromotionRepository implements PromotionRepository {
  rows: PromotionRecord[] = [];

  async findById(id: string): Promise<PromotionRecord | null> {
    return this.rows.find((row) => row.id === id) ?? null;
  }

  async create(data: CreatePromotionData): Promise<PromotionRecord> {
    const now = nextDate();
    const row = { id: randomUUID(), active: true, createdAt: now, updatedAt: now, ...data };
    this.rows.push(row);
    return { ...row };
  }

  async update(
    id: string,
    data: UpdatePromotionData,
    expectedUpdatedAt?: Date,
  ): Promise<PromotionRecord> {
    const row = this.rows.find((candidate) => candidate.id === id)!;
    if (expectedUpdatedAt && row.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
      throw new StaleWriteError();
    }
    // CA-2-53: the stored row moves on every write, the way @updatedAt does — and a COPY
    // goes back, so a caller holding the result does not see later writes through it.
    Object.assign(row, data, { updatedAt: nextDate() });
    return { ...row };
  }

  async delete(id: string): Promise<void> {
    this.rows = this.rows.filter((row) => row.id !== id);
  }

  async findAll(depotIds?: readonly string[]): Promise<PromotionRecord[]> {
    return this.rows.filter((row) => !depotIds || (row.depotId && depotIds.includes(row.depotId)));
  }

  async findActive(now: Date, depotId?: string): Promise<PromotionRecord[]> {
    return this.rows.filter(
      (row) =>
        (!row.depotId || row.depotId === depotId) && row.active && (!row.startsAt || row.startsAt <= now) && (!row.endsAt || row.endsAt >= now),
    );
  }
}

export class InMemoryVoucherRepository implements VoucherRepository {
  vouchers: VoucherRecord[] = [];
  redemptions: VoucherRedemptionRecord[] = [];

  async findById(id: string): Promise<VoucherRecord | null> {
    const v = this.vouchers.find((x) => x.id === id);
    return v ? { ...v } : null;
  }

  async findByCode(code: string): Promise<VoucherRecord | null> {
    const v = this.vouchers.find((x) => x.code === code);
    return v ? { ...v } : null;
  }

  async create(data: CreateVoucherData): Promise<VoucherRecord> {
    const now = nextDate();
    const v: VoucherRecord = {
      id: randomUUID(),
      code: data.code,
      description: data.description,
      discountType: data.discountType,
      value: data.value,
      minSpend: data.minSpend,
      maxDiscount: data.maxDiscount,
      // CA-2-65: absent means network-wide, the same thing the column's null means.
      depotId: data.depotId ?? null,
      productId: data.productId ?? null,
      categoryId: data.categoryId ?? null,
      productIds: data.productIds ?? [],
      minUnits: data.minUnits ?? null,
      validFrom: data.validFrom,
      validUntil: data.validUntil,
      usageLimit: data.usageLimit,
      perCustomerLimit: data.perCustomerLimit,
      budgetCap: data.budgetCap ?? null,
      // PRM-4: omitted means PUBLIC, which is what every voucher used to be.
      audience: data.audience ?? 'PUBLIC',
      appOnly: data.appOnly ?? false,
      grantAfterAppGallons: data.grantAfterAppGallons ?? null,
      usedCount: 0,
      active: data.active ?? true,
      createdAt: now,
      updatedAt: now,
    };
    this.vouchers.push(v);
    return { ...v };
  }

  async update(
    id: string,
    data: UpdateVoucherData,
    expectedUpdatedAt?: Date,
  ): Promise<VoucherRecord> {
    const v = this.vouchers.find((x) => x.id === id)!;
    if (expectedUpdatedAt && v.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
      throw new StaleWriteError();
    }
    // Only overwrite keys that were actually provided (undefined = leave as-is).
    const target = v as unknown as Record<string, unknown>;
    for (const [key, val] of Object.entries(data)) {
      if (val !== undefined) target[key] = val;
    }
    v.updatedAt = nextDate();
    return { ...v };
  }

  async search(
    page: number,
    limit: number,
    activeOnly: boolean,
    depotIds?: readonly string[],
  ): Promise<{ items: VoucherRecord[]; total: number }> {
    const all = this.vouchers
      .filter((v) => (activeOnly ? v.active : true))
      // Like the real repository: own depots' vouchers plus the network-wide ones.
      .filter((v) => !depotIds || !v.depotId || depotIds.includes(v.depotId))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const start = (page - 1) * limit;
    return { items: all.slice(start, start + limit).map((v) => ({ ...v })), total: all.length };
  }

  /** What redemptionsInWindow answers; tests set it. */
  windowRedemptions: RedemptionInWindow[] = [];
  async redemptionsInWindow(_from: Date, _to: Date, limit: number): Promise<RedemptionInWindow[]> {
    return this.windowRedemptions.slice(0, limit);
  }

  async countRedemptions(voucherId: string, customerId?: string): Promise<number> {
    // PRM-8: a redemption handed back by a voided order no longer counts against anybody.
    return this.redemptions.filter(
      (r) =>
        r.voucherId === voucherId &&
        !r.releasedAt &&
        (customerId ? r.customerId === customerId : true),
    ).length;
  }

  async listForCustomer(
    customerId: string,
  ): Promise<{ voucher: VoucherRecord; customerRedemptions: number; granted: boolean }[]> {
    // PRM-4: a PUBLIC code shows to everybody; a GRANTED one only to its grantees.
    return this.vouchers
      .filter(
        (v) =>
          v.active &&
          (v.audience !== 'GRANTED' ||
            this.grants.some((g) => g.voucherId === v.id && g.customerId === customerId)),
      )
      .map((v) => ({
        voucher: { ...v },
        customerRedemptions: this.redemptions.filter(
          (r) => r.voucherId === v.id && r.customerId === customerId && !r.releasedAt,
        ).length,
        granted: this.grants.some((g) => g.voucherId === v.id && g.customerId === customerId),
      }));
  }

  async hasGrant(voucherId: string, customerId: string): Promise<boolean> {
    return this.grants.some((g) => g.voucherId === voucherId && g.customerId === customerId);
  }

  async sumRedemptionsByVoucher(
    depotIds?: readonly string[],
  ): Promise<{ voucherId: string; burned: number }[]> {
    const map = new Map<string, number>();
    for (const r of this.redemptions) {
      if (r.releasedAt) continue; // PRM-8: returned, so it burned nothing.
      if (depotIds) {
        // Like the real repository: only vouchers that belong to one of these depots.
        const owner = this.vouchers.find((v) => v.id === r.voucherId)?.depotId;
        if (!owner || !depotIds.includes(owner)) continue;
      }
      map.set(r.voucherId, (map.get(r.voucherId) ?? 0) + r.discountApplied);
    }
    return [...map.entries()].map(([voucherId, burned]) => ({ voucherId, burned }));
  }

  async sumRedemptionsFor(voucherId: string): Promise<number> {
    return this.redemptions
      .filter((r) => r.voucherId === voucherId && !r.releasedAt)
      .reduce((sum, r) => sum + r.discountApplied, 0);
  }

  async findRedemptionByOrder(orderId: string): Promise<VoucherRedemptionRecord | null> {
    const r = this.redemptions.find((x) => x.orderId === orderId);
    return r ? { ...r } : null;
  }

  // Audit S-14: the aggregate the database now computes. Modelled on the same rows the
  // fake already holds, so a test that seeds redemptions still gets the real numbers.
  async redemptionAnalytics(
    voucherId: string,
    from: Date,
    to: Date,
    topCustomers: number,
    timeZone: string,
    orderIds?: readonly string[],
  ): Promise<RedemptionAnalytics> {
    const rows = this.redemptions.filter(
      (r) => r.voucherId === voucherId && (!orderIds || orderIds.includes(r.orderId)),
    );
    const inWindow = rows.filter((r) => r.createdAt >= from && r.createdAt < to);
    const byDay = new Map<string, number>();
    for (const row of inWindow) {
      // The SQL cuts the label with AT TIME ZONE (H-16), so this must too — a fake that
      // buckets on UTC passes the concurrency of the day boundary it is meant to prove.
      const day = localDayKey(row.createdAt, timeZone);
      byDay.set(day, (byDay.get(day) ?? 0) + 1);
    }
    const byCustomer = new Map<string, { uses: number; savingsIdr: number }>();
    for (const row of rows) {
      const current = byCustomer.get(row.customerId) ?? { uses: 0, savingsIdr: 0 };
      current.uses += 1;
      current.savingsIdr += row.discountApplied;
      byCustomer.set(row.customerId, current);
    }
    return {
      totalUses: rows.length,
      totalSavingsIdr: rows.reduce((sum, r) => sum + r.discountApplied, 0),
      usesInWindow: inWindow.length,
      dailyUses: [...byDay.entries()]
        .map(([day, uses]) => ({ day, uses }))
        .sort((a, b) => a.day.localeCompare(b.day)),
      topCustomers: [...byCustomer.entries()]
        .map(([customerId, aggregate]) => ({ customerId, ...aggregate }))
        .sort(
          (a, b) =>
            b.uses - a.uses ||
            b.savingsIdr - a.savingsIdr ||
            a.customerId.localeCompare(b.customerId),
        )
        .slice(0, topCustomers),
      orderIds: [
        ...new Set(
          [...rows]
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
            .map((r) => r.orderId),
        ),
      ],
    };
  }

  async findRedemptionsFor(voucherId: string): Promise<VoucherRedemptionRecord[]> {
    return this.redemptions
      .filter((redemption) => redemption.voucherId === voucherId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .map((redemption) => ({ ...redemption }));
  }

  /**
   * Single-threaded stand-in for the locked redeem (H-1). It cannot reproduce the race —
   * only real Postgres can — but it does enforce the ordering the real one guarantees:
   * the counts handed to `decide` are read now, and nothing is written if `decide` throws.
   */
  async redeemAtomic(
    input: { voucherId: string; voucherCode: string; customerId: string; orderId: string },
    decide: (counts: { usedCount: number; customerRedemptions: number; burned: number }) => number,
  ): Promise<VoucherRedemptionRecord> {
    const voucher = this.vouchers.find((x) => x.id === input.voucherId);
    if (!voucher) throw new VoucherNotFoundError();
    // @@unique([orderId]): the real insert meets the index and reads the row back (P2002).
    const taken = this.redemptions.find((r) => r.orderId === input.orderId);
    if (taken) return { ...taken };
    // PRM-8: released rows count against nobody and burned nothing.
    const forVoucher = this.redemptions.filter(
      (r) => r.voucherId === input.voucherId && !r.releasedAt,
    );
    const discountApplied = decide({
      usedCount: voucher.usedCount,
      customerRedemptions: forVoucher.filter((r) => r.customerId === input.customerId).length,
      burned: forVoucher.reduce((sum, r) => sum + r.discountApplied, 0),
    });
    const redemption: VoucherRedemptionRecord = {
      id: randomUUID(),
      ...input,
      discountApplied,
      createdAt: nextDate(),
    };
    this.redemptions.push(redemption);
    voucher.usedCount += 1;
    return { ...redemption };
  }

  /**
   * C4 + PRM-8: mirrors `releaseAtomic` — the row STAYS and is stamped, so the burn that was
   * returned can still be reconciled, and a replayed void wins nothing the second time.
   */
  async releaseAtomic(
    orderId: string,
    tombstone?: { voucherId: string; voucherCode: string; customerId: string },
  ): Promise<VoucherRedemptionRecord | null> {
    const redemption = this.redemptions.find((r) => r.orderId === orderId);
    if (!redemption && tombstone) {
      // CHK-1: the order's slot is kept, released and worth nothing.
      this.redemptions.push({
        id: randomUUID(),
        ...tombstone,
        orderId,
        discountApplied: 0,
        createdAt: nextDate(),
        releasedAt: nextDate(),
      });
      return null;
    }
    if (!redemption || redemption.releasedAt) return null;
    redemption.releasedAt = nextDate();
    const voucher = this.vouchers.find((x) => x.id === redemption.voucherId);
    if (voucher) voucher.usedCount = Math.max(0, voucher.usedCount - 1);
    return { ...redemption };
  }

  grants: { voucherId: string; customerId: string }[] = [];
  /** `voucherId:customerId` pairs whose expiry nudge has been claimed. */
  expiryNudged = new Set<string>();
  async claimExpiryNotice(voucherId: string, customerId: string): Promise<boolean> {
    const key = `${voucherId}:${customerId}`;
    if (!this.grants.some((g) => g.voucherId === voucherId && g.customerId === customerId)) {
      return false;
    }
    if (this.expiryNudged.has(key)) return false;
    this.expiryNudged.add(key);
    return true;
  }
  async findExpiringGrants(from: Date, to: Date, limit: number) {
    return this.grants
      .map((g) => ({ g, v: this.vouchers.find((x) => x.id === g.voucherId) }))
      .filter(
        ({ g, v }) =>
          v &&
          v.active &&
          v.validUntil &&
          v.validUntil.getTime() >= from.getTime() &&
          v.validUntil.getTime() < to.getTime() &&
          !this.expiryNudged.has(`${g.voucherId}:${g.customerId}`) &&
          !this.redemptions.some(
            (r) => r.voucherId === g.voucherId && r.customerId === g.customerId && !r.releasedAt,
          ),
      )
      .slice(0, limit)
      .map(({ g, v }) => ({
        voucherId: g.voucherId,
        customerId: g.customerId,
        code: v!.code,
        description: v!.description ?? null,
        validUntil: v!.validUntil as Date,
      }));
  }
  async grantVoucher(voucherId: string, customerId: string): Promise<boolean> {
    if (this.grants.some((g) => g.voucherId === voucherId && g.customerId === customerId)) {
      return false;
    }
    this.grants.push({ voucherId, customerId });
    return true;
  }

  async findMilestoneVouchers(now: Date): Promise<VoucherRecord[]> {
    return this.vouchers
      .filter(
        (v) =>
          v.active &&
          v.audience === 'GRANTED' &&
          v.grantAfterAppGallons !== null &&
          v.validFrom !== null &&
          v.validFrom.getTime() <= now.getTime() &&
          (v.validUntil === null || v.validUntil.getTime() >= now.getTime()),
      )
      .map((v) => ({ ...v }));
  }
}

export class FakeCustomerLookup {
  contact: { name: string; phone: string } | null = { name: 'Budi', phone: '+6281234567890' };
  /** PRM-9: the lookup asks for ONE customer by id, under the internal key. */
  calls: { customerId: string }[] = [];
  async resolve(customerId: string) {
    this.calls.push({ customerId });
    return this.contact;
  }
}

export class FakeNotification {
  calls: { event: string; phone: string; customerId: string; vars: Record<string, string> }[] = [];
  async notify(event: string, phone: string, customerId: string, vars: Record<string, string>) {
    this.calls.push({ event, phone, customerId, vars });
  }
}

export function buildTestConfig(overrides: Record<string, string> = {}): PromoConfigService {
  const env: Record<string, string> = {
    NODE_ENV: 'test',
    PROMO_SERVICE_PORT: '3010',
    PROMO_DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=public',
    JWT_ACCESS_SECRET: 'test-access-secret-that-is-long-enough-01',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
    RATE_LIMIT_TTL_SECONDS: '60',
    RATE_LIMIT_MAX: '100',
    ORDER_SERVICE_URL: 'http://localhost:3004',
    ...overrides,
  };
  const fake = {
    get: <T>(k: string, d?: T): T => (env[k] as unknown as T) ?? (d as T),
    getOrThrow: (k: string): string => {
      if (env[k] === undefined) throw new Error(`missing ${k}`);
      return env[k];
    },
  };
  return new PromoConfigService(fake as unknown as ConfigService);
}
