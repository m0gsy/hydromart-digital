import { OtpPurpose } from '../../domain/otp/otp-purpose.enum';

/**
 * F-021: what a sign-up request said. It waits on the code that request sent and is recorded when the
 * code is typed in: until then nobody has proved the number is theirs to speak for.
 */
export interface SignupStatement {
  /** Which screen said it. */
  source: 'registration' | 'login-notice';
  ageStatement: boolean;
  marketing: boolean;
}

export interface OtpTokenRecord {
  id: string;
  customerId: string;
  purpose: OtpPurpose;
  codeHash: string;
  /**
   * K1.4: where this code was SENT, when that is not the account's current number. Null
   * for every other purpose. The confirm step reads the destination from HERE rather than
   * from the request body — a code only ever proves control of wherever it was delivered.
   */
  targetPhone: string | null;
  /** AUTH-1: the client IP the code was requested from; null when unknown or older. */
  requestIp?: string | null;
  signupStatement?: SignupStatement | null;
  expiresAt: Date;
  attempts: number;
  consumedAt: Date | null;
  createdAt: Date;
}

export interface CreateOtpTokenData {
  customerId: string;
  purpose: OtpPurpose;
  codeHash: string;
  expiresAt: Date;
  /** K1.4. Omitted for a challenge delivered to the account's own number. */
  targetPhone?: string | null;
  /** AUTH-1: who asked, for the per-IP count. Null when the request carried no address. */
  requestIp?: string | null;
  signupStatement?: SignupStatement | null;
}

/** What `issueExclusive` answers: refused for one of two reasons (nothing written), or stored. */
export type OtpIssueOutcome =
  | { cooldownRemaining: number }
  | { dailyLimitReached: true }
  | { token: OtpTokenRecord };

/** F-002: SMS a day to one number that accounts want to move to, over all accounts together. */
export const PHONE_CHANGE_DAILY_PER_TARGET = 5;

/** Persistence port for OTP challenges. */
export interface OtpTokenRepository {
  create(data: CreateOtpTokenData): Promise<OtpTokenRecord>;
  /**
   * The resend gate, the daily cap and the insert as ONE step per customer (advisory lock). Two
   * resends at once both found no active code, both issued one, and both sent an SMS: the
   * cooldown only held for requests that arrived in sequence.
   *
   * Inside the lock: a customer who already has `dailyMax` challenges created in the 24 hours
   * before `now`, of ANY purpose, answers `{ dailyLimitReached }`; an active challenge younger
   * than `cooldownSeconds` answers `{ cooldownRemaining }`; in both nothing is written. Otherwise
   * every outstanding challenge is invalidated and the new one stored. `dailyMax` N lets the
   * N-th challenge in and refuses the N+1-th.
   *
   * AUTH-1: the cap is per CUSTOMER because a customer is one phone number, and across purposes
   * because `/auth/otp/resend` takes the purpose from the caller: a count per purpose let four
   * cooldowns run side by side. That is also why the lock is per customer and not per purpose.
   *
   * AUTH-1 (20 Dec): a second, smaller cap per (customer, `data.requestIp`). With the per-number
   * cap alone, anybody who knew a number could spend its whole day of codes from one address and
   * lock the owner out; now one address spends at most `dailyMaxPerIp` of them, and the owner,
   * asking from their own address, still gets in. A request with no address is counted only
   * against the per-number cap.
   *
   * AUTH-1 (21 Dec): the per-number cap has one exception, because it still let anybody with many
   * addresses spend the owner's whole day from the outside. When it is reached, a request whose
   * `requestIp` is an address this customer signed in from in the 30 days before `now` (a
   * `refresh_tokens` row with that `ipAddress`, whether minted at login or at a refresh) is still
   * let in; any other request, and one with no address, is refused. The per-address cap above
   * applies to that request all the same, so a known address is bounded and a stranger on a
   * shared one (carrier NAT) cannot spend more than its share. The refresh tokens are read only
   * when the per-number cap is reached.
   *
   * F-002: a phone change has no such exception. It is asked for from inside a session, and a stolen
   * one makes any address known by refreshing its token there. And a number somebody wants to move to
   * gets at most `PHONE_CHANGE_DAILY_PER_TARGET` codes a day, whoever asks.
   */
  issueExclusive(
    data: CreateOtpTokenData,
    cooldownSeconds: number,
    now: Date,
    dailyMax: number,
    dailyMaxPerIp: number,
  ): Promise<OtpIssueOutcome>;
  /** Most recent, not-yet-consumed challenge for a customer + purpose. */
  findActive(customerId: string, purpose: OtpPurpose): Promise<OtpTokenRecord | null>;
  /** How many guesses were claimed against a customer's codes of one purpose, created after `since`. */
  attemptsSince(customerId: string, purpose: OtpPurpose, since: Date): Promise<number>;
  /**
   * Reserve one guess against the challenge: increment `attempts` only while it is still
   * below `maxAttempts` and the challenge is unconsumed, in a single conditional write.
   * Returns false when there was nothing left to claim — that is the attempt limit, and it
   * must hold for parallel requests, not just sequential ones.
   */
  claimAttempt(id: string, maxAttempts: number): Promise<boolean>;
  /**
   * Burns the challenge — and says whether THIS call did. False when it was already consumed.
   *
   * A code is single-use, but `verify` only read `consumedAt` before comparing, so two parallel
   * requests carrying the right code both got past it and both minted a session. The write
   * itself has to be the claim.
   */
  markConsumed(id: string, consumedAt: Date): Promise<boolean>;
  /** Invalidate all outstanding challenges for a customer + purpose. */
  consumeAllForPurpose(customerId: string, purpose: OtpPurpose, at: Date): Promise<void>;
  /** AUT-08: delete challenges whose `expiresAt` is before `cutoff`. Returns how many. */
  deleteExpiredBefore(cutoff: Date): Promise<number>;
}
