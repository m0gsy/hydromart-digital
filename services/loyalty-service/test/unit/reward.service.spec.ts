import { ForbiddenException } from '@nestjs/common';

import { AuthenticatedUser, Role } from '@hydromart/platform';

import {
  InsufficientPointsError,
  RewardAlreadyCancelledError,
  RewardAlreadyHandedOverError,
  RewardAlreadyUsedError,
  RewardItemNotFoundError,
  RewardOutOfStockError,
  RewardRedemptionNotFoundError,
} from '../../src/domain/errors';
import { PointsTxnType } from '../../src/domain/points';
import { LoyaltyService } from '../../src/application/services/loyalty.service';
import { RewardService } from '../../src/application/services/reward.service';
import {
  InMemoryCustomerDirectory,
  InMemoryLoyaltyRepository,
  InMemoryRewardRepository,
  buildTestConfig,
} from '../support/fakes';

const CUSTOMER = '11111111-1111-1111-1111-111111111111';
const DEPOT = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const OTHER_DEPOT = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';

describe('RewardService', () => {
  let loyaltyRepo: InMemoryLoyaltyRepository;
  let rewardRepo: InMemoryRewardRepository;
  let service: RewardService;

  beforeEach(() => {
    loyaltyRepo = new InMemoryLoyaltyRepository();
    rewardRepo = new InMemoryRewardRepository(loyaltyRepo);
    const loyalty = new LoyaltyService(
      loyaltyRepo,
      buildTestConfig(),
      new InMemoryCustomerDirectory(),
    );
    service = new RewardService(rewardRepo, loyalty);
  });

  /** Give the customer a starting balance via a system reward grant. */
  async function seedBalance(points: number): Promise<void> {
    const loyalty = new LoyaltyService(
      loyaltyRepo,
      buildTestConfig(),
      new InMemoryCustomerDirectory(),
    );
    await loyalty.reward(CUSTOMER, points, 'seed');
  }

  it('lists only active catalog items', async () => {
    rewardRepo.seedItem({ id: 'a', pointsCost: 100, active: true });
    rewardRepo.seedItem({ id: 'b', pointsCost: 200, active: false });
    expect(await service.listCatalog()).toHaveLength(2 - 1);
  });

  // Owner, 2026-12-29: a franchise owner's own reward is offered, and handed over, at their depot only.
  it('offers and redeems the reward of one depot there and nowhere else', async () => {
    await seedBalance(500);
    rewardRepo.seedItem({ id: 'net', pointsCost: 100 });
    rewardRepo.seedItem({ id: 'own', pointsCost: 100, depotId: DEPOT });
    const ids = async (depotId?: string) => (await service.listCatalog(depotId)).map((i) => i.id);
    expect(await ids(DEPOT)).toEqual(['net', 'own']);
    expect(await ids(OTHER_DEPOT)).toEqual(['net']);
    expect(await ids()).toEqual(['net']);
    expect((await service.listAll([DEPOT])).map((i) => i.id)).toEqual(['own']);

    await expect(service.redeem(CUSTOMER, 'own', 'k-1', OTHER_DEPOT)).rejects.toBeInstanceOf(RewardItemNotFoundError);
    await expect(service.redeem(CUSTOMER, 'own', 'k-2', DEPOT)).resolves.toMatchObject({ pointsBalance: 400 });
  });

  it("lists the caller's own redemptions with the reward label, newest first", async () => {
    await seedBalance(3000);
    rewardRepo.seedItem({ id: 'gal', pointsCost: 800, name: 'Galon' });
    await service.redeem(CUSTOMER, 'gal', 'key-1', DEPOT);
    await service.redeem(CUSTOMER, 'gal', 'key-2', DEPOT);
    // Someone else's redemption must not leak into the list.
    const other = '22222222-2222-2222-2222-222222222222';
    await new LoyaltyService(
      loyaltyRepo,
      buildTestConfig(),
      new InMemoryCustomerDirectory(),
    ).reward(other, 1000, 'seed');
    await service.redeem(other, 'gal', 'key-3', DEPOT);

    const mine = await service.listMine(CUSTOMER);

    expect(mine).toHaveLength(2);
    expect(mine.every((r) => r.customerId === CUSTOMER)).toBe(true);
    expect(mine[0]?.rewardName).toBe('Galon');
    expect(mine[0]!.createdAt.getTime()).toBeGreaterThanOrEqual(mine[1]!.createdAt.getTime());
  });

  it('scopes the queue to one depot, and legacy depot-less rows stay visible to all', async () => {
    await seedBalance(4000);
    rewardRepo.seedItem({ id: 'gal', pointsCost: 800, name: 'Galon' });
    const mine = await service.redeem(CUSTOMER, 'gal', 'key-1', DEPOT);
    const theirs = await service.redeem(CUSTOMER, 'gal', 'key-2', OTHER_DEPOT);
    // A row from before the question existed: no depot recorded, and none can be inferred.
    const legacy = await service.redeem(CUSTOMER, 'gal', 'key-3', DEPOT);
    const legacyRow = rewardRepo.redemptions.find((r) => r.id === legacy.redemption.id)!;
    legacyRow.depotId = null;

    const queue = await service.listAwaitingHandover([DEPOT]);

    expect(queue.map((r) => r.id).sort()).toEqual(
      [mine.redemption.id, legacy.redemption.id].sort(),
    );
    expect(queue.map((r) => r.id)).not.toContain(theirs.redemption.id);
    // Head office asks for everything and gets all three.
    expect(await service.listAwaitingHandover()).toHaveLength(3);
  });

  it('records the depot the customer chose', async () => {
    await seedBalance(1000);
    rewardRepo.seedItem({ id: 'gal', pointsCost: 800 });
    const result = await service.redeem(CUSTOMER, 'gal', 'key-1', DEPOT);
    expect(result.redemption.depotId).toBe(DEPOT);
  });

  it('hand-over queue holds only ACTIVE rows — cancelled and collected ones drop out', async () => {
    await seedBalance(3000);
    rewardRepo.seedItem({ id: 'gal', pointsCost: 800, name: 'Galon' });
    const kept = await service.redeem(CUSTOMER, 'gal', 'key-1', DEPOT);
    const cancelled = await service.redeem(CUSTOMER, 'gal', 'key-2', DEPOT);
    const collected = await service.redeem(CUSTOMER, 'gal', 'key-3', DEPOT);
    await service.cancel(CUSTOMER, cancelled.redemption.id);
    await service.markUsed(collected.redemption.id);

    const queue = await service.listAwaitingHandover();

    expect(queue.map((r) => r.id)).toEqual([kept.redemption.id]);
  });

  it('redeems an item, debiting the balance without touching lifetime points', async () => {
    await seedBalance(1000);
    rewardRepo.seedItem({ id: 'gal', pointsCost: 800, name: 'Galon' });

    const result = await service.redeem(CUSTOMER, 'gal', 'key-1', DEPOT);

    expect(result.pointsBalance).toBe(200);
    const acc = await loyaltyRepo.findAccount(CUSTOMER);
    expect(acc?.pointsBalance).toBe(200);
    expect(acc?.lifetimePoints).toBe(1000); // spend never lowers lifetime/tier
    const redeemTxn = loyaltyRepo.txns.find((t) => t.type === PointsTxnType.REDEEM);
    expect(redeemTxn?.points).toBe(-800);
  });

  it('is idempotent: a repeat with the same key does not debit twice', async () => {
    await seedBalance(1000);
    rewardRepo.seedItem({ id: 'gal', pointsCost: 800 });

    const first = await service.redeem(CUSTOMER, 'gal', 'key-1', DEPOT);
    const second = await service.redeem(CUSTOMER, 'gal', 'key-1', DEPOT);

    expect(second.redemption.id).toBe(first.redemption.id);
    expect((await loyaltyRepo.findAccount(CUSTOMER))?.pointsBalance).toBe(200);
    expect(rewardRepo.redemptions).toHaveLength(1);
  });

  it('rejects a redemption when the balance is too low', async () => {
    await seedBalance(100);
    rewardRepo.seedItem({ id: 'gal', pointsCost: 800 });
    await expect(service.redeem(CUSTOMER, 'gal', 'key-1', DEPOT)).rejects.toBeInstanceOf(
      InsufficientPointsError,
    );
  });

  it('rejects a redemption for an out-of-stock item', async () => {
    await seedBalance(5000);
    rewardRepo.seedItem({ id: 'disp', pointsCost: 100, stock: 0 });
    await expect(service.redeem(CUSTOMER, 'disp', 'key-1', DEPOT)).rejects.toBeInstanceOf(
      RewardOutOfStockError,
    );
  });

  it('rejects an unknown or inactive item', async () => {
    await seedBalance(5000);
    rewardRepo.seedItem({ id: 'off', pointsCost: 100, active: false });
    await expect(service.redeem(CUSTOMER, 'off', 'key-1', DEPOT)).rejects.toBeInstanceOf(
      RewardItemNotFoundError,
    );
    await expect(service.redeem(CUSTOMER, 'missing', 'key-2', DEPOT)).rejects.toBeInstanceOf(
      RewardItemNotFoundError,
    );
  });

  it('decrements finite stock on redeem', async () => {
    await seedBalance(1000);
    rewardRepo.seedItem({ id: 'seg', pointsCost: 100, stock: 3 });
    await service.redeem(CUSTOMER, 'seg', 'key-1', DEPOT);
    expect((await rewardRepo.findItem('seg'))?.stock).toBe(2);
  });

  describe('catalogue management', () => {
    it('lists retired items that the customer catalogue hides', async () => {
      rewardRepo.seedItem({ id: 'live', pointsCost: 100 });
      rewardRepo.seedItem({ id: 'gone', pointsCost: 100, active: false });
      expect(await service.listCatalog()).toHaveLength(1);
      expect(await service.listAll()).toHaveLength(2);
    });

    it('creates an item that then shows in the catalogue', async () => {
      const created = await service.createItem({
        name: 'Galon gratis',
        unit: 'gratis 1 galon',
        pointsCost: 500,
        imageUrl: null,
        stock: 10,
        active: true,
        depotId: null,
      });
      expect(created.id).toBeDefined();
      expect(await service.listCatalog()).toHaveLength(1);
    });

    it('retires an item with active:false so it leaves the catalogue', async () => {
      const created = await service.createItem({
        name: 'Galon gratis',
        unit: 'gratis 1 galon',
        pointsCost: 500,
        imageUrl: null,
        stock: null,
        active: true,
        depotId: null,
      });
      // CA-2-53: a save says which version it started from.
      const updated = await service.updateItem(
        created.id,
        { active: false },
        created.updatedAt.toISOString(),
      );
      expect(updated.active).toBe(false);
      expect(await service.listCatalog()).toHaveLength(0);
    });

    /*
     * CA-2-53. The points price on this row is what a customer pays, and two people
     * editing the item at once used to produce whichever of them saved last.
     */
    it('refuses an item save built on a copy that is already out of date', async () => {
      const created = await service.createItem({
        name: 'Galon gratis',
        unit: 'gratis 1 galon',
        pointsCost: 500,
        imageUrl: null,
        stock: null,
        active: true,
        depotId: null,
      });
      await service.updateItem(created.id, { pointsCost: 400 }, created.updatedAt.toISOString());

      await expect(
        service.updateItem(created.id, { pointsCost: 100 }, created.updatedAt.toISOString()),
      ).rejects.toMatchObject({ code: 'STALE_WRITE', status: 409 });
    });

    it('rejects an update to an item that does not exist', async () => {
      await expect(service.updateItem('missing', { stock: 5 })).rejects.toBeInstanceOf(
        RewardItemNotFoundError,
      );
    });
  });

  describe('cancel (M14-03)', () => {
    async function redeemOne(stock: number | null = 3) {
      await seedBalance(1000);
      rewardRepo.seedItem({ id: 'gal', pointsCost: 800, name: 'Galon', stock });
      return service.redeem(CUSTOMER, 'gal', 'key-1', DEPOT);
    }

    it('gives the points back and puts the stock on the shelf again', async () => {
      const { redemption } = await redeemOne();
      expect((await rewardRepo.findItem('gal'))!.stock).toBe(2);

      const out = await service.cancel(CUSTOMER, redemption.id);

      expect(out.pointsBalance).toBe(1000);
      expect(out.redemption.status).toBe('CANCELLED');
      expect(out.redemption.cancelledAt).not.toBeNull();
      expect((await rewardRepo.findItem('gal'))!.stock).toBe(3);
      // The refund is a ledger entry, not a silent balance edit.
      const credits = loyaltyRepo.txns.filter(
        (t) => t.type === PointsTxnType.REDEEM && t.points > 0,
      );
      expect(credits).toHaveLength(1);
      expect(credits[0].points).toBe(800);
    });

    it('refuses once staff marked the reward as handed over', async () => {
      const { redemption } = await redeemOne();
      await service.markUsed(redemption.id);

      await expect(service.cancel(CUSTOMER, redemption.id)).rejects.toBeInstanceOf(
        RewardAlreadyUsedError,
      );
      // No refund leaked through: stock stays consumed and no credit entry exists.
      expect((await rewardRepo.findItem('gal'))!.stock).toBe(2);
      expect(
        loyaltyRepo.txns.filter((t) => t.type === PointsTxnType.REDEEM && t.points > 0),
      ).toHaveLength(0);
    });

    it('refuses a second cancellation instead of minting points', async () => {
      const { redemption } = await redeemOne();
      await service.cancel(CUSTOMER, redemption.id);

      await expect(service.cancel(CUSTOMER, redemption.id)).rejects.toBeInstanceOf(
        RewardAlreadyCancelledError,
      );
      const account = await rewardRepo.findRedemption(redemption.id);
      expect(account!.status).toBe('CANCELLED');
    });

    it("will not let one customer cancel another's redemption", async () => {
      const { redemption } = await redeemOne();
      await expect(
        service.cancel('22222222-2222-2222-2222-222222222222', redemption.id),
      ).rejects.toBeInstanceOf(RewardRedemptionNotFoundError);
    });

    it('reports an unknown redemption as missing', async () => {
      await expect(service.cancel(CUSTOMER, 'nope')).rejects.toBeInstanceOf(
        RewardRedemptionNotFoundError,
      );
    });

    it('cancels an unlimited-stock reward without touching any counter', async () => {
      const { redemption } = await redeemOne(null);
      const out = await service.cancel(CUSTOMER, redemption.id);
      expect(out.redemption.status).toBe('CANCELLED');
      expect((await rewardRepo.findItem('gal'))!.stock).toBeNull();
    });
  });

  /*
   * PLP-09. An ACTIVE redemption held its stock and its customer's points forever unless the
   * customer cancelled. Owner decision: after 60 days it lapses, and the points come back.
   */
  describe('expireStale (PLP-09)', () => {
    const DAY = 24 * 60 * 60 * 1000;
    async function redeemAt(daysAgo: number, key: string, stock: number | null = 3) {
      await seedBalance(1000);
      if (!(await rewardRepo.findItem('gal'))) {
        rewardRepo.seedItem({ id: 'gal', pointsCost: 400, name: 'Galon', stock });
      }
      const { redemption } = await service.redeem(CUSTOMER, 'gal', key, DEPOT);
      const row = rewardRepo.redemptions.find((r) => r.id === redemption.id)!;
      row.createdAt = new Date(Date.now() - daysAgo * DAY);
      return row;
    }

    it('lapses a redemption older than 60 days: points back, stock back', async () => {
      const old = await redeemAt(61, 'k1');
      expect((await rewardRepo.findItem('gal'))!.stock).toBe(2);
      expect(await service.expireStale()).toBe(1);
      expect(old.status).toBe('CANCELLED');
      expect((await rewardRepo.findItem('gal'))!.stock).toBe(3);
      const credits = loyaltyRepo.txns.filter((t) => t.type === PointsTxnType.REDEEM && t.points > 0);
      expect(credits).toHaveLength(1);
      expect(credits[0].reason).toMatch(/Expired/);
    });

    it('leaves a recent redemption, and a handed-over one, alone', async () => {
      const recent = await redeemAt(59, 'k1');
      const used = await redeemAt(90, 'k2');
      await service.markUsed(used.id);
      expect(await service.expireStale()).toBe(0);
      expect(recent.status).toBe('ACTIVE');
      expect(used.status).toBe('USED');
    });

    it('a second run finds nothing more (no double refund)', async () => {
      await redeemAt(61, 'k1');
      await service.expireStale();
      expect(await service.expireStale()).toBe(0);
      expect(loyaltyRepo.txns.filter((t) => t.type === PointsTxnType.REDEEM && t.points > 0)).toHaveLength(1);
    });

    it('skips a row it lost to a hand-over mid-sweep and carries on with the rest', async () => {
      await redeemAt(61, 'k1');
      await redeemAt(62, 'k2');
      const realCancel = rewardRepo.cancel.bind(rewardRepo);
      let first = true;
      jest.spyOn(rewardRepo, 'cancel').mockImplementation(async (m) => {
        if (first) {
          first = false;
          throw new Error('lost the race to a hand-over');
        }
        return realCancel(m);
      });
      expect(await service.expireStale()).toBe(1);
    });
  });

  describe('markUsed (M14-03)', () => {
    async function redeemOne() {
      await seedBalance(1000);
      rewardRepo.seedItem({ id: 'gal', pointsCost: 800, name: 'Galon', stock: 3 });
      return service.redeem(CUSTOMER, 'gal', 'key-1', DEPOT);
    }

    it('closes the cancellation window and is idempotent', async () => {
      const { redemption } = await redeemOne();
      const first = await service.markUsed(redemption.id);
      expect(first.status).toBe('USED');
      expect(first.usedAt).not.toBeNull();

      const again = await service.markUsed(redemption.id);
      expect(again.usedAt).toEqual(first.usedAt); // no second stamp
    });

    it('cannot hand over a redemption that was already cancelled', async () => {
      const { redemption } = await redeemOne();
      await service.cancel(CUSTOMER, redemption.id);
      await expect(service.markUsed(redemption.id)).rejects.toBeInstanceOf(
        RewardAlreadyCancelledError,
      );
    });

    it('reports an unknown redemption as missing', async () => {
      await expect(service.markUsed('nope')).rejects.toBeInstanceOf(RewardRedemptionNotFoundError);
    });

    /*
     * AUTHZ-A6. Handing a reward over burns the customer's points and shuts the cancel
     * window for good. It took an id and nothing else, so a depot head could burn a
     * redemption a customer had left for collection at a DIFFERENT depot: the points are
     * gone, the customer can no longer cancel, and the reward is still on the other depot's
     * shelf.
     */
    it('refuses a redemption left for collection at another depot', async () => {
      const { redemption } = await redeemOne();
      const outsider = {
        sub: 'kepala-lain',
        role: Role.KEPALA_DEPOT,
        depotId: OTHER_DEPOT,
        depotIds: [OTHER_DEPOT],
      } as unknown as AuthenticatedUser;

      await expect(service.markUsed(redemption.id, outsider)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      const insider = {
        sub: 'kepala',
        role: Role.KEPALA_DEPOT,
        depotId: DEPOT,
        depotIds: [DEPOT],
      } as unknown as AuthenticatedUser;
      await expect(service.markUsed(redemption.id, insider)).resolves.toMatchObject({
        status: 'USED',
      });
    });

    // A row from before collection depots were recorded shows in EVERY depot's queue on
    // purpose (otherwise nobody could hand it over). That stays true.
    it('still lets any depot hand over a legacy redemption with no depot', async () => {
      const { redemption } = await redeemOne();
      rewardRepo.redemptions.find((r) => r.id === redemption.id)!.depotId = null;
      const anyDepot = {
        sub: 'kepala-lain',
        role: Role.KEPALA_DEPOT,
        depotId: OTHER_DEPOT,
        depotIds: [OTHER_DEPOT],
      } as unknown as AuthenticatedUser;

      await expect(service.markUsed(redemption.id, anyDepot)).resolves.toMatchObject({
        status: 'USED',
      });
    });
  });

  /*
   * CA-2-65: two depots, one reward, two hand-overs.
   *
   * A redemption with no collection depot appears in EVERY depot's queue on purpose — those
   * predate the collection-depot question and somebody has to be able to hand them over. So
   * two counters really can be holding the same row. `markUsed` read the status and then
   * wrote with `where: { id }` alone, so both passed the read, both wrote USED, and both were
   * answered "berhasil": two rewards off two shelves against one line in the ledger.
   *
   * The guard belongs in the WHERE clause — which is what the note on `cancel`, eight lines
   * below it in the same repository, has said all along.
   */
  describe('RewardService concurrent hand-over (CA-2-65)', () => {
    async function redeemOne() {
      await seedBalance(1000);
      rewardRepo.seedItem({ id: 'gal', pointsCost: 800, name: 'Galon', stock: 3 });
      return service.redeem(CUSTOMER, 'gal', 'key-1', DEPOT);
    }

    it('lets exactly one depot win, and tells the other', async () => {
      const { redemption } = await redeemOne();

      const [first, second] = await Promise.allSettled([
        service.markUsed(redemption.id),
        service.markUsed(redemption.id),
      ]);

      const outcomes = [first, second];
      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
      const loser = outcomes.find((o) => o.status === 'rejected') as PromiseRejectedResult;
      expect(loser.reason).toBeInstanceOf(RewardAlreadyHandedOverError);
    });

    it('is still idempotent for a caller retrying its own successful hand-over', async () => {
      const { redemption } = await redeemOne();
      await service.markUsed(redemption.id);

      // A retry after a timeout must not be reported as somebody else's win.
      await expect(service.markUsed(redemption.id)).resolves.toMatchObject({ status: 'USED' });
    });
  });
});
