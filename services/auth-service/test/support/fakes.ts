import { ConfigService } from '@nestjs/config';

import { Customer } from '../../src/domain/customer/customer.entity';
import { CustomerStatus } from '../../src/domain/customer/customer-status.enum';
import { Role } from '../../src/domain/customer/role.enum';
import { OtpPurpose } from '../../src/domain/otp/otp-purpose.enum';
import { AuthConfigService } from '../../src/config/auth-config.service';
import {
  AccessTokenClaims,
  AccessTokenSignerPort,
  SignedAccessToken,
} from '../../src/application/ports/access-token-signer.port';
import { ClockPort } from '../../src/application/ports/clock.port';
import { TotpCredentialRecord, TotpRepository } from '../../src/application/ports/totp.repository';
import { CryptoPort } from '../../src/application/ports/crypto.port';
import {
  CreateCustomerData,
  CustomerRepository,
} from '../../src/application/ports/customer.repository';
import {
  OtpDeliveryPort,
  OtpGatewayRejectedError,
  OtpGatewayUnreachableError,
  OtpMessage,
} from '../../src/application/ports/otp-delivery.port';
import {
  CreateOtpTokenData,
  OtpIssueOutcome,
  OtpTokenRecord,
  OtpTokenRepository,
  PHONE_CHANGE_DAILY_PER_TARGET,
} from '../../src/application/ports/otp-token.repository';
import {
  CreateRefreshTokenData,
  RefreshTokenRecord,
  RefreshTokenRepository,
} from '../../src/application/ports/refresh-token.repository';
import { ConsentRecord } from '../../src/domain/data-subject/consent';
import {
  ConsentRepository,
  RecordConsentData,
} from '../../src/application/ports/consent.repository';
import {
  AuditLogEntry,
  AuditLogListItem,
  AuditLogQuery,
  AuditLogRepository,
} from '../../src/application/ports/audit-log.repository';
import { AUDIT_CATEGORIES } from '../../src/application/services/audit.service';

let idCounter = 0;
const nextId = (prefix: string): string => `${prefix}-${(idCounter += 1)}`;

/** Deterministic clock for time-dependent assertions. */
export class FakeClock implements ClockPort {
  constructor(private current: Date = new Date('2026-01-01T00:00:00.000Z')) {}
  now(): Date {
    return new Date(this.current);
  }
  advance(seconds: number): void {
    this.current = new Date(this.current.getTime() + seconds * 1000);
  }
  set(date: Date): void {
    this.current = date;
  }
}

/** Deterministic crypto: reversible "hashes" so tests can assert without bcrypt cost. */
export class FakeCrypto implements CryptoPort {
  public fixedCode = '123456';
  private tokenSeq = 0;

  generateNumericCode(length: number): string {
    return this.fixedCode.slice(0, length).padEnd(length, '0');
  }
  generateOpaqueToken(): string {
    this.tokenSeq += 1;
    return `opaque-${this.tokenSeq}`;
  }
  async hashSecret(value: string): Promise<string> {
    return `hashed:${value}`;
  }
  async verifySecret(value: string, hash: string): Promise<boolean> {
    return hash === `hashed:${value}`;
  }
  hashToken(value: string): string {
    return `hmac:${value}`;
  }
  uuid(): string {
    return nextId('uuid');
  }
}

export class FakeOtpDelivery implements OtpDeliveryPort {
  public readonly sent: OtpMessage[] = [];
  public shouldFail = false;
  /** Which kind: a gateway that answered "no", or one that did not answer at all. */
  /** `raw` throws something that is not an Error at all — adapters can, and the service
   *  has to render it without crashing on a missing `.message`. */
  public failMode: 'rejected' | 'unreachable' | 'raw' = 'rejected';
  async send(message: OtpMessage): Promise<void> {
    if (this.shouldFail) {
      if (this.failMode === 'raw') throw 'gateway exploded';
      throw this.failMode === 'rejected'
        ? new OtpGatewayRejectedError('test')
        : new OtpGatewayUnreachableError('test');
    }
    this.sent.push(message);
  }
  get lastCode(): string | undefined {
    return this.sent.at(-1)?.code;
  }
}

export class FakeAccessTokenSigner implements AccessTokenSignerPort {
  async sign(claims: AccessTokenClaims): Promise<SignedAccessToken> {
    return { token: `access:${claims.sub}`, expiresIn: 900 };
  }
}

export class InMemoryCustomerRepository implements CustomerRepository {
  public readonly rows = new Map<string, ReturnType<Customer['toProps']>>();

