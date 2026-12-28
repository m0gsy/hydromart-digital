import { Inject, Injectable } from '@nestjs/common';

import { Role } from '../../domain/customer/role.enum';
import { StaffAccountError } from '../../domain/errors/auth.errors';
import { OtpPurpose } from '../../domain/otp/otp-purpose.enum';
import { PhoneNumber } from '../../domain/value-objects/phone-number';
import { Customer } from '../../domain/customer/customer.entity';
import { CustomerRepository } from '../ports/customer.repository';
import { AUTH_TOKENS } from '../tokens';
import { OtpChallengeResult, RequestContext } from '../results';
import { AuditAction, AuditService } from './audit.service';
import { ConsentService } from './consent.service';
import { OtpService, accountOtpPurpose } from './otp.service';

export interface RegisterCommand {
  phone: string;
  fullName?: string;
  email?: string;
  /** Optional marketing opt-in ticked at signup. Absent = never asked, not refused. */
  marketingConsent?: boolean;
  /** F-021: 18 or older, or allowed by a parent or guardian. Absent = never asked. */
  ageStatement?: boolean;
  /** HD-8: campaign codes of the first and the latest coded link; absent when none. */
  firstSource?: string;
  lastSource?: string;
  context: RequestContext;
}

/**
 * Whether `email` may be written on the account of `phone`. An account nobody has verified does not
 * own the address typed on its form, so it gives it up. Were it to keep it, the address would tell on
 * the number: sign up somebody's number with your own spare address, then see whether that address
 * is taken, and you know whether the form was stored (new number) or dropped (a customer already).
 */
export async function claimEmail(
  customers: CustomerRepository,
  email: string,
  phone: string,
): Promise<boolean> {
  const owner = await customers.findByEmail(email);
  if (!owner || owner.phone === phone) return true;
  if (accountOtpPurpose(owner) !== OtpPurpose.REGISTRATION) return false;
  owner.updateProfile(undefined, null);
  await customers.save(owner);
  return true;
}

/**
 * Phone-first registration (FR-001). Creates a pending account and issues a
 * verification OTP. Re-registering a phone that is still pending simply re-issues
 * the code (idempotent).
 *
 * F-022: a number that already has an account is not refused any more. "Already registered" told
 * anybody who asked whether a phone number is a Hydromart customer. It is sent its LOGIN code and
 * given the same answer as a new number, so only the person holding the phone gets in, to the one
 * account that number has (BR-001). What was typed on the form is dropped: a stranger must not be
 * able to rename somebody by filling it in.
 */
@Injectable()
export class RegistrationService {
  constructor(
    @Inject(AUTH_TOKENS.CustomerRepository) private readonly customers: CustomerRepository,
    private readonly otp: OtpService,
    private readonly audit: AuditService,
    private readonly consents: ConsentService,
  ) {}

  async register(command: RegisterCommand): Promise<OtpChallengeResult> {
    const phone = PhoneNumber.create(command.phone).value;
    let email = command.email?.trim().toLowerCase() || null;

    const existing = await this.customers.findByPhone(phone);
    // Sent to the Ops app, as at the customer app's login.
    if (existing && existing.role !== Role.CUSTOMER) throw new StaffAccountError();

    if (existing && accountOtpPurpose(existing) === OtpPurpose.LOGIN) {
      existing.ensureCanAuthenticate();
      const login = await this.otp.issue(existing, OtpPurpose.LOGIN, undefined, command.context.ipAddress);
      await this.audit.record({
        customerId: existing.id,
        action: AuditAction.LOGIN_REQUESTED,
        success: true,
        ipAddress: command.context.ipAddress,
        userAgent: command.context.userAgent,
        metadata: { via: 'register' },
      });
      return { ...login, purpose: 'REGISTRATION' };
    }

    // An address somebody else has verified is left out and the signup goes on. A refusal here would
    // be the same tell; the profile screen says so when they add it there, signed in.
    if (email && !(await claimEmail(this.customers, email, phone))) email = null;

    const fullName = command.fullName?.trim() || null;

    /*
     * CA-3-38 — a second attempt on a still-pending number threw away what was typed.
     *
     * The row already exists (status PENDING_VERIFICATION), so `existing` was reused
     * as-is and the new `fullName` and `email` were dropped on the floor. The path this
     * matters on is the ordinary one: somebody mistypes their name or their email, never
     * gets the code, and fills the form in again correctly. They were then verified under
     * the wrong details, with nothing on screen to say the correction had been ignored —
     * and the email in particular is a login identifier.
     *
     * Only what the caller actually supplied is written. A second attempt that leaves the
     * optional email blank must not erase the address given on the first one; that is a
     * deletion nobody asked for, and `updateProfile` treats `undefined` and `null`
     * differently for exactly this reason.
     */
    let customer: Customer;
    if (existing) {
      existing.updateProfile(fullName ?? undefined, email ?? undefined);
      customer = await this.customers.save(existing);
    } else {
      customer = await this.customers.create({
        phone,
        email,
        fullName,
        role: Role.CUSTOMER,
        // HD-8: on the account's first row only, so the first source never moves. Both or
        // neither: a lone code is the first source and the latest alike.
        firstSource: command.firstSource ?? command.lastSource ?? null,
        lastSource: command.lastSource ?? command.firstSource ?? null,
      });
    }

    // UU PDP tahap 2: the signup checkboxes become ledger rows. Rows already there are not
    // repeated, so re-issuing an OTP to a pending signup stacks nothing. Nobody has proved the number
    // is theirs yet, so an opt-in to promotions is not taken onto an account that already existed: a
    // stranger could have ticked it. Its owner has the switch in their settings.
    await this.consents.recordRegistrationConsent(customer.id, {
      marketing: !existing && command.marketingConsent === true,
      ageStatement: command.ageStatement === true,
    });

    const challenge = await this.otp.issue(customer, OtpPurpose.REGISTRATION, undefined, command.context.ipAddress);

    await this.audit.record({
      customerId: customer.id,
      action: AuditAction.REGISTER_REQUESTED,
      success: true,
      ipAddress: command.context.ipAddress,
      userAgent: command.context.userAgent,
    });

    return challenge;
  }
}
