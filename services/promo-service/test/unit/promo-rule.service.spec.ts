import { PromoDepotOnHoldError } from '../../src/domain/errors';
import { DepotNamePort } from '../../src/application/ports/depot-name.port';
import { HeldDepotsHttpAdapter } from '../../src/infrastructure/http/held-depots.http.adapter';
import { randomUUID } from 'node:crypto';

import { StaleWriteError } from '@hydromart/platform';

import {
  CreatePromoRuleData,
  PromoApplicationInWindow,
  PromoRuleOrderSample,
  PromoRuleRecord,
  PromoRuleRepository,
  PromoRuleUsage,
  UpdatePromoRuleData,
} from '../../src/application/ports/promo-rule.repository';
import { PromoRuleCandidate } from '../../src/domain/promo-rule';
import {
  PromoRuleService,
  PromoRuleValidationError,
  REPORT_AUDIT_CAP,
  REPORT_ROW_CAP,
} from '../../src/application/services/promo-rule.service';
import { PromoRuleInUseError, PromoRuleNotFoundError } from '../../src/domain/errors';
import { PromoConfigService } from '../../src/config/promo-config.service';
import { InMemoryVoucherRepository } from '../support/fakes';

class InMemoryPromoRuleRepository implements PromoRuleRepository {
  rows: PromoRuleRecord[] = [];
  applications: {
    orderId: string;
    promoRuleId: string;
    productId: string | null;
    discountValue: number;
  }[] = [];

  async findById(id: string): Promise<PromoRuleRecord | null> {
    return this.rows.find((r) => r.id === id) ?? null;
  }
  async create(data: CreatePromoRuleData): Promise<PromoRuleRecord> {
    const now = new Date();
    const row: PromoRuleRecord = { id: randomUUID(), active: true, createdAt: now, updatedAt: now, ...data };
    this.rows.push(row);
    return row;
  }
  async update(id: string, data: UpdatePromoRuleData): Promise<PromoRuleRecord> {
    const row = this.rows.find((r) => r.id === id)!;
    // Mirror Prisma's own `update`: a key with value `undefined` is left untouched, never
    // written as null. The controller always sends every DTO key, undefined for whatever
    // the caller omitted — real Prisma already ignores those; this fake must too, or tests
    // that build a full patch object (see Fix 5's tests) would wipe fields they never meant
    // to touch.
    for (const [key, value] of Object.entries(data)) {
      if (value !== undefined) (row as unknown as Record<string, unknown>)[key] = value;
    }
    return row;
  }
  async delete(id: string): Promise<void> {
    this.rows = this.rows.filter((r) => r.id !== id);
  }
  async findAll(): Promise<PromoRuleRecord[]> {
    return this.rows;
  }
  /** What `applicationsInWindow` answers; tests set it. */
  windowApps: PromoApplicationInWindow[] = [];
  async applicationsInWindow(_from: Date, _to: Date, limit: number): Promise<PromoApplicationInWindow[]> {
    return this.windowApps.slice(0, limit);
  }
  /** What `recentOrdersByRule` answers; tests set it. */
  sample: PromoRuleOrderSample[] = [];
  async recentOrdersByRule(): Promise<PromoRuleOrderSample[]> {
    return this.sample;
  }
  async usageByRule(depotIds?: readonly string[]): Promise<PromoRuleUsage[]> {
    const visible = new Set(
      this.rows
        .filter((r) => !depotIds || r.depotId === null || depotIds.includes(r.depotId))
        .map((r) => r.id),
    );
    const byRule = new Map<string, { orders: Set<string>; total: number }>();
    for (const a of this.applications) {
      if (!visible.has(a.promoRuleId)) continue;
      const entry = byRule.get(a.promoRuleId) ?? { orders: new Set<string>(), total: 0 };
      entry.orders.add(a.orderId);
      entry.total += a.discountValue;
      byRule.set(a.promoRuleId, entry);
    }
    return [...byRule].map(([promoRuleId, e]) => ({
      promoRuleId,
      orders: e.orders.size,
      totalDiscount: e.total,
      lastAppliedAt: null,
    }));
  }
  async findActiveCandidates(): Promise<PromoRuleCandidate[]> {
    return this.rows.filter((r) => r.active);
  }
  async recordApplications(
    orderId: string,
    rows: { promoRuleId: string; productId: string | null; discountValue: number }[],
  ): Promise<void> {
    // Simulate BOTH real unique indexes for extra confidence beyond the service's
    // hasApplicationFor() pre-check: a batch that collides with anything already recorded
    // writes nothing, mirroring the Prisma repo's P2002-swallow.
    //  - base @@unique(orderId, promoRuleId, productId): Postgres treats every NULL as
    //    DISTINCT from every other NULL, so on its own this one never fires when productId
    //    is null on either side — only an exact non-null match collides.
    //  - partial index on (orderId, promoRuleId) WHERE productId IS NULL (migration
    //    20261004080000): added specifically because the base index above does NOT stop two
    //    null-productId (shipping-discount) rows for the same order+rule from colliding.
    const collides = rows.some((row) =>
      this.applications.some((a) => {
        if (a.orderId !== orderId || a.promoRuleId !== row.promoRuleId) return false;
        // Both sides null: only the partial index protects this — a base-check-alone
        // comparison (a.productId === row.productId) would wrongly say "distinct" per real
        // Postgres NULL semantics, but the partial index still makes it a real collision.
        if (a.productId === null || row.productId === null) {
          return a.productId === null && row.productId === null;
        }
        return a.productId === row.productId;
      }),
    );
    if (collides) return;
    for (const row of rows) this.applications.push({ orderId, ...row });
  }
  async hasApplicationFor(orderId: string): Promise<boolean> {
    return this.applications.some((a) => a.orderId === orderId);
  }
  async releaseApplications(): Promise<number> {
    return 0;
  }
}

const baseInput = (overrides: Partial<CreatePromoRuleData> = {}): CreatePromoRuleData => ({
  name: 'Jumat Berkah',
  kind: 'SPECIAL_PRICE',
  depotId: null,
  productId: null,
  categoryId: null,
  specialPrice: 6000,
  buyQty: null,
  getQty: null,
  shippingFeeOverride: null,
  percentOff: null,
  minSubtotal: null,
  discountAmount: null,
  giftProductId: null,
  firstOrderOnly: false,
  validFrom: null,
  validUntil: null,
  daysOfWeek: [5],
  startTime: null,
  endTime: null,
  minQty: 1,
  maxQty: null,
  channels: [],
  ...overrides,
});

const fakeConfig = { businessTimeZone: 'Asia/Jakarta' } as unknown as PromoConfigService;

