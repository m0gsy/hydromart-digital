import { randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import { SettingRow, SettingsCache } from '@hydromart/platform';

import { LoyaltyConfigService } from '../../src/config/loyalty-config.service';
import {
  InsufficientPointsError,
  InvalidAdjustmentError,
  RewardAlreadyGrantedError,
} from '../../src/domain/errors';
import { MembershipTier } from '../../src/domain/membership';
import { PointsTxnType, REVERSED_BEFORE_EARN_REASON } from '../../src/domain/points';
import { CustomerDirectory } from '../../src/application/ports/customer-directory.port';
import { SettingsRepository } from '../../src/application/ports/settings.repository';
import {
  AccountMutation,
  EarnMutation,
  ExpiryMutation,
  ReversalMutation,
  LoyaltyAccountRecord,
  LoyaltyRepository,
  PointsTransactionRecord,
  zeroTierCounts,
} from '../../src/application/ports/loyalty.repository';
import {
  CancelRedemptionMutation,
  RedeemMutation,
  RedemptionStatus,
  RewardItemRecord,
  RewardRedemptionRecord,
  RewardRedemptionView,
  RewardRepository,
  CreateRewardItemData,
  UpdateRewardItemData,
} from '../../src/application/ports/reward.repository';

let seq = 0;
const nextDate = (): Date => new Date(1_800_000_000_000 + (seq += 1) * 1000);

export class InMemoryLoyaltyRepository implements LoyaltyRepository {
  accounts: LoyaltyAccountRecord[] = [];
  txns: PointsTransactionRecord[] = [];
  private keys = new Set<string>();
  private keyedRewards = new Map<string, number>();
  private reversalShortfalls = new Map<string, number>();

  async findAccount(customerId: string): Promise<LoyaltyAccountRecord | null> {
    const a = this.accounts.find((x) => x.customerId === customerId);
    return a ? { ...a } : null;
  }

  async countAccounts(): Promise<number> {
    return this.accounts.length;
  }

  async countByTier(customerIds: string[]): Promise<Record<MembershipTier, number>> {
    const counts = zeroTierCounts();
    if (customerIds.length === 0) return counts;
    const set = new Set(customerIds);
    for (const a of this.accounts) if (set.has(a.customerId)) counts[a.tier] += 1;
    return counts;
  }

  async sumPointsBalance(customerIds: string[]): Promise<number> {
    if (customerIds.length === 0) return 0;
    const set = new Set(customerIds);
    return this.accounts
      .filter((a) => set.has(a.customerId))
      .reduce((sum, a) => sum + a.pointsBalance, 0);
  }

  async sumRedeemedSince(customerIds: string[], since: Date): Promise<number> {
    if (customerIds.length === 0) return 0;
    const set = new Set(customerIds);
    // Mirrors Prisma summing RewardRedemption.pointsSpent: redemptions land as negative
    // REDEEM ledger entries (see InMemoryRewardRepository), so sum their magnitude.
    return this.txns
      .filter(
        (t) => t.type === PointsTxnType.REDEEM && set.has(t.customerId) && t.createdAt >= since,
      )
      .reduce((sum, t) => sum + Math.abs(t.points), 0);
  }

  async createAccount(customerId: string): Promise<LoyaltyAccountRecord> {
    // customerId is unique in the schema — a second create for the same customer returns
    // the existing account rather than a second one, exactly as the upsert does.
    const existing = this.accounts.find((x) => x.customerId === customerId);
    if (existing) return { ...existing };
    const now = nextDate();
    const a: LoyaltyAccountRecord = {
      id: randomUUID(),
      customerId,
      tier: MembershipTier.REGULAR,
      pointsBalance: 0,
      lifetimePoints: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.accounts.push(a);
    return { ...a };
  }

  async findEarnByOrder(orderId: string): Promise<PointsTransactionRecord | null> {
    const t = this.txns.find((x) => x.orderId === orderId && x.type === PointsTxnType.EARN);
    return t ? { ...t } : null;
  }

  private applyToAccount(m: AccountMutation): LoyaltyAccountRecord {
    const acc = this.accounts.find((x) => x.id === m.accountId)!;
    // Deltas, and the debit floor, exactly as the database applies them (H-2) — a fake
    // that assigned an absolute would let the lost-update test pass against the bug.
    if (m.points < 0 && acc.pointsBalance < -m.points) {
      throw new InvalidAdjustmentError();
    }
    acc.pointsBalance += m.points;
    acc.lifetimePoints += m.lifetimeDelta;
    acc.updatedAt = nextDate();
    return { ...acc };
  }

  async setTier(accountId: string, tier: MembershipTier): Promise<LoyaltyAccountRecord> {
    const acc = this.accounts.find((x) => x.id === accountId)!;
    acc.tier = tier;
    acc.updatedAt = nextDate();
    return { ...acc };
  }

  async recordEarn(m: EarnMutation): Promise<LoyaltyAccountRecord | null> {
    // VOID-1: what the real repository decides under the order lock — an order that already
    // has its reversal (or the tombstone standing in for one) earns nothing.
    if (this.txns.some((t) => t.orderId === m.orderId && t.type === PointsTxnType.ADJUST)) {
      return null;
    }
    this.txns.push({
      id: randomUUID(),
      customerId: m.customerId,
      type: PointsTxnType.EARN,
      points: m.points,
      orderId: m.orderId,
      reason: m.reason,
      expiresAt: m.expiresAt,
      expired: false,
      createdAt: nextDate(),
    });
    return this.applyToAccount(m);
  }

  async recordAdjustment(
    m: AccountMutation & { type: PointsTxnType },
  ): Promise<LoyaltyAccountRecord> {
    if (
      m.idempotencyKey &&
      this.keys.has(`${m.customerId}\u0000${m.idempotencyKey}`)
    ) {
      throw new RewardAlreadyGrantedError();
    }
    if (m.idempotencyKey) {
      const key = `${m.customerId}\u0000${m.idempotencyKey}`;
      this.keys.add(key);
      if (m.type === PointsTxnType.REWARD) this.keyedRewards.set(key, m.points);
    }
    this.txns.push({
      id: randomUUID(),
      customerId: m.customerId,
      type: m.type,
      points: m.points,
      orderId: null,
      reason: m.reason,
      expiresAt: null,
      expired: false,
      createdAt: nextDate(),
    });
    return this.applyToAccount(m);
  }

  async listTransactions(
    customerId: string,
    page: number,
    limit: number,
  ): Promise<{ items: PointsTransactionRecord[]; total: number }> {
    // VOID-1: the where-clause of the real query — a customer's history leaves out the
    // zero-point row an order leaves when it was reversed before it earned.
    const all = this.txns
      .filter(
        (t) =>
          t.customerId === customerId &&
          !(t.type === PointsTxnType.ADJUST && t.orderId !== null && t.points === 0),
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const start = (page - 1) * limit;
    return { items: all.slice(start, start + limit).map((t) => ({ ...t })), total: all.length };
  }

  async findExpiringLots(from: Date, to: Date, limit: number): Promise<PointsTransactionRecord[]> {
    return this.txns
      .filter(
        (t) =>
          t.type === PointsTxnType.EARN && !t.expired && t.expiresAt !== null && t.expiresAt > from && t.expiresAt <= to,
      )
      .sort((a, b) => a.expiresAt!.getTime() - b.expiresAt!.getTime())
      .slice(0, limit)
      .map((t) => ({ ...t }));
  }

  async findExpirableLots(now: Date, limit: number): Promise<PointsTransactionRecord[]> {
    return this.txns
      .filter(
        (t) =>
          t.type === PointsTxnType.EARN && !t.expired && t.expiresAt !== null && t.expiresAt <= now,
      )
      .sort((a, b) => a.expiresAt!.getTime() - b.expiresAt!.getTime())
      .slice(0, limit)
      .map((t) => ({ ...t }));
  }

  /**
   * LOY-6/LOY-7: one reversal per order, balance floored, lifetime handed back. VOID-1: what the
   * order earned is read here, as the real repository reads it under the order lock, and an order
   * with no EARN yet gets the zero-point tombstone and no account change at all.
   */
  async recordReversal(m: ReversalMutation): Promise<LoyaltyAccountRecord> {
    const earn = this.txns.find((t) => t.orderId === m.orderId && t.type === PointsTxnType.EARN);
    const acc = earn
      ? this.accounts.find((x) => x.customerId === earn.customerId)!
      : this.accounts.find((x) => x.id === m.accountId)!;
    const already = this.txns.some((t) => t.orderId === m.orderId && t.type === PointsTxnType.ADJUST);
    if (already) return { ...acc };
    this.txns.push({
      id: randomUUID(),
      customerId: earn?.customerId ?? m.customerId,
      type: PointsTxnType.ADJUST,
      points: earn ? -earn.points : 0,
      orderId: m.orderId,
      reason: earn ? m.reason : REVERSED_BEFORE_EARN_REASON,
      expiresAt: null,
      expired: false,
      createdAt: nextDate(),
    });
    if (!earn) return { ...acc };
    acc.pointsBalance = Math.max(0, acc.pointsBalance - earn.points);
    acc.lifetimePoints = Math.max(0, acc.lifetimePoints - earn.points);
    acc.updatedAt = nextDate();
    return { ...acc };
  }

  async reverseReward(customerId: string, idempotencyKey: string): Promise<{ account: LoyaltyAccountRecord; uncollected: number }> {
    const created = await this.createAccount(customerId);
    const acc = this.accounts.find((x) => x.id === created.id)!;
    const key = `${customerId}\u0000${idempotencyKey}`;
    const reversalKey = `${customerId}\u0000void:${idempotencyKey}`;
    if (this.keys.has(reversalKey)) return { account: { ...acc },
      uncollected: this.reversalShortfalls.get(reversalKey) ?? 0 };
    const granted = this.keyedRewards.get(key);
    if (granted === undefined) {
      this.keys.add(key);
      this.txns.push({ id: randomUUID(), customerId, type: PointsTxnType.ADJUST, points: 0,
        orderId: null, reason: 'Voided referral before reward landed', expiresAt: null,
        expired: false, createdAt: nextDate() });
      return { account: { ...acc }, uncollected: 0 };
    }
    const deducted = Math.min(acc.pointsBalance, granted);
    const uncollected = granted - deducted;
    this.keys.add(reversalKey);
    this.reversalShortfalls.set(reversalKey, uncollected);
    this.txns.push({ id: randomUUID(), customerId, type: PointsTxnType.ADJUST, points: -deducted,
      orderId: null, reason: `Referral void; source=${idempotencyKey}`, uncollectedPoints: uncollected,
      expiresAt: null, expired: false, createdAt: nextDate() });
    acc.pointsBalance -= deducted;
    acc.lifetimePoints = Math.max(0, acc.lifetimePoints - granted);
    return { account: { ...acc }, uncollected };
  }

  /** LOY-10: the points stay; the free text beside them does not. */
  async scrubReasons(customerId: string): Promise<number> {
    const rows = this.txns.filter((t) => t.customerId === customerId && t.reason !== null);
    for (const row of rows) row.reason = null;
    return rows.length;
  }

  async markLotExpired(lotId: string): Promise<void> {
    const lot = this.txns.find((t) => t.id === lotId);
    if (lot) lot.expired = true;
  }

  /** LOY-8: the claim is conditional — a lot another sweep already took returns false. */
  async recordExpiry(m: ExpiryMutation): Promise<boolean> {
    const lot = this.txns.find((t) => t.id === m.lotId)!;
    if (lot.expired) return false;
    lot.expired = true;
    this.txns.push({
      id: randomUUID(),
      customerId: m.customerId,
      type: PointsTxnType.EXPIRE,
      points: -m.points,
      orderId: null,
      reason: 'Points expired',
      expiresAt: null,
      expired: false,
      createdAt: nextDate(),
    });
    const acc = this.accounts.find((x) => x.id === m.accountId)!;
    acc.pointsBalance = Math.max(0, acc.pointsBalance - m.points);
    acc.updatedAt = nextDate();
    return true;
  }
}

export class InMemoryRewardRepository implements RewardRepository {
  items: RewardItemRecord[] = [];
  redemptions: RewardRedemptionRecord[] = [];

  // Shares the loyalty repo so a redeem applies the balance debit + REDEEM ledger
  // entry atomically alongside the loyalty account, mirroring the Prisma $transaction.
  constructor(private readonly loyalty: InMemoryLoyaltyRepository) {}

  seedItem(item: Partial<RewardItemRecord> & { id: string; pointsCost: number }): RewardItemRecord {
    const full: RewardItemRecord = {
      name: 'Reward',
      unit: 'unit',
      imageUrl: null,
      active: true,
      stock: null,
      depotId: null,
      // CA-2-53: the version a form edits against; a fake without it cannot tell a stale
      // save from a fresh one.
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      ...item,
    };
    this.items.push(full);
    return full;
  }

  async listActiveItems(depotId?: string): Promise<RewardItemRecord[]> {
    return this.items.filter((i) => i.active && (!i.depotId || i.depotId === depotId)).map((i) => ({ ...i }));
  }

  async listAllItems(depotIds?: readonly string[]): Promise<RewardItemRecord[]> {
    return this.items.filter((i) => !depotIds || (i.depotId && depotIds.includes(i.depotId))).map((i) => ({ ...i }));
  }

  async findItem(id: string): Promise<RewardItemRecord | null> {
    const i = this.items.find((x) => x.id === id);
    return i ? { ...i } : null;
  }

  async createItem(data: CreateRewardItemData): Promise<RewardItemRecord> {
    const item: RewardItemRecord = {
      id: randomUUID(),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      ...data,
    };
    this.items.push(item);
    return { ...item };
  }

  async updateItem(id: string, data: UpdateRewardItemData): Promise<RewardItemRecord> {
    const i = this.items.find((x) => x.id === id)!;
    // CA-2-53: the stored row moves on every write, the way @updatedAt does.
    Object.assign(i, data, { updatedAt: new Date(i.updatedAt.getTime() + 1000) });
    return { ...i };
  }

  async findRedemptionByKey(
    customerId: string,
    idempotencyKey: string,
  ): Promise<RewardRedemptionRecord | null> {
    const r = this.redemptions.find(
      (x) =>
        x.customerId === customerId &&
        (x as { idempotencyKey?: string }).idempotencyKey === idempotencyKey,
    );
    return r ? { ...r } : null;
  }

  async redeem(m: RedeemMutation): Promise<RewardRedemptionRecord> {
    const account = this.loyalty.accounts.find((x) => x.id === m.accountId)!;
    // The conditional debit the real repository does in its WHERE clause. Checked before
    // anything is written, because there the whole transaction rolls back together.
    if (account.pointsBalance < m.pointsSpent) throw new InsufficientPointsError();
    const redemption: RewardRedemptionRecord & { idempotencyKey: string } = {
      id: randomUUID(),
      rewardItemId: m.rewardItemId,
      customerId: m.customerId,
      pointsSpent: m.pointsSpent,
      idempotencyKey: m.idempotencyKey,
      depotId: m.depotId,
      status: 'ACTIVE',
      usedAt: null,
      cancelledAt: null,
      createdAt: nextDate(),
    };
    this.redemptions.push(redemption);
    // Mirror the atomic write: negative REDEEM ledger entry + balance debit,
    // lifetimePoints untouched.
    this.loyalty.txns.push({
      id: randomUUID(),
      customerId: m.customerId,
      type: PointsTxnType.REDEEM,
      points: -m.pointsSpent,
      orderId: null,
      reason: m.reason,
      expiresAt: null,
      expired: false,
      createdAt: nextDate(),
    });
    account.pointsBalance -= m.pointsSpent;
    account.updatedAt = nextDate();
    if (m.decrementStock) {
      const item = this.items.find((x) => x.id === m.rewardItemId)!;
      item.stock = (item.stock ?? 0) - 1;
    }
    return { ...redemption };
  }

  async findRedemption(id: string): Promise<RewardRedemptionRecord | null> {
    const r = this.redemptions.find((x) => x.id === id);
    return r ? { ...r } : null;
  }

  async listRedemptionsByCustomer(customerId: string): Promise<RewardRedemptionView[]> {
    return this.redemptions
      .filter((r) => r.customerId === customerId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((r) => this.toView(r));
  }

  async listRedemptionsByStatus(
    status: RedemptionStatus,
    depotIds?: readonly string[],
  ): Promise<RewardRedemptionView[]> {
    return (
      this.redemptions
        // Mirrors the Prisma filter: a depot's own rows plus the legacy depot-less ones.
        .filter(
          (r) =>
            r.status === status &&
            (!depotIds || r.depotId === null || depotIds.includes(r.depotId)),
        )
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .map((r) => this.toView(r))
    );
  }

  /** Mirrors the Prisma join: the item label travels with the row. */
  private toView(r: RewardRedemptionRecord): RewardRedemptionView {
    const item = this.items.find((x) => x.id === r.rewardItemId);
    return { ...r, rewardName: item?.name ?? 'Reward' };
  }

  /**
   * CA-2-65: mirrors the Prisma conditional update — null when the row was NOT still
   * ACTIVE, because somebody else handed the reward over first. A fake that always
   * succeeded would let the two-depot race pass here and fail only in production.
   */
  async markUsed(id: string): Promise<RewardRedemptionRecord | null> {
    const r = this.redemptions.find((x) => x.id === id);
    if (!r || r.status !== 'ACTIVE') return null;
    r.status = 'USED';
    r.usedAt = nextDate();
    return { ...r };
  }

  /** PLP-09: ACTIVE rows older than the cutoff, oldest first, at most `take`. */
  async listStaleActive(before: Date, take: number): Promise<RewardRedemptionRecord[]> {
    return this.redemptions
      .filter((r) => r.status === 'ACTIVE' && r.createdAt < before)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, take)
      .map((r) => ({ ...r }));
  }

  /** Mirrors the Prisma transaction: status flip + points credit + stock restore. */
  async cancel(m: CancelRedemptionMutation): Promise<RewardRedemptionRecord> {
    const r = this.redemptions.find((x) => x.id === m.redemptionId)!;
    r.status = 'CANCELLED';
    r.cancelledAt = nextDate();
    this.loyalty.txns.push({
      id: randomUUID(),
      customerId: m.customerId,
      type: PointsTxnType.REDEEM,
      points: m.pointsRefunded,
      orderId: null,
      reason: m.reason,
      expiresAt: null,
      expired: false,
      createdAt: nextDate(),
    });
    const acc = this.loyalty.accounts.find((x) => x.id === m.accountId)!;
    acc.pointsBalance += m.pointsRefunded;
    acc.updatedAt = nextDate();
    if (m.restoreStock) {
      const item = this.items.find((x) => x.id === m.rewardItemId)!;
      item.stock = (item.stock ?? 0) + 1;
    }
    return { ...r };
  }
}

export class InMemoryCustomerDirectory implements CustomerDirectory {
  /** `byDepot` answers per depot when given; otherwise every depot answers `ids`. */
  constructor(
    public ids: string[] = [],
    public byDepot?: Record<string, string[]>,
  ) {}
  async customerIdsForDepot(depotId: string): Promise<string[]> {
    return [...(this.byDepot ? (this.byDepot[depotId] ?? []) : this.ids)];
  }
}

/**
 * Config over a settings cache preloaded with `rows`. Async because the cache reads its
 * source once at build time; with no rows every getter falls through to the env value
 * above, matching today's (pre-settings-cache) behavior exactly.
 */
export async function buildTestConfigWithSettings(
  rows: SettingRow[],
  overrides: Record<string, string> = {},
): Promise<LoyaltyConfigService> {
  const cache = new SettingsCache({ loadAll: async () => rows });
  await cache.refresh();
  return withCache(cache, overrides);
}

export function buildTestConfig(overrides: Record<string, string> = {}): LoyaltyConfigService {
  return withCache(new SettingsCache({ loadAll: async () => [] }), overrides);
}

function withCache(cache: SettingsCache, overrides: Record<string, string>): LoyaltyConfigService {
  const env: Record<string, string> = {
    NODE_ENV: 'test',
    LOYALTY_SERVICE_PORT: '3009',
    LOYALTY_DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=public',
    JWT_ACCESS_SECRET: 'test-access-secret-that-is-long-enough-01',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
    RATE_LIMIT_TTL_SECONDS: '60',
    RATE_LIMIT_MAX: '100',
    LOYALTY_EARN_RATE_RUPIAH: '1000',
    LOYALTY_POINT_EXPIRY_MONTHS: '12',
    // LOY-2: ceiling on one manual correction; mirrors env.validation's default.
    LOYALTY_ADJUST_MAX_POINTS: '1000',
    // PAR-01: '0', mirroring production. A test env that silently enables a switch the
    // release ships disabled would prove the sweep works in a configuration nobody runs.
    // The expiry tests turn it on explicitly, which is also what documents the switch.
    LOYALTY_POINT_EXPIRY_SWEEP_ENABLED: '0',
    ...overrides,
  };
  const fake = {
    get: <T>(k: string, d?: T): T => (env[k] as unknown as T) ?? (d as T),
    getOrThrow: (k: string): string => {
      if (env[k] === undefined) throw new Error(`missing ${k}`);
      return env[k];
    },
  };
  return new LoyaltyConfigService(fake as unknown as ConfigService, cache);
}

export class InMemorySettingsRepository implements SettingsRepository {
  rows: (SettingRow & { updatedBy: string })[] = [];

  async loadAll(): Promise<SettingRow[]> {
    return this.rows.map(({ scope, depotId, key, value }) => ({ scope, depotId, key, value }));
  }
  async upsert(row: SettingRow & { updatedBy: string }): Promise<void> {
    const i = this.rows.findIndex(
      (r) => r.scope === row.scope && r.depotId === row.depotId && r.key === row.key,
    );
    if (i >= 0) this.rows[i] = row;
    else this.rows.push(row);
  }
  async remove(scope: 'GLOBAL' | 'DEPOT', depotId: string | null, key: string): Promise<void> {
    const i = this.rows.findIndex(
      (r) => r.scope === scope && r.depotId === depotId && r.key === key,
    );
    if (i >= 0) this.rows.splice(i, 1);
  }
}
