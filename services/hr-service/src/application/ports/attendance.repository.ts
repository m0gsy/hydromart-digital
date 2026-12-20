import { Attendance, AttendanceStatus } from '../../../prisma/generated/client';

export const ATTENDANCE_REPOSITORY = Symbol('ATTENDANCE_REPOSITORY');

export interface CreateAttendanceInput {
  employeeId: string;
  /** Copied from the employee; null for staff who sit above any single depot. */
  depotId: string | null;
  workDate: Date;
  checkInAt: Date;
  checkInPhotoUrl: string | null;
  /** Null when the face engine could not be asked; such a punch is held PENDING for HR. */
  checkInScore: number | null;
  checkInLat: number;
  checkInLng: number;
  lateMinutes: number;
  status: AttendanceStatus;
  /** The phone's `capturedAt` exactly as sent; null for a live punch. The replay key. */
  checkInClientAt?: Date | null;
}

export interface CheckOutPatch {
  checkOutAt: Date;
  checkOutPhotoUrl: string | null;
  checkOutScore: number | null;
  checkOutLat: number;
  checkOutLng: number;
  workingMinutes: number;
  /** The phone's `capturedAt` exactly as sent; null for a live punch. The replay key. */
  checkOutClientAt?: Date | null;
}

/**
 * CA-1-01: whose attendance this is.
 *
 * The approval queue drew a date, two times and a lateness figure, and no name anywhere —
 * an HR officer was approving or rejecting somebody's working day without being told
 * whose. `Payroll` (PG-01) and `LeaveRequest` (PG-06) had the same hole and closed it the
 * same way: one join on a relation the row already has.
 *
 * Null for an employee whose record was anonymised under the retention policy.
 */
export type AttendanceListRow = Attendance & { employeeName: string | null };

export interface AttendanceListFilter {
  depotIds?: readonly string[];
  employeeId?: string;
  status?: AttendanceStatus;
  from?: Date;
  to?: Date;
  skip: number;
  take: number;
}

/** Aggregate attendance for a payroll period (present includes late; late is a subset). */
export interface AttendanceSummary {
  presentDays: number;
  lateDays: number;
  /** Days marked LEAVE (approved) — not counted as absent in payroll. */
  leaveDays: number;
  /**
   * Days whose punch is still PENDING — synced late, or taken outside every geofence, and
   * not yet judged by HR (D2).
   *
   * Required, not optional: payroll derives absence by subtraction, so any status missing
   * from this summary silently becomes a no-show and gets fined. A new producer must say
   * what it counts rather than default to zero.
   */
  pendingDays: number;
}

/** Attendance of one depot over a window, for the franchise owner's summary. */
export interface DepotAttendanceSummary {
  depotId: string | null;
  present: number;
  late: number;
  absent: number;
  leave: number;
  holiday: number;
  pending: number;
  /** Minutes late, summed over the LATE rows. */
  lateMinutes: number;
  /** Distinct people with at least one row in the window. */
  employees: number;
}

/** One attended day's clocked minutes (M24-17 overtime input). */
export interface WorkedMinutesRow {
  workDate: Date;
  /** Null when the day was never checked out. */
  workingMinutes: number | null;
  /**
   * Minutes past the shift start this day's check-in was, measured from `workStartTime`
   * itself (not from the end of the tolerance window). 0 on a PRESENT day. Feeds the
   * tiered late fine — the flat one only ever needed a COUNT of late days.
   */
  lateMinutes: number;
  /** The depot the day was worked at (stamped at check-in). Optional: old rows and fakes omit it. */
  depotId?: string | null;
}

export interface ManualAttendanceInput {
  employeeId: string;
  depotId: string | null;
  workDate: Date;
  status: AttendanceStatus;
  lateMinutes?: number;
  checkInAt?: Date | null;
  checkOutAt?: Date | null;
  /** HR-03: minutes between the two times, set when a correction moves either. */
  workingMinutes?: number;
}

/** One write of `upsertManualBatch`: the row, and the trail line for a row that already existed. */
export interface ManualBatchEntry {
  write: ManualAttendanceInput;
  trail?: {
    attendanceId: string;
    reason: string;
    before: unknown;
    after: unknown;
    approvedBy: string | null;
  };
}

