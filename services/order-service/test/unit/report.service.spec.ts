import { randomUUID } from 'node:crypto';

import { ReportService } from '../../src/application/services/report.service';
import { OrderStatus } from '../../src/domain/order-status';
import { ANONYMOUS_CUSTOMER_ID } from '../../src/domain/anonymous';
import { CreateOrderData } from '../../src/application/ports/order.repository';
import { InMemoryOrderRepository } from '../support/fakes';
import { OrderConfigService } from '../../src/config/order-config.service';
/**
 * The service reads only `businessTimeZone` off the config. WIB is pinned here on
 * purpose: every day/month boundary in these reports used to be built from UTC (H-16),
 * and a test that inherits the host's zone cannot catch that coming back.
 */
const reportTestConfig = (timeZone = 'Asia/Jakarta'): OrderConfigService =>
  ({ businessTimeZone: timeZone }) as OrderConfigService;

const CUST_A = randomUUID();
const CUST_B = randomUUID();
const DEPOT_A = randomUUID();
const DEPOT_B = randomUUID();

function orderData(over: Partial<CreateOrderData>): CreateOrderData {
  return {
    orderNumber: `HM-${randomUUID().slice(0, 8)}`,
    trackingToken: randomUUID(),
    customerId: over.customerId ?? CUST_A,
    depotId: over.depotId ?? null,
    subtotal: over.total ?? 10000,
    deliveryFee: 0,
    discount: 0,
    total: over.total ?? 10000,
    recipientName: 'x',
    phone: 'x',
    addressLine: 'x',
    city: 'x',
    province: 'x',
    postalCode: null,
    latitude: null,
    longitude: null,
    notes: null,
    items: [],
  };
}

describe('ReportService.countingOrderIds (PLP-13)', () => {
  // network-pnl subtracts refunds from revenue, but revenue already leaves out CANCELLED and
  // VOIDED orders, so subtracting their refund as well counted it twice. This is how the
  // dashboard learns which refunded orders are still part of revenue.
  it('keeps only the ids that still count as sales, de-duplicated', async () => {
    const orders = { findCountingIds: jest.fn().mockResolvedValue(['o1', 'o3']) };
    const svc = new ReportService(orders as never, {} as never);
    expect(await svc.countingOrderIds(['o1', 'o2', 'o3', 'o1'])).toEqual(['o1', 'o3']);
    expect(orders.findCountingIds).toHaveBeenCalledWith(['o1', 'o2', 'o3']);
  });

  it('asks nothing for no ids', async () => {
    const orders = { findCountingIds: jest.fn() };
    const svc = new ReportService(orders as never, {} as never);
    expect(await svc.countingOrderIds([])).toEqual([]);
    expect(orders.findCountingIds).not.toHaveBeenCalled();
  });
});

