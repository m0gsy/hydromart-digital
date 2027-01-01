// Flow PR-4: every queue that waits for somebody's decision, for the "Menunggu keputusan Anda"
// card on the approvals screens. Each queue has its own adapter because each list answers in
// its own shape; a count is read only from an answer that carries a total. The others show
// "Buka" and nothing is invented for them. No backend change.
//
// Not here: the depot approval queue (it IS the approvals screen the card sits on).

import { api } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { isServedHere } from '@/lib/deep-link';
import { canOpenHqPath } from '@/lib/hq-nav';
import { can, canManageHr, canViewHr, ownerCan } from '@/lib/roles';

type Role = string | null | undefined;

/** The envelope of a paged list: hr-service `{ rows, total }`, payout `{ items, total, ... }`. */
export interface Totalled {
  total: number;
}
export const totalOf = (page: Totalled): number => page.total;

export interface DecisionQueue {
  key: string;
  /** i18n key: the label of the screen where the queue is decided. */
  label: string;
  /** Where the queue is decided. */
  href: string;
  /** May this role decide what waits here? */
  decides: (role: Role) => boolean;
  /**
   * How many wait, when the list answers with a total that IS what waits for this reader, at
   * the depot the screen it opens will list. Absent: the card offers "Buka".
   */
  count?: (role: Role, depotId: string | null) => Promise<number>;
}

/**
 * Who gives both signatures of a leave in one answer: a franchise owner at their own depot, an
 * assistant supervisor at their company depots (owner decision 2027-01-01).
 */
export const signsBothLeaveStages = (role: Role | null | undefined): boolean =>
  ownerCan('ownerStaff', role) || role === 'ASSISTANT_SUPERVISOR';

/** The stages of leave this role signs: those two both, HR the last, a manager the first. */
const leaveStages = (role: Role) =>
  signsBothLeaveStages(role)
    ? (['PENDING_MANAGER', 'PENDING_HR'] as const)
    : canManageHr(role)
      ? (['PENDING_HR'] as const)
      : (['PENDING_MANAGER'] as const);

async function expensesWaiting(depotId: string | null): Promise<number> {
  if (!depotId) throw new Error('no depot to count at');
  const page = await api.get<Totalled>(endpoints.expenseApprovals.pendingCountAt(depotId), true);
  return totalOf(page);
}

export const DECISION_QUEUES: DecisionQueue[] = [
  {
    key: 'kasbon',
    label: 'ops.nav.hrLoans',
    href: '/hr/loans/requests',
    decides: (role) => can('kasbonApprove', role),
    // K1/K2: a depot's own assistant supervisor decides its kasbon; the server counts only the
    // requests THIS caller may decide (not their own, not another assistant's depot), so the
    // badge is never a request that would answer 403.
    count: () => api.get<Totalled>(endpoints.hr.loanRequestsDecidableCount, true).then(totalOf),
  },
  {
    // Two stages: a manager decides PENDING_MANAGER, HR admin PENDING_HR (the screen's default).
    key: 'leave',
    label: 'ops.nav.hrLeave',
    href: '/hr/leave',
    decides: (role) => can('leaveApprove', role) || canManageHr(role),
    count: async (role) => {
      const waiting = await Promise.all(
        leaveStages(role).map((s) => api.get<Totalled>(endpoints.hr.leavePendingCount(s), true).then(totalOf)),
      );
      return waiting.reduce((a, b) => a + b, 0);
    },
  },
  {
    key: 'expenses',
    label: 'ops.nav.expenseClaims',
    href: '/dashboard/expense-claims',
    decides: (role) => can('expenseApprove', role),
    // The claims screen lists one depot (the switcher's, else the first): count that one.
    count: (_role, depotId) => expensesWaiting(depotId),
  },
  // Loan-of-staff requests from depot managers, decided by HR on each employee's record; the
  // screen that lists them is Pinjam karyawan. The list answers with a total.
  {
    key: 'depotLoans',
    label: 'ops.nav.hrDepotRequests',
    href: '/hr/depot-requests',
    decides: (role) => can('employeeAssign', role),
    count: () => api.get<Totalled>(endpoints.hr.depotRequestsIncomingCount, true).then(totalOf),
  },
  // Face plan PR-2: punches held PENDING (a late offline sync, or a face the engine could not
  // judge). A daily worker is not paid for a PENDING day, so it waits for HR like any request.
  // Same reader and same list as the PENDING card on /hr/attendance (hrAdmin); its page answers
  // with a total.
  {
    key: 'attendance',
    label: 'hrFix.nav.attendance',
    href: '/hr/attendance',
    decides: (role) => canManageHr(role),
    count: () =>
      api
        .get<Totalled>(endpoints.hr.attendance({ status: 'PENDING', page: 1, pageSize: 1 }), true)
        .then(totalOf),
  },
  // A bare list, no total: owners with a balance to release.
  {
    key: 'payouts',
    label: 'hq.nav.payments',
    href: '/hq/payments',
    decides: (role) => can('hqPayout', role) || can('hqPayoutApprove', role),
  },
  // A bare list, no total.
  {
    key: 'dataRequests',
    label: 'hq.nav.pdp',
    href: '/hq/pdp',
    decides: (role) => can('pdpRequests', role),
  },
];

/**
 * The door of the screen a queue is decided on, without `route-access` (it bundles every
 * rail's icons): the HQ layout's gate for /hq, the HR console's for /hr; a /dashboard screen's
 * row gate is the queue's own `decides`.
 */
function opens(href: string, role: Role): boolean {
  if (!isServedHere(href)) return false;
  if (href.startsWith('/hq/')) return canOpenHqPath(role, href);
  if (href.startsWith('/hr/')) return canViewHr(role);
  return true;
}

/** The queues this role decides, that this binary serves and the role may open. */
export function queuesFor(role: Role): DecisionQueue[] {
  return DECISION_QUEUES.filter((q) => q.decides(role) && opens(q.href, role));
}
