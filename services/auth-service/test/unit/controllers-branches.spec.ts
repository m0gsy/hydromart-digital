import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Request } from 'express';

import { AccessController } from '../../src/modules/auth/access.controller';
import {
  AccountController,
  COUNTER_LOOKUP_LIMIT_PER_MINUTE,
} from '../../src/modules/auth/account.controller';
import { AccountService } from '../../src/application/services/account.service';
import { AuditController } from '../../src/modules/auth/audit.controller';
import { AvatarController } from '../../src/modules/auth/avatar.controller';
import { InternalAccountController } from '../../src/modules/auth/internal.controller';
import { InternalConsentController } from '../../src/modules/auth/internal-consent.controller';
import { CustomerNotFoundError } from '../../src/domain/errors/auth.errors';
import { Role } from '../../src/domain/customer/role.enum';
import { CustomerStatus } from '../../src/domain/customer/customer-status.enum';
import { PublicCustomer } from '../../src/application/results';

/** K1.4: the controller takes a PhoneChangeService; these specs exercise other routes. */
function phoneChangeStub() {
  return { request: jest.fn(), confirm: jest.fn() } as never;
}

const publicCustomer = (overrides: Partial<PublicCustomer> = {}): PublicCustomer => ({
  id: 'cust-1',
  phone: '+6281234567890',
  email: null,
  fullName: 'Budi',
  role: Role.CUSTOMER,
  status: CustomerStatus.ACTIVE,
  avatarUrl: null,
  assignedDepotId: null,
  vehicleType: null,
  plateNumber: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  ...overrides,
});

const req = { headers: {}, ip: '127.0.0.1', socket: {} } as unknown as Request;

