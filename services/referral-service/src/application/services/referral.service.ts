import { ForbiddenException, Inject, Injectable, Logger, Optional } from '@nestjs/common';

import {
  AccountNameResolver,
  BUSINESS_TIME_ZONE,
  dayStartUtc,
  localMonthKey,
} from '@hydromart/platform';

import { ReferralConfigService } from '../../config/referral-config.service';
import { generateReferralCode, normalizeCode } from '../../domain/referral-code';
import { ReferralStatus } from '../../domain/referral-status';
import {
  AlreadyReferredError,
  NotANewCustomerError,
  OrderHistoryUnavailableError,
  ReferralCodeNotFoundError,
  SelfReferralError,
} from '../../domain/errors';
import { customerNamesFor } from '../account-names';
import { Page, buildPage } from '../pagination';
import { CustomerDirectoryPort } from '../ports/customer-directory.port';
import { LoyaltyRewardPort } from '../ports/loyalty-reward.port';
import { OrderHistoryPort } from '../ports/order-history.port';
import {
  ReferralCodeRecord,
  ReferralRecord,
  ReferralRepository,
  TopReferrer,
} from '../ports/referral.repository';
import { REFERRAL_TOKENS } from '../tokens';

const REFERRER_REASON = 'Referral reward: referred a new customer';
const REFEREE_REASON = 'Referral welcome bonus';

export interface ReferralSummary {
  code: ReferralCodeRecord;
  referrals: Page<ReferralRecord>;
  referredCount: number;
  qualifiedCount: number;
  pointsEarned: number;
}

export interface QualifyResult {
  qualified: boolean;
  referral?: ReferralRecord;
  /** REF-04: not paid because the referrer is at the monthly cap; stays PENDING. */
  held?: boolean;
}

export interface DepotReferralSummary {
  depotId: string;
  invited: number;
  qualified: number;
  conversionPct: number;
  pointsAwarded: number;
  /** `customerName` is null when the viewer may not see customer names or none is known. */
  topReferrers: (TopReferrer & { customerName: string | null })[];
}

@Injectable()
export class ReferralService {
  private static readonly MAX_LIMIT = 100;
  private static readonly CODE_RETRIES = 5;
  private readonly logger = new Logger(ReferralService.name);

  constructor(
    @Inject(REFERRAL_TOKENS.ReferralRepository) private readonly repo: ReferralRepository,
    @Inject(REFERRAL_TOKENS.LoyaltyReward) private readonly loyalty: LoyaltyRewardPort,
    @Inject(REFERRAL_TOKENS.CustomerDirectory)
    private readonly customerDirectory: CustomerDirectoryPort,
    private readonly config: ReferralConfigService,
    @Inject(REFERRAL_TOKENS.OrderHistory) private readonly orderHistory: OrderHistoryPort,
    // Last and optional so every existing construction site keeps working; absent, the top
    // referrers simply carry no name.
    @Optional()
    @Inject(REFERRAL_TOKENS.AccountNames)
    private readonly accountNames?: AccountNameResolver,
  ) {}

  /**
   * Depot-scoped referral aggregate (staff read). Resolves the depot's customerIds from
   * customer-service, then fans the referral aggregates in over them as referrers. A depot
   * with no customers (or an unreachable directory — the port fails open) returns zeros.
   *
   * Each top referrer carries `customerName` (auth-service's name, or the masked phone of an
   * account with none) for a viewer whose role may see who a customer is; null otherwise, so
   * the screen says "customer no. 1" instead of printing id characters.
   */
  async depotSummary(depotId: string, viewerRole?: string | null): Promise<DepotReferralSummary> {
    const zero: DepotReferralSummary = {
      depotId,
      invited: 0,
      qualified: 0,
      conversionPct: 0,
      pointsAwarded: 0,
      topReferrers: [],
    };
    const referrerIds = await this.customerDirectory.customerIdsForDepot(depotId);
    if (referrerIds.length === 0) return zero;

    const [invited, qualified, pointsAwarded, topReferrers] = await Promise.all([
      this.repo.countReferrals(referrerIds),
      this.repo.countQualified(referrerIds),
      this.repo.sumReferrerPoints(referrerIds),
      this.repo.topReferrers(referrerIds),
    ]);
    const conversionPct = invited === 0 ? 0 : Math.round((qualified / invited) * 100);
    const names = await customerNamesFor(
      this.accountNames,
      viewerRole,
      topReferrers.map((row) => row.customerId),
    );
    return {
      depotId,
      invited,
      qualified,
      conversionPct,
      pointsAwarded,
      topReferrers: topReferrers.map((row) => ({
        ...row,
        customerName: names.get(row.customerId) ?? null,
      })),
    };
  }

