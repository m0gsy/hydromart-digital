import { ForbiddenException } from '@nestjs/common';

import { customRoleScope, roleScopeSetting, type CustomRoleScope } from '@hydromart/access';

import { Role } from '../domain/role.enum';
import { AuthenticatedUser } from '../http/authenticated-user';

/**
 * Roles locked to a SINGLE depot — their own `assignedDepotId`, straight off the access
 * token with no lookup.
 *
 * STAFF_DEPOT is locked even though its predecessor DRIVER was not: depot staff belong to
 * one depot. An account in this set with no depot fails closed.
 */
export const DEPOT_LOCKED_ROLES: ReadonlySet<Role> = new Set([Role.STAFF_DEPOT, Role.KEPALA_DEPOT]);

/**
 * Roles whose depots are a RESOLVED SET rather than a single token claim: the supervision
 * chain: an assistant supervisor covers many depots, a supervisor covers their assistants',
 * a manager covers their supervisors' — and a franchise owner covers the depots they OWN.
 *
 * FRANCHISE_OWNER is here because an owner runs their own depots (orders, stock, couriers,
 * the till), not only reads their money. Left out, they were network-wide to every scope
 * check, so handing them any depot capability would have opened every other franchise's depot.
 * depot-service resolves their set from Depot.ownerId; `assertDepotOwnership` stays on the
 * routes that already carry it, as a check against the row itself that does not depend on a
 * cached set.
 *
 * A set is too large and too mutable to live in a JWT, so DepotScopeGuard resolves it per
 * request from depot-service and caches it briefly. MANAGER moves here from the locked set
 * in the same change that starts resolving — never earlier, or every existing manager
 * would widen to the whole network for a release.
 */
export const DEPOT_SCOPED_ROLES: ReadonlySet<Role> = new Set([
  Role.ASSISTANT_SUPERVISOR,
  Role.SUPERVISOR,
  Role.MANAGER,
  Role.FRANCHISE_OWNER,
]);

/**
 * The depot reach of a role. Precedence: a SUPER_ADMIN's setting on a built-in role, then a
 * custom role's declared scope (an unknown or archived custom key answers LOCKED), then the
 * compiled sets above. So the only ways to see the whole network are a built-in that is
 * compiled that way, or a role a SUPER_ADMIN deliberately declared GLOBAL.
 */
const KNOWN_ROLES: ReadonlySet<string> = new Set(Object.values(Role));

export function effectiveScope(role: Role | string): CustomRoleScope {
  const set = roleScopeSetting(role) ?? customRoleScope(role);
  if (set) return set;
  if (DEPOT_LOCKED_ROLES.has(role as Role)) return 'LOCKED';
  if (DEPOT_SCOPED_ROLES.has(role as Role)) return 'RESOLVED';
  // A string that is neither a built-in role nor a custom one is something this build does not
  // know. Narrowest shape, so it can only ever see less - never the whole network.
  return KNOWN_ROLES.has(role) ? 'GLOBAL' : 'LOCKED';
}

export function isDepotLocked(role: Role | string): boolean {
  return effectiveScope(role) === 'LOCKED';
}

/** Whether this role sees a resolved SET of depots rather than one or all of them. */
export function isDepotResolved(role: Role | string): boolean {
  return effectiveScope(role) === 'RESOLVED';
}

/** Whether depot scoping applies at all. Everyone else (HQ, finance, system) sees all. */
export function isDepotScoped(role: Role | string): boolean {
  return effectiveScope(role) !== 'GLOBAL';
}

/**
 * The depots a caller may touch, or `undefined` for an unscoped caller.
 *
 * `depotIds` is filled in by DepotScopeGuard; the `[depotId]` fallback keeps by-id checks
 * correct on paths that build a user object by hand (tests, internal callers) without
 * passing through the guard.
 */
function allowedDepots(
  user: Pick<AuthenticatedUser, 'role' | 'depotId' | 'depotIds'>,
): readonly string[] | undefined {
  if (!isDepotScoped(user.role)) {
    return undefined;
  }
  if (user.depotIds) {
    return user.depotIds;
  }
  // An owner's token depot is no claim on a depot (see DepotScopeGuard): without the resolved
  // set they have none, so a hand-built caller fails closed instead of inheriting a placement.
  if (user.role === Role.FRANCHISE_OWNER) {
    return [];
  }
  return user.depotId ? [user.depotId] : [];
}

/**
 * The depots a scoped caller may touch, or `undefined` for an unscoped one, WITHOUT refusing an
 * empty set. For reads that narrow what they show (a settings view that lists every depot's own
 * value) instead of denying outright: a caller with no depot simply sees none of those rows.
 */
export function scopedDepotSet(
  user: Pick<AuthenticatedUser, 'role' | 'depotId' | 'depotIds'> | undefined,
): readonly string[] | undefined {
  return user ? allowedDepots(user) : undefined;
}

/**
 * Assert a caller may act on a resource that belongs to `resourceDepotId`.
 *
 * Complements DepotScopeGuard: the guard closes the LIST/enumeration vector (depotId in the
 * request), this closes the BY-ID vector — call it in a service/controller after loading a
 * row whose depot isn't in the request URL (e.g. `GET /order-disputes/:id`). Membership in
 * the caller's set, so it covers a locked role (a one-element set) and a supervisor (many)
 * with the same check. No-op for unscoped roles and the system principal.
 *
 * An empty set denies: a supervisor with nothing assigned sees nothing, never everything.
 */
