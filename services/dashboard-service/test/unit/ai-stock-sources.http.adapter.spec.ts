import { DashboardConfigService } from '../../src/config/dashboard-config.service';
import { AiStockSourcesHttpAdapter } from '../../src/infrastructure/http/ai-stock-sources.http.adapter';

const D1 = '11111111-1111-4111-8111-111111111111';
const D2 = '22222222-2222-4222-8222-222222222222';
const RANGE = { from: '2026-10-31T17:00:00.000Z', to: '2026-11-30T17:00:00.000Z' };

function adapter(forecast: string | null = 'http://forecast.test') {
  const config = {
    orderServiceUrl: 'http://order.test',
    depotServiceUrl: 'http://depot.test',
    forecastServiceUrl: forecast ?? undefined,
    internalServiceKey: 'k',
  } as unknown as DashboardConfigService;
  return new AiStockSourcesHttpAdapter(config);
}

/** Answers every call with `body` (or a failure), and records the calls. */
function answer(body: unknown, ok = true) {
  const calls: { url: URL; init?: RequestInit }[] = [];
  jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    calls.push({ url: new URL(String(input)), init });
    if (body === 'throw') throw new Error('network down');
    return { ok, status: ok ? 200 : 503, json: async () => body } as unknown as Response;
  });
  return calls;
}

afterEach(() => jest.restoreAllMocks());

const position = { depotId: D1, lines: 4, lowLines: 1, outLines: 0, byType: [{ itemType: 'GALON', availableUnits: 9, onHandUnits: 10, lines: 2 }] };
const lossRow = { depotId: D1, itemType: 'GALON', units: 3, valueIdr: null, unpricedUnits: 3 };
const meterRow = { day: '2026-11-02', meterLiters: 2600, soldLiters: 2430, varianceLiters: 170, varianceGallons: 8.95, varianceIdr: null, sourceLiters: null, roYieldPct: null };

describe('AiStockSourcesHttpAdapter (HD-6 H4), depot-service', () => {
  it('asks for the depots (and the instants) with the internal key', async () => {
    const calls = answer({ items: [position] });
    await expect(adapter().position([D1, D2])).resolves.toEqual([position]);
    expect(calls[0].url.pathname).toBe('/api/v1/internal/ai-stock/position');
    expect(calls[0].url.searchParams.get('depotIds')).toBe(`${D1},${D2}`);
    expect((calls[0].init?.headers as Record<string, string>)['x-internal-key']).toBe('k');

    const w = answer({ items: [lossRow] });
    await expect(adapter().wastage([D1], RANGE)).resolves.toEqual([lossRow]);
    expect(w[0].url.pathname).toBe('/api/v1/internal/ai-stock/wastage');
    expect(w[0].url.searchParams.get('from')).toBe(RANGE.from);
    expect(w[0].url.searchParams.get('to')).toBe(RANGE.to);
    const o = answer({ items: [lossRow] });
    await adapter().opname([D1], RANGE);
    expect(o[0].url.pathname).toBe('/api/v1/internal/ai-stock/opname');
    const p = answer({ items: [{ depotId: D1, orders: 2, valueIdr: 5 }] });
    await expect(adapter().openPurchases([D1])).resolves.toEqual([{ depotId: D1, orders: 2, valueIdr: 5 }]);
    expect(p[0].url.pathname).toBe('/api/v1/internal/ai-stock/open-purchases');
  });

  it.each([
    ['a failed call', { items: [] }, false],
    ['an unreachable service', 'throw', true],
    ['an answer without the list', {}, true],
    ['a row for a depot nobody asked about', { items: [{ ...position, depotId: D2 }] }, true],
    ['a row with a string for a number', { items: [{ ...position, lines: '4' }] }, true],
    ['a row with a broken breakdown', { items: [{ ...position, byType: [{ itemType: 'GALON' }] }] }, true],
  ])('position is null for %s', async (_name, body, ok) => {
    answer(body, ok as boolean);
    await expect(adapter().position([D1])).resolves.toBeNull();
  });

  it.each([
    ['a loss row without its type', { items: [{ ...lossRow, itemType: 3 }] }],
    ['a loss row with a string value', { items: [{ ...lossRow, valueIdr: 'x' }] }],
    ['a loss row for another depot', { items: [{ ...lossRow, depotId: D2 }] }],
  ])('wastage and opname are null for %s', async (_name, body) => {
    answer(body);
    await expect(adapter().wastage([D1], RANGE)).resolves.toBeNull();
    await expect(adapter().opname([D1], RANGE)).resolves.toBeNull();
  });

  it('open purchases are null for a row that is not numbers', async () => {
    answer({ items: [{ depotId: D1, orders: 'a', valueIdr: 1 }] });
    await expect(adapter().openPurchases([D1])).resolves.toBeNull();
  });
});

