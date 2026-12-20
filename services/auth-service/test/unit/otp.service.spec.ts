import { Customer } from '../../src/domain/customer/customer.entity';
import { CustomerStatus } from '../../src/domain/customer/customer-status.enum';
import { Role } from '../../src/domain/customer/role.enum';
import { OtpPurpose } from '../../src/domain/otp/otp-purpose.enum';
import {
  OtpDailyLimitError,
  OtpDeliveryUnavailableError,
  OtpExpiredError,
  OtpInvalidError,
  OtpMaxAttemptsError,
  OtpResendCooldownError,
} from '../../src/domain/errors/auth.errors';
import { OtpService } from '../../src/application/services/otp.service';
import {
  FakeClock,
  FakeCrypto,
  FakeOtpDelivery,
  InMemoryOtpTokenRepository,
  InMemoryRefreshTokenRepository,
  buildTestConfig,
} from '../support/fakes';

const activeCustomer = (phone = '+6281234567890'): Customer =>
  Customer.fromPersistence({
    id: 'cust-1',
    phone,
    email: null,
    fullName: null,
    role: Role.CUSTOMER,
    status: CustomerStatus.ACTIVE,
    googleSub: null,
    avatarUrl: null,
    assignedDepotId: null,
    vehicleType: null,
    plateNumber: null,
    phoneVerifiedAt: new Date(),
    lastLoginAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

describe('OtpService', () => {
  let otpRepo: InMemoryOtpTokenRepository;
  let delivery: FakeOtpDelivery;
  let crypto: FakeCrypto;
  let clock: FakeClock;
  let service: OtpService;

  beforeEach(() => {
    delivery = new FakeOtpDelivery();
    crypto = new FakeCrypto();
    clock = new FakeClock();
    otpRepo = new InMemoryOtpTokenRepository(() => clock.now());
    service = new OtpService(otpRepo, delivery, crypto, clock, buildTestConfig());
  });

  /**
   * J6. A Play reviewer cannot receive an Indonesian SMS, so one nominated number gets a
   * code that does not change. What these prove is mostly what it does NOT do: it does not
   * exist unless both values are set, it does not touch any other number, and it does not
   * shorten the verify path by a single step.
   */
  describe('reviewer access', () => {
    const REVIEWER = '+6281111111111';
    const withReviewer = (overrides: Record<string, string> = {}) =>
      new OtpService(
        otpRepo,
        delivery,
        crypto,
        clock,
        buildTestConfig({
          REVIEWER_PHONE: REVIEWER,
          REVIEWER_OTP_CODE: '424242',
          // AUTH-8: the feature is dated now; unset is off.
          REVIEWER_OTP_EXPIRES_AT: '2099-01-01T00:00:00.000Z',
          ...overrides,
        }),
      );

    const reviewerCustomer = (): Customer => activeCustomer(REVIEWER);

    it('gives the nominated number the fixed code', async () => {
      await withReviewer().issue(reviewerCustomer(), OtpPurpose.LOGIN);

      expect(otpRepo.rows[0].codeHash).toBe('hashed:424242');
    });

    it('leaves every other number on a random code', async () => {
      await withReviewer().issue(activeCustomer(), OtpPurpose.LOGIN);

      expect(delivery.lastCode).toBe('123456');
    });

    it('does nothing at all when the pair is not configured', async () => {
      await service.issue(reviewerCustomer(), OtpPurpose.LOGIN);

      expect(delivery.lastCode).toBe('123456');
    });

    // Two binaries, two demo accounts: the customer app needs a CUSTOMER, Ops needs a
    // staff role, and one phone holds one role. A single slot would force the two Play
    // reviews to run one after the other.
    it('gives every nominated number the same fixed code', async () => {
      const second = '+6282222222222';
      const many = withReviewer({ REVIEWER_PHONE: `${REVIEWER}, ${second}` });

      // The fake repo keys challenges by customer id and every helper customer shares one,
      // so clear between issues or the resend cooldown answers instead of the code path.
      await many.issue(reviewerCustomer(), OtpPurpose.LOGIN);
      expect(otpRepo.rows[0].codeHash).toBe('hashed:424242');

      otpRepo.rows.length = 0;
      await many.issue(activeCustomer(second), OtpPurpose.LOGIN);
      expect(otpRepo.rows[0].codeHash).toBe('hashed:424242');

      otpRepo.rows.length = 0;
      await many.issue(activeCustomer(), OtpPurpose.LOGIN);
      expect(delivery.lastCode).toBe('123456');
    });

    /*
     * AUTH-8. A predictable credential for named numbers is a deliberate trade for app
     * review; what made it a finding is that it had no end. The env pair is set once for a
     * review that lasts days and survives every deploy until somebody remembers a variable
     * nobody looks at.
     */
    it('stops honouring the fixed code once the review window has passed', async () => {
      const expired = withReviewer({ REVIEWER_OTP_EXPIRES_AT: '2020-01-01T00:00:00.000Z' });
      await expired.issue(reviewerCustomer(), OtpPurpose.LOGIN);

      expect(otpRepo.rows[0].codeHash).toBe('hashed:123456');
      // And the SMS comes back with it: the number is an ordinary number again.
      expect(delivery.sent).toHaveLength(1);
    });

    it('treats a missing or unparseable expiry as the feature being off', async () => {
      for (const REVIEWER_OTP_EXPIRES_AT of ['', 'segera']) {
        otpRepo.rows.length = 0;
        await withReviewer({ REVIEWER_OTP_EXPIRES_AT }).issue(reviewerCustomer(), OtpPurpose.LOGIN);
        expect(otpRepo.rows[0].codeHash).toBe('hashed:123456');
      }
    });

    // The reviewer already knows the code, so sending it costs an SMS and rings a phone
    // that may belong to somebody who never asked — the demo numbers are not always SIMs
    // the company holds. The challenge itself is still created and still verified.
    it('sends no SMS to a nominated number, but still records the challenge', async () => {
      await withReviewer().issue(reviewerCustomer(), OtpPurpose.LOGIN);

      expect(delivery.sent).toHaveLength(0);
      expect(otpRepo.rows[0].codeHash).toBe('hashed:424242');
    });

    it('still delivers to every other number', async () => {
      await withReviewer().issue(activeCustomer(), OtpPurpose.LOGIN);

      expect(delivery.sent).toHaveLength(1);
    });

    it('ignores blank entries rather than matching an empty phone', async () => {
      await withReviewer({ REVIEWER_PHONE: `${REVIEWER},,` }).issue(
        activeCustomer(''),
        OtpPurpose.LOGIN,
      );

      expect(delivery.lastCode).toBe('123456');
    });

    it('does nothing when only one half is set', async () => {
      await withReviewer({ REVIEWER_OTP_CODE: '' }).issue(reviewerCustomer(), OtpPurpose.LOGIN);
      expect(delivery.lastCode).toBe('123456');

      delivery.sent.length = 0;
      otpRepo.rows.length = 0;
      await withReviewer({ REVIEWER_PHONE: '' }).issue(reviewerCustomer(), OtpPurpose.LOGIN);
      expect(delivery.lastCode).toBe('123456');
    });

    it('still expires, still consumes, still counts attempts — the code is fixed, not privileged', async () => {
      const reviewer = withReviewer();
      const customer = reviewerCustomer();
      await reviewer.issue(customer, OtpPurpose.LOGIN);

      // A wrong guess is still a wrong guess.
      await expect(reviewer.verify(customer, OtpPurpose.LOGIN, '000000')).rejects.toBeInstanceOf(
        OtpInvalidError,
      );
      // The right one works once...
      await reviewer.verify(customer, OtpPurpose.LOGIN, '424242');
      // ...and not twice: the challenge is consumed like any other. Consumed is NOT
      // expired (E6 split those) — there is no live challenge left to have a deadline.
      await expect(reviewer.verify(customer, OtpPurpose.LOGIN, '424242')).rejects.toBeInstanceOf(
        OtpInvalidError,
      );
    });

    it('expires on the same clock as everyone else', async () => {
      const reviewer = withReviewer();
      const customer = reviewerCustomer();
      await reviewer.issue(customer, OtpPurpose.LOGIN);

      clock.advance(301);

      await expect(reviewer.verify(customer, OtpPurpose.LOGIN, '424242')).rejects.toBeInstanceOf(
        OtpExpiredError,
      );
    });
  });

  it('issues a code, stores it hashed, and delivers it masked', async () => {
    const result = await service.issue(activeCustomer(), OtpPurpose.REGISTRATION);

    expect(delivery.sent).toHaveLength(1);
    expect(delivery.lastCode).toBe('123456');
    expect(otpRepo.rows[0].codeHash).toBe('hashed:123456');
    expect(result.expiresInSeconds).toBe(300);
    expect(result.phoneMasked).toBe('+6281******890');
  });

  it('refuses a resend that slipped past the early check but lost the locked insert', async () => {
    await service.issue(activeCustomer(), OtpPurpose.LOGIN);
    clock.advance(30);
    // The advisory pre-check saw nothing (a parallel request had not committed yet) ...
    jest.spyOn(otpRepo, 'findActive').mockResolvedValueOnce(null);
    // ... the locked insert is what finds the code that parallel request stored.
    await expect(service.issue(activeCustomer(), OtpPurpose.LOGIN)).rejects.toBeInstanceOf(
      OtpResendCooldownError,
    );
    expect(delivery.sent).toHaveLength(1);
  });

  it('enforces the resend cooldown', async () => {
    await service.issue(activeCustomer(), OtpPurpose.LOGIN);
    clock.advance(30); // less than the 60s cooldown
    await expect(service.issue(activeCustomer(), OtpPurpose.LOGIN)).rejects.toBeInstanceOf(
      OtpResendCooldownError,
    );
  });

  it('re-issues after the cooldown elapses and invalidates the old code', async () => {
    await service.issue(activeCustomer(), OtpPurpose.LOGIN);
    clock.advance(61);
    await service.issue(activeCustomer(), OtpPurpose.LOGIN);

    const active = otpRepo.rows.filter((r) => !r.consumedAt);
    expect(active).toHaveLength(1);
    expect(delivery.sent).toHaveLength(2);
  });

  it('verifies a correct code and consumes the challenge', async () => {
    const customer = activeCustomer();
    await service.issue(customer, OtpPurpose.REGISTRATION);

    await expect(
      service.verify(customer, OtpPurpose.REGISTRATION, '123456'),
    ).resolves.toBeUndefined();
    expect(otpRepo.rows[0].consumedAt).not.toBeNull();
  });

  it('a correct code is single-use even when two requests carry it at once', async () => {
    const customer = activeCustomer();
    await service.issue(customer, OtpPurpose.REGISTRATION);
    const real = otpRepo.markConsumed.bind(otpRepo);
    // The OTHER request burns the code between this one's read and its claim.
    jest.spyOn(otpRepo, 'markConsumed').mockImplementationOnce(async (id, at) => {
      await real(id, at);
      return real(id, at);
    });

    await expect(service.verify(customer, OtpPurpose.REGISTRATION, '123456')).rejects.toBeInstanceOf(
      OtpInvalidError,
    );
  });

  it('rejects a wrong code and increments the attempt counter', async () => {
    const customer = activeCustomer();
    await service.issue(customer, OtpPurpose.REGISTRATION);

    await expect(
      service.verify(customer, OtpPurpose.REGISTRATION, '000000'),
    ).rejects.toBeInstanceOf(OtpInvalidError);
    expect(otpRepo.rows[0].attempts).toBe(1);
  });

  it('locks the challenge after the maximum attempts', async () => {
    const customer = activeCustomer();
    await service.issue(customer, OtpPurpose.REGISTRATION);

    for (let i = 0; i < 4; i += 1) {
      await expect(
        service.verify(customer, OtpPurpose.REGISTRATION, '000000'),
      ).rejects.toBeInstanceOf(OtpInvalidError);
    }
    // 5th wrong attempt reaches the max and reports the lock.
    await expect(
      service.verify(customer, OtpPurpose.REGISTRATION, '000000'),
    ).rejects.toBeInstanceOf(OtpMaxAttemptsError);
    // Even a correct code is now rejected.
    await expect(
      service.verify(customer, OtpPurpose.REGISTRATION, '123456'),
    ).rejects.toBeInstanceOf(OtpMaxAttemptsError);
  });

  // B-4: the limit has to hold for guesses, not for rounds of guesses. Ten requests that
  // arrive together used to all read attempts=0, all pass the check, and all reach the
  // (deliberately slow) hash compare — five free guesses on a six-digit login code.
  it('does not hand out more guesses than the limit when the requests arrive together', async () => {
    const customer = activeCustomer();
    await service.issue(customer, OtpPurpose.LOGIN);
    const compare = jest.spyOn(crypto, 'verifySecret');

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => service.verify(customer, OtpPurpose.LOGIN, '000000')),
    );

    expect(compare).toHaveBeenCalledTimes(5); // OTP_MAX_ATTEMPTS, not 10
    expect(otpRepo.rows[0].attempts).toBe(5);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
  });

  // E6: expiry used to answer with OtpInvalidError, so "wrong code" and "too late"
  // arrived under one code and the screen could not tell the customer which.
  it('rejects an expired code', async () => {
    const customer = activeCustomer();
    await service.issue(customer, OtpPurpose.LOGIN);
    clock.advance(301);
    await expect(service.verify(customer, OtpPurpose.LOGIN, '123456')).rejects.toBeInstanceOf(
      OtpExpiredError,
    );
  });

  it('rejects verification when no challenge exists', async () => {
    await expect(
      service.verify(activeCustomer(), OtpPurpose.LOGIN, '123456'),
    ).rejects.toBeInstanceOf(OtpInvalidError);
  });
  /*
   * Found at runtime: with `OTP_DELIVERY_CHANNEL=sms` and the SMS gateway unreachable,
   * `POST /auth/register` came back as a bare 500 — `TypeError: fetch failed` straight out of
   * the adapter, through AllExceptionsFilter, onto a signup screen that could only say
   * "terjadi kesalahan". The challenge row is already written by then, so the honest answer is
   * "could not send it, try again", not "something broke".
   */
  describe('OtpService — the SMS gateway is down', () => {
    it('refuses with a service-unavailable the caller can act on, not a 500', async () => {
      delivery.shouldFail = true;
      await expect(service.issue(activeCustomer(), OtpPurpose.LOGIN)).rejects.toBeInstanceOf(
        OtpDeliveryUnavailableError,
      );
    });

    it('still stores the challenge, so a retry is a fresh code and not a dead end', async () => {
      delivery.shouldFail = true;
      await expect(service.issue(activeCustomer(), OtpPurpose.LOGIN)).rejects.toBeInstanceOf(
        OtpDeliveryUnavailableError,
      );
      expect(otpRepo.rows).toHaveLength(1);
    });
  });
});

