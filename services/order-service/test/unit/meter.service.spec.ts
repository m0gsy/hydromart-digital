import { OrderConfigService } from '../../src/config/order-config.service';
import { MeterService } from '../../src/application/services/meter.service';
import {
  MeterCorrectionReasonRequiredError,
  MeterReadingBackwardsError,
  MeterReadingNotOpenedError,
} from '../../src/domain/errors';
import { AccountNamesPort } from '../../src/application/ports/account-names.port';
import { DepotDirectoryPort } from '../../src/application/ports/depot-directory.port';
import { MeterReading } from '../../src/domain/meter-reading';
import {
  MeterReadingRepository,
  UpsertMeterReadingData,
} from '../../src/application/ports/meter-reading.repository';
import { NotificationPort } from '../../src/application/ports/notification.port';
import { OrderRecord, OrderRepository } from '../../src/application/ports/order.repository';
import { OrderStatus } from '../../src/domain/order-status';

const DEPOT = 'd1';
const DATE = '2026-08-02';

class FakeMeterRepo implements MeterReadingRepository {
  rows = new Map<string, MeterReading>();
  alerted: string[] = [];

  seed(over: Partial<MeterReading> = {}): MeterReading {
    const row: MeterReading = {
      depotId: DEPOT,
      date: DATE,
      // CA-2-53: the version a form edits against.
      updatedAt: new Date('2026-09-09T00:00:00.000Z'),
      openingM3: 1000,
      closingM3: null,
      sourceOpeningM3: null,
      sourceClosingM3: null,
      openingTankPct: null,
      closingTankPct: null,
      openedBy: 'staff-1',
      openedAt: new Date('2026-08-02T01:00:00.000Z'),
      closedBy: null,
      closedAt: null,
      alertedAt: null,
      note: null,
      correctedAt: null,
      correctedBy: null,
      correctionReason: null,
      ...over,
    };
    this.rows.set(`${row.depotId}|${row.date}`, row);
    return row;
  }

  async upsertForDate(data: UpsertMeterReadingData): Promise<MeterReading | null> {
    const key = `${data.depotId}|${data.date}`;
    const existing = this.rows.get(key);
    if (!existing) {
      if (data.openingM3 === undefined) return null;
      return this.seed({
        openingM3: data.openingM3,
        closingM3: data.closingM3 ?? null,
        sourceOpeningM3: data.sourceOpeningM3 ?? null,
        sourceClosingM3: data.sourceClosingM3 ?? null,
        openingTankPct: data.openingTankPct ?? null,
        closingTankPct: data.closingTankPct ?? null,
        openedBy: data.actorId,
        note: data.note ?? null,
        // Models the repository: a previous day's correction stamps who, when and why.
        ...(data.correctionReason !== undefined
          ? { correctedAt: new Date(), correctedBy: data.actorId, correctionReason: data.correctionReason }
          : {}),
      });
    }
    const merged: MeterReading = {
      ...existing,
      ...(data.openingM3 !== undefined ? { openingM3: data.openingM3 } : {}),
      ...(data.closingM3 !== undefined ? { closingM3: data.closingM3 } : {}),
      ...(data.sourceOpeningM3 !== undefined ? { sourceOpeningM3: data.sourceOpeningM3 } : {}),
      ...(data.sourceClosingM3 !== undefined ? { sourceClosingM3: data.sourceClosingM3 } : {}),
      ...(data.openingTankPct !== undefined ? { openingTankPct: data.openingTankPct } : {}),
      ...(data.closingTankPct !== undefined ? { closingTankPct: data.closingTankPct } : {}),
      ...(data.note !== undefined ? { note: data.note } : {}),
      ...(data.correctionReason !== undefined
        ? { correctedAt: new Date(), correctedBy: data.actorId, correctionReason: data.correctionReason }
        : {}),
      // CA-2-53: the stored row moves on every write, so a second save cannot reuse the
      // version the first one read.
      updatedAt: new Date(existing.updatedAt.getTime() + 1000),
    };
    this.rows.set(key, merged);
    return merged;
  }

  async findForDate(depotId: string, date: string): Promise<MeterReading | null> {
    return this.rows.get(`${depotId}|${date}`) ?? null;
  }

