import { BadRequestException, NotFoundException } from '@nestjs/common';

import { AuthenticatedUser } from '@hydromart/platform';

import { ReadScope, ReadScopeService } from '../../src/application/ai-read/scope.service';
import { STOCK_METRIC_IDS, STOCK_METRICS, StockMetricsService } from '../../src/application/ai-read/stock-metrics';
import { depotsOn, plusDays, stretchesOf } from '../../src/application/ai-read/stretches';
import { AiStockSourcesPort, MeterDayRow, StockLossRow } from '../../src/application/ports/ai-stock-sources.port';

/*
 * HD-6 H4: the stock group. The sources are stubbed; what is under test is what each metric does
 * with them: the formula, the stretch of days each depot may be read for, the WIB instants asked
 * for, and when it says belum_ada instead of a number.
 */
const D1 = '11111111-1111-4111-8111-111111111111';
const D2 = '22222222-2222-4222-8222-222222222222';
const PT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NOW = new Date('2026-11-25T03:00:00.000Z'); // 10:00 WIB, 25 Nov
const NOVEMBER = { period: 'month', date: '2026-11-10' };

const user = { sub: 'u1', role: 'SUPER_ADMIN', depotId: null } as unknown as AuthenticatedUser;
const span = (depotId: string, from: string, to: string, legalEntityId: string | null = PT_A) => ({ depotId, legalEntityId, from, to });
const scopeOf = (spans: ReadScope['spans']): ReadScope => ({
  spans,
  echo: {
    depotIds: [...new Set(spans.map((s) => s.depotId))].sort(),
    legalEntityIds: [...new Set(spans.flatMap((s) => (s.legalEntityId ? [s.legalEntityId] : [])))].sort(),
  },
});
const WHOLE = scopeOf([span(D1, '2026-11-01', '2026-11-30'), span(D2, '2026-11-01', '2026-11-30', PT_B)]);
// D1 changes legal entity on 16 Nov: PT_A first half, PT_B second half.
const SPLIT = scopeOf([span(D1, '2026-11-01', '2026-11-15'), span(D1, '2026-11-16', '2026-11-30', PT_B), span(D2, '2026-11-01', '2026-11-30', PT_B)]);

const loss = (o: Partial<StockLossRow> = {}): StockLossRow => ({ depotId: D1, itemType: 'GALON', units: 0, valueIdr: 0, unpricedUnits: 0, ...o });
const day = (d: string, o: Partial<MeterDayRow> = {}): MeterDayRow => ({
  day: d,
  meterLiters: 2600,
  soldLiters: 2430,
  varianceLiters: 170,
  varianceGallons: 8.95,
  varianceIdr: 179_000,
  sourceLiters: null,
  roYieldPct: null,
  ...o,
});

const NAMES = [D1, D2].map((id, i) => ({ id, code: `DPT-0${i + 1}`, name: `Depot ${i + 1}`, active: true, ownershipType: 'HKP' }));

function build(scope: ReadScope = WHOLE, over: Partial<Record<keyof AiStockSourcesPort, jest.Mock>> = {}, names: typeof NAMES | null = NAMES) {
  const sources = {
    position: jest.fn(async (ids: readonly string[]) =>
      ids.map((depotId) => ({
        depotId,
        lines: 4,
        lowLines: 1,
        outLines: 1,
        byType: [
          { itemType: 'GALON', availableUnits: 40, onHandUnits: 45, lines: 2 },
          { itemType: 'AIR', availableUnits: 500, onHandUnits: 510, lines: 2 },
          { itemType: 'TUTUP', availableUnits: 20, onHandUnits: 28, lines: 1 },
        ],
      })),
    ),
    wastage: jest.fn(async () => [loss({ units: 3, valueIdr: 60_000 })]),
    opname: jest.fn(async () => [loss({ units: -4, valueIdr: -80_000 })]),
    openPurchases: jest.fn(async (ids: readonly string[]) => ids.map((depotId) => ({ depotId, orders: 1, valueIdr: 20_500 }))),
    meterDays: jest.fn(async (_d: string, from: string): Promise<MeterDayRow[] | null> => [day(from)]),
    orderUse: jest.fn(async (ids: readonly string[]) => [{ depotId: ids[0], itemType: 'TUTUP', units: 14 }, { depotId: ids[0], itemType: 'GALON', units: 99 }]),
    labTests: jest.fn(async (ids: readonly string[]) => ids.map((depotId) => ({ depotId, kind: 'ECOLI', latest: { takenOn: '2026-12-01', resultOn: '2026-12-02', result: 'FAIL', labName: 'Lab A' }, dueOn: '2027-03-01' }))),
    holds: jest.fn(async (ids: readonly string[]) => [{ depotId: ids[0], reasonCode: 'LAB_FAIL', note: 'ulang uji', startedAt: '2026-11-23T03:00:00.000Z' }]),
    permits: jest.fn(async (ids: readonly string[]) => [{ depotId: ids[0], kind: 'SLHS', validUntil: '2027-06-30' }]),
    salesForecast: jest.fn(async () => ({ predictedDaily: [100_000, 110_000, 90_000, 100_000, 100_000, 120_000, 80_000], predictedTotal: 700_000 })),
    ...over,
  };
  const scopes = { resolve: jest.fn(async () => scope) } as unknown as ReadScopeService;
  const depots = { allDepots: jest.fn(async () => (names === null ? null : names)) };
  return { sources, depots, service: new StockMetricsService(scopes, sources as unknown as AiStockSourcesPort, depots as never) };
}

