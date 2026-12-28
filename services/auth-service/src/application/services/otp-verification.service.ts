import { Inject, Injectable } from '@nestjs/common';

import { Role } from '../../domain/customer/role.enum';
import { OtpInvalidError } from '../../domain/errors/auth.errors';
import { OtpPurpose } from '../../domain/otp/otp-purpose.enum';
import { PhoneNumber } from '../../domain/value-objects/phone-number';
import { ClockPort } from '../ports/clock.port';
import { CustomerNotificationPort } from '../ports/customer-notification.port';
import { CustomerRepository } from '../ports/customer.repository';
import { SignupStatement } from '../ports/otp-token.repository';
import { AUTH_TOKENS } from '../tokens';
import { OtpChallengeResult, RequestContext, SessionResult } from '../results';
import { AuditAction, AuditService } from './audit.service';
import { ConsentService } from './consent.service';
import { OtpService, accountOtpPurpose } from './otp.service';
import { SessionService } from './session.service';

export interface VerifyOtpCommand {
  phone: string;
  code: string;
  purpose: OtpPurpose;
  context: RequestContext;
}

export interface ResendOtpCommand {
  phone: string;
  purpose: OtpPurpose;
  context: RequestContext;
}

/**
 * Verifies an OTP and, on success, activates the account (for registration) and
 * issues a session (FR-003/004). Also handles code resend (FR-002).
 */
@Injectable()
export class OtpVerificationService {
  constructor(
    @Inject(AUTH_TOKENS.CustomerRepository) private readonly customers: CustomerRepository,
    @Inject(AUTH_TOKENS.ClockPort) private readonly clock: ClockPort,
    @Inject(AUTH_TOKENS.CustomerNotificationPort)
    private readonly notifications: CustomerNotificationPort,
    private readonly otp: OtpService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly consents: ConsentService,
  ) {}

  async verify(command: VerifyOtpCommand): Promise<SessionResult> {
    // AUT-12: this route mints a full session, so it only accepts the two purposes that mean
    // "log this person in". PHONE_CHANGE codes are delivered to a DIFFERENT number and are
    // redeemed by the authenticated phone-change flow; accepting one here would let a stolen
    // access token turn into a fresh session by completing a phone change. Same generic error
    // as a wrong code, so the route does not say which purposes exist.
    if (command.purpose !== OtpPurpose.LOGIN && command.purpose !== OtpPurpose.REGISTRATION) {
      throw new OtpInvalidError();
    }
    const phone = PhoneNumber.create(command.phone).value;
    const customer = await this.customers.findByPhone(phone);
    // Do not disclose whether the phone exists — generic invalid-code error.
    if (!customer) {
      throw new OtpInvalidError();
    }

    // The account decides which of the two codes it was sent, not the caller (F-022): the answers of
    // login, register and resend no longer say which one that is.
    const purpose = accountOtpPurpose(customer);
    let said: SignupStatement | null;
    try {
      said = await this.otp.verify(customer, purpose, command.code);
    } catch (error) {
      await this.audit.record({
        customerId: customer.id,
        action: AuditAction.OTP_FAILED,
        success: false,
        ipAddress: command.context.ipAddress,
        userAgent: command.context.userAgent,
        metadata: { purpose, reason: (error as Error).name },
      });
      throw error;
    }

    const now = this.clock.now();
    const isRegistration = purpose === OtpPurpose.REGISTRATION;
    if (isRegistration) {
      customer.markPhoneVerified(now);
    }
    customer.ensureCanAuthenticate();
    customer.recordLogin(now);
    // Before the account opens, so a write that fails leaves it pending and the person can try again.
    if (isRegistration && said) await this.consents.recordRegistrationConsent(customer.id, said);
    const saved = await this.customers.save(customer);

    // Welcome the new customer. Fail-open: the adapter never throws, but guard the
    // call anyway so notification wiring can never break the verification flow.
    if (isRegistration) {
      await this.notifications
        .sendWelcome(saved.phone, saved.fullName ?? 'Pelanggan', saved.id)
        .catch(() => undefined);
    }

    const session = await this.sessions.issueForCustomer(saved, command.context);

    await this.audit.record({
      customerId: saved.id,
      action: AuditAction.OTP_VERIFIED,
      success: true,
      ipAddress: command.context.ipAddress,
      userAgent: command.context.userAgent,
      metadata: { purpose },
    });
    await this.audit.record({
      customerId: saved.id,
      action: AuditAction.LOGIN_SUCCEEDED,
      success: true,
      ipAddress: command.context.ipAddress,
      userAgent: command.context.userAgent,
    });

    return session;
  }

  /**
   * Send the code again.
   *
   * F-022: this answered 404 for a number with no account, so anybody could ask it whether a phone
   * number is a Hydromart customer. An unknown number is now treated as `/auth/login` treats it
   * (pre-registered and sent a REGISTRATION code), a suspended one is refused as there, and the
   * answer names the flow the caller said it was in rather than the state of the account.
   */
  async resend(command: ResendOtpCommand): Promise<OtpChallengeResult> {
    const phone = PhoneNumber.create(command.phone).value;
    const customer =
      (await this.customers.findByPhone(phone)) ??
      (await this.customers.create({ phone, email: null, fullName: null, role: Role.CUSTOMER }));
    const purpose = accountOtpPurpose(customer);
    if (purpose === OtpPurpose.LOGIN) customer.ensureCanAuthenticate();

    const challenge = await this.otp.issue(customer, purpose, undefined, command.context.ipAddress);

    await this.audit.record({
      customerId: customer.id,
      action: AuditAction.OTP_RESENT,
      success: true,
      ipAddress: command.context.ipAddress,
      userAgent: command.context.userAgent,
      metadata: { purpose },
    });

    return {
      ...challenge,
      purpose: command.purpose === OtpPurpose.REGISTRATION ? 'REGISTRATION' : 'LOGIN',
    };
  }
}
