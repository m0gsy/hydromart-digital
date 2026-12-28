import {
  AccountNotActiveError,
  CustomerNotFoundError,
  InvalidRefreshTokenError,
  OtpInvalidError,
} from '../../src/domain/errors/auth.errors';
import { Role } from '../../src/domain/customer/role.enum';
import { OtpPurpose } from '../../src/domain/otp/otp-purpose.enum';
import { CustomerStatus } from '../../src/domain/customer/customer-status.enum';
import { AccountService } from '../../src/application/services/account.service';
import { AuditService } from '../../src/application/services/audit.service';
import { ConsentService } from '../../src/application/services/consent.service';
import { OtpService } from '../../src/application/services/otp.service';
import { OtpVerificationService } from '../../src/application/services/otp-verification.service';
import { SessionService } from '../../src/application/services/session.service';
import {
  FakeAccessTokenSigner,
  FakeClock,
  FakeCrypto,
  FakeOtpDelivery,
  FakeSecurityPolicy,
  InMemoryAuditLogRepository,
  InMemoryConsentRepository,
  InMemoryCustomerRepository,
  InMemoryOtpTokenRepository,
  InMemoryRefreshTokenRepository,
  buildTestConfig,
  makeCustomer,
} from '../support/fakes';

const ctx = { ipAddress: '127.0.0.1', userAgent: 'jest' };

describe('AccountService branch gaps', () => {
  let customers: InMemoryCustomerRepository;
  let sessions: SessionService;
  let refreshRepo: InMemoryRefreshTokenRepository;
  let audit: InMemoryAuditLogRepository;
  let clock: FakeClock;
  let service: AccountService;

  beforeEach(() => {
    customers = new InMemoryCustomerRepository();
    refreshRepo = new InMemoryRefreshTokenRepository();
    audit = new InMemoryAuditLogRepository();
    clock = new FakeClock();
    sessions = new SessionService(
      refreshRepo,
      customers,
      new FakeAccessTokenSigner(),
      new FakeCrypto(),
      clock,
      new FakeSecurityPolicy(),
      buildTestConfig(),
      new AuditService(audit),
    );
    service = new AccountService(customers, sessions, new AuditService(audit));
  });

  it('resolves a customer by a non-E.164 phone form', async () => {
    const customer = makeCustomer({ phone: '+6281234567890' });
    customers.seed(customer);
    const found = await service.lookupByPhone('081234567890');
    expect(found.id).toBe(customer.id);
  });

  describe('counterLookup', () => {
    it('says registered, with a first name only, for a customer', async () => {
      customers.seed(makeCustomer({ phone: '+6281234567890', fullName: 'Budi Santoso' }));
      await expect(service.counterLookup('081234567890')).resolves.toEqual({
        registered: true,
        firstName: 'Budi',
      });
    });

    it('says registered without a name for an account nobody named', async () => {
      customers.seed(makeCustomer({ phone: '+6281234567890', fullName: null }));
      await expect(service.counterLookup('081234567890')).resolves.toEqual({
        registered: true,
        firstName: null,
      });
    });

    it('says not registered, rather than 404, for an unknown number', async () => {
      await expect(service.counterLookup('081299998888')).resolves.toEqual({
        registered: false,
        firstName: null,
      });
    });

    it('does not confirm a staff number as an account', async () => {
      customers.seed(makeCustomer({ phone: '+6281234567890', fullName: 'Rina', role: Role.KEPALA_DEPOT }));
      await expect(service.counterLookup('081234567890')).resolves.toEqual({
        registered: false,
        firstName: null,
      });
    });
  });

  it('404s a phone lookup with no match', async () => {
    await expect(service.lookupByPhone('081299998888')).rejects.toBeInstanceOf(
      CustomerNotFoundError,
    );
  });

  it('404s a profile update for a missing account', async () => {
    await expect(service.updateProfile('missing', { fullName: 'X' })).rejects.toBeInstanceOf(
      CustomerNotFoundError,
    );
  });

  it('sets the avatar url on the account', async () => {
    const customer = makeCustomer();
    customers.seed(customer);
    const updated = await service.setAvatar(customer.id, 'https://cdn/a.png');
    expect(updated.avatarUrl).toBe('https://cdn/a.png');
  });

  it('404s an avatar update for a missing account', async () => {
    await expect(service.setAvatar('missing', 'https://cdn/a.png')).rejects.toBeInstanceOf(
      CustomerNotFoundError,
    );
  });

  it('renames an existing account while promoting it to staff', async () => {
    const customer = makeCustomer({ phone: '+628990002222', role: Role.CUSTOMER, fullName: 'Old' });
    customers.seed(customer);
    const promoted = await service.inviteStaff(
      '+628990002222',
      Role.MANAGER,
      'New Name',
      'depot-1',
      undefined,
      Role.SUPER_ADMIN, // MANAGER is a restricted grant since SEC-AUDIT CORE-1
    );
    expect(promoted.role).toBe(Role.MANAGER);
    expect(promoted.fullName).toBe('New Name');
  });

  it('delegates a single-session revoke to the session service', async () => {
    const customer = makeCustomer();
    customers.seed(customer);
    const issued = await sessions.issueForCustomer(customer, ctx);
    const sessionId = refreshRepo.rows[0].id;
    void issued;

    expect(await service.revokeSession(customer.id, sessionId)).toBe(true);
    expect(await service.revokeSession(customer.id, 'not-a-session')).toBe(false);
  });
});

