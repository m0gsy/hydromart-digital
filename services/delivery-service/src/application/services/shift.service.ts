import { Inject, Injectable, Logger, Optional } from '@nestjs/common';

import { isApproximateFix } from '@hydromart/platform';

import { DeliveryConfigService } from '../../config/delivery-config.service';
import {
  DepotLookupError,
  InvalidShiftTransitionError,
  NotAtDepotError,
  ShiftAlreadyOpenError,
  ShiftHasActiveDeliveriesError,
  ShiftNotFoundError,
} from '../../domain/errors';
import { haversineMeters } from '../../domain/geo';
import { clampCapturedAt } from '../../domain/offline';
import {
  ShiftStatus,
  acceptsAssignments,
  breakSecondsElapsed,
  breakSecondsRemaining,
  canTransition,
  expectedEndAt,
  isOpen,
  isStale,
} from '../../domain/shift';
import { CustomerNotificationPort } from '../ports/customer-notification.port';
import { DeliveryRepository } from '../ports/delivery.repository';
import { DepotLocationPort } from '../ports/depot-location.port';
import {
  ShiftQuery,
  ShiftRecord,
  ShiftRepository,
  ShiftStatusPatch,
} from '../ports/shift.repository';
import { DELIVERY_TOKENS } from '../tokens';

/** A shift plus the derived numbers the app shows but never stores (design 3b). */
export interface ShiftView extends ShiftRecord {
  breakSecondsRemaining: number;
  acceptsAssignments: boolean;
}

/**
 * Flow plan 5b: the dispatch view answers the whole of "may this courier be handed another
 * delivery" — the same two checks `assign` makes (an open shift that accepts work, and fewer
 * active deliveries than the depot's cap) — so no console re-derives either half. The queue
 * used to call anyone with one delivery "busy" whatever the cap, and the order panel ignored
 * load altogether; both refused clicks the server would have taken, or offered ones it refuses.
 */
export interface DispatchShiftView extends ShiftView {
  activeDeliveries: number;
  maxActiveDeliveries: number;
  canTakeDelivery: boolean;
}

export interface CloseForgottenResult {
  ok: boolean;
  open: number;
  closed: number;
  skippedActive: number;
  notified: number;
  failed: number;
}

@Injectable()
export class ShiftService {
  private static readonly HISTORY_LIMIT = 30;
  /** A shift opened within this long belongs to a courier working now; an older one is backlog. */
  private static readonly NOTIFY_WITHIN_MS = 24 * 60 * 60 * 1000;
  private readonly logger = new Logger(ShiftService.name);

  constructor(
    @Inject(DELIVERY_TOKENS.ShiftRepository) private readonly shifts: ShiftRepository,
    @Inject(DELIVERY_TOKENS.DeliveryRepository) private readonly deliveries: DeliveryRepository,
    @Inject(DELIVERY_TOKENS.DepotLocation) private readonly depots: DepotLocationPort,
    private readonly config: DeliveryConfigService,
    @Optional()
    @Inject(DELIVERY_TOKENS.CustomerNotification)
    private readonly notifications?: CustomerNotificationPort,
  ) {}

