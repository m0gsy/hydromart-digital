import { CustomerStatus } from '../../src/domain/customer/customer-status.enum';
import { OtpPurpose } from '../../src/domain/otp/otp-purpose.enum';
import { OtpInvalidError } from '../../src/domain/errors/auth.errors';
import { AuditAction, AuditService } from '../../src/application/services/audit.service';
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

class FakeCustomerNotification {
  readonly welcomed: { phone: string; name: string; customerId: string }[] = [];
  readonly phoneChanges: { oldPhone: string; newPhoneMasked: string; name: string; customerId: string }[] = [];
  async sendWelcome(phone: string, name: string, customerId: string): Promise<void> {
    this.welcomed.push({ phone, name, customerId });
  }
  async sendPhoneChanged(oldPhone: string, newPhoneMasked: string, name: string, customerId: string): Promise<void> {
    this.phoneChanges.push({ oldPhone, newPhoneMasked, name, customerId });
  }
}

describe('OtpVerificationService', () => {
  let customers: InMemoryCustomerRepository;
  let otpTokens: InMemoryOtpTokenRepository;
  let audit: InMemoryAuditLogRepository;
  let otp: OtpService;
  let clock: FakeClock;
  let consents: InMemoryConsentRepository;
  let notifications: FakeCustomerNotification;
  let service: OtpVerificationService;

  const ctx = { ipAddress: '127.0.0.1', userAgent: 'jest' };

  beforeEach(() => {
    customers = new InMemoryCustomerRepository();
    clock = new FakeClock();
    otpTokens = new InMemoryOtpTokenRepository(() => clock.now());
    consents = new InMemoryConsentRepository();
    audit = new InMemoryAuditLogRepository();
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
    notifications = new FakeCustomerNotification();
    service = new OtpVerificationService(
      customers,
      clock,
      notifications,
      otp,
      sessions,
      new AuditService(audit),
      new ConsentService(consents),
    );
  });

  it('AUT-12: the public verify route never accepts a PHONE_CHANGE code (it would mint a full session)', async () => {
    const customer = makeCustomer({ status: CustomerStatus.ACTIVE });
    customers.seed(customer);
    await otp.issue(customer, OtpPurpose.PHONE_CHANGE, '+6281200000000');

    await expect(
      service.verify({
        phone: customer.phone,
        code: '123456',
        purpose: OtpPurpose.PHONE_CHANGE,
        context: ctx,
      }),
    ).rejects.toBeInstanceOf(OtpInvalidError);
    // ...and the code was not consumed, so the real phone-change flow still works.
    expect(audit.actions()).not.toContain(AuditAction.LOGIN_SUCCEEDED);
  });

  it('verifies a registration OTP, activates the account, and issues a session', async () => {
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
    const activated = await customers.findById(pending.id);
    expect(activated?.status).toBe(CustomerStatus.ACTIVE);
    expect(audit.actions()).toEqual(
      expect.arrayContaining([AuditAction.OTP_VERIFIED, AuditAction.LOGIN_SUCCEEDED]),
    );
    // Addressed to the customer's own account, so it lands in their inbox rather than in nobody's.
    expect(notifications.welcomed).toEqual([
      { phone: pending.phone, name: activated!.fullName ?? 'Pelanggan', customerId: pending.id },
    ]);
  });

  /*
   * F-021: what a sign-up said is recorded when its code is typed in. It used to be recorded with the
   * request, so a stranger who knew a number could make its owner's statements for them.
   */
  it('records what the sign-up said once the code is proved, also after a resend', async () => {
    const pending = makeCustomer({
      status: CustomerStatus.PENDING_VERIFICATION,
      phoneVerifiedAt: null,
    });
    customers.seed(pending);
    await otp.issue(pending, OtpPurpose.REGISTRATION, undefined, null, {
      source: 'login-notice',
      ageStatement: true,
      marketing: false,
    });
    const tryCode = (code: string) =>
      service.verify({ phone: pending.phone, code, purpose: OtpPurpose.REGISTRATION, context: ctx });

    clock.advance(120); // past the resend cooldown
    await service.resend({ phone: pending.phone, purpose: OtpPurpose.REGISTRATION, context: ctx });
    await expect(tryCode('000000')).rejects.toBeInstanceOf(OtpInvalidError);
    expect(consents.rows).toHaveLength(0);

    await tryCode('123456');
    expect(consents.rows.map((r) => [r.purpose, r.source])).toEqual([
      ['TERMS', 'login-notice'],
      ['PRIVACY', 'login-notice'],
      ['AGE_OR_GUARDIAN', 'login-notice'],
    ]);
  });

  it('records nothing the last request did not say', async () => {
    const pending = makeCustomer({
      status: CustomerStatus.PENDING_VERIFICATION,
      phoneVerifiedAt: null,
    });
    customers.seed(pending);
    const said = { source: 'registration', ageStatement: true, marketing: true } as const;
    await otp.issue(pending, OtpPurpose.REGISTRATION, undefined, null, said); // a stranger
    clock.advance(120);
    await otp.issue(pending, OtpPurpose.REGISTRATION, undefined, null, null); // the owner

    await service.verify({
      phone: pending.phone,
      code: '123456',
      purpose: OtpPurpose.REGISTRATION,
      context: ctx,
    });
    expect(consents.rows).toHaveLength(0);
  });

  it('does not send a welcome on a login verification', async () => {
    const active = makeCustomer();
    customers.seed(active);
    await otp.issue(active, OtpPurpose.LOGIN);

    await service.verify({
      phone: active.phone,
      code: '123456',
      purpose: OtpPurpose.LOGIN,
      context: ctx,
    });
    expect(notifications.welcomed).toEqual([]);
  });

  it('audits and rethrows on a wrong code', async () => {
    const active = makeCustomer();
    customers.seed(active);
    await otp.issue(active, OtpPurpose.LOGIN);

    await expect(
      service.verify({
        phone: active.phone,
        code: '000000',
        purpose: OtpPurpose.LOGIN,
        context: ctx,
      }),
    ).rejects.toBeInstanceOf(OtpInvalidError);
    expect(audit.actions()).toContain(AuditAction.OTP_FAILED);
  });

  it('does not disclose whether an unknown phone exists', async () => {
    await expect(
      service.verify({
        phone: '081234567890',
        code: '123456',
        purpose: OtpPurpose.LOGIN,
        context: ctx,
      }),
    ).rejects.toBeInstanceOf(OtpInvalidError);
  });

  it('resends a code for an existing account', async () => {
    const active = makeCustomer();
    customers.seed(active);

    const result = await service.resend({
      phone: active.phone,
      purpose: OtpPurpose.LOGIN,
      context: ctx,
    });
    expect(result.expiresInSeconds).toBe(300);
    expect(audit.actions()).toContain(AuditAction.OTP_RESENT);
    expect(otpTokens.rows.at(-1)?.requestIp).toBe('127.0.0.1');
  });

  // F-022: it answered 404 for a number with no account.
  it('resends to a new number and to a known one with the same answer', async () => {
    const active = makeCustomer();
    customers.seed(active);
    const ask = async (phone: string) => {
      const answer = await service.resend({
        phone,
        purpose: OtpPurpose.REGISTRATION,
        context: ctx,
      });
      return { ...answer, phoneMasked: 'own number' };
    };

    expect(await ask('081299999999')).toEqual(await ask(active.phone));
    expect(otpTokens.rows.map((r) => r.purpose)).toEqual([
      OtpPurpose.REGISTRATION,
      OtpPurpose.LOGIN,
    ]);
  });

  // The answers no longer say which code was sent, and an older app still echoes what it was told.
  it.each([OtpPurpose.LOGIN, OtpPurpose.REGISTRATION])(
    'accepts the code the account was sent when the app says %s',
    async (purpose) => {
      const pending = makeCustomer({
        status: CustomerStatus.PENDING_VERIFICATION,
        phoneVerifiedAt: null,
      });
      const active = makeCustomer({ id: 'cust-active', phone: '+6281299999998' });
      customers.seed(pending);
      customers.seed(active);
      await otp.issue(pending, OtpPurpose.REGISTRATION);
      await otp.issue(active, OtpPurpose.LOGIN);

      for (const phone of [pending.phone, active.phone]) {
        const session = await service.verify({ phone, code: '123456', purpose, context: ctx });
        expect(session.customer.status).toBe(CustomerStatus.ACTIVE);
      }
      expect(notifications.welcomed).toHaveLength(1);
    },
  );
});
