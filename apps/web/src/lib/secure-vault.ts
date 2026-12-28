'use client';

import { askPlugin, tryPlugin } from './capacitor';

/**
 * F3b: the two native capabilities the session needs and a WebView has none of — a
 * key-backed place to keep a credential, and a way to ask the person holding the phone
 * to prove they are the owner.
 *
 * Both are reached the same way the rest of the shell reaches plugins: by name at
 * runtime, so `apps/web` keeps its zero `@capacitor/*` dependencies and the browser
 * bundle is untouched. The method names below are the NATIVE ones — `internalGetItem`,
 * `internalAuthenticate` — not the friendlier wrappers, because the wrapper is the JS
 * half of the package and this file deliberately never imports it. That is a real cost:
 * if either plugin renames a native method in a major version, nothing here fails to
 * compile, it fails on a phone. Both are pinned exactly in `mobile/package.json` for
 * that reason, and both are on the first-week device checklist.
 *
 * Fingerprints and faces never leave the device and are never sent anywhere: what is
 * being checked is a local key, not an identity. That is the opposite of HR's face
 * check-in, which really does upload a frame — a distinction the Play Data Safety form
 * has to state, and `docs/MOBILE_PLAY_STORE.md` does.
 */

const PLUGIN_STORAGE = 'SecureStorage';
const PLUGIN_BIOMETRY = 'BiometricAuthNative';
/** Ours: `SessionVaultPlugin.java`. */
const PLUGIN_SESSION = 'SessionVault';

/**
 * The storage plugin prefixes keys itself in its JS wrapper; going straight to the
 * native method means the full key is ours to pick. It is spelled out here rather than
 * inheriting the plugin's default `capacitor-storage_` so a future wrapper import cannot
 * silently start reading a different entry.
 */
export const VAULT_KEY = 'hydromart_session';

/**
 * The unlock-failure counter, stored beside the session rather than in localStorage.
 *
 * It used to live in localStorage, which is the one store this codebase already argues
 * cannot be trusted — Android evicts it under storage pressure while the Keystore entry
 * survives (see `hasTokens` in `token-store.ts`). A brute-force counter that the OS can
 * clear on its own schedule, or that a restored backup can roll back, is not a counter.
 */
export const FAILURES_KEY = 'hydromart_unlock_failures';

/**
 * Set on a phone whose Keystore let its owner in and then could not open what it had sealed. Some
 * phones have such a Keystore, and without this every launch would end on an SMS code.
 */
const UNSEALABLE_KEY = 'hydromart_session_unsealable';

/**
 * A Keystore call that failed gets one more try shortly after. The plugin's failures are mostly
 * transient (the key store busy right after the app resumes), and each unretried one used to
 * cost a billed SMS: a failed read destroyed the stored session, a failed write left it only in memory.
 */
export const VAULT_RETRY_MS = 300;

export type VaultRead =
  /** The entry was read. `data` is null when there is none — a first run, or after a wipe. */
  | { ok: true; data: string | null }
  /** The read itself failed. Not the same thing, and must not be treated as "empty". */
  | { ok: false; code: string };

/**
 * Read a stored blob.
 *
 * The failure case is reported rather than flattened to null because the realistic cause
 * is not "there is nothing there": Android invalidates a Keystore key when the user
 * enrols a new fingerprint, and a decrypt that fails for that reason would otherwise look
 * exactly like a fresh install — a silent sign-out plus an entry left on disk that can
 * never be read again and will raise a prompt on every launch forever.
 */
export async function vaultRead(key: string = VAULT_KEY): Promise<VaultRead> {
  const res = await tryPlugin<{ data?: string | null }>(PLUGIN_STORAGE, 'internalGetItem', {
    prefixedKey: key,
    sync: false,
  });
  // The plugin rejects rather than returning null for a key it does not have; that is an
  // absence, not a failure, and the two must not end up on the same branch.
  if (!res.ok) return res.code === 'itemNotFound' ? { ok: true, data: null } : res;
  return { ok: true, data: res.value?.data ?? null };
}

