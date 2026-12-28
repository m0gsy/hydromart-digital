import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AuthenticatedUser,
  DeviceIntegrityToken,
  DeviceIntegrityVerdict,
  ImportSummary,
  assertDepotAccess,
  depotScopeIds,
  localDayKey,
  localMinutesOfDay,
  runImport,
} from '@hydromart/platform';

import { Attendance, AttendanceStatus, Employee, Prisma } from '../../../prisma/generated/client';
import { HrConfigService } from '../../config/hr-config.service';
import { addDays, depotOn } from '../../domain/depot-on';
import { calendarDayText } from '../../domain/calendar';
import { Geofence, geofenceEnabled, isApproximateFix, withinGeofence } from '../../domain/geofence';
import { latenessFor } from '../../domain/lateness';
import {
  assignmentInForce,
  parseRotationPattern,
  resolveShiftStart,
  shiftIdForDay,
} from '../../domain/shift-rotation';
import { storeFrame } from '../../infrastructure/storage/upload-frame';
import { PHOTO_STAMP_PORT, PhotoStampPort } from '../ports/photo-stamp.port';
import { ATTENDANCE_REPOSITORY, AttendanceRepository } from '../ports/attendance.repository';
import { hrStorageKey } from '../storage-key';
import {
  FACE_VERIFIER,
  FaceEngineUnavailableError,
  FaceNotEnrolledError,
  FaceVerifier,
  FaceVerifyResult,
} from '../ports/face-verifier.port';
import {
  FACE_EMBEDDING_REPOSITORY,
  FaceEmbeddingRepository,
} from '../ports/face-embedding.repository';
import { EMPLOYEE_REPOSITORY, EmployeeRepository } from '../ports/employee.repository';
import { PAYROLL_REPOSITORY, PayrollRepository } from '../ports/payroll.repository';
import { STORAGE_PORT, StoragePort } from '../ports/storage.port';
import { SHIFT_REPOSITORY, ShiftRepository } from '../ports/shift.repository';
import { NOTIFICATION_PORT, NotificationPort } from '../ports/notification.port';
import {
  DEPOT_ASSIGNMENT_REPOSITORY,
  DepotAssignmentRepository,
} from '../ports/depot-assignment.repository';
import { DEPOT_DIRECTORY_PORT, DepotDirectoryPort } from '../ports/depot-directory.port';
import { DEVICE_INTEGRITY_PORT } from '../ports/device-integrity.port';
import { assertNotSelf } from './assert-not-self';

export interface FacePunch {
  image: Buffer;
  photoUrl: string | null;
  lat: number;
  lng: number;
  /** The phone's own accuracy for that fix, in metres; absent from older clients. */
  accuracyM?: number | null;
  /** Device time for a punch queued offline; null for a live punch. */
  capturedAt?: Date | null;
  /** For the photo stamp only; absent from older clients. */
  altitudeM?: number | null;
  headingDeg?: number | null;
  /** The app confirmed the fix is not from a fake-GPS app. */
  locationChecked?: boolean;
  /** F-005: absent unless the staff app sent one. */
  integrity?: DeviceIntegrityToken | null;
}

@Injectable()
export class AttendanceService {
  private readonly logger = new Logger(AttendanceService.name);

  constructor(
    @Inject(ATTENDANCE_REPOSITORY) private readonly repo: AttendanceRepository,
    @Inject(FACE_VERIFIER) private readonly verifier: FaceVerifier,
    @Inject(FACE_EMBEDDING_REPOSITORY) private readonly faces: FaceEmbeddingRepository,
    @Inject(EMPLOYEE_REPOSITORY) private readonly employees: EmployeeRepository,
    private readonly config: HrConfigService,
    @Optional() @Inject(STORAGE_PORT) private readonly storage?: StoragePort,
    @Optional() @Inject(SHIFT_REPOSITORY) private readonly shifts?: ShiftRepository,
    // Last: absent (specs, or the feature off) every punch is judged at the live depot.
    @Optional()
    @Inject(DEPOT_ASSIGNMENT_REPOSITORY)
    private readonly depotLedger?: DepotAssignmentRepository,
    // Only the history import asks it: a month whose slip is closed is not rewritten.
    @Optional() @Inject(PAYROLL_REPOSITORY) private readonly payrolls?: PayrollRepository,
    @Optional() @Inject(NOTIFICATION_PORT) private readonly notifications?: NotificationPort,
    // Where a depot stands, for a fence HR switched on without placing a point. Absent, only
    // HR's own point fences.
    @Optional() @Inject(DEPOT_DIRECTORY_PORT) private readonly directory?: DepotDirectoryPort,
    @Optional() @Inject(PHOTO_STAMP_PORT) private readonly photoStamp?: PhotoStampPort,
    @Optional() @Inject(DEVICE_INTEGRITY_PORT) private readonly integrity?: DeviceIntegrityVerdict,
  ) {}

  /**
   * The depot an employee worked at on a local day.
   *
   * The sweep moves the live depot within a quarter hour of midnight, so a punch in those
   * minutes - or one queued offline and synced after the loan ended - would otherwise be
   * stamped, fenced and judged at the wrong depot. Off, or with no ledger, this is exactly
   * the live depot: nothing changes until the feature is switched on.
   */
  private async workDepotOn(employee: Employee, localDay: string): Promise<string | null> {
    if (!this.config.depotAssignmentEnabled || !this.depotLedger) return employee.depotId;
    const moves = await this.depotLedger.timelineFor(employee.id);
    if (moves.length === 0) return employee.depotId;
    return depotOn({ homeDepotId: employee.homeDepotId, depotId: employee.depotId }, moves, localDay);
  }

  /**
   * Who may touch a stored attendance row. With the feature on, the depot the day was
   * WORKED at decides (the destination's manager runs a lent employee's days); off, the live
   * depot decides as it always did.
   */
  private rowDepot(employee: Employee, row: Attendance): string | null {
    return this.config.depotAssignmentEnabled ? (row.depotId ?? employee.depotId) : employee.depotId;
  }

  private assertRowAccess(user: AuthenticatedUser, employee: Employee, row: Attendance): void {
    assertDepotAccess(user, this.rowDepot(employee, row));
  }

  /**
   * The newest check-in still waiting for its check-out, no more than a day old: what a
   * night shift closes after midnight, when today's date holds no row at all.
   */
  private async openRowBefore(
    employeeId: string,
    at: Date,
    punch: FacePunch,
  ): Promise<Attendance | null> {
    const today = localDayKey(at, this.config.timeZone);
    const { rows } = await this.repo.list({
      employeeId,
      from: new Date(`${addDays(today, -1)}T00:00:00.000Z`),
      to: new Date(`${today}T00:00:00.000Z`),
      skip: 0,
      take: 5,
    });
    // A replay of the check-out that already closed last night's shift: that row, not a 400.
    const own = rows.find(
      (r) =>
        r.checkInAt &&
        this.isSameCheckOut(r, punch, AttendanceService.checkOutInstant(at, r.checkInAt)),
    );
    if (own) return own;
    const open = rows
      .filter(
        (r) =>
          r.checkInAt &&
          !r.checkOutAt &&
          r.checkInAt.getTime() <= at.getTime() &&
          at.getTime() - r.checkInAt.getTime() <= 24 * 3_600_000,
      )
      .sort((a, b) => (b.checkInAt as Date).getTime() - (a.checkInAt as Date).getTime());
    return open[0] ?? null;
  }

