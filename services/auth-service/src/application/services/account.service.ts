import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';

import {
  CustomerNotFoundError,
  DriverRosterTooLargeError,
  PicRosterTooLargeError,
  EmailAlreadyRegisteredError,
  ErasureRequestOpenError,
  InvalidStaffRoleError,
  RoleEscalationError,
  PhoneAlreadyRegisteredError,
  PhoneHeldByUnusedCustomerError,
  PhoneUnchangedError,
  StaffDepotRequiredError,
} from '../../domain/errors/auth.errors';
// The locked-role set is the guards' own definition, imported rather than mirrored: the
// two Role enums carry identical string values, so the cast is a type bridge, not a
// second source of truth.
import {
  assertDepotAccess,
  ImportSummary,
  isDepotLocked,
  isDepotResolved,
  parkAuditBefore,
  Role as PlatformRole,
  runImport,
} from '@hydromart/platform';
import {
  canGrantRole,
  currentCustomRoles,
  grantorsFor,
  isCustomRoleKey,
  isRoleDisabled,
  OWNER_GRANTABLE_ROLES,
} from '@hydromart/access';

import { claimEmail } from './registration.service';
import { Customer } from '../../domain/customer/customer.entity';
import { Role } from '../../domain/customer/role.enum';
import { CustomerStatus } from '../../domain/customer/customer-status.enum';
import { PhoneNumber } from '../../domain/value-objects/phone-number';
import { anonymisedIdentity } from '../../domain/data-subject/data-subject-request';
import { CustomerRepository } from '../ports/customer.repository';
import { CustomerDataPort } from '../ports/customer-data.port';
import { CustomerNotificationPort } from '../ports/customer-notification.port';
import { CUSTOMER_FOOTPRINT_PORT, CustomerFootprintPort } from '../ports/customer-footprint.port';
import { DataSubjectRequestRepository } from '../ports/data-subject-request.repository';
import {
  HR_DIRECTORY_PORT,
  HrDirectoryPort,
  ProvisionEmployeeInput,
} from '../ports/hr-directory.port';
import { OWNED_DEPOTS_PORT, OwnedDepotsPort } from '../ports/owned-depots.port';
import { AUTH_TOKENS } from '../tokens';
import { PublicCustomer, RequestContext, toPublicCustomer } from '../results';
import { AuditAction, AuditService } from './audit.service';
import { OtpService } from './otp.service';
import { SessionInfo, SessionService } from './session.service';

/**
 * Ceiling on the dispatch driver roster (K-3). Far above any real depot and above the
 * whole network's couriers today; it exists so an unbounded read cannot pull the staff
 * table into one response, not to bound normal use.
 */
const MAX_DRIVERS = 2_000;
/** The most staff rows `staffNamesByRoles` reads while looking for PIC candidates. */
const MAX_PIC_ROSTER = 2_000;

/** One row of a bulk staff invite — the same fields the single invite takes. */
export interface ImportStaffRow extends InviteStaffInput {}

/**
 * A console invite: the account fields, plus the employment ones hr-service needs to open
 * an employee record for the same person.
 */
export interface InviteStaffInput {
  phone: string;
  role: Role;
  fullName?: string;
  depotId?: string;
  vehicleType?: string;
  plateNumber?: string;
  position: string;
  joinDate: string;
  employmentStatus: string;
  salaryType: string;
  dailyRate?: number;
  monthlyRate?: number;
}

/** Account self-service: profile, active sessions, and logout-everywhere (FR-009/010). */
@Injectable()
export class AccountService {
  /**
   * A role can be assigned only while it is ACTIVE: a custom one that is not archived, a built-in
   * one that is not switched off. Either way the account would hold nothing, which reads as a bug later.
   */
  private static assignable(role: Role): boolean {
    if (isRoleDisabled(role)) return false;
    return !isCustomRoleKey(role) || currentCustomRoles().some((r) => r.key === role);
  }

  constructor(
    @Inject(AUTH_TOKENS.CustomerRepository) private readonly customers: CustomerRepository,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    // Optional so every existing construction site (and every spec that does not exercise
    // the invite path) keeps working; the console path refuses rather than skipping it.
    @Optional() @Inject(HR_DIRECTORY_PORT) private readonly hr?: HrDirectoryPort,
    // Optional for the same reason; only the franchise-owner deactivation path asks it.
    @Optional() @Inject(OWNED_DEPOTS_PORT) private readonly ownedDepots?: OwnedDepotsPort,
    // Optional for the same reason; only the customer-to-staff promotion paths ask it.
    @Optional()
    @Inject(AUTH_TOKENS.DataSubjectRequestRepository)
    private readonly dataRequests?: DataSubjectRequestRepository,
    // Optional for the same reason; only HR's phone correction asks these two.
    @Optional() @Inject(CUSTOMER_FOOTPRINT_PORT) private readonly footprint?: CustomerFootprintPort,
    @Optional() @Inject(AUTH_TOKENS.CustomerDataPort) private readonly customerData?: CustomerDataPort,
    // Optional for the same reason; only a number moved by somebody else tells its owner through this.
    @Optional()
    @Inject(AUTH_TOKENS.CustomerNotificationPort)
    private readonly notifications?: CustomerNotificationPort,
  ) {}

  /**
   * A customer with a deletion request still open is not promoted to staff.
   *
   * The request outlives the role: it waits in the PDP queue, the person is hired, and the
   * approval then lands on a working staff login (HR-0063, HR-0042). Making the promoter
   * wait for the decision keeps one person from holding both "forget me" and an employee
   * record. A person with no such request is untouched, and so is a staff-to-staff change.
   */
  private async assertNoOpenErasure(customer: Customer): Promise<void> {
    if (customer.role !== Role.CUSTOMER || !this.dataRequests) return;
    if (await this.dataRequests.findOpen(customer.id, 'DELETE')) throw new ErasureRequestOpenError();
  }

  async getProfile(customerId: string): Promise<PublicCustomer> {
    const customer = await this.customers.findById(customerId);
    if (!customer) {
      throw new CustomerNotFoundError();
    }
    return toPublicCustomer(customer);
  }