  seed(customer: Customer): void {
    this.rows.set(customer.id, customer.toProps());
  }

  async findById(id: string): Promise<Customer | null> {
    const props = this.rows.get(id);
    return props ? Customer.fromPersistence({ ...props }) : null;
  }
  async findByIds(ids: string[]): Promise<Customer[]> {
    return ids
      .map((id) => this.rows.get(id))
      .filter((props): props is NonNullable<typeof props> => props != null)
      .map((props) => Customer.fromPersistence({ ...props }));
  }
  async findByPhone(phone: string): Promise<Customer | null> {
    for (const props of this.rows.values()) {
      if (props.phone === phone) {
        return Customer.fromPersistence({ ...props });
      }
    }
    return null;
  }
  async findByEmail(email: string): Promise<Customer | null> {
    for (const props of this.rows.values()) {
      if (props.email === email) {
        return Customer.fromPersistence({ ...props });
      }
    }
    return null;
  }
  async findByGoogleSub(googleSub: string): Promise<Customer | null> {
    for (const props of this.rows.values()) {
      if (props.googleSub === googleSub) {
        return Customer.fromPersistence({ ...props });
      }
    }
    return null;
  }
  async create(data: CreateCustomerData): Promise<Customer> {
    const now = new Date();
    const customer = Customer.fromPersistence({
      id: nextId('cust'),
      phone: data.phone,
      email: data.email,
      fullName: data.fullName,
      role: data.role,
      status: CustomerStatus.PENDING_VERIFICATION,
      googleSub: null,
      avatarUrl: null,
      assignedDepotId: data.assignedDepotId ?? null,
      vehicleType: data.vehicleType ?? null,
      plateNumber: data.plateNumber ?? null,
      phoneVerifiedAt: null,
      lastLoginAt: null,
      createdAt: now,
      updatedAt: now,
    });
    this.rows.set(customer.id, customer.toProps());
    return customer;
  }
  async movePhone(id: string, from: string, to: string): Promise<Customer | null> {
    const props = this.rows.get(id);
    if (props?.phone !== from || props.status === CustomerStatus.DELETED) return null;
    this.rows.set(id, { ...props, phone: to });
    return this.findById(id);
  }
  async save(customer: Customer): Promise<Customer> {
    // Not the phone of an account that exists: only `movePhone` writes that.
    const props = customer.toProps();
    this.rows.set(customer.id, { ...props, phone: this.rows.get(customer.id)?.phone ?? props.phone });
    return customer;
  }
  async listStaff(
    page: number,
    limit: number,
    role?: Role,
    depotId?: string,
    search?: string,
  ): Promise<{ items: Customer[]; total: number }> {
    const term = search?.trim().toLowerCase();
    const all = [...this.rows.values()]
      .filter((p) => p.status !== CustomerStatus.DELETED)
      .filter((p) => (role ? p.role === role : p.role !== Role.CUSTOMER))
      .filter((p) => (depotId ? p.assignedDepotId === depotId : true))
      // Models the repository's OR predicate, so a search test cannot pass against
      // a repository that ignores the term.
      .filter((p) =>
        term
          ? (p.fullName ?? '').toLowerCase().includes(term) || p.phone.toLowerCase().includes(term)
          : true,
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const items = all
      .slice((page - 1) * limit, page * limit)
      .map((p) => Customer.fromPersistence({ ...p }));
    return { items, total: all.length };
  }

  async countCustomersCreated(from?: Date, to?: Date): Promise<number> {
    return [...this.rows.values()].filter(
      (p) =>
        p.status !== CustomerStatus.DELETED &&
        p.role === Role.CUSTOMER &&
        (!from || p.createdAt >= from) &&
        (!to || p.createdAt < to),
    ).length;
  }

  /**
   * The guard and the write together, as the port promises (B-4). In-process there is no
   * concurrency to lose the race to — what the fake has to preserve is that the count is
   * ACTIVE super admins only, and that a refusal writes nothing.
   */
  async markDeletedGuardingLastSuperAdmin(
    customerId: string,
  ): Promise<'deleted' | 'last-super-admin' | 'not-found'> {
    const props = this.rows.get(customerId);
    if (!props) return 'not-found';
    if (props.role === Role.SUPER_ADMIN) {
      const others = [...this.rows.values()].filter(
        (p) =>
          p.id !== customerId && p.role === Role.SUPER_ADMIN && p.status === CustomerStatus.ACTIVE,
      );
      if (others.length === 0) return 'last-super-admin';
    }
    this.rows.set(customerId, { ...props, status: CustomerStatus.DELETED });
    return 'deleted';
  }

  async suspendGuardingLastSuperAdmin(
    customerId: string,
  ): Promise<'suspended' | 'last-super-admin' | 'not-found'> {
    const props = this.rows.get(customerId);
    if (!props) return 'not-found';
    if (props.role === Role.SUPER_ADMIN) {
      const others = [...this.rows.values()].filter(
        (p) =>
          p.id !== customerId && p.role === Role.SUPER_ADMIN && p.status === CustomerStatus.ACTIVE,
      );
      if (others.length === 0) return 'last-super-admin';
    }
    if (props.status !== CustomerStatus.DELETED) {
      this.rows.set(customerId, { ...props, status: CustomerStatus.SUSPENDED });
    }
    return 'suspended';
  }
}

export class InMemoryOtpTokenRepository implements OtpTokenRepository {
  public readonly rows: OtpTokenRecord[] = [];

