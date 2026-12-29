import { ExecutionContext, SetMetadata, createParamDecorator } from '@nestjs/common';

import type { Capability } from '@hydromart/access';

import { AuthenticatedUser } from '../http/authenticated-user';
import { Role } from '../domain/role.enum';

export const IS_PUBLIC_KEY = 'isPublic';
export const ROLES_KEY = 'roles';
export const CAPABILITY_KEY = 'capability';
export const SELF_SCOPED_KEY = 'selfScoped';
export const MACHINE_CAPABILITY_KEY = 'machineCapability';
export const OWNER_CAPABILITY_KEY = 'ownerCapability';

export const AUDIT_SELF_RECORDED_KEY = 'auditSelfRecorded';

/**
 * The handler writes its own, fuller audit row (the IP and browser of a sign-in, a masked phone number, the
 * figures of a refund), so the global recorder leaves it alone instead of filing a second, thinner one.
 * The reason is part of the call so a reader of the controller learns why it is not recorded twice.
 */
export const AuditSelfRecorded = (reason: string): MethodDecorator & ClassDecorator =>
  SetMetadata(AUDIT_SELF_RECORDED_KEY, reason);

/** Marks a route public, bypassing the global JWT guard. */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC_KEY, true);

/**
 * Restricts a route to the given roles (enforced by RolesGuard). Accepts the Role
 * enum or plain role strings, so shared `@hydromart/access` CAPABILITIES tuples
 * (readonly string[]) can be spread directly: `@Roles(...CAPABILITIES.inventoryWrite)`.
 */
export const Roles = (...roles: (Role | string)[]): MethodDecorator & ClassDecorator =>
  SetMetadata(ROLES_KEY, roles);

/**
 * Restricts a route to whoever holds `capability` RIGHT NOW.
 *
 * Replaces `@Roles(...CAPABILITIES.x)`, which froze the role list into route metadata
 * the moment the module was imported — so a super admin editing the matrix changed
 * nothing until the next deploy. This stores the capability NAME instead and lets
 * RolesGuard resolve it per request against the live map in @hydromart/access.
 *
 * `@Roles(...)` is untouched and still correct for a fixed set that is not a policy
 * decision (`@Roles(Role.CUSTOMER)` on a customer-only route, service-to-service pairs).
 */
export const Can = (capability: Capability): MethodDecorator & ClassDecorator =>
  SetMetadata(CAPABILITY_KEY, capability);

/**
 * AI-31: on a route that is open to both a person and a machine account (`@ExternalAccess('ai',
 * 'machine')`), the capability a MACHINE token must list in its scopes, in place of the one
 * `@Can` names for people. A person is still judged by `@Can` alone, and a machine by this alone:
 * a machine token that lists the person's capability gets nothing from it. Needs `@Can` beside it.
 */
export const MachineCan = (capability: Capability): MethodDecorator & ClassDecorator =>
  SetMetadata(MACHINE_CAPABILITY_KEY, capability);

/**
 * Opens a route to a franchise owner, for the depots they own (owner decision 2026-12-29: an owner
 * runs their depot without waiting for HR or head office).
 *
 * The capability a FRANCHISE_OWNER needs, in place of the one `@Can` names for everybody else. The
 * other roles are still judged by `@Can` alone, so neither their defaults nor a super admin's
 * runtime edit of that capability moves. Needs `@Can` beside it, on the same handler.
 *
 * It says who may knock, not which depot: the handler still has to refuse a row of another depot,
 * and a row of NO depot, which is the whole network's. `check-depot-scope` treats every route
 * carrying this as reachable by a depot-scoped role.
 */
export const OwnerCan = (capability: Capability): MethodDecorator =>
  SetMetadata(OWNER_CAPABILITY_KEY, capability);

/**
 * PLAT-1: declares that a route needs no role/capability check — either because it takes
 * `@CurrentUser()` and only ever acts on the caller's own identity, or because it takes no
 * subject at all and gives the same answer to any signed-in account (a public VAPID key, a
 * depot's payment info any customer may ask about).
 *
 * Without this, `RolesGuard` had no way to tell "nobody decorated this route" apart from
 * "this route was deliberately left open on purpose", and chose the safer-looking but wrong
 * default: no decorator meant no restriction, for every route, forever. `check-route-authz`
 * proved statically that today's undecorated routes are all one of the two shapes above —
 * but a static proof from THIS RUN says nothing about the next route somebody adds without
 * either `@Can`/`@Roles` or this. This decorator is what lets the guard refuse THAT one at
 * runtime instead of silently admitting it, while keeping every route this repo already
 * audited working exactly as before.
 *
 * `check-route-authz.mjs` requires this decorator wherever it also sees `@CurrentUser()`
 * (the parameter proves the code reads the subject from the token, this is what the guard
 * can see at runtime) OR wherever a `route-authz:` comment gives the no-subject reason.
 */
export const SelfScoped = (): MethodDecorator & ClassDecorator =>
  SetMetadata(SELF_SCOPED_KEY, true);

/** Injects the authenticated user (set by JwtAuthGuard) into a handler parameter. */
export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthenticatedUser => {
    return ctx.switchToHttp().getRequest<{ user: AuthenticatedUser }>().user;
  },
);