  /** Read a customer's referral code, lazily creating a unique one on first touch. */
  async getOrCreateMyCode(customerId: string): Promise<ReferralCodeRecord> {
    const existing = await this.repo.findCodeByCustomer(customerId);
    if (existing) return existing;

    for (let attempt = 0; attempt < ReferralService.CODE_RETRIES; attempt += 1) {
      const code = generateReferralCode();
      if (await this.repo.findCodeByCode(code)) continue;
      try {
        return await this.repo.createCode(customerId, code);
      } catch {
        // Lost a race (unique collision on customerId or code); re-read and retry.
        const raced = await this.repo.findCodeByCustomer(customerId);
        if (raced) return raced;
      }
    }
    throw new Error('Could not generate a unique referral code.');
  }

  private clampPage(page: number, limit: number): { p: number; l: number } {
    return {
      p: Math.max(1, page),
      l: Math.min(ReferralService.MAX_LIMIT, Math.max(1, limit)),
    };
  }

  private async summaryFor(customerId: string, page: number, limit: number): Promise<ReferralSummary> {
    const { p, l } = this.clampPage(page, limit);
    const code = await this.getOrCreateMyCode(customerId);
    const { items, total } = await this.repo.listReferralsByReferrer(customerId, p, l);
    const counts = await this.repo.summarizeReferrer(customerId);
    return {
      code,
      referrals: buildPage(items, total, p, l),
      referredCount: counts.referredCount,
      qualifiedCount: counts.qualifiedCount,
      pointsEarned: counts.pointsEarned,
    };
  }

  /** Current customer's own referral summary (code + referrals-as-referrer + counts). */
  getMySummary(customerId: string, page = 1, limit = 20): Promise<ReferralSummary> {
    return this.summaryFor(customerId, page, limit);
  }

  /**
   * Staff read: same summary shape for an arbitrary customer.
   *
   * REF-1: `depotIds` is a depot-scoped caller's set — a MANAGER read the referral history
   * of any customer in the network by id. Refused unless the customer belongs to one of
   * those depots; the directory fails open to [], which here means "not yours".
   */
  async getCustomerSummary(
    customerId: string,
    page = 1,
    limit = 20,
    depotIds?: readonly string[],
  ): Promise<ReferralSummary> {
    if (depotIds) {
      const lists = await Promise.all(
        depotIds.map((d) => this.customerDirectory.customerIdsForDepot(d)),
      );
      if (!lists.some((ids) => ids.includes(customerId))) {
        throw new ForbiddenException('Pelanggan ini bukan pelanggan depot Anda.');
      }
    }
    return this.summaryFor(customerId, page, limit);
  }

  /**
   * A new customer redeems a referral code, creating a PENDING referral. Rejects using
   * your own code (SelfReferralError), being referred twice (AlreadyReferredError), and —
   * CA-3-40 — not being a new customer at all.
   *
   * "New customer" was stated in this docblock and enforced nowhere, so the code was open
   * to anyone who had shopped here for years. Owner decision 2026-09-04: new means never
   * having had a single order reach COMPLETED. Account age does not count.
   *
   * The order-service lookup runs LAST, after the three cheap local checks: a wrong code,
   * your own code, or a second attempt is refused without a network call at all.
   */
  async redeem(refereeCustomerId: string, rawCode: string): Promise<ReferralRecord> {
    const code = normalizeCode(rawCode);
    const codeRecord = await this.repo.findCodeByCode(code);
    if (!codeRecord) throw new ReferralCodeNotFoundError();
    if (codeRecord.customerId === refereeCustomerId) throw new SelfReferralError();

    const existing = await this.repo.findReferralByReferee(refereeCustomerId);
    if (existing) throw new AlreadyReferredError();

    // Fails CLOSED. Qualification pays 500 + 250 points the instant the referee's first
    // order completes and there is no way to take them back, so an unanswerable question
    // is refused with a retryable 503 rather than read as "yes, they are new".
    const hasCompleted = await this.orderHistory.hasCompletedOrder(refereeCustomerId);
    if (hasCompleted === null) throw new OrderHistoryUnavailableError();
    if (hasCompleted) throw new NotANewCustomerError();

    return this.repo.createReferral({
      referrerCustomerId: codeRecord.customerId,
      refereeCustomerId,
      code: codeRecord.code,
    });
  }

  /** REF-04 (owner decision 2026-11-09): qualified referrals one referrer is paid for per month. */
  static readonly MAX_QUALIFIED_PER_MONTH = 20;

