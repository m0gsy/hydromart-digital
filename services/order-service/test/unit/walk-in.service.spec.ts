import { randomUUID } from 'node:crypto';

import * as alerter from '@hydromart/platform';
import { AuthenticatedUser } from '@hydromart/platform';

import { OrderService } from '../../src/application/services/order.service';
import { ANONYMOUS_CUSTOMER_ID } from '../../src/domain/anonymous';
import {
  AnonymousVoucherNotAllowedError,
  CounterBuyerUnresolvedError,
  CounterBasketChangedError,
  CounterBelowMinimumError,
  CounterDeliveryUnavailableError,
  CounterSaleNotYoursError,
  CounterSaleWithCourierError,
  CounterTotalChangedError,
  DuplicateCheckoutError,
  EmptyCartError,
  InsufficientStockError,
  InvalidStatusTransitionError,
  NoOpenShiftError,
  NotACounterSaleError,
  OrderAlreadyVoidedError,
  PaymentReversalFailedError,
  ProductUnavailableError,
  ResellerVoucherNotAllowedError,
  ShippingVoucherAtCounterError,
  VoidWindowClosedError,
  VoucherRejectedError,
} from '../../src/domain/errors';
import { OrderStatus, nextStatuses } from '../../src/domain/order-status';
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

const DEPOT = '11111111-1111-4111-8111-111111111111';