  /**
   * Opens a shift after verifying the courier is standing at the depot (design 3a).
   * The GPS gate fails closed — an unverified check-in would open the settlement
   * window for a courier who may not be at the depot at all.
   */
  async checkIn(
    driverId: string,
    depotId: string,
    lat: number,
    lng: number,
    capturedAt?: Date | null,
    /** The phone's own accuracy for that fix, in metres; absent from older apps. */
    accuracyM?: number | null,
  ): Promise<ShiftView> {
    // A check-in queued offline keeps the moment the courier actually stood at the depot —
    // the GPS gate below runs against those same capture-time coordinates.
    const at = clampCapturedAt(capturedAt, new Date(), this.config.offlineMaxAgeHours(depotId));
    const open = await this.shifts.findOpenByDriver(driverId);
    if (open) {
      /*
       * A shift already open AT THIS DEPOT is the replay of a check-in whose answer got
       * lost — the same check-in that rides the offline capture queue, retried because the
       * courier's phone never heard back. `isRetryable` does not retry a 409, so the job
       * was marked failed and the courier was told their shift did not open while it was
       * open on the server. Answered with the shift they already have.
       *
       * A shift open at a DIFFERENT depot is not a replay; it is a courier trying to be in
       * two places, and that must still be refused.
       *
       * CA-4-19: a shift PAST ITS OWN EXPECTED END is not a replay either. A shift has no
       * closer but the courier's own check-out, so a flat battery leaves one open for ever —
       * and this branch handed it straight back the next morning, silently. The courier
       * carried on inside yesterday's shift with yesterday's break quota already spent and
       * today's COD settling against a window that should have closed. Closing it here is
       * also the only closer a forgotten shift has ever had. It closes at the NEW shift's own
       * check-in instant (the one rule every non-courier closer shares, `closeForCourier`):
       * never at expectedEndAt, or COD finished after the scheduled end falls out of every
       * deposit window.
       */
      if (open.depotId !== depotId) throw new ShiftAlreadyOpenError();
      if (!isStale(open.expectedEndAt, new Date())) return this.view(open);
      // Active deliveries do not stop this close: the courier is at the depot, and their old
      // deliveries settle in the new shift when they close them.
      await this.closeForCourier(open, at);
      this.logger.warn(
        `Shift ${open.id} (driver ${driverId}) auto-closed at the next check-in — never checked out`,
      );
    }

    const depot = await this.loadDepot(depotId);
    const distance = haversineMeters(lat, lng, depot.lat, depot.lng);
    const radius = this.config.shiftCheckInRadiusMeters(depotId);
    if (distance > radius) {
      // 2026-11-25: 44 of 56 staff phones held only "Perkiraan" (approximate) — a courier
      // standing in the depot read "1391 m". Android snaps such a fix to a 2 km grid, which gives
      // it away with certainty; Android 16 also has a second pattern off that grid (1256 m, the
      // same metre twice), and only the phone's own accuracy (≥ 1000 m) gives that one away.
      // The same test as the HR punch. Nothing is decided on it: a loose fix inside the radius
      // still opens the shift, exactly as before.
      const approximate = isApproximateFix(lat, lng, accuracyM);
      // What ops count afterwards (a refused check-in is stored nowhere); never the coordinates.
      this.logger.warn(
        `Shift check-in refused outside the depot: driver ${driverId}, depot ${depotId}, ` +
          `${Math.round(distance)} m, radius ${radius} m, accuracy ${accuracyM ?? '?'} m, ` +
          `approximate ${approximate}`,
      );
      throw new NotAtDepotError(distance, radius, approximate);
    }

    const shift = await this.shifts.open({
      driverId,
      depotId,
      checkInLat: lat,
      checkInLng: lng,
      checkInAt: at,
      expectedEndAt: expectedEndAt(at, this.config.shiftLengthHours(depotId)),
    });
    this.logger.log(`Shift ${shift.id} opened by driver ${driverId} at depot ${depotId}`);
    return this.view(shift);
  }

  /**
   * Ends the shift. Any running break is banked first so the total stays honest.
   *
   * C1-B — and it refuses while deliveries are still on the road.
   *
   * Nothing checked. A courier could close the shift with three ASSIGNED deliveries in
   * hand and then finish them: the settlement window had already closed, so the COD they
   * collected afterwards was money the deposit never expected — it simply did not appear.
   * The other half is the courier's own: `/driver` reads the task list off an OPEN shift,
   * so closing it locked them out of the very deliveries they were still holding, with no
   * way back in (the depot has no reopen).
   *
   * The count is the same `countActiveByDriver` dispatch already uses to decide whether a
   * courier is free, so "still on the road" means exactly what it means everywhere else:
   * ASSIGNED, PICKED_UP, ON_DELIVERY. Failing or rescheduling a delivery clears it — those
   * are the ways out that already exist and the message names them.
   */
  async checkOut(driverId: string, id: string, lat: number, lng: number): Promise<ShiftView> {
    const shift = await this.ownedOpenShift(driverId, id);
    this.assertTransition(shift.status, ShiftStatus.ENDED);
    const active = await this.deliveries.countActiveByDriver(driverId);
    if (active > 0) {
      throw new ShiftHasActiveDeliveriesError(active);
    }
    const now = new Date();
    const patched = await this.shifts.patchStatus(id, {
      ...this.bankRunningBreak(shift, now),
      status: ShiftStatus.ENDED,
      checkOutAt: now,
      checkOutLat: lat,
      checkOutLng: lng,
    });
    this.logger.log(`Shift ${id} closed by driver ${driverId}`);
    return this.view(patched);
  }