  async listForRange(depotId: string, from: string, to: string): Promise<MeterReading[]> {
    return [...this.rows.values()]
      .filter((r) => r.depotId === depotId && r.date >= from && r.date <= to)
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  async depotIdsWithReadings(from: string, to: string, limit: number): Promise<string[]> {
    const ids = new Set(
      [...this.rows.values()].filter((r) => r.date >= from && r.date <= to).map((r) => r.depotId),
    );
    return [...ids].sort().slice(0, limit);
  }

  async markAlerted(depotId: string, date: string): Promise<void> {
    this.alerted.push(`${depotId}|${date}`);
    const key = `${depotId}|${date}`;
    const row = this.rows.get(key);
    if (row) this.rows.set(key, { ...row, alertedAt: new Date() });
  }
}

class SpyNotification implements NotificationPort {
  calls: { event: string; phone: string; vars: Record<string, string>; depotId?: string | null }[] =
    [];
  throwOnNotify = false;

  async notify(
    event: string,
    phone: string,
    vars: Record<string, string>,
    _customerId: string | null,
    _authorization: string,
    depotId?: string | null,
  ): Promise<boolean> {
    if (this.throwOnNotify) throw new Error('crm down');
    this.calls.push({ event, phone, vars, depotId });
    return true;
  }
  canNotify(): boolean {
    return true;
  }
}

function order(over: Partial<OrderRecord> = {}): OrderRecord {
  return {
    status: OrderStatus.DELIVERED,
    createdAt: new Date(`${DATE}T08:00:00.000Z`),
    total: 2600000,
    items: [
      { quantity: 120, volumeMl: 19000, isGallon: true, lineTotal: 2400000 },
      { quantity: 10, volumeMl: 15000, isGallon: true, lineTotal: 200000 },
    ],
    ...over,
  } as unknown as OrderRecord;
}

function build(
  opts: {
    orders?: OrderRecord[];
    alertPhone?: string;
    toleranceLiters?: number;
    tankCapacityLiters?: number;
    accountNames?: AccountNamesPort;
    depotDirectory?: DepotDirectoryPort;
  } = {},
): {
  service: MeterService;
  repo: FakeMeterRepo;
  notifications: SpyNotification;
  orders: { ordersForDepot: jest.Mock };
} {
  const repo = new FakeMeterRepo();
  const notifications = new SpyNotification();
  const orders = { ordersForDepot: jest.fn(async () => opts.orders ?? [order()]) };
  const config = {
    meterReferenceVolumeMl: () => 19000,
    meterVarianceToleranceLiters: () => opts.toleranceLiters ?? 200,
    meterTankCapacityLiters: () => opts.tankCapacityLiters ?? 0,
    alertPhone: opts.alertPhone ?? '+628123',
    businessTimeZone: 'Asia/Jakarta',
  } as unknown as OrderConfigService;
  return {
    service: new MeterService(
      repo,
      orders as unknown as OrderRepository,
      notifications,
      config,
      opts.depotDirectory,
      opts.accountNames,
    ),
    repo,
    notifications,
    orders,
  };
}

/** CA-2-53: the version `repo.seed()` stamps its row with — what a second save must name. */
const SEEDED_AT = '2026-09-09T00:00:00.000Z';

describe('MeterService.save', () => {
  // Owner decision 2026-11-20: a save for a day before today is a correction. These scenarios
  // work on DATE as "today", so the clock says so (Date only; timers stay real).
  beforeEach(() => {
    jest.useFakeTimers({
      now: new Date(`${DATE}T05:00:00.000Z`),
      doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'clearImmediate', 'queueMicrotask'],
    });
  });
  afterEach(() => jest.useRealTimers());
  it('records the opening reading in the morning and reports the day as not comparable', async () => {
    const { service } = build();
    const result = await service.save({
      depotId: DEPOT,
      date: DATE,
      actorId: 'staff-1',
      authorization: 'Bearer t',
      openingM3: 1000,
    });
    expect(result.meterLiters).toBeNull();
    expect(result.soldLiters).toBe(2430);
  });

  it('accepts a closing-only evening write against the morning row', async () => {
    const { service, repo } = build();
    repo.seed({ openingM3: 1000 });
    const result = await service.save(
      {
        depotId: DEPOT,
        date: DATE,
        actorId: 'staff-2',
        authorization: 'Bearer t',
        closingM3: 1002.6,
      },
      SEEDED_AT,
    );
    expect(result.meterLiters).toBe(2600);
    expect(result.varianceLiters).toBe(170);
  });

  it('rejects a closing reading below the opening one', async () => {
    const { service, repo } = build();
    repo.seed({ openingM3: 1000 });
    await expect(
      service.save(
        {
          depotId: DEPOT,
          date: DATE,
          actorId: 'staff-2',
          authorization: '',
          closingM3: 999,
        },
        SEEDED_AT,
      ),
    ).rejects.toBeInstanceOf(MeterReadingBackwardsError);
  });

  it('rejects a raw-water pair that runs backwards', async () => {
    const { service } = build();
    await expect(
      service.save(
        {
          depotId: DEPOT,
          date: DATE,
          actorId: 'staff-1',
          authorization: '',
          openingM3: 1000,
          sourceOpeningM3: 500,
          sourceClosingM3: 499,
        },
        SEEDED_AT,
      ),
    ).rejects.toBeInstanceOf(MeterReadingBackwardsError);
  });

  it('refuses a closing-only write for a day that was never opened', async () => {
    const { service } = build();
    await expect(
      service.save(
        {
          depotId: DEPOT,
          date: DATE,
          actorId: 'staff-2',
          authorization: '',
          closingM3: 1002,
        },
        SEEDED_AT,
      ),
    ).rejects.toBeInstanceOf(MeterReadingNotOpenedError);
  });

  it('surfaces a repository that cannot open the day as the same domain error', async () => {
    const { service, repo } = build();
    repo.seed({ openingM3: 1000 });
    jest.spyOn(repo, 'upsertForDate').mockResolvedValueOnce(null);
    await expect(
      service.save(
        {
          depotId: DEPOT,
          date: DATE,
          actorId: 'staff-2',
          authorization: '',
          closingM3: 1002,
        },
        SEEDED_AT,
      ),
    ).rejects.toBeInstanceOf(MeterReadingNotOpenedError);
  });

  it('validates the merged row, not the patch, so an old opening still guards', async () => {
    const { service, repo } = build();
    repo.seed({ openingM3: 1000, closingM3: 1005 });
    // Lowering only the opening must still be checked against the stored closing.
    await expect(
      service.save(
        {
          depotId: DEPOT,
          date: DATE,
          actorId: 'staff-1',
          authorization: '',
          openingM3: 1006,
        },
        SEEDED_AT,
      ),
    ).rejects.toBeInstanceOf(MeterReadingBackwardsError);
  });

  it('stores the raw-water pair so RO recovery can be reported', async () => {
    const { service, repo } = build();
    const result = await service.save({
      depotId: DEPOT,
      date: DATE,
      actorId: 'staff-1',
      authorization: '',
      openingM3: 1000,
      closingM3: 1002.6,
      sourceOpeningM3: 500,
      sourceClosingM3: 504,
    });
    expect(await repo.findForDate(DEPOT, DATE)).toMatchObject({
      sourceOpeningM3: 500,
      sourceClosingM3: 504,
    });
    expect(result.roYieldPct).toBe(65); // 2600 L treated out of 4000 L raw
  });

  it('stores the tank level percentages', async () => {
    const { service, repo } = build();
    await service.save({
      depotId: DEPOT,
      date: DATE,
      actorId: 'staff-1',
      authorization: '',
      openingM3: 1000,
      openingTankPct: 80,
      closingTankPct: 65,
    });
    expect(await repo.findForDate(DEPOT, DATE)).toMatchObject({
      openingTankPct: 80,
      closingTankPct: 65,
    });
  });

  it('stores an optional note', async () => {
    const { service, repo } = build();
    await service.save({
      depotId: DEPOT,
      date: DATE,
      actorId: 'staff-1',
      authorization: '',
      openingM3: 1000,
      note: 'meter berembun',
    });
    expect((await repo.findForDate(DEPOT, DATE))?.note).toBe('meter berembun');
  });
});

