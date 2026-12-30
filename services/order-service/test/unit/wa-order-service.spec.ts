import { randomUUID } from 'node:crypto';

import { OrderService } from '../../src/application/services/order.service';
import { WA_CANCEL_REASON, WaOrderService, WaPlaceInput } from '../../src/application/services/wa-order.service';
import { DepotLocation } from '../../src/application/ports/depot-directory.port';
import { CreateOrderData } from '../../src/application/ports/order.repository';
import {
  CatalogUnavailableError,
  InsufficientStockError,
  ProductUnavailableError,
  WaOrderDependencyError,
  WaPaymentUnreadableError,
  WaQrisNotConfirmedError,
} from '../../src/domain/errors';
import { OrderStatus } from '../../src/domain/order-status';
import {
  FakeCashierShift,
  FakeCustomerDirectory,
  FakeDepotDirectory,
  FakeDepotPricing,
  FakeForecastCoordination,
  FakeFranchiseRevenue,
  FakeGallonIssue,
  FakeInventory,
  FakeLoyaltyCoordination,
  FakeMembership,
  FakeNotification,
  FakePaymentReversal,
  FakePaymentsOfOrders,
  FakeProductCatalog,
  FakePromo,
  FakePromoAutoApply,
  FakeRecommendationCoordination,
  FakeReferralCoordination,
  FakeResellerDiscount,
  InMemoryCartRepository,
  InMemoryOrderRepository,
  buildCartService,
  buildOutbox,
  buildTestConfig,
} from '../support/fakes';
import { ALWAYS_OPEN } from '../support/pickup-harness';

const MSISDN = '6281234567890';
const PIN = { lat: -6.9, lng: 107.6 };
const depot: DepotLocation = {
  id: 'depot-1',
  name: 'Depot Jatiwaringin',
  city: 'Bekasi',
  lat: -6.9,
  lng: 107.6,
  serviceRadiusKm: 10,
  deliveryFee: 5000,
  minOrderAmount: null,
  operatingHours: ALWAYS_OPEN,
  holidays: [],
  onHold: false,
  acceptsQris: true,
};

function build(env: Record<string, string> = { ORDER_WA_ORDER: '1' }) {
  const orders = new InMemoryOrderRepository();
  const cart = new InMemoryCartRepository();
  const catalog = new FakeProductCatalog();
  const depots = new FakeDepotDirectory();
  depots.depots = [{ ...depot }];
  const pricing = new FakeDepotPricing();
  const membership = new FakeMembership();
  const reseller = new FakeResellerDiscount();
  const notification = new FakeNotification();
  const promoAutoApply = new FakePromoAutoApply();
  const inventory = new FakeInventory();
  const customers = new FakeCustomerDirectory();
  const payments = new FakePaymentsOfOrders();
  const config = buildTestConfig(env);
  const payState = { status: 'PENDING', error: null as Error | null };
  const waPayment = {
    ensure: jest.fn(async (_orderId: string, method: string): Promise<{ method: string; status: string }> => {
      if (payState.error) throw payState.error;
      return { method, status: payState.status };
    }),
  };
  const consent = {
    preview: jest.fn(async () => ({ text: 'Dengan menekan tombol bayar, kamu setuju ...', stopped: false })),
    recordUtility: jest.fn(async (): Promise<'RECORDED' | 'STOPPED'> => 'RECORDED'),
    recordTerms: jest.fn(async () => undefined),
  };
  const accountMap = new Map<string, { customerId: string | null; orderable: boolean }>();
  const accounts = {
    customerIdByPhone: jest.fn(),
    accountByPhone: jest.fn(async (phone: string) => accountMap.get(phone) ?? { customerId: null, orderable: false }),
  };
  const flags = { isEnabled: jest.fn(async () => true) };
  const orderService = new OrderService(
    orders,
    cart,
    catalog,
    depots,
    pricing,
    new FakeLoyaltyCoordination(),
    new FakeReferralCoordination(),
    membership,
    reseller,
    customers,
    notification,
    new FakePromo(),
    promoAutoApply,
    inventory,
    buildCartService(cart, catalog, pricing, reseller, config),
    config,
    new FakeRecommendationCoordination(),
    new FakeForecastCoordination(),
    new FakeFranchiseRevenue(),
    new FakeGallonIssue(),
    new FakeCashierShift(),
    new FakePaymentReversal(),
    buildOutbox(orders),
    payments,
    undefined,
    waPayment,
  );
  const wa = new WaOrderService(
    orderService,
    orders,
    accounts,
    customers,
    catalog,
    reseller,
    membership,
    payments,
    waPayment,
    consent,
    config,
    flags,
  );
  const customerId = randomUUID();
  accountMap.set(MSISDN, { customerId, orderable: true });
  const galon = catalog.seed({ id: randomUUID(), name: 'Air Galon 19L', basePrice: 20000 }).id;
  return {
    orders,
    catalog,
    depots,
    reseller,
    membership,
    notification,
    promoAutoApply,
    inventory,
    customers,
    payments,
    waPayment,
    payState,
    consent,
    accounts,
    accountMap,
    flags,
    orderService,
    config,
    wa,
    customerId,
    galon,
  };
}
type H = ReturnType<typeof build>;

const newQuote = (h: H, quantity = 2) => ({
  mode: 'NEW' as const,
  customer: { msisdn: MSISDN, name: 'Budi', location: PIN, address: 'Jl. Merdeka 10 RT 1', landmark: 'dekat masjid' },
  productId: h.galon,
  quantity,
});

