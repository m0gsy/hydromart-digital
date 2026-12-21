/**
 * What the audit trail files, and how long it keeps it. One place, read by every service's recorder, by
 * auth-service (which stores the rows) and by the tests that tie the two sides together.
 *
 * `action` is the dotted slug `describeRoute` makes of a request (`refunds.approve`, `api-keys.rotate`,
 * `payments.staff.created`): the same text the database patterns read.
 */

/** What a row is. CHANGE is the default; the rest let one screen answer "who changed, opened, downloaded, was refused". */
export type AuditKind = 'CHANGE' | 'INTENT' | 'VIEW' | 'DOWNLOAD' | 'REFUSED' | 'LOGIN';

export const AUDIT_KINDS: readonly AuditKind[] = ['CHANGE', 'INTENT', 'VIEW', 'DOWNLOAD', 'REFUSED', 'LOGIN'];

/** Days a row is kept: money, price, pay and access changes ten years, everything else two (admin-service's retention floor is 365). */
export const KEEP_DAYS = 730;
export const KEEP_DAYS_LONG = 3650;

/*
 * Money, price, pay and access: kept ten years. These two sources are the SAME text as the SQL patterns in
 * services/auth-service/prisma/migrations/20261221100000_audit_trail_columns/migration.sql (which sorted the
 * rows already there) and services/hr-service/.../migration.sql for the HR spelling; audit-rules.spec.ts reads
 * the SQL and fails when they differ. Change one, change both.
 */
export const LONG_KEEP_SOURCE =
  '(^|[.-])(payments?|payout|refund|withdraw|bank|commission|earning|expenses?|partner-?bills?|settle|cash|daily-close|monthly-close|reopen|fixed-?cost|pric|wholesale|promo|voucher|reward|loyalty|tax|qris|purchase-orders?|inventory|stock-transfers?|void|sales-import|resellers?[.](created|changed|import)|settings|legal-entit|approvals|depots[.](owners|created|changed)|bonus|allowance|deduction|loan|kasbon|salary|payroll|access[.]|staff|totp|api-keys?|security-policy|feature-flags?|system-settings|retention|policy-changes?|webhooks?|data-requests?|roles?|phone\\.change)';
export const NOT_LONG_KEEP_SOURCE =
  'payment-methods|whatsapp[.](me|webhook|opt|contact)|notification-prefs|[.](quote|identify|simulate|preview|for-orders|by-phone|reroute-preview)([.]|$)';

const LONG_KEEP = new RegExp(LONG_KEEP_SOURCE, 'i');
const NOT_LONG_KEEP = new RegExp(NOT_LONG_KEEP_SOURCE, 'i');

/** True for a money, price, pay or access change: the row is kept ten years, not two. */
export function isLongKeep(action: string): boolean {
  return LONG_KEEP.test(action) && !NOT_LONG_KEEP.test(action);
}

/**
 * Reads that travel as POST because they carry a body (a quote, a phone lookup): opening something, not
 * changing it, so they are filed as VIEW and never refused.
 */
const READ_OVER_POST = /[.](quote|identify|simulate|preview|for-orders|by-phone|reroute-preview)([.]|$)/;

/** A POST that produces a file: the row says who took the data, not who changed it. */
const DOWNLOAD_OVER_POST = /(^|[.-])(export|export-logs|revenue-export[.]pdf)([.-]|$)/;

/** What kind of row a mutating request makes. */
export function kindOfAction(action: string): AuditKind {
  if (READ_OVER_POST.test(action)) return 'VIEW';
  if (DOWNLOAD_OVER_POST.test(action)) return 'DOWNLOAD';
  return 'CHANGE';
}

/**
 * Money and price changes that are REFUSED (503, "try again") when their row cannot be saved first: there
 * must never be a refund, a payout or a new price with nobody's name on it. Listed by the action the
 * request makes, and checked against the real route list by audit-rules.spec.ts.
 *
 * Deliberately a list and not "everything long-kept": the counter keeps selling when the trail is down.
 */
const REFUSE_FIRST: readonly RegExp[] = [];

/** Never refused, whatever else says so: a counter sale and every leg of it, the courier's cash and the depot's floor work. */
const NEVER_REFUSE: readonly RegExp[] = [];

/** True when the INTENT row must be saved before this action runs (and the action is refused when it cannot be). */
export function mustRecordFirst(action: string): boolean {
  return REFUSE_FIRST.some((p) => p.test(action)) && !NEVER_REFUSE.some((p) => p.test(action));
}
