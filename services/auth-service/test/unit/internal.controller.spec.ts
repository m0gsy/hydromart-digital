import { randomUUID } from 'node:crypto';

import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';

import { Role } from '../../src/domain/customer/role.enum';
import { InternalConsentController } from '../../src/modules/auth/internal-consent.controller';
import { InternalAccountController } from '../../src/modules/auth/internal.controller';
import {
  LookupCustomerIdsDto,
  ProvisionManagedStaffDto,
  ProvisionStaffDto,
} from '../../src/modules/auth/dto/internal.dto';

describe('InternalAccountController', () => {
  const account = {
    inviteStaff: jest.fn(),
    preRegisterCustomer: jest.fn(),
    lookupByIds: jest.fn(),
    updateStaffProfileInternal: jest.fn(),
    setStaffActiveInternal: jest.fn(),
    setCustomerActiveInternal: jest.fn(),
  };
  const audit = { purgeOlderThan: jest.fn(async () => ({ deleted: 4 })) };
  const tokens = { purgeExpired: jest.fn(async () => ({ otpTokens: 2, refreshTokens: 1 })) };
  const controller = new InternalAccountController(account as never, audit as never, tokens as never);

  beforeEach(() => jest.clearAllMocks());

  it('AUT-08: tokens/purge hands the cutoff to the token purge', async () => {
    await expect(
      controller.purgeExpiredTokens({ cutoff: '2026-10-01T00:00:00.000Z' }),
    ).resolves.toEqual({ otpTokens: 2, refreshTokens: 1 });
    expect(tokens.purgeExpired).toHaveBeenCalledWith(new Date('2026-10-01T00:00:00.000Z'));
  });

  // AUT-08 (owner asked for it to be scheduled). sweep.sh sends no body, so the scheduler's door
  // computes the cutoff itself: tokens that expired more than 30 days ago.
  it('AUT-08: tokens/sweep-expired purges what expired over 30 days ago, and says ok', async () => {
    const before = Date.now();
    const out = await controller.sweepExpiredTokens();
    expect(out).toEqual({ otpTokens: 2, refreshTokens: 1, ok: true });
    const cutoff = (tokens.purgeExpired.mock.calls.at(-1) as unknown as [Date])[0];
    expect(before - cutoff.getTime()).toBeGreaterThanOrEqual(30 * 24 * 60 * 60 * 1000 - 1000);
    expect(before - cutoff.getTime()).toBeLessThan(31 * 24 * 60 * 60 * 1000);
  });

  /*
   * The route hr-service calls to disable a login when somebody leaves. It had no test at
   * all, which for a door that switches off access is the wrong thing to be missing.
   */
  it('setStaffActive forwards the id and flag, and returns the public customer', async () => {
    const staff = {
      id: 'c1',
      phone: '+628123456789',
      fullName: 'Budi',
      role: Role.MANAGER,
      status: 'ACTIVE',
    };
    account.setStaffActiveInternal.mockResolvedValue(staff as never);
    const res = await controller.setStaffActive({ customerId: 'c1', active: false } as never);
    expect(account.setStaffActiveInternal).toHaveBeenCalledWith('c1', false);
    expect(res).toMatchObject({ id: 'c1', role: Role.MANAGER });
  });

  /*
   * CA-2-05: the route that makes "Blokir" in the fraud queue mean something. Separate
   * from `staff/status` on purpose — that one refuses a CUSTOMER, this one refuses staff.
   */
  it('setCustomerActive forwards the id and flag for an end customer', async () => {
    const customer = {
      id: 'cust-1',
      phone: '+628123450000',
      fullName: 'Siti',
      role: Role.CUSTOMER,
      status: 'SUSPENDED',
    };
    account.setCustomerActiveInternal.mockResolvedValue(customer as never);

    const res = await controller.setCustomerActive({
      customerId: 'cust-1',
      active: false,
    } as never);

    expect(account.setCustomerActiveInternal).toHaveBeenCalledWith('cust-1', false);
    expect(res).toMatchObject({ id: 'cust-1', role: Role.CUSTOMER });
  });

  it('forwards the retention cutoff as a Date and returns the count', async () => {
    const out = await controller.purgeAuditLogs({ cutoff: '2026-01-01T00:00:00.000Z' } as never);
    expect(audit.purgeOlderThan).toHaveBeenCalledWith(new Date('2026-01-01T00:00:00.000Z'));
    expect(out).toEqual({ deleted: 4 });
  });

  it('provisions a staff account and returns the public shape', async () => {
    account.inviteStaff.mockResolvedValue({
      id: 'cust-1',
      phone: '+628123456789',
      fullName: 'Budi',
      email: null,
      role: Role.KEPALA_DEPOT,
      status: 'ACTIVE',
      avatarUrl: null,
      assignedDepotId: 'depot-1',
      createdAt: new Date(),
    });

    const result = await controller.provisionStaff({
      phone: '+628123456789',
      role: Role.KEPALA_DEPOT as never,
      fullName: 'Budi',
      depotId: 'depot-1',
    });

    expect(account.inviteStaff).toHaveBeenCalledWith(
      '+628123456789',
      Role.KEPALA_DEPOT,
      'Budi',
      'depot-1',
    );
    expect(result).toMatchObject({ id: 'cust-1', role: Role.KEPALA_DEPOT });
  });

  it('provisions an HR-managed account through the same invite path', async () => {
    account.inviteStaff.mockResolvedValue({
      id: 'cust-9',
      phone: '+628123450000',
      fullName: 'Rina',
      email: null,
      role: Role.SUPERVISOR,
      status: 'ACTIVE',
      avatarUrl: null,
      assignedDepotId: null,
      createdAt: new Date(),
    });

    const result = await controller.provisionManagedStaff({
      phone: '+628123450000',
      role: Role.SUPERVISOR as never,
      fullName: 'Rina',
      grantedBy: Role.HR,
    });

    // SEC-AUDIT CORE-1: the human behind the HR form is named, so the grant rule can tell HR
    // (who may promote to MANAGER) from head office (who holds `hrAdmin` but may not).
    expect(account.inviteStaff).toHaveBeenCalledWith(
      '+628123450000',
      Role.SUPERVISOR,
      'Rina',
      undefined,
      undefined,
      Role.HR,
    );
    expect(result).toMatchObject({ id: 'cust-9', role: Role.SUPERVISOR });
  });

  it('passes a pre-register through untouched', async () => {
    account.preRegisterCustomer.mockResolvedValue({ customerId: 'cust-2', status: 'created' });

    await expect(
      controller.preRegisterCustomer({ phone: '081200001111', fullName: 'Siti' }),
    ).resolves.toEqual({ customerId: 'cust-2', status: 'created' });
    expect(account.preRegisterCustomer).toHaveBeenCalledWith('081200001111', 'Siti');
  });

  it('forwards a name/phone correction from hr-service', async () => {
    account.updateStaffProfileInternal.mockResolvedValue({
      id: 'cust-3',
      phone: '+628129999999',
      fullName: 'Budi Santoso',
      email: null,
      role: Role.STAFF_DEPOT,
      status: 'ACTIVE',
      avatarUrl: null,
      assignedDepotId: 'depot-1',
      createdAt: new Date(),
    });

    const out = await controller.updateStaffProfile({
      customerId: 'cust-3',
      fullName: 'Budi Santoso',
      phone: '08129999999',
    } as never);

    expect(account.updateStaffProfileInternal).toHaveBeenCalledWith('cust-3', {
      fullName: 'Budi Santoso',
      phone: '08129999999',
    });
    expect(out).toMatchObject({ fullName: 'Budi Santoso', phone: '+628129999999' });

    // HR's confirmation to close a never-used customer account on that number rides along.
    await controller.updateStaffProfile({
      customerId: 'cust-3',
      phone: '08129999999',
      closeUnusedCustomer: true,
      actorId: 'hr-1',
      grantedBy: Role.HR,
    } as never);
    expect(account.updateStaffProfileInternal).toHaveBeenLastCalledWith('cust-3', {
      fullName: undefined,
      phone: '08129999999',
      closeUnusedCustomer: true,
      // F-002: who asks, so the service can refuse a number HR may not move.
      actorId: 'hr-1',
      grantedBy: Role.HR,
    });
  });

  it('resolves a batch of ids to public profiles', async () => {
    account.lookupByIds.mockResolvedValue([
      {
        id: 'c1',
        phone: '+62811',
        fullName: 'Budi',
        email: null,
        role: Role.CUSTOMER,
        status: 'ACTIVE',
        avatarUrl: null,
      },
    ]);

    const out = await controller.lookupByIds({ ids: ['c1', 'c2'] } as never);

    expect(account.lookupByIds).toHaveBeenCalledWith(['c1', 'c2']);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: 'c1', fullName: 'Budi', phone: '+62811' });
  });
});

