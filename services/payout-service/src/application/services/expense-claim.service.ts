import { Inject, Injectable, Optional, Logger } from '@nestjs/common';
import { AuthenticatedUser, assertDepotAccess, depotScopeIds, ownerCan } from '@hydromart/platform';

import {
  ExpenseApprovalAboveLimitError,
  ExpenseClaimNotFoundError,
  ExpenseClaimNotPendingError,
  InvalidExpenseAmountError,
} from '../../domain/errors';
import {
  AUTO_APPROVE_MAX_PER_DAY,
  ExpenseCategory,
  ExpenseClaimStatus,
  isAutoApproved,
} from '../../domain/expense-claim';
import { PayoutConfigService } from '../../config/payout-config.service';
import { CourierLedgerRepository } from '../ports/courier-ledger.repository';
import { ExpenseClaimRecord, ExpenseClaimRepository } from '../ports/expense-claim.repository';
import { PhotoLinkPort } from '../ports/photo-link.port';
import { ExpenseClaimAlertPort } from '../ports/expense-claim-alert.port';
import { PAYOUT_TOKENS } from '../tokens';
import { Page, buildPage } from '../pagination';

/** PPA-09: how long an APPROVED claim may wait for its credit before the sweep takes it. */
const UNPOSTED_GRACE_MS = 5 * 60_000;
const UNPOSTED_SWEEP_BATCH = 200;

export interface SubmitExpenseInput {
  category: ExpenseCategory;
  amount: number;
  description: string;
  depotId?: string | null;
  receiptUrl?: string | null;
}

@Injectable()
export class ExpenseClaimService {
  private readonly logger = new Logger(ExpenseClaimService.name);

  constructor(
    @Inject(PAYOUT_TOKENS.ExpenseClaimRepository)
    private readonly claims: ExpenseClaimRepository,
    @Inject(PAYOUT_TOKENS.CourierLedgerRepository)
    private readonly ledger: CourierLedgerRepository,
    private readonly config: PayoutConfigService,
    @Optional() @Inject(PAYOUT_TOKENS.PhotoLink) private readonly photos?: PhotoLinkPort,
    // Flow 6b. Optional: without it a claim waits in the queue and nobody is woken, as before.
    @Optional() @Inject(PAYOUT_TOKENS.ExpenseClaimAlert) private readonly alert?: ExpenseClaimAlertPort,
  ) {}

  /**
   * Courier files an expense claim. Auto-approved (and immediately credited) when the
   * amount is at or under the depot's threshold AND a receipt is attached; otherwise it
   * waits for a reviewer (M20-15).
   */
  async submit(
    courierId: string,
    input: SubmitExpenseInput,
    courier?: AuthenticatedUser,
  ): Promise<ExpenseClaimRecord> {
    return this.withReceiptLink(await this.fileClaim(courierId, input, courier));
  }

