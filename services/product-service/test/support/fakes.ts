import { randomUUID } from 'node:crypto';
import { StaleWriteError } from '@hydromart/platform';

import { ConfigService } from '@nestjs/config';

import {
  ProductChanged,
  StockNotifierPort,
} from '../../src/application/ports/stock-notifier.port';
import { ProductConfigService } from '../../src/config/product-config.service';
import {
  CategoryRecord,
  CategoryRepository,
  CreateCategoryData,
  UpdateCategoryData,
} from '../../src/application/ports/category.repository';
import { CreateProductData, PriceChangeRecord, ProductQuery, ProductRecord, ProductRepository, UpdateProductData } from '../../src/application/ports/product.repository';

let seq = 0;
const nextDate = (): Date => new Date(1_800_000_000_000 + (seq += 1) * 1000);

export class InMemoryCategoryRepository implements CategoryRepository {
  rows: CategoryRecord[] = [];

  async list(activeOnly: boolean): Promise<CategoryRecord[]> {
    return this.rows
      .filter((r) => !activeOnly || r.active)
      .sort((a, b) => a.sortOrder - b.sortOrder);
  }
  async findById(id: string): Promise<CategoryRecord | null> {
    return this.rows.find((r) => r.id === id) ?? null;
  }
  async findBySlug(slug: string): Promise<CategoryRecord | null> {
    return this.rows.find((r) => r.slug === slug) ?? null;
  }
  async create(data: CreateCategoryData): Promise<CategoryRecord> {
    const now = nextDate();
    const rec: CategoryRecord = { ...data, id: randomUUID(), active: true, createdAt: now, updatedAt: now };
    this.rows.push(rec);
    return { ...rec };
  }
  async update(id: string, patch: UpdateCategoryData): Promise<CategoryRecord> {
    const rec = this.rows.find((r) => r.id === id)!;
    Object.assign(rec, patch, { updatedAt: nextDate() });
    return { ...rec };
  }
}

export class InMemoryProductRepository implements ProductRepository {
  rows: ProductRecord[] = [];

  private match(r: ProductRecord, q: Pick<ProductQuery, 'categoryId' | 'search' | 'activeOnly' | 'soldAt' | 'depotIds'>): boolean {
    if (q.activeOnly && !r.active) return false;
    if (q.depotIds && !(r.depotId && q.depotIds.includes(r.depotId))) return false;
    if (q.soldAt !== undefined && r.depotId && r.depotId !== q.soldAt) return false;
    if (q.categoryId && r.categoryId !== q.categoryId) return false;
    if (q.search) {
      const s = q.search.toLowerCase();
      if (!r.name.toLowerCase().includes(s) && !r.sku.toLowerCase().includes(s)) return false;
    }
    return true;
  }

  async search(query: ProductQuery): Promise<{ items: ProductRecord[]; total: number }> {
    const all = this.rows
      .filter((r) => this.match(r, query))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const start = (query.page - 1) * query.limit;
    return { items: all.slice(start, start + query.limit), total: all.length };
  }
  async findById(id: string, activeOnly: boolean): Promise<ProductRecord | null> {
    return this.rows.find((r) => r.id === id && (!activeOnly || r.active)) ?? null;
  }
  async findActiveByIds(ids: string[]): Promise<ProductRecord[]> {
    return this.rows.filter((r) => r.active && ids.includes(r.id)).map((r) => ({ ...r }));
  }

  async findBySku(sku: string): Promise<ProductRecord | null> {
    return this.rows.find((r) => r.sku === sku) ?? null;
  }
  async create(data: CreateProductData): Promise<ProductRecord> {
    const now = nextDate();
    const rec: ProductRecord = { ...data, depotId: data.depotId ?? null, id: randomUUID(), active: true, createdAt: now, updatedAt: now };
    this.rows.push(rec);
    return { ...rec };
  }
  /** PRD-1: the recorded price moves, newest first. */
  priceChanges: PriceChangeRecord[] = [];

  async updateWithPriceAudit(
    id: string,
    patch: UpdateProductData,
    audit: { changedBy: string; fromPrice: number; toPrice: number },
    expectedUpdatedAt?: Date,
  ): Promise<ProductRecord> {
    this.assertStamp(id, expectedUpdatedAt);
    this.priceChanges.unshift({
      id: randomUUID(),
      productId: id,
      ...audit,
      changedAt: nextDate(),
    });
    return this.update(id, patch);
  }

  private assertStamp(id: string, expected?: Date): void {
    const rec = this.rows.find((r) => r.id === id);
    if (expected && rec && rec.updatedAt.getTime() !== expected.getTime()) throw new StaleWriteError();
  }

  async listPriceChanges(productId: string, limit: number): Promise<PriceChangeRecord[]> {
    return this.priceChanges.filter((c) => c.productId === productId).slice(0, limit);
  }

  async update(
    id: string,
    patch: UpdateProductData,
    expectedUpdatedAt?: Date,
  ): Promise<ProductRecord> {
    this.assertStamp(id, expectedUpdatedAt);
    const rec = this.rows.find((r) => r.id === id)!;
    Object.assign(rec, patch, { updatedAt: nextDate() });
    return { ...rec };
  }
}

export class FakeStockNotifier implements StockNotifierPort {
  changes: ProductChanged[] = [];
  /** Set to prove a depot-service outage never fails a catalog edit. */
  throws = false;

  async productChanged(change: ProductChanged): Promise<void> {
    if (this.throws) {
      throw new Error('depot-service unreachable');
    }
    this.changes.push(change);
  }
}

export function buildTestConfig(overrides: Record<string, string> = {}): ProductConfigService {
  const env: Record<string, string> = {
    NODE_ENV: 'test',
    PRODUCT_SERVICE_PORT: '3003',
    PRODUCT_DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=public',
    JWT_ACCESS_SECRET: 'test-access-secret-that-is-long-enough-01',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
    RATE_LIMIT_TTL_SECONDS: '60',
    RATE_LIMIT_MAX: '100',
    ...overrides,
  };
  const fake = {
    get: <T>(k: string, d?: T): T => (env[k] as unknown as T) ?? (d as T),
    getOrThrow: (k: string): string => {
      if (env[k] === undefined) throw new Error(`missing ${k}`);
      return env[k];
    },
  };
  return new ProductConfigService(fake as unknown as ConfigService);
}
