import { randomUUID } from 'node:crypto';

import { Logger } from '@nestjs/common';
import { SettingRow } from '@hydromart/platform';

import { InvalidAdjustmentError } from '../../src/domain/errors';
import { MembershipTier } from '../../src/domain/membership';
import { PointsTxnType, REVERSED_BEFORE_EARN_REASON } from '../../src/domain/points';
import { LoyaltyService } from '../../src/application/services/loyalty.service';
import {
  InMemoryCustomerDirectory,
  InMemoryLoyaltyRepository,
  buildTestConfig,
  buildTestConfigWithSettings,
} from '../support/fakes';

/*
 * LOY-1 + LOY-2. `adjust` took a customer id and any number at all from anybody holding
 * `loyaltyAdjust`, and wrote no actor: a depot MANAGER could mint unlimited points onto any
 * account in the network, traceable to nobody. Points buy gallons at the counter.
 */
describe('LoyaltyService.adjust — fence, ceiling, signature', () => {
  const MANAGER = (depotIds: string[]) => ({ id: 'mgr-1', capped: true, depotIds });

  function build(byDepot: Record<string, string[]>) {
    const repo = new InMemoryLoyaltyRepository();
    return {
      repo,
      service: new LoyaltyService(
        repo,
        buildTestConfig(),
        new InMemoryCustomerDirectory([], byDepot),
      ),
    };
  }

  it('refuses a correction on a customer who belongs to another depot', async () => {
    const { service, repo } = build({ 'depot-1': ['mine'] });
    await expect(service.adjust('theirs', 100, 'goodwill', MANAGER(['depot-1']))).rejects.toThrow(
      /bukan pelanggan depot Anda/,
    );
    expect(repo.txns).toHaveLength(0);
  });

  it('allows the same correction on the depot’s own customer, and signs it', async () => {
    const { service, repo } = build({ 'depot-1': ['mine'] });
    await service.adjust('mine', 100, 'goodwill', MANAGER(['depot-1']));
    expect(repo.txns).toHaveLength(1);
    expect(repo.txns[0]).toMatchObject({ points: 100 });
  });

  it('refuses a correction larger than the ceiling, in either direction', async () => {
    const { service } = build({ 'depot-1': ['mine'] });
    await service.reward('mine', 5000, 'seed');
    for (const points of [1001, -1001]) {
      await expect(service.adjust('mine', points, 'big', MANAGER(['depot-1']))).rejects.toThrow(
        /maksimal 1000 poin/,
      );
    }
    // Exactly the ceiling is allowed: a limit somebody cannot reach is a different limit.
    await expect(service.adjust('mine', 1000, 'at the ceiling', MANAGER(['depot-1']))).resolves
      .toBeDefined();
  });

  it('does not cap head office, which carries no depot list', async () => {
    const { service } = build({ 'depot-1': ['mine'] });
    await expect(
      service.adjust('anyone', 50000, 'HQ correction', { id: 'hq-1', capped: false }),
    ).resolves.toMatchObject({ pointsBalance: 50000 });
  });
});

/* F-019: a request to see what is held must not create something to hold. */
describe('LoyaltyService.exportPerson', () => {
  it('answers the balance and the ledger, and opens no account for a person without one', async () => {
    const repo = new InMemoryLoyaltyRepository();
    const service = new LoyaltyService(repo, buildTestConfig(), new InMemoryCustomerDirectory([], {}));
    await expect(service.exportPerson('nobody')).resolves.toEqual({
      account: null,
      transactions: [],
      truncated: false,
    });
    expect(repo.accounts).toHaveLength(0);

    await service.reward('cust-1', 50, 'ulang tahun');
    await expect(service.exportPerson('cust-1')).resolves.toMatchObject({
      account: { pointsBalance: 50 },
      transactions: [{ points: 50, reason: 'ulang tahun' }],
      truncated: false,
    });
  });
});

/*
 * LOY-6 + LOY-7. Reversing a sale went through `adjust`, which refused outright once the
 * customer had spent the points — leaving a voided sale's points in circulation — and left
 * `lifetimePoints` alone, so the void still counted towards GOLD. It also debited whoever
 * the caller's body named, and a retry debited twice.
 */
/*
 * LOY-10. The ledger was outside the UU PDP erasure fan-out entirely — nothing in the
 * deletion path had ever heard of it — so every free-text note staff typed against a
 * customer's points survived their erasure. The points stay: a balance is money owed.
 */