async function placeFromQuote(h: H, over: Partial<WaPlaceInput> = {}, now = new Date()) {
  const input = newQuote(h);
  const q = await h.wa.quote(input, now);
  if (q.kind !== 'QUOTE') throw new Error(`expected QUOTE, got ${q.kind}`);
  return h.wa.place(
    {
      ...input,
      quoteId: randomUUID(),
      placeBy: new Date(now.getTime() + 120_000),
      method: 'CASH',
      expectedTotal: q.total,
      expectedDelivery: q.expectedDelivery,
      ...over,
    },
    now,
  );
}

/** A finished order of the buyer, as an earlier app order would have left it. */
async function seedOrder(h: H, over: Partial<CreateOrderData> = {}) {
  return h.orders.create({
    orderNumber: `HM-${randomUUID().slice(0, 8)}`,
    trackingToken: randomUUID(),
    customerId: h.customerId,
    depotId: depot.id,
    subtotal: 40000,
    deliveryFee: 10000,
    discount: 0,
    total: 50000,
    recipientName: 'Budi',
    phone: '081234567890',
    addressLine: 'Jl. Lama 1',
    city: 'Bekasi',
    postalCode: null,
    latitude: -6.9,
    longitude: 107.6,
    notes: null,
    status: OrderStatus.COMPLETED,
    items: [
      {
        productId: h.galon,
        productName: 'Air Galon 19L',
        sku: 'AIR-19L',
        unit: 'Galon 19L',
        volumeMl: 19000,
        isGallon: true,
        unitPrice: 20000,
        quantity: 2,
        lineTotal: 40000,
      },
    ],
    ...over,
  });
}

