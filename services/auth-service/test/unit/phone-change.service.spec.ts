import {
  CustomerNotFoundError,
  InvalidTotpCodeError,
  NoPendingPhoneChangeError,
  OldPhoneCodeInvalidError,
  OtpDailyLimitError,
  OtpDeliveryUnavailableError,
  OtpInvalidError,
  OtpMaxAttemptsError,
  PhoneAlreadyRegisteredError,
  PhoneChangeProofRequiredError,
  PhoneUnchangedError,
} from '../../src/domain/errors/auth.errors';
import { CustomerStatus } from '../../src/domain/customer/customer-status.enum';
import { Role } from '../../src/domain/customer/role.enum';
import { OtpPurpose } from '../../src/domain/otp/otp-purpose.enum';
import { AuditAction, AuditService } from '../../src/application/services/audit.service';
import { OtpService } from '../../src/application/services/otp.service';
import { PhoneChangeService } from '../../src/application/services/phone-change.service';
import { SessionService } from '../../src/application/services/session.service';
import {
  FakeAccessTokenSigner,
  FakeClock,
  FakeCrypto,
  FakeOtpDelivery,
  FakeSecurityPolicy,
  InMemoryAuditLogRepository,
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

/**
 * K1.4. The phone number is the login identity and the whole of it — there is no password,
 * so whoever receives the OTP on that number IS the account. It could not be changed
 * anywhere, and moving one on a single request is the same shape as stealing one. Every
 * case here is about one of those two facts.
 */
describe('PhoneChangeService', () => {
  const OLD = '+6281234567890';
  const NEW = '+6289876543210';
  const ctx = { ipAddress: '127.0.0.1', userAgent: 'jest' };

  let customers: InMemoryCustomerRepository;
  let otpTokens: InMemoryOtpTokenRepository;
  let audit: InMemoryAuditLogRepository;
  let delivery: FakeOtpDelivery;
  let notifications: FakeCustomerNotification;
  let refreshTokens: InMemoryRefreshTokenRepository;
  let sessions: SessionService;
  /** The authenticator, off unless a test says otherwise. TotpService itself is proven in totp.spec.ts. */
  let totp: { enrolled: jest.Mock; proveForPhoneChange: jest.Mock };
  let clock: FakeClock;
  let service: PhoneChangeService;
  let customerId: string;
  let hr: { setEmployeePhone: jest.Mock };

  beforeEach(async () => {
    customers = new InMemoryCustomerRepository();
    clock = new FakeClock();
    otpTokens = new InMemoryOtpTokenRepository(() => clock.now());
    totp = { enrolled: jest.fn(async () => false), proveForPhoneChange: jest.fn(async () => undefined) };
    audit = new InMemoryAuditLogRepository();
    delivery = new FakeOtpDelivery();
    notifications = new FakeCustomerNotification();
    const crypto = new FakeCrypto();
    // A code of its own each time: with one fixed code, the new number's would pass for the old one's.
    let seq = 100_000;
    crypto.generateNumericCode = () => String(++seq);
    const config = buildTestConfig({
      REVIEWER_PHONE: '+6281999000111',
      REVIEWER_OTP_CODE: '424242',
      REVIEWER_OTP_EXPIRES_AT: '2099-01-01T00:00:00Z',
      OTP_DAILY_MAX_PER_NUMBER: '30',
      OTP_DAILY_MAX_PER_NUMBER_IP: '30',
    });
    hr = { setEmployeePhone: jest.fn(async () => undefined) };
    const otp = new OtpService(otpTokens, delivery, crypto, clock, config);
    refreshTokens = new InMemoryRefreshTokenRepository();
    sessions = new SessionService(
      refreshTokens,
      customers,
      new FakeAccessTokenSigner(),
      crypto,
      clock,
      new FakeSecurityPolicy(),
      config,
      new AuditService(audit),
    );
    service = new PhoneChangeService(
      customers,
      otpTokens,
      notifications as never,
      otp,
      sessions,
      new AuditService(audit),
      totp as never,
      hr as never,
    );

    const saved = await customers.save(makeCustomer({ phone: OLD, fullName: 'Budi' }));
    customerId = saved.id;
  });

  const codeFor = (purpose: OtpPurpose) => delivery.sent.filter((s) => s.purpose === purpose).at(-1)!.code;

  /** Runs the request step and hands back both codes as they were delivered. */
  async function requestChange(to = NEW): Promise<{ code: string; oldCode: string }> {
    await service.request(customerId, to, ctx);
    return { code: codeFor(OtpPurpose.PHONE_CHANGE), oldCode: codeFor(OtpPurpose.PHONE_CHANGE_OLD) };
  }

  describe('request', () => {
    it('sends one code to the NEW number and another to the number on the account (F-002)', async () => {
      const answer = await service.request(customerId, NEW, ctx);

      expect(delivery.sent.map((s) => [s.phone, s.purpose])).toEqual([
        [OLD, OtpPurpose.PHONE_CHANGE_OLD],
        [NEW, OtpPurpose.PHONE_CHANGE],
      ]);
      expect(answer).toMatchObject({
        phoneMasked: OtpService.maskPhone(NEW),
        oldPhoneMasked: OtpService.maskPhone(OLD),
        oldCodeSent: true,
        appCodeAccepted: false,
      });
    });

    it('sends nothing to the new number when the old one cannot be reached: it could not be finished', async () => {
      delivery.shouldFail = true;
      await expect(service.request(customerId, NEW, ctx)).rejects.toBeInstanceOf(OtpDeliveryUnavailableError);
      expect(await otpTokens.findActive(customerId, OtpPurpose.PHONE_CHANGE)).toBeNull();
    });

    it('goes on without the old number for somebody with an authenticator', async () => {
      totp.enrolled.mockResolvedValue(true);
      const send = delivery.send.bind(delivery);
      delivery.send = async (message) => {
        delivery.shouldFail = message.phone === OLD;
        return send(message);
      };
      await expect(service.request(customerId, NEW, ctx)).resolves.toMatchObject({
        appCodeAccepted: true,
        oldCodeSent: false,
      });
      expect(delivery.sent.map((s) => s.phone)).toEqual([NEW]);
    });

    it('lets a mistyped new number be corrected at once, without a second SMS to the old one', async () => {
      const send = delivery.send.bind(delivery);
      delivery.send = async (message) => {
        delivery.shouldFail = message.phone === '+6281000000000';
        return send(message);
      };
      await expect(service.request(customerId, '+6281000000000', ctx)).rejects.toBeInstanceOf(OtpDeliveryUnavailableError);
      const codes = await requestChange();
      expect(delivery.sent.map((s) => s.phone)).toEqual([OLD, NEW]);
      await expect(service.confirm(customerId, codes, ctx)).resolves.toMatchObject({ phone: NEW });
    });

    it('records where the code went, because confirm has to read it back', async () => {
      await service.request(customerId, NEW, ctx);

      const pending = await otpTokens.findActive(customerId, OtpPurpose.PHONE_CHANGE);
      expect(pending?.targetPhone).toBe(NEW);
      expect(pending?.requestIp).toBe('127.0.0.1');
    });

    it('changes nothing about the account yet', async () => {
      await service.request(customerId, NEW, ctx);

      expect((await customers.findById(customerId))!.phone).toBe(OLD);
    });

    it('leaves an audit row with the destination MASKED', async () => {
      await service.request(customerId, NEW, ctx);

      const row = audit.entries.find((r) => r.action === AuditAction.PHONE_CHANGE_REQUESTED);
      expect(row).toBeDefined();
      expect(row!.metadata).toEqual({ newPhone: OtpService.maskPhone(NEW) });
      // The number itself must not be in the trail: this table is read by staff.
      expect(JSON.stringify(row!.metadata)).not.toContain(NEW);
    });

    it('does not say whether the number belongs to somebody (F-022)', async () => {
      await customers.save(makeCustomer({ phone: NEW }));

      const other = await customers.save(makeCustomer({ phone: '+6281300000098' }));

      const taken = await service.request(customerId, NEW, ctx);
      const free = await service.request(other.id, '+6281300000099', ctx);

      expect(Object.keys(taken)).toEqual(Object.keys(free));
      expect(taken.purpose).toBe(free.purpose);
      expect(delivery.sent.map((s) => s.phone)).toEqual([OLD, NEW, '+6281300000098', '+6281300000099']);
    });

    // Every request makes five new guesses, so the limit has to hold across requests.
    it('stops after ten guesses in a day, and starts again the next day', async () => {
      for (let round = 0; round < 2; round++) {
        const { code } = await requestChange();
        for (let i = 0; i < 5; i++) {
          await expect(service.confirm(customerId, { code, oldCode: '000000' }, ctx)).rejects.toThrow();
        }
        clock.advance(61);
      }
      const sent = delivery.sent.length;
      // A code asked for before the tenth guess is no way past it either.
      await otpTokens.create({ customerId, purpose: OtpPurpose.PHONE_CHANGE, codeHash: 'hashed:111111', targetPhone: NEW, expiresAt: new Date(clock.now().getTime() + 60_000) });
      await expect(service.confirm(customerId, { code: '111111', appCode: '222222' }, ctx)).rejects.toBeInstanceOf(OtpDailyLimitError);
      expect(totp.proveForPhoneChange).not.toHaveBeenCalled();
      await expect(service.request(customerId, NEW, ctx)).rejects.toBeInstanceOf(OtpDailyLimitError);
      expect(delivery.sent).toHaveLength(sent);

      clock.advance(24 * 60 * 60);
      await expect(service.confirm(customerId, await requestChange(), ctx)).resolves.toMatchObject({ phone: NEW });
    });

    it('sends one number at most five codes a day, over all accounts', async () => {
      for (let i = 0; i < 6; i++) {
        const other = await customers.save(makeCustomer({ phone: `+628130000020${i}` }));
        const asked = service.request(other.id, NEW, ctx);
        if (i < 5) await asked;
        else await expect(asked).rejects.toBeInstanceOf(OtpDailyLimitError);
      }
      expect(delivery.sent.filter((s) => s.phone === NEW)).toHaveLength(5);
    });

    it("refuses the store reviewer's account, whose code is public", async () => {
      const demo = await customers.save(makeCustomer({ phone: '+6281999000111' }));
      await expect(service.request(demo.id, NEW, ctx)).rejects.toThrow(/akun contoh/);
      expect(delivery.sent).toHaveLength(0);
    });

    it('refuses a suspended account at both steps', async () => {
      const codes = await requestChange();
      customers.rows.set(customerId, { ...customers.rows.get(customerId)!, status: CustomerStatus.SUSPENDED });
      await expect(service.confirm(customerId, codes, ctx)).rejects.toThrow();
      await expect(service.request(customerId, NEW, ctx)).rejects.toThrow();
      expect((await customers.findById(customerId))!.phone).toBe(OLD);
    });

    it('refuses the number the account already has', async () => {
      await expect(service.request(customerId, OLD, ctx)).rejects.toBeInstanceOf(
        PhoneUnchangedError,
      );
      expect(delivery.sent).toHaveLength(0);
    });
  });

  describe('confirm', () => {
    it('moves the account onto the number the code was delivered to', async () => {
      const code = await requestChange();

      const profile = await service.confirm(customerId, code, ctx);

      expect(profile.phone).toBe(NEW);
      expect((await customers.findById(customerId))!.phone).toBe(NEW);
    });

    /*
     * The safety property this whole design exists for. A code proves control of wherever
     * it was DELIVERED; if the destination came from the request body, one proof could
     * move the account somewhere else entirely. The confirm DTO carries no phone at all,
     * and this is the case that says the service does not read one either.
     */
    it('ignores any number the caller might supply and uses the stored destination', async () => {
      const code = await requestChange(NEW);

      // Whatever a caller sends, the only input this method takes is the codes.
      const profile = await service.confirm(customerId, code, ctx);

      expect(profile.phone).toBe(NEW);
    });

    it('refuses a wrong code and leaves the number alone', async () => {
      const { oldCode } = await requestChange();

      await expect(service.confirm(customerId, { code: '000000', oldCode }, ctx)).rejects.toBeInstanceOf(
        OtpInvalidError,
      );
      expect((await customers.findById(customerId))!.phone).toBe(OLD);
      expect(audit.entries.some((r) => r.action === AuditAction.OTP_FAILED)).toBe(true);
    });

    it.each([Role.DIREKTUR, Role.HEAD_OFFICE, Role.FINANCE, Role.SUPER_ADMIN, Role.CUSTOMER])(
      'F-002: refuses a %s without proof from the old number, and spends nothing',
      async (role) => {
        const person = await customers.save(makeCustomer({ phone: '+6281222222222', role }));
        await service.request(person.id, NEW, ctx);
        const code = codeFor(OtpPurpose.PHONE_CHANGE);

        await expect(service.confirm(person.id, { code }, ctx)).rejects.toBeInstanceOf(PhoneChangeProofRequiredError);
        await expect(service.confirm(person.id, { code, oldCode: '000000' }, ctx)).rejects.toBeInstanceOf(OldPhoneCodeInvalidError);
        // The code to the new number is no proof of the old one.
        await expect(service.confirm(person.id, { code, oldCode: code }, ctx)).rejects.toBeInstanceOf(OldPhoneCodeInvalidError);
        expect((await customers.findById(person.id))!.phone).toBe('+6281222222222');

        // ...and a typo costs a try, not the codes.
        const oldCode = codeFor(OtpPurpose.PHONE_CHANGE_OLD);
        await expect(service.confirm(person.id, { code: '000000', oldCode }, ctx)).rejects.toBeInstanceOf(OtpInvalidError);
        await expect(service.confirm(person.id, { code, oldCode }, ctx)).resolves.toMatchObject({ phone: NEW });
      },
    );

    it('says which code has expired', async () => {
      const codes = await requestChange();
      const pending = (await otpTokens.findActive(customerId, OtpPurpose.PHONE_CHANGE_OLD))!;
      otpTokens.rows.find((r) => r.id === pending.id)!.expiresAt = new Date(0);
      await expect(service.confirm(customerId, codes, ctx)).rejects.toBeInstanceOf(OldPhoneCodeInvalidError);
    });

    it('ends the change after five guesses at the old code, and asks for new codes', async () => {
      const { code, oldCode } = await requestChange();
      const guess = () => service.confirm(customerId, { code, oldCode: '000000' }, ctx);
      for (let i = 0; i < 4; i++) await expect(guess()).rejects.toBeInstanceOf(OldPhoneCodeInvalidError);
      await expect(guess()).rejects.toBeInstanceOf(OtpMaxAttemptsError);
      // The right codes come too late now.
      await expect(service.confirm(customerId, { code, oldCode }, ctx)).rejects.toBeInstanceOf(OtpMaxAttemptsError);
      expect((await customers.findById(customerId))!.phone).toBe(OLD);

      clock.advance(61);
      await expect(service.confirm(customerId, await requestChange(), ctx)).resolves.toMatchObject({ phone: NEW });
    });

    // HR moved the number off a lost phone; its finder still has the code that phone got.
    it('refuses an old code that went to a number the account no longer has', async () => {
      const codes = await requestChange();
      customers.rows.set(customerId, { ...customers.rows.get(customerId)!, phone: '+6281300000003' });
      await expect(service.confirm(customerId, codes, ctx)).rejects.toBeInstanceOf(OldPhoneCodeInvalidError);
      expect((await customers.findById(customerId))!.phone).toBe('+6281300000003');
    });

    it('writes nothing but the number, and gives way to a move made while the codes were checked', async () => {
      const codes = await requestChange();
      jest.spyOn(customers, 'findByPhone').mockImplementationOnce(async () => {
        customers.rows.set(customerId, { ...customers.rows.get(customerId)!, phone: '+6281300000004' });
        return null;
      });
      await expect(service.confirm(customerId, codes, ctx)).rejects.toBeInstanceOf(NoPendingPhoneChangeError);
      expect((await customers.findById(customerId))!.phone).toBe('+6281300000004');
    });

    it("carries an employee's new number to HR, and does not wait for HR to be up", async () => {
      await service.confirm(customerId, await requestChange(), ctx);
      expect(hr.setEmployeePhone).not.toHaveBeenCalled();

      const staff = await customers.save(makeCustomer({ phone: '+6281222222222', role: Role.STAFF_DEPOT }));
      const move = async (to: string) => {
        await service.request(staff.id, to, ctx);
        return service.confirm(staff.id, { code: codeFor(OtpPurpose.PHONE_CHANGE), oldCode: codeFor(OtpPurpose.PHONE_CHANGE_OLD) }, ctx);
      };
      await move('+6281300000005');
      expect(hr.setEmployeePhone).toHaveBeenCalledWith(staff.id, '+6281300000005');

      clock.advance(61);
      hr.setEmployeePhone.mockRejectedValueOnce(new Error('hr down'));
      await expect(move('+6281300000006')).resolves.toMatchObject({ phone: '+6281300000006' });
    });

    it('lets one of two simultaneous confirms through', async () => {
      const codes = await requestChange();
      const results = await Promise.allSettled([1, 2, 3].map(() => service.confirm(customerId, codes, ctx)));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(audit.entries.filter((r) => r.action === AuditAction.PHONE_CHANGED)).toHaveLength(1);
    });

    it('moves to the number the checked code went to, when another request came in between', async () => {
      const codes = await requestChange();
      const stale = { ...(await otpTokens.findActive(customerId, OtpPurpose.PHONE_CHANGE))!, targetPhone: '+6281300000001' };
      jest.spyOn(otpTokens, 'findActive').mockResolvedValueOnce(stale);
      await expect(service.confirm(customerId, codes, ctx)).resolves.toMatchObject({ phone: NEW });
    });

    it('takes the authenticator instead of the old number, and keeps the SMS code when that is wrong', async () => {
      const { code } = await requestChange();
      totp.proveForPhoneChange.mockRejectedValueOnce(new InvalidTotpCodeError());
      await expect(service.confirm(customerId, { code, appCode: '111111' }, ctx)).rejects.toBeInstanceOf(InvalidTotpCodeError);
      await expect(service.confirm(customerId, { code, appCode: '222222' }, ctx)).resolves.toMatchObject({ phone: NEW });
      expect(totp.proveForPhoneChange).toHaveBeenLastCalledWith(customerId, '222222', ctx);
    });

    it('says plainly that nothing was requested rather than "wrong code"', async () => {
      // The caller is already authenticated as this account, so there is nothing to hide —
      // and "wrong code" would leave somebody retyping a code that could never work.
      await expect(service.confirm(customerId, { code: '123456', oldCode: '123456' }, ctx)).rejects.toBeInstanceOf(
        NoPendingPhoneChangeError,
      );
    });

    it('cannot be spent twice', async () => {
      const code = await requestChange();
      await service.confirm(customerId, code, ctx);

      await expect(service.confirm(customerId, code, ctx)).rejects.toBeInstanceOf(
        NoPendingPhoneChangeError,
      );
    });

    it('refuses when somebody registered that number during the window', async () => {
      const code = await requestChange();
      // The gap between request and confirm is minutes long, and a registration fits in it.
      await customers.save(makeCustomer({ phone: NEW }));

      await expect(service.confirm(customerId, code, ctx)).rejects.toBeInstanceOf(
        PhoneAlreadyRegisteredError,
      );
      expect((await customers.findById(customerId))!.phone).toBe(OLD);
    });

    it('signs every session out, including the one that asked', async () => {
      const customer = (await customers.findById(customerId))!;
      await sessions.issueForCustomer(customer, ctx);
      await sessions.issueForCustomer(customer, ctx);
      expect(await sessions.listActive(customerId)).toHaveLength(2);

      const code = await requestChange();
      await service.confirm(customerId, code, ctx);

      expect(await sessions.listActive(customerId)).toHaveLength(0);
    });

    it('leaves a notice in the account, naming the number it went to', async () => {
      const code = await requestChange();

      await service.confirm(customerId, code, ctx);

      expect(notifications.phoneChanges).toEqual([
        { oldPhone: OLD, newPhoneMasked: OtpService.maskPhone(NEW), name: 'Budi', customerId },
      ]);
    });

    it('records that an authenticator stood in for the old number', async () => {
      const { code } = await requestChange();
      await service.confirm(customerId, { code, appCode: '222222' }, ctx);
      expect(audit.entries.find((r) => r.action === AuditAction.PHONE_CHANGED)!.metadata).toMatchObject({ proof: 'authenticator' });
    });

    it('records the change with BOTH numbers masked', async () => {
      const code = await requestChange();

      await service.confirm(customerId, code, ctx);

      const row = audit.entries.find((r) => r.action === AuditAction.PHONE_CHANGED);
      expect(row!.metadata).toEqual({
        from: OtpService.maskPhone(OLD),
        to: OtpService.maskPhone(NEW),
        proof: 'old-number',
      });
    });
  });

  describe('an account that is not there', () => {
    // Reachable in one real way: a session outliving a PDP deletion, whose account row is
    // gone while the token in the caller's hand still parses.
    it('refuses the request', async () => {
      await expect(service.request('missing', NEW, ctx)).rejects.toBeInstanceOf(
        CustomerNotFoundError,
      );
    });

    it('refuses the confirm', async () => {
      await expect(service.confirm('missing', { code: '123456' }, ctx)).rejects.toBeInstanceOf(
        CustomerNotFoundError,
      );
    });
  });

  describe('the warning is best-effort, the change is not', () => {
    it('still moves the number when the warning cannot be delivered', async () => {
      const code = await requestChange();
      notifications.sendPhoneChanged = async () => {
        throw new Error('crm down');
      };

      await expect(service.confirm(customerId, code, ctx)).resolves.toMatchObject({ phone: NEW });
      expect((await customers.findById(customerId))!.phone).toBe(NEW);
    });

    it('addresses an account with no name on it without saying "undefined"', async () => {
      const nameless = await customers.save(
        makeCustomer({ phone: '+6281111111111', fullName: null }),
      );
      await service.request(nameless.id, NEW, ctx);

      await service.confirm(
        nameless.id,
        { code: codeFor(OtpPurpose.PHONE_CHANGE), oldCode: codeFor(OtpPurpose.PHONE_CHANGE_OLD) },
        ctx,
      );

      expect(notifications.phoneChanges[0]!.name).toBe('Pelanggan');
    });
  });
});