/**
 * Fase E — what the client could not know.
 *
 * E4 the resend cooldown was a number the client held a second copy of, and the two
 *    copies disagreed (30 against 60), so the first honest resend was always refused.
 *    A challenge now states the rule it was issued under.
 * E6 "invalid" and "expired" shared one code, so the screen could not tell a customer
 *    which of the two happened without reading English prose.
 */
describe('OtpService · Fase E', () => {
  let otpRepo: InMemoryOtpTokenRepository;
  let delivery: FakeOtpDelivery;
  let crypto: FakeCrypto;
  let clock: FakeClock;
  let service: OtpService;

  beforeEach(() => {
    delivery = new FakeOtpDelivery();
    crypto = new FakeCrypto();
    clock = new FakeClock();
    otpRepo = new InMemoryOtpTokenRepository(() => clock.now());
    service = new OtpService(otpRepo, delivery, crypto, clock, buildTestConfig());
  });

  it('E4 · states the cooldown it will enforce on the challenge it issues', async () => {
    const result = await service.issue(activeCustomer(), OtpPurpose.LOGIN);
    expect(result.resendCooldownSeconds).toBe(buildTestConfig().otpPolicy.resendCooldownSeconds);
  });

  it('E4 · the number it states is the number it actually refuses on', async () => {
    // The SAME customer throughout: a cooldown is per account, so a fresh fixture on each
    // call would make this pass without testing anything.
    const customer = activeCustomer();
    const { resendCooldownSeconds } = await service.issue(customer, OtpPurpose.LOGIN);

    clock.advance(resendCooldownSeconds - 1);
    await expect(service.issue(customer, OtpPurpose.LOGIN)).rejects.toBeInstanceOf(
      OtpResendCooldownError,
    );

    clock.advance(1);
    await expect(service.issue(customer, OtpPurpose.LOGIN)).resolves.toBeDefined();
  });

  it('E6 · an expired code is a different code from a wrong one', async () => {
    const customer = activeCustomer();
    await service.issue(customer, OtpPurpose.LOGIN);
    clock.advance(buildTestConfig().otpPolicy.ttlSeconds + 1);

    await expect(
      service.verify(customer, OtpPurpose.LOGIN, delivery.lastCode ?? '000000'),
    ).rejects.toMatchObject({ code: 'AUTH_OTP_EXPIRED' });
  });

  it('E6 · a wrong code is still AUTH_OTP_INVALID', async () => {
    const customer = activeCustomer();
    await service.issue(customer, OtpPurpose.LOGIN);

    await expect(service.verify(customer, OtpPurpose.LOGIN, '999999')).rejects.toMatchObject({
      code: 'AUTH_OTP_INVALID',
    });
  });

  /*
   * The 60-second resend cooldown must not be held against a customer who never got a
   * code — and must not throw away a code that is already on their phone.
   *
   * The challenge is stored BEFORE the send, so what happens to it when the send fails
   * decides whether the customer can try again. Those are two different answers, and
   * before this they were the same one.
   */
  describe('what a failed delivery does to the stored challenge', () => {
    it('clears it when the gateway REJECTED the send, so a resend works at once', async () => {
      const customer = activeCustomer();
      delivery.shouldFail = true;
      delivery.failMode = 'rejected';
      await expect(service.issue(customer, OtpPurpose.LOGIN)).rejects.toBeInstanceOf(
        OtpDeliveryUnavailableError,
      );

      // No cooldown: nothing was sent, so the customer may ask again immediately.
      delivery.shouldFail = false;
      const second = await service.issue(customer, OtpPurpose.LOGIN);
      expect(second.phoneMasked).toBeDefined();
      expect(delivery.sent).toHaveLength(1);
    });

    it('SUCCEEDS when the gateway did not answer, flagging that delivery is still in flight', async () => {
      const customer = activeCustomer();
      delivery.shouldFail = true;
      delivery.failMode = 'unreachable';

      // No throw. The challenge is stored and the code is probably arriving, so the caller
      // goes to the code screen — which is where the code they are about to receive is
      // typed. Telling them it failed while their phone buzzes is the bug being fixed.
      const first = await service.issue(customer, OtpPurpose.LOGIN);
      expect(first.deliveryPending).toBe(true);
      expect(first.phoneMasked).toBeDefined();

      // The challenge survived, so the cooldown still applies — that is what says "wait"
      // rather than "try again", and it is why the code on the phone still verifies.
      delivery.shouldFail = false;
      await expect(service.issue(customer, OtpPurpose.LOGIN)).rejects.toBeInstanceOf(
        OtpResendCooldownError,
      );
    });

    // An adapter can throw something that is not an Error. The log line renders it either
    // way, and a thrown string must not become a crash on a missing `.message`.
    it('survives a delivery that throws something that is not an Error', async () => {
      const customer = activeCustomer();
      delivery.shouldFail = true;
      delivery.failMode = 'raw';
      const result = await service.issue(customer, OtpPurpose.LOGIN);
      expect(result.deliveryPending).toBe(true);
    });

    it('does not flag delivery as pending on the ordinary happy path', async () => {
      const result = await service.issue(activeCustomer(), OtpPurpose.LOGIN);
      expect(result.deliveryPending ?? false).toBe(false);
    });
  });
});

