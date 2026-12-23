import { randomUUID } from 'node:crypto';

import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { IS_PUBLIC_KEY } from '@hydromart/platform';

import { TrackedOrder } from '../../src/application/ports/order-coordination.port';
import { PaymentService } from '../../src/application/services/payment.service';
import { TrackedOrderNotPayableError, TrackedOrderPaidError } from '../../src/domain/errors';
import { PaymentMethod, PaymentStatus } from '../../src/domain/payment';
import { OrderCoordinationHttpAdapter } from '../../src/infrastructure/http/order-coordination.http.adapter';
import { PaymentController } from '../../src/modules/payment.controller';
import { TrackedOrderGuard } from '../../src/modules/tracked-order.guard';
import { FakeGateway, FakeOrderCoordination, InMemoryPaymentRepository, buildTestConfig } from '../support/fakes';

/*
 * HD-4: a WhatsApp QRIS order's receipt, sent from its tracking link without login. The link is
 * the credential; the receipt goes on the order's QRIS payment, or on a cancelled order's latest
 * payment as evidence for the refund, and the first receipt wins.
 */
const buyer = randomUUID();
const tracked = (over: Partial<TrackedOrder> = {}): TrackedOrder => ({
  orderId: randomUUID(),
  customerId: buyer,
  depotId: 'depot-1',
  status: 'CREATED',
  waPaymentMethod: 'QRIS',
  total: 46600,
  ...over,
});

describe('PaymentService: receipts from a tracking link', () => {
  let repo: InMemoryPaymentRepository;
  let orders: FakeOrderCoordination;
  let service: PaymentService;

  beforeEach(() => {
    repo = new InMemoryPaymentRepository();
    orders = new FakeOrderCoordination();
    service = new PaymentService(repo, new FakeGateway(), orders, buildTestConfig());
    orders.orderTotal = 46600;
    orders.orderCustomerId = buyer;
    orders.orderDepotId = 'depot-1';
  });

  it('puts a CREATED order receipt on its QRIS payment, opening one when none was recorded', async () => {
    const order = tracked();
    const payment = await service.trackedProofPayment(order);
    expect(payment).toMatchObject({
      orderId: order.orderId,
      method: PaymentMethod.QRIS,
      status: PaymentStatus.PENDING,
      amount: 46600,
    });
    await expect(service.trackedProofPayment(order)).resolves.toMatchObject({ id: payment.id });
    expect(repo.rows).toHaveLength(1);
  });

  it('refuses a receipt once the payment is PAID', async () => {
    const order = tracked();
    const payment = await service.trackedProofPayment(order);
    repo.rows.find((r) => r.id === payment.id)!.status = PaymentStatus.PAID;
    await expect(service.trackedProofPayment(order)).rejects.toBeInstanceOf(TrackedOrderPaidError);
    expect(new TrackedOrderPaidError().status).toBe(409);
  });

  it("keeps a cancelled order's receipt on its latest payment, for the refund", async () => {
    const order = tracked();
    const payment = await service.trackedProofPayment(order);
    await service.fail(payment.id, 'cancelled');
    await expect(service.trackedProofPayment({ ...order, status: 'CANCELLED' })).resolves.toMatchObject({
      id: payment.id,
      status: PaymentStatus.FAILED,
    });
  });

  it('refuses a cancelled order with no payment, and any order no longer waiting for money', async () => {
    const cancelled = service.trackedProofPayment(tracked({ status: 'CANCELLED' }));
    await expect(cancelled).rejects.toBeInstanceOf(TrackedOrderNotPayableError);
    await expect(cancelled).rejects.toThrow(/dibatalkan.*ketik 4/);
    const accepted = service.trackedProofPayment(tracked({ status: 'CONFIRMED' }));
    await expect(accepted).rejects.toThrow('tidak lagi menunggu pembayaran');
    expect(new TrackedOrderNotPayableError(false).status).toBe(409);
    expect(repo.rows).toHaveLength(0);
  });

  it('attaches the first receipt and tells the depot; a second one changes nothing', async () => {
    const order = tracked();
    const payment = await service.trackedProofPayment(order);
    await expect(service.attachTrackedProof(order, payment.id, 'https://cdn/payment-proof/a.png')).resolves.toBe(
      true,
    );
    expect(orders.notices).toEqual([{ orderId: order.orderId, kind: 'PROOF_UPLOADED', amount: 46600 }]);
    await expect(service.attachTrackedProof(order, payment.id, 'https://cdn/payment-proof/b.png')).resolves.toBe(
      false,
    );
    expect(repo.rows[0].proofUrl).toBe('https://cdn/payment-proof/a.png');
    expect(orders.notices).toHaveLength(1);
  });
});

