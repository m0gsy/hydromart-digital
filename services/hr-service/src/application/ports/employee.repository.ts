import {
  Employee,
  EmploymentHistory,
  EmployeeStatus,
  Prisma,
} from '../../../prisma/generated/client';

export const EMPLOYEE_REPOSITORY = Symbol('EMPLOYEE_REPOSITORY');

export interface EmployeeListFilter {
  /** Restrict to one depot (tenant isolation). Undefined = all depots (HQ view). */
  depotIds?: readonly string[];
  /**
   * Match `depotIds` against the depot each person BELONGS to rather than the one they work
   * at today - what a payroll batch means by "this depot's staff". Rows that predate the
   * home column fall back to their live depot.
   */
  byHome?: boolean;
  status?: EmployeeStatus;
  /** Restrict to one org unit. Undefined = every department, including the unassigned. */
  departmentId?: string;
  /** The employee behind one login (`authSubjectId` is unique). */
  authSubjectId?: string;
  /** Case-insensitive match on fullName / employeeCode / phone. */
  search?: string;
  skip: number;
  take: number;
}

/**
 * One row of the depot ledger (`EmployeeDepotMove`), written in the SAME statement as the
 * employee update that changes the depot - never on its own. This is the single door through
 * which `Employee.depotId` and `homeDepotId` change after birth.
 */
export interface DepotMoveWrite {
  fromDepotId: string | null;
  toDepotId: string | null;
  /** Local day the move takes effect, as UTC midnight (`@db.Date`). */
  effectiveDate: Date;
  kind: 'PERMANENT' | 'LOAN_START' | 'LOAN_END';
  assignmentId?: string | null;
  createdBy: string | null;
}

/**
 * Writes that must land in the SAME statement as a depot flip: the assignment's new state
 * (so "moved" and "marked applied" cannot disagree), and the employee's still-open requests
 * (so a kasbon or leave nobody has answered follows the person to the depot that now answers).
 */
export interface DepotFlipExtras {
  assignment?: { id: string; data: Prisma.EmployeeDepotAssignmentUpdateInput };
  /** Re-home this employee's PENDING kasbon and leave requests to this depot. */
  movePendingRequestsTo?: string;
}

export interface EmployeeRepository {
  /** Row count, used to mint the next sequential employeeCode. */
  count(): Promise<number>;
  /**
   * Retention (M23-21): how many departed employee records have sat untouched since
   * before `cutoff`. Counting only — ACTIVE staff are never eligible, and nothing here
   * deletes: an employment record can be evidence in a labour dispute, and attendance
   * and payroll rows point at it.
   */
  countRetentionEligible(cutoff: Date): Promise<number>;
  /**
   * Retention enforcement. Strips the identity from departed employee records dormant
   * since before `cutoff` and removes the non-financial rows hanging off them
   * (biometrics, attendance, performance reviews, documents, leave requests).
   *
   * Payroll, bonuses, deductions and loans are KEPT and simply lose their owner: they are
   * proof that wages were paid and must survive a tax audit (FINANCIAL, 10 years). The
   * employee row itself survives too — deleting it would orphan those money records.
   */
  /** Skips anyone who still has one of these files on record (it could not be deleted). */
  anonymiseRetentionEligible(cutoff: Date, undeletedFiles?: string[]): Promise<number>;
  /** Same scrub, one employee, triggered by HQ deleting their login. 0 = no such row. */
  anonymiseByAuthSubjectId(authSubjectId: string): Promise<number>;
  /**
   * Biometric purge on its own, much shorter window. A face cannot be reissued after a
   * leak, and its only purpose — clocking someone in — ends when they leave.
   */
  purgeFaceEmbeddings(cutoff: Date): Promise<number>;
  /**
   * HR-1: the stored photo values the matching scrub is about to delete — face source photos,
   * attendance frames and (unless `facesOnly`) the profile photo, plus the filed documents when the
   * window is what is being enforced. Read BEFORE the scrub: the
   * rows are the only record of which objects exist, and once they are gone nothing can find
   * a face in the bucket again.
   */
  photoValuesFor(
    scope: { authSubjectId: string } | { departedBefore: Date; facesOnly?: boolean },
  ): Promise<string[]>;
  list(filter: EmployeeListFilter): Promise<{ rows: Employee[]; total: number }>;
  findById(id: string): Promise<Employee | null>;
  /** Resolve by the human-facing staff code — what a spreadsheet carries instead of a UUID. */
  findByEmployeeCode(employeeCode: string): Promise<Employee | null>;
  /**
   * Resolve by phone for the import's upsert match. Phone is NOT unique in the schema
   * (two people can share a family number), so this returns the oldest match — the same
   * row every re-upload, rather than a coin flip.
   */
  findByPhone(phone: string): Promise<Employee | null>;
  /** Resolve by KTP number — the import's second upsert key, after the staff code. */
  findByNik(nik: string): Promise<Employee | null>;
  /**
   * The three uniqueness keys asked once instead of three times (K-4).
   *
   * `create()` runs this per row and a 500-row import runs `create()` 500 times, so three
   * sequential round-trips here is 1500 in one request. One `OR` costs one, and the caller
   * only needs to know WHICH key collided — hence the tag rather than the row.
   */
  findConflicting(keys: {
    employeeCode?: string;
    nik?: string;
    phone?: string;
    /**
     * CA-1-48: the row being edited is not its own conflict. Without it, an update that
     * merely re-saves the same phone would refuse itself.
     */
    excludeId?: string;
  }): Promise<'employeeCode' | 'nik' | 'phone' | null>;
  /**
   * Both halves of the invite lookup in one round-trip (K-4): the row already linked to
   * this account, and the oldest unlinked row sharing the phone that it could adopt.
   *
   * Two calls, `findByAuthSubjectId` then `findByPhone`, said the same thing at twice the
   * cost — and the invite path runs once per imported row.
   */
  findByAuthSubjectIdOrPhone(
    authSubjectId: string,
    phone: string,
  ): Promise<{ linked: Employee | null; oldestByPhone: Employee | null }>;
  /** The phone, as typed, of every record no login is linked to. */
  unlinkedPhones(): Promise<string[]>;
  /** The HR email of each linked account, only where one is filled in (staff notification email). */
  emailsByAuthSubjectIds(authSubjectIds: string[]): Promise<{ accountId: string; email: string }[]>;
  /** Resolve the HR record linked to an auth account (self-service check-in/profile). */
  findByAuthSubjectId(authSubjectId: string): Promise<Employee | null>;
  /**
   * HR-3: write (or clear) the biometric consent on one employee. `null` withdraws — all
   * three columns go back to "never asked", which is what the absence of consent means here.
   */
  setFaceConsent(
    employeeId: string,
    consent: { by: string | null; source: 'SELF' | 'HR_DESK' } | null,
  ): Promise<void>;
  /** Change log for one employee, newest first. */
  listHistory(employeeId: string): Promise<EmploymentHistory[]>;
  /** Create the employee and (optionally) its first employment-history row atomically. */
  create(
    data: Prisma.EmployeeCreateInput,
    history?: Prisma.EmploymentHistoryCreateWithoutEmployeeInput,
  ): Promise<Employee>;
  /** Update the employee and append any change-history rows atomically. */
  update(
    id: string,
    data: Prisma.EmployeeUpdateInput,
    history: Prisma.EmploymentHistoryCreateWithoutEmployeeInput[],
    /** Required whenever `data` touches `depotId` or `homeDepotId`; the repository enforces it. */
    move?: DepotMoveWrite,
    extras?: DepotFlipExtras,
  ): Promise<Employee>;
}
