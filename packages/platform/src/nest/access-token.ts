import { createHash, createPublicKey, type KeyObject } from 'node:crypto';

import { verifiedPayload } from './external-access';
import { TOKEN_AUDIENCE } from './token-claims';

/**
 * F-033: login tokens signed by auth-service's own key pair.
 *
 * A token signed with a shared secret can be made by everybody who can check it. With a key pair
 * auth-service alone makes them, and every other service holds only the public half, in
 * `ACCESS_TOKEN_PUBLIC_KEYS` (scripts/service-keys.cjs writes it at every deploy). It is a setting
 * and not something fetched, so a login keeps working while auth-service restarts.
 */

/** Who a verified login token belongs to. */
export interface UserClaims {
  sub: string;
  role: string;
  phone: string | null;
  depotId: string | null;
}

/** A P-256 key's own name (RFC 7638): what the token says as `kid`. */
export function keyThumbprint(publicKey: KeyObject): string {
  const { x, y } = publicKey.export({ format: 'jwk' });
  return createHash('sha256')
    .update(`{"crv":"P-256","kty":"EC","x":"${x}","y":"${y}"}`)
    .digest('base64url');
}

let parsed: { raw: string; keys: ReadonlyMap<string, KeyObject> } = { raw: '', keys: new Map() };

/**
 * The keys in `ACCESS_TOKEN_PUBLIC_KEYS`: base64 SPKI DER, separated by commas. Two while the server
 * key is being rotated, so tokens signed just before it last until they expire. An entry that cannot
 * be read is left out. Asked on every request, so the last answer is kept.
 */
export function userTokenKeys(raw: string | undefined): ReadonlyMap<string, KeyObject> {
  const value = raw ?? '';
  if (value !== parsed.raw) {
    const keys = new Map<string, KeyObject>();
    for (const entry of value.split(',')) {
      try {
        const key = createPublicKey({ key: Buffer.from(entry, 'base64'), format: 'der', type: 'spki' });
        if (key.asymmetricKeyDetails?.namedCurve === 'prime256v1') keys.set(keyThumbprint(key), key);
      } catch {
        // Not a key: tokens that name it are refused, the others keep working.
      }
    }
    parsed = { raw: value, keys };
  }
  return parsed.keys;
}

/** The person a login token belongs to, or null for anything auth-service did not sign as one. */
export function verifyUserToken(
  token: string,
  keys: ReadonlyMap<string, KeyObject>,
  nowMs: number = Date.now(),
): UserClaims | null {
  const payload = verifiedPayload(token, keys, nowMs);
  // The audience is what keeps an AI or machine token from being a login, and the reverse.
  if (!payload || payload.aud !== TOKEN_AUDIENCE) return null;
  const { sub, role, phone, depotId } = payload;
  if (typeof sub !== 'string' || !sub || typeof role !== 'string' || !role) return null;
  return {
    sub,
    role,
    phone: typeof phone === 'string' ? phone : null,
    depotId: typeof depotId === 'string' ? depotId : null,
  };
}
