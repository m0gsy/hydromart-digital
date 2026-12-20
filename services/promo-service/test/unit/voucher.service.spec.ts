import { randomUUID } from 'node:crypto';

import {
  DuplicateVoucherCodeError,
  InvalidVoucherValueError,
  MinSpendNotMetError,
  VoucherCustomerLimitReachedError,
  VoucherExpiredError,
} from '../../src/domain/errors';
import { DiscountType } from '../../src/domain/voucher';
import { CreateVoucherData } from '../../src/application/ports/voucher.repository';
import { VoucherService } from '../../src/application/services/voucher.service';
import { FakeCustomerLookup, FakeNotification, InMemoryVoucherRepository } from '../support/fakes';

const baseVoucher = (overrides: Partial<CreateVoucherData> = {}): CreateVoucherData => ({
  code: 'HEMAT10',
  description: null,
  discountType: DiscountType.PERCENTAGE,
  value: 10,
  minSpend: 0,
  maxDiscount: null,
  validFrom: null,
  validUntil: null,
  usageLimit: null,
  perCustomerLimit: 1,
  ...overrides,
});

/*
 * PRM-4. A voucher "granted" to one customer was spendable by every customer who learned the
 * code — a birthday voucher, a complaint apology, a reactivation offer — and every wallet
 * listed every active code, including the ones meant for somebody else.
 */
describe('VoucherService · audience (PRM-4)', () => {
  let repo: InMemoryVoucherRepository;
  let service: VoucherService;

  beforeEach(() => {
    repo = new InMemoryVoucherRepository();
    service = new VoucherService(repo, new FakeCustomerLookup(), new FakeNotification());
  });

  it('refuses a GRANTED voucher to a customer who was not given it', async () => {
    const v = await service.create(baseVoucher({ code: 'MAAFYA', audience: 'GRANTED' }));
    await service.grant(v.id, 'cust-1');

    await expect(service.quote('MAAFYA', 'cust-2', 60000)).rejects.toThrow(/khusus untuk/);
    await expect(
      service.redeem('MAAFYA', 'cust-2', randomUUID(), 60000),
    ).rejects.toThrow(/khusus untuk/);
  });

  it('lets the customer it was given to spend it', async () => {
    const v = await service.create(baseVoucher({ code: 'MAAFYA', audience: 'GRANTED' }));
    await service.grant(v.id, 'cust-1');
    await expect(service.quote('MAAFYA', 'cust-1', 60000)).resolves.toMatchObject({ valid: true });
  });

  it('leaves a PUBLIC campaign code spendable by anybody', async () => {
    await service.create(baseVoucher({ code: 'HEMAT10' }));
    await expect(service.quote('HEMAT10', 'anybody', 60000)).resolves.toMatchObject({
      valid: true,
    });
  });

  it('shows a GRANTED voucher only in its grantee’s wallet', async () => {
    const mine = await service.create(baseVoucher({ code: 'MAAFYA', audience: 'GRANTED' }));
    await service.create(baseVoucher({ code: 'HEMAT10' }));
    await service.grant(mine.id, 'cust-1');

    expect((await service.myVouchers('cust-1')).map((w) => w.voucher.code).sort()).toEqual([
      'HEMAT10',
      'MAAFYA',
    ]);
    expect((await service.myVouchers('cust-2')).map((w) => w.voucher.code)).toEqual(['HEMAT10']);
  });
});

/*
 * PRM-6. The PATCH door ran none of create's money rules and dropped `budgetCap` on the
 * floor: a voucher created at a legal 20% could be edited to 500% afterwards, and an editor
 * lowering a campaign's budget saw the form accept a number that never moved.
 */
