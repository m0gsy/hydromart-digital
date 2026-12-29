import { randomUUID } from 'node:crypto';

import { CartService } from '../../src/application/services/cart.service';
import { OrderService } from '../../src/application/services/order.service';
import { DeliveryAddressSnapshot } from '../../src/application/ports/order.repository';
import {
  AutoApplyCartLine,
  AutoApplyChannel,
  AutoApplyQuoteResult,
} from '../../src/application/ports/promo-auto-apply.port';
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
  buildOutbox,
  buildTestConfig,
} from '../support/fakes';

/**
 * A promo-service stand-in that prices like PR-A: the offer is judged from the NORMAL price
 * (`unitPrice`), and only counts when it beats the price after the dynamic rule
 * (`currentPrice ?? unitPrice`).
 */
class CheapestWinsPromo extends FakePromoAutoApply {
  offer: { kind: 'PERCENT'; pct: number } | { kind: 'SPECIAL'; price: number } = { kind: 'PERCENT', pct: 10 };

  override async quote(
    depotId: string | null,
    channel: AutoApplyChannel,
    lines: AutoApplyCartLine[],
    firstOrder?: boolean,
  ): Promise<AutoApplyQuoteResult> {
    this.quoteCalls.push({ depotId, channel, lines, firstOrder });
    return {
      lines: lines.map((l) => {
        const current = l.currentPrice ?? l.unitPrice;
        const offered =
          this.offer.kind === 'SPECIAL'
            ? this.offer.price
            : Math.max(1, Math.round((l.unitPrice * (100 - this.offer.pct)) / 100));
        const won = offered < current;
        const after = won ? offered : current;
        return {
          productId: l.productId,
          appliedRuleIds: won ? ['r-promo'] : [],
          unitPriceAfter: after,
          freeQty: 0,
          lineTotal: after * l.quantity,
        };
      }),
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };
  }
}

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

const depot = {
  id: 'depot-home',
  lat: -6.9,
  lng: 107.6,
  serviceRadiusKm: 10,
  deliveryFee: 5000,
  minOrderAmount: null,
};

