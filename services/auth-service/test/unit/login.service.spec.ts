import { OtpPurpose } from '../../src/domain/otp/otp-purpose.enum';
import { CustomerStatus } from '../../src/domain/customer/customer-status.enum';
import { Role } from '../../src/domain/customer/role.enum';
import { NotStaffError, StaffAccountError } from '../../src/domain/errors/auth.errors';
import { AuditAction, AuditService } from '../../src/application/services/audit.service';
import { ConsentService } from '../../src/application/services/consent.service';
import { LoginService } from '../../src/application/services/login.service';
import { OtpService } from '../../src/application/services/otp.service';
import {
  FakeClock,
  FakeCrypto,
  FakeOtpDelivery,
  InMemoryAuditLogRepository,
  InMemoryConsentRepository,
  InMemoryCustomerRepository,
  InMemoryOtpTokenRepository,
  buildTestConfig,
  makeCustomer,
} from '../support/fakes';

describe('LoginService', () => {
  let customers: InMemoryCustomerRepository;
  let delivery: FakeOtpDelivery;
  let otpTokens: InMemoryOtpTokenRepository;
  let audit: InMemoryAuditLogRepository;
  let service: LoginService;
  let consents: InMemoryConsentRepository;

  const ctx = { ipAddress: '127.0.0.1', userAgent: 'jest' };

  beforeEach(() => {
    customers = new InMemoryCustomerRepository();
    delivery = new FakeOtpDelivery();
    audit = new InMemoryAuditLogRepository();
    const clock = new FakeClock();
    const crypto = new FakeCrypto();
    const config = buildTestConfig();
    otpTokens = new InMemoryOtpTokenRepository();
    const otp = new OtpService(otpTokens, delivery, crypto, clock, config);
    consents = new InMemoryConsentRepository();
    service = new LoginService(customers, otp, new AuditService(audit), new ConsentService(consents));
  });

  it('issues a login OTP for a registered, active customer', async () => {
    const customer = makeCustomer();
    customers.seed(customer);

    const result = await service.requestLogin({ phone: customer.phone, context: ctx });
    expect(result.expiresInSeconds).toBe(300);
    expect(delivery.sent[0]?.purpose).toBe(OtpPurpose.LOGIN);
    expect(audit.actions()).toContain(AuditAction.LOGIN_REQUESTED);
    // AUTH-1: the address that asked, for the per-address daily share.
    expect(otpTokens.rows[0]?.requestIp).toBe('127.0.0.1');
  });

  /*
   * AUTH-3. Login answered 404 `AUTH_CUSTOMER_NOT_FOUND` for a number with no account —
   * an enumeration oracle anybody could run: post a number, read the status, learn whether
   * that person banks here. One door now: the number is registered and gets a code, and the
   * answer has the same shape either way.
   */
  it('registers an unknown phone and issues a code, instead of saying it is unknown', async () => {
    const result = await service.requestLogin({ phone: '081234567890', context: ctx });

    expect(result.expiresInSeconds).toBe(300);
    expect(delivery.sent[0]?.purpose).toBe(OtpPurpose.REGISTRATION);
    expect(audit.actions()).toContain(AuditAction.REGISTER_REQUESTED);
    expect(await customers.findByPhone('+6281234567890')).not.toBeNull();
  });

  // F-021: this door signs people up too.
  it('records what the sign-in screen said for a new number, and never for a known one', async () => {
    await service.requestLogin({ phone: '081234567891', context: ctx });
    expect(consents.rows).toHaveLength(0); // an app that shows no such notice

    await service.requestLogin({ phone: '081234567890', signupNotice: true, context: ctx });
    expect(consents.rows.map((r) => [r.purpose, r.source])).toEqual([
      ['TERMS', 'login-notice'],
      ['PRIVACY', 'login-notice'],
      ['AGE_OR_GUARDIAN', 'login-notice'],
    ]);

    const known = makeCustomer({ id: 'known', phone: '+6281234567899' });
    customers.seed(known);
    await service.requestLogin({ phone: known.phone, signupNotice: true, context: ctx });
    expect(consents.rows).toHaveLength(3);
  });

  it('keeps the audit shape unchanged when no sessionDrop or app build is sent', async () => {
    const customer = makeCustomer();
    customers.seed(customer);
    await service.requestLogin({ phone: customer.phone, context: ctx });
    expect(audit.entries.at(-1)?.metadata).toBeUndefined();
  });

  it('puts sessionDrop and the app build in the audit metadata', async () => {
    const customer = makeCustomer();
    customers.seed(customer);
    await service.requestLogin({
      phone: customer.phone,
      sessionDrop: 'vault_empty',
      appId: 'id.hydromart.ops',
      appVersion: '11301',
      context: ctx,
    });
    expect(audit.entries.at(-1)?.metadata).toEqual({
      sessionDrop: 'vault_empty',
      appId: 'id.hydromart.ops',
      appVersion: '11301',
    });
  });

  // HD-8: this door signs people up too, so it keeps where they came from, like /register.
  it('keeps the campaign codes on a number it signs up, and a lone one as both', async () => {
    const create = jest.spyOn(customers, 'create');
    await service.requestLogin({
      phone: '081234567890',
      firstSource: 'pameran',
      lastSource: 'meta-iklan',
      context: ctx,
    });
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({ firstSource: 'pameran', lastSource: 'meta-iklan' }),
    );
    await service.requestLogin({ phone: '081234567891', lastSource: 'qr-depot', context: ctx });
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({ firstSource: 'qr-depot', lastSource: 'qr-depot' }),
    );
    await service.requestLogin({ phone: '081234567892', context: ctx });
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({ firstSource: null, lastSource: null }),
    );
  });

  it('creates nothing, and so records no code, for a number that already has an account', async () => {
    const customer = makeCustomer();
    customers.seed(customer);
    const create = jest.spyOn(customers, 'create');
    await service.requestLogin({ phone: customer.phone, firstSource: 'pameran', context: ctx });
    expect(create).not.toHaveBeenCalled();
    expect((await customers.findByPhone(customer.phone))?.firstSource).toBeNull();
  });

  // F-022: `purpose` used to be the one field that still told them apart.
  it('answers a new number, a half-finished signup and an active account alike', async () => {
    const known = makeCustomer({ phone: '+6281234567001' });
    const pending = makeCustomer({
      phone: '+6281234567002',
      status: CustomerStatus.PENDING_VERIFICATION,
    });
    customers.seed(known);
    customers.seed(pending);

    const answers = [];
    for (const phone of [known.phone, pending.phone, '+6281234567003']) {
      const answer = await service.requestLogin({ phone, context: ctx });
      answers.push({ ...answer, phoneMasked: 'own number' });
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    expect(answers[0].purpose).toBe('LOGIN');
  });

  /*
   * SUSPENDED and DELETED still refuse, deliberately: those owners need to be told
   * something specific, and silently issuing codes nobody can use makes a support call
   * unanswerable. They are not the enumeration surface either — reaching that state needs
   * an account that existed and was acted on by staff.
   */
  it('still refuses an account staff have suspended', async () => {
    customers.seed(makeCustomer({ status: CustomerStatus.SUSPENDED }));
    await expect(
      service.requestLogin({ phone: makeCustomer().phone, context: ctx }),
    ).rejects.toThrow();
  });

  /*
   * Owner decision 2026-11-20. The staff doors (Ops app, /hq/login, manager login) signed an
   * unknown number up as a customer, so staff whose HR record carried a wrong number landed
   * in the shop — and that customer account then blocked HR's correction.
   */
  describe('from a staff door', () => {
    it('refuses an unknown number and creates nothing', async () => {
      await expect(
        service.requestLogin({ phone: '081234567890', audience: 'STAFF', context: ctx }),
      ).rejects.toBeInstanceOf(NotStaffError);
      expect(await customers.findByPhone('+6281234567890')).toBeNull();
      expect(delivery.sent).toHaveLength(0);
    });

    it('refuses a customer number the same way, and sends no code', async () => {
      customers.seed(makeCustomer());
      await expect(
        service.requestLogin({ phone: makeCustomer().phone, audience: 'STAFF', context: ctx }),
      ).rejects.toBeInstanceOf(NotStaffError);
      expect(delivery.sent).toHaveLength(0);
    });

    it('lets a staff login through with a LOGIN code, from a staff door', async () => {
      customers.seed(makeCustomer({ role: Role.STAFF_DEPOT }));
      const result = await service.requestLogin({
        phone: makeCustomer().phone,
        audience: 'STAFF',
        context: ctx,
      });
      expect(result.purpose).toBe('LOGIN');
      expect(delivery.sent[0]?.purpose).toBe(OtpPurpose.LOGIN);
    });
  });

  // Owner decision 2026-11-20: staff sign in to the Ops app. The customer binary carries none of
  // the consoles a staff session lands on, so it opened on screens that do not exist.
  describe('from the customer app', () => {
    it('refuses a staff login and sends no code', async () => {
      customers.seed(makeCustomer({ role: Role.KEPALA_DEPOT }));
      await expect(
        service.requestLogin({ phone: makeCustomer().phone, audience: 'CUSTOMER', context: ctx }),
      ).rejects.toBeInstanceOf(StaffAccountError);
      expect(delivery.sent).toHaveLength(0);
    });

    it('still signs up an unknown number and lets a customer in', async () => {
      await service.requestLogin({ phone: '081234567891', audience: 'CUSTOMER', context: ctx });
      expect(delivery.sent[0]?.purpose).toBe(OtpPurpose.REGISTRATION);

      customers.seed(makeCustomer());
      await service.requestLogin({
        phone: makeCustomer().phone,
        audience: 'CUSTOMER',
        context: ctx,
      });
      expect(delivery.sent[1]?.purpose).toBe(OtpPurpose.LOGIN);
    });
  });
});