describe('AiStockSourcesHttpAdapter (HD-6 H4), order-service meter', () => {
  it('asks the history of one depot for the days', async () => {
    const calls = answer([meterRow]);
    await expect(adapter().meterDays(D1, '2026-11-01', '2026-11-30')).resolves.toEqual([meterRow]);
    expect(calls[0].url.pathname).toBe(`/api/v1/reports/meter/${D1}`);
    expect(calls[0].url.searchParams.get('from')).toBe('2026-11-01');
    expect(calls[0].url.searchParams.get('to')).toBe('2026-11-30');
  });

  it.each([
    ['a failed call', [meterRow], false],
    ['an answer that is not a list', { rows: [] }, true],
    ['a day outside the days asked', [{ ...meterRow, day: '2026-12-01' }], true],
    ['a day before the days asked', [{ ...meterRow, day: '2026-10-31' }], true],
    ['a row with a string for a number', [{ ...meterRow, soldLiters: '1' }], true],
    ['a row without the raw-water litres', [{ ...meterRow, sourceLiters: undefined }], true],
    ['a row without the rupiah column (an order-service from before 27-A)', [{ ...meterRow, varianceIdr: undefined }], true],
  ])('is null for %s', async (_name, body, ok) => {
    answer(body, ok as boolean);
    await expect(adapter().meterDays(D1, '2026-11-01', '2026-11-30')).resolves.toBeNull();
  });
});

describe('AiStockSourcesHttpAdapter (HD-6 H4), forecast-service', () => {
  const forecast = { depotId: D1, avgDaily: 1, trendSlope: 0, predictedDaily: [1, 2, 3, 4, 5, 6, 7], predictedTotal: 28, history: [] };

  it('asks 7 days ahead from 30 days of history for one depot', async () => {
    const calls = answer(forecast);
    await expect(adapter().salesForecast(D1)).resolves.toEqual({ predictedDaily: [1, 2, 3, 4, 5, 6, 7], predictedTotal: 28 });
    expect(calls[0].url.pathname).toBe('/api/v1/forecast/sales');
    expect(calls[0].url.searchParams.get('depotId')).toBe(D1);
    expect(calls[0].url.searchParams.get('historyDays')).toBe('30');
    expect(calls[0].url.searchParams.get('horizonDays')).toBe('7');
  });

  it('is null without a forecast service, and for any answer that is not whole', async () => {
    answer(forecast);
    await expect(adapter('').salesForecast(D1)).resolves.toBeNull();
    await expect(adapter(null).salesForecast(D1)).resolves.toBeNull();
    for (const body of [
      { ...forecast, depotId: D2 },
      { ...forecast, depotId: null },
      { ...forecast, predictedTotal: '28' },
      { ...forecast, predictedDaily: [1, 2, 3] },
      { ...forecast, predictedDaily: [1, 2, 3, 4, 5, 6, 'x'] },
      { ...forecast, predictedDaily: 'no' },
    ]) {
      jest.restoreAllMocks();
      answer(body);
      await expect(adapter().salesForecast(D1)).resolves.toBeNull();
    }
    jest.restoreAllMocks();
    answer({}, false);
    await expect(adapter().salesForecast(D1)).resolves.toBeNull();
  });
});

