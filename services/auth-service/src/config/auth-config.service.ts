import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { MachineAccount, parseMachineAccounts } from './external-access';
import { parseTotpKey, totpKeys as deriveTotpKeys, TotpKeys } from '../infrastructure/security/totp';

export type OtpDeliveryChannel = 'console' | 'sms' | 'zenziva';

export interface OtpPolicy {
  ttlSeconds: number;
  length: number;
  maxAttempts: number;
  resendCooldownSeconds: number;
  /** AUTH-1: codes one number may be sent in any 24 hours, whatever they were for. */
  dailyMaxPerNumber: number;
  /** AUTH-1 (20 Dec): how many of those one requesting address may spend. */
  dailyMaxPerNumberIp: number;
}

export interface TokenPolicy {
  accessSecret: string;
  refreshSecret: string;
  accessTtlSeconds: number;
  refreshTtlSeconds: number;
}

/**
 * Strongly-typed accessor over validated configuration. Injecting this instead of
 * raw `ConfigService` gives call sites type safety and a single source of truth
 * for defaults (no magic numbers scattered across the codebase).
 */
@Injectable()
export class AuthConfigService {
  constructor(private readonly config: ConfigService) {}

  private num(key: string): number {
    return Number(this.config.getOrThrow(key));
  }

  private str(key: string): string {
    return String(this.config.getOrThrow(key));
  }

  get nodeEnv(): string {
    return this.config.get<string>('NODE_ENV', 'development');
  }

  get isProduction(): boolean {
    return this.nodeEnv === 'production';
  }

  get port(): number {
    return this.num('AUTH_SERVICE_PORT');
  }

  get otpPolicy(): OtpPolicy {
    return {
      ttlSeconds: this.num('OTP_TTL_SECONDS'),
      length: this.num('OTP_LENGTH'),
      maxAttempts: this.num('OTP_MAX_ATTEMPTS'),
      resendCooldownSeconds: this.num('OTP_RESEND_COOLDOWN_SECONDS'),
      dailyMaxPerNumber: this.num('OTP_DAILY_MAX_PER_NUMBER'),
      dailyMaxPerNumberIp: this.num('OTP_DAILY_MAX_PER_NUMBER_IP'),
    };
  }

