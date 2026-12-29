import { randomUUID } from 'node:crypto';
import * as alerter from '@hydromart/platform';
import { TaxRounding } from '@hydromart/platform';

import { Logger } from '@nestjs/common';

import { CartService } from '../../src/application/services/cart.service';
import { OrderService } from '../../src/application/services/order.service';
import { OutboxService } from '../../src/application/services/outbox.service';
import {
  BelowMinimumOrderError,
  ExpressUnavailableError,
  CatalogUnavailableError,
  DepotOnHoldError,
  DepotUnavailableError,
  DuplicateCheckoutError,
  EmptyCartError,
  InsufficientStockError,
  InvalidDeliveryScheduleError,
  InvalidStatusTransitionError,
  OrderAlreadyReviewedError,
  OrderAlreadyRoutedError,
  OrderNotReroutableError,
  OrderNotReschedulableError,
  OrderNotRoutedError,
  OrderNotCancellableError,
  OrderNotFoundError,
  OrderNotReviewableError,
  OutOfServiceAreaError,
  PinRequiredError,
  ProductUnavailableError,
  ResellerVoucherNotAllowedError,
  StaleOrderStatusError,
  VoucherRejectedError,
} from '../../src/domain/errors';
import { OrderStatus } from '../../src/domain/order-status';
import { DeliveryAddressSnapshot } from '../../src/application/ports/order.repository';
import { OrderPaymentRow } from '../../src/application/ports/outreach-lookups.port';
import {
  FakeDepotDirectory,
  FakeDepotPricing,
  FakeLoyaltyCoordination,
  FakeReferralCoordination,
  FakeRecommendationCoordination,
  FakeForecastCoordination,
  FakeFranchiseRevenue,
  FakeGallonIssue,
  FakeCashierShift,
  FakePaymentReversal,
  FakePaymentsOfOrders,
  FakeMembership,
  FakeResellerDiscount,
  FakeCustomerDirectory,
  FakeNotification,
  FakePromo,
  FakePromoAutoApply,
  FakeInventory,
  FakeProductCatalog,
  InMemoryCartRepository,
  InMemoryOrderRepository,
  buildCartService,
  buildOutbox,
  buildTestConfig,
} from '../support/fakes';

// Pinned address + a depot that covers it: checkout is fail-CLOSED now, so every
// test that just wants an order placed needs a routable address. Its fee matches
// the config fee the older tests asserted, so the money maths is unchanged.
const address: DeliveryAddressSnapshot = {
  recipientName: 'Budi',
  phone: '081234567890',
  addressLine: 'Jl. Merdeka 10',
  city: 'Bandung',
  province: 'Jawa Barat',
  postalCode: '40111',
  latitude: -6.9,
  longitude: 107.6,
  notes: null,
};

/** Address with no map pin — refused at checkout since 2026-11-20 (owner: no pin, no order). */
const unpinnedAddress: DeliveryAddressSnapshot = { ...address, latitude: null, longitude: null };

/*
 * W11 made an absent `operatingHours` mean SHUT rather than always-open, so a fixture depot
 * with no hours is now a depot that sells nothing — express included. These hours are open
 * around the clock on purpose: this fixture exists to exercise pricing and express fees, and
 * the opening-hours rule has its own tests (test/unit/opening-hours.spec.ts). A depot that
 * is shut belongs in those, not silently underneath every other assertion in this file.
 */
/*
 * '24:00', not '23:59'. The close time is exclusive, so a fixture named ALWAYS_OPEN was shut
 * for one minute a day — and this suite duly failed in CI on a run that reached the express
 * tests at 16:59:58 UTC, which is 23:59:58 in Asia/Jakarta. Two tests, red, for fifty-eight
 * seconds of the day, on a change that touched neither.
 *
 * A time-dependent fixture that is right 99.93% of the time is worse than one that is wrong
 * always: it fails on somebody else's pull request, months later, and reads as their bug.
 */
const ALWAYS_OPEN = Object.fromEntries(
  ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [
    d,
    { open: '00:00', close: '24:00' },
  ]),
);

const homeDepot = {
  id: 'depot-home',
  lat: -6.9,
  lng: 107.6,
  serviceRadiusKm: 10,
  deliveryFee: 5000,
  minOrderAmount: null,
  operatingHours: ALWAYS_OPEN,
  holidays: [],
};

