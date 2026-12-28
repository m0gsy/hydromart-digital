import { ServiceUnavailableException } from '@nestjs/common';

/** Which of these customers have asked us to limit what we do with their data. */
export type RestrictedCustomers = (ids: string[]) => Promise<Set<string>>;

/** What a counter sale without a phone number carries instead of a customer id. Nobody to look up. */
export const ANONYMOUS_CUSTOMER_ID = '00000000-0000-0000-0000-000000000000';

/** auth-service caps one lookup at 200 ids; a list can hold more than that. */
const BATCH = 200;
const TIMEOUT_MS = 5_000;

/**
 * F-019 (UU PDP Pasal 11): a customer under a processing restriction is still served, but is left out
 * of every list made to approach them: follow-up calls, churn risk, promotions.
 *
 * auth-service holds the answer, because the request and the consent ledger are its own.
 *
 * Fails HARD, unlike the name lookup beside it. Names decorate a list; this decides who may be on it,
 * and "could not ask" must not read as "nobody asked".
 */
export function httpRestrictedCustomers(cfg: {
  authServiceUrl?: string;
  internalKey?: string;
}): RestrictedCustomers {
  return async (ids) => {
    // auth-service refuses the whole batch over one id that is no account's.
    const unique = [...new Set(ids)].filter((id) => id !== ANONYMOUS_CUSTOMER_ID);
    const out = new Set<string>();
    if (unique.length === 0) return out;
    if (!cfg.authServiceUrl || !cfg.internalKey) {
      throw new ServiceUnavailableException('AUTH_SERVICE_URL/INTERNAL_SERVICE_KEY is not set');
    }
    const url = `${cfg.authServiceUrl.replace(/\/$/, '')}/api/v1/auth/internal/consents/restricted`;
    for (let i = 0; i < unique.length; i += BATCH) {
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-internal-key': cfg.internalKey },
          body: JSON.stringify({ ids: unique.slice(i, i + BATCH) }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch {
        throw new ServiceUnavailableException('auth-service did not answer');
      }
      if (!res.ok) throw new ServiceUnavailableException(`auth-service answered ${res.status}`);
      for (const id of ((await res.json()) as { ids: string[] }).ids) out.add(id);
    }
    return out;
  };
}
