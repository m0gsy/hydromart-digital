// Leave rules. Pure, no Nest/Prisma — every policy question about leave is answered here so
// a change in policy is a change in one file with tests around it.

import { calendarDayText, workingDaysInRange } from './calendar';

export type LeaveType = 'ANNUAL' | 'SICK' | 'PERMISSION' | 'EMERGENCY';
export type LeaveStatus = 'PENDING_MANAGER' | 'PENDING_HR' | 'APPROVED' | 'REJECTED' | 'CANCELLED';

/**
 * Which types eat the yearly quota. SICK and EMERGENCY are recorded and paid but never
 * deducted: nobody plans to fall ill, and making illness cost annual leave pushes people to
 * come in sick.
 */
export function deductsQuota(type: LeaveType): boolean {
  return type === 'ANNUAL' || type === 'PERMISSION';
}

/**
 * The days a leave actually consumes: weekdays that were expected working days. A national
 * holiday or a weekly-off day inside the range costs the employee nothing — it was never a
 * day they owed.
 */
export function leaveWorkingDays(
  startIso: string,
  endIso: string,
  holidays: ReadonlySet<string>,
  weeklyOffDays: ReadonlySet<number>,
): string[] {
  return workingDaysInRange(startIso, endIso, holidays, weeklyOffDays);
}

/** How a person reads each type: the same words as the web's labels (hrFix.map.leaveType). */
export const LEAVE_TYPE_LABEL: Record<LeaveType, string> = {
  ANNUAL: 'Cuti tahunan',
  SICK: 'Sakit',
  PERMISSION: 'Izin',
  EMERGENCY: 'Darurat',
};

/** The type as a word after "cuti" ("cuti tahunan", "cuti sakit"), for notices and queue titles. */
export const LEAVE_TYPE_WORD: Record<LeaveType, string> = {
  ANNUAL: 'tahunan',
  SICK: 'sakit',
  PERMISSION: 'izin',
  EMERGENCY: 'darurat',
};

/** "Cuti tahunan 6 Juli 2026 s.d. 8 Juli 2026": a leave as text a person reads, never its id. */
export function leaveLabel(type: LeaveType, start: Date, end: Date): string {
  const from = calendarDayText(start);
  const to = calendarDayText(end);
  return `${LEAVE_TYPE_LABEL[type]} ${from === to ? from : `${from} s.d. ${to}`}`;
}

/** Two inclusive date ranges touch at all. */
export function rangesOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}

/** Statuses that still hold the days: a pending or approved request blocks a second one. */
export const BLOCKING_STATUSES: readonly LeaveStatus[] = [
  'PENDING_MANAGER',
  'PENDING_HR',
  'APPROVED',
];

/**
 * The legal transitions. Manager decides first, HR second; the employee may withdraw while
 * it is pending. REJECTED / CANCELLED are terminal. APPROVED is final for everyone but HR, who can
 * revoke it with a reason (HR-17): a decision on someone's time off is not quietly re-opened.
 */
export type LeaveAction =
  'MANAGER_APPROVE' | 'MANAGER_REJECT' | 'HR_APPROVE' | 'HR_REJECT' | 'CANCEL' | 'HR_REVOKE';

const TRANSITIONS: Record<LeaveAction, { from: LeaveStatus; to: LeaveStatus }[]> = {
  MANAGER_APPROVE: [{ from: 'PENDING_MANAGER', to: 'PENDING_HR' }],
  MANAGER_REJECT: [{ from: 'PENDING_MANAGER', to: 'REJECTED' }],
  HR_APPROVE: [{ from: 'PENDING_HR', to: 'APPROVED' }],
  HR_REJECT: [{ from: 'PENDING_HR', to: 'REJECTED' }],
  CANCEL: [
    { from: 'PENDING_MANAGER', to: 'CANCELLED' },
    { from: 'PENDING_HR', to: 'CANCELLED' },
  ],
  // HR-17: HR can take back an approval, with a reason (see LeaveService.revoke).
  HR_REVOKE: [{ from: 'APPROVED', to: 'CANCELLED' }],
};

/** The resulting status, or null when the action is not legal from `current`. */
export function nextStatus(current: LeaveStatus, action: LeaveAction): LeaveStatus | null {
  return TRANSITIONS[action].find((t) => t.from === current)?.to ?? null;
}