describe('OrderService.walkInSale', () => {
  let orders: InMemoryOrderRepository;
  let catalog: FakeProductCatalog;
  let depots: FakeDepotDirectory;
  let loyalty: FakeLoyaltyCoordination;
  let referral: FakeReferralCoordination;
  let recommendation: FakeRecommendationCoordination;
  let forecast: FakeForecastCoordination;
  let franchiseRevenue: FakeFranchiseRevenue;
  let gallonIssue: FakeGallonIssue;
  let notification: FakeNotification;
  let inventory: FakeInventory;
  let membership: FakeMembership;
  let promo: FakePromo;
  let promoAutoApply: FakePromoAutoApply;
  let shift: FakeCashierShift;
  let cart: InMemoryCartRepository;
  let paymentReversal: FakePaymentReversal;
  let pricing: FakeDepotPricing;
  let directory: FakeCustomerDirectory;
  let resellerDiscount: FakeResellerDiscount;
  let service: OrderService;

  let config: ReturnType<typeof buildTestConfig>;
  const operator: AuthenticatedUser = {
    sub: 'op-1',
    role: 'KEPALA_DEPOT' as never,
    phone: '08',
    depotId: DEPOT,
  };

  beforeEach(() => {
    orders = new InMemoryOrderRepository();
    cart = new InMemoryCartRepository();
    catalog = new FakeProductCatalog();
    depots = new FakeDepotDirectory();
    pricing = new FakeDepotPricing();
    directory = new FakeCustomerDirectory();
    resellerDiscount = new FakeResellerDiscount();
    loyalty = new FakeLoyaltyCoordination();
    referral = new FakeReferralCoordination();
    recommendation = new FakeRecommendationCoordination();
    forecast = new FakeForecastCoordination();
    franchiseRevenue = new FakeFranchiseRevenue();
    gallonIssue = new FakeGallonIssue();
    notification = new FakeNotification();
    inventory = new FakeInventory();
    membership = new FakeMembership();
    promo = new FakePromo();
    promoAutoApply = new FakePromoAutoApply();
    shift = new FakeCashierShift();
    paymentReversal = new FakePaymentReversal();
    depots.owners.set(DEPOT, 'owner-1');
    config = buildTestConfig();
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
      directory,
      notification,
      promo,
      promoAutoApply,
      inventory,
      buildCartService(cart, catalog),
      config,
      recommendation,
      forecast,
      franchiseRevenue,
      gallonIssue,
      shift,
      paymentReversal,
      buildOutbox(orders),
      new FakePaymentsOfOrders(),
    );
  });

  const sell = async (quantity = 2, extra: Record<string, unknown> = {}) => {
    const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
    return service.walkInSale(operator, {
      depotId: DEPOT,
      lines: [{ productId: product.id, quantity }],
      ...extra,
    });
  };

  /**
   * The order remembers who rang it. The shift already said whose DRAWER the cash was in;
   * without this nothing could say how much each cashier SOLD.
   */
  describe('cashier attribution', () => {
    const stored = (id: string) =>
      orders.rows.find((r) => r.id === id) as unknown as {
        cashierId?: string | null;
        cashierLabel?: string | null;
      };

    // The label is only a fallback (the reports name the cashier by account), and it never
    // holds the whole phone number: it used to print on the depot's daily PDF.
    it('records the auth subject and a fallback label that hides the phone', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const order = await service.walkInSale(
        { ...operator, phone: '+6281234565678' },
        { depotId: DEPOT, lines: [{ productId: product.id, quantity: 1 }] },
      );
      expect(stored(order.id).cashierId).toBe('op-1');
      expect(stored(order.id).cashierLabel).toBe('0812****5678');
    });

    it('stores no label, never the account id, when the token has no usable phone', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const order = await service.walkInSale(
        { ...operator, phone: null },
        { depotId: DEPOT, lines: [{ productId: product.id, quantity: 1 }] },
      );
      expect(stored(order.id).cashierLabel).toBeNull();
      // Too short to be a number at all (a test token): still no label rather than an empty one.
      expect(stored((await sell()).id).cashierLabel).toBeNull();
    });
  });

  /**
   * C12 · the cashier screen stops guessing.
   *
   * The screen added up shelf prices while the server applied tier, agen and voucher on
   * top. Three numbers reached three places: the cash-short guard used the SCREEN's total,
   * so an agen handing over exact money was refused by the till; the change on screen
   * disagreed with the change on the receipt; and a cashier who trusted the screen
   * collected more than was recorded — a phantom surplus at shift close, stacked on C2.
   *
   * The decisive property is not "a quote endpoint exists" but that the quote and the sale
   * are the SAME function. A second implementation is the same bug again with one more
   * place to forget, so that is what these assert.
   */
  /**
   * C8 · a replay is only a replay if it is the same sale.
   *
   * The till holds one attempt key until a submit succeeds (B-13, so a retry after a
   * timeout returns the sale already recorded instead of selling the goods twice). A
   * cashier who edited the basket after a failure therefore sent NEW goods under the OLD
   * key — the guard matched on the key alone, handed back the first order, and the screen
   * printed a receipt for goods that were never on the counter.
   */
  describe('C8 · the same key with a different basket', () => {
    // Owner, 2026-12-29: a franchise owner's own product is sold at their depot and nowhere else.
  it('does not ring up a product only another depot sells', async () => {
    const product = catalog.seed({ id: randomUUID(), basePrice: 5000 });
    const sale = { depotId: DEPOT, lines: [{ productId: product.id, quantity: 1 }] };
    catalog.soldOnlyAt.set(product.id, randomUUID());
    await expect(service.walkInSale(operator, sale)).rejects.toBeInstanceOf(ProductUnavailableError);
    catalog.soldOnlyAt.set(product.id, DEPOT);
    await expect(service.walkInSale(operator, sale)).resolves.toMatchObject({ depotId: DEPOT });
  });

  it('still returns the same sale for a true retry', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const sale = { depotId: DEPOT, lines: [{ productId: product.id, quantity: 2 }] };

      const first = await service.walkInSale(operator, { ...sale, idempotencyKey: 'till-1' });
      const again = await service.walkInSale(operator, { ...sale, idempotencyKey: 'till-1' });

      expect(again.id).toBe(first.id);
      expect(orders.rows).toHaveLength(1);
    });

    it('refuses rather than replaying a sale nobody made', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });

      await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: product.id, quantity: 2 }],
        idempotencyKey: 'till-1',
      });

      // The buyer changed their mind; the cashier fixed the quantity and pressed Bayar.
      await expect(
        service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: product.id, quantity: 5 }],
          idempotencyKey: 'till-1',
        }),
      ).rejects.toBeInstanceOf(CounterBasketChangedError);
      expect(orders.rows).toHaveLength(1);
    });

    it('treats the same goods in a different order as the same basket', async () => {
      const a = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const b = catalog.seed({ id: randomUUID(), basePrice: 5000 });

      const first = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [
          { productId: a.id, quantity: 1 },
          { productId: b.id, quantity: 2 },
        ],
        idempotencyKey: 'till-2',
      });
      const again = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [
          { productId: b.id, quantity: 2 },
          { productId: a.id, quantity: 1 },
        ],
        idempotencyKey: 'till-2',
      });

      expect(again.id).toBe(first.id);
    });

    /*
     * Fix 2 (promo-order-integration review): a BOGO match splits one product into a paid
     * row + a separate free row (`unitPrice: 0`) in the STORED order. The cashier's retry
     * resends the ORIGINAL basket, with no concept of that free row — `sameBasket` must
     * collapse the stored free row back onto its paired paid row before comparing, or a
     * legitimate retry gets refused as `CounterBasketChangedError` (exactly the failure
     * mode the replay guard exists to prevent).
     */
    it('still matches a BOGO-matched order against the ORIGINAL (no-free-row) retry basket', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 8000 });
      promoAutoApply.quoteResult = {
        lines: [{ productId: p.id, appliedRuleIds: ['bogo-1'], unitPriceAfter: 8000, freeQty: 1, lineTotal: 32000 }],
        shippingAppliedRuleId: null,
        shippingFeeOverride: null,
      };
      const sale = { depotId: DEPOT, lines: [{ productId: p.id, quantity: 4 }] };

      const first = await service.walkInSale(operator, { ...sale, idempotencyKey: 'till-3' });
      expect(first.items).toHaveLength(2); // paid row + free row, stored

      // The retry sends exactly what the till originally rang up — quantity 4, no free row.
      const again = await service.walkInSale(operator, { ...sale, idempotencyKey: 'till-3' });

      expect(again.id).toBe(first.id);
      expect(orders.rows).toHaveLength(1);
    });
  });

  describe('W3 / W14 · the replay guard', () => {
    it('W3 · a timeout replay of a sale carrying a gift of ANOTHER product returns the order', async () => {
      const gift = catalog.seed({
        id: randomUUID(),
        basePrice: 5000,
        name: 'Botol',
        isGallon: false,
      });
      const trigger = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      promoAutoApply.quoteResult = {
        lines: [],
        shippingAppliedRuleId: null,
        shippingFeeOverride: null,
        gifts: [
          { promoRuleId: 'r-gift', productId: gift.id, quantity: 3, triggerProductId: trigger.id },
        ],
      };
      const sale = {
        depotId: DEPOT,
        lines: [{ productId: trigger.id, quantity: 2 }],
        idempotencyKey: 'till-gift',
      };

      const first = await service.walkInSale(operator, sale);
      expect(first.items.some((i) => i.productId === gift.id)).toBe(true);
      const again = await service.walkInSale(operator, sale);

      expect(again.id).toBe(first.id);
      expect(orders.rows).toHaveLength(1);
    });

    /*
     * WALK-1: the lost race inside reserveThenCreate looked the winner up by (buyer, key). An
     * anonymous sale's buyer is the sentinel every till shares, so its unique index makes two
     * cashiers' equal keys collide, and the second cashier was handed the first one's sale
     * (maybe another depot's), past the basket check.
     */
    describe('WALK-1 · the lost race answers by cashier, like the pre-check', () => {
      const otherCashier: AuthenticatedUser = { ...operator, sub: 'op-2', phone: '09' };

      it("refuses another cashier's equal key instead of handing over the first cashier's sale", async () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
        const first = await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 1 }],
          idempotencyKey: 'till-shared',
        });
        inventory.releaseCalls.length = 0;

        await expect(
          service.walkInSale(otherCashier, {
            depotId: DEPOT,
            lines: [{ productId: p.id, quantity: 3 }],
            idempotencyKey: 'till-shared',
          }),
        ).rejects.toBeInstanceOf(DuplicateCheckoutError);

        expect(orders.rows.map((r) => r.id)).toEqual([first.id]);
        expect(inventory.releaseCalls).toHaveLength(1); // the loser's own hold went back
      });

      it('answers a double tap that got past the pre-check with the first sale', async () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
        const sale = {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 2 }],
          idempotencyKey: 'till-tap',
        };
        const first = await service.walkInSale(operator, sale);
        jest.spyOn(orders, 'findByCashierIdempotencyKey').mockResolvedValueOnce(null);

        const again = await service.walkInSale(operator, sale);

        expect(again.id).toBe(first.id);
        expect(orders.rows).toHaveLength(1);
      });

      it('still refuses a changed basket when the race is lost (C8)', async () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
        await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 2 }],
          idempotencyKey: 'till-edit',
        });
        jest.spyOn(orders, 'findByCashierIdempotencyKey').mockResolvedValueOnce(null);

        await expect(
          service.walkInSale(operator, {
            depotId: DEPOT,
            lines: [{ productId: p.id, quantity: 5 }],
            idempotencyKey: 'till-edit',
          }),
        ).rejects.toBeInstanceOf(CounterBasketChangedError);
        expect(orders.rows).toHaveLength(1);
      });
    });

    it('W14 · the same key with a phone added is refused, not booked as a second sale', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      directory.byPhone.set('08123', '77777777-7777-4777-8777-777777777777');
      const sale = {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 1 }],
        idempotencyKey: 'till-w14',
      };

      await service.walkInSale(operator, sale);
      await expect(
        service.walkInSale(operator, { ...sale, customerPhone: '08123' }),
      ).rejects.toBeInstanceOf(CounterBasketChangedError);

      expect(orders.rows).toHaveLength(1);
    });

    it('W14 · the same key with a voucher added is refused', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const sale = {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 1 }],
        customerPhone: '08123',
        idempotencyKey: 'till-w14v',
      };
      directory.byPhone.set('08123', '77777777-7777-4777-8777-777777777777');

      await service.walkInSale(operator, sale);
      promo.quoteDiscount = 1000;
      await expect(
        service.walkInSale(operator, { ...sale, voucherCode: 'HEMAT' }),
      ).rejects.toBeInstanceOf(CounterBasketChangedError);
      expect(orders.rows).toHaveLength(1);
    });

    it('W14 · the same key with a delivery address added is refused', async () => {
      depots.depots = [
        {
          id: DEPOT,
          lat: -6.9,
          lng: 107.6,
          serviceRadiusKm: 10,
          deliveryFee: 5000,
          minOrderAmount: null,
        },
      ];
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const sale = {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 1 }],
        idempotencyKey: 'till-w14d',
      };

      await service.walkInSale(operator, sale);
      await expect(
        service.walkInSale(operator, {
          ...sale,
          deliveryAddress: {
            recipientName: 'Budi',
            phone: '0812',
            addressLine: 'Jl. Merdeka 10',
            city: 'Bandung',
            province: 'Jawa Barat',
            postalCode: null,
            latitude: -6.9,
            longitude: 107.6,
            notes: null,
          },
        }),
      ).rejects.toBeInstanceOf(CounterBasketChangedError);
      expect(orders.rows).toHaveLength(1);
    });

    it('W14 · a true retry of a delivery returns it; another address is refused', async () => {
      depots.depots = [
        { id: DEPOT, lat: -6.9, lng: 107.6, serviceRadiusKm: 10, deliveryFee: 5000, minOrderAmount: null },
      ];
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const address = {
        recipientName: 'Budi',
        phone: '0812',
        addressLine: 'Jl. Merdeka 10',
        city: 'Bandung',
        province: 'Jawa Barat',
        postalCode: null,
        latitude: -6.9,
        longitude: 107.6,
        notes: null,
      };
      const sale = {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 1 }],
        deliveryAddress: address,
        idempotencyKey: 'till-w14a',
      };
      const first = await service.walkInSale(operator, sale);
      expect((await service.walkInSale(operator, sale)).id).toBe(first.id);
      await expect(
        service.walkInSale(operator, {
          ...sale,
          deliveryAddress: { ...address, addressLine: 'Jl. Lain 1' },
        }),
      ).rejects.toBeInstanceOf(CounterBasketChangedError);
      expect(orders.rows).toHaveLength(1);
    });

    it('W14 · a true retry of a sale that used a voucher returns it', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      directory.byPhone.set('08123', '77777777-7777-4777-8777-777777777777');
      promo.quoteDiscount = 1000;
      const sale = {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 1 }],
        customerPhone: '08123',
        voucherCode: 'HEMAT',
        idempotencyKey: 'till-w14vv',
      };
      const first = await service.walkInSale(operator, sale);
      expect((await service.walkInSale(operator, sale)).id).toBe(first.id);
    });

    it('W14 · a true retry with the phone resolves to the same sale', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      directory.byPhone.set('08123', '77777777-7777-4777-8777-777777777777');
      const sale = {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 1 }],
        customerPhone: '08123',
        idempotencyKey: 'till-w14ok',
      };
      const first = await service.walkInSale(operator, sale);
      const again = await service.walkInSale(operator, sale);
      expect(again.id).toBe(first.id);
      expect(orders.rows).toHaveLength(1);
    });
  });

  /*
   * Fix 1 + Fix 7 (promo-order-integration review): the first real round-trip test for a
   * BUY_X_GET_Y match through walkInSale() — the free row must reach the order's `items`,
   * inventory must be asked to reserve ONE summed line (not two), and the audit call must
   * carry the correct `AutoApplyApplyInput`.
   */
  it('Fix 7: walkInSale() round-trips a BUY_X_GET_Y match (items, summed reserve, audit call)', async () => {
    const p = catalog.seed({ id: randomUUID(), basePrice: 8000 });
    promoAutoApply.quoteResult = {
      lines: [{ productId: p.id, appliedRuleIds: ['bogo-1'], unitPriceAfter: 8000, freeQty: 1, lineTotal: 32000 }],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };

    const order = await service.walkInSale(operator, {
      depotId: DEPOT,
      lines: [{ productId: p.id, quantity: 4 }],
    });

    expect(order.items).toHaveLength(2);
    expect(order.items[0]).toMatchObject({ productId: p.id, quantity: 4, unitPrice: 8000 });
    expect(order.items[1]).toMatchObject({ productId: p.id, quantity: 1, unitPrice: 0 });

    expect(inventory.reserveCalls).toHaveLength(1);
    expect(inventory.reserveCalls[0].items).toEqual([{ productId: p.id, quantity: 5 }]);

    // A pick-up is born COMPLETED, so its completion fan-out (consumeStock) fires at
    // creation — this is pass 1's main C1 bug (free units never deducted), pinned here too.
    expect(inventory.calls).toHaveLength(1);
    expect(inventory.calls[0].items).toEqual([{ productId: p.id, quantity: 5 }]);

    expect(promoAutoApply.applyCalls).toHaveLength(1);
    expect(promoAutoApply.applyCalls[0]).toMatchObject({
      orderId: order.id,
      lines: [
        {
          productId: p.id,
          unitPrice: 8000,
          quantity: 4,
          appliedRuleIds: ['bogo-1'],
          unitPriceAfter: 8000,
          freeQty: 1,
        },
      ],
    });
  });

  /**
   * C11 · the buyer came to the depot and asked for it to be delivered.
   *
   * Not "the ongkir was forgotten" — the PATH did not exist. And the hole that is easiest
   * to miss is not the fee: a walk-in is born COMPLETED and `TRANSITIONS[COMPLETED]` is
   * EMPTY, so a courier could never be assigned. Charging ongkir alone would have billed
   * for a delivery nobody could perform.
   */
  describe('C11 · antar dari konter', () => {
    /**
     * The counter never needed the depot DIRECTORY before — it priced from `input.depotId`
     * and charged no ongkir. A delivery does: the fee is the depot's own, read fail-closed,
     * because quoting a delivery fee from a depot nobody could reach would be inventing a
     * price at the till with the buyer standing there.
     */
    beforeEach(() => {
      depots.depots = [
        {
          id: DEPOT,
          lat: -6.9,
          lng: 107.6,
          serviceRadiusKm: 10,
          deliveryFee: 5000,
          minOrderAmount: null,
        },
      ];
    });

    const ADDRESS = {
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

    // HD-6 (#24-A): a delivery rung up at the till starts CONFIRMED. The courier takes the
    // empties at the door and records them herself, so booking them at the till too would
    // count them twice (the return ledger is unique per order).
    it('books the issue without the till empties when it completes (HD-6)', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000, isGallon: true });
      const order = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 2 }],
        emptiesReturned: 2,
        deliveryAddress: ADDRESS,
      });
      orders.outbox!.enqueue([{ topic: 'GALLON_ISSUE', orderId: order.id }]);
      await (
        service as unknown as { outboxService: { processDue(): Promise<unknown> } }
      ).outboxService.processDue();
      expect(gallonIssue.booked).toHaveLength(1);
      expect('emptiesReturned' in gallonIssue.booked[0]).toBe(false);
    });

    it('is born CONFIRMED so a courier can actually be assigned', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });

      const order = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 2 }],
        deliveryAddress: ADDRESS,
      });

      expect(order.status).toBe(OrderStatus.CONFIRMED);
      expect(nextStatuses(order.status).length).toBeGreaterThan(0);
    });

    it('a pick-up is still born COMPLETED, with no ongkir', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });

      const order = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 2 }],
      });

      expect(order.status).toBe(OrderStatus.COMPLETED);
      expect(order.deliveryFee).toBe(0);
    });

    // The empties rule used to read "walk-in AND first status COMPLETED"; it reads isPickup now,
    // so the two ways to collect at the depot (this and an app "ambil sendiri") are one rule.
    it('marks a counter pick-up as a pick-up, and a counter delivery as not', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });

      const collected = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 1 }],
      });
      const delivered = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 1 }],
        deliveryAddress: ADDRESS,
      });

      expect(collected.isPickup).toBe(true);
      expect(delivered.isPickup).toBe(false);
      // Both were rung up at the counter either way.
      expect(collected.isWalkIn && delivered.isWalkIn).toBe(true);
    });

    it('charges ongkir, and it is NOT a product line', async () => {
      const p = catalog.seed({
        id: randomUUID(),
        basePrice: 20000,
        isGallon: true,
        volumeMl: 19000,
      });

      const order = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 2 }],
        deliveryAddress: ADDRESS,
      });

      expect(order.deliveryFee).toBeGreaterThan(0);
      expect(order.total).toBe(order.subtotal + order.deliveryFee - order.discount);
      // The trap: ongkir smuggled in as a galon line would be discounted to the flat agen
      // price and would report as goods sold rather than as delivery.
      expect(order.items).toHaveLength(1);
      expect(order.items[0].productId).toBe(p.id);
    });

    /*
     * Fix 4 (promo-order-integration review, owner decision): a free BOGO galon still takes
     * a seat on the truck, so a counter DELIVERY must charge for it too — consistent with
     * the app checkout path.
     *
     * I-3 (promo-order-integration review #2): this used to need a SECOND, independent
     * `quote()` call (`counterShippingFee` re-fetching and re-quoting the same depot/lines
     * on its own) just to count the free galon without duplicating `priceCounterBasket`'s
     * own application. `priceCounterBasket` now computes the shipping fee from the SAME
     * quote it already runs for item-level pricing — one `quote()` call total, so a
     * promo-service outage on one call can no longer disagree with the other.
     */
    it('Fix 4 + I-3: charges delivery for the free galon too, with exactly ONE quote() call', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 8000, isGallon: true });
      promoAutoApply.quoteResult = {
        lines: [{ productId: p.id, appliedRuleIds: ['bogo-1'], unitPriceAfter: 8000, freeQty: 1, lineTotal: 32000 }],
        shippingAppliedRuleId: null,
        shippingFeeOverride: null,
      };

      const order = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 4 }],
        deliveryAddress: ADDRESS,
      });

      // 4 paid + 1 free = 5 galon, at the depot's Rp5000/galon fee.
      expect(order.deliveryFee).toBe(5 * 5000);
      expect(order.items).toHaveLength(2);
      expect(order.items[1]).toMatchObject({ productId: p.id, quantity: 1, unitPrice: 0 });
      // I-3: ONE promo quote() call for the whole sale, not two independent ones.
      expect(promoAutoApply.quoteCalls).toHaveLength(1);
    });

    // #27: refill-vs-beli split, read back through the same aggregate the daily report uses.
    describe('emptiesReturned (#27)', () => {
      it('refuses an empties count above the galon actually sold', async () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 20000, isGallon: true });

        await expect(
          service.walkInSale(operator, {
            depotId: DEPOT,
            lines: [{ productId: p.id, quantity: 2 }],
            emptiesReturned: 3,
          }),
        ).rejects.toThrow(/melebihi galon isi/);
      });

      // HD-6 (#24-A): the empty comes back through the gallon ledger at the moment of sale.
      it('reports the empties handed over to the gallon ledger with the issue (HD-6)', async () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 20000, isGallon: true });
        await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 3 }],
          emptiesReturned: 2,
        });
        expect(gallonIssue.booked).toHaveLength(1);
        expect(gallonIssue.booked[0]).toMatchObject({ quantity: 3, emptiesReturned: 2 });
      });

      it('sends no empties for a new-gallon sale, an unasked sale or zero (HD-6)', async () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 20000, isGallon: true });
        await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 1 }],
          emptiesReturned: 0,
        });
        await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 1 }],
        });
        expect(gallonIssue.booked).toHaveLength(2);
        for (const b of gallonIssue.booked) expect('emptiesReturned' in b).toBe(false);
      });

      it('classifies a full exchange as refill', async () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 20000, isGallon: true });
        await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 3 }],
          emptiesReturned: 3,
        });

        const split = await orders.refillSplitForDepot(DEPOT, { from: undefined, to: undefined });
        expect(split).toEqual({ refill: 1, partial: 0, beli: 0, notAsked: 0 });
      });

      it('classifies a partial exchange as partial, not refill', async () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 20000, isGallon: true });
        await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 3 }],
          emptiesReturned: 1,
        });

        const split = await orders.refillSplitForDepot(DEPOT, { from: undefined, to: undefined });
        expect(split).toEqual({ refill: 0, partial: 1, beli: 0, notAsked: 0 });
      });

      it('classifies zero empties as beli, and an omitted answer as notAsked', async () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 20000, isGallon: true });
        await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 2 }],
          emptiesReturned: 0,
        });
        await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 1 }],
          // emptiesReturned omitted — the cashier was never asked.
        });

        const split = await orders.refillSplitForDepot(DEPOT, { from: undefined, to: undefined });
        expect(split).toEqual({ refill: 0, partial: 0, beli: 1, notAsked: 1 });
      });

      it('excludes a sale with no galon line from every bucket', async () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 5000, isGallon: false });
        await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 2 }],
        });

        const split = await orders.refillSplitForDepot(DEPOT, { from: undefined, to: undefined });
        expect(split).toEqual({ refill: 0, partial: 0, beli: 0, notAsked: 0 });
      });

      it('leaves a voided counter sale out of the split', async () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 20000, isGallon: true });
        const order = await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 2 }],
          emptiesReturned: 2,
        });
        // Same exclusion `cashierSalesForDepot` already relies on: a reversed sale did not
        // happen, so it must not count in the split any more than it counts as revenue.
        orders.rows.find((r) => r.id === order.id)!.status = OrderStatus.VOIDED;

        const split = await orders.refillSplitForDepot(DEPOT, { from: undefined, to: undefined });
        expect(split).toEqual({ refill: 0, partial: 0, beli: 0, notAsked: 0 });
      });
    });

    it('carries the address the buyer gave, not "ambil di depot"', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });

      const order = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 1 }],
        deliveryAddress: ADDRESS,
      });

      expect(order.addressLine).toBe('Jl. Merdeka 10');
      expect(order.latitude).toBe(-6.9);
    });

    /**
     * The completion fan-out is what credits stock, points and franchise revenue. Firing it
     * at creation would credit a sale still sitting on a courier's bike.
     */
    it('owes its completion effects at proof of delivery, not at the till', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });

      const order = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 1 }],
        deliveryAddress: ADDRESS,
      });

      expect(orders.outbox!.rows.filter((r) => r.orderId === order.id)).toHaveLength(0);
    });

    it('refuses rather than quietly handing back a pick-up when the depot is switched off', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      // Same wiring, one setting flipped — the switch has to be the only difference.
      const svc = new OrderService(
        orders,
        cart,
        catalog,
        depots,
        pricing,
        loyalty,
        referral,
        membership,
        resellerDiscount,
        directory,
        notification,
        promo,
        promoAutoApply,
        inventory,
        buildCartService(cart, catalog),
        buildTestConfig({ ORDER_COUNTER_DELIVERY: '0' }),
        recommendation,
        forecast,
        franchiseRevenue,
        gallonIssue,
        shift,
        paymentReversal,
        buildOutbox(orders),
        new FakePaymentsOfOrders(),
      );

      await expect(
        svc.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 1 }],
          deliveryAddress: ADDRESS,
        }),
      ).rejects.toBeInstanceOf(CounterDeliveryUnavailableError);

      // C11: and the QUOTE refuses identically. A cashier who can get a delivery quote but
      // not a delivery sale has been told the depot offers something it does not — with a
      // customer standing in front of them.
      await expect(
        svc.quoteCounterBasket(null, DEPOT, [{ productId: p.id, quantity: 1 }], null, '', true),
      ).rejects.toBeInstanceOf(CounterDeliveryUnavailableError);
    });

    /**
     * The second trap: `quoteFor` and `redeem` must BOTH see the fee. If only one does, the
     * voucher book records a discount larger than the one actually given — the mirror of a
     * defect already documented on the checkout path.
     */
    /**
     * A free-shipping voucher is only meaningless when there is no shipping. On a counter
     * DELIVERY it is worth exactly the fee and never more — capped here rather than trusted
     * from the quote, so a shipping voucher can never end up paying for goods.
     */
    it('caps a free-shipping voucher at the ongkir, never above it', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      directory.byPhone.set('08123', '77777777-7777-4777-8777-777777777777');
      promo.quoteDiscount = 999_999;
      promo.quoteDiscountType = 'FREE_SHIPPING';

      const order = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 2 }],
        customerPhone: '08123',
        voucherCode: 'GRATISONGKIR',
        deliveryAddress: ADDRESS,
      });

      expect(order.discount).toBe(order.deliveryFee);
    });

    // W2: the shipping part is capped by the fee, the goods part by the goods; the whole stack
    // used to be capped by the goods, so a cheap basket with a dear ongkir lost most of the voucher.
    it('W2 · gives the full ongkir off when the goods cost less than the ongkir', async () => {
      depots.depots = [
        { id: DEPOT, lat: -6.9, lng: 107.6, serviceRadiusKm: 10, deliveryFee: 16000, minOrderAmount: null },
      ];
      const p = catalog.seed({ id: randomUUID(), basePrice: 8000 });
      directory.byPhone.set('08123', '77777777-7777-4777-8777-777777777777');
      promo.quoteDiscount = 16000;
      promo.quoteDiscountType = 'FREE_SHIPPING';

      const order = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 1 }],
        customerPhone: '08123',
        voucherCode: 'GRATISONGKIR',
        deliveryAddress: ADDRESS,
      });

      expect(order.deliveryFee).toBe(16000);
      expect(order.discount).toBe(16000);
      expect(order.total).toBe(8000);
      expect(promo.redeemCalls[0].shippingFee).toBe(16000);
    });

    describe('W5 · minimum order for antar', () => {
      const withMin = (min: number) => {
        depots.depots = [
          { id: DEPOT, lat: -6.9, lng: 107.6, serviceRadiusKm: 10, deliveryFee: 5000, minOrderAmount: min },
        ];
      };

      it('refuses an antar below the minimum before anything is reserved', async () => {
        withMin(30000);
        const p = catalog.seed({ id: randomUUID(), basePrice: 10000 });
        await expect(
          service.walkInSale(operator, {
            depotId: DEPOT,
            lines: [{ productId: p.id, quantity: 2 }],
            deliveryAddress: ADDRESS,
          }),
        ).rejects.toThrow('Minimum pesanan antar di depot ini Rp30.000.');
        expect(inventory.reserveCalls).toHaveLength(0);
        expect(orders.rows).toHaveLength(0);
      });

      it('refuses it in the quote too', async () => {
        withMin(30000);
        const p = catalog.seed({ id: randomUUID(), basePrice: 10000 });
        await expect(
          service.quoteCounterBasket(null, DEPOT, [{ productId: p.id, quantity: 2 }], null, '', true),
        ).rejects.toBeInstanceOf(CounterBelowMinimumError);
      });

      it('lets a pick-up below the minimum through', async () => {
        withMin(30000);
        const p = catalog.seed({ id: randomUUID(), basePrice: 10000 });
        const order = await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 1 }],
        });
        expect(order.status).toBe(OrderStatus.COMPLETED);
      });

      it('lets an antar exactly at the minimum through', async () => {
        withMin(30000);
        const p = catalog.seed({ id: randomUUID(), basePrice: 10000 });
        const order = await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 3 }],
          deliveryAddress: ADDRESS,
        });
        expect(order.status).toBe(OrderStatus.CONFIRMED);
      });
    });

    it('still refuses a free-shipping voucher on a pick-up — there is no shipping to pay', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      directory.byPhone.set('08123', '77777777-7777-4777-8777-777777777777');
      promo.quoteDiscount = 5000;
      promo.quoteDiscountType = 'FREE_SHIPPING';

      await expect(
        service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 1 }],
          customerPhone: '08123',
          voucherCode: 'GRATISONGKIR',
        }),
      ).rejects.toBeInstanceOf(ShippingVoucherAtCounterError);
    });

    it('quotes AND redeems the voucher against the same ongkir', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      directory.byPhone.set('08123', '77777777-7777-4777-8777-777777777777');
      promo.quoteDiscount = 1000;

      const order = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 2 }],
        customerPhone: '08123',
        voucherCode: 'HEMAT',
        deliveryAddress: ADDRESS,
      });

      expect(promo.quoteForCalls[0].shippingFee).toBe(order.deliveryFee);
      expect(promo.redeemCalls[0].shippingFee).toBe(order.deliveryFee);
      expect(promo.redeemCalls[0].shippingFee).toBe(promo.quoteForCalls[0].shippingFee);
    });

    /*
     * Jatiwaringin, 1-3 Dec 2026: "Batalkan penjualan" on a delivery still at the depot gave
     * the money back and then failed, because the void only reverses a COMPLETED sale. The
     * cashier read "Penjualan ini sudah dibatalkan.", rang the sale up again, and the first
     * one went on to the courier and stayed in the day's revenue until a sweep cancelled it.
     */
    describe('voiding a delivery that is not finished', () => {
      const sellDelivery = () =>
        service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: catalog.seed({ id: randomUUID(), basePrice: 8000 }).id, quantity: 2 }],
          deliveryAddress: ADDRESS,
        });
      const later = (order: { createdAt: Date }) => new Date(order.createdAt.getTime() + 60_000);
      const moveTo = async (id: string, ...steps: OrderStatus[]) => {
        for (const to of steps) {
          await service.updateStatus(id, to, 'op-1', undefined, '', 'Kurir', '0812');
        }
      };

      it('cancels one still at the depot, and owes the money back through the cancellation', async () => {
        const order = await sellDelivery();
        await moveTo(order.id, OrderStatus.PREPARING);

        const cancelled = await service.voidCounterSale(operator, order.id, 'Salah input', later(order), 'Bearer t');

        expect(cancelled.status).toBe(OrderStatus.CANCELLED);
        expect(cancelled.history.at(-1)).toMatchObject({
          status: OrderStatus.CANCELLED,
          note: 'Salah input',
        });
        // The status is written first and carries the reversal, like any cancellation: the
        // till's straight refund is what used to run ahead of a write that then failed.
        expect(paymentReversal.calls).toHaveLength(0);
        expect(paymentReversal.cancels).toEqual([{ orderId: order.id, reason: 'Salah input' }]);
        expect(inventory.releaseCalls).toHaveLength(1);
        expect(inventory.restockCalls).toHaveLength(0);
      });

      // Rescheduled back to the depot: the courier released it, so it is the depot's to cancel.
      it('cancels one the courier handed back on a reschedule', async () => {
        const order = await sellDelivery();
        await moveTo(
          order.id,
          OrderStatus.PREPARING,
          OrderStatus.DRIVER_ASSIGNED,
          OrderStatus.PICKED_UP,
          OrderStatus.ON_DELIVERY,
          OrderStatus.PREPARING,
        );

        const cancelled = await service.voidCounterSale(operator, order.id, 'Dobel', later(order), 'Bearer t');

        expect(cancelled.status).toBe(OrderStatus.CANCELLED);
        expect(paymentReversal.calls).toHaveLength(0);
      });

      it.each([OrderStatus.DRIVER_ASSIGNED, OrderStatus.PICKED_UP, OrderStatus.ON_DELIVERY])(
        'refuses one the courier holds (%s) before any money moves',
        async (held) => {
          const order = await sellDelivery();
          const path = [OrderStatus.PREPARING, OrderStatus.DRIVER_ASSIGNED, OrderStatus.PICKED_UP, OrderStatus.ON_DELIVERY];
          await moveTo(order.id, ...path.slice(0, path.indexOf(held) + 1));

          await expect(
            service.voidCounterSale(operator, order.id, 'Salah input', later(order), 'Bearer t'),
          ).rejects.toBeInstanceOf(CounterSaleWithCourierError);

          expect(paymentReversal.calls).toHaveLength(0);
          expect(paymentReversal.cancels).toHaveLength(0);
          expect(orders.rows[0].status).toBe(held);
        },
      );

      it('says a cancelled one is cancelled, and moves no money', async () => {
        const order = await sellDelivery();
        await service.updateStatus(order.id, OrderStatus.CANCELLED, 'op-1', 'Dobel');
        const cancelsBefore = paymentReversal.cancels.length;

        await expect(
          service.voidCounterSale(operator, order.id, 'Salah input', later(order), 'Bearer t'),
        ).rejects.toBeInstanceOf(OrderAlreadyVoidedError);

        expect(paymentReversal.calls).toHaveLength(0);
        expect(paymentReversal.cancels).toHaveLength(cancelsBefore);
      });
    });
  });

  describe('C12 · counter quote', () => {
    const BUYER = '99999999-9999-4999-8999-999999999999';
    // C11: `counterShippingFee` reads the depot's own fee, so this block needs the depot on
    // the directory too — the delivery describe above seeds its own and scopes it there.
    beforeEach(() => {
      depots.depots = [
        {
          id: DEPOT,
          lat: -6.9,
          lng: 107.6,
          serviceRadiusKm: 10,
          deliveryFee: 5000,
          minOrderAmount: null,
        },
      ];
    });
    // C11: its own copy — the delivery describe above scopes its ADDRESS to itself.
    const DELIVER_TO = {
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

    it('quotes the same total the sale then charges', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const lines = [{ productId: product.id, quantity: 3 }];

      const quote = await service.quoteCounterBasket(null, DEPOT, lines, null);
      const order = await service.walkInSale(operator, { depotId: DEPOT, lines });

      expect(quote.total).toBe(order.total);
      expect(quote.subtotal).toBe(order.subtotal);
      expect(quote.discount).toBe(order.discount);
    });

    it('quotes a DELIVERY at the same total the delivery sale then charges', async () => {
      // C11, and the reason the quote route had to change at all: `priceCounterBasket`
      // answered `subtotal - diskon` while the sale wrote `subtotal + ongkir - diskon`, so
      // the two disagreed by exactly the ongkir the moment anything sent an address.
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const lines = [{ productId: product.id, quantity: 3 }];

      const quote = await service.quoteCounterBasket(null, DEPOT, lines, null, '', true);
      const order = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines,
        deliveryAddress: DELIVER_TO,
      });

      expect(quote.shippingFee).toBeGreaterThan(0);
      expect(quote.shippingFee).toBe(order.deliveryFee);
      expect(quote.total).toBe(order.total);
    });

    it('quotes a pick-up with no ongkir when no address was given', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const quote = await service.quoteCounterBasket(
        null,
        DEPOT,
        [{ productId: product.id, quantity: 2 }],
        null,
      );
      expect(quote.shippingFee).toBe(0);
    });

    /*
     * Owner decision 2026-12-30: one promo per order, of whatever kind. The till names the one it
     * gave, so the cashier can say why the total is not subtotal minus discount: a price cut is
     * already out of the subtotal, an order discount is inside `discount`, a cheaper ongkir is
     * already in the shipping fee, and a gift is a free row.
     */
    it('gives and names one promo only: the one worth the most to the buyer', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const gift = catalog.seed({ id: randomUUID(), basePrice: 3000, isGallon: false });
      const lines = [{ productId: product.id, quantity: 3 }];
      const depotFee = (await service.quoteCounterBasket(null, DEPOT, lines, null, '', true)).shippingFee / 3;
      const quoteWith = (o: { price?: number; order?: number; gifts?: number; ongkir?: number }, deliver = true) => {
        promoAutoApply.quoteResult = {
          lines: [
            { productId: product.id, appliedRuleIds: ['price-1'], unitPriceAfter: o.price ?? 19500, freeQty: 0, lineTotal: 0 },
          ],
          shippingAppliedRuleId: 'ship-1',
          shippingFeeOverride: o.ongkir ?? depotFee - 100,
          orderDiscountRuleId: 'ord-1',
          orderDiscountAmount: o.order ?? 2000,
          gifts: [{ promoRuleId: 'gift-1', productId: gift.id, quantity: o.gifts ?? 0, triggerProductId: product.id }].filter(
            (g) => g.quantity > 0,
          ),
          ruleNames: { 'price-1': 'Jumat Berkah', 'ship-1': 'Ongkir Murah', 'ord-1': 'Belanja Hemat', 'gift-1': 'Bonus Botol' },
        };
        return service.quoteCounterBasket(null, DEPOT, lines, null, '', deliver);
      };

      const price = await quoteWith({ price: 18000 });
      expect(price.appliedPromos).toEqual([{ ruleId: 'price-1', name: 'Jumat Berkah', effect: 'PRICE', amountIdr: 6000 }]);
      expect(price).toMatchObject({ subtotal: 54000, discount: 0, shippingFee: depotFee * 3 });

      const order = await quoteWith({ order: 7000 });
      expect(order.appliedPromos).toEqual([{ ruleId: 'ord-1', name: 'Belanja Hemat', effect: 'ORDER', amountIdr: 7000 }]);
      expect(order).toMatchObject({ subtotal: 60000, discount: 7000, shippingFee: depotFee * 3 });

      const bonus = await quoteWith({ gifts: 3 });
      expect(bonus.appliedPromos).toEqual([expect.objectContaining({ ruleId: 'gift-1', name: 'Bonus Botol', amountIdr: 9000 })]);
      expect(bonus.promoGifts.items).toHaveLength(1);
      expect(bonus).toMatchObject({ subtotal: 60000, discount: 0, shippingFee: depotFee * 3 });

      const ongkir = await quoteWith({ ongkir: 0 });
      expect(ongkir.appliedPromos).toEqual([
        { ruleId: 'ship-1', name: 'Ongkir Murah', effect: 'SHIPPING', amountIdr: depotFee * 3 },
      ]);
      expect(ongkir).toMatchObject({ subtotal: 60000, discount: 0, shippingFee: 0 });

      // The same basket taken home has no ongkir to save, so the next best one is given.
      const takenHome = await quoteWith({ ongkir: 0 }, false);
      expect(takenHome.appliedPromos.map((p) => p.ruleId)).toEqual(['ord-1']);
      expect(takenHome).toMatchObject({ subtotal: 60000, discount: 2000, shippingFee: 0 });
    });

    describe('the first-order promo has a daily ceiling per cashier', () => {
      const newBuyer = () => randomUUID();
      const lines = () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
        return [{ productId: p.id, quantity: 1 }];
      };
      // The in-memory repository stamps its own clock; the ceiling counts "today", so the rows
      // are moved onto the real clock.
      // In creation order, a second apart: two sales to one buyer are never in the same instant.
      const today = () => {
        const base = Date.now() - 60_000;
        orders.rows.forEach((r, i) => (r.createdAt = new Date(base + i * 1000)));
      };
      const sellTo = async (user: AuthenticatedUser, buyer: string) => {
        await service.walkInSale(user, { depotId: DEPOT, lines: lines(), customerId: buyer });
        today();
      };
      const quoteFor = (buyer: string, cashier?: string) =>
        service.quoteCounterBasket(buyer, DEPOT, lines(), null, '', false, cashier);
      const otherCashier: AuthenticatedUser = { ...operator, sub: 'op-9', phone: '09' };

      beforeEach(() => {
        jest.spyOn(config, 'counterFirstOrderDailyCap').mockReturnValue(2);
      });

      // W7: a voided sale gave the goods back and the money with them, so it must not keep
      // using up the cashier's quota (sell, void, sell again used to count twice).
      it('W7 · does not count a voided sale against the ceiling', async () => {
        const buyer = newBuyer();
        await sellTo(operator, buyer);
        await service.voidCounterSale(operator, orders.rows[0].id, 'Salah', new Date());
        await sellTo(operator, buyer);

        const range = { from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() + 3_600_000) };
        expect(await orders.firstTimeBuyersByCashier(DEPOT, range)).toEqual([
          { cashierId: operator.sub, count: 1 },
        ]);
        expect((await quoteFor(newBuyer(), operator.sub)).firstOrderCapped).toBe(false);
      });

      it('still gives the promo while the cashier is under the ceiling', async () => {
        await sellTo(operator, newBuyer());
        const q = await quoteFor(newBuyer(), operator.sub);
        expect(q.firstOrder).toBe(true);
        expect(q.firstOrderCapped).toBe(false);
      });

      it('withholds it from the next new buyer once the ceiling is reached, and says why', async () => {
        await sellTo(operator, newBuyer());
        await sellTo(operator, newBuyer());
        const q = await quoteFor(newBuyer(), operator.sub);
        expect(q.firstOrder).toBe(false);
        expect(q.firstOrderCapped).toBe(true);
        // The buyer is still priced and can still be served.
        expect(q.total).toBeGreaterThan(0);
      });

      it('applies the same ceiling to the sale, so the till never quotes a price the sale does not charge', async () => {
        await sellTo(operator, newBuyer());
        await sellTo(operator, newBuyer());
        const third = newBuyer();
        const quote = await quoteFor(third, operator.sub);
        await service.walkInSale(operator, { depotId: DEPOT, lines: lines(), customerId: third });
        expect(promoAutoApply.quoteCalls.at(-1)?.firstOrder).toBe(false);
        expect(quote.firstOrder).toBe(false);
      });

      it('does not spend the ceiling on a buyer who has bought before', async () => {
        const regular = newBuyer();
        await sellTo(operator, regular);
        await sellTo(operator, regular); // not a first-time sale
        await sellTo(operator, regular);
        const q = await quoteFor(newBuyer(), operator.sub);
        expect(q.firstOrder).toBe(true);
      });

      it('counts per cashier, not for the whole till', async () => {
        await sellTo(operator, newBuyer());
        await sellTo(operator, newBuyer());
        expect((await quoteFor(newBuyer(), operator.sub)).firstOrderCapped).toBe(true);
        expect((await quoteFor(newBuyer(), otherCashier.sub)).firstOrder).toBe(true);
      });

      it('counts only today: yesterday’s new buyers do not use today’s ceiling', async () => {
        await sellTo(operator, newBuyer());
        await sellTo(operator, newBuyer());
        orders.rows.forEach((r) => (r.createdAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)));
        expect((await quoteFor(newBuyer(), operator.sub)).firstOrder).toBe(true);
      });

      it('W7 · a voided first sale frees its place under the ceiling', async () => {
        jest.spyOn(config, 'counterFirstOrderDailyCap').mockReturnValue(1);
        await sellTo(operator, newBuyer());
        orders.rows[0]!.status = 'VOIDED' as never;
        expect((await quoteFor(newBuyer(), operator.sub)).firstOrderCapped).toBe(false);
      });

      it('lets a depot switch the promo off at its counter with a ceiling of 0', async () => {
        jest.spyOn(config, 'counterFirstOrderDailyCap').mockReturnValue(0);
        const q = await quoteFor(newBuyer(), operator.sub);
        expect(q.firstOrder).toBe(false);
        expect(q.firstOrderCapped).toBe(true);
      });

      it('withholds the promo, and still quotes, when today’s count cannot be read', async () => {
        jest.spyOn(orders, 'firstTimeBuyersByCashier').mockRejectedValue(new Error('db down'));
        const q = await quoteFor(newBuyer(), operator.sub);
        expect(q.firstOrder).toBe(false);
        expect(q.firstOrderCapped).toBe(true);
        expect(q.total).toBeGreaterThan(0);
      });

      it('applies no ceiling when no cashier is named, and none to a buyer who is not new', async () => {
        jest.spyOn(config, 'counterFirstOrderDailyCap').mockReturnValue(0);
        expect((await quoteFor(newBuyer())).firstOrder).toBe(true);
        expect((await service.quoteCounterBasket(null, DEPOT, lines(), null, '', false, operator.sub)).firstOrderCapped).toBe(false);
      });
    });

    describe('firstOrder', () => {
      const BUYER = '22222222-2222-4222-8222-222222222222';
      const oneGalon = () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
        return [{ productId: p.id, quantity: 1 }];
      };

      it('is false for a buyer nobody has identified', async () => {
        const quote = await service.quoteCounterBasket(null, DEPOT, oneGalon(), null);
        expect(quote.firstOrder).toBe(false);
      });

      it('is true for an identified buyer with no order yet, and false once they have one', async () => {
        const lines = oneGalon();
        expect((await service.quoteCounterBasket(BUYER, DEPOT, lines, null)).firstOrder).toBe(true);

        await service.walkInSale(operator, { depotId: DEPOT, lines, customerId: BUYER });
        expect((await service.quoteCounterBasket(BUYER, DEPOT, lines, null)).firstOrder).toBe(false);
      });
    });

    describe("the cashier's note on a sale", () => {
      const one = () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
        return [{ productId: p.id, quantity: 1 }];
      };
      const asRole = (role: string): AuthenticatedUser => ({ ...operator, role: role as never });

      it('is stored with the sale and read back for the cashier', async () => {
        const order = await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: one(),
          counterNote: 'bayar sisanya besok',
        });
        expect((await orders.counterNotesFor([order.id])).get(order.id)).toBe('bayar sisanya besok');
        const [back] = await service.attachCounterNotes(operator, [order]);
        expect(back?.counterNote).toBe('bayar sisanya besok');
      });

      it('is left off a sale that has none, with no empty key', async () => {
        const order = await service.walkInSale(operator, { depotId: DEPOT, lines: one() });
        const [back] = await service.attachCounterNotes(operator, [order]);
        expect(back).toBeDefined();
        expect('counterNote' in back!).toBe(false);
      });

      it('comes back on a replay of the same attempt, from the stored order', async () => {
        const lines = one();
        const first = await service.walkInSale(operator, {
          depotId: DEPOT,
          lines,
          counterNote: 'titip ke tetangga',
          idempotencyKey: 'till-note-1',
        });
        const again = await service.walkInSale(operator, {
          depotId: DEPOT,
          lines,
          counterNote: 'titip ke tetangga',
          idempotencyKey: 'till-note-1',
        });
        expect(again.id).toBe(first.id);
        const [back] = await service.attachCounterNotes(operator, [again]);
        expect(back?.counterNote).toBe('titip ke tetangga');
      });

      it.each(['KEPALA_DEPOT', 'MANAGER', 'SUPER_ADMIN'])('is shown to %s, who can ring up a counter sale', async (role) => {
        const order = await service.walkInSale(operator, { depotId: DEPOT, lines: one(), counterNote: 'x' });
        const [back] = await service.attachCounterNotes(asRole(role), [order]);
        expect(back?.counterNote).toBe('x');
      });

      it.each(['CUSTOMER', 'STAFF_DEPOT', 'HR', 'MARKETING'])(
        'is never shown to %s, and the lookup is not even made',
        async (role) => {
          const order = await service.walkInSale(operator, { depotId: DEPOT, lines: one(), counterNote: 'x' });
          const lookup = jest.spyOn(orders, 'counterNotesFor');
          const [back] = await service.attachCounterNotes(asRole(role), [order]);
          expect('counterNote' in back!).toBe(false);
          expect(lookup).not.toHaveBeenCalled();
        },
      );

      it('does nothing for an empty list', async () => {
        const lookup = jest.spyOn(orders, 'counterNotesFor');
        await expect(service.attachCounterNotes(operator, [])).resolves.toEqual([]);
        expect(lookup).not.toHaveBeenCalled();
      });

      it('attaches each note to its own order across a page', async () => {
        const a = await service.walkInSale(operator, { depotId: DEPOT, lines: one(), counterNote: 'A' });
        const b = await service.walkInSale(operator, { depotId: DEPOT, lines: one() });
        const c = await service.walkInSale(operator, { depotId: DEPOT, lines: one(), counterNote: 'C' });
        const out = await service.attachCounterNotes(operator, [a, b, c]);
        expect(out.map((o) => o.counterNote)).toEqual(['A', undefined, 'C']);
      });
    });

    describe('counterShiftSummary', () => {
      const lines = () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 20000 });
        return [{ productId: p.id, quantity: 1 }];
      };
      // The in-memory repository stamps its own deterministic clock, so the window is built
      // from the sale's own createdAt rather than from the wall clock.
      const SHIFT_OPENED = new Date(0);
      const NOW = new Date('2999-01-01T00:00:00Z');
      const other: AuthenticatedUser = { ...operator, sub: 'op-2', phone: '09' };

      it("counts this cashier's sales and their value, and nobody else's", async () => {
        await service.walkInSale(operator, { depotId: DEPOT, lines: lines() });
        await service.walkInSale(operator, { depotId: DEPOT, lines: lines() });
        await service.walkInSale(other, { depotId: DEPOT, lines: lines() });

        await expect(service.counterShiftSummary(operator, DEPOT, SHIFT_OPENED, NOW)).resolves.toEqual({
          orderCount: 2,
          revenueIdr: 40000,
        });
        await expect(service.counterShiftSummary(other, DEPOT, SHIFT_OPENED, NOW)).resolves.toEqual({
          orderCount: 1,
          revenueIdr: 20000,
        });
      });

      it('leaves out sales from before the shift opened', async () => {
        const sale = await service.walkInSale(operator, { depotId: DEPOT, lines: lines() });
        const afterSale = new Date(sale.createdAt.getTime() + 1);
        await expect(service.counterShiftSummary(operator, DEPOT, afterSale, NOW)).resolves.toEqual({
          orderCount: 0,
          revenueIdr: 0,
        });
        await expect(service.counterShiftSummary(operator, DEPOT, sale.createdAt, NOW)).resolves.toEqual({
          orderCount: 1,
          revenueIdr: 20000,
        });
      });

      it('is zero for a cashier who has sold nothing', async () => {
        await expect(service.counterShiftSummary(operator, DEPOT, SHIFT_OPENED, NOW)).resolves.toEqual({
          orderCount: 0,
          revenueIdr: 0,
        });
      });

      it("refuses another depot's tally", async () => {
        await expect(
          service.counterShiftSummary(operator, '99999999-9999-4999-8999-999999999999', SHIFT_OPENED, NOW),
        ).rejects.toThrow();
      });
    });

    it('lists no promos for a basket nothing applied to', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const quote = await service.quoteCounterBasket(null, DEPOT, [{ productId: product.id, quantity: 1 }], null);
      expect(quote.appliedPromos).toEqual([]);
    });

    it('lists no shipping saving for a pick-up even when a shipping rule matched', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      promoAutoApply.quoteResult = {
        lines: [],
        shippingAppliedRuleId: 'ship-1',
        shippingFeeOverride: 0,
        ruleNames: { 'ship-1': 'Ongkir Murah' },
      };
      const quote = await service.quoteCounterBasket(null, DEPOT, [{ productId: product.id, quantity: 2 }], null);
      expect(quote.shippingFee).toBe(0);
      expect(quote.appliedPromos).toEqual([]);
    });

    it('sells nothing: no stock held, no order written', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });

      await expect(
        service.quoteCounterBasket(null, DEPOT, [{ productId: product.id, quantity: 1 }], null),
      ).resolves.toBeDefined();
      expect(orders.rows).toHaveLength(0);
      expect(inventory.reserveCalls).toHaveLength(0);
    });

    it('refuses an empty basket rather than quoting zero', async () => {
      await expect(service.quoteCounterBasket(null, DEPOT, [], null)).rejects.toBeInstanceOf(
        EmptyCartError,
      );
    });

    it('an unidentified basket gets depot prices and no discount layer', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const quote = await service.quoteCounterBasket(
        null,
        DEPOT,
        [{ productId: product.id, quantity: 2 }],
        null,
      );

      expect(quote.discount).toBe(0);
      expect(quote.agen).toBe(false);
      expect(quote.total).toBe(quote.subtotal);
    });

    // The whole point of option (c): pricing never touches identity, so it can never mint
    // an account. Only the deliberate tap does.
    it('never resolves a phone — a quote cannot create a customer', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      await service.quoteCounterBasket(null, DEPOT, [{ productId: product.id, quantity: 1 }], null);
      expect(directory.resolveCalls).toEqual([]);
    });

    it('identify is the one call that may create one, and hands back the id to re-quote with', async () => {
      directory.byPhone.set('08123', BUYER);

      const out = await service.identifyCounterBuyer(DEPOT, ' 08123 ', ' Budi ');

      expect(out.customerId).toBe(BUYER);
      expect(directory.resolveCalls).toEqual([
        { phone: '08123', fullName: 'Budi', depotId: DEPOT },
      ]);
    });

    it('a quote for an identified buyer prices their agen band, and says so', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const quote = await service.quoteCounterBasket(
        BUYER,
        DEPOT,
        [{ productId: product.id, quantity: 1 }],
        null,
      );
      // Whatever the band decides, the flag and the discount come from the same read —
      // a badge computed anywhere else is a fourth number waiting to disagree.
      expect(quote.agen).toBe(quote.discount > 0 && quote.agen);
    });
  });

  // A counter sale is water leaving the depot exactly like a delivered order, so it
  // must carry the same volume snapshot — otherwise the day's meter reconciliation
  // reports every walk-in litre as unaccounted-for.
  it('snapshots the catalog volume and galon flag onto the counter-sale line', async () => {
    const product = catalog.seed({
      id: randomUUID(),
      basePrice: 20000,
      unit: 'Galon 19L',
      volumeMl: 19000,
      isGallon: true,
    });
    const order = await service.walkInSale(operator, {
      depotId: DEPOT,
      lines: [{ productId: product.id, quantity: 4 }],
    });
    expect(order.items[0]).toMatchObject({ volumeMl: 19000, isGallon: true, quantity: 4 });
  });

  // B-13 at the till. A cashier on a flaky depot connection taps Bayar again; the goods
  // only left the counter once, and the drawer has to agree.
  it('returns the same sale when the till retries with the same Idempotency-Key', async () => {
    const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
    const sale = { depotId: DEPOT, lines: [{ productId: product.id, quantity: 2 }] };

    const first = await service.walkInSale(operator, { ...sale, idempotencyKey: 'till-1' });
    const retry = await service.walkInSale(operator, { ...sale, idempotencyKey: 'till-1' });

    expect(retry.id).toBe(first.id);
    expect(orders.rows).toHaveLength(1);
    // The completion fan-out must not run twice either — that is the stock consume.
    expect(inventory.calls).toHaveLength(1);
  });

  // The cashier is standing at the counter charging a price the depot did not set. The note
  // is what the shift reconciliation has to explain the difference with.
  it('notes a counter sale that had to be priced from the catalog', async () => {
    pricing.unavailable = true;

    const order = await sell(2);

    const notes = orders.notes.filter((n) => n.id === order.id).map((n) => n.note);
    expect(notes).toContain('Harga dasar katalog dipakai: depot tidak terjangkau saat checkout');
  });

  it('counter with no dynamic rule sends the plain line: no currentPrice key, unitPrice as today', async () => {
    const product = catalog.seed({ id: randomUUID(), basePrice: 8000 });

    await service.walkInSale(operator, { depotId: DEPOT, lines: [{ productId: product.id, quantity: 1 }] });

    const line = promoAutoApply.quoteCalls[0].lines[0];
    expect(line.unitPrice).toBe(8000);
    expect('currentPrice' in line).toBe(false);
  });

  it('sends the promo the normal AND the dynamic price at the counter', async () => {
    const product = catalog.seed({ id: randomUUID(), basePrice: 8000 });
    pricing.setRule(DEPOT, product.id, 'ABSOLUTE', 7000);

    const order = await service.walkInSale(operator, {
      depotId: DEPOT,
      lines: [{ productId: product.id, quantity: 1 }],
    });

    expect(order.items[0].unitPrice).toBe(7000);
    expect(promoAutoApply.quoteCalls[0].lines[0]).toMatchObject({ unitPrice: 8000, currentPrice: 7000 });
  });

  it('records the counter apply line at the DYNAMIC price, never the normal price (no promo, then a 7.200 promo)', async () => {
    const product = catalog.seed({ id: randomUUID(), basePrice: 8000 });
    pricing.setRule(DEPOT, product.id, 'FIXED', -500);
    const sale = { depotId: DEPOT, lines: [{ productId: product.id, quantity: 1 }] };

    await service.walkInSale(operator, sale);
    expect(promoAutoApply.applyCalls[0].lines[0]).toMatchObject({
      unitPrice: 7500,
      unitPriceAfter: 7500,
      appliedRuleIds: [],
    });

    promoAutoApply.quoteResult = {
      lines: [{ productId: product.id, appliedRuleIds: ['r1'], unitPriceAfter: 7200, freeQty: 0, lineTotal: 7200 }],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };
    await service.walkInSale(operator, sale);
    expect(promoAutoApply.applyCalls[1].lines[0]).toMatchObject({
      unitPrice: 7500,
      unitPriceAfter: 7200,
      appliedRuleIds: ['r1'],
    });
  });

  it('notes and alerts a counter sale made without promo because promo-service was unreadable, and the quote says so', async () => {
    const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
    promoAutoApply.quoteResult = { ...promoAutoApply.quoteResult, unavailable: true };

    const order = await sell(1);

    expect(orders.notes.filter((n) => n.id === order.id).map((n) => n.note)).toContain(
      'Promo otomatis tidak terbaca saat transaksi: harga tanpa promo',
    );
    expect(alerted).toHaveBeenCalledTimes(1);
    const product = catalog.seed({ id: randomUUID(), basePrice: 8000 });
    const quote = await service.quoteCounterBasket(
      null,
      DEPOT,
      [{ productId: product.id, quantity: 1 }],
      null,
    );
    expect(quote.promoUnavailable).toBe(true);
    alerted.mockRestore();
  });

  it('completes the sale immediately with no delivery fee', async () => {
    const order = await sell(2);

    expect(order.status).toBe(OrderStatus.COMPLETED);
    expect(order.isWalkIn).toBe(true);
    expect(order.deliveryFee).toBe(0);
    expect(order.discount).toBe(0);
    expect(order.subtotal).toBe(40000);
    expect(order.total).toBe(40000);
    expect(order.depotId).toBe(DEPOT);
    // The seed history row records the status the order really opened at.
    expect(order.history[0].status).toBe(OrderStatus.COMPLETED);
  });

  it('fills the mandatory address snapshot with the counter', async () => {
    directory.byPhone.set('08123', '99999999-9999-4999-8999-999999999999');
    const order = await sell(1, { customerName: ' Budi ', customerPhone: ' 08123 ' });

    expect(order.recipientName).toBe('Budi');
    expect(order.phone).toBe('08123');
    expect(order.addressLine).toBe('Ambil langsung di depot');
  });

  // §I. The buyer used to be resolved in the POS page's BROWSER: it posted a one-row Excel
  // import, then sent the id here. Any other client posting a phone with no customerId
  // therefore booked the sale against the anonymous sentinel and created nobody.
  describe('resolving the counter buyer', () => {
    const BUYER = '99999999-9999-4999-8999-999999999999';

    it('resolves a phone with no customer id, and books the sale against that account', async () => {
      directory.byPhone.set('08123', BUYER);

      const order = await sell(1, { customerPhone: ' 08123 ', customerName: ' Budi ' });

      expect(order.customerId).toBe(BUYER);
      expect(directory.resolveCalls).toEqual([
        { phone: '08123', fullName: 'Budi', depotId: DEPOT },
      ]);
    });

    // A cashier who typed only a number still gets a usable account rather than a blank one.
    /**
     * C9: this used to assert the OPPOSITE, and the opposite was the bug. A cashier who
     * typed only a phone number has not named anybody, but the account was created with
     * `fullName` set to "08123" — a phone number standing in as a person's name on every
     * screen that lists customers, for somebody who never verified and never consented.
     *
     * Measured on production before changing it: 0 of 21 customers carry a phone-shaped
     * name, so this closes the path before it produced its first row.
     */
    it('creates the account UNNAMED when no name was typed', async () => {
      directory.byPhone.set('08123', BUYER);

      await sell(1, { customerPhone: '08123' });

      expect(directory.resolveCalls[0].fullName).toBeNull();
    });

    it('still passes the name when the cashier typed one', async () => {
      directory.byPhone.set('08123', BUYER);

      await sell(1, { customerPhone: '08123', customerName: '  Budi  ' });

      expect(directory.resolveCalls[0].fullName).toBe('Budi');
    });

    /*
     * The till quoted an anonymous buyer (no "Cek pelanggan"), the sale resolved the phone and
     * priced the account behind it. The cashier collected one number and the order recorded
     * another. The till now sends the number it showed; a different one is refused before any
     * stock is held.
     */
    it('refuses a sale that prices differently than the total the till showed', async () => {
      directory.byPhone.set('08123', BUYER);

      await expect(
        sell(1, { customerPhone: '08123', expectedTotalIdr: 25000 }),
      ).rejects.toBeInstanceOf(CounterTotalChangedError);
      expect(inventory.reserveCalls).toHaveLength(0);
    });

    it("goes ahead when the sale's total is the one the till showed", async () => {
      const order = await sell(2, { expectedTotalIdr: 40000 });

      expect(order.total).toBe(40000);
    });

    it('leaves an id the caller already resolved alone', async () => {
      const order = await sell(1, { customerId: BUYER, customerPhone: '08123' });

      expect(order.customerId).toBe(BUYER);
      expect(directory.resolveCalls).toEqual([]);
    });

    it('is an anonymous sale when no phone was given', async () => {
      const order = await sell(1);

      expect(order.customerId).toBe(ANONYMOUS_CUSTOMER_ID);
      expect(directory.resolveCalls).toEqual([]);
    });

    // The one counter call that fails CLOSED. Booking it anonymously would make the id
    // non-deterministic, and the replay guard is keyed by it — a retry would miss the sale
    // already recorded under the resolved buyer and sell the goods a second time.
    it('refuses the sale when the buyer cannot be resolved', async () => {
      await expect(sell(1, { customerPhone: '08123' })).rejects.toBeInstanceOf(
        CounterBuyerUnresolvedError,
      );
      expect(orders.rows).toHaveLength(0);
      expect(directory.resolveCalls).toHaveLength(1);
    });

    // The replay guard is keyed by customer id. Resolving after it would look the retry up
    // under the sentinel, find nothing, and sell the goods a second time.
    it('returns the same sale on a retry, not a second one', async () => {
      directory.byPhone.set('08123', BUYER);
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const sale = {
        depotId: DEPOT,
        lines: [{ productId: product.id, quantity: 1 }],
        customerPhone: '08123',
        idempotencyKey: 'till-9',
      };

      const first = await service.walkInSale(operator, sale);
      const retry = await service.walkInSale(operator, sale);

      expect(retry.id).toBe(first.id);
      expect(orders.rows).toHaveLength(1);
    });
  });

  it('falls back to a generic buyer when no name is given', async () => {
    const order = await sell(1);
    expect(order.recipientName).toBe('Pelanggan walk-in');
    expect(order.phone).toBe('-');
  });

  it('moves the stock: reserve then consume, keyed by the order id', async () => {
    const order = await sell(3);

    expect(inventory.reserveCalls).toHaveLength(1);
    expect(inventory.reserveCalls[0]).toMatchObject({ depotId: DEPOT, orderId: order.id });
    expect(inventory.calls).toHaveLength(1); // consume
    expect(inventory.calls[0].items[0].quantity).toBe(3);
  });

  it('records demand and franchise revenue even for an anonymous sale', async () => {
    const order = await sell(1);

    expect(forecast.calls.map((c) => c.orderId)).toContain(order.id);
    expect(recommendation.calls.map((c) => c.orderId)).toContain(order.id);
    expect(franchiseRevenue.posted[0]).toMatchObject({ orderId: order.id, amountIdr: order.total });
  });

  // Several owners: the push names every one of them and is judged as of the sale itself.
  it('sends every owner of the depot, as of the moment the sale completed', async () => {
    depots.splits.set(DEPOT, [
      { ownerId: 'owner-1', sharePct: 60, isPrimary: true },
      { ownerId: 'owner-2', sharePct: 40, isPrimary: false },
    ]);
    const order = await sell(1);

    expect(franchiseRevenue.posted[0]).toMatchObject({
      orderId: order.id,
      franchiseOwnerId: 'owner-1',
      owners: [
        { ownerId: 'owner-1', sharePct: 60, isPrimary: true },
        { ownerId: 'owner-2', sharePct: 40, isPrimary: false },
      ],
    });
    // The lookup and the ledger date are the completion time, not the time of the push.
    const asked = depots.asOfSeen.at(-1)!;
    expect(asked).toEqual(order.statusChangedAt);
    expect(franchiseRevenue.posted[0].completedAt).toBe(order.statusChangedAt.toISOString());
  });

  it('posts nothing for a franchise depot whose owner set came back empty', async () => {
    depots.splits.set(DEPOT, []);
    depots.ownershipTypes.set(DEPOT, 'WARALABA');
    await sell(1);
    expect(franchiseRevenue.posted).toHaveLength(0);
  });

  it('keeps an anonymous sale away from loyalty, referral and messaging', async () => {
    const order = await sell(1);

    // Loyalty mints an account for ANY uuid it is handed — the sentinel must never reach it.
    expect(order.customerId).toBe(ANONYMOUS_CUSTOMER_ID);
    expect(loyalty.calls).toHaveLength(0);
    expect(referral.calls).toHaveLength(0);
    expect(notification.calls).toHaveLength(0);
  });

  it('awards points and qualifies a referral once the buyer is identified', async () => {
    const customerId = randomUUID();
    const order = await sell(1, { customerId, customerPhone: '081234567890' });

    expect(order.customerId).toBe(customerId);
    expect(loyalty.calls[0]).toMatchObject({ customerId, orderId: order.id });
    expect(referral.calls[0]).toMatchObject({ customerId, orderId: order.id });
    expect(notification.calls.map((n) => n.event)).toContain('POINTS_EARNED');
  });

  it('never sends ORDER_RECEIVED — the goods already left with the buyer', async () => {
    await sell(1, { customerId: randomUUID(), customerPhone: '0812' });
    expect(notification.calls.map((n) => n.event)).not.toContain('ORDER_RECEIVED');
    // O6 does not fire here either: a pick-up sale is typed in by the very staff member
    // an alert would wake. The event is for orders that ARRIVE.
    expect(notification.calls.map((n) => n.event)).not.toContain('DEPOT_ORDER_INCOMING');
  });

  it('refuses a depot-locked operator selling for another depot', async () => {
    const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
    await expect(
      service.walkInSale(
        { ...operator, depotId: '22222222-2222-4222-8222-222222222222' },
        { depotId: DEPOT, lines: [{ productId: product.id, quantity: 1 }] },
      ),
    ).rejects.toThrow();
  });

  it('rejects an empty sale', async () => {
    await expect(
      service.walkInSale(operator, { depotId: DEPOT, lines: [] }),
    ).rejects.toBeInstanceOf(EmptyCartError);
  });

  it('leaves no order behind when stock is short', async () => {
    inventory.reserveError = new InsufficientStockError();
    await expect(sell(5)).rejects.toBeInstanceOf(InsufficientStockError);
    expect(orders.rows).toHaveLength(0);
  });

  // H-10 changed this contract for the better. A failed consume used to escape and 500
  // the till on a sale that HAD been recorded; now the sale stands and the consume stays
  // owed in the outbox, where the sweep picks it up when depot-service is back.
  it('records the sale and keeps owing the consume when depot-service is down', async () => {
    const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
    inventory.consume = async () => {
      throw new Error('depot-service down');
    };
    // Reserve succeeded, so the units are still held and sellable stock stays honest.
    const sale = await service.walkInSale(operator, {
      depotId: DEPOT,
      lines: [{ productId: product.id, quantity: 1 }],
    });

    expect(orders.rows).toHaveLength(1);
    const owed = orders.outbox!.rows.find((r) => r.topic === 'INVENTORY_CONSUME')!;
    expect(owed).toMatchObject({ orderId: sale.id, status: 'PENDING', attempts: 1 });
    expect(owed.lastError).toBe('depot-service down');
  });

  // The hold is placed before the row exists, so a create that throws used to leave the
  // depot short by that quantity with no order anywhere to ever release it.
  it('releases the stock hold when the order row cannot be written', async () => {
    const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
    orders.create = async () => {
      throw new Error('unique constraint');
    };
    await expect(
      service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: product.id, quantity: 2 }],
      }),
    ).rejects.toThrow('unique constraint');

    expect(inventory.releaseCalls).toHaveLength(1);
    expect(inventory.releaseCalls[0]).toMatchObject({
      depotId: DEPOT,
      orderId: inventory.reserveCalls[0].orderId,
    });
    expect(inventory.releaseCalls[0].items[0].quantity).toBe(2);
  });

  // The create error is what the cashier must see. A release that also fails on the way out
  // would otherwise replace it with a misleading depot-service message.
  it('surfaces the create error even when the compensating release fails', async () => {
    const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
    orders.create = async () => {
      throw new Error('unique constraint');
    };
    inventory.release = async () => {
      throw new Error('depot-service down');
    };
    await expect(
      service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: product.id, quantity: 1 }],
      }),
    ).rejects.toThrow('unique constraint');
  });

  // Cash entering a drawer nobody has claimed is how a shortfall ends up with no owner.
  describe('the open-shift gate', () => {
    it('refuses the sale when the cashier has no shift open', async () => {
      shift.open = false;
      await expect(sell(1)).rejects.toBeInstanceOf(NoOpenShiftError);
    });

    // Refused BEFORE anything is priced or held, or a rejected sale would leave the depot
    // short by that quantity until the hold expired.
    it('holds no stock and writes no order when the gate refuses', async () => {
      shift.open = false;
      await expect(sell(2)).rejects.toBeInstanceOf(NoOpenShiftError);
      expect(inventory.reserveCalls).toHaveLength(0);
      expect(orders.rows).toHaveLength(0);
    });

    it('asks depot-service about this depot, carrying the caller token', async () => {
      await service.walkInSale(
        operator,
        {
          depotId: DEPOT,
          lines: [
            { productId: catalog.seed({ id: randomUUID(), basePrice: 20000 }).id, quantity: 1 },
          ],
        },
        'Bearer cashier-token',
      );
      expect(shift.calls[0]).toEqual({ depotId: DEPOT, authorization: 'Bearer cashier-token' });
    });
  });

  describe('discounts at the counter', () => {
    // The call carries the CASHIER's token. Reading the tier by token would hand every buyer
    // whatever discount the person behind the counter happens to have.
    it('prices the tier against the buyer, never the cashier', async () => {
      membership.rate = 0.1;
      const customerId = randomUUID();
      const order = await sell(2, { customerId, customerPhone: '0812' });

      expect(membership.byCustomerCalls[0]).toEqual({ customerId, depotId: DEPOT });
      expect(membership.calls).toHaveLength(0);
      expect(order.discount).toBe(4000);
      expect(order.total).toBe(36000);
    });

    /**
     * An agen is an agen at the till too. The counter had no reseller branch at all, so the
     * same buyer was charged the flat SOP price online and list-minus-membership in person:
     * Rp50.000 against Rp190.000 for ten galon.
     */
    it('charges an agen the flat SOP galon price, not the list price', async () => {
      membership.rate = 0.05; // must be ignored — reseller pricing replaces it
      resellerDiscount.result = {
        active: true,
        discountPct: 0,
        flatGallonPriceIdr: 5000,
        homeDepotId: DEPOT,
      };
      const customerId = randomUUID();
      const order = await sell(10, { customerId, customerPhone: '0812' });

      // 10 × (20.000 − 5.000) off a 200.000 basket → the agen pays 50.000.
      expect(order.discount).toBe(150_000);
      expect(order.total).toBe(50_000);
      // Read by BUYER id: the token at a till belongs to the cashier.
      expect(resellerDiscount.byCustomerCalls).toEqual([customerId]);
      expect(membership.byCustomerCalls).toHaveLength(0);
    });

    /*
     * Owner decision 2026-12-30: the agen price and nothing on top. On 1 Dec four agen sales here
     * took free galons at the agen price, 20 of them on one bill.
     */
    describe('an agen gets no promo', () => {
      const BUYER = '22222222-2222-4222-8222-222222222222';
      const agenAt = (homeDepotId: string) =>
        (resellerDiscount.result = { active: true, discountPct: 0, flatGallonPriceIdr: 5000, homeDepotId });
      const basket = () => {
        const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
        const gift = catalog.seed({ id: randomUUID(), basePrice: 3000, isGallon: false });
        promoAutoApply.quoteResult = {
          lines: [{ productId: product.id, appliedRuleIds: ['bogo'], unitPriceAfter: 20000, freeQty: 3, lineTotal: 60000 }],
          shippingAppliedRuleId: 'ship-1',
          shippingFeeOverride: 0,
          orderDiscountRuleId: 'ord-1',
          orderDiscountAmount: 7000,
          gifts: [{ promoRuleId: 'gift-1', productId: gift.id, quantity: 1, triggerProductId: product.id }],
          ruleNames: { bogo: 'PB', 'ship-1': 'Ongkir', 'ord-1': 'Hemat', 'gift-1': 'Bonus' },
        };
        return [{ productId: product.id, quantity: 3 }];
      };

      it('on the quote and on the sale: no free galon, no order discount, no gift, full ongkir', async () => {
        depots.depots = [
          { id: DEPOT, lat: -6.9, lng: 107.6, serviceRadiusKm: 10, deliveryFee: 5000, minOrderAmount: null },
        ];
        agenAt(DEPOT);
        const lines = basket();
        const quote = await service.quoteCounterBasket(BUYER, DEPOT, lines, null, '', true);
        expect(quote).toMatchObject({ agen: true, subtotal: 60000, discount: 45000, shippingFee: 15000, total: 30000 });
        expect(quote.appliedPromos).toEqual([]);
        expect(quote.items.map((i) => [i.unitPrice, i.quantity])).toEqual([[20000, 3]]);
        expect(quote.promoGifts.items).toEqual([]);

        const order = await service.walkInSale(operator, { depotId: DEPOT, lines, customerId: BUYER });
        expect(order).toMatchObject({ subtotal: 60000, discount: 45000, total: 15000 });
        expect(order.items.map((i) => [i.unitPrice, i.quantity])).toEqual([[20000, 3]]);
      });

      it('is never called a new customer, nor one held back by the daily ceiling', async () => {
        agenAt(DEPOT);
        jest.spyOn(config, 'counterFirstOrderDailyCap').mockReturnValue(0);
        const quote = await service.quoteCounterBasket(BUYER, DEPOT, basket(), null, '', false, operator.sub);
        expect(quote).toMatchObject({ firstOrder: false, firstOrderCapped: false });
      });

      it('gets the promo like anyone else at a depot that did not register them', async () => {
        agenAt('33333333-3333-4333-8333-333333333333');
        const quote = await service.quoteCounterBasket(BUYER, DEPOT, basket(), null);
        expect(quote).toMatchObject({ agen: false, discount: 0, firstOrder: true });
        expect(quote.appliedPromos.map((p) => p.ruleId)).toEqual(['bogo']);
      });
    });

    it('applies the agen percentage when there is no flat price', async () => {
      resellerDiscount.result = {
        active: true,
        discountPct: 10,
        flatGallonPriceIdr: 0,
        homeDepotId: DEPOT,
      };
      const order = await sell(2, { customerId: randomUUID(), customerPhone: '0812' });
      expect(order.discount).toBe(4000); // 10% of 40.000
    });

    /*
     * A9. The rule was "is this an agen", never "whose agen". An agen enrolled at another
     * depot drew their agen price here — a franchise funding a discount it never granted.
     */
    it('refuses to price an agen registered at a different depot', async () => {
      membership.rate = 0;
      resellerDiscount.result = {
        active: true,
        discountPct: 0,
        flatGallonPriceIdr: 5000,
        homeDepotId: '22222222-2222-4222-8222-222222222222',
      };
      const order = await sell(10, { customerId: randomUUID(), customerPhone: '0812' });
      expect(order.discount).toBe(0);
      expect(order.total).toBe(200_000);
    });

    // Cannot prove which depot is not "any depot": decline rather than guess.
    it('refuses to price an agen whose home depot is unknown', async () => {
      membership.rate = 0;
      resellerDiscount.result = {
        active: true,
        discountPct: 0,
        flatGallonPriceIdr: 5000,
        homeDepotId: null,
      };
      const order = await sell(10, { customerId: randomUUID(), customerPhone: '0812' });
      expect(order.discount).toBe(0);
    });

    /*
     * A6. The counter read used to go out on the CASHIER's bearer, and `resellerView` lists
     * neither KEPALA_DEPOT nor STAFF_DEPOT — measured: both 403. The adapter swallowed it
     * as "not a reseller" and the till charged retail behind one logger.warn. It fails
     * CLOSED now: a person is standing there and can be asked to retry.
     */
    it('refuses the sale when the agen read fails, rather than charging retail', async () => {
      resellerDiscount.throwOnCounterRead = true;
      await expect(sell(10, { customerId: randomUUID(), customerPhone: '0812' })).rejects.toThrow(
        /customer-service responded 500/,
      );
      expect(orders.rows).toHaveLength(0);
    });

    it('refuses a voucher from an agen at the counter, exactly as checkout does', async () => {
      resellerDiscount.result = {
        active: true,
        discountPct: 10,
        flatGallonPriceIdr: 0,
        homeDepotId: DEPOT,
      };
      await expect(
        sell(1, { customerId: randomUUID(), customerPhone: '0812', voucherCode: 'HEMAT10' }),
      ).rejects.toBeInstanceOf(ResellerVoucherNotAllowedError);
      expect(orders.rows).toHaveLength(0);
    });

    it('applies a voucher from the buyer wallet and records the redemption', async () => {
      promo.quoteDiscount = 5000;
      const customerId = randomUUID();
      const order = await sell(2, { customerId, customerPhone: '0812', voucherCode: ' hemat10 ' });

      expect(promo.quoteForCalls[0]).toMatchObject({
        code: 'HEMAT10',
        customerId,
        subtotal: 40000,
      });
      expect(order.discount).toBe(5000);
      expect(order.total).toBe(35000);
      expect(promo.redeemCalls[0]).toMatchObject({ code: 'HEMAT10', orderId: order.id });
    });

    // CHK-1 at the till: a counter sale whose row could not be written after the burn hands
    // the voucher back naming it, so promo-service keeps the id's slot against a late redeem.
    it('hands the voucher back, naming it, when the sale cannot be written', async () => {
      promo.quoteDiscount = 5000;
      const customerId = randomUUID();
      jest.spyOn(orders, 'create').mockRejectedValueOnce(new Error('db down'));

      await expect(
        sell(2, { customerId, customerPhone: '0812', voucherCode: ' hemat10 ' }),
      ).rejects.toThrow('db down');

      expect(promo.releaseCalls).toEqual([promo.redeemCalls[0].orderId]);
      expect(promo.releaseAttempts).toEqual([{ code: 'HEMAT10', customerId }]);
    });

    /*
     * Owner decision 2026-12-29: one promo per order. A voucher the buyer hands over replaces
     * the automatic promos, and quoteFor and redeem price the same basket ("quote and redeem
     * disagree on the subtotal" is the money bug an earlier fix batch introduced and reverted).
     */
    it('a voucher replaces the automatic promos: quoted AND redeemed on the normal price', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      // Without the voucher this basket would sell at 16.000 each with 5 free.
      promoAutoApply.quoteResult = {
        lines: [
          { productId: product.id, appliedRuleIds: ['special-1', 'bogo-1'], unitPriceAfter: 16000, freeQty: 5, lineTotal: 80000 },
        ],
        shippingAppliedRuleId: null,
        shippingFeeOverride: null,
        orderDiscountRuleId: 'od-1',
        orderDiscountAmount: 3000,
      };
      promo.quoteDiscount = 8000;

      const order = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: product.id, quantity: 5 }],
        customerId: randomUUID(),
        customerPhone: '0812',
        voucherCode: 'HEMAT10',
      });

      expect(order).toMatchObject({ subtotal: 100000, discount: 8000, total: 92000 });
      expect(order.items.map((i) => [i.unitPrice, i.quantity])).toEqual([[20000, 5]]);
      expect(promoAutoApply.quoteCalls).toHaveLength(0);
      expect(promo.quoteForCalls).toHaveLength(1);
      expect(promo.redeemCalls).toHaveLength(1);
      expect(promo.quoteForCalls[0].subtotal).toBe(100000);
      expect(promo.redeemCalls[0].subtotal).toBe(promo.quoteForCalls[0].subtotal);
      expect(promoAutoApply.applyCalls[0]).toMatchObject({ orderDiscountRuleId: null, orderDiscountAmount: 0 });
      expect(promoAutoApply.applyCalls[0].lines[0]).toMatchObject({ appliedRuleIds: [], freeQty: 0 });
    });

    it("a voucher is priced without the depot's price cut of the day either", async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 8000 });
      pricing.setRule(DEPOT, product.id, 'FIXED', -1000);
      promo.quoteDiscount = 8000;
      const sale = { depotId: DEPOT, lines: [{ productId: product.id, quantity: 2 }] };

      expect((await service.walkInSale(operator, sale)).subtotal).toBe(14000);
      const order = await service.walkInSale(operator, {
        ...sale,
        customerId: randomUUID(),
        customerPhone: '0812',
        voucherCode: 'HEMAT10',
      });

      expect(order).toMatchObject({ subtotal: 16000, discount: 8000, total: 8000 });
      expect(promo.quoteForCalls[0].subtotal).toBe(16000);
      expect(promo.redeemCalls[0].subtotal).toBe(16000);
    });

    it('item 5 B: quoteFor and redeem both get the post-promo lines with their categories', async () => {
      const product = catalog.seed({ id: randomUUID(), basePrice: 20000, categoryId: 'cat-air' });
      promo.quoteDiscount = 1000;

      await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: product.id, quantity: 2 }],
        customerId: randomUUID(),
        customerPhone: '0812',
        voucherCode: 'GALON10',
      });

      const expected = [
        { productId: product.id, categoryId: 'cat-air', lineTotal: 40000, quantity: 2, unitPrice: 20000 },
      ];
      expect(promo.quoteForCalls[0].lines).toEqual(expected);
      expect(promo.redeemCalls[0].lines).toEqual(expected);
      expect(promo.redeemCalls[0].channel).toBe('COUNTER');
      expect(promo.redeemCalls[0].channel).not.toBe('APP');
    });

    it('item 5 #11: an order discount applies at the till, even to a walk-in with no account', async () => {
      promoAutoApply.quoteResult = {
        lines: [],
        shippingAppliedRuleId: null,
        shippingFeeOverride: null,
        orderDiscountRuleId: 'r-order',
        orderDiscountAmount: 7000,
      };
      const order = await sell(2); // 40000

      expect(order.discount).toBe(7000);
      expect(order.total).toBe(33000);
      expect(promoAutoApply.applyCalls[0]).toMatchObject({
        orderDiscountRuleId: 'r-order',
        orderDiscountAmount: 7000,
      });
    });

    it('item 5 #11: an order discount is capped at the goods', async () => {
      promoAutoApply.quoteResult = {
        lines: [],
        shippingAppliedRuleId: null,
        shippingFeeOverride: null,
        orderDiscountRuleId: 'r-order',
        orderDiscountAmount: 90000,
      };
      const order = await sell(1); // 20000
      expect(order.discount).toBe(20000);
      expect(order.total).toBe(0);
    });

    it('item 5 #11: a gift becomes a free row, is reserved, and is dropped if its stock is short', async () => {
      const gift = catalog.seed({ id: randomUUID(), basePrice: 5000, name: 'Botol', isGallon: false });
      const trigger = catalog.seed({ id: randomUUID(), basePrice: 20000 });
      promoAutoApply.quoteResult = {
        lines: [],
        shippingAppliedRuleId: null,
        shippingFeeOverride: null,
        gifts: [{ promoRuleId: 'r-gift', productId: gift.id, quantity: 3, triggerProductId: trigger.id }],
      };
      const input = { depotId: DEPOT, lines: [{ productId: trigger.id, quantity: 2 }] };

      const order = await service.walkInSale(operator, input);
      expect(order.items.find((i) => i.productId === gift.id)).toMatchObject({ quantity: 3, unitPrice: 0 });
      expect(order.subtotal).toBe(40000);
      expect(promoAutoApply.applyCalls[0].gifts).toEqual([
        { promoRuleId: 'r-gift', productId: gift.id, value: 15000 },
      ]);

      inventory.reserveErrorWhen = (items) =>
        items.some((i) => i.productId === gift.id) ? new InsufficientStockError() : null;
      const short = await service.walkInSale(operator, { ...input, idempotencyKey: randomUUID() });
      expect(short.items.some((i) => i.productId === gift.id)).toBe(false);
      expect(promoAutoApply.applyCalls[1].gifts).toEqual([]);
    });

    it('item 5 #11: first order is true for a new named buyer, false for the anonymous walk-in', async () => {
      await sell(1, { customerId: randomUUID(), customerPhone: '0812' });
      expect(promoAutoApply.quoteCalls[0].firstOrder).toBe(true);
      await sell(1);
      expect(promoAutoApply.quoteCalls[1].firstOrder).toBe(false);
    });

    it('stacks the tier and the voucher, capped at the goods', async () => {
      membership.rate = 0.5;
      promo.quoteDiscount = 30000;
      const order = await sell(2, {
        customerId: randomUUID(),
        customerPhone: '0812',
        voucherCode: 'BIG',
      });

      expect(order.discount).toBe(40000);
      expect(order.total).toBe(0);
    });

    // Fail CLOSED: a voucher the buyer handed over must be honoured or the sale must stop.
    it('rejects the sale when the voucher cannot be validated', async () => {
      promo.rejectQuote = true;
      await expect(
        sell(1, { customerId: randomUUID(), customerPhone: '0812', voucherCode: 'NOPE' }),
      ).rejects.toBeInstanceOf(VoucherRejectedError);
      expect(orders.rows).toHaveLength(0);
    });

    it('refuses a voucher on an anonymous sale — there is no wallet to spend from', async () => {
      await expect(sell(1, { voucherCode: 'HEMAT10' })).rejects.toBeInstanceOf(
        AnonymousVoucherNotAllowedError,
      );
      expect(promo.quoteForCalls).toHaveLength(0);
    });

    it('refuses a free-shipping voucher rather than burn it on a sale with no delivery', async () => {
      promo.quoteDiscount = 8000;
      promo.quoteDiscountType = 'FREE_SHIPPING';
      await expect(
        sell(1, { customerId: randomUUID(), customerPhone: '0812', voucherCode: 'GRATISONGKIR' }),
      ).rejects.toBeInstanceOf(ShippingVoucherAtCounterError);
      expect(orders.rows).toHaveLength(0);
    });

    it('leaves an anonymous sale at full price and asks loyalty nothing', async () => {
      membership.rate = 0.2;
      const order = await sell(1);

      expect(membership.byCustomerCalls).toHaveLength(0);
      expect(order.discount).toBe(0);
      expect(order.total).toBe(order.subtotal);
    });
  });

  describe('voiding a counter sale', () => {
    const NOW = new Date('2026-08-03T04:00:00Z'); // 11:00 Jakarta

    // The sale is created with the fake repo's own clock, so the test pins "today" to it.
    const soldToday = async (extra: Record<string, unknown> = {}) => {
      const order = await sell(2, extra);
      return { order, now: new Date(order.createdAt.getTime() + 60 * 60 * 1000) };
    };

    // HD-6 (#24-A): the void owes the gallon ledger a reversal, written with the status so it
    // survives the cancel of the completion rows, and sent to depot-service by the sweep.
    describe('the gallons it booked (HD-6)', () => {
      const sellGallons = async () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 20000, isGallon: true });
        const order = await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 2 }],
          emptiesReturned: 2,
        });
        orders.onVoidOutbox = (rows) => orders.outbox!.enqueue(rows);
        return { order, now: new Date(order.createdAt.getTime() + 60 * 60 * 1000) };
      };
      const sweep = (at: Date) =>
        (
          service as unknown as { outboxService: { processDue(n: Date): Promise<unknown> } }
        ).outboxService.processDue(at);

      it('reverses the gallons once, even if the sweep runs again', async () => {
        const { order, now } = await sellGallons();
        await service.voidCounterSale(operator, order.id, 'Salah', now, 'Bearer t');
        const row = orders.outbox!.rows.find((r) => r.topic === 'GALLON_ISSUE_VOID')!;
        expect(row.status).toBe('PENDING');
        await sweep(new Date(now.getTime() + 10 * 60_000));
        expect(gallonIssue.voided).toEqual([{ depotId: DEPOT, orderId: order.id }]);
        expect(row.status).toBe('DONE');
        await sweep(new Date(now.getTime() + 20 * 60_000));
        expect(gallonIssue.voided).toHaveLength(1);
      });

      // A void that lands while the issue is still being booked: the issue lands after the
      // void's own reversal ran against nothing, so bookGallonIssue must send the reversal.
      it('reverses the issue itself when the sale is voided mid-booking', async () => {
        const p = catalog.seed({ id: randomUUID(), basePrice: 20000, isGallon: true });
        const order = await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: p.id, quantity: 2 }],
          emptiesReturned: 2,
        });
        gallonIssue.booked.length = 0;
        gallonIssue.voided.length = 0;
        const now = new Date(order.createdAt.getTime() + 60 * 60 * 1000);
        gallonIssue.afterBook = async () => {
          gallonIssue.afterBook = undefined;
          await service.voidCounterSale(operator, order.id, 'Salah', now, 'Bearer t');
        };
        orders.onVoidOutbox = (rows) => orders.outbox!.enqueue(rows);
        orders.outbox!.enqueue([{ topic: 'GALLON_ISSUE', orderId: order.id }]);
        await (
          service as unknown as { bookGallonIssue(id: string): Promise<void> }
        ).bookGallonIssue(order.id);
        // The void's own row already ran as a no-op before the issue landed; it is re-armed
        // (not sent inline, depot-service may be down) and delivering it reverses once.
        const row = orders.outbox!.rows.find((r) => r.topic === 'GALLON_ISSUE_VOID')!;
        row.status = 'DONE';
        await (
          service as unknown as { bookGallonIssue(id: string): Promise<void> }
        ).bookGallonIssue(order.id);
        expect(row.status).toBe('PENDING');
        expect(gallonIssue.voided).toHaveLength(0);
        await sweep(new Date(now.getTime() + 10 * 60_000));
        expect(gallonIssue.voided).toEqual([{ depotId: DEPOT, orderId: order.id }]);
        expect(row.status).toBe('DONE');
      });

      it('keeps owing the reversal while depot-service is down', async () => {
        const { order, now } = await sellGallons();
        await service.voidCounterSale(operator, order.id, 'Salah', now, 'Bearer t');
        gallonIssue.error = new Error('depot down');
        await sweep(new Date(now.getTime() + 10 * 60_000));
        const row = orders.outbox!.rows.find((r) => r.topic === 'GALLON_ISSUE_VOID')!;
        expect(row.status).toBe('PENDING');
        gallonIssue.error = null;
        await sweep(new Date(now.getTime() + 24 * 3600_000));
        expect(gallonIssue.voided).toHaveLength(1);
      });

      it('owes no reversal for a sale with no gallon line', async () => {
        const plain = catalog.seed({ id: randomUUID(), basePrice: 20000, isGallon: false });
        const order = await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: plain.id, quantity: 2 }],
        });
        orders.onVoidOutbox = (rows) => orders.outbox!.enqueue(rows);
        const at = new Date(order.createdAt.getTime() + 3600_000);
        await service.voidCounterSale(operator, order.id, 'Salah', at, 'Bearer t');
        expect(orders.outbox!.rows.some((r) => r.topic === 'GALLON_ISSUE_VOID')).toBe(false);
      });
    });

    it('reverses the sale, puts the stock back and takes the points away', async () => {
      const customerId = randomUUID();
      const { order, now } = await soldToday({ customerId, customerPhone: '0812' });

      const voided = await service.voidCounterSale(
        operator,
        order.id,
        'Salah ukuran',
        now,
        'Bearer t',
      );

      expect(voided.status).toBe(OrderStatus.VOIDED);
      expect(inventory.restockCalls[0]).toMatchObject({ depotId: DEPOT, orderId: order.id });
      expect(inventory.restockCalls[0].items[0].quantity).toBe(2);
      expect(paymentReversal.calls[0]).toEqual({ orderId: order.id, reason: 'Salah ukuran' });
      // The owner's ledger is a separate book: excluding the order from reports does not
      // touch it, so it has to be backed out explicitly.
      expect(franchiseRevenue.voided[0]).toEqual({ orderId: order.id, reason: 'Salah ukuran' });
      expect(loyalty.reversals[0]).toMatchObject({ customerId, orderId: order.id });
      // The reason is the till's own account of a drawer that will now be short.
      expect(voided.history.at(-1)).toMatchObject({
        status: OrderStatus.VOIDED,
        note: 'Salah ukuran',
      });
    });

    /*
     * I-1 (promo-order-integration review #2): the first fix batch fixed the void-path
     * `restock` call to use `stockLinesFor` instead of a raw `.map()`, but added no test
     * pinning it specifically for a BOGO-matched (two-rows-per-product) order — only
     * `reserveThenCreate`'s own reserve call had one. Voiding a BOGO sale must ask
     * inventory to restock ONE summed line, not two separate ones for the same product.
     */
    it('I-1: restocks ONE summed entry per product when voiding a BOGO-matched counter sale', async () => {
      const p = catalog.seed({ id: randomUUID(), basePrice: 8000 });
      promoAutoApply.quoteResult = {
        lines: [
          { productId: p.id, appliedRuleIds: ['bogo-1'], unitPriceAfter: 8000, freeQty: 1, lineTotal: 32000 },
        ],
        shippingAppliedRuleId: null,
        shippingFeeOverride: null,
      };
      const order = await service.walkInSale(operator, {
        depotId: DEPOT,
        lines: [{ productId: p.id, quantity: 4 }],
      });
      expect(order.items).toHaveLength(2); // paid row (4) + free row (1), stored separately
      const now = new Date(order.createdAt.getTime() + 60 * 60 * 1000);

      const voided = await service.voidCounterSale(operator, order.id, 'Batal', now);

      expect(voided.status).toBe(OrderStatus.VOIDED);
      expect(inventory.restockCalls).toHaveLength(1);
      expect(inventory.restockCalls[0].items).toEqual([{ productId: p.id, quantity: 5 }]);
    });

    it('asks loyalty nothing for an anonymous sale — it never earned anything', async () => {
      const { order, now } = await soldToday();
      await service.voidCounterSale(operator, order.id, 'Batal', now);
      expect(loyalty.reversals).toHaveLength(0);
      expect(inventory.restockCalls).toHaveLength(1);
    });

    // Everything after the status write is fail-open: the buyer already has the goods and
    // the money back, so a depot-service blip must not leave the sale standing as revenue.
    // Reporting "gagal membatalkan" once the money is back and the order reversed would be
    // a lie the cashier acts on — they would try again, or hand the goods back twice.
    it('reports success when the restock fails, and stays voided', async () => {
      const { order, now } = await soldToday();
      inventory.restockError = new Error('depot-service down');

      const voided = await service.voidCounterSale(operator, order.id, 'Batal', now);

      expect(voided.status).toBe(OrderStatus.VOIDED);
      expect(orders.rows[0].status).toBe(OrderStatus.VOIDED);
    });

    it('stays voided when the franchise ledger cannot be corrected', async () => {
      const { order, now } = await soldToday();
      franchiseRevenue.voidError = new Error('payout down');
      const voided = await service.voidCounterSale(operator, order.id, 'Batal', now);
      expect(voided.status).toBe(OrderStatus.VOIDED);
    });

    it('stays voided when loyalty cannot take the points back', async () => {
      const { order, now } = await soldToday({ customerId: randomUUID(), customerPhone: '0812' });
      loyalty.reverseError = new Error('loyalty down');
      const voided = await service.voidCounterSale(operator, order.id, 'Batal', now);
      expect(voided.status).toBe(OrderStatus.VOIDED);
    });

    /**
     * C5: this used to say "another DAY", and that was the bug. The calendar-day rule
     * claimed it stopped a void reaching back into a shift somebody had counted and signed
     * off, and it did not — two shifts happen in one day all the time. What refuses now is
     * a sale that predates the drawer currently open, whatever day it was rung up on.
     */
    it('refuses a sale rung up before the drawer that is open now', async () => {
      const { order } = await soldToday();
      shift.openedAt = new Date(order.createdAt.getTime() + 60 * 60 * 1000);
      const later = new Date(order.createdAt.getTime() + 2 * 60 * 60 * 1000);
      await expect(
        service.voidCounterSale(operator, order.id, 'Batal', later),
      ).rejects.toBeInstanceOf(VoidWindowClosedError);
      expect(inventory.restockCalls).toHaveLength(0);
    });

    it('refuses a delivery order — that is what the refund queue is for', async () => {
      const delivery = await orders.create({
        orderNumber: 'HM-DEL-1',
        trackingToken: 'track-del-1',
        customerId: randomUUID(),
        depotId: DEPOT,
        status: OrderStatus.COMPLETED,
        subtotal: 10000,
        deliveryFee: 5000,
        discount: 0,
        total: 15000,
        recipientName: 'Budi',
        phone: '0812',
        addressLine: 'Jl. Test',
        city: '-',
        province: '-',
        postalCode: null,
        latitude: null,
        longitude: null,
        notes: null,
        items: [],
      });
      await expect(
        service.voidCounterSale(operator, delivery.id, 'Batal', NOW),
      ).rejects.toBeInstanceOf(NotACounterSaleError);
    });

    // Two cashiers hitting void on the same sale: only the first may restock and refund it.
    it('refuses a second void, and does not restock twice', async () => {
      const { order, now } = await soldToday();
      await service.voidCounterSale(operator, order.id, 'Batal', now);
      await expect(
        service.voidCounterSale(operator, order.id, 'Batal lagi', now),
      ).rejects.toBeInstanceOf(OrderAlreadyVoidedError);
      expect(inventory.restockCalls).toHaveLength(1);
    });

    // The money leg fails CLOSED, and it runs first: a sale marked reversed while
    // payment-service still holds the cash is revenue the depot does not have AND cash the
    // cashier can never account for.
    it('keeps the sale standing when the money cannot be given back', async () => {
      const { order, now } = await soldToday();
      paymentReversal.error = new PaymentReversalFailedError();

      await expect(
        service.voidCounterSale(operator, order.id, 'Batal', now),
      ).rejects.toBeInstanceOf(PaymentReversalFailedError);

      expect(orders.rows[0].status).toBe(OrderStatus.COMPLETED);
      expect(inventory.restockCalls).toHaveLength(0);
      expect(loyalty.reversals).toHaveLength(0);
    });

    it('refunds before it reverses — never the other way round', async () => {
      const { order, now } = await soldToday();
      await service.voidCounterSale(operator, order.id, 'Batal', now);
      // The guarded UPDATE would have rejected a second void; the refund landing first is
      // what makes the failure above recoverable by simply retrying.
      expect(paymentReversal.calls).toHaveLength(1);
      expect(orders.rows[0].status).toBe(OrderStatus.VOIDED);
    });

    // W4: the shift window only proves the sale is from the open drawer, not whose it was.
    describe('W4 · whose sale it is', () => {
      const otherCashier: AuthenticatedUser = { ...operator, sub: 'op-2', phone: '09' };
      const ADDRESS = {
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

      it('refuses a cashier voiding a sale another cashier rang up, before any money moves', async () => {
        const { order, now } = await soldToday();
        await expect(
          service.voidCounterSale(otherCashier, order.id, 'Batal', now),
        ).rejects.toThrow(
          'Penjualan ini dibuat kasir lain. Minta manajer atau supervisor untuk membatalkannya.',
        );
        expect(paymentReversal.calls).toHaveLength(0);
        expect(paymentReversal.cancels).toHaveLength(0);
        expect(orders.rows[0].status).toBe(OrderStatus.COMPLETED);
      });

      it('refuses it for an unfinished delivery too (before the cancel branch)', async () => {
        depots.depots = [
          { id: DEPOT, lat: -6.9, lng: 107.6, serviceRadiusKm: 10, deliveryFee: 5000, minOrderAmount: null },
        ];
        const delivery = await service.walkInSale(operator, {
          depotId: DEPOT,
          lines: [{ productId: catalog.seed({ id: randomUUID(), basePrice: 8000 }).id, quantity: 2 }],
          deliveryAddress: ADDRESS,
        });
        await expect(
          service.voidCounterSale(otherCashier, delivery.id, 'Batal', NOW),
        ).rejects.toBeInstanceOf(CounterSaleNotYoursError);
        expect(paymentReversal.cancels).toHaveLength(0);
        expect(orders.rows[0].status).toBe(OrderStatus.CONFIRMED);
      });

      it('lets the manager who may close any shift void any sale of the depot', async () => {
        const { order, now } = await soldToday();
        const manager: AuthenticatedUser = { ...operator, sub: 'mgr-1', role: 'MANAGER' as never };
        const voided = await service.voidCounterSale(manager, order.id, 'Batal', now);
        expect(voided.status).toBe(OrderStatus.VOIDED);
        expect(paymentReversal.calls).toHaveLength(1);
      });
    });

    // W13: the auto-apply audit rows (PromoApplication) only feed the promo report, which skips
    // released rows. promo-service's release() hands them back (PLP-02) whether or not a voucher
    // was used, so a void without any voucher must still ask for it.
    it('W13 · a void with no voucher still asks promo-service to release the order', async () => {
      const { order, now } = await soldToday();
      await service.voidCounterSale(operator, order.id, 'Batal', now);
      expect(promo.releaseCalls).toEqual([order.id]);
    });

    it('W10 · the window refusal names the shift, not the day', async () => {
      const { order } = await soldToday();
      shift.openedAt = new Date(order.createdAt.getTime() + 60 * 60 * 1000);
      await expect(
        service.voidCounterSale(operator, order.id, 'Batal', new Date(order.createdAt.getTime() + 7_200_000)),
      ).rejects.toThrow(
        'Penjualan ini dibuat sebelum shift kasir yang sedang buka, jadi tidak bisa dibatalkan di kasir. Ajukan refund.',
      );
    });

    it('refuses a depot-locked operator voiding another depot sale', async () => {
      const { order, now } = await soldToday();
      await expect(
        service.voidCounterSale(
          { ...operator, depotId: '22222222-2222-4222-8222-222222222222' },
          order.id,
          'Batal',
          now,
        ),
      ).rejects.toThrow();
    });
  });

  it('cannot be advanced or re-completed afterwards', async () => {
    const order = await sell(1);
    await expect(
      service.updateStatus(order.id, OrderStatus.COMPLETED, 'op-1'),
    ).rejects.toBeInstanceOf(InvalidStatusTransitionError);
  });
});
