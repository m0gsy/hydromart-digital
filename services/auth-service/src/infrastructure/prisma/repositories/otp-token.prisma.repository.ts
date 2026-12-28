import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { OtpPurpose } from '../../../domain/otp/otp-purpose.enum';
import {
  CreateOtpTokenData,
  OtpIssueOutcome,
  OtpTokenRecord,
  OtpTokenRepository,
  PHONE_CHANGE_DAILY_PER_TARGET,
  SignupStatement,
} from '../../../application/ports/otp-token.repository';
import { PrismaService } from '../prisma.service';
import { toDomainOtpPurpose, toPrismaOtpPurpose } from '../mappers';

/** AUTH-1: the window the daily cap counts over. */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * AUTH-1 (21 Dec): how far back a sign-in vouches for the address it came from. A session lives
 * 30 days (`JWT_REFRESH_TTL`) and each refresh-token row keeps the address it was minted from, so
 * a row younger than this is an address the account really used.
 */
// ponytail: not configurable. It is the session lifetime, not a tuning knob; move it with the TTL.
const TRUSTED_ADDRESS_MS = 30 * DAY_MS;

interface OtpTokenRow {
  id: string;
  customerId: string;
  purpose: string;
  codeHash: string;
  targetPhone: string | null;
  requestIp?: string | null;
  signupStatement?: Prisma.JsonValue;
  expiresAt: Date;
  attempts: number;
  consumedAt: Date | null;
  createdAt: Date;
}

/** Left out rather than null: Prisma has two nulls for a JSON column, and the default is the right one. */
const toJson = (said?: SignupStatement | null) =>
  (said ?? undefined) as Prisma.InputJsonObject | undefined;

@Injectable()
export class OtpTokenPrismaRepository implements OtpTokenRepository {
  constructor(private readonly prisma: PrismaService) {}

  private toRecord(row: OtpTokenRow): OtpTokenRecord {
    return {
      id: row.id,
      customerId: row.customerId,
      purpose: toDomainOtpPurpose(row.purpose as never),
      codeHash: row.codeHash,
      targetPhone: row.targetPhone,
      requestIp: row.requestIp ?? null,
      signupStatement: (row.signupStatement ?? null) as SignupStatement | null,
      expiresAt: row.expiresAt,
      attempts: row.attempts,
      consumedAt: row.consumedAt,
      createdAt: row.createdAt,
    };
  }

  async create(data: CreateOtpTokenData): Promise<OtpTokenRecord> {
    const row = await this.prisma.otpToken.create({
      data: {
        customerId: data.customerId,
        purpose: toPrismaOtpPurpose(data.purpose),
        codeHash: data.codeHash,
        targetPhone: data.targetPhone ?? null,
        requestIp: data.requestIp ?? null,
        signupStatement: toJson(data.signupStatement),
        expiresAt: data.expiresAt,
      },
    });
    return this.toRecord(row);
  }

