import { Inject, Injectable } from '@nestjs/common';
import { assertFresh, AuthenticatedUser, assertDepotAccess } from '@hydromart/platform';

import {
  InsufficientPointsError,
  RewardAlreadyCancelledError,
  RewardAlreadyHandedOverError,
  RewardAlreadyUsedError,
  RewardItemNotFoundError,
  RewardOutOfStockError,
  RewardRedemptionNotFoundError,
} from '../../domain/errors';
import {
  CreateRewardItemData,
  RewardItemRecord,
  RewardRedemptionRecord,
  RewardRedemptionView,
  RewardRepository,
  UpdateRewardItemData,
} from '../ports/reward.repository';
import { LOYALTY_TOKENS } from '../tokens';
import { LoyaltyService } from './loyalty.service';

export interface RedeemResult {
  redemption: RewardRedemptionRecord;
  /** Balance after the debit (unchanged on an idempotent replay). */
  pointsBalance: number;
}

/** Points-redeem catalog (FR-015): browse rewards and spend points for them. */
@Injectable()
export class RewardService {
  constructor(
    @Inject(LOYALTY_TOKENS.RewardRepository) private readonly rewards: RewardRepository,
    private readonly loyalty: LoyaltyService,
  ) {}

  /** What can be redeemed: the rewards any depot gives, plus those of the depot named. */
  listCatalog(depotId?: string): Promise<RewardItemRecord[]> {
    return this.rewards.listActiveItems(depotId);
  }

  /** Catalogue management list — retired items included so they can be brought back. */
  listAll(depotIds?: readonly string[]): Promise<RewardItemRecord[]> {
    return this.rewards.listAllItems(depotIds);
  }

  async getItem(id: string): Promise<RewardItemRecord> {
    const item = await this.rewards.findItem(id);
    if (!item) throw new RewardItemNotFoundError();
    return item;
  }

  createItem(data: CreateRewardItemData): Promise<RewardItemRecord> {
    return this.rewards.createItem(data);
  }

  /**
   * Edit price/stock/label, or retire the item with `active: false`.
   *
   * CA-2-53: refused when the caller's copy is older than the stored item — the points
   * price on this row is what a customer pays.
   */
  async updateItem(
    id: string,
    data: UpdateRewardItemData,
    seenUpdatedAt?: string,
  ): Promise<RewardItemRecord> {
    const existing = await this.getItem(id);
    assertFresh(existing.updatedAt, seenUpdatedAt);
    return this.rewards.updateItem(id, data);
  }

  /**
   * Spend points on a catalog item. Idempotent per `idempotencyKey`: a repeated
   * submit returns the original redemption without debiting again. A redemption
   * debits the spendable balance only — never lifetimePoints/tier.
   */
  async redeem(
    customerId: string,
    rewardItemId: string,
    idempotencyKey: string,
    depotId: string,
  ): Promise<RedeemResult> {
    const account = await this.loyalty.getAccount(customerId);

    const prior = await this.rewards.findRedemptionByKey(customerId, idempotencyKey);
    if (prior) {
      return { redemption: prior, pointsBalance: account.pointsBalance };
    }

    const item = await this.rewards.findItem(rewardItemId);
    // A depot's own reward is handed over there and nowhere else.
    if (!item || !item.active || (item.depotId && item.depotId !== depotId)) {
      throw new RewardItemNotFoundError();
    }
    if (item.stock !== null && item.stock <= 0) {
      throw new RewardOutOfStockError();
    }
    if (account.pointsBalance < item.pointsCost) {
      throw new InsufficientPointsError();
    }

    const redemption = await this.rewards.redeem({
      accountId: account.id,
      customerId,
      rewardItemId: item.id,
      idempotencyKey,
      depotId,
      pointsSpent: item.pointsCost,
      reason: `Redeemed ${item.name}`,
      decrementStock: item.stock !== null,
    });
    // H-2: read the balance back rather than reporting the arithmetic this request did.
    // The debit was applied by the database, possibly alongside someone else's.
    return { redemption, pointsBalance: (await this.loyalty.getAccount(customerId)).pointsBalance };
  }

  /** The customer's own redemption history — what their cancel button acts on. */
  listMine(customerId: string): Promise<RewardRedemptionView[]> {
    return this.rewards.listRedemptionsByCustomer(customerId);
  }

  /**
   * Staff hand-over queue: everything redeemed but not yet collected or cancelled.
   * Scoped to one depot when given — plus the legacy rows that never recorded one, which
   * any depot may serve because nobody knows where their owner will turn up.
   */
  listAwaitingHandover(depotIds?: readonly string[]): Promise<RewardRedemptionView[]> {
    return this.rewards.listRedemptionsByStatus('ACTIVE', depotIds);
  }

