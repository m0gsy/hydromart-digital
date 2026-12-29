import { randomUUID } from 'node:crypto';

import {
  CreatePromotionData,
  PromotionRecord,
  PromotionRepository,
  UpdatePromotionData,
} from '../../src/application/ports/promotion.repository';
import { PromotionNotFoundError } from '../../src/domain/errors';
import { isPromotionLiveAt } from '../../src/domain/promotion';
import { PromotionService } from '../../src/application/services/promotion.service';
import type { AccountNameResolver } from '@hydromart/platform';

import { InMemoryVoucherRepository } from '../support/fakes';
import { PromoConfigService } from '../../src/config/promo-config.service';
/** Only `businessTimeZone` is read; WIB pinned so a UTC-bucket regression (H-16) fails here. */
const promoTestConfig = (timeZone = 'Asia/Jakarta'): PromoConfigService =>
  ({ businessTimeZone: timeZone }) as PromoConfigService;

// Minimal in-memory repo whose findActive reuses the pure domain predicate, so
// the date-window filter is exercised through the service exactly as in prod.
class InMemoryPromotionRepository implements PromotionRepository {
  rows: PromotionRecord[] = [];

  async findById(id: string): Promise<PromotionRecord | null> {
    return this.rows.find((r) => r.id === id) ?? null;
  }
  async create(data: CreatePromotionData): Promise<PromotionRecord> {
    const now = new Date();
    const row: PromotionRecord = {
      id: randomUUID(),
      active: true,
      createdAt: now,
      updatedAt: now,
      ...data,
    };
    this.rows.push(row);
    return row;
  }
  async update(id: string, data: UpdatePromotionData): Promise<PromotionRecord> {
    const row = this.rows.find((r) => r.id === id)!;
    Object.assign(row, data);
    return row;
  }
  async delete(id: string): Promise<void> {
    this.rows = this.rows.filter((r) => r.id !== id);
  }
  async findAll(depotIds?: readonly string[]): Promise<PromotionRecord[]> {
    return this.rows.filter((r) => !depotIds || (r.depotId && depotIds.includes(r.depotId))).sort(
      (a, b) => a.sortOrder - b.sortOrder || b.createdAt.getTime() - a.createdAt.getTime(),
    );
  }
  async findActive(now: Date, depotId?: string): Promise<PromotionRecord[]> {
    return (await this.findAll()).filter(
      (r) => isPromotionLiveAt(r, now) && (!r.depotId || r.depotId === depotId),
    );
  }
}

const base = (overrides: Partial<CreatePromotionData> = {}): CreatePromotionData => ({
  title: 'Promo',
  subtitle: null,
  imageUrl: null,
  ctaLabel: null,
  ctaHref: null,
  voucherCode: null,
  sortOrder: 0,
  startsAt: null,
  endsAt: null,
  depotId: null,
  ...overrides,
});

