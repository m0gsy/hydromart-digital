import { COUNTER_PICKUP_ADDRESS } from '../../src/application/services/order.service';
import {
  BelowMinimumOrderError,
  CheckoutModeError,
  DepotOnHoldError,
  DepotUnavailableError,
  FreeShippingNotForPickupError,
  PickupDepotClosedError,
  PickupNoScheduleError,
  PickupNotOfferedError,
} from '../../src/domain/errors';
import { OrderStatus } from '../../src/domain/order-status';
import {
  CUSTOMER_AUTH as AUTH,
  PickupHarness,
  buildPickupHarness,
  collector as who,
  pickupDepot,
} from '../support/pickup-harness';

describe('OrderService.checkout — "ambil sendiri"', () => {
  let h: PickupHarness;
  const pickup = (extra: Record<string, unknown> = {}) => ({
    pickup: { depotId: pickupDepot.id, ...who },
    ...extra,
  });
  const addToCart = (price: number, qty: number) => h.addToCart(price, qty);

  beforeEach(() => {
    h = buildPickupHarness();
  });

  describe('the order it places', () => {
    it('is a pick-up order at the depot the customer chose, with no delivery fee', async () => {
      await addToCart(20000, 3);
      const order = await h.service.checkout(h.customer, pickup(), AUTH);
      expect(order.status).toBe(OrderStatus.CREATED);
      expect(order.isPickup).toBe(true);
      expect(order.isWalkIn).toBe(false);
      expect(order.depotId).toBe(pickupDepot.id);
      // The depot's per-galon fee (5000 x 3) is a delivery charge; nobody delivers this.
      expect(order.deliveryFee).toBe(0);
      expect(order.subtotal).toBe(60000);
      expect(order.total).toBe(60000);
      expect(order.deliveryWindow).toBeNull();
      expect(order.scheduledFor).toBeNull();
    });

    it('snapshots who collects it, with the counter pick-up placeholder instead of an address', async () => {
      await addToCart(20000, 1);
      const order = await h.service.checkout(h.customer, pickup(), AUTH);
      expect(order.recipientName).toBe('Budi');
      expect(order.phone).toBe('081234567890');
      expect(order.addressLine).toBe(COUNTER_PICKUP_ADDRESS);
      expect(order.city).toBe('-');
      expect(order.latitude).toBeNull();
      expect(order.longitude).toBeNull();
    });

    it('takes the depot the customer chose, not the nearest one', async () => {
      const far = { ...pickupDepot, id: 'depot-far', lat: -7.5, lng: 108.2, serviceRadiusKm: 1 };
      h.depots.depots = [{ ...pickupDepot }, far];
      await addToCart(20000, 1);
      const order = await h.service.checkout(
        h.customer,
        { pickup: { depotId: 'depot-far', ...who } },
        AUTH,
      );
      expect(order.depotId).toBe('depot-far');
      expect(h.inventory.reserveCalls[0].depotId).toBe('depot-far');
    });

    it('does not need the customer to be inside a delivery area', async () => {
      // Out of every depot's radius: a delivery would be refused, a pick-up is not about distance.
      h.depots.depots = [{ ...pickupDepot, serviceRadiusKm: 0.001 }];
      await addToCart(20000, 1);
      await expect(h.service.checkout(h.customer, pickup(), AUTH)).resolves.toMatchObject({
        isPickup: true,
      });
    });

    it('holds the minimum order only against a delivery, as the counter does', async () => {
      h.depots.depots = [{ ...pickupDepot, minOrderAmount: 1_000_000 }];
      await addToCart(20000, 1);
      await expect(h.service.checkout(h.customer, pickup(), AUTH)).resolves.toMatchObject({
        isPickup: true,
      });
      await addToCart(20000, 1);
      await expect(
        h.service.checkout(h.customer, {
          deliveryAddress: {
            ...who,
            addressLine: 'Jl. Merdeka 10',
            city: 'Bandung',
            province: 'Jawa Barat',
            postalCode: null,
            latitude: -6.9,
            longitude: 107.6,
            notes: null,
          },
        }, AUTH),
      ).rejects.toBeInstanceOf(BelowMinimumOrderError);
    });

    it('reserves the stock at that depot, empties the cart and tells the customer and the depot', async () => {
      await addToCart(20000, 2);
      const order = await h.service.checkout(h.customer, pickup(), AUTH);
      expect(h.inventory.reserveCalls).toHaveLength(1);
      expect(h.inventory.reserveCalls[0]).toMatchObject({ depotId: pickupDepot.id, orderId: order.id });
      expect(await h.cart.findByCustomer(h.customer)).toHaveLength(0);
      const events = h.notification.calls.map((c) => c.event);
      expect(events).toContain('ORDER_RECEIVED');
      expect(events).toContain('DEPOT_ORDER_INCOMING');
    });

    it('returns the order already placed for a retried idempotency key', async () => {
      await addToCart(20000, 1);
      const first = await h.service.checkout(h.customer, pickup({ idempotencyKey: 'key-1' }), AUTH);
      const again = await h.service.checkout(h.customer, pickup({ idempotencyKey: 'key-1' }), AUTH);
      expect(again.id).toBe(first.id);
      expect(h.orders.rows).toHaveLength(1);
    });
  });

  describe('what it refuses, before any stock is held', () => {
    const expectNothingHeld = () => {
      expect(h.orders.rows).toHaveLength(0);
      expect(h.inventory.reserveCalls).toHaveLength(0);
      expect(h.promo.redeemCalls).toHaveLength(0);
    };

    it('refuses a depot that does not offer pick-up', async () => {
      h.depots.depots = [{ ...pickupDepot, acceptsPickup: false }];
      await addToCart(20000, 1);
      await expect(h.service.checkout(h.customer, pickup(), AUTH)).rejects.toBeInstanceOf(
        PickupNotOfferedError,
      );
      expectNothingHeld();
    });

    it('reads a directory that says nothing about pick-up as not offered', async () => {
      const legacy: Partial<typeof pickupDepot> = { ...pickupDepot };
      delete legacy.acceptsPickup;
      h.depots.depots = [legacy as typeof pickupDepot];
      await addToCart(20000, 1);
      await expect(h.service.checkout(h.customer, pickup(), AUTH)).rejects.toBeInstanceOf(
        PickupNotOfferedError,
      );
    });

    it('refuses a depot that is not on the active list', async () => {
      await addToCart(20000, 1);
      await expect(
        h.service.checkout(h.customer, { pickup: { depotId: 'depot-gone', ...who } }, AUTH),
      ).rejects.toBeInstanceOf(PickupNotOfferedError);
      expectNothingHeld();
    });

    it('refuses while the depot directory is unreachable', async () => {
      h.depots.unreachable = true;
      await addToCart(20000, 1);
      await expect(h.service.checkout(h.customer, pickup(), AUTH)).rejects.toBeInstanceOf(
        DepotUnavailableError,
      );
      expectNothingHeld();
    });

    it('refuses a depot on a quality hold', async () => {
      h.depots.depots = [{ ...pickupDepot, onHold: true }];
      await addToCart(20000, 1);
      await expect(h.service.checkout(h.customer, pickup(), AUTH)).rejects.toBeInstanceOf(
        DepotOnHoldError,
      );
      expectNothingHeld();
    });

    it('refuses while the depot is shut', async () => {
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
      h.depots.depots = [{ ...pickupDepot, holidays: [{ date: today }] }];
      await addToCart(20000, 1);
      await expect(h.service.checkout(h.customer, pickup(), AUTH)).rejects.toBeInstanceOf(
        PickupDepotClosedError,
      );
      expectNothingHeld();
    });

    it('treats a depot that never configured its hours as shut (W11)', async () => {
      h.depots.depots = [{ ...pickupDepot, operatingHours: {} }];
      await addToCart(20000, 1);
      await expect(h.service.checkout(h.customer, pickup(), AUTH)).rejects.toBeInstanceOf(
        PickupDepotClosedError,
      );
    });

    it('wants exactly one of pickup and deliveryAddress', async () => {
      await addToCart(20000, 1);
      const deliveryAddress = {
        ...who,
        addressLine: 'Jl. Merdeka 10',
        city: 'Bandung',
        province: 'Jawa Barat',
        postalCode: null,
        latitude: -6.9,
        longitude: 107.6,
        notes: null,
      };
      await expect(
        h.service.checkout(h.customer, { ...pickup(), deliveryAddress }, AUTH),
      ).rejects.toBeInstanceOf(CheckoutModeError);
      await expect(h.service.checkout(h.customer, {}, AUTH)).rejects.toBeInstanceOf(CheckoutModeError);
      expectNothingHeld();
    });

    it.each([
      ['express', { express: true }],
      ['a booked slot', { scheduledFor: new Date(Date.now() + 86_400_000).toISOString() }],
      ['a delivery window', { deliveryWindow: '09.00-11.00' }],
    ])('refuses %s, which only a delivery has', async (_label, extra) => {
      await addToCart(20000, 1);
      await expect(h.service.checkout(h.customer, pickup(extra), AUTH)).rejects.toBeInstanceOf(
        PickupNoScheduleError,
      );
      expectNothingHeld();
    });
  });

  describe('vouchers and promos', () => {
    it('refuses a free-shipping voucher before it is burned, there being no shipping to waive', async () => {
      h.promo.quoteDiscountType = 'FREE_SHIPPING';
      h.promo.quoteDiscount = 0;
      await addToCart(20000, 1);
      await expect(
        h.service.checkout(h.customer, pickup({ voucherCode: 'ONGKIR' }), AUTH),
      ).rejects.toBeInstanceOf(FreeShippingNotForPickupError);
      expect(h.promo.redeemCalls).toHaveLength(0);
      expect(h.orders.rows).toHaveLength(0);
      expect(h.inventory.reserveCalls).toHaveLength(0);
    });

    it('still applies a value voucher, redeemed on the app channel against a shipping fee of 0', async () => {
      h.promo.quoteDiscountType = 'PERCENTAGE';
      h.promo.quoteDiscount = 2000;
      await addToCart(20000, 2);
      const order = await h.service.checkout(h.customer, pickup({ voucherCode: 'hemat' }), AUTH);
      expect(order.discount).toBe(2000);
      expect(order.total).toBe(38000);
      expect(h.promo.quoteCalls[0]).toMatchObject({ code: 'HEMAT', shippingFee: 0 });
      expect(h.promo.redeemCalls[0]).toMatchObject({ code: 'HEMAT', shippingFee: 0, channel: 'APP' });
    });

    it('lets the galon-ke-6 free-unit voucher through, so a pick-up counts toward it', async () => {
      h.promo.quoteDiscountType = 'FREE_UNIT';
      h.promo.quoteDiscount = 20000;
      await addToCart(20000, 1);
      const order = await h.service.checkout(h.customer, pickup({ voucherCode: 'GALON6JTW' }), AUTH);
      expect(order.total).toBe(0);
      expect(h.promo.redeemCalls[0].channel).toBe('APP');
    });

    it('does not record a shipping saving the order never had', async () => {
      h.promoAutoApply.quoteResult = {
        lines: [],
        shippingAppliedRuleId: 'rule-ship',
        shippingFeeOverride: 0,
      };
      await addToCart(20000, 2);
      await h.service.checkout(h.customer, pickup(), AUTH);
      expect(h.promoAutoApply.applyCalls).toHaveLength(1);
      expect(h.promoAutoApply.applyCalls[0]).toMatchObject({
        shippingAppliedRuleId: null,
        shippingFeeOverride: null,
        originalShippingFee: 0,
        shippingUnits: 0,
      });
    });
  });

  it('keeps counting the order as an app order, not a counter sale', async () => {
    await addToCart(20000, 1);
    const order = await h.service.checkout(h.customer, pickup(), AUTH);
    expect(order.isWalkIn).toBe(false);
    expect(h.loyalty.calls).toHaveLength(0); // points come at the handover, not at checkout
  });
});
