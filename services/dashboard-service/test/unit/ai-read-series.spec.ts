import { BadRequestException, NotFoundException } from '@nestjs/common';

import { AuthenticatedUser } from '@hydromart/platform';

import { CustomerMetricsService, CUSTOMER_METRICS } from '../../src/application/ai-read/customer-metrics';
import { GALLON_METRICS, GallonMetricsService } from '../../src/application/ai-read/gallon-metrics';
import { MONEY_METRICS, MoneyMetricsService } from '../../src/application/ai-read/money-metrics';
import { ReadScope, ReadScopeService } from '../../src/application/ai-read/scope.service';
import { BUCKET_METRICS, MAX_SERIES_DAYS, UNTIL_TIME_METRICS, answerSeries, untilInstant } from '../../src/application/ai-read/series';
import { assertSplittable } from '../../src/application/ai-read/split';
import { DepotSalesRow, InstantRange } from '../../src/application/ports/ai-money-sources.port';
import { DashboardSourcesPort } from '../../src/application/ports/dashboard-sources.port';
import { DashboardService } from '../../src/application/services/dashboard.service';

/*
 * HD-AK1: bucket=day (a series of days), untilTime (an order cut at a clock time), C-01 per day, and
 * split=depot on P-08 and L-07. The sources are stubbed; what is under test is the shape of the answer,
 * the scope of each day, the refusals and the limits.
 */
const D1 = '11111111-1111-4111-8111-111111111111';
const D2 = '22222222-2222-4222-8222-222222222222';
const PT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NOW = new Date('2026-11-25T03:00:00.000Z'); // 10:00 WIB, 25 Nov
const user = (role = 'SUPER_ADMIN'): AuthenticatedUser => ({ sub: 'u1', role, depotId: null }) as unknown as AuthenticatedUser;
const span = (depotId: string, from: string, to: string) => ({ depotId, legalEntityId: PT_A, from, to });
const scopeOf = (spans: ReadScope['spans']): ReadScope => ({
  spans,
  echo: { depotIds: [...new Set(spans.map((s) => s.depotId))].sort(), legalEntityIds: spans.length ? [PT_A] : [] },
});
/** D1 is readable all through; D2 only from 16 Nov. Each question gets the part of that which falls inside its period. */
const GRANTS = [span(D1, '2026-01-01', '2026-12-31'), span(D2, '2026-11-16', '2026-12-31')];
const scopes = (grants = GRANTS) =>
  ({
    resolve: jest.fn(async (_u: unknown, p: { from: string; to: string }) =>
      scopeOf(
        grants.flatMap((g) => {
          const from = g.from > p.from ? g.from : p.from;
          const to = g.to < p.to ? g.to : p.to;
          return from <= to ? [{ ...g, from, to }] : [];
        }),
      ),
    ),
  }) as unknown as ReadScopeService;
/** The WIB day of the day-of-month a source range starts on. */
const domOf = (range: InstantRange): number => new Date(Date.parse(range.from) + 7 * 3_600_000).getUTCDate();
const sale = (depotId: string, o: Partial<DepotSalesRow> = {}): DepotSalesRow => ({
  depotId, orders: 0, revenueIdr: 0, shippingIdr: 0, appOrders: 0, appRevenueIdr: 0, counterOrders: 0, counterRevenueIdr: 0, cancelledOrders: 0, deliveredOrders: 0, ...o,
});
const NAMES = [{ id: D1, code: 'D1' }, { id: D2, code: 'D2' }];