/**
 * Write the blob. Resolves when the Keystore has it, which is the whole reason this
 * returns a promise: a rotated refresh token that is only in memory when the process
 * dies is a token the server has already invalidated and the app will replay on next
 * launch — and replay is exactly what the session service's reuse detection revokes the
 * whole family for, forcing the user back through OTP.
 */
export async function vaultWrite(value: string, key: string = VAULT_KEY): Promise<void> {
  const res = await tryPlugin(PLUGIN_STORAGE, 'internalSetItem', {
    prefixedKey: key,
    data: value,
    sync: false,
    // iOS keychain accessibility. Ignored on Android, passed so the one code path stays
    // correct when `cap add ios` happens.
    access: 'whenUnlocked',
  });
  // A write the Keystore refused used to vanish here (`askPlugin` turns a rejection into null),
  // so the session lived only in memory and nobody knew. An absent plugin is not a failure: it
  // is the same "nothing to write to" that `vaultRead` calls `unavailable`.
  if (!res.ok && res.code !== 'unavailable') throw new Error(`vault write failed: ${res.code}`);
}

export async function vaultClear(key: string = VAULT_KEY): Promise<void> {
  await askPlugin(PLUGIN_STORAGE, 'internalRemoveItem', { prefixedKey: key, sync: false });
}

/**
 * F-006: the session itself, where the phone can hold it to its owner.
 *
 * `vaultRead` hands the tokens to whoever asks and the prompt after it is only a question: on a rooted
 * phone the answer can be made "yes". On a phone with a screen lock the session is instead sealed by
 * `SessionVault` with a key Android itself refuses to use until its owner has just been let in, so the
 * prompt has to come first, and there is no answer to forge.
 *
 * Kept the old way, in `vaultRead`'s store: a phone with no screen lock (nobody to prove), an app
 * without the plugin, and a phone marked by UNSEALABLE_KEY.
 */
export type StoredSession =
  /** `open` reads it, after the prompt, and gives `reason` if Android asks once more. Null when there is no session at all. */
  | { ok: true; open: ((reason: string) => Promise<VaultRead>) | null; sealed: boolean }
  | { ok: false; code: string };

interface SessionVaultStatus {
  stored?: boolean;
  secure?: boolean;
}

export async function findSession(): Promise<StoredSession> {
  const status = await tryPlugin<SessionVaultStatus>(PLUGIN_SESSION, 'status');
  if (!status.ok && status.code !== 'unavailable') return status;
  if (status.ok && status.value?.stored) return { ok: true, open: openSealed, sealed: true };

  const read = await vaultRead();
  if (!read.ok) return read;
  return { ok: true, open: read.data === null ? null : async () => read, sealed: false };
}

/** Failing to open what it sealed can be a Keystore that was busy. Twice in a row is a phone that cannot do it. */
const MAX_UNSEALED = 2;

async function noteUnsealed(): Promise<void> {
  const before = await vaultRead(UNSEALABLE_KEY);
  await vaultWrite(String(Number(before.ok ? before.data : 0) + 1), UNSEALABLE_KEY).catch(() => {});
}

async function openSealed(reason: string): Promise<VaultRead> {
  const read = () => tryPlugin<{ data?: string | null }>(PLUGIN_SESSION, 'read');
  let res = await read();
  if (!res.ok && res.code === 'notAuthenticated') {
    // The prompt was passed with something Android does not accept for a key (an older phone's face
    // unlock). The phone's own PIN screen does count.
    const proof = await tryPlugin<void>(PLUGIN_SESSION, 'confirm', { reason });
    if (!proof.ok) return proof;
    res = await read();
  }
  if (!res.ok && res.code === 'unreadable') {
    await new Promise((resolve) => setTimeout(resolve, VAULT_RETRY_MS));
    res = await read();
  }
  if (res.ok) {
    await vaultClear(UNSEALABLE_KEY);
    return { ok: true, data: res.value?.data ?? null };
  }
  // The screen lock was taken off or reset, which ends the key and not the phone's use of one.
  if (res.code !== 'keyInvalidated') await noteUnsealed();
  return res;
}

