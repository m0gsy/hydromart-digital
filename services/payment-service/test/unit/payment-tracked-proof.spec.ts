import { randomUUID } from 'node:crypto';

import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { IS_PUBLIC_KEY } from '@hydromart/platform';

import { TrackedOrder } from '../../src/application/ports/order-coordination.port';
import { PaymentService } from '../../src/application/services/payment.service';
import {
  PaymentAlreadyExistsError,
  TrackedOrderNotPayableError,
  TrackedOrderPaidError,
  TrackedOrderRefundedError,
  TrackedPaymentChangedError,
} from '../../src/domain/errors';
import { PaymentMethod, PaymentStatus } from '../../src/domain/payment';
import { OrderCoordinationHttpAdapter } from '../../src/infrastructure/http/order-coordination.http.adapter';
import { PaymentController } from '../../src/modules/payment.controller';
import { TrackedOrderGuard } from '../../src/modules/tracked-order.guard';
import {
  FakeGateway,
  FakeOrderCoordination,
  InMemoryPaymentRepository,
  buildTestConfig,
} from '../support/fakes';

/*
 * HD-4: a WhatsApp QRIS order's receipt, sent from its tracking link without login. The link is
 * the credential; the receipt goes on the order's PENDING QRIS payment, and on a cancelled order
 * it sits on a PENDING row for staff to confirm (the reconcile then refunds) or reject, never on
 * the FAILED row nothing refunds. The first receipt wins.
 */
