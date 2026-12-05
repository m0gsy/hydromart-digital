import { randomUUID } from 'node:crypto';

import { ANONYMOUS_CUSTOMER_ID } from '../../src/domain/anonymous';
import { AppGallonBuyersPrismaRepository } from '../../src/infrastructure/prisma/app-gallon-buyers.prisma.repository';
import { PrismaClient } from '../../prisma/generated/client';
import { describeRace, freshPrisma, RACE_URL } from './db';

/*
 * Galon ke-6 (spec "Definition: qualifying gallons") against a real Postgres: the one place the
 * raw SQL is proven, because the unit spec only reads the statement text.
 */
describeRace('app gallon buyers against a real database', () => {
  let schemaName: string;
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
    schemaName = db.schema;
    repo = new AppGallonBuyersPrismaRepository(prisma as never);
  });
  afterAll(async () => drop?.());

  interface Item {
    qty: number;
    price?: number;
    gallon?: boolean;
  }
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

  it('a mixed customer: 3 paid gallons plus a voided 5 is not returned at 5', async () => {
    const c = randomUUID();
    await place(c, [{ qty: 3 }]);
    await place(c, [{ qty: 5 }], { voidedAt: new Date('2026-12-11T00:00:00Z') });
    expect(await buyers(5)).not.toContain(c);
  });

  it('sums across orders and ignores a non-COMPLETED one: 2 + 2 (+3 DELIVERED) is returned at 4, not at 5', async () => {
    const c = randomUUID();
    await place(c, [{ qty: 2 }]);
    await place(c, [{ qty: 2 }]);
    await place(c, [{ qty: 3 }], { status: 'DELIVERED' });
    expect(await buyers(4)).toContain(c);
    expect(await buyers(5)).not.toContain(c);
  });

  it('the window does not move with the session TimeZone (1 ms either side of each edge)', async () => {
    // A second client on the same schema, one connection, session zone Asia/Jakarta (+7).
    const base = RACE_URL!;
    const url = `${base}${base.includes('?') ? '&' : '?'}schema=${schemaName}&connection_limit=1`;
    const jkt = new PrismaClient({ datasources: { db: { url } } });
    try {
      await jkt.$executeRawUnsafe(`SET TIME ZONE 'Asia/Jakarta'`);
      const shown = await jkt.$queryRawUnsafe<{ TimeZone: string }[]>('SHOW TIME ZONE');
      expect(shown[0].TimeZone).toBe('Asia/Jakarta');
      const atSince = randomUUID();
      const atUntil = randomUUID();
      const beforeSince = randomUUID();
      const afterUntil = randomUUID();
      await place(atSince, [{ qty: 5 }], { createdAt: since });
      await place(atUntil, [{ qty: 5 }], { createdAt: until });
      await place(beforeSince, [{ qty: 5 }], { createdAt: new Date(since.getTime() - 1) });
      await place(afterUntil, [{ qty: 5 }], { createdAt: new Date(until.getTime() + 1) });
      const out = (
        await new AppGallonBuyersPrismaRepository(jkt as never).find({
          since,
          until,
          depotId: depot,
          minGallons: 5,
        })
      ).customerIds;
      expect(out).toEqual(expect.arrayContaining([atSince, atUntil]));
      expect(out).not.toContain(beforeSince);
      expect(out).not.toContain(afterUntil);
    } finally {
      await jkt.$disconnect();
    }
  });

  it('stops at the cap with the lowest ids, truncated true; the uncapped class returns all three', async () => {
    class TwoCap extends AppGallonBuyersPrismaRepository {
      protected readonly cap: number = 2;
    }
    const capDepot = randomUUID();
    const ids = [
      'aaaaaaaa-0000-4000-8000-000000000003',
      'aaaaaaaa-0000-4000-8000-000000000001',
      'aaaaaaaa-0000-4000-8000-000000000002',
    ];
    for (const id of ids) await place(id, [{ qty: 5 }], { depotId: capDepot });
    const q = { since, until, depotId: capDepot, minGallons: 5 };
    expect(await new TwoCap(prisma as never).find(q)).toEqual({
      customerIds: [...ids].sort().slice(0, 2),
      truncated: true,
    });
    expect(await repo.find(q)).toEqual({ customerIds: [...ids].sort(), truncated: false });
  });

  it('never returns the anonymous customer, and a null depot reads every depot', async () => {
    await place(ANONYMOUS_CUSTOMER_ID, [{ qty: 9 }]);
    const elsewhere = randomUUID();
    await place(elsewhere, [{ qty: 5 }], { depotId: otherDepot });
    expect(await buyers(5, null)).not.toContain(ANONYMOUS_CUSTOMER_ID);
    expect(await buyers(5, null)).toContain(elsewhere);
  });
});
