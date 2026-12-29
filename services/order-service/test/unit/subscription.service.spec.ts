import { randomUUID } from 'node:crypto';

import { OrderService } from '../../src/application/services/order.service';
import {
  pauseReason,
  SubscriptionService,
} from '../../src/application/services/subscription.service';
import {
  DepotUnavailableError,
  ProductUnavailableError,
  SubscriptionAddressNotRoutableError,
  SubscriptionCustomerAddressMissingError,
  SubscriptionNotActionableError,
  SubscriptionNotFoundError,
} from '../../src/domain/errors';
import { DeliveryAddressSnapshot } from '../../src/application/ports/order.repository';
import {
  FakeDepotDirectory,
  FakeDepotPricing,
  FakeForecastCoordination,
  FakeFranchiseRevenue,
  FakeGallonIssue,
  FakeCashierShift,
  FakePaymentReversal,
  FakePaymentsOfOrders,
  FakeInventory,
  FakeLoyaltyCoordination,
  FakeMembership,
  FakeResellerDiscount,
  FakeCustomerDirectory,
  FakeNotification,
  FakeProductCatalog,
  FakePromo,
  FakePromoAutoApply,
  FakeRecommendationCoordination,
  FakeReferralCoordination,
  InMemoryCartRepository,
  InMemoryOrderRepository,
  InMemorySubscriptionRepository,
  buildCartService,
  buildOutbox,
  buildTestConfig,
} from '../support/fakes';

// Pinned: a scheduled run has nobody to ask for a depot, so an unpinned saved
// address is skipped by design (see 'skips a subscription that cannot be routed').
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

const homeDepot = {
  id: 'depot-home',
  lat: -6.9,
  lng: 107.6,
  serviceRadiusKm: 10,
  deliveryFee: 5000,
  minOrderAmount: null,
};