describe('VoucherService.update · money invariants (PRM-6)', () => {
  let service: VoucherService;
  let repo: InMemoryVoucherRepository;

  beforeEach(() => {
    repo = new InMemoryVoucherRepository();
    service = new VoucherService(repo, new FakeCustomerLookup(), new FakeNotification());
  });

  it('refuses a percentage edited past 100%', async () => {
    const v = await service.create(baseVoucher({ value: 20 }));
    await expect(
      service.update(v.id, { value: 500 }, v.updatedAt.toISOString()),
    ).rejects.toBeInstanceOf(InvalidVoucherValueError);
  });

  it('refuses a zero or negative value on a discount that needs one', async () => {
    const v = await service.create(baseVoucher({ discountType: DiscountType.FIXED, value: 5000 }));
    await expect(
      service.update(v.id, { value: 0 }, v.updatedAt.toISOString()),
    ).rejects.toBeInstanceOf(InvalidVoucherValueError);
  });

  it('judges a value-only patch against the type the voucher already has', async () => {
    const v = await service.create(baseVoucher({ discountType: DiscountType.FIXED, value: 5000 }));
    // 500 is nonsense as a percentage and ordinary as rupiah off.
    await expect(
      service.update(v.id, { value: 500 }, v.updatedAt.toISOString()),
    ).resolves.toMatchObject({ value: 500 });
  });

  it('carries the budget cap through the patch', async () => {
    const v = await service.create(baseVoucher({ budgetCap: 5_000_000 }));
    await expect(
      service.update(v.id, { budgetCap: 1_000_000 }, v.updatedAt.toISOString()),
    ).resolves.toMatchObject({ budgetCap: 1_000_000 });
  });
});

/*
 * PRM-7. The public preview answered with the whole row to anybody who guessed a code: a
 * draft campaign not yet launched, a deactivated one, its budget cap and its usage counters.
 */
describe('VoucherService.previewByCode (PRM-7)', () => {
  let service: VoucherService;

  beforeEach(() => {
    service = new VoucherService(
      new InMemoryVoucherRepository(),
      new FakeCustomerLookup(),
      new FakeNotification(),
    );
  });

  it('keeps several products and the minimum, and refuses a mixed or missing scope', async () => {
    const two = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
    await service.create(baseVoucher({ code: 'BELI1GRATIS1', productIds: two, minUnits: 2 }));
    expect(await service.previewByCode('beli1gratis1')).toMatchObject({ productIds: two, minUnits: 2 });
    await expect(
      service.create(baseVoucher({ code: 'CAMPUR1', productIds: two, categoryId: 'c-1' })),
    ).rejects.toThrow(/tidak keduanya/);
    await expect(service.create(baseVoucher({ code: 'TANPA01', minUnits: 2 }))).rejects.toThrow(
      /Syarat minimal/,
    );
  });

  it('tells the customer which product or category a scoped code is limited to', async () => {
    const P = '00000000-0000-4000-8000-000000000001';
    await service.create(baseVoucher({ code: 'GALON10', productId: P }));
    expect(await service.previewByCode('galon10')).toMatchObject({ productId: P, categoryId: null });
  });

  it('returns only what a customer needs to decide', async () => {
    await service.create(baseVoucher({ budgetCap: 5_000_000 }));
    const preview = await service.previewByCode('hemat10');
    expect(preview).toEqual({
      code: 'HEMAT10',
      description: null,
      discountType: DiscountType.PERCENTAGE,
      value: 10,
      minSpend: 0,
      maxDiscount: null,
      validUntil: null,
      productId: null,
      categoryId: null,
      productIds: [],
      minUnits: null,
    });
    expect(preview).not.toHaveProperty('budgetCap');
    expect(preview).not.toHaveProperty('usedCount');
  });

  it.each([
    ['a draft', { active: false }],
    ['one that has not started', { validFrom: new Date(Date.now() + 86_400_000) }],
    ['an expired one', { validUntil: new Date(Date.now() - 86_400_000) }],
    ['one addressed to named customers', { audience: 'GRANTED' as const }],
  ])('answers %s exactly like a code that does not exist', async (_label, over) => {
    await service.create(baseVoucher(over));
    await expect(service.previewByCode('HEMAT10')).rejects.toThrow(/not found|tidak/i);
  });

  it('answers an unknown code the same way', async () => {
    await expect(service.previewByCode('NOSUCH')).rejects.toThrow(/not found|tidak/i);
  });
});