function money(grants = GRANTS) {
  const sources = {
    // one order per depot per day, revenue 1000 x the day of the month
    salesSummary: jest.fn(async (ids: string[], range: InstantRange): Promise<DepotSalesRow[] | null> =>
      ids.map((d) => sale(d, { orders: 1, revenueIdr: domOf(range) * 1000, deliveredOrders: 1, appOrders: 1, appRevenueIdr: domOf(range) * 1000 })),
    ),
    money: jest.fn(async (_kind: string, ids: string[]) => ids.map((depotId) => ({ depotId, channel: 'counter' as const, method: 'CASH', amountIdr: 500, count: 1 }))),
    codPeriod: jest.fn(async () => ({ depositedIdr: 0, expectedIdr: 0, shortfallIdr: 0, surplusIdr: 0, undepositedIdr: 0 })),
    shiftVariance: jest.fn(async () => ({ shifts: 1, shortfallIdr: 0, surplusIdr: 0 })),
  };
  const depots = {
    allDepots: jest.fn(async () => NAMES),
    hrSummaryMany: jest.fn(async (ids: string[]) => ids.map((depotId) => ({ depotId, payrollCount: 3, payrollDraftCount: 0, payrollFinalCount: 3, payrollExpectedCount: 3, activeHeadcount: 3 }))),
  };
  const dashboard = {
    networkPnl: jest.fn(async (_m: string, _t: string, ids: readonly string[]) => ({
      depots: ids.map((depotId) => ({ depotId, netProfitIdr: depotId === D1 ? 200_000 : 125_000 })),
      sources: { depot: 'ok' },
      totals: { revenueIdr: 1_000_000, cogsIdr: 1, payrollIdr: 1, courierCommissionIdr: 0, expenseClaimIdr: 0, refundIdr: 0, netProfitIdr: 325_000 },
    })),
  };
  const service = new MoneyMetricsService(scopes(grants), sources as never, depots as unknown as DashboardSourcesPort, dashboard as unknown as DashboardService);
  const series = (id: string, q: Record<string, string>) => {
    const codes = {}; // one memo per request, as the controller makes it
    return answerSeries(id, MONEY_METRICS, q, NOW, (one) => service.answer(id, user(), one, NOW, codes));
  };
  return { sources, depots, dashboard, service, series, ask: (id: string, q: Record<string, string>, role = 'SUPER_ADMIN') => service.answer(id, user(role), q, NOW) };
}

