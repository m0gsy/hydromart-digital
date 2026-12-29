import { ForbiddenException } from '@nestjs/common';

import {
  CAPABILITY_KEY,
  IS_PUBLIC_KEY,
  InternalAuthGuard,
  ROLES_KEY,
  Role,
} from '@hydromart/platform';

import { OrderController } from '../../src/modules/order.controller';
import { OrderService } from '../../src/application/services/order.service';
import { EventRelayService } from '../../src/application/services/event-relay.service';
import { OutboxService } from '../../src/application/services/outbox.service';
import { SubscriptionService } from '../../src/application/services/subscription.service';

type Mocked = { [K in keyof OrderService]: jest.Mock };

// SUPER_ADMIN so the real assertDepotAccess / depotScopeIds guards are no-ops and we can
// exercise the controller's own mapping logic (the depot-lock branches live in @hydromart/platform).
const admin = { sub: 'admin-1', role: 'SUPER_ADMIN' } as never;
const customer = { sub: 'cust-1', role: 'CUSTOMER' } as never;

function makeService(): Mocked {
  return {
    checkout: jest.fn().mockResolvedValue({ id: 'o1' }),
    walkInSale: jest.fn().mockResolvedValue({ id: 'w1', isWalkIn: true }),
    // Pass-through unless a test says the caller may read counter notes.
    attachCounterNotes: jest.fn().mockImplementation(async (_user: unknown, orders: unknown[]) => [...orders]),
    publicTracking: jest.fn().mockResolvedValue({ orderNumber: 'HM-1', status: 'ON_DELIVERY' }),
    trackingSubject: jest.fn().mockResolvedValue({ orderId: 'o-1', customerId: 'c-1' }),
    quoteCounterBasket: jest.fn().mockResolvedValue({
      subtotal: 60000,
      discount: 15000,
      total: 45000,
      shippingFee: 0,
      agen: true,
      catalogFallback: null,
      promoUnavailable: true,
      items: [],
      promoGifts: { items: [], audit: [] },
      voucherCode: null,
      appliedPromos: [{ name: 'Jumat Berkah', effect: 'PRICE', amountIdr: 6000 }],
      firstOrder: true,
      firstOrderCapped: false,
    }),
    counterShiftSummary: jest.fn().mockResolvedValue({ orderCount: 3, revenueIdr: 90000 }),
    identifyCounterBuyer: jest.fn().mockResolvedValue({ customerId: 'buyer-9' }),
    voidCounterSale: jest.fn().mockResolvedValue({ id: 'w1', status: 'VOIDED' }),
    pickupHandover: jest.fn().mockResolvedValue({ id: 'p1', status: 'COMPLETED' }),
    expireAbandoned: jest.fn().mockResolvedValue({ cancelled: 3 }),
    listForCustomer: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
    countOpenForCustomer: jest.fn().mockResolvedValue(2),
    listAll: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
    heldOrders: jest.fn().mockResolvedValue([{ id: 'h1' }]),
    getAny: jest.fn().mockResolvedValue({ id: 'o1', depotId: 'd1', total: 42000 }),
    assignDepot: jest.fn().mockResolvedValue({ id: 'order-1', depotId: 'depot-a' }),
    rerouteDepot: jest.fn().mockResolvedValue({ id: 'order-1', depotId: 'depot-b' }),
    listCompletedPage: jest.fn(),
    sumDepotSales: jest.fn().mockResolvedValue(150000),
    depotCustomerAggregates: jest.fn(),
    customerOrdersAtDepot: jest.fn().mockResolvedValue([]),
    findOrderValues: jest.fn().mockResolvedValue([{ orderId: 'o1', total: 42000 }]),
    remindStaleCustomers: jest.fn().mockResolvedValue({ reminded: 4, failed: 0, ok: true }),
    requestReviews: jest.fn().mockResolvedValue({ asked: 3, skipped: 0, failed: 0, ok: true }),
    getForCustomer: jest.fn().mockResolvedValue({ id: 'o1', history: ['h1', 'h2'] }),
    cancel: jest.fn().mockResolvedValue({ id: 'o1', status: 'CANCELLED' }),
    taxPreview: jest.fn().mockResolvedValue({ amount: 2477, percent: 11 }),
    reschedule: jest
      .fn()
      .mockResolvedValue({ id: 'o1', scheduledFor: new Date('2026-09-01T04:00:00Z') }),
    repeat: jest.fn().mockResolvedValue({ items: ['x'] }),
    changeAddress: jest.fn().mockResolvedValue({ id: 'o1' }),
    getReview: jest.fn().mockResolvedValue(null),
    reviewOrder: jest.fn().mockResolvedValue({ id: 'r1' }),
    confirmPaid: jest.fn().mockResolvedValue({ id: 'o1', status: 'CONFIRMED' }),
    recordRefund: jest.fn().mockResolvedValue(undefined),
    notifyPaymentEvent: jest.fn().mockResolvedValue(undefined),
    ratingSummary: jest.fn().mockResolvedValue({ average: 4.5, count: 2 }),
    updateStatus: jest.fn().mockResolvedValue({ id: 'o1', status: 'DELIVERED' }),
    deliveryOptions: jest.fn().mockResolvedValue({ slots: [], expressFee: 0 }),
  } as unknown as Mocked;
}