describe('PromoRuleService', () => {
  let repo: InMemoryPromoRuleRepository;
  let service: PromoRuleService;

  beforeEach(() => {
    repo = new InMemoryPromoRuleRepository();
    service = new PromoRuleService(repo, fakeConfig);
  });

  describe('create validation', () => {
    it('creates a valid SPECIAL_PRICE rule', async () => {
      const row = await service.create(baseInput(), 'actor-1');
      expect(row.specialPrice).toBe(6000);
    });

    it('rejects SPECIAL_PRICE with no specialPrice', async () => {
      await expect(
        service.create(baseInput({ specialPrice: null }), 'actor-1'),
      ).rejects.toThrow(PromoRuleValidationError);
    });

    it('rejects BUY_X_GET_Y with no buyQty/getQty', async () => {
      await expect(
        service.create(baseInput({ kind: 'BUY_X_GET_Y', specialPrice: null, buyQty: null, getQty: null }), 'actor-1'),
      ).rejects.toThrow(PromoRuleValidationError);
    });

    it('rejects SHIPPING_DISCOUNT with no shippingFeeOverride', async () => {
      await expect(
        service.create(
          baseInput({ kind: 'SHIPPING_DISCOUNT', specialPrice: null, shippingFeeOverride: null }), 'actor-1'),
      ).rejects.toThrow(PromoRuleValidationError);
    });

    // I-3: PromoRuleValidationError used to extend plain Error, so every validation failure
    // hit AllExceptionsFilter's generic masked-500 path. It now extends DomainError with its
    // own status/code — the filter (tested generically in packages/platform) reads those
    // fields directly, so asserting them here is what proves this throws a 400, not a 500.
    it('PromoRuleValidationError carries a 400 status and a stable code for the HTTP filter', async () => {
      await expect(service.create(baseInput({ specialPrice: null }), 'actor-1')).rejects.toMatchObject({
        status: 400,
        code: 'PROMO_RULE_VALIDATION',
      });
    });

    // I-5: evaluateShipping always matches against a synthetic line with quantity: 1, so a
    // SHIPPING_DISCOUNT rule with minQty > 1 could never fire — reject it at create time
    // instead of letting it silently never apply.
    it('rejects SHIPPING_DISCOUNT with minQty > 1', async () => {
      await expect(
        service.create(
          baseInput({
            kind: 'SHIPPING_DISCOUNT',
            specialPrice: null,
            shippingFeeOverride: 1000,
            minQty: 5,
          }), 'actor-1'),
      ).rejects.toThrow(PromoRuleValidationError);
    });

    it('rejects SHIPPING_DISCOUNT with a maxQty set', async () => {
      await expect(
        service.create(
          baseInput({
            kind: 'SHIPPING_DISCOUNT',
            specialPrice: null,
            shippingFeeOverride: 1000,
            minQty: 1,
            maxQty: 10,
          }), 'actor-1'),
      ).rejects.toThrow(PromoRuleValidationError);
    });

    // D-2 (same defect class as I-5): evaluateShipping's synthetic line has productId: ''
    // and categoryId: null, so a rule scoped to a product or category could never match it —
    // reject at create time instead of letting it silently never apply.
    it('rejects SHIPPING_DISCOUNT with a productId set', async () => {
      await expect(
        service.create(
          baseInput({
            kind: 'SHIPPING_DISCOUNT',
            specialPrice: null,
            shippingFeeOverride: 1000,
            productId: 'p1',
          }), 'actor-1'),
      ).rejects.toThrow(PromoRuleValidationError);
    });

    it('rejects SHIPPING_DISCOUNT with a categoryId set', async () => {
      await expect(
        service.create(
          baseInput({
            kind: 'SHIPPING_DISCOUNT',
            specialPrice: null,
            shippingFeeOverride: 1000,
            categoryId: 'c1',
          }), 'actor-1'),
      ).rejects.toThrow(PromoRuleValidationError);
    });

    it('accepts SHIPPING_DISCOUNT with default minQty (1) and no maxQty', async () => {
      const row = await service.create(
        baseInput({ kind: 'SHIPPING_DISCOUNT', specialPrice: null, shippingFeeOverride: 1000 }), 'actor-1');
      expect(row.shippingFeeOverride).toBe(1000);
    });

    // Fix 1: this repo has no overnight-window support — a rule with startTime >= endTime
    // would silently never match (hhmm can never be both >= startTime and <= endTime across
    // midnight), so reject it at creation instead of shipping a dead rule.
    it('rejects a startTime that is not before endTime', async () => {
      await expect(
        service.create(baseInput({ startTime: '18:00', endTime: '09:00' }), 'actor-1'),
      ).rejects.toThrow(PromoRuleValidationError);
    });

    // Fix 1's sibling: minQty > maxQty makes the quantity window impossible to satisfy.
    it('accepts it on BUY_X_GET_Y, where maxQty is the most that is free', async () => {
      const rule = baseInput({ kind: 'BUY_X_GET_Y', specialPrice: null, buyQty: 3, getQty: 1, minQty: 3, maxQty: 1 });
      await expect(service.create(rule, 'actor-1')).resolves.toMatchObject({ minQty: 3, maxQty: 1 });
    });

    it('rejects a minQty greater than maxQty', async () => {
      await expect(
        service.create(baseInput({ minQty: 10, maxQty: 5 }), 'actor-1'),
      ).rejects.toThrow(PromoRuleValidationError);
    });

    it('rejects validFrom after validUntil', async () => {
      await expect(
        service.create(
          baseInput({
            validFrom: new Date('2026-12-31'),
            validUntil: new Date('2026-01-01'),
          }), 'actor-1'),
      ).rejects.toThrow(PromoRuleValidationError);
    });
  });

  describe('update', () => {
    // The controller always builds its patch object with EVERY DTO key present — `undefined`
    // for whatever the caller omitted from the PATCH body (see `PromoRuleController.update`).
    // Mirror that shape here rather than a sparse literal, or the old bug (fixed by Fix 5)
    // would not actually be exercised: a sparse `{ validUntil: ... }` has no `validFrom` key
    // at all, so even the buggy `{ ...current, ...patch }` spread would have left it alone.
    const fullPatch = (overrides: Partial<UpdatePromoRuleData> = {}): UpdatePromoRuleData => ({
      name: undefined,
      kind: undefined,
      depotId: undefined,
      productId: undefined,
      categoryId: undefined,
      specialPrice: undefined,
      buyQty: undefined,
      getQty: undefined,
      shippingFeeOverride: undefined,
      validFrom: undefined,
      validUntil: undefined,
      daysOfWeek: undefined,
      startTime: undefined,
      endTime: undefined,
      minQty: undefined,
      maxQty: undefined,
      channels: undefined,
      active: undefined,
      ...overrides,
    });

    // Fix 5: `update` used to validate `{ ...current, ...patch }`, so this undefined-key
    // merge wiped out the stored `validFrom` BEFORE the validFrom>validUntil check ran,
    // wrongly ACCEPTING a validUntil that precedes the rule's real validFrom.
    it('rejects a validUntil-only patch that would precede the stored validFrom', async () => {
      const row = await service.create(
        baseInput({ validFrom: new Date('2026-06-01'), validUntil: null, daysOfWeek: [] }), 'actor-1');
      await expect(
        service.update(
          row.id,
          fullPatch({ validUntil: new Date('2026-01-01') }), 'actor-1',
          row.updatedAt.toISOString()),
      ).rejects.toThrow(PromoRuleValidationError);
    });

    // Fix 5's other confirmed bug: `patch.kind === undefined` overwrote `current.kind`
    // before the switch in `validate()` ran, so a name-only patch on a SPECIAL_PRICE rule
    // fell into the `default` branch — which happened to still pass here, but the merge
    // itself was wrong; a stricter kind (e.g. BUY_X_GET_Y, see the next test) exposes it.
    it('accepts a name-only patch on an existing SPECIAL_PRICE rule', async () => {
      const row = await service.create(baseInput(), 'actor-1');
      const updated = await service.update(
        row.id,
        fullPatch({ name: 'Baru' }), 'actor-1',
        row.updatedAt.toISOString());
      expect(updated.name).toBe('Baru');
    });

    it('accepts a name-only patch on an existing BUY_X_GET_Y rule (kind must survive the merge)', async () => {
      const row = await service.create(
        baseInput({ kind: 'BUY_X_GET_Y', specialPrice: null, buyQty: 2, getQty: 1 }), 'actor-1');
      const updated = await service.update(
        row.id,
        fullPatch({ name: 'Baru' }), 'actor-1',
        row.updatedAt.toISOString());
      expect(updated.name).toBe('Baru');
      expect(updated.kind).toBe('BUY_X_GET_Y');
    });

    // CA-2-53: the write is refused when the caller's copy is older than the stored rule.
    it('rejects an update whose seenUpdatedAt is stale', async () => {
      const row = await service.create(baseInput(), 'actor-1');
      await expect(
        service.update(row.id, fullPatch({ name: 'Baru' }), 'actor-1', new Date(0).toISOString()),
      ).rejects.toThrow(StaleWriteError);
    });

    // A current seenUpdatedAt (the exact value the record carries right now) must still go
    // through — the guard exists to catch a STALE copy, not to demand a stamp that happens
    // to equal nothing meaningful.
    it('accepts an update whose seenUpdatedAt matches the stored row exactly', async () => {
      const row = await service.create(baseInput(), 'actor-1');
      const updated = await service.update(
        row.id,
        fullPatch({ name: 'Baru' }), 'actor-1',
        row.updatedAt.toISOString());
      expect(updated.name).toBe('Baru');
    });
  });

  describe('findAll', () => {
    it('delegates to the repository', async () => {
      const row = await service.create(baseInput(), 'actor-1');
      expect(await service.findAll()).toEqual([row]);
    });
  });

  describe('remove', () => {
    it('deletes an existing rule', async () => {
      const row = await service.create(baseInput(), 'actor-1');
      await service.remove(row.id, 'actor-1');
      expect(await service.findAll()).toEqual([]);
    });

    it('throws PromoRuleNotFoundError when removing an unknown id', async () => {
      await expect(service.remove('missing', 'actor-1')).rejects.toThrow(PromoRuleNotFoundError);
    });

    // Fix 5: the P2003→PromoRuleInUseError translation now lives in the repository (see
    // prisma-repositories.spec.ts), same discipline as recordApplications' P2002 handling.
    // remove() is a plain pass-through now — this proves it doesn't swallow or rewrap
    // whatever the repository already decided to throw.
    it('propagates a PromoRuleInUseError the repository already translated, unchanged', async () => {
      const row = await service.create(baseInput(), 'actor-1');
      jest.spyOn(repo, 'delete').mockRejectedValueOnce(new PromoRuleInUseError());
      await expect(service.remove(row.id, 'actor-1')).rejects.toMatchObject({
        status: 409,
        code: 'PROMO_RULE_IN_USE',
      });
    });

    it('propagates any other repository error unchanged', async () => {
      const row = await service.create(baseInput(), 'actor-1');
      const boom = new Error('boom');
      jest.spyOn(repo, 'delete').mockRejectedValueOnce(boom);
      await expect(service.remove(row.id, 'actor-1')).rejects.toBe(boom);
    });
  });

  describe('findById', () => {
    it('throws PromoRuleNotFoundError for an unknown id', async () => {
      await expect(service.findById('missing')).rejects.toThrow(PromoRuleNotFoundError);
    });
  });

  describe('quote', () => {
    it('returns an unmodified line when no rule matches', async () => {
      const result = await service.quote({
        depotId: null,
        channel: 'APP',
        occurredAt: new Date('2026-10-02T03:00:00.000Z'), // Friday
        lines: [{ productId: 'p1', categoryId: null, quantity: 1, unitPrice: 8000 }],
      });
      expect(result.lines).toEqual([
        { productId: 'p1', appliedRuleIds: [], unitPriceAfter: 8000, freeQty: 0, lineTotal: 8000 },
      ]);
      expect(result.shipping).toEqual({ appliedRuleId: null, shippingFeeOverride: null });
    });

    it('applies a matching active rule', async () => {
      await service.create(baseInput(), 'actor-1');
      const result = await service.quote({
        depotId: null,
        channel: 'APP',
        occurredAt: new Date('2026-10-02T03:00:00.000Z'), // Friday 10:00 WIB
        lines: [{ productId: 'p1', categoryId: null, quantity: 1, unitPrice: 8000 }],
      });
      expect(result.lines[0].unitPriceAfter).toBe(6000);
    });

    it('ignores an inactive rule', async () => {
      const row = await service.create(baseInput(), 'actor-1');
      await service.update(row.id, { active: false }, 'actor-1', row.updatedAt.toISOString());
      const result = await service.quote({
        depotId: null,
        channel: 'APP',
        occurredAt: new Date('2026-10-02T03:00:00.000Z'),
        lines: [{ productId: 'p1', categoryId: null, quantity: 1, unitPrice: 8000 }],
      });
      expect(result.lines[0].unitPriceAfter).toBe(8000);
    });

    // Fix 3: a depot-scoped rule must never leak into a network-wide (no-depot) quote — it
    // used to, because `undefined` candidate filtering meant "every depot" rather than
    // "no depot".
    it('does not apply a depot-scoped rule to a network-wide (depotId null) quote', async () => {
      await service.create(baseInput({ depotId: 'depot-a' }), 'actor-1');
      const result = await service.quote({
        depotId: null,
        channel: 'APP',
        occurredAt: new Date('2026-10-02T03:00:00.000Z'),
        lines: [{ productId: 'p1', categoryId: null, quantity: 1, unitPrice: 8000 }],
      });
      expect(result.lines[0].unitPriceAfter).toBe(8000);
      expect(result.lines[0].appliedRuleIds).toEqual([]);
    });
  });

  describe('apply', () => {
    // apply() trusts a quote() result the caller already computed — it no longer re-matches
    // anything. These tests build `quotedLines`/`quotedShipping` by hand to represent "what a
    // prior quote() call already returned", exactly as order-service (Plan 2) will do.

    it('records one row for a SPECIAL_PRICE-only win', async () => {
      await service.apply({
        orderId: 'order-1',
        originalLines: [{ productId: 'p1', unitPrice: 8000, quantity: 2 }],
        quotedLines: [
          {
            productId: 'p1',
            appliedRuleIds: ['rule-special'],
            unitPriceAfter: 6000,
            freeQty: 0,
            lineTotal: 12000,
          },
        ],
        quotedShipping: { appliedRuleId: null, shippingFeeOverride: null },
      });
      expect(repo.applications).toEqual([
        { orderId: 'order-1', promoRuleId: 'rule-special', productId: 'p1', discountValue: 4000 },
      ]);
    });

    // The specific bug the plan calls out: destructuring appliedRuleIds as [specialId, bogoId]
    // would misattribute a pure-BOGO win to a nonexistent special-price id, because when only
    // BOGO wins, appliedRuleIds[0] IS the BOGO id.
    it('records one row for a BOGO-only win, attributed to the BOGO rule id (not misattributed)', async () => {
      await service.apply({
        orderId: 'order-2',
        originalLines: [{ productId: 'p1', unitPrice: 8000, quantity: 3 }],
        quotedLines: [
          {
            productId: 'p1',
            appliedRuleIds: ['rule-bogo'],
            unitPriceAfter: 8000, // unchanged: no SPECIAL_PRICE won
            freeQty: 3,
            lineTotal: 24000,
          },
        ],
        quotedShipping: { appliedRuleId: null, shippingFeeOverride: null },
      });
      expect(repo.applications).toEqual([
        {
          orderId: 'order-2',
          promoRuleId: 'rule-bogo',
          productId: 'p1',
          discountValue: 24000, // 3 free * 8000 (line's price, unchanged here)
        },
      ]);
    });

    it('records two rows when SPECIAL_PRICE and BUY_X_GET_Y stack on one line', async () => {
      await service.apply({
        orderId: 'order-3',
        originalLines: [{ productId: 'p1', unitPrice: 8000, quantity: 2 }],
        quotedLines: [
          {
            productId: 'p1',
            appliedRuleIds: ['rule-special', 'rule-bogo'],
            unitPriceAfter: 7000,
            freeQty: 2,
            lineTotal: 14000,
          },
        ],
        quotedShipping: { appliedRuleId: null, shippingFeeOverride: null },
      });
      expect(repo.applications).toEqual([
        { orderId: 'order-3', promoRuleId: 'rule-special', productId: 'p1', discountValue: 2000 }, // (8000-7000)*2
        { orderId: 'order-3', promoRuleId: 'rule-bogo', productId: 'p1', discountValue: 14000 }, // 2 free * 7000
      ]);
    });

    // Fix 7: a caller claiming appliedRuleIds that don't agree with what priceWon/bogoWon
    // actually say happened is inconsistent data — reject loudly rather than silently losing
    // or inventing audit rows.
    it('rejects a line whose appliedRuleIds count disagrees with priceWon/bogoWon', async () => {
      await expect(
        service.apply({
          orderId: 'order-mismatch',
          originalLines: [{ productId: 'p1', unitPrice: 8000, quantity: 1 }],
          quotedLines: [
            {
              productId: 'p1',
              // unitPriceAfter unchanged (no price win) and freeQty 0 (no BOGO win) means
              // expectedRows is 0, but the caller claims one id anyway.
              appliedRuleIds: ['rule-ghost'],
              unitPriceAfter: 8000,
              freeQty: 0,
              lineTotal: 8000,
            },
          ],
          quotedShipping: { appliedRuleId: null, shippingFeeOverride: null },
        }),
      ).rejects.toThrow(PromoRuleValidationError);
    });

    it('writes no row for a line where nothing won', async () => {
      await service.apply({
        orderId: 'order-4',
        originalLines: [{ productId: 'p1', unitPrice: 8000, quantity: 1 }],
        quotedLines: [
          { productId: 'p1', appliedRuleIds: [], unitPriceAfter: 8000, freeQty: 0, lineTotal: 8000 },
        ],
        quotedShipping: { appliedRuleId: null, shippingFeeOverride: null },
      });
      expect(repo.applications).toHaveLength(0);
    });

    it('computes the shipping discount as originalShippingFee - shippingFeeOverride', async () => {
      await service.apply({
        orderId: 'order-5',
        originalLines: [],
        quotedLines: [],
        quotedShipping: { appliedRuleId: 'rule-ship', shippingFeeOverride: 1000 },
        originalShippingFee: 2000,
        shippingUnits: 1,
      });
      expect(repo.applications).toEqual([
        { orderId: 'order-5', promoRuleId: 'rule-ship', productId: null, discountValue: 1000 },
      ]);
    });

    // C-1: shippingFeeOverride/originalShippingFee are PER-GALON values, and delivery fee is
    // charged per-galon (deliveryFee × quantity) — so the real discount must be multiplied by
    // the unit count, not just the raw per-unit difference.
    it('multiplies the shipping discount by shippingUnits (per-galon fee, 5 galons)', async () => {
      await service.apply({
        orderId: 'order-5b',
        originalLines: [],
        quotedLines: [],
        quotedShipping: { appliedRuleId: 'rule-ship', shippingFeeOverride: 1000 },
        originalShippingFee: 2000,
        shippingUnits: 5,
      });
      expect(repo.applications).toEqual([
        { orderId: 'order-5b', promoRuleId: 'rule-ship', productId: null, discountValue: 5000 },
      ]);
    });

    // D-1: shippingUnits has no safe default. The DTO requires it whenever
    // originalShippingFee is sent (see controller spec), but a direct service-level caller
    // that skips DTO validation and sends originalShippingFee without shippingUnits must not
    // get a silently-guessed discount — the shipping row is skipped entirely instead.
    it('writes no shipping row when originalShippingFee is set but shippingUnits is missing', async () => {
      await service.apply({
        orderId: 'order-5c',
        originalLines: [],
        quotedLines: [],
        quotedShipping: { appliedRuleId: 'rule-ship', shippingFeeOverride: 1000 },
        originalShippingFee: 2000,
        // shippingUnits intentionally omitted
      });
      expect(repo.applications).toHaveLength(0);
    });

    // shippingUnits: 0 is legitimate (e.g. a shipping-only order with no galon lines) and
    // must record a real discountValue of 0, not be treated as "missing" or an error.
    it('accepts shippingUnits: 0 and records a zero discount', async () => {
      await service.apply({
        orderId: 'order-5e',
        originalLines: [],
        quotedLines: [],
        quotedShipping: { appliedRuleId: 'rule-ship', shippingFeeOverride: 1000 },
        originalShippingFee: 2000,
        shippingUnits: 0,
      });
      expect(repo.applications).toEqual([
        { orderId: 'order-5e', promoRuleId: 'rule-ship', productId: null, discountValue: 0 },
      ]);
    });

    // I-2: the shipping sibling of the SPECIAL_PRICE price-raise guard — if the "override"
    // actually raised the fee above the original, this is not a discount at all; never write
    // a negative discountValue.
    it('skips the shipping row when the override raised the fee above the original', async () => {
      await service.apply({
        orderId: 'order-5d',
        originalLines: [],
        quotedLines: [],
        quotedShipping: { appliedRuleId: 'rule-ship', shippingFeeOverride: 3000 },
        originalShippingFee: 2000,
        shippingUnits: 1,
      });
      expect(repo.applications).toHaveLength(0);
    });

    // I-1a: a caller bug that produces two cart lines winning the same rule for the same
    // product must not crash createMany with an in-batch P2002 — merge into one row with the
    // summed discountValue instead.
    it('merges two lines that win the same rule for the same product into one summed row', async () => {
      await service.apply({
        orderId: 'order-9',
        originalLines: [
          { productId: 'p1', unitPrice: 8000, quantity: 1 },
          { productId: 'p1', unitPrice: 8000, quantity: 1 },
        ],
        quotedLines: [
          { productId: 'p1', appliedRuleIds: ['rule-special'], unitPriceAfter: 6000, freeQty: 0, lineTotal: 6000 },
          { productId: 'p1', appliedRuleIds: ['rule-special'], unitPriceAfter: 6000, freeQty: 0, lineTotal: 6000 },
        ],
        quotedShipping: { appliedRuleId: null, shippingFeeOverride: null },
      });
      expect(repo.applications).toEqual([
        { orderId: 'order-9', promoRuleId: 'rule-special', productId: 'p1', discountValue: 4000 },
      ]);
    });

    it('writes no shipping row when shipping won but originalShippingFee was omitted', async () => {
      await service.apply({
        orderId: 'order-6',
        originalLines: [],
        quotedLines: [],
        quotedShipping: { appliedRuleId: 'rule-ship', shippingFeeOverride: 1000 },
        // originalShippingFee omitted
      });
      expect(repo.applications).toHaveLength(0);
    });

    it('is idempotent: calling apply twice for the same orderId records once', async () => {
      const callApply = () =>
        service.apply({
          orderId: 'order-7',
          originalLines: [{ productId: 'p1', unitPrice: 8000, quantity: 1 }],
          quotedLines: [
            {
              productId: 'p1',
              appliedRuleIds: ['rule-special'],
              unitPriceAfter: 6000,
              freeQty: 0,
              lineTotal: 6000,
            },
          ],
          quotedShipping: { appliedRuleId: null, shippingFeeOverride: null },
        });
      await callApply();
      await callApply();
      expect(repo.applications.filter((a) => a.orderId === 'order-7')).toHaveLength(1);
    });

    // Fix 9: apply() trusts quote()'s own return shape as its input (see ApplyInput's
    // doc-comments: quotedLines IS LineResult[], quotedShipping IS ShippingResult) — prove
    // the two compose end to end, feeding quote()'s real output into apply() rather than a
    // hand-built fixture that could drift from what quote() actually returns.
    it('round-trips: apply() accepts quote()\'s own return value unchanged', async () => {
      const row = await service.create(baseInput(), 'actor-1');
      const cartLines = [{ productId: 'p1', categoryId: null, quantity: 2, unitPrice: 8000 }];
      const quoted = await service.quote({
        depotId: null,
        channel: 'APP',
        occurredAt: new Date('2026-10-02T03:00:00.000Z'), // Friday
        lines: cartLines,
      });
      expect(quoted.lines[0].appliedRuleIds).toEqual([row.id]);

      await service.apply({
        orderId: 'order-roundtrip',
        originalLines: cartLines.map((l) => ({
          productId: l.productId,
          unitPrice: l.unitPrice,
          quantity: l.quantity,
        })),
        quotedLines: quoted.lines,
        quotedShipping: quoted.shipping,
      });

      expect(repo.applications).toEqual([
        {
          orderId: 'order-roundtrip',
          promoRuleId: row.id,
          productId: 'p1',
          discountValue: 4000, // (8000-6000) * 2
        },
      ]);
    });

    it('writes nothing when quotedLines and quotedShipping both carry no winner', async () => {
      await service.apply({
        orderId: 'order-8',
        originalLines: [{ productId: 'p1', unitPrice: 8000, quantity: 1 }],
        quotedLines: [
          { productId: 'p1', appliedRuleIds: [], unitPriceAfter: 8000, freeQty: 0, lineTotal: 8000 },
        ],
        quotedShipping: { appliedRuleId: null, shippingFeeOverride: null },
      });
      expect(repo.applications).toHaveLength(0);
    });
  });

  describe('usage', () => {
    it('counts distinct orders and sums the discount per rule, only for visible rules', async () => {
      const mine = await repo.create(baseInput({ depotId: 'depot-a' }));
      const theirs = await repo.create(baseInput({ depotId: 'depot-b' }));
      repo.applications.push(
        { orderId: 'o1', promoRuleId: mine.id, productId: 'p1', discountValue: 2000 },
        { orderId: 'o1', promoRuleId: mine.id, productId: 'p2', discountValue: 1000 },
        { orderId: 'o2', promoRuleId: mine.id, productId: 'p1', discountValue: 2000 },
        { orderId: 'o3', promoRuleId: theirs.id, productId: 'p1', discountValue: 9000 },
      );
      expect(await service.usage(['depot-a'])).toEqual([
        { promoRuleId: mine.id, orders: 2, totalDiscount: 5000, lastAppliedAt: null },
      ]);
      expect(await service.usage()).toHaveLength(2);
    });
  });

  describe('usageWithValue', () => {
    const valuesFor = (totals: Record<string, number>) => ({
      findOrderValues: jest.fn(async (ids: string[]) =>
        ids.map((orderId) => ({ orderId, totalIdr: totals[orderId] ?? 0, depotId: null })),
      ),
    });

    it('totals the orders a rule was applied to next to what it took off those same orders', async () => {
      const rule = await repo.create(baseInput({ depotId: 'depot-a' }));
      repo.applications.push(
        { orderId: 'o1', promoRuleId: rule.id, productId: 'p1', discountValue: 2000 },
        { orderId: 'o2', promoRuleId: rule.id, productId: 'p1', discountValue: 3000 },
      );
      repo.sample = [
        { promoRuleId: rule.id, orderId: 'o1', discount: 2000 },
        { promoRuleId: rule.id, orderId: 'o2', discount: 3000 },
      ];
      const orderValues = valuesFor({ o1: 50_000, o2: 70_000 });
      const svc = new PromoRuleService(repo, fakeConfig, orderValues);
      const [row] = await svc.usageWithValue(['depot-a']);
      expect(row).toMatchObject({
        orders: 2,
        totalDiscount: 5000,
        valuedOrders: 2,
        valuedDiscount: 5000,
        grossOrderValue: 120_000,
        valueSource: 'ok',
      });
      expect(orderValues.findOrderValues).toHaveBeenCalledWith(['o1', 'o2']);
    });

    it('asks order-service once for an order two rules shared, and values it for each', async () => {
      const a = await repo.create(baseInput({ depotId: 'depot-a' }));
      const b = await repo.create(baseInput({ depotId: 'depot-a' }));
      repo.applications.push(
        { orderId: 'o1', promoRuleId: a.id, productId: 'p1', discountValue: 1000 },
        { orderId: 'o1', promoRuleId: b.id, productId: 'p2', discountValue: 500 },
      );
      repo.sample = [
        { promoRuleId: a.id, orderId: 'o1', discount: 1000 },
        { promoRuleId: b.id, orderId: 'o1', discount: 500 },
      ];
      const orderValues = valuesFor({ o1: 40_000 });
      const svc = new PromoRuleService(repo, fakeConfig, orderValues);
      const rows = await svc.usageWithValue();
      expect(orderValues.findOrderValues).toHaveBeenCalledTimes(1);
      expect(orderValues.findOrderValues).toHaveBeenCalledWith(['o1']);
      expect(rows.map((r) => r.grossOrderValue)).toEqual([40_000, 40_000]);
    });

    it('says the value is unknown, never zero, when order-service cannot be read', async () => {
      const rule = await repo.create(baseInput({ depotId: 'depot-a' }));
      repo.applications.push({ orderId: 'o1', promoRuleId: rule.id, productId: 'p1', discountValue: 2000 });
      repo.sample = [{ promoRuleId: rule.id, orderId: 'o1', discount: 2000 }];
      const down = { findOrderValues: jest.fn(async () => null) };
      const [row] = await new PromoRuleService(repo, fakeConfig, down).usageWithValue();
      expect(row).toMatchObject({ valueSource: 'unavailable', grossOrderValue: null, valuedOrders: 0 });
      expect(row!.totalDiscount).toBe(2000);
      // No port wired at all reads the same way.
      const [bare] = await new PromoRuleService(repo, fakeConfig).usageWithValue();
      expect(bare).toMatchObject({ valueSource: 'unavailable', grossOrderValue: null });
    });

    it('values a rule with no sampled orders as zero orders, not as unknown', async () => {
      const rule = await repo.create(baseInput({ depotId: 'depot-a' }));
      repo.applications.push({ orderId: 'o1', promoRuleId: rule.id, productId: 'p1', discountValue: 2000 });
      repo.sample = [];
      const [row] = await new PromoRuleService(repo, fakeConfig, valuesFor({})).usageWithValue();
      expect(row).toMatchObject({ valueSource: 'ok', valuedOrders: 0, valuedDiscount: 0, grossOrderValue: 0 });
    });

    it('does not call order-service for a caller who sees no rule', async () => {
      const orderValues = valuesFor({});
      const svc = new PromoRuleService(repo, fakeConfig, orderValues);
      expect(await svc.usageWithValue(['depot-z'])).toEqual([]);
      expect(orderValues.findOrderValues).not.toHaveBeenCalled();
    });

    it('leaves a sampled order out of the totals when order-service did not return it', async () => {
      const rule = await repo.create(baseInput({ depotId: 'depot-a' }));
      repo.applications.push(
        { orderId: 'o1', promoRuleId: rule.id, productId: 'p1', discountValue: 2000 },
        { orderId: 'o2', promoRuleId: rule.id, productId: 'p1', discountValue: 3000 },
      );
      repo.sample = [
        { promoRuleId: rule.id, orderId: 'o1', discount: 2000 },
        { promoRuleId: rule.id, orderId: 'o2', discount: 3000 },
      ];
      const partial = { findOrderValues: jest.fn(async () => [{ orderId: 'o1', totalIdr: 10_000, depotId: null }]) };
      const [row] = await new PromoRuleService(repo, fakeConfig, partial).usageWithValue();
      expect(row).toMatchObject({ valuedOrders: 1, valuedDiscount: 2000, grossOrderValue: 10_000 });
    });
  });

  describe('item 5 kinds · validation', () => {
    const reject = (overrides: Parameters<typeof baseInput>[0]) =>
      expect(service.create(baseInput({ specialPrice: null, ...overrides }), 'actor-1')).rejects.toThrow(
        PromoRuleValidationError,
      );

    it('PERCENTAGE_OFF needs a percent in 1..99', async () => {
      await reject({ kind: 'PERCENTAGE_OFF' });
      await reject({ kind: 'PERCENTAGE_OFF', percentOff: 0 });
      await reject({ kind: 'PERCENTAGE_OFF', percentOff: 100 });
      await expect(service.create(baseInput({ kind: 'PERCENTAGE_OFF', specialPrice: null, percentOff: 15 }), 'actor-1')).resolves.toBeDefined();
    });

    it('ORDER_DISCOUNT needs a minimum and exactly one of amount / percent', async () => {
      await reject({ kind: 'ORDER_DISCOUNT', discountAmount: 10000 }); // no minSubtotal
      await reject({ kind: 'ORDER_DISCOUNT', minSubtotal: 100000 }); // neither
      await reject({ kind: 'ORDER_DISCOUNT', minSubtotal: 100000, discountAmount: 10000, percentOff: 5 }); // both
      await reject({ kind: 'ORDER_DISCOUNT', minSubtotal: 100000, discountAmount: 0 });
      await reject({ kind: 'ORDER_DISCOUNT', minSubtotal: 100000, percentOff: 100 });
      await expect(
        service.create(baseInput({ kind: 'ORDER_DISCOUNT', specialPrice: null, minSubtotal: 100000, discountAmount: 10000 }), 'actor-1'),
      ).resolves.toBeDefined();
      await expect(
        service.create(baseInput({ kind: 'ORDER_DISCOUNT', specialPrice: null, minSubtotal: 0, percentOff: 5 }), 'actor-1'),
      ).resolves.toBeDefined();
    });

    it('ORDER_DISCOUNT is order-level: no product, category or quantity limits (they could never match)', async () => {
      const ok = { kind: 'ORDER_DISCOUNT' as const, minSubtotal: 1, discountAmount: 1000 };
      await reject({ ...ok, productId: 'p1' });
      await reject({ ...ok, categoryId: 'c1' });
      await reject({ ...ok, minQty: 2 });
      await reject({ ...ok, maxQty: 9 });
    });

    it('BUNDLE_GIFT needs buy, get and a gift product that is not the bought one', async () => {
      const ok = { kind: 'BUNDLE_GIFT' as const, buyQty: 2, getQty: 1, giftProductId: 'gift' };
      await reject({ ...ok, buyQty: null });
      await reject({ ...ok, getQty: null });
      await reject({ ...ok, giftProductId: null });
      await reject({ ...ok, productId: 'gift' });
      await expect(service.create(baseInput({ ...ok, specialPrice: null, productId: 'p1' }), 'actor-1')).resolves.toBeDefined();
    });

    it('a patch that switches kind is judged against the merged row', async () => {
      const row = await service.create(baseInput(), 'actor-1');
      await expect(
        service.update(row.id, { kind: 'PERCENTAGE_OFF', specialPrice: null }, 'actor-1', row.updatedAt.toISOString()),
      ).rejects.toThrow(PromoRuleValidationError);
    });
  });

  describe('item 5 kinds · quote', () => {
    const FRI = new Date('2026-10-02T03:00:00.000Z');
    const quote = (over: Partial<Parameters<PromoRuleService['quote']>[0]> = {}) =>
      service.quote({
        depotId: null,
        channel: 'APP',
        occurredAt: FRI,
        lines: [{ productId: 'p1', categoryId: null, quantity: 2, unitPrice: 50000 }],
        ...over,
      });

    it('judges ORDER_DISCOUNT on normal prices, because it never joins an item promo', async () => {
      await service.create(baseInput({ kind: 'PERCENTAGE_OFF', specialPrice: null, percentOff: 20, daysOfWeek: [] }), 'actor-1');
      await service.create(
        baseInput({ kind: 'ORDER_DISCOUNT', specialPrice: null, minSubtotal: 90000, percentOff: 10, daysOfWeek: [] }), 'actor-1');
      // 2 x 50000 = 100000 clears the 90000 minimum, although the 20% offer alone would make it 80000.
      const two = await quote();
      expect(two.orderDiscount.amount).toBe(10000);
      // Both offers are answered; order-service keeps the better one.
      expect(two.lines[0].unitPriceAfter).toBe(40000);
      const one = await quote({ lines: [{ productId: 'p1', categoryId: null, quantity: 1, unitPrice: 50000 }] });
      expect(one.orderDiscount).toEqual({ appliedRuleId: null, amount: 0 });
    });

    it('counts a wholesale (skipPromo) line at its own price in the order subtotal, with no promo on it', async () => {
      await service.create(baseInput({ kind: 'PERCENTAGE_OFF', specialPrice: null, percentOff: 50, daysOfWeek: [] }), 'actor-1');
      await service.create(
        baseInput({ kind: 'ORDER_DISCOUNT', specialPrice: null, minSubtotal: 100000, discountAmount: 5000, daysOfWeek: [] }), 'actor-1');
      const r = await quote({
        lines: [{ productId: 'p1', categoryId: null, quantity: 2, unitPrice: 50000, skipPromo: true }],
      });
      expect(r.lines[0]).toMatchObject({ unitPriceAfter: 50000, appliedRuleIds: [] });
      expect(r.orderDiscount.amount).toBe(5000); // 100000 reached only because the line was NOT halved
    });

    it('judges ORDER_DISCOUNT on the normal price on a day the depot sells below it', async () => {
      await service.create(
        baseInput({ kind: 'ORDER_DISCOUNT', specialPrice: null, minSubtotal: 90000, discountAmount: 5000, daysOfWeek: [] }), 'actor-1',
      );
      // At the dynamic 40000 the subtotal is 80000, but an order that takes the discount pays 50000 each.
      const r = await quote({
        lines: [{ productId: 'p1', categoryId: null, quantity: 2, unitPrice: 50000, currentPrice: 40000 }],
      });
      expect(r.lines[0]).toMatchObject({ unitPriceAfter: 40000, lineTotal: 80000 });
      expect(r.orderDiscount.amount).toBe(5000);
    });

    it('honours firstOrder for a first-order-only rule', async () => {
      await service.create(baseInput({ firstOrderOnly: true, daysOfWeek: [] }), 'actor-1');
      expect((await quote()).lines[0].unitPriceAfter).toBe(50000);
      expect((await quote({ firstOrder: true })).lines[0].unitPriceAfter).toBe(6000);
    });

    it('returns the gifts a BUNDLE_GIFT earns', async () => {
      await service.create(
        baseInput({ kind: 'BUNDLE_GIFT', specialPrice: null, buyQty: 2, getQty: 1, giftProductId: 'gift', daysOfWeek: [] }), 'actor-1');
      const r = await quote({ lines: [{ productId: 'p1', categoryId: null, quantity: 5, unitPrice: 50000 }] });
      expect(r.gifts).toMatchObject([{ productId: 'gift', quantity: 2, triggerProductId: 'p1' }]);
    });
  });

  describe('currentPrice (dynamic price) · quote then apply', () => {
    const FRI = new Date('2026-10-02T03:00:00.000Z');
    const quoteOne = (unitPrice: number, currentPrice: number | undefined, quantity = 2) =>
      service.quote({
        depotId: null,
        channel: 'APP',
        occurredAt: FRI,
        lines: [{ productId: 'p1', categoryId: null, quantity, unitPrice, currentPrice }],
      });
    // Contract: the caller sends as apply's unitPrice the price WITHOUT a promo = the dynamic price,
    // or the normal price when free units won (they drop the depot's price cut of the day).
    const applyFrom = (q: Awaited<ReturnType<typeof quoteOne>>, unitPrice: number, quantity = 2) =>
      service.apply({
        orderId: 'order-cp',
        originalLines: [{ productId: 'p1', unitPrice, quantity }],
        quotedLines: q.lines,
        quotedShipping: q.shipping,
      });

    it('a) dynamic price wins, no promo: apply accepts and records nothing', async () => {
      await service.create(baseInput({ specialPrice: 7800, daysOfWeek: [] }), 'actor-1');
      const q = await quoteOne(8000, 7500);
      expect(q.lines[0]).toMatchObject({ unitPriceAfter: 7500, appliedRuleIds: [] });
      await applyFrom(q, 7500);
      expect(repo.applications).toEqual([]);
    });

    it('b) a surcharged dynamic price, special price below it: discount measured from the dynamic price', async () => {
      await service.create(baseInput({ specialPrice: 8500, daysOfWeek: [] }), 'actor-1');
      const q = await quoteOne(8000, 9000);
      expect(q.lines[0].unitPriceAfter).toBe(8500);
      expect(q.lines[0].appliedRuleIds).toHaveLength(1);
      await applyFrom(q, 9000);
      expect(repo.applications).toMatchObject([{ productId: 'p1', discountValue: (9000 - 8500) * 2 }]);
    });

    it('c) percent off the normal price: discount = dynamic - promo price', async () => {
      await service.create(baseInput({ kind: 'PERCENTAGE_OFF', specialPrice: null, percentOff: 10, daysOfWeek: [] }), 'actor-1');
      const q = await quoteOne(8000, 7500, 3);
      expect(q.lines[0].unitPriceAfter).toBe(7200);
      await applyFrom(q, 7500, 3);
      expect(repo.applications).toMatchObject([{ discountValue: 300 * 3 }]);
    });

    it('d) free units are valued at the normal price, which the order is then sold at', async () => {
      await service.create(
        baseInput({ kind: 'BUY_X_GET_Y', specialPrice: null, buyQty: 1, getQty: 1, daysOfWeek: [] }), 'actor-1',
      );
      const q = await quoteOne(8000, 7000, 2);
      expect(q.lines[0]).toMatchObject({ unitPriceAfter: 8000, freeQty: 2 });
      await applyFrom(q, 8000, 2);
      expect(repo.applications).toMatchObject([{ discountValue: 2 * 8000 }]);
    });

    it('BOGO and a price offer never fire together: the free unit is worth more, so the price offer is dropped', async () => {
      await service.create(baseInput({ specialPrice: 6500, daysOfWeek: [] }), 'actor-1');
      await service.create(
        baseInput({ kind: 'BUY_X_GET_Y', specialPrice: null, buyQty: 1, getQty: 1, daysOfWeek: [] }), 'actor-1',
      );
      const q = await quoteOne(8000, 7000, 1);
      expect(q.lines[0]).toMatchObject({ unitPriceAfter: 8000, freeQty: 1 });
      expect(q.lines[0].appliedRuleIds).toHaveLength(1);
      expect(Object.keys(q.ruleNames)).toEqual(q.lines[0].appliedRuleIds);
      await applyFrom(q, 8000, 1);
      expect(repo.applications).toMatchObject([{ promoRuleId: q.lines[0].appliedRuleIds[0], discountValue: 8000 }]);
    });

    it('currentPrice 0 behaves like unitPrice 0: no offer can win, result 0', async () => {
      await service.create(baseInput({ specialPrice: 6000, daysOfWeek: [] }), 'actor-1');
      await service.create(baseInput({ kind: 'PERCENTAGE_OFF', specialPrice: null, percentOff: 50, daysOfWeek: [] }), 'actor-1');
      const q = await quoteOne(8000, 0);
      expect(q.lines[0]).toMatchObject({ unitPriceAfter: 0, appliedRuleIds: [], lineTotal: 0 });
      const today = await quoteOne(0, undefined);
      expect(q.lines[0]).toEqual(today.lines[0]);
    });

    it('ORDER_DISCOUNT minSubtotal counts a raised price, never a lowered one: just below, then at the threshold', async () => {
      await service.create(
        baseInput({ kind: 'ORDER_DISCOUNT', specialPrice: null, minSubtotal: 17000, discountAmount: 1000, daysOfWeek: [] }), 'actor-1',
      );
      expect((await quoteOne(8000, 8499, 2)).orderDiscount.amount).toBe(0); // 16998
      expect((await quoteOne(8000, 8500, 2)).orderDiscount.amount).toBe(1000); // 17000
      expect((await quoteOne(8500, 7000, 2)).orderDiscount.amount).toBe(1000); // 17000 at the normal price
    });
  });

  describe('item 5 kinds · apply audit', () => {
    const noLines = { orderId: 'order-9', originalLines: [], quotedLines: [], quotedShipping: { appliedRuleId: null, shippingFeeOverride: null } };

    it('records the order discount as one row with no product', async () => {
      await service.apply({ ...noLines, orderDiscount: { appliedRuleId: 'rule-order', amount: 10000 } });
      expect(repo.applications).toEqual([
        { orderId: 'order-9', promoRuleId: 'rule-order', productId: null, discountValue: 10000 },
      ]);
    });

    it('records one row per gift product, valued as the caller says', async () => {
      await service.apply({
        ...noLines,
        gifts: [
          { promoRuleId: 'rule-gift', productId: 'g1', value: 16000 },
          { promoRuleId: 'rule-gift', productId: 'g2', value: 0 },
        ],
      });
      expect(repo.applications).toEqual([
        { orderId: 'order-9', promoRuleId: 'rule-gift', productId: 'g1', discountValue: 16000 },
      ]);
    });

    it('records nothing for a zero or absent order discount', async () => {
      await service.apply({ ...noLines, orderDiscount: { appliedRuleId: 'rule-order', amount: 0 } });
      await service.apply({ ...noLines, orderId: 'order-10', orderDiscount: { appliedRuleId: null, amount: 5 } });
      expect(repo.applications).toEqual([]);
    });
  });

  describe('costReport', () => {
    const from = new Date('2026-10-25T17:00:00Z');
    const to = new Date('2026-10-26T17:00:00Z');
    const values = (totals: Record<string, number>) => ({
      findOrderValues: jest.fn(async (ids: string[]) =>
        ids.map((orderId) => ({ orderId, totalIdr: totals[orderId] ?? 0, depotId: null })),
      ),
    });
    const app = (promoRuleId: string, ruleName: string, orderId: string, discount: number) => ({
      promoRuleId,
      ruleName,
      orderId,
      discount,
    });

    it('prices each promo and voucher against the orders it was used on, costliest first', async () => {
      repo.windowApps = [
        app('r1', 'Jumat Berkah', 'o1', 1000),
        app('r1', 'Jumat Berkah', 'o1', 500), // two products on one order: one order
        app('r1', 'Jumat Berkah', 'o2', 2000),
      ];
      const vouchers = new InMemoryVoucherRepository();
      vouchers.windowRedemptions = [
        { voucherId: 'v1', voucherCode: 'HEMAT10', orderId: 'o3', discountApplied: 10_000 },
      ];
      const ov = values({ o1: 40_000, o2: 60_000, o3: 100_000 });
      const svc = new PromoRuleService(repo, fakeConfig, ov, vouchers);

      const table = await svc.costReport(from, to);

      expect(table.columns.map((c) => c.key)).toEqual([
        'kind', 'name', 'orders', 'cost', 'orderValue', 'costPct',
      ]);
      expect(table.rows).toEqual([
        ['Voucher', 'HEMAT10', 1, 10_000, 100_000, 10],
        ['Aturan promo', 'Jumat Berkah', 2, 3500, 100_000, 3.5],
      ]);
      expect(table.truncated).toBe(false);
      expect(ov.findOrderValues).toHaveBeenCalledTimes(1);
    });

    it('leaves the order value and share null, never zero, when order-service cannot be read', async () => {
      repo.windowApps = [app('r1', 'Jumat Berkah', 'o1', 1000)];
      const down = { findOrderValues: jest.fn(async () => null) };
      const table = await new PromoRuleService(repo, fakeConfig, down).costReport(from, to);
      expect(table.rows).toEqual([['Aturan promo', 'Jumat Berkah', 1, 1000, null, null]]);
      const bare = await new PromoRuleService(repo, fakeConfig).costReport(from, to);
      expect(bare.rows).toEqual([['Aturan promo', 'Jumat Berkah', 1, 1000, null, null]]);
    });

    it('keeps the share null when the orders are worth nothing', async () => {
      repo.windowApps = [app('r1', 'Gratis', 'o1', 1000)];
      const table = await new PromoRuleService(repo, fakeConfig, values({})).costReport(from, to);
      expect(table.rows[0].slice(4)).toEqual([0, null]);
    });

    it('is an empty, complete table for a quiet window', async () => {
      const table = await new PromoRuleService(repo, fakeConfig, values({})).costReport(from, to);
      expect(table).toMatchObject({ rows: [], truncated: false });
    });

    it('says so when the audit window is cut off', async () => {
      repo.windowApps = Array.from({ length: REPORT_AUDIT_CAP + 1 }, (_, i) =>
        app('r1', 'Jumat Berkah', 'o' + i, 1),
      );
      const table = await new PromoRuleService(repo, fakeConfig).costReport(from, to);
      expect(table.truncated).toBe(true);
      expect(table.rows[0][2]).toBe(REPORT_AUDIT_CAP);
    });

    it('says so when more promos than the row cap were used', async () => {
      repo.windowApps = Array.from({ length: REPORT_ROW_CAP + 1 }, (_, i) =>
        app('r' + i, 'P' + i, 'o' + i, 1),
      );
      const table = await new PromoRuleService(repo, fakeConfig).costReport(from, to);
      expect(table.rows).toHaveLength(REPORT_ROW_CAP);
      expect(table.truncated).toBe(true);
    });
  });});

