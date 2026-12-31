/**
 * A login token for a stack you run, signed the way its auth-service signs one (F-033).
 *
 * The key is ACCESS_TOKEN_SIGNING_KEY, or else the one scripts/service-keys.cjs wrote for auth-service in
 * .deploy/service-keys/auth.env (or in SERVICE_KEYS_DIR), which is the file the stack itself starts
 * from. A stack started without key files takes JWT_ACCESS_SECRET instead.
 */
import { createHash, createHmac, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const KEYS_DIR = process.env.SERVICE_KEYS_DIR ?? fileURLToPath(new URL('../../.deploy/service-keys', import.meta.url));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

function signingKey() {
  if (process.env.ACCESS_TOKEN_SIGNING_KEY) return process.env.ACCESS_TOKEN_SIGNING_KEY;
  try {
    return /^ACCESS_TOKEN_SIGNING_KEY=(\S+)$/m.exec(readFileSync(join(KEYS_DIR, 'auth.env'), 'utf8'))?.[1];
  } catch {
    return undefined; // no key files here
  }
}

/** `claims` over a token good for one hour, with the issuer and audience every service checks. */
export function loginToken(claims) {
  const iat = Math.floor(Date.now() / 1000);
  const body = { iss: 'hydromart-auth', aud: 'hydromart-api', phone: '+620000000000', iat, exp: iat + 3600, ...claims };
  const der = signingKey();
  if (der) {
    const key = createPrivateKey({ key: Buffer.from(der, 'base64'), format: 'der', type: 'pkcs8' });
    const { x, y } = createPublicKey(key).export({ format: 'jwk' });
    const kid = createHash('sha256').update(`{"crv":"P-256","kty":"EC","x":"${x}","y":"${y}"}`).digest('base64url');
    const data = `${b64({ alg: 'ES256', typ: 'JWT', kid })}.${b64(body)}`;
    return `${data}.${sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  }
  const secret = process.env.JWT_ACCESS_SECRET;
  if (!secret) {
    console.error(
      'No key to sign a token with: run `node scripts/service-keys.cjs` for this stack, or set JWT_ACCESS_SECRET for one started without key files.',
    );
    process.exit(1);
  }
  return sharedSecretToken(body, secret);
}

/** The kind of token a service takes only where it has no public key. */
export function sharedSecretToken(body, secret) {
  const data = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(body)}`;
  return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
}
