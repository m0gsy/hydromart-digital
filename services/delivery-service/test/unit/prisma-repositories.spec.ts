import { Prisma } from '../../prisma/generated/client';
import { encodeCursor } from '@hydromart/platform';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { DeliveryPrismaRepository } from '../../src/infrastructure/prisma/delivery.prisma.repository';
import { IncidentPrismaRepository } from '../../src/infrastructure/prisma/incident.prisma.repository';
import { SettlementPrismaRepository } from '../../src/infrastructure/prisma/settlement.prisma.repository';
import { ShiftPrismaRepository } from '../../src/infrastructure/prisma/shift.prisma.repository';
import { DeliveryStatus } from '../../src/domain/delivery-status';
import {
  SettlementAlreadyExistsError,
  SettlementChargePendingError,
  SettlementNoChargePendingError,
  SettlementNotSubmittedError,
  StaleDeliveryStatusError,
} from '../../src/domain/errors';
import {
  DeliveryAlreadyExistsError,
  DriverBusyError,
  ShiftAlreadyOpenError,
} from '../../src/domain/errors';
import { ContactMethod } from '../../src/domain/no-show';
import { IncidentCategory, IncidentSeverity } from '../../src/domain/incident';
import { SettlementStatus } from '../../src/domain/settlement';
import { ShiftStatus } from '../../src/domain/shift';

