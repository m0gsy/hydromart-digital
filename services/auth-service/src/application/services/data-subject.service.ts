import { PERSONAL_DATA_SOURCES, type PersonalDataSource } from '../ports/personal-data-source.port';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  Optional,
} from '@nestjs/common';
import { reportDegraded } from '@hydromart/platform';

import {
  AccountHasOpenOrdersError,
  AlreadyRestrictedError,
  CustomerNotFoundError,
  DataExportApprovalExpiredError,
  DataExportNotApprovedError,
  DataSubjectRequestAlreadyDecidedError,
  DataSubjectRequestNotFoundError,
  DuplicateDataSubjectRequestError,
} from '../../domain/errors/auth.errors';
import { CustomerStatus } from '../../domain/customer/customer-status.enum';
import { Role } from '../../domain/customer/role.enum';
import { HR_DIRECTORY_PORT, HrDirectoryPort } from '../ports/hr-directory.port';
import { OPEN_ORDERS_PORT, OpenOrdersPort } from '../ports/open-orders.port';
import { OWNED_DEPOTS_PORT, OwnedDepotsPort } from '../ports/owned-depots.port';
import {
  DataSubjectRequestRecord,
  DataSubjectRequestStatus,
  DataSubjectRequestType,
  anonymisedIdentity,
  CLAIM_STALE_MS,
  DEADLINE_ALERT_MS,
  isApprovable,
  isDecidable,
} from '../../domain/data-subject/data-subject-request';
import {
  ERASURE_EXECUTORS,
  ERASURE_EXEMPTIONS,
  ErasureExecutor,
  ErasureExemption,
  ErasureOutcome,
  ErasureSubject,
} from '../ports/erasure-executor.port';
import { ConsentService } from './consent.service';
import { CustomerDataPort } from '../ports/customer-data.port';
import { CustomerRepository } from '../ports/customer.repository';
import { DataSubjectRequestRepository } from '../ports/data-subject-request.repository';
import { AUTH_TOKENS } from '../tokens';
import { AuditService } from './audit.service';

/** Audit actions for the PDP queue — greppable and stable. */
export const PDP_AUDIT = {
  REQUESTED: 'pdp.request.created',
  EXPORTED: 'pdp.request.exported',
  DELETED: 'pdp.request.anonymised',
  REJECTED: 'pdp.request.rejected',
  RESTRICTED: 'pdp.request.restricted',
  RESTRICTION_LIFTED: 'pdp.restriction.lifted',
  /**
   * HQ deleting a staff account. Deliberately NOT `pdp.request.anonymised`: both run the
   * same machinery, but "the owner asked for it" and "an admin did it" answer different
   * questions, and an audit that mixes them cannot tell them apart afterwards.
   */
  STAFF_DELETED: 'staff.account.deleted',
} as const;

export interface DataExport {
  exportedAt: string;
  account: Record<string, unknown>;
  /** Every consent decision, so the export proves what was agreed and when. */
  consents: unknown[];
  /** What customer-service holds: profile, addresses, payment-method labels. */
  customer: Record<string, unknown>;
  /**
   * What the other services hold, one section each (subscriptions, deliveries, orders, payments,
   * points). A service that does not answer is named, not dropped.
   */
  held: Record<string, unknown>;
  /** What we hold that this copy leaves out, and why, so the reader is not left guessing. */
  notIncluded: string[];
}

/**
 * UU PDP tahap 1 (item 13): the customer asks, HEAD OFFICE decides, the system executes.
 *
 * Approving an EXPORT builds the payload on the spot rather than storing it — a stored
 * copy of everything we hold about a person is a second copy to leak, and the request
 * row is the audit trail either way.
 */
/**
 * CA-3-54, owner decision 2026-09-04: how long an approved export stays downloadable.
 *
 * Seven days, counted from `processedAt`. The payload is rebuilt at download time, so this
 * is what stops one approval becoming a standing subscription to the customer's data.
 */
const EXPORT_APPROVAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