describe('cart preview and checkout agree under dynamic price + promo (cheapest wins)', () => {
  let orders: InMemoryOrderRepository;
  let catalog: FakeProductCatalog;
  let pricing: FakeDepotPricing;
  let promo: CheapestWinsPromo;
  let cartService: CartService;
  let service: OrderService;
  const customer = randomUUID();

  beforeEach(() => {
    orders = new InMemoryOrderRepository();
    const cartRepo = new InMemoryCartRepository();
    catalog = new FakeProductCatalog();
    pricing = new FakeDepotPricing();
    promo = new CheapestWinsPromo();
    const resellerDiscount = new FakeResellerDiscount();
    const depots = new FakeDepotDirectory();
    depots.depots = [depot];
    const config = buildTestConfig();
    cartService = new CartService(cartRepo, catalog, pricing, resellerDiscount, config, promo, orders, depots);
    service = new OrderService(
      orders,
      cartRepo,
      catalog,
      depots,
      pricing,
      new FakeLoyaltyCoordination(),
      new FakeReferralCoordination(),
      new FakeMembership(),
      resellerDiscount,
      new FakeCustomerDirectory(),
      new FakeNotification(),
      new FakePromo(),
      promo,
      new FakeInventory(),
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
  });

  const setup = async (base: number, rule?: ['PERCENT' | 'FIXED', number]): Promise<string> => {
    const p = catalog.seed({ id: randomUUID(), basePrice: base, isGallon: true });
    if (rule) pricing.setRule(depot.id, p.id, rule[0], rule[1]);
    await cartService.setItem(customer, p.id, 2, false, depot.id);
    return p.id;
  };

  const both = async () => {
    const view = await cartService.view(customer, depot.id);
    const order = await service.checkout(customer, { deliveryAddress: address });
    const cartUnit = view.promo?.lines[0]?.unitPriceAfter ?? view.items[0].unitPrice;
    return { view, order, cartUnit, billedUnit: order.items[0].unitPrice };
  };

  it('(a) normal 20000, dynamic +10% = 22000, promo 10% -> 18000 on both', async () => {
    await setup(20000, ['PERCENT', 10]);
    const { view, order, cartUnit, billedUnit } = await both();
    expect(view.items[0].unitPrice).toBe(22000);
    expect(cartUnit).toBe(18000);
    expect(billedUnit).toBe(18000);
    expect(view.promo?.subtotal).toBe(order.subtotal);
  });

  it('(b) normal 8000, dynamic 7500, promo 10% -> 7200 on both', async () => {
    await setup(8000, ['FIXED', -500]);
    const { view, order, cartUnit, billedUnit } = await both();
    expect(cartUnit).toBe(7200);
    expect(billedUnit).toBe(7200);
    expect(view.promo?.subtotal).toBe(order.subtotal);
  });

  it('(c) dynamic 6500 vs special 7000 -> 6500 on both, no promo attributed', async () => {
    promo.offer = { kind: 'SPECIAL', price: 7000 };
    await setup(8000, ['FIXED', -1500]);
    const { view, order, cartUnit, billedUnit } = await both();
    expect(cartUnit).toBe(6500);
    expect(billedUnit).toBe(6500);
    expect(view.promo).toBeNull();
    expect(order.subtotal).toBe(13000);
  });

  describe('the quote body only carries currentPrice when a dynamic rule changed the price', () => {
    it('no dynamic rule: cart and checkout send the plain line, no currentPrice key', async () => {
      await setup(8000);
      await both();
      for (const call of promo.quoteCalls) {
        expect(call.lines[0]).toEqual({
          productId: expect.any(String),
          categoryId: null,
          quantity: 2,
          unitPrice: 8000,
          skipPromo: false,
        });
        expect('currentPrice' in call.lines[0]).toBe(false);
      }
      expect(promo.quoteCalls.length).toBeGreaterThanOrEqual(2);
    });

    it('with a dynamic rule: cart and checkout send normal + current', async () => {
      await setup(8000, ['FIXED', -500]);
      await both();
      expect(promo.quoteCalls.length).toBeGreaterThanOrEqual(2);
      for (const call of promo.quoteCalls) {
        expect(call.lines[0]).toMatchObject({ unitPrice: 8000, currentPrice: 7500 });
      }
    });
  });

  it("names the normal price beside the depot's cut, so the app can show what a voucher order costs", async () => {
    promo.offer = { kind: 'PERCENT', pct: 0 };
    await setup(8000, ['FIXED', -1000]);
    const view = await cartService.view(customer, depot.id);
    expect(view.items[0]).toMatchObject({ unitPrice: 7000, normalUnitPrice: 8000 });
  });

  it('a price the depot raised is the normal price', async () => {
    promo.offer = { kind: 'PERCENT', pct: 0 };
    await setup(8000, ['FIXED', 1000]);
    const view = await cartService.view(customer, depot.id);
    expect(view.items[0]).toMatchObject({ unitPrice: 9000, normalUnitPrice: 9000 });
  });

  /*
   * Owner decision 2026-12-30: whatever kinds match, the order gets one. The cart has to pick the
   * same one checkout bills, or the customer is shown a price that changes at the button.
   */
  it.each([
    ['the lower price', { unitPriceAfter: 2000 }],
    ['the free galon', { freeQty: 2 }],
    ['the order discount', { order: 12000 }],
    ['the gift', { giftQty: 3 }],
    ['the lower ongkir', { override: 0 }],
  ])('every kind of promo matches: cart and checkout both give %s alone', async (_name, best) => {
    const o = { unitPriceAfter: 8000, freeQty: 0, order: 3000, giftQty: 1, override: 4000, ...best };
    const id = await setup(8000, ['FIXED', -500]);
    const gift = catalog.seed({ id: randomUUID(), basePrice: 4500, isGallon: false });
    jest.spyOn(promo, 'quote').mockResolvedValue({
      lines: [
        {
          productId: id,
          appliedRuleIds: ['r-item'],
          unitPriceAfter: o.freeQty ? 8000 : Math.min(o.unitPriceAfter, 7500),
          freeQty: o.freeQty,
          lineTotal: 0,
        },
      ],
      orderDiscountRuleId: 'r-order',
      orderDiscountAmount: o.order,
      gifts: [{ promoRuleId: 'r-gift', productId: gift.id, quantity: o.giftQty, triggerProductId: id }],
      shippingAppliedRuleId: 'r-ship',
      shippingFeeOverride: o.override,
    });
    const { promo: shown } = await cartService.view(customer, depot.id);
    const order = await service.checkout(customer, { deliveryAddress: address });

    const paid = order.items.find((i) => i.unitPrice > 0);
    const freeUnits = order.items.filter((i) => i.productId === id && i.unitPrice === 0).reduce((n, i) => n + i.quantity, 0);
    const gifts = order.items.filter((i) => i.productId === gift.id).map((i) => i.quantity);
    const ongkir = order.deliveryFee / (2 + freeUnits);
    expect({
      subtotal: shown?.subtotal,
      unit: shown?.lines[0]?.unitPriceAfter ?? 8000,
      freeUnits: shown?.lines[0]?.freeQty ?? 0,
      discount: shown?.orderDiscount,
      gifts: shown?.gifts.map((g) => g.quantity),
      ongkir: shown?.shippingFeeOverride ?? depot.deliveryFee,
    }).toEqual({ subtotal: order.subtotal, unit: paid?.unitPrice, freeUnits, discount: order.discount, gifts, ongkir });

    const given = [
      (paid?.unitPrice ?? 0) < 8000 && 'the lower price',
      freeUnits > 0 && 'the free galon',
      order.discount > 0 && 'the order discount',
      gifts.length > 0 && 'the gift',
      ongkir < depot.deliveryFee && 'the lower ongkir',
    ].filter(Boolean);
    expect(given).toEqual([_name]);
  });

  it('a free galon drops the depot cut in the cart exactly as checkout bills it', async () => {
    const id = await setup(8000, ['FIXED', -1000]);
    jest.spyOn(promo, 'quote').mockResolvedValue({
      lines: [{ productId: id, appliedRuleIds: ['r-free'], unitPriceAfter: 8000, freeQty: 1, lineTotal: 16000 }],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    });
    const view = await cartService.view(customer, depot.id);
    const order = await service.checkout(customer, { deliveryAddress: address });
    expect(view.items[0]).toMatchObject({ unitPrice: 8000, lineTotal: 16000 });
    expect(view).toMatchObject({ subtotal: 16000, promo: { subtotal: 16000, savings: 0 } });
    expect(order.subtotal).toBe(16000);
  });
});
