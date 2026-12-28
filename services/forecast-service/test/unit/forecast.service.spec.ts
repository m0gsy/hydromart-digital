import { SettingsCache, RestrictedCustomers } from '@hydromart/platform';
import { ForecastService } from '../../src/application/services/forecast.service';
import { FakeForecastRepository } from '../support/fakes';
import { IngestCommand } from '../../src/application/ports/forecast.repository';
import { ForecastConfigService } from '../../src/config/forecast-config.service';

/**
 * PR-J: the model choice is read from the settings slice now. An empty cache answers with
 * the env default for every key, which is exactly today's behaviour — so this stub keeps
 * every existing expectation true while the seam stays exercised.
 */
const settingsStub = () => new SettingsCache({ loadAll: async () => [] });


/** Churn ranking is what these tests are about; names are a decoration on it. */
const noNames = async () => new Map<string, string>();
const noneRestricted = async () => new Set<string>();


// FCS-01: history ends YESTERDAY, so "now" is the day after the orders.
const NOW = new Date('2026-07-12T12:00:00Z');
const AT = new Date('2026-07-11T08:00:00Z'); // the day before NOW → lands on the last history day

const configStub = { churnWindowDays: 45, forecastModelForDepot: () => 'heuristic' } as unknown as ForecastConfigService;

function makeIngest(overrides: Partial<IngestCommand> = {}): IngestCommand {
  return {
    orderId: 'order-1',
    customerId: 'cust-1',
    depotId: null,
    total: 85000,
    at: AT,
    items: [{ productId: 'a', productName: 'Aqua 19L', sku: 'AQ19', unit: 'galon', quantity: 3 }],
    ...overrides,
  };
}

