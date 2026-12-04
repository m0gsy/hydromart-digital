import { PricingAdjustType } from '../../src/domain/pricing-rule';
import { PricingService, CreateRuleInput } from '../../src/application/services/pricing.service';
import {
  PricingRuleNotFoundError,
  InvalidPricingWindowError,
  DepotNotFoundError,
} from '../../src/domain/errors';
import { FakePricingRuleRepository } from '../support/fakes';

// Minimal inventory + depot repo fakes sufficient for pricing (findPrices / findById).
class InvStub {
  prices = new Map<string, number>(); // productId -> sellPrice
  lines = new Map<string, string>(); // productId -> label
  async findLine(_depotId: string, _type: unknown, productId: string) {
    return this.lines.has(productId) ? ({ label: this.lines.get(productId) } as never) : null;
  }
  async findPrices(_depotId: string, productIds: string[]) {
    return productIds
      .filter((id) => this.prices.has(id))
      .map((id) => ({ productId: id, sellPrice: this.prices.get(id)! }));
  }
}
class DepotStub {
  // `present` rather than `exists`: the repository port now HAS an exists() method, and a
  // boolean field of that name would shadow it (audit S-19).
  present = true;
  async findById() {
    return this.present ? ({ id: 'd1', name: 'Jatiwaringin' } as never) : null;
  }
  async exists() {
    return this.present;
  }
}

class TierStub {
  rows: unknown[] = [];
  async listForDepot() {
    return this.rows;
  }
}

function make() {
  const rules = new FakePricingRuleRepository();
  const inv = new InvStub();
  const depots = new DepotStub();
  const tiers = new TierStub();
  const config = { pricingTimeZone: 'Asia/Jakarta' } as never;
  const service = new PricingService(
    rules as never,
    inv as never,
    depots as never,
    tiers as never,
    config,
  );
  return { service, rules, inv, depots, tiers };
}

const baseInput: CreateRuleInput = {
  productId: null,
  adjustType: PricingAdjustType.PERCENT,
  value: -10,
  daysOfWeek: [],
  startMinute: null,
  endMinute: null,
  validFrom: null,
  validUntil: null,
  priority: 0,
  active: true,
};

describe('PricingService CRUD', () => {
  it('rejects create for an unknown depot', async () => {
    const { service, depots } = make();
    depots.present = false;
    await expect(service.create('d1', baseInput, 'actor-1')).rejects.toBeInstanceOf(DepotNotFoundError);
  });

  it('rejects an inverted time window', async () => {
    const { service } = make();
    await expect(
      service.create('d1', { ...baseInput, startMinute: 600, endMinute: 300 }, 'actor-1'),
    ).rejects.toBeInstanceOf(InvalidPricingWindowError);
  });

  it('rejects an inverted date range', async () => {
    const { service } = make();
    await expect(
      service.create('d1', {
        ...baseInput,
        validFrom: new Date('2026-07-10T00:00:00Z'),
        validUntil: new Date('2026-07-01T00:00:00Z'),
      }, 'actor-1'),
    ).rejects.toBeInstanceOf(InvalidPricingWindowError);
  });

  it('creates, lists, updates, and removes a rule', async () => {
    const { service } = make();
    const created = await service.create('d1', baseInput, 'actor-1');
    expect(await service.list('d1')).toHaveLength(1);
    // CA-2-53: a second save has to say which version it started from.
    const updated = await service.update(
      created.id,
      { value: -20 }, 'actor-1',
      created.updatedAt.toISOString());
    expect(updated.value).toBe(-20);
    await service.remove(created.id, 'actor-1');
    expect(await service.list('d1')).toHaveLength(0);
  });

  it('throws when updating a missing rule', async () => {
    const { service } = make();
    await expect(service.update('nope', { value: 1 }, 'actor-1')).rejects.toBeInstanceOf(
      PricingRuleNotFoundError,
    );
  });
});