describe('MeterService variance alert', () => {
  // Owner decision 2026-11-20: a save for a day before today is a correction. These scenarios
  // work on DATE as "today", so the clock says so (Date only; timers stay real).
  beforeEach(() => {
    jest.useFakeTimers({
      now: new Date(`${DATE}T05:00:00.000Z`),
      doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'clearImmediate', 'queueMicrotask'],
    });
  });
  afterEach(() => jest.useRealTimers());
  const wideGap = { openingM3: 1000, closingM3: 1010 }; // 10_000 L out vs 2_430 L sold

  it('fires once when the gap crosses the tolerance', async () => {
    const { service, repo, notifications } = build();
    repo.seed({ openingM3: wideGap.openingM3 });
    await service.save(
      {
        depotId: DEPOT,
        date: DATE,
        actorId: 'staff-2',
        authorization: 'Bearer t',
        closingM3: wideGap.closingM3,
      },
      SEEDED_AT,
    );
    expect(notifications.calls).toHaveLength(1);
    expect(notifications.calls[0].event).toBe('METER_VARIANCE');
    expect(notifications.calls[0].vars.variance).toBe('7570');
    // No directory wired: words, never the depot id; the day in words, never "2026-08-02".
    expect(notifications.calls[0].vars.depot).toBe('(nama depot tidak terbaca)');
    expect(notifications.calls[0].vars.date).toBe('2 Agustus 2026');
    // Addressed to the depot, so crm can push it to that depot's staff.
    expect(notifications.calls[0].depotId).toBe(DEPOT);
    expect(repo.alerted).toEqual([`${DEPOT}|${DATE}`]);
  });

  it('names the depot in the alert', async () => {
    const depotDirectory = {
      listContacts: jest.fn(async () => [{ id: DEPOT, name: 'Galaksi' }]),
    } as unknown as DepotDirectoryPort;
    const { service, repo, notifications } = build({ depotDirectory });
    repo.seed({ openingM3: wideGap.openingM3 });
    await service.save(
      { depotId: DEPOT, date: DATE, actorId: 'staff-2', authorization: '', closingM3: wideGap.closingM3 },
      SEEDED_AT,
    );
    expect(notifications.calls[0].vars.depot).toBe('Galaksi');
  });

  it('does not fire again when the operator corrects a typo and saves once more', async () => {
    const { service, repo, notifications } = build();
    repo.seed({ openingM3: wideGap.openingM3 });
    await service.save(
      {
        depotId: DEPOT,
        date: DATE,
        actorId: 'staff-2',
        authorization: '',
        closingM3: wideGap.closingM3,
      },
      SEEDED_AT,
    );
    // The operator re-reads the day before correcting the typo, so they hold the version
    // their own first save produced.
    const afterFirst = await repo.findForDate(DEPOT, DATE);
    await service.save(
      {
        depotId: DEPOT,
        date: DATE,
        actorId: 'staff-2',
        authorization: '',
        closingM3: 1011,
      },
      afterFirst!.updatedAt.toISOString(),
    );
    expect(notifications.calls).toHaveLength(1);
  });

  it('stays quiet inside the tolerance', async () => {
    const { service, repo, notifications } = build();
    repo.seed({ openingM3: 1000 });
    await service.save(
      {
        depotId: DEPOT,
        date: DATE,
        actorId: 'staff-2',
        authorization: '',
        closingM3: 1002.6, // 170 L gap, tolerance 200
      },
      SEEDED_AT,
    );
    expect(notifications.calls).toHaveLength(0);
  });

  it('skips delivery when no ops number is configured', async () => {
    const { service, repo, notifications } = build({ alertPhone: '' });
    repo.seed({ openingM3: wideGap.openingM3 });
    await service.save(
      {
        depotId: DEPOT,
        date: DATE,
        actorId: 'staff-2',
        authorization: '',
        closingM3: wideGap.closingM3,
      },
      SEEDED_AT,
    );
    expect(notifications.calls).toHaveLength(0);
    expect(repo.alerted).toHaveLength(0);
  });

  it('never rejects the reading because the alert could not be delivered', async () => {
    const { service, repo, notifications } = build();
    notifications.throwOnNotify = true;
    repo.seed({ openingM3: wideGap.openingM3 });
    const result = await service.save(
      {
        depotId: DEPOT,
        date: DATE,
        actorId: 'staff-2',
        authorization: '',
        closingM3: wideGap.closingM3,
      },
      SEEDED_AT,
    );
    expect(result.meterLiters).toBe(10000);
    // Not marked alerted, so a later save can retry the delivery.
    expect(repo.alerted).toHaveLength(0);
  });
});