  /**
   * The depot a staff-facing read must be narrowed to, decided from the CALLER — never from
   * the query alone.
   *
   * - depot-locked roles (kepala depot, depot staff) and depot managers: their own depot, and
   *   asking for another one is refused rather than silently rewritten.
   * - everyone else (head office, super admin, finance): whatever they asked for.
   *
   * Lives here rather than in a controller because two controllers need the same answer and
   * only one of them had it: `GET /auth/audit/depot` took `depotId` straight off the query with
   * no ownership check anywhere on the path, so a depot-locked KEPALA_DEPOT could read another
   * depot's privileged-action trail — actor ids and staff actions — by changing one UUID. Its
   * siblings `/auth/staff` and `/auth/drivers` were narrowing correctly the whole time, which
   * is what makes that an omission rather than a decision.
   */
  async resolveScopedDepot(
    user: { sub: string; role: string; depotIds?: readonly string[] },
    requested?: string,
  ): Promise<string | undefined> {
    // A MANAGER's (and a SUPERVISOR's, and an ASSISTANT_SUPERVISOR's) depots come from the hierarchy (supervision chain + direct grants),
    // resolved once per request by DepotScopeGuard — they do NOT sit in this service's
    // `assignedDepotId` column, which is a depot-locked account's home depot. Reading that
    // column for a manager asked the wrong table: every manager scoped the platform's own
    // way answered 403 here while every other service accepted them, so `/auth/staff` and
    // `/auth/drivers` were empty on a console that had already drawn the screen.
    if (isDepotResolved(user.role as unknown as PlatformRole)) {
      // These are depot-RESOLVED roles, so DepotScopeGuard always leaves an array here on
      // an authenticated route — possibly empty. `undefined` therefore means the guard did
      // not run, and the fail-closed reading is the only safe one: returning `requested`
      // would hand a manager every depot in the network the day someone forgets the guard.
      const scope = user.depotIds ?? [];
      if (requested) {
        if (!scope.includes(requested)) {
          throw new ForbiddenException(
            'Akun ini hanya boleh melihat data depot yang ditugaskan padanya.',
          );
        }
        return requested;
      }
      if (scope.length === 1) return scope[0];
      if (scope.length === 0) {
        throw new ForbiddenException(
          'Akun ini hanya boleh melihat data depot yang ditugaskan padanya.',
        );
      }
      // Several depots and no choice made. Refusing names the fix; returning `undefined`
      // would quietly widen the read to every depot in the network.
      throw new ForbiddenException(
        'Akun ini menaungi beberapa depot — sebutkan depotId yang ingin dibaca.',
      );
    }
    if (!isDepotLocked(user.role as unknown as PlatformRole)) return requested;
    const self = await this.getProfile(user.sub);
    if (!self.assignedDepotId || (requested && requested !== self.assignedDepotId)) {
      throw new ForbiddenException(
        'Akun ini hanya boleh melihat data depot yang ditugaskan padanya.',
      );
    }
    return self.assignedDepotId;
  }

  /**
   * Staff lookup of a customer by exact phone (for voucher grant). Normalizes the
   * input to the same E.164 form registration stores, so `0812…`/`+62…`/`62…` all
   * resolve. Throws CustomerNotFoundError (404) when no account matches.
   */
  async lookupByPhone(rawPhone: string): Promise<PublicCustomer> {
    const phone = PhoneNumber.create(rawPhone).value;
    const customer = await this.customers.findByPhone(phone);
    if (!customer) {
      throw new CustomerNotFoundError();
    }
    return toPublicCustomer(customer);
  }

  /**
   * The counter's "is this buyer already ours?" — the cashier typed a number and wants to know
   * whether it belongs to somebody, WITHOUT creating anything.
   *
   * Answers with the least a cashier needs to be sure it is the right person: registered or
   * not, and a first name. No id, no email, no full name, no phone back. It is open to every
   * counter role, so it must not be a way to read a customer record by guessing numbers — and
   * a number that belongs to STAFF is reported as unregistered rather than confirmed as an
   * account, since "this number is an employee" is not the counter's business.
   */
  async counterLookup(rawPhone: string): Promise<{ registered: boolean; firstName: string | null }> {
    const phone = PhoneNumber.create(rawPhone).value;
    const customer = await this.customers.findByPhone(phone);
    if (!customer || customer.role !== Role.CUSTOMER) return { registered: false, firstName: null };
    const first = customer.fullName?.trim().split(/\s+/)[0];
    return { registered: true, firstName: first || null };
  }

  /**
   * Resolve a batch of customer ids to their public profiles (reseller-name display).
   * Deduplicates, caps the batch, and silently drops ids with no account — callers only
   * need names for the ids they already hold, order is not guaranteed.
   */
  async lookupByIds(ids: string[]): Promise<PublicCustomer[]> {
    const unique = [...new Set(ids.filter((id) => id.length > 0))].slice(0, 200);
    if (unique.length === 0) return [];
    const customers = await this.customers.findByIds(unique);
    return customers.map(toPublicCustomer);
  }

  /**
   * Update the caller's own name and/or email (FR-009). Email is unique across
   * accounts; a normalized-lowercase pre-check rejects a collision before the
   * write (the repository translates a P2002 race into the same error).
   */
  async updateProfile(
    customerId: string,
    changes: { fullName?: string | null; email?: string | null },
  ): Promise<PublicCustomer> {
    const customer = await this.customers.findById(customerId);
    if (!customer) {
      throw new CustomerNotFoundError();
    }

    let email = changes.email;
    if (email !== undefined && email !== null) {
      email = email.trim().toLowerCase();
      if (!(await claimEmail(this.customers, email, customer.phone))) {
        throw new EmailAlreadyRegisteredError();
      }
    }

    customer.updateProfile(changes.fullName, email);
    const saved = await this.customers.save(customer);
    return toPublicCustomer(saved);
  }

  /** Staff directory (PRD Module 7): non-customer accounts, paginated, optional role filter. */
  async listStaff(
    page: number,
    limit: number,
    role?: Role,
    depotId?: string,
    search?: string,
  ): Promise<{ items: PublicCustomer[]; total: number; page: number; limit: number }> {
    const { items, total } = await this.customers.listStaff(page, limit, role, depotId, search);
    return { items: items.map(toPublicCustomer), total, page, limit };
  }

  /** HQ overview KPI: new end-customer signups in an optional [from, to) window. */
  async countNewCustomers(from?: Date, to?: Date): Promise<number> {
    return this.customers.countCustomersCreated(from, to);
  }

  /**
   * Driver roster for dispatch (feature 9b): active couriers only, so staff can
   * pick one by name. Reuses the staff-directory query with a STAFF_DEPOT filter and
   * keeps only ACTIVE accounts.
   *
   * `depotId` is what keeps a dispatcher at depot A from assigning a courier who belongs
   * to depot B — the controller decides it from the caller, never the client. Omitted only
   * for HQ, which legitimately sees the whole network.
   *
   * Paged to exhaustion rather than one 500-row page: a truncated roster made driver 501
   * undispatchable and said nothing about it.
   */
  async listDrivers(depotId?: string): Promise<PublicCustomer[]> {
    // K-3. Page at the same 100 `ListStaffQueryDto` caps the HTTP route at: reading the
    // repository directly used to bypass that `@Max(100)` entirely, at 200 a page and with
    // no ceiling at all. Not `readAllPages`, which is keyset — the staff directory is
    // offset-paged, and giving it a cursor read would be a new repository method for the
    // same guarantee. What matters is main's rule, and this keeps it: bounded pages, and a
    // ceiling that REFUSES instead of returning a short roster that looks complete.
    const PAGE = 100;
    const drivers: PublicCustomer[] = [];
    for (let page = 1; ; page += 1) {
      const { items, total } = await this.customers.listStaff(
        page,
        PAGE,
        Role.STAFF_DEPOT,
        depotId,
      );
      drivers.push(...items.map(toPublicCustomer));
      if (items.length === 0 || drivers.length >= total) break;
      if (drivers.length >= MAX_DRIVERS) throw new DriverRosterTooLargeError(MAX_DRIVERS);
    }
    return drivers.filter((c) => c.status === CustomerStatus.ACTIVE);
  }

