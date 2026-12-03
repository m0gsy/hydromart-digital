import { randomUUID } from 'node:crypto';

import { AuthenticatedUser } from '@hydromart/platform';

import { DeliveryService } from '../../src/application/services/delivery.service';
import { DriverDeliveryController } from '../../src/modules/driver-delivery.controller';
import { ShiftService } from '../../src/application/services/shift.service';
import { DeliveryStatus } from '../../src/domain/delivery-status';
import {
  InvalidDeliveryTransitionError,
  OrderAlreadyClaimedError,
  StaleDeliveryStatusError,
} from '../../src/domain/errors';
import {
  FakeCourierPayout,
  FakeDepotLocation,
  FakeOrderCoordination,
  FakeOrderLookup,
  FakeOrderPayment,
  InMemoryDeliveryRepository,
  InMemoryShiftRepository,
  buildTestConfig,
} from '../support/fakes';

const AUTH = 'Bearer token';
const DEPOT_ID = '00000000-0000-4000-8000-000000000001';
const AT_DEPOT = { lat: -6.9147, lng: 107.6098 };

describe('delivery transition ordering (bfx PR-3)', () => {
  let repo: InMemoryDeliveryRepository;
  let orders: FakeOrderCoordination;
  let payments: FakeOrderPayment;
  let service: DeliveryService;
  const driver = randomUUID();
  const kepala: AuthenticatedUser = {
    sub: 'staff-1',
    role: 'KEPALA_DEPOT' as never,
    phone: '08',
    depotId: DEPOT_ID,
  };

  beforeEach(async () => {
    repo = new InMemoryDeliveryRepository();
    orders = new FakeOrderCoordination();
    payments = new FakeOrderPayment();
    const config = buildTestConfig();
    const depots = new FakeDepotLocation();
    const shifts = new ShiftService(new InMemoryShiftRepository(), repo, depots, config);
    service = new DeliveryService(
      repo,
      orders,
      new FakeCourierPayout(),
      shifts,
      config,
      depots,
      payments,
      new FakeOrderLookup(),
    );
    await shifts.checkIn(driver, DEPOT_ID, AT_DEPOT.lat, AT_DEPOT.lng);
  });

  const assigned = async () => {
    const orderId = randomUUID();
    const delivery = await service.assign(
      kepala.sub,
      {
        orderId,
        orderNumber: 'HM-1',
        driverId: driver,
        depotId: DEPOT_ID,
        destinationAddress: 'Jl. Merdeka 10',
      },
      AUTH,
    );
    return { delivery, orderId };
  };
  const inFlight = async () => {
    const r = await assigned();
    await service.pickup(driver, r.delivery.id, AUTH);
    return r;
  };
  const cancelled = (orderId: string) =>
    orders.calls.some((c) => c.orderId === orderId && c.status === 'CANCELLED');

  describe('D2 cancelByStaff: status first', () => {
    it('a courier who completes in between wins: no order cancel, 409 for staff', async () => {
      const { delivery, orderId } = await inFlight();
      const real = repo.applyStatus.bind(repo);
      jest.spyOn(repo, 'applyStatus').mockImplementationOnce(async (...args) => {
        const row = repo.rows.find((r) => r.id === delivery.id);
        if (row) row.status = DeliveryStatus.DELIVERED;
        return real(...args);
      });
      await expect(service.cancelByStaff(kepala, delivery.id, 'batal', AUTH)).rejects.toBeInstanceOf(
        StaleDeliveryStatusError,
      );
      expect(cancelled(orderId)).toBe(false);
    });

    it('a cancel that lost the race to another cancel replays and retries the order cancel', async () => {
      const { delivery, orderId } = await inFlight();
      const real = repo.applyStatus.bind(repo);
      jest.spyOn(repo, 'applyStatus').mockImplementationOnce(async (...args) => {
        await real(
          delivery.id,
          DeliveryStatus.PICKED_UP,
          DeliveryStatus.FAILED,
          { failedAt: new Date() },
          'x',
          'x',
        );
        return real(...args);
      });
      const out = await service.cancelByStaff(kepala, delivery.id, 'batal', AUTH);
      expect(out.status).toBe(DeliveryStatus.FAILED);
      // the winner's order cancel may have failed open: the replay retries it, tolerating a refusal
      expect(cancelled(orderId)).toBe(true);
    });
  });

  describe('D3 cancelByStaff needs orderFulfilment', () => {
    it('refuses a role without orderFulfilment before any write', async () => {
      const { delivery, orderId } = await inFlight();
      const supervisor = { ...kepala, role: 'HEAD_OFFICE' as never };
      await expect(
        service.cancelByStaff(supervisor, delivery.id, 'batal', AUTH),
      ).rejects.toMatchObject({ status: 403 });
      expect((await repo.findById(delivery.id))?.status).toBe(DeliveryStatus.PICKED_UP);
      expect(cancelled(orderId)).toBe(false);
    });

    it('allows a KEPALA_DEPOT', async () => {
      const { delivery } = await inFlight();
      await expect(service.cancelByStaff(kepala, delivery.id, 'batal', AUTH)).resolves.toMatchObject({
        status: DeliveryStatus.FAILED,
      });
    });
  });

  describe('D4 reschedule replay retries the hand-back', () => {
    it('first advance throws; the retry (no cash) advances the order', async () => {
      const { delivery, orderId } = await inFlight();
      const when = new Date(Date.now() + 3_600_000);
      orders.throwOnStatus = 'PREPARING';
      await expect(
        service.reschedule(driver, delivery.id, { rescheduledFor: when, authorization: AUTH }),
      ).rejects.toBeInstanceOf(Error);
      orders.throwOnStatus = null;
      await service.reschedule(driver, delivery.id, { rescheduledFor: when, authorization: AUTH });
      expect(orders.calls.at(-1)).toMatchObject({ orderId, status: 'PREPARING' });
    });

    it('tolerates an order that already moved', async () => {
      const { delivery } = await inFlight();
      const when = new Date(Date.now() + 3_600_000);
      await service.reschedule(driver, delivery.id, { rescheduledFor: when, authorization: AUTH });
      orders.failNext = Object.assign(new Error('refused'), { refused: true });
      await expect(
        service.reschedule(driver, delivery.id, { rescheduledFor: when, authorization: AUTH }),
      ).resolves.toMatchObject({ status: DeliveryStatus.RESCHEDULED });
    });
  });

  describe('D5 advance: delivery first, rolled back when the order refuses', () => {
    it('pickup refused by order-service leaves the delivery ASSIGNED', async () => {
      const { delivery } = await assigned();
      orders.failNext = Object.assign(new Error('refused'), { refused: true });
      await expect(service.pickup(driver, delivery.id, AUTH)).rejects.toBeInstanceOf(
        OrderAlreadyClaimedError,
      );
      expect((await repo.findById(delivery.id))?.status).toBe(DeliveryStatus.ASSIGNED);
    });

    it('a lost compare-and-set never touches the order', async () => {
      const { delivery } = await assigned();
      const before = orders.calls.length;
      jest.spyOn(repo, 'applyStatus').mockRejectedValueOnce(new InvalidDeliveryTransitionError(
        DeliveryStatus.ASSIGNED,
        DeliveryStatus.PICKED_UP,
      ));
      await expect(service.pickup(driver, delivery.id, AUTH)).rejects.toBeInstanceOf(Error);
      expect(orders.calls.length).toBe(before);
    });
  });

  describe('D6 Pesanan tidak valid', () => {
    const invalid = (id: string, extra: { cashReturned?: boolean } = {}) =>
      service.markInvalidOrder(driver, id, { reason: 'Alamat palsu', authorization: AUTH, ...extra });

    it('returns the order to PREPARING, never cancels it, and is not a failure', async () => {
      const { delivery, orderId } = await inFlight();
      const out = await invalid(delivery.id);
      expect(out.status).toBe(DeliveryStatus.RESCHEDULED);
      expect(out.failureReasonCode).toBeNull();
      expect(out.rescheduledFor).toBeNull();
      expect(out.rescheduleNote).toBe('Pesanan tidak valid: Alamat palsu');
      expect(out.history.at(-1)?.note).toBe('Pesanan tidak valid: Alamat palsu');
      expect(orders.calls.at(-1)).toMatchObject({ orderId, status: 'PREPARING' });
      expect(cancelled(orderId)).toBe(false);
      expect(payments.reversals).toHaveLength(0);
    });

    it('asks the same cash question as reschedule', async () => {
      const { delivery, orderId } = await inFlight();
      payments.payments.set(orderId, { method: 'CASH', status: 'PAID', amount: 20000 } as never);
      await invalid(delivery.id, { cashReturned: true });
      expect(payments.reversals).toHaveLength(1);
    });

    it('requires a reason', async () => {
      const { delivery } = await inFlight();
      await expect(
        service.markInvalidOrder(driver, delivery.id, { reason: '  ' }),
      ).rejects.toThrow('alasan');
    });

    it('hands the order back with the reason as the order status-history note', async () => {
      const { delivery } = await inFlight();
      await invalid(delivery.id);
      expect(orders.calls.at(-1)?.meta).toMatchObject({ note: 'Pesanan tidak valid: Alamat palsu' });
    });

    it('a repeat is a replay that still retries the hand-back', async () => {
      const { delivery, orderId } = await inFlight();
      orders.throwOnStatus = 'PREPARING';
      await expect(invalid(delivery.id)).rejects.toBeInstanceOf(Error);
      orders.throwOnStatus = null;
      await invalid(delivery.id);
      expect(orders.calls.at(-1)).toMatchObject({ orderId, status: 'PREPARING' });
    });

    it('a different reason after release is a new request, not a replay', async () => {
      const { delivery } = await inFlight();
      await invalid(delivery.id);
      await expect(
        service.markInvalidOrder(driver, delivery.id, { reason: 'Lain', authorization: AUTH }),
      ).rejects.toBeInstanceOf(InvalidDeliveryTransitionError);
    });
  });
});

describe('DriverDeliveryController.invalidOrder', () => {
  it('hands the courier, reason, cash answer and bearer through', async () => {
    const markInvalidOrder = jest.fn().mockResolvedValue({ id: 'd' });
    const controller = new DriverDeliveryController({ markInvalidOrder } as unknown as DeliveryService);
    const user = { sub: 'drv' } as AuthenticatedUser;
    await controller.invalidOrder(user, 'd', { reason: 'x', cashReturned: true }, 'Bearer t');
    expect(markInvalidOrder).toHaveBeenCalledWith('drv', 'd', {
      reason: 'x',
      cashReturned: true,
      authorization: 'Bearer t',
    });
  });
});
