import { randomUUID } from 'node:crypto';

import type { AccountNameResolver } from '@hydromart/platform';

import { ReferralService } from '../../src/application/services/referral.service';
import {
  FakeCustomerDirectory,
  FakeOrderHistory,
  FakeLoyaltyReward,
  InMemoryReferralRepository,
  buildTestConfig,
} from '../support/fakes';

/**
 * depotSummary aggregates referrals over the depot's customers (as referrers). These specs
 * drive the fake customer directory + in-memory aggregate: conversion math, top-referrer
 * ordering, and the empty-ids (no customers / directory fail-open) short-circuit to zeros.
 */
describe('ReferralService.depotSummary', () => {
  let repo: InMemoryReferralRepository;
  let service: ReferralService;
  const depotId = randomUUID();

  // Seed: 3 referrers under one depot. A: 2 qualified, B: 1 qualified, C: 1 pending (not qualified).
  const referrerA = randomUUID();
  const referrerB = randomUUID();
  const referrerC = randomUUID();

  async function seed(): Promise<void> {
    const codeA = (await service.getOrCreateMyCode(referrerA)).code;
    const codeB = (await service.getOrCreateMyCode(referrerB)).code;
    const codeC = (await service.getOrCreateMyCode(referrerC)).code;

    // A: two qualified referrals -> 2 * 500 = 1000 pts
    for (let i = 0; i < 2; i += 1) {
      const referee = randomUUID();
      await service.redeem(referee, codeA);
      await service.qualify(referee, randomUUID(), '');
    }
    // B: one qualified referral -> 500 pts
    const refB = randomUUID();
    await service.redeem(refB, codeB);
    await service.qualify(refB, randomUUID(), '');
    // C: one PENDING referral (invited but not qualified)
    await service.redeem(randomUUID(), codeC);
  }

  function build(idsByDepot: Record<string, string[]>, names?: AccountNameResolver): void {
    repo = new InMemoryReferralRepository();
    service = new ReferralService(
      repo,
      new FakeLoyaltyReward(),
      new FakeCustomerDirectory(idsByDepot),
      buildTestConfig(),
      new FakeOrderHistory(),
      names,
    );
  }

  it('aggregates invited/qualified/points, computes rounded conversion, orders top referrers desc', async () => {
    build({ [depotId]: [referrerA, referrerB, referrerC] });
    await seed();

    const summary = await service.depotSummary(depotId);

    // invited = all referrals (2 A qualified + 1 B qualified + 1 C pending) = 4; qualified = 3.
    expect(summary).toMatchObject({
      depotId,
      invited: 4,
      qualified: 3,
      pointsAwarded: 1500, // 3 qualified * 500
      conversionPct: 75, // round(3/4*100)
    });
    // Ordered by qualified-referral count desc: A(2) before B(1); C has none -> absent.
    // No name resolver wired here, so no names: the field is there and null.
    expect(summary.topReferrers).toEqual([
      { customerId: referrerA, customerName: null, referralCount: 2, pointsEarned: 1000 },
      { customerId: referrerB, customerName: null, referralCount: 1, pointsEarned: 500 },
    ]);
  });

  describe('names of the top referrers', () => {
    const named = (map: [string, string][]) => jest.fn().mockResolvedValue(new Map(map));

    async function seeded(resolver: jest.Mock): Promise<void> {
      build({ [depotId]: [referrerA, referrerB, referrerC] }, resolver);
      await seed();
    }

    it('names each referrer for a role that may see customer names, with one lookup', async () => {
      const resolver = named([
        [referrerA, 'Budi Fiktif'],
        [referrerB, '0812****0000'],
      ]);
      await seeded(resolver);

      const summary = await service.depotSummary(depotId, 'MANAGER');

      expect(summary.topReferrers.map((r) => r.customerName)).toEqual([
        'Budi Fiktif',
        '0812****0000',
      ]);
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(resolver.mock.calls[0][0]).toEqual([referrerA, referrerB]);
    });

    it('leaves the name null for a referrer auth-service does not know', async () => {
      await seeded(named([[referrerA, 'Budi Fiktif']]));

      const summary = await service.depotSummary(depotId, 'HEAD_OFFICE');

      expect(summary.topReferrers.map((r) => r.customerName)).toEqual(['Budi Fiktif', null]);
    });

    it.each(['FINANCE', 'KEPALA_DEPOT', undefined, null])(
      'gives a role barred from customer identity (%s) no names and asks nobody',
      async (role) => {
        const resolver = named([[referrerA, 'Budi Fiktif']]);
        await seeded(resolver);

        const summary = await service.depotSummary(depotId, role);

        expect(summary.topReferrers.map((r) => r.customerName)).toEqual([null, null]);
        expect(resolver).not.toHaveBeenCalled();
        // Everything else on the summary is unchanged.
        expect(summary).toMatchObject({ invited: 4, qualified: 3, pointsAwarded: 1500 });
      },
    );

    it('still answers, with null names, when auth-service fails', async () => {
      await seeded(jest.fn().mockRejectedValue(new Error('auth-service is down')));

      const summary = await service.depotSummary(depotId, 'MARKETING');

      expect(summary.topReferrers.map((r) => r.customerName)).toEqual([null, null]);
      expect(summary.qualified).toBe(3);
    });

    it('never sends a value that is not an account id to auth-service', async () => {
      const resolver = named([]);
      build({ [depotId]: ['not-a-uuid'] }, resolver);
      jest
        .spyOn(repo, 'topReferrers')
        .mockResolvedValue([{ customerId: 'not-a-uuid', referralCount: 1, pointsEarned: 500 }]);

      const summary = await service.depotSummary(depotId, 'MANAGER');

      expect(resolver).not.toHaveBeenCalled();
      expect(summary.topReferrers).toEqual([
        { customerId: 'not-a-uuid', customerName: null, referralCount: 1, pointsEarned: 500 },
      ]);
    });
  });

  it('rounds conversion (2/3 -> 67) and excludes referrers outside the depot', async () => {
    build({ [depotId]: [referrerA, referrerB] }); // C not in this depot
    // A: 1 qualified + 1 pending ; B: 1 qualified  => invited 3, qualified 2
    const codeA = (await service.getOrCreateMyCode(referrerA)).code;
    const codeB = (await service.getOrCreateMyCode(referrerB)).code;
    const q = randomUUID();
    await service.redeem(q, codeA);
    await service.qualify(q, randomUUID(), '');
    await service.redeem(randomUUID(), codeA); // pending
    const qb = randomUUID();
    await service.redeem(qb, codeB);
    await service.qualify(qb, randomUUID(), '');

    const summary = await service.depotSummary(depotId);
    expect(summary.invited).toBe(3);
    expect(summary.qualified).toBe(2);
    expect(summary.conversionPct).toBe(67); // round(2/3*100 = 66.67)
  });

  it('returns zeros (no query) when the depot has no customers / directory fails open', async () => {
    build({}); // directory yields [] for this depot
    await service.getOrCreateMyCode(referrerA); // data exists but not scoped to depot

    const summary = await service.depotSummary(depotId);
    expect(summary).toEqual({
      depotId,
      invited: 0,
      qualified: 0,
      conversionPct: 0,
      pointsAwarded: 0,
      topReferrers: [],
    });
  });
});
