// Role gating for the ops console. The capability map itself lives in the shared
// `@hydromart/access` package — the SAME module the Nest guards enforce with
// (`@Roles(...CAPABILITIES.x)`). So this is not a hand-mirror of the backend: it is
// the backend's own definition, imported. Change a role once in @hydromart/access and
// the server guard, every canX() gate, and the "Peran & hak akses" matrix all move
// together. Covered by test/roles.test.ts.
import {
  CAPABILITIES,
  OWNER_GRANTABLE_ROLES,
  can as compiledCan,
  canGrantRole,
  type Capability,
} from '@hydromart/access';

import { hqLandingItems } from './hq-nav';
import { isServedHere } from './deep-link';
import { isNativeShell } from './platform';

export { CAPABILITIES, canGrantRole };
export type { Capability };

// The signed-in account's capability list as the SERVER computed it (defaults plus any
// super-admin override), delivered on the session and /auth/me. Held module-level for
// the same reason CAPABILITIES is: every canX() wrapper reads it without threading a
// context through 35 call sites.
let session: { role: string; caps: ReadonlySet<string>; scope?: string } | null = null;

/** The signed-in account's role, or null when nobody is signed in. */
export function sessionRole(): string | null {
  return session?.role ?? null;
}

/** Called by the auth context whenever the signed-in account changes. */
export function loadSessionCapabilities(
  role: string | null | undefined,
  capabilities: string[] | null | undefined,
  scope?: string | null,
): void {
  session =
    role && capabilities ? { role, caps: new Set(capabilities), scope: scope ?? undefined } : null;
}

/**
 * Whether a role holds a capability.
 *
 * For the SIGNED-IN role this answers from the server's own list, so a super admin's
 * matrix edit moves the console at the same moment it moves the guards. For any OTHER
 * role — the access matrix screen asking "what can a SUPERVISOR do?" — it falls back to
 * the compiled defaults, which is the right answer to a different question.
 */
export function can(capability: Capability, role: string | null | undefined): boolean {
  if (role === 'SUPER_ADMIN') return true;
  if (session && role === session.role) return session.caps.has(capability);
  return compiledCan(capability, role);
}

/**
 * The web twin of the server's `@OwnerCan` (owner decision 2026-12-29): a franchise owner decides
 * for the depots they own, with nobody at head office. False for every other role, so
 * `can(x) || ownerCan(y)` changes nothing for them. The server holds each call to the owner's depots.
 */
export const ownerCan = (capability: Capability, role: string | null | undefined): boolean =>
  role === 'FRANCHISE_OWNER' && can(capability, role);

/**
 * May this role edit the courier shift roster? (B7)
 *
 * `/dashboard/shift` gated its Atur-shift button on `isStaff`, which is "anybody who is not
 * a customer" — but writing the roster needs `driverRoster`, which DEPOT_OPERATOR and
 * STAFF_DEPOT do not have. They got a clickable grid where every click 403'd and the cell
 * snapped back, with nothing on screen saying why. Reading stays open to any depot staff:
 * knowing when you work is not a privilege.
 */
export function canManageRoster(role: string | null | undefined): boolean {
  return can('driverRoster', role);
}

/** Any non-customer role — used to gate the staff surfaces broadly. Not a capability set. */
export function isStaff(role: string | null | undefined): boolean {
  return role != null && role !== '' && role !== 'CUSTOMER';
}

/**
 * HQ console gate. HQ reach is not a depot power — MANAGER holds `dashboard` and is still
 * denied HQ (design 20c) — so it is its own capability rather than a derived one.
 *
 * It used to be three role names written here. `hqConsole` already existed in
 * @hydromart/access, already held EXACTLY these three roles, and is already what
 * admin-service enforces on the routes behind this console — so the hardcoded list was a
 * second copy of a rule that lives somewhere else, and the two could drift silently in
 * either direction. Reading the capability instead changes nothing today (same three
 * roles, verified in `roles.test.ts`) and makes the /hq door an entry in the RBAC matrix
 * like everything else: whether FINANCE or MARKETING belong in here — both hold
 * capabilities whose only screens are under /hq, CA-2-16 — becomes a decision somebody
 * can make and record, instead of an edit to this file.
 */