  /**
   * Flow 6b: active staff holding any of these roles, network-wide — who a decision event
   * reaches beyond a depot's roster. A built-in role or a custom role key (`C_…`, stored as is);
   * CUSTOMER or anything else is skipped, never widened to "everyone". Bounded like below.
   */
  async staffIdsByRoles(roles: readonly string[]): Promise<string[]> {
    const known = new Set<string>(Object.values(Role));
    const ids: string[] = [];
    for (const role of new Set(roles)) {
      if ((!known.has(role) && !isCustomRoleKey(role)) || role === Role.CUSTOMER) continue;
      let seen = 0;
      for (let page = 1; ; page += 1) {
        const { items, total } = await this.customers.listStaff(page, 100, role as Role);
        seen += items.length;
        for (const c of items) if (c.status === CustomerStatus.ACTIVE) ids.push(c.id);
        if (items.length === 0 || seen >= total) break;
        if (seen >= MAX_DRIVERS) throw new DriverRosterTooLargeError(MAX_DRIVERS);
      }
    }
    return [...new Set(ids)];
  }

  /**
   * HD-21 section 6: the ACTIVE staff accounts holding any of these roles, as id and name only
   * (no phone, no email), sorted by name, at most `max`. Accounts with no name are left out: a
   * picker row nobody can read is no use. Roles are bounded like `staffIdsByRoles`.
   */
  async staffNamesByRoles(roles: readonly string[], max: number): Promise<{ id: string; fullName: string }[]> {
    const known = new Set<string>(Object.values(Role));
    const people = new Map<string, string>();
    for (const role of new Set(roles)) {
      if ((!known.has(role) && !isCustomRoleKey(role)) || role === Role.CUSTOMER) continue;
      let seen = 0;
      for (let page = 1; ; page += 1) {
        const { items, total } = await this.customers.listStaff(page, 100, role as Role);
        seen += items.length;
        for (const c of items) {
          const name = c.fullName?.trim();
          if (c.status === CustomerStatus.ACTIVE && name) people.set(c.id, name);
        }
        if (items.length === 0 || seen >= total) break;
        if (seen >= MAX_PIC_ROSTER) throw new PicRosterTooLargeError(MAX_PIC_ROSTER);
      }
    }
    return [...people]
      .map(([id, fullName]) => ({ id, fullName }))
      .sort((a, b) => a.fullName.localeCompare(b.fullName, 'id') || a.id.localeCompare(b.id))
      .slice(0, max);
  }

  /**
   * F8. The account ids of the ACTIVE staff at one depot — the people an operational alert
   * about that depot is for.
   *
   * Ops alerts (stock low, stock untracked, meter variance, a HIGH-severity courier
   * incident) went to a phone number and carried `customerId: null`, so crm skipped push
   * entirely: they had no channel that could wake anybody. crm has no depot-to-staff map of
   * its own and should not grow one — the roster lives here.
   *
   * Ids only, on purpose: crm needs somewhere to send a push, not a staff directory. The
   * same bounded paging as `listDrivers`, and the same refusal rather than a short list
   * that looks complete.
   */
  async staffIdsForDepot(depotId: string): Promise<string[]> {
    const PAGE = 100;
    const ids: string[] = [];
    let seen = 0;
    for (let page = 1; ; page += 1) {
      const { items, total } = await this.customers.listStaff(page, PAGE, undefined, depotId);
      seen += items.length;
      for (const c of items) {
        if (c.status === CustomerStatus.ACTIVE) ids.push(c.id);
      }
      if (items.length === 0 || seen >= total) break;
      if (seen >= MAX_DRIVERS) throw new DriverRosterTooLargeError(MAX_DRIVERS);
    }
    return ids;
  }

  /**
   * Invite a staff member by phone (PRD Module 7). Promotes an existing account to
   * the given staff role, or creates a new pre-activated account if the phone is
   * unknown (they sign in by phone OTP). The role must not be CUSTOMER.
   */
  async inviteStaff(
    rawPhone: string,
    role: Role,
    fullName?: string | null,
    depotId?: string | null,
    vehicle?: { vehicleType?: string | null; plateNumber?: string | null },
    grantedBy?: Role,
  ): Promise<PublicCustomer> {
    return (await this.inviteStaffDetailed(rawPhone, role, fullName, depotId, vehicle, grantedBy))
      .staff;
  }

  /**
   * `inviteStaff`, plus whether the account was created or an existing one promoted.
   *
   * The bulk import needs that verdict and used to get it by asking `findByPhone` itself,
   * immediately before this method asked the same question again (K-4). One lookup, one
   * answer; the public `inviteStaff` above keeps its old shape.
   */
  private async inviteStaffDetailed(
    rawPhone: string,
    role: Role,
    fullName?: string | null,
    depotId?: string | null,
    vehicle?: { vehicleType?: string | null; plateNumber?: string | null },
    grantedBy?: Role,
  ): Promise<{ staff: PublicCustomer; created: boolean }> {
    if (role === Role.CUSTOMER || !AccountService.assignable(role)) {
      throw new InvalidStaffRoleError();
    }
    // AUTHZ-1. Checked here, on the one write path both the console invite and the bulk
    // import funnel through, so the spreadsheet cannot be the way around it.
    if (!canGrantRole(grantedBy, role)) {
      throw new RoleEscalationError(role);
    }
    // Depot-locked roles are unusable without a depot (see StaffDepotRequiredError).
    // Enforced here rather than in each DTO because the console invite and the hr-service
    // bulk import both funnel through this one write path.
    if (isDepotLocked(role as unknown as PlatformRole) && (depotId ?? '') === '') {
      throw new StaffDepotRequiredError();
    }
    // Vehicle info only applies to couriers; ignore it for other roles.
    const vehicleType = role === Role.STAFF_DEPOT ? vehicle?.vehicleType : undefined;
    const plateNumber = role === Role.STAFF_DEPOT ? vehicle?.plateNumber : undefined;
    const phone = PhoneNumber.create(rawPhone).value;
    const existing = await this.customers.findByPhone(phone);
    if (existing) {
      const wasCustomer = existing.role === Role.CUSTOMER;
      AccountService.assertMayTakeRole(existing.role, role, grantedBy);
      // An invite promotes BY PHONE, so a number typed by a franchise owner could pull another depot's
      // staff login over to theirs. hr-service checks the depot the person goes TO; this, where they are.
      if (grantedBy === Role.FRANCHISE_OWNER) {
        // An invite also reactivates (see promoteToStaff): whoever suspended a customer decides that.
        if (wasCustomer && existing.status === CustomerStatus.SUSPENDED) {
          throw new ForbiddenException('Akun dengan nomor ini sedang ditangguhkan. Hubungi kantor pusat.');
        }
        // Lent in counts as elsewhere: their login points here today, HR knows where they belong.
        if (
          !wasCustomer &&
          (existing.assignedDepotId !== (depotId ?? null) ||
            ![null, depotId].includes(await this.homeDepotOf(existing)))
        ) {
          throw new ForbiddenException(
            'Nomor ini sudah dipakai akun staf di depot lain. Minta kantor pusat memindahkannya.',
          );
        }
      }
      await this.assertNoOpenErasure(existing);
      existing.promoteToStaff(role, depotId);
      if (fullName !== undefined && fullName !== null && fullName !== '') {
        existing.updateProfile(fullName, undefined);
      }
      existing.setVehicle(vehicleType, plateNumber);
      const saved = await this.customers.save(existing);
      // A customer turned staff keeps a live session whose cached profile still says
      // CUSTOMER, so the staff app opens on the shop until they sign in again. Ending the
      // sessions makes that sign-in (and its console redirect) happen now.
      if (wasCustomer) await this.sessions.revokeAll(saved.id);
      return { staff: toPublicCustomer(saved), created: false };
    }
    const created = await this.customers.create({
      phone,
      email: null,
      fullName: fullName ?? null,
      role,
      assignedDepotId: depotId ?? null,
      vehicleType: vehicleType ?? null,
      plateNumber: plateNumber ?? null,
    });
    // create() defaults the account to PENDING; activate it so the invitee can sign in.
    created.promoteToStaff(role, depotId);
    return { staff: toPublicCustomer(await this.customers.save(created)), created: true };
  }

