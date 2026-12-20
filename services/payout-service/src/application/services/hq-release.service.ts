import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { AccountNameResolver } from '@hydromart/platform';

import {
  InvalidWithdrawalAmountError,
  ReleaseAlreadyRequestedError,
  ReleaseRequestNotPendingError,
  ReleaseSelfApprovalError,
  WithdrawalBelowMinimumError,
} from '../../domain/errors';
import { PayoutConfigService } from '../../config/payout-config.service';
import { accountNamesOf } from '../account-names';
import { LedgerRepository } from '../ports/ledger.repository';
import {
  ReleaseRequestRecord,
  ReleaseRequestRepository,
} from '../ports/release-request.repository';
import { PAYOUT_TOKENS } from '../tokens';
import { PayoutService } from './payout.service';

/** A release request plus who filed it, by name, for the queue screen. */
export type ReleaseRequestView = ReleaseRequestRecord & { requestedByName: string | null };

/**
 * PYO-2 — maker-checker for HQ releases (owner decision 2026-09-17).
 *
 * One FINANCE account used to release any owner's full balance to a destination it typed,
 * alone. Now the release is a REQUEST; a DIREKTUR or SUPER_ADMIN who is not the requester
 * approves it, and only then does the existing release path move the money. Both actors
 * stay on the request row, linked to the withdrawal it produced.
 */
@Injectable()
export class HqReleaseService {
  private readonly logger = new Logger(HqReleaseService.name);

  constructor(
    @Inject(PAYOUT_TOKENS.ReleaseRequestRepository)
    private readonly requests: ReleaseRequestRepository,
    @Inject(PAYOUT_TOKENS.LedgerRepository) private readonly ledger: LedgerRepository,
    private readonly payout: PayoutService,
    private readonly config: PayoutConfigService,
    // Names whoever filed the request. Optional and fail-soft: no name, not no queue.
    @Optional()
    @Inject(PAYOUT_TOKENS.AccountNames)
    private readonly accountNames?: AccountNameResolver,
  ) {}

  async request(
    ownerId: string,
    bankAccountRef: string | undefined,
    requestedBy: string,
  ): Promise<ReleaseRequestRecord> {
    PayoutService.assertLedgerPayoutOpen();
    const balance = await this.ledger.balanceFor(ownerId);
    if (!(balance > 0)) throw new InvalidWithdrawalAmountError();
    // The floor is checked HERE as well as in `requestWithdrawal`: the approver pressing the
    // button was the first place it fired, so a request FINANCE could never get paid sat in
    // the queue and the refusal landed on the director, a day later.
    if (balance < this.config.minWithdrawalIdr) {
      throw new WithdrawalBelowMinimumError(this.config.minWithdrawalIdr);
    }
    const created = await this.requests.create({
      franchiseOwnerId: ownerId,
      bankAccountRef: bankAccountRef?.trim() || null,
      amountAtRequest: balance,
      requestedBy,
    });
    if (!created) throw new ReleaseAlreadyRequestedError();
    this.logger.log(`hq.release.requested id=${created.id} owner=${ownerId} by=${requestedBy} amount=${balance}`);
    return created;
  }

  /**
   * The queue, each row with the requester's name. `requestedBy` is a FINANCE or HQ account,
   * which is why the screen's list of franchise owners could never name it.
   */
  async listPending(limit = 100): Promise<ReleaseRequestView[]> {
    const rows = await this.requests.listByStatus('PENDING', limit);
    const names = await accountNamesOf(
      this.accountNames,
      rows.map((r) => r.requestedBy),
    );
    return rows.map((r) => ({ ...r, requestedByName: names.get(r.requestedBy) ?? null }));
  }

  async approve(id: string, approverId: string): Promise<ReleaseRequestRecord> {
    PayoutService.assertLedgerPayoutOpen();
    const pending = await this.loadPending(id, approverId);
    const approved = await this.requests.decide(id, {
      status: 'APPROVED',
      decidedBy: approverId,
      reason: null,
    });
    if (!approved) throw new ReleaseRequestNotPendingError();
    let withdrawalId: string;
    try {
      withdrawalId = (await this.payout.releaseForOwner(pending.franchiseOwnerId)).id;
    } catch (error) {
      // No money moved; put the request back so it can be decided again.
      await this.requests.reopen(id);
      throw error;
    }
    this.logger.log(`hq.release.approved id=${id} by=${approverId} requestedBy=${pending.requestedBy} withdrawal=${withdrawalId}`);
    return this.requests.attachWithdrawal(id, withdrawalId);
  }

  async reject(id: string, approverId: string, reason: string | null): Promise<ReleaseRequestRecord> {
    await this.loadPending(id, approverId);
    const rejected = await this.requests.decide(id, {
      status: 'REJECTED',
      decidedBy: approverId,
      reason: reason?.trim() || null,
    });
    if (!rejected) throw new ReleaseRequestNotPendingError();
    this.logger.log(`hq.release.rejected id=${id} by=${approverId}`);
    return rejected;
  }

  private async loadPending(id: string, approverId: string): Promise<ReleaseRequestRecord> {
    const request = await this.requests.findById(id);
    if (!request || request.status !== 'PENDING') throw new ReleaseRequestNotPendingError();
    if (request.requestedBy === approverId) throw new ReleaseSelfApprovalError();
    return request;
  }
}
