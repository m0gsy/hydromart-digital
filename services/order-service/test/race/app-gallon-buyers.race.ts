import { randomUUID } from 'node:crypto';

import { ANONYMOUS_CUSTOMER_ID } from '../../src/domain/anonymous';
import { AppGallonBuyersPrismaRepository } from '../../src/infrastructure/prisma/app-gallon-buyers.prisma.repository';
import { describeRace, freshPrisma } from './db';

/*
 * Galon ke-6 (spec "Definition: qualifying gallons") against a real Postgres: the one place the
 * raw SQL is proven, because the unit spec only reads the statement text.
 */
describeRace('app gallon buyers against a real database', () => {
  let drop: () => Promise<void>;
  let prisma: Awaited<ReturnType<typeof freshPrisma>>['prisma'];
  let repo: AppGallonBuyersPrismaRepository;
  const depot = randomUUID();
  const otherDepot = randomUUID();
  const since = new Date('2026-12-04T17:00:00.000Z');
  const until = new Date('2026-12-20T00:00:00.000Z');
  const inside = new Date('2026-12-10T03:00:00.000Z');

  beforeAll(async () => {
    const db = await freshPrisma();
    drop = db.drop;
    prisma = db.prisma;
    repo = new AppGallonBuyersPrismaRepository(prisma as never);
  });
  afterAll(async () => drop?.());

  interface Item { qty: number; price?: number; gallon?: boolean }
  interface Opt {
    depotId?: string;
    status?: string;
    isWalkIn?: boolean;
    voidedAt?: Date | null;
    refundedAmount?: number | null;
    createdAt?: Date;
    subscriptionId?: string | null;
  }
  const place = (customerId: string, items: Item[], o: Opt = {}) =>
    prisma.order.create({
      data: {
        orderNumber: `HM-${randomUUID()}`,
        customerId,
        status: (o.status ?? 'COMPLETED') as never,
        depotId: o.depotId ?? depot,
        isWalkIn: o.isWalkIn ?? false,
        voidedAt: o.voidedAt ?? null,
        refundedAmount: o.refundedAmount ?? null,
        subscriptionId: o.subscriptionId ?? null,
        subtotal: 20_000,
        deliveryFee: 0,
        discount: 0,
        total: 20_000,
        recipientName: 'Budi',
        phone: '0811',
        addressLine: 'Jl. Merdeka 10',
        city: 'Bekasi',
        createdAt: o.createdAt ?? inside,
        items: {
          create: items.map((i) => ({
            productId: randomUUID(),
            productName: 'Galon 19L',
            sku: 'G19',
            unit: 'galon',
            isGallon: i.gallon ?? true,
            unitPrice: i.price ?? 8_000,
            quantity: i.qty,
            lineTotal: (i.price ?? 8_000) * i.qty,
          })),
        },
      },
    });
  const buyers = async (minGallons = 5, depotId: string | null = depot) =>
    (await repo.find({ since, until, depotId, minGallons })).customerIds;

  it('counts 2 + 2 + 1 gallons over three app orders, a subscription delivery included', async () => {
    const c = randomUUID();
    await place(c, [{ qty: 2 }]);
    await place(c, [{ qty: 2 }], { subscriptionId: randomUUID() });
    await place(c, [{ qty: 1 }]);
    expect(await buyers()).toContain(c);
    expect(await buyers(6)).not.toContain(c);
  });

  it('does not count 4 gallons', async () => {
    const c = randomUUID();
    await place(c, [{ qty: 2 }]);
    await place(c, [{ qty: 2 }]);
    expect(await buyers()).not.toContain(c);
  });

  it.each([
    ['a counter sale', { isWalkIn: true }],
    ['a voided order', { voidedAt: new Date('2026-12-11T00:00:00Z') }],
    ['a refunded order', { refundedAmount: 1_000 }],
    ['an order not yet COMPLETED', { status: 'DELIVERED' }],
    ['a cancelled order', { status: 'CANCELLED' }],
    ['an order before the window', { createdAt: new Date('2026-12-04T16:59:59.999Z') }],
    ['an order after the window', { createdAt: new Date('2026-12-20T00:00:00.001Z') }],
    ['an order at another depot', { depotId: otherDepot }],
  ] as [string, Opt][])('excludes %s', async (_name, opt) => {
    const c = randomUUID();
    await place(c, [{ qty: 5 }], opt);
    expect(await buyers()).not.toContain(c);
  });

  it('excludes zero-priced rows (BOGO or gift) from the count', async () => {
    const zero = randomUUID();
    await place(zero, [{ qty: 4 }, { qty: 1, price: 0 }]);
    expect(await buyers()).not.toContain(zero);
  });

  it('excludes non-gallon items from the count', async () => {
    const dus = randomUUID();
    await place(dus, [{ qty: 5, gallon: false }]);
    expect(await buyers()).not.toContain(dus);
  });

  it('applies the threshold exactly: 5 qualifies at minGallons 5, 4 does not', async () => {
    const five = randomUUID();
    await place(five, [{ qty: 5 }]);
    const four = randomUUID();
    await place(four, [{ qty: 4 }]);
    const out = await buyers(5);
    expect(out).toContain(five);
    expect(out).not.toContain(four);
    expect(await buyers(4)).toContain(four);
  });

  it('treats refundedAmount 0 as not refunded, and both window edges as inside', async () => {
    const zeroRefund = randomUUID();
    await place(zeroRefund, [{ qty: 5 }], { refundedAmount: 0 });
    const atSince = randomUUID();
    await place(atSince, [{ qty: 5 }], { createdAt: since });
    const atUntil = randomUUID();
    await place(atUntil, [{ qty: 5 }], { createdAt: until });
    const out = await buyers();
    expect(out).toEqual(expect.arrayContaining([zeroRefund, atSince, atUntil]));
  });

  it('never returns the anonymous customer, and a null depot reads every depot', async () => {
    await place(ANONYMOUS_CUSTOMER_ID, [{ qty: 9 }]);
    const elsewhere = randomUUID();
    await place(elsewhere, [{ qty: 5 }], { depotId: otherDepot });
    expect(await buyers(5, null)).not.toContain(ANONYMOUS_CUSTOMER_ID);
    expect(await buyers(5, null)).toContain(elsewhere);
  });
});