  /**
   * The staff console inviting somebody: the account, and then the employee record that
   * makes them payable, rosterable and able to clock in.
   *
   * Deliberately NOT folded into `inviteStaff`. That one is also what hr-service calls over
   * the internal key while it is creating an employee — pushing back to hr-service from
   * there would either loop or write the employee twice. This is the console's entry point;
   * `inviteStaff` stays the plain account write.
   *
   * FRANCHISE_OWNER is skipped: an owner is a business counterpart, not somebody on the
   * payroll, and giving them an employee row would put them in headcount and rosters.
   *
   * Account first, then hr-service, because the employee row needs the account id. A failure
   * in between leaves an account with no employee — visible as such in the Fase 5
   * reconciliation rather than silently.
   */
  async inviteStaffWithEmployee(
    input: InviteStaffInput,
    grantedBy?: Role,
  ): Promise<PublicCustomer> {
    const staff = await this.inviteStaff(
      input.phone,
      input.role,
      input.fullName,
      input.depotId,
      { vehicleType: input.vehicleType, plateNumber: input.plateNumber },
      grantedBy,
    );
    /*
     * D-4: the skip is on the INPUT role here and on the STORED role at status and delete.
     * Re-inviting somebody who is already an employee AS a franchise owner therefore skipped
     * provisioning and left their old employee row behind — active, unreachable from the
     * console, and with no repair path. Their record is closed instead, by the same internal
     * route a resignation uses: an owner is a counterparty, so the employee half must end.
     */
    if (input.role === Role.FRANCHISE_OWNER) {
      if (this.hr) {
        await this.hr
          .setEmployeeActive(staff.id, false)
          .catch(() => undefined /* nothing to close, or hr is down — see below */);
      }
      return staff;
    }
    if (!this.hr) {
      throw new ServiceUnavailableException(
        'hr-service belum dikonfigurasi; undangan staf tidak bisa diproses.',
      );
    }
    await this.hr.provisionEmployee(AccountService.provisionPayload(staff, input));
    return staff;
  }

  /** The employee half of an invite, shaped once for both the single and the bulk path. */
  private static provisionPayload(
    staff: PublicCustomer,
    input: InviteStaffInput,
  ): ProvisionEmployeeInput {
    return {
      authSubjectId: staff.id,
      fullName: staff.fullName ?? input.fullName ?? input.phone,
      phone: staff.phone,
      // A custom role has no HR jabatan (hr-service keeps its own closed list), so the employee is
      // created without one. Sending the key would make hr-service refuse the whole invite and
      // leave the account half-made.
      role: isCustomRoleKey(input.role) ? undefined : input.role,
      depotId: input.depotId ?? undefined,
      position: input.position,
      joinDate: input.joinDate,
      employmentStatus: input.employmentStatus,
      salaryType: input.salaryType,
      dailyRate: input.dailyRate,
      monthlyRate: input.monthlyRate,
    };
  }

  /**
   * Bulk staff invite (HQ spreadsheet wizard). Every row goes through `inviteStaff`, so an
   * uploaded file has exactly the powers and exactly the validation of the single-invite
   * form — a bad role, a missing depot or an unparseable phone fails THAT row and the rest
   * of the file still lands.
   *
   * Re-uploading is safe and is the expected way to fix a file: a phone that already holds
   * an account is promoted, not duplicated, and comes back as `updated` rather than
   * `created` so the summary tells the truth about what the second run actually did.
   */
  async importStaff(rows: readonly ImportStaffRow[], grantedBy?: Role): Promise<ImportSummary> {
    // K-4, two phases. The accounts still go one at a time — each is its own write and its
    // own per-row verdict — but the employee half now leaves in ONE call instead of one per
    // row. A 500-row file used to make 500 sequential HTTP hops to hr-service inside a
    // single request; the baseline (S-16) for a bulk import is about three round-trips a row
    // for everything, and that alone was already over it.
    const pending: { row: number; payload: ProvisionEmployeeInput }[] = [];

    const summary = await runImport(rows, async (row, index) => {
      const { staff, created } = await this.inviteStaffDetailed(
        row.phone,
        row.role,
        row.fullName,
        row.depotId,
        { vehicleType: row.vehicleType, plateNumber: row.plateNumber },
        grantedBy,
      );
      // An owner is a business counterpart, not headcount — same skip as the single invite.
      if (row.role !== Role.FRANCHISE_OWNER) {
        if (!this.hr) {
          throw new ServiceUnavailableException(
            'hr-service belum dikonfigurasi; undangan staf tidak bisa diproses.',
          );
        }
        pending.push({ row: index + 1, payload: AccountService.provisionPayload(staff, row) });
      }
      return { status: created ? 'created' : 'updated', id: staff.id };
    });

    if (pending.length > 0) {
      await this.applyBulkProvisioning(summary, pending);
    }
    return summary;
  }

