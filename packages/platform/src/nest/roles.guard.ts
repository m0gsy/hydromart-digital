import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';

import { can, isRoleDisabled, type Capability } from '@hydromart/access';

import { AuthenticatedUser } from '../http/authenticated-user';
import { isDepotLocked } from './depot-scope';
import { DepotScopeGuard } from './depot-scope.guard';
import { EXTERNAL_ACCESS_KEY, type ExternalCaller } from './external-access';
import {
  CAPABILITY_KEY,
  IS_PUBLIC_KEY,
  MACHINE_CAPABILITY_KEY,
  OWNER_CAPABILITY_KEY,
  ROLES_KEY,
  SELF_SCOPED_KEY,
} from './decorators';
import { Role } from '../domain/role.enum';

/**
 * Enforces @Can(capability) and @Roles(...). Runs after JwtAuthGuard.
 *
 * @Can resolves against the live capability map, so a super admin's matrix edit takes
 * effect without a deploy. @Roles keeps its literal list, for the routes where the set
 * is a fact rather than a policy (customer-only, service-to-service).
 *
 * PLAT-1: a route with none of @Can/@Roles/@SelfScoped is refused, not admitted. This used
 * to read "no decorator ⇒ no restriction" — which was true for every route `check-route-authz`
 * had already audited, and also true for the next route somebody adds and forgets to
 * decorate, since JwtAuthGuard is a global APP_GUARD and would otherwise be the ONLY check
 * standing between a fresh handler and every signed-in account on the platform. @SelfScoped()
 * is the explicit, checked-in-CI way to say "this one really is fine, it only reads
 * @CurrentUser()" — see that decorator's doc comment.
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    // @Public() routes carry no identity (JwtAuthGuard skipped them), so a class-level
    // @Roles() inherited by a public handler could only ever 403. Those routes carry
    // their own auth (e.g. InternalAuthGuard on the service-to-service pushes).
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const { capability, machineCapability, ownerCapability, roles, selfScoped } = this.required(context);
    // HD-2: a machine account holds no role. It may use exactly the capabilities its token
    // lists, and only through @Can; a @Roles list or a self-scoped route means nothing for it.
    // Checked first so no other branch can admit it.
    const caller = context.switchToHttp().getRequest<Request>().user as
      | AuthenticatedUser
      | undefined;
    if (caller?.via === 'machine') {
      // AI-31: a route shared with people may name the capability its machine callers need.
      // LOW-1: a route open to people too (lists 'ai') and naming no @MachineCan fails closed for a
      // machine: it is never judged by the person's capability. A machine-only route keeps @Can.
      const callers = this.reflector.getAllAndOverride<ExternalCaller[] | undefined>(EXTERNAL_ACCESS_KEY, [
        context.getHandler(),
        context.getClass(),
      ]);
      const sharedWithPeople = callers?.includes('ai') ?? false;
      const needed = capability && (machineCapability ?? (sharedWithPeople ? undefined : capability));
      if (!needed || !(caller.scopes ?? []).includes(needed)) {
        throw new ForbiddenException('You do not have permission to perform this action.');
      }
      return true;
    }
    if (!capability && (!roles || roles.length === 0)) {
      if (selfScoped) {
        return true;
      }
      // PLAT-1: nothing at all said who may call this — not a capability, not a role
      // list, not @SelfScoped(). `check-route-authz` refuses this shape in CI; this is
      // the runtime backstop for whatever reaches production despite that.
      throw new ForbiddenException('This route has no authorisation rule.');
    }
    const request = context.switchToHttp().getRequest<Request>();
    const user = request.user as AuthenticatedUser | undefined;
    if (!user) {
      throw new ForbiddenException('You do not have permission to perform this action.');
    }
    // `can()` already short-circuits SUPER_ADMIN; the @Roles path repeats the bypass so
    // the two branches cannot drift, and so it survives an empty literal list.
    // @OwnerCan names the capability a franchise owner needs here instead of the route's own. Only
    // beside a @Can on the same handler: without one, the route was refused above.
    const needed = user.role === Role.FRANCHISE_OWNER ? (ownerCapability ?? capability) : capability;
    const allowed = capability && needed
      ? can(needed, user.role, RolesGuard.depotsOf(request, user))
      : user.role === 'SUPER_ADMIN' || (!isRoleDisabled(user.role) && (roles ?? []).includes(user.role));
    if (!allowed) {
      throw new ForbiddenException('You do not have permission to perform this action.');
    }
    return true;
  }

  /**
   * The depots this request touches, for a per-depot grant or deny. A depot-locked caller who
   * names none is acting at their own depot. `undefined` means the route names no depot, and
   * then only the global matrix applies. DepotScopeGuard runs next and still refuses any depot
   * outside the caller's set, so a forged depotId buys nothing here.
   *
   * Per-depot rules are therefore only ever attached to roles whose depot DepotScopeGuard fences
   * (LOCKED / RESOLVED): for a GLOBAL role nothing ties the named depot to the data touched, so
   * auth-service refuses to store a rule for one.
   */
  private static depotsOf(request: Request, user: AuthenticatedUser): string[] | undefined {
    const named = DepotScopeGuard.requestedDepotIds(request);
    if (named.length > 0) return named;
    return isDepotLocked(user.role) && user.depotId ? [user.depotId] : undefined;
  }

  /**
   * Resolve what this route requires, HANDLER FIRST — not key first.
   *
   * getAllAndOverride() per key would let a class-level @Can shadow a method-level
   * @Roles (or the reverse), silently applying the wrong rule to the narrower
   * decorator. So: if the handler declares either one, the handler decides outright,
   * and only an undecorated handler inherits from its class.
   */
  private required(context: ExecutionContext): {
    capability?: Capability;
    machineCapability?: Capability;
    ownerCapability?: Capability;
    roles?: readonly string[];
    selfScoped?: boolean;
  } {
    const handler = context.getHandler();
    const handlerCapability = this.reflector.get<Capability | undefined>(CAPABILITY_KEY, handler);
    const handlerRoles = this.reflector.get<readonly string[] | undefined>(ROLES_KEY, handler);
    const handlerSelfScoped = this.reflector.get<boolean | undefined>(SELF_SCOPED_KEY, handler);
    // LOW-2: the machine capability is read from the handler when the handler decides, from the class
    // otherwise. A class-level @MachineCan beside a handler-level @Can is ignored ON PURPOSE: the
    // handler's own rule wins outright, and with no handler @MachineCan a shared route fails closed.
    if (handlerCapability || (handlerRoles && handlerRoles.length > 0) || handlerSelfScoped) {
      return {
        capability: handlerCapability,
        machineCapability: this.reflector.get<Capability | undefined>(MACHINE_CAPABILITY_KEY, handler),
        ownerCapability: this.reflector.get<Capability | undefined>(OWNER_CAPABILITY_KEY, handler),
        roles: handlerRoles,
        selfScoped: handlerSelfScoped,
      };
    }
    const cls = context.getClass();
    return {
      capability: this.reflector.get<Capability | undefined>(CAPABILITY_KEY, cls),
      machineCapability: this.reflector.get<Capability | undefined>(MACHINE_CAPABILITY_KEY, cls),
      roles: this.reflector.get<readonly string[] | undefined>(ROLES_KEY, cls),
      selfScoped: this.reflector.get<boolean | undefined>(SELF_SCOPED_KEY, cls),
    };
  }
}
