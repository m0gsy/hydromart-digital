import { Inject, Injectable, Logger, Optional } from '@nestjs/common';

import { can } from '@hydromart/access';

import {
  Approval,
  ApprovalPayload,
  ApprovalStatus,
  ApprovalType,
  needsApproval,
  subjectLabelOf,
} from '../../domain/approval';
import {
  ApprovalAlreadyDecidedError,
  ApprovalNotFoundError,
  ApprovalSelfDecideError,
  DepotNotFoundError,
} from '../../domain/errors';
import { DepotConfigService } from '../../config/depot-config.service';
import { ApprovalRepository, PendingCounts } from '../ports/approval.repository';
import { DepotRepository } from '../ports/depot.repository';
import { HIERARCHY_REPOSITORY, HierarchyRepository } from '../ports/hierarchy.repository';
import { CustomerNotificationPort } from '../ports/customer-notification.port';
import { AccountRolesPort } from '../ports/account-roles.port';
import { DEPOT_TOKENS } from '../tokens';

export interface CreateApprovalInput {
  depotId: string;
  type: ApprovalType;
  title: string;
  subjectRef?: string | null;
  /** Signed rupiah at stake (loss/refund/shortfall). */
  amountIdr: number;
  payload?: ApprovalPayload;
}

/**
 * Largest rupiah figure an approval can carry: the column is a Postgres INT4.
 *
 * A gallon return of 100,000 empties at Rp1,000,000 each is Rp99,999,000,000, which the column
 * cannot hold — Prisma answered "Unable to fit integer value into an INT4" and the request was a
 * 500. By then the return and its stock movement were already written, so the caller got an error
 * for a change that had happened. An approval this size is far past any auto-pass threshold either
 * way, so the figure is capped rather than refused: it still lands PENDING for a human, which is
 * the point of the queue.
 */
export const MAX_APPROVAL_AMOUNT_IDR = 2_147_483_647;

export type ApprovalDecision = 'APPROVE' | 'REJECT' | 'HOLD';

const DECISION_STATUS: Record<ApprovalDecision, ApprovalStatus> = {
  APPROVE: ApprovalStatus.APPROVED,
  REJECT: ApprovalStatus.REJECTED,
  HOLD: ApprovalStatus.HELD,
};

/**
 * Depot-manager approval queue (design 1c/2a-2c/10c/12a). Value decisions (opname loss,
 * deposit refund, COD shortfall) land here; small ones auto-pass (mirrors payout's
 * expense auto-approve), larger ones wait PENDING for a Tolak/Tahan/Setujui decision.
 */
@Injectable()
export class ApprovalService {
  constructor(
    @Inject(DEPOT_TOKENS.ApprovalRepository) private readonly approvals: ApprovalRepository,
    @Inject(DEPOT_TOKENS.DepotRepository) private readonly depots: DepotRepository,
    private readonly config: DepotConfigService,
    @Optional() @Inject(HIERARCHY_REPOSITORY) private readonly hierarchy?: HierarchyRepository,
    @Optional()
    @Inject(DEPOT_TOKENS.CustomerNotification)
    private readonly notifications?: CustomerNotificationPort,
    // Optional like the other two: without it the notice falls back to the top of the chain.
    @Optional()
    @Inject(DEPOT_TOKENS.AccountRoles)
    private readonly roles?: AccountRolesPort,
  ) {}

  private readonly logger = new Logger(ApprovalService.name);

  /** A supervision chain is four levels deep (depot, assistant, supervisor, manager). */
  private static readonly CHAIN_LIMIT = 6;