/*
 * Owner decision 2026-11-20: a previous day may be corrected, but only with a reason, and the
 * day then says who corrected it, when and why.
 */
describe('MeterService · correcting a previous day', () => {
  const TODAY = '2026-08-03'; // DATE is yesterday
  // Owner decision 2026-11-20: a save for a day before today is a correction. These scenarios
  // work on TODAY as "today", so the clock says so (Date only; timers stay real).
  beforeEach(() => {
    jest.useFakeTimers({
      now: new Date(`${TODAY}T05:00:00.000Z`),
      doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'clearImmediate', 'queueMicrotask'],
    });
  });
  afterEach(() => jest.useRealTimers());

  const names: AccountNamesPort = { nameOf: jest.fn(async (id: string) => (id === 'hq-1' ? 'Budi HQ' : null)) };
  const correct = (service: MeterService, reason?: string) =>
    service.save(
      { depotId: DEPOT, date: DATE, actorId: 'hq-1', authorization: 'Bearer t', closingM3: 1003, correctionReason: reason },
      SEEDED_AT,
    );

  it('refuses a previous day without a reason, or with one too short to say anything', async () => {
    const { service, repo } = build({ accountNames: names });
    repo.seed({ openingM3: 1000 });
    await expect(correct(service)).rejects.toBeInstanceOf(MeterCorrectionReasonRequiredError);
    await expect(correct(service, '  ab  ')).rejects.toBeInstanceOf(MeterCorrectionReasonRequiredError);
    expect(repo.rows.get(`${DEPOT}|${DATE}`)?.closingM3).toBeNull();
  });

  it('records who corrected it, when and why, and names them', async () => {
    const { service, repo } = build({ accountNames: names });
    repo.seed({ openingM3: 1000 });
    const result = await correct(service, '  angka sore salah ketik  ');
    expect(result.reading).toMatchObject({
      closingM3: 1003,
      correctedBy: 'hq-1',
      correctionReason: 'angka sore salah ketik',
    });
    expect(result.reading?.correctedAt).toBeInstanceOf(Date);
    expect(result.correctedByName).toBe('Budi HQ');
  });

  it("does not mark today's own saves, and names nobody without a directory", async () => {
    const { service } = build();
    const result = await service.save({
      depotId: DEPOT,
      date: TODAY,
      actorId: 'staff-1',
      authorization: 'Bearer t',
      openingM3: 1000,
    });
    expect(result.reading?.correctedAt).toBeNull();
    expect(result.correctedByName).toBeNull();
  });
});

