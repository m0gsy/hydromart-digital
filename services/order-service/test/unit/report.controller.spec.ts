import { BadRequestException } from '@nestjs/common';
import { CAPABILITY_KEY } from '@hydromart/platform';

import { MeterService } from '../../src/application/services/meter.service';
import { ReportController } from '../../src/modules/report.controller';
import { ReportService } from '../../src/application/services/report.service';

// Head office reads every depot: no `depotIds` on the principal means unscoped.
const HQ_USER = { sub: 'hq-1', role: 'HEAD_OFFICE' } as never;

// Each handler is a thin delegate: it maps the query DTO to service args (applying
// toRange / default limit / default granularity branches) and returns the service's value.
// We mock the service and assert both the delegation args and the returned value.

type Mocked = { [K in keyof ReportService]: jest.Mock };

function makeService(): Mocked {
  return {
    sales: jest.fn().mockResolvedValue('sales'),
countingOrderIds: jest.fn().mockResolvedValue(['o1']),
    topCustomers: jest.fn().mockResolvedValue('topCustomers'),
    topDepots: jest.fn().mockResolvedValue('topDepots'),
    shippingByDepot: jest.fn().mockResolvedValue('shipping'),
    refundsByDepot: jest.fn().mockResolvedValue('refunds'),
    ratingByDepot: jest.fn().mockResolvedValue('rating'),
    depotRatings: jest.fn().mockResolvedValue('depotRatings'),
    revenueByProduct: jest.fn().mockResolvedValue('revenue'),
    retentionCohort: jest.fn().mockResolvedValue('retention'),
    depotDaily: jest.fn().mockResolvedValue('daily'),
    depotWeekly: jest.fn().mockResolvedValue('weekly'),
    reportsDepotCompare: jest.fn().mockResolvedValue('compare'),
    reportsDepotMonthly: jest.fn().mockResolvedValue('monthly'),
    depotSalesSummary: jest.fn().mockResolvedValue({ items: [] }),
    depotOrderDays: jest.fn().mockResolvedValue({ items: [] }),
    productRevenueAll: jest.fn().mockResolvedValue({ items: [] }),
    timeAreaAll: jest.fn().mockResolvedValue({ byArea: [] }),
    audienceReach: jest.fn().mockResolvedValue('reach'),
    segmentEstimate: jest.fn().mockResolvedValue('segment'),
    segmentCustomers: jest.fn().mockResolvedValue({ customerIds: ['c1'], truncated: false }),
    exportRows: jest.fn().mockResolvedValue({
      rows: [{ label: 'Depot A', orders: 2, revenue: 5000 }],
      truncated: false,
    }),
    reportTable: jest.fn().mockResolvedValue({ columns: [], rows: [], truncated: false }),
    resellerRollup: jest.fn().mockResolvedValue('rollup'),
    customerSummary: jest.fn().mockResolvedValue('customer'),
    depotDailyRows: jest.fn().mockResolvedValue('dailyRows'),
    depotDailyPdf: jest
      .fn()
      .mockResolvedValue({ file: Buffer.from('%PDF-fake'), day: '2026-08-04' }),
    revenueExportPdf: jest.fn().mockResolvedValue(Buffer.from('%PDF-revenue-fake')),
    depotDailyGallons: jest.fn().mockResolvedValue([]),
    broadcastDailySales: jest.fn().mockResolvedValue({ attempted: 2, skipped: 0 }),
  } as unknown as Mocked;
}

const DEPOT_A = '11111111-1111-4111-8111-111111111111';
const DEPOT_B = '22222222-2222-4222-8222-222222222222';
const kepalaDepot = (depotId: string) =>
  ({ sub: 'kd-1', role: 'KEPALA_DEPOT', phone: '0811', depotId }) as never;
