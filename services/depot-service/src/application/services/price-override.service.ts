import { Inject, Injectable, Logger, Optional } from '@nestjs/common';

import {
  AccountNameResolver,
  ImportSummary,
  recordAuditEvent,
  runImport,
} from '@hydromart/platform';

import { DraftSource } from '../../domain/draft-source';
import { PricingAdjustType } from '../../domain/pricing-rule';
import {
  PriceOverrideProposalRecord,
  PriceOverrideStatus,
  isTerminalStatus,
  needsSecondApprover,
  overrideImpactIdr,
} from '../../domain/price-override-proposal';
import {
  AiSuggestionReusedError,
  DepotNotFoundError,
  PriceOverrideProposalDecidedError,
  PriceOverrideProposalNotFoundError,
  PriceOverrideSelfApprovalError,
} from '../../domain/errors';
import { DepotConfigService } from '../../config/depot-config.service';
import { buildPage, Page } from '../pagination';
import {
  CreatePriceOverrideProposalData,
  ListProposalsFilter,
  PriceOverrideProposalRepository,
} from '../ports/price-override-proposal.repository';
import { DepotRepository } from '../ports/depot.repository';
import { DEPOT_TOKENS } from '../tokens';
import { PriceOverrideAlertPort } from '../ports/price-override-alert.port';
import { PricingService } from './pricing.service';

export interface ProposeOverrideInput {
  productId: string;
  productName: string;
  currentPrice: number;
  adjustType: PricingAdjustType;
  value: number;
  note: string | null;
}

// Approved overrides win over standing rules (design 7a "priority-wins").
const APPROVED_OVERRIDE_PRIORITY = 100;

/**
 * Price-override approvals (design 7a). Depot managers propose a per-product price
 * adjustment; HQ approves or rejects. Approving creates the real pricing rule through
 * the EXISTING mechanism (PricingService.create) at a winning priority — no duplicated
 * pricing logic. Rejecting just closes the proposal; no price changes.
 */
/** A queue row plus the name behind `proposedBy` (§G-3). */
export type PriceOverrideProposalView = PriceOverrideProposalRecord & {
  proposedByName: string | null;
};

/** The column is Decimal(12,2): compare what it would store, not the raw number. */
const cents = (n: number): number => Math.round(n * 100) / 100;

@Injectable()
export class PriceOverrideService {
  private readonly logger = new Logger(PriceOverrideService.name);

  constructor(
    @Inject(DEPOT_TOKENS.PriceOverrideProposalRepository)
    private readonly proposals: PriceOverrideProposalRepository,
    @Inject(DEPOT_TOKENS.DepotRepository) private readonly depots: DepotRepository,
    private readonly pricing: PricingService,
    private readonly config: DepotConfigService,
    @Inject(DEPOT_TOKENS.AccountNames) private readonly accountNames: AccountNameResolver,
    // Flow 6b. Optional: without it proposals wait in the queue and nobody is woken, as before.
    @Optional() @Inject(DEPOT_TOKENS.PriceOverrideAlert) private readonly alert?: PriceOverrideAlertPort,
  ) {}

  /**
   * Bulk-propose overrides from the CSV wizard; each row still enters the HQ queue. The
   * deciders are told ONCE for the import, not once per row. `ownDepot`: the franchise owner of this
   * depot, whose rows take effect at once and wake nobody.
   */
  async importProposals(
    depotId: string,
    proposedBy: string,
    rows: readonly ProposeOverrideInput[],
    ownDepot = false,
  ): Promise<ImportSummary> {
    let first: PriceOverrideProposalRecord | null = null;
    const summary = await runImport(rows, async (row) => {
      const created = ownDepot
        ? await this.applyOwn(depotId, proposedBy, row)
        : await this.create(depotId, proposedBy, row);
      first ??= created;
      return { status: 'created', id: created.id };
    });
    if (first && summary.created > 0 && !ownDepot) this.tell(first, summary.created);
    return summary;
  }

  async propose(
    depotId: string,
    proposedBy: string,
    input: ProposeOverrideInput,
    ownDepot = false,
  ): Promise<PriceOverrideProposalRecord> {
    if (ownDepot) return this.applyOwn(depotId, proposedBy, input);
    const created = await this.create(depotId, proposedBy, input);
    this.tell(created, 1);
    return created;
  }

  /**
   * The franchise owner's own price: recorded like any proposal and decided on the spot. One that
   * cannot be applied is closed too, so HQ is never left a price the owner believes was refused.
   */
  private async applyOwn(
    depotId: string,
    owner: string,
    input: ProposeOverrideInput,
  ): Promise<PriceOverrideProposalRecord> {
    const created = await this.create(depotId, owner, input);
    let applied: PriceOverrideProposalRecord;
    try {
      applied = await this.approve(created.id, owner, true);
    } catch (error) {
      await this.reject(created.id, owner, (error as Error).message).catch((e: unknown) =>
        this.logger.warn(`Price override ${created.id} could not be closed: ${(e as Error).message}`),
      );
      throw error;
    }
    await this.closeReplaced(applied, owner);
    return applied;
  }

