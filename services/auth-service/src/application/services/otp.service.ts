import { Inject, Injectable, Logger } from '@nestjs/common';
import { maskPhone } from '@hydromart/platform';

import { Customer } from '../../domain/customer/customer.entity';
import { CustomerStatus } from '../../domain/customer/customer-status.enum';
import { OtpPurpose } from '../../domain/otp/otp-purpose.enum';
import { OtpGatewayRejectedError } from '../ports/otp-delivery.port';
import {
  OtpDailyLimitError,
  OtpDeliveryUnavailableError,
  OtpExpiredError,
  OtpInvalidError,
  OtpMaxAttemptsError,
  OtpResendCooldownError,
} from '../../domain/errors/auth.errors';
import { AuthConfigService } from '../../config/auth-config.service';
import { ClockPort } from '../ports/clock.port';
import { CryptoPort } from '../ports/crypto.port';
import { OtpDeliveryPort } from '../ports/otp-delivery.port';
import { OtpTokenRecord, OtpTokenRepository, SignupStatement } from '../ports/otp-token.repository';
import { AUTH_TOKENS } from '../tokens';
import { OtpChallengeResult } from '../results';

/**
 * OTP challenge lifecycle (PRD FR-002/003/004, BR-002). Codes are stored hashed,
 * single-use, time-limited, attempt-limited, and rate-limited on resend.
 */
/**
 * Which of the two sign-in codes this account is sent, and so which one it can redeem: a number
 * that has never been verified finishes signing up, every other one logs in. Asked of the account
 * and never of the caller, so login, register and resend can answer alike (F-022).
 */
export function accountOtpPurpose(customer: Customer): OtpPurpose.LOGIN | OtpPurpose.REGISTRATION {
  return customer.status === CustomerStatus.PENDING_VERIFICATION
    ? OtpPurpose.REGISTRATION
    : OtpPurpose.LOGIN;
}

@Injectable()
export class OtpService {
  private readonly logger = new Logger(OtpService.name);

  constructor(
    @Inject(AUTH_TOKENS.OtpTokenRepository) private readonly otpTokens: OtpTokenRepository,
    @Inject(AUTH_TOKENS.OtpDeliveryPort) private readonly delivery: OtpDeliveryPort,
    @Inject(AUTH_TOKENS.CryptoPort) private readonly crypto: CryptoPort,
    @Inject(AUTH_TOKENS.ClockPort) private readonly clock: ClockPort,
    private readonly config: AuthConfigService,
  ) {}

