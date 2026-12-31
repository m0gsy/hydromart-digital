import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';

import { keyThumbprint } from '@hydromart/platform';

import { JwtAuthGuard } from '../../src/common/guards/jwt-auth.guard';
import { Role } from '../../src/domain/customer/role.enum';
import { buildTestConfig } from '../support/fakes';

/** Minimal ExecutionContext wrapping a fake request. */
function contextFor(request: Partial<Request>): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => undefined,
    getClass: () => undefined,
  } as unknown as ExecutionContext;
}

describe('JwtAuthGuard', () => {
  const config = buildTestConfig();

  function guardWith(reflectorValue: boolean | undefined, jwt: Partial<JwtService>): JwtAuthGuard {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(reflectorValue),
    } as unknown as Reflector;
    return new JwtAuthGuard(reflector, jwt as JwtService, config);
  }

  it('short-circuits for @Public() routes', async () => {
    const guard = guardWith(true, { verifyAsync: jest.fn() });
    await expect(guard.canActivate(contextFor({ headers: {} }))).resolves.toBe(true);
  });

  it('rejects a request with no Authorization header', async () => {
    const guard = guardWith(false, { verifyAsync: jest.fn() });
    await expect(guard.canActivate(contextFor({ headers: {} }))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rejects a non-bearer Authorization scheme', async () => {
    const guard = guardWith(false, { verifyAsync: jest.fn() });
    await expect(
      guard.canActivate(contextFor({ headers: { authorization: 'Basic abc' } })),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a bearer scheme with no token value', async () => {
    const guard = guardWith(false, { verifyAsync: jest.fn() });
    await expect(
      guard.canActivate(contextFor({ headers: { authorization: 'Bearer' } })),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('accepts a valid token and attaches the identity', async () => {
    const verifyAsync = jest
      .fn()
      .mockResolvedValue({ sub: 'c1', role: Role.CUSTOMER, phone: '+62811', exp: 1 });
    const guard = guardWith(false, { verifyAsync });
    const request: Partial<Request> = { headers: { authorization: 'Bearer good-token' } };

    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    expect((request as { user?: unknown }).user).toEqual({
      sub: 'c1',
      role: Role.CUSTOMER,
      phone: '+62811',
      depotId: null,
    });
  });

  /**
   * `session.service.ts` signs `depotId` into every access token and this guard dropped it
   * when rebuilding `request.user`, which left auth-service's own DepotScopeGuard half
   * dead: `own` resolved to `[]` for everyone, so a depot-locked role sending `?depotId=`
   * was refused its own depot. Every other service carries the claim through.
   */
  it('carries the depot claim through, so DepotScopeGuard can resolve `own`', async () => {
    const verifyAsync = jest
      .fn()
      .mockResolvedValue({
        sub: 'c1',
        role: Role.STAFF_DEPOT,
        phone: '+62811',
        depotId: 'depot-9',
        exp: 1,
      });
    const guard = guardWith(false, { verifyAsync });
    const request: Partial<Request> = { headers: { authorization: 'Bearer good-token' } };

    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    expect((request as { user?: { depotId?: string | null } }).user?.depotId).toBe('depot-9');
  });

  /*
   * F-033: this guard is a copy of the shared one, so it must take the same second kind of login
   * token. A copy that lags is a sign-out in the one service every sign-in goes through.
   */
  it('accepts a login token signed by key pair, and only by the key it was given', async () => {
    const make = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ours = make();
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const login = (by: { privateKey: KeyObject }, phone: string | null = '+62811') => {
      const data = `${b64({ alg: 'ES256', kid: keyThumbprint(ours.publicKey) })}.${b64({
        iss: 'hydromart-auth',
        aud: 'hydromart-api',
        sub: 'c1',
        role: Role.STAFF_DEPOT,
        phone,
        depotId: 'depot-9',
        exp: Math.floor(Date.now() / 1000) + 60,
      })}`;
      const sig = sign('sha256', Buffer.from(data), { key: by.privateKey, dsaEncoding: 'ieee-p1363' });
      return `${data}.${sig.toString('base64url')}`;
    };
    const verifyAsync = jest.fn();
    const guard = new JwtAuthGuard(
      { getAllAndOverride: () => undefined } as unknown as Reflector,
      { verifyAsync } as unknown as JwtService,
      buildTestConfig({
        ACCESS_TOKEN_PUBLIC_KEYS: ours.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      }),
    );
    const request: Partial<Request> = { headers: { authorization: `Bearer ${login(ours)}` } };

    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    expect((request as { user?: unknown }).user).toEqual({
      sub: 'c1',
      role: Role.STAFF_DEPOT,
      phone: '+62811',
      depotId: 'depot-9',
    });
    // This service's own type has no null phone: an account without one reads as empty, as it does
    // for an AI or machine caller.
    const noPhone: Partial<Request> = { headers: { authorization: `Bearer ${login(ours, null)}` } };
    await guard.canActivate(contextFor(noPhone));
    expect((noPhone as { user?: { phone?: string } }).user?.phone).toBe('');

    await expect(
      guard.canActivate(contextFor({ headers: { authorization: `Bearer ${login(make())}` } })),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    // And with a key set, the shared secret signs nobody in: every service holds that one.
    verifyAsync.mockResolvedValue({ sub: 'c1', role: Role.SUPER_ADMIN, phone: '+62811', exp: 1 });
    await expect(
      guard.canActivate(contextFor({ headers: { authorization: 'Bearer signed-the-old-way' } })),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(verifyAsync).not.toHaveBeenCalled();
  });

  it('rejects an invalid/expired token', async () => {
    const verifyAsync = jest.fn().mockRejectedValue(new Error('bad signature'));
    const guard = guardWith(false, { verifyAsync });
    await expect(
      guard.canActivate(contextFor({ headers: { authorization: 'Bearer expired' } })),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
