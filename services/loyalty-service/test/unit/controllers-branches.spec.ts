import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';

import { AuthenticatedUser } from '@hydromart/platform';

import { MembershipTier } from '../../src/domain/membership';
import { PointsTxnType } from '../../src/domain/points';
import {
  LoyaltyAccountRecord,
  PointsTransactionRecord,
} from '../../src/application/ports/loyalty.repository';
import { RewardItemRecord } from '../../src/application/ports/reward.repository';
import { LoyaltyController } from '../../src/modules/loyalty.controller';
import { RewardController } from '../../src/modules/reward.controller';
import { HealthController } from '../../src/modules/health.controller';
import { SettingsController } from '../../src/modules/settings.controller';
import { LoyaltyAccountDto, PointsTransactionDto } from '../../src/modules/dto/loyalty.dto';
import { RewardItemDto, RedeemResultDto } from '../../src/modules/dto/reward.dto';

// Thin delegate-assert controller tests: each handler forwards to its service and maps
// the record through the response DTO. Importing the controllers also loads their DTO
// files; the `.from` mappers are asserted directly below. No Nest DI container, no HTTP.

const account = (over: Partial<LoyaltyAccountRecord> = {}): LoyaltyAccountRecord => ({
  id: 'acc-1',
  customerId: 'cust-1',
  tier: MembershipTier.GOLD,
  pointsBalance: 1200,
  lifetimePoints: 6000,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
  ...over,
});

const txn: PointsTransactionRecord = {
  id: 'txn-1',
  customerId: 'cust-1',
  type: PointsTxnType.EARN,
  points: 60,
  orderId: 'ord-1',
  reason: 'Order completed',
  expiresAt: new Date('2027-01-01'),
  expired: false,
  createdAt: new Date('2026-01-01'),
};

const user = (over: Record<string, unknown> = {}): AuthenticatedUser =>
  ({ sub: 'cust-1', role: 'CUSTOMER', ...over }) as unknown as AuthenticatedUser;

