import { randomUUID } from 'node:crypto';
import { ProductService } from '../../src/application/services/product.service';
import {
  CategoryNotFoundError,
  DuplicateSkuError,
  ProductNotFoundError,
} from '../../src/domain/errors';
import {
  FakeStockNotifier,
  InMemoryCategoryRepository,
  InMemoryProductRepository,
} from '../support/fakes';

const base = (over: Partial<{ name: string; sku: string; categoryId: string | null }> = {}) => ({
  categoryId: over.categoryId ?? null,
  name: over.name ?? 'Air Galon 19L',
  sku: over.sku ?? 'AIR-19L',
  description: null,
  unit: 'Galon 19L',
  volumeMl: 19000,
  isGallon: true,
  basePrice: 20000,
  imageUrl: null,
  images: [],
});

describe('ProductService', () => {
  let products: InMemoryProductRepository;
  let categories: InMemoryCategoryRepository;
  let notifier: FakeStockNotifier;
  let service: ProductService;

  beforeEach(() => {
    products = new InMemoryProductRepository();
    categories = new InMemoryCategoryRepository();
    notifier = new FakeStockNotifier();
    service = new ProductService(products, categories, notifier);
  });

  it('creates a product and returns it', async () => {
    const p = await service.create(base());
    expect(p.id).toBeDefined();
    expect(p.active).toBe(true);
  });

  // Audit S-7 and its Q-17 baseline row: checkout resolves every cart line in one read.
  // Inactive or unknown ids are absent rather than fatal — the caller decides what a
  // missing line means, and one bad id must not fail the whole cart's resolution.
  it('resolves many products in one read', async () => {
    const a = await service.create(base({ sku: 'A' }));
    const b = await service.create(base({ sku: 'B', name: 'B' }));
    await service.update(b.id, { active: false }, b.updatedAt.toISOString());

    expect(await service.byIds([])).toEqual([]);
    const found = await service.byIds([a.id, b.id, '11111111-1111-1111-1111-111111111111']);
    expect(found.map((p) => p.id)).toEqual([a.id]);
  });

  it('rejects a duplicate SKU', async () => {
    await service.create(base({ sku: 'DUP' }));
    await expect(service.create(base({ sku: 'DUP', name: 'other' }))).rejects.toBeInstanceOf(
      DuplicateSkuError,
    );
  });

  it('rejects a product referencing a missing category', async () => {
    await expect(
      service.create(base({ categoryId: '11111111-1111-1111-1111-111111111111' })),
    ).rejects.toBeInstanceOf(CategoryNotFoundError);
  });

  // Owner, 2026-12-29: a franchise owner's own product is sold at their depot and nowhere else.
  it('shows a product of one depot only to who shops there', async () => {
    const depot = '6f1c0812-3456-4789-8abc-0000000000d1';
    await service.create(base({ name: 'Galon', sku: 'NET' }));
    const own = await service.create({ ...base({ name: 'Es batu', sku: 'OWN' }), depotId: depot });
    const skus = async (...args: Parameters<typeof service.browse>) =>
      (await service.browse(...args)).items.map((p) => p.sku).sort();
    const page = { page: 1, limit: 10 };
    expect(await skus({ ...page, depotId: depot }, true)).toEqual(['NET', 'OWN']);
    expect(await skus({ ...page, depotId: '6f1c0812-3456-4789-8abc-0000000000d2' }, true)).toEqual(['NET']);
    expect(await skus(page, true)).toEqual(['NET']);
    // The management list: everything for head office, their own for an owner.
    expect(await skus(page, false)).toEqual(['NET', 'OWN']);
    expect(await skus(page, false, [depot])).toEqual(['OWN']);
    expect(own.depotId).toBe(depot);
  });

  it('browses only active products with pagination and search', async () => {
    await service.create(base({ name: 'Air Galon 19L', sku: 'A1' }));
    await service.create(base({ name: 'Botol 600ml', sku: 'B1' }));
    const hidden = await service.create(base({ name: 'Air Botol', sku: 'C1' }));
    await service.deactivate(hidden.id);

    const all = await service.browse({ page: 1, limit: 10 }, true);
    expect(all.total).toBe(2);

    const searched = await service.browse({ search: 'air' }, true);
    expect(searched.items).toHaveLength(1);
    expect(searched.items[0].sku).toBe('A1');
  });

  it('paginates', async () => {
    for (let i = 0; i < 25; i += 1) await service.create(base({ sku: `S${i}`, name: `P${i}` }));
    const page2 = await service.browse({ page: 2, limit: 20 }, true);
    expect(page2.items).toHaveLength(5);
    expect(page2.totalPages).toBe(2);
  });

  it('hides an inactive product from public get but not admin', async () => {
    const p = await service.create(base());
    await service.deactivate(p.id);
    await expect(service.get(p.id, true)).rejects.toBeInstanceOf(ProductNotFoundError);
    await expect(service.get(p.id, false)).resolves.toMatchObject({ id: p.id, active: false });
  });

  /*
   * PRD-1. The base price is the number every depot sells from, any `catalogWrite` holder
   * can edit it (owner decision 2026-09-11 kept that), and the row simply changed —
   * afterwards nobody could say what it had been, who moved it, or when.
   */
  describe('records who moved the base price', () => {
    it('writes the move, both numbers and the actor', async () => {
      const p = await service.create(base());
      await service.update(p.id, { basePrice: 22000 }, p.updatedAt.toISOString(), 'staff-1');

      await expect(service.priceHistory(p.id)).resolves.toEqual([
        expect.objectContaining({
          productId: p.id,
          changedBy: 'staff-1',
          fromPrice: 20000,
          toPrice: 22000,
        }),
      ]);
    });

    // The catalog screen printed who moved a price as eight characters of an account id.
    it('names who moved each price, and says null for an account it cannot name', async () => {
      const budi = randomUUID();
      const stranger = randomUUID();
      const asked: string[][] = [];
      const named = new ProductService(products, categories, notifier, async (ids) => {
        asked.push(ids);
        return new Map([[budi, 'Budi Fiktif']]);
      });
      const p = await named.create(base());
      await named.update(p.id, { basePrice: 22000 }, p.updatedAt.toISOString(), budi);
      const second = await named.get(p.id, false);
      await named.update(p.id, { basePrice: 24000 }, second.updatedAt.toISOString(), stranger);
      const third = await named.get(p.id, false);
      await named.update(p.id, { basePrice: 26000 }, third.updatedAt.toISOString(), 'staff-1');

      const history = await named.priceHistory(p.id);

      expect(Object.fromEntries(history.map((h) => [h.changedBy, h.changedByName]))).toEqual({
        [budi]: 'Budi Fiktif',
        [stranger]: null,
        'staff-1': null,
      });
      // Only account ids go to auth-service: one non-UUID would make it refuse the whole batch.
      expect(asked).toHaveLength(1);
      expect(asked[0].sort()).toEqual([budi, stranger].sort());
    });

    it('lists the history with no names when no resolver is wired', async () => {
      const p = await service.create(base());
      await service.update(p.id, { basePrice: 22000 }, p.updatedAt.toISOString(), randomUUID());
      expect((await service.priceHistory(p.id))[0].changedByName).toBeNull();
    });

    // A PATCH that re-saves the same number is not a price change, and padding the trail
    // with it makes the real ones harder to find.
    it('records nothing when the price does not actually move', async () => {
      const p = await service.create(base());
      await service.update(p.id, { basePrice: 20000 }, p.updatedAt.toISOString(), 'staff-1');
      const after = await service.get(p.id, false);
      await service.update(after.id, { name: 'Air Galon 19,2L' }, after.updatedAt.toISOString(), 'staff-1');

      await expect(service.priceHistory(p.id)).resolves.toEqual([]);
    });

    it('answers an empty trail for a product nobody has repriced', async () => {
      const p = await service.create(base());
      await expect(service.priceHistory(p.id)).resolves.toEqual([]);
    });

    it('404s the history of a product that does not exist', async () => {
      await expect(service.priceHistory(randomUUID())).rejects.toBeInstanceOf(
        ProductNotFoundError,
      );
    });
  });

  // Depot stock lines copy a product's name and unit when they are opened, so the catalog
  // has to say when either changes — otherwise every depot keeps showing the old name and
  // nothing in the system ever notices.
  describe('tells depot-service when a stock line would go stale', () => {
    it('pushes a rename with the new name', async () => {
      const p = await service.create(base({ name: 'Air Galon 19L' }));
      await service.update(p.id, { name: 'Air Galon 19,2L' }, p.updatedAt.toISOString());
      expect(notifier.changes).toEqual([
        { productId: p.id, name: 'Air Galon 19,2L', unit: p.unit, active: true },
      ]);
    });

    it('pushes a deactivation so the lines can be hidden', async () => {
      const p = await service.create(base());
      await service.deactivate(p.id);
      expect(notifier.changes).toEqual([
        expect.objectContaining({ productId: p.id, active: false }),
      ]);
    });

    // A price or a photo is not mirrored by any stock line; pushing on those would make a
    // busy catalog session hammer depot-service for nothing.
    it('stays quiet for an edit no stock line mirrors', async () => {
      const p = await service.create(base());
      await service.update(p.id, { basePrice: 25000, description: 'baru' }, p.updatedAt.toISOString());
      expect(notifier.changes).toHaveLength(0);
    });

    // The catalog write has already committed by then.
    it('still returns the updated product when the push fails', async () => {
      const p = await service.create(base());
      notifier.throws = true;
      await expect(service.update(p.id, { name: 'Nama Baru' }, p.updatedAt.toISOString())).resolves.toMatchObject({
        name: 'Nama Baru',
      });
      await expect(service.deactivate(p.id)).resolves.toMatchObject({ active: false });
    });
  });
});