describe('WaOrderService.quote', () => {
  it('prices a NEW order the way checkout does and writes nothing', async () => {
    const h = build();
    const q = await h.wa.quote(newQuote(h, 3));
    expect(q).toMatchObject({
      kind: 'QUOTE',
      depot: { name: 'Depot Jatiwaringin' },
      items: [{ productId: h.galon, name: 'Air Galon 19L', quantity: 3, unitPrice: 20000, lineTotal: 60000 }],
      subtotal: 60000,
      deliveryFee: 15000,
      discount: 0,
      total: 75000,
      delivery: { kind: 'ASAP' },
      expectedDelivery: 'ASAP',
      methods: ['CASH', 'QRIS'],
      address: { line: 'Jl. Merdeka 10 RT 1', landmark: 'dekat masjid' },
      openOrders: { count: 0, latest: null },
      consent: { stopped: false },
    });
    expect(h.orders.rows).toHaveLength(0);
    expect(h.customers.resolveCalls).toHaveLength(0);
  });

  it('REPEAT re-prices the paid lines of the last order, today, and names an order still on its way', async () => {
    const h = build();
    await seedOrder(h, {
      items: [
        { productId: h.galon, productName: 'Air Galon 19L', sku: 'A', unit: 'G', volumeMl: 19000, isGallon: true, unitPrice: 18000, quantity: 2, lineTotal: 36000 },
        { productId: h.galon, productName: 'Air Galon 19L', sku: 'A', unit: 'G', volumeMl: 19000, isGallon: true, unitPrice: 0, quantity: 1, lineTotal: 0 },
      ],
    });
    const running = await seedOrder(h, { status: OrderStatus.ON_DELIVERY, subscriptionId: 'sub-1' });
    const q = await h.wa.quote({ mode: 'REPEAT', customer: { msisdn: MSISDN } });
    expect(q).toMatchObject({
      kind: 'QUOTE',
      items: [{ quantity: 2, unitPrice: 20000 }],
      total: 50000,
      address: { line: 'Jl. Lama 1' },
      openOrders: { count: 1, latest: { orderNumber: running.orderNumber, total: 50000 } },
    });
  });

  it('REPEAT skips cancelled, voided and subscription orders, and falls back to the pinned primary address', async () => {
    const h = build();
    await seedOrder(h, { latitude: null, longitude: null, addressLine: 'Tanpa pin' });
    await seedOrder(h, { status: OrderStatus.CANCELLED });
    await seedOrder(h, { status: OrderStatus.VOIDED });
    await seedOrder(h, { subscriptionId: 'sub-1' });
    h.customers.primary = {
      recipientName: 'Budi',
      phone: '0812',
      addressLine: 'Alamat utama',
      city: 'Bekasi',
      postalCode: null,
      latitude: -6.9,
      longitude: 107.6,
      notes: null,
    };
    const q = await h.wa.quote({ mode: 'REPEAT', customer: { msisdn: MSISDN } });
    expect(q).toMatchObject({ kind: 'QUOTE', address: { line: 'Alamat utama' } });
    h.customers.primary = null;
    expect(await h.wa.quote({ mode: 'REPEAT', customer: { msisdn: MSISDN } })).toEqual({ kind: 'NEED_LOCATION' });
  });

  it('REPEAT answers NO_PREVIOUS_ORDER and REPEAT_TOO_LARGE', async () => {
    const h = build();
    expect(await h.wa.quote({ mode: 'REPEAT', customer: { msisdn: MSISDN } })).toEqual({ kind: 'NO_PREVIOUS_ORDER' });
    h.accountMap.delete(MSISDN);
    expect(await h.wa.quote({ mode: 'REPEAT', customer: { msisdn: MSISDN } })).toEqual({ kind: 'NO_PREVIOUS_ORDER' });
    const big = build();
    await seedOrder(big, {
      items: [{ productId: big.galon, productName: 'G', sku: 'A', unit: 'G', volumeMl: 19000, isGallon: true, unitPrice: 20000, quantity: 21, lineTotal: 420000 }],
    });
    expect(await big.wa.quote({ mode: 'REPEAT', customer: { msisdn: MSISDN } })).toEqual({ kind: 'REPEAT_TOO_LARGE' });
  });

  it('refuses with a kind for every depot and account condition', async () => {
    const h = build();
    h.accountMap.set(MSISDN, { customerId: h.customerId, orderable: false });
    expect(await h.wa.quote(newQuote(h))).toEqual({ kind: 'ACCOUNT_BLOCKED' });
    h.accountMap.set(MSISDN, { customerId: h.customerId, orderable: true });

    expect(await h.wa.quote({ ...newQuote(h), customer: { msisdn: MSISDN } })).toEqual({ kind: 'NEED_LOCATION' });
    expect(await h.wa.quote({ ...newQuote(h), customer: { ...newQuote(h).customer, location: { lat: 3.6, lng: 98.7 } } })).toEqual({
      kind: 'OUT_OF_AREA',
    });
    expect(await build({ ORDER_WA_ORDER: '0' }).wa.quote(newQuote(h))).toEqual({ kind: 'DEPOT_NOT_ENABLED' });

    h.depots.depots = [{ ...depot, onHold: true }];
    expect(await h.wa.quote(newQuote(h))).toEqual({ kind: 'DEPOT_ON_HOLD' });
    h.depots.depots = [{ ...depot, operatingHours: {} }];
    expect(await h.wa.quote(newQuote(h))).toEqual({ kind: 'DEPOT_CLOSED' });
    h.depots.depots = [{ ...depot, minOrderAmount: 100000 }];
    expect(await h.wa.quote(newQuote(h))).toEqual({ kind: 'BELOW_MINIMUM', minimum: 100000 });
    h.depots.depots = [{ ...depot, acceptsQris: false }];
    h.flags.isEnabled.mockResolvedValue(false);
    expect(await h.wa.quote(newQuote(h))).toEqual({ kind: 'PAYMENT_UNAVAILABLE' });
    h.depots.depots = [{ ...depot }];
    h.flags.isEnabled.mockResolvedValue(true);
    expect(await h.wa.quote({ ...newQuote(h), productId: 'gone' })).toEqual({ kind: 'PRODUCT_UNAVAILABLE' });
    await expect(h.wa.quote({ ...newQuote(h), productId: undefined })).rejects.toThrow('productId dan quantity');
  });

  it('passes over a nearer depot without WhatsApp ordering, inside the radius of one that has it', async () => {
    const h = build();
    const nearer: DepotLocation = { ...depot, id: 'depot-nearer', name: 'Depot Jatikramat' };
    // About 3.3 km from the pin.
    const pilot: DepotLocation = { ...depot, lat: -6.93, serviceRadiusKm: 5 };
    h.depots.depots = [nearer, pilot];
    const on = new Set([pilot.id]);
    jest.spyOn(h.config, 'waOrder').mockImplementation((id) => on.has(id));

    expect(await h.wa.catalogFor(newQuote(h).customer)).toMatchObject({
      kind: 'CATALOG',
      depot: { name: 'Depot Jatiwaringin' },
    });
    expect(await h.wa.quote(newQuote(h))).toMatchObject({ kind: 'QUOTE', depot: { name: 'Depot Jatiwaringin' } });
    expect(await placeFromQuote(h)).toMatchObject({ kind: 'PLACED' });
    expect(h.orders.rows.map((o) => o.depotId)).toEqual([pilot.id]);

    // The app still routes by distance alone.
    const pin = { latitude: PIN.lat, longitude: PIN.lng } as Parameters<OrderService['resolveDepot']>[0];
    expect((await h.orderService.resolveDepot(pin)).id).toBe(nearer.id);

    // Switched on, the nearer depot gets its own buyers back.
    on.add(nearer.id);
    expect(await h.wa.quote(newQuote(h))).toMatchObject({ depot: { name: 'Depot Jatikramat' } });

    // The pilot's own radius still holds.
    on.delete(nearer.id);
    h.depots.depots = [nearer, { ...pilot, serviceRadiusKm: 3 }];
    expect(await h.wa.quote(newQuote(h))).toEqual({ kind: 'DEPOT_NOT_ENABLED' });
  });

  it('books the first slot the depot is open for when it is closed now, and drops QRIS beyond 20 hours', async () => {
    const h = build();
    const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { open: '08:00', close: '17:00' }]));
    h.depots.depots = [{ ...depot, operatingHours: hours }];
    const evening = new Date('2026-12-23T13:00:00.000Z'); // 20:00 WIB
    const q = await h.wa.quote(newQuote(h), evening);
    expect(q).toMatchObject({
      kind: 'QUOTE',
      delivery: { kind: 'SLOT', at: '2026-12-24T02:00:00.000Z', window: '09.00-11.00' },
      expectedDelivery: '2026-12-24T02:00:00.000Z',
      methods: ['CASH', 'QRIS'],
    });
    const lateNight = new Date('2026-12-23T04:30:00.000Z'); // 11:30 WIB, but the depot is shut today
    h.depots.depots = [{ ...depot, operatingHours: hours, holidays: [{ date: '2026-12-23' }, { date: '2026-12-24' }] }];
    expect(await h.wa.quote(newQuote(h), lateNight)).toMatchObject({ kind: 'QUOTE', methods: ['CASH'] });
  });

  it('prices a number with no account as a new buyer: no agen or member read', async () => {
    const h = build();
    h.accountMap.delete(MSISDN);
    const q = await h.wa.quote(newQuote(h));
    expect(q).toMatchObject({ kind: 'QUOTE', total: 50000, openOrders: { count: 0 } });
    expect(h.reseller.byCustomerCalls).toHaveLength(0);
    expect(h.membership.byCustomerCalls).toHaveLength(0);
  });

  it('applies the agen price, and fails closed (503) when it cannot be read', async () => {
    const h = build();
    h.reseller.result = { active: true, discountPct: 10, flatGallonPriceIdr: 0, homeDepotId: depot.id };
    const q = await h.wa.quote(newQuote(h));
    if (q.kind !== 'QUOTE') throw new Error(q.kind);
    expect(q.total).toBeLessThan(50000);
    expect(h.reseller.byCustomerCalls).toEqual([h.customerId]);
    // An agen gets no promo here either: a cheaper ongkir changes nothing on their bill.
    h.promoAutoApply.quoteResult = { lines: [], shippingAppliedRuleId: 's', shippingFeeOverride: 0 };
    expect(await h.wa.quote(newQuote(h))).toMatchObject({ kind: 'QUOTE', total: q.total });
    h.reseller.throwOnCounterRead = true;
    await expect(h.wa.quote(newQuote(h))).rejects.toBeInstanceOf(WaOrderDependencyError);
  });

  it('is a 503 when auth, the depot directory or the consent text cannot be read', async () => {
    const h = build();
    h.consent.preview.mockRejectedValueOnce(new Error('crm 503'));
    await expect(h.wa.quote(newQuote(h))).rejects.toBeInstanceOf(WaOrderDependencyError);
    h.depots.unreachable = true;
    await expect(h.wa.quote(newQuote(h))).rejects.toBeInstanceOf(WaOrderDependencyError);
    h.accounts.accountByPhone.mockRejectedValueOnce(new Error('auth down'));
    await expect(h.wa.quote(newQuote(h))).rejects.toBeInstanceOf(WaOrderDependencyError);
  });
});

