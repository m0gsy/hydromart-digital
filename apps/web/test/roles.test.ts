import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  canManageEarningRules,
  canManageRoster,
  canManagePricing,
  canViewDashboard,
  canPunchAttendance,
  canUseCourierApp,
  canUseManagerConsole,
  canUseOperatorConsole,
  consoleHome,
  loadSessionCapabilities,
  dashboardLandingView,
  isConsolePath,
  isDepotManager,
  isDepotOperator,
  isDepotResolvedRole,
  isHq,
  isStaff,
  voucherNeedsDepot,
} from '@/lib/roles';

// The capability MAP is tested in @hydromart/access. These lock the web-only gates
// that are deliberately NOT capabilities (coarse role checks + finance-config roles).

describe('isStaff', () => {
  it('is false for customer / empty / nullish', () => {
    for (const r of ['CUSTOMER', '', null, undefined]) expect(isStaff(r)).toBe(false);
  });
  it('is true for any non-customer role', () => {
    for (const r of ['KEPALA_DEPOT', 'MANAGER', 'FINANCE', 'SUPER_ADMIN']) expect(isStaff(r)).toBe(true);
  });
});

describe('isHq (SUPER_ADMIN + HEAD_OFFICE only, NOT depot manager)', () => {
  it('admits only the two head-of-network roles', () => {
    expect(isHq('HEAD_OFFICE')).toBe(true);
    expect(isHq('SUPER_ADMIN')).toBe(true);
  });
  it('denies depot manager despite its dashboard power (design 20c)', () => {
    expect(isHq('MANAGER')).toBe(false);
    expect(canViewDashboard('MANAGER')).toBe(true); // has dashboard...
    expect(isHq('MANAGER')).toBe(false); // ...but not HQ reach
  });
});

describe('canManageEarningRules (finance config, role-gated directly)', () => {
  it('is FINANCE or SUPER_ADMIN only', () => {
    expect(canManageEarningRules('FINANCE')).toBe(true);
    expect(canManageEarningRules('SUPER_ADMIN')).toBe(true);
    expect(canManageEarningRules('MANAGER')).toBe(false);
  });

  // WEB-02: the server guards the routes with the `earningRules` capability, which a custom role
  // can hold. A role name compared here made the screen and the server disagree.
  it('follows the session capabilities, so a custom role that holds earningRules sees the screen', () => {
    loadSessionCapabilities('CUSTOM_PAYOUT', ['earningRules']);
    expect(canManageEarningRules('CUSTOM_PAYOUT')).toBe(true);
    loadSessionCapabilities('FINANCE', []); // the server took it away from FINANCE
    expect(canManageEarningRules('FINANCE')).toBe(false);
    loadSessionCapabilities(null, null);
    expect(canManageEarningRules('FINANCE')).toBe(true); // compiled default again
  });
});

describe('capability wrappers delegate to the shared map', () => {
  it('canManagePricing maps to depotAdmin (manager/super-admin)', () => {
    expect(canManagePricing('MANAGER')).toBe(true);
    expect(canManagePricing('KEPALA_DEPOT')).toBe(false);
  });
});

// A franchise owner runs the depots they own, so the console treats them like a manager for REACH
// (a set of depots, named per request) while their LANDING stays their own overview: giving them
// `dashboard` to open the executive page would send them to a network screen they have no scope for.
describe('franchise owner is a depot-scoped operator', () => {
  it('is a resolved-scope role, like the supervision chain', () => {
    expect(isDepotResolvedRole('FRANCHISE_OWNER')).toBe(true);
    expect(isDepotResolvedRole('HEAD_OFFICE')).toBe(false);
  });

  it('keeps landing on its own overview, not the executive or manager page', () => {
    expect(canViewDashboard('FRANCHISE_OWNER')).toBe(false);
    expect(dashboardLandingView('FRANCHISE_OWNER')).toBe('franchise');
  });

  it('must name a depot for a new voucher, like any depot-scoped author', () => {
    expect(voucherNeedsDepot('FRANCHISE_OWNER')).toBe(true);
    expect(voucherNeedsDepot('HEAD_OFFICE')).toBe(false);
  });

  it('follows the scope the server reports for the signed-in owner', () => {
    loadSessionCapabilities('FRANCHISE_OWNER', ['orderQueue'], 'RESOLVED');
    expect(isDepotResolvedRole('FRANCHISE_OWNER')).toBe(true);
    loadSessionCapabilities('FRANCHISE_OWNER', ['orderQueue'], 'GLOBAL');
    expect(isDepotResolvedRole('FRANCHISE_OWNER')).toBe(false);
    loadSessionCapabilities(null, null);
  });
});