  /**
   * ONLINE / BREAK / OFFLINE (design 3b). Leaving BREAK banks the elapsed seconds.
   * Going over quota is recorded, not blocked — see domain/shift.ts.
   */
  async setStatus(driverId: string, id: string, to: ShiftStatus): Promise<ShiftView> {
    const shift = await this.ownedOpenShift(driverId, id);
    // ENDED is only reachable through checkOut — it needs the check-out coordinates,
    // and letting it in here would close a shift with no proof of where.
    if (to === ShiftStatus.ENDED) {
      throw new InvalidShiftTransitionError(shift.status, to);
    }
    this.assertTransition(shift.status, to);
    const now = new Date();

    const patch: ShiftStatusPatch = { status: to };
    if (to === ShiftStatus.BREAK) {
      patch.breakStartedAt = now;
    } else {
      Object.assign(patch, this.bankRunningBreak(shift, now));
    }
    return this.view(await this.shifts.patchStatus(id, patch));
  }

  async current(driverId: string): Promise<ShiftView | null> {
    const shift = await this.shifts.findOpenByDriver(driverId);
    return shift ? this.view(shift) : null;
  }

  async history(driverId: string): Promise<ShiftView[]> {
    const shifts = await this.shifts.listByDriver(driverId, ShiftService.HISTORY_LIMIT);
    return shifts.map((s) => this.view(s));
  }

  /** Dispatch view (cap: tracking) — who is on shift at a depot, and who can take more. */
  async search(query: ShiftQuery): Promise<DispatchShiftView[]> {
    const shifts = await this.shifts.search(query);
    const active = await this.deliveries.countActiveByDrivers([
      ...new Set(shifts.map((s) => s.driverId)),
    ]);
    return shifts.map((s) => {
      const view = this.view(s);
      const activeDeliveries = active.get(s.driverId) ?? 0;
      const maxActiveDeliveries = this.capFor(s);
      return {
        ...view,
        activeDeliveries,
        maxActiveDeliveries,
        canTakeDelivery: view.acceptsAssignments && activeDeliveries < maxActiveDeliveries,
      };
    });
  }

  /**
   * A courier's active-order cap: the cap of the depot they are on SHIFT at (owner decision
   * 2026-11-19). The dispatch view, `assign` and the courier app's settings all read it here,
   * so the three cannot disagree again.
   */
  capFor(shift: Pick<ShiftRecord, 'depotId'>): number {
    return this.config.maxActiveDeliveriesPerDriver(shift.depotId);
  }

  /**
   * The courier's open shift if they may be handed a new delivery (checked in and ONLINE),
   * else null. Called by DeliveryService.assign — it is what makes the settlement window
   * airtight (every delivered order falls inside exactly one shift).
   */
  /*
   * Renamed from `isAvailable` on purpose, and the rename is the point.
   *
   * Every delivery must fall inside exactly one shift, or the end-of-shift COD settlement
   * has orders it cannot account for. A second way of handing a courier an order — the
   * self-claim below — has to ask this same question, and a name as vague as "is available"
   * is one somebody assumes has already been asked. `assignableShift` says what it decides,
   * so a place that forgot to ask fails to compile rather than shipping a delivery outside
   * every shift.
   *
   * It answers with the shift itself (or null): the active-order cap is the cap of the depot
   * the courier is on shift at (owner decision 2026-11-19), the same one `canTakeDelivery`
   * shows dispatch.
   */
  async assignableShift(driverId: string): Promise<ShiftRecord | null> {
    const shift = await this.shifts.findOpenByDriver(driverId);
    return shift != null && acceptsAssignments(shift.status) ? shift : null;
  }

  private async loadDepot(depotId: string) {
    let depot;
    try {
      depot = await this.depots.find(depotId);
    } catch (error) {
      this.logger.error(`Depot lookup failed for ${depotId}: ${(error as Error).message}`);
      throw new DepotLookupError();
    }
    if (!depot) {
      throw new DepotLookupError();
    }
    return depot;
  }

  /**
   * The nightly closer (crontab 23:55 WIB, owner 4 Dec). A shift nobody closed blocked the
   * courier's deposit (submit needs ENDED) and kept them "available" to dispatch overnight.
   * A shift whose courier still holds deliveries on the road is left open: closing it would
   * lock them out of those deliveries (`/driver` reads tasks off an open shift); their next
   * check-in closes it instead. `ok` is false only when a shift failed and none closed (J7, as
   * every sweep): a skipped or courier-closed shift is not an accomplishment.
   */
  async closeForgotten(now: Date = new Date()): Promise<CloseForgottenResult> {
    const open = await this.shifts.listOpen(now);
    const result: CloseForgottenResult = {
      ok: true,
      open: open.length,
      closed: 0,
      skippedActive: 0,
      notified: 0,
      failed: 0,
    };
    for (const shift of open) {
      try {
        if ((await this.deliveries.countActiveByDriver(shift.driverId)) > 0) {
          result.skippedActive++;
          this.logger.warn(
            `Shift ${shift.id} (driver ${shift.driverId}) left open at the nightly close: deliveries still on the road`,
          );
          continue;
        }
        if (!(await this.closeForCourier(shift, now))) continue; // the courier's own close won
        result.closed++;
        this.logger.warn(
          `Shift ${shift.id} (driver ${shift.driverId}) auto-closed at ${now.toISOString()} — never checked out`,
        );
        if (
          now.getTime() - shift.checkInAt.getTime() <= ShiftService.NOTIFY_WITHIN_MS &&
          (await this.notifyAutoClosed(shift))
        ) {
          result.notified++;
        }
      } catch (e) {
        result.failed++;
        this.logger.error(`Shift ${shift.id} could not be auto-closed: ${(e as Error).message}`);
      }
    }
    result.ok = result.failed === 0 || result.closed > 0;
    return result;
  }