  /**
   * J6: the phone numbers that get a fixed OTP, so a Play reviewer who cannot receive an
   * Indonesian SMS can still sign in. Null unless BOTH values are set — the feature has
   * to be impossible to half-enable, because half-enabled looks identical to working right
   * up until a reviewer tries it.
   *
   * A comma-separated list, not one number: the two binaries need two demo accounts (the
   * customer app a CUSTOMER, Ops a staff role) and one phone carries one role. With a
   * single slot the two Play reviews cannot run at the same time. One code covers all of
   * them — it is rotated the moment review ends, and per-number codes would only add a
   * way to mistype one.
   */
  /**
   * AUTH-8 — the Play reviewer's fixed code, and the date it stops working.
   *
   * A predictable credential for named numbers is a deliberate, documented trade for app
   * review. What made it a finding is that it had no end: the env var is set once for a
   * review that lasts days, and nothing ever turns it off again — it survives every deploy
   * until somebody remembers a variable nobody looks at.
   *
   * `REVIEWER_OTP_EXPIRES_AT` (ISO date) is that end, read on every issue rather than at
   * boot so the feature dies on its own schedule without a restart. Unset means unset: the
   * whole feature is off, because a backdoor whose expiry was forgotten is the exact thing
   * being fixed. An unparseable date is also off — a typo must fail closed.
   */
  get reviewerOtp(): { phones: string[]; code: string; expiresAt: Date } | null {
    const phones = this.config
      .get<string>('REVIEWER_PHONE', '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    const code = this.config.get<string>('REVIEWER_OTP_CODE', '').trim();
    const expiry = new Date(this.config.get<string>('REVIEWER_OTP_EXPIRES_AT', '').trim());
    if (!phones.length || !code || Number.isNaN(expiry.getTime())) return null;
    return { phones, code, expiresAt: expiry };
  }

  get otpDeliveryChannel(): OtpDeliveryChannel {
    return this.config.get<OtpDeliveryChannel>('OTP_DELIVERY_CHANNEL', 'console');
  }

  get otpPepper(): string {
    return this.str('OTP_PEPPER');
  }

  get tokenPolicy(): TokenPolicy {
    return {
      // Blank where the login tokens have a key pair (F-033).
      accessSecret: this.config.get<string>('JWT_ACCESS_SECRET', ''),
      refreshSecret: this.str('JWT_REFRESH_SECRET'),
      accessTtlSeconds: this.num('JWT_ACCESS_TTL'),
      refreshTtlSeconds: this.num('JWT_REFRESH_TTL'),
    };
  }

  /** F-033: the public keys a login token may be signed with (platform `userTokenKeys`). */
  get accessTokenPublicKeys(): string {
    return this.config.get<string>('ACCESS_TOKEN_PUBLIC_KEYS', '');
  }

  /** F-033: the private key this service signs login tokens with; blank = the shared secret. */
  get accessTokenSigningKey(): string {
    return this.config.get<string>('ACCESS_TOKEN_SIGNING_KEY', '');
  }

  /**
   * HD-3: the ES256 key that signs AI-web and machine tokens, and the one it replaced. A
   * blank signing key is the kill switch (see config/external-access.ts); the previous key
   * is only published, never used to sign, so tokens it signed stay valid for their last
   * fifteen minutes of a rotation.
   */
  get externalTokenKeys(): { signing: string; previous: string } {
    return {
      signing: this.config.get<string>('AI_TOKEN_SIGNING_KEY', '').trim(),
      previous: this.config.get<string>('AI_TOKEN_SIGNING_KEY_PREVIOUS', '').trim(),
    };
  }

  /**
   * AI-3b: the one address a handoff code may be sent to, the AI web's callback. Blank when
   * the AI web is not connected yet.
   */
  get aiWebReturnUrl(): string {
    return this.config.get<string>('AI_WEB_RETURN_URL', '').trim();
  }

  /** HD-3: the machine accounts (n8n). Validated at boot, so this cannot throw here. */
  get machineAccounts(): MachineAccount[] {
    const raw = this.config.get<string>('MACHINE_ACCOUNTS', '');
    // Parsed once per value, not on every unauthenticated machine/token request.
    if (this.machineCache?.raw !== raw) this.machineCache = { raw, accounts: parseMachineAccounts(raw) };
    return this.machineCache.accounts;
  }

  private machineCache: { raw: string; accounts: MachineAccount[] } | null = null;

  /** HD-4: the authenticator keys, or null when TOTP_ENCRYPTION_KEY is blank (feature off). */
  get totpKeys(): TotpKeys | null {
    const raw = this.config.get<string>('TOTP_ENCRYPTION_KEY', '').trim();
    if (!raw) return null;
    if (this.totpCache?.raw !== raw) this.totpCache = { raw, keys: deriveTotpKeys(parseTotpKey(raw)) };
    return this.totpCache.keys;
  }

  private totpCache: { raw: string; keys: TotpKeys } | null = null;

  get zenziva(): { baseUrl: string; userkey: string; passkey: string } {
    return {
      baseUrl: this.config.get<string>('ZENZIVA_BASE_URL', 'https://console.zenziva.net'),
      userkey: this.config.get<string>('ZENZIVA_USERKEY', ''),
      passkey: this.config.get<string>('ZENZIVA_PASSKEY', ''),
    };
  }

  get sms(): { baseUrl: string; token: string; senderId: string } {
    return {
      baseUrl: this.config.get<string>('SMS_API_BASE_URL', ''),
      token: this.config.get<string>('SMS_API_TOKEN', ''),
      senderId: this.config.get<string>('SMS_SENDER_ID', 'HYDROMART'),
    };
  }

  // crm-service base URL + shared internal-service key for the registration welcome.
  // Both blank in dev = welcome notification disabled (adapter no-ops, fail-open).
  get customerNotifications(): { crmUrl: string; internalKey: string } {
    return {
      crmUrl: this.config.get<string>('CRM_SERVICE_URL', ''),
      internalKey: this.config.get<string>('INTERNAL_SERVICE_KEY', ''),
    };
  }

  /**
   * CA-2-06: admin-service, for the idle-session limit head office set.
   *
   * Blank in dev = no idle limit, and the adapter says so rather than logging on every
   * refresh. In production a blank URL is still a fail-OPEN: the env-driven refresh TTL
   * bounds every session regardless, so the floor is a weaker limit, never none.
   */
  get securityPolicySource(): { adminServiceUrl: string; internalServiceKey: string } {
    return {
      adminServiceUrl: this.config.get<string>('ADMIN_SERVICE_URL', '').trim().replace(/\/+$/, ''),
      internalServiceKey: this.config.get<string>('INTERNAL_SERVICE_KEY', ''),
    };
  }

  /**
   * customer-service, for the PDP export/anonymise fan-out (item 13). A blank URL is a
   * hard failure at call time, not a silent skip: an export that quietly omits the
   * customer's addresses, or a deletion that leaves them behind, is worse than an error.
   */
  get customerData(): { customerUrl: string; internalKey: string } {
    return {
      customerUrl: this.config.get<string>('CUSTOMER_SERVICE_URL', ''),
      internalKey: this.config.get<string>('INTERNAL_SERVICE_KEY', ''),
    };
  }

  /**
   * hr-service, so an invited staff account also becomes an employee HR can pay and
   * roster. Blank URL fails the invite rather than creating half a person — the same
   * fail-closed rule hr-service already applies to AUTH_SERVICE_URL in the other
   * direction.
   */
  /**
   * Base URL of one peer, or an empty string when this environment does not reach it.
   *
   * The erasure registry needs six peers by name and has to be able to say "this one is
   * not configured here" — an unreachable owner is reported UNENFORCED, never skipped.
   */
  serviceUrl(envKey: string): string {
    return (this.config.get<string>(envKey) ?? '').replace(/\/+$/, '');
  }

  get hrDirectory(): { hrUrl: string; internalKey: string } {
    return {
      hrUrl: this.config.get<string>('HR_SERVICE_URL', ''),
      internalKey: this.config.get<string>('INTERNAL_SERVICE_KEY', ''),
    };
  }

  // Shared service-to-service secret guarding inbound internal endpoints
  // (e.g. cross-service audit ingest). Blank = those endpoints reject everything.
  get internalServiceKey(): string {
    return this.config.get<string>('INTERNAL_SERVICE_KEY', '');
  }

  get corsOrigins(): string[] {
    return this.config
      .get<string>('CORS_ALLOWED_ORIGINS', 'http://localhost:3000')
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0);
  }