  async checkIn(
    user: AuthenticatedUser,
    punch: FacePunch,
    now: Date = new Date(),
  ): Promise<Attendance> {
    const employee = await this.resolveSelf(user);
    // Face plan PR-2: everything that needs no face is settled BEFORE the face is checked, so a NEO
    // hit is spent only on a punch that can be recorded — not on a replay of one that already was,
    // a second check-in, a punch past the offline age limit or one outside the geofence.
    // `claimed` is offlineAt() without its age refusal: a replay is answered however late it comes.
    const claimed = punch.capturedAt
      ? new Date(Math.min(punch.capturedAt.getTime(), now.getTime()))
      : now;
    const existing = await this.repo.findByEmployeeAndDate(
      employee.id,
      this.localParts(claimed, this.config.timeZone).workDate,
    );
    // Any row for the day stops a new one: (employeeId, workDate) is unique, so a row with no
    // check-in (approved leave, an HR entry) used to fail the write below with a 500 every time.
    if (existing) {
      /*
       * The replay of a punch that already landed.
       *
       * The face punch rides the offline capture queue (apps/web/src/lib/offline-queue.ts),
       * and the queue retries a job it never got an answer for — including the answer lost
       * AFTER this row was written. That retry used to get "Sudah check-in hari ini", a 400,
       * which `isRetryable` in that file correctly does not retry: the job was marked failed
       * and the employee was told their attendance did not record while it had. It is matched
       * on the phone's capturedAt as sent (see isSameCheckIn); a punch with no capturedAt is a
       * live one, and a second live punch is a genuine second attempt that is still refused.
       */
      return this.alreadyCheckedIn(existing, punch, claimed);
    }
    this.assertRealLocation(punch);

    // The moment of the punch comes first: the geofence is the one of the depot worked at on THAT
    // day, and that cannot be known before the day is.
    const offlineAt = this.offlineAt(punch, now, employee.depotId);
    const at = offlineAt ?? now;
    const { workDate, minutesOfDay } = this.localParts(at, this.config.timeZone);
    const workDepotId = await this.workDepotOn(employee, localDayKey(at, this.config.timeZone));
    const { holdForReview } = await this.geofenceOutcome(
      { id: employee.id, depotId: workDepotId },
      user,
      punch,
    );
    // Photo-only attendance: nobody's face is matched, so there is no score and nothing to wait on.
    const photoOnly = this.config.photoOnlyAttendance;
    const score = photoOnly ? null : await this.assertFace(employee, punch);

    // Late is measured against THIS employee's shift for THIS day (C3), falling back to the
    // depot's shift and then config — so anyone HR has not assigned is judged exactly as
    // before this existed.
    const startMinutes = this.parseHHMM(await this.shiftStartFor(employee, workDate, workDepotId));
    const { late, lateMinutes } = latenessFor({
      minutesOfDay,
      startMinutes,
      toleranceMinutes: this.config.lateToleranceMinutes(workDepotId),
    });
    const { photoUrl, clientPhoto } = await this.frameFor(punch, score, employee.id, at, 'in');

    // A punch that reached us within the auto-accept window is indistinguishable from a live
    // one — face and geofence were re-checked here either way, and the clock gap is trivial.
    // Only a punch that sat on the device long enough for its clock to matter goes to HR.
    const stale =
      offlineAt !== null &&
      now.getTime() - offlineAt.getTime() >
        this.config.offlineAutoAcceptMinutes(workDepotId) * 60_000;

    // A punch the face engine could not judge (score null) is held for HR the same way.
    const unjudged = score === null && !photoOnly;
    const status = stale || holdForReview || unjudged ? 'PENDING' : late ? 'LATE' : 'PRESENT';
    let created: Attendance;
    try {
      created = await this.repo.create({
        employeeId: employee.id,
        depotId: workDepotId,
        workDate,
        checkInAt: at,
        checkInPhotoUrl: photoUrl,
        checkInScore: score,
        checkInLat: punch.lat,
        checkInLng: punch.lng,
        lateMinutes,
        status,
        checkInClientAt: punch.capturedAt ?? null,
      });
    } catch (err) {
      /*
       * The twin that arrives while the first punch is still in flight (Sentry 2026-11-18): the
       * queue's retry of a request whose answer it never got, or a double tap. Both read "no row
       * yet" above — the face check and the photo upload sit between that read and this write —
       * and (employeeId, workDate) is unique, so the second write fails. Answer it as if it had
       * arrived a moment later, instead of as a 500 carrying the Prisma error.
       */
      // The row was never written, so a frame THIS request stored belongs to nothing and the
      // retention sweep (which reads rows) would never find it. A client-uploaded photo is left
      // alone: the twin's row may point at the very same one.
      if (photoUrl && !clientPhoto) {
        await this.storage?.remove(photoUrl).catch((e: unknown) =>
          this.logger.warn(`Check-in frame ${photoUrl} left behind: ${String(e)}`),
        );
      }
      const twin =
        err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
          ? await this.repo.findByEmployeeAndDate(employee.id, workDate).catch(() => null)
          : null;
      if (twin) return this.alreadyCheckedIn(twin, punch, at);
      throw err;
    }
    void this.noteIntegrity(created.id, 'in', punch);
    // HR-18: an offline punch is recorded at the DEVICE's minute. Face and geofence were checked
    // live, so the person was there - but the minute is the device's claim, and inside the
    // auto-accept window nothing said so. Leave the gap on the row's trail where HR already looks.
    if (offlineAt !== null) await this.noteDeviceClock(created.id, offlineAt, now);
    // Only a punch that stands as LATE: one held for review (PENDING) has no verdict yet,
    // and a replayed punch returned above before reaching here.
    if (status === 'LATE') await this.notifyLate(employee, lateMinutes, workDate);
    return created;
  }

  /**
   * F-005: after the punch, beside the person's way. Google can take seconds, and its answer changes
   * nothing about this punch: it is on record for whoever has a reason to doubt one.
   */
  private async noteIntegrity(id: string, which: 'in' | 'out', punch: FacePunch): Promise<void> {
    if (!punch.integrity || !this.integrity) return;
    try {
      await this.repo.noteIntegrity(id, which, await this.integrity(punch.integrity));
    } catch (e) {
      this.logger.warn(`Device check of punch ${id} was not recorded: ${(e as Error).message}`);
    }
  }

  /**
   * The day's row is already there: this punch's own replay gets it back, anything else is
   * refused. `offlineAt` is `min(capturedAt, now)`, so a queued punch replaying the same
   * `capturedAt` computes the same instant to the millisecond; a punch with no `capturedAt` is
   * a live one, and a second live punch is a genuine second attempt.
   */
  private alreadyCheckedIn(existing: Attendance, punch: FacePunch, at: Date): Attendance {
    if (!existing.checkInAt) {
      throw new BadRequestException(
        existing.status === 'LEAVE'
          ? 'Hari ini tercatat cuti. Minta HR membatalkan cuti hari ini bila Anda masuk kerja.'
          : 'Hari ini sudah tercatat tanpa jam masuk. Minta HR mengoreksi absensi Anda.',
      );
    }
    if (this.isSameCheckIn(existing, punch, at)) return existing;
    throw new BadRequestException('Sudah check-in hari ini');
  }

  /**
   * This punch's own check-in? The stored check-in is min(capturedAt, server time), so when the
   * phone's clock ran ahead a replay could not recognise itself from it and was told "Sudah
   * check-in hari ini" for a punch that had landed. So the phone's capturedAt as sent decides
   * whenever the row kept it; the stored instant only for rows from before it was kept — a
   * different punch that happens to clamp to the same instant is not this one.
   */
  private isSameCheckIn(row: Attendance, punch: FacePunch, at: Date): boolean {
    if (!punch.capturedAt || !row.checkInAt) return false;
    return row.checkInClientAt
      ? row.checkInClientAt.getTime() === punch.capturedAt.getTime()
      : row.checkInAt.getTime() === at.getTime();
  }