describe('LoyaltyService.anonymise', () => {
  it('clears the notes on one customer’s ledger and leaves the points alone', async () => {
    const repo = new InMemoryLoyaltyRepository();
    const service = new LoyaltyService(repo, buildTestConfig(), new InMemoryCustomerDirectory());
    await service.reward('cust-1', 100, 'ganti rugi antar telat ke Bu Sri, 0812');
    await service.reward('cust-2', 50, 'someone else');

    await expect(service.anonymise('cust-1')).resolves.toEqual({ erased: 1 });
    expect(repo.txns.find((t) => t.customerId === 'cust-1')?.reason).toBeNull();
    expect((await service.getAccount('cust-1')).pointsBalance).toBe(100);
    // Nobody else's note is touched.
    expect(repo.txns.find((t) => t.customerId === 'cust-2')?.reason).toBe('someone else');
  });
});

describe('LoyaltyService.reverseEarnForOrder', () => {
  let repo: InMemoryLoyaltyRepository;
  let service: LoyaltyService;

  beforeEach(() => {
    repo = new InMemoryLoyaltyRepository();
    service = new LoyaltyService(repo, buildTestConfig(), new InMemoryCustomerDirectory());
  });

  it('takes back the points and the lifetime they earned', async () => {
    const orderId = randomUUID();
    await service.earnForOrder('cust-1', orderId, 60000);
    const after = await service.reverseEarnForOrder('cust-1', orderId, 'sale voided');
    expect(after.pointsBalance).toBe(0);
    expect(after.lifetimePoints).toBe(0);
  });

  it('is a no-op the second time the same void arrives', async () => {
    const orderId = randomUUID();
    await service.earnForOrder('cust-1', orderId, 60000);
    await service.reverseEarnForOrder('cust-1', orderId, 'sale voided');
    const again = await service.reverseEarnForOrder('cust-1', orderId, 'sale voided');
    expect(again.pointsBalance).toBe(0);
    expect(repo.txns.filter((t) => t.orderId === orderId && t.points < 0)).toHaveLength(1);
  });

  it('still reverses when the points were already spent, flooring at zero', async () => {
    const orderId = randomUUID();
    await service.earnForOrder('cust-1', orderId, 60000);
    await service.adjust('cust-1', -60, 'spent it', { id: 'hq-1', capped: false });
    const after = await service.reverseEarnForOrder('cust-1', orderId, 'sale voided');
    expect(after.pointsBalance).toBe(0);
  });

  it('debits whoever earned the points, not whoever the caller names', async () => {
    const orderId = randomUUID();
    await service.earnForOrder('earner', orderId, 60000);
    await service.reward('victim', 500, 'unrelated');
    await service.reverseEarnForOrder('victim', orderId, 'sale voided');
    expect((await service.getAccount('victim')).pointsBalance).toBe(500);
    expect((await service.getAccount('earner')).pointsBalance).toBe(0);
  });
});

/*
 * VOID-1. A sale voided at the counter asks loyalty to take back the points it earned. The
 * award itself is an outbox delivery and can still be in flight, so the void can arrive FIRST:
 * it found no EARN, did nothing and left no trace — and the award then landed and kept the
 * points of a sale that no longer existed. The void now leaves a zero-point tombstone, and an
 * award for an order that has one is refused.
 */
