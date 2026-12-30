import { createHmac, randomUUID } from 'node:crypto';

import { PaymentService } from '../../src/application/services/payment.service';
import {
  CashShortError,
  GatewayUnavailableError,
  InvalidWebhookSignatureError,
  PaymentAlreadyExistsError,
  PaymentAmountMismatchError,
  PaymentNotFoundError,
  InvalidRefundAmountError,
  PartialRefundOnCancelledOrderError,
  PaymentNotRefundableError,
  PickupCashAtCounterError,
  RefundNotPendingError,
  RefundSelfApprovalError,
  RefundOnCancelledOrderError,
  RefundOrderUnreadableError,
} from '../../src/domain/errors';
import { PaymentMethod, PaymentStatus, RefundApproval } from '../../src/domain/payment';
import {
  FakeGateway,
  FakeOrderCoordination,
  InMemoryPaymentRepository,
  WEBHOOK_SECRET,
  buildTestConfig,
} from '../support/fakes';

describe('PaymentService', () => {
  let repo: InMemoryPaymentRepository;
  let gateway: FakeGateway;
  let orders: FakeOrderCoordination;
  let service: PaymentService;
  const customer = randomUUID();

  beforeEach(() => {
    repo = new InMemoryPaymentRepository();
    gateway = new FakeGateway();
    orders = new FakeOrderCoordination();
    // PAY-4: the order belongs to the customer these tests pay as. Without an owner the
    // service would refuse every one of them — which is the point of the new check.
    orders.orderCustomerId = customer;
    service = new PaymentService(repo, gateway, orders, buildTestConfig());
  });

  const initiate = (method: PaymentMethod, amount = 45000, orderId = randomUUID()) =>
    service.initiate(customer, { orderId, method, amount });

  it('initiates a cash payment as PENDING with no gateway call', async () => {
    const payment = await initiate(PaymentMethod.CASH);
    expect(payment.status).toBe(PaymentStatus.PENDING);
    expect(payment.reference).toBeNull();
    expect(payment.instruction).toContain('tunai');
    expect(gateway.charges).toHaveLength(0);
  });

  // F-019: a copy of one's own payments. The till's columns and the gateway's raw answer stay out.
  it('exports one person’s payments, and says when it was cut', async () => {
    const paid = await initiate(PaymentMethod.CASH);
    repo.rows.push({ ...repo.rows[0]!, id: randomUUID(), customerId: randomUUID() });

    const out = await service.exportPerson(customer);

    expect(out).toMatchObject({ truncated: false, items: [{ orderId: paid.orderId, amount: 45000 }] });
    expect(Object.keys(out.items[0]!).sort()).toEqual(
      [
        'amount',
        'createdAt',
        'method',
        'orderId',
        'paidAt',
        'proofUrl',
        'reference',
        'refundReason',
        'refundedAmount',
        'refundedAt',
        'status',
      ].sort(),
    );
    jest
      .spyOn(repo, 'search')
      .mockResolvedValueOnce({ items: [repo.rows[0]!], total: 1001, nextCursor: null });
    await expect(service.exportPerson(customer)).resolves.toMatchObject({ truncated: true });
  });

  // Depot reconciliation: the console sends the ids of one page of its own orders, and a
  // repeated id must not cost the query twice — the DTO's bound is on what was sent, so a
  // caller repeating one order 100 times would otherwise read 100 orders' worth.
  it('listForOrders reads each order once, however often it was asked for', async () => {
    const orderId = randomUUID();
    await initiate(PaymentMethod.CASH, 45000, orderId);
    const spy = jest.spyOn(repo, 'findByOrderIds');
    const rows = await service.listForOrders([orderId, orderId]);
    expect(rows).toHaveLength(1);
    expect(spy).toHaveBeenCalledWith([orderId]);
  });

  /*
   * Fraud scan (15b). The floor of two is here and not in the DTO on purpose: a caller
   * asking for "customers with 1 or more refunds" is asking for a customer list, and this
   * route answers a review queue.
   */
  /*
   * CA-2-59: refunds are one of the five cost lines the owner named for the network P&L,
   * and the only one that lives in payment-service. A depot with no refunds is a zero, not
   * an absence: the caller renders one row per depot either way.
   */
  it('answers one refund total per depot asked for (CA-2-59)', async () => {
    const from = new Date('2026-06-30T17:00:00.000Z');
    const to = new Date('2026-07-31T17:00:00.000Z');
    const spy = jest
      .spyOn(repo, 'refundedTotalByDepot')
      .mockResolvedValue(new Map([['dep-1', 100_000]]));

    const out = await service.refundedTotalByDepot(['dep-1', 'dep-2'], from, to);

    expect(out).toEqual([
      { depotId: 'dep-1', refundedIdr: 100_000 },
      { depotId: 'dep-2', refundedIdr: 0 },
    ]);
    expect(spy).toHaveBeenCalledWith(['dep-1', 'dep-2'], from, to);
  });

  it('lists refunds per order, bounded, straight from the repository (PLP-13)', async () => {
    const from = new Date('2026-06-30T17:00:00.000Z');
    const to = new Date('2026-07-31T17:00:00.000Z');
    const spy = jest
      .spyOn(repo, 'refundedByOrder')
      .mockResolvedValue([{ depotId: 'dep-1', orderId: 'o-1', refundedIdr: 9 }]);
    expect(await service.refundedByOrder(['dep-1'], from, to)).toEqual([
      { depotId: 'dep-1', orderId: 'o-1', refundedIdr: 9 },
    ]);
    expect(spy).toHaveBeenCalledWith(['dep-1'], from, to, 5000);
  });

  it('never reports below two refunds, however low the caller asks', async () => {
    const spy = jest.spyOn(repo, 'refundCountsByCustomer').mockResolvedValue([]);
    const from = new Date('2026-07-01');
    const to = new Date('2026-08-01');

    await service.refundCountsByCustomer(from, to, 1);
    expect(spy).toHaveBeenCalledWith(from, to, 2);

    await service.refundCountsByCustomer(from, to, 5);
    expect(spy).toHaveBeenLastCalledWith(from, to, 5);
  });

  /*
   * AUTHZ-2. `confirm`, `fail` and `refund` loaded the payment by id and settled it. A depot
   * head, a courier or a manager holds those capabilities for THEIR depot; nothing checked
   * which depot the money belonged to, and an order id is not a secret — the queue screens
   * hand them out. Marking another depot's transfer PAID confirms their order; marking it
   * FAILED strands a customer who has already paid.
   *
   * The payment row cannot answer this: its `depotId` is the till of a counter sale and is
   * null for every delivery payment (see the schema note). The order's depot is the answer,
   * so it is read from order-service — and read only when the caller is depot-scoped, so the
   * finance/HQ path costs nothing extra.
   */
  describe("settling another depot's payment", () => {
    const DEPOT_A = '11111111-1111-1111-1111-111111111111';
    const DEPOT_B = '22222222-2222-2222-2222-222222222222';
    const outsider = { sub: 'kepala-a', role: 'KEPALA_DEPOT', depotId: DEPOT_A } as never;
    const insider = { sub: 'kepala-b', role: 'KEPALA_DEPOT', depotId: DEPOT_B } as never;

    const paymentAtDepotB = async () => {
      const orderId = randomUUID();
      const payment = await initiate(PaymentMethod.CASH, 45000, orderId);
      orders.orderDepots.set(orderId, DEPOT_B);
      return payment;
    };

    it('refuses confirm, fail and refund from a depot head of another depot', async () => {
      const p1 = await paymentAtDepotB();
      await expect(
        service.confirm(p1.id, 'kepala-a', undefined, undefined, outsider),
      ).rejects.toThrow(/depot/i);
      await expect(service.fail(p1.id, 'kepala-a', outsider)).rejects.toThrow(/depot/i);
      expect(repo.rows[0].status).toBe(PaymentStatus.PENDING);

      await service.confirm(p1.id, 'kepala-b', undefined, undefined, insider);
      await expect(service.refund(p1.id, 'kepala-a', 'salah', outsider)).rejects.toThrow(/depot/i);
    });

    // Fail closed: if order-service cannot say whose order it is, a depot-scoped caller does
    // not get to settle it. An unscoped caller (finance, super admin) is unaffected.
    it('refuses a depot-scoped caller when the order depot cannot be read', async () => {
      const p = await paymentAtDepotB();
      orders.orderDepots.clear();
      await expect(
        service.confirm(p.id, 'kepala-b', undefined, undefined, insider),
      ).rejects.toThrow(/depot/i);
      await expect(service.confirm(p.id, 'finance-1')).resolves.toMatchObject({
        status: PaymentStatus.PAID,
      });
    });

    /*
     * AUTHZ-B2 — the READ half, which AUTHZ-2 left open.
     *
     * `GET payments/for-order/:orderId` was `listAll({ orderId })` behind
     * `@Can('paymentRead')`, and `paymentRead` reaches STAFF_DEPOT, KEPALA_DEPOT,
     * SUPERVISOR and ASSISTANT_SUPERVISOR — all depot-scoped. `DepotScopeGuard` never saw
     * the route because the parameter is called `orderId`, so one order UUID read any
     * depot's payment history. Delete the `assertOrderDepotAccess` call in `listForOrderAs`
     * and the first expectation below returns rows instead of throwing.
     */
    it("refuses an order's payment history to a depot head of another depot", async () => {
      const p = await paymentAtDepotB();
      await expect(service.listForOrderAs(p.orderId, outsider)).rejects.toThrow(/depot/i);
      await expect(service.listForOrderAs(p.orderId, insider)).resolves.toMatchObject({
        total: 1,
      });
      // Unscoped callers are untouched, and cost no order lookup.
      await expect(service.listForOrderAs(p.orderId, undefined)).resolves.toMatchObject({
        total: 1,
      });
    });

    // Same fail-closed rule as settling: an order whose depot cannot be read is not
    // readable by a depot-scoped caller either.
    // PAY-1: the staff read behind the proof link carries the same depot rule.
    it('refuses a payment to a depot head of another depot', async () => {
      const p = await paymentAtDepotB();
      await expect(service.getForStaff(p.id, outsider)).rejects.toThrow(/depot/i);
      await expect(service.getForStaff(p.id, insider)).resolves.toMatchObject({ id: p.id });
    });

    it('refuses the history when the order depot cannot be read', async () => {
      const p = await paymentAtDepotB();
      orders.orderDepots.clear();
      await expect(service.listForOrderAs(p.orderId, insider)).rejects.toThrow(/depot/i);
    });

    /*
     * PAY-2 + PAY-3: the two BATCH reads. Both took the id set on trust, so a kepala depot
     * posting another depot's order ids read that depot's payments and cash totals. One
     * foreign or unreadable order refuses the whole batch.
     */
    it("refuses batch payment and cash reads that include another depot's order", async () => {
      const p = await paymentAtDepotB();
      await expect(service.listForOrders([p.orderId], outsider)).rejects.toThrow(/depot/i);
      await expect(service.cashCollected([p.orderId], outsider)).rejects.toThrow(/depot/i);
      await expect(service.listForOrders([p.orderId], insider)).resolves.toHaveLength(1);
      await expect(service.cashCollected([p.orderId], insider)).resolves.toMatchObject({
        count: 0,
      });
      const unknown = randomUUID();
      await expect(service.listForOrders([p.orderId, unknown], insider)).rejects.toThrow(/depot/i);
      // Unscoped callers (finance, the internal key) are untouched.
      await expect(service.listForOrders([p.orderId, unknown])).resolves.toHaveLength(1);
      await expect(service.listForOrders([], insider)).resolves.toEqual([]);
    });
  });

  it('initiates an online payment with a gateway charge and reference', async () => {
    const payment = await initiate(PaymentMethod.VA);
    expect(payment.status).toBe(PaymentStatus.PENDING);
    expect(payment.reference).toMatch(/^REF-/);
    expect(gateway.charges).toHaveLength(1);
  });

  // QRIS is a manual/direct-to-depot method: depots use their own static QRIS
  // paid directly to the depot and settled by staff via confirm — no gateway.
  it('initiates a QRIS payment as PENDING with no gateway call', async () => {
    const payment = await initiate(PaymentMethod.QRIS);
    expect(payment.status).toBe(PaymentStatus.PENDING);
    expect(payment.reference).toBeNull();
    expect(gateway.charges).toHaveLength(0);
  });

  it('fails closed and marks the payment FAILED when the gateway errors', async () => {
    gateway.throwOnCharge = true;
    await expect(initiate(PaymentMethod.VA)).rejects.toBeInstanceOf(GatewayUnavailableError);
    expect(repo.rows[0].status).toBe(PaymentStatus.FAILED);
  });

  it('rejects a payment whose amount differs from the order total (SEC-1)', async () => {
    orders.orderTotal = 45000;
    await expect(initiate(PaymentMethod.CASH, 1000)).rejects.toBeInstanceOf(
      PaymentAmountMismatchError,
    );
    expect(repo.rows).toHaveLength(0);
  });

  it('accepts a payment whose amount matches the order total (SEC-1)', async () => {
    orders.orderTotal = 45000;
    const payment = await initiate(PaymentMethod.CASH, 45000);
    expect(payment.status).toBe(PaymentStatus.PENDING);
  });

  /*
   * PAY-4. `initiate` validated the AMOUNT against the authoritative total and never asked
   * whose order it was, so a customer could open a payment against any order id at all —
   * and the mismatch error then answered with the real total, which turns a walk of the id
   * space into a price list for other people's orders.
   */
  it('refuses to open a payment on somebody else’s order', async () => {
    orders.orderTotal = 45000;
    orders.orderCustomerId = randomUUID();
    await expect(initiate(PaymentMethod.CASH, 45000)).rejects.toThrow(/tidak ditemukan/);
    expect(repo.rows).toHaveLength(0);
  });

  it('does not say what the real total was', async () => {
    orders.orderTotal = 135_000;
    await expect(initiate(PaymentMethod.CASH, 1000)).rejects.toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('135000') }),
    );
  });

  // A counter sale is rung up BY staff FOR the buyer, so ownership is not the cashier's.
  it('lets staff open a payment for the buyer at the counter', async () => {
    orders.orderTotal = 45000;
    orders.orderCustomerId = randomUUID();
    const payment = await service.initiate(orders.orderCustomerId, {
      orderId: randomUUID(),
      method: PaymentMethod.CASH,
      amount: 45000,
      staffFor: true,
      atCounter: true,
    });
    expect(payment.status).toBe(PaymentStatus.PENDING);
  });

  // The staff route's right is the `paymentSettle` capability, which says nothing about WHOSE order.
  // A cashier or a franchise owner could open a PENDING cash payment on another depot's order, which
  // blocks the real buyer and is not on the expiry sweep. The order's depot has to be the caller's:
  // the depot named in the body is only the till.
  describe('staff opening a payment on an order', () => {
    const open = (depotId: string | null, actor: unknown, till: string | null = null) => {
      orders.orderTotal = 45000;
      orders.orderCustomerId = randomUUID();
      orders.orderDepotId = depotId;
      return service.initiate(orders.orderCustomerId, {
        orderId: randomUUID(),
        method: PaymentMethod.CASH,
        amount: 45000,
        staffFor: true,
        atCounter: true,
        depotId: till,
        staffActor: actor as never,
      });
    };
    const owner = (depots: string[]) => ({ sub: 'o-1', role: 'FRANCHISE_OWNER', depotIds: depots });

    it("refuses an order of another depot, whatever till the body names", async () => {
      await expect(open('depot-b', owner(['depot-a']), 'depot-a')).rejects.toThrow(/depot/i);
      expect(repo.rows).toHaveLength(0);
    });

    it('lets the caller open a payment on an order of their own depot', async () => {
      await expect(open('depot-a', owner(['depot-a']), 'depot-a')).resolves.toMatchObject({
        status: PaymentStatus.PENDING,
      });
    });

    it('refuses a depot-scoped caller an order that belongs to no depot yet', async () => {
      await expect(open(null, owner(['depot-a']))).rejects.toThrow(/depot/i);
    });

    it('leaves an unscoped caller (finance) and an internal call (no actor) alone', async () => {
      await expect(
        open('depot-b', { sub: 'f-1', role: 'FINANCE' }),
      ).resolves.toMatchObject({ status: PaymentStatus.PENDING });
      await expect(open('depot-b', undefined)).resolves.toMatchObject({
        status: PaymentStatus.PENDING,
      });
    });
  });

  /*
   * Self-pickup ("ambil sendiri"): the customer collects the order at the depot. They either pay
   * in advance by transfer or QRIS from the app, or pay at the depot counter — and cash is only
   * ever taken by staff across that counter, through the staff route. A PENDING cash payment the
   * customer opened would sit on the order and, since an order carries one active payment, lock
   * the counter's own payment out. So the customer route refuses it.
   */
  describe('a pickup order', () => {
    beforeEach(() => {
      orders.orderTotal = 45000;
      orders.orderIsPickup = true;
    });

    it('refuses cash opened by the customer, with its own code, and writes no payment', async () => {
      await expect(initiate(PaymentMethod.CASH)).rejects.toBeInstanceOf(PickupCashAtCounterError);
      await expect(initiate(PaymentMethod.CASH)).rejects.toMatchObject({
        code: 'PAYMENT_PICKUP_CASH_AT_COUNTER',
        status: 409,
        message: 'Tunai untuk ambil sendiri dibayar di kasir depot.',
      });
      expect(repo.rows).toHaveLength(0);
    });

    it('still takes a transfer or a QRIS from the customer, to be confirmed by staff', async () => {
      for (const method of [PaymentMethod.TRANSFER, PaymentMethod.QRIS]) {
        expect(await initiate(method)).toMatchObject({ method, status: PaymentStatus.PENDING });
      }
      expect(repo.rows).toHaveLength(2);
    });

    it('still lets the counter ring up cash for the buyer through the staff route', async () => {
      orders.orderCustomerId = randomUUID();
      const payment = await service.initiate(orders.orderCustomerId, {
        orderId: randomUUID(),
        method: PaymentMethod.CASH,
        amount: 45000,
        staffFor: true,
        atCounter: true,
      });
      expect(payment).toMatchObject({ method: PaymentMethod.CASH, status: PaymentStatus.PENDING });
      expect(repo.rows).toHaveLength(1);
    });

    it("books the counter's cash against the ORDER's depot, whatever the client sent", async () => {
      const depotId = randomUUID();
      orders.orderCustomerId = randomUUID();
      orders.orderDepotId = depotId;
      // A till that forgot the field...
      const without = await service.initiate(orders.orderCustomerId, {
        orderId: randomUUID(),
        method: PaymentMethod.CASH,
        amount: 45000,
        staffFor: true,
        atCounter: true,
      });
      expect(without.depotId).toBe(depotId);
      // ...and one that named another depot: the goods and the cash are at this order's counter.
      orders.orderIsPickup = true;
      const other = await service.initiate(orders.orderCustomerId, {
        orderId: randomUUID(),
        method: PaymentMethod.CASH,
        amount: 45000,
        staffFor: true,
        atCounter: true,
        depotId: randomUUID(),
      });
      expect(other.depotId).toBe(depotId);
    });

    it('leaves a counter sale that is not a pick-up booked against the depot the till named', async () => {
      orders.orderIsPickup = false;
      orders.orderCustomerId = randomUUID();
      orders.orderDepotId = randomUUID();
      const till = randomUUID();
      const sale = await service.initiate(orders.orderCustomerId, {
        orderId: randomUUID(),
        method: PaymentMethod.CASH,
        amount: 45000,
        staffFor: true,
        atCounter: true,
        depotId: till,
      });
      expect(sale.depotId).toBe(till);
    });

    // The check sits after "whose order is it" and "is it already over", and before the amount
    // check: a stranger is not told this is a pickup order, and nobody is told the total.
    it('answers not-yours, then over, then cash-at-the-counter, then the amount', async () => {
      const orderId = randomUUID();
      orders.orderCustomerId = randomUUID();
      await expect(initiate(PaymentMethod.CASH, 45000, orderId)).rejects.toThrow(/tidak ditemukan/);

      orders.orderCustomerId = customer;
      orders.orderStatuses.set(orderId, 'CANCELLED');
      await expect(initiate(PaymentMethod.CASH, 45000, orderId)).rejects.toThrow(/dibatalkan/);

      orders.orderStatuses.clear();
      await expect(initiate(PaymentMethod.CASH, 1000, orderId)).rejects.toBeInstanceOf(
        PickupCashAtCounterError,
      );
      expect(repo.rows).toHaveLength(0);
    });

    // Not a pickup order = nothing changes: cash on delivery is still opened by the customer.
    it('leaves an ordinary delivery order paying cash on delivery as before', async () => {
      orders.orderIsPickup = false;
      expect(await initiate(PaymentMethod.CASH)).toMatchObject({
        method: PaymentMethod.CASH,
        status: PaymentStatus.PENDING,
      });
    });

    // Coordination switched off (dev): there is no answer to read, so there is nothing to refuse on.
    it('cannot tell a pickup order apart while order coordination is off', async () => {
      orders.orderTotal = null;
      expect(await initiate(PaymentMethod.CASH)).toMatchObject({ status: PaymentStatus.PENDING });
    });
  });

  it('rejects a second active payment for the same order', async () => {
    const orderId = randomUUID();
    await initiate(PaymentMethod.CASH, 45000, orderId);
    await expect(initiate(PaymentMethod.CASH, 45000, orderId)).rejects.toBeInstanceOf(
      PaymentAlreadyExistsError,
    );
  });

  it('confirms a pending payment as PAID', async () => {
    const payment = await initiate(PaymentMethod.CASH);
    const confirmed = await service.confirm(payment.id, 'staff');
    expect(confirmed.status).toBe(PaymentStatus.PAID);
    expect(confirmed.paidAt).not.toBeNull();
    // A settled payment confirms its order (CREATED→CONFIRMED).
    expect(orders.confirmedOrderIds).toEqual([confirmed.orderId]);
  });

  it('records cash tendered and change owed when confirming a COD payment (7a)', async () => {
    const payment = await initiate(PaymentMethod.CASH, 45000);
    const confirmed = await service.confirm(payment.id, 'driver', 50000);
    expect(confirmed.status).toBe(PaymentStatus.PAID);
    expect(confirmed.cashReceived).toBe(50000);
    expect(confirmed.changeGiven).toBe(5000);
  });

  it('rejects a COD confirm when the cash handed over is short', async () => {
    const payment = await initiate(PaymentMethod.CASH, 45000);
    await expect(service.confirm(payment.id, 'driver', 40000)).rejects.toBeInstanceOf(
      CashShortError,
    );
    // Payment stays PENDING — nothing settled.
    expect(repo.rows[0].status).toBe(PaymentStatus.PENDING);
  });

  it('refunds a paid online payment via the gateway (BR: online-paid cancel needs refund)', async () => {
    const payment = await initiate(PaymentMethod.VA);
    await service.confirm(payment.id, 'staff');
    const refunded = await service.refund(payment.id, 'finance', 'order cancelled');
    expect(refunded.status).toBe(PaymentStatus.REFUNDED);
    expect(refunded.refundedAmount).toBe(45000);
    expect(refunded.refundReason).toBe('order cancelled');
    // Notifies order-service so the refund lands on the order's depot (reconciliation 22a).
    expect(orders.refunded).toEqual([{ orderId: payment.orderId, amount: 45000 }]);
  });

  /*
   * DEP-26 (owner decision 2026-11-09). A refund was always the whole payment, so a dispute
   * that was only partly justified (OVERCHARGED by 20.000 on a 45.000 order) refunded all of it.
   * An optional amount refunds part: the payment still ends REFUNDED (one refund per payment -
   * there is no second partial), with `refundedAmount` the part actually returned. That amount,
   * not the payment total, is what the gateway is asked for, what the HQ threshold is measured
   * against, and what the order is told.
   */
  describe('partial refund (DEP-26)', () => {
    it('refunds only the amount asked for, to the gateway and to the order', async () => {
      const payment = await initiate(PaymentMethod.VA);
      await service.confirm(payment.id, 'staff');
      const refunded = await service.refund(payment.id, 'finance', 'overcharged', undefined, 20000);
      expect(refunded.status).toBe(PaymentStatus.REFUNDED);
      expect(refunded.refundedAmount).toBe(20000);
      expect(gateway.refunds).toHaveLength(1);
      expect(gateway.refunds[0]).toMatchObject({ amount: 20000 });
      expect(orders.refunded).toEqual([{ orderId: payment.orderId, amount: 20000 }]);
    });

    it('HD-6 A3: a part-refund, a second payment, and a second part-refund add up on the order', async () => {
      const first = await initiate(PaymentMethod.VA);
      await service.confirm(first.id, 'staff');
      await service.refund(first.id, 'finance', 'overcharged', undefined, 20000);
      // The rest of the first payment still counts as kept money.
      expect(await service.revenueByMethod({})).toEqual([
        expect.objectContaining({ method: PaymentMethod.VA, amount: 25000, count: 1 }),
      ]);
      const second = await service.initiate(first.customerId, {
        orderId: first.orderId,
        method: PaymentMethod.VA,
        amount: 10000,
      });
      await service.confirm(second.id, 'staff');
      await service.refund(second.id, 'finance', 'again', undefined, 4000);
      expect(orders.refunded.map((r) => r.amount)).toEqual([20000, 24000]);
    });

    it('no amount still refunds the whole payment (unchanged)', async () => {
      const payment = await initiate(PaymentMethod.VA);
      await service.confirm(payment.id, 'staff');
      expect((await service.refund(payment.id, 'finance')).refundedAmount).toBe(45000);
    });

    it('refuses an amount that is not positive, not whole, or more than was paid', async () => {
      const payment = await initiate(PaymentMethod.VA);
      await service.confirm(payment.id, 'staff');
      for (const bad of [0, -5, 12.5, 45001]) {
        await expect(service.refund(payment.id, 'finance', 'x', undefined, bad)).rejects.toBeInstanceOf(
          InvalidRefundAmountError,
        );
      }
      expect(gateway.refunds).toHaveLength(0);
      expect(repo.rows[0].status).toBe(PaymentStatus.PAID);
    });

    it('measures the HQ threshold against the refund, not the payment', async () => {
      const payment = await initiate(PaymentMethod.VA, 150000);
      await service.confirm(payment.id, 'staff');
      // 60.000 of a 150.000 payment is under the 100.000 threshold: it settles at once.
      const small = await service.refund(payment.id, 'finance', 'part', undefined, 60000);
      expect(small.status).toBe(PaymentStatus.REFUNDED);
      expect(small.refundedAmount).toBe(60000);
    });

    // Flow 6b: a refund queued for HQ tells the accounts that may decide it; a failing alert
    // never fails the request, and a refund that settles at once tells nobody.
    it('tells the deciders about a refund that waits in the HQ queue', async () => {
      const told: unknown[] = [];
      const alerted = new PaymentService(repo, gateway, orders, buildTestConfig(), undefined, undefined, {
        requested: jest.fn(async (a: unknown) => void told.push(a)),
      });
      const payment = await initiate(PaymentMethod.VA, 250000);
      await service.confirm(payment.id, 'staff');
      await alerted.refund(payment.id, 'mgr', 'part', undefined, 120000);
      expect(told).toEqual([{ paymentId: payment.id, depotId: null, amount: 120000 }]);
      // The request grows (a cancellation after a part-refund): the deciders hear the new sum.
      await alerted.refund(payment.id, 'mgr', 'cancel', undefined, 250000);
      expect(told).toEqual([
        { paymentId: payment.id, depotId: null, amount: 120000 },
        { paymentId: payment.id, depotId: null, amount: 250000 },
      ]);
      told.length = 1;

      const small = await initiate(PaymentMethod.VA, 150000);
      await service.confirm(small.id, 'staff');
      await alerted.refund(small.id, 'finance', 'part', undefined, 60000);
      expect(told).toHaveLength(1);

      const failing = new PaymentService(repo, gateway, orders, buildTestConfig(), undefined, undefined, {
        requested: jest.fn(async () => {
          throw new Error('crm down');
        }),
      });
      const third = await initiate(PaymentMethod.VA, 250000);
      await service.confirm(third.id, 'staff');
      await expect(failing.refund(third.id, 'mgr', 'part', undefined, 120000)).resolves.toMatchObject({
        refundApproval: RefundApproval.PENDING,
      });
    });

    // A franchise owner decides the refunds of their own depots, so the alert has to say which depot.
    it("names the order's depot in the alert when the payment has none", async () => {
      const told: unknown[] = [];
      const alerted = new PaymentService(repo, gateway, orders, buildTestConfig(), undefined, undefined, {
        requested: jest.fn(async (a: unknown) => void told.push(a)),
      });
      const payment = await initiate(PaymentMethod.VA, 250000);
      await service.confirm(payment.id, 'staff');
      orders.orderDepots.set(payment.orderId, 'dep-9');
      await alerted.refund(payment.id, 'mgr', 'part', undefined, 120000);
      await new Promise((r) => setImmediate(r));
      expect(told).toEqual([{ paymentId: payment.id, depotId: 'dep-9', amount: 120000 }]);
    });

    it('queues a partial refund above the threshold and settles exactly that amount on approval', async () => {
      const payment = await initiate(PaymentMethod.VA, 250000);
      await service.confirm(payment.id, 'staff');
      const queued = await service.refund(payment.id, 'mgr', 'part', undefined, 120000);
      expect(queued.refundApproval).toBe(RefundApproval.PENDING);
      expect(queued.status).toBe(PaymentStatus.PAID);
      expect(queued.refundedAmount).toBe(120000);
      expect(gateway.refunds).toHaveLength(0);

      const settled = await service.approveRefund(payment.id, 'hq');
      expect(settled.status).toBe(PaymentStatus.REFUNDED);
      expect(settled.refundedAmount).toBe(120000);
      expect(gateway.refunds[0]).toMatchObject({ amount: 120000 });
      expect(orders.refunded.at(-1)).toEqual({ orderId: payment.orderId, amount: 120000 });
    });
  });

  /*
   * Review of #861 (money path). Four ways a partial refund could cost the customer money or
   * leave a wrong number behind, each pinned here.
   */
  describe('partial refund: the risky paths (DEP-26 review)', () => {
    async function pendingPartial(total = 250000, part = 120000) {
      const payment = await initiate(PaymentMethod.VA, total);
      await service.confirm(payment.id, 'staff');
      const queued = await service.refund(payment.id, 'mgr', 'part', undefined, part);
      expect(queued.refundApproval).toBe(RefundApproval.PENDING);
      return payment;
    }

    it('a later FULL refund (the order was cancelled) replaces a smaller pending request', async () => {
      const payment = await pendingPartial();
      const after = await service.cancelForOrder(payment.orderId, 'dibatalkan', 'order-service');
      expect(after?.refundApproval).toBe(RefundApproval.PENDING);
      expect(after?.refundedAmount).toBe(250000);
      const settled = await service.approveRefund(payment.id, 'hq');
      expect(settled.refundedAmount).toBe(250000);
      expect(gateway.refunds.at(-1)).toMatchObject({ amount: 250000 });
    });

    it('a smaller or equal request while one is pending changes nothing (the first stands)', async () => {
      const payment = await pendingPartial();
      const again = await service.refund(payment.id, 'mgr', 'lagi', undefined, 60000);
      expect(again.refundedAmount).toBe(120000);
      const same = await service.refund(payment.id, 'mgr', 'lagi', undefined, 120000);
      expect(same.refundedAmount).toBe(120000);
    });

    it('rejecting a partial request leaves no refunded amount on the PAID payment', async () => {
      const payment = await pendingPartial();
      // The rejection guard fails closed: order-service has to be able to say the order is standing.
      orders.orderStatuses.set(payment.orderId, 'DELIVERED');
      const rejected = await service.rejectRefund(payment.id, 'hq', 'tidak wajar');
      expect(rejected.status).toBe(PaymentStatus.PAID);
      expect(rejected.refundApproval).toBe(RefundApproval.REJECTED);
      expect(rejected.refundedAmount).toBeNull();
    });

    it('refuses a part-refund on an order that is already cancelled: it is owed in full', async () => {
      const payment = await initiate(PaymentMethod.VA);
      await service.confirm(payment.id, 'staff');
      orders.orderStatuses.set(payment.orderId, 'CANCELLED');
      await expect(service.refund(payment.id, 'mgr', 'x', undefined, 20000)).rejects.toBeInstanceOf(
        PartialRefundOnCancelledOrderError,
      );
      expect(gateway.refunds).toHaveLength(0);
      // The full amount is still fine.
      expect((await service.refund(payment.id, 'mgr', 'x')).refundedAmount).toBe(45000);
    });

    it('a cancellation AFTER a part-refund cannot refund the rest, so it is recorded as owed', async () => {
      const payment = await initiate(PaymentMethod.VA);
      await service.confirm(payment.id, 'staff');
      await service.refund(payment.id, 'mgr', 'part', undefined, 20000);
      const audit = jest.spyOn(service as never, 'audit' as never);
      const out = await service.cancelForOrder(payment.orderId, 'dibatalkan', 'order-service');
      expect(out).toBeNull();
      expect(audit).toHaveBeenCalledWith(
        'order-service',
        'payment.refund.remainder_owed',
        expect.objectContaining({ id: payment.id }),
        expect.objectContaining({ remainderIdr: 25000 }),
      );
    });

    it('a failed gateway call for a partial hands the claim back with the queued amount intact', async () => {
      const payment = await pendingPartial();
      gateway.throwOnRefund = true;
      await expect(service.approveRefund(payment.id, 'hq')).rejects.toBeInstanceOf(GatewayUnavailableError);
      const row = repo.rows.find((r) => r.id === payment.id)!;
      expect(row.status).toBe(PaymentStatus.PAID);
      expect(row.refundApproval).toBe(RefundApproval.PENDING);
      expect(row.refundedAmount).toBe(120000);
    });
  });

  // B-9: refund read the payment, checked isRefundable, called the GATEWAY, and only then
  // wrote — on `id` alone, with no status predicate. Two concurrent refunds both passed the
  // check and both sent money back. These pin the two halves of the fix: the claim happens
  // before anything is spent, and a caller that loses the claim spends nothing.
  it('claims the payment before calling the gateway, never after', async () => {
    const payment = await initiate(PaymentMethod.VA);
    await service.confirm(payment.id, 'staff');

    const order: string[] = [];
    const realClaim = repo.updateIfStatus.bind(repo);
    jest.spyOn(repo, 'updateIfStatus').mockImplementation(async (...args) => {
      order.push('claim');
      return realClaim(...args);
    });
    jest.spyOn(gateway, 'refund').mockImplementation(async (reference, amount) => {
      order.push('gateway');
      return { reference: `RFN-${reference}`, raw: JSON.stringify({ refunded: amount }) };
    });

    await service.refund(payment.id, 'finance');

    // The trailing 'claim' is the settle write after the gateway, now conditional on REFUNDED
    // too. What this pins is that the FIRST claim precedes the gateway call.
    expect(order).toEqual(['claim', 'gateway', 'claim']);
  });

  it('does not pay a customer twice when a second refund loses the claim', async () => {
    const payment = await initiate(PaymentMethod.VA);
    await service.confirm(payment.id, 'staff');

    await service.refund(payment.id, 'finance', 'first');
    expect(gateway.refunds).toHaveLength(1);

    // The loser must be refused, and above all must not reach the gateway a second time.
    await expect(service.refund(payment.id, 'finance', 'second')).rejects.toBeInstanceOf(
      PaymentNotRefundableError,
    );
    expect(gateway.refunds).toHaveLength(1);
  });

  // The single-threaded path can never reach this: by the time a second refund runs, the
  // isRefundable check already rejects it. Losing the CLAIM is the genuinely concurrent
  // case — two callers past that check at the same time — so it is forced here. Without
  // this branch the second caller would fall through and refund again.
  it('refuses a caller that passed the check but lost the claim to a racer', async () => {
    const payment = await initiate(PaymentMethod.VA);
    await service.confirm(payment.id, 'staff');
    jest.spyOn(repo, 'updateIfStatus').mockResolvedValue(null);

    await expect(service.refund(payment.id, 'finance')).rejects.toBeInstanceOf(
      PaymentNotRefundableError,
    );
    expect(gateway.refunds).toHaveLength(0);
  });

  it('hands the claim back when the gateway refuses, so the refund can be retried', async () => {
    const payment = await initiate(PaymentMethod.VA);
    await service.confirm(payment.id, 'staff');
    gateway.throwOnRefund = true;

    await expect(service.refund(payment.id, 'finance')).rejects.toBeInstanceOf(
      GatewayUnavailableError,
    );
    // Still refundable: a failed gateway call must not strand the payment as REFUNDED with
    // the money never sent.
    expect(repo.rows[0].status).toBe(PaymentStatus.PAID);

    gateway.throwOnRefund = false;
    const retried = await service.refund(payment.id, 'finance');
    expect(retried.status).toBe(PaymentStatus.REFUNDED);
    expect(gateway.refunds).toHaveLength(1);
  });

  it('refuses to refund a payment that is not PAID', async () => {
    const payment = await initiate(PaymentMethod.CASH);
    await expect(service.refund(payment.id, 'finance')).rejects.toBeInstanceOf(
      PaymentNotRefundableError,
    );
  });

  // Feature 14a — HQ refund-approval queue (default threshold Rp 100k).
  const paidOver = async (amount: number) => {
    const payment = await initiate(PaymentMethod.VA, amount);
    await service.confirm(payment.id, 'staff');
    return payment;
  };

  it('queues a high-value refund for HQ approval instead of settling immediately', async () => {
    const payment = await paidOver(150_000);
    const queued = await service.refund(payment.id, 'finance', 'galon bocor');
    expect(queued.status).toBe(PaymentStatus.PAID); // not settled yet
    expect(queued.refundApproval).toBe(RefundApproval.PENDING);
    expect(queued.refundReason).toBe('galon bocor');
    // Who asked travels with the row, so the queue can say "diajukan oleh" — information
    // only, it gates nothing.
    expect(queued.refundRequestedBy).toBe('finance');
    // The 1-3 working-day promise is recorded as a due date, 3 working days out.
    expect(queued.refundDueAt).not.toBeNull();
    expect(queued.refundDueAt!.getTime()).toBeGreaterThan(Date.now() + 2 * 86_400_000);
    // At most 6 days: a fixed holiday next to a weekend (Thursday before a Friday Christmas lands on
    // Wednesday, exactly 6 days on). `toBeLessThan` failed that whenever the clock had not ticked a
    // millisecond since the refund (CI, 01:48 WIB, 2026-12-24).
    expect(queued.refundDueAt!.getTime()).toBeLessThanOrEqual(Date.now() + 6 * 86_400_000);
    // Judged on the WIB calendar day, because that is the day the promise is counted in
    // (`isNonWorkingDay`). The UTC weekday was the check here, and it failed for every run
    // between 17:00 and 24:00 UTC on a Tuesday: the due date is Monday 00:xx WIB, which is
    // Sunday evening UTC. Caught by CI at 00:53 WIB, 2026-10-21.
    const dueWib = new Date(queued.refundDueAt!.getTime() + 7 * 3_600_000);
    expect([0, 6]).not.toContain(dueWib.getUTCDay());

    const list = await service.listRefundQueue({});
    expect(list.total).toBe(1);
    expect(list.items[0].id).toBe(payment.id);
    expect(list.items[0].refundRequestedBy).toBe('finance');
  });

  // §G-3: a payment row holds only the order id, so this was the one money screen that
  // asked HQ to decide against eight hex characters.
  it('carries the order number on each queued refund, and copes without one', async () => {
    const payment = await paidOver(150_000);
    await service.refund(payment.id, 'finance', 'galon bocor');
    orders.orderNumbers.set(payment.orderId, 'HM-20260806-1000001');

    expect((await service.listRefundQueue({})).items[0].orderNumber).toBe('HM-20260806-1000001');

    // order-service unreachable: the queue still answers, without the number.
    orders.orderNumbers.clear();
    expect((await service.listRefundQueue({})).items[0].orderNumber).toBeNull();
  });

  // The queue said who asked as eight characters of an id. HQ reads a name.
  it('names who filed each queued refund, and never asks about a system request', async () => {
    const budi = randomUUID();
    const stranger = randomUUID();
    const asked: string[][] = [];
    const named = new PaymentService(
      repo,
      gateway,
      orders,
      buildTestConfig(),
      undefined,
      undefined,
      undefined,
      undefined,
      async (ids) => {
        asked.push(ids);
        return new Map([[budi, 'Budi Fiktif']]);
      },
    );
    const a = await paidOver(150_000);
    await service.refund(a.id, budi, 'galon bocor');
    const b = await paidOver(150_000);
    await service.refund(b.id, stranger, 'galon bocor');
    const c = await paidOver(150_000);
    await service.refund(c.id, 'order-service', 'pesanan dibatalkan');
    // A row from before the column existed has no requester at all.
    const d = await paidOver(150_000);
    await service.refund(d.id, budi, 'galon bocor');
    repo.rows.find((r) => r.id === d.id)!.refundRequestedBy = null;

    const rows = (await named.listRefundQueue({})).items;
    const nameOf = (id: string) => rows.find((r) => r.id === id)?.refundRequestedByName;
    expect(nameOf(d.id)).toBeNull();
    expect(nameOf(a.id)).toBe('Budi Fiktif');
    // Auth-service did not know this account: null, so the screen says so in words.
    expect(nameOf(b.id)).toBeNull();
    // A system request is not an account, and one non-UUID would make auth-service refuse the batch.
    expect(nameOf(c.id)).toBeNull();
    expect(asked).toEqual([expect.arrayContaining([budi, stranger])]);
    expect(asked[0]).toHaveLength(2);
  });

  it('lists the queue with no requester names when no resolver is wired', async () => {
    const payment = await paidOver(150_000);
    await service.refund(payment.id, randomUUID(), 'galon bocor');
    expect((await service.listRefundQueue({})).items[0].refundRequestedByName).toBeNull();
  });

  // A second request for a refund that is already waiting on HQ used to re-queue it: the
  // promised due date (refundDueAt, what the customer was told) slid forward each time and the
  // audit trail grew a "requested" row per click. The first request is the request.
  it('a refund already waiting for approval is not re-queued: the first request stands', async () => {
    const payment = await paidOver(150_000);
    const first = await service.refund(payment.id, 'finance', 'galon bocor');
    const again = await service.refund(payment.id, 'someone-else', 'sama saja');
    expect(again.refundRequestedBy).toBe('finance');
    expect(again.refundReason).toBe('galon bocor');
    expect(again.refundDueAt).toEqual(first.refundDueAt);
    expect(again.refundApproval).toBe(RefundApproval.PENDING);
    expect(repo.rows[0].status).toBe(PaymentStatus.PAID);
    expect((await service.listRefundQueue({})).total).toBe(1);
  });

  // PPA-04: the requester was recorded "information only — nothing gates on it", so the
  // person who asked for a refund could also be the one who approved it: no second pair of eyes.
  it('PPA-04: the person who requested a refund may not approve it', async () => {
    const payment = await paidOver(150_000);
    await service.refund(payment.id, 'finance', 'galon bocor');

    await expect(service.approveRefund(payment.id, 'finance')).rejects.toBeInstanceOf(
      RefundSelfApprovalError,
    );
    expect(repo.rows[0].status).toBe(PaymentStatus.PAID);
    expect(repo.rows[0].refundApproval).toBe(RefundApproval.PENDING);
  });

  it('PPA-04: the superuser is exempt, and anyone else may approve', async () => {
    const a = await paidOver(150_000);
    await service.refund(a.id, 'root', 'galon bocor');
    await expect(service.approveRefund(a.id, 'root', { isSuperAdmin: true })).resolves.toMatchObject({
      status: PaymentStatus.REFUNDED,
    });

    const b = await paidOver(150_000);
    await service.refund(b.id, 'finance', 'galon bocor');
    await expect(service.approveRefund(b.id, 'hq')).resolves.toMatchObject({
      status: PaymentStatus.REFUNDED,
    });
  });

  it('approving a queued refund settles it and clears the queue', async () => {
    const payment = await paidOver(150_000);
    await service.refund(payment.id, 'finance', 'galon bocor');
    const approved = await service.approveRefund(payment.id, 'hq');
    expect(approved.status).toBe(PaymentStatus.REFUNDED);
    expect(approved.refundApproval).toBe(RefundApproval.APPROVED);
    expect(approved.refundedAmount).toBe(150_000);
    expect(orders.refunded).toEqual([{ orderId: payment.orderId, amount: 150_000 }]);
    expect((await service.listRefundQueue({})).total).toBe(0);
  });

  it('rejecting a queued refund leaves the payment PAID and unrefunded', async () => {
    const payment = await paidOver(150_000);
    await service.refund(payment.id, 'finance');
    // CA-2-34: the order has to be readable and still standing for a refusal to be allowed.
    orders.orderStatuses.set(payment.orderId, 'DELIVERED');
    const rejected = await service.rejectRefund(payment.id, 'hq', 'tidak valid');
    expect(rejected.status).toBe(PaymentStatus.PAID);
    expect(rejected.refundApproval).toBe(RefundApproval.REJECTED);
    expect((await service.listRefundQueue({})).total).toBe(0);
  });

  /*
   * CA-2-34, the owner's rule: a cancelled order that was paid gets its money back.
   *
   * Refusal used to be available on any queued row. On a CANCELLED order that left the
   * customer's money with the business — payment still PAID, order over, nothing said to
   * them. Refusal is for disputes on orders that are still standing.
   */
  it('refuses to reject a refund on a cancelled order', async () => {
    const payment = await paidOver(150_000);
    await service.refund(payment.id, 'finance', 'pesanan dibatalkan');
    orders.orderStatuses.set(payment.orderId, 'CANCELLED');

    await expect(service.rejectRefund(payment.id, 'hq', 'tidak valid')).rejects.toBeInstanceOf(
      RefundOnCancelledOrderError,
    );
    // Still queued: a refusal that was refused must not quietly close the claim either.
    expect((await service.listRefundQueue({})).total).toBe(1);
  });

  /*
   * Fails CLOSED. If order-service cannot say, we cannot prove the order was NOT cancelled,
   * and refusing to reject is the answer that cannot take somebody's money by accident. HQ
   * retries; nothing is lost but a minute.
   */
  it('refuses to reject when the order cannot be read at all', async () => {
    const payment = await paidOver(150_000);
    await service.refund(payment.id, 'finance');
    orders.orderStatuses.clear();

    await expect(service.rejectRefund(payment.id, 'hq', 'tidak valid')).rejects.toBeInstanceOf(
      RefundOrderUnreadableError,
    );
    expect((await service.listRefundQueue({})).total).toBe(1);
  });

  // H-29: every one of these decisions used to leave nothing behind but a log line that
  // rotates. "Who approved the Rp 2,000,000 refund" has to be answerable from a table.
  describe('audit trail', () => {
    // Actors are account UUIDs, as the controllers pass them; auth's ingest takes nothing else.
    const [FINANCE, HQ, CASHIER_1, CASHIER_2] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const auditedService = () =>
      new PaymentService(
        repo,
        gateway,
        orders,
        buildTestConfig({
          AUTH_SERVICE_URL: 'http://auth:3001',
          INTERNAL_SERVICE_KEY: 'k'.repeat(16),
        }),
      );
    const entries = (mock: jest.SpyInstance) =>
      mock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));

    let fetchMock: jest.SpyInstance;
    beforeEach(() => {
      fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true } as Response);
    });
    afterEach(() => fetchMock.mockRestore());

    it('records the request and then the settlement of an approved refund', async () => {
      const svc = auditedService();
      const payment = await paidOver(150_000);
      await svc.refund(payment.id, FINANCE, 'galon bocor');
      await svc.approveRefund(payment.id, HQ);

      const logged = entries(fetchMock);
      expect(logged.map((e) => e.action)).toEqual([
        'payment.refund.requested',
        'payment.refund.settled',
      ]);
      expect(logged[0]).toMatchObject({
        actorId: FINANCE,
        success: true,
        metadata: { amountIdr: 150_000, thresholdIdr: 100_000, reason: 'galon bocor' },
      });
      expect(logged[1]).toMatchObject({
        actorId: HQ,
        metadata: { approval: RefundApproval.APPROVED, paymentId: payment.id },
      });
    });

    // PPA-06: confirm and fail only logged "by <actor>" to the service log. Settling a payment
    // is how an order gets released for delivery, so it belongs in the trail with the actor.
    it('PPA-06: records who confirmed a payment and who rejected one', async () => {
      const svc = auditedService();
      const a = await initiate(PaymentMethod.VA, 50_000);
      await svc.confirm(a.id, CASHIER_1);
      const b = await initiate(PaymentMethod.VA, 60_000);
      await svc.fail(b.id, CASHIER_2);

      const logged = entries(fetchMock);
      expect(logged.map((e) => e.action)).toEqual(['payment.confirmed', 'payment.rejected']);
      expect(logged[0]).toMatchObject({
        actorId: CASHIER_1,
        success: true,
        metadata: { paymentId: a.id, amountIdr: 50_000 },
      });
      expect(logged[1]).toMatchObject({
        actorId: CASHIER_2,
        success: false,
        metadata: { paymentId: b.id, amountIdr: 60_000 },
      });
    });

    it('records a rejection as an unsuccessful decision, with who refused it', async () => {
      const svc = auditedService();
      const payment = await paidOver(150_000);
      await svc.refund(payment.id, FINANCE);
      orders.orderStatuses.set(payment.orderId, 'DELIVERED');
      await svc.rejectRefund(payment.id, HQ, 'tidak valid');

      const rejected = entries(fetchMock).find((e) => e.action === 'payment.refund.rejected');
      expect(rejected).toMatchObject({
        actorId: HQ,
        success: false,
        metadata: { amountIdr: 150_000, reason: 'tidak valid' },
      });
    });

    it('records a below-threshold refund too — nobody approved it, and that is the record', async () => {
      const svc = auditedService();
      const payment = await paidOver(80_000);
      await svc.refund(payment.id, FINANCE);

      const logged = entries(fetchMock);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({
        action: 'payment.refund.settled',
        metadata: { approval: RefundApproval.NONE },
      });
    });

    it('falls back to the payment id when there is no gateway reference', async () => {
      const svc = auditedService();
      // A cash payment never gets a reference — the trail still has to name the subject.
      const payment = await initiate(PaymentMethod.CASH);
      await svc.confirm(payment.id, 'kasir');
      await svc.refund(payment.id, '');

      const settled = entries(fetchMock).find((e) => e.action === 'payment.refund.settled');
      expect(settled.target).toBe(payment.id);
      // An empty actor is recorded as a system event, not as an actor named "".
      expect(settled.actorId).toBeUndefined();
    });

    /*
     * CA-2-34. This used to assert that a rejection with no reason recorded `null`, and it
     * passed — but the service did not record null, it fell back to `payment.refundReason`,
     * the REQUESTER's words. The audit then read as though the person refusing had written
     * the reason the person asking had written. The test only saw null because that refund
     * had been queued without a reason either.
     *
     * A reason is required now, and there is no fallback: a refusal spends nobody's money
     * but it ends somebody's claim, and it has to say why in its own words.
     */
    it("records the rejector's own reason, not the requester's", async () => {
      const svc = auditedService();
      const payment = await paidOver(150_000);
      await svc.refund(payment.id, FINANCE, 'galon bocor'); // the REQUESTER's words
      orders.orderStatuses.set(payment.orderId, 'DELIVERED');
      await svc.rejectRefund(payment.id, HQ, 'sudah diganti di tempat');

      const rejected = entries(fetchMock).find((e) => e.action === 'payment.refund.rejected');
      expect(rejected.metadata.reason).toBe('sudah diganti di tempat');
      expect(rejected.metadata.reason).not.toBe('galon bocor');
    });

    // Fail-open: the money already moved, so the trail must not be able to undo it.
    it('still settles the refund when the audit trail is unreachable', async () => {
      fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
      const svc = auditedService();
      const payment = await paidOver(80_000);
      await expect(svc.refund(payment.id, FINANCE)).resolves.toMatchObject({
        status: PaymentStatus.REFUNDED,
      });
    });

    it('records a system actor as no account, with its name in the metadata', async () => {
      const svc = auditedService();
      const payment = await paidOver(80_000);
      await svc.refund(payment.id, 'reconciliation');

      const settled = entries(fetchMock).find((e) => e.action === 'payment.refund.settled');
      // auth answers 400 to a non-UUID actorId, and the row was lost.
      expect(settled.actorId).toBeUndefined();
      expect(settled.metadata).toMatchObject({ by: 'reconciliation', paymentId: payment.id });
    });
  });

  it('refunds at/under the threshold immediately (no approval needed)', async () => {
    const payment = await paidOver(80_000);
    const refunded = await service.refund(payment.id, 'finance');
    expect(refunded.status).toBe(PaymentStatus.REFUNDED);
    expect(refunded.refundApproval).toBe(RefundApproval.NONE);
  });

  it('rejects approving a refund that is not pending', async () => {
    const payment = await paidOver(80_000);
    await expect(service.approveRefund(payment.id, 'hq')).rejects.toBeInstanceOf(
      RefundNotPendingError,
    );
  });

  // Design 6a — settlement dashboard aggregate (unsettled = PENDING).
  it('groups unsettled payments by method with amount + count, excluding settled', async () => {
    await initiate(PaymentMethod.CASH, 10_000);
    await initiate(PaymentMethod.CASH, 5_000);
    await initiate(PaymentMethod.QRIS, 20_000);
    const paid = await initiate(PaymentMethod.VA, 99_000);
    await service.confirm(paid.id, 'staff'); // now PAID → excluded

    const rows = await service.unsettledByMethod({});
    const byMethod = Object.fromEntries(rows.map((r) => [r.method, r]));
    expect(byMethod[PaymentMethod.CASH]).toEqual({
      method: PaymentMethod.CASH,
      amount: 15_000,
      count: 2,
    });
    expect(byMethod[PaymentMethod.QRIS]).toEqual({
      method: PaymentMethod.QRIS,
      amount: 20_000,
      count: 1,
    });
    expect(byMethod[PaymentMethod.VA]).toBeUndefined();
  });

  it("never reveals another customer's payment (cross-tenant 404)", async () => {
    const payment = await initiate(PaymentMethod.CASH);
    await expect(service.getForCustomer(randomUUID(), payment.id)).rejects.toBeInstanceOf(
      PaymentNotFoundError,
    );
  });

  /**
   * Signs a webhook the way a provider must (Q-15): every field except `signature`,
   * sorted by key, `k=v&k=v`. Built from the payload rather than a hand-written template
   * so a field added to the DTO is signed here too, instead of quietly going uncovered.
   */
  const signedWebhook = (fields: {
    reference: string;
    event: 'PAID' | 'FAILED';
    timestamp?: number;
  }) => {
    const payload = { timestamp: Date.now(), ...fields };
    const canonical = Object.keys(payload)
      .sort()
      .map((k) => `${k}=${String((payload as Record<string, unknown>)[k])}`)
      .join('&');
    return {
      ...payload,
      signature: createHmac('sha256', WEBHOOK_SECRET).update(canonical).digest('hex'),
    };
  };

  it('settles a payment from a validly-signed webhook', async () => {
    const payment = await initiate(PaymentMethod.VA);
    const reference = payment.reference!;
    const result = await service.handleWebhook(signedWebhook({ reference, event: 'PAID' }));
    expect(result.handled).toBe(true);
    expect(repo.rows[0].status).toBe(PaymentStatus.PAID);
    // The PAID webhook confirms the order too.
    expect(orders.confirmedOrderIds).toEqual([payment.orderId]);
  });

  // Two deliveries of the same PAID at once (a provider retry racing its own first attempt)
  // both read PENDING and both wrote. The payment ended PAID either way, but both told the
  // caller "handled" and both confirmed the order. Only the delivery that actually moved the
  // payment out of PENDING settles it.
  it('two simultaneous PAID deliveries: one settles, the other is acknowledged and ignored', async () => {
    const payment = await initiate(PaymentMethod.VA);
    const reference = payment.reference!;
    const results = await Promise.all([
      service.handleWebhook(signedWebhook({ reference, event: 'PAID' })),
      service.handleWebhook(signedWebhook({ reference, event: 'PAID' })),
    ]);
    expect(results.filter((r) => r.handled)).toHaveLength(1);
    expect(repo.rows[0].status).toBe(PaymentStatus.PAID);
    expect(orders.confirmedOrderIds).toEqual([payment.orderId]);
  });

  it('a PAID and a FAILED racing: whichever settles first wins, the other changes nothing', async () => {
    const payment = await initiate(PaymentMethod.VA);
    const reference = payment.reference!;
    const results = await Promise.all([
      service.handleWebhook(signedWebhook({ reference, event: 'PAID' })),
      service.handleWebhook(signedWebhook({ reference, event: 'FAILED' })),
    ]);
    expect(results.filter((r) => r.handled)).toHaveLength(1);
    const winner = repo.rows[0].status;
    expect([PaymentStatus.PAID, PaymentStatus.FAILED]).toContain(winner);
    expect(orders.confirmedOrderIds.length).toBe(winner === PaymentStatus.PAID ? 1 : 0);
  });

  it('does not confirm the order when a webhook settles FAILED', async () => {
    const payment = await initiate(PaymentMethod.VA);
    const reference = payment.reference!;
    const result = await service.handleWebhook(signedWebhook({ reference, event: 'FAILED' }));
    expect(result.handled).toBe(true);
    expect(repo.rows[0].status).toBe(PaymentStatus.FAILED);
    expect(orders.confirmedOrderIds).toEqual([]);
  });

  it('rejects a webhook with a bad signature', async () => {
    const payment = await initiate(PaymentMethod.VA);
    await expect(
      service.handleWebhook({
        reference: payment.reference!,
        event: 'PAID',
        timestamp: Date.now(),
        signature: 'deadbeef',
      }),
    ).rejects.toBeInstanceOf(InvalidWebhookSignatureError);
  });

  it('rejects a webhook with no signature field at all, rather than throwing on undefined', async () => {
    const payment = await initiate(PaymentMethod.VA);
    await expect(
      service.handleWebhook({
        reference: payment.reference!,
        event: 'PAID',
        timestamp: Date.now(),
      } as never),
    ).rejects.toBeInstanceOf(InvalidWebhookSignatureError);
  });

  // Q-15: the old HMAC covered `${reference}.${event}` and nothing else, so a captured
  // PAID callback never went stale and any field the provider added later arrived
  // unauthenticated. Both halves are pinned here.
  it('rejects a replayed webhook whose signature is otherwise perfect', async () => {
    const payment = await initiate(PaymentMethod.VA);
    const stale = signedWebhook({
      reference: payment.reference!,
      event: 'PAID',
      timestamp: Date.now() - 6 * 60 * 1000, // one minute past the 5-minute window
    });
    await expect(service.handleWebhook(stale)).rejects.toBeInstanceOf(InvalidWebhookSignatureError);
    expect(repo.rows[0].status).toBe(PaymentStatus.PENDING);
  });

  it('rejects a webhook whose timestamp was edited to look fresh', async () => {
    const payment = await initiate(PaymentMethod.VA);
    const captured = signedWebhook({
      reference: payment.reference!,
      event: 'PAID',
      timestamp: Date.now() - 6 * 60 * 1000,
    });
    // The timestamp is inside the HMAC, so refreshing it breaks the signature.
    await expect(
      service.handleWebhook({ ...captured, timestamp: Date.now() }),
    ).rejects.toBeInstanceOf(InvalidWebhookSignatureError);
  });

  it('ignores a webhook for an unknown reference (idempotent)', async () => {
    const result = await service.handleWebhook(signedWebhook({ reference: 'nope', event: 'PAID' }));
    expect(result.handled).toBe(false);
  });

  /*
   * K2.2 — a payment nobody completed has to stop being live eventually.
   *
   * There was no sweep and no cron line. The damage is not untidiness: `initiate` refuses
   * while an active (PENDING/PAID) payment exists, so one abandoned transfer locks its
   * order out of EVERY other method, permanently, with nothing saying why. Measured on
   * the live stack before this was written: 52 non-cash PENDING rows, oldest 26 July.
   */
  describe('expireStalePending (K2.2)', () => {
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);

    const seedPending = async (method: PaymentMethod, createdAt: Date) => {
      const row = await repo.create({
        orderId: randomUUID(),
        customerId: customer,
        method,
        amount: 45000,
        reference: null,
        instruction: null,
        gatewayData: null,
        depotId: null,
        cashierShiftId: null,
      });
      repo.rows.find((r) => r.id === row.id)!.createdAt = createdAt;
      return row;
    };

    it('frees the order an abandoned transfer had locked out of every other method', async () => {
      const stale = await seedPending(PaymentMethod.TRANSFER, hoursAgo(30));
      // The lockout, stated before it is lifted: this is what the customer hit.
      await expect(
        service.initiate(customer, {
          orderId: stale.orderId,
          method: PaymentMethod.CASH,
          amount: 45000,
        }),
      ).rejects.toBeInstanceOf(PaymentAlreadyExistsError);

      expect(await service.expireStalePending(new Date())).toEqual({
        expired: 1,
        failed: 0,
        ok: true,
      });

      const retried = await service.initiate(customer, {
        orderId: stale.orderId,
        method: PaymentMethod.CASH,
        amount: 45000,
      });
      expect(retried.status).toBe(PaymentStatus.PENDING);
    });

    it('never touches CASH — a COD payment is PENDING until the courier confirms', async () => {
      await seedPending(PaymentMethod.CASH, hoursAgo(24 * 30));
      expect(await service.expireStalePending(new Date())).toEqual({
        expired: 0,
        failed: 0,
        ok: true,
      });
      expect(repo.rows[0].status).toBe(PaymentStatus.PENDING);
    });

    it('leaves a payment still inside its window alone', async () => {
      await seedPending(PaymentMethod.QRIS, hoursAgo(2));
      expect((await service.expireStalePending(new Date())).expired).toBe(0);
      expect(repo.rows[0].status).toBe(PaymentStatus.PENDING);
    });

    it('a TTL of zero is the kill switch: nothing expires, and that is a clean round', async () => {
      const svc = new PaymentService(
        repo,
        gateway,
        orders,
        buildTestConfig({ PAYMENT_PENDING_TTL_HOURS: '0' }),
      );
      await seedPending(PaymentMethod.QRIS, hoursAgo(24 * 30));
      expect(await svc.expireStalePending(new Date())).toEqual({ expired: 0, failed: 0, ok: true });
      expect(repo.rows[0].status).toBe(PaymentStatus.PENDING);
    });

    // The customer who pays in the same instant the sweep reaches their row must win.
    it('declines to overwrite a payment that was settled mid-sweep', async () => {
      const row = await seedPending(PaymentMethod.QRIS, hoursAgo(30));
      jest.spyOn(repo, 'findStalePending').mockImplementation(async () => {
        await repo.update(row.id, { status: PaymentStatus.PAID, paidAt: new Date() });
        return [{ ...row }];
      });
      expect(await service.expireStalePending(new Date())).toEqual({
        expired: 0,
        failed: 0,
        ok: true,
      });
      expect(repo.rows[0].status).toBe(PaymentStatus.PAID);
    });

    // J7: a round that could not expire anything must not read like a round with nothing
    // to expire — sweep.sh withholds the scheduler heartbeat on ok:false.
    it('reports ok:false when every row it found failed to move', async () => {
      await seedPending(PaymentMethod.QRIS, hoursAgo(30));
      jest.spyOn(repo, 'updateIfStatus').mockRejectedValue(new Error('db down'));
      expect(await service.expireStalePending(new Date())).toEqual({
        expired: 0,
        failed: 1,
        ok: false,
      });
    });

    // PAY-1 (2026-12 audit): a receipt means the payer says they paid. FAILED is a dead end
    // (nothing refunds it, nothing flags it), so only a person may take such a row out of PENDING.
    it('PAY-1: never expires a payment that carries a receipt, however old, and still expires one without', async () => {
      const waiting = await seedPending(PaymentMethod.TRANSFER, hoursAgo(24 * 10));
      await repo.attachProofIfFirst(waiting.id, 'https://files/receipt.jpg');
      const abandoned = await seedPending(PaymentMethod.QRIS, hoursAgo(30));

      expect(await service.expireStalePending(new Date())).toEqual({
        expired: 1,
        failed: 0,
        ok: true,
      });

      expect(repo.rows.find((r) => r.id === waiting.id)!.status).toBe(PaymentStatus.PENDING);
      expect(repo.rows.find((r) => r.id === abandoned.id)!.status).toBe(PaymentStatus.FAILED);
      // Nobody is told a payment failed that did not.
      expect(orders.notices.map((n) => n.orderId)).toEqual([abandoned.orderId]);
    });

    it('stays ok when it expired something despite losing a row', async () => {
      await seedPending(PaymentMethod.QRIS, hoursAgo(31));
      await seedPending(PaymentMethod.TRANSFER, hoursAgo(30));
      const real = repo.updateIfStatus.bind(repo);
      let n = 0;
      jest.spyOn(repo, 'updateIfStatus').mockImplementation(async (...args) => {
        n += 1;
        if (n === 1) throw new Error('db down');
        return real(...args);
      });
      expect(await service.expireStalePending(new Date())).toEqual({
        expired: 1,
        failed: 1,
        ok: true,
      });
    });
  });

  describe('cashCollected (courier COD deposit)', () => {
    const settleCash = async (amount: number) => {
      const orderId = randomUUID();
      const p = await initiate(PaymentMethod.CASH, amount, orderId);
      await service.confirm(p.id, customer);
      return orderId;
    };

    it('sums only PAID cash over the requested orders', async () => {
      const a = await settleCash(45000);
      const b = await settleCash(30000);
      // Excluded: a different order not requested.
      await settleCash(99000);

      const out = await service.cashCollected([a, b]);
      expect(out.total).toBe(75000);
      expect(out.count).toBe(2);
    });

    // S2. The daily report shows a per-courier line, and the courier is on the order — so
    // the same read has to come back split, not just summed. Same book, same moment: two
    // reads could disagree, and then the column total would not match its own rows.
    it('splits the same cash per order, and the split adds up to the total', async () => {
      const a = await settleCash(45000);
      const b = await settleCash(30000);
      const unpaid = randomUUID();
      await initiate(PaymentMethod.CASH, 99000, unpaid); // stays PENDING

      const out = await service.cashCollected([a, b, unpaid]);
      expect(out.total).toBe(75000);
      expect(out.count).toBe(2);
      expect(out.byOrder).toEqual(
        expect.arrayContaining([
          { orderId: a, amountIdr: 45000 },
          { orderId: b, amountIdr: 30000 },
        ]),
      );
      // The unpaid order is absent, not a zero row — "nobody paid yet" is not "paid nothing".
      expect(out.byOrder.map((r) => r.orderId)).not.toContain(unpaid);
      expect(out.byOrder.reduce((s, r) => s + r.amountIdr, 0)).toBe(out.total);
    });

    it('returns an empty split for an empty order set', async () => {
      expect(await service.cashCollected([])).toEqual({ total: 0, count: 0, byOrder: [] });
    });

    it('ignores unpaid cash and non-cash methods', async () => {
      const pendingCash = randomUUID();
      await initiate(PaymentMethod.CASH, 45000, pendingCash); // stays PENDING
      const va = await initiate(PaymentMethod.VA, 45000);
      await service.confirm(va.id, customer); // PAID but not cash

      expect(await service.cashCollected([pendingCash, va.orderId])).toEqual({
        total: 0,
        count: 0,
        byOrder: [],
      });
    });
  });

  /*
   * K2.3 — the cancellation counterpart of voidForOrder, and deliberately NOT the same
   * call. A counter void settles straight to REFUNDED because a cashier is handing cash
   * across the counter there and then; a delivery cancellation has no till, so it goes
   * through `refund` and the HQ approval threshold applies exactly as it does elsewhere.
   */
  describe('cancelForOrder (K2.3)', () => {
    it('fails an unsettled payment, so it stops blocking its own order', async () => {
      const orderId = randomUUID();
      await initiate(PaymentMethod.TRANSFER, 45000, orderId);

      const settled = await service.cancelForOrder(
        orderId,
        'Dibatalkan pelanggan',
        'order-service',
      );

      expect(settled?.status).toBe(PaymentStatus.FAILED);
      expect(settled?.refundedAmount).toBeNull();
      // The whole point: the order can be paid again.
      await expect(initiate(PaymentMethod.CASH, 45000, orderId)).resolves.toMatchObject({
        status: PaymentStatus.PENDING,
      });
    });

    it('refunds a settled one through the normal path, approval threshold and all', async () => {
      const orderId = randomUUID();
      const payment = await initiate(PaymentMethod.CASH, 45000, orderId);
      await service.confirm(payment.id, 'cashier-1', 50000);

      const settled = await service.cancelForOrder(orderId, 'Dibatalkan', 'order-service');

      expect(settled?.refundedAmount).toBe(45000);
      // Under the threshold here, so it settles — but through `refund`, which is what makes
      // a high-value one park for HQ instead of moving money unattended.
      expect(settled?.status).toBe(PaymentStatus.REFUNDED);
    });

    it('reports null when the order never had an active payment', async () => {
      expect(await service.cancelForOrder(randomUUID(), 'Batal', 'order-service')).toBeNull();
    });

    /*
     * PAY-1 (2026-12 audit). The abandoned-order sweep cancels a CREATED order after an hour, and
     * that reached here as FAILED even when the payer had uploaded their receipt: money in the
     * depot's account, no order, no refund, no flag. A receipt now keeps the payment PENDING,
     * which is where staff already look, until a person confirms or rejects it.
     */
    describe('a payment that holds a receipt (PAY-1)', () => {
      const heldPayment = async () => {
        const orderId = randomUUID();
        const payment = await initiate(PaymentMethod.TRANSFER, 45000, orderId);
        await repo.attachProofIfFirst(payment.id, 'https://files/receipt.jpg');
        return { orderId, payment };
      };
      const row = (id: string) => repo.rows.find((r) => r.id === id)!;

      it('stays PENDING instead of failing, says so in the audit trail, and pages the depot once', async () => {
        const { orderId, payment } = await heldPayment();
        const audit = jest.spyOn(service as never, 'audit' as never);

        const held = await service.cancelForOrder(orderId, 'Dibatalkan sweep', 'order-service');

        expect(held).toMatchObject({ id: payment.id, status: PaymentStatus.PENDING });
        expect(row(payment.id)).toMatchObject({ status: PaymentStatus.PENDING, failedAt: null });
        expect(audit).toHaveBeenCalledWith(
          'order-service',
          'payment.cancel.proof_held',
          expect.objectContaining({ id: payment.id }),
          expect.objectContaining({ amountIdr: 45000, reason: 'Dibatalkan sweep' }),
        );
        // The depot is asked to look at it again, with the amount; nobody is told the payment failed.
        expect(orders.notices).toEqual([{ orderId, kind: 'PROOF_UPLOADED', amount: 45000 }]);
        // Still the order's live payment, so nothing else can be opened over it.
        await expect(initiate(PaymentMethod.CASH, 45000, orderId)).rejects.toBeInstanceOf(
          PaymentAlreadyExistsError,
        );
      });

      // The notice is not swallowed: a notifier that throws fails the cancel, which the order's
      // PAYMENT_REVERSAL outbox retries. Nothing is failed on the way, and the retry pings the depot.
      it('lets a failed notice propagate, so the retried cancellation still pages the depot', async () => {
        const { orderId, payment } = await heldPayment();
        jest.spyOn(orders, 'notifyPaymentEvent').mockRejectedValueOnce(new Error('order-service down'));

        await expect(
          service.cancelForOrder(orderId, 'Dibatalkan sweep', 'order-service'),
        ).rejects.toThrow('order-service down');
        expect(row(payment.id).status).toBe(PaymentStatus.PENDING);
        expect(orders.notices).toEqual([]);

        await service.cancelForOrder(orderId, 'Dibatalkan sweep', 'order-service');
        expect(row(payment.id).status).toBe(PaymentStatus.PENDING);
        expect(orders.notices).toEqual([{ orderId, kind: 'PROOF_UPLOADED', amount: 45000 }]);
      });

      it('can still be confirmed by staff after the order was cancelled, and the money then goes back', async () => {
        const { orderId, payment } = await heldPayment();
        // Created days ago: the reconciliation reads the day it was SETTLED, not the day it was made.
        row(payment.id).createdAt = new Date(Date.now() - 5 * 24 * 3_600_000);
        await service.cancelForOrder(orderId, 'Dibatalkan sweep', 'order-service');
        orders.orderStatuses.set(orderId, 'CANCELLED');

        const paid = await service.confirm(payment.id, 'kasir-1');
        expect(paid.status).toBe(PaymentStatus.PAID);

        // PAID on a cancelled order is what the reconciliation hands to the refund path.
        expect(await service.flagUnconfirmed(new Date())).toMatchObject({ reconciled: 1, failed: 0 });
        expect(row(payment.id)).toMatchObject({
          status: PaymentStatus.REFUNDED,
          refundedAmount: 45000,
        });
      });

      it('can still be rejected by staff, and only then is it FAILED', async () => {
        const { orderId, payment } = await heldPayment();
        await service.cancelForOrder(orderId, 'Dibatalkan sweep', 'order-service');
        orders.notices.length = 0; // the hold's own page to the depot

        const failed = await service.fail(payment.id, 'kasir-1');

        expect(failed.status).toBe(PaymentStatus.FAILED);
        expect(orders.notices).toEqual([
          { orderId, kind: 'FAILED', amount: 45000, reason: 'REJECTED' },
        ]);
      });

      it('is held on a replay too, however often the cancellation is delivered', async () => {
        const { orderId, payment } = await heldPayment();
        await service.cancelForOrder(orderId, 'Dibatalkan sweep', 'order-service');
        const again = await service.cancelForOrder(orderId, 'Dibatalkan sweep', 'order-service');

        expect(again).toMatchObject({ id: payment.id, status: PaymentStatus.PENDING });
        expect(row(payment.id).status).toBe(PaymentStatus.PENDING);
      });
    });
  });

  /*
   * K2.9 — a COD collected offline belongs to the shift it was collected in.
   *
   * COD confirmation now goes through the offline capture queue: before this, a courier in a
   * dead spot could queue the PROOF that they delivered and not the CASH they had just been
   * handed. That makes the sync time wrong for the one thing that reads `paidAt` — shift
   * close sums a depot's PAID cash over the shift WINDOW, so money taken at 16:00 and synced
   * at 19:00 would be booked to whichever drawer was open at 19:00.
   *
   * Clamped rather than trusted: the value comes from a device clock.
   */
  describe('confirm with an offline capture time (K2.9)', () => {
    const confirmAt = async (capturedAt?: Date) => {
      const payment = await initiate(PaymentMethod.CASH, 45000, randomUUID());
      return service.confirm(payment.id, 'courier-1', 45000, capturedAt);
    };

    it('books the cash at the moment it was collected, not at the sync', async () => {
      const collected = new Date(Date.now() - 3 * 60 * 60 * 1000);
      const paid = await confirmAt(collected);
      expect(paid.paidAt?.toISOString()).toBe(collected.toISOString());
    });

    it('an online confirmation with no capture time still settles at now', async () => {
      const before = Date.now();
      const paid = await confirmAt(undefined);
      expect(paid.paidAt!.getTime()).toBeGreaterThanOrEqual(before);
    });

    // A device clock running fast must not book cash into a shift that has not opened.
    it('refuses a capture time in the future and falls back to now', async () => {
      const before = Date.now();
      const paid = await confirmAt(new Date(Date.now() + 6 * 60 * 60 * 1000));
      expect(paid.paidAt!.getTime()).toBeGreaterThanOrEqual(before);
      expect(paid.paidAt!.getTime()).toBeLessThanOrEqual(Date.now());
    });

    // Past the queue's own retention the job would have been dropped on the device, so a
    // capture time older than that did not come from a job that was waiting.
    it('refuses a capture time older than the queue keeps jobs', async () => {
      const before = Date.now();
      const paid = await confirmAt(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000));
      expect(paid.paidAt!.getTime()).toBeGreaterThanOrEqual(before);
    });

    it('ignores an unparseable capture time rather than writing an Invalid Date', async () => {
      const paid = await confirmAt(new Date('not-a-date'));
      expect(Number.isNaN(paid.paidAt!.getTime())).toBe(false);
    });
  });

  describe('voidForOrder', () => {
    it('refunds a settled counter sale straight through, never via the approval queue', async () => {
      const orderId = randomUUID();
      const payment = await initiate(PaymentMethod.CASH, 45000, orderId);
      await service.confirm(payment.id, 'cashier-1', 50000);

      const voided = await service.voidForOrder(orderId, 'Salah ukuran', 'order-service');

      expect(voided?.status).toBe(PaymentStatus.REFUNDED);
      expect(voided?.refundApproval).toBe(RefundApproval.NONE);
      expect(voided?.refundedAmount).toBe(45000);
    });

    // A PENDING counter payment collected nothing, so there is nothing to hand back —
    // refunding it would report money returned that never arrived.
    it('fails an unsettled payment rather than refunding it', async () => {
      const orderId = randomUUID();
      await initiate(PaymentMethod.CASH, 45000, orderId);

      const voided = await service.voidForOrder(orderId, 'Batal', 'order-service');

      expect(voided?.status).toBe(PaymentStatus.FAILED);
      expect(voided?.refundedAmount).toBeNull();
    });

    // The sale was recorded and the money leg never landed — exactly what the cashier is
    // cleaning up. Not an error, and the void must still go through.
    it('reports null when the order never had an active payment', async () => {
      expect(await service.voidForOrder(randomUUID(), 'Batal', 'order-service')).toBeNull();
    });

    it('drops the sale out of the depot cash total once reversed', async () => {
      const orderId = randomUUID();
      const depotId = randomUUID();
      const payment = await service.initiate(customer, {
        orderId,
        method: PaymentMethod.CASH,
        amount: 45000,
        depotId,
      });
      await service.confirm(payment.id, 'cashier-1', 45000);
      expect((await service.depotCashCollected(depotId, {})).total).toBe(45000);

      await service.voidForOrder(orderId, 'Batal', 'order-service');

      // This is what makes the cashier's drawer add up: the reversed sale stops counting
      // toward what they are expected to hold.
      expect((await service.depotCashCollected(depotId, {})).total).toBe(0);
    });
  });
});