describe('VoucherService', () => {
  let repo: InMemoryVoucherRepository;
  let customers: FakeCustomerLookup;
  let notifications: FakeNotification;
  let service: VoucherService;

  beforeEach(() => {
    repo = new InMemoryVoucherRepository();
    customers = new FakeCustomerLookup();
    notifications = new FakeNotification();
    service = new VoucherService(repo, customers, notifications);
  });

  it('grants a voucher once and fires VOUCHER_GRANTED; a repeat grant is a silent no-op', async () => {
    const v = await service.create(baseVoucher({ code: 'GRATISKIRIM' }));

    const first = await service.grant(v.id, 'cust-1');
    expect(first.granted).toBe(true);
    expect(notifications.calls).toHaveLength(1);
    expect(notifications.calls[0]).toMatchObject({
      event: 'VOUCHER_GRANTED',
      phone: '+6281234567890',
      customerId: 'cust-1',
    });
    expect(notifications.calls[0].vars).toMatchObject({ code: 'GRATISKIRIM', name: 'Budi' });

    const second = await service.grant(v.id, 'cust-1');
    expect(second.granted).toBe(false);
    expect(notifications.calls).toHaveLength(1); // not re-sent
  });

  it('stores the code uppercased and rejects a duplicate code', async () => {
    const created = await service.create(baseVoucher({ code: 'hemat10' }));
    expect(created.code).toBe('HEMAT10');
    await expect(service.create(baseVoucher({ code: 'HEMAT10' }))).rejects.toBeInstanceOf(
      DuplicateVoucherCodeError,
    );
  });

  it('quotes the discount for a valid voucher without side effects', async () => {
    await service.create(baseVoucher({ value: 10 }));
    const quote = await service.quote('hemat10', randomUUID(), 60000);
    expect(quote).toMatchObject({ code: 'HEMAT10', discount: 6000, valid: true });
    expect(repo.redemptions).toHaveLength(0);
    expect((await service.getByCode('HEMAT10')).usedCount).toBe(0);
  });

  it('rejects a quote below the minimum spend', async () => {
    await service.create(baseVoucher({ minSpend: 100000 }));
    await expect(service.quote('HEMAT10', randomUUID(), 60000)).rejects.toBeInstanceOf(
      MinSpendNotMetError,
    );
  });

  it('rejects a quote for an expired voucher', async () => {
    await service.create(baseVoucher({ validUntil: new Date('2000-01-01T00:00:00.000Z') }));
    await expect(service.quote('HEMAT10', randomUUID(), 60000)).rejects.toBeInstanceOf(
      VoucherExpiredError,
    );
  });

  it('is idempotent per orderId and increments usedCount only once', async () => {
    await service.create(baseVoucher({ discountType: DiscountType.FIXED, value: 5000 }));
    const orderId = randomUUID();
    const customerId = randomUUID();

    const first = await service.redeem('HEMAT10', customerId, orderId, 60000);
    const second = await service.redeem('HEMAT10', customerId, orderId, 60000);

    expect(first).toEqual({ orderId, discountApplied: 5000 });
    expect(second).toEqual(first);
    expect(repo.redemptions).toHaveLength(1);
    expect((await service.getByCode('HEMAT10')).usedCount).toBe(1);
  });

  /**
   * C4 · a voided sale gives the voucher back.
   *
   * There was no reversal method on the repository OR the service, so a void returned the
   * goods and the money while the redemption stayed burned — a single-use voucher spent on
   * a sale that never happened, and a per-customer limit consumed by an order that does not
   * exist.
   */
  // PLP-02: a rule-based promotion (no voucher at all) on a voided order must be handed back
  // too. `release` returned early when there was no voucher redemption, so a rule-only discount
  // stayed counted as cost for ever.
  describe('PLP-02 · release also hands back rule applications', () => {
    it('releases the rule applications of the order even when it had no voucher', async () => {
      const rules = { releaseApplications: jest.fn().mockResolvedValue(2) };
      const svc = new VoucherService(repo, new FakeCustomerLookup(), new FakeNotification(), rules as never);
      await expect(svc.release(randomUUID())).resolves.toEqual({ released: false, discountReturned: 0 });
      expect(rules.releaseApplications).toHaveBeenCalledWith(expect.any(String), expect.any(Date));
    });

    it('still answers when the rule repository is not wired (older construction sites)', async () => {
      await expect(service.release(randomUUID())).resolves.toEqual({
        released: false,
        discountReturned: 0,
      });
    });
  });

  describe('C4 · release', () => {
    const redeemedOrder = async (over = {}) => {
      await service.create(baseVoucher({ discountType: DiscountType.FIXED, value: 5000, ...over }));
      const orderId = randomUUID();
      const customerId = randomUUID();
      await service.redeem('HEMAT10', customerId, orderId, 60000);
      return { orderId, customerId };
    };

    it('returns the use to the voucher, not just the row', async () => {
      const { orderId } = await redeemedOrder();
      expect((await service.getByCode('HEMAT10')).usedCount).toBe(1);

      const out = await service.release(orderId);

      expect(out).toEqual({ released: true, discountReturned: 5000 });
      // PRM-8: the row STAYS, stamped. Deleting it threw away the only evidence that a
      // discount was burned and then returned, which is what a burn report reconciles against.
      expect(repo.redemptions).toHaveLength(1);
      expect(repo.redemptions[0].releasedAt).toBeInstanceOf(Date);
      expect((await service.getByCode('HEMAT10')).usedCount).toBe(0);
    });

    it('gives the customer their per-customer allowance back', async () => {
      const { orderId, customerId } = await redeemedOrder({ perCustomerLimit: 1 });
      await service.release(orderId);

      // Would have thrown VoucherCustomerLimitReachedError before the release.
      await expect(
        service.redeem('HEMAT10', customerId, randomUUID(), 60000),
      ).resolves.toBeDefined();
    });

    /**
     * IDEMPOTENT, and this is the one that matters: a void retried after a timeout must not
     * decrement twice and hand out a use nobody took.
     */
    it('is a no-op the second time', async () => {
      const { orderId } = await redeemedOrder();
      await service.release(orderId);

      const second = await service.release(orderId);

      expect(second).toEqual({ released: false, discountReturned: 0 });
      expect((await service.getByCode('HEMAT10')).usedCount).toBe(0);
    });

    it('reports nothing released for an order that used no voucher — the common case', async () => {
      await expect(service.release(randomUUID())).resolves.toEqual({
        released: false,
        discountReturned: 0,
      });
    });
  });

  /*
   * CHK-1: a checkout gave up on its redeem (a timeout on order-service's side) and released
   * its own fresh order id while that redeem was still queued here. The release found nothing,
   * the redeem committed after it, and the voucher stayed burned for an order that never
   * existed. Told the code it tried, the release now keeps the order's slot.
   */
  describe('CHK-1 · a release that lands before its redeem', () => {
    const attemptOf = async (over = {}) => {
      await service.create(baseVoucher({ discountType: DiscountType.FIXED, value: 5000, ...over }));
      return { orderId: randomUUID(), customerId: randomUUID() };
    };

    it('keeps the late redeem from burning the voucher', async () => {
      const { orderId, customerId } = await attemptOf({ usageLimit: 1 });

      await expect(
        service.release(orderId, { code: 'hemat10', customerId }),
      ).resolves.toEqual({ released: false, discountReturned: 0 });
      // The redeem that was still running lands now, and burns nothing.
      await expect(service.redeem('HEMAT10', customerId, orderId, 60000)).resolves.toEqual({
        orderId,
        discountApplied: 0,
      });

      expect((await service.getByCode('HEMAT10')).usedCount).toBe(0);
      expect(repo.redemptions).toEqual([
        expect.objectContaining({ orderId, discountApplied: 0, releasedAt: expect.any(Date) }),
      ]);
      // The one use the voucher has is still there for a real order.
      await expect(
        service.redeem('HEMAT10', customerId, randomUUID(), 60000),
      ).resolves.toMatchObject({ discountApplied: 5000 });
    });

    it('still releases a redeem that committed first, once', async () => {
      const { orderId, customerId } = await attemptOf();
      await service.redeem('HEMAT10', customerId, orderId, 60000);

      const out = await service.release(orderId, { code: 'HEMAT10', customerId });

      expect(out).toEqual({ released: true, discountReturned: 5000 });
      expect((await service.getByCode('HEMAT10')).usedCount).toBe(0);
      expect(repo.redemptions).toHaveLength(1);
      await expect(service.release(orderId, { code: 'HEMAT10', customerId })).resolves.toEqual({
        released: false,
        discountReturned: 0,
      });
    });

    it('keeps no slot for a code that does not exist, which burns nothing anyway', async () => {
      await expect(
        service.release(randomUUID(), { code: 'NOPE404', customerId: randomUUID() }),
      ).resolves.toEqual({ released: false, discountReturned: 0 });
      expect(repo.redemptions).toHaveLength(0);
    });

    it('keeps no slot when only the order id is given (a void)', async () => {
      await attemptOf();
      await service.release(randomUUID());
      expect(repo.redemptions).toHaveLength(0);
    });
  });

  it('enforces the per-customer limit on redeem', async () => {
    await service.create(
      baseVoucher({ discountType: DiscountType.FIXED, value: 5000, perCustomerLimit: 1 }),
    );
    const customerId = randomUUID();

    await service.redeem('HEMAT10', customerId, randomUUID(), 60000);
    await expect(service.redeem('HEMAT10', customerId, randomUUID(), 60000)).rejects.toBeInstanceOf(
      VoucherCustomerLimitReachedError,
    );
  });

  describe('myVouchers (wallet)', () => {
    const future = new Date(Date.now() + 7 * 24 * 3600 * 1000);
    const past = new Date('2000-01-01T00:00:00.000Z');
    const cust = randomUUID();

    const statusOf = async (code: string): Promise<string> => {
      const wallet = await service.myVouchers(cust);
      return wallet.find((w) => w.voucher.code === code)!.status;
    };

    it('marks a fresh, in-window voucher AVAILABLE', async () => {
      await service.create(baseVoucher({ code: 'AVAIL', validUntil: future }));
      expect(await statusOf('AVAIL')).toBe('AVAILABLE');
    });

    it('marks an expired voucher EXPIRED', async () => {
      await service.create(baseVoucher({ code: 'OLD', validUntil: past }));
      expect(await statusOf('OLD')).toBe('EXPIRED');
    });

    it('marks a not-yet-started voucher UPCOMING', async () => {
      await service.create(baseVoucher({ code: 'SOON', validFrom: future }));
      expect(await statusOf('SOON')).toBe('UPCOMING');
    });

    it('marks a voucher the customer already used USED', async () => {
      await service.create(
        baseVoucher({
          code: 'USED1',
          discountType: DiscountType.FIXED,
          value: 5000,
          perCustomerLimit: 1,
        }),
      );
      await service.redeem('USED1', cust, randomUUID(), 60000);
      expect(await statusOf('USED1')).toBe('USED');
    });

    it('marks a globally exhausted voucher SOLD_OUT', async () => {
      await service.create(
        baseVoucher({ code: 'GONE', discountType: DiscountType.FIXED, value: 5000, usageLimit: 1 }),
      );
      await service.redeem('GONE', randomUUID(), randomUUID(), 60000); // someone else used the last one
      expect(await statusOf('GONE')).toBe('SOLD_OUT');
    });

    it('omits inactive vouchers from the wallet', async () => {
      const v = await service.create(baseVoucher({ code: 'HIDDEN' }));
      await service.deactivate(v.id);
      const wallet = await service.myVouchers(cust);
      expect(wallet.find((w) => w.voucher.code === 'HIDDEN')).toBeUndefined();
    });
  });
});