  async deleteExpiredBefore(cutoff: Date): Promise<number> {
    const keep = this.rows.filter((r) => r.expiresAt >= cutoff);
    const n = this.rows.length - keep.length;
    this.rows.splice(0, this.rows.length, ...keep);
    return n;
  }

  // Mirrors the DB's now()-generated createdAt. Accepts a clock so tests that use a
  // FakeClock keep createdAt consistent with the time the service reasons about.
  //
  // `sessions` is the refresh-token fake to read "an address this account signed in from" off, as
  // the Prisma repository reads `refresh_tokens`. Left out, no address is known and the per-number
  // cap has no exception.
  constructor(
    private readonly now: () => Date = () => new Date(),
    private readonly sessions: Pick<InMemoryRefreshTokenRepository, 'rows'> | null = null,
  ) {}

  async create(data: CreateOtpTokenData): Promise<OtpTokenRecord> {
    const record: OtpTokenRecord = {
      id: nextId('otp'),
      customerId: data.customerId,
      purpose: data.purpose,
      codeHash: data.codeHash,
      targetPhone: data.targetPhone ?? null,
      requestIp: data.requestIp ?? null,
      signupStatement: data.signupStatement ?? null,
      expiresAt: data.expiresAt,
      attempts: 0,
      consumedAt: null,
      createdAt: this.now(),
    };
    this.rows.push(record);
    return record;
  }
  async issueExclusive(
    data: CreateOtpTokenData,
    cooldownSeconds: number,
    now: Date,
    dailyMax: number,
    dailyMaxPerIp: number,
  ): Promise<OtpIssueOutcome> {
    // AUTH-1: the same rule as the Prisma repository, in the same order: the customer's challenges
    // of ANY purpose in the 24 hours before `now`, counted before anything is written; then the
    // ones asked for from this address. At the per-number cap, only an address the customer has a
    // session from in the last 30 days is let past it.
    const since = now.getTime() - 24 * 60 * 60 * 1000;
    // F-002: per number moved to, and no known-address exception below.
    if (data.purpose === OtpPurpose.PHONE_CHANGE && data.targetPhone) {
      const toTarget = this.rows.filter(
        (r) =>
          r.purpose === data.purpose && r.targetPhone === data.targetPhone && r.createdAt.getTime() > since,
      );
      if (toTarget.length >= PHONE_CHANGE_DAILY_PER_TARGET) return { dailyLimitReached: true };
    }
    const phoneChange =
      data.purpose === OtpPurpose.PHONE_CHANGE || data.purpose === OtpPurpose.PHONE_CHANGE_OLD;
    const today = this.rows.filter(
      (r) => r.customerId === data.customerId && r.createdAt.getTime() > since,
    );
    if (today.length >= dailyMax) {
      const knownSince = now.getTime() - 30 * 24 * 60 * 60 * 1000;
      const known = this.sessions?.rows.some(
        (s) =>
          !phoneChange &&
          s.customerId === data.customerId &&
          !!data.requestIp &&
          s.ipAddress === data.requestIp &&
          s.createdAt.getTime() > knownSince,
      );
      if (!known) return { dailyLimitReached: true };
    }
    if (data.requestIp && today.filter((r) => r.requestIp === data.requestIp).length >= dailyMaxPerIp) {
      return { dailyLimitReached: true };
    }
    const existing = await this.findActive(data.customerId, data.purpose);
    if (existing) {
      const remaining = Math.ceil(cooldownSeconds - (now.getTime() - existing.createdAt.getTime()) / 1000);
      if (remaining > 0) return { cooldownRemaining: remaining };
      await this.consumeAllForPurpose(data.customerId, data.purpose, now);
    }
    return { token: await this.create(data) };
  }
  async findActive(customerId: string, purpose: OtpPurpose): Promise<OtpTokenRecord | null> {
    const active = this.rows
      .filter((r) => r.customerId === customerId && r.purpose === purpose && !r.consumedAt)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return active[0] ? { ...active[0] } : null;
  }
  async attemptsSince(customerId: string, purpose: OtpPurpose, since: Date): Promise<number> {
    return this.rows
      .filter((r) => r.customerId === customerId && r.purpose === purpose && r.createdAt > since)
      .reduce((sum, r) => sum + r.attempts, 0);
  }
  async claimAttempt(id: string, maxAttempts: number): Promise<boolean> {
    const row = this.rows.find((r) => r.id === id && !r.consumedAt && r.attempts < maxAttempts);
    if (!row) return false;
    row.attempts += 1;
    return true;
  }
  async markConsumed(id: string, consumedAt: Date): Promise<boolean> {
    const row = this.rows.find((r) => r.id === id);
    if (!row || row.consumedAt) return false;
    row.consumedAt = consumedAt;
    return true;
  }
  async consumeAllForPurpose(customerId: string, purpose: OtpPurpose, at: Date): Promise<void> {
    this.rows
      .filter((r) => r.customerId === customerId && r.purpose === purpose && !r.consumedAt)
      .forEach((r) => {
        r.consumedAt = at;
      });
  }
}

export class InMemoryRefreshTokenRepository implements RefreshTokenRepository {
  public readonly rows: RefreshTokenRecord[] = [];