@Injectable()
export class DataSubjectService implements OnApplicationBootstrap {
  private readonly logger = new Logger(DataSubjectService.name);

  constructor(
    @Inject(AUTH_TOKENS.DataSubjectRequestRepository)
    private readonly requests: DataSubjectRequestRepository,
    @Inject(AUTH_TOKENS.CustomerRepository) private readonly customers: CustomerRepository,
    @Inject(AUTH_TOKENS.CustomerDataPort) private readonly customerData: CustomerDataPort,
    private readonly audit: AuditService,
    private readonly consents: ConsentService,
    // Optional so existing construction sites (and the PDP specs) are untouched; the staff
    // deletion path logs and continues when it is absent rather than half-failing.
    @Optional() @Inject(HR_DIRECTORY_PORT) private readonly hr?: HrDirectoryPort,
    // Optional for the same reason as `hr`: every existing construction site (and the PDP
    // specs) keeps working, and an absent registry reports nothing rather than half-failing.
    @Optional() @Inject(ERASURE_EXECUTORS) private readonly erasers?: ErasureExecutor[],
    @Optional() @Inject(ERASURE_EXEMPTIONS) private readonly exemptions?: ErasureExemption[],
    // Optional like the others so existing construction sites compile; the module always
    // provides it, and an absent port means "no check" only in unit tests that do not care.
    @Optional() @Inject(OPEN_ORDERS_PORT) private readonly openOrders?: OpenOrdersPort,
    // AUT-07: only the franchise-owner deletion path asks it; absent = no check (unit specs).
    @Optional() @Inject(OWNED_DEPOTS_PORT) private readonly ownedDepots?: OwnedDepotsPort,
    // Optional like the registry above: absent in the unit specs that do not care.
    @Optional() @Inject(PERSONAL_DATA_SOURCES) private readonly sources?: PersonalDataSource[],
  ) {}

  onApplicationBootstrap(): void {
    void this.checkDeadlines();
    // Unref'd, so it never holds the process.
    setInterval(() => void this.checkDeadlines(), 60 * 60_000).unref();
  }

  /**
   * F-019: the 3x24 hours were printed on the queue and watched by nobody. While any request has
   * waited 48, ops/alert-rules.yml ServiceDegraded says so (pdp-deadline), and it clears by itself
   * within the hour after the queue is answered. Never throws: a failed look must not take auth down.
   */
  async checkDeadlines(now: Date = new Date()): Promise<void> {
    try {
      const waiting = await this.requests.countOpenBefore(new Date(now.getTime() - DEADLINE_ALERT_MS));
      reportDegraded('pdp-deadline', waiting > 0);
    } catch (error) {
      this.logger.warn(`PDP deadline check failed: ${(error as Error).message}`);
    }
  }

  /** Raise a request. A second one of the same type while the first is open is refused. */
  async request(
    customerId: string,
    type: DataSubjectRequestType,
    reason: string | null,
  ): Promise<DataSubjectRequestRecord> {
    const open = await this.requests.findOpen(customerId, type);
    if (open) throw new DuplicateDataSubjectRequestError();

    if (type === 'RESTRICT' && (await this.consents.restrictedSince(customerId))) {
      throw new AlreadyRestrictedError();
    }

    /*
     * The controller already limits this route to CUSTOMER, but a service that trusts its
     * only caller stays correct until the second caller. A staff login is erased through the
     * staff console (`deleteStaffAccount`), which also closes the employee record and keeps
     * the last-super-admin guard; a request raised here would skip all of that.
     */
    if (type === 'DELETE') {
      const account = await this.customers.findById(customerId);
      if (account && account.role !== Role.CUSTOMER) {
        throw new BadRequestException(
          'Akun staf dihapus oleh HQ lewat konsol staf, bukan lewat permintaan PDP.',
        );
      }
    }

    const created = await this.requests.create({ customerId, type, reason });
    await this.audit.record({
      customerId,
      action: PDP_AUDIT.REQUESTED,
      success: true,
      ipAddress: null,
      userAgent: null,
      metadata: { requestId: created.id, type },
    });
    return created;
  }

