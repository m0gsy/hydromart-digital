import {
  EXTERNAL_TOKEN_ALGORITHM,
  TOKEN_ALGORITHM,
  TOKEN_AUDIENCE,
  TOKEN_ISSUER,
} from './token-claims';

import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';

import { Role } from '../domain/role.enum';
import { AuthenticatedUser } from '../http/authenticated-user';
import { UNNAMED_SERVICE, serviceCaller } from '../http/service-identity';
import { userTokenKeys, verifyUserToken } from './access-token';
import { IS_PUBLIC_KEY } from './decorators';
import {
  EXTERNAL_ACCESS_KEY,
  MACHINE_ROLE,
  externalKeyStore,
  tokenAlgorithm,
  verifyExternalToken,
  type ExternalCaller,
} from './external-access';
import { INTERNAL_CALLERS } from './internal-auth.guard';
import { reportDegraded } from './metrics';

/**
 * Global guard: verifies the Bearer access token (signed by auth-service) and
 * attaches the identity to the request. @Public() routes are skipped. Reads the
 * shared secret from the `JWT_ACCESS_SECRET` config key (convention across
 * services), and auth-service's public keys from `ACCESS_TOKEN_PUBLIC_KEYS` (F-033).
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  private readonly logger = new Logger(JwtAuthGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();

    // Trusted system principal: another service, proving which one it is, is admitted as SUPER_ADMIN
    // without a user JWT. Never for a blank or unknown key (see `serviceCaller`).
    const caller = serviceCaller(request, (name) => this.config.get<string>(name));
    if (caller) {
      request.internalCaller = caller;
      this.checkNamed(context, request, caller);
      request.user = { sub: 'system', role: Role.SUPER_ADMIN, phone: null, depotId: null };
      return true;
    }

    const token = JwtAuthGuard.extractToken(request);
    if (!token) {
      throw new UnauthorizedException('Missing bearer token.');
    }

    // HD-2: the claimed `alg` only picks which verifier runs; each pins its own algorithm,
    // so a token cannot talk the HS256 path into accepting it, or the reverse.
    const publicKeys = this.config.get<string>('ACCESS_TOKEN_PUBLIC_KEYS');
    if (tokenAlgorithm(token) === EXTERNAL_TOKEN_ALGORITHM) {
      const person = verifyUserToken(token, userTokenKeys(publicKeys));
      if (person) {
        request.user = { ...person, role: person.role as Role };
        return true;
      }
      return this.admitExternal(context, request, token);
    }
    // F-033: every service holds the shared secret, so where auth-service has its own key a token
    // signed with the secret proves nothing. Only a stack without key files still takes one.
    if (publicKeys) throw new UnauthorizedException('Invalid or expired access token.');

    try {
      // AUTH-5: the secret alone said only "somebody with the key signed this". These three
      // say it was OUR auth service, for THIS api, with the algorithm we chose.
      const payload = await this.jwt.verifyAsync<AuthenticatedUser>(token, {
        secret: this.config.getOrThrow<string>('JWT_ACCESS_SECRET'),
        issuer: TOKEN_ISSUER,
        audience: TOKEN_AUDIENCE,
        algorithms: [TOKEN_ALGORITHM],
      });
      request.user = {
        sub: payload.sub,
        role: payload.role,
        phone: payload.phone,
        depotId: payload.depotId ?? null,
      };
      return true;
    } catch {
      throw new UnauthorizedException('Invalid or expired access token.');
    }
  }

  /**
   * F-033: a service belongs on a route meant for people only where `@InternalCallers` names it.
   *
   * Reported and not yet refused in production: a call that happens once a month and that nobody
   * listed would fail on the day it is due. The test stack refuses (UNNAMED_SERVICE_CALLS), so a
   * missing name fails there first.
   */
  private checkNamed(context: ExecutionContext, request: Request, caller: string): void {
    // The service's own container calling itself has no name to list.
    if (caller === UNNAMED_SERVICE) return;
    const named = this.reflector.get<string[] | undefined>(INTERNAL_CALLERS, context.getHandler());
    if (named?.includes(caller)) return;
    const call = `${caller} called ${request.method} ${(request.originalUrl ?? '').split('?')[0]}`;
    this.logger.warn(`${call}, which does not name it in @InternalCallers.`);
    reportDegraded('unnamed-service-call');
    if (this.config.get<string>('UNNAMED_SERVICE_CALLS') === 'refuse') {
      throw new ForbiddenException(`Service ${caller} may not call this route.`);
    }
  }

  /**
   * HD-2: an AI-web or machine token. Verified against the keys auth-service publishes (an
   * empty set is the kill switch), then admitted only where the route says `@ExternalAccess`
   * for that caller. 401 for a token we cannot verify, 403 for a good token on the wrong route.
   */
  private async admitExternal(
    context: ExecutionContext,
    request: Request,
    token: string,
  ): Promise<boolean> {
    const store = externalKeyStore(this.config.get<string>('AUTH_SERVICE_URL'));
    if (store) await store.refresh();
    const claims = store ? verifyExternalToken(token, store.current()) : null;
    if (!claims) {
      throw new UnauthorizedException('Invalid or expired access token.');
    }
    const allowed = this.reflector.getAllAndOverride<ExternalCaller[] | undefined>(
      EXTERNAL_ACCESS_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!allowed?.includes(claims.via)) {
      throw new ForbiddenException('This endpoint does not accept AI or machine tokens.');
    }
    request.user = {
      sub: claims.sub,
      role: (claims.role ?? MACHINE_ROLE) as Role,
      phone: null,
      depotId: claims.depotId,
      via: claims.via,
      ...(claims.via === 'machine' ? { scopes: claims.scopes } : {}),
    };
    return true;
  }

  private static extractToken(request: Request): string | null {
    const header = request.headers.authorization;
    if (!header) {
      return null;
    }
    const [scheme, value] = header.split(' ');
    return scheme?.toLowerCase() === 'bearer' && value ? value : null;
  }
}