  async issueExclusive(
    data: CreateOtpTokenData,
    cooldownSeconds: number,
    now: Date,
    dailyMax: number,
    dailyMaxPerIp: number,
  ): Promise<OtpIssueOutcome> {
    const purpose = toPrismaOtpPurpose(data.purpose);
    return this.prisma.$transaction(async (tx): Promise<OtpIssueOutcome> => {
      // AUTH-1: one lock per customer, not per purpose. The daily count below spans every purpose,
      // and a lock narrower than the count lets two purposes at once both read N-1 and both get in.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`otp:${data.customerId}`}, 0))`;
      // AUTH-1: counted by customer, which is one phone number (customers.phone is unique) and is
      // the leading column of the (customerId, purpose) index. Rows are never purged inside the
      // window: the purge clamps its cutoff to a day before now and compares expiresAt, which is
      // never earlier than createdAt. Checked before anything is written, so a refusal leaves the
      // code already on the customer's phone valid.
      const since = new Date(now.getTime() - DAY_MS);
      // F-002: see the port. `expiresAt` is never earlier than `createdAt`, and it is the one with an index.
      // Its own lock, because the one above is per account and this counts over all of them. Always taken
      // second, so two requests never wait for each other.
      if (data.purpose === OtpPurpose.PHONE_CHANGE && data.targetPhone) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`otp-target:${data.targetPhone}`}, 0))`;
        const toTarget = await tx.otpToken.count({
          where: { targetPhone: data.targetPhone, purpose, expiresAt: { gt: since }, createdAt: { gt: since } },
        });
        if (toTarget >= PHONE_CHANGE_DAILY_PER_TARGET) return { dailyLimitReached: true };
      }
      const phoneChange =
        data.purpose === OtpPurpose.PHONE_CHANGE || data.purpose === OtpPurpose.PHONE_CHANGE_OLD;
      const issuedToday = await tx.otpToken.count({
        where: { customerId: data.customerId, createdAt: { gt: since } },
      });
      if (issuedToday >= dailyMax) {
        // AUTH-1 (21 Dec): the per-number cap alone lets a stranger on many addresses spend the
        // whole day and lock the owner out. So once it is reached, an address this account has
        // signed in from within `TRUSTED_ADDRESS_MS` still gets a code, and everyone else is
        // refused. "Signed in from" is `refresh_tokens.ipAddress`: the request address when the
        // session was minted (OTP verify) or rotated (refresh); revoked rows count, they still
        // happened. The address comes from `getRequestContext`, which believes X-Forwarded-For
        // only from a private socket peer (Caddy -> gateway), so a caller cannot claim one. It is
        // read only here, so the common path pays nothing. Bounded by the per-address cap below.
        const knownAddress = data.requestIp && !phoneChange
          ? await tx.refreshToken.findFirst({
              where: {
                customerId: data.customerId,
                ipAddress: data.requestIp,
                createdAt: { gt: new Date(now.getTime() - TRUSTED_ADDRESS_MS) },
              },
              select: { id: true },
            })
          : null;
        if (!knownAddress) return { dailyLimitReached: true };
      }
      // AUTH-1 (20 Dec): and the share of them one address may spend, so a stranger cannot spend
      // the owner's whole day. Same lock, same window, same customer rows. It holds for a known
      // address too: a shared one (carrier NAT, a depot's Wi-Fi) vouches for less than a device.
      if (data.requestIp) {
        const fromThisIp = await tx.otpToken.count({
          where: { customerId: data.customerId, requestIp: data.requestIp, createdAt: { gt: since } },
        });
        if (fromThisIp >= dailyMaxPerIp) return { dailyLimitReached: true };
      }
      const existing = await tx.otpToken.findFirst({
        where: { customerId: data.customerId, purpose, consumedAt: null },
        orderBy: { createdAt: 'desc' },
      });
      if (existing) {
        const sinceIssued = (now.getTime() - existing.createdAt.getTime()) / 1000;
        const remaining = Math.ceil(cooldownSeconds - sinceIssued);
        if (remaining > 0) return { cooldownRemaining: remaining };
        await tx.otpToken.updateMany({
          where: { customerId: data.customerId, purpose, consumedAt: null },
          data: { consumedAt: now },
        });
      }
      const row = await tx.otpToken.create({
        data: {
          customerId: data.customerId,
          purpose,
          codeHash: data.codeHash,
          targetPhone: data.targetPhone ?? null,
          requestIp: data.requestIp ?? null,
          signupStatement: toJson(data.signupStatement),
          expiresAt: data.expiresAt,
        },
      });
      return { token: this.toRecord(row) };
    });
  }

  async findActive(customerId: string, purpose: OtpPurpose): Promise<OtpTokenRecord | null> {
    const row = await this.prisma.otpToken.findFirst({
      where: { customerId, purpose: toPrismaOtpPurpose(purpose), consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    return row ? this.toRecord(row) : null;
  }

  async attemptsSince(customerId: string, purpose: OtpPurpose, since: Date): Promise<number> {
    const { _sum } = await this.prisma.otpToken.aggregate({
      where: { customerId, purpose: toPrismaOtpPurpose(purpose), createdAt: { gt: since } },
      _sum: { attempts: true },
    });
    return _sum.attempts ?? 0;
  }

  async claimAttempt(id: string, maxAttempts: number): Promise<boolean> {
    // One conditional UPDATE: the row itself decides whether a guess was left. `update()`
    // on the id alone would let concurrent verifies each increment past the limit.
    const { count } = await this.prisma.otpToken.updateMany({
      where: { id, consumedAt: null, attempts: { lt: maxAttempts } },
      data: { attempts: { increment: 1 } },
    });
    return count > 0;
  }

  async markConsumed(id: string, consumedAt: Date): Promise<boolean> {
    const { count } = await this.prisma.otpToken.updateMany({
      where: { id, consumedAt: null },
      data: { consumedAt },
    });
    return count === 1;
  }

  async consumeAllForPurpose(customerId: string, purpose: OtpPurpose, at: Date): Promise<void> {
    await this.prisma.otpToken.updateMany({
      where: { customerId, purpose: toPrismaOtpPurpose(purpose), consumedAt: null },
      data: { consumedAt: at },
    });
  }

  async deleteExpiredBefore(cutoff: Date): Promise<number> {
    const { count } = await this.prisma.otpToken.deleteMany({ where: { expiresAt: { lt: cutoff } } });
    return count;
  }
}