describe('WaOrderService edges', () => {
  it('a depot with no name or city still prices; the address takes an empty city', async () => {
    const h = build();
    h.depots.depots = [{ ...depot, name: undefined, city: undefined }];
    expect(await h.wa.catalogFor({ msisdn: MSISDN, location: PIN })).toMatchObject({ kind: 'CATALOG', depot: { name: '' } });
    expect(await h.wa.quote(newQuote(h))).toMatchObject({ kind: 'QUOTE', depot: { name: '' } });
    await placeFromQuote(h);
    expect(h.orders.rows[0].city).toBe('');
  });

  it('REPEAT of an order that was all free lines is NO_PREVIOUS_ORDER', async () => {
    const h = build();
    await seedOrder(h, {
      items: [{ productId: h.galon, productName: 'G', sku: 'A', unit: 'G', volumeMl: 19000, isGallon: true, unitPrice: 0, quantity: 1, lineTotal: 0 }],
    });
    expect(await h.wa.quote({ mode: 'REPEAT', customer: { msisdn: MSISDN } })).toEqual({ kind: 'NO_PREVIOUS_ORDER' });
  });

  it('offers cash with no flag reader wired (all flags on)', async () => {
    const h = build();
    const bare = new WaOrderService(
      h.orderService,
      h.orders,
      h.accounts,
      h.customers,
      h.catalog,
      h.reseller,
      h.membership,
      h.payments,
      h.waPayment,
      h.consent,
      buildTestConfig({ ORDER_WA_ORDER: '1' }),
    );
    h.depots.depots = [{ ...depot, acceptsQris: false }];
    expect(await bare.quote(newQuote(h))).toMatchObject({ kind: 'QUOTE', methods: ['CASH'] });
  });
});

describe('WaOrderService.catalogFor', () => {
  it("lists the nearest depot's active products at its own price", async () => {
    const h = build();
    h.catalog.seed({ id: 'off', active: false });
    // Another franchise depot's own product is not on this depot's list either.
    h.catalog.seed({ id: 'elsewhere' });
    h.catalog.soldOnlyAt.set('elsewhere', 'another-depot');
    const out = await h.wa.catalogFor({ msisdn: MSISDN, location: PIN });
    expect(out).toEqual({
      kind: 'CATALOG',
      depot: { name: 'Depot Jatiwaringin' },
      products: [{ productId: h.galon, name: 'Air Galon 19L', unitPrice: 20000 }],
    });
  });

  it('answers PRODUCT_UNAVAILABLE when a product is switched off between the list and its price', async () => {
    const h = build();
    const spy = jest.spyOn(h.orderService, 'priceLines');
    spy.mockRejectedValueOnce(new ProductUnavailableError(h.galon));
    expect(await h.wa.catalogFor({ msisdn: MSISDN, location: PIN })).toEqual({ kind: 'PRODUCT_UNAVAILABLE' });
    spy.mockRejectedValueOnce(new Error('boom'));
    await expect(h.wa.catalogFor({ msisdn: MSISDN, location: PIN })).rejects.toThrow('boom');
  });

  it('refuses like a quote, and is a 503 when the catalog is down', async () => {
    const h = build();
    expect(await h.wa.catalogFor({ msisdn: MSISDN })).toEqual({ kind: 'NEED_LOCATION' });
    h.accountMap.set(MSISDN, { customerId: h.customerId, orderable: false });
    expect(await h.wa.catalogFor({ msisdn: MSISDN, location: PIN })).toEqual({ kind: 'ACCOUNT_BLOCKED' });
    h.accountMap.set(MSISDN, { customerId: h.customerId, orderable: true });
    h.depots.depots = [{ ...depot, operatingHours: {} }];
    expect(await h.wa.catalogFor({ msisdn: MSISDN, location: PIN })).toEqual({ kind: 'DEPOT_CLOSED' });
    h.depots.depots = [{ ...depot }];
    h.catalog.products.clear();
    expect(await h.wa.catalogFor({ msisdn: MSISDN, location: PIN })).toEqual({ kind: 'PRODUCT_UNAVAILABLE' });
    h.catalog.throwOnGet = true;
    await expect(h.wa.catalogFor({ msisdn: MSISDN, location: PIN })).rejects.toBeInstanceOf(CatalogUnavailableError);
  });
});

