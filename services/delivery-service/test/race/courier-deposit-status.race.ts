import { randomUUID } from 'node:crypto';

import { DeliveryPrismaRepository } from '../../src/infrastructure/prisma/delivery.prisma.repository';
import { describeRace, freshPrisma } from './db';

/*
 * D1 follow-up, on a real Postgres: where an order's courier-held cash stands in the deposit.
 * The SQL (`orderIds @> ARRAY[...]`, the shift window with a null checkOutAt) is what the unit fakes cannot run.
 */
const DEPOT = '11111111-1111-4111-8111-111111111111';
const at = (iso: string) => new Date(iso);
const CLOSED = at('2026-11-10T03:00:00.000Z');

describeRace('courierDepositStatus on real Postgres', () => {
  let drop: () => Promise<void>;
  let prisma: Awaited<ReturnType<typeof freshPrisma>>['prisma'];
  let deliveries: DeliveryPrismaRepository;

  beforeAll(async () => {
    const db = await freshPrisma();
    drop = db.drop;
    prisma = db.prisma;
    deliveries = new DeliveryPrismaRepository(prisma as never);
  });
  afterAll(async () => drop?.());

  const delivery = (o: Record<string, unknown>) =>
    prisma.delivery.create({
      data: {
        orderId: randomUUID(),
        orderNumber: `HM-${randomUUID().slice(0, 6)}`,
        driverId: randomUUID(),
        depotId: DEPOT,
        status: 'DELIVERED',
        destinationAddress: 'x',
        codAmount: 30_000,
        deliveredAt: CLOSED,
        ...o,
      } as never,
    });

  const shift = (driverId: string, o: Record<string, unknown>) =>
    prisma.shift.create({
      data: {
        driverId,
        depotId: DEPOT,
        status: 'ONLINE',
        checkInAt: at('2026-11-10T01:00:00.000Z'),
        checkInLat: 0,
        checkInLng: 0,
        expectedEndAt: at('2026-11-10T09:00:00.000Z'),
        ...o,
      } as never,
    });

  it('is DEPOSITED when a settlement lists the order', async () => {
    const d = await delivery({});
    await prisma.cashSettlement.create({
      data: {
        shiftId: randomUUID(),
        driverId: d.driverId,
        depotId: DEPOT,
        orderIds: [d.orderId],
        expectedAmount: 30_000,
        depositedAmount: 30_000,
        variance: 0,
        status: 'VERIFIED',
      } as never,
    });
    await expect(deliveries.courierDepositStatus(d.orderId)).resolves.toBe('DEPOSITED');
  });

  it('is AWAITING_DEPOSIT for a FAILED order inside a shift that is still ONLINE', async () => {
    const d = await delivery({ status: 'FAILED', deliveredAt: null, failedAt: CLOSED });
    await shift(d.driverId, { checkOutAt: null });
    await expect(deliveries.courierDepositStatus(d.orderId)).resolves.toBe('AWAITING_DEPOSIT');
  });

  it('is AWAITING_DEPOSIT for a FAILED order inside an ENDED shift with no settlement', async () => {
    const d = await delivery({ status: 'FAILED', deliveredAt: null, failedAt: CLOSED });
    await shift(d.driverId, { status: 'ENDED', checkOutAt: at('2026-11-10T09:00:00.000Z') });
    await expect(deliveries.courierDepositStatus(d.orderId)).resolves.toBe('AWAITING_DEPOSIT');
  });

  it('is AWAITING_DEPOSIT for a RESCHEDULED order, closed by its history row', async () => {
    const d = await delivery({ status: 'RESCHEDULED', deliveredAt: null });
    await prisma.deliveryStatusHistory.create({
      data: { deliveryId: d.id, status: 'RESCHEDULED', createdAt: CLOSED } as never,
    });
    await shift(d.driverId, { checkOutAt: null });
    await expect(deliveries.courierDepositStatus(d.orderId)).resolves.toBe('AWAITING_DEPOSIT');
  });

  it('is NONE for a DELIVERED order outside every shift', async () => {
    const d = await delivery({});
    await shift(d.driverId, { status: 'ENDED', checkOutAt: at('2026-11-10T02:00:00.000Z') });
    await expect(deliveries.courierDepositStatus(d.orderId)).resolves.toBe('NONE');
  });

  it('is NONE for an order with no delivery', async () => {
    await expect(deliveries.courierDepositStatus(randomUUID())).resolves.toBe('NONE');
  });
});