describe('LoyaltyService — a void that arrives before its award (VOID-1)', () => {
  let repo: InMemoryLoyaltyRepository;
  let service: LoyaltyService;

  beforeEach(() => {
    repo = new InMemoryLoyaltyRepository();
    service = new LoyaltyService(repo, buildTestConfig(), new InMemoryCustomerDirectory());
  });

  it('leaves a zero-point tombstone and changes neither balance, lifetime nor tier', async () => {
    await service.reward('cust-1', 6000, 'seed'); // 6000 lifetime points → GOLD
    const before = await service.getAccount('cust-1');
    const orderId = randomUUID();

    const after = await service.reverseEarnForOrder('cust-1', orderId, 'Penjualan konter dibatalkan');

    expect(after).toEqual(before); // not even `updatedAt` moved: the account row was not written
    expect(after).toMatchObject({
      pointsBalance: 6000,
      lifetimePoints: 6000,
      tier: MembershipTier.GOLD,
    });
    expect(repo.txns.filter((t) => t.orderId === orderId)).toEqual([
      expect.objectContaining({
        type: PointsTxnType.ADJUST,
        customerId: 'cust-1',
        points: 0,
        reason: REVERSED_BEFORE_EARN_REASON,
      }),
    ]);
  });

  it('refuses the award that was still in flight: nothing earned, net zero', async () => {
    const orderId = randomUUID();
    await service.reverseEarnForOrder('cust-1', orderId, 'sale voided');

    const award = await service.earnForOrder('cust-1', orderId, 60000);

    // The answer of an order that earned nothing, so order-service finishes the outbox row
    // (a 2xx with `pointsEarned: 0`) instead of retrying it, and sends no "you earned" message.
    expect(award).toMatchObject({ pointsEarned: 0, alreadyEarned: false, tierUpgradedTo: null });
    expect(award.account).toMatchObject({
      pointsBalance: 0,
      lifetimePoints: 0,
      tier: MembershipTier.REGULAR,
    });
    expect(repo.txns.filter((t) => t.type === PointsTxnType.EARN)).toHaveLength(0);
    expect(repo.txns.reduce((sum, t) => sum + t.points, 0)).toBe(0);
    expect(await service.getAccount('cust-1')).toMatchObject({ pointsBalance: 0, lifetimePoints: 0 });
  });

  it('logs the refusal, and refuses every retry of the award the same way', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const orderId = randomUUID();
      await service.reverseEarnForOrder('cust-1', orderId, 'sale voided');
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(service.earnForOrder('cust-1', orderId, 60000)).resolves.toMatchObject({
          pointsEarned: 0,
        });
      }
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(orderId));
      expect(repo.txns.filter((t) => t.orderId === orderId)).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('leaves one tombstone however often the void is replayed', async () => {
    const orderId = randomUUID();
    await service.reverseEarnForOrder('cust-1', orderId, 'sale voided');
    await service.reverseEarnForOrder('cust-1', orderId, 'sale voided');
    expect(repo.txns.filter((t) => t.orderId === orderId)).toHaveLength(1);
  });

  it('only closes the door on that order', async () => {
    await service.reverseEarnForOrder('cust-1', randomUUID(), 'sale voided');
    const other = await service.earnForOrder('cust-1', randomUUID(), 60000);
    expect(other.pointsEarned).toBe(60);
    expect(other.account.pointsBalance).toBe(60);
  });

  // The void looked, found nothing, and the award committed before the void wrote. What the
  // void does is decided where it writes, not off its own earlier look — or the points stay.
  it('takes back an award that landed between the void’s look and its write', async () => {
    const orderId = randomUUID();
    await service.earnForOrder('cust-1', orderId, 60000);
    jest.spyOn(repo, 'findEarnByOrder').mockResolvedValueOnce(null); // the void's look, too early

    const after = await service.reverseEarnForOrder('cust-1', orderId, 'sale voided');

    expect(after).toMatchObject({ pointsBalance: 0, lifetimePoints: 0 });
    expect(
      repo.txns.filter((t) => t.orderId === orderId && t.type === PointsTxnType.ADJUST),
    ).toEqual([expect.objectContaining({ points: -60 })]);
  });

  // `earnForOrder` never writes an EARN below one point, so such a row is a defect, not a sale
  // that earned. The void has nothing to take back from it and writes nothing over it.
  it('leaves an EARN that took nothing alone', async () => {
    const orderId = randomUUID();
    const account = await service.getAccount('cust-1');
    repo.txns.push({
      id: randomUUID(),
      customerId: 'cust-1',
      type: PointsTxnType.EARN,
      points: 0,
      orderId,
      reason: null,
      expiresAt: null,
      expired: false,
      createdAt: new Date(),
    });

    await expect(service.reverseEarnForOrder('cust-1', orderId, 'sale voided')).resolves.toEqual(
      account,
    );
    expect(repo.txns.filter((t) => t.type === PointsTxnType.ADJUST)).toHaveLength(0);
  });

  it('keeps the tombstone out of the points history and out of its total', async () => {
    await service.earnForOrder('cust-1', randomUUID(), 60000);
    await service.reverseEarnForOrder('cust-1', randomUUID(), 'voided before its award');
    // A referral void that found no reward yet also writes a zero-point row. It has no order,
    // so it is not this tombstone and stays where it always was.
    await service.reverseReferralReward('cust-1', `referral:${randomUUID()}:referrer`);

    const page = await service.listTransactions('cust-1');

    expect(page.total).toBe(2);
    expect(page.items.some((t) => t.reason === REVERSED_BEFORE_EARN_REASON)).toBe(false);
    expect(page.items.some((t) => t.type === PointsTxnType.ADJUST && t.orderId === null)).toBe(true);
  });
});

