import {
  Payroll,
  PayrollItem,
  PayrollItemKind,
  PayrollStatus,
} from '../../../prisma/generated/client';

export const PAYROLL_REPOSITORY = Symbol('PAYROLL_REPOSITORY');

export interface PayrollItemInput {
  kind: PayrollItemKind;
  label: string;
  amount: number;
  sourceRef?: string | null;
  /** BPJS | PPH21 on statutory lines; absent on everything else (HR-05). */
  code?: 'BPJS' | 'PPH21' | null;
}

/** One depot's part of a payslip (see domain/payroll-allocation.ts). */
export interface PayrollShareWrite {
  depotId: string;
  days: number;
  gross: number;
  bonus: number;
  deduction: number;
  shortfall: number;
  net: number;
}

/** The employee inputs a slip was priced from, frozen on the first generate (HR-06). */
export interface PayrollSnapshot {
  salaryType: string;
  dailyRate: string | null;
  monthlyRate: string | null;
  role: string | null;
  ptkpStatus: string | null;
}

/**
 * The employer's BPJS as a slip was priced (HD-6 A7): the lines `bpjsEmployerCosts` returned for
 * the employee's depot's own rates, memo only (never part of gross, deductions or net).
 */
export interface PayrollEmployerMemo {
  /** The depot whose rates priced it; null = the network default. */
  ratesDepotId: string | null;
  lines: { label: string; amountIdr: number }[];
}

export interface PayrollWrite {
  employeeId: string;
  periodMonth: string;
  gross: number;
  totalBonus: number;
  totalDeduction: number;
  net: number;
  presentDays: number;
  createdBy: string | null;
  items: PayrollItemInput[];
  snapshot?: PayrollSnapshot;
  employerMemo?: PayrollEmployerMemo;
  /**
   * Per-depot split. Absent = the feature is off and the row is written exactly as it always
   * was. On `regenerate`, an EMPTY array means "drop whatever shares were there" (the switch
   * was turned off since); absent leaves them alone.
   */
  shares?: PayrollShareWrite[];
}

export type PayrollWithItems = Payroll & { items: PayrollItem[] };

/**
 * PG-01 — a payslip with the name of the person it pays on it.
 *
 * A payroll row carries `employeeId` and nothing a human reads, so the approval queue was
 * forty rows of the same period and the same status, and the slip behind each one said
 * "Slip Gaji 2026-08 · 22 hari hadir · Rp 4.150.000" and named nobody. HR approved and
 * marked paid without ever seeing whose wage it was.
 */
export type PayrollWithEmployee = PayrollWithItems & {
  employeeName: string | null;
  /**
   * CA-1-42: attendance days in this period HR has still not decided, read live at the
   * moment the slip is opened.
   *
   * Owner decision 2026-09-04 is pay-on-time-and-correct-next-month, so this does not block
   * anything — it makes what is about to be locked visible to whoever locks it. A PENDING
   * day escapes the absence deduction for a MONTHLY employee and is simply not paid for a
   * DAILY one, so it moves money in opposite directions depending on who it belongs to.
   */
  pendingDays: number;
  /**
   * HR-7: PPh 21 this slip assessed that its pay could not carry (net floored at 0). Set only when
   * above 0; December's reconciliation collects it, and the slip says so.
   */
  pph21NotWithheld?: number;
  /**
   * HR-05: earlier months of this year still in DRAFT, read live. Set only on a DRAFT
   * December slip with at least one — those months are missing from its year-to-date, so its
   * PPh 21 is short until they are approved and December is regenerated.
   */
  unapprovedEarlierMonths?: number;
  /**
   * HR-11: set on a DRAFT slip priced with no PTKP status. PPh 21 is 0 then, because the data is
   * missing and not because nothing is owed, and the slip used to say nothing about it.
   */
  ptkpMissing?: true;
  /** The per-depot split, for a reader who may see the whole slip (feature on, and split). */
  shares?: PayrollShareRow[];
};
/** A stored per-depot part of a payslip, as plain numbers. */
export interface PayrollShareRow {
  depotId: string;
  days: number;
  gross: number;
  bonus: number;
  deduction: number;
  shortfall: number;
  net: number;
}

export type PayrollListRow = Payroll & {
  employeeName: string | null;
  /** Only with the feature on: where the person belongs, and how the slip is split. */
  homeDepotId?: string | null;
  shares?: PayrollShareRow[];
};

