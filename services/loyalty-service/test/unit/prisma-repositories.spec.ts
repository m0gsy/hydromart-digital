import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { LoyaltyPrismaRepository } from '../../src/infrastructure/prisma/loyalty.prisma.repository';
import { RewardPrismaRepository } from '../../src/infrastructure/prisma/reward.prisma.repository';
import {
  InsufficientPointsError,
  InvalidAdjustmentError,
  RewardAlreadyCancelledError,
  RewardAlreadyUsedError,
  RewardRedemptionNotFoundError,
  RewardAlreadyGrantedError,
  RewardOutOfStockError,
} from '../../src/domain/errors';
import { Prisma } from '../../prisma/generated/client';
import { MembershipTier } from '../../src/domain/membership';
import { PointsTxnType } from '../../src/domain/points';

// Unit-tests the loyalty-service Prisma repositories against per-model jest.fn() mocks of
// PrismaService. No real database: each test asserts the EXACT prisma call args and the
// points/balance mapping. $transaction is mocked to resolve the array of build-time ops it
// is handed (the repos read positional results out of it). Mirrors
// services/auth-service/test/unit/prisma-repositories.spec.ts.

/*
 * `recordEarn` answers a unique violation with the account, WITHOUT reading the earn row
 * back first — unlike the three other places in this repo that answer a P2002 with its
 * outcome. That shortcut is correct for exactly one reason, and it is a fact about the
 * schema rather than about the code: `PointsTransaction` carries a single unique index.
 *
 * Read from schema.prisma so it cannot drift. The day somebody adds a second index this
 * goes red — which is the day `recordEarn` would otherwise start reporting "you earned
 * points" for a violation that means something else entirely.
 */
describe('the invariant recordEarn depends on', () => {
  it('PointsTransaction has the order unique and the reward-key unique, and nothing else', () => {
    const schema = readFileSync(join(__dirname, '../../prisma/schema.prisma'), 'utf8');
    const lines = schema.split('\n');
    const from = lines.findIndex((l) => l.startsWith('model PointsTransaction'));
    const rest = lines.slice(from);
    const body = rest.slice(
      0,
      rest.findIndex((l) => l === '}'),
    );
    const uniques = body.filter((l) => /@@unique|@unique/.test(l));
    // The second is the reward idempotency key. `recordEarn` never sets it (NULLs are distinct in a
    // unique index), so a P2002 raised by an EARN can still only mean 'this order was already earned'.
    expect(uniques).toHaveLength(2);
    expect(uniques[0]).toContain('@@unique([orderId, type])');
    expect(uniques[1]).toContain('@@unique([customerId, idempotencyKey])');
  });
});

