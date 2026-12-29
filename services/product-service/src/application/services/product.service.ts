import { Inject, Injectable, Logger, Optional } from '@nestjs/common';

import { CategoryNotFoundError, DuplicateSkuError, ProductNotFoundError } from '../../domain/errors';
import { Page, buildPage } from '../pagination';
import { CreateProductData, PriceChangeRecord, ProductRecord, ProductRepository, UpdateProductData } from '../ports/product.repository';
import { CategoryRepository } from '../ports/category.repository';
import { StockNotifierPort } from '../ports/stock-notifier.port';
import { PRODUCT_TOKENS } from '../tokens';
import { AccountNameResolver, ImportSummary, assertFresh, runImport } from '@hydromart/platform';

/**
 * auth-service's by-ids route takes v4 UUIDs only and refuses the WHOLE batch for one other
 * value, so anything that is not an account id is never sent.
 */
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A recorded price move plus the name of the staff member who made it. */
export type PriceChangeView = PriceChangeRecord & { changedByName: string | null };

export interface BrowseInput {
  page?: number;
  limit?: number;
  categoryId?: string;
  search?: string;
  /** The depot the customer buys from. */
  depotId?: string;
}

/** Product catalog: public browse (active-only) + admin CRUD. Delete = soft. */
@Injectable()
export class ProductService {
  private static readonly MAX_LIMIT = 100;

  constructor(
    @Inject(PRODUCT_TOKENS.ProductRepository) private readonly products: ProductRepository,
    @Inject(PRODUCT_TOKENS.CategoryRepository) private readonly categories: CategoryRepository,
    @Inject(PRODUCT_TOKENS.StockNotifier) private readonly stockNotifier: StockNotifierPort,
    // Names whoever moved a price. Optional and fail-soft: no name, not no history.
    @Optional()
    @Inject(PRODUCT_TOKENS.AccountNames)
    private readonly accountNames?: AccountNameResolver,
  ) {}

  private readonly logger = new Logger(ProductService.name);

  /**
   * The shop's list (`activeOnly`) is what can be bought at `input.depotId`; without a depot, the network's
   * products, which every depot sells. The console's list is every product, or only the own ones of `depotIds`.
   */
  async browse(
    input: BrowseInput,
    activeOnly: boolean,
    depotIds?: readonly string[],
  ): Promise<Page<ProductRecord>> {
    const page = Math.max(1, input.page ?? 1);
    const limit = Math.min(ProductService.MAX_LIMIT, Math.max(1, input.limit ?? 20));
    const { items, total } = await this.products.search({
      page,
      limit,
      categoryId: input.categoryId,
      search: input.search?.trim() || undefined,
      activeOnly,
      ...(activeOnly ? { soldAt: input.depotId ?? null } : { depotIds }),
    });
    return buildPage(items, total, page, limit);
  }

  async get(id: string, activeOnly: boolean): Promise<ProductRecord> {
    const product = await this.products.findById(id, activeOnly);
    if (!product) {
      throw new ProductNotFoundError();
    }
    return product;
  }

  /**
   * Audit S-7: one call for a whole cart. Missing or inactive ids are simply absent from
   * the reply — the caller decides what a missing line means (checkout rejects it), and a
   * single bad id must not fail the resolution of every other line.
   */
  async byIds(ids: string[]): Promise<ProductRecord[]> {
    if (ids.length === 0) return [];
    return this.products.findActiveByIds(ids);
  }

  /**
   * Bulk catalogue import. One row, one product, no cross-row transaction (the shared runner's
   * contract): an unknown category slug or a SKU that already exists fails or skips THAT row
   * and the rest still go in, so a half-wrong file can simply be corrected and re-uploaded.
   * Existing SKUs are skipped, never overwritten - a price edit belongs to the audited
   * PATCH route, which records who moved it.
   */
  async importRows(
    rows: {
      sku: string;
      name: string;
      unit: string;
      basePrice: number;
      categorySlug?: string;
      description?: string;
      volumeMl?: number;
      isGallon?: boolean;
    }[],
  ): Promise<ImportSummary> {
    return runImport(
      rows,
      async (row) => {
        let categoryId: string | null = null;
        if (row.categorySlug) {
          const category = await this.categories.findBySlug(row.categorySlug);
          if (!category) throw new Error(`Kategori "${row.categorySlug}" tidak ditemukan`);
          categoryId = category.id;
        }
        const created = await this.create({
          categoryId,
          name: row.name,
          sku: row.sku,
          description: row.description ?? null,
          unit: row.unit,
          volumeMl: row.volumeMl ?? null,
          isGallon: row.isGallon ?? false,
          basePrice: row.basePrice,
          imageUrl: null,
          images: [],
        });
        return { status: 'created', id: created.id };
      },
      (err) => err instanceof DuplicateSkuError,
    );
  }