describe('WaOrderService.place', () => {
  it('places a cash order: payment made, consents recorded, depot told once, buyer not messaged', async () => {
    const h = build();
    const out = await placeFromQuote(h);
    expect(out).toMatchObject({ kind: 'PLACED', method: 'CASH', total: 50000, expectedDelivery: 'ASAP', updates: 'RECORDED' });
    const [order] = h.orders.rows;
    expect(order).toMatchObject({
      waPaymentMethod: 'CASH',
      deliveryWindow: null,
      scheduledFor: null,
      recipientName: 'Budi',
      phone: MSISDN,
      city: 'Bekasi',
      notes: 'dekat masjid',
    });
    expect(await h.orders.findByIdempotencyKey(h.customerId, 'nope')).toBeNull();
    expect(h.waPayment.ensure).toHaveBeenCalledWith(order.id, 'CASH');
    expect(h.consent.recordUtility).toHaveBeenCalledWith({ customerId: h.customerId, phone: MSISDN, orderId: order.id });
    expect(h.consent.recordTerms).toHaveBeenCalledWith(h.customerId);
    expect(h.notification.calls.map((c) => c.event)).toEqual(['DEPOT_ORDER_INCOMING']);
    expect(h.promoAutoApply.applyCalls).toHaveLength(1);
  });

  it('answers a replay with the stored order, re-priced by nothing, and repairs payment and consent', async () => {
    const h = build();
    const input = newQuote(h);
    const q = await h.wa.quote(input);
    if (q.kind !== 'QUOTE') throw new Error(q.kind);
    const place = { ...input, quoteId: randomUUID(), placeBy: new Date(Date.now() + 120_000), method: 'QRIS' as const, expectedTotal: q.total, expectedDelivery: 'ASAP' };
    h.consent.recordUtility.mockRejectedValueOnce(new Error('crm down'));
    h.payState.error = new Error('payment down');
    expect(await h.wa.place(place)).toMatchObject({ kind: 'PLACED', updates: 'FAILED', method: 'QRIS' });
    h.payState.error = null;
    // The price, the depot and the clock all moved: the replay is still the same order.
    h.depots.depots = [{ ...depot, operatingHours: {}, deliveryFee: 9000 }];
    const replay = await h.wa.place({ ...place, method: 'CASH', placeBy: new Date(Date.now() - 1000) });
    expect(replay).toMatchObject({ kind: 'PLACED', method: 'QRIS', total: q.total, updates: 'RECORDED' });
    expect(h.orders.rows).toHaveLength(1);
    expect(h.waPayment.ensure).toHaveBeenLastCalledWith(h.orders.rows[0].id, 'QRIS');
    expect(h.notification.calls.filter((c) => c.event === 'DEPOT_ORDER_INCOMING')).toHaveLength(1);
  });

  it('answers ALREADY_CANCELLED, never PLACED, when a pay button is tapped again after the order was cancelled', async () => {
    const h = build();
    const input = newQuote(h);
    const q = await h.wa.quote(input);
    if (q.kind !== 'QUOTE') throw new Error(q.kind);
    const place = { ...input, quoteId: randomUUID(), placeBy: new Date(Date.now() + 120_000), method: 'CASH' as const, expectedTotal: q.total, expectedDelivery: 'ASAP' };
    expect(await h.wa.place(place)).toMatchObject({ kind: 'PLACED' });
    const order = h.orders.rows[0];
    expect(await h.wa.cancel(order.orderNumber, MSISDN)).toMatchObject({ kind: 'CANCELLED' });
    h.waPayment.ensure.mockClear();
    expect(await h.wa.place(place)).toEqual({ kind: 'ALREADY_CANCELLED', orderNumber: order.orderNumber });
    expect(h.waPayment.ensure).not.toHaveBeenCalled();
    expect(h.orders.rows).toHaveLength(1);
  });

  it('places at the retail rate when the member read is down, noted on the order, even if the note fails', async () => {
    const h = build();
    h.membership.unavailable = true;
    expect(await placeFromQuote(h)).toMatchObject({ kind: 'PLACED' });
    expect(h.orders.notes.map((n) => n.note)).toContain(
      'Diskon membership tidak dihitung: loyalty-service tidak terjangkau saat checkout',
    );
    jest.spyOn(h.orders, 'appendNote').mockRejectedValue(new Error('db down'));
    expect(await placeFromQuote(h)).toMatchObject({ kind: 'PLACED' });
    expect(h.orders.rows).toHaveLength(2);
  });

  it('writes nothing after placeBy, and refuses a placeBy more than 5 minutes ahead', async () => {
    const h = build();
    const now = new Date();
    expect(await placeFromQuote(h, { placeBy: new Date(now.getTime() - 1) }, now)).toEqual({ kind: 'EXPIRED' });
    expect(h.orders.rows).toHaveLength(0);
    await expect(placeFromQuote(h, { placeBy: new Date(now.getTime() + 5 * 60_000 + 1) }, now)).rejects.toThrow('placeBy');
  });

  it('answers QUOTE_CHANGED with the new summary when the total, method or time moved', async () => {
    const h = build();
    const changed = await placeFromQuote(h, { expectedTotal: 1 });
    expect(changed).toMatchObject({ kind: 'QUOTE_CHANGED', total: 50000 });
    h.depots.depots = [{ ...depot, acceptsQris: false }];
    expect(await placeFromQuote(h, { method: 'QRIS' })).toMatchObject({ kind: 'QUOTE_CHANGED', methods: ['CASH'] });
    h.depots.depots = [{ ...depot }];
    expect(await placeFromQuote(h, { expectedDelivery: '2026-12-24T02:00:00.000Z' })).toMatchObject({ kind: 'QUOTE_CHANGED' });
    expect(h.orders.rows).toHaveLength(0);
  });

  it('creates the account of a new number at the pay tap, and refuses one that is not orderable', async () => {
    const h = build();
    h.accountMap.delete(MSISDN);
    const fresh = randomUUID();
    jest.spyOn(h.customers, 'resolveByPhone').mockImplementation(async (phone) => {
      h.accountMap.set(phone, { customerId: fresh, orderable: true });
      return fresh;
    });
    expect(await placeFromQuote(h)).toMatchObject({ kind: 'PLACED' });
    expect(h.customers.resolveByPhone).toHaveBeenCalledWith(MSISDN, 'Budi', null);
    expect(h.orders.rows[0].customerId).toBe(fresh);
    expect(h.customers.claims).toEqual([{ customerId: fresh, depotId: depot.id }]);

    const blocked = build();
    blocked.accountMap.delete(MSISDN);
    jest.spyOn(blocked.customers, 'resolveByPhone').mockImplementation(async (phone) => {
      blocked.accountMap.set(phone, { customerId: 'staff', orderable: false });
      return 'staff';
    });
    expect(await placeFromQuote(blocked)).toEqual({ kind: 'ACCOUNT_BLOCKED' });

    const lost = build();
    lost.accountMap.delete(MSISDN);
    await expect(placeFromQuote(lost)).rejects.toBeInstanceOf(WaOrderDependencyError);
  });

  it('refuses a blocked account and a depot that closed since the summary, writing nothing', async () => {
    const h = build();
    const now = new Date();
    const input = newQuote(h);
    const q = await h.wa.quote(input, now);
    if (q.kind !== 'QUOTE') throw new Error(q.kind);
    const place = { ...input, quoteId: randomUUID(), placeBy: new Date(now.getTime() + 60_000), method: 'CASH' as const, expectedTotal: q.total, expectedDelivery: 'ASAP' };
    h.accountMap.set(MSISDN, { customerId: h.customerId, orderable: false });
    expect(await h.wa.place(place, now)).toEqual({ kind: 'ACCOUNT_BLOCKED' });
    h.accountMap.set(MSISDN, { customerId: h.customerId, orderable: true });
    h.depots.depots = [{ ...depot, operatingHours: {} }];
    expect(await h.wa.place(place, now)).toEqual({ kind: 'DEPOT_CLOSED' });
    expect(h.orders.rows).toHaveLength(0);
  });

  it('registers a new number with no profile name as nobody named, and survives terms not recorded', async () => {
    const h = build();
    h.accountMap.delete(MSISDN);
    jest.spyOn(h.customers, 'resolveByPhone').mockImplementation(async (phone) => {
      h.accountMap.set(phone, { customerId: 'fresh', orderable: true });
      return 'fresh';
    });
    h.consent.recordTerms.mockRejectedValueOnce(new Error('auth down'));
    const input = { ...newQuote(h), customer: { ...newQuote(h).customer, name: '  ' } };
    const q = await h.wa.quote(input);
    if (q.kind !== 'QUOTE') throw new Error(q.kind);
    const out = await h.wa.place({ ...input, quoteId: randomUUID(), placeBy: new Date(Date.now() + 60_000), method: 'CASH', expectedTotal: q.total, expectedDelivery: 'ASAP' });
    expect(out).toMatchObject({ kind: 'PLACED', updates: 'RECORDED' });
    expect(h.customers.resolveByPhone).toHaveBeenCalledWith(MSISDN, null, null);
    expect(h.orders.rows[0].recipientName).toBe('Pelanggan WhatsApp');
  });

  it('a replay of an order stored without a method answers the tapped one', async () => {
    const h = build();
    const quoteId = randomUUID();
    await seedOrder(h, { status: OrderStatus.CREATED, idempotencyKey: `wa:${quoteId}` });
    const out = await h.wa.place({ ...newQuote(h), quoteId, placeBy: new Date(Date.now() + 60_000), method: 'QRIS', expectedTotal: 1, expectedDelivery: 'ASAP' });
    expect(out).toMatchObject({ kind: 'PLACED', method: 'QRIS' });
  });

  it('turns a stock shortfall into PRODUCT_UNAVAILABLE and STOP into updates STOPPED', async () => {
    const h = build();
    h.consent.recordUtility.mockResolvedValueOnce('STOPPED');
    expect(await placeFromQuote(h)).toMatchObject({ kind: 'PLACED', updates: 'STOPPED' });
    h.inventory.reserveError = new InsufficientStockError('habis');
    expect(await placeFromQuote(h)).toEqual({ kind: 'PRODUCT_UNAVAILABLE' });
    h.inventory.reserveError = new Error('inventory down');
    await expect(placeFromQuote(h)).rejects.toThrow('inventory down');
  });

  it('books a slot when the depot is closed now', async () => {
    const h = build();
    const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { open: '08:00', close: '17:00' }]));
    h.depots.depots = [{ ...depot, operatingHours: hours }];
    const evening = new Date('2026-12-23T13:00:00.000Z');
    const out = await placeFromQuote(h, {}, evening);
    expect(out).toMatchObject({ kind: 'PLACED', delivery: { kind: 'SLOT', window: '09.00-11.00' }, expectedDelivery: '2026-12-24T02:00:00.000Z' });
    expect(h.orders.rows[0]).toMatchObject({ deliveryWindow: '09.00-11.00', scheduledFor: new Date('2026-12-24T02:00:00.000Z') });
  });
});

