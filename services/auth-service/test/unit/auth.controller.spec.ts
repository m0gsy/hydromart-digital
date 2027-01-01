import { Request } from 'express';

import { AuthController } from '../../src/modules/auth/auth.controller';
import { OtpPurpose } from '../../src/domain/otp/otp-purpose.enum';
import { LoginService } from '../../src/application/services/login.service';
import { OtpVerificationService } from '../../src/application/services/otp-verification.service';
import { RegistrationService } from '../../src/application/services/registration.service';
import { TokenService } from '../../src/application/services/token.service';

// Delegation only: the controller maps the DTO + request context onto its service and
// wraps the result in the response DTO. The services themselves are unit-tested elsewhere.
// The DTO always states deliveryPending, so the shape these routes return carries it too:
// false on the ordinary path, true when the SMS gateway had not answered by reply time.
const CHALLENGE = { phoneMasked: '+62812****890', expiresInSeconds: 300 };
const CHALLENGE_RESPONSE = {
  ...CHALLENGE,
  resendCooldownSeconds: undefined,
  deliveryPending: false,
};
const SESSION = {
  tokenType: 'Bearer' as const,
  accessToken: 'at',
  expiresIn: 900,
  refreshToken: 'rt',
  customer: { id: 'cust-1' },
};

const req = {
  headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1', 'user-agent': 'jest' },
  ip: '10.0.0.2',
  // The header is only believed from a private (our own proxy) peer; see packages/platform.
  socket: { remoteAddress: '10.0.0.2' },
} as unknown as Request;

const CONTEXT = { ipAddress: '203.0.113.9', userAgent: 'jest' };