/*
 * CA-2-65: a PERCENTAGE voucher could be created at 500%.
 *
 * The column comment says "PERCENTAGE: a percent 1..100", both DTOs repeat it in their
 * `@ApiProperty` description, and none of them enforced it — `@Min(0)` was the whole check.
 * A voucher at 500 does not fail downstream either: the discount is a fraction of the
 * subtotal, so it simply pays the customer more than the order is worth, capped only by a
 * `maxDiscount` nobody sets by default.
 */
describe('VoucherService percentage bound (CA-2-65)', () => {
  const build = () => ({
    service: new VoucherService(
      new InMemoryVoucherRepository(),
      new FakeCustomerLookup(),
      new FakeNotification(),
    ),
  });

  it('refuses a percentage above 100, at either door', async () => {
    const { service } = build();
    await expect(
      service.create(
        baseVoucher({ code: 'BONGKAR', discountType: DiscountType.PERCENTAGE, value: 500 }),
      ),
    ).rejects.toBeInstanceOf(InvalidVoucherValueError);
  });

  it('still allows exactly 100, and a fixed voucher far above it', async () => {
    const { service } = build();
    await expect(
      service.create(
        baseVoucher({ code: 'GRATIS100', discountType: DiscountType.PERCENTAGE, value: 100 }),
      ),
    ).resolves.toBeTruthy();
    // A `@Max(100)` on the field would have refused this — the bound depends on the type.
    await expect(
      service.create(
        baseVoucher({ code: 'POTONG50K', discountType: DiscountType.FIXED, value: 50_000 }),
      ),
    ).resolves.toBeTruthy();
  });
});