// The route exists so a depot directory can resolve names; the cap is what keeps one
// caller from asking for every account in the system in a single POST.
describe('LookupCustomerIdsDto', () => {
  const errorsFor = async (ids: unknown): Promise<string[]> =>
    (await validate(plainToInstance(LookupCustomerIdsDto, { ids }))).map((e) => e.property);

  it('accepts a list of uuids', async () => {
    expect(await errorsFor([randomUUID(), randomUUID()])).toEqual([]);
  });

  it('rejects a non-array, a non-uuid member, and more than 200 ids', async () => {
    expect(await errorsFor('c1')).toContain('ids');
    expect(await errorsFor(['not-a-uuid'])).toContain('ids');
    expect(await errorsFor(Array.from({ length: 201 }, () => randomUUID()))).toContain('ids');
  });
});

describe('ProvisionStaffDto role allowlist', () => {
  async function errorsFor(role: string): Promise<string[]> {
    const dto = plainToInstance(ProvisionStaffDto, { phone: '+628123456789', role });
    return (await validate(dto)).map((e) => e.property);
  }

  it.each(['STAFF_DEPOT', 'KEPALA_DEPOT'])('accepts %s', async (role) => {
    expect(await errorsFor(role)).not.toContain('role');
  });

  // The whole point of routing hr-service through this DTO: a CSV row must never be
  // a path to an office/superuser account — and since the depot chain grew supervision
  // levels, it must not mint those either. Everything above depot level is created by
  // hand in the staff console.
  it.each([
    'ASSISTANT_SUPERVISOR',
    'SUPERVISOR',
    'MANAGER',
    'DIREKTUR',
    'FINANCE',
    'HR',
    'MARKETING',
    'HEAD_OFFICE',
    'SUPER_ADMIN',
    'CUSTOMER',
    'FRANCHISE_OWNER',
    '',
  ])('rejects %s', async (role) => {
    expect(await errorsFor(role)).toContain('role');
  });
});

