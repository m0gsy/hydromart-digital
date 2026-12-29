import { Injectable } from '@nestjs/common';

import {
  CancelRedemptionMutation,
  CreateRewardItemData,
  RedeemMutation,
  RedemptionStatus,
  RewardItemRecord,
  RewardRedemptionRecord,
  RewardRedemptionView,
  RewardRepository,
  UpdateRewardItemData,
} from '../../application/ports/reward.repository';
import {
  InsufficientPointsError,
  RewardAlreadyCancelledError,
  RewardAlreadyUsedError,
  RewardRedemptionNotFoundError,
  RewardOutOfStockError,
} from '../../domain/errors';
import { PointsTxnType as PrismaTxnType } from '../../../prisma/generated/client';
import { PrismaService } from './prisma.service';

/**
 * Turns the redeem transaction's "no row matched" into the customer's answer.
 *
 * H-2 put a conditional predicate on the points debit; CA-3-43 put one on the stock
 * decrement. Both raise P2025, and Prisma does not say WHICH update found no row — so the
 * loser's reason is read back rather than guessed. Getting it wrong is not cosmetic: told
 * "not enough points" when the last item simply went, a customer checks a balance that is
 * fine and files a complaint about a bug that is not there.
 *
 * Only on the losing path, so the happy path pays nothing for it.
 */
async function rejectRedeemRace(
  prisma: PrismaService,
  rewardItemId: string,
  error: unknown,
): Promise<never> {
  if ((error as { code?: string })?.code !== 'P2025') throw error;
  const item = await prisma.rewardItem.findUnique({
    where: { id: rewardItemId },
    select: { stock: true },
  });
  // `stock` is nullable — null means unlimited, and an unlimited reward has no stock
  // predicate to fail, so the only thing that can have failed is the points one.
  if (item && item.stock !== null && item.stock < 1) throw new RewardOutOfStockError();
  throw new InsufficientPointsError();
}

@Injectable()
export class RewardPrismaRepository implements RewardRepository {
  constructor(private readonly prisma: PrismaService) {}

  async listActiveItems(depotId?: string): Promise<RewardItemRecord[]> {
    return this.prisma.rewardItem.findMany({
      where: { active: true, ...(depotId ? { OR: [{ depotId: null }, { depotId }] } : { depotId: null }) },
      orderBy: { pointsCost: 'asc' },
    });
  }

  async listAllItems(depotIds?: readonly string[]): Promise<RewardItemRecord[]> {
    return this.prisma.rewardItem.findMany({
      ...(depotIds ? { where: { depotId: { in: [...depotIds] } } } : {}),
      orderBy: [{ active: 'desc' }, { pointsCost: 'asc' }],
    });
  }

  async findItem(id: string): Promise<RewardItemRecord | null> {
    return this.prisma.rewardItem.findUnique({ where: { id } });
  }

  async createItem(data: CreateRewardItemData): Promise<RewardItemRecord> {
    return this.prisma.rewardItem.create({ data });
  }

  async updateItem(id: string, data: UpdateRewardItemData): Promise<RewardItemRecord> {
    return this.prisma.rewardItem.update({ where: { id }, data });
  }

  async findRedemptionByKey(
    customerId: string,
    idempotencyKey: string,
  ): Promise<RewardRedemptionRecord | null> {
    const row = await this.prisma.rewardRedemption.findUnique({
      where: { customerId_idempotencyKey: { customerId, idempotencyKey } },
    });
    return row ? this.toRecord(row) : null;
  }

