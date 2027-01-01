import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Flow PR-3a moved the depot-console menu data out of the rail component into
 * `lib/ops-nav.ts`. A move changes nothing anyone sees: for each of the 13 roles, in the web
 * build and in the Ops APK, the menu is the one recorded from the rail BEFORE the move
 * (`fixtures/ops-menu-baseline.json`, written from `components/dashboard/ops-rail` on main).
 *
 * PR-3b regrouped the screens into hubs, so the screens are compared as a set per role. It
 * added one row on purpose: the operator console's own settings screen, which its bar always
 * showed, became a row of the table with its page's gate (`canUseOperatorConsole`). And the
 * HQ door of a console role without the overview (FINANCE, web only: Ops has no /hq) leads
 * to the first HQ screen it may open instead of the overview that refuses it.
 */
const ADDED: Record<string, string[]> = {
  // Owner decision 2026-11-20: the sales-history import gets a door for every holder of
  // salesImportAdmin (managers and franchise owners had none; head office had only an export-screen button).
  DIREKTUR: ['salesImport /dashboard/sales-import', 'visits /dashboard/visits', 'prospects /dashboard/prospects'],
  // ...and the owner now RUNS the depots they own (owner decision 2026-12-11: "franchise bisa juga
  // urus depotnya sendiri"): the depot floor, not the manager's price/depot/approval/purchasing
  // rows. Their reach is the depots their owner row names, so every row below is fenced to those.
  FRANCHISE_OWNER: [
    'salesImport /dashboard/sales-import',
    'audit /dashboard/audit',
    'broadcast /dashboard/broadcast',
    'cashbook /dashboard/cashbook',
    'commission /dashboard/commission',
    'crm /dashboard/crm',
    'customers /dashboard/customers',
    'disputes /dashboard/disputes',
    'handover /dashboard/handover',
    'huddle /dashboard/huddle',
    'incidents /dashboard/incidents',
    'inventory /dashboard/inventory',
    'maintenance /dashboard/maintenance',
    'meter /dashboard/meter',
    'monthlyReview /dashboard/monthly-review',
    'orders /dashboard/orders',
    'paymentRecon /dashboard/payment-recon',
    'reports /dashboard/reports',
    'settlements /dashboard/settlements',
    'shift /dashboard/shift',
    'tracking /dashboard/tracking',
    'walkIn /dashboard/walk-in',
    // ...and, by the owner's choice ("operasional + manajer + SDM depot"), the manager's decisions
    // over their own depots and the people in them. Not the catalogue editor (catalogWrite).
    'approvalsQueue /dashboard/approvals',
    'churn /dashboard/churn',
    'depots /dashboard/depots',
    'expenseClaims /dashboard/expense-claims',
    'held /dashboard/held',
    'hrLeave /hr/leave',
    'hrLoans /hr/loans',
    'notifications /dashboard/notifications',
    'payments /dashboard/payments',
    'pricing /dashboard/pricing',
    'promoRules /dashboard/promo-rules',
    'prospects /dashboard/prospects',
    'purchaseOrders /dashboard/purchase-orders',
    'quality /dashboard/quality',
    'recommendations /dashboard/recommendations',
    'redemptions /dashboard/redemptions',
    'resellers /resellers',
    'settings /dashboard/settings',
    'subscriptions /dashboard/subscriptions',
    'suppliers /dashboard/suppliers',
    'targets /dashboard/targets',
    'teamPerformance /dashboard/team-performance',
    'visits /dashboard/visits',
    'vouchers /dashboard/vouchers',
    'wholesale /dashboard/wholesale',
    // Owner decision 2026-12-29: the franchise owner runs their depots alone. The manager's own
    // screens, courier pay, the P&L, and two doors that are theirs only: refunds and fixed costs.
    'compare /dashboard/compare',
    'depotCosts /dashboard/depot-costs',
    'earningRules /dashboard/earning-rules',
    'loyalty /dashboard/loyalty',
    'monthlyPnl /dashboard/monthly-pnl',
    // The products, banners and tax of their own depot.
    'manageProducts /dashboard/products/manage',
    'promo /dashboard/promotions',
    'tax /dashboard/tax',
    'ratings /dashboard/ratings',
    'referral /dashboard/referral',
    'refunds /dashboard/refunds',
    'staffOnboarding /dashboard/onboarding',
    'wastage /dashboard/wastage',
    // ...and is the HR desk there: the door into the /hr console, and who has not read an SOP.
    'hrEmployees /hr/employees',
    'sop /dashboard/sop',
    'staff /dashboard/staff',
  ],
  HEAD_OFFICE: ['salesImport /dashboard/sales-import', 'visits /dashboard/visits', 'quality /dashboard/quality', 'held /dashboard/held', 'prospects /dashboard/prospects'],
  MANAGER: ['salesImport /dashboard/sales-import', 'visits /dashboard/visits'],
  SUPER_ADMIN: ['salesImport /dashboard/sales-import', 'visits /dashboard/visits', 'quality /dashboard/quality', 'held /dashboard/held', 'prospects /dashboard/prospects'],
  // AREA-2a: B2B prospects, a row for every holder of b2bProspectRead or b2bProspectWork.
  MARKETING: ['prospects /dashboard/prospects', 'notifications /dashboard/notifications'],
  // Notification plan 2026-12-21: the staff feed opens to every staff role (`ownNotifPrefs`, not `opsNotif`),
  // because an assistant supervisor, HR, finance and marketing are sent notifications (a leave to sign, a refund to
  // decide, an announcement) and had no list to read them in.
  FINANCE: ['notifications /dashboard/notifications'],
  HR: ['notifications /dashboard/notifications'],
  // and the head of depot's /dashboard (their operator home) is a row with the page's gate.
  // HD-14: quality hold, lab tests and permits; the orders a hold holds back.
  KEPALA_DEPOT: ['operations /dashboard', 'visits /dashboard/visits', 'quality /dashboard/quality', 'held /dashboard/held', 'prospects /dashboard/prospects'],
  // HD-15B PR-5: supervisor visits, a door for every holder of visitRead.
  // Owner decision 2027-01-01: they decide the leave and the expense claims of their company depots.
  ASSISTANT_SUPERVISOR: [
    'visits /dashboard/visits',
    'notifications /dashboard/notifications',
    'hrLeave /hr/leave',
    'expenseClaims /dashboard/expense-claims',
  ],
  SUPERVISOR: ['visits /dashboard/visits'],
};
// Owner decision 2026-12-30: the nightly closing screen, a row for every holder of dailyClose.
for (const role of ['KEPALA_DEPOT', 'MANAGER', 'HEAD_OFFICE', 'DIREKTUR', 'FRANCHISE_OWNER', 'SUPER_ADMIN']) {
  (ADDED[role] ??= []).push('closing /dashboard/closing');
}
// PR-3d merged three screens into their twins; their rows went with them (the routes redirect).
const REMOVED: Record<string, string[]> = {
  MANAGER: ['depotSettings /dashboard/depot-settings', 'profile /dashboard/profile'],
  SUPER_ADMIN: ['depotSettings /dashboard/depot-settings', 'profile /dashboard/profile'],
};
const MOVED: Record<string, [from: string, to: string]> = {
  FINANCE: ['hqConsole /hq', 'hqConsole /hq/search'],
};
type Menus = Record<string, Record<string, string[]>>;
/** A role's screens as a set, whatever hub holds them. */
const screensOf = (m: Menus) =>
  Object.fromEntries(
    Object.entries(m).map(([role, groups]) => [role, Object.values(groups).flat().sort()]),
  );