export function isHq(role: string | null | undefined): boolean {
  return can('hqConsole', role);
}

export const canViewDashboard = (role: string | null | undefined) => can('dashboard', role);
export const canRecordWalkInSale = (role: string | null | undefined) => can('walkInSale', role);
export const canRunCashierShift = (role: string | null | undefined) => can('cashierShift', role);
// Reading the dial at opening and closing is the operator's job, so meterWrite is
// broader than walkInSale/inventoryWrite — it includes STAFF_DEPOT.
export const canRecordMeterReading = (role: string | null | undefined) => can('meterWrite', role);
export const canViewMeterReading = (role: string | null | undefined) => can('meterRead', role);
export const canViewInventory = (role: string | null | undefined) => can('inventoryRead', role);
export const canWriteInventory = (role: string | null | undefined) => can('inventoryWrite', role);
export const canViewReturns = (role: string | null | undefined) => can('returnsRead', role);
export const canWriteReturns = (role: string | null | undefined) => can('returnsWrite', role);
export const canViewCampaigns = (role: string | null | undefined) => can('campaignRead', role);
export const canManagePromoRules = (role: string | null | undefined) => can('promoRuleRead', role);
export const canWritePromoRules = (role: string | null | undefined) => can('promoRuleWrite', role);
// Mirrors DEPOT_LOCKED_ROLES + DEPOT_SCOPED_ROLES in @hydromart/platform (a Nest package the web
// cannot import). promo-service answers 403 to a scoped role touching a network-wide rule
// (depotId null), so the row's Edit/Remove are hidden instead of offered and refused.
const DEPOT_SCOPED = [
  'STAFF_DEPOT',
  'KEPALA_DEPOT',
  'ASSISTANT_SUPERVISOR',
  'SUPERVISOR',
  'MANAGER',
  'FRANCHISE_OWNER',
];
/**
 * Whether a role is limited to some depots. For the SIGNED-IN role the server says so (a super
 * admin can change a built-in role's reach, and a custom role declares its own); for any other
 * role the compiled list is the answer to a different question.
 */
const isDepotScopedRole = (role: string | null | undefined): boolean =>
  session && role === session.role && session.scope
    ? session.scope !== 'GLOBAL'
    : DEPOT_SCOPED.includes(role ?? '');
export const canWritePromoRule = (
  role: string | null | undefined,
  rule: { depotId: string | null },
) => canWritePromoRules(role) && (rule.depotId !== null || !isDepotScopedRole(role));
export const canManageCampaigns = (role: string | null | undefined) => can('campaignWrite', role);
// Promotions are their own capability now, not CRM campaigns: /dashboard/promotions gated
// on campaignRead (marketing-only) while promo-service answered a different list entirely,
// and the depot operator — whose shell carries a Promo tab — failed both.
// A franchise owner has banners of their own depot: they see and write those, never the network's.
export const canViewPromotions = (role: string | null | undefined) =>
  can('promotionRead', role) || ownerCan('ownerDepot', role);
export const canManagePromotions = (role: string | null | undefined) =>
  can('promotionWrite', role) || ownerCan('ownerDepot', role);
export const canViewVouchers = (role: string | null | undefined) => can('voucherRead', role);
export const canManageVouchers = (role: string | null | undefined) => can('voucherWrite', role);
/**
 * 2026-11-17: a depot-scoped author (MANAGER) runs only the vouchers of their own depots; a
 * network voucher (depotId null) is head office's. The server refuses the rest, so the row's
 * Beri/Edit/Nonaktifkan are hidden instead of offered and refused.
 */
export const canWriteVoucher = (role: string | null | undefined, v: { depotId?: string | null }) =>
  canManageVouchers(role) && (v.depotId != null || !isDepotScopedRole(role));