  /**
   * Issue (or re-issue) an OTP challenge for a customer and deliver it. Enforces
   * the resend cooldown and the daily cap per number (AUTH-1), and invalidates any
   * previously outstanding code.
   *
   * K1.4: `deliverTo` sends the code somewhere other than the account's own number, and
   * records where. That is a phone CHANGE and nothing else — a code proving control of a
   * number the account does not own yet. It is recorded rather than merely used because
   * the confirm step has to read the destination back from the challenge; asking the
   * client for it again would let a code delivered to one number move the account onto
   * another.
   *
   * F-021: `signupStatement` is what the request said while signing up, handed back by `verify` once
   * the code is typed in. Left out (a resend, which asks nothing), the statement of the code this one
   * replaces carries over; null says the request made none.
   */
  async issue(
    customer: Customer,
    purpose: OtpPurpose,
    deliverTo?: string,
    requestIp: string | null = null,
    signupStatement?: SignupStatement | null,
  ): Promise<OtpChallengeResult> {
    const policy = this.config.otpPolicy;
    const now = this.clock.now();
    const destination = deliverTo ?? customer.phone;

    // Cheap early refusal, so a resend inside the cooldown does not pay for hashing a code. It is
    // advisory: the locked insert below is what actually enforces the cooldown.
    const existing = await this.otpTokens.findActive(customer.id, purpose);
    if (existing) {
      const remaining = Math.ceil(
        policy.resendCooldownSeconds - (now.getTime() - existing.createdAt.getTime()) / 1000,
      );
      if (remaining > 0) throw new OtpResendCooldownError(remaining);
    }

    const fixed = this.fixedCodeFor(destination);
    const code = fixed ?? this.crypto.generateNumericCode(policy.length);
    const codeHash = await this.crypto.hashSecret(code);
    const expiresAt = new Date(now.getTime() + policy.ttlSeconds * 1000);

    // The cooldown gate and the insert are one locked step: two resends at once used to both
    // pass the gate, store two live codes and send two SMS.
    //
    // AUTH-1: the daily cap rides in the same step, so it is checked before anything is sent and
    // cannot be raced. A fixed-code number is uncapped: nothing is sent to it, so there is no SMS
    // for the cap to protect, and the Play reviewer (and the deploy smoke test) sign in as often
    // as they like.
    //
    // AUTH-1 (20 Dec): and a smaller cap per (number, requesting address), so one address cannot
    // spend the number's whole day. The column is 64 wide; an address never is, but a header is
    // whatever the caller sent.
    //
    // AUTH-1 (21 Dec): the per-number cap still has an exception, so strangers on many addresses
    // cannot lock the owner out for a day: once it is reached, an address the number has signed in
    // from in the last 30 days still gets a code, within its own per-address share. The lookup is
    // in `issueExclusive`, under the same lock. Fixed-code numbers pass infinity for both caps, so
    // it never applies to them.
    const issued = await this.otpTokens.issueExclusive(
      {
        customerId: customer.id,
        purpose,
        codeHash,
        expiresAt,
        targetPhone: deliverTo ?? null,
        requestIp: requestIp?.slice(0, 64) || null,
        signupStatement: signupStatement === undefined ? existing?.signupStatement : signupStatement,
      },
      policy.resendCooldownSeconds,
      now,
      fixed ? Number.POSITIVE_INFINITY : policy.dailyMaxPerNumber,
      fixed ? Number.POSITIVE_INFINITY : policy.dailyMaxPerNumberIp,
    );
    if ('cooldownRemaining' in issued) {
      throw new OtpResendCooldownError(issued.cooldownRemaining);
    }
    if ('dailyLimitReached' in issued) {
      this.logger.warn(`OTP daily cap reached for ${OtpService.maskPhone(customer.phone)}`);
      throw new OtpDailyLimitError();
    }

    // A reviewer number is not sent its code: whoever uses it already has it from the Play
    // Console listing, so delivery buys nothing and costs something. The demo numbers are
    // not always SIMs the company holds, and an SMS to one of those rings a stranger's
    // phone on every sign-in attempt during review. Only the delivery is skipped — the
    // challenge is stored, expires and is verified exactly like any other.
    if (!fixed) {
      try {
        await this.delivery.send({
          phone: destination,
          code,
          purpose,
          ttlSeconds: policy.ttlSeconds,
        });
      } catch (error) {
        // The adapter's raw failure must not reach the client as a 500 — an SMS gateway
        // that is not working is an outage the caller can only respond to if it is named.
        this.logger.error(
          `OTP delivery failed for ${OtpService.maskPhone(destination)}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        /*
         * The two failures need opposite answers, and giving them the same one is what made
         * signing in feel broken.
         *
         * A REJECTION means nothing was sent. The stored challenge is then worse than
         * useless: it holds the 60-second resend cooldown against a customer who never got a
         * code. Clear it and say so — they can ask again straight away.
         *
         * NO ANSWER is the opposite. The message may already be arriving; the challenge is
         * valid, and deleting it would invalidate a code the customer is about to read off
         * their phone. So the challenge stays AND the request succeeds: they go to the code
         * screen, which is where the code they are about to receive is typed. Telling them it
         * failed while their phone buzzes is the behaviour being fixed here.
         *
         * The 503 also mattered for a reason unrelated to the customer: it reaches Sentry
         * through the 5xx path, so a slow gateway used to spend the error budget on an event
         * per login attempt. This one is logged and counted, not raised.
         */
        if (error instanceof OtpGatewayRejectedError) {
          await this.otpTokens.consumeAllForPurpose(customer.id, purpose, now);
          throw new OtpDeliveryUnavailableError();
        }
        return {
          purpose: OtpService.challengePurpose(purpose),
          phoneMasked: OtpService.maskPhone(destination),
          expiresInSeconds: policy.ttlSeconds,
          resendCooldownSeconds: policy.resendCooldownSeconds,
          deliveryPending: true,
        };
      }
    }

    return {
      purpose: OtpService.challengePurpose(purpose),
      phoneMasked: OtpService.maskPhone(destination),
      expiresInSeconds: policy.ttlSeconds,
      resendCooldownSeconds: policy.resendCooldownSeconds,
    };
  }

  /**
   * AUTH-3: which door the client is standing in, for the screen that types the code.
   *
   * Only the two the client can be sent to. Everything else (a phone change, a password
   * reset) is started from inside a session where the client already knows what it asked
   * for, and is reported as LOGIN rather than leaking a third state into the public shape.
   */
  private static challengePurpose(purpose: OtpPurpose): 'LOGIN' | 'REGISTRATION' {
    return purpose === OtpPurpose.REGISTRATION ? 'REGISTRATION' : 'LOGIN';
  }

  /**
   * Verify a submitted code against the active challenge. Consumes the challenge on
   * success; increments the attempt counter and throws on failure. Answers what the request that
   * sent this code said while signing up, if anything.
   */
  async verify(
    customer: Customer,
    purpose: OtpPurpose,
    code: string,
  ): Promise<SignupStatement | null> {
    const record = await this.check(customer, purpose, code);
    await this.spend(record);
    return record.signupStatement ?? null;
  }

  /**
   * The first half of `verify`: is this the code? The guess is counted, right or wrong; the code is not
   * spent. For a step that takes two codes, so that a typo in one does not use up the other. Whoever calls this must `spend`
   * the record before acting on it.
   */
  async check(customer: Customer, purpose: OtpPurpose, code: string): Promise<OtpTokenRecord> {
    const policy = this.config.otpPolicy;
    const now = this.clock.now();

    const record = await this.otpTokens.findActive(customer.id, purpose);
    if (!record || record.consumedAt) {
      throw new OtpInvalidError();
    }
    if (record.expiresAt.getTime() <= now.getTime()) {
      throw new OtpExpiredError();
    }
    // Claim the guess BEFORE comparing, in one conditional write. Read-check-then-increment
    // around a ~100ms bcrypt compare let N parallel requests all read attempts=0, all pass
    // the check and all get a free guess — the limit then bounded rounds, not guesses.
    if (!(await this.otpTokens.claimAttempt(record.id, policy.maxAttempts))) {
      throw new OtpMaxAttemptsError();
    }

    const matches = await this.crypto.verifySecret(code, record.codeHash);
    if (!matches) {
      if (record.attempts + 1 >= policy.maxAttempts) {
        throw new OtpMaxAttemptsError();
      }
      throw new OtpInvalidError();
    }
    return record;
  }

  /**
   * Single-use: the write is the claim. A parallel request with the same correct code that
   * lost it is refused like any other wrong code, and mints nothing.
   */
  async spend(record: OtpTokenRecord): Promise<void> {
    if (!(await this.otpTokens.markConsumed(record.id, this.clock.now()))) {
      throw new OtpInvalidError();
    }
  }

  /** How many times this account typed a code of this purpose in the last 24 hours, right or wrong. */
  attemptsToday(customerId: string, purpose: OtpPurpose): Promise<number> {
    return this.otpTokens.attemptsSince(customerId, purpose, new Date(this.clock.now().getTime() - 24 * 60 * 60 * 1000));
  }

  /** A store reviewer's demo number, whose code is in the listing: receiving it proves nothing. */
  isReviewerNumber(phone: string): boolean {
    return this.config.reviewerOtp?.phones.includes(phone) ?? false;
  }

  /**
   * J6. The Play reviewer's number gets a code that does not change; every other number
   * gets a random one, which is every number when the feature is unconfigured.
   *
   * Note where this sits, and where it deliberately does not. It replaces the value the
   * generator would have produced and suppresses the SMS for that number, and then nothing
   * else changes: the code is hashed the
   * same way, stored the same way, expires on the same clock, is consumed on first use and
   * is bounded by the same attempt limit. `verify()` has no idea this exists and must
   * never gain one — a branch there would be a way into the app that skips checking a
   * credential, which is a different thing entirely from a credential that is predictable.
   *
   * An exact string match, not a normalised or partial one. Phone numbers in this system
   * are already stored in one canonical form, and a looser comparison here is a wider door
   * than anybody asked for.
   */
  private fixedCodeFor(phone: string): string | null {
    const reviewer = this.config.reviewerOtp;
    if (!reviewer || !reviewer.phones.includes(phone)) return null;
    // AUTH-8: the review window is over, so the fixed code is over with it. Whoever set the
    // variable is not here any more; the date is.
    if (this.clock.now() > reviewer.expiresAt) {
      this.logger.warn(
        `Reviewer OTP expired on ${reviewer.expiresAt.toISOString()}; issuing a random code`,
      );
      return null;
    }
    return reviewer.code;
  }

  /**
   * Mask a phone number for safe display: keep country code + last 3 digits.
   *
   * The rule moved to `@hydromart/platform` unchanged. It was a private static here, which
   * is why delivery-service and order-service logged numbers whole — they had no copy, and
   * there was nowhere to import one from. Kept as a re-export so the six call sites in this
   * service read the same as they always did.
   */
  static maskPhone = maskPhone;
}