/**
 * AUTH-1. The resend cooldown is a minute per purpose: 1,440 paid SMS a day to one stranger's
 * phone, and `/auth/otp/resend` takes the purpose from the caller, so the four purposes each
 * bring a cooldown of their own. A person needs a handful a day. The cap is per number, across
 * purposes, and is settled before anything is sent.
 */
describe('OtpService · AUTH-1 · daily cap per number', () => {
  const CAP = 3;
  let otpRepo: InMemoryOtpTokenRepository;
  let delivery: FakeOtpDelivery;
  let clock: FakeClock;
  let service: OtpService;

  const serviceWith = (overrides: Record<string, string> = {}) =>
    new OtpService(
      otpRepo,
      delivery,
      new FakeCrypto(),
      clock,
      buildTestConfig({ OTP_DAILY_MAX_PER_NUMBER: String(CAP), ...overrides }),
    );

  /** `n` codes for one purpose, each past the previous one's 60 s cooldown. */
  const issueN = async (customer: Customer, n: number) => {
    for (let i = 0; i < n; i += 1) {
      await service.issue(customer, OtpPurpose.LOGIN);
      clock.advance(61);
    }
  };

  beforeEach(() => {
    delivery = new FakeOtpDelivery();
    clock = new FakeClock();
    otpRepo = new InMemoryOtpTokenRepository(() => clock.now());
    service = serviceWith();
  });

  it('lets the N-th code of the day in and refuses the N+1-th before anything is sent', async () => {
    const customer = activeCustomer();
    await issueN(customer, CAP);
    expect(delivery.sent).toHaveLength(CAP);

    await expect(service.issue(customer, OtpPurpose.LOGIN)).rejects.toBeInstanceOf(
      OtpDailyLimitError,
    );
    expect(delivery.sent).toHaveLength(CAP);
  });

  it('answers with the 429 the cooldown uses and a sentence that names the cause', async () => {
    const customer = activeCustomer();
    await issueN(customer, CAP);

    await expect(service.issue(customer, OtpPurpose.LOGIN)).rejects.toMatchObject({
      status: 429,
      code: 'AUTH_OTP_DAILY_LIMIT',
      message: expect.stringContaining('24 jam'),
    });
  });

  it('writes nothing when it refuses, so the code already on the phone still works', async () => {
    const customer = activeCustomer();
    await issueN(customer, CAP);
    const live = otpRepo.rows.filter((r) => !r.consumedAt);

    await expect(service.issue(customer, OtpPurpose.LOGIN)).rejects.toBeInstanceOf(
      OtpDailyLimitError,
    );

    expect(otpRepo.rows).toHaveLength(CAP);
    expect(otpRepo.rows.filter((r) => !r.consumedAt)).toEqual(live);
    await expect(
      service.verify(customer, OtpPurpose.LOGIN, delivery.lastCode ?? ''),
    ).resolves.toBeUndefined();
  });

  it('counts every purpose together, because the resend route lets the caller choose', async () => {
    const customer = activeCustomer();
    // A cooldown per purpose: three purposes are three codes in the same minute.
    await service.issue(customer, OtpPurpose.LOGIN);
    await service.issue(customer, OtpPurpose.REGISTRATION);
    await service.issue(customer, OtpPurpose.TOTP_ENROLMENT);

    await expect(
      service.issue(customer, OtpPurpose.PHONE_CHANGE, '+6281999999999'),
    ).rejects.toBeInstanceOf(OtpDailyLimitError);
    expect(delivery.sent).toHaveLength(CAP);
  });

  it('is a rolling window: a slot frees when the oldest code turns 24 hours old', async () => {
    const start = clock.now().getTime();
    const customer = activeCustomer();
    await issueN(customer, CAP); // issued at 0 s, 61 s and 122 s
    await expect(service.issue(customer, OtpPurpose.LOGIN)).rejects.toBeInstanceOf(
      OtpDailyLimitError,
    );

    // 24 h and 30 s in: the first code is over a day old, the other two are not.
    clock.set(new Date(start + (24 * 60 * 60 + 30) * 1000));
    await expect(service.issue(customer, OtpPurpose.LOGIN)).resolves.toBeDefined();
    // That was the one slot. Another purpose, so the cooldown is not what answers.
    await expect(service.issue(customer, OtpPurpose.REGISTRATION)).rejects.toBeInstanceOf(
      OtpDailyLimitError,
    );
  });

  it('is per number: somebody else starts with their own allowance', async () => {
    await issueN(activeCustomer(), CAP);
    const other = Customer.fromPersistence({
      ...activeCustomer('+6281222222222').toProps(),
      id: 'cust-2',
    });

    await expect(service.issue(other, OtpPurpose.LOGIN)).resolves.toBeDefined();
  });

  it('reads the cap from OTP_DAILY_MAX_PER_NUMBER', async () => {
    const one = serviceWith({ OTP_DAILY_MAX_PER_NUMBER: '1' });
    const customer = activeCustomer();
    await one.issue(customer, OtpPurpose.LOGIN);
    clock.advance(61);

    await expect(one.issue(customer, OtpPurpose.LOGIN)).rejects.toBeInstanceOf(OtpDailyLimitError);
  });

  it('still answers a resend inside the cooldown with the cooldown', async () => {
    const one = serviceWith({ OTP_DAILY_MAX_PER_NUMBER: '1' });
    const customer = activeCustomer();
    await one.issue(customer, OtpPurpose.LOGIN);

    await expect(one.issue(customer, OtpPurpose.LOGIN)).rejects.toBeInstanceOf(
      OtpResendCooldownError,
    );
  });

  describe('the Play reviewer number', () => {
    const REVIEWER = '+6281111111111';
    const reviewerOverrides = (expiresAt: string) => ({
      REVIEWER_PHONE: REVIEWER,
      REVIEWER_OTP_CODE: '424242',
      REVIEWER_OTP_EXPIRES_AT: expiresAt,
    });

    // Nothing is sent to it, so there is no SMS for the cap to protect — and a reviewer (or the
    // deploy smoke test) signs in as often as it likes.
    it('is not capped: it is sent no SMS', async () => {
      const reviewer = serviceWith(reviewerOverrides('2099-01-01T00:00:00.000Z'));
      const customer = activeCustomer(REVIEWER);
      for (let i = 0; i < CAP + 2; i += 1) {
        await reviewer.issue(customer, OtpPurpose.LOGIN);
        clock.advance(61);
      }

      expect(otpRepo.rows).toHaveLength(CAP + 2);
      expect(delivery.sent).toHaveLength(0);
    });

    // AUTH-8: once the window is over it is an ordinary number again, SMS and cap included.
    it('is capped like anyone else once its review window is over', async () => {
      const lapsed = serviceWith(reviewerOverrides('2020-01-01T00:00:00.000Z'));
      const customer = activeCustomer(REVIEWER);
      for (let i = 0; i < CAP; i += 1) {
        await lapsed.issue(customer, OtpPurpose.LOGIN);
        clock.advance(61);
      }

      await expect(lapsed.issue(customer, OtpPurpose.LOGIN)).rejects.toBeInstanceOf(
        OtpDailyLimitError,
      );
      expect(delivery.sent).toHaveLength(CAP);
    });
  });
});