describe('VoucherService · item scope (item 5 B)', () => {
  let repo: InMemoryVoucherRepository;
  let service: VoucherService;
  const P1 = '00000000-0000-4000-8000-000000000001';
  const P2 = '00000000-0000-4000-8000-000000000002';
  const lines = [
    { productId: P1, categoryId: null, lineTotal: 40000 },
    { productId: P2, categoryId: null, lineTotal: 10000 },
  ];

  beforeEach(() => {
    repo = new InMemoryVoucherRepository();
    service = new VoucherService(repo, new FakeCustomerLookup(), new FakeNotification());
  });

  it('quotes a product-scoped voucher on that product only, but judges minimum spend on the whole basket', async () => {
    await service.create(baseVoucher({ code: 'GALON', productId: P1, minSpend: 50000 }));
    const quote = await service.quote('GALON', 'cust-1', 50000, 0, null, lines);
    expect(quote.discount).toBe(4000); // 10% of 40000, not of 50000
    await expect(service.quote('GALON', 'cust-1', 50000, 0, null, [lines[1]])).rejects.toThrow(
      /produk tertentu/,
    );
  });

  it('refuses to quote or redeem a scoped voucher without lines', async () => {
    await service.create(baseVoucher({ code: 'GALON', productId: P1 }));
    await expect(service.quote('GALON', 'cust-1', 50000)).rejects.toThrow(/rincian keranjang/);
    await expect(service.redeem('GALON', 'cust-1', randomUUID(), 50000)).rejects.toThrow(
      /rincian keranjang/,
    );
  });

  it('redeem burns the scoped discount, the same figure quote showed', async () => {
    await service.create(baseVoucher({ code: 'GALON', productId: P1 }));
    const orderId = randomUUID();
    const quote = await service.quote('GALON', 'cust-1', 50000, 0, null, lines);
    const redeemed = await service.redeem('GALON', 'cust-1', orderId, 50000, 0, null, lines);
    expect(redeemed.discountApplied).toBe(quote.discount);
  });

  it('an unscoped voucher ignores lines entirely', async () => {
    await service.create(baseVoucher({ code: 'SEMUA' }));
    expect((await service.quote('SEMUA', 'cust-1', 50000, 0, null, lines)).discount).toBe(5000);
  });

  it('refuses a voucher scoped to both a product and a category', async () => {
    await expect(
      service.create(baseVoucher({ code: 'DUA', productId: P1, categoryId: P2 })),
    ).rejects.toBeInstanceOf(InvalidVoucherValueError);
  });

  it('refuses a scoped FREE_SHIPPING voucher on create and on patch', async () => {
    await expect(
      service.create(baseVoucher({ code: 'ONGKIR', discountType: DiscountType.FREE_SHIPPING, productId: P1 })),
    ).rejects.toBeInstanceOf(InvalidVoucherValueError);
    const v = await service.create(baseVoucher({ code: 'PCT', productId: P1 }));
    await expect(service.update(v.id, { discountType: DiscountType.FREE_SHIPPING }, v.updatedAt.toISOString())).rejects.toBeInstanceOf(
      InvalidVoucherValueError,
    );
  });

  it('a patch is judged against the scope the voucher already has, and null clears it', async () => {
    const v = await service.create(baseVoucher({ code: 'PCT', productId: P1 }));
    await expect(service.update(v.id, { categoryId: P2 }, v.updatedAt.toISOString())).rejects.toBeInstanceOf(InvalidVoucherValueError);
    const cleared = await service.update(v.id, { productId: null }, v.updatedAt.toISOString());
    expect(cleared.productId).toBeNull();
  });
});