  listMine(customerId: string): Promise<DataSubjectRequestRecord[]> {
    return this.requests.listByCustomer(customerId);
  }

  /**
   * The staff queue, each row carrying the name of whoever raised it (§G-3). It used to
   * carry the customer id alone, so HQ decided a deletion request against eight hex
   * characters — the one queue where knowing who is asking is the whole job.
   *
   * The names come from this service's own accounts table, so there is nothing to fail
   * open on; an account that no longer exists (a completed DELETE) simply has none.
   */
  async listForStaff(status?: DataSubjectRequestStatus): Promise<
    (DataSubjectRequestRecord & {
      customerName: string | null;
      /** True when the requester holds a staff role NOW — approving erases a working login. */
      customerIsStaff: boolean;
    })[]
  > {
    const rows = await this.requests.listForStaff(status);
    const accounts = await this.customers.findByIds([...new Set(rows.map((r) => r.customerId))]);
    const names = new Map(accounts.map((a) => [a.id, a.fullName ?? null]));
    // Live accounts only: a completed DELETE is anonymised and keeps the role it had, but
    // there is nothing left to warn about on a request that is already decided.
    const staff = new Set(
      accounts
        .filter((a) => a.role !== Role.CUSTOMER && a.status !== CustomerStatus.DELETED)
        .map((a) => a.id),
    );
    return rows.map((r) => ({
      ...r,
      customerName: names.get(r.customerId) ?? null,
      customerIsStaff: staff.has(r.customerId),
    }));
  }