/** Whether this author's new voucher must name a depot (they may not create a network one). */
export const voucherNeedsDepot = (role: string | null | undefined) => isDepotScopedRole(role);
export const canManageDepots = (role: string | null | undefined) => can('depotAdmin', role);
/** /dashboard/products/manage: the network's catalogue, or for a franchise owner their own depot's products. */
export const canManageProducts = (role: string | null | undefined) =>
  (canManageDepots(role) && can('catalogWrite', role)) || ownerCan('ownerDepot', role);
// Opening and closing a depot is a network decision (owner, 2026-10-15), apart from editing
// the one you run. The server holds the same line: POST /depots and DELETE /depots/:id.
export const canManageDepotLifecycle = (role: string | null | undefined) =>
  can('depotLifecycle', role);
/** Close or reopen THIS depot: head office any, a franchise owner their own unless head office closed it. */
export const canSwitchDepot = (
  role: string | null | undefined,
  depot: { active: boolean; closedBy?: string | null },
) => can('depotLifecycle', role) || (ownerCan('ownerDepot', role) && (depot.active || !!depot.closedBy));
// READ vs WRITE, kept apart on purpose: the operator shell carries a "Depot" tab, and the
// screen behind it was gated on depotAdmin — create, edit, deactivate. Widening THAT to
// reach the tab would have handed a depot operator the power to deactivate any depot in the
// network. The list is a read; the buttons on it are not.
export const canReadDepotRecords = (role: string | null | undefined) => can('depotDirectory', role);
export const canManagePricing = (role: string | null | undefined) => can('depotAdmin', role);
export const canViewFranchise = (role: string | null | undefined) => can('franchise', role);
// A franchise owner reading attendance at the depots they own: log, face frames, summary.
export const canViewOwnAttendance = (role: string | null | undefined) => can('hrViewOwn', role);
export const canViewPayout = (role: string | null | undefined) => can('payout', role);
// Head office for every login; a franchise owner for the depot staff and heads of their own depots.
export const canManageStaff = (role: string | null | undefined) =>
  can('staffAdmin', role) || ownerCan('ownerStaff', role);
/** May a franchise owner switch off, move or delete this login? auth-service holds it to their depots. */
export const ownerMayRunLogin = (role: string | null | undefined, staff: { role: string }) =>
  ownerCan('ownerStaff', role) && (OWNER_GRANTABLE_ROLES as readonly string[]).includes(staff.role);
// Every staff role has a list: what is addressed to them, the decisions their capability covers, and the
// depot alerts only with `opsNotif` (crm-service cuts the rows). It used to be `opsNotif`, so an assistant
// supervisor, finance, a franchise owner and marketing got notifications and no list to read them in.
export const canViewOpsNotifications = (role: string | null | undefined) => can('ownNotifPrefs', role);
export const canViewTracking = (role: string | null | undefined) => can('tracking', role);
// Cancelling the order behind a delivery needs `orderFulfilment` on top of `tracking` (D3).
export const canCancelDelivery = (role: string | null | undefined) =>
  can('tracking', role) && can('orderFulfilment', role);
// Putting a deposit shortfall on a courier's account is a manager's call (`approvals`).
export const canChargeCourier = (role: string | null | undefined) => can('approvals', role);
export const canViewForecast = (role: string | null | undefined) => can('forecast', role);
// Each of these three pages was gated on a broader capability than its API enforces
// (depotFinance / dashboard), so a role passed the nav and then met a 403. They name what
// the server checks.
export const canViewCourierCommission = (role: string | null | undefined) =>
  can('courierSettle', role);
export const canViewMonthlyClose = (role: string | null | undefined) => can('dailyClose', role);
export const canViewTeamPerformance = (role: string | null | undefined) =>
  can('deliveryReports', role);
export const canViewChurn = (role: string | null | undefined) => can('churn', role);
export const canConfirmPayment = (role: string | null | undefined) => can('paymentSettle', role);
export const canVerifySettlement = (role: string | null | undefined) => can('courierSettle', role);
export const canApproveExpense = (role: string | null | undefined) => can('expenseApprove', role);
export const canBroadcastToCouriers = (role: string | null | undefined) =>
  can('depotBroadcast', role);