describe('WaOrderService.cancel', () => {
  async function placed(h: H, method: 'CASH' | 'QRIS' = 'CASH') {
    await placeFromQuote(h, { method });
    return h.orders.rows[h.orders.rows.length - 1];
  }

  it('cancels an unpaid WhatsApp order through the app cancel: reason, reversal owed, stock back, depot told', async () => {
    const h = build();
    const order = await placed(h);
    h.payments.rows.set(order.id, { orderId: order.id, method: 'CASH', status: 'PENDING', hasProof: false });
    const out = await h.wa.cancel(order.orderNumber, MSISDN);
    expect(out).toEqual({ kind: 'CANCELLED', orderNumber: order.orderNumber, method: 'CASH' });
    const after = await h.orders.findById(order.id);
    expect(after?.status).toBe(OrderStatus.CANCELLED);
    expect(after?.history.at(-1)?.note).toBe(WA_CANCEL_REASON);
    expect(h.inventory.releaseCalls.map((c) => c.orderId)).toContain(order.id);
    expect(h.notification.calls.map((c) => c.event)).toContain('DEPOT_ORDER_CANCELLED');
    expect(await h.wa.cancel(order.orderNumber, MSISDN)).toMatchObject({ kind: 'ALREADY_CANCELLED' });
  });

  it('finds the order however the buyer cases its number, and answers the stored spelling', async () => {
    const h = build();
    const order = await placed(h);
    const out = await h.wa.cancel(order.orderNumber.toLowerCase(), MSISDN);
    expect(out).toEqual({ kind: 'CANCELLED', orderNumber: order.orderNumber, method: 'CASH' });
  });

  it('sends a paid or proofed order to CS without cancelling, and is a 503 when the payment is unreadable', async () => {
    const h = build();
    const order = await placed(h, 'QRIS');
    h.payments.rows.set(order.id, { orderId: order.id, method: 'QRIS', status: 'PENDING', hasProof: true });
    expect(await h.wa.cancel(order.orderNumber, MSISDN)).toMatchObject({ kind: 'NEEDS_CS', method: 'QRIS' });
    h.payments.rows.set(order.id, { orderId: order.id, method: 'QRIS', status: 'PAID', hasProof: false });
    expect(await h.wa.cancel(order.orderNumber, MSISDN)).toMatchObject({ kind: 'NEEDS_CS' });
    h.payments.error = new Error('payment down');
    await expect(h.wa.cancel(order.orderNumber, MSISDN)).rejects.toBeInstanceOf(WaOrderDependencyError);
    expect((await h.orders.findById(order.id))?.status).toBe(OrderStatus.CREATED);
  });

  it('answers TOO_LATE once a courier has it, and NOT_WA_ORDER for an app order', async () => {
    const h = build();
    const order = await placed(h);
    await h.orderService.updateStatus(order.id, OrderStatus.CONFIRMED, 'staff');
    await h.orderService.updateStatus(order.id, OrderStatus.PREPARING, 'staff');
    await h.orderService.updateStatus(order.id, OrderStatus.DRIVER_ASSIGNED, 'staff', undefined, '', 'Kurir', '0812');
    expect(await h.wa.cancel(order.orderNumber, MSISDN)).toMatchObject({ kind: 'TOO_LATE' });
    const app = await seedOrder(h, { status: OrderStatus.CREATED });
    expect(await h.wa.cancel(app.orderNumber, MSISDN)).toMatchObject({ kind: 'NOT_WA_ORDER', method: null });
  });

  it('answers TOO_LATE for an order that was dispatched once and came back to PREPARING', async () => {
    const h = build();
    const order = await placed(h);
    for (const to of [OrderStatus.CONFIRMED, OrderStatus.PREPARING, OrderStatus.DRIVER_ASSIGNED, OrderStatus.PREPARING]) {
      await h.orders.applyStatus(order.id, h.orders.rows.find((r) => r.id === order.id)!.status, to, 'staff', null);
    }
    expect((await h.orders.findById(order.id))?.status).toBe(OrderStatus.PREPARING);
    expect(await h.wa.cancel(order.orderNumber, MSISDN)).toMatchObject({ kind: 'TOO_LATE' });
  });

  it("leaks nothing: another number's order, or no account, is NOT_FOUND; a blocked account is ACCOUNT_BLOCKED", async () => {
    const h = build();
    const order = await placed(h);
    h.accountMap.set('6289999', { customerId: randomUUID(), orderable: true });
    expect(await h.wa.cancel(order.orderNumber, '6289999')).toMatchObject({ kind: 'NOT_FOUND', method: null });
    expect(await h.wa.cancel(order.orderNumber, '6280000')).toMatchObject({ kind: 'NOT_FOUND' });
    expect(await h.wa.cancel('HM-none', MSISDN)).toMatchObject({ kind: 'NOT_FOUND' });
    h.accountMap.set(MSISDN, { customerId: h.customerId, orderable: false });
    expect(await h.wa.cancel(order.orderNumber, MSISDN)).toMatchObject({ kind: 'ACCOUNT_BLOCKED' });
  });

  it('a cancel that loses the race reads the order again', async () => {
    const h = build();
    const order = await placed(h);
    const cancel = jest.spyOn(h.orderService, 'cancel');
    cancel.mockImplementationOnce(async () => {
      await h.orders.applyStatus(order.id, OrderStatus.CREATED, OrderStatus.CANCELLED, 'other', null);
      const { StaleOrderStatusError } = await import('../../src/domain/errors');
      throw new StaleOrderStatusError();
    });
    expect(await h.wa.cancel(order.orderNumber, MSISDN)).toMatchObject({ kind: 'ALREADY_CANCELLED' });
    const other = await placed(h);
    const { OrderNotCancellableError } = await import('../../src/domain/errors');
    cancel.mockRejectedValueOnce(new OrderNotCancellableError(OrderStatus.DRIVER_ASSIGNED));
    expect(await h.wa.cancel(other.orderNumber, MSISDN)).toMatchObject({ kind: 'TOO_LATE' });
    cancel.mockRejectedValueOnce(new Error('db down'));
    await expect(h.wa.cancel(other.orderNumber, MSISDN)).rejects.toThrow('db down');
  });
});