  /**
   * Tell the people who can decide it that an item is waiting.
   *
   * The candidates are the depot's supervision chain - assistant supervisor, then up through
   * whoever each one reports to - and the ones told are those whose ROLE holds `approvals`
   * (managers, and the superuser), because a supervisor in the chain cannot decide it and a
   * notice they cannot act on is noise. The depot's own staff are not told: they raised it, and
   * `ApprovalSelfDecideError` stops them signing it off.
   *
   * If the roles cannot be read, the top of the chain is told instead - the old rule, and the
   * likeliest manager. A depot with no assistant supervisor has no chain and nobody is paged
   * rather than somebody guessed. Fail-soft: the item is already saved.
   */
  private async notifyApprover(approval: Approval): Promise<void> {
    if (!this.hierarchy || !this.notifications) return;
    try {
      const depot = await this.depots.findById(approval.depotId, false);
      if (!depot) return;
      const chain: string[] = [];
      let current = depot.assistantSupervisorId;
      for (let hops = 0; current && hops < ApprovalService.CHAIN_LIMIT; hops++) {
        if (chain.includes(current)) break; // a cycle in the data must not loop the request
        chain.push(current);
        current = await this.hierarchy.superiorOf(current);
      }
      if (chain.length === 0) return;

      const roles = this.roles ? await this.roles.rolesOf(chain) : null;
      const deciders = roles
        ? chain.filter((id) => can('approvals', roles.get(id)))
        : [chain[chain.length - 1]!];
      const recipients = deciders.filter((id) => id !== approval.submittedBy);
      if (recipients.length === 0) return;

      // crm requires some phone on the call; the push itself is addressed by account id.
      const phone = this.config.alertPhone;
      if (!phone) return;
      const vars = {
        title: approval.title,
        depot: depot.name,
        amount: `Rp ${Math.abs(approval.amountIdr).toLocaleString('id-ID')}`,
        approvalId: approval.id,
      };
      await Promise.all(
        recipients.map((id) => this.notifications!.send('APPROVAL_REQUESTED', phone, id, vars)),
      );
    } catch (error) {
      this.logger.warn(`Approval ${approval.id} notice not sent: ${(error as Error).message}`);
    }
  }

  private async requireDepot(depotId: string): Promise<void> {
    if (!(await this.depots.exists(depotId))) {
      throw new DepotNotFoundError();
    }
  }

  private async require(id: string): Promise<Approval> {
    const found = await this.approvals.findById(id);
    if (!found) throw new ApprovalNotFoundError();
    return found;
  }

  /** What the console and the app are handed: the item, with its subject said in words. */
  private labelled(approval: Approval): Approval {
    return { ...approval, subjectLabel: subjectLabelOf(approval) };
  }

  async create(input: CreateApprovalInput, submittedBy: string): Promise<Approval> {
    await this.requireDepot(input.depotId);
    const threshold = this.config.approvalAutoPassIdr(input.depotId);
    const amountIdr = Math.max(
      -MAX_APPROVAL_AMOUNT_IDR,
      Math.min(MAX_APPROVAL_AMOUNT_IDR, input.amountIdr),
    );
    const autoPass = !needsApproval(amountIdr, threshold);
    const now = new Date();
    const created = await this.approvals.create({
      depotId: input.depotId,
      type: input.type,
      status: autoPass ? ApprovalStatus.APPROVED : ApprovalStatus.PENDING,
      title: input.title,
      submittedBy,
      subjectRef: input.subjectRef ?? null,
      amountIdr,
      payload: input.payload ?? {},
      autoPassThreshold: threshold,
      decisionNote: autoPass ? 'Disetujui otomatis (di bawah ambang)' : null,
      decidedBy: null,
      decidedAt: autoPass ? now : null,
    });
    // Only an item that is actually waiting is news; one that auto-passed needs no one.
    if (created.status === ApprovalStatus.PENDING) await this.notifyApprover(created);
    return this.labelled(created);
  }

  /**
   * `create`, unless this subject already has an approval of this type. For paths that are
   * retried (a replayed ledger write): the retry finishes the approval the first call died
   * before raising, and never doubles one it did raise.
   */
  // ponytail: the read is the fast path; the race is closed by the partial unique index
  // approvals_once_per_event (GALLON_VARIANCE / DEPOSIT_REFUND), whose violation means "already there".
  // Where that index was skipped (dirty data at migrate time) the old read-then-create window remains.
  async createOnce(input: CreateApprovalInput, submittedBy: string): Promise<Approval | null> {
    if (
      input.subjectRef &&
      (await this.approvals.findBySubject(input.depotId, input.type, input.subjectRef))
    ) {
      return null;
    }
    try {
      return await this.create(input, submittedBy);
    } catch (error) {
      if ((error as { code?: string })?.code !== 'P2002') throw error;
      this.logger.log(
        `Approval ${input.type} for ${input.subjectRef ?? '-'} already raised by a concurrent call; not doubled`,
      );
      return null;
    }
  }