/*
 * The "ends within three days" nudge. Every un-nudged grant whose voucher lapses in the next
 * three days is due, so a skipped sweep is made good by the next; the claim taken before the
 * send keeps it to once. Spent, inactive, expired or far-off vouchers are left alone.
 */
describe('VoucherService · expiry nudge', () => {
  const NOW = new Date('2026-10-23T03:30:00.000Z');
  const inDays = (days: number) => new Date(NOW.getTime() + days * 86_400_000);

  let repo: InMemoryVoucherRepository;
  let customers: FakeCustomerLookup;
  let notifications: FakeNotification;
  let service: VoucherService;

  beforeEach(() => {
    repo = new InMemoryVoucherRepository();
    customers = new FakeCustomerLookup();
    notifications = new FakeNotification();
    service = new VoucherService(repo, customers, notifications);
  });

  const grantTo = async (code: string, validUntil: Date, customerId = 'cust-1') => {
    const v = await service.create(baseVoucher({ code, validUntil }));
    await service.grant(v.id, customerId);
    notifications.calls.length = 0; // the grant's own "new voucher" notice is not under test
    return v;
  };

  it('nudges the holder of a voucher that lapses within three days', async () => {
    await grantTo('SEGERA', inDays(2));
    expect(await service.notifyExpiring(NOW)).toEqual({ notified: 1, skipped: 0, failed: 0, ok: true });
    expect(notifications.calls).toEqual([
      expect.objectContaining({
        event: 'VOUCHER_EXPIRING',
        customerId: 'cust-1',
        vars: expect.objectContaining({ code: 'SEGERA', expires: '25 Oktober 2026' }),
      }),
    ]);
  });

  it('says it once however often the sweep runs', async () => {
    await grantTo('SEKALI', inDays(2));
    await service.notifyExpiring(NOW);
    await service.notifyExpiring(new Date(NOW.getTime() + 3_600_000));
    expect(notifications.calls).toHaveLength(1);
  });

  it('catches up on a grant an earlier sweep never reached', async () => {
    await grantTo('TERLAMBAT', inDays(0.5)); // twelve hours left, never nudged
    expect((await service.notifyExpiring(NOW)).notified).toBe(1);
  });

  it('leaves a voucher that is far off, or already over', async () => {
    await grantTo('JAUH', inDays(10));
    await grantTo('LEWAT', inDays(-1), 'cust-2');
    expect((await service.notifyExpiring(NOW)).notified).toBe(0);
  });

  it('does not nudge when another sweep claimed the grant first', async () => {
    await grantTo('REBUTAN', inDays(2));
    jest.spyOn(repo, 'claimExpiryNotice').mockResolvedValue(false);
    expect((await service.notifyExpiring(NOW)).notified).toBe(0);
    expect(notifications.calls).toHaveLength(0);
  });

  it('leaves a voucher the holder already spent', async () => {
    const v = await grantTo('SUDAH-DIPAKAI', inDays(1));
    repo.redemptions.push({
      id: 'r1',
      voucherId: v.id,
      voucherCode: v.code,
      customerId: 'cust-1',
      orderId: 'o1',
      discountApplied: 1000,
      createdAt: NOW,
      releasedAt: null,
    } as never);
    expect((await service.notifyExpiring(NOW)).notified).toBe(0);
  });

  it('still nudges when the only redemption was handed back by a voided order', async () => {
    const v = await grantTo('DIKEMBALIKAN', inDays(1));
    repo.redemptions.push({
      id: 'r1',
      voucherId: v.id,
      voucherCode: v.code,
      customerId: 'cust-1',
      orderId: 'o1',
      discountApplied: 1000,
      createdAt: NOW,
      releasedAt: NOW,
    } as never);
    expect((await service.notifyExpiring(NOW)).notified).toBe(1);
  });

  it('skips a holder with no reachable contact and counts a send that throws', async () => {
    await grantTo('TANPA-KONTAK', inDays(1), 'cust-1');
    customers.contact = null;
    expect(await service.notifyExpiring(NOW)).toEqual({ notified: 0, skipped: 1, failed: 0, ok: true });

    customers.contact = { name: 'Budi', phone: '+6281234567890' };
    jest.spyOn(notifications, 'notify').mockRejectedValueOnce(new Error('crm down'));
    expect(await service.notifyExpiring(NOW)).toEqual({ notified: 0, skipped: 0, failed: 1, ok: false });
  });
});