  private async fileClaim(
    courierId: string,
    input: SubmitExpenseInput,
    courier?: AuthenticatedUser,
  ): Promise<ExpenseClaimRecord> {
    if (!(input.amount > 0)) throw new InvalidExpenseAmountError();
    /*
     * AUTHZ-B3 — the depot comes from the TOKEN, not the form.
     *
     * `depotId` decides two things: whose books the claim lands on, and — through
     * `expenseAutoApproveMaxIdr(depotId)` — the threshold under which it credits the
     * courier's ledger with no human in the loop. Both were read straight off the request
     * body. A courier could name any depot in the network, pick whichever had the highest
     * auto-approve ceiling, and file against it; the same file already calls
     * `assertDepotAccess` on the review path (AUTHZ-A5, `loadPending`) and on the queue,
     * so the submit path was the one door left open.
     *
     * The body value stays accepted only when it agrees with the caller's own scope, so an
     * internal caller with no principal and the existing tests keep working; a courier who
     * names somebody else's depot is refused rather than quietly re-pointed.
     */
    const claimed = input.depotId ?? null;
    if (courier && claimed) assertDepotAccess(courier, claimed);
    const depotId = claimed ?? courier?.depotId ?? null;
    const receiptUrl = input.receiptUrl?.trim() || null;
    // The storage/shape checks run first (one of them is an HTTP call, which must not sit
    // inside the claim's transaction); "has this receipt already been used" is decided
    // atomically with the insert.
    const looksUploaded = await this.receiptLooksUploaded(receiptUrl);
    const { claim, receiptAlreadyUsed } = await this.claims.createCheckingReceipt(
      {
        courierId,
        depotId,
        category: input.category,
        amount: input.amount,
        description: input.description,
        receiptUrl,
        status: 'PENDING',
      },
      looksUploaded ? receiptUrl : null,
    );
    let auto = isAutoApproved(
      input.amount,
      this.config.expenseAutoApproveMaxIdr(depotId),
      looksUploaded && !receiptAlreadyUsed,
    );
    // PPA-11: and not unboundedly many per day. The claim just made is still PENDING, so it is
    // not part of this count.
    if (
      auto &&
      (await this.claims.countAutoApprovedSince(courierId, new Date(Date.now() - 86_400_000))) >=
        AUTO_APPROVE_MAX_PER_DAY
    ) {
      auto = false;
    }
    if (!auto) {
      this.tellReviewers(claim);
      return claim;
    }
    try {
      return await this.approveAndCredit(claim, null, 'Disetujui otomatis (di bawah ambang)');
    } catch (error) {
      // The credit failed and the claim is back to PENDING: it waits for a reviewer now.
      this.tellReviewers(claim);
      throw error;
    }
  }

  /** Flow 6b: the accounts that may decide a waiting claim are told. Fire-and-log. */
  private tellReviewers(claim: ExpenseClaimRecord): void {
    if (!this.alert) return;
    void this.alert
      .submitted({ claimId: claim.id, depotId: claim.depotId ?? null, amount: claim.amount, category: claim.category })
      .catch((e: unknown) => this.logger.warn(`Claim ${claim.id} alert failed: ${(e as Error).message}`));
  }

  /**
   * PYO-4 — decide first, then move money.
   *
   * Approval used to credit the ledger and THEN write APPROVED by id alone. Two reviewers
   * acting at once could each pass `loadPending`; one approving and one rejecting left a
   * credited claim that ended REJECTED. The status change now happens first and only if the
   * claim is still pending; the loser is told so and moves nothing. A credit that then fails
   * puts the claim back to PENDING rather than leaving it approved and unpaid.
   */
  private async approveAndCredit(
    claim: ExpenseClaimRecord,
    reviewedBy: string | null,
    note: string | null,
  ): Promise<ExpenseClaimRecord> {
    const approved = await this.claims.markReviewed(claim.id, {
      status: 'APPROVED',
      reviewedBy,
      reviewNote: note,
    });
    if (!approved) throw new ExpenseClaimNotPendingError();
    let entryId: string;
    try {
      entryId = (await this.creditLedger(claim)).id;
    } catch (error) {
      await this.claims.reopen(claim.id);
      throw error;
    }
    return this.claims.attachLedgerEntry(claim.id, entryId);
  }

  /**
   * PPA-09 — finish credits that a crash left half-done.
   *
   * APPROVED is written before the credit (PYO-4), so a process that dies in between leaves a
   * claim the reviewer saw approved and the courier never got paid for, and nothing ever
   * revisited it. This picks those up. The grace window keeps it off a claim whose own request
   * is still crediting; `creditLedger` is keyed on `expense:<id>`, so a race with that request
   * (or a second sweep) posts once.
   */
  async sweepUnposted(): Promise<{ credited: number; failed: number }> {
    const stuck = await this.claims.findApprovedWithoutLedger(
      new Date(Date.now() - UNPOSTED_GRACE_MS),
      UNPOSTED_SWEEP_BATCH,
    );
    let credited = 0;
    let failed = 0;
    for (const claim of stuck) {
      try {
        await this.claims.attachLedgerEntry(claim.id, (await this.creditLedger(claim)).id);
        credited += 1;
      } catch {
        failed += 1;
      }
    }
    return { credited, failed };
  }

