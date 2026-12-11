import { randomUUID } from 'node:crypto';

import { PaymentService } from '../../src/application/services/payment.service';
import { PaymentMethod, PaymentStatus, RefundApproval } from '../../src/domain/payment';
import {
  FakeGateway,
  FakeOrderCoordination,
  InMemoryPaymentRepository,
  buildTestConfig,
} from '../support/fakes';

/*
 * D1 (owner, 3 Dec): a failed delivery whose courier still holds the cash must not make the
 * money disappear from the books. The payment stays PAID (the deposit still expects it) and the
 * customer's refund waits in the HQ queue for finance.
 */
describe('PaymentService.requestRefundForOrder — courier-held cash', () => {
  let repo: InMemoryPaymentRepository;
  let service: PaymentService;
  let orders: FakeOrderCoordination;
  const customer = randomUUID();

  beforeEach(() => {
    repo = new InMemoryPaymentRepository();
    orders = new FakeOrderCoordination();
    service = new PaymentService(
      repo,
      new FakeGateway(),
      orders,
      buildTestConfig(),
    );
  });

  const paid = async (method: PaymentMethod, amount = 45000) => {
    const orderId = randomUUID();
    const p = await service.initiate(customer, { orderId, method, amount });
    await service.confirm(p.id, 'kurir', amount);
    return { orderId, id: p.id };
  };
  const row = (id: string) => repo.rows.find((r) => r.id === id)!;

  it('parks a PENDING refund and leaves the cash payment PAID, however small', async () => {
    const { orderId, id } = await paid(PaymentMethod.CASH);
    await service.requestRefundForOrder(orderId, 'Pengantaran gagal', 'order-service');
    expect(row(id).status).toBe(PaymentStatus.PAID);
    expect(row(id).refundApproval).toBe(RefundApproval.PENDING);
    expect(row(id).refundRequestedBy).toBe('order-service');
    expect(row(id).refundDueAt).toBeInstanceOf(Date);
    // the courier's deposit still expects the cash
    expect(await repo.cashByOrder([orderId])).toEqual([{ orderId, amountIdr: 45000 }]);
  });

  it('the parked reason says in Indonesian that the courier still holds the cash, with the order number', async () => {
    const { orderId, id } = await paid(PaymentMethod.CASH);
    orders.orderNumbers.set(orderId, 'HM-260904-001');
    await service.requestRefundForOrder(orderId, 'Pengantaran gagal', 'order-service');
    expect(row(id).refundReason).toBe(
      'Uang tunai masih dipegang kurir — setujui setelah kurir menyetor (HM-260904-001). Pengantaran gagal',
    );
  });

  it('a replay does not park twice', async () => {
    const { orderId, id } = await paid(PaymentMethod.CASH);
    await service.requestRefundForOrder(orderId, 'Gagal', 'order-service');
    const due = row(id).refundDueAt;
    await service.requestRefundForOrder(orderId, 'Gagal', 'order-service');
    expect(row(id).refundDueAt).toEqual(due);
    expect(row(id).refundApproval).toBe(RefundApproval.PENDING);
  });

  it('a counter-paid sale is reversed as before (the courier never held that cash)', async () => {
    const { orderId, id } = await paid(PaymentMethod.CASH);
    row(id).depotId = randomUUID();
    await service.requestRefundForOrder(orderId, 'Gagal', 'order-service');
    expect(row(id).status).toBe(PaymentStatus.REFUNDED);
    expect(row(id).refundApproval).not.toBe(RefundApproval.PENDING);
  });

  /*
   * "Ambil sendiri", paid, then cancelled by the 24-hour sweep. Such an order was either never
   * collected or collected and never handed over in the console; an automatic refund would tell
   * the customer their money is coming back for water they took.
   */
  describe('a pick-up that the 24-hour sweep cancelled', () => {
    beforeEach(() => {
      orders.orderTotal = 45000;
      orders.orderIsPickup = true;
      orders.orderCustomerId = customer;
    });

    it.each([PaymentMethod.TRANSFER, PaymentMethod.QRIS])(
      'parks a PAID %s for HQ instead of refunding it, and the customer is not told it is back',
      async (method) => {
        const { orderId, id } = await paid(method);
        await service.requestRefundForOrder(orderId, 'Auto-cancelled', 'order-service');
        expect(row(id).status).toBe(PaymentStatus.PAID);
        expect(row(id).refundApproval).toBe(RefundApproval.PENDING);
        expect(row(id).refundReason).toMatch(/ambil sendiri tidak diambil tepat waktu/);
        expect(row(id).refundReason).toMatch(/Auto-cancelled/);
        expect(orders.refunded).toHaveLength(0);
      },
    );

    it('parks it for a counter-paid cash payment too: the depot has the money in its drawer', async () => {
      // Rung up by staff at the counter (a customer cannot open cash on a pick-up).
      const orderId = randomUUID();
      const p = await service.initiate(customer, {
        orderId,
        method: PaymentMethod.CASH,
        amount: 45000,
        staffFor: true,
        atCounter: true,
        depotId: randomUUID(),
      });
      await service.confirm(p.id, 'kasir', 45000);
      await service.requestRefundForOrder(orderId, 'Auto-cancelled', 'order-service');
      expect(row(p.id).status).toBe(PaymentStatus.PAID);
      expect(row(p.id).refundApproval).toBe(RefundApproval.PENDING);
    });

    it('takes the ordinary cancellation when nothing was paid', async () => {
      const orderId = randomUUID();
      const p = await service.initiate(customer, { orderId, method: PaymentMethod.TRANSFER, amount: 45000 });
      await service.requestRefundForOrder(orderId, 'Auto-cancelled', 'order-service');
      expect(row(p.id).status).not.toBe(PaymentStatus.PAID);
      expect(row(p.id).refundApproval).not.toBe(RefundApproval.PENDING);
    });

    it('does not guess when order-service cannot say: the outbox row retries', async () => {
      const { orderId, id } = await paid(PaymentMethod.TRANSFER);
      jest.spyOn(orders, 'getOrderForPayment').mockRejectedValueOnce(new Error('order-service down'));
      await expect(service.requestRefundForOrder(orderId, 'Auto-cancelled', 'order-service')).rejects.toThrow(
        /order-service down/,
      );
      expect(row(id).status).toBe(PaymentStatus.PAID);
      expect(row(id).refundApproval).not.toBe(RefundApproval.PENDING);
    });
  });

  it('a delivery paid by transfer is still reversed on the spot (not a pick-up)', async () => {
    orders.orderTotal = 45000;
    orders.orderIsPickup = false;
    orders.orderCustomerId = customer;
    const { orderId, id } = await paid(PaymentMethod.TRANSFER);
    await service.requestRefundForOrder(orderId, 'Gagal', 'order-service');
    expect(row(id).status).toBe(PaymentStatus.REFUNDED);
  });

  it('a CASH payment never collected (PENDING) is failed, nothing is parked', async () => {
    const orderId = randomUUID();
    const p = await service.initiate(customer, { orderId, method: PaymentMethod.CASH, amount: 45000 });
    await service.requestRefundForOrder(orderId, 'Tidak ada di tempat', 'order-service');
    expect(row(p.id).status).toBe(PaymentStatus.FAILED);
    expect(row(p.id).refundApproval).not.toBe(RefundApproval.PENDING);
  });

  it('a prepaid (non-cash) payment is refunded as before', async () => {
    const { orderId, id } = await paid(PaymentMethod.VA);
    await service.requestRefundForOrder(orderId, 'Gagal', 'order-service');
    expect(row(id).status).toBe(PaymentStatus.REFUNDED);
  });

  it('no payment: nothing to do', async () => {
    await expect(service.requestRefundForOrder(randomUUID(), 'x', 'order-service')).resolves.toBeNull();
  });
});
