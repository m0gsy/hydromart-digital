import { randomUUID } from 'node:crypto';

import { OrderService, PricedBasket } from '../../src/application/services/order.service';
import { DepotLocation } from '../../src/application/ports/depot-directory.port';
import { AutoApplyLineResult } from '../../src/application/ports/promo-auto-apply.port';
import { MembershipRate } from '../../src/application/ports/membership.port';
import {
  BelowMinimumOrderError,
  DepotOnHoldError,
  EmptyCartError,
  FreeShippingNotForPickupError,
  InsufficientStockError,
  ResellerVoucherNotAllowedError,
  VoucherWithPromoError,
} from '../../src/domain/errors';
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

/*
 * Checkout's two pricing steps and its commit, called directly: the seam a second order
 * path (WhatsApp) prices and writes through. Checkout's own specs prove it still calls them
 * the same way; these prove what each step owns.
 */

const AUTH = 'Bearer customer-token';
const depot: DepotLocation = {
  id: 'depot-1',
  lat: -6.9,
  lng: 107.6,
  serviceRadiusKm: 10,
  deliveryFee: 5000,
  minOrderAmount: null,
  operatingHours: ALWAYS_OPEN,
  holidays: [],
  onHold: false,
};
const address = {
  recipientName: 'Budi',
  phone: '081234567890',
  addressLine: 'Jl. Merdeka 10',
  city: 'Bandung',
  province: 'Jawa Barat',
  postalCode: null,
  latitude: -6.9,
  longitude: 107.6,
  notes: null,
};
const noReseller = async () => ({ reseller: null, unavailable: false });
const rate =
  (r: number, unavailable = false) =>
  async (): Promise<MembershipRate> => ({ rate: r, unavailable });
const line = (productId: string, unitPriceAfter: number, freeQty = 0): AutoApplyLineResult => ({
  productId,
  appliedRuleIds: ['rule-1'],
  unitPriceAfter,
  freeQty,
  lineTotal: 0,
});
const noPromo = { lines: [], shippingAppliedRuleId: null, shippingFeeOverride: null };

function build() {
  const orders = new InMemoryOrderRepository();
  const cart = new InMemoryCartRepository();
  const catalog = new FakeProductCatalog();
  const depots = new FakeDepotDirectory();
  depots.depots = [{ ...depot }];
  const pricing = new FakeDepotPricing();
  const membership = new FakeMembership();
  const reseller = new FakeResellerDiscount();
  const notification = new FakeNotification();
  const promo = new FakePromo();
  const promoAutoApply = new FakePromoAutoApply();
  const inventory = new FakeInventory();
  const config = buildTestConfig();
  const cartService = buildCartService(cart, catalog, pricing, reseller, config);
  const service = new OrderService(
    orders,
    cart,
    catalog,
    depots,
    pricing,
    new FakeLoyaltyCoordination(),
    new FakeReferralCoordination(),
    membership,
    reseller,
    new FakeCustomerDirectory(),
    notification,
    promo,
    promoAutoApply,
    inventory,
    cartService,
    config,
    new FakeRecommendationCoordination(),
    new FakeForecastCoordination(),
    new FakeFranchiseRevenue(),
    new FakeGallonIssue(),
    new FakeCashierShift(),
    new FakePaymentReversal(),
    buildOutbox(orders),
    new FakePaymentsOfOrders(),
  );
  const customer = randomUUID();
  return {
    orders,
    cart,
    pricing,
    membership,
    reseller,
    notification,
    promo,
    promoAutoApply,
    inventory,
    cartService,
    service,
    customer,
    gallon: (basePrice = 20000) => catalog.seed({ id: randomUUID(), basePrice }).id,
    price: (lines: { productId: string; quantity: number }[], at = depot, pickup = false) =>
      service.priceBasket(customer, at, lines, pickup, noReseller),
    settle: (basket: PricedBasket, extra: Partial<Parameters<OrderService['settleBasket']>[1]> = {}) =>
      service.settleBasket(basket, {
        customerId: customer,
        voucherInput: null,
        expressFee: 0,
        readMembershipRate: rate(0),
        authorization: AUTH,
        ...extra,
      }),
  };
}
type H = ReturnType<typeof build>;

async function commit(
  h: H,
  basket: PricedBasket,
  opts = { clearCart: true, customerNotice: true },
) {
  const settled = await h.settle(basket);
  return h.service.commitPricedOrder(
    basket,
    settled,
    { customerId: h.customer, deliveryWindow: null, scheduledFor: null, idempotencyKey: null, snapshot: address },
    AUTH,
    opts,
  );
}

