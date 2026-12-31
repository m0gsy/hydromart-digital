import { createHmac, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';

import { keyThumbprint, userTokenKeys, verifyUserToken } from './access-token';
import { EXTERNAL_ACCESS_KEY, resetExternalKeyStores, verifyExternalToken } from './external-access';
import { JwtAuthGuard } from './jwt-auth.guard';

const pair = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });
const spki = (key: KeyObject): string => key.export({ type: 'spki', format: 'der' }).toString('base64');
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

const OURS = pair();
const THEIRS = pair();
const KEYS = spki(OURS.publicKey);
const NOW = Math.floor(Date.now() / 1000);

const claims = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  iss: 'hydromart-auth',
  aud: 'hydromart-api',
  sub: 'user-1',
  role: 'KEPALA_DEPOT',
  phone: '+620000000000',
  depotId: 'depot-1',
  exp: NOW + 600,
  ...over,
});

function signed(payload: Record<string, unknown>, by = OURS, kid = keyThumbprint(by.publicKey)): string {
  const data = `${b64({ alg: 'ES256', typ: 'JWT', kid })}.${b64(payload)}`;
  const sig = sign('sha256', Buffer.from(data), { key: by.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${data}.${sig.toString('base64url')}`;
}

describe('userTokenKeys (F-033)', () => {
  it('reads every key in the list, so a rotation can publish the old one beside the new one', () => {
    const keys = userTokenKeys(`${KEYS},${spki(THEIRS.publicKey)}`);
    expect([...keys.keys()]).toEqual([keyThumbprint(OURS.publicKey), keyThumbprint(THEIRS.publicKey)]);
  });

  it('is empty when nothing is set, and an unreadable entry costs only itself', () => {
    expect(userTokenKeys(undefined).size).toBe(0);
    expect(userTokenKeys('').size).toBe(0);
    expect(userTokenKeys(`not-a-key,${KEYS}`).size).toBe(1);
  });

  it('refuses a key on another curve', () => {
    const other = generateKeyPairSync('ec', { namedCurve: 'P-384' });
    expect(userTokenKeys(spki(other.publicKey)).size).toBe(0);
  });
});

describe('verifyUserToken (F-033)', () => {
  const keys = userTokenKeys(KEYS);

  it('names the person a token from auth-service belongs to', () => {
    expect(verifyUserToken(signed(claims()), keys)).toEqual({
      sub: 'user-1',
      role: 'KEPALA_DEPOT',
      phone: '+620000000000',
      depotId: 'depot-1',
    });
    expect(verifyUserToken(signed(claims({ phone: undefined, depotId: undefined })), keys)).toMatchObject({
      phone: null,
      depotId: null,
    });
  });

  it.each([
    ['signed by another key under our name', signed(claims(), THEIRS, keyThumbprint(OURS.publicKey))],
    ['signed by a key we do not hold', signed(claims(), THEIRS)],
    ['for the AI web', signed(claims({ aud: 'hydromart-ai' }))],
    ['for two audiences', signed(claims({ aud: ['hydromart-api', 'hydromart-ai'] }))],
    ['from another issuer', signed(claims({ iss: 'someone-else' }))],
    ['past its expiry', signed(claims({ exp: NOW - 1 }))],
    ['with no expiry', signed(claims({ exp: undefined }))],
    ['with no subject', signed(claims({ sub: '' }))],
    ['with no role', signed(claims({ role: undefined }))],
  ])('refuses a token %s', (_what, token) => {
    expect(verifyUserToken(token, keys)).toBeNull();
  });

  it('refuses everything while no key is set', () => {
    expect(verifyUserToken(signed(claims()), userTokenKeys(undefined))).toBeNull();
  });

  it('is not an AI or machine token either', () => {
    expect(verifyExternalToken(signed(claims()), keys)).toBeNull();
  });
});

describe('JwtAuthGuard with a login token signed by key pair (F-033)', () => {
  const SECRET = 'the-shared-secret-every-service-holds-today';
  const guard = (env: Record<string, string>, route: Record<string, unknown> = {}): JwtAuthGuard =>
    new JwtAuthGuard(
      { getAllAndOverride: (key: string) => route[key] } as unknown as Reflector,
      new JwtService({}),
      {
        get: (key: string) => env[key],
        getOrThrow: (key: string) => env[key],
      } as unknown as ConfigService,
    );
  const run = async (token: string, env: Record<string, string>, route?: Record<string, unknown>) => {
    const request: Record<string, unknown> = { headers: { authorization: `Bearer ${token}` } };
    await guard(env, route).canActivate({
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => undefined,
      getClass: () => undefined,
    } as unknown as ExecutionContext);
    return request.user;
  };
  const hs256 = (payload: Record<string, unknown>, secret: string): string => {
    const data = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`;
    return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
  };
  const both = { JWT_ACCESS_SECRET: SECRET, ACCESS_TOKEN_PUBLIC_KEYS: KEYS };

  afterEach(() => resetExternalKeyStores());

  it('admits the person, on a route that takes no AI or machine token', async () => {
    await expect(run(signed(claims()), both)).resolves.toEqual({
      sub: 'user-1',
      role: 'KEPALA_DEPOT',
      phone: '+620000000000',
      depotId: 'depot-1',
    });
  });

  it('refuses a token signed with the shared secret, which every service holds, once a public key is set', async () => {
    await expect(run(hs256(claims(), SECRET), both)).rejects.toBeInstanceOf(UnauthorizedException);
    // Set but not readable is still set: it must not bring the shared secret back.
    await expect(
      run(hs256(claims(), SECRET), { ...both, ACCESS_TOKEN_PUBLIC_KEYS: 'not-a-key' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('takes the shared secret where no public key is set, as on a developer machine', async () => {
    for (const env of [{ JWT_ACCESS_SECRET: SECRET }, { ...both, ACCESS_TOKEN_PUBLIC_KEYS: '' }]) {
      await expect(run(hs256(claims(), SECRET), env)).resolves.toMatchObject({ sub: 'user-1' });
    }
  });

  it('refuses the public key used as the shared secret', async () => {
    for (const secret of [KEYS, createPublicKey(OURS.publicKey.export({ type: 'spki', format: 'pem' })).export({ type: 'spki', format: 'pem' }).toString()]) {
      await expect(run(hs256(claims({ role: 'SUPER_ADMIN' }), secret), both)).rejects.toBeInstanceOf(UnauthorizedException);
    }
  });

  it('refuses it while no public key is set, and a token of somebody else’s key', async () => {
    await expect(run(signed(claims()), { JWT_ACCESS_SECRET: SECRET })).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(run(signed(claims(), THEIRS), both)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('does not let an AI token in as a person, though both are ES256', async () => {
    const ai = signed(claims({ aud: 'hydromart-ai', role: 'SUPER_ADMIN' }));
    await expect(run(ai, both)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(run(ai, both, { [EXTERNAL_ACCESS_KEY]: ['ai'] })).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
