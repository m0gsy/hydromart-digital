import { CustomerStatus } from '../../src/domain/customer/customer-status.enum';
import { Role } from '../../src/domain/customer/role.enum';
import { OtpPurpose } from '../../src/domain/otp/otp-purpose.enum';
import {
  InvalidPhoneNumberError,
  AccountNotActiveError,
  StaffAccountError,
} from '../../src/domain/errors/auth.errors';
import { OtpService } from '../../src/application/services/otp.service';
import { RegistrationService } from '../../src/application/services/registration.service';
import { AuditService } from '../../src/application/services/audit.service';
import { AuditAction } from '../../src/application/services/audit.service';
import {
  FakeClock,
  FakeCrypto,
  FakeOtpDelivery,
  InMemoryAuditLogRepository,
  InMemoryCustomerRepository,
  InMemoryOtpTokenRepository,
  buildTestConfig,
  makeCustomer,
} from '../support/fakes';

describe('RegistrationService', () => {
  let customers: InMemoryCustomerRepository;
  let otpTokens: InMemoryOtpTokenRepository;
  let audit: InMemoryAuditLogRepository;
  let delivery: FakeOtpDelivery;
  let service: RegistrationService;
  let clock: FakeClock;

  const ctx = { ipAddress: '127.0.0.1', userAgent: 'jest' };

  beforeEach(() => {
    customers = new InMemoryCustomerRepository();
    clock = new FakeClock();
    otpTokens = new InMemoryOtpTokenRepository(() => clock.now());
    audit = new InMemoryAuditLogRepository();
    delivery = new FakeOtpDelivery();
    const otp = new OtpService(otpTokens, delivery, new FakeCrypto(), clock, buildTestConfig());
    service = new RegistrationService(customers, otp, new AuditService(audit));
  });

  it('creates a pending account and sends a registration OTP', async () => {
    const result = await service.register({
      phone: '081234567890',
      fullName: 'Budi',
      context: ctx,
    });

    expect(result.expiresInSeconds).toBe(300);
    expect(delivery.sent[0]?.purpose).toBe(OtpPurpose.REGISTRATION);
    const created = await customers.findByPhone('+6281234567890');
    expect(created?.status).toBe(CustomerStatus.PENDING_VERIFICATION);
    expect(created?.role).toBe(Role.CUSTOMER);
    expect(audit.actions()).toContain(AuditAction.REGISTER_REQUESTED);
    expect(otpTokens.rows.at(-1)?.requestIp).toBe('127.0.0.1');
  });

  // F-021: the statement waits on the code. Whoever types a number in has not proved it is theirs.
  it('keeps what the form said with the code it sent, and the last form filled in counts', async () => {
    await service.register({ phone: '081234567890', marketingConsent: true, context: ctx });
    expect(otpTokens.rows.at(-1)?.signupStatement).toEqual({
      source: 'registration',
      ageStatement: false, // an app that never asked
      marketing: true,
    });

    clock.advance(120); // past the resend cooldown
    await service.register({ phone: '081234567890', ageStatement: true, context: ctx });
    expect(otpTokens.rows.at(-1)?.signupStatement).toEqual({
      source: 'registration',
      ageStatement: true,
      marketing: false,
    });
  });

  // HD-8: where the customer came from, on the account's first row only.
  it('keeps both campaign codes on the new account, and a lone one as both', async () => {
    const create = jest.spyOn(customers, 'create');
    await service.register({
      phone: '081234567890',
      firstSource: 'pameran-bandung',
      lastSource: 'qr-depot-bdg01',
      context: ctx,
    });
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({ firstSource: 'pameran-bandung', lastSource: 'qr-depot-bdg01' }),
    );
    await service.register({ phone: '081234567891', lastSource: 'meta-iklan', context: ctx });
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({ firstSource: 'meta-iklan', lastSource: 'meta-iklan' }),
    );
    await service.register({ phone: '081234567892', firstSource: 'meta-iklan', context: ctx });
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({ firstSource: 'meta-iklan', lastSource: 'meta-iklan' }),
    );
    await service.register({ phone: '081234567893', context: ctx });
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({ firstSource: null, lastSource: null }),
    );
  });

  it('does not touch the first source when a pending signup tries again', async () => {
    await service.register({ phone: '081234567890', firstSource: 'pameran', context: ctx });
    const create = jest.spyOn(customers, 'create');
    const save = jest.spyOn(customers, 'save');
    clock.advance(61);
    await service.register({ phone: '081234567890', firstSource: 'meta-iklan', context: ctx });
    expect(create).not.toHaveBeenCalled();
    expect(JSON.stringify(save.mock.calls)).not.toContain('meta-iklan');
  });

  it('re-issues the OTP when the phone is still pending (idempotent)', async () => {
    await service.register({ phone: '081234567890', context: ctx });
    clock.advance(61); // past the resend cooldown
    await service.register({ phone: '081234567890', context: ctx });

    // Only one account exists despite two registration attempts.
    const rows = [...customers.rows.values()].filter((c) => c.phone === '+6281234567890');
    expect(rows).toHaveLength(1);
    expect(delivery.sent).toHaveLength(2);
  });

  /*
   * CA-3-38 — the ordinary path: somebody mistypes their name or email, never gets the
   * code, and fills the form in again correctly. The pending row was reused as-is, so they
   * were verified under the wrong details — and the email is a login identifier.
   */
  it('keeps the corrected name and email on a second attempt at a pending number', async () => {
    await service.register({
      phone: '081234567890',
      fullName: 'Budi Santso',
      email: 'budi@exmaple.com',
      context: ctx,
    });
    clock.advance(61);
    await service.register({
      phone: '081234567890',
      fullName: 'Budi Santoso',
      email: 'budi@example.com',
      context: ctx,
    });

    const rows = [...customers.rows.values()].filter((c) => c.phone === '+6281234567890');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.fullName).toBe('Budi Santoso');
    expect(rows[0]?.email).toBe('budi@example.com');
  });

  it('does not erase details a later attempt simply left blank', async () => {
    // Email is optional on the form. Somebody who gave it once and then re-submitted
    // without it has not asked for it to be deleted.
    await service.register({
      phone: '081234567890',
      fullName: 'Budi Santoso',
      email: 'budi@example.com',
      context: ctx,
    });
    clock.advance(61);
    await service.register({ phone: '081234567890', context: ctx });

    const rows = [...customers.rows.values()].filter((c) => c.phone === '+6281234567890');
    expect(rows[0]?.fullName).toBe('Budi Santoso');
    expect(rows[0]?.email).toBe('budi@example.com');
  });

  // F-022: "already registered" told anybody who asked whether a number is a customer.
  it('answers a number that has an account like a new one, and sends it a LOGIN code', async () => {
    const owner = makeCustomer({ phone: '+6281234567890', status: CustomerStatus.ACTIVE });
    customers.seed(owner);
    const form = { fullName: 'Orang Lain', email: 'lain@example.com', context: ctx };

    const known = await service.register({ phone: owner.phone, ...form });
    const fresh = await service.register({
      phone: '081234567891',
      ...form,
      email: 'baru@example.com',
    });

    expect({ ...known, phoneMasked: fresh.phoneMasked }).toEqual(fresh);
    expect(delivery.sent.map((m) => m.purpose)).toEqual([OtpPurpose.LOGIN, OtpPurpose.REGISTRATION]);
    // BR-001: still one account for the number, and nothing on it was rewritten by the form.
    const rows = [...customers.rows.values()].filter((c) => c.phone === owner.phone);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: owner.id, fullName: owner.fullName, email: owner.email });
    expect(audit.actions()).toContain(AuditAction.LOGIN_REQUESTED);
  });

  it('sends a staff number to the Ops app and a suspended one to support, with no code', async () => {
    customers.seed(makeCustomer({ phone: '+6281234567890', role: Role.KEPALA_DEPOT }));
    await expect(service.register({ phone: '081234567890', context: ctx })).rejects.toBeInstanceOf(
      StaffAccountError,
    );
    customers.seed(makeCustomer({ phone: '+6281234567891', status: CustomerStatus.SUSPENDED }));
    await expect(service.register({ phone: '081234567891', context: ctx })).rejects.toBeInstanceOf(
      AccountNotActiveError,
    );
    expect(delivery.sent).toHaveLength(0);
  });

  it('signs up without an email somebody else has verified, and does not say so (F-022)', async () => {
    customers.seed(
      makeCustomer({
        phone: '+6289999999999',
        email: 'taken@x.com',
        status: CustomerStatus.ACTIVE,
      }),
    );
    await expect(
      service.register({ phone: '081234567890', email: 'taken@x.com', context: ctx }),
    ).resolves.toMatchObject({ purpose: 'REGISTRATION' });
    expect((await customers.findByPhone('+6281234567890'))?.email).toBeNull();
    expect((await customers.findByPhone('+6289999999999'))?.email).toBe('taken@x.com');
  });

  it('a spare email does not tell whether a number is a customer (F-022)', async () => {
    customers.seed(makeCustomer({ phone: '+6281111111111', status: CustomerStatus.ACTIVE }));
    // The same two calls against a customer's number and against a new one end the same way.
    for (const [target, probe] of [
      ['081111111111', '081333333331'],
      ['081222222222', '081333333332'],
    ]) {
      await service.register({ phone: target, email: 'spare@x.com', context: ctx });
      await expect(
        service.register({ phone: probe, email: 'spare@x.com', context: ctx }),
      ).resolves.toMatchObject({ purpose: 'REGISTRATION' });
      expect((await customers.findByEmail('spare@x.com'))?.phone).toBe(`+62${probe.slice(1)}`);
    }
  });

  it('rejects an invalid phone number', async () => {
    await expect(service.register({ phone: '12345', context: ctx })).rejects.toBeInstanceOf(
      InvalidPhoneNumberError,
    );
  });
});