describe('AuthController', () => {
  let registration: { register: jest.Mock };
  let otpVerification: { verify: jest.Mock; resend: jest.Mock };
  let login: { requestLogin: jest.Mock };
  let tokens: { refresh: jest.Mock };
  let controller: AuthController;

  beforeEach(() => {
    registration = { register: jest.fn().mockResolvedValue(CHALLENGE) };
    otpVerification = {
      verify: jest.fn().mockResolvedValue(SESSION),
      resend: jest.fn().mockResolvedValue(CHALLENGE),
    };
    login = { requestLogin: jest.fn().mockResolvedValue(CHALLENGE) };
    tokens = { refresh: jest.fn().mockResolvedValue(SESSION) };
    controller = new AuthController(
      registration as unknown as RegistrationService,
      otpVerification as unknown as OtpVerificationService,
      login as unknown as LoginService,
      tokens as unknown as TokenService,
    );
  });

  it('register() forwards the profile fields and request context', async () => {
    const res = await controller.register(
      { phone: '+628123456789', fullName: 'Budi', email: 'budi@example.com', ageStatement: true },
      req,
    );
    expect(registration.register).toHaveBeenCalledWith({
      phone: '+628123456789',
      fullName: 'Budi',
      email: 'budi@example.com',
      ageStatement: true,
      context: CONTEXT,
    });
    expect(res).toEqual(CHALLENGE_RESPONSE);
  });

  // F-021. An installed app that sends no answer is one from before 1.26.0: it has no box to tick.
  it('register() refuses a signup without the age statement, and tells an old app to update', async () => {
    const dto = { phone: '+628123456789' };
    for (const headers of [{}, { 'x-app-id': 'id.hydromart.ops' }, { 'x-app-id': 'id.hydromart.apps' }]) {
      await expect(controller.register(dto, { ...req, headers } as never)).rejects.toMatchObject({
        code: 'AUTH_AGE_STATEMENT_REQUIRED',
        message: expect.stringContaining('Centang dulu'),
      });
    }
    await expect(
      controller.register(dto, { ...req, headers: { 'x-app-id': 'id.hydromart.app' } } as never),
    ).rejects.toMatchObject({
      code: 'AUTH_AGE_STATEMENT_REQUIRED',
      message: expect.stringContaining('Play Store'),
    });
    await expect(controller.register({ ...dto, ageStatement: false }, req)).rejects.toMatchObject({
      code: 'AUTH_AGE_STATEMENT_REQUIRED',
    });
    expect(registration.register).not.toHaveBeenCalled();

    await controller.register(
      { ...dto, ageStatement: true },
      { ...req, headers: { 'x-app-id': 'id.hydromart.app' } } as never,
    );
    expect(registration.register).toHaveBeenCalledWith(expect.objectContaining({ ageStatement: true }));
  });

  it('register() forwards the campaign codes (HD-8)', async () => {
    await controller.register(
      {
        phone: '+628123456789',
        ageStatement: true,
        firstSource: 'pameran',
        lastSource: 'meta-iklan',
      },
      req,
    );
    expect(registration.register).toHaveBeenCalledWith(
      expect.objectContaining({ firstSource: 'pameran', lastSource: 'meta-iklan' }),
    );
  });

  it('verifyOtp() forwards phone/code/purpose and returns a session', async () => {
    const res = await controller.verifyOtp(
      { phone: '+628123456789', code: '123456', purpose: OtpPurpose.REGISTRATION },
      req,
    );
    expect(otpVerification.verify).toHaveBeenCalledWith({
      phone: '+628123456789',
      code: '123456',
      purpose: OtpPurpose.REGISTRATION,
      context: CONTEXT,
    });
    expect(res).toMatchObject({ accessToken: 'at', refreshToken: 'rt' });
  });

  it('resendOtp() forwards phone/purpose and returns a fresh challenge', async () => {
    const res = await controller.resendOtp(
      { phone: '+628123456789', purpose: OtpPurpose.LOGIN },
      req,
    );
    expect(otpVerification.resend).toHaveBeenCalledWith({
      phone: '+628123456789',
      purpose: OtpPurpose.LOGIN,
      context: CONTEXT,
    });
    expect(res).toEqual(CHALLENGE_RESPONSE);
  });

  it('login() requests an OTP challenge for the phone', async () => {
    const res = await controller.login({ phone: '+628123456789' }, req);
    expect(login.requestLogin).toHaveBeenCalledWith({
      phone: '+628123456789',
      context: CONTEXT,
    });
    expect(res).toEqual(CHALLENGE_RESPONSE);
  });

  it('login() forwards the campaign codes (HD-8)', async () => {
    await controller.login({ phone: '+628123456789', firstSource: 'pameran', lastSource: 'qr' }, req);
    expect(login.requestLogin).toHaveBeenCalledWith(
      expect.objectContaining({ firstSource: 'pameran', lastSource: 'qr' }),
    );
  });

  it('login() forwards sessionDrop and only well-formed app headers', async () => {
    const withHeaders = (headers: Record<string, unknown>): Request =>
      ({ ...req, headers: { ...req.headers, ...headers } }) as unknown as Request;
    await controller.login(
      { phone: '+628123456789', sessionDrop: 'lock_sms' },
      withHeaders({ 'x-app-id': 'id.hydromart.ops', 'x-app-version': '11301' }),
    );
    expect(login.requestLogin).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionDrop: 'lock_sms', appId: 'id.hydromart.ops', appVersion: '11301' }),
    );
    await controller.login(
      { phone: '+628123456789' },
      withHeaders({ 'x-app-id': 'evil.app', 'x-app-version': '1.2.3' }),
    );
    const bad = login.requestLogin.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(bad.appId).toBeUndefined();
    expect(bad.appVersion).toBeUndefined();
    await controller.login({ phone: '+628123456789' }, req);
    const none = login.requestLogin.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(none.appId).toBeUndefined();
    expect(none.appVersion).toBeUndefined();
    expect(none.sessionDrop).toBeUndefined();
  });

  it('login() passes a staff door through to the service', async () => {
    await controller.login({ phone: '+628123456789', audience: 'STAFF' }, req);
    expect(login.requestLogin).toHaveBeenCalledWith({
      phone: '+628123456789',
      audience: 'STAFF',
      context: CONTEXT,
    });
  });

  it('refresh() rotates the refresh token', async () => {
    const res = await controller.refresh({ refreshToken: 'rt' }, req);
    expect(tokens.refresh).toHaveBeenCalledWith({ refreshToken: 'rt', context: CONTEXT });
    expect(res).toMatchObject({ refreshToken: 'rt' });
  });
});