describe('PromotionService date-window filter', () => {
  let repo: InMemoryPromotionRepository;
  let service: PromotionService;

  beforeEach(() => {
    repo = new InMemoryPromotionRepository();
    service = new PromotionService(
      repo,
      new InMemoryVoucherRepository(),
      new FakeOrderValues(),
      promoTestConfig(),
    );
  });

  it('excludes a promotion whose endsAt is in the past', async () => {
    await service.create(base({ title: 'Expired', endsAt: new Date('2000-01-01T00:00:00.000Z') }));
    const active = await service.listActive(new Date('2026-07-12T00:00:00.000Z'));
    expect(active.map((p) => p.title)).not.toContain('Expired');
  });

  it('includes a promotion with startsAt null and endsAt in the future', async () => {
    await service.create(base({ title: 'Live', endsAt: new Date('2099-01-01T00:00:00.000Z') }));
    const active = await service.listActive(new Date('2026-07-12T00:00:00.000Z'));
    expect(active.map((p) => p.title)).toContain('Live');
  });

  it('excludes an inactive promotion even inside its window', async () => {
    const created = await service.create(base({ title: 'Hidden' }));
    // CA-2-53: a save says which version it started from.
    await service.update(created.id, { active: false }, created.updatedAt.toISOString());
    const active = await service.listActive(new Date('2026-07-12T00:00:00.000Z'));
    expect(active.map((p) => p.title)).not.toContain('Hidden');
  });

  // Owner, 2026-12-29: a franchise owner's own banner is seen by who shops at their depot.
  it('shows the banner of one depot there and nowhere else, beside every depot’s', async () => {
    await service.create(base({ title: 'Semua depot' }));
    const own = await service.create(base({ title: 'Depot ini', depotId: 'd1' }));
    const at = async (depotId?: string) =>
      (await service.listActive(new Date('2026-07-12T00:00:00.000Z'), depotId)).map((p) => p.title).sort();
    expect(await at('d1')).toEqual(['Depot ini', 'Semua depot']);
    expect(await at('d2')).toEqual(['Semua depot']);
    expect(await at()).toEqual(['Semua depot']);
    expect((await service.listAll(['d1'])).map((p) => p.title)).toEqual(['Depot ini']);
    // Its numbers belong to that depot as well.
    await expect(service.analytics(own.id, new Date(), ['d2'])).rejects.toBeInstanceOf(PromotionNotFoundError);
    await expect(service.analytics(own.id, new Date(), ['d1'])).resolves.toMatchObject({ title: 'Depot ini' });
    const networks = await service.create(base({ title: 'Promo jaringan' }));
    await expect(
      service.analytics(networks.id, new Date(), ['d1'], 'FRANCHISE_OWNER'),
    ).rejects.toBeInstanceOf(PromotionNotFoundError);
    await expect(
      service.analytics(networks.id, new Date(), ['d1'], 'KEPALA_DEPOT'),
    ).resolves.toMatchObject({ title: 'Promo jaringan' });
  });

  it('excludes a promotion that has not started yet', async () => {
    await service.create(
      base({ title: 'Scheduled', startsAt: new Date('2099-01-01T00:00:00.000Z') }),
    );
    const active = await service.listActive(new Date('2026-07-12T00:00:00.000Z'));
    expect(active.map((p) => p.title)).not.toContain('Scheduled');
  });
});

interface AnalyticsView {
  promotionId: string;
  title: string;
  voucherCode: string | null;
  totalUses: number;
  usesLast7Days: number;
  totalSavingsIdr: number;
  affectedOrderIds: string[];
  affectedOrderCount: number;
  grossAffectedOrderValueIdr: number | null;
  dailyUses: { day: string; uses: number }[];
  topCustomers: {
    customerId: string;
    customerName: string | null;
    uses: number;
    savingsIdr: number;
  }[];
  orderValueSource: 'ok' | 'unavailable' | 'not_applicable';
}

interface AnalyticsService {
  analytics(
    id: string,
    now?: Date,
    depotIds?: readonly string[],
    viewerRole?: string | null,
  ): Promise<AnalyticsView>;
}

type Value = { orderId: string; totalIdr: number; depotId: string | null };

class FakeOrderValues {
  values: Value[] | null = [];
  calls: string[][] = [];

  async findOrderValues(orderIds: string[]): Promise<Value[] | null> {
    this.calls.push(orderIds);
    return this.values;
  }
}