describe('accept gate (OrderService.updateStatus)', () => {
  it('accepts a cash WhatsApp order once its CASH row exists, making it when placing could not', async () => {
    const h = build();
    await placeFromQuote(h);
    const order = h.orders.rows[0];
    h.waPayment.ensure.mockClear();
    const out = await h.orderService.updateStatus(order.id, OrderStatus.CONFIRMED, 'staff');
    expect(out.status).toBe(OrderStatus.CONFIRMED);
    expect(h.waPayment.ensure).toHaveBeenCalledWith(order.id, 'CASH');
  });

  it('refuses a QRIS order that is not PAID (409), accepts a PAID one, and is a 503 when unreadable', async () => {
    const h = build();
    await placeFromQuote(h, { method: 'QRIS' });
    const order = h.orders.rows[0];
    await expect(h.orderService.updateStatus(order.id, OrderStatus.CONFIRMED, 'staff')).rejects.toBeInstanceOf(WaQrisNotConfirmedError);
    h.payState.error = new Error('payment down');
    await expect(h.orderService.updateStatus(order.id, OrderStatus.CONFIRMED, 'staff')).rejects.toBeInstanceOf(WaPaymentUnreadableError);
    h.payState.error = null;
    h.payState.status = 'PAID';
    expect((await h.orderService.updateStatus(order.id, OrderStatus.CONFIRMED, 'staff')).status).toBe(OrderStatus.CONFIRMED);
  });

  it('refuses a cash order whose active payment is not its CASH row', async () => {
    const h = build();
    await placeFromQuote(h);
    h.waPayment.ensure.mockResolvedValueOnce({ method: 'QRIS', status: 'PENDING' });
    const refused = h.orderService.updateStatus(h.orders.rows[0].id, OrderStatus.CONFIRMED, 'staff');
    await expect(refused).rejects.toBeInstanceOf(WaQrisNotConfirmedError);
    // Staff are told about the stray payment, not about a QRIS this cash order never had.
    await expect(refused).rejects.toThrow('pembayaran lain yang belum lunas');
  });

  it('a WhatsApp order the depot cancels needs no payment check', async () => {
    const h = build();
    await placeFromQuote(h, { method: 'QRIS' });
    h.waPayment.ensure.mockClear();
    expect((await h.orderService.updateStatus(h.orders.rows[0].id, OrderStatus.CANCELLED, 'staff')).status).toBe(OrderStatus.CANCELLED);
    expect(h.waPayment.ensure).not.toHaveBeenCalled();
  });

  it('confirmPaid never calls payment-service back', async () => {
    const h = build();
    await placeFromQuote(h, { method: 'QRIS' });
    const order = h.orders.rows[0];
    h.waPayment.ensure.mockClear();
    expect((await h.orderService.confirmPaid(order.id, 'payment-service')).status).toBe(OrderStatus.CONFIRMED);
    expect(h.waPayment.ensure).not.toHaveBeenCalled();
  });

  it('leaves app orders alone, and refuses a WhatsApp order outright when no payment port is wired', async () => {
    const h = build();
    const app = await seedOrder(h, { status: OrderStatus.CREATED });
    expect((await h.orderService.updateStatus(app.id, OrderStatus.CONFIRMED, 'staff')).status).toBe(OrderStatus.CONFIRMED);
    expect(h.waPayment.ensure).not.toHaveBeenCalled();

    const wa = await seedOrder(h, { status: OrderStatus.CREATED, waPaymentMethod: 'CASH' });
    const unwired = Object.create(OrderService.prototype) as OrderService;
    Object.assign(unwired, h.orderService, { waPayment: undefined });
    await expect(unwired.updateStatus(wa.id, OrderStatus.CONFIRMED, 'staff')).rejects.toBeInstanceOf(WaPaymentUnreadableError);
  });
});