describe('LoyaltyService', () => {
  let repo: InMemoryLoyaltyRepository;
  let service: LoyaltyService;

  beforeEach(() => {
    repo = new InMemoryLoyaltyRepository();
    service = new LoyaltyService(repo, buildTestConfig(), new InMemoryCustomerDirectory());
  });

  it('a reward carrying the same idempotency key is granted once, and answers with the account', async () => {
    const first = await service.reward('cust-1', 100, 'Birthday reward 2026', 'birthday:2026');
    const again = await service.reward('cust-1', 100, 'Birthday reward 2026', 'birthday:2026');
    expect(first.pointsBalance).toBe(100);
    expect(again.pointsBalance).toBe(100);
    expect(repo.txns.filter((t) => t.reason === 'Birthday reward 2026')).toHaveLength(1);
    // A different year is a different reward; no key at all always records.
    await service.reward('cust-1', 100, 'Birthday reward 2027', 'birthday:2027');
    await service.reward('cust-1', 10, 'bonus');
    await service.reward('cust-1', 10, 'bonus');
    expect((await service.getAccount('cust-1')).pointsBalance).toBe(220);
  });

  it('reverses a referral reward once, records spent shortfall, and blocks late grants', async () => {
    const referralId = randomUUID();
    const orderId = randomUUID();
    const key = `referral:${referralId}:${orderId}:referrer`;
    const lateKey = `referral:${referralId}:${orderId}:referee`;
    await service.reward('cust-1', 500, 'referral', key);
    await service.adjust('cust-1', -400, 'spent', { id: 'staff', capped: false });
    const result = await service.reverseReferralReward('cust-1', key);
    expect(result.account.pointsBalance).toBe(0);
    expect(result.account.lifetimePoints).toBe(0);
    expect(result.uncollected).toBe(400);
    expect(repo.txns.at(-1)?.uncollectedPoints).toBe(400);
    expect((await service.reverseReferralReward('cust-1', key)).uncollected).toBe(400);
    expect(repo.txns.filter((t) => t.uncollectedPoints === 400)).toHaveLength(1);
    await service.anonymise('cust-1');
    expect(repo.txns.find((t) => t.uncollectedPoints === 400)?.reason).toBeNull();
    expect(repo.txns.find((t) => t.uncollectedPoints === 400)?.uncollectedPoints).toBe(400);
    await service.reverseReferralReward('cust-2', lateKey);
    await service.reward('cust-2', 250, 'late referral', lateKey);
    expect((await service.getAccount('cust-2')).pointsBalance).toBe(0);
    await expect(service.reverseReferralReward('cust-1', 'birthday:2026')).rejects.toThrow('Invalid referral reward key');
  });

  it('rethrows any other failure while granting a keyed reward', async () => {
    jest.spyOn(repo, 'recordAdjustment').mockRejectedValueOnce(new Error('db down'));
    await expect(service.reward('cust-1', 100, 'x', 'k')).rejects.toThrow('db down');
  });

  it('lazily creates a REGULAR account on first read', async () => {
    const account = await service.getAccount('cust-1');
    expect(account).toMatchObject({
      tier: MembershipTier.REGULAR,
      pointsBalance: 0,
      lifetimePoints: 0,
    });
    expect(repo.accounts).toHaveLength(1);
  });

  // H-2. Every balance write used to be an absolute computed from a read taken outside
  // the transaction, so of two writes landing together the second erased the first.
  describe('concurrent point movements', () => {
    it('keeps both movements when an earn and a correction land together', async () => {
      await service.reward('cust-1', 100, 'seed');

      await Promise.all([
        service.earnForOrder('cust-1', randomUUID(), 60000),
        service.adjust('cust-1', -40, 'manual correction', { id: 'hq-1', capped: false }),
      ]);

      // 100 + 60 - 40. A stale absolute would leave 160 or 60, depending on who wrote last.
      expect((await service.getAccount('cust-1')).pointsBalance).toBe(120);
    });

    it('counts every reward toward lifetime, and promotes off the total the DB holds', async () => {
      await Promise.all([
        service.reward('cust-1', 3000, 'referral a'),
        service.reward('cust-1', 3000, 'referral b'),
      ]);

      const account = await service.getAccount('cust-1');
      expect(account.lifetimePoints).toBe(6000);
      // The tier both writes would have computed from their own stale read is SILVER;
      // the tier the authoritative 6000 earns is GOLD.
      expect(account.tier).toBe(MembershipTier.GOLD);
    });

    it('refuses the correction that the balance cannot cover, even against a stale read', async () => {
      await service.reward('cust-1', 100, 'seed');
      const account = await service.getAccount('cust-1');

      // Both corrections were priced against this same balance; only one can be paid.
      const results = await Promise.allSettled([
        service.adjust(account.customerId, -100, 'a', { id: 'hq-1', capped: false }),
        service.adjust(account.customerId, -100, 'b', { id: 'hq-1', capped: false }),
      ]);

      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect((await service.getAccount('cust-1')).pointsBalance).toBe(0);
    });
  });

  it('awards floor(subtotal / rate) points on a completed order (BR-013)', async () => {
    const result = await service.earnForOrder('cust-1', randomUUID(), 60000);
    expect(result.pointsEarned).toBe(60);
    expect(result.pointsOnRecord).toBe(60);
    expect(result.alreadyEarned).toBe(false);
    expect(result.account.pointsBalance).toBe(60);
    expect(result.account.lifetimePoints).toBe(60);
  });

  describe('reverseEarnForOrder', () => {
    it('takes back exactly what that order earned', async () => {
      const orderId = randomUUID();
      await service.earnForOrder('cust-1', orderId, 60000);

      const account = await service.reverseEarnForOrder('cust-1', orderId, 'Konter dibatalkan');

      expect(account.pointsBalance).toBe(0);
      expect(repo.txns.filter((t) => t.type === PointsTxnType.ADJUST)).toHaveLength(1);
    });

    // A sale below the earn threshold never awarded anything. Reversing it must not fail the
    // void and must not move the account. VOID-1: it is no longer traceless — "no EARN yet"
    // may be an award still in flight — so it leaves one zero-point tombstone, not a debit.
    it('leaves the account alone for an order that never earned, and a tombstone for it', async () => {
      await service.earnForOrder('cust-1', randomUUID(), 60000);
      const orderId = randomUUID();
      const account = await service.reverseEarnForOrder('cust-1', orderId, 'Batal');
      expect(account.pointsBalance).toBe(60);
      expect(repo.txns.filter((t) => t.type === PointsTxnType.ADJUST)).toEqual([
        expect.objectContaining({ orderId, points: 0 }),
      ]);
    });
  });

  it('is idempotent per order — a repeat earn is a no-op', async () => {
    const orderId = randomUUID();
    await service.earnForOrder('cust-1', orderId, 60000);
    const again = await service.earnForOrder('cust-1', orderId, 60000);
    expect(again.alreadyEarned).toBe(true);
    expect(again.pointsEarned).toBe(0);
    expect(again.account.pointsBalance).toBe(60);
    expect(repo.txns.filter((t) => t.type === PointsTxnType.EARN)).toHaveLength(1);
  });

  // The first call committed and its answer was lost: the retry credits nothing and still says what the
  // order earned, so order-service can send the notice the lost answer would have triggered.
  it('reports what the order earned on the retry of a call whose answer was lost', async () => {
    const orderId = randomUUID();
    await service.earnForOrder('cust-1', orderId, 60000);
    const again = await service.earnForOrder('cust-1', orderId, 60000);
    expect(again.pointsEarned).toBe(0);
    expect(again.pointsOnRecord).toBe(60);
  });

  it('reports nothing earned for a sale reversed before it earned, so nobody is told about points that never existed', async () => {
    const orderId = randomUUID();
    await service.reverseEarnForOrder('cust-1', orderId, 'Batal');
    const late = await service.earnForOrder('cust-1', orderId, 60000);
    expect(late.pointsOnRecord).toBe(0);
    expect(late.pointsEarned).toBe(0);
  });

  it('reports nothing earned for an order below the earn threshold', async () => {
    const small = await service.earnForOrder('cust-1', randomUUID(), 500);
    expect(small.pointsOnRecord).toBe(0);
  });

  it('upgrades the tier once lifetime points cross a threshold', async () => {
    const result = await service.earnForOrder('cust-1', randomUUID(), 1_000_000);
    expect(result.pointsEarned).toBe(1000);
    expect(result.account.tier).toBe(MembershipTier.SILVER);
  });

  describe('tierUpgradedTo', () => {
    it('names the tier an order lifted the customer into', async () => {
      const result = await service.earnForOrder('cust-1', randomUUID(), 1_000_000); // 1000 pts
      expect(result.tierUpgradedTo).toBe(MembershipTier.SILVER);
    });

    it('is null when the order earned points but did not cross a threshold', async () => {
      const result = await service.earnForOrder('cust-1', randomUUID(), 60000); // 60 pts
      expect(result.pointsEarned).toBe(60);
      expect(result.tierUpgradedTo).toBeNull();
    });

    it('is null for a customer already at that tier: an upgrade is a change, not a standing', async () => {
      await service.earnForOrder('cust-1', randomUUID(), 1_000_000); // → SILVER
      const next = await service.earnForOrder('cust-1', randomUUID(), 1_000_000); // 2000 pts, still SILVER
      expect(next.account.tier).toBe(MembershipTier.SILVER);
      expect(next.tierUpgradedTo).toBeNull();
    });

    it('reports the tier a big order jumped to, skipping the rungs between', async () => {
      const result = await service.earnForOrder('cust-1', randomUUID(), 6_000_000); // 6000 pts
      expect(result.tierUpgradedTo).toBe(MembershipTier.GOLD);
    });

    it('is null on a repeated earn, so a retry does not congratulate twice', async () => {
      const orderId = randomUUID();
      await service.earnForOrder('cust-1', orderId, 1_000_000);
      const again = await service.earnForOrder('cust-1', orderId, 1_000_000);
      expect(again.alreadyEarned).toBe(true);
      expect(again.tierUpgradedTo).toBeNull();
    });

    it('is null for a sub-threshold order that earned nothing', async () => {
      const result = await service.earnForOrder('cust-1', randomUUID(), 500);
      expect(result.tierUpgradedTo).toBeNull();
    });

    // `retier` can move a stored tier DOWN when a ladder was edited. That is not news.
    it('is null when the recomputed tier is LOWER than the stored one', async () => {
      const account = await service.getAccount('cust-1');
      await repo.setTier(account.id, MembershipTier.PLATINUM);
      const result = await service.earnForOrder('cust-1', randomUUID(), 60000); // 60 pts → REGULAR by points
      expect(result.account.tier).toBe(MembershipTier.REGULAR);
      expect(result.tierUpgradedTo).toBeNull();
    });
  });

  it('records nothing for a sub-threshold order but still reads as handled', async () => {
    const result = await service.earnForOrder('cust-1', randomUUID(), 500);
    expect(result.pointsEarned).toBe(0);
    expect(repo.txns).toHaveLength(0);
  });

  it('rejects an adjustment that would drive the balance negative', async () => {
    await service.earnForOrder('cust-1', randomUUID(), 60000); // balance 60
    await expect(service.adjust('cust-1', -100, 'over-refund', { id: 'hq-1', capped: false })).rejects.toBeInstanceOf(
      InvalidAdjustmentError,
    );
  });

  it('applies a positive adjustment to balance and lifetime', async () => {
    const account = await service.adjust('cust-1', 250, 'goodwill', { id: 'hq-1', capped: false });
    expect(account.pointsBalance).toBe(250);
    expect(account.lifetimePoints).toBe(250);
  });

  it('grants a flat REWARD toward balance and lifetime (referral bonus)', async () => {
    const account = await service.reward('cust-1', 500, 'Referral reward');
    expect(account.pointsBalance).toBe(500);
    expect(account.lifetimePoints).toBe(500);
    expect(repo.txns.some((t) => t.type === PointsTxnType.REWARD && t.points === 500)).toBe(true);
  });

  it('upgrades the tier when a REWARD crosses a threshold', async () => {
    const account = await service.reward('cust-1', 1000, 'Big referral');
    expect(account.tier).toBe(MembershipTier.SILVER);
  });

  // PAR-01. The sweep now has a switch and it ships OFF, so every expiry case below builds
  // a service with it explicitly on. `sweeper` is that service; `service` (switch off) is
  // what the last case in this block uses to assert the default.
  const sweeperFor = (repository: InMemoryLoyaltyRepository): LoyaltyService =>
    new LoyaltyService(
      repository,
      buildTestConfig({ LOYALTY_POINT_EXPIRY_SWEEP_ENABLED: '1' }),
      new InMemoryCustomerDirectory(),
    );

  it('sweeps expired lots into negative EXPIRE entries (BR-014)', async () => {
    // Earn with an already-past expiry so the lot is immediately due.
    const expired = new LoyaltyService(
      repo,
      buildTestConfig({ LOYALTY_POINT_EXPIRY_MONTHS: '-1' }),
      new InMemoryCustomerDirectory(),
    );
    await expired.earnForOrder('cust-1', randomUUID(), 60000); // 60 pts, expiry in the past

    const result = await sweeperFor(repo).runExpiry(new Date());
    expect(result.lotsExpired).toBe(1);
    expect(result.pointsExpired).toBe(60);

    const account = await service.getAccount('cust-1');
    expect(account.pointsBalance).toBe(0);
    expect(repo.txns.some((t) => t.type === PointsTxnType.EXPIRE && t.points === -60)).toBe(true);
  });

  // HD-18: the reminder reads the lots that are about to lapse, with the sweep's own cap.
  it('lists the lots expiring inside the window, capped at the balance, only when the sweep is on', async () => {
    const lot = (id: string, customerId: string, points: number, days: number) =>
      repo.txns.push({
        id, customerId, type: PointsTxnType.EARN, points, orderId: null, reason: null,
        expiresAt: new Date(Date.parse('2026-12-01T00:00:00Z') + days * 86_400_000), expired: false,
        createdAt: new Date('2026-06-01T00:00:00Z'),
      } as never);
    await service.getAccount('cust-1');
    await service.adjust('cust-1', 40, 'seed', { id: 'admin', capped: false });
    await sweeperFor(repo).getAccount('cust-2'); // balance 0: nothing to lose
    lot('in', 'cust-1', 100, 3);
    lot('later', 'cust-1', 10, 9);
    lot('past', 'cust-1', 10, -1);
    lot('empty', 'cust-2', 10, 2);
    const now = new Date('2026-12-01T00:00:00Z');
    const out = await sweeperFor(repo).expiringLots(now, 7);
    expect(out.lots).toEqual([{ lotId: 'in', customerId: 'cust-1', points: 40, expiresAt: new Date('2026-12-04T00:00:00Z') }]);
    expect(out.truncated).toBe(false);
    expect(await service.expiringLots(now, 7)).toEqual({ lots: [], truncated: false }); // sweep switched off: nothing will lapse
  });

  it('reads each customer balance once and says when the answer was cut at the batch size', async () => {
    const find = jest.spyOn(repo, 'findAccount');
    for (let i = 0; i < 502; i += 1) {
      repo.txns.push({
        id: `l${i}`, customerId: 'cust-1', type: PointsTxnType.EARN, points: 1, orderId: null, reason: null,
        expiresAt: new Date('2026-12-02T00:00:00Z'), expired: false, createdAt: new Date('2026-06-01T00:00:00Z'),
      } as never);
    }
    await service.getAccount('cust-1');
    await service.adjust('cust-1', 1000, 'seed', { id: 'admin', capped: false });
    find.mockClear();
    const out = await sweeperFor(repo).expiringLots(new Date('2026-12-01T00:00:00Z'), 7);
    expect(out.lots).toHaveLength(500);
    expect(out.truncated).toBe(true);
    expect(find).toHaveBeenCalledTimes(1);
  });

  it('does not re-expire an already swept lot', async () => {
    const expired = new LoyaltyService(
      repo,
      buildTestConfig({ LOYALTY_POINT_EXPIRY_MONTHS: '-1' }),
      new InMemoryCustomerDirectory(),
    );
    await expired.earnForOrder('cust-1', randomUUID(), 60000);
    await sweeperFor(repo).runExpiry(new Date());
    const second = await sweeperFor(repo).runExpiry(new Date());
    expect(second.lotsExpired).toBe(0);
  });

  /*
   * PAR-01. BR-014 was built, tested and wired to nothing: no scheduler ever called it, so
   * no point has ever expired in production and the liability has accrued since launch.
   * Connecting it is this release. Connecting it LIVE would, on the first tick, expire
   * every lot that has been quietly sitting past its window — a decision about customers'
   * balances, not a deployment detail.
   *
   * So the sweep ships inert, and says so. `disabled: true` rather than `lotsExpired: 0`,
   * because "switched off" and "nothing was due" reading the same in the log is the exact
   * silence that let BR-014 sit unreachable for as long as it did.
   */
  it('expires nothing, and says it is off, while the switch is off (PAR-01)', async () => {
    const expired = new LoyaltyService(
      repo,
      buildTestConfig({ LOYALTY_POINT_EXPIRY_MONTHS: '-1' }),
      new InMemoryCustomerDirectory(),
    );
    await expired.earnForOrder('cust-1', randomUUID(), 60000);

    // `service` is built from the default config — which is the production default.
    const result = await service.runExpiry(new Date());
    expect(result).toEqual({ lotsExpired: 0, pointsExpired: 0, disabled: true });

    const account = await service.getAccount('cust-1');
    expect(account.pointsBalance).toBe(60);
    expect(repo.txns.some((t) => t.type === PointsTxnType.EXPIRE)).toBe(false);
  });

  it('expires the same lot once the switch is on (PAR-01)', async () => {
    const expired = new LoyaltyService(
      repo,
      buildTestConfig({ LOYALTY_POINT_EXPIRY_MONTHS: '-1' }),
      new InMemoryCustomerDirectory(),
    );
    await expired.earnForOrder('cust-1', randomUUID(), 60000);

    const result = await sweeperFor(repo).runExpiry(new Date());
    expect(result).toEqual({ lotsExpired: 1, pointsExpired: 60, disabled: false });
  });

  // A GLOBAL setting override must reach the switch too — the env var is only the boot
  // default, and an operator turning this on will do it from the settings screen.
  it('honours a GLOBAL setting override of the switch (PAR-01)', async () => {
    const config = await buildTestConfigWithSettings([
      { scope: 'GLOBAL', depotId: null, key: 'pointExpirySweepEnabled', value: '1' },
    ]);
    const expired = new LoyaltyService(
      repo,
      buildTestConfig({ LOYALTY_POINT_EXPIRY_MONTHS: '-1' }),
      new InMemoryCustomerDirectory(),
    );
    await expired.earnForOrder('cust-1', randomUUID(), 60000);

    const result = await new LoyaltyService(
      repo,
      config,
      new InMemoryCustomerDirectory(),
    ).runExpiry(new Date());
    expect(result.disabled).toBe(false);
    expect(result.lotsExpired).toBe(1);
  });
});

