import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { encodeCursor } from '@hydromart/platform';
import { CartPrismaRepository } from '../../src/infrastructure/prisma/cart.prisma.repository';
import { SubscriptionPrismaRepository } from '../../src/infrastructure/prisma/subscription.prisma.repository';
import { OrderPrismaRepository } from '../../src/infrastructure/prisma/order.prisma.repository';
import { ANONYMOUS_CUSTOMER_ID } from '../../src/domain/anonymous';
import { StaleOrderStatusError } from '../../src/domain/errors';
import { OrderStatus } from '../../src/domain/order-status';
import { CreateOrderData } from '../../src/application/ports/order.repository';
import {
  DuplicateCheckoutError,
  OrderAlreadyVoidedError,
  ReportRangeTooLargeError,
} from '../../src/domain/errors';

// Unit-tests the order-service Prisma repositories against per-model jest.fn() mocks of
// PrismaService. No real database, no testcontainers: each test asserts the EXACT prisma
// call args and the row->record (money) mapping. Mirrors
// services/auth-service/test/unit/prisma-repositories.spec.ts.

/** Prisma Decimal stand-in: only .toNumber() is consumed by the mappers. */
const dec = (n: number) => ({ toNumber: () => n });

describe('CartPrismaRepository', () => {
  const model = {
    findMany: jest.fn(),
    findUnique: jest.fn(),
    upsert: jest.fn(),
    deleteMany: jest.fn(),
  };
  const prisma = { cartItem: model } as unknown as PrismaService;
  const repo = new CartPrismaRepository(prisma);
  const row = { id: 'ci-1', customerId: 'cust-1', productId: 'p-1', quantity: 2 };

  beforeEach(() => jest.clearAllMocks());

  it('lists a customer cart oldest-first', async () => {
    model.findMany.mockResolvedValue([row]);
    expect(await repo.findByCustomer('cust-1')).toEqual([row]);
    expect(model.findMany).toHaveBeenCalledWith({
      where: { customerId: 'cust-1' },
      orderBy: { createdAt: 'asc' },
    });
  });

  it('finds one item by the compound key, null on miss', async () => {
    model.findUnique.mockResolvedValue(null);
    expect(await repo.findItem('cust-1', 'p-1')).toBeNull();
    expect(model.findUnique).toHaveBeenCalledWith({
      where: { customerId_productId: { customerId: 'cust-1', productId: 'p-1' } },
    });
  });

  it('upserts quantity by the compound key', async () => {
    model.upsert.mockResolvedValue(row);
    expect(await repo.upsert('cust-1', 'p-1', 3)).toEqual(row);
    expect(model.upsert).toHaveBeenCalledWith({
      where: { customerId_productId: { customerId: 'cust-1', productId: 'p-1' } },
      create: { customerId: 'cust-1', productId: 'p-1', quantity: 3 },
      update: { quantity: 3 },
    });
  });

  it('removes one product and clears the whole cart', async () => {
    await repo.remove('cust-1', 'p-1');
    expect(model.deleteMany).toHaveBeenCalledWith({
      where: { customerId: 'cust-1', productId: 'p-1' },
    });
    await repo.clear('cust-1');
    expect(model.deleteMany).toHaveBeenLastCalledWith({ where: { customerId: 'cust-1' } });
  });
});

describe('SubscriptionPrismaRepository', () => {
  const model = {
    create: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    groupBy: jest.fn(),
  };
  const $queryRaw = jest.fn();
  const prisma = { subscription: model, $queryRaw } as unknown as PrismaService;
  const repo = new SubscriptionPrismaRepository(prisma);

  /**
   * D4: cancel is terminal, so cancelled plans used to pile up in the customer's list
   * forever — an unbounded read that grows for the life of the account. Live plans stay
   * unbounded on purpose (hiding one would hide a standing charge); cancelled ones do not.
   */
  it('returns every live plan but only the recent few cancelled ones', async () => {
    model.findMany.mockResolvedValue([]);
    await repo.listByCustomer('cust-1');

    const [live, cancelled] = model.findMany.mock.calls.map((c) => c[0]);
    expect(live).toMatchObject({ where: { customerId: 'cust-1', status: { not: 'CANCELLED' } } });
    expect(live.take).toBeUndefined();
    expect(cancelled).toMatchObject({
      where: { customerId: 'cust-1', status: 'CANCELLED' },
      take: 5,
    });
  });

  // D4: status and schedule in ONE write. Two would leave a window where the plan is
  // ACTIVE holding a due date in the past — and the sweep runs on a timer, so that window
  // is exactly long enough for it to place the delivery the resume was meant to postpone.
  it('resumes by writing status and schedule together', async () => {
    model.update.mockResolvedValue({ ...row, status: 'ACTIVE' });
    const when = new Date('2026-08-18T00:00:00Z');
    await repo.resume('sub-1', when);
    expect(model.update).toHaveBeenCalledWith({
      where: { id: 'sub-1' },
      data: { status: 'ACTIVE', nextDeliveryAt: when },
    });
  });

  const row = {
    id: 'sub-1',
    customerId: 'cust-1',
    productId: 'p-1',
    productName: 'Galon 19L',
    unit: 'galon',
    volumeMl: 19000,
    isGallon: true,
    quantity: 2,
    frequency: 'WEEKLY',
    status: 'ACTIVE',
    nextDeliveryAt: new Date('2026-02-01'),
    recipientName: 'Budi',
    phone: '+62800',
    addressLine: 'Jl. Air 1',
    city: 'Jakarta',
    province: 'DKI',
    postalCode: null,
    latitude: null,
    longitude: null,
    notes: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
  };

  beforeEach(() => jest.clearAllMocks());

  it('creates and maps frequency/status to the union types', async () => {
    model.create.mockResolvedValue(row);
    const out = await repo.create({
      customerId: 'cust-1',
      productId: 'p-1',
      productName: 'Galon 19L',
      unit: 'galon',
      quantity: 2,
      frequency: 'WEEKLY',
      nextDeliveryAt: row.nextDeliveryAt,
      recipientName: 'Budi',
      phone: '+62800',
      addressLine: 'Jl. Air 1',
      city: 'Jakarta',
      province: 'DKI',
      postalCode: null,
      latitude: null,
      longitude: null,
      notes: null,
    });
    expect(out.frequency).toBe('WEEKLY');
    expect(out.status).toBe('ACTIVE');
    expect(model.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ productId: 'p-1' }),
    });
  });

  it('finds by id, null on miss', async () => {
    model.findUnique.mockResolvedValue(null);
    expect(await repo.findById('nope')).toBeNull();
    expect(model.findUnique).toHaveBeenCalledWith({ where: { id: 'nope' } });
  });

  // Inverted by D4, and the reason is the point: this pinned ONE unbounded query over
  // every subscription the customer ever had, cancelled ones included, forever. The list
  // is now two reads — live (unbounded, by design) and cancelled (bounded) — asserted in
  // its own test above. What survives here is the ordering and the mapping.
  it('lists a customer subscriptions newest-first', async () => {
    model.findMany.mockResolvedValue([row]);
    const out = await repo.listByCustomer('cust-1');
    expect(out).toHaveLength(2); // one row per read, both mocked to the same list
    expect(model.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { createdAt: 'desc' } }),
    );
  });

  /**
   * D8: the sweep places a real order per row — routing, pricing, stock reservation and a
   * notification each — serially, inside one request. Unbounded, a backlog is work the tick
   * cannot finish, and it dies partway with nothing recording where it stopped.
   */
  it('claims a bounded batch of due subscriptions, oldest first', async () => {
    model.findMany.mockResolvedValue([]);
    const now = new Date('2026-08-21T00:00:00Z');
    await repo.findDue(now);
    expect(model.findMany).toHaveBeenCalledWith({
      where: { status: 'ACTIVE', nextDeliveryAt: { lte: now } },
      // id breaks ties so paging past held plans (offset) never repeats or skips a row
      orderBy: [{ nextDeliveryAt: 'asc' }, { id: 'asc' }],
      skip: 0,
      take: 100,
    });
  });

  it('pages past plans the sweep left out (offset)', async () => {
    model.findMany.mockResolvedValue([]);
    await repo.findDue(new Date('2026-08-21T00:00:00Z'), 100, 200);
    expect(model.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 200, take: 100 }));
  });

  it('lets the caller shrink the due batch', async () => {
    model.findMany.mockResolvedValue([]);
    await repo.findDue(new Date('2026-08-21T00:00:00Z'), 10);
    expect(model.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 10 }));
  });

  // Inverted by D8: this pinned a due query with NO `take`, i.e. it asserted the unbounded
  // read as the contract. The predicate is what it was really guarding and that survives
  // here; the bound is asserted above.
  it('finds ACTIVE subscriptions due at or before now', async () => {
    model.findMany.mockResolvedValue([row]);
    const now = new Date('2026-02-01');
    await repo.findDue(now);
    expect(model.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { status: 'ACTIVE', nextDeliveryAt: { lte: now } } }),
    );
  });

  it('sets status and advances the next delivery date', async () => {
    model.update.mockResolvedValue(row);
    await repo.setStatus('sub-1', 'PAUSED');
    expect(model.update).toHaveBeenCalledWith({
      where: { id: 'sub-1' },
      data: { status: 'PAUSED' },
    });
    const due = new Date('2026-02-01');
    const next = new Date('2026-02-08');
    model.updateMany.mockResolvedValue({ count: 1 });
    // H-3: the schedule only moves from the date the sweep read it at, so one due
    // delivery advances once however many sweeps are looking at it.
    await expect(repo.advance('sub-1', due, next)).resolves.toBe(true);
    expect(model.updateMany).toHaveBeenCalledWith({
      where: { id: 'sub-1', status: 'ACTIVE', nextDeliveryAt: due },
      // D2: a delivery that landed clears the failure run in the SAME write that moves the
      // schedule. Two writes could leave a plan advanced but still counted as failing, and
      // the next outage would then be measured from a number that was never true.
      data: { nextDeliveryAt: next, failureCount: 0, lastFailure: null, lastFailureAt: null },
    });

    model.updateMany.mockResolvedValue({ count: 0 });
    await expect(repo.advance('sub-1', due, next)).resolves.toBe(false);
  });

  // D2: consecutive, and capped in length — `lastFailure` carries whatever a downstream
  // threw, and an unbounded upstream message must not become an unbounded column write.
  it('counts a failed cycle with its reason, truncated', async () => {
    model.update.mockResolvedValue({ failureCount: 2 });
    const at = new Date('2026-08-21T00:00:00Z');
    await expect(repo.recordFailure('sub-1', 'x'.repeat(900), at)).resolves.toBe(2);
    const call = model.update.mock.calls.at(-1)![0];
    expect(call.where).toEqual({ id: 'sub-1' });
    expect(call.data.failureCount).toEqual({ increment: 1 });
    expect(call.data.lastFailureAt).toBe(at);
    expect(call.data.lastFailure).toHaveLength(500);
  });

  it('summarizes the active network, sorted by subscriber count desc', async () => {
    model.groupBy.mockResolvedValue([
      { productName: 'Galon 19L', frequency: 'WEEKLY', _count: { _all: 2 } },
      { productName: 'Botol 600ml', frequency: 'MONTHLY', _count: { _all: 5 } },
    ]);
    $queryRaw.mockResolvedValue([{ count: BigInt(2) }]);
    const out = await repo.networkSummary();
    expect(out.activeSubscriptions).toBe(7);
    expect(out.activeSubscribers).toBe(2);
    expect(out.plans[0].subscribers).toBe(5); // sorted desc
    expect(model.groupBy).toHaveBeenCalledWith({
      by: ['productName', 'frequency'],
      where: { status: 'ACTIVE' },
      _count: { _all: true },
    });
    // COUNT(DISTINCT) in Postgres — a page bound must not be able to lower the count.
    expect($queryRaw).toHaveBeenCalledTimes(1);
  });

  it('reports zero subscribers when the count query comes back empty', async () => {
    model.groupBy.mockResolvedValue([]);
    $queryRaw.mockResolvedValue([]);
    expect((await repo.networkSummary()).activeSubscribers).toBe(0);
  });
});

