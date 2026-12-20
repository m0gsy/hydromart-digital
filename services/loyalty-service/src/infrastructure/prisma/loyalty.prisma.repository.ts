import { Injectable } from '@nestjs/common';

import { InvalidAdjustmentError, RewardAlreadyGrantedError } from '../../domain/errors';
import { MembershipTier } from '../../domain/membership';
import { PointsTxnType, REVERSED_BEFORE_EARN_REASON } from '../../domain/points';
import {
  AccountMutation,
  EarnMutation,
  ExpiryMutation,
  LoyaltyAccountRecord,
  ReversalMutation,
  LoyaltyRepository,
  PointsTransactionRecord,
  zeroTierCounts,
} from '../../application/ports/loyalty.repository';
import {
  MembershipTier as PrismaTier,
  PointsTxnType as PrismaTxnType,
  Prisma,
} from '../../../prisma/generated/client';
import { PrismaService } from './prisma.service';

// Prisma generates enums that are structurally distinct from the domain enums, so
// rows are typed with `string` fields and cast back to the domain enum here (infra
// layer only). Writes use the generated enum objects for input typing.
interface AccountRow {
  id: string;
  customerId: string;
  tier: string;
  pointsBalance: number;
  lifetimePoints: number;
  createdAt: Date;
  updatedAt: Date;
}

interface TxnRow {
  id: string;
  customerId: string;
  type: string;
  points: number;
  orderId: string | null;
  reason: string | null;
  uncollectedPoints: number;
  expiresAt: Date | null;
  expired: boolean;
  createdAt: Date;
}

/**
 * Turns "the WHERE matched no row" into the caller's answer (H-2).
 *
 * On these writes P2025 only ever means the `pointsBalance >= …` floor rejected a debit —
 * someone else spent the points between the service's read and this write. Left raw it
 * would surface as a 500 on an ordinary race.
 */
function rejectOnMissingRow(error: unknown): never {
  if ((error as { code?: string })?.code === 'P2025') {
    throw new InvalidAdjustmentError();
  }
  throw error;
}

/** Prisma unique-constraint violation (P2002), detected without importing the client namespace. */
function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string })?.code === 'P2002';
}

/**
 * VOID-1: one order's earn and its reversal decide one at a time.
 *
 * `@@unique([orderId, type])` cannot: an EARN and the ADJUST that undoes it are different types,
 * so two transactions can each find the other's row missing and both insert. It is an advisory
 * lock because, when the void comes first, there is no row of this order to lock, and it is keyed
 * on the order, not the account, because the two calls name their customer separately. Taken
 * FIRST and released with the transaction, so every read after it sees what the previous holder
 * committed (READ COMMITTED snapshots per statement). Same pattern as payout-service
 * `withdrawWithDebit`.
 */