describe('dashboardLandingView (one route, four audiences)', () => {
  it('redirects franchise owners to their own overview', () => {
    expect(dashboardLandingView('FRANCHISE_OWNER')).toBe('franchise');
  });
  it('gives depot operators the daily summary, managers the ops landing', () => {
    expect(dashboardLandingView('KEPALA_DEPOT')).toBe('operator');
    expect(dashboardLandingView('MANAGER')).toBe('manager');
  });
  it('gives head-office roles the executive view', () => {
    for (const r of ['HEAD_OFFICE', 'SUPER_ADMIN']) expect(dashboardLandingView(r)).toBe('executive');
  });
  it('denies customers, FINANCE (no dashboard capability), and unknown/nullish roles', () => {
    for (const r of ['CUSTOMER', 'FINANCE', 'NOPE', '', null, undefined]) expect(dashboardLandingView(r)).toBe('denied');
  });
});

describe('role identity helpers', () => {
  it('match exactly one role each', () => {
    expect(isDepotOperator('KEPALA_DEPOT')).toBe(true);
    expect(isDepotOperator('MANAGER')).toBe(false);
    expect(isDepotManager('MANAGER')).toBe(true);
    expect(isDepotManager('KEPALA_DEPOT')).toBe(false);
  });

  // The identity helpers must stay exact even though the ENTRY gates below let a super
  // admin in: if isDepotOperator() widened, dashboardLandingView() would hand a super
  // admin the operator console instead of the executive one.
  it('stay exact for SUPER_ADMIN, so shell selection is unchanged', () => {
    expect(isDepotOperator('SUPER_ADMIN')).toBe(false);
    expect(isDepotManager('SUPER_ADMIN')).toBe(false);
    expect(dashboardLandingView('SUPER_ADMIN')).toBe('executive');
  });
});

// The bug these gates fix: a super admin holds every capability in @hydromart/access yet
// was refused /driver, /m/manager and 11 /dashboard pages, because those compared the
// role string exactly.
describe('console entry gates', () => {
  it('admit the console owner and the super admin, nobody else', () => {
    expect(canUseManagerConsole('MANAGER')).toBe(true);
    expect(canUseOperatorConsole('KEPALA_DEPOT')).toBe(true);
    expect(canUseCourierApp('STAFF_DEPOT')).toBe(true);
    for (const gate of [canUseManagerConsole, canUseOperatorConsole, canUseCourierApp]) {
      expect(gate('SUPER_ADMIN')).toBe(true);
      for (const r of ['CUSTOMER', 'FINANCE', 'HR', 'NOPE', '', null, undefined]) {
        expect(gate(r)).toBe(false);
      }
    }
  });

  it('do not admit each other — a manager is still not a courier', () => {
    expect(canUseCourierApp('MANAGER')).toBe(false);
    expect(canUseManagerConsole('KEPALA_DEPOT')).toBe(false);
    expect(canUseOperatorConsole('MANAGER')).toBe(false);
  });
});

// The whole depot chain clocks in, not just the two roles with an obvious shift.
describe('canPunchAttendance', () => {
  it('admits every depot rank that clocks in', () => {
    for (const r of ['STAFF_DEPOT', 'KEPALA_DEPOT', 'ASSISTANT_SUPERVISOR', 'SUPERVISOR']) {
      expect(canPunchAttendance(r)).toBe(true);
    }
    expect(canPunchAttendance('SUPER_ADMIN')).toBe(true);
  });

  it('leaves the office roles and customers out', () => {
    for (const r of ['CUSTOMER', 'HEAD_OFFICE', 'FINANCE', 'HR', 'NOPE', '', null, undefined]) {
      expect(canPunchAttendance(r)).toBe(false);
    }
  });
});

// Both the shop-chrome split and the login-door choice read this, so a wrong answer
// either strips a customer page of its nav or sends a courier to the customer door.
describe('isConsolePath', () => {
  it('claims a console root and everything under it', () => {
    for (const p of ['/hq', '/hq/orders', '/dashboard', '/dashboard/inventory', '/hr/me', '/driver', '/m/manager'])
      expect(isConsolePath(p)).toBe(true);
  });

  it('respects the segment boundary — /m does not swallow /mother', () => {
    for (const p of ['/mother', '/hqx', '/dashboards', '/driverless'])
      expect(isConsolePath(p)).toBe(false);
  });

  it('leaves the shop (and /resellers, which has no console layout) alone', () => {
    for (const p of ['/', '/products', '/cart', '/login', '/resellers', '', null, undefined])
      expect(isConsolePath(p)).toBe(false);
  });
});