  async list(depotId: string, status?: ApprovalStatus): Promise<Approval[]> {
    await this.requireDepot(depotId);
    return (await this.approvals.listForDepot(depotId, status)).map((a) => this.labelled(a));
  }

  async get(id: string): Promise<Approval> {
    return this.labelled(await this.require(id));
  }

  /**
   * Manager decision: APPROVE / REJECT / HOLD. Terminal items cannot be re-decided.
   *
   * CA-2-20, owner decision D7: nor can the person who raised it.
   *
   * `submittedBy` is the account that performed the act being reviewed — the stock count
   * whose loss this is, the gallon return whose refund this is — and every one of those
   * acts is reachable by a MANAGER, who is also the role that holds `approvals`. So one
   * account could count a shortfall, raise the item for it, and sign it off, and the ledger
   * would show two names that were the same name. HOLD is refused with the rest: parking
   * your own item is still a decision about it.
   *
   * The refusal is the escalation. Nothing is deleted and no status is invented: the item
   * stays PENDING, in the same queue, for the next `approvals` holder — another manager, or
   * above a lone manager the superuser — to decide. Paired with `approvalThresholdWrite`,
   * which stops the same person from simply raising the bar until nothing is reviewed.
   */
  /**
   * DEP-05: what to undo when an item of this type is REJECTED. Registered by the service that
   * owns the effect (inventory owns the opname), not imported here, because the dependency runs
   * the other way: inventory raises approvals through this service.
   */
  private readonly reversals = new Map<
    ApprovalType,
    (approval: Approval, decidedBy: string) => Promise<void>
  >();

  registerReversal(
    type: ApprovalType,
    reverse: (approval: Approval, decidedBy: string) => Promise<void>,
  ): void {
    this.reversals.set(type, reverse);
  }

  async decide(
    id: string,
    decision: ApprovalDecision,
    note: string | null,
    decidedBy: string,
  ): Promise<Approval> {
    const current = await this.require(id);
    if (current.status === ApprovalStatus.APPROVED || current.status === ApprovalStatus.REJECTED) {
      throw new ApprovalAlreadyDecidedError();
    }
    if (current.submittedBy === decidedBy) {
      throw new ApprovalSelfDecideError();
    }
    const status = DECISION_STATUS[decision];
    const decided = await this.approvals.decideIfOpen(id, {
      status,
      decisionNote: note ?? null,
      decidedBy,
      // HELD is not a final decision — keep decidedAt null until it's approved/rejected.
      decidedAt: status === ApprovalStatus.HELD ? null : new Date(),
    });
    // Lost to another manager's decision that landed between our read and our write.
    if (!decided) throw new ApprovalAlreadyDecidedError();
    // DEP-05: a rejection says "this should not have happened" - undo it where we know how. The
    // claim above is atomic, so exactly one rejection reaches here per item. A failed reversal
    // does not take the rejection back: the decision stands, and the failure is logged loudly
    // for a person to finish, instead of leaving the item pending forever.
    const reverse = decided.status === ApprovalStatus.REJECTED ? this.reversals.get(decided.type) : undefined;
    if (reverse) {
      try {
        await reverse(decided, decidedBy);
      } catch (error) {
        this.logger.error(
          `Approval ${decided.id} (${decided.type}) was rejected but its effect could not be reversed: ${(error as Error).message}`,
        );
      }
    }
    return this.labelled(decided);
  }

  async counts(depotId: string): Promise<{ total: number; byType: PendingCounts }> {
    await this.requireDepot(depotId);
    const byType = await this.approvals.pendingCounts(depotId);
    const total = Object.values(byType).reduce((sum, n) => sum + n, 0);
    return { total, byType };
  }
}