// Courier earning-rule editor (design 6b). Follows the server's `earningRules` capability (WEB-02),
// so a custom role granted it sees the screen and one stripped of it does not.
export const canManageEarningRules = (role: string | null | undefined) =>
  can('earningRules', role) || ownerCan('ownerMoney', role);
// The franchise owner's money decisions at their own depot, beside whoever else may take them.
export const canRefund = (role: string | null | undefined) =>
  can('refundIssue', role) || ownerCan('ownerMoney', role);
export const canDecideRefunds = (role: string | null | undefined) =>
  can('refundQueue', role) || ownerCan('ownerMoney', role);
export const canReopenBooks = (role: string | null | undefined) =>
  can('dailyCloseReopen', role) || ownerCan('ownerMoney', role);
export const canManageDepotCosts = (role: string | null | undefined) =>
  can('depotCostAdmin', role) || ownerCan('ownerMoney', role);
export const canEndQualityHold = (role: string | null | undefined) =>
  can('depotQualityHoldEnd', role) || ownerCan('ownerDepot', role);
export const canViewDepotPnl = (role: string | null | undefined) =>
  can('dashboard', role) || ownerCan('franchise', role);
// Depot console additions (operator/manager surfaces).
export const canViewDepotCrm = (role: string | null | undefined) => can('depotCrm', role);
// Bulk-import into the depot's customer directory. Narrower than the read: HR sees the
// directory in its own console but never writes it.
export const canWriteDepotCrm = (role: string | null | undefined) => can('depotCrmWrite', role);
// B2B prospects: Read opens the list and coverage, Work opens the caller's own list.
export const canViewProspects = (role: string | null | undefined) =>
  can('b2bProspectRead', role) || can('b2bProspectWork', role);
export const canViewIncidents = (role: string | null | undefined) => can('incidents', role);
export const canViewAudit = (role: string | null | undefined) => can('auditRead', role);
export const canManageProcurement = (role: string | null | undefined) => can('procurement', role);
// HRIS Lite (hr-service). hrView = read consoles/dashboards (incl. depot manager, scoped);
// hrAdmin = manage employees/config/face; hrPayroll = generate/approve/pay payroll.
export const canViewHr = (role: string | null | undefined) => can('hrView', role);
// A franchise owner is the HR desk of the depots they own (`ownerStaff`); the server holds each call
// to those depots.
export const canManageHr = (role: string | null | undefined) =>
  can('hrAdmin', role) || ownerCan('ownerStaff', role);
/** May this role change an HR row that belongs to `depotId`? Null is a row for every depot: HR's alone. */
export const mayTouchHrRow = (role: string | null | undefined, depotId: string | null) =>
  can('hrAdmin', role) || (depotId !== null && ownerCan('ownerStaff', role));
/**
 * May this role change this person's record? A franchise owner may not for a manager or supervisor placed
 * at their depot. Somebody lent in needs no check here: the server does not open their record to an owner.
 */
export const mayEditEmployee = (
  role: string | null | undefined,
  e: { role?: string | null; authSubjectId?: string | null },
) =>
  can('hrAdmin', role) ||
  (ownerCan('ownerStaff', role) &&
    (e.role ? (OWNER_GRANTABLE_ROLES as readonly string[]).includes(e.role) : !e.authSubjectId));
/** The SOP list and who has not read it: head office for every depot, an owner for their own. */
export const canReadSops = (role: string | null | undefined) =>
  can('sopRead', role) || ownerCan('ownerStaff', role);
export const canRunPayroll = (role: string | null | undefined) => can('hrPayroll', role);
export const canReviewApprovals = (role: string | null | undefined) => can('approvals', role);
export const canViewDepotFinance = (role: string | null | undefined) => can('depotFinance', role);
// Role identity helpers for shell SELECTION — "which console do we render for this
// account". Kept exact on purpose: a super admin must still land on the executive
// dashboard, not the operator's top-tab console. For "may this account open the page",
// use the canUseXConsole() gates below instead.
export const isDepotOperator = (role: string | null | undefined) => role === 'KEPALA_DEPOT';
export const isDepotManager = (role: string | null | undefined) => role === 'MANAGER';