describe('AccountController delegation', () => {
  const account = {
    getProfile: jest.fn(),
    // S3: the depot-scoping rule moved to AccountService (two controllers need it). Bound

    // to this mock so these cases still exercise the real rule with a mocked profile read.

    resolveScopedDepot: (u: never, d?: string) =>
      AccountService.prototype.resolveScopedDepot.call(account, u, d),
    updateProfile: jest.fn(),
    lookupByPhone: jest.fn(),
    counterLookup: jest.fn(),
    listDrivers: jest.fn(),
    countNewCustomers: jest.fn(),
    inviteStaff: jest.fn(),
    inviteStaffWithEmployee: jest.fn(),
    listSessions: jest.fn(),
    revokeSession: jest.fn(),
    logoutAll: jest.fn(),
  };
  const tokens = { logout: jest.fn() };
  const controller = new AccountController(
    account as never,
    tokens as never,
    { deleteStaffAccount: jest.fn() } as never,
    phoneChangeStub(),
  );
  const user = { sub: 'cust-1', role: Role.CUSTOMER, phone: '+6281234567890' };

  beforeEach(() => jest.clearAllMocks());

  it('returns the current account profile', async () => {
    account.getProfile.mockResolvedValue(publicCustomer());
    const dto = await controller.me(user);
    expect(dto.id).toBe('cust-1');
    expect(account.getProfile).toHaveBeenCalledWith('cust-1');
  });

  it('updates the profile via the service', async () => {
    account.updateProfile.mockResolvedValue(publicCustomer({ fullName: 'Budi S' }));
    const dto = await controller.updateProfile(user, { fullName: 'Budi S', email: 'x@y.com' });
    expect(dto.fullName).toBe('Budi S');
    expect(account.updateProfile).toHaveBeenCalledWith('cust-1', {
      fullName: 'Budi S',
      email: 'x@y.com',
    });
  });

  it('looks up a customer by phone', async () => {
    account.lookupByPhone.mockResolvedValue(publicCustomer());
    await controller.lookupByPhone({ phone: '081234567890' });
    expect(account.lookupByPhone).toHaveBeenCalledWith('081234567890');
  });

  it('hands the cashier lookup straight to the service, and returns only what it answers', async () => {
    account.counterLookup.mockResolvedValue({ registered: true, firstName: 'Budi' });
    await expect(controller.counterLookup({ phone: '081234567890' })).resolves.toEqual({
      registered: true,
      firstName: 'Budi',
    });
    expect(account.counterLookup).toHaveBeenCalledWith('081234567890');
  });

  it('slows the cashier number lookup down, so it cannot be used to walk through numbers', () => {
    const limit = Reflect.getMetadata(
      'THROTTLER:LIMITdefault',
      AccountController.prototype.counterLookup,
    );
    const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', AccountController.prototype.counterLookup);
    expect(limit).toBe(COUNTER_LOOKUP_LIMIT_PER_MINUTE);
    expect(ttl).toBe(60_000);
    // Tighter than the service default of 100 a minute, or the override does nothing.
    expect(COUNTER_LOOKUP_LIMIT_PER_MINUTE).toBeLessThan(100);
  });

  it('lists drivers for dispatch', async () => {
    account.listDrivers.mockResolvedValue([publicCustomer({ role: Role.STAFF_DEPOT })]);
    const drivers = await controller.listDrivers({}, user);
    expect(drivers).toHaveLength(1);
  });

  it('counts customers with a valid ISO window', async () => {
    account.countNewCustomers.mockResolvedValue(3);
    const result = await controller.countCustomers('2026-01-01', '2026-02-01');
    expect(result).toEqual({ count: 3, from: '2026-01-01', to: '2026-02-01' });
    const [fromArg, toArg] = account.countNewCustomers.mock.calls[0];
    expect(fromArg).toBeInstanceOf(Date);
    expect(toArg).toBeInstanceOf(Date);
  });

  it('ignores an invalid date and defaults an absent window', async () => {
    account.countNewCustomers.mockResolvedValue(0);
    const result = await controller.countCustomers('not-a-date', undefined);
    expect(result).toEqual({ count: 0, from: 'not-a-date', to: null });
    expect(account.countNewCustomers).toHaveBeenCalledWith(undefined, undefined);
  });

  it('counts customers with only an upper bound', async () => {
    account.countNewCustomers.mockResolvedValue(1);
    const result = await controller.countCustomers(undefined, '2026-02-01');
    expect(result).toEqual({ count: 1, from: null, to: '2026-02-01' });
    expect(account.countNewCustomers.mock.calls[0][0]).toBeUndefined();
  });

  // The console route goes through the variant that also opens the employee record; the
  // plain inviteStaff stays for hr-service's internal calls, which must not push back.
  it('invites a staff member through the account+employee path', async () => {
    account.inviteStaffWithEmployee.mockResolvedValue(publicCustomer({ role: Role.STAFF_DEPOT }));
    const dto = {
      phone: '+628990001111',
      role: Role.STAFF_DEPOT,
      fullName: 'Joko',
      depotId: 'depot-1',
      vehicleType: 'MOTOR',
      plateNumber: 'B 1 A',
      position: 'Kurir',
      joinDate: '2026-08-04',
      employmentStatus: 'PROBATION',
      salaryType: 'MONTHLY',
      monthlyRate: 4_500_000,
    };

    await controller.inviteStaff(dto, { sub: 'hq-1', role: 'HEAD_OFFICE' } as never);

    expect(account.inviteStaffWithEmployee).toHaveBeenCalledWith(dto, 'HEAD_OFFICE');
    expect(account.inviteStaff).not.toHaveBeenCalled();
  });

  it('lists active device sessions', async () => {
    account.listSessions.mockResolvedValue([
      { id: 's1', createdAt: new Date(), expiresAt: new Date(), ipAddress: null, userAgent: null },
    ]);
    const sessions = await controller.sessions(user);
    expect(sessions).toHaveLength(1);
    expect(account.listSessions).toHaveBeenCalledWith('cust-1');
  });

  it('revokes an owned session', async () => {
    account.revokeSession.mockResolvedValue(true);
    const result = await controller.revokeSession('s1', user);
    expect(result).toEqual({ message: 'Session revoked.' });
  });

  it('404s revoking an unknown session', async () => {
    account.revokeSession.mockResolvedValue(false);
    await expect(controller.revokeSession('missing', user)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('logs out the current session', async () => {
    tokens.logout.mockResolvedValue(undefined);
    const result = await controller.logout({ refreshToken: 'rt' }, user, req);
    expect(result).toEqual({ message: 'Signed out.' });
    expect(tokens.logout).toHaveBeenCalledWith(
      expect.objectContaining({ refreshToken: 'rt', actorCustomerId: 'cust-1' }),
    );
  });

  it('logs out of every device', async () => {
    account.logoutAll.mockResolvedValue(undefined);
    const result = await controller.logoutAll(user, req);
    expect(result).toEqual({ message: 'Signed out of all devices.' });
    expect(account.logoutAll).toHaveBeenCalled();
  });
});

describe('AuditController delegation', () => {
  const auditItem = (overrides: Record<string, unknown> = {}) => ({
    id: 'a1',
    customerId: 'cust-1',
    action: 'depot.suspend',
    success: true,
    ipAddress: null,
    userAgent: null,
    metadata: { target: 'Depot A' },
    createdAt: new Date('2026-01-01T00:00:00Z'),
    actorEmail: 'x@y.com',
    actorName: 'Admin',
    actorRole: Role.SUPER_ADMIN,
    ...overrides,
  });
  const audit = { list: jest.fn(), ingest: jest.fn() };
  // S3: the depot trail is narrowed from the CALLER now, so the controller needs the account
  // service that owns that rule. HQ here (head office asks for a depot and gets it).
  const accounts = { resolveScopedDepot: jest.fn(async (_u: unknown, d?: string) => d) };
  const hqUser = { sub: 'u1', role: Role.SUPER_ADMIN } as never;
  const controller = new AuditController(audit as never, accounts as never);

  beforeEach(() => jest.clearAllMocks());

  it('lists HQ audit entries with defaulted pagination', async () => {
    audit.list.mockResolvedValue({ items: [auditItem()], total: 1, page: 1, limit: 20 });
    const result = await controller.list({});
    expect(result.items[0].target).toBe('Depot A');
    expect(audit.list).toHaveBeenCalledWith(expect.objectContaining({ page: 1, limit: 20 }));
  });

  it('honours explicit HQ pagination + filters', async () => {
    audit.list.mockResolvedValue({ items: [], total: 0, page: 2, limit: 5 });
    await controller.list({ page: 2, limit: 5, action: 'depot.suspend', actorId: 'cust-1' });
    expect(audit.list).toHaveBeenCalledWith({
      page: 2,
      limit: 5,
      action: 'depot.suspend',
      customerId: 'cust-1',
    });
  });

  it('parses the date window and the outcome filter', async () => {
    audit.list.mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 });
    await controller.list({
      from: '2026-10-01T00:00:00Z',
      to: '2026-10-08T00:00:00Z',
      success: 'false',
    });
    expect(audit.list).toHaveBeenCalledWith(
      expect.objectContaining({
        from: new Date('2026-10-01T00:00:00Z'),
        to: new Date('2026-10-08T00:00:00Z'),
        success: false,
      }),
    );
    await controller.list({ success: 'true' });
    expect(audit.list).toHaveBeenLastCalledWith(expect.objectContaining({ success: true }));
  });

  it('lets head office filter by kind, depot and chip', async () => {
    audit.list.mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 });
    await controller.list({ kind: 'CHANGE,REFUSED', depotId: 'd-1', type: 'HARGA' });
    expect(audit.list).toHaveBeenCalledWith(
      expect.objectContaining({ kinds: ['CHANGE', 'REFUSED'], depotId: 'd-1', type: 'HARGA' }),
    );
  });

  it('shows head office where a change came from, and a depot only what was changed at it', async () => {
    const row = auditItem({ ipAddress: '203.0.113.9', userAgent: 'Hydromart/1.23', kind: 'CHANGE', longKeep: false });
    audit.list.mockResolvedValue({ items: [row], total: 1, page: 1, limit: 50 });
    const hq = await controller.list({});
    expect(hq.items[0]).toMatchObject({ ip: '203.0.113.9', userAgent: 'Hydromart/1.23' });

    const depot = await controller.listForDepot({ depotId: 'depot-1' }, hqUser);
    // Never who opened or downloaded what, and not where from.
    expect(audit.list).toHaveBeenLastCalledWith(expect.objectContaining({ kinds: ['CHANGE'] }));
    expect(depot.items[0]).toMatchObject({ ip: null, userAgent: null });
  });

  it('lists a depot-scoped trail with defaults', async () => {
    audit.list.mockResolvedValue({
      items: [auditItem({ metadata: null })],
      total: 1,
      page: 1,
      limit: 50,
    });
    const result = await controller.listForDepot({ depotId: 'depot-1' }, hqUser);
    expect(result.items[0].target).toBeNull();
    expect(audit.list).toHaveBeenCalledWith(
      expect.objectContaining({ page: 1, limit: 50, depotId: 'depot-1' }),
    );
  });

  it('honours explicit depot pagination + type', async () => {
    audit.list.mockResolvedValue({ items: [], total: 0, page: 3, limit: 10 });
    await controller.listForDepot(
      { depotId: 'depot-1', type: 'depot', page: 3, limit: 10 },
      hqUser,
    );
    expect(audit.list).toHaveBeenCalledWith({
      page: 3,
      limit: 10,
      depotId: 'depot-1',
      type: 'depot',
      kinds: ['CHANGE'],
    });
  });

  /**
   * S3. `auditRead` spans the depot chain (kepala depot, manager, supervisor, asisten), and
   * this route passed `query.depotId` straight to the repository with no ownership check
   * anywhere on the path — auth-service registers no DepotScopeGuard. One changed UUID and a
   * depot-locked account was reading another depot's privileged-action trail: actor ids, staff
   * actions, the lot. The narrowing is the caller's own depot now, exactly as `/auth/staff` and
   * `/auth/drivers` have always done it.
   */
  it('narrows the depot trail from the caller, not from the query', async () => {
    accounts.resolveScopedDepot.mockResolvedValueOnce('own-depot');
    audit.list.mockResolvedValue({ items: [], total: 0, page: 1, limit: 50 });
    const lockedUser = { sub: 'kd1', role: Role.KEPALA_DEPOT } as never;

    await controller.listForDepot({ depotId: 'someone-elses-depot' }, lockedUser);

    expect(accounts.resolveScopedDepot).toHaveBeenCalledWith(lockedUser, 'someone-elses-depot');
    expect(audit.list).toHaveBeenCalledWith(expect.objectContaining({ depotId: 'own-depot' }));
  });

  it('refuses when the caller may not read the depot it asked for', async () => {
    accounts.resolveScopedDepot.mockRejectedValueOnce(new ForbiddenException('nope'));
    await expect(
      controller.listForDepot({ depotId: 'someone-elses-depot' }, {
        sub: 'kd1',
        role: Role.KEPALA_DEPOT,
      } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(audit.list).not.toHaveBeenCalled();
  });

  it('ingests a cross-service event with an actor', async () => {
    audit.ingest.mockResolvedValue(undefined);
    const result = await controller.ingest({
      actorId: 'cust-1',
      action: 'depot.suspend',
      target: 'Depot A',
      success: true,
      metadata: { foo: 'bar', recordedBy: 'hr' },
    }, { internalCaller: 'depot' } as never);
    expect(result).toEqual({ recorded: true });
    // The sender may say anything in a row, except who sent it.
    expect(audit.ingest).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: 'cust-1', metadata: { foo: 'bar', recordedBy: 'depot' } }),
    );
  });

  it('passes the kind, address and browser a service reports on to the trail', async () => {
    audit.ingest.mockResolvedValue(undefined);
    await controller.ingest({
      action: 'refunds.approve.requested',
      actorId: 'cust-1',
      kind: 'INTENT',
      ip: '203.0.113.9',
      userAgent: 'Hydromart/1.23',
    }, {} as never);
    expect(audit.ingest).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'INTENT', ipAddress: '203.0.113.9', userAgent: 'Hydromart/1.23' }),
    );
  });

  it('defaults a null actor for a system event', async () => {
    audit.ingest.mockResolvedValue(undefined);
    await controller.ingest({ action: 'system.rotate', success: true }, {} as never);
    expect(audit.ingest).toHaveBeenCalledWith(expect.objectContaining({ actorId: null }));
  });
});

