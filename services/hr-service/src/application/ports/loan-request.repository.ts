import { LoanRequest, LoanRequestStatus } from '../../../prisma/generated/client';

/** Loan.note for the loan a request's approval creates: the deterministic request->loan link (payslip reads "Cicilan: Kasbon #ab12cd34"). */
export const loanNoteFor = (requestId: string): string => `Kasbon #${requestId.slice(0, 8)}`;

export const LOAN_REQUEST_REPOSITORY = Symbol('LOAN_REQUEST_REPOSITORY');

export interface LoanRequestWrite {
  employeeId: string;
  depotId: string;
  amount: number;
  reason: string;
}

export interface LoanRequestDecision {
  status: Extract<LoanRequestStatus, 'APPROVED' | 'REJECTED' | 'CANCELLED'>;
  decidedBy: string | null;
  decisionNote: string | null;
  loanId: string | null;
}

export interface LoanRequestListFilter {
  /** Undefined for a reader who sits above depots — they see the whole network. */
  depotIds?: readonly string[];
  status?: LoanRequestStatus;
  skip: number;
  take: number;
}

/** A request with the two things a queue needs and the row itself does not carry. */
export type LoanRequestListRow = LoanRequest & {
  employeeName: string | null;
  employeeCode: string | null;
};

/** One approved kasbon as the depot cash book reads it: who, how much, and when it was decided. */
export interface ApprovedLoanRequestRow {
  id: string;
  employeeName: string | null;
  amount: number;
  decidedAt: Date;
  /** The account that approved it; the closing report names them. */
  decidedBy: string | null;
}

/** A request nobody has decided yet, as the closing report lists it. */
export interface PendingLoanRequestRow {
  id: string;
  employeeName: string | null;
  amount: number;
  createdAt: Date;
}

/**
 * Kasbon somebody asked for, before it is money.
 *
 * Deliberately separate from `LoanRepository`: a `Loan` is a sum payroll is deducting, and
 * every one of its rows must carry a `startPeriod` the domain functions read without a
 * guard. A request has neither until somebody approves it.
 */
export interface LoanRequestRepository {
  /**
   * Raise a request. Rejects with Prisma P2002 when the person already has one open —
   * a PARTIAL unique index on (employeeId) WHERE status = 'PENDING' enforces it in the
   * database, so two tabs racing produce one row and one refusal rather than two requests.
   */
  create(data: LoanRequestWrite): Promise<LoanRequest>;
  findById(id: string): Promise<LoanRequest | null>;
  /** Everything this person ever asked for, newest first. */
  listByEmployee(employeeId: string): Promise<LoanRequest[]>;
  /** The decision queue, depot-scoped and paged like every other HR list. */
  listAll(filter: LoanRequestListFilter): Promise<{ rows: LoanRequestListRow[]; total: number }>;
  /**
   * PENDING requests per depot, within `depotIds` (undefined: every depot), leaving out one
   * employee's own: the caller's, since nobody decides their own money. For the count the
   * decision inbox shows, and (HD-11) when the oldest of each depot's was raised.
   */
  pendingCountsByDepot(
    depotIds: readonly string[] | undefined,
    excludeEmployeeId: string | null,
  ): Promise<Array<{ depotId: string; count: number; oldestAt: Date }>>;
  /** HD-AK3a: the `take` oldest PENDING requests of these depots, leaving out one employee's own. */
  oldestPending(
    depotIds: readonly string[],
    excludeEmployeeId: string | null,
    take: number,
  ): Promise<Array<Pick<LoanRequest, 'id' | 'depotId' | 'amount' | 'createdAt'>>>;
  /**
   * Answer a request — but only while it is still PENDING; null when somebody else got there
   * first. `seenUpdatedAt` is checked by the service, not here.
   *
   * The PENDING guard is in the write itself. The service's own "is it pending" check is a
   * read, so two approvers (or a double click) both passed it, both created a loan, and the
   * employee was deducted twice; the second decide then overwrote `loanId`, orphaning the
   * first loan.
   */
  decide(id: string, decision: LoanRequestDecision): Promise<LoanRequest | null>;
  /** Links the loan an APPROVED request produced. */
  attachLoan(id: string, loanId: string): Promise<LoanRequest>;
  /**
   * Hands an approval whose loan could not be created back to PENDING, so it can be decided
   * again instead of sitting APPROVED with nothing behind it. If the employee has meanwhile
   * filed another request (one PENDING at a time), this one is cancelled instead.
   */
  reopen(id: string): Promise<void>;
  /** S6: id of a loan the approval created but never got linked to, or null. */
  findLoanForApproval(id: string): Promise<string | null>;
  /**
   * One depot's requests APPROVED with `decidedAt` in `[from, to)`, oldest first: the kasbon the
   * depot handed out in cash in that window (the cash book's "Keluar").
   */
  listApprovedIn(depotId: string, from: Date, to: Date): Promise<ApprovedLoanRequestRow[]>;
  /** One depot's PENDING requests, oldest first, at most `limit`. */
  listPendingFor(depotId: string, limit: number): Promise<PendingLoanRequestRow[]>;
  /** HR-15: ids of APPROVED requests with no loan, decided before the cutoff (oldest first, bounded). */
  listOrphanedApprovals(decidedBefore: Date, limit: number): Promise<string[]>;
}
