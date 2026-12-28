import { randomUUID } from 'node:crypto';

import { OtpPurpose } from '../../src/domain/otp/otp-purpose.enum';
import { OtpTokenPrismaRepository } from '../../src/infrastructure/prisma/repositories/otp-token.prisma.repository';
import { describeRace, freshPrisma, race } from './db';

const PURPOSES = Object.values(OtpPurpose);

describeRace('OTP resend on real Postgres', () => {
  let drop: () => Promise<void>;
  let prisma: Awaited<ReturnType<typeof freshPrisma>>['prisma'];
  let repo: OtpTokenPrismaRepository;

  beforeAll(async () => {
    const db = await freshPrisma();
    drop = db.drop;
    prisma = db.prisma;
    repo = new OtpTokenPrismaRepository(prisma as never);
  });
  afterAll(async () => drop?.());

  it('eight simultaneous resends: one code is stored, the rest are told to wait', async () => {
    for (let i = 0; i < 5; i++) {
      const customer = await prisma.customer.create({
        data: { phone: `+62${Math.floor(Math.random() * 1e10)}` },
      });
      const now = new Date();
      const res = await race(
        Array.from({ length: 8 }, () => () =>
          repo.issueExclusive(
            {
              customerId: customer.id,
              purpose: OtpPurpose.LOGIN,
              codeHash: randomUUID(),
              expiresAt: new Date(now.getTime() + 300_000),
            },
            60,
            now,
            10,
            10,
          ),
        ),
      );
      const outs = res.map((r) => (r as PromiseFulfilledResult<Record<string, unknown>>).value);
      expect(outs.filter((o) => 'token' in o)).toHaveLength(1);
      expect(outs.filter((o) => 'cooldownRemaining' in o)).toHaveLength(7);
      expect(
        await prisma.otpToken.count({ where: { customerId: customer.id, consumedAt: null } }),
      ).toBe(1);
    }
  });

  /*
   * AUTH-1. The daily cap counts every purpose, and `/auth/otp/resend` lets the caller choose the
   * purpose, so all of them can arrive together. With a lock per (customer, purpose) each of them
   * reads the same count and every one gets in; the lock is the customer's, so exactly the cap does.
   */
  it('every purpose at once cannot get past the daily cap together', async () => {
    const customer = await prisma.customer.create({
      data: { phone: `+62${Math.floor(Math.random() * 1e10)}` },
    });
    const now = new Date();
    const res = await race(
      PURPOSES.map((purpose) => () =>
        repo.issueExclusive(
          {
            customerId: customer.id,
            purpose,
            codeHash: randomUUID(),
            expiresAt: new Date(now.getTime() + 300_000),
          },
          60,
          now,
          2,
          2,
        ),
      ),
    );
    const outs = res.map((r) => (r as PromiseFulfilledResult<Record<string, unknown>>).value);
    expect(outs.filter((o) => 'token' in o)).toHaveLength(2);
    expect(outs.filter((o) => 'dailyLimitReached' in o)).toHaveLength(PURPOSES.length - 2);
    expect(await prisma.otpToken.count({ where: { customerId: customer.id } })).toBe(2);
  });

  /*
   * AUTH-1 (20 Dec). One address asking for every purpose at once: the per-address count is
   * read under the same customer lock, so exactly its share gets in, while the per-number cap
   * still has room for the owner's own address.
   */
  it('every purpose at once from one address cannot get past its share', async () => {
    const customer = await prisma.customer.create({
      data: { phone: `+62${Math.floor(Math.random() * 1e10)}` },
    });
    const now = new Date();
    const res = await race(
      PURPOSES.map((purpose) => () =>
        repo.issueExclusive(
          {
            customerId: customer.id,
            purpose,
            codeHash: randomUUID(),
            expiresAt: new Date(now.getTime() + 300_000),
            requestIp: '203.0.113.9',
          },
          60,
          now,
          30,
          2,
        ),
      ),
    );
    const outs = res.map((r) => (r as PromiseFulfilledResult<Record<string, unknown>>).value);
    expect(outs.filter((o) => 'token' in o)).toHaveLength(2);
    expect(outs.filter((o) => 'dailyLimitReached' in o)).toHaveLength(PURPOSES.length - 2);

    // The owner, from another address, is not locked out by the stranger's two. Asked two minutes
    // later: createdAt is the database's now(), a moment after `now`, so the same instant would
    // still read as inside the LOGIN code's cooldown.
    const later = new Date(Date.now() + 120_000);
    const own = await repo.issueExclusive(
      {
        customerId: customer.id,
        purpose: OtpPurpose.LOGIN,
        codeHash: randomUUID(),
        expiresAt: new Date(later.getTime() + 300_000),
        requestIp: '198.51.100.4',
      },
      60,
      later,
      30,
      2,
    );
    expect('token' in own).toBe(true);
  });

  /*
   * AUTH-1 (21 Dec). Strangers on two addresses have spent the number's whole day (4 of 4). The
   * owner's address has a session in `refresh_tokens`, so it is let past the per-number cap, and
   * the per-address count read under the same lock still holds it to two even when every
   * purpose arrives at once. A stranger's fresh address gets nothing.
   */
  it('a known address passes the per-number cap, within its share, and a stranger does not', async () => {
    const customer = await prisma.customer.create({
      data: { phone: `+62${Math.floor(Math.random() * 1e10)}` },
    });
    const expiresAt = new Date(Date.now() + 300_000);
    for (const requestIp of ['203.0.113.1', '203.0.113.1', '203.0.113.2', '203.0.113.2']) {
      await prisma.otpToken.create({
        data: {
          customerId: customer.id,
          purpose: 'LOGIN',
          codeHash: randomUUID(),
          requestIp,
          expiresAt,
          consumedAt: new Date(),
        },
      });
    }
    await prisma.refreshToken.create({
      data: {
        customerId: customer.id,
        tokenHash: randomUUID(),
        familyId: randomUUID(),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        ipAddress: '198.51.100.4',
      },
    });

    const ask = (purpose: OtpPurpose, requestIp: string, at: Date) =>
      repo.issueExclusive(
        { customerId: customer.id, purpose, codeHash: randomUUID(), expiresAt, requestIp },
        60,
        at,
        4,
        2,
      );
    // createdAt is the database's now(): ask a moment later so the seeded rows are not in the future.
    const later = new Date(Date.now() + 120_000);

    expect(await ask(OtpPurpose.LOGIN, '203.0.113.3', later)).toEqual({ dailyLimitReached: true });

    const res = await race(
      PURPOSES.map((purpose) => () => ask(purpose, '198.51.100.4', later)),
    );
    const outs = res.map((r) => (r as PromiseFulfilledResult<Record<string, unknown>>).value);
    expect(outs.filter((o) => 'token' in o)).toHaveLength(2);
    expect(outs.filter((o) => 'dailyLimitReached' in o)).toHaveLength(PURPOSES.length - 2);
  });
});