/**
 * Roles whose depots are a RESOLVED SET (own depot plus the supervision hierarchy, or for a
 * franchise owner the depots they own), mirroring the platform's `DEPOT_SCOPED_ROLES`.
 * auth-service refuses their roster read without a named depot when the set holds more than
 * one, so screens must name one.
 */
export const isDepotResolvedRole = (role: string | null | undefined) =>
  session && role === session.role && session.scope
    ? session.scope === 'RESOLVED'
    : role === 'MANAGER' ||
      role === 'SUPERVISOR' ||
      role === 'ASSISTANT_SUPERVISOR' ||
      role === 'FRANCHISE_OWNER';
// GLOBAL-scope settings writes are SUPER_ADMIN-only server-side (settings.controller.ts);
// this mirrors that gate so the UI doesn't offer inputs the server will 403.
export const isSuperAdmin = (role: string | null | undefined) => role === 'SUPER_ADMIN';

// Console-ENTRY gates. These three consoles are role-shaped rather than capability-shaped
// — there is no `wastage` or `checkIn` capability to hang them on — so they stay role
// checks. But a super admin oversees every console and must never be locked out of one,
// which is exactly what the bare `role === 'MANAGER'` comparisons used to do (it holds
// every capability in @hydromart/access yet was refused /driver, /m/manager and 11
// /dashboard pages). Separate from the identity helpers above so shell selection is
// unaffected.
export const canUseManagerConsole = (role: string | null | undefined) =>
  isDepotManager(role) || isSuperAdmin(role);
/** The manager's depot screens (wastage, ratings, loyalty, referral, compare), for its owner too. */
export const canViewManagedDepot = (role: string | null | undefined) =>
  canUseManagerConsole(role) || ownerCan('orderReportsDepot', role);
export const canUseOperatorConsole = (role: string | null | undefined) =>
  isDepotOperator(role) || isSuperAdmin(role);
export const canUseCourierApp = (role: string | null | undefined) =>
  role === 'STAFF_DEPOT' || isSuperAdmin(role);

/**
 * Roles that clock in and out, i.e. who gets a door to the HRIS self-service PWA
 * (/hr/me — face punch, my attendance, my payslip, leave).
 *
 * The whole depot chain punches: depot staff, the depot head, and the two supervision
 * ranks above them. hr-service never gated this by role — it scopes /me endpoints to the
 * linked employee — but no console linked to /hr/me at all, so in practice nobody could
 * reach it without typing the URL. This is the entry gate, not a permission: the server
 * still answers only for a caller with an employee record of their own.
 */
export const canPunchAttendance = (role: string | null | undefined) =>
  role === 'STAFF_DEPOT' ||
  role === 'KEPALA_DEPOT' ||
  role === 'ASSISTANT_SUPERVISOR' ||
  role === 'SUPERVISOR' ||
  isSuperAdmin(role);

// Reseller registry. Now a capability pair in @hydromart/access rather than a
// hand-rolled `isHq() || isDepotManager()` — the read side widened to HR (read-only
// roster in the HR console) and only the server's own map decides that.
// Reward hand-over queue (M14-03). Same capability the loyalty-service route guards on,
// so the tab and the API can never disagree about who may stamp a reward collected.
export const canHandOverRewards = (role: string | null | undefined) => can('rewardHandover', role);
export const canViewResellers = (role: string | null | undefined) => can('resellerView', role);
export const canManageResellers = (role: string | null | undefined) => can('resellerAdmin', role);

/**
 * Which landing `/dashboard` renders for a role. One shared route serves four
 * audiences, so the selection is a pure function here (tested in roles.test.ts)
 * rather than a chain of conditionals inside the page.
 *
 * - `franchise` — owners are redirected to their own overview.
 * - `operator`  — depot operators get the daily action summary (design 1a).
 * - `manager`   — depot managers get ops KPIs + approval/stock/courier widgets.
 * - `executive` — HEAD_OFFICE/SUPER_ADMIN get latency KPIs + network top lists.
 */