describe('DeliveryPrismaRepository', () => {
  const delivery = {
    create: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    groupBy: jest.fn(),
    update: jest.fn(),
  };
  const contactAttempt = { create: jest.fn(), count: jest.fn(), findFirst: jest.fn() };
  const proofOfDelivery = { deleteMany: jest.fn(), findMany: jest.fn(), update: jest.fn() };
  const $queryRaw = jest.fn();
  const prisma = {
    delivery,
    contactAttempt,
    proofOfDelivery,
    $queryRaw,
  } as unknown as PrismaService;
  const repo = new DeliveryPrismaRepository(prisma);

  const proofRow = {
    photoUrl: 'p.jpg',
    signatureUrl: 's.png',
    // A proof from before the seal column: null, and it must stay null through the mapper.
    sealIntact: null,
    distanceMeters: 42,
    recipientName: 'Budi',
    latitude: -6.2,
    longitude: 106.8,
    note: 'left at gate',
    capturedAt: new Date('2026-02-01'),
  };
  const historyRow = {
    status: 'ASSIGNED',
    changedBy: 'disp-1',
    note: null,
    createdAt: new Date('2026-01-01'),
  };
  const deliveryRow = (over: Record<string, unknown> = {}) => ({
    id: 'del-1',
    orderId: 'ord-1',
    orderNumber: 'HM-0001',
    driverId: 'drv-1',
    depotId: 'dep-1',
    status: 'ASSIGNED',
    destinationAddress: 'Jl. Merdeka 1',
    destinationLat: -6.2,
    destinationLng: 106.8,
    lastLat: null,
    lastLng: null,
    lastLocationAt: null,
    estimatedArrivalAt: null,
    assignedAt: new Date('2026-01-01T08:00:00Z'),
    pickedUpAt: null,
    startedAt: null,
    deliveredAt: null,
    failedAt: null,
    failureReason: null,
    failureReasonCode: 'OTHER',
    rescheduledFor: null,
    rescheduleSlot: null,
    rescheduleNote: null,
    proof: null,
    history: [historyRow],
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...over,
  });

  beforeEach(() => jest.clearAllMocks());

  it('create maps a JS-null item list to Prisma.JsonNull, and keeps a real one', async () => {
    delivery.create.mockResolvedValue(deliveryRow());
    const base = {
      orderId: 'ord-9',
      orderNumber: 'HM-0009',
      driverId: 'drv-1',
      depotId: 'dep-1',
      customerName: 'Budi',
      customerPhone: '+628110000001',
      address: 'Jl. Mawar 1',
      assignedAt: new Date('2026-01-01'),
    } as never;

    await repo.create(base);
    expect(delivery.create.mock.calls[0][0].data.items).toBe(Prisma.JsonNull);

    await repo.create({ ...(base as object), items: [{ name: 'Galon', quantity: 2 }] } as never);
    expect(delivery.create.mock.calls[1][0].data.items).toEqual([{ name: 'Galon', quantity: 2 }]);
  });

  /*
   * `orderId` is unique and always has been, and nothing caught the violation — so two
   * dispatchers assigning the same order at the same moment produced a raw P2002 and a 500
   * for the loser. The service's own read-then-write check cannot close that window; the
   * index already does. This just names what the index said.
   */
  it('turns the one-delivery-per-order violation into DeliveryAlreadyExistsError', async () => {
    delivery.create.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
    await expect(repo.create({ orderId: 'ord-9' } as never)).rejects.toBeInstanceOf(
      DeliveryAlreadyExistsError,
    );
  });

  it('rethrows any other database failure from create', async () => {
    delivery.create.mockRejectedValueOnce(new Error('connection lost'));
    await expect(repo.create({ orderId: 'ord-9' } as never)).rejects.toThrow('connection lost');
  });

  it('updateLocation leaves the ETA alone when the courier app sends none', async () => {
    delivery.update.mockResolvedValue(deliveryRow({ lastLat: -6.3, lastLng: 106.9 }));
    await repo.updateLocation('del-1', -6.3, 106.9);
    expect(delivery.update.mock.calls[0][0].data).not.toHaveProperty('estimatedArrivalAt');
  });

  it('create passes ASSIGNED status + seed history and maps the row', async () => {
    delivery.create.mockResolvedValue(deliveryRow({ proof: proofRow }));
    const rec = await repo.create({
      orderId: 'ord-1',
      orderNumber: 'HM-0001',
      driverId: 'drv-1',
      depotId: 'dep-1',
      destinationAddress: 'Jl. Merdeka 1',
      destinationLat: -6.2,
      destinationLng: 106.8,
    } as never);
    expect(delivery.create).toHaveBeenCalledWith({
      data: {
        orderId: 'ord-1',
        orderNumber: 'HM-0001',
        driverId: 'drv-1',
        depotId: 'dep-1',
        destinationAddress: 'Jl. Merdeka 1',
        destinationLat: -6.2,
        destinationLng: 106.8,
        status: DeliveryStatus.ASSIGNED,
        items: expect.anything(),
        history: { create: { status: DeliveryStatus.ASSIGNED } },
      },
      include: { proof: true, history: { orderBy: { createdAt: 'asc' } } },
    });
    expect(rec.id).toBe('del-1');
    expect(rec.status).toBe(DeliveryStatus.ASSIGNED);
    expect(rec.proof?.recipientName).toBe('Budi');
    // DLV-14: written at hand-over, now read back.
    expect(rec.proof?.distanceMeters).toBe(42);
    expect(rec.history[0].status).toBe(DeliveryStatus.ASSIGNED);
  });

  it('findById maps a row and returns null when absent', async () => {
    delivery.findUnique.mockResolvedValueOnce(deliveryRow());
    const found = await repo.findById('del-1');
    expect(found?.proof).toBeNull();
    expect(found?.failureReasonCode).toBe('OTHER');
    expect(found?.proof).toBeNull();
    expect(delivery.findUnique).toHaveBeenCalledWith({
      where: { id: 'del-1' },
      include: { proof: true, history: { orderBy: { createdAt: 'asc' } } },
    });
    delivery.findUnique.mockResolvedValueOnce(null);
    expect(await repo.findById('nope')).toBeNull();
  });

  it('findByOrder queries by orderId and returns null when absent', async () => {
    delivery.findUnique.mockResolvedValueOnce(deliveryRow());
    expect((await repo.findByOrder('ord-1'))?.orderId).toBe('ord-1');
    expect(delivery.findUnique).toHaveBeenCalledWith({
      where: { orderId: 'ord-1' },
      include: { proof: true, history: { orderBy: { createdAt: 'asc' } } },
    });
    delivery.findUnique.mockResolvedValueOnce(null);
    expect(await repo.findByOrder('nope')).toBeNull();
  });

  it('countActiveByDrivers counts many couriers in one grouped read, and asks nothing for none', async () => {
    delivery.groupBy.mockResolvedValue([{ driverId: 'drv-1', _count: { _all: 2 } }]);
    const counts = await repo.countActiveByDrivers(['drv-1', 'drv-2']);
    expect(counts.get('drv-1')).toBe(2);
    expect(counts.has('drv-2')).toBe(false);
    expect(delivery.groupBy).toHaveBeenCalledWith({
      by: ['driverId'],
      where: {
        driverId: { in: ['drv-1', 'drv-2'] },
        status: {
          in: [DeliveryStatus.ASSIGNED, DeliveryStatus.PICKED_UP, DeliveryStatus.ON_DELIVERY],
        },
      },
      _count: { _all: true },
    });
    delivery.groupBy.mockClear();
    expect(await repo.countActiveByDrivers([])).toEqual(new Map());
    expect(delivery.groupBy).not.toHaveBeenCalled();
  });

  it('countActiveByDriver filters to active statuses', async () => {
    delivery.count.mockResolvedValue(3);
    expect(await repo.countActiveByDriver('drv-1')).toBe(3);
    expect(delivery.count).toHaveBeenCalledWith({
      where: {
        driverId: 'drv-1',
        status: {
          in: [DeliveryStatus.ASSIGNED, DeliveryStatus.PICKED_UP, DeliveryStatus.ON_DELIVERY],
        },
      },
    });
  });

  it('recordContactAttempt persists then returns contact state', async () => {
    contactAttempt.create.mockResolvedValue({});
    contactAttempt.count.mockResolvedValue(2);
    const at = new Date('2026-01-01T09:00:00Z');
    contactAttempt.findFirst.mockResolvedValue({ createdAt: at });
    const state = await repo.recordContactAttempt(
      'del-1',
      'drv-1',
      ContactMethod.CALL,
      'no answer',
    );
    expect(contactAttempt.create).toHaveBeenCalledWith({
      data: {
        deliveryId: 'del-1',
        driverId: 'drv-1',
        method: ContactMethod.CALL,
        note: 'no answer',
      },
    });
    expect(state).toEqual({ attempts: 2, firstAttemptAt: at });
  });

  it('contactState returns nulled firstAttemptAt when there are no attempts', async () => {
    contactAttempt.count.mockResolvedValue(0);
    contactAttempt.findFirst.mockResolvedValue(null);
    const state = await repo.contactState('del-1');
    expect(state).toEqual({ attempts: 0, firstAttemptAt: null });
    expect(contactAttempt.findFirst).toHaveBeenCalledWith({
      where: { deliveryId: 'del-1' },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });
  });

  it('search builds a full where clause with paging and returns items + total', async () => {
    delivery.findMany.mockResolvedValue([deliveryRow()]);
    delivery.count.mockResolvedValue(1);
    const res = await repo.search({
      driverId: 'drv-1',
      depotIds: ['dep-1'],
      status: DeliveryStatus.ASSIGNED,
      page: 2,
      limit: 10,
    } as never);
    expect(res).toEqual({
      items: [expect.objectContaining({ id: 'del-1' })],
      total: 1,
      nextCursor: null,
    });
    expect(delivery.findMany).toHaveBeenCalledWith({
      where: { driverId: 'drv-1', depotId: { in: ['dep-1'] }, status: DeliveryStatus.ASSIGNED },
      include: { proof: true, history: { orderBy: { createdAt: 'asc' } } },
      orderBy: [{ assignedAt: 'desc' }, { id: 'desc' }],
      skip: 10,
      take: 10,
    });
  });

  /*
   * CA-2-29. The tracking board loaded ON_DELIVERY only, so the pull-back button was
   * unreachable for exactly the deliveries most likely to need pulling back: the ones still
   * sitting at ASSIGNED or PICKED_UP, which have not left yet.
   *
   * `statuses` is the set form of `status`. It wins when both are sent, because a caller
   * that sends a set means the set — the single value is what it had to send before the set
   * existed.
   */
  it('search filters on a SET of statuses when one is given', async () => {
    delivery.findMany.mockResolvedValue([]);
    delivery.count.mockResolvedValue(0);

    await repo.search({
      statuses: [DeliveryStatus.ASSIGNED, DeliveryStatus.PICKED_UP, DeliveryStatus.ON_DELIVERY],
      page: 1,
      limit: 10,
    } as never);

    expect(delivery.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: {
            in: [DeliveryStatus.ASSIGNED, DeliveryStatus.PICKED_UP, DeliveryStatus.ON_DELIVERY],
          },
        },
      }),
    );
  });

  it('search narrows to one order when asked (flow PR-2a-ii)', async () => {
    delivery.findMany.mockResolvedValue([]);
    delivery.count.mockResolvedValue(0);
    await repo.search({ orderId: 'o-1', page: 1, limit: 1 } as never);
    expect(delivery.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orderId: 'o-1' } }),
    );
  });

  it("search narrows to one customer's deliveries when asked (P2-4)", async () => {
    delivery.findMany.mockResolvedValue([]);
    delivery.count.mockResolvedValue(0);
    await repo.search({ customerId: 'c-1', page: 1, limit: 20 } as never);
    expect(delivery.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { customerId: 'c-1' } }),
    );
  });

  it('lets the set win over a single status when both arrive', async () => {
    delivery.findMany.mockResolvedValue([]);
    delivery.count.mockResolvedValue(0);

    await repo.search({
      status: DeliveryStatus.DELIVERED,
      statuses: [DeliveryStatus.ASSIGNED],
      page: 1,
      limit: 10,
    } as never);

    expect(delivery.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { status: { in: [DeliveryStatus.ASSIGNED] } } }),
    );
  });

  it('ignores an EMPTY set rather than matching nothing at all', async () => {
    delivery.findMany.mockResolvedValue([]);
    delivery.count.mockResolvedValue(0);

    await repo.search({ statuses: [], page: 1, limit: 10 } as never);

    // `status: { in: [] }` would return an empty board and look like "no deliveries",
    // which is the failure this whole card is about. An empty set means "no filter".
    expect(delivery.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {} }));
  });

  it('search seeks past a cursor and hands the next one back', async () => {
    delivery.findMany.mockResolvedValue([deliveryRow(), { ...deliveryRow(), id: 'del-2' }]);
    delivery.count.mockResolvedValue(99);
    const res = await repo.search({ page: 5, limit: 2, cursor: encodeCursor('del-0') } as never);
    // `page` is ignored once a cursor is given — honouring both re-reads or skips rows.
    expect(delivery.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: { id: 'del-0' }, skip: 1, take: 2 }),
    );
    expect(res.nextCursor).toBe(encodeCursor('del-2'));
  });

  it('search omits absent filters', async () => {
    delivery.findMany.mockResolvedValue([]);
    delivery.count.mockResolvedValue(0);
    const res = await repo.search({ page: 1, limit: 20 } as never);
    expect(res).toEqual({ items: [], total: 0, nextCursor: null });
    expect(delivery.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: {}, skip: 0, take: 20 }),
    );
  });

  // C1: the COD is selected alongside the id — it is the half of the expected deposit
  // that survives a courier never confirming the payment.
  //
  // CA-4-03: and the status, because the caller owes a DELIVERED order its COD but owes a
  // FAILED or RESCHEDULED one only the cash payment-service still reports as PAID.
  it('unsettledCod maps the grouped rows, and asks only for delivered COD no settlement lists', async () => {
    const since = new Date('2026-09-25T00:00:00Z');
    const oldest = new Date('2026-10-20T01:00:00Z');
    $queryRaw.mockResolvedValue([{ driverId: 'drv-1', deliveries: 2n, amount: 80000n, oldest }]);
    expect(await repo.unsettledCod('depot-1', since)).toEqual([
      { driverId: 'drv-1', deliveries: 2, amountIdr: 80000, oldestDeliveredAt: oldest },
    ]);
    const q = $queryRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
    const text = q.sql.replace(/\s+/g, ' ');
    expect(text).toContain('d."depotId" = ?::uuid');
    expect(text).toContain('d."codAmount" > 0');
    expect(text).toContain(
      'NOT EXISTS ( SELECT 1 FROM "cash_settlements" s WHERE d."orderId" = ANY (s."orderIds") )',
    );
    expect(q.values).toEqual(expect.arrayContaining(['depot-1', since]));
  });

  it('codHeldByCourier groups by courier AND depot inside [since, until), skipping settled orders', async () => {
    const since = new Date('2026-09-25T00:00:00Z');
    const until = new Date('2026-10-26T00:00:00Z');
    const oldest = new Date('2026-10-20T01:00:00Z');
    $queryRaw.mockResolvedValue([
      { driverId: 'drv-1', depotId: 'dep-1', deliveries: 2n, amount: 80000n, oldest },
    ]);
    expect(await repo.codHeldByCourier(since, until, 5001)).toEqual([
      {
        driverId: 'drv-1',
        depotId: 'dep-1',
        deliveries: 2,
        amountIdr: 80000,
        oldestDeliveredAt: oldest,
      },
    ]);
    const q = $queryRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
    const text = q.sql.replace(/\s+/g, ' ');
    expect(text).toContain('GROUP BY d."driverId", d."depotId"');
    expect(text).toContain('d."deliveredAt" < ?');
    expect(text).toContain(
      'NOT EXISTS ( SELECT 1 FROM "cash_settlements" s WHERE d."orderId" = ANY (s."orderIds") )',
    );
    expect(q.values).toEqual(expect.arrayContaining([since, until, 5001]));
  });

  it('failedInWindow reads FAILED and RESCHEDULED in [from, to), newest first, bounded', async () => {
    const from = new Date('2026-10-25T00:00:00Z');
    const to = new Date('2026-10-26T00:00:00Z');
    const row = {
      orderNumber: 'HM-1',
      driverId: 'drv-1',
      depotId: null,
      status: 'FAILED',
      at: from,
      reason: 'x',
    };
    $queryRaw.mockResolvedValue([row]);
    expect(await repo.failedInWindow(from, to, 5001)).toEqual([row]);
    const q = $queryRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
    const text = q.sql.replace(/\s+/g, ' ');
    expect(text).toContain('COALESCE(d."failedAt", d."updatedAt") >= ?');
    expect(text).toContain('LIMIT ?');
    expect(q.values).toEqual(expect.arrayContaining([from, to, 5001]));
  });

  it('unsettledUnfinished lists handed-back deliveries no settlement covers, newest first, bounded', async () => {
    const since = new Date('2026-09-25T00:00:00Z');
    const at = new Date('2026-10-20T01:00:00Z');
    $queryRaw.mockResolvedValue([{ driverId: 'drv-1', orderId: 'ord-1', at }]);
    expect(await repo.unsettledUnfinished('depot-1', since, 500)).toEqual([
      { driverId: 'drv-1', orderId: 'ord-1', at },
    ]);
    const q = $queryRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
    const text = q.sql.replace(/\s+/g, ' ');
    expect(text).toContain('d."depotId" = ?::uuid');
    expect(text).toContain('d."status" IN (?::"DeliveryStatus", ?::"DeliveryStatus")');
    expect(text).toContain(
      'NOT EXISTS ( SELECT 1 FROM "cash_settlements" s WHERE d."orderId" = ANY (s."orderIds") )',
    );
    expect(text).toContain('ORDER BY d."updatedAt" DESC');
    expect(text).toContain('LIMIT ?');
    expect(q.values).toEqual(
      expect.arrayContaining(['depot-1', 'FAILED', 'RESCHEDULED', since, 500]),
    );
  });

  it('codBearingInWindow maps to order ids with their COD and how they ended', async () => {
    const from = new Date('2026-01-01');
    const to = new Date('2026-01-31');
    delivery.findMany.mockResolvedValue([
      { orderId: 'ord-1', codAmount: 150000, status: DeliveryStatus.DELIVERED },
      { orderId: 'ord-2', codAmount: null, status: DeliveryStatus.FAILED },
    ]);
    expect(await repo.codBearingInWindow('drv-1', from, to)).toEqual([
      { orderId: 'ord-1', codAmount: 150000, status: DeliveryStatus.DELIVERED },
      { orderId: 'ord-2', codAmount: null, status: DeliveryStatus.FAILED },
    ]);
    expect(delivery.findMany).toHaveBeenCalledWith({
      where: {
        driverId: 'drv-1',
        OR: [
          { status: DeliveryStatus.DELIVERED, deliveredAt: { gte: from, lte: to } },
          { status: DeliveryStatus.FAILED, failedAt: { gte: from, lte: to } },
          {
            status: DeliveryStatus.RESCHEDULED,
            history: {
              some: { status: DeliveryStatus.RESCHEDULED, createdAt: { gte: from, lte: to } },
            },
          },
        ],
      },
      select: { orderId: true, codAmount: true, status: true },
    });
  });

  /*
   * CA-4-03, the shape that made the money invisible: the query must not be reachable by a
   * single `status` equality any more. If somebody collapses the OR back to DELIVERED, the
   * assertion above already fails — this one names WHY, so the next reader does not "tidy"
   * it back.
   */
  it('asks for failed and rescheduled deliveries too, not only delivered ones', async () => {
    delivery.findMany.mockResolvedValue([]);
    await repo.codBearingInWindow('drv-1', new Date('2026-01-01'), new Date('2026-01-31'));
    const where = delivery.findMany.mock.calls[0][0].where as {
      OR: { status: string }[];
      status?: string;
    };
    expect(where.status).toBeUndefined();
    expect(where.OR.map((c) => c.status).sort()).toEqual(
      [DeliveryStatus.DELIVERED, DeliveryStatus.FAILED, DeliveryStatus.RESCHEDULED].sort(),
    );
  });

  it('driverDeliveredInWindow maps rows and unwraps deliveredAt', async () => {
    const from = new Date('2026-01-01');
    const to = new Date('2026-01-31');
    const assignedAt = new Date('2026-01-02T08:00:00Z');
    const deliveredAt = new Date('2026-01-02T08:20:00Z');
    delivery.findMany.mockResolvedValue([
      { orderId: 'ord-1', assignedAt, deliveredAt, slaOnTime: true, slaStartedAt: assignedAt },
    ]);
    expect(await repo.driverDeliveredInWindow('drv-1', from, to)).toEqual([
      { orderId: 'ord-1', assignedAt, deliveredAt, slaOnTime: true, slaStartedAt: assignedAt },
    ]);
    expect(delivery.findMany).toHaveBeenCalledWith({
      where: {
        driverId: 'drv-1',
        status: DeliveryStatus.DELIVERED,
        deliveredAt: { gte: from, lt: to },
      },
      select: {
        orderId: true,
        assignedAt: true,
        deliveredAt: true,
        slaOnTime: true,
        slaStartedAt: true,
      },
    });
  });

  it('driverFailedCountInWindow counts failures in the window', async () => {
    const from = new Date('2026-01-01');
    const to = new Date('2026-01-31');
    delivery.count.mockResolvedValue(4);
    expect(await repo.driverFailedCountInWindow('drv-1', from, to)).toBe(4);
    expect(delivery.count).toHaveBeenCalledWith({
      where: { driverId: 'drv-1', failedAt: { gte: from, lt: to } },
    });
  });

  it('depotDeliveredCountsInWindow maps grouped counts', async () => {
    const from = new Date('2026-01-01');
    const to = new Date('2026-01-31');
    delivery.groupBy.mockResolvedValue([
      { driverId: 'drv-1', _count: { _all: 5 } },
      { driverId: 'drv-2', _count: { _all: 2 } },
    ]);
    expect(await repo.depotDeliveredCountsInWindow('dep-1', from, to)).toEqual([
      { driverId: 'drv-1', count: 5 },
      { driverId: 'drv-2', count: 2 },
    ]);
    expect(delivery.groupBy).toHaveBeenCalledWith({
      by: ['driverId'],
      where: {
        depotId: 'dep-1',
        status: DeliveryStatus.DELIVERED,
        deliveredAt: { gte: from, lt: to },
      },
      _count: { _all: true },
    });
  });

  /*
   * DB-2 — the report that read whatever 500 rows the database felt like returning.
   *
   * There was no `take` and no `orderBy` on this query. Every PrismaService installs a
   * middleware that caps a bound-less `findMany` at 500 rows (query-bounds.ts), so a depot
   * doing 25 deliveries a day passed the cap on day 20 — and from then on the monthly team
   * report was built from an arbitrary 500 of the month's deliveries, with the courier
   * ranking and the SLA percentages computed off that slice. The only trace was one line in
   * a container log.
   *
   * It now pages by keyset until the window is exhausted, and REFUSES rather than truncating
   * when a window is too big to hold — the same rule the depot operational report follows.
   */
  it('pages through the whole window rather than stopping at the middleware bound', async () => {
    const from = new Date('2026-01-01');
    const to = new Date('2026-02-01');
    const page = (n: number, offset: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `d-${offset + i}`,
        driverId: 'drv-1',
        orderId: `ord-${offset + i}`,
        assignedAt: from,
        deliveredAt: from,
        failedAt: null,
      }));
    delivery.findMany.mockResolvedValueOnce(page(500, 0)).mockResolvedValueOnce(page(120, 500));

    const out = await repo.depotCourierActivityInWindow('dep-1', from, to);

    expect(out[0].delivered).toHaveLength(620);
    expect(delivery.findMany).toHaveBeenCalledTimes(2);
    // The second page continues AFTER the last row of the first — no re-reading, no gap.
    expect(delivery.findMany.mock.calls[1][0]).toMatchObject({
      cursor: { id: 'd-499' },
      skip: 1,
    });
  });

  it('refuses a window too large to hold rather than reporting part of it', async () => {
    const from = new Date('2026-01-01');
    const to = new Date('2027-01-01');
    const page = Array.from({ length: 500 }, (_, i) => ({
      id: `d-${i}`,
      driverId: 'drv-1',
      orderId: `ord-${i}`,
      assignedAt: from,
      deliveredAt: from,
      failedAt: null,
    }));
    delivery.findMany.mockResolvedValue(page);

    await expect(repo.depotCourierActivityInWindow('dep-1', from, to)).rejects.toThrow(
      /rentang|range/i,
    );
  });

  it('depotCourierActivityInWindow groups delivered orders and failures by driver', async () => {
    const from = new Date('2026-01-01');
    const to = new Date('2026-02-01');
    const assignedAt = new Date('2026-01-02T08:00:00Z');
    const deliveredAt = new Date('2026-01-02T08:30:00Z');
    const failedAt = new Date('2026-01-03T08:00:00Z');
    delivery.findMany.mockResolvedValue([
      {
        driverId: 'drv-1',
        orderId: 'ord-1',
        assignedAt,
        deliveredAt,
        failedAt: null,
        slaOnTime: false,
        slaStartedAt: null,
      },
      {
        driverId: 'drv-1',
        orderId: 'ord-2',
        assignedAt,
        deliveredAt: null,
        failedAt,
        slaOnTime: null,
        slaStartedAt: null,
      },
      {
        driverId: 'drv-2',
        orderId: 'ord-3',
        assignedAt,
        deliveredAt,
        failedAt: null,
        slaOnTime: null,
        slaStartedAt: null,
      },
    ]);

    expect(await repo.depotCourierActivityInWindow('dep-1', from, to)).toEqual([
      {
        driverId: 'drv-1',
        delivered: [
          { orderId: 'ord-1', assignedAt, deliveredAt, slaOnTime: false, slaStartedAt: null },
        ],
        failed: 1,
      },
      {
        driverId: 'drv-2',
        delivered: [
          { orderId: 'ord-3', assignedAt, deliveredAt, slaOnTime: null, slaStartedAt: null },
        ],
        failed: 0,
      },
    ]);
    expect(delivery.findMany).toHaveBeenCalledWith({
      where: {
        depotId: 'dep-1',
        OR: [{ deliveredAt: { gte: from, lt: to } }, { failedAt: { gte: from, lt: to } }],
      },
      // DB-2: deterministic order + an explicit page. Without both, the 500-row middleware
      // bound handed this report an ARBITRARY 500 deliveries and it published them as the
      // month's totals.
      orderBy: [{ id: 'asc' }],
      take: 500,
      select: {
        // `id` is the keyset cursor the paging walks on (DB-2).
        id: true,
        driverId: true,
        orderId: true,
        assignedAt: true,
        deliveredAt: true,
        failedAt: true,
        slaOnTime: true,
        slaStartedAt: true,
      },
    });
  });

  it('updateLocation stamps the coordinates, time, and refreshed ETA', async () => {
    const eta = new Date('2026-01-01T08:30:00Z');
    delivery.update.mockResolvedValue(
      deliveryRow({ lastLat: -6.3, lastLng: 106.9, estimatedArrivalAt: eta }),
    );
    const rec = await repo.updateLocation('del-1', -6.3, 106.9, eta);
    expect(rec.lastLat).toBe(-6.3);
    expect(rec.estimatedArrivalAt).toEqual(eta);
    const call = delivery.update.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'del-1' });
    expect(call.data.lastLat).toBe(-6.3);
    expect(call.data.lastLng).toBe(106.9);
    expect(call.data.lastLocationAt).toBeInstanceOf(Date);
    expect(call.data.estimatedArrivalAt).toEqual(eta);
  });

  it('applyStatus writes status + timestamps + a history row', async () => {
    const pickedUpAt = new Date('2026-01-01T08:10:00Z');
    delivery.update.mockResolvedValue(deliveryRow({ status: 'PICKED_UP', pickedUpAt }));
    const rec = await repo.applyStatus(
      'del-1',
      DeliveryStatus.ASSIGNED,
      DeliveryStatus.PICKED_UP,
      { pickedUpAt },
      'drv-1',
      'ok',
    );
    expect(rec.status).toBe(DeliveryStatus.PICKED_UP);
    // H-5: the status the caller read is part of the WHERE, so a second tap matches nothing.
    expect(delivery.update).toHaveBeenCalledWith({
      where: { id: 'del-1', status: DeliveryStatus.ASSIGNED },
      data: {
        status: DeliveryStatus.PICKED_UP,
        pickedUpAt,
        history: { create: { status: DeliveryStatus.PICKED_UP, changedBy: 'drv-1', note: 'ok' } },
      },
      include: { proof: true, history: { orderBy: { createdAt: 'asc' } } },
    });
  });

  // The status guard rejecting a write means the delivery moved under the caller — a
  // double-tapped Selesai, not a server fault.
  it('reports a lost status guard as a stale delivery, not a 500', async () => {
    delivery.update.mockRejectedValue(Object.assign(new Error('no row'), { code: 'P2025' }));
    await expect(
      repo.applyStatus('del-1', DeliveryStatus.ASSIGNED, DeliveryStatus.PICKED_UP, {}, null, null),
    ).rejects.toBeInstanceOf(StaleDeliveryStatusError);
  });

  it('rethrows any other status-write failure', async () => {
    const boom = Object.assign(new Error('down'), { code: 'P1001' });
    delivery.update.mockRejectedValue(boom);
    await expect(
      repo.applyStatus('del-1', DeliveryStatus.ASSIGNED, DeliveryStatus.PICKED_UP, {}, null, null),
    ).rejects.toBe(boom);
  });

  it('completeWithProof marks DELIVERED, nests proof and a history row', async () => {
    delivery.update.mockResolvedValue(deliveryRow({ status: 'DELIVERED', proof: proofRow }));
    const proof = {
      photoUrl: 'p.jpg',
      signatureUrl: 's.png',
      sealIntact: true,
      recipientName: 'Budi',
      latitude: -6.2,
      longitude: 106.8,
      note: 'left at gate',
    };
    const capturedAt = new Date('2026-07-29T08:15:00.000Z');
    const rec = await repo.completeWithProof(
      'del-1',
      DeliveryStatus.ON_DELIVERY,
      proof,
      'drv-1',
      capturedAt,
    );
    expect(rec.status).toBe(DeliveryStatus.DELIVERED);
    const call = delivery.update.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'del-1', status: DeliveryStatus.ON_DELIVERY });
    expect(call.data.status).toBe(DeliveryStatus.DELIVERED);
    // Handover time, not write time: an offline proof keeps the moment it was captured.
    expect(call.data.deliveredAt).toBe(capturedAt);
    expect(call.data.proof).toEqual({ create: { ...proof, capturedAt } });
    expect(call.data.history).toEqual({
      create: { status: DeliveryStatus.DELIVERED, changedBy: 'drv-1' },
    });
    // No verdict given (a caller from before HD-6): nothing is stored, the row stays "not stored".
    expect(call.data).not.toHaveProperty('slaOnTime');
  });

  it('noteProofIntegrity writes the verdict on the proof of that delivery', async () => {
    proofOfDelivery.update.mockResolvedValue({});
    await repo.noteProofIntegrity('del-1', 'NO_INTEGRITY');
    expect(proofOfDelivery.update).toHaveBeenCalledWith({
      where: { deliveryId: 'del-1' },
      data: { deviceIntegrity: 'NO_INTEGRITY' },
    });
  });

  it('completeWithProof stores the SLA verdict in the same update as the handover', async () => {
    delivery.update.mockResolvedValue(deliveryRow({ status: 'DELIVERED', proof: proofRow }));
    const startedAt = new Date('2026-07-29T07:00:00.000Z');
    await repo.completeWithProof(
      'del-1',
      DeliveryStatus.ON_DELIVERY,
      {} as never,
      'drv-1',
      new Date('2026-07-29T08:15:00.000Z'),
      undefined,
      { startedAt, thresholdMinutes: 90, onTime: true },
    );
    expect(delivery.update.mock.calls[0][0].data).toMatchObject({
      slaStartedAt: startedAt,
      slaThresholdMinutes: 90,
      slaOnTime: true,
    });
  });

  // AAS-11: the partner event is recorded in the SAME transaction as the handover, so a crash
  // between the two can no longer lose it.
  it('completeWithProof records the event in the same transaction when one is given', async () => {
    delivery.update.mockResolvedValue(deliveryRow({ status: 'DELIVERED', proof: proofRow }));
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const $tx = jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops));
    const txRepo = new DeliveryPrismaRepository({
      delivery,
      webhookEventOutbox: { createMany },
      $transaction: $tx,
    } as unknown as PrismaService);
    const capturedAt = new Date('2026-07-29T08:15:00.000Z');
    await txRepo.completeWithProof(
      'del-1',
      DeliveryStatus.ON_DELIVERY,
      { sealIntact: true, recipientName: 'Budi' } as never,
      'drv-1',
      capturedAt,
      {
        event: 'delivery.delivered',
        eventId: 'delivery.delivered:del-1',
        payload: { deliveryId: 'del-1' },
      },
    );
    expect($tx).toHaveBeenCalledTimes(1);
    expect(createMany).toHaveBeenCalledWith({
      data: [
        {
          event: 'delivery.delivered',
          eventId: 'delivery.delivered:del-1',
          payload: { deliveryId: 'del-1' },
          occurredAt: capturedAt,
        },
      ],
      skipDuplicates: true,
    });
  });

  it('completeWithProof still maps a stale status to a conflict when an event is given', async () => {
    delivery.update.mockRejectedValue(Object.assign(new Error('gone'), { code: 'P2025' }));
    const txRepo = new DeliveryPrismaRepository({
      delivery,
      webhookEventOutbox: { createMany: jest.fn() },
      $transaction: async (ops: Promise<unknown>[]) => Promise.all(ops),
    } as unknown as PrismaService);
    await expect(
      txRepo.completeWithProof(
        'del-1',
        DeliveryStatus.ON_DELIVERY,
        {} as never,
        'drv-1',
        new Date(),
        {
          event: 'e.x',
          eventId: 'k',
          payload: {},
        },
      ),
    ).rejects.toThrow();
  });

  // H-22: the URLs are read BEFORE the rows go — afterwards nothing says which objects in
  // the bucket belonged to them, and the photos outlive the record that was erased.
  it('purgeProofsBefore returns the deleted count and every object url', async () => {
    const cutoff = new Date('2026-01-01');
    proofOfDelivery.findMany.mockResolvedValue([
      { photoUrl: 'https://cdn/pod/a.jpg', signatureUrl: 'https://cdn/pod/a-sig.png' },
      { photoUrl: 'https://cdn/pod/b.jpg', signatureUrl: null },
    ]);
    proofOfDelivery.deleteMany.mockResolvedValue({ count: 2 });
    expect(await repo.purgeProofsBefore(cutoff)).toEqual({
      count: 2,
      urls: ['https://cdn/pod/a.jpg', 'https://cdn/pod/a-sig.png', 'https://cdn/pod/b.jpg'],
    });
    expect(proofOfDelivery.deleteMany).toHaveBeenCalledWith({
      where: { capturedAt: { lt: cutoff } },
    });
  });

  it('slaStats aggregates a scoped range and derives breached', async () => {
    $queryRaw.mockResolvedValue([
      { total: 10n, ontime: 8n, stored: 6n, summinutes: 240, medianminutes: 22.5 },
    ]);
    delivery.count.mockResolvedValue(2);
    const stats = await repo.slaStats(
      { from: new Date('2026-01-01'), to: new Date('2026-02-01') },
      30,
      ['dep-1'],
    );
    expect(stats).toEqual({
      totalDelivered: 10,
      onTime: 8,
      breached: 2,
      sumMinutes: 240,
      medianMinutes: 22.5,
      failedCount: 2,
      storedVerdicts: 6,
    });
    expect($queryRaw).toHaveBeenCalledTimes(1);
    expect(delivery.count).toHaveBeenCalledWith({
      where: {
        failedAt: { not: null, gte: expect.any(Date), lt: expect.any(Date) },
        depotId: { in: ['dep-1'] },
      },
    });
  });

  it('slaStats handles an unscoped, unbounded range with null summinutes', async () => {
    $queryRaw.mockResolvedValue([
      { total: 0n, ontime: 0n, stored: 0n, summinutes: null, medianminutes: null },
    ]);
    delivery.count.mockResolvedValue(0);
    const stats = await repo.slaStats({}, 30);
    expect(stats).toEqual({
      totalDelivered: 0,
      onTime: 0,
      breached: 0,
      sumMinutes: 0,
      medianMinutes: null,
      failedCount: 0,
      storedVerdicts: 0,
    });
    expect(delivery.count).toHaveBeenCalledWith({
      where: { failedAt: { not: null }, depotId: { not: null } },
    });
    // depot-less deliveries are left out of the aggregate so network total = sum of depots
    expect(JSON.stringify($queryRaw.mock.calls[0])).toContain('depotId');
  });

  it('slaStats treats an empty depotIds array as unscoped', async () => {
    $queryRaw.mockResolvedValue([{ total: 1n, ontime: 1n, stored: 1n, summinutes: 5 }]);
    delivery.count.mockResolvedValue(0);
    await repo.slaStats({ from: new Date('2026-01-01') }, 30, []);
    expect(delivery.count).toHaveBeenCalledWith({
      where: { failedAt: { not: null, gte: expect.any(Date) }, depotId: { not: null } },
    });
  });

  it('slaStatsByDepot maps per-depot aggregate rows', async () => {
    $queryRaw.mockResolvedValue([
      { depotid: 'dep-1', total: 4n, ontime: 3n, stored: 2n, summinutes: 90, medianminutes: 20 },
      {
        depotid: 'dep-2',
        total: 2n,
        ontime: 2n,
        stored: 0n,
        summinutes: null,
        medianminutes: null,
      },
    ]);
    const rows = await repo.slaStatsByDepot(
      { from: new Date('2026-01-01'), to: new Date('2026-02-01') },
      30,
    );
    expect(rows).toEqual([
      {
        depotId: 'dep-1',
        totalDelivered: 4,
        onTime: 3,
        breached: 1,
        sumMinutes: 90,
        medianMinutes: 20,
        storedVerdicts: 2,
      },
      {
        depotId: 'dep-2',
        totalDelivered: 2,
        onTime: 2,
        breached: 0,
        sumMinutes: 0,
        medianMinutes: null,
        storedVerdicts: 0,
      },
    ]);
    expect($queryRaw).toHaveBeenCalledTimes(1);
  });

  it('slaStatsByDepot works with an unbounded range', async () => {
    $queryRaw.mockResolvedValue([]);
    expect(await repo.slaStatsByDepot({}, 45)).toEqual([]);
  });

  // J8. The sweep's query is the only thing standing between a ten-minute cron and a
  // sequential scan of the whole delivery book, so its shape is asserted rather than
  // assumed: in-flight only, never-alerted only, oldest first, bounded.
  it('findUnalertedInFlight reads the restarted clock and hands the rows back', async () => {
    const clockStartedAt = new Date('2026-08-25T09:00:00.000Z');
    const row = { id: 'd1', orderId: 'o1', orderNumber: 'HM-1', depotId: 'dep-1', clockStartedAt };
    $queryRaw.mockResolvedValue([row]);

    const out = await repo.findUnalertedInFlight(new Date('2026-08-25T09:45:00.000Z'), 200);

    expect(out).toEqual([row]);
    expect($queryRaw).toHaveBeenCalledTimes(1);
    // The statement itself is exercised against real Postgres in test/race/sla.race.ts.
  });

  it('markSlaAlerted stamps the one delivery it was given', async () => {
    delivery.update.mockResolvedValue({});
    const at = new Date('2026-08-25T10:00:00.000Z');

    await repo.markSlaAlerted('del-1', at);

    expect(delivery.update).toHaveBeenCalledWith({
      where: { id: 'del-1' },
      data: { slaAlertedAt: at },
    });
  });
});