// The pair is the point: the same office/superuser roles stay unreachable from BOTH, but
// the supervision chain is reachable from the form and not from a file.
describe('ProvisionManagedStaffDto role allowlist', () => {
  async function errorsFor(role: string): Promise<string[]> {
    const dto = plainToInstance(ProvisionManagedStaffDto, { phone: '+628123456789', role });
    return (await validate(dto)).map((e) => e.property);
  }

  it.each(['STAFF_DEPOT', 'KEPALA_DEPOT', 'ASSISTANT_SUPERVISOR', 'SUPERVISOR', 'MANAGER'])(
    'accepts %s',
    async (role) => {
      expect(await errorsFor(role)).not.toContain('role');
    },
  );

  it.each([
    'DIREKTUR',
    'FINANCE',
    'HR',
    'MARKETING',
    'HEAD_OFFICE',
    'SUPER_ADMIN',
    'CUSTOMER',
    'FRANCHISE_OWNER',
    '',
  ])('rejects %s', async (role) => {
    expect(await errorsFor(role)).toContain('role');
  });

  // Widening the import DTO would have been the smaller diff and the wrong one.
  it('leaves the spreadsheet path narrower than the form path', async () => {
    const viaImport = plainToInstance(ProvisionStaffDto, {
      phone: '+628123456789',
      role: 'SUPERVISOR',
    });
    expect((await validate(viaImport)).map((e) => e.property)).toContain('role');
  });
});

/*
 * F8. crm asks auth-service which accounts an operational alert about a depot should reach.
 * Ids only, behind the internal key: crm needs somewhere to send a push, not a roster.
 */
// Flow 6b: the network-wide holders of a decision, who are on no depot roster.
describe('InternalAccountController — staff ids by role (flow 6b)', () => {
  it('answers with the ids the account service resolves', async () => {
    const account = { staffIdsByRoles: jest.fn().mockResolvedValue(['f-1']) };
    const controller = new InternalAccountController(account as never, {} as never, {} as never);
    expect(await controller.staffIdsByRoles({ roles: ['FINANCE'] })).toEqual({ ids: ['f-1'] });
    expect(account.staffIdsByRoles).toHaveBeenCalledWith(['FINANCE']);
  });
});

describe('InternalAccountController — depot staff ids (F8)', () => {
  it('answers with the ids the account service resolves', async () => {
    const account = { staffIdsForDepot: jest.fn().mockResolvedValue(['s-1', 's-2']) };
    const controller = new InternalAccountController(account as never, {} as never, {} as never);
    expect(await controller.staffIdsForDepot('dep-1')).toEqual({ ids: ['s-1', 's-2'] });
    expect(account.staffIdsForDepot).toHaveBeenCalledWith('dep-1');
  });

  it('answers with an empty list rather than null for a depot with nobody on it', async () => {
    const account = { staffIdsForDepot: jest.fn().mockResolvedValue([]) };
    const controller = new InternalAccountController(account as never, {} as never, {} as never);
    expect(await controller.staffIdsForDepot('dep-1')).toEqual({ ids: [] });
  });
});

// F-010: the gateway holds a key for this service, because it writes to the audit trail. These routes make
// accounts, change roles and read phone numbers, so each one names its callers and none of them is the gateway.
describe('who may call the internal account routes', () => {
  const routes = [InternalAccountController, InternalConsentController].flatMap((c) =>
    Object.getOwnPropertyNames(c.prototype)
      .map((name) => (c.prototype as unknown as Record<string, object>)[name]!)
      .filter((handler) => Reflect.hasMetadata('method', handler))
      .map((handler) => [Reflect.getMetadata('path', handler) as string, Reflect.getMetadata('internalCallers', handler)]),
  ) as [string, string[] | undefined][];

  it.each(routes)('%s names its callers, and not the gateway', (_path, callers) => {
    expect(callers).toBeDefined();
    expect(callers).not.toContain('gateway');
  });

  it('only hr changes what a member of staff may do', () => {
    const of = Object.fromEntries(routes);
    expect(routes).toHaveLength(16);
    for (const path of ['staff', 'staff/managed', 'staff/role', 'staff/status', 'staff/profile']) expect(of[path]).toEqual(['hr']);
  });
});