  async redeem(m: RedeemMutation): Promise<RewardRedemptionRecord> {
    const [redemption] = await this.prisma
      .$transaction([
        this.prisma.rewardRedemption.create({
          data: {
            rewardItemId: m.rewardItemId,
            customerId: m.customerId,
            pointsSpent: m.pointsSpent,
            idempotencyKey: m.idempotencyKey,
            depotId: m.depotId,
          },
        }),
        // Negative ledger entry — lifetimePoints/tier untouched (spend never promotes).
        this.prisma.pointsTransaction.create({
          data: {
            accountId: m.accountId,
            customerId: m.customerId,
            type: PrismaTxnType.REDEEM,
            points: -m.pointsSpent,
            reason: m.reason,
          },
        }),
        // H-2: the debit is conditional and relative. The service's balance check is a read
        // two concurrent redemptions can both pass; this WHERE is the one they cannot. No
        // match means P2025 and the whole transaction — redemption row included — rolls back.
        this.prisma.loyaltyAccount.update({
          where: { id: m.accountId, pointsBalance: { gte: m.pointsSpent } },
          data: { pointsBalance: { decrement: m.pointsSpent } },
        }),
        ...(m.decrementStock
          ? [
              // CA-3-43: conditional and relative, exactly like the points debit above,
              // and for exactly the same reason. The service's stock check is a read two
              // concurrent redemptions can both pass; this WHERE is the one they cannot.
              // Without it the last item was redeemed twice and `stock` went to -1 — two
              // customers holding a voucher for one thing.
              this.prisma.rewardItem.update({
                where: { id: m.rewardItemId, stock: { gte: 1 } },
                data: { stock: { decrement: 1 } },
              }),
            ]
          : []),
      ])
      .catch((error: unknown) => rejectRedeemRace(this.prisma, m.rewardItemId, error))
      .catch(async (error: unknown) => {
        /*
         * The idempotency key doing what an idempotency key is for.
         *
         * The service checks `findRedemptionByKey` first, and that check is not the guard:
         * a client that retries — which is the entire reason it sends a key — can have both
         * attempts read "not redeemed" and both insert. `@@unique([customerId,
         * idempotencyKey])` is what actually stops the second redemption.
         *
         * Left raw, the loser's P2002 is a 500: the customer is told the redemption failed
         * while their points are gone and a voucher is waiting for them. Reading the
         * winner's row back is both the truth and the answer the key promised.
         */
        if ((error as { code?: string })?.code !== 'P2002') throw error;
        const won = await this.prisma.rewardRedemption.findUnique({
          where: {
            customerId_idempotencyKey: {
              customerId: m.customerId,
              idempotencyKey: m.idempotencyKey,
            },
          },
        });
        // A P2002 with nothing to read back is a different unique index, not this race.
        if (!won) throw error;
        return [won] as const;
      });
    return this.toRecord(redemption);
  }

  async listStaleActive(before: Date, take: number): Promise<RewardRedemptionRecord[]> {
    const rows = await this.prisma.rewardRedemption.findMany({
      where: { status: 'ACTIVE', createdAt: { lt: before } },
      orderBy: { createdAt: 'asc' },
      take,
    });
    return rows.map((row) => this.toRecord(row));
  }

  async findRedemption(id: string): Promise<RewardRedemptionRecord | null> {
    const row = await this.prisma.rewardRedemption.findUnique({ where: { id } });
    return row ? this.toRecord(row) : null;
  }

