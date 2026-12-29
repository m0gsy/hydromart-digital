import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { loadCustomRoles, loadRoleSettings } from '@hydromart/access';
import {
  CustomerNotFoundError,
  DriverRosterTooLargeError,
  EmailAlreadyRegisteredError,
  ErasureRequestOpenError,
  InvalidStaffRoleError,
  PhoneAlreadyRegisteredError,
  PhoneHeldByUnusedCustomerError,
  PhoneUnchangedError,
  StaffDepotRequiredError,
  RoleEscalationError,
} from '../../src/domain/errors/auth.errors';
import { Role } from '../../src/domain/customer/role.enum';
import { CustomerStatus } from '../../src/domain/customer/customer-status.enum';
import type { Customer } from '../../src/domain/customer/customer.entity';
import { AccountService } from '../../src/application/services/account.service';
import type { ProvisionEmployeeInput } from '../../src/application/ports/hr-directory.port';
import { AuditAction, AuditService } from '../../src/application/services/audit.service';
import { SessionService } from '../../src/application/services/session.service';
import {
  FakeAccessTokenSigner,
  FakeClock,
  FakeCrypto,
  FakeSecurityPolicy,
  InMemoryAuditLogRepository,
  InMemoryCustomerRepository,
  InMemoryRefreshTokenRepository,
  buildTestConfig,
  makeCustomer,
} from '../support/fakes';

/** The employment half every console invite now carries; the values are not what is tested. */
const EMPLOYMENT = {
  position: 'Kurir',
  joinDate: '2026-08-04',
  employmentStatus: 'PROBATION',
  salaryType: 'MONTHLY',
  monthlyRate: 4_500_000,
} as const;