describe('LoyaltyController (delegation)', () => {
  const loyalty = {
    getTiers: jest.fn(() => ['tier']),
    getAccount: jest.fn(async () => account()),
    getStanding: jest.fn(async () => ({
      account: account(),
      tier: MembershipTier.GOLD,
      discountRate: 0.05,
    })),
    listTransactions: jest.fn(async () => ({
      items: [txn],
      total: 1,
      page: 1,
      limit: 20,
      totalPages: 1,
    })),
    earnForOrder: jest.fn(async () => ({
      account: account(),
      pointsEarned: 60,
      pointsOnRecord: 60,
      alreadyEarned: false,
      tierUpgradedTo: 'SILVER',
    })),
    adjust: jest.fn(async () => account()),
    reverseEarnForOrder: jest.fn(async () => account()),
    reverseReferralReward: jest.fn(async () => ({ account: account(), uncollected: 25 })),
    reward: jest.fn(async () => account()),
    runExpiry: jest.fn(async () => ({ lotsExpired: 0, pointsExpired: 0 })),
    expiringLots: jest.fn(async () => ({ lots: [{ lotId: 'l1' }], truncated: false })),
    countMembers: jest.fn(async () => 42),
    getAccountInScope: jest.fn(async () => account()),
    depotSummary: jest.fn(async () => ({ depotId: 'd1' })),
    exportPerson: jest.fn(async () => ({ account: null, transactions: [], truncated: false })),
  };
  const rewards = {
    expireStale: jest.fn(async () => 3),
    listMine: jest.fn(async () => [
      { id: 'r1', code: 'SECRET', rewardName: 'Galon', pointsSpent: 100, status: 'ISSUED', createdAt: 1 },
    ]),
  };
  const ctrl = new LoyaltyController(loyalty as never, rewards as never);
  beforeEach(() => jest.clearAllMocks());

  // F-019: what the points were spent on belongs to the copy; a code still good at a counter does not.
  it('pdpExport() answers one person’s points and rewards', async () => {
    await expect(ctrl.pdpExport({ customerId: 'c1' })).resolves.toEqual({
      account: null,
      transactions: [],
      truncated: false,
      redemptions: [{ rewardName: 'Galon', pointsSpent: 100, status: 'ISSUED', createdAt: 1 }],
    });
    expect(loyalty.exportPerson).toHaveBeenCalledWith('c1');
    expect(rewards.listMine).toHaveBeenCalledWith('c1');
  });

  it('tiers() returns the tier table, global when no depot is asked for', () => {
    expect(ctrl.tiers({})).toEqual(['tier']);
    expect(loyalty.getTiers).toHaveBeenCalledWith(null);
  });

  it('tiers() scopes to the requested depot', () => {
    ctrl.tiers({ depotId: 'd1' });
    expect(loyalty.getTiers).toHaveBeenCalledWith('d1');
  });

  it('me() maps the current standing', async () => {
    const out = await ctrl.me(user(), {});
    expect(out).toBeInstanceOf(Object);
    expect(out.tier).toBe(MembershipTier.GOLD);
    expect(out.discountRate).toBe(0.05);
    expect(loyalty.getStanding).toHaveBeenCalledWith('cust-1', null);
  });

  it('me() answers against the requested depot ladder', async () => {
    await ctrl.me(user(), { depotId: 'd1' });
    expect(loyalty.getStanding).toHaveBeenCalledWith('cust-1', 'd1');
  });

  // A counter sale is rung up on the cashier's token, so the buyer has to be named. Reading
  // the tier from the token there would price the CASHIER's discount onto someone else's bill.
  it('standingFor() reads a named customer rather than the caller', async () => {
    const out = await ctrl.standingFor('cust-9', {});
    expect(out.discountRate).toBe(0.05);
    expect(loyalty.getStanding).toHaveBeenCalledWith('cust-9', null);
  });

  it('standingFor() answers against the requested depot ladder', async () => {
    await ctrl.standingFor('cust-9', { depotId: 'd1' });
    expect(loyalty.getStanding).toHaveBeenCalledWith('cust-9', 'd1');
  });

  // Scoped by order, never by an amount the caller names: this service owns the per-depot
  // earn rate, so a caller recomputing it would claw back the wrong number.
  it('reverseEarn() takes back what the named order earned', async () => {
    await ctrl.reverseEarn({
      customerId: 'cust-1',
      orderId: 'order-9',
      reason: 'Penjualan konter dibatalkan',
    } as never);
    expect(loyalty.reverseEarnForOrder).toHaveBeenCalledWith(
      'cust-1',
      'order-9',
      'Penjualan konter dibatalkan',
    );
  });

  it('reverseReward() maps the account and recorded shortfall', async () => {
    const out = await ctrl.reverseReward({ customerId: 'cust-1', idempotencyKey: 'referral:key' } as never);
    expect(loyalty.reverseReferralReward).toHaveBeenCalledWith('cust-1', 'referral:key');
    expect(out).toMatchObject({ account: { customerId: 'cust-1' }, uncollected: 25 });
  });

  it('myTransactions() maps the ledger page', async () => {
    const out = await ctrl.myTransactions(user(), { page: 1, limit: 20 });
    expect(out.items[0]).toMatchObject({ id: 'txn-1', type: PointsTxnType.EARN });
    expect(loyalty.listTransactions).toHaveBeenCalledWith('cust-1', 1, 20);
  });

  it('earn() forwards depotId when present and reports what it awarded', async () => {
    // order-service words its "you earned N points" message from this number rather than
    // dividing the subtotal itself — the earn rate is per-depot and only loyalty knows it.
    const out = await ctrl.earn({
      customerId: 'c',
      orderId: 'o',
      subtotal: 60000,
      depotId: 'd1',
    } as never);
    expect(loyalty.earnForOrder).toHaveBeenCalledWith('c', 'o', 60000, 'd1');
    expect(out.pointsEarned).toBe(60);
    // The figure the customer is told on a retry, when pointsEarned is 0: it must survive the controller too.
    expect(out.pointsOnRecord).toBe(60);
    // order-service reads this to tell the customer, so it must survive the controller.
    expect(out.tierUpgradedTo).toBe('SILVER');
    expect(out.customerId).toBe('cust-1');
  });

  it('earn() defaults depotId to null when omitted', async () => {
    await ctrl.earn({ customerId: 'c', orderId: 'o', subtotal: 60000 } as never);
    expect(loyalty.earnForOrder).toHaveBeenCalledWith('c', 'o', 60000, null);
  });

  it('adjust() forwards the signed delta', async () => {
    await ctrl.adjust({ customerId: 'c', points: -50, reason: 'fix' } as never, {
      sub: 'hq-1',
      role: 'SUPER_ADMIN',
    } as never);
    // LOY-1/LOY-2: head office carries no depot list, so it is neither fenced nor capped.
    expect(loyalty.adjust).toHaveBeenCalledWith('c', -50, 'fix', {
      id: 'hq-1',
      capped: false,
      depotIds: undefined,
    });
  });

  it('reward() forwards the grant', async () => {
    await ctrl.reward({ customerId: 'c', points: 500, reason: 'referral' } as never);
    expect(loyalty.reward).toHaveBeenCalledWith('c', 500, 'referral', undefined);
    await ctrl.reward({ customerId: 'c', points: 500, reason: 'b', idempotencyKey: 'birthday:2026' } as never);
    expect(loyalty.reward).toHaveBeenLastCalledWith('c', 500, 'b', 'birthday:2026');
  });

  it('expireInternal() lapses uncollected rewards (PLP-09) alongside the point sweep', async () => {
    expect(await ctrl.expireInternal()).toMatchObject({ redemptionsExpired: 3, ok: true });
    expect(rewards.expireStale).toHaveBeenCalled();
  });

  it('expiringLots() wraps the service answer for the internal caller (HD-18)', async () => {
    expect(await ctrl.expiringLots({ withinDays: 7 })).toEqual({ lots: [{ lotId: 'l1' }], truncated: false });
    expect(loyalty.expiringLots).toHaveBeenCalledWith(expect.any(Date), 7);
  });

  it('expire() sweeps lots', () => {
    ctrl.expire();
    expect(loyalty.runExpiry).toHaveBeenCalled();
  });

  it('memberCount() wraps the count, network-wide only for an unscoped caller', async () => {
    expect(await ctrl.memberCount(user({ role: 'HEAD_OFFICE' }))).toEqual({ count: 42 });
    expect(loyalty.countMembers).toHaveBeenLastCalledWith(undefined);
    // LOY-9: a MANAGER is counted over its own depots.
    await ctrl.memberCount(user({ role: 'MANAGER', depotIds: ['d1', 'd2'] }));
    expect(loyalty.countMembers).toHaveBeenLastCalledWith(['d1', 'd2']);
  });

  it('depotSummary() forwards the depotId', () => {
    ctrl.depotSummary({ depotId: 'd1' } as never);
    expect(loyalty.depotSummary).toHaveBeenCalledWith('d1');
  });

  it('byCustomer() reads a staff-scoped account', async () => {
    const out = await ctrl.byCustomer(user({ role: 'HEAD_OFFICE' }), 'cust-9');
    expect(out.customerId).toBe('cust-1');
    expect(loyalty.getAccountInScope).toHaveBeenCalledWith('cust-9', undefined);
    // LOY-4: a MANAGER's read carries its depots, so the service can refuse a stranger.
    await ctrl.byCustomer(user({ role: 'MANAGER', depotId: 'd1' }), 'cust-9');
    expect(loyalty.getAccountInScope).toHaveBeenLastCalledWith('cust-9', ['d1']);
  });
});