describe('stretches', () => {
  it('groups depots that were readable over the same days, as WIB instants', () => {
    const out = stretchesOf(SPLIT, { timeZone: 'Asia/Jakarta' } as never);
    expect(out.map((s) => `${s.depotIds.join('+')}@${s.from}..${s.to}`).sort()).toEqual([
      `${D1}@2026-11-01..2026-11-15`,
      `${D1}@2026-11-16..2026-11-30`,
      `${D2}@2026-11-01..2026-11-30`,
    ]);
    const mid = out.find((s) => s.from === '2026-11-16')!;
    // 16 Nov 00:00 WIB is 15 Nov 17:00 UTC; the end is the exclusive start of 1 Dec WIB.
    expect(mid.range).toEqual({ from: '2026-11-15T17:00:00.000Z', to: '2026-11-30T17:00:00.000Z' });
  });

  it('lists the depots readable on one day, and counts calendar days', () => {
    expect(depotsOn(SPLIT, '2026-11-15')).toEqual([D1, D2]);
    expect(depotsOn(scopeOf([span(D1, '2026-11-01', '2026-11-20')]), '2026-11-25')).toEqual([]);
    expect(plusDays('2026-11-30', 1)).toBe('2026-12-01');
    expect(plusDays('2026-03-01', -1)).toBe('2026-02-28');
  });
});