describe('OtpService · AUTH-1 · daily share per requesting address', () => {
  const STRANGER = '203.0.113.7';
  const OWNER = '198.51.100.4';
  let otpRepo: InMemoryOtpTokenRepository;
  let delivery: FakeOtpDelivery;
  let clock: FakeClock;

  const serviceWith = (overrides: Record<string, string> = {}) =>
    new OtpService(
      otpRepo,
      delivery,
      new FakeCrypto(),
      clock,
      buildTestConfig({ OTP_DAILY_MAX_PER_NUMBER: '5', OTP_DAILY_MAX_PER_NUMBER_IP: '2', ...overrides }),
    );

  /** One code from `ip`, past the previous one's cooldown. */
  const from = async (service: OtpService, customer: Customer, ip: string | null) => {
    const out = await service.issue(customer, OtpPurpose.LOGIN, undefined, ip);
    clock.advance(61);
    return out;
  };

  beforeEach(() => {
    delivery = new FakeOtpDelivery();
    clock = new FakeClock();
    otpRepo = new InMemoryOtpTokenRepository(() => clock.now());
  });

  // The reason for the share: a stranger who knows the number used to be able to spend its day.
  it('lets one address spend only its share, and the owner still gets a code from theirs', async () => {
    const service = serviceWith();
    const customer = activeCustomer();
    await from(service, customer, STRANGER);
    await from(service, customer, STRANGER);
    await expect(from(service, customer, STRANGER)).rejects.toBeInstanceOf(OtpDailyLimitError);
    expect(delivery.sent).toHaveLength(2);

    await expect(from(service, customer, OWNER)).resolves.toBeDefined();
    expect(delivery.sent).toHaveLength(3);
  });

  it('still stops at the per-number cap, however many addresses ask', async () => {
    const service = serviceWith();
    const customer = activeCustomer();
    for (const ip of ['10.0.0.1', '10.0.0.1', '10.0.0.2', '10.0.0.2', '10.0.0.3']) {
      await from(service, customer, ip);
    }
    await expect(from(service, customer, '10.0.0.4')).rejects.toBeInstanceOf(OtpDailyLimitError);
    expect(delivery.sent).toHaveLength(5);
  });

  it('counts a request with no address against the per-number cap only', async () => {
    const service = serviceWith();
    const customer = activeCustomer();
    for (let i = 0; i < 3; i += 1) await from(service, customer, null);
    expect(delivery.sent).toHaveLength(3);
    expect(otpRepo.rows.every((r) => r.requestIp === null)).toBe(true);
  });

  it('records the address, at most 64 characters of it', async () => {
    await from(serviceWith(), activeCustomer(), 'x'.repeat(80));
    expect(otpRepo.rows[0]?.requestIp).toHaveLength(64);
  });

  it('reads the share from OTP_DAILY_MAX_PER_NUMBER_IP', async () => {
    const one = serviceWith({ OTP_DAILY_MAX_PER_NUMBER_IP: '1' });
    const customer = activeCustomer();
    await from(one, customer, STRANGER);
    await expect(from(one, customer, STRANGER)).rejects.toBeInstanceOf(OtpDailyLimitError);
  });

  // Nothing is sent to the Play reviewer's number, so there is no SMS for either cap to protect.
  it('does not hold the Play reviewer number to a share either', async () => {
    const reviewer = serviceWith({
      REVIEWER_PHONE: '+6281111111111',
      REVIEWER_OTP_CODE: '424242',
      REVIEWER_OTP_EXPIRES_AT: '2099-01-01T00:00:00.000Z',
    });
    const customer = activeCustomer('+6281111111111');
    for (let i = 0; i < 4; i += 1) await from(reviewer, customer, STRANGER);
    expect(otpRepo.rows).toHaveLength(4);
  });
});

