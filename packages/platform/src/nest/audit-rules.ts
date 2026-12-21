/**
 * What the audit trail files, and how long it keeps it. One place, read by every service's recorder, by
 * auth-service (which stores the rows) and by the tests that tie the two sides together.
 *
 * `action` is the dotted slug `describeRoute` makes of a request (`refunds.approve`, `api-keys.rotate`,
 * `payments.staff.created`): the same text the database patterns read.
 */

/** What a row is. CHANGE is the default; the rest let one screen answer "who changed, opened, downloaded, was refused". */
export type AuditKind = 'CHANGE' | 'INTENT' | 'VIEW' | 'DOWNLOAD' | 'REFUSED' | 'LOGIN' | 'TRACK';

/** TRACK: where a courier was while on a delivery. Its own kind, so a depot's screen of changes never carries positions. */
export const AUDIT_KINDS: readonly AuditKind[] = ['CHANGE', 'INTENT', 'VIEW', 'DOWNLOAD', 'REFUSED', 'LOGIN', 'TRACK'];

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

/**
 * True for a money, price, pay or access change: the row is kept ten years, not two. Everything refused when
 * the trail is down is kept ten years too, whether or not its name says "money" (a product, a dispute).
 */
export function isLongKeep(action: string): boolean {
  // Lower case: Express routing is not case-sensitive (`/Payments/<id>/Refund` reaches the same handler), and the
  // lists below are written in lower case.
  const base = action.toLowerCase().replace(/\.requested$/, '');
  return (LONG_KEEP.test(base) && !NOT_LONG_KEEP.test(base)) || REFUSE_FIRST.has(base);
}

/**
 * Reads that travel as POST because they carry a body (a quote, a phone lookup): opening something, not
 * changing it, so they are filed as VIEW and never refused.
 */
const READ_OVER_POST = /[.](quote|identify|simulate|preview|for-orders|by-phone|reroute-preview)([.]|$)/;

/** The courier's own live position (`POST driver/deliveries/:id/location`): a point on a route, not a change. */
const TRACK_ACTION = /(^|[.])location$/;

/** A POST that produces a file: the row says who took the data, not who changed it. */
const DOWNLOAD_OVER_POST = /(^|[.-])(export|export-logs|revenue-export[.]pdf)([.-]|$)/;

/*
 * hr-service writes its own trail, and names an action by the route it served ("POST payroll/:id/approve", or
 * "DENIED PATCH employees/:id" for a refused attempt). Pay, loans, allowances, bonuses, HR settings and the
 * employee record that carries the pay rate are kept ten years. The SAME text as the pattern in
 * services/hr-service/prisma/migrations/20261221100000_audit_trail_columns/migration.sql (a test reads it).
 */
export const HR_LONG_KEEP_SOURCE =
  '^(DENIED )?(POST|PUT|PATCH|DELETE) (payroll|bonuses|bonus-rules|deductions|allowances|loans|loan-requests|hr/settings|employee-legal-entities|employees($|/import|/:id($|/account)))';
const HR_LONG_KEEP = new RegExp(HR_LONG_KEEP_SOURCE, 'i');

/** The same for an HR route action: kept ten years. */
export function isHrLongKeep(action: string): boolean {
  return HR_LONG_KEEP.test(action);
}

/**
 * The break-glass for the refuse-first rule. `AUDIT_REFUSE_FIRST=off` in a service's environment makes it record
 * every action AFTER it ran, as before the trail existed, and raise the alarm when a row cannot be saved, instead of
 * refusing a money action. For the day the trail itself is what stops a refund or a payout and the fix is not yet
 * deployed; turn it back on the moment it is (docs/RUNBOOK_INCIDENTS.md). Anything else, unset included, keeps the rule.
 */
export function refuseFirstEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.AUDIT_REFUSE_FIRST ?? '').trim().toLowerCase() !== 'off';
}

/**
 * The HR actions written BEFORE they run (and refused when the row cannot be saved): pay, loans, allowances,
 * bonuses, deductions, HR settings and the employee record that carries the pay rate. Not a refused attempt
 * ("DENIED ...") and not an employee's login account.
 */
const HR_REFUSE_FIRST = /^(POST|PUT|PATCH|DELETE) (payroll|bonuses|bonus-rules|deductions|allowances|loans|loan-requests|hr\/settings|employee-legal-entities|employees($|\/import|\/:id$))/i;

export function isHrMustRecordFirst(action: string): boolean {
  return HR_REFUSE_FIRST.test(action);
}

/** Sign-in, OTP and token rows: the same two patterns the SQL used to sort the rows already there. */
export const LOGIN_SOURCE = '^auth\\.(register|otp|login|token|logout|handoff|machine)(\\.|_|$)';
export const LOGIN_TOTP_SOURCE = '^auth\\.totp\\.(enrolment_started|enrolled|failed|recovery_code_used)$';
const LOGIN = new RegExp(LOGIN_SOURCE);
const LOGIN_TOTP = new RegExp(LOGIN_TOTP_SOURCE);