/** The baseline's screens with the rows 3b changed on purpose. */
const expectedOf = (m: Menus) =>
  Object.fromEntries(
    Object.entries(screensOf(m)).map(([role, screens]) => {
      const moved = MOVED[role];
      const kept = moved ? screens.map((s) => (s === moved[0] ? moved[1] : s)) : screens;
      const gone = new Set(REMOVED[role] ?? []);
      return [role, [...kept.filter((s) => !gone.has(s)), ...(ADDED[role] ?? [])].sort()];
    }),
  );
const ROLES = [
  'CUSTOMER',
  'STAFF_DEPOT',
  'KEPALA_DEPOT',
  'ASSISTANT_SUPERVISOR',
  'SUPERVISOR',
  'MANAGER',
  'DIREKTUR',
  'FRANCHISE_OWNER',
  'HEAD_OFFICE',
  'FINANCE',
  'HR',
  'MARKETING',
  'SUPER_ADMIN',
];
const baseline = JSON.parse(
  readFileSync(join(process.cwd(), 'test/fixtures/ops-menu-baseline.json'), 'utf8'),
) as Record<'web' | 'ops', Record<string, Record<string, string[]>>>;

async function menus(): Promise<Record<string, Record<string, string[]>>> {
  const { GROUPS } = await import('@/lib/ops-nav');
  const out: Record<string, Record<string, string[]>> = {};
  for (const role of ROLES) {
    out[role] = {};
    for (const g of GROUPS) {
      const items = g.items.filter((i) => i.show(role)).map((i) => `${i.labelKey} ${i.href}`);
      if (items.length) out[role][g.headKey] = items;
    }
  }
  return out;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('ops menu after the move to lib/ops-nav', () => {
  it('web: every role sees exactly the menu it saw before', async () => {
    expect(screensOf(await menus())).toEqual(expectedOf(baseline.web));
  });

  it('Ops APK: every role sees exactly the menu it saw before', async () => {
    // The Ops build's prune list, as `canOpenRoute per binary` in route-access.test pins it.
    vi.stubEnv('NEXT_PUBLIC_MOBILE_PRUNED', '/hq/*,/hr,/hr/employees/*,/hr/payroll/*');
    vi.stubEnv('NEXT_PUBLIC_MOBILE_SEGMENTS', 'dashboard,driver,hr,m,resellers,login,products');
    vi.resetModules();
    // PR-4: leave ships in the Ops APK, so whoever had the leave row on the web has it there.
    const leave = 'hrLeave /hr/leave';
    const expected = Object.fromEntries(
      Object.entries(expectedOf(baseline.ops)).map(([role, screens]) => [
        role,
        expectedOf(baseline.web)[role]?.includes(leave) && !screens.includes(leave)
          ? [...screens, leave].sort()
          : // The HR console's staff list is not in the Ops APK, so an owner's door to it is not either.
            screens.filter((s) => s !== 'hrEmployees /hr/employees'),
      ]),
    );
    expect(screensOf(await menus())).toEqual(expected);
  });
});