  /** Reviewer approves a pending claim: credit the courier ledger, then mark it approved. */
  async approve(
    id: string,
    reviewerId: string,
    note?: string,
    reviewer?: AuthenticatedUser,
  ): Promise<ExpenseClaimRecord> {
    const claim = await this.loadPending(id, reviewer);
    // PYO-5: one depot manager approved any amount. Above the network ceiling the claim is
    // FINANCE's (or a super admin's) to decide; rejecting stays open to the depot-level reviewer.
    //
    // Every reviewer but those two is held to it, not just the literal MANAGER: a custom role granted
    // the capability would otherwise be uncapped by omission. A franchise owner is excused at a depot
    // they own (owner, 2026-12-29): the claim is paid out of their own depot (`loadPending` checked it).
    if (
      reviewer &&
      reviewer.role !== 'FINANCE' &&
      reviewer.role !== 'SUPER_ADMIN' &&
      !ownerCan(reviewer, 'ownerMoney', claim.depotId)
    ) {
      const limit = this.config.expenseManagerApproveMaxIdr;
      if (claim.amount > limit) throw new ExpenseApprovalAboveLimitError(limit);
    }
    return this.withReceiptLink(await this.approveAndCredit(claim, reviewerId, note ?? null));
  }

  /** Reviewer rejects a pending claim: no ledger movement. */
  async reject(
    id: string,
    reviewerId: string,
    note?: string,
    reviewer?: AuthenticatedUser,
  ): Promise<ExpenseClaimRecord> {
    await this.loadPending(id, reviewer);
    const rejected = await this.claims.markReviewed(id, {
      status: 'REJECTED',
      reviewedBy: reviewerId,
      reviewNote: note ?? null,
    });
    if (!rejected) throw new ExpenseClaimNotPendingError();
    return this.withReceiptLink(rejected);
  }

  listForCourier(
    courierId: string,
    page: number,
    limit: number,
  ): Promise<Page<ExpenseClaimRecord>> {
    return this.claims
      .listForCourier(courierId, page, limit)
      .then(({ items, total }) => buildPage(items, total, page, limit));
  }

  /**
   * The approval queue. `reviewer` narrows it: asked for "all depots", a depot-scoped
   * reviewer gets their own rather than the network's — the unfiltered queue is where the
   * ids of other depots' claims came from in the first place (AUTHZ-A5). A named depot that
   * is not theirs is refused outright, as everywhere else.
   */
  async searchForDepot(
    depotId: string | null,
    status: ExpenseClaimStatus | null,
    page: number,
    limit: number,
    reviewer?: AuthenticatedUser,
  ): Promise<Page<ExpenseClaimRecord>> {
    if (depotId) {
      assertDepotAccess(reviewer, depotId);
    }
    const scope = depotId ? [depotId] : (depotScopeIds(reviewer) ?? null);
    const { items, total } = await this.claims.searchForDepot(scope, status, page, limit);
    return buildPage(await this.withReceiptLinks(items), total, page, limit);
  }

  /**
   * CA-4-49, step 3 — the receipt a reviewer is approving money against.
   *
   * `receiptUrl` is delivery-service's stored object id, and that bucket is private, so the
   * string opens nothing on its own. Each row gets a freshly minted expiring link instead.
   *
   * Fails SOFT, deliberately: a claim whose link could not be minted comes back with a null
   * receipt and the screen says there is none to show. A reviewer's list must not refuse to
   * load because a peer service is down — that would turn a missing picture into a stopped
   * payout queue.
   */
  private async withReceiptLinks(items: ExpenseClaimRecord[]): Promise<ExpenseClaimRecord[]> {
    return Promise.all(items.map((claim) => this.withReceiptLink(claim)));
  }

  /** One claim's receipt as an expiring link or null; the create, approve and reject responses go through here too. */
  private async withReceiptLink(claim: ExpenseClaimRecord): Promise<ExpenseClaimRecord> {
    if (!this.photos || !claim.receiptUrl) return claim;
    return { ...claim, receiptUrl: await this.photos.signedUrl(claim.receiptUrl) };
  }