function lockOrder(tx: Prisma.TransactionClient, orderId: string): Promise<number> {
  return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`loyalty-order:${orderId}`}, 0))`;
}

@Injectable()
export class LoyaltyPrismaRepository implements LoyaltyRepository {
  constructor(private readonly prisma: PrismaService) {}

  private toAccount(row: AccountRow): LoyaltyAccountRecord {
    return { ...row, tier: row.tier as MembershipTier };
  }

  private toTxn(row: TxnRow): PointsTransactionRecord {
    return { ...row, type: row.type as PointsTxnType };
  }

  async findAccount(customerId: string): Promise<LoyaltyAccountRecord | null> {
    const row = await this.prisma.loyaltyAccount.findUnique({ where: { customerId } });
    return row ? this.toAccount(row) : null;
  }

  async createAccount(customerId: string): Promise<LoyaltyAccountRecord> {
    // Two first-ever movements for one customer race here, and `customerId` is unique.
    // The loser reads back the winner's account instead of surfacing a P2002 as a 500 —
    // an account is a lazily-created container, not something a caller can conflict over.
    const row = await this.prisma.loyaltyAccount
      .upsert({ where: { customerId }, create: { customerId }, update: {} })
      .catch(async (error: unknown) => {
        if ((error as { code?: string })?.code !== 'P2002') throw error;
        return this.prisma.loyaltyAccount.findUniqueOrThrow({ where: { customerId } });
      });
    return this.toAccount(row);
  }

  async countAccounts(): Promise<number> {
    return this.prisma.loyaltyAccount.count();
  }

  async countByTier(customerIds: string[]): Promise<Record<MembershipTier, number>> {
    const counts = zeroTierCounts();
    if (customerIds.length === 0) return counts;
    const rows = await this.prisma.loyaltyAccount.groupBy({
      by: ['tier'],
      where: { customerId: { in: customerIds } },
      _count: { _all: true },
    });
    for (const row of rows) counts[row.tier as MembershipTier] = row._count._all;
    return counts;
  }

  async sumPointsBalance(customerIds: string[]): Promise<number> {
    if (customerIds.length === 0) return 0;
    const agg = await this.prisma.loyaltyAccount.aggregate({
      where: { customerId: { in: customerIds } },
      _sum: { pointsBalance: true },
    });
    return agg._sum.pointsBalance ?? 0;
  }

  async sumRedeemedSince(customerIds: string[], since: Date): Promise<number> {
    if (customerIds.length === 0) return 0;
    const agg = await this.prisma.rewardRedemption.aggregate({
      where: { customerId: { in: customerIds }, createdAt: { gte: since } },
      _sum: { pointsSpent: true },
    });
    return agg._sum.pointsSpent ?? 0;
  }

  async findEarnByOrder(orderId: string): Promise<PointsTransactionRecord | null> {
    const row = await this.prisma.pointsTransaction.findUnique({
      where: { orderId_type: { orderId, type: PrismaTxnType.EARN } },
    });
    return row ? this.toTxn(row) : null;
  }

  /**
   * Points for a completed order.
   *
   * The service checks `findEarnByOrder` first, and that check is not the guard: two
   * pushes of the same completion both find nothing and both insert. `@@unique([orderId,
   * type])` is what actually stops the second credit — and payout-service already wrote
   * down what happens when only the index stops it:
   *
   *   without this catch it stopped it by throwing a 500 at whoever lost, which reads as
   *   a broken payout rather than a duplicate that was correctly refused
   *
   * The same sentence applies here and the catch did not. Order completion is pushed
   * at-least-once, so the loser is not an edge case; it is the retry doing its job. The
   * winner's credit IS the intended outcome, so the loser reads the account back and
   * reports it, which is exactly what `alreadyEarned` already means one layer up.
   *
   * VOID-1: the earn takes the order lock and looks for the order's reversal inside the same
   * transaction as its write. A void that got here first left a zero-point tombstone, and
   * crediting the sale after that would keep the points of a sale that was undone; null means
   * "refused, nothing written". The same lock is why a void arriving at the same moment either
   * sees this EARN and takes it back, or is seen here first.
   */
  async recordEarn(m: EarnMutation): Promise<LoyaltyAccountRecord | null> {
    return this.prisma
      .$transaction(async (tx) => {
        await lockOrder(tx, m.orderId);
        const reversed = await tx.pointsTransaction.findUnique({
          where: { orderId_type: { orderId: m.orderId, type: PrismaTxnType.ADJUST } },
          select: { id: true },
        });
        if (reversed) return null;
        await tx.pointsTransaction.create({
          data: {
            accountId: m.accountId,
            customerId: m.customerId,
            type: PrismaTxnType.EARN,
            points: m.points,
            orderId: m.orderId,
            reason: m.reason,
            expiresAt: m.expiresAt,
          },
        });
        const account = await tx.loyaltyAccount.update({
          where: { id: m.accountId },
          data: {
            pointsBalance: { increment: m.points },
            lifetimePoints: { increment: m.lifetimeDelta },
          },
        });
        return this.toAccount(account);
      })
      .catch(async (error: unknown) => {
        if (!isUniqueViolation(error)) throw error;
        /*
         * Returned without reading the row back, unlike the other three places this repo
         * answers a unique violation with its outcome — and that is safe for exactly one
         * reason: `PointsTransaction` carries a single unique index, `[orderId, type]`. A
         * violation in this transaction can therefore only be this race.
         *
         * `prisma-repositories.spec.ts` pins that invariant against the schema file, so the
         * day a second index is added this stops being true, the test goes red, and whoever
         * added it reads this comment instead of shipping a silent "you earned points".
         */
        // Nothing was written by this call — the whole transaction rolled back — so the
        // account as it stands is the winner's, points included.
        return this.toAccount(
          await this.prisma.loyaltyAccount.findUniqueOrThrow({ where: { id: m.accountId } }),
        );
      });
  }

  async recordAdjustment(
    m: AccountMutation & { type: PointsTxnType },
  ): Promise<LoyaltyAccountRecord> {
    // P2025 here means the balance floor in the WHERE below rejected the debit — someone
    // else spent the points between the service's read and this write. It is the caller's
    // answer, not a server fault, so it must not surface as a 500.
    const [, account] = await this.prisma
      .$transaction([
        this.prisma.pointsTransaction.create({
          data: {
            accountId: m.accountId,
            customerId: m.customerId,
            type: PrismaTxnType[m.type],
            points: m.points,
            reason: m.reason,
            createdBy: m.createdBy ?? null,
            idempotencyKey: m.idempotencyKey ?? null,
          },
        }),
        // The balance floor lives in the WHERE clause: a debit that the account cannot cover
        // matches no row, Prisma raises P2025, and the whole transaction — ledger entry
        // included — rolls back. A pre-read cannot do this; two of them both saw enough.
        this.prisma.loyaltyAccount.update({
          where:
            m.points < 0
              ? { id: m.accountId, pointsBalance: { gte: -m.points } }
              : { id: m.accountId },
          data: {
            pointsBalance: { increment: m.points },
            lifetimePoints: { increment: m.lifetimeDelta },
          },
        }),
      ])
      .catch((error: unknown) => {
        // The (customer, key) pair is already in the ledger: this grant happened before.
        if (m.idempotencyKey && isUniqueViolation(error)) throw new RewardAlreadyGrantedError();
        return rejectOnMissingRow(error);
      });
    return this.toAccount(account);
  }

  async setTier(accountId: string, tier: MembershipTier): Promise<LoyaltyAccountRecord> {
    const account = await this.prisma.loyaltyAccount.update({
      where: { id: accountId },
      data: { tier: tier as PrismaTier },
    });
    return this.toAccount(account);
  }

  async listTransactions(
    customerId: string,
    page: number,
    limit: number,
  ): Promise<{ items: PointsTransactionRecord[]; total: number }> {
    // VOID-1: the zero-point row an order leaves when it was reversed before it earned is
    // bookkeeping, not something the customer was given or lost; listed, it would read as a
    // line of "0 poin" against an order. Matched by shape, never by its note — erasing a
    // customer (UU PDP) blanks every note, and the row must stay hidden after that.
    const where: Prisma.PointsTransactionWhereInput = {
      customerId,
      NOT: { type: PrismaTxnType.ADJUST, orderId: { not: null }, points: 0 },
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.pointsTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.pointsTransaction.count({ where }),
    ]);
    return { items: rows.map((r) => this.toTxn(r)), total };
  }

  async findExpiringLots(from: Date, to: Date, limit: number): Promise<PointsTransactionRecord[]> {
    const rows = await this.prisma.pointsTransaction.findMany({
      where: { type: PrismaTxnType.EARN, expired: false, expiresAt: { gt: from, lte: to } },
      orderBy: { expiresAt: 'asc' },
      take: limit,
    });
    return rows.map((r) => this.toTxn(r));
  }

  async findExpirableLots(now: Date, limit: number): Promise<PointsTransactionRecord[]> {
    const rows = await this.prisma.pointsTransaction.findMany({
      where: { type: PrismaTxnType.EARN, expired: false, expiresAt: { lte: now } },
      orderBy: { expiresAt: 'asc' },
      take: limit,
    });
    return rows.map((r) => this.toTxn(r));
  }

  async recordReversal(m: ReversalMutation): Promise<LoyaltyAccountRecord> {
    /*
     * LOY-6/LOY-7. The ledger row carries the order and `@@unique([orderId, type])` is what
     * makes the void idempotent: a retry collides instead of debiting twice. The balance
     * uses GREATEST rather than the `gte` floor `recordAdjustment` uses — a customer who
     * already spent the points still owes the reversal, and refusing would leave a voided
     * sale's points in circulation forever. Lifetime comes back too (floored at zero), so
     * the sale stops counting towards a tier it no longer supports.
     *
     * VOID-1: what the order earned is read HERE, under the order lock, not taken from the
     * caller — the award is an outbox delivery and may land between the service's look and this
     * write, and a void that acted on a stale "nothing earned" would leave that award's points
     * standing. With no EARN yet the void leaves a zero-point tombstone on the same ADJUST
     * slot, so the one-row-per-order index also makes a replayed void a no-op, and
     * `recordEarn` refuses the award when it does arrive. A tombstone touches no account column:
     * no balance, no lifetime, no tier.
     */
    let accountId = m.accountId;
    try {
      accountId = await this.prisma.$transaction(async (tx) => {
        await lockOrder(tx, m.orderId);
        const earn = await tx.pointsTransaction.findUnique({
          where: { orderId_type: { orderId: m.orderId, type: PrismaTxnType.EARN } },
        });
        if (!earn) {
          await tx.pointsTransaction.create({
            data: {
              accountId: m.accountId,
              customerId: m.customerId,
              type: PrismaTxnType.ADJUST,
              orderId: m.orderId,
              points: 0,
              reason: REVERSED_BEFORE_EARN_REASON,
            },
          });
          return m.accountId;
        }
        // LOY-7: the account and customer come off the EARN row, whatever the caller named.
        await tx.pointsTransaction.create({
          data: {
            accountId: earn.accountId,
            customerId: earn.customerId,
            type: PrismaTxnType.ADJUST,
            orderId: m.orderId,
            points: -earn.points,
            reason: m.reason,
          },
        });
        // S3: close the sale's EARN lot so the expiry sweep cannot debit it a second time.
        await tx.pointsTransaction.updateMany({
          where: { orderId: m.orderId, type: PrismaTxnType.EARN, expired: false },
          data: { expired: true },
        });
        await tx.$executeRaw`
          UPDATE "loyalty_accounts"
             SET "pointsBalance" = GREATEST(0, "pointsBalance" - ${earn.points}),
                 "lifetimePoints" = GREATEST(0, "lifetimePoints" - ${earn.points}),
                 "updatedAt" = NOW()
           WHERE "id" = ${earn.accountId}
        `;
        return earn.accountId;
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) {
        throw error;
      }
      // Already reversed. The account as it stands IS the answer the caller wanted.
    }
    const account = await this.prisma.loyaltyAccount.findUniqueOrThrow({
      where: { id: accountId },
    });
    return this.toAccount(account);
  }

  async reverseReward(customerId: string, idempotencyKey: string): Promise<{ account: LoyaltyAccountRecord; uncollected: number }> {
    const account = await this.createAccount(customerId);
    const reversalKey = `void:${idempotencyKey}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.prisma.$transaction(async (tx) => {
          // Serialize against redemption and grant updates to keep the deducted amount exact.
          const [locked] = await tx.$queryRaw<Array<{ pointsBalance: number; lifetimePoints: number }>>`
            SELECT "pointsBalance", "lifetimePoints" FROM "loyalty_accounts"
            WHERE "id" = ${account.id} FOR UPDATE
          `;
          const existing = await tx.pointsTransaction.findUnique({
            where: { customerId_idempotencyKey: { customerId, idempotencyKey: reversalKey } },
          });
          if (existing) {
            const current = await tx.loyaltyAccount.findUniqueOrThrow({ where: { id: account.id } });
            return { account: this.toAccount(current), uncollected: existing.uncollectedPoints };
          }
          const grant = await tx.pointsTransaction.findUnique({
            where: { customerId_idempotencyKey: { customerId, idempotencyKey } },
          });
          if (!grant || grant.type !== PrismaTxnType.REWARD) {
            // A zero-point tombstone blocks a grant that arrives after the void.
            if (!grant) await tx.pointsTransaction.create({
              data: { accountId: account.id, customerId, type: PrismaTxnType.ADJUST, points: 0,
                idempotencyKey, reason: 'Voided referral before reward landed' },
            });
            const current = await tx.loyaltyAccount.findUniqueOrThrow({ where: { id: account.id } });
            return { account: this.toAccount(current), uncollected: 0 };
          }
          const deducted = Math.min(Math.max(0, locked.pointsBalance), grant.points);
          const uncollected = grant.points - deducted;
          await tx.pointsTransaction.create({
            data: { accountId: account.id, customerId, type: PrismaTxnType.ADJUST,
              points: -deducted, idempotencyKey: reversalKey, uncollectedPoints: uncollected,
              reason: `Referral void; source=${idempotencyKey}` },
          });
          await tx.$executeRaw`
            UPDATE "loyalty_accounts" SET "pointsBalance" = "pointsBalance" - ${deducted},
              "lifetimePoints" = GREATEST(0, "lifetimePoints" - ${grant.points}), "updatedAt" = NOW()
            WHERE "id" = ${account.id}
          `;
          const current = await tx.loyaltyAccount.findUniqueOrThrow({ where: { id: account.id } });
          return { account: this.toAccount(current), uncollected };
        });
      } catch (error) {
        if (attempt === 2 || !['P2002', 'P2034'].includes((error as { code?: string }).code ?? '')) throw error;
      }
    }
    throw new Error('Referral reversal retry exhausted');
  }

  async scrubReasons(customerId: string): Promise<number> {
    const { count } = await this.prisma.pointsTransaction.updateMany({
      where: { customerId, reason: { not: null } },
      data: { reason: null },
    });
    return count;
  }

  async markLotExpired(lotId: string): Promise<void> {
    await this.prisma.pointsTransaction.updateMany({
      where: { id: lotId, expired: false },
      data: { expired: true },
    });
  }

  async recordExpiry(m: ExpiryMutation): Promise<boolean> {
    // LOY-8: claim the lot first and only debit if this sweep won it. `update` by id
    // succeeded unconditionally, so two overlapping sweeps both wrote an EXPIRE row.
    //
    // PLP-06: and the claim is INSIDE the same transaction as the debit. It used to be a
    // separate statement before it, so a failure between the two left the lot marked expired
    // with no EXPIRE row and no debit, and no later sweep would ever look at that lot again.
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.pointsTransaction.updateMany({
        where: { id: m.lotId, expired: false },
        data: { expired: true },
      });
      if (count === 0) return false;
      await tx.pointsTransaction.create({
        data: {
          accountId: m.accountId,
          customerId: m.customerId,
          type: PrismaTxnType.EXPIRE,
          points: -m.points,
          reason: 'Points expired',
        },
      });
      // GREATEST, not a pre-read clamp: the sweep runs against whatever the balance is at
      // the moment it lands, and an expired lot larger than the remaining balance must
      // empty the account, not drive it negative.
      await tx.$executeRaw`
        UPDATE "loyalty_accounts"
           SET "pointsBalance" = GREATEST(0, "pointsBalance" - ${m.points}),
               "updatedAt" = NOW()
         WHERE "id" = ${m.accountId}
      `;
      return true;
    });
  }
}