  /** The check-out twin of isSameCheckIn, same rule. `at` is the instant this punch would store. */
  private isSameCheckOut(row: Attendance, punch: FacePunch, at: Date): boolean {
    if (!punch.capturedAt || !row.checkOutAt) return false;
    return row.checkOutClientAt
      ? row.checkOutClientAt.getTime() === punch.capturedAt.getTime()
      : row.checkOutAt.getTime() === at.getTime();
  }

  /** The instant an offline check-out stores: its claim, floored at the check-in it closes. */
  private static checkOutInstant(claimed: Date, checkInAt: Date): Date {
    return new Date(Math.max(claimed.getTime(), checkInAt.getTime()));
  }

  /** Clock skew below this is not worth a trail entry. */
  private static readonly SKEW_MS = 2 * 60_000;

  private async noteDeviceClock(attendanceId: string, deviceAt: Date, now: Date): Promise<void> {
    const gap = now.getTime() - deviceAt.getTime();
    if (gap < AttendanceService.SKEW_MS) return;
    try {
      await this.repo.recordAdjustment({
        attendanceId,
        reason: `Waktu perangkat dipakai: check-in dicatat ${Math.round(gap / 60_000)} menit sebelum diterima server`,
        before: { receivedAt: now.toISOString() },
        after: { checkInAt: deviceAt.toISOString() },
        approvedBy: null,
      });
    } catch (e) {
      this.logger.warn(`device-clock note for ${attendanceId} failed: ${(e as Error).message}`);
    }
  }

  /**
   * One notice per employee and day for each of these: a punch told as late at check-in can be held at
   * check-out and approved as late afterwards, and both paths say the same thing. `workDate` is the local
   * day stored as UTC midnight, so its ISO date is the day.
   */
  private static noticeKey(kind: 'late' | 'rejected', employeeId: string, workDate: Date): string {
    // tz-ok: workDate is already the business-zone day, stored as UTC midnight
    return `attendance-${kind}:${employeeId}:${workDate.toISOString().slice(0, 10)}`;
  }

  /** Tell the employee their own check-in counted as late. Fail-soft: the punch is saved. */
  private async notifyLate(
    employee: { id: string; phone: string; fullName: string; authSubjectId?: string | null },
    lateMinutes: number,
    workDate: Date,
  ): Promise<void> {
    if (!this.notifications || !employee.authSubjectId) return;
    try {
      await this.notifications.notify(
        'ATTENDANCE_LATE',
        employee.phone,
        {
          name: employee.fullName,
          minutes: String(lateMinutes),
          // workDate is the LOCAL day already, stored as UTC midnight (see localParts): read in UTC.
          date: calendarDayText(workDate),
        },
        employee.authSubjectId,
        null,
        AttendanceService.noticeKey('late', employee.id, workDate),
      );
    } catch (e) {
      this.logger.warn(`Late notice for ${employee.id} failed: ${(e as Error).message}`);
    }
  }

  /** Tell the employee HR did not approve their held punch, so the day counts as absent. Fail-soft. */
  private async notifyRejected(
    employee: { id: string; phone: string; fullName: string; authSubjectId?: string | null },
    workDate: Date,
  ): Promise<void> {
    if (!this.notifications || !employee.authSubjectId) return;
    try {
      await this.notifications.notify(
        'ATTENDANCE_REJECTED',
        employee.phone,
        { name: employee.fullName, date: calendarDayText(workDate) },
        employee.authSubjectId,
        null,
        AttendanceService.noticeKey('rejected', employee.id, workDate),
      );
    } catch (e) {
      this.logger.warn(`Rejection notice for ${employee.id} failed: ${(e as Error).message}`);
    }
  }

  async checkOut(
    user: AuthenticatedUser,
    punch: FacePunch,
    now: Date = new Date(),
  ): Promise<Attendance> {
    const employee = await this.resolveSelf(user);
    // Face plan PR-2, as in checkIn: the row and every refusal that needs no face come first.
    const claimed = punch.capturedAt
      ? new Date(Math.min(punch.capturedAt.getTime(), now.getTime()))
      : now;
    const { workDate } = this.localParts(claimed, this.config.timeZone);
    // Today's row first (the ordinary day shift). Failing that, the row from the evening before:
    // a night shift closes after midnight, and looking only at today's date answered "Belum
    // check-in" to everyone who worked past it.
    const todays = await this.repo.findByEmployeeAndDate(employee.id, workDate);
    const row = todays?.checkInAt ? todays : await this.openRowBefore(employee.id, claimed, punch);
    if (!row?.checkInAt) {
      throw new BadRequestException('Belum check-in hari ini');
    }
    // Floored at check-in and capped at server time, so an offline check-out can only ever report
    // a shorter shift than the reconnect moment — it needs no HR approval.
    const at = punch.capturedAt ? AttendanceService.checkOutInstant(claimed, row.checkInAt) : now;
    if (row.checkOutAt) {
      // Same replay rule as `checkIn` above, and for the same queue.
      if (this.isSameCheckOut(row, punch, at)) return row;
      throw new BadRequestException('Sudah check-out hari ini');
    }
    this.assertRealLocation(punch);
    this.offlineAt(punch, now, employee.depotId); // refuses a punch past the offline age limit
    // Fenced by the depot the shift was STAMPED with at check-in, not whatever the live row
    // says now: closing a shift that began before the sweep moved someone is that shift's depot.
    const { holdForReview } = await this.geofenceOutcome(
      { id: employee.id, depotId: row.depotId ?? employee.depotId },
      user,
      punch,
    );
    const photoOnly = this.config.photoOnlyAttendance;
    const score = photoOnly ? null : await this.assertFace(employee, punch);

    const workingMinutes = Math.max(
      0,
      Math.round((at.getTime() - row.checkInAt.getTime()) / 60000),
    );
    const { photoUrl, clientPhoto } = await this.frameFor(punch, score, employee.id, at, 'out');
    const updated = await this.repo.patchCheckOut(row.id, {
      checkOutAt: at,
      checkOutPhotoUrl: photoUrl,
      checkOutScore: score,
      checkOutLat: punch.lat,
      checkOutLng: punch.lng,
      workingMinutes,
      checkOutClientAt: punch.capturedAt ?? null,
    });
    if (!updated) {
      /*
       * The twin in flight: the other copy of this check-out closed the row while this one was at
       * the face engine (the close only writes an OPEN row, so it cannot be overwritten). The frame
       * this request stored belongs to no row now; answer as the replay this is, or refuse.
       */
      if (photoUrl && !clientPhoto) {
        await this.storage?.remove(photoUrl).catch((e: unknown) =>
          this.logger.warn(`Check-out frame ${photoUrl} left behind: ${String(e)}`),
        );
      }
      const closed = await this.repo.findById(row.id);
      if (closed && this.isSameCheckOut(closed, punch, at)) return closed;
      throw new BadRequestException('Sudah check-out hari ini');
    }
    void this.noteIntegrity(row.id, 'out', punch);
    // A check-out taken away from every supervised site puts the whole day in front of HR,
    // not just the closing punch — the day is what payroll counts. Already-PENDING days stay
    // where they are rather than being re-queued. A check-out the engine could not judge sends a
    // counted day (PRESENT/LATE) to HR too, unless HR already ruled on this day from the queue:
    // re-queueing an approved day would pull it out of a payroll HR believes settled. Its frame
    // still shows on the day as "not verified". A rejected day (ABSENT) stays rejected.
    const heldByEngine =
      !photoOnly &&
      score === null &&
      (updated.status === 'PRESENT' || updated.status === 'LATE') &&
      !(await this.ruledFromQueue(row.id));
    /*
     * HR-2: a gap this long is far more likely a forgotten check-out than a shift, and it used to be
     * paid as worked time and as overtime (a night's open row closed the next morning read 20+ hours).
     * The day waits for HR instead, with `workingMinutes` kept on the row for the decision. Unlike
     * the engine hold above it does not defer to an earlier ruling from the queue: that ruling was
     * made before this length existed. Only a counted day is queued: a PENDING one is already
     * waiting, and a rejected one (ABSENT) stays rejected.
     */
    const overlong =
      this.exceedsMaxShift(workingMinutes) && (updated.status === 'PRESENT' || updated.status === 'LATE');
    if ((holdForReview && updated.status !== 'PENDING') || heldByEngine || overlong) {
      const held = await this.repo.patchStatus(row.id, 'PENDING');
      if (overlong) await this.noteOverlongShift(updated, held, workingMinutes);
      return held;
    }
    return updated;
  }