describe('OrderPrismaRepository', () => {
  const order = {
    create: jest.fn(),
    findUnique: jest.fn(),
    findUniqueOrThrow: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    groupBy: jest.fn(),
    aggregate: jest.fn(),
  };
  const orderReview = { create: jest.fn(), findUnique: jest.fn(), aggregate: jest.fn() };
  const orderItem = { groupBy: jest.fn() };
  const orderStatusHistory = { create: jest.fn() };
  const $queryRaw = jest.fn();
  // H-10: the order write and its outbox rows go in one transaction. Promise.all so a
  // rejected op (the P2002 / P2025 cases below) still reaches the repository's catch.
  const outboxMessage = { create: jest.fn() };
  const webhookEventOutbox = { create: jest.fn() };
  // An interactive transaction (voidWalkIn) gets the same models back as its client.
  const $transaction = jest.fn((ops: unknown) =>
    typeof ops === 'function'
      ? (ops as (tx: unknown) => unknown)({ order, orderStatusHistory, outboxMessage, webhookEventOutbox })
      : Promise.all(ops as unknown[]),
  );
  const prisma = {
    order,
    orderReview,
    orderItem,
    orderStatusHistory,
    outboxMessage,
    webhookEventOutbox,
    $transaction,
    $queryRaw,
  } as unknown as PrismaService;
  const repo = new OrderPrismaRepository(prisma);

  const orderRow = () => ({
    id: 'ord-1',
    orderNumber: 'ORD-0001',
    customerId: 'cust-1',
    depotId: 'depot-1',
    status: 'CREATED',
    subtotal: dec(100000),
    deliveryFee: dec(5000),
    discount: dec(2000),
    total: dec(103000),
    recipientName: 'Budi',
    phone: '+62800',
    addressLine: 'Jl. Air 1',
    city: 'Jakarta',
    province: 'DKI',
    postalCode: '12345',
    latitude: -6.2,
    longitude: 106.8,
    notes: null,
    deliveryWindow: null,
    scheduledFor: null,
    taxAmount: dec(0),
    taxPercent: null,
    driverName: null,
    driverPhone: null,
    estimatedArrivalAt: null,
    items: [
      {
        id: 'it-1',
        productId: 'p-1',
        productName: 'Galon 19L',
        sku: 'G19',
        unit: 'galon',
        volumeMl: 19000,
        isGallon: true,
        unitPrice: dec(20000),
        quantity: 5,
        lineTotal: dec(100000),
      },
    ],
    history: [
      { status: 'CREATED', changedBy: null, note: null, createdAt: new Date('2026-01-01') },
    ],
    review: null,
    // Deliberately NOT equal to createdAt/updatedAt: the point of the column is that it is
    // a third clock, and a fixture where all three match cannot tell them apart.
    statusChangedAt: new Date('2026-01-03'),
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-02'),
  });

  const createData: CreateOrderData = {
    orderNumber: 'ORD-0001',
    trackingToken: 'track-token-0001',
    customerId: 'cust-1',
    depotId: 'depot-1',
    subtotal: 100000,
    deliveryFee: 5000,
    discount: 2000,
    total: 103000,
    recipientName: 'Budi',
    phone: '+62800',
    addressLine: 'Jl. Air 1',
    city: 'Jakarta',
    province: 'DKI',
    postalCode: '12345',
    latitude: -6.2,
    longitude: 106.8,
    notes: null,
    items: [
      {
        productId: 'p-1',
        productName: 'Galon 19L',
        sku: 'G19',
        unit: 'galon',
        volumeMl: 19000,
        isGallon: true,
        unitPrice: 20000,
        quantity: 5,
        lineTotal: 100000,
      },
    ],
  };

  beforeEach(() => jest.clearAllMocks());

  it('creates an order (status CREATED + seeded history) and maps money to numbers', async () => {
    order.create.mockResolvedValue(orderRow());
    const out = await repo.create(createData);
    expect(out.total).toBe(103000);
    expect(out.subtotal).toBe(100000);
    expect(out.discount).toBe(2000);
    expect(out.items[0].lineTotal).toBe(100000);
    expect(out.items[0].unitPrice).toBe(20000);
    expect(out.reviewed).toBe(false);
    expect(out.status).toBe(OrderStatus.CREATED);
    expect(order.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        orderNumber: 'ORD-0001',
        status: OrderStatus.CREATED,
        items: { create: createData.items },
        history: { create: { status: OrderStatus.CREATED } },
      }),
      include: expect.any(Object),
    });
  });

  it('passes through a pre-generated id when supplied', async () => {
    order.create.mockResolvedValue(orderRow());
    await repo.create({ ...createData, id: 'preset-id' });
    expect(order.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ id: 'preset-id' }),
      include: expect.any(Object),
    });
  });

  // B-13. The unique index is the guard; this is the translation that lets the service
  // recognise it and answer with the order the winning attempt placed.
  it('translates the idempotency-key unique violation into DuplicateCheckoutError', async () => {
    order.create.mockRejectedValue(
      Object.assign(new Error('unique'), {
        code: 'P2002',
        meta: { target: ['customerId', 'idempotencyKey'] },
      }),
    );
    await expect(repo.create(createData)).rejects.toBeInstanceOf(DuplicateCheckoutError);
  });

  it('rethrows a unique violation on any other column', async () => {
    // An orderNumber collision (H-12) is ours, not the caller's — swallowing it as a
    // duplicate checkout would hand the caller somebody else's order.
    const clash = Object.assign(new Error('unique'), {
      code: 'P2002',
      meta: { target: 'orders_orderNumber_key' },
    });
    order.create.mockRejectedValue(clash);
    await expect(repo.create(createData)).rejects.toBe(clash);
  });

  it('rethrows a non-unique database failure', async () => {
    const boom = Object.assign(new Error('down'), { code: 'P1001' });
    order.create.mockRejectedValue(boom);
    await expect(repo.create(createData)).rejects.toBe(boom);
  });

  it('rethrows a rejection that carries no error object at all', async () => {
    order.create.mockRejectedValue('connection reset');
    await expect(repo.create(createData)).rejects.toBe('connection reset');
  });

  it('rethrows a P2002 that names no column', async () => {
    const vague = Object.assign(new Error('unique'), { code: 'P2002' });
    order.create.mockRejectedValue(vague);
    await expect(repo.create(createData)).rejects.toBe(vague);
  });

  // H-10: the effects a transition earns are written in the SAME transaction as it, so an
  // order cannot end up COMPLETED with its stock consume and owner credit owed to nobody.
  it('writes the outbox rows alongside the status change, in one transaction', async () => {
    order.update.mockResolvedValue({ ...orderRow(), status: 'COMPLETED' });
    await repo.applyStatus(
      'ord-1',
      OrderStatus.DELIVERED,
      OrderStatus.COMPLETED,
      'staff',
      null,
      undefined,
      undefined,
      undefined,
      [
        { topic: 'INVENTORY_CONSUME', orderId: 'ord-1' },
        { topic: 'FRANCHISE_REVENUE', orderId: 'ord-1' },
      ],
    );
    expect($transaction).toHaveBeenCalledTimes(1);
    expect(outboxMessage.create).toHaveBeenCalledTimes(2);
    expect(outboxMessage.create).toHaveBeenCalledWith({
      data: { topic: 'INVENTORY_CONSUME', orderId: 'ord-1' },
    });
  });

  /*
   * B3. The stalled-order sweep cancels by how old an order IS, not by how long it has been
   * stuck: `findStaleIn` filters on `createdAt`. For CONFIRMED/PREPARING those are not the
   * same question — an order placed 25 hours ago and accepted by the depot one minute ago
   * is already past `stalledHours`, so the next tick auto-cancels it and releases stock out
   * from under a depot that had just started work.
   *
   * The column is written here, one release before the sweep reads it (B3b).
   */
  // 2026-11-20: the customer's address change is a compare-and-set on depot AND status, with
  // the history row in the same write.
  it('changes the address only while the order is still at its depot and status', async () => {
    order.update.mockResolvedValue(orderRow());
    const address = {
      recipientName: 'Budi',
      phone: '0811',
      addressLine: 'Jl. Dago 99',
      city: 'Bandung',
      province: 'Jawa Barat',
      postalCode: null,
      latitude: -6.91,
      longitude: 107.61,
      notes: 'pagar biru',
    };
    await repo.changeAddressIf('ord-1', 'depot-1', OrderStatus.CONFIRMED, address, 'cust-1', 'Alamat diubah');
    const arg = order.update.mock.calls.at(-1)![0];
    expect(arg.where).toEqual({ id: 'ord-1', depotId: 'depot-1', status: 'CONFIRMED' });
    expect(arg.data).toMatchObject({
      addressLine: 'Jl. Dago 99',
      latitude: -6.91,
      history: { create: { status: 'CONFIRMED', changedBy: 'cust-1', note: 'Alamat diubah' } },
    });
    expect(arg.data.statusChangedAt).toBeUndefined();
    await repo.changeAddressIf('ord-1', 'depot-1', OrderStatus.CONFIRMED, { ...address, province: undefined }, 'c', 'x');
    expect(order.update.mock.calls.at(-1)![0].data.province).toBeNull();

    order.update.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'P2025' }));
    await expect(
      repo.changeAddressIf('ord-1', 'depot-1', OrderStatus.CONFIRMED, address, 'cust-1', 'x'),
    ).rejects.toBeInstanceOf(StaleOrderStatusError);
    order.update.mockRejectedValueOnce(new Error('db down'));
    await expect(
      repo.changeAddressIf('ord-1', 'depot-1', OrderStatus.CONFIRMED, address, 'cust-1', 'x'),
    ).rejects.toThrow('db down');
  });

  it('stamps when the order entered its new status, not just that it moved', async () => {
    order.update.mockResolvedValue({ ...orderRow(), status: 'CONFIRMED' });
    await repo.applyStatus('ord-1', OrderStatus.CREATED, OrderStatus.CONFIRMED, 'staff', null);
    const data = order.update.mock.calls.at(-1)![0].data;
    expect(data.statusChangedAt).toBeInstanceOf(Date);
  });

  /*
   * A void is a status transition that does NOT go through `applyStatus`. A column only
   * some transitions write is worse than no column: it reads as fresh for exactly the rows
   * nothing ever touched.
   */
  it('stamps it on a void too, with the void time itself', async () => {
    order.updateMany.mockResolvedValue({ count: 1 });
    order.findUnique.mockResolvedValue(orderRow());
    const at = new Date('2026-08-22T04:00:00.000Z');
    await repo.voidWalkIn('ord-1', 'salah input', 'cashier-1', at);
    expect(order.updateMany.mock.calls.at(-1)![0].data).toMatchObject({ statusChangedAt: at });
  });

  it('writes the outbox rows alongside a walk-in, which is born COMPLETED', async () => {
    order.create.mockResolvedValue(orderRow());
    await repo.create({
      ...createData,
      status: OrderStatus.COMPLETED,
      isWalkIn: true,
      outbox: [{ topic: 'INVENTORY_CONSUME', orderId: 'ord-1' }],
    });
    expect(outboxMessage.create).toHaveBeenCalledWith({
      data: { topic: 'INVENTORY_CONSUME', orderId: 'ord-1' },
    });
  });

  // HD-17B: every transition raises an event, written in the same transaction as the change.
  it('writes order.created with the order, and order.status_changed with its history row', async () => {
    order.create.mockResolvedValue(orderRow());
    await repo.create({ ...createData, id: 'ord-9' });
    expect(webhookEventOutbox.create.mock.calls.at(-1)![0].data).toMatchObject({
      event: 'order.created',
      eventId: 'order.created:ord-9',
      payload: { orderId: 'ord-9', depotId: 'depot-1', channel: 'ONLINE', status: 'CREATED' },
    });
    expect(order.create.mock.calls.at(-1)![0].data.id).toBe('ord-9');
    await repo.create(createData);
    expect(order.create.mock.calls.at(-1)![0].data.id).toEqual(expect.any(String));

    order.update.mockResolvedValue({ ...orderRow(), status: 'CONFIRMED', isWalkIn: true });
    await repo.applyStatus('ord-1', OrderStatus.CREATED, OrderStatus.CONFIRMED, 'staff', null);
    const historyId = order.update.mock.calls.at(-1)![0].data.history.create.id;
    const sent = webhookEventOutbox.create.mock.calls.at(-1)![0].data;
    expect(sent.eventId).toBe('order.status_changed:ord-1:' + historyId);
    expect(sent.payload).toMatchObject({
      channel: 'WALK_IN',
      from: 'CREATED',
      to: 'CONFIRMED',
      status: 'CONFIRMED',
    });
  });

  // Removing the outbox insert from the transaction must fail a test: the insert goes through the
  // transaction's own client (interactive) or is one of the array operations handed to it.
  it('writes every event through the transaction, never beside it', async () => {
    const sentinel = { sentinel: true };
    webhookEventOutbox.create.mockReturnValue(sentinel);
    order.create.mockResolvedValue(orderRow());
    await repo.create(createData);
    const ops = $transaction.mock.calls.at(-1)![0] as unknown[];
    expect(ops).toContain(sentinel);

    const txClient = {
      order: { update: jest.fn().mockResolvedValue({ ...orderRow(), depotId: 'depot-NEW', isWalkIn: false }) },
      outboxMessage: { create: jest.fn() },
      webhookEventOutbox: { create: jest.fn() },
    };
    const outer = webhookEventOutbox.create.mock.calls.length;
    $transaction.mockImplementationOnce((fn: unknown) => (fn as (tx: unknown) => unknown)(txClient));
    await repo.applyStatus('ord-1', OrderStatus.CREATED, OrderStatus.CONFIRMED, 'staff', null);
    expect(webhookEventOutbox.create.mock.calls.length).toBe(outer);
    // Built from the row the update returned, not from an earlier read.
    expect(txClient.webhookEventOutbox.create.mock.calls[0][0].data.payload.depotId).toBe('depot-NEW');

    const voidTx = {
      order: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn().mockResolvedValue({ depotId: 'd', isWalkIn: true }) },
      orderStatusHistory: { create: jest.fn() },
      outboxMessage: { create: jest.fn() },
      webhookEventOutbox: { create: jest.fn() },
    };
    $transaction.mockImplementationOnce((fn: unknown) => (fn as (tx: unknown) => unknown)(voidTx));
    order.findUnique.mockResolvedValue(orderRow());
    await repo.voidWalkIn('ord-1', 'x', 'c', new Date());
    expect(voidTx.webhookEventOutbox.create).toHaveBeenCalledTimes(1);
    webhookEventOutbox.create.mockReset();
  });

  it('a void raises order.status_changed COMPLETED to VOIDED in its own transaction', async () => {
    order.updateMany.mockResolvedValue({ count: 1 });
    order.findUnique
      .mockResolvedValueOnce({ depotId: 'depot-1', isWalkIn: true })
      .mockResolvedValue(orderRow());
    const at = new Date('2026-08-22T04:00:00.000Z');
    await repo.voidWalkIn('ord-1', 'salah input', 'cashier-1', at);
    expect(webhookEventOutbox.create.mock.calls.at(-1)![0].data).toMatchObject({
      event: 'order.status_changed',
      occurredAt: at,
      payload: { from: 'COMPLETED', to: 'VOIDED', channel: 'WALK_IN', depotId: 'depot-1' },
    });
    // A row that vanished between the two statements still voids, as the counter sale it was.
    order.findUnique.mockResolvedValueOnce(null).mockResolvedValue(orderRow());
    await repo.voidWalkIn('ord-1', 'salah input', 'cashier-1', at);
    expect(webhookEventOutbox.create.mock.calls.at(-1)![0].data.payload).toMatchObject({
      depotId: null,
      channel: 'WALK_IN',
    });
  });

  it('finds the order a previous attempt placed under an idempotency key', async () => {
    order.findUnique.mockResolvedValue(orderRow());
    const found = await repo.findByIdempotencyKey('cust-1', 'key-1');
    expect(found?.id).toBe('ord-1');
    expect(order.findUnique).toHaveBeenCalledWith({
      where: { customerId_idempotencyKey: { customerId: 'cust-1', idempotencyKey: 'key-1' } },
      include: expect.any(Object),
    });
  });

  it('returns null when no attempt has used that key', async () => {
    order.findUnique.mockResolvedValue(null);
    await expect(repo.findByIdempotencyKey('cust-1', 'key-1')).resolves.toBeNull();
  });

  it('W14 · finds the counter sale a cashier already rang up under a key, and carries the cashier', async () => {
    order.findFirst.mockResolvedValue({ ...orderRow(), cashierId: 'c-1' });
    const found = await repo.findByCashierIdempotencyKey('c-1', 'key-1');
    expect(found?.cashierId).toBe('c-1');
    expect(order.findFirst).toHaveBeenCalledWith({
      where: {
        cashierId: 'c-1',
        idempotencyKey: 'key-1',
        isWalkIn: true,
        createdAt: { gte: expect.any(Date) },
      },
      include: expect.any(Object),
    });
    const bound = (order.findFirst.mock.calls[0][0] as { where: { createdAt: { gte: Date } } })
      .where.createdAt.gte;
    expect(Date.now() - bound.getTime()).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000 - 1000);
    expect(Date.now() - bound.getTime()).toBeLessThan(24 * 60 * 60 * 1000 + 60_000);
    order.findFirst.mockResolvedValue(null);
    await expect(repo.findByCashierIdempotencyKey('c-1', 'key-2')).resolves.toBeNull();
  });

  it('asks whether another paid order of the depot completed earlier in the window', async () => {
    const from = new Date('2026-12-03T17:00:00Z');
    const before = new Date('2026-12-04T02:27:00Z');
    order.findFirst.mockResolvedValue({ id: 'ord-0' });
    await expect(repo.completedEarlier('depot-1', from, before, 'ord-1')).resolves.toBe(true);
    expect(order.findFirst).toHaveBeenCalledWith({
      where: {
        depotId: 'depot-1',
        status: 'COMPLETED',
        total: { gt: 0 },
        statusChangedAt: { gte: from, lt: before },
        id: { not: 'ord-1' },
      },
      select: { id: true },
    });
    order.findFirst.mockResolvedValue(null);
    await expect(repo.completedEarlier('depot-1', from, before, 'ord-1')).resolves.toBe(false);
  });

  // #34
  it('answers the public tracking read from its own narrow select, no PII fields in it', async () => {
    order.findUnique.mockResolvedValue({
      orderNumber: 'HM-20261001-000001',
      status: 'ON_DELIVERY',
      city: 'Jakarta Selatan',
      driverName: 'Agus Setiawan',
      estimatedArrivalAt: new Date('2026-10-01T04:30:00.000Z'),
      history: [
        { status: 'CONFIRMED', createdAt: new Date('2026-10-01T02:00:00.000Z') },
        { status: 'ON_DELIVERY', createdAt: new Date('2026-10-01T04:00:00.000Z') },
      ],
    });

    const out = await repo.findByTrackingToken('tok-abc');

    expect(out).toEqual({
      orderNumber: 'HM-20261001-000001',
      status: 'ON_DELIVERY',
      city: 'Jakarta Selatan',
      driverFirstName: 'Agus', // first name only — never the full name or the phone
      estimatedArrivalAt: new Date('2026-10-01T04:30:00.000Z'),
      statusHistory: [
        { status: 'CONFIRMED', changedAt: new Date('2026-10-01T02:00:00.000Z') },
        { status: 'ON_DELIVERY', changedAt: new Date('2026-10-01T04:00:00.000Z') },
      ],
    });
    expect(order.findUnique).toHaveBeenCalledWith({
      where: { trackingToken: 'tok-abc' },
      select: expect.objectContaining({
        orderNumber: true,
        status: true,
        city: true,
        driverName: true,
        estimatedArrivalAt: true,
      }),
    });
    // The whole point of the narrow select: these never appear in the mocked call's shape.
    const select = order.findUnique.mock.calls.at(-1)![0].select;
    for (const field of ['recipientName', 'phone', 'addressLine', 'postalCode', 'driverPhone']) {
      expect(select).not.toHaveProperty(field);
    }
  });

  it('returns null, and null first-name, for an unknown token / no courier yet', async () => {
    order.findUnique.mockResolvedValue(null);
    await expect(repo.findByTrackingToken('nope')).resolves.toBeNull();

    order.findUnique.mockResolvedValue({
      orderNumber: 'HM-1',
      status: 'CONFIRMED',
      city: 'Bekasi',
      driverName: null,
      estimatedArrivalAt: null,
      history: [],
    });
    const out = await repo.findByTrackingToken('tok-2');
    expect(out?.driverFirstName).toBeNull();
  });

  // HD-4: internal readers only (the QRIS card, payment-service's receipt upload).
  it('reads the order behind a link with its buyer, and nothing for an unknown token', async () => {
    order.findUnique.mockResolvedValue({
      id: 'o-1',
      customerId: 'c-1',
      depotId: 'd-1',
      status: 'CREATED',
      waPaymentMethod: 'QRIS',
      total: { toNumber: () => 46000 },
    });
    await expect(repo.findTrackingSubject('tok-1')).resolves.toEqual({
      orderId: 'o-1',
      customerId: 'c-1',
      depotId: 'd-1',
      status: 'CREATED',
      waPaymentMethod: 'QRIS',
      total: 46000,
    });
    expect(order.findUnique.mock.calls.at(-1)![0].where).toEqual({ trackingToken: 'tok-1' });
    order.findUnique.mockResolvedValue({
      id: 'o-2',
      customerId: 'c-2',
      depotId: null,
      status: 'CREATED',
      waPaymentMethod: 'BOGUS',
      total: { toNumber: () => 1 },
    });
    expect((await repo.findTrackingSubject('tok-2'))?.waPaymentMethod).toBeNull();
    order.findUnique.mockResolvedValue(null);
    await expect(repo.findTrackingSubject('nope')).resolves.toBeNull();
  });

  it('finds an order by id, mapping reviewed=true when a review row exists', async () => {
    order.findUnique.mockResolvedValue({ ...orderRow(), review: { id: 'rev-1' } });
    const out = await repo.findById('ord-1');
    expect(out?.reviewed).toBe(true);
    /*
     * The column has been written on every transition since the SLA sweep needed it, and
     * has never once reached a read model. Nothing outside this service could tell
     * "confirmed forty minutes ago and still unclaimed" from "confirmed just now":
     * `updatedAt` moves for a note edit or a payment write, and `createdAt` never moves.
     */
    expect(out?.statusChangedAt).toEqual(new Date('2026-01-03'));
    expect(out?.createdAt).toEqual(new Date('2026-01-01'));
    expect(out?.updatedAt).toEqual(new Date('2026-01-02'));
    expect(order.findUnique).toHaveBeenCalledWith({
      where: { id: 'ord-1' },
      include: expect.any(Object),
    });
  });

  it('assigns a depot only while the order is still where it was read', async () => {
    order.updateMany.mockResolvedValue({ count: 1 });
    order.findUniqueOrThrow.mockResolvedValue({ ...orderRow(), depotId: 'depot-a' });
    const out = await repo.assignDepotIf('ord-1', null, null, 'depot-a');
    expect(out?.depotId).toBe('depot-a');
    expect(order.updateMany).toHaveBeenCalledWith({
      where: { id: 'ord-1', depotId: null },
      data: { depotId: 'depot-a' },
    });
    await repo.assignDepotIf('ord-1', 'depot-x', [OrderStatus.CONFIRMED], 'depot-a');
    expect(order.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'ord-1', depotId: 'depot-x', status: { in: ['CONFIRMED'] } },
      data: { depotId: 'depot-a' },
    });
  });

  it('returns null and writes nothing when the order moved since it was read', async () => {
    order.updateMany.mockResolvedValue({ count: 0 });
    expect(await repo.assignDepotIf('ord-1', null, null, 'depot-a')).toBeNull();
  });

  it('maps the booked slot and the recorded PPN onto the order record', async () => {
    order.findUnique.mockResolvedValue({
      ...orderRow(),
      scheduledFor: new Date('2026-09-01T02:00:00Z'),
      taxAmount: dec(2477),
      taxPercent: dec(11),
    });
    const out = await repo.findById('ord-1');
    expect(out?.scheduledFor).toEqual(new Date('2026-09-01T02:00:00Z'));
    expect(out?.taxAmount).toBe(2477);
    expect(out?.taxPercent).toBe(11);
  });

  it('moves a booked slot only while the order is still in an allowed status', async () => {
    order.updateMany.mockResolvedValue({ count: 1 });
    order.findUniqueOrThrow.mockResolvedValue({
      ...orderRow(),
      scheduledFor: new Date('2026-09-01T04:00:00Z'),
      deliveryWindow: '11.00-13.00',
    });
    const out = await repo.rescheduleSlot(
      'ord-1',
      new Date('2026-09-01T04:00:00Z'),
      '11.00-13.00',
      [OrderStatus.CREATED, OrderStatus.CONFIRMED],
    );
    expect(out.scheduledFor).toEqual(new Date('2026-09-01T04:00:00Z'));
    expect(order.updateMany).toHaveBeenCalledWith({
      where: { id: 'ord-1', status: { in: [OrderStatus.CREATED, OrderStatus.CONFIRMED] } },
      data: { scheduledFor: new Date('2026-09-01T04:00:00Z'), deliveryWindow: '11.00-13.00' },
    });
  });

  it('refuses to move a slot under an order that has left the allowed statuses', async () => {
    order.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      repo.rescheduleSlot('ord-1', new Date('2026-09-01T04:00:00Z'), '11.00-13.00', [
        OrderStatus.CREATED,
      ]),
    ).rejects.toBeInstanceOf(StaleOrderStatusError);
    expect(order.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it('filters the unrouted tray on a null depot, ignoring any depot set', async () => {
    order.findMany.mockResolvedValue([]);
    order.count.mockResolvedValue(0);
    await repo.search({ unrouted: true, depotIds: ['depot-a'], page: 1, limit: 10 });
    expect(order.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { depotId: null } }),
    );
  });

  /**
   * C6: the till lists its OWN sales, which is what makes the void endpoint reachable after
   * a refresh — before this the Batalkan button hung off React state, and a reload left the
   * endpoint reachable by no UI at all.
   *
   * Opt-in: absent means "either", so no existing list changes shape. That is the half
   * worth pinning, because a filter that leaked into every other query would quietly hide
   * delivery orders from the staff queue.
   */
  it('filters counter sales only when asked, and leaves every other list alone', async () => {
    order.findMany.mockResolvedValue([]);
    order.count.mockResolvedValue(0);

    await repo.search({ isWalkIn: true, depotIds: ['depot-a'], page: 1, limit: 10 });
    expect(order.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ isWalkIn: true }) }),
    );

    order.findMany.mockClear();
    await repo.search({ depotIds: ['depot-a'], page: 1, limit: 10 });
    const [call] = order.findMany.mock.calls;
    expect(Object.keys((call![0] as { where: Record<string, unknown> }).where)).not.toContain(
      'isWalkIn',
    );
  });

  it('can ask for delivery orders only', async () => {
    order.findMany.mockResolvedValue([]);
    order.count.mockResolvedValue(0);
    await repo.search({ isWalkIn: false, page: 1, limit: 10 });
    expect(order.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ isWalkIn: false }) }),
    );
  });

  it('batch-reads order totals in one selected findMany query', async () => {
    order.findMany.mockResolvedValue([
      {
        id: 'ord-1',
        orderNumber: 'HM-1',
        total: dec(103_000),
        depotId: 'depot-1',
        status: 'DELIVERED',
        customerId: 'cust-1',
      },
      {
        id: 'ord-2',
        orderNumber: 'HM-2',
        total: dec(47_500),
        depotId: null,
        status: 'CANCELLED',
        customerId: null,
      },
    ]);

    const result = await (
      repo as unknown as {
        findOrderValues(ids: string[]): Promise<
          {
            orderId: string;
            orderNumber: string;
            totalIdr: number;
            depotId: string | null;
            status: string;
          }[]
        >;
      }
    ).findOrderValues(['ord-1', 'ord-2', 'missing']);

    // AUTHZ-2: payment-service settles on the ORDER's depot, so the batch carries it. An
    // unassigned order answers null, and a depot-scoped caller is refused on that.
    // CA-2-34: the status travels too — payment-service refuses to REJECT a refund on a
    // cancelled order, and a payment row knows nothing about the order beyond its id.
    // PAY-4: and whose order it is, so payment-service can refuse somebody else's.
    expect(result).toEqual([
      {
        orderId: 'ord-1',
        customerId: 'cust-1',
        orderNumber: 'HM-1',
        totalIdr: 103_000,
        depotId: 'depot-1',
        status: 'DELIVERED',
      },
      {
        orderId: 'ord-2',
        customerId: null,
        orderNumber: 'HM-2',
        totalIdr: 47_500,
        depotId: null,
        status: 'CANCELLED',
      },
    ]);
    expect(order.findMany).toHaveBeenCalledTimes(1);
    expect(order.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['ord-1', 'ord-2', 'missing'] } },
      select: {
        id: true,
        orderNumber: true,
        total: true,
        depotId: true,
        status: true,
        customerId: true,
      },
    });
  });

  it('returns null when the order is not found', async () => {
    order.findUnique.mockResolvedValue(null);
    expect(await repo.findById('nope')).toBeNull();
  });

  it('searches with filters, pagination and count', async () => {
    order.findMany.mockResolvedValue([orderRow()]);
    order.count.mockResolvedValue(1);
    const out = await repo.search({
      customerId: 'cust-1',
      status: OrderStatus.CREATED,
      depotIds: ['depot-1'],
      page: 2,
      limit: 10,
    });
    expect(out.total).toBe(1);
    expect(out.items).toHaveLength(1);
    expect(order.findMany).toHaveBeenCalledWith({
      where: { customerId: 'cust-1', status: OrderStatus.CREATED, depotId: { in: ['depot-1'] } },
      include: expect.any(Object),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: 10,
      take: 10,
    });
    expect(order.count).toHaveBeenCalledWith({
      where: { customerId: 'cust-1', status: OrderStatus.CREATED, depotId: { in: ['depot-1'] } },
    });
  });

  // Audit F-12: HQ global search used to pull a page of orders and match the number in
  // the browser, so anything older than the last twenty was unfindable.
  it('matches an order-number term in the query, trimmed and case-insensitive', async () => {
    order.findMany.mockResolvedValue([]);
    order.count.mockResolvedValue(0);
    await repo.search({ orderNumber: ' hm-2026 ', page: 1, limit: 10 });
    expect(order.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orderNumber: { contains: 'hm-2026', mode: 'insensitive' } },
      }),
    );
  });

  it('reads a createdAt window half-open, as the reports do (flow 8c-1)', async () => {
    order.findMany.mockResolvedValue([]);
    order.count.mockResolvedValue(0);
    const from = new Date('2026-11-19T17:00:00.000Z');
    const to = new Date('2026-11-20T17:00:00.000Z');
    await repo.search({ depotIds: ['depot-a'], from, to, page: 1, limit: 10 });
    const where = { depotId: { in: ['depot-a'] }, createdAt: { gte: from, lt: to } };
    expect(order.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
    expect(order.count).toHaveBeenCalledWith({ where });
    await repo.search({ to, page: 1, limit: 10 });
    expect(order.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { createdAt: { lt: to } } }),
    );
    await repo.search({ from, page: 1, limit: 10 });
    expect(order.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { createdAt: { gte: from } } }),
    );
  });

  it('omits the order-number predicate when the term is blank', async () => {
    order.findMany.mockResolvedValue([]);
    order.count.mockResolvedValue(0);
    await repo.search({ orderNumber: '  ', page: 1, limit: 10 });
    expect(order.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {} }));
  });

  it('searches with an empty where when no filters are given', async () => {
    order.findMany.mockResolvedValue([]);
    order.count.mockResolvedValue(0);
    const out = await repo.search({ page: 1, limit: 20 });
    expect(order.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: {}, skip: 0, take: 20 }),
    );
    // A short page is the end of the list, so there is nothing to page on to.
    expect(out.nextCursor).toBeNull();
  });

  it('seeks past a cursor instead of skipping an offset, and hands the next one back', async () => {
    const rows = [
      { ...orderRow(), id: 'o-1' },
      { ...orderRow(), id: 'o-2' },
    ];
    order.findMany.mockResolvedValue(rows);
    order.count.mockResolvedValue(50);

    const out = await repo.search({ page: 9, limit: 2, cursor: encodeCursor('o-0') });

    // `page` is ignored once a cursor is given — honouring both would re-read or skip rows.
    expect(order.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: { id: 'o-0' }, skip: 1, take: 2 }),
    );
    expect(out.nextCursor).toBe(encodeCursor('o-2'));
  });

  // `subscriptionId: null` was added here in D1, and this assertion was inverted with it:
  // it previously pinned a `where` that made every scheduled delivery a sweep candidate.
  // The exclusion has to be in the query, so the query is where it is asserted.
  it('finds stale orders in the given statuses before a cutoff, oldest first, capped, and never a subscription delivery', async () => {
    order.findMany.mockResolvedValue([orderRow()]);
    const before = new Date('2026-01-05');
    await repo.findStaleIn([OrderStatus.CREATED, OrderStatus.CONFIRMED], before);
    expect(order.findMany).toHaveBeenCalledWith({
      where: {
        status: { in: [OrderStatus.CREATED, OrderStatus.CONFIRMED] },
        // B3b: how long it has been STUCK, not how old it is. `createdAt` answered a
        // different question, and the CONFIRMED/PREPARING window was asking this one.
        statusChangedAt: { lt: before },
        subscriptionId: null,
        // W2b + ORD-05: never an order the customer booked for a later day, read from the
        // validated `scheduledFor` instant and not the free-text label. Asserted as the literal
        // `where` because the shape IS the guarantee.
        OR: [{ scheduledFor: null }, { scheduledFor: { lt: before } }],
      },
      include: expect.any(Object),
      orderBy: { statusChangedAt: 'asc' },
      take: 500,
    });
  });

  it('drops the subscription exclusion when the D1 kill switch is off', async () => {
    order.findMany.mockResolvedValue([]);
    const before = new Date('2026-01-05');
    await repo.findStaleIn([OrderStatus.CREATED], before, undefined, false);
    // objectContaining on `where` would let a lingering `subscriptionId: null` through —
    // the exact thing this test is named for — so the key's ABSENCE is asserted directly.
    const where = order.findMany.mock.calls[0]![0]!.where;
    expect(where).not.toHaveProperty('subscriptionId');
    expect(order.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: [OrderStatus.CREATED] },
          statusChangedAt: { lt: before },
        }),
      }),
    );
  });

  /*
   * B3b. The whole point, stated as the case that used to be wrong: an order PLACED long
   * ago but ACCEPTED by the depot a minute ago is not stale. Under `createdAt` it was
   * swept on the very next tick — cancelled, and its stock released — out from under a
   * depot that had just started work on it.
   *
   * Asserted on the predicate rather than on a row, because the bug was the predicate: the
   * query never had a way to tell the two orders apart, so no fixture could have.
   */
  it('asks how long an order has been STUCK, never how old it is', async () => {
    order.findMany.mockResolvedValue([]);
    const before = new Date('2026-01-05');
    await repo.findStaleIn([OrderStatus.CONFIRMED, OrderStatus.PREPARING], before);
    const where = order.findMany.mock.calls.at(-1)![0].where;
    expect(where).not.toHaveProperty('createdAt');
    expect(where.statusChangedAt).toEqual({ lt: before });
  });

  it('drains the oldest-STUCK first, so a backlog cannot starve one order forever', async () => {
    order.findMany.mockResolvedValue([]);
    await repo.findStaleIn([OrderStatus.CREATED], new Date('2026-01-05'));
    expect(order.findMany.mock.calls.at(-1)![0].orderBy).toEqual({ statusChangedAt: 'asc' });
  });

  it('lets the caller shrink the stale-sweep batch', async () => {
    order.findMany.mockResolvedValue([]);
    await repo.findStaleIn([OrderStatus.CREATED], new Date('2026-01-05'), 25);
    expect(order.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 25 }));
  });

  it('short-circuits an empty status list without querying', async () => {
    order.findMany.mockClear();
    expect(await repo.findStaleIn([], new Date())).toEqual([]);
    expect(order.findMany).not.toHaveBeenCalled();
  });

  it('pages COMPLETED orders from the start (no cursor)', async () => {
    order.findMany.mockResolvedValue([orderRow()]);
    const out = await repo.findCompletedPage(null, 5);
    expect(out.nextCursor).toBeNull();
    expect(out.orders).toHaveLength(1);
    expect(order.findUnique).not.toHaveBeenCalled();
    expect(order.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 6, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    );
  });

  it('pages COMPLETED orders from a cursor and reports the next cursor when there is more', async () => {
    order.findUnique.mockResolvedValue({ createdAt: new Date('2026-01-01'), id: 'ord-0' });
    const rows = [orderRow(), { ...orderRow(), id: 'ord-2' }];
    order.findMany.mockResolvedValue(rows);
    const out = await repo.findCompletedPage('ord-0', 1);
    expect(out.orders).toHaveLength(1);
    expect(out.nextCursor).toBe('ord-2');
    expect(order.findUnique).toHaveBeenCalledWith({
      where: { id: 'ord-0' },
      select: { createdAt: true, id: true },
    });
  });

  // A fact about an order that is not a transition — "priced from the catalog because the
  // depot was unreachable". Reusing applyStatus would repeat the status on the timeline,
  // which staff read as something having happened twice.
  it('appendNote writes a history row without touching the order', async () => {
    await repo.appendNote('ord-1', OrderStatus.CONFIRMED, 'order-service', 'harga katalog');

    expect(orderStatusHistory.create).toHaveBeenCalledWith({
      data: {
        orderId: 'ord-1',
        status: OrderStatus.CONFIRMED,
        changedBy: 'order-service',
        note: 'harga katalog',
      },
    });
    expect(order.update).not.toHaveBeenCalled();
  });

  it('applies a status transition and appends history (no driver name)', async () => {
    order.update.mockResolvedValue({ ...orderRow(), status: 'CONFIRMED' });
    const out = await repo.applyStatus(
      'ord-1',
      OrderStatus.CREATED,
      OrderStatus.CONFIRMED,
      'admin-1',
      'ok',
    );
    expect(out.status).toBe(OrderStatus.CONFIRMED);
    // H-4: the status the caller read is part of the WHERE, so a transition computed
    // against a stale row matches nothing instead of overwriting the newer one.
    expect(order.update).toHaveBeenCalledWith({
      where: { id: 'ord-1', status: OrderStatus.CREATED },
      data: {
        status: OrderStatus.CONFIRMED,
        // B3: every transition now stamps when the order entered the status it is in.
        statusChangedAt: expect.any(Date),
        history: { create: { id: expect.any(String), status: OrderStatus.CONFIRMED, changedBy: 'admin-1', note: 'ok' } },
      },
      include: expect.any(Object),
    });
  });

  it('writes the empties handed back in the same update as the status, and 0 is an answer', async () => {
    order.update.mockResolvedValue({ ...orderRow(), status: 'COMPLETED' });
    await repo.applyStatus('ord-1', OrderStatus.CONFIRMED, OrderStatus.COMPLETED, 'op', null, undefined, undefined, undefined, [], undefined, 2);
    expect(order.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ emptiesReturned: 2 }) }),
    );
    await repo.applyStatus('ord-1', OrderStatus.CONFIRMED, OrderStatus.COMPLETED, 'op', null, undefined, undefined, undefined, [], undefined, 0);
    expect(order.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ emptiesReturned: 0 }) }),
    );
  });

  it('leaves the empties column alone when the transition names none', async () => {
    order.update.mockResolvedValue({ ...orderRow(), status: 'CONFIRMED' });
    await repo.applyStatus('ord-1', OrderStatus.CREATED, OrderStatus.CONFIRMED, 'staff', null);
    const data = (order.update.mock.calls.at(-1)![0] as { data: Record<string, unknown> }).data;
    expect(data).not.toHaveProperty('emptiesReturned');
  });

  it('sets the driver name when provided', async () => {
    order.update.mockResolvedValue({
      ...orderRow(),
      driverName: 'Joko',
      status: 'DRIVER_ASSIGNED',
    });
    await repo.applyStatus(
      'ord-1',
      OrderStatus.CONFIRMED,
      OrderStatus.DRIVER_ASSIGNED,
      null,
      null,
      'Joko',
    );
    expect(order.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ driverName: 'Joko' }) }),
    );
  });

  // Audit S-23 and its Q-17 baseline row. The timeline is what ONE order's card renders; a
  // monthly depot report reads every order that depot took and renders none of them, so it
  // was hauling a handful of history rows per order for nothing. Same for the stale sweep,
  // which cancels and releases stock.
  it('does not include history on the report read', async () => {
    order.findMany.mockResolvedValue([]);
    await repo.ordersForDepot('depot-1', {});
    await repo.findStaleIn([OrderStatus.CREATED], new Date('2026-01-01'), 50);
    for (const call of order.findMany.mock.calls) {
      expect(call[0].include).not.toHaveProperty('history');
      expect(call[0].include).toHaveProperty('items');
    }
    expect(order.findMany).toHaveBeenCalledTimes(2);
  });

  // Audit S-12 and its Q-17 baseline row: the HAVING and the LIMIT belong in the statement.
  // This used to group the WHOLE order table, ship every customer who has ever ordered back
  // to Node, and throw all but `limit` of them away here.
  it('filters the reminder window in SQL', async () => {
    $queryRaw
      .mockResolvedValueOnce([{ customerId: 'cust-old' }])
      .mockResolvedValueOnce([{ customerId: 'cust-old', phone: '+62800', recipientName: 'Budi' }]);
    const cutoff = new Date('2026-01-01');
    const out = await repo.findReorderReminderTargets(cutoff, 10);
    expect(out).toEqual([{ customerId: 'cust-old', phone: '+62800', recipientName: 'Budi' }]);
    // Two statements: who is due, then their contact snapshot. Never a groupBy in Node.
    expect($queryRaw).toHaveBeenCalledTimes(2);
    expect(order.groupBy).not.toHaveBeenCalled();
    expect(order.findMany).not.toHaveBeenCalled();
  });

  it('returns [] and skips the snapshot query when nobody is due', async () => {
    $queryRaw.mockResolvedValueOnce([]);
    expect(await repo.findReorderReminderTargets(new Date('2026-01-01'), 10)).toEqual([]);
    expect($queryRaw).toHaveBeenCalledTimes(1);
  });

  it('creates and maps a review', async () => {
    const reviewRow = {
      id: 'rev-1',
      orderId: 'ord-1',
      customerId: 'cust-1',
      rating: 5,
      aspects: ['fast'],
      comment: 'great',
      tipAmount: 5000,
      createdAt: new Date('2026-01-02'),
    };
    orderReview.create.mockResolvedValue(reviewRow);
    const out = await repo.createReview({
      orderId: 'ord-1',
      customerId: 'cust-1',
      rating: 5,
      aspects: ['fast'],
      comment: 'great',
      tipAmount: 5000,
    });
    expect(out.rating).toBe(5);
    expect(out.tipAmount).toBe(5000);
    expect(orderReview.create).toHaveBeenCalledWith({
      data: {
        orderId: 'ord-1',
        customerId: 'cust-1',
        rating: 5,
        aspects: ['fast'],
        comment: 'great',
        tipAmount: 5000,
      },
    });
  });

  it('finds a review by order id, null on miss', async () => {
    orderReview.findUnique.mockResolvedValue(null);
    expect(await repo.findReviewByOrderId('ord-1')).toBeNull();
    expect(orderReview.findUnique).toHaveBeenCalledWith({ where: { orderId: 'ord-1' } });
  });

  it('short-circuits avgRatingForOrders for an empty id list', async () => {
    expect(await repo.avgRatingForOrders([])).toEqual({ average: null, count: 0 });
    expect(orderReview.aggregate).not.toHaveBeenCalled();
  });

  it('aggregates the average rating over a set of orders', async () => {
    orderReview.aggregate.mockResolvedValue({ _avg: { rating: 4.5 }, _count: { _all: 2 } });
    const out = await repo.avgRatingForOrders(['ord-1', 'ord-2']);
    expect(out).toEqual({ average: 4.5, count: 2 });
    expect(orderReview.aggregate).toHaveBeenCalledWith({
      where: { orderId: { in: ['ord-1', 'ord-2'] } },
      _avg: { rating: true },
      _count: { _all: true },
    });
  });

  it('builds daily and monthly sales series from raw rows', async () => {
    $queryRaw.mockResolvedValue([{ period: '2026-01-01', orderCount: BigInt(3), revenue: 300000 }]);
    const daily = await repo.salesSeries(
      'daily',
      {
        from: new Date('2026-01-01'),
        to: new Date('2026-02-01'),
      },
      'Asia/Jakarta',
    );
    expect(daily).toEqual([{ period: '2026-01-01', orderCount: 3, revenue: 300000 }]);

    $queryRaw.mockResolvedValue([{ period: '2026-01', orderCount: BigInt(3), revenue: null }]);
    const monthly = await repo.salesSeries('monthly', {}, 'Asia/Jakarta');
    expect(monthly).toEqual([{ period: '2026-01', orderCount: 3, revenue: 0 }]);
  });

  // C2. The columns are naive timestamps holding UTC, so `date_trunc('day', "createdAt")`
  // cuts the day at 07:00 WIB: every order between midnight and 7am was counted on the
  // previous day, in the report the depot is judged on. Two hops — label it UTC, then read
  // it in the business zone — is the same shape depotDailyGallons already uses.
  const twoHop = (sql: { sql: string }) => sql.sql.replace(/\s+/g, ' ');
  it('cuts the sales series on the LOCAL day, not on UTC', async () => {
    $queryRaw.mockResolvedValue([]);
    await repo.salesSeries('daily', {}, 'Asia/Jakarta');
    const q = $queryRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
    expect(twoHop(q)).toContain(`AT TIME ZONE 'UTC' AT TIME ZONE`);
    expect(q.values).toContain('Asia/Jakarta');
  });

  /*
   * CA-4-06. The depot filter has to reach the SQL, and the empty set has to reach it as a
   * condition that is false. `IN ()` is not valid SQL, so the tempting shortcut — skip the
   * clause when the list is empty — reports the whole network to an account responsible for
   * no depot at all, which is the exact opposite of what an empty scope means.
   */
  it('narrows the sales series to the depots asked for, and to NOTHING for an empty set', async () => {
    $queryRaw.mockResolvedValue([]);
    await repo.salesSeries('daily', {}, 'Asia/Jakarta', ['depot-a', 'depot-b']);
    let q = $queryRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
    expect(twoHop(q)).toContain('"depotId" IN');
    expect(q.values).toContain('depot-a');
    expect(q.values).toContain('depot-b');
    // The column is a uuid and a bound parameter is text. Without the cast this is "operator does
    // not exist: uuid = text" — a 500 for every depot-scoped caller that a mocked client cannot
    // raise, which is how it shipped. The UAT sweep found it against a real database.
    expect(twoHop(q)).toMatch(/"depotId" IN \(\?::uuid,\?::uuid\)/);

    await repo.salesSeries('daily', {}, 'Asia/Jakarta', []);
    q = $queryRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
    expect(twoHop(q)).toContain('false');
    expect(twoHop(q)).not.toContain('"depotId" IN');

    // No scope at all is still the whole network — head office reads the same report.
    await repo.salesSeries('daily', {}, 'Asia/Jakarta');
    q = $queryRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
    expect(twoHop(q)).not.toContain('"depotId"');
  });

  describe('statusSummary', () => {
    const from = new Date('2026-09-30T17:00:00.000Z');
    const to = new Date('2026-10-31T17:00:00.000Z');

    /** The four reads, answered by the shape each one asks for. */
    const answer = () => {
      order.groupBy.mockImplementation(async (args: { by: string[] }) => {
        if (args.by[0] === 'isWalkIn') {
          return [
            { isWalkIn: true, _count: { _all: 3 } },
            { isWalkIn: false, _count: { _all: 5 } },
          ];
        }
        return [{ status: 'COMPLETED', _count: { _all: 6 }, _sum: { total: dec(600000) } }];
      });
      order.aggregate.mockResolvedValue({
        _count: { _all: 2 },
        _sum: { refundedAmount: dec(30000) },
      });
    };
    const groupByCalls = () =>
      order.groupBy.mock.calls.map((c) => c[0] as { by: string[]; where: Record<string, unknown> });

    beforeEach(() => {
      order.groupBy.mockReset();
      order.aggregate.mockReset();
    });

    it('maps the four reads into one raw summary', async () => {
      answer();
      order.groupBy.mockImplementation(
        async (args: { by: string[]; where: { status?: unknown } }) => {
          if (args.by[0] === 'isWalkIn') {
            return [
              { isWalkIn: true, _count: { _all: 3 } },
              { isWalkIn: false, _count: { _all: 5 } },
            ];
          }
          // The live read is the one filtered to in-flight statuses and carries no date.
          return args.where.status && 'in' in (args.where.status as object)
            ? [{ status: 'CONFIRMED', _count: { _all: 2 } }]
            : [{ status: 'COMPLETED', _count: { _all: 6 }, _sum: { total: dec(600000) } }];
        },
      );
      expect(await repo.statusSummary({ from, to })).toEqual({
        window: {
          byStatus: [{ status: 'COMPLETED', count: 6, revenue: 600000 }],
          channel: { walkIn: 3, app: 5 },
          refunds: { orders: 2, amount: 30000 },
        },
        live: { byStatus: [{ status: 'CONFIRMED', count: 2 }], pickupByStatus: [] },
      });
    });

    it('collapses the live read back to one row per status and reports the pick-ups on their own', async () => {
      order.groupBy.mockImplementation(
        async (args: { by: string[]; where: { status?: unknown } }) => {
          if (args.by[0] === 'isWalkIn') return [];
          // The live read groups by status AND isPickup: a CONFIRMED status comes back twice.
          return args.where.status && 'in' in (args.where.status as object)
            ? [
                { status: 'CONFIRMED', isPickup: false, _count: { _all: 2 } },
                { status: 'CONFIRMED', isPickup: true, _count: { _all: 3 } },
                { status: 'CREATED', isPickup: true, _count: { _all: 1 } },
              ]
            : [];
        },
      );
      order.aggregate.mockResolvedValue({ _count: { _all: 0 }, _sum: { refundedAmount: null } });
      const out = await repo.statusSummary({ from, to });
      expect(out.live.byStatus).toEqual([
        { status: 'CONFIRMED', count: 5 },
        { status: 'CREATED', count: 1 },
      ]);
      expect(out.live.pickupByStatus).toEqual([
        { status: 'CONFIRMED', count: 3 },
        { status: 'CREATED', count: 1 },
      ]);
      const live = groupByCalls().find((c) => 'in' in ((c.where.status as object) ?? {}))!;
      expect(live.by).toEqual(['status', 'isPickup']);
    });

    it('treats a missing sum as zero', async () => {
      order.groupBy.mockImplementation(async (args: { by: string[] }) =>
        args.by[0] === 'isWalkIn'
          ? []
          : [{ status: 'CREATED', _count: { _all: 1 }, _sum: { total: null } }],
      );
      order.aggregate.mockResolvedValue({ _count: { _all: 0 }, _sum: { refundedAmount: null } });
      const out = await repo.statusSummary({ from, to });
      expect(out.window.byStatus).toEqual([{ status: 'CREATED', count: 1, revenue: 0 }]);
      expect(out.window.channel).toEqual({ walkIn: 0, app: 0 });
      expect(out.window.refunds).toEqual({ orders: 0, amount: 0 });
    });

    it('counts every status in the window, but only sales for channel and refunds', async () => {
      answer();
      await repo.statusSummary({ from, to }, ['depot-a']);
      const calls = groupByCalls();
      const byStatus = calls.find(
        (c) => c.by[0] === 'status' && !('in' in ((c.where.status as object) ?? {})),
      )!;
      // The status split must NOT drop cancelled or voided: that is where the cancel rate comes from.
      expect(byStatus.where).not.toHaveProperty('status');
      expect(byStatus.where).toMatchObject({
        createdAt: { gte: from, lt: to },
        depotId: { in: ['depot-a'] },
      });
      const channel = calls.find((c) => c.by[0] === 'isWalkIn')!;
      expect(channel.where).toMatchObject({
        status: { notIn: ['CANCELLED', 'VOIDED'] },
        createdAt: { gte: from, lt: to },
        depotId: { in: ['depot-a'] },
      });
      expect(order.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: { notIn: ['CANCELLED', 'VOIDED'] },
            refundedAmount: { gt: 0 },
            depotId: { in: ['depot-a'] },
          }),
        }),
      );
    });

    it('leaves the date filter off a bound that was not given', async () => {
      answer();
      const windowed = () =>
        groupByCalls().find(
          (c) => c.by[0] === 'status' && !('in' in ((c.where.status as object) ?? {})),
        )!;
      await repo.statusSummary({});
      expect(windowed().where).not.toHaveProperty('createdAt');
      order.groupBy.mockClear();
      await repo.statusSummary({ from });
      expect(windowed().where.createdAt).toEqual({ gte: from });
      order.groupBy.mockClear();
      await repo.statusSummary({ to });
      expect(windowed().where.createdAt).toEqual({ lt: to });
    });

    it('reads what is in flight with no date window, only the in-flight statuses', async () => {
      answer();
      await repo.statusSummary({ from, to }, ['depot-a']);
      const live = groupByCalls().find(
        (c) => c.by[0] === 'status' && 'in' in ((c.where.status as object) ?? {}),
      )!;
      expect(live.where).not.toHaveProperty('createdAt');
      expect(live.where.depotId).toEqual({ in: ['depot-a'] });
      expect((live.where.status as { in: string[] }).in.sort()).toEqual(
        ['CONFIRMED', 'CREATED', 'DRIVER_ASSIGNED', 'ON_DELIVERY', 'PICKED_UP', 'PREPARING'].sort(),
      );
    });

    it('leaves the depot filter off for head office and matches nothing for an empty set', async () => {
      answer();
      await repo.statusSummary({ from, to });
      for (const c of groupByCalls()) expect(c.where).not.toHaveProperty('depotId');
      order.groupBy.mockClear();
      await repo.statusSummary({ from, to }, []);
      for (const c of groupByCalls()) expect(c.where.depotId).toEqual({ in: [] });
    });
  });

  describe('timeArea', () => {
    const from = new Date('2026-09-30T17:00:00.000Z');
    const to = new Date('2026-10-31T17:00:00.000Z');
    const sql = () => {
      const q = $queryRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
      return { text: q.sql.replace(/\s+/g, ' '), values: q.values };
    };

    it('maps both reads and turns bigint counts and a missing sum into numbers', async () => {
      $queryRaw
        .mockResolvedValueOnce([
          { weekday: 1, hour: 8, orders: BigInt(4), revenue: 400000 },
          { weekday: 2, hour: 9, orders: BigInt(1), revenue: null },
        ])
        .mockResolvedValueOnce([{ area: 'Bekasi', orders: BigInt(5), revenue: 500000 }]);
      expect(await repo.timeArea({ from, to }, 'Asia/Jakarta')).toEqual({
        heat: [
          { weekday: 1, hour: 8, orders: 4, revenue: 400000 },
          { weekday: 2, hour: 9, orders: 1, revenue: 0 },
        ],
        areas: [{ area: 'Bekasi', orders: 5, revenue: 0 + 500000 }],
      });
    });

    it('reads the weekday and hour in the business zone, never in UTC', async () => {
      $queryRaw.mockResolvedValue([]);
      await repo.timeArea({ from, to }, 'Asia/Jakarta');
      const heat = $queryRaw.mock.calls[0]![0] as { sql: string; values: unknown[] };
      expect(heat.sql.replace(/\s+/g, ' ')).toContain(
        "EXTRACT(ISODOW FROM \"createdAt\" AT TIME ZONE 'UTC' AT TIME ZONE ?)",
      );
      expect(heat.values).toContain('Asia/Jakarta');
    });

    it('leaves cancelled and voided orders out, and orders with no city out of the areas', async () => {
      $queryRaw.mockResolvedValue([]);
      await repo.timeArea({}, 'Asia/Jakarta');
      const areas = $queryRaw.mock.calls[1]![0] as { sql: string };
      expect(areas.sql.replace(/\s+/g, ' ')).toContain('"status" NOT IN');
      expect(areas.sql.replace(/\s+/g, ' ')).toContain("btrim(\"city\") <> ''");
    });

    it('narrows to the depots asked for, casting each id, and to nothing for an empty set', async () => {
      $queryRaw.mockResolvedValue([]);
      await repo.timeArea({ from, to }, 'Asia/Jakarta', ['depot-a', 'depot-b']);
      expect(sql().text).toMatch(/"depotId" IN \(\?::uuid,\?::uuid\)/);
      await repo.timeArea({ from, to }, 'Asia/Jakarta', []);
      expect(sql().text).toContain('false');
      expect(sql().text).not.toContain('"depotId" IN');
      await repo.timeArea({}, 'Asia/Jakarta');
      expect(sql().text).not.toContain('"depotId"');
      expect(sql().text).not.toContain('"createdAt" >=');
    });
  });

  describe('recentActivity', () => {
    it('selects only the columns the feed shows, newest touched first', async () => {
      order.findMany.mockResolvedValue([
        {
          id: 'o-1',
          orderNumber: 'HM-1',
          status: 'CONFIRMED',
          total: dec(50000),
          isWalkIn: true,
          isPickup: false,
          depotId: 'depot-a',
          updatedAt: new Date('2026-10-15T05:00:00.000Z'),
        },
      ]);
      const out = await repo.recentActivity(20, ['depot-a']);
      const args = order.findMany.mock.calls.at(-1)![0] as {
        select: Record<string, boolean>;
        where: unknown;
        orderBy: unknown;
        take: number;
      };
      expect(Object.keys(args.select).sort()).toEqual(
        [
          'depotId',
          'id',
          'isPickup',
          'isWalkIn',
          'orderNumber',
          'status',
          'total',
          'updatedAt',
        ].sort(),
      );
      expect(args.orderBy).toEqual([{ updatedAt: 'desc' }, { id: 'desc' }]);
      expect(args.where).toEqual({ depotId: { in: ['depot-a'] } });
      expect(args.take).toBe(20);
      expect(out[0]).toMatchObject({ id: 'o-1', total: 50000, isWalkIn: true, isPickup: false });
    });

    it('is unfiltered with no scope, and empty for an empty scope', async () => {
      order.findMany.mockResolvedValue([]);
      await repo.recentActivity(5);
      expect((order.findMany.mock.calls.at(-1)![0] as { where: unknown }).where).toEqual({});
      await repo.recentActivity(5, []);
      expect((order.findMany.mock.calls.at(-1)![0] as { where: unknown }).where).toEqual({
        depotId: { in: [] },
      });
    });
  });

  it('narrows top customers and top depots to the depots asked for', async () => {
    order.groupBy.mockResolvedValue([]);
    await repo.topCustomers({}, 5, ['depot-a']);
    expect(order.groupBy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ depotId: { in: ['depot-a'] } }),
      }),
    );
    await repo.topDepots({}, 5, ['depot-a']);
    expect(order.groupBy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ depotId: { in: ['depot-a'] } }),
      }),
    );
    // Unscoped keeps the old shape: every depot, excluding the null-depot rows.
    await repo.topDepots({}, 5);
    expect(order.groupBy).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ depotId: { not: null } }) }),
    );
  });

  /*
   * Insight dashboard audit. Every walk-in sale with no phone shares ANONYMOUS_CUSTOMER_ID, so
   * they all grouped into ONE "customer" that outranked every real one on a busy counter.
   * `depotCustomerAggregates` already excludes it; this ranking did not.
   */
  it('leaves the anonymous walk-in sentinel out of the top customers', async () => {
    order.groupBy.mockResolvedValue([]);
    await repo.topCustomers({}, 5);
    expect(order.groupBy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          customerId: { not: '00000000-0000-0000-0000-000000000000' },
        }),
      }),
    );
  });

  it('narrows revenue by product to the depots asked for', async () => {
    orderItem.groupBy.mockResolvedValue([]);
    await repo.revenueByProduct({}, 10, ['depot-a']);
    expect(orderItem.groupBy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { order: expect.objectContaining({ depotId: { in: ['depot-a'] } }) },
      }),
    );
    // No scope is still the whole network — head office reads the same report.
    await repo.revenueByProduct({}, 10);
    const where = orderItem.groupBy.mock.calls.at(-1)![0].where as { order: object };
    expect(where.order).not.toHaveProperty('depotId');
    // An empty set is a caller with no depots: it must match nothing, never everything.
    await repo.revenueByProduct({}, 10, []);
    expect(orderItem.groupBy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { order: expect.objectContaining({ depotId: { in: [] } }) },
      }),
    );
  });

  it('narrows the retention cohort to the depots asked for', async () => {
    $queryRaw.mockResolvedValue([]);
    await repo.retentionCohort({}, 'Asia/Jakarta', ['depot-a', 'depot-b']);
    let q = $queryRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
    expect(twoHop(q)).toContain('"depotId" IN');
    expect(q.values).toEqual(expect.arrayContaining(['depot-a', 'depot-b']));
    // `"depotId"` is a uuid column and a bound string is text: no cast is a 500 against a real
    // database that a mocked client cannot raise (the same defect the sales series had).
    expect(twoHop(q)).toMatch(/"depotId" IN \(\?::uuid,\?::uuid\)/);

    await repo.retentionCohort({}, 'Asia/Jakarta');
    q = $queryRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
    expect(twoHop(q)).not.toContain('"depotId"');
  });

  // The same sentinel the top-customers ranking drops: every phone-less walk-in shares it, so
  // the cohort would count them as ONE returning customer.
  it('leaves the anonymous walk-in sentinel out of the retention cohort', async () => {
    $queryRaw.mockResolvedValue([]);
    await repo.retentionCohort({}, 'Asia/Jakarta');
    const q = $queryRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
    expect(twoHop(q)).toContain('"customerId" <> ');
    expect(q.values).toContain('00000000-0000-0000-0000-000000000000');
  });

  it('answers an empty retention cohort for a caller with no depots without querying', async () => {
    $queryRaw.mockClear();
    expect(await repo.retentionCohort({}, 'Asia/Jakarta', [])).toEqual([]);
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it('cuts retention cohorts on the LOCAL month, not on UTC', async () => {
    $queryRaw.mockResolvedValue([]);
    await repo.retentionCohort({}, 'Asia/Jakarta');
    const q = $queryRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
    // Both the cohort month and the activity month, or a customer's first order lands in
    // one month and their first activity in another.
    expect(twoHop(q).match(/AT TIME ZONE 'UTC' AT TIME ZONE/g)?.length).toBe(2);
    expect(q.values).toContain('Asia/Jakarta');
  });

  // Depot SOP §1. The bonus is paid per attended day, and `Attendance.workDate` is a WIB
  // date — so the bucket must be cut in WIB too. `date_trunc('day', "createdAt")`, which
  // the revenue series above uses, cuts at 07:00 local and would pay the wrong day.
  it('buckets depot gallons by the LOCAL day, not by UTC', async () => {
    $queryRaw.mockResolvedValue([
      { day: '2026-07-01', gallons: BigInt(130) },
      { day: '2026-07-02', gallons: null },
    ]);
    const out = await repo.depotDailyGallons(
      'depot-1',
      new Date('2026-06-30T17:00:00.000Z'),
      new Date('2026-07-31T17:00:00.000Z'),
      'Asia/Jakarta',
    );
    expect(out).toEqual([
      { day: '2026-07-01', gallons: 130 },
      { day: '2026-07-02', gallons: 0 },
    ]);
    const sql = ($queryRaw.mock.calls.at(-1)?.[0] as { strings: string[] }).strings.join('');
    expect(sql).toContain(`AT TIME ZONE 'UTC' AT TIME ZONE`);
    expect(sql).toContain('"isGallon" = true');
  });

  // H-12: the order number's counter comes from a Postgres sequence now. `?? 0` is the
  // no-row case — it cannot happen against a real `nextval`, but a 0 suffix is a visible
  // wrong answer rather than a crash, so it is pinned rather than left to chance.
  it('reads the order-number counter from the sequence', async () => {
    $queryRaw.mockResolvedValue([{ v: BigInt(1_000_042) }]);
    expect(await repo.nextOrderSequence()).toBe(1_000_042);
    const sql = ($queryRaw.mock.calls.at(-1)?.[0] as string[]).join('');
    expect(sql).toContain("nextval('order_number_seq')");

    $queryRaw.mockResolvedValue([]);
    expect(await repo.nextOrderSequence()).toBe(0);
  });

  // H-14: these four raw reports excluded only CANCELLED while every Prisma-built report
  // beside them excluded VOIDED too — so a voided counter sale still counted as revenue
  // and still put its buyer in a retention cohort. The status list is bound as a
  // parameter, so asserting on the call's values is what proves the predicate.
  it.each([
    ['salesSeries', (r: typeof repo) => r.salesSeries('daily', {}, 'Asia/Jakarta')],
    ['retentionCohort', (r: typeof repo) => r.retentionCohort({}, 'Asia/Jakarta')],
    ['audienceReach', (r: typeof repo) => r.audienceReach()],
    ['segmentEstimate', (r: typeof repo) => r.segmentEstimate({})],
    ['segmentCustomerIds', (r: typeof repo) => r.segmentCustomerIds({}, 10)],
  ])('excludes both CANCELLED and VOIDED from %s', async (_name, run) => {
    $queryRaw.mockResolvedValue([]);
    await run(repo);
    const values = ($queryRaw.mock.calls.at(-1)?.[0] as { values: unknown[] }).values;
    expect(values).toEqual(expect.arrayContaining(['CANCELLED', 'VOIDED']));
  });

  it('ranks top customers by revenue', async () => {
    order.groupBy.mockResolvedValue([
      { customerId: 'cust-1', _sum: { total: dec(500000) }, _count: { _all: 4 } },
      { customerId: 'cust-2', _sum: { total: null }, _count: { _all: 0 } },
    ]);
    const out = await repo.topCustomers({}, 5);
    expect(out).toEqual([
      { customerId: 'cust-1', orderCount: 4, revenue: 500000 },
      { customerId: 'cust-2', orderCount: 0, revenue: 0 },
    ]);
  });

  // "How was your delivery?" targets: every filter is a way of NOT bothering somebody.
  it('finds delivered, never-asked, never-rated, non-counter orders in the ask window', async () => {
    const settledBefore = new Date('2026-09-28T09:30:00.000Z');
    const notBefore = new Date('2026-09-25T10:00:00.000Z');
    order.findMany.mockResolvedValue([
      { id: 'o1', orderNumber: 'HM-1', customerId: 'c1', phone: '+62811', recipientName: 'Budi' },
    ]);
    await expect(repo.findReviewRequestTargets(settledBefore, notBefore, 200)).resolves.toEqual([
      {
        orderId: 'o1',
        orderNumber: 'HM-1',
        customerId: 'c1',
        phone: '+62811',
        recipientName: 'Budi',
      },
    ]);
    expect(order.findMany).toHaveBeenLastCalledWith({
      where: {
        status: { in: ['DELIVERED', 'COMPLETED'] },
        statusChangedAt: { lte: settledBefore, gt: notBefore },
        reviewRequestedAt: null,
        review: null,
        isWalkIn: false,
        customerId: { not: ANONYMOUS_CUSTOMER_ID },
      },
      select: { id: true, orderNumber: true, customerId: true, phone: true, recipientName: true },
      orderBy: { statusChangedAt: 'asc' },
      take: 200,
    });
  });

  // The `reviewRequestedAt: null` guard IS the claim: two rounds racing on one order both try
  // it and only one updates a row.
  it.each([
    [1, true],
    [0, false],
  ])(
    'claims a review request only when the guard matched a row (count %s)',
    async (count, claimed) => {
      order.updateMany.mockResolvedValue({ count });
      const at = new Date('2026-09-28T10:00:00.000Z');
      await expect(repo.claimReviewRequest('o1', at)).resolves.toBe(claimed);
      expect(order.updateMany).toHaveBeenLastCalledWith({
        where: { id: 'o1', reviewRequestedAt: null },
        data: { reviewRequestedAt: at },
      });
    },
  );

  it('groups counter sales by cashier, one query, voided and cancelled left out', async () => {
    order.groupBy.mockResolvedValue([
      { cashierId: 'c-1', cashierLabel: '0811', _sum: { total: dec(50000) }, _count: { _all: 2 } },
      { cashierId: null, cashierLabel: null, _sum: { total: null }, _count: { _all: 0 } },
    ]);
    const from = new Date('2026-07-14T17:00:00.000Z');
    const to = new Date('2026-07-15T17:00:00.000Z');
    const out = await repo.cashierSalesForDepot('depot-1', { from, to });
    expect(out).toEqual([
      { cashierId: 'c-1', cashierLabel: '0811', orderCount: 2, revenue: 50000 },
      { cashierId: null, cashierLabel: null, orderCount: 0, revenue: 0 },
    ]);
    expect(order.groupBy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        by: ['cashierId', 'cashierLabel'],
        where: expect.objectContaining({
          depotId: 'depot-1',
          isWalkIn: true,
          status: { notIn: ['CANCELLED', 'VOIDED'] },
          createdAt: { gte: from, lt: to },
        }),
      }),
    );
  });

  describe("the cashier's note", () => {
    it('is written with the order', async () => {
      order.create.mockResolvedValue(orderRow());
      await repo.create({ ...createData, counterNote: 'bayar sisanya besok' });
      expect(order.create).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ counterNote: 'bayar sisanya besok' }),
        }),
      );
    });

    it('never rides on the order record, so no customer route can return it', async () => {
      // The row comes back from the database WITH the note; the record built from it must not.
      order.findUnique.mockResolvedValue({ ...orderRow(), counterNote: 'bayar sisanya besok' });
      const record = await repo.findById('ord-1');
      expect(record).not.toBeNull();
      expect('counterNote' in record!).toBe(false);
      expect(JSON.stringify(record)).not.toContain('bayar sisanya besok');
    });

    it('is read back by id, only for orders that have one', async () => {
      order.findMany.mockResolvedValue([{ id: 'o-1', counterNote: 'titip' }]);
      const notes = await repo.counterNotesFor(['o-1', 'o-2']);
      expect([...notes]).toEqual([['o-1', 'titip']]);
      expect(order.findMany).toHaveBeenLastCalledWith({
        where: { id: { in: ['o-1', 'o-2'] }, counterNote: { not: null } },
        select: { id: true, counterNote: true },
      });
    });

    it('reads the empties the cashier recorded, null when none or no order (HD-6)', async () => {
      order.findUnique.mockResolvedValueOnce({ emptiesReturned: 2 });
      expect(await repo.emptiesReturnedFor('o-1')).toBe(2);
      order.findUnique.mockResolvedValueOnce({ emptiesReturned: null });
      expect(await repo.emptiesReturnedFor('o-1')).toBeNull();
      order.findUnique.mockResolvedValueOnce(null);
      expect(await repo.emptiesReturnedFor('o-x')).toBeNull();
    });

    it('does not query for an empty list', async () => {
      order.findMany.mockClear();
      expect((await repo.counterNotesFor([])).size).toBe(0);
      expect(order.findMany).not.toHaveBeenCalled();
    });
  });

  describe('firstTimeBuyersByCashier', () => {
    const at = (h: number) => new Date(`2026-07-15T0${h}:00:00.000Z`);
    const range = {
      from: new Date('2026-07-15T00:00:00.000Z'),
      to: new Date('2026-07-16T00:00:00.000Z'),
    };

    it('counts a sale to a customer with nothing valid before it, per cashier', async () => {
      order.findMany.mockResolvedValue([
        { cashierId: 'c-1', customerId: 'u-1', createdAt: at(1) },
        { cashierId: 'c-1', customerId: 'u-2', createdAt: at(2) },
        { cashierId: 'c-2', customerId: 'u-3', createdAt: at(3) },
      ]);
      order.groupBy.mockResolvedValue([
        { customerId: 'u-1', _min: { createdAt: at(1) } }, // this very sale is their first
        { customerId: 'u-2', _min: { createdAt: at(2) } },
        { customerId: 'u-3', _min: { createdAt: at(3) } },
      ]);
      expect(await repo.firstTimeBuyersByCashier('depot-1', range)).toEqual([
        { cashierId: 'c-1', count: 2 },
        { cashierId: 'c-2', count: 1 },
      ]);
    });

    it('does not count a buyer who already had a valid order earlier', async () => {
      order.findMany.mockResolvedValue([{ cashierId: 'c-1', customerId: 'u-1', createdAt: at(5) }]);
      order.groupBy.mockResolvedValue([{ customerId: 'u-1', _min: { createdAt: at(1) } }]);
      expect(await repo.firstTimeBuyersByCashier('depot-1', range)).toEqual([]);
    });

    it('counts a buyer whose only earlier order was voided or cancelled (no valid order at all)', async () => {
      order.findMany.mockResolvedValue([{ cashierId: 'c-1', customerId: 'u-1', createdAt: at(5) }]);
      order.groupBy.mockResolvedValue([]); // the valid-order lookup found nothing for them
      expect(await repo.firstTimeBuyersByCashier('depot-1', range)).toEqual([
        { cashierId: 'c-1', count: 1 },
      ]);
    });

    it('counts a sale again when the buyer first valid order is LATER (the earlier one was voided)', async () => {
      order.findMany.mockResolvedValue([{ cashierId: 'c-1', customerId: 'u-1', createdAt: at(2) }]);
      order.groupBy.mockResolvedValue([{ customerId: 'u-1', _min: { createdAt: at(4) } }]);
      expect(await repo.firstTimeBuyersByCashier('depot-1', range)).toEqual([
        { cashierId: 'c-1', count: 1 },
      ]);
    });

    it('asks for counter sales at this depot with a cashier, never the anonymous buyer or cancelled/voided ones', async () => {
      order.findMany.mockResolvedValue([]);
      await repo.firstTimeBuyersByCashier('depot-1', range);
      expect(order.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            isWalkIn: true,
            depotId: 'depot-1',
            cashierId: { not: null },
            customerId: { not: '00000000-0000-0000-0000-000000000000' },
            status: { notIn: ['CANCELLED', 'VOIDED'] },
            createdAt: { gte: range.from, lt: range.to },
          }),
        }),
      );
    });

    it('does not look the buyers up when there were no sales, and treats an open range as no date filter', async () => {
      order.findMany.mockResolvedValue([]);
      order.groupBy.mockClear();
      expect(await repo.firstTimeBuyersByCashier('depot-1', {})).toEqual([]);
      expect(order.groupBy).not.toHaveBeenCalled();
      const where = (order.findMany.mock.calls.at(-1)![0] as { where: Record<string, unknown> })
        .where;
      expect('createdAt' in where).toBe(false);
    });

    it('asks only for valid earlier orders (voided and cancelled do not make a buyer "not new")', async () => {
      order.findMany.mockResolvedValue([{ cashierId: 'c-1', customerId: 'u-1', createdAt: at(2) }]);
      order.groupBy.mockResolvedValue([]);
      await repo.firstTimeBuyersByCashier('depot-1', range);
      expect(order.groupBy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          by: ['customerId'],
          where: { customerId: { in: ['u-1'] }, status: { notIn: ['CANCELLED', 'VOIDED'] } },
        }),
      );
    });
  });

  // #27
  it('classifies counter sales into refill / partial / beli / not asked', async () => {
    const gallonLine = (quantity: number) => [{ isGallon: true, quantity }];
    order.findMany.mockResolvedValue([
      { emptiesReturned: 3, items: gallonLine(3) }, // refill: every galon exchanged
      { emptiesReturned: 1, items: gallonLine(3) }, // partial
      { emptiesReturned: 0, items: gallonLine(2) }, // beli
      { emptiesReturned: null, items: gallonLine(1) }, // never asked
      { emptiesReturned: 5, items: gallonLine(0) }, // no galon line — not a galon sale at all
    ]);
    const from = new Date('2026-07-14T17:00:00.000Z');
    const to = new Date('2026-07-15T17:00:00.000Z');

    const out = await repo.refillSplitForDepot('depot-1', { from, to });

    expect(out).toEqual({ refill: 1, partial: 1, beli: 1, notAsked: 1 });
    expect(order.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          depotId: 'depot-1',
          isWalkIn: true,
          status: { notIn: ['CANCELLED', 'VOIDED'] },
          createdAt: { gte: from, lt: to },
        }),
      }),
    );
  });

  it('ranks top depots by revenue, and carries the commission base beside it', async () => {
    order.groupBy.mockResolvedValue([
      // CA-2-09: two DIFFERENT numbers. `total` is what the customer paid (goods + ongkir
      // − discount); `subtotal` is the goods before discount, which is what
      // payout-service charges the franchise percentage on. The reconciliation statement
      // was recomputing HQ's cut from the first while the second was being billed.
      {
        depotId: 'depot-1',
        _sum: { total: dec(400000), subtotal: dec(370000) },
        _count: { _all: 3 },
      },
    ]);
    const out = await repo.topDepots({}, 5);
    expect(out).toEqual([
      { depotId: 'depot-1', orderCount: 3, revenue: 400000, commissionBase: 370000 },
    ]);
  });

  it('reports a zero commission base rather than NaN when the aggregate is empty', async () => {
    order.groupBy.mockResolvedValue([
      { depotId: 'depot-1', _sum: { total: dec(400000), subtotal: null }, _count: { _all: 3 } },
    ]);
    const out = await repo.topDepots({}, 5);
    expect(out[0].commissionBase).toBe(0);
  });

  it('sums shipping billed by depot', async () => {
    order.groupBy.mockResolvedValue([{ depotId: 'depot-1', _sum: { deliveryFee: dec(15000) } }]);
    expect(await repo.shippingByDepot({})).toEqual([{ depotId: 'depot-1', shippingBilled: 15000 }]);
  });

  it('sums refunds by depot (null sum -> 0)', async () => {
    order.groupBy.mockResolvedValue([
      { depotId: 'depot-1', _sum: { refundedAmount: dec(20000) } },
      { depotId: 'depot-2', _sum: { refundedAmount: null } },
    ]);
    const out = await repo.refundsByDepot({ from: new Date('2026-01-01') });
    expect(out).toEqual([
      { depotId: 'depot-1', refunded: 20000 },
      { depotId: 'depot-2', refunded: 0 },
    ]);
  });

  it('depotCustomerAggregates: empty groupBy short-circuits (no contact fetch)', async () => {
    order.groupBy.mockResolvedValue([]);
    expect(await repo.depotCustomerAggregates('depot-1')).toEqual([]);
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it('depotCustomerAggregates: maps aggregates + latest contact, null sum/contact defaults', async () => {
    order.groupBy.mockResolvedValue([
      {
        customerId: 'c1',
        _count: { _all: 3 },
        _sum: { total: dec(90000) },
        _min: { createdAt: new Date('2026-01-01') },
        _max: { createdAt: new Date('2026-06-01') },
      },
      {
        customerId: 'c2',
        _count: { _all: 1 },
        _sum: { total: null },
        _min: { createdAt: new Date('2026-02-01') },
        _max: { createdAt: new Date('2026-02-01') },
      },
    ]);
    // c1 has a latest-order contact snapshot; c2 has none → name/phone default to null.
    $queryRaw.mockResolvedValue([{ customerId: 'c1', phone: '0812', recipientName: 'Andi' }]);

    const out = await repo.depotCustomerAggregates('depot-1');
    expect(out).toEqual([
      {
        customerId: 'c1',
        name: 'Andi',
        phone: '0812',
        orderCount: 3,
        totalSpent: 90000,
        firstOrderAt: new Date('2026-01-01'),
        lastOrderAt: new Date('2026-06-01'),
      },
      {
        customerId: 'c2',
        name: null,
        phone: null,
        orderCount: 1,
        totalSpent: 0,
        firstOrderAt: new Date('2026-02-01'),
        lastOrderAt: new Date('2026-02-01'),
      },
    ]);
    // The contact snapshot is one DISTINCT ON query, scoped to this depot.
    expect($queryRaw).toHaveBeenCalledTimes(1);
    expect(order.findMany).not.toHaveBeenCalled();
  });

  describe('voidWalkIn', () => {
    const at = new Date('2026-08-03T09:00:00Z');

    // The guard lives in the WHERE, not only in the service: two cashiers hitting void on
    // the same sale would otherwise both restock and both refund it.
    it('flips only a COMPLETED counter sale, and appends the reason to history', async () => {
      order.updateMany.mockResolvedValue({ count: 1 });
      order.findUnique.mockResolvedValue(orderRow());

      await repo.voidWalkIn('ord-1', 'Salah ukuran', 'cashier-1', at);

      expect(order.updateMany).toHaveBeenCalledWith({
        where: { id: 'ord-1', status: 'COMPLETED', isWalkIn: true },
        // B3: a void is a transition too, so it stamps `statusChangedAt` with the void time.
        data: { status: 'VOIDED', statusChangedAt: at, voidedAt: at, voidReason: 'Salah ukuran' },
      });
      expect(orderStatusHistory.create).toHaveBeenCalledWith({
        data: { id: expect.any(String), orderId: 'ord-1', status: 'VOIDED', changedBy: 'cashier-1', note: 'Salah ukuran' },
      });
    });

    it('writes what the void owes in the same transaction', async () => {
      order.updateMany.mockResolvedValue({ count: 1 });
      order.findUnique.mockResolvedValue(orderRow());
      await repo.voidWalkIn('ord-1', 'x', 'cashier-1', at, [
        { topic: 'FRANCHISE_REVENUE_VOID', orderId: 'ord-1' },
      ]);
      expect(outboxMessage.create).toHaveBeenCalledWith({
        data: { topic: 'FRANCHISE_REVENUE_VOID', orderId: 'ord-1' },
      });
    });

    it('rejects the second void and writes no history for it', async () => {
      order.updateMany.mockResolvedValue({ count: 0 });

      await expect(repo.voidWalkIn('ord-1', 'Lagi', 'cashier-2', at)).rejects.toBeInstanceOf(
        OrderAlreadyVoidedError,
      );
      expect(orderStatusHistory.create).not.toHaveBeenCalled();
    });
  });

  it('records a refund amount on an order', async () => {
    // One statement, no separate read: the previous total comes back from the UPDATE itself.
    $queryRaw.mockResolvedValueOnce([{ before: 5000 }]);
    await expect(repo.recordRefund('ord-1', 20000)).resolves.toBe(5000);
    expect($queryRaw).toHaveBeenCalledTimes(1);
    expect(order.findUnique).not.toHaveBeenCalled();
    $queryRaw.mockResolvedValueOnce([{ before: null }]);
    await expect(repo.recordRefund('ord-1', 20000)).resolves.toBe(0);
    // Total did not rise: no row comes back, and "nothing new" is reported.
    $queryRaw.mockResolvedValueOnce([]);
    await expect(repo.recordRefund('ord-1', 20000)).resolves.toBe(20000);
  });

  it('computes average rating per depot from raw rows', async () => {
    $queryRaw.mockResolvedValue([{ depotId: 'depot-1', rating: 4.2, reviewCount: BigInt(10) }]);
    const out = await repo.ratingByDepot({});
    expect(out).toEqual([{ depotId: 'depot-1', rating: 4.2, reviewCount: 10 }]);
  });

  it('builds a depot ratings detail (distribution + recent)', async () => {
    $queryRaw
      .mockResolvedValueOnce([
        { rating: 5, n: BigInt(3) },
        { rating: 4, n: BigInt(1) },
      ])
      .mockResolvedValueOnce([
        {
          orderId: 'o-1',
          customerId: 'c-1',
          customerName: 'Budi',
          stars: 5,
          comment: 'great',
          createdAt: new Date('2026-01-02'),
        },
      ]);
    const out = await repo.depotRatings('depot-1', {});
    expect(out.count).toBe(4);
    expect(out.average).toBeCloseTo((5 * 3 + 4 * 1) / 4);
    expect(out.distribution).toEqual({ '1': 0, '2': 0, '3': 0, '4': 1, '5': 3 });
    expect(out.recent).toEqual([
      {
        orderId: 'o-1',
        customerId: 'c-1',
        customerName: 'Budi',
        stars: 5,
        comment: 'great',
        createdAt: new Date('2026-01-02'),
      },
    ]);
    // The SQL itself selects both ids; the mocked rows above cannot prove that on their own.
    const sql = ($queryRaw.mock.calls[1]?.[0] as { strings: string[] }).strings.join('?');
    expect(sql).toContain('o.id AS "orderId"');
    expect(sql).toContain('o."customerId" AS "customerId"');
  });

  it('returns a null average when a depot has no reviews', async () => {
    $queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const out = await repo.depotRatings('depot-1', {});
    expect(out).toEqual({
      average: null,
      count: 0,
      distribution: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 },
      recent: [],
    });
  });

  it('ranks revenue by product from order items', async () => {
    orderItem.groupBy.mockResolvedValue([
      {
        productId: 'p-1',
        productName: 'Galon 19L',
        _sum: { lineTotal: dec(300000) },
        _count: { _all: 6 },
      },
      { productId: 'p-2', productName: 'Botol', _sum: { lineTotal: null }, _count: { _all: 0 } },
    ]);
    const out = await repo.revenueByProduct({}, 10);
    expect(out).toEqual([
      { productId: 'p-1', productName: 'Galon 19L', orderCount: 6, revenue: 300000 },
      { productId: 'p-2', productName: 'Botol', orderCount: 0, revenue: 0 },
    ]);
  });

  it('maps retention cohort raw rows', async () => {
    $queryRaw.mockResolvedValue([{ cohort: '2026-01', monthIndex: 1, customers: BigInt(4) }]);
    const out = await repo.retentionCohort({}, 'Asia/Jakarta');
    expect(out).toEqual([{ cohort: '2026-01', monthIndex: 1, customers: 4 }]);
  });

  it('aggregates a customer lifetime', async () => {
    order.aggregate.mockResolvedValue({
      _sum: { total: dec(1000000) },
      _count: { _all: 12 },
      _min: { createdAt: new Date('2025-06-01') },
      _max: { createdAt: new Date('2026-01-01') },
    });
    const out = await repo.customerLifetime('cust-1');
    expect(out).toEqual({
      orderCount: 12,
      revenue: 1000000,
      firstOrderAt: new Date('2025-06-01'),
      lastOrderAt: new Date('2026-01-01'),
    });
  });

  it('reports audience reach (with and without a depot filter)', async () => {
    $queryRaw.mockResolvedValue([{ count: BigInt(42) }]);
    expect(await repo.audienceReach('depot-1')).toBe(42);
    $queryRaw.mockResolvedValue([]);
    expect(await repo.audienceReach()).toBe(0);
  });

  it('leaves the walk-in sentinel out of audience reach', async () => {
    $queryRaw.mockResolvedValue([{ count: BigInt(1) }]);
    await repo.audienceReach();
    const sql = $queryRaw.mock.calls.at(-1)![0] as { values: unknown[] };
    expect(sql.values).toContain(ANONYMOUS_CUSTOMER_ID);
  });

  it('lists every order for a depot within a range, one keyset page at a time', async () => {
    order.findMany.mockResolvedValue([orderRow()]);
    await repo.ordersForDepot('depot-1', {
      from: new Date('2026-01-01'),
      to: new Date('2026-02-01'),
    });
    expect(order.findMany).toHaveBeenCalledWith({
      where: {
        depotId: 'depot-1',
        createdAt: { gte: new Date('2026-01-01'), lt: new Date('2026-02-01') },
      },
      include: expect.any(Object),
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 500,
    });
  });

  it('walks past the first page with a cursor and stops on a short page', async () => {
    const full = Array.from({ length: 500 }, (_, i) => ({ ...orderRow(), id: `o-${i}` }));
    order.findMany.mockResolvedValueOnce(full).mockResolvedValueOnce([orderRow()]);
    const out = await repo.ordersForDepot('depot-1', {});
    expect(out).toHaveLength(501);
    expect(order.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: { id: 'o-499' }, skip: 1 }),
    );
  });

  it('refuses a window bigger than the report ceiling instead of truncating it', async () => {
    // Every page comes back full, so the walk never terminates on its own — exactly the
    // shape of "a report over a range nobody should ask for in one response".
    const full = Array.from({ length: 500 }, (_, i) => ({ ...orderRow(), id: `o-${i}` }));
    order.findMany.mockResolvedValue(full);
    await expect(repo.ordersForDepot('depot-1', {})).rejects.toThrow(ReportRangeTooLargeError);
  });

  /*
   * J12 · the same read, keyed by customer instead of depot.
   *
   * It exists because an agen's attainment is about the agen: gallons they took from a
   * sibling depot are still gallons they took, and `ordersForDepot` made those vanish.
   * A wider predicate must not come with a weaker bound, so it carries the identical
   * page size and report ceiling.
   */
  it('reads a named customer set across every depot, bounded like the depot read', async () => {
    order.findMany.mockResolvedValue([orderRow()]);
    await repo.ordersForCustomers(['c1', 'c2'], {
      from: new Date('2026-01-01'),
      to: new Date('2026-02-01'),
    });
    expect(order.findMany).toHaveBeenCalledWith({
      where: {
        customerId: { in: ['c1', 'c2'] },
        createdAt: { gte: new Date('2026-01-01'), lt: new Date('2026-02-01') },
      },
      include: expect.any(Object),
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 500,
    });
    // No depotId anywhere in the predicate: that omission IS the fix.
    expect(order.findMany.mock.calls[0][0].where.depotId).toBeUndefined();
  });

  it('asks the database nothing for an empty customer set', async () => {
    order.findMany.mockClear();
    await expect(repo.ordersForCustomers([], {})).resolves.toEqual([]);
    expect(order.findMany).not.toHaveBeenCalled();
  });

  it('refuses a customer window bigger than the report ceiling', async () => {
    const full = Array.from({ length: 500 }, (_, i) => ({ ...orderRow(), id: `o-${i}` }));
    order.findMany.mockResolvedValue(full);
    await expect(repo.ordersForCustomers(['c1'], {})).rejects.toThrow(ReportRangeTooLargeError);
  });

  it('estimates a segment size from raw rows (default 0)', async () => {
    $queryRaw.mockResolvedValue([{ count: BigInt(7) }]);
    expect(
      await repo.segmentEstimate({
        depotId: 'depot-1',
        minOrders: 3,
        recencyCutoff: new Date('2026-01-01'),
        lapsedCutoff: new Date('2026-03-01'),
        firstOrderCutoff: new Date('2025-01-01'),
      }),
    ).toBe(7);
    $queryRaw.mockResolvedValue([]);
    expect(await repo.segmentEstimate({})).toBe(0);
  });

  /*
   * The id list and the count must be the SAME segment. They are two queries because a
   * count should not materialise ids, so the predicates are built once and shared — this
   * pins that the conditions really reach the id query, and that the LIMIT is bound
   * (an unbounded id list is a whole audience in one response).
   */
  it('lists a segment’s customer ids under the same conditions, bounded by the limit', async () => {
    $queryRaw.mockResolvedValue([{ customerId: 'cust-1' }, { customerId: 'cust-2' }]);
    const out = await repo.segmentCustomerIds(
      { depotId: 'depot-1', minOrders: 3, lapsedCutoff: new Date('2026-03-01') },
      2,
    );
    expect(out).toEqual(['cust-1', 'cust-2']);
    const values = ($queryRaw.mock.calls.at(-1)?.[0] as { values: unknown[] }).values;
    expect(values).toEqual(expect.arrayContaining(['depot-1', 3, new Date('2026-03-01'), 2]));
  });

  // ORD-20: every counter-sale without a phone shares the anonymous customer id, so it grouped
  // into one "customer" with hundreds of orders and was a member of every frequency segment.
  it('ORD-20: both segment reads exclude the shared anonymous walk-in customer', async () => {
    $queryRaw.mockResolvedValue([]);
    await repo.segmentEstimate({ minOrders: 1 });
    await repo.segmentCustomerIds({ minOrders: 1 }, 10);
    for (const call of $queryRaw.mock.calls.slice(-2)) {
      const sql = call[0] as { strings?: string[]; values: unknown[]; sql?: string };
      expect(sql.values).toContain('00000000-0000-0000-0000-000000000000');
    }
  });

  it('returns an empty list when nobody matches', async () => {
    $queryRaw.mockResolvedValue([]);
    expect(await repo.segmentCustomerIds({}, 10)).toEqual([]);
  });
});

