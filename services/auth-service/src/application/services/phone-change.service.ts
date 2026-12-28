import { ForbiddenException, Inject, Injectable, Logger, Optional } from '@nestjs/common';

import {
  CustomerNotFoundError,
  NoPendingPhoneChangeError,
  OldPhoneCodeInvalidError,
  OtpDailyLimitError,
  OtpExpiredError,
  OtpInvalidError,
  OtpResendCooldownError,
  PhoneAlreadyRegisteredError,
  PhoneChangeProofRequiredError,
  PhoneUnchangedError,
} from '../../domain/errors/auth.errors';
import { Customer } from '../../domain/customer/customer.entity';
import { Role } from '../../domain/customer/role.enum';
import { OtpPurpose } from '../../domain/otp/otp-purpose.enum';
import { PhoneNumber } from '../../domain/value-objects/phone-number';
import { CustomerNotificationPort } from '../ports/customer-notification.port';
import { CustomerRepository } from '../ports/customer.repository';
import { HR_DIRECTORY_PORT, HrDirectoryPort } from '../ports/hr-directory.port';
import { OtpTokenRecord, OtpTokenRepository } from '../ports/otp-token.repository';
import { OtpChallengeResult, PublicCustomer, RequestContext, toPublicCustomer } from '../results';
import { AUTH_TOKENS } from '../tokens';
import { AuditAction, AuditService } from './audit.service';
import { OtpService } from './otp.service';
import { SessionService } from './session.service';
import { TotpService } from './totp.service';

export interface PhoneChangeChallenge extends OtpChallengeResult {
  /** Where the other code went: the number the account has now. */
  oldPhoneMasked: string;
  /** False when that SMS was refused and only the authenticator can finish this change. */
  oldCodeSent: boolean;
  /** This person has an authenticator, which is accepted when the old number no longer works. */
  appCodeAccepted: boolean;
}

/**
 * How often one account may type codes for a phone change in a day. A request makes new codes with five
 * guesses each, so without this a stolen session has a fresh five every minute, and as many wrong
 * authenticator codes to keep the owner's locked with. Counted on the new number's codes: every attempt
 * types one of those, whatever comes with it.
 */
const DAILY_ATTEMPTS = 10;

/** `code` came to the new number. One of the other two shows that the account itself is the caller's. */
export interface PhoneChangeProof {
  code: string;
  oldCode?: string;
  appCode?: string;
}

/**
 * K1.4 — the phone number becomes changeable.
 *
 * It is the login identity and the whole of it: there is no password, so whoever receives
 * the OTP on that number IS the account. And it could not be changed anywhere — not on
 * `/account/edit`, not in the app, not by the customer at all. Somebody who changes SIM,
 * loses a number, or mistypes one digit at sign-up had exactly one route back into their
 * own account, and it went through a depot.
 *
 * Two steps, because moving an identity on one request is the same shape as stealing one:
 *
 *   request   a code goes to the NEW number and another to the OLD one. Nothing moves yet.
 *   confirm   both codes come back. Only now does the account move, and only onto the
 *             number the code was actually delivered to — read back off the challenge,
 *             never off the request body.
 *
 * F-002: being signed in used to stand for holding the old number, and it does not: a phone left
 * unlocked or a stolen session is signed in too, and could take the account to another number for good.
 * Whoever lost the old number uses their authenticator, or asks somebody who can check who they are: HR
 * for an employee, a super admin for a customer or an office account (`AccountService.moveLogin`).
 *
 * Every session is revoked on success — including the one that asked. A session opened
 * before the identity moved was opened by whoever held the OLD number, and nothing here
 * can tell which of them is the person standing at the screen. It also makes the change
 * self-verifying: the next sign-in has to succeed on the new number, immediately, in front
 * of the person who asked for it.
 */
@Injectable()
export class PhoneChangeService {
  private readonly logger = new Logger(PhoneChangeService.name);