describe('LoyaltyService standing under a per-depot ladder', () => {
  // depot-1 makes GOLD harder to reach (9000) and cheaper to honour (3%).
  const rows: SettingRow[] = [
    { scope: 'DEPOT', depotId: 'depot-1', key: 'goldThreshold', value: '9000' },
    { scope: 'DEPOT', depotId: 'depot-1', key: 'goldDiscountPct', value: '3' },
  ];
  let repo: InMemoryLoyaltyRepository;
  let service: LoyaltyService;

  beforeEach(async () => {
    repo = new InMemoryLoyaltyRepository();
    service = new LoyaltyService(
      repo,
      await buildTestConfigWithSettings(rows),
      new InMemoryCustomerDirectory(),
    );
    // 6.000.000 rupiah at the default 1 pt / Rp 1.000 = 6000 lifetime points.
    await service.earnForOrder('cust-1', randomUUID(), 6_000_000);
  });

  it('answers the global ladder when no depot is named', async () => {
    const standing = await service.getStanding('cust-1');
    expect(standing.tier).toBe(MembershipTier.GOLD);
    expect(standing.discountRate).toBe(0.05);
  });

  it('re-derives tier and rate against the named depot ladder', async () => {
    const standing = await service.getStanding('cust-1', 'depot-1');
    expect(standing.tier).toBe(MembershipTier.SILVER);
    expect(standing.discountRate).toBe(0.02);
  });

  it("leaves the stored tier on the customer's global standing", async () => {
    // Earning happened with depot-1 supplied; the card must still read GOLD, because a
    // stricter depot's opinion is not the customer's network-wide tier.
    await service.earnForOrder('cust-1', randomUUID(), 1000, 'depot-1');
    const { account } = await service.getStanding('cust-1', 'depot-1');
    expect(account.tier).toBe(MembershipTier.GOLD);
  });

  it('scopes the published ladder to the depot', async () => {
    const gold = (depotId: string | null) =>
      service.getTiers(depotId).find((b) => b.tier === MembershipTier.GOLD);
    expect(gold('depot-1')).toMatchObject({ threshold: 9000, discountRate: 0.03 });
    expect(gold(null)).toMatchObject({ threshold: 5000, discountRate: 0.05 });
  });
});