  async listRedemptionsByCustomer(customerId: string): Promise<RewardRedemptionView[]> {
    const rows = await this.prisma.rewardRedemption.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
      include: { reward: { select: { name: true } } },
    });
    return rows.map((row) => this.toView(row));
  }

  async listRedemptionsByStatus(
    status: RedemptionStatus,
    depotIds?: readonly string[],
  ): Promise<RewardRedemptionView[]> {
    const rows = await this.prisma.rewardRedemption.findMany({
      // Legacy rows carry no depot; they belong to whoever the customer walks up to, so
      // they stay in every depot's queue rather than in none of them.
      where: depotIds
        ? { status, OR: [{ depotId: { in: [...depotIds] } }, { depotId: null }] }
        : { status },
      // Oldest first: the customer who has been waiting longest is served first.
      orderBy: { createdAt: 'asc' },
      include: { reward: { select: { name: true } } },
    });
    return rows.map((row) => this.toView(row));
  }

  /**
   * CA-2-65: the status guard belongs in the WHERE clause, exactly as the note on `cancel`
   * eight lines below says — "the real defence against a double refund from two concurrent
   * requests". `markUsed` took `where: { id }` alone.
   *
   * The reason it matters here is physical, not financial. A redemption with no collection
   * depot appears in EVERY depot's hand-over queue on purpose (see the note on
   * `RewardService.markUsed`), so two depots really can be looking at the same row. Both
   * read ACTIVE, both wrote USED, and both were told it worked — so both handed the
   * customer a reward, and the ledger recorded one.
   *
   * `updateMany` returns a count instead of throwing, so the caller can tell the depot that
   * lost the race that somebody else already handed it over, rather than silently agreeing.
   */
  async markUsed(id: string): Promise<RewardRedemptionRecord | null> {
    const { count } = await this.prisma.rewardRedemption.updateMany({
      where: { id, status: 'ACTIVE' },
      data: { status: 'USED', usedAt: new Date() },
    });
    if (count === 0) return null;
    const row = await this.prisma.rewardRedemption.findUnique({ where: { id } });
    return row ? this.toRecord(row) : null;
  }

  /**
   * M14-03: one transaction, so a crash can never leave the redemption cancelled with
   * the points still gone (or refunded twice). The status guard in the WHERE clause is
   * the real defence against a double refund from two concurrent requests.
   */
  async cancel(m: CancelRedemptionMutation): Promise<RewardRedemptionRecord> {
    // PLP-08: the `status: 'ACTIVE'` guard below is the defence against a double refund. When it
    // is the thing that loses (a second cancel, or a hand-over in between) Prisma raises
    // P2025, which used to surface as a 500. It is a conflict the caller can state.
    const [redemption] = await this.prisma
      .$transaction([
        this.prisma.rewardRedemption.update({
          where: { id: m.redemptionId, status: 'ACTIVE' },
          data: { status: 'CANCELLED', cancelledAt: new Date() },
        }),
        // Positive ledger entry mirroring the REDEEM debit — lifetimePoints/tier stay put,
        // exactly as they did when the points were spent.
        this.prisma.pointsTransaction.create({
          data: {
            accountId: m.accountId,
            customerId: m.customerId,
            type: PrismaTxnType.REDEEM,
            points: m.pointsRefunded,
            reason: m.reason,
          },
        }),
        this.prisma.loyaltyAccount.update({
          where: { id: m.accountId },
          data: { pointsBalance: { increment: m.pointsRefunded } },
        }),
        ...(m.restoreStock
          ? [
              this.prisma.rewardItem.update({
                where: { id: m.rewardItemId },
                data: { stock: { increment: 1 } },
              }),
            ]
          : []),
      ])
      .catch(async (error: unknown) => {
        if ((error as { code?: string })?.code !== 'P2025') throw error;
        // S7: P2025 does not say which update lost; read the row back for the real state.
        const row = await this.prisma.rewardRedemption.findUnique({
          where: { id: m.redemptionId },
          select: { status: true },
        });
        if (!row) throw new RewardRedemptionNotFoundError();
        if (row.status === 'USED') throw new RewardAlreadyUsedError();
        if (row.status === 'CANCELLED') throw new RewardAlreadyCancelledError();
        throw error; // still ACTIVE: the item/account update missed, a real fault
      });
    return this.toRecord(redemption);
  }

  /** `reward` is the join handle, not part of the record — take the name and drop it. */
  private toView(
    row: Parameters<typeof this.toRecord>[0] & { reward: { name: string } },
  ): RewardRedemptionView {
    const { reward, ...rest } = row;
    return { ...this.toRecord(rest), rewardName: reward.name };
  }

  private toRecord(row: {
    id: string;
    rewardItemId: string;
    customerId: string;
    pointsSpent: number;
    status: string;
    depotId: string | null;
    usedAt: Date | null;
    cancelledAt: Date | null;
    createdAt: Date;
  }): RewardRedemptionRecord {
    return { ...row, status: row.status as RewardRedemptionRecord['status'] };
  }
}