describe('IncidentPrismaRepository', () => {
  const fieldIncident = { create: jest.fn(), findMany: jest.fn() };
  const prisma = { fieldIncident } as unknown as PrismaService;
  const repo = new IncidentPrismaRepository(prisma);
  const incidentRow = {
    id: 'inc-1',
    driverId: 'drv-1',
    deliveryId: 'del-1',
    depotId: 'dep-1',
    category: 'ACCIDENT',
    severity: 'HIGH',
    description: 'minor collision',
    photoUrl: null,
    lat: -6.2,
    lng: 106.8,
    createdAt: new Date('2026-01-01'),
  };

  beforeEach(() => jest.clearAllMocks());

  it('create persists and casts category/severity enums', async () => {
    fieldIncident.create.mockResolvedValue(incidentRow);
    const data = {
      driverId: 'drv-1',
      deliveryId: 'del-1',
      depotId: 'dep-1',
      category: IncidentCategory.ACCIDENT,
      severity: IncidentSeverity.HIGH,
      description: 'minor collision',
      photoUrl: null,
      lat: -6.2,
      lng: 106.8,
    };
    const rec = await repo.create(data as never);
    expect(fieldIncident.create).toHaveBeenCalledWith({ data });
    expect(rec.category).toBe(IncidentCategory.ACCIDENT);
    expect(rec.severity).toBe(IncidentSeverity.HIGH);
  });

  /*
   * CA-4-48: the depot's review list. A row whose depot is null was written before the
   * report route learned to read the courier's own token — it belongs to no depot queue,
   * and guessing one would be worse than leaving it to the network-wide read.
   */
  it('listForDepot filters to the named depots, newest first', async () => {
    fieldIncident.findMany.mockResolvedValue([incidentRow]);
    const rows = await repo.listForDepot(['dep-1', 'dep-2'], 100);
    expect(rows).toHaveLength(1);
    expect(fieldIncident.findMany).toHaveBeenCalledWith({
      where: { depotId: { in: ['dep-1', 'dep-2'] } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  });

  it('listForDepot without a scope reads every depot, including the depot-less rows', async () => {
    fieldIncident.findMany.mockResolvedValue([incidentRow]);
    await repo.listForDepot(undefined, 100);
    expect(fieldIncident.findMany).toHaveBeenCalledWith({
      where: {},
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  });

  it('listByDriver returns the newest first, capped at the limit', async () => {
    fieldIncident.findMany.mockResolvedValue([incidentRow]);
    const rows = await repo.listByDriver('drv-1', 20);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('inc-1');
    expect(fieldIncident.findMany).toHaveBeenCalledWith({
      where: { driverId: 'drv-1' },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
  });
});

describe('SettlementPrismaRepository', () => {
  const cashSettlement = {
    create: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    groupBy: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    findUniqueOrThrow: jest.fn(),
    aggregate: jest.fn(),
  };
  // An interactive transaction hands the callback a client with the same models, as Prisma does.
  const $transaction = jest.fn(async (fn: (tx: unknown) => unknown, _opts?: unknown) => fn({ cashSettlement }));
  const prisma = { cashSettlement, $transaction } as unknown as PrismaService;
  const repo = new SettlementPrismaRepository(prisma);
  const settlementRow = (over: Record<string, unknown> = {}) => ({
    id: 'set-1',
    shiftId: 'shf-1',
    driverId: 'drv-1',
    depotId: 'dep-1',
    status: 'SUBMITTED',
    orderIds: ['ord-1'],
    expectedAmount: 100000,
    depositedAmount: 95000,
    variance: -5000,
    chargedToDriver: false,
    note: null,
    verifiedBy: null,
    verifiedAt: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...over,
  });

  beforeEach(() => jest.clearAllMocks());

  it('verifiedByOperatorInWindow skips rows nobody verified', async () => {
    cashSettlement.findMany.mockResolvedValue([
      { verifiedBy: null, variance: -5000 },
      { verifiedBy: 'op-1', variance: -1000 },
      { verifiedBy: 'op-1', variance: 0 },
    ]);
    const stats = await repo.verifiedByOperatorInWindow(
      'dep-1',
      new Date('2026-01-01'),
      new Date('2026-02-01'),
    );
    expect(stats).toEqual([{ operatorId: 'op-1', verifiedSettlements: 2, varianceIdr: 1000 }]);
  });

  it('create persists and casts status', async () => {
    cashSettlement.create.mockResolvedValue(settlementRow());
    const data = {
      shiftId: 'shf-1',
      driverId: 'drv-1',
      depotId: 'dep-1',
      orderIds: ['ord-1'],
      expectedAmount: 100000,
      depositedAmount: 95000,
      variance: -5000,
    };
    const rec = await repo.create(data as never);
    expect(cashSettlement.create).toHaveBeenCalledWith({ data });
    expect(rec.status).toBe(SettlementStatus.SUBMITTED);
  });

  it('findById maps a row and returns null when absent', async () => {
    cashSettlement.findUnique.mockResolvedValueOnce(settlementRow());
    expect((await repo.findById('set-1'))?.id).toBe('set-1');
    expect(cashSettlement.findUnique).toHaveBeenCalledWith({ where: { id: 'set-1' } });
    cashSettlement.findUnique.mockResolvedValueOnce(null);
    expect(await repo.findById('nope')).toBeNull();
  });

  it('findByShift queries by shiftId and returns null when absent', async () => {
    cashSettlement.findUnique.mockResolvedValueOnce(settlementRow());
    expect((await repo.findByShift('shf-1'))?.shiftId).toBe('shf-1');
    expect(cashSettlement.findUnique).toHaveBeenCalledWith({ where: { shiftId: 'shf-1' } });
    cashSettlement.findUnique.mockResolvedValueOnce(null);
    expect(await repo.findByShift('nope')).toBeNull();
  });

  it('listByDriver clamps the limit to the history cap', async () => {
    cashSettlement.findMany.mockResolvedValue([settlementRow()]);
    await repo.listByDriver('drv-1', 500);
    expect(cashSettlement.findMany).toHaveBeenCalledWith({
      where: { driverId: 'drv-1' },
      orderBy: { createdAt: 'desc' },
      take: 60,
    });
  });

  it('listByDriver keeps a limit below the cap', async () => {
    cashSettlement.findMany.mockResolvedValue([]);
    await repo.listByDriver('drv-1', 10);
    expect(cashSettlement.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 10 }));
  });

  it('search filters by depot and status when given', async () => {
    cashSettlement.findMany.mockResolvedValue([settlementRow({ status: 'VERIFIED' })]);
    const rows = await repo.search({
      depotId: 'dep-1',
      status: SettlementStatus.VERIFIED,
    } as never);
    expect(rows[0].status).toBe(SettlementStatus.VERIFIED);
    expect(cashSettlement.findMany).toHaveBeenCalledWith({
      where: { depotId: 'dep-1', status: SettlementStatus.VERIFIED },
      orderBy: { createdAt: 'desc' },
      take: 60,
    });
  });

  it('search omits status when not given', async () => {
    cashSettlement.findMany.mockResolvedValue([]);
    await repo.search({ depotId: 'dep-1' } as never);
    expect(cashSettlement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { depotId: 'dep-1' } }),
    );
  });

  /*
   * CA-2-63: keyed on `verifiedAt`, like the deposit half of the same settlement.
   *
   * It was `createdAt` — the moment the COURIER submitted — while `depositedInWindow`
   * below has always used `verifiedAt`, with the reason written beside it. So a shortfall
   * submitted 31 August and verified 1 September was deducted from AUGUST's commission
   * while its deposit counted as September, and August's pay run may already have closed.
   */
  it('chargedShortfallByDriver reports the absolute owed amount', async () => {
    const from = new Date('2026-01-01');
    const to = new Date('2026-01-31');
    cashSettlement.groupBy.mockResolvedValue([
      { driverId: 'drv-1', _sum: { variance: -5000 } },
      { driverId: 'drv-2', _sum: { variance: null } },
    ]);
    const rows = await repo.chargedShortfallByDriver('dep-1', from, to);
    expect(rows).toEqual([
      { driverId: 'drv-1', shortfallIdr: 5000 },
      { driverId: 'drv-2', shortfallIdr: 0 },
    ]);
    expect(cashSettlement.groupBy).toHaveBeenCalledWith({
      by: ['driverId'],
      where: { depotId: 'dep-1', chargedToDriver: true, verifiedAt: { gte: from, lt: to } },
      _sum: { variance: true },
    });
  });

  // The depot's daily close reads this. Keyed on verifiedAt, not createdAt: a deposit
  // belongs to the day the cashier ACCEPTED the cash, which is the day it can be closed on.
  it('depositedInWindow sums only VERIFIED settlements, by the day they were accepted', async () => {
    const from = new Date('2026-08-04T00:00:00.000Z');
    const to = new Date('2026-08-05T00:00:00.000Z');
    cashSettlement.aggregate.mockResolvedValue({
      _sum: { depositedAmount: 500_000, expectedAmount: 520_000 },
      _count: { _all: 3 },
    });

    await expect(repo.depositedInWindow('dep-1', from, to)).resolves.toEqual({
      depositedIdr: 500_000,
      expectedIdr: 520_000,
      settlements: 3,
    });
    expect(cashSettlement.aggregate).toHaveBeenCalledWith({
      where: { depotId: 'dep-1', status: 'VERIFIED', verifiedAt: { gte: from, lt: to } },
      _sum: { depositedAmount: true, expectedAmount: true },
      _count: { _all: true },
    });
  });

  // A day with no deposits is zero, never null — a close must not record "unknown".
  it('depositedInWindow reads an empty day as zero', async () => {
    cashSettlement.aggregate.mockResolvedValue({
      _sum: { depositedAmount: null, expectedAmount: null },
      _count: { _all: 0 },
    });

    await expect(repo.depositedInWindow('dep-1', new Date(), new Date())).resolves.toEqual({
      depositedIdr: 0,
      expectedIdr: 0,
      settlements: 0,
    });
  });

  // The closing report's "Per kurir": the same settlements as depositedInWindow, per courier,
  // with each courier's short settlements summed apart so a surplus never hides one.
  it('depositedByCourier groups the accepted deposits by courier, shortfalls apart', async () => {
    const from = new Date('2026-12-26T17:00:00.000Z');
    const to = new Date('2026-12-27T17:00:00.000Z');
    cashSettlement.groupBy
      .mockResolvedValueOnce([
        { driverId: 'drv-1', _sum: { depositedAmount: 90_000, expectedAmount: 100_000 }, _count: { _all: 2 } },
        { driverId: 'drv-2', _sum: { depositedAmount: null, expectedAmount: null }, _count: { _all: 1 } },
      ])
      .mockResolvedValueOnce([{ driverId: 'drv-1', _sum: { variance: -15_000 } }]);

    await expect(repo.depositedByCourier('dep-1', from, to)).resolves.toEqual([
      { driverId: 'drv-1', expectedIdr: 100_000, depositedIdr: 90_000, shortfallIdr: 15_000, settlements: 2 },
      { driverId: 'drv-2', expectedIdr: 0, depositedIdr: 0, shortfallIdr: 0, settlements: 1 },
    ]);
    const where = { depotId: 'dep-1', status: 'VERIFIED', verifiedAt: { gte: from, lt: to } };
    expect(cashSettlement.groupBy).toHaveBeenNthCalledWith(1, {
      by: ['driverId'],
      where,
      _sum: { depositedAmount: true, expectedAmount: true },
      _count: { _all: true },
    });
    expect(cashSettlement.groupBy).toHaveBeenNthCalledWith(2, {
      by: ['driverId'],
      where: { ...where, variance: { lt: 0 } },
      _sum: { variance: true },
    });
    // Both reads in one snapshot: a settlement verified between them must not split a courier's row.
    expect($transaction).toHaveBeenLastCalledWith(expect.any(Function), { isolationLevel: 'RepeatableRead' });
  });

  it('depositedByCourier reads an empty day as no rows, and a null shortfall sum as zero', async () => {
    cashSettlement.groupBy.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await expect(repo.depositedByCourier('dep-1', new Date(), new Date())).resolves.toEqual([]);
    cashSettlement.groupBy
      .mockResolvedValueOnce([
        { driverId: 'drv-1', _sum: { depositedAmount: 10_000, expectedAmount: 10_000 }, _count: { _all: 1 } },
      ])
      .mockResolvedValueOnce([{ driverId: 'drv-1', _sum: { variance: null } }]);
    await expect(repo.depositedByCourier('dep-1', new Date(), new Date())).resolves.toEqual([
      { driverId: 'drv-1', expectedIdr: 10_000, depositedIdr: 10_000, shortfallIdr: 0, settlements: 1 },
    ]);
  });

  it('verifiedByOperatorInWindow counts settlements and sums each absolute variance', async () => {
    const from = new Date('2026-01-01');
    const to = new Date('2026-02-01');
    cashSettlement.findMany.mockResolvedValue([
      { verifiedBy: 'op-1', variance: -5_000 },
      { verifiedBy: 'op-1', variance: 2_000 },
      { verifiedBy: 'op-2', variance: 0 },
    ]);

    expect(await repo.verifiedByOperatorInWindow('dep-1', from, to)).toEqual([
      { operatorId: 'op-1', verifiedSettlements: 2, varianceIdr: 7_000 },
      { operatorId: 'op-2', verifiedSettlements: 1, varianceIdr: 0 },
    ]);
    expect(cashSettlement.findMany).toHaveBeenCalledWith({
      where: {
        depotId: 'dep-1',
        status: SettlementStatus.VERIFIED,
        verifiedBy: { not: null },
        verifiedAt: { gte: from, lt: to },
      },
      select: { verifiedBy: true, variance: true },
    });
  });

  const RESOLVABLE = { in: [SettlementStatus.SUBMITTED, SettlementStatus.DISPUTED] };

  it('resolve applies the patch to a settlement that can still be ruled on', async () => {
    const patch = {
      status: SettlementStatus.VERIFIED,
      verifiedBy: 'cash-1',
      verifiedAt: new Date(),
      chargedToDriver: true,
    };
    cashSettlement.updateMany.mockResolvedValue({ count: 1 });
    cashSettlement.findUniqueOrThrow.mockResolvedValue(settlementRow({ status: 'VERIFIED' }));
    const rec = await repo.resolve('set-1', patch as never);
    expect(rec.status).toBe(SettlementStatus.VERIFIED);
    expect(cashSettlement.updateMany).toHaveBeenCalledWith({
      where: { id: 'set-1', status: RESOLVABLE },
      data: patch,
    });
  });

  it('resolve refuses the second ruling', async () => {
    cashSettlement.updateMany.mockResolvedValue({ count: 0 });
    await expect(repo.resolve('set-1', {} as never)).rejects.toBeInstanceOf(
      SettlementNotSubmittedError,
    );
  });

  it('requestCharge parks the charge once, keeping the note unless one is given', async () => {
    cashSettlement.updateMany.mockResolvedValue({ count: 1 });
    cashSettlement.findUniqueOrThrow.mockResolvedValue(settlementRow({}));
    await repo.requestCharge('set-1', 'u-1', null);
    expect(cashSettlement.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'set-1', status: RESOLVABLE, chargeRequestedBy: null },
      data: { chargeRequestedBy: 'u-1', chargeRequestedAt: expect.any(Date) },
    });
    await repo.requestCharge('set-1', 'u-1', 'catatan');
    expect(cashSettlement.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'set-1', status: RESOLVABLE, chargeRequestedBy: null },
      data: { chargeRequestedBy: 'u-1', chargeRequestedAt: expect.any(Date), note: 'catatan' },
    });
    cashSettlement.updateMany.mockResolvedValue({ count: 0 });
    await expect(repo.requestCharge('set-1', 'u-2', null)).rejects.toBeInstanceOf(
      SettlementChargePendingError,
    );
  });

  it('clearChargeRequest empties a pending request nobody is approving', async () => {
    cashSettlement.updateMany.mockResolvedValue({ count: 1 });
    cashSettlement.findUniqueOrThrow.mockResolvedValue(settlementRow({}));
    await repo.clearChargeRequest('set-1', 'ditolak');
    expect(cashSettlement.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'set-1',
        status: RESOLVABLE,
        chargeRequestedBy: { not: null },
        chargeApprovedBy: null,
      },
      data: { chargeRequestedBy: null, chargeRequestedAt: null, note: 'ditolak' },
    });
    cashSettlement.updateMany.mockResolvedValue({ count: 0 });
    await expect(repo.clearChargeRequest('set-1', 'x')).rejects.toBeInstanceOf(
      SettlementNoChargePendingError,
    );
  });

  it('claims a charge approval once, and gives only its own claim back', async () => {
    cashSettlement.updateMany.mockResolvedValue({ count: 1 });
    expect(await repo.claimChargeApproval('set-1', 'mgr-1')).toBe(true);
    expect(cashSettlement.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: 'set-1',
        status: RESOLVABLE,
        chargeRequestedBy: { not: null },
        chargeApprovedBy: null,
      },
      data: { chargeApprovedBy: 'mgr-1' },
    });
    cashSettlement.updateMany.mockResolvedValue({ count: 0 });
    expect(await repo.claimChargeApproval('set-1', 'mgr-2')).toBe(false);
    await repo.releaseChargeApproval('set-1', 'mgr-1');
    expect(cashSettlement.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'set-1', chargeApprovedBy: 'mgr-1' },
      data: { chargeApprovedBy: null },
    });
  });

  it('create maps a lost shift race to SettlementAlreadyExistsError and rethrows the rest', async () => {
    cashSettlement.create.mockRejectedValueOnce(Object.assign(new Error('u'), { code: 'P2002' }));
    await expect(repo.create({} as never)).rejects.toBeInstanceOf(SettlementAlreadyExistsError);
    cashSettlement.create.mockRejectedValueOnce(new Error('db down'));
    await expect(repo.create({} as never)).rejects.toThrow('db down');
  });
});

