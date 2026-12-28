import { ExecutionContext, UnauthorizedException } from '@nestjs/common';

import { TOKEN_ALGORITHM, TOKEN_AUDIENCE, TOKEN_ISSUER } from '../src/nest/token-claims';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';

import { Role } from '../src/domain/role.enum';
import { JwtAuthGuard } from '../src/nest/jwt-auth.guard';

const SECRET = 'test-jwt-access-secret-at-least-32-chars-long';
const INTERNAL_KEY = 'super-secret-internal-service-key';

// Non-public reflector: exercises the token/internal-key branches, never @Public().
const reflector = { getAllAndOverride: () => false } as unknown as Reflector;

function makeConfig(internalKey: string, previousInternalKey?: string): ConfigService {
  return {
    get: (key: string) => {
      if (key === 'INTERNAL_SERVICE_KEY') return internalKey;
      if (key === 'INTERNAL_SERVICE_KEY_PREVIOUS') return previousInternalKey;
      return undefined;
    },
    getOrThrow: (key: string) => {
      if (key === 'JWT_ACCESS_SECRET') return SECRET;
      throw new Error(`unexpected getOrThrow(${key})`);
    },
  } as unknown as ConfigService;
}

function makeContext(headers: Record<string, string | undefined>): {
  ctx: ExecutionContext;
  request: { headers: Record<string, string | undefined>; user?: unknown; internalCaller?: string };
} {
  const request: { headers: Record<string, string | undefined>; user?: unknown; internalCaller?: string } = { headers };
  const ctx = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { ctx, request };
}

describe('JwtAuthGuard internal-key + bearer auth', () => {
  const jwt = new JwtService();

  it('(a) accepts a valid x-internal-key as the SUPER_ADMIN system principal', async () => {
    const guard = new JwtAuthGuard(reflector, jwt, makeConfig(INTERNAL_KEY));
    const { ctx, request } = makeContext({ 'x-internal-key': INTERNAL_KEY });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(request.user).toEqual({ sub: 'system', role: Role.SUPER_ADMIN, phone: null, depotId: null });
    expect(request.internalCaller).toBe('shared-key');
  });

  it('(b) rejects a wrong internal key with no bearer token', async () => {
    const guard = new JwtAuthGuard(reflector, jwt, makeConfig(INTERNAL_KEY));
    const { ctx } = makeContext({ 'x-internal-key': 'wrong-key' });
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('(b) rejects an absent internal key with no bearer token', async () => {
    const guard = new JwtAuthGuard(reflector, jwt, makeConfig(INTERNAL_KEY));
    const { ctx } = makeContext({});
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('(c) still verifies a valid bearer JWT and attaches the real user', async () => {
    const guard = new JwtAuthGuard(reflector, jwt, makeConfig(INTERNAL_KEY));
    const token = await jwt.signAsync(
      { sub: 'user-42', role: Role.FRANCHISE_OWNER, phone: '+628123' },
      { secret: SECRET, issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE, algorithm: TOKEN_ALGORITHM },
    );
    const { ctx, request } = makeContext({ authorization: `Bearer ${token}` });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(request.user).toMatchObject({ sub: 'user-42', role: Role.FRANCHISE_OWNER });
  });

  /*
   * AUTH-5. The secret alone said only "somebody with the key signed this". Anything else
   * signed with the same secret — a download link, a webhook payload, whatever a later
   * feature signs — was a valid session, and with the algorithm unpinned the token told the
   * verifier how to check it.
   */
  it('(e) refuses a token signed with the right key but minted for something else', async () => {
    const guard = new JwtAuthGuard(reflector, jwt, makeConfig(INTERNAL_KEY));
    for (const options of [
      { secret: SECRET },
      { secret: SECRET, issuer: 'somebody-else', audience: TOKEN_AUDIENCE },
      { secret: SECRET, issuer: TOKEN_ISSUER, audience: 'another-api' },
    ]) {
      const token = await jwt.signAsync({ sub: 'user-42', role: Role.CUSTOMER }, options);
      const { ctx } = makeContext({ authorization: `Bearer ${token}` });
      await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
    }
  });

  it('(d) does not accept an internal key when the configured key is empty', async () => {
    const guard = new JwtAuthGuard(reflector, jwt, makeConfig(''));
    // Header equals the empty configured value — must still be rejected (fail closed).
    const { ctx } = makeContext({ 'x-internal-key': '' });
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  /*
   * PLAT-5: a rotation in progress. Sixteen OTHER services have not redeployed yet, so
   * their calls still carry the OLD key — it has to keep working as the SUPER_ADMIN system
   * principal too, not just the current one.
   */
  it('(f) accepts the PREVIOUS internal key as the system principal during a rotation', async () => {
    const guard = new JwtAuthGuard(reflector, jwt, makeConfig(INTERNAL_KEY, 'old-internal-key'));
    const { ctx, request } = makeContext({ 'x-internal-key': 'old-internal-key' });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(request.user).toEqual({ sub: 'system', role: Role.SUPER_ADMIN, phone: null, depotId: null });
  });
});