  constructor(
    @Inject(AUTH_TOKENS.CustomerRepository) private readonly customers: CustomerRepository,
    @Inject(AUTH_TOKENS.OtpTokenRepository) private readonly otpTokens: OtpTokenRepository,
    @Inject(AUTH_TOKENS.CustomerNotificationPort)
    private readonly notifications: CustomerNotificationPort,
    private readonly otp: OtpService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly totp: TotpService,
    @Optional() @Inject(HR_DIRECTORY_PORT) private readonly hr?: HrDirectoryPort,
  ) {}

  /**
   * Send a code to the number the caller wants to move to, and one to the number the account
   * has. Nothing about the account changes here — a request that is never confirmed leaves no trace but an audit row,
   * which is exactly what a failed hijack attempt should leave.
   */
  async request(
    customerId: string,
    newPhone: string,
    context: RequestContext,
  ): Promise<PhoneChangeChallenge> {
    const customer = await this.customers.findById(customerId);
    if (!customer) {
      throw new CustomerNotFoundError();
    }
    customer.ensureCanAuthenticate();
    const phone = PhoneNumber.create(newPhone).value;
    if (phone === customer.phone) {
      throw new PhoneUnchangedError();
    }
    // Its old-number code is printed in the store listing, so anybody could take the demo account for good.
    if (this.otp.isReviewerNumber(customer.phone)) {
      throw new ForbiddenException('Nomor akun contoh tidak bisa diganti.');
    }
    await this.assertAttemptsLeft(customer.id);
    // Whether the number is somebody's is not said here (F-022): the caller has not shown it is
    // theirs, and the answer would tell any signed-in customer which numbers are customers. The code
    // goes out either way, under the same limits, and `confirm` refuses a number that is taken.

    // The old number first: without that code the change cannot be finished, so nothing is sent to the
    // new one. Two failures do not stop it. With an authenticator there is another way to finish; and a
    // code sent less than a minute ago is still good (the gateway refused a mistyped new number, and the
    // caller corrected it).
    const appCodeAccepted = await this.totp.enrolled(customer.id);
    let oldCodeSent = true;
    try {
      // Addressed like the other one, so `confirm` can see that it went to the number the account still has.
      await this.otp.issue(customer, OtpPurpose.PHONE_CHANGE_OLD, customer.phone, context.ipAddress);
    } catch (error) {
      if (!(error instanceof OtpResendCooldownError)) {
        if (!appCodeAccepted) throw error;
        oldCodeSent = false;
      }
    }
    const challenge = await this.otp.issue(customer, OtpPurpose.PHONE_CHANGE, phone, context.ipAddress);

    await this.audit.record({
      customerId,
      action: AuditAction.PHONE_CHANGE_REQUESTED,
      success: true,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      // Masked: this table is read by staff, and a phone number is the identity itself.
      metadata: { newPhone: OtpService.maskPhone(phone) },
    });

    return { ...challenge, oldPhoneMasked: OtpService.maskPhone(customer.phone), oldCodeSent, appCodeAccepted };
  }