describe('AccountService', () => {
  let customers: InMemoryCustomerRepository;
  let sessions: SessionService;
  let audit: InMemoryAuditLogRepository;
  let service: AccountService;
  let openErasure: Set<string>;
  /** Accounts that ordered, subscribed or earned points as a customer. */
  let shoppers: Set<string>;
  let hr: {
    calls: ProvisionEmployeeInput[];
    activeCalls: { authSubjectId: string; active: boolean }[];
    anonymised: string[];
    provisionEmployee(i: ProvisionEmployeeInput): Promise<void>;
    provisionEmployees(
      inputs: readonly ProvisionEmployeeInput[],
    ): Promise<{ index: number; ok: boolean; message: string | null }[]>;
    setEmployeeActive(authSubjectId: string, active: boolean): Promise<void>;
    depotCalls: { authSubjectId: string; depotId: string | null }[];
    setEmployeeDepot(authSubjectId: string, depotId: string | null): Promise<void>;
    /** Set to make the push refuse, the way hr-service does for a department mismatch. */
    depotRejects: Error | null;
    anonymiseEmployee(authSubjectId: string): Promise<void>;
    /** Accounts hr-service answers "yes, an employee" for. */
    employees: Set<string>;
    hasEmployee(authSubjectId: string, phone: string): Promise<boolean>;
    /** Where hr-service says the employee behind a login belongs. */
    homes: Map<string, string>;
    employeeHomeDepot(authSubjectId: string, phone: string): Promise<string | null>;
    setEmployeePhone(authSubjectId: string, phone: string): Promise<void>;
  };

  const ctx = { ipAddress: '127.0.0.1', userAgent: 'jest' };

  beforeEach(() => {
    customers = new InMemoryCustomerRepository();
    audit = new InMemoryAuditLogRepository();
    sessions = new SessionService(
      new InMemoryRefreshTokenRepository(),
      customers,
      new FakeAccessTokenSigner(),
      new FakeCrypto(),
      new FakeClock(),
      new FakeSecurityPolicy(),
      buildTestConfig(),
      new AuditService(audit),
    );
    hr = {
      calls: [],
      activeCalls: [],
      provisionEmployee: async (input) => void hr.calls.push(input),
      // The batch form the bulk import uses (K-4): same recording, one call.
      provisionEmployees: async (inputs) =>
        inputs.map((input, index) => {
          hr.calls.push(input);
          return { index, ok: true, message: null };
        }),
      setEmployeeActive: async (authSubjectId, active) =>
        void hr.activeCalls.push({ authSubjectId, active }),
      depotCalls: [],
      depotRejects: null,
      setEmployeeDepot: async (authSubjectId, depotId) => {
        if (hr.depotRejects) throw hr.depotRejects;
        hr.depotCalls.push({ authSubjectId, depotId });
      },
      anonymiseEmployee: async (authSubjectId) => void hr.anonymised.push(authSubjectId),
      anonymised: [],
      employees: new Set(),
      hasEmployee: async (authSubjectId) => hr.employees.has(authSubjectId),
      homes: new Map(),
      employeeHomeDepot: async (authSubjectId) => hr.homes.get(authSubjectId) ?? null,
      setEmployeePhone: async () => undefined,
    };
    openErasure = new Set();
    shoppers = new Set();
    service = new AccountService(
      customers,
      sessions,
      new AuditService(audit),
      hr,
      undefined,
      {
        findOpen: async (customerId: string, type: string) =>
          type === 'DELETE' && openErasure.has(customerId) ? ({ id: 'req-1' } as never) : null,
      } as never,
      { isUnused: async (id: string) => !shoppers.has(id) },
    );
  });

  /*
   * Owner decision 2026-12-29: a franchise owner switches off, moves and deletes the logins of the
   * people working in the depots they own, and nobody else's.
   */
  describe('which logins a franchise owner may run', () => {
    const owner = { role: Role.FRANCHISE_OWNER, depotIds: ['depot-1', 'depot-3'] };
    const staffAt = (phone: string, depotId: string | null, role: Role = Role.STAFF_DEPOT) =>
      service.inviteStaff(phone, role, 'Sari', depotId, undefined, Role.SUPER_ADMIN);

    it('their own depot staff and heads, there and to another depot of theirs', async () => {
      const staff = await staffAt('+628997770201', 'depot-1');
      hr.homes.set(staff.id, 'depot-1');
      const head = await staffAt('+628997770202', 'depot-3', Role.KEPALA_DEPOT); // no HR record at all
      for (const id of [staff.id, head.id]) {
        await expect(service.assertOwnerMayRun(owner, id)).resolves.toBeUndefined();
        await expect(service.assertOwnerMayRun(owner, id, { toDepot: 'depot-3' })).resolves.toBeUndefined();
        await expect(service.assertOwnerMayRun(owner, id, { forGood: true })).resolves.toBeUndefined();
      }
    });

    it('not another depot’s, nor a move to one, nor to no depot', async () => {
      const other = await staffAt('+628997770203', 'depot-2');
      await expect(service.assertOwnerMayRun(owner, other.id)).rejects.toBeInstanceOf(ForbiddenException);
      const staff = await staffAt('+628997770204', 'depot-1');
      for (const toDepot of ['depot-2', null]) {
        await expect(service.assertOwnerMayRun(owner, staff.id, { toDepot })).rejects.toBeInstanceOf(ForbiddenException);
      }
      await expect(service.assertOwnerMayRun({ role: Role.FRANCHISE_OWNER }, staff.id)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('not a manager placed there, nor somebody lent in from another depot', async () => {
      const manager = await staffAt('+628997770205', 'depot-1', Role.MANAGER);
      await expect(service.assertOwnerMayRun(owner, manager.id)).rejects.toThrow(/kantor pusat/);
      const lent = await staffAt('+628997770206', 'depot-1');
      hr.homes.set(lent.id, 'depot-2');
      await expect(service.assertOwnerMayRun(owner, lent.id)).rejects.toThrow(/depot lain/);
    });

    it('not a customer, and not somebody who does not exist', async () => {
      const customer = await customers.create({
        phone: '+628997770207',
        email: null,
        fullName: 'Ani',
        role: Role.CUSTOMER,
      });
      await expect(service.assertOwnerMayRun(owner, customer.id)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.assertOwnerMayRun(owner, 'nobody')).rejects.toBeInstanceOf(CustomerNotFoundError);
    });

    it('never deletes a login that is also somebody’s customer account, though it may be switched off', async () => {
      const staff = await staffAt('+628997770208', 'depot-1');
      shoppers.add(staff.id);
      await expect(service.assertOwnerMayRun(owner, staff.id)).resolves.toBeUndefined();
      await expect(service.assertOwnerMayRun(owner, staff.id, { forGood: true })).rejects.toThrow(/pelanggan/);
    });

    it('refuses while HR cannot say where the person belongs', async () => {
      const staff = await staffAt('+628997770209', 'depot-1');
      hr.employeeHomeDepot = async () => {
        throw new Error('down');
      };
      await expect(service.assertOwnerMayRun(owner, staff.id)).rejects.toThrow('down');
      const blind = new AccountService(customers, sessions, new AuditService(audit));
      await expect(blind.assertOwnerMayRun(owner, staff.id)).rejects.toThrow(/hr-service/);
    });

    it('asks nothing of anybody else: their capability already answered', async () => {
      await expect(service.assertOwnerMayRun({ role: Role.HEAD_OFFICE }, 'nobody')).resolves.toBeUndefined();
    });
  });

  /*
   * HR-0063 / HR-0042. A customer asks to be deleted, waits in the PDP queue, is hired, and
   * the approval then lands on a working staff login. Promotion waits for the decision.
   */
  describe('promoting a customer who has an open deletion request', () => {
    it('refuses the invite, leaves the account a customer, and keeps their session', async () => {
      const customer = makeCustomer({ phone: '+628990009001' });
      customers.seed(customer);
      openErasure.add(customer.id);

      await expect(
        service.inviteStaff('+628990009001', Role.STAFF_DEPOT, 'Riski', 'depot-1'),
      ).rejects.toBeInstanceOf(ErasureRequestOpenError);

      expect((await customers.findById(customer.id))?.role).toBe(Role.CUSTOMER);
    });

    it('refuses an HR jabatan change the same way', async () => {
      const customer = makeCustomer({ phone: '+628990009002' });
      customers.seed(customer);
      openErasure.add(customer.id);

      await expect(
        service.setStaffRole(customer.id, Role.STAFF_DEPOT, 'depot-1'),
      ).rejects.toBeInstanceOf(ErasureRequestOpenError);
      expect((await customers.findById(customer.id))?.role).toBe(Role.CUSTOMER);
    });

    it('promotes a customer with no such request, and never asks about staff-to-staff changes', async () => {
      const customer = makeCustomer({ phone: '+628990009003' });
      customers.seed(customer);
      await expect(
        service.inviteStaff('+628990009003', Role.STAFF_DEPOT, 'Andi', 'depot-1'),
      ).resolves.toMatchObject({ role: Role.STAFF_DEPOT });

      // Already staff: even a stale open request must not block a depot transfer.
      openErasure.add(customer.id);
      await expect(
        service.setStaffRole(customer.id, Role.STAFF_DEPOT, 'depot-2'),
      ).resolves.toMatchObject({ assignedDepotId: 'depot-2' });
    });
  });

  it('returns the public profile of an existing account', async () => {
    const customer = makeCustomer({ fullName: 'Budi', email: 'budi@x.com' });
    customers.seed(customer);

    const profile = await service.getProfile(customer.id);
    expect(profile).toMatchObject({ id: customer.id, fullName: 'Budi', email: 'budi@x.com' });
    // Ensure no secret-bearing fields leak into the public view.
    expect(Object.keys(profile)).toEqual([
      'id',
      'phone',
      'email',
      'fullName',
      'role',
      'status',
      'avatarUrl',
      'assignedDepotId',
      'vehicleType',
      'plateNumber',
      'createdAt',
    ]);
  });

  it('throws when the account does not exist', async () => {
    await expect(service.getProfile('missing')).rejects.toBeInstanceOf(CustomerNotFoundError);
  });

  it('updates name and email, normalizing the email to lowercase', async () => {
    const customer = makeCustomer({ fullName: 'Budi', email: 'budi@x.com' });
    customers.seed(customer);

    const updated = await service.updateProfile(customer.id, {
      fullName: 'Budi Santoso',
      email: 'BUDI@New.Com',
    });
    expect(updated).toMatchObject({ fullName: 'Budi Santoso', email: 'budi@new.com' });
  });

  it('leaves email untouched when only the name is patched', async () => {
    const customer = makeCustomer({ fullName: 'Budi', email: 'budi@x.com' });
    customers.seed(customer);

    const updated = await service.updateProfile(customer.id, { fullName: 'Budi S' });
    expect(updated).toMatchObject({ fullName: 'Budi S', email: 'budi@x.com' });
  });

  /*
   * CA-3-49 — an email that could never be REMOVED.
   *
   * The web form sent `email: undefined` for an emptied box, `JSON.stringify` dropped the
   * key, and a PATCH without the field leaves the column alone: the customer watched the
   * box go empty and the old address stayed on the account. The server side has always
   * supported clearing — this pins it, so the entity's `if (email !== undefined)` branch
   * cannot be "tidied" away.
   */
  it('clears the email when null is sent, rather than leaving the old one', async () => {
    const customer = makeCustomer({ fullName: 'Budi', email: 'budi@x.com' });
    customers.seed(customer);

    const updated = await service.updateProfile(customer.id, { email: null });
    expect(updated.email).toBeNull();
  });

  it('still leaves it alone when the field is absent — the two are not the same', async () => {
    const customer = makeCustomer({ fullName: 'Budi', email: 'budi@x.com' });
    customers.seed(customer);

    const updated = await service.updateProfile(customer.id, { fullName: 'Budi S' });
    expect(updated.email).toBe('budi@x.com');
  });

  it('rejects an email already used by another account', async () => {
    const taken = makeCustomer({ phone: '+6281200000008', email: 'taken@x.com' });
    const me = makeCustomer({ email: 'me@x.com' });
    customers.seed(taken);
    customers.seed(me);

    await expect(service.updateProfile(me.id, { email: 'taken@x.com' })).rejects.toBeInstanceOf(
      EmailAlreadyRegisteredError,
    );
  });

  it('takes an email over from a signup nobody ever verified (F-022)', async () => {
    const pending = makeCustomer({
      phone: '+6281200000009',
      email: 'mine@x.com',
      status: CustomerStatus.PENDING_VERIFICATION,
    });
    const me = makeCustomer({ email: 'me@x.com' });
    customers.seed(pending);
    customers.seed(me);

    expect((await service.updateProfile(me.id, { email: 'mine@x.com' })).email).toBe('mine@x.com');
    expect((await customers.findById(pending.id))?.email).toBeNull();
  });

  it('allows re-saving the account own email unchanged', async () => {
    const customer = makeCustomer({ email: 'me@x.com' });
    customers.seed(customer);

    const updated = await service.updateProfile(customer.id, { email: 'me@x.com' });
    expect(updated.email).toBe('me@x.com');
  });

  it('invites a new phone as a pre-activated staff account', async () => {
    const staff = await service.inviteStaff('+628990001111', Role.KEPALA_DEPOT, 'Sari', 'depot-1');
    expect(staff).toMatchObject({ role: Role.KEPALA_DEPOT, status: 'ACTIVE', fullName: 'Sari' });
  });

  // A depot-locked role with no depot is a login that 403s on every depot-scoped call,
  // so it is rejected at the write path instead of being created and discovered later.
  it.each([Role.STAFF_DEPOT, Role.KEPALA_DEPOT])(
    'refuses to invite %s without a depot',
    async (role) => {
      await expect(
        service.inviteStaff('+628990001199', role, 'Tanpa Depot'),
      ).rejects.toBeInstanceOf(StaffDepotRequiredError);
    },
  );

  // Roles that are not depot-locked keep working with no depot at all.
  it('invites an office role without a depot', async () => {
    const staff = await service.inviteStaff('+628990001188', Role.HEAD_OFFICE, 'Kantor', undefined, undefined, Role.SUPER_ADMIN);
    expect(staff).toMatchObject({ role: Role.HEAD_OFFICE, status: 'ACTIVE' });
  });

  /*
   * AUTHZ-1: the invite write path refused exactly one role — CUSTOMER — so head office,
   * who holds `staffAdmin`, could invite its own phone number back as SUPER_ADMIN and hold
   * every capability in the platform a minute later. Nothing in the request was invalid and
   * nothing was logged as a refusal, because nothing refused it.
   */
  describe('granting a role above your own', () => {
    it('refuses head office minting a SUPER_ADMIN or a DIREKTUR', async () => {
      await expect(
        service.inviteStaffWithEmployee(
          {
            ...EMPLOYMENT,
            phone: '+628997770001',
            role: Role.SUPER_ADMIN,
            fullName: 'Diri Sendiri',
          },
          Role.HEAD_OFFICE,
        ),
      ).rejects.toBeInstanceOf(RoleEscalationError);
      await expect(
        service.inviteStaffWithEmployee(
          { ...EMPLOYMENT, phone: '+628997770002', role: Role.DIREKTUR, fullName: 'Bos' },
          Role.HEAD_OFFICE,
        ),
      ).rejects.toBeInstanceOf(RoleEscalationError);
    });

    /*
     * SEC-AUDIT CORE-1 / XCUT-4: FINANCE carries `hqPayout` and `refundIssue`, which head
     * office does not hold. Inviting its own phone back as FINANCE was the first link of a
     * chain that ended with a franchise owner's balance released to a bank reference typed
     * by the same person.
     */
    // Owner decision 2026-12-29: a franchise owner hires for their own depot. The invite promotes BY
    // PHONE, so whose number it already is decides as much as the role asked for.
    describe('a franchise owner hiring', () => {
      const hire = (phone: string, role: Role = Role.STAFF_DEPOT, depotId = 'depot-1') =>
        service.inviteStaff(phone, role, 'Sari', depotId, undefined, Role.FRANCHISE_OWNER);

      it('makes a login for depot staff and a head of depot, and for nobody above', async () => {
        await expect(hire('+628997770101')).resolves.toMatchObject({ role: Role.STAFF_DEPOT });
        await expect(hire('+628997770102', Role.KEPALA_DEPOT)).resolves.toMatchObject({ role: Role.KEPALA_DEPOT });
        for (const role of [Role.MANAGER, Role.SUPERVISOR, Role.ASSISTANT_SUPERVISOR, Role.FRANCHISE_OWNER, Role.HR]) {
          await expect(hire('+628997770103', role)).rejects.toBeInstanceOf(RoleEscalationError);
        }
      });

      it('cannot pull another depot’s staff over by their phone number, and may promote their own', async () => {
        await service.inviteStaff('+628997770104', Role.STAFF_DEPOT, 'Budi', 'depot-2', undefined, Role.HR);
        await expect(hire('+628997770104')).rejects.toThrow(/depot lain/);
        await hire('+628997770105');
        await expect(hire('+628997770105', Role.KEPALA_DEPOT)).resolves.toMatchObject({ role: Role.KEPALA_DEPOT });
      });

      it('cannot re-role somebody lent in, nor lift a customer’s suspension by hiring them', async () => {
        const lent = await service.inviteStaff('+628997770107', Role.KEPALA_DEPOT, 'Tono', 'depot-1', undefined, Role.HR);
        hr.homes.set(lent.id, 'depot-2');
        await expect(hire('+628997770107')).rejects.toThrow(/depot lain/);
        hr.homes.set(lent.id, 'depot-1');
        await expect(hire('+628997770107')).resolves.toMatchObject({ role: Role.STAFF_DEPOT });

        const customer = await customers.create({
          phone: '+628997770108',
          email: null,
          fullName: 'Ani',
          role: Role.CUSTOMER,
        });
        customer.setActive(false);
        await customers.save(customer);
        await expect(hire('+628997770108')).rejects.toThrow(/ditangguhkan/);
        expect((await customers.findById(customer.id))?.role).toBe(Role.CUSTOMER);
      });

      it('cannot take a manager’s login by their phone number either', async () => {
        await service.inviteStaff('+628997770106', Role.MANAGER, 'Bos', null, undefined, Role.HR);
        await expect(hire('+628997770106')).rejects.toBeInstanceOf(RoleEscalationError);
      });
    });

    // FRANCHISE_OWNER joined on 2026-12-11: an owner holds a manager's decisions at the depots they own,
    // and head office also names a depot's owners, so it could invite itself and attach itself to one.
    it.each([Role.FINANCE, Role.HR, Role.MARKETING, Role.MANAGER, Role.FRANCHISE_OWNER])(
      'refuses head office minting %s',
      async (role) => {
        await expect(
          service.inviteStaffWithEmployee(
            { ...EMPLOYMENT, phone: '+628997770020', role, fullName: 'Diri Sendiri' },
            Role.HEAD_OFFICE,
          ),
        ).rejects.toBeInstanceOf(RoleEscalationError);
      },
    );

    it('lets a SUPER_ADMIN do it, and leaves ordinary staff invites alone', async () => {
      await expect(
        service.inviteStaffWithEmployee(
          { ...EMPLOYMENT, phone: '+628997770003', role: Role.SUPER_ADMIN, fullName: 'Admin' },
          Role.SUPER_ADMIN,
        ),
      ).resolves.toMatchObject({ role: Role.SUPER_ADMIN });
      await expect(
        service.inviteStaffWithEmployee(
          {
            ...EMPLOYMENT,
            phone: '+628997770004',
            role: Role.KEPALA_DEPOT,
            fullName: 'Sari',
            depotId: 'depot-1',
          },
          Role.HEAD_OFFICE,
        ),
      ).resolves.toMatchObject({ role: Role.KEPALA_DEPOT });
    });

    // The spreadsheet is the same write path, so it cannot be the way around the rule.
    it('fails only the escalating row of a bulk import', async () => {
      const summary = await service.importStaff(
        [
          { ...EMPLOYMENT, phone: '+628997770011', role: Role.SUPERVISOR, fullName: 'Supervisor' },
          {
            ...EMPLOYMENT,
            phone: '+628997770012',
            role: Role.SUPER_ADMIN,
            fullName: 'Diri Sendiri',
          },
          // Until CORE-1 this row was CREATED — the spreadsheet minted FINANCE as happily as the form.
          { ...EMPLOYMENT, phone: '+628997770013', role: Role.FINANCE, fullName: 'Keuangan' },
        ],
        Role.HEAD_OFFICE,
      );
      expect(summary).toMatchObject({ created: 1, failed: 2 });
      expect(summary.results[1]).toMatchObject({ row: 2, status: 'failed' });
      expect(summary.results[2]).toMatchObject({ row: 3, status: 'failed' });
    });
  });

  // The mirror image of the HR form: inviting somebody used to create a login and nothing
  // else, so HR had people who could sign in but could not be paid or rostered.
  describe('inviteStaffWithEmployee', () => {
    it('opens the employee record for the account it just created', async () => {
      const staff = await service.inviteStaffWithEmployee({
        ...EMPLOYMENT,
        phone: '+628994440001',
        role: Role.KEPALA_DEPOT,
        fullName: 'Rina',
        depotId: 'depot-1',
      });

      expect(hr.calls).toEqual([
        {
          authSubjectId: staff.id,
          fullName: 'Rina',
          phone: staff.phone,
          role: Role.KEPALA_DEPOT,
          depotId: 'depot-1',
          position: EMPLOYMENT.position,
          joinDate: EMPLOYMENT.joinDate,
          employmentStatus: EMPLOYMENT.employmentStatus,
          salaryType: EMPLOYMENT.salaryType,
          dailyRate: undefined,
          monthlyRate: EMPLOYMENT.monthlyRate,
        },
      ]);
    });

    // A franchise owner is a business counterpart, not headcount: an employee row would put
    // them in payroll totals and depot rosters they have no business being in.
    it('skips the employee record for a franchise owner', async () => {
      await service.inviteStaffWithEmployee(
        { ...EMPLOYMENT, phone: '+628994440002', role: Role.FRANCHISE_OWNER, fullName: 'Pemilik' },
        Role.SUPER_ADMIN,
      );

      expect(hr.calls).toEqual([]);
    });

    // Fail closed: half a person is worse than a refused invite.
    it('refuses the invite when hr-service is not configured', async () => {
      const noHr = new AccountService(customers, sessions, new AuditService(audit));

      await expect(
        noHr.inviteStaffWithEmployee({
          ...EMPLOYMENT,
          phone: '+628994440003',
          role: Role.SUPERVISOR,
          fullName: 'Kantor',
        }),
      ).rejects.toThrow(/hr-service/);
    });
  });

  // Until now nothing in the console could switch a staff login off at all, so somebody who
  // resigned on Friday still opened the app on Monday.
  describe('setStaffActive', () => {
    it('suspends the login and tells hr-service, then restores both', async () => {
      const staff = await service.inviteStaff('+628995550001', Role.STAFF_DEPOT, 'Andi', 'depot-1');

      const off = await service.setStaffActive(staff.id, false);
      expect(off.status).toBe(CustomerStatus.SUSPENDED);
      expect(hr.activeCalls).toEqual([{ authSubjectId: staff.id, active: false }]);

      const on = await service.setStaffActive(staff.id, true);
      expect(on.status).toBe(CustomerStatus.ACTIVE);
      expect(hr.activeCalls[1]).toEqual({ authSubjectId: staff.id, active: true });
    });

    // The half hr-service calls. If it answered back, the same change would bounce between
    // the two services forever.
    it('writes without telling hr-service when hr-service is the caller', async () => {
      const staff = await service.inviteStaff(
        '+628995550002',
        Role.KEPALA_DEPOT,
        'Rina',
        'depot-1',
      );

      const off = await service.setStaffActiveInternal(staff.id, false);

      expect(off.status).toBe(CustomerStatus.SUSPENDED);
      expect(hr.activeCalls).toEqual([]);
    });

    // A switched-off owner would keep accruing their depot share into an account nobody can
    // reach, so the switch-off is refused until the share is moved.
    describe('a franchise owner who still holds depot shares', () => {
      const build = (count: () => Promise<number>) =>
        new AccountService(customers, sessions, new AuditService(audit), hr, {
          countOwned: count,
        });

      it('is refused, and stays active', async () => {
        const owner = makeCustomer({ phone: '+628995550010', role: Role.FRANCHISE_OWNER });
        customers.seed(owner);
        await expect(
          build(async () => 2).setStaffActive(owner.id, false),
        ).rejects.toBeInstanceOf(ConflictException);
        expect((await customers.findById(owner.id))?.status).toBe(CustomerStatus.ACTIVE);
      });

      it('is switched off once the shares are gone, and can always be switched back on', async () => {
        const owner = makeCustomer({ phone: '+628995550011', role: Role.FRANCHISE_OWNER });
        customers.seed(owner);
        const counted = jest.fn(async () => 0);
        const off = await build(counted).setStaffActive(owner.id, false);
        expect(off.status).toBe(CustomerStatus.SUSPENDED);
        expect(counted).toHaveBeenCalledWith(owner.id);

        const asked = jest.fn(async () => 5);
        const on = await build(asked).setStaffActive(owner.id, true);
        expect(on.status).toBe(CustomerStatus.ACTIVE);
        expect(asked).not.toHaveBeenCalled();
      });

      it('is refused when depot-service cannot be asked', async () => {
        const owner = makeCustomer({ phone: '+628995550012', role: Role.FRANCHISE_OWNER });
        customers.seed(owner);
        await expect(
          build(async () => {
            throw new ServiceUnavailableException('down');
          }).setStaffActive(owner.id, false),
        ).rejects.toBeInstanceOf(ServiceUnavailableException);
      });

      it('does not ask about any other role', async () => {
        const staff = await service.inviteStaff('+628995550013', Role.STAFF_DEPOT, 'Eko', 'depot-1');
        const counted = jest.fn(async () => 9);
        await build(counted).setStaffActive(staff.id, false);
        expect(counted).not.toHaveBeenCalled();
      });
    });

    it('refuses an unknown account and an end customer', async () => {
      await expect(
        service.setStaffActive('11111111-1111-4111-8111-111111111111', false),
      ).rejects.toBeInstanceOf(CustomerNotFoundError);
      const customer = makeCustomer({ phone: '+628995550003', role: Role.CUSTOMER });
      customers.seed(customer);
      await expect(service.setStaffActive(customer.id, false)).rejects.toBeInstanceOf(
        InvalidStaffRoleError,
      );
    });

    /*
     * CA-2-05: the customer half, for the fraud queue.
     *
     * Deliberately a separate method from the staff one rather than a relaxed version of
     * it: `setStaffActiveInternal` refuses a CUSTOMER, this refuses everything else. Two
     * routes that cannot be confused is worth more than one route with a flag, because the
     * callers are different services with different reasons — HR moving an employee, and
     * head office blocking a fraudster.
     */
    it('suspends an end customer, and never tells hr-service', async () => {
      const customer = makeCustomer({ phone: '+628995550010', role: Role.CUSTOMER });
      customers.seed(customer);

      const off = await service.setCustomerActiveInternal(customer.id, false);

      // SUSPENDED is what `ensureCanAuthenticate` refuses at sign-in — the block is real
      // at the only door that matters, rather than a status on a queue.
      expect(off.status).toBe(CustomerStatus.SUSPENDED);
      expect(hr.activeCalls).toEqual([]);
    });

    it('reinstates an end customer when a flag is cleared', async () => {
      const customer = makeCustomer({
        phone: '+628995550011',
        role: Role.CUSTOMER,
        status: CustomerStatus.SUSPENDED,
      });
      customers.seed(customer);

      const on = await service.setCustomerActiveInternal(customer.id, true);

      expect(on.status).toBe(CustomerStatus.ACTIVE);
    });

    /*
     * Suspending staff has to go through the HR path, which also tells hr-service. Doing it
     * here would leave the employee record saying they still work here.
     */
    it('refuses staff and an unknown account', async () => {
      const staff = await service.inviteStaff(
        '+628995550012',
        Role.KEPALA_DEPOT,
        'Budi',
        'depot-1',
      );
      await expect(service.setCustomerActiveInternal(staff.id, false)).rejects.toBeInstanceOf(
        InvalidStaffRoleError,
      );
      await expect(
        service.setCustomerActiveInternal('11111111-1111-4111-8111-111111111111', false),
      ).rejects.toBeInstanceOf(CustomerNotFoundError);
    });

    // A switched-off login used to be refused at the NEXT sign-in only: its refresh tokens
    // stayed valid, so the session in the person's pocket kept working.
    it('revokes every session when a login is switched off, and not when it is switched on', async () => {
      const staff = await service.inviteStaff('+628995550010', Role.STAFF_DEPOT, 'Andi', 'depot-1');
      const revokeAll = jest.spyOn(sessions, 'revokeAll');

      await service.setStaffActive(staff.id, false);
      expect(revokeAll).toHaveBeenCalledWith(staff.id);

      revokeAll.mockClear();
      await service.setStaffActive(staff.id, true);
      expect(revokeAll).not.toHaveBeenCalled();
    });

    it('revokes sessions on the route hr-service calls too, and for a suspended customer', async () => {
      const staff = await service.inviteStaff('+628995550011', Role.KEPALA_DEPOT, 'Rina', 'depot-1');
      const customer = makeCustomer({ phone: '+628995550012', role: Role.CUSTOMER });
      customers.seed(customer);
      const revokeAll = jest.spyOn(sessions, 'revokeAll');

      await service.setStaffActiveInternal(staff.id, false);
      await service.setCustomerActiveInternal(customer.id, false);

      expect(revokeAll).toHaveBeenCalledWith(staff.id);
      expect(revokeAll).toHaveBeenCalledWith(customer.id);
    });

    // A customer session outlives the promotion and keeps a cached CUSTOMER profile, so the
    // staff app opened on the shop until the person signed in again.
    it('ends the sessions of a customer promoted to staff, but not of a staff re-invite', async () => {
      const customer = makeCustomer({ phone: '+628995550020', role: Role.CUSTOMER });
      customers.seed(customer);
      const revokeAll = jest.spyOn(sessions, 'revokeAll');

      await service.inviteStaff(
        '+628995550020',
        Role.FRANCHISE_OWNER,
        'Widya',
        undefined,
        undefined,
        Role.SUPER_ADMIN,
      );
      expect(revokeAll).toHaveBeenCalledWith(customer.id);

      revokeAll.mockClear();
      await service.inviteStaff(
        '+628995550020',
        Role.FRANCHISE_OWNER,
        'Widya',
        undefined,
        undefined,
        Role.SUPER_ADMIN,
      );
      expect(revokeAll).not.toHaveBeenCalled();
    });

    it('ends the sessions of a customer given a staff role by account id', async () => {
      const customer = makeCustomer({ phone: '+628995550021', role: Role.CUSTOMER });
      customers.seed(customer);
      const revokeAll = jest.spyOn(sessions, 'revokeAll');

      await service.setStaffRole(customer.id, Role.STAFF_DEPOT, 'depot-1');
      expect(revokeAll).toHaveBeenCalledWith(customer.id);

      revokeAll.mockClear();
      await service.setStaffRole(customer.id, Role.STAFF_DEPOT, 'depot-2');
      expect(revokeAll).not.toHaveBeenCalled();
    });

    it('refuses to switch off your own login from the console', async () => {
      const staff = await service.inviteStaff('+628995550013', Role.HEAD_OFFICE, 'Kantor', undefined, undefined, Role.SUPER_ADMIN);

      await expect(service.setStaffActive(staff.id, false, staff.id)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      // Switching yourself ON is harmless, and the HR path passes no actor at all.
      await expect(service.setStaffActive(staff.id, true, staff.id)).resolves.toBeDefined();
      await expect(service.setStaffActiveInternal(staff.id, false)).resolves.toBeDefined();
    });

    // Delete had this guard; disabling walked straight around it, and a suspended last
    // super admin is as unrecoverable as a deleted one.
    it('refuses to switch off the last active super admin, but allows it when another exists', async () => {
      const only = makeCustomer({ phone: '+628995550014', role: Role.SUPER_ADMIN });
      customers.seed(only);
      const revokeAll = jest.spyOn(sessions, 'revokeAll');

      await expect(service.setStaffActive(only.id, false)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.setStaffActiveInternal(only.id, false)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(revokeAll).not.toHaveBeenCalled();
      expect((await customers.findById(only.id))?.status).toBe(CustomerStatus.ACTIVE);

      const second = makeCustomer({ phone: '+628995550015', role: Role.SUPER_ADMIN });
      customers.seed(second);
      const off = await service.setStaffActiveInternal(only.id, false);
      expect(off.status).toBe(CustomerStatus.SUSPENDED);
      expect(revokeAll).toHaveBeenCalledWith(only.id);

      // `second` is now the last active one.
      await expect(service.setStaffActiveInternal(second.id, false)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('answers not-found when a super admin vanishes between the read and the locked write', async () => {
      const sa = makeCustomer({ phone: '+628995550016', role: Role.SUPER_ADMIN });
      customers.seed(sa);
      customers.seed(makeCustomer({ phone: '+628995550017', role: Role.SUPER_ADMIN }));
      jest.spyOn(customers, 'suspendGuardingLastSuperAdmin').mockResolvedValue('not-found');
      const find = jest.spyOn(customers, 'findById');
      find.mockResolvedValueOnce((await customers.findById(sa.id)) as never);
      find.mockResolvedValueOnce(null);

      await expect(service.setStaffActiveInternal(sa.id, false)).rejects.toBeInstanceOf(
        CustomerNotFoundError,
      );
    });

    // Deleting anonymises the identity; "activate" must not bring back a record nobody can
    // read. Locks the 0a fix to SUSPENDED only.
    it('never revives a deleted account', async () => {
      const deleted = makeCustomer({
        phone: '+628995550004',
        role: Role.STAFF_DEPOT,
        status: CustomerStatus.DELETED,
      });
      customers.seed(deleted);

      const result = await service.setStaffActive(deleted.id, true);

      expect(result.status).toBe(CustomerStatus.DELETED);
    });
  });

  // The bulk wizard is the invite path in a loop, so what matters is that one bad row
  // cannot take the file down with it, and that a re-upload reports the truth.
  describe('importStaff', () => {
    it('creates good rows, fails only the bad one, and calls a re-upload updated', async () => {
      const first = await service.importStaff([
        { ...EMPLOYMENT, phone: '+628990004001', role: Role.SUPERVISOR, fullName: 'Kantor' },
        // Depot-locked with no depot: rejected by inviteStaff, so this row alone fails.
        { ...EMPLOYMENT, phone: '+628990004002', role: Role.KEPALA_DEPOT, fullName: 'Tanpa Depot' },
        {
          ...EMPLOYMENT,
          phone: '+628990004003',
          role: Role.STAFF_DEPOT,
          fullName: 'Joko',
          depotId: 'depot-1',
        },
      ]);

      expect(first).toMatchObject({ created: 2, updated: 0, failed: 1 });
      expect(first.results[1]).toMatchObject({ row: 2, status: 'failed' });
      expect(first.results[0].id).toBeDefined();

      // Same file again: the two accounts now exist, so they are promoted, not duplicated.
      const second = await service.importStaff([
        { ...EMPLOYMENT, phone: '+628990004001', role: Role.FINANCE, fullName: 'Kantor' },
        {
          ...EMPLOYMENT,
          phone: '+628990004003',
          role: Role.STAFF_DEPOT,
          fullName: 'Joko',
          depotId: 'depot-1',
        },
      ], Role.SUPER_ADMIN); // FINANCE is SUPER_ADMIN-granted since CORE-1
      expect(second).toMatchObject({ created: 0, updated: 2, failed: 0 });
      expect(second.results[0].id).toBe(first.results[0].id);
    });

    /*
     * K-4: the employee half leaves in ONE call now. What matters is that the per-row
     * verdicts still land on the right rows — an account minted without its employee record
     * is the half-a-person this release exists to remove, and reporting it as `created`
     * would hide exactly the rows somebody has to go and finish by hand.
     */
    it('sends every non-owner row in one batch, and skips the franchise owner', async () => {
      const spy = jest.spyOn(hr, 'provisionEmployees');
      await service.importStaff([
        { ...EMPLOYMENT, phone: '+628990004101', role: Role.SUPERVISOR, fullName: 'Kantor' },
        { ...EMPLOYMENT, phone: '+628990004102', role: Role.FRANCHISE_OWNER, fullName: 'Pemilik' },
      ]);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0]).toHaveLength(1);
    });

    it('downgrades a row hr-service refused, and says why', async () => {
      hr.provisionEmployees = async (inputs) =>
        inputs.map((_i, index) => ({ index, ok: false, message: 'NIK sudah dipakai' }));

      const summary = await service.importStaff([
        { ...EMPLOYMENT, phone: '+628990004201', role: Role.SUPERVISOR, fullName: 'Kantor' },
      ]);

      expect(summary).toMatchObject({ created: 0, failed: 1 });
      expect(summary.results[0]?.message).toContain('NIK');
    });

    // A row hr-service never spoke for is not a pass.
    it('fails a row hr-service returned no verdict for', async () => {
      hr.provisionEmployees = async () => [];

      const summary = await service.importStaff([
        { ...EMPLOYMENT, phone: '+628990004301', role: Role.SUPERVISOR, fullName: 'Kantor' },
      ]);

      expect(summary).toMatchObject({ created: 0, failed: 1 });
      expect(summary.results[0]?.message).toContain('tidak melaporkan');
    });

    it('fails every pending row when the batch call itself does not land', async () => {
      hr.provisionEmployees = async () => {
        throw new Error('hr-service tidak terjangkau');
      };

      const summary = await service.importStaff([
        { ...EMPLOYMENT, phone: '+628990004401', role: Role.SUPERVISOR, fullName: 'A' },
        { ...EMPLOYMENT, phone: '+628990004402', role: Role.FINANCE, fullName: 'B' },
      ]);

      expect(summary).toMatchObject({ created: 0, failed: 2 });
      expect(summary.results[0]?.message).toContain('tidak terjangkau');
    });

    // An updated row that then fails its employee half must leave `updated` behind too,
    // not just increment `failed`.
    it('moves a re-uploaded row out of updated when its employee half fails', async () => {
      await service.importStaff([
        { ...EMPLOYMENT, phone: '+628990004501', role: Role.SUPERVISOR, fullName: 'Kantor' },
      ]);
      hr.provisionEmployees = async (inputs) =>
        inputs.map((_i, index) => ({ index, ok: false, message: 'ditolak' }));

      const again = await service.importStaff([
        { ...EMPLOYMENT, phone: '+628990004501', role: Role.SUPERVISOR, fullName: 'Kantor' },
      ]);
      expect(again).toMatchObject({ created: 0, updated: 0, failed: 1 });
    });

    it('refuses the whole row when hr-service is not configured at all', async () => {
      const noHr = new AccountService(customers, sessions, new AuditService(audit));
      const summary = await noHr.importStaff([
        { ...EMPLOYMENT, phone: '+628990004601', role: Role.SUPERVISOR, fullName: 'Kantor' },
      ]);
      expect(summary).toMatchObject({ created: 0, failed: 1 });
    });
  });

  /*
   * D-4: the FRANCHISE_OWNER skip branches on the INPUT role here and on the STORED role at
   * status and delete, so re-inviting an existing employee as an owner stranded their row.
   * It is closed instead — an owner is a counterparty, so the employee half has to end.
   */
  describe('inviteStaffWithEmployee for a franchise owner', () => {
    it('closes any employee record instead of provisioning one', async () => {
      await service.inviteStaffWithEmployee(
        { ...EMPLOYMENT, phone: '+628990005001', role: Role.FRANCHISE_OWNER, fullName: 'Pemilik' },
        Role.SUPER_ADMIN,
      );
      expect(hr.calls).toHaveLength(0);
      expect(hr.activeCalls[0]).toMatchObject({ active: false });
    });

    it('does not fail the invite when hr-service cannot be told', async () => {
      hr.setEmployeeActive = async () => {
        throw new Error('hr down');
      };
      await expect(
        service.inviteStaffWithEmployee(
          { ...EMPLOYMENT, phone: '+628990005002', role: Role.FRANCHISE_OWNER, fullName: 'Pemilik' },
          Role.SUPER_ADMIN,
        ),
      ).resolves.toBeDefined();
    });
  });

  // setStaffRole backs an HR jabatan change: the account already exists and only its role
  // (and possibly its depot) moves. It must never mint an account, and it enforces the same
  // depot rule as the invite path.
  describe('custom roles', () => {
    const ROLE = 'C_kasir' as unknown as Role;
    afterEach(() => {
      loadCustomRoles([]);
      loadRoleSettings([]);
    });

    it('refuses a built-in role that has been switched off', async () => {
      loadRoleSettings([{ roleKey: 'FINANCE', disabled: true }]);
      await expect(
        service.inviteStaff('+628990004009', Role.FINANCE, 'F', undefined, undefined, Role.SUPER_ADMIN),
      ).rejects.toBeInstanceOf(InvalidStaffRoleError);
    });

    it('refuses a custom role that is not active, on invite and on role change', async () => {
      await expect(
        service.inviteStaff('+628990004001', ROLE, 'Kasir', 'depot-1', undefined, Role.SUPER_ADMIN),
      ).rejects.toBeInstanceOf(InvalidStaffRoleError);
      const staff = await service.inviteStaff('+628990004002', Role.HEAD_OFFICE, 'K', undefined, undefined, Role.SUPER_ADMIN);
      await expect(service.setStaffRole(staff.id, ROLE, 'depot-1', Role.SUPER_ADMIN)).rejects.toBeInstanceOf(
        InvalidStaffRoleError,
      );
    });

    it('provisions the employee WITHOUT a jabatan, so hr-service accepts the invite', async () => {
      loadCustomRoles([{ key: 'C_kasir', name: 'Kasir', scope: 'LOCKED' }]);
      await service.inviteStaffWithEmployee(
        { ...EMPLOYMENT, phone: '+628990004010', role: ROLE, fullName: 'Kasir', depotId: 'depot-1' },
        Role.SUPER_ADMIN,
      );
      const sent = hr.calls.at(-1);
      expect(sent).toBeDefined();
      expect(sent && 'role' in sent ? sent.role : 'absent').toBeUndefined();
    });

    it('lets SUPER_ADMIN assign an active one, refuses head office, and a LOCKED role needs a depot', async () => {
      loadCustomRoles([{ key: 'C_kasir', name: 'Kasir', scope: 'LOCKED' }]);
      await expect(
        service.inviteStaff('+628990004003', ROLE, 'Kasir', 'depot-1', undefined, Role.HEAD_OFFICE),
      ).rejects.toBeInstanceOf(RoleEscalationError);
      await expect(
        service.inviteStaff('+628990004004', ROLE, 'Kasir', undefined, undefined, Role.SUPER_ADMIN),
      ).rejects.toBeInstanceOf(StaffDepotRequiredError);
      const ok = await service.inviteStaff('+628990004005', ROLE, 'Kasir', 'depot-1', undefined, Role.SUPER_ADMIN);
      expect(ok.role).toBe('C_kasir');
    });
  });

  describe('setStaffRole', () => {
    it('rejects demoting to CUSTOMER and an unknown account', async () => {
      const staff = await service.inviteStaff('+628990003001', Role.HEAD_OFFICE, 'Kantor', undefined, undefined, Role.SUPER_ADMIN);
      await expect(service.setStaffRole(staff.id, Role.CUSTOMER)).rejects.toBeInstanceOf(
        InvalidStaffRoleError,
      );
      await expect(
        service.setStaffRole('00000000-0000-4000-8000-000000000000', Role.HEAD_OFFICE),
      ).rejects.toBeInstanceOf(CustomerNotFoundError);
    });

    it('keeps the account on its current depot when none is passed', async () => {
      const staff = await service.inviteStaff('+628990003002', Role.STAFF_DEPOT, 'Joko', 'depot-1');
      const moved = await service.setStaffRole(staff.id, Role.KEPALA_DEPOT);
      expect(moved).toMatchObject({ role: Role.KEPALA_DEPOT, assignedDepotId: 'depot-1' });
    });

    it('reassigns the depot when one is passed', async () => {
      const staff = await service.inviteStaff('+628990003003', Role.STAFF_DEPOT, 'Joko', 'depot-1');
      const moved = await service.setStaffRole(staff.id, Role.STAFF_DEPOT, 'depot-2');
      expect(moved.assignedDepotId).toBe('depot-2');
    });

    it('refuses to leave a depot-locked role without a depot', async () => {
      const office = await service.inviteStaff('+628990003004', Role.HEAD_OFFICE, 'Kantor', undefined, undefined, Role.SUPER_ADMIN);
      // No depot on the account and none supplied.
      await expect(service.setStaffRole(office.id, Role.KEPALA_DEPOT, undefined, Role.SUPER_ADMIN)).rejects.toBeInstanceOf(
        StaffDepotRequiredError,
      );
      const staff = await service.inviteStaff('+628990003005', Role.STAFF_DEPOT, 'Joko', 'depot-1');
      // Explicitly clearing the depot is refused too.
      await expect(service.setStaffRole(staff.id, Role.STAFF_DEPOT, null)).rejects.toBeInstanceOf(
        StaffDepotRequiredError,
      );
    });

    it('moves an office role that never had a depot', async () => {
      const office = await service.inviteStaff('+628990003006', Role.HEAD_OFFICE, 'Kantor', undefined, undefined, Role.SUPER_ADMIN);
      const moved = await service.setStaffRole(office.id, Role.FINANCE, undefined, Role.SUPER_ADMIN);
      expect(moved).toMatchObject({ role: Role.FINANCE, assignedDepotId: null });
    });

    /*
     * SEC-AUDIT CORE-1. This path never asked who was granting: it is reached only from
     * hr-service, and hr-service's `hrAdmin` is held by head office too — so a jabatan edit
     * was a second door to MANAGER, beside the invite the grant rule had just closed. HR
     * promoting along the supervision chain stays ordinary work (owner decision 2026-09-11).
     */
    it('refuses a promotion to MANAGER that nobody vouched for, or that head office asked for', async () => {
      const staff = await service.inviteStaff('+628990003007', Role.SUPERVISOR, 'Spv');
      await expect(service.setStaffRole(staff.id, Role.MANAGER)).rejects.toBeInstanceOf(
        RoleEscalationError,
      );
      await expect(
        service.setStaffRole(staff.id, Role.MANAGER, undefined, Role.HEAD_OFFICE),
      ).rejects.toBeInstanceOf(RoleEscalationError);
    });

    /*
     * Lending a depot MANAGER to another depot re-asserts the role they already hold; only the
     * depot moves. The grant rule guards ESCALATION, so it must not fire when nothing is
     * granted. The cross-depot sweep passes the role of whoever planned the loan, and that is
     * HEAD_OFFICE or DIREKTUR as often as HR - without this, a loan of a manager failed five
     * times and ended FAILED, and so did the return trip.
     */
    it('lets anyone who may plan a loan move a MANAGER between depots without re-granting MANAGER', async () => {
      const mgr = await service.inviteStaff('+628990003020', Role.MANAGER, 'Mgr', 'depot-1', undefined, Role.HR);
      for (const planner of [Role.HEAD_OFFICE, Role.DIREKTUR, Role.MANAGER, undefined]) {
        const moved = await service.setStaffRole(mgr.id, Role.MANAGER, 'depot-2', planner as Role | undefined);
        expect(moved).toMatchObject({ role: Role.MANAGER, assignedDepotId: 'depot-2' });
      }
    });

    it('still refuses to MAKE a MANAGER out of a supervisor on the same actors', async () => {
      const spv = await service.inviteStaff('+628990003021', Role.SUPERVISOR, 'Spv2');
      await expect(
        service.setStaffRole(spv.id, Role.MANAGER, 'depot-2', Role.DIREKTUR),
      ).rejects.toBeInstanceOf(RoleEscalationError);
    });

    it('lets HR promote to MANAGER', async () => {
      const staff = await service.inviteStaff('+628990003008', Role.SUPERVISOR, 'Spv');
      const moved = await service.setStaffRole(staff.id, Role.MANAGER, undefined, Role.HR);
      expect(moved).toMatchObject({ role: Role.MANAGER });
    });

    /*
     * The third HR → auth push, next to role and status. Before it the HQ staff directory
     * (which reads THIS service, not the HR table) kept the name the invite was made with
     * forever, and a corrected phone number changed only the HR record while the OTP kept
     * going to the old one.
     */
    describe('updateStaffProfileInternal', () => {
      it('carries a corrected name and normalises the new login number', async () => {
        const staff = await service.inviteStaff(
          '+628990004001',
          Role.STAFF_DEPOT,
          'Budi',
          'depot-1',
        );

        const updated = await service.updateStaffProfileInternal(staff.id, {
          fullName: 'Budi Santoso',
          phone: '08990004009',
        });

        expect(updated).toMatchObject({ fullName: 'Budi Santoso', phone: '+628990004009' });
        // The old number is free again — it is the login identity, not a second field.
        expect(await customers.findByPhone('+628990004001')).toBeNull();
      });

      // F-003: a lost phone stayed signed in for up to 30 days after HR moved the number off it.
      it('ends every session when the number moves, and none when only the name changes', async () => {
        const staff = await service.inviteStaff(
          '+628990004005',
          Role.STAFF_DEPOT,
          'Dewi',
          'depot-1',
        );
        const account = (await customers.findById(staff.id))!;
        await sessions.issueForCustomer(account, ctx);
        await sessions.issueForCustomer(account, ctx);

        await service.updateStaffProfileInternal(staff.id, { fullName: 'Dewi Lestari' });
        await service.updateStaffProfileInternal(staff.id, { phone: '+628990004005' });
        expect(await sessions.listActive(staff.id)).toHaveLength(2);

        await service.updateStaffProfileInternal(staff.id, { phone: '+628990004006' });
        expect(await sessions.listActive(staff.id)).toHaveLength(0);
      });

      it('leaves untouched fields alone, including its own unchanged number', async () => {
        const staff = await service.inviteStaff(
          '+628990004002',
          Role.STAFF_DEPOT,
          'Rina',
          'depot-1',
        );

        const updated = await service.updateStaffProfileInternal(staff.id, {
          phone: '+628990004002',
        });

        expect(updated).toMatchObject({ fullName: 'Rina', phone: '+628990004002' });
      });

      // Never a merge: the number IS the login, so moving it onto an account that exists
      // would hand one person another's session.
      it('refuses a number that already belongs to somebody else, and an unknown account', async () => {
        const staff = await service.inviteStaff(
          '+628990004003',
          Role.STAFF_DEPOT,
          'Joko',
          'depot-1',
        );
        await service.inviteStaff('+628990004004', Role.STAFF_DEPOT, 'Sari', 'depot-1');

        await expect(
          service.updateStaffProfileInternal(staff.id, { phone: '+628990004004' }),
        ).rejects.toBeInstanceOf(PhoneAlreadyRegisteredError);

        await expect(
          service.updateStaffProfileInternal('00000000-0000-4000-8000-000000000000', {
            fullName: 'X',
          }),
        ).rejects.toBeInstanceOf(CustomerNotFoundError);
      });

      // F-002: the number is the account, so whoever moves it can take it over.
      describe('who may move a login', () => {
        const NEXT = '+628990004201';
        const seed = async (role: Role, over: Partial<ReturnType<Customer['toProps']>> = {}) => {
          const person = makeCustomer({ role, phone: '+628990004200', ...over });
          customers.seed(person);
          await sessions.issueForCustomer(person, ctx);
          return person;
        };

        it.each([Role.SUPER_ADMIN, Role.DIREKTUR, Role.FINANCE, Role.HR, Role.HEAD_OFFICE, Role.FRANCHISE_OWNER, Role.CUSTOMER])(
          'refuses HR the number of a %s, and touches nothing',
          async (role) => {
            const person = await seed(role);
            await expect(
              service.updateStaffProfileInternal(person.id, { phone: NEXT, fullName: 'X', actorId: 'hr-1', grantedBy: Role.HR }),
            ).rejects.toBeInstanceOf(ForbiddenException);
            expect((await customers.findById(person.id))?.toProps()).toMatchObject({ phone: '+628990004200', fullName: null });
            expect(await sessions.listActive(person.id)).toHaveLength(1);
          },
        );

        it.each([Role.STAFF_DEPOT, Role.KEPALA_DEPOT, Role.SUPERVISOR, Role.MANAGER])('lets HR correct a %s', async (role) => {
          const person = await seed(role);
          await expect(
            service.updateStaffProfileInternal(person.id, { phone: NEXT, actorId: 'hr-1', grantedBy: Role.HR }),
          ).resolves.toMatchObject({ phone: NEXT, role });
        });

        it('lets a super admin move an office account, and refuses a call that does not say who asks', async () => {
          const person = await seed(Role.DIREKTUR);
          await expect(service.updateStaffProfileInternal(person.id, { phone: NEXT })).rejects.toBeInstanceOf(ForbiddenException);
          await expect(
            service.updateStaffProfileInternal(person.id, { phone: NEXT, actorId: 'boss', grantedBy: Role.SUPER_ADMIN }),
          ).resolves.toMatchObject({ phone: NEXT });
        });

        it('refuses anybody their own number: that is changed with a code from the old one', async () => {
          const boss = await seed(Role.SUPER_ADMIN);
          await expect(
            service.updateStaffProfileInternal(boss.id, { phone: NEXT, actorId: boss.id, grantedBy: Role.SUPER_ADMIN }),
          ).rejects.toThrow(/halaman Akun/);
        });

        // The way round: make the account one HR may move first.
        it.each([Role.SUPER_ADMIN, Role.DIREKTUR, Role.FINANCE, Role.HR, Role.HEAD_OFFICE, Role.FRANCHISE_OWNER])(
          'does not let HR turn a %s into depot staff, by invitation or by jabatan',
          async (role) => {
            const person = await seed(role);
            await expect(
              service.inviteStaff('08990004200', Role.STAFF_DEPOT, 'X', 'depot-1', undefined, Role.HR),
            ).rejects.toBeInstanceOf(RoleEscalationError);
            await expect(service.setStaffRole(person.id, Role.STAFF_DEPOT, 'depot-1', Role.HR)).rejects.toBeInstanceOf(RoleEscalationError);
            await expect(service.setStaffRole(person.id, Role.STAFF_DEPOT, 'depot-1')).rejects.toBeInstanceOf(RoleEscalationError);
            expect((await customers.findById(person.id))?.toProps()).toMatchObject({ role, fullName: null });
            await expect(
              service.setStaffRole(person.id, Role.STAFF_DEPOT, 'depot-1', Role.SUPER_ADMIN),
            ).resolves.toMatchObject({ role: Role.STAFF_DEPOT });
          },
        );

        it('still lets HR take back the one office-side role it hands out', async () => {
          const person = await seed(Role.MANAGER);
          await expect(service.setStaffRole(person.id, Role.STAFF_DEPOT, 'depot-1', Role.HR)).resolves.toMatchObject({ role: Role.STAFF_DEPOT });
        });

        it('leaves the number of a customer HR hired to a super admin, once the account has a history', async () => {
          const shopper = await seed(Role.CUSTOMER);
          shoppers.add(shopper.id);
          await service.inviteStaff('+628990004200', Role.STAFF_DEPOT, 'X', 'depot-1', undefined, Role.HR);
          await expect(
            service.updateStaffProfileInternal(shopper.id, { phone: NEXT, actorId: 'hr-1', grantedBy: Role.HR }),
          ).rejects.toThrow(/pernah dipakai sebagai pelanggan/);
          expect((await customers.findById(shopper.id))?.phone).toBe('+628990004200');
          await expect(
            service.updateStaffProfileInternal(shopper.id, { phone: NEXT, actorId: 'boss', grantedBy: Role.SUPER_ADMIN }),
          ).resolves.toMatchObject({ phone: NEXT });
        });

        it('still takes a rename, and a number sent along unchanged, for every role', async () => {
          const person = await seed(Role.DIREKTUR);
          await expect(
            service.updateStaffProfileInternal(person.id, { fullName: 'Bimo', phone: '08990004200', actorId: 'hr-1', grantedBy: Role.HR }),
          ).resolves.toMatchObject({ fullName: 'Bimo', phone: '+628990004200' });
          expect(await sessions.listActive(person.id)).toHaveLength(1);
        });

        it('gives no number back to a deleted login', async () => {
          const gone = await seed(Role.STAFF_DEPOT, { status: CustomerStatus.DELETED });
          await expect(service.updateStaffProfileInternal(gone.id, { phone: NEXT })).rejects.toThrow(/sudah dihapus/);
        });

        it('writes who did it with the numbers masked, and tells the person', async () => {
          const told = jest.fn(async () => undefined);
          const telling = new AccountService(
            customers, sessions, new AuditService(audit), hr, undefined, undefined, { isUnused: async () => true }, undefined,
            { sendPhoneChanged: told, sendWelcome: jest.fn() } as never,
          );
          const person = await seed(Role.STAFF_DEPOT, { fullName: 'Rouf' });
          await telling.updateStaffProfileInternal(person.id, { phone: NEXT, actorId: 'hr-1', grantedBy: Role.HR });

          const row = audit.entries.find((e) => e.action === AuditAction.PHONE_CHANGED)!;
          expect(row).toMatchObject({ customerId: person.id, metadata: { proof: 'none', by: 'hr-1' } });
          expect(JSON.stringify(row)).not.toMatch(/62899000420[01]/);
          expect(told).toHaveBeenCalledWith('+628990004200', expect.not.stringContaining(NEXT), 'Rouf', person.id);

          // An outage of the notice does not undo the move.
          told.mockRejectedValueOnce(new Error('down'));
          await expect(telling.updateStaffProfileInternal(person.id, { phone: '+628990004202' })).resolves.toMatchObject({ phone: '+628990004202' });
        });

        it('says so when the number changed under it', async () => {
          const person = await seed(Role.STAFF_DEPOT);
          jest.spyOn(customers, 'movePhone').mockResolvedValueOnce(null);
          await expect(service.updateStaffProfileInternal(person.id, { phone: NEXT })).rejects.toThrow(/Muat ulang/);
        });
      });

      // Owner decision 28 Dec 2026: a customer whose old number is dead goes through a super admin.
      describe('correctCustomerPhone', () => {
        const NEXT = '+628990004301';
        let boss: Customer;
        beforeEach(() => {
          boss = makeCustomer({ role: Role.SUPER_ADMIN, phone: '+628990004300' });
          customers.seed(boss);
        });

        it('moves the customer, signs them out and records who did it', async () => {
          const person = makeCustomer({ phone: '+628990004302' });
          customers.seed(person);
          await sessions.issueForCustomer(person, ctx);

          await expect(service.correctCustomerPhone(person.id, { seenPhone: person.phone, phone: '08990004301' }, boss.id)).resolves.toMatchObject({ phone: NEXT });
          expect(await sessions.listActive(person.id)).toHaveLength(0);
          expect(audit.entries.find((e) => e.action === AuditAction.PHONE_CHANGED)).toMatchObject({
            customerId: person.id,
            metadata: { by: boss.id },
          });
        });

        it.each([
          ['an HR login', { role: Role.HR }],
          ['a customer', { role: Role.CUSTOMER }],
          ['a suspended super admin', { role: Role.SUPER_ADMIN, status: CustomerStatus.SUSPENDED }],
        ])('refuses %s, whatever their token says', async (_who, over) => {
          const actor = makeCustomer({ phone: '+628990004303', ...over });
          const person = makeCustomer({ phone: '+628990004302' });
          customers.seed(actor);
          customers.seed(person);
          await expect(service.correctCustomerPhone(person.id, { seenPhone: person.phone, phone: NEXT }, actor.id)).rejects.toBeInstanceOf(ForbiddenException);
          await expect(service.correctCustomerPhone(person.id, { seenPhone: person.phone, phone: NEXT }, 'nobody')).rejects.toBeInstanceOf(ForbiddenException);
          expect((await customers.findById(person.id))?.phone).toBe('+628990004302');
        });

        it('sends staff to HR, and refuses a deleted account and the same number', async () => {
          const staff = makeCustomer({ role: Role.STAFF_DEPOT, phone: '+628990004304' });
          const gone = makeCustomer({ phone: '+628990004305', status: CustomerStatus.DELETED });
          const person = makeCustomer({ phone: '+628990004302' });
          [staff, gone, person].forEach((c) => customers.seed(c));
          await expect(service.correctCustomerPhone(staff.id, { seenPhone: staff.phone, phone: NEXT }, boss.id)).rejects.toThrow(/HR/);
          await expect(service.correctCustomerPhone(boss.id, { seenPhone: boss.phone, phone: NEXT }, boss.id)).rejects.toThrow(/HR/);
          await expect(service.correctCustomerPhone(gone.id, { seenPhone: gone.phone, phone: NEXT }, boss.id)).rejects.toBeInstanceOf(CustomerNotFoundError);
          await expect(service.correctCustomerPhone(person.id, { seenPhone: person.phone, phone: '08990004302' }, boss.id)).rejects.toBeInstanceOf(PhoneUnchangedError);
        });

        it('refuses when the account has another number than the screen showed', async () => {
          const person = makeCustomer({ phone: '+628990004302' });
          customers.seed(person);
          await expect(
            service.correctCustomerPhone(person.id, { phone: NEXT, seenPhone: '+628990004309' }, boss.id),
          ).rejects.toThrow(/Muat ulang/);
          expect((await customers.findById(person.id))?.phone).toBe('+628990004302');
        });

        it('never takes a number somebody uses', async () => {
          const person = makeCustomer({ phone: '+628990004302' });
          const other = makeCustomer({ phone: NEXT });
          customers.seed(person);
          customers.seed(other);
          await expect(
            service.correctCustomerPhone(person.id, { seenPhone: person.phone, phone: NEXT, closeUnusedCustomer: true }, boss.id),
          ).rejects.toBeInstanceOf(PhoneAlreadyRegisteredError);
          expect((await customers.findById(other.id))?.phone).toBe(NEXT);
        });
      });

      /*
       * HR-0044, HR-0054, HR-0020, HR-0050 (2026-11): HR's record carried a wrong number, the
       * employee signed up as a customer on their real one, and HR's correction 409'd into a
       * hand-written DB fix every time. A customer account nobody ever used is closed instead.
       */
      describe('onto a number held by a customer account', () => {
        let footprint: { unused: boolean | Error; asked: string[]; isUnused(id: string): Promise<boolean> };
        let scrubbed: string[];
        let closing: AccountService;

        beforeEach(() => {
          footprint = {
            unused: true,
            asked: [],
            isUnused: async (id) => {
              // The login being moved is asked about too; what these cases are about is the other account.
              if (customers.rows.get(id)?.role !== Role.CUSTOMER) return true;
              footprint.asked.push(id);
              if (footprint.unused instanceof Error) throw footprint.unused;
              return footprint.unused;
            },
          };
          scrubbed = [];
          closing = new AccountService(
            customers,
            sessions,
            new AuditService(audit),
            hr,
            undefined,
            {
              findOpen: async () => null,
              // The Prisma repository writes the tombstone, DELETED and drops every refresh token
              // in one transaction; the identity half is what this test can see.
              anonymiseCustomer: async (id: string, identity: Record<string, unknown>) => {
                const row = customers.rows.get(id);
                if (row) customers.rows.set(id, { ...row, ...identity, status: CustomerStatus.DELETED });
              },
            } as never,
            footprint,
            { anonymise: async (id: string) => void scrubbed.push(id) } as never,
          );
        });

        // Owner decision 2026-11-20: a typo must not quietly close a stranger's account and hand
        // them the staff login, so the first save names the account and HR confirms.
        it('asks HR to confirm first, naming the account, and touches nothing', async () => {
          const staff = await closing.inviteStaff('+628990004111', Role.STAFF_DEPOT, 'Andi', 'depot-1');
          const createdAt = new Date('2026-11-18T05:00:00.000Z');
          const dup = makeCustomer({ phone: '+628990004112', fullName: 'Andi', createdAt });
          customers.seed(dup);

          const refused = closing.updateStaffProfileInternal(staff.id, { phone: '+628990004112' });
          await expect(refused).rejects.toBeInstanceOf(PhoneHeldByUnusedCustomerError);
          await expect(refused).rejects.toMatchObject({
            details: { customerName: 'Andi', createdAt: createdAt.toISOString() },
          });

          expect((await customers.findById(dup.id))?.status).toBe(CustomerStatus.ACTIVE);
          expect((await customers.findById(staff.id))?.phone).toBe('+628990004111');
          expect(scrubbed).toEqual([]);
        });

        it('closes an unused one and moves the staff login onto the number, once HR confirms', async () => {
          const staff = await closing.inviteStaff('+628990004101', Role.STAFF_DEPOT, 'Andi', 'depot-1');
          const dup = makeCustomer({ phone: '+628990004102' });
          customers.seed(dup);

          const updated = await closing.updateStaffProfileInternal(staff.id, {
            phone: '08990004102',
            closeUnusedCustomer: true,
          });

          expect(updated).toMatchObject({ id: staff.id, phone: '+628990004102', role: Role.STAFF_DEPOT });
          const closed = await customers.findById(dup.id);
          expect(closed?.status).toBe(CustomerStatus.DELETED);
          expect(closed?.phone).toBe(`deleted-${dup.id}`);
          expect(footprint.asked).toEqual([dup.id]);
          expect(scrubbed).toEqual([dup.id]);
          expect(audit.entries).toContainEqual(
            expect.objectContaining({
              customerId: dup.id,
              action: AuditAction.DUPLICATE_CUSTOMER_CLOSED,
              metadata: { staffId: staff.id },
            }),
          );
        });

        it('keeps the conflict for an account with history, and touches nothing', async () => {
          footprint.unused = false;
          const staff = await closing.inviteStaff('+628990004103', Role.STAFF_DEPOT, 'Dewi', 'depot-1');
          const customer = makeCustomer({ phone: '+628990004104' });
          customers.seed(customer);

          await expect(
            closing.updateStaffProfileInternal(staff.id, { phone: '+628990004104' }),
          ).rejects.toBeInstanceOf(PhoneAlreadyRegisteredError);

          expect((await customers.findById(customer.id))?.status).toBe(CustomerStatus.ACTIVE);
          expect((await customers.findById(staff.id))?.phone).toBe('+628990004103');
          expect(scrubbed).toEqual([]);
        });

        it('refuses the edit when the check cannot be made, and closes nothing', async () => {
          footprint.unused = new ServiceUnavailableException('order-service tidak terjangkau');
          const staff = await closing.inviteStaff('+628990004105', Role.STAFF_DEPOT, 'Eko', 'depot-1');
          const customer = makeCustomer({ phone: '+628990004106' });
          customers.seed(customer);

          await expect(
            closing.updateStaffProfileInternal(staff.id, { phone: '+628990004106' }),
          ).rejects.toBeInstanceOf(ServiceUnavailableException);

          expect((await customers.findById(customer.id))?.status).toBe(CustomerStatus.ACTIVE);
          expect(scrubbed).toEqual([]);
        });

        it('never asks about a number held by another staff login', async () => {
          const staff = await closing.inviteStaff('+628990004107', Role.STAFF_DEPOT, 'Joko', 'depot-1');
          await closing.inviteStaff('+628990004108', Role.STAFF_DEPOT, 'Sari', 'depot-1');

          await expect(
            closing.updateStaffProfileInternal(staff.id, { phone: '+628990004108' }),
          ).rejects.toBeInstanceOf(PhoneAlreadyRegisteredError);
          expect(footprint.asked).toEqual([]);
        });

        it('stays a conflict where the history cannot be asked at all', async () => {
          const blind = new AccountService(customers, sessions, new AuditService(audit), hr);
          const staff = await service.inviteStaff('+628990004109', Role.STAFF_DEPOT, 'Rina', 'depot-1');
          customers.seed(makeCustomer({ phone: '+628990004110' }));

          await expect(
            blind.updateStaffProfileInternal(staff.id, { phone: '+628990004110', grantedBy: Role.SUPER_ADMIN }),
          ).rejects.toBeInstanceOf(PhoneAlreadyRegisteredError);
          // And without a super admin the number is not moved at all: nobody can say the account has no history.
          await expect(
            blind.updateStaffProfileInternal(staff.id, { phone: '+628990004111', grantedBy: Role.HR }),
          ).rejects.toBeInstanceOf(ForbiddenException);
        });
      });
    });

    /*
     * B-1. hr-service calls this whenever a role OR a depot changes on an employee, and it
     * used to go through `promoteToStaff`, which lifts SUSPENDED to ACTIVE — the status a
     * resignation writes. So editing a resigned employee's DEPOT ALONE handed their login
     * back, with HR still reading RESIGNED and nothing recording that the account reopened.
     *
     * `setStaffDepot` was given its own path for exactly this reason; the role path was not.
     */
    it('does not reopen a suspended login when only the depot moves', async () => {
      const staff = await service.inviteStaff('+628990003007', Role.STAFF_DEPOT, 'Joko', 'depot-1');
      await service.setStaffActiveInternal(staff.id, false);
      expect((await service.getProfile(staff.id)).status).toBe(CustomerStatus.SUSPENDED);

      const moved = await service.setStaffRole(staff.id, Role.STAFF_DEPOT, 'depot-2');

      expect(moved.assignedDepotId).toBe('depot-2');
      expect(moved.status).toBe(CustomerStatus.SUSPENDED);
    });

    it('does not reopen a suspended login when the role itself changes either', async () => {
      const staff = await service.inviteStaff('+628990003008', Role.STAFF_DEPOT, 'Sari', 'depot-1');
      await service.setStaffActiveInternal(staff.id, false);

      const promoted = await service.setStaffRole(staff.id, Role.KEPALA_DEPOT);

      expect(promoted.role).toBe(Role.KEPALA_DEPOT);
      expect(promoted.status).toBe(CustomerStatus.SUSPENDED);
    });

    // The invite IS the place reactivation belongs: re-hiring somebody is what that path
    // means, and the fix above must not take that away.
    it('leaves the invite path able to bring somebody back', async () => {
      const staff = await service.inviteStaff('+628990003009', Role.STAFF_DEPOT, 'Rina', 'depot-1');
      await service.setStaffActiveInternal(staff.id, false);

      const rehired = await service.inviteStaff(
        '+628990003009',
        Role.STAFF_DEPOT,
        'Rina',
        'depot-1',
      );
      expect(rehired.status).toBe(CustomerStatus.ACTIVE);
    });
  });

  it('resolves a batch of ids to public profiles, deduping and dropping unknowns', async () => {
    const a = makeCustomer({ phone: '+628990002001', fullName: 'Agus' });
    const b = makeCustomer({ phone: '+628990002002', fullName: 'Bima' });
    customers.seed(a);
    customers.seed(b);

    const result = await service.lookupByIds([a.id, b.id, a.id, 'missing-id', '']);
    expect(result.map((c) => c.fullName).sort()).toEqual(['Agus', 'Bima']);
    expect(result).toHaveLength(2);

    expect(await service.lookupByIds([])).toEqual([]);
  });

  it('promotes an existing customer to a staff role', async () => {
    const customer = makeCustomer({ phone: '+628990002222', role: Role.CUSTOMER });
    customers.seed(customer);

    const promoted = await service.inviteStaff('+628990002222', Role.MANAGER, null, 'depot-1', undefined, Role.SUPER_ADMIN);
    expect(promoted.id).toBe(customer.id);
    expect(promoted.role).toBe(Role.MANAGER);
  });

  it('stores vehicle info for an invited STAFF_DEPOT but ignores it for other roles', async () => {
    const driver = await service.inviteStaff('+628990001212', Role.STAFF_DEPOT, 'Joko', 'depot-1', {
      vehicleType: 'MOTOR',
      plateNumber: 'B 1234 ABC',
    });
    expect(driver).toMatchObject({
      role: Role.STAFF_DEPOT,
      vehicleType: 'MOTOR',
      plateNumber: 'B 1234 ABC',
    });

    // Same vehicle payload on a non-driver role is dropped (not a courier).
    const operator = await service.inviteStaff(
      '+628990001313',
      Role.KEPALA_DEPOT,
      'Sari',
      'depot-1',
      {
        vehicleType: 'MOTOR',
        plateNumber: 'B 9999 ZZ',
      },
    );
    expect(operator.vehicleType).toBeNull();
    expect(operator.plateNumber).toBeNull();
  });

  it('HD-18: finds the account behind any spelling of a phone and never creates one', async () => {
    const known = makeCustomer({ phone: '+628990009001' });
    customers.seed(known);
    const found = { customerId: known.id, orderable: true };
    await expect(service.customerByPhone('0899-0009-001')).resolves.toEqual(found);
    await expect(service.customerByPhone('62899000 9001')).resolves.toEqual(found);
    const none = { customerId: null, orderable: false };
    await expect(service.customerByPhone('+628990009002')).resolves.toEqual(none);
    await expect(service.customerByPhone('not a phone')).resolves.toEqual(none);
    expect(await customers.findByPhone('+628990009002')).toBeNull();
  });

  it('WhatsApp ordering: only an ACTIVE or PENDING customer account is orderable', async () => {
    const cases: Array<[Partial<ReturnType<Customer['toProps']>>, boolean]> = [
      [{ status: CustomerStatus.ACTIVE }, true],
      [{ status: CustomerStatus.PENDING_VERIFICATION, phoneVerifiedAt: null }, true],
      [{ status: CustomerStatus.SUSPENDED }, false],
      [{ status: CustomerStatus.DELETED }, false],
      [{ role: Role.STAFF_DEPOT, assignedDepotId: 'depot-1' }, false],
      [{ role: Role.SUPER_ADMIN }, false],
    ];
    let n = 0;
    for (const [overrides, orderable] of cases) {
      const phone = `+62899100${String(++n).padStart(4, '0')}`;
      const account = makeCustomer({ phone, ...overrides });
      customers.seed(account);
      await expect(service.customerByPhone(phone)).resolves.toEqual({ customerId: account.id, orderable });
    }
  });

  it('pre-registers an unknown phone as a PENDING customer the buyer can claim', async () => {
    const result = await service.preRegisterCustomer('081299887766', 'Siti');
    expect(result.status).toBe('created');

    const created = await customers.findByPhone('+6281299887766');
    expect(created).toMatchObject({
      role: Role.CUSTOMER,
      status: CustomerStatus.PENDING_VERIFICATION,
      fullName: 'Siti',
    });
  });

  it('is idempotent for a phone already waiting on its first OTP', async () => {
    const pending = makeCustomer({
      phone: '+628129900001',
      status: CustomerStatus.PENDING_VERIFICATION,
      fullName: 'Asli',
    });
    customers.seed(pending);

    const result = await service.preRegisterCustomer('+628129900001', 'Diimpor Ulang');
    expect(result).toEqual({ customerId: pending.id, status: 'pending' });
    // The import must not rewrite what the customer will verify.
    expect((await customers.findByPhone('+628129900001'))?.fullName).toBe('Asli');
  });

  it('leaves an already-active account untouched when a depot imports its phone', async () => {
    const active = makeCustomer({ phone: '+628129900002', fullName: 'Punya Orang' });
    customers.seed(active);

    const result = await service.preRegisterCustomer('+628129900002', 'Klaim Palsu');
    expect(result).toEqual({ customerId: active.id, status: 'active' });
    expect((await customers.findByPhone('+628129900002'))?.fullName).toBe('Punya Orang');
  });

  it('rejects assigning the CUSTOMER role via invite', async () => {
    await expect(service.inviteStaff('+628990003333', Role.CUSTOMER)).rejects.toBeInstanceOf(
      InvalidStaffRoleError,
    );
  });

  it('lists only non-customer accounts', async () => {
    customers.seed(makeCustomer({ phone: '+628990004444', role: Role.CUSTOMER }));
    customers.seed(makeCustomer({ phone: '+628990005555', role: Role.KEPALA_DEPOT }));
    customers.seed(makeCustomer({ phone: '+628990006666', role: Role.HEAD_OFFICE }));

    const staff = await service.listStaff(1, 20);
    expect(staff.total).toBe(2);
    expect(staff.items.every((s) => s.role !== Role.CUSTOMER)).toBe(true);
  });

  it('assigns an invited staff member to a depot and filters by it', async () => {
    const staff = await service.inviteStaff('+628990007777', Role.KEPALA_DEPOT, 'Rina', 'depot-1');
    expect(staff.assignedDepotId).toBe('depot-1');
    // A staff member at another depot is excluded by the filter.
    await service.inviteStaff('+628990008888', Role.KEPALA_DEPOT, 'Ari', 'depot-2');

    const atDepot1 = await service.listStaff(1, 20, undefined, 'depot-1');
    expect(atDepot1.total).toBe(1);
    expect(atDepot1.items[0].assignedDepotId).toBe('depot-1');
  });

  it('counts only end-customers created within the window', async () => {
    const jan = new Date('2026-01-10T00:00:00Z');
    const feb = new Date('2026-02-10T00:00:00Z');
    customers.seed(makeCustomer({ phone: '+628991110001', role: Role.CUSTOMER, createdAt: jan }));
    customers.seed(makeCustomer({ phone: '+628991110002', role: Role.CUSTOMER, createdAt: feb }));
    // Excluded: a staff account in-range, and a customer outside the window.
    customers.seed(
      makeCustomer({ phone: '+628991110003', role: Role.HEAD_OFFICE, createdAt: feb }),
    );
    customers.seed(
      makeCustomer({
        phone: '+628991110004',
        role: Role.CUSTOMER,
        createdAt: new Date('2025-12-01T00:00:00Z'),
      }),
    );

    const all = await service.countNewCustomers();
    expect(all).toBe(3); // three CUSTOMER rows regardless of date
    const windowed = await service.countNewCustomers(
      new Date('2026-01-01T00:00:00Z'),
      new Date('2026-02-01T00:00:00Z'),
    );
    expect(windowed).toBe(1); // only the January customer
  });

  // Before this existed, the only way to move somebody's depot from the console was to
  // re-invite their phone — which also re-roled them and woke a suspended account up.
  it('moves a staff account to another depot without touching role or status', async () => {
    const staff = await service.inviteStaff('+628993330001', Role.STAFF_DEPOT, 'Andi', 'depot-1');

    const moved = await service.setStaffDepot(staff.id, 'depot-2');

    expect(moved).toMatchObject({
      assignedDepotId: 'depot-2',
      role: Role.STAFF_DEPOT,
      status: CustomerStatus.ACTIVE,
    });
  });

  it('never leaves a depot-locked account with no depot, and refuses a customer', async () => {
    const staff = await service.inviteStaff('+628993330002', Role.KEPALA_DEPOT, 'Rina', 'depot-1');
    await expect(service.setStaffDepot(staff.id, null)).rejects.toBeInstanceOf(
      StaffDepotRequiredError,
    );

    const customer = makeCustomer({ phone: '+628993330003', role: Role.CUSTOMER });
    customers.seed(customer);
    await expect(service.setStaffDepot(customer.id, 'depot-1')).rejects.toBeInstanceOf(
      InvalidStaffRoleError,
    );
  });

  it('does not reactivate a suspended account when moving its depot', async () => {
    const suspended = makeCustomer({
      phone: '+628993330004',
      role: Role.STAFF_DEPOT,
      status: CustomerStatus.SUSPENDED,
      assignedDepotId: 'depot-1',
    });
    customers.seed(suspended);

    const moved = await service.setStaffDepot(suspended.id, 'depot-2');

    expect(moved).toMatchObject({
      assignedDepotId: 'depot-2',
      status: CustomerStatus.SUSPENDED,
    });
  });

  it('lists drivers of one depot only when a depot is given', async () => {
    customers.seed(
      makeCustomer({
        phone: '+628992220001',
        role: Role.STAFF_DEPOT,
        status: CustomerStatus.ACTIVE,
        assignedDepotId: 'depot-1',
        fullName: 'Kurir Satu',
      }),
    );
    customers.seed(
      makeCustomer({
        phone: '+628992220002',
        role: Role.STAFF_DEPOT,
        status: CustomerStatus.ACTIVE,
        assignedDepotId: 'depot-2',
        fullName: 'Kurir Dua',
      }),
    );

    const atDepot1 = await service.listDrivers('depot-1');
    expect(atDepot1.map((d) => d.fullName)).toEqual(['Kurir Satu']);
    expect(await service.listDrivers()).toHaveLength(2);
  });

  // The old single 500-row page silently truncated: driver 501 was undispatchable and
  // nothing anywhere said a roster had been cut short.
  it('walks past the first page instead of cutting the roster off', async () => {
    for (let i = 0; i < 260; i += 1) {
      customers.seed(
        makeCustomer({
          phone: `+62899333${String(i).padStart(4, '0')}`,
          role: Role.STAFF_DEPOT,
          status: CustomerStatus.ACTIVE,
          assignedDepotId: 'depot-1',
        }),
      );
    }

    expect(await service.listDrivers('depot-1')).toHaveLength(260);
  });

  it('lists only active STAFF_DEPOT accounts for dispatch', async () => {
    customers.seed(
      makeCustomer({
        phone: '+628990007777',
        role: Role.STAFF_DEPOT,
        status: CustomerStatus.ACTIVE,
        fullName: 'Andi',
      }),
    );
    // A STAFF_DEPOT who is not yet active must be excluded.
    customers.seed(
      makeCustomer({
        phone: '+628990008888',
        role: Role.STAFF_DEPOT,
        status: CustomerStatus.PENDING_VERIFICATION,
      }),
    );
    // Active non-drivers and customers must be excluded.
    customers.seed(
      makeCustomer({
        phone: '+628990009999',
        role: Role.KEPALA_DEPOT,
        status: CustomerStatus.ACTIVE,
      }),
    );
    customers.seed(
      makeCustomer({ phone: '+628990001010', role: Role.CUSTOMER, status: CustomerStatus.ACTIVE }),
    );

    const drivers = await service.listDrivers();
    expect(drivers).toHaveLength(1);
    expect(drivers[0]).toMatchObject({
      fullName: 'Andi',
      role: Role.STAFF_DEPOT,
      status: CustomerStatus.ACTIVE,
    });
    expect(
      drivers.every((d) => d.role === Role.STAFF_DEPOT && d.status === CustomerStatus.ACTIVE),
    ).toBe(true);
  });

  it('lists active sessions and logs out everywhere', async () => {
    const customer = makeCustomer();
    customers.seed(customer);
    await sessions.issueForCustomer(customer, ctx);
    await sessions.issueForCustomer(customer, ctx);

    expect(await service.listSessions(customer.id)).toHaveLength(2);

    await service.logoutAll(customer.id, ctx);
    expect(await service.listSessions(customer.id)).toHaveLength(0);
    expect(audit.actions()).toContain(AuditAction.LOGOUT_ALL);
  });

  /*
   * K-3: the dispatch roster is read whole, so it needs a ceiling — and PR6's rule is that
   * a ceiling REFUSES rather than truncating. A silently short roster is a courier who
   * exists but cannot be dispatched, which reads on screen as "no shift".
   */
  describe('listDrivers ceiling', () => {
    it('refuses rather than truncating past its limit', async () => {
      const many = {
        listStaff: jest.fn(async (page: number) => ({
          items: Array.from({ length: 100 }, (_v, i) => makeCustomer({ phone: `+628${page}${i}` })),
          total: 100_000,
        })),
      };
      const svc = new AccountService(many as never, sessions, new AuditService(audit));
      await expect(svc.listDrivers()).rejects.toBeInstanceOf(DriverRosterTooLargeError);
    });

    it('stops at the end of a short roster without complaining', async () => {
      const few = {
        listStaff: jest.fn(async () => ({
          items: [makeCustomer({ phone: '+6288111' })],
          total: 1,
        })),
      };
      const svc = new AccountService(few as never, sessions, new AuditService(audit));
      await expect(svc.listDrivers('depot-1')).resolves.toHaveLength(1);
    });

    it('stops on an empty page too', async () => {
      const none = { listStaff: jest.fn(async () => ({ items: [], total: 5 })) };
      const svc = new AccountService(none as never, sessions, new AuditService(audit));
      await expect(svc.listDrivers()).resolves.toEqual([]);
    });
  });

  describe('setStaffDepot', () => {
    it('refuses an unknown account and an end customer', async () => {
      await expect(service.setStaffDepot('missing', 'depot-1')).rejects.toBeInstanceOf(
        CustomerNotFoundError,
      );
      const customer = makeCustomer({ phone: '+628990006001' });
      customers.seed(customer);
      await expect(service.setStaffDepot(customer.id, 'depot-1')).rejects.toBeInstanceOf(
        InvalidStaffRoleError,
      );
    });

    // The reason this route exists: it must move the depot WITHOUT reopening a closed login.
    it('moves the depot and leaves the status alone', async () => {
      const staff = await service.inviteStaff('+628990006002', Role.STAFF_DEPOT, 'Joko', 'depot-1');
      await service.setStaffActiveInternal(staff.id, false);

      const moved = await service.setStaffDepot(staff.id, 'depot-2');
      expect(moved).toMatchObject({
        assignedDepotId: 'depot-2',
        status: CustomerStatus.SUSPENDED,
      });
    });

    it('refuses to leave a depot-locked role with no depot', async () => {
      const staff = await service.inviteStaff('+628990006003', Role.STAFF_DEPOT, 'Joko', 'depot-1');
      await expect(service.setStaffDepot(staff.id, null)).rejects.toBeInstanceOf(
        StaffDepotRequiredError,
      );
    });

    // The bug this closes: the login moved and the employee record stayed behind, so the
    // same person was rostered, geofenced and paid at the depot they had just left.
    it('carries the move through to the employee record', async () => {
      const staff = await service.inviteStaff('+628990006004', Role.STAFF_DEPOT, 'Joko', 'depot-1');
      hr.depotCalls.length = 0;

      await service.setStaffDepot(staff.id, 'depot-2');

      expect(hr.depotCalls).toEqual([{ authSubjectId: staff.id, depotId: 'depot-2' }]);
    });

    // A role above any single depot legitimately has none, and null must survive the hop
    // rather than being coerced into "no push".
    it('pushes a null depot for a role that is not depot-locked', async () => {
      const staff = await service.inviteStaff('+628990006005', Role.MANAGER, 'Rina', 'depot-1', undefined, Role.SUPER_ADMIN);
      hr.depotCalls.length = 0;

      await service.setStaffDepot(staff.id, null);

      expect(hr.depotCalls).toEqual([{ authSubjectId: staff.id, depotId: null }]);
    });

    it('does not push for a franchise owner, who has no employee record', async () => {
      const staff = await service.inviteStaff(
        '+628990006006',
        Role.FRANCHISE_OWNER,
        'Bu Sri',
        null,
        undefined,
        Role.SUPER_ADMIN,
      );
      hr.depotCalls.length = 0;

      await service.setStaffDepot(staff.id, 'depot-2');

      expect(hr.depotCalls).toEqual([]);
    });

    // Fails HARD: hr-service refuses a move that would strand the employee in another
    // depot's department, and that refusal must reach the console rather than leaving the
    // login moved and the employee behind — which is the very split being closed.
    it('surfaces a refused push instead of swallowing it', async () => {
      const staff = await service.inviteStaff('+628990006007', Role.STAFF_DEPOT, 'Joko', 'depot-1');
      hr.depotRejects = new Error('Departemen GD-SBY milik depot lain');

      await expect(service.setStaffDepot(staff.id, 'depot-2')).rejects.toThrow(
        'Departemen GD-SBY milik depot lain',
      );
    });

    it('works without an hr-service wired at all', async () => {
      const svc = new AccountService(customers, sessions, new AuditService(audit));
      const staff = await svc.inviteStaff('+628990006008', Role.STAFF_DEPOT, 'Joko', 'depot-1');

      await expect(svc.setStaffDepot(staff.id, 'depot-2')).resolves.toMatchObject({
        assignedDepotId: 'depot-2',
      });
    });
  });

  // Owner decision 24 Dec 2026: the role of a login that is not an employee, changed without the
  // employee record (and salary) a re-invite would open.
  describe('changeStaffRole', () => {
    let boss: Customer;
    let target: Customer;
    beforeEach(() => {
      boss = makeCustomer({ phone: '+628990008001', role: Role.SUPER_ADMIN });
      target = makeCustomer({ phone: '+628990008002', role: Role.SUPER_ADMIN });
      customers.seed(boss);
      customers.seed(target);
    });

    it('changes the role, ends their sessions, and opens no employee record', async () => {
      const revokeAll = jest.spyOn(sessions, 'revokeAll');
      const changed = await service.changeStaffRole(target.id, Role.HEAD_OFFICE, boss.id);
      expect(changed).toMatchObject({ id: target.id, role: Role.HEAD_OFFICE });
      expect((await customers.findById(target.id))?.role).toBe(Role.HEAD_OFFICE);
      expect(revokeAll).toHaveBeenCalledWith(target.id);
      expect(hr.calls).toEqual([]);
    });

    it('clears the depot of a login that moves to an office role', async () => {
      const staff = await service.inviteStaff('+628990008007', Role.STAFF_DEPOT, 'Joko', 'depot-1');
      const changed = await service.changeStaffRole(staff.id, Role.HEAD_OFFICE, boss.id);
      expect(changed).toMatchObject({ role: Role.HEAD_OFFICE, assignedDepotId: null });
      // Back to a depot role there is no depot left to stand on.
      await expect(service.changeStaffRole(staff.id, Role.STAFF_DEPOT, boss.id)).rejects.toBeInstanceOf(
        StaffDepotRequiredError,
      );
    });

    it('refuses an employee: HR changes their jabatan', async () => {
      hr.employees.add(target.id);
      await expect(service.changeStaffRole(target.id, Role.HEAD_OFFICE, boss.id)).rejects.toThrow('data karyawan');
      expect((await customers.findById(target.id))?.role).toBe(Role.SUPER_ADMIN);
    });

    it('changes nothing when hr-service cannot answer or is not wired', async () => {
      hr.hasEmployee = async () => {
        throw new ServiceUnavailableException('hr down');
      };
      await expect(service.changeStaffRole(target.id, Role.HEAD_OFFICE, boss.id)).rejects.toThrow('hr down');
      const bare = new AccountService(customers, sessions, new AuditService(audit));
      await expect(bare.changeStaffRole(target.id, Role.HEAD_OFFICE, boss.id)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect((await customers.findById(target.id))?.role).toBe(Role.SUPER_ADMIN);
    });

    it("refuses one's own role, and an actor who is no longer an active super admin", async () => {
      await expect(service.changeStaffRole(boss.id, Role.HEAD_OFFICE, boss.id)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      // `target` was demoted a minute ago; the token they still hold says SUPER_ADMIN.
      await service.changeStaffRole(target.id, Role.HEAD_OFFICE, boss.id);
      await expect(service.changeStaffRole(boss.id, Role.HEAD_OFFICE, target.id)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      const off = makeCustomer({ phone: '+628990008003', role: Role.SUPER_ADMIN });
      customers.seed(off);
      await service.setStaffActiveInternal(off.id, false);
      await expect(service.changeStaffRole(boss.id, Role.HEAD_OFFICE, off.id)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(service.changeStaffRole(boss.id, Role.HEAD_OFFICE, 'gone')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect((await customers.findById(boss.id))?.role).toBe(Role.SUPER_ADMIN);
    });

    it('refuses customers, franchise owners, unknown and deleted accounts', async () => {
      const customer = makeCustomer({ phone: '+628990008004' });
      const owner = makeCustomer({ phone: '+628990008005', role: Role.FRANCHISE_OWNER });
      const deleted = makeCustomer({ phone: '+628990008006', role: Role.HEAD_OFFICE, status: CustomerStatus.DELETED });
      for (const c of [customer, owner, deleted]) customers.seed(c);

      await expect(service.changeStaffRole(customer.id, Role.HEAD_OFFICE, boss.id)).rejects.toBeInstanceOf(
        InvalidStaffRoleError,
      );
      await expect(service.changeStaffRole(target.id, Role.CUSTOMER, boss.id)).rejects.toBeInstanceOf(
        InvalidStaffRoleError,
      );
      await expect(service.changeStaffRole(owner.id, Role.HEAD_OFFICE, boss.id)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(service.changeStaffRole(target.id, Role.FRANCHISE_OWNER, boss.id)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      for (const id of [deleted.id, 'missing']) {
        await expect(service.changeStaffRole(id, Role.HEAD_OFFICE, boss.id)).rejects.toBeInstanceOf(
          CustomerNotFoundError,
        );
      }
    });
  });

  // The remaining branches of the invite/import path: every optional field left out.
  describe('optional fields on the invite and import paths', () => {
    it('invites with no name at all', async () => {
      const staff = await service.inviteStaff('+628990007001', Role.HEAD_OFFICE, undefined, undefined, undefined, Role.SUPER_ADMIN);
      expect(staff.fullName).toBeNull();
    });

    // provisionPayload falls back account name -> input name -> phone. With no name
    // anywhere, hr-service is told the phone, because an employee needs some label.
    it('falls all the way back to the phone for the employee record', async () => {
      await service.inviteStaffWithEmployee({
        ...EMPLOYMENT,
        phone: '+628990007002',
        role: Role.SUPERVISOR,
      });
      expect(hr.calls[0]?.fullName).toBe('+628990007002');
    });

    it('reports a refused row even when hr-service gives no reason', async () => {
      hr.provisionEmployees = async (inputs) =>
        inputs.map((_i, index) => ({ index, ok: false, message: null }));
      const summary = await service.importStaff([
        { ...EMPLOYMENT, phone: '+628990007003', role: Role.SUPERVISOR, fullName: 'Kantor' },
      ]);
      expect(summary.results[0]?.message).toContain('menolak');
    });

    // A row that already failed its ACCOUNT half must not be counted twice when the batch
    // verdicts come back — `failed` is a terminal state.
    it('does not double-count a row that had already failed', async () => {
      hr.provisionEmployees = async (inputs) =>
        inputs.map((_i, index) => ({ index, ok: false, message: 'ditolak' }));
      const summary = await service.importStaff([
        // Depot-locked with no depot: this row fails before hr-service is ever asked.
        { ...EMPLOYMENT, phone: '+628990007004', role: Role.KEPALA_DEPOT, fullName: 'X' },
        { ...EMPLOYMENT, phone: '+628990007005', role: Role.SUPERVISOR, fullName: 'Y' },
      ]);
      expect(summary.failed).toBe(2);
      expect(summary.created).toBe(0);
    });

    it('pre-registers a customer with a blank name as having none', async () => {
      const out = await service.preRegisterCustomer('+628990007006', '   ');
      expect(out.status).toBe('created');
      expect((await service.getProfile(out.customerId)).fullName).toBeNull();
    });

    // Both remaining preRegisterCustomer branches: an existing PENDING row, and an ACTIVE one.
    it('reports an existing account rather than overwriting it', async () => {
      const pending = await service.preRegisterCustomer('+628990007007', 'Budi');
      expect((await service.preRegisterCustomer('+628990007007', 'Lain')).status).toBe('pending');
      const staff = await service.inviteStaff('+628990007008', Role.HEAD_OFFICE, 'Kantor', undefined, undefined, Role.SUPER_ADMIN);
      expect((await service.preRegisterCustomer(staff.phone)).status).toBe('active');
      expect(pending.customerId).toBeDefined();
    });
  });

  /*
   * F8. Operational alerts — stock low, stock untracked, meter variance, and a HIGH-severity
   * courier incident — are addressed to a phone number, so they carry no customer id, so crm
   * skipped push entirely and none of them had a channel that could wake anybody.
   *
   * crm asks here rather than keeping a depot-to-staff map of its own, which would drift the
   * first time somebody changed depots. Ids only: crm needs somewhere to send a push, not a
   * staff directory.
   */
  describe('staffIdsByRoles (flow 6b)', () => {
    it('returns the ACTIVE accounts holding those roles, network-wide, and nobody else', async () => {
      customers.seed(makeCustomer({ phone: '+628994450001', role: Role.FINANCE, status: CustomerStatus.ACTIVE }));
      customers.seed(makeCustomer({ phone: '+628994450002', role: Role.SUPER_ADMIN, status: CustomerStatus.ACTIVE }));
      customers.seed(makeCustomer({ phone: '+628994450003', role: Role.FINANCE, status: CustomerStatus.SUSPENDED }));
      customers.seed(makeCustomer({ phone: '+628994450004', role: Role.STAFF_DEPOT, status: CustomerStatus.ACTIVE }));
      customers.seed(makeCustomer({ phone: '+628994450005', role: Role.CUSTOMER, status: CustomerStatus.ACTIVE }));

      expect(await service.staffIdsByRoles(['FINANCE', 'SUPER_ADMIN', 'FINANCE'])).toHaveLength(2);
      // CUSTOMER and a key that is no role at all are skipped, never widened.
      expect(await service.staffIdsByRoles(['CUSTOMER', 'NOT_A_ROLE'])).toEqual([]);
      // A custom role is stored as its key, and its holders are found like any other.
      customers.seed(makeCustomer({ phone: '+628994450006', role: 'C_lead' as never, status: CustomerStatus.ACTIVE }));
      expect(await service.staffIdsByRoles(['C_lead'])).toHaveLength(1);
    });

    it('refuses rather than returning a short list that looks complete', async () => {
      const many = {
        listStaff: jest.fn(async (page: number) => ({
          items: Array.from({ length: 100 }, (_v, i) =>
            makeCustomer({ phone: `+6287${page}${i}`, status: CustomerStatus.ACTIVE }),
          ),
          total: 100_000,
        })),
      };
      const svc = new AccountService(many as never, sessions, new AuditService(audit));
      await expect(svc.staffIdsByRoles(['FINANCE'])).rejects.toBeInstanceOf(DriverRosterTooLargeError);
    });
  });

  describe('staffIdsForDepot (F8)', () => {
    it('returns the ACTIVE staff at that depot, whatever their role', async () => {
      customers.seed(
        makeCustomer({
          phone: '+628994440001',
          role: Role.STAFF_DEPOT,
          status: CustomerStatus.ACTIVE,
          assignedDepotId: 'depot-1',
        }),
      );
      customers.seed(
        makeCustomer({
          phone: '+628994440002',
          role: Role.KEPALA_DEPOT,
          status: CustomerStatus.ACTIVE,
          assignedDepotId: 'depot-1',
        }),
      );
      // A suspended account must not be woken, and another depot's staff must not be either.
      customers.seed(
        makeCustomer({
          phone: '+628994440003',
          role: Role.STAFF_DEPOT,
          status: CustomerStatus.SUSPENDED,
          assignedDepotId: 'depot-1',
        }),
      );
      customers.seed(
        makeCustomer({
          phone: '+628994440004',
          role: Role.STAFF_DEPOT,
          status: CustomerStatus.ACTIVE,
          assignedDepotId: 'depot-2',
        }),
      );

      expect(await service.staffIdsForDepot('depot-1')).toHaveLength(2);
      expect(await service.staffIdsForDepot('depot-2')).toHaveLength(1);
    });

    it('answers an empty list for a depot with nobody on it', async () => {
      expect(await service.staffIdsForDepot('depot-empty')).toEqual([]);
    });

    it('refuses rather than returning a short roster that looks complete', async () => {
      // Same ceiling and same rule as `listDrivers`: a silently short list is a staff
      // member who exists and never gets woken, which reads as "nobody was on duty".
      const many = {
        listStaff: jest.fn(async (page: number) => ({
          items: Array.from({ length: 100 }, (_v, i) =>
            makeCustomer({ phone: `+6288${page}${i}`, status: CustomerStatus.ACTIVE }),
          ),
          total: 100_000,
        })),
      };
      const svc = new AccountService(many as never, sessions, new AuditService(audit));
      await expect(svc.staffIdsForDepot('depot-big')).rejects.toBeInstanceOf(
        DriverRosterTooLargeError,
      );
    });

    it('walks past the first page instead of cutting the roster off', async () => {
      for (let i = 0; i < 150; i += 1) {
        customers.seed(
          makeCustomer({
            phone: `+62899555${String(i).padStart(4, '0')}`,
            role: Role.STAFF_DEPOT,
            status: CustomerStatus.ACTIVE,
            assignedDepotId: 'depot-1',
          }),
        );
      }
      expect(await service.staffIdsForDepot('depot-1')).toHaveLength(150);
    });
  });
});