describe('TrackedOrderGuard', () => {
  const context = (params: Record<string, unknown>) => {
    const req: Record<string, unknown> = { params };
    return { req, ctx: { switchToHttp: () => ({ getRequest: () => req }) } as never };
  };

  it('lets a WhatsApp QRIS order through and hands it to the route', async () => {
    const orders = new FakeOrderCoordination();
    const order = tracked();
    orders.tracked.set('tok-1', order);
    const { req, ctx } = context({ token: 'tok-1' });
    await expect(new TrackedOrderGuard(orders).canActivate(ctx)).resolves.toBe(true);
    expect(req.trackedOrder).toBe(order);
  });

  it('answers one 404 for an unknown link, a cash order, an app order and no token', async () => {
    const orders = new FakeOrderCoordination();
    orders.tracked.set('cash', tracked({ waPaymentMethod: 'CASH' }));
    orders.tracked.set('app', tracked({ waPaymentMethod: null }));
    const lookup = jest.spyOn(orders, 'orderByTrackingToken');
    for (const params of [{ token: 'nope' }, { token: 'cash' }, { token: 'app' }, {}]) {
      await expect(new TrackedOrderGuard(orders).canActivate(context(params).ctx)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    }
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it('answers 503 when order-service cannot be asked', async () => {
    const orders = new FakeOrderCoordination();
    orders.tracked.set('tok-1', new Error('order-service responded 500'));
    await expect(
      new TrackedOrderGuard(orders).canActivate(context({ token: 'tok-1' }).ctx),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe('PaymentController.uploadTrackedProof', () => {
  /** A 1x1 PNG: the sniffer reads the IHDR, not just the magic bytes. */
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
      '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const svc = { trackedProofPayment: jest.fn(), attachTrackedProof: jest.fn() };
  const storage = { put: jest.fn(), remove: jest.fn(), signedUrl: jest.fn() };
  const controller = new PaymentController(svc as never, {} as never, storage as never);
  const req = (order = tracked()) => ({ trackedOrder: order }) as never;

  beforeEach(() => {
    jest.clearAllMocks();
    svc.trackedProofPayment.mockResolvedValue({ id: 'pay-1', proofUrl: null });
    svc.attachTrackedProof.mockResolvedValue(true);
    storage.put.mockResolvedValue({ url: 'https://cdn/payment-proof/new.png', key: 'k' });
    storage.remove.mockResolvedValue(undefined);
  });

  it('is public, throttled, and guarded by the link before the upload is read', () => {
    const handler = PaymentController.prototype.uploadTrackedProof;
    expect(Reflect.getMetadata('__guards__', handler)).toEqual([TrackedOrderGuard]);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBe(true);
  });

  it('stores the receipt and attaches it to the order payment', async () => {
    const order = tracked();
    await expect(controller.uploadTrackedProof(req(order), { buffer: png } as never)).resolves.toEqual({
      outcome: 'SENT',
    });
    expect(svc.trackedProofPayment).toHaveBeenCalledWith(order);
    expect(svc.attachTrackedProof).toHaveBeenCalledWith(order, 'pay-1', 'https://cdn/payment-proof/new.png');
    expect(storage.remove).not.toHaveBeenCalled();
  });

  it("says a cancelled order's receipt is kept", async () => {
    await expect(
      controller.uploadTrackedProof(req(tracked({ status: 'CANCELLED' })), { buffer: png } as never),
    ).resolves.toEqual({ outcome: 'KEPT_CANCELLED' });
  });

  it('stores nothing when the payment already holds a receipt', async () => {
    svc.trackedProofPayment.mockResolvedValue({ id: 'pay-1', proofUrl: 'https://cdn/payment-proof/old.png' });
    await expect(controller.uploadTrackedProof(req(), { buffer: png } as never)).resolves.toEqual({
      outcome: 'SENT',
    });
    expect(storage.put).not.toHaveBeenCalled();
    expect(svc.attachTrackedProof).not.toHaveBeenCalled();
  });

  it('deletes its own file when another receipt won the race, and survives a refused delete', async () => {
    svc.attachTrackedProof.mockResolvedValue(false);
    await controller.uploadTrackedProof(req(), { buffer: png } as never);
    expect(storage.remove).toHaveBeenCalledWith('payment-proof/new.png');
    storage.remove.mockRejectedValueOnce(new Error('denied'));
    await expect(controller.uploadTrackedProof(req(), { buffer: png } as never)).resolves.toEqual({
      outcome: 'SENT',
    });
  });

  it('refuses no file and non-image bytes before deciding anything', async () => {
    await expect(controller.uploadTrackedProof(req(), undefined)).rejects.toThrow('file is required');
    await expect(
      controller.uploadTrackedProof(req(), { buffer: Buffer.from('<svg onload=alert(1)>') } as never),
    ).rejects.toThrow('unsupported file type');
    expect(svc.trackedProofPayment).not.toHaveBeenCalled();
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('answers a storage outage with 503, attaching nothing', async () => {
    storage.put.mockRejectedValueOnce(new Error('bucket unreachable'));
    await expect(controller.uploadTrackedProof(req(), { buffer: png } as never)).rejects.toThrow(
      /Penyimpanan bukti bayar/,
    );
    expect(svc.attachTrackedProof).not.toHaveBeenCalled();
  });
});

describe('OrderCoordinationHttpAdapter.orderByTrackingToken', () => {
  const adapter = (over: Record<string, string> = {}) =>
    new OrderCoordinationHttpAdapter({
      orderServiceUrl: 'http://order.test',
      internalServiceKey: 'k',
      ...over,
    } as never);
  const answer = (body: unknown, status = 200) =>
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue({ ok: status < 300, status, json: async () => body } as unknown as Response);
  afterEach(() => jest.restoreAllMocks());

  it('reads the order behind a link with the internal key', async () => {
    const order = tracked();
    const spy = answer(order);
    await expect(adapter().orderByTrackingToken('a/b')).resolves.toEqual(order);
    const [url, init] = spy.mock.calls[0];
    expect(url).toBe('http://order.test/api/v1/orders/internal/track/a%2Fb');
    expect((init?.headers as Record<string, string>)['x-internal-key']).toBe('k');
  });

  it('reads no depot and an unknown method as null', async () => {
    answer({ ...tracked(), depotId: undefined, waPaymentMethod: 'BOGUS' });
    await expect(adapter().orderByTrackingToken('t')).resolves.toMatchObject({
      depotId: null,
      waPaymentMethod: null,
    });
  });

  it('answers null for a link order-service does not know', async () => {
    answer({ message: 'not found' }, 404);
    await expect(adapter().orderByTrackingToken('t')).resolves.toBeNull();
  });

  it('gives up on an order-service that does not answer within the timeout', async () => {
    jest.useFakeTimers();
    try {
      jest.spyOn(global, 'fetch').mockImplementation(
        (_url, init) =>
          new Promise((_resolve, reject) =>
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
          ),
      );
      const pending = adapter().orderByTrackingToken('t');
      jest.advanceTimersByTime(5000);
      await expect(pending).rejects.toThrow('aborted');
    } finally {
      jest.useRealTimers();
    }
  });

  it('throws on non-2xx, an unreadable answer, and when coordination is off', async () => {
    answer({}, 503);
    await expect(adapter().orderByTrackingToken('t')).rejects.toThrow('responded 503');
    answer({ orderId: 'o-1' });
    await expect(adapter().orderByTrackingToken('t')).rejects.toThrow('unreadable');
    await expect(adapter({ internalServiceKey: '' }).orderByTrackingToken('t')).rejects.toThrow(
      'not configured',
    );
  });
});
