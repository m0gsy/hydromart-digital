import { randomUUID } from 'node:crypto';

import { ForbiddenException } from '@nestjs/common';
import { AuthenticatedUser } from '@hydromart/platform';

import * as alerter from '@hydromart/platform';

import {
  DepotOnHoldError,
  DepotUnavailableError,
  EmptiesRequiredError,
  EmptiesReturnedExceedGallonsError,
  InvalidStatusTransitionError,
  NoOpenShiftError,
  NotAPickupOrderError,
  PickupNoCourierError,
  PickupOrderFixedError,
} from '../../src/domain/errors';
import { OrderStatus } from '../../src/domain/order-status';
import {
  CUSTOMER_AUTH,
  PickupHarness,
  buildPickupHarness,
  collector,
  pickupDepot,
} from '../support/pickup-harness';

const operator: AuthenticatedUser = {
  sub: 'op-1',
  role: 'KEPALA_DEPOT' as never,
  phone: '08',
  depotId: pickupDepot.id,
};
const STAFF_AUTH = 'Bearer staff-token';

describe('pick-up orders after checkout', () => {
  let h: PickupHarness;

  const placePickup = async (quantity = 3, gallons = true) => {
    await h.addToCart(20000, quantity, gallons);
    return h.service.checkout(
      h.customer,
      { pickup: { depotId: pickupDepot.id, ...collector } },
      CUSTOMER_AUTH,
    );
  };
  const stored = (id: string) => h.orders.rows.find((r) => r.id === id)!;
  // The in-memory sweep reads `createdAt`, as the other lifecycle specs age an order.
  const age = (id: string, ms: number): void => {
    stored(id).createdAt = new Date(Date.now() - ms);
  };

  beforeEach(() => {
    h = buildPickupHarness();
  });

  describe('the counter handover', () => {
    it('completes the order from CREATED and owes everything a finished delivery owes', async () => {
      const order = await placePickup(3);
      const done = await h.service.pickupHandover(operator, order.id, { emptiesReturned: 2 }, STAFF_AUTH);

      expect(done.status).toBe(OrderStatus.COMPLETED);
      expect(stored(order.id).history.map((x) => x.status)).toEqual([
        OrderStatus.CREATED,
        OrderStatus.COMPLETED,
      ]);
      // Points: on the goods, for the real customer, exactly once.
      expect(h.loyalty.calls).toHaveLength(1);
      expect(h.loyalty.calls[0]).toMatchObject({
        customerId: h.customer,
        orderId: order.id,
        subtotal: 60000,
        depotId: pickupDepot.id,
      });
      // The stock reserved at checkout is consumed, the empties book is told what came back.
      expect(h.inventory.calls).toHaveLength(1);
      expect(h.gallonIssue.booked).toHaveLength(1);
      expect(h.gallonIssue.booked[0]).toMatchObject({
        depotId: pickupDepot.id,
        orderId: order.id,
        customerId: h.customer,
        quantity: 3,
        emptiesReturned: 2,
      });
      // The depot's owner is credited the goods, with no delivery fee in it.
      expect(h.franchiseRevenue.posted).toHaveLength(1);
      expect(h.franchiseRevenue.posted[0]).toMatchObject({ orderId: order.id, amountIdr: 60000 });
      // The customer hears it is done (and, separately, how many points they earned).
      expect(h.notification.calls.map((c) => c.event)).toContain('ORDER_COMPLETED');
    });

    it('also completes an order the depot already accepted', async () => {
      const order = await placePickup(1);
      await h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'op-1', undefined, STAFF_AUTH);
      const done = await h.service.pickupHandover(operator, order.id, { emptiesReturned: 1 }, STAFF_AUTH);
      expect(done.status).toBe(OrderStatus.COMPLETED);
      expect(stored(order.id).history.map((x) => x.status)).toEqual([
        OrderStatus.CREATED,
        OrderStatus.CONFIRMED,
        OrderStatus.COMPLETED,
      ]);
    });

    it('takes no empties count for an order without gallons', async () => {
      const order = await placePickup(2, false);
      await expect(
        h.service.pickupHandover(operator, order.id, {}, STAFF_AUTH),
      ).resolves.toMatchObject({ status: OrderStatus.COMPLETED });
      expect(h.gallonIssue.booked).toHaveLength(0);
    });

    it('records "no empties handed back" as 0, which is an answer', async () => {
      const order = await placePickup(2);
      await h.service.pickupHandover(operator, order.id, { emptiesReturned: 0 }, STAFF_AUTH);
      expect((stored(order.id) as unknown as { emptiesReturned: number | null }).emptiesReturned).toBe(0);
      expect(h.gallonIssue.booked[0].emptiesReturned).toBeUndefined();
    });

    it('wants the empties counted when there are gallons: a blank would book them all as never returned', async () => {
      const order = await placePickup(2);
      await expect(
        h.service.pickupHandover(operator, order.id, {}, STAFF_AUTH),
      ).rejects.toBeInstanceOf(EmptiesRequiredError);
      expect(stored(order.id).status).toBe(OrderStatus.CREATED);
    });

    it('refuses more empties than the gallons sold', async () => {
      const order = await placePickup(2);
      await expect(
        h.service.pickupHandover(operator, order.id, { emptiesReturned: 3 }, STAFF_AUTH),
      ).rejects.toBeInstanceOf(EmptiesReturnedExceedGallonsError);
      expect(stored(order.id).status).toBe(OrderStatus.CREATED);
    });

    it('refuses without an open cashier shift, leaving the order as it was', async () => {
      const order = await placePickup(1);
      h.shift.open = false;
      await expect(
        h.service.pickupHandover(operator, order.id, { emptiesReturned: 1 }, STAFF_AUTH),
      ).rejects.toBeInstanceOf(NoOpenShiftError);
      expect(stored(order.id).status).toBe(OrderStatus.CREATED);
      expect(h.loyalty.calls).toHaveLength(0);
    });

    it("refuses another depot's staff", async () => {
      const order = await placePickup(1);
      await expect(
        h.service.pickupHandover(
          { ...operator, depotId: 'depot-other' },
          order.id,
          { emptiesReturned: 1 },
          STAFF_AUTH,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(stored(order.id).status).toBe(OrderStatus.CREATED);
    });

    it('refuses a delivery order', async () => {
      await h.addToCart(20000, 1);
      const delivery = await h.service.checkout(
        h.customer,
        {
          deliveryAddress: {
            ...collector,
            addressLine: 'Jl. Merdeka 10',
            city: 'Bandung',
            province: 'Jawa Barat',
            postalCode: null,
            latitude: -6.9,
            longitude: 107.6,
            notes: null,
          },
        },
        CUSTOMER_AUTH,
      );
      await expect(
        h.service.pickupHandover(operator, delivery.id, { emptiesReturned: 1 }, STAFF_AUTH),
      ).rejects.toBeInstanceOf(NotAPickupOrderError);
    });

    it('refuses an order that is cancelled, or already handed over', async () => {
      const cancelled = await placePickup(1);
      await h.service.updateStatus(cancelled.id, OrderStatus.CANCELLED, 'op-1', undefined, STAFF_AUTH);
      await expect(
        h.service.pickupHandover(operator, cancelled.id, { emptiesReturned: 1 }, STAFF_AUTH),
      ).rejects.toBeInstanceOf(InvalidStatusTransitionError);

      const done = await placePickup(1);
      await h.service.pickupHandover(operator, done.id, { emptiesReturned: 1 }, STAFF_AUTH);
      // Somebody else pressing it on an order that is already over is told so...
      await expect(
        h.service.pickupHandover({ ...operator, sub: 'op-2' }, done.id, { emptiesReturned: 1 }, STAFF_AUTH),
      ).rejects.toBeInstanceOf(InvalidStatusTransitionError);
    });

    it('answers a retry of the same handover with that handover, and books nothing twice', async () => {
      // The first answer was lost on the wire; the offline queue does not retry a 409.
      const order = await placePickup(2);
      const first = await h.service.pickupHandover(operator, order.id, { emptiesReturned: 1 }, STAFF_AUTH);
      const again = await h.service.pickupHandover(operator, order.id, { emptiesReturned: 1 }, STAFF_AUTH);
      expect(again.id).toBe(first.id);
      expect(again.status).toBe(OrderStatus.COMPLETED);
      expect(h.loyalty.calls).toHaveLength(1);
      expect(h.gallonIssue.booked).toHaveLength(1);
      expect(h.inventory.calls).toHaveLength(1);
    });

    it('refuses to hand goods over from a depot on a quality hold (HD-14)', async () => {
      const order = await placePickup(1);
      // Accepted first, then the hold lands: the customer arrives at a held counter.
      await h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'op-1', undefined, STAFF_AUTH);
      h.depots.depots = [{ ...pickupDepot, onHold: true }];
      await expect(
        h.service.pickupHandover(operator, order.id, { emptiesReturned: 1 }, STAFF_AUTH),
      ).rejects.toBeInstanceOf(DepotOnHoldError);
      expect(stored(order.id).status).toBe(OrderStatus.CONFIRMED);
      expect(h.loyalty.calls).toHaveLength(0);
    });

    it('fails closed when the directory cannot say whether the depot is held', async () => {
      const order = await placePickup(1);
      h.depots.unreachable = true;
      await expect(
        h.service.pickupHandover(operator, order.id, { emptiesReturned: 1 }, STAFF_AUTH),
      ).rejects.toBeInstanceOf(DepotUnavailableError);
      expect(stored(order.id).status).toBe(OrderStatus.CREATED);
    });

    it('answers two simultaneous taps with the same handover, and pays points once', async () => {
      const order = await placePickup(1);
      const results = await Promise.allSettled([
        h.service.pickupHandover(operator, order.id, { emptiesReturned: 1 }, STAFF_AUTH),
        h.service.pickupHandover(operator, order.id, { emptiesReturned: 1 }, STAFF_AUTH),
      ]);
      // The loser of the compare-and-set finds the handover already done by the same person and is
      // handed that order back instead of an error.
      expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
      expect(h.loyalty.calls).toHaveLength(1);
      expect(h.gallonIssue.booked).toHaveLength(1);
    });

    it('lets two different people race: one wins, the other is told it is over', async () => {
      const order = await placePickup(1);
      const results = await Promise.allSettled([
        h.service.pickupHandover(operator, order.id, { emptiesReturned: 1 }, STAFF_AUTH),
        h.service.pickupHandover({ ...operator, sub: 'op-2' }, order.id, { emptiesReturned: 1 }, STAFF_AUTH),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect(h.loyalty.calls).toHaveLength(1);
    });
  });

  describe('no courier ever touches it', () => {
    it('lets the depot accept it and the customer or depot cancel it', async () => {
      const a = await placePickup(1);
      await expect(
        h.service.updateStatus(a.id, OrderStatus.CONFIRMED, 'op-1', undefined, STAFF_AUTH),
      ).resolves.toMatchObject({ status: OrderStatus.CONFIRMED });

      const b = await placePickup(1);
      await expect(h.service.cancel(h.customer, b.id, 'berubah pikiran', CUSTOMER_AUTH)).resolves.toMatchObject({
        status: OrderStatus.CANCELLED,
      });
      expect(h.inventory.releaseCalls.map((c) => c.orderId)).toContain(b.id);
    });

    it.each([
      OrderStatus.PREPARING,
      OrderStatus.DRIVER_ASSIGNED,
      OrderStatus.PICKED_UP,
      OrderStatus.ON_DELIVERY,
      OrderStatus.DELIVERED,
      OrderStatus.COMPLETED,
    ])('answers a staff step to %s with a message that points at the handover button', async (to) => {
      const order = await placePickup(1);
      await h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'op-1', undefined, STAFF_AUTH);
      await expect(
        h.service.updateStatus(order.id, to, 'op-1', undefined, STAFF_AUTH),
      ).rejects.toBeInstanceOf(PickupNoCourierError);
      expect(stored(order.id).status).toBe(OrderStatus.CONFIRMED);
    });

    it('answers accepting an order twice with the ordinary answer, not the courier one', async () => {
      const order = await placePickup(1);
      await h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'op-1', undefined, STAFF_AUTH);
      await expect(
        h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'op-1', undefined, STAFF_AUTH),
      ).rejects.toBeInstanceOf(InvalidStatusTransitionError);
    });

    it('keeps a finished pick-up order on the ordinary invalid-transition answer', async () => {
      const order = await placePickup(1);
      await h.service.pickupHandover(operator, order.id, { emptiesReturned: 1 }, STAFF_AUTH);
      await expect(
        h.service.updateStatus(order.id, OrderStatus.PREPARING, 'op-1', undefined, STAFF_AUTH),
      ).rejects.toBeInstanceOf(InvalidStatusTransitionError);
    });

    it('has no address to change, no slot to move and no depot to be reassigned to', async () => {
      const order = await placePickup(1);
      await expect(
        h.service.changeAddress(h.customer, order.id, {
          ...collector,
          addressLine: 'Jl. Baru 1',
          city: 'Bandung',
          province: 'Jawa Barat',
          postalCode: null,
          latitude: -6.9,
          longitude: 107.6,
          notes: null,
        }),
      ).rejects.toBeInstanceOf(PickupOrderFixedError);
      await expect(
        h.service.reschedule(h.customer, order.id, new Date(Date.now() + 86_400_000).toISOString()),
      ).rejects.toBeInstanceOf(PickupOrderFixedError);
      await expect(h.service.rerouteDepot(operator, order.id, 'depot-other')).rejects.toBeInstanceOf(
        PickupOrderFixedError,
      );
    });
  });

  describe('the rest of its life', () => {
    it('is cancelled by the abandoned-order sweep when nobody accepts it', async () => {
      const order = await placePickup(1);
      age(order.id, 3 * 3_600_000);
      const result = await h.service.expireAbandoned('system', STAFF_AUTH);
      expect(result.cancelled).toBe(1);
      expect(stored(order.id).status).toBe(OrderStatus.CANCELLED);
    });

    it('is cancelled after the hold hours when the customer never comes, with no stalled-depot alert', async () => {
      const spy = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
      const order = await placePickup(1);
      await h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'op-1', undefined, STAFF_AUTH);
      age(order.id, 25 * 3_600_000);
      const result = await h.service.expireAbandoned('system', STAFF_AUTH);
      expect(result).toMatchObject({ cancelled: 1, stalled: 0 });
      expect(stored(order.id).status).toBe(OrderStatus.CANCELLED);
      expect(stored(order.id).history.at(-1)?.note).toMatch(/tidak diambil tepat waktu/);
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });

    it('parks the refund of an uncollected pick-up for HQ instead of reversing it on the spot', async () => {
      const order = await placePickup(1);
      await h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'op-1', undefined, STAFF_AUTH);
      age(order.id, 25 * 3_600_000);
      await h.service.expireAbandoned('system', STAFF_AUTH);
      // payment-service decides what a PAID pick-up needs; order-service only asks for the parked
      // path, because the same order may have been collected and never handed over in the console.
      expect(h.reversal.refundRequests.map((r) => r.orderId)).toEqual([order.id]);
      expect(h.reversal.cancels).toHaveLength(0);
    });

    it('still reverses a never-accepted pick-up the ordinary way', async () => {
      const order = await placePickup(1);
      age(order.id, 3 * 3_600_000);
      await h.service.expireAbandoned('system', STAFF_AUTH);
      expect(h.reversal.cancels.map((r) => r.orderId)).toEqual([order.id]);
      expect(h.reversal.refundRequests).toHaveLength(0);
    });

    it('reverses a customer-cancelled pick-up on the spot: they chose that', async () => {
      const order = await placePickup(1);
      await h.service.cancel(h.customer, order.id, 'berubah pikiran', CUSTOMER_AUTH);
      expect(h.reversal.cancels.map((r) => r.orderId)).toEqual([order.id]);
    });

    it('still alerts for a delivery order that stalled at the depot', async () => {
      const spy = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
      await h.addToCart(20000, 1);
      const delivery = await h.service.checkout(
        h.customer,
        {
          deliveryAddress: {
            ...collector,
            addressLine: 'Jl. Merdeka 10',
            city: 'Bandung',
            province: 'Jawa Barat',
            postalCode: null,
            latitude: -6.9,
            longitude: 107.6,
            notes: null,
          },
        },
        CUSTOMER_AUTH,
      );
      await h.service.updateStatus(delivery.id, OrderStatus.CONFIRMED, 'op-1', undefined, STAFF_AUTH);
      age(delivery.id, 25 * 3_600_000);
      const result = await h.service.expireAbandoned('system', STAFF_AUTH);
      expect(result.stalled).toBe(1);
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    });

    it('can be rated after pick-up, but a tip has no courier to go to', async () => {
      const order = await placePickup(1);
      await h.service.pickupHandover(operator, order.id, { emptiesReturned: 1 }, STAFF_AUTH);
      const review = await h.service.reviewOrder(h.customer, order.id, {
        rating: 5,
        aspects: [],
        tipAmount: 5000,
      });
      expect(review.rating).toBe(5);
      expect(review.tipAmount).toBe(0);
    });

    it('still books the empties of a counter pick-up written before isPickup existed', async () => {
      // The migration backfills isPickup, but a counter pick-up written by the OLD order-service
      // while a deploy was rolling carries false. Its first status (COMPLETED) still says what it
      // was, so a gallon booking that retries later does not drop the empties.
      const gallon = h.catalog.seed({ id: randomUUID(), basePrice: 20000 });
      const legacy = await h.orders.create({
        orderNumber: 'HM-LEGACY-1',
        trackingToken: randomUUID(),
        customerId: h.customer,
        depotId: pickupDepot.id,
        subtotal: 60000,
        deliveryFee: 0,
        discount: 0,
        total: 60000,
        recipientName: 'Walk-in',
        phone: '-',
        addressLine: 'Ambil langsung di depot',
        city: '-',
        province: '-',
        postalCode: null,
        latitude: null,
        longitude: null,
        notes: null,
        status: OrderStatus.COMPLETED,
        isWalkIn: true,
        isPickup: false,
        emptiesReturned: 2,
        items: [
          {
            productId: gallon.id,
            productName: 'Galon',
            sku: 'G',
            unit: 'Galon',
            volumeMl: 19000,
            isGallon: true,
            unitPrice: 20000,
            quantity: 3,
            lineTotal: 60000,
          },
        ],
        outbox: [{ topic: 'GALLON_ISSUE', orderId: '' }],
      });
      await h.outbox.processDue();
      expect(h.gallonIssue.booked).toHaveLength(1);
      expect(h.gallonIssue.booked[0]).toMatchObject({ orderId: legacy.id, quantity: 3, emptiesReturned: 2 });
    });

    it('tells the checkout screen how long a pick-up is held', async () => {
      const options = await h.service.deliveryOptions(pickupDepot.id);
      expect(options.pickupHoldHours).toBe(24);
    });
  });
});