  /**
   * Send the employee halves in one call and fold the per-row verdicts back into the summary.
   *
   * A row whose employee record failed is downgraded to `failed` even though its account was
   * created: that is the half-a-person state this release exists to stop, and reporting it as
   * `created` would hide exactly the rows somebody has to go and finish by hand.
   *
   * A call that does not land at all fails every pending row for the same reason.
   */
  private async applyBulkProvisioning(
    summary: ImportSummary,
    pending: { row: number; payload: ProvisionEmployeeInput }[],
  ): Promise<void> {
    const fail = (row: number, message: string): void => {
      const result = summary.results.find((r) => r.row === row);
      if (!result || result.status === 'failed') return;
      if (result.status === 'created') summary.created -= 1;
      if (result.status === 'updated') summary.updated -= 1;
      summary.failed += 1;
      result.status = 'failed';
      result.message = message;
    };

    let verdicts: { index: number; ok: boolean; message: string | null }[];
    try {
      verdicts = await this.hr!.provisionEmployees(pending.map((p) => p.payload));
    } catch (error) {
      for (const p of pending) fail(p.row, (error as Error).message);
      return;
    }
    const byIndex = new Map(verdicts.map((v) => [v.index, v]));
    for (const [index, p] of pending.entries()) {
      const verdict = byIndex.get(index);
      // A missing verdict is not a pass: hr-service answered about fewer rows than it was
      // asked about, and this row is one it never spoke for.
      if (!verdict) {
        fail(p.row, 'hr-service tidak melaporkan hasil untuk baris ini.');
      } else if (!verdict.ok) {
        fail(p.row, verdict.message ?? 'hr-service menolak baris ini.');
      }
    }
  }

  /**
   * Change an EXISTING account's staff role, by account id rather than by phone.
   *
   * Separate from `inviteStaff` on purpose: this one never creates anybody. It backs an
   * HR jabatan change, where the account is already known and the only question is what
   * it may now do — inviting by phone there would silently mint a second account if the
   * employee's phone had been corrected in the meantime.
   */
  async setStaffRole(
    customerId: string,
    role: Role,
    depotId?: string | null,
    grantedBy?: Role,
  ): Promise<PublicCustomer> {
    if (role === Role.CUSTOMER || !AccountService.assignable(role)) {
      throw new InvalidStaffRoleError();
    }
    // SEC-AUDIT CORE-1. The invite path asked this question and this one did not, so a
    // jabatan edit in hr-service — whose `hrAdmin` head office also holds — was a second
    // door to MANAGER. hr-service now names the human actor.
    const customer = await this.customers.findById(customerId);
    if (!customer) {
      throw new CustomerNotFoundError();
    }
    // The rule guards ESCALATION. Re-asserting the role the account already holds - which is
    // what moving someone to another depot does, the cross-depot sweep included - grants
    // nothing, so it must not ask who is "granting" (a lent MANAGER planned by head office
    // failed five times and ended FAILED). A different role is still checked exactly as before.
    if (customer.role !== (role as unknown) && !canGrantRole(grantedBy, role)) {
      throw new RoleEscalationError(role);
    }
    AccountService.assertMayTakeRole(customer.role, role, grantedBy);
    const depot = depotId === undefined ? customer.assignedDepotId : depotId;
    if (isDepotLocked(role as unknown as PlatformRole) && (depot ?? '') === '') {
      throw new StaffDepotRequiredError();
    }
    // B-1: `assignRole`, not `promoteToStaff`. hr-service calls this whenever a role OR a
    // depot changes, and `promoteToStaff` lifts SUSPENDED to ACTIVE — so editing a resigned
    // employee's depot handed their login back, with HR still reading RESIGNED and nothing
    // anywhere recording that the account had been reopened.
    const wasCustomer = customer.role === Role.CUSTOMER;
    await this.assertNoOpenErasure(customer);
    customer.assignRole(role, depot);
    const saved = await this.customers.save(customer);
    // Same reason as in `inviteStaffDetailed`: a customer session outlives the promotion.
    if (wasCustomer) await this.sessions.revokeAll(saved.id);
    return toPublicCustomer(saved);
  }

  /**
   * F-002: a role is taken away by those who may hand it out. Inviting a super admin's number as depot
   * staff, or editing their jabatan, turned the account into one whose number HR may move, and with the
   * number the account. It also ended the super admin.
   */
  private static assertMayTakeRole(current: Role, next: Role, grantedBy?: string): void {
    if (current !== Role.CUSTOMER && current !== next && !canGrantRole(grantedBy, current)) {
      throw new RoleEscalationError(current);
    }
  }

  /**
   * The console's role change for a login that is NOT an employee (owner decision 24 Dec 2026).
   *
   * Re-inviting the phone was the only way to change such a role, and an invite opens an employee
   * record with a salary. This one changes the login and nothing else, so it refuses everybody
   * whose role is decided elsewhere: an employee (their jabatan is changed in HR, where pay
   * follows it) and a franchise owner (placed by the depot's owner rows).
   *
   * The actor is read from the database, not from the token: a SUPER_ADMIN demoted or suspended a
   * minute ago still holds an access token that says SUPER_ADMIN. That read is also what keeps one
   * active super admin, since nobody can change their own role.
   * ponytail: two super admins acting on each other in the same instant (demote against demote,
   * suspend or delete) can both pass; take the lock of suspendGuardingLastSuperAdmin if that ever
   * becomes a real risk.
   */
  async changeStaffRole(customerId: string, role: Role, actorId: string): Promise<PublicCustomer> {
    if (customerId === actorId) {
      throw new BadRequestException('Peran akun sendiri tidak bisa diubah.');
    }
    const actor = await this.customers.findById(actorId);
    if (actor?.role !== Role.SUPER_ADMIN || actor.status !== CustomerStatus.ACTIVE) {
      throw new ForbiddenException('Hanya super admin aktif yang boleh mengubah peran.');
    }
    const staff = await this.customers.findById(customerId);
    if (!staff || staff.status === CustomerStatus.DELETED) {
      throw new CustomerNotFoundError();
    }
    if (staff.role === Role.CUSTOMER) {
      throw new InvalidStaffRoleError();
    }
    if (staff.role === Role.FRANCHISE_OWNER || role === Role.FRANCHISE_OWNER) {
      throw new BadRequestException(
        'Pemilik waralaba diatur lewat undangan dan data pemilik depot, bukan lewat ubah peran.',
      );
    }
    if (!this.hr) {
      throw new ServiceUnavailableException('hr-service belum dikonfigurasi; peran tidak bisa diubah.');
    }
    if (await this.hr.hasEmployee(customerId, staff.phone)) {
      throw new ConflictException('Akun ini punya data karyawan. Ubah jabatannya di HR.');
    }
    parkAuditBefore({ role: staff.role, assignedDepotId: staff.assignedDepotId });
    // An office role has no depot; left behind, it would keep that depot's alerts coming.
    const depot = isDepotLocked(role as unknown as PlatformRole) ? undefined : null;
    const changed = await this.setStaffRole(customerId, role, depot, actor.role);
    // Every refresh ends here. The access token already issued lives out its short TTL, as it does
    // for a suspended login.
    await this.sessions.revokeAll(customerId);
    return changed;
  }