  /**
   * Spend the codes and move the account.
   *
   * The destination comes off the stored challenge, not from the caller. That is the whole
   * safety property: a code proves control of wherever it was delivered, so accepting a
   * number from the request body would let one proof move the account somewhere else.
   */
  async confirm(
    customerId: string,
    proof: PhoneChangeProof,
    context: RequestContext,
  ): Promise<PublicCustomer> {
    const customer = await this.customers.findById(customerId);
    if (!customer) {
      throw new CustomerNotFoundError();
    }
    customer.ensureCanAuthenticate();

    const pending = await this.otpTokens.findActive(customerId, OtpPurpose.PHONE_CHANGE);
    if (!pending?.targetPhone) {
      throw new NoPendingPhoneChangeError();
    }
    let target = pending.targetPhone;
    if (!proof.oldCode && !proof.appCode) throw new PhoneChangeProofRequiredError();
    await this.assertAttemptsLeft(customerId);

    try {
      // Both are looked at before either is spent, so a typo in one leaves the other usable. It does cost
      // both a try: five submissions, and new codes are needed.
      const fresh = await this.otp.check(customer, OtpPurpose.PHONE_CHANGE, proof.code);
      // The number THIS code went to: another request may have replaced `pending` in the meantime.
      target = fresh.targetPhone ?? target;
      if (proof.oldCode) {
        await this.otp.spend(await this.checkOldCode(customer, proof.oldCode));
      } else {
        await this.totp.proveForPhoneChange(customerId, proof.appCode as string, context);
      }
      await this.otp.spend(fresh);
    } catch (error) {
      await this.audit.record({
        customerId,
        action: AuditAction.OTP_FAILED,
        success: false,
        ipAddress: context.ipAddress,
        userAgent: context.userAgent,
        metadata: { purpose: OtpPurpose.PHONE_CHANGE, reason: (error as Error).name },
      });
      throw error;
    }

    // The one place a taken number is refused: by now the caller has shown they hold it. The
    // repository's unique constraint closes the last of the race; this makes it a 409, not a 500.
    const owner = await this.customers.findByPhone(target);
    if (owner && owner.id !== customerId) {
      throw new PhoneAlreadyRegisteredError();
    }

    const oldPhone = customer.phone;
    const saved = await this.customers.movePhone(customerId, oldPhone, target);
    // HR or a super admin moved it while these codes were being checked: theirs stands.
    if (!saved) throw new NoPendingPhoneChangeError();

    // Every session, including the one making this request. A session opened before the
    // identity moved was opened by whoever held the OLD number, and there is no way from
    // here to tell which of them is the person standing here now. Signing everybody out
    // also makes the change self-verifying: the next sign-in has to succeed on the new
    // number, in front of the person who asked for it.
    await this.sessions.revokeAll(customerId);

    await this.audit.record({
      customerId,
      action: AuditAction.PHONE_CHANGED,
      success: true,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      metadata: {
        from: OtpService.maskPhone(oldPhone),
        to: OtpService.maskPhone(target),
        proof: proof.oldCode ? 'old-number' : 'authenticator',
      },
    });

    // A notice in the account's inbox and on its devices. What the OLD number itself gets is the code
    // above, which says what it is for. Fail-open: the change is already made and already proved, and a
    // messaging outage must not undo it.
    await this.notifications
      .sendPhoneChanged(oldPhone, OtpService.maskPhone(target), saved.fullName ?? 'Pelanggan', saved.id)
      .catch(() => undefined);

    // HR shows this number, and corrects it from there. Its copy being late undoes nothing here.
    if (saved.role !== Role.CUSTOMER && saved.role !== Role.FRANCHISE_OWNER) {
      await this.hr?.setEmployeePhone(saved.id, target).catch((error: unknown) => {
        this.logger.warn(`HR still has the old number of ${saved.id}: ${(error as Error).message}`);
      });
    }

    return toPublicCustomer(saved);
  }

  private async assertAttemptsLeft(customerId: string): Promise<void> {
    const typed = await this.otp.attemptsToday(customerId, OtpPurpose.PHONE_CHANGE);
    if (typed >= DAILY_ATTEMPTS) throw new OtpDailyLimitError();
  }

  private async checkOldCode(customer: Customer, code: string): Promise<OtpTokenRecord> {
    let record: OtpTokenRecord;
    try {
      record = await this.otp.check(customer, OtpPurpose.PHONE_CHANGE_OLD, code);
    } catch (error) {
      if (error instanceof OtpInvalidError || error instanceof OtpExpiredError) throw new OldPhoneCodeInvalidError();
      throw error;
    }
    // Sent before HR corrected the number: whoever has the lost SIM must not take the account back.
    if (record.targetPhone !== customer.phone) throw new OldPhoneCodeInvalidError();
    return record;
  }
}
