import { randomUUID } from 'node:crypto';

import { PaymentService } from '../../src/application/services/payment.service';
import { PaymentController } from '../../src/modules/payment.controller';
import {
  OrderNotPayableError,
  PaymentAlreadyExistsError,
  WhatsAppOrderUnreadableError,
} from '../../src/domain/errors';
import { PaymentMethod, PaymentStatus } from '../../src/domain/payment';
import { FakeGateway, FakeOrderCoordination, InMemoryPaymentRepository, buildTestConfig } from '../support/fakes';

// WhatsApp ordering: payments/internal/for-wa-order makes sure a WhatsApp order has its active payment.
describe('PaymentService.ensureForWhatsAppOrder', () => {
  let repo: InMemoryPaymentRepository;
  let orders: FakeOrderCoordination;
  let service: PaymentService;
  const buyer = randomUUID();

  beforeEach(() => {
    repo = new InMemoryPaymentRepository();
    orders = new FakeOrderCoordination();
    service = new PaymentService(repo, new FakeGateway(), orders, buildTestConfig());
    orders.orderTotal = 46600;
    orders.orderCustomerId = buyer;
    orders.orderDepotId = 'depot-1';
  });

  it('opens a PENDING CASH row for the buyer at the order total, with the courier instruction', async () => {
    const orderId = randomUUID();
    const row = await service.ensureForWhatsAppOrder(orderId, 'CASH');
    expect(row).toMatchObject({
      orderId,
      customerId: buyer,
      method: PaymentMethod.CASH,
      amount: 46600,
      status: PaymentStatus.PENDING,
      depotId: null,
      cashierShiftId: null,
    });
    expect(row.instruction).toMatch(/kurir/i);
    expect(repo.rows).toHaveLength(1);
  });

  it('opens a PENDING QRIS row for a QRIS order', async () => {
    const row = await service.ensureForWhatsAppOrder(randomUUID(), 'QRIS');
    expect(row).toMatchObject({ method: PaymentMethod.QRIS, status: PaymentStatus.PENDING, amount: 46600 });
  });

  it('answers the active row as it is, and a second call writes nothing', async () => {
    const orderId = randomUUID();
    const first = await service.ensureForWhatsAppOrder(orderId, 'CASH');
    const again = await service.ensureForWhatsAppOrder(orderId, 'CASH');
    expect(again.id).toBe(first.id);
    expect(repo.rows).toHaveLength(1);
  });

  it('opens a fresh row after the last one FAILED', async () => {
    const orderId = randomUUID();
    const first = await service.ensureForWhatsAppOrder(orderId, 'QRIS');
    await service.fail(first.id, 'expiry');
    const second = await service.ensureForWhatsAppOrder(orderId, 'QRIS');
    expect(second.id).not.toBe(first.id);
    expect(second.status).toBe(PaymentStatus.PENDING);
  });

  it('refuses with 503 when order-service cannot say whose order it is', async () => {
    orders.orderTotal = null;
    await expect(service.ensureForWhatsAppOrder(randomUUID(), 'CASH')).rejects.toBeInstanceOf(
      WhatsAppOrderUnreadableError,
    );
    orders.orderTotal = 46600;
    orders.orderCustomerId = null;
    await expect(service.ensureForWhatsAppOrder(randomUUID(), 'CASH')).rejects.toBeInstanceOf(
      WhatsAppOrderUnreadableError,
    );
    expect(new WhatsAppOrderUnreadableError().status).toBe(503);
    expect(repo.rows).toHaveLength(0);
  });

  it('refuses a cancelled order and writes nothing', async () => {
    const orderId = randomUUID();
    orders.orderStatuses.set(orderId, 'CANCELLED');
    await expect(service.ensureForWhatsAppOrder(orderId, 'CASH')).rejects.toBeInstanceOf(OrderNotPayableError);
    expect(repo.rows).toHaveLength(0);
  });

  it('a racing call that loses reads the winner', async () => {
    const orderId = randomUUID();
    const winner = await service.ensureForWhatsAppOrder(orderId, 'CASH');
    // The first read saw nothing; the insert then met the winner's row.
    const find = jest.spyOn(repo, 'findActiveByOrder');
    find.mockResolvedValueOnce(null);
    await expect(service.ensureForWhatsAppOrder(orderId, 'CASH')).resolves.toMatchObject({ id: winner.id });
  });

  it('rethrows the race error when the winner is gone again', async () => {
    const orderId = randomUUID();
    jest.spyOn(service, 'initiate').mockRejectedValueOnce(new PaymentAlreadyExistsError());
    await expect(service.ensureForWhatsAppOrder(orderId, 'CASH')).rejects.toBeInstanceOf(PaymentAlreadyExistsError);
  });

  it('the internal route passes the order id and method straight through', async () => {
    const payments = { ensureForWhatsAppOrder: jest.fn().mockResolvedValue({ id: 'p-1' }) };
    const controller = new PaymentController(payments as never, {} as never, {} as never);
    await expect(controller.forWaOrder({ orderId: 'o-1', method: 'QRIS' })).resolves.toEqual({ id: 'p-1' });
    expect(payments.ensureForWhatsAppOrder).toHaveBeenCalledWith('o-1', 'QRIS');
  });
});