describe('ShiftPrismaRepository', () => {
  const shift = {
    create: jest.fn(),
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  };
  const prisma = { shift } as unknown as PrismaService;
  const repo = new ShiftPrismaRepository(prisma);

  /*
   * SEC-AUDIT DLV-3. `GET /shifts` without a depotId listed every depot's shifts — each row
   * carrying a courier's check-in and check-out coordinates. The controller now fills the
   * caller's own depots in; this is the filter that has to honour them.
   */
  it('filters on the caller depots when no single depot is named', async () => {
    shift.findMany.mockResolvedValue([]);
    await repo.search({ depotIds: ['depot-1', 'depot-2'] });
    expect(shift.findMany.mock.calls.at(-1)?.[0].where.depotId).toEqual({
      in: ['depot-1', 'depot-2'],
    });

    // One named depot still wins — the guard has already checked that one.
    await repo.search({ depotId: 'depot-1', depotIds: ['depot-1', 'depot-2'] });
    expect(shift.findMany.mock.calls.at(-1)?.[0].where.depotId).toBe('depot-1');

    // A network-wide caller arrives with neither, and reads every depot as before.
    await repo.search({});
    expect(shift.findMany.mock.calls.at(-1)?.[0].where.depotId).toBeUndefined();
  });
  it('lists only open shifts that checked in by the cut-off, oldest first', async () => {
    const cut = new Date('2026-01-02T00:00:00Z');
    shift.findMany.mockResolvedValue([shiftRow()]);
    const rows = await repo.listOpen(cut);
    expect(rows).toHaveLength(1);
    const arg = shift.findMany.mock.calls.at(-1)?.[0];
    expect(arg.where.status.in).toEqual(['ONLINE', 'BREAK', 'OFFLINE']);
    expect(arg.where.checkInAt).toEqual({ lte: cut });
    expect(arg.orderBy).toEqual({ checkInAt: 'asc' });
  });

  it('closeIfOpen is a compare-and-set on the open statuses', async () => {
    shift.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const patch = { status: ShiftStatus.ENDED, checkOutAt: new Date() };
    expect(await repo.closeIfOpen('shf-1', patch)).toBe(true);
    expect(shift.updateMany.mock.calls[0][0].where).toEqual({
      id: 'shf-1',
      status: { in: ['ONLINE', 'BREAK', 'OFFLINE'] },
    });
    expect(await repo.closeIfOpen('shf-1', patch)).toBe(false);
  });

  const shiftRow = (over: Record<string, unknown> = {}) => ({
    id: 'shf-1',
    driverId: 'drv-1',
    depotId: 'dep-1',
    status: 'ONLINE',
    checkInAt: new Date('2026-01-01T08:00:00Z'),
    checkInLat: -6.2,
    checkInLng: 106.8,
    expectedEndAt: new Date('2026-01-01T16:00:00Z'),
    checkOutAt: null,
    checkOutLat: null,
    checkOutLng: null,
    breakSecondsUsed: 0,
    breakStartedAt: null,
    ...over,
  });

  beforeEach(() => jest.clearAllMocks());

  it('search with no window filters asks for the depot alone', async () => {
    shift.findMany.mockResolvedValue([shiftRow()]);
    await repo.search({ depotId: 'dep-1' });
    expect(shift.findMany.mock.calls[0][0].where).toEqual({ depotId: 'dep-1' });

    await repo.search({ from: new Date('2026-01-01') });
    expect(shift.findMany.mock.calls[1][0].where).toEqual({
      checkInAt: { gte: new Date('2026-01-01') },
    });

    await repo.search({ to: new Date('2026-02-01') });
    expect(shift.findMany.mock.calls[2][0].where).toEqual({
      checkInAt: { lte: new Date('2026-02-01') },
    });
  });

  it('open persists and casts status', async () => {
    shift.create.mockResolvedValue(shiftRow());
    const data = {
      driverId: 'drv-1',
      depotId: 'dep-1',
      status: ShiftStatus.ONLINE,
      checkInAt: new Date('2026-01-01T08:00:00Z'),
      checkInLat: -6.2,
      checkInLng: 106.8,
      expectedEndAt: new Date('2026-01-01T16:00:00Z'),
    };
    const rec = await repo.open(data as never);
    expect(shift.create).toHaveBeenCalledWith({ data });
    expect(rec.status).toBe(ShiftStatus.ONLINE);
  });

  it('turns the one-open-shift unique violation into ShiftAlreadyOpenError', async () => {
    shift.create.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
    await expect(repo.open({} as never)).rejects.toBeInstanceOf(ShiftAlreadyOpenError);
  });

  it('rethrows any other database failure from open', async () => {
    shift.create.mockRejectedValueOnce(new Error('connection lost'));
    await expect(repo.open({} as never)).rejects.toThrow('connection lost');
  });

  it('findById maps a row and returns null when absent', async () => {
    shift.findUnique.mockResolvedValueOnce(shiftRow());
    expect((await repo.findById('shf-1'))?.id).toBe('shf-1');
    expect(shift.findUnique).toHaveBeenCalledWith({ where: { id: 'shf-1' } });
    shift.findUnique.mockResolvedValueOnce(null);
    expect(await repo.findById('nope')).toBeNull();
  });

  it('findOpenByDriver filters to open statuses, newest first', async () => {
    shift.findFirst.mockResolvedValueOnce(shiftRow());
    expect((await repo.findOpenByDriver('drv-1'))?.id).toBe('shf-1');
    expect(shift.findFirst).toHaveBeenCalledWith({
      where: {
        driverId: 'drv-1',
        status: { in: [ShiftStatus.ONLINE, ShiftStatus.BREAK, ShiftStatus.OFFLINE] },
      },
      orderBy: { checkInAt: 'desc' },
    });
    shift.findFirst.mockResolvedValueOnce(null);
    expect(await repo.findOpenByDriver('drv-2')).toBeNull();
  });

  it('patchStatus applies the patch and maps the row', async () => {
    const patch = { status: ShiftStatus.BREAK, breakStartedAt: new Date() };
    shift.update.mockResolvedValue(shiftRow({ status: 'BREAK' }));
    const rec = await repo.patchStatus('shf-1', patch as never);
    expect(rec.status).toBe(ShiftStatus.BREAK);
    expect(shift.update).toHaveBeenCalledWith({ where: { id: 'shf-1' }, data: patch });
  });

  it('listByDriver returns newest first capped at the limit', async () => {
    shift.findMany.mockResolvedValue([shiftRow()]);
    await repo.listByDriver('drv-1', 15);
    expect(shift.findMany).toHaveBeenCalledWith({
      where: { driverId: 'drv-1' },
      orderBy: { checkInAt: 'desc' },
      take: 15,
    });
  });

  it('search builds a full depot + date-range filter', async () => {
    const from = new Date('2026-01-01');
    const to = new Date('2026-01-31');
    shift.findMany.mockResolvedValue([shiftRow()]);
    await repo.search({ depotId: 'dep-1', from, to } as never);
    expect(shift.findMany).toHaveBeenCalledWith({
      where: { depotId: 'dep-1', checkInAt: { gte: from, lte: to } },
      orderBy: { checkInAt: 'desc' },
    });
  });

  it('search with only from bounds the lower edge', async () => {
    const from = new Date('2026-01-01');
    shift.findMany.mockResolvedValue([]);
    await repo.search({ from } as never);
    expect(shift.findMany).toHaveBeenCalledWith({
      where: { checkInAt: { gte: from } },
      orderBy: { checkInAt: 'desc' },
    });
  });

  it('search with no filters queries everything', async () => {
    shift.findMany.mockResolvedValue([]);
    await repo.search({} as never);
    expect(shift.findMany).toHaveBeenCalledWith({ where: {}, orderBy: { checkInAt: 'desc' } });
  });
});

