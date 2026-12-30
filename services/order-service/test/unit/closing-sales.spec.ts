import { AccountNamesPort } from '../../src/application/ports/account-names.port';
import { OrderRecord, OrderRepository } from '../../src/application/ports/order.repository';
import { MeterService } from '../../src/application/services/meter.service';
import { ReportService } from '../../src/application/services/report.service';
import { OrderConfigService } from '../../src/config/order-config.service';
import { OrderStatus } from '../../src/domain/order-status';
import { DepotDailyQueryDto } from '../../src/modules/dto/report.dto';
import { ReportController } from '../../src/modules/report.controller';

/*
 * The closing report's sales side (spec 2026-12-30-closing-report-design.md). depot-service adds
 * the notas up, so what is pinned here is that every nota of the WIB day arrives, in order, with
 * its lines and with the cancelled and voided ones marked rather than dropped.
 */
const DEPOT = '11111111-1111-4111-8111-111111111111';
// WIB is pinned: a test that inherits the host's zone cannot catch a UTC day coming back (H-16).
const config = { businessTimeZone: 'Asia/Jakarta' } as OrderConfigService;

function nota(over: Partial<OrderRecord> & { id: string; createdAt: Date }): OrderRecord {
  return {
    orderNumber: `HM-${over.id}`,
    customerId: 'cust-1',
    status: OrderStatus.COMPLETED,
    subtotal: 16000,
    deliveryFee: 0,
    discount: 0,
    total: 16000,
    recipientName: 'Pembeli',
    driverId: null,
    driverName: null,
    isWalkIn: true,
    isPickup: false,
    voidReason: null,
    cashierId: null,
    items: [
      { productName: 'Air Galon 19L (Isi Ulang)', unitPrice: 8000, quantity: 2, lineTotal: 16000, isGallon: true },
    ],
    ...over,
  } as unknown as OrderRecord;
}

function reports(rows: OrderRecord[], names?: AccountNamesPort) {
  const repo = { ordersForDepot: jest.fn(async () => rows) };
  const svc = new ReportService(
    repo as unknown as OrderRepository,
    config,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    names,
  );
  return { svc, repo };
}

describe('ReportService.closingSales', () => {
  it('reads the WIB day and answers its notas oldest first, lines and all', async () => {
    const late = nota({
      id: 'b',
      createdAt: new Date('2026-12-27T05:59:00.000Z'),
      customerId: 'cust-2',
      isWalkIn: false,
      driverId: 'drv-1',
      driverName: 'Kurir',
      subtotal: 16000.4,
      deliveryFee: 2000,
      discount: 8000,
      total: 10000.4,
    });
    const early = nota({ id: 'a', createdAt: new Date('2026-12-27T00:24:00.000Z') });
    const { svc, repo } = reports([late, early]);

    const out = await svc.closingSales(DEPOT, '2026-12-27');

    expect(repo.ordersForDepot).toHaveBeenCalledWith(DEPOT, {
      from: new Date('2026-12-26T17:00:00.000Z'),
      to: new Date('2026-12-27T17:00:00.000Z'),
    });
    expect(out).toMatchObject({ depotId: DEPOT, date: '2026-12-27', truncated: false });
    expect(out.notas.map((n) => n.id)).toEqual(['a', 'b']);
    expect(out.notas[1]).toEqual({
      id: 'b',
      orderNumber: 'HM-b',
      createdAt: '2026-12-27T05:59:00.000Z',
      status: OrderStatus.COMPLETED,
      countsAsSale: true,
      voidReason: null,
      isWalkIn: false,
      isPickup: false,
      customerId: 'cust-2',
      recipientName: 'Pembeli',
      cashierId: null,
      cashierName: null,
      driverId: 'drv-1',
      driverName: 'Kurir',
      subtotalIdr: 16000,
      deliveryFeeIdr: 2000,
      discountIdr: 8000,
      totalIdr: 10000,
      items: [
        {
          productName: 'Air Galon 19L (Isi Ulang)',
          unitPriceIdr: 8000,
          quantity: 2,
          lineTotalIdr: 16000,
          isGallon: true,
        },
      ],
    });
  });

  it('keeps cancelled and voided notas, marked as not a sale, with the void reason', async () => {
    const { svc } = reports([
      nota({ id: 'a', createdAt: new Date('2026-12-27T01:00:00.000Z'), status: OrderStatus.CANCELLED }),
      nota({
        id: 'b',
        createdAt: new Date('2026-12-27T02:00:00.000Z'),
        status: OrderStatus.VOIDED,
        voidReason: 'Salah input',
      }),
    ]);
    const { notas } = await svc.closingSales(DEPOT, '2026-12-27');
    expect(notas.map((n) => [n.countsAsSale, n.voidReason])).toEqual([
      [false, null],
      [false, 'Salah input'],
    ]);
  });

  it('names each cashier once: the account name, a placeholder when unreadable, null with no cashier', async () => {
    const nameOf = jest.fn(async (id: string) => (id === 'kasir-1' ? 'Kasir Pagi' : null));
    const { svc } = reports(
      [
        nota({ id: 'a', createdAt: new Date('2026-12-27T01:00:00.000Z'), cashierId: 'kasir-1' }),
        nota({ id: 'b', createdAt: new Date('2026-12-27T02:00:00.000Z'), cashierId: 'kasir-1' }),
        nota({ id: 'c', createdAt: new Date('2026-12-27T03:00:00.000Z'), cashierId: 'kasir-2' }),
        nota({ id: 'd', createdAt: new Date('2026-12-27T04:00:00.000Z') }),
      ],
      { nameOf },
    );
    const { notas } = await svc.closingSales(DEPOT, '2026-12-27');
    expect(notas.map((n) => n.cashierName)).toEqual(['Kasir Pagi', 'Kasir Pagi', 'Kasir tanpa nama', null]);
    expect(nameOf).toHaveBeenCalledTimes(2);
  });

  it('shows the placeholder, never an account id, when names cannot be asked for at all', async () => {
    const { svc } = reports([
      nota({ id: 'a', createdAt: new Date('2026-12-27T01:00:00.000Z'), cashierId: 'kasir-1' }),
    ]);
    expect((await svc.closingSales(DEPOT, '2026-12-27')).notas[0].cashierName).toBe('Kasir tanpa nama');
  });

  it('says so past the cap instead of answering part of a day as the whole of it', async () => {
    const rows = Array.from({ length: ReportService.CLOSING_NOTA_CAP + 1 }, (_, i) =>
      nota({ id: `n${i}`, createdAt: new Date(Date.parse('2026-12-27T00:00:00.000Z') + i * 1000) }),
    );
    const out = await reports(rows).svc.closingSales(DEPOT, '2026-12-27');
    expect(out.truncated).toBe(true);
    expect(out.notas).toHaveLength(ReportService.CLOSING_NOTA_CAP);
  });
});