  /**
   * Approve: run the right, then close the request. The side effect happens FIRST — if
   * the anonymisation fails, the request stays PENDING and can be retried, rather than
   * being marked done over data that was never touched.
   */
  async approve(
    id: string,
    staffId: string,
    options: { force?: boolean } = {},
  ): Promise<{ request: DataSubjectRequestRecord; export?: DataExport }> {
    const found = await this.approvableOrThrow(id);

    if (found.type === 'EXPORT') {
      await this.claimOrThrow(id, staffId);
      let payload: DataExport;
      let request: DataSubjectRequestRecord;
      try {
        payload = await this.buildExport(found.customerId);
        request = await this.requests.decide({
          id,
          status: 'COMPLETED',
          processedBy: staffId,
          reason: null,
          from: 'IN_PROGRESS',
        });
      } catch (error) {
        await this.requests.release(id, staffId);
        throw error;
      }
      await this.audit.record({
        customerId: staffId,
        action: PDP_AUDIT.EXPORTED,
        success: true,
        ipAddress: null,
        userAgent: null,
        metadata: { requestId: id, subject: found.customerId },
      });
      return { request, export: payload };
    }

    if (found.type === 'RESTRICT') {
      await this.claimOrThrow(id, staffId);
      let request: DataSubjectRequestRecord;
      try {
        await this.consents.restrict(found.customerId);
        request = await this.requests.decide({
          id,
          status: 'COMPLETED',
          processedBy: staffId,
          reason: null,
          from: 'IN_PROGRESS',
        });
      } catch (error) {
        await this.requests.release(id, staffId);
        throw error;
      }
      await this.audit.record({
        customerId: staffId,
        action: PDP_AUDIT.RESTRICTED,
        success: true,
        ipAddress: null,
        userAgent: null,
        metadata: { requestId: id, subject: found.customerId },
      });
      return { request };
    }

    /*
     * Owner decision 2026-10-14. Before ANY side effect: an order in flight needs the person
     * on the other end of it. A failed lookup refuses too (fail closed) — erasing the
     * identity behind a delivery is not undoable, and a refused approval is a retry.
     * `force` is the controller's to grant, and only to SUPER_ADMIN.
     */
    let forcedOver: number | null = null;
    if (this.openOrders) {
      const open = await this.openOrders.countOpen(found.customerId);
      if (open > 0) {
        if (!options.force) throw new AccountHasOpenOrdersError(open);
        forcedOver = open;
      }
    }

    // Claimed only now, after every refusal above: a refusal leaves the request PENDING. From
    // here on a second approval cannot start (it would erase twice); a crash leaves IN_PROGRESS,
    // which resumes once the claim is stale.
    await this.claimOrThrow(id, staffId);

    /*
     * A request outlives the role of whoever raised it: a customer asks, waits in the queue,
     * is hired, and the approval lands on a staff login. The customer path below erased the
     * auth account and nothing else, so the employee row stayed ACTIVE behind a dead login
     * and the number re-registered as a plain CUSTOMER on the next sign-in (HR-0063, HR-0042).
     * Such an account is erased by the staff path, which owns the employee half and the
     * guards (own account, last super admin, franchise owner holding depots).
     */
    try {
      const account = await this.customers.findById(found.customerId);
      if (account && account.role !== Role.CUSTOMER) {
        await this.deleteStaffAccount(found.customerId, staffId);
        const staffRequest = await this.requests.decide({
          id,
          status: 'COMPLETED',
          processedBy: staffId,
          reason: null,
          from: 'IN_PROGRESS',
        });
        return { request: staffRequest };
      }
    } catch (error) {
      await this.requests.release(id, staffId);
      throw error;
    }

    let coverage: Awaited<ReturnType<DataSubjectService['eraseEverywhere']>>;
    let request: DataSubjectRequestRecord;
    try {
      await this.customerData.anonymise(found.customerId);
      // Read BEFORE `anonymiseCustomer` below: half the rows that survived erasure are keyed
      // on a phone with a null customerId, and once the account is scrubbed that key is gone.
      const account = await this.customers.findById(found.customerId);
      coverage = await this.eraseEverywhere({
        customerId: found.customerId,
        phone: account?.phone ?? null,
      });
      await this.requests.anonymiseCustomer(found.customerId, anonymisedIdentity(found.customerId));
      request = await this.requests.decide({
        id,
        status: 'COMPLETED',
        processedBy: staffId,
        reason: null,
        from: 'IN_PROGRESS',
      });
    } catch (error) {
      // A run that THREW is retryable straight away, exactly as before the claim existed. Only a
      // run that died without throwing (a crashed process) is left IN_PROGRESS to resume when stale.
      await this.requests.release(id, staffId);
      throw error;
    }
    await this.audit.record({
      customerId: staffId,
      action: PDP_AUDIT.DELETED,
      success: true,
      ipAddress: null,
      userAgent: null,
      // The coverage report rides on the audit row, so "what was actually erased" is a
      // question the trail can answer months later without re-running anything.
      metadata: {
        requestId: id,
        subject: found.customerId,
        coverage,
        ...(forcedOver !== null ? { forced: true, openOrders: forcedOver } : {}),
      },
    });
    return { request };
  }

  /**
   * Fan the erasure out across every service the registry names, and REPORT the rest.
   *
   * The shape is `purge-executor.registry.ts`, and so is the rule it exists for: a dataset
   * with no executor is `UNENFORCED`, never skipped in silence. Before this, erasure was
   * one call to customer-service, and `docs/AUDIT_L3.md` §4.2 counted what that left
   * standing — 4.124 rows across eight tables, including 21 subscriptions still placing
   * orders to the phone number of somebody who had asked to be forgotten.
   *
   * Never throws. The account is already anonymised by the time this runs, and raising
   * here would report a failure for a deletion that has in fact largely happened. A
   * failed executor is recorded as `FAILED` with its message, which is a row a human can
   * act on — unlike an exception that rolls the whole request back to PENDING and loses
   * which halves succeeded.
   */
  private async eraseEverywhere(subject: ErasureSubject): Promise<ErasureOutcome[]> {
    const outcomes: ErasureOutcome[] = (this.exemptions ?? []).map((e) => ({
      dataset: e.dataset,
      coverage: 'EXEMPT' as const,
      rows: null,
      note: e.reason,
    }));

    for (const executor of this.erasers ?? []) {
      if (!executor.configured) {
        outcomes.push({
          dataset: executor.dataset,
          coverage: 'UNENFORCED',
          rows: null,
          note: executor.unenforcedReason ?? 'Owner service is not configured in this environment.',
        });
        this.logger.warn(`Erasure UNENFORCED for ${executor.dataset}: owner not configured`);
        continue;
      }
      try {
        const rows = await executor.erase(subject);
        outcomes.push({ dataset: executor.dataset, coverage: 'ERASED', rows, note: '' });
      } catch (error) {
        const note = (error as Error).message;
        outcomes.push({ dataset: executor.dataset, coverage: 'FAILED', rows: null, note });
        this.logger.error(`Erasure FAILED for ${executor.dataset}: ${note}`);
      }
    }
    return outcomes;
  }

