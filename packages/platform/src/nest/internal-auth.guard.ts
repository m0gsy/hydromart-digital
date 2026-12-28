import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';

import { INTERNAL_KEY_HEADER, serviceCaller } from '../http/service-identity';

export { INTERNAL_KEY_HEADER };

/**
 * Guards a service-to-service route: the caller has to prove which service it is (`serviceCaller`).
 * Pair with `@Public()` so the global JWT guard is skipped and this becomes the sole auth. Use for
 * system-triggered calls that have no end-user token (payment webhooks, registration welcome,
 * cross-service events).
 *
 * Fails CLOSED: without a key of its own a service admits nobody. The caller's name is left on the
 * request, and from there it is in the line the service logs for it.
 */
@Injectable()
export class InternalAuthGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const caller = serviceCaller(request, (name) => this.config.get<string>(name));
    if (!caller) throw new UnauthorizedException('Invalid internal service key.');
    request.internalCaller = caller;
    return true;
  }
}