  /**
   * The newest rule wins, so an older proposal HQ approved later would undo the owner's price without
   * telling them. Whatever still waits for the same product at that depot is answered by this price.
   */
  private async closeReplaced(applied: PriceOverrideProposalRecord, owner: string): Promise<void> {
    try {
      const { items } = await this.proposals.list({
        page: 1,
        limit: 100,
        status: PriceOverrideStatus.PENDING,
        depotId: applied.depotId,
        productId: applied.productId,
      });
      for (const old of items) await this.reject(old.id, owner, 'Diganti harga dari pemilik depot');
    } catch (error) {
      // The owner's price is already in force; HQ can still turn the old proposal down by hand.
      this.logger.warn(`Proposals replaced by ${applied.id} still wait: ${(error as Error).message}`);
    }
  }

  /**
   * HD-17: the AI web's draft. An ordinary PENDING proposal that HQ decides in /hq/pricing as
   * today, marked AI with the suggestion id and the AI's reason. Idempotent per suggestion id:
   * the same id and body answers the row it made (replayed), another body is a 409.
   */
  async draftFromAi(
    depotId: string,
    proposedBy: string,
    input: ProposeOverrideInput,
    ai: { suggestionId: string; reason: string },
  ): Promise<{ draft: PriceOverrideProposalRecord; replayed: boolean }> {
    const replay = (r: PriceOverrideProposalRecord) => {
      const same =
        r.depotId === depotId &&
        r.proposedBy === proposedBy &&
        r.productId === input.productId &&
        r.productName === input.productName &&
        r.currentPrice === cents(input.currentPrice) &&
        r.adjustType === input.adjustType &&
        r.value === cents(input.value) &&
        r.note === input.note &&
        r.aiReason === ai.reason;
      if (!same) throw new AiSuggestionReusedError();
      return { draft: r, replayed: true };
    };
    const existing = await this.proposals.findByAiSuggestionId(ai.suggestionId);
    if (existing) return replay(existing);
    let created: PriceOverrideProposalRecord;
    try {
      created = await this.create(depotId, proposedBy, input, {
        source: DraftSource.AI,
        aiSuggestionId: ai.suggestionId,
        aiReason: ai.reason,
      });
    } catch (e) {
      // Two calls with one id at once: the unique index let one in; the other answers it.
      const raced = await this.proposals.findByAiSuggestionId(ai.suggestionId);
      if (!raced) throw e;
      return replay(raced);
    }
    this.tell(created, 1);
    return { draft: created, replayed: false };
  }

  /** Flow 6b: the accounts that may decide are told; fire-and-log, the proposal never waits on it. */
  private tell(first: PriceOverrideProposalRecord, count: number): void {
    if (!this.alert) return;
    void this.alert
      .emit({
        depotId: first.depotId,
        depotName: first.depotName,
        count,
        product: count > 1 ? `${first.productName}, …` : first.productName,
      })
      .catch((e: unknown) => this.logger.warn(`Price-override alert failed: ${(e as Error).message}`));
  }

  private async create(
    depotId: string,
    proposedBy: string,
    input: ProposeOverrideInput,
    ai: Pick<CreatePriceOverrideProposalData, 'source' | 'aiSuggestionId' | 'aiReason'> = {},
  ): Promise<PriceOverrideProposalRecord> {
    const depot = await this.depots.findById(depotId, false);
    if (!depot) throw new DepotNotFoundError();
    return this.proposals.create({
      depotId,
      depotName: depot.name,
      productId: input.productId,
      productName: input.productName,
      currentPrice: input.currentPrice,
      adjustType: input.adjustType,
      value: input.value,
      note: input.note,
      proposedBy,
      ...ai,
    });
  }

  /**
   * The HQ queue. Each row carries the name of the manager who proposed it (§G-3) — the
   * four-eyes rule below turns on WHO proposed it, and the console was showing eight
   * characters of an account id.
   *
   * Fail-soft: an unreachable auth-service costs the names, not the queue.
   */
  async list(filter: ListProposalsFilter): Promise<Page<PriceOverrideProposalView>> {
    const { items, total } = await this.proposals.list(filter);
    const names = await this.accountNames(items.map((i) => i.proposedBy));
    const decorated = items.map((i) => ({
      ...i,
      proposedByName: names.get(i.proposedBy) ?? null,
    }));
    return buildPage(decorated, total, filter.page, filter.limit);
  }

  /** Per-product proposal count (7a base list); HQ defaults to the PENDING queue. */
  countByProduct(
    status: PriceOverrideStatus = PriceOverrideStatus.PENDING,
  ): Promise<{ productId: string; count: number }[]> {
    return this.proposals.countByProduct(status);
  }

  /** Load one proposal (for by-id depot-scope assertion in the controller). */
  get(id: string): Promise<PriceOverrideProposalRecord> {
    return this.require(id);
  }