// HD-24: the view crm-service reads before a voucher goes into a WhatsApp campaign.
describe('VoucherService.offerByCode (HD-24)', () => {
  let repo: InMemoryVoucherRepository;
  let service: VoucherService;

  beforeEach(() => {
    repo = new InMemoryVoucherRepository();
    service = new VoucherService(repo, new FakeCustomerLookup(), new FakeNotification());
  });

  it('reports a voucher whatever its state, with no exhausted flag while there is room', async () => {
    await service.create(baseVoucher({ active: false, budgetCap: 1000, usageLimit: 5 }));
    expect(await service.offerByCode('hemat10')).toMatchObject({ code: 'HEMAT10', active: false, audience: 'PUBLIC', depotId: null, exhausted: false, minUnits: null });
  });

  it('is exhausted when the usage limit is reached', async () => {
    await service.create(baseVoucher({ usageLimit: 2 }));
    repo.vouchers[0].usedCount = 2;
    expect((await service.offerByCode('HEMAT10')).exhausted).toBe(true);
  });

  it('is exhausted when the discount budget is burned', async () => {
    const v = await service.create(baseVoucher({ budgetCap: 1000 }));
    repo.redemptions.push({ voucherId: v.id, discountApplied: 1000, releasedAt: null } as never);
    expect((await service.offerByCode('HEMAT10')).exhausted).toBe(true);
  });

  it('answers an unknown code as not found', async () => {
    await expect(service.offerByCode('NOSUCH')).rejects.toThrow(/not found|tidak/i);
  });
});
