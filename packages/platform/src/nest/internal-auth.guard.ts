import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';

import { INTERNAL_KEY_HEADER, UNNAMED_SERVICE, serviceCaller } from '../http/service-identity';

export { INTERNAL_KEY_HEADER };

export const INTERNAL_CALLERS = 'internalCallers';

/**
 * The services that may call this route. A key opens every internal route of the service it is for, so
 * a route that hands out power or personal data names who has business there; without this, any service
 * with a key may. `@InternalCallers()` leaves only a script inside the service's own container.
 *
 * On a route meant for people (`JwtAuthGuard`) it is the other way round: a service has no business
 * there unless this names it.
 */
export const InternalCallers = (...names: string[]) => SetMetadata(INTERNAL_CALLERS, names);

/**
 * Guards a service-to-service route: the caller has to prove which service it is (`serviceCaller`).
 * Pair with `@Public()` so the global JWT guard is skipped and this becomes the sole auth. Use for
 * system-triggered calls that have no end-user token (payment webhooks, registration welcome,
 * cross-service events).
 *
 * Fails CLOSED: without a key of its own a service admits nobody. The caller's name is left on the
 * request, and from there it is in the line the service logs for it. A route with `@InternalCallers`
 * then refuses every other name; a caller without a name is this container itself (or, until the shared
 * key is gone from docker-compose.prod.yml, whoever holds that).
 */
@Injectable()
export class InternalAuthGuard implements CanActivate {
  private readonly reflector = new Reflector();

  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const caller = serviceCaller(request, (name) => this.config.get<string>(name));
    if (!caller) throw new UnauthorizedException('Invalid internal service key.');
    request.internalCaller = caller;
    const allowed = this.reflector.get<string[] | undefined>(INTERNAL_CALLERS, context.getHandler());
    if (allowed && caller !== UNNAMED_SERVICE && !allowed.includes(caller)) {
      throw new ForbiddenException(`Service ${caller} may not call this route.`);
    }
    return true;
  }
}