describe('MeterService reads', () => {
  afterEach(() => jest.useRealTimers());
  it('reconciles a stored day without writing to it', async () => {
    const { service, repo } = build();
    repo.seed({ openingM3: 1000, closingM3: 1002.6 });
    const result = await service.reconcile(DEPOT, DATE);
    expect(result.varianceLiters).toBe(170);
  });

  it('reports an unrecorded day as empty rather than failing', async () => {
    const { service } = build();
    const result = await service.reconcile(DEPOT, DATE);
    expect(result.reading).toBeNull();
    expect(result.meterLiters).toBeNull();
  });

  it('excludes cancelled orders from the sales side', async () => {
    const { service, repo } = build({
      orders: [order(), order({ status: OrderStatus.CANCELLED, total: 999999 })],
    });
    repo.seed({ openingM3: 1000, closingM3: 1002.6 });
    const result = await service.reconcile(DEPOT, DATE);
    expect(result.soldLiters).toBe(2430);
    expect(result.revenueIdr).toBe(2600000);
  });

  // ORD-19: the meter reconciliation filtered CANCELLED only, so a VOIDED order (a sale that was
  // reversed) still counted as sold litres and revenue, while the reports already excluded it.
  it('ORD-19: excludes voided orders from the sales side too', async () => {
    const { service, repo } = build({
      orders: [order(), order({ status: OrderStatus.VOIDED, total: 999999 })],
    });
    repo.seed({ openingM3: 1000, closingM3: 1002.6 });
    const result = await service.reconcile(DEPOT, DATE);
    expect(result.soldLiters).toBe(2430);
    expect(result.revenueIdr).toBe(2600000);
  });

  it('counts litres from orders that are not delivered yet, but not their gallons as delivered', async () => {
    const { service, repo } = build({ orders: [order({ status: OrderStatus.PREPARING })] });
    repo.seed({ openingM3: 1000, closingM3: 1002.6 });
    const result = await service.reconcile(DEPOT, DATE);
    expect(result.soldLiters).toBe(2430);
    expect(result.gallonsDelivered).toBe(0);
    // Decision 27-A: the rupiah is priced at the average per galon SOLD that day (2.6M / 130),
    // so a day of undelivered orders no longer inflates it or blanks it.
    expect(result.gallonsSold).toBe(130);
    expect(result.gallonSalesIdr).toBe(2600000);
    expect(result.varianceIdr).toBe(179000);
  });

  it('27-A: prices the variance at the average gallon price, not at all revenue over delivered gallons', async () => {
    const { service, repo } = build({
      orders: [
        order({
          total: 5000000, // a big order that is mostly not water
          items: [
            { quantity: 100, volumeMl: 19000, isGallon: true, lineTotal: 2000000 },
            { quantity: 1, volumeMl: null, isGallon: false, lineTotal: 3000000 },
          ] as never,
        }),
      ],
    });
    repo.seed({ openingM3: 1000, closingM3: 1002.1 }); // 2100 L out, 1900 L sold: 200 L = 10.53 gal
    const result = await service.reconcile(DEPOT, DATE);
    expect(result.varianceGallons).toBe(10.53);
    expect(result.varianceIdr).toBe(Math.round(10.53 * 20000)); // 20 000 a galon, not 50 000
  });

  it('27-A: the gallon price is net of the order discount (a line total is price x quantity, before it)', async () => {
    const { service, repo } = build({ orders: [order({ subtotal: 2600000, discount: 260000 } as never)] });
    repo.seed({ openingM3: 1000, closingM3: 1002.6 });
    const result = await service.reconcile(DEPOT, DATE);
    expect(result.gallonSalesIdr).toBe(2340000);
    expect(result.varianceIdr).toBe(Math.round(8.95 * 18000));
  });

  it('history rows carry the raw-water litres (source meter), null without both readings', async () => {
    const { service, repo } = build();
    repo.seed({ date: '2026-08-02', openingM3: 1000, closingM3: 1002.5, sourceOpeningM3: 500, sourceClosingM3: 503.125 });
    repo.seed({ date: '2026-08-03', openingM3: 1002.5, closingM3: 1005 });
    repo.seed({ date: '2026-08-04', openingM3: 1005, closingM3: 1007, sourceOpeningM3: 503 });
    const rows = await service.history(DEPOT, '2026-08-02', '2026-08-04');
    expect(rows.map((r) => r.sourceLiters)).toEqual([3125, null, null]);
    expect(rows[0].roYieldPct).toBe(80);
  });

  it('27-A: no gallon sold that day means no price: null, never 0', async () => {
    const { service, repo } = build({
      orders: [order({ items: [{ quantity: 4, volumeMl: 1000, isGallon: false, lineTotal: 40000 }] as never })],
    });
    repo.seed({ openingM3: 1000, closingM3: 1001 });
    expect((await service.reconcile(DEPOT, DATE)).varianceIdr).toBeNull();
  });

  // C2: a meter reading is taken by depot staff on a LOCAL day, so the sales it is compared
  // against must be the same local day. Bucketing on UTC pushed every order between
  // midnight and 07:00 WIB onto the day before — the meter says water left the tank today,
  // the sales say it was sold yesterday, and the variance alert fires at both ends.
  it('buckets sales by the LOCAL day the meter was read on', async () => {
    const { service, repo, orders } = build({
      orders: [
        // 07:30 WIB on 2 Aug — 00:30 UTC, so UTC bucketing files it under 2 Aug anyway.
        order({ createdAt: new Date('2026-08-01T23:00:00.000Z') }), // 06:00 WIB, 2 Aug
        order({ createdAt: new Date('2026-08-02T03:00:00.000Z') }), // 10:00 WIB, 2 Aug
      ],
    });
    repo.seed({ date: '2026-08-02', openingM3: 1000, closingM3: 1002.5 });
    const rows = await service.history(DEPOT, '2026-08-02', '2026-08-02');
    expect(rows).toHaveLength(1);
    // Both sales belong to 2 August in WIB. On UTC the first one lands on 1 August and
    // this row would only see one of them.
    expect(rows[0].soldLiters).toBe(4860); // 2 orders × 2.430 L; on UTC only one is seen
    // …and the window read from the database is the local day, not the UTC one.
    expect(orders.ordersForDepot).toHaveBeenCalledWith(DEPOT, {
      from: new Date('2026-08-01T17:00:00.000Z'),
      to: new Date('2026-08-02T17:00:00.000Z'),
    });
  });

  it('returns one history row per recorded day, oldest first', async () => {
    const { service, repo, orders } = build({
      orders: [
        order({ createdAt: new Date('2026-08-01T08:00:00.000Z') }),
        order({ createdAt: new Date('2026-08-02T08:00:00.000Z') }),
      ],
    });
    repo.seed({ date: '2026-08-01', openingM3: 1000, closingM3: 1002.5 });
    repo.seed({ date: '2026-08-02', openingM3: 1002.5, closingM3: 1005 });
    const rows = await service.history(DEPOT, '2026-08-01', '2026-08-02');
    expect(rows.map((r) => r.day)).toEqual(['2026-08-01', '2026-08-02']);
    expect(rows[0].meterLiters).toBe(2500);
    expect(rows[0].varianceLiters).toBe(70);
    // 27-A: each history day carries its rupiah, at that day's own average gallon price (20 000).
    expect(rows[0].varianceIdr).toBe(Math.round(rows[0].varianceGallons! * 20000));
    expect(rows[1].varianceIdr).not.toBeNull();
    // The whole window is read once and bucketed — not once per day on the chart (H-48).
    expect(orders.ordersForDepot).toHaveBeenCalledTimes(1);
    // C2: the window is the LOCAL span of those two days — 01 Aug 00:00 WIB is
    // 31 Jul 17:00 UTC — not the UTC span that used to be read.
    expect(orders.ordersForDepot).toHaveBeenCalledWith(DEPOT, {
      from: new Date('2026-07-31T17:00:00.000Z'),
      to: new Date('2026-08-02T17:00:00.000Z'),
    });
  });

  it('sums every order that falls on the same day into that day s row', async () => {
    const { service, repo } = build({
      // Both in WIB on 1 August: 15:00 and 21:00. The second one used to be written as
      // 17:30 UTC — which is 00:30 WIB on the SECOND of August, so under the local-day
      // bucketing this test's own premise no longer held (C2).
      orders: [
        order({ createdAt: new Date('2026-08-01T08:00:00.000Z') }),
        order({ createdAt: new Date('2026-08-01T14:00:00.000Z') }),
      ],
    });
    repo.seed({ date: '2026-08-01', openingM3: 1000, closingM3: 1002.5 });
    const rows = await service.history(DEPOT, '2026-08-01', '2026-08-01');
    expect(rows[0].soldLiters).toBe(4860);
  });

  it('gives a day with no orders in the window a zero sales side', async () => {
    const { service, repo } = build({
      orders: [order({ createdAt: new Date('2026-08-01T08:00:00.000Z') })],
    });
    repo.seed({ date: '2026-08-01', openingM3: 1000, closingM3: 1002.5 });
    repo.seed({ date: '2026-08-02', openingM3: 1002.5, closingM3: 1005 });
    const rows = await service.history(DEPOT, '2026-08-01', '2026-08-02');
    expect(rows[0].soldLiters).toBe(2430);
    expect(rows[1].soldLiters).toBe(0);
  });

  it('returns nothing for a range with no readings', async () => {
    const { service } = build();
    expect(await service.history(DEPOT, '2026-07-01', '2026-07-31')).toEqual([]);
  });

  /*
   * CA-2-53. Two operators saving the same day used to produce whichever of them wrote
   * last — on the readings a depot's production is reconciled against.
   */
  it('refuses a reading save built on a copy that is already out of date', async () => {
    // DATE is "today" in this scenario (a previous day would need a correction reason).
    jest.useFakeTimers({
      now: new Date(`${DATE}T05:00:00.000Z`),
      doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'clearImmediate', 'queueMicrotask'],
    });
    const { service, repo } = build();
    repo.seed({ openingM3: 1000 });
    await service.save(
      {
        depotId: DEPOT,
        date: DATE,
        actorId: 'staff-2',
        authorization: '',
        closingM3: 1002,
      },
      SEEDED_AT,
    );

    await expect(
      service.save(
        {
          depotId: DEPOT,
          date: DATE,
          actorId: 'staff-3',
          authorization: '',
          closingM3: 1009,
        },
        SEEDED_AT,
      ),
    ).rejects.toMatchObject({ code: 'STALE_WRITE', status: 409 });
  });

  it('refuses a reading save that says nothing about what it saw', async () => {
    const { service, repo } = build();
    repo.seed({ openingM3: 1000 });
    await expect(
      service.save({
        depotId: DEPOT,
        date: DATE,
        actorId: 'staff-2',
        authorization: '',
        closingM3: 1002,
      }),
    ).rejects.toMatchObject({ code: 'STALE_WRITE' });
  });
});