describe('priceBasket and settleBasket', () => {
  let h: H;
  beforeEach(() => {
    h = build();
  });

  it('refuses a depot on hold and an empty basket before reading any price', async () => {
    const id = h.gallon(20000);
    let resellerReads = 0;
    const readReseller = async () => {
      resellerReads += 1;
      return { reseller: null, unavailable: false };
    };
    await expect(
      h.service.priceBasket(h.customer, { ...depot, onHold: true }, [{ productId: id, quantity: 1 }], false, readReseller),
    ).rejects.toBeInstanceOf(DepotOnHoldError);
    await expect(h.service.priceBasket(h.customer, depot, [], false, readReseller)).rejects.toBeInstanceOf(
      EmptyCartError,
    );
    expect(resellerReads).toBe(0);
    expect(h.promoAutoApply.quoteCalls).toHaveLength(0);
  });

  it('eceran: depot price times quantity, shipping per galon, no discount', async () => {
    const id = h.gallon(20000);
    const basket = await h.price([{ productId: id, quantity: 3 }]);
    expect(basket.subtotal).toBe(60000);
    expect(basket.shippingFee).toBe(15000);
    expect(basket.catalogFallback).toBeNull();
    expect(await h.settle(basket)).toMatchObject({
      discount: 0,
      deliveryFee: 15000,
      total: 75000,
      voucherCode: null,
      membershipUnavailable: false,
    });
  });

  it('agen: the flat galon price, no member rate read, a voucher refused', async () => {
    h.reseller.result = { active: true, discountPct: 0, flatGallonPriceIdr: 15000, homeDepotId: depot.id };
    const id = h.gallon(20000);
    const basket = await h.service.priceBasket(h.customer, depot, [{ productId: id, quantity: 2 }], false, () =>
      h.reseller.get(AUTH),
    );
    let memberReads = 0;
    const readMembershipRate = async () => {
      memberReads += 1;
      return { rate: 0.1, unavailable: false };
    };
    const settled = await h.settle(basket, { readMembershipRate });
    // (20.000 - 15.000) x 2 off a 40.000 subtotal, shipping 2 x 5.000 untouched.
    expect(settled).toMatchObject({ discount: 10000, total: 40000, voucherCode: null });
    expect(memberReads).toBe(0);
    await expect(h.settle(basket, { voucherInput: 'HEMAT' })).rejects.toBeInstanceOf(
      ResellerVoucherNotAllowedError,
    );
    expect(h.promo.quoteCalls).toHaveLength(0);
  });

  it('an agen of another depot pays retail and gets the member rate', async () => {
    h.reseller.result = { active: true, discountPct: 0, flatGallonPriceIdr: 15000, homeDepotId: 'depot-other' };
    const id = h.gallon(20000);
    const basket = await h.service.priceBasket(h.customer, depot, [{ productId: id, quantity: 2 }], false, () =>
      h.reseller.get(AUTH),
    );
    expect((await h.settle(basket, { readMembershipRate: rate(0.1) })).discount).toBe(4000);
  });

  it('carries an unreadable agen status forward, so the order can be marked', async () => {
    h.reseller.unavailableOnCheckoutRead = true;
    const id = h.gallon(20000);
    const basket = await h.service.priceBasket(h.customer, depot, [{ productId: id, quantity: 1 }], false, () =>
      h.reseller.get(AUTH),
    );
    expect(basket).toMatchObject({ reseller: null, resellerUnavailable: true });
    const order = await commit(h, basket);
    expect(h.orders.notes.map((n) => n.note)).toEqual([
      'Harga agen tidak dihitung: customer-service tidak terjangkau saat checkout',
    ]);
    expect(order.total).toBe(25000);
  });

  it('member: the rate comes off the subtotal; an unreadable rate is 0 and says so', async () => {
    const id = h.gallon(20000);
    const basket = await h.price([{ productId: id, quantity: 2 }]);
    expect((await h.settle(basket, { readMembershipRate: rate(0.1) })).discount).toBe(4000);
    expect(await h.settle(basket, { readMembershipRate: rate(0, true) })).toMatchObject({
      discount: 0,
      membershipUnavailable: true,
    });
    // A rejection is an adapter bug, not an outage: still priced, still marked.
    expect(
      await h.settle(basket, { readMembershipRate: () => Promise.reject(new Error('bug')) }),
    ).toMatchObject({ discount: 0, membershipUnavailable: true });
  });

  it('cheapest wins: a promo below the depot price is taken, one above it is ignored', async () => {
    const a = h.gallon(20000);
    const b = h.gallon(20000);
    h.promoAutoApply.quoteResult = { ...noPromo, lines: [line(a, 18000), line(b, 22000)] };
    const basket = await h.price([
      { productId: a, quantity: 1 },
      { productId: b, quantity: 1 },
    ]);
    expect(basket.items.map((i) => i.unitPrice)).toEqual([18000, 20000]);
    expect(basket.subtotal).toBe(38000);
    expect(basket.appliedLines.map((l) => l.appliedRuleIds)).toEqual([['rule-1'], []]);
    expect(h.promoAutoApply.quoteCalls[0]).toMatchObject({ depotId: depot.id, channel: 'APP' });
  });

  it('ORDER_DISCOUNT joins the goods discount, capped at the subtotal', async () => {
    const id = h.gallon(20000);
    h.promoAutoApply.quoteResult = { ...noPromo, orderDiscountRuleId: 'od-1', orderDiscountAmount: 5000 };
    const basket = await h.price([{ productId: id, quantity: 2 }]);
    expect(basket.promoOrderDiscount).toBe(5000);
    expect((await h.settle(basket, { readMembershipRate: rate(0.1) })).discount).toBe(9000);

    h.promoAutoApply.quoteResult = { ...noPromo, orderDiscountRuleId: 'od-1', orderDiscountAmount: 999999 };
    const capped = await h.price([{ productId: id, quantity: 2 }]);
    expect(capped.promoOrderDiscount).toBe(40000);
    const settled = await h.settle(capped, { readMembershipRate: rate(0.1) });
    // The goods go free; the shipping is still paid.
    expect(settled).toMatchObject({ discount: 40000, total: 10000 });
  });

  it('BOGO: the free galon is its own row at 0 and still pays shipping', async () => {
    const id = h.gallon(20000);
    h.promoAutoApply.quoteResult = { ...noPromo, lines: [line(id, 20000, 1)] };
    const basket = await h.price([{ productId: id, quantity: 2 }]);
    expect(basket.items.map((i) => [i.unitPrice, i.quantity])).toEqual([
      [20000, 2],
      [0, 1],
    ]);
    expect(basket.subtotal).toBe(40000);
    expect(basket.shippingFee).toBe(15000);
  });

  it('SHIPPING_DISCOUNT replaces the per-galon fee, never above the depot fee, and a pick-up pays none', async () => {
    const id = h.gallon(20000);
    h.promoAutoApply.quoteResult = { ...noPromo, shippingAppliedRuleId: 'ship-1', shippingFeeOverride: 2000 };
    expect((await h.price([{ productId: id, quantity: 2 }])).shippingFee).toBe(4000);
    h.promoAutoApply.quoteResult = { ...noPromo, shippingAppliedRuleId: 'ship-1', shippingFeeOverride: 9000 };
    expect((await h.price([{ productId: id, quantity: 2 }])).shippingFee).toBe(10000);
    expect((await h.price([{ productId: id, quantity: 2 }], depot, true)).shippingFee).toBe(0);
  });

  it('holds the delivery minimum against the pre-promo subtotal, and not for a pick-up', async () => {
    const id = h.gallon(20000);
    const strict = { ...depot, minOrderAmount: 50000 };
    await expect(h.price([{ productId: id, quantity: 2 }], strict)).rejects.toBeInstanceOf(
      BelowMinimumOrderError,
    );
    // 3 x 20.000 passes even though the promo brings it to 45.000.
    h.promoAutoApply.quoteResult = { ...noPromo, lines: [line(id, 15000)] };
    expect((await h.price([{ productId: id, quantity: 3 }], strict)).subtotal).toBe(45000);
    await expect(h.price([{ productId: id, quantity: 1 }], strict, true)).resolves.toMatchObject({
      pickup: true,
    });
  });

  it('promo-service down: priced without promo, and the order says so', async () => {
    const id = h.gallon(20000);
    h.promoAutoApply.quoteResult = { ...noPromo, unavailable: true };
    const basket = await h.price([{ productId: id, quantity: 2 }]);
    expect(basket.subtotal).toBe(40000);
    await commit(h, basket);
    expect(h.orders.notes.map((n) => n.note)).toEqual([
      'Promo otomatis tidak terbaca saat transaksi: harga tanpa promo',
    ]);
  });

  it('pelanggan baru: the promo is asked as a first order only until one exists', async () => {
    const id = h.gallon(20000);
    const basket = await h.price([{ productId: id, quantity: 1 }]);
    expect(h.promoAutoApply.quoteCalls[0].firstOrder).toBe(true);
    await commit(h, basket);
    await h.price([{ productId: id, quantity: 1 }]);
    expect(h.promoAutoApply.quoteCalls[1].firstOrder).toBe(false);
  });

  it('a voucher is upper-cased, and FREE_SHIPPING waives shipping only, never express', async () => {
    const id = h.gallon(20000);
    const basket = await h.price([{ productId: id, quantity: 2 }]);
    h.promo.quoteDiscount = 99999;
    h.promo.quoteDiscountType = 'FREE_SHIPPING';
    const settled = await h.settle(basket, { voucherInput: ' hemat ', expressFee: 7000 });
    expect(settled).toMatchObject({ voucherCode: 'HEMAT', discount: 10000, deliveryFee: 17000, total: 47000 });
    expect(h.promo.quoteCalls[0]).toMatchObject({ code: 'HEMAT', subtotal: 40000, shippingFee: 10000 });
  });

  it('refuses FREE_SHIPPING on a pick-up', async () => {
    const id = h.gallon(20000);
    const basket = await h.price([{ productId: id, quantity: 1 }], depot, true);
    h.promo.quoteDiscountType = 'FREE_SHIPPING';
    await expect(h.settle(basket, { voucherInput: 'ONGKIR' })).rejects.toBeInstanceOf(
      FreeShippingNotForPickupError,
    );
  });
});