describe('LoyaltyPrismaRepository', () => {
  const loyaltyAccount = {
    findUnique: jest.fn(),
    findUniqueOrThrow: jest.fn(),
    upsert: jest.fn(),
    create: jest.fn(),
    count: jest.fn(),
    groupBy: jest.fn(),
    aggregate: jest.fn(),
    update: jest.fn(),
  };
  const pointsTransaction = {
    findUnique: jest.fn(),
    create: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    update: jest.fn(),
    // LOY-8: the expiry claim is conditional now, so it goes through updateMany + count.
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const rewardRedemption = { aggregate: jest.fn() };
  // $transaction receives an array of already-built ops; resolve it as-is so the repo's
  // positional destructuring ([, account]) sees whatever we seed the ops to return.
  const $transaction = jest.fn((ops: unknown) => Promise.resolve(ops));
  // The expiry debit is raw SQL (GREATEST clamps it at zero); the tag returns a build-time
  // op like every other, so the transaction still sees an array of three.
  const $executeRaw = jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    sql: strings.join('?'),
    values,
  }));
  const prisma = {
    loyaltyAccount,
    pointsTransaction,
    rewardRedemption,
    $transaction,
    $executeRaw,
  } as unknown as PrismaService;
  const repo = new LoyaltyPrismaRepository(prisma);

  const accountRow = () => ({
    id: 'acc-1',
    customerId: 'cust-1',
    tier: 'GOLD',
    pointsBalance: 1200,
    lifetimePoints: 6000,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
  });
  const txnRow = () => ({
    id: 'txn-1',
    customerId: 'cust-1',
    type: 'EARN',
    points: 100,
    orderId: 'ord-1',
    reason: null,
    expiresAt: new Date('2026-07-01'),
    expired: false,
    createdAt: new Date('2026-01-01'),
  });

  beforeEach(() => jest.clearAllMocks());

  it('finds an account and maps the tier enum, null on miss', async () => {
    loyaltyAccount.findUnique.mockResolvedValue(accountRow());
    const out = await repo.findAccount('cust-1');
    expect(out?.tier).toBe(MembershipTier.GOLD);
    expect(out?.pointsBalance).toBe(1200);
    expect(loyaltyAccount.findUnique).toHaveBeenCalledWith({ where: { customerId: 'cust-1' } });

    loyaltyAccount.findUnique.mockResolvedValue(null);
    expect(await repo.findAccount('nope')).toBeNull();
  });

  it('creates a bare account', async () => {
    loyaltyAccount.upsert.mockResolvedValue(accountRow());
    const out = await repo.createAccount('cust-1');
    expect(out.tier).toBe(MembershipTier.GOLD);
    expect(loyaltyAccount.upsert).toHaveBeenCalledWith({
      where: { customerId: 'cust-1' },
      create: { customerId: 'cust-1' },
      update: {},
    });
  });

  // Two first-ever movements for one customer land together; an account is a container,
  // not something the caller can conflict over, so the loser reads the winner's back.
  it('reads back the existing account when the create loses the race', async () => {
    loyaltyAccount.upsert.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
    loyaltyAccount.findUniqueOrThrow.mockResolvedValue(accountRow());
    await expect(repo.createAccount('cust-1')).resolves.toMatchObject({ id: 'acc-1' });
  });

  it('rethrows any other failure from the account create', async () => {
    const boom = Object.assign(new Error('down'), { code: 'P1001' });
    loyaltyAccount.upsert.mockRejectedValue(boom);
    await expect(repo.createAccount('cust-1')).rejects.toBe(boom);
  });

  it('writes the tier the authoritative lifetime earns', async () => {
    loyaltyAccount.update.mockResolvedValue(accountRow());
    await repo.setTier('acc-1', MembershipTier.PLATINUM);
    expect(loyaltyAccount.update).toHaveBeenCalledWith({
      where: { id: 'acc-1' },
      data: { tier: 'PLATINUM' },
    });
  });

  // The balance floor rejecting a debit is the caller's answer, not a server fault.
  it('reports a rejected balance floor as an invalid adjustment, not a 500', async () => {
    $transaction.mockRejectedValueOnce(Object.assign(new Error('no row'), { code: 'P2025' }));
    await expect(
      repo.recordAdjustment({
        accountId: 'acc-1',
        customerId: 'cust-1',
        points: -50,
        reason: null,
        lifetimeDelta: 0,
        type: PointsTxnType.ADJUST,
      }),
    ).rejects.toBeInstanceOf(InvalidAdjustmentError);
  });

  it('rethrows any other adjustment failure', async () => {
    const boom = Object.assign(new Error('down'), { code: 'P1001' });
    $transaction.mockRejectedValueOnce(boom);
    await expect(
      repo.recordAdjustment({
        accountId: 'acc-1',
        customerId: 'cust-1',
        points: 50,
        reason: null,
        lifetimeDelta: 50,
        type: PointsTxnType.ADJUST,
      }),
    ).rejects.toBe(boom);
  });

  it('counts all accounts', async () => {
    loyaltyAccount.count.mockResolvedValue(9);
    expect(await repo.countAccounts()).toBe(9);
  });

  it('counts by tier, zero-filling missing tiers; empty list short-circuits', async () => {
    expect(await repo.countByTier([])).toEqual({ REGULAR: 0, SILVER: 0, GOLD: 0, PLATINUM: 0 });
    expect(loyaltyAccount.groupBy).not.toHaveBeenCalled();

    loyaltyAccount.groupBy.mockResolvedValue([
      { tier: 'GOLD', _count: { _all: 2 } },
      { tier: 'SILVER', _count: { _all: 3 } },
    ]);
    const out = await repo.countByTier(['cust-1', 'cust-2']);
    expect(out).toEqual({ REGULAR: 0, SILVER: 3, GOLD: 2, PLATINUM: 0 });
    expect(loyaltyAccount.groupBy).toHaveBeenCalledWith({
      by: ['tier'],
      where: { customerId: { in: ['cust-1', 'cust-2'] } },
      _count: { _all: true },
    });
  });

  it('sums points balance; empty list short-circuits and null sum -> 0', async () => {
    expect(await repo.sumPointsBalance([])).toBe(0);
    expect(loyaltyAccount.aggregate).not.toHaveBeenCalled();

    loyaltyAccount.aggregate.mockResolvedValue({ _sum: { pointsBalance: 4200 } });
    expect(await repo.sumPointsBalance(['cust-1'])).toBe(4200);

    loyaltyAccount.aggregate.mockResolvedValue({ _sum: { pointsBalance: null } });
    expect(await repo.sumPointsBalance(['cust-1'])).toBe(0);
  });

  it('sums redeemed points since a date; empty list short-circuits', async () => {
    expect(await repo.sumRedeemedSince([], new Date())).toBe(0);
    expect(rewardRedemption.aggregate).not.toHaveBeenCalled();

    const since = new Date('2026-01-01');
    rewardRedemption.aggregate.mockResolvedValue({ _sum: { pointsSpent: 800 } });
    expect(await repo.sumRedeemedSince(['cust-1'], since)).toBe(800);
    expect(rewardRedemption.aggregate).toHaveBeenCalledWith({
      where: { customerId: { in: ['cust-1'] }, createdAt: { gte: since } },
      _sum: { pointsSpent: true },
    });
  });

  it('finds an existing EARN entry by order (idempotency), null on miss', async () => {
    pointsTransaction.findUnique.mockResolvedValue(txnRow());
    const out = await repo.findEarnByOrder('ord-1');
    expect(out?.type).toBe(PointsTxnType.EARN);
    expect(pointsTransaction.findUnique).toHaveBeenCalledWith({
      where: { orderId_type: { orderId: 'ord-1', type: PointsTxnType.EARN } },
    });

    pointsTransaction.findUnique.mockResolvedValue(null);
    expect(await repo.findEarnByOrder('ord-2')).toBeNull();
  });

  it('records an earn atomically: ledger insert + account totals in one transaction', async () => {
    pointsTransaction.create.mockReturnValue('ledger-op' as never);
    loyaltyAccount.update.mockReturnValue(accountRow() as never);
    const out = await repo.recordEarn({
      accountId: 'acc-1',
      customerId: 'cust-1',
      points: 100,
      reason: null,
      lifetimeDelta: 100,
      orderId: 'ord-1',
      expiresAt: new Date('2026-07-01'),
    });
    expect(out.tier).toBe(MembershipTier.GOLD);
    expect($transaction).toHaveBeenCalledTimes(1);
    expect(pointsTransaction.create).toHaveBeenCalledWith({
      data: {
        accountId: 'acc-1',
        customerId: 'cust-1',
        type: PointsTxnType.EARN,
        points: 100,
        orderId: 'ord-1',
        reason: null,
        expiresAt: new Date('2026-07-01'),
      },
    });
    // H-2: deltas the database applies, not absolutes computed from a stale read.
    expect(loyaltyAccount.update).toHaveBeenCalledWith({
      where: { id: 'acc-1' },
      data: { pointsBalance: { increment: 100 }, lifetimePoints: { increment: 100 } },
    });
  });

  /*
   * The second push of the same completed order.
   *
   * The service's `findEarnByOrder` check is not the guard — two pushes both read "not
   * earned" and both insert. `@@unique([orderId, type])` is. payout-service wrote the rest
   * of this down already: without a catch the index stops the double credit "by throwing a
   * 500 at whoever lost, which reads as a broken payout rather than a duplicate that was
   * correctly refused". Order completion is pushed at-least-once, so the loser is the
   * retry doing its job, not an edge case.
   */
  it('reports the account the winner credited when a second earn loses the unique index', async () => {
    $transaction.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    loyaltyAccount.findUniqueOrThrow.mockResolvedValue(accountRow() as never);

    const out = await repo.recordEarn({
      accountId: 'acc-1',
      customerId: 'cust-1',
      points: 100,
      reason: null,
      lifetimeDelta: 100,
      orderId: 'ord-1',
      expiresAt: new Date('2026-07-01'),
    });

    expect(out.tier).toBe(MembershipTier.GOLD);
    expect(loyaltyAccount.findUniqueOrThrow).toHaveBeenCalledWith({ where: { id: 'acc-1' } });
  });

  it('rethrows any other earn failure', async () => {
    const boom = Object.assign(new Error('down'), { code: 'P1001' });
    $transaction.mockRejectedValueOnce(boom);
    await expect(
      repo.recordEarn({
        accountId: 'acc-1',
        customerId: 'cust-1',
        points: 100,
        reason: null,
        lifetimeDelta: 100,
        orderId: 'ord-1',
        expiresAt: new Date('2026-07-01'),
      }),
    ).rejects.toBe(boom);
  });

  it('a repeated keyed reward becomes RewardAlreadyGrantedError; an unkeyed unique violation is not swallowed', async () => {
    pointsTransaction.create.mockReturnValue('ledger-op' as never);
    loyaltyAccount.update.mockReturnValue(accountRow() as never);
    const dup = Object.assign(new Error('unique'), { code: 'P2002' });
    $transaction.mockRejectedValueOnce(dup);
    await expect(
      repo.recordAdjustment({
        accountId: 'acc-1',
        customerId: 'cust-1',
        points: 100,
        reason: 'Birthday reward 2026',
        lifetimeDelta: 100,
        type: PointsTxnType.REWARD,
        idempotencyKey: 'birthday:2026',
      }),
    ).rejects.toBeInstanceOf(RewardAlreadyGrantedError);
    $transaction.mockRejectedValueOnce(dup);
    await expect(
      repo.recordAdjustment({
        accountId: 'acc-1',
        customerId: 'cust-1',
        points: 100,
        reason: 'x',
        lifetimeDelta: 100,
        type: PointsTxnType.REWARD,
      }),
    ).rejects.toBe(dup);
  });

  it('records an adjustment atomically with the given txn type', async () => {
    pointsTransaction.create.mockReturnValue('ledger-op' as never);
    loyaltyAccount.update.mockReturnValue(accountRow() as never);
    await repo.recordAdjustment({
      accountId: 'acc-1',
      customerId: 'cust-1',
      points: -50,
      reason: 'manual correction',
      lifetimeDelta: 0,
      type: PointsTxnType.ADJUST,
    });
    expect(pointsTransaction.create).toHaveBeenCalledWith({
      data: {
        accountId: 'acc-1',
        customerId: 'cust-1',
        type: PointsTxnType.ADJUST,
        points: -50,
        reason: 'manual correction',
        // LOY-2: a manual correction carries its actor; a system entry passes null.
        createdBy: null,
        idempotencyKey: null,
      },
    });
    // A debit carries the balance floor in its WHERE; two of them cannot both pass.
    expect(loyaltyAccount.update).toHaveBeenCalledWith({
      where: { id: 'acc-1', pointsBalance: { gte: 50 } },
      data: { pointsBalance: { increment: -50 }, lifetimePoints: { increment: 0 } },
    });
  });

  it('lists transactions with pagination and maps the txn type', async () => {
    pointsTransaction.findMany.mockReturnValue([txnRow()] as never);
    pointsTransaction.count.mockReturnValue(1 as never);
    const out = await repo.listTransactions('cust-1', 2, 10);
    expect(out.total).toBe(1);
    expect(out.items[0].type).toBe(PointsTxnType.EARN);
    expect(pointsTransaction.findMany).toHaveBeenCalledWith({
      where: { customerId: 'cust-1' },
      orderBy: { createdAt: 'desc' },
      skip: 10,
      take: 10,
    });
    expect(pointsTransaction.count).toHaveBeenCalledWith({ where: { customerId: 'cust-1' } });
  });

  /*
   * LOY-6/LOY-7. The reversal is its own write, not an `adjust`: keyed on the order so a
   * retried void collides instead of debiting twice, flooring the balance instead of
   * refusing when the points were already spent, and handing the lifetime back so a voided
   * sale stops counting towards a tier.
   */
  it('reverses an order once: ledger row keyed on the order, balance and lifetime both given back', async () => {
    loyaltyAccount.findUniqueOrThrow.mockResolvedValue(accountRow());
    await repo.recordReversal({
      accountId: 'acc-1',
      customerId: 'cust-1',
      orderId: 'ord-9',
      points: 60,
      reason: 'sale voided',
    });
    expect(pointsTransaction.create).toHaveBeenCalledWith({
      data: {
        accountId: 'acc-1',
        customerId: 'cust-1',
        type: PointsTxnType.ADJUST,
        orderId: 'ord-9',
        points: -60,
        reason: 'sale voided',
      },
    });
    const sql = $executeRaw.mock.calls.at(-1)![0].join('');
    expect(sql).toContain('GREATEST(0, "pointsBalance" -');
    expect(sql).toContain('GREATEST(0, "lifetimePoints" -');
  });

  // S3: the sweep must never debit a lot the void already took back.
  it('S3: a reversal closes the order EARN lot in the same transaction', async () => {
    loyaltyAccount.findUniqueOrThrow.mockResolvedValue(accountRow());
    pointsTransaction.updateMany.mockClear();
    await repo.recordReversal({
      accountId: 'acc-1',
      customerId: 'cust-1',
      orderId: 'ord-9',
      points: 60,
      reason: 'sale voided',
    });
    expect(pointsTransaction.updateMany).toHaveBeenCalledWith({
      where: { orderId: 'ord-9', type: PointsTxnType.EARN, expired: false },
      data: { expired: true },
    });
    const ops = $transaction.mock.calls.at(-1)![0] as unknown[];
    expect(ops).toHaveLength(3);
  });

  it('treats a repeated void as a no-op and answers with the account as it stands', async () => {
    loyaltyAccount.findUniqueOrThrow.mockResolvedValue(accountRow());
    $transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('duplicate', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );
    await expect(
      repo.recordReversal({
        accountId: 'acc-1',
        customerId: 'cust-1',
        orderId: 'ord-9',
        points: 60,
        reason: 'sale voided',
      }),
    ).resolves.toMatchObject({ id: 'acc-1' });
  });

  // Anything that is NOT the idempotency collision is a real fault and must surface.
  it('rethrows a write failure that is not the duplicate', async () => {
    $transaction.mockRejectedValueOnce(new Error('connection lost'));
    await expect(
      repo.recordReversal({
        accountId: 'acc-1',
        customerId: 'cust-1',
        orderId: 'ord-9',
        points: 60,
        reason: 'sale voided',
      }),
    ).rejects.toThrow('connection lost');
  });

  // LOY-8: a lot with nothing left to take is still closed, or every sweep finds it again.
  it('closes a lot without debiting', async () => {
    await repo.markLotExpired('txn-1');
    expect(pointsTransaction.updateMany).toHaveBeenCalledWith({
      where: { id: 'txn-1', expired: false },
      data: { expired: true },
    });
  });

  it('finds expirable EARN lots past their expiry', async () => {
    pointsTransaction.findMany.mockResolvedValue([txnRow()]);
    const now = new Date('2026-08-01');
    const out = await repo.findExpirableLots(now, 100);
    expect(out).toHaveLength(1);
    expect(pointsTransaction.findMany).toHaveBeenCalledWith({
      where: { type: PointsTxnType.EARN, expired: false, expiresAt: { lte: now } },
      orderBy: { expiresAt: 'asc' },
      take: 100,
    });
  });

  it('finds EARN lots expiring inside a window (HD-18)', async () => {
    pointsTransaction.findMany.mockResolvedValue([txnRow()]);
    const from = new Date('2026-08-01');
    const to = new Date('2026-08-08');
    expect(await repo.findExpiringLots(from, to, 50)).toHaveLength(1);
    expect(pointsTransaction.findMany).toHaveBeenCalledWith({
      where: { type: PointsTxnType.EARN, expired: false, expiresAt: { gt: from, lte: to } },
      orderBy: { expiresAt: 'asc' },
      take: 50,
    });
  });

  it('records expiry: mark lot expired + negative EXPIRE entry + balance debit', async () => {
    pointsTransaction.create.mockReturnValue('expire-entry' as never);
    pointsTransaction.updateMany.mockResolvedValueOnce({ count: 1 });
    // PLP-06: the claim, the EXPIRE row and the balance debit run in ONE interactive
    // transaction, so a failure between them rolls the claim back instead of leaving the lot
    // expired with no debit.
    $transaction.mockImplementationOnce(async (fn: unknown) =>
      (fn as (tx: unknown) => Promise<unknown>)({ pointsTransaction, $executeRaw }),
    );
    await expect(
      repo.recordExpiry({ lotId: 'txn-1', accountId: 'acc-1', customerId: 'cust-1', points: 100 }),
    ).resolves.toBe(true);
    expect($transaction).toHaveBeenCalledTimes(1);
    expect(typeof $transaction.mock.calls[0][0]).toBe('function');
    // LOY-8: the lot is CLAIMED first, conditionally. An unconditional `update` by id let
    // two overlapping sweeps both write an EXPIRE row for the same lot and debit it twice.
    expect(pointsTransaction.updateMany).toHaveBeenCalledWith({
      where: { id: 'txn-1', expired: false },
      data: { expired: true },
    });
    expect(pointsTransaction.create).toHaveBeenCalledWith({
      data: {
        accountId: 'acc-1',
        customerId: 'cust-1',
        type: PointsTxnType.EXPIRE,
        points: -100,
        reason: 'Points expired',
      },
    });
    // GREATEST clamps at zero in the database, so an over-large lot empties the account
    // instead of driving it negative — and it reads the balance at write time, not before.
    expect($executeRaw.mock.calls[0][0].join('')).toContain('GREATEST(0, "pointsBalance" -');
    expect($executeRaw.mock.calls[0].slice(1)).toEqual([100, 'acc-1']);
  });

  // LOY-8: a lot another sweep already took is not debited a second time, and the caller
  // is told so rather than counting it.
  it('reports a lot already claimed by another sweep, writing nothing', async () => {
    pointsTransaction.updateMany.mockResolvedValueOnce({ count: 0 });
    $transaction.mockImplementationOnce(async (fn: unknown) =>
      (fn as (tx: unknown) => Promise<unknown>)({ pointsTransaction, $executeRaw }),
    );
    pointsTransaction.create.mockClear();
    $executeRaw.mockClear();
    await expect(
      repo.recordExpiry({ lotId: 'txn-1', accountId: 'acc-1', customerId: 'cust-1', points: 100 }),
    ).resolves.toBe(false);
    expect(pointsTransaction.create).not.toHaveBeenCalled();
    expect($executeRaw).not.toHaveBeenCalled();
  });

  it('PLP-06: a failure after the claim propagates so the transaction rolls it back', async () => {
    pointsTransaction.updateMany.mockResolvedValueOnce({ count: 1 });
    pointsTransaction.create.mockRejectedValueOnce(new Error('db blip'));
    $transaction.mockImplementationOnce(async (fn: unknown) =>
      (fn as (tx: unknown) => Promise<unknown>)({ pointsTransaction, $executeRaw }),
    );
    await expect(
      repo.recordExpiry({ lotId: 'txn-1', accountId: 'acc-1', customerId: 'cust-1', points: 100 }),
    ).rejects.toThrow('db blip');
  });
});