// HD-14: a depot on a quality hold takes no promotion. Switching one on for it is refused (a new
// rule is live at once, so creating one counts); edits, switching off and network-wide rules are not.
describe('PromoRuleService and quality hold (HD-14)', () => {
  const HELD = '00000000-0000-4000-8000-0000000000d1';
  const OTHER = '00000000-0000-4000-8000-0000000000d2';
  let repo: InMemoryPromoRuleRepository;
  let held: Set<string>;
  let readable: boolean;
  let service: PromoRuleService;

  beforeEach(() => {
    repo = new InMemoryPromoRuleRepository();
    held = new Set([HELD]);
    readable = true;
    const holds = {
      heldDepotIds: async () => {
        if (!readable) throw new Error('depot-service down');
        return new Set(held);
      },
    };
    service = new PromoRuleService(repo, fakeConfig, undefined, undefined, holds);
  });

  it('refuses a new rule for a held depot, and accepts one for another depot or the whole network', async () => {
    await expect(service.create(baseInput({ depotId: HELD }), 'actor-1')).rejects.toBeInstanceOf(PromoDepotOnHoldError);
    expect((await service.create(baseInput({ depotId: OTHER }), 'actor-1')).depotId).toBe(OTHER);
    expect((await service.create(baseInput({ depotId: null }), 'actor-1')).depotId).toBeNull();
  });

  it('refuses to switch a rule on, or move it, to a held depot; edits and switching off stay open', async () => {
    const seen = async (id: string) => (await service.findById(id)).updatedAt.toISOString();
    const rule = await service.create(baseInput({ depotId: OTHER }), 'actor-1');
    await expect(service.update(rule.id, { depotId: HELD }, 'actor-1', await seen(rule.id))).rejects.toBeInstanceOf(PromoDepotOnHoldError);
    expect((await service.update(rule.id, { active: false }, 'actor-1', await seen(rule.id))).active).toBe(false);
    // The hold begins while the rule is off: switching it on is refused, renaming it is not.
    expect((await service.update(rule.id, { name: 'Baru' }, 'actor-1', await seen(rule.id))).name).toBe('Baru');
    held.add(OTHER);
    await expect(service.update(rule.id, { active: true }, 'actor-1', await seen(rule.id))).rejects.toBeInstanceOf(PromoDepotOnHoldError);
    held.clear();
    expect((await service.update(rule.id, { active: true }, 'actor-1', await seen(rule.id))).active).toBe(true);
  });

  it('lets an ACTIVE rule at a held depot be edited (the web form resends depotId on every save)', async () => {
    held.clear();
    const rule = await service.create(baseInput({ depotId: HELD }), 'actor-1');
    held.add(HELD);
    const seen = (await service.findById(rule.id)).updatedAt.toISOString();
    const edited = await service.update(rule.id, { name: 'Teks baru', depotId: HELD, active: true }, 'actor-1', seen);
    expect(edited.name).toBe('Teks baru');
    // and a rule already active is not "switched on" by saving it again
    const again = await service.update(rule.id, { active: true }, 'actor-1', (await service.findById(rule.id)).updatedAt.toISOString());
    expect(again.active).toBe(true);
  });

  it('does not ask when there is no depot to check, and refuses when the holds cannot be read', async () => {
    readable = false;
    await expect(service.create(baseInput({ depotId: null }), 'actor-1')).resolves.toBeDefined();
    await expect(service.create(baseInput({ depotId: OTHER }), 'actor-1')).rejects.toThrow('depot-service down');
  });
});