describe('commitPricedOrder', () => {
  let h: H;
  beforeEach(() => {
    h = build();
  });

  it('BUNDLE_GIFT: delivered free when in stock, dropped (not the order) when short', async () => {
    const id = h.gallon(20000);
    const gift = h.gallon(20000);
    h.promoAutoApply.quoteResult = {
      ...noPromo,
      gifts: [{ promoRuleId: 'gift-1', productId: gift, quantity: 1, triggerProductId: id }],
    };
    const basket = await h.price([{ productId: id, quantity: 2 }]);
    expect(basket.promoGifts.items).toHaveLength(1);
    // A gift is not a galon the customer bought: no shipping for it.
    expect(basket.shippingFee).toBe(10000);

    const withGift = await commit(h, basket);
    expect(withGift.items.map((i) => [i.productId, i.unitPrice])).toEqual([
      [id, 20000],
      [gift, 0],
    ]);
    expect(h.promoAutoApply.applyCalls[0].gifts).toEqual([
      { promoRuleId: 'gift-1', productId: gift, value: 20000 },
    ]);

    h.inventory.reserveErrorWhen = (items) =>
      items.some((i) => i.productId === gift) ? new InsufficientStockError() : null;
    const without = await commit(h, await h.price([{ productId: id, quantity: 2 }]));
    expect(without.items.map((i) => i.productId)).toEqual([id]);
    expect(without.total).toBe(withGift.total);
    expect(h.promoAutoApply.applyCalls[1].gifts).toEqual([]);
  });

  it('checkout options: empties the cart and tells the buyer; off, it leaves both alone', async () => {
    const id = h.gallon(20000);
    await h.cartService.setItem(h.customer, id, 1, false);

    await commit(h, await h.price([{ productId: id, quantity: 1 }]), {
      clearCart: false,
      customerNotice: false,
    });
    expect(await h.cart.findByCustomer(h.customer)).toHaveLength(1);
    expect(h.notification.calls.map((c) => c.event)).toEqual(['DEPOT_ORDER_INCOMING']);

    await commit(h, await h.price([{ productId: id, quantity: 1 }]));
    expect(await h.cart.findByCustomer(h.customer)).toHaveLength(0);
    expect(h.notification.calls.map((c) => c.event)).toEqual([
      'DEPOT_ORDER_INCOMING',
      'ORDER_RECEIVED',
      'DEPOT_ORDER_INCOMING',
    ]);
  });

  it('stores the fields it is given and the settled money as they are', async () => {
    const id = h.gallon(20000);
    const basket = await h.price([{ productId: id, quantity: 2 }], depot, true);
    const settled = { ...(await h.settle(basket)), taxAmount: 1982, taxPercent: 11 };
    const scheduledFor = new Date('2027-01-05T02:00:00Z');
    const order = await h.service.commitPricedOrder(
      basket,
      settled,
      {
        customerId: h.customer,
        deliveryWindow: '09:00-11:00',
        scheduledFor,
        idempotencyKey: 'wa:quote-1',
        snapshot: { ...address, addressLine: 'Ambil di depot' },
      },
      AUTH,
      { clearCart: false, customerNotice: false },
    );
    expect(order).toMatchObject({
      isPickup: true,
      subtotal: 40000,
      deliveryFee: 0,
      discount: 0,
      total: 40000,
      taxAmount: 1982,
      taxPercent: 11,
      deliveryWindow: '09:00-11:00',
      scheduledFor,
      idempotencyKey: 'wa:quote-1',
      addressLine: 'Ambil di depot',
      depotId: depot.id,
    });
  });

  it('notes an unreadable member rate and catalog prices on the order', async () => {
    const id = h.gallon(20000);
    h.pricing.unavailable = true;
    const basket = await h.price([{ productId: id, quantity: 1 }]);
    expect(basket.catalogFallback).toBe('DEPOT_UNREACHABLE');
    const settled = await h.settle(basket, { readMembershipRate: rate(0, true) });
    await h.service.commitPricedOrder(
      basket,
      settled,
      { customerId: h.customer, deliveryWindow: null, scheduledFor: null, idempotencyKey: null, snapshot: address },
      AUTH,
      { clearCart: true, customerNotice: true },
    );
    expect(h.orders.notes.map((n) => n.note)).toEqual([
      'Harga dasar katalog dipakai: depot tidak terjangkau saat checkout',
      'Diskon membership tidak dihitung: loyalty-service tidak terjangkau saat checkout',
    ]);
  });

  it('checkout stores exactly what the two steps price, with the best promo only', async () => {
    const id = h.gallon(20000);
    h.membership.rate = 0.1;
    h.promoAutoApply.quoteResult = {
      ...noPromo,
      lines: [line(id, 18000, 1)],
      orderDiscountRuleId: 'od-1',
      orderDiscountAmount: 2000,
    };
    const basket = await h.price([{ productId: id, quantity: 3 }]);
    const expected = await h.settle(basket, { readMembershipRate: rate(0.1) });

    await h.cartService.setItem(h.customer, id, 3, false);
    const order = await h.service.checkout(h.customer, { deliveryAddress: address }, AUTH);
    expect({
      subtotal: order.subtotal,
      deliveryFee: order.deliveryFee,
      discount: order.discount,
      total: order.total,
    }).toEqual({
      subtotal: basket.subtotal,
      deliveryFee: expected.deliveryFee,
      discount: expected.discount,
      total: expected.total,
    });
    // 3 x 18.000 = 54.000; the member's 10% = 5.400; 4 galons of shipping. The Rp2.000 order
    // discount is worth less than the lower price and the free galon, so it is not given on top.
    expect(order.total).toBe(54000 + 20000 - 5400);
    expect(h.promoAutoApply.applyCalls[0]).toMatchObject({ orderDiscountRuleId: null, orderDiscountAmount: 0 });
  });
});