describe('OrderService', () => {
  let orders: InMemoryOrderRepository;
  let cart: InMemoryCartRepository;
  let catalog: FakeProductCatalog;
  let depots: FakeDepotDirectory;
  let pricing: FakeDepotPricing;
  let loyalty: FakeLoyaltyCoordination;
  let referral: FakeReferralCoordination;
  let recommendation: FakeRecommendationCoordination;
  let forecast: FakeForecastCoordination;
  let franchiseRevenue: FakeFranchiseRevenue;
  let gallonIssue: FakeGallonIssue;
  let membership: FakeMembership;
  let resellerDiscount: FakeResellerDiscount;
  let customerDirectory: FakeCustomerDirectory;
  let notification: FakeNotification;
  let promo: FakePromo;
  let promoAutoApply: FakePromoAutoApply;
  let inventory: FakeInventory;
  let cartService: CartService;
  let service: OrderService;
  let outbox: OutboxService;
  let reversal: FakePaymentReversal;
  let paymentsOfOrders: FakePaymentsOfOrders;
  const customer = randomUUID();
  // Held rather than passed inline: the express tests need to change what the depot has
  // configured, which is a property of the config, not of the service.
  let config: ReturnType<typeof buildTestConfig>;

  beforeEach(() => {
    orders = new InMemoryOrderRepository();
    cart = new InMemoryCartRepository();
    catalog = new FakeProductCatalog();
    depots = new FakeDepotDirectory();
    depots.depots = [homeDepot];
    pricing = new FakeDepotPricing();
    loyalty = new FakeLoyaltyCoordination();
    referral = new FakeReferralCoordination();
    recommendation = new FakeRecommendationCoordination();
    forecast = new FakeForecastCoordination();
    franchiseRevenue = new FakeFranchiseRevenue();
    gallonIssue = new FakeGallonIssue();
    membership = new FakeMembership();
    resellerDiscount = new FakeResellerDiscount();
    customerDirectory = new FakeCustomerDirectory();
    notification = new FakeNotification();
    promo = new FakePromo();
    promoAutoApply = new FakePromoAutoApply();
    inventory = new FakeInventory();
    cartService = buildCartService(cart, catalog, pricing, resellerDiscount, config);
    outbox = buildOutbox(orders);
    config = buildTestConfig();
    reversal = new FakePaymentReversal();
    paymentsOfOrders = new FakePaymentsOfOrders();
    service = new OrderService(
      orders,
      cart,
      catalog,
      depots,
      pricing,
      loyalty,
      referral,
      membership,
      resellerDiscount,
      customerDirectory,
      notification,
      promo,
      promoAutoApply,
      inventory,
      cartService,
      config,
      recommendation,
      forecast,
      franchiseRevenue,
      gallonIssue,
      new FakeCashierShift(),
      reversal,
      outbox,
      paymentsOfOrders,
    );
  });

  const addToCart = async (basePrice: number, quantity: number): Promise<string> => {
    const p = catalog.seed({ id: randomUUID(), basePrice });
    await cartService.setItem(customer, p.id, quantity, false);
    return p.id;
  };

  // F-019: a copy of one's own orders: what, where to, how much. Nobody else's data in it.
  it('exports one person’s orders without the courier or the cashier, and says when it was cut', async () => {
    await addToCart(20_000, 2);
    const placed = await service.checkout(customer, { deliveryAddress: address, voucherCode: null });
    const row = orders.rows.find((r) => r.id === placed.id)!;
    Object.assign(row, { driverPhone: '+628999', cashierId: 'cashier-1' });
    orders.rows.push({ ...row, id: randomUUID(), customerId: randomUUID() });

    const out = await service.exportPerson(customer);

    expect(out.truncated).toBe(false);
    expect(out.items).toHaveLength(1);
    expect(out.items[0]).toMatchObject({
      orderNumber: row.orderNumber,
      total: row.total,
      addressLine: row.addressLine,
      placedAt: row.createdAt,
      items: [{ quantity: 2, unitPrice: 20_000 }],
    });
    expect(JSON.stringify(out)).not.toMatch(/628999|cashier-1/);

    jest.spyOn(orders, 'search').mockResolvedValueOnce({ items: [row], total: 1001, nextCursor: null });
    await expect(service.exportPerson(customer)).resolves.toMatchObject({ truncated: true });
  });

  /*
   * K2.3 — a cancelled order gives the money back, instead of a sentence saying it will.
   *
   * Cancellation never reached payment-service on ANY of its three paths: the customer's
   * own cancel, staff/delivery-service through `changeStatus`, and the abandoned-order
   * sweep. All three released the stock and left the payment exactly where it was — so a
   * PENDING row went on blocking every other payment method for that order, a PAID row
   * stayed revenue the depot no longer had, and the staff screen showed a red panel
   * explaining the refund rule. A paragraph, not a refund.
   *
   * The status write goes FIRST now (it is the compare-and-set that decides whether the
   * cancellation happens), and the reversal is owed through the outbox, retried until it
   * lands. See the specs below for why the old order — money first, failing closed — had to go.
   */
  // Owner decision 2026-11-20: the customer changes the address before the order is
  // prepared, to an address the order's OWN depot serves (same prices, same payment).
  describe('changing the address after ordering', () => {
    const placeOrder = async (): Promise<string> => {
      await addToCart(20000, 1);
      return (await service.checkout(customer, { deliveryAddress: address })).id;
    };
    const near = { ...address, addressLine: 'Jl. Dago 99', latitude: -6.91, longitude: 107.61, notes: 'pagar biru' };

    it('tells the depot, which may have printed the old address', async () => {
      const id = await placeOrder();
      await service.changeAddress(customer, id, near);
      expect(notification.calls.map((c) => c.event)).toContain('DEPOT_ORDER_ADDRESS_CHANGED');
    });

    it('treats the same address again as no change: no write, no history row', async () => {
      const id = await placeOrder();
      const before = await service.getAny(id);
      const same = await service.changeAddress(customer, id, address);
      expect(same.history).toHaveLength(before.history.length);
    });

    it('rewrites the address, keeps the depot and the money, and says what it was', async () => {
      const id = await placeOrder();
      const before = await service.getAny(id);

      const moved = await service.changeAddress(customer, id, near);

      expect(moved).toMatchObject({
        addressLine: 'Jl. Dago 99',
        latitude: -6.91,
        notes: 'pagar biru',
        depotId: before.depotId,
        total: before.total,
        status: OrderStatus.CREATED,
      });
      expect(moved.history[moved.history.length - 1]).toMatchObject({
        status: OrderStatus.CREATED,
        changedBy: customer,
        note: expect.stringContaining('Jl. Merdeka 10'),
      });
    });

    it('is still allowed once confirmed, and refused once preparation started', async () => {
      const id = await placeOrder();
      await service.updateStatus(id, OrderStatus.CONFIRMED, 'staff-1');
      await expect(service.changeAddress(customer, id, near)).resolves.toMatchObject({
        addressLine: 'Jl. Dago 99',
      });
      await service.updateStatus(id, OrderStatus.PREPARING, 'staff-1');
      await expect(service.changeAddress(customer, id, near)).rejects.toMatchObject({
        code: 'ORDER_ADDRESS_NOT_CHANGEABLE',
        message: expect.stringContaining('disiapkan'),
      });
    });

    it('refuses an address with no pin before asking the directory', async () => {
      const id = await placeOrder();
      depots.depots = null as never;
      await expect(
        service.changeAddress(customer, id, { ...near, latitude: null, longitude: null }),
      ).rejects.toMatchObject({ message: expect.stringContaining('pin') });
    });

    it('refuses a pin another depot serves, and one nobody serves', async () => {
      const id = await placeOrder();
      depots.depots = [homeDepot, { ...homeDepot, id: 'depot-jkt', lat: -6.2, lng: 106.8 }];
      await expect(
        service.changeAddress(customer, id, { ...near, latitude: -6.2, longitude: 106.8 }),
      ).rejects.toMatchObject({ message: expect.stringContaining('depot lain') });
      await expect(
        service.changeAddress(customer, id, { ...near, latitude: -8.0, longitude: 110.0 }),
      ).rejects.toBeInstanceOf(OutOfServiceAreaError);
    });

    it('refuses while the depot directory is down, and for somebody else\'s order', async () => {
      const id = await placeOrder();
      await expect(service.changeAddress('someone-else', id, near)).rejects.toBeInstanceOf(
        OrderNotFoundError,
      );
      depots.depots = [];
      await expect(service.changeAddress(customer, id, near)).rejects.toBeInstanceOf(
        DepotUnavailableError,
      );
    });

    it('refuses an order with no depot, and one whose depot left the directory', async () => {
      const id = await placeOrder();
      // Its depot no longer active, another one serving the pin: that is "another depot".
      depots.depots = [{ ...homeDepot, id: 'depot-new' }];
      await expect(service.changeAddress(customer, id, near)).rejects.toMatchObject({
        message: expect.stringContaining('depot lain'),
      });
      orders.rows.find((r) => r.id === id)!.depotId = null;
      await expect(service.changeAddress(customer, id, near)).rejects.toMatchObject({
        code: 'ORDER_ADDRESS_NOT_CHANGEABLE',
      });
    });

    it('retries once when the depot accepted it meanwhile (CONFIRMED still allows it)', async () => {
      const id = await placeOrder();
      jest.spyOn(orders, 'changeAddressIf').mockRejectedValueOnce(new StaleOrderStatusError());
      await expect(service.changeAddress(customer, id, near)).resolves.toMatchObject({
        addressLine: 'Jl. Dago 99',
      });
    });

    it('loses cleanly to a move past CONFIRMED, or to a second race', async () => {
      const id = await placeOrder();
      const spy = jest.spyOn(orders, 'changeAddressIf');
      spy.mockImplementationOnce(async () => {
        orders.rows.find((r) => r.id === id)!.status = OrderStatus.PREPARING;
        throw new StaleOrderStatusError();
      });
      await expect(service.changeAddress(customer, id, near)).rejects.toMatchObject({
        code: 'ORDER_ADDRESS_NOT_CHANGEABLE',
      });
      orders.rows.find((r) => r.id === id)!.status = OrderStatus.CREATED;
      spy.mockRejectedValueOnce(new StaleOrderStatusError()).mockRejectedValueOnce(new StaleOrderStatusError());
      await expect(service.changeAddress(customer, id, near)).rejects.toMatchObject({
        code: 'ORDER_ADDRESS_NOT_CHANGEABLE',
      });
      // Anything else is not a lost race, and is not dressed up as one.
      jest.spyOn(orders, 'changeAddressIf').mockRejectedValueOnce(new Error('db down'));
      await expect(service.changeAddress(customer, id, near)).rejects.toThrow('db down');
    });
  });

  // Owner decision 2026-11-20: a cancelled order gives its voucher back, whoever cancels it
  // (promo-service still checks the expiry when it is used again).
  describe('a cancelled order gives its voucher back', () => {
    const placeOrder = async (): Promise<string> => {
      await addToCart(20000, 1);
      return (await service.checkout(customer, { deliveryAddress: address })).id;
    };

    it('when the customer cancels', async () => {
      const id = await placeOrder();
      await service.cancel(customer, id, 'ganti hari');
      expect(promo.releaseCalls).toEqual([id]);
      // A cancel hands back a real order's redemption: the order id alone, no slot to keep.
      expect(promo.releaseAttempts).toEqual([undefined]);
    });

    it('when staff cancel it', async () => {
      const id = await placeOrder();
      await service.updateStatus(id, OrderStatus.CANCELLED, 'staff-1', 'stok habis');
      expect(promo.releaseCalls).toEqual([id]);
    });

    it('is still cancelled when promo-service is down, and keeps owing the voucher until it lands', async () => {
      const id = await placeOrder();
      promo.releaseError = new Error('promo-service unreachable');
      await expect(service.cancel(customer, id)).resolves.toMatchObject({
        status: OrderStatus.CANCELLED,
      });
      const owed = orders.outbox!.rows.find((r) => r.topic === 'VOUCHER_RELEASE')!;
      expect(owed).toMatchObject({ orderId: id, status: 'PENDING' });

      // promo-service comes back; the sweep hands the voucher back on a CANCELLED order,
      // which every other topic is told to leave alone.
      promo.releaseError = null;
      await outbox.processDue(new Date(Date.now() + 60 * 60 * 1000));
      expect(promo.releaseCalls).toContain(id);
      expect(orders.outbox!.rows.find((r) => r.topic === 'VOUCHER_RELEASE')!.status).toBe('DONE');
    });

    it('but not when the order moves on to anything other than cancelled', async () => {
      const id = await placeOrder();
      await service.updateStatus(id, OrderStatus.CONFIRMED, 'staff-1');
      expect(promo.releaseCalls).toEqual([]);
    });
  });

  describe('cancellation settles the payment (K2.3)', () => {
    const placeOrder = async (): Promise<string> => {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address });
      return order.id;
    };

    it('settles the money leg when the customer cancels', async () => {
      const id = await placeOrder();
      const cancelled = await service.cancel(customer, id, 'ganti hari');
      expect(cancelled.status).toBe(OrderStatus.CANCELLED);
      expect(reversal.cancels).toEqual([{ orderId: id, reason: 'ganti hari' }]);
      // Not a counter void — the two are different endpoints for a reason.
      expect(reversal.calls).toHaveLength(0);
    });

    /*
     * The status write is the compare-and-set that decides whether a cancellation happens at
     * all, so it goes FIRST and carries a PAYMENT_REVERSAL outbox row in the same transaction.
     * The reversal used to run before it, failing closed — which lost every race to anyone
     * moving the order in between: the payment was already failed or refunded when the status
     * write threw, leaving a LIVE order with its money gone.
     */
    it('cancels even when the money leg is down, and keeps owing the reversal until it lands', async () => {
      const id = await placeOrder();
      reversal.cancelError = new Error('payment-service unreachable');

      const cancelled = await service.cancel(customer, id, 'ganti hari');

      expect(cancelled.status).toBe(OrderStatus.CANCELLED);
      const owed = orders.outbox!.rows.find((r) => r.topic === 'PAYMENT_REVERSAL')!;
      expect(owed).toMatchObject({ orderId: id, status: 'PENDING' });
      expect(reversal.cancels).toHaveLength(0);

      // payment-service comes back; the sweep settles it — on an order that is CANCELLED,
      // which every other topic is told to leave alone.
      reversal.cancelError = null;
      const swept = await outbox.processDue(new Date(Date.now() + 60 * 60 * 1000));

      expect(swept.delivered).toBe(1);
      // The reason is read back off the cancellation, since the outbox row carries none.
      expect(reversal.cancels).toEqual([{ orderId: id, reason: 'ganti hari' }]);
      expect(orders.outbox!.rows.find((r) => r.topic === 'PAYMENT_REVERSAL')!.status).toBe('DONE');
    });

    it('moves no money when it loses the race for the order to someone else', async () => {
      const id = await placeOrder();
      const real = orders.applyStatus.bind(orders);
      // Staff advance the order between the customer's read and the cancel's status write.
      jest.spyOn(orders, 'applyStatus').mockImplementationOnce(async (...args) => {
        orders.rows.find((r) => r.id === id)!.status = OrderStatus.DRIVER_ASSIGNED;
        return real(...args);
      });

      await expect(service.cancel(customer, id, 'ganti hari')).rejects.toBeInstanceOf(
        StaleOrderStatusError,
      );

      // Before: the payment had already been failed or refunded by now.
      expect(reversal.cancels).toHaveLength(0);
      expect(orders.outbox!.rows.filter((r) => r.topic === 'PAYMENT_REVERSAL')).toHaveLength(0);
      expect((await service.getAny(id)).status).toBe(OrderStatus.DRIVER_ASSIGNED);
    });

    it('a reversal that keeps failing is retried for hours, then raises an alarm', async () => {
      const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
      const id = await placeOrder();
      reversal.cancelError = new Error('payment-service unreachable');
      await service.cancel(customer, id, 'ganti hari');

      // The ordinary topics give up after six tries (about an hour). Money owed to a customer
      // does not: five sweeps later it is still PENDING...
      let at = Date.now();
      for (let i = 0; i < 5; i += 1) {
        at += 24 * 60 * 60 * 1000;
        await outbox.processDue(new Date(at));
      }
      expect(orders.outbox!.rows.find((r) => r.topic === 'PAYMENT_REVERSAL')!.status).toBe(
        'PENDING',
      );
      expect(alerted).not.toHaveBeenCalled();

      // ...and only after ten does it stop, loudly.
      for (let i = 0; i < 6; i += 1) {
        at += 24 * 60 * 60 * 1000;
        await outbox.processDue(new Date(at));
      }
      expect(orders.outbox!.rows.find((r) => r.topic === 'PAYMENT_REVERSAL')!.status).toBe('DEAD');
      expect(alerted).toHaveBeenCalledWith(
        expect.objectContaining({ path: 'orders/outbox#payment-reversal-dead' }),
      );
      // The alarm spy is module-wide: leave it clean for the specs that count their own alerts.
      alerted.mockRestore();
    });

    it('settles it for a staff or delivery-service cancellation too', async () => {
      const id = await placeOrder();
      await service.updateStatus(id, OrderStatus.CANCELLED, 'staff-1', 'stok habis');
      expect(reversal.cancels).toEqual([{ orderId: id, reason: 'stok habis' }]);
    });

    // D1: the courier still holds the cash, so the refund is REQUESTED (parked for HQ), not executed.
    it('holdRefund: cancels with a refund request instead of a reversal; replaying the sweep owes it once', async () => {
      const id = await placeOrder();
      await service.updateStatus(
        id, OrderStatus.CANCELLED, 'staff-1', 'Gagal', '', undefined, undefined, undefined, undefined, true,
      );
      expect(reversal.cancels).toHaveLength(0);
      expect(reversal.refundRequests).toEqual([{ orderId: id, reason: 'Gagal' }]);
      // replay: the sweep runs again, the DONE row is not delivered a second time
      await outbox.processForOrder(id, '');
      expect(reversal.refundRequests).toHaveLength(1);
      const topics = orders.outbox!.rows.filter((r) => r.orderId === id).map((r) => r.topic);
      expect(topics).toContain('PAYMENT_REFUND_REQUEST');
      expect(topics).not.toContain('PAYMENT_REVERSAL');
      expect(topics).toContain('VOUCHER_RELEASE');
    });

    it('holdRefund is ignored on a non-CANCELLED transition', async () => {
      const id = await placeOrder();
      await service.updateStatus(
        id, OrderStatus.CONFIRMED, 'staff-1', undefined, '', undefined, undefined, undefined, undefined, true,
      );
      expect(orders.outbox!.rows.filter((r) => r.orderId === id).map((r) => r.topic)).not.toContain(
        'PAYMENT_REFUND_REQUEST',
      );
      expect(reversal.refundRequests).toHaveLength(0);
    });

    // The order panel's "Batalkan pesanan" may be looking at a stale copy: the server judges now.
    const undoWrongInput = (id: string) =>
      service.updateStatus(
        id, OrderStatus.CANCELLED, 'staff-1', 'salah input', '', undefined, undefined, undefined, undefined, false, true,
      );

    it('onlyBeforeCourier: cancels an order no courier has had', async () => {
      const id = await placeOrder();
      expect((await undoWrongInput(id)).status).toBe(OrderStatus.CANCELLED);
      expect(reversal.cancels).toHaveLength(1);
    });

    it.each([
      ['a courier has it', [OrderStatus.DRIVER_ASSIGNED]],
      ['it came back to the queue', [OrderStatus.DRIVER_ASSIGNED, OrderStatus.PREPARING]],
    ])('onlyBeforeCourier: refuses when %s, and moves no money', async (_why, later) => {
      const id = await placeOrder();
      for (const to of [OrderStatus.CONFIRMED, OrderStatus.PREPARING, ...later]) {
        await service.updateStatus(id, to, 'staff-1');
      }
      await expect(undoWrongInput(id)).rejects.toMatchObject({ code: 'ORDER_NOT_CANCELLABLE' });
      expect((await service.getAny(id)).status).toBe(later[later.length - 1]);
      expect(reversal.cancels).toHaveLength(0);
      expect(reversal.refundRequests).toHaveLength(0);
    });

    it('leaves other transitions alone', async () => {
      const id = await placeOrder();
      await service.updateStatus(id, OrderStatus.CONFIRMED, 'staff-1');
      expect(reversal.cancels).toHaveLength(0);
    });

    it('the abandoned sweep cancels an order even when payment-service is down, and settles it later', async () => {
      const id = await placeOrder();
      orders.rows.find((r) => r.id === id)!.createdAt = new Date(Date.now() - 90 * 60_000);
      reversal.cancelError = new Error('payment-service unreachable');

      expect(await service.expireAbandoned('system:scheduler')).toEqual({
        cancelled: 1,
        stalled: 0,
        failed: 0,
        ok: true,
      });
      expect((await service.getAny(id)).status).toBe(OrderStatus.CANCELLED);

      reversal.cancelError = null;
      await outbox.processDue(new Date(Date.now() + 60 * 60 * 1000));
      expect(reversal.cancels.map((c) => c.orderId)).toEqual([id]);
    });

    it('the abandoned sweep skips an order that moved on, and carries on with the rest', async () => {
      const first = await placeOrder();
      const second = await placeOrder();
      for (const id of [first, second]) {
        orders.rows.find((r) => r.id === id)!.createdAt = new Date(Date.now() - 90 * 60_000);
      }
      const real = orders.applyStatus.bind(orders);
      // The first order is confirmed by staff between the sweep's read and its write.
      jest.spyOn(orders, 'applyStatus').mockImplementationOnce(async (id, ...rest) => {
        orders.rows.find((r) => r.id === id)!.status = OrderStatus.CONFIRMED;
        return real(id, ...rest);
      });

      const result = await service.expireAbandoned('system:scheduler');

      // One stale order used to abort the whole sweep; it is now simply left alone.
      expect(result).toEqual({ cancelled: 1, stalled: 0, failed: 0, ok: true });
      expect(reversal.cancels.map((c) => c.orderId)).toHaveLength(1);
    });

    it('the abandoned sweep counts an order it could not write as failed', async () => {
      const id = await placeOrder();
      orders.rows.find((r) => r.id === id)!.createdAt = new Date(Date.now() - 90 * 60_000);
      jest.spyOn(orders, 'applyStatus').mockRejectedValueOnce(new Error('db down'));

      // J7: nothing cancelled and something failed — the scheduler must not read this as a
      // quiet round, because sweep.sh writes its heartbeat off exactly this field.
      expect(await service.expireAbandoned('system:scheduler')).toEqual({
        cancelled: 0,
        stalled: 0,
        failed: 1,
        ok: false,
      });
    });

    it('the abandoned sweep cancels and settles when the money leg answers', async () => {
      const id = await placeOrder();
      orders.rows.find((r) => r.id === id)!.createdAt = new Date(Date.now() - 90 * 60_000);
      expect(await service.expireAbandoned('system:scheduler')).toEqual({
        cancelled: 1,
        stalled: 0,
        failed: 0,
        ok: true,
      });
      expect(reversal.cancels.map((c) => c.orderId)).toEqual([id]);
    });

    /*
     * A depot that takes an order and then stops is an operational failure, and until now it
     * reached nobody. Production, 2026-08-16: six orders auto-cancelled in one pass, and FOUR
     * of them carried the "stalled at the depot" auto-cancel note — orders
     * a depot had accepted and left sitting for over a day. Both sweeps landed in one
     * `cancelled` count, so nothing anywhere said which kind they were.
     *
     * The customer now hears about the cancellation (W2). The depot still heard nothing, so
     * nothing changed and it stalled again.
     */
    it('wakes somebody when a DEPOT stalls, and names the depot', async () => {
      const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
      const id = await placeOrder();
      const row = orders.rows.find((r) => r.id === id)!;
      row.status = OrderStatus.PREPARING;
      // `createdAt`, because that is what the fake repository filters on. The real one
      // filters `statusChangedAt` (B3b) — a known drift in test/support/fakes.ts, reported
      // separately. Either way this row is 48h old and PREPARING, which is the case here.
      row.createdAt = new Date(Date.now() - 48 * 3_600_000);

      const result = await service.expireAbandoned('system:scheduler');

      expect(result.stalled).toBe(1);
      expect(alerted).toHaveBeenCalledTimes(1);
      const said = String((alerted.mock.calls[0]![0] as { exception: Error }).exception.message);
      expect(said).toContain('macet di depot');
      // Without the depot id the alert cannot be acted on — it would name a problem and no owner.
      expect(said).toContain(row.depotId!);
      alerted.mockRestore();
    });

    it('stays quiet for an ordinary abandoned checkout, which is not anybody failing', async () => {
      // Alerting on these would be a line people stop reading — the trap this repo has already
      // paid for twice. A customer who walks away from a cart is the system working.
      const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
      const id = await placeOrder();
      orders.rows.find((r) => r.id === id)!.createdAt = new Date(Date.now() - 90 * 60_000);

      const result = await service.expireAbandoned('system:scheduler');

      expect(result.cancelled).toBe(1);
      expect(result.stalled).toBe(0);
      expect(alerted).not.toHaveBeenCalled();
      alerted.mockRestore();
    });

    /*
     * PAY-1 (2026-12 audit). An hour after checkout the sweep cancelled every CREATED order, and
     * a customer who had already transferred and uploaded the receipt lost the order while the
     * money stayed in the depot's account: payment-service failed the payment and nothing
     * refunded it. An order row says nothing about how it is paid, so the sweep asks
     * payment-service, and an order whose payer is waiting for staff is left alone.
     */
    describe('the abandoned sweep and an order whose payer has already paid (PAY-1)', () => {
      const staleOrder = async (): Promise<string> => {
        const id = await placeOrder();
        orders.rows.find((r) => r.id === id)!.createdAt = new Date(Date.now() - 90 * 60_000);
        return id;
      };
      /** What payment-service answers for this order: a PENDING TRANSFER with no receipt unless told. */
      const payment = (id: string, over: Partial<OrderPaymentRow> = {}): void => {
        paymentsOfOrders.rows.set(id, {
          orderId: id,
          method: over.method ?? 'TRANSFER',
          status: over.status ?? 'PENDING',
          hasProof: over.hasProof ?? false,
        });
      };
      const status = async (id: string) => (await service.getAny(id)).status;
      const owed = (id: string) =>
        orders.outbox!.rows.filter((r) => r.orderId === id).map((r) => r.topic);

      it('leaves a TRANSFER order alone while its payment is PENDING with a receipt, and cancels the rest of the round', async () => {
        const waiting = await staleOrder();
        const abandoned = await staleOrder();
        payment(waiting, { hasProof: true });

        const result = await service.expireAbandoned('system:scheduler');

        // Not cancelled, and not failed either: the sweep did what it should, so the scheduler is not paged.
        expect(result).toEqual({ cancelled: 1, stalled: 0, failed: 0, ok: true });
        expect(await status(waiting)).toBe(OrderStatus.CREATED);
        expect(await status(abandoned)).toBe(OrderStatus.CANCELLED);
        // Nothing moved for the held one: no refund or voucher owed, no refund call, no stock released.
        expect(owed(waiting)).not.toContain('PAYMENT_REVERSAL');
        expect(owed(waiting)).not.toContain('VOUCHER_RELEASE');
        expect(owed(abandoned)).toContain('PAYMENT_REVERSAL');
        expect(reversal.cancels.map((c) => c.orderId)).toEqual([abandoned]);
        expect(inventory.releaseCalls.map((c) => c.orderId)).toEqual([abandoned]);
        // One question for the whole round.
        expect(paymentsOfOrders.calls).toEqual([expect.arrayContaining([waiting, abandoned])]);
        expect(paymentsOfOrders.calls[0]).toHaveLength(2);
      });

      it('leaves a QRIS order alone too, round after round, until a person decides', async () => {
        const id = await staleOrder();
        payment(id, { method: 'QRIS', hasProof: true });

        for (let round = 0; round < 3; round += 1) {
          expect(await service.expireAbandoned('system:scheduler')).toMatchObject({
            cancelled: 0,
            failed: 0,
            ok: true,
          });
        }
        expect(await status(id)).toBe(OrderStatus.CREATED);
      });

      it('cancels the same order when its payment has no receipt', async () => {
        const id = await staleOrder();
        payment(id, { hasProof: false });

        expect((await service.expireAbandoned('system:scheduler')).cancelled).toBe(1);

        expect(await status(id)).toBe(OrderStatus.CANCELLED);
        expect(reversal.cancels.map((c) => c.orderId)).toEqual([id]);
      });

      // After staff reject the receipt the payment is FAILED, and an order nobody will pay for is
      // abandoned like any other. PAID is not this finding's business: it cancels as it always did.
      it.each(['FAILED', 'PAID'])('cancels the order once its payment is %s, receipt or not', async (state) => {
        const id = await staleOrder();
        payment(id, { status: state, hasProof: true });

        expect((await service.expireAbandoned('system:scheduler')).cancelled).toBe(1);
        expect(await status(id)).toBe(OrderStatus.CANCELLED);
      });

      it('cancels a cash-on-delivery order and one with no payment row, as before', async () => {
        const cod = await staleOrder();
        const bare = await staleOrder();
        payment(cod, { method: 'CASH' });

        const result = await service.expireAbandoned('system:scheduler');

        expect(result).toEqual({ cancelled: 2, stalled: 0, failed: 0, ok: true });
        expect(await status(cod)).toBe(OrderStatus.CANCELLED);
        expect(await status(bare)).toBe(OrderStatus.CANCELLED);
      });

      it('does not ask payment-service when nothing is stale', async () => {
        await placeOrder();

        expect(await service.expireAbandoned('system:scheduler')).toEqual({
          cancelled: 0,
          stalled: 0,
          failed: 0,
          ok: true,
        });
        expect(paymentsOfOrders.calls).toEqual([]);
      });

      /*
       * Fails CLOSED. Not being able to tell is not evidence that nobody paid, and the order row
       * cannot say which of these are cash, so none of this round's CREATED orders is cancelled.
       * They are counted as failed (J7) so a round that did nothing cannot read as a quiet one.
       */
      it('cancels nothing and reports a dead round when payment-service cannot say who has paid', async () => {
        const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const first = await staleOrder();
        const second = await staleOrder();
        paymentsOfOrders.error = new Error('payment-service unreachable');

        const result = await service.expireAbandoned('system:scheduler');

        expect(result).toEqual({ cancelled: 0, stalled: 0, failed: 2, ok: false });
        expect(await status(first)).toBe(OrderStatus.CREATED);
        expect(await status(second)).toBe(OrderStatus.CREATED);
        expect(reversal.cancels).toEqual([]);
        expect(inventory.releaseCalls).toEqual([]);
        expect(warned).toHaveBeenCalledWith(expect.stringContaining('left 2 order(s) live'));
        warned.mockRestore();

        // payment-service comes back: the same orders are swept as usual on the next round.
        paymentsOfOrders.error = null;
        expect((await service.expireAbandoned('system:scheduler')).cancelled).toBe(2);
      });

      // A stalled order was accepted by a depot, so it needs no answer from payment-service: it is
      // swept whatever its payment holds, and a failed lookup for the CREATED window does not stop it.
      it('still sweeps a stalled order when the CREATED window could not be read, and stays ok', async () => {
        const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
        const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const created = await staleOrder();
        const stalledId = await placeOrder();
        const row = orders.rows.find((r) => r.id === stalledId)!;
        row.status = OrderStatus.PREPARING;
        row.createdAt = new Date(Date.now() - 48 * 3_600_000);
        payment(stalledId, { hasProof: true });
        paymentsOfOrders.error = new Error('payment-service unreachable');

        const result = await service.expireAbandoned('system:scheduler');

        expect(result).toEqual({ cancelled: 1, stalled: 1, failed: 1, ok: true });
        expect(await status(created)).toBe(OrderStatus.CREATED);
        expect(await status(stalledId)).toBe(OrderStatus.CANCELLED);
        // The CREATED window was asked about once; the stalled one never.
        expect(paymentsOfOrders.calls).toEqual([[created]]);
        alerted.mockRestore();
        warned.mockRestore();
      });
    });
  });

  // The reconciliation reads litres off the ORDER LINE, not the live catalog. If the
  // snapshot ever stops being written, every meter comparison silently reports the
  // whole day's production as unaccounted-for water. These two guard that.
  // Failing open is still right — nobody should be stopped from buying water because a
  // pricing service blinked — but the order used to carry no sign it had happened, so a
  // wrongly-priced order only turned up as a money difference at reconciliation.
  describe('catalog pricing fallback leaves a trace', () => {
    it('marks an order priced from the catalog because the depot was unreachable', async () => {
      await addToCart(20000, 2);
      pricing.unavailable = true;

      const order = await service.checkout(customer, { deliveryAddress: address });

      expect(orders.notes).toEqual([
        {
          id: order.id,
          status: order.status,
          changedBy: 'order-service',
          note: 'Harga dasar katalog dipakai: depot tidak terjangkau saat checkout',
        },
      ]);
    });

    it('sends the promo the normal AND the dynamic price (cheapest wins) at checkout', async () => {
      const productId = await addToCart(8000, 2);
      pricing.setRule(homeDepot.id, productId, 'FIXED', -1000);

      await service.checkout(customer, { deliveryAddress: address });

      expect(promoAutoApply.quoteCalls[0].lines[0]).toMatchObject({ unitPrice: 8000, currentPrice: 7000 });
    });

    it('records the apply line at the DYNAMIC price, never the normal price (no promo, then a 7.200 promo)', async () => {
      const productId = await addToCart(8000, 1);
      pricing.setRule(homeDepot.id, productId, 'FIXED', -500);

      await service.checkout(customer, { deliveryAddress: address });
      expect(promoAutoApply.applyCalls[0].lines[0]).toMatchObject({
        unitPrice: 7500,
        unitPriceAfter: 7500,
        appliedRuleIds: [],
      });

      await addToCart(8000, 1).then(async (id) => {
        pricing.setRule(homeDepot.id, id, 'FIXED', -500);
        promoAutoApply.quoteResult = {
          lines: [{ productId: id, appliedRuleIds: ['r1'], unitPriceAfter: 7200, freeQty: 0, lineTotal: 7200 }],
          shippingAppliedRuleId: null,
          shippingFeeOverride: null,
        };
      });
      await service.checkout(customer, { deliveryAddress: address });
      expect(promoAutoApply.applyCalls[1].lines[0]).toMatchObject({
        unitPrice: 7500,
        unitPriceAfter: 7200,
        appliedRuleIds: ['r1'],
      });
    });

    it('Galaxy: dynamic 7.000 against a promo special of 7.000 bills 7.000 with no promo attribution', async () => {
      const productId = await addToCart(8000, 1);
      pricing.setRule(homeDepot.id, productId, 'FIXED', -1000);
      promoAutoApply.quoteResult = {
        lines: [{ productId, appliedRuleIds: ['r-sp'], unitPriceAfter: 8000, freeQty: 0, lineTotal: 8000 }],
        shippingAppliedRuleId: null,
        shippingFeeOverride: null,
      };

      const order = await service.checkout(customer, { deliveryAddress: address });

      expect(order.items[0].unitPrice).toBe(7000);
      expect(promoAutoApply.applyCalls[0].lines[0].appliedRuleIds).toEqual([]);
    });

    it('notes and alerts when promo-service could not be read', async () => {
      const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
      await addToCart(8000, 1);
      promoAutoApply.quoteResult = { ...promoAutoApply.quoteResult, unavailable: true };

      const order = await service.checkout(customer, { deliveryAddress: address });

      expect(orders.notes.map((n) => n.note)).toEqual([
        'Promo otomatis tidak terbaca saat transaksi: harga tanpa promo',
      ]);
      expect(orders.notes[0].id).toBe(order.id);
      expect(alerted).toHaveBeenCalledTimes(1);
      alerted.mockRestore();
    });

    it('a failing note write on the promo trace never unwinds the order', async () => {
      const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
      await addToCart(8000, 1);
      promoAutoApply.quoteResult = { ...promoAutoApply.quoteResult, unavailable: true };
      jest.spyOn(orders, 'appendNote').mockRejectedValue(new Error('db'));

      const order = await service.checkout(customer, { deliveryAddress: address });

      expect(order.id).toBeDefined();
      expect(alerted).toHaveBeenCalledTimes(1);
      alerted.mockRestore();
    });

    it('says nothing when the depot answered', async () => {
      await addToCart(20000, 1);

      await service.checkout(customer, { deliveryAddress: address });

      expect(orders.notes).toEqual([]);
    });

    /*
     * E-5. The tier discount fails open to 0, which is right — a loyalty outage must not
     * stop somebody buying water. What was wrong is that it left NOTHING behind: a PLATINUM
     * customer paid full price and no note, ledger or log tied to the order could say why.
     */
    it('marks an order priced without the tier discount because loyalty was unreachable', async () => {
      await addToCart(20000, 2);
      membership.rate = 0.1;
      membership.unavailable = true;

      const order = await service.checkout(customer, { deliveryAddress: address });

      expect(orders.notes).toEqual([
        {
          id: order.id,
          status: order.status,
          changedBy: 'order-service',
          note: 'Diskon membership tidak dihitung: loyalty-service tidak terjangkau saat checkout',
        },
      ]);
    });

    /*
     * A5. Same shape as the two above, and the reason it needed writing: `get()` used to
     * return a bare `null` for BOTH "customer-service says this person is not an agen" and
     * "the read failed", so the caller had nothing to branch on and the order carried no
     * trace either way. The adapter's own comment and the port's comment both already
     * claimed the caller marked the order — for as long as the files existed. A comment is
     * not a behaviour, and nothing went red while the behaviour was missing.
     */
    it('marks an order charged retail because the agen read failed', async () => {
      await addToCart(20000, 2);
      resellerDiscount.unavailableOnCheckoutRead = true;

      const order = await service.checkout(customer, { deliveryAddress: address });

      // Fail OPEN on the price — nobody is stopped from buying water — and loud on the record.
      expect(order.id).toBeTruthy();
      expect(orders.notes).toEqual([
        {
          id: order.id,
          status: order.status,
          changedBy: 'order-service',
          note: 'Harga agen tidak dihitung: customer-service tidak terjangkau saat checkout',
        },
      ]);
    });

    // The distinction the whole item is about: "not an agen" is not an outage. Stamping it
    // would send somebody hunting a customer-service incident that never happened.
    it('says nothing when customer-service answered that the buyer is not an agen', async () => {
      await addToCart(20000, 1);
      resellerDiscount.result = null;

      await service.checkout(customer, { deliveryAddress: address });

      expect(orders.notes).toEqual([]);
    });

    // The other half: a customer whose tier is genuinely worth nothing is not an outage,
    // and stamping every REGULAR checkout would bury the note that matters.
    it('says nothing when loyalty answered that the tier is worth nothing', async () => {
      await addToCart(20000, 1);
      membership.rate = 0;
      membership.unavailable = false;

      await service.checkout(customer, { deliveryAddress: address });

      expect(orders.notes).toEqual([]);
    });

    // A subscription delivery is placed by a sweep with nobody watching it, so the note on
    // the order is the ONLY trace that it was billed from the catalog instead of the depot.
    it('marks a scheduled delivery the same way', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      pricing.unavailable = true;

      const order = await service.placeScheduled(
        customer,
        [{ productId: p.id, quantity: 2 }],
        address,
      );

      expect(orders.notes).toEqual([
        {
          id: order.id,
          status: order.status,
          changedBy: 'order-service',
          note: 'Harga dasar katalog dipakai: depot tidak terjangkau saat checkout',
        },
      ]);
    });

    // Fail-open all the way down: an order already placed and paid for must not unwind
    // because the marker could not be written.
    it('still places the order when the marker cannot be written', async () => {
      await addToCart(20000, 1);
      pricing.unavailable = true;
      orders.appendNote = async () => {
        throw new Error('history table down');
      };

      await expect(service.checkout(customer, { deliveryAddress: address })).resolves.toBeDefined();
    });
  });

  describe('catalog volume snapshot', () => {
    it('freezes volumeMl and isGallon onto each checked-out line', async () => {
      const galon = catalog.seed({
        id: randomUUID(),
        basePrice: 20000,
        unit: 'Galon 19L',
        volumeMl: 19000,
        isGallon: true,
      });
      const botol = catalog.seed({
        id: randomUUID(),
        basePrice: 6000,
        unit: 'Dus 24x600ml',
        volumeMl: 14400,
        isGallon: false,
      });
      await cartService.setItem(customer, galon.id, 2, false);
      await cartService.setItem(customer, botol.id, 1, false);

      const order = await service.checkout(customer, { deliveryAddress: address });
      const galonLine = order.items.find((i) => i.productId === galon.id)!;
      const botolLine = order.items.find((i) => i.productId === botol.id)!;
      expect(galonLine).toMatchObject({ volumeMl: 19000, isGallon: true });
      expect(botolLine).toMatchObject({ volumeMl: 14400, isGallon: false });
      // Only the galon line pays the per-galon delivery fee.
      expect(order.deliveryFee).toBe(5000 * 2);
    });

    it('keeps an unmeasured catalog line unmeasured rather than defaulting it to zero', async () => {
      const cap = catalog.seed({
        id: randomUUID(),
        basePrice: 5000,
        unit: 'Pak',
        volumeMl: null,
        isGallon: false,
      });
      await cartService.setItem(customer, cap.id, 3, false);
      const order = await service.checkout(customer, { deliveryAddress: address });
      expect(order.items[0].volumeMl).toBeNull();
      expect(order.items[0].isGallon).toBe(false);
    });
  });

  it('checks out, snapshotting prices and charging delivery per galon', async () => {
    await addToCart(20000, 2);
    await addToCart(6000, 1);
    const order = await service.checkout(customer, { deliveryAddress: address });

    expect(order.status).toBe(OrderStatus.CREATED);
    expect(order.subtotal).toBe(46000);
    expect(order.deliveryFee).toBe(5000 * 3); // Rp 5000/galon × 3 galons
    expect(order.total).toBe(46000 + 5000 * 3);
    expect(order.items).toHaveLength(2);
    // 6+ digits, not exactly 6: the suffix is a counter now, and truncating it back to
    // six would put the collision it was built to remove straight back in.
    expect(order.orderNumber).toMatch(/^HM-\d{8}-\d{6,}$/);
    expect(order.recipientName).toBe('Budi');
    expect(order.history[0].status).toBe(OrderStatus.CREATED);
  });

  // H-4. Transitions were read-check-write: the legality check ran against a row read
  // moments earlier, so two staff acting together both passed it and both wrote. The
  // second write also re-ran the completion fan-out — stock consumed twice, points
  // awarded twice, franchise revenue posted twice.
  describe('concurrent status transitions', () => {
    const advance = async (order: { id: string }, to: OrderStatus) =>
      service.updateStatus(order.id, to, 'staff', undefined, 'Bearer tok');

    it('lets one of two simultaneous transitions win and tells the other', async () => {
      await addToCart(20000, 2);
      const order = await service.checkout(customer, { deliveryAddress: address });

      const results = await Promise.allSettled([
        advance(order, OrderStatus.CONFIRMED),
        advance(order, OrderStatus.CANCELLED),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const loser = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(loser.reason).toBeInstanceOf(StaleOrderStatusError);
    });

    it('runs the completion fan-out once when COMPLETED is applied twice', async () => {
      await addToCart(20000, 2);
      const order = await service.checkout(customer, { deliveryAddress: address });
      for (const s of [
        OrderStatus.CONFIRMED,
        OrderStatus.PREPARING,
        OrderStatus.DRIVER_ASSIGNED,
        OrderStatus.PICKED_UP,
        OrderStatus.ON_DELIVERY,
        OrderStatus.DELIVERED,
      ]) {
        await advance(order, s);
      }

      const results = await Promise.allSettled([
        advance(order, OrderStatus.COMPLETED),
        advance(order, OrderStatus.COMPLETED),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      // The consume is the depot's stock leaving. Twice would be a real shortfall.
      expect(inventory.calls).toHaveLength(1);
      expect(loyalty.calls).toHaveLength(1);
    });
  });

  // H-10. Stock consume, the loyalty award, the referral qualification and the
  // franchise-owner credit were fire-and-forget calls behind a swallowed catch. A
  // depot-service blip meant the checkout hold was never settled and the depot's sellable
  // stock drifted down forever; a payout blip meant an owner was never paid for a sale.
  // Nothing retried, and a log line was the only trace.
  describe('durable completion effects', () => {
    const complete = async () => {
      await addToCart(20000, 2);
      const order = await service.checkout(customer, { deliveryAddress: address });
      for (const s of [
        OrderStatus.CONFIRMED,
        OrderStatus.PREPARING,
        OrderStatus.DRIVER_ASSIGNED,
        OrderStatus.PICKED_UP,
        OrderStatus.ON_DELIVERY,
        OrderStatus.DELIVERED,
        OrderStatus.COMPLETED,
      ]) {
        await service.updateStatus(order.id, s, 'staff', undefined, 'Bearer tok');
      }
      return order;
    };

    it('keeps owing the stock consume when depot-service is down, and lands it on the sweep', async () => {
      inventory.consume = async () => {
        throw new Error('depot-service down');
      };
      const order = await complete();

      const owed = orders.outbox!.rows.find((r) => r.topic === 'INVENTORY_CONSUME')!;
      expect(owed).toMatchObject({ orderId: order.id, status: 'PENDING', attempts: 1 });
      expect(inventory.calls).toHaveLength(0);

      // depot-service comes back; the sweep settles the hold that completion could not.
      const consumed: string[] = [];
      inventory.consume = async (_d, orderId) => {
        consumed.push(orderId);
      };
      const swept = await outbox.processDue(new Date(Date.now() + 60 * 60 * 1000));

      expect(swept.delivered).toBe(1);
      expect(consumed).toEqual([order.id]);
      expect(orders.outbox!.rows.find((r) => r.topic === 'INVENTORY_CONSUME')!.status).toBe('DONE');
    });

    it('keeps a loyalty award pending until its result is verified', async () => {
      loyalty.pointsEarned = null;
      await complete();
      const row = orders.outbox!.rows.find((r) => r.topic === 'LOYALTY_AWARD')!;
      expect(row.status).toBe('PENDING');
      loyalty.pointsEarned = 60;
      await outbox.processDue(new Date(Date.now() + 60 * 60 * 1000));
      expect(row.status).toBe('DONE');
    });

    /*
     * The points are credited by loyalty-service and its call is idempotent, so the only thing that can
     * still be missing is the notice. crm-service down when the award ran meant the notice was lost
     * for good (4 of 28 earnings in 90 days had none): the row now stays owed until crm takes it.
     */
    describe('the points notice', () => {
      const refuseNotice = () => {
        const realNotify = notification.notify.bind(notification);
        let refusing = true;
        notification.notify = async (event, phone, vars, customerId, authorization, depotId) => {
          if (event === 'POINTS_EARNED' && refusing) {
            notification.calls.push({ event, phone, vars, customerId, authorization, depotId: depotId ?? null });
            return false;
          }
          return realNotify(event, phone, vars, customerId, authorization, depotId);
        };
        return () => {
          refusing = false;
        };
      };

      it('keeps the award owed until crm-service has taken the notice, then lands it once', async () => {
        const recover = refuseNotice();
        const order = await complete();
        const row = orders.outbox!.rows.find((r) => r.topic === 'LOYALTY_AWARD')!;
        expect(row.status).toBe('PENDING');

        recover();
        await outbox.processDue(new Date(Date.now() + 60 * 60 * 1000));
        expect(row.status).toBe('DONE');
        const notices = notification.calls.filter((c) => c.event === 'POINTS_EARNED');
        // Asked twice (crm refused the first), about the same order and the same number of points.
        expect(notices).toHaveLength(2);
        for (const n of notices) expect(n.vars).toMatchObject({ orderNumber: order.orderNumber, points: '60' });
      });

      it('finishes the row on the last try when only the notice is missing, without an alert', async () => {
        const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
        refuseNotice(); // crm-service stays down for the whole retry window
        await complete();
        const row = orders.outbox!.rows.find((r) => r.topic === 'LOYALTY_AWARD')!;
        // The first try ran on the request that completed the order; four sweeps are tries two to five.
        let at = Date.now();
        for (let i = 0; i < 4; i += 1) {
          at += 60 * 60 * 1000;
          await outbox.processDue(new Date(at));
          expect(row.status).toBe('PENDING');
        }
        // The sixth is the last: the row would be given up here, so it finishes.
        at += 60 * 60 * 1000;
        await outbox.processDue(new Date(at));
        // The points were credited on the first try; paging someone for the notice would be noise.
        expect(row.status).toBe('DONE');
        expect(alerted).not.toHaveBeenCalled();
        expect(notification.calls.filter((c) => c.event === 'POINTS_EARNED')).toHaveLength(6);
        alerted.mockRestore();
      });

      it('does not keep retrying a customer crm-service could never reach', async () => {
        refuseNotice();
        notification.reachable = false; // an unusable number, or notifications switched off
        await complete();
        const row = orders.outbox!.rows.find((r) => r.topic === 'LOYALTY_AWARD')!;
        expect(row.status).toBe('DONE');
      });
    });

    it('keeps franchise revenue pending until payout confirms it', async () => {
      depots.owners.set(homeDepot.id, randomUUID());
      franchiseRevenue.nextResult = null;
      await complete();
      const row = orders.outbox!.rows.find((r) => r.topic === 'FRANCHISE_REVENUE')!;
      expect(row.status).toBe('PENDING');
      franchiseRevenue.nextResult = { commissionPct: 15, schemeSet: true };
      await outbox.processDue(new Date(Date.now() + 60 * 60 * 1000));
      expect(row.status).toBe('DONE');
    });

    it('gives up loudly rather than retrying forever', async () => {
      const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
      inventory.consume = async () => {
        throw new Error('depot-service down');
      };
      await complete();

      // Six attempts, backing off; the seventh sweep would find nothing left to try.
      let at = Date.now();
      for (let i = 0; i < 6; i += 1) {
        at += 60 * 60 * 1000;
        await outbox.processDue(new Date(at));
      }

      const row = orders.outbox!.rows.find((r) => r.topic === 'INVENTORY_CONSUME')!;
      expect(row.status).toBe('DEAD');
      expect(await outbox.pending()).toMatchObject({ DEAD: 1 });
      expect(alerted).toHaveBeenCalledWith(
        expect.objectContaining({ path: 'orders/outbox#inventory-consume-dead' }),
      );
      alerted.mockRestore();
    });

    // A legacy unrouted row can still reach COMPLETED, and the sweep has to settle its
    // consume rather than retry forever against a depot that is not there.
    it('settles the owed consume of an order that has no depot, without touching stock', async () => {
      inventory.consume = async () => {
        throw new Error('depot-service down');
      };
      const order = await complete();
      orders.rows.find((r) => r.id === order.id)!.depotId = null;

      const consumed: string[] = [];
      inventory.consume = async (_d, orderId) => {
        consumed.push(orderId);
      };
      const swept = await outbox.processDue(new Date(Date.now() + 60 * 60 * 1000));

      expect(swept.delivered).toBe(1);
      expect(consumed).toEqual([]);
      expect(orders.outbox!.rows.find((r) => r.topic === 'INVENTORY_CONSUME')!.status).toBe('DONE');
    });

    // `GALLON_ISSUE` joined this list in I1, and the list is the point of the test: a
    // completing order owes exactly these effects, durably. The fixture sells a gallon, so
    // it owes the deposit booking too — the ledger that every later refund is measured
    // against used to be written by nobody, which is why courier returns refunded Rp0.
    it('marks every effect delivered on the happy path', async () => {
      await complete();

      const rows = orders.outbox!.rows;
      expect(rows.map((r) => r.topic).sort()).toEqual([
        'FRANCHISE_REVENUE',
        'GALLON_ISSUE',
        'INVENTORY_CONSUME',
        'LOYALTY_AWARD',
        'REFERRAL_QUALIFY',
      ]);
      expect(rows.every((r) => r.status === 'DONE')).toBe(true);
    });

    // The other half of the same rule: an order that carried no gallons owes no deposit
    // booking. Without this, "every completed order books a deposit" would pass just as
    // happily and the depot's outstanding balance would grow on sales of nothing physical.
    it('owes no gallon booking when the order carried no gallons (I1)', async () => {
      const dry = catalog.seed({ id: randomUUID(), basePrice: 15000, isGallon: false });
      await cartService.setItem(customer, dry.id, 1, false);
      const order = await service.checkout(customer, { deliveryAddress: address }, 'Bearer tok');
      for (const st of [
        OrderStatus.CONFIRMED,
        OrderStatus.PREPARING,
        OrderStatus.DRIVER_ASSIGNED,
        OrderStatus.PICKED_UP,
        OrderStatus.ON_DELIVERY,
        OrderStatus.DELIVERED,
        OrderStatus.COMPLETED,
      ]) {
        await service.updateStatus(order.id, st, 'staff', undefined, 'Bearer tok');
      }

      const topics = orders.outbox!.rows.filter((r) => r.orderId === order.id).map((r) => r.topic);
      expect(topics).not.toContain('GALLON_ISSUE');
      expect(gallonIssue.booked).toHaveLength(0);
    });

    // I1 books gallons out with the deposit DERIVED at the depot, so nothing here names
    // money. What this pins is the shape depot-service is handed — the depot it goes to,
    // the order it is keyed by (that key is the idempotency), and the count.
    it('books the gallons a completed order carried out (I1)', async () => {
      const order = await complete();

      expect(gallonIssue.booked).toEqual([
        {
          depotId: order.depotId,
          orderId: order.id,
          customerId: customer,
          quantity: expect.any(Number),
        },
      ]);
      expect(gallonIssue.booked[0].quantity).toBeGreaterThan(0);
    });

    // The reason this effect is in the outbox rather than in the fail-open fan-out. A
    // swallowed failure is a deposit the depot holds in fact and not in its book, and the
    // next courier return then refunds Rp0 — the very bug I1 exists to close. It has to
    // stay PENDING and be retried.
    it('keeps the gallon booking owed when depot-service is down (I1)', async () => {
      gallonIssue.error = new Error('depot-service down');
      const order = await complete();

      const row = orders.outbox!.rows.find(
        (r) => r.orderId === order.id && r.topic === 'GALLON_ISSUE',
      )!;
      expect(row.status).toBe('PENDING');

      gallonIssue.error = null;
      await outbox.processDue(new Date(Date.now() + 60 * 60 * 1000));
      expect(gallonIssue.booked).toHaveLength(1);
      expect(
        orders.outbox!.rows.find((r) => r.orderId === order.id && r.topic === 'GALLON_ISSUE')!
          .status,
      ).toBe('DONE');
    });
  });

  // B-13. A double-tapped Bayar, or a retry after the proxy gave up on a request the
  // server had already committed, used to place a second order — a second hold on the
  // depot's stock and a second bill for the same water.
  describe('checkout idempotency', () => {
    const key = 'checkout-attempt-1';

    it('returns the first order when the same Idempotency-Key is retried', async () => {
      await addToCart(20000, 2);

      const first = await service.checkout(customer, {
        deliveryAddress: address,
        idempotencyKey: key,
      });
      // The retry finds an empty cart — checkout clears it — so a service that did not
      // recognise the key would not merely double-order here, it would throw.
      const second = await service.checkout(customer, {
        deliveryAddress: address,
        idempotencyKey: key,
      });

      expect(second.id).toBe(first.id);
      expect(orders.rows).toHaveLength(1);
      // One order, one hold: the replay must not reserve stock a second time.
      expect(inventory.reserveCalls).toHaveLength(1);
    });

    it('places one order when two taps race past the pre-check, and releases the loser hold', async () => {
      await addToCart(20000, 2);

      const [a, b] = await Promise.all([
        service.checkout(customer, { deliveryAddress: address, idempotencyKey: key }),
        service.checkout(customer, { deliveryAddress: address, idempotencyKey: key }),
      ]);

      expect(orders.rows).toHaveLength(1);
      expect(a.id).toBe(b.id);
      expect(a.id).toBe(orders.rows[0].id);
      // Both taps reserved; the one the unique index rejected handed its stock straight back.
      expect(inventory.reserveCalls).toHaveLength(2);
      expect(inventory.releaseCalls).toHaveLength(1);
      expect(inventory.releaseCalls[0].orderId).not.toBe(a.id);
    });

    /*
     * K2.5 — the loser of the race has ALREADY burned the voucher.
     *
     * `reserveThenCreate` burns before it writes the row (B-6: a burn that fails must abort
     * the checkout rather than hand out an unpaid discount), against an id it generated so
     * stock could be held. When the unique index picks the other tap as the winner, that id
     * never becomes an order — but the redemption against it stands. The voucher is spent,
     * on an order number that does not exist, and neither the customer nor support can see
     * where it went. Documented in the code for months, never fixed.
     */
    it('hands the voucher back when its tap loses the race (K2.5)', async () => {
      await addToCart(20000, 2);
      promo.quoteDiscount = 5000;

      const [a, b] = await Promise.all([
        service.checkout(customer, {
          deliveryAddress: address,
          idempotencyKey: key,
          voucherCode: 'HEMAT10',
        }),
        service.checkout(customer, {
          deliveryAddress: address,
          idempotencyKey: key,
          voucherCode: 'HEMAT10',
        }),
      ]);

      expect(orders.rows).toHaveLength(1);
      expect(a.id).toBe(b.id);
      // Both taps burned it; exactly the one that produced no order gives it back.
      expect(promo.redeemCalls).toHaveLength(2);
      expect(promo.releaseCalls).toHaveLength(1);
      expect(promo.releaseCalls[0]).not.toBe(a.id);
      expect(promo.redeemCalls.map((r) => r.orderId)).toContain(promo.releaseCalls[0]);
    });

    it('hands it back when the winner cannot be read back either', async () => {
      await addToCart(20000, 2);
      promo.quoteDiscount = 5000;
      jest.spyOn(orders, 'findByIdempotencyKey').mockResolvedValue(null);
      jest.spyOn(orders, 'create').mockRejectedValue(new DuplicateCheckoutError());

      await expect(
        service.checkout(customer, {
          deliveryAddress: address,
          idempotencyKey: key,
          voucherCode: 'HEMAT10',
        }),
      ).rejects.toBeInstanceOf(DuplicateCheckoutError);
      expect(promo.releaseCalls).toHaveLength(1);
    });

    it('lets the checkout fail with its own reason when handing the voucher back also fails', async () => {
      await addToCart(20000, 2);
      promo.quoteDiscount = 5000;
      promo.releaseError = new Error('promo-service down');
      jest.spyOn(orders, 'findByIdempotencyKey').mockResolvedValue(null);
      jest.spyOn(orders, 'create').mockRejectedValue(new DuplicateCheckoutError());

      // Fail-open: the caller sees why their checkout failed, never a second failure on
      // the way out. (The voucher stays burned in that case — a stuck redemption is worse
      // reported than a wrong error, and promo-service being down is its own alert.)
      await expect(
        service.checkout(customer, {
          deliveryAddress: address,
          idempotencyKey: key,
          voucherCode: 'HEMAT10',
        }),
      ).rejects.toBeInstanceOf(DuplicateCheckoutError);
    });

    /*
     * The second tap of a double-tapped Bayar that gets past the pre-check while the first is
     * still mid-flight: the first has taken the stock (or spent the voucher), so this one's
     * reserve/burn is what fails. The customer must be answered with the first tap's order,
     * not told the stock is gone for an order that exists.
     */
    it('answers with the winner when the loser reserve fails because the winner took the stock', async () => {
      await addToCart(20000, 2);
      const first = await service.checkout(customer, { deliveryAddress: address, idempotencyKey: key });
      await addToCart(20000, 2);
      jest.spyOn(orders, 'findByIdempotencyKey').mockResolvedValueOnce(null); // pre-check misses
      inventory.reserveError = new Error('Insufficient stock');

      const second = await service.checkout(customer, { deliveryAddress: address, idempotencyKey: key });

      expect(second.id).toBe(first.id);
      expect(orders.rows).toHaveLength(1);
    });

    it('still reports the shortfall when no winner exists', async () => {
      await addToCart(20000, 2);
      inventory.reserveError = new Error('Insufficient stock');
      await expect(
        service.checkout(customer, { deliveryAddress: address, idempotencyKey: key }),
      ).rejects.toThrow('Insufficient stock');
    });

    it('answers with the winner when the loser voucher burn fails, and hands its stock back', async () => {
      await addToCart(20000, 2);
      promo.quoteDiscount = 5000;
      const first = await service.checkout(customer, {
        deliveryAddress: address,
        idempotencyKey: key,
        voucherCode: 'HEMAT10',
      });
      await addToCart(20000, 2);
      jest.spyOn(orders, 'findByIdempotencyKey').mockResolvedValueOnce(null);
      jest.spyOn(promo, 'redeem').mockRejectedValueOnce(new Error('voucher already used'));
      inventory.releaseCalls.length = 0;

      const second = await service.checkout(customer, {
        deliveryAddress: address,
        idempotencyKey: key,
        voucherCode: 'HEMAT10',
      });

      expect(second.id).toBe(first.id);
      expect(inventory.releaseCalls).toHaveLength(1);
    });

    it('swallows a failed stock release on the way out of a lost checkout', async () => {
      await addToCart(20000, 2);
      jest.spyOn(orders, 'create').mockRejectedValue(new Error('db down'));
      jest.spyOn(inventory, 'release').mockRejectedValueOnce(new Error('depot down'));
      await expect(
        service.checkout(customer, { deliveryAddress: address, idempotencyKey: key }),
      ).rejects.toThrow('db down');
    });

    // CHK-1: a redeem that timed out here may have committed in promo-service. `burned` was only
    // set once the call answered, so that redemption stood against an order that never existed.
    it('hands back the voucher of a burn that failed, since promo-service may have kept it (CHK-1)', async () => {
      await addToCart(20000, 2);
      promo.quoteDiscount = 5000;
      jest.spyOn(promo, 'redeem').mockRejectedValueOnce(new Error('promo-service timed out'));

      await expect(
        service.checkout(customer, { deliveryAddress: address, voucherCode: 'HEMAT10' }),
      ).rejects.toThrow('promo-service timed out');

      expect(orders.rows).toHaveLength(0);
      expect(promo.releaseCalls).toHaveLength(1);
      // Keyed by the failed attempt's own id: the stock hold it took is the one handed back.
      expect(inventory.releaseCalls.map((c) => c.orderId)).toEqual(promo.releaseCalls);
      // And it names the voucher it tried, so promo-service keeps the id's slot against a
      // redeem of it that is still running there.
      expect(promo.releaseAttempts).toEqual([{ code: 'HEMAT10', customerId: customer }]);
    });

    it('releases nothing when no voucher was in play', async () => {
      await addToCart(20000, 2);
      jest.spyOn(orders, 'create').mockRejectedValue(new DuplicateCheckoutError());
      await expect(
        service.checkout(customer, { deliveryAddress: address, idempotencyKey: key }),
      ).rejects.toBeInstanceOf(DuplicateCheckoutError);
      expect(promo.releaseCalls).toHaveLength(0);
    });

    it('still places separate orders when no key is sent', async () => {
      await addToCart(20000, 2);
      await service.checkout(customer, { deliveryAddress: address });
      await addToCart(20000, 1);
      await service.checkout(customer, { deliveryAddress: address });

      expect(orders.rows).toHaveLength(2);
    });

    it('treats a blank key as no key rather than as one every order shares', async () => {
      await addToCart(20000, 2);
      await service.checkout(customer, { deliveryAddress: address, idempotencyKey: '  ' });
      await addToCart(20000, 1);
      await service.checkout(customer, { deliveryAddress: address, idempotencyKey: '' });

      expect(orders.rows).toHaveLength(2);
    });

    it('surfaces the conflict when the winning order cannot be read back', async () => {
      // Losing the race and then finding nothing means the winner is not visible to this
      // connection. Answering with a fabricated success would be worse than a 409.
      await addToCart(20000, 2);
      jest.spyOn(orders, 'findByIdempotencyKey').mockResolvedValue(null);
      jest.spyOn(orders, 'create').mockRejectedValue(new DuplicateCheckoutError());

      await expect(
        service.checkout(customer, { deliveryAddress: address, idempotencyKey: key }),
      ).rejects.toBeInstanceOf(DuplicateCheckoutError);
      // The hold that attempt took is still handed back.
      expect(inventory.releaseCalls).toHaveLength(1);
    });

    /**
     * D6 · a subscription delivery has to be traceable back to the subscription.
     *
     * The only link was the idempotency string the sweep happens to build —
     * `sub:<id>:<iso>` — which is exposed on no read model and is not something anybody can
     * query. "Which orders did this subscription produce?" had no answer, and D1 needs one:
     * excluding scheduled orders from the abandonment sweep by pattern-matching a string
     * would rest a money predicate on a naming convention.
     *
     * The column ships one release AHEAD of the code that reads it (schema release rule),
     * so nothing in this PR consumes it yet.
     */
    it('D6 · records which subscription placed a scheduled delivery', async () => {
      const subscriptionId = randomUUID();
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });

      const order = await service.placeScheduled(
        customer,
        [{ productId: product.id, quantity: 2 }],
        address,
        `sub:${subscriptionId}:2026-09-01T00:00:00.000Z`,
        subscriptionId,
      );

      expect(order.subscriptionId).toBe(subscriptionId);
    });

    it('D6 · leaves it null for a scheduled order placed without one', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const order = await service.placeScheduled(
        customer,
        [{ productId: product.id, quantity: 1 }],
        address,
      );
      expect(order.subscriptionId ?? null).toBeNull();
    });

    // The subscription sweep keys each due delivery the same way (H-3); a re-triggered
    // sweep must get the delivery it already placed, not a second one.
    it('returns the same scheduled order when a sweep replays its key', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const lines = [{ productId: product.id, quantity: 2 }];

      const first = await service.placeScheduled(customer, lines, address, 'sub:s1:2026-07-01');
      const again = await service.placeScheduled(customer, lines, address, 'sub:s1:2026-07-01');

      expect(again.id).toBe(first.id);
      expect(orders.rows).toHaveLength(1);
    });

    it('scopes the key to the customer who sent it', async () => {
      const other = randomUUID();
      const product = await addToCart(20000, 2);
      await service.checkout(customer, { deliveryAddress: address, idempotencyKey: key });
      await cartService.setItem(other, product, 1, false);

      const theirs = await service.checkout(other, {
        deliveryAddress: address,
        idempotencyKey: key,
      });

      expect(orders.rows).toHaveLength(2);
      expect(theirs.customerId).toBe(other);
    });
  });

  // H-12: the suffix used to be randomInt(0, 1e6) against a UNIQUE column, so a
  // collision was a failed checkout for a real customer — ~40% of days at 1,000
  // orders/day. A counter cannot collide, so this asserts distinctness directly
  // rather than sampling a probability.
  it('never issues the same order number twice, even under concurrent checkout', async () => {
    const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
    const numbers = await Promise.all(
      Array.from({ length: 25 }, async (_, i) => {
        const buyer = `cust-seq-${i}`;
        await cartService.setItem(buyer, product.id, 1, false);
        return (await service.checkout(buyer, { deliveryAddress: address })).orderNumber;
      }),
    );
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  // H-16: the date part came from getUTC*, so every order placed between 00:00 and
  // 07:00 WIB was stamped with the previous day.
  it('stamps the WIB calendar date, not the UTC one', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-08-03T19:00:00Z')); // 02:00 WIB, 4 Aug
    try {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address });
      expect(order.orderNumber.slice(0, 11)).toBe('HM-20260804');
    } finally {
      jest.useRealTimers();
    }
  });

  // The optional arguments every other test in this file happens to fill in, and the
  // fail-open catches that only fire when a coordination call actually throws.
  describe('omitted arguments and coordination failures', () => {
    const nearDepot = {
      id: 'depot-near',
      lat: -6.9,
      lng: 107.6,
      serviceRadiusKm: 10,
      deliveryFee: 5000,
      minOrderAmount: null,
    };

    it('treats a depot rule with no value as a zero adjustment', async () => {
      depots.depots = [nearDepot];
      const productId = await addToCart(20000, 1);
      pricing.setRule('depot-near', productId, 'PERCENT', null as never);
      const order = await service.checkout(
        customer,
        { deliveryAddress: { ...address, latitude: -6.91, longitude: 107.61 } },
        'Bearer tok',
      );
      expect(order.items[0].unitPrice).toBe(20000);
    });

    it('cancels without a reason and sweeps abandoned orders on the configured defaults', async () => {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address });
      const cancelled = await service.cancel(customer, order.id);
      expect(cancelled.status).toBe(OrderStatus.CANCELLED);

      await addToCart(20000, 1);
      await service.checkout(customer, { deliveryAddress: address });
      // No token, no explicit age: the sweep must read its own config.
      await expect(service.expireAbandoned('admin')).resolves.toMatchObject({
        cancelled: expect.any(Number),
      });
    });

    it('schedules a subscription delivery', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const order = await service.placeScheduled(
        customer,
        [{ productId: p.id, quantity: 1 }],
        address,
      );
      expect(order.subtotal).toBe(20000);
    });

    it('runs the reorder nudge on its default window and counts a failed send as not reminded', async () => {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address });
      orders.rows.find((r) => r.id === order.id)!.createdAt = new Date('2020-01-01T00:00:00.000Z');
      notification.notify = async () => {
        throw new Error('sms gateway down');
      };
      const out = await service.remindStaleCustomers(new Date());
      // J7: `{ reminded: 0 }` alone was the same answer as "nobody was due", and
      // `sweep.sh` wrote the scheduler heartbeat for both. A round that reached nobody
      // and lost somebody now says so, and the heartbeat is withheld.
      expect(out).toEqual({ reminded: 0, failed: 1, ok: false });
    });

    it('J7 · a round with nobody due is ok, and says nothing failed', async () => {
      await expect(
        service.remindStaleCustomers(new Date('2020-01-02T00:00:00.000Z')),
      ).resolves.toEqual({
        reminded: 0,
        failed: 0,
        ok: true,
      });
    });

    it('completes even when notification, recommendation and forecast all throw', async () => {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address }, 'Bearer tok');
      const fail = async (): Promise<never> => {
        throw new Error('downstream down');
      };
      for (const s of [
        OrderStatus.CONFIRMED,
        OrderStatus.PREPARING,
        OrderStatus.DRIVER_ASSIGNED,
        OrderStatus.PICKED_UP,
        OrderStatus.ON_DELIVERY,
        OrderStatus.DELIVERED,
      ]) {
        await service.updateStatus(order.id, s, 'staff', undefined, 'Bearer tok');
      }
      // Only the completion fan-out is fail-open; the status-change notification is awaited,
      // so just the points message is made to fail here.
      const realNotify = notification.notify.bind(notification);
      notification.notify = async (event, phone, vars, customerId, authorization) => {
        if (event === 'POINTS_EARNED') throw new Error('downstream down');
        return realNotify(event, phone, vars, customerId, authorization);
      };
      recommendation.recordCompleted = fail;
      forecast.ingestCompletedOrder = fail;
      await expect(
        service.updateStatus(order.id, OrderStatus.COMPLETED, 'staff', undefined, 'Bearer tok'),
      ).resolves.toMatchObject({ status: OrderStatus.COMPLETED });
    });

    it('records the courier id with the name when the order is assigned', async () => {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address });
      await service.updateStatus(order.id, OrderStatus.CONFIRMED, 'staff');
      await service.updateStatus(order.id, OrderStatus.PREPARING, 'staff');
      const out = await service.updateStatus(
        order.id,
        OrderStatus.DRIVER_ASSIGNED,
        'staff',
        undefined,
        '',
        'Budi',
        undefined,
        undefined,
        '3f2b1c9e-0000-4000-8000-000000000001',
      );
      expect(out.driverName).toBe('Budi');
      expect(out.driverId).toBe('3f2b1c9e-0000-4000-8000-000000000001');
    });

    it('stamps the ETA the courier gave when going on delivery', async () => {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address });
      const eta = '2026-07-31T10:00:00.000Z';
      await service.updateStatus(order.id, OrderStatus.CONFIRMED, 'staff');
      await service.updateStatus(order.id, OrderStatus.PREPARING, 'staff');
      await service.updateStatus(order.id, OrderStatus.DRIVER_ASSIGNED, 'staff');
      await service.updateStatus(order.id, OrderStatus.PICKED_UP, 'staff');
      const out = await service.updateStatus(
        order.id,
        OrderStatus.ON_DELIVERY,
        'staff',
        undefined,
        '',
        undefined,
        undefined,
        eta,
      );
      expect(out.estimatedArrivalAt).toEqual(new Date(eta));
    });

    it('exposes the depot sales total and per-customer aggregates other services read', async () => {
      await addToCart(20000, 1);
      await service.checkout(customer, { deliveryAddress: address });
      await expect(
        service.sumDepotSales('depot-near', new Date('2020-01-01'), new Date('2099-01-01')),
      ).resolves.toEqual(expect.any(Number));
      await expect(service.depotCustomerAggregates('depot-near')).resolves.toEqual(
        expect.any(Array),
      );
    });

    it('returns one customer’s orders at one depot, and nothing from another depot', async () => {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address });
      const depotId = order.depotId as string;

      await expect(service.customerOrdersAtDepot(depotId, customer)).resolves.toEqual([
        expect.objectContaining({ id: order.id }),
      ]);
      // Depot-scoped: the same customer at a depot they never bought from is empty.
      await expect(service.customerOrdersAtDepot(randomUUID(), customer)).resolves.toEqual([]);
      // ...and so is a different customer at the right depot.
      await expect(service.customerOrdersAtDepot(depotId, randomUUID())).resolves.toEqual([]);
    });

    it('clamps the limit into [1, 50] rather than trusting the caller', async () => {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address });
      const depotId = order.depotId as string;

      await expect(service.customerOrdersAtDepot(depotId, customer, 0)).resolves.toHaveLength(1);
      await expect(service.customerOrdersAtDepot(depotId, customer, 9999)).resolves.toHaveLength(1);
    });
  });

  it('batch-reads authoritative totals for existing order ids', async () => {
    await addToCart(20_000, 2);
    const order = await service.checkout(customer, { deliveryAddress: address });
    const missingId = randomUUID();

    const result = await (
      service as unknown as {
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
    ).findOrderValues([order.id, missingId]);

    expect(result).toEqual([
      {
        orderId: order.id,
        // PAY-4: payment-service refuses to open a payment on somebody else's order, and a
        // payment row cannot answer that question on its own.
        customerId: customer,
        orderNumber: order.orderNumber,
        totalIdr: order.total,
        depotId: order.depotId ?? null,
        // CA-2-34: payment-service reads this to refuse a refund REJECTION on a cancelled
        // order — a cancelled order that was paid gets its money back.
        status: order.status,
      },
    ]);
  });

  it('round-trips an optional delivery window, defaulting to null when omitted', async () => {
    await addToCart(20000, 1);
    const withWindow = await service.checkout(customer, {
      deliveryAddress: address,
      deliveryWindow: '2026-07-20 09:00-12:00',
    });
    expect(withWindow.deliveryWindow).toBe('2026-07-20 09:00-12:00');
    expect((await service.getForCustomer(customer, withWindow.id)).deliveryWindow).toBe(
      '2026-07-20 09:00-12:00',
    );

    await addToCart(20000, 1);
    const without = await service.checkout(customer, { deliveryAddress: address });
    expect(without.deliveryWindow).toBeNull();
  });

  it('clears the cart after a successful checkout', async () => {
    await addToCart(20000, 1);
    await service.checkout(customer, { deliveryAddress: address });
    expect(await cart.findByCustomer(customer)).toHaveLength(0);
  });

  it('notifies the customer that the order was received at checkout', async () => {
    await addToCart(20000, 1);
    const order = await service.checkout(customer, { deliveryAddress: address });
    const received = notification.calls.find((c) => c.event === 'ORDER_RECEIVED');
    expect(received).toBeDefined();
    expect(received?.phone).toBe(order.phone);
    expect(received?.vars.orderNumber).toBe(order.orderNumber);
  });

  it('confirms a CREATED order when its payment settles, firing ORDER_CONFIRMED', async () => {
    await addToCart(20000, 1);
    const order = await service.checkout(customer, { deliveryAddress: address });
    notification.calls.length = 0;

    const confirmed = await service.confirmPaid(order.id, 'payment-service');
    expect(confirmed.status).toBe(OrderStatus.CONFIRMED);
    expect(notification.calls.map((c) => c.event)).toEqual(['ORDER_CONFIRMED']);
  });

  it('is a no-op when confirming a payment for an order already past CREATED (idempotent)', async () => {
    await addToCart(20000, 1);
    const order = await service.checkout(customer, { deliveryAddress: address });
    await service.confirmPaid(order.id, 'payment-service'); // CREATED→CONFIRMED
    notification.calls.length = 0;

    const again = await service.confirmPaid(order.id, 'payment-service');
    expect(again.status).toBe(OrderStatus.CONFIRMED);
    expect(notification.calls).toHaveLength(0);
  });

  it('rejects checkout with an empty cart', async () => {
    await expect(service.checkout(customer, { deliveryAddress: address })).rejects.toBeInstanceOf(
      EmptyCartError,
    );
  });

  it('ignores a client-supplied price — the catalog price wins', async () => {
    const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
    await cart.upsert(customer, p.id, 1);
    p.basePrice = 25000; // catalog raised the price after the item was carted
    const order = await service.checkout(customer, { deliveryAddress: address });
    expect(order.items[0].unitPrice).toBe(25000);
    expect(order.total).toBe(30000);
  });

  it('fails checkout when a carted product became unavailable', async () => {
    const p = catalog.seed({ id: randomUUID() });
    await cart.upsert(customer, p.id, 1);
    p.active = false;
    await expect(service.checkout(customer, { deliveryAddress: address })).rejects.toBeInstanceOf(
      ProductUnavailableError,
    );
  });

  // Owner, 2026-12-29: a franchise owner's own product is sold at their depot and nowhere else.
  it('sells a product of one depot there, and refuses it when another depot would serve the order', async () => {
    const productId = await addToCart(20000, 1);
    const placed = await service.checkout(customer, { deliveryAddress: address });
    catalog.soldOnlyAt.set(productId, placed.depotId!);
    await cart.upsert(customer, productId, 1);
    await expect(service.checkout(customer, { deliveryAddress: address })).resolves.toMatchObject({
      depotId: placed.depotId,
    });
    // Ordering it again brings it back, because it is the same depot's.
    expect((await service.repeat(customer, placed.id)).items.map((i) => i.productId)).toEqual([productId]);

    catalog.soldOnlyAt.set(productId, randomUUID());
    await expect(service.checkout(customer, { deliveryAddress: address })).rejects.toBeInstanceOf(
      ProductUnavailableError,
    );
    await cart.clear(customer);
    expect((await service.repeat(customer, placed.id)).items).toHaveLength(0);
  });

  it('fails closed when the catalog is unreachable at checkout', async () => {
    const p = catalog.seed({ id: randomUUID() });
    await cart.upsert(customer, p.id, 1);
    catalog.throwOnGet = true;
    await expect(service.checkout(customer, { deliveryAddress: address })).rejects.toBeInstanceOf(
      CatalogUnavailableError,
    );
  });

  it('cancels an order before a driver is assigned but not after (BR-006)', async () => {
    await addToCart(20000, 1);
    const order = await service.checkout(customer, { deliveryAddress: address });

    const cancelled = await service.cancel(customer, order.id, 'changed mind');
    expect(cancelled.status).toBe(OrderStatus.CANCELLED);

    await addToCart(20000, 1);
    const order2 = await service.checkout(customer, { deliveryAddress: address });
    await service.updateStatus(order2.id, OrderStatus.CONFIRMED, 'staff');
    await service.updateStatus(order2.id, OrderStatus.PREPARING, 'staff');
    await service.updateStatus(order2.id, OrderStatus.DRIVER_ASSIGNED, 'staff');
    await expect(service.cancel(customer, order2.id)).rejects.toBeInstanceOf(
      OrderNotCancellableError,
    );
  });

  /*
   * K2.4 — the cancel window REOPENS after a reschedule. A failed attempt sends the order
   * back to PREPARING so dispatch can hand it to another courier, and BR-006 reads the
   * status alone: an order whose goods already left the depot, rode around and came back
   * becomes customer-cancellable again, and cancelling releases stock that has physically
   * moved. The right of cancellation ends when the goods leave, not when a status happens
   * to read PREPARING again.
   */
  it('does not reopen the cancel window after an order has already been dispatched (K2.4)', async () => {
    await addToCart(20000, 1);
    const order = await service.checkout(customer, { deliveryAddress: address });
    await service.updateStatus(order.id, OrderStatus.CONFIRMED, 'staff');
    await service.updateStatus(order.id, OrderStatus.PREPARING, 'staff');
    await service.updateStatus(order.id, OrderStatus.DRIVER_ASSIGNED, 'staff');
    await service.updateStatus(order.id, OrderStatus.PICKED_UP, 'staff');
    await service.updateStatus(order.id, OrderStatus.ON_DELIVERY, 'staff');
    // The attempt failed; the delivery service hands the order back to the queue.
    await service.updateStatus(order.id, OrderStatus.PREPARING, 'staff');

    await expect(service.cancel(customer, order.id)).rejects.toBeInstanceOf(
      OrderNotCancellableError,
    );
  });

  /*
   * O6 — a new order reached nobody at the depot.
   *
   * The only emission when an order is created is the CUSTOMER's "we have your order".
   * There was no ops event for it at all, the ops feed has no depot column to filter by,
   * and depot staff could not open that feed anyway — while the ops settings screen has
   * shown them a "Pesanan baru masuk (depot)" toggle, defaulted ON, the whole time. A
   * promise in the UI with nothing behind it.
   */
  describe('O6 · the depot hears about its own new order', () => {
    it('emits a depot-addressed event on checkout, carrying the depot', async () => {
      await addToCart(20000, 2);
      const order = await service.checkout(customer, { deliveryAddress: address });

      const ops = notification.calls.filter((c) => c.event === 'DEPOT_ORDER_INCOMING');
      expect(ops).toHaveLength(1);
      expect(ops[0].depotId).toBe(order.depotId);
      expect(ops[0].vars.orderNumber).toBe(order.orderNumber);
      // Addressed to a depot, not to a person: no customer id rides with it, or crm would
      // push the depot's alert to the buyer's phone.
      expect(ops[0].customerId).toBeNull();
    });

    // ORD-04. placeScheduled called neither this nor anything for the depot: a subscription
    // delivery landed on a depot with nobody told, while every other creation path rang it.
    it('tells the depot about a subscription delivery, once, without a customer id', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const order = await service.placeScheduled(
        customer,
        [{ productId: product.id, quantity: 1 }],
        address,
        `sub:${randomUUID()}:2026-09-01T00:00:00.000Z`,
        randomUUID(),
      );
      const ops = notification.calls.filter((c) => c.event === 'DEPOT_ORDER_INCOMING');
      expect(ops).toHaveLength(1);
      expect(ops[0].depotId).toBe(order.depotId);
      expect(ops[0].customerId).toBeNull();
    });

    it('does not tell the depot again when a sweep replays the same delivery', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const lines = [{ productId: product.id, quantity: 1 }];
      const key = `sub:${randomUUID()}:2026-09-01T00:00:00.000Z`;
      await service.placeScheduled(customer, lines, address, key);
      await service.placeScheduled(customer, lines, address, key);
      expect(notification.calls.filter((c) => c.event === 'DEPOT_ORDER_INCOMING')).toHaveLength(1);
    });

    // The customer's own cancel is silent to them, which left the depot preparing an order
    // that no longer existed.
    it('tells the depot — not the buyer — when the customer cancels', async () => {
      await addToCart(20000, 2);
      const order = await service.checkout(customer, { deliveryAddress: address });
      notification.calls.length = 0;

      await service.cancel(customer, order.id, 'ganti hari');

      const ops = notification.calls.filter((c) => c.event === 'DEPOT_ORDER_CANCELLED');
      expect(ops).toHaveLength(1);
      expect(ops[0].depotId).toBe(order.depotId);
      expect(ops[0].customerId).toBeNull();
      expect(ops[0].vars.orderId).toBe(order.id);
    });

    it('does not tell the depot when STAFF cancel (the customer is told instead)', async () => {
      await addToCart(20000, 2);
      const order = await service.checkout(customer, { deliveryAddress: address });
      notification.calls.length = 0;

      await service.updateStatus(order.id, OrderStatus.CANCELLED, 'staff-1', 'stok habis');

      expect(notification.calls.some((c) => c.event === 'DEPOT_ORDER_CANCELLED')).toBe(false);
    });

    it('still sends the customer their own confirmation', async () => {
      await addToCart(20000, 2);
      await service.checkout(customer, { deliveryAddress: address });
      expect(notification.calls.some((c) => c.event === 'ORDER_RECEIVED')).toBe(true);
    });
  });

  it('reviews a delivered order once, then rejects a second review (spec 7c)', async () => {
    await addToCart(20000, 1);
    const order = await service.checkout(customer, { deliveryAddress: address });

    // Not reviewable while still in flight.
    await expect(
      service.reviewOrder(customer, order.id, { rating: 5, aspects: [] }),
    ).rejects.toBeInstanceOf(OrderNotReviewableError);

    for (const s of [
      OrderStatus.CONFIRMED,
      OrderStatus.PREPARING,
      OrderStatus.DRIVER_ASSIGNED,
      OrderStatus.PICKED_UP,
      OrderStatus.ON_DELIVERY,
      OrderStatus.DELIVERED,
    ]) {
      await service.updateStatus(order.id, s, 'staff');
    }

    const rev = await service.reviewOrder(customer, order.id, {
      rating: 4,
      aspects: ['speed', 'condition'],
      comment: '  mantap  ',
      tipAmount: 2000,
    });
    expect(rev.rating).toBe(4);
    expect(rev.comment).toBe('mantap'); // trimmed
    expect((await service.getForCustomer(customer, order.id)).reviewed).toBe(true);

    await expect(
      service.reviewOrder(customer, order.id, { rating: 3, aspects: [] }),
    ).rejects.toBeInstanceOf(OrderAlreadyReviewedError);
  });

  /*
   * "How was your delivery?" — nothing prompted a rating before: the review screen was reachable
   * only by a customer who opened the order themselves. The sweep asks once, a while after the
   * delivery, and never twice.
   */
  describe('review request sweep', () => {
    const NOW = new Date('2026-09-28T10:00:00.000Z');
    const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

    /** A delivered order whose delivery landed `deliveredMinutesAgo` before NOW. */
    const delivered = async (deliveredMinutesAgo: number) => {
      await addToCart(20000, 1);
      const o = await service.checkout(customer, { deliveryAddress: address });
      for (const s of [
        OrderStatus.CONFIRMED,
        OrderStatus.PREPARING,
        OrderStatus.DRIVER_ASSIGNED,
        OrderStatus.PICKED_UP,
        OrderStatus.ON_DELIVERY,
        OrderStatus.DELIVERED,
      ]) {
        await service.updateStatus(o.id, s, 'staff');
      }
      orders.rows.find((r) => r.id === o.id)!.statusChangedAt = minutesAgo(deliveredMinutesAgo);
      notification.calls.length = 0;
      return o;
    };
    const reviewEvents = () => notification.calls.filter((c) => c.event === 'REVIEW_REQUEST');

    it('asks a customer to rate a delivery once it has settled, addressed to the order', async () => {
      const o = await delivered(45); // default delay is 30 minutes
      await expect(service.requestReviews(NOW)).resolves.toEqual({
        asked: 1,
        skipped: 0,
        failed: 0,
        ok: true,
      });
      expect(reviewEvents()).toHaveLength(1);
      expect(reviewEvents()[0]).toMatchObject({
        event: 'REVIEW_REQUEST',
        customerId: o.customerId,
        vars: { orderNumber: o.orderNumber, orderId: o.id },
      });
    });

    it('waits until the delivery has had time to settle', async () => {
      await delivered(10);
      await expect(service.requestReviews(NOW)).resolves.toMatchObject({ asked: 0 });
      expect(reviewEvents()).toHaveLength(0);
    });

    it('does not chase a delivery from days ago — that reads as spam', async () => {
      await delivered(4 * 24 * 60); // default window is 72 hours
      await expect(service.requestReviews(NOW)).resolves.toMatchObject({ asked: 0 });
      expect(reviewEvents()).toHaveLength(0);
    });

    it('asks each order once, however many rounds run', async () => {
      await delivered(45);
      await service.requestReviews(NOW);
      await service.requestReviews(NOW);
      await service.requestReviews(new Date(NOW.getTime() + 10 * 60_000));
      expect(reviewEvents()).toHaveLength(1);
    });

    it('does not ask about an order that has already been rated', async () => {
      const o = await delivered(45);
      await service.reviewOrder(customer, o.id, { rating: 5, aspects: [] });
      notification.calls.length = 0;
      await expect(service.requestReviews(NOW)).resolves.toMatchObject({ asked: 0 });
      expect(reviewEvents()).toHaveLength(0);
    });

    it('does not ask about an order that has not arrived', async () => {
      await addToCart(20000, 1);
      await service.checkout(customer, { deliveryAddress: address });
      notification.calls.length = 0;
      await expect(
        service.requestReviews(new Date(Date.now() + 3 * 60 * 60_000)),
      ).resolves.toMatchObject({
        asked: 0,
      });
    });

    // Claim-then-send: a round that dies between the two loses one nudge; send-then-claim would
    // send it again next round. A missing prompt is invisible, a duplicate one is spam.
    it('claims the order before sending, so a failed send is not retried into a duplicate', async () => {
      const o = await delivered(45);
      notification.notify = async () => {
        throw new Error('sms gateway down');
      };
      await expect(service.requestReviews(NOW)).resolves.toEqual({
        asked: 0,
        skipped: 0,
        failed: 1,
        ok: false,
      });
      expect(orders.reviewRequestedAt.has(o.id)).toBe(true);
      // The next round finds it already claimed and asks nobody.
      await expect(service.requestReviews(NOW)).resolves.toMatchObject({ asked: 0, failed: 0 });
    });

    // The port says whether the message actually went (D9): a refusal is not a silent success.
    it('counts a message the notifier declined as failed, not asked', async () => {
      await delivered(45);
      notification.notify = async () => false;
      await expect(service.requestReviews(NOW)).resolves.toEqual({
        asked: 0,
        skipped: 0,
        failed: 1,
        ok: false,
      });
    });

    it('skips an order another round has just claimed', async () => {
      const o = await delivered(45);
      await orders.claimReviewRequest(o.id, NOW);
      // Simulate the race: the target list was read before the other round claimed it.
      const original = orders.findReviewRequestTargets.bind(orders);
      orders.findReviewRequestTargets = async (a, b, c) => {
        orders.reviewRequestedAt.delete(o.id);
        const found = await original(a, b, c);
        await orders.claimReviewRequest(o.id, NOW);
        return found;
      };
      await expect(service.requestReviews(NOW)).resolves.toEqual({
        asked: 0,
        skipped: 1,
        failed: 0,
        ok: true,
      });
      expect(reviewEvents()).toHaveLength(0);
    });

    it('is ok, and quiet, when nobody is due', async () => {
      await expect(service.requestReviews(NOW)).resolves.toEqual({
        asked: 0,
        skipped: 0,
        failed: 0,
        ok: true,
      });
    });

    it.each([
      ['NaN', Number.NaN, 200],
      ['Infinity', Number.POSITIVE_INFINITY, 200],
      ['zero', 0, 1],
      ['negative', -5, 1],
      ['a fraction', 7.9, 7],
      ['above the ceiling', 100_000, 500],
    ])('bounds a %s limit before it reaches the database', async (_label, given, expected) => {
      const spy = jest.spyOn(orders, 'findReviewRequestTargets');
      await service.requestReviews(NOW, given);
      expect(spy.mock.calls[0]?.[2]).toBe(expected);
      spy.mockRestore();
    });
  });

  it('averages ratings over a batch of orders, null when none reviewed (design 4c)', async () => {
    const deliver = async (rating: number): Promise<string> => {
      await addToCart(20000, 1);
      const o = await service.checkout(customer, { deliveryAddress: address });
      for (const s of [
        OrderStatus.CONFIRMED,
        OrderStatus.PREPARING,
        OrderStatus.DRIVER_ASSIGNED,
        OrderStatus.PICKED_UP,
        OrderStatus.ON_DELIVERY,
        OrderStatus.DELIVERED,
      ]) {
        await service.updateStatus(o.id, s, 'staff');
      }
      await service.reviewOrder(customer, o.id, { rating, aspects: [] });
      return o.id;
    };
    const a = await deliver(5);
    const b = await deliver(4);

    expect(await service.ratingSummary([a, b])).toEqual({ average: 4.5, count: 2 });
    expect(await service.ratingSummary([])).toEqual({ average: null, count: 0 });
    expect(await service.ratingSummary([randomUUID()])).toEqual({ average: null, count: 0 });
  });

  it('reminds only customers whose last order is older than the window (spec 5h)', async () => {
    await addToCart(20000, 1);
    const order = await service.checkout(customer, { deliveryAddress: address });
    notification.calls.length = 0;

    // A "now" 30 days after the order, with a 14-day window → the order is stale.
    const future = new Date(order.createdAt.getTime() + 30 * 24 * 60 * 60 * 1000);
    const res = await service.remindStaleCustomers(future, 14);
    expect(res).toEqual({ reminded: 1, failed: 0, ok: true });
    expect(notification.calls.map((c) => c.event)).toContain('REORDER_REMINDER');

    // Within the window → no reminder.
    notification.calls.length = 0;
    const soon = new Date(order.createdAt.getTime() + 24 * 60 * 60 * 1000);
    expect((await service.remindStaleCustomers(soon, 14)).reminded).toBe(0);
  });

  // ORD-03: `notify` is fail-open and ANSWERS false when the message did not go; the sweep
  // chained `.then(() => true)` onto it, so a reminder that never left counted as sent.
  it('ORD-03: a reminder the notifier reports as not sent is a failure, not a success', async () => {
    await addToCart(20000, 1);
    const order = await service.checkout(customer, { deliveryAddress: address });
    jest.spyOn(notification, 'notify').mockResolvedValue(false);

    const future = new Date(order.createdAt.getTime() + 30 * 24 * 60 * 60 * 1000);
    expect(await service.remindStaleCustomers(future, 14)).toEqual({
      reminded: 0,
      failed: 1,
      ok: false,
    });
  });

  // Audit S-2 / S-22, and the Q-17 baseline row for checkout. Seven upstream calls used to
  // be waited out one after another. The pairs below need nothing from each other, so the
  // assertion is on OVERLAP — a peak of one would mean somebody re-sequenced them.
  it('prices and reseller status are fetched together', async () => {
    let inFlight = 0;
    let peak = 0;
    const overlap = (target: Record<string, unknown>, key: string): void => {
      const original = (target[key] as (...args: unknown[]) => Promise<unknown>).bind(target);
      target[key] = async (...args: unknown[]) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        try {
          // One real tick, so a sequential implementation cannot look concurrent.
          await new Promise((resolve) => setTimeout(resolve, 1));
          return await original(...args);
        } finally {
          inFlight -= 1;
        }
      };
    };
    for (const [target, key] of [
      [pricing, 'getPrices'],
      [catalog, 'getProduct'],
      [resellerDiscount, 'get'],
      [membership, 'getDiscountRate'],
      [promo, 'quote'],
    ] as unknown as [Record<string, unknown>, string][]) {
      overlap(target, key);
    }

    await addToCart(20000, 3);
    promo.quoteDiscount = 6000;
    await service.checkout(
      customer,
      { deliveryAddress: address, voucherCode: 'hemat10' },
      'Bearer tok',
    );

    expect(peak).toBeGreaterThanOrEqual(2);
  });

  // The membership rate is documented fail-open, and running it alongside the voucher quote
  // must not change that: a broken adapter reads as a 0% tier, not a failed checkout.
  it('prices at zero membership discount when the tier lookup throws', async () => {
    await addToCart(20000, 2);
    jest.spyOn(membership, 'getDiscountRate').mockRejectedValue(new Error('loyalty down'));
    const order = await service.checkout(customer, { deliveryAddress: address }, 'Bearer tok');
    expect(order.discount).toBe(0);
  });

  it('applies a valid voucher discount and records the redemption', async () => {
    await addToCart(20000, 3); // subtotal 60000
    promo.quoteDiscount = 6000;
    const order = await service.checkout(
      customer,
      { deliveryAddress: address, voucherCode: 'hemat10' },
      'Bearer tok',
    );
    expect(order.discount).toBe(6000);
    expect(order.total).toBe(60000 + 5000 * 3 - 6000);
    expect(promo.redeemCalls).toHaveLength(1);
    expect(promo.redeemCalls[0]).toMatchObject({ code: 'HEMAT10', orderId: order.id });
  });

  it('rejects checkout (fail-closed) when a supplied voucher is invalid', async () => {
    await addToCart(20000, 1);
    promo.rejectQuote = true;
    await expect(
      service.checkout(customer, { deliveryAddress: address, voucherCode: 'BADCODE' }),
    ).rejects.toBeInstanceOf(VoucherRejectedError);
  });

  it('does not touch the promo-service when no voucher is supplied', async () => {
    await addToCart(20000, 1);
    const order = await service.checkout(customer, { deliveryAddress: address });
    expect(order.discount).toBe(0);
    expect(promo.redeemCalls).toHaveLength(0);
  });

  it('applies the membership tier discount on the subtotal (FR-032)', async () => {
    await addToCart(20000, 3); // subtotal 60000
    membership.rate = 0.05; // SILVER
    const order = await service.checkout(customer, { deliveryAddress: address }, 'Bearer tok');
    expect(order.discount).toBe(3000);
    expect(order.total).toBe(60000 + 5000 * 3 - 3000);
  });

  it('asks loyalty for the rate of the depot that fulfils the order', async () => {
    await addToCart(20000, 3);
    const order = await service.checkout(customer, { deliveryAddress: address }, 'Bearer tok');
    expect(membership.calls).toEqual([{ authorization: 'Bearer tok', depotId: order.depotId }]);
  });

  it('stacks the membership discount with a voucher, capped at the subtotal', async () => {
    await addToCart(20000, 3); // subtotal 60000
    membership.rate = 0.05; // 3000
    promo.quoteDiscount = 6000;
    const order = await service.checkout(
      customer,
      { deliveryAddress: address, voucherCode: 'hemat10' },
      'Bearer tok',
    );
    expect(order.discount).toBe(9000); // 3000 + 6000
    expect(order.total).toBe(60000 + 5000 * 3 - 9000);
  });

  it('caps the value discount at the subtotal, never touching the delivery fee (M5-18)', async () => {
    await addToCart(20000, 3); // subtotal 60000, fee 15000
    membership.rate = 0.5; // 30000
    promo.quoteDiscount = 50000; // FIXED voucher; 30000 + 50000 would overshoot
    const order = await service.checkout(
      customer,
      { deliveryAddress: address, voucherCode: 'besar' },
      'Bearer tok',
    );
    expect(order.discount).toBe(60000); // capped at subtotal, fee untouched
    expect(order.total).toBe(5000 * 3); // customer still pays the full delivery fee
  });

  it('lets FREE_SHIPPING waive the whole fee even when it exceeds the subtotal (M5-18)', async () => {
    await addToCart(1000, 3); // subtotal 3000, fee 15000
    promo.quoteDiscount = 15000;
    promo.quoteDiscountType = 'FREE_SHIPPING';
    const order = await service.checkout(
      customer,
      { deliveryAddress: address, voucherCode: 'gratisongkir' },
      'Bearer tok',
    );
    expect(order.discount).toBe(15000); // whole fee waived, not clipped to subtotal
    expect(order.total).toBe(3000);
  });

  it('caps FREE_SHIPPING at the delivery fee and stacks it with a value discount (M5-18)', async () => {
    await addToCart(20000, 3); // subtotal 60000, fee 15000
    membership.rate = 0.05; // 3000
    promo.quoteDiscount = 99000; // over-generous FREE_SHIPPING quote
    promo.quoteDiscountType = 'FREE_SHIPPING';
    const order = await service.checkout(
      customer,
      { deliveryAddress: address, voucherCode: 'gratisongkir' },
      'Bearer tok',
    );
    expect(order.discount).toBe(3000 + 15000);
    expect(order.total).toBe(60000 + 15000 - 18000);
  });

  it('fails open on membership discount — no discount when loyalty is unavailable', async () => {
    await addToCart(20000, 3);
    membership.rate = 0; // adapter returns 0 on any error
    const order = await service.checkout(customer, { deliveryAddress: address }, 'Bearer tok');
    expect(order.discount).toBe(0);
  });

  /*
   * A9 at checkout. Same rule as the counter, same reason: an agen enrolled at depot A used
   * to draw their agen price ordering from depot B, franchises included.
   */
  it('refuses reseller pricing when the agen belongs to a different depot', async () => {
    await addToCart(20000, 1);
    resellerDiscount.result = {
      active: true,
      discountPct: 10,
      flatGallonPriceIdr: 0,
      homeDepotId: 'depot-somewhere-else',
    };
    membership.rate = 0;
    const order = await service.checkout(customer, { deliveryAddress: address }, 'Bearer tok');
    expect(order.discount).toBe(0);
  });

  it('applies reseller percent discount and skips membership + voucher', async () => {
    await addToCart(20000, 1); // subtotal 20000
    resellerDiscount.result = {
      active: true,
      discountPct: 10,
      flatGallonPriceIdr: 0,
      homeDepotId: 'depot-home',
    };
    membership.rate = 0.05; // must be ignored
    const order = await service.checkout(customer, { deliveryAddress: address }, 'Bearer tok');
    expect(order.discount).toBe(2000); // 10% of 20000, membership 5% ignored
    expect(promo.quoteCalls).toHaveLength(0);
    expect(promo.redeemCalls).toHaveLength(0);
  });

  describe('wholesale band pricing (design 16b)', () => {
    const routed = { ...address, latitude: -6.91, longitude: 107.61 };
    const nearDepot = {
      id: 'depot-near',
      lat: -6.9,
      lng: 107.6,
      serviceRadiusKm: 10,
      deliveryFee: 0,
      minOrderAmount: null,
    };

    it('charges the band price once the quantity reaches the threshold', async () => {
      depots.depots = [nearDepot];
      const productId = await addToCart(22000, 10);
      pricing.setTier('depot-near', productId, 10, 5500);
      const order = await service.checkout(customer, { deliveryAddress: routed });
      expect(order.items[0]?.unitPrice).toBe(5500);
      expect(order.subtotal).toBe(55000);
    });

    it('leaves an order below the threshold at the normal price', async () => {
      depots.depots = [nearDepot];
      const productId = await addToCart(22000, 9);
      pricing.setTier('depot-near', productId, 10, 5500);
      const order = await service.checkout(customer, { deliveryAddress: routed });
      expect(order.items[0]?.unitPrice).toBe(22000);
    });

    it('outranks the depot override for that line', async () => {
      depots.depots = [nearDepot];
      const productId = await addToCart(22000, 10);
      pricing.setPrice('depot-near', productId, 19000);
      pricing.setTier('depot-near', productId, 10, 5500);
      const order = await service.checkout(customer, { deliveryAddress: routed });
      expect(order.items[0]?.unitPrice).toBe(5500);
    });

    it('does not stack the reseller percent on a band-priced line', async () => {
      depots.depots = [nearDepot];
      const productId = await addToCart(22000, 10);
      pricing.setTier('depot-near', productId, 10, 5500);
      resellerDiscount.result = {
        active: true,
        discountPct: 10,
        flatGallonPriceIdr: 0,
        homeDepotId: 'depot-home',
      };
      const order = await service.checkout(customer, { deliveryAddress: routed }, 'Bearer tok');
      expect(order.subtotal).toBe(55000);
      expect(order.discount).toBe(0);
    });
  });

  // Depot SOP §5: an agen pays a flat Rp5.000 per galon, whatever the galon lists at.
  describe('flat reseller galon price', () => {
    it('discounts each galon line down to the flat price', async () => {
      await addToCart(8000, 3); // 3 × Rp8.000 = 24.000 listed
      resellerDiscount.result = {
        active: true,
        discountPct: 0,
        flatGallonPriceIdr: 5000,
        homeDepotId: 'depot-home',
      };
      membership.rate = 0.05; // must be ignored — reseller pricing replaces it
      const order = await service.checkout(customer, { deliveryAddress: address }, 'Bearer tok');
      expect(order.subtotal).toBe(24000);
      expect(order.discount).toBe(9000); // (8000 − 5000) × 3
    });

    // Without `flatGallonPriceIdr` in the isReseller test, this reseller falls through to
    // the membership+voucher path and is never charged the agen price at all.
    it('is a reseller even with no discount percent at all', async () => {
      await addToCart(8000, 1);
      resellerDiscount.result = {
        active: true,
        discountPct: 0,
        flatGallonPriceIdr: 5000,
        homeDepotId: 'depot-home',
      };
      membership.rate = 0.05;
      const order = await service.checkout(customer, { deliveryAddress: address }, 'Bearer tok');
      expect(order.discount).toBe(3000); // flat price, not 5% membership (400)
      expect(promo.quoteCalls).toHaveLength(0);
    });

    it('wins over the percentage when both are set', async () => {
      await addToCart(8000, 1);
      resellerDiscount.result = {
        active: true,
        discountPct: 10,
        flatGallonPriceIdr: 5000,
        homeDepotId: 'depot-home',
      };
      const order = await service.checkout(customer, { deliveryAddress: address }, 'Bearer tok');
      expect(order.discount).toBe(3000); // not 800
    });

    it('never marks a line up that already sits below the flat price', async () => {
      await addToCart(4000, 2);
      resellerDiscount.result = {
        active: true,
        discountPct: 0,
        flatGallonPriceIdr: 5000,
        homeDepotId: 'depot-home',
      };
      const order = await service.checkout(customer, { deliveryAddress: address }, 'Bearer tok');
      expect(order.discount).toBe(0);
    });

    it('leaves non-galon lines at list price', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 8000, isGallon: false });
      await cartService.setItem(customer, p.id, 2, false);
      resellerDiscount.result = {
        active: true,
        discountPct: 0,
        flatGallonPriceIdr: 5000,
        homeDepotId: 'depot-home',
      };
      const order = await service.checkout(customer, { deliveryAddress: address }, 'Bearer tok');
      expect(order.discount).toBe(0);
    });

    it('skips a band-priced galon line — it is already at the bulk price', async () => {
      depots.depots = [
        {
          id: 'depot-near',
          lat: -6.9,
          lng: 107.6,
          serviceRadiusKm: 10,
          deliveryFee: 0,
          minOrderAmount: null,
        },
      ];
      const productId = await addToCart(8000, 10);
      pricing.setTier('depot-near', productId, 10, 5500);
      resellerDiscount.result = {
        active: true,
        discountPct: 0,
        flatGallonPriceIdr: 5000,
        homeDepotId: 'depot-home',
      };
      const order = await service.checkout(
        customer,
        { deliveryAddress: { ...address, latitude: -6.91, longitude: 107.61 } },
        'Bearer tok',
      );
      expect(order.subtotal).toBe(55000);
      expect(order.discount).toBe(0);
    });
  });

  it('rejects a voucher for an active reseller', async () => {
    await addToCart(20000, 1);
    resellerDiscount.result = {
      active: true,
      discountPct: 10,
      flatGallonPriceIdr: 0,
      homeDepotId: 'depot-home',
    };
    await expect(
      service.checkout(
        customer,
        { deliveryAddress: address, voucherCode: 'hemat10' },
        'Bearer tok',
      ),
    ).rejects.toBeInstanceOf(ResellerVoucherNotAllowedError);
  });

  it('uses normal membership pricing when not a reseller', async () => {
    await addToCart(20000, 1);
    resellerDiscount.result = null;
    membership.rate = 0.05;
    const order = await service.checkout(customer, { deliveryAddress: address }, 'Bearer tok');
    expect(order.discount).toBe(1000); // 5% of 20000
  });

  it('ignores a deactivated reseller and falls back to normal pricing', async () => {
    await addToCart(20000, 1);
    resellerDiscount.result = {
      active: false,
      discountPct: 10,
      flatGallonPriceIdr: 0,
      homeDepotId: 'depot-home',
    };
    membership.rate = 0.05;
    const order = await service.checkout(customer, { deliveryAddress: address }, 'Bearer tok');
    expect(order.discount).toBe(1000); // reseller gated off; membership applies instead
  });

  it('falls back to normal pricing when reseller lookup fails open (null)', async () => {
    await addToCart(20000, 1);
    resellerDiscount.result = null;
    promo.quoteDiscount = 500;
    const order = await service.checkout(
      customer,
      { deliveryAddress: address, voucherCode: 'hemat10' },
      'Bearer tok',
    );
    expect(order.discount).toBe(500); // voucher path still available
  });

  it('awards loyalty points once, only when the order completes (BR-013)', async () => {
    await addToCart(20000, 3); // subtotal 60000
    const order = await service.checkout(customer, { deliveryAddress: address });
    const flow = [
      OrderStatus.CONFIRMED,
      OrderStatus.PREPARING,
      OrderStatus.DRIVER_ASSIGNED,
      OrderStatus.PICKED_UP,
      OrderStatus.ON_DELIVERY,
      OrderStatus.DELIVERED,
    ];
    for (const s of flow) {
      await service.updateStatus(order.id, s, 'staff', undefined, 'Bearer tok');
    }
    expect(loyalty.calls).toHaveLength(0); // nothing awarded before completion

    expect(referral.calls).toHaveLength(0); // nothing qualified before completion

    expect(recommendation.calls).toHaveLength(0); // nothing recorded before completion
    expect(forecast.calls).toHaveLength(0); // forecast also idle before completion

    await service.updateStatus(order.id, OrderStatus.COMPLETED, 'staff', undefined, 'Bearer tok');
    expect(loyalty.calls).toHaveLength(1);
    expect(loyalty.calls[0]).toMatchObject({
      customerId: customer,
      orderId: order.id,
      subtotal: 60000,
      depotId: order.depotId,
      authorization: 'Bearer tok',
    });
    // FR-092: completion also qualifies any pending referral for this customer.
    expect(referral.calls).toHaveLength(1);
    expect(referral.calls[0]).toMatchObject({
      customerId: customer,
      orderId: order.id,
      authorization: 'Bearer tok',
    });
    // Completion also pushes the order into the recommendation-service read model.
    expect(recommendation.calls).toHaveLength(1);
    expect(recommendation.calls[0].orderId).toBe(order.id);
    expect(recommendation.calls[0].customerId).toBe(customer);
    expect(recommendation.calls[0].items).toEqual(
      order.items.map((i) => ({
        productId: i.productId,
        productName: i.productName,
        sku: i.sku,
        unit: i.unit,
      })),
    );
    // Completion also feeds forecast-service (with per-item quantity for demand history).
    expect(forecast.calls).toHaveLength(1);
    expect(forecast.calls[0].orderId).toBe(order.id);
    expect(forecast.calls[0].customerId).toBe(customer);
    expect(forecast.calls[0].total).toBe(order.total);
    expect(forecast.calls[0].items).toEqual(
      order.items.map((i) => ({
        productId: i.productId,
        productName: i.productName,
        sku: i.sku,
        unit: i.unit,
        quantity: i.quantity,
      })),
    );
    /*
     * FR-093/094 — and B6 moved two of these, in opposite directions.
     *
     * ORDER_DRIVER_ASSIGNED is new. It was filed under "intermediate state, silent", which
     * it is not to the customer: it is the exact moment BR-006 ends their own right to
     * cancel. The button stopped being there and nothing said why.
     *
     * ORDER_COMPLETED is gone from this sequence, and its absence is the point. Proof of
     * delivery marches DELIVERED then COMPLETED in one loop, so the customer was getting
     * THREE messages at the door — "sudah sampai", "selesai, poin sudah ditambahkan", and
     * POINTS_EARNED with the actual number. Two were about points and only one knew how
     * many. DELIVERED is the news, POINTS_EARNED is the number; the middle one was neither.
     *
     * COMPLETED reached any other way still speaks — see order-status.spec.
     */
    // O6 added a message addressed to the DEPOT, not to the door. This assertion is about
    // what the CUSTOMER hears, so it reads the customer-addressed calls — a depot alert
    // landing here would have made "three messages at one door" true again by accident.
    expect(notification.calls.filter((c) => c.customerId !== null).map((c) => c.event)).toEqual([
      'ORDER_RECEIVED',
      'ORDER_CONFIRMED',
      'ORDER_DRIVER_ASSIGNED',
      'ORDER_ON_DELIVERY',
      'ORDER_DELIVERED',
      'POINTS_EARNED',
    ]);
    const confirmed = notification.calls.filter((c) => c.customerId !== null)[1];
    expect(confirmed).toMatchObject({
      phone: order.phone,
      customerId: customer,
      authorization: 'Bearer tok',
    });
    expect(confirmed.vars).toMatchObject({ orderNumber: order.orderNumber });
  });

  it('says nothing about points when loyalty could not report how many were awarded', async () => {
    // The count comes from loyalty (it owns the per-depot earn rate). Unknown means
    // unknown: promising a number this service made up is worse than staying silent.
    loyalty.pointsEarned = null;
    await addToCart(20000, 1);
    const order = await service.checkout(customer, { deliveryAddress: address });
    for (const s of [
      OrderStatus.CONFIRMED,
      OrderStatus.PREPARING,
      OrderStatus.DRIVER_ASSIGNED,
      OrderStatus.PICKED_UP,
      OrderStatus.ON_DELIVERY,
      OrderStatus.DELIVERED,
      OrderStatus.COMPLETED,
    ]) {
      await service.updateStatus(order.id, s, 'staff', undefined, 'Bearer tok');
    }
    expect(loyalty.calls).toHaveLength(1); // the award itself still happened
    expect(notification.calls.map((c) => c.event)).not.toContain('POINTS_EARNED');
  });

  describe('tier-upgrade message', () => {
    const complete = async () => {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address });
      for (const s of [
        OrderStatus.CONFIRMED,
        OrderStatus.PREPARING,
        OrderStatus.DRIVER_ASSIGNED,
        OrderStatus.PICKED_UP,
        OrderStatus.ON_DELIVERY,
        OrderStatus.DELIVERED,
        OrderStatus.COMPLETED,
      ]) {
        await service.updateStatus(order.id, s, 'staff', undefined, 'Bearer tok');
      }
      return order;
    };

    it('tells the customer which tier they moved into, right after the points message', async () => {
      loyalty.tierUpgradedTo = 'SILVER';
      const order = await complete();
      const customerEvents = notification.calls
        .filter((c) => c.customerId !== null)
        .map((c) => c.event);
      expect(customerEvents.slice(-2)).toEqual(['POINTS_EARNED', 'MEMBERSHIP_TIER_UPGRADED']);
      const call = notification.calls.find((c) => c.event === 'MEMBERSHIP_TIER_UPGRADED');
      expect(call).toMatchObject({
        phone: order.phone,
        customerId: customer,
        authorization: 'Bearer tok',
        vars: { name: order.recipientName, tier: 'Silver' },
      });
    });

    it('says nothing when the earn did not move the customer up', async () => {
      loyalty.tierUpgradedTo = null;
      await complete();
      expect(notification.calls.map((c) => c.event)).not.toContain('MEMBERSHIP_TIER_UPGRADED');
    });

    it('never mentions the tier when the award itself is unknown', async () => {
      loyalty.pointsEarned = null;
      loyalty.tierUpgradedTo = 'GOLD';
      await complete();
      expect(notification.calls.map((c) => c.event)).not.toContain('MEMBERSHIP_TIER_UPGRADED');
    });

    it('does not fail the completion when the message cannot be sent', async () => {
      loyalty.tierUpgradedTo = 'GOLD';
      const realNotify = notification.notify.bind(notification);
      notification.notify = async (event, phone, vars, customerId, authorization) => {
        if (event === 'MEMBERSHIP_TIER_UPGRADED') throw new Error('crm down');
        return realNotify(event, phone, vars, customerId, authorization);
      };
      await expect(complete()).resolves.toMatchObject({ id: expect.any(String) });
      expect(notification.calls.map((c) => c.event)).toContain('POINTS_EARNED');
    });
  });

  it('deducts routed-depot stock once, only when a routed order completes (FR-067..074)', async () => {
    depots.depots = [
      {
        id: 'depot-near',
        lat: -6.9,
        lng: 107.6,
        serviceRadiusKm: 10,
        deliveryFee: 5000,
        minOrderAmount: null,
      },
    ];
    const productId = await addToCart(20000, 2);
    const order = await service.checkout(customer, {
      deliveryAddress: { ...address, latitude: -6.91, longitude: 107.61 },
    });
    const flow = [
      OrderStatus.CONFIRMED,
      OrderStatus.PREPARING,
      OrderStatus.DRIVER_ASSIGNED,
      OrderStatus.PICKED_UP,
      OrderStatus.ON_DELIVERY,
      OrderStatus.DELIVERED,
    ];
    for (const s of flow) {
      await service.updateStatus(order.id, s, 'staff', undefined, 'Bearer tok');
    }
    expect(inventory.calls).toHaveLength(0); // nothing consumed before completion

    await service.updateStatus(order.id, OrderStatus.COMPLETED, 'staff', undefined, 'Bearer tok');
    expect(inventory.calls).toHaveLength(1);
    expect(inventory.calls[0]).toMatchObject({
      depotId: 'depot-near',
      orderId: order.id,
      authorization: 'Bearer tok',
    });
    expect(inventory.calls[0].items).toEqual([{ productId, quantity: 2 }]);
  });

  it('deducts stock at the depot the order was routed to, once it completes', async () => {
    await addToCart(20000, 1);
    const order = await service.checkout(customer, { deliveryAddress: address });
    const flow = [
      OrderStatus.CONFIRMED,
      OrderStatus.PREPARING,
      OrderStatus.DRIVER_ASSIGNED,
      OrderStatus.PICKED_UP,
      OrderStatus.ON_DELIVERY,
      OrderStatus.DELIVERED,
      OrderStatus.COMPLETED,
    ];
    for (const s of flow) {
      await service.updateStatus(order.id, s, 'staff', undefined, 'Bearer tok');
    }
    expect(inventory.calls).toHaveLength(1);
    expect(order.depotId).toBe(homeDepot.id);
  });

  const routedCheckout = () => {
    depots.depots = [
      {
        id: 'depot-near',
        lat: -6.9,
        lng: 107.6,
        serviceRadiusKm: 10,
        deliveryFee: 5000,
        minOrderAmount: null,
      },
    ];
    return service.checkout(
      customer,
      { deliveryAddress: { ...address, latitude: -6.91, longitude: 107.61 } },
      'Bearer tok',
    );
  };

  it('reserves routed-depot stock at checkout (oversell prevention)', async () => {
    const productId = await addToCart(20000, 2);
    const order = await routedCheckout();
    expect(inventory.reserveCalls).toHaveLength(1);
    expect(inventory.reserveCalls[0]).toMatchObject({
      depotId: 'depot-near',
      orderId: order.id, // reservation is keyed by the pre-generated order id
      authorization: 'Bearer tok',
    });
    expect(inventory.reserveCalls[0].items).toEqual([{ productId, quantity: 2 }]);
  });

  describe('reserveThenCreate stock reservation', () => {
    it('sums quantity across two items that share a productId (promo free-unit row)', async () => {
      // The promo auto-apply merge (Task 2, `applyPromoQuote`) is not wired into checkout()
      // yet — that is Task 4. Once it is, a BUY_X_GET_Y match turns one cart line into two
      // CreateOrderItemData rows for the same product: a paid row and a zero-price free
      // row. `cartService`/`upsert` dedupe by productId, so there is no way to reach that
      // shape through the normal add-to-cart path yet; pushing a second row straight onto
      // the fake cart's `rows` reproduces the exact two-rows-one-product shape
      // `reserveThenCreate` must already handle correctly, without waiting on that wiring.
      const productId = await addToCart(20000, 2); // paid row: 2 units
      cart.rows.push({
        id: randomUUID(),
        customerId: customer,
        productId,
        quantity: 1, // free row: 1 more unit of the same product
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      await service.checkout(customer, { deliveryAddress: address });

      expect(inventory.reserveCalls).toHaveLength(1);
      // One reserved line for the product, holding the SUMMED quantity (2 + 1) — not two
      // separate lines that would double-reserve the same physical stock.
      expect(inventory.reserveCalls[0].items).toEqual([{ productId, quantity: 3 }]);
    });
  });

  // An order with no depot is invisible to every depot queue and reserves no stock,
  // so checkout refuses one instead of placing it. These four cases are that contract.
  describe('an order always gets a depot', () => {
    // Owner decision 2026-11-20: the pin decides the depot, so no pin means no order. A
    // depot picked from a list priced the order at whichever depot the customer liked.
    it('refuses an unpinned address before reading the directory or the cart', async () => {
      await addToCart(20000, 1);
      depots.depots = null as never; // would be DepotUnavailableError if it were read
      await expect(
        service.checkout(customer, { deliveryAddress: unpinnedAddress }),
      ).rejects.toBeInstanceOf(PinRequiredError);
      expect(orders.rows).toHaveLength(0);
      expect(inventory.reserveCalls).toHaveLength(0);
      expect(await cart.findByCustomer(customer)).toHaveLength(1); // cart untouched
    });

    // Legacy rows: orders placed back when checkout failed open. HQ has to be able to
    // find them (they match no depot filter) and route them by hand.
    describe('the HQ tray for orders that never reached a depot', () => {
      const unroute = async (): Promise<string> => {
        await addToCart(20000, 1);
        const order = await service.checkout(customer, { deliveryAddress: address });
        orders.rows.find((r) => r.id === order.id)!.depotId = null;
        return order.id;
      };

      it('lists only unrouted orders, ignoring any depot filter', async () => {
        const id = await unroute();
        await addToCart(20000, 1);
        await service.checkout(customer, { deliveryAddress: address }); // routed

        const tray = await service.listAll({ unrouted: true, depotIds: [homeDepot.id] });
        expect(tray.items.map((o) => o.id)).toEqual([id]);
      });

      it('releases no stock when cancelling one — none was ever held', async () => {
        const id = await unroute();
        await service.cancel(customer, id, 'changed mind', 'Bearer tok');
        expect(inventory.releaseCalls).toHaveLength(0);
      });

      it('assigns a depot, after which the order leaves the tray', async () => {
        const id = await unroute();
        const assigned = await service.assignDepot(id, homeDepot.id);
        expect(assigned.depotId).toBe(homeDepot.id);
        expect((await service.listAll({ unrouted: true })).items).toHaveLength(0);
      });

      /*
       * Plan 2 minors: `assignDepot` and `releaseStock` both route through `stockLinesFor`,
       * but unlike reserveThenCreate / void-restock / reroute / consume they had no test
       * pinning that for a BOGO-matched (two-rows-per-product) order — a raw `.map()` would
       * send inventory two lines for one product and trip its unique-per-order constraint.
       */
      const bogoOrder = async (): Promise<{ id: string; productId: string }> => {
        const productId = await addToCart(8000, 4);
        promoAutoApply.quoteResult = {
          lines: [
            {
              productId,
              appliedRuleIds: ['bogo-1'],
              unitPriceAfter: 8000,
              freeQty: 1,
              lineTotal: 32000,
            },
          ],
          shippingAppliedRuleId: null,
          shippingFeeOverride: null,
        };
        const order = await service.checkout(customer, { deliveryAddress: address });
        expect(order.items).toHaveLength(2); // paid row (4) + free row (1)
        return { id: order.id, productId };
      };

      it('reserves ONE summed entry per product when assigning a depot to a BOGO-matched order', async () => {
        const { id, productId } = await bogoOrder();
        orders.rows.find((r) => r.id === id)!.depotId = null;
        inventory.reserveCalls.length = 0;

        await service.assignDepot(id, homeDepot.id, 'Bearer tok');

        expect(inventory.reserveCalls).toHaveLength(1);
        expect(inventory.reserveCalls[0].items).toEqual([{ productId, quantity: 5 }]);
      });

      it('releases ONE summed entry per product when cancelling a BOGO-matched order', async () => {
        const { id, productId } = await bogoOrder();
        inventory.releaseCalls.length = 0;

        await service.cancel(customer, id, 'changed mind', 'Bearer tok');

        expect(inventory.releaseCalls).toHaveLength(1);
        expect(inventory.releaseCalls[0].items).toEqual([{ productId, quantity: 5 }]);
      });

      /*
       * K2.7 — routing an order to a depot IS the promise that the depot will fill it, so
       * the stock is held when the promise is made.
       *
       * This reverses a decision the code used to defend in a comment: "stock is NOT
       * reserved retroactively ... the operator checks availability when they pick the order
       * up". That last clause describes a mechanism that does not exist — the operator queue
       * shows no availability at all — so nobody was checking anything, and the shortfall
       * surfaced hours later at `consumeForOrder` instead.
       */
      it('holds the stock at the depot it routes the order to', async () => {
        const id = await unroute();
        // `unroute()` checks out first and then clears the depot, so the checkout's own
        // reserve is already on the record. What is under test is the SECOND one.
        inventory.reserveCalls.length = 0;
        await service.assignDepot(id, homeDepot.id, 'Bearer tok');
        expect(inventory.reserveCalls).toHaveLength(1);
        expect(inventory.reserveCalls[0]).toMatchObject({
          depotId: homeDepot.id,
          orderId: id,
          authorization: 'Bearer tok',
        });
      });

      // Fails CLOSED and BEFORE the write: an order recorded at a depot that cannot fill it
      // is not undone by the operator trying again, and the refusal has to arrive while
      // somebody is still on the screen to pick a different depot.
      it('refuses the routing when the depot cannot cover the order, leaving it in the tray', async () => {
        const id = await unroute();
        inventory.reserveError = new Error('Insufficient stock at the fulfilling depot');
        await expect(service.assignDepot(id, homeDepot.id, 'Bearer tok')).rejects.toThrow(
          'Insufficient stock',
        );
        expect((await service.listAll({ unrouted: true })).items.map((o) => o.id)).toEqual([id]);
      });

      it('refuses an unknown depot and refuses to move an already-routed order', async () => {
        const id = await unroute();
        await expect(service.assignDepot(id, randomUUID())).rejects.toBeInstanceOf(
          DepotUnavailableError,
        );
        await service.assignDepot(id, homeDepot.id);
        await expect(service.assignDepot(id, homeDepot.id)).rejects.toBeInstanceOf(
          OrderAlreadyRoutedError,
        );
      });

      /*
       * CA-2-56 — an order routed to the wrong depot was stuck there for good.
       *
       * `assignDepot` refuses anything already routed and nothing else could change a
       * depot, so the operator's only outs were to cancel the order or to let the wrong
       * depot deliver it. The second is what actually happened.
       */
      describe('CA-2-56 moving a misrouted order', () => {
        const otherDepot = { ...homeDepot, id: 'depot-other' };
        // Head office: no depot of its own, so it may move an order between any two.
        const staff = { sub: 'hq-1', role: 'SUPER_ADMIN', phone: null, depotId: null } as never;
        // A depot-locked operator, for the scope check below.
        const otherDepotStaff = {
          sub: 'op-1',
          role: 'KEPALA_DEPOT',
          phone: null,
          depotId: otherDepot.id,
        } as never;

        const routed = async () => {
          const id = await unroute();
          await service.assignDepot(id, homeDepot.id, 'Bearer tok');
          depots.depots = [homeDepot, otherDepot];
          inventory.reserveCalls.length = 0;
          inventory.releaseCalls.length = 0;
          return id;
        };

        it('holds stock at the new depot BEFORE letting go of the old one', async () => {
          const id = await routed();

          const moved = await service.rerouteDepot(staff, id, otherDepot.id, 'Bearer tok');

          expect(moved.depotId).toBe(otherDepot.id);
          expect(inventory.reserveCalls).toHaveLength(1);
          expect(inventory.reserveCalls[0]).toMatchObject({ depotId: otherDepot.id, orderId: id });
          expect(inventory.releaseCalls).toHaveLength(1);
          expect(inventory.releaseCalls[0]).toMatchObject({ depotId: homeDepot.id, orderId: id });
        });

        /*
         * I-1 (promo-order-integration review #2): the first fix batch fixed `rerouteDepot`
         * to use `stockLinesFor` instead of a raw `.map()`, but added no test pinning it
         * specifically for a BOGO-matched (two-rows-per-product) order. Both the reserve at
         * the new depot and the release at the old one must see ONE summed line per
         * product, not two.
         */
        it('I-1: reserves/releases ONE summed entry per product when rerouting a BOGO-matched order', async () => {
          const productId = await addToCart(8000, 4);
          promoAutoApply.quoteResult = {
            lines: [
              {
                productId,
                appliedRuleIds: ['bogo-1'],
                unitPriceAfter: 8000,
                freeQty: 1,
                lineTotal: 32000,
              },
            ],
            shippingAppliedRuleId: null,
            shippingFeeOverride: null,
          };
          const order = await service.checkout(customer, { deliveryAddress: address });
          expect(order.items).toHaveLength(2); // paid row (4) + free row (1)

          depots.depots = [homeDepot, otherDepot];
          inventory.reserveCalls.length = 0;
          inventory.releaseCalls.length = 0;

          const moved = await service.rerouteDepot(staff, order.id, otherDepot.id, 'Bearer tok');

          expect(moved.depotId).toBe(otherDepot.id);
          expect(inventory.reserveCalls).toHaveLength(1);
          expect(inventory.reserveCalls[0].items).toEqual([{ productId, quantity: 5 }]);
          expect(inventory.releaseCalls).toHaveLength(1);
          expect(inventory.releaseCalls[0].items).toEqual([{ productId, quantity: 5 }]);
        });

        // Reserve fails CLOSED, so a shortfall refuses the move while somebody is still on
        // the screen — and the old depot's hold is untouched, because it was never released.
        it('leaves the order where it was when the new depot cannot cover it', async () => {
          const id = await routed();
          inventory.reserveError = new Error('Insufficient stock at the fulfilling depot');

          await expect(
            service.rerouteDepot(staff, id, otherDepot.id, 'Bearer tok'),
          ).rejects.toThrow('Insufficient stock');

          expect(inventory.releaseCalls).toHaveLength(0);
          expect((await service.getForCustomer(customer, id)).depotId).toBe(homeDepot.id);
        });

        it('refuses once a courier is attached to the order', async () => {
          const id = await routed();
          await service.updateStatus(id, OrderStatus.CONFIRMED, 'staff-1');
          await service.updateStatus(id, OrderStatus.PREPARING, 'staff-1');
          await service.updateStatus(id, OrderStatus.DRIVER_ASSIGNED, 'staff-1');

          await expect(
            service.rerouteDepot(staff, id, otherDepot.id, 'Bearer tok'),
          ).rejects.toBeInstanceOf(OrderNotReroutableError);
          expect(inventory.reserveCalls).toHaveLength(0);
        });

        it('refuses an unknown depot, and an order that has no depot to move', async () => {
          const id = await routed();
          await expect(service.rerouteDepot(staff, id, randomUUID())).rejects.toBeInstanceOf(
            DepotUnavailableError,
          );
          const unrouted = await unroute();
          await expect(service.rerouteDepot(staff, unrouted, otherDepot.id)).rejects.toBeInstanceOf(
            OrderNotRoutedError,
          );
        });

        it('404s an order that does not exist, and fails closed while the directory is down', async () => {
          await expect(
            service.rerouteDepot(staff, randomUUID(), otherDepot.id),
          ).rejects.toBeInstanceOf(OrderNotFoundError);
          const id = await routed();
          depots.unreachable = true;
          // Moving an order into a depot nobody can confirm is active would hand it to one
          // that may no longer be trading — the same reason the first routing fails closed.
          await expect(service.rerouteDepot(staff, id, otherDepot.id)).rejects.toBeInstanceOf(
            DepotUnavailableError,
          );
          depots.unreachable = false;
        });

        /*
         * The scope is the depot the order is LEAVING — the one whose promise is being
         * withdrawn and whose hold is about to be released. Without it a depot-locked
         * operator could move another depot's order away from it.
         */
        it("refuses an operator who does not hold the order's current depot", async () => {
          const id = await routed();
          await expect(
            service.rerouteDepot(otherDepotStaff, id, otherDepot.id, 'Bearer tok'),
          ).rejects.toThrow();
          expect(inventory.reserveCalls).toHaveLength(0);
          expect(inventory.releaseCalls).toHaveLength(0);
        });

        it('is a no-op when the order is already at that depot — no stock moves', async () => {
          const id = await routed();
          const same = await service.rerouteDepot(staff, id, homeDepot.id, 'Bearer tok');
          expect(same.depotId).toBe(homeDepot.id);
          expect(inventory.reserveCalls).toHaveLength(0);
          expect(inventory.releaseCalls).toHaveLength(0);
        });
      });

      /*
       * Race: two operators route the same blank order. Both reserve, one CAS wins. The loser
       * hands back ITS depot's hold and gets a 409 — but when both picked the SAME depot the
       * hold is the winner's now and must stay.
       */
      describe('routing race', () => {
        const otherDepot = { ...homeDepot, id: 'depot-other' };
        const staff = { sub: 'hq-1', role: 'SUPER_ADMIN', phone: null, depotId: null } as never;
        const lose = (winnerDepot: string) => {
          const real = orders.assignDepotIf.bind(orders);
          jest.spyOn(orders, 'assignDepotIf').mockImplementationOnce(async (id, ...rest) => {
            orders.rows.find((r) => r.id === id)!.depotId = winnerDepot;
            return real(id, ...rest);
          });
        };

        it('assign: the loser releases its own hold and is told the order is routed', async () => {
          const id = await unroute();
          depots.depots = [homeDepot, otherDepot];
          lose(homeDepot.id);
          inventory.releaseCalls.length = 0;
          await expect(service.assignDepot(id, otherDepot.id, 'Bearer tok')).rejects.toBeInstanceOf(
            OrderAlreadyRoutedError,
          );
          expect(inventory.releaseCalls).toHaveLength(1);
          expect(inventory.releaseCalls[0]).toMatchObject({ depotId: otherDepot.id, orderId: id });
        });

        it('assign: a loser that picked the winning depot keeps the (shared) hold', async () => {
          const id = await unroute();
          lose(homeDepot.id);
          inventory.releaseCalls.length = 0;
          await expect(service.assignDepot(id, homeDepot.id, 'Bearer tok')).rejects.toBeInstanceOf(
            OrderAlreadyRoutedError,
          );
          expect(inventory.releaseCalls).toHaveLength(0);
        });

        it('reroute: the loser releases the new hold it took, never the old one', async () => {
          const id = await unroute();
          await service.assignDepot(id, homeDepot.id, 'Bearer tok');
          const third = { ...homeDepot, id: 'depot-third' };
          depots.depots = [homeDepot, otherDepot, third];
          lose(third.id);
          inventory.releaseCalls.length = 0;
          await expect(
            service.rerouteDepot(staff, id, otherDepot.id, 'Bearer tok'),
          ).rejects.toBeInstanceOf(StaleOrderStatusError);
          expect(inventory.releaseCalls).toHaveLength(1);
          expect(inventory.releaseCalls[0]).toMatchObject({ depotId: otherDepot.id });
        });

        it('reroute: a failed release of the old hold does not undo the move', async () => {
          const id = await unroute();
          await service.assignDepot(id, homeDepot.id, 'Bearer tok');
          depots.depots = [homeDepot, otherDepot];
          jest.spyOn(inventory, 'release').mockRejectedValueOnce(new Error('depot down'));
          const moved = await service.rerouteDepot(staff, id, otherDepot.id, 'Bearer tok');
          expect(moved.depotId).toBe(otherDepot.id);
        });

        it('swallows a failed release on the losing side too', async () => {
          const id = await unroute();
          depots.depots = [homeDepot, otherDepot];
          lose(homeDepot.id);
          jest.spyOn(inventory, 'release').mockRejectedValueOnce(new Error('depot down'));
          await expect(service.assignDepot(id, otherDepot.id, 'Bearer tok')).rejects.toBeInstanceOf(
            OrderAlreadyRoutedError,
          );
        });
      });

      // Fail closed while the directory is down: routing an order into a depot nobody can
      // confirm is active would hand it to a depot that may no longer be trading.
      it('refuses to route while the depot directory is unreachable', async () => {
        const id = await unroute();
        depots.unreachable = true;
        await expect(service.assignDepot(id, homeDepot.id)).rejects.toBeInstanceOf(
          DepotUnavailableError,
        );
      });
    });

    it('rejects checkout while the depot directory is unreachable', async () => {
      await addToCart(20000, 1);
      depots.unreachable = true;
      await expect(service.checkout(customer, { deliveryAddress: address })).rejects.toBeInstanceOf(
        DepotUnavailableError,
      );
      expect(orders.rows).toHaveLength(0);
    });
  });

  it('rejects checkout on a stock shortfall, creating no order and keeping the cart', async () => {
    await addToCart(20000, 2);
    inventory.reserveError = new InsufficientStockError();
    await expect(routedCheckout()).rejects.toBeInstanceOf(InsufficientStockError);
    expect(orders.rows).toHaveLength(0);
    expect(await cart.findByCustomer(customer)).toHaveLength(1); // cart untouched
  });

  it('releases held stock when a customer cancels (BR-006)', async () => {
    const productId = await addToCart(20000, 2);
    const order = await routedCheckout();
    await service.cancel(customer, order.id, 'changed mind', 'Bearer tok');
    expect(inventory.releaseCalls).toHaveLength(1);
    expect(inventory.releaseCalls[0]).toMatchObject({ depotId: 'depot-near', orderId: order.id });
    expect(inventory.releaseCalls[0].items).toEqual([{ productId, quantity: 2 }]);
  });

  it('releases held stock when staff cancel an order', async () => {
    await addToCart(20000, 2);
    const order = await routedCheckout();
    await service.updateStatus(order.id, OrderStatus.CANCELLED, 'staff', undefined, 'Bearer tok');
    expect(inventory.releaseCalls).toHaveLength(1);
  });

  it('expires abandoned CREATED orders, releasing their held stock', async () => {
    await addToCart(20000, 2);
    const order = await routedCheckout();
    orders.rows[0].createdAt = new Date(Date.now() - 2 * 60 * 60 * 1000); // placed 2h ago
    const result = await service.expireAbandoned('admin', 'Bearer tok', 60);
    expect(result.cancelled).toBe(1);
    expect((await service.getAny(order.id)).status).toBe(OrderStatus.CANCELLED);
    expect(inventory.releaseCalls).toHaveLength(1);
  });

  it('leaves fresh and already-confirmed orders untouched when expiring', async () => {
    await addToCart(20000, 1);
    const fresh = await routedCheckout(); // createdAt = now
    await addToCart(20000, 1);
    const confirmed = await routedCheckout();
    orders.rows[1].createdAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await service.updateStatus(
      confirmed.id,
      OrderStatus.CONFIRMED,
      'staff',
      undefined,
      'Bearer tok',
    );

    const result = await service.expireAbandoned('admin', 'Bearer tok', 60);
    expect(result.cancelled).toBe(0); // fresh is recent; confirmed is no longer CREATED
    expect((await service.getAny(fresh.id)).status).toBe(OrderStatus.CREATED);
    expect((await service.getAny(confirmed.id)).status).toBe(OrderStatus.CONFIRMED);
  });

  it('cancels an order stalled at the depot and gives back its stock', async () => {
    await addToCart(20000, 2);
    const order = await routedCheckout();
    await service.updateStatus(order.id, OrderStatus.CONFIRMED, 'staff', undefined, 'Bearer tok');
    await service.updateStatus(order.id, OrderStatus.PREPARING, 'staff', undefined, 'Bearer tok');
    orders.rows[0].createdAt = new Date(Date.now() - 48 * 60 * 60 * 1000); // 48h, window is 24h

    const result = await service.expireAbandoned('admin', 'Bearer tok', 60);

    expect(result.cancelled).toBe(1);
    const swept = await service.getAny(order.id);
    expect(swept.status).toBe(OrderStatus.CANCELLED);
    // The customer reads this note on the timeline.
    expect(swept.history.at(-1)?.note).toBe(
      'Dibatalkan otomatis: pesanan tidak diproses depot dalam batas waktu.',
    );
    expect(inventory.releaseCalls).toHaveLength(1);
  });

  it('leaves an order past a driver assignment to delivery-service, however old', async () => {
    await addToCart(20000, 2);
    const order = await routedCheckout();
    for (const s of [OrderStatus.CONFIRMED, OrderStatus.PREPARING, OrderStatus.DRIVER_ASSIGNED]) {
      await service.updateStatus(order.id, s, 'staff', undefined, 'Bearer tok');
    }
    orders.rows[0].createdAt = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);

    expect((await service.expireAbandoned('admin', 'Bearer tok', 60)).cancelled).toBe(0);
    expect((await service.getAny(order.id)).status).toBe(OrderStatus.DRIVER_ASSIGNED);
  });

  /**
   * D1: a scheduled delivery has nobody at a keyboard to confirm it, and payment is direct
   * to the depot — so neither window's premise holds for it. CREATED beyond `abandonMinutes`
   * means "the customer walked away"; there is no customer here. CONFIRMED beyond
   * `stalledHours` is the second window, which is why being born CONFIRMED would only have
   * moved the problem rather than fixed it. Both are asserted, because an exclusion that
   * covers one still cancels the delivery a few hours later.
   */
  it('never sweeps a subscription delivery, in either window (D1)', async () => {
    const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
    const order = await service.placeScheduled(
      customer,
      [{ productId: p.id, quantity: 1 }],
      address,
      'sub:s-1:2026-08-20T00:00:00.000Z',
      's-1',
    );
    const age = (): void => {
      orders.rows.find((r) => r.id === order.id)!.createdAt = new Date(
        Date.now() - 90 * 24 * 60 * 60 * 1000,
      );
    };

    age(); // window one: far beyond abandonMinutes, still CREATED
    expect((await service.expireAbandoned('admin', 'Bearer tok', 60)).cancelled).toBe(0);
    expect((await service.getAny(order.id)).status).toBe(OrderStatus.CREATED);

    await service.updateStatus(order.id, OrderStatus.CONFIRMED, 'staff', undefined, 'Bearer tok');
    age(); // window two: far beyond stalledHours, now CONFIRMED
    expect((await service.expireAbandoned('admin', 'Bearer tok', 60)).cancelled).toBe(0);
    expect((await service.getAny(order.id)).status).toBe(OrderStatus.CONFIRMED);
    expect(inventory.releaseCalls).toHaveLength(0);
  });

  // A kill switch nobody has watched turn OFF is not a kill switch. `subscriptionSweepExempt`
  // set to 0 has to put the pre-D1 behaviour back exactly: the scheduled delivery ages out
  // like any other order and its stock comes back.
  it('sweeps a subscription delivery again when subscriptionSweepExempt is off (D1 kill switch)', async () => {
    jest.spyOn(config, 'subscriptionSweepExempt', 'get').mockReturnValue(false);
    const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
    const order = await service.placeScheduled(
      customer,
      [{ productId: p.id, quantity: 1 }],
      address,
      'sub:s-2:2026-08-20T00:00:00.000Z',
      's-2',
    );
    orders.rows.find((r) => r.id === order.id)!.createdAt = new Date(
      Date.now() - 90 * 24 * 60 * 60 * 1000,
    );

    expect((await service.expireAbandoned('admin', 'Bearer tok', 60)).cancelled).toBe(1);
    expect((await service.getAny(order.id)).status).toBe(OrderStatus.CANCELLED);
    expect(inventory.releaseCalls).toHaveLength(1);
  });

  it('lets the system cancel a failed delivery mid-flight, releasing the hold', async () => {
    await addToCart(20000, 2);
    const order = await routedCheckout();
    for (const s of [
      OrderStatus.CONFIRMED,
      OrderStatus.PREPARING,
      OrderStatus.DRIVER_ASSIGNED,
      OrderStatus.PICKED_UP,
      OrderStatus.ON_DELIVERY,
    ]) {
      await service.updateStatus(order.id, s, 'staff', undefined, 'Bearer tok');
    }
    const cancelled = await service.updateStatus(
      order.id,
      OrderStatus.CANCELLED,
      'courier',
      'Delivery failed',
      'Bearer tok',
    );
    expect(cancelled.status).toBe(OrderStatus.CANCELLED);
    expect(inventory.releaseCalls).toHaveLength(1);
  });

  it('still refuses a CUSTOMER cancel once a driver is assigned (BR-006)', async () => {
    await addToCart(20000, 2);
    const order = await routedCheckout();
    for (const s of [OrderStatus.CONFIRMED, OrderStatus.PREPARING, OrderStatus.DRIVER_ASSIGNED]) {
      await service.updateStatus(order.id, s, 'staff', undefined, 'Bearer tok');
    }
    await expect(service.cancel(customer, order.id)).rejects.toBeInstanceOf(
      OrderNotCancellableError,
    );
  });

  it('enforces the legal status sequence on staff updates (BR-012)', async () => {
    await addToCart(20000, 1);
    const order = await service.checkout(customer, { deliveryAddress: address });
    await expect(
      service.updateStatus(order.id, OrderStatus.PICKED_UP, 'staff'),
    ).rejects.toBeInstanceOf(InvalidStatusTransitionError);

    const confirmed = await service.updateStatus(order.id, OrderStatus.CONFIRMED, 'staff', 'ok');
    expect(confirmed.status).toBe(OrderStatus.CONFIRMED);
    expect(confirmed.history.at(-1)).toMatchObject({ status: OrderStatus.CONFIRMED, note: 'ok' });
  });

  it("never reveals another customer's order (cross-tenant 404)", async () => {
    await addToCart(20000, 1);
    const order = await service.checkout(customer, { deliveryAddress: address });
    await expect(service.getForCustomer(randomUUID(), order.id)).rejects.toBeInstanceOf(
      OrderNotFoundError,
    );
  });

  it('repeats an order back into the cart', async () => {
    const productId = await addToCart(20000, 2);
    const order = await service.checkout(customer, { deliveryAddress: address });
    const view = await service.repeat(customer, order.id);
    expect(view.items).toHaveLength(1);
    expect(view.items[0].productId).toBe(productId);
    expect(view.items[0].quantity).toBe(2);
  });

  /*
   * I-2 (promo-order-integration review #2): `repeat()` calls `cart.upsert` once per STORED
   * order row. `upsert` SETS the quantity rather than adding to it, so a BOGO order's paid
   * row (P×4) and free row (P×1) for the SAME product left the cart holding whichever row's
   * quantity happened to apply LAST — not the 4 the customer actually bought, and depending
   * on row order rather than on anything the customer did. Free units are a bonus the
   * customer did not ask for, not something "pesan lagi" should re-add; the fix collapses
   * the free row first, the same heuristic the replay guard already uses.
   */
  it('I-2: reorders a BOGO-matched order at its PAID quantity, not a split or the free row', async () => {
    const productId = await addToCart(8000, 4);
    promoAutoApply.quoteResult = {
      lines: [
        {
          productId,
          appliedRuleIds: ['bogo-1'],
          unitPriceAfter: 8000,
          freeQty: 1,
          lineTotal: 32000,
        },
      ],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };
    const order = await service.checkout(customer, { deliveryAddress: address });
    expect(order.items).toHaveLength(2); // paid row (4) + free row (1), stored separately

    const view = await service.repeat(customer, order.id);

    expect(view.items).toHaveLength(1); // ONE cart line for the product, not two
    expect(view.items[0].productId).toBe(productId);
    expect(view.items[0].quantity).toBe(4); // the paid quantity — not 1, and not 5
  });

  it("lists only the requesting customer's orders", async () => {
    await addToCart(20000, 1);
    await service.checkout(customer, { deliveryAddress: address });
    const mine = await service.listForCustomer(customer, {});
    const others = await service.listForCustomer(randomUUID(), {});
    expect(mine.total).toBe(1);
    expect(others.total).toBe(0);
  });

  // Owner decision 2026-10-14: an account with orders in flight cannot be erased.
  it('counts only open orders for a customer, and none for somebody else', async () => {
    await addToCart(20000, 1);
    const open = await service.checkout(customer, { deliveryAddress: address });
    expect(await service.countOpenForCustomer(customer)).toBe(1);
    expect(await service.countOpenForCustomer(randomUUID())).toBe(0);

    await service.cancel(customer, open.id);
    expect(await service.countOpenForCustomer(customer)).toBe(0);
  });

  it('filters the staff queue by depotId, and returns all depots when omitted (6a)', async () => {
    depots.depots = [
      {
        id: 'depot-near',
        lat: -6.9,
        lng: 107.6,
        serviceRadiusKm: 10,
        deliveryFee: 7000,
        minOrderAmount: null,
      }, // ~Bandung
      {
        id: 'depot-far',
        lat: -6.2,
        lng: 106.8,
        serviceRadiusKm: 10,
        deliveryFee: 9000,
        minOrderAmount: null,
      }, // ~Jakarta
    ];
    await addToCart(20000, 1);
    const near = await service.checkout(customer, {
      deliveryAddress: { ...address, latitude: -6.91, longitude: 107.61 },
    });
    await addToCart(20000, 1);
    const far = await service.checkout(customer, {
      deliveryAddress: { ...address, latitude: -6.21, longitude: 106.81 },
    });
    expect(near.depotId).toBe('depot-near');
    expect(far.depotId).toBe('depot-far');

    const all = await service.listAll({});
    expect(all.total).toBe(2);

    const onlyNear = await service.listAll({ depotIds: ['depot-near'] });
    expect(onlyNear.total).toBe(1);
    expect(onlyNear.items[0].id).toBe(near.id);

    // Flow 8c-1: a day's window, half-open, reaches the repository (the mapper dropped
    // isWalkIn once; this one must carry from/to).
    orders.rows.find((r) => r.id === near.id)!.createdAt = new Date('2026-11-19T16:59:59.999Z');
    orders.rows.find((r) => r.id === far.id)!.createdAt = new Date('2026-11-19T17:00:00.000Z');
    const day = await service.listAll({ from: '2026-11-19T17:00:00.000Z', to: '2026-11-20T17:00:00.000Z' });
    expect(day.items.map((o) => o.id)).toEqual([far.id]);
    const before = await service.listAll({ to: '2026-11-19T17:00:00.000Z' });
    expect(before.items.map((o) => o.id)).toEqual([near.id]);
  });

  it('routes an order to the nearest in-range depot at checkout', async () => {
    depots.depots = [
      {
        id: 'depot-near',
        lat: -6.9,
        lng: 107.6,
        serviceRadiusKm: 10,
        deliveryFee: 7000,
        minOrderAmount: null,
      }, // ~Bandung
      {
        id: 'depot-far',
        lat: -6.2,
        lng: 106.8,
        serviceRadiusKm: 10,
        deliveryFee: 9000,
        minOrderAmount: null,
      }, // ~Jakarta
    ];
    await addToCart(20000, 1);
    const order = await service.checkout(customer, {
      deliveryAddress: { ...address, latitude: -6.91, longitude: 107.61 },
    });
    expect(order.depotId).toBe('depot-near');
  });

  it('charges the routed depot delivery fee instead of the flat config fee', async () => {
    depots.depots = [
      {
        id: 'depot-near',
        lat: -6.9,
        lng: 107.6,
        serviceRadiusKm: 10,
        deliveryFee: 8000,
        minOrderAmount: null,
      },
    ];
    await addToCart(20000, 1);
    const order = await service.checkout(customer, {
      deliveryAddress: { ...address, latitude: -6.91, longitude: 107.61 },
    });
    expect(order.deliveryFee).toBe(8000);
    expect(order.total).toBe(28000);
  });

  // FR-036 / FR-052. The booked DAY never reached the database: checkout stored a free-form
  // label ("Kam, 09.00-11.00") that says which weekday but not which Thursday, so nothing could
  // sort, remind or move an order by the day it was booked for. Pinned clock: 08:00 Jakarta on
  // 2026-08-31, so tomorrow 09:00 WIB is 2026-09-01T02:00:00Z.
  describe('scheduled delivery (FR-036) and reschedule (FR-052)', () => {
    const TOMORROW_9 = '2026-09-01T02:00:00.000Z';
    const TOMORROW_11 = '2026-09-01T04:00:00.000Z';
    beforeEach(() => {
      jest.useFakeTimers({
        now: new Date('2026-08-31T01:00:00Z'),
        doNotFake: ['nextTick', 'setImmediate'],
      });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('stores the real instant of the chosen slot and names the window from it', async () => {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, {
        deliveryAddress: address,
        scheduledFor: TOMORROW_9,
      });
      expect(order.scheduledFor?.toISOString()).toBe(TOMORROW_9);
      expect(order.deliveryWindow).toBe('09.00-11.00');
    });

    it('keeps the label the client sent when it sent one', async () => {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, {
        deliveryAddress: address,
        scheduledFor: TOMORROW_9,
        deliveryWindow: 'Besok, 09.00-11.00',
      });
      expect(order.deliveryWindow).toBe('Besok, 09.00-11.00');
    });

    it('leaves scheduledFor empty for an order that named no day', async () => {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address });
      expect(order.scheduledFor).toBeNull();
    });

    it('refuses a time that is not the start of one of the depot slots', async () => {
      await addToCart(20000, 1);
      await expect(
        service.checkout(customer, {
          deliveryAddress: address,
          scheduledFor: '2026-09-01T02:20:00.000Z',
        }),
      ).rejects.toBeInstanceOf(InvalidDeliveryScheduleError);
    });

    it('refuses a slot that has already started', async () => {
      jest.setSystemTime(new Date('2026-08-31T03:30:00Z')); // 10:30 WIB
      await addToCart(20000, 1);
      await expect(
        service.checkout(customer, {
          deliveryAddress: address,
          scheduledFor: '2026-08-31T02:00:00.000Z', // 09:00 WIB today
        }),
      ).rejects.toBeInstanceOf(InvalidDeliveryScheduleError);
    });

    it('refuses a date past the booking horizon', async () => {
      await addToCart(20000, 1);
      await expect(
        service.checkout(customer, {
          deliveryAddress: address,
          scheduledFor: '2026-09-08T02:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(InvalidDeliveryScheduleError);
    });

    it('refuses a schedule together with express: they are different services', async () => {
      await addToCart(20000, 1);
      await expect(
        service.checkout(customer, {
          deliveryAddress: address,
          scheduledFor: TOMORROW_9,
          express: true,
        }),
      ).rejects.toBeInstanceOf(InvalidDeliveryScheduleError);
    });

    it('refuses something that is not a date', async () => {
      await addToCart(20000, 1);
      await expect(
        service.checkout(customer, { deliveryAddress: address, scheduledFor: 'besok pagi' }),
      ).rejects.toBeInstanceOf(InvalidDeliveryScheduleError);
    });

    describe('the depot calendar', () => {
      // 2026-09-01 is a Tuesday.
      it('tells the screen which of the next days the depot is shut, so it can stop offering them', async () => {
        const noTuesday = { ...ALWAYS_OPEN } as Record<string, unknown>;
        delete noTuesday.tue;
        depots.depots = [
          { ...homeDepot, operatingHours: noTuesday as never, holidays: [{ date: '2026-09-03' }] },
        ];
        const options = await service.deliveryOptions(homeDepot.id);
        // Clock: Monday 31 Aug 08:00 Jakarta. Tuesday is a closed weekday, Thursday a holiday.
        expect(options.closedDates).toEqual(['2026-09-01', '2026-09-03']);
      });

      it('lists nothing for an unknown depot, an unreachable directory, or no depot yet', async () => {
        expect((await service.deliveryOptions('no-such-depot')).closedDates).toEqual([]);
        expect((await service.deliveryOptions(null)).closedDates).toEqual([]);
        depots.unreachable = true;
        expect((await service.deliveryOptions(homeDepot.id)).closedDates).toEqual([]);
      });

      const place = async (scheduledFor: string) => {
        await addToCart(20000, 1);
        return service.checkout(customer, { deliveryAddress: address, scheduledFor });
      };

      it('refuses a day the depot has listed as a holiday', async () => {
        depots.depots = [{ ...homeDepot, holidays: [{ date: '2026-09-01' }] }];
        await expect(place(TOMORROW_9)).rejects.toMatchObject({ code: 'ORDER_SCHEDULE_INVALID' });
        await expect(place(TOMORROW_9)).rejects.toBeInstanceOf(InvalidDeliveryScheduleError);
      });

      it('refuses a weekday the depot does not trade', async () => {
        const noTuesday = { ...ALWAYS_OPEN } as Record<string, unknown>;
        delete noTuesday.tue;
        depots.depots = [{ ...homeDepot, operatingHours: noTuesday as never }];
        await expect(place(TOMORROW_9)).rejects.toBeInstanceOf(InvalidDeliveryScheduleError);
      });

      it('still books a day the depot trades, and the next day after a holiday', async () => {
        depots.depots = [{ ...homeDepot, holidays: [{ date: '2026-09-01' }] }];
        const order = await place('2026-09-02T02:00:00.000Z'); // Wednesday
        expect(order.scheduledFor?.toISOString()).toBe('2026-09-02T02:00:00.000Z');
      });

      it('books when the depot never said when it trades (only a holiday could close it)', async () => {
        depots.depots = [{ ...homeDepot, operatingHours: {} }];
        const order = await place(TOMORROW_9);
        expect(order.scheduledFor?.toISOString()).toBe(TOMORROW_9);
      });

      it('books when the directory cannot be reached: not knowing is not knowing it is shut', async () => {
        depots.unreachable = true;
        await addToCart(20000, 1);
        // The depot is resolved by the cart's own routing, so reach it through the order instead.
        depots.unreachable = false;
        const order = await place(TOMORROW_9);
        depots.unreachable = true;
        const moved = await service.reschedule(customer, order.id, '2026-09-01T04:00:00.000Z');
        expect(moved.scheduledFor?.toISOString()).toBe('2026-09-01T04:00:00.000Z');
      });

      it('applies the same calendar when the customer reschedules', async () => {
        const order = await place(TOMORROW_9);
        depots.depots = [{ ...homeDepot, holidays: [{ date: '2026-09-02' }] }];
        await expect(
          service.reschedule(customer, order.id, '2026-09-02T02:00:00.000Z'),
        ).rejects.toBeInstanceOf(InvalidDeliveryScheduleError);
        const again = await service.getForCustomer(customer, order.id);
        expect(again.scheduledFor?.toISOString()).toBe(TOMORROW_9);
      });
    });

    describe('reschedule', () => {
      const place = async (scheduledFor: string | undefined = TOMORROW_9) => {
        await addToCart(20000, 1);
        return service.checkout(customer, { deliveryAddress: address, scheduledFor });
      };

      it('moves the order to another slot and updates the window with it', async () => {
        const order = await place();
        const moved = await service.reschedule(customer, order.id, TOMORROW_11);
        expect(moved.scheduledFor?.toISOString()).toBe(TOMORROW_11);
        expect(moved.deliveryWindow).toBe('11.00-13.00');
        const again = await service.getForCustomer(customer, order.id);
        expect(again.scheduledFor?.toISOString()).toBe(TOMORROW_11);
      });

      it('lets the depot keep working: CONFIRMED and PREPARING can still be moved', async () => {
        const order = await place();
        await service.updateStatus(order.id, OrderStatus.CONFIRMED, 'staff');
        await service.updateStatus(order.id, OrderStatus.PREPARING, 'staff');
        const moved = await service.reschedule(customer, order.id, TOMORROW_11);
        expect(moved.scheduledFor?.toISOString()).toBe(TOMORROW_11);
      });

      it('does not touch another customer order, and does not say it exists', async () => {
        const order = await place();
        await expect(
          service.reschedule(randomUUID(), order.id, TOMORROW_11),
        ).rejects.toBeInstanceOf(OrderNotFoundError);
      });

      it('refuses an express order: it has no slot to move', async () => {
        await addToCart(20000, 1);
        const order = await service.checkout(customer, { deliveryAddress: address, express: true });
        await expect(service.reschedule(customer, order.id, TOMORROW_9)).rejects.toBeInstanceOf(
          OrderNotReschedulableError,
        );
      });

      it('refuses once a courier has been assigned', async () => {
        const order = await place();
        await service.updateStatus(order.id, OrderStatus.CONFIRMED, 'staff');
        await service.updateStatus(order.id, OrderStatus.PREPARING, 'staff');
        await service.updateStatus(order.id, OrderStatus.DRIVER_ASSIGNED, 'staff');
        await expect(service.reschedule(customer, order.id, TOMORROW_11)).rejects.toBeInstanceOf(
          OrderNotReschedulableError,
        );
      });

      it('refuses a cancelled order', async () => {
        const order = await place();
        await service.cancel(customer, order.id, 'x');
        await expect(service.reschedule(customer, order.id, TOMORROW_11)).rejects.toBeInstanceOf(
          OrderNotReschedulableError,
        );
      });

      it('refuses inside the notice window before the CURRENT slot', async () => {
        const order = await place(); // tomorrow 09:00 WIB
        jest.setSystemTime(new Date('2026-09-01T01:00:00Z')); // 08:00 WIB: one hour before
        await expect(
          service.reschedule(customer, order.id, '2026-09-01T04:00:00.000Z'),
        ).rejects.toBeInstanceOf(OrderNotReschedulableError);
      });

      it('applies the same slot rules to the NEW time, and changes nothing when it refuses', async () => {
        const order = await place();
        await expect(
          service.reschedule(customer, order.id, '2026-09-01T02:20:00.000Z'),
        ).rejects.toBeInstanceOf(InvalidDeliveryScheduleError);
        await expect(
          service.reschedule(customer, order.id, '2026-09-20T02:00:00.000Z'),
        ).rejects.toBeInstanceOf(InvalidDeliveryScheduleError);
        const again = await service.getForCustomer(customer, order.id);
        expect(again.scheduledFor?.toISOString()).toBe(TOMORROW_9);
      });

      it('reports a dispatch that wins the race as not-reschedulable, not as a server error', async () => {
        const order = await place();
        jest.spyOn(orders, 'rescheduleSlot').mockRejectedValueOnce(new StaleOrderStatusError());
        await expect(service.reschedule(customer, order.id, TOMORROW_11)).rejects.toBeInstanceOf(
          OrderNotReschedulableError,
        );
      });

      it('lets an unexpected failure through untouched', async () => {
        const order = await place();
        jest.spyOn(orders, 'rescheduleSlot').mockRejectedValueOnce(new Error('db down'));
        await expect(service.reschedule(customer, order.id, TOMORROW_11)).rejects.toThrow(
          'db down',
        );
      });

      describe('telling the depot', () => {
        const rescheduleEvents = () =>
          notification.calls.filter((c) => c.event === 'DEPOT_ORDER_RESCHEDULED');

        it('tells the depot, not the customer, that the delivery time moved', async () => {
          const order = await place();
          notification.calls = [];
          await service.reschedule(customer, order.id, TOMORROW_11, 'Bearer t');
          const sent = rescheduleEvents();
          expect(sent).toHaveLength(1);
          expect(sent[0]).toMatchObject({
            customerId: null, // addressed to a place, so the buyer is not pushed their own change
            depotId: homeDepot.id,
            authorization: 'Bearer t',
          });
          expect(sent[0]!.vars).toMatchObject({
            orderNumber: order.orderNumber,
            orderId: order.id,
          });
          expect(sent[0]!.vars.when).toMatch(/11\.00-13\.00/);
          expect(notification.calls.filter((c) => c.customerId === customer)).toHaveLength(0);
        });

        it('names the new day and time in the depot own words', async () => {
          const order = await place();
          await service.reschedule(customer, order.id, TOMORROW_11);
          // Tuesday 1 September, Jakarta.
          expect(rescheduleEvents()[0]!.vars.when).toMatch(/Selasa.*1 Sep.*11\.00-13\.00/);
        });

        it('does not move the order back, or fail, when the message cannot be sent', async () => {
          const order = await place();
          jest.spyOn(notification, 'notify').mockResolvedValue(false);
          const moved = await service.reschedule(customer, order.id, TOMORROW_11);
          expect(moved.scheduledFor?.toISOString()).toBe(TOMORROW_11);
        });

        it('says nothing when the move is refused', async () => {
          const order = await place();
          notification.calls = [];
          await expect(
            service.reschedule(customer, order.id, '2026-09-01T02:20:00.000Z'),
          ).rejects.toBeInstanceOf(InvalidDeliveryScheduleError);
          expect(rescheduleEvents()).toHaveLength(0);
        });
      });

      it('can give a day to an older order that only ever had a label', async () => {
        await addToCart(20000, 1);
        const legacy = await service.checkout(customer, {
          deliveryAddress: address,
          deliveryWindow: 'Sel, 09.00-11.00',
        });
        expect(legacy.scheduledFor).toBeNull();
        const moved = await service.reschedule(customer, legacy.id, TOMORROW_11);
        expect(moved.scheduledFor?.toISOString()).toBe(TOMORROW_11);
      });
    });
  });

  // FR-034. The PPN settings existed (HQ edits the rate, the invoice template prints it) but no
  // order recorded how much of its total was tax. Customer-facing prices include PPN, so the
  // total is untouched: the order stores the portion of it that is tax, at the rate and rounding
  // payment-service holds, so the figure on the receipt is the one on the books.
  describe('PPN on the order (FR-034)', () => {
    class FakeTaxRate {
      rate: { percent: number; rounding: TaxRounding } | null = {
        percent: 11,
        rounding: TaxRounding.HALF_UP,
      };
      askedFor: (string | undefined)[] = [];
      async current(depotId?: string) {
        this.askedFor.push(depotId);
        return this.rate;
      }
    }
    let taxRate: FakeTaxRate;
    let taxed: OrderService;
    beforeEach(() => {
      taxRate = new FakeTaxRate();
      taxed = new OrderService(
        orders,
        cart,
        catalog,
        depots,
        pricing,
        loyalty,
        referral,
        membership,
        resellerDiscount,
        customerDirectory,
        notification,
        promo,
        promoAutoApply,
        inventory,
        cartService,
        config,
        recommendation,
        forecast,
        franchiseRevenue,
        gallonIssue,
        new FakeCashierShift(),
        reversal,
        outbox,
        paymentsOfOrders,
        taxRate,
      );
    });

    it('records the PPN portion of the total without changing the total', async () => {
      await addToCart(20000, 1); // subtotal 20000 + shipping 5000 = 25000
      const order = await taxed.checkout(customer, { deliveryAddress: address });
      expect(order.total).toBe(25000);
      // 25000 * 11 / 111 = 2477.48 -> 2477 (HALF_UP)
      expect(order.taxAmount).toBe(2477);
      expect(order.taxPercent).toBe(11);
      // A franchise depot may have its own rate, so the depot that serves the order is named.
      expect(taxRate.askedFor).toEqual([order.depotId]);
    });

    it('applies the rounding method payment-service holds', async () => {
      taxRate.rate = { percent: 11, rounding: TaxRounding.DOWN };
      await addToCart(20000, 1);
      expect((await taxed.checkout(customer, { deliveryAddress: address })).taxAmount).toBe(2477);
      taxRate.rate = { percent: 11, rounding: TaxRounding.HALF_UP };
      await addToCart(20000, 3); // 60000 + 15000 = 75000 -> 7432.43 -> 7432
      expect((await taxed.checkout(customer, { deliveryAddress: address })).taxAmount).toBe(7432);
    });

    it('records nothing when the rate is zero, and nothing when it cannot be read', async () => {
      taxRate.rate = { percent: 0, rounding: TaxRounding.HALF_UP };
      await addToCart(20000, 1);
      const zero = await taxed.checkout(customer, { deliveryAddress: address });
      expect(zero.taxAmount).toBe(0);
      expect(zero.taxPercent).toBeNull();

      taxRate.rate = null; // payment-service unreachable and nothing cached
      await addToCart(20000, 1);
      const unknown = await taxed.checkout(customer, { deliveryAddress: address });
      expect(unknown.taxAmount).toBe(0);
      expect(unknown.taxPercent).toBeNull();
      expect(unknown.total).toBe(25000); // a tax outage never blocks or reprices a checkout
    });

    it('takes the PPN of what the customer actually pays, after the discount', async () => {
      await addToCart(20000, 1);
      promo.quoteDiscount = 5000;
      promo.quoteDiscountType = 'FIXED';
      const order = await taxed.checkout(customer, {
        deliveryAddress: address,
        voucherCode: 'hemat5',
      });
      expect(order.total).toBe(20000);
      expect(order.taxAmount).toBe(Math.round((20000 * 11) / 111)); // 1982
    });

    it('previews the PPN inside a total the screen is about to show, with the same arithmetic', async () => {
      await expect(taxed.taxPreview(25000)).resolves.toEqual({ amount: 2477, percent: 11 });
      await expect(taxed.taxPreview(0)).resolves.toEqual({ amount: 0, percent: null });
      taxRate.rate = { percent: 11, rounding: TaxRounding.DOWN };
      await expect(taxed.taxPreview(75000)).resolves.toEqual({ amount: 7432, percent: 11 });
    });

    it('previews nothing at a zero rate, with no rate, and with no tax source', async () => {
      taxRate.rate = { percent: 0, rounding: TaxRounding.HALF_UP };
      await expect(taxed.taxPreview(25000)).resolves.toEqual({ amount: 0, percent: null });
      taxRate.rate = null;
      await expect(taxed.taxPreview(25000)).resolves.toEqual({ amount: 0, percent: null });
      await expect(service.taxPreview(25000)).resolves.toEqual({ amount: 0, percent: null });
    });

    it('previews the figure checkout then records: they cannot disagree', async () => {
      await addToCart(20000, 1);
      const order = await taxed.checkout(customer, { deliveryAddress: address });
      const preview = await taxed.taxPreview(order.total);
      expect(preview.amount).toBe(order.taxAmount);
      expect(preview.percent).toBe(order.taxPercent);
    });

    it('is optional: a service built without a tax source places orders exactly as before', async () => {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address });
      expect(order.taxAmount).toBe(0);
      expect(order.taxPercent).toBeNull();
    });
  });

  // The express surcharge was a constant in the checkout SCREEN and had no counterpart
  // here at all: the customer read a total with Rp5.000 in it and the order stored one
  // without. These four are the money path.
  describe('express delivery', () => {
    /*
     * The clock is pinned, and that is the point: these tests are about the express
     * surcharge, not about what time CI happens to run. Pinning it also keeps the fixture's
     * open window from ever mattering again if somebody narrows it.
     */
    beforeEach(() => {
      jest.useFakeTimers({
        now: new Date('2026-08-31T05:00:00Z'),
        doNotFake: ['nextTick', 'setImmediate'],
      });
    });
    afterEach(() => {
      jest.useRealTimers();
    });
    it('adds the depot surcharge to the order, not just to the preview', async () => {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address, express: true });
      expect(order.deliveryFee).toBe(5000 + 5000); // per-galon shipping + express
      expect(order.total).toBe(20000 + 10000);
    });

    /**
     * The quote and the burn have to price the SAME fee. `quote` was passed `shippingFee`
     * on purpose — a FREE_SHIPPING voucher waives delivery, not a speed upgrade — while
     * `redeem` was passed `deliveryFee`, which includes the express surcharge. The order
     * therefore received a discount of the shipping fee while the promo ledger recorded the
     * larger number: a `budgetCap` burned down faster than the discounts it funded, and a
     * redeem that can throw VoucherBudgetExhausted on a quote that just passed.
     */
    it('burns a FREE_SHIPPING voucher against the same fee it was quoted on', async () => {
      await addToCart(20000, 1); // shipping 5000, express 5000 → deliveryFee 10000
      promo.quoteDiscount = 5000;
      promo.quoteDiscountType = 'FREE_SHIPPING';
      const order = await service.checkout(customer, {
        deliveryAddress: address,
        express: true,
        voucherCode: 'gratisongkir',
      });
      expect(order.discount).toBe(5000); // the shipping fee, express still charged
      expect(promo.quoteCalls[0].shippingFee).toBe(5000);
      expect(promo.redeemCalls[0].shippingFee).toBe(promo.quoteCalls[0].shippingFee);
    });

    it('charges nothing extra for a scheduled delivery', async () => {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, {
        deliveryAddress: address,
        deliveryWindow: '09.00-11.00',
      });
      expect(order.deliveryFee).toBe(5000);
    });

    it('refuses express at a depot that has switched it off, rather than downgrading it', async () => {
      jest
        .spyOn(config, 'express')
        .mockReturnValue({ enabled: false, fee: 5000, etaMinMinutes: 30, etaMaxMinutes: 60 });
      await addToCart(20000, 1);
      await expect(
        service.checkout(customer, { deliveryAddress: address, express: true }),
      ).rejects.toThrow(ExpressUnavailableError);
    });

    it('reports what the screen may offer, from the same place checkout prices it', async () => {
      await expect(service.deliveryOptions(null)).resolves.toEqual({
        slots: ['09.00-11.00', '11.00-13.00'],
        expressEnabled: true,
        expressFee: 5000,
        expressEtaMinMinutes: 30,
        expressEtaMaxMinutes: 60,
        // The same stalledHours the sweep reads, so the screen can say how long a pick-up is held.
        pickupHoldHours: 24,
        closedDates: [],
      });
    });

    // Depot SOP §6: nobody is at the counter during the midday break, so the immediate
    // upgrade is off — while the scheduled slots stay, because tomorrow morning is fine.
    describe('while the depot is on its break or shut', () => {
      const shutDepot = {
        id: 'depot-near',
        lat: -6.9,
        lng: 107.6,
        serviceRadiusKm: 10,
        deliveryFee: 0,
        minOrderAmount: null,
        operatingHours: {
          mon: { open: '08:00', close: '21:00', breakStart: '12:00', breakEnd: '13:00' },
        },
        holidays: [],
      };
      const routed = { ...address, latitude: -6.91, longitude: 107.61 };
      // Monday 2026-08-10, 12.30 WIB — inside the break.
      const onBreak = new Date('2026-08-10T05:30:00.000Z');

      beforeEach(() => {
        depots.depots = [shutDepot];
        jest.useFakeTimers({ now: onBreak, doNotFake: ['nextTick', 'setImmediate'] });
      });
      afterEach(() => {
        jest.useRealTimers();
      });

      it('withdraws express from the screen', async () => {
        const options = await service.deliveryOptions('depot-near');
        expect(options.expressEnabled).toBe(false);
        expect(options.slots).toHaveLength(2); // scheduled delivery is unaffected
      });

      it('refuses an express order rather than billing for it', async () => {
        await addToCart(20000, 1);
        await expect(
          service.checkout(customer, { deliveryAddress: routed, express: true }),
        ).rejects.toThrow(ExpressUnavailableError);
      });

      it('still accepts a scheduled order', async () => {
        await addToCart(20000, 1);
        const order = await service.checkout(customer, {
          deliveryAddress: routed,
          deliveryWindow: '09.00-11.00',
        });
        expect(order.deliveryWindow).toBe('09.00-11.00');
      });

      it('leaves express alone once the break is over', async () => {
        jest.setSystemTime(new Date('2026-08-10T06:30:00.000Z')); // 13.30 WIB
        await expect(service.deliveryOptions('depot-near')).resolves.toMatchObject({
          expressEnabled: true,
        });
      });

      // A directory blip must not quietly withdraw a paid upgrade the depot opted into.
      it('keeps express when the depot directory cannot answer', async () => {
        depots.unreachable = true;
        await expect(service.deliveryOptions('depot-near')).resolves.toMatchObject({
          expressEnabled: true,
        });
      });
    });
  });

  it('rejects checkout when the subtotal is below the depot minimum', async () => {
    depots.depots = [
      {
        id: 'depot-near',
        lat: -6.9,
        lng: 107.6,
        serviceRadiusKm: 10,
        deliveryFee: 7000,
        minOrderAmount: 50000,
      },
    ];
    await addToCart(20000, 1);
    await expect(
      service.checkout(customer, {
        deliveryAddress: { ...address, latitude: -6.91, longitude: 107.61 },
      }),
    ).rejects.toThrow(BelowMinimumOrderError);
  });

  /*
   * Fix 6 (promo-order-integration review): a promo discount is applied AFTER the minimum
   * is checked, per the owner's decision — a cart that cleared the minimum on the cart
   * screen (priced before any promo ran) must never be rejected at checkout just because a
   * promo then discounted it below that line.
   */
  it('Fix 6: a promo discount does not retroactively fail the minimum-order check', async () => {
    const productId = await addToCart(20000, 1); // pre-promo subtotal: 20000
    depots.depots = [
      {
        id: 'depot-near',
        lat: -6.9,
        lng: 107.6,
        serviceRadiusKm: 10,
        deliveryFee: 0,
        minOrderAmount: 15000, // cleared by the PRE-promo subtotal, not the post-promo one
      },
    ];
    promoAutoApply.quoteResult = {
      lines: [
        { productId, appliedRuleIds: ['r1'], unitPriceAfter: 5000, freeQty: 0, lineTotal: 5000 },
      ],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };

    const order = await service.checkout(customer, {
      deliveryAddress: { ...address, latitude: -6.91, longitude: 107.61 },
    });

    // Checkout succeeded (did not throw BelowMinimumOrderError) and still billed the
    // customer the POST-promo amount — only the ELIGIBILITY check moved to pre-promo.
    expect(order.subtotal).toBe(5000);
  });

  it('sends the catalog categoryId of each cart line to the promo quote (category-scoped rules can match)', async () => {
    const p = catalog.seed({ id: randomUUID(), basePrice: 20000, categoryId: 'cat-air' });
    await cartService.setItem(customer, p.id, 1, false);

    await service.checkout(customer, { deliveryAddress: address });

    expect(promoAutoApply.quoteCalls[0].lines).toEqual([
      { productId: p.id, categoryId: 'cat-air', quantity: 1, unitPrice: 20000, skipPromo: false },
    ]);
  });

  it('item 5 B: quotes AND redeems the voucher with the same lines, and no free BOGO row beside it', async () => {
    const p = catalog.seed({ id: randomUUID(), basePrice: 8000, categoryId: 'cat-air' });
    await cartService.setItem(customer, p.id, 4, false);
    promoAutoApply.quoteResult = {
      lines: [
        {
          productId: p.id,
          appliedRuleIds: ['bogo-1'],
          unitPriceAfter: 8000,
          freeQty: 1,
          lineTotal: 32000,
        },
      ],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };
    promo.quoteDiscount = 3200;

    await service.checkout(customer, {
      deliveryAddress: address,
      voucherCode: 'GALON10',
      voucherReplacesPromos: true,
    });

    const expected = [
      { productId: p.id, categoryId: 'cat-air', lineTotal: 32000, quantity: 4, unitPrice: 8000 },
    ];
    expect(promo.quoteCalls[0].lines).toEqual(expected);
    expect(promo.redeemCalls[0].lines).toEqual(expected);
    expect(promo.redeemCalls[0].channel).toBe('APP');
    expect(promo.redeemCalls[0].channel).not.toBe('COUNTER');
  });

  it('item 5 B: a voucher order sends the normal unitPrice, not the SPECIAL_PRICE one, to quote and redeem', async () => {
    const p = catalog.seed({ id: randomUUID(), basePrice: 7500, categoryId: 'cat-air' });
    await cartService.setItem(customer, p.id, 4, false);
    promoAutoApply.quoteResult = {
      lines: [{ productId: p.id, appliedRuleIds: ['special-1'], unitPriceAfter: 7000, freeQty: 0, lineTotal: 28000 }],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };
    promo.quoteDiscount = 2800;

    await service.checkout(customer, {
      deliveryAddress: address,
      voucherCode: 'GALON10',
      voucherReplacesPromos: true,
    });

    const expected = [{ productId: p.id, categoryId: 'cat-air', lineTotal: 30000, quantity: 4, unitPrice: 7500 }];
    expect(promo.quoteCalls[0].lines).toEqual(expected);
    expect(promo.redeemCalls[0].lines).toEqual(expected);
  });

  describe('item 5 #11 · order discount, gifts, first order', () => {
    const noLines = { lines: [], shippingAppliedRuleId: null, shippingFeeOverride: null };

    it('takes an ORDER_DISCOUNT off the goods, and records it in the audit call', async () => {
      await addToCart(20000, 2); // subtotal 40000
      promoAutoApply.quoteResult = {
        ...noLines,
        orderDiscountRuleId: 'r-order',
        orderDiscountAmount: 5000,
      };

      const order = await service.checkout(customer, { deliveryAddress: address });

      expect(order.discount).toBe(5000);
      expect(order.total).toBe(order.subtotal + order.deliveryFee - 5000);
      expect(promoAutoApply.applyCalls[0]).toMatchObject({
        orderDiscountRuleId: 'r-order',
        orderDiscountAmount: 5000,
      });
    });

    it('never lets membership + order discount together eat past the goods', async () => {
      await addToCart(20000, 1); // subtotal 20000
      membership.rate = 0.75; // 15000
      promoAutoApply.quoteResult = {
        ...noLines,
        orderDiscountRuleId: 'r-order',
        orderDiscountAmount: 10000,
      };

      const order = await service.checkout(customer, { deliveryAddress: address });

      expect(order.discount).toBe(20000); // capped at the goods, 25000 asked for
      expect(order.total).toBe(order.deliveryFee); // delivery is still paid
    });

    it('also applies to an agen, on top of the agen price', async () => {
      await addToCart(20000, 1);
      resellerDiscount.result = {
        active: true,
        discountPct: 10,
        flatGallonPriceIdr: 0,
        homeDepotId: 'depot-home',
      };
      promoAutoApply.quoteResult = {
        ...noLines,
        orderDiscountRuleId: 'r-order',
        orderDiscountAmount: 3000,
      };

      const order = await service.checkout(customer, { deliveryAddress: address });

      expect(order.discount).toBe(2000 + 3000);
    });

    it('does not record an order discount that is zero', async () => {
      await addToCart(20000, 1);
      promoAutoApply.quoteResult = {
        ...noLines,
        orderDiscountRuleId: 'r-order',
        orderDiscountAmount: 0,
      };
      await service.checkout(customer, { deliveryAddress: address });
      expect(promoAutoApply.applyCalls[0].orderDiscountRuleId).toBeNull();
    });

    const giftSetup = async () => {
      const trigger = await addToCart(8000, 4);
      const gift = catalog.seed({
        id: randomUUID(),
        basePrice: 8000,
        name: 'Botol 600ml',
        isGallon: true,
      });
      promoAutoApply.quoteResult = {
        ...noLines,
        gifts: [
          { promoRuleId: 'r-gift', productId: gift.id, quantity: 2, triggerProductId: trigger },
        ],
      };
      return { trigger, gift };
    };

    it('adds a BUNDLE_GIFT as a free row, reserves it, audits its value and does not charge delivery for it', async () => {
      const { trigger, gift } = await giftSetup();
      const withoutGift = (await service.checkout(customer, { deliveryAddress: address }))
        .deliveryFee;
      // 4 paid galons at 5000 each; the 2 free galons of the GIFT are not counted.
      expect(withoutGift).toBe(20000);

      // second customer so the replay guard does not return the first order
      const other = randomUUID();
      await cartService.setItem(other, trigger, 4, false);
      const order = await service.checkout(other, { deliveryAddress: address });

      expect(order.items).toHaveLength(2);
      expect(order.items[1]).toMatchObject({
        productId: gift.id,
        quantity: 2,
        unitPrice: 0,
        lineTotal: 0,
      });
      expect(order.subtotal).toBe(32000); // the gift adds nothing
      expect(order.deliveryFee).toBe(20000);
      const reserved = inventory.reserveCalls[inventory.reserveCalls.length - 1].items;
      expect(reserved).toEqual(expect.arrayContaining([{ productId: gift.id, quantity: 2 }]));
      expect(promoAutoApply.applyCalls[promoAutoApply.applyCalls.length - 1].gifts).toEqual([
        { promoRuleId: 'r-gift', productId: gift.id, value: 16000 },
      ]);
    });

    it('drops the gift, not the order, when only the gift is out of stock', async () => {
      const { gift } = await giftSetup();
      inventory.reserveErrorWhen = (items) =>
        items.some((i) => i.productId === gift.id) ? new InsufficientStockError() : null;

      const order = await service.checkout(customer, { deliveryAddress: address });

      expect(order.items).toHaveLength(1);
      expect(order.items[0].productId).not.toBe(gift.id);
      expect(inventory.reserveCalls).toHaveLength(1);
      expect(promoAutoApply.applyCalls[0].gifts).toEqual([]);
    });

    it('still rejects the order when the paid goods are short, gift or no gift', async () => {
      await giftSetup();
      inventory.reserveError = new InsufficientStockError();
      await expect(service.checkout(customer, { deliveryAddress: address })).rejects.toBeInstanceOf(
        InsufficientStockError,
      );
      expect(orders.rows).toHaveLength(0);
    });

    it('leaves a gift out when its product cannot be read, and carries on', async () => {
      const trigger = await addToCart(8000, 4);
      promoAutoApply.quoteResult = {
        ...noLines,
        gifts: [
          {
            promoRuleId: 'r-gift',
            productId: randomUUID(),
            quantity: 1,
            triggerProductId: trigger,
          },
        ],
      };
      const order = await service.checkout(customer, { deliveryAddress: address });
      expect(order.items).toHaveLength(1);
      expect(promoAutoApply.applyCalls[0].gifts).toEqual([]);
    });

    it('merges gifts for the same product from two rules into one row but audits each rule', async () => {
      const trigger = await addToCart(8000, 4);
      const gift = catalog.seed({ id: randomUUID(), basePrice: 5000 });
      promoAutoApply.quoteResult = {
        ...noLines,
        gifts: [
          { promoRuleId: 'r-a', productId: gift.id, quantity: 1, triggerProductId: trigger },
          { promoRuleId: 'r-b', productId: gift.id, quantity: 2, triggerProductId: trigger },
        ],
      };
      const order = await service.checkout(customer, { deliveryAddress: address });
      expect(order.items.filter((i) => i.productId === gift.id)).toHaveLength(1);
      expect(order.items.find((i) => i.productId === gift.id)).toMatchObject({
        quantity: 3,
        unitPrice: 0,
      });
      expect(promoAutoApply.applyCalls[0].gifts).toEqual([
        { promoRuleId: 'r-a', productId: gift.id, value: 5000 },
        { promoRuleId: 'r-b', productId: gift.id, value: 10000 },
      ]);
    });

    it('tells promo-service the customer is new only until they have an order', async () => {
      await addToCart(20000, 1);
      await service.checkout(customer, { deliveryAddress: address });
      expect(promoAutoApply.quoteCalls[0].firstOrder).toBe(true);

      await addToCart(20000, 1);
      await service.checkout(customer, { deliveryAddress: address });
      expect(promoAutoApply.quoteCalls[1].firstOrder).toBe(false);
    });

    it('treats a customer it cannot look up as not new', async () => {
      await addToCart(20000, 1);
      jest.spyOn(orders, 'customerLifetime').mockRejectedValueOnce(new Error('db down'));
      await service.checkout(customer, { deliveryAddress: address });
      expect(promoAutoApply.quoteCalls[0].firstOrder).toBe(false);
    });

    it('marks wholesale-priced lines skipPromo so a promo never touches them', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 10000 });
      await cartService.setItem(customer, p.id, 10, false);
      pricing.setTier('depot-home', p.id, 10, 8000);
      await service.checkout(customer, { deliveryAddress: address });
      expect(promoAutoApply.quoteCalls[0].lines[0]).toMatchObject({
        productId: p.id,
        skipPromo: true,
      });
    });
  });

  /*
   * Fix 3 + Fix 7 (promo-order-integration review): promo-service has no way to learn a
   * depot's own delivery fee, so nothing stops a SHIPPING_DISCOUNT rule's override from
   * RAISING it. The audit call still reports the raw override (promo-service's own audit
   * logic decides what to do with an override above the original fee) — only what the
   * customer is actually billed gets capped.
   */
  it('Fix 3: a shippingFeeOverride above the depot fee is capped, and the audit call reports it correctly', async () => {
    await addToCart(20000, 1); // 1 galon at depot-home (deliveryFee 5000)
    promoAutoApply.quoteResult = {
      lines: [],
      shippingAppliedRuleId: 'rule-shipping',
      shippingFeeOverride: 9000, // higher than depot-home's own 5000
    };

    const order = await service.checkout(customer, { deliveryAddress: address });

    expect(order.deliveryFee).toBe(5000); // capped at the depot's own fee, never 9000
    expect(promoAutoApply.applyCalls).toHaveLength(1);
    expect(promoAutoApply.applyCalls[0]).toMatchObject({
      orderId: order.id,
      shippingAppliedRuleId: 'rule-shipping',
      shippingFeeOverride: 9000,
      originalShippingFee: 5000,
      shippingUnits: 1,
    });
  });

  /*
   * Fix 1 + Fix 7 (promo-order-integration review): the first real round-trip test for a
   * BUY_X_GET_Y match through checkout() — the free row must reach the order's `items`,
   * inventory must be asked to reserve ONE summed line (not two, which would 1) send
   * inventory-service a shape it has never had to handle and 2) double up once consumeStock
   * runs against depot-service's `@@unique([itemId, orderId])`), and the audit call must
   * carry the correct `AutoApplyApplyInput`.
   */
  it('Fix 7: checkout() round-trips a BUY_X_GET_Y match (items, summed reserve, audit call)', async () => {
    const productId = await addToCart(8000, 4);
    promoAutoApply.quoteResult = {
      lines: [
        {
          productId,
          appliedRuleIds: ['bogo-1'],
          unitPriceAfter: 8000,
          freeQty: 1,
          lineTotal: 32000,
        },
      ],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };

    const order = await service.checkout(customer, { deliveryAddress: address });

    expect(order.items).toHaveLength(2);
    expect(order.items[0]).toMatchObject({ productId, quantity: 4, unitPrice: 8000 });
    expect(order.items[1]).toMatchObject({ productId, quantity: 1, unitPrice: 0 });

    // ONE summed reserve line (4 paid + 1 free), not two separate lines for the same product.
    expect(inventory.reserveCalls).toHaveLength(1);
    expect(inventory.reserveCalls[0].items).toEqual([{ productId, quantity: 5 }]);

    expect(promoAutoApply.applyCalls).toHaveLength(1);
    expect(promoAutoApply.applyCalls[0]).toMatchObject({
      orderId: order.id,
      lines: [
        {
          productId,
          unitPrice: 8000,
          quantity: 4,
          appliedRuleIds: ['bogo-1'],
          unitPriceAfter: 8000,
          freeQty: 1,
        },
      ],
    });
  });

  /*
   * C-1 (promo-order-integration review #2): a fix once moved the voucher `quote()` call onto
   * another subtotal than `redeem()`, so a voucher was quoted against one number and redeemed
   * against a different one. Since 2026-12-29 (one promo per order) both see the basket WITHOUT
   * the automatic promo: this asserts the exact subtotal every call carried.
   */
  it('C-1: quotes AND redeems a voucher on the same subtotal, the one without the automatic promo', async () => {
    const productId = await addToCart(10000, 10); // 100000
    // Without the voucher this rule would cut the subtotal to 80000.
    promoAutoApply.quoteResult = {
      lines: [
        {
          productId,
          appliedRuleIds: ['special-1'],
          unitPriceAfter: 8000,
          freeQty: 0,
          lineTotal: 80000,
        },
      ],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };
    promo.quoteDiscount = 10000; // 10% of 100000
    promo.quoteDiscountType = 'PERCENTAGE';

    const order = await service.checkout(customer, {
      deliveryAddress: address,
      voucherCode: 'HEMAT10',
      voucherReplacesPromos: true,
    });

    expect(order.subtotal).toBe(100000);
    // The invariant: quote and redeem see the IDENTICAL subtotal.
    expect(promo.quoteCalls).toHaveLength(1);
    expect(promo.quoteCalls[0].subtotal).toBe(100000);
    expect(promo.redeemCalls).toHaveLength(1);
    expect(promo.redeemCalls[0].subtotal).toBe(100000);
    expect(order.discount).toBe(10000);
    // Per-galon delivery fee (10 galons @ homeDepot's Rp5000), not hardcoded here — the
    // point of this test is the voucher's subtotal, not the shipping math.
    expect(order.total).toBe(order.subtotal + order.deliveryFee - order.discount);
  });

  /*
   * The stacking policy, locked. One promo per order (owner decision 2026-12-29, replacing the
   * earlier "a voucher composes with a promo"): a voucher replaces the automatic promos. A
   * membership tier still composes with either. These pin the ways that could over-discount.
   */
  it('stacking: a value voucher larger than the subtotal is capped there, never eating the delivery fee', async () => {
    const productId = await addToCart(10000, 1);
    promoAutoApply.quoteResult = {
      lines: [
        {
          productId,
          appliedRuleIds: ['special-1'],
          unitPriceAfter: 8000,
          freeQty: 0,
          lineTotal: 8000,
        },
      ],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };
    promo.quoteDiscount = 50000; // far above the 10000 subtotal
    promo.quoteDiscountType = 'FIXED';

    const order = await service.checkout(customer, {
      deliveryAddress: address,
      voucherCode: 'BESAR',
      voucherReplacesPromos: true,
    });

    expect(order.subtotal).toBe(10000);
    expect(order.discount).toBe(10000); // capped at the subtotal
    expect(order.total).toBe(order.deliveryFee); // goods free, delivery still paid
  });

  it('stacking: a FREE_SHIPPING voucher is quoted on, and capped by, the depot shipping fee, not the promo one', async () => {
    await addToCart(20000, 1); // 1 galon at depot-home (deliveryFee 5000)
    promoAutoApply.quoteResult = {
      lines: [],
      shippingAppliedRuleId: 'rule-shipping',
      shippingFeeOverride: 1000,
    };
    promo.quoteDiscount = 9000; // promo-service would cap this against the fee it was shown
    promo.quoteDiscountType = 'FREE_SHIPPING';

    const order = await service.checkout(customer, {
      deliveryAddress: address,
      voucherCode: 'ONGKIR',
      voucherReplacesPromos: true,
    });

    expect(promo.quoteCalls[0].shippingFee).toBe(5000); // the depot's fee, not the promo's 1000
    expect(promo.redeemCalls[0].shippingFee).toBe(5000);
    expect(order.deliveryFee).toBe(5000);
    expect(order.discount).toBe(5000); // never more than the shipping it waives
    expect(order.total).toBe(order.subtotal);
  });

  it('stacking: a rejected voucher rejects checkout even though a promo matched, and records no promo', async () => {
    const productId = await addToCart(10000, 1);
    promoAutoApply.quoteResult = {
      lines: [
        {
          productId,
          appliedRuleIds: ['special-1'],
          unitPriceAfter: 8000,
          freeQty: 0,
          lineTotal: 8000,
        },
      ],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };
    promo.rejectQuote = true;

    await expect(
      service.checkout(customer, { deliveryAddress: address, voucherCode: 'BASI', voucherReplacesPromos: true }),
    ).rejects.toBeInstanceOf(VoucherRejectedError);
    expect(promoAutoApply.applyCalls).toHaveLength(0);
  });

  it('rejects checkout when depots exist but none covers the address (out of service area)', async () => {
    depots.depots = [
      {
        id: 'depot-far',
        lat: -6.2,
        lng: 106.8,
        serviceRadiusKm: 5,
        deliveryFee: 7000,
        minOrderAmount: 50000,
      },
    ];
    await addToCart(20000, 1);
    await expect(
      service.checkout(customer, {
        deliveryAddress: { ...address, latitude: -6.91, longitude: 107.61 },
      }),
    ).rejects.toBeInstanceOf(OutOfServiceAreaError);
  });

  // These three used to assert fail-open (order placed with depotId null). That is
  // exactly the bug that lost live orders, so the contract flipped: no depot, no order.
  it('rejects checkout when the depot directory is unreachable', async () => {
    depots.unreachable = true;
    await addToCart(20000, 1);
    await expect(
      service.checkout(customer, {
        deliveryAddress: { ...address, latitude: -6.91, longitude: 107.61 },
      }),
    ).rejects.toBeInstanceOf(DepotUnavailableError);
  });

  it('rejects checkout when no depots are configured at all', async () => {
    depots.depots = [];
    await addToCart(20000, 1);
    await expect(
      service.checkout(customer, {
        deliveryAddress: { ...address, latitude: -6.91, longitude: 107.61 },
      }),
    ).rejects.toBeInstanceOf(DepotUnavailableError);
  });

  it('prices lines from the routed depot override, not the catalog base', async () => {
    depots.depots = [
      {
        id: 'depot-near',
        lat: -6.9,
        lng: 107.6,
        serviceRadiusKm: 10,
        deliveryFee: 5000,
        minOrderAmount: null,
      },
    ];
    const productId = await addToCart(20000, 2); // catalog base 20000
    pricing.setPrice('depot-near', productId, 22000); // this depot sells at 22000
    const order = await service.checkout(
      customer,
      { deliveryAddress: { ...address, latitude: -6.91, longitude: 107.61 } },
      'Bearer tok',
    );
    expect(order.items[0].unitPrice).toBe(22000);
    expect(order.subtotal).toBe(44000);
    expect(order.total).toBe(44000 + 5000 * 2); // 2 galons
  });

  it('applies an active depot pricing rule to the unit price at checkout', async () => {
    depots.depots = [
      {
        id: 'depot-near',
        lat: -6.9,
        lng: 107.6,
        serviceRadiusKm: 10,
        deliveryFee: 5000,
        minOrderAmount: null,
      },
    ];
    const productId = await addToCart(20000, 2); // catalog base 20000, no sellPrice override
    pricing.setRule('depot-near', productId, 'PERCENT', -10); // 10% off -> 18000
    const order = await service.checkout(
      customer,
      { deliveryAddress: { ...address, latitude: -6.91, longitude: 107.61 } },
      'Bearer tok',
    );
    expect(order.items[0].unitPrice).toBe(18000);
    expect(order.subtotal).toBe(36000);
    expect(order.total).toBe(36000 + 5000 * 2); // 2 galons
  });

  it('falls back to the catalog base price when the depot has no override', async () => {
    depots.depots = [
      {
        id: 'depot-near',
        lat: -6.9,
        lng: 107.6,
        serviceRadiusKm: 10,
        deliveryFee: 5000,
        minOrderAmount: null,
      },
    ];
    await addToCart(20000, 1); // no depot override set
    const order = await service.checkout(customer, {
      deliveryAddress: { ...address, latitude: -6.91, longitude: 107.61 },
    });
    expect(order.items[0].unitPrice).toBe(20000);
  });

  it('looks up depot prices for the depot the pin routed to', async () => {
    await addToCart(20000, 1);
    await service.checkout(customer, { deliveryAddress: address });
    expect(pricing.calls).toHaveLength(1);
    expect(pricing.calls[0].depotId).toBe(homeDepot.id);
  });

  const coordAddress: DeliveryAddressSnapshot = { ...address, latitude: -6.91, longitude: 107.61 };

  it("placeScheduled routes to a depot: reserves stock, uses depot pricing and the depot's discount rate", async () => {
    depots.depots = [
      {
        id: 'depot-near',
        lat: -6.9,
        lng: 107.6,
        serviceRadiusKm: 10,
        deliveryFee: 5000,
        minOrderAmount: null,
      },
    ];
    const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
    pricing.setPrice('depot-near', p.id, 22000); // depot sells at 22000

    const order = await service.placeScheduled(
      customer,
      [{ productId: p.id, quantity: 2 }],
      coordAddress,
    ); // 5% subscription discount — the depot's setting, env default in buildTestConfig

    expect(order.depotId).toBe('depot-near');
    expect(order.subtotal).toBe(44000); // 22000 × 2 (depot price, not catalog base)
    expect(order.discount).toBe(2200); // 5% of 44000
    expect(order.deliveryFee).toBe(5000 * 2); // 2 galons
    expect(order.total).toBe(44000 + 10000 - 2200);
    // routed → stock reserved for oversell prevention
    expect(inventory.reserveCalls).toHaveLength(1);
    expect(inventory.reserveCalls[0]).toMatchObject({ depotId: 'depot-near', orderId: order.id });
    expect(inventory.reserveCalls[0].items).toEqual([{ productId: p.id, quantity: 2 }]);
  });

  it('placeScheduled quotes the subscription discount against the ROUTED depot', async () => {
    // The rate used to be a 5% constant passed in by the sweep. It is a per-depot setting
    // now, so what matters is that the depot doing the delivery is the one asked.
    const config = buildTestConfig();
    const spy = jest.spyOn(config, 'subscriptionDiscountRate').mockReturnValue(0.1);
    const service = new OrderService(
      orders,
      cart,
      catalog,
      depots,
      pricing,
      loyalty,
      referral,
      membership,
      resellerDiscount,
      customerDirectory,
      notification,
      promo,
      promoAutoApply,
      inventory,
      cartService,
      config,
      recommendation,
      forecast,
      franchiseRevenue,
      gallonIssue,
      new FakeCashierShift(),
      new FakePaymentReversal(),
      buildOutbox(orders),
      new FakePaymentsOfOrders(),
    );
    depots.depots = [
      {
        id: 'depot-near',
        lat: -6.9,
        lng: 107.6,
        serviceRadiusKm: 10,
        deliveryFee: 0,
        minOrderAmount: null,
      },
    ];
    const p = catalog.seed({ id: randomUUID(), basePrice: 10000 });

    const order = await service.placeScheduled(
      customer,
      [{ productId: p.id, quantity: 2 }],
      coordAddress,
    );

    expect(spy).toHaveBeenCalledWith('depot-near');
    expect(order.discount).toBe(2000); // 10% of 20000, the depot's rate — not a fixed 5%
  });

  it('placeScheduled rejects an empty line list', async () => {
    await expect(service.placeScheduled(customer, [], coordAddress)).rejects.toBeInstanceOf(
      EmptyCartError,
    );
  });

  const deliver = async (): Promise<string> => {
    await addToCart(20000, 1);
    const order = await service.checkout(customer, { deliveryAddress: address });
    for (const s of [
      OrderStatus.CONFIRMED,
      OrderStatus.PREPARING,
      OrderStatus.DRIVER_ASSIGNED,
      OrderStatus.PICKED_UP,
      OrderStatus.ON_DELIVERY,
      OrderStatus.DELIVERED,
    ]) {
      await service.updateStatus(order.id, s, 'staff');
    }
    return order.id;
  };

  it('getReview returns null before a review exists, then the review once submitted', async () => {
    const orderId = await deliver();
    expect(await service.getReview(customer, orderId)).toBeNull();

    await service.reviewOrder(customer, orderId, { rating: 5, aspects: [], comment: 'Cepat' });
    const review = await service.getReview(customer, orderId);
    expect(review).toMatchObject({ rating: 5, comment: 'Cepat' });
  });

  it('getReview enforces ownership (404 for another customer)', async () => {
    const orderId = await deliver();
    await expect(service.getReview(randomUUID(), orderId)).rejects.toBeInstanceOf(
      OrderNotFoundError,
    );
  });

  it('recordRefund persists a refund amount and 404s on an unknown order', async () => {
    await addToCart(20000, 1);
    const order = await service.checkout(customer, { deliveryAddress: address });
    await expect(service.recordRefund(order.id, 15000)).resolves.toBeUndefined();
    await expect(service.recordRefund(randomUUID(), 15000)).rejects.toBeInstanceOf(
      OrderNotFoundError,
    );
  });
  describe('payment notices', () => {
    const place = async () => {
      await addToCart(20000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address });
      notification.calls.length = 0;
      return order;
    };

    it('tells the customer a refund was processed', async () => {
      const order = await place();
      await service.recordRefund(order.id, 15000);
      const call = notification.calls.find((c) => c.event === 'REFUND_PROCESSED');
      expect(call).toBeDefined();
      expect(call!.customerId).toBe(customer);
      expect(call!.vars).toMatchObject({ orderNumber: order.orderNumber, orderId: order.id });
      expect(call!.vars.amount).toContain('15.000');
    });

    it('adds refunds up: the second part-refund tells only the new part, a repeat says nothing', async () => {
      const order = await place();
      await service.recordRefund(order.id, 15000);
      await service.recordRefund(order.id, 20000);
      await service.recordRefund(order.id, 20000);
      const calls = notification.calls.filter((c) => c.event === 'REFUND_PROCESSED');
      expect(calls).toHaveLength(2);
      expect(calls[0]!.vars.amount).toContain('15.000');
      expect(calls[1]!.vars.amount).toContain('5.000');
    });

    it('tells the customer a payment failed, with the reason in words', async () => {
      const order = await place();
      await service.notifyPaymentEvent(order.id, 'FAILED', 20000, 'EXPIRED');
      const call = notification.calls.find((c) => c.event === 'PAYMENT_FAILED');
      expect(call!.customerId).toBe(customer);
      expect(call!.vars.reason).toBe('melewati batas waktu');
      await service.notifyPaymentEvent(order.id, 'FAILED', 20000, 'REJECTED');
      expect(notification.calls.filter((c) => c.event === 'PAYMENT_FAILED')[1]!.vars.reason).toBe(
        'bukti pembayaran tidak sesuai',
      );
    });

    it('reminds the customer what is still owed', async () => {
      const order = await place();
      await service.notifyPaymentEvent(order.id, 'REMINDER', 20000);
      const call = notification.calls.find((c) => c.event === 'PAYMENT_REMINDER');
      expect(call!.vars.amount).toContain('20.000');
    });

    it('tells the depot — not the buyer — that a receipt arrived', async () => {
      const order = await place();
      await service.notifyPaymentEvent(order.id, 'PROOF_UPLOADED', 20000);
      const call = notification.calls.find((c) => c.event === 'DEPOT_PAYMENT_PROOF');
      expect(call!.depotId).toBe(order.depotId);
      expect(call!.customerId).toBeNull();
    });

    it('tells the depot when money arrived but the order never confirmed', async () => {
      const order = await place();
      await service.notifyPaymentEvent(order.id, 'UNCONFIRMED', 20000);
      const call = notification.calls.find((c) => c.event === 'DEPOT_PAYMENT_UNCONFIRMED');
      expect(call!.depotId).toBe(order.depotId);
      expect(call!.customerId).toBeNull();
      expect(call!.vars.amount).toContain('20.000');
    });

    it('does not ask for payment on an order that was cancelled meanwhile', async () => {
      const order = await place();
      await service.cancel(customer, order.id);
      notification.calls.length = 0;
      await service.notifyPaymentEvent(order.id, 'REMINDER', 20000);
      await service.notifyPaymentEvent(order.id, 'FAILED', 20000, 'EXPIRED');
      expect(notification.calls).toHaveLength(0);
    });

    it('404s on an unknown order', async () => {
      await expect(service.notifyPaymentEvent(randomUUID(), 'REMINDER', 1)).rejects.toBeInstanceOf(
        OrderNotFoundError,
      );
    });
  });

  /*
   * An order priced from the CATALOG because the depot's own prices could not be read is a
   * money difference: the customer is billed at a number the depot did not set. It used to
   * leave no trace at all, so it surfaced weeks later at reconciliation with no way back to
   * the cause. Now it lands on the order's own timeline, where the person handling the
   * complaint can see it.
   */
  describe('catalog-price fallback leaves a trace', () => {
    it('notes on the order when the depot could not be priced', async () => {
      pricing.unavailable = true;
      const productId = await addToCart(20_000, 2);
      expect(productId).toBeDefined();

      const order = await service.checkout(customer, { deliveryAddress: address });

      const notes = orders.notes.filter((n) => n.id === order.id).map((n) => n.note);
      expect(notes.some((n) => n.includes('Harga dasar katalog'))).toBe(true);
      expect(notes.some((n) => n.includes('tidak terjangkau'))).toBe(true);
    });

    // A depot that priced normally leaves nothing behind — the note has to mean something.
    it('says nothing when the depot priced the order itself', async () => {
      await addToCart(20_000, 2);
      const order = await service.checkout(customer, { deliveryAddress: address });
      const notes = orders.notes.filter((n) => n.id === order.id).map((n) => n.note);
      expect(notes.some((n) => n.includes('Harga dasar katalog'))).toBe(false);
    });

    // Fail-open on the note itself: an order that is already placed and paid for must not
    // be unwound because the timeline write failed.
    it('does not unwind a placed order when the note cannot be written', async () => {
      pricing.unavailable = true;
      jest.spyOn(orders, 'appendNote').mockRejectedValue(new Error('db down'));
      await addToCart(20_000, 2);

      await expect(service.checkout(customer, { deliveryAddress: address })).resolves.toBeDefined();
    });
  });

  describe('assignDepot', () => {
    it('refuses an unknown order and an already-routed one', async () => {
      await expect(service.assignDepot(randomUUID(), 'depot-near')).rejects.toBeInstanceOf(
        OrderNotFoundError,
      );
      await addToCart(20_000, 1);
      const routed = await service.checkout(customer, { deliveryAddress: address });
      await expect(service.assignDepot(routed.id, routed.depotId!)).rejects.toBeInstanceOf(
        OrderAlreadyRoutedError,
      );
    });
  });

  // #34: the public "lacak pesanan" read. No depot, no customer — the token alone resolves it.
  describe('publicTracking', () => {
    it('refuses an unknown token, same as any other missing order', async () => {
      await expect(service.publicTracking('nope')).rejects.toBeInstanceOf(OrderNotFoundError);
    });

    it('generates a real token on checkout, and answers from it without touching OrderRecord', async () => {
      await addToCart(20_000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address });

      expect(order.trackingToken).toEqual(expect.any(String));
      expect(order.trackingToken!.length).toBeGreaterThan(15); // 16 random bytes, base64url

      const tracking = await service.publicTracking(order.trackingToken!);
      expect(tracking).toEqual({
        orderNumber: order.orderNumber,
        status: order.status,
        city: order.city,
        driverFirstName: null,
        estimatedArrivalAt: null,
        statusHistory: expect.arrayContaining([expect.objectContaining({ status: order.status })]),
      });
    });

    it('generates a different token for every order — never reused, never the order number', async () => {
      await addToCart(20_000, 1);
      const a = await service.checkout(customer, { deliveryAddress: address });
      await addToCart(20_000, 1);
      const b = await service.checkout(customer, { deliveryAddress: address });

      expect(a.trackingToken).not.toBe(b.trackingToken);
      expect(a.trackingToken).not.toBe(a.orderNumber);
    });

    it('lists only counter sales when the till asks for isWalkIn (the filter used to be dropped)', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 10000 });
      const sale = await service.walkInSale(
        { sub: 'kd-1', role: 'KEPALA_DEPOT', phone: '08', depotId: homeDepot.id } as never,
        { depotId: homeDepot.id, lines: [{ productId: p.id, quantity: 1 }] },
      );
      await addToCart(20_000, 1);
      const delivery = await service.checkout(customer, { deliveryAddress: address });
      const counter = await service.listAll({ isWalkIn: true });
      expect(counter.items.map((o) => o.id)).toContain(sale.id);
      expect(counter.items.map((o) => o.id)).not.toContain(delivery.id);
      expect((await service.listAll({})).items.map((o) => o.id)).toEqual(
        expect.arrayContaining([sale.id, delivery.id]),
      );
    });

    it('answers a walk-in sale the same way', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 10000 });
      const walkIn = await service.walkInSale(
        { sub: 'kd-1', role: 'KEPALA_DEPOT', phone: '08', depotId: homeDepot.id } as never,
        { depotId: homeDepot.id, lines: [{ productId: p.id, quantity: 1 }] },
      );
      const tracking = await service.publicTracking(walkIn.trackingToken!);
      expect(tracking.orderNumber).toBe(walkIn.orderNumber);
    });

    it('never carries the recipient name, phone or address — only what a stranger holding the link may see', async () => {
      await addToCart(20_000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address });
      const tracking = (await service.publicTracking(order.trackingToken!)) as unknown as Record<
        string,
        unknown
      >;

      for (const field of [
        'recipientName',
        'phone',
        'addressLine',
        'postalCode',
        'latitude',
        'longitude',
      ]) {
        expect(tracking[field]).toBeUndefined();
      }
    });

    // HD-4: the QRIS pay card of a WhatsApp order that still waits for its money.
    describe('the WhatsApp QRIS pay card', () => {
      const QRIS = 'https://files.example.invalid/qris/depot.png';
      const waOrder = async (method: 'CASH' | 'QRIS' | null = 'QRIS') => {
        await addToCart(20_000, 1);
        const order = await service.checkout(customer, { deliveryAddress: address });
        orders.rows.find((r) => r.id === order.id)!.waPaymentMethod = method;
        depots.qris.set(order.depotId!, QRIS);
        return order;
      };

      it('shows the depot QRIS and the total while the order is CREATED and unpaid', async () => {
        const order = await waOrder();
        const tracking = await service.publicTracking(order.trackingToken!);
        expect(tracking.waQris).toEqual({ amount: order.total, qrisImageUrl: QRIS, proofSent: false });
        expect(paymentsOfOrders.calls).toEqual([[order.id]]);
      });

      it('says a receipt is in once the PENDING payment carries one', async () => {
        const order = await waOrder();
        paymentsOfOrders.rows.set(order.id, {
          orderId: order.id,
          method: 'QRIS',
          status: 'PENDING',
          hasProof: true,
        });
        expect((await service.publicTracking(order.trackingToken!)).waQris?.proofSent).toBe(true);
      });

      it('still offers it after a FAILED payment, also one whose receipt staff rejected', async () => {
        const order = await waOrder();
        for (const hasProof of [false, true]) {
          paymentsOfOrders.rows.set(order.id, { orderId: order.id, method: 'QRIS', status: 'FAILED', hasProof });
          expect((await service.publicTracking(order.trackingToken!)).waQris?.proofSent).toBe(false);
        }
      });

      it('is left off once paid, once accepted, for cash, for app orders and without a QRIS', async () => {
        const paid = await waOrder();
        paymentsOfOrders.rows.set(paid.id, {
          orderId: paid.id,
          method: 'QRIS',
          status: 'PAID',
          hasProof: true,
        });
        const accepted = await waOrder();
        orders.rows.find((r) => r.id === accepted.id)!.status = OrderStatus.CONFIRMED;
        const cash = await waOrder('CASH');
        const app = await waOrder(null);
        const noQris = await waOrder();
        depots.qris.clear();
        for (const order of [paid, accepted, cash, app, noQris]) {
          const tracking = await service.publicTracking(order.trackingToken!);
          expect(tracking).not.toHaveProperty('waQris');
          expect(tracking.orderNumber).toBe(order.orderNumber);
        }
      });

      it('is left off, never an error, when payment-service cannot answer', async () => {
        const order = await waOrder();
        paymentsOfOrders.error = new Error('payment-service unreachable');
        const tracking = await service.publicTracking(order.trackingToken!);
        expect(tracking).not.toHaveProperty('waQris');
        expect(tracking.status).toBe(OrderStatus.CREATED);
      });

      it('is left off for an order with no depot', async () => {
        const order = await waOrder();
        orders.rows.find((r) => r.id === order.id)!.depotId = null;
        expect(await service.publicTracking(order.trackingToken!)).not.toHaveProperty('waQris');
        expect(paymentsOfOrders.calls).toEqual([]);
      });
    });
  });

  describe('trackingSubject (HD-4, internal)', () => {
    it('names the buyer, depot, status, WhatsApp method and total behind a link', async () => {
      await addToCart(20_000, 1);
      const order = await service.checkout(customer, { deliveryAddress: address });
      orders.rows.find((r) => r.id === order.id)!.waPaymentMethod = 'QRIS';
      await expect(service.trackingSubject(order.trackingToken!)).resolves.toEqual({
        orderId: order.id,
        customerId: order.customerId,
        depotId: order.depotId,
        status: OrderStatus.CREATED,
        waPaymentMethod: 'QRIS',
        total: order.total,
      });
    });

    it('refuses an unknown token', async () => {
      await expect(service.trackingSubject('nope')).rejects.toBeInstanceOf(OrderNotFoundError);
    });
  });
  /*
   * HD-14 hold drill: a quality hold stops every way of selling at the depot and every courier step
   * for its orders, lets the depot's people decide the accepted orders, and the day it ends
   * everything accepts again. A retest alone is depot-service's business (it never ends a hold).
   */
  describe('quality hold drill (HD-14)', () => {
    // A hold must bite at once in these walks; the cache has its own test below.
    beforeEach(() => {
      OrderService.heldCacheMs = 0;
    });
    afterEach(() => {
      OrderService.heldCacheMs = 5_000;
    });
    const hq = { sub: 'hq-1', role: 'HEAD_OFFICE' as never, phone: '08', depotId: null } as never;
    const otherDepot = { ...homeDepot, id: 'depot-other', lat: -7.5, lng: 108.2 };
    const hold = (on: boolean) => {
      depots.depots = [{ ...homeDepot, onHold: on }, otherDepot];
    };
    const sellAtCounter = async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      return service.walkInSale(
        { sub: 'op-1', role: 'KEPALA_DEPOT' as never, phone: '08', depotId: 'depot-home' },
        { depotId: 'depot-home', lines: [{ productId: product.id, quantity: 1 }] },
      );
    };
    const quote = () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      return service.quoteCounterBasket(null, 'depot-home', [{ productId: product.id, quantity: 1 }], null);
    };

    it('walks start -> every way of selling and moving refuses -> end -> all accept again', async () => {
      // Before: an order is accepted and waiting at the depot.
      await addToCart(20000, 1);
      const waiting = await service.checkout(customer, { deliveryAddress: address });
      await service.updateStatus(waiting.id, OrderStatus.CONFIRMED, 'staff');
      await service.updateStatus(waiting.id, OrderStatus.PREPARING, 'staff');

      hold(true);
      // 1. online checkout, scheduled orders
      await addToCart(20000, 1);
      await expect(service.checkout(customer, { deliveryAddress: address })).rejects.toBeInstanceOf(DepotOnHoldError);
      const line = [{ productId: catalog.seed({ id: randomUUID(), basePrice: 20000 }).id, quantity: 1 }];
      await expect(service.placeScheduled(customer, line, address, 'sub-key-1', randomUUID())).rejects.toBeInstanceOf(DepotOnHoldError);
      // 2. the counter, both the quote and the sale
      await expect(sellAtCounter()).rejects.toBeInstanceOf(DepotOnHoldError);
      await expect(quote()).rejects.toBeInstanceOf(DepotOnHoldError);
      // 3. courier steps for the order already accepted
      for (const to of [OrderStatus.DRIVER_ASSIGNED]) {
        await expect(service.updateStatus(waiting.id, to, 'staff')).rejects.toBeInstanceOf(DepotOnHoldError);
      }
      // 4. it waits in the "tertahan" list, for the depot's Kepala and head office, not for another depot
      expect((await service.heldOrders(undefined)).map((o) => o.id)).toEqual([waiting.id]);
      expect((await service.heldOrders(['depot-home'])).map((o) => o.id)).toEqual([waiting.id]);
      expect(await service.heldOrders(['depot-other'])).toEqual([]);
      // 5. nothing is cancelled for anyone; a person cancels through the ordinary path (reason "quality hold")
      const cancelled = await service.updateStatus(waiting.id, OrderStatus.CANCELLED, 'hq-1', 'quality hold');
      expect(cancelled.status).toBe(OrderStatus.CANCELLED);
      expect(await service.heldOrders(undefined)).toEqual([]);

      // The hold ends: everything accepts again.
      hold(false);
      await expect(sellAtCounter()).resolves.toBeDefined();
      await expect(quote()).resolves.toBeDefined();
      await addToCart(20000, 1);
      const again = await service.checkout(customer, { deliveryAddress: address });
      await service.updateStatus(again.id, OrderStatus.CONFIRMED, 'staff');
      await service.updateStatus(again.id, OrderStatus.PREPARING, 'staff');
      await expect(service.updateStatus(again.id, OrderStatus.DRIVER_ASSIGNED, 'staff')).resolves.toBeDefined();
      expect(hq).toBeDefined();
    });

    it('refuses to send an order to a held depot, by assign and by reroute', async () => {
      await addToCart(20000, 1);
      const placed = await service.checkout(customer, { deliveryAddress: address });
      // an unrouted order to assign, and a routed one to reroute away from the other depot
      hold(false);
      depots.depots = [homeDepot, { ...otherDepot, onHold: true }];
      const operator = { sub: 'hq-1', role: 'SUPER_ADMIN' as never, phone: '08', depotId: null };
      await expect(service.rerouteDepot(operator, placed.id, 'depot-other')).rejects.toBeInstanceOf(DepotOnHoldError);
      const row = orders.rows.find((r) => r.id === placed.id) as unknown as { depotId: string | null };
      row.depotId = null;
      await expect(service.assignDepot(placed.id, 'depot-other')).rejects.toBeInstanceOf(DepotOnHoldError);
    });

    it('fails closed for a sale and open for a courier when the directory cannot be read', async () => {
      await addToCart(20000, 1);
      const placed = await service.checkout(customer, { deliveryAddress: address });
      await service.updateStatus(placed.id, OrderStatus.CONFIRMED, 'staff');
      await service.updateStatus(placed.id, OrderStatus.PREPARING, 'staff');
      depots.unreachable = true;
      await expect(sellAtCounter()).rejects.toBeInstanceOf(DepotUnavailableError);
      // a courier on the road is not stopped by a directory blip
      await expect(service.updateStatus(placed.id, OrderStatus.DRIVER_ASSIGNED, 'staff')).resolves.toBeDefined();
      await expect(service.heldOrders(undefined)).rejects.toBeInstanceOf(DepotUnavailableError);
    });

    it('reuses the held-depot ids for a few seconds instead of downloading the directory on every call, and never caches an outage', async () => {
      OrderService.heldCacheMs = 5_000;
      hold(false);
      await addToCart(20000, 1);
      const placed = await service.checkout(customer, { deliveryAddress: address });
      await service.updateStatus(placed.id, OrderStatus.CONFIRMED, 'staff');
      await service.updateStatus(placed.id, OrderStatus.PREPARING, 'staff');
      const spy = jest.spyOn(depots, 'listActiveDepots');
      await sellAtCounter();
      await sellAtCounter();
      await service.updateStatus(placed.id, OrderStatus.DRIVER_ASSIGNED, 'staff');
      expect(spy).toHaveBeenCalledTimes(1);
      // a cached "not held" still lets sales through; a fresh service instance (or 5 s on) sees the hold
      jest.useFakeTimers().setSystemTime(Date.now() + 6_000);
      hold(true);
      await expect(sellAtCounter()).rejects.toBeInstanceOf(DepotOnHoldError);
      jest.useRealTimers();
      // an unreadable directory is retried at once, not remembered
      OrderService.heldCacheMs = 0;
      depots.unreachable = true;
      await expect(sellAtCounter()).rejects.toBeInstanceOf(DepotUnavailableError);
      depots.unreachable = false;
      hold(false);
      await expect(sellAtCounter()).resolves.toBeDefined();
    });

    it('neither pickup nor start can happen for a held depot, but delivery of what is out finishes', async () => {
      await addToCart(20000, 1);
      const placed = await service.checkout(customer, { deliveryAddress: address });
      for (const to of [OrderStatus.CONFIRMED, OrderStatus.PREPARING, OrderStatus.DRIVER_ASSIGNED]) {
        await service.updateStatus(placed.id, to, 'staff');
      }
      hold(true);
      await expect(service.updateStatus(placed.id, OrderStatus.PICKED_UP, 'staff')).rejects.toBeInstanceOf(DepotOnHoldError);
      hold(false);
      await service.updateStatus(placed.id, OrderStatus.PICKED_UP, 'staff');
      await service.updateStatus(placed.id, OrderStatus.ON_DELIVERY, 'staff');
      hold(true);
      // out for delivery: finishes normally
      await expect(service.updateStatus(placed.id, OrderStatus.DELIVERED, 'staff')).resolves.toBeDefined();
    });
  });
});

