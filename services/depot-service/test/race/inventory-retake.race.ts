import { randomUUID } from 'node:crypto';

import { ReservationChangedError } from '../../src/domain/errors';
import { InventoryPrismaRepository } from '../../src/infrastructure/prisma/inventory.prisma.repository';
import { describeRace, freshPrisma, race } from './db';

const QTY = 3;
const START = 10;

/*
 * An order rerouted A -> B -> A comes back to the row it left at A, which says RELEASED (a
 * checkout attempt that gave its hold up leaves the same row for its retry). Taking that row back
 * is a compare-and-set on RELEASED inside the line's row lock, so two reserves of the order landing
 * together hold once, and `reserved` counts the order's units once.
 */
describeRace('taking back a released hold on real Postgres', () => {
  let drop: () => Promise<void>;
  let prisma: Awaited<ReturnType<typeof freshPrisma>>['prisma'];
  let repo: InventoryPrismaRepository;
  let depotId: string;

  beforeAll(async () => {
    const db = await freshPrisma();
    drop = db.drop;
    prisma = db.prisma;
    repo = new InventoryPrismaRepository(prisma as never);
    depotId = (
      await prisma.depot.create({
        data: {
          code: `D-${randomUUID().slice(0, 8)}`,
          name: 'Depot',
          ownershipType: 'HKP' as never,
          address: 'Jl. 1',
          city: 'Bandung',
          province: 'Jabar',
          lat: -6.9,
          lng: 107.6,
          deliveryFee: 5000,
        },
      })
    ).id;
  });
  afterAll(async () => drop?.());

  const rounds = Number(process.env.RACE_ROUNDS ?? 5);

  /** A PRODUK line of START units whose hold of QTY for a fresh order was given back. */
  const releasedHold = async () => {
    const itemId = (
      await prisma.inventoryItem.create({
        data: {
          depotId,
          itemType: 'PRODUK' as never,
          productId: randomUUID(),
          label: 'Air',
          unit: 'unit',
          quantity: START,
        },
      })
    ).id;
    const orderId = randomUUID();
    await repo.reserveAtomic([{ itemId, quantity: QTY }], orderId);
    await repo.releaseReservation(itemId, orderId);
    return { itemId, orderId };
  };

  it('two reserves taking the same released hold back hold it once', async () => {
    for (let i = 0; i < rounds; i++) {
      const { itemId, orderId } = await releasedHold();

      const results = await race([
        () => repo.reserveAtomic([{ itemId, quantity: QTY, retake: true }], orderId),
        () => repo.reserveAtomic([{ itemId, quantity: QTY, retake: true }], orderId),
      ]);

      const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(lost).toHaveLength(1);
      expect(lost[0]?.reason).toBeInstanceOf(ReservationChangedError);
      const line = await prisma.inventoryItem.findUniqueOrThrow({ where: { id: itemId } });
      expect(line.reserved).toBe(QTY);
      const rows = await prisma.stockReservation.findMany({ where: { itemId, orderId } });
      expect(rows).toEqual([expect.objectContaining({ status: 'ACTIVE', quantity: QTY })]);
    }
  });

  it('a hold taken back is young again, so the hold sweep leaves it alone', async () => {
    const { itemId, orderId } = await releasedHold();
    // The order left this depot two hours ago.
    await prisma.stockReservation.updateMany({
      where: { itemId, orderId },
      data: { createdAt: new Date(Date.now() - 2 * 3_600_000) },
    });

    await repo.reserveAtomic([{ itemId, quantity: QTY, retake: true }], orderId);

    const stale = await repo.listStaleHolds(new Date(Date.now() - 3_600_000), 500);
    expect(stale.filter((h) => h.orderId === orderId)).toEqual([]);
    const line = await prisma.inventoryItem.findUniqueOrThrow({ where: { id: itemId } });
    expect(line.reserved).toBe(QTY);
  });
});