  async deleteExpiredBefore(cutoff: Date): Promise<number> {
    const keep = this.rows.filter((r) => r.expiresAt >= cutoff);
    const n = this.rows.length - keep.length;
    this.rows.splice(0, this.rows.length, ...keep);
    return n;
  }

  async create(data: CreateRefreshTokenData): Promise<RefreshTokenRecord> {
    const record: RefreshTokenRecord = {
      id: nextId('rt'),
      customerId: data.customerId,
      tokenHash: data.tokenHash,
      familyId: data.familyId,
      expiresAt: data.expiresAt,
      revokedAt: null,
      replacedById: null,
      userAgent: data.userAgent,
      ipAddress: data.ipAddress,
      createdAt: data.createdAt,
    };
    this.rows.push(record);
    return { ...record };
  }
  async rotate(
    oldId: string,
    at: Date,
    data: CreateRefreshTokenData,
  ): Promise<RefreshTokenRecord | null> {
    const old = this.rows.find((r) => r.id === oldId);
    if (!old || old.revokedAt) return null;
    const child = await this.create(data);
    old.revokedAt = at;
    old.replacedById = child.id;
    return child;
  }
  async findByTokenHash(tokenHash: string): Promise<RefreshTokenRecord | null> {
    const row = this.rows.find((r) => r.tokenHash === tokenHash);
    return row ? { ...row } : null;
  }
  async revoke(id: string, at: Date, replacedById?: string): Promise<void> {
    const row = this.rows.find((r) => r.id === id);
    // Mirrors the real repo: never stamp over a token that is already revoked.
    if (row && !row.revokedAt) {
      row.revokedAt = at;
      row.replacedById = replacedById ?? null;
    }
  }
  async revokeFamily(familyId: string, at: Date): Promise<void> {
    this.rows
      .filter((r) => r.familyId === familyId && !r.revokedAt)
      .forEach((r) => {
        r.revokedAt = at;
      });
  }
  async revokeAllForCustomer(customerId: string, at: Date): Promise<void> {
    this.rows
      .filter((r) => r.customerId === customerId && !r.revokedAt)
      .forEach((r) => {
        r.revokedAt = at;
      });
  }
  async listActiveForCustomer(customerId: string, now: Date): Promise<RefreshTokenRecord[]> {
    return this.rows
      .filter(
        (r) => r.customerId === customerId && !r.revokedAt && r.expiresAt.getTime() > now.getTime(),
      )
      .map((r) => ({ ...r }));
  }
}

export class InMemoryAuditLogRepository implements AuditLogRepository {
  public readonly entries: AuditLogEntry[] = [];
  public shouldFail = false;
  /** Rows the fake has been asked to delete, so a purge test can assert the cutoff. */
  public purgedBefore: Date | null = null;
  public purgedLongKeepBefore: Date | undefined;
  async deleteOlderThan(cutoff: Date, longKeepCutoff?: Date): Promise<number> {
    this.purgedBefore = cutoff;
    this.purgedLongKeepBefore = longKeepCutoff;
    return this.entries.length;
  }
  async record(entry: AuditLogEntry): Promise<void> {
    if (this.shouldFail) {
      throw new Error('audit failure');
    }
    this.entries.push(entry);
  }
  async list(
    query: AuditLogQuery,
  ): Promise<{ items: AuditLogListItem[]; total: number; nextCursor: string | null }> {
    const category = query.type ? AUDIT_CATEGORIES[query.type] : undefined;
    const all = this.entries
      .filter((e) => !query.action || e.action === query.action)
      .filter((e) => !query.customerId || e.customerId === query.customerId)
      .filter((e) => query.success === undefined || e.success === query.success)
      .filter((e) => !query.kinds?.length || query.kinds.includes(e.kind ?? 'CHANGE'))
      .filter(
        (e) =>
          !query.depotId ||
          (e.metadata as { depotId?: string } | undefined)?.depotId === query.depotId,
      )
      .filter((e) => !category || category.some((s) => e.action.toLowerCase().includes(s)))
      .map((e, i): AuditLogListItem => ({
        id: `audit-${i}`,
        customerId: e.customerId,
        action: e.action,
        success: e.success,
        ipAddress: e.ipAddress,
        userAgent: e.userAgent,
        metadata: (e.metadata ?? null) as Record<string, unknown> | null,
        kind: e.kind ?? 'CHANGE',
        longKeep: e.longKeep ?? false,
        createdAt: new Date(),
        actorEmail: null,
        actorName: null,
        actorRole: null,
      }))
      .reverse();
    // Models the real repository: a cursor seeks past that row and ignores `page`.
    const start = query.cursor
      ? all.findIndex((e) => e.id === query.cursor) + 1
      : (query.page - 1) * query.limit;
    const items = all.slice(start, start + query.limit);
    return {
      items,
      total: all.length,
      nextCursor: items.length === query.limit ? (items[items.length - 1]?.id ?? null) : null,
    };
  }
  actions(): string[] {
    return this.entries.map((e) => e.action);
  }
}

/** Build a real AuthConfigService backed by an in-memory env map. */
export function buildTestConfig(overrides: Record<string, string> = {}): AuthConfigService {
  const env: Record<string, string> = {
    NODE_ENV: 'test',
    AUTH_SERVICE_PORT: '3001',
    AUTH_DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=public',
    JWT_ACCESS_SECRET: 'test-access-secret-that-is-long-enough-01',
    JWT_REFRESH_SECRET: 'test-refresh-secret-that-is-long-enough-1',
    JWT_ACCESS_TTL: '900',
    JWT_REFRESH_TTL: '2592000',
    OTP_TTL_SECONDS: '300',
    OTP_LENGTH: '6',
    OTP_MAX_ATTEMPTS: '5',
    OTP_RESEND_COOLDOWN_SECONDS: '60',
    OTP_DAILY_MAX_PER_NUMBER: '10',
    OTP_DAILY_MAX_PER_NUMBER_IP: '10',
    OTP_DELIVERY_CHANNEL: 'console',
    OTP_PEPPER: 'test-otp-pepper-value',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
    RATE_LIMIT_TTL_SECONDS: '60',
    RATE_LIMIT_MAX: '100',
    ...overrides,
  };
  const fakeConfigService = {
    get: <T>(key: string, fallback?: T): T => (env[key] as unknown as T) ?? (fallback as T),
    getOrThrow: (key: string): string => {
      const value = env[key];
      if (value === undefined) {
        throw new Error(`Missing config ${key}`);
      }
      return value;
    },
  };
  return new AuthConfigService(fakeConfigService as unknown as ConfigService);
}

export const resetIdCounter = (): void => {
  idCounter = 0;
};

/** Build a customer entity with sensible defaults for tests. */
export function makeCustomer(overrides: Partial<ReturnType<Customer['toProps']>> = {}): Customer {
  const now = new Date();
  return Customer.fromPersistence({
    id: nextId('cust'),
    phone: '+6281234567890',
    email: null,
    fullName: null,
    role: Role.CUSTOMER,
    status: CustomerStatus.ACTIVE,
    googleSub: null,
    avatarUrl: null,
    assignedDepotId: null,
    vehicleType: null,
    plateNumber: null,
    phoneVerifiedAt: now,
    lastLoginAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
}

/** In-memory consent ledger: append-only, exactly like the Prisma repository. */
export class InMemoryConsentRepository implements ConsentRepository {
  public readonly rows: ConsentRecord[] = [];
  private seq = 0;

  async record(data: RecordConsentData): Promise<ConsentRecord> {
    const row: ConsentRecord = {
      id: `consent-${++this.seq}`,
      ...data,
      // Monotonic stamps so "newest wins" is deterministic in tests.
      recordedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, this.seq)),
    };
    this.rows.push(row);
    return { ...row };
  }

  async recordMany(entries: RecordConsentData[]): Promise<ConsentRecord[]> {
    const out: ConsentRecord[] = [];
    for (const entry of entries) out.push(await this.record(entry));
    return out;
  }

  async listForCustomer(customerId: string): Promise<ConsentRecord[]> {
    return this.rows.filter((r) => r.customerId === customerId).map((r) => ({ ...r }));
  }

  async restrictedAmong(customerIds: string[]): Promise<string[]> {
    return customerIds.filter(
      (id) => this.rows.filter((r) => r.customerId === id && r.purpose === 'RESTRICTION').at(-1)?.granted,
    );
  }
}

/**
 * CA-2-06: the idle-session limit, as auth-service sees it.
 *
 * `null` by default — no limit — because that is what an unconfigured environment and an
 * unreachable admin-service both mean, and it is the shape every existing suite expects.
 */
export class FakeSecurityPolicy {
  minutes: number | null = null;
  calls = 0;