describe('RewardController (delegation)', () => {
  const hq = user({ role: 'MARKETING' });
  const item: RewardItemRecord = {
    id: 'ri-1',
    name: 'Galon',
    unit: 'galon',
    pointsCost: 800,
    imageUrl: null,
    active: true,
    stock: 5,
    depotId: null,
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  };
  const rewards = {
    listCatalog: jest.fn(async () => [item]),
    getItem: jest.fn(async (): Promise<RewardItemRecord> => item),
    listAll: jest.fn(async () => [item, { ...item, id: 'ri-2', active: false }]),
    createItem: jest.fn(async () => item),
    updateItem: jest.fn(async () => ({ ...item, active: false })),
    redeem: jest.fn(async () => ({
      redemption: { id: 'rd-1', rewardItemId: 'ri-1', pointsSpent: 800, status: 'ACTIVE' },
      pointsBalance: 400,
    })),
    cancel: jest.fn(async () => ({
      redemption: { id: 'rd-1', rewardItemId: 'ri-1', pointsSpent: 800, status: 'CANCELLED' },
      pointsBalance: 1200,
    })),
    markUsed: jest.fn(async () => ({
      id: 'rd-1',
      rewardItemId: 'ri-1',
      pointsSpent: 800,
      status: 'USED',
      usedAt: new Date('2026-01-03T00:00:00.000Z'),
      cancelledAt: null,
    })),
    listMine: jest.fn(async () => [
      {
        id: 'rd-1',
        rewardItemId: 'ri-1',
        customerId: 'cust-1',
        depotId: 'depot-1',
        rewardName: 'Galon',
        pointsSpent: 800,
        status: 'ACTIVE',
        usedAt: null,
        cancelledAt: null,
        createdAt: new Date('2026-01-02T00:00:00.000Z'),
      },
    ]),
    listAwaitingHandover: jest.fn(async () => [
      {
        id: 'rd-2',
        rewardItemId: 'ri-1',
        customerId: 'cust-9',
        depotId: 'depot-1',
        rewardName: 'Galon',
        pointsSpent: 800,
        status: 'ACTIVE',
        usedAt: null,
        cancelledAt: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ]),
  };
  const ctrl = new RewardController(rewards as never);
  beforeEach(() => jest.clearAllMocks());

  it('catalog() maps active items', async () => {
    const out = await ctrl.catalog();
    expect(out).toEqual([
      {
        id: 'ri-1',
        name: 'Galon',
        unit: 'galon',
        pointsCost: 800,
        imageUrl: null,
        stock: 5,
        active: true,
        depotId: null,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
  });

  it('items() lists retired entries too', async () => {
    const out = await ctrl.items(hq);
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ id: 'ri-2', active: false });
    expect(rewards.listAll).toHaveBeenLastCalledWith(undefined);
  });

  it('items() narrows head office to one depot when it asks for one', async () => {
    await ctrl.items(hq, '6f1c0812-3456-4789-8abc-0000000000d1');
    expect(rewards.listAll).toHaveBeenLastCalledWith(['6f1c0812-3456-4789-8abc-0000000000d1']);
  });

  it('createItem() defaults optional fields instead of passing undefined through', async () => {
    await ctrl.createItem({ name: 'Galon', unit: 'galon', pointsCost: 800 } as never, hq);
    expect(rewards.createItem).toHaveBeenCalledWith({
      name: 'Galon',
      unit: 'galon',
      pointsCost: 800,
      imageUrl: null,
      stock: null,
      active: true,
      depotId: null,
    });
  });

  it('createItem() keeps an explicit finite stock and inactive flag', async () => {
    await ctrl.createItem({
      name: 'Galon',
      unit: 'galon',
      pointsCost: 800,
      stock: 0,
      active: false,
      imageUrl: 'u',
    } as never, hq);
    expect(rewards.createItem).toHaveBeenCalledWith({
      name: 'Galon',
      unit: 'galon',
      pointsCost: 800,
      imageUrl: 'u',
      stock: 0,
      active: false,
      depotId: null,
    });
  });

  it('updateItem() forwards the patch and maps the result', async () => {
    const out = await ctrl.updateItem('ri-1', { active: false } as never, hq);
    // CA-2-53: the version travels beside the body; this call names none.
    expect(rewards.updateItem).toHaveBeenCalledWith('ri-1', { active: false }, undefined);
    expect(out).toMatchObject({ id: 'ri-1', active: false });
  });

  // Owner, 2026-12-29: a franchise owner runs the rewards of their own depot. One of no depot is every
  // depot's to hand over, so it is not theirs.
  describe('a franchise owner', () => {
    const OWN = '6f1c0812-3456-4789-8abc-0000000000d1';
    const OTHER = '6f1c0812-3456-4789-8abc-0000000000d2';
    const owner = user({ role: 'FRANCHISE_OWNER', depotIds: [OWN] });

    it('lists the rewards of their own depots, and is refused another depot', async () => {
      await ctrl.items(owner);
      expect(rewards.listAll).toHaveBeenLastCalledWith([OWN]);
      await expect(ctrl.items(owner, OTHER)).rejects.toThrow(ForbiddenException);
    });

    it('adds a reward to their own depot only', async () => {
      const dto = { name: 'Galon', unit: 'galon', pointsCost: 800 };
      await ctrl.createItem({ ...dto, depotId: OWN } as never, owner);
      expect(rewards.createItem).toHaveBeenCalledWith(expect.objectContaining({ depotId: OWN }));
      rewards.createItem.mockClear();
      await expect(ctrl.createItem({ ...dto, depotId: OTHER } as never, owner)).rejects.toThrow(ForbiddenException);
      await expect(ctrl.createItem(dto as never, owner)).rejects.toThrow(ForbiddenException);
      expect(rewards.createItem).not.toHaveBeenCalled();
    });

    it.each([
      [OWN, true],
      [OTHER, false],
      [null, false],
    ])('changes a reward of depot %s: %s', async (depotId, allowed) => {
      rewards.getItem.mockResolvedValueOnce({ ...item, depotId });
      const save = ctrl.updateItem('ri-1', { active: false } as never, owner);
      if (allowed) await save;
      else await expect(save).rejects.toThrow(ForbiddenException);
      expect(rewards.updateItem).toHaveBeenCalledTimes(allowed ? 1 : 0);
    });
  });

  it('redeem() maps the redeem result', async () => {
    const out = await ctrl.redeem(user(), {
      rewardItemId: 'ri-1',
      idempotencyKey: 'k1',
      depotId: 'depot-1',
    } as never);
    expect(out).toEqual({
      redemptionId: 'rd-1',
      rewardItemId: 'ri-1',
      pointsSpent: 800,
      pointsBalance: 400,
      status: 'ACTIVE',
    });
    expect(rewards.redeem).toHaveBeenCalledWith('cust-1', 'ri-1', 'k1', 'depot-1');
  });

  it('cancelRedemption() scopes the cancel to the caller (M14-03)', async () => {
    const out = await ctrl.cancelRedemption(user(), 'rd-1');
    expect(rewards.cancel).toHaveBeenCalledWith('cust-1', 'rd-1');
    expect(out).toMatchObject({ status: 'CANCELLED', pointsBalance: 1200 });
  });

  it('myRedemptions() scopes the list to the caller and joins the reward label', async () => {
    const out = await ctrl.myRedemptions(user());
    expect(rewards.listMine).toHaveBeenCalledWith('cust-1');
    expect(out).toEqual([
      {
        id: 'rd-1',
        rewardItemId: 'ri-1',
        customerId: 'cust-1',
        depotId: 'depot-1',
        rewardName: 'Galon',
        pointsSpent: 800,
        status: 'ACTIVE',
        usedAt: null,
        cancelledAt: null,
        createdAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
  });

  it('activeRedemptions() scopes to a depot when given, and to the caller scope when not', async () => {
    const hq = user({ role: 'HEAD_OFFICE' });
    await ctrl.activeRedemptions(hq, 'depot-1');
    expect(rewards.listAwaitingHandover).toHaveBeenCalledWith(['depot-1']);
    // An empty query string must mean "no filter", not "a depot named empty string".
    await ctrl.activeRedemptions(hq, '');
    expect(rewards.listAwaitingHandover).toHaveBeenLastCalledWith(undefined);
    // LOY-3: a kepala depot sending no depot gets its own queue, not the network's.
    await ctrl.activeRedemptions(user({ role: 'KEPALA_DEPOT', depotId: 'depot-7' }));
    expect(rewards.listAwaitingHandover).toHaveBeenLastCalledWith(['depot-7']);
    const out = await ctrl.activeRedemptions(hq);
    expect(rewards.listAwaitingHandover).toHaveBeenLastCalledWith(undefined);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: 'rd-2', customerId: 'cust-9', status: 'ACTIVE' });
  });

  it('markRedemptionUsed() maps the hand-over stamp (M14-03)', async () => {
    const staff = { sub: 'staff-1', role: 'KEPALA_DEPOT', depotId: 'depot-1' } as never;
    const out = await ctrl.markRedemptionUsed('rd-1', staff);
    // AUTHZ-A6: the caller goes with it, so another depot's redemption cannot be burned.
    expect(rewards.markUsed).toHaveBeenCalledWith('rd-1', staff);
    expect(out).toEqual({
      id: 'rd-1',
      rewardItemId: 'ri-1',
      pointsSpent: 800,
      status: 'USED',
      usedAt: '2026-01-03T00:00:00.000Z',
      cancelledAt: null,
    });
  });
});

describe('HealthController', () => {
  it('reports ok when the DB probe succeeds', async () => {
    const prisma = { $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]) };
    const out = await new HealthController(prisma as never).check();
    expect(out).toMatchObject({
      status: 'ok',
      service: 'loyalty-service',
      checks: { database: 'up' },
    });
  });

  it('throws ServiceUnavailable when the DB probe fails', async () => {
    const prisma = { $queryRaw: jest.fn().mockRejectedValue(new Error('down')) };
    await expect(new HealthController(prisma as never).check()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});

describe('SettingsController (guards + delegation)', () => {
  const settings = {
    schema: jest.fn(async () => ({})),
    put: jest.fn(async () => undefined),
    reset: jest.fn(async () => undefined),
  };
  const ctrl = new SettingsController(settings as never);
  beforeEach(() => jest.clearAllMocks());

  it('schema() defaults an absent depotId to null', async () => {
    const hq = { sub: 'h', role: 'HEAD_OFFICE' } as never;
    await ctrl.schema(undefined, hq);
    expect(settings.schema).toHaveBeenCalledWith(null);
    await ctrl.schema('d1', hq);
    expect(settings.schema).toHaveBeenCalledWith('d1');
  });

  it('schema() cuts the network view to the depots of a depot-scoped reader', async () => {
    settings.schema.mockResolvedValueOnce({
      defs: [],
      effective: {},
      overrides: {
        silverDiscountPct: [
          { depotId: 'd-own', value: '3' },
          { depotId: 'd-other', value: '7' },
        ],
      },
    } as never);
    const owner = { sub: 'o', role: 'FRANCHISE_OWNER', depotIds: ['d-own'] } as never;
    const out = await ctrl.schema(undefined, owner);
    expect(out).toMatchObject({ overrides: { silverDiscountPct: [{ depotId: 'd-own', value: '3' }] } });
    expect(JSON.stringify(out)).not.toContain('d-other');
  });

  it('put() rejects a GLOBAL change from a non-super-admin', async () => {
    await expect(
      ctrl.put(
        { scope: 'GLOBAL', key: 'earnRateRupiah', value: '1' } as never,
        user({ role: 'MANAGER' }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(settings.put).not.toHaveBeenCalled();
  });

  it('put() lets SUPER_ADMIN set a GLOBAL override', async () => {
    await ctrl.put(
      { scope: 'GLOBAL', key: 'earnRateRupiah', value: '1' } as never,
      user({ sub: 'u1', role: 'SUPER_ADMIN' }),
    );
    expect(settings.put).toHaveBeenCalledWith({
      scope: 'GLOBAL',
      depotId: null,
      key: 'earnRateRupiah',
      value: '1',
      updatedBy: 'u1',
    });
  });

  it('put() lets a depot admin set a DEPOT override (depotId forwarded)', async () => {
    await ctrl.put(
      { scope: 'DEPOT', depotId: 'd1', key: 'goldDiscountPct', value: '5' } as never,
      user({ sub: 'u2', role: 'MANAGER' }),
    );
    expect(settings.put).toHaveBeenCalledWith({
      scope: 'DEPOT',
      depotId: 'd1',
      key: 'goldDiscountPct',
      value: '5',
      updatedBy: 'u2',
    });
  });

  /*
   * LOY-5. A point is one currency across the network: earned at one depot, spent at
   * another, counted towards a card that travels. Halving the earn rate at one depot is
   * therefore not a local decision — it mints network money cheaply and every other depot
   * honours it. The ceiling on hand-minting is here for a blunter reason: a ceiling its own
   * subject can raise is not a ceiling.
   */
  it.each(['earnRateRupiah', 'pointExpiryMonths', 'adjustMaxPoints', 'goldThreshold'])(
    'put() refuses a DEPOT override of %s from a depot admin',
    async (key) => {
      await expect(
        ctrl.put({ scope: 'DEPOT', depotId: 'd1', key, value: '1' } as never, user({ role: 'MANAGER' })),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(settings.put).not.toHaveBeenCalled();
    },
  );

  it('put() lets head office set those same keys for one depot', async () => {
    await ctrl.put(
      { scope: 'DEPOT', depotId: 'd1', key: 'earnRateRupiah', value: '900' } as never,
      user({ sub: 'hq-1', role: 'SUPER_ADMIN' }),
    );
    expect(settings.put).toHaveBeenCalledWith({
      scope: 'DEPOT',
      depotId: 'd1',
      key: 'earnRateRupiah',
      value: '900',
      updatedBy: 'hq-1',
    });
  });

  it('reset() applies the same rule as put()', async () => {
    await expect(
      ctrl.reset(
        { scope: 'DEPOT', depotId: 'd1', key: 'earnRateRupiah' } as never,
        user({ role: 'MANAGER' }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('reset() rejects a GLOBAL reset from a non-super-admin', async () => {
    await expect(
      ctrl.reset({ scope: 'GLOBAL', key: 'earnRateRupiah' } as never, user({ role: 'MANAGER' })),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('reset() removes a DEPOT override', async () => {
    await ctrl.reset(
      { scope: 'DEPOT', depotId: 'd1', key: 'goldDiscountPct' } as never,
      user({ role: 'MANAGER' }),
    );
    expect(settings.reset).toHaveBeenCalledWith('DEPOT', 'd1', 'goldDiscountPct', 'cust-1');
  });
});

describe('response DTO mappers', () => {
  it('LoyaltyAccountDto.from includes the tier discount rate', () => {
    expect(LoyaltyAccountDto.from(account())).toEqual({
      customerId: 'cust-1',
      tier: MembershipTier.GOLD,
      pointsBalance: 1200,
      lifetimePoints: 6000,
      discountRate: 0.05,
    });
  });

  it('PointsTransactionDto.from projects ledger fields', () => {
    expect(PointsTransactionDto.from(txn)).toEqual({
      id: 'txn-1',
      type: PointsTxnType.EARN,
      points: 60,
      orderId: 'ord-1',
      reason: 'Order completed',
      expiresAt: txn.expiresAt,
      createdAt: txn.createdAt,
    });
  });

  it('RewardItemDto.from projects catalog fields', () => {
    const item: RewardItemRecord = {
      id: 'ri-1',
      name: 'Galon',
      unit: 'galon',
      pointsCost: 800,
      imageUrl: 'x',
      active: true,
      stock: null,
      depotId: null,
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    expect(RewardItemDto.from(item)).toEqual({
      depotId: null,
      id: 'ri-1',
      name: 'Galon',
      unit: 'galon',
      pointsCost: 800,
      imageUrl: 'x',
      stock: null,
      active: true,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
  });

  it('RedeemResultDto.from projects the redemption + balance', () => {
    const out = RedeemResultDto.from({
      redemption: {
        id: 'rd-1',
        rewardItemId: 'ri-1',
        customerId: 'c',
        depotId: 'depot-1',
        pointsSpent: 800,
        status: 'ACTIVE',
        usedAt: null,
        cancelledAt: null,
        createdAt: new Date(),
      },
      pointsBalance: 400,
    });
    expect(out).toEqual({
      redemptionId: 'rd-1',
      rewardItemId: 'ri-1',
      pointsSpent: 800,
      pointsBalance: 400,
      status: 'ACTIVE',
    });
  });
});