describe('SessionService branch gaps', () => {
  let customers: InMemoryCustomerRepository;
  let refreshRepo: InMemoryRefreshTokenRepository;
  let clock: FakeClock;
  let service: SessionService;

  beforeEach(() => {
    customers = new InMemoryCustomerRepository();
    refreshRepo = new InMemoryRefreshTokenRepository();
    clock = new FakeClock();
    service = new SessionService(
      refreshRepo,
      customers,
      new FakeAccessTokenSigner(),
      new FakeCrypto(),
      clock,
      new FakeSecurityPolicy(),
      buildTestConfig(),
      new AuditService(new InMemoryAuditLogRepository()),
    );
  });

  it('rejects a refresh whose owner account has vanished', async () => {
    const customer = makeCustomer();
    customers.seed(customer);
    const first = await service.issueForCustomer(customer, ctx);
    customers.rows.delete(customer.id); // account deleted between issue and refresh

    await expect(service.refresh(first.refreshToken, ctx)).rejects.toBeInstanceOf(
      InvalidRefreshTokenError,
    );
  });

  it('revokes a session family the customer owns and reports true', async () => {
    const customer = makeCustomer();
    customers.seed(customer);
    await service.issueForCustomer(customer, ctx);
    const sessionId = refreshRepo.rows[0].id;

    expect(await service.revokeSession(customer.id, sessionId)).toBe(true);
    expect(refreshRepo.rows[0].revokedAt).not.toBeNull();
  });

  it('returns false revoking a session that is not the callers active one', async () => {
    const customer = makeCustomer();
    customers.seed(customer);
    await service.issueForCustomer(customer, ctx);
    expect(await service.revokeSession(customer.id, 'someone-elses-session')).toBe(false);
  });
});

describe('OtpVerificationService branch gaps', () => {
  let customers: InMemoryCustomerRepository;
  let otpTokens: InMemoryOtpTokenRepository;
  let audit: InMemoryAuditLogRepository;
  let otp: OtpService;
  let service: OtpVerificationService;

  const failingNotifications = {
    sendWelcome: jest.fn().mockRejectedValue(new Error('crm down')),
  };

  beforeEach(() => {
    customers = new InMemoryCustomerRepository();
    otpTokens = new InMemoryOtpTokenRepository();
    audit = new InMemoryAuditLogRepository();
    const clock = new FakeClock();
    const crypto = new FakeCrypto();
    const config = buildTestConfig();
    otp = new OtpService(otpTokens, new FakeOtpDelivery(), crypto, clock, config);
    const sessions = new SessionService(
      new InMemoryRefreshTokenRepository(),
      customers,
      new FakeAccessTokenSigner(),
      crypto,
      clock,
      new FakeSecurityPolicy(),
      config,
      new AuditService(audit),
    );
    service = new OtpVerificationService(
      customers,
      clock,
      failingNotifications as never,
      otp,
      sessions,
      new AuditService(audit),
      new ConsentService(new InMemoryConsentRepository()),
    );
    failingNotifications.sendWelcome.mockClear();
  });

  it('completes registration even when the welcome notification rejects (fail-open)', async () => {
    const pending = makeCustomer({
      status: CustomerStatus.PENDING_VERIFICATION,
      phoneVerifiedAt: null,
    });
    customers.seed(pending);
    await otp.issue(pending, OtpPurpose.REGISTRATION);

    const session = await service.verify({
      phone: pending.phone,
      code: '123456',
      purpose: OtpPurpose.REGISTRATION,
      context: ctx,
    });

    expect(session.accessToken).toBe(`access:${pending.id}`);
    expect(failingNotifications.sendWelcome).toHaveBeenCalled();
  });

  it('refuses to resend to a suspended account, as login does', async () => {
    const suspended = makeCustomer({ status: CustomerStatus.SUSPENDED });
    customers.seed(suspended);
    await expect(
      service.resend({ phone: suspended.phone, purpose: OtpPurpose.LOGIN, context: ctx }),
    ).rejects.toBeInstanceOf(AccountNotActiveError);
  });

  it('still rejects verification for an unknown phone (no disclosure)', async () => {
    await expect(
      service.verify({
        phone: '081200000000',
        code: '123456',
        purpose: OtpPurpose.LOGIN,
        context: ctx,
      }),
    ).rejects.toBeInstanceOf(OtpInvalidError);
  });
});