describe('OrderController', () => {
  let service: Mocked;
  let controller: OrderController;
  let outbox: { processDue: jest.Mock; pending: jest.Mock; pendingRevenue: jest.Mock };
  let subscriptions: { list: jest.Mock };

  let eventRelay: { processDue: jest.Mock };

  beforeEach(() => {
    subscriptions = { list: jest.fn().mockResolvedValue([]) };
    service = makeService();
    outbox = {
      processDue: jest.fn().mockResolvedValue({ claimed: 2, delivered: 2, failed: 0, dead: 0 }),
      pending: jest.fn().mockResolvedValue({ PENDING: 1, DONE: 9, DEAD: 0 }),
      pendingRevenue: jest.fn().mockResolvedValue(2),
    };
    eventRelay = { processDue: jest.fn().mockResolvedValue({ claimed: 1, delivered: 1, failed: 0, pruned: 0, stuck: 0, ok: true }) };
    controller = new OrderController(
      service as unknown as OrderService,
      outbox as unknown as OutboxService,
      eventRelay as unknown as EventRelayService,
      subscriptions as unknown as SubscriptionService,
    );
  });

  it('answers a PDP export with one person’s orders (F-019)', async () => {
    const exportPerson = jest.fn().mockResolvedValue({ items: [], truncated: false });
    Object.assign(service, { exportPerson });
    await expect(controller.pdpExport({ customerId: 'c1' })).resolves.toEqual({ items: [], truncated: false });
    expect(exportPerson).toHaveBeenCalledWith('c1');
  });

  it('HD-17B: the scheduler sweep sends the owed order webhook events', async () => {
    await expect(controller.processEventOutbox()).resolves.toMatchObject({ delivered: 1, ok: true });
    expect(eventRelay.processDue).toHaveBeenCalledTimes(1);
  });

  const address = {
    recipientName: 'Budi',
    phone: '0811',
    addressLine: 'Jl 1',
    city: 'Bandung',
    province: 'Jabar',
  };

  it('checkout: maps address nullish fields, voucher and window, forwards the token', async () => {
    const dto = { deliveryAddress: address } as never;
    await expect(controller.checkout(customer, dto, 'Bearer t')).resolves.toEqual({ id: 'o1' });
    const [customerId, payload, authorization] = service.checkout.mock.calls[0];
    expect(customerId).toBe('cust-1');
    expect(authorization).toBe('Bearer t');
    expect(payload.deliveryAddress).toMatchObject({
      postalCode: null,
      latitude: null,
      longitude: null,
      notes: null,
    });
    expect(payload.voucherCode).toBeNull();
    expect(payload.deliveryWindow).toBeNull();
    expect(payload.idempotencyKey).toBeNull();
  });

  // One promo per order: dropped here, every voucher order from the current app would be refused
  // as if it came from an old build.
  it('checkout: forwards voucherReplacesPromos, and reads its absence as an older app', async () => {
    const dto = { deliveryAddress: address, voucherCode: 'HEMAT' };
    await controller.checkout(customer, { ...dto, voucherReplacesPromos: true } as never, 'Bearer t');
    await controller.checkout(customer, dto as never, 'Bearer t');
    expect(service.checkout.mock.calls.map((c) => c[1].voucherReplacesPromos)).toEqual([true, false]);
  });

  // B-13: the key only ever arrives as a header, so this hand-off is the whole of the
  // wiring — if it is dropped here, every guard behind it is dead code.
  it('checkout: forwards the Idempotency-Key header to the service', async () => {
    const dto = { deliveryAddress: address } as never;
    await controller.checkout(customer, dto, 'Bearer t', 'attempt-1');
    expect(service.checkout.mock.calls[0][1].idempotencyKey).toBe('attempt-1');
  });

  // "Ambil sendiri": exactly one of the two arrives, and the other is left absent, never null,
  // so the service's "pickup xor address" check reads the same thing the client sent.
  it('checkout: a pick-up carries who collects and from where, and no address', async () => {
    const dto = {
      pickup: { depotId: 'd1', recipientName: 'Budi', phone: '0811' },
      voucherCode: 'HEMAT',
    } as never;
    await controller.checkout(customer, dto, 'Bearer t');
    const payload = service.checkout.mock.calls[0][1];
    expect(payload.pickup).toEqual({ depotId: 'd1', recipientName: 'Budi', phone: '0811' });
    expect(payload.deliveryAddress).toBeUndefined();
    expect(payload.voucherCode).toBe('HEMAT');
  });

  it('checkout: a delivery sends no pickup', async () => {
    await controller.checkout(customer, { deliveryAddress: address } as never, 'Bearer t');
    expect(service.checkout.mock.calls[0][1].pickup).toBeUndefined();
  });

  it('pickup-handover: hands the order over as the signed-in staff member, with the empties count', async () => {
    const staff = { sub: 'op-1', role: 'KEPALA_DEPOT', depotId: 'd1' } as never;
    await expect(
      controller.pickupHandover(staff, 'ord-1', { emptiesReturned: 2 } as never, 'Bearer t'),
    ).resolves.toEqual({ id: 'p1', status: 'COMPLETED' });
    expect(service.pickupHandover).toHaveBeenCalledWith(staff, 'ord-1', { emptiesReturned: 2 }, 'Bearer t');
  });

  it('pickup-handover: an omitted count reaches the service as null, never undefined', async () => {
    const staff = { sub: 'op-1', role: 'KEPALA_DEPOT', depotId: 'd1' } as never;
    await controller.pickupHandover(staff, 'ord-1', {} as never);
    expect(service.pickupHandover).toHaveBeenLastCalledWith(staff, 'ord-1', { emptiesReturned: null }, undefined);
  });

  it('pickup-handover: is the counter\'s own door — the same capability as ringing up a sale', () => {
    const handler = OrderController.prototype.pickupHandover;
    expect(Reflect.getMetadata(CAPABILITY_KEY, handler)).toBe('walkInSale');
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
  });

  it('walk-in: forwards the Idempotency-Key header to the service', async () => {
    const staff = { sub: 'op-1', role: 'KEPALA_DEPOT', depotId: 'd1' } as never;
    const dto = { depotId: 'd1', lines: [{ productId: 'p1', quantity: 2 }] } as never;
    await controller.walkIn(staff, dto, 'Bearer t', 'till-1');
    expect(service.walkInSale.mock.calls[0][1].idempotencyKey).toBe('till-1');
  });

  /**
   * C12 · the quote route prices, it does not sell.
   *
   * The response is flattened to the *Idr shape the cashier screen reads, and the screen
   * uses `totalIdr` for the cash-short guard and the change — the two numbers that used to
   * come from the screen's own sum of shelf prices and therefore disagreed with the
   * receipt.
   */
  /**
   * C11: the address is mapped field by field like checkout, so an optional DTO field
   * cannot arrive as `undefined` in a column the snapshot declares nullable-but-present.
   */
  it('walk-in: carries a delivery address through, nulling its optional fields', async () => {
    const staff = { sub: 'op-1', role: 'KEPALA_DEPOT', depotId: 'd1' } as never;
    const dto = {
      depotId: 'depot-1',
      lines: [{ productId: 'p1', quantity: 1 }],
      deliveryAddress: {
        recipientName: 'Budi',
        phone: '08123',
        addressLine: 'Jl. Merdeka 10',
        city: 'Bandung',
        province: 'Jawa Barat',
      },
    } as never;

    await controller.walkIn(staff, dto, 'Bearer t');

    expect(service.walkInSale.mock.calls[0][1].deliveryAddress).toEqual({
      recipientName: 'Budi',
      phone: '08123',
      addressLine: 'Jl. Merdeka 10',
      city: 'Bandung',
      province: 'Jawa Barat',
      postalCode: null,
      latitude: null,
      longitude: null,
      notes: null,
    });
  });

  const cashier = { sub: 'op-1', role: 'KEPALA_DEPOT', depotId: 'depot-1' } as never;

  it("walk-in: stores the cashier's note trimmed, and nothing for a blank one", async () => {
    const staff = { sub: 'op-1', role: 'KEPALA_DEPOT', depotId: 'd1' } as never;
    const base = { depotId: 'd1', lines: [{ productId: 'p1', quantity: 1 }] };
    await controller.walkIn(staff, { ...base, counterNote: '  bayar sisanya besok  ' } as never, 'Bearer t');
    expect(service.walkInSale.mock.calls.at(-1)![1].counterNote).toBe('bayar sisanya besok');
    await controller.walkIn(staff, { ...base, counterNote: '   ' } as never, 'Bearer t');
    expect(service.walkInSale.mock.calls.at(-1)![1].counterNote).toBeNull();
  });

  it('held: lists the orders a quality hold is holding, inside the depot scope of the caller (HD-14)', async () => {
    await expect(controller.held(admin, 'd1')).resolves.toEqual([{ id: 'h1' }]);
    expect(service.heldOrders).toHaveBeenCalledWith(['d1']);
    await controller.held(admin);
    expect(service.heldOrders).toHaveBeenLastCalledWith(undefined);
  });

  it('walk-in: gives the note back to the cashier who rang it up', async () => {
    const staff = { sub: 'op-1', role: 'KEPALA_DEPOT', depotId: 'd1' } as never;
    service.attachCounterNotes.mockResolvedValueOnce([{ id: 'w1', isWalkIn: true, counterNote: 'titip' }]);
    const dto = { depotId: 'd1', lines: [{ productId: 'p1', quantity: 1 }], counterNote: 'titip' } as never;
    await expect(controller.walkIn(staff, dto, 'Bearer t')).resolves.toEqual({
      id: 'w1',
      isWalkIn: true,
      counterNote: 'titip',
    });
    expect(service.attachCounterNotes).toHaveBeenCalledWith(staff, [{ id: 'w1', isWalkIn: true }]);
  });

  it('listManaged: attaches notes to the page without losing its paging fields', async () => {
    service.listAll.mockResolvedValueOnce({ items: [{ id: 'o1' }], nextCursor: 'c2' });
    service.attachCounterNotes.mockResolvedValueOnce([{ id: 'o1', counterNote: 'titip' }]);
    await expect(controller.listManaged(admin, { limit: 10 } as never)).resolves.toEqual({
      items: [{ id: 'o1', counterNote: 'titip' }],
      nextCursor: 'c2',
    });
    expect(service.attachCounterNotes).toHaveBeenCalledWith(admin, [{ id: 'o1' }]);
  });

  it('getManaged: attaches the note after the depot access check, never before', async () => {
    const order: string[] = [];
    service.getAny.mockResolvedValueOnce({ id: 'o1', depotId: 'd1' });
    service.attachCounterNotes.mockImplementationOnce(async (_u: unknown, o: unknown[]) => {
      order.push('attach');
      return [...o];
    });
    await controller.getManaged(admin, 'o1');
    expect(order).toEqual(['attach']);
  });

  it('getManaged: a caller refused for that depot never reaches the note lookup', async () => {
    service.getAny.mockResolvedValueOnce({ id: 'o1', depotId: 'other-depot' });
    const scoped = { sub: 'm-1', role: 'MANAGER', depotId: 'd1', depotIds: ['d1'] } as never;
    await expect(controller.getManaged(scoped, 'o1')).rejects.toThrow();
    expect(service.attachCounterNotes).not.toHaveBeenCalled();
  });

  it('quotes a counter basket without a phone anywhere in the request', async () => {
    const dto = {
      depotId: 'depot-1',
      lines: [{ productId: 'p1', quantity: 3 }],
      customerId: 'buyer-9',
      voucherCode: 'HEMAT10',
    } as never;

    await expect(controller.walkInQuote(cashier, dto, 'Bearer t')).resolves.toEqual({
      subtotalIdr: 60000,
      discountIdr: 15000,
      totalIdr: 45000,
      // C11: a pick-up quotes zero ongkir, and says so rather than omitting it.
      shippingIdr: 0,
      agen: true,
      catalogFallback: null,
      promoUnavailable: true,
      firstOrder: true,
      firstOrderCapped: false,
      appliedPromos: [{ name: 'Jumat Berkah', effect: 'PRICE', amountIdr: 6000 }],
      freeItems: [],
    });
    expect(service.quoteCounterBasket).toHaveBeenCalledWith(
      'buyer-9',
      'depot-1',
      [{ productId: 'p1', quantity: 3 }],
      'HEMAT10',
      'Bearer t',
      // C11: pick-up unless the cashier sent an address.
      false,
      // The daily first-order ceiling is per cashier, so the quote is told who is asking.
      'op-1',
    );
  });

  it('quotes an unidentified basket as anonymous rather than guessing a buyer', async () => {
    const dto = { depotId: 'depot-1', lines: [{ productId: 'p1', quantity: 1 }] } as never;
    await controller.walkInQuote(cashier, dto, 'Bearer t');
    expect(service.quoteCounterBasket).toHaveBeenCalledWith(
      null,
      'depot-1',
      [{ productId: 'p1', quantity: 1 }],
      null,
      'Bearer t',
      false,
      'op-1',
    );
  });

  it("reads the cashier's own shift tally for the caller, from the shift's opening time", async () => {
    const staff = { sub: 'op-1', role: 'KEPALA_DEPOT', depotId: 'depot-1' } as never;
    const result = await controller.walkInShiftSummary(staff, {
      depotId: 'depot-1',
      from: '2026-10-23T01:00:00.000Z',
    });
    expect(result).toEqual({ orderCount: 3, revenueIdr: 90000 });
    expect(service.counterShiftSummary).toHaveBeenCalledWith(
      staff,
      'depot-1',
      new Date('2026-10-23T01:00:00.000Z'),
    );
  });

  // The one route that may mint an account, and it only runs when the cashier taps.
  it('identifies a buyer on request, and only on request', async () => {
    const dto = { depotId: 'depot-1', phone: '08123', name: 'Budi' } as never;
    await expect(controller.walkInIdentify(dto, 'Bearer t')).resolves.toEqual({
      customerId: 'buyer-9',
    });
    expect(service.identifyCounterBuyer).toHaveBeenCalledWith(
      'depot-1',
      '08123',
      'Budi',
      'Bearer t',
    );
  });

  it('passes a null name rather than an empty one', async () => {
    const dto = { depotId: 'depot-1', phone: '08123' } as never;
    await controller.walkInIdentify(dto, 'Bearer t');
    expect(service.identifyCounterBuyer).toHaveBeenCalledWith('depot-1', '08123', null, 'Bearer t');
  });

  it('walk-in: forwards the lines and nulls the optional buyer fields', async () => {
    const staff = { sub: 'op-1', role: 'KEPALA_DEPOT', depotId: 'd1' } as never;
    const dto = { depotId: 'd1', lines: [{ productId: 'p1', quantity: 2 }] } as never;
    await expect(controller.walkIn(staff, dto, 'Bearer t')).resolves.toEqual({
      id: 'w1',
      isWalkIn: true,
    });
    const [user, payload, authorization] = service.walkInSale.mock.calls[0];
    expect(user).toBe(staff);
    expect(authorization).toBe('Bearer t');
    expect(payload).toEqual({
      depotId: 'd1',
      lines: [{ productId: 'p1', quantity: 2 }],
      customerId: null,
      customerName: null,
      customerPhone: null,

      // C11: absent means pick-up, which is the counter behaviour that was always here.

      deliveryAddress: null,
      voucherCode: null,
      idempotencyKey: null,
      emptiesReturned: null,
      expectedTotalIdr: null,
      counterNote: null,
    });
  });

  it('walk-in: forwards emptiesReturned (#27) when the cashier recorded one', async () => {
    const staff = { sub: 'op-1', role: 'KEPALA_DEPOT', depotId: 'd1' } as never;
    const dto = {
      depotId: 'd1',
      lines: [{ productId: 'p1', quantity: 2 }],
      emptiesReturned: 2,
    } as never;
    await controller.walkIn(staff, dto, 'Bearer t');
    const [, payload] = service.walkInSale.mock.calls[0];
    expect(payload).toMatchObject({ emptiesReturned: 2 });
  });

  // `now` comes from the controller, not the client: a cashier who could name the moment
  // could reopen yesterday's drawer.
  it('walk-in void: stamps the server clock and forwards the reason + token', async () => {
    const staff = { sub: 'op-1', role: 'KEPALA_DEPOT', depotId: 'd1' } as never;
    const before = Date.now();
    await controller.voidWalkIn(staff, 'ord-1', { reason: 'Salah ukuran' } as never, 'Bearer t');
    const [user, id, reason, now, authorization] = service.voidCounterSale.mock.calls[0];
    expect([user, id, reason, authorization]).toEqual([staff, 'ord-1', 'Salah ukuran', 'Bearer t']);
    expect((now as Date).getTime()).toBeGreaterThanOrEqual(before);
  });

  it('walk-in: passes an identified buyer through', async () => {
    const staff = { sub: 'op-1', role: 'KEPALA_DEPOT', depotId: 'd1' } as never;
    const dto = {
      depotId: 'd1',
      lines: [{ productId: 'p1', quantity: 1 }],
      customerId: 'c9',
      customerName: 'Budi',
      customerPhone: '0812',
    } as never;
    await controller.walkIn(staff, dto, undefined);
    expect(service.walkInSale.mock.calls.at(-1)?.[1]).toMatchObject({
      customerId: 'c9',
      customerName: 'Budi',
      customerPhone: '0812',
    });
  });

  it('checkout: preserves supplied voucher, window and optional address fields', async () => {
    const dto = {
      deliveryAddress: {
        ...address,
        postalCode: '40111',
        latitude: -6.9,
        longitude: 107.6,
        notes: 'n',
      },
      voucherCode: 'HEMAT',
      deliveryWindow: 'MORNING',
    } as never;
    await controller.checkout(customer, dto);
    const [, payload, authorization] = service.checkout.mock.calls[0];
    expect(authorization).toBeUndefined();
    expect(payload.voucherCode).toBe('HEMAT');
    expect(payload.deliveryWindow).toBe('MORNING');
    expect(payload.deliveryAddress).toMatchObject({ postalCode: '40111', notes: 'n' });
  });

  it('expireAbandoned: passes a positive minutes override, else undefined', async () => {
    await expect(controller.expireAbandoned(admin, 'Bearer t', '30')).resolves.toEqual({
      cancelled: 3,
    });
    expect(service.expireAbandoned).toHaveBeenCalledWith('admin-1', 'Bearer t', 30);
    await controller.expireAbandoned(admin, undefined, '0');
    expect(service.expireAbandoned).toHaveBeenLastCalledWith('admin-1', undefined, undefined);
    await controller.expireAbandoned(admin);
    expect(service.expireAbandoned).toHaveBeenLastCalledWith('admin-1', undefined, undefined);
  });

  it('list: scopes to the current customer', async () => {
    await controller.list(customer, { limit: 20 } as never);
    expect(service.listForCustomer).toHaveBeenCalledWith('cust-1', { limit: 20 });
  });

  it('listManaged: applies the depot scope filter (undefined for SUPER_ADMIN)', async () => {
    await controller.listManaged(admin, { depotId: 'd9', limit: 10 } as never);
    expect(service.listAll).toHaveBeenCalledWith({ depotIds: ['d9'], limit: 10 });
  });

  // UAT-M28-14: a courier token used to list every depot's orders — customer names,
  // addresses and phone numbers across the whole network — from a device in the field.
  it('listManaged: pins a courier to their own depot, ignoring any ?depotId', async () => {
    const driver = { sub: 'drv-1', role: Role.STAFF_DEPOT, depotId: 'depot-a' } as never;
    await controller.listManaged(driver, { depotId: 'depot-b', limit: 10 } as never);
    expect(service.listAll).toHaveBeenCalledWith({ depotIds: ['depot-a'], limit: 10 });
  });

  it('listManaged: refuses a courier whose token carries no depot', async () => {
    const orphan = { sub: 'drv-2', role: Role.STAFF_DEPOT, depotId: null } as never;
    await expect(controller.listManaged(orphan, { limit: 10 } as never)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(service.listAll).not.toHaveBeenCalled();
  });

  it('listManaged: lets HQ read the unrouted tray but refuses a depot-scoped caller', async () => {
    await controller.listManaged(admin, { unrouted: true, limit: 10 } as never);
    expect(service.listAll).toHaveBeenCalledWith({
      unrouted: true,
      limit: 10,
      depotIds: undefined,
    });

    const manager = { sub: 'mgr-1', role: Role.MANAGER, depotIds: ['depot-a'] } as never;
    await expect(
      controller.listManaged(manager, { unrouted: true, limit: 10 } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  // CA-2-56: a separate route from the assignment — filling a blank and moving a live order
  // are different acts, and one of them touches two depots' stock.
  it('rerouteDepot: hands the order, the NEW depot and the bearer to the service', async () => {
    await controller.rerouteDepot('order-1', { depotId: 'depot-b' }, admin, 'Bearer tok');
    // The caller travels too: the move is scoped to the depot the order is LEAVING.
    expect(service.rerouteDepot).toHaveBeenCalledWith(admin, 'order-1', 'depot-b', 'Bearer tok');
  });

  it('assignDepot: hands the order, depot and bearer to the service', async () => {
    // K2.7: the bearer travels because assigning a depot now reserves its stock, and
    // depot-service's reserve is authenticated exactly like the checkout one.
    await controller.assignDepot('order-1', { depotId: 'depot-a' }, 'Bearer tok');
    expect(service.assignDepot).toHaveBeenCalledWith('order-1', 'depot-a', 'Bearer tok');
  });

  it('getManaged: loads the order then passes the depot access check', async () => {
    await expect(controller.getManaged(admin, 'o1')).resolves.toMatchObject({ id: 'o1' });
    expect(service.getAny).toHaveBeenCalledWith('o1');
  });

  it('internalCompleted: maps orders, rounds totals, defaults cursor/limit', async () => {
    service.listCompletedPage.mockResolvedValue({
      orders: [
        {
          id: 'o1',
          customerId: 'c1',
          depotId: 'd1',
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
          total: 42000.7,
          items: [
            { productId: 'p1', productName: 'Galon', sku: 'G19', unit: 'Galon', quantity: 2, unitPrice: 20000 },
          ],
        },
      ],
      nextCursor: 'cur2',
    });
    const out = await controller.internalCompleted();
    expect(service.listCompletedPage).toHaveBeenCalledWith(null, undefined);
    expect(out.nextCursor).toBe('cur2');
    expect(out.orders[0]).toMatchObject({ id: 'o1', completedAt: expect.any(Date), total: 42001 });
    expect(out.orders[0].items[0]).toEqual({
      productId: 'p1',
      productName: 'Galon',
      sku: 'G19',
      unit: 'Galon',
      quantity: 2,
      // Flow 7c: the price travels, so a promo's free row (0) can be told from what was ordered.
      unitPrice: 20000,
    });
  });

  it('internalCompleted: forwards an explicit cursor and numeric limit', async () => {
    service.listCompletedPage.mockResolvedValue({ orders: [], nextCursor: null });
    await controller.internalCompleted('cur1', '50');
    expect(service.listCompletedPage).toHaveBeenCalledWith('cur1', 50);
  });

  it('internalDepotSales: returns the summed total for the range', async () => {
    const out = await controller.internalDepotSales('d1', '2026-01-01', '2026-02-01');
    expect(out).toEqual({ depotId: 'd1', totalIdr: 150000 });
    const [depotId, from, to] = service.sumDepotSales.mock.calls[0];
    expect(depotId).toBe('d1');
    expect(from).toBeInstanceOf(Date);
    expect(to).toBeInstanceOf(Date);
  });

  it('internalDepotCustomers: maps aggregates, rounds spend and serialises dates (null-safe)', async () => {
    service.depotCustomerAggregates.mockResolvedValue([
      {
        customerId: 'c1',
        name: 'Budi',
        phone: '0811',
        orderCount: 3,
        totalSpent: 99999.6,
        firstOrderAt: new Date('2026-01-01T00:00:00.000Z'),
        lastOrderAt: new Date('2026-02-01T00:00:00.000Z'),
      },
      {
        customerId: 'c2',
        name: null,
        phone: null,
        orderCount: 0,
        totalSpent: 0,
        firstOrderAt: null,
        lastOrderAt: null,
      },
    ]);
    const out = await controller.internalDepotCustomers('d1');
    expect(out.customers[0]).toMatchObject({
      totalSpent: 100000,
      firstOrderAt: '2026-01-01T00:00:00.000Z',
    });
    expect(out.customers[1]).toMatchObject({ firstOrderAt: null, lastOrderAt: null });
  });

  it('internalCustomerOrders: maps to the CRM row shape and serialises the date', async () => {
    service.customerOrdersAtDepot.mockResolvedValue([
      {
        id: 'o1',
        orderNumber: 'HM-20260802-1',
        status: 'COMPLETED',
        total: 49999.7,
        createdAt: new Date('2026-08-02T00:00:00.000Z'),
      },
    ]);
    const out = await controller.internalCustomerOrders('d1', 'c1');
    expect(out.orders).toEqual([
      {
        id: 'o1',
        orderNumber: 'HM-20260802-1',
        status: 'COMPLETED',
        totalIdr: 50000,
        placedAt: '2026-08-02T00:00:00.000Z',
      },
    ]);
    expect(service.customerOrdersAtDepot).toHaveBeenCalledWith('d1', 'c1', undefined);
  });

  // CA-3-40 — referral-service's new-customer rule. The route must answer from `total`,
  // not from the rows: it asks for one row precisely so it does not hydrate a history it
  // will not read.
  it('internalCustomerCompleted: reports true from the COMPLETED count, false at zero', async () => {
    service.listForCustomer.mockResolvedValue({ items: [{ id: 'o-9' }], total: 3 });
    // REF-03: the order that completed rides along, so referral-service can qualify from it.
    expect(await controller.internalCustomerCompleted('c1')).toEqual({ hasCompleted: true, orderId: 'o-9' });
    expect(service.listForCustomer).toHaveBeenCalledWith('c1', {
      status: 'COMPLETED',
      limit: 1,
    });

    service.listForCustomer.mockResolvedValue({ items: [], total: 0 });
    expect(await controller.internalCustomerCompleted('c1')).toEqual({ hasCompleted: false, orderId: null });
  });

  it('internalCustomerOpenCount: wraps the service count', async () => {
    expect(await controller.internalCustomerOpenCount('c1')).toEqual({ openCount: 2 });
    expect(service.countOpenForCustomer).toHaveBeenCalledWith('c1');
  });

  it('internalCustomerActivity: counts every order (no status filter) and every subscription', async () => {
    service.listForCustomer.mockResolvedValue({ items: [], total: 4 });
    subscriptions.list.mockResolvedValue([{ id: 's1' }, { id: 's2' }]);
    expect(await controller.internalCustomerActivity('c1')).toEqual({ orders: 4, subscriptions: 2 });
    expect(service.listForCustomer).toHaveBeenCalledWith('c1', { limit: 1 });
    expect(subscriptions.list).toHaveBeenCalledWith('c1');

    service.listForCustomer.mockResolvedValue({ items: [], total: 0 });
    subscriptions.list.mockResolvedValue([]);
    expect(await controller.internalCustomerActivity('c1')).toEqual({ orders: 0, subscriptions: 0 });
  });

  // A junk `limit` must not become NaN or 0 rows — it falls through to the service default.
  it('internalCustomerOrders: forwards a usable limit and drops an unusable one', async () => {
    await controller.internalCustomerOrders('d1', 'c1', '3');
    expect(service.customerOrdersAtDepot).toHaveBeenLastCalledWith('d1', 'c1', 3);
    for (const bad of ['abc', '0', '-2', '']) {
      await controller.internalCustomerOrders('d1', 'c1', bad);
      expect(service.customerOrdersAtDepot).toHaveBeenLastCalledWith('d1', 'c1', undefined);
    }
  });

  it('internalValues: batch-reads authoritative totals', async () => {
    await expect(controller.internalValues({ orderIds: ['o1'] } as never)).resolves.toEqual([
      { orderId: 'o1', total: 42000 },
    ]);
    expect(service.findOrderValues).toHaveBeenCalledWith(['o1']);
  });

  it('remindStale: defaults days/limit to undefined, else forwards numbers', async () => {
    await expect(controller.remindStale()).resolves.toEqual({ reminded: 4, failed: 0, ok: true });
    let call = service.remindStaleCustomers.mock.calls[0];
    expect(call[0]).toBeInstanceOf(Date);
    expect(call[1]).toBeUndefined();
    expect(call[2]).toBeUndefined();
    await controller.remindStale('14', '100');
    call = service.remindStaleCustomers.mock.calls[1];
    expect(call[1]).toBe(14);
    expect(call[2]).toBe(100);
  });

  // The scheduler's review-request round: the route only starts it and hands the counters back
  // untouched — the heartbeat reads `ok` off that body. The limit arrives as a string.
  it('requestReviews: runs the sweep now, forwarding a numeric limit only when given', async () => {
    await expect(controller.requestReviews()).resolves.toEqual({
      asked: 3,
      skipped: 0,
      failed: 0,
      ok: true,
    });
    let call = service.requestReviews.mock.calls[0];
    expect(call[0]).toBeInstanceOf(Date);
    expect(call[1]).toBeUndefined();
    await controller.requestReviews('50');
    call = service.requestReviews.mock.calls[1];
    expect(call[1]).toBe(50);
  });

  it('get: reads one of the customer own orders', async () => {
    await expect(controller.get(customer, 'o1')).resolves.toMatchObject({ id: 'o1' });
    expect(service.getForCustomer).toHaveBeenCalledWith('cust-1', 'o1');
  });

  it('timeline: returns the loaded order status history', async () => {
    await expect(controller.timeline(customer, 'o1')).resolves.toEqual(['h1', 'h2']);
    expect(service.getForCustomer).toHaveBeenCalledWith('cust-1', 'o1');
  });

  it('cancel: forwards reason and token', async () => {
    await controller.cancel(customer, 'o1', { reason: 'changed mind' } as never, 'Bearer t');
    expect(service.cancel).toHaveBeenCalledWith('cust-1', 'o1', 'changed mind', 'Bearer t');
  });

  it('taxPreview: asks for the PPN inside the given total', async () => {
    await expect(controller.taxPreview({ total: 25000 })).resolves.toEqual({
      amount: 2477,
      percent: 11,
    });
    expect(service.taxPreview).toHaveBeenCalledWith(25000, undefined);
    await controller.taxPreview({ total: 25000, depotId: 'd1' });
    expect(service.taxPreview).toHaveBeenLastCalledWith(25000, 'd1');
  });

  it('reschedule: moves the caller own order to the requested slot', async () => {
    await controller.reschedule(
      customer,
      'o1',
      { scheduledFor: '2026-09-01T04:00:00.000Z' },
      'Bearer t',
    );
    expect(service.reschedule).toHaveBeenCalledWith(
      'cust-1',
      'o1',
      '2026-09-01T04:00:00.000Z',
      'Bearer t',
    );
  });

  it('changeAddress: hands the caller own order and the snapshot over, absent fields as null', async () => {
    await controller.changeAddress(customer, 'o1', {
      deliveryAddress: {
        recipientName: 'Budi',
        phone: '0811',
        addressLine: 'Jl. Dago 99',
        city: 'Bandung',
        latitude: -6.91,
        longitude: 107.61,
      },
    } as never);
    expect(service.changeAddress).toHaveBeenCalledWith('cust-1', 'o1', {
      recipientName: 'Budi',
      phone: '0811',
      addressLine: 'Jl. Dago 99',
      city: 'Bandung',
      province: null,
      postalCode: null,
      latitude: -6.91,
      longitude: 107.61,
      notes: null,
    });
  });

  it('changeAddress: passes the optional fields through when they are given', async () => {
    await controller.changeAddress(customer, 'o1', {
      deliveryAddress: {
        recipientName: 'Budi',
        phone: '0811',
        addressLine: 'Jl. Dago 99',
        city: 'Bandung',
        province: 'Jawa Barat',
        postalCode: '40135',
        latitude: -6.91,
        longitude: 107.61,
        notes: 'pagar biru',
      },
    } as never);
    expect(service.changeAddress).toHaveBeenLastCalledWith(
      'cust-1',
      'o1',
      expect.objectContaining({ province: 'Jawa Barat', postalCode: '40135', notes: 'pagar biru' }),
    );
    // No pin in the body reaches the service as null, which then refuses it (NO_PIN).
    await controller.changeAddress(customer, 'o1', {
      deliveryAddress: { recipientName: 'Budi', phone: '0811', addressLine: 'Jl. A', city: 'Bandung' },
    } as never);
    expect(service.changeAddress).toHaveBeenLastCalledWith(
      'cust-1',
      'o1',
      expect.objectContaining({ latitude: null, longitude: null }),
    );
  });

  it('repeat: re-adds an order items to the cart', async () => {
    await expect(controller.repeat(customer, 'o1')).resolves.toEqual({ items: ['x'] });
    expect(service.repeat).toHaveBeenCalledWith('cust-1', 'o1');
  });

  it('getReview: returns the review (or null)', async () => {
    await expect(controller.getReview(customer, 'o1')).resolves.toBeNull();
    expect(service.getReview).toHaveBeenCalledWith('cust-1', 'o1');
  });

  it('review: maps rating/aspects/comment/tip, defaulting aspects to []', async () => {
    await controller.review(customer, 'o1', {
      rating: 5,
      comment: 'good',
      tipAmount: 2000,
    } as never);
    expect(service.reviewOrder).toHaveBeenCalledWith('cust-1', 'o1', {
      rating: 5,
      aspects: [],
      comment: 'good',
      tipAmount: 2000,
    });
    await controller.review(customer, 'o1', { rating: 4, aspects: ['FAST'] } as never);
    expect(service.reviewOrder).toHaveBeenLastCalledWith(
      'cust-1',
      'o1',
      expect.objectContaining({ aspects: ['FAST'] }),
    );
  });

  it('internalConfirm: confirms via payment-service and returns id + status', async () => {
    await expect(controller.internalConfirm('o1')).resolves.toEqual({
      orderId: 'o1',
      status: 'CONFIRMED',
    });
    expect(service.confirmPaid).toHaveBeenCalledWith('o1', 'payment-service');
  });

  it('internalRefund: records the refund amount and echoes the order id', async () => {
    await expect(controller.internalRefund('o1', { amount: 5000 } as never)).resolves.toEqual({
      orderId: 'o1',
    });
    expect(service.recordRefund).toHaveBeenCalledWith('o1', 5000);
  });

  it('internalPaymentNotice: hands the event to the service and echoes the order id', async () => {
    await expect(
      controller.internalPaymentNotice('o1', { kind: 'FAILED', amount: 5000, reason: 'EXPIRED' }),
    ).resolves.toEqual({ orderId: 'o1' });
    expect(service.notifyPaymentEvent).toHaveBeenCalledWith('o1', 'FAILED', 5000, 'EXPIRED');
  });

  /*
   * PAY-4: the owner travels with the total. payment-service validated the AMOUNT against
   * this answer and never asked whose order it was, so a payment could be opened against any
   * order id at all — and the mismatch error then replied with the real total.
   */
  it('internalTotal: reads the authoritative total, the owner and the depot', async () => {
    await expect(controller.internalTotal('o1')).resolves.toEqual({
      orderId: 'o1',
      total: 42000,
      customerId: null,
      depotId: 'd1',
    });
    expect(service.getAny).toHaveBeenCalledWith('o1');
  });

  // payment-service refuses a customer-opened CASH payment on a pick-up and can only learn that
  // from the order.
  it('internalTotal: says whether the order is collected at the depot', async () => {
    service.getAny.mockResolvedValueOnce({ id: 'o3', total: 60000, depotId: 'd1', isPickup: true });
    await expect(controller.internalTotal('o3')).resolves.toMatchObject({ orderId: 'o3', isPickup: true });
  });

  /*
   * PAY-4: a counter sale rung up for somebody with no account has no owner, and no depot
   * is assigned until dispatch. Both answer null rather than being absent — payment-service
   * reads "not yours" off a value, and an undefined would read as a missing field.
   */
  it('internalTotal: answers null for an order with neither owner nor depot', async () => {
    service.getAny.mockResolvedValueOnce({ id: 'o2', total: 20000 });
    await expect(controller.internalTotal('o2')).resolves.toEqual({
      orderId: 'o2',
      total: 20000,
      customerId: null,
      depotId: null,
    });
  });

  it('ratingBatch: returns the mean rating over the order ids', async () => {
    await expect(controller.ratingBatch({ orderIds: ['o1', 'o2'] } as never)).resolves.toEqual({
      average: 4.5,
      count: 2,
    });
    expect(service.ratingSummary).toHaveBeenCalledWith(['o1', 'o2']);
  });

  it('updateStatus: loads the order, passes the access check, forwards status + driver fields + token', async () => {
    const dto = {
      status: 'DELIVERED',
      note: 'left at door',
      driverName: 'Andi',
      driverPhone: '0822',
      driverId: 'drv-1',
      estimatedArrivalAt: '2026-01-01T10:00:00.000Z',
    } as never;
    await expect(controller.updateStatus(admin, 'o1', dto, 'Bearer t')).resolves.toMatchObject({
      status: 'DELIVERED',
    });
    expect(service.getAny).toHaveBeenCalledWith('o1');
    expect(service.updateStatus).toHaveBeenCalledWith(
      'o1',
      'DELIVERED',
      'admin-1',
      'left at door',
      'Bearer t',
      'Andi',
      '0822',
      '2026-01-01T10:00:00.000Z',
      'drv-1',
      undefined,
      undefined,
    );
  });

  // H-10: the sweep is how a stock consume or an owner credit that failed at completion
  // time eventually lands. Ops-scheduled, so the route has to exist and be SUPER_ADMIN.
  it('outbox: runs the sweep and reports what is still owed', async () => {
    await expect(controller.processOutbox()).resolves.toMatchObject({ delivered: 2 });
    await expect(controller.outboxPending()).resolves.toMatchObject({ PENDING: 1 });
  });

  it('outbox: answers depot-service how much franchise revenue one depot is still owed', async () => {
    await expect(controller.outboxPendingRevenue('dep-1')).resolves.toEqual({ pending: 2 });
    expect(outbox.pendingRevenue).toHaveBeenCalledWith('dep-1');
  });

  /*
   * The scheduler's own doors.
   *
   * Both sweeps existed only behind @Roles(SUPER_ADMIN), and `sweep.sh` carries an
   * `x-internal-key` and no JWT — so neither could ever be given a cron line, and neither
   * had one. The outbox retry path never ran, and abandoned orders kept their stock
   * reservation for good. These two routes are what make the schedule possible, so the
   * test that matters is the auth shape: internal-key only, never a bearer.
   */
  it('exposes both sweeps to the scheduler under the internal key, not a JWT', async () => {
    await expect(controller.processOutboxInternal()).resolves.toMatchObject({ delivered: 2 });
    await expect(controller.expireAbandonedInternal()).resolves.toEqual({ cancelled: 3 });

    // No user to attribute it to, so the history row names the sweep itself — and the
    // empty bearer is safe because releaseStock reaches depot-service with the internal key.
    expect(service.expireAbandoned).toHaveBeenLastCalledWith('system:scheduler');

    for (const handler of [
      OrderController.prototype.processOutboxInternal,
      OrderController.prototype.expireAbandonedInternal,
    ]) {
      // @Public() takes it out of the global JwtAuthGuard; InternalAuthGuard is the sole auth.
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBe(true);
      expect(Reflect.getMetadata(ROLES_KEY, handler)).toBeUndefined();
      expect(Reflect.getMetadata(CAPABILITY_KEY, handler)).toBeUndefined();
      expect(Reflect.getMetadata('__guards__', handler)).toContain(InternalAuthGuard);
    }
  });

  // #34: a stranger holding the link, not a service with the internal key.
  it('track: truly public — no JWT, no internal key, and forwards the bare token', async () => {
    await expect(controller.track('tok-123')).resolves.toMatchObject({ orderNumber: 'HM-1' });
    expect(service.publicTracking).toHaveBeenCalledWith('tok-123');

    const handler = OrderController.prototype.track;
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBe(true);
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toBeUndefined();
    expect(Reflect.getMetadata(CAPABILITY_KEY, handler)).toBeUndefined();
    // Unlike the internal sweeps above: no guard at all, because there is no internal
    // caller here to hold a key — the token itself is the only credential this route has.
    expect(Reflect.getMetadata('__guards__', handler) ?? []).not.toContain(InternalAuthGuard);
    // HD-4: the page may carry a QRIS pay card that must not outlive the payment in a cache.
    expect(Reflect.getMetadata('__headers__', handler)).toEqual([
      { name: 'Cache-Control', value: 'no-store' },
    ]);
  });

  // HD-4: names the buyer, so it takes the internal key, unlike `track`.
  it('internalTrack: internal key only, and forwards the bare token', async () => {
    await expect(controller.internalTrack('tok-9')).resolves.toMatchObject({ orderId: 'o-1' });
    expect(service.trackingSubject).toHaveBeenCalledWith('tok-9');
    const handler = OrderController.prototype.internalTrack;
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBe(true);
    expect(Reflect.getMetadata('__guards__', handler)).toContain(InternalAuthGuard);
  });

  it('deliveryOptions: a query with no depotId reaches the service as null, not undefined', async () => {
    await controller.deliveryOptions(undefined);
    expect(service.deliveryOptions).toHaveBeenCalledWith(null);
  });
});