describe('PricingService.resolvePrices', () => {
  const at = new Date('2026-07-11T05:00:00Z'); // Sat 12:00 WIB

  it('merges sellPrice override and the winning rule per product', async () => {
    const { service, rules, inv } = make();
    inv.prices.set('p1', 15000);
    await service.create('d1', {
      ...baseInput,
      productId: 'p1',
      adjustType: PricingAdjustType.PERCENT,
      value: -10,
    }, 'actor-1');
    await service.create('d1', {
      ...baseInput,
      productId: null,
      adjustType: PricingAdjustType.FIXED,
      value: -500,
    }, 'actor-1');

    const out = await service.resolvePrices('d1', ['p1', 'p2'], at);
    const p1 = out.find((r) => r.productId === 'p1')!;
    expect(p1.sellPrice).toBe(15000);
    expect(p1.adjustType).toBe(PricingAdjustType.PERCENT); // product-specific beats depot-wide
    expect(p1.value).toBe(-10);

    const p2 = out.find((r) => r.productId === 'p2')!;
    expect(p2.sellPrice).toBeUndefined(); // no override
    expect(p2.adjustType).toBe(PricingAdjustType.FIXED); // depot-wide applies
    expect(p2.value).toBe(-500);
    void rules;
  });

  it('omits a product with neither an override nor a rule', async () => {
    const { service } = make();
    const out = await service.resolvePrices('d1', ['p9'], at);
    expect(out).toHaveLength(0);
  });

  describe('wholesale bands (design 16b)', () => {
    const tier = (over: Record<string, unknown> = {}) => ({
      id: 't1',
      depotId: 'd1',
      productId: null,
      label: '10+',
      minQty: 10,
      maxQty: null,
      priceIdr: 5500,
      active: true,
      ...over,
    });

    it('prices a quantity inside the band and leaves smaller orders alone', async () => {
      const { service, tiers } = make();
      tiers.rows = [tier()];
      const ten = await service.resolvePrices('d1', ['p9'], at, [10]);
      const nine = await service.resolvePrices('d1', ['p9'], at, [9]);
      expect(ten[0]).toMatchObject({ productId: 'p9', tierPrice: 5500 });
      expect(nine).toHaveLength(0);
    });

    it('ignores bands entirely when the caller sends no quantities', async () => {
      const { service, tiers } = make();
      tiers.rows = [tier()];
      expect(await service.resolvePrices('d1', ['p9'], at)).toHaveLength(0);
    });

    it('does not apply an inactive band or one the quantity has outgrown', async () => {
      const { service, tiers } = make();
      tiers.rows = [tier({ active: false }), tier({ id: 't2', minQty: 1, maxQty: 5 })];
      expect(await service.resolvePrices('d1', ['p9'], at, [10])).toHaveLength(0);
    });

    it('prefers a band pinned to the product over a depot-wide one, cheapest among equals', async () => {
      const { service, tiers } = make();
      tiers.rows = [
        tier({ id: 'wide', priceIdr: 5000 }),
        tier({ id: 'pinned', productId: 'p9', priceIdr: 5800 }),
        tier({ id: 'pinned2', productId: 'p9', priceIdr: 5600 }),
      ];
      const out = await service.resolvePrices('d1', ['p9'], at, [12]);
      expect(out[0]?.tierPrice).toBe(5600);
    });
  });

  /*
   * CA-2-53. Two people on the pricing screen at once used to produce whichever of them
   * saved last — on the row that decides what a customer is charged.
   */
  it('refuses a save built on a copy of the rule that is already out of date', async () => {
    const { service } = make();
    const created = await service.create('d1', baseInput, 'actor-1');
    const first = await service.update(created.id, { value: -10 }, 'actor-1', created.updatedAt.toISOString());

    await expect(
      service.update(created.id, { value: -30 }, 'actor-1', created.updatedAt.toISOString()),
    ).rejects.toMatchObject({ code: 'STALE_WRITE', status: 409 });
    expect((await service.get(created.id)).value).toBe(first.value);
  });

  it('refuses a rule save that says nothing about what it saw', async () => {
    const { service } = make();
    const created = await service.create('d1', baseInput, 'actor-1');
    await expect(service.update(created.id, { value: -30 }, 'actor-1')).rejects.toMatchObject({
      code: 'STALE_WRITE',
    });
  });
});

