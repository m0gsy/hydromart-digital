import { Logger } from '@nestjs/common';

import {
  OrderState,
  OrderStatusPort,
  ORDER_STATUS_BATCH,
} from '../../src/application/ports/order-status.port';
import { HoldReconcileService } from '../../src/application/services/hold-reconcile.service';
import { InventoryItemType, ReservationStatus } from '../../src/domain/inventory';
import { buildTestConfig, InMemoryInventoryRepository } from '../support/fakes';

/** An order-service that answers what the test tells it to, and remembers what it was asked. */
class FakeOrderStatus implements OrderStatusPort {
  asked: string[][] = [];
  /** null = unreadable. Otherwise one status per order that exists; an id left out does not exist. */
  answer: Map<string, string> | null = new Map();
  /** Where an order sits now; one not named here sits at depot-1, where `line` puts stock. */
  depots = new Map<string, string | null>();
  /** Runs while the sweep is waiting for the answer: whatever else happens in the meantime. */
  meanwhile: () => Promise<void> = async () => undefined;

  async statuses(orderIds: readonly string[]): Promise<Map<string, OrderState> | null> {
    this.asked.push([...orderIds]);
    await this.meanwhile();
    if (!this.answer) return null;
    return new Map(
      [...this.answer].map(([id, status]) => [
        id,
        { status, depotId: this.depots.has(id) ? (this.depots.get(id) ?? null) : 'depot-1' },
      ]),
    );
  }
}

