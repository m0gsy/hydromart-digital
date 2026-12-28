import { Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { AuditSelfRecorded } from '@hydromart/platform';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';

import { LoginService } from '../../application/services/login.service';
import { OtpVerificationService } from '../../application/services/otp-verification.service';
import { RegistrationService } from '../../application/services/registration.service';
import { TokenService } from '../../application/services/token.service';
import { getRequestContext } from '../../common/http/request-context';
import { Public } from '../../common/decorators/public.decorator';
import { AgeStatementRequiredError } from '../../domain/errors/auth.errors';
import { LoginDto } from './dto/login.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { RegisterDto } from './dto/register.dto';
import { ResendOtpDto } from './dto/resend-otp.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';
import { OtpChallengeResponseDto, SessionResponseDto } from './dto/responses.dto';

/** A request header, only when it is one string matching `pattern`; anything else is dropped. */
function header(req: Request, name: string, pattern: RegExp): string | undefined {
  const value = req.headers?.[name];
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

@ApiTags('Authentication')
@Controller({ path: 'auth', version: '1' })
export class AuthController {
  constructor(
    private readonly registration: RegistrationService,
    private readonly otpVerification: OtpVerificationService,
    private readonly loginService: LoginService,
    private readonly tokens: TokenService,
  ) {}

  @Public()
  @Post('register')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Register with a phone number and receive a verification code' })
  @ApiOkResponse({ type: OtpChallengeResponseDto })
  @AuditSelfRecorded('writes auth.register.requested itself')
  async register(@Body() dto: RegisterDto, @Req() req: Request): Promise<OtpChallengeResponseDto> {
    /*
     * F-021. An installed app is a frozen copy of the web app: one from before 1.26.0 shows no such
     * question, and refusing it would close signup on every phone that has not updated. 1.26.0 cannot
     * submit without the answer, so an app that sends none is an old one, and its account stays
     * "never asked" in the ledger. The exception goes when the oldest supported build is 1.26.0
     * (MOBILE_MIN_VERSION_CODE_BY_ID).
     */
    if (dto.ageStatement !== true && !header(req, 'x-app-id', /^id\.hydromart\.app$/)) {
      throw new AgeStatementRequiredError();
    }
    const result = await this.registration.register({
      phone: dto.phone,
      fullName: dto.fullName,
      email: dto.email,
      marketingConsent: dto.marketingConsent,
      ageStatement: dto.ageStatement,
      firstSource: dto.firstSource,
      lastSource: dto.lastSource,
      context: getRequestContext(req),
    });
    return OtpChallengeResponseDto.from(result);
  }

  @Public()
  @Post('otp/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify an OTP and receive an authenticated session' })
  @ApiOkResponse({ type: SessionResponseDto })
  @AuditSelfRecorded('writes auth.otp.verified / auth.otp.failed itself')
  async verifyOtp(@Body() dto: VerifyOtpDto, @Req() req: Request): Promise<SessionResponseDto> {
    const session = await this.otpVerification.verify({
      phone: dto.phone,
      code: dto.code,
      purpose: dto.purpose,
      context: getRequestContext(req),
    });
    return SessionResponseDto.from(session);
  }

  @Public()
  @Post('otp/resend')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Resend the verification code (subject to a cooldown)' })
  @ApiOkResponse({ type: OtpChallengeResponseDto })
  @AuditSelfRecorded('writes auth.otp.resent itself')
  async resendOtp(
    @Body() dto: ResendOtpDto,
    @Req() req: Request,
  ): Promise<OtpChallengeResponseDto> {
    const result = await this.otpVerification.resend({
      phone: dto.phone,
      purpose: dto.purpose,
      context: getRequestContext(req),
    });
    return OtpChallengeResponseDto.from(result);
  }

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Start a phone login by requesting an OTP' })
  @ApiOkResponse({ type: OtpChallengeResponseDto })
  @AuditSelfRecorded('writes auth.login.* itself, with the address and browser')
  async login(@Body() dto: LoginDto, @Req() req: Request): Promise<OtpChallengeResponseDto> {
    const result = await this.loginService.requestLogin({
      phone: dto.phone,
      audience: dto.audience,
      firstSource: dto.firstSource,
      lastSource: dto.lastSource,
      signupNotice: dto.signupNotice,
      sessionDrop: dto.sessionDrop,
      appId: header(req, 'x-app-id', /^id\.hydromart\.(app|ops)$/),
      appVersion: header(req, 'x-app-version', /^\d{1,9}$/),
      context: getRequestContext(req),
    });
    return OtpChallengeResponseDto.from(result);
  }

  @Public()
  @Post('token/refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rotate a refresh token and receive a new session' })
  @ApiOkResponse({ type: SessionResponseDto })
  @AuditSelfRecorded('writes auth.token.refreshed / reuse_detected itself')
  async refresh(@Body() dto: RefreshTokenDto, @Req() req: Request): Promise<SessionResponseDto> {
    const session = await this.tokens.refresh({
      refreshToken: dto.refreshToken,
      context: getRequestContext(req),
    });
    return SessionResponseDto.from(session);
  }
}