  async create(data: CreateProductData): Promise<ProductRecord> {
    if (await this.products.findBySku(data.sku)) {
      throw new DuplicateSkuError();
    }
    await this.assertCategory(data.categoryId);
    return this.products.create(data);
  }

  /**
   * CA-2-53: refused when the caller's copy is older than the stored product — the price on
   * this row is what a customer is charged.
   */
  async update(
    id: string,
    patch: UpdateProductData,
    seenUpdatedAt?: string,
    changedBy?: string,
  ): Promise<ProductRecord> {
    // Destructured, not held as a reference: the values are compared after the write, and
    // a repository that hands back the row it is about to mutate would make every
    // comparison see the new value and never notify.
    const { name, unit, active, updatedAt, basePrice } = await this.get(id, false);
    assertFresh(updatedAt, seenUpdatedAt);
    if (patch.sku) {
      const owner = await this.products.findBySku(patch.sku);
      if (owner && owner.id !== id) {
        throw new DuplicateSkuError();
      }
    }
    if (patch.categoryId !== undefined) {
      await this.assertCategory(patch.categoryId);
    }
    /*
     * PRD-1 — the base price is the number every depot sells from, and it moved without a
     * trace. Owner decision 2026-09-11 left the right to edit the catalog with depot
     * managers; what was missing is the record, so afterwards nobody could say what the
     * price had been, who moved it, or when.
     *
     * Only an actual move is recorded: a PATCH that re-saves the same number, or that does
     * not mention the price at all, is not a price change and must not pad the trail.
     */
    const movesPrice = patch.basePrice !== undefined && patch.basePrice !== basePrice;
    const updated =
      movesPrice && changedBy
        ? await this.products.updateWithPriceAudit(id, patch, {
            changedBy,
            fromPrice: basePrice,
            toPrice: patch.basePrice as number,
          }, updatedAt)
        : await this.products.update(id, patch, updatedAt);
    // Only the three fields a depot stock line copied. Editing a price or a photo changes
    // nothing a depot mirrors, and pushing on every edit would make a busy catalog session
    // hammer depot-service for no reason.
    if (updated.name !== name || updated.unit !== unit || updated.active !== active) {
      await this.notifyStock(updated);
    }
    return updated;
  }

  /** PRD-1: the recorded price moves for one product, newest first, each with who made it by name. */
  async priceHistory(id: string, limit = 50): Promise<PriceChangeView[]> {
    await this.get(id, false); // 404 for a product that does not exist
    const changes = await this.products.listPriceChanges(id, Math.min(Math.max(limit, 1), 200));
    const accounts = changes.map((c) => c.changedBy).filter((by) => ACCOUNT_ID.test(by));
    const names = (await this.accountNames?.(accounts)) ?? new Map<string, string>();
    return changes.map((c) => ({ ...c, changedByName: names.get(c.changedBy) ?? null }));
  }

  /** Soft delete. */
  async deactivate(id: string): Promise<ProductRecord> {
    await this.get(id, false);
    const updated = await this.products.update(id, { active: false });
    await this.notifyStock(updated);
    return updated;
  }

  /**
   * Best-effort push to depot-service. The port's contract is that it never throws; this
   * catch is the belt to that suspenders, because the catalog write has already committed
   * and must not be reported as failed over a notification.
   */
  private async notifyStock(product: ProductRecord): Promise<void> {
    try {
      await this.stockNotifier.productChanged({
        productId: product.id,
        name: product.name,
        unit: product.unit,
        active: product.active,
      });
    } catch (error) {
      this.logger.warn(`Stock notify for ${product.id} failed: ${(error as Error).message}`);
    }
  }

  private async assertCategory(categoryId: string | null | undefined): Promise<void> {
    if (categoryId && !(await this.categories.findById(categoryId))) {
      throw new CategoryNotFoundError();
    }
  }
}
