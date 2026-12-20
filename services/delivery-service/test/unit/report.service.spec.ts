import { randomUUID } from 'node:crypto';

import { ReportService } from '../../src/application/services/report.service';
import { DeliveryRecord } from '../../src/application/ports/delivery.repository';
import { DeliveryStatus } from '../../src/domain/delivery-status';
import {
  FakeRating,
  InMemoryDeliveryRepository,
  InMemorySettlementRepository,
  buildTestConfig,
} from '../support/fakes';
import { SettlementStatus } from '../../src/domain/settlement';

const ASSIGNED = new Date('2026-06-01T00:00:00.000Z');
const at = (min: number): Date => new Date(ASSIGNED.getTime() + min * 60_000);

function seed(repo: InMemoryDeliveryRepository, over: Partial<DeliveryRecord>): void {
  repo.rows.push({
    id: randomUUID(),
    orderId: randomUUID(),
    orderNumber: 'HM-1',
    driverId: randomUUID(),
    depotId: '00000000-0000-4000-8000-0000000000aa',
    status: DeliveryStatus.DELIVERED,
    destinationAddress: 'Jl. Merdeka 10',
    destinationLat: null,
    destinationLng: null,
    recipientPhone: null,
    items: null,
    codAmount: null,
    notes: null,
    deliveryWindow: null,
    estimatedArrivalAt: null,
    lastLat: null,
    lastLng: null,
    lastLocationAt: null,
    assignedAt: ASSIGNED,
    slaStartedAt: null,
    slaThresholdMinutes: null,
    slaOnTime: null,
    pickedUpAt: null,
    startedAt: null,
    deliveredAt: null,
    failedAt: null,
    failureReason: null,
    rescheduledFor: null,
    rescheduleSlot: null,
    rescheduleNote: null,
    proof: null,
    history: [],
    createdAt: ASSIGNED,
    updatedAt: ASSIGNED,
    ...over,
  });
}