// H-20: the upload path reads magic bytes, so a fake file needs real ones.
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(8),
]);

describe('AvatarController', () => {
  const storage = {
    put: jest.fn(),
    remove: jest.fn().mockResolvedValue(undefined),
    signedUrl: jest.fn().mockResolvedValue('https://signed/avatars/x.png?X-Amz-Expires=900'),
  };
  const account = {
    setAvatar: jest.fn(),
    getProfile: jest.fn().mockResolvedValue(publicCustomer()),
  };
  const controller = new AvatarController(storage as never, account as never);
  const user = { sub: 'cust-1', role: Role.CUSTOMER, phone: '+62' };
  const file = (overrides: Partial<Express.Multer.File> = {}): Express.Multer.File =>
    ({
      mimetype: 'image/png',
      size: 1024,
      buffer: PNG_BYTES,
      ...overrides,
    }) as Express.Multer.File;

  beforeEach(() => {
    jest.clearAllMocks();
    account.getProfile.mockResolvedValue(publicCustomer());
  });

  it('rejects a request with no file', async () => {
    await expect(controller.upload(user, undefined)).rejects.toBeInstanceOf(BadRequestException);
  });

  // AUTH-2: the photo a new upload replaces is deleted; a refused delete is only logged.
  it('deletes the avatar it replaces, and survives a refused delete', async () => {
    account.getProfile.mockResolvedValue(publicCustomer({ avatarUrl: 'https://cdn/avatars/old.png' }));
    storage.put.mockResolvedValue({ url: 'https://cdn/avatars/new.png', key: 'avatars/new.png' });
    account.setAvatar.mockResolvedValue(publicCustomer({ avatarUrl: 'https://cdn/avatars/new.png' }));
    await controller.upload(user, file());
    expect(storage.remove).toHaveBeenCalledWith('avatars/old.png');

    storage.remove.mockRejectedValueOnce(new Error('denied'));
    await expect(controller.upload(user, file())).resolves.toMatchObject({
      avatarUrl: 'https://cdn/avatars/new.png',
    });

    // The same URL coming back is not a replacement: nothing is deleted.
    storage.remove.mockClear();
    account.getProfile.mockResolvedValue(publicCustomer({ avatarUrl: 'https://cdn/avatars/new.png' }));
    await controller.upload(user, file());
    expect(storage.remove).not.toHaveBeenCalled();
  });

  // AUTH-1: the caller's avatar is read through a link that expires.
  it('signs the caller avatar for 15 minutes, and answers null without one', async () => {
    account.getProfile.mockResolvedValue(publicCustomer({ avatarUrl: 'https://cdn/avatars/me.png' }));
    await expect(controller.avatarLink(user)).resolves.toEqual({
      avatarUrl: 'https://signed/avatars/x.png?X-Amz-Expires=900',
    });
    expect(account.getProfile).toHaveBeenCalledWith('cust-1');
    expect(storage.signedUrl).toHaveBeenCalledWith('avatars/me.png', 900);

    account.getProfile.mockResolvedValue(publicCustomer({ avatarUrl: null }));
    await expect(controller.avatarLink(user)).resolves.toEqual({ avatarUrl: null });
  });

  it('rejects an unsupported file, however it was labelled', async () => {
    await expect(
      controller.upload(
        user,
        file({ buffer: Buffer.from('%PDF-1.7 not an image') }) as Express.Multer.File,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      controller.upload(
        user,
        file({ buffer: Buffer.from('<script>alert(1)</script>  ') }) as Express.Multer.File,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a file larger than the limit', async () => {
    await expect(
      controller.upload(user, file({ size: 6 * 1024 * 1024 }) as Express.Multer.File),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
  });

  it('stores the file and persists the avatar url', async () => {
    storage.put.mockResolvedValue({ url: 'https://cdn/x.png', key: 'avatars/x.png' });
    account.setAvatar.mockResolvedValue(publicCustomer({ avatarUrl: 'https://cdn/x.png' }));

    const dto = await controller.upload(user, file());
    expect(dto.avatarUrl).toBe('https://cdn/x.png');
    expect(storage.put).toHaveBeenCalledWith(
      expect.objectContaining({ contentType: 'image/png', ext: 'png' }),
    );
    expect(account.setAvatar).toHaveBeenCalledWith('cust-1', 'https://cdn/x.png');
  });

  it('answers 503, not a bare 500, when object storage is unreachable (M1-10)', async () => {
    storage.put.mockRejectedValue(new Error('getaddrinfo ENOTFOUND dummy.local'));

    await expect(controller.upload(user, file())).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(account.setAvatar).not.toHaveBeenCalled(); // no half-written profile
  });
});

// The two controllers nothing had constructed: the RBAC matrix surface (read, write, reset,
// and the internal poll the other services cache from) and the HR-driven role change.
describe('AccessController', () => {
  const matrix = {
    view: jest.fn().mockResolvedValue({ defaults: {}, overrides: {}, effective: {} }),
    set: jest.fn().mockResolvedValue(undefined),
    reset: jest.fn().mockResolvedValue(undefined),
    applyAll: jest.fn().mockResolvedValue(undefined),
    snapshot: jest.fn().mockResolvedValue({
      overrides: { staffAdmin: ['SUPER_ADMIN'] },
      customRoles: [],
      depotOverrides: [],
    }),
  };
  const controller = new AccessController(matrix as never);

  beforeEach(() => jest.clearAllMocks());

  it('reads the compiled matrix', async () => {
    await expect(controller.view()).resolves.toHaveProperty('effective');
  });

  it('records who changed a capability, and resets it back to the default', async () => {
    await controller.set(
      'staffAdmin',
      { roles: ['SUPER_ADMIN'] } as never,
      {
        sub: 'admin-1',
      } as never,
    );
    expect(matrix.set).toHaveBeenCalledWith('staffAdmin', ['SUPER_ADMIN'], 'admin-1');
    await controller.reset('staffAdmin', { sub: 'admin-1' } as never);
    expect(matrix.reset).toHaveBeenCalledWith('staffAdmin', 'admin-1');
  });

  it('passes a whole screenful of edits down as one call, null meaning reset', async () => {
    await controller.applyAll(
      {
        changes: [
          { capability: 'staffAdmin', roles: ['SUPER_ADMIN'] },
          { capability: 'approvals', roles: null },
        ],
      } as never,
      { sub: 'admin-1' } as never,
    );
    expect(matrix.applyAll).toHaveBeenCalledTimes(1);
    expect(matrix.applyAll).toHaveBeenCalledWith(
      [
        { capability: 'staffAdmin', roles: ['SUPER_ADMIN'] },
        { capability: 'approvals', roles: null },
      ],
      'admin-1',
    );
  });

  it('reads a missing roles field as a reset rather than an empty grant', async () => {
    await controller.applyAll(
      { changes: [{ capability: 'approvals' }] } as never,
      { sub: 'admin-1' } as never,
    );
    expect(matrix.applyAll).toHaveBeenCalledWith(
      [{ capability: 'approvals', roles: null }],
      'admin-1',
    );
  });

  it('serves the override patch the other services poll', async () => {
    await expect(controller.internalOverrides()).resolves.toEqual({
      overrides: { staffAdmin: ['SUPER_ADMIN'] },
      customRoles: [],
      depotOverrides: [],
    });
  });
});

describe('InternalAccountController.customerByPhone (HD-18)', () => {
  it('answers the id the service found, or null', async () => {
    const account = {
      customerByPhone: jest
        .fn()
        .mockResolvedValueOnce({ customerId: 'c-1', orderable: true })
        .mockResolvedValueOnce({ customerId: null, orderable: false }),
    };
    const controller = new InternalAccountController(account as never, {} as never, {} as never);
    await expect(controller.customerByPhone({ phone: '0812' })).resolves.toEqual({ customerId: 'c-1', orderable: true });
    await expect(controller.customerByPhone({ phone: '0813' })).resolves.toEqual({ customerId: null, orderable: false });
  });
});

describe('InternalConsentController.whatsappConsent (WhatsApp ordering)', () => {
  it('records what the customer still had to accept', async () => {
    const account = { getProfile: jest.fn().mockResolvedValue({ id: 'c-1', role: Role.CUSTOMER }) };
    const consents = { recordWhatsAppAcceptance: jest.fn().mockResolvedValue(['TERMS', 'PRIVACY']) };
    const controller = new InternalConsentController(account as never, consents as never);
    await expect(controller.whatsappConsent('c-1')).resolves.toEqual({ recorded: ['TERMS', 'PRIVACY'] });
    expect(consents.recordWhatsAppAcceptance).toHaveBeenCalledWith('c-1');
  });

  it('refuses a staff account and records nothing', async () => {
    const account = { getProfile: jest.fn().mockResolvedValue({ id: 's-1', role: Role.STAFF_DEPOT }) };
    const consents = { recordWhatsAppAcceptance: jest.fn() };
    const controller = new InternalConsentController(account as never, consents as never);
    await expect(controller.whatsappConsent('s-1')).rejects.toBeInstanceOf(ConflictException);
    expect(consents.recordWhatsAppAcceptance).not.toHaveBeenCalled();
  });

  it('lets the missing-account error through, so the caller sees 404', async () => {
    const missing = new CustomerNotFoundError();
    const account = { getProfile: jest.fn().mockRejectedValue(missing) };
    const consents = { recordWhatsAppAcceptance: jest.fn() };
    const controller = new InternalConsentController(account as never, consents as never);
    await expect(controller.whatsappConsent('x')).rejects.toBe(missing);
    expect(consents.recordWhatsAppAcceptance).not.toHaveBeenCalled();
  });
});

describe('InternalConsentController.restricted (F-019)', () => {
  it('answers which of the asked customers restrict processing', async () => {
    const consents = { restrictedAmong: jest.fn().mockResolvedValue(['c-2']) };
    const controller = new InternalConsentController({} as never, consents as never);
    await expect(controller.restricted({ ids: ['c-1', 'c-2'] })).resolves.toEqual({ ids: ['c-2'] });
    expect(consents.restrictedAmong).toHaveBeenCalledWith(['c-1', 'c-2']);
  });
});

describe('InternalAccountController.assignStaffRole', () => {
  it('changes an existing account role without ever creating one', async () => {
    const account = { setStaffRole: jest.fn().mockResolvedValue(publicCustomer()) };
    const controller = new InternalAccountController(account as never, {} as never, {} as never);
    await controller.assignStaffRole({
      customerId: 'cust-1',
      role: Role.KEPALA_DEPOT,
      depotId: 'depot-1',
    } as never);
    expect(account.setStaffRole).toHaveBeenCalledWith('cust-1', Role.KEPALA_DEPOT, 'depot-1', undefined);
  });

  // SEC-AUDIT CORE-1: hr-service names the human behind a jabatan change, so the grant rule
  // can refuse head office promoting itself to MANAGER through the HR module.
  it('passes the actor hr-service names on to the grant rule', async () => {
    const account = { setStaffRole: jest.fn().mockResolvedValue(publicCustomer()) };
    const controller = new InternalAccountController(account as never, {} as never, {} as never);
    await controller.assignStaffRole({
      customerId: 'cust-1',
      role: Role.MANAGER,
      grantedBy: Role.HR,
    } as never);
    expect(account.setStaffRole).toHaveBeenCalledWith('cust-1', Role.MANAGER, undefined, Role.HR);
  });
});