/*
 * UU PDP item 13 — a subscription is not history.
 *
 * It is a standing instruction that keeps placing orders, and `docs/AUDIT_L3.md` §4.2
 * measured 21 rows still carrying the name and phone of somebody who had asked to be
 * forgotten — with the nightly sweep still shipping water to them. The ORDER of the two
 * writes is the fix: cancel, then scrub. Swap them and an ACTIVE plan keeps delivering to
 * the same door under a blank name, which is worse than doing nothing.
 */
// 2026-11-20: a moved plan starts its failure count over (the failures were the old address's).
describe('SubscriptionPrismaRepository.followAddress (P3-5)', () => {
  it('writes only the plan it read — still ACTIVE, same address, unchanged — and keeps its failures', async () => {
    const updateMany = jest.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const repo = new SubscriptionPrismaRepository({ subscription: { updateMany } } as unknown as PrismaService);
    const seen = new Date('2026-07-01T00:00:00Z');
    const address = {
      recipientName: 'B',
      phone: '0811',
      addressLine: 'Jl. Baru 2',
      city: 'Bandung',
      province: null,
      postalCode: null,
      latitude: -6.9,
      longitude: 107.6,
      notes: 'Pagar biru',
    };
    await expect(repo.followAddress('s1', 'a-1', seen, address)).resolves.toBe(true);
    expect(updateMany.mock.calls[0][0].where).toEqual({
      id: 's1',
      status: 'ACTIVE',
      addressId: 'a-1',
      updatedAt: seen,
    });
    expect(updateMany.mock.calls[0][0].data).toMatchObject({ notes: 'Pagar biru' });
    expect(updateMany.mock.calls[0][0].data).not.toHaveProperty('failureCount');
    // Moved by the customer meanwhile: nothing written.
    await expect(repo.followAddress('s1', 'a-1', seen, address)).resolves.toBe(false);
  });
});