  /**
   * HR-2: is this check-in to check-out gap past what is paid as a shift? Strictly past: a shift of
   * exactly the cap is still a shift. The one place the rule is read, for the punch and for HR's own
   * correction alike.
   */
  private exceedsMaxShift(workingMinutes: number): boolean {
    return workingMinutes > this.config.maxShiftHours * 60;
  }

  /**
   * Why the day is waiting, on the row's own trail where HR already looks. No approver: this is the
   * system holding it, not a decision (so `ruledFromQueue` does not read it as one). Fail-soft: the
   * punch is saved either way.
   */
  private async noteOverlongShift(before: Attendance, after: Attendance, minutes: number): Promise<void> {
    try {
      await this.repo.recordAdjustment({
        attendanceId: after.id,
        reason:
          `Shift ${Math.floor(minutes / 60)} jam ${minutes % 60} menit melebihi batas ` +
          `${this.config.maxShiftHours} jam: ditahan sampai HR memutuskan`,
        before: snapshot(before),
        after: snapshot(after),
        approvedBy: null,
      });
    } catch (e) {
      this.logger.warn(`long-shift note for ${after.id} failed: ${(e as Error).message}`);
    }
  }

  /**
   * Device capture time for an offline punch, clamped so a wrong or hostile clock cannot
   * backdate further than the offline window really was. Null for a live punch.
   */
  private offlineAt(punch: FacePunch, now: Date, depotId: string | null): Date | null {
    if (!punch.capturedAt) return null;
    const maxAgeMs = this.config.offlineMaxAgeHours(depotId) * 3_600_000;
    if (punch.capturedAt.getTime() < now.getTime() - maxAgeMs) {
      // The phone recognises this sentence and tries again later (refusedAsTooOld, offline-queue.ts).
      throw new BadRequestException('Absen offline sudah terlalu lama. Minta entri manual ke HR.');
    }
    return new Date(Math.min(punch.capturedAt.getTime(), now.getTime()));
  }

  /** HR decides a punch left PENDING by a late offline sync. Approval keeps the recorded lateness. */
  async decide(
    user: AuthenticatedUser,
    id: string,
    decision: 'APPROVE' | 'REJECT',
    note?: string,
  ): Promise<Attendance> {
    const row = await this.repo.findById(id);
    if (!row) throw new NotFoundException('Data absensi tidak ditemukan');
    assertDepotAccess(user, row.depotId);
    // HR-1: a day is not approved or rejected by the person it pays, whatever their role.
    const employee = await this.employees.findById(row.employeeId);
    if (!employee) throw new NotFoundException('Karyawan tidak ditemukan');
    assertNotSelf(user, employee, undefined, 'memutuskan absen');
    if (row.status !== 'PENDING') {
      throw new BadRequestException('Absen ini sudah diputuskan');
    }
    // Rejected rows become ABSENT rather than disappearing: the unique key stays taken so the
    // same punch cannot be quietly re-queued, and the absence deduction applies as it should.
    const status: AttendanceStatus =
      decision === 'APPROVE' ? (row.lateMinutes > 0 ? 'LATE' : 'PRESENT') : 'ABSENT';
    const updated = await this.repo.patchStatus(row.id, status);
    // The trail names why the punch was held: a punch with a frame and no score is one the
    // face engine could not judge (2026-11-18), not a late offline sync. In photo-only mode no
    // punch has a score, so its absence says nothing about why the day was held.
    const unverified =
      !this.config.photoOnlyAttendance &&
      ((row.checkInScore === null && Boolean(row.checkInPhotoUrl)) ||
        (row.checkOutScore === null && Boolean(row.checkOutPhotoUrl)));
    // HR-2: a day held for the length of its shift is decided on that, whatever else about the punch.
    const overlong = row.workingMinutes != null && this.exceedsMaxShift(row.workingMinutes);
    const why = overlong
      ? 'Shift melebihi batas jam'
      : unverified
        ? 'Wajah belum diverifikasi'
        : 'Absen offline';
    await this.repo.recordAdjustment({
      attendanceId: row.id,
      reason: note?.trim() || `${why}: ${decision}`,
      before: snapshot(row),
      after: snapshot(updated),
      approvedBy: user.sub,
    });
    // The employee is told what HR decided, after the trail is written (the record comes first, the notice
    // is fail-soft): a late punch that stands as late (a held punch sends no notice when it is taken, and one
    // that was told at check-in is not told again), or a rejection that makes the day an absence. An approval
    // that is on time is no news.
    if (decision === 'REJECT') await this.notifyRejected(employee, row.workDate);
    else if (status === 'LATE') await this.notifyLate(employee, row.lateMinutes, row.workDate);
    return updated;
  }

  /**
   * The fence a punch at this depot is measured against. On when its radius is above 0; the
   * centre is HR's point when both halves are set, else the depot's own master coordinates —
   * one place per depot, the one the courier fence reads. With neither (depot-service cannot
   * say) the fence is off for this punch: the GPS is recorded, nobody is locked out on a
   * lookup. A null depot (the network) has no place of its own.
   */
  private async fenceFor(depotId: string | null): Promise<Geofence> {
    const g = this.config.geofence(depotId);
    if (g.radiusM <= 0 || (g.lat !== null && g.lng !== null) || !depotId) return g;
    const centre = await this.directory?.location(depotId);
    if (!centre) {
      this.logger.warn(`Geofence of depot ${depotId} is on but has no centre: punch not fenced`);
      return g;
    }
    return { ...centre, radiusM: g.radiusM };
  }

