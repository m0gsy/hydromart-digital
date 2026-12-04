import { randomUUID } from 'node:crypto';

import { PaymentService } from '../../src/application/services/payment.service';
import { CourierDepositPort, CourierDepositStatus } from '../../src/application/ports/courier-deposit.port';
import { PaymentConfigService } from '../../src/config/payment-config.service';
import {
  CourierDepositUnreadableError,
  RefundAwaitingCourierDepositError,
} from '../../src/domain/errors';
import { PaymentMethod, PaymentStatus, RefundApproval } from '../../src/domain/payment';
import { envValidationSchema } from '../../src/config/env.validation';
import { CourierDepositHttpAdapter } from '../../src/infrastructure/http/courier-deposit.http.adapter';
import {
  FakeGateway,
  FakeOrderCoordination,
  InMemoryPaymentRepository,
  buildTestConfig,
} from '../support/fakes';

/*
 * D1 follow-up (owner, 4 Dec): "Tombol Setujui ditolak sampai setoran kurir untuk pesanan itu tercatat."
 */
describe('PaymentService.approveRefund: courier deposit lock', () => {
  let repo: InMemoryPaymentRepository;
  let service: PaymentService;
  let statusFor: jest.Mock;
  const customer = randomUUID();

  beforeEach(() => {
    repo = new InMemoryPaymentRepository();
    statusFor = jest.fn();
    service = new PaymentService(
      repo,
      new FakeGateway(),
      new FakeOrderCoordination(),
      buildTestConfig(),
      undefined,
      undefined,
      undefined,
      { statusFor } as unknown as CourierDepositPort,
    );
  });

  const parked = async (method = PaymentMethod.CASH, depotId?: string) => {
    const orderId = randomUUID();
    const p = await service.initiate(customer, { orderId, method, amount: 45000 });
    await service.confirm(p.id, 'kurir', 45000);
    if (method === PaymentMethod.CASH && !depotId) {
      await service.requestRefundForOrder(orderId, 'Pengantaran gagal', 'order-service');
    } else {
      // a queued refund of a counter-cash or online payment: only the lock's own gate differs
      Object.assign(repo.rows.find((r) => r.id === p.id)!, {
        depotId: depotId ?? null,
        refundApproval: RefundApproval.PENDING,
        refundRequestedBy: 'cashier',
        refundReason: 'x',
      });
    }
    return { orderId, id: p.id };
  };
  const row = (id: string) => repo.rows.find((r) => r.id === id)!;
  const answer = (s: CourierDepositStatus) => statusFor.mockResolvedValue(s);

  it('refuses with 409 while the courier has not deposited, and writes nothing', async () => {
    const { id, orderId } = await parked();
    answer('AWAITING_DEPOSIT');
    const update = jest.spyOn(repo, 'update');
    const claim = jest.spyOn(repo, 'updateIfStatus');
    const err = await service.approveRefund(id, 'hq').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RefundAwaitingCourierDepositError);
    expect((err as RefundAwaitingCourierDepositError).status).toBe(409);
    expect(statusFor).toHaveBeenCalledWith(orderId);
    expect(update).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(row(id).status).toBe(PaymentStatus.PAID);
    expect(row(id).refundApproval).toBe(RefundApproval.PENDING);
  });

  it('lets the super admin through and audits it', async () => {
    const { id } = await parked();
    answer('AWAITING_DEPOSIT');
    const audit = jest.spyOn(service as never, 'audit' as never).mockResolvedValue(undefined as never);
    await expect(service.approveRefund(id, 'root', { isSuperAdmin: true })).resolves.toMatchObject({
      status: PaymentStatus.REFUNDED,
    });
    expect(audit).toHaveBeenCalledWith('root', 'payment.refund.approved_before_deposit', expect.anything(), expect.anything());
  });

  it.each<CourierDepositStatus>(['DEPOSITED', 'NONE'])('approves when the status is %s', async (s) => {
    const { id } = await parked();
    answer(s);
    const audit = jest.spyOn(service as never, 'audit' as never);
    await expect(service.approveRefund(id, 'hq')).resolves.toMatchObject({ status: PaymentStatus.REFUNDED });
    expect(audit).not.toHaveBeenCalledWith('hq', 'payment.refund.approved_before_deposit', expect.anything(), expect.anything());
  });

  it('answers 503 and writes nothing when the status cannot be read, even for the super admin', async () => {
    const { id } = await parked();
    statusFor.mockRejectedValue(new Error('boom'));
    const update = jest.spyOn(repo, 'update');
    const err = await service.approveRefund(id, 'root', { isSuperAdmin: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CourierDepositUnreadableError);
    expect((err as CourierDepositUnreadableError).status).toBe(503);
    expect(update).not.toHaveBeenCalled();
    expect(row(id).status).toBe(PaymentStatus.PAID);
  });

  it('makes no call for a cash payment with a depot, or for a non-cash one', async () => {
    const counter = await parked(PaymentMethod.CASH, randomUUID());
    await service.approveRefund(counter.id, 'hq');
    const online = await parked(PaymentMethod.QRIS);
    await service.approveRefund(online.id, 'hq');
    expect(statusFor).not.toHaveBeenCalled();
  });
});