describe('SubscriptionPrismaRepository.setDeliveryAddress', () => {
  it('writes the new address and clears the failure record', async () => {
    const update = jest.fn().mockResolvedValue({ count: 1 });
    const findUniqueOrThrow = jest.fn().mockResolvedValue({ id: 's1', customerId: 'c1' });
    const repo = new SubscriptionPrismaRepository({
      subscription: { updateMany: update, findUniqueOrThrow },
    } as unknown as PrismaService);
    await repo.setDeliveryAddress('s1', {
      recipientName: 'B',
      phone: '0811',
      addressLine: 'Jl. Baru 2',
      city: 'Bandung',
      postalCode: null,
      latitude: -6.9,
      longitude: 107.6,
      notes: null,
    });
    expect(update.mock.calls[0][0].data).toMatchObject({
      addressLine: 'Jl. Baru 2',
      failureCount: 0,
      lastFailure: null,
      lastFailureAt: null,
    });
    // P3-5: no addressId given, the link is left as it is…
    expect(update.mock.calls[0][0].data).not.toHaveProperty('addressId');
    // …and given (or null), it is written.
    await repo.setDeliveryAddress('s1', { ...update.mock.calls[0][0].data } as never, 'a-9');
    expect(update.mock.calls[1][0].data).toMatchObject({ addressId: 'a-9' });
    // Cancelled (or erased) by the time the write lands: nothing written, null back.
    update.mockResolvedValueOnce({ count: 0 });
    await expect(
      repo.setDeliveryAddress('s1', { ...update.mock.calls[0][0].data } as never),
    ).resolves.toBeNull();
  });

  it('a resume (back to ACTIVE) starts the failure count over; a pause does not', async () => {
    const update = jest.fn().mockResolvedValue({ id: 's1', customerId: 'c1' });
    const repo = new SubscriptionPrismaRepository({ subscription: { update } } as unknown as PrismaService);
    await repo.setStatus('s1', 'ACTIVE');
    expect(update.mock.calls[0][0].data).toEqual({
      status: 'ACTIVE',
      failureCount: 0,
      lastFailure: null,
      lastFailureAt: null,
    });
    await repo.setStatus('s1', 'PAUSED');
    expect(update.mock.calls[1][0].data).toEqual({ status: 'PAUSED' });
  });
});

