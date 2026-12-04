import { randomUUID } from 'node:crypto';

import { ShiftService } from '../../src/application/services/shift.service';
import { DeliveryPrismaRepository } from '../../src/infrastructure/prisma/delivery.prisma.repository';
import { ShiftPrismaRepository } from '../../src/infrastructure/prisma/shift.prisma.repository';
import { ShiftStatus } from '../../src/domain/shift';
import { FakeDepotLocation, buildTestConfig } from '../support/fakes';
import { describeRace, freshPrisma, race } from './db';

/*
 * The nightly shift closer on a real Postgres: the compare-and-set that the courier's own
 * check-out races against, and the deposit window the close instant decides.
 */
const DEPOT = '11111111-1111-4111-8111-111111111111';
const at = (iso: string) => new Date(iso);
const T = at('2026-11-10T01:00:00.000Z'); // check-in
const EXPECTED_END = at('2026-11-10T09:00:00.000Z'); // T + 8 h
const DELIVERED = at('2026-11-10T10:00:00.000Z'); // T + 9 h, after the scheduled end
const SWEEP = at('2026-11-10T16:00:00.000Z'); // T + 15 h

describeRace('shift auto-close on real Postgres', () => {
  let drop: () => Promise<void>;
  let prisma: Awaited<ReturnType<typeof freshPrisma>>['prisma'];
  let shifts: ShiftPrismaRepository;
  let deliveries: DeliveryPrismaRepository;

  beforeAll(async () => {
    const db = await freshPrisma();
    drop = db.drop;
    prisma = db.prisma;
    shifts = new ShiftPrismaRepository(prisma as never);
    deliveries = new DeliveryPrismaRepository(prisma as never);
  });
  afterAll(async () => drop?.());

  const shift = (driverId: string, o: Record<string, unknown> = {}) =>
    prisma.shift.create({
      data: {
        driverId,
        depotId: DEPOT,
        status: 'ONLINE',
        checkInAt: T,
        checkInLat: 0,
        checkInLng: 0,
        expectedEndAt: EXPECTED_END,
        ...o,
      } as never,
    });

  it('two concurrent closers: exactly one wins, the row ends once', async () => {
    const s = await shift(randomUUID());
    const patch = { status: ShiftStatus.ENDED, checkOutAt: SWEEP };
    const results = await race([
      () => shifts.closeIfOpen(s.id, patch),
      () => shifts.closeIfOpen(s.id, patch),
    ]);
    const won = results.filter((r) => r.status === 'fulfilled' && r.value === true);
    expect(won).toHaveLength(1);
    const row = await prisma.shift.findUniqueOrThrow({ where: { id: s.id } });
    expect(row.status).toBe('ENDED');
  });

  it("does not overwrite a courier's own check-out", async () => {
    const own = at('2026-11-10T08:00:00.000Z');
    const s = await shift(randomUUID(), {
      status: 'ENDED',
      checkOutAt: own,
      checkOutLat: -6.2,
      checkOutLng: 106.8,
    });
    expect(await shifts.closeIfOpen(s.id, { status: ShiftStatus.ENDED, checkOutAt: SWEEP })).toBe(
      false,
    );
    const row = await prisma.shift.findUniqueOrThrow({ where: { id: s.id } });
    expect(row.checkOutAt).toEqual(own);
    expect(row.checkOutLat).toBe(-6.2);
  });

  it('money window: COD delivered after the scheduled end stays inside the closed shift', async () => {
    const driverId = randomUUID();
    await shift(driverId);
    const d = await prisma.delivery.create({
      data: {
        orderId: randomUUID(),
        orderNumber: `HM-${randomUUID().slice(0, 6)}`,
        driverId,
        depotId: DEPOT,
        status: 'DELIVERED',
        destinationAddress: 'x',
        codAmount: 30_000,
        deliveredAt: DELIVERED,
      } as never,
    });
    const service = new ShiftService(
      shifts,
      deliveries,
      new FakeDepotLocation(),
      buildTestConfig(),
    );
    const res = await service.closeForgotten(SWEEP);
    expect(res.closed).toBeGreaterThanOrEqual(1);
    const row = await prisma.shift.findFirstOrThrow({ where: { driverId } });
    expect(row.checkOutAt).toEqual(SWEEP);
    await expect(deliveries.courierDepositStatus(d.orderId)).resolves.toBe('AWAITING_DEPOSIT');
  });

  it('money window, OLD rule (checkOutAt = expectedEndAt): the same COD falls outside every shift', async () => {
    const driverId = randomUUID();
    await shift(driverId, { status: 'ENDED', checkOutAt: EXPECTED_END });
    const d = await prisma.delivery.create({
      data: {
        orderId: randomUUID(),
        orderNumber: `HM-${randomUUID().slice(0, 6)}`,
        driverId,
        depotId: DEPOT,
        status: 'DELIVERED',
        destinationAddress: 'x',
        codAmount: 30_000,
        deliveredAt: DELIVERED,
      } as never,
    });
    // This is why the rule changed: the money was owed but no deposit window listed it.
    await expect(deliveries.courierDepositStatus(d.orderId)).resolves.toBe('NONE');
  });
});