/**
 * CA-1-24: one recorded correction, for reading back.
 *
 * `recordAdjustment` has written these since the correction path existed, and nothing has
 * ever been able to read them — no repository method, no route, no screen. So the trail
 * that exists precisely to settle "why does this payslip say that" could only be reached
 * by opening the database.
 */
export interface AttendanceAdjustmentRecord {
  id: string;
  attendanceId: string;
  reason: string;
  before: unknown;
  after: unknown;
  approvedBy: string | null;
  createdAt: Date;
}

export interface AttendanceRepository {
  findByEmployeeAndDate(employeeId: string, workDate: Date): Promise<Attendance | null>;
  findById(id: string): Promise<Attendance | null>;
  /** Create-or-update the (employee, workDate) row from an HR manual entry/correction. */
  upsertManual(input: ManualAttendanceInput): Promise<Attendance>;
  /**
   * HR-8: several manual writes, each with its trail line, as ONE transaction: all land or none do.
   * An approved leave writes a row per day, and a failure half-way used to leave some days LEAVE and
   * the rest as they were, under a request already marked APPROVED.
   */
  upsertManualBatch(entries: readonly ManualBatchEntry[]): Promise<void>;
  /** HR-17: remove a LEAVE row that nobody punched into (a revoked leave). False = nothing to remove. */
  deleteLeaveDay(employeeId: string, workDate: Date): Promise<boolean>;
  /** CA-1-24: the corrections filed against one attendance row, newest first. */
  listAdjustments(attendanceId: string): Promise<AttendanceAdjustmentRecord[]>;
  /** Append an audit row for a manual attendance change (before/after snapshots). */
  recordAdjustment(data: {
    attendanceId: string;
    reason: string;
    before: unknown;
    after: unknown;
    approvedBy: string | null;
  }): Promise<void>;
  /**
   * HR-4 (owner decision 2026-09-17): the check-in/out photo values on rows older than the
   * cutoff, read before they are cleared. A selfie is proof that a punch was really that
   * person; ninety days after the fact it is a face in a bucket with no question left to
   * answer. The attendance row itself — hours, lateness, score — is payroll evidence and
   * stays.
   */
  photosBefore(cutoff: Date, limit: number): Promise<string[]>;
  /** HR-4: null both photo columns on rows older than the cutoff. Returns rows changed. */
  clearPhotosBefore(cutoff: Date, limit: number): Promise<number>;
  /** Present/late day counts for [from, to] (inclusive), used by the payroll engine. */
  summary(employeeId: string, from: Date, to: Date): Promise<AttendanceSummary>;
  /**
   * The same counts for many employees in ONE query, keyed by employee id (audit S-6).
   * An employee with no attendance in the window is absent from the map, not zero-filled —
   * the caller decides what "no rows" means for it.
   */
  summaryMany(
    employeeIds: string[],
    from: Date,
    to: Date,
  ): Promise<Map<string, AttendanceSummary>>;
  /**
   * Per-day worked minutes for [from, to] (M24-17). The payroll engine needs the DATES,
   * not just a total, because a day that fell on a weekly-off day or national holiday is
   * paid at a different overtime rate.
   */
  listWorkedMinutes(employeeId: string, from: Date, to: Date): Promise<WorkedMinutesRow[]>;
  create(input: CreateAttendanceInput): Promise<Attendance>;
  /** Check-ins plus check-outs this employee has on file: the running number on a photo stamp. */
  countPunches(employeeId: string): Promise<number>;
  /** Punches still PENDING, last written before `cutoff` (face plan PR-2: the HR queue alarm). */
  countPendingOlderThan(cutoff: Date): Promise<number>;
  /** Closes the row only while it is still open; null when it was already closed. */
  patchCheckOut(id: string, patch: CheckOutPatch): Promise<Attendance | null>;
  /** Settle a PENDING offline punch (HR approve/reject). */
  patchStatus(id: string, status: AttendanceStatus): Promise<Attendance>;
  list(filter: AttendanceListFilter): Promise<{ rows: AttendanceListRow[]; total: number }>;
  /** Per-depot counts by status for [from, to] (inclusive), limited to `depotIds`. */
  summaryByDepot(depotIds: readonly string[], from: Date, to: Date): Promise<DepotAttendanceSummary[]>;
}