export function assertDepotAccess(
  user: Pick<AuthenticatedUser, 'role' | 'depotId' | 'depotIds'> | undefined,
  resourceDepotId: string | null | undefined,
): void {
  if (!user) {
    return;
  }
  const allowed = allowedDepots(user);
  if (!allowed) {
    return;
  }
  if (!resourceDepotId || !allowed.includes(resourceDepotId)) {
    throw new ForbiddenException(
      'Akun ini hanya boleh mengakses depot yang menjadi tanggung jawabnya.',
    );
  }
}

/**
 * Who may write a row that belongs to a depot, or to none (a national holiday, a network-wide product).
 *
 * A row of no depot is every depot's, so a franchise owner is refused it: they run the depots they own and
 * nothing beyond (owner, 2026-12-29). For everybody else the depot is checked when there is one.
 */
export function assertRowDepot(
  user: Pick<AuthenticatedUser, 'role' | 'depotId' | 'depotIds'>,
  depotId: string | null | undefined,
): void {
  if (depotId || user.role === Role.FRANCHISE_OWNER) assertDepotAccess(user, depotId);
}

/**
 * Assert a FRANCHISE_OWNER only touches a depot they OWN. Stronger than set membership: it
 * compares the row's recorded owner to the caller, so it stays correct even if a resolved
 * set is stale. Call it after loading the depot's owners.
 *
 * Fail-closed: a null/unknown owner never matches, so an owner is denied a depot with no
 * recorded owner rather than granted it.
 */
export function assertDepotOwnership(
  user: Pick<AuthenticatedUser, 'role' | 'sub'> | undefined,
  depotOwnerIds: string | readonly string[] | null | undefined,
): void {
  if (!user || user.role !== Role.FRANCHISE_OWNER) {
    return;
  }
  // A franchise depot may have several owners; an empty set matches nobody (fail closed).
  const owners = typeof depotOwnerIds === 'string' ? [depotOwnerIds] : (depotOwnerIds ?? []);
  if (!owners.includes(user.sub)) {
    throw new ForbiddenException('Akun waralaba ini hanya boleh mengakses depot miliknya.');
  }
}

/**
 * Resolve which depots a LIST query must be scoped to. Use on staff list endpoints that
 * carry no mandatory depotId param (e.g. `GET orders/manage`, `GET deliveries`) so a scoped
 * role only ever lists depots it is responsible for — closing the list-without-filter
 * vector DepotScopeGuard can't see (no depotId in the request to compare).
 *
 * - Scoped role: the caller's set, narrowed to `requestedDepotId` when one is given. Throws
 *   if that depot is outside the set, or if the account has no depots at all (fail-closed).
 *   Rows with a null depot never match an `IN` filter, so they stay correctly invisible to
 *   depot staff — HQ-only.
 * - Everyone else: the requested depot if given, else `undefined` (no filter, sees all).
 *
 * Renamed from `depotScopeFilter`, which returned ONE id: keeping that name would have let
 * every list call site silently narrow a supervisor to a single depot. Deleting it makes
 * each one a compile error instead.
 */
/**
 * The depot filter a REPORT should run with: what the caller asked for, or — when they asked
 * for nothing — what they are responsible for (SEC-AUDIT XCUT-3).
 *
 * `DepotScopeGuard` only checks the depots a request NAMES. A depot-scoped caller who names
 * none therefore passes it, and every handler that read an absent filter as "no filter"
 * answered with the whole network: order reports, delivery SLA, courier shifts with their GPS,
 * the redemption queue, the revenue forecast. Asking for depots stays checked by the guard;
 * this is the other half.
 *
 * `undefined` means unfiltered, and only a network-wide role can reach it.
 */
export function reportScopeIds(
  user: Pick<AuthenticatedUser, 'role' | 'depotId' | 'depotIds'> | undefined,
  requested?: string | readonly string[] | null,
): readonly string[] | undefined {
  const raw = Array.isArray(requested) ? requested : String(requested ?? '').split(',');
  const asked = raw.map((id) => String(id).trim()).filter((id) => id.length > 0);
  return asked.length > 0 ? asked : depotScopeIds(user);
}

export function depotScopeIds(
  user: Pick<AuthenticatedUser, 'role' | 'depotId' | 'depotIds'> | undefined,
  requestedDepotId?: string | null,
): readonly string[] | undefined {
  if (!user) {
    return requestedDepotId ? [requestedDepotId] : undefined;
  }
  const allowed = allowedDepots(user);
  if (!allowed) {
    return requestedDepotId ? [requestedDepotId] : undefined;
  }
  if (allowed.length === 0) {
    throw new ForbiddenException('Akun ini belum diberi tanggung jawab depot manapun.');
  }
  if (requestedDepotId) {
    if (!allowed.includes(requestedDepotId)) {
      throw new ForbiddenException(
        'Akun ini hanya boleh mengakses depot yang menjadi tanggung jawabnya.',
      );
    }
    return [requestedDepotId];
  }
  return allowed;
}

/** Prisma `where` fragment for a depot filter. `undefined` = no filter (sees all). */
export function depotWhere(depotIds: readonly string[] | undefined): { in: string[] } | undefined {
  return depotIds ? { in: [...depotIds] } : undefined;
}