  /**
   * Reject a punch taken outside the depot's attendance geofence (no-op if unconfigured).
   *
   * An approximate fix ("Perkiraan", Android's 2 km grid) outside is refused for what it is:
   * the 2026-11-21 refusals at Galaxy and Pekayon were phones on that grid, 1.8 km "away"
   * while standing at the depot, and no radius absorbs that. Inside, it still passes.
   */
  private async assertGeofence(
    employeeId: string,
    depotId: string | null,
    punch: FacePunch,
  ): Promise<void> {
    const fence = await this.fenceFor(depotId);
    const { ok, distanceM } = withinGeofence(fence, punch.lat, punch.lng);
    if (ok) return;
    const approximate = isApproximateFix(punch.lat, punch.lng, punch.accuracyM);
    // What HR is asked about afterwards; never the coordinates themselves.
    this.logger.warn(
      `Punch refused outside the fence: employee ${employeeId}, depot ${depotId ?? '-'}, ` +
        `${distanceM} m, radius ${fence.radiusM} m, accuracy ${punch.accuracyM ?? '?'} m, approximate ${approximate}`,
    );
    throw new ForbiddenException(
      approximate
        ? 'Lokasi HP masih "Perkiraan" (bisa meleset sampai ±2 km), jadi tidak bisa dipakai untuk absen. ' +
            'Buka Setelan HP → Aplikasi → Hydromart → Izin → Lokasi, nyalakan "Gunakan lokasi akurat" (Tepat), ' +
            'nyalakan GPS, lalu coba lagi.'
        : `Di luar area absen depot (${distanceM} m dari titik, batas ${fence.radiusM} m). Absen harus di lokasi. ` +
            'Kalau sudah di sana, lokasi HP belum akurat: di izin lokasi aplikasi pilih "Tepat" (bukan "Perkiraan"), ' +
            'nyalakan GPS, tunggu sebentar, lalu coba lagi.',
    );
  }

  /**
   * Where a punch is allowed to happen, which differs by rank.
   *
   * An employee tied to ONE depot is fenced to it and refused outside — unchanged.
   *
   * An employee ABOVE a depot (Asisten SPV and up carry no `depotId`) has no single place
   * to stand: they punch at whichever depot they are supervising that day. So the punch is
   * measured against every depot in their resolved scope — the set DepotScopeGuard already
   * put on the request, so finding it costs no lookup (a fence centred on a depot's master
   * location costs one, cached) — and inside ANY of them is on-site.
   *
   * Outside all of them is NOT a refusal. Refusing would strand a supervisor who is
   * genuinely at a site whose geofence nobody configured; letting it through silently
   * would make the fence decorative. So it is held as PENDING for HR to decide, the same
   * path a late offline sync already takes: worth nothing to payroll until a human agrees.
   *
   * Returns `holdForReview`. Never throws for the no-home-depot case.
   */
  private async geofenceOutcome(
    employee: Pick<Employee, 'id' | 'depotId'>,
    user: AuthenticatedUser,
    punch: FacePunch,
  ): Promise<{ holdForReview: boolean }> {
    if (employee.depotId) {
      await this.assertGeofence(employee.id, employee.depotId, punch);
      return { holdForReview: false };
    }

    const scope = user.depotIds ?? [];
    // Nothing to measure against: no supervised depots, or none of them has a fence
    // configured. Keep the standing rule for an unconfigured fence — record the GPS,
    // don't block, don't bother HR. Each depot's fence at once; the location cache makes
    // the repeat cheap.
    const fences = (await Promise.all(scope.map((id) => this.fenceFor(id)))).filter(geofenceEnabled);
    if (fences.length === 0) {
      await this.assertGeofence(employee.id, null, punch);
      return { holdForReview: false };
    }

    const onSite = fences.some((g) => withinGeofence(g, punch.lat, punch.lng).ok);
    return { holdForReview: !onSite };
  }

  /** Depot-scoped attendance log for the HR dashboard / manager (their own depot only). */
  async list(
    user: AuthenticatedUser,
    query: {
      depotId?: string;
      employeeId?: string;
      status?: string;
      from?: string;
      to?: string;
      page: number;
      pageSize: number;
    },
  ): Promise<{ rows: Attendance[]; total: number; page: number; pageSize: number }> {
    const depotIds = depotScopeIds(user, query.depotId);
    const { rows, total } = await this.repo.list({
      depotIds,
      employeeId: query.employeeId,
      status: query.status as AttendanceStatus | undefined,
      from: query.from ? new Date(query.from) : undefined,
      to: query.to ? new Date(query.to) : undefined,
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    });
    return { rows, total, page: query.page, pageSize: query.pageSize };
  }

  /** The caller's OWN attendance log (self-service PWA). Scoped by the linked employee. */
  async listSelf(
    user: AuthenticatedUser,
    query: { from?: string; to?: string; page: number; pageSize: number },
  ): Promise<{ rows: Attendance[]; total: number; page: number; pageSize: number }> {
    const employee = await this.resolveSelf(user);
    const { rows, total } = await this.repo.list({
      employeeId: employee.id,
      from: query.from ? new Date(query.from) : undefined,
      to: query.to ? new Date(query.to) : undefined,
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    });
    return { rows, total, page: query.page, pageSize: query.pageSize };
  }

  /** HR manual correction of an existing attendance row (status/times), kept in the audit log. */
  /**
   * CA-1-24 — the corrections filed against one attendance row.
   *
   * `recordAdjustment` has written these since the correction path existed, and until now
   * nothing could read them: no repository method, no route, no screen. So the trail that
   * exists precisely to answer "why does this payslip say that" could only be reached by
   * opening the database — which is the same as not having it, for everyone who has to
   * answer that question.
   *
   * Scoped exactly like `adjust` itself: the row is loaded, its employee resolved, and the
   * caller held to that employee's depot. Reading who changed somebody's attendance and why
   * is no less sensitive than making the change.
   */
  async listAdjustments(user: AuthenticatedUser, id: string) {
    const row = await this.repo.findById(id);
    if (!row) throw new NotFoundException('Data absensi tidak ditemukan');
    const employee = await this.employees.findById(row.employeeId);
    if (!employee) throw new NotFoundException('Karyawan tidak ditemukan');
    this.assertRowAccess(user, employee, row);
    return this.repo.listAdjustments(id);
  }

  /**
   * HR-4 (owner decision 2026-09-17) — attendance selfies stop being kept forever.
   *
   * Every face check-in stored a frame, and nothing ever deleted one for an employee who
   * was still on the payroll: the only sweep that touched them was the departed-staff
   * scrub. The photo is evidence for a disputed punch, and ninety days (the window head
   * office sets; admin-service passes the cutoff) is long past the payroll cycle it could
   * be disputed in.
   *
   * The OBJECT goes first and the columns are nulled after: a bucket that refuses a delete
   * leaves the row pointing at it, so the next sweep tries again instead of orphaning a face
   * nothing can find. Bounded per run so one sweep cannot hold the table.
   */
  async purgePhotosOlderThan(cutoff: Date, limit = 500): Promise<{ purged: number }> {
    const values = await this.repo.photosBefore(cutoff, limit);
    let failed = 0;
    for (const key of new Set(values.map(hrStorageKey).filter((k): k is string => !!k))) {
      if (!this.storage) break;
      try {
        await this.storage.remove(key);
      } catch (error) {
        failed += 1;
        this.logger.error(`Retention: attendance photo ${key} left behind: ${(error as Error).message}`);
      }
    }
    if (failed > 0) {
      this.logger.warn(`Retention: ${failed} attendance photo(s) could not be deleted; rows kept for the next sweep`);
      return { purged: 0 };
    }
    const purged = await this.repo.clearPhotosBefore(cutoff, limit);
    this.logger.log(`Retention: cleared attendance photos on ${purged} row(s) before ${cutoff.toISOString()}`);
    return { purged };
  }

  /**
   * CA-1-66 — the selfie the punch was accepted on, and never shown to anybody.
   *
   * Every face check-in stores a frame and a match score. HR approving or correcting a
   * day's attendance saw neither: it decided on a punch it could not look at, while the
   * photo sat in the bucket. The score is now on the row it belongs to, and the frame comes
   * back through here.
   *
   * The bytes leave through the service for the same reason documents do (SEC-01) — behind
   * `hrView` and the employee's depot check — and the key is derived from the stored URL
   * rather than fetched from it: a row whose URL points anywhere but this deployment's own
   * bucket is a 404, never a request the server makes on a caller's behalf.
   */
  async photo(
    user: AuthenticatedUser,
    id: string,
    which: 'in' | 'out',
  ): Promise<{ body: Buffer; contentType: string }> {
    return this.loadPhoto(id, which, (employee, row) => this.assertRowAccess(user, employee, row));
  }