/** Asked once more when it failed: a Keystore that was busy is no reason to store the session unsealed. */
async function twice<T extends { ok: true } | { ok: false; code: string }>(ask: () => Promise<T>): Promise<T> {
  const first = await ask();
  if (first.ok || first.code === 'unavailable') return first;
  await new Promise((resolve) => setTimeout(resolve, VAULT_RETRY_MS));
  return ask();
}

/** Store the session, sealed where the phone can. Exactly one copy is left, or an old one would be read later. */
export async function writeSession(value: string): Promise<void> {
  const status = await twice(() => tryPlugin<SessionVaultStatus>(PLUGIN_SESSION, 'status'));
  if (status.ok && status.value?.secure) {
    const unsealable = await vaultRead(UNSEALABLE_KEY);
    if (unsealable.ok && Number(unsealable.data) < MAX_UNSEALED) {
      const sealed = await twice(() => tryPlugin<void>(PLUGIN_SESSION, 'write', { data: value }));
      if (sealed.ok) return vaultClear();
    }
  }
  await askPlugin(PLUGIN_SESSION, 'clear');
  await vaultWrite(value);
}

export async function clearSession(): Promise<void> {
  await Promise.all([askPlugin(PLUGIN_SESSION, 'clear'), vaultClear()]);
}

export type UnlockResult =
  /** The person proved they are the owner. */
  | 'ok'
  /** Nothing to prove it with: no biometry enrolled and no PIN, pattern or password. */
  | 'unavailable'
  /** They dismissed the prompt. Not a failed attempt — it proves nothing either way. */
  | 'cancelled'
  /** A real mismatch, or the OS locking biometry out after too many. */
  | 'failed';

/**
 * Codes the plugin returns that mean "the user walked away", including the fallback
 * button on iOS. None of these is evidence of an intruder, so none may ever count
 * towards destroying the stored session.
 */
const CANCELLED = new Set(['userCancel', 'appCancel', 'systemCancel', 'userFallback']);

/**
 * Codes that mean the device cannot answer the question at all. `checkBiometry` is asked
 * first and normally catches these, but enrolment can be removed between the two calls
 * and a phone that suddenly has no lock must not become a phone the user is locked out
 * of.
 */
const UNAVAILABLE = new Set([
  'biometryNotAvailable',
  'biometryNotEnrolled',
  'noDeviceCredential',
  'passcodeNotSet',
  'invalidContext',
  'notInteractive',
  'unavailable',
]);

/**
 * Ask the owner to unlock, and say what happened.
 *
 * `allowDeviceCredential` is on: a depot courier with a cracked fingerprint sensor, or a
 * phone with no sensor at all, still gets a PIN prompt, and that is a stronger gate than
 * this app had yesterday — not a weaker one. Only a device with no screen lock
 * whatsoever answers `unavailable`, and on such a device there is no secret to protect:
 * anyone holding it already has everything on it.
 */
export async function unlockDevice(reason: string): Promise<UnlockResult> {
  const info = await askPlugin<{ isAvailable?: boolean; deviceIsSecure?: boolean }>(
    PLUGIN_BIOMETRY,
    'checkBiometry',
  );
  if (!info) return 'unavailable';
  if (!info.isAvailable && !info.deviceIsSecure) return 'unavailable';

  const res = await tryPlugin<void>(PLUGIN_BIOMETRY, 'internalAuthenticate', {
    reason,
    androidTitle: 'Hydromart',
    androidSubtitle: reason,
    allowDeviceCredential: true,
    // AndroidBiometryStrength.strong: the only biometry that also opens a key (F-006). A phone whose
    // face unlock is weaker asks for its PIN instead.
    androidBiometryStrength: 1,
    // The extra "confirm" tap after a face match buys nothing here: the next screen is
    // the app the user just opened, not a payment.
    androidConfirmationRequired: false,
  });
  if (res.ok) return 'ok';
  if (UNAVAILABLE.has(res.code)) return 'unavailable';
  return CANCELLED.has(res.code) ? 'cancelled' : 'failed';
}
