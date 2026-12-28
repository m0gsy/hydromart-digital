'use client';

import { callPlugin, tryPlugin } from './capacitor';
import { isOpsApp } from './platform';

/** Ours: `DeviceIntegrityPlugin.java`. */
const PLUGIN = 'DeviceIntegrity';

/** Nobody waits longer than this for Google before their punch goes out. */
const PATIENCE_MS = 3_000;

/** Ask Google for the slow part ahead of time. */
export function prepareDeviceIntegrity(): void {
  if (isOpsApp()) callPlugin(PLUGIN, 'prepare');
}

/**
 * F-005: Google Play's token for this phone, bound to exactly these values, or `error:<code>`. The server
 * puts what Google says on record beside the punch or the handover and refuses nothing on it. Undefined
 * outside the staff app, where there is nothing to ask.
 *
 * `boundTo` has to list the same values in the same order as the controller that receives the token.
 */
export async function deviceIntegrityToken(
  boundTo: readonly (string | number)[],
): Promise<string | undefined> {
  if (!isOpsApp()) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve('error:timeout'), PATIENCE_MS);
  });
  return Promise.race([ask(boundTo), late]).finally(() => clearTimeout(timer));
}

async function ask(boundTo: readonly (string | number)[]): Promise<string> {
  try {
    const text = new TextEncoder().encode(boundTo.join('|'));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', text));
    const requestHash = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
    const res = await tryPlugin<{ token?: string }>(PLUGIN, 'token', { requestHash });
    // The services take 8192 characters, and a longer value would refuse the punch itself.
    if (res.ok && (res.value?.token?.length ?? 0) > 8192) return 'error:toolong';
    if (res.ok) return res.value?.token || 'error:empty';
    return `error:${res.code || 'unknown'}`;
  } catch {
    return 'error:unknown';
  }
}