// P4: a PDP export shows every plan (the screen list keeps 5 cancelled), and says when it stopped.
describe('SubscriptionPrismaRepository.listAllForExport', () => {
  const row = { id: 's1', customerId: 'cust-1', addressLine: 'Jl. A 1', latitude: -6.2 };
  const subscription = { findMany: jest.fn() };
  const repo = new SubscriptionPrismaRepository({ subscription } as unknown as PrismaService);

  it('reads every plan of the person, cancelled ones included, newest first', async () => {
    subscription.findMany.mockResolvedValueOnce([row]);
    const out = await repo.listAllForExport('cust-1');
    expect(subscription.findMany).toHaveBeenCalledWith({
      where: { customerId: 'cust-1' },
      orderBy: { createdAt: 'desc' },
      take: 1001,
    });
    expect(out.truncated).toBe(false);
    expect(out.items[0]).toMatchObject({ id: 's1', addressLine: 'Jl. A 1', latitude: -6.2 });
  });

  it('says so when the list stopped at its cap', async () => {
    subscription.findMany.mockResolvedValueOnce(Array.from({ length: 1001 }, () => row));
    const out = await repo.listAllForExport('cust-1');
    expect(out.items).toHaveLength(1000);
    expect(out.truncated).toBe(true);
  });
});

