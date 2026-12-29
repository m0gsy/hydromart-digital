import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { PromotionPrismaRepository } from '../../src/infrastructure/prisma/promotion.prisma.repository';
import { VoucherPrismaRepository } from '../../src/infrastructure/prisma/voucher.prisma.repository';
import { PromoRulePrismaRepository } from '../../src/infrastructure/prisma/promo-rule.prisma.repository';
import { DiscountType } from '../../src/domain/voucher';
import {
  DuplicateVoucherCodeError,
  PromoRuleInUseError,
  VoucherNotFoundError,
} from '../../src/domain/errors';

describe('PromoRulePrismaRepository', () => {
  const model = {
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    findMany: jest.fn(),
  };
  const promoApplication = {
    createMany: jest.fn(),
    count: jest.fn(),
    findMany: jest.fn(),
    updateMany: jest.fn(),
  };
  const $transaction: jest.Mock<Promise<unknown>, [(tx: unknown) => unknown]> = jest.fn((fn) =>
    Promise.resolve(fn({ promoApplication })),
  );
  const $queryRaw = jest.fn();
  const prisma = {
    promoRule: model,
    promoApplication,
    $transaction,
    $queryRaw,
  } as unknown as PrismaService;
  const repo = new PromoRulePrismaRepository(prisma);
  const row = { id: 'rule-1', name: 'Jumat Berkah', depotId: null, active: true };

  beforeEach(() => jest.clearAllMocks());

  it('findById returns the row', async () => {
    model.findUnique.mockResolvedValue(row);
    expect(await repo.findById('rule-1')).toBe(row);
    expect(model.findUnique).toHaveBeenCalledWith({ where: { id: 'rule-1' } });
  });

  it('findById returns null when absent', async () => {
    model.findUnique.mockResolvedValue(null);
    expect(await repo.findById('nope')).toBeNull();
  });

  it('create passes data through', async () => {
    model.create.mockResolvedValue(row);
    const data = { name: 'Jumat Berkah' } as never;
    expect(await repo.create(data)).toBe(row);
    expect(model.create).toHaveBeenCalledWith({ data });
  });

  it('update targets the id with the patch', async () => {
    model.update.mockResolvedValue(row);
    const data = { name: 'Baru' } as never;
    expect(await repo.update('rule-1', data)).toBe(row);
    expect(model.update).toHaveBeenCalledWith({ where: { id: 'rule-1' }, data });
  });

  it('delete removes by id and resolves void', async () => {
    model.delete.mockResolvedValue(row);
    expect(await repo.delete('rule-1')).toBeUndefined();
    expect(model.delete).toHaveBeenCalledWith({ where: { id: 'rule-1' } });
  });

  // Fix 5: PromoApplication.promoRule is onDelete: Restrict, so deleting a rule that has
  // fired at least once throws Postgres FK violation P2003 — translate it to a clean 409
  // here, at the repository boundary, same discipline as recordApplications' P2002 handling.
  it('delete throws PromoRuleInUseError on a P2003 FK violation', async () => {
    model.delete.mockRejectedValueOnce(Object.assign(new Error('FK violation'), { code: 'P2003' }));
    await expect(repo.delete('rule-1')).rejects.toThrow(PromoRuleInUseError);
  });

  it('delete rethrows a non-P2003 error unchanged', async () => {
    const boom = new Error('boom');
    model.delete.mockRejectedValueOnce(boom);
    await expect(repo.delete('rule-1')).rejects.toBe(boom);
  });

  it('usageByRule returns nothing without touching the audit table when no rule is visible', async () => {
    model.findMany.mockResolvedValue([]);
    expect(await repo.usageByRule(['depot-a'])).toEqual([]);
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it('usageByRule maps bigint counts to numbers, scoped to the visible rules', async () => {
    model.findMany.mockResolvedValue([{ id: 'r1' }, { id: 'r2' }]);
    const at = new Date('2026-10-08T00:00:00Z');
    $queryRaw.mockResolvedValue([
      { promoRuleId: 'r1', orders: BigInt(3), discount: BigInt(4500), lastAppliedAt: at },
    ]);
    expect(await repo.usageByRule(['depot-a'])).toEqual([
      { promoRuleId: 'r1', orders: 3, totalDiscount: 4500, lastAppliedAt: at },
    ]);
    expect(model.findMany).toHaveBeenCalledWith({
      where: { OR: [{ depotId: null }, { depotId: { in: ['depot-a'] } }] },
      select: { id: true },
    });
  });

  // PLP-02: a promotion given on an order that was then voided/cancelled is not a cost. The
  // audit rows stay (they are the record) but are stamped released, and every aggregate skips them.
  it('usageByRule and recentOrdersByRule ignore released applications', async () => {
    model.findMany.mockResolvedValue([{ id: 'r1' }]);
    $queryRaw.mockResolvedValue([]);
    await repo.usageByRule(['depot-a']);
    const usage = ($queryRaw.mock.calls.at(-1)![0] as { sql: string }).sql.replace(/\s+/g, ' ');
    expect(usage).toContain('"releasedAt" IS NULL');
    await repo.recentOrdersByRule(['depot-a'], 10);
    const recent = ($queryRaw.mock.calls.at(-1)![0] as { sql: string }).sql.replace(/\s+/g, ' ');
    expect(recent).toContain('"releasedAt" IS NULL');
  });

  it('applicationsInWindow (the PROMO_COST report) skips released applications', async () => {
    promoApplication.findMany.mockResolvedValue([]);
    await repo.applicationsInWindow(new Date('2026-10-25'), new Date('2026-10-26'), 5);
    expect(promoApplication.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { createdAt: { gte: new Date('2026-10-25'), lt: new Date('2026-10-26') }, releasedAt: null },
      }),
    );
  });

  it('releaseApplications stamps every still-open row of the order once, and answers how many', async () => {
    promoApplication.updateMany.mockResolvedValue({ count: 2 });
    const at = new Date('2026-11-09T01:00:00Z');
    await expect(repo.releaseApplications('o-1', at)).resolves.toBe(2);
    expect(promoApplication.updateMany).toHaveBeenCalledWith({
      where: { orderId: 'o-1', releasedAt: null },
      data: { releasedAt: at },
    });
  });

  it('recentOrdersByRule reads nothing when no rule is visible', async () => {
    model.findMany.mockResolvedValue([]);
    expect(await repo.recentOrdersByRule(['depot-a'], 300)).toEqual([]);
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it('recentOrdersByRule counts an order once per rule and bounds each rule to its newest orders', async () => {
    model.findMany.mockResolvedValue([{ id: 'r1' }, { id: 'r2' }]);
    $queryRaw.mockResolvedValue([{ promoRuleId: 'r1', orderId: 'o1', discount: BigInt(3000) }]);
    expect(await repo.recentOrdersByRule(['depot-a'], 300)).toEqual([
      { promoRuleId: 'r1', orderId: 'o1', discount: 3000 },
    ]);
    const q = $queryRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
    const text = q.sql.replace(/\s+/g, ' ');
    expect(text).toContain('GROUP BY a."promoRuleId", a."orderId"');
    expect(text).toContain('PARTITION BY "promoRuleId" ORDER BY "at" DESC');
    expect(text).toContain('"rn" <=');
    expect(q.values).toEqual(expect.arrayContaining(['r1', 'r2', 300]));
  });

  it('applicationsInWindow reads the audit rows of [from, to) oldest first, with the rule name', async () => {
    promoApplication.findMany.mockResolvedValue([
      { promoRuleId: 'r1', orderId: 'o1', discountValue: 1500, promoRule: { name: 'Jumat Berkah' } },
    ]);
    const from = new Date('2026-10-25T17:00:00Z');
    const to = new Date('2026-10-26T17:00:00Z');
    expect(await repo.applicationsInWindow(from, to, 21)).toEqual([
      { promoRuleId: 'r1', ruleName: 'Jumat Berkah', orderId: 'o1', discount: 1500 },
    ]);
    expect(promoApplication.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { createdAt: { gte: from, lt: to }, releasedAt: null },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 21,
      }),
    );
  });

  it('findAll with no depotIds sees every rule (unscoped caller)', async () => {
    model.findMany.mockResolvedValue([row]);
    expect(await repo.findAll()).toEqual([row]);
    expect(model.findMany).toHaveBeenCalledWith({
      where: {},
      orderBy: [{ createdAt: 'desc' }],
    });
  });

  it('findAll with depotIds sees network-wide OR that depot', async () => {
    model.findMany.mockResolvedValue([row]);
    expect(await repo.findAll(['depot-a'])).toEqual([row]);
    expect(model.findMany).toHaveBeenCalledWith({
      where: { OR: [{ depotId: null }, { depotId: { in: ['depot-a'] } }] },
      orderBy: [{ createdAt: 'desc' }],
    });
  });

  it('findActiveCandidates applies the active + live-at + depot-visible filter', async () => {
    model.findMany.mockResolvedValue([row]);
    const now = new Date('2026-10-02T00:00:00Z');
    expect(await repo.findActiveCandidates(['depot-a'], now)).toEqual([row]);
    expect(model.findMany).toHaveBeenCalledWith({
      where: {
        active: true,
        OR: [{ depotId: null }, { depotId: { in: ['depot-a'] } }],
        AND: [
          { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
          { OR: [{ validUntil: null }, { validUntil: { gte: now } }] },
        ],
      },
    });
  });

  // Fix 3: an empty depotIds array (a network-wide-only quote) must resolve to the
  // depotId-IS-NULL case only — `in: []` matches nothing, so the OR collapses correctly.
  it('findActiveCandidates with an empty depotIds array sees only network-wide rules', async () => {
    model.findMany.mockResolvedValue([]);
    const now = new Date('2026-10-02T00:00:00Z');
    await repo.findActiveCandidates([], now);
    expect(model.findMany).toHaveBeenCalledWith({
      where: {
        active: true,
        OR: [{ depotId: null }, { depotId: { in: [] } }],
        AND: [
          { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
          { OR: [{ validUntil: null }, { validUntil: { gte: now } }] },
        ],
      },
    });
  });

  it('findActiveCandidates with undefined depotIds applies no depot filter', async () => {
    model.findMany.mockResolvedValue([row]);
    const now = new Date('2026-10-02T00:00:00Z');
    await repo.findActiveCandidates(undefined, now);
    expect(model.findMany).toHaveBeenCalledWith({
      where: {
        active: true,
        AND: [
          { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
          { OR: [{ validUntil: null }, { validUntil: { gte: now } }] },
        ],
      },
    });
  });

  it('recordApplications writes every row in one createMany, inside a transaction', async () => {
    promoApplication.createMany.mockResolvedValue({ count: 1 });
    const rows = [{ promoRuleId: 'rule-1', productId: 'p-1', discountValue: 1000 }];
    await repo.recordApplications('o-1', rows);
    expect(promoApplication.createMany).toHaveBeenCalledWith({
      data: [{ orderId: 'o-1', promoRuleId: 'rule-1', productId: 'p-1', discountValue: 1000 }],
    });
  });

  // I-1b: a P2002 is only safe to swallow once read back confirms rows for THIS order
  // actually exist — otherwise it means something other than "a concurrent/retried call for
  // this order already won" (e.g. a different order's row colliding some other way).
  it('recordApplications swallows a P2002 once a read-back confirms this order already has rows', async () => {
    $transaction.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    promoApplication.count.mockResolvedValue(1);
    await expect(
      repo.recordApplications('o-1', [
        { promoRuleId: 'rule-1', productId: null, discountValue: 1000 },
      ]),
    ).resolves.toBeUndefined();
    expect(promoApplication.count).toHaveBeenCalledWith({ where: { orderId: 'o-1' } });
  });

  it('recordApplications rethrows a P2002 when the read-back finds nothing for this order', async () => {
    const dup = Object.assign(new Error('dup'), { code: 'P2002' });
    $transaction.mockRejectedValueOnce(dup);
    promoApplication.count.mockResolvedValue(0);
    await expect(
      repo.recordApplications('o-1', [
        { promoRuleId: 'rule-1', productId: null, discountValue: 1000 },
      ]),
    ).rejects.toBe(dup);
  });

  it('recordApplications rethrows a non-P2002 error', async () => {
    const boom = new Error('boom');
    $transaction.mockRejectedValueOnce(boom);
    await expect(
      repo.recordApplications('o-1', [
        { promoRuleId: 'rule-1', productId: null, discountValue: 1000 },
      ]),
    ).rejects.toBe(boom);
  });

  it('hasApplicationFor is true when at least one application exists', async () => {
    promoApplication.count.mockResolvedValue(1);
    expect(await repo.hasApplicationFor('o-1')).toBe(true);
    expect(promoApplication.count).toHaveBeenCalledWith({ where: { orderId: 'o-1' } });
  });

  it('hasApplicationFor is false when none exist', async () => {
    promoApplication.count.mockResolvedValue(0);
    expect(await repo.hasApplicationFor('o-2')).toBe(false);
  });
});

describe('PromotionPrismaRepository', () => {
  const model = {
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    findMany: jest.fn(),
  };
  const prisma = { promotion: model } as unknown as PrismaService;
  const repo = new PromotionPrismaRepository(prisma);
  const row = { id: 'promo-1', title: 'Diskon', active: true };
  const ORDER_BY = [{ sortOrder: 'asc' }, { createdAt: 'desc' }];

  beforeEach(() => jest.clearAllMocks());

  it('findById returns the row', async () => {
    model.findUnique.mockResolvedValue(row);
    expect(await repo.findById('promo-1')).toBe(row);
    expect(model.findUnique).toHaveBeenCalledWith({ where: { id: 'promo-1' } });
  });

  it('findById returns null when absent', async () => {
    model.findUnique.mockResolvedValue(null);
    expect(await repo.findById('nope')).toBeNull();
  });

  it('create passes data through', async () => {
    model.create.mockResolvedValue(row);
    const data = { title: 'Diskon', active: true } as never;
    expect(await repo.create(data)).toBe(row);
    expect(model.create).toHaveBeenCalledWith({ data });
  });

  it('update targets the id with the patch', async () => {
    model.update.mockResolvedValue(row);
    const data = { title: 'Baru' } as never;
    expect(await repo.update('promo-1', data)).toBe(row);
    expect(model.update).toHaveBeenCalledWith({ where: { id: 'promo-1' }, data });
  });

  it('delete removes by id and resolves void', async () => {
    model.delete.mockResolvedValue(row);
    expect(await repo.delete('promo-1')).toBeUndefined();
    expect(model.delete).toHaveBeenCalledWith({ where: { id: 'promo-1' } });
  });

  it('findAll orders by sortOrder then createdAt', async () => {
    model.findMany.mockResolvedValue([row]);
    expect(await repo.findAll()).toEqual([row]);
    expect(model.findMany).toHaveBeenCalledWith({ orderBy: ORDER_BY });
    // A franchise owner's list: the banners of their own depots, and no other.
    await repo.findAll(['d1']);
    expect(model.findMany).toHaveBeenLastCalledWith({ where: { depotId: { in: ['d1'] } }, orderBy: ORDER_BY });
  });

  it('findActive applies the live-at filter', async () => {
    model.findMany.mockResolvedValue([row]);
    const now = new Date('2026-07-19T00:00:00Z');
    expect(await repo.findActive(now)).toEqual([row]);
    expect(model.findMany).toHaveBeenCalledWith({
      where: {
        active: true,
        depotId: null,
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
        ],
      },
      orderBy: ORDER_BY,
    });
    // With a depot named, its own banners join every depot's.
    await repo.findActive(now, 'd1');
    const { where } = model.findMany.mock.calls.at(-1)![0];
    expect(where).toMatchObject({ active: true, OR: [{ depotId: null }, { depotId: 'd1' }] });
    expect(where.AND).toHaveLength(2);
  });
});

describe('VoucherPrismaRepository', () => {
  const voucher = {
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
  };
  const voucherRedemption = {
    count: jest.fn(),
    aggregate: jest.fn(),
    groupBy: jest.fn(),
    findMany: jest.fn(),
    findUnique: jest.fn(),
    create: jest.fn(),
  };
  const voucherGrant = {
    findUnique: jest.fn(),
    create: jest.fn(),
    createMany: jest.fn(),
    findMany: jest.fn(),
    updateMany: jest.fn(),
  };
  const $transaction = jest.fn();
  const $queryRaw = jest.fn();
  const prisma = {
    voucher,
    voucherRedemption,
    voucherGrant,
    $transaction,
    $queryRaw,
  } as unknown as PrismaService;
  const repo = new VoucherPrismaRepository(prisma);

  it('redemptionsInWindow reads only spent redemptions of [from, to), bounded', async () => {
    const rows = [{ voucherId: 'v1', voucherCode: 'HEMAT10', orderId: 'o1', discountApplied: 10000 }];
    voucherRedemption.findMany.mockResolvedValue(rows);
    const from = new Date('2026-10-25T17:00:00Z');
    const to = new Date('2026-10-26T17:00:00Z');
    expect(await repo.redemptionsInWindow(from, to, 21)).toBe(rows);
    expect(voucherRedemption.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { releasedAt: null, createdAt: { gte: from, lt: to } },
        take: 21,
      }),
    );
  });

  const voucherRow = () => ({
    id: 'v-1',
    code: 'HEMAT10',
    description: null,
    discountType: 'PERCENTAGE',
    value: 10,
    minSpend: 0,
    maxDiscount: null,
    validFrom: null,
    validUntil: null,
    usageLimit: null,
    perCustomerLimit: 1,
    budgetCap: null,
    usedCount: 0,
    active: true,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
  });

  beforeEach(() => jest.clearAllMocks());

  it('findById maps the row and casts the discountType', async () => {
    voucher.findUnique.mockResolvedValue(voucherRow());
    const rec = await repo.findById('v-1');
    expect(rec?.discountType).toBe(DiscountType.PERCENTAGE);
    expect(voucher.findUnique).toHaveBeenCalledWith({ where: { id: 'v-1' } });
  });

  it('findById returns null when absent', async () => {
    voucher.findUnique.mockResolvedValue(null);
    expect(await repo.findById('nope')).toBeNull();
  });

  it('findByCode looks up by code', async () => {
    voucher.findUnique.mockResolvedValue(voucherRow());
    const rec = await repo.findByCode('HEMAT10');
    expect(rec?.code).toBe('HEMAT10');
    expect(voucher.findUnique).toHaveBeenCalledWith({ where: { code: 'HEMAT10' } });
  });

  it('findByCode returns null when absent', async () => {
    voucher.findUnique.mockResolvedValue(null);
    expect(await repo.findByCode('nope')).toBeNull();
  });

  it('create writes the generated enum and maps back', async () => {
    voucher.create.mockResolvedValue(voucherRow());
    const rec = await repo.create({
      code: 'HEMAT10',
      discountType: DiscountType.PERCENTAGE,
      value: 10,
    } as never);
    expect(rec.discountType).toBe(DiscountType.PERCENTAGE);
    expect(voucher.create).toHaveBeenCalledWith({
      data: { code: 'HEMAT10', discountType: 'PERCENTAGE', value: 10 },
    });
  });

  it('create answers a lost unique-code race with the duplicate-code error, not a 500', async () => {
    voucher.create.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
    await expect(
      repo.create({ code: 'HEMAT10', discountType: DiscountType.PERCENTAGE, value: 10 } as never),
    ).rejects.toBeInstanceOf(DuplicateVoucherCodeError);
  });

  it('create lets an unexpected failure through', async () => {
    voucher.create.mockRejectedValue(new Error('db down'));
    await expect(
      repo.create({ code: 'HEMAT10', discountType: DiscountType.PERCENTAGE, value: 10 } as never),
    ).rejects.toThrow('db down');
  });

  it('update maps the patch and result', async () => {
    voucher.update.mockResolvedValue(voucherRow());
    const rec = await repo.update('v-1', { value: 20 } as never);
    expect(rec.value).toBe(10);
    expect(voucher.update).toHaveBeenCalledWith({
      where: { id: 'v-1' },
      data: { value: 20, discountType: undefined },
    });
  });

  it('search paginates and returns items + total (activeOnly)', async () => {
    $transaction.mockResolvedValue([[voucherRow()], 1]);
    const res = await repo.search(2, 5, true);
    expect(res.total).toBe(1);
    expect(res.items[0].discountType).toBe(DiscountType.PERCENTAGE);
    expect(voucher.findMany).toHaveBeenCalledWith({
      where: { active: true },
      orderBy: { createdAt: 'desc' },
      skip: 5,
      take: 5,
    });
    expect(voucher.count).toHaveBeenCalledWith({ where: { active: true } });
  });

  it('search with activeOnly false uses an empty where', async () => {
    $transaction.mockResolvedValue([[], 0]);
    const res = await repo.search(1, 10, false);
    expect(res).toEqual({ items: [], total: 0 });
    expect(voucher.findMany).toHaveBeenCalledWith({
      where: {},
      orderBy: { createdAt: 'desc' },
      skip: 0,
      take: 10,
    });
  });

  // Audit S-14: every analytics number comes back aggregated. The console used to read a
  // voucher's whole redemption history and make five passes over it here.
  it('aggregates redemptions in SQL', async () => {
    voucherRedemption.aggregate.mockResolvedValue({
      _count: { _all: 5 },
      _sum: { discountApplied: 1900 },
    });
    voucherRedemption.count.mockResolvedValue(4);
    voucherRedemption.groupBy.mockResolvedValue([
      { customerId: 'c-1', _count: { _all: 2 }, _sum: { discountApplied: 900 } },
      { customerId: 'c-2', _count: { _all: 1 }, _sum: { discountApplied: null } },
    ]);
    $queryRaw
      .mockResolvedValueOnce([{ day: '2026-07-16', uses: 1n }])
      .mockResolvedValueOnce([{ orderId: 'o-1' }, { orderId: 'o-2' }]);

    const from = new Date('2026-07-16T00:00:00Z');
    const to = new Date('2026-07-23T00:00:00Z');
    const out = await repo.redemptionAnalytics('v-1', from, to, 10, 'Asia/Jakarta');

    expect(out).toEqual({
      totalUses: 5,
      totalSavingsIdr: 1900,
      usesInWindow: 4,
      dailyUses: [{ day: '2026-07-16', uses: 1 }],
      // A group with no sum reads as 0, never NaN.
      topCustomers: [
        { customerId: 'c-1', uses: 2, savingsIdr: 900 },
        { customerId: 'c-2', uses: 1, savingsIdr: 0 },
      ],
      orderIds: ['o-1', 'o-2'],
    });
    expect(voucherRedemption.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ _count: { customerId: 'desc' } }, { _sum: { discountApplied: 'desc' } }],
        take: 10,
      }),
    );
    // H-16: the day labels must be cut in the business zone. On UTC every redemption
    // before 07:00 WIB lands on the previous bar — and the caller labels its buckets
    // with local day keys, so a UTC label matches none of them and the chart reads zero.
    //
    // C2: and it takes TWO hops. `createdAt` is a naive timestamp holding UTC, so a single
    // `AT TIME ZONE 'Asia/Jakarta'` reads the stored value as though it were already local
    // and converts it the WRONG WAY — a 7-hour error in the opposite direction from the
    // one this assertion was written to catch. Label it UTC first, then read it locally.
    const dailySql = $queryRaw.mock.calls[0][0];
    expect(dailySql.strings.join('')).toContain(`AT TIME ZONE 'UTC' AT TIME ZONE `);
    expect(dailySql.values).toContain('Asia/Jakarta');
  });

  // PLP-03: every other counter in this repository filters `releasedAt: null` (PRM-8), but the
  // analytics read did not, so a redemption handed back by a voided order was still counted as a
  // use and as savings in the voucher console.
  it('PLP-03: analytics ignore redemptions that a voided order released', async () => {
    voucherRedemption.aggregate.mockResolvedValue({
      _count: { _all: 0 },
      _sum: { discountApplied: null },
    });
    voucherRedemption.count.mockResolvedValue(0);
    voucherRedemption.groupBy.mockResolvedValue([]);
    $queryRaw.mockResolvedValue([]);
    voucherRedemption.aggregate.mockClear();
    voucherRedemption.count.mockClear();
    voucherRedemption.groupBy.mockClear();
    $queryRaw.mockClear();

    await repo.redemptionAnalytics('v-1', new Date(0), new Date(1), 5, 'Asia/Jakarta');

    expect(voucherRedemption.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ releasedAt: null }) }),
    );
    expect(voucherRedemption.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ releasedAt: null }),
    });
    expect(voucherRedemption.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ releasedAt: null }) }),
    );
    for (const [sql] of $queryRaw.mock.calls) {
      expect(sql.strings.join('')).toContain('"releasedAt" IS NULL');
    }
  });

  it('reports zero savings when nothing was ever redeemed', async () => {
    voucherRedemption.aggregate.mockResolvedValue({
      _count: { _all: 0 },
      _sum: { discountApplied: null },
    });
    voucherRedemption.count.mockResolvedValue(0);
    voucherRedemption.groupBy.mockResolvedValue([]);
    $queryRaw.mockResolvedValue([]);
    const out = await repo.redemptionAnalytics('v-1', new Date(0), new Date(1), 5, 'Asia/Jakarta');
    expect(out).toMatchObject({ totalUses: 0, totalSavingsIdr: 0, orderIds: [] });
  });

  it('countRedemptions scopes by voucher and optionally customer', async () => {
    voucherRedemption.count.mockResolvedValue(3);
    expect(await repo.countRedemptions('v-1', 'c-1')).toBe(3);
    // PRM-8: a redemption a voided order handed back is not one anybody spent.
    expect(voucherRedemption.count).toHaveBeenCalledWith({
      where: { voucherId: 'v-1', releasedAt: null, customerId: 'c-1' },
    });
    await repo.countRedemptions('v-1');
    expect(voucherRedemption.count).toHaveBeenLastCalledWith({
      where: { voucherId: 'v-1', releasedAt: null },
    });
  });

  it('loads all authoritative redemption rows for one linked voucher in one query', async () => {
    const rows = [
      {
        id: 'r-1',
        voucherId: 'v-1',
        voucherCode: 'HEMAT10',
        customerId: 'c-1',
        orderId: 'o-1',
        discountApplied: 1000,
        createdAt: new Date('2026-07-22T00:00:00Z'),
      },
    ];
    voucherRedemption.findMany.mockResolvedValue(rows);

    const result = await (
      repo as unknown as { findRedemptionsFor(voucherId: string): Promise<typeof rows> }
    ).findRedemptionsFor('v-1');

    expect(result).toEqual(rows);
    expect(voucherRedemption.findMany).toHaveBeenCalledWith({
      where: { voucherId: 'v-1' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  });

  it('sumRedemptionsFor returns the aggregate sum, 0 when null', async () => {
    voucherRedemption.aggregate.mockResolvedValue({ _sum: { discountApplied: 5000 } });
    expect(await repo.sumRedemptionsFor('v-1')).toBe(5000);
    voucherRedemption.aggregate.mockResolvedValue({ _sum: { discountApplied: null } });
    expect(await repo.sumRedemptionsFor('v-1')).toBe(0);
  });

  it('sumRedemptionsByVoucher maps groups, 0 when null', async () => {
    voucherRedemption.groupBy.mockResolvedValue([
      { voucherId: 'v-1', _sum: { discountApplied: 700 } },
      { voucherId: 'v-2', _sum: { discountApplied: null } },
    ]);
    expect(await repo.sumRedemptionsByVoucher()).toEqual([
      { voucherId: 'v-1', burned: 700 },
      { voucherId: 'v-2', burned: 0 },
    ]);
  });

  it('search narrows to the depots asked for plus the network-wide vouchers', async () => {
    $transaction.mockResolvedValue([[], 0]);
    await repo.search(1, 20, false, ['depot-a']);
    const scope = { OR: [{ depotId: { in: ['depot-a'] } }, { depotId: null }] };
    expect(voucher.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { AND: [scope] } }),
    );
    // Combined with the active-only filter, never replacing it.
    await repo.search(1, 20, true, ['depot-a']);
    expect(voucher.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { active: true, AND: [scope] } }),
    );
    // No scope is still every voucher — head office reads the same list.
    await repo.search(1, 20, false);
    expect(voucher.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: {} }));
  });

  /*
   * The HQ list read page one and dropped inactive rows in the browser: a draft vanished and a
   * code past the 50th was unreachable. Status and text search are the server's now, applied
   * before the page is cut and counted in the total.
   */
  it('search filters by status and by part of the code or description, inside the scope', async () => {
    $transaction.mockResolvedValue([[], 0]);
    await repo.search(1, 20, false, ['depot-a'], { active: false, q: ' hemat ' });
    expect(voucher.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          active: false,
          AND: [
            { OR: [{ depotId: { in: ['depot-a'] } }, { depotId: null }] },
            {
              OR: [
                { code: { contains: 'hemat', mode: 'insensitive' } },
                { description: { contains: 'hemat', mode: 'insensitive' } },
              ],
            },
          ],
        },
      }),
    );
    expect(voucher.count).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ active: false }) }),
    );
    // A blank search is no search.
    await repo.search(1, 20, false, undefined, { q: '   ' });
    expect(voucher.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: {} }));
  });

  it('sumRedemptionsByVoucher narrows to the vouchers of the depots asked for', async () => {
    voucherRedemption.groupBy.mockResolvedValue([]);
    await repo.sumRedemptionsByVoucher(['depot-a', 'depot-b']);
    expect(voucherRedemption.groupBy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { releasedAt: null, voucher: { depotId: { in: ['depot-a', 'depot-b'] } } },
      }),
    );
    // No scope is still every voucher — head office reads the same summary.
    await repo.sumRedemptionsByVoucher();
    expect(voucherRedemption.groupBy).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { releasedAt: null } }),
    );
    // An empty set is a caller with no depots: it matches no voucher, never every one.
    await repo.sumRedemptionsByVoucher([]);
    expect(voucherRedemption.groupBy).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { releasedAt: null, voucher: { depotId: { in: [] } } } }),
    );
  });

  it('listForCustomer tallies redemptions in memory and marks the granted ones', async () => {
    $transaction.mockResolvedValue([
      [voucherRow(), { ...voucherRow(), id: 'v-2' }],
      [{ voucherId: 'v-1' }, { voucherId: 'v-1' }],
      // PRM-4: the wallet query asks which of these were granted to this customer.
      [{ voucherId: 'v-2' }],
    ]);
    const res = await repo.listForCustomer('c-1');
    expect(res).toEqual([
      { voucher: expect.objectContaining({ id: 'v-1' }), customerRedemptions: 2, granted: false },
      { voucher: expect.objectContaining({ id: 'v-2' }), customerRedemptions: 0, granted: true },
    ]);
  });

  it('findRedemptionByOrder maps or returns null', async () => {
    const red = { id: 'r-1', orderId: 'o-1' };
    voucherRedemption.findUnique.mockResolvedValue(red);
    expect(await repo.findRedemptionByOrder('o-1')).toEqual(red);
    expect(voucherRedemption.findUnique).toHaveBeenCalledWith({ where: { orderId: 'o-1' } });
    voucherRedemption.findUnique.mockResolvedValue(null);
    expect(await repo.findRedemptionByOrder('o-2')).toBeNull();
  });

  /*
   * The lock serializes redemptions of one VOUCHER. It says nothing about one ORDER.
   *
   * `redeem` checks `findRedemptionByOrder` first, and that check is not the guard: a
   * retried checkout has both attempts read "not redeemed", both queue on the voucher
   * lock, and the second meet `@@unique([orderId])`. The rollback was already right —
   * nothing is double-burned. The answer was not: a raw P2002 is a 500 on a checkout that
   * succeeded, and the service says the right thing one line earlier for the same case
   * found one moment sooner.
   */
  it('answers a retried checkout with the redemption it already made', async () => {
    const red = { id: 'r-1', voucherId: 'v-1', orderId: 'o-1', discountApplied: 1000 };
    $transaction.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    voucherRedemption.findUnique.mockResolvedValue(red);

    const out = await repo.redeemAtomic(
      { voucherId: 'v-1', voucherCode: 'HEMAT10', customerId: 'c-1', orderId: 'o-1' },
      () => 1000,
    );

    expect(out.id).toBe('r-1');
    expect(voucherRedemption.findUnique).toHaveBeenCalledWith({ where: { orderId: 'o-1' } });
  });

  // A P2002 with nothing to read back is a DIFFERENT unique index, and reporting it as a
  // successful redemption would hand out a discount that was never recorded.
  it('rethrows a P2002 that is not this order', async () => {
    const dup = Object.assign(new Error('dup'), { code: 'P2002' });
    $transaction.mockRejectedValueOnce(dup);
    voucherRedemption.findUnique.mockResolvedValue(null);
    await expect(
      repo.redeemAtomic(
        { voucherId: 'v-1', voucherCode: 'HEMAT10', customerId: 'c-1', orderId: 'o-1' },
        () => 1000,
      ),
    ).rejects.toBe(dup);
  });

  /*
   * C4 · release. The voided-sale path: the redemption row goes and the counter comes back
   * down. Locked exactly the way `redeemAtomic` locks — the counter and the rows must move
   * together, or a concurrent redemption reads a count that disagrees with what is behind
   * it.
   */
  /*
   * PRM-8: the row is STAMPED, not deleted — the evidence that a discount was burned and
   * then returned is what a burn report reconciles against — and the stamp is claimed
   * conditionally, so two voids arriving together cannot both decrement the counter.
   */
  it('releaseAtomic stamps the redemption and decrements the counter under a lock', async () => {
    const red = { id: 'r-1', voucherId: 'v-1', orderId: 'o-9', discountApplied: 2_500 };
    const tx = {
      voucherRedemption: {
        findUnique: jest.fn().mockResolvedValue(red),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      voucher: { update: jest.fn().mockResolvedValue(voucherRow()) },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRaw: jest.fn().mockResolvedValue(1),
    };
    $transaction.mockImplementationOnce(async (fn: (t: unknown) => unknown) => fn(tx));

    const out = await repo.releaseAtomic('o-9');

    expect(out?.id).toBe('r-1');
    // The row lock comes BEFORE the write, which is the whole point of doing it in here.
    expect(tx.$queryRaw).toHaveBeenCalled();
    expect(tx.voucherRedemption.updateMany).toHaveBeenCalledWith({
      where: { orderId: 'o-9', releasedAt: null },
      data: { releasedAt: expect.any(Date) },
    });
    // GREATEST, which is what the old comment claimed and `decrement: 1` never did.
    expect(tx.$executeRaw.mock.calls[0][0].join('')).toContain('GREATEST(0, "usedCount" - 1)');
  });

  it('releaseAtomic answers null when another void claimed the row first', async () => {
    const red = { id: 'r-1', voucherId: 'v-1', orderId: 'o-9', discountApplied: 2_500 };
    const tx = {
      voucherRedemption: {
        findUnique: jest.fn().mockResolvedValue(red),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      voucher: { update: jest.fn() },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRaw: jest.fn(),
    };
    $transaction.mockImplementationOnce(async (fn: (t: unknown) => unknown) => fn(tx));

    await expect(repo.releaseAtomic('o-9')).resolves.toBeNull();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('releaseAtomic answers null for an order that redeemed nothing', async () => {
    const tx = {
      voucherRedemption: { findUnique: jest.fn().mockResolvedValue(null), delete: jest.fn() },
      voucher: { update: jest.fn() },
      $queryRaw: jest.fn(),
    };
    $transaction.mockImplementationOnce(async (fn: (t: unknown) => unknown) => fn(tx));

    // Idempotent: voiding a sale twice, or voiding one that never used a voucher, must not
    // drive somebody else's counter down.
    expect(await repo.releaseAtomic('o-none')).toBeNull();
    expect(tx.voucher.update).not.toHaveBeenCalled();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  /*
   * CHK-1: a failed checkout names the voucher it tried. Finding no redemption, the release
   * keeps the order's slot with a released, zero-discount row, so a redeem still in flight
   * meets the unique index instead of burning the voucher.
   */
  describe('releaseAtomic with a tombstone (CHK-1)', () => {
    const tombstone = { voucherId: 'v-1', voucherCode: 'HEMAT10', customerId: 'c-1' };

    it('keeps the slot when nothing was redeemed, and touches no counter', async () => {
      const tx = {
        voucherRedemption: {
          findUnique: jest.fn().mockResolvedValue(null),
          createMany: jest.fn().mockResolvedValue({ count: 1 }),
          updateMany: jest.fn(),
        },
        $queryRaw: jest.fn(),
        $executeRaw: jest.fn(),
      };
      $transaction.mockImplementationOnce(async (fn: (t: unknown) => unknown) => fn(tx));

      await expect(repo.releaseAtomic('o-9', tombstone)).resolves.toBeNull();

      expect(tx.voucherRedemption.createMany).toHaveBeenCalledWith({
        data: [
          { ...tombstone, orderId: 'o-9', discountApplied: 0, releasedAt: expect.any(Date) },
        ],
        skipDuplicates: true,
      });
      expect(tx.voucherRedemption.findUnique).toHaveBeenCalledTimes(1);
      // The voucher row is locked before the slot is taken, the order redeemAtomic takes them in;
      // the other way round deadlocked with a redeem still running (CI race, 2026-12-20).
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(tx.$queryRaw.mock.calls[0][0].join('')).toContain('FOR UPDATE');
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.voucherRedemption.createMany.mock.invocationCallOrder[0],
      );
      expect(tx.$executeRaw).not.toHaveBeenCalled();
    });

    it('releases the redeem that committed while the slot was being kept', async () => {
      const red = { id: 'r-1', voucherId: 'v-1', orderId: 'o-9', discountApplied: 2_500 };
      const tx = {
        voucherRedemption: {
          findUnique: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(red),
          createMany: jest.fn().mockResolvedValue({ count: 0 }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        $queryRaw: jest.fn().mockResolvedValue([]),
        $executeRaw: jest.fn().mockResolvedValue(1),
      };
      $transaction.mockImplementationOnce(async (fn: (t: unknown) => unknown) => fn(tx));

      const out = await repo.releaseAtomic('o-9', tombstone);

      expect(out?.id).toBe('r-1');
      expect(tx.voucherRedemption.updateMany).toHaveBeenCalledWith({
        where: { orderId: 'o-9', releasedAt: null },
        data: { releasedAt: expect.any(Date) },
      });
      expect(tx.$executeRaw.mock.calls[0][0].join('')).toContain('GREATEST(0, "usedCount" - 1)');
    });

    it('answers null when the conflicting row cannot be read back', async () => {
      const tx = {
        voucherRedemption: {
          findUnique: jest.fn().mockResolvedValue(null),
          createMany: jest.fn().mockResolvedValue({ count: 0 }),
          updateMany: jest.fn(),
        },
        $queryRaw: jest.fn(),
        $executeRaw: jest.fn(),
      };
      $transaction.mockImplementationOnce(async (fn: (t: unknown) => unknown) => fn(tx));

      await expect(repo.releaseAtomic('o-9', tombstone)).resolves.toBeNull();
      expect(tx.voucherRedemption.updateMany).not.toHaveBeenCalled();
    });

    it('leaves an existing redemption to the usual release, with no insert', async () => {
      const red = { id: 'r-1', voucherId: 'v-1', orderId: 'o-9', discountApplied: 2_500 };
      const tx = {
        voucherRedemption: {
          findUnique: jest.fn().mockResolvedValue(red),
          createMany: jest.fn(),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        $queryRaw: jest.fn().mockResolvedValue([]),
        $executeRaw: jest.fn().mockResolvedValue(1),
      };
      $transaction.mockImplementationOnce(async (fn: (t: unknown) => unknown) => fn(tx));

      expect((await repo.releaseAtomic('o-9', tombstone))?.id).toBe('r-1');
      expect(tx.voucherRedemption.createMany).not.toHaveBeenCalled();
    });
  });

  describe('findExpiringGrants', () => {
    const FROM = new Date('2026-10-26T03:00:00Z');
    const TO = new Date('2026-10-26T04:00:00Z');
    const grant = (voucherId: string, customerId: string) => ({
      voucherId,
      customerId,
      voucher: { code: `C-${voucherId}`, description: null, validUntil: FROM },
    });

    it('asks for active vouchers lapsing in the window, oldest grant first, bounded', async () => {
      voucherGrant.findMany.mockResolvedValue([]);
      expect(await repo.findExpiringGrants(FROM, TO, 50)).toEqual([]);
      expect(voucherGrant.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            expiryNotifiedAt: null,
            voucher: { active: true, validUntil: { gte: FROM, lt: TO } },
          },
          orderBy: { createdAt: 'asc' },
          take: 50,
        }),
      );
    });

    it('drops grants the holder already spent, keeps handed-back ones', async () => {
      voucherGrant.findMany.mockResolvedValue([grant('v1', 'c1'), grant('v2', 'c1')]);
      // Only the unreleased redemption counts as spent (the query filters releasedAt: null).
      voucherRedemption.findMany.mockResolvedValue([{ voucherId: 'v1', customerId: 'c1' }]);
      const out = await repo.findExpiringGrants(FROM, TO, 50);
      expect(out.map((g) => g.voucherId)).toEqual(['v2']);
      expect(voucherRedemption.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ releasedAt: null }) }),
      );
    });

    it('ignores a grant whose voucher somehow has no end date', async () => {
      voucherGrant.findMany.mockResolvedValue([
        {
          voucherId: 'v1',
          customerId: 'c1',
          voucher: { code: 'X', description: null, validUntil: null },
        },
      ]);
      voucherRedemption.findMany.mockResolvedValue([]);
      expect(await repo.findExpiringGrants(FROM, TO, 50)).toEqual([]);
    });
  });

  it('claimExpiryNotice is a compare-and-set: true for the one caller that moved the marker', async () => {
    voucherGrant.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect(await repo.claimExpiryNotice('v-1', 'c-1')).toBe(true);
    expect(await repo.claimExpiryNotice('v-1', 'c-1')).toBe(false);
    expect(voucherGrant.updateMany).toHaveBeenCalledWith({
      where: { voucherId: 'v-1', customerId: 'c-1', expiryNotifiedAt: null },
      data: { expiryNotifiedAt: expect.any(Date) },
    });
  });

  it('grantVoucher returns false when a grant already exists (skipped, not raised)', async () => {
    voucherGrant.createMany.mockResolvedValue({ count: 0 });
    expect(await repo.grantVoucher('v-1', 'c-1')).toBe(false);
  });

  it('grantVoucher inserts through the unique index and returns true for the one that won', async () => {
    voucherGrant.createMany.mockResolvedValue({ count: 1 });
    expect(await repo.grantVoucher('v-1', 'c-1')).toBe(true);
    // A single statement: the unique (voucherId, customerId) arbitrates, so of two concurrent
    // grants exactly one says true and the loser neither raises nor notifies.
    expect(voucherGrant.createMany).toHaveBeenCalledWith({
      data: [{ voucherId: 'v-1', customerId: 'c-1' }],
      skipDuplicates: true,
    });
  });
});
// H-1: the burn that the voucher caps actually rest on. The row is locked FOR UPDATE, the
// counts are read INSIDE that lock, and `decide` gets to reject before anything is
// written — so two customers spending the last use of a voucher cannot both win.
describe('VoucherPrismaRepository.redeemAtomic', () => {
  const tx = {
    $queryRaw: jest.fn(),
    voucherRedemption: { count: jest.fn(), aggregate: jest.fn(), create: jest.fn() },
    voucher: { update: jest.fn() },
  };
  const prisma = {
    $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaService;
  const repo = new VoucherPrismaRepository(prisma);
  const input = {
    voucherId: '11111111-1111-4111-8111-111111111111',
    voucherCode: 'HEMAT10',
    customerId: 'cust-1',
    orderId: 'ord-1',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    tx.$queryRaw.mockResolvedValue([{ usedCount: 3 }]);
    tx.voucherRedemption.count.mockResolvedValue(1);
    tx.voucherRedemption.aggregate.mockResolvedValue({ _sum: { discountApplied: 5000 } });
    tx.voucherRedemption.create.mockResolvedValue({
      id: 'r-1',
      voucherId: input.voucherId,
      voucherCode: 'HEMAT10',
      customerId: 'cust-1',
      orderId: 'ord-1',
      discountApplied: 2000,
      createdAt: new Date('2026-08-03'),
    });
  });

  it('decides against the counts read under the lock, then burns', async () => {
    const seen: unknown[] = [];
    const out = await repo.redeemAtomic(input, (counts) => {
      seen.push(counts);
      return 2000;
    });

    expect(seen).toEqual([{ usedCount: 3, customerRedemptions: 1, burned: 5000 }]);
    expect(out).toMatchObject({ id: 'r-1', discountApplied: 2000 });
    // The counter moves by an increment, not an absolute read back from before the lock.
    expect(tx.voucher.update).toHaveBeenCalledWith({
      where: { id: input.voucherId },
      data: { usedCount: { increment: 1 } },
    });
  });

  it('treats a voucher that vanished under the lock as not found', async () => {
    tx.$queryRaw.mockResolvedValue([]);
    await expect(repo.redeemAtomic(input, () => 2000)).rejects.toBeInstanceOf(VoucherNotFoundError);
    expect(tx.voucherRedemption.create).not.toHaveBeenCalled();
  });

  it('writes nothing when decide rejects the burn', async () => {
    const boom = new Error('usage limit reached');
    await expect(
      repo.redeemAtomic(input, () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(tx.voucherRedemption.create).not.toHaveBeenCalled();
    expect(tx.voucher.update).not.toHaveBeenCalled();
  });

  it('reads a never-redeemed voucher as zero burned, not null', async () => {
    tx.voucherRedemption.aggregate.mockResolvedValue({ _sum: { discountApplied: null } });
    const seen: { burned: number }[] = [];
    await repo.redeemAtomic(input, (counts) => {
      seen.push(counts);
      return 2000;
    });
    expect(seen[0].burned).toBe(0);
  });
});