export type DashboardLandingView = 'franchise' | 'operator' | 'manager' | 'executive' | 'denied';

export function dashboardLandingView(role: string | null | undefined): DashboardLandingView {
  if (canViewFranchise(role) && !canViewDashboard(role)) return 'franchise';
  if (isDepotOperator(role)) return 'operator';
  if (!canViewDashboard(role)) return 'denied';
  return isDepotManager(role) ? 'manager' : 'executive';
}

/**
 * Route prefixes that belong to a staff console rather than the shop. Two things read
 * this: <AppShell> (console routes get no shop nav/cart/footer/bottom tabs) and
 * RequireAuth (a signed-out hit lands on the staff door, not the customer one).
 *
 * A constant rather than a filesystem fact — the alternative was moving ~25 customer
 * route directories under app/(shop)/ just to escape one layout. `/resellers` is
 * deliberately ABSENT: it has no console layout of its own, so stripping the shop chrome
 * would leave it with no navigation at all.
 */
export const CONSOLE_PREFIXES = ['/hq', '/dashboard', '/hr', '/driver', '/m'] as const;

/** Boundary-aware, so `/m` claims `/m/manager` but never `/mother`. */
export function isConsolePath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return CONSOLE_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/**
 * Where a role belongs after signing in at the staff door — and where the "back home"
 * button on a denial screen points. Composed from the gates above rather than a second
 * role map, so it can't drift from them.
 */
/**
 * The sign-in door for a path, and the one to send someone to on sign-out.
 *
 * `/hq/login` is the staff-branded door, but the Ops binary prunes the whole `/hq` subtree —
 * so every console screen was redirecting an expired session, and every sign-out button, to a
 * route that is not in that bundle. There was no way back into the app. `/login` is kept by
 * every binary and signs a staff account in exactly the same way (phone + OTP, then `next`),
 * so it is the fallback whenever the branded door is not served here.
 */
export function staffDoor(pathname: string | null | undefined): string {
  if (!isConsolePath(pathname)) return '/login';
  return isServedHere('/hq/login') ? '/hq/login' : '/login';
}

/**
 * The /hq screens a role may open, in landing order: its work hub first (`HQ_WORK_HUB`), then
 * the rail's order; page-only forms are never a landing.
 *
 * `lib/hq-nav.ts` imports `can` and `isHq` from here, so this is a cycle — and a safe one:
 * neither module CALLS the other while it is being evaluated. `HQ_GROUPS` is a table of
 * literals, `consoleHome` only reads it when somebody signs in. Written down because the
 * next person to see two files importing each other will want to know it was checked.
 */
function hqLanding(role: string | null | undefined): string[] {
  return hqLandingItems(role).map((i) => i.href);
}

/** A screen INSIDE the HQ console, as opposed to a door the rail carries out of it. */
const isHqPath = (href: string) => href === '/hq' || href.startsWith('/hq/');