  /**
   * HQ deleting a staff account (Fase 6). A new TRIGGER for the machinery above, not a
   * second implementation of it: the same cross-service anonymisation runs, so there is one
   * definition of what "deleted" means.
   *
   * Soft delete. A real row deletion is impossible here — orders, deliveries, payroll and
   * commissions across a dozen services hold this `customerId` with no foreign key, so
   * removing the row would leave references nobody can resolve. `DELETED` already refuses
   * login and is already filtered out of the staff directory.
   *
   * Money stays. Payroll, bonuses, deductions and loans keep their rows without an owner,
   * under the same FINANCIAL retention the departed-staff sweep uses; biometrics,
   * attendance and performance reviews go, exactly as in that sweep.
   *
   * Two guards, both because this cannot be undone: nobody deletes their own account (the
   * one account guaranteed to be signed in), and the last SUPER_ADMIN cannot be deleted —
   * that would leave a system nobody can administer, including to undo this.
   */
  async deleteStaffAccount(
    targetId: string,
    actorId: string,
  ): Promise<{ deleted: true; employeeAnonymised: boolean }> {
    if (targetId === actorId) {
      throw new BadRequestException('Akun sendiri tidak bisa dihapus.');
    }
    const target = await this.customers.findById(targetId);
    if (!target) {
      throw new CustomerNotFoundError();
    }
    // B-5: this route is the STAFF console's delete, and its siblings (`setStaffDepot`,
    // `setStaffActiveInternal`) both refuse a customer. Without the same refusal a
    // SUPER_ADMIN could erase an end customer through it — skipping the PDP request queue
    // that exists to record who asked and who decided, and filing it as `staff.account.deleted`.
    if (target.role === Role.CUSTOMER) {
      throw new BadRequestException(
        'Ini akun pelanggan, bukan staf. Penghapusan pelanggan lewat antrean permintaan PDP.',
      );
    }

    // AUT-07: same refusal as deactivating an owner (AccountService.applyActive), and for the
    // same reason - their depots keep paying a share to an account that would no longer exist.
    // Fails closed: an unreachable depot-service refuses, it does not read as "zero depots".
    if (target.role === Role.FRANCHISE_OWNER && this.ownedDepots) {
      const held = await this.ownedDepots.countOwned(targetId);
      if (held > 0) {
        throw new ConflictException(
          `Owner ini masih memegang share di ${held} depot. Pindahkan atau hapus share-nya di data depot sebelum menghapus akun.`,
        );
      }
    }

    // B-4: the last-super-admin guard and the write are one transaction, in the repository.
    // Read-then-write raced, and the result — zero super admins — cannot be undone through
    // an API where every repair is SUPER_ADMIN-only.
    //
    // Closing the login FIRST, then scrubbing: the previous order carried a comment
    // promising the opposite invariant, and that promise was already untrue (B-6) because
    // `requests.anonymiseCustomer` writes `DELETED` in the same transaction as the scrub.
    // Of the two interrupted states, a login that is shut but still named is the safe one —
    // it is visibly unfinished and re-runnable, and nobody can sign in meanwhile.
    const outcome = await this.customers.markDeletedGuardingLastSuperAdmin(targetId);
    if (outcome === 'not-found') {
      throw new CustomerNotFoundError();
    }
    if (outcome === 'last-super-admin') {
      throw new BadRequestException(
        'Ini super admin terakhir. Angkat super admin lain dulu sebelum menghapus.',
      );
    }

    await this.customerData.anonymise(targetId);
    // Same fan-out as the customer path: a deleted staff account is a person too, and their
    // phone sits in the same crm/delivery/admin tables. One definition of "deleted".
    const coverage = await this.eraseEverywhere({
      customerId: targetId,
      phone: target.phone ?? null,
    });
    await this.requests.anonymiseCustomer(targetId, anonymisedIdentity(targetId));
    let employeeAnonymised = true;
    if (this.hr && target.role !== Role.FRANCHISE_OWNER) {
      // The employee half. Fail-soft: the login is already gone, and a raise here would
      // report failure for a deletion that has in fact happened. B-10: it is REPORTED
      // though — `{deleted: true}` with a silently orphaned employee record is how a
      // half-finished delete looks finished.
      try {
        await this.hr.anonymiseEmployee(targetId);
      } catch (err) {
        employeeAnonymised = false;
        this.logger.error(
          `Employee record for ${targetId} not anonymised: ${(err as Error).message}`,
        );
      }
    }

    await this.audit.record({
      customerId: actorId,
      action: PDP_AUDIT.STAFF_DELETED,
      success: true,
      ipAddress: null,
      userAgent: null,
      metadata: { subject: targetId, role: target.role, employeeAnonymised, coverage },
    });
    return { deleted: true, employeeAnonymised };
  }

