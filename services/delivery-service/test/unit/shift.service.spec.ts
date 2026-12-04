import { randomUUID } from 'node:crypto';

import { Logger } from '@nestjs/common';

import { ShiftService } from '../../src/application/services/shift.service';
import {
  DepotLookupError,
  InvalidShiftTransitionError,
  NotAtDepotError,
  ShiftAlreadyOpenError,
  ShiftNotFoundError,
  StaleCaptureError,
} from '../../src/domain/errors';
import { DeliveryStatus } from '../../src/domain/delivery-status';
import { ShiftStatus } from '../../src/domain/shift';
import { CustomerNotificationPort } from '../../src/application/ports/customer-notification.port';
import { ShiftRecord } from '../../src/application/ports/shift.repository';
import {
  FakeDepotLocation,
  InMemoryDeliveryRepository,
  InMemoryShiftRepository,
  buildTestConfig,
} from '../support/fakes';

const DEPOT_ID = '00000000-0000-4000-8000-000000000001';
const AT_DEPOT = { lat: -6.9147, lng: 107.6098 };
const FAR_AWAY = { lat: -6.2088, lng: 106.8456 };

describe('ShiftService', () => {
  let repo: InMemoryShiftRepository;
  let deliveries: InMemoryDeliveryRepository;
  let depots: FakeDepotLocation;
  let service: ShiftService;
  const driver = randomUUID();

  beforeEach(() => {
    repo = new InMemoryShiftRepository();
    deliveries = new InMemoryDeliveryRepository();
    depots = new FakeDepotLocation();
    service = new ShiftService(repo, deliveries, depots, buildTestConfig());
  });

  const checkIn = (driverId = driver) =>
    service.checkIn(driverId, DEPOT_ID, AT_DEPOT.lat, AT_DEPOT.lng);

  it('refuses a status change the shift cannot make', async () => {
    const shift = await checkIn();
    // ONLINE -> ONLINE is not a transition; the map lists BREAK, OFFLINE and ENDED only.
    await expect(service.setStatus(driver, shift.id, ShiftStatus.ONLINE)).rejects.toBeInstanceOf(
      InvalidShiftTransitionError,
    );
  });

  describe('checkIn', () => {
    it('opens an ONLINE shift when the courier is at the depot', async () => {
      const shift = await checkIn();
      expect(shift).toMatchObject({
        driverId: driver,
        depotId: DEPOT_ID,
        status: ShiftStatus.ONLINE,
        acceptsAssignments: true,
        breakSecondsUsed: 0,
      });
      // B6: the quota is 60 minutes now — the number the settings UI always advertised.
      expect(shift.breakSecondsRemaining).toBe(3600);
    });

    it('freezes the shift end 8 hours after check-in', async () => {
      const shift = await checkIn();
      expect(shift.expectedEndAt.getTime() - shift.checkInAt.getTime()).toBe(8 * 3_600_000);
    });

    it('rejects a check-in away from the depot', async () => {
      await expect(
        service.checkIn(driver, DEPOT_ID, FAR_AWAY.lat, FAR_AWAY.lng),
      ).rejects.toBeInstanceOf(NotAtDepotError);
    });

    // 2026-11-21: a courier standing at the depot read 1409 m with GPS on — the phone's location
    // permission was "Perkiraan". The refusal names that, not just "turn on GPS".
    it('tells a courier who is already there to switch the permission to precise', async () => {
      await expect(service.checkIn(driver, DEPOT_ID, FAR_AWAY.lat, FAR_AWAY.lng)).rejects.toThrow(
        /pilih "Tepat" \(bukan "Perkiraan"\)/,
      );
    });

    /*
     * 2026-11-25: Muhammad Rouf stood inside Depot Jatibening and read "1391 m". His phone held
     * only "Perkiraan", which Android snaps to a 2 km grid: ON_GRID is the point his phone
     * reported that morning, 1387 m from the depot. No distance on that grid means anything,
     * so the refusal says what the fix is and where to switch it — and decides nothing new.
     */
    describe('a fix on the "Perkiraan" grid', () => {
      const JATIBENING = { lat: -6.261491236766645, lng: 106.9371636475491 };
      const ON_GRID = { lat: -6.27027027027027, lng: 106.94608336179 };

      const refusalOf = (at: { lat: number; lng: number }) =>
        service.checkIn(driver, DEPOT_ID, at.lat, at.lng).then(
          () => null,
          (e: unknown) => e as Error,
        );

      it('is refused as approximate, naming the setting to switch', async () => {
        depots.depot = { ...depots.depot!, ...JATIBENING };
        const err = await refusalOf(ON_GRID);
        expect(err).toBeInstanceOf(NotAtDepotError);
        expect(err?.message).toMatch(/masih "Perkiraan"/);
        expect(err?.message).toMatch(/Gunakan lokasi akurat/);
        // The grid point's distance is not evidence of anything, so it is not quoted.
        expect(err?.message).not.toMatch(/[0-9]+ m dari depot/);
        expect(await repo.findOpenByDriver(driver)).toBeNull();
      });

      it('keeps the distance message for a precise fix that is simply far away', async () => {
        const err = await refusalOf(FAR_AWAY);
        expect(err).toBeInstanceOf(NotAtDepotError);
        expect(err?.message).toMatch(/Kamu [0-9]+ m dari depot/);
        expect(err?.message).not.toMatch(/masih "Perkiraan"/);
      });

      it('still opens the shift when a grid point falls inside the radius: the decision is unchanged', async () => {
        depots.depot = { ...depots.depot!, ...ON_GRID };
        await expect(
          service.checkIn(driver, DEPOT_ID, ON_GRID.lat, ON_GRID.lng),
        ).resolves.toMatchObject({
          status: ShiftStatus.ONLINE,
        });
      });

      it('logs the refusal for ops without the coordinates', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        try {
          depots.depot = { ...depots.depot!, ...JATIBENING };
          await refusalOf(ON_GRID);
          expect(warn).toHaveBeenCalledTimes(1);
          const line = String(warn.mock.calls[0]?.[0]);
          expect(line).toContain(driver);
          expect(line).toContain(DEPOT_ID);
          expect(line).toContain('approximate true');
          expect(line).not.toContain('6.27');
          expect(line).not.toContain('106.9');
        } finally {
          warn.mockRestore();
        }
      });
    });

    /*
     * 2026-11-25, live within the hour the grid fix shipped: Rouf's Android 16 phone, still on
     * "Perkiraan", was refused eleven times in ten minutes — nine on the grid, and twice at
     * 1256 m OFF it, the same metre both times. A second approximate pattern the grid cannot
     * see. The phone itself rates any approximate fix at 2000 m or worse, so the app now sends
     * that accuracy and the refusal reads it, at the line the HR punch already uses (1000 m).
     */
    describe("the phone's own accuracy", () => {
      const refusalOf = (accuracyM?: number | null) =>
        service.checkIn(driver, DEPOT_ID, FAR_AWAY.lat, FAR_AWAY.lng, null, accuracyM).then(
          () => null,
          (e: unknown) => e as Error,
        );

      it('names "Perkiraan" for an off-grid fix the phone rates at 2000 m', async () => {
        const err = await refusalOf(2000);
        expect(err).toBeInstanceOf(NotAtDepotError);
        expect(err?.message).toMatch(/masih "Perkiraan"/);
        expect(err?.message).toMatch(/Gunakan lokasi akurat/);
        expect(err?.message).not.toMatch(/[0-9]+ m dari depot/);
        expect(await repo.findOpenByDriver(driver)).toBeNull();
      });

      it('draws the line at 1000 m, the same line the HR punch draws', async () => {
        expect((await refusalOf(1000))?.message).toMatch(/masih "Perkiraan"/);
        expect((await refusalOf(999))?.message).toMatch(/Kamu [0-9]+ m dari depot/);
      });

      it('keeps the distance message when the phone gave no usable accuracy', async () => {
        for (const accuracyM of [undefined, null, Number.NaN]) {
          const err = await refusalOf(accuracyM);
          expect(err?.message).toMatch(/Kamu [0-9]+ m dari depot/);
          expect(err?.message).not.toMatch(/masih "Perkiraan"/);
        }
      });

      // A loose fix can be a phone with "Tepat" granted but GPS off; the advice covers both. (The
      // distance message already says GPS, so this asserts the "Perkiraan" message itself does.)
      it('also says to turn GPS on', async () => {
        const message = (await refusalOf(2000))?.message;
        expect(message).toMatch(/masih "Perkiraan"/);
        expect(message).toMatch(/nyalakan GPS/);
      });

      it('still opens the shift for a loose fix inside the radius: the decision is unchanged', async () => {
        await expect(
          service.checkIn(driver, DEPOT_ID, AT_DEPOT.lat, AT_DEPOT.lng, null, 2000),
        ).resolves.toMatchObject({ status: ShiftStatus.ONLINE });
      });

      it('logs the accuracy beside the verdict, still without the coordinates', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        try {
          await refusalOf(2000);
          await refusalOf();
          const lines = warn.mock.calls.map((call) => String(call[0]));
          expect(lines).toHaveLength(2);
          expect(lines[0]).toContain('accuracy 2000 m, approximate true');
          expect(lines[1]).toContain('accuracy ? m, approximate false');
          for (const line of lines) {
            expect(line).not.toContain('6.20');
            expect(line).not.toContain('106.8');
          }
        } finally {
          warn.mockRestore();
        }
      });
    });

    /*
     * The check-in rides the offline capture queue, and the queue retries a job it never
     * got an answer for — including the answer lost after the shift was opened. That retry
     * used to get a 409, which `isRetryable` in offline-queue.ts correctly does not retry,
     * so the courier was told their shift did not open while it was open on the server.
     */
    it('answers a repeated check-in at the same depot with the shift already open', async () => {
      const first = await checkIn();
      const replay = await checkIn();
      expect(replay.id).toBe(first.id);
      expect(replay.status).toBe(ShiftStatus.ONLINE);
    });

    // Not a replay: a courier cannot be standing at two depots, and a shift open elsewhere
    // is exactly what this refusal is for.
    it('still rejects a check-in at a different depot while a shift is open', async () => {
      await checkIn();
      const other = '00000000-0000-4000-8000-000000000002';
      await expect(
        service.checkIn(driver, other, AT_DEPOT.lat, AT_DEPOT.lng),
      ).rejects.toBeInstanceOf(ShiftAlreadyOpenError);
    });

    it('lets a courier check in again after checking out', async () => {
      const first = await checkIn();
      await service.checkOut(driver, first.id, AT_DEPOT.lat, AT_DEPOT.lng);
      await expect(checkIn()).resolves.toMatchObject({ status: ShiftStatus.ONLINE });
    });

    it('fails closed when the depot cannot be read', async () => {
      depots.throwOnFind = true;
      await expect(checkIn()).rejects.toBeInstanceOf(DepotLookupError);
    });

    it('fails closed when the depot has no coordinates', async () => {
      depots.depot = null;
      await expect(checkIn()).rejects.toBeInstanceOf(DepotLookupError);
    });

    it('keeps the device capture time of a check-in queued offline', async () => {
      const captured = new Date(Date.now() - 90 * 60_000); // 1.5 h ago, inside the 12 h window
      const shift = await service.checkIn(driver, DEPOT_ID, AT_DEPOT.lat, AT_DEPOT.lng, captured);
      expect(shift.checkInAt).toEqual(captured);
      // The shift still ends 8 h after the courier actually started, not 8 h after the sync.
      expect(shift.expectedEndAt.getTime() - captured.getTime()).toBe(8 * 3_600_000);
    });

    it('refuses an offline check-in older than the offline window', async () => {
      const ancient = new Date(Date.now() - 20 * 3_600_000); // window is 12 h
      await expect(
        service.checkIn(driver, DEPOT_ID, AT_DEPOT.lat, AT_DEPOT.lng, ancient),
      ).rejects.toBeInstanceOf(StaleCaptureError);
    });
  });

  describe('setStatus', () => {
    it('stops handing out work on BREAK and resumes on ONLINE', async () => {
      const shift = await checkIn();
      const paused = await service.setStatus(driver, shift.id, ShiftStatus.BREAK);
      expect(paused.acceptsAssignments).toBe(false);
      expect(await service.assignableShift(driver)).toBeNull();

      const resumed = await service.setStatus(driver, shift.id, ShiftStatus.ONLINE);
      expect(resumed.acceptsAssignments).toBe(true);
      expect(await service.assignableShift(driver)).toMatchObject({ driverId: driver });
    });

    it('stops handing out work on OFFLINE without ending the shift', async () => {
      const shift = await checkIn();
      const off = await service.setStatus(driver, shift.id, ShiftStatus.OFFLINE);
      expect(off.acceptsAssignments).toBe(false);
      expect(off.checkOutAt).toBeNull();
      await expect(service.current(driver)).resolves.not.toBeNull();
    });

    it('banks the elapsed break time when leaving BREAK', async () => {
      const shift = await checkIn();
      await service.setStatus(driver, shift.id, ShiftStatus.BREAK);
      // Rewind the marker 10 minutes so the bank has something real to count.
      repo.rows[0].breakStartedAt = new Date(Date.now() - 600_000);

      const resumed = await service.setStatus(driver, shift.id, ShiftStatus.ONLINE);
      expect(resumed.breakSecondsUsed).toBeGreaterThanOrEqual(600);
      expect(resumed.breakStartedAt).toBeNull();
      expect(resumed.breakSecondsRemaining).toBeLessThanOrEqual(3000);
    });

    /*
     * CA-4-23. `breakSecondsUsed` is the BANKED total and only moves when a break ENDS, so
     * the number on the courier's screen sat at the full remaining quota for the whole
     * break and then jumped the moment they came back. The one time the figure is read is
     * the one time it was stale.
     */
    it('counts a running break down while it is running', async () => {
      const shift = await checkIn();
      await service.setStatus(driver, shift.id, ShiftStatus.BREAK);
      // Ten minutes into the hour this depot allows, still on break: nothing banked yet.
      repo.rows[0].breakStartedAt = new Date(Date.now() - 600_000);

      const during = await service.current(driver);
      expect(during?.breakSecondsUsed).toBe(0);
      // 3600 − 600. The old read answered the full 3600, because it asked only the bank.
      expect(during?.breakSecondsRemaining).toBeLessThanOrEqual(3000);
      expect(during?.breakSecondsRemaining).toBeGreaterThan(2900);
    });

    it('floors a running break at zero rather than going negative past quota', async () => {
      const shift = await checkIn();
      await service.setStatus(driver, shift.id, ShiftStatus.BREAK);
      repo.rows[0].breakStartedAt = new Date(Date.now() - 7_200_000); // two hours, quota one

      const during = await service.current(driver);
      expect(during?.breakSecondsRemaining).toBe(0);
      // Still on break, still nothing banked — going over is recorded, never refused.
      expect(during?.status).toBe(ShiftStatus.BREAK);
    });

    it('lets a courier resume past quota rather than stranding them on break', async () => {
      const shift = await checkIn();
      await service.setStatus(driver, shift.id, ShiftStatus.BREAK);
      repo.rows[0].breakStartedAt = new Date(Date.now() - 3_600_000); // an hour, quota is 30 min

      const resumed = await service.setStatus(driver, shift.id, ShiftStatus.ONLINE);
      expect(resumed.status).toBe(ShiftStatus.ONLINE);
      expect(resumed.breakSecondsRemaining).toBe(0);
      expect(resumed.breakSecondsUsed).toBeGreaterThan(1800);
    });

    it('refuses to end a shift through setStatus (check-out owns that)', async () => {
      const shift = await checkIn();
      await expect(service.setStatus(driver, shift.id, ShiftStatus.ENDED)).rejects.toBeInstanceOf(
        InvalidShiftTransitionError,
      );
    });

    it("hides another courier's shift rather than forbidding it", async () => {
      const shift = await checkIn();
      await expect(
        service.setStatus(randomUUID(), shift.id, ShiftStatus.BREAK),
      ).rejects.toBeInstanceOf(ShiftNotFoundError);
    });
  });

  describe('checkOut', () => {
    it('closes the shift and records where', async () => {
      const shift = await checkIn();
      const ended = await service.checkOut(driver, shift.id, AT_DEPOT.lat, AT_DEPOT.lng);
      expect(ended).toMatchObject({
        status: ShiftStatus.ENDED,
        checkOutLat: AT_DEPOT.lat,
        checkOutLng: AT_DEPOT.lng,
        acceptsAssignments: false,
      });
      expect(ended.checkOutAt).toBeInstanceOf(Date);
      await expect(service.current(driver)).resolves.toBeNull();
    });

    it('banks a running break so the shift total stays honest', async () => {
      const shift = await checkIn();
      await service.setStatus(driver, shift.id, ShiftStatus.BREAK);
      repo.rows[0].breakStartedAt = new Date(Date.now() - 300_000);

      const ended = await service.checkOut(driver, shift.id, AT_DEPOT.lat, AT_DEPOT.lng);
      expect(ended.breakSecondsUsed).toBeGreaterThanOrEqual(300);
      expect(ended.breakStartedAt).toBeNull();
    });

    it('refuses to close an already-closed shift', async () => {
      const shift = await checkIn();
      await service.checkOut(driver, shift.id, AT_DEPOT.lat, AT_DEPOT.lng);
      await expect(
        service.checkOut(driver, shift.id, AT_DEPOT.lat, AT_DEPOT.lng),
      ).rejects.toBeInstanceOf(ShiftNotFoundError);
    });

    /*
     * C1-B. Nothing checked whether the courier was still holding deliveries.
     *
     * Closing the shift closes the settlement window, so COD collected on a delivery
     * finished afterwards is money the deposit never expects — it simply does not appear.
     * And `/driver` reads its task list off an OPEN shift, so the courier locked themselves
     * out of the deliveries they were still carrying, with no reopen anywhere.
     *
     * Delete the `countActiveByDriver` guard in `checkOut` and the first case below closes
     * the shift instead of refusing.
     */
    it('refuses to close while deliveries are still on the road', async () => {
      const shift = await checkIn();
      await deliveries.create({
        orderId: randomUUID(),
        orderNumber: 'ORD-1',
        driverId: driver,
        depotId: DEPOT_ID,
        destinationAddress: 'Jl. Cikini 1',
        destinationLat: AT_DEPOT.lat,
        destinationLng: AT_DEPOT.lng,
        recipientPhone: null,
        customerId: null,
        items: null,
        codAmount: 45000,
        notes: null,
        deliveryWindow: null,
      });

      await expect(
        service.checkOut(driver, shift.id, AT_DEPOT.lat, AT_DEPOT.lng),
      ).rejects.toMatchObject({ code: 'SHIFT_HAS_ACTIVE_DELIVERIES' });
      // The shift is still the courier's way back into that delivery.
      await expect(service.current(driver)).resolves.toMatchObject({ id: shift.id });
    });

    it('closes once the road is clear', async () => {
      const shift = await checkIn();
      const d = await deliveries.create({
        orderId: randomUUID(),
        orderNumber: 'ORD-2',
        driverId: driver,
        depotId: DEPOT_ID,
        destinationAddress: 'Jl. Cikini 2',
        destinationLat: AT_DEPOT.lat,
        destinationLng: AT_DEPOT.lng,
        recipientPhone: null,
        customerId: null,
        items: null,
        codAmount: null,
        notes: null,
        deliveryWindow: null,
      });
      // Failing it is one of the two ways out the refusal message names.
      deliveries.rows.find((r) => r.id === d.id)!.status = DeliveryStatus.FAILED;

      await expect(
        service.checkOut(driver, shift.id, AT_DEPOT.lat, AT_DEPOT.lng),
      ).resolves.toMatchObject({ status: ShiftStatus.ENDED });
    });

    // Another courier's load is not this courier's problem.
    it('ignores deliveries held by a different courier', async () => {
      const shift = await checkIn();
      await deliveries.create({
        orderId: randomUUID(),
        orderNumber: 'ORD-3',
        driverId: randomUUID(),
        depotId: DEPOT_ID,
        destinationAddress: 'Jl. Cikini 3',
        destinationLat: AT_DEPOT.lat,
        destinationLng: AT_DEPOT.lng,
        recipientPhone: null,
        customerId: null,
        items: null,
        codAmount: null,
        notes: null,
        deliveryWindow: null,
      });
      await expect(
        service.checkOut(driver, shift.id, AT_DEPOT.lat, AT_DEPOT.lng),
      ).resolves.toMatchObject({ status: ShiftStatus.ENDED });
    });
  });

  describe('reads', () => {
    it('returns null when the courier has never checked in', async () => {
      await expect(service.current(driver)).resolves.toBeNull();
      expect(await service.assignableShift(driver)).toBeNull();
    });

    it('lists the courier history newest first', async () => {
      const first = await checkIn();
      await service.checkOut(driver, first.id, AT_DEPOT.lat, AT_DEPOT.lng);
      // Both check-ins use the real clock and could land in the same millisecond,
      // which would make the ordering assertion a coin flip. Pin the older one.
      repo.rows[0].checkInAt = new Date(Date.now() - 86_400_000);
      const second = await checkIn();

      const history = await service.history(driver);
      expect(history.map((s) => s.id)).toEqual([second.id, first.id]);
    });

    it('scopes the dispatch view to one depot', async () => {
      await checkIn();
      depots.depot = { id: 'other', name: 'Depot Dago', lat: AT_DEPOT.lat, lng: AT_DEPOT.lng };
      const otherDepotId = '00000000-0000-4000-8000-000000000002';
      await service.checkIn(randomUUID(), otherDepotId, AT_DEPOT.lat, AT_DEPOT.lng);

      const atDepot = await service.search({ depotId: DEPOT_ID });
      expect(atDepot).toHaveLength(1);
      expect(atDepot[0].driverId).toBe(driver);
    });
  });

  /*
   * Flow plan 5b: the dispatch view carries the whole "may this courier be handed another
   * delivery" — an open shift that accepts work AND fewer active deliveries than the depot's
   * cap — the two checks assign() makes, so no console re-derives either.
   */
  describe('who can take another delivery', () => {
    const cap = buildTestConfig().maxActiveDeliveriesPerDriver(DEPOT_ID);

    it('a courier on an open shift under the cap can; one at the cap cannot', async () => {
      await checkIn();
      const other = randomUUID();
      await checkIn(other);
      jest.spyOn(deliveries, 'countActiveByDrivers').mockResolvedValue(new Map([[other, cap]]));
      const rows = await service.search({ depotId: DEPOT_ID });
      const by = (id: string) => rows.find((r) => r.driverId === id)!;
      expect(by(driver)).toMatchObject({
        activeDeliveries: 0,
        maxActiveDeliveries: cap,
        canTakeDelivery: true,
      });
      expect(by(other)).toMatchObject({ activeDeliveries: cap, canTakeDelivery: false });
    });

    it('a courier on a break cannot, whatever their load', async () => {
      const shift = await checkIn();
      await service.setStatus(driver, shift.id, ShiftStatus.BREAK);
      const [row] = await service.search({ depotId: DEPOT_ID });
      expect(row).toMatchObject({ acceptsAssignments: false, canTakeDelivery: false });
    });

    it('counts every listed courier in one read', async () => {
      await checkIn();
      const spy = jest.spyOn(deliveries, 'countActiveByDrivers');
      await service.search({ depotId: DEPOT_ID });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith([driver]);
    });
  });

  /*
   * CA-4-19 — a shift nobody ever checked out of.
   *
   * A shift has no closer but the courier's own check-out, so a phone that ran flat leaves
   * one open for ever. The next morning's check-in at the same depot then handed that shift
   * straight back — a replay branch written for an offline retry seconds later, with no
   * clock on it — and the courier carried on inside yesterday's shift: yesterday's break
   * quota already spent, an expectedEndAt in the past, and every COD collected today
   * settling against a window that should have closed.
   */
  describe('CA-4-19 · a forgotten shift is closed, not handed back', () => {
    /** Drag the open shift's declared end into the past, as an abandoned one would be. */
    const abandon = async () => {
      const shift = await checkIn();
      const row = repo.rows.find((r) => r.id === shift.id)!;
      row.expectedEndAt = new Date(Date.now() - 26 * 3_600_000);
      return row;
    };

    it("opens a NEW shift rather than resuming yesterday's", async () => {
      const yesterday = await abandon();
      const today = await checkIn();
      expect(today.id).not.toBe(yesterday.id);
      expect(today.status).toBe(ShiftStatus.ONLINE);
    });

    it("closes the abandoned shift at the new shift's own check-in instant", async () => {
      const yesterday = await abandon();
      const today = await checkIn();

      const closed = repo.rows.find((r) => r.id === yesterday.id)!;
      expect(closed.status).toBe(ShiftStatus.ENDED);
      // One close rule: the window ends when the shift is closed, never at expectedEndAt
      // (COD finished after the scheduled end must stay inside this shift's deposit).
      expect(closed.checkOutAt?.getTime()).toBe(today.checkInAt.getTime());
    });

    it('records no check-out position, which is how an auto-close is told apart', async () => {
      const yesterday = await abandon();
      await checkIn();
      const closed = repo.rows.find((r) => r.id === yesterday.id)!;
      expect(closed.checkOutLat).toBeNull();
      expect(closed.checkOutLng).toBeNull();
    });

    it('still treats a same-shift retry as a replay, not as a new shift', async () => {
      // The offline retry this branch was written for fires seconds after the check-in —
      // hours before the declared end — so it must keep returning the same shift.
      const first = await checkIn();
      const replay = await checkIn();
      expect(replay.id).toBe(first.id);
      expect(replay.status).toBe(ShiftStatus.ONLINE);
    });
  });

  describe('closeForgotten · the nightly closer', () => {
    const NOW = new Date('2026-12-04T16:55:00.000Z'); // 23:55 WIB
    const PHONE = '+628111111111';
    const hours = (n: number) => new Date(NOW.getTime() - n * 3_600_000);
    type Notify = jest.Mock<Promise<void>, [string, string, Record<string, string>, string | null]>;
    let notify: Notify;
    let svc: ShiftService;

    beforeEach(() => {
      notify = jest.fn().mockResolvedValue(undefined);
      svc = new ShiftService(
        repo,
        deliveries,
        depots,
        buildTestConfig({ OPS_ALERT_PHONE: PHONE }),
        { notify } as unknown as CustomerNotificationPort,
      );
    });

    const seed = (status: ShiftStatus, over: Partial<ShiftRecord> = {}): ShiftRecord => {
      const rec: ShiftRecord = {
        id: randomUUID(),
        driverId: randomUUID(),
        depotId: DEPOT_ID,
        status,
        checkInAt: hours(3),
        checkInLat: AT_DEPOT.lat,
        checkInLng: AT_DEPOT.lng,
        expectedEndAt: hours(-5),
        checkOutAt: null,
        checkOutLat: null,
        checkOutLng: null,
        breakSecondsUsed: 0,
        breakStartedAt: status === ShiftStatus.BREAK ? hours(1) : null,
        ...over,
      };
      repo.rows.push(rec);
      return rec;
    };

    it('closes an ONLINE, a BREAK and an OFFLINE shift at the passed moment', async () => {
      const rows = [ShiftStatus.ONLINE, ShiftStatus.BREAK, ShiftStatus.OFFLINE].map((s) => seed(s));
      const res = await svc.closeForgotten(NOW);
      expect(res).toMatchObject({ ok: true, open: 3, closed: 3, skippedActive: 0, failed: 0 });
      for (const r of rows) {
        expect(r.status).toBe(ShiftStatus.ENDED);
        expect(r.checkOutAt?.getTime()).toBe(NOW.getTime());
        expect(r.checkOutLat).toBeNull();
        expect(r.checkOutLng).toBeNull();
      }
    });

    it('leaves a shift open while its courier still has deliveries on the road', async () => {
      const row = seed(ShiftStatus.ONLINE);
      jest.spyOn(deliveries, 'countActiveByDriver').mockResolvedValue(2);
      const patch = jest.spyOn(repo, 'closeIfOpen');
      const res = await svc.closeForgotten(NOW);
      expect(res).toMatchObject({ ok: true, open: 1, closed: 0, skippedActive: 1 });
      expect(patch).not.toHaveBeenCalled();
      expect(row.status).toBe(ShiftStatus.ONLINE);
      expect(notify).not.toHaveBeenCalled();
    });

    it('banks a running break only up to the scheduled end', async () => {
      const a = seed(ShiftStatus.BREAK, {
        checkInAt: hours(10),
        breakStartedAt: hours(10 - 6), // 14:00-style: 1 h before expectedEndAt
        expectedEndAt: hours(10 - 7),
      });
      const b = seed(ShiftStatus.BREAK, {
        checkInAt: hours(10),
        expectedEndAt: hours(10 - 7),
        breakStartedAt: hours(10 - 8), // started after the scheduled end
      });
      await svc.closeForgotten(NOW);
      expect(a.breakSecondsUsed).toBe(3600);
      expect(a.breakStartedAt).toBeNull();
      expect(b.breakSecondsUsed).toBe(0);
      expect(b.breakStartedAt).toBeNull();
    });

    it('does not count or notify a shift the courier closed first', async () => {
      seed(ShiftStatus.ONLINE);
      jest.spyOn(repo, 'closeIfOpen').mockResolvedValue(false);
      const res = await svc.closeForgotten(NOW);
      expect(res).toMatchObject({ ok: true, open: 1, closed: 0, notified: 0 });
      expect(notify).not.toHaveBeenCalled();
    });

    it('pushes only for a shift opened in the last 24 hours', async () => {
      const fresh = seed(ShiftStatus.ONLINE);
      seed(ShiftStatus.ONLINE, { checkInAt: new Date('2026-08-18T01:00:00Z') });
      const res = await svc.closeForgotten(NOW);
      expect(res).toMatchObject({ closed: 2, notified: 1 });
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith(
        'COURIER_SHIFT_AUTO_CLOSED',
        PHONE,
        { shiftId: fresh.id },
        fresh.driverId,
      );
    });

    it('still counts the shift closed when the push fails', async () => {
      seed(ShiftStatus.ONLINE);
      notify.mockRejectedValue(new Error('crm down'));
      const res = await svc.closeForgotten(NOW);
      expect(res).toMatchObject({ ok: true, closed: 1, notified: 0 });
    });

    it('closes silently, with a warning, when there is no port or no phone', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      seed(ShiftStatus.ONLINE);
      const noPort = new ShiftService(
        repo,
        deliveries,
        depots,
        buildTestConfig({ OPS_ALERT_PHONE: PHONE }),
      );
      expect(await noPort.closeForgotten(NOW)).toMatchObject({ closed: 1, notified: 0 });
      seed(ShiftStatus.ONLINE);
      const noPhone = new ShiftService(repo, deliveries, depots, buildTestConfig(), {
        notify,
      } as unknown as CustomerNotificationPort);
      expect(await noPhone.closeForgotten(NOW)).toMatchObject({ closed: 1, notified: 0 });
      expect(notify).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('no notification path'));
      warn.mockRestore();
    });

    it('is not ok when a row failed and nothing closed, even with a skipped courier', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const onRoad = seed(ShiftStatus.ONLINE);
      seed(ShiftStatus.ONLINE);
      jest
        .spyOn(deliveries, 'countActiveByDriver')
        .mockImplementation(async (driverId) => (driverId === onRoad.driverId ? 1 : 0));
      jest.spyOn(repo, 'closeIfOpen').mockRejectedValue(new Error('db'));
      expect(await svc.closeForgotten(NOW)).toMatchObject({
        ok: false,
        skippedActive: 1,
        failed: 1,
        closed: 0,
      });
    });

    it('survives a per-row error; ok is false only when a row failed and none closed', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation();
      seed(ShiftStatus.ONLINE);
      seed(ShiftStatus.ONLINE);
      const real = repo.closeIfOpen.bind(repo);
      const spy = jest
        .spyOn(repo, 'closeIfOpen')
        .mockRejectedValueOnce(new Error('db'))
        .mockImplementation(real);
      expect(await svc.closeForgotten(NOW)).toMatchObject({ ok: true, failed: 1, closed: 1 });
      spy.mockRejectedValue(new Error('db'));
      seed(ShiftStatus.ONLINE);
      expect(await svc.closeForgotten(NOW)).toMatchObject({ ok: false, failed: 2 });
    });

    it('defaults to the clock, and never closes before the shift opened', async () => {
      const future = seed(ShiftStatus.ONLINE, { checkInAt: new Date(Date.now() - 1000) });
      expect(await svc.closeForgotten()).toMatchObject({ closed: 1 });
      expect(future.checkOutAt!.getTime()).toBeGreaterThanOrEqual(future.checkInAt.getTime());
      // A clock behind the check-in (offline-clamped capture) is lifted to the check-in.
      const ahead = seed(ShiftStatus.ONLINE, { checkInAt: hours(-1) });
      jest.spyOn(repo, 'listOpen').mockResolvedValue([ahead]);
      await svc.closeForgotten(NOW);
      expect(ahead.checkOutAt?.getTime()).toBe(ahead.checkInAt.getTime());
    });

    it('answers ok with nothing to do', async () => {
      expect(await svc.closeForgotten(NOW)).toMatchObject({ ok: true, open: 0, closed: 0 });
    });
  });
});