  /**
   * Whether this receipt is one THIS platform stored.
   *
   * `isAutoApproved` treats "a receipt is attached" as proof enough to credit a courier's
   * ledger with no reviewer in the loop, and the only thing behind that was
   * `receiptUrl !== null` — so the literal string `x` bought an auto-approval. A tightening
   * to "any http(s) URL" only raised the bar to typing one.
   *
   * So the bar is where the receipt actually comes from: the object storage the courier app
   * uploads to. A courier can no longer describe a receipt into existence; they have to
   * photograph one, and the upload is what produces a URL under this prefix.
   *
   * Blank config = OFF, not "accept anything". A deployment that has not said where receipts
   * live cannot tell a real one from a typed one, and the safe reading of "I cannot tell" is
   * a claim that waits for a human.
   */
  private async receiptLooksUploaded(receiptUrl: string | null): Promise<boolean> {
    const base = this.config.receiptStorageBaseUrl;
    if (!receiptUrl || !base || !receiptUrl.startsWith(`${base}/`)) return false;
    /*
     * PYO-1 — the prefix alone was still a string a courier could TYPE, and reuse without
     * limit: `${base}/anything` credited the ledger with no human, as often as asked. Three
     * more things now have to hold, and any doubt sends the claim to a reviewer:
     *   1. the path is the shape an upload produces (`pod/<uuid>.<image ext>`),
     *   2. no other claim already carries it (one receipt, one reimbursement),
     *   3. the object is really there — asked of storage through delivery-service, which
     *      holds the bucket. Unreachable or unconfigured reads as "not proven".
     */
    const rest = receiptUrl.slice(base.length + 1);
    if (!/^(uploads\/)?pod\/[0-9a-f-]{36}\.(jpe?g|png|webp)$/i.test(rest)) return false;
    // (2) "no other claim carries it" is decided with the insert, in `createCheckingReceipt`.
    return (await this.photos?.exists(receiptUrl)) === true;
  }

  private async loadPending(id: string, reviewer?: AuthenticatedUser): Promise<ExpenseClaimRecord> {
    const claim = await this.claims.findById(id);
    if (!claim) throw new ExpenseClaimNotFoundError();
    // AUTHZ-A5: approving credits a courier's ledger. Whose depot the claim came from was
    // never asked, so any holder of `expenseApprove` could move money for any depot.
    assertDepotAccess(reviewer, claim.depotId);
    if (claim.status !== 'PENDING') throw new ExpenseClaimNotPendingError();
    return claim;
  }

  /** Idempotent credit: sourceRef "expense:<id>" means a retried approval posts nothing new. */
  private async creditLedger(claim: ExpenseClaimRecord) {
    const sourceRef = `expense:${claim.id}`;
    const existing = await this.ledger.findBySourceRef(sourceRef);
    if (existing) return existing;
    return this.ledger.create({
      courierId: claim.courierId,
      depotId: claim.depotId,
      type: 'ADJUSTMENT',
      amount: claim.amount,
      description: `Klaim pengeluaran disetujui`,
      sourceRef,
    });
  }

  /**
   * CA-2-59: the two payout-side cost lines of a depot's month, for the network P&L.
   *
   * One method because both numbers live in this service already, and one HTTP round trip
   * because the caller wants them together — a BFF that asks twice for one screen is two
   * chances for half a P&L.
   *
   * `[from, to)`, half-open, so a month boundary belongs to exactly one month. Depots with
   * nothing are absent from the maps; the caller reads that as zero, which is honest here
   * because these are sums over rows that either exist or do not.
   */
  async costsByDepot(
    depotIds: readonly string[],
    from: Date,
    to: Date,
  ): Promise<{ depotId: string; commissionIdr: number; expenseClaimIdr: number }[]> {
    const [commission, claims] = await Promise.all([
      this.ledger.commissionByDepot(depotIds, from, to),
      this.claims.approvedTotalByDepot(depotIds, from, to),
    ]);
    return depotIds.map((depotId) => ({
      depotId,
      commissionIdr: commission.get(depotId) ?? 0,
      expenseClaimIdr: claims.get(depotId) ?? 0,
    }));
  }
}