  /**
   * The same frame for a franchise owner, who may read it only when the day was worked at one of
   * the depots they own. Anything else answers 404, not 403: an owner must not be able to tell a
   * row at somebody else's depot from a row that does not exist.
   */
  async photoForDepots(
    ownedDepotIds: readonly string[],
    id: string,
    which: 'in' | 'out',
  ): Promise<{ body: Buffer; contentType: string }> {
    return this.loadPhoto(id, which, (employee, row) => {
      const depot = this.rowDepot(employee, row);
      if (!depot || !ownedDepotIds.includes(depot)) {
        throw new NotFoundException('Data absensi tidak ditemukan');
      }
    });
  }

  private async loadPhoto(
    id: string,
    which: 'in' | 'out',
    allow: (employee: Employee, row: Attendance) => void,
  ): Promise<{ body: Buffer; contentType: string }> {
    const row = await this.repo.findById(id);
    if (!row) throw new NotFoundException('Data absensi tidak ditemukan');
    const employee = await this.employees.findById(row.employeeId);
    if (!employee) throw new NotFoundException('Karyawan tidak ditemukan');
    allow(employee, row);

    const key = this.storageKeyOf(which === 'in' ? row.checkInPhotoUrl : row.checkOutPhotoUrl);
    if (!key || !this.storage) throw new NotFoundException('Foto absensi tidak tersedia');
    const object = await this.storage.getObject(key);
    return { body: object.body, contentType: object.contentType ?? 'image/jpeg' };
  }

  /**
   * The object key behind a stored attendance photo, or null when there is nothing this
   * deployment can read.
   *
   * TWO SHAPES, and accepting only one of them is the defect this now closes. The column is
   * called `checkInPhotoUrl`, but `upload-frame.ts` deliberately stores the KEY and says so:
   * "the key, never the public URL. A face frame is biometric data… Reading a frame back
   * needs an authenticated route which resolves the key — which nothing asks for today, so
   * nothing exists." That route was built later and written for the OTHER shape, so it
   * stripped a base prefix that was never there, resolved null, and answered "Foto absensi
   * tidak tersedia" for EVERY photo ever taken — next to a badge reading "cocok 100%",
   * because the score is stored on the same row and did resolve.
   *
   * Measured on production 2026-09-10: both stored values are bare keys
   * (`hr/attendance/<uuid>.jpg`), zero are URLs.
   *
   * A full URL is still accepted, because a deployment that stored `stored.url` — the shape
   * `S3StorageAdapter.put` also returns — must keep reading. Anything else is "no photo",
   * which is the honest answer rather than an outbound fetch to whatever the column says.
   *
   * `hr/documents` never had this problem: it carries a separate `fileKey` column and reads
   * from that. Attendance was never given one.
   */
  private storageKeyOf(stored: string | null): string | null {
    if (!stored) return null;
    const base = this.config.storagePublicBaseUrl;
    const key = base && stored.startsWith(`${base}/`) ? stored.slice(base.length + 1) : stored;
    // Absolute anything else is another deployment's bucket, and traversal is never a key.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(key)) return null;
    return key.startsWith('hr/') && !key.includes('..') ? key : null;
  }

  async adjust(
    user: AuthenticatedUser,
    id: string,
    patch: {
      status?: AttendanceStatus;
      checkInAt?: string;
      checkOutAt?: string;
      lateMinutes?: number;
      reason: string;
    },
  ): Promise<Attendance> {
    const row = await this.repo.findById(id);
    if (!row) throw new NotFoundException('Data absensi tidak ditemukan');
    const employee = await this.employees.findById(row.employeeId);
    if (!employee) throw new NotFoundException('Karyawan tidak ditemukan');
    this.assertRowAccess(user, employee, row);
    // HR-1: nobody corrects their own attendance, whatever their role: it is what their pay is made of.
    assertNotSelf(user, employee, undefined, 'mengoreksi absensi');

    // HR-03: a month whose slip is approved or paid is not rewritten by a correction (the
    // history import already refuses it). Reopen the slip first if the change is real.
    if (this.payrolls) {
      // tz-ok: workDate is already the local date stored as UTC midnight.
      const period = row.workDate.toISOString().slice(0, 7);
      const slip = await this.payrolls.findByEmployeeAndPeriod(row.employeeId, period);
      if (slip && slip.status !== 'DRAFT') {
        throw new ConflictException(
          `Slip ${period} sudah ${slip.status === 'PAID' ? 'dibayar' : 'disetujui'} - batalkan persetujuannya dulu sebelum mengoreksi absensi`,
        );
      }
    }

    const before = snapshot(row);
    const checkInAt = patch.checkInAt ? new Date(patch.checkInAt) : undefined;
    const checkOutAt = patch.checkOutAt ? new Date(patch.checkOutAt) : undefined;
    // HR-03: payroll reads workingMinutes (overtime). Moving either time moves the minutes.
    const inAt = checkInAt ?? row.checkInAt;
    const outAt = checkOutAt ?? row.checkOutAt;
    const workingMinutes =
      (checkInAt || checkOutAt) && inAt && outAt
        ? Math.max(0, Math.round((outAt.getTime() - inAt.getTime()) / 60000))
        : undefined;
    // HR-2, the manual path: a correction that leaves a counted day longer than the cap is held just like
    // the punch would be, so one mistyped date cannot pay a day of overtime. Not when HR names the status
    // itself: that is their decision, and the trail below carries the reason and the approver.
    const held =
      patch.status === undefined &&
      workingMinutes !== undefined &&
      this.exceedsMaxShift(workingMinutes) &&
      (row.status === 'PRESENT' || row.status === 'LATE');
    const updated = await this.repo.upsertManual({
      employeeId: row.employeeId,
      depotId: row.depotId,
      workDate: row.workDate,
      status: patch.status ?? (held ? 'PENDING' : row.status),
      lateMinutes: patch.lateMinutes,
      checkInAt,
      checkOutAt,
      workingMinutes,
    });
    await this.repo.recordAdjustment({
      attendanceId: row.id,
      reason: patch.reason,
      before,
      after: snapshot(updated),
      approvedBy: user.sub,
    });
    return updated;
  }

  /**
   * HR manual attendance entry for a day with no check-in (e.g. LEAVE/HOLIDAY/ABSENT).
   *
   * CA-1-14: this used to upsert. A day that was actually punched carries a check-in time,
   * a face photo and GPS coordinates; the upsert wrote only `status`, so those stayed in
   * the row saying one thing while the status said another — and `summaryMany` counts
   * PRESENT/LATE as worked days, so retyping a punched day moved payroll. `lateMinutes`
   * survived too, keeping the tiered late fine on a day now called PRESENT.
   *
   * Manual entry is therefore only for a day with no record. Changing a day that has one
   * goes through `adjust`, which files the old value, the new value, the reason and who
   * approved it.
   */
  async createManual(
    user: AuthenticatedUser,
    input: { employeeId: string; workDate: string; status: AttendanceStatus; reason: string },
  ): Promise<Attendance> {
    const employee = await this.employees.findById(input.employeeId);
    if (!employee) throw new NotFoundException('Karyawan tidak ditemukan');
    // The day is stamped, and gated, by the depot it was worked at - not where the person is now.
    const workDepotId = await this.workDepotOn(employee, input.workDate.slice(0, 10));
    assertDepotAccess(user, workDepotId);
    assertNotSelf(user, employee, undefined, 'mengisi absensi manual'); // HR-1

    const workDate = new Date(`${input.workDate.slice(0, 10)}T00:00:00.000Z`);
    const existing = await this.repo.findByEmployeeAndDate(input.employeeId, workDate);
    if (existing) {
      throw new ConflictException(
        'Hari itu sudah punya catatan kehadiran — ubah lewat koreksi pada baris tersebut, bukan absen manual',
      );
    }
    const updated = await this.repo.upsertManual({
      employeeId: input.employeeId,
      depotId: workDepotId,
      workDate,
      status: input.status,
    });
    await this.repo.recordAdjustment({
      attendanceId: updated.id,
      reason: input.reason,
      before: null,
      after: snapshot(updated),
      approvedBy: user.sub,
    });
    return updated;
  }