describe('RewardPrismaRepository', () => {
  const rewardItem = { findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() };
  const rewardRedemption = {
    create: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  };
  const pointsTransaction = { create: jest.fn() };
  const loyaltyAccount = { update: jest.fn() };
  const $transaction = jest.fn((ops: unknown) => Promise.resolve(ops));
  const prisma = {
    rewardItem,
    rewardRedemption,
    pointsTransaction,
    loyaltyAccount,
    $transaction,
  } as unknown as PrismaService;
  const repo = new RewardPrismaRepository(prisma);

  const itemRow = {
    id: 'ri-1',
    name: 'Free Galon',
    unit: 'galon',
    pointsCost: 500,
    imageUrl: null,
    active: true,
    stock: 10,
  };
  const redemptionRow = {
    id: 'rd-1',
    rewardItemId: 'ri-1',
    customerId: 'cust-1',
    pointsSpent: 500,
    status: 'ACTIVE',
    depotId: 'depot-1',
    usedAt: null,
    cancelledAt: null,
    createdAt: new Date('2026-01-02'),
  };

  beforeEach(() => jest.clearAllMocks());

  it('lists active items cheapest-first', async () => {
    rewardItem.findMany.mockResolvedValue([itemRow]);
    expect(await repo.listActiveItems()).toEqual([itemRow]);
    expect(rewardItem.findMany).toHaveBeenCalledWith({
      where: { active: true },
      orderBy: { pointsCost: 'asc' },
    });
  });

  it('finds an item by id, null on miss', async () => {
    rewardItem.findUnique.mockResolvedValue(null);
    expect(await repo.findItem('nope')).toBeNull();
    expect(rewardItem.findUnique).toHaveBeenCalledWith({ where: { id: 'nope' } });
  });

  it("lists a customer's redemptions newest-first with the reward label joined", async () => {
    rewardRedemption.findMany.mockResolvedValue([
      { ...redemptionRow, reward: { name: 'Free Galon' } },
    ]);
    const out = await repo.listRedemptionsByCustomer('cust-1');
    expect(out).toEqual([{ ...redemptionRow, rewardName: 'Free Galon' }]);
    expect(rewardRedemption.findMany).toHaveBeenCalledWith({
      where: { customerId: 'cust-1' },
      orderBy: { createdAt: 'desc' },
      include: { reward: { select: { name: true } } },
    });
  });

  it('lists the hand-over queue oldest-first so the longest wait is served first', async () => {
    rewardRedemption.findMany.mockResolvedValue([
      { ...redemptionRow, reward: { name: 'Free Galon' } },
    ]);
    const out = await repo.listRedemptionsByStatus('ACTIVE');
    expect(out[0]).toMatchObject({ id: 'rd-1', rewardName: 'Free Galon' });
    expect(rewardRedemption.findMany).toHaveBeenCalledWith({
      where: { status: 'ACTIVE' },
      orderBy: { createdAt: 'asc' },
      include: { reward: { select: { name: true } } },
    });
  });

  // PLP-09: the lapse sweep reads ACTIVE rows older than the cutoff, oldest first, bounded.
  it('lists stale ACTIVE redemptions oldest-first with a bound (PLP-09)', async () => {
    rewardRedemption.findMany.mockResolvedValue([redemptionRow]);
    const before = new Date('2026-09-01T00:00:00.000Z');
    const out = await repo.listStaleActive(before, 200);
    expect(out[0]).toMatchObject({ id: 'rd-1' });
    expect(rewardRedemption.findMany).toHaveBeenCalledWith({
      where: { status: 'ACTIVE', createdAt: { lt: before } },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
  });

  it('finds a prior redemption by idempotency key', async () => {
    rewardRedemption.findUnique.mockResolvedValue(redemptionRow);
    const out = await repo.findRedemptionByKey('cust-1', 'idem-1');
    expect(out).toEqual(redemptionRow);
    expect(rewardRedemption.findUnique).toHaveBeenCalledWith({
      where: { customerId_idempotencyKey: { customerId: 'cust-1', idempotencyKey: 'idem-1' } },
    });
  });

  it('redeems atomically with a stock decrement when the item is finite', async () => {
    rewardRedemption.create.mockReturnValue(redemptionRow as never);
    pointsTransaction.create.mockReturnValue('ledger' as never);
    loyaltyAccount.update.mockReturnValue('debit' as never);
    rewardItem.update.mockReturnValue('stock' as never);
    const out = await repo.redeem({
      accountId: 'acc-1',
      customerId: 'cust-1',
      rewardItemId: 'ri-1',
      idempotencyKey: 'idem-1',
      depotId: 'depot-1',
      pointsSpent: 500,
      reason: 'Redeemed Free Galon',
      decrementStock: true,
    });
    expect(out).toEqual(redemptionRow);
    expect($transaction).toHaveBeenCalledTimes(1);
    expect(rewardRedemption.create).toHaveBeenCalledWith({
      data: {
        rewardItemId: 'ri-1',
        customerId: 'cust-1',
        pointsSpent: 500,
        idempotencyKey: 'idem-1',
        depotId: 'depot-1',
      },
    });
    // Negative ledger entry, lifetime/tier untouched (spend never promotes).
    expect(pointsTransaction.create).toHaveBeenCalledWith({
      data: {
        accountId: 'acc-1',
        customerId: 'cust-1',
        type: PointsTxnType.REDEEM,
        points: -500,
        reason: 'Redeemed Free Galon',
      },
    });
    // H-2: a relative debit under a balance floor. Two concurrent redemptions can both
    // pass the service's read; only one can match this WHERE.
    expect(loyaltyAccount.update).toHaveBeenCalledWith({
      where: { id: 'acc-1', pointsBalance: { gte: 500 } },
      data: { pointsBalance: { decrement: 500 } },
    });
    // CA-3-43: conditional and relative, exactly like the points debit above. Without the
    // floor, two concurrent redemptions of the LAST item both succeed and stock goes to -1
    // — two customers holding a voucher for one thing.
    expect(rewardItem.update).toHaveBeenCalledWith({
      where: { id: 'ri-1', stock: { gte: 1 } },
      data: { stock: { decrement: 1 } },
    });
  });

  it('skips the stock decrement for unlimited items', async () => {
    rewardRedemption.create.mockReturnValue(redemptionRow as never);
    pointsTransaction.create.mockReturnValue('ledger' as never);
    loyaltyAccount.update.mockReturnValue('debit' as never);
    await repo.redeem({
      accountId: 'acc-1',
      customerId: 'cust-1',
      rewardItemId: 'ri-1',
      idempotencyKey: 'idem-2',
      depotId: 'depot-1',
      pointsSpent: 500,
      reason: 'Redeemed Free Galon',
      decrementStock: false,
    });
    expect(rewardItem.update).not.toHaveBeenCalled();
  });

  it('finds one redemption by id, mapping the status text (M14-03)', async () => {
    rewardRedemption.findUnique.mockResolvedValue(redemptionRow);
    expect(await repo.findRedemption('rd-1')).toMatchObject({ id: 'rd-1', status: 'ACTIVE' });
    expect(rewardRedemption.findUnique).toHaveBeenCalledWith({ where: { id: 'rd-1' } });
  });

  it('returns null for an unknown redemption (M14-03)', async () => {
    rewardRedemption.findUnique.mockResolvedValue(null);
    expect(await repo.findRedemption('nope')).toBeNull();
  });

  it('finds a prior redemption by idempotency key', async () => {
    rewardRedemption.findUnique.mockResolvedValue(redemptionRow);
    expect(await repo.findRedemptionByKey('cust-1', 'idem-1')).toMatchObject({ id: 'rd-1' });
    rewardRedemption.findUnique.mockResolvedValue(null);
    expect(await repo.findRedemptionByKey('cust-1', 'missing')).toBeNull();
  });

  /*
   * CA-2-65: the status guard is in the WHERE clause now, like `cancel` below it.
   *
   * A redemption with no collection depot appears in EVERY depot's hand-over queue, so two
   * counters really can hold the same row. With `where: { id }` alone, both wrote USED and
   * both were told it worked — two rewards off two shelves against one ledger line.
   */
  it('stamps a redemption as used only while it is still ACTIVE (M14-03, CA-2-65)', async () => {
    rewardRedemption.updateMany.mockResolvedValue({ count: 1 });
    rewardRedemption.findUnique.mockResolvedValue({
      ...redemptionRow,
      status: 'USED',
      usedAt: new Date('2026-01-03'),
    });
    const out = await repo.markUsed('rd-1');
    expect(out?.status).toBe('USED');
    const [[args]] = rewardRedemption.updateMany.mock.calls;
    expect(args.where).toEqual({ id: 'rd-1', status: 'ACTIVE' });
    expect(args.data.status).toBe('USED');
  });

  it('reports the loser of a two-depot race rather than agreeing with it', async () => {
    rewardRedemption.updateMany.mockResolvedValue({ count: 0 });
    expect(await repo.markUsed('rd-1')).toBeNull();
    expect(rewardRedemption.findUnique).not.toHaveBeenCalled();
  });

  /*
   * The row won the update and then vanished before the read — a delete between the two
   * statements. Vanishingly rare and not a crash: null already means "not yours", which is
   * the right answer for a redemption that is no longer there.
   */
  it('returns null when the row disappears between the update and the read', async () => {
    rewardRedemption.updateMany.mockResolvedValue({ count: 1 });
    rewardRedemption.findUnique.mockResolvedValue(null);
    expect(await repo.markUsed('rd-1')).toBeNull();
  });

  it('cancels atomically: status guard, credit entry, balance, stock restore (M14-03)', async () => {
    rewardRedemption.update.mockReturnValue({
      ...redemptionRow,
      status: 'CANCELLED',
      cancelledAt: new Date('2026-01-04'),
    } as never);
    pointsTransaction.create.mockReturnValue('credit' as never);
    loyaltyAccount.update.mockReturnValue('rebate' as never);
    rewardItem.update.mockReturnValue('stock' as never);

    const out = await repo.cancel({
      redemptionId: 'rd-1',
      accountId: 'acc-1',
      customerId: 'cust-1',
      rewardItemId: 'ri-1',
      pointsRefunded: 500,
      reason: 'Cancelled Free Galon',
      restoreStock: true,
    });

    expect(out.status).toBe('CANCELLED');
    // The WHERE guard is what stops two concurrent cancels from refunding twice.
    const [[args]] = rewardRedemption.update.mock.calls;
    expect(args.where).toEqual({ id: 'rd-1', status: 'ACTIVE' });
    expect(pointsTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ points: 500 }) }),
    );
    expect(rewardItem.update).toHaveBeenCalledWith({
      where: { id: 'ri-1' },
      data: { stock: { increment: 1 } },
    });
  });

  it('skips the stock restore for unlimited items (M14-03)', async () => {
    rewardRedemption.update.mockReturnValue({ ...redemptionRow, status: 'CANCELLED' } as never);
    pointsTransaction.create.mockReturnValue('credit' as never);
    loyaltyAccount.update.mockReturnValue('rebate' as never);
    await repo.cancel({
      redemptionId: 'rd-1',
      accountId: 'acc-1',
      customerId: 'cust-1',
      rewardItemId: 'ri-1',
      pointsRefunded: 500,
      reason: 'Cancelled Free Galon',
      restoreStock: false,
    });
    expect(rewardItem.update).not.toHaveBeenCalled();
  });

  // PLP-08: the cancel's WHERE guard (status: ACTIVE) is what prevents a double refund, but
  // the loser's P2025 surfaced as a 500. It is a plain "already cancelled" conflict.
  it('PLP-08: a cancel that loses the race is a conflict, not a server error', async () => {
    $transaction.mockRejectedValueOnce(Object.assign(new Error('no row'), { code: 'P2025' }));
    rewardRedemption.findUnique.mockResolvedValueOnce({ status: 'CANCELLED' });
    await expect(
      repo.cancel({
        redemptionId: 'rd-1',
        accountId: 'acc-1',
        customerId: 'cust-1',
        rewardItemId: 'ri-1',
        pointsRefunded: 500,
        reason: 'Cancelled Free Galon',
        restoreStock: false,
      }),
    ).rejects.toBeInstanceOf(RewardAlreadyCancelledError);

    // anything that is not the guard losing is a real fault and still surfaces
    $transaction.mockRejectedValueOnce(new Error('connection lost'));
    await expect(
      repo.cancel({
        redemptionId: 'rd-1',
        accountId: 'acc-1',
        customerId: 'cust-1',
        rewardItemId: 'ri-1',
        pointsRefunded: 500,
        reason: 'x',
        restoreStock: false,
      }),
    ).rejects.toThrow('connection lost');
  });

  // S7: P2025 does not say which update lost, so the row is read back.
  it.each([
    ['USED', RewardAlreadyUsedError],
    ['CANCELLED', RewardAlreadyCancelledError],
    [null, RewardRedemptionNotFoundError],
  ])('S7: a lost cancel on a %s redemption reports the real state', async (status, expected) => {
    $transaction.mockRejectedValueOnce(Object.assign(new Error('no row'), { code: 'P2025' }));
    rewardRedemption.findUnique.mockResolvedValueOnce(status === null ? null : { status });
    await expect(
      repo.cancel({
        redemptionId: 'rd-1',
        accountId: 'acc-1',
        customerId: 'cust-1',
        rewardItemId: 'ri-1',
        pointsRefunded: 500,
        reason: 'x',
        restoreStock: false,
      }),
    ).rejects.toBeInstanceOf(expected);
  });

  it('S7: a lost cancel on a still-ACTIVE redemption (item/account missing) surfaces the original error', async () => {
    const err = Object.assign(new Error('no row'), { code: 'P2025' });
    $transaction.mockRejectedValueOnce(err);
    rewardRedemption.findUnique.mockResolvedValueOnce({ status: 'ACTIVE' });
    await expect(
      repo.cancel({
        redemptionId: 'rd-1',
        accountId: 'acc-1',
        customerId: 'cust-1',
        rewardItemId: 'ri-1',
        pointsRefunded: 500,
        reason: 'x',
        restoreStock: false,
      }),
    ).rejects.toBe(err);
  });

  // Losing the balance floor means somebody else spent the points first. That is the
  // customer's answer, and it must not read as a server fault.
  it('reports a lost balance floor as insufficient points, not a 500', async () => {
    $transaction.mockRejectedValueOnce(Object.assign(new Error('no row'), { code: 'P2025' }));
    rewardItem.findUnique.mockResolvedValueOnce({ stock: 4 });
    await expect(
      repo.redeem({
        accountId: 'acc-1',
        customerId: 'cust-1',
        rewardItemId: 'ri-1',
        idempotencyKey: 'key-1',
        depotId: 'depot-1',
        pointsSpent: 500,
        reason: 'Redeemed Free Galon',
        decrementStock: false,
      }),
    ).rejects.toBeInstanceOf(InsufficientPointsError);
  });

  /*
   * CA-3-43. Both guards raise P2025 and Prisma does not say which one lost, so the reason
   * is read back rather than guessed.
   *
   * Getting it wrong is not cosmetic: told "not enough points" when the last item simply
   * went, a customer checks a balance that is fine and files a complaint about a bug that
   * is not there.
   */
  it('reports a lost stock floor as out of stock, not as insufficient points', async () => {
    $transaction.mockRejectedValueOnce(Object.assign(new Error('no row'), { code: 'P2025' }));
    rewardItem.findUnique.mockResolvedValueOnce({ stock: 0 });

    await expect(
      repo.redeem({
        accountId: 'acc-1',
        customerId: 'cust-1',
        rewardItemId: 'ri-1',
        idempotencyKey: 'key-1',
        depotId: 'depot-1',
        pointsSpent: 500,
        reason: 'Redeemed Free Galon',
        decrementStock: true,
      }),
    ).rejects.toBeInstanceOf(RewardOutOfStockError);
    expect(rewardItem.findUnique).toHaveBeenCalledWith({
      where: { id: 'ri-1' },
      select: { stock: true },
    });
  });

  // `stock` null means UNLIMITED, and an unlimited reward has no stock predicate to fail —
  // so the only thing that can have lost is the points floor.
  it('reads a null stock as unlimited, so the race was about points', async () => {
    $transaction.mockRejectedValueOnce(Object.assign(new Error('no row'), { code: 'P2025' }));
    rewardItem.findUnique.mockResolvedValueOnce({ stock: null });

    await expect(
      repo.redeem({
        accountId: 'acc-1',
        customerId: 'cust-1',
        rewardItemId: 'ri-1',
        idempotencyKey: 'key-1',
        depotId: 'depot-1',
        pointsSpent: 500,
        reason: 'Redeemed Free Galon',
        decrementStock: false,
      }),
    ).rejects.toBeInstanceOf(InsufficientPointsError);
  });

  /*
   * The idempotency key doing what an idempotency key is for.
   *
   * A client retries — which is the entire reason it sends a key — and both attempts read
   * "not redeemed" and both insert. `@@unique([customerId, idempotencyKey])` stops the
   * second. Left raw, the loser's P2002 is a 500: the customer is told the redemption
   * failed while their points are gone and a voucher is waiting for them.
   */
  it('returns the redemption the winner wrote when a retry loses the idempotency key', async () => {
    $transaction.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    rewardRedemption.findUnique.mockResolvedValue(redemptionRow as never);

    const out = await repo.redeem({
      accountId: 'acc-1',
      customerId: 'cust-1',
      rewardItemId: 'ri-1',
      idempotencyKey: 'key-1',
      depotId: 'depot-1',
      pointsSpent: 500,
      reason: 'Redeemed Free Galon',
      decrementStock: false,
    });

    expect(out.id).toBe(redemptionRow.id);
    expect(rewardRedemption.findUnique).toHaveBeenCalledWith({
      where: { customerId_idempotencyKey: { customerId: 'cust-1', idempotencyKey: 'key-1' } },
    });
  });

  // A P2002 with nothing to read back is a DIFFERENT unique index, and treating it as this
  // race would report a redemption that never happened.
  it('rethrows a P2002 that is not the idempotency key', async () => {
    const dup = Object.assign(new Error('dup'), { code: 'P2002' });
    $transaction.mockRejectedValueOnce(dup);
    rewardRedemption.findUnique.mockResolvedValue(null as never);
    await expect(
      repo.redeem({
        accountId: 'acc-1',
        customerId: 'cust-1',
        rewardItemId: 'ri-1',
        idempotencyKey: 'key-1',
        depotId: 'depot-1',
        pointsSpent: 500,
        reason: 'Redeemed Free Galon',
        decrementStock: false,
      }),
    ).rejects.toBe(dup);
  });

  it('rethrows any other redemption failure', async () => {
    const boom = Object.assign(new Error('down'), { code: 'P1001' });
    $transaction.mockRejectedValueOnce(boom);
    await expect(
      repo.redeem({
        accountId: 'acc-1',
        customerId: 'cust-1',
        rewardItemId: 'ri-1',
        idempotencyKey: 'key-1',
        depotId: 'depot-1',
        pointsSpent: 500,
        reason: 'Redeemed Free Galon',
        decrementStock: false,
      }),
    ).rejects.toBe(boom);
  });
});