describe('CourierDepositHttpAdapter', () => {
  const real = global.fetch;
  afterEach(() => {
    global.fetch = real;
  });
  const cfg = (o: Record<string, string> = {}) =>
    ({ deliveryServiceUrl: 'http://delivery:3006', internalServiceKey: 'k', ...o }) as unknown as PaymentConfigService;
  const reply = (ok: boolean, body: unknown) =>
    jest.fn().mockResolvedValue({ ok, status: ok ? 200 : 500, json: async () => body });

  it('reads the status with the internal key', async () => {
    const f = reply(true, { orderId: 'o1', status: 'AWAITING_DEPOSIT' });
    global.fetch = f as never;
    await expect(new CourierDepositHttpAdapter(cfg()).statusFor('o1')).resolves.toBe('AWAITING_DEPOSIT');
    expect(f.mock.calls[0][0]).toBe('http://delivery:3006/api/v1/settlements/internal/courier-deposit/o1');
    expect(f.mock.calls[0][1].headers).toEqual({ 'x-internal-key': 'k' });
  });

  it('fails closed on a non-2xx and on an unknown status', async () => {
    global.fetch = reply(false, {}) as never;
    await expect(new CourierDepositHttpAdapter(cfg()).statusFor('o1')).rejects.toThrow('500');
    global.fetch = reply(true, { status: 'MAYBE' }) as never;
    await expect(new CourierDepositHttpAdapter(cfg()).statusFor('o1')).rejects.toThrow('unknown');
  });

  it('fails closed when the request is aborted', async () => {
    jest.useFakeTimers();
    try {
      global.fetch = jest.fn(
        (_u: unknown, init: { signal: AbortSignal }) =>
          new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))),
      ) as never;
      const p = new CourierDepositHttpAdapter(cfg()).statusFor('o1');
      const assertion = expect(p).rejects.toThrow('aborted');
      await jest.advanceTimersByTimeAsync(5001);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });

  it('is disabled (NONE, no call) with a blank URL or key', async () => {
    const f = jest.fn();
    global.fetch = f as never;
    await expect(new CourierDepositHttpAdapter(cfg({ deliveryServiceUrl: '' })).statusFor('o1')).resolves.toBe('NONE');
    await expect(new CourierDepositHttpAdapter(cfg({ internalServiceKey: '' })).statusFor('o1')).resolves.toBe('NONE');
    expect(f).not.toHaveBeenCalled();
  });
});

describe('DELIVERY_SERVICE_URL', () => {
  const base = {
    NODE_ENV: 'production',
    PAYMENT_DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    JWT_ACCESS_SECRET: 'x'.repeat(40),
    PAYMENT_WEBHOOK_SECRET: 'w'.repeat(20),
    ORDER_SERVICE_URL: 'http://order:3004',
    INTERNAL_SERVICE_KEY: 'k'.repeat(20),
    STORAGE_PUBLIC_BASE_URL: 'https://files.example.com',
  };
  it('is required in production and optional elsewhere', () => {
    expect(envValidationSchema.validate(base).error?.message).toContain('DELIVERY_SERVICE_URL');
    expect(envValidationSchema.validate({ ...base, DELIVERY_SERVICE_URL: 'http://delivery:3006' }).error?.message ?? '').not.toContain('DELIVERY_SERVICE_URL');
    expect(envValidationSchema.validate({ ...base, NODE_ENV: 'development' }).error).toBeUndefined();
  });
  it('is exposed without a trailing slash', () => {
    expect(buildTestConfig({ DELIVERY_SERVICE_URL: 'http://delivery:3006/' }).deliveryServiceUrl).toBe('http://delivery:3006');
    expect(buildTestConfig().deliveryServiceUrl).toBe('');
  });
});