describe('AiStockSourcesHttpAdapter, a depot-service without onHandUnits', () => {
  it('still answers position, with onHandUnits null; a non-number onHandUnits is refused', async () => {
    const bare = { itemType: 'GALON', availableUnits: 9, lines: 2 };
    answer({ items: [{ ...position, byType: [bare] }] });
    await expect(adapter().position([D1])).resolves.toEqual([{ ...position, byType: [{ ...bare, onHandUnits: null }] }]);
    answer({ items: [{ ...position, byType: [{ ...bare, onHandUnits: 'x' }] }] });
    await expect(adapter().position([D1])).resolves.toBeNull();
  });
});

describe('AiStockSourcesHttpAdapter HD-AK2: order use, lab tests, holds', () => {
  const test = { depotId: D1, kind: 'ECOLI', latest: { takenOn: '2026-12-01', resultOn: '2026-12-02', result: 'FAIL', labName: 'Lab A' }, dueOn: '2027-03-01' };
  const hold = { depotId: D1, reasonCode: 'LAB_FAIL', note: null, startedAt: '2026-11-23T03:00:00.000Z' };

  it('asks the three internal routes and returns what they answer', async () => {
    const u = answer({ items: [{ depotId: D1, itemType: 'TUTUP', units: 4 }] });
    await expect(adapter().orderUse([D1], RANGE)).resolves.toEqual([{ depotId: D1, itemType: 'TUTUP', units: 4 }]);
    expect(u[0].url.pathname).toBe('/api/v1/internal/ai-stock/order-use');
    expect(u[0].url.searchParams.get('from')).toBe(RANGE.from);
    const l = answer({ items: [test, { depotId: D1, kind: 'LENGKAP', latest: null, dueOn: null }] });
    await expect(adapter().labTests([D1])).resolves.toHaveLength(2);
    expect(l[0].url.pathname).toBe('/api/v1/internal/ai-stock/lab-tests');
    const h = answer({ items: [hold, { ...hold, depotId: D1, note: 'x' }] });
    await expect(adapter().holds([D1])).resolves.toHaveLength(2);
    expect(h[0].url.pathname).toBe('/api/v1/internal/ai-stock/holds');
  });

  it('asks the permits route; a row without its kind or its day, or a failed read, is null', async () => {
    const permit = { depotId: D1, kind: 'SLHS', validUntil: '2027-06-30' };
    const p = answer({ items: [permit] });
    await expect(adapter().permits([D1])).resolves.toEqual([permit]);
    expect(p[0].url.pathname).toBe('/api/v1/internal/ai-stock/permits');
    for (const body of [{ items: [{ ...permit, kind: 1 }] }, { items: [{ ...permit, validUntil: null }] }, 'throw'] as const) {
      answer(body);
      await expect(adapter().permits([D1])).resolves.toBeNull();
    }
  });

  it.each([
    ['a use row without units', { items: [{ depotId: D1, itemType: 'TUTUP', units: 'x' }] }],
    ['a use row for a depot nobody asked about', { items: [{ depotId: D2, itemType: 'TUTUP', units: 1 }] }],
  ])('order use is null for %s', async (_n, body) => {
    answer(body);
    await expect(adapter().orderUse([D1], RANGE)).resolves.toBeNull();
  });

  it.each([
    ['no kind', { items: [{ ...test, kind: 3 }] }],
    ['a latest that is not an object', { items: [{ ...test, latest: 'x' }] }],
    ['a latest without its fields', { items: [{ ...test, latest: { takenOn: 'a' } }] }],
    ['a latest that is missing', { items: [{ depotId: D1, kind: 'ECOLI', dueOn: null }] }],
    ['a due day that is a number', { items: [{ ...test, dueOn: 5 }] }],
    ['a failed read', 'throw'],
  ])('lab tests are null for %s', async (_n, body) => {
    answer(body);
    await expect(adapter().labTests([D1])).resolves.toBeNull();
  });

  it.each([
    ['no reason', { items: [{ ...hold, reasonCode: 1 }] }],
    ['a note that is a number', { items: [{ ...hold, note: 1 }] }],
    ['no start', { items: [{ ...hold, startedAt: null }] }],
    ['a failed read', 'throw'],
  ])('holds are null for %s', async (_n, body) => {
    answer(body);
    await expect(adapter().holds([D1])).resolves.toBeNull();
  });
});
