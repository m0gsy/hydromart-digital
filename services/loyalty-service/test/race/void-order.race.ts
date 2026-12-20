import { randomUUID } from 'node:crypto';

import { LoyaltyService } from '../../src/application/services/loyalty.service';
import { LoyaltyPrismaRepository } from '../../src/infrastructure/prisma/loyalty.prisma.repository';
import { InMemoryCustomerDirectory, buildTestConfig } from '../support/fakes';
import { describeRace, freshPrisma, race } from './db';

/*
 * VOID-1 on a real Postgres. The unit specs prove what each path does once it holds the order
 * lock; only a real database proves that two transactions actually queue on it.
 *
 * Without the lock an EARN and the ADJUST that undoes it are different `(orderId, type)` rows,
 * so a void and an award that overlap can each look, find the other's row missing, and both
 * insert — and the award's points stay for a sale that was undone.
 */
describeRace('a void and its award landing together, on real Postgres (VOID-1)', () => {
  let drop: () => Promise<void>;
  let prisma: Awaited<ReturnType<typeof freshPrisma>>['prisma'];
  let service: LoyaltyService;

  beforeAll(async () => {
    const db = await freshPrisma();
    drop = db.drop;
    prisma = db.prisma;
    service = new LoyaltyService(
      new LoyaltyPrismaRepository(prisma as never),
      buildTestConfig(),
      new InMemoryCustomerDirectory(),
    );
  });
  afterAll(async () => drop?.());

  // Whichever of the two reaches the database first, each order ends one of two ways — the award
  // landed and the void took it back, or the void got there first and the award was refused —
  // and in both the order nets to nothing: no points for a sale that was undone.
  it.each([
    ['award starts first', true],
    ['void starts first', false],
  ])('leaves no points behind for any order (%s)', async (_label, awardStartsFirst) => {
    const customerId = randomUUID();
    await service.getAccount(customerId);
    const orders = Array.from({ length: 25 }, () => randomUUID());

    for (const orderId of orders) {
      const award = () => service.earnForOrder(customerId, orderId, 60000);
      const reverse = () => service.reverseEarnForOrder(customerId, orderId, 'sale voided');
      const res = await race(awardStartsFirst ? [award, reverse] : [reverse, award]);
      expect(res.every((r) => r.status === 'fulfilled')).toBe(true);
    }

    for (const orderId of orders) {
      const net = await prisma.pointsTransaction.aggregate({
        where: { orderId },
        _sum: { points: true },
      });
      expect(net._sum.points).toBe(0);
      expect(await prisma.pointsTransaction.count({ where: { orderId, type: 'ADJUST' } })).toBe(1);
    }
    expect(await service.getAccount(customerId)).toMatchObject({
      pointsBalance: 0,
      lifetimePoints: 0,
    });
  });

  it('six simultaneous voids of an order that has not earned leave one tombstone, and the award after it is refused', async () => {
    const customerId = randomUUID();
    const orderId = randomUUID();
    await service.getAccount(customerId);

    const res = await race(
      Array.from({ length: 6 }, () => () =>
        service.reverseEarnForOrder(customerId, orderId, 'sale voided'),
      ),
    );
    expect(res.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(await prisma.pointsTransaction.count({ where: { orderId } })).toBe(1);

    const award = await service.earnForOrder(customerId, orderId, 60000);
    expect(award.pointsEarned).toBe(0);
    expect(await prisma.pointsTransaction.count({ where: { orderId, type: 'EARN' } })).toBe(0);
    expect(await service.getAccount(customerId)).toMatchObject({
      pointsBalance: 0,
      lifetimePoints: 0,
    });
  });
});