  /**
   * Reward both parties before the PENDING->QUALIFIED transition. A failed reward leaves
   * the referral pending for the order outbox to retry; stable keys prevent double grants.
   */
  async qualify(
    refereeCustomerId: string,
    orderId: string,
    authorization: string,
  ): Promise<QualifyResult> {
    const referral = await this.repo.findReferralByReferee(refereeCustomerId);
    if (!referral) {
      return { qualified: false };
    }
    if (referral.status !== ReferralStatus.PENDING) {
      if (referral.qualifyingOrderId && referral.qualifyingOrderId !== orderId) {
        const status = await this.orderHistory.statusOfOrder(referral.qualifyingOrderId);
        if (status === null || status === 'VOIDED') {
          // Keep the newer order's outbox row pending until the void reversal reopens it.
          throw new Error(`Referral reversal pending for order ${referral.qualifyingOrderId}`);
        }
      }
      return { qualified: false };
    }

    // REF-04: cap the payout per referrer per calendar month (business zone). Over the cap the
    // referral stays PENDING and nobody is paid; it is picked up again after the month turns.
    // ponytail: read-then-pay, so two simultaneous completions can overshoot by one; a lock per
    // referrer is the upgrade if that ever matters.
    const monthStart = dayStartUtc(`${localMonthKey(new Date(), BUSINESS_TIME_ZONE)}-01`, BUSINESS_TIME_ZONE);
    const doneThisMonth = await this.repo.countQualifiedSince(referral.referrerCustomerId, monthStart);
    if (doneThisMonth >= ReferralService.MAX_QUALIFIED_PER_MONTH) {
      this.logger.warn(
        `Referral ${referral.id} HELD: referrer ${referral.referrerCustomerId} already has ${doneThisMonth} qualified this month`,
      );
      return { qualified: false, held: true };
    }

    const prepared = await this.repo.prepareQualification(
      referral.id, orderId, this.config.referrerPoints, this.config.refereePoints,
    );
    if (!prepared) return { qualified: false };
    if (prepared.qualifyingOrderId !== orderId) {
      const status = prepared.qualifyingOrderId
        ? await this.orderHistory.statusOfOrder(prepared.qualifyingOrderId)
        : null;
      if (status === null || status === 'VOIDED') {
        throw new Error(`Referral reversal pending for order ${prepared.qualifyingOrderId}`);
      }
    }
    const { referrerPoints, refereePoints } = prepared;
    if (referrerPoints > 0) {
      await this.loyalty.reward(
        referral.referrerCustomerId, referrerPoints, REFERRER_REASON, authorization,
        `referral:${referral.id}:${prepared.qualifyingOrderId}:referrer`,
      );
    }
    if (refereePoints > 0) {
      await this.loyalty.reward(
        referral.refereeCustomerId, refereePoints, REFEREE_REASON, authorization,
        `referral:${referral.id}:${prepared.qualifyingOrderId}:referee`,
      );
    }
    const updated = await this.repo.qualifyReferral(referral.id, prepared.qualifyingOrderId!);
    if (!updated) return { qualified: false };

    this.logger.log(
      `Referral ${updated.id} qualified via order ${updated.qualifyingOrderId}: +${referrerPoints}/${refereePoints} pts`,
    );
    return { qualified: true, referral: updated };
  }

  /**
   * REF-03: qualify the PENDING referrals whose trigger never arrived.
   *
   * The order outbox is the normal path; when its row is lost or gives up, the referral stays
   * PENDING for ever although the referee completed an order. Anything older than an hour
   * (the outbox is probably still working on younger ones) is checked against order-service and
   * qualified through `qualify` itself, so the reward keys, the monthly cap and the void guards
   * all apply unchanged. A referral that is held by the cap simply stays PENDING and is tried
   * again on the next run (after the month turns it passes). Bounded at 200 per run.
   */
  async reconcilePending(
    now: Date = new Date(),
  ): Promise<{ checked: number; qualified: number; held: number; failed: number }> {
    const cutoff = new Date(now.getTime() - 60 * 60 * 1000);
    const stale = await this.repo.listStalePending(cutoff, 200);
    const out = { checked: stale.length, qualified: 0, held: 0, failed: 0 };
    for (const referral of stale) {
      try {
        const orderId = await this.orderHistory.completedOrderId(referral.refereeCustomerId);
        if (!orderId) continue;
        const result = await this.qualify(referral.refereeCustomerId, orderId, '');
        if (result.qualified) out.qualified += 1;
        else if (result.held) out.held += 1;
      } catch (error) {
        out.failed += 1;
        this.logger.warn(`Reconcile of referral ${referral.id} failed: ${(error as Error).message}`);
      }
    }
    return out;
  }

  /** A void can land while qualification is in flight; loyalty tombstones block late grants. */
  async reverseForVoidedOrder(refereeCustomerId: string, orderId: string): Promise<void> {
    const referral = await this.repo.findReferralByReferee(refereeCustomerId);
    if (!referral) return;
    await this.repo.markVoidedOrder(referral.id, orderId);
    const current = await this.repo.findReferralByReferee(refereeCustomerId);
    if (current?.qualifyingOrderId !== orderId) return;
    for (const [customerId, side] of [
      [referral.referrerCustomerId, 'referrer'],
      [referral.refereeCustomerId, 'referee'],
    ] as const) {
      await this.loyalty.reverse(customerId, `referral:${referral.id}:${orderId}:${side}`);
      // Grants from before order-scoped keys must also be taken back once.
      await this.loyalty.reverse(customerId, `referral:${referral.id}:${side}`);
    }
    await this.repo.reopenAfterVoid(referral.id, orderId);
  }

}