// INV-2. Checkout holds stock before the order row exists and every release is fail-open, so a
// hold can outlive its order for good: cancelled with a lost release, voided, or never written at
// all. Each one permanently lowers sellable stock. The sweep gives back exactly those, and
// nothing that might still be settled by somebody else.
describe('HoldReconcileService (INV-2)', () => {
  const NOW = new Date('2026-12-20T10:00:00.000Z');
  const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
  const round = (over: Partial<Record<string, number | boolean>> = {}) => ({
    orders: 0,
    released: 0,
    kept: 0,
    stuck: 0,
    failed: 0,
    capped: false,
    ok: true,
    ...over,
  });

  let repo: InMemoryInventoryRepository;
  let orders: FakeOrderStatus;
  let svc: HoldReconcileService;
  let itemId: string;
  let error: jest.SpyInstance;

  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    repo = new InMemoryInventoryRepository();
    orders = new FakeOrderStatus();
    svc = new HoldReconcileService(repo, orders, buildTestConfig());
    itemId = (await line('p-1')).id;
  });
  afterEach(() => jest.restoreAllMocks());

  const line = (productId: string, depotId = 'depot-1') =>
    repo.create({
      depotId,
      itemType: InventoryItemType.PRODUK,
      productId,
      label: 'Air',
      unit: 'unit',
      quantity: 100,
      minimumStock: 0,
    });

  /** An ACTIVE hold of `quantity` units, taken `ageMin` minutes before NOW. */
  const hold = (orderId: string, quantity: number, ageMin: number, on = itemId) => {
    repo.reservations.push({
      id: `rs-${repo.reservations.length}`,
      itemId: on,
      orderId,
      quantity,
      status: ReservationStatus.ACTIVE,
      createdAt: minutesAgo(ageMin),
    });
    repo.items.find((i) => i.id === on)!.reserved += quantity;
  };
  const reserved = () => repo.items.find((i) => i.id === itemId)!.reserved;
  const statusOf = (orderId: string) =>
    repo.reservations.filter((r) => r.orderId === orderId).map((r) => r.status);

  it('releases the holds of a cancelled and of a voided order, and gives the units back', async () => {
    hold('o-cancelled', 3, 120);
    hold('o-voided', 2, 90);
    orders.answer = new Map([
      ['o-cancelled', 'CANCELLED'],
      ['o-voided', 'VOIDED'],
    ]);

    expect(await svc.reconcile(NOW)).toEqual(round({ orders: 2, released: 2 }));

    expect(statusOf('o-cancelled')).toEqual([ReservationStatus.RELEASED]);
    expect(statusOf('o-voided')).toEqual([ReservationStatus.RELEASED]);
    expect(reserved()).toBe(0);
  });

  // The two orphans production carries today: the hold was taken, the order was never written.
  it('releases the hold of an order order-service says it does not have', async () => {
    hold('o-ghost', 4, 300);
    orders.answer = new Map(); // a successful, well-formed answer that lists nobody

    expect(await svc.reconcile(NOW)).toEqual(round({ orders: 1, released: 1 }));

    expect(orders.asked).toEqual([['o-ghost']]);
    expect(statusOf('o-ghost')).toEqual([ReservationStatus.RELEASED]);
    expect(reserved()).toBe(0);
  });

  // The whole safety argument: "no answer" must never be read as "no such order".
  it('releases NOTHING when the statuses cannot be read, and the round says it did nothing', async () => {
    hold('o-1', 3, 120);
    hold('o-2', 2, 120);
    orders.answer = null;

    expect(await svc.reconcile(NOW)).toEqual(round({ orders: 2, failed: 2, ok: false }));

    expect(statusOf('o-1')).toEqual([ReservationStatus.ACTIVE]);
    expect(statusOf('o-2')).toEqual([ReservationStatus.ACTIVE]);
    expect(reserved()).toBe(5);
  });

  it('never releases a delivered or completed order: counts it apart and logs an error naming it', async () => {
    hold('o-delivered', 3, 120);
    hold('o-completed', 2, 120);
    orders.answer = new Map([
      ['o-delivered', 'DELIVERED'],
      ['o-completed', 'COMPLETED'],
    ]);

    expect(await svc.reconcile(NOW)).toEqual(round({ orders: 2, stuck: 2 }));

    expect(reserved()).toBe(5);
    expect(statusOf('o-delivered')).toEqual([ReservationStatus.ACTIVE]);
    expect(statusOf('o-completed')).toEqual([ReservationStatus.ACTIVE]);
    expect(error).toHaveBeenCalledTimes(2);
    expect(String(error.mock.calls[0][0])).toContain('o-delivered');
    expect(String(error.mock.calls[0][0])).toContain('DELIVERED');
    expect(String(error.mock.calls[1][0])).toContain('o-completed');
  });

  it.each([
    'CREATED',
    'CONFIRMED',
    'PREPARING',
    'DRIVER_ASSIGNED',
    'PICKED_UP',
    'ON_DELIVERY',
    // A status order-service may add one day: not on the list of dead ones, so it is left alone.
    'REFUND_PENDING',
  ])('leaves the hold of an order that is %s', async (status) => {
    hold('o-live', 3, 120);
    orders.answer = new Map([['o-live', status]]);

    expect(await svc.reconcile(NOW)).toEqual(round({ orders: 1, kept: 1 }));

    expect(statusOf('o-live')).toEqual([ReservationStatus.ACTIVE]);
    expect(reserved()).toBe(3);
    expect(error).not.toHaveBeenCalled();
  });

  // A reroute reserves at the new depot, moves the order, then releases the old hold fail-open.
  // A release lost there leaves the old depot's hold behind, and nothing there will ever settle it.
  describe('an order rerouted to another depot', () => {
    let there: string;
    beforeEach(async () => {
      there = (await line('p-1', 'depot-2')).id;
    });
    const reservedOn = (id: string) => repo.items.find((i) => i.id === id)!.reserved;

    it('releases the hold left on the depot it moved away from, and keeps the one at its new depot', async () => {
      hold('o-moved', 3, 120);
      hold('o-moved', 2, 120, there);
      orders.answer = new Map([['o-moved', 'CONFIRMED']]);
      orders.depots.set('o-moved', 'depot-2');

      expect(await svc.reconcile(NOW)).toEqual(round({ orders: 1, kept: 1 }));

      expect(statusOf('o-moved')).toEqual([ReservationStatus.RELEASED, ReservationStatus.ACTIVE]);
      expect(reserved()).toBe(0);
      expect(reservedOn(there)).toBe(2);
    });

    // Before this, the old hold of an order completed at its new depot read as "stuck" every hour.
    it('counts an order with nothing left at its own depot as released, not stuck', async () => {
      hold('o-moved', 3, 120);
      orders.answer = new Map([['o-moved', 'COMPLETED']]);
      orders.depots.set('o-moved', 'depot-2');

      expect(await svc.reconcile(NOW)).toEqual(round({ orders: 1, released: 1 }));

      expect(reserved()).toBe(0);
      expect(error).not.toHaveBeenCalled();
    });

    it('still reports the stale hold at its own depot as stuck once the goods left', async () => {
      hold('o-moved', 3, 120);
      hold('o-moved', 2, 120, there);
      orders.answer = new Map([['o-moved', 'COMPLETED']]);
      orders.depots.set('o-moved', 'depot-2');

      expect(await svc.reconcile(NOW)).toEqual(round({ orders: 1, stuck: 1 }));

      expect(reserved()).toBe(0);
      expect(reservedOn(there)).toBe(2);
      expect(String(error.mock.calls[0][0])).toContain('on 1 line(s)');
    });

    it('a failed release counts the order as failed and leaves its holds for the next round', async () => {
      hold('o-moved', 3, 120);
      orders.answer = new Map([['o-moved', 'CONFIRMED']]);
      orders.depots.set('o-moved', 'depot-2');
      jest.spyOn(repo, 'releaseReservation').mockRejectedValueOnce(new Error('connection reset'));

      expect(await svc.reconcile(NOW)).toEqual(round({ orders: 1, failed: 1, ok: false }));
      expect(reserved()).toBe(3);

      expect(await svc.reconcile(NOW)).toEqual(round({ orders: 1, released: 1 }));
      expect(reserved()).toBe(0);
    });

    it('an order routed to no depot is not "away" from anywhere: its holds stay', async () => {
      hold('o-unrouted', 3, 120);
      orders.answer = new Map([['o-unrouted', 'CREATED']]);
      orders.depots.set('o-unrouted', null);

      expect(await svc.reconcile(NOW)).toEqual(round({ orders: 1, kept: 1 }));

      expect(reserved()).toBe(3);
    });
  });

  it('ignores a hold younger than the threshold, and one that is exactly as old as it', async () => {
    hold('o-young', 1, 59);
    hold('o-edge', 1, 60);
    hold('o-old', 1, 61);
    orders.answer = new Map([['o-old', 'CANCELLED']]);

    expect(await svc.reconcile(NOW)).toEqual(round({ orders: 1, released: 1 }));

    expect(orders.asked).toEqual([['o-old']]);
    expect(statusOf('o-young')).toEqual([ReservationStatus.ACTIVE]);
    expect(statusOf('o-edge')).toEqual([ReservationStatus.ACTIVE]);
  });

  it('takes its threshold from DEPOT_HOLD_RECONCILE_MINUTES', async () => {
    svc = new HoldReconcileService(
      repo,
      orders,
      buildTestConfig({ DEPOT_HOLD_RECONCILE_MINUTES: '180' }),
    );
    hold('o-2h', 1, 120);
    hold('o-4h', 1, 240);
    orders.answer = new Map([['o-4h', 'CANCELLED']]);

    await svc.reconcile(NOW);

    expect(orders.asked).toEqual([['o-4h']]);
    expect(statusOf('o-2h')).toEqual([ReservationStatus.ACTIVE]);
  });

  it('asks about an order once however many lines it holds, and releases every line', async () => {
    const second = (await line('p-2')).id;
    hold('o-big', 3, 120);
    hold('o-big', 2, 120, second);
    orders.answer = new Map([['o-big', 'CANCELLED']]);

    expect(await svc.reconcile(NOW)).toEqual(round({ orders: 1, released: 1 }));

    expect(orders.asked).toEqual([['o-big']]);
    expect(statusOf('o-big')).toEqual([ReservationStatus.RELEASED, ReservationStatus.RELEASED]);
    expect(reserved()).toBe(0);
    expect(repo.items.find((i) => i.id === second)!.reserved).toBe(0);
  });

  it('a nothing-to-do round is clean and asks nobody', async () => {
    expect(await svc.reconcile(NOW)).toEqual(round());
    expect(orders.asked).toEqual([]);
  });

  it('is bounded: asks about the oldest orders only, and says when the round was full', async () => {
    const ids = Array.from({ length: ORDER_STATUS_BATCH + 1 }, (_, i) => `o-${i}`);
    // o-0 is the youngest hold and o-<last> the oldest.
    ids.forEach((id, i) => hold(id, 1, 61 + i));
    orders.answer = new Map(ids.map((id) => [id, 'CREATED']));

    const result = await svc.reconcile(NOW);

    expect(result).toEqual(round({ orders: ORDER_STATUS_BATCH, kept: ORDER_STATUS_BATCH, capped: true }));
    expect(orders.asked).toHaveLength(1);
    expect(orders.asked[0]).toHaveLength(ORDER_STATUS_BATCH);
    expect(orders.asked[0][0]).toBe(ids[ORDER_STATUS_BATCH]); // oldest first
    expect(orders.asked[0]).not.toContain('o-0'); // the youngest waits for the next round
  });

  it('a second round finds nothing left to release', async () => {
    hold('o-1', 3, 120);
    orders.answer = new Map([['o-1', 'CANCELLED']]);
    await svc.reconcile(NOW);

    expect(await svc.reconcile(NOW)).toEqual(round());

    expect(orders.asked).toHaveLength(1);
    expect(reserved()).toBe(0);
  });

  // The order was cancelled and its own release landed while the sweep waited for the answer.
  it('does not give the units back a second time when the hold was settled meanwhile', async () => {
    hold('o-1', 3, 120);
    hold('o-other', 5, 120); // keeps `reserved` above zero, so a double decrement would show
    orders.answer = new Map([
      ['o-1', 'CANCELLED'],
      ['o-other', 'CREATED'],
    ]);
    orders.meanwhile = () => repo.releaseReservation(itemId, 'o-1');

    expect(await svc.reconcile(NOW)).toEqual(round({ orders: 2, released: 1, kept: 1 }));

    expect(reserved()).toBe(5); // 8 - 3, once
  });

  it('one order whose release fails does not stop the others, and the round still counts as working', async () => {
    hold('o-1', 3, 120);
    hold('o-2', 2, 120);
    orders.answer = new Map([
      ['o-1', 'CANCELLED'],
      ['o-2', 'CANCELLED'],
    ]);
    jest.spyOn(repo, 'releaseReservation').mockRejectedValueOnce(new Error('connection reset'));

    expect(await svc.reconcile(NOW)).toEqual(round({ orders: 2, released: 1, failed: 1 }));

    // The next round picks up exactly what is left.
    expect(await svc.reconcile(NOW)).toEqual(round({ orders: 1, released: 1 }));
    expect(reserved()).toBe(0);
  });

  it('a round in which every release fails is a failed round', async () => {
    hold('o-1', 3, 120);
    orders.answer = new Map([['o-1', 'VOIDED']]);
    jest.spyOn(repo, 'releaseReservation').mockRejectedValue(new Error('db down'));

    expect(await svc.reconcile(NOW)).toEqual(round({ orders: 1, failed: 1, ok: false }));

    expect(reserved()).toBe(3);
  });

  it('lets a database that cannot be read fail the round instead of reading as quiet', async () => {
    jest.spyOn(repo, 'listStaleHolds').mockRejectedValue(new Error('db down'));

    await expect(svc.reconcile(NOW)).rejects.toThrow('db down');
  });

  it('defaults to the current time', async () => {
    // A hundred years from now: not stale against whatever the real clock says when this runs.
    hold('o-future', 1, -(100 * 365 * 24 * 60));
    expect(await svc.reconcile()).toEqual(round());
  });
});