  /**
   * The one close rule for every closer that is not the courier (the nightly sweep, the next
   * check-in). The window ends when the shift is CLOSED, never at `expectedEndAt`: COD from a
   * delivery finished after the scheduled end is owed in this shift's deposit (`owedFor`), and
   * ending the window early let it fall outside every deposit. A running break is banked only
   * up to the scheduled end, so a break nobody ended does not become hours of break. The
   * check-out coordinates stay null, which is how an auto-close is told from a courier's own.
   * Compare-and-set: false = the courier closed it first.
   */
  private closeForCourier(shift: ShiftRecord, at: Date): Promise<boolean> {
    const closeAt = at < shift.checkInAt ? shift.checkInAt : at;
    const breakUntil = closeAt < shift.expectedEndAt ? closeAt : shift.expectedEndAt;
    return this.shifts.closeIfOpen(shift.id, {
      ...this.bankRunningBreak(shift, breakUntil),
      status: ShiftStatus.ENDED,
      checkOutAt: closeAt,
    });
  }

  private async notifyAutoClosed(shift: ShiftRecord): Promise<boolean> {
    const phone = this.config.opsAlertPhone; // the row's phone column; the push goes to the account (driverId)
    if (!this.notifications || !phone) {
      this.logger.warn(`Shift ${shift.id} auto-closed — no notification path to tell the courier`);
      return false;
    }
    try {
      await this.notifications.notify(
        'COURIER_SHIFT_AUTO_CLOSED',
        phone,
        { shiftId: shift.id },
        shift.driverId,
      );
      return true;
    } catch (e) {
      this.logger.warn(`Auto-close push for shift ${shift.id} failed: ${(e as Error).message}`);
      return false;
    }
  }

  /** Adds a running break's elapsed seconds to the total and clears the marker. */
  private bankRunningBreak(shift: ShiftRecord, now: Date): Partial<ShiftStatusPatch> {
    if (shift.status !== ShiftStatus.BREAK) {
      return {};
    }
    return {
      breakSecondsUsed: shift.breakSecondsUsed + breakSecondsElapsed(shift.breakStartedAt, now),
      breakStartedAt: null,
    };
  }

  private async ownedOpenShift(driverId: string, id: string): Promise<ShiftRecord> {
    const shift = await this.shifts.findById(id);
    // A shift that is not this driver's is reported as missing, not forbidden — a
    // courier has no business learning another courier's shift ids exist.
    if (!shift || shift.driverId !== driverId || !isOpen(shift.status)) {
      throw new ShiftNotFoundError();
    }
    return shift;
  }

  private assertTransition(from: ShiftStatus, to: ShiftStatus): void {
    if (!canTransition(from, to)) {
      throw new InvalidShiftTransitionError(from, to);
    }
  }

  /*
   * CA-4-23. `breakSecondsUsed` is the BANKED total — it only moves when a break ends. So
   * while a courier was actually on their break, the number on their screen sat at the full
   * remaining quota and did not tick down; it jumped, all at once, the moment they came
   * back. The one time the figure is being read is the one time it was stale.
   *
   * `breakSecondsElapsed` already exists and this service already uses it when banking a
   * running break (`bankRunningBreak`, and `closeForCourier` through it). The read side simply
   * never asked. Adding the running seconds here keeps one definition of "used" for both.
   */
  private view(shift: ShiftRecord, now: Date = new Date()): ShiftView {
    return {
      ...shift,
      breakSecondsRemaining: breakSecondsRemaining(
        shift.breakSecondsUsed + breakSecondsElapsed(shift.breakStartedAt, now),
        this.config.shiftBreakQuotaMinutes(shift.depotId),
      ),
      acceptsAssignments: acceptsAssignments(shift.status),
    };
  }
}
