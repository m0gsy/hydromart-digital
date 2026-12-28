import type { ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

import { verifiedExternalCaller } from '../nest/external-access';
import { getRequestContext } from './request-context';
import { serviceCaller } from './service-identity';

/**
 * The rate-limit tracker a backend service uses, instead of Nest's default `req.ip`.
 *
 * Every backend service sits behind the gateway, so the socket peer of EVERY request is the
 * gateway container. The default tracker keys on that, which turns the per-IP limit into one
 * counter shared by all users of the service: with the stock limit of 100 a hundred-and-first
 * request in a minute from anyone is a 429, however many different customers made them.
 *
 * `getRequestContext` already answers "who is the client" for the audit trail: the first
 * `x-forwarded-for` hop, believed only when the socket peer is one of our own private
 * addresses, otherwise the socket address itself.
 */
export function clientIpTracker(req: Record<string, unknown>): string {
  return getRequestContext(req as unknown as Request).ipAddress ?? 'unknown';
}

/**
 * HD-2: the tracker a service actually uses. An AI-web or machine token whose signature this
 * process can verify is counted per ACCOUNT: every one of those requests arrives from the AI
 * web's single address, so an address bucket would make every AI user and every workflow
 * share one limit. Anything unverifiable keeps the address bucket, the safe direction.
 */
export function clientTracker(
  req: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const { authorization } = (req as unknown as Request).headers;
  const caller = verifiedExternalCaller(authorization, env.AUTH_SERVICE_URL);
  return caller ? `a:${caller.sub}` : clientIpTracker(req);
}

/**
 * Whether a request comes from another of our services.
 *
 * Service-to-service calls are not clients: they arrive from a peer that is another service,
 * with no `x-forwarded-for`, so they would all be counted against that one peer. Checkout
 * makes several of them per order, and the adapters that make them fail OPEN, so a limiter
 * applied to them would not return errors, it would silently drop a promo or a discount.
 * The header is checked, not merely present: a bare `x-internal-key: x` on a public route
 * must not switch the limiter off.
 */
export function isInternalCall(
  context: ExecutionContext,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return serviceCaller(context.switchToHttp().getRequest<Request>(), (name) => env[name]) !== null;
}

/**
 * The module options every service's `ThrottlerModule.forRootAsync` returns: the same
 * `[{ ttl, limit }]` the service always had, plus the per-client tracker and the internal
 * bypass. Generic over the throttler entry so the platform package needs no throttler import.
 */
export function perClientThrottle<T>(throttlers: T[]): {
  throttlers: T[];
  getTracker: (req: Record<string, unknown>) => string;
  skipIf: (context: ExecutionContext) => boolean;
} {
  return {
    throttlers,
    getTracker: (req) => clientTracker(req),
    skipIf: (context) => isInternalCall(context),
  };
}