describe('ReportService.sla', () => {
  let repo: InMemoryDeliveryRepository;
  let settlements: InMemorySettlementRepository;
  let rating: FakeRating;
  let service: ReportService;

  beforeEach(() => {
    repo = new InMemoryDeliveryRepository();
    settlements = new InMemorySettlementRepository();
    rating = new FakeRating();
    service = new ReportService(repo, settlements, rating, buildTestConfig()); // DELIVERY_SLA_MINUTES=120
  });

  it('keeps the median steady when one delivery took weeks (the mean does not)', async () => {
    seed(repo, { deliveredAt: at(30) });
    seed(repo, { deliveredAt: at(40) });
    seed(repo, { deliveredAt: at(50) });
    seed(repo, { deliveredAt: at(60 * 24 * 30) }); // a delivery closed a month late (stale seed, stuck order)

    const r = await service.sla({});

    expect(r.avgMinutes).toBeGreaterThan(10000);
    expect(r.medianMinutes).toBe(45); // between 40 and 50
  });

  it('counts on-time (incl. boundary) vs breached, averages minutes, and counts failures', async () => {
    seed(repo, { deliveredAt: at(60) }); // on time
    seed(repo, { deliveredAt: at(120) }); // on time (== threshold)
    seed(repo, { deliveredAt: at(181) }); // breached
    seed(repo, { status: DeliveryStatus.FAILED, failedAt: at(300) });
    seed(repo, { status: DeliveryStatus.FAILED, failedAt: at(360) });

    const r = await service.sla({});

    expect(r.thresholdMinutes).toBe(120);
    expect(r.totalDelivered).toBe(3);
    expect(r.onTime).toBe(2);
    expect(r.breached).toBe(1);
    expect(r.slaRate).toBeCloseTo(2 / 3, 5);
    expect(r.avgMinutes).toBe(120.3); // (60+120+181)/3 = 120.333 -> 120.3
    expect(r.medianMinutes).toBe(120); // middle of 60 / 120 / 181
    expect(r.failedCount).toBe(2);
  });

  it('filters delivered/failed by the range on their own timestamps', async () => {
    seed(repo, { deliveredAt: at(60) }); // 2026-06-01, in range
    seed(repo, { deliveredAt: new Date('2026-07-01T00:00:00.000Z') }); // out of range
    seed(repo, { status: DeliveryStatus.FAILED, failedAt: at(120) }); // in range

    const r = await service.sla({
      from: new Date('2026-06-01T00:00:00.000Z'),
      to: new Date('2026-06-02T00:00:00.000Z'),
    });

    expect(r.from).toBe('2026-06-01T00:00:00.000Z');
    expect(r.to).toBe('2026-06-02T00:00:00.000Z');
    expect(r.totalDelivered).toBe(1);
    expect(r.failedCount).toBe(1);
  });

  it('honours an explicit thresholdMinutes over the configured default', async () => {
    seed(repo, { deliveredAt: at(90) });

    const r = await service.sla({}, 60);

    expect(r.thresholdMinutes).toBe(60);
    expect(r.onTime).toBe(0);
    expect(r.breached).toBe(1);
  });

  it('scopes to depotIds when given, excluding other and null-depot deliveries', async () => {
    const depotA = randomUUID();
    const depotB = randomUUID();
    seed(repo, { depotId: depotA, deliveredAt: at(60) }); // in scope, on time
    seed(repo, { depotId: depotA, deliveredAt: at(181) }); // in scope, breached
    seed(repo, { depotId: depotB, deliveredAt: at(60) }); // other depot
    seed(repo, { depotId: null, deliveredAt: at(60) }); // legacy, unattributed
    seed(repo, { depotId: depotA, status: DeliveryStatus.FAILED, failedAt: at(300) });
    seed(repo, { depotId: depotB, status: DeliveryStatus.FAILED, failedAt: at(300) });

    const r = await service.sla({}, undefined, [depotA]);

    expect(r.totalDelivered).toBe(2);
    expect(r.onTime).toBe(1);
    expect(r.breached).toBe(1);
    expect(r.failedCount).toBe(1);
  });

  it('returns slaRate null (never 0%) and avgMinutes null for an empty set', async () => {
    const r = await service.sla({});

    expect(r.totalDelivered).toBe(0);
    expect(r.slaRate).toBeNull();
    expect(r.avgMinutes).toBeNull();
    expect(r.medianMinutes).toBeNull();
    expect(r.failedCount).toBe(0);
  });

  it('network total equals the sum of the depot rows; depot-less deliveries leave it', async () => {
    const depotA = randomUUID();
    const depotB = randomUUID();
    seed(repo, { depotId: depotA, deliveredAt: at(60) });
    seed(repo, { depotId: depotA, deliveredAt: at(181) });
    seed(repo, { depotId: depotB, deliveredAt: at(60) });
    seed(repo, { depotId: null, deliveredAt: at(60) });

    const total = await service.sla({});
    const byDepot = await service.slaByDepot({});

    expect(total.totalDelivered).toBe(byDepot.depots.reduce((n, d) => n + d.totalDelivered, 0));
    expect(total.onTime).toBe(byDepot.depots.reduce((n, d) => n + d.onTime, 0));
    expect(total.totalDelivered).toBe(3);
  });

  it('groups SLA per depot, excluding null-depot deliveries', async () => {
    const depotA = randomUUID();
    const depotB = randomUUID();
    seed(repo, { depotId: depotA, deliveredAt: at(60) }); // A on time
    seed(repo, { depotId: depotA, deliveredAt: at(181) }); // A breached
    seed(repo, { depotId: depotB, deliveredAt: at(60) }); // B on time
    seed(repo, { depotId: null, deliveredAt: at(60) }); // unattributed → excluded

    const r = await service.slaByDepot({});

    expect(r.thresholdMinutes).toBe(120);
    expect(r.depots).toHaveLength(2);
    const a = r.depots.find((d) => d.depotId === depotA)!;
    expect(a).toMatchObject({ totalDelivered: 2, onTime: 1, breached: 1 });
    expect(a.slaRate).toBeCloseTo(0.5, 5);
    expect(a.avgMinutes).toBe(120.5); // (60+181)/2
    const b = r.depots.find((d) => d.depotId === depotB)!;
    expect(b).toMatchObject({ totalDelivered: 1, onTime: 1, breached: 0, slaRate: 1 });
  });

  it('reports depot courier delivery metrics and verified settlement operators', async () => {
    const depotId = randomUUID();
    const driverId = randomUUID();
    const operatorId = randomUUID();
    const from = new Date('2026-06-01T00:00:00.000Z');
    const to = new Date('2026-07-01T00:00:00.000Z');

    seed(repo, { depotId, driverId, orderId: 'order-on-time', deliveredAt: at(60) });
    seed(repo, { depotId, driverId, orderId: 'order-late', deliveredAt: at(181) });
    seed(repo, { depotId, driverId, status: DeliveryStatus.FAILED, failedAt: at(240) });
    seed(repo, {
      depotId: randomUUID(),
      driverId,
      orderId: 'other-depot',
      deliveredAt: at(30),
    });
    rating.ratings.set('order-on-time', 5);
    rating.ratings.set('order-late', 4);

    const settlementBase = {
      shiftId: randomUUID(),
      driverId,
      depotId,
      status: SettlementStatus.VERIFIED,
      orderIds: [],
      expectedAmount: 100_000,
      depositedAmount: 95_000,
      chargedToDriver: false,
      note: null,
      chargeRequestedBy: null,
      chargeRequestedAt: null,
      verifiedBy: operatorId,
      verifiedAt: at(300),
      createdAt: at(300),
      updatedAt: at(300),
    };
    settlements.rows.push(
      { ...settlementBase, id: randomUUID(), variance: -5_000 },
      { ...settlementBase, id: randomUUID(), shiftId: randomUUID(), variance: 2_000 },
      {
        ...settlementBase,
        id: randomUUID(),
        shiftId: randomUUID(),
        status: SettlementStatus.DISPUTED,
        variance: 99_000,
      },
    );

    const result = await service.depotTeam(depotId, from, to);

    expect(result).toEqual({
      from: from.toISOString(),
      to: to.toISOString(),
      couriers: [
        { driverId, courierName: null, delivered: 2, onTimeRate: 0.5, failed: 1, rating: 4.5 },
      ],
      operators: [{ operatorId, operatorName: null, verifiedSettlements: 2, varianceIdr: 7_000 }],
    });
    expect(rating.calls).toEqual([['order-on-time', 'order-late']]);
  });

  describe('names on the team report', () => {
    const depotId = randomUUID();
    const driverId = randomUUID();
    const operatorId = randomUUID();
    const from = new Date('2026-06-01T00:00:00.000Z');
    const to = new Date('2026-07-01T00:00:00.000Z');

    function seedTeam(): void {
      seed(repo, { depotId, driverId, orderId: 'order-1', deliveredAt: at(60) });
      settlements.rows.push({
        id: randomUUID(),
        shiftId: randomUUID(),
        driverId,
        depotId,
        status: SettlementStatus.VERIFIED,
        orderIds: [],
        expectedAmount: 100_000,
        depositedAmount: 100_000,
        variance: 0,
        chargedToDriver: false,
        note: null,
        chargeRequestedBy: null,
        chargeRequestedAt: null,
        verifiedBy: operatorId,
        verifiedAt: at(300),
        createdAt: at(300),
        updatedAt: at(300),
      });
    }

    it('puts the courier and the verifying operator name on their rows', async () => {
      seedTeam();
      const resolver = jest.fn().mockResolvedValue(
        new Map([
          [driverId, 'Kurir Fiktif'],
          [operatorId, 'Kasir Fiktif'],
        ]),
      );
      const named = new ReportService(repo, settlements, rating, buildTestConfig(), resolver);

      const r = await named.depotTeam(depotId, from, to);

      expect(r.couriers[0].courierName).toBe('Kurir Fiktif');
      expect(r.operators[0].operatorName).toBe('Kasir Fiktif');
      // One lookup for both groups, so the page costs one auth-service call.
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(new Set(resolver.mock.calls[0][0])).toEqual(new Set([driverId, operatorId]));
    });

    it('leaves a name null when auth-service does not know the account', async () => {
      seedTeam();
      const named = new ReportService(
        repo,
        settlements,
        rating,
        buildTestConfig(),
        jest.fn().mockResolvedValue(new Map([[operatorId, 'Kasir Fiktif']])),
      );

      const r = await named.depotTeam(depotId, from, to);

      expect(r.couriers[0].courierName).toBeNull();
      expect(r.operators[0].operatorName).toBe('Kasir Fiktif');
    });

    it('still returns the report, with null names, when the resolver fails', async () => {
      seedTeam();
      const named = new ReportService(
        repo,
        settlements,
        rating,
        buildTestConfig(),
        jest.fn().mockRejectedValue(new Error('auth-service is down')),
      );

      const r = await named.depotTeam(depotId, from, to);

      expect(r.couriers[0]).toMatchObject({ driverId, courierName: null, delivered: 1 });
      expect(r.operators[0]).toMatchObject({ operatorId, operatorName: null });
    });

    it('never sends a value that is not an account id to auth-service', async () => {
      seed(repo, { depotId, driverId: 'not-a-uuid', deliveredAt: at(60) });
      const resolver = jest.fn().mockResolvedValue(new Map());
      const named = new ReportService(repo, settlements, rating, buildTestConfig(), resolver);

      const r = await named.depotTeam(depotId, from, to);

      expect(resolver).not.toHaveBeenCalled();
      expect(r.couriers[0].courierName).toBeNull();
    });
  });
});