describe('ReportService', () => {
  let repo: InMemoryOrderRepository;
  let reports: ReportService;

  beforeEach(async () => {
    repo = new InMemoryOrderRepository();
    reports = new ReportService(repo, reportTestConfig());
    await repo.create(orderData({ customerId: CUST_A, depotId: DEPOT_A, total: 50000 }));
    await repo.create(orderData({ customerId: CUST_A, depotId: DEPOT_A, total: 30000 }));
    await repo.create(orderData({ customerId: CUST_B, depotId: DEPOT_B, total: 20000 }));
    // A cancelled order must be excluded from every aggregate.
    const cancelled = await repo.create(
      orderData({ customerId: CUST_B, depotId: DEPOT_B, total: 999999 }),
    );
    await repo.applyStatus(cancelled.id, OrderStatus.CREATED, OrderStatus.CANCELLED, null, null);
    // An unrouted order counts for sales/customers but never for top-depots.
    await repo.create(orderData({ customerId: CUST_A, depotId: null, total: 5000 }));
  });

  it('ranks top customers by revenue, excluding cancelled orders', async () => {
    const { items } = await reports.topCustomers({}, 10);
    expect(items[0]).toMatchObject({ customerId: CUST_A, orderCount: 3, revenue: 85000 });
    expect(items[1]).toMatchObject({ customerId: CUST_B, orderCount: 1, revenue: 20000 });
  });

  it('ranks top depots by revenue, ignoring unrouted and cancelled orders', async () => {
    const { items } = await reports.topDepots({}, 10);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ depotId: DEPOT_A, orderCount: 2, revenue: 80000 });
    expect(items[1]).toMatchObject({ depotId: DEPOT_B, orderCount: 1, revenue: 20000 });
  });

  it('sums refunds per depot, INCLUDING cancelled orders (a cancel is what refunds)', async () => {
    // Refund a live DEPOT_A order and a cancelled DEPOT_B order; both must count.
    const live = await repo.create(orderData({ depotId: DEPOT_A, total: 40000 }));
    await repo.recordRefund(live.id, 40000);
    const cancelledRefunded = await repo.create(orderData({ depotId: DEPOT_B, total: 15000 }));
    await repo.applyStatus(
      cancelledRefunded.id,
      OrderStatus.CREATED,
      OrderStatus.CANCELLED,
      null,
      null,
    );
    await repo.recordRefund(cancelledRefunded.id, 15000);

    const { items } = await reports.refundsByDepot({});
    const byDepot = Object.fromEntries(items.map((r) => [r.depotId, r.refunded]));
    expect(byDepot[DEPOT_A]).toBe(40000);
    expect(byDepot[DEPOT_B]).toBe(15000); // cancelled order's refund still counted
  });

  it('respects the limit', async () => {
    const { items } = await reports.topCustomers({}, 1);
    expect(items).toHaveLength(1);
    expect(items[0].customerId).toBe(CUST_A);
  });

  it('buckets sales and sums non-cancelled revenue', async () => {
    const report = await reports.sales('monthly', {});
    const totalRevenue = report.buckets.reduce((s, b) => s + b.revenue, 0);
    const totalOrders = report.buckets.reduce((s, b) => s + b.orderCount, 0);
    expect(totalRevenue).toBe(105000); // 50k+30k+20k+5k, cancelled 999999 excluded
    expect(totalOrders).toBe(4);
  });

  it('summarizes a customer lifetime, excluding cancelled from the totals', async () => {
    const summary = await reports.customerSummary(CUST_B);
    // Lifetime aggregate excludes the 999999 cancelled order: only the 20k counts.
    expect(summary.orderCount).toBe(1);
    expect(summary.revenue).toBe(20000);
    // Recent-orders list is the raw order history (cancellations are still shown).
    expect(summary.recentOrders.length).toBe(2);
    expect(summary.recentOrders[0].orderNumber).toBeTruthy();
    expect(summary.firstOrderAt).not.toBeNull();
    expect(summary.lastOrderAt).not.toBeNull();
  });

  it('groups revenue by product with a share summing to 1', async () => {
    const p1 = randomUUID();
    const p2 = randomUUID();
    const withItems = (over: Partial<CreateOrderData>, items: CreateOrderData['items']) => ({
      ...orderData(over),
      items,
    });
    const r2 = new InMemoryOrderRepository();
    const svc = new ReportService(r2, reportTestConfig());
    await r2.create(
      withItems({ total: 60000 }, [
        {
          productId: p1,
          productName: 'Galon 19L',
          sku: 'G19',
          unit: 'Galon',
          volumeMl: 19000,
          isGallon: true,
          unitPrice: 20000,
          quantity: 2,
          lineTotal: 40000,
        },
        {
          productId: p2,
          productName: 'Air 600ml',
          sku: 'A600',
          unit: 'Dus',
          volumeMl: null,
          isGallon: false,
          unitPrice: 20000,
          quantity: 1,
          lineTotal: 20000,
        },
      ]),
    );
    const report = await svc.revenueByProduct({}, 10);
    expect(report.grouping).toBe('product');
    expect(report.items[0]).toMatchObject({ productId: p1, revenue: 40000 });
    const shareSum = report.items.reduce((s, i) => s + i.share, 0);
    expect(shareSum).toBeCloseTo(1, 5);
  });

  it('pivots retention into per-cohort rows (M0 = 100%)', async () => {
    const report = await reports.retentionCohort({});
    expect(report.rows.length).toBeGreaterThan(0);
    // Every cohort's own month retains 100% of itself.
    expect(report.rows.every((r) => r.cells[0] === 1)).toBe(true);
  });

  it('counts distinct reachable customers, excluding cancelled', async () => {
    // CUST_A + CUST_B have non-cancelled orders; the 999999 cancelled order is CUST_B too.
    const all = await reports.audienceReach();
    expect(all.count).toBe(2);
    expect(all.depotId).toBeNull();
  });

  it('scopes audience reach to one depot', async () => {
    const a = await reports.audienceReach(DEPOT_A);
    expect(a).toEqual({ depotId: DEPOT_A, count: 1 }); // only CUST_A ordered at DEPOT_A
  });

  it('sizes a frequency segment (>= N orders), excluding cancelled', async () => {
    // CUST_A has 3 non-cancelled orders, CUST_B has 1 (cancelled excluded).
    const two = await reports.segmentEstimate({ minOrders: 2 });
    expect(two.count).toBe(1);
    expect(two.minOrders).toBe(2);
    const one = await reports.segmentEstimate({ minOrders: 1 });
    expect(one.count).toBe(2);
  });

  /*
   * The count and the id list must agree, because crm sizes an audience with one and
   * broadcasts to the other — a campaign that shows 300 and messages 40 is the failure
   * this pair exists to prevent. `truncated` is the honest half: a caller that would have
   * under-sent must be able to refuse rather than silently reach part of the segment.
   */
  it('lists the same customers it counted for a frequency segment', async () => {
    const { count } = await reports.segmentEstimate({ minOrders: 2 });
    const listed = await reports.segmentCustomers({ minOrders: 2 });
    expect(listed.customerIds).toEqual([CUST_A]);
    expect(listed.customerIds).toHaveLength(count);
    expect(listed.truncated).toBe(false);
  });

  it('scopes the id list to a depot the same way the count does', async () => {
    const listed = await reports.segmentCustomers({ depotId: DEPOT_B });
    expect(listed.customerIds).toEqual([CUST_B]);
  });

  it('flags truncation instead of quietly returning a partial audience', async () => {
    const listed = await reports.segmentCustomers({}, 1);
    expect(listed.customerIds).toHaveLength(1);
    expect(listed.truncated).toBe(true);
  });

  // The three day-windows are the ones the campaign chips actually send (at-risk, new,
  // still-active), and each is a separate cutoff — a segment that dropped one silently
  // would broadcast to a wider audience than the screen sized.
  it('turns every day-window into the same cutoff the estimate uses', async () => {
    const listed = await reports.segmentCustomers({
      recencyDays: 30,
      newWithinDays: 30,
      lapsedDays: 0.0001, // every seeded order is older than a few seconds ago
    });
    expect(listed.customerIds).toEqual([]);

    const active = await reports.segmentCustomers({ recencyDays: 30, newWithinDays: 30 });
    expect(active.customerIds.sort()).toEqual([CUST_A, CUST_B].sort());
  });

  /*
   * The rows behind a scheduled report. The depot grouping is the interesting one: the
   * aggregate knows only depotIds, and a spreadsheet full of UUIDs is not a report — but a
   * depot-service outage must not stop the report either, so the id is the fallback.
   */
  describe('exportRows', () => {
    it('labels depot rows with the depot name when depot-service answers', async () => {
      const withNames = new ReportService(repo, reportTestConfig(), {
        listContacts: async () => [{ id: DEPOT_A, name: 'Depot Cibubur', contactPhone: null }],
      } as never);
      const { rows } = await withNames.exportRows('REVENUE_BY_DEPOT', {});
      expect(rows.find((r) => r.label === 'Depot Cibubur')).toBeDefined();
    });

    // AAS-06: rows are matched across periods by what they ARE, not by what they are called.
    it('carries the depot id as the row key, whatever the label says', async () => {
      const withNames = new ReportService(repo, reportTestConfig(), {
        listContacts: async () => [{ id: DEPOT_A, name: 'Depot Cibubur', contactPhone: null }],
      } as never);
      const { rows } = await withNames.exportRows('REVENUE_BY_DEPOT', {});
      expect(rows.find((r) => r.label === 'Depot Cibubur')?.key).toBe(DEPOT_A);
    });

    it('falls back to the depot id rather than dropping the report', async () => {
      const { rows, truncated } = await reports.exportRows('REVENUE_BY_DEPOT', {});
      expect(rows.every((r) => r.orders > 0)).toBe(true);
      expect(rows.some((r) => r.label === DEPOT_A)).toBe(true);
      // Two depots, cap of 100 — a short report, and it says so rather than staying silent.
      expect(truncated).toBe(false);
    });

    it('labels product rows with the product name', async () => {
      const r2 = new InMemoryOrderRepository();
      const svc = new ReportService(r2, reportTestConfig());
      await r2.create({
        ...orderData({ total: 40000 }),
        items: [
          {
            productId: randomUUID(),
            productName: 'Galon 19L',
            sku: 'G19',
            unit: 'Galon',
            volumeMl: 19000,
            isGallon: true,
            unitPrice: 20000,
            quantity: 2,
            lineTotal: 40000,
          },
        ],
      });
      const out = await svc.exportRows('REVENUE_BY_PRODUCT', {});
      expect(out.rows).toEqual([{ key: expect.any(String), label: 'Galon 19L', orders: 1, revenue: 40000 }]);
      expect(out.truncated).toBe(false);
    });

    /*
     * E-4. EXPORT_ROWS is 100 and the spreadsheet said nothing when it was reached: a
     * network past its 100th depot handed finance a report that simply stopped, and a short
     * month and a cut-off month look identical once they are rows in a file. Its neighbour
     * `segmentCustomers` has reported this since it was written; this one did not.
     */
    it('reports a report that hit the row cap as truncated', async () => {
      const repoAtCap = {
        topDepots: async () =>
          Array.from({ length: 100 }, (_, i) => ({
            depotId: `depot-${i}`,
            orderCount: 1,
            revenue: 1000,
          })),
      } as never;
      const svc = new ReportService(repoAtCap, reportTestConfig());

      const out = await svc.exportRows('REVENUE_BY_DEPOT', {});

      expect(out.rows).toHaveLength(100);
      expect(out.truncated).toBe(true);
    });
  });

  it('sizes a recency segment (last order within N days)', async () => {
    // All seed orders were just created, so a wide recency window keeps everyone.
    const recent = await reports.segmentEstimate({ recencyDays: 30 });
    expect(recent.count).toBe(2);
    expect(recent.recencyDays).toBe(30);
  });

  it('scopes a segment to a depot', async () => {
    const atA = await reports.segmentEstimate({ depotId: DEPOT_A });
    expect(atA.count).toBe(1); // only CUST_A ordered at DEPOT_A
    expect(atA.depotId).toBe(DEPOT_A);
  });

  it('sizes an at-risk segment (last order older than N days)', async () => {
    // Seed orders were just created, so nobody is lapsed against any positive window.
    const lapsed = await reports.segmentEstimate({ lapsedDays: 1 });
    expect(lapsed.count).toBe(0);
  });

  it('sizes a new-customer segment (first order within N days)', async () => {
    // Everyone's first order is recent → both reachable customers qualify.
    const fresh = await reports.segmentEstimate({ newWithinDays: 30 });
    expect(fresh.count).toBe(2);
  });

  it('composes a depot daily report: real orders/revenue/gallons, cancelled = failed', async () => {
    const r = new InMemoryOrderRepository();
    const svc = new ReportService(r, reportTestConfig());
    const depot = randomUUID();
    const day = '2026-07-15';
    const at = (h: number) => new Date(`${day}T0${h}:00:00.000Z`);
    const gallon = [
      {
        productId: randomUUID(),
        productName: 'Galon 19L',
        sku: 'G19',
        unit: 'Galon',
        volumeMl: 19000,
        isGallon: true,
        unitPrice: 20000,
        quantity: 3,
        lineTotal: 60000,
      },
    ];
    // Two delivered gallon orders + one cancelled (counts as a failed delivery, not revenue).
    const o1 = await r.create({ ...orderData({ depotId: depot, total: 60000 }), items: gallon });
    const o2 = await r.create({ ...orderData({ depotId: depot, total: 60000 }), items: gallon });
    const c1 = await r.create({ ...orderData({ depotId: depot, total: 99999 }), items: gallon });
    for (const o of [o1, o2]) {
      r.rows.find((x) => x.id === o.id)!.status = OrderStatus.DELIVERED;
      r.rows.find((x) => x.id === o.id)!.createdAt = at(1);
    }
    await r.applyStatus(c1.id, OrderStatus.CREATED, OrderStatus.CANCELLED, null, null);
    r.rows.find((x) => x.id === c1.id)!.createdAt = at(2);

    const rep = await svc.depotDaily(depot, day);
    expect(rep.orders).toBe(2); // cancelled excluded
    expect(rep.revenueIdr).toBe(120000);
    expect(rep.gallonsDelivered).toBe(6); // 3 + 3 on the two delivered orders
    expect(rep.failedDeliveries).toBe(1); // the cancelled order
    expect(rep.perCourier).toEqual([]); // no courier was ever assigned, not "unavailable"
    expect(rep.codCollectedIdr).toBeNull(); // no payment port wired on this instance
    expect(rep.cashInDrawerIdr).toBeNull();
    expect(rep.gallonsReturned).toBeNull(); // no depot-returns port wired on this instance
    expect(rep.gallonsDamaged).toBeNull();
  });

  /*
   * S2. `perCourier`, `codCollectedIdr` and `cashInDrawerIdr` were literal `[]`/`null`, so
   * "Rincian per kurir belum tersedia" and `hint="Selisih —"` on the reports screen were
   * the client honestly rendering a backend that never intended to answer.
   *
   * The split matters and is asserted rather than assumed: courier COD is cash on the day's
   * DELIVERY orders (payment rows carry no depotId), counter cash is what payment-service
   * booked against the depot. Summing one bucket into the other double-counts a walk-in.
   */
  describe('depot daily — courier split and the two cash buckets', () => {
    const day = '2026-07-15';
    const gallon = (qty: number) => [
      {
        productId: randomUUID(),
        productName: 'Galon 19L',
        sku: 'G19',
        unit: 'Galon',
        volumeMl: 19000,
        isGallon: true,
        unitPrice: 20000,
        quantity: qty,
        lineTotal: 20000 * qty,
      },
    ];

    it('breaks the day down per courier and separates COD from counter cash', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      const mk = async (over: {
        total: number;
        driver?: string;
        status?: OrderStatus;
        walkIn?: boolean;
      }) => {
        const o = await r.create({
          ...orderData({ depotId: depot, total: over.total }),
          items: gallon(2),
        });
        const row = r.rows.find((x) => x.id === o.id)!;
        row.createdAt = new Date(`${day}T02:00:00.000Z`);
        row.status = over.status ?? OrderStatus.DELIVERED;
        row.driverName = over.driver ?? null;
        row.isWalkIn = over.walkIn === true;
        return o;
      };
      const budiA = await mk({ total: 40000, driver: 'Budi' });
      const budiB = await mk({ total: 60000, driver: 'Budi' });
      const budiFailed = await mk({
        total: 30000,
        driver: 'Budi',
        status: OrderStatus.CANCELLED,
      });
      const sari = await mk({ total: 50000, driver: 'Sari' });
      const counter = await mk({ total: 25000, walkIn: true });

      const cash = {
        cashByOrder: jest.fn(async (ids: string[]) =>
          [
            { orderId: budiA.id, amountIdr: 40000 },
            { orderId: sari.id, amountIdr: 50000 },
          ].filter((row) => ids.includes(row.orderId)),
        ),
        depotCash: jest.fn(async () => 25000),
      };
      const svc = new ReportService(r, reportTestConfig(), undefined, undefined, cash as never);

      const rep = await svc.depotDaily(depot, day);

      // Courier COD is the day's DELIVERY orders only — the counter sale is not a courier's.
      expect(cash.cashByOrder).toHaveBeenCalledTimes(1);
      const asked = cash.cashByOrder.mock.calls[0][0];
      expect(asked).toEqual(expect.arrayContaining([budiA.id, budiB.id, sari.id]));
      expect(asked).not.toContain(counter.id);

      expect(rep.codCollectedIdr).toBe(90000);
      expect(rep.cashInDrawerIdr).toBe(25000);
      expect(rep.perCourier).toEqual([
        { name: 'Budi', completed: 2, failed: 1, codIdr: 40000 },
        { name: 'Sari', completed: 1, failed: 0, codIdr: 50000 },
      ]);
      // The cancelled order is a failed delivery for Budi and revenue for nobody.
      expect(rep.failedDeliveries).toBe(1);
      expect(budiFailed).toBeDefined();
    });

    it('does not count an "ambil sendiri" order as courier COD or as a failed delivery', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      const mk = async (status: OrderStatus, pickup: boolean) => {
        const o = await r.create({
          ...orderData({ depotId: depot, total: 40000 }),
          items: gallon(2),
          isPickup: pickup,
        });
        const row = r.rows.find((x) => x.id === o.id)!;
        row.createdAt = new Date(`${day}T02:00:00.000Z`);
        row.status = status;
        return o;
      };
      const collected = await mk(OrderStatus.COMPLETED, true);
      const noShow = await mk(OrderStatus.CANCELLED, true);
      const failedDelivery = await mk(OrderStatus.CANCELLED, false);
      const cash = {
        cashByOrder: jest.fn<Promise<{ orderId: string; amountIdr: number }[]>, [string[]]>(
          async () => [],
        ),
        depotCash: jest.fn(async () => 40000),
      };
      const svc = new ReportService(r, reportTestConfig(), undefined, undefined, cash as never);

      const rep = await svc.depotDaily(depot, day);

      // Its cash was rung up at the counter (POST /payments/staff books it against the depot),
      // so asking payment-service for it per order as well would count the same rupiah twice.
      const asked = cash.cashByOrder.mock.calls[0][0];
      expect(asked).toContain(failedDelivery.id);
      expect(asked).not.toContain(collected.id);
      expect(asked).not.toContain(noShow.id);
      // A pick-up nobody came for is not a delivery that failed; a cancelled delivery still is.
      expect(rep.failedDeliveries).toBe(1);
      expect(rep.cashInDrawerIdr).toBe(40000);
    });

    it('keeps two couriers with the same name apart when the orders carry their ids', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      const [idA, idB] = [randomUUID(), randomUUID()];
      for (const [id, n] of [[idA, 2], [idB, 1]] as const) {
        for (let i = 0; i < n; i += 1) {
          const o = await r.create({
            ...orderData({ depotId: depot, total: 40000 }),
            items: gallon(2),
          });
          const row = r.rows.find((x) => x.id === o.id)!;
          row.createdAt = new Date(`${day}T02:00:00.000Z`);
          row.status = OrderStatus.DELIVERED;
          row.driverName = 'Budi';
          row.driverId = id;
        }
      }
      const svc = new ReportService(r, reportTestConfig(), undefined, undefined, {
        cashByOrder: async () => [],
        depotCash: async () => null,
      } as never);
      const rep = await svc.depotDaily(depot, day);
      expect(rep.perCourier.map((c) => c.completed).sort()).toEqual([1, 2]);
      expect(rep.perCourier.every((c) => c.name === 'Budi')).toBe(true);
    });

    it('reports courier COD as null when payment-service could not answer', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      const o = await r.create({
        ...orderData({ depotId: depot, total: 40000 }),
        items: gallon(2),
      });
      const row = r.rows.find((x) => x.id === o.id)!;
      row.createdAt = new Date(`${day}T02:00:00.000Z`);
      row.status = OrderStatus.DELIVERED;
      row.driverName = 'Budi';

      const svc = new ReportService(r, reportTestConfig(), undefined, undefined, {
        cashByOrder: async () => null,
        depotCash: async () => null,
      } as never);

      const rep = await svc.depotDaily(depot, day);
      // Null, never 0: "payment-service is down" and "the courier collected nothing" are
      // different answers, and one of them means somebody is holding cash.
      expect(rep.codCollectedIdr).toBeNull();
      expect(rep.cashInDrawerIdr).toBeNull();
      expect(rep.perCourier).toEqual([{ name: 'Budi', completed: 1, failed: 0, codIdr: null }]);
    });

    // The return slip is written in depot-service, so order-service cannot know this on its
    // own — but "nothing came back today" is a real operational fact and must not be
    // indistinguishable from "depot-service did not answer".
    it('reads gallons returned and damaged from depot-service', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      const directory = {
        gallonReturns: jest.fn(async () => ({ gallons: 14, damaged: 3 })),
      };
      const svc = new ReportService(r, reportTestConfig(), directory as never);

      const rep = await svc.depotDaily(depot, day);
      expect(rep.gallonsReturned).toBe(14);
      expect(rep.gallonsDamaged).toBe(3);
      // Same window the orders were counted in — a returns figure from a different day
      // next to this day's sales is a reconciliation that cannot be closed.
      const [askedDepot, from, to] = directory.gallonReturns.mock.calls[0] as unknown as [
        string,
        Date,
        Date,
      ];
      expect(askedDepot).toBe(depot);
      expect(from.toISOString()).toBe('2026-07-14T17:00:00.000Z'); // 00:00 WIB on the 15th
      expect(to.toISOString()).toBe('2026-07-15T17:00:00.000Z');
    });

    it('leaves both gallon columns null when depot-service could not answer', async () => {
      const r = new InMemoryOrderRepository();
      const svc = new ReportService(r, reportTestConfig(), {
        gallonReturns: async () => null,
      } as never);
      const rep = await svc.depotDaily(randomUUID(), day);
      expect(rep.gallonsReturned).toBeNull();
      expect(rep.gallonsDamaged).toBeNull();
    });

    it('skips the payment round-trip entirely on a day with no delivery orders', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      const cash = {
        cashByOrder: jest.fn(async () => []),
        depotCash: jest.fn(async () => 0),
      };
      const svc = new ReportService(r, reportTestConfig(), undefined, undefined, cash as never);

      const rep = await svc.depotDaily(depot, day);
      expect(cash.cashByOrder).not.toHaveBeenCalled();
      expect(rep.codCollectedIdr).toBe(0);
      expect(rep.cashInDrawerIdr).toBe(0);
    });
  });

  /*
   * S2. `slaPct` was a literal null with a TODO, and `dashboard/compare` + the monthly
   * review's Governance panel rendered that null as "—". order-service genuinely cannot
   * derive it — an order's status says it was delivered, never whether it was late — so
   * the fix is to ask delivery-service, not to infer.
   */
  /*
   * ORD-08 (owner decision 2026-11-09): revenue is reported NET of the refunds on the orders
   * that count as sales. `revenueIdr` stays the booked figure (what customers were charged),
   * `refundedIdr` is what went back on those same orders, `netRevenueIdr` the difference, and
   * the profit is computed from the net - so a refunded sale no longer reads as full profit.
   */
  describe('monthly review - net of refunds (ORD-08)', () => {
    it('reports booked, refunded and net revenue, and profits from the net', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      jest.spyOn(r, 'refundedOnSales').mockResolvedValue(30_000);
      const costs = {
        costs: async () => ({ cogsIdr: 10_000, opexIdr: 5_000 }),
        payroll: async () => 20_000,
        governance: async () => null,
      };
      const svc = new ReportService(r, reportTestConfig(), undefined, undefined, undefined, undefined, costs as never);
      const rep = await svc.reportsDepotMonthly(depot, '2026-07', true);
      expect(rep.refundedIdr).toBe(30_000);
      expect(rep.netRevenueIdr).toBe(rep.revenueIdr - 30_000);
      expect(rep.netCashFlowIdr).toBe(rep.revenueIdr - 30_000 - 10_000 - 5_000 - 20_000);
      // The deprecated name carries the same number for the installed app.
      expect(rep.netProfitIdr).toBe(rep.netCashFlowIdr);
      expect(r.refundedOnSales).toHaveBeenCalledWith(depot, expect.objectContaining({ from: expect.any(Date), to: expect.any(Date) }));
    });

    it('a depot with no refunds is unchanged', async () => {
      const r = new InMemoryOrderRepository();
      const rep = await new ReportService(r, reportTestConfig()).reportsDepotMonthly(randomUUID(), '2026-07', true);
      expect(rep.refundedIdr).toBe(0);
      expect(rep.netRevenueIdr).toBe(rep.revenueIdr);
    });
  });

  describe('monthly review — on-time rate', () => {
    it('reads the depot on-time rate for the month window and reports it as a percentage', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      const sla = { onTimeRate: jest.fn(async () => 0.876) };
      const svc = new ReportService(
        r,
        reportTestConfig(),
        undefined,
        undefined,
        undefined,
        sla as never,
      );

      const rep = await svc.reportsDepotMonthly(depot, '2026-07', true);
      // One decimal on purpose: whole points turn 87,6% into 88%, right at the band the HQ
      // dashboard changes colour on.
      expect(rep.slaPct).toBe(87.6);
      const [askedDepot, from, to] = sla.onTimeRate.mock.calls[0] as unknown as [
        string,
        Date,
        Date,
      ];
      expect(askedDepot).toBe(depot);
      expect(from.toISOString()).toBe('2026-06-30T17:00:00.000Z'); // 1 Jul 00:00 WIB
      expect(to.toISOString()).toBe('2026-07-31T17:00:00.000Z');
    });

    it('leaves slaPct null when delivery-service could not answer', async () => {
      const r = new InMemoryOrderRepository();
      const svc = new ReportService(r, reportTestConfig(), undefined, undefined, undefined, {
        onTimeRate: async () => null,
      } as never);
      expect((await svc.reportsDepotMonthly(randomUUID(), '2026-07', true)).slaPct).toBeNull();
    });

    it('leaves slaPct null when no delivery port is wired at all', async () => {
      const r = new InMemoryOrderRepository();
      const svc = new ReportService(r, reportTestConfig());
      expect((await svc.reportsDepotMonthly(randomUUID(), '2026-07', true)).slaPct).toBeNull();
    });
  });

  /*
   * S2 + the user's 2026-08-13 decision: net profit = omzet − HPP − gaji − beban. The data
   * to do it properly does not exist (no per-unit cost price anywhere in the catalog), so
   * HPP is purchases RECEIVED in the month and the breakdown ships with the number so a
   * reader can see that rather than be misled by it.
   */
  /*
   * The Governance panel used to be three literal '—' strings in the client. All three
   * numbers are depot-service's own (approvals, stock counts, the daily close), so they
   * arrive over the same port the costs do — and a depot-service that cannot be read leaves
   * the panel null rather than reporting a clean month.
   */
  describe('monthly review — governance', () => {
    const svcWithPort = (r: InMemoryOrderRepository, port: unknown) =>
      new ReportService(
        r,
        reportTestConfig(),
        undefined,
        undefined,
        undefined,
        undefined,
        port as never,
      );

    it('reports the depot figures for the month window', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      const governance = jest.fn(async () => ({
        approvalsReviewed: 3,
        opnameVarianceIdr: -40_000,
        settlementVarianceIdr: -20_000,
        daysClosed: 30,
      }));
      const rep = await svcWithPort(r, {
        costs: async () => null,
        payroll: async () => null,
        governance,
      }).reportsDepotMonthly(depot, '2026-07', true);

      expect(rep.governance).toEqual({
        approvalsReviewed: 3,
        opnameVarianceIdr: -40_000,
        settlementVarianceIdr: -20_000,
        daysClosed: 30,
      });
      const [askedDepot, from, to] = governance.mock.calls[0] as unknown as [string, Date, Date];
      expect(askedDepot).toBe(depot);
      expect(from.toISOString()).toBe('2026-06-30T17:00:00.000Z'); // 1 Jul 00:00 WIB
      expect(to.toISOString()).toBe('2026-07-31T17:00:00.000Z');
    });

    it('leaves governance null when depot-service could not answer', async () => {
      const r = new InMemoryOrderRepository();
      const rep = await svcWithPort(r, {
        costs: async () => null,
        payroll: async () => null,
        governance: async () => null,
      }).reportsDepotMonthly(randomUUID(), '2026-07', true);
      expect(rep.governance).toBeNull();
    });

    it('leaves governance null when no depot-cost port is wired at all', async () => {
      const r = new InMemoryOrderRepository();
      const rep = await new ReportService(r, reportTestConfig()).reportsDepotMonthly(
        randomUUID(),
        '2026-07', true);
      expect(rep.governance).toBeNull();
    });
  });

  describe('monthly review — net profit', () => {
    const costsPort = (over: Record<string, unknown> = {}) => ({
      costs: async () => ({ cogsIdr: 4_000_000, opexIdr: 1_900_000 }),
      payroll: async () => 3_000_000,
      governance: async () => null,
      ...over,
    });
    const svcWith = (r: InMemoryOrderRepository, port: unknown) =>
      new ReportService(
        r,
        reportTestConfig(),
        undefined,
        undefined,
        undefined,
        undefined,
        port as never,
      );

    const withRevenue = async (r: InMemoryOrderRepository, depot: string, total: number) => {
      const o = await r.create({ ...orderData({ depotId: depot, total }) });
      r.rows.find((x) => x.id === o.id)!.createdAt = new Date('2026-07-10T02:00:00.000Z');
      r.rows.find((x) => x.id === o.id)!.status = OrderStatus.DELIVERED;
    };

    it('subtracts goods, payroll and operating cost, and shows the arithmetic', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      await withRevenue(r, depot, 12_000_000);

      const rep = await svcWith(r, costsPort()).reportsDepotMonthly(depot, '2026-07', true);
      expect(rep.revenueIdr).toBe(12_000_000);
      expect(rep.netCashFlowIdr).toBe(12_000_000 - 4_000_000 - 3_000_000 - 1_900_000);
      expect(rep.netProfitIdr).toBe(rep.netCashFlowIdr);
      expect(rep.profitBreakdown).toEqual({
        revenueIdr: 12_000_000,
        cogsIdr: 4_000_000,
        payrollIdr: 3_000_000,
        opexIdr: 1_900_000,
      });
      expect(rep.payVisible).toBe(true);
    });

    /*
     * Owner decision 2026-11-19: payroll and every figure net of it are payrollRead's. A depot
     * head reads this review without it. Payroll is not even asked for, so net cash flow and net
     * profit cannot be computed, and cogs/opex alone cannot be subtracted into a payroll figure.
     */
    it('without payrollRead: no payroll asked, no net figures, and it says why', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      await withRevenue(r, depot, 12_000_000);
      const payroll = jest.fn(async () => 3_000_000);

      const rep = await svcWith(r, costsPort({ payroll })).reportsDepotMonthly(depot, '2026-07', false);
      expect(payroll).not.toHaveBeenCalled();
      expect(rep.profitBreakdown.payrollIdr).toBeNull();
      expect(rep.netCashFlowIdr).toBeNull();
      expect(rep.netProfitIdr).toBeNull();
      expect(rep.revenueIdr).toBe(12_000_000);
      expect(rep.payVisible).toBe(false);
    });

    it('the depot compare is held to the same rule', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      await withRevenue(r, depot, 12_000_000);
      const payroll = jest.fn(async () => 3_000_000);
      const range = {
        from: new Date('2026-06-30T17:00:00.000Z'),
        to: new Date('2026-07-31T17:00:00.000Z'),
      };
      const hidden = await svcWith(r, costsPort({ payroll })).reportsDepotCompare([depot], range, false);
      expect(payroll).not.toHaveBeenCalled();
      expect(hidden.depots[0]!.netProfitIdr).toBeNull();
      expect(hidden.payVisible).toBe(false);
      const shown = await svcWith(r, costsPort({ payroll })).reportsDepotCompare([depot], range, true);
      expect(shown.depots[0]!.netProfitIdr).not.toBeNull();
    });

    it('subtracts payroll only when the window is exactly one WIB month', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      await withRevenue(r, depot, 12_000_000);
      const payroll = jest.fn(async () => 3_000_000);
      const svc = svcWith(r, costsPort({ payroll }));
      const monthRange = {
        from: new Date('2026-06-30T17:00:00.000Z'),
        to: new Date('2026-07-31T17:00:00.000Z'),
      };
      const month = await svc.reportsDepotCompare([depot], monthRange, true);
      expect(payroll).toHaveBeenCalledWith(depot, '2026-07');
      expect(month.depots[0]!.netProfitIdr).not.toBeNull();

      payroll.mockClear();
      const twoWeeks = await svc.reportsDepotCompare(
        [depot],
        { from: monthRange.from, to: new Date('2026-07-15T17:00:00.000Z') },
        true,
      );
      expect(payroll).not.toHaveBeenCalled();
      expect(twoWeeks.depots[0]!.netProfitIdr).toBeNull();
    });

    it('asks hr for the reported month, not for whatever month it is today', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      const payroll = jest.fn(async () => 3_000_000);
      await svcWith(r, costsPort({ payroll })).reportsDepotMonthly(depot, '2026-07', true);
      expect(payroll).toHaveBeenCalledWith(depot, '2026-07');
    });

    /*
     * Fail-closed, and this is the test that matters. Reading an unreachable hr-service as
     * "payroll was zero" publishes a profit inflated by the depot's entire wage bill — and
     * it looks exactly like a good month.
     */
    it.each([
      ['depot-service could not answer', { costs: async () => null }],
      ['hr-service could not answer', { payroll: async () => null }],
    ])('reports null net profit when %s, never a partial subtraction', async (_label, over) => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      await withRevenue(r, depot, 12_000_000);

      const rep = await svcWith(r, costsPort(over)).reportsDepotMonthly(depot, '2026-07', true);
      expect(rep.netProfitIdr).toBeNull();
      // The breakdown still ships: knowing WHICH half failed is what turns "—" from a dead
      // end into something an operator can chase.
      expect(rep.profitBreakdown.revenueIdr).toBe(12_000_000);
      const missing = [rep.profitBreakdown.cogsIdr, rep.profitBreakdown.payrollIdr].filter(
        (v) => v === null,
      );
      expect(missing.length).toBeGreaterThan(0);
    });

    it('reports null with no cost port wired at all', async () => {
      const r = new InMemoryOrderRepository();
      const rep = await new ReportService(r, reportTestConfig()).reportsDepotMonthly(
        randomUUID(),
        '2026-07', true,
      );
      expect(rep.netProfitIdr).toBeNull();
      expect(rep.profitBreakdown).toEqual({
        revenueIdr: 0,
        cogsIdr: null,
        opexIdr: null,
        payrollIdr: null,
      });
    });

    it('reports a loss as a negative number rather than flooring at zero', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      await withRevenue(r, depot, 1_000_000);
      const rep = await svcWith(r, costsPort()).reportsDepotMonthly(depot, '2026-07', true);
      expect(rep.netProfitIdr).toBe(1_000_000 - 8_900_000);
    });
  });

  /*
   * S2. `dashboard/compare` had three of its five rows as `value: () => null` in the CLIENT,
   * with a comment saying order-service could not join them. It still cannot — so it asks
   * the three services that own them. A comparison screen where three of five rows are
   * permanently "—" is a screen nobody opens.
   */
  describe('cross-depot compare — the three columns that were permanently "—"', () => {
    const RANGE = {
      from: new Date('2026-06-30T17:00:00.000Z'),
      to: new Date('2026-07-31T17:00:00.000Z'),
    };

    const build = (r: InMemoryOrderRepository) =>
      new ReportService(
        r,
        reportTestConfig(),
        { gallonReturns: async () => ({ gallons: 20, damaged: 4 }) } as never,
        undefined,
        undefined,
        { onTimeRate: async () => 0.912 } as never,
        {
          costs: async () => ({ cogsIdr: 4_000_000, opexIdr: 1_900_000 }),
          payroll: async () => 3_000_000,
        } as never,
      );

    it('fills SLA, wastage and net profit per depot', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      const o = await r.create({ ...orderData({ depotId: depot, total: 12_000_000 }) });
      r.rows.find((x) => x.id === o.id)!.createdAt = new Date('2026-07-10T02:00:00.000Z');

      const rep = await build(r).reportsDepotCompare([depot], RANGE, true);
      expect(rep.depots[0]).toEqual({
        depotId: depot,
        orders: 1,
        revenueIdr: 12_000_000,
        slaPct: 91.2,
        wastageGallons: 4,
        netProfitIdr: 12_000_000 - 4_000_000 - 3_000_000 - 1_900_000,
      });
    });

    /*
     * An open window cannot be asked about. SLA, costs and returns are all range reads, and
     * an unbounded compare would quietly charge one column with a depot's whole history
     * while the revenue beside it covered every order ever placed — two columns describing
     * different spans of time, side by side, with nothing saying so.
     */
    it('keeps the two order-owned columns and nulls the rest when the window is open', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      await r.create({ ...orderData({ depotId: depot, total: 50_000 }) });

      const rep = await build(r).reportsDepotCompare([depot], {}, true);
      expect(rep.depots[0]).toMatchObject({
        orders: 1,
        revenueIdr: 50_000,
        slaPct: null,
        wastageGallons: null,
        netProfitIdr: null,
      });
    });

    it('nulls a depot column whose owning service went quiet, without dropping the row', async () => {
      const r = new InMemoryOrderRepository();
      const depot = randomUUID();
      const svc = new ReportService(
        r,
        reportTestConfig(),
        { gallonReturns: async () => null } as never,
        undefined,
        undefined,
        { onTimeRate: async () => null } as never,
        { costs: async () => null, payroll: async () => null } as never,
      );

      const rep = await svc.reportsDepotCompare([depot], RANGE, true);
      // The row is still there — a depot missing from a comparison reads as a depot that
      // sold nothing, which is a different and much worse claim.
      expect(rep.depots).toHaveLength(1);
      expect(rep.depots[0]).toMatchObject({
        orders: 0,
        slaPct: null,
        wastageGallons: null,
        netProfitIdr: null,
      });
    });
  });

  // The export behind the button that used to do nothing. It must show the SAME day the
  // report shows, and it must carry cancelled orders — a file that drops them silently
  // cannot be reconciled against the till.
  it('exports the day order by order, cancelled rows included and flagged', async () => {
    const r = new InMemoryOrderRepository();
    const svc = new ReportService(r, reportTestConfig());
    const depot = randomUUID();
    const day = '2026-07-15';
    const items = [
      {
        productId: randomUUID(),
        productName: 'Galon 19L',
        sku: 'G19',
        unit: 'Galon',
        volumeMl: 19000,
        isGallon: true,
        unitPrice: 20000,
        quantity: 2,
        lineTotal: 40000,
      },
    ];
    const kept = await r.create({ ...orderData({ depotId: depot, total: 40000 }), items });
    const gone = await r.create({ ...orderData({ depotId: depot, total: 40000 }), items });
    const yesterday = await r.create({ ...orderData({ depotId: depot, total: 40000 }), items });
    r.rows.find((x) => x.id === kept.id)!.createdAt = new Date('2026-07-14T17:00:00.000Z'); // 00:00 WIB
    r.rows.find((x) => x.id === gone.id)!.createdAt = new Date(`${day}T02:00:00.000Z`); // 09:00 WIB
    r.rows.find((x) => x.id === yesterday.id)!.createdAt = new Date('2026-07-14T16:59:00.000Z');
    await r.applyStatus(gone.id, OrderStatus.CREATED, OrderStatus.CANCELLED, null, null);

    const rows = await svc.depotDailyRows(depot, day);

    expect(rows.map((x) => x.orderNumber)).toEqual([kept.orderNumber, gone.orderNumber]);
    expect(rows[1]).toMatchObject({ cancelled: true, gallons: 2, totalIdr: 40000 });
    expect(rows[0]).toMatchObject({ cancelled: false, recipientName: kept.recipientName });
  });

  /*
   * K-2. The export's own doc said it "reads the exact window depotDaily reads" while
   * reading a UTC one. Both now come from the same private `dayWindow`, and this test is
   * what keeps them there: it asserts the file and the screen agree order-for-order,
   * including the two WIB edges, rather than asserting either window's shape.
   */
  it('exports exactly the orders the daily report counted, edges included', async () => {
    const r = new InMemoryOrderRepository();
    const svc = new ReportService(r, reportTestConfig());
    const depot = randomUUID();
    const place = async (iso: string) => {
      const o = await r.create({ ...orderData({ depotId: depot, total: 50000 }) });
      const row = r.rows.find((x) => x.id === o.id)!;
      row.status = OrderStatus.DELIVERED;
      row.createdAt = new Date(iso);
    };
    await place('2026-07-14T17:00:00.000Z'); // 00:00 WIB on the 15th — in
    await place('2026-07-15T16:59:00.000Z'); // 23:59 WIB on the 15th — in
    await place('2026-07-14T16:59:00.000Z'); // 23:59 WIB on the 14th — out
    await place('2026-07-15T17:00:00.000Z'); // 00:00 WIB on the 16th — out

    const report = await svc.depotDaily(depot, '2026-07-15');
    const rows = await svc.depotDailyRows(depot, '2026-07-15');
    expect(rows).toHaveLength(report.orders);
    expect(rows.reduce((s, x) => s + x.totalIdr, 0)).toBe(report.revenueIdr);
  });

  it('defaults the export to the same WIB today the report defaults to', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-08-03T19:00:00Z')); // 02:00 WIB, 4 Aug
    try {
      const r = new InMemoryOrderRepository();
      const svc = new ReportService(r, reportTestConfig());
      const depot = randomUUID();
      const o = await r.create({ ...orderData({ depotId: depot, total: 50000 }) });
      r.rows.find((x) => x.id === o.id)!.createdAt = new Date('2026-08-03T19:30:00Z');

      expect((await svc.depotDaily(depot)).date).toBe('2026-08-04');
      // A UTC default would have asked for 2026-08-03 and returned nothing.
      expect(await svc.depotDailyRows(depot)).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('prints the PDF for the day the report resolved, not a second "today"', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-08-03T19:00:00Z')); // 02:00 WIB, 4 Aug
    try {
      const r = new InMemoryOrderRepository();
      const svc = new ReportService(r, reportTestConfig());
      const depot = randomUUID();
      const o = await r.create({ ...orderData({ depotId: depot, total: 50000 }) });
      r.rows.find((x) => x.id === o.id)!.createdAt = new Date('2026-08-03T19:30:00Z');
      const rowsSpy = jest.spyOn(svc, 'depotDailyRows');

      const { file, day } = await svc.depotDailyPdf(depot, undefined, 'Depot A');

      expect(day).toBe('2026-08-04');
      // The rows are asked for the resolved day, so totals and orders cannot straddle midnight.
      expect(rowsSpy).toHaveBeenCalledWith(depot, '2026-08-04');
      expect(file.subarray(0, 5).toString()).toBe('%PDF-');
    } finally {
      jest.useRealTimers();
    }
  });

  // H-16: the window used to be [date T00:00Z, +24h) — which is 07:00 WIB to 07:00 WIB.
  // An order at 01:00 WIB fell into the PREVIOUS day's report and one at 03:00 WIB the
  // next morning was counted as today's, so the depot's daily revenue was wrong twice
  // over. Both edges are asserted, because fixing only one just moves the error.
  it('counts a WIB calendar day, not a UTC one', async () => {
    const r = new InMemoryOrderRepository();
    const svc = new ReportService(r, reportTestConfig());
    const depot = randomUUID();

    const place = async (iso: string) => {
      const o = await r.create({ ...orderData({ depotId: depot, total: 50000 }) });
      const row = r.rows.find((x) => x.id === o.id)!;
      row.status = OrderStatus.DELIVERED;
      row.createdAt = new Date(iso);
    };
    await place('2026-07-14T18:00:00.000Z'); // 01:00 WIB on the 15th → counts
    await place('2026-07-15T20:00:00.000Z'); // 03:00 WIB on the 16th → does not

    const rep = await svc.depotDaily(depot, '2026-07-15');
    expect(rep.orders).toBe(1);
    expect(rep.revenueIdr).toBe(50000);
  });

  it('defaults to the WIB today when no date is given', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-08-03T19:00:00Z')); // 02:00 WIB, 4 Aug
    try {
      const svc = new ReportService(new InMemoryOrderRepository(), reportTestConfig());
      expect((await svc.depotDaily(randomUUID())).date).toBe('2026-08-04');
    } finally {
      jest.useRealTimers();
    }
  });

  it('composes a depot weekly report: revenueByDay, topProducts and a driverName topCourier', async () => {
    const r = new InMemoryOrderRepository();
    const svc = new ReportService(r, reportTestConfig());
    const depot = randomUUID();
    const from = new Date('2026-07-10T00:00:00.000Z');
    const to = new Date('2026-07-17T00:00:00.000Z');
    const mk = async (dayIso: string, total: number, qty: number, driver: string | null) => {
      const o = await r.create({
        ...orderData({ depotId: depot, total }),
        items: [
          {
            productId: randomUUID(),
            productName: 'Galon 19L',
            sku: 'G19',
            unit: 'Galon',
            volumeMl: 19000,
            isGallon: true,
            unitPrice: 20000,
            quantity: qty,
            lineTotal: total,
          },
        ],
      });
      const row = r.rows.find((x) => x.id === o.id)!;
      row.createdAt = new Date(dayIso);
      row.status = OrderStatus.DELIVERED;
      row.driverName = driver;
    };
    await mk('2026-07-11T02:00:00.000Z', 40000, 2, 'Budi');
    await mk('2026-07-11T05:00:00.000Z', 20000, 1, 'Budi');
    await mk('2026-07-13T05:00:00.000Z', 30000, 1, 'Sari');

    const rep = await svc.depotWeekly(depot, from, to);
    expect(rep.orders).toBe(3);
    expect(rep.revenueIdr).toBe(90000);
    expect(rep.avgPerDayIdr).toBe(Math.round(90000 / 7));
    expect(rep.revenueByDay).toEqual([
      { day: '2026-07-11', revenueIdr: 60000 },
      { day: '2026-07-13', revenueIdr: 30000 },
    ]);
    expect(rep.topProducts[0]).toEqual({ label: 'Galon 19L', qty: 4 });
    expect(rep.topCourier).toEqual({ name: 'Budi', delivered: 2 }); // most deliveries
    expect(rep).not.toHaveProperty('slaOnTimePct');
  });

  /*
   * A voided counter sale is money handed back across the till. The repository already
   * excludes VOIDED from every aggregate it owns (H-14), but these four composites filtered
   * only CANCELLED on the rows they fetch — so a reversed sale still counted as an order and
   * as revenue on the daily, weekly, monthly and compare screens, and the depot looked busier
   * by exactly what it had refunded.
   */
  describe('a voided counter sale is not an order and not revenue', () => {
    const day = '2026-07-15';
    const setup = async () => {
      const r = new InMemoryOrderRepository();
      const svc = new ReportService(r, reportTestConfig());
      const depot = randomUUID();
      const mk = async (total: number) => {
        const o = await r.create({
          ...orderData({ depotId: depot, total }),
          isWalkIn: true,
          status: OrderStatus.COMPLETED,
        });
        r.rows.find((x) => x.id === o.id)!.createdAt = new Date(`${day}T03:00:00.000Z`);
        return o;
      };
      await mk(40000);
      const voided = await mk(60000);
      r.rows.find((x) => x.id === voided.id)!.status = OrderStatus.VOIDED;
      return { svc, depot };
    };

    it('is left out of the daily report', async () => {
      const { svc, depot } = await setup();
      const rep = await svc.depotDaily(depot, day);
      expect(rep.orders).toBe(1);
      expect(rep.revenueIdr).toBe(40000);
    });

    it('is left out of the weekly report', async () => {
      const { svc, depot } = await setup();
      const rep = await svc.depotWeekly(
        depot,
        new Date('2026-07-10T00:00:00.000Z'),
        new Date('2026-07-17T00:00:00.000Z'),
      );
      expect(rep.orders).toBe(1);
      expect(rep.revenueIdr).toBe(40000);
    });

    it('is left out of the monthly review', async () => {
      const { svc, depot } = await setup();
      const rep = await svc.reportsDepotMonthly(depot, '2026-07', true);
      expect(rep.orders).toBe(1);
      expect(rep.revenueIdr).toBe(40000);
      expect(rep.activeCustomers).toBe(1);
    });

    it('is left out of the cross-depot comparison', async () => {
      const { svc, depot } = await setup();
      const cmp = await svc.reportsDepotCompare([depot], {
        from: new Date('2026-07-01T00:00:00.000Z'),
        to: new Date('2026-08-01T00:00:00.000Z'),
      }, true);
      expect(cmp.depots[0]).toMatchObject({ orders: 1, revenueIdr: 40000 });
    });
  });

  describe('busy hours', () => {
    const day = '2026-07-15';
    const mk = async (
      r: InMemoryOrderRepository,
      depot: string,
      iso: string,
      total: number,
      status: OrderStatus = OrderStatus.COMPLETED,
    ) => {
      const o = await r.create({ ...orderData({ depotId: depot, total }), status });
      r.rows.find((x) => x.id === o.id)!.createdAt = new Date(iso);
    };

    it('spreads the day over all 24 business-zone hours, empty hours as zeros', async () => {
      const r = new InMemoryOrderRepository();
      const svc = new ReportService(r, reportTestConfig());
      const depot = randomUUID();
      await mk(r, depot, '2026-07-15T01:30:00.000Z', 30000); // 08:30 WIB
      await mk(r, depot, '2026-07-15T01:45:00.000Z', 20000); // 08:45 WIB
      await mk(r, depot, '2026-07-15T10:15:00.000Z', 10000); // 17:15 WIB
      await mk(r, depot, '2026-07-14T17:30:00.000Z', 5000); // 00:30 WIB on the 15th, 17:30 in UTC

      const rep = await svc.depotDaily(depot, day);
      expect(rep.byHour).toHaveLength(24);
      expect(rep.byHour.map((h) => h.hour)).toEqual(Array.from({ length: 24 }, (_, i) => i));
      expect(rep.byHour[8]).toEqual({ hour: 8, orders: 2, revenueIdr: 50000 });
      expect(rep.byHour[17]).toEqual({ hour: 17, orders: 1, revenueIdr: 10000 });
      // The zone is the point: 17:30 UTC is the small hours of the depot's own day.
      expect(rep.byHour[0]).toEqual({ hour: 0, orders: 1, revenueIdr: 5000 });
      expect(rep.byHour[12]).toEqual({ hour: 12, orders: 0, revenueIdr: 0 });
      // The hours add up to the day — they are the same orders, cut differently.
      expect(rep.byHour.reduce((s, h) => s + h.orders, 0)).toBe(rep.orders);
      expect(rep.byHour.reduce((s, h) => s + h.revenueIdr, 0)).toBe(rep.revenueIdr);
    });

    it('leaves cancelled and voided orders out of every hour', async () => {
      const r = new InMemoryOrderRepository();
      const svc = new ReportService(r, reportTestConfig());
      const depot = randomUUID();
      await mk(r, depot, '2026-07-15T01:30:00.000Z', 30000);
      await mk(r, depot, '2026-07-15T01:40:00.000Z', 99000, OrderStatus.CANCELLED);
      await mk(r, depot, '2026-07-15T01:50:00.000Z', 88000, OrderStatus.VOIDED);

      const rep = await svc.depotDaily(depot, day);
      expect(rep.byHour[8]).toEqual({ hour: 8, orders: 1, revenueIdr: 30000 });
    });

    it('adds up the same hour across the days of a week', async () => {
      const r = new InMemoryOrderRepository();
      const svc = new ReportService(r, reportTestConfig());
      const depot = randomUUID();
      await mk(r, depot, '2026-07-11T02:00:00.000Z', 40000); // 09:00 WIB
      await mk(r, depot, '2026-07-13T02:20:00.000Z', 25000); // 09:20 WIB
      await mk(r, depot, '2026-07-13T09:00:00.000Z', 15000); // 16:00 WIB

      const rep = await svc.depotWeekly(
        depot,
        new Date('2026-07-10T00:00:00.000Z'),
        new Date('2026-07-17T00:00:00.000Z'),
      );
      expect(rep.byHour).toHaveLength(24);
      expect(rep.byHour[9]).toEqual({ hour: 9, orders: 2, revenueIdr: 65000 });
      expect(rep.byHour[16]).toEqual({ hour: 16, orders: 1, revenueIdr: 15000 });
      expect(rep.byHour.filter((h) => h.orders > 0)).toHaveLength(2);
    });

    it('is 24 zeros for a depot that sold nothing, not an empty list', async () => {
      const svc = new ReportService(new InMemoryOrderRepository(), reportTestConfig());
      const rep = await svc.depotDaily(randomUUID(), day);
      expect(rep.byHour).toHaveLength(24);
      expect(rep.byHour.every((h) => h.orders === 0 && h.revenueIdr === 0)).toBe(true);
    });
  });

  describe('sales per cashier', () => {
    const day = '2026-07-15';
    const at = new Date(`${day}T03:00:00.000Z`);

    const counter = async (
      r: InMemoryOrderRepository,
      depot: string,
      total: number,
      cashier: { id: string; label: string } | null,
      status: OrderStatus = OrderStatus.COMPLETED,
      walkIn = true,
    ) => {
      const o = await r.create({
        ...orderData({ depotId: depot, total }),
        isWalkIn: walkIn,
        status,
        ...(cashier ? { cashierId: cashier.id, cashierLabel: cashier.label } : {}),
      });
      r.rows.find((x) => x.id === o.id)!.createdAt = at;
    };

    it('groups counter sales by the person who rang them, biggest first', async () => {
      const r = new InMemoryOrderRepository();
      const svc = new ReportService(r, reportTestConfig());
      const depot = randomUUID();
      const budi = { id: 'c-budi', label: '0811' };
      const sari = { id: 'c-sari', label: '0822' };
      await counter(r, depot, 40000, budi);
      await counter(r, depot, 10000, budi);
      await counter(r, depot, 20000, sari);

      const rep = await svc.depotDaily(depot, day);
      expect(rep.perCashier).toEqual([
        { cashierId: 'c-budi', label: '0811', orders: 2, revenueIdr: 50000, newBuyers: 2 },
        { cashierId: 'c-sari', label: '0822', orders: 1, revenueIdr: 20000, newBuyers: 1 },
      ]);
    });

    // Owner decision 2026-12-20: the report names who rang the sale by account. Labels stored
    // before that held the phone number, or the account id when the token had no phone.
    it('names each cashier by account, hides a stored phone, and never shows an account id', async () => {
      const r = new InMemoryOrderRepository();
      const names = { nameOf: jest.fn(async (id: string) => (id === 'c-budi' ? 'Budi Santoso' : null)) };
      const svc = new ReportService(
        r,
        reportTestConfig(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        names,
      );
      const depot = randomUUID();
      // The release day: one cashier rang sales under the old label and under the new one.
      await counter(r, depot, 40000, { id: 'c-budi', label: '+6281111112222' });
      await counter(r, depot, 10000, { id: 'c-budi', label: '0811****2222' });
      await counter(r, depot, 20000, { id: 'c-sari', label: '+6282233334444' });
      await counter(r, depot, 5000, { id: 'c-anon', label: 'c-anon' });

      const rep = await svc.depotDaily(depot, day);
      expect(rep.perCashier).toEqual([
        { cashierId: 'c-budi', label: 'Budi Santoso', orders: 2, revenueIdr: 50000, newBuyers: 2 },
        { cashierId: 'c-sari', label: '0822****4444', orders: 1, revenueIdr: 20000, newBuyers: 1 },
        { cashierId: 'c-anon', label: 'Kasir tanpa nama', orders: 1, revenueIdr: 5000, newBuyers: 1 },
      ]);
    });

    it('keeps sales rung before the order carried a cashier as their own "not recorded" line', async () => {
      const r = new InMemoryOrderRepository();
      const svc = new ReportService(r, reportTestConfig());
      const depot = randomUUID();
      await counter(r, depot, 30000, { id: 'c-budi', label: '0811' });
      await counter(r, depot, 5000, null);

      const rep = await svc.depotDaily(depot, day);
      expect(rep.perCashier).toEqual([
        { cashierId: 'c-budi', label: '0811', orders: 1, revenueIdr: 30000, newBuyers: 1 },
        // No cashier recorded, so there is nobody to count first-time buyers against.
        { cashierId: null, label: null, orders: 1, revenueIdr: 5000, newBuyers: 0 },
      ]);
    });

    it('counts only counter sales — a delivery has no cashier — and never a voided or cancelled one', async () => {
      const r = new InMemoryOrderRepository();
      const svc = new ReportService(r, reportTestConfig());
      const depot = randomUUID();
      const budi = { id: 'c-budi', label: '0811' };
      await counter(r, depot, 30000, budi);
      await counter(r, depot, 70000, budi, OrderStatus.VOIDED);
      await counter(r, depot, 60000, budi, OrderStatus.CANCELLED);
      await counter(r, depot, 45000, null, OrderStatus.CONFIRMED, false); // a delivery order

      const rep = await svc.depotDaily(depot, day);
      // W7: `orders` and `newBuyers` both leave out the voided sale: it gave the goods and the
      // money back, so it does not use up the cashier's new-customer quota either.
      expect(rep.perCashier).toEqual([
        { cashierId: 'c-budi', label: '0811', orders: 1, revenueIdr: 30000, newBuyers: 1 },
      ]);
    });

    it('is empty when nobody sold at the till, and stays inside the depot and the day', async () => {
      const r = new InMemoryOrderRepository();
      const svc = new ReportService(r, reportTestConfig());
      const depot = randomUUID();
      await counter(r, randomUUID(), 30000, { id: 'c-other', label: '0899' }); // another depot
      const outside = await r.create({
        ...orderData({ depotId: depot, total: 9000 }),
        isWalkIn: true,
        status: OrderStatus.COMPLETED,
        cashierId: 'c-late',
        cashierLabel: '0877',
      });
      r.rows.find((x) => x.id === outside.id)!.createdAt = new Date('2026-07-16T03:00:00.000Z');

      expect((await svc.depotDaily(depot, day)).perCashier).toEqual([]);
    });
  });

  describe('refill vs beli split (#27)', () => {
    const day = '2026-07-15';
    const at = new Date(`${day}T03:00:00.000Z`);
    const galonLine = (quantity: number) => [
      {
        productId: randomUUID(),
        productName: 'Galon 19L',
        sku: 'G19',
        unit: 'Galon',
        volumeMl: 19000,
        isGallon: true,
        unitPrice: 20000,
        quantity,
        lineTotal: 20000 * quantity,
      },
    ];

    const counterSale = async (
      r: InMemoryOrderRepository,
      depot: string,
      quantity: number,
      emptiesReturned: number | null,
      status: OrderStatus = OrderStatus.COMPLETED,
    ) => {
      const o = await r.create({
        ...orderData({ depotId: depot, total: 20000 * quantity }),
        items: galonLine(quantity),
        isWalkIn: true,
        status,
        emptiesReturned,
      } as CreateOrderData);
      r.rows.find((x) => x.id === o.id)!.createdAt = at;
    };

    it('separates full exchange, partial exchange, no exchange and not asked', async () => {
      const r = new InMemoryOrderRepository();
      const svc = new ReportService(r, reportTestConfig());
      const depot = randomUUID();
      await counterSale(r, depot, 3, 3); // refill
      await counterSale(r, depot, 3, 1); // partial
      await counterSale(r, depot, 2, 0); // beli
      await counterSale(r, depot, 1, null); // not asked

      const rep = await svc.depotDaily(depot, day);
      expect(rep.refillSplit).toEqual({ refill: 1, partial: 1, beli: 1, notAsked: 1 });
    });

    it('never counts a voided sale, the same rule every revenue figure here follows', async () => {
      const r = new InMemoryOrderRepository();
      const svc = new ReportService(r, reportTestConfig());
      const depot = randomUUID();
      await counterSale(r, depot, 2, 2, OrderStatus.VOIDED);

      const rep = await svc.depotDaily(depot, day);
      expect(rep.refillSplit).toEqual({ refill: 0, partial: 0, beli: 0, notAsked: 0 });
    });

    it('is all zeros for a depot that sold no galon at the till', async () => {
      const svc = new ReportService(new InMemoryOrderRepository(), reportTestConfig());
      const rep = await svc.depotDaily(randomUUID(), day);
      expect(rep.refillSplit).toEqual({ refill: 0, partial: 0, beli: 0, notAsked: 0 });
    });
  });

  it('compares depots: real orders/revenue, zeroes for empty depots, cancelled excluded', async () => {
    const empty = randomUUID();
    const cmp = await reports.reportsDepotCompare([DEPOT_A, DEPOT_B, empty], {}, true);
    const byId = Object.fromEntries(cmp.depots.map((d) => [d.depotId, d]));
    expect(byId[DEPOT_A]).toMatchObject({ orders: 2, revenueIdr: 80000 });
    expect(byId[DEPOT_B]).toMatchObject({ orders: 1, revenueIdr: 20000 }); // 999999 cancelled excluded
    expect(byId[empty]).toMatchObject({ orders: 0, revenueIdr: 0 }); // requested depot with no orders
  });

  it('aggregates depot ratings: average, star distribution, and recent review cards', async () => {
    const r = new InMemoryOrderRepository();
    const svc = new ReportService(r, reportTestConfig());
    const depot = randomUUID();
    const other = randomUUID();
    const review = async (depotId: string, rating: number, comment: string | null) => {
      const o = await r.create(orderData({ depotId }));
      await r.createReview({
        orderId: o.id,
        customerId: o.customerId,
        rating,
        aspects: [],
        comment,
        tipAmount: 0,
      });
      return o;
    };
    await review(depot, 5, 'Mantap!');
    await review(depot, 5, 'Cepat');
    await review(depot, 4, null);
    const newest = await review(depot, 2, 'Galon bocor');
    await review(other, 1, 'not this depot'); // different depot, excluded

    const rep = await svc.depotRatings(depot, {});

    expect(rep.count).toBe(4);
    expect(rep.average).toBe(4); // (5+5+4+2)/4
    expect(rep.distribution).toEqual({ '1': 0, '2': 1, '3': 0, '4': 1, '5': 2 });
    // Recent is newest-first; the last review seeded (2★) leads.
    expect(rep.recent).toHaveLength(4);
    expect(rep.recent[0]).toMatchObject({ stars: 2, comment: 'Galon bocor' });
    expect(rep.recent[0].customerName).toBe('x');
    // Flow PR-2a: the card names the order and the buyer, so the depot screen can open both.
    expect(rep.recent[0]).toMatchObject({ orderId: newest.id, customerId: newest.customerId });
  });

  it('returns a null average and zeroed distribution for a depot with no reviews', async () => {
    const rep = await reports.depotRatings(randomUUID(), {});
    expect(rep.average).toBeNull();
    expect(rep.count).toBe(0);
    expect(rep.distribution).toEqual({ '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 });
    expect(rep.recent).toEqual([]);
  });

  it('composes a depot monthly review: real orders/revenue/activeCustomers, null sla/profit', async () => {
    const r = new InMemoryOrderRepository();
    const svc = new ReportService(r, reportTestConfig());
    const depot = randomUUID();
    const custX = randomUUID();
    const custY = randomUUID();
    const mk = async (
      customerId: string,
      total: number,
      driver: string | null,
      status: OrderStatus,
    ) => {
      const o = await r.create(orderData({ depotId: depot, customerId, total }));
      const row = r.rows.find((x) => x.id === o.id)!;
      row.createdAt = new Date('2026-05-10T00:00:00.000Z');
      row.status = status;
      row.driverName = driver;
    };
    await mk(custX, 50000, 'Budi', OrderStatus.DELIVERED);
    await mk(custX, 30000, 'Budi', OrderStatus.DELIVERED);
    await mk(custY, 20000, 'Sari', OrderStatus.COMPLETED);
    // A cancelled in-month order and a live out-of-month order must both be excluded.
    const cancelled = await r.create(
      orderData({ depotId: depot, customerId: custY, total: 99999 }),
    );
    r.rows.find((x) => x.id === cancelled.id)!.createdAt = new Date('2026-05-11T00:00:00.000Z');
    await r.applyStatus(cancelled.id, OrderStatus.CREATED, OrderStatus.CANCELLED, null, null);
    // A walk-in sale carries the shared sentinel id: it is not a customer.
    await mk(ANONYMOUS_CUSTOMER_ID, 10000, null, OrderStatus.COMPLETED);
    const other = await r.create(orderData({ depotId: depot, customerId: custX, total: 70000 }));
    r.rows.find((x) => x.id === other.id)!.createdAt = new Date('2026-06-02T00:00:00.000Z');

    const rep = await svc.reportsDepotMonthly(depot, '2026-05', true);
    expect(rep.orders).toBe(4);
    expect(rep.revenueIdr).toBe(110000);
    expect(rep.activeCustomers).toBe(2); // distinct named customers; the walk-in sentinel is not one
    expect(rep.topCourier).toEqual({ name: 'Budi', delivered: 2 });
    expect(rep.netProfitIdr).toBeNull();
    expect(rep.slaPct).toBeNull();
  });

  it('sums shipping billed per depot, ignoring unrouted orders', async () => {
    const r = new InMemoryOrderRepository();
    const svc = new ReportService(r, reportTestConfig());
    const depot = randomUUID();
    await r.create({ ...orderData({ depotId: depot, total: 10000 }), deliveryFee: 5000 });
    await r.create({ ...orderData({ depotId: depot, total: 10000 }), deliveryFee: 7000 });
    await r.create({ ...orderData({ depotId: null, total: 10000 }), deliveryFee: 9000 }); // unrouted, excluded

    const { items } = await svc.shippingByDepot({});
    expect(items).toEqual([{ depotId: depot, shippingBilled: 12000 }]);
  });

  it('averages ratings per depot from real reviews', async () => {
    const r = new InMemoryOrderRepository();
    const svc = new ReportService(r, reportTestConfig());
    const depot = randomUUID();
    const review = async (rating: number) => {
      const o = await r.create(orderData({ depotId: depot }));
      await r.createReview({
        orderId: o.id,
        customerId: o.customerId,
        rating,
        aspects: [],
        comment: null,
        tipAmount: 0,
      });
    };
    await review(5);
    await review(3);

    const { items } = await svc.ratingByDepot({});
    expect(items).toEqual([{ depotId: depot, rating: 4, reviewCount: 2 }]);
  });
});

// The report surface degrades instead of dividing by zero or reading a missing row: these are
// the empty/absent shapes a real depot hits on a quiet week, driven off a stubbed repository
// so the exact aggregate rows can be dictated.
describe('ReportService empty and absent shapes', () => {
  const stub = (over: Record<string, unknown>): ReportService =>
    // ORD-08: no refunds unless a test says so.
    new ReportService({ refundedOnSales: async () => 0, ...over } as never, reportTestConfig());

  it('gives every product a zero share when nothing sold', async () => {
    const svc = stub({
      revenueByProduct: async () => [{ productId: 'p1', productName: 'Galon', qty: 0, revenue: 0 }],
    });
    const out = await svc.revenueByProduct({}, 10);
    expect(out.items[0].share).toBe(0);
  });

  it('echoes both range bounds when the caller supplies them', async () => {
    const from = new Date('2026-05-01T00:00:00.000Z');
    const to = new Date('2026-06-01T00:00:00.000Z');
    const svc = stub({ revenueByProduct: async () => [] });
    const out = await svc.revenueByProduct({ from, to }, 10);
    expect(out).toMatchObject({ from: from.toISOString(), to: to.toISOString() });
  });

  it('reports a cohort that never had a month-0 as zero-sized, not NaN', async () => {
    const svc = stub({
      retentionCohort: async () => [
        { cohort: '2026-01', monthIndex: 0, customers: 10 },
        { cohort: '2026-01', monthIndex: 1, customers: 4 },
        { cohort: '2026-02', monthIndex: 1, customers: 3 }, // no month-0 row
      ],
    });
    const out = await svc.retentionCohort({});
    expect(out.rows[0]).toMatchObject({ label: '2026-01', cohortSize: 10, cells: [1, 0.4] });
    expect(out.rows[1]).toMatchObject({ label: '2026-02', cohortSize: 0, cells: [0, 0] });
  });

  it('nulls a customer summary that has no orders at all', async () => {
    const svc = stub({
      customerLifetime: async () => ({
        orderCount: 0,
        revenue: 0,
        firstOrderAt: null,
        lastOrderAt: null,
      }),
      search: async () => ({ items: [], total: 0 }),
    });
    const out = await svc.customerSummary('c1');
    expect(out).toMatchObject({ firstOrderAt: null, lastOrderAt: null, recentOrders: [] });
  });

  it('defaults the weekly window to the last seven days and omits a courier nobody drove', async () => {
    const svc = stub({
      ordersForDepot: async () => [
        {
          id: 'o1',
          customerId: 'c1',
          status: OrderStatus.DELIVERED,
          total: 20000,
          driverName: null,
          createdAt: new Date(),
          items: [
            {
              productId: 'p1',
              productName: 'Galon 19L',
              unit: 'botol',
              volumeMl: null,
              isGallon: false,
              quantity: 2,
            },
            {
              productId: 'p2',
              productName: 'Tutup',
              unit: 'pcs',
              volumeMl: null,
              isGallon: false,
              quantity: 5,
            },
          ],
        },
      ],
    });
    const out = await svc.depotWeekly('d1');
    expect(out.topCourier).toBeUndefined();
    expect(out.topProducts.map((p) => p.label)).toEqual(['Tutup', 'Galon 19L']);
    expect(new Date(out.to).getTime() - new Date(out.from).getTime()).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('omits the top courier from a month nobody delivered in', async () => {
    const svc = stub({ ordersForDepot: async () => [] });
    const out = await svc.reportsDepotMonthly('d1', '2026-05', true);
    expect(out.topCourier).toBeUndefined();
    expect(out.orders).toBe(0);
    expect(out).toMatchObject({ gallons: 0, prevGallons: 0, gallonsDelta: 0, growthPct: null });
  });

  // Depot SOP §4: the monthly review is read in galon, against last month.
  describe('monthly gallon figures', () => {
    const gallonOrder = (createdAt: string, qty: number, status = OrderStatus.DELIVERED) => ({
      id: `o-${createdAt}-${qty}`,
      customerId: 'c1',
      status,
      total: qty * 20000,
      createdAt: new Date(createdAt),
      items: [
        {
          productId: 'p1',
          productName: 'Air Galon 19L',
          unit: 'Galon 19L',
          volumeMl: 19000,
          isGallon: true,
          quantity: qty,
        },
      ],
    });
    /**
     * Two windows: May 2026 is the reported month, April 2026 the comparison.
     *
     * Split on the instant, not on `getUTCMonth()` — the bounds are WIB midnights, so
     * May's window starts at 2026-04-30T17:00Z and reads as April in UTC.
     */
    const APRIL_MAY_BOUNDARY = new Date('2026-04-15T00:00:00.000Z');
    const withMonths = (may: unknown[], april: unknown[]) =>
      stub({
        ordersForDepot: async (_d: string, range: { from: Date }) =>
          range.from < APRIL_MAY_BOUNDARY ? april : may,
      });

    it('reports this month, last month, the delta and the growth percentage', async () => {
      const svc = withMonths(
        [gallonOrder('2026-05-04T00:00:00.000Z', 90), gallonOrder('2026-05-20T00:00:00.000Z', 30)],
        [gallonOrder('2026-04-10T00:00:00.000Z', 100)],
      );
      const out = await svc.reportsDepotMonthly('d1', '2026-05', true);
      expect(out).toMatchObject({
        gallons: 120,
        prevGallons: 100,
        gallonsDelta: 20,
        growthPct: 20,
      });
    });

    it('reports a fall as a negative delta and a negative percentage', async () => {
      const svc = withMonths(
        [gallonOrder('2026-05-04T00:00:00.000Z', 75)],
        [gallonOrder('2026-04-10T00:00:00.000Z', 100)],
      );
      const out = await svc.reportsDepotMonthly('d1', '2026-05', true);
      expect(out).toMatchObject({ gallonsDelta: -25, growthPct: -25 });
    });

    // Not 0, not Infinity, not "+100%" — there is nothing to grow from.
    it('reports no percentage at all when last month sold nothing', async () => {
      const svc = withMonths([gallonOrder('2026-05-04T00:00:00.000Z', 120)], []);
      const out = await svc.reportsDepotMonthly('d1', '2026-05', true);
      expect(out).toMatchObject({
        gallons: 120,
        prevGallons: 0,
        gallonsDelta: 120,
        growthPct: null,
      });
    });

    it('counts only delivered gallons — a cancelled or in-flight order is not a sale', async () => {
      const svc = withMonths(
        [
          gallonOrder('2026-05-04T00:00:00.000Z', 40),
          gallonOrder('2026-05-05T00:00:00.000Z', 60, OrderStatus.CANCELLED),
          gallonOrder('2026-05-06T00:00:00.000Z', 60, OrderStatus.ON_DELIVERY),
        ],
        [],
      );
      expect((await svc.reportsDepotMonthly('d1', '2026-05', true)).gallons).toBe(40);
    });

    // A finished month averages over its whole length; the CURRENT month only over the
    // days that have happened, or every review opened on the 3rd reads as a collapse.
    it('averages a finished month over its whole length', async () => {
      const svc = withMonths([gallonOrder('2026-05-04T00:00:00.000Z', 310)], []);
      const out = await svc.reportsDepotMonthly('d1', '2026-05', true);
      expect(out.avgGallonsPerDay).toBe(10); // 310 / 31, not 310 / 30
    });

    it('averages the current month over the days elapsed so far', async () => {
      jest.useFakeTimers({
        // 5 August 2026, 10:00 WIB — four full days plus one in progress.
        now: new Date('2026-08-05T03:00:00.000Z'),
        doNotFake: ['nextTick', 'setImmediate'],
      });
      try {
        const svc = stub({
          ordersForDepot: async (_d: string, range: { from: Date }) =>
            range.from < new Date('2026-07-15T00:00:00.000Z')
              ? []
              : [gallonOrder('2026-08-02T00:00:00.000Z', 50)],
        });
        expect((await svc.reportsDepotMonthly('d1', '2026-08', true)).avgGallonsPerDay).toBe(10); // 50 / 5
      } finally {
        jest.useRealTimers();
      }
    });

    it('averages a month that has not started yet as 0 rather than dividing by zero', async () => {
      jest.useFakeTimers({
        now: new Date('2026-08-05T03:00:00.000Z'),
        doNotFake: ['nextTick', 'setImmediate'],
      });
      try {
        const svc = stub({ ordersForDepot: async () => [] });
        expect((await svc.reportsDepotMonthly('d1', '2026-12', true)).avgGallonsPerDay).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  // Behaviour change, deliberate (migration 20260802120000_meter_reading): a gallon is
  // now whatever carries the snapshotted isGallon flag. A bottled line whose PRODUCT
  // NAME merely mentions "Galon" used to be counted as gallons sold by the old
  // /galon/i-over-name heuristic; it is not a gallon of water and no longer counts.
  it('zeroes a reseller who bought nothing, and does not count bottled lines as gallons', async () => {
    const bought = {
      id: 'o1',
      customerId: 'reseller-1',
      status: OrderStatus.DELIVERED,
      total: 90000,
      createdAt: new Date('2026-05-10T00:00:00.000Z'),
      items: [
        {
          productId: 'p1',
          productName: 'Galon 19L',
          unit: 'botol',
          volumeMl: null,
          isGallon: false,
          quantity: 3,
        },
        {
          productId: 'p2',
          productName: 'Tutup',
          unit: 'pcs',
          volumeMl: null,
          isGallon: false,
          quantity: 9,
        },
      ],
    };
    // J12: both reads answer the same rows — this order is at the home depot, so the
    // agen's total and the depot's share are the same number.
    const svc = stub({
      ordersForDepot: async () => [bought],
      ordersForCustomers: async () => [bought],
    });
    const out = await svc.resellerRollup('d1', '2026-05', ['reseller-1', 'reseller-2']);
    // The order still counts (orderCount 1) but contributes 0 gallons: neither line
    // is flagged isGallon, and "Galon 19L" sold by the botol is not a gallon.
    expect(out.rows[0]).toMatchObject({ customerId: 'reseller-1', volumeQty: 0, orderCount: 1 });
    expect(out.rows[1]).toMatchObject({
      customerId: 'reseller-2',
      volumeQty: 0,
      prevVolumeQty: 0,
      orderCount: 0,
      lastOrderAt: null,
    });
  });

  /*
   * J12 · an agen's own volume vanished when they ordered from another depot.
   *
   * The rollup read `ordersForDepot(homeDepot)`, so gallons an agen took from a sibling
   * depot — a stock-out at home, a delivery closer to a customer of theirs — simply were
   * not there. The screen then measured that truncated number against `monthlyTargetQty`,
   * which is the agen's target and not the depot's, and told them they were under.
   *
   * Attainment now counts every delivered gallon they took, wherever it was fulfilled.
   * The home depot's own share is reported ALONGSIDE it rather than instead of it — the
   * depot still needs to know what it sold, and no number that used to be there is gone.
   */
  it('counts an agen gallons from every depot, and still reports the home share', async () => {
    const line = (quantity: number) => [
      {
        productId: 'p1',
        productName: 'Air Galon 19L',
        unit: 'galon',
        volumeMl: 19000,
        isGallon: true,
        quantity,
      },
    ];
    const order = (id: string, depotId: string, quantity: number) => ({
      id,
      customerId: 'reseller-1',
      depotId,
      status: OrderStatus.DELIVERED,
      total: 100000,
      createdAt: new Date('2026-05-10T00:00:00.000Z'),
      items: line(quantity),
    });
    // 30 at home, 20 somewhere else. Their target is 50 — they hit it exactly, and the old
    // rollup said 30.
    const all = [order('o1', 'd1', 30), order('o2', 'd2', 20)];
    const svc = stub({
      ordersForDepot: async (depotId: string) => all.filter((o) => o.depotId === depotId),
      ordersForCustomers: async () => all,
    });

    const out = await svc.resellerRollup('d1', '2026-05', ['reseller-1']);
    expect(out.rows[0]).toMatchObject({
      customerId: 'reseller-1',
      volumeQty: 50,
      volumeAtDepotQty: 30,
      orderCount: 2,
    });
  });
});

// Depot SOP §1: hr-service asks for a month of local day keys; the service must turn
// them into the WIB window and hand the repository the same zone it bucketed by.
describe('ReportService.depotDailyGallons', () => {
  it('converts inclusive local day keys into a [start, next-day-start) WIB window', async () => {
    const depotDailyGallons = jest.fn(async () => [{ day: '2026-07-01', gallons: 130 }]);
    const svc = new ReportService({ depotDailyGallons } as never, reportTestConfig());

    await expect(svc.depotDailyGallons('d1', '2026-07-01', '2026-07-31')).resolves.toEqual([
      { day: '2026-07-01', gallons: 130 },
    ]);
    // WIB is UTC+7, so 1 July 00:00 WIB is 30 June 17:00Z and the exclusive upper bound
    // is 1 August 00:00 WIB — the whole of the 31st, not up to its morning.
    expect(depotDailyGallons).toHaveBeenCalledWith(
      'd1',
      new Date('2026-06-30T17:00:00.000Z'),
      new Date('2026-07-31T17:00:00.000Z'),
      'Asia/Jakarta',
    );
  });
});

// Depot SOP §3: the twice-daily "laporan penjualan siang/sore", sent to each depot.
describe('ReportService.broadcastDailySales', () => {
  const config = { businessTimeZone: 'Asia/Jakarta', alertPhone: '0800-ops' } as OrderConfigService;
  /** 12:00 WIB on 11 August 2026 — nowhere near a midnight boundary, so "today" is not a race. */
  const NOW = new Date('2026-08-11T05:00:00.000Z');
  const gallon = (qty: number, lineTotal: number) => [
    {
      productId: randomUUID(),
      productName: 'Galon 19L',
      sku: 'G19',
      unit: 'Galon',
      volumeMl: 19000,
      isGallon: true,
      unitPrice: lineTotal / qty,
      quantity: qty,
      lineTotal,
    },
  ];

  /** A depot that has sold today: two delivered gallon orders, plus a reversed counter sale. */
  async function seededOrders(depot: string) {
    const repo = new InMemoryOrderRepository();
    const mk = async (total: number, qty: number, status: OrderStatus, walkIn = false) => {
      const o = await repo.create({
        ...orderData({ depotId: depot, total }),
        items: gallon(qty, total),
        isWalkIn: walkIn,
        status,
      });
      repo.rows.find((x) => x.id === o.id)!.createdAt = NOW;
    };
    await mk(700_000, 7, OrderStatus.DELIVERED);
    await mk(550_000, 5, OrderStatus.COMPLETED);
    await mk(90_000, 3, OrderStatus.VOIDED, true); // handed back across the till
    return repo;
  }

  function build(
    contacts: { id: string; name: string; contactPhone: string | null }[] | null,
    overrides: {
      notify?: jest.Mock;
      alertPhone?: string;
      repo?: InMemoryOrderRepository;
      paymentCash?: unknown;
    } = {},
  ) {
    const notify = overrides.notify ?? jest.fn(async () => undefined);
    const directory = { listContacts: jest.fn(async () => contacts) } as never;
    const svc = new ReportService(
      overrides.repo ?? new InMemoryOrderRepository(),
      { ...config, alertPhone: overrides.alertPhone ?? '0800-ops' } as OrderConfigService,
      directory,
      { notify } as never,
      overrides.paymentCash as never,
    );
    return { svc, notify, directory };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ now: NOW });
  });
  afterEach(() => jest.useRealTimers());

  it("sends each depot the day so far — gallons, orders, revenue and the two cash buckets — to the depot's own number", async () => {
    const depot = randomUUID();
    const repo = await seededOrders(depot);
    const paymentCash = {
      cashByOrder: jest.fn(async () => [{ orderId: 'x', amountIdr: 250_000 }]),
      depotCash: jest.fn(async () => 1_000_000),
    };
    const { svc, notify } = build([{ id: depot, name: 'Depot Cikini', contactPhone: '0811' }], {
      repo,
      paymentCash,
    });
    await expect(svc.broadcastDailySales('sore')).resolves.toEqual({
      attempted: 1,
      skipped: 0,
      failed: 0,
      ok: true,
    });
    expect(notify).toHaveBeenCalledWith(
      'DEPOT_SALES_UPDATE',
      '0811',
      {
        slot: 'sore',
        depot: 'Depot Cikini',
        gallons: '12', // 7 + 5 delivered; the voided sale's 3 are not sold gallons
        orders: '2', // the voided counter sale is not an order
        revenue: 'Rp1.250.000', // Rp1.340.000 minus the reversed Rp90.000
        counterCash: 'Rp1.000.000',
        cod: 'Rp250.000',
      },
      null,
      '',
      expect.any(String), // the depot id: crm pushes to that depot's staff with it
    );
  });

  // The morning recap is yesterday's finished day, worded "kemarin", and carries the depot
  // id so crm can push it to the depot's staff.
  it("the 'pagi' slot reports yesterday, labelled kemarin", async () => {
    const { svc, notify } = build([{ id: 'd1', name: 'Depot Cikini', contactPhone: '0811' }]);
    const depotDaily = jest.spyOn(svc, 'depotDaily');
    await svc.broadcastDailySales('pagi');
    expect(notify.mock.calls[0]?.[2]).toMatchObject({ slot: 'kemarin' });
    expect(notify.mock.calls[0]?.[5]).toBe('d1');
    const today = new Date(NOW).getTime();
    const asked = new Date(`${depotDaily.mock.calls[0]?.[1]}T12:00:00Z`).getTime();
    expect(Math.round((today - asked) / 86_400_000)).toBe(1);
  });

  // The number in the message is the number on the screen: both come out of depotDaily, so a
  // rule fixed in one place (the void filter) cannot leave the other stale.
  it('reports exactly what the daily report screen reports for the same day', async () => {
    const depot = randomUUID();
    const repo = await seededOrders(depot);
    const { svc, notify } = build([{ id: depot, name: 'D', contactPhone: '0811' }], { repo });
    const screen = await svc.depotDaily(depot, '2026-08-11');
    await svc.broadcastDailySales('siang');
    const vars = notify.mock.calls[0]?.[2] as Record<string, string>;
    expect(vars.orders).toBe(String(screen.orders));
    expect(vars.gallons).toBe(String(screen.gallonsDelivered));
  });

  // "Kas konter Rp0" would read as a drawer that took nothing; the truth is that
  // payment-service could not be asked.
  it('says "—" for a cash figure it could not read, never a zero', async () => {
    const depot = randomUUID();
    const repo = await seededOrders(depot);
    const { svc, notify } = build([{ id: depot, name: 'D', contactPhone: '0811' }], { repo });
    await svc.broadcastDailySales('siang');
    expect(notify.mock.calls[0]?.[2]).toMatchObject({ counterCash: '—', cod: '—' });
  });

  it('reports a depot that sold nothing as zeros, not as a missing depot', async () => {
    const { svc, notify } = build([{ id: randomUUID(), name: 'Quiet', contactPhone: '0811' }]);
    await svc.broadcastDailySales('siang');
    expect(notify.mock.calls[0]?.[2]).toMatchObject({
      gallons: '0',
      orders: '0',
      revenue: 'Rp0',
    });
  });

  it('counts a depot whose figures cannot be read as failed, and still reports the others', async () => {
    const bad = randomUUID();
    const good = randomUUID();
    const repo = await seededOrders(good);
    const original = repo.ordersForDepot.bind(repo);
    repo.ordersForDepot = async (depotId, range) => {
      if (depotId === bad) throw new Error('db down');
      return original(depotId, range);
    };
    const { svc, notify } = build(
      [
        { id: bad, name: 'Bad', contactPhone: '0811' },
        { id: good, name: 'Good', contactPhone: '0822' },
      ],
      { repo },
    );
    await expect(svc.broadcastDailySales('siang')).resolves.toEqual({
      attempted: 1,
      skipped: 0,
      failed: 1,
      ok: true,
    });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[1]).toBe('0822');
  });

  // A depot with no number of its own is still reported, just to the ops number — dropping
  // it would make an unfilled field look like a depot that sold nothing.
  it('falls back to the ops number when the depot has none', async () => {
    const { svc, notify } = build([{ id: 'd1', name: 'Depot Cikini', contactPhone: null }]);
    await expect(svc.broadcastDailySales('sore')).resolves.toEqual({
      attempted: 1,
      skipped: 0,
      failed: 0,
      ok: true,
    });
    expect(notify.mock.calls[0]?.[1]).toBe('0800-ops');
    expect(notify.mock.calls[0]?.[2]).toMatchObject({ slot: 'sore' });
  });

  it('skips a depot with no number and no ops fallback, rather than throwing', async () => {
    const { svc, notify } = build([{ id: 'd1', name: 'D', contactPhone: null }], {
      alertPhone: '',
    });
    await expect(svc.broadcastDailySales('siang')).resolves.toEqual({
      attempted: 0,
      skipped: 1,
      failed: 0,
      ok: true,
    });
    expect(notify).not.toHaveBeenCalled();
  });

  // One failing depot must not cost the rest of the round. The gallon query is what can
  // actually reject here — `notify` is fail-open and swallows its own errors, which is
  // exactly why the count is called `attempted`.
  it('keeps going when one depot fails', async () => {
    const notify = jest
      .fn()
      .mockRejectedValueOnce(new Error('whatsapp down'))
      .mockResolvedValue(undefined);
    const { svc } = build(
      [
        { id: 'd1', name: 'A', contactPhone: '0811' },
        { id: 'd2', name: 'B', contactPhone: '0822' },
      ],
      { notify },
    );
    await expect(svc.broadcastDailySales('siang')).resolves.toEqual({
      attempted: 1,
      skipped: 0,
      failed: 1,
      ok: true,
    });
  });

  it('does nothing when depot-service cannot answer', async () => {
    const { svc, notify } = build(null);
    await expect(svc.broadcastDailySales('siang')).resolves.toEqual({
      attempted: 0,
      skipped: 0,
      failed: 0,
      ok: false,
    });
    expect(notify).not.toHaveBeenCalled();
  });

  // The ports are optional so every two-argument ReportService in these tests still builds.
  it('does nothing at all when the ports are not wired', async () => {
    const svc = new ReportService(new InMemoryOrderRepository(), config);
    await expect(svc.broadcastDailySales('siang')).resolves.toEqual({
      attempted: 0,
      skipped: 0,
      failed: 0,
      ok: false,
    });
  });
});

// Owner decision, 2026-10-02: imported historical sales count toward revenue-by-depot and
// revenue-by-product. These drive the merge off a fake SalesImportService rather than real
// rows, so the merge logic itself — not the import pipeline already covered elsewhere — is
// what's under test.
describe('ReportService historical-import merge', () => {
  const fakeOrders = (topDepots: unknown, revenueByProduct: unknown) =>
    ({ topDepots: async () => topDepots, revenueByProduct: async () => revenueByProduct }) as never;

  it('adds a depot only present in imported history as its own row', async () => {
    const DEPOT_LIVE = randomUUID();
    const DEPOT_HISTORY_ONLY = randomUUID();
    const salesImport = {
      sumByDepot: async () => [{ depotId: DEPOT_HISTORY_ONLY, orders: 4, revenue: 160000 }],
    } as never;
    const svc = new ReportService(
      fakeOrders(
        [{ depotId: DEPOT_LIVE, orderCount: 2, revenue: 50000, commissionBase: 50000 }],
        [],
      ),
      reportTestConfig(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      salesImport,
    );
    const { items } = await svc.topDepots({}, 10);
    expect(items).toEqual(
      expect.arrayContaining([
        { depotId: DEPOT_LIVE, orderCount: 2, revenue: 50000, commissionBase: 50000 },
        { depotId: DEPOT_HISTORY_ONLY, orderCount: 4, revenue: 160000, commissionBase: 0 },
      ]),
    );
  });

  it('sums into the SAME depot row rather than duplicating it, and never inflates commissionBase', async () => {
    const DEPOT_A_ID = randomUUID();
    const salesImport = {
      sumByDepot: async () => [{ depotId: DEPOT_A_ID, orders: 3, revenue: 90000 }],
    } as never;
    const svc = new ReportService(
      fakeOrders(
        [{ depotId: DEPOT_A_ID, orderCount: 2, revenue: 50000, commissionBase: 50000 }],
        [],
      ),
      reportTestConfig(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      salesImport,
    );
    const { items } = await svc.topDepots({}, 10);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ depotId: DEPOT_A_ID, orderCount: 5, revenue: 140000 });
    // The live figure, untouched — nothing here pays a franchise owner commission on a
    // sale made before their agreement existed.
    expect(items[0].commissionBase).toBe(50000);
  });

  it('merges a historical product into its live counterpart by case-insensitive label match', async () => {
    const salesImport = {
      sumByProduct: async () => [{ productLabel: 'galon 19l', orders: 10, revenue: 200000 }],
    } as never;
    const svc = new ReportService(
      fakeOrders(
        [],
        [{ productId: 'p1', productName: 'Galon 19L', orderCount: 5, revenue: 100000 }],
      ),
      reportTestConfig(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      salesImport,
    );
    const { items } = await svc.revenueByProduct({}, 10);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ productId: 'p1', orderCount: 15, revenue: 300000 });
  });

  it('gives an unmatched historical label its own row with no real productId', async () => {
    const salesImport = {
      sumByProduct: async () => [
        { productLabel: 'Galon Tua (sistem lama)', orders: 1, revenue: 15000 },
      ],
    } as never;
    const svc = new ReportService(
      fakeOrders([], []),
      reportTestConfig(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      salesImport,
    );
    const { items } = await svc.revenueByProduct({}, 10);
    expect(items).toEqual([
      expect.objectContaining({
        productId: '',
        productName: 'Galon Tua (sistem lama)',
        revenue: 15000,
      }),
    ]);
  });

  /*
   * Insight dashboard audit. Imported history is keyed by a free-text product label with no
   * depot, so it cannot be narrowed to a depot set. A depot-scoped report therefore leaves it
   * out rather than leaking the whole network's history into one depot's numbers.
   */
  it('hands the depot scope to the repository and skips the unscoped product import', async () => {
    const DEPOT_X = randomUUID();
    const revenueByProduct = jest.fn(async () => [
      { productId: 'p1', productName: 'Galon 19L', orderCount: 5, revenue: 100000 },
    ]);
    const sumByProduct = jest.fn(async () => [
      { productLabel: 'galon 19l', orders: 10, revenue: 200000 },
    ]);
    const svc = new ReportService(
      { revenueByProduct } as never,
      reportTestConfig(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { sumByProduct } as never,
    );
    const { items } = await svc.revenueByProduct({}, 10, [DEPOT_X]);
    expect(revenueByProduct).toHaveBeenCalledWith({}, 10, [DEPOT_X]);
    expect(sumByProduct).not.toHaveBeenCalled();
    expect(items).toEqual([expect.objectContaining({ productId: 'p1', revenue: 100000 })]);
  });

  it('still merges the product import for an unscoped (head office) report', async () => {
    const sumByProduct = jest.fn(async () => [
      { productLabel: 'galon 19l', orders: 10, revenue: 200000 },
    ]);
    const svc = new ReportService(
      fakeOrders(
        [],
        [{ productId: 'p1', productName: 'Galon 19L', orderCount: 5, revenue: 100000 }],
      ),
      reportTestConfig(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { sumByProduct } as never,
    );
    const { items } = await svc.revenueByProduct({}, 10);
    expect(sumByProduct).toHaveBeenCalled();
    expect(items[0]).toMatchObject({ revenue: 300000 });
  });

  it('hands the depot scope to the retention cohort query', async () => {
    const DEPOT_X = randomUUID();
    const retentionCohort = jest.fn(async () => []);
    const svc = new ReportService({ retentionCohort } as never, reportTestConfig());
    await svc.retentionCohort({}, [DEPOT_X]);
    expect(retentionCohort).toHaveBeenCalledWith({}, expect.any(String), [DEPOT_X]);
  });

  it('leaves live-only totals untouched when no SalesImportService is wired', async () => {
    const DEPOT_ID = randomUUID();
    const svc = new ReportService(
      fakeOrders([{ depotId: DEPOT_ID, orderCount: 1, revenue: 10000, commissionBase: 10000 }], []),
      reportTestConfig(),
    );
    const { items } = await svc.topDepots({}, 10);
    expect(items).toEqual([
      { depotId: DEPOT_ID, orderCount: 1, revenue: 10000, commissionBase: 10000 },
    ]);
  });

  it('scopes the historical merge to the given depotIds, excluding the rest', async () => {
    const DEPOT_IN = randomUUID();
    const DEPOT_OUT = randomUUID();
    const salesImport = {
      sumByDepot: async () => [
        { depotId: DEPOT_IN, orders: 1, revenue: 10000 },
        { depotId: DEPOT_OUT, orders: 9, revenue: 999999 },
      ],
    } as never;
    const svc = new ReportService(
      fakeOrders([], []),
      reportTestConfig(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      salesImport,
    );
    const { items } = await svc.topDepots({}, 10, [DEPOT_IN]);
    expect(items).toEqual([
      { depotId: DEPOT_IN, orderCount: 1, revenue: 10000, commissionBase: 0 },
    ]);
  });

  it('leaves depot totals untouched when the depotIds filter excludes every historical row', async () => {
    const DEPOT_LIVE = randomUUID();
    const salesImport = {
      sumByDepot: async () => [{ depotId: randomUUID(), orders: 1, revenue: 10000 }],
    } as never;
    const svc = new ReportService(
      fakeOrders([{ depotId: DEPOT_LIVE, orderCount: 1, revenue: 5000, commissionBase: 5000 }], []),
      reportTestConfig(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      salesImport,
    );
    const { items } = await svc.topDepots({}, 10, [DEPOT_LIVE]);
    expect(items).toEqual([
      { depotId: DEPOT_LIVE, orderCount: 1, revenue: 5000, commissionBase: 5000 },
    ]);
  });

  it('leaves product totals untouched when SalesImportService has no historical rows at all', async () => {
    const salesImport = { sumByProduct: async () => [] } as never;
    const svc = new ReportService(
      fakeOrders([], [{ productId: 'p1', productName: 'Galon', orderCount: 1, revenue: 10000 }]),
      reportTestConfig(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      salesImport,
    );
    const { items } = await svc.revenueByProduct({}, 10);
    expect(items).toEqual([
      expect.objectContaining({ productId: 'p1', orderCount: 1, revenue: 10000 }),
    ]);
  });

  it('revenueExportPdf renders a real PDF from the given rows', async () => {
    const svc = new ReportService(fakeOrders([], []), reportTestConfig());
    const pdf = await svc.revenueExportPdf({
      group: 'depot',
      from: '2026-09-01',
      to: '2026-09-30',
      rows: [{ label: 'Depot A', orders: 1, revenue: 10000 }],
    });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });
});