  /** Where HR says this login's holder belongs; null without a linked record. Never a guess: it throws. */
  private async homeDepotOf(staff: Customer): Promise<string | null> {
    if (!this.hr) {
      throw new ServiceUnavailableException('hr-service belum dikonfigurasi; akun staf tidak bisa diubah.');
    }
    return this.hr.employeeHomeDepot(staff.id, staff.phone);
  }

  /**
   * Which logins a franchise owner may switch off, move or delete: the depot staff and heads of the
   * depots they own (owner, 2026-12-29). Everybody else passes, because the route's capability has
   * already answered for them.
   *
   * `assignedDepotId` is where a login works TODAY, and it follows a person who is lent out. So HR is
   * asked where they belong too: somebody lent in by another depot is not this owner's to switch off.
   */
  async assertOwnerMayRun(
    user: { role: string; depotIds?: readonly string[] },
    customerId: string,
    change: { toDepot?: string | null; forGood?: boolean } = {},
  ): Promise<void> {
    if (user.role !== Role.FRANCHISE_OWNER) return;
    const owner = { role: PlatformRole.FRANCHISE_OWNER, depotIds: [...(user.depotIds ?? [])] };
    const staff = await this.customers.findById(customerId);
    if (!staff || staff.status === CustomerStatus.DELETED) throw new CustomerNotFoundError();
    assertDepotAccess(owner, staff.assignedDepotId);
    if (!(OWNER_GRANTABLE_ROLES as readonly string[]).includes(staff.role)) {
      throw new ForbiddenException('Akun dengan peran ini diatur kantor pusat, bukan pemilik depot.');
    }
    if (change.toDepot !== undefined) assertDepotAccess(owner, change.toDepot);
    const home = await this.homeDepotOf(staff);
    if (home !== null && !owner.depotIds.includes(home)) {
      throw new ForbiddenException('Karyawan ini terdaftar di depot lain dan hanya diperbantukan di depot Anda.');
    }
    // Hiring turns a person's customer account into their staff login, and deleting wipes both. Same
    // limit as for moving their number (F-002): the customer half is not the owner's to destroy.
    if (change.forGood && !(await this.footprint?.isUnused(staff.id))) {
      throw new ForbiddenException(
        'Akun ini juga pernah dipakai sebagai pelanggan (punya pesanan, langganan, atau poin). Nonaktifkan saja, atau minta Super Admin menghapusnya.',
      );
    }
  }

  /**
   * Move a staff account to another depot without touching their role or status.
   *
   * Until now the ONLY way to change an account's depot from the console was to re-invite
   * the same phone number, which happened to overwrite it — a transfer disguised as an
   * invitation. A depot-locked role still cannot end up with no depot.
   *
   * The move reaches the EMPLOYEE record too, exactly like `setStaffActive` below. Without
   * that push this method wrote one half of a transfer: the login moved and hr-service
   * kept rostering, geofencing and paying the same person at the depot they had left, with
   * nothing anywhere reporting that the two records disagreed. It is the only console
   * write to `assignedDepotId` that ever lacked one — invite and import carry the depot in
   * their provision call, and `setStaffRole` is reached only FROM hr-service.
   *
   * Pushed AFTER the local write, like `setStaffActive`, and hard: hr-service refuses a
   * move that would strand the employee in another depot's department, and that refusal
   * has to fail the whole transfer rather than leave the halves disagreeing.
   */
  async setStaffDepot(customerId: string, depotId: string | null): Promise<PublicCustomer> {
    const customer = await this.customers.findById(customerId);
    if (!customer) {
      throw new CustomerNotFoundError();
    }
    if (customer.role === Role.CUSTOMER) {
      throw new InvalidStaffRoleError();
    }
    if (isDepotLocked(customer.role as unknown as PlatformRole) && (depotId ?? '') === '') {
      throw new StaffDepotRequiredError();
    }
    customer.assignDepot(depotId);
    const staff = toPublicCustomer(await this.customers.save(customer));
    // A franchise owner has no employee record to move — same skip as setStaffActive.
    if (this.hr && staff.role !== Role.FRANCHISE_OWNER) {
      await this.hr.setEmployeeDepot(staff.id, depotId);
    }
    return staff;
  }

  /**
   * Switch a staff login off (resignation, suspension) or back on, from the console — and
   * carry it through to their employee record.
   *
   * Split in two on purpose, and the same split exists in hr-service. This method writes
   * AND tells the other side; `setStaffActiveInternal` below only writes, and is what the
   * other side calls. Without the split each service would answer the other's notification
   * with a notification of its own, forever.
   */
  async setStaffActive(
    customerId: string,
    active: boolean,
    actorId?: string,
  ): Promise<PublicCustomer> {
    // The console is the only caller that knows WHO is pressing the button; the HR path
    // reports a resignation and has no actor to compare. Deleting yourself is refused for
    // the same reason, and disabling yourself locks the one person who could undo it.
    if (!active && actorId !== undefined && actorId === customerId) {
      throw new BadRequestException('Akun sendiri tidak bisa dinonaktifkan.');
    }
    const staff = await this.setStaffActiveInternal(customerId, active);
    if (this.hr && staff.role !== Role.FRANCHISE_OWNER) {
      await this.hr.setEmployeeActive(staff.id, active);
    }
    return staff;
  }

  /**
   * HR correcting an employee's name or phone number, reaching the login behind them.
   *
   * The third of the HR → auth pushes, next to role and status. Without it the staff
   * directory kept whatever name the invite was made with forever, and — worse — a
   * corrected phone number changed only the HR record while the OTP still went to the old
   * one, with nothing on either screen saying the two disagreed.
   *
   * Writes only, no push back: the HR side is the notifying half (see setStaffActive).
   *
   * A phone already belonging to somebody else is a CONFLICT, never a silent skip and
   * never a merge — the number is the login identity, and moving it onto an account that
   * exists would hand one person another's session. The repository re-checks on the write
   * itself, which closes the race this pre-check cannot. The one exception is a customer
   * account nobody ever used, which is closed instead once HR confirms (closeUnusedCustomer).
   *
   * F-002: the number IS the account, so whoever moves it can take it over. Hence the same rule as for
   * handing out the role (`canGrantRole`), and never on one's own account: that one is changed on the
   * account screen, with a code from the old number. `grantedBy` is the role of the person in HR who
   * asks; a call that does not say it moves no restricted role.
   */
  async updateStaffProfileInternal(
    customerId: string,
    changes: {
      fullName?: string | null;
      phone?: string;
      closeUnusedCustomer?: boolean;
      actorId?: string;
      grantedBy?: string;
    },
  ): Promise<PublicCustomer> {
    let customer = await this.customers.findById(customerId);
    if (!customer) {
      throw new CustomerNotFoundError();
    }
    const phone = changes.phone === undefined ? customer.phone : PhoneNumber.create(changes.phone).value;
    if (phone !== customer.phone) {
      if (customer.status === CustomerStatus.DELETED) {
        throw new BadRequestException('Akun login karyawan ini sudah dihapus, nomornya tidak bisa diganti lagi.');
      }
      if (customer.role === Role.CUSTOMER) {
        throw new ForbiddenException('Akun ini akun pelanggan. Nomornya hanya bisa diganti Super Admin.');
      }
      if (changes.actorId === customerId) {
        throw new ForbiddenException(
          'Nomor login Anda sendiri diganti lewat halaman Akun, dengan kode dari nomor lama. Kalau nomor lama sudah mati, minta Super Admin.',
        );
      }
      if (!canGrantRole(changes.grantedBy, customer.role)) {
        throw new ForbiddenException(
          `Nomor login peran ${customer.role} hanya bisa diganti ${grantorsFor(customer.role).join(' atau ')}.`,
        );
      }
      // Hiring somebody makes their customer account the staff login, so HR could hire any customer and then
      // take the account by moving its number. One that has a history is a super admin's to move.
      if (changes.grantedBy !== Role.SUPER_ADMIN && !(await this.footprint?.isUnused(customer.id))) {
        throw new ForbiddenException(
          'Akun ini juga pernah dipakai sebagai pelanggan (punya pesanan, langganan, atau poin). Nomornya hanya bisa diganti Super Admin.',
        );
      }
      customer = await this.moveLogin(customer, phone, changes);
    }
    if (changes.fullName === undefined) return toPublicCustomer(customer);
    customer.updateProfile(changes.fullName, undefined);
    return toPublicCustomer(await this.customers.save(customer));
  }