  /**
   * M14-03: give the points back and put the reward back on the shelf.
   *
   * Only the owner may cancel, and only while the reward has not been collected — once
   * staff marked it USED the points bought something real. Cancelling twice is a
   * conflict rather than a silent second refund, which would mint points.
   */
  async cancel(customerId: string, redemptionId: string): Promise<RedeemResult> {
    const redemption = await this.rewards.findRedemption(redemptionId);
    // A redemption belonging to someone else is reported as missing, not forbidden —
    // otherwise the response confirms that an id exists.
    if (!redemption || redemption.customerId !== customerId) {
      throw new RewardRedemptionNotFoundError();
    }
    if (redemption.status === 'USED') throw new RewardAlreadyUsedError();
    if (redemption.status === 'CANCELLED') throw new RewardAlreadyCancelledError();

    const account = await this.loyalty.getAccount(customerId);
    const item = await this.rewards.findItem(redemption.rewardItemId);
    const cancelled = await this.rewards.cancel({
      redemptionId: redemption.id,
      accountId: account.id,
      customerId,
      rewardItemId: redemption.rewardItemId,
      pointsRefunded: redemption.pointsSpent,
      reason: `Cancelled ${item?.name ?? 'reward'}`,
      // A deleted or unlimited-stock item has no counter to give back to.
      restoreStock: item != null && item.stock !== null,
    });
    return {
      redemption: cancelled,
      pointsBalance: (await this.loyalty.getAccount(customerId)).pointsBalance,
    };
  }

  /** PLP-09 (owner decision 2026-11-09): an uncollected redemption lapses after this long. */
  static readonly REDEMPTION_TTL_DAYS = 60;
  private static readonly EXPIRY_BATCH = 200;

  /**
   * PLP-09: lapse redemptions nobody collected - ACTIVE for more than 60 days. They held stock
   * and the customer's points indefinitely. The points come back exactly as in `cancel`
   * (one transaction: status flip + refund + stock), and the WHERE guard in the repository
   * means a hand-over that wins the race is not undone: that row is skipped, not an error.
   * Returns how many lapsed; a run that finds nothing is a normal night.
   */
  async expireStale(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - RewardService.REDEMPTION_TTL_DAYS * 24 * 60 * 60 * 1000);
    const stale = await this.rewards.listStaleActive(cutoff, RewardService.EXPIRY_BATCH);
    let lapsed = 0;
    for (const redemption of stale) {
      try {
        const account = await this.loyalty.getAccount(redemption.customerId);
        const item = await this.rewards.findItem(redemption.rewardItemId);
        await this.rewards.cancel({
          redemptionId: redemption.id,
          accountId: account.id,
          customerId: redemption.customerId,
          rewardItemId: redemption.rewardItemId,
          pointsRefunded: redemption.pointsSpent,
          reason: `Expired ${item?.name ?? 'reward'}`,
          restoreStock: item != null && item.stock !== null,
        });
        lapsed += 1;
      } catch {
        // Handed over (or cancelled) between the read and the write: the guard did its job.
      }
    }
    return lapsed;
  }

  /**
   * Staff confirms the reward was handed over. Closes the cancellation window.
   *
   * AUTHZ-A6: burning the points and shutting the cancel window took an id and nothing
   * else, so a depot head could close out a reward a customer had left for collection
   * somewhere else — points gone, cancel refused, reward still on the other shelf.
   *
   * A redemption with NO depot is exempt on purpose: those predate the collection-depot
   * question and appear in every depot's queue precisely so somebody can hand them over.
   * Denying them here would strand the customer instead of protecting them.
   */
  async markUsed(redemptionId: string, user?: AuthenticatedUser): Promise<RewardRedemptionRecord> {
    const redemption = await this.rewards.findRedemption(redemptionId);
    if (!redemption) throw new RewardRedemptionNotFoundError();
    if (redemption.depotId) {
      assertDepotAccess(user, redemption.depotId);
    }
    if (redemption.status === 'CANCELLED') throw new RewardAlreadyCancelledError();
    if (redemption.status === 'USED') return redemption; // idempotent
    /*
     * CA-2-65: the read above is not the defence — the WHERE clause in the repository is.
     *
     * A redemption with no collection depot appears in EVERY depot's queue (see the note on
     * the exemption above), so two depots genuinely can be holding the same row. Both used
     * to read ACTIVE here, both wrote USED, and both were told it worked: two rewards off
     * two shelves, one line in the ledger.
     *
     * Losing the race is not an error the customer caused, so it reports what happened
     * rather than a failure: the reward IS handed over, just not by this depot.
     */
    const claimed = await this.rewards.markUsed(redemption.id);
    if (claimed) return claimed;
    const current = await this.rewards.findRedemption(redemptionId);
    if (current?.status === 'USED') throw new RewardAlreadyHandedOverError();
    throw new RewardRedemptionNotFoundError();
  }
}