describe('SubscriptionService', () => {
  let orders: InMemoryOrderRepository;
  let subs: InMemorySubscriptionRepository;
  let catalog: FakeProductCatalog;
  let orderService: OrderService;
  let service: SubscriptionService;
  let depots: FakeDepotDirectory;
  // D10: a depot-created subscription reads the customer's own primary address, so the spec
  // needs a handle on the directory to say whether they have one.
  let customers: FakeCustomerDirectory;
  // D9: the scheduled-order notification is sent AFTER the row exists and fails open, so
  // the spec needs a handle on it to make a send fail. D2 then reuses it the other way —
  // to see that the sweep TELLS the customer when it gives up on a plan.
  let notification: FakeNotification;
  const customer = randomUUID();

  beforeEach(() => {
    orders = new InMemoryOrderRepository();
    subs = new InMemorySubscriptionRepository();
    catalog = new FakeProductCatalog();
    depots = new FakeDepotDirectory();
    depots.depots = [homeDepot];
    customers = new FakeCustomerDirectory();
    const cart = new InMemoryCartRepository();
    const cartService = buildCartService(cart, catalog);
    notification = new FakeNotification();
    orderService = new OrderService(
      orders,
      cart,
      catalog,
      depots,
      new FakeDepotPricing(),
      new FakeLoyaltyCoordination(),
      new FakeReferralCoordination(),
      new FakeMembership(),
      new FakeResellerDiscount(),
      customers,
      notification,
      new FakePromo(),
      new FakePromoAutoApply(),
      new FakeInventory(),
      cartService,
      buildTestConfig(),
      new FakeRecommendationCoordination(),
      new FakeForecastCoordination(),
      new FakeFranchiseRevenue(),
      new FakeGallonIssue(),
      new FakeCashierShift(),
      new FakePaymentReversal(),
      buildOutbox(orders),
      new FakePaymentsOfOrders(),
    );
    service = new SubscriptionService(
      subs,
      catalog,
      orderService,
      buildTestConfig(),
      notification,
      customers,
    );
  });

  const seedProduct = () => catalog.seed({ id: randomUUID(), basePrice: 8000 });

  /*
   * UU PDP item 13 — the second Kritis the console audit found, from the customer app's
   * side, and the same 21 rows `docs/AUDIT_L3.md` §4.2 counted from the database's side.
   *
   * `processDue` reads ACTIVE plans and places orders from their address snapshot, so a
   * plan that outlived its owner's deletion kept sending water to a phone number somebody
   * had asked us to forget. Cancelling is what stops that; scrubbing alone would not.
   */
  // 2026-11-20 (address package 3): a plan is only made, or moved, to an address a depot serves.
  describe('the area check', () => {
    const plan = (a: typeof address) =>
      service.create(customer, {
        productId: seedProduct().id,
        quantity: 1,
        frequency: 'WEEKLY',
        firstDeliveryAt: new Date('2026-07-01T00:00:00Z'),
        address: a,
      });
    const nowhere = { ...address, latitude: -8.0, longitude: 110.0 };

    it('refuses a plan nobody serves, in Indonesian, and stores nothing', async () => {
      await expect(plan(nowhere)).rejects.toMatchObject({
        code: 'ORDER_OUT_OF_SERVICE_AREA',
        message: expect.stringContaining('di luar area layanan'),
      });
      expect(await service.list(customer)).toHaveLength(0);
    });

    it('refuses while the depot directory is down, rather than guessing', async () => {
      depots.depots = [];
      await expect(plan(address)).rejects.toMatchObject({ code: 'ORDER_DEPOT_UNAVAILABLE' });
    });

    it('does not write a move onto a plan cancelled meanwhile (an erasure landing first)', async () => {
      const sub = await plan(address);
      jest.spyOn(subs, 'setDeliveryAddress').mockResolvedValueOnce(null);
      await expect(service.changeAddress(customer, sub.id, address)).rejects.toMatchObject({
        code: 'SUBSCRIPTION_NOT_ACTIONABLE',
      });
    });

    it('refuses to move a plan to an address with no pin, or one nobody serves', async () => {
      const sub = await plan(address);
      await expect(
        service.changeAddress(customer, sub.id, { ...address, latitude: null, longitude: null }),
      ).rejects.toMatchObject({ code: 'SUBSCRIPTION_ADDRESS_NOT_ROUTABLE' });
      await expect(service.changeAddress(customer, sub.id, nowhere)).rejects.toMatchObject({
        code: 'ORDER_OUT_OF_SERVICE_AREA',
      });
    });
  });

  it('cancels and scrubs a deleted person plans, so the sweep stops shipping to them', async () => {
    const customerId = randomUUID();
    const product = seedProduct();
    await service.create(customerId, {
      productId: product.id,
      quantity: 2,
      frequency: 'WEEKLY',
      firstDeliveryAt: new Date('2026-01-01T00:00:00.000Z'),
      address: {
        recipientName: 'Budi',
        phone: '+628111',
        addressLine: 'Jl. Cikini 1',
        city: 'Jakarta',
        province: 'DKI',
        postalCode: '10330',
        latitude: address.latitude,
        longitude: address.longitude,
        notes: 'pagar hijau',
      },
    } as never);

    expect(await service.erasePerson(customerId)).toEqual({ erased: 1 });

    const [row] = subs.rows;
    expect(row.status).toBe('CANCELLED');
    expect(row).toMatchObject({
      recipientName: '',
      phone: '',
      notes: null,
      addressLine: '',
      latitude: null,
      longitude: null,
    });
    // The sweep can no longer find it, which is the outcome that matters.
    expect(await subs.findDue(new Date('2030-01-01T00:00:00.000Z'))).toEqual([]);
  });

  it('exports every plan of the person for a PDP request, through the repository', async () => {
    subs.rows.push({ id: 'x1', customerId: 'cust-exp', addressLine: 'Jl. B 2' } as never);
    await expect(service.exportPerson('cust-exp')).resolves.toEqual({
      items: [expect.objectContaining({ id: 'x1', addressLine: 'Jl. B 2' })],
      truncated: false,
    });
  });

  // Owner decision 2026-11-21: depot-service lists a depot-made plan under the depot that
  // delivers it, and asks this which one that is now.
  describe('servingDepots', () => {
    const add = (id: string, latitude: number | null, status = 'ACTIVE') =>
      subs.rows.push({ id, status, latitude, longitude: 107.6 } as never);

    it('answers the depot each plan routes to now, by the rule the sweep places orders by', async () => {
      const neighbour = { ...homeDepot, id: 'depot-next', lat: -7.0, serviceRadiusKm: 15 };
      depots.depots = [homeDepot, neighbour];
      add('home', -6.9);
      add('moved', -7.0, 'PAUSED'); // a paused plan still has a depot it will deliver from
      add('far', -5.0); // no active depot serves it
      add('nopin', null);
      await expect(service.servingDepots(['home', 'moved', 'far', 'nopin', 'unknown'])).resolves.toEqual([
        { id: 'home', depotId: 'depot-home' },
        { id: 'moved', depotId: 'depot-next' },
        { id: 'far', depotId: null },
        { id: 'nopin', depotId: null },
      ]);
    });

    it('without the depot network there is no answer, not "served by nobody"', async () => {
      depots.unreachable = true;
      await expect(service.servingDepots(['home'])).rejects.toBeInstanceOf(DepotUnavailableError);
    });
  });

  describe('reroutePreview (P3-3)', () => {
    const plan = (status: string, latitude: number | null) =>
      subs.rows.push({ id: randomUUID(), status, latitude, longitude: 107.6 } as never);

    it('dry-runs the suspension against every ACTIVE plan with a pin, and only those', async () => {
      const neighbour = { ...homeDepot, id: 'depot-next', lat: -7.0, serviceRadiusKm: 15 };
      depots.depots = [homeDepot, neighbour];
      plan('ACTIVE', -6.9); // home serves; the neighbour (11 km, radius 15) takes it over
      plan('ACTIVE', -6.83); // 7.8 km from home, 18.9 from the neighbour: left unserved
      plan('PAUSED', -6.83); // not delivered today, not counted
      plan('ACTIVE', null); // no pin, nothing to route

      await expect(
        service.reroutePreview({ depotId: homeDepot.id, active: false }),
      ).resolves.toEqual({
        affected: 2,
        unserved: 1,
        moves: [
          { fromDepotId: homeDepot.id, toDepotId: 'depot-next', count: 1 },
          { fromDepotId: homeDepot.id, toDepotId: null, count: 1 },
        ],
      });
    });

    it('previews reopening the only depot: every plan it serves was unserved before', async () => {
      depots.depots = [];
      plan('ACTIVE', -6.9);
      await expect(
        service.reroutePreview({
          depotId: homeDepot.id,
          active: true,
          lat: -6.9,
          lng: 107.6,
          serviceRadiusKm: 10,
        }),
      ).resolves.toMatchObject({ affected: 1, unserved: 0 });
      // Closing or editing against an empty network previews nothing.
      await expect(service.reroutePreview({ depotId: homeDepot.id, active: false })).rejects.toBeInstanceOf(
        DepotUnavailableError,
      );
    });

    it('refuses to guess while the depot directory is down', async () => {
      depots.unreachable = true;
      await expect(service.reroutePreview({ depotId: homeDepot.id })).rejects.toBeInstanceOf(
        DepotUnavailableError,
      );
    });
  });

  // HD-14: a depot on a quality hold is a pause for the plan, never a failed cycle.
  describe('HD-14 · a depot on quality hold', () => {
    const due = new Date('2026-07-02T00:00:00Z');
    it('treats a hold that began between the directory read and the placement as a skip too', async () => {
      const p = seedProduct();
      const sub = await service.create(customer, { productId: p.id, quantity: 1, frequency: 'WEEKLY', firstDeliveryAt: new Date('2026-07-01T00:00:00Z'), address });
      const real = depots.listActiveDepots.bind(depots);
      let reads = 0;
      jest.spyOn(depots, 'listActiveDepots').mockImplementation(async () => {
        reads += 1;
        const list = await real();
        return reads === 1 ? list : list!.map((d) => ({ ...d, onHold: true }));
      });
      expect(await service.processDue(due)).toEqual({ placed: 0, failed: 0, ok: true });
      expect(subs.rows.find((r) => r.id === sub.id)).toMatchObject({ status: 'ACTIVE', failureCount: 0 });
      expect(orders.rows).toHaveLength(0);
    });

    it('does not let a pile of held plans starve a healthy depot: more than a batch of held plans, one healthy one behind them', async () => {
      const healthy = { ...homeDepot, id: 'depot-healthy', lat: -7.5, lng: 108.2 };
      depots.depots = [{ ...homeDepot, onHold: true }, healthy];
      const p = seedProduct();
      const plan = (at: string, where: typeof address) =>
        service.create(customer, { productId: p.id, quantity: 1, frequency: 'WEEKLY', firstDeliveryAt: new Date(at), address: where });
      for (let i = 0; i < 101; i += 1) await plan('2026-07-01T00:00:00Z', address);
      const far = await plan('2026-07-01T12:00:00Z', { ...address, latitude: -7.5, longitude: 108.2 });
      const out = await service.processDue(due);
      expect(out).toEqual({ placed: 1, failed: 0, ok: true });
      expect(orders.rows).toHaveLength(1);
      expect(orders.rows[0].depotId).toBe('depot-healthy');
      expect(subs.rows.find((r) => r.id === far.id)!.nextDeliveryAt.getTime()).toBeGreaterThan(due.getTime());
      // The held ones are untouched: still ACTIVE, still due, nothing failed.
      const held = subs.rows.filter((r) => r.id !== far.id);
      expect(held.every((r) => r.status === 'ACTIVE' && r.nextDeliveryAt.getTime() <= due.getTime())).toBe(true);
    });

    it('skips the cycle: no failure counted, no pause, no text, the date stays, and it delivers once the hold ends', async () => {
      const p = seedProduct();
      const sub = await service.create(customer, {
        productId: p.id,
        quantity: 1,
        frequency: 'WEEKLY',
        firstDeliveryAt: new Date('2026-07-01T00:00:00Z'),
        address,
      });
      const before = subs.rows.find((r) => r.id === sub.id)!.nextDeliveryAt;
      depots.depots = [{ ...homeDepot, onHold: true }];
      for (let i = 0; i < 6; i += 1) {
        expect(await service.processDue(due)).toEqual({ placed: 0, failed: 0, ok: true });
      }
      const held = subs.rows.find((r) => r.id === sub.id)!;
      expect(held.status).toBe('ACTIVE');
      expect(held.nextDeliveryAt).toEqual(before);
      expect(orders.rows).toHaveLength(0);
      expect(notification.calls).toEqual([]);

      depots.depots = [homeDepot];
      expect((await service.processDue(due)).placed).toBe(1);
      expect(orders.rows).toHaveLength(1);
    });
  });

  /*
   * P3-5. A plan made from a saved address follows it: a better pin or a new patokan
   * reaches the next delivery. Never across depots, though — a plan does not change depot
   * behind anyone's back — and anything unreadable delivers to the snapshot as before.
   */
  describe('P3-5 · a plan follows its saved address', () => {
    const due = new Date('2026-07-02T00:00:00Z');
    const plan = async (addressId?: string) => {
      const p = seedProduct();
      return service.create(customer, {
        productId: p.id,
        quantity: 1,
        frequency: 'WEEKLY',
        firstDeliveryAt: new Date('2026-07-01T00:00:00Z'),
        address,
        addressId,
      });
    };

    it('delivers to the edit, and keeps it, when the same depot still serves it', async () => {
      const sub = await plan('a-home');
      expect(sub.addressId).toBe('a-home');
      customers.saved.set('a-home', { ...address, notes: 'Pagar biru', latitude: -6.901 });

      expect((await service.processDue(due)).placed).toBe(1);
      expect(orders.rows[0]).toMatchObject({ notes: 'Pagar biru', latitude: -6.901 });
      expect(subs.rows[0]).toMatchObject({ notes: 'Pagar biru', addressId: 'a-home' });
    });

    it("keeps the snapshot when the edit is another depot's, or has no pin, or is gone", async () => {
      const neighbour = { ...homeDepot, id: 'depot-next', lat: -7.2, serviceRadiusKm: 10 };
      depots.depots = [homeDepot, neighbour];
      const sub = await plan('a-home');
      for (const edit of [
        { ...address, latitude: -7.2 }, // the neighbour's area now
        { ...address, latitude: null, longitude: null }, // pin removed
      ]) {
        customers.saved.set('a-home', edit);
        await service.processDue(due);
        expect(subs.rows.find((r) => r.id === sub.id)).toMatchObject({ latitude: -6.9 });
      }
      customers.saved.clear(); // deleted, or customer-service unreachable
      await service.processDue(due);
      expect(orders.rows.every((o) => o.latitude === -6.9)).toBe(true);
    });

    it('delivers to the snapshot when the saved address cannot be read at all', async () => {
      await plan('a-home');
      // The adapter fails to null rather than throwing; the write is what can still fail.
      customers.saved.set('a-home', { ...address, notes: 'baru' });
      jest.spyOn(subs, 'followAddress').mockRejectedValue(new Error('db down'));
      expect((await service.processDue(due)).placed).toBe(1);
      expect(orders.rows[0]).toMatchObject({ latitude: -6.9, notes: null });
    });

    it('writes nothing when the saved address is exactly the snapshot', async () => {
      await plan('a-home');
      customers.saved.set('a-home', { ...address });
      const write = jest.spyOn(subs, 'followAddress');
      await service.processDue(due);
      expect(write).not.toHaveBeenCalled();
    });

    // Written before pins were required: no depot to move away from, so the pinned edit is
    // what finally makes the plan deliverable.
    it('lets a plan with no pin of its own take a pinned edit', async () => {
      const sub = await plan('a-home');
      const row = subs.rows.find((r) => r.id === sub.id)!;
      row.latitude = null;
      row.longitude = null;
      customers.saved.set('a-home', { ...address, notes: 'Sekarang ada pin' });
      expect((await service.processDue(due)).placed).toBe(1);
      expect(orders.rows[0]).toMatchObject({ latitude: -6.9, notes: 'Sekarang ada pin' });
    });

    // A pin no depot serves any more (its depot was suspended) is the reroute preview's to
    // announce: an edit must not quietly hop the plan to a neighbour.
    it('keeps a plan whose own pin no depot serves, even when the edit is served', async () => {
      const neighbour = { ...homeDepot, id: 'depot-next', lat: -7.2, serviceRadiusKm: 10 };
      depots.depots = [neighbour];
      const sub = await plan('a-home').catch(() => null); // home is gone: create refuses
      expect(sub).toBeNull();
      depots.depots = [homeDepot, neighbour];
      const kept = await plan('a-home');
      depots.depots = [neighbour];
      customers.saved.set('a-home', { ...address, latitude: -7.2 });
      await service.processDue(due);
      expect(subs.rows.find((r) => r.id === kept.id)).toMatchObject({ latitude: -6.9 });
    });

    // The customer moved the plan while the sweep was running: the follow must not undo it,
    // and an automatic follow leaves the failure record alone.
    it('does not write over a move made during the run, nor reset failures', async () => {
      const sub = await plan('a-home');
      const row = subs.rows.find((r) => r.id === sub.id)!;
      row.failureCount = 2;
      customers.saved.set('a-home', { ...address, notes: 'baru' });
      const stale = { ...row };
      row.updatedAt = new Date(row.updatedAt.getTime() + 1); // moved meanwhile
      await expect(
        subs.followAddress(stale.id, 'a-home', stale.updatedAt, { ...address, notes: 'baru' }),
      ).resolves.toBe(false);
      await service.processDue(due);
      expect(row.failureCount).toBe(0); // the delivery landed; the follow itself reset nothing
      expect(row.notes).toBe('baru');
    });

    it('asks nothing for a plan that follows no saved address', async () => {
      const spy = jest.spyOn(customers, 'addressById');
      await plan();
      await service.processDue(due);
      expect(spy).not.toHaveBeenCalled();
    });

    it('a staff-made plan follows the primary address, whose id never becomes the plan id', async () => {
      const p = seedProduct();
      customers.primary = { ...address, id: 'a-primary' };
      const sub = await service.createForCustomer(customer, {
        productId: p.id,
        quantity: 1,
        frequency: 'WEEKLY',
        firstDeliveryAt: new Date('2026-09-01T00:00:00Z'),
      });
      expect(sub.addressId).toBe('a-primary');
      expect(sub.id).not.toBe('a-primary');
    });

    it('a move to a picked address follows it; a move to a typed one follows none', async () => {
      const sub = await plan('a-home');
      await service.changeAddress(customer, sub.id, { ...address, addressLine: 'Jl. Baru 2' }, 'a-office');
      expect(subs.rows[0]!.addressId).toBe('a-office');
      await service.changeAddress(customer, sub.id, { ...address, addressLine: 'Jl. Baru 3' });
      expect(subs.rows[0]!.addressId).toBeNull();
    });
  });

  it('discountRate: quotes the depot ladder the sweep will actually charge', () => {
    // Same config the sweep prices against — the shop cannot quote a different saving.
    expect(service.discountRate(homeDepot.id)).toBe(0.05);
    expect(service.discountRate(null)).toBe(0.05);
  });

  describe('subscriptions.galon flag', () => {
    const input = (productId: string) => ({
      productId,
      quantity: 1,
      frequency: 'WEEKLY' as const,
      firstDeliveryAt: new Date('2026-07-20T00:00:00Z'),
      address,
    });
    const withFlags = (isEnabled: jest.Mock) =>
      new SubscriptionService(
        subs,
        catalog,
        orderService,
        buildTestConfig(),
        notification,
        customers,
        { isEnabled },
      );

    it('refuses a NEW subscription when the flag is OFF', async () => {
      const p = seedProduct();
      const isEnabled = jest.fn().mockResolvedValue(false);
      await expect(withFlags(isEnabled).create(customer, input(p.id))).rejects.toMatchObject({
        code: 'SUBSCRIPTIONS_DISABLED',
      });
      expect(isEnabled).toHaveBeenCalledWith('subscriptions.galon');
      expect(subs.rows).toHaveLength(0);
    });

    it('accepts a subscription when the flag is ON', async () => {
      const p = seedProduct();
      const sub = await withFlags(jest.fn().mockResolvedValue(true)).create(customer, input(p.id));
      expect(sub.status).toBe('ACTIVE');
    });
  });

  it('creates an ACTIVE subscription snapshotting product name/unit', async () => {
    const p = seedProduct();
    const sub = await service.create(customer, {
      productId: p.id,
      quantity: 2,
      frequency: 'WEEKLY',
      firstDeliveryAt: new Date('2026-07-20T00:00:00Z'),
      address,
    });
    expect(sub.status).toBe('ACTIVE');
    expect(sub.productName).toBe(p.name);
    expect(sub.quantity).toBe(2);
  });

  it('DEP-23: the depot (internal) can pause and resume by id, with no customer ownership', async () => {
    // Same state change the customer route makes, minus the ownership check: the caller is
    // depot-service acting on an operator's request and holds the engine id, not a token.
    const p = seedProduct();
    const sub = await service.create(customer, {
      productId: p.id,
      quantity: 1,
      frequency: 'MONTHLY',
      firstDeliveryAt: new Date('2026-07-20T00:00:00Z'),
      address,
    });
    expect((await service.pauseById(sub.id)).status).toBe('PAUSED');
    expect((await service.resumeById(sub.id, new Date())).status).toBe('ACTIVE');
    await expect(service.pauseById('00000000-0000-0000-0000-000000000000')).rejects.toBeInstanceOf(
      SubscriptionNotFoundError,
    );
    await expect(service.resumeById('00000000-0000-0000-0000-000000000000', new Date())).rejects.toBeInstanceOf(
      SubscriptionNotFoundError,
    );
    // A cancelled plan is terminal for the depot too.
    await service.cancel(customer, sub.id);
    await expect(service.pauseById(sub.id)).rejects.toBeInstanceOf(SubscriptionNotActionableError);
    await expect(service.resumeById(sub.id, new Date())).rejects.toBeInstanceOf(
      SubscriptionNotActionableError,
    );
  });

  it('pauses, resumes and cancels; a cancelled sub can no longer be changed', async () => {
    const p = seedProduct();
    const sub = await service.create(customer, {
      productId: p.id,
      quantity: 1,
      frequency: 'MONTHLY',
      firstDeliveryAt: new Date('2026-07-20T00:00:00Z'),
      address,
    });
    expect((await service.pause(customer, sub.id)).status).toBe('PAUSED');
    expect((await service.resume(customer, sub.id, new Date())).status).toBe('ACTIVE');
    expect((await service.cancel(customer, sub.id)).status).toBe('CANCELLED');
    await expect(service.pause(customer, sub.id)).rejects.toBeInstanceOf(
      SubscriptionNotActionableError,
    );
    // resume is equally blocked once cancelled (BR: a cancelled sub is terminal).
    await expect(service.resume(customer, sub.id, new Date())).rejects.toBeInstanceOf(
      SubscriptionNotActionableError,
    );
  });

  // L0 REPRO (D4): pause never touches nextDeliveryAt, so the plan keeps its old due date
  // while it is asleep. Resume after six weeks and the very next sweep places a delivery
  // immediately — the customer paused their water and gets a gallon on the doorstep the
  // moment they come back.
  it('D4 REPRO: resuming after six weeks delivers immediately', async () => {
    const p = seedProduct();
    const sub = await service.create(customer, {
      productId: p.id,
      quantity: 1,
      frequency: 'WEEKLY',
      firstDeliveryAt: new Date('2026-07-01T00:00:00Z'),
      address,
    });
    await service.pause(customer, sub.id);

    const sixWeeksLater = new Date('2026-08-12T00:00:00Z');
    await service.resume(customer, sub.id, sixWeeksLater);

    // The next delivery must be in the FUTURE, not six weeks in the past.
    expect((await service.processDue(sixWeeksLater)).placed).toBe(0);
  });

  // The delivery DAY has to survive the pause too. Stepping the plan's own cadence keeps a
  // Tuesday plan on Tuesdays; adding one interval to the resume moment would move every
  // paused plan to whatever weekday the customer happened to press the button.
  it('keeps the delivery weekday across a pause (D4)', async () => {
    const p = seedProduct();
    const sub = await service.create(customer, {
      productId: p.id,
      quantity: 1,
      frequency: 'WEEKLY',
      firstDeliveryAt: new Date('2026-07-07T00:00:00Z'), // a Tuesday
      address,
    });
    await service.pause(customer, sub.id);

    // Resumed on a Thursday, six weeks on.
    const resumed = await service.resume(customer, sub.id, new Date('2026-08-13T09:00:00Z'));
    expect(resumed.nextDeliveryAt.toISOString()).toBe('2026-08-18T00:00:00.000Z');
    expect(resumed.nextDeliveryAt.getUTCDay()).toBe(2); // still Tuesday
  });

  // Resuming a plan that was never overdue must not push its date out — pausing for an
  // afternoon should not cost the customer a delivery.
  it('leaves a not-yet-due plan alone on resume (D4)', async () => {
    const p = seedProduct();
    const sub = await service.create(customer, {
      productId: p.id,
      quantity: 1,
      frequency: 'WEEKLY',
      firstDeliveryAt: new Date('2026-08-20T00:00:00Z'),
      address,
    });
    await service.pause(customer, sub.id);
    const resumed = await service.resume(customer, sub.id, new Date('2026-08-14T00:00:00Z'));
    expect(resumed.nextDeliveryAt.toISOString()).toBe('2026-08-20T00:00:00.000Z');
  });

  /**
   * D6 · the sweep is the only caller that knows which subscription a delivery belongs to,
   * so it is the only place the link can be recorded. Asserted on the stored row rather
   * than on the call, because a column nothing writes is the same as no column.
   *
   * The link existed before only as the idempotency string `sub:<id>:<iso>` — exposed on no
   * read model, queryable by nobody, and a naming convention D1 would otherwise have to
   * rest a money predicate on.
   */
  it('D6 · stamps the placed order with the subscription that produced it', async () => {
    const p = seedProduct();
    const sub = await service.create(customer, {
      productId: p.id,
      quantity: 1,
      frequency: 'WEEKLY',
      firstDeliveryAt: new Date('2026-07-01T00:00:00Z'),
      address,
    });

    await service.processDue(new Date('2026-07-13T00:00:00Z'));

    expect(orders.rows).toHaveLength(1);
    expect(orders.rows[0].subscriptionId).toBe(sub.id);
  });

  // L0 REPRO (D9): the ORDER_RECEIVED for a scheduled delivery is sent AFTER the order row
  // exists, and the notification port fails open — so a send that never lands leaves the
  // order placed, the customer uninformed, and nothing on the order saying so. The only
  // trace is a warning in a container log nobody reads.
  it('D9 REPRO: a scheduled order records nothing when the customer was never told', async () => {
    const p = seedProduct();
    await service.create(customer, {
      productId: p.id,
      quantity: 1,
      frequency: 'WEEKLY',
      firstDeliveryAt: new Date('2026-07-01T00:00:00Z'),
      address,
    });
    // How the real adapter reports an outage: it fails OPEN and answers `false`. Throwing
    // here would simulate an adapter that does not exist, and would test the sweep's
    // isolation instead of the silence this is about.
    notification.notify = async () => false;

    const out = await service.processDue(new Date('2026-07-02T00:00:00Z'));
    expect(out.placed).toBe(1);

    const placed = orders.rows[0]!;
    expect(orders.notes).toContainEqual(
      expect.objectContaining({
        id: placed.id,
        changedBy: 'order-service',
        note: expect.stringMatching(/tidak diberi tahu/i),
      }),
    );
  });

  // The other half, or "record the silence" becomes "record everything": a delivery whose
  // message DID land must carry no such note, or the note stops meaning anything.
  it('leaves no not-notified note when the message landed (D9)', async () => {
    const p = seedProduct();
    await service.create(customer, {
      productId: p.id,
      quantity: 1,
      frequency: 'WEEKLY',
      firstDeliveryAt: new Date('2026-07-01T00:00:00Z'),
      address,
    });

    expect((await service.processDue(new Date('2026-07-02T00:00:00Z'))).placed).toBe(1);
    expect(notification.calls.map((c) => c.event)).toContain('ORDER_RECEIVED');
    expect(orders.notes).toHaveLength(0);
  });

  /**
   * L0 REPRO (D2, calendar half): the sweep advances from NOW, not from the due date it
   * missed — `advanceDelivery(now, ...)`. So a plan that fails for three days and then
   * succeeds has its delivery day moved permanently: Tuesday becomes Friday and never
   * comes back. Verifikasi D asks for exactly this test.
   */
  it('D2 REPRO: a late delivery must not move the delivery day', async () => {
    const p = seedProduct();
    const sub = await service.create(customer, {
      productId: p.id,
      quantity: 1,
      frequency: 'WEEKLY',
      firstDeliveryAt: new Date('2026-07-07T00:00:00Z'), // a Tuesday
      address,
    });

    // The sweep only gets to it three days late.
    await service.processDue(new Date('2026-07-10T09:00:00Z')); // Friday

    const after = (await service.list(customer)).find((s) => s.id === sub.id)!;
    expect(after.nextDeliveryAt.toISOString()).toBe('2026-07-14T00:00:00.000Z');
    expect(after.nextDeliveryAt.getUTCDay()).toBe(2); // still Tuesday
  });

  /**
   * D2, the failure half. The sweep used to write one warning and move on, so a plan whose
   * product had been pulled was retried on every tick for as long as it existed, and the
   * customer was never told their standing order had stopped arriving.
   */
  describe('D2 · a failing cycle is counted, explained, and eventually stopped', () => {
    const failingPlan = async () => {
      const p = seedProduct();
      const sub = await service.create(customer, {
        productId: p.id,
        quantity: 1,
        frequency: 'WEEKLY',
        firstDeliveryAt: new Date('2026-07-01T00:00:00Z'),
        address,
      });
      // The product is pulled from the catalogue after the plan was made — the exact
      // shape of a subscription that quietly stops being fulfillable.
      catalog.products.delete(p.id);
      return sub;
    };
    const tick = (n: number) => service.processDue(new Date(`2026-07-0${n}T00:00:00Z`));

    it('records the count and the reason, in words', async () => {
      const sub = await failingPlan();
      await tick(2);

      const after = (await service.list(customer)).find((s) => s.id === sub.id)!;
      expect(after.failureCount).toBe(1);
      expect(after.lastFailure).toBeTruthy();
      expect(after.lastFailureAt).not.toBeNull();
      // One blip is not a condition: still ACTIVE, still being tried.
      expect(after.status).toBe('ACTIVE');
    });

    it('pauses the plan and tells the customer once it stops being a blip', async () => {
      const sub = await failingPlan();
      await tick(2);
      await tick(3);
      await tick(4);

      const after = (await service.list(customer)).find((s) => s.id === sub.id)!;
      expect(after.failureCount).toBe(3);
      expect(after.status).toBe('PAUSED');
      expect(notification.calls.map((c) => c.event)).toContain('SUBSCRIPTION_PAUSED');
      // Flow 6a: no path in the caller-token slot (D2 put '/subscriptions' there, where it was
      // dropped); the destination is crm's.
      const paused = notification.calls.find((c) => c.event === 'SUBSCRIPTION_PAUSED')!;
      expect(paused.authorization).toBe('');
      // The customer reads Indonesian, not the product's UUID inside an English sentence.
      expect(paused.vars.reason).toBe('produknya sedang tidak dijual');
    });

    it('a moved plan starts its failure count over', async () => {
      const sub = await failingPlan();
      await tick(2);
      expect((await service.list(customer)).find((s) => s.id === sub.id)!.failureCount).toBe(1);
      await service.changeAddress(customer, sub.id, { ...address, addressLine: 'Jl. Baru 2' });
      expect((await service.list(customer)).find((s) => s.id === sub.id)!.failureCount).toBe(0);
    });

    /**
     * The pause is the durable part; telling the customer is best-effort on top of it. A
     * notification port that throws must not escape here — this code runs INSIDE the
     * sweep's own catch, and an exception thrown from a catch block leaves the loop and
     * takes every remaining subscription in the batch with it.
     */
    it('says "outside the area" when that is why it paused', async () => {
      const sub = await failingPlan();
      catalog.products.set(sub.productId, { id: sub.productId, active: true, basePrice: 20000, name: 'Galon', unit: 'galon' } as never);
      depots.depots = [{ ...depots.depots![0]!, serviceRadiusKm: 0.001, lat: 0, lng: 0 }];
      await tick(2);
      await tick(3);
      await tick(4);
      const paused = notification.calls.find((c) => c.event === 'SUBSCRIPTION_PAUSED')!;
      expect(paused.vars.reason).toBe('alamatnya sekarang di luar area layanan depot kami');
    });

    it('names each cause in Indonesian, with the count from the rule itself', () => {
      expect(pauseReason({ code: 'ORDER_PIN_REQUIRED' })).toBe('alamatnya belum punya pin lokasi');
      expect(pauseReason({ code: 'SUBSCRIPTION_ADDRESS_NOT_ROUTABLE' })).toBe(
        'alamatnya belum punya pin lokasi',
      );
      expect(pauseReason(new Error('ECONNRESET'))).toBe('pengirimannya gagal 3 kali berturut-turut');
      expect(pauseReason(null)).toBe('pengirimannya gagal 3 kali berturut-turut');
    });

    it('does not take the sweep down when the pause itself cannot be written', async () => {
      const sub = await failingPlan();
      await tick(2);
      await tick(3);
      jest.spyOn(subs, 'setStatus').mockRejectedValueOnce(new Error('db down'));
      await expect(tick(4)).resolves.toBeDefined();
      expect((await service.list(customer)).find((s) => s.id === sub.id)!.status).toBe('ACTIVE');
    });

    it('still pauses when telling the customer throws', async () => {
      const sub = await failingPlan();
      notification.notify = async () => {
        throw new Error('crm down');
      };

      await tick(2);
      await tick(3);
      await expect(tick(4)).resolves.toEqual({ placed: 0, failed: 1, ok: false });

      const after = (await service.list(customer)).find((s) => s.id === sub.id)!;
      expect(after.status).toBe('PAUSED');
    });

    // Same reason, one level earlier: if the failure cannot even be RECORDED, the sweep
    // still has to finish the batch.
    it('survives a failure it cannot record', async () => {
      await failingPlan();
      subs.recordFailure = async () => {
        throw new Error('db down');
      };
      await expect(tick(2)).resolves.toEqual({ placed: 0, failed: 1, ok: false });
    });

    // The reason the count is CONSECUTIVE and not cumulative: a plan that failed once and
    // has delivered ever since is not in trouble, and must not be paused a year later by
    // arithmetic nobody remembers.
    it('clears the run as soon as one delivery lands', async () => {
      const p = seedProduct();
      const sub = await service.create(customer, {
        productId: p.id,
        quantity: 1,
        frequency: 'WEEKLY',
        firstDeliveryAt: new Date('2026-07-01T00:00:00Z'),
        address,
      });
      const pulled = catalog.products.get(p.id)!;
      catalog.products.delete(p.id);
      await tick(2);
      expect((await service.list(customer)).find((s) => s.id === sub.id)!.failureCount).toBe(1);

      catalog.products.set(p.id, pulled);
      await tick(3);

      const after = (await service.list(customer)).find((s) => s.id === sub.id)!;
      expect(after.failureCount).toBe(0);
      expect(after.lastFailure).toBeNull();
      expect(after.status).toBe('ACTIVE');
    });
  });

  it('processDue places an order for a due subscription and advances its schedule', async () => {
    const p = seedProduct();
    const sub = await service.create(customer, {
      productId: p.id,
      quantity: 3,
      frequency: 'WEEKLY',
      firstDeliveryAt: new Date('2026-07-01T00:00:00Z'), // already past
      address,
    });

    const now = new Date('2026-07-13T00:00:00Z');
    const result = await service.processDue(now);

    expect(result.placed).toBe(1);
    expect(orders.rows).toHaveLength(1);
    expect(orders.rows[0].customerId).toBe(customer);
    // spec 7b: the routed depot's subscription discount applied (5% by default here).
    // subtotal = 8000 × 3 = 24000 → 1200 off.
    expect(orders.rows[0].discount).toBe(1200);
    // Inverted by D2, and this line was the bug written down as an expectation: "one week
    // past NOW" is exactly what moved the delivery day every time a cycle ran late. The
    // plan was due 1 July; the sweep only reached it on the 13th; the next delivery is the
    // next Tuesday on the plan's own cadence — 15 July — not a week after whenever the
    // sweep happened to run.
    const advanced = (await service.list(customer))[0].nextDeliveryAt;
    expect(advanced.toISOString()).toBe('2026-07-15T00:00:00.000Z');
    expect(advanced.getTime()).toBeGreaterThan(now.getTime());
    // a paused subscription is not swept.
    await service.pause(customer, sub.id);
    expect((await service.processDue(new Date('2026-08-01T00:00:00Z'))).placed).toBe(0);
  });

  /*
   * J7 — a round that failed everything must not read like a round with nothing to do.
   *
   * The sweep catches per subscription so one bad plan cannot take the batch down, and
   * that is why `{ placed: 0 }` was the answer to both "nothing was due" and "every plan
   * threw". `scripts/scheduler/sweep.sh` saw HTTP 200 in both cases and refreshed the
   * heartbeat its container healthcheck reads, so the scheduler reported healthy while no
   * subscription order was being placed at all.
   */
  it('J7 · an idle round and a round that failed everything answer differently', async () => {
    const idle = await service.processDue(new Date('2026-07-13T00:00:00Z'));
    expect(idle).toEqual({ placed: 0, failed: 0, ok: true });

    const p = seedProduct();
    await service.create(customer, {
      productId: p.id,
      quantity: 3,
      frequency: 'WEEKLY',
      firstDeliveryAt: new Date('2026-07-01T00:00:00Z'),
      address,
    });
    jest.spyOn(orders, 'create').mockRejectedValue(new Error('depot-service unreachable'));

    const dead = await service.processDue(new Date('2026-07-13T00:00:00Z'));
    expect(dead).toEqual({ placed: 0, failed: 1, ok: false });
  });

  // The other half of the rule: losing one plan out of two is a working sweep. Reporting
  // that as a dead round would pin the scheduler to unhealthy for as long as the bad plan
  // exists, which hides the next real outage exactly as well as always-green does.
  it('J7 · a round that placed something stays ok even having lost a plan', async () => {
    const p = seedProduct();
    for (const q of [3, 4]) {
      await service.create(customer, {
        productId: p.id,
        quantity: q,
        frequency: 'WEEKLY',
        firstDeliveryAt: new Date('2026-07-01T00:00:00Z'),
        address,
      });
    }
    let calls = 0;
    const real = orders.create.bind(orders);
    jest.spyOn(orders, 'create').mockImplementation(async (...args: Parameters<typeof real>) => {
      calls += 1;
      if (calls === 1) throw new Error('depot-service unreachable');
      return real(...args);
    });

    const result = await service.processDue(new Date('2026-07-13T00:00:00Z'));
    expect(result).toEqual({ placed: 1, failed: 1, ok: true });
  });

  // H-3. The sweep read due rows, placed an order, then advanced the schedule. Two
  // sweeps overlapping — or an ops trigger fired twice — both saw the same row as due
  // and each placed a delivery the customer never ordered.
  it('places one delivery when two sweeps run over the same due subscription', async () => {
    const p = seedProduct();
    await service.create(customer, {
      productId: p.id,
      quantity: 3,
      frequency: 'WEEKLY',
      firstDeliveryAt: new Date('2026-07-01T00:00:00Z'),
      address,
    });

    const now = new Date('2026-07-13T00:00:00Z');
    const [a, b] = await Promise.all([service.processDue(now), service.processDue(now)]);

    expect(orders.rows).toHaveLength(1);
    // Counted by whoever moved the schedule on, so the ops report says one, not two.
    expect(a.placed + b.placed).toBe(1);
  });

  /**
   * The fixture is written straight to the repository now, because D3 refuses to CREATE an
   * unroutable plan through the service. The property is still worth guarding and it did
   * not go away with D3: rows like this exist in production from before the guard, and an
   * address can stop being routable later — a depot removed, a service radius redrawn.
   * What must never happen is the sweep placing a depot-less order or advancing past it.
   */
  it('skips a subscription whose address cannot be routed, leaving its schedule alone', async () => {
    const p = seedProduct();
    const sub = await subs.create({
      customerId: customer,
      productId: p.id,
      productName: p.name,
      unit: p.unit,
      quantity: 3,
      frequency: 'WEEKLY',
      nextDeliveryAt: new Date('2026-07-01T00:00:00Z'),
      ...address,
      latitude: null,
      longitude: null,
    });

    const result = await service.processDue(new Date('2026-07-13T00:00:00Z'));

    // Placing a depot-less order would lose it silently; skipping keeps it due.
    expect(result.placed).toBe(0);
    expect(orders.rows).toHaveLength(0);
    const stillDue = (await service.list(customer)).find((s) => s.id === sub.id)!;
    expect(stillDue.nextDeliveryAt.getTime()).toBe(new Date('2026-07-01T00:00:00Z').getTime());
  });

  /**
   * L0 REPRO (D3): a subscription whose saved address has no map pin can never be routed.
   * `placeScheduled` calls `resolveDepot(address)` with no depot to fall back on, so it
   * throws `PinRequiredError`, the sweep catches it and skips, and the schedule never
   * advances — a plan that is ACTIVE forever, delivers nothing, and says nothing.
   *
   * The customer set it up, sees "Aktif", and waits.
   */
  it('D3 REPRO: an unpinned address creates a subscription that can never deliver', async () => {
    const p = seedProduct();
    const unpinned = { ...address, latitude: null, longitude: null };

    await expect(
      service.create(customer, {
        productId: p.id,
        quantity: 1,
        frequency: 'WEEKLY',
        firstDeliveryAt: new Date('2026-07-01T00:00:00Z'),
        address: unpinned,
      }),
    ).rejects.toBeInstanceOf(SubscriptionAddressNotRoutableError);
  });

  /**
   * D10 · a subscription depot staff set up FOR a customer, on the same engine.
   *
   * The address is the CUSTOMER's own primary one, read here rather than taken from the
   * caller: a depot operator typing an address on somebody else's behalf is how the
   * unroutable plans D3 refuses got created in the first place.
   */
  describe('D10 · createForCustomer', () => {
    const input = {
      productId: '',
      quantity: 2,
      frequency: 'WEEKLY' as const,
      firstDeliveryAt: new Date('2026-09-01T00:00:00Z'),
    };

    it('delivers to the customer own primary address', async () => {
      const p = seedProduct();
      customers.primary = address;

      const sub = await service.createForCustomer(customer, { ...input, productId: p.id });

      expect(sub.customerId).toBe(customer);
      expect(sub.addressLine).toBe(address.addressLine);
      expect(sub.latitude).toBe(address.latitude);
    });

    // No address, no subscription. A standing instruction to send water somewhere cannot
    // be created against a guess, and the error names the missing thing so the operator
    // can ask the customer to add it.
    it('refuses when the customer has no saved address', async () => {
      const p = seedProduct();
      customers.primary = null;

      await expect(
        service.createForCustomer(customer, { ...input, productId: p.id }),
      ).rejects.toBeInstanceOf(SubscriptionCustomerAddressMissingError);
    });

    // Owner decision 2026-11-21: made even when another depot serves the address, and the
    // answer names the depot it belongs to — the one its pin routes to.
    it('makes the plan for another depot\'s address, and names the depot that serves it', async () => {
      const p = seedProduct();
      customers.primary = address;
      // Only depot B serves the address; whoever typed it in, the answer names B.
      depots.depots = [{ ...homeDepot, id: 'depot-b' }];
      const sub = await service.createForCustomer(customer, { ...input, productId: p.id });
      expect(sub).toMatchObject({ customerId: customer, servingDepotId: 'depot-b' });
      expect(subs.rows).toHaveLength(1);
    });

    // D3 composes with it: an address that exists but has no map pin is refused too, by
    // the same guard every customer-made plan goes through.
    it('refuses an address with no map pin, through the D3 guard', async () => {
      const p = seedProduct();
      customers.primary = { ...address, latitude: null, longitude: null };

      await expect(
        service.createForCustomer(customer, { ...input, productId: p.id }),
      ).rejects.toBeInstanceOf(SubscriptionAddressNotRoutableError);
    });
  });

  // Owner, 2026-12-29: a franchise owner's own product is sold at their depot and nowhere else.
  it('starts a plan for a product of one depot only where that depot serves', async () => {
    const p = seedProduct();
    const plan = {
      productId: p.id,
      quantity: 1,
      frequency: 'WEEKLY' as const,
      firstDeliveryAt: new Date('2026-07-20T00:00:00Z'),
      address,
    };
    catalog.soldOnlyAt.set(p.id, randomUUID());
    await expect(service.create(customer, plan)).rejects.toBeInstanceOf(ProductUnavailableError);
    catalog.soldOnlyAt.set(p.id, homeDepot.id);
    await expect(service.create(customer, plan)).resolves.toMatchObject({ productId: p.id });
  });

  it('refuses to subscribe to an inactive/unknown product', async () => {
    const inactive = catalog.seed({ id: randomUUID(), basePrice: 8000, active: false });
    await expect(
      service.create(customer, {
        productId: inactive.id,
        quantity: 1,
        frequency: 'WEEKLY',
        firstDeliveryAt: new Date('2026-07-20T00:00:00Z'),
        address,
      }),
    ).rejects.toBeInstanceOf(ProductUnavailableError);
    await expect(
      service.create(customer, {
        productId: randomUUID(),
        quantity: 1,
        frequency: 'WEEKLY',
        firstDeliveryAt: new Date('2026-07-20T00:00:00Z'),
        address,
      }),
    ).rejects.toBeInstanceOf(ProductUnavailableError);
  });

  it('404s when acting on a subscription the caller does not own', async () => {
    const p = seedProduct();
    const sub = await service.create(customer, {
      productId: p.id,
      quantity: 1,
      frequency: 'MONTHLY',
      firstDeliveryAt: new Date('2026-07-20T00:00:00Z'),
      address,
    });
    await expect(service.pause(randomUUID(), sub.id)).rejects.toBeInstanceOf(
      SubscriptionNotFoundError,
    );
    await expect(service.cancel(customer, randomUUID())).rejects.toBeInstanceOf(
      SubscriptionNotFoundError,
    );
  });

  it('estimates monthly network delivery volume by cadence (18c)', async () => {
    const p = seedProduct();
    const mk = (frequency: 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY') =>
      service.create(customer, {
        productId: p.id,
        quantity: 1,
        frequency,
        firstDeliveryAt: new Date('2026-07-20T00:00:00Z'),
        address,
      });
    await mk('WEEKLY'); // 30/7 ≈ 4.286 deliveries/mo
    await mk('BIWEEKLY'); // 30/14 ≈ 2.143
    await mk('MONTHLY'); // 1

    const summary = await service.networkSummary();
    expect(summary.activeSubscriptions).toBe(3);
    expect(summary.activeSubscribers).toBe(1); // all one customer
    // rounded sum: 4.286 + 2.143 + 1 = 7.43 → 7
    expect(summary.estMonthlyDeliveries).toBe(7);
  });

  it('processDue isolates failures: a placement error skips that sub without advancing it', async () => {
    // Product exists at subscribe time but is later pulled → placeScheduled throws inside the sweep.
    const p = seedProduct();
    const sub = await service.create(customer, {
      productId: p.id,
      quantity: 1,
      frequency: 'WEEKLY',
      firstDeliveryAt: new Date('2026-07-01T00:00:00Z'),
      address,
    });
    catalog.throwOnGet = true; // pricing lookup now fails for this product

    const before = (await service.list(customer))[0].nextDeliveryAt.getTime();
    const result = await service.processDue(new Date('2026-07-13T00:00:00Z'));

    expect(result.placed).toBe(0);
    expect(orders.rows).toHaveLength(0);
    // schedule NOT advanced — the sub stays due for the next sweep.
    expect((await service.list(customer))[0].nextDeliveryAt.getTime()).toBe(before);
    expect(sub.status).toBe('ACTIVE');
  });

  it('logs a non-Error rejection without stopping the sweep', async () => {
    const p = seedProduct();
    await service.create(customer, {
      productId: p.id,
      quantity: 1,
      frequency: 'WEEKLY',
      firstDeliveryAt: new Date('2026-07-01T00:00:00Z'),
      address,
    });
    jest.spyOn(orders, 'create').mockRejectedValue('depot-service unreachable');

    await expect(service.processDue(new Date('2026-07-13T00:00:00Z'))).resolves.toEqual({
      placed: 0,
      failed: 1,
      ok: false,
    });
  });

  /**
   * K1.9. A plan was locked to whichever address was primary when it was made: no picker
   * at signup, no way to change it afterwards, and switching your primary address did not
   * move it. Somebody who moved house could only cancel and start again, losing the
   * schedule.
   */
  describe('changing the delivery address', () => {
    const moved: DeliveryAddressSnapshot = {
      recipientName: 'Budi',
      phone: '081234567890',
      addressLine: 'Jl. Asia Afrika 55',
      city: 'Bandung',
      province: 'Jawa Barat',
      postalCode: '40112',
      latitude: -6.92,
      longitude: 107.61,
      notes: 'pagar hijau',
    };

    const start = async () => {
      const p = seedProduct();
      return service.create(customer, {
        productId: p.id,
        quantity: 1,
        frequency: 'WEEKLY',
        firstDeliveryAt: new Date('2026-07-20T00:00:00Z'),
        address,
      });
    };

    it('moves the plan onto the new address', async () => {
      const sub = await start();

      const out = await service.changeAddress(customer, sub.id, moved);

      expect(out).toMatchObject({
        addressLine: 'Jl. Asia Afrika 55',
        latitude: -6.92,
        longitude: 107.61,
        notes: 'pagar hijau',
      });
    });

    it('leaves the schedule and the status exactly where they were', async () => {
      const sub = await start();

      const out = await service.changeAddress(customer, sub.id, moved);

      expect(out.nextDeliveryAt).toEqual(sub.nextDeliveryAt);
      expect(out.status).toBe(sub.status);
      expect(out.quantity).toBe(sub.quantity);
    });

    it('refuses somebody else plan', async () => {
      const sub = await start();

      await expect(service.changeAddress(randomUUID(), sub.id, moved)).rejects.toBeInstanceOf(
        SubscriptionNotFoundError,
      );
    });

    // Nothing will ever be delivered against a cancelled plan; letting its address change
    // would leave a dead row in the customer's list looking alive.
    it('refuses a cancelled plan', async () => {
      const sub = await start();
      await service.cancel(customer, sub.id);

      await expect(service.changeAddress(customer, sub.id, moved)).rejects.toBeInstanceOf(
        SubscriptionNotActionableError,
      );
    });
  });
});