describe('consoleHome', () => {
  it('sends each role to the console it owns', () => {
    for (const r of ['HEAD_OFFICE', 'SUPER_ADMIN', 'DIREKTUR']) expect(consoleHome(r)).toBe('/hq');
    expect(consoleHome('STAFF_DEPOT')).toBe('/driver');
    for (const r of ['MANAGER', 'KEPALA_DEPOT', 'SUPERVISOR', 'FRANCHISE_OWNER'])
      expect(consoleHome(r)).toBe('/dashboard');
    expect(consoleHome('HR')).toBe('/hr');
    expect(consoleHome('MARKETING')).toBe('/dashboard/campaigns');
  });

  it('sends a customer to the shop, never into a console', () => {
    for (const r of ['CUSTOMER', '', null, undefined]) expect(consoleHome(r)).toBe('/products');
  });

  /**
   * `/m/manager` is the manager's phone console — eight screens that shipped inside the
   * Ops binary with nothing in the repo linking to them, this function included. It goes
   * ahead of `/dashboard` only in the native shell: on the web a manager has the width
   * the wide console was drawn for, and moving them would be a downgrade.
   */
  it('sends a manager to the phone console inside the binary, and only there', () => {
    expect(consoleHome('MANAGER', true)).toBe('/m/manager');
    expect(consoleHome('MANAGER', false)).toBe('/dashboard');
    // A courier is a courier in both: /driver comes first either way.
    expect(consoleHome('STAFF_DEPOT', true)).toBe('/driver');
    // Not a manager console, so the native flag changes nothing.
    expect(consoleHome('KEPALA_DEPOT', true)).toBe('/dashboard');
    expect(consoleHome('CUSTOMER', true)).toBe('/products');
  });

  // The regression this fixes: /hq/login bounced on an exact HEAD_OFFICE/SUPER_ADMIN
  // check, so a DIREKTUR signed in and then sat on the login screen.
  it('never lands a role on a page its own gate would deny', () => {
    expect(isConsolePath(consoleHome('DIREKTUR'))).toBe(true);
    expect(consoleHome('DIREKTUR')).toBe('/hq');
  });
});

/*
 * B7. `/dashboard/shift` gated its Atur-shift button on `isStaff` — "anybody who is not a
 * customer" — while writing the roster needs `driverRoster`. A DEPOT_OPERATOR got a
 * clickable grid where every click 403'd and the cell snapped back with no explanation.
 */
describe('canManageRoster', () => {
  it('lets the roles that actually hold driverRoster edit the roster', () => {
    expect(canManageRoster('KEPALA_DEPOT')).toBe(true);
    expect(canManageRoster('MANAGER')).toBe(true);
    // A franchise owner schedules the couriers of the depots they own (fenced server-side to those).
    expect(canManageRoster('FRANCHISE_OWNER')).toBe(true);
    expect(canManageRoster('SUPER_ADMIN')).toBe(true);
  });

  it('refuses depot staff, who can read the grid but not write it', () => {
    expect(canManageRoster('STAFF_DEPOT')).toBe(false);
    // the roster read is guarded by driverRoster too, so these roles must not be offered the screen
    for (const r of ['SUPERVISOR', 'ASSISTANT_SUPERVISOR', 'FINANCE', 'MARKETING']) {
      expect(canManageRoster(r)).toBe(false);
    }
    expect(canManageRoster('CUSTOMER')).toBe(false);
    expect(canManageRoster(null)).toBe(false);
    expect(canManageRoster(undefined)).toBe(false);
  });
});

/**
 * The Ops binary prunes the whole `/hq` subtree, `/hq/login` included, while every console
 * screen sent an expired session and every sign-out button there. The redirect landed on a
 * route that is not in that bundle: no error, no door, no way back into the app — on a binary
 * that was already in Play internal testing.
 *
 * The prune list is read from `NEXT_PUBLIC_MOBILE_PRUNED` at module load (the build writes it,
 * so it cannot disagree with what was pruned), hence the re-import per case.
 */
describe('staffDoor / consoleHome respect what this binary actually serves', () => {
  async function load(pruned: string | undefined) {
    vi.resetModules();
    if (pruned === undefined) vi.stubEnv('NEXT_PUBLIC_MOBILE_PRUNED', '');
    else vi.stubEnv('NEXT_PUBLIC_MOBILE_PRUNED', pruned);
    return import('@/lib/roles');
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('uses the branded staff door on the web, where nothing is pruned', async () => {
    const { staffDoor } = await load(undefined);
    expect(staffDoor('/dashboard/orders')).toBe('/hq/login');
    expect(staffDoor('/hr/me')).toBe('/hq/login');
    expect(staffDoor('/products')).toBe('/login');
  });

  it('falls back to /login in a binary that pruned /hq', async () => {
    const { staffDoor } = await load('/hq/*,/hr');
    expect(staffDoor('/dashboard/orders')).toBe('/login');
    expect(staffDoor('/hr/me')).toBe('/login');
  });

  it('never sends an HQ or HR role to a console the binary dropped', async () => {
    const { consoleHome } = await load('/hq/*,/hr');
    // /hq is gone; a head-office account still has the depot console in the Ops app.
    expect(consoleHome('HEAD_OFFICE')).toBe('/dashboard');
    // The HR console index is pruned, but its attendance screen is available in Ops.
    expect(consoleHome('HR')).toBe('/hr/attendance');
  });

  it('keeps the web answers unchanged', async () => {
    const { consoleHome } = await load(undefined);
    expect(consoleHome('HEAD_OFFICE')).toBe('/hq');
    expect(consoleHome('HR')).toBe('/hr');
    expect(consoleHome('STAFF_DEPOT')).toBe('/driver');
    expect(consoleHome('CUSTOMER')).toBe('/products');
  });
});