describe('bucket and untilTime refusals', () => {
  const REG = Object.fromEntries(['P-01', 'P-04', 'P-05', 'P-07', 'U-04', 'G-01', 'C-01', 'K-01'].map((k) => [k, 1]));

  it('lists the metrics of the brief', () => {
    expect([...BUCKET_METRICS].sort()).toEqual(['C-01', 'G-01', 'P-01', 'P-04', 'P-07', 'U-04', 'U-05']);
    expect([...UNTIL_TIME_METRICS].sort()).toEqual(['P-01', 'P-04']);
  });

  it('accepts bucket=day on a series metric, and only on those', () => {
    for (const id of ['P-01', 'P-04', 'P-07', 'U-04', 'G-01', 'C-01']) expect(() => assertSplittable(id, { bucket: 'day' }, REG)).not.toThrow();
    for (const id of ['P-05', 'K-01']) expect(() => assertSplittable(id, { bucket: 'day' }, REG)).toThrow(BadRequestException);
    expect(() => assertSplittable('P-01', { bucket: 'week' }, REG)).toThrow('bucket hanya boleh bernilai day');
  });

  it('accepts untilTime only with period=day on P-01 and P-04', () => {
    expect(() => assertSplittable('P-01', { period: 'day', untilTime: '09:30' }, REG)).not.toThrow();
    expect(() => assertSplittable('P-04', { period: 'day', untilTime: '00:00' }, REG)).not.toThrow();
    expect(() => assertSplittable('P-04', { period: 'day', untilTime: '23:59' }, REG)).not.toThrow();
    for (const id of ['P-07', 'U-04', 'G-01', 'C-01', 'P-05']) {
      expect(() => assertSplittable(id, { period: 'day', untilTime: '09:30' }, REG)).toThrow(BadRequestException);
    }
    for (const q of [{ period: 'month' }, { period: 'week' }, {}, { bucket: 'day' }]) {
      expect(() => assertSplittable('P-01', { ...q, untilTime: '09:30' }, REG)).toThrow('untilTime hanya untuk period=day');
    }
    for (const t of ['24:00', '9:30', '12:60', '09:30:00', '', 'pagi']) {
      expect(() => assertSplittable('P-01', { period: 'day', untilTime: t }, REG)).toThrow('HH:MM');
    }
  });

  it('is a no-op without the options, and an id outside the group is the service 404', () => {
    expect(() => assertSplittable('P-05', {}, REG)).not.toThrow();
    expect(() => assertSplittable('P-99', { bucket: 'day', untilTime: 'x' }, REG)).not.toThrow();
  });

  it('the service refuses them too when it is asked directly', async () => {
    const { ask } = money();
    await expect(ask('P-07', { period: 'day', date: '2026-11-24', untilTime: '09:30' })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('bucket=day (a series of days)', () => {
  it('P-01 answers one entry per day, in date order, each day with the depots readable that day', async () => {
    const { series, sources } = money();
    const a = await series('P-01', { from: '2026-11-14', to: '2026-11-17', bucket: 'day' });
    expect(a).toMatchObject({ metricId: 'P-01', status: 'ok', unit: 'Rp', period: { unit: 'range', from: '2026-11-14', to: '2026-11-17' } });
    // D2 is readable from 16 Nov: 14 and 15 Nov are D1 alone, 16 and 17 Nov are both
    expect(a.value).toEqual({
      days: [
        { date: '2026-11-14', value: 14_000 },
        { date: '2026-11-15', value: 15_000 },
        { date: '2026-11-16', value: 32_000 },
        { date: '2026-11-17', value: 34_000 },
      ],
    });
    expect(a.scope).toEqual({ depotIds: [D1, D2], legalEntityIds: [PT_A] });
    // each day is read as that WIB day alone
    expect(sources.salesSummary).toHaveBeenCalledWith([D1], { from: '2026-11-13T17:00:00.000Z', to: '2026-11-14T17:00:00.000Z' });
    expect(sources.salesSummary).toHaveBeenCalledWith([D1, D2], { from: '2026-11-15T17:00:00.000Z', to: '2026-11-16T17:00:00.000Z' });
    expect(sources.salesSummary).toHaveBeenCalledTimes(4) /* one stretch per day: the 16th and 17th hold both depots in one */;
  });

  it('with split=depot each day is { date, total, byDepot } over the depots of THAT day', async () => {
    const { series } = money();
    const a = await series('P-01', { from: '2026-11-15', to: '2026-11-16', bucket: 'day', split: 'depot' });
    expect(a.value).toEqual({
      days: [
        { date: '2026-11-15', total: 15_000, byDepot: [{ depotId: D1, value: 15_000 }] },
        { date: '2026-11-16', total: 32_000, byDepot: [{ depotId: D1, value: 16_000 }, { depotId: D2, value: 16_000 }] },
      ],
    });
  });

  it.each([
    ['P-04', 1],
    ['P-07', 1],
  ])('%s answers a series of its own single-day answers', async (id, one) => {
    const { series } = money();
    const a = await series(id, { from: '2026-11-14', to: '2026-11-15', bucket: 'day' });
    expect(a.value).toEqual({ days: [{ date: '2026-11-14', value: one }, { date: '2026-11-15', value: one }] });
  });

  it('U-04 and U-05 answer a series too, with split carrying the depot codes', async () => {
    const { series } = money();
    const u5 = await series('U-05', { from: '2026-11-16', to: '2026-11-16', bucket: 'day', split: 'depot' });
    expect(u5.value).toMatchObject({ days: [{ date: '2026-11-16', total: { cashIdr: 1000 }, byDepot: [{ depotId: D1, code: 'D1' }, { depotId: D2, code: 'D2' }] }] });
    const u4 = await series('U-04', { from: '2026-11-14', to: '2026-11-15', bucket: 'day' });
    expect(u4.value).toMatchObject({ days: [{ date: '2026-11-14', value: { collectedIdr: 0 } }, { date: '2026-11-15' }] });
  });

  it('is limited to 62 days: 62 answers, 63 is a 400', async () => {
    const { series, sources } = money();
    const a = await series('P-04', { from: '2026-09-24', to: '2026-11-24', bucket: 'day' });
    expect((a.value as { days: unknown[] }).days).toHaveLength(MAX_SERIES_DAYS);
    expect(sources.salesSummary.mock.calls.length).toBeGreaterThanOrEqual(62);
    await expect(series('P-04', { from: '2026-09-23', to: '2026-11-24', bucket: 'day' })).rejects.toThrow('62 hari');
  });

  it('a day that has not happened yet is belum_ada, never 0, and is not asked', async () => {
    const { series, sources } = money();
    const a = await series('P-04', { from: '2026-11-24', to: '2026-11-27', bucket: 'day' });
    expect((a.value as { days: unknown[] }).days).toEqual([
      { date: '2026-11-24', value: 2 },
      { date: '2026-11-25', value: 2 },
      { date: '2026-11-26', status: 'belum_ada', reason: 'Hari ini belum terjadi.' },
      { date: '2026-11-27', status: 'belum_ada', reason: 'Hari ini belum terjadi.' },
    ]);
    expect(sources.salesSummary).toHaveBeenCalledTimes(2);
    // only future days: nothing to say at all
    const future = await series('P-04', { from: '2026-12-01', to: '2026-12-02', bucket: 'day' });
    expect(future).toMatchObject({ status: 'belum_ada', value: null, reason: 'Rentang ini belum terjadi.' });
  });

  it('a day whose source is down says so, the other days still answer; all down is belum_ada', async () => {
    const { series, sources } = money();
    sources.salesSummary.mockImplementationOnce(async () => null);
    const a = await series('P-04', { from: '2026-11-14', to: '2026-11-15', bucket: 'day' });
    expect((a.value as { days: unknown[] }).days).toEqual([{ date: '2026-11-14', status: 'belum_ada', reason: expect.stringContaining('tidak bisa dibaca') }, { date: '2026-11-15', value: 1 }]);
    sources.salesSummary.mockResolvedValue(null);
    expect(await series('P-04', { from: '2026-11-14', to: '2026-11-15', bucket: 'day' })).toMatchObject({ status: 'belum_ada', value: null });
  });

  it('a day with no depot to read is belum_ada, never 0', async () => {
    const { series } = money([span(D1, '2026-11-15', '2026-12-31')]);
    const a = await series('P-04', { from: '2026-11-14', to: '2026-11-15', bucket: 'day' });
    expect((a.value as { days: unknown[] }).days).toEqual([{ date: '2026-11-14', status: 'belum_ada', reason: expect.stringContaining('Tidak ada depot') }, { date: '2026-11-15', value: 1 }]);
  });

  it('needs from and to, and nothing else for the period', async () => {
    const { series } = money();
    for (const q of <Record<string, string>[]>[{ period: 'day', bucket: 'day' }, { period: 'month', from: '2026-11-01', to: '2026-11-05', bucket: 'day' }, { from: '2026-11-01', bucket: 'day' }, { to: '2026-11-01', bucket: 'day' }, { from: '2026-11-01', to: '2026-11-02', date: '2026-11-01', bucket: 'day' }]) {
      await expect(series('P-04', q)).rejects.toBeInstanceOf(BadRequestException);
    }
    await expect(series('P-04', { from: '2026-11-05', to: '2026-11-01', bucket: 'day' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('an unknown metric is the service 404, with or without bucket', async () => {
    const { series } = money();
    await expect(series('P-99', { from: '2026-11-14', to: '2026-11-15', bucket: 'day' })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('without bucket the answer is the metric own, untouched', async () => {
    const { series, ask } = money();
    const q = { period: 'day', date: '2026-11-16' };
    expect(await series('P-01', q)).toEqual(await ask('P-01', q));
  });
});

describe('bounded series work', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => span(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, '2026-01-01', '2026-12-31'));

  it('U-04 / U-05: days x depots over 400 is a 400, exactly 400 is answered', async () => {
    const ok = await money(many(100)).series('U-04', { from: '2026-11-14', to: '2026-11-17', bucket: 'day' });
    expect(ok.status).toBe('ok');
    await expect(money(many(101)).series('U-05', { from: '2026-11-14', to: '2026-11-17', bucket: 'day' })).rejects.toThrow('Seri terlalu besar: kurangi rentang tanggal atau depot.');
  });

  it('U-04 reads at most 3 days at once, the aggregated metrics up to 5', async () => {
    const m = money([span(D1, '2026-01-01', '2026-12-31')]);
    let live = 0;
    let peak = 0;
    const track = async <T>(v: T): Promise<T> => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 5));
      live -= 1;
      return v;
    };
    m.sources.codPeriod.mockImplementation(() => track({ depositedIdr: 0, expectedIdr: 0, shortfallIdr: 0, surplusIdr: 0, undepositedIdr: 0 }));
    await m.series('U-04', { from: '2026-11-01', to: '2026-11-12', bucket: 'day' });
    expect(peak).toBe(3);
    peak = 0;
    m.sources.salesSummary.mockImplementation(() => track([sale(D1, { orders: 1 })]));
    await m.series('P-04', { from: '2026-11-01', to: '2026-11-12', bucket: 'day' });
    expect(peak).toBe(5);
  });

  it('reads the depot codes once for a whole split series', async () => {
    const m = money();
    await m.series('U-05', { from: '2026-11-14', to: '2026-11-18', bucket: 'day', split: 'depot' });
    expect(m.depots.allDepots).toHaveBeenCalledTimes(1);
  });
});

describe('untilTime (orders created before a clock time)', () => {
  // two orders on 24 Nov: 09:29:59 WIB and 09:30:00 WIB
  const ORDERS = [Date.parse('2026-11-24T02:29:59.000Z'), Date.parse('2026-11-24T02:30:00.000Z')];
  const build = () => {
    const m = money([span(D1, '2026-01-01', '2026-12-31')]);
    m.sources.salesSummary.mockImplementation(async (ids: string[], range: InstantRange) => {
      const n = ORDERS.filter((t) => t >= Date.parse(range.from) && t < Date.parse(range.to)).length;
      return ids.map((d) => sale(d, { orders: n, revenueIdr: n * 1000 }));
    });
    return m;
  };
  const DAY = { period: 'day', date: '2026-11-24' };

  it('09:30 counts the order at 09:29:59 and not the one at 09:30:00', async () => {
    const { ask } = build();
    const a = await ask('P-04', { ...DAY, untilTime: '09:30' });
    expect(a.value).toBe(1);
    expect(a.label).toBe('hanya pesanan yang dibuat sebelum pukul 09:30 WIB');
    expect((await ask('P-04', { ...DAY, untilTime: '09:31' })).value).toBe(2);
    expect((await ask('P-01', { ...DAY, untilTime: '09:30' })).value).toBe(1000);
  });

  it('untilTime=00:00 reads nothing and answers a real 0 (ok), split or not', async () => {
    const { ask, sources } = build();
    for (const id of ['P-04', 'P-01']) {
      expect(await ask(id, { ...DAY, untilTime: '00:00' })).toMatchObject({ status: 'ok', value: 0 });
    }
    expect((await ask('P-04', { ...DAY, untilTime: '00:00', split: 'depot' })).value).toEqual({ total: 0, byDepot: [{ depotId: D1, value: 0 }] });
    expect(sources.salesSummary).not.toHaveBeenCalled();
  });

  it('the whole day, and the empty morning, are real answers; no untilTime is the plain answer', async () => {
    const { ask } = build();
    expect((await ask('P-04', { ...DAY, untilTime: '00:00' })).value).toBe(0);
    expect((await ask('P-04', { ...DAY, untilTime: '23:59' })).value).toBe(2);
    const plain = await ask('P-04', DAY);
    expect(plain.value).toBe(2);
    expect(plain.label).toBeUndefined();
  });

  it('a P-01 label keeps its own text and adds the cut; split=depot honours the cut too', async () => {
    const { ask } = build();
    expect((await ask('P-01', { ...DAY, untilTime: '09:30' })).label).toMatch(/^omzet: .*; hanya pesanan yang dibuat sebelum pukul 09:30 WIB$/);
    const s = await ask('P-04', { ...DAY, untilTime: '09:30', split: 'depot' });
    expect(s.value).toEqual({ total: 1, byDepot: [{ depotId: D1, value: 1 }] });
  });

  it('the cut is the WIB clock, as an instant', () => {
    expect(untilInstant('2026-11-24', '09:30', 'Asia/Jakarta').toISOString()).toBe('2026-11-24T02:30:00.000Z');
    expect(untilInstant('2026-11-24', '00:00', 'Asia/Jakarta').toISOString()).toBe('2026-11-23T17:00:00.000Z');
  });
});

describe('split=depot on P-08 and L-07', () => {
  const MONTH = { period: 'month', date: '2026-11-10' };
  const FULL = [span(D1, '2026-11-01', '2026-11-30'), span(D2, '2026-11-01', '2026-11-30')];

  it('P-08 per depot: the same two channels, every depot once, the total being the unsplit answer', async () => {
    const m = money(FULL);
    m.sources.salesSummary.mockImplementation(async (ids: string[]) => [
      sale(D1, { orders: 5, appOrders: 3, appRevenueIdr: 300, counterOrders: 2, counterRevenueIdr: 200 }),
      ...(ids.includes(D2) ? [sale(D2, { orders: 1, appOrders: 1, appRevenueIdr: 100 })] : []),
    ]);
    const plain = await m.ask('P-08', MONTH);
    expect(plain.value).toEqual({ app: { orders: 4, revenueIdr: 400 }, counter: { orders: 2, revenueIdr: 200 } });
    const split = await m.ask('P-08', { ...MONTH, split: 'depot' });
    expect(split.value).toEqual({
      total: plain.value,
      byDepot: [
        { depotId: D1, code: 'D1', value: { app: { orders: 3, revenueIdr: 300 }, counter: { orders: 2, revenueIdr: 200 } } },
        { depotId: D2, code: 'D2', value: { app: { orders: 1, revenueIdr: 100 }, counter: { orders: 0, revenueIdr: 0 } } },
      ],
    });
    // no order at all stays belum_ada, split or not
    m.sources.salesSummary.mockResolvedValue([]);
    expect(await m.ask('P-08', { ...MONTH, split: 'depot' })).toMatchObject({ status: 'belum_ada', value: null });
  });

  it('L-07 per depot: each depot own net profit; the unsplit answer is still the one number', async () => {
    const m = money(FULL);
    expect((await m.ask('L-07', MONTH)).value).toBe(325_000);
    const split = await m.ask('L-07', { ...MONTH, split: 'depot' });
    expect(split.value).toEqual({ total: 325_000, byDepot: [{ depotId: D1, code: 'D1', value: 200_000 }, { depotId: D2, code: 'D2', value: 125_000 }] });
  });

  it('L-07 keeps its payroll rule per caller, split or not', async () => {
    const m = money(FULL);
    const a = await m.ask('L-07', { ...MONTH, split: 'depot' }, 'MARKETING');
    expect(a).toMatchObject({ status: 'ditahan', value: null });
    expect(m.dashboard.networkPnl).not.toHaveBeenCalled();
  });

  it('L-07: a depot whose profit is unreadable says so inside, never 0', async () => {
    const m = money(FULL);
    m.dashboard.networkPnl.mockImplementation((async (_m: string, _t: string, ids: readonly string[]) => ({
      depots: ids.map((depotId) => ({ depotId, netProfitIdr: depotId === D1 ? 200_000 : null })),
      sources: { depot: 'ok' },
      totals: { revenueIdr: 1, cogsIdr: 1, payrollIdr: 1, courierCommissionIdr: 0, expenseClaimIdr: 0, refundIdr: 0, netProfitIdr: 200_000 },
    })) as never);
    const split = await m.ask('L-07', { ...MONTH, split: 'depot' });
    expect(split.value).toMatchObject({ byDepot: [{ depotId: D1, value: 200_000 }, { depotId: D2, value: { status: 'belum_ada' } }] });
  });

  it('is accepted by the split gate, and still refused where it was', () => {
    const REG = { 'P-08': 1, 'L-07': 1, 'P-05': 1 };
    expect(() => assertSplittable('P-08', { split: 'depot' }, REG)).not.toThrow();
    expect(() => assertSplittable('L-07', { split: 'depot' }, REG)).not.toThrow();
    expect(() => assertSplittable('P-05', { split: 'depot' }, REG)).toThrow(BadRequestException);
  });
});

describe('G-01 series', () => {
  it('answers a series per day, with the split of that day', async () => {
    const sources = {
      gallonsSold: jest.fn(async (spans: { depotId: string }[]) => ({ gallons: spans.length * 10, byDepot: spans.map((s) => ({ depotId: s.depotId, gallons: 10 })) })),
    };
    const service = new GallonMetricsService(scopes(), {} as never, sources as never);
    const a = await answerSeries('G-01', GALLON_METRICS, { from: '2026-11-15', to: '2026-11-16', bucket: 'day', split: 'depot' }, NOW, (q) => service.answer('G-01', user(), q, NOW));
    expect(a.value).toEqual({
      days: [
        { date: '2026-11-15', total: 10, byDepot: [{ depotId: D1, value: 10 }] },
        { date: '2026-11-16', total: 20, byDepot: [{ depotId: D1, value: 10 }, { depotId: D2, value: 10 }] },
      ],
    });
    expect(a.unit).toBe('galon');
  });
});

describe('C-01 per day (owner decision 1 Dec 2026)', () => {
  const window = (n: number) => ({ active: 40, newCustomers: n, repeat: 1, newAtDepot: [] });
  const build = (n = 7) => {
    const sources = { customerWindow: jest.fn(async () => window(n)) };
    const service = new CustomerMetricsService(scopes([span(D1, '2026-01-01', '2026-12-31')]), {} as never, sources as never, {} as never);
    return { sources, service, ask: (q: Record<string, string>, now = NOW) => service.answer('C-01', user(), q, now) };
  };

  it('a day is answered as "angka sementara", for exactly that day, even while the month runs', async () => {
    const { ask, sources } = build();
    const a = await ask({ period: 'day', date: '2026-11-24' });
    expect(a).toMatchObject({ metricId: 'C-01', status: 'ok', value: 7, unit: 'orang' });
    expect(a.label).toMatch(/^angka sementara/);
    expect(a.label).toContain('periode ini');
    expect(sources.customerWindow).toHaveBeenCalledWith([{ depotId: D1, from: '2026-11-23T17:00:00.000Z', to: '2026-11-24T17:00:00.000Z' }], '2026-11-23T17:00:00.000Z');
  });

  it('a range of up to 7 days is answered, 8 days is not (the month rule answers 400)', async () => {
    const { ask } = build();
    expect(await ask({ from: '2026-11-18', to: '2026-11-24' })).toMatchObject({ status: 'ok', value: 7 });
    await expect(ask({ from: '2026-11-17', to: '2026-11-24' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(ask({ from: '2026-11-05', to: '2026-11-20' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a week or a year is still not a day: 400', async () => {
    const { ask } = build();
    await expect(ask({ period: 'week', date: '2026-11-24' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(ask({ period: 'year', date: '2026-11-24' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('fewer than 3 people are held back; 0 and 3 are real answers', async () => {
    for (const n of [1, 2]) expect(await build(n).ask({ period: 'day', date: '2026-11-24' })).toMatchObject({ status: 'ditahan', value: null });
    expect(await build(0).ask({ period: 'day', date: '2026-11-24' })).toMatchObject({ status: 'ok', value: 0 });
    expect(await build(3).ask({ period: 'day', date: '2026-11-24' })).toMatchObject({ status: 'ok', value: 3 });
  });

  it('a month keeps its rule: held while open, answered from the 8th, no "sementara" label', async () => {
    const { ask } = build();
    expect(await ask({ period: 'month', date: '2026-11-10' })).toMatchObject({ status: 'ditahan' });
    const closed = await ask({ period: 'month', date: '2026-11-10' }, new Date('2026-12-08T03:00:00.000Z'));
    expect(closed).toMatchObject({ status: 'ok', value: 7 });
    expect(closed.label).not.toContain('sementara');
    // a whole month asked as a range is a month, not a short range
    expect(await ask({ from: '2026-11-01', to: '2026-11-30' })).toMatchObject({ status: 'ditahan' });
  });

  it('a day with nothing to read is belum_ada', async () => {
    const service = new CustomerMetricsService(scopes([]), {} as never, { customerWindow: jest.fn() } as never, {} as never);
    expect(await service.answer('C-01', user(), { period: 'day', date: '2026-11-24' }, NOW)).toMatchObject({ status: 'belum_ada' });
  });

  it('bucket=day over C-01: a held day stays held inside the series, never 0', async () => {
    const counts = [5, 2, 0];
    const sources = { customerWindow: jest.fn(async () => window(counts.shift() as number)) };
    const service = new CustomerMetricsService(scopes(), {} as never, sources as never, {} as never);
    const a = await answerSeries('C-01', CUSTOMER_METRICS, { from: '2026-11-22', to: '2026-11-24', bucket: 'day' }, NOW, (q) => service.answer('C-01', user(), q, NOW));
    expect((a.value as { days: unknown[] }).days).toEqual([
      { date: '2026-11-22', value: 5 },
      { date: '2026-11-23', status: 'ditahan', reason: expect.stringContaining('kurang dari 3') },
      { date: '2026-11-24', value: 0 },
    ]);
    // future days do not count: every ASKED day held is a held answer even with future days around
    sources.customerWindow.mockResolvedValue(window(1));
    expect(await answerSeries('C-01', CUSTOMER_METRICS, { from: '2026-11-24', to: '2026-11-27', bucket: 'day' }, NOW, (q) => service.answer('C-01', user(), q, NOW))).toMatchObject({ status: 'ditahan', value: null });
    // every day held: the whole answer is held
    sources.customerWindow.mockResolvedValue(window(1));
    expect(await answerSeries('C-01', CUSTOMER_METRICS, { from: '2026-11-22', to: '2026-11-23', bucket: 'day' }, NOW, (q) => service.answer('C-01', user(), q, NOW))).toMatchObject({ status: 'ditahan', value: null });
  });
});