describe('SubscriptionPrismaRepository.listActivePins (P3-3)', () => {
  it('reads the pin of every ACTIVE plan that has one, and nothing else', async () => {
    const subscription = {
      findMany: jest.fn().mockResolvedValue([{ latitude: -6.9, longitude: 107.6 }]),
    };
    const repo = new SubscriptionPrismaRepository({ subscription } as unknown as PrismaService);
    await expect(repo.listActivePins()).resolves.toEqual([{ lat: -6.9, lng: 107.6 }]);
    expect(subscription.findMany).toHaveBeenCalledWith({
      where: { status: 'ACTIVE', latitude: { not: null }, longitude: { not: null } },
      select: { latitude: true, longitude: true },
      take: 100_000,
    });
  });
});

describe('SubscriptionPrismaRepository.routingPins (2026-11-21)', () => {
  it('reads the pins of the plans named, and asks nothing for none', async () => {
    const subscription = {
      findMany: jest.fn().mockResolvedValue([{ id: 's1', latitude: -6.9, longitude: 107.6 }]),
    };
    const repo = new SubscriptionPrismaRepository({ subscription } as unknown as PrismaService);
    await expect(repo.routingPins(['s1', 's2'])).resolves.toEqual([
      { id: 's1', latitude: -6.9, longitude: 107.6 },
    ]);
    expect(subscription.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['s1', 's2'] } },
      select: { id: true, latitude: true, longitude: true },
      take: 2,
    });
    subscription.findMany.mockClear();
    await expect(repo.routingPins([])).resolves.toEqual([]);
    expect(subscription.findMany).not.toHaveBeenCalled();
  });
});