// #24: tank level reads as litres and a rough time-to-empty, from the depot's own
// trailing meter output rather than a guessed consumption rate.
describe('MeterService tank status', () => {
  it('reports level, litres and hours remaining from the trailing daily average', async () => {
    const { service, repo } = build({ tankCapacityLiters: 5000 });
    repo.seed({ openingM3: 1000, closingM3: 1002.6, closingTankPct: 50 });
    const result = await service.reconcile(DEPOT, DATE);
    expect(result.tank).toEqual({
      levelPct: 50,
      liters: 2500,
      capacityLiters: 5000,
      avgDailyLiters: 2600,
      hoursRemaining: 23.08,
    });
  });

  it('falls back to the opening tank reading when no closing one is in yet', async () => {
    const { service, repo } = build({ tankCapacityLiters: 5000 });
    repo.seed({ openingM3: 1000, openingTankPct: 40 });
    const result = await service.reconcile(DEPOT, DATE);
    expect(result.tank.levelPct).toBe(40);
  });

  it('reports litres and hours as null until an operator types a % reading', async () => {
    const { service, repo } = build({ tankCapacityLiters: 5000 });
    repo.seed({ openingM3: 1000, closingM3: 1002.6 });
    const result = await service.reconcile(DEPOT, DATE);
    expect(result.tank.levelPct).toBeNull();
    expect(result.tank.liters).toBeNull();
    expect(result.tank.hoursRemaining).toBeNull();
    // The depot's output rate is still knowable even without a tank reading.
    expect(result.tank.avgDailyLiters).toBe(2600);
  });

  it('reports litres and hours as null while the tank capacity is unconfigured', async () => {
    const { service, repo } = build(); // tankCapacityLiters defaults to 0 = not configured
    repo.seed({ openingM3: 1000, closingM3: 1002.6, closingTankPct: 80 });
    const result = await service.reconcile(DEPOT, DATE);
    expect(result.tank.capacityLiters).toBe(0);
    expect(result.tank.liters).toBeNull();
    expect(result.tank.hoursRemaining).toBeNull();
  });

  it('reports everything null but the configured capacity when the day has no reading', async () => {
    const { service } = build({ tankCapacityLiters: 5000 });
    const result = await service.reconcile(DEPOT, DATE);
    expect(result.tank).toEqual({
      levelPct: null,
      liters: null,
      capacityLiters: 5000,
      avgDailyLiters: null,
      hoursRemaining: null,
    });
  });
});

