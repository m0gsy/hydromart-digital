import { randomUUID } from 'node:crypto';

import { VoucherPrismaRepository } from '../../src/infrastructure/prisma/voucher.prisma.repository';
import { describeRace, freshPrisma, race } from './db';

/*
 * CHK-1 against a real Postgres. A checkout that gave up on its redeem releases its own order id,
 * naming the voucher it tried, while that redeem may still be running. Whichever lands first,
 * the voucher must end up not burned for that order: a redeem that committed first is released,
 * and one that lands after the release meets the kept slot and burns nothing.
 */
describeRace('a release racing the redeem it gave up on (CHK-1)', () => {
  let drop: () => Promise<void>;
  let prisma: Awaited<ReturnType<typeof freshPrisma>>['prisma'];
  let repo: VoucherPrismaRepository;

  beforeAll(async () => {
    const db = await freshPrisma();
    drop = db.drop;
    prisma = db.prisma;
    repo = new VoucherPrismaRepository(prisma as never);
  });
  afterAll(async () => drop?.());

  const rounds = Number(process.env.RACE_ROUNDS ?? 20);

  it('never leaves the voucher burned for the order, whichever lands first', async () => {
    for (let i = 0; i < rounds; i++) {
      const v = await prisma.voucher.create({
        data: {
          code: `T${randomUUID().slice(0, 8).toUpperCase()}`,
          discountType: 'FIXED' as never,
          value: 5000,
        },
      });
      const orderId = randomUUID();
      const customerId = randomUUID();

      const results = await race([
        () =>
          repo.redeemAtomic(
            { voucherId: v.id, voucherCode: v.code, customerId, orderId },
            () => 5000,
          ),
        () => repo.releaseAtomic(orderId, { voucherId: v.id, voucherCode: v.code, customerId }),
      ]);

      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      const after = await prisma.voucher.findUniqueOrThrow({ where: { id: v.id } });
      expect(after.usedCount).toBe(0);
      const rows = await prisma.voucherRedemption.findMany({ where: { orderId } });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.releasedAt).not.toBeNull();
    }
  });

  it('a redeem landing after the release burns nothing', async () => {
    const v = await prisma.voucher.create({
      data: { code: `L${randomUUID().slice(0, 8).toUpperCase()}`, discountType: 'FIXED' as never, value: 5000 },
    });
    const orderId = randomUUID();
    const customerId = randomUUID();

    await expect(
      repo.releaseAtomic(orderId, { voucherId: v.id, voucherCode: v.code, customerId }),
    ).resolves.toBeNull();
    const late = await repo.redeemAtomic(
      { voucherId: v.id, voucherCode: v.code, customerId, orderId },
      () => 5000,
    );

    expect(late.discountApplied).toBe(0);
    expect((await prisma.voucher.findUniqueOrThrow({ where: { id: v.id } })).usedCount).toBe(0);
  });
});