  /** The customer ends their own restriction. Nothing to decide: it only gives them back a choice. */
  async liftRestriction(customerId: string): Promise<void> {
    await this.consents.liftRestriction(customerId);
    await this.audit.record({
      customerId,
      action: PDP_AUDIT.RESTRICTION_LIFTED,
      success: true,
      ipAddress: null,
      userAgent: null,
      metadata: {},
    });
  }

  /** Refuse with a reason. A refusal without one tells the customer nothing. */
  async reject(id: string, staffId: string, reason: string): Promise<DataSubjectRequestRecord> {
    await this.pendingOrThrow(id);
    const request = await this.requests.decide({
      id,
      status: 'REJECTED',
      processedBy: staffId,
      reason,
    });
    await this.audit.record({
      customerId: staffId,
      action: PDP_AUDIT.REJECTED,
      success: true,
      ipAddress: null,
      userAgent: null,
      metadata: { requestId: id, subject: request.customerId, reason },
    });
    return request;
  }

  /**
   * The customer downloads their own APPROVED export; staff never hold a stored copy.
   *
   * CA-3-54: this used to build the payload for anyone who asked, which made the approval
   * queue above decorative. The only thing that ever gated it was a browser screen, and a
   * cookie and curl skipped that. Head office decides, and `processedBy` on the row says
   * who decided.
   *
   * Owner decision 2026-09-04: the approval is good for SEVEN DAYS. That matters because
   * `buildExport` assembles the payload at DOWNLOAD time — a year-old approval would be a
   * permanent door onto today's data, not onto the data head office actually looked at.
   * `processedAt` already records when, so this needs no new column.
   *
   * The guard lives here and NOT in `buildExport`: `approve()` calls that while the
   * request is still PENDING, so a guard there would refuse every approval, including the
   * one that would satisfy it.
   */
  async exportFor(customerId: string): Promise<DataExport> {
    const approvals = (await this.requests.listByCustomer(customerId)).filter(
      (r) => r.type === 'EXPORT' && r.status === 'COMPLETED',
    );
    if (approvals.length === 0) throw new DataExportNotApprovedError();

    const newest = approvals.reduce((latest, r) =>
      (r.processedAt?.getTime() ?? 0) > (latest.processedAt?.getTime() ?? 0) ? r : latest,
    );
    // A COMPLETED row with no `processedAt` cannot be dated, and an approval nobody can
    // date cannot be shown to be inside its window. Refusing is the safe reading: the
    // customer asks again, and the cost is one more queue entry.
    const approvedAt = newest.processedAt?.getTime() ?? 0;
    if (Date.now() - approvedAt > EXPORT_APPROVAL_WINDOW_MS) {
      throw new DataExportApprovalExpiredError();
    }
    return this.buildExport(customerId);
  }

