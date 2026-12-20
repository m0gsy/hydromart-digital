import { Injectable } from '@nestjs/common';

import { OtpPurpose } from '../../../domain/otp/otp-purpose.enum';
import {
  CreateOtpTokenData,
  OtpIssueOutcome,
  OtpTokenRecord,
  OtpTokenRepository,
} from '../../../application/ports/otp-token.repository';
import { PrismaService } from '../prisma.service';
import { toDomainOtpPurpose, toPrismaOtpPurpose } from '../mappers';

/** AUTH-1: the window the daily cap counts over. */
const DAY_MS = 24 * 60 * 60 * 1000;

interface OtpTokenRow {
  id: string;
  customerId: string;
  purpose: string;
  codeHash: string;
  targetPhone: string | null;
  requestIp?: string | null;
  expiresAt: Date;
  attempts: number;
  consumedAt: Date | null;
  createdAt: Date;
}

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
      const issuedToday = await tx.otpToken.count({
        where: { customerId: data.customerId, createdAt: { gt: since } },
      });
      if (issuedToday >= dailyMax) return { dailyLimitReached: true };
      // AUTH-1 (20 Dec): and the share of them one address may spend, so a stranger cannot spend
      // the owner's whole day. Same lock, same window, same customer rows.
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
