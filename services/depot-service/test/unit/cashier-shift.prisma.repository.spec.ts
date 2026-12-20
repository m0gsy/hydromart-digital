import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ShiftVarianceQueryDto } from '../../src/modules/dto/cashier-shift.dto';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { CashierShiftPrismaRepository } from '../../src/infrastructure/prisma/cashier-shift.prisma.repository';
import { CashierShiftStatus } from '../../src/domain/cashier-shift';
import { ShiftAlreadyClosedError, ShiftAlreadyOpenError } from '../../src/domain/errors';

// Query shape + row mapping against a mocked Prisma delegate. No DB.

const row = (over: Record<string, unknown> = {}) => ({
  id: 'shift-1',
  depotId: 'depot-1',
  cashierId: 'cashier-1',
  cashierName: '0812',
  status: 'OPEN',
  openingFloat: 200_000,
  openedAt: new Date('2026-08-03T01:00:00Z'),
  closedAt: null,
  countedCash: null,
  expectedCash: null,
  variance: null,
  note: null,
  liabilityIdr: null,
  liabilitySettledAt: null,
  liabilitySettledBy: null,
  liabilityNote: null,
  ...over,
});

function repoWith(cashierShift: Record<string, jest.Mock>): CashierShiftPrismaRepository {
  return new CashierShiftPrismaRepository({ cashierShift } as unknown as PrismaService);
}

describe('CashierShiftPrismaRepository · liability (DEP-05)', () => {
  it('records a liability only while the shift has none', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    expect(await repoWith({ updateMany }).recordLiability('shift-1', 50_000)).toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'shift-1', liabilityIdr: null },
      data: { liabilityIdr: 50_000 },
    });
    expect(await repoWith({ updateMany: jest.fn().mockResolvedValue({ count: 0 }) }).recordLiability('shift-1', 1)).toBe(false);
  });

  it('sums the closed shifts of one cashier at one depot, optionally without one shift', async () => {
    const aggregate = jest.fn().mockResolvedValue({ _sum: { liabilityIdr: 75_000 } });
    expect(await repoWith({ aggregate }).outstandingLiability('depot-1', 'cashier-1', 'shift-9')).toBe(75_000);
    expect(aggregate).toHaveBeenCalledWith({
      where: {
        depotId: 'depot-1',
        cashierId: 'cashier-1',
        status: 'CLOSED',
        liabilityIdr: { not: null },
        liabilitySettledAt: null,
        id: { not: 'shift-9' },
      },
      _sum: { liabilityIdr: true },
    });
    const none = jest.fn().mockResolvedValue({ _sum: { liabilityIdr: null } });
    expect(await repoWith({ aggregate: none }).outstandingLiability('depot-1', 'cashier-1')).toBe(0);
    expect(none.mock.calls[0][0].where).not.toHaveProperty('id');
  });
});

describe('CashierShiftPrismaRepository · settling a liability', () => {
  it('settles only an outstanding liability, once', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    expect(await repoWith({ updateMany }).settleLiability('shift-1', 'mgr-1', 'lunas')).toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'shift-1', liabilityIdr: { not: null }, liabilitySettledAt: null },
      data: { liabilitySettledAt: expect.any(Date), liabilitySettledBy: 'mgr-1', liabilityNote: 'lunas' },
    });
    expect(await repoWith({ updateMany: jest.fn().mockResolvedValue({ count: 0 }) }).settleLiability('s', 'm', 'n')).toBe(false);
  });

  it('lists the unsettled liabilities of a depot, oldest first', async () => {
    const findMany = jest.fn().mockResolvedValue([row({ status: 'CLOSED', liabilityIdr: 5 })]);
    const out = await repoWith({ findMany }).listOutstandingLiabilities('depot-1');
    expect(out).toHaveLength(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { depotId: 'depot-1', status: 'CLOSED', liabilityIdr: { not: null }, liabilitySettledAt: null },
      orderBy: { closedAt: 'asc' },
      take: 200,
    });
  });
});