  private async buildExport(customerId: string): Promise<DataExport> {
    const account = await this.customers.findById(customerId);
    const consents = await this.consents.history(customerId);
    let customer: Record<string, unknown> = {};
    try {
      customer = await this.customerData.export(customerId);
    } catch (error) {
      // A downstream outage must not silently produce a half-empty export that looks
      // complete. Say so in the payload instead.
      this.logger.error(
        `customer-service export failed for ${customerId}: ${(error as Error).message}`,
      );
      customer = { error: 'customer-service unreachable; profile and addresses missing' };
    }
    const subject = { customerId, phone: account?.phone ?? null };
    // Side by side: each owner has its own timeout, and approve() holds the request meanwhile.
    const sections = await Promise.all(
      (this.sources ?? []).map(async (source): Promise<[string, unknown]> => {
        try {
          return [source.section, await source.collect(subject)];
        } catch (error) {
          // Named in the payload, like customer-service above: a section missing in silence
          // would make an incomplete export look complete.
          this.logger.error(
            `${source.section} export failed for ${customerId}: ${(error as Error).message}`,
          );
          return [
            source.section,
            { error: `${source.section}: layanan tidak menjawab; bagian ini tidak ikut` },
          ];
        }
      }),
    );
    const held = Object.fromEntries(sections);
    return {
      exportedAt: new Date().toISOString(),
      account: account
        ? {
            id: account.id,
            phone: account.phone,
            email: account.email,
            fullName: account.fullName,
            role: account.role,
            status: account.status,
            // HD-8: linked to the account, so it is the subject's data like the rest of it.
            firstSource: account.firstSource,
            lastSource: account.lastSource,
            createdAt: account.createdAt,
          }
        : {},
      customer,
      held,
      consents,
      notIncluded: [
        'Nomor telepon kurir dan nama kasir pada pesananmu (data pribadi orang lain)',
        'Catatan keamanan akun (waktu masuk, alamat internet, jenis perangkat); minta lewat ' +
          'privacy@hydromart-digital.com',
        'Percakapan WhatsApp dengan layanan pelanggan (disimpan PT Hydromart Kelola Profesional); ' +
          'minta lewat privacy@hydromart-digital.com',
        'Keluhan yang kamu kirim lewat menu Bantuan dan balasannya; minta lewat ' +
          'privacy@hydromart-digital.com',
      ],
    };
  }

  private async approvableOrThrow(id: string): Promise<DataSubjectRequestRecord> {
    const found = await this.requests.findById(id);
    if (!found) throw new DataSubjectRequestNotFoundError();
    if (!isApprovable(found)) throw new DataSubjectRequestAlreadyDecidedError();
    return found;
  }

  /** Whoever fails to claim does nothing: another approval holds the request, or it is decided. */
  private async claimOrThrow(id: string, staffId: string): Promise<void> {
    if (!(await this.requests.claim(id, staffId, new Date(), CLAIM_STALE_MS))) {
      throw new DataSubjectRequestAlreadyDecidedError();
    }
  }

  private async pendingOrThrow(id: string): Promise<DataSubjectRequestRecord> {
    const found = await this.requests.findById(id);
    if (!found) throw new DataSubjectRequestNotFoundError();
    if (!isDecidable(found)) throw new DataSubjectRequestAlreadyDecidedError();
    return found;
  }
}