  async idleTimeoutMinutes(): Promise<number | null> {
    this.calls += 1;
    return this.minutes;
  }
}

/** HD-4: the authenticator rows, with the same guarded-write answers as the Prisma adapter. */
export class InMemoryTotpRepository implements TotpRepository {
  readonly rows = new Map<string, TotpCredentialRecord>();
  readonly codes: { customerId: string; codeHash: string; usedAt: Date | null }[] = [];

  async find(customerId: string): Promise<TotpCredentialRecord | null> {
    const row = this.rows.get(customerId);
    return row ? { ...row } : null;
  }
  async startEnrolment(customerId: string, secretSealed: string): Promise<boolean> {
    if (this.rows.get(customerId)?.confirmedAt) return false;
    this.rows.set(customerId, {
      customerId,
      secretSealed,
      confirmedAt: null,
      lastStep: null,
      failedAttempts: 0,
      lockedUntil: null,
    });
    return true;
  }
  async confirm(customerId: string, step: number, at: Date, hashes: string[]): Promise<boolean> {
    const row = this.rows.get(customerId);
    if (!row || row.confirmedAt) return false;
    Object.assign(row, { confirmedAt: at, lastStep: step, failedAttempts: 0, lockedUntil: null });
    for (const codeHash of hashes) this.codes.push({ customerId, codeHash, usedAt: null });
    return true;
  }
  async acceptStep(customerId: string, step: number): Promise<boolean> {
    const row = this.rows.get(customerId);
    if (!row?.confirmedAt || (row.lastStep !== null && row.lastStep >= step)) return false;
    Object.assign(row, { lastStep: step, failedAttempts: 0, lockedUntil: null });
    return true;
  }
  async spendRecoveryCode(customerId: string, codeHash: string, at: Date): Promise<boolean> {
    const code = this.codes.find(
      (c) => c.customerId === customerId && c.codeHash === codeHash && !c.usedAt,
    );
    if (!code) return false;
    code.usedAt = at;
    Object.assign(this.rows.get(customerId)!, { failedAttempts: 0, lockedUntil: null });
    return true;
  }
  async countRecoveryCodesLeft(customerId: string): Promise<number> {
    return this.codes.filter((c) => c.customerId === customerId && !c.usedAt).length;
  }
  async claimAttempt(customerId: string, now: Date): Promise<number | null> {
    const row = this.rows.get(customerId);
    if (!row || (row.lockedUntil && row.lockedUntil > now)) return null;
    row.failedAttempts += 1;
    return row.failedAttempts;
  }
  async lock(customerId: string, until: Date): Promise<void> {
    const row = this.rows.get(customerId);
    if (row) Object.assign(row, { failedAttempts: 0, lockedUntil: until });
  }
  async remove(customerId: string): Promise<boolean> {
    for (let i = this.codes.length - 1; i >= 0; i -= 1) {
      if (this.codes[i]!.customerId === customerId) this.codes.splice(i, 1);
    }
    return this.rows.delete(customerId);
  }
}