describe('HeldDepotsHttpAdapter (HD-14)', () => {
  const adapter = (url: string) => new HeldDepotsHttpAdapter({ depotServiceUrl: url } as never);
  afterEach(() => jest.restoreAllMocks());
  const reply = (body: unknown, ok = true, status = 200) =>
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok, status, json: async () => body } as Response);

  it('collects active holds across pages', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ items: [{ id: 'a', qualityHold: { active: true } }, { id: 'b' }], totalPages: 2 }) } as Response)
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ items: [{ id: 'c', qualityHold: { active: true } }] }) } as Response);
    expect([...(await adapter('http://d').heldDepotIds())]).toEqual(['a', 'c']);
  });

  it('throws on a missing url, a bad status, a malformed page or row', async () => {
    await expect(adapter('').heldDepotIds()).rejects.toThrow('missing');
    reply({}, false, 500);
    await expect(adapter('http://d').heldDepotIds()).rejects.toThrow('500');
    reply({ items: 'x' });
    await expect(adapter('http://d').heldDepotIds()).rejects.toThrow('malformed');
    reply({ items: [{ id: 5 }] });
    await expect(adapter('http://d').heldDepotIds()).rejects.toThrow('malformed');
  });
});

describe('PromoRuleService audit trail (every promo change has a name on it)', () => {
  let fetchMock: jest.SpyInstance;
  let repo: InMemoryPromoRuleRepository;
  let service: PromoRuleService;
  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true } as Response);
    repo = new InMemoryPromoRuleRepository();
    service = new PromoRuleService(repo, {
      businessTimeZone: 'Asia/Jakarta',
      authServiceUrl: 'http://auth:3001',
      internalServiceKey: 'k'.repeat(16),
    } as unknown as PromoConfigService);
  });
  afterEach(() => fetchMock.mockRestore());

  const entries = () =>
    fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));

  it('records a created rule with every field and who made it', async () => {
    const row = await service.create(baseInput({ name: 'Jumat' }), 'u-1');
    expect(entries()).toEqual([
      expect.objectContaining({
        action: 'promo.rule.created',
        actorId: 'u-1',
        target: 'Semua depot · Jumat',
        metadata: expect.objectContaining({
          ruleId: row.id,
          name: 'Jumat',
          kind: 'SPECIAL_PRICE',
          specialPrice: 6000,
          active: true,
        }),
      }),
    ]);
  });

  it('records an update (and a switch off) as before and after', async () => {
    const row = await service.create(baseInput(), 'u-1');
    fetchMock.mockClear();
    await service.update(row.id, { specialPrice: 5000, active: false }, 'u-2', row.updatedAt.toISOString());
    const [entry] = entries();
    expect(entry.action).toBe('promo.rule.updated');
    expect(entry.actorId).toBe('u-2');
    expect(entry.metadata.before).toMatchObject({ specialPrice: 6000, active: true });
    expect(entry.metadata.after).toMatchObject({ specialPrice: 5000, active: false });
  });

  it('records the content of a deleted rule', async () => {
    const row = await service.create(baseInput({ name: 'Hapus' }), 'u-1');
    fetchMock.mockClear();
    await service.remove(row.id, 'u-3');
    const [entry] = entries();
    expect(entry.action).toBe('promo.rule.deleted');
    expect(entry.actorId).toBe('u-3');
    expect(entry.metadata).toMatchObject({ ruleId: row.id, name: 'Hapus', specialPrice: 6000 });
  });

  it('writes nothing when the change is refused', async () => {
    await expect(service.remove('missing', 'u-3')).rejects.toThrow(PromoRuleNotFoundError);
    await expect(service.create(baseInput({ specialPrice: null }), 'u-1')).rejects.toThrow(
      PromoRuleValidationError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still changes the rule when the trail is unreachable (fail-open)', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const row = await service.create(baseInput(), 'u-1');
    const updated = await service.update(row.id, { name: 'Baru' }, 'u-1', row.updatedAt.toISOString());
    expect(updated.name).toBe('Baru');
    await service.remove(row.id, 'u-1');
    expect(await service.findAll()).toEqual([]);
  });

  describe('target names the depot', () => {
    const withPort = (nameOf: DepotNamePort['nameOf']) =>
      new PromoRuleService(
        repo,
        {
          businessTimeZone: 'Asia/Jakarta',
          authServiceUrl: 'http://auth:3001',
          internalServiceKey: 'k'.repeat(16),
        } as unknown as PromoConfigService,
        undefined,
        undefined,
        undefined,
        { nameOf },
      );

    it('carries the depot name', async () => {
      const svc = withPort(async () => 'Jatiwaringin');
      const row = await svc.create(baseInput({ name: 'PB', depotId: 'd1' }), 'u-1');
      fetchMock.mockClear();
      await svc.update(row.id, { active: false }, 'u-1', row.updatedAt.toISOString());
      await svc.remove(row.id, 'u-1');
      expect(entries().map((e) => e.target)).toEqual(['Jatiwaringin · PB', 'Jatiwaringin · PB']);
    });

    it('falls back to the rule name when the name is unknown', async () => {
      const svc = withPort(async () => null);
      await svc.create(baseInput({ name: 'PB', depotId: 'd1' }), 'u-1');
      expect(entries()[0].target).toBe('PB');
    });

    it('says "Semua depot" for a rule without a depot and does not ask the port', async () => {
      const nameOf = jest.fn(async () => 'X');
      await withPort(nameOf).create(baseInput({ name: 'PB', depotId: null }), 'u-1');
      expect(entries()[0].target).toBe('Semua depot · PB');
      expect(nameOf).not.toHaveBeenCalled();
    });

    it('a rejecting port still saves the change and names the rule only', async () => {
      const svc = withPort(async () => {
        throw new Error('boom');
      });
      const row = await svc.create(baseInput({ name: 'PB', depotId: 'd1' }), 'u-1');
      expect(row.id).toBeDefined();
      expect(entries()).toHaveLength(1);
      expect(entries()[0].target).toBe('PB');
    });
  });
});