  /**
   * F-002: the way back for a customer whose old number is dead (owner decision 28 Dec 2026). They cannot
   * get a code there and customers have no authenticator, so a super admin who has checked who they are
   * moves the number. Staff are not moved here: HR does that, and its record has to follow.
   *
   * The actor is read from the database for the reason given at `changeStaffRole`.
   */
  async correctCustomerPhone(
    customerId: string,
    changes: { phone: string; seenPhone: string; closeUnusedCustomer?: boolean },
    actorId: string,
  ): Promise<PublicCustomer> {
    const actor = await this.customers.findById(actorId);
    if (actor?.role !== Role.SUPER_ADMIN || actor.status !== CustomerStatus.ACTIVE) {
      throw new ForbiddenException('Hanya super admin aktif yang boleh mengganti nomor pelanggan.');
    }
    const customer = await this.customers.findById(customerId);
    if (!customer || customer.status === CustomerStatus.DELETED) {
      throw new CustomerNotFoundError();
    }
    if (customer.role !== Role.CUSTOMER) {
      throw new BadRequestException('Ini akun karyawan. Nomornya diganti lewat data karyawan di HR.');
    }
    // What was confirmed on the screen names both numbers, so it has to be about this one.
    if (customer.phone !== changes.seenPhone) throw AccountService.phoneMovedMeanwhile();
    const phone = PhoneNumber.create(changes.phone).value;
    if (phone === customer.phone) throw new PhoneUnchangedError();
    return toPublicCustomer(await this.moveLogin(customer, phone, { ...changes, actorId }));
  }

  /** Not a 409: hr-service reads that as "the number is taken". */
  private static phoneMovedMeanwhile(): BadRequestException {
    return new BadRequestException('Nomor akun ini baru saja diganti di tempat lain. Muat ulang dulu.');
  }

  /**
   * Move an account to another number on somebody else's word, already checked by the caller.
   *
   * F-003: the phone is lost or the record was wrong. Either way, whoever holds a session opened with
   * the old number must prove the new one, as after the person's own change and after a suspension.
   */
  private async moveLogin(
    customer: Customer,
    phone: string,
    by: { actorId?: string; closeUnusedCustomer?: boolean },
  ): Promise<Customer> {
    const owner = await this.customers.findByPhone(phone);
    if (owner && owner.id !== customer.id) {
      await this.closeUnusedCustomer(owner, customer.id, by.closeUnusedCustomer === true);
    }
    const from = OtpService.maskPhone(customer.phone);
    const to = OtpService.maskPhone(phone);
    const moved = await this.customers.movePhone(customer.id, customer.phone, phone);
    if (!moved) throw AccountService.phoneMovedMeanwhile();
    await this.sessions.revokeAll(customer.id);
    await this.audit.record({
      customerId: customer.id,
      action: AuditAction.PHONE_CHANGED,
      success: true,
      ipAddress: null,
      userAgent: null,
      metadata: { from, to, proof: 'none', by: by.actorId ?? null },
    });
    // The person it happens to hears of it, in case it was not them who asked. An outage undoes nothing.
    await this.notifications
      ?.sendPhoneChanged(customer.phone, to, moved.fullName ?? 'Pelanggan', moved.id)
      .catch(() => undefined);
    return moved;
  }

  /**
   * The number HR is moving a staff login onto belongs to a CUSTOMER account that was never
   * used: the employee's HR record carried a wrong number, so they signed up on their real
   * one. Close it, or the correction 409s and ends in a hand-written DB fix — four staff in
   * November 2026 alone (HR-0044, HR-0054, HR-0020, HR-0050).
   *
   * "Never used" is asked across services: no order of any status, no subscription, no
   * points. Anything else is a real customer's history and stays a conflict, so this is still
   * not a merge. A failed check raises (fail closed). The account is closed the way PDP
   * erasure closes one: profile PII scrubbed in customer-service first, then tombstone
   * identity + DELETED + sessions dropped in one auth transaction.
   *
   * And only once HR confirms (owner decision 2026-11-20): the first save answers 409
   * AUTH_PHONE_UNUSED_CUSTOMER naming the account, so a mistyped number cannot quietly close a
   * stranger's account and hand them the staff login. HR's confirm resends with
   * `closeUnusedCustomer`.
   *
   * Scrub first, close second, move the staff number last, each idempotent: a failure part-way
   * leaves the customer account findable by its number, and HR saving again finishes the job.
   * The reverse order could strand profile PII on a closed account nothing can look up again.
   *
   * ponytail: check-then-close is not atomic, so an order placed in the same second lands on a
   * closed account. A cross-service lock is the upgrade if that is ever seen.
   */
  private async closeUnusedCustomer(
    owner: Customer,
    staffId: string,
    confirmed: boolean,
  ): Promise<void> {
    if (
      owner.role !== Role.CUSTOMER ||
      !this.footprint ||
      !this.dataRequests ||
      !this.customerData ||
      !(await this.footprint.isUnused(owner.id))
    ) {
      throw new PhoneAlreadyRegisteredError();
    }
    if (!confirmed) {
      throw new PhoneHeldByUnusedCustomerError(owner.fullName, owner.createdAt);
    }
    await this.customerData.anonymise(owner.id);
    await this.dataRequests.anonymiseCustomer(owner.id, anonymisedIdentity(owner.id));
    await this.audit.record({
      customerId: owner.id,
      action: AuditAction.DUPLICATE_CUSTOMER_CLOSED,
      success: true,
      ipAddress: null,
      userAgent: null,
      metadata: { staffId },
    });
  }

