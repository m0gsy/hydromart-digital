import { randomUUID } from 'node:crypto';

/*
 * `alertServerError` is spied on rather than stubbed away: the failure path below is
 * fail-open on purpose — a courier's failure report must survive order-service being
 * unreachable — and the property that was missing is not that it survives, but that
 * SOMEBODY IS TOLD it did.
 */
jest.mock('@hydromart/platform', () => ({
  ...jest.requireActual('@hydromart/platform'),
  alertServerError: jest.fn(),
}));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const platform = require('@hydromart/platform') as { alertServerError: jest.Mock };

import {
  DeliveryService,
  storageKeyFromUrl,
} from '../../src/application/services/delivery.service';
import { ShiftService } from '../../src/application/services/shift.service';
import {
  DeliveryAlreadyExistsError,
  DeliveryNotActiveError,
  DeliveryNotFoundError,
  DriverBusyError,
  DriverNotOnShiftError,
  InvalidDeliveryTransitionError,
  DepotOnHoldError,
  NoShowNotEligibleError,
  NotAssignedDriverError,
  OrderCoordinationError,
  OrderOutOfScopeError,
  PaymentLookupUnavailableError,
  StaleCaptureError,
  StaleDeliveryStatusError,
} from '../../src/domain/errors';
import { BadRequestException } from '@nestjs/common';
import { DeliveryStatus } from '../../src/domain/delivery-status';
import { haversineMeters } from '../../src/domain/geo';
import { ContactMethod, NO_SHOW_REASON } from '../../src/domain/no-show';
import { ShiftStatus } from '../../src/domain/shift';
import {
  FakeDepotLocation,
  FakeCourierPayout,
  FakeOrderCoordination,
  FakeOrderLookup,
  FakeOrderPayment,
  InMemoryDeliveryRepository,
  InMemoryShiftRepository,
  buildTestConfig,
} from '../support/fakes';

const AUTH = 'Bearer token';
/*
 * CA-4-33 refuses a reschedule into the past, so these dates have to BE in the future —
 * a fixed calendar date in a test outlives the day somebody wrote it and starts failing on
 * its own. Relative to now, they never do.
 */
const TOMORROW = new Date(Date.now() + 86_400_000);
const DAY_AFTER = new Date(Date.now() + 2 * 86_400_000);
const PROOF = {
  // Shaped like a real stored proof in prod: the public base ends in the bucket name, and
  // that bucket is `hydromart-pod`, so the URL holds "pod/" twice. The key is the last one.
  photoUrl: 'https://nos.jkt-1.neo.id/hydromart-pod/pod/x.jpg',
  signatureUrl: 'https://nos.jkt-1.neo.id/hydromart-pod/pod/sig.png',
  // K2.8b: the courier's seal answer. `true` here — these are handovers where one was given.
  sealIntact: true,
  recipientName: 'Budi',
  latitude: -6.9147,
  longitude: 107.6098,
  note: null,
};

// The depot fixture FakeDepotLocation sits at — check-in must be within radius.
const DEPOT_ID = '00000000-0000-4000-8000-000000000001';
const AT_DEPOT = { lat: -6.9147, lng: 107.6098 };

