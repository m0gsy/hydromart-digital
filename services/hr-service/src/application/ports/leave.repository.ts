import {
  LeaveBalance,
  LeaveRequest,
  LeaveStatus,
  LeaveType,
} from '../../../prisma/generated/client';
import { ManualBatchEntry } from './attendance.repository';

export const LEAVE_REPOSITORY = Symbol('LEAVE_REPOSITORY');

export interface LeaveRequestWrite {
  employeeId: string;
  /** Copied from the employee; null routes the request to the HQ/HR queue only. */
  depotId: string | null;
  type: LeaveType;
  startDate: Date;
  endDate: Date;
  workingDays: number;
  reason: string;
  attachmentUrl: string | null;
}

export interface LeaveDecision {
  status: LeaveStatus;
  managerDecidedBy?: string;
  managerDecidedAt?: Date;
  hrDecidedBy?: string;
  hrDecidedAt?: Date;
  decisionNote?: string | null;
}

/** A queue row plus who it belongs to (PG-06). Null name = anonymised by retention. */
export type LeaveListRow = LeaveRequest & { employeeName: string | null };

export interface LeaveListFilter {
  employeeId?: string;
  depotIds?: readonly string[];
  status?: LeaveStatus;
  skip: number;
  take: number;
}

export interface LeaveRepository {
  create(data: LeaveRequestWrite): Promise<LeaveRequest>;
  /**
   * HR-8: files the request unless this employee already has one in `holding` over any of the same
   * days, and answers null (nothing written) when they do. The check and the insert are ONE
   * transaction behind an advisory lock on the employee: read and write apart, two submits racing
   * each saw "nothing in the way" and both landed, and the same days were approved twice.
   */
  createUnlessOverlapping(
    data: LeaveRequestWrite,
    holding: readonly LeaveStatus[],
  ): Promise<LeaveRequest | null>;
  findById(id: string): Promise<LeaveRequest | null>;
  /**
   * Moves a request out of `fromStatus` — and only if it is still there; null when somebody
   * else decided it first. The service's own status check is a read: two approvers both
   * passed it, both ran the settlement, and the quota was charged twice.
   */
  decide(id: string, fromStatus: LeaveStatus, decision: LeaveDecision): Promise<LeaveRequest | null>;
  /**
   * HR-8: `decide` for the approval itself. Under the same employee lock `createUnlessOverlapping`
   * takes, it first checks that no OTHER request of theirs is already APPROVED over these days, and
   * throws a 409 when one is, so two requests that got filed over the same days (before the lock
   * existed) cannot both be approved. Null, as in `decide`, when somebody decided it first.
   *
   * The leave's attendance (`attendance`, one entry per day to mark LEAVE, with its trail line)
   * is written in the same transaction: an approval and its days land together or not at all.
   * They used to be a second write after the approval, so a failure in between left an APPROVED
   * leave with its quota charged and no LEAVE days, which payroll read as absence.
   */
  approve(
    id: string,
    fromStatus: LeaveStatus,
    decision: LeaveDecision,
    attendance: readonly ManualBatchEntry[],
  ): Promise<LeaveRequest | null>;
  /**
   * HR-17 + HR-8: take back an APPROVED leave in one transaction, under the employee lock: the
   * request moves out of `fromStatus` (null, with nothing changed, when somebody decided it
   * first), `giveBack` days return to that year's balance, and the LEAVE rows of `leaveDays`
   * that nobody punched into are removed. These were three separate writes, and a failure part-way
   * left a CANCELLED leave still holding its days or its quota.
   */
  revoke(
    id: string,
    fromStatus: LeaveStatus,
    decision: LeaveDecision,
    giveBack: { year: number; days: number } | null,
    leaveDays: readonly Date[],
  ): Promise<LeaveRequest | null>;
  /**
   * PG-06 — the approval queue, with the name of the person asking on every row.
   *
   * It carried `employeeId` and nothing a human reads: type, dates, reason, and two buttons
   * that grant or refuse somebody's leave. Same shape as PG-01 on the payroll queue, and the
   * same fix — the row already joins to the employee for its depot.
   */
  list(filter: LeaveListFilter): Promise<{ rows: LeaveListRow[]; total: number }>;
  /** Requests that still hold days for this employee, to reject an overlapping application. */
  listBlocking(employeeId: string, statuses: LeaveStatus[]): Promise<LeaveRequest[]>;
  findBalance(employeeId: string, year: number): Promise<LeaveBalance | null>;
  /** Create the year's row on first use with the configured quota. */
  ensureBalance(employeeId: string, year: number, quotaDays: number): Promise<LeaveBalance>;
  /**
   * Charge `days` against the year's quota, atomically: false when it would exceed
   * `quotaDays` (or there is no balance row), in which case nothing is charged.
   */
  claimUsedDays(employeeId: string, year: number, days: number): Promise<boolean>;
  /** Hand back days claimed for an approval that then lost the race. Never goes below zero. */
  releaseUsedDays(employeeId: string, year: number, days: number): Promise<void>;
  /**
   * Set the year's quota AND days already taken outright — the opening-balance import, which
   * is the one caller allowed to move usedDays to an arbitrary number (it is carrying over
   * leave that was taken in a system this one never saw).
   */
  setBalance(
    employeeId: string,
    year: number,
    quotaDays: number,
    usedDays: number,
  ): Promise<{ balance: LeaveBalance; existed: boolean }>;
}
