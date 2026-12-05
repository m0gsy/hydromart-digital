import { Logger } from '@nestjs/common';

import { APP_GALLON_BUYERS_CAP } from '../../src/application/ports/app-gallon-buyers.repository';
import { ANONYMOUS_CUSTOMER_ID } from '../../src/domain/anonymous';
import { AppGallonBuyersPrismaRepository } from '../../src/infrastructure/prisma/app-gallon-buyers.prisma.repository';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';

const SINCE = new Date('2026-12-04T17:00:00.000Z');
const UNTIL = new Date('2026-12-20T00:00:00.000Z');
const DEPOT = '11111111-1111-4111-8111-111111111111';

const build = (rows: { customerId: string }[]) => {
  const $queryRaw = jest.fn().mockResolvedValue(rows);
  const repo = new AppGallonBuyersPrismaRepository({ $queryRaw } as unknown as PrismaService);
  return { $queryRaw, repo };
};
const stmt = (fn: jest.Mock) => {
  const q = fn.mock.calls[0][0] as { text: string; values: unknown[] };
  return { sql: q.text.replace(/\s+/g, ' '), values: q.values };
};

describe('AppGallonBuyersPrismaRepository (galon ke-6)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('asks for exactly the spec definition of a qualifying gallon', async () => {
    const { $queryRaw, repo } = build([{ customerId: 'a' }, { customerId: 'b' }]);
    await expect(repo.find({ since: SINCE, until: UNTIL, depotId: DEPOT, minGallons: 5 })).resolves.toEqual({
      customerIds: ['a', 'b'],
      truncated: false,
    });
    const { sql, values } = stmt($queryRaw);
    for (const part of [
      `o.status = 'COMPLETED'`,
      'o."isWalkIn" = false',
      'o."voidedAt" IS NULL',
      '(o."refundedAmount" IS NULL OR o."refundedAmount" = 0)',
      'o."createdAt" >= ($',
      'o."createdAt" <= ($',
      'o."depotId" = $',
      'i."isGallon" = true',
      'i."unitPrice" > 0',
      'o."customerId" <> $',
      'GROUP BY o."customerId"',
      'HAVING SUM(i.quantity) >= $',
    ]) {
      expect(sql).toContain(part);
    }
    expect(values).toEqual(expect.arrayContaining([SINCE.toISOString(), UNTIL.toISOString(), DEPOT, ANONYMOUS_CUSTOMER_ID, 5]));
  });

  it.each([
    ['non-COMPLETED orders', `o.status = 'COMPLETED'`],
    ['counter sales', 'o."isWalkIn" = false'],
    ['voided orders', 'o."voidedAt" IS NULL'],
    ['refunded orders (null and 0 allowed)', '(o."refundedAmount" IS NULL OR o."refundedAmount" = 0)'],
    ['orders before since (inclusive)', 'o."createdAt" >= ($'],
    ['orders after until (inclusive)', 'o."createdAt" <= ($'],
    ['other depots', 'o."depotId" = $'],
    ['non-gallon items', 'i."isGallon" = true'],
    ['free (BOGO/gift) rows', 'i."unitPrice" > 0'],
    ['the anonymous customer', 'o."customerId" <> $'],
    ['buyers under the threshold (inclusive)', 'HAVING SUM(i.quantity) >= $'],
  ])('has its own clause that leaves out %s', async (_name, clause) => {
    const { $queryRaw, repo } = build([]);
    await repo.find({ since: SINCE, until: UNTIL, depotId: DEPOT, minGallons: 5 });
    expect(stmt($queryRaw).sql).toContain(clause);
  });

  it('binds since, until, depot, anonymous id and threshold as parameters, never inlined into the text', async () => {
    const { $queryRaw, repo } = build([]);
    await repo.find({ since: SINCE, until: UNTIL, depotId: DEPOT, minGallons: 5 });
    const { sql, values } = stmt($queryRaw);
    expect(values.slice(0, 5)).toEqual([SINCE.toISOString(), UNTIL.toISOString(), DEPOT, ANONYMOUS_CUSTOMER_ID, 5]);
    expect(sql).not.toContain(DEPOT);
    expect(sql).not.toContain(ANONYMOUS_CUSTOMER_ID);
  });

  it('binds the window as UTC timestamptz so the session TimeZone cannot shift it', async () => {
    const { $queryRaw, repo } = build([]);
    await repo.find({ since: SINCE, until: UNTIL, depotId: null, minGallons: 5 });
    const { sql } = stmt($queryRaw);
    expect(sql).toContain(`o."createdAt" >= ($1::timestamptz AT TIME ZONE 'UTC')`);
    expect(sql).toContain(`o."createdAt" <= ($2::timestamptz AT TIME ZONE 'UTC')`);
  });

  it('an empty-string depot throws early and never queries (never read as network-wide)', async () => {
    const { $queryRaw, repo } = build([]);
    await expect(repo.find({ since: SINCE, until: UNTIL, depotId: '', minGallons: 5 })).rejects.toThrow(
      'depotId must be a uuid or absent',
    );
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses minGallons %p and never queries', async (min) => {
    const { $queryRaw, repo } = build([]);
    await expect(repo.find({ since: SINCE, until: UNTIL, depotId: null, minGallons: min })).rejects.toThrow(
      /minGallons/,
    );
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it('accepts minGallons 1', async () => {
    const { $queryRaw, repo } = build([]);
    await repo.find({ since: SINCE, until: UNTIL, depotId: null, minGallons: 1 });
    expect($queryRaw).toHaveBeenCalledTimes(1);
  });

  it('leaves the depot filter out when no depot is named (a network-wide voucher)', async () => {
    const { $queryRaw, repo } = build([]);
    await repo.find({ since: SINCE, until: UNTIL, depotId: null, minGallons: 1 });
    const { sql, values } = stmt($queryRaw);
    expect(sql).not.toContain('"depotId"');
    expect(values).not.toContain(DEPOT);
  });

  it('stops at the cap, says so, and logs a warning', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const rows = Array.from({ length: APP_GALLON_BUYERS_CAP + 1 }, (_, i) => ({ customerId: `c${i}` }));
    const { $queryRaw, repo } = build(rows);
    const out = await repo.find({ since: SINCE, until: UNTIL, depotId: null, minGallons: 5 });
    expect(out.truncated).toBe(true);
    expect(out.customerIds).toHaveLength(APP_GALLON_BUYERS_CAP);
    expect(out.customerIds[APP_GALLON_BUYERS_CAP - 1]).toBe(`c${APP_GALLON_BUYERS_CAP - 1}`);
    expect(stmt($queryRaw).values).toContain(APP_GALLON_BUYERS_CAP + 1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does not warn at exactly the cap', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const rows = Array.from({ length: APP_GALLON_BUYERS_CAP }, (_, i) => ({ customerId: `c${i}` }));
    const { repo } = build(rows);
    const out = await repo.find({ since: SINCE, until: UNTIL, depotId: null, minGallons: 5 });
    expect(out.truncated).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});