/*
 * UU PDP item 13 — forget one person, now rather than when a window expires.
 *
 * `docs/AUDIT_L3.md` §4.2 counted 153 rows in `deliveries.recipientPhone` with NO window at
 * all, and 76 recipient names on proofs that do have one — 365 days, which means the row
 * goes some day, not the day the person asked.
 *
 * Scrub, not delete: the delivery is the other half of an order, and orders are FINANCIAL
 * (ten years, a written exemption in the erasure registry). What goes is the person.
 */
describe('DeliveryPrismaRepository.erasePerson', () => {
  const delivery = { updateMany: jest.fn() };
  const proofOfDelivery = { updateMany: jest.fn() };
  const $transaction = jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops));
  const prisma = { delivery, proofOfDelivery, $transaction } as unknown as PrismaService;
  const repo = new DeliveryPrismaRepository(prisma);

  beforeEach(() => {
    jest.clearAllMocks();
    delivery.updateMany.mockResolvedValue({ count: 153 });
    proofOfDelivery.updateMany.mockResolvedValue({ count: 76 });
  });

  it('scrubs the recipient on deliveries and their proofs, in one transaction', async () => {
    expect(await repo.erasePerson('cust-1', '+628111')).toBe(229);

    expect($transaction).toHaveBeenCalledTimes(1);
    // OR on the phone: a delivery created before the customer registered has the number
    // and no id, and that is the row the audit counted.
    const match = { OR: [{ customerId: 'cust-1' }, { recipientPhone: '+628111' }] };
    // The recipient NAME only. Photo, signature and GPS belong to the 365-day retention
    // sweep, which deletes the objects too — racing it here would strand files.
    expect(proofOfDelivery.updateMany).toHaveBeenCalledWith({
      where: { delivery: match },
      data: { recipientName: '' },
    });
    // The street and the pin (P4), only where the delivery is over: a live one still has to
    // arrive, and on a shared number it can be someone else's order on the road.
    expect(delivery.updateMany).toHaveBeenNthCalledWith(1, {
      where: { ...match, status: { in: ['DELIVERED', 'FAILED'] } },
      data: { destinationAddress: '', destinationLat: null, destinationLng: null },
    });
    expect(delivery.updateMany).toHaveBeenNthCalledWith(2, {
      where: match,
      data: { recipientPhone: null, notes: null },
    });
    // Every filter reads recipientPhone, so the statement that clears it runs LAST — with it
    // first, a row made before registration (no customerId) was never matched again.
    expect(proofOfDelivery.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      delivery.updateMany.mock.invocationCallOrder[1],
    );
  });

  it('falls back to the id alone when no phone is known', async () => {
    await repo.erasePerson('cust-1', null);
    expect(delivery.updateMany).toHaveBeenLastCalledWith({
      where: { OR: [{ customerId: 'cust-1' }] },
      data: { recipientPhone: null, notes: null },
    });
  });

  it('exports only the person: their account, and number-only rows from before it', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    Object.assign(delivery, { findMany });
    await expect(repo.listForPerson('cust-1', '+628111')).resolves.toEqual({
      items: [],
      truncated: false,
    });
    // Not every row with the number: a recycled number would hand over someone else's home.
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { OR: [{ customerId: 'cust-1' }, { customerId: null, recipientPhone: '+628111' }] },
        orderBy: { createdAt: 'desc' },
        take: 1001,
      }),
    );
    await repo.listForPerson('cust-1', null);
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { customerId: 'cust-1' } }),
    );
  });
});