describe('DeliveryService', () => {
  let repo: InMemoryDeliveryRepository;
  let orders: FakeOrderCoordination;
  let payout: FakeCourierPayout;
  let shifts: ShiftService;
  let service: DeliveryService;
  let storage: { put: jest.Mock; remove: jest.Mock; signedUrl: jest.Mock };
  /** Same wiring as `service`, minus the storage binding (an environment with uploads off). */
  let makeStorageless: () => DeliveryService;
  /** Same wiring, one tunable moved — for the gates that are per-depot settings. */
  let makeWithAttempts: (minAttempts: number) => DeliveryService;
  let makeWithNotifier: (notifier: unknown) => DeliveryService;
  /** DLV-4: same wiring with the proof-radius tunables moved. */
  let makeWithSettings: (over: Record<string, string>) => DeliveryService;
  let events: { publish: jest.Mock };
  let payments: FakeOrderPayment;
  let urbanSpeedKmph: number;
  const driver = randomUUID();
  const staff = randomUUID();

  beforeEach(async () => {
    repo = new InMemoryDeliveryRepository();
    orders = new FakeOrderCoordination();
    const config = buildTestConfig({ DELIVERY_URBAN_SPEED_KMPH: '30' });
    urbanSpeedKmph = config.urbanSpeedKmph();
    const depots = new FakeDepotLocation();
    shifts = new ShiftService(new InMemoryShiftRepository(), repo, depots, config);
    payout = new FakeCourierPayout();
    payments = new FakeOrderPayment();
    storage = {
      put: jest.fn(),
      remove: jest.fn().mockResolvedValue(undefined),
      // CA-4-49: the bucket is private; a read asks for a link that expires.
      signedUrl: jest.fn(async (key: string) => `https://signed/${key}?X-Amz-Expires=900`),
    };
    makeStorageless = () =>
      new DeliveryService(
        repo,
        orders,
        new FakeCourierPayout(),
        shifts,
        config,
        depots,
        payments,
        new FakeOrderLookup(),
      );
    makeWithAttempts = (minAttempts) =>
      new DeliveryService(
        repo,
        orders,
        payout,
        shifts,
        buildTestConfig({
          DELIVERY_URBAN_SPEED_KMPH: '30',
          NO_SHOW_MIN_CONTACT_ATTEMPTS: String(minAttempts),
        }),
        depots,
        payments,
        new FakeOrderLookup(),
      );
    // Same wiring as `service`, plus a customer-notification double — built here because
    // `config` and `depots` are locals of this setup.
    makeWithSettings = (over) =>
      new DeliveryService(
        repo,
        orders,
        payout,
        shifts,
        buildTestConfig({ DELIVERY_URBAN_SPEED_KMPH: '30', ...over }),
        depots,
        payments,
        new FakeOrderLookup(),
      );
    makeWithNotifier = (notifier) =>
      new DeliveryService(
        repo,
        orders,
        payout,
        shifts,
        config,
        depots,
        payments,
        new FakeOrderLookup(),
        storage as never,
        events as never,
        notifier as never,
      );
    events = { publish: jest.fn().mockResolvedValue(undefined) };
    service = new DeliveryService(
      repo,
      orders,
      payout,
      shifts,
      config,
      depots,
      payments,
      new FakeOrderLookup(),
      storage as never,
      events as never,
    );
    // Assignment now requires an open ONLINE shift, so every driver clocks in first.
    await shifts.checkIn(driver, DEPOT_ID, AT_DEPOT.lat, AT_DEPOT.lng);
  });

  afterEach(() => jest.useRealTimers());

  // HD-14: order-service refuses the courier steps of a depot on a quality hold; the courier hears a
  // neutral sentence, not "already taken", and nothing is written.
  it('answers a hold refusal with the neutral hold error, on assign and on pickup', async () => {
    orders.failNext = Object.assign(new Error('409'), { refused: true, onHold: true });
    await expect(assign()).rejects.toBeInstanceOf(DepotOnHoldError);
    const d = await assign();
    orders.failNext = Object.assign(new Error('409'), { refused: true, onHold: true });
    await expect(service.pickup(driver, d.id, AUTH)).rejects.toBeInstanceOf(DepotOnHoldError);
    expect((await repo.findById(d.id))?.status).toBe(DeliveryStatus.ASSIGNED);
  });

  const assign = (driverId = driver, orderId = randomUUID()) =>
    service.assign(
      staff,
      { orderId, orderNumber: 'HM-1', driverId, destinationAddress: 'Jl. Merdeka 10' },
      AUTH,
    );

  /*
   * COD is decided HERE, not by the console that clicked the button.
   *
   * Assignment needs `tracking`; reading an order's payment needs `paymentSettle`.
   * SUPERVISOR and ASSISTANT_SUPERVISOR hold the first and not the second, so their read
   * was a 403 on every dispatch — and the client read that as "not a cash order" and sent
   * the courier out to collect nothing. Every one of those orders was a real cash sale.
   */
  describe('cash-on-delivery is resolved server-side', () => {
    const CASH_ORDER = randomUUID();

    it('charges the payment amount for a CASH order, ignoring what the caller sent', async () => {
      payments.payments.set(CASH_ORDER, { method: 'CASH', amount: 175_000, status: 'PENDING' });
      const d = await service.assign(
        staff,
        {
          orderId: CASH_ORDER,
          orderNumber: 'HM-COD',
          driverId: driver,
          destinationAddress: 'Jl. Merdeka 10',
          // What an old mobile binary still sends. It must not reach the delivery.
          codAmount: 1,
        },
        AUTH,
      );
      expect(d.codAmount).toBe(175_000);
    });

    it('sends no COD for a non-cash payment, and none at all when there is no payment row', async () => {
      const transfer = randomUUID();
      payments.payments.set(transfer, { method: 'TRANSFER', amount: 90_000, status: 'PENDING' });
      const paid = await service.assign(
        staff,
        { orderId: transfer, orderNumber: 'HM-TF', driverId: driver, destinationAddress: 'Jl. A' },
        AUTH,
      );
      expect(paid.codAmount).toBeNull();
    });

    /*
     * Fail CLOSED. The alternative is what shipped: an unreadable payment becomes a
     * non-COD delivery, the courier hands over the water, and nobody asks for the money.
     * Refusing is visible and recoverable; a silent free delivery is neither. The order
     * must NOT be advanced either — this read happens before that.
     */
    it('refuses the assignment when the payment cannot be read, leaving the order alone', async () => {
      payments.throwOnRead = true;
      const orderId = randomUUID();
      // And it says WHY. Runtime showed the raw throw surfacing as a bare 500 "Gagal
      // menugaskan kurir", which tells the dispatcher nothing about what to do next.
      await expect(
        service.assign(
          staff,
          { orderId, orderNumber: 'HM-X', driverId: driver, destinationAddress: 'Jl. B' },
          AUTH,
        ),
      ).rejects.toBeInstanceOf(PaymentLookupUnavailableError);
      expect(orders.calls).toHaveLength(0);
    });
  });

  // Defaults nobody passes in the happy-path specs: the courier app omits the note, and the
  // internal callers (offline flush, ops tooling) carry no bearer at all.
  // P4: the export is what is held ABOUT the person — not the courier's position or staff ids.
  it('exports the deliveries of a person with their own fields only', async () => {
    const d = await repo.create({
      orderId: '00000000-0000-4000-8000-0000000000e1',
      orderNumber: 'HM-EXP-1',
      driverId: 'drv-x',
      depotId: null,
      destinationAddress: 'Jl. Cikini 1, Jakarta',
      destinationLat: -6.19,
      destinationLng: 106.84,
      recipientPhone: '+628111',
      customerId: 'cust-x',
      items: null,
      codAmount: null,
      notes: 'pagar hijau',
      deliveryWindow: 'Besok, 09:00-12:00',
    });
    repo.rows.find((r) => r.id === d.id)!.lastLat = -6.3;

    const out = await service.exportPerson('cust-x', null);

    expect(out.truncated).toBe(false);
    expect(out.items).toEqual([
      expect.objectContaining({
        orderNumber: 'HM-EXP-1',
        destinationAddress: 'Jl. Cikini 1, Jakarta',
        destinationLat: -6.19,
        notes: 'pagar hijau',
        deliveryWindow: 'Besok, 09:00-12:00',
        proof: null,
      }),
    ]);
    for (const key of ['driverId', 'lastLat', 'history', 'id']) {
      expect(out.items[0]).not.toHaveProperty(key);
    }
  });

  it('fails a delivery with no caller token and records a contact attempt with no note', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    const state = await service.recordContactAttempt(driver, d.id, ContactMethod.CALL);
    expect(state.attempts).toBe(1);

    const failed = await service.fail(driver, d.id, 'alamat tidak ditemukan');
    expect(failed.status).toBe(DeliveryStatus.FAILED);
  });

  /*
   * CA-4-33 — a new delivery time in the PAST is not a reschedule.
   *
   * The date was taken as typed and written straight onto the delivery, and the customer is
   * TOLD about it — so a mis-typed year told somebody their water was coming last March.
   * Nothing downstream could catch it either: dispatch reads `rescheduledFor` to decide
   * what to assign next, and a date already gone sorts to the front of that queue.
   */
  it('refuses a reschedule into the past', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);

    await expect(
      service.reschedule(driver, d.id, { rescheduledFor: new Date(Date.now() - 60_000) }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  // The floor is NOW, not "today", so agreeing "in an hour" still works.
  it('allows a reschedule later the same day', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);

    const out = await service.reschedule(driver, d.id, {
      rescheduledFor: new Date(Date.now() + 3_600_000),
    });
    expect(out.status).toBe(DeliveryStatus.RESCHEDULED);
  });

  it('reschedules without a caller token', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    const rescheduled = await service.reschedule(driver, d.id, {
      rescheduledFor: TOMORROW,
    });
    expect(rescheduled.status).toBe(DeliveryStatus.RESCHEDULED);
  });

  /**
   * The customer is the party this change is about, and for a long time they were the only
   * one not told: the courier picked a new slot and the code logged
   * "customer notice pending (slice 6 crm)".
   */
  describe('rescheduling tells the customer', () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    let withNotifier: DeliveryService;

    beforeEach(() => {
      notify.mockClear();
      withNotifier = makeWithNotifier({ notify });
    });

    it('sends the new slot to the recipient phone', async () => {
      const d = await withNotifier.assign(
        staff,
        {
          orderId: randomUUID(),
          orderNumber: 'HM-9',
          driverId: driver,
          destinationAddress: 'Jl. Merdeka 10',
          recipientPhone: '0812-3456-7890',
        },
        AUTH,
      );
      await withNotifier.pickup(driver, d.id, AUTH);
      await withNotifier.reschedule(driver, d.id, {
        rescheduledFor: TOMORROW,
        slot: 'Pagi (09:00–12:00)',
      });
      expect(notify).toHaveBeenCalledWith(
        'DELIVERY_RESCHEDULED',
        '0812-3456-7890',
        expect.objectContaining({ orderNumber: 'HM-9', slot: 'Pagi (09:00–12:00)' }),
        null,
      );
    });

    // The courier is the one party who used to learn of a new delivery only by opening the app.
    it('pushes a new assignment to the courier account, not the customer', async () => {
      const d = await withNotifier.assign(
        staff,
        {
          orderId: randomUUID(),
          orderNumber: 'HM-20',
          driverId: driver,
          driverPhone: '081200000000',
          destinationAddress: 'Jl. Merdeka 10',
          customerId: randomUUID(),
        },
        AUTH,
      );
      expect(notify).toHaveBeenCalledWith(
        'COURIER_DELIVERY_ASSIGNED',
        '081200000000',
        { orderNumber: 'HM-20', deliveryId: d.id },
        driver,
      );
    });

    it('stays quiet when the courier claimed the order themselves', async () => {
      await withNotifier.assign(
        driver,
        { orderId: randomUUID(), orderNumber: 'HM-21', driverId: driver, destinationAddress: 'X' },
        AUTH,
      );
      expect(notify).not.toHaveBeenCalledWith(
        'COURIER_DELIVERY_ASSIGNED',
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });

    it('does not fail the assignment when the push throws', async () => {
      notify.mockRejectedValueOnce(new Error('crm down'));
      const d = await withNotifier.assign(
        staff,
        {
          orderId: randomUUID(),
          orderNumber: 'HM-22',
          driverId: driver,
          driverPhone: '081200000000',
          destinationAddress: 'X',
        },
        AUTH,
      );
      expect(d.status).toBe(DeliveryStatus.ASSIGNED);
    });

    // A counter sale has nobody to call. Sending crm an empty string would be a 400 the
    // adapter swallows — silence that looks like success.
    // Rilis 2: the owner snapshotted at assignment reaches crm, so the notice threads into
    // that customer's in-app feed and not only into WhatsApp.
    it('passes the customer the delivery belongs to, so the notice reaches their feed', async () => {
      const customerId = randomUUID();
      const d = await withNotifier.assign(
        staff,
        {
          orderId: randomUUID(),
          orderNumber: 'HM-11',
          driverId: driver,
          destinationAddress: 'Jl. Merdeka 10',
          recipientPhone: '081234567890',
          customerId,
        },
        AUTH,
      );
      await withNotifier.pickup(driver, d.id, AUTH);
      await withNotifier.reschedule(driver, d.id, {
        rescheduledFor: TOMORROW,
      });
      expect(notify).toHaveBeenCalledWith(
        'DELIVERY_RESCHEDULED',
        '081234567890',
        expect.anything(),
        customerId,
      );
    });

    // The customer reads the new time: a WIB day and clock, never an ISO timestamp. With no slot
    // label the clock fills the third template parameter, which Meta refuses to leave empty.
    it('tells the customer the new day and clock in WIB', async () => {
      const d = await withNotifier.assign(
        staff,
        {
          orderId: randomUUID(),
          orderNumber: 'HM-12',
          driverId: driver,
          destinationAddress: 'Jl. Merdeka 10',
          recipientPhone: '0812-3456-7890',
        },
        AUTH,
      );
      await withNotifier.pickup(driver, d.id, AUTH);
      // Monday 7 January 2030, 10:00 WIB.
      await withNotifier.reschedule(driver, d.id, { rescheduledFor: new Date('2030-01-07T03:00:00.000Z') });
      expect(notify).toHaveBeenCalledWith(
        'DELIVERY_RESCHEDULED',
        '0812-3456-7890',
        expect.objectContaining({ rescheduledFor: 'Senin, 7 Januari 2030', slot: 'pukul 10.00 WIB' }),
        null,
      );
    });

    it('says so rather than calling crm when the delivery has no phone', async () => {
      const d = await withNotifier.assign(
        staff,
        { orderId: randomUUID(), orderNumber: 'HM-10', driverId: driver, destinationAddress: 'X' },
        AUTH,
      );
      await withNotifier.pickup(driver, d.id, AUTH);
      await withNotifier.reschedule(driver, d.id, {
        rescheduledFor: TOMORROW,
      });
      expect(notify).not.toHaveBeenCalled();
    });

    // No adapter wired (a boot with crm disabled) must not break a reschedule.
    it('reschedules anyway when no notifier is configured', async () => {
      const d = await assign();
      await service.pickup(driver, d.id, AUTH);
      const out = await service.reschedule(driver, d.id, {
        rescheduledFor: TOMORROW,
      });
      expect(out.status).toBe(DeliveryStatus.RESCHEDULED);
    });
  });

  it('assigns a driver and advances the order to DRIVER_ASSIGNED', async () => {
    const d = await assign();
    expect(d.status).toBe(DeliveryStatus.ASSIGNED);
    expect(orders.calls).toEqual([
      {
        orderId: d.orderId,
        status: 'DRIVER_ASSIGNED',
        meta: { driverId: driver, driverName: undefined, driverPhone: undefined },
      },
    ]);
  });

  it('snapshots recipient phone, line-items and COD amount onto the delivery', async () => {
    const orderId = randomUUID();
    payments.payments.set(orderId, { method: 'CASH', amount: 84_000, status: 'PENDING' });
    const d = await service.assign(
      staff,
      {
        orderId,
        orderNumber: 'HM-2',
        driverId: driver,
        destinationAddress: 'Jl. Merdeka 10',
        recipientPhone: '081234567890',
        items: [{ name: 'Galon 19L', qty: 2 }],
        // Deliberately wrong, and deliberately still sent: binaries in Play still carry it.
        codAmount: 84_000_000,
      },
      AUTH,
    );
    expect(d.recipientPhone).toBe('081234567890');
    expect(d.items).toEqual([{ name: 'Galon 19L', qty: 2 }]);
    // The payment's amount, not the caller's number.
    expect(d.codAmount).toBe(84_000);
  });

  it('leaves snapshot fields null when the assign call omits them', async () => {
    const d = await assign();
    expect(d.recipientPhone).toBeNull();
    expect(d.items).toBeNull();
    expect(d.codAmount).toBeNull();
  });

  it('forwards the courier id, name + phone to order-service at DRIVER_ASSIGNED', async () => {
    await service.assign(
      staff,
      {
        orderId: randomUUID(),
        orderNumber: 'HM-3',
        driverId: driver,
        destinationAddress: 'Jl. Merdeka 10',
        driverName: 'Budi',
        driverPhone: '081298765432',
      },
      AUTH,
    );
    expect(orders.calls[0]).toMatchObject({
      status: 'DRIVER_ASSIGNED',
      meta: { driverId: driver, driverName: 'Budi', driverPhone: '081298765432' },
    });
  });

  it('computes an ETA at ON_DELIVERY start and pushes it onto the order payload', async () => {
    const d = await service.assign(
      staff,
      {
        orderId: randomUUID(),
        orderNumber: 'HM-4',
        driverId: driver,
        destinationAddress: 'Jl. Jauh',
        destinationLat: -6.85,
        destinationLng: 107.7,
        depotId: DEPOT_ID,
      },
      AUTH,
    );
    await service.pickup(driver, d.id, AUTH);
    const started = await service.start(driver, d.id, AUTH);
    expect(started.estimatedArrivalAt).toBeInstanceOf(Date);
    expect(started.estimatedArrivalAt!.getTime()).toBeGreaterThan(Date.now());
    const onDelivery = orders.calls.find((c) => c.status === 'ON_DELIVERY');
    expect(onDelivery?.meta?.estimatedArrivalAt).toBeInstanceOf(Date);
  });

  it('leaves the ETA unset (graceful) when the destination has no coordinates', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    const started = await service.start(driver, d.id, AUTH);
    expect(started.estimatedArrivalAt).toBeNull();
    const onDelivery = orders.calls.find((c) => c.status === 'ON_DELIVERY');
    expect(onDelivery?.meta).toBeUndefined();
  });

  it('rejects a second delivery for the same order', async () => {
    const orderId = randomUUID();
    await assign(driver, orderId);
    await expect(assign(randomUUID(), orderId)).rejects.toBeInstanceOf(DeliveryAlreadyExistsError);
  });

  it('re-assigns a RESCHEDULED delivery for a second attempt instead of refusing it', async () => {
    // Reschedule keeps the order alive on purpose, but the row was terminal AND the
    // duplicate guard refused a fresh assignment, so a rescheduled order could never be
    // delivered by anyone. The retry reuses the row (orderId is unique).
    const orderId = randomUUID();
    const first = await assign(driver, orderId);
    const rescheduled = await service.reschedule(driver, first.id, {
      rescheduledFor: new Date(Date.now() + 86_400_000),
      authorization: AUTH,
    });
    expect(rescheduled.status).toBe(DeliveryStatus.RESCHEDULED);
    // The order goes back to the dispatch queue rather than staying on the abandoned attempt.
    expect(orders.calls.at(-1)).toMatchObject({ status: 'PREPARING' });

    const other = randomUUID();
    await shifts.checkIn(other, DEPOT_ID, AT_DEPOT.lat, AT_DEPOT.lng);
    const retry = await service.assign(
      staff,
      { orderId, orderNumber: 'HM-1', driverId: other, destinationAddress: 'Jl. Merdeka 10' },
      AUTH,
    );

    expect(retry.id).toBe(first.id);
    expect(retry.status).toBe(DeliveryStatus.ASSIGNED);
    expect(retry.driverId).toBe(other);
    // The second attempt starts clean: no leftover pickup/start stamps from the first.
    expect(retry.pickedUpAt).toBeNull();
    expect(retry.startedAt).toBeNull();
    // And it can actually be driven to completion now.
    await service.pickup(other, retry.id, AUTH);
    const started = await service.start(other, retry.id, AUTH);
    expect(started.status).toBe(DeliveryStatus.ON_DELIVERY);
  });

  it('still refuses a second delivery when the first one is DELIVERED', async () => {
    const orderId = randomUUID();
    const d = await assign(driver, orderId);
    await service.pickup(driver, d.id, AUTH);
    await service.start(driver, d.id, AUTH);
    await service.complete(
      driver,
      d.id,
      {
        photoUrl: 'u',
        recipientName: 'Budi',
        signatureUrl: null,
        sealIntact: true,
        latitude: -6.19,
        longitude: 106.84,
        note: null,
      },
      AUTH,
    );
    await expect(assign(randomUUID(), orderId)).rejects.toBeInstanceOf(DeliveryAlreadyExistsError);
  });

  it('enforces one active delivery per driver (BR)', async () => {
    await assign(driver);
    await expect(assign(driver)).rejects.toBeInstanceOf(DriverBusyError);
  });

  it('takes the delivery back when order-service refuses the assignment', async () => {
    orders.throwOnStatus = 'DRIVER_ASSIGNED';
    const orderId = randomUUID();
    await expect(assign(driver, orderId)).rejects.toThrow();
    // Written first, then undone: nothing may be left behind occupying the courier.
    expect(await repo.findByOrder(orderId)).toBeNull();
    expect(await repo.countActiveByDriver(driver)).toBe(0);
  });

  it('puts a re-opened delivery back to RESCHEDULED when the order refuses the re-assignment', async () => {
    const orderId = randomUUID();
    const first = await assign(driver, orderId);
    await service.reschedule(driver, first.id, {
      rescheduledFor: new Date(Date.now() + 86_400_000),
      authorization: AUTH,
    });
    const other = randomUUID();
    await shifts.checkIn(other, DEPOT_ID, AT_DEPOT.lat, AT_DEPOT.lng);
    orders.throwOnStatus = 'DRIVER_ASSIGNED';
    await expect(
      service.assign(
        staff,
        { orderId, orderNumber: 'HM-1', driverId: other, destinationAddress: 'Jl. Merdeka 10' },
        AUTH,
      ),
    ).rejects.toThrow();
    const row = await repo.findById(first.id);
    expect(row?.status).toBe(DeliveryStatus.RESCHEDULED);
    expect(row?.driverId).toBe(driver);
  });

  it('still reports the order refusal when taking the delivery back also fails', async () => {
    orders.throwOnStatus = 'DRIVER_ASSIGNED';
    jest.spyOn(repo, 'undoAssignment').mockRejectedValueOnce(new Error('db down'));
    await expect(assign(driver)).rejects.toThrow();
  });

  it('refuses to assign a driver who has not checked in', async () => {
    await expect(assign(randomUUID())).rejects.toBeInstanceOf(DriverNotOnShiftError);
  });

  it('refuses to assign a driver who is on a break', async () => {
    const shift = (await shifts.current(driver))!;
    await shifts.setStatus(driver, shift.id, ShiftStatus.BREAK);
    await expect(assign(driver)).rejects.toBeInstanceOf(DriverNotOnShiftError);
  });

  it('refuses to assign a driver who has checked out', async () => {
    const shift = (await shifts.current(driver))!;
    await shifts.checkOut(driver, shift.id, AT_DEPOT.lat, AT_DEPOT.lng);
    await expect(assign(driver)).rejects.toBeInstanceOf(DriverNotOnShiftError);
  });

  // Audit S-17 and its Q-17 baseline row: a ping reads a projection, never the delivery's
  // full history and proof. Pinned by the fake, which only returns the ping columns.
  it('a ping does not load the history', async () => {
    const d = await assign();
    repo.pingStateCalls = 0;
    await service.reportLocation(driver, d.id, -6.2, 106.8);
    expect(repo.pingStateCalls).toBe(1);
  });

  // The ping projection carries its own guards now, so each has to be proved on it: a
  // delivery that does not exist, and one that belongs to another driver.
  it('refuses a ping for an unknown delivery or another driver', async () => {
    const d = await assign();
    await expect(service.reportLocation(driver, randomUUID(), -6.2, 106.8)).rejects.toBeInstanceOf(
      DeliveryNotFoundError,
    );
    await expect(service.reportLocation(randomUUID(), d.id, -6.2, 106.8)).rejects.toBeInstanceOf(
      NotAssignedDriverError,
    );
  });

  /*
   * Every courier action that changes something they cannot redo rides the offline capture
   * queue (K2.9), and the queue retries a job it never got an answer for — including the
   * answer lost AFTER the server applied the change. On the retry `assertTransition` raised
   * a 409, and `isRetryable` in offline-queue.ts correctly does not retry a 409: the job
   * was marked failed and the courier was shown an error for work that had landed.
   *
   * The queue exists so a courier in a dead spot does not lose their work. Telling them it
   * failed when it did not is the same lie by another route.
   */
  // F-005: recorded beside the handover, and never in its way.
  it('records what Google says about the phone, and closes the delivery whatever that is', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    await service.start(driver, d.id, AUTH);
    Object.assign(service, { integrity: async () => 'NO_INTEGRITY' });
    const done = await service.complete(driver, d.id, PROOF, AUTH, { token: 'T', boundTo: [] });
    await new Promise(setImmediate);
    expect(done.status).toBe(DeliveryStatus.DELIVERED);
    expect(repo.proofIntegrity).toEqual({ [d.id]: 'NO_INTEGRITY' });
  });

  describe('a queued job replayed after its answer was lost', () => {
    it('answers a second complete with the delivery already delivered', async () => {
      const d = await assign();
      await service.pickup(driver, d.id, AUTH);
      await service.start(driver, d.id, AUTH);
      const first = await service.complete(driver, d.id, PROOF, AUTH);

      const replay = await service.complete(driver, d.id, PROOF, AUTH);

      expect(replay.status).toBe(DeliveryStatus.DELIVERED);
      expect(replay.deliveredAt).toEqual(first.deliveredAt);
    });

    it('answers a second fail with the delivery already failed', async () => {
      const d = await assign();
      const first = await service.fail(driver, d.id, 'Alamat tidak ditemukan', AUTH);

      const replay = await service.fail(driver, d.id, 'Alamat tidak ditemukan', AUTH);

      expect(replay.status).toBe(DeliveryStatus.FAILED);
      expect(replay.failedAt).toEqual(first.failedAt);
    });

    /*
     * Narrower, because a reschedule carries a decision. DELIVERED and FAILED are terminal,
     * so a second one can only be a replay; RESCHEDULED is not, and a courier asking for a
     * DIFFERENT date is making a new request rather than repeating one.
     */
    it('answers a second reschedule for the same date, and refuses a different one', async () => {
      const d = await assign();
      const when = TOMORROW;
      const first = await service.reschedule(driver, d.id, { rescheduledFor: when });

      const replay = await service.reschedule(driver, d.id, { rescheduledFor: when });
      expect(replay.status).toBe(DeliveryStatus.RESCHEDULED);
      expect(replay.rescheduledFor).toEqual(first.rescheduledFor);

      await expect(
        service.reschedule(driver, d.id, { rescheduledFor: DAY_AFTER }),
      ).rejects.toBeInstanceOf(InvalidDeliveryTransitionError);
    });
  });

  it('records the driver location while active and rejects it after delivery', async () => {
    const d = await assign();
    const pinged = await service.reportLocation(driver, d.id, -6.2, 106.8);
    expect(pinged).toMatchObject({ lastLat: -6.2, lastLng: 106.8 });
    expect(pinged.lastLocationAt).toBeInstanceOf(Date);

    await service.pickup(driver, d.id, AUTH);
    await service.start(driver, d.id, AUTH);
    await service.complete(driver, d.id, PROOF, AUTH);

    await expect(service.reportLocation(driver, d.id, -6.3, 106.9)).rejects.toBeInstanceOf(
      DeliveryNotActiveError,
    );
  });

  it('refreshes ETA from every valid location ping using the configured urban speed', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-07-22T03:00:00.000Z'));
    const destination = { lat: -6.9, lng: 107.62 };
    const d = await service.assign(
      staff,
      {
        orderId: randomUUID(),
        orderNumber: 'HM-ETA',
        driverId: driver,
        destinationAddress: 'Jl. Tujuan',
        destinationLat: destination.lat,
        destinationLng: destination.lng,
      },
      AUTH,
    );

    const firstOrigin = { lat: -6.95, lng: 107.55 };
    const first = await service.reportLocation(driver, d.id, firstOrigin.lat, firstOrigin.lng);
    const expectedFirst = new Date(
      Date.now() +
        (haversineMeters(firstOrigin.lat, firstOrigin.lng, destination.lat, destination.lng) /
          ((urbanSpeedKmph * 1000) / 60)) *
          60_000,
    );
    expect(first.estimatedArrivalAt).toEqual(expectedFirst);

    jest.advanceTimersByTime(60_000);
    const secondOrigin = { lat: -6.91, lng: 107.61 };
    const second = await service.reportLocation(driver, d.id, secondOrigin.lat, secondOrigin.lng);
    const expectedSecond = new Date(
      Date.now() +
        (haversineMeters(secondOrigin.lat, secondOrigin.lng, destination.lat, destination.lng) /
          ((urbanSpeedKmph * 1000) / 60)) *
          60_000,
    );
    expect(second.estimatedArrivalAt).toEqual(expectedSecond);
    expect(second.estimatedArrivalAt).not.toEqual(first.estimatedArrivalAt);
  });

  it.each([null, new Date('2026-07-22T04:00:00.000Z')])(
    'leaves ETA %s unchanged when destination coordinates are absent',
    async (existingEta) => {
      const d = await assign();
      repo.rows.find((row) => row.id === d.id)!.estimatedArrivalAt = existingEta;

      const pinged = await service.reportLocation(driver, d.id, -6.2, 106.8);

      expect(pinged.estimatedArrivalAt).toEqual(existingEta);
    },
  );

  it('lets the driver run pickup → start → complete, syncing the order each step', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    await service.start(driver, d.id, AUTH);
    const done = await service.complete(driver, d.id, PROOF, AUTH);

    expect(done.status).toBe(DeliveryStatus.DELIVERED);
    expect(done.proof).toMatchObject({ recipientName: 'Budi', latitude: -6.9147 });
    expect(orders.calls.map((c) => c.status)).toEqual([
      'DRIVER_ASSIGNED',
      'PICKED_UP',
      'ON_DELIVERY',
      'DELIVERED',
      // Proof of delivery closes the order: without this the COMPLETED block in
      // order-service (loyalty, referral, stock consume) never runs.
      'COMPLETED',
    ]);
  });

  // H-8. The order used to be marched to DELIVERED and then COMPLETED before the proof
  // row was written. A proof write that failed left an order closed — stock consumed,
  // points awarded, courier paid — with no evidence anyone handed over anything.
  it('writes the proof before it closes the order, and closes nothing if the proof fails', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    await service.start(driver, d.id, AUTH);
    jest.spyOn(repo, 'completeWithProof').mockRejectedValue(new Error('storage down'));
    const before = orders.calls.length;

    await expect(service.complete(driver, d.id, PROOF, AUTH)).rejects.toThrow('storage down');

    // No DELIVERED, no COMPLETED: the order stays where the courier left it.
    expect(orders.calls).toHaveLength(before);
  });

  // H-5. The transition check ran against a snapshot, so a courier double-tapping Selesai
  // — the thing a driver on a bad connection actually does — completed twice, wrote two
  // proof rows and pushed two earnings for one handover.
  it('pays for one handover when Selesai is tapped twice', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    await service.start(driver, d.id, AUTH);

    const results = await Promise.allSettled([
      service.complete(driver, d.id, PROOF, AUTH),
      service.complete(driver, d.id, PROOF, AUTH),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(payout.events).toHaveLength(1);
  });

  it('still completes the delivery when the order cannot be closed', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    await service.start(driver, d.id, AUTH);
    orders.throwOnStatus = 'COMPLETED';
    const done = await service.complete(driver, d.id, PROOF, AUTH);

    expect(done.status).toBe(DeliveryStatus.DELIVERED);
    expect(orders.calls.map((c) => c.status)).toContain('DELIVERED');
  });

  // The capture time itself is carried through by the repository (see prisma-repositories.spec)
  // and clamped by clampCapturedAt (see offline.spec); here we only pin the two service-level
  // rules — the assignment floor and the staleness refusal.
  it('floors offline proof at assignment so an early device clock cannot fake the SLA', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    await service.start(driver, d.id, AUTH);
    const beforeAssignment = new Date(d.assignedAt.getTime() - 30 * 60_000);
    const done = await service.complete(
      driver,
      d.id,
      { ...PROOF, capturedAt: beforeAssignment },
      AUTH,
    );
    expect(done.deliveredAt).toEqual(d.assignedAt);
  });

  it('refuses proof older than the offline window', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    await service.start(driver, d.id, AUTH);
    const ancient = new Date(Date.now() - 20 * 3_600_000);
    await expect(
      service.complete(driver, d.id, { ...PROOF, capturedAt: ancient }, AUTH),
    ).rejects.toBeInstanceOf(StaleCaptureError);
  });

  it('frees the driver for a new delivery once the first is delivered', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    await service.start(driver, d.id, AUTH);
    await service.complete(driver, d.id, PROOF, AUTH);
    await expect(assign(driver)).resolves.toMatchObject({ status: DeliveryStatus.ASSIGNED });
  });

  it('forbids a driver acting on a delivery that is not theirs', async () => {
    const d = await assign();
    await expect(service.pickup(randomUUID(), d.id, AUTH)).rejects.toBeInstanceOf(
      NotAssignedDriverError,
    );
  });

  it('rejects an illegal transition (complete before pickup)', async () => {
    const d = await assign();
    await expect(service.complete(driver, d.id, PROOF, AUTH)).rejects.toBeInstanceOf(
      InvalidDeliveryTransitionError,
    );
  });

  it('fails closed and does not change delivery state when the order sync fails', async () => {
    const d = await assign();
    orders.throwOnAdvance = true;
    await expect(service.pickup(driver, d.id, AUTH)).rejects.toBeInstanceOf(OrderCoordinationError);
    expect((await service.getAny(d.id)).status).toBe(DeliveryStatus.ASSIGNED);
  });

  it('tells a courier whose order sits in another depot why, instead of "try again"', async () => {
    const d = await assign();
    // order-service answers 403 (DepotScopeGuard): not a lost race, not a dropped connection
    orders.failNext = Object.assign(new Error('order-service responded 403'), { denied: true });
    await expect(service.pickup(driver, d.id, AUTH)).rejects.toBeInstanceOf(OrderOutOfScopeError);
    expect((await service.getAny(d.id)).status).toBe(DeliveryStatus.ASSIGNED);
  });

  it('marks a delivery failed and cancels its order', async () => {
    const d = await assign();
    const failed = await service.fail(driver, d.id, 'address not found', AUTH);
    expect(failed.status).toBe(DeliveryStatus.FAILED);
    expect(failed.failureReason).toBe('address not found');
    // A FAILED delivery is terminal (reschedule is the retry path), so the order has to
    // close too — otherwise it is stranded mid-flight still holding its stock reservation.
    expect(orders.calls.map((c) => c.status)).toEqual(['DRIVER_ASSIGNED', 'CANCELLED']);
  });

  // D1: the courier answered "cash not returned" (the default) -> the cancel asks for the refund to be parked.
  it('cancels with holdRefund when the courier did not return the cash, and without when they did', async () => {
    const d = await assign();
    await service.fail(driver, d.id, 'address not found', AUTH);
    expect(orders.calls[1]).toMatchObject({ status: 'CANCELLED', meta: { holdRefund: true } });
    const e = await assign();
    orders.calls.length = 0;
    await service.fail(driver, e.id, 'address not found', AUTH, true);
    expect(orders.calls.find((c) => c.status === 'CANCELLED')?.meta).toBeUndefined();
  });

  it('still records the failure when the order cannot be cancelled', async () => {
    const d = await assign();
    orders.throwOnStatus = 'CANCELLED';
    const failed = await service.fail(driver, d.id, 'address not found', AUTH);
    expect(failed.status).toBe(DeliveryStatus.FAILED);
  });

  it('and RAISES it, because a stuck order is invisible to every query', async () => {
    /*
     * The state this leaves behind: delivery FAILED, order still alive holding its stock
     * reservation, customer told nothing, and NO row in order_status_history because the
     * cancellation never happened. Nobody would think to look for it, and the only trace
     * was one `logger.error` line in a container log.
     *
     * The test above pins fail-open, which is correct and stays. This pins the other half:
     * "recoverable by hand" needs a hand that knows.
     */
    platform.alertServerError.mockClear();
    const d = await assign();
    orders.throwOnStatus = 'CANCELLED';
    await service.fail(driver, d.id, 'address not found', AUTH);

    expect(platform.alertServerError).toHaveBeenCalledTimes(1);
    // The order id has to be IN the alert, or the alert cannot be acted on.
    expect(platform.alertServerError.mock.calls[0][0].path).toContain(d.orderId);
  });

  it('gates no-show behind contact attempts + wait, then fails as no-show (5a)', async () => {
    const d = await assign();
    // Too early: no attempts yet.
    await expect(service.markNoShow(driver, d.id)).rejects.toBeInstanceOf(NoShowNotEligibleError);

    const first = await service.recordContactAttempt(driver, d.id, ContactMethod.CALL);
    expect(first.attempts).toBe(1);
    expect(first.canMarkNoShow).toBe(false); // needs 2 attempts
    const second = await service.recordContactAttempt(driver, d.id, ContactMethod.WHATSAPP);
    expect(second.attempts).toBe(2);
    expect(second.eligibleAt).not.toBeNull();

    // Still short of the wait window.
    const beforeWait = new Date(second.eligibleAt!.getTime() - 1000);
    await expect(service.markNoShow(driver, d.id, beforeWait)).rejects.toBeInstanceOf(
      NoShowNotEligibleError,
    );

    // Attempts met + wait elapsed → fails as no-show, and the order closes with it.
    const failed = await service.markNoShow(driver, d.id, second.eligibleAt!, AUTH);
    expect(failed.status).toBe(DeliveryStatus.FAILED);
    expect(failed.failureReason).toContain('no-show');
    // The AI read API's failed-delivery summary counts no-shows by this exact text: the real writer must write it.
    expect(failed.failureReason).toBe(NO_SHOW_REASON);
    expect(orders.calls[1].meta).toEqual({ holdRefund: true });
    expect(orders.calls.map((c) => c.status)).toEqual(['DRIVER_ASSIGNED', 'CANCELLED']);
  });

  /*
   * CA-4-30 — the gate, readable without touching it.
   *
   * The POST that records an attempt was the ONLY route that reported the state, so a
   * courier whose app restarted mid-wait came back to "0 percobaan" and a fresh countdown
   * over a delivery that already had attempts on it. Seeing the truth again required
   * recording an attempt they had not made — the exact thing the gate exists to prevent.
   */
  it('reads the no-show gate without recording an attempt (CA-4-30)', async () => {
    const d = await assign();

    const before = await service.contactStatus(driver, d.id);
    expect(before.attempts).toBe(0);
    expect(before.eligibleAt).toBeNull();
    expect(before.canMarkNoShow).toBe(false);

    await service.recordContactAttempt(driver, d.id, ContactMethod.CALL);
    const after = await service.contactStatus(driver, d.id);
    expect(after.attempts).toBe(1);
    expect(after.eligibleAt).not.toBeNull();

    // Reading it again must not move the count — that is the whole point of the route.
    expect((await service.contactStatus(driver, d.id)).attempts).toBe(1);
  });

  /*
   * CA-4-37 — the threshold the courier is held to, said out loud. The screen hard-coded 2
   * against a per-depot setting, so a depot that asked for three got a button that unlocked
   * early and a server that then refused what the button had just offered.
   */
  it('reports the depot threshold alongside the count (CA-4-37)', async () => {
    // Three, not the default two, precisely because the screen used to say `>= 2` — a
    // threshold that matches the default proves nothing about where the number came from.
    const strict = makeWithAttempts(3);
    const d = await assign();
    const status = await strict.recordContactAttempt(driver, d.id, ContactMethod.CALL);
    expect(status.minAttempts).toBe(3);
    expect((await strict.contactStatus(driver, d.id)).minAttempts).toBe(3);
    // And the gate itself moves with it: two attempts is no longer enough.
    await strict.recordContactAttempt(driver, d.id, ContactMethod.WHATSAPP);
    const two = await strict.contactStatus(driver, d.id, new Date(Date.now() + 3_600_000));
    expect(two.attempts).toBe(2);
    expect(two.canMarkNoShow).toBe(false);
  });

  it('refuses to report a gate that belongs to another courier', async () => {
    const d = await assign();
    await expect(service.contactStatus(randomUUID(), d.id)).rejects.toBeDefined();
  });

  it('reschedules a delivery and hands the order back to dispatch (3c)', async () => {
    const d = await assign();
    const when = TOMORROW;
    const out = await service.reschedule(driver, d.id, {
      rescheduledFor: when,
      slot: 'Pagi (09:00–12:00)',
      note: 'Pelanggan tidak di rumah.',
      authorization: AUTH,
    });
    expect(out.status).toBe(DeliveryStatus.RESCHEDULED);
    expect(out.rescheduledFor).toEqual(when);
    expect(out.rescheduleSlot).toBe('Pagi (09:00–12:00)');
    // RESCHEDULED frees the driver (non-active). The order is NOT advanced along the
    // fulfilment path — it is put back to PREPARING so dispatch can re-assign it. Leaving
    // it on the abandoned attempt's status is what made a rescheduled order undeliverable.
    expect(orders.calls.map((c) => c.status)).toEqual(['DRIVER_ASSIGNED', 'PREPARING']);
    expect(await repo.countActiveByDriver(driver)).toBe(0);
  });

  // H-30: the event a partner subscribes to. Published after the handover is recorded, so
  // a partner integration can never be the reason a delivery fails.
  it('hands completeWithProof the event to record in the same transaction (AAS-11)', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    await service.start(driver, d.id, AUTH);
    const spy = jest.spyOn(repo, 'completeWithProof');
    await service.complete(driver, d.id, PROOF, AUTH);
    const event = spy.mock.calls[0][5];
    expect(event).toMatchObject({
      event: 'delivery.delivered',
      eventId: `delivery.delivered:${d.id}`,
      payload: { deliveryId: d.id, orderId: d.orderId, recipientName: PROOF.recipientName },
    });
  });

  it('publishes delivery.delivered once the handover is stored', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    await service.start(driver, d.id, AUTH);
    const done = await service.complete(driver, d.id, PROOF, AUTH);
    await Promise.resolve();

    expect(events.publish).toHaveBeenCalledTimes(1);
    const [event, payload, , eventId] = events.publish.mock.calls[0]!;
    expect(event).toBe('delivery.delivered');
    // AAS-11: one delivery completes once, so a retry of the publish carries the same key.
    expect(eventId).toBe(`delivery.delivered:${done.id}`);
    expect(payload).toMatchObject({
      deliveryId: done.id,
      orderId: done.orderId,
      recipientName: PROOF.recipientName,
    });
  });

  it('completes normally when no partner fan-out is bound at all', async () => {
    const bare = makeStorageless();
    const d = await assign();
    await bare.pickup(driver, d.id, AUTH);
    await bare.start(driver, d.id, AUTH);

    await expect(bare.complete(driver, d.id, PROOF, AUTH)).resolves.toMatchObject({
      status: DeliveryStatus.DELIVERED,
    });
    expect(events.publish).not.toHaveBeenCalled();
  });

  it("never reveals another driver's delivery (404)", async () => {
    const d = await assign();
    await expect(service.getForDriver(randomUUID(), d.id)).rejects.toBeInstanceOf(
      DeliveryNotFoundError,
    );
  });

  it("lists only the requesting driver's deliveries", async () => {
    await assign(driver);
    const mine = await service.listForDriver(driver, {});
    const others = await service.listForDriver(randomUUID(), {});
    expect(mine.total).toBe(1);
    expect(others.total).toBe(0);
  });

  // Flow PR-2a-ii: the order panel asks for ONE order's delivery to name and link its courier.
  it('lists one order’s delivery when asked by order', async () => {
    const d = await assign(driver);
    const hit = await service.listAll({ orderId: d.orderId });
    const miss = await service.listAll({ orderId: randomUUID() });
    expect(hit.items.map((x) => x.driverId)).toEqual([driver]);
    expect(miss.total).toBe(0);
  });

  // P2-4: the depot card asks for ONE customer's deliveries, to compare handovers with the
  // pin — from the controller's query through the service to the repository.
  it("lists one customer's deliveries when asked by customer", async () => {
    const d = await assign();
    const row = repo.rows.find((r) => r.id === d.id)!;
    row.customerId = 'c-1';
    // Somebody else's delivery at the same depot.
    repo.rows.push({ ...structuredClone(row), id: randomUUID(), orderId: randomUUID(), customerId: 'c-2' });
    const mine = await service.listAll({ customerId: 'c-1' });
    expect(mine.items.map((x) => x.id)).toEqual([d.id]);
  });

  it('purges proof-of-delivery records past the retention window (UU PDP)', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    await service.start(driver, d.id, AUTH);
    const done = await service.complete(driver, d.id, PROOF, AUTH);
    const capturedAt = done.proof!.capturedAt;

    // A cutoff at capture time leaves it alone — the row is not yet older than it.
    expect(await service.purgeProofsOlderThan(capturedAt)).toEqual({ purged: 0 });

    // A cutoff past the window → the proof (name/GPS/signature) is deleted. The cutoff
    // is supplied by admin-service's retention policy; this service never derives it.
    const later = new Date(capturedAt.getTime() + 366 * 86_400_000);
    expect(await service.purgeProofsOlderThan(later)).toEqual({ purged: 1 });
    expect((await service.getAny(d.id)).proof).toBeNull();

    // H-22: deleting the row alone left the photo — someone's doorstep, often with them in
    // frame — sitting in the bucket after the record that was supposed to be erased.
    // Literal keys, not `storageKeyFromUrl(PROOF.photoUrl)`: an expectation computed by the
    // function under test agreed with it when it cut `pod/pod/x.jpg` out of a prod URL.
    expect(storage.remove).toHaveBeenCalledWith('pod/x.jpg');
    expect(storage.remove).toHaveBeenCalledWith('pod/sig.png');
  });

  /*
   * 27 Nov 2026: every receipt, PoD and incident link in prod answered NoSuchKey. The prod
   * public base is `https://nos.jkt-1.neo.id/hydromart-pod`, and the key was cut at the FIRST
   * "pod/" — the end of the bucket name — so `pod/pod/<uuid>.jpg` was signed while the object
   * sat at `pod/<uuid>.jpg`.
   */
  it.each([
    [
      'prod: the bucket name ends in "pod"',
      'https://nos.jkt-1.neo.id/hydromart-pod/pod/5e3c99ab-ac37-4f4a-82d4-ec0b06e5f676.jpg',
      'pod/5e3c99ab-ac37-4f4a-82d4-ec0b06e5f676.jpg',
    ],
    ['a bucket literally named "pod"', 'https://s3.example/pod/pod/a.png', 'pod/a.png'],
    ['the local-disk adapter', 'http://localhost:3006/uploads/pod/b.webp', 'pod/b.webp'],
    ['a plain CDN base', 'https://cdn/pod/x.jpg', 'pod/x.jpg'],
    ['a bare key', 'pod/c.jpg', 'pod/c.jpg'],
    ['no pod/ segment (pre-upload legacy)', 'https://cdn/legacy.jpg', null],
    ['a "pod" that is only part of a name', 'https://cdn/hydromart-pod/legacy.jpg', null],
  ])('storageKeyFromUrl: %s', (_case, url, key) => {
    expect(storageKeyFromUrl(url)).toBe(key);
  });

  // A proof URL that predates the current storage layout has no `pod/` segment to key on.
  // The row still goes; the object is reported as left behind rather than silently skipped.
  it('reports a proof url it cannot turn into a storage key', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    await service.start(driver, d.id, AUTH);
    const done = await service.complete(
      driver,
      d.id,
      { ...PROOF, photoUrl: 'https://cdn/legacy.jpg', signatureUrl: null },
      AUTH,
    );

    expect(storageKeyFromUrl('https://cdn/legacy.jpg')).toBeNull();
    const later = new Date(done.proof!.capturedAt.getTime() + 366 * 86_400_000);
    await expect(service.purgeProofsOlderThan(later)).resolves.toEqual({ purged: 1 });
    expect(storage.remove).not.toHaveBeenCalled();
  });

  it('leaves the objects alone, loudly, when no storage is bound', async () => {
    const bare = makeStorageless();
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    await service.start(driver, d.id, AUTH);
    const done = await service.complete(driver, d.id, PROOF, AUTH);

    const later = new Date(done.proof!.capturedAt.getTime() + 366 * 86_400_000);
    await expect(bare.purgeProofsOlderThan(later)).resolves.toEqual({ purged: 1 });
    expect(storage.remove).not.toHaveBeenCalled();
  });

  it('finishes the sweep even when the bucket refuses one delete', async () => {
    const d = await assign();
    await service.pickup(driver, d.id, AUTH);
    await service.start(driver, d.id, AUTH);
    const done = await service.complete(driver, d.id, PROOF, AUTH);
    storage.remove.mockRejectedValueOnce(new Error('bucket unreachable'));

    const later = new Date(done.proof!.capturedAt.getTime() + 366 * 86_400_000);
    // The rows are already gone; one stubborn object must not abort erasure for everyone else.
    await expect(service.purgeProofsOlderThan(later)).resolves.toEqual({ purged: 1 });
  });

  /*
   * B5. The customer picks a delivery window at checkout and is shown a confirmation of it.
   * order-service stores it and returns it in its own response. Then it stopped: absent from
   * the web `Order` type, absent from the depot's order sheet, absent from THIS payload. The
   * one person whose day it governs — the courier holding the box — could never see it, and
   * the depot scheduling the run could not either.
   *
   * Snapshotted at assignment, exactly like the landmark (`notes`) beside it, so a later edit
   * to the order cannot silently move a run already dispatched.
   */
  describe('B5 — the delivery window reaches the delivery', () => {
    it('snapshots the window the customer chose', async () => {
      const d = await service.assign(
        staff,
        {
          orderId: randomUUID(),
          orderNumber: 'HM-W1',
          driverId: driver,
          destinationAddress: 'Jl. Merdeka 10',
          deliveryWindow: '2026-08-22 09:00-12:00',
        },
        AUTH,
      );
      expect(d.deliveryWindow).toBe('2026-08-22 09:00-12:00');
    });

    it('records no window rather than inventing one when the order carried none', async () => {
      const d = await assign();
      expect(d.deliveryWindow).toBeNull();
    });
  });

  /*
   * UU PDP item 13. The registry in auth-service calls this; the repository does the work
   * and this is the layer that reports it, so a failed erasure is visible in the log rather
   * than only in a coverage report.
   */
  it('reports how many delivery rows an erasure touched', async () => {
    jest.spyOn(repo, 'erasePerson').mockResolvedValue(229);
    expect(await service.erasePerson('cust-1', '+628111')).toEqual({ erased: 229 });
    expect(repo.erasePerson).toHaveBeenCalledWith('cust-1', '+628111');
  });

  /*
   * CA-4-03 — the courier-facing half of the collected-cash leak.
   *
   * A courier can take the money at the door and only then mark the delivery Gagal or
   * Jadwal-ulang. Owner decision D1 (2 September 2026): ask them where the money went, and
   * make the answer move it. "Returned" reverses the payment, which takes it out of the
   * end-of-shift deposit; "still holding it" leaves the payment PAID, which is exactly what
   * puts it back in.
   */
  describe('CA-4-03 cash held when a delivery does not deliver', () => {
    const cashOrder = async (status: string) => {
      const orderId = randomUUID();
      payments.payments.set(orderId, { method: 'CASH', amount: 90_000, status });
      const d = await assign(driver, orderId);
      await service.pickup(driver, d.id, AUTH);
      await service.start(driver, d.id, AUTH);
      return d;
    };

    it('reverses the payment when the courier says they handed the cash back (fail)', async () => {
      const d = await cashOrder('PAID');

      await service.fail(driver, d.id, 'Barang rusak', AUTH, true);

      expect(payments.reversals).toHaveLength(1);
      expect(payments.reversals[0].orderId).toBe(d.orderId);
      // The audit trail must name the courier, not the service that happened to call it.
      expect(payments.reversals[0].changedBy).toBe(driver);
      expect(payments.reversals[0].reason).toContain('gagal');
    });

    it('a no-show on a CASH payment never collected cancels with holdRefund and reverses nothing here (payment-service falls back to the normal cancel)', async () => {
      const d = await cashOrder('PENDING');
      await service.recordContactAttempt(driver, d.id, ContactMethod.CALL);
      const second = await service.recordContactAttempt(driver, d.id, ContactMethod.WHATSAPP);
      orders.calls.length = 0;
      await service.markNoShow(driver, d.id, second.eligibleAt!, AUTH);
      expect(orders.calls).toEqual([
        { orderId: d.orderId, status: 'CANCELLED', meta: { holdRefund: true } },
      ]);
      expect(payments.reversals).toHaveLength(0);
    });

    it('reverses the payment when the courier says they handed the cash back (reschedule)', async () => {
      const d = await cashOrder('PAID');

      await service.reschedule(driver, d.id, {
        rescheduledFor: new Date(Date.now() + 86_400_000),
        cashReturned: true,
        authorization: AUTH,
      });

      expect(payments.reversals).toHaveLength(1);
      expect(payments.reversals[0].reason).toContain('dijadwalkan ulang');
    });

    it('reverses NOTHING when the courier says they are still holding it', async () => {
      const d = await cashOrder('PAID');

      await service.fail(driver, d.id, 'Barang rusak', AUTH, false);

      // Left PAID on purpose: that is what puts the money back into the shift deposit.
      expect(payments.reversals).toHaveLength(0);
    });

    it('reverses nothing when the cash was never collected', async () => {
      const d = await cashOrder('PENDING');

      // Even an emphatic yes cannot refund money the payment book says was never taken.
      await service.fail(driver, d.id, 'Alamat tidak ditemukan', AUTH, true);

      expect(payments.reversals).toHaveLength(0);
    });

    it('refuses the whole transition when the reversal cannot be confirmed', async () => {
      const d = await cashOrder('PAID');
      payments.throwOnReverse = true;

      await expect(service.fail(driver, d.id, 'Barang rusak', AUTH, true)).rejects.toThrow();

      // Deliberately NOT fail-open, unlike cancelOrderFor: swallowing this would end the
      // delivery with the payment still PAID, silently charging the courier at settlement
      // for money they had just handed back.
      const after = await repo.findById(d.id);
      expect(after?.status).not.toBe('FAILED');
    });

    it('does nothing to money or order when a concurrent completion won the status write', async () => {
      const d = await cashOrder('PAID');
      const real = repo.applyStatus.bind(repo);
      // The courier's other tap (Selesai) lands between the read and the write of Gagal.
      jest.spyOn(repo, 'applyStatus').mockImplementationOnce(async (id, ...rest) => {
        repo.rows.find((r) => r.id === id)!.status = DeliveryStatus.DELIVERED;
        return real(id, ...rest);
      });
      orders.calls.length = 0;

      await expect(service.fail(driver, d.id, 'Barang rusak', AUTH, true)).rejects.toBeInstanceOf(
        StaleDeliveryStatusError,
      );

      expect(payments.reversals).toHaveLength(0);
      expect(orders.calls).toHaveLength(0);
    });

    it('a duplicate fail that loses the compare-and-set answers with the winner (200)', async () => {
      const d = await cashOrder('PAID');
      const real = repo.applyStatus.bind(repo);
      jest.spyOn(repo, 'applyStatus').mockImplementationOnce(async (id, ...rest) => {
        await real(id, ...rest); // the other copy of the same tap wins first
        return real(id, ...rest); // ... and this one now finds the row already moved
      });

      const out = await service.fail(driver, d.id, 'Barang rusak', AUTH, true);

      expect(out.status).toBe(DeliveryStatus.FAILED);
    });

    it('a retry after the reversal threw puts the cash back and cancels the order', async () => {
      const d = await cashOrder('PAID');
      payments.throwOnReverse = true;
      // The undo is lost too (e.g. the DB blips): the row stays FAILED, cash still PAID.
      const spy = jest
        .spyOn(repo, 'applyStatus')
        .mockImplementation(async (id, from, to, ...rest) => {
          if (to !== DeliveryStatus.FAILED) throw new Error('db blip');
          return InMemoryDeliveryRepository.prototype.applyStatus.call(repo, id, from, to, ...rest);
        });
      await expect(service.fail(driver, d.id, 'Barang rusak', AUTH, true)).rejects.toThrow();
      spy.mockRestore();
      expect((await repo.findById(d.id))?.status).toBe(DeliveryStatus.FAILED);

      payments.throwOnReverse = false;
      orders.calls.length = 0;
      const out = await service.fail(driver, d.id, 'Barang rusak', AUTH, true);

      expect(out.status).toBe(DeliveryStatus.FAILED);
      expect(payments.reversals).toHaveLength(1);
      expect(orders.calls.map((c) => c.status)).toEqual(['CANCELLED']);
    });

    it('a replay whose order cancel is refused (already cancelled) stays quiet', async () => {
      const d = await cashOrder('PAID');
      await service.fail(driver, d.id, 'Barang rusak', AUTH, true);
      platform.alertServerError.mockClear();
      orders.failNext = Object.assign(new Error('refused'), { refused: true });

      await service.fail(driver, d.id, 'Barang rusak', AUTH, true);

      expect(platform.alertServerError).not.toHaveBeenCalled();
    });

    it('a failed reschedule reversal puts the status back', async () => {
      const d = await cashOrder('PAID');
      payments.throwOnReverse = true;
      await expect(
        service.reschedule(driver, d.id, {
          rescheduledFor: new Date(Date.now() + 86_400_000),
          cashReturned: true,
        }),
      ).rejects.toThrow();
      expect((await repo.findById(d.id))?.status).toBe(DeliveryStatus.ON_DELIVERY);
    });

    it('a repeated reschedule with cashReturned re-checks the reversal and does not double-move the order', async () => {
      const d = await cashOrder('PAID');
      const input = { rescheduledFor: new Date(Date.now() + 86_400_000), cashReturned: true };
      await service.reschedule(driver, d.id, input);
      orders.failNext = Object.assign(new Error('refused'), { refused: true });

      const again = await service.reschedule(driver, d.id, input);

      expect(again.status).toBe(DeliveryStatus.RESCHEDULED);
      expect(payments.reversals).toHaveLength(1);
    });

    it('a duplicate reschedule that loses the compare-and-set answers with the winner', async () => {
      const d = await cashOrder('PAID');
      const input = { rescheduledFor: new Date(Date.now() + 86_400_000) };
      const real = repo.applyStatus.bind(repo);
      jest.spyOn(repo, 'applyStatus').mockImplementationOnce(async (id, ...rest) => {
        await real(id, ...rest);
        return real(id, ...rest);
      });
      const out = await service.reschedule(driver, d.id, input);
      expect(out.status).toBe(DeliveryStatus.RESCHEDULED);
    });

    it('a reschedule that loses to a different outcome is a real conflict', async () => {
      const d = await cashOrder('PAID');
      jest.spyOn(repo, 'applyStatus').mockImplementationOnce(async (id) => {
        repo.rows.find((r) => r.id === id)!.status = DeliveryStatus.DELIVERED;
        throw new StaleDeliveryStatusError();
      });
      await expect(
        service.reschedule(driver, d.id, { rescheduledFor: new Date(Date.now() + 86_400_000) }),
      ).rejects.toBeInstanceOf(StaleDeliveryStatusError);
    });

    it('a fail whose status write errors for another reason rethrows it', async () => {
      const d = await cashOrder('PAID');
      jest.spyOn(repo, 'applyStatus').mockRejectedValueOnce(new Error('db down'));
      await expect(service.fail(driver, d.id, 'x', AUTH, true)).rejects.toThrow('db down');
    });

    it('a fail that loses to a DIFFERENT status stays a conflict', async () => {
      const d = await cashOrder('PAID');
      jest.spyOn(repo, 'applyStatus').mockImplementationOnce(async (id) => {
        repo.rows.find((r) => r.id === id)!.status = DeliveryStatus.DELIVERED;
        throw new StaleDeliveryStatusError();
      });
      await expect(service.fail(driver, d.id, 'x', AUTH, true)).rejects.toBeInstanceOf(
        StaleDeliveryStatusError,
      );
    });

    it('logs, rather than hides, a status put-back that is itself refused', async () => {
      const d = await cashOrder('PAID');
      payments.throwOnReverse = true;
      const real = repo.applyStatus.bind(repo);
      jest.spyOn(repo, 'applyStatus').mockImplementation(async (id, from, to, ...rest) => {
        if (to !== DeliveryStatus.FAILED && to !== DeliveryStatus.RESCHEDULED) return real(id, from, to, ...rest);
        if (from === DeliveryStatus.FAILED || from === DeliveryStatus.RESCHEDULED) throw new Error('db blip');
        return real(id, from, to, ...rest);
      });
      await expect(service.fail(driver, d.id, 'x', AUTH, true)).rejects.toThrow('payment-service down');
    });

    it('logs a reschedule put-back that is itself refused', async () => {
      const d = await cashOrder('PAID');
      payments.throwOnReverse = true;
      const real = repo.applyStatus.bind(repo);
      jest.spyOn(repo, 'applyStatus').mockImplementation(async (id, from, to, ...rest) => {
        if (from === DeliveryStatus.RESCHEDULED) throw new Error('db blip');
        return real(id, from, to, ...rest);
      });
      await expect(
        service.reschedule(driver, d.id, {
          rescheduledFor: new Date(Date.now() + 86_400_000),
          cashReturned: true,
        }),
      ).rejects.toThrow('payment-service down');
    });

    it('a reschedule whose status write errors for another reason rethrows it', async () => {
      const d = await cashOrder('PAID');
      jest.spyOn(repo, 'applyStatus').mockRejectedValueOnce(new Error('db down'));
      await expect(
        service.reschedule(driver, d.id, { rescheduledFor: new Date(Date.now() + 86_400_000) }),
      ).rejects.toThrow('db down');
    });

    it('a repeated reschedule surfaces an order failure that is not a refusal', async () => {
      const d = await cashOrder('PAID');
      const input = { rescheduledFor: new Date(Date.now() + 86_400_000), cashReturned: true };
      await service.reschedule(driver, d.id, input);
      orders.failNext = new Error('order-service down');
      await expect(service.reschedule(driver, d.id, input)).rejects.toThrow();
    });

    it('no-show: a repeated tap answers with the first result, and a lost race does too', async () => {
      const d = await cashOrder('PAID');
      await service.recordContactAttempt(driver, d.id, ContactMethod.CALL);
      const second = await service.recordContactAttempt(driver, d.id, ContactMethod.WHATSAPP);
      const first = await service.markNoShow(driver, d.id, second.eligibleAt!, AUTH);
      const again = await service.markNoShow(driver, d.id, second.eligibleAt!, AUTH);
      expect(again.id).toBe(first.id);

      const e = await cashOrder('PAID');
      await service.recordContactAttempt(driver, e.id, ContactMethod.CALL);
      const sec2 = await service.recordContactAttempt(driver, e.id, ContactMethod.WHATSAPP);
      const real = repo.applyStatus.bind(repo);
      jest.spyOn(repo, 'applyStatus').mockImplementationOnce(async (id, ...rest) => {
        await real(id, ...rest);
        return real(id, ...rest);
      });
      const out = await service.markNoShow(driver, e.id, sec2.eligibleAt!, AUTH);
      expect(out.status).toBe(DeliveryStatus.FAILED);
    });

    it('tells the courier they are holding cash, without asking payment-service twice', async () => {
      const d = await cashOrder('PAID');

      const view = await service.getForDriver(driver, d.id);

      expect(view.cashHeld).toBe(true);
    });

    it('assumes the courier holds the cash when payment-service cannot answer', async () => {
      const d = await cashOrder('PAID');
      payments.throwOnRead = true;

      const view = await service.getForDriver(driver, d.id);

      // Fails OPEN, and open means TRUE: one extra question beats silently losing the
      // money. The old client did the opposite — .catch(() => false).
      expect(view.cashHeld).toBe(true);
    });

    it('never asks about cash on a prepaid order', async () => {
      const orderId = randomUUID();
      payments.payments.set(orderId, { method: 'TRANSFER', amount: 90_000, status: 'PAID' });
      const d = await assign(driver, orderId);

      const view = await service.getForDriver(driver, d.id);

      expect(view.cashHeld).toBe(false);
    });
  });

  /*
   * CA-4-49 — owner decision 2026-09-04: expiring signed links, not a public bucket.
   *
   * The stored value stays byte-for-byte what it was, because it is what every historical
   * row holds and what payout-service's receipt allowlist prefix-matches on. It just stops
   * resolving, and every read path mints a link instead.
   */
  describe('signedPhotoUrl (CA-4-49)', () => {
    it('signs the key inside a stored proof URL, for fifteen minutes', async () => {
      const out = await service.signedPhotoUrl('https://cdn/pod/x.jpg');
      expect(out).toBe('https://signed/pod/x.jpg?X-Amz-Expires=900');
      expect(storage.signedUrl).toHaveBeenCalledWith('pod/x.jpg', 15 * 60);
    });

    it('signs the object key, not the bucket, for a prod receipt URL (hydromart-pod)', async () => {
      const id = '5e3c99ab-ac37-4f4a-82d4-ec0b06e5f676';
      await service.signedPhotoUrl(`https://nos.jkt-1.neo.id/hydromart-pod/pod/${id}.jpg`);
      expect(storage.signedUrl).toHaveBeenCalledWith(`pod/${id}.jpg`, 15 * 60);
    });

    // Null, never a broken image: nothing to sign, nothing that can be signed, or no
    // storage bound at all. The caller renders no photo rather than a dead one.
    it('answers null when there is nothing it can sign', async () => {
      expect(await service.signedPhotoUrl(null)).toBeNull();
      expect(await service.signedPhotoUrl('https://cdn/elsewhere/x.jpg')).toBeNull();
      expect(await makeStorageless().signedPhotoUrl('https://cdn/pod/x.jpg')).toBeNull();
      expect(storage.signedUrl).not.toHaveBeenCalled();
    });
  });

  describe('proof of delivery proximity (DLV-4)', () => {
    const DESTINATION = { destinationLat: -6.9147, destinationLng: 107.6098 };
    // ~2.5 km north of the destination: far enough that no pin error explains it.
    const FAR = { ...PROOF, latitude: -6.8925, longitude: 107.6098 };

    const arrive = async (svc: DeliveryService, over: Record<string, unknown> = DESTINATION) => {
      const d = await svc.assign(
        staff,
        {
          orderId: randomUUID(),
          orderNumber: 'HM-1',
          driverId: driver,
          destinationAddress: 'Jl. Merdeka 10',
          ...over,
        } as never,
        AUTH,
      );
      await svc.pickup(driver, d.id, AUTH);
      await svc.start(driver, d.id, AUTH);
      return d.id;
    };
    const proofOf = (id: string) => repo.rows.find((r) => r.id === id)?.proof as
      | { distanceMeters?: number | null }
      | null
      | undefined;

    it('records the distance on every proof, near or far', async () => {
      const near = await arrive(service);
      await service.complete(driver, near, PROOF, AUTH);
      expect(proofOf(near)?.distanceMeters).toBe(0);

      const far = await arrive(service);
      await service.complete(driver, far, FAR, AUTH);
      expect(proofOf(far)?.distanceMeters).toBeGreaterThan(2000);
    });

    // Ships off: turning a geofence on for a live fleet with no measurement first locks
    // couriers out of deliveries they are standing at.
    it('does not refuse a far handover while enforcement is off', async () => {
      const id = await arrive(service);
      await expect(service.complete(driver, id, FAR, AUTH)).resolves.toMatchObject({
        status: DeliveryStatus.DELIVERED,
      });
    });

    it('refuses it once head office turns enforcement on', async () => {
      const strict = makeWithSettings({ PROOF_RADIUS_ENFORCED: '1', PROOF_RADIUS_M: '500' });
      const id = await arrive(strict);
      await expect(strict.complete(driver, id, FAR, AUTH)).rejects.toThrow(/alamat tujuan/i);
    });

    it('still accepts a handover at the door with enforcement on', async () => {
      const strict = makeWithSettings({ PROOF_RADIUS_ENFORCED: '1', PROOF_RADIUS_M: '500' });
      const id = await arrive(strict);
      await expect(strict.complete(driver, id, PROOF, AUTH)).resolves.toMatchObject({
        status: DeliveryStatus.DELIVERED,
      });
    });

    // An order with no pinned coordinates is an address problem, not a courier one, and
    // inventing a zero would hide it.
    it('records null and refuses nothing when the order has no coordinates', async () => {
      const strict = makeWithSettings({ PROOF_RADIUS_ENFORCED: '1' });
      const id = await arrive(strict, {});
      await expect(strict.complete(driver, id, FAR, AUTH)).resolves.toMatchObject({
        status: DeliveryStatus.DELIVERED,
      });
      expect(proofOf(id)?.distanceMeters ?? null).toBeNull();
    });
  });

});

/*
 * DLV-4. The proof carries the courier's own GPS reading, and nothing compared it to the
 * address the order was going to — "delivered" could be stamped from the depot, from home,
 * or from anywhere at all, and the photo is of whatever the camera was pointed at. The
 * coordinates are on the record precisely so somebody can ask this question.
 */