/*
 * Owner decision 2026-12-29: one promo per order. A first app order took the automatic
 * new-customer BOGO AND the "beli 1 gratis 1" voucher: four gallons for the price of one.
 */
describe('one promo per order: a voucher or the automatic promos, never both', () => {
  let h: H;
  let id: string;
  beforeEach(() => {
    h = build();
    id = h.gallon(8000);
  });
  const two = () => [{ productId: id, quantity: 2 }];
  const checkout = async (extra: Record<string, unknown> = {}) => {
    await h.cartService.setItem(h.customer, id, 2, false);
    return h.service.checkout(h.customer, { deliveryAddress: address, voucherCode: 'BELI1GRATIS1', ...extra }, AUTH);
  };

  it('withoutPromos: asks for no promo and sells at the depot price, shipping the paid galons only', async () => {
    h.promoAutoApply.quoteResult = { ...noPromo, lines: [line(id, 7000, 2)], shippingFeeOverride: 1 };
    const basket = await h.service.priceBasket(h.customer, depot, two(), false, noReseller, { withoutPromos: true });
    expect(h.promoAutoApply.quoteCalls).toHaveLength(0);
    expect(basket).toMatchObject({ subtotal: 16000, shippingFee: 10000, promoApplied: false });
    expect(basket.items.map((i) => [i.unitPrice, i.quantity])).toEqual([[8000, 2]]);
    expect(basket.autoPromoQuote.unavailable).toBeUndefined();
  });

  it.each([
    ['a lower price', () => ({ ...noPromo, lines: [line(id, 7000)] })],
    ['a free galon', () => ({ ...noPromo, lines: [line(id, 8000, 1)] })],
    ['a lower ongkir', () => ({ ...noPromo, shippingAppliedRuleId: 's', shippingFeeOverride: 2000 })],
    ['an order discount', () => ({ ...noPromo, orderDiscountRuleId: 'o', orderDiscountAmount: 1000 })],
    ['a gift', () => ({ ...noPromo, gifts: [{ promoRuleId: 'g', productId: id, quantity: 1, triggerProductId: id }] })],
  ])('settleBasket refuses a voucher on a basket with %s, before the voucher is even quoted', async (_name, quote) => {
    h.promoAutoApply.quoteResult = quote();
    const basket = await h.price(two());
    expect(basket.promoApplied).toBe(true);
    await expect(h.settle(basket, { voucherInput: 'BELI1GRATIS1' })).rejects.toBeInstanceOf(VoucherWithPromoError);
    expect(h.promo.quoteCalls).toHaveLength(0);
    // The promo itself is untouched: the same basket still sells without the voucher.
    await expect(h.settle(basket)).resolves.toMatchObject({ voucherCode: null });
  });

  /*
   * Owner decision 2026-12-30: every kind of promo is under the rule. All four match this order
   * (two galons at Rp8.000, ongkir Rp5.000 each); only the one worth most to the customer is given.
   */
  describe('all four kinds of promo match', () => {
    let gift: string;
    beforeEach(() => {
      gift = h.gallon(3000);
    });
    const offer = (over: { price?: number; order?: number; gifts?: number; ongkir?: number }) => {
      h.promoAutoApply.quoteResult = {
        lines: [line(id, over.price ?? 7500)], // saves 1.000
        orderDiscountRuleId: 'order-1',
        orderDiscountAmount: over.order ?? 1500,
        gifts: [{ promoRuleId: 'gift-1', productId: gift, quantity: over.gifts ?? 0, triggerProductId: id }].filter(
          (g) => g.quantity > 0,
        ),
        shippingAppliedRuleId: 'ship-1',
        shippingFeeOverride: over.ongkir ?? 4500, // saves 1.000
      };
    };
    const place = async () => {
      await h.cartService.setItem(h.customer, id, 2, false);
      return h.service.checkout(h.customer, { deliveryAddress: address }, AUTH);
    };

    it.each([
      ['the lower price', { price: 6000 }, { subtotal: 12000, discount: 0, deliveryFee: 10000 }, { lines: ['rule-1'] }],
      ['the order discount', { order: 5000 }, { subtotal: 16000, discount: 5000, deliveryFee: 10000 }, { order: 'order-1' }],
      ['the gift', { gifts: 2 }, { subtotal: 16000, discount: 0, deliveryFee: 10000 }, { gifts: ['gift-1'] }],
      ['the lower ongkir', { ongkir: 1000 }, { subtotal: 16000, discount: 0, deliveryFee: 2000 }, { shipping: 'ship-1' }],
    ] as [string, Parameters<typeof offer>[0], object, { lines?: string[]; order?: string; gifts?: string[]; shipping?: string }][])(
      'gives %s alone when that saves the most, and credits no other rule',
      async (_name, over, bill, credited) => {
        offer(over);
        const order = await place();
        expect(order).toMatchObject(bill);
        expect(order.items.some((i) => i.productId === gift)).toBe(credited.gifts !== undefined);
        const audit = h.promoAutoApply.applyCalls[0];
        expect(audit.lines[0].appliedRuleIds).toEqual(credited.lines ?? []);
        expect(audit.orderDiscountRuleId ?? null).toBe(credited.order ?? null);
        expect((audit.gifts ?? []).map((g) => g.promoRuleId)).toEqual(credited.gifts ?? []);
        expect(audit.shippingAppliedRuleId).toBe(credited.shipping ?? null);
      },
    );

    it('a pick-up never spends its one promo on the ongkir', async () => {
      offer({ ongkir: 0 }); // would be worth 10.000 on a delivery
      const basket = await h.price(two(), depot, true);
      expect(basket).toMatchObject({ subtotal: 16000, promoOrderDiscount: 1500, shippingFee: 0 });
      expect(basket.autoPromoQuote.shippingAppliedRuleId).toBeNull();
    });
  });

  it('a promo that changed nothing does not block the voucher', async () => {
    h.promoAutoApply.quoteResult = { ...noPromo, shippingAppliedRuleId: 's', shippingFeeOverride: 9000 };
    expect((await h.price(two())).promoApplied).toBe(false);
    h.promoAutoApply.quoteResult = { ...noPromo, shippingAppliedRuleId: 's', shippingFeeOverride: 1 };
    // Nobody delivers a pick-up, so a shipping promo gives it nothing.
    expect((await h.price(two(), depot, true)).promoApplied).toBe(false);
  });

  it('an agen is still told the agen reason, not the promo one', async () => {
    h.reseller.result = { active: true, discountPct: 0, flatGallonPriceIdr: 5000, homeDepotId: depot.id };
    h.promoAutoApply.quoteResult = { ...noPromo, lines: [line(id, 7000)] };
    const basket = await h.service.priceBasket(h.customer, depot, two(), false, () => h.reseller.get(AUTH));
    await expect(h.settle(basket, { voucherInput: 'X' })).rejects.toBeInstanceOf(ResellerVoucherNotAllowedError);
  });

  /*
   * Owner decision 2026-12-30: an agen pays the agen price and gets no promo of any kind, the way
   * a voucher is refused to them.
   */
  describe('an agen gets no promo', () => {
    const agen = (over: object = {}) => ({
      active: true,
      discountPct: 0,
      flatGallonPriceIdr: 5000,
      homeDepotId: depot.id,
      ...over,
    });
    const price = () => h.service.priceBasket(h.customer, depot, two(), false, () => h.reseller.get(AUTH));

    it.each([
      ['a lower price', () => ({ lines: [line(id, 4000)] })],
      ['free units', () => ({ lines: [line(id, 8000, 2)] })],
      ['an order discount', () => ({ orderDiscountRuleId: 'o', orderDiscountAmount: 9000 })],
      ['a gift', () => ({ gifts: [{ promoRuleId: 'g', productId: h.gallon(3000), quantity: 1, triggerProductId: id }] })],
      ['a cheaper ongkir', () => ({ shippingAppliedRuleId: 's', shippingFeeOverride: 0 })],
    ] as [string, () => object][])('not even %s: the bill is the agen price alone', async (_name, offer) => {
      h.reseller.result = agen();
      h.promoAutoApply.quoteResult = { ...noPromo, ...offer() };
      await h.cartService.setItem(h.customer, id, 2, false);
      const order = await h.service.checkout(h.customer, { deliveryAddress: address }, AUTH);
      expect(order).toMatchObject({ subtotal: 16000, discount: 6000, deliveryFee: 10000, total: 20000 });
      expect(order.items.map((i) => [i.productId, i.unitPrice, i.quantity])).toEqual([[id, 8000, 2]]);
      // No rule is credited with an order it did not price.
      const audit = h.promoAutoApply.applyCalls[0];
      expect(audit.lines[0]).toMatchObject({ appliedRuleIds: [], freeQty: 0 });
      expect([audit.orderDiscountRuleId ?? null, audit.shippingAppliedRuleId, audit.gifts ?? []]).toEqual([null, null, []]);
    });

    it('is an ordinary customer, promos and all, at a depot that did not register them', async () => {
      h.reseller.result = agen({ homeDepotId: 'depot-elsewhere' });
      h.promoAutoApply.quoteResult = { ...noPromo, lines: [line(id, 7000)] };
      const basket = await price();
      expect(basket.subtotal).toBe(14000);
      expect(await h.settle(basket)).toMatchObject({ discount: 0 });
    });

    it('is an ordinary customer once the agen status is off, or when it cannot be read', async () => {
      h.promoAutoApply.quoteResult = { ...noPromo, lines: [line(id, 7000)] };
      h.reseller.result = agen({ active: false });
      expect((await price()).subtotal).toBe(14000);
      h.reseller.unavailableOnCheckoutRead = true;
      expect(await price()).toMatchObject({ subtotal: 14000, resellerUnavailable: true });
    });

    it.each([
      ['above the agen price: the agen price', -1000, 10000],
      ['below it: never marked up to the agen price', -4000, 8000],
    ])("keeps the depot's own price of the day as the list price, %s", async (_name, cut, goods) => {
      h.pricing.setRule(depot.id, id, 'FIXED', cut);
      h.reseller.result = agen();
      const basket = await price();
      expect(basket.subtotal - (await h.settle(basket)).discount).toBe(goods);
    });
  });

  it('checkout: the voucher replaces the promos (two galons, one paid, at the normal price)', async () => {
    h.promoAutoApply.quoteResult = { ...noPromo, lines: [line(id, 7000, 2)] };
    h.promo.quoteDiscount = 8000;
    const order = await checkout({ voucherReplacesPromos: true });
    expect(order).toMatchObject({ subtotal: 16000, discount: 8000, deliveryFee: 10000, total: 18000 });
    expect(order.items.map((i) => [i.unitPrice, i.quantity])).toEqual([[8000, 2]]);
    const priced = { subtotal: 16000, shippingFee: 10000, lines: [expect.objectContaining({ unitPrice: 8000, quantity: 2 })] };
    expect(h.promo.quoteCalls).toEqual([expect.objectContaining(priced)]);
    expect(h.promo.redeemCalls).toEqual([expect.objectContaining(priced)]);
    // No rule is credited with an order it did not price.
    expect(h.promoAutoApply.applyCalls[0].lines[0]).toMatchObject({ appliedRuleIds: [], freeQty: 0, unitPriceAfter: 8000 });
    expect(h.orders.notes).toEqual([]);
  });

  it('checkout from an app that still adds the two up is refused, with nothing placed, burned or emptied', async () => {
    h.promoAutoApply.quoteResult = { ...noPromo, lines: [line(id, 8000, 2)] };
    await expect(checkout()).rejects.toMatchObject({ code: 'ORDER_VOUCHER_WITH_PROMO', status: 422 });
    expect(h.promo.redeemCalls).toHaveLength(0);
    expect(h.inventory.reserveCalls).toHaveLength(0);
    expect(await h.cart.findByCustomer(h.customer)).toHaveLength(1);
  });

  it('checkout from such an app still takes the voucher when no promo touches the basket', async () => {
    h.promo.quoteDiscount = 8000;
    expect(await checkout()).toMatchObject({ discount: 8000, total: 18000 });
  });

  /*
   * The depot's own price cut of the day (a dynamic rule) is a promo to the customer, at every
   * depot: a voucher or a free galon is sold at the normal price.
   */
  describe("the depot's price cut of the day", () => {
    beforeEach(() => h.pricing.setRule(depot.id, id, 'FIXED', -1000));

    it('stands on its own when nothing else is taken', async () => {
      expect(await h.price(two())).toMatchObject({ subtotal: 14000 });
    });

    it('stands aside for a voucher', async () => {
      h.promo.quoteDiscount = 8000;
      const order = await checkout({ voucherReplacesPromos: true });
      expect(order).toMatchObject({ subtotal: 16000, discount: 8000, total: 18000 });
      const priced = { subtotal: 16000, lines: [expect.objectContaining({ unitPrice: 8000, quantity: 2 })] };
      expect(h.promo.quoteCalls).toEqual([expect.objectContaining(priced)]);
      expect(h.promo.redeemCalls).toEqual([expect.objectContaining(priced)]);
    });

    it('refuses the voucher of an app that still shows the two together', async () => {
      await expect(checkout()).rejects.toMatchObject({ code: 'ORDER_VOUCHER_WITH_PROMO' });
      expect(h.promo.redeemCalls).toHaveLength(0);
    });

    it('stands aside for a free galon, and the audit row credits the free galon alone', async () => {
      h.promoAutoApply.quoteResult = { ...noPromo, lines: [line(id, 8000, 1)] };
      const basket = await h.price(two());
      expect(basket.subtotal).toBe(16000);
      expect(basket.items.map((i) => [i.unitPrice, i.quantity])).toEqual([[8000, 2], [0, 1]]);
      expect(basket.appliedLines).toEqual([
        { productId: id, unitPrice: 8000, quantity: 2, appliedRuleIds: ['rule-1'], unitPriceAfter: 8000, freeQty: 1 },
      ]);
    });

    it('holds the delivery minimum against the price the order is sold at', async () => {
      const strict = { ...depot, minOrderAmount: 15000 };
      await expect(h.price(two(), strict)).rejects.toBeInstanceOf(BelowMinimumOrderError);
      await expect(
        h.service.priceBasket(h.customer, strict, two(), false, noReseller, { withoutPromos: true }),
      ).resolves.toMatchObject({ subtotal: 16000 });
    });

    it('a day the depot charges more keeps its price under a voucher, on any app', async () => {
      h.pricing.setRule(depot.id, id, 'FIXED', 1000);
      expect(await checkout()).toMatchObject({ subtotal: 18000 });
    });
  });

  it('the flag alone changes nothing: without a voucher the promos apply', async () => {
    h.promoAutoApply.quoteResult = { ...noPromo, lines: [line(id, 7000)] };
    const order = await checkout({ voucherCode: '  ', voucherReplacesPromos: true });
    expect(order.subtotal).toBe(14000);
  });
});
