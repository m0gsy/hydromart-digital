/** Reason an OTP challenge was issued. Mirrors the Prisma `OtpPurpose` enum. */
export enum OtpPurpose {
  REGISTRATION = 'REGISTRATION',
  LOGIN = 'LOGIN',
  /**
   * K1.4: proving control of a NEW number before it becomes the login identity. The only
   * purpose whose code is delivered somewhere other than the account's own number, which
   * is exactly why it cannot share LOGIN's purpose — a code issued for one would otherwise
   * be spendable on the other.
   */
  PHONE_CHANGE = 'PHONE_CHANGE',
  /**
   * HD-4: setting up an authenticator app. Sent to the account's own number, so a stolen
   * session alone cannot bind the thief's app as the account's second factor.
   */
  TOTP_ENROLMENT = 'TOTP_ENROLMENT',
  /**
   * F-002: the other half of a number change, sent to the number the account has now. Without it a
   * session somebody else got hold of could move the account to their own number.
   */
  PHONE_CHANGE_OLD = 'PHONE_CHANGE_OLD',
}