  /** `ownDepot`: the franchise owner of this depot, who needs no second approver there. */
  async approve(
    id: string,
    decidedBy: string,
    ownDepot = false,
  ): Promise<PriceOverrideProposalRecord> {
    const proposal = await this.require(id);
    if (isTerminalStatus(proposal.status)) throw new PriceOverrideProposalDecidedError();

    // M18-15 four-eyes: the proposer may not also decide their own above-threshold
    // override. Reuses the depot's existing auto-pass limit rather than inventing a
    // second knob. The proposal is left PENDING, so it simply stays in HQ's queue.
    const impactIdr = overrideImpactIdr(proposal.currentPrice, proposal.adjustType, proposal.value);
    const autoPassIdr = this.config.approvalAutoPassIdr(proposal.depotId);
    if (
      !ownDepot &&
      needsSecondApprover(proposal.proposedBy, decidedBy, impactIdr, autoPassIdr)
    ) {
      // The log line stays: it is stable, greppable, and predates the trail. It is no
      // longer the ONLY record — a blocked self-approval is a security-relevant attempt,
      // so it goes to the audit trail as an unsuccessful decision (H-29).
      this.logger.warn(
        `price-override.self-approve-blocked proposal=${id} depot=${proposal.depotId} actor=${decidedBy} impactIdr=${impactIdr} autoPassIdr=${autoPassIdr}`,
      );
      await this.audit('depot.price_override.self_approve_blocked', proposal, decidedBy, false, {
        impactIdr,
        autoPassIdr,
        proposedBy: proposal.proposedBy,
      });
      throw new PriceOverrideSelfApprovalError();
    }

    // D1-04: CLAIM the decision before anything is created. Reading PENDING and writing
    // APPROVED afterwards let two concurrent approvals each create a pricing rule.
    const claimed = await this.proposals.claimPending(id, {
      status: PriceOverrideStatus.APPROVED,
      decidedBy,
    });
    if (!claimed) throw new PriceOverrideProposalDecidedError();

    // Apply the override through the existing pricing mechanism (priority-wins). If that
    // fails the claim is handed back, so the proposal is PENDING again and can be retried.
    try {
      await this.pricing.create(proposal.depotId, {
        productId: proposal.productId,
        adjustType: proposal.adjustType,
        value: proposal.value,
        daysOfWeek: [],
        startMinute: null,
        endMinute: null,
        validFrom: null,
        validUntil: null,
        priority: APPROVED_OVERRIDE_PRIORITY,
        active: true,
      }, decidedBy);
    } catch (error) {
      await this.proposals.update(id, { status: PriceOverrideStatus.PENDING, decidedBy: null });
      throw error;
    }
    await this.audit('depot.price_override.approved', proposal, decidedBy, true, {
      impactIdr,
      currentPrice: proposal.currentPrice,
      adjustType: proposal.adjustType,
      value: proposal.value,
      proposedBy: proposal.proposedBy,
    });
    return claimed;
  }

  async reject(
    id: string,
    decidedBy: string,
    reason?: string,
  ): Promise<PriceOverrideProposalRecord> {
    const proposal = await this.require(id);
    if (isTerminalStatus(proposal.status)) throw new PriceOverrideProposalDecidedError();
    const cleanReason = reason?.trim().slice(0, 300) || null;
    // D1-04: claim first, so a concurrent approve and reject cannot both succeed.
    const claimed = await this.proposals.claimPending(id, {
      status: PriceOverrideStatus.REJECTED,
      decidedBy,
      decisionReason: cleanReason,
    });
    if (!claimed) throw new PriceOverrideProposalDecidedError();
    // success:false — the decision succeeded, the price change did not. The trail records
    // outcomes for the thing under review, and a rejected price rise is a "no".
    await this.audit('depot.price_override.rejected', proposal, decidedBy, false, {
      currentPrice: proposal.currentPrice,
      adjustType: proposal.adjustType,
      value: proposal.value,
      proposedBy: proposal.proposedBy,
      ...(cleanReason ? { reason: cleanReason } : {}),
    });
    // The queue shows WHY from the row itself; the trail keeps the same text beside the actor.
    return claimed;
  }

  /**
   * Records one price-override decision to the shared audit trail (H-29).
   *
   * depot-service has no audit store of its own; auth-service's is the platform's, and
   * this is the internal ingest path. Fail-open by construction (see recordAuditEvent):
   * the price change has already been applied by the time this runs.
   */
  private async audit(
    action: string,
    proposal: PriceOverrideProposalRecord,
    decidedBy: string,
    success: boolean,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await recordAuditEvent(
      {
        authServiceUrl: this.config.authServiceUrl,
        internalServiceKey: this.config.internalServiceKey,
      },
      {
        action,
        actorId: decidedBy || null,
        target: `${proposal.depotName} · ${proposal.productName}`,
        success,
        // depotId is what the depot-scoped audit view (design 8b) filters on.
        metadata: { ...metadata, proposalId: proposal.id, depotId: proposal.depotId },
      },
      this.logger,
    );
  }

  private async require(id: string): Promise<PriceOverrideProposalRecord> {
    const proposal = await this.proposals.findById(id);
    if (!proposal) throw new PriceOverrideProposalNotFoundError();
    return proposal;
  }
}