export function consoleHome(
  role: string | null | undefined,
  native: boolean = isNativeShell(),
): string {
  // Every candidate is checked against what THIS binary serves. The Ops app prunes `/hq` and
  // most HR console pages (keeping attendance and `/hr/me`), so an HQ or HR role could land on a route not in
  // the bundle — "Kembali ke konsol" landed on nothing. Falling through to the next surface the
  // role can actually reach is the honest answer; on the web nothing is pruned and the order
  // below is unchanged.
  const first = (...candidates: string[]): string | null =>
    candidates.find((c) => isServedHere(c)) ?? null;
  if (isHq(role)) {
    /*
     * `/hq` is the overview, and the overview is a `dashboard` screen — every number on it
     * comes from `dashboard/executive`. FINANCE holds the console door and not `dashboard`,
     * so sending it here would land it on the one page in the console it cannot read, on
     * every sign-in. The first rail item the role can actually use is the honest home;
     * for head office and the director that is still `/hq`, so nothing moves for them.
     *
     * CA-2-17: "the first rail item" is not the same as "the first HQ SCREEN". The HQ rail
     * carries three doors OUT of the console — `/dashboard`, `/hr`, `/resellers` — and the
     * one FINANCE reaches first is `/hr`, so a finance account signed in at the staff door
     * and landed in the HR console every single time. Measured 2026-09-02:
     * `consoleHome('FINANCE')` returned `/hr`. Worse than a wrong home, the HR rail has no
     * door back (the ops rail has one), so it arrived somewhere it could not leave —
     * "terkurung di sana", exactly as the card says.
     *
     * So: an actual `/hq` screen first, and the cross-console doors only as the fallback
     * they were meant to be. Nothing moves for head office or the director, whose first
     * item is `/hq` either way.
     */
    const rail = hqLanding(role);
    const home = first(...rail.filter(isHqPath), ...rail, '/dashboard', '/hr/me');
    if (home) return home;
  }
  if (canUseCourierApp(role)) {
    const home = first('/driver', '/hr/me');
    if (home) return home;
  }
  // `/m/manager` is eight screens built, translated and shipped inside the Ops binary that
  // NOTHING linked to: not this function, not a nav, not a rail — zero inbound references
  // in the whole repo. On a phone it is the manager's console, so it goes ahead of
  // `/dashboard`, which is the desktop rail. On the web the order is unchanged, because
  // there a manager has the room the wide console was drawn for.
  if (native && canUseManagerConsole(role)) {
    const home = first('/m/manager', '/dashboard');
    if (home) return home;
  }
  if (dashboardLandingView(role) !== 'denied') {
    const home = first('/dashboard', '/hr/me');
    if (home) return home;
  }
  if (canViewHr(role)) {
    const home = first('/hr', '/hr/attendance', '/hr/me');
    if (home) return home;
  }
  // MARKETING holds no dashboard capability, so the /dashboard landing would deny it —
  // send it to the surface it actually owns.
  if (canViewCampaigns(role)) {
    const home = first('/dashboard/campaigns', '/dashboard');
    if (home) return home;
  }
  return isStaff(role) ? '/dashboard' : '/products';
}

/**
 * The notification feed a role can actually open.
 *
 * F2: `/notifications` is the CUSTOMER inbox — `GET /notifications/me` is `@Roles(CUSTOMER)`
 * — but HR notifications are pushed to staff and their tap destination fell through to that
 * same path, so a supervisor tapping "Pengajuan cuti masuk" landed on a 403. Staff have
 * three feeds of their own depending on the console they belong to; a role with no ops feed
 * at all (a courier) is sent to the console it does have rather than to a refusal.
 *
 * Composed from the same gates as `consoleHome`, and every candidate checked against what
 * THIS binary serves, for the same reason as there.
 */
export function notificationHome(
  role: string | null | undefined,
  native: boolean = isNativeShell(),
): string {
  if (!isStaff(role)) return '/notifications';
  const first = (...candidates: string[]): string | null =>
    candidates.find((c) => isServedHere(c)) ?? null;
  if (canViewOpsNotifications(role)) {
    if (isHq(role)) {
      const home = first('/hq/notifications', '/dashboard/notifications');
      if (home) return home;
    }
    if (native && canUseManagerConsole(role)) {
      const home = first('/m/manager/notifications', '/dashboard/notifications');
      if (home) return home;
    }
    const home = first('/dashboard/notifications', '/hq/notifications');
    if (home) return home;
  }
  return consoleHome(role, native);
}

/**
 * The roles an invite form may offer this viewer — exactly what auth-service will accept,
 * because it is the same `canGrantRole` (SEC-AUDIT CORE-1). Both invite forms used to list
 * every role for everyone, so head office could pick SUPER_ADMIN or FINANCE and learn from
 * a 403 that it may not. Order is the form's own.
 */
export const grantableRoles = <R extends string>(
  roles: readonly R[],
  actor: string | null | undefined,
): R[] => roles.filter((role) => canGrantRole(actor, role));