describe('MeterService.reconcileNamed', () => {
  const reading = {
    depotId: DEPOT,
    date: '2026-12-27',
    openingM3: 1354.733,
    closingM3: 1356.092,
    sourceOpeningM3: null,
    sourceClosingM3: null,
    openingTankPct: null,
    closingTankPct: null,
    openedBy: 'u-pagi',
    openedAt: new Date('2026-12-27T00:05:00.000Z'),
    closedBy: 'u-malam',
    closedAt: new Date('2026-12-27T14:00:00.000Z'),
    alertedAt: null,
    note: null,
    correctedAt: null,
    correctedBy: null,
    correctionReason: null,
    updatedAt: new Date('2026-12-27T14:00:00.000Z'),
  };
  const meter = (found: typeof reading | null, names?: AccountNamesPort) =>
    new MeterService(
      { findForDate: jest.fn(async () => found), listForRange: jest.fn(async () => []) } as never,
      { ordersForDepot: jest.fn(async () => []) } as never,
      {} as never,
      {
        businessTimeZone: 'Asia/Jakarta',
        meterReferenceVolumeMl: () => 19000,
        meterVarianceToleranceLiters: () => 20,
        meterTankCapacityLiters: () => 0,
      } as never,
      undefined,
      names,
    );

  it('adds who read the dial in the morning and in the evening to the reconciliation', async () => {
    const nameOf = jest.fn(async (id: string) => (id === 'u-pagi' ? 'Petugas Pagi' : 'Petugas Malam'));
    const out = await meter(reading, { nameOf }).reconcileNamed(DEPOT, '2026-12-27');
    expect(out).toMatchObject({
      depotId: DEPOT,
      date: '2026-12-27',
      openedByName: 'Petugas Pagi',
      closedByName: 'Petugas Malam',
    });
    expect(out.reading).toMatchObject({ openingM3: 1354.733, closingM3: 1356.092 });
    expect(Math.round(out.meterLiters as number)).toBe(1359);
  });

  it('answers null names for a day with no reading, and when names cannot be asked for', async () => {
    const nameOf = jest.fn();
    await expect(meter(null, { nameOf }).reconcileNamed(DEPOT, '2026-12-27')).resolves.toMatchObject({
      reading: null,
      openedByName: null,
      closedByName: null,
    });
    expect(nameOf).not.toHaveBeenCalled();
    await expect(meter(reading).reconcileNamed(DEPOT, '2026-12-27')).resolves.toMatchObject({
      openedByName: null,
      closedByName: null,
    });
  });
});

// The body depot-service's closing adapter reads: the sales and the meter of the SAME day.
describe('ReportController.internalClosingSales', () => {
  it('reads the meter for the day the sales resolved, and answers both together', async () => {
    const sales = { depotId: DEPOT, date: '2026-12-27', notas: [], truncated: false };
    const meterAnswer = { reading: null, openedByName: null, closedByName: null };
    const deps = {
      reports: { closingSales: jest.fn().mockResolvedValue(sales) },
      meter: { reconcileNamed: jest.fn().mockResolvedValue(meterAnswer) },
    };
    await expect(
      ReportController.prototype.internalClosingSales.call(deps as never, { depotId: DEPOT } as DepotDailyQueryDto),
    ).resolves.toEqual({ ...sales, meter: meterAnswer });
    expect(deps.reports.closingSales).toHaveBeenCalledWith(DEPOT, undefined);
    expect(deps.meter.reconcileNamed).toHaveBeenCalledWith(DEPOT, '2026-12-27');
  });
});