describe('CashierShiftPrismaRepository', () => {
  it('opens a shift and maps the row', async () => {
    const create = jest.fn().mockResolvedValue(row());
    const shift = await repoWith({ create }).open({
      depotId: 'depot-1',
      cashierId: 'cashier-1',
      cashierName: '0812',
      openingFloat: 200_000,
    });
    expect(shift.status).toBe(CashierShiftStatus.OPEN);
    expect(shift.openingFloat).toBe(200_000);
  });

  // The partial unique index is the real guard against two open shifts on one drawer; this
  // turns its raw P2002 into the message the cashier can act on.
  it('translates the unique-index violation into ShiftAlreadyOpen', async () => {
    const create = jest.fn().mockRejectedValue({ code: 'P2002' });
    await expect(
      repoWith({ create }).open({
        depotId: 'depot-1',
        cashierId: 'cashier-1',
        cashierName: '0812',
        openingFloat: 0,
      }),
    ).rejects.toBeInstanceOf(ShiftAlreadyOpenError);
  });

  it('rethrows any other write failure untouched', async () => {
    const create = jest.fn().mockRejectedValue(new Error('connection lost'));
    await expect(
      repoWith({ create }).open({
        depotId: 'depot-1',
        cashierId: 'cashier-1',
        cashierName: '0812',
        openingFloat: 0,
      }),
    ).rejects.toThrow('connection lost');
  });

  it('returns null for an unknown id and for a cashier not on the counter', async () => {
    const findUnique = jest.fn().mockResolvedValue(null);
    const findFirst = jest.fn().mockResolvedValue(null);
    const repo = repoWith({ findUnique, findFirst });
    expect(await repo.findById('nope')).toBeNull();
    expect(await repo.findOpen('depot-1', 'cashier-1')).toBeNull();
    expect(findFirst).toHaveBeenCalledWith({
      where: { depotId: 'depot-1', cashierId: 'cashier-1', status: CashierShiftStatus.OPEN },
    });
  });

  it('maps the found rows', async () => {
    const repo = repoWith({
      findUnique: jest.fn().mockResolvedValue(row()),
      findFirst: jest.fn().mockResolvedValue(row()),
    });
    expect((await repo.findById('shift-1'))?.id).toBe('shift-1');
    expect((await repo.findOpen('depot-1', 'cashier-1'))?.cashierName).toBe('0812');
  });

  // A shift opened before 2026-12-20 holds the phone number as the name; it prints on the
  // customer's receipt, so it reads with the middle hidden. A real name is left as it is.
  it('hides the middle of a phone number stored as the cashier name', async () => {
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce(row({ cashierName: '+6281234565678' }))
      .mockResolvedValueOnce(row({ cashierName: 'Siti Aminah' }));
    const repo = repoWith({ findUnique });
    expect((await repo.findById('shift-1'))?.cashierName).toBe('0812****5678');
    expect((await repo.findById('shift-1'))?.cashierName).toBe('Siti Aminah');
  });

  it('lists open shifts oldest first — whoever has been on longest is at the top', async () => {
    const findMany = jest.fn().mockResolvedValue([row()]);
    const list = await repoWith({ findMany }).listOpen('depot-1');
    expect(findMany).toHaveBeenCalledWith({
      where: { depotId: 'depot-1', status: CashierShiftStatus.OPEN },
      orderBy: { openedAt: 'asc' },
    });
    expect(list).toHaveLength(1);
  });

  it('lists closed shifts newest first, capped', async () => {
    const findMany = jest.fn().mockResolvedValue([row({ status: 'CLOSED', closedAt: new Date() })]);
    const list = await repoWith({ findMany }).listClosed('depot-1', 5);
    expect(findMany).toHaveBeenCalledWith({
      where: { depotId: 'depot-1', status: CashierShiftStatus.CLOSED },
      orderBy: { closedAt: 'desc' },
      take: 5,
    });
    expect(list[0].status).toBe(CashierShiftStatus.CLOSED);
  });

  describe('close — compare-and-set on status', () => {
    const closedAt = new Date('2026-08-03T09:00:00Z');
    const data = { closedAt, countedCash: 1, expectedCash: 1, variance: 0, note: null };

    // D1-01: the update used to be `where: { id }`, so two concurrent closes both won and
    // the service then posted the counter cash to the cashbook twice. The status guard
    // makes exactly one writer succeed.
    it('stamps CLOSED only while the shift is still OPEN', async () => {
      const updateMany = jest.fn().mockResolvedValue({ count: 1 });
      const findUniqueOrThrow = jest
        .fn()
        .mockResolvedValue(
          row({ status: 'CLOSED', closedAt, countedCash: 1, expectedCash: 1, variance: 0 }),
        );
      const closed = await repoWith({ updateMany, findUniqueOrThrow }).close('shift-1', data);
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'shift-1', status: CashierShiftStatus.OPEN },
        data: { ...data, status: CashierShiftStatus.CLOSED },
      });
      expect(closed.status).toBe(CashierShiftStatus.CLOSED);
    });

    it('throws ShiftAlreadyClosed (409) when another close got there first', async () => {
      const updateMany = jest.fn().mockResolvedValue({ count: 0 });
      const findUniqueOrThrow = jest.fn();
      await expect(
        repoWith({ updateMany, findUniqueOrThrow }).close('shift-1', data),
      ).rejects.toBeInstanceOf(ShiftAlreadyClosedError);
      expect(findUniqueOrThrow).not.toHaveBeenCalled();
    });
  });
});