describe('MeterService default history window (WIB keys)', () => {
  const { service } = build({});

  it('today() is the WIB day: 16:59Z is still today, 17:00Z is tomorrow', () => {
    expect(service.today(new Date('2026-07-31T16:59:00Z'))).toBe('2026-07-31');
    expect(service.today(new Date('2026-07-31T17:00:00Z'))).toBe('2026-08-01');
    // 23:30 vs 00:30 WIB
    expect(service.today(new Date('2026-12-31T16:30:00Z'))).toBe('2026-12-31');
    expect(service.today(new Date('2026-12-31T17:30:00Z'))).toBe('2027-01-01');
    // to the second
    expect(service.today(new Date('2026-07-31T16:59:59Z'))).toBe('2026-07-31');
    expect(service.today(new Date('2026-07-31T17:00:00Z'))).toBe('2026-08-01');
  });

  it('dayKeyBefore walks calendar days across month and year ends', () => {
    expect(service.dayKeyBefore('2026-08-01', 29)).toBe('2026-07-03');
    expect(service.dayKeyBefore('2027-01-01', 29)).toBe('2026-12-03');
    expect(service.dayKeyBefore('2026-03-01', 1)).toBe('2026-02-28');
    // leap day, and year end
    expect(service.dayKeyBefore('2028-03-01', 1)).toBe('2028-02-29');
    expect(service.dayKeyBefore('2029-01-01', 1)).toBe('2028-12-31');
  });
});