const buyer = randomUUID();
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUv';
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
  const A = 'https://cdn/payment-proof/a.png';
  const B = 'https://cdn/payment-proof/b.png';

  beforeEach(() => {
    repo = new InMemoryPaymentRepository();
    orders = new FakeOrderCoordination();
    service = new PaymentService(repo, new FakeGateway(), orders, buildTestConfig());
    orders.orderTotal = 46600;
    orders.orderCustomerId = buyer;
    orders.orderDepotId = 'depot-1';
  });

  it("targets a CREATED order's QRIS payment, opening one when none was recorded", async () => {
    const order = tracked();
    const { payment, cancelled } = await service.trackedProofTarget(order);
    expect(cancelled).toBe(false);
    expect(payment).toMatchObject({
      orderId: order.orderId,
      method: PaymentMethod.QRIS,
      status: PaymentStatus.PENDING,
      amount: 46600,
    });
    await expect(service.trackedProofTarget(order)).resolves.toMatchObject({
      payment: { id: payment!.id },
    });
    expect(repo.rows).toHaveLength(1);
  });

  it('refuses a receipt once the payment is PAID, on a live or a cancelled order', async () => {
    const order = tracked();
    const { payment } = await service.trackedProofTarget(order);
    repo.rows.find((r) => r.id === payment!.id)!.status = PaymentStatus.PAID;
    await expect(service.trackedProofTarget(order)).rejects.toBeInstanceOf(TrackedOrderPaidError);
    await expect(
      service.trackedProofTarget({ ...order, status: 'CANCELLED' }),
    ).rejects.toBeInstanceOf(TrackedOrderPaidError);
    expect(new TrackedOrderPaidError().status).toBe(409);
  });

  it('refuses an order that no longer waits for money', async () => {
    await expect(service.trackedProofTarget(tracked({ status: 'CONFIRMED' }))).rejects.toThrow(
      'tidak lagi menunggu pembayaran',
    );
    expect(new TrackedOrderNotPayableError().status).toBe(409);
    expect(repo.rows).toHaveLength(0);
  });

  it('attaches the first receipt, records it and tells the depot; a second one changes nothing', async () => {
    const order = tracked();
    const target = await service.trackedProofTarget(order);
    const audit = jest.spyOn(service as never, 'audit' as never);
    await expect(service.attachTrackedProof(order, target, A)).resolves.toEqual({
      attached: true,
      cancelled: false,
    });
    expect(orders.notices).toEqual([
      { orderId: order.orderId, kind: 'PROOF_UPLOADED', amount: 46600 },
    ]);
    expect(audit).toHaveBeenCalledWith(
      'tracking-link',
      'payment.proof.tracking_link',
      expect.objectContaining({ id: target.payment!.id }),
      { amountIdr: 46600, method: PaymentMethod.QRIS, cancelledOrder: false },
    );
    await expect(service.attachTrackedProof(order, target, B)).resolves.toEqual({
      attached: false,
      cancelled: false,
    });
    expect(repo.rows[0].proofUrl).toBe(A);
    expect(orders.notices).toHaveLength(1);
  });

  it('a payment settled mid-upload with the order unreadable: 409, nothing attached, nobody told', async () => {
    const order = tracked();
    const target = await service.trackedProofTarget(order);
    repo.rows[0].status = PaymentStatus.FAILED; // the expiry sweep ran while the photo uploaded
    await expect(service.attachTrackedProof(order, target, A)).rejects.toBeInstanceOf(
      TrackedPaymentChangedError,
    );
    expect(repo.rows.every((r) => r.proofUrl === null)).toBe(true);
    expect(orders.notices).toEqual([]);
  });

  it('a cancel landing mid-upload keeps the receipt on a PENDING row for staff', async () => {
    const order = tracked();
    const target = await service.trackedProofTarget(order);
    repo.rows[0].status = PaymentStatus.FAILED; // failed by the cancellation
    orders.orderStatuses.set(order.orderId, 'CANCELLED');
    await expect(service.attachTrackedProof(order, target, A)).resolves.toEqual({
      attached: true,
      cancelled: true,
    });
    expect(repo.rows.map((r) => [r.status, r.proofUrl])).toEqual([
      [PaymentStatus.FAILED, null],
      [PaymentStatus.PENDING, A],
    ]);
  });

  it('an expiry landing mid-upload on a live order: the receipt goes on the payment opened again', async () => {
    const order = tracked();
    const target = await service.trackedProofTarget(order);
    repo.rows[0].status = PaymentStatus.FAILED;
    orders.orderStatuses.set(order.orderId, 'CREATED');
    await expect(service.attachTrackedProof(order, target, A)).resolves.toEqual({
      attached: true,
      cancelled: false,
    });
    expect(repo.rows.map((r) => [r.status, r.proofUrl])).toEqual([
      [PaymentStatus.FAILED, null],
      [PaymentStatus.PENDING, A],
    ]);
  });

  it('decides again only once: settled a second time is a 409', async () => {
    const order = tracked();
    const target = await service.trackedProofTarget(order);
    repo.rows[0].status = PaymentStatus.FAILED;
    orders.orderStatuses.set(order.orderId, 'CREATED');
    const attach = repo.attachProofIfFirst.bind(repo);
    jest.spyOn(repo, 'attachProofIfFirst').mockImplementation(async (id, url, opts) => {
      for (const r of repo.rows)
        if (r.status === PaymentStatus.PENDING) r.status = PaymentStatus.FAILED;
      return attach(id, url, opts);
    });
    await expect(service.attachTrackedProof(order, target, A)).rejects.toBeInstanceOf(
      TrackedPaymentChangedError,
    );
  });

  it('decided again onto a payment that already holds a receipt: lost, not stored twice', async () => {
    const order = tracked();
    const target = await service.trackedProofTarget(order);
    repo.rows[0].status = PaymentStatus.FAILED;
    orders.orderStatuses.set(order.orderId, 'CREATED');
    jest.spyOn(service, 'trackedProofTarget').mockResolvedValueOnce({
      payment: { ...repo.rows[0], status: PaymentStatus.PENDING, proofUrl: B },
      cancelled: false,
    });
    await expect(service.attachTrackedProof(order, target, A)).resolves.toEqual({
      attached: false,
      cancelled: false,
    });
  });

  it('a cancelled order already refunded takes no receipt (no second refund from a stale page)', async () => {
    const order = tracked();
    const { payment } = await service.trackedProofTarget(order);
    repo.rows.find((r) => r.id === payment!.id)!.status = PaymentStatus.REFUNDED;
    await expect(
      service.trackedProofTarget({ ...order, status: 'CANCELLED' }),
    ).rejects.toBeInstanceOf(TrackedOrderRefundedError);
    expect(new TrackedOrderRefundedError().status).toBe(409);
  });

  it('a receipt for a cancelled order whose payment failed opens a PENDING row for staff', async () => {
    const order = tracked();
    const { payment } = await service.trackedProofTarget(order);
    repo.rows[0].status = PaymentStatus.FAILED; // failed by the cancellation
    const cancelled = { ...order, status: 'CANCELLED' };
    const target = await service.trackedProofTarget(cancelled);
    expect(target).toEqual({ payment: null, cancelled: true });
    await expect(service.attachTrackedProof(cancelled, target, A)).resolves.toEqual({
      attached: true,
      cancelled: true,
    });
    const fresh = repo.rows.find((r) => r.id !== payment!.id)!;
    expect(fresh).toMatchObject({
      orderId: order.orderId,
      customerId: buyer,
      method: PaymentMethod.QRIS,
      status: PaymentStatus.PENDING,
      amount: 46600,
      proofUrl: A,
    });
    expect(repo.rows.find((r) => r.id === payment!.id)).toMatchObject({
      status: PaymentStatus.FAILED,
      proofUrl: null,
    });
    expect(orders.notices).toEqual([
      { orderId: order.orderId, kind: 'PROOF_UPLOADED', amount: 46600 },
    ]);
    // The next receipt finds that row and is kept out by the first.
    const again = await service.trackedProofTarget(cancelled);
    expect(again.payment).toMatchObject({ id: fresh.id, proofUrl: A });
  });

  it('a cancelled order that never had a payment, and one cancelled after the guard read it', async () => {
    const never = tracked({ status: 'CANCELLED' });
    await expect(service.trackedProofTarget(never)).resolves.toEqual({
      payment: null,
      cancelled: true,
    });
    const late = tracked();
    orders.orderStatuses.set(late.orderId, 'CANCELLED');
    await expect(service.trackedProofTarget(late)).resolves.toEqual({
      payment: null,
      cancelled: true,
    });
    expect(repo.rows).toHaveLength(0);
  });

  it('two late receipts racing to open the row: the loser uses the winner row', async () => {
    const order = tracked({ status: 'CANCELLED' });
    const target = await service.trackedProofTarget(order);
    await expect(service.attachTrackedProof(order, target, A)).resolves.toEqual({
      attached: true,
      cancelled: true,
    });
    // The loser read "no live payment" before the winner's row existed; the one-active index refuses it.
    jest.spyOn(repo, 'create').mockRejectedValueOnce(new PaymentAlreadyExistsError());
    await expect(service.attachTrackedProof(order, target, B)).resolves.toEqual({
      attached: false,
      cancelled: true,
    });
    expect(repo.rows).toHaveLength(1);
    expect(repo.rows[0].proofUrl).toBe(A);
  });

  it('rethrows a failed opening that no race explains', async () => {
    const order = tracked({ status: 'CANCELLED' });
    const target = { payment: null, cancelled: true };
    jest.spyOn(repo, 'create').mockRejectedValueOnce(new Error('db down'));
    await expect(service.attachTrackedProof(order, target, A)).rejects.toThrow('db down');
    // Refused as a duplicate, yet no active row to be found: nothing to attach to.
    jest.spyOn(repo, 'create').mockRejectedValueOnce(new PaymentAlreadyExistsError());
    await expect(service.attachTrackedProof(order, target, A)).rejects.toBeInstanceOf(
      PaymentAlreadyExistsError,
    );
  });

  it('rethrows other order-service errors on the CREATED path', async () => {
    jest.spyOn(service, 'ensureForWhatsAppOrder').mockRejectedValueOnce(new Error('boom'));
    await expect(service.trackedProofTarget(tracked())).rejects.toThrow('boom');
  });
});