describe('DeliveryPrismaRepository assignment under the courier cap', () => {
  const tx = {
    $executeRaw: jest.fn(),
    delivery: {
      count: jest.fn(),
      create: jest.fn(),
      updateMany: jest.fn(),
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
    },
    deliveryStatusHistory: { create: jest.fn() },
  };
  const delivery = { deleteMany: jest.fn(), updateMany: jest.fn() };
  const $transaction = jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx));
  const repo = new DeliveryPrismaRepository({ delivery, $transaction } as unknown as PrismaService);
  const data = {
    orderId: 'o1',
    orderNumber: 'HM-1',
    driverId: 'drv-1',
    depotId: null,
    destinationAddress: 'x',
    destinationLat: null,
    destinationLng: null,
    recipientPhone: null,
    customerId: null,
    items: null,
    codAmount: null,
    notes: null,
    deliveryWindow: null,
  };
  const row = {
    id: 'del-1',
    orderId: 'o1',
    orderNumber: 'HM-1',
    driverId: 'drv-1',
    depotId: null,
    status: 'ASSIGNED',
    destinationAddress: 'x',
    history: [],
    proof: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    assignedAt: new Date(),
  };

  beforeEach(() => jest.clearAllMocks());

  it('takes the per-courier lock, counts, then creates', async () => {
    tx.delivery.count.mockResolvedValue(0);
    tx.delivery.create.mockResolvedValue(row);
    const out = await repo.createIfUnderCap(data, 1);
    expect(out.id).toBe('del-1');
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.delivery.count).toHaveBeenCalled();
  });

  it('refuses at the cap without writing', async () => {
    tx.delivery.count.mockResolvedValue(1);
    await expect(repo.createIfUnderCap(data, 1)).rejects.toBeInstanceOf(DriverBusyError);
    expect(tx.delivery.create).not.toHaveBeenCalled();
  });

  it('re-opens only a RESCHEDULED row, and writes the history entry', async () => {
    tx.delivery.count.mockResolvedValue(0);
    tx.delivery.updateMany.mockResolvedValue({ count: 1 });
    tx.delivery.findUnique.mockResolvedValue({ rescheduleInitiator: 'CUSTOMER' });
    tx.delivery.findUniqueOrThrow.mockResolvedValue(row);
    await repo.reassignIfUnderCap('del-1', 'drv-2', 'staff', 'note', 1);
    expect(tx.delivery.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'del-1', status: 'RESCHEDULED' } }),
    );
    expect(tx.deliveryStatusHistory.create).toHaveBeenCalled();
    const data = tx.delivery.updateMany.mock.calls[0][0].data;
    expect(data.slaStartedAt).toBeInstanceOf(Date); // a customer reschedule restarts the clock
    expect(data.slaAlertedAt).toBeNull(); // and the new attempt is judged afresh
  });

  it.each(['DEPOT', null])('a %s re-open keeps the clock it had', async (initiator) => {
    tx.delivery.count.mockResolvedValue(0);
    tx.delivery.updateMany.mockResolvedValue({ count: 1 });
    tx.delivery.findUnique.mockResolvedValue(initiator ? { rescheduleInitiator: initiator } : null);
    tx.delivery.findUniqueOrThrow.mockResolvedValue(row);
    await repo.reassignIfUnderCap('del-1', 'drv-2', 'staff', 'note', 1);
    expect(tx.delivery.updateMany.mock.calls.at(-1)[0].data).not.toHaveProperty('slaStartedAt');
  });

  it('conflicts when the row is no longer RESCHEDULED', async () => {
    tx.delivery.count.mockResolvedValue(0);
    tx.delivery.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      repo.reassignIfUnderCap('del-1', 'drv-2', 'staff', null, 1),
    ).rejects.toBeInstanceOf(DeliveryAlreadyExistsError);
  });

  it('undoes a fresh assignment by deleting it, a re-opened one by rescheduling it back', async () => {
    await repo.undoAssignment('del-1', null);
    expect(delivery.deleteMany).toHaveBeenCalledWith({
      where: { id: 'del-1', status: 'ASSIGNED' },
    });
    await repo.undoAssignment('del-1', 'drv-0');
    expect(delivery.updateMany).toHaveBeenCalledWith({
      where: { id: 'del-1', status: 'ASSIGNED' },
      data: { status: 'RESCHEDULED', driverId: 'drv-0' },
    });
  });
});