describe('PricingService audit trail (every dynamic price change has a name on it)', () => {
  let fetchMock: jest.SpyInstance;
  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true } as Response);
  });
  afterEach(() => fetchMock.mockRestore());

  const entries = () =>
    fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));

  function audited() {
    const m = make();
    const config = {
      pricingTimeZone: 'Asia/Jakarta',
      authServiceUrl: 'http://auth:3001',
      internalServiceKey: 'k'.repeat(16),
    } as never;
    const service = new PricingService(
      m.rules as never,
      m.inv as never,
      m.depots as never,
      m.tiers as never,
      config,
    );
    return { ...m, service };
  }

  it('records a created rule with its values and who made it', async () => {
    const { service } = audited();
    const rule = await service.create('d1', { ...baseInput, productId: 'p1', daysOfWeek: [6] }, 'u-1');
    expect(entries()).toEqual([
      expect.objectContaining({
        action: 'depot.pricing_rule.created',
        actorId: 'u-1',
        success: true,
        metadata: expect.objectContaining({
          depotId: 'd1',
          ruleId: rule.id,
          productId: 'p1',
          adjustType: PricingAdjustType.PERCENT,
          value: -10,
          daysOfWeek: [6],
          startMinute: null,
          endMinute: null,
          validFrom: null,
          validUntil: null,
          priority: 0,
          active: true,
        }),
      }),
    ]);
  });

  it('records an update as before and after (switching off included)', async () => {
    const { service } = audited();
    const rule = await service.create('d1', baseInput, 'u-1');
    fetchMock.mockClear();
    await service.update(rule.id, { value: -20, active: false }, 'u-2', rule.updatedAt.toISOString());
    const [entry] = entries();
    expect(entry.action).toBe('depot.pricing_rule.updated');
    expect(entry.actorId).toBe('u-2');
    expect(entry.metadata.before).toMatchObject({ value: -10, active: true });
    expect(entry.metadata.after).toMatchObject({ value: -20, active: false });
  });

  it('records the content of a deleted rule', async () => {
    const { service } = audited();
    const rule = await service.create('d1', { ...baseInput, priority: 7 }, 'u-1');
    fetchMock.mockClear();
    await service.remove(rule.id, 'u-3');
    const [entry] = entries();
    expect(entry.action).toBe('depot.pricing_rule.deleted');
    expect(entry.actorId).toBe('u-3');
    expect(entry.metadata).toMatchObject({ depotId: 'd1', ruleId: rule.id, value: -10, priority: 7 });
  });

  it('writes nothing when the change itself is refused', async () => {
    const { service } = audited();
    await expect(service.remove('nope', 'u-3')).rejects.toBeInstanceOf(PricingRuleNotFoundError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still changes the rule when the trail is unreachable (fail-open)', async () => {
    const { service } = audited();
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const rule = await service.create('d1', baseInput, 'u-1');
    const updated = await service.update(rule.id, { value: -5 }, 'u-1', rule.updatedAt.toISOString());
    expect(updated.value).toBe(-5);
    await service.remove(rule.id, 'u-1');
    expect(await service.list('d1')).toHaveLength(0);
  });

  describe('readable target (depot name + product name, ids only as a fallback)', () => {
    it('names depot and product on create, update and delete', async () => {
      const { service, inv } = audited();
      inv.lines.set('p1', 'Galon 19L');
      const rule = await service.create('d1', { ...baseInput, productId: 'p1' }, 'u-1');
      await service.update(rule.id, { value: -20 }, 'u-1', rule.updatedAt.toISOString());
      await service.remove(rule.id, 'u-1');
      expect(entries().map((e) => e.target)).toEqual([
        'Jatiwaringin · Galon 19L',
        'Jatiwaringin · Galon 19L',
        'Jatiwaringin · Galon 19L',
      ]);
    });

    it('says "Semua produk" for a rule on every product', async () => {
      const { service } = audited();
      await service.create('d1', baseInput, 'u-1');
      expect(entries()[0].target).toBe('Jatiwaringin · Semua produk');
    });

    it('falls back to the product id when the depot has no such line', async () => {
      const { service } = audited();
      await service.create('d1', { ...baseInput, productId: 'p-gone' }, 'u-1');
      expect(entries()[0].target).toBe('Jatiwaringin · p-gone');
    });

    it('falls back to the depot id when the depot is missing', async () => {
      const { service, depots } = audited();
      await service.create('d1', baseInput, 'u-1');
      depots.present = false;
      fetchMock.mockClear();
      const rule = [...(await service.list('d1'))][0];
      await service.remove(rule.id, 'u-1');
      expect(entries()[0].target).toBe('d1 · Semua produk');
    });

    it('a throwing depot lookup uses the depot id, the change succeeds, one audit is sent', async () => {
      const { service, depots } = audited();
      jest.spyOn(depots, 'findById').mockRejectedValue(new Error('db down'));
      const rule = await service.create('d1', { ...baseInput, productId: 'p1' }, 'u-1');
      expect(rule.id).toBeDefined();
      expect(entries()).toHaveLength(1);
      expect(entries()[0].target).toBe('d1 · p1');
      fetchMock.mockClear();
      await service.update(rule.id, { value: -1 }, 'u-1', rule.updatedAt.toISOString());
      expect(entries()).toHaveLength(1);
      fetchMock.mockClear();
      await service.remove(rule.id, 'u-1');
      expect(entries()).toHaveLength(1);
    });

    it('a throwing product lookup uses the product id, the change succeeds, one audit is sent', async () => {
      const { service, inv } = audited();
      jest.spyOn(inv, 'findLine').mockRejectedValue(new Error('db down'));
      const rule = await service.create('d1', { ...baseInput, productId: 'p1' }, 'u-1');
      expect(rule.id).toBeDefined();
      expect(entries()).toHaveLength(1);
      expect(entries()[0].target).toBe('Jatiwaringin · p1');
      fetchMock.mockClear();
      await service.update(rule.id, { value: -1 }, 'u-1', rule.updatedAt.toISOString());
      expect(entries()).toHaveLength(1);
      fetchMock.mockClear();
      await service.remove(rule.id, 'u-1');
      expect(entries()).toHaveLength(1);
    });

    it('a lookup rejecting with a non-Error still falls back, the change succeeds', async () => {
      // The catch itself must not throw: `(err as Error).message` on undefined would.
      const { service, depots } = audited();
      jest.spyOn(depots, 'findById').mockRejectedValue(undefined);
      const rule = await service.create('d1', baseInput, 'u-1');
      expect(rule.id).toBeDefined();
      expect(entries()).toHaveLength(1);
      expect(entries()[0].target).toBe('d1 · Semua produk');
    });
  });
});
