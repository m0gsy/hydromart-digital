import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

import { keyThumbprint } from '@hydromart/platform/dist/nest/access-token';

/** F-033: a key pair standing in for auth-service's, and the login tokens it signs. */
export function loginKeyPair() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return {
    /** What the deploy writes as ACCESS_TOKEN_PUBLIC_KEYS. */
    publicKeys: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    login(claims: Record<string, unknown> = {}, signWith: KeyObject = pair.privateKey): string {
      const data = `${b64({ alg: 'ES256', kid: keyThumbprint(pair.publicKey) })}.${b64({
        iss: 'hydromart-auth',
        aud: 'hydromart-api',
        sub: 'cust-1',
        role: 'CUSTOMER',
        exp: Math.floor(Date.now() / 1000) + 600,
        ...claims,
      })}`;
      const signature = sign('sha256', Buffer.from(data), { key: signWith, dsaEncoding: 'ieee-p1363' });
      return `${data}.${signature.toString('base64url')}`;
    },
  };
}