export interface PayrollRepository {
  findByEmployeeAndPeriod(
    employeeId: string,
    periodMonth: string,
  ): Promise<PayrollWithItems | null>;
  findById(id: string): Promise<PayrollWithItems | null>;
  /** Create a DRAFT payroll with its item lines (atomic). */
  create(data: PayrollWrite): Promise<PayrollWithItems>;
  /**
   * Replace a DRAFT payroll's fields + items in place (drop old lines first, atomic), and
   * only while it is still DRAFT (H-6) — a regenerate racing an approval must not rewrite
   * the numbers somebody just signed off.
   */
  regenerate(id: string, data: PayrollWrite): Promise<PayrollWithItems>;
  /**
   * Move status forward (APPROVED/PAID) with the actor + timestamp, from `from` only (H-6).
   *
   * approve, markPaid and regenerate all read the payroll, check its status, then write.
   * Run together they each passed a check none of them still held — an approval landing
   * after a payment stamped APPROVED over PAID, and the money was already out the door.
   *
   * HR-3: with `seenUpdatedAt` the write also requires the slip to still carry that
   * `updatedAt`, so a regenerate that rewrote the numbers after the approver opened the slip
   * (it stays DRAFT, so `from` alone cannot tell) is a 409 instead of an approval of figures
   * nobody looked at.
   */
  setStatus(
    id: string,
    from: PayrollStatus,
    status: PayrollStatus,
    stamp: { approvedBy?: string | null; approvedAt?: Date | null; paidAt?: Date },
    seenUpdatedAt?: Date,
  ): Promise<PayrollWithItems>;
  /**
   * HR-9: approve a DRAFT slip under a per-employee lock. `guard` (the kasbon check) runs inside
   * the lock, so two approvals of different months of one employee take turns and the second one's
   * guard sees what the first took. The write still requires `seenUpdatedAt` (HR-3); a slip moved
   * on since is a 409, as with `setStatus`.
   */
  approveUnderLock(
    id: string,
    employeeId: string,
    stamp: { approvedBy: string; approvedAt: Date },
    seenUpdatedAt: Date,
    guard: () => Promise<void>,
  ): Promise<PayrollWithItems>;
  /**
   * IDR already deducted for each `sourceRef` on this employee's payslips BEFORE
   * `beforePeriodMonth` — the repayment ledger behind D4.
   *
   * A loan installment used to be derived purely from elapsed months, which assumes every
   * period collected in full. Once a period can collect less than the installment (net is
   * floored at 0), that assumption silently forgives the difference. This is what was
   * actually taken, so the remainder keeps being asked for.
   *
   * HR-9: only APPROVED and PAID slips count as taken. A DRAFT nobody approved (regenerated
   * away, or abandoned) has taken nothing from anyone, and counting it understated what was
   * still owed.
   */
  /**
   * `employeeId: null` means "whoever the loan belongs to" — CA-1-34's network-wide list
   * asks about many employees' loans at once, and `sourceRef` already identifies the loan,
   * so narrowing by employee as well would only make the query wrong for that caller.
   */
  deductedBySourceRefBefore(
    employeeId: string | null,
    beforePeriodMonth: string,
    sourceRefs: readonly string[],
  ): Promise<Map<string, number>>;
  /**
   * HR-9: IDR the APPROVED/PAID slips of every OTHER period took for each `sourceRef`.
   *
   * `deductedBySourceRefBefore` only looks backwards, so two DRAFT slips of consecutive
   * periods near a loan's tail each saw the same untouched balance and each took the last
   * instalment: whichever was approved second collected past the principal. Pricing a slip
   * against what every other period took (earlier AND later) makes the slip generated after
   * the first approval come out short by exactly that, and `PayrollService.approve` refuses
   * a slip whose loan line no longer fits, so the pair converges in either approval order.
   */
  deductedBySourceRefElsewhere(
    employeeId: string,
    periodMonth: string,
    sourceRefs: readonly string[],
  ): Promise<Map<string, number>>;
  /**
   * What this employee's EARLIER payslips in `year` already carried: gross, employee BPJS
   * and PPh 21 withheld, and how many months of them there were.
   *
   * December's reconciliation needs the year to date, and the year to date is already
   * written down — on the payslips themselves. A separate accumulator table would be the
   * same numbers twice, drifting the first time a payroll is regenerated.
   *
   * Only APPROVED and PAID payslips count. A DRAFT is a proposal; reconciling against
   * money that was never approved would withhold December against a number that may still
   * change.
   *
   * HR-7: `grossIdr` is the whole gross the tax was reckoned on (base + allowances + bonus
   * lines), and `withheldIdr` is the tax a slip's pay actually carried: what a floored slip
   * (net 0) could not collect comes off its PPh 21 line, so December collects it.
   */
  pph21YearToDate(
    employeeId: string,
    year: number,
    beforePeriodMonth: string,
  ): Promise<{
    grossIdr: number;
    bpjsIdr: number;
    withheldIdr: number;
    months: number;
    /** Earlier months of the year still in DRAFT: absent from the sums above (HR-05). */
    unapprovedMonths?: number;
  }>;
  /**
   * The per-depot split of one slip (empty for a slip written before the split existed).
   * Optional so a repository that predates the split need not know about it; the service only
   * asks with the feature on.
   */
  findShares?(payrollId: string): Promise<PayrollShareRow[]>;
  /**
   * Replace a slip's split in ONE statement, only while it is DRAFT or APPROVED (a PAID slip is
   * history). A stale status is a 409. Totals on the slip are untouched: HQ moves money between
   * depots, never in or out of the slip.
   */
  replaceShares?(
    payrollId: string,
    shares: PayrollShareWrite[],
    allowed: readonly PayrollStatus[],
  ): Promise<PayrollShareRow[]>;
  list(filter: {
    periodMonth?: string;
    employeeId?: string;
    status?: PayrollStatus;
    /** Depots the caller may see, via the owning employee. `undefined` = every depot (HQ). */
    depotIds?: readonly string[];
    skip: number;
    take: number;
    // PG-01: rows carry the name of the person they pay — see PayrollListRow.
  }): Promise<{ rows: PayrollListRow[]; total: number }>;
}