describe('ForecastService', () => {
  let repo: FakeForecastRepository;
  let service: ForecastService;

  beforeEach(() => {
    repo = new FakeForecastRepository();
    service = new ForecastService(repo, configStub, noNames, settingsStub(), noneRestricted);
  });

  it('ingest sums QUANTITY (not order count) into daily demand', async () => {
    await service.ingest(makeIngest()); // quantity 3

    const res = await service.demand({ productId: 'a', now: NOW });

    expect(res.history[res.history.length - 1]).toBe(3); // 3 units, not 1 order
    expect(res.history.reduce((s, x) => s + x, 0)).toBe(3);
  });

  it('ingest is idempotent per orderId (double ingest leaves totals unchanged)', async () => {
    await service.ingest(makeIngest());
    await service.ingest(makeIngest()); // same orderId again

    const res = await service.demand({ productId: 'a', now: NOW });

    expect(res.history.reduce((s, x) => s + x, 0)).toBe(3);
    expect(repo.ingestedOrderIds.size).toBe(1);
  });

  it('demand global (depotId undefined) sums across depots', async () => {
    await service.ingest(
      makeIngest({ orderId: 'o1', depotId: 'd1', items: [{ productId: 'a', productName: 'A', sku: 'A', unit: 'u', quantity: 2 }] }),
    );
    await service.ingest(
      makeIngest({ orderId: 'o2', depotId: 'd2', items: [{ productId: 'a', productName: 'A', sku: 'A', unit: 'u', quantity: 5 }] }),
    );

    const res = await service.demand({ productId: 'a', now: NOW }); // depotId omitted → global

    expect(res.history.reduce((s, x) => s + x, 0)).toBe(7);
  });

  it('demand depot-scoped filters to one depot', async () => {
    await service.ingest(
      makeIngest({ orderId: 'o1', depotId: 'd1', items: [{ productId: 'a', productName: 'A', sku: 'A', unit: 'u', quantity: 2 }] }),
    );
    await service.ingest(
      makeIngest({ orderId: 'o2', depotId: 'd2', items: [{ productId: 'a', productName: 'A', sku: 'A', unit: 'u', quantity: 5 }] }),
    );

    const res = await service.demand({ productId: 'a', depotId: 'd1', now: NOW });

    expect(res.history.reduce((s, x) => s + x, 0)).toBe(2);
  });

  it('demand with empty history → all-zero forecast, no throw', async () => {
    const res = await service.demand({ productId: 'unseen', historyDays: 30, horizonDays: 7, now: NOW });

    expect(res.history).toHaveLength(30);
    expect(res.history.every((x) => x === 0)).toBe(true);
    expect(res.predictedDaily).toHaveLength(7);
    expect(res.predictedDaily.every((x) => x === 0)).toBe(true);
    expect(res.predictedTotal).toBe(0);
    expect(res.name).toBeNull();
  });

  it('demand enriches name/sku/unit from ProductRef', async () => {
    await service.ingest(makeIngest());

    const res = await service.demand({ productId: 'a', now: NOW });

    expect(res).toMatchObject({ productId: 'a', name: 'Aqua 19L', sku: 'AQ19', unit: 'galon' });
  });

  it('depotRollup ranks products by predictedTotal desc and respects limit', async () => {
    await service.ingest(
      makeIngest({ orderId: 'o1', depotId: 'd1', items: [{ productId: 'a', productName: 'A', sku: 'A', unit: 'u', quantity: 10 }] }),
    );
    await service.ingest(
      makeIngest({ orderId: 'o2', depotId: 'd1', items: [{ productId: 'b', productName: 'B', sku: 'B', unit: 'u', quantity: 1 }] }),
    );

    const all = await service.depotRollup({ depotId: 'd1', now: NOW });
    expect(all.map((i) => i.productId)).toEqual(['a', 'b']); // higher predictedTotal first
    expect(all[0].predictedTotal).toBeGreaterThanOrEqual(all[1].predictedTotal);

    const limited = await service.depotRollup({ depotId: 'd1', limit: 1, now: NOW });
    expect(limited).toHaveLength(1);
    expect(limited[0].productId).toBe('a');
  });

  it('clamps horizonDays above 90 → predictedDaily length == 90', async () => {
    await service.ingest(makeIngest());

    const res = await service.demand({ productId: 'a', horizonDays: 10000, now: NOW });

    expect(res.predictedDaily).toHaveLength(90);
  });

  it('clamps historyDays below 7 up to 7 (history length == 7)', async () => {
    const res = await service.demand({ productId: 'unseen', historyDays: 1, now: NOW });

    expect(res.history).toHaveLength(7);
  });

  it('salesForecast sums order totals per depot-day and projects, echoing depotId', async () => {
    await service.ingest(makeIngest({ orderId: 'o1', customerId: 'c1', depotId: 'd1', total: 50000 }));
    await service.ingest(makeIngest({ orderId: 'o2', customerId: 'c2', depotId: 'd1', total: 30000 }));

    const res = await service.salesForecast({ depotId: 'd1', now: NOW });

    expect(res.depotId).toBe('d1');
    expect(res.history[res.history.length - 1]).toBe(80000); // both totals, same day + depot
    expect(res.predictedDaily).toHaveLength(7);
  });

  it('salesForecast global (depotId omitted) sums across depots and echoes null', async () => {
    await service.ingest(makeIngest({ orderId: 'o1', customerId: 'c1', depotId: 'd1', total: 50000 }));
    await service.ingest(makeIngest({ orderId: 'o2', customerId: 'c2', depotId: 'd2', total: 30000 }));

    const res = await service.salesForecast({ now: NOW });

    expect(res.depotId).toBeNull();
    expect(res.history[res.history.length - 1]).toBe(80000);
  });

  it('salesForecast depot-scoped filters revenue to one depot', async () => {
    await service.ingest(makeIngest({ orderId: 'o1', customerId: 'c1', depotId: 'd1', total: 50000 }));
    await service.ingest(makeIngest({ orderId: 'o2', customerId: 'c2', depotId: 'd2', total: 30000 }));

    const res = await service.salesForecast({ depotId: 'd1', now: NOW });

    expect(res.history[res.history.length - 1]).toBe(50000);
  });

  it('salesForecast with no revenue → all-zero forecast', async () => {
    const res = await service.salesForecast({ depotId: 'none', now: NOW });

    expect(res.history.every((x) => x === 0)).toBe(true);
    expect(res.predictedTotal).toBe(0);
  });

  it('churnList ranks by recency (most-stale first) and returns ISO lastOrderAt', async () => {
    await service.ingest(makeIngest({ orderId: 'o1', customerId: 'recent', at: new Date('2026-07-10T00:00:00Z') }));
    await service.ingest(makeIngest({ orderId: 'o2', customerId: 'stale', at: new Date('2026-05-01T00:00:00Z') }));

    const { customers } = await service.churnList({ now: NOW });

    expect(customers.map((c) => c.customerId)).toEqual(['stale', 'recent']);
    expect(customers[0].riskScore).toBeGreaterThanOrEqual(customers[1].riskScore);
    expect(customers[0].lastOrderAt).toBe('2026-05-01T00:00:00.000Z');
  });

  // FCS-02: the oldest-first take used to fill with customers who lapsed long ago, so a small
  // limit never reached anyone still winnable.
  it('FCS-02: churnList leaves out customers lost beyond three windows, before the limit applies', async () => {
    await service.ingest(makeIngest({ orderId: 'gone', customerId: 'gone', at: new Date('2025-01-01T00:00:00Z') }));
    await service.ingest(makeIngest({ orderId: 'live', customerId: 'live', at: new Date('2026-05-20T00:00:00Z') }));

    const { customers } = await service.churnList({ now: NOW, limit: 1 });

    expect(customers.map((c) => c.customerId)).toEqual(['live']);
  });

  it('churnList folds Monetary in: a high-spend customer bands lower than a low-spend one at the same recency', async () => {
    const monConfig = { churnWindowDays: 30, churnMonetaryRef: 500_000, forecastModelForDepot: () => 'heuristic' } as unknown as ForecastConfigService;
    const monService = new ForecastService(repo, monConfig, noNames, settingsStub(), noneRestricted);
    const lapsed = new Date('2026-06-11T12:00:00Z'); // 30 days before NOW → recency 1
    await monService.ingest(makeIngest({ orderId: 'lo', customerId: 'low', at: lapsed, total: 10_000 }));
    await monService.ingest(makeIngest({ orderId: 'hi', customerId: 'high', at: lapsed, total: 500_000 }));

    const { customers } = await monService.churnList({ now: NOW });
    const low = customers.find((c) => c.customerId === 'low')!;
    const high = customers.find((c) => c.customerId === 'high')!;
    expect(low.riskBand).toBe('HIGH');
    expect(high.riskBand).toBe('MEDIUM');
    expect(high.riskScore).toBeLessThan(low.riskScore);
  });

  /*
   * S2. The depot CRM card scored one customer at a time. The trap this avoids: looking the
   * customer up in `churnList` would report LOW for anyone outside the top-N, when the truth
   * is "not in the sample" — and LOW is the answer a manager acts on by doing nothing.
   */
  it('churnFor scores one customer with the SAME rule the at-risk list uses', async () => {
    await service.ingest(
      makeIngest({ orderId: 'o1', customerId: 'stale', at: new Date('2026-05-01T00:00:00Z') }),
    );
    await service.ingest(
      makeIngest({ orderId: 'o2', customerId: 'recent', at: new Date('2026-07-10T00:00:00Z') }),
    );

    const { customers } = await service.churnList({ now: NOW });
    const fromList = customers.find((c) => c.customerId === 'stale')!;
    const alone = await service.churnFor('stale', NOW);
    expect(alone).not.toBeNull();
    expect(alone!.riskBand).toBe(fromList.riskBand);
    expect(alone!.riskScore).toBeCloseTo(fromList.riskScore, 10);
    expect(alone!.daysSince).toBe(fromList.daysSince);
  });

  // Null, not LOW. A customer who has never ordered has no recency, so there is no risk to
  // report — and calling that "low risk" is a claim nobody measured.
  it('churnFor returns null for a customer with no activity at all', async () => {
    expect(await service.churnFor('never-ordered', NOW)).toBeNull();
  });

  // The production path takes no `now`: it reads the clock. A customer who ordered a moment
  // ago has zero recency, so their risk must be LOW against a real wall clock too.
  it('churnFor reads the clock when no now is passed', async () => {
    await service.ingest(makeIngest({ orderId: 'o-now', customerId: 'fresh', at: new Date() }));
    const risk = await service.churnFor('fresh');
    expect(risk).not.toBeNull();
    expect(risk!.daysSince).toBe(0);
    expect(risk!.riskBand).toBe('LOW');
  });

  // §G-3: a re-engage list nobody can put a name to is a list nobody calls.
  it('churnList carries the account name, and only asks about the rows it kept', async () => {
    const asked: string[][] = [];
    const named = new ForecastService(
      repo,
      configStub,
      async (ids: string[]) => {
        asked.push(ids);
        return new Map([['stale', 'Budi']]);
      },
      settingsStub(),
      noneRestricted,
    );
    await named.ingest(makeIngest({ orderId: 'o1', customerId: 'stale', at: new Date('2026-05-01T00:00:00Z') }));
    await named.ingest(makeIngest({ orderId: 'o2', customerId: 'recent', at: new Date('2026-07-10T00:00:00Z') }));

    const { customers } = await named.churnList({ now: NOW, limit: 1 });

    expect(customers).toHaveLength(1);
    expect(customers[0]).toMatchObject({ customerId: 'stale', customerName: 'Budi' });
    expect(asked).toEqual([['stale']]);
  });

  // Fail-soft: an unreachable auth-service costs the names, never the ranking.
  it('churnList still ranks when no name comes back', async () => {
    await service.ingest(makeIngest({ orderId: 'o1', customerId: 'stale', at: new Date('2026-05-01T00:00:00Z') }));

    const { customers } = await service.churnList({ now: NOW });

    expect(customers[0].customerName).toBeNull();
  });

  // F-019: served, but on no list made to approach them. An unanswered question empties no list
  // quietly: it fails.
  it('churnList leaves out a customer who restricts processing, and fails when nobody can say', async () => {
    const asking = (restricted: RestrictedCustomers) =>
      new ForecastService(repo, configStub, noNames, settingsStub(), restricted);
    await service.ingest(makeIngest({ orderId: 'o1', customerId: 'stale', at: new Date('2026-05-01T00:00:00Z') }));
    await service.ingest(makeIngest({ orderId: 'o2', customerId: 'limited', at: new Date('2026-05-01T00:00:00Z') }));

    const { customers } = await asking(async () => new Set(['limited'])).churnList({ now: NOW });
    expect(customers.map((c) => c.customerId)).toEqual(['stale']);
    await expect(
      asking(async () => Promise.reject(new Error('auth down'))).churnList({ now: NOW }),
    ).rejects.toThrow('auth down');
  });

  it('churnList empty state → no customers, no throw', async () => {
    const { customers } = await service.churnList({ now: NOW });
    expect(customers).toEqual([]);
  });

  it('churnList windowDays override changes banding vs the config default', async () => {
    // One-time buyer (freqWeight 1) 12 days before NOW. Score = recency = daysSince/window,
    // banded in tertiles: window 45 → 12/45 = 0.27 → LOW; window 30 → 12/30 = 0.40 → MEDIUM.
    await service.ingest(makeIngest({ orderId: 'o1', customerId: 'x', at: new Date('2026-06-29T12:00:00Z') }));

    const def = await service.churnList({ now: NOW });
    expect(def.customers[0].riskBand).toBe('LOW');

    const over = await service.churnList({ windowDays: 30, now: NOW });
    expect(over.customers[0].riskBand).toBe('MEDIUM');
  });

  it('churnList limit clamps below 1 up to 1 and slices', async () => {
    const day = 86_400_000;
    for (let i = 0; i < 3; i += 1) {
      await service.ingest(
        makeIngest({ orderId: `o${i}`, customerId: `c${i}`, at: new Date(NOW.getTime() - (i + 1) * day) }),
      );
    }

    const { customers } = await service.churnList({ limit: 0, now: NOW });
    expect(customers).toHaveLength(1);
  });

  // FCS-01: today is still being sold. A half-finished day counted as a whole one reads as a
  // collapse in the trend.
  it('FCS-01: leaves the current business day out of every series', async () => {
    await service.ingest(makeIngest({ orderId: 'today', at: new Date('2026-07-12T08:00:00Z') }));
    const demand = await service.demand({ productId: 'a', now: NOW });
    expect(demand.history.reduce((s, x) => s + x, 0)).toBe(0);
    const sales = await service.salesForecast({ now: NOW });
    expect(sales.history.reduce((s, x) => s + x, 0)).toBe(0);
    const rollup = await service.depotRollup({ depotId: 'any', now: NOW });
    expect(rollup).toEqual([]);
  });
});