describe('PromotionService analytics', () => {
  const now = new Date('2026-07-22T12:34:56.000Z');
  let promotions: InMemoryPromotionRepository;
  let vouchers: InMemoryVoucherRepository;
  let orderValues: FakeOrderValues;
  let service: PromotionService & AnalyticsService;
  const PromotionServiceWithAnalytics = PromotionService as unknown as new (
    promotionRepo: PromotionRepository,
    voucherRepo: InMemoryVoucherRepository,
    orderValueSource: FakeOrderValues,
    config: PromoConfigService,
    accountNames?: AccountNameResolver,
  ) => PromotionService & AnalyticsService;

  beforeEach(() => {
    promotions = new InMemoryPromotionRepository();
    vouchers = new InMemoryVoucherRepository();
    orderValues = new FakeOrderValues();
    service = new PromotionServiceWithAnalytics(
      promotions,
      vouchers,
      orderValues,
      promoTestConfig(),
    );
  });

  async function createPromotion(voucherCode: string | null) {
    return service.create(base({ title: 'Promo Air', voucherCode }));
  }

  async function createVoucher(code = 'HEMAT10') {
    return vouchers.create({
      code,
      description: null,
      discountType: 'FIXED' as never,
      value: 10_000,
      minSpend: 0,
      maxDiscount: null,
      validFrom: null,
      validUntil: null,
      usageLimit: null,
      perCustomerLimit: 10,
      budgetCap: null,
    });
  }

  it.each([
    ['has no voucher code', null, false],
    ['links a missing voucher', 'MISSING', false],
    ['links a voucher with no redemptions', 'HEMAT10', true],
  ])(
    'returns real zero analytics and skips order lookup when it %s',
    async (_label, code, seedVoucher) => {
      if (seedVoucher) await createVoucher();
      const promotion = await createPromotion(code);

      const result = await service.analytics(promotion.id, now);

      expect(result).toMatchObject({
        promotionId: promotion.id,
        title: 'Promo Air',
        voucherCode: code,
        totalUses: 0,
        usesLast7Days: 0,
        totalSavingsIdr: 0,
        affectedOrderIds: [],
        affectedOrderCount: 0,
        grossAffectedOrderValueIdr: 0,
        topCustomers: [],
        orderValueSource: 'not_applicable',
      });
      expect(result.dailyUses).toEqual([
        { day: '2026-07-16', uses: 0 },
        { day: '2026-07-17', uses: 0 },
        { day: '2026-07-18', uses: 0 },
        { day: '2026-07-19', uses: 0 },
        { day: '2026-07-20', uses: 0 },
        { day: '2026-07-21', uses: 0 },
        { day: '2026-07-22', uses: 0 },
      ]);
      expect(orderValues.calls).toEqual([]);
    },
  );

  // H-16: the daily strip buckets on the WIB calendar day now. Two of these fixtures sit
  // in the 17:00–23:59 UTC band, which is the NEXT WIB day — 2026-07-15T23:59:59Z is
  // 06:59 WIB on the 16th, and 2026-07-21T23:59:59Z is 06:59 WIB on the 22nd. The old
  // UTC buckets put them a day early, which is exactly the reported-numbers bug.
  it('aggregates all-time usage, WIB buckets, savings, affected orders, and sorted customers', async () => {
    const voucher = await createVoucher();
    const promotion = await createPromotion(voucher.code);
    const redemptions = [
      ['customer-a', '00000000-0000-4000-8000-000000000001', 100, '2026-07-16T00:00:00.000Z'],
      ['customer-b', '00000000-0000-4000-8000-000000000002', 200, '2026-07-21T23:59:59.000Z'],
      ['customer-a', '00000000-0000-4000-8000-000000000003', 300, '2026-07-22T10:00:00.000Z'],
      ['customer-c', '00000000-0000-4000-8000-000000000004', 600, '2026-07-15T23:59:59.000Z'],
      ['customer-b', '00000000-0000-4000-8000-000000000005', 700, '2026-07-22T23:59:59.000Z'],
    ] as const;
    vouchers.redemptions.push(
      ...redemptions.map(([customerId, orderId, discountApplied, createdAt], index) => ({
        id: `redemption-${index}`,
        voucherId: voucher.id,
        voucherCode: voucher.code,
        customerId,
        orderId,
        discountApplied,
        createdAt: new Date(createdAt),
      })),
    );
    orderValues.values = redemptions.map(([, orderId], index) => ({
      orderId,
      totalIdr: (index + 1) * 10_000,
      depotId: null,
    }));
    const orderedOrderIds = [...redemptions]
      .sort((a, b) => new Date(a[3]).getTime() - new Date(b[3]).getTime())
      .map(([, orderId]) => orderId);

    const result = await service.analytics(promotion.id, now);

    expect(result.totalUses).toBe(5);
    expect(result.usesLast7Days).toBe(4);
    expect(result.totalSavingsIdr).toBe(1900);
    expect(result.affectedOrderIds).toEqual(orderedOrderIds);
    expect(result.affectedOrderCount).toBe(5);
    expect(result.grossAffectedOrderValueIdr).toBe(150_000);
    expect(result.orderValueSource).toBe('ok');
    expect(result.dailyUses).toEqual([
      { day: '2026-07-16', uses: 2 },
      { day: '2026-07-17', uses: 0 },
      { day: '2026-07-18', uses: 0 },
      { day: '2026-07-19', uses: 0 },
      { day: '2026-07-20', uses: 0 },
      { day: '2026-07-21', uses: 0 },
      { day: '2026-07-22', uses: 2 },
    ]);
    // No resolver here, so no names: the field is there and null.
    expect(result.topCustomers).toEqual([
      { customerId: 'customer-b', customerName: null, uses: 2, savingsIdr: 900 },
      { customerId: 'customer-a', customerName: null, uses: 2, savingsIdr: 400 },
      { customerId: 'customer-c', customerName: null, uses: 1, savingsIdr: 600 },
    ]);
    expect(orderValues.calls).toEqual([orderedOrderIds]);
  });

  /*
   * PRM-2: a depot-scoped caller sees the voucher's use at ITS depots only — the customer
   * ids, order ids and order value of every other depot stay out of the answer.
   */
  it('computes the card over the caller depots only, and refuses when depots are unknown', async () => {
    const voucher = await createVoucher();
    const promotion = await createPromotion(voucher.code);
    const rows = [
      ['customer-a', 'order-1', 100, 'd1'],
      ['customer-b', 'order-2', 200, 'd2'],
      ['customer-c', 'order-3', 300, null],
    ] as const;
    vouchers.redemptions.push(
      ...rows.map(([customerId, orderId, discountApplied], index) => ({
        id: `redemption-${index}`,
        voucherId: voucher.id,
        voucherCode: voucher.code,
        customerId,
        orderId,
        discountApplied,
        createdAt: new Date(now.getTime() - index * 1000),
      })),
    );
    orderValues.values = rows.map(([, orderId, , depotId]) => ({
      orderId,
      totalIdr: 50_000,
      depotId,
    }));

    const mine = await service.analytics(promotion.id, now, ['d1']);
    expect(mine).toMatchObject({
      totalUses: 1,
      totalSavingsIdr: 100,
      affectedOrderIds: ['order-1'],
      grossAffectedOrderValueIdr: 50_000,
      orderValueSource: 'ok',
    });
    expect(mine.topCustomers.map((c) => c.customerId)).toEqual(['customer-a']);

    expect((await service.analytics(promotion.id, now, ['d9'])).totalUses).toBe(0);
    expect((await service.analytics(promotion.id, now)).totalUses).toBe(3);

    orderValues.values = null;
    await expect(service.analytics(promotion.id, now, ['d1'])).rejects.toThrow(
      'analitik promo ditahan',
    );
  });

  it('returns unavailable gross value when the order source fails open', async () => {
    const voucher = await createVoucher();
    const promotion = await createPromotion(voucher.code);
    vouchers.redemptions.push({
      id: 'redemption-1',
      voucherId: voucher.id,
      voucherCode: voucher.code,
      customerId: 'customer-a',
      orderId: '00000000-0000-4000-8000-000000000001',
      discountApplied: 1000,
      createdAt: now,
    });
    orderValues.values = null;

    const result = await service.analytics(promotion.id, now);

    expect(result.grossAffectedOrderValueIdr).toBeNull();
    expect(result.orderValueSource).toBe('unavailable');
  });

  describe('names of the top customers', () => {
    const budi = '3f2a9c1e-0000-4000-8000-00000000000a';
    const sari = '3f2a9c1e-0000-4000-8000-00000000000b';

    /** Budi redeemed twice (500 saved), Sari once (200 saved), so Budi is first. */
    async function seedRedemptions(customerIds: [string, string] = [budi, sari]) {
      const voucher = await createVoucher();
      const promotion = await createPromotion(voucher.code);
      const rows: [string, string, number][] = [
        [customerIds[0], '00000000-0000-4000-8000-000000000001', 300],
        [customerIds[0], '00000000-0000-4000-8000-000000000002', 200],
        [customerIds[1], '00000000-0000-4000-8000-000000000003', 200],
      ];
      vouchers.redemptions.push(
        ...rows.map(([customerId, orderId, discountApplied], index) => ({
          id: `redemption-${index}`,
          voucherId: voucher.id,
          voucherCode: voucher.code,
          customerId,
          orderId,
          discountApplied,
          createdAt: now,
        })),
      );
      orderValues.values = rows.map(([, orderId]) => ({ orderId, totalIdr: 20_000, depotId: null }));
      return promotion;
    }

    function withNames(resolver: jest.Mock): PromotionService & AnalyticsService {
      return new PromotionServiceWithAnalytics(
        promotions,
        vouchers,
        orderValues,
        promoTestConfig(),
        resolver,
      );
    }

    it.each(['MARKETING', 'HEAD_OFFICE', 'MANAGER', 'SUPER_ADMIN'])(
      'names the customers for %s, with one lookup',
      async (role) => {
        const promotion = await seedRedemptions();
        const resolver = jest.fn().mockResolvedValue(
          new Map([
            [budi, 'Budi Fiktif'],
            [sari, '0812****0000'],
          ]),
        );

        const result = await withNames(resolver).analytics(promotion.id, now, undefined, role);

        expect(result.topCustomers.map((c) => [c.customerId, c.customerName])).toEqual([
          [budi, 'Budi Fiktif'],
          [sari, '0812****0000'],
        ]);
        expect(resolver).toHaveBeenCalledTimes(1);
        expect(resolver.mock.calls[0][0]).toEqual([budi, sari]);
      },
    );

    it('leaves the name null for a customer auth-service does not know', async () => {
      const promotion = await seedRedemptions();
      const resolver = jest.fn().mockResolvedValue(new Map([[budi, 'Budi Fiktif']]));

      const result = await withNames(resolver).analytics(promotion.id, now, undefined, 'MARKETING');

      expect(result.topCustomers.map((c) => c.customerName)).toEqual(['Budi Fiktif', null]);
    });

    it.each(['FINANCE', 'KEPALA_DEPOT', undefined, null])(
      'gives a role barred from customer identity (%s) no names and asks nobody',
      async (role) => {
        const promotion = await seedRedemptions();
        const resolver = jest.fn().mockResolvedValue(new Map([[budi, 'Budi Fiktif']]));

        const result = await withNames(resolver).analytics(promotion.id, now, undefined, role);

        expect(result.topCustomers.map((c) => c.customerName)).toEqual([null, null]);
        expect(resolver).not.toHaveBeenCalled();
        // The money figures are the same as for anyone else.
        expect(result).toMatchObject({ totalUses: 3, totalSavingsIdr: 700 });
      },
    );

    it('still answers, with null names, when auth-service fails', async () => {
      const promotion = await seedRedemptions();
      const resolver = jest.fn().mockRejectedValue(new Error('auth-service is down'));

      const result = await withNames(resolver).analytics(promotion.id, now, undefined, 'MARKETING');

      expect(result.topCustomers.map((c) => c.customerName)).toEqual([null, null]);
      expect(result.totalUses).toBe(3);
    });

    it('never sends a value that is not an account id to auth-service', async () => {
      const promotion = await seedRedemptions(['customer-a', 'customer-b']);
      const resolver = jest.fn().mockResolvedValue(new Map());

      const result = await withNames(resolver).analytics(promotion.id, now, undefined, 'MARKETING');

      expect(resolver).not.toHaveBeenCalled();
      expect(result.topCustomers.map((c) => c.customerName)).toEqual([null, null]);
    });
  });
});