describe('CashierShiftPrismaRepository.varianceInWindow (HD-6 H2)', () => {
  const from = new Date('2026-10-31T17:00:00.000Z');
  const to = new Date('2026-11-30T17:00:00.000Z');

  it('counts the shifts closed in the window and keeps short and over apart, as positive amounts', async () => {
    const count = jest.fn().mockResolvedValue(4);
    const aggregate = jest
      .fn()
      .mockResolvedValueOnce({ _sum: { variance: -30_000 } })
      .mockResolvedValueOnce({ _sum: { variance: 5_000 } });
    await expect(repoWith({ count, aggregate }).varianceInWindow('depot-1', from, to)).resolves.toEqual({
      shifts: 4,
      shortfallIdr: 30_000,
      surplusIdr: 5_000,
    });
    expect(count.mock.calls[0][0].where).toMatchObject({ depotId: 'depot-1', status: 'CLOSED', closedAt: { gte: from, lt: to } });
    expect(aggregate.mock.calls[0][0].where.variance).toEqual({ lt: 0 });
    expect(aggregate.mock.calls[1][0].where.variance).toEqual({ gt: 0 });
  });

  it('reads nothing short or over as zero', async () => {
    const count = jest.fn().mockResolvedValue(0);
    const aggregate = jest.fn().mockResolvedValue({ _sum: { variance: null } });
    await expect(repoWith({ count, aggregate }).varianceInWindow('d', from, to)).resolves.toEqual({ shifts: 0, shortfallIdr: 0, surplusIdr: 0 });
  });
});

describe('ShiftVarianceQueryDto (HD-6 H2)', () => {
  const check = (o: object) =>
    validate(plainToInstance(ShiftVarianceQueryDto, { depotId: '11111111-1111-4111-8111-111111111111', ...o }));
  it('wants from before to, and a window of at most 400 days', async () => {
    expect(await check({ from: '2026-10-31T17:00:00.000Z', to: '2026-11-30T17:00:00.000Z' })).toHaveLength(0);
    expect(await check({ from: '2026-11-30T17:00:00.000Z', to: '2026-10-31T17:00:00.000Z' })).not.toHaveLength(0);
    expect(await check({ from: '2025-01-01T00:00:00.000Z', to: '2026-11-30T17:00:00.000Z' })).not.toHaveLength(0);
  });
});