/** What kind of row an action makes. */
export function kindOfAction(action: string): AuditKind {
  const a = action.toLowerCase();
  if (LOGIN.test(a) || LOGIN_TOTP.test(a)) return 'LOGIN';
  if (TRACK_ACTION.test(a)) return 'TRACK';
  if (READ_OVER_POST.test(a)) return 'VIEW';
  if (DOWNLOAD_OVER_POST.test(a)) return 'DOWNLOAD';
  return 'CHANGE';
}

/**
 * Money and price changes that are REFUSED (503, "try again") when their row cannot be saved first: there
 * must never be a refund, a payout or a new price with nobody's name on it.
 *
 * An exact list of the actions `describeRoute` makes of the real routes, read from the controllers on
 * 21 Dec 2026 (600 mutating routes; these are the money, price, pay and pricing-structure ones, outside
 * hr-service, which refuses in its own recorder). Exact, not a pattern: a pattern that is a word too wide
 * would refuse a counter sale. `scripts/check-audit-rules.mjs` fails when an entry names no route any more.
 *
 * Deliberately NOT here: the counter keeps selling when the trail is down (the walk-in sale and its payment,
 * the cashier shift, the courier's cash hand-in), a customer is never refused, and a change of ACCESS raises
 * an alarm and goes ahead.
 */
export const REFUSE_FIRST: ReadonlySet<string> = new Set([
  'ai.drafts.price-overrides.created',
  'approvals.created',
  'approvals.decide',
  'cashbook.created',
  'cashbook.reverse',
  'cashier-shifts.liability.settle',
  'commission.schemes.apply.created',
  'courier-earning-rules.created',
  'courier-earning-rules.deleted',
  'courier.expenses.created',
  'courier.withdrawals.created',
  'depot-drafts.activate',
  'depot-fixed-costs.import.created',
  'depots.changed',
  'depots.created',
  'depots.daily-close',
  'depots.daily-close.reopen',
  'depots.import.created',
  'depots.inventory',
  'depots.inventory.import',
  'depots.monthly-close',
  'depots.monthly-close.reopen',
  'depots.owners',
  'depots.price-overrides',
  'depots.price-overrides.import',
  'depots.pricing.rules',
  'depots.qris',
  'expenses.approve',
  'expenses.reject',
  'external.partner-bills.generate.created',
  'inventory.changed',
  'legal-entities.changed',
  'legal-entities.created',
  'legal-entities.depots.created',
  'legal-entities.depots.deleted',
  'loyalty.adjust.created',
  'order-disputes.resolve',
  'orders.walk-in.void',
  'partner-bills.approve',
  'partner-bills.generate.created',
  'partner-bills.paid',
  'partner-bills.void',
  'payments.refund',
  'payments.refund.approve',
  'payments.refund.reject',
  'payout.bank-account.changed',
  'payout.hq.bank-accounts.reject',
  'payout.hq.bank-accounts.verify',
  'payout.hq.courier-withdrawals.failed',
  'payout.hq.courier-withdrawals.paid',
  'payout.hq.release-requests.approve',
  'payout.hq.release-requests.reject',
  'payout.hq.release.created',
  'payout.hq.withdrawals.failed',
  'payout.hq.withdrawals.paid',
  'payout.withdrawals.created',
  'price-overrides.approve',
  'price-overrides.reject',
  'products.changed',
  'products.created',
  'products.deleted',
  'products.import.created',
  'promotions.changed',
  'promotions.created',
  'promotions.deleted',
  'promotions.promo-rules.changed',
  'promotions.promo-rules.created',
  'promotions.promo-rules.deleted',
  'resellers.changed',
  'resellers.created',
  'resellers.import.created',
  'rewards.items.changed',
  'rewards.items.created',
  'sales-import.created',
  'settings.changed',
  'settings.deleted',
  'settlements.approve-charge',
  'settlements.dispute',
  'settlements.reject-charge',
  'settlements.verify',
  'system-settings.changed',
  'tax-settings.changed',
  'vouchers.changed',
  'vouchers.created',
  'vouchers.deleted',
  'vouchers.grant',
  'wholesale-tiers.changed',
  'wholesale-tiers.created',
  'wholesale-tiers.deleted',
]);

/**
 * Never refused, whatever else says so: a counter sale and every leg of it, and the courier's cash and the
 * depot's floor work. A guard on top of the list above (a test holds them apart), so one wrong entry added
 * to that list cannot take the counter down with it.
 */
export const NEVER_REFUSE: ReadonlySet<string> = new Set([
  'orders.walk-in.created',
  'orders.walk-in.quote.created',
  'orders.walk-in.identify.created',
  'orders.checkout.created',
  'payments.created',
  'payments.staff.created',
  'payments.confirm',
  'payments.fail',
  'payments.proof',
  'cashier-shifts.created',
  'cashier-shifts.close',
  'driver.settlement.created',
  'shift-handovers.created',
  'shift-handovers.sign',
  'driver.gallon-returns.created',
  'depots.gallon-issues',
]);

/** True when the INTENT row must be saved before this action runs (and the action is refused when it cannot be). */
export function mustRecordFirst(action: string): boolean {
  const a = action.toLowerCase();
  return REFUSE_FIRST.has(a) && !NEVER_REFUSE.has(a);
}