describe('SubscriptionPrismaRepository.erasePerson', () => {
  const subscription = { updateMany: jest.fn() };
  const $transaction = jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops));
  const prisma = { subscription, $transaction } as unknown as PrismaService;
  const repo = new SubscriptionPrismaRepository(prisma);

  beforeEach(() => {
    jest.clearAllMocks();
    subscription.updateMany.mockResolvedValueOnce({ count: 2 }).mockResolvedValueOnce({ count: 3 });
  });

  it('cancels first, then scrubs, in one transaction — and reports every row', async () => {
    expect(await repo.erasePerson('cust-1')).toBe(3);

    expect($transaction).toHaveBeenCalledTimes(1);
    const [cancel, scrub] = subscription.updateMany.mock.calls.map((c) => c[0]);
    // ACTIVE and PAUSED both: a paused plan resumes, and a resumed plan ships.
    expect(cancel).toEqual({
      where: { customerId: 'cust-1', status: { in: ['ACTIVE', 'PAUSED'] } },
      data: { status: 'CANCELLED' },
    });
    // The street and pin go too (P4): a home's location is the most personal thing here.
    expect(scrub).toEqual({
      where: { customerId: 'cust-1' },
      data: {
        recipientName: '',
        phone: '',
        notes: null,
        addressLine: '',
        postalCode: null,
        latitude: null,
        longitude: null,
        // P3-5: and the link to the saved address the plan followed.
        addressId: null,
      },
    });
    // Cancel is issued before the scrub — the whole point.
    expect(subscription.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      subscription.updateMany.mock.invocationCallOrder[1],
    );
  });
});