  /**
   * Past attendance loaded from the spreadsheets a depot kept before the app.
   *
   * Only days that are over, only statuses somebody decided (never PENDING), and only days with
   * NO record yet: a day that already has one is skipped, because changing it is a correction
   * with a reason and an approver (`adjust`), not a bulk load. Each row files an adjustment
   * line saying it came from the import, so the trail still answers "where did this day come
   * from". Stamped with the depot the person worked at THAT day, like a manual entry.
   */
  async importHistory(
    user: AuthenticatedUser,
    rows: { employeeCode: string; workDate: string; status: AttendanceStatus; lateMinutes?: number }[],
  ): Promise<ImportSummary> {
    const today = localDayKey(new Date(), this.config.timeZone);
    // One lookup per (employee, month), not per day: a month of history is thirty rows.
    const closed = new Map<string, boolean>();
    return runImport(rows, async (row) => {
      if (row.status === 'PENDING') throw new Error('Status PENDING tidak boleh diimpor');
      const day = row.workDate.slice(0, 10);
      if (day >= today) throw new Error('Hanya hari yang sudah lewat yang bisa diimpor');
      const employee = await this.employees.findByEmployeeCode(row.employeeCode);
      if (!employee) throw new Error(`Karyawan ${row.employeeCode} tidak ditemukan`);
      const workDepotId = await this.workDepotOn(employee, day);
      assertDepotAccess(user, workDepotId);
      assertNotSelf(user, employee, undefined, 'mengimpor riwayat absensi'); // HR-1
      if (this.payrolls) {
        const key = `${employee.id}|${day.slice(0, 7)}`;
        if (!closed.has(key)) {
          const slip = await this.payrolls.findByEmployeeAndPeriod(employee.id, day.slice(0, 7));
          closed.set(key, !!slip && slip.status !== 'DRAFT');
        }
        if (closed.get(key)) {
          throw new Error(`Slip ${day.slice(0, 7)} sudah disetujui atau dibayar; absensinya tidak diubah lewat impor`);
        }
      }
      const workDate = new Date(`${day}T00:00:00.000Z`);
      if (await this.repo.findByEmployeeAndDate(employee.id, workDate)) {
        return { status: 'skipped', message: 'Hari itu sudah punya catatan kehadiran' };
      }
      const created = await this.repo.upsertManual({
        employeeId: employee.id,
        depotId: workDepotId,
        workDate,
        status: row.status,
        lateMinutes: row.status === 'LATE' ? (row.lateMinutes ?? 0) : 0,
      });
      await this.repo.recordAdjustment({
        attendanceId: created.id,
        reason: 'Impor riwayat absensi',
        before: null,
        after: snapshot(created),
        approvedBy: user.sub,
      });
      return { status: 'created', id: created.id };
    });
  }

  /**
   * The depot this person works at now, when their TOKEN still names another one.
   *
   * The sweep moves the login's depot but a token already issued keeps its claim until it is
   * refreshed (fifteen minutes at most). The self-service routes hand this back as a header
   * so the app can refresh and re-scope straight away instead of failing with 403s until it
   * happens to. Null whenever there is nothing to say.
   */
  async depotDrift(user: AuthenticatedUser): Promise<string | null> {
    const employee = await this.employees.findByAuthSubjectId(user.sub);
    if (!employee?.depotId || !user.depotId) return null;
    return employee.depotId !== user.depotId ? employee.depotId : null;
  }

  private async resolveSelf(user: AuthenticatedUser): Promise<Employee> {
    const employee = await this.employees.findByAuthSubjectId(user.sub);
    if (!employee) {
      throw new NotFoundException('Akun ini belum tertaut ke data karyawan');
    }
    if (employee.status !== 'ACTIVE') {
      throw new ForbiddenException('Karyawan tidak aktif');
    }
    return employee;
  }

  /**
   * Face match against the employee's enrolled set; returns the match score.
   *
   * B-7: the liveness verdict used to come from the request body — the caller asserting
   * their own anti-spoofing check had passed — so it barred nobody who was trying and only
   * ever stopped honest clients. The face match is the control; the PWA's blink challenge
   * stays a capture-quality gate on the device.
   */
  private async assertFace(employee: Employee, punch: FacePunch): Promise<number | null> {
    const enrolled = await this.faces.listActiveByEmployee(employee.id);
    if (enrolled.length === 0) {
      // Owner, 2026-11-27: while the engine is down nobody can enrol, so this refusal left the day of
      // anyone with no face on file unrecorded (five withdrew theirs that morning after an enrolment
      // failed). Held for HR from the frame instead, like every punch the engine cannot judge, but
      // only with a face consent on file: someone who withdrew it is not photographed for the
      // attendance it was given for (UU PDP); HR enters their day by hand. An enrolment attempt
      // records the consent before the engine is asked, so the employee re-consenting is enough.
      if (employee.faceConsentAt && this.verifier.isDown?.()) {
        this.logger.warn(`Face engine down, employee ${employee.id} not enrolled: punch held PENDING for HR`);
        return null;
      }
      throw new BadRequestException('Wajah belum di-enroll');
    }
    /*
     * 2026-11-18: the NEO quota ran out at 14:31 WIB and every punch after it was a 503 —
     * nobody's day recorded until the quota came back. Owner's rule since: a punch the engine
     * cannot be ASKED about (`FaceEngineUnavailableError`: quota, outage, timeout) is still
     * RECORDED, held PENDING with no score (null), and HR decides from the stored frame. What
     * the engine DID answer still decides — no face found is a retake (400), a mismatch is
     * refused (403) — and a misconfiguration stays a plain 503 that pages.
     */
    let result: FaceVerifyResult;
    try {
      result = await this.verifier.verify(
        punch.image,
        enrolled.map((e) => e.vector),
        { userId: employee.id, userName: employee.fullName },
      );
    } catch (err) {
      if (err instanceof FaceNotEnrolledError) {
        // The engine holds no face for them (2026-11-21), which nothing they did caused. The punch
        // is kept, held PENDING for HR like one the engine could not be asked about — refused, a
        // punch queued offline would be dropped for good. A LIVE punch also retires HR's stale
        // enrolment, so the app's "enrolled?" read asks them to enrol again before the next one.
        // A replay from the offline queue does not: the rest of that queue would then meet
        // "belum di-enroll", a refusal the queue drops for good.
        if (!punch.capturedAt) {
          await this.faces
            .deactivateForEmployee(employee.id)
            .catch((e: unknown) => this.logger.warn(`Stale enrolment of ${employee.id} not retired: ${String(e)}`));
        }
        this.logger.warn(`Face engine holds no face for employee ${employee.id}: punch held PENDING for HR`);
        return null;
      }
      if (!(err instanceof FaceEngineUnavailableError)) throw err;
      // Every held punch is logged; telling ops (once per outage) is the provider's job, as the
      // one place that knows when the engine went down and when it came back.
      this.logger.warn(`Face engine unavailable, punch held PENDING for HR: ${err.message}`);
      return null;
    }
    // 403, not 401 (face plan PR-2): every client reads a 401 as an expired session, refreshes
    // and sends the punch AGAIN — a second NEO hit for the same face — and the offline queue
    // stopped altogether on one. A 403 is a plain refusal, shown once, never retried.
    if (!result.matched) {
      throw new ForbiddenException('Wajah tidak cocok');
    }
    // `live` is undefined unless server-side liveness is switched on. false is a spoof the
    // match alone accepted; it is refused with its own words so the audit trail can tell a
    // photo-of-a-photo from an honest mismatch.
    if (result.live === false) {
      throw new ForbiddenException('Wajah terdeteksi bukan wajah asli (foto/layar)');
    }
    return result.score;
  }

