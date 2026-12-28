import { createHash } from 'node:crypto';

const TIMEOUT_MS = 15_000;

/** What the staff app sent to vouch for the phone, and what the phone had to bind it to. */
export interface DeviceIntegrityToken {
  /** A Play Integrity token, or `error:<code>` when the phone could not get one. */
  token: string;
  /** The same values in the same order as `apps/web/src/lib/device-integrity.ts` puts them in. */
  boundTo: readonly (string | number)[];
}

/** One line about the phone, for the record. Never rejects: nothing waits on it and nothing is refused on it. */
export type DeviceIntegrityVerdict = (asked: DeviceIntegrityToken) => Promise<string>;

/**
 * F-005: what Google Play says about the phone a punch or a handover came from. crm-service holds the
 * Google account, so it does the asking.
 */
export function httpDeviceIntegrity(cfg: {
  crmServiceUrl?: string;
  internalKey?: string;
}): DeviceIntegrityVerdict {
  return async ({ token, boundTo }) => {
    // From the phone as it is, so only what a code can look like goes on the record.
    if (token.startsWith('error:')) return /^error:[\w-]{1,32}$/.test(token) ? token : 'error:invalid';
    if (!cfg.crmServiceUrl || !cfg.internalKey) return 'NOT_VERIFIED';
    try {
      const res = await fetch(
        `${cfg.crmServiceUrl.replace(/\/$/, '')}/api/v1/device-integrity/internal/verdict`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-internal-key': cfg.internalKey },
          body: JSON.stringify({
            token,
            requestHash: createHash('sha256').update(boundTo.join('|')).digest('hex'),
          }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
      );
      if (!res.ok) return 'NOT_VERIFIED';
      return ((await res.json()) as { verdict: string }).verdict;
    } catch {
      return 'NOT_VERIFIED';
    }
  };
}
