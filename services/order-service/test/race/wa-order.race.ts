import { randomUUID } from 'node:crypto';

import { CreateOrderData } from '../../src/application/ports/order.repository';
import { DuplicateCheckoutError, StaleOrderStatusError } from '../../src/domain/errors';
import { OrderStatus } from '../../src/domain/order-status';
import { OrderPrismaRepository } from '../../src/infrastructure/prisma/order.prisma.repository';
import { describeRace, freshPrisma, race } from './db';

/*
 * WhatsApp ordering (HD-3) on real Postgres. Two taps of one summary are two place calls with one
 * `wa:<quoteId>` key: the unique index must let exactly one order through whatever method each
 * tap chose, and the loser must find the winner (which place answers). Two BATAL of one order:
 * one cancellation, one reversal owed.
 */
describeRace('WhatsApp orders on real Postgres', () => {
  let drop: () => Promise<void>;
  let prisma: Awaited<ReturnType<typeof freshPrisma>>['prisma'];
  let repo: OrderPrismaRepository;

  beforeAll(async () => {
    const db = await freshPrisma();
    drop = db.drop;
    prisma = db.prisma;
    repo = new OrderPrismaRepository(prisma as never);
  });
  afterAll(async () => drop?.());

  const data = (customerId: string, key: string, method: 'CASH' | 'QRIS'): CreateOrderData => ({
    id: randomUUID(),
    orderNumber: `HM-${randomUUID()}`,
    trackingToken: randomUUID(),
    customerId,
    depotId: null,
    subtotal: 40_000,
    deliveryFee: 10_000,
    discount: 0,
    total: 50_000,
    recipientName: 'Pelanggan WhatsApp',
    phone: '6281234567890',
    addressLine: 'Jl. Merdeka 10',
    city: 'Bekasi',
    postalCode: null,
    latitude: -6.25,
    longitude: 106.92,
    notes: null,
    idempotencyKey: key,
    waPaymentMethod: method,
    items: [],
  });

  it('two taps of one summary, different methods: one order, and the loser reads the winner', async () => {
    for (let i = 0; i < 20; i++) {
      const customerId = randomUUID();
      const key = `wa:${randomUUID()}`;
      const [cash, qris] = await race([
        () => repo.create(data(customerId, key, 'CASH')),
        () => repo.create(data(customerId, key, 'QRIS')),
      ]);
      expect([cash.status, qris.status].sort()).toEqual(['fulfilled', 'rejected']);
      const loser = (cash.status === 'rejected' ? cash : qris) as PromiseRejectedResult;
      expect(loser.reason).toBeInstanceOf(DuplicateCheckoutError);
      expect(await prisma.order.count({ where: { customerId } })).toBe(1);
      const winner = await repo.findByIdempotencyKey(customerId, key);
      expect(winner?.waPaymentMethod).toBe(cash.status === 'fulfilled' ? 'CASH' : 'QRIS');
    }
  });

  it('two BATAL of one order: one cancellation, one PAYMENT_REVERSAL owed', async () => {
    for (let i = 0; i < 20; i++) {
      const o = await repo.create(data(randomUUID(), `wa:${randomUUID()}`, 'CASH'));
      const cancel = () =>
        repo.applyStatus(o.id, OrderStatus.CREATED, OrderStatus.CANCELLED, o.customerId, 'Dibatalkan pelanggan lewat WhatsApp', undefined, undefined, undefined, [
          { topic: 'PAYMENT_REVERSAL', orderId: o.id },
        ]);
      const [a, b] = await race([cancel, cancel]);
      expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
      expect(((a.status === 'rejected' ? a : b) as PromiseRejectedResult).reason).toBeInstanceOf(StaleOrderStatusError);
      expect(await prisma.outboxMessage.count({ where: { orderId: o.id, topic: 'PAYMENT_REVERSAL' } })).toBe(1);
    }
  });

  it('the column takes CASH, QRIS and null only', async () => {
    const o = await repo.create(data(randomUUID(), `wa:${randomUUID()}`, 'QRIS'));
    expect((await repo.findById(o.id))?.waPaymentMethod).toBe('QRIS');
    await expect(prisma.$executeRawUnsafe(`UPDATE "orders" SET "waPaymentMethod" = 'cash' WHERE id = '${o.id}'`)).rejects.toThrow();
    await prisma.$executeRawUnsafe(`UPDATE "orders" SET "waPaymentMethod" = NULL WHERE id = '${o.id}'`);
    expect((await repo.findById(o.id))?.waPaymentMethod).toBeNull();
  });
});