  get rateLimit(): { ttlSeconds: number; limit: number } {
    return {
      ttlSeconds: this.num('RATE_LIMIT_TTL_SECONDS'),
      limit: this.num('RATE_LIMIT_MAX'),
    };
  }

  get storageLocalDir(): string {
    return this.config.get<string>('STORAGE_LOCAL_DIR', './var/uploads');
  }
  get storagePublicBaseUrl(): string {
    return this.config
      .get<string>('STORAGE_PUBLIC_BASE_URL', 'http://localhost:3001')
      .replace(/\/+$/, '');
  }
  get storageDriver(): 'local' | 's3' {
    return this.config.get<string>('STORAGE_DRIVER', 'local') === 's3' ? 's3' : 'local';
  }
  get s3(): {
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
  } {
    return {
      endpoint: this.config.getOrThrow<string>('STORAGE_S3_ENDPOINT'),
      region: this.config.get<string>('STORAGE_S3_REGION', 'auto'),
      bucket: this.config.getOrThrow<string>('STORAGE_S3_BUCKET'),
      accessKeyId: this.config.getOrThrow<string>('STORAGE_S3_ACCESS_KEY_ID'),
      secretAccessKey: this.config.getOrThrow<string>('STORAGE_S3_SECRET_ACCESS_KEY'),
    };
  }
}