describe('StockMetricsService, the door', () => {
  it('knows exactly the nine stock metrics and 404s anything else', async () => {
    expect(STOCK_METRIC_IDS).toEqual(['S-01', 'S-02', 'S-03', 'S-04', 'S-05', 'S-06', 'S-07', 'Q-01', 'Q-02', 'Q-03']);
    const { service } = build();
    await expect(service.answer('S-99', user, NOVEMBER, NOW)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.answer('toString', user, NOVEMBER, NOW)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.answer('S-02', user, { period: 'month', from: '2026-11-01', to: '2026-11-30' }, NOW)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('says belum_ada, not 0, when nothing is readable', async () => {
    const { service, sources } = build(scopeOf([]));
    const res = await service.answer('S-02', user, NOVEMBER, NOW);
    expect(res).toMatchObject({ status: 'belum_ada', value: null, scope: { depotIds: [] } });
    expect(sources.opname).not.toHaveBeenCalled();
  });

  it('echoes the metric, unit and period on every answer', async () => {
    const { service } = build();
    const res = await service.answer('S-05', user, NOVEMBER, NOW);
    expect(res).toMatchObject({ metricId: 'S-05', unit: STOCK_METRICS['S-05'].unit, asOf: NOW.toISOString() });
    // a metric about now is answered over today, not over the month that was sent
    expect(res.period).toMatchObject({ unit: 'day', from: '2026-11-25', to: '2026-11-25' });
    const month = await build().service.answer('S-02', user, NOVEMBER, NOW);
    expect(month.period).toMatchObject({ unit: 'month', from: '2026-11-01', to: '2026-11-30' });
    // ... and needs no period at all, while a nonsense one is still refused
    expect((await build().service.answer('S-01', user, {}, NOW)).status).toBe('ok');
    await expect(build().service.answer('S-01', user, { period: 'fortnight' }, NOW)).rejects.toBeInstanceOf(BadRequestException);
    await expect(build().service.answer('S-02', user, {}, NOW)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('S-01 stock now', () => {
  it('adds up the depots readable today, available units by type', async () => {
    const { service, sources } = build();
    const res = await service.answer('S-01', user, NOVEMBER, NOW);
    expect(res.value).toEqual({
      depots: 2,
      lines: 8,
      lowLines: 2,
      outLines: 2,
      availableByType: { GALON: 80, AIR: 1000, TUTUP: 40 },
      // the dictionary lists depot as a dimension: per depot, only the depots the caller may read today
      byDepot: [
        { depotId: D1, lines: 4, lowLines: 1, outLines: 1 },
        { depotId: D2, lines: 4, lowLines: 1, outLines: 1 },
      ],
    });
    expect(sources.position).toHaveBeenCalledTimes(1);
    expect(sources.position).toHaveBeenCalledWith([D1, D2]);
    expect(res.label).toContain('baris tersembunyi tidak dihitung');
  });

  it('counts a depot only if it is readable TODAY, whatever period was asked', async () => {
    const { service, sources } = build(scopeOf([span(D1, '2026-11-01', '2026-11-20'), span(D2, '2026-11-01', '2026-11-30')]));
    await service.answer('S-01', user, NOVEMBER, NOW);
    expect(sources.position).toHaveBeenCalledWith([D2]);
    const none = await build(scopeOf([span(D1, '2026-11-01', '2026-11-20')])).service.answer('S-01', user, NOVEMBER, NOW);
    expect(none).toMatchObject({ status: 'belum_ada', value: null });
  });

  it('reads at most 100 depots per call and fails closed when any call fails', async () => {
    const many = scopeOf(Array.from({ length: 150 }, (_, i) => span(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, '2026-11-01', '2026-11-30')));
    const a = build(many);
    expect((await a.service.answer('S-01', user, NOVEMBER, NOW)).value).toMatchObject({ depots: 150, lines: 600 });
    expect(a.sources.position.mock.calls.map((c) => c[0].length)).toEqual([100, 50]);
    const b = build(many, { position: jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(null) });
    expect(await b.service.answer('S-01', user, NOVEMBER, NOW)).toMatchObject({ status: 'belum_ada', value: null });
  });
});

describe('S-02 and S-03 losses', () => {
  it('asks each stretch of days in WIB instants, so a depot that changed entity is read only for its own days', async () => {
    const { service, sources } = build(SPLIT);
    await service.answer('S-03', user, NOVEMBER, NOW);
    const asked = sources.wastage.mock.calls.map((c) => `${c[0].join('+')}@${c[1].from}..${c[1].to}`).sort();
    expect(asked).toEqual(
      [
        `${D1}@2026-10-31T17:00:00.000Z..2026-11-15T17:00:00.000Z`,
        `${D1}@2026-11-15T17:00:00.000Z..2026-11-30T17:00:00.000Z`,
        `${D2}@2026-10-31T17:00:00.000Z..2026-11-30T17:00:00.000Z`,
      ].sort(),
    );
  });

  it('adds the units and the value per item type, and says what could not be priced', async () => {
    const { service } = build(WHOLE, {
      wastage: jest.fn(async () => [
        loss({ itemType: 'GALON', units: 3, valueIdr: 60_000 }),
        loss({ itemType: 'GALON', depotId: D2, units: 1, valueIdr: 20_000 }),
        loss({ itemType: 'TUTUP', units: 4, valueIdr: null, unpricedUnits: 4 }),
      ]),
    });
    const res = await service.answer('S-03', user, { period: 'month', date: '2026-11-10' }, NOW);
    expect(res.value).toEqual({
      byType: { GALON: { units: 4, valueIdr: 80_000, unpricedUnits: 0 }, TUTUP: { units: 4, valueIdr: null, unpricedUnits: 4 } },
      units: 8,
      valueIdr: 80_000,
      unpricedUnits: 4,
    });
    expect(res.label).toContain('tanpa galon yang dipinjamkan');
  });

  it('S-02 is signed (counted minus system) and keeps the opname label', async () => {
    const { service } = build(scopeOf([span(D1, '2026-11-01', '2026-11-30')]));
    const res = await service.answer('S-02', user, NOVEMBER, NOW);
    expect(res.value).toMatchObject({ units: -4, valueIdr: -80_000 });
    expect(res.label).toContain('ditolak HQ tidak dihitung');
    expect(res.label).toContain('menunggu persetujuan HQ termasuk');
  });

  it('is a real 0 when nothing happened, and null value only when units exist and none could be priced', async () => {
    const quiet = build(WHOLE, { wastage: jest.fn(async () => []) });
    expect((await quiet.service.answer('S-03', user, NOVEMBER, NOW)).value).toEqual({ byType: {}, units: 0, valueIdr: 0, unpricedUnits: 0 });
    const unpriced = build(WHOLE, { opname: jest.fn(async () => [loss({ units: -2, valueIdr: null, unpricedUnits: 2 })]) });
    expect((await unpriced.service.answer('S-02', user, NOVEMBER, NOW)).value).toMatchObject({ units: -2, valueIdr: null, unpricedUnits: 2 });
  });

  it('is belum_ada when one source read fails, never the sum of the others', async () => {
    const { service } = build(SPLIT, { wastage: jest.fn().mockResolvedValueOnce([loss({ units: 1 })]).mockResolvedValue(null) });
    expect(await service.answer('S-03', user, NOVEMBER, NOW)).toMatchObject({ status: 'belum_ada', value: null });
  });
});

describe('S-04 water meter', () => {
  it('asks the history of each depot for the days it was readable and adds the days with a closing reading', async () => {
    const { service, sources } = build(SPLIT, {
      meterDays: jest.fn(async (_d: string, from: string): Promise<MeterDayRow[] | null> => [
        day(from),
        day(plusDays(from, 1)),
        day(plusDays(from, 2), { meterLiters: null, varianceLiters: null, varianceGallons: null, varianceIdr: null, soldLiters: 999 }), // not closed: left out
      ]),
    });
    const res = await service.answer('S-04', user, NOVEMBER, NOW);
    expect(sources.meterDays.mock.calls.map((c) => `${c[0]}@${c[1]}..${c[2]}`).sort()).toEqual(
      [`${D1}@2026-11-01..2026-11-15`, `${D1}@2026-11-16..2026-11-30`, `${D2}@2026-11-01..2026-11-30`].sort(),
    );
    // 3 history reads x 2 closed days
    expect(res.value).toEqual({
      daysWithReading: 6,
      meterLiters: 15_600,
      soldLiters: 14_580,
      varianceLiters: 1_020,
      varianceGallons: 53.7,
      varianceIdr: 1_074_000,
      daysWithoutPrice: 0,
      roYieldPct: null, // no raw-water reading on any of these days
    });
    expect(res.label).toContain('harga jual rata-rata per galon');
  });

  it('RO recovery is water out over raw water in, weighted by litres, over the days that metered both', async () => {
    const { service } = build(scopeOf([span(D1, '2026-11-01', '2026-11-30')]), {
      meterDays: jest.fn(async () => [
        day('2026-11-02', { meterLiters: 2600, sourceLiters: 2600 }), // 100 %
        day('2026-11-03', { meterLiters: 1000, sourceLiters: 1250 }), // 80 %: the mean of the two would be 90
        day('2026-11-04', { meterLiters: 9000, sourceLiters: null }), // raw water not metered: not in the ratio
      ]),
    });
    const res = await service.answer('S-04', user, NOVEMBER, NOW);
    expect(res.value).toMatchObject({ daysWithReading: 3, roYieldPct: 93.5 }); // 3600 / 3850
    expect(res.label).toContain('dibobot liter');
  });

  it('cuts a long period into reads of at most 92 days', async () => {
    const year = scopeOf([span(D1, '2026-01-01', '2026-12-31')]);
    const { service, sources } = build(year);
    await service.answer('S-04', user, { period: 'year', date: '2026-06-01' }, NOW);
    expect(sources.meterDays.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      ['2026-01-01', '2026-04-02'],
      ['2026-04-03', '2026-07-03'],
      ['2026-07-04', '2026-10-03'],
      ['2026-10-04', '2026-12-31'],
    ]);
  });

  it('holds the rupiah back when a day with a variance had no gallon sold (no price), never a silent undercount', async () => {
    const { service } = build(scopeOf([span(D1, '2026-11-01', '2026-11-30')]), {
      meterDays: jest.fn(async () => [day('2026-11-02'), day('2026-11-03', { varianceIdr: null }), day('2026-11-04', { varianceLiters: 0, varianceGallons: 0, varianceIdr: null })]),
    });
    expect((await service.answer('S-04', user, NOVEMBER, NOW)).value).toMatchObject({ daysWithReading: 3, varianceIdr: null, daysWithoutPrice: 1 });
  });

  it('is belum_ada with no closed day, with a failed read, and when it would need more than 300 reads', async () => {
    const open = build(WHOLE, { meterDays: jest.fn(async () => []) });
    expect(await open.service.answer('S-04', user, NOVEMBER, NOW)).toMatchObject({ status: 'belum_ada', value: null });
    const down = build(WHOLE, { meterDays: jest.fn(async () => null) });
    expect(await down.service.answer('S-04', user, NOVEMBER, NOW)).toMatchObject({ status: 'belum_ada' });
    const many = scopeOf(Array.from({ length: 301 }, (_, i) => span(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, '2026-11-01', '2026-11-30')));
    const huge = build(many);
    const res = await huge.service.answer('S-04', user, NOVEMBER, NOW);
    expect(res).toMatchObject({ status: 'belum_ada', value: null });
    expect(res.reason).toContain('persempit');
    expect(huge.sources.meterDays).not.toHaveBeenCalled();
  });

  it('a depot that is readable only the second half of the month is asked for those days only (WIB boundary 16 Nov)', async () => {
    const { service, sources } = build(scopeOf([span(D1, '2026-11-16', '2026-11-30', PT_B)]));
    await service.answer('S-04', user, NOVEMBER, NOW);
    expect(sources.meterDays).toHaveBeenCalledWith(D1, '2026-11-16', '2026-11-30');
  });
});

describe('S-05 purchasing now', () => {
  it('adds the open orders and the value still expected', async () => {
    const { service, sources } = build();
    expect((await service.answer('S-05', user, NOVEMBER, NOW)).value).toEqual({ orders: 2, valueIdr: 41_000 });
    expect(sources.openPurchases).toHaveBeenCalledWith([D1, D2]);
  });

  it('no open order is a real 0; a failed read or nobody readable today is belum_ada', async () => {
    expect((await build(WHOLE, { openPurchases: jest.fn(async () => []) }).service.answer('S-05', user, NOVEMBER, NOW)).value).toEqual({ orders: 0, valueIdr: 0 });
    expect(await build(WHOLE, { openPurchases: jest.fn(async () => null) }).service.answer('S-05', user, NOVEMBER, NOW)).toMatchObject({ status: 'belum_ada' });
    expect(await build(scopeOf([span(D1, '2026-11-01', '2026-11-10')])).service.answer('S-05', user, NOVEMBER, NOW)).toMatchObject({ status: 'belum_ada' });
  });
});

describe('S-06 forecast', () => {
  it('sums the depots day by day, and is called a forecast', async () => {
    const { service, sources } = build();
    const res = await service.answer('S-06', user, NOVEMBER, NOW);
    expect(res.value).toEqual({
      horizonDays: 7,
      historyDays: 30,
      predictedRevenueIdr: 1_400_000,
      predictedDaily: [200_000, 220_000, 180_000, 200_000, 200_000, 240_000, 160_000],
    });
    expect(res.label).toContain('PERKIRAAN');
    expect(sources.salesForecast.mock.calls.map((c) => c[0]).sort()).toEqual([D1, D2]);
  });

  it('is belum_ada when any depot cannot be forecast, or nobody is readable today', async () => {
    const down = build(WHOLE, { salesForecast: jest.fn().mockResolvedValueOnce({ predictedDaily: [1, 1, 1, 1, 1, 1, 1], predictedTotal: 7 }).mockResolvedValueOnce(null) });
    expect(await down.service.answer('S-06', user, NOVEMBER, NOW)).toMatchObject({ status: 'belum_ada', value: null });
    expect(await build(scopeOf([span(D1, '2026-11-01', '2026-11-10')])).service.answer('S-06', user, NOVEMBER, NOW)).toMatchObject({ status: 'belum_ada' });
  });
});

describe('StockMetricsService, remaining branches', () => {
  it('validates every shape of a period sent to a metric about now, and still answers over today', async () => {
    const { service } = build();
    for (const q of [{ date: '2026-11-10', period: 'month' }, { from: '2026-11-01', to: '2026-11-30' }]) {
      expect((await service.answer('S-05', user, q, NOW)).period).toMatchObject({ unit: 'day', from: '2026-11-25' });
    }
    await expect(service.answer('S-05', user, { from: '2026-11-01' }, NOW)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('adds a type that is priced in one row and not in another, and a day with no gallon figure', async () => {
    const { service } = build(scopeOf([span(D1, '2026-11-01', '2026-11-30')]), {
      wastage: jest.fn(async () => [loss({ units: 1, valueIdr: null, unpricedUnits: 1 }), loss({ units: 2, valueIdr: 40_000 }), loss({ units: 1, valueIdr: 5_000 })]),
      meterDays: jest.fn(async () => [day('2026-11-02', { varianceGallons: null })]),
    });
    expect((await service.answer('S-03', user, NOVEMBER, NOW)).value).toMatchObject({ units: 4, valueIdr: 45_000, unpricedUnits: 1 });
    expect((await service.answer('S-04', user, NOVEMBER, NOW)).value).toMatchObject({ varianceGallons: 0 });
  });
});

describe('StockMetricsService, an unexpected failure', () => {
  it('is not turned into belum_ada: it surfaces', async () => {
    const { service } = build(WHOLE, { position: jest.fn().mockRejectedValue(new Error('boom')) });
    await expect(service.answer('S-01', user, NOVEMBER, NOW)).rejects.toThrow('boom');
  });
});

describe('HD-AK2 S-01 split=depot', () => {
  it('adds the per-item rows (TUTUP, SEGEL, GALON only, a missing line absent) to byDepot and leaves everything else alone', async () => {
    const { service } = build();
    const plain = await service.answer('S-01', user, {}, NOW);
    const split = await service.answer('S-01', user, { split: 'depot' }, NOW);
    const strip = (v: unknown) => (v as { byDepot: { items?: unknown }[] }).byDepot.map(({ items: _i, ...r }) => r);
    expect(strip(split.value)).toEqual(strip(plain.value));
    expect((split.value as { byDepot: unknown[] }).byDepot[0]).toMatchObject({
      depotId: D1,
      items: [
        { item: 'TUTUP', onHand: 28, available: 20 },
        { item: 'GALON', onHand: 45, available: 40 },
      ],
    });
    expect((plain.value as { byDepot: { items?: unknown }[] }).byDepot[0].items).toBeUndefined();
  });
});

describe('HD-AK2 an older depot-service without onHandUnits', () => {
  const old = jest.fn(async (ids: readonly string[]) =>
    ids.map((depotId) => ({ depotId, lines: 4, lowLines: 1, outLines: 1, byType: [{ itemType: 'GALON', availableUnits: 40, onHandUnits: null, lines: 2 }, { itemType: 'AIR', availableUnits: 500, onHandUnits: null, lines: 2 }] })),
  );
  it('keeps S-01 without split exactly as before; S-01 split=depot and S-07 are belum_ada', async () => {
    const { service } = build(WHOLE, { position: old });
    expect((await service.answer('S-01', user, {}, NOW)).value).toEqual({
      depots: 2, lines: 8, lowLines: 2, outLines: 2, availableByType: { GALON: 80, AIR: 1000 },
      byDepot: [{ depotId: D1, lines: 4, lowLines: 1, outLines: 1 }, { depotId: D2, lines: 4, lowLines: 1, outLines: 1 }],
    });
    expect(await service.answer('S-01', user, { split: 'depot' }, NOW)).toMatchObject({ status: 'belum_ada', value: null, reason: expect.stringContaining('tidak bisa dibaca') });
    expect(await service.answer('S-07', user, {}, NOW)).toMatchObject({ status: 'belum_ada', value: null, reason: expect.stringContaining('tidak bisa dibaca') });
  });
});

describe('HD-AK2 S-07 cukup untuk N hari', () => {
  it('on hand over the mean order use of the last 14 complete WIB days; GALON null "tidak berlaku"; no use null "belum ada pemakaian"', async () => {
    const { service, sources } = build();
    const res = await service.answer('S-07', user, {}, NOW);
    expect(res.status).toBe('ok');
    expect(res.period).toMatchObject({ unit: 'day', from: '2026-11-25' });
    // 25 Nov WIB: the window is 11 Nov 00:00 WIB .. 25 Nov 00:00 WIB.
    expect(sources.orderUse).toHaveBeenCalledWith([D1, D2], { from: '2026-11-10T17:00:00.000Z', to: '2026-11-24T17:00:00.000Z' });
    const [d1, d2] = (res.value as { byDepot: { depotId: string; code: string; items: unknown[] }[] }).byDepot;
    // TUTUP 28 on hand, 14 used in 14 days = 1/day: 28 days.
    expect(d1).toEqual({
      depotId: D1,
      code: 'DPT-01',
      items: [
        { item: 'TUTUP', onHand: 28, dailyUse: 1, coverDays: 28 },
        { item: 'GALON', onHand: 45, dailyUse: null, coverDays: null, reason: 'tidak berlaku' },
      ],
    });
    expect(d2.items[0]).toEqual({ item: 'TUTUP', onHand: 28, dailyUse: 0, coverDays: null, reason: 'belum ada pemakaian' });
  });

  it('rounds to one decimal and never divides by zero', async () => {
    const { service } = build(WHOLE, { orderUse: jest.fn(async () => [{ depotId: D1, itemType: 'TUTUP', units: 9 }, { depotId: D1, itemType: 'SEGEL', units: 0 }]) });
    const v = (await service.answer('S-07', user, {}, NOW)).value as { byDepot: { items: { coverDays: number | null }[] }[] };
    expect(v.byDepot[0].items[0].coverDays).toBe(43.6); // 28 x 14 / 9
  });

  it('is belum_ada when a source, or the depot names, cannot be read, or nobody is readable', async () => {
    expect((await build(WHOLE, { orderUse: jest.fn(async () => null) }).service.answer('S-07', user, {}, NOW)).status).toBe('belum_ada');
    expect((await build(WHOLE, {}, null).service.answer('S-07', user, {}, NOW)).status).toBe('belum_ada');
    expect((await build(WHOLE, {}, NAMES.slice(0, 1)).service.answer('S-07', user, {}, NOW)).status).toBe('belum_ada');
    expect((await build(scopeOf([])).service.answer('S-07', user, {}, NOW)).status).toBe('belum_ada');
    expect((await build(scopeOf([span(D1, '2026-11-01', '2026-11-20')])).service.answer('S-07', user, {}, NOW)).status).toBe('belum_ada');
  });

  it('uses the network list of the scope when it has one, without asking depot-service again', async () => {
    const scope = { ...WHOLE, network: NAMES } as ReadScope;
    const { service, depots } = build(scope);
    expect((await service.answer('S-07', user, {}, NOW)).status).toBe('ok');
    expect(depots.allDepots).not.toHaveBeenCalled();
  });
});

describe('HD-AK2 Q-01 lab tests and Q-02 hold', () => {
  it('Q-01 lists every depot with its tests; a lab name that reads as a phone number is nulled, the rest stays', async () => {
    const { service } = build(WHOLE, {
      labTests: jest.fn(async (ids: readonly string[]) => [
        { depotId: ids[0], kind: 'ECOLI', latest: { takenOn: '2026-12-01', resultOn: '2026-12-02', result: 'PASS', labName: 'Lab 081234567890' }, dueOn: '2027-03-01' },
        { depotId: ids[0], kind: 'LENGKAP', latest: null, dueOn: null },
      ]),
    });
    const res = await service.answer('Q-01', user, {}, NOW);
    expect(res.status).toBe('ok');
    const v = res.value as { byDepot: { depotId: string; code: string; tests: unknown[] }[] };
    expect(v.byDepot).toHaveLength(2);
    expect(v.byDepot[0]).toEqual({
      depotId: D1,
      code: 'DPT-01',
      tests: [
        { kind: 'ECOLI', latest: { takenOn: '2026-12-01', resultOn: '2026-12-02', result: 'PASS', labName: null }, dueOn: '2027-03-01' },
        { kind: 'LENGKAP', latest: null, dueOn: null },
      ],
    });
    expect(v.byDepot[1].tests).toEqual([]);
  });

  it('Q-01 keeps a clean lab name and is belum_ada when the source fails', async () => {
    const ok = await build().service.answer('Q-01', user, {}, NOW);
    expect((ok.value as { byDepot: { tests: { latest: { labName: string } }[] }[] }).byDepot[0].tests[0].latest.labName).toBe('Lab A');
    expect((await build(WHOLE, { labTests: jest.fn(async () => null) }).service.answer('Q-01', user, {}, NOW)).status).toBe('belum_ada');
    expect((await build(scopeOf([])).service.answer('Q-01', user, {}, NOW)).status).toBe('belum_ada');
  });

  it('Q-02 says active with the start, the reason and the note, and { active: false } for a depot without a hold', async () => {
    const res = await build().service.answer('Q-02', user, {}, NOW);
    const v = res.value as { byDepot: { depotId: string; code: string; hold: unknown }[] };
    expect(v.byDepot).toEqual([
      { depotId: D1, code: 'DPT-01', hold: { active: true, startedAt: '2026-11-23T03:00:00.000Z', reasonCode: 'LAB_FAIL', note: 'ulang uji' } },
      { depotId: D2, code: 'DPT-02', hold: { active: false } },
    ]);
  });

  it('Q-02: a note that carries a phone number or an email becomes null, and the rest of the answer stays', async () => {
    for (const note of ['hubungi 081234567890', 'tulis ke a@b.co', null]) {
      const { service } = build(WHOLE, { holds: jest.fn(async (ids: readonly string[]) => [{ depotId: ids[0], reasonCode: 'COMPLAINT', note, startedAt: '2026-11-23T03:00:00.000Z' }]) });
      const res = await service.answer('Q-02', user, {}, NOW);
      expect(res.status).toBe('ok');
      expect((res.value as { byDepot: { hold: unknown }[] }).byDepot[0].hold).toEqual({ active: true, startedAt: '2026-11-23T03:00:00.000Z', reasonCode: 'COMPLAINT', note: null });
    }
  });

  it('Q-03 lists every depot with its permits; no permit recorded is an empty list, and a kind that carries a phone number is nulled', async () => {
    const res = await build(WHOLE, {
      permits: jest.fn(async (ids: readonly string[]) => [
        { depotId: ids[0], kind: 'SLHS', validUntil: '2027-06-30' },
        { depotId: ids[0], kind: 'SLHS urus 081234567890', validUntil: '2027-01-01' },
      ]),
    }).service.answer('Q-03', user, {}, NOW);
    expect(res).toMatchObject({ metricId: 'Q-03', status: 'ok', unit: 'depot x izin', period: { unit: 'day' } });
    expect(res.value).toEqual({
      byDepot: [
        { depotId: D1, code: 'DPT-01', permits: [{ kind: 'SLHS', validUntil: '2027-06-30' }, { kind: null, validUntil: '2027-01-01' }] },
        { depotId: D2, code: 'DPT-02', permits: [] },
      ],
    });
    expect((await build(WHOLE, { permits: jest.fn(async () => null) }).service.answer('Q-03', user, {}, NOW)).status).toBe('belum_ada');
    expect((await build(scopeOf([])).service.answer('Q-03', user, {}, NOW)).status).toBe('belum_ada');
  });

  it('sends a machine account no text a person typed: the hold note, the lab name and the kind of permit are null', async () => {
    const machine = { ...user, role: 'MACHINE', via: 'machine' } as unknown as AuthenticatedUser;
    const { service } = build(WHOLE, { holds: jest.fn(async (ids: readonly string[]) => [{ depotId: ids[0], reasonCode: 'OTHER', note: 'Pak Budi sakit, uji ulang', startedAt: '2026-11-23T03:00:00.000Z' }]) });
    for (const id of ['Q-01', 'Q-02', 'Q-03']) {
      const res = await service.answer(id, machine, {}, NOW);
      expect(res.status).toBe('ok');
      expect(JSON.stringify(res.value)).not.toMatch(/Budi|Lab A|SLHS/);
    }
    expect((await service.answer('Q-02', machine, {}, NOW)).value).toMatchObject({ byDepot: [{ hold: { active: true, reasonCode: 'OTHER', note: null } }, { hold: { active: false } }] });
    expect(JSON.stringify((await service.answer('Q-02', user, {}, NOW)).value)).toContain('Budi');
  });

  it('Q-02 is belum_ada when the source fails or nobody is readable', async () => {
    expect((await build(WHOLE, { holds: jest.fn(async () => null) }).service.answer('Q-02', user, {}, NOW)).status).toBe('belum_ada');
    expect((await build(scopeOf([])).service.answer('Q-02', user, {}, NOW)).status).toBe('belum_ada');
  });
});

describe('a closed depot in the metrics about now', () => {
  const CLOSED_D2 = { ...WHOLE, network: NAMES.map((d) => ({ ...d, active: d.id !== D2 })) } as ReadScope;

  it('S-01, S-07, Q-01, Q-02 and Q-03 answer about the open depots only', async () => {
    for (const id of ['S-01', 'S-07', 'Q-01', 'Q-02', 'Q-03']) {
      const out = await build(CLOSED_D2).service.answer(id, user, {}, NOW);
      expect((out.value as { byDepot: { depotId: string }[] }).byDepot.map((r) => r.depotId)).toEqual([D1]);
    }
    expect((await build(CLOSED_D2).service.answer('S-01', user, {}, NOW)).value).toMatchObject({ depots: 1, lines: 4, availableByType: { GALON: 40 } });
  });

  it('S-06 forecasts no sales for it, S-05 still counts what was ordered for it', async () => {
    const b = build(CLOSED_D2);
    await b.service.answer('S-06', user, {}, NOW);
    expect(b.sources.salesForecast.mock.calls).toEqual([[D1]]);
    expect((await b.service.answer('S-05', user, {}, NOW)).value).toEqual({ orders: 2, valueIdr: 41_000 });
  });

  it('counts every depot when the list of depots could not be read', async () => {
    expect((await build(WHOLE).service.answer('S-01', user, {}, NOW)).value).toMatchObject({ depots: 2 });
  });

  it('is belum_ada when every readable depot is closed', async () => {
    const shut = { ...WHOLE, network: NAMES.map((d) => ({ ...d, active: false })) } as ReadScope;
    expect((await build(shut).service.answer('Q-03', user, {}, NOW)).status).toBe('belum_ada');
  });
});