const headOffice = () => ({ sub: 'hq-1', role: 'HEAD_OFFICE', phone: '0822' }) as never;
// A manager's depots are the SET DepotScopeGuard resolved onto the request, not a token claim.
const manager = (...depotIds: string[]) =>
  ({
    sub: 'mgr-1',
    role: 'MANAGER',
    phone: '0833',
    depotId: depotIds[0] ?? null,
    depotIds,
  }) as never;

describe('ReportController', () => {
  let service: Mocked;
  let controller: ReportController;
  const meter = {
    reportTable: jest.fn().mockResolvedValue({ columns: [], rows: [], truncated: false }),
  };

  beforeEach(() => {
    service = makeService();
    controller = new ReportController(
      service as unknown as ReportService,
      meter as unknown as MeterService,
    );
  });

  /*
   * B-8. `depotId` comes from the client and DEPOT_REPORT_ROLES includes KEPALA_DEPOT, so
   * without a check against the CALLER any depot head could export another depot's day —
   * and unlike the aggregate report next to it, this route returns every customer's name
   * and every courier's name, row by row.
   */
  describe('depot-daily/export depot scope', () => {
    it('lets a depot head export their own day', async () => {
      await expect(
        controller.depotDailyExport({ depotId: DEPOT_A } as never, kepalaDepot(DEPOT_A)),
      ).resolves.toBe('dailyRows');
      expect(service.depotDailyRows).toHaveBeenCalledWith(DEPOT_A, undefined);
    });

    it("refuses a depot head asking for another depot's named rows", () => {
      expect(() =>
        controller.depotDailyExport({ depotId: DEPOT_B } as never, kepalaDepot(DEPOT_A)),
      ).toThrow();
      expect(service.depotDailyRows).not.toHaveBeenCalled();
    });

    it('leaves head office able to export any depot', async () => {
      await expect(
        controller.depotDailyExport(
          { depotId: DEPOT_B, date: '2026-08-04' } as never,
          headOffice(),
        ),
      ).resolves.toBe('dailyRows');
      expect(service.depotDailyRows).toHaveBeenCalledWith(DEPOT_B, '2026-08-04');
    });
  });

  /*
   * The PDF carries the same named rows as the export, so it is fenced the same way — and is
   * sent as an attachment named for the day it covers, which the service resolved (a default
   * "today" decided here would be the UTC one).
   */
  describe('depot-daily/pdf', () => {
    const fakeRes = () => ({ setHeader: jest.fn(), send: jest.fn() });

    it('sends the sheet as a PDF attachment named for the resolved day', async () => {
      const res = fakeRes();
      await controller.depotDailyPdf(
        { depotId: DEPOT_A, label: 'Depot A' } as never,
        kepalaDepot(DEPOT_A),
        res as never,
      );
      expect(service.depotDailyPdf).toHaveBeenCalledWith(DEPOT_A, undefined, 'Depot A');
      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
      expect(res.setHeader).toHaveBeenCalledWith(
        'Content-Disposition',
        'attachment; filename="laporan-harian-2026-08-04.pdf"',
      );
      expect(res.send).toHaveBeenCalledWith(Buffer.from('%PDF-fake'));
    });

    it("refuses a depot head asking for another depot's sheet, before rendering anything", async () => {
      const res = fakeRes();
      await expect(
        controller.depotDailyPdf({ depotId: DEPOT_B } as never, kepalaDepot(DEPOT_A), res as never),
      ).rejects.toThrow();
      expect(service.depotDailyPdf).not.toHaveBeenCalled();
      expect(res.send).not.toHaveBeenCalled();
    });

    it('leaves head office able to print any depot', async () => {
      const res = fakeRes();
      await controller.depotDailyPdf(
        { depotId: DEPOT_B, date: '2026-08-04' } as never,
        headOffice(),
        res as never,
      );
      expect(service.depotDailyPdf).toHaveBeenCalledWith(DEPOT_B, '2026-08-04', undefined);
    });
  });

  // The HQ revenue-export table as a PDF — renders the rows the screen already sent,
  // never recomputing them server-side (see revenue-export-pdf.ts for why).
  describe('revenue-export/pdf', () => {
    const fakeRes = () => ({ setHeader: jest.fn(), send: jest.fn() });
    const body = {
      group: 'depot' as const,
      from: '2026-09-01T00:00:00.000Z',
      to: '2026-09-30T00:00:00.000Z',
      rows: [{ label: 'Depot A', orders: 10, revenue: 400000 }],
    };

    it('sends the sheet as a PDF attachment named for the grouping', async () => {
      const res = fakeRes();
      await controller.revenueExportPdf(body as never, res as never);
      expect(service.revenueExportPdf).toHaveBeenCalledWith(body);
      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
      expect(res.setHeader).toHaveBeenCalledWith(
        'Content-Disposition',
        'attachment; filename="pendapatan-depot.pdf"',
      );
      expect(res.send).toHaveBeenCalledWith(Buffer.from('%PDF-revenue-fake'));
    });
  });

  it('sales: defaults granularity to daily and parses an empty range to undefined bounds', async () => {
    await expect(controller.sales({} as never, headOffice())).resolves.toBe('sales');
    expect(service.sales).toHaveBeenCalledWith(
      'daily',
      { from: undefined, to: undefined },
      undefined,
    );
  });

  it('sales: forwards explicit granularity and parses from/to into Dates', async () => {
    await controller.sales(
      {
        granularity: 'monthly',
        from: '2026-01-01',
        to: '2026-02-01',
      } as never,
      headOffice(),
    );
    const [granularity, range] = service.sales.mock.calls[0];
    expect(granularity).toBe('monthly');
    expect(range.from).toBeInstanceOf(Date);
    expect(range.to).toBeInstanceOf(Date);
    expect(range.from.toISOString().slice(0, 10)).toBe('2026-01-01');
  });

  it('topCustomers: defaults limit to 10, then honours an explicit limit', async () => {
    await expect(controller.topCustomers({} as never, headOffice())).resolves.toBe('topCustomers');
    expect(service.topCustomers).toHaveBeenCalledWith(
      { from: undefined, to: undefined },
      10,
      undefined,
    );
    await controller.topCustomers({ limit: 5 } as never, headOffice());
    expect(service.topCustomers).toHaveBeenLastCalledWith(expect.anything(), 5, undefined);
  });

  it('topDepots: defaults limit to 10', async () => {
    await expect(controller.topDepots({} as never, headOffice())).resolves.toBe('topDepots');
    expect(service.topDepots).toHaveBeenCalledWith(
      { from: undefined, to: undefined },
      10,
      undefined,
    );
  });

  /*
   * CA-4-06 / CA-2-15, order-service half. `orderReports` admits MANAGER — a depot-scoped
   * role — and none of these three routes carries a depotId, so DepotScopeGuard had nothing
   * to compare and all three answered with the whole network: every depot's revenue, and the
   * network's highest-spending customers by name.
   */
  describe('network reports narrow to the caller', () => {
    it("scopes a manager's sales, top customers and top depots to their own depots", async () => {
      const mgr = manager(DEPOT_A, DEPOT_B);
      await controller.sales({} as never, mgr);
      await controller.topCustomers({} as never, mgr);
      await controller.topDepots({} as never, mgr);
      expect(service.sales).toHaveBeenCalledWith('daily', expect.anything(), [DEPOT_A, DEPOT_B]);
      expect(service.topCustomers).toHaveBeenCalledWith(expect.anything(), 10, [DEPOT_A, DEPOT_B]);
      expect(service.topDepots).toHaveBeenCalledWith(expect.anything(), 10, [DEPOT_A, DEPOT_B]);
    });

    it('leaves head office unscoped — the network report is still the network', async () => {
      await controller.sales({} as never, headOffice());
      expect(service.sales).toHaveBeenCalledWith('daily', expect.anything(), undefined);
    });

    it('honours an explicit depotIds list (the guard has already vetted it)', async () => {
      await controller.sales({ depotIds: `${DEPOT_A}, ${DEPOT_B}` } as never, headOffice());
      expect(service.sales).toHaveBeenCalledWith('daily', expect.anything(), [DEPOT_A, DEPOT_B]);
    });

    it('refuses a scoped account that is responsible for no depot at all', () => {
      expect(() => controller.sales({} as never, manager())).toThrow();
      expect(service.sales).not.toHaveBeenCalled();
    });
  });

  it('shippingByDepot / refundsByDepot / ratingByDepot: delegate with the parsed range', async () => {
    await expect(controller.shippingByDepot({} as never, headOffice())).resolves.toBe('shipping');
    await expect(controller.refundsByDepot({} as never, headOffice())).resolves.toBe('refunds');
    await expect(controller.ratingByDepot({} as never, headOffice())).resolves.toBe('rating');
    // Head office is network-wide, so the scope it passes is "no filter" — unchanged.
    expect(service.shippingByDepot).toHaveBeenCalledWith(
      { from: undefined, to: undefined },
      undefined,
    );
    expect(service.refundsByDepot).toHaveBeenCalledWith(
      { from: undefined, to: undefined },
      undefined,
    );
    expect(service.ratingByDepot).toHaveBeenCalledWith(
      { from: undefined, to: undefined },
      undefined,
    );
  });

  /*
   * SEC-AUDIT ORD-1. `orderReports` admits MANAGER, a depot-scoped role, and these three
   * carried no depot dimension at all — so a manager over one depot read every depot's
   * shipping bill, refunds and ratings. Their siblings `sales`/`top-customers`/`top-depots`
   * got `reportScope` for exactly this reason; these three were left behind.
   */
  it("scopes a manager's by-depot reports to the depots they are responsible for", async () => {
    const mgr = manager(DEPOT_A, DEPOT_B);
    await controller.shippingByDepot({} as never, mgr);
    await controller.refundsByDepot({} as never, mgr);
    await controller.ratingByDepot({} as never, mgr);
    for (const call of [service.shippingByDepot, service.refundsByDepot, service.ratingByDepot]) {
      expect(call).toHaveBeenCalledWith({ from: undefined, to: undefined }, [DEPOT_A, DEPOT_B]);
    }
  });

  // A scoped account with no depots at all gets a refusal, not the network.
  it('refuses a by-depot report for a manager responsible for nothing', () => {
    expect(() => controller.shippingByDepot({} as never, manager())).toThrow();
  });

  it('depotRatings: forwards depotId and range', async () => {
    await expect(controller.depotRatings({ depotId: 'd1' } as never)).resolves.toBe('depotRatings');
    expect(service.depotRatings).toHaveBeenCalledWith('d1', { from: undefined, to: undefined });
  });

  it('revenueByCategory: delegates to revenueByProduct with default limit 10', async () => {
    await expect(controller.revenueByCategory({} as never, headOffice())).resolves.toBe('revenue');
    expect(service.revenueByProduct).toHaveBeenCalledWith(
      { from: undefined, to: undefined },
      10,
      undefined,
    );
  });

  it('retentionCohort: delegates with the parsed range', async () => {
    await expect(controller.retentionCohort({} as never, headOffice())).resolves.toBe('retention');
    expect(service.retentionCohort).toHaveBeenCalledWith(
      { from: undefined, to: undefined },
      undefined,
    );
  });

  /*
   * Insight dashboard audit. `orderReports` admits MANAGER, a depot-scoped role, and these two
   * were left out of the ORD-1 / CA-4-06 sweep: neither carries a depotId, so a manager over one
   * depot read the whole network's revenue per product and customer retention.
   */
  describe('revenue-by-category and retention-cohort narrow to the caller', () => {
    it("scopes a manager's revenue-by-category and retention-cohort to their own depots", async () => {
      const mgr = manager(DEPOT_A, DEPOT_B);
      await controller.revenueByCategory({} as never, mgr);
      await controller.retentionCohort({} as never, mgr);
      expect(service.revenueByProduct).toHaveBeenCalledWith(expect.anything(), 10, [
        DEPOT_A,
        DEPOT_B,
      ]);
      expect(service.retentionCohort).toHaveBeenCalledWith(expect.anything(), [DEPOT_A, DEPOT_B]);
    });

    it('honours an explicit depotIds list on revenue-by-category', async () => {
      await controller.revenueByCategory(
        { depotIds: `${DEPOT_A}, ${DEPOT_B}` } as never,
        headOffice(),
      );
      expect(service.revenueByProduct).toHaveBeenCalledWith(expect.anything(), 10, [
        DEPOT_A,
        DEPOT_B,
      ]);
    });

    it('refuses a scoped account that is responsible for no depot at all', () => {
      expect(() => controller.revenueByCategory({} as never, manager())).toThrow();
      expect(() => controller.retentionCohort({} as never, manager())).toThrow();
      expect(service.revenueByProduct).not.toHaveBeenCalled();
      expect(service.retentionCohort).not.toHaveBeenCalled();
    });
  });

  it('depotDaily: uses today when no date is supplied, else the given date', async () => {
    await controller.depotDaily({ depotId: 'd1' } as never);
    const [depotId, date] = service.depotDaily.mock.calls[0];
    expect(depotId).toBe('d1');
    // The default moved into the service (H-16): "today" has to be the WIB today, and
    // only the service knows the configured zone. The controller passes the gap through.
    expect(date).toBeUndefined();
    await controller.depotDaily({ depotId: 'd1', date: '2026-03-03' } as never);
    expect(service.depotDaily).toHaveBeenLastCalledWith('d1', '2026-03-03');
  });

  it('depotWeekly: parses optional from/to into Dates (undefined when absent)', async () => {
    await controller.depotWeekly({ depotId: 'd1' } as never);
    expect(service.depotWeekly).toHaveBeenCalledWith('d1', undefined, undefined);
    await controller.depotWeekly({ depotId: 'd1', from: '2026-01-01', to: '2026-01-08' } as never);
    const [, from, to] = service.depotWeekly.mock.calls[1];
    expect(from).toBeInstanceOf(Date);
    expect(to).toBeInstanceOf(Date);
  });

  it('depotCompare: splits, trims and drops blanks from the depotIds CSV', async () => {
    await expect(
      controller.depotCompare({ depotIds: 'd1, d2 ,,d3' } as never, {
        sub: 'u',
        role: 'HEAD_OFFICE',
      } as never),
    ).resolves.toBe('compare');
    expect(service.reportsDepotCompare).toHaveBeenCalledWith(
      ['d1', 'd2', 'd3'],
      { from: undefined, to: undefined },
      true,
    );
  });

  // Owner decision 2026-11-19: net profit is payrollRead's.
  it('depotCompare: a role without payrollRead gets the compare without net profit', async () => {
    await controller.depotCompare({ depotIds: 'd1' } as never, { sub: 'u', role: 'SUPERVISOR' } as never);
    expect(service.reportsDepotCompare).toHaveBeenLastCalledWith(['d1'], expect.anything(), false);
  });

  it('depotMonthly: forwards depotId and month', async () => {
    await expect(
      controller.depotMonthly({ depotId: 'd1', month: '2026-02' } as never, HQ_USER),
    ).resolves.toBe('monthly');
    expect(service.reportsDepotMonthly).toHaveBeenCalledWith('d1', '2026-02', true);
  });

  // The depot head's monthly review: readable for their own depot, refused for any other.
  it('depotMonthly: a depot head reads their own depot and is refused another', async () => {
    const kepala = { sub: 'k1', role: 'KEPALA_DEPOT', depotId: 'd1', depotIds: ['d1'] } as never;
    await expect(
      controller.depotMonthly({ depotId: 'd1', month: '2026-02' } as never, kepala),
    ).resolves.toBe('monthly');
    // ...without the payroll line or anything net of it (owner decision 2026-11-19).
    expect(service.reportsDepotMonthly).toHaveBeenLastCalledWith('d1', '2026-02', false);
    expect(() =>
      controller.depotMonthly({ depotId: 'd2', month: '2026-02' } as never, kepala),
    ).toThrow();
    expect(Reflect.getMetadata(CAPABILITY_KEY, ReportController.prototype.depotMonthly)).toBe(
      'orderReportsDepot',
    );
  });

  it('internalDepotDailyGallons: forwards the day keys and echoes the depotId', async () => {
    service.depotDailyGallons.mockResolvedValue([{ day: '2026-07-01', gallons: 130 }]);
    await expect(
      controller.internalDepotDailyGallons({
        depotId: 'd1',
        from: '2026-07-01',
        to: '2026-07-31',
      } as never),
    ).resolves.toEqual({ depotId: 'd1', days: [{ day: '2026-07-01', gallons: 130 }] });
    expect(service.depotDailyGallons).toHaveBeenCalledWith('d1', '2026-07-01', '2026-07-31');
  });

  it('internalDepotSalesSummary: splits the depot list and reads the window as instants', async () => {
    await controller.internalDepotSalesSummary({
      depotIds: 'd1,d2',
      from: '2026-10-31T17:00:00.000Z',
      to: '2026-11-30T17:00:00.000Z',
    } as never);
    expect(service.depotSalesSummary).toHaveBeenCalledWith(
      { from: new Date('2026-10-31T17:00:00.000Z'), to: new Date('2026-11-30T17:00:00.000Z') },
      ['d1', 'd2'],
    );
  });

  it('internalDepotOrderDays: splits the depot list and reads the window as instants', async () => {
    await controller.internalDepotOrderDays({
      depotIds: 'd1,d2',
      from: '2026-10-31T17:00:00.000Z',
      to: '2026-11-30T17:00:00.000Z',
    } as never);
    expect(service.depotOrderDays).toHaveBeenCalledWith(
      { from: new Date('2026-10-31T17:00:00.000Z'), to: new Date('2026-11-30T17:00:00.000Z') },
      ['d1', 'd2'],
    );
  });

  it('internalProductRevenueAll / internalTimeAreaAll: pass the whole window and the depot list', async () => {
    const q = { depotIds: 'd1,d2', from: '2026-10-31T17:00:00.000Z', to: '2026-11-30T17:00:00.000Z' } as never;
    const range = { from: new Date('2026-10-31T17:00:00.000Z'), to: new Date('2026-11-30T17:00:00.000Z') };
    await controller.internalProductRevenueAll(q);
    await controller.internalTimeAreaAll(q);
    expect(service.productRevenueAll).toHaveBeenCalledWith(range, ['d1', 'd2']);
    expect(service.timeAreaAll).toHaveBeenCalledWith(range, ['d1', 'd2']);
  });

  it('internalDepotCashFlow: asks for the payroll-inclusive month and returns the two figures', async () => {
    service.reportsDepotMonthly.mockResolvedValue({ netRevenueIdr: 900, netCashFlowIdr: null, orders: 3 });
    await expect(
      controller.internalDepotCashFlow({ depotId: 'd1', month: '2026-11' } as never),
    ).resolves.toEqual({ depotId: 'd1', month: '2026-11', netRevenueIdr: 900, netCashFlowIdr: null });
    expect(service.reportsDepotMonthly).toHaveBeenCalledWith('d1', '2026-11', true);
  });

  it('internalDailySalesBroadcast: forwards the slot from the path', async () => {
    await expect(controller.internalDailySalesBroadcast('sore')).resolves.toEqual({
      attempted: 2,
      skipped: 0,
    });
    expect(service.broadcastDailySales).toHaveBeenCalledWith('sore');
  });

  it('internalDailySalesBroadcast: rejects a slot that is not pagi, siang or sore', () => {
    expect(() => controller.internalDailySalesBroadcast('malam')).toThrow(BadRequestException);
    expect(service.broadcastDailySales).not.toHaveBeenCalled();
  });

  it('audienceReach: forwards the depotId', async () => {
    await expect(controller.audienceReach({ depotId: 'd1' } as never)).resolves.toBe('reach');
    expect(service.audienceReach).toHaveBeenCalledWith('d1');
  });

  it('segmentEstimate: passes the whole query through', async () => {
    const q = { depotId: 'd1', recencyDays: 30 } as never;
    await expect(controller.segmentEstimate(q)).resolves.toBe('segment');
    expect(service.segmentEstimate).toHaveBeenCalledWith(q);
  });

  // Same query DTO as the estimate on purpose: crm sizes the audience with one route and
  // resolves it with the other, so a condition either reaches both or neither.
  it('internalSegmentCustomers: passes the same query the estimate takes', async () => {
    const q = { depotId: 'd1', lapsedDays: 60 } as never;
    await expect(controller.internalSegmentCustomers(q)).resolves.toEqual({
      customerIds: ['c1'],
      truncated: false,
    });
    expect(service.segmentCustomers).toHaveBeenCalledWith(q);
  });

  // E-4: `truncated` rides along with the rows, so a report that hit the row cap can say so
  // in the file instead of just stopping.
  it('internalExportRows: passes the rows AND the truncation flag through', async () => {
    const q = { dataset: 'REVENUE_BY_DEPOT', from: '2026-08-01T00:00:00.000Z' } as never;
    await expect(controller.internalExportRows(q)).resolves.toEqual({
      rows: [{ label: 'Depot A', orders: 2, revenue: 5000 }],
      truncated: false,
    });
    expect(service.exportRows).toHaveBeenCalledWith('REVENUE_BY_DEPOT', {
      from: new Date('2026-08-01T00:00:00.000Z'),
      to: undefined,
    });
  });

  it('internalReportTable: forwards the dataset and the window, returns the table as-is', async () => {
    const q = { dataset: 'ORDERS_DETAIL', from: '2026-08-01T00:00:00.000Z' } as never;
    await expect(controller.internalReportTable(q)).resolves.toEqual({
      columns: [],
      rows: [],
      truncated: false,
    });
    expect(service.reportTable).toHaveBeenCalledWith('ORDERS_DETAIL', {
      from: new Date('2026-08-01T00:00:00.000Z'),
      to: undefined,
    });
  });

  it('internalReportTable: METER_READINGS is answered by the meter service, not the order report', async () => {
    const q = { dataset: 'METER_READINGS', to: '2026-09-01T00:00:00.000Z' } as never;
    await controller.internalReportTable(q);
    expect(meter.reportTable).toHaveBeenCalledWith({
      from: undefined,
      to: new Date('2026-09-01T00:00:00.000Z'),
    });
    expect(service.reportTable).not.toHaveBeenCalled();
  });

  it('resellerRollup: splits the customerIds CSV and forwards depot + month', async () => {
    await expect(
      controller.resellerRollup({
        depotId: 'd1',
        month: '2026-02',
        customerIds: 'c1 ,c2',
      } as never),
    ).resolves.toBe('rollup');
    expect(service.resellerRollup).toHaveBeenCalledWith('d1', '2026-02', ['c1', 'c2']);
  });

  it('customer: forwards the path customerId to the 360 summary', async () => {
    await expect(controller.customer('c9')).resolves.toBe('customer');
    expect(service.customerSummary).toHaveBeenCalledWith('c9');
  });

  it('internalCountingOrders answers with the ids that still count (PLP-13)', async () => {
    const out = await controller.internalCountingOrders({ orderIds: ['o1', 'o2'] } as never);
    expect(out).toEqual({ orderIds: ['o1'] });
    expect(service.countingOrderIds).toHaveBeenCalledWith(['o1', 'o2']);
  });

});
