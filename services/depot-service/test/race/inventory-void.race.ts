import { randomUUID } from 'node:crypto';

import { StockMovementType } from '../../src/domain/inventory';
import { InventoryPrismaRepository } from '../../src/infrastructure/prisma/inventory.prisma.repository';
import { describeRace, freshPrisma, race } from './db';

const QTY = 4;
const START = 20;

/*
 * INV-1 against a real Postgres. One line of a voided counter sale is decided and written under the
 * line's row lock, which a SALE write needs too, so voids and a consume landing at the same moment
 * can never restock a sale that was not booked, restock one twice, or give a hold back twice.
 * A void that finds no SALE leaves a zero-delta movement in the line's (item, order) slot, so a
 * consume reaching depot-service after it cannot book the SALE any more: the unique index refuses
 * the insert (and `consumeForOrder` already skips the line at its read).
 */
describeRace('voiding a counter sale on real Postgres (INV-1)', () => {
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

  /** A PRODUK line holding START units, and a checkout hold of QTY of them for a fresh order. */
  const heldLine = async () => {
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
    return { itemId, orderId };
  };
  const sale = (itemId: string, orderId: string) => ({
    itemId,
    type: StockMovementType.SALE,
    delta: -QTY,
    quantityBefore: 0,
    quantityAfter: 0,
    reason: `Order ${orderId}`,
    actorId: 'order-service',
    orderId,
  });
  const putBack = (itemId: string, orderId: string) => ({
    itemId,
    type: StockMovementType.ADJUSTMENT,
    delta: QTY,
    quantityBefore: 0,
    quantityAfter: 0,
    reason: `Void order ${orderId}`,
    actorId: 'order-service',
    orderId: null,
  });
  const voidLine = (itemId: string, orderId: string) => () =>
    repo.compensateVoidedLine(itemId, orderId, putBack(itemId, orderId));

  const stateOf = async (itemId: string, orderId: string) => {
    const [item, sales, putBacks, markers, hold] = await Promise.all([
      prisma.inventoryItem.findUniqueOrThrow({ where: { id: itemId } }),
      prisma.stockMovement.count({ where: { itemId, orderId, type: 'SALE' as never } }),
      prisma.stockMovement.count({
        where: { itemId, orderId: null, reason: `Void order ${orderId}` },
      }),
      prisma.stockMovement.count({
        where: { itemId, orderId, type: 'ADJUSTMENT' as never, delta: 0 },
      }),
      prisma.stockReservation.findUnique({ where: { itemId_orderId: { itemId, orderId } } }),
    ]);
    return {
      quantity: item.quantity,
      reserved: item.reserved,
      sales,
      putBacks,
      markers,
      hold: hold?.status ?? null,
    };
  };
  /** Why a call failed, so a CI failure names the error instead of just "false". */
  const failures = (results: PromiseSettledResult<unknown>[]) =>
    results
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map((r) => `${(r.reason as { code?: string })?.code ?? ''} ${(r.reason as Error)?.message}`);

  it('six voids of a booked sale at once put the stock back exactly once', async () => {
    for (let i = 0; i < rounds; i++) {
      const { itemId, orderId } = await heldLine();
      await repo.applyMovement(itemId, sale(itemId, orderId));
      await repo.consumeReservation(itemId, orderId);

      const res = await race(Array.from({ length: 6 }, () => voidLine(itemId, orderId)));

      expect(failures(res)).toEqual([]);
      expect(res.map((r) => (r as PromiseFulfilledResult<string>).value)).toEqual(
        Array(6).fill('RESTOCKED'),
      );
      expect(await stateOf(itemId, orderId)).toEqual({
        quantity: START,
        reserved: 0,
        sales: 1,
        putBacks: 1,
        markers: 0,
        hold: 'CONSUMED',
      });
    }
  });

  it('six voids of a sale that never landed give the hold back exactly once and leave one marker', async () => {
    for (let i = 0; i < rounds; i++) {
      const { itemId, orderId } = await heldLine();

      const res = await race(Array.from({ length: 6 }, () => voidLine(itemId, orderId)));

      expect(failures(res)).toEqual([]);
      const outcomes = res.map((r) => (r as PromiseFulfilledResult<string>).value);
      expect(outcomes.filter((o) => o === 'RELEASED')).toHaveLength(1);
      expect(outcomes.filter((o) => o === 'NOTHING')).toHaveLength(5);
      expect(await stateOf(itemId, orderId)).toEqual({
        quantity: START,
        reserved: 0, // given back once, not six times
        sales: 0,
        putBacks: 0,
        markers: 1,
        hold: 'RELEASED',
      });
    }
  });

  it('a consume reaching depot-service after the void cannot book the sale', async () => {
    const { itemId, orderId } = await heldLine();
    expect(await voidLine(itemId, orderId)()).toBe('RELEASED');

    // consumeForOrder skips a line that already carries a movement for the order...
    expect(await repo.itemsWithMovementForOrder(orderId, [itemId])).toEqual(new Set([itemId]));
    // ...and one that read before the marker landed is refused at the insert.
    await expect(repo.applyMovement(itemId, sale(itemId, orderId))).rejects.toMatchObject({
      code: 'P2002',
    });
    expect(await stateOf(itemId, orderId)).toMatchObject({ quantity: START, sales: 0 });
  });

  it('a consume landing together with the voids leaves the shelf as it was, whichever wins', async () => {
    for (let i = 0; i < rounds; i++) {
      const { itemId, orderId } = await heldLine();

      const res = await race([
        () => repo.applyMovement(itemId, sale(itemId, orderId)),
        voidLine(itemId, orderId),
        voidLine(itemId, orderId),
        voidLine(itemId, orderId),
      ]);
      const consume = res[0];
      // The consume's second half, as consumeForOrder does it after a SALE that landed.
      if (consume.status === 'fulfilled') await repo.consumeReservation(itemId, orderId);

      expect(failures(res.slice(1))).toEqual([]); // a void never fails
      const s = await stateOf(itemId, orderId);
      if (consume.status === 'fulfilled') {
        // The SALE came first: every void saw it and put the stock back once.
        expect(s).toMatchObject({ sales: 1, putBacks: 1, markers: 0, hold: 'CONSUMED' });
      } else {
        // A void came first: its marker took the slot and the SALE insert was refused.
        expect((consume.reason as { code?: string }).code).toBe('P2002');
        expect(s).toMatchObject({ sales: 0, putBacks: 0, markers: 1, hold: 'RELEASED' });
      }
      expect(s.reserved).toBe(0);
      expect(s.quantity).toBe(START);
    }
  });
});
