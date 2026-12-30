import { ResellerPrismaRepository } from '../../src/infrastructure/prisma/reseller.prisma.repository';
import { Reseller } from '../../src/application/ports/reseller.repository';

const row: Reseller = {
  customerId: 'c1',
  homeDepotId: 'd1',
  monthlyTargetQty: 100,
  discountPct: 0,
  flatGallonPriceIdr: 0,
  photoUrl: null,
  active: true,
  joinDate: new Date('2026-01-01'),
  note: null,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
};

/** K4.2: `field` comes back from Postgres as TEXT; the repo narrows it. */
const change = {
  id: 'ch-1',
  customerId: 'c1',
  changedBy: 'staff-1',
  field: 'discountPct',
  oldValue: '10',
  newValue: '5',
  effectiveAt: new Date('2026-09-01'),
  appliedAt: null as Date | null,
  createdAt: new Date('2026-08-25'),
};

function prismaMock() {
  const client: { current?: unknown } = {};
  const p = {
    resellerProfile: {
      findMany: jest.fn().mockResolvedValue([row]),
      findUnique: jest.fn().mockResolvedValue(row),
      create: jest.fn().mockResolvedValue(row),
      update: jest.fn().mockResolvedValue(row),
    },
    resellerPriceChange: {
      create: jest.fn().mockResolvedValue({ ...change }),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn().mockResolvedValue([{ ...change }]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    // Interactive transactions hand the callback this same client, as Prisma does; a throw
    // inside the callback is what rolls the real thing back.
    $transaction: jest.fn(async (arg: unknown) =>
      typeof arg === 'function'
        ? (arg as (tx: unknown) => unknown)(client.current)
        : Promise.all(arg as unknown[]),
    ),
  };
  client.current = p;
  return p;
}

describe('ResellerPrismaRepository', () => {
  it('list applies both homeDepotId and active filters when provided', async () => {
    const prisma = prismaMock();
    const repo = new ResellerPrismaRepository(prisma as never);
    await repo.list({ homeDepotIds: ['d1'], active: true });
    expect(prisma.resellerProfile.findMany).toHaveBeenCalledWith({
      where: { homeDepotId: { in: ['d1'] }, active: true },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('list omits both filters when absent (empty where)', async () => {
    const prisma = prismaMock();
    const repo = new ResellerPrismaRepository(prisma as never);
    await repo.list({});
    expect(prisma.resellerProfile.findMany).toHaveBeenCalledWith({
      where: {},
      orderBy: { createdAt: 'desc' },
    });
  });

  it('list keeps active:false (distinguished from unset)', async () => {
    const prisma = prismaMock();
    const repo = new ResellerPrismaRepository(prisma as never);
    await repo.list({ active: false });
    expect(prisma.resellerProfile.findMany).toHaveBeenCalledWith({
      where: { active: false },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('findById reads by primary key', async () => {
    const prisma = prismaMock();
    const repo = new ResellerPrismaRepository(prisma as never);
    await repo.findById('c1');
    expect(prisma.resellerProfile.findUnique).toHaveBeenCalledWith({ where: { customerId: 'c1' } });
  });

  it('create defaults a missing note to null', async () => {
    const prisma = prismaMock();
    const repo = new ResellerPrismaRepository(prisma as never);
    await repo.create({
      customerId: 'c1',
      homeDepotId: 'd1',
      monthlyTargetQty: 100,
      joinDate: new Date('2026-01-01'),
    });
    expect(prisma.resellerProfile.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ note: null, discountPct: 0 }),
    });
  });

  it('create passes a provided discountPct through', async () => {
    const prisma = prismaMock();
    const repo = new ResellerPrismaRepository(prisma as never);
    await repo.create({
      customerId: 'c1',
      homeDepotId: 'd1',
      monthlyTargetQty: 100,
      discountPct: 15,
      joinDate: new Date('2026-01-01'),
    });
    expect(prisma.resellerProfile.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ discountPct: 15 }),
    });
  });

  it('create passes a provided note through', async () => {
    const prisma = prismaMock();
    const repo = new ResellerPrismaRepository(prisma as never);
    await repo.create({
      customerId: 'c1',
      homeDepotId: 'd1',
      monthlyTargetQty: 100,
      joinDate: new Date('2026-01-01'),
      note: 'grosir',
    });
    expect(prisma.resellerProfile.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ note: 'grosir' }),
    });
  });

  it('update patches by primary key', async () => {
    const prisma = prismaMock();
    const repo = new ResellerPrismaRepository(prisma as never);
    await repo.update('c1', { monthlyTargetQty: 200 });
    expect(prisma.resellerProfile.update).toHaveBeenCalledWith({
      where: { customerId: 'c1' },
      data: { monthlyTargetQty: 200 },
    });
  });
});

describe('ResellerPrismaRepository price changes (K4.2)', () => {
  it('recordPriceChange appends a row and narrows the TEXT field', async () => {
    const prisma = prismaMock();
    const repo = new ResellerPrismaRepository(prisma as never);

    const out = await repo.recordPriceChange({
      customerId: 'c1',
      changedBy: 'staff-1',
      field: 'discountPct',
      oldValue: '10',
      newValue: '5',
      effectiveAt: new Date('2026-09-01'),
      appliedAt: null,
    });

    expect(prisma.resellerPriceChange.create).toHaveBeenCalledTimes(1);
    expect(out.field).toBe('discountPct');
  });

  it('listPriceChanges reads this agen newest first, bounded', async () => {
    const prisma = prismaMock();
    const repo = new ResellerPrismaRepository(prisma as never);

    await repo.listPriceChanges('c1', 50);

    expect(prisma.resellerPriceChange.findMany).toHaveBeenCalledWith({
      where: { customerId: 'c1' },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  });

  // Oldest first matters: two changes to the same field must land in the order they were
  // scheduled, not in whichever order the page size happened to produce.
  it('findDuePriceChanges asks for unapplied changes whose moment has passed, oldest first', async () => {
    const prisma = prismaMock();
    const repo = new ResellerPrismaRepository(prisma as never);
    const now = new Date('2026-09-01T01:00:00.000Z');

    await repo.findDuePriceChanges(now, 500);

    expect(prisma.resellerPriceChange.findMany).toHaveBeenCalledWith({
      where: { appliedAt: null, effectiveAt: { lte: now } },
      orderBy: { effectiveAt: 'asc' },
      take: 500,
    });
  });

  // CUS-03: profile and log commit or roll back together.
  it('updateWithPriceChanges writes the profile and every log row in one transaction', async () => {
    const prisma = prismaMock();
    const repo = new ResellerPrismaRepository(prisma as never);
    const at = new Date('2026-09-01T01:00:00.000Z');
    const logged = [
      { customerId: 'c1', changedBy: 's', field: 'discountPct' as const, oldValue: '10', newValue: '5', effectiveAt: at, appliedAt: at },
    ];

    await expect(repo.updateWithPriceChanges('c1', { discountPct: 5 }, logged)).resolves.toBe(row);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.resellerProfile.update).toHaveBeenCalledWith({
      where: { customerId: 'c1' },
      data: { discountPct: 5 },
    });
    expect(prisma.resellerPriceChange.createMany).toHaveBeenCalledWith({ data: logged });
  });

  // CUS-03: the claim is the WHERE appliedAt IS NULL. Two sweeps cannot both win it.
  it('applyPriceChanges claims the rows then moves the profile, in one transaction', async () => {
    const prisma = prismaMock();
    prisma.resellerPriceChange.updateMany.mockResolvedValue({ count: 2 });
    const repo = new ResellerPrismaRepository(prisma as never);
    const at = new Date('2026-09-01T01:00:00.000Z');

    await expect(repo.applyPriceChanges('c1', { discountPct: 5 }, ['ch-1', 'ch-2'], at)).resolves.toBe(row);

    expect(prisma.resellerPriceChange.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['ch-1', 'ch-2'] }, customerId: 'c1', appliedAt: null },
      data: { appliedAt: at },
    });
  });

  it('applyPriceChanges answers null and moves nothing when another sweep claimed a row first', async () => {
    const prisma = prismaMock();
    prisma.resellerPriceChange.updateMany.mockResolvedValue({ count: 1 });
    const repo = new ResellerPrismaRepository(prisma as never);

    await expect(
      repo.applyPriceChanges('c1', { discountPct: 5 }, ['ch-1', 'ch-2'], new Date()),
    ).resolves.toBeNull();
    // The profile write sits after the claim check, inside the same transaction that rolled back.
    expect(prisma.resellerProfile.update).not.toHaveBeenCalled();
  });

  it('applyPriceChanges lets any other failure through, so the sweep keeps the change due', async () => {
    const prisma = prismaMock();
    prisma.resellerProfile.update.mockRejectedValue(new Error('db down'));
    const repo = new ResellerPrismaRepository(prisma as never);

    await expect(
      repo.applyPriceChanges('c1', { discountPct: 5 }, ['ch-1'], new Date()),
    ).rejects.toThrow('db down');
  });

  // F-018: the clock is the last recorded stop. A note edited last week must not keep a KTP for another month.
  it('lists stopped agen with a photo by the day they were stopped, or their last edit when none is recorded', async () => {
    const prisma = prismaMock();
    const cutoff = new Date('2026-11-28T00:00:00.000Z');
    const before = new Date('2026-11-01T00:00:00.000Z');
    const after = new Date('2026-12-20T00:00:00.000Z');
    prisma.resellerProfile.findMany.mockResolvedValue([
      { customerId: 'stopped-long-ago', photoUrl: 'resellers/1.jpg', updatedAt: after },
      { customerId: 'stopped-recently', photoUrl: 'resellers/2.jpg', updatedAt: after },
      { customerId: 'no-log-old', photoUrl: 'resellers/3.jpg', updatedAt: before },
      { customerId: 'no-log-new', photoUrl: 'resellers/4.jpg', updatedAt: after },
    ]);
    const groupBy = jest.fn().mockResolvedValue([
      { customerId: 'stopped-long-ago', _max: { appliedAt: before } },
      { customerId: 'stopped-recently', _max: { appliedAt: after } },
    ]);
    const repo = new ResellerPrismaRepository({
      ...prisma,
      resellerPriceChange: { ...prisma.resellerPriceChange, groupBy },
    } as never);

    await expect(repo.findStoppedWithPhoto(cutoff)).resolves.toEqual([
      { customerId: 'stopped-long-ago', photoUrl: 'resellers/1.jpg' },
      { customerId: 'no-log-old', photoUrl: 'resellers/3.jpg' },
    ]);
    expect(prisma.resellerProfile.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { active: false, photoUrl: { not: null } } }),
    );

    prisma.resellerProfile.findMany.mockResolvedValue([]);
    await expect(repo.findStoppedWithPhoto(cutoff)).resolves.toEqual([]);
    expect(groupBy).toHaveBeenCalledTimes(1);
  });

  it('forgets a photo only while the agen is still stopped and still has that one', async () => {
    const prisma = prismaMock();
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const repo = new ResellerPrismaRepository({
      ...prisma,
      resellerProfile: { ...prisma.resellerProfile, updateMany },
    } as never);
    await repo.clearPhoto('c1', 'resellers/1.jpg');
    expect(updateMany).toHaveBeenCalledWith({
      where: { customerId: 'c1', photoUrl: 'resellers/1.jpg', active: false },
      data: { photoUrl: null },
    });
  });
});

// The closing report's "Reseller" kind: ids in, the active agen among them out.
describe('ResellerPrismaRepository.activeAmong', () => {
  it('answers the ids that have an active profile, in one query', async () => {
    const findMany = jest.fn().mockResolvedValue([{ customerId: 'a' }]);
    const repo = new ResellerPrismaRepository({ resellerProfile: { findMany } } as never);
    await expect(repo.activeAmong(['a', 'b'])).resolves.toEqual(['a']);
    expect(findMany).toHaveBeenCalledWith({
      where: { customerId: { in: ['a', 'b'] }, active: true },
      select: { customerId: true },
    });
  });

  it('asks nothing for an empty list', async () => {
    const findMany = jest.fn();
    const repo = new ResellerPrismaRepository({ resellerProfile: { findMany } } as never);
    await expect(repo.activeAmong([])).resolves.toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });
});
