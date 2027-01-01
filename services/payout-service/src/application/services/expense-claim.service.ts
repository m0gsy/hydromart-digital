import { ForbiddenException, Inject, Injectable, Optional, Logger } from '@nestjs/common';
import { AuthenticatedUser, assertDepotAccess, depotScopeIds, ownerCan } from '@hydromart/platform';

import {
  ExpenseApprovalAboveLimitError,
  ExpenseClaimNotFoundError,
  ExpenseClaimNotPendingError,
  ExpenseReceiptRequiredError,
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
import { DepotOwnershipPort } from '../ports/depot-ownership.port';
import { ExpenseClaimRecord, ExpenseClaimRepository } from '../ports/expense-claim.repository';
import { PhotoLinkPort } from '../ports/photo-link.port';
import { ExpenseClaimAlertPort } from '../ports/expense-claim-alert.port';
import { PAYOUT_TOKENS } from '../tokens';
import { Page, buildPage } from '../pagination';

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
    // Required, and before the optional ports on purpose: a build that forgot to provide it must
    // fail to start, not quietly let head office decide a franchise owner's claims.
    @Inject(PAYOUT_TOKENS.DepotOwnership) private readonly ownership: DepotOwnershipPort,
    @Optional() @Inject(PAYOUT_TOKENS.PhotoLink) private readonly photos?: PhotoLinkPort,
    // Flow 6b. Optional: without it a claim waits in the queue and nobody is woken, as before.
    @Optional() @Inject(PAYOUT_TOKENS.ExpenseClaimAlert) private readonly alert?: ExpenseClaimAlertPort,
  ) {}

  /**
   * Courier files an expense claim. It waits for a reviewer unless the amount is at or under the
   * depot's auto-approve threshold AND a receipt is attached (M20-15). That threshold is 0 by
   * default (owner decision 2026-12-30), so out of the box every claim waits for a person.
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
     * `expenseAutoApproveMaxIdr(depotId)` — the threshold under which it is approved
     * with no human in the loop. Both were read straight off the request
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
    // Owner decision 2027-01-02: no claim without a photo of the receipt, at any depot. Judged on the
    // URL alone: storage that cannot be reached must not refuse a courier who did attach one. Where no
    // base is configured (a dev box) the two cannot be told apart, so any URL passes.
    if (!receiptUrl || (this.config.receiptStorageBaseUrl && !this.isUploadUrl(receiptUrl))) {
      throw new ExpenseReceiptRequiredError();
    }
    // The storage check runs first (it is an HTTP call, which must not sit inside the claim's
    // transaction); "has this receipt already been used" is decided atomically with the insert.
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
    // Owner decision 2026-12-30: at a franchise depot nothing is approved without its owner, so
    // the automatic path is for company depots only.
    if (auto && !(await this.isCompanyDepot(depotId))) {
      auto = false;
    }
    if (!auto) {
      this.tellReviewers(claim);
      return claim;
    }
    return this.approveClaim(claim, null, 'Disetujui otomatis (di bawah ambang)');
  }

  /** Flow 6b: the accounts that may decide a waiting claim are told. Fire-and-log. */
  private tellReviewers(claim: ExpenseClaimRecord): void {
    if (!this.alert) return;
    void this.alert
      .submitted({
        claimId: claim.id,
        depotId: claim.depotId ?? null,
        amount: claim.amount,
        category: claim.category,
      })
      .catch((e: unknown) => this.logger.warn(`Claim ${claim.id} alert failed: ${(e as Error).message}`));
  }

  /** The courier hears what a reviewer decided about their claim. Fire-and-log, like `tellReviewers`. */
  private tellCourier(claim: ExpenseClaimRecord): void {
    if (!this.alert) return;
    void this.alert
      .decided({
        claimId: claim.id,
        courierId: claim.courierId,
        amount: claim.amount,
        category: claim.category,
        approved: claim.status === 'APPROVED',
        reason: claim.reviewNote,
      })
      .catch((e: unknown) => this.logger.warn(`Claim ${claim.id} outcome not told: ${(e as Error).message}`));
  }

  /**
   * Approval is the status change and nothing else (owner decision 2026-12-30).
   *
   * An approved claim is paid in cash out of the depot's till and shows as "Keluar" in the depot
   * cash book. It used to credit the courier's earnings balance as well, which paid the same
   * claim a second time when that balance was withdrawn.
   *
   * PYO-4 still holds: the change happens only while the claim is PENDING, so of two reviewers
   * acting at once the loser is told so and changes nothing.
   */
  private async approveClaim(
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
    return approved;
  }

  /** The depot cash book's "Keluar": one depot's claims approved in `[from, to)`, oldest first. */
  async approvedForDepot(
    depotId: string,
    from: Date,
    to: Date,
  ): Promise<
    {
      id: string;
      category: ExpenseCategory;
      amountIdr: number;
      description: string;
      reviewedAt: string;
      /** Who asked for the money and who approved it: the closing report names both. */
      courierId: string;
      reviewedBy: string | null;
    }[]
  > {
    const rows = await this.claims.approvedInWindow(depotId, from, to);
    return rows.map((c) => ({
      id: c.id,
      category: c.category,
      amountIdr: Math.round(c.amount),
      description: c.description,
      // APPROVED is only ever written together with reviewedAt (`markReviewed`).
      reviewedAt: (c.reviewedAt as Date).toISOString(),
      courierId: c.courierId,
      reviewedBy: c.reviewedBy,
    }));
  }

  /** The most open claims the closing report lists for one depot; past it the answer says it was cut. */
  static readonly PENDING_CAP = 200;

  /**
   * The closing report's "still waiting": one depot's PENDING claims, oldest first. `truncated`
   * says more are waiting than listed, so a cut list is never read as the whole of it.
   */
  async pendingForDepot(depotId: string): Promise<{
    items: {
      id: string;
      category: ExpenseCategory;
      amountIdr: number;
      description: string;
      courierId: string;
      createdAt: string;
    }[];
    truncated: boolean;
  }> {
    const cap = ExpenseClaimService.PENDING_CAP;
    const rows = await this.claims.pendingForDepot(depotId, cap + 1);
    return {
      items: rows.slice(0, cap).map((c) => ({
        id: c.id,
        category: c.category,
        amountIdr: Math.round(c.amount),
        description: c.description,
        courierId: c.courierId,
        createdAt: c.createdAt.toISOString(),
      })),
      truncated: rows.length > cap,
    };
  }

  /** Reviewer approves a pending claim. No money moves here: it is paid in cash at the depot. */
  async approve(
    id: string,
    reviewerId: string,
    note?: string,
    reviewer?: AuthenticatedUser,
  ): Promise<ExpenseClaimRecord> {
    const { claim, asAssistant } = await this.loadPending(id, reviewer);
    // PYO-5: one depot manager approved any amount. Above the network ceiling the claim is
    // FINANCE's (or a super admin's) to decide; rejecting stays open to the depot-level reviewer.
    //
    // Every reviewer but those two is held to it, not just the literal MANAGER: a custom role granted
    // the capability would otherwise be uncapped by omission. A franchise owner is excused at a depot
    // they own (owner, 2026-12-29): the claim is paid out of their own depot (`loadPending` checked it).
    //
    // So is the assistant supervisor recorded for the depot (owner, 2027-01-02: "mau berapapun").
    if (
      reviewer &&
      !asAssistant &&
      reviewer.role !== 'FINANCE' &&
      reviewer.role !== 'SUPER_ADMIN' &&
      !ownerCan(reviewer, 'ownerMoney', claim.depotId)
    ) {
      const limit = this.config.expenseManagerApproveMaxIdr;
      if (claim.amount > limit) throw new ExpenseApprovalAboveLimitError(limit);
    }
    const approved = await this.approveClaim(claim, reviewerId, note ?? null);
    this.tellCourier(approved);
    return this.withReceiptLink(approved);
  }

  /** Reviewer rejects a pending claim. */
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
    this.tellCourier(rejected);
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
   * `isAutoApproved` treats "a receipt is attached" as proof enough to approve a claim
   * with no reviewer in the loop, and the only thing behind that was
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
  private async receiptLooksUploaded(receiptUrl: string): Promise<boolean> {
    /*
     * PYO-1 — the prefix alone was still a string a courier could TYPE, and reuse without
     * limit: `${base}/anything` was approved with no human, as often as asked. Three
     * more things now have to hold, and any doubt sends the claim to a reviewer:
     *   1. the path is the shape an upload produces (`isUploadUrl`),
     *   2. no other claim already carries it (one receipt, one reimbursement),
     *   3. the object is really there — asked of storage through delivery-service, which
     *      holds the bucket. Unreachable or unconfigured reads as "not proven".
     */
    if (!this.isUploadUrl(receiptUrl)) return false;
    // (2) "no other claim carries it" is decided with the insert, in `createCheckingReceipt`.
    return (await this.photos?.exists(receiptUrl)) === true;
  }

  /** The URL an upload produces: `pod/<uuid>.<image ext>` in the configured bucket. */
  private isUploadUrl(receiptUrl: string): boolean {
    const base = this.config.receiptStorageBaseUrl;
    if (!base || !receiptUrl.startsWith(`${base}/`)) return false;
    return /^(uploads\/)?pod\/[0-9a-f-]{36}\.(jpe?g|png|webp)$/i.test(receiptUrl.slice(base.length + 1));
  }

  /** The claim, if it is this reviewer's to decide, and whether they are the depot's recorded assistant. */
  private async loadPending(
    id: string,
    reviewer?: AuthenticatedUser,
  ): Promise<{ claim: ExpenseClaimRecord; asAssistant: boolean }> {
    const claim = await this.claims.findById(id);
    if (!claim) throw new ExpenseClaimNotFoundError();
    // AUTHZ-A5: approving takes cash out of a depot's till. Whose depot the claim came from was
    // never asked, so any holder of `expenseApprove` could move money for any depot.
    assertDepotAccess(reviewer, claim.depotId);
    const asAssistant = await this.assertDecidesHere(reviewer, claim.depotId);
    if (claim.status !== 'PENDING') throw new ExpenseClaimNotPendingError();
    return { claim, asAssistant };
  }

  /**
   * Whether a claim filed at this depot may be approved with no person: only when depot-service
   * says the depot is the company's. A lookup that fails answers no rather than throwing: the
   * courier's claim is already filed and must stay so, and "cannot tell" is not "company depot",
   * so it waits for a person. A claim of no depot has no owner to protect.
   */
  private async isCompanyDepot(depotId: string | null): Promise<boolean> {
    if (!depotId) return true;
    try {
      return (await this.ownership.franchiseOwnersOf(depotId)) === null;
    } catch {
      return false;
    }
  }

  /**
   * Owner decision 2026-12-30: at a franchise depot the claim is decided (approved OR rejected)
   * by that depot's own franchise owner. The cash leaves the owner's till, so a manager or
   * finance at head office does not decide it; a super admin stays as the fallback.
   *
   * Owner decision 2027-01-01: at a company depot it is decided by the depot's assistant supervisor,
   * with the same fallback. A company depot with none recorded stays head office's.
   *
   * The reviewer is matched against the depot's RECORDED owners or assistant, not against their
   * role, so it holds whatever a role's reach is set to. A claim of no depot has no owner to ask, and a
   * call with no reviewer is this service's own (a test, a job), as everywhere else here.
   *
   * Answers whether the reviewer is that recorded assistant, who has no ceiling.
   */
  private async assertDecidesHere(
    reviewer: AuthenticatedUser | undefined,
    depotId: string | null,
  ): Promise<boolean> {
    if (!reviewer || !depotId || reviewer.role === 'SUPER_ADMIN') return false;
    const owners = await this.ownership.franchiseOwnersOf(depotId);
    if (owners) {
      if (owners.includes(reviewer.sub)) return false;
      throw new ForbiddenException('Klaim di depot waralaba diputuskan oleh pemilik waralabanya.');
    }
    const assistant = await this.ownership.assistantOf(depotId);
    if (assistant && assistant !== reviewer.sub) {
      throw new ForbiddenException('Klaim ini diputuskan oleh asisten supervisor depotnya.');
    }
    return assistant !== null;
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