  /**
   * Did HR decide this day from the PENDING queue? `decide()` leaves a trail entry with an approver
   * whose `before` was PENDING. An unrelated correction (before was PRESENT/LATE) and the device
   * clock note an offline punch leaves (no approver) are not that.
   */
  private async ruledFromQueue(attendanceId: string): Promise<boolean> {
    const trail = await this.repo.listAdjustments(attendanceId);
    return trail.some(
      (a) => a.approvedBy !== null && (a.before as { status?: string } | null)?.status === 'PENDING',
    );
  }

  /**
   * The frame a punch keeps. One the engine judged keeps the client's upload if it sent one. One
   * the engine could NOT judge is judged by HR from its frame, so that must be the image submitted
   * with it, never a key the client sent along (review #927) — and with no frame there is nothing
   * for HR to judge, so it is refused for the device to retry rather than held blind.
   */
  private async frameFor(
    punch: FacePunch,
    score: number | null,
    employeeId: string,
    at: Date,
    kind: 'in' | 'out',
  ): Promise<{ photoUrl: string | null; clientPhoto: string | null }> {
    // Photo-only: the photo is the whole proof of who punched. Always the frame submitted with the
    // punch, stamped here by the server, never a key the client sent along.
    if (this.config.photoOnlyAttendance) {
      const body = await this.stamped(punch, employeeId, at, kind);
      const photoUrl = await storeFrame(this.storage, body, 'hr/attendance');
      if (!photoUrl) {
        throw new ServiceUnavailableException('Foto absen belum bisa disimpan. Coba lagi sebentar lagi.');
      }
      return { photoUrl, clientPhoto: null };
    }
    const clientPhoto = score === null ? null : punch.photoUrl;
    const photoUrl = clientPhoto ?? (await storeFrame(this.storage, punch.image, 'hr/attendance'));
    if (score === null && !photoUrl) {
      throw new ServiceUnavailableException('Foto absen belum bisa disimpan. Coba lagi sebentar lagi.');
    }
    return { photoUrl, clientPhoto };
  }

  /**
   * Fake GPS is caught on the phone, which alone can tell. Once required, a punch from an app that
   * cannot check (an old build, a browser) is refused, so switching to one is not a way round.
   */
  private assertRealLocation(punch: FacePunch): void {
    if (this.config.requireLocationCheck && punch.locationChecked !== true) {
      throw new ForbiddenException(
        'Perbarui aplikasi Ops untuk absen: versi ini belum bisa memastikan lokasinya asli.',
      );
    }
  }

  /** The frame with its date, place and map written on; the bare frame if that cannot be done. */
  private async stamped(punch: FacePunch, employeeId: string, at: Date, kind: 'in' | 'out'): Promise<Buffer> {
    if (!this.photoStamp) return punch.image;
    try {
      return await this.photoStamp.stamp(punch.image, {
        takenAt: at,
        lat: punch.lat,
        lng: punch.lng,
        altitudeM: punch.altitudeM ?? null,
        headingDeg: punch.headingDeg ?? null,
        accuracyM: punch.accuracyM ?? null,
        kind,
        index: (await this.repo.countPunches(employeeId)) + 1,
      });
    } catch (err) {
      this.logger.warn(`Attendance photo of ${employeeId} stored without its stamp: ${String(err)}`);
      return punch.image;
    }
  }

  /**
   * Local calendar date (as a UTC-midnight Date for @db.Date) + minutes-since-midnight.
   *
   * C4: this used to carry its own `Intl` block — a second copy of the platform's day
   * boundary living inside hr-service, next to a third one in analytics.service. Copies of
   * a rule that decides which day a punch belongs to are how two screens end up disagreeing
   * about the same morning.
   */
  private localParts(now: Date, tz: string): { workDate: Date; minutesOfDay: number } {
    return {
      workDate: new Date(`${localDayKey(now, tz)}T00:00:00.000Z`),
      minutesOfDay: localMinutesOfDay(now, tz),
    };
  }

  private parseHHMM(hhmm: string): number {
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
  }

  /**
   * The start time a punch is judged against, most specific first (C3):
   *
   *   employee's shift assignment for that weekday
   *     -> Employee.shiftId (set directly on the record)
   *       -> the depot's active shift
   *         -> the configured work start time
   *
   * The last two rungs are what the service did before rotations existed, so an employee
   * with neither an assignment nor a shiftId sees no change in how their day is marked.
   */
  private async shiftStartFor(
    employee: Employee,
    workDate: Date,
    workDepotId: string | null,
  ): Promise<string> {
    // While lent, the roster of the depot WORKED at decides: a shift that belongs to the home
    // depot must not set the start time at the destination. Not lent, nothing is filtered.
    const home = employee.homeDepotId ?? employee.depotId;
    const lent = home !== null && workDepotId !== home;
    const startOf = async (shiftId: string): Promise<string | null> => {
      const shift = await this.shifts?.findById(shiftId);
      if (!shift || (lent && shift.depotId && shift.depotId !== workDepotId)) return null;
      return shift.startTime;
    };
    let assignedShiftStart: string | null = null;
    if (this.shifts) {
      const assignments = await this.shifts.listAssignmentsUpTo(employee.id, workDate);
      const inForce = assignmentInForce(assignments, workDate);
      const rotation = inForce?.rotationId
        ? await this.shifts.findRotationById(inForce.rotationId)
        : null;
      const shiftId = shiftIdForDay(
        inForce,
        rotation ? parseRotationPattern(rotation.pattern) : null,
        workDate,
      );
      if (shiftId) assignedShiftStart = await startOf(shiftId);
    }

    const employeeShiftStart =
      !assignedShiftStart && this.shifts && employee.shiftId
        ? await startOf(employee.shiftId)
        : null;
    const depotShiftStart =
      !assignedShiftStart && !employeeShiftStart && this.shifts
        ? ((await this.shifts.findActiveForDepot(workDepotId))?.startTime ?? null)
        : null;

    return resolveShiftStart({
      assignedShiftStart,
      employeeShiftStart,
      depotShiftStart,
      configStartTime: this.config.workStartTime(workDepotId),
    }).startTime;
  }
}

/** Compact before/after view of an attendance row for the audit trail. */
function snapshot(row: Attendance): Record<string, unknown> {
  return {
    status: row.status,
    checkInAt: row.checkInAt?.toISOString() ?? null,
    checkOutAt: row.checkOutAt?.toISOString() ?? null,
    lateMinutes: row.lateMinutes,
  };
}