describe('TrackedOrderGuard', () => {
  const context = (params: Record<string, unknown>) => {
    const req: Record<string, unknown> = { params };
    return { req, ctx: { switchToHttp: () => ({ getRequest: () => req }) } as never };
  };

  it('lets a CREATED or CANCELLED WhatsApp QRIS order through and hands it to the route', async () => {
    for (const status of ['CREATED', 'CANCELLED']) {
      const orders = new FakeOrderCoordination();
      const order = tracked({ status });
      orders.tracked.set(TOKEN, order);
      const { req, ctx } = context({ token: TOKEN });
      await expect(new TrackedOrderGuard(orders).canActivate(ctx)).resolves.toBe(true);
      expect(req.trackedOrder).toBe(order);
    }
  });

  it('answers one 404 for an unknown link, a cash order, an app order and a malformed token', async () => {
    const orders = new FakeOrderCoordination();
    orders.tracked.set('CashCashCashCashCash', tracked({ waPaymentMethod: 'CASH' }));
    orders.tracked.set('AppAppAppAppAppAppApp', tracked({ waPaymentMethod: null }));
    const lookup = jest.spyOn(orders, 'orderByTrackingToken');
    for (const params of [
      { token: 'NoSuchLinkNoSuchLink' },
      { token: 'CashCashCashCashCash' },
      { token: 'AppAppAppAppAppAppApp' },
      { token: '..' },
      { token: 'short' },
      {},
    ]) {
      await expect(
        new TrackedOrderGuard(orders).canActivate(context(params).ctx),
      ).rejects.toBeInstanceOf(NotFoundException);
    }
    // A token that cannot be one is refused without asking order-service.
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it('refuses an order that no longer takes a receipt before the upload is read', async () => {
    const orders = new FakeOrderCoordination();
    orders.tracked.set(TOKEN, tracked({ status: 'DELIVERED' }));
    await expect(
      new TrackedOrderGuard(orders).canActivate(context({ token: TOKEN }).ctx),
    ).rejects.toBeInstanceOf(TrackedOrderNotPayableError);
  });

  it('answers 503 when order-service cannot be asked', async () => {
    const orders = new FakeOrderCoordination();
    orders.tracked.set(TOKEN, new Error('order-service responded 500'));
    await expect(
      new TrackedOrderGuard(orders).canActivate(context({ token: TOKEN }).ctx),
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
  const svc = { trackedProofTarget: jest.fn(), attachTrackedProof: jest.fn() };
  const storage = { put: jest.fn(), remove: jest.fn(), signedUrl: jest.fn() };
  const controller = new PaymentController(svc as never, {} as never, storage as never);
  const req = (order = tracked()) => ({ trackedOrder: order }) as never;
  const target = { payment: { id: 'pay-1', proofUrl: null }, cancelled: false };

  beforeEach(() => {
    jest.clearAllMocks();
    svc.trackedProofTarget.mockResolvedValue(target);
    svc.attachTrackedProof.mockResolvedValue({ attached: true, cancelled: false });
    storage.put.mockResolvedValue({ url: 'https://cdn/payment-proof/new.png', key: 'k' });
    storage.remove.mockResolvedValue(undefined);
  });

  it('is public, throttled to 10 a minute, guarded by the link, and takes one file and nothing else', () => {
    const handler = PaymentController.prototype.uploadTrackedProof;
    expect(Reflect.getMetadata('__guards__', handler)).toEqual([TrackedOrderGuard]);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBe(true);
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(10);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60_000);
    const [interceptor] = Reflect.getMetadata('__interceptors__', handler);
    expect(new interceptor().multer.limits).toMatchObject({ files: 1, fields: 0, parts: 1 });
  });

  it('stores the receipt and attaches it to the target payment', async () => {
    const order = tracked();
    await expect(
      controller.uploadTrackedProof(req(order), { buffer: png } as never),
    ).resolves.toEqual({
      outcome: 'SENT',
    });
    expect(svc.trackedProofTarget).toHaveBeenCalledWith(order);
    expect(svc.attachTrackedProof).toHaveBeenCalledWith(
      order,
      target,
      'https://cdn/payment-proof/new.png',
    );
    expect(storage.remove).not.toHaveBeenCalled();
  });

  it("says a cancelled order's receipt is kept, from the branch the service took", async () => {
    svc.trackedProofTarget.mockResolvedValue({ payment: null, cancelled: false });
    svc.attachTrackedProof.mockResolvedValue({ attached: true, cancelled: true });
    // The guard still read CREATED: the order was cancelled while the receipt uploaded.
    await expect(
      controller.uploadTrackedProof(req(tracked()), { buffer: png } as never),
    ).resolves.toEqual({
      outcome: 'KEPT_CANCELLED',
    });
    expect(storage.put).toHaveBeenCalled();
  });

  it('stores nothing when the payment already holds a receipt, live or cancelled', async () => {
    for (const cancelled of [false, true]) {
      svc.trackedProofTarget.mockResolvedValue({
        payment: { id: 'pay-1', proofUrl: 'https://cdn/payment-proof/old.png' },
        cancelled,
      });
      await expect(controller.uploadTrackedProof(req(), { buffer: png } as never)).resolves.toEqual(
        {
          outcome: cancelled ? 'KEPT_CANCELLED' : 'SENT',
        },
      );
    }
    expect(storage.put).not.toHaveBeenCalled();
    expect(svc.attachTrackedProof).not.toHaveBeenCalled();
  });

  it('deletes its own file when another receipt won the race, and survives a refused delete', async () => {
    svc.attachTrackedProof.mockResolvedValue({ attached: false, cancelled: false });
    await controller.uploadTrackedProof(req(), { buffer: png } as never);
    expect(storage.remove).toHaveBeenCalledWith('payment-proof/new.png');
    storage.remove.mockRejectedValueOnce(new Error('denied'));
    await expect(controller.uploadTrackedProof(req(), { buffer: png } as never)).resolves.toEqual({
      outcome: 'SENT',
    });
  });

  it('deletes its own file and passes the refusal on when the payment changed meanwhile', async () => {
    svc.attachTrackedProof.mockRejectedValue(new TrackedPaymentChangedError());
    await expect(
      controller.uploadTrackedProof(req(), { buffer: png } as never),
    ).rejects.toBeInstanceOf(TrackedPaymentChangedError);
    expect(storage.remove).toHaveBeenCalledWith('payment-proof/new.png');
  });

  it('keeps its file when the attach fails for a reason that may come after the row took it', async () => {
    svc.attachTrackedProof.mockRejectedValue(new Error('connection reset'));
    await expect(controller.uploadTrackedProof(req(), { buffer: png } as never)).rejects.toThrow(
      'connection reset',
    );
    expect(storage.remove).not.toHaveBeenCalled();
  });

  it('refuses no file and non-image bytes before deciding anything', async () => {
    await expect(controller.uploadTrackedProof(req(), undefined)).rejects.toThrow(
      'file is required',
    );
    await expect(
      controller.uploadTrackedProof(req(), {
        buffer: Buffer.from('<svg onload=alert(1)>'),
      } as never),
    ).rejects.toThrow('unsupported file type');
    expect(svc.trackedProofTarget).not.toHaveBeenCalled();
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
      .mockResolvedValue({
        ok: status < 300,
        status,
        json: async () => body,
      } as unknown as Response);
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

  it("answers null only for order-service's own ORDER_NOT_FOUND", async () => {
    answer({ code: 'ORDER_NOT_FOUND', message: 'Order not found.' }, 404);
    await expect(adapter().orderByTrackingToken('t')).resolves.toBeNull();
    // A bare 404 (a release without the route, mid-deploy) is an outage, not an unknown link.
    answer({ message: 'Cannot GET' }, 404);
    await expect(adapter().orderByTrackingToken('t')).rejects.toThrow('responded 404');
  });

  it('gives up on an order-service that does not answer within the timeout', async () => {
    jest.useFakeTimers();
    try {
      jest
        .spyOn(global, 'fetch')
        .mockImplementation(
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
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => Promise.reject(new Error('html')),
      } as never);
    await expect(adapter().orderByTrackingToken('t')).rejects.toThrow('responded 200');
    answer({ orderId: 'o-1' });
    await expect(adapter().orderByTrackingToken('t')).rejects.toThrow('unreadable');
    await expect(adapter({ internalServiceKey: '' }).orderByTrackingToken('t')).rejects.toThrow(
      'not configured',
    );
  });
});