describe('OrderService franchise revenue on completion', () => {
  // Kept separate from the big lifecycle suite: this needs a routed depot WITH an owner,
  // which the shared setup deliberately does not have.
  const routedAddress = {
    recipientName: 'Budi',
    phone: '+628111',
    addressLine: 'Jl. Mawar 1',
    city: 'Bandung',
    province: 'Jawa Barat',
    postalCode: '40111',
    latitude: -6.9,
    longitude: 107.6,
    notes: null,
  };
  const depot = {
    id: 'depot-owned',
    lat: -6.9,
    lng: 107.6,
    serviceRadiusKm: 10,
    deliveryFee: 5000,
    minOrderAmount: null,
  };

  async function build(withOwner: boolean, ownershipType?: 'WARALABA' | 'HKP') {
    const orders = new InMemoryOrderRepository();
    const cart = new InMemoryCartRepository();
    const catalog = new FakeProductCatalog();
    const depots = new FakeDepotDirectory();
    const revenue = new FakeFranchiseRevenue();
    depots.depots = [depot];
    if (withOwner) depots.owners.set(depot.id, 'owner-9');
    if (ownershipType) depots.ownershipTypes.set(depot.id, ownershipType);
    const cartService = buildCartService(cart, catalog);
    // A second call is the same service after a restart: same database, nothing in memory.
    const restart = () =>
      new OrderService(
        orders,
        cart,
        catalog,
        depots,
        new FakeDepotPricing(),
        new FakeLoyaltyCoordination(),
        new FakeReferralCoordination(),
        new FakeMembership(),
        new FakeResellerDiscount(),
        new FakeCustomerDirectory(),
        new FakeNotification(),
        new FakePromo(),
        new FakePromoAutoApply(),
        new FakeInventory(),
        cartService,
        buildTestConfig(),
        new FakeRecommendationCoordination(),
        new FakeForecastCoordination(),
        revenue,
        new FakeGallonIssue(),
        new FakeCashierShift(),
        new FakePaymentReversal(),
        buildOutbox(orders),
        new FakePaymentsOfOrders(),
      );
    const service = restart();
    const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
    await cartService.setItem('cust-rev', product.id, 3, false);
    const order = await service.checkout('cust-rev', { deliveryAddress: routedAddress });
    const another = async () => {
      await cartService.setItem('cust-rev', product.id, 1, false);
      return service.checkout('cust-rev', { deliveryAddress: routedAddress });
    };
    return { service, order, revenue, depots, another, orders, restart };
  }

  afterEach(() => jest.restoreAllMocks());

  async function complete(service: OrderService, orderId: string): Promise<void> {
    for (const s of [
      OrderStatus.CONFIRMED,
      OrderStatus.PREPARING,
      OrderStatus.DRIVER_ASSIGNED,
      OrderStatus.PICKED_UP,
      OrderStatus.ON_DELIVERY,
      OrderStatus.DELIVERED,
      OrderStatus.COMPLETED,
    ]) {
      await service.updateStatus(orderId, s, 'staff', undefined, 'Bearer tok');
    }
  }

  it('credits the depot owner with the order total exactly once, and not before completion', async () => {
    const { service, order, revenue } = await build(true);
    await service.updateStatus(order.id, OrderStatus.CONFIRMED, 'staff', undefined, 'Bearer tok');
    expect(revenue.posted).toHaveLength(0);

    for (const s of [
      OrderStatus.PREPARING,
      OrderStatus.DRIVER_ASSIGNED,
      OrderStatus.PICKED_UP,
      OrderStatus.ON_DELIVERY,
      OrderStatus.DELIVERED,
      OrderStatus.COMPLETED,
    ]) {
      await service.updateStatus(order.id, s, 'staff', undefined, 'Bearer tok');
    }

    expect(revenue.posted).toHaveLength(1);
    expect(revenue.posted[0]).toMatchObject({
      orderId: order.id,
      orderNumber: order.orderNumber,
      franchiseOwnerId: 'owner-9',
      depotId: depot.id,
      amountIdr: order.total,
    });
  });

  /*
   * A franchise depot taking a 0% commission.
   *
   * `payout.service.ts:179` is `(await this.schemes.currentForDepot(depotId))?.pct ?? 0`, so a
   * WARALABA depot with no `commission_schemes` row accrues nothing for HQ — and the ledger
   * BALANCES, the statement PRINTS, and every number reconciles. There is no broken thing to
   * notice, only money that never arrived.
   *
   * This is the ownerId guard's other half: that one asks "is there a ledger to credit", this
   * one asks "is there a rate to credit it at", and for a franchise the answer is never zero.
   */
  it('alerts when a franchise depot books a 0% commission, because nothing else would show it', async () => {
    const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
    const { service, order, revenue } = await build(true);
    revenue.nextResult = { commissionPct: 0, schemeSet: false };

    await complete(service, order.id);

    expect(revenue.posted).toHaveLength(1);
    expect(alerted).toHaveBeenCalledTimes(1);
    const said = String((alerted.mock.calls[0]![0] as { exception: Error }).exception.message);
    expect(said).toContain(order.orderNumber);
    expect(said).toContain('commission_schemes');
    alerted.mockRestore();
  });

  /*
   * Per order it paged 30 times in two days (1-2 Dec) with the depot id blanked by the
   * redactor and no word on where the rate is set. Once a day, named, with the screen.
   */
  it('alerts once per depot per day, naming the depot and the screen that sets the rate', async () => {
    const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
    const { service, order, revenue, depots, another } = await build(true, 'WARALABA');
    depots.depots = [{ ...depot, name: 'Depot Jatiwaringin' }];
    revenue.nextResult = { commissionPct: 0, schemeSet: false };

    await complete(service, order.id);
    const second = await another();
    await complete(service, second.id);

    expect(revenue.posted).toHaveLength(2);
    expect(alerted).toHaveBeenCalledTimes(1);
    const said = String((alerted.mock.calls[0]![0] as { exception: Error }).exception.message);
    expect(said).toContain('Depot Jatiwaringin');
    expect(said).toContain('/hq/forms/commission');
    alerted.mockRestore();
  });

  /*
   * 4 Dec: paged 08:33 and again 09:27 WIB for the same depot, the 08:56 deploy between. The
   * once-a-day memory lived in the process, and every deploy restarts it.
   */
  it('stays once per depot per day across a restart', async () => {
    const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
    const { service, order, revenue, another, orders, restart } = await build(true, 'WARALABA');
    revenue.nextResult = { commissionPct: 0, schemeSet: false };

    await complete(service, order.id);
    const second = await another();
    await complete(restart(), second.id);

    expect(revenue.posted).toHaveLength(2);
    // The fake clock ticks a second per write; should it cross WIB midnight between the two,
    // the second order is a new day's first and alerting again is the rule.
    const day = (id: string) =>
      alerter.localDayKey(orders.rows.find((r) => r.id === id)!.statusChangedAt);
    expect(alerted).toHaveBeenCalledTimes(day(order.id) === day(second.id) ? 1 : 2);
    alerted.mockRestore();
  });

  it('still alerts, and books the revenue once, when the once-a-day question goes unanswered', async () => {
    const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
    const { service, order, revenue, orders } = await build(true, 'WARALABA');
    revenue.nextResult = { commissionPct: 0, schemeSet: false };
    jest.spyOn(orders, 'completedEarlier').mockRejectedValue(new Error('db down'));

    await complete(service, order.id);

    expect(revenue.posted).toHaveLength(1);
    expect(alerted).toHaveBeenCalledTimes(1);
    alerted.mockRestore();
  });

  // A new franchise can run at 0% until its agreement names a number.
  it('says nothing when HQ entered 0% on purpose', async () => {
    const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
    const { service, order, revenue } = await build(true, 'WARALABA');
    revenue.nextResult = { commissionPct: 0, schemeSet: true };
    await complete(service, order.id);
    expect(revenue.posted).toHaveLength(1);
    expect(alerted).not.toHaveBeenCalled();
    alerted.mockRestore();
  });

  it('says nothing when the franchise commission is a real rate', async () => {
    const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
    const { service, order, revenue } = await build(true);
    revenue.nextResult = { commissionPct: 15, schemeSet: true };
    await complete(service, order.id);
    expect(alerted).not.toHaveBeenCalled();
    alerted.mockRestore();
  });

  /*
   * The push fails OPEN, so `null` means the answer never arrived — payout being down is an
   * outage, and reporting it as a commission of zero would send somebody hunting a scheme row
   * that is probably right there.
   */
  it('does not report a commission finding when payout never answered', async () => {
    const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
    const { service, order, revenue } = await build(true);
    revenue.nextResult = null;
    await complete(service, order.id);
    expect(alerted).not.toHaveBeenCalled();
    alerted.mockRestore();
  });

  // An HKP depot legitimately takes 0%: HQ owns it, there is no commission to take.
  it('does not alert for a company-owned depot, where zero is the right answer', async () => {
    const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
    const { service, order } = await build(false, 'HKP');
    await complete(service, order.id);
    expect(alerted).not.toHaveBeenCalled();
    alerted.mockRestore();
  });

  it('posts nothing, and says nothing, for a company-owned depot', async () => {
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { service, order, revenue } = await build(false, 'HKP');
    await complete(service, order.id);
    expect(revenue.posted).toHaveLength(0);
    expect(logged).not.toHaveBeenCalled();
  });

  it('logs the defect when a FRANCHISE depot has no owner, instead of dropping the revenue silently', async () => {
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { service, order, revenue } = await build(false, 'WARALABA');
    await complete(service, order.id);
    expect(revenue.posted).toHaveLength(0);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining(order.orderNumber));
  });

  it('posts nothing when the depot directory is unreachable at completion time', async () => {
    const { service, order, revenue, depots } = await build(true);
    depots.unreachable = true; // after checkout routed the order, so only the owner lookup fails
    await complete(service, order.id);
    expect(revenue.posted).toHaveLength(0);
  });

  it('completes normally when the payout push throws', async () => {
    const { service, order, revenue } = await build(true);
    revenue.orderCompleted = async () => {
      throw new Error('payout down');
    };
    await expect(complete(service, order.id)).resolves.not.toThrow();
  });

});
