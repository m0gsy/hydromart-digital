import { generateKeyPairSync, type KeyObject } from 'node:crypto';

import { JwtService } from '@nestjs/jwt';
import { userTokenKeys, verifyUserToken } from '@hydromart/platform';

import { Role } from '../../src/domain/customer/role.enum';
import { AccessTokenSigner } from '../../src/infrastructure/security/access-token-signer';
import { buildTestConfig } from '../support/fakes';

/*
 * F-033, step 2: auth-service signs a login token with a key only it holds. The other services
 * check it with the public half (step 1), so what this file proves is that the two halves meet.
 */
const pair = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });
const signing = (key: KeyObject) => key.export({ type: 'pkcs8', format: 'der' }).toString('base64');
const shared = (key: KeyObject) => key.export({ type: 'spki', format: 'der' }).toString('base64');
const read = (token: string, part: number) =>
  JSON.parse(Buffer.from(token.split('.')[part]!, 'base64url').toString()) as Record<string, unknown>;
const signer = (env: Record<string, string>) => new AccessTokenSigner(new JwtService({}), buildTestConfig(env));

const OURS = pair();
const PERSON = { sub: 'c1', role: Role.STAFF_DEPOT, phone: '+62811', depotId: 'depot-9' };

describe('AccessTokenSigner', () => {
  it('signs with its own key, and what every service holds is enough to check it', async () => {
    const keys = shared(OURS.publicKey);
    const { token, expiresIn } = await signer({
      ACCESS_TOKEN_SIGNING_KEY: signing(OURS.privateKey),
      ACCESS_TOKEN_PUBLIC_KEYS: keys,
    }).sign(PERSON);

    expect(read(token, 0)).toMatchObject({ alg: 'ES256' });
    expect(verifyUserToken(token, userTokenKeys(keys))).toEqual(PERSON);
    expect(expiresIn).toBe(900);
    const { iat, exp } = read(token, 1) as { iat: number; exp: number };
    expect(exp - iat).toBe(900);
  });

  it('signs with the new key while the server key is being rotated', async () => {
    const keys = `${shared(OURS.publicKey)},${shared(pair().publicKey)}`;
    const { token } = await signer({
      ACCESS_TOKEN_SIGNING_KEY: signing(OURS.privateKey),
      ACCESS_TOKEN_PUBLIC_KEYS: keys,
    }).sign(PERSON);
    expect(verifyUserToken(token, userTokenKeys(keys))).toEqual(PERSON);
  });

  it('signs the old way where no key is set, as on a developer machine', async () => {
    const { token } = await signer({}).sign(PERSON);
    expect(read(token, 0)).toMatchObject({ alg: 'HS256' });
  });

  it.each([
    ['another key', shared(pair().publicKey)],
    ['no key', ''],
  ])('does not start when the services were given %s to check with', (_what, keys) => {
    // Every sign-in would be refused everywhere. A start that fails is rolled back by the deploy.
    expect(() =>
      signer({ ACCESS_TOKEN_SIGNING_KEY: signing(OURS.privateKey), ACCESS_TOKEN_PUBLIC_KEYS: keys }),
    ).toThrow('ACCESS_TOKEN_PUBLIC_KEYS');
  });

  it('does not start when the services check with a key and it was given none to sign with', () => {
    expect(() => signer({ ACCESS_TOKEN_PUBLIC_KEYS: shared(OURS.publicKey) })).toThrow('ACCESS_TOKEN_SIGNING_KEY');
  });
});