describe('commitPricedOrder replay', () => {
  it('two commits with one key make one order, one promo audit and one depot alert', async () => {
    const h = build();
    const basket = await h.orderService.priceBasket(h.customerId, depot, [{ productId: h.galon, quantity: 2 }], false, async () => ({
      reseller: null,
      unavailable: false,
    }));
    const settled = await h.orderService.settleBasket(basket, {
      customerId: h.customerId,
      voucherInput: null,
      expressFee: 0,
      readMembershipRate: async () => ({ rate: 0, unavailable: false }),
      authorization: '',
    });
    const fields = {
      customerId: h.customerId,
      deliveryWindow: null,
      scheduledFor: null,
      idempotencyKey: 'same-key',
      snapshot: {
        recipientName: 'Budi',
        phone: '0812',
        addressLine: 'Jl. Merdeka 10',
        city: 'Bekasi',
        postalCode: null,
        latitude: -6.9,
        longitude: 107.6,
        notes: null,
      },
    };
    const opts = { clearCart: true, customerNotice: true };
    const [a, b] = await Promise.all([
      h.orderService.commitPricedOrder(basket, settled, fields, '', opts),
      h.orderService.commitPricedOrder(basket, settled, fields, '', opts),
    ]);
    expect(a.id).toBe(b.id);
    expect(h.orders.rows).toHaveLength(1);
    expect(h.promoAutoApply.applyCalls).toHaveLength(1);
    expect(h.notification.calls.filter((c) => c.event === 'DEPOT_ORDER_INCOMING')).toHaveLength(1);
    expect(h.notification.calls.filter((c) => c.event === 'ORDER_RECEIVED')).toHaveLength(1);
  });
});