  /** The write half, with no outbound call. Used by the route hr-service calls. */
  async setStaffActiveInternal(customerId: string, active: boolean): Promise<PublicCustomer> {
    const customer = await this.customers.findById(customerId);
    if (!customer) {
      throw new CustomerNotFoundError();
    }
    if (customer.role === Role.CUSTOMER) {
      throw new InvalidStaffRoleError();
    }
    return this.applyActive(customer, active);
  }

  /**
   * Write the on/off switch and, when it turns OFF, take the sessions with it.
   *
   * A suspended login was refused at the NEXT sign-in and nowhere else: its refresh tokens
   * stayed valid, so a person who was switched off kept a working session for as long as
   * they kept the app open. Revoking here closes every refresh family. The access token
   * already issued still lives out its short TTL — there is no per-request status check.
   *
   * A SUPER_ADMIN goes through the repository guard so the last active one cannot be
   * switched off (deletion already had this; disabling had been the way around it).
   */
  private async applyActive(customer: Customer, active: boolean): Promise<PublicCustomer> {
    if (!active && customer.role === Role.FRANCHISE_OWNER && this.ownedDepots) {
      // An owner with a share is paid by every order their depot completes; switching the
      // login off first leaves that money accruing to an account nobody can reach.
      const held = await this.ownedDepots.countOwned(customer.id);
      if (held > 0) {
        throw new ConflictException(
          `Owner ini masih memegang share di ${held} depot. Pindahkan atau hapus share-nya di data depot sebelum menonaktifkan akun.`,
        );
      }
    }
    if (!active && customer.role === Role.SUPER_ADMIN) {
      const outcome = await this.customers.suspendGuardingLastSuperAdmin(customer.id);
      if (outcome === 'last-super-admin') {
        throw new BadRequestException(
          'Ini super admin terakhir. Angkat super admin lain dulu sebelum menonaktifkan.',
        );
      }
      // 'not-found' here means the row vanished between the read above and the locked write;
      // the re-read below turns that into the same not-found answer.
      const fresh = await this.customers.findById(customer.id);
      if (!fresh) {
        throw new CustomerNotFoundError();
      }
      await this.sessions.revokeAll(customer.id);
      return toPublicCustomer(fresh);
    }
    customer.setActive(active);
    const saved = await this.customers.save(customer);
    if (!active) {
      await this.sessions.revokeAll(customer.id);
    }
    return toPublicCustomer(saved);
  }

  /**
   * CA-2-05: suspend (or reinstate) an END CUSTOMER, for the fraud queue.
   *
   * The mirror of `setStaffActiveInternal`, and deliberately a separate method rather than
   * a relaxed version of it: that one refuses `Role.CUSTOMER`, this one refuses everything
   * else. Two routes that cannot be confused for each other is worth more than one route
   * with a flag, because the callers are different services with different reasons — HR
   * moving an employee, and head office blocking a fraudster.
   *
   * `setActive` is what already backs the staff path: it writes SUSPENDED, and
   * `ensureCanAuthenticate` refuses a SUSPENDED account at sign-in. So the block is real at
   * the only door that matters, rather than a status on a queue.
   */
  async setCustomerActiveInternal(customerId: string, active: boolean): Promise<PublicCustomer> {
    const customer = await this.customers.findById(customerId);
    if (!customer) {
      throw new CustomerNotFoundError();
    }
    if (customer.role !== Role.CUSTOMER) {
      // Suspending staff goes through the HR path, which also tells hr-service. Doing it
      // here would leave the employee record saying they still work here.
      throw new InvalidStaffRoleError();
    }
    return this.applyActive(customer, active);
  }

  /**
   * Pre-register an end customer imported by depot staff (bulk import). Creates the
   * identity in PENDING_VERIFICATION so the customer still claims it themselves: the
   * normal `/auth/register` flow re-issues an OTP for a PENDING phone and activates
   * it on verify. Never touches an account that is already past PENDING — an active
   * customer's row is somebody else's, not the importer's to overwrite.
   */
  async preRegisterCustomer(
    rawPhone: string,
    fullName?: string | null,
  ): Promise<{ customerId: string; status: 'created' | 'pending' | 'active' }> {
    const phone = PhoneNumber.create(rawPhone).value;
    const existing = await this.customers.findByPhone(phone);
    if (existing) {
      return {
        customerId: existing.id,
        status: existing.status === CustomerStatus.PENDING_VERIFICATION ? 'pending' : 'active',
      };
    }
    const created = await this.customers.create({
      phone,
      email: null,
      fullName: fullName?.trim() || null,
      role: Role.CUSTOMER,
    });
    return { customerId: created.id, status: 'created' };
  }

  /**
   * HD-18: the account id behind a phone number, WITHOUT creating anything (the counter's
   * `preRegisterCustomer` mints one; a status question must not). The number is read the same way
   * (PhoneNumber), so 0812…, 62812… and +62812… are one account. A number nobody can have, or one
   * with no account, answers null: the caller says nothing more than "no orders".
   *
   * `orderable` (WhatsApp ordering): an order may be placed for this account. Only a CUSTOMER that
   * is ACTIVE or still PENDING_VERIFICATION (a counter or WhatsApp buyer who never logged in) is;
   * a suspended or deleted account, or a staff account on that number, is not.
   */
  async customerByPhone(rawPhone: string): Promise<{ customerId: string | null; orderable: boolean }> {
    let phone: string;
    try {
      phone = PhoneNumber.create(rawPhone).value;
    } catch {
      return { customerId: null, orderable: false };
    }
    const found = await this.customers.findByPhone(phone);
    if (!found) return { customerId: null, orderable: false };
    const orderable =
      found.role === Role.CUSTOMER &&
      (found.status === CustomerStatus.ACTIVE || found.status === CustomerStatus.PENDING_VERIFICATION);
    return { customerId: found.id, orderable };
  }

  /**
   * Set the caller's avatar to a freshly uploaded image URL (FR-009). The upload
   * itself is handled by the storage port at the controller edge; this only
   * persists the resulting public URL onto the account.
   */
  async setAvatar(customerId: string, url: string): Promise<PublicCustomer> {
    const customer = await this.customers.findById(customerId);
    if (!customer) {
      throw new CustomerNotFoundError();
    }
    customer.setAvatar(url);
    const saved = await this.customers.save(customer);
    return toPublicCustomer(saved);
  }

  async listSessions(customerId: string): Promise<SessionInfo[]> {
    return this.sessions.listActive(customerId);
  }

  /** Revoke one of the caller's own sessions by id; false if it isn't theirs/active. */
  async revokeSession(customerId: string, sessionId: string): Promise<boolean> {
    return this.sessions.revokeSession(customerId, sessionId);
  }

  async logoutAll(customerId: string, context: RequestContext): Promise<void> {
    await this.sessions.revokeAll(customerId);
    await this.audit.record({
      customerId,
      action: AuditAction.LOGOUT_ALL,
      success: true,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
    });
  }
}