/*
 * AUTH-1 (21 Dec). Strangers on many addresses can still spend a number's whole day between them,
 * each within its own share. The owner, asking from an address the account signed in from in the
 * last 30 days, still gets a code; nobody else does.
 */
describe('OtpService · AUTH-1 · a known address after strangers spend the number cap', () => {
  const OWNER = '198.51.100.4';
  const DAY_MS = 24 * 60 * 60 * 1000;
  let otpRepo: InMemoryOtpTokenRepository;
  let sessions: InMemoryRefreshTokenRepository;
  let delivery: FakeOtpDelivery;
  let clock: FakeClock;
  let service: OtpService;
  let customer: Customer;

  /** One code from `ip`, past the previous one's cooldown. */
  const from = async (ip: string) => {
    const out = await service.issue(customer, OtpPurpose.LOGIN, undefined, ip);
    clock.advance(61);
    return out;
  };

  /** A session the account minted from `ip`, `ageDays` ago. */
  const signedInFrom = (ip: string, ageDays: number) =>
    sessions.create({
      customerId: customer.id,
      tokenHash: `hash-${ip}-${ageDays}`,
      familyId: 'fam-1',
      expiresAt: new Date(clock.now().getTime() + 30 * DAY_MS),
      userAgent: null,
      ipAddress: ip,
      createdAt: new Date(clock.now().getTime() - ageDays * DAY_MS),
    });

  /** Two addresses, two codes each: the whole number cap of four, spent by strangers. */
  const strangersSpendTheDay = async () => {
    await from('203.0.113.1');
    await from('203.0.113.1');
    await from('203.0.113.2');
    await from('203.0.113.2');
    await expect(from('203.0.113.3')).rejects.toBeInstanceOf(OtpDailyLimitError);
    expect(delivery.sent).toHaveLength(4);
  };

  beforeEach(() => {
    delivery = new FakeOtpDelivery();
    clock = new FakeClock();
    sessions = new InMemoryRefreshTokenRepository();
    otpRepo = new InMemoryOtpTokenRepository(() => clock.now(), sessions);
    customer = activeCustomer();
    service = new OtpService(
      otpRepo,
      delivery,
      new FakeCrypto(),
      clock,
      buildTestConfig({ OTP_DAILY_MAX_PER_NUMBER: '4', OTP_DAILY_MAX_PER_NUMBER_IP: '2' }),
    );
  });

  it('still gives the owner a code, from an address with a recent session', async () => {
    await signedInFrom(OWNER, 3);
    await strangersSpendTheDay();

    await expect(from(OWNER)).resolves.toBeDefined();
    expect(delivery.sent).toHaveLength(5);
  });

  it('keeps that address to its own share', async () => {
    await signedInFrom(OWNER, 3);
    await strangersSpendTheDay();
    await from(OWNER);
    await from(OWNER);

    await expect(from(OWNER)).rejects.toBeInstanceOf(OtpDailyLimitError);
    expect(delivery.sent).toHaveLength(6);
  });

  it('does not open for a session older than 30 days', async () => {
    await signedInFrom(OWNER, 31);
    await strangersSpendTheDay();

    await expect(from(OWNER)).rejects.toBeInstanceOf(OtpDailyLimitError);
  });

  it('does not open for an address the account never signed in from, or for no address', async () => {
    await signedInFrom('198.51.100.99', 1);
    await strangersSpendTheDay();

    await expect(from(OWNER)).rejects.toBeInstanceOf(OtpDailyLimitError);
    await expect(
      service.issue(customer, OtpPurpose.LOGIN, undefined, null),
    ).rejects.toBeInstanceOf(OtpDailyLimitError);
    expect(delivery.sent).toHaveLength(4);
  });
});
