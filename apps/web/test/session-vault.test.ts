/**
 * @vitest-environment jsdom
 * @vitest-environment-options { "url": "https://localhost/" }
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * F-006. The phone below behaves like the real one: `SessionVault.read` works only right after the owner
 * was let in. What is proved is that the app asks first and reads second, and that no phone ends up
 * paying for an SMS on every launch because of it.
 */

const tokens = (n: number) => ({ accessToken: `AT-${n}`, refreshToken: `RT-${n}` });
const failure = (code: string) => Object.assign(new Error(code), { code });

interface Phone {
  /** Has a PIN, pattern or password. */
  secure: boolean;
  sealed: string | null;
  plain: Record<string, string>;
  /** What the next prompts and PIN screens end in; undefined is a yes. */
  prompts: (string | undefined)[];
  confirms: (string | undefined)[];
  /** Whether passing the prompt also opens the key: not with an older phone's face unlock. */
  promptOpensKey: boolean;
  /** What the Keystore answers although the owner was let in. */
  broken?: string;
  calls: string[];
}

function install(over: Partial<Phone> = {}): Phone {
  const phone: Phone = {
    secure: true,
    sealed: null,
    plain: {},
    prompts: [],
    confirms: [],
    promptOpensKey: true,
    calls: [],
    ...over,
  };
  let ownerPresent = false;
  const called = (name: string) => phone.calls.push(name);
  (window as unknown as { Capacitor: unknown }).Capacitor = {
    isNativePlatform: () => true,
    Plugins: {
      SessionVault: {
        status: async () => ({ stored: phone.sealed !== null, secure: phone.secure }),
        write: async ({ data }: { data: string }) => {
          called('seal');
          phone.sealed = data;
        },
        read: async () => {
          called('open');
          if (!ownerPresent) throw failure('notAuthenticated');
          if (phone.broken) throw failure(phone.broken);
          return { data: phone.sealed };
        },
        clear: async () => {
          phone.sealed = null;
        },
        confirm: async () => {
          called('pin');
          const no = phone.confirms.shift();
          if (no) throw failure(no);
          ownerPresent = true;
        },
      },
      SecureStorage: {
        internalGetItem: async ({ prefixedKey }: { prefixedKey: string }) => ({
          data: phone.plain[prefixedKey] ?? null,
        }),
        internalSetItem: async ({ prefixedKey, data }: { prefixedKey: string; data: string }) => {
          phone.plain[prefixedKey] = data;
        },
        internalRemoveItem: async ({ prefixedKey }: { prefixedKey: string }) => {
          delete phone.plain[prefixedKey];
        },
      },
      BiometricAuthNative: {
        checkBiometry: async () => ({ isAvailable: phone.secure, deviceIsSecure: phone.secure }),
        internalAuthenticate: async () => {
          called('prompt');
          const no = phone.prompts.shift();
          if (no) throw failure(no);
          ownerPresent = phone.promptOpensKey;
        },
      },
    },
  };
  return phone;
}

/** A launch of the app: a new process, so nothing is left in memory. */
async function launch() {
  vi.resetModules();
  return import('@/lib/token-store');
}

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  delete (window as unknown as { Capacitor?: unknown }).Capacitor;
});

describe('a session sealed for its owner', () => {
  it('is read after the prompt and never before it', async () => {
    const phone = install({ sealed: JSON.stringify(tokens(1)) });
    const store = await launch();
    await store.unlockTokens();
    expect(phone.calls).toEqual(['prompt', 'open']);
    expect(store.getRefreshToken()).toBe('RT-1');
  });

  it('is not read at all when the prompt is dismissed, and stays', async () => {
    const phone = install({ sealed: JSON.stringify(tokens(1)), prompts: ['userCancel'] });
    const store = await launch();
    await store.unlockTokens();
    expect(phone.calls).toEqual(['prompt']);
    expect(store.getSessionLock()).toBe('locked');
    expect(phone.sealed).toContain('RT-1');
  });

  it('is destroyed after three mismatches', async () => {
    const no = 'authenticationFailed';
    const phone = install({ sealed: JSON.stringify(tokens(1)), prompts: [no, no, no] });
    for (let i = 0; i < 3; i++) await (await launch()).unlockTokens();
    expect(phone.sealed).toBeNull();
  });

  it('keeps every rotated token sealed, without asking again', async () => {
    const phone = install();
    const store = await launch();
    store.setTokens(tokens(1));
    store.setTokens(tokens(2));
    await store.tokensPersisted();
    expect(phone.sealed).toContain('RT-2');
    expect(phone.calls).not.toContain('prompt');
    expect(phone.plain).toEqual({});
  });

  it('is gone after a sign-out, also one that comes right behind a write', async () => {
    const phone = install();
    const store = await launch();
    store.setTokens(tokens(1));
    await Promise.resolve();
    store.clearTokens();
    await store.tokensPersisted();
    expect(phone.sealed).toBeNull();
    expect(phone.plain).toEqual({});
  });

  it('keeps the session signed in with a code while the prompt was still open', async () => {
    const phone = install({ sealed: JSON.stringify(tokens(1)) });
    const store = await launch();
    const unlocking = store.unlockTokens();
    store.setTokens(tokens(2));
    await unlocking;
    await store.tokensPersisted();
    expect(store.getRefreshToken()).toBe('RT-2');
    expect(phone.sealed).toContain('RT-2');
  });
});

describe('phones that are not like that', () => {
  it('moves a session from before the update once its owner has opened it', async () => {
    const phone = install({ plain: { hydromart_session: JSON.stringify(tokens(1)) } });
    const store = await launch();
    await store.unlockTokens();
    await store.tokensPersisted();
    expect(store.getRefreshToken()).toBe('RT-1');
    expect(phone.sealed).toContain('RT-1');
    expect(phone.plain).toEqual({});
  });

  it('keeps it the old way without a screen lock: there is no owner to ask for', async () => {
    const phone = install({ secure: false });
    const first = await launch();
    first.setTokens(tokens(1));
    await first.tokensPersisted();
    expect(phone.sealed).toBeNull();

    const store = await launch();
    await store.unlockTokens();
    expect(phone.calls).toEqual([]);
    expect(store.getRefreshToken()).toBe('RT-1');
  });

  it('asks for the PIN when the prompt was passed with a face Android does not take for a key', async () => {
    const phone = install({ sealed: JSON.stringify(tokens(1)), promptOpensKey: false });
    const store = await launch();
    await store.unlockTokens();
    expect(phone.calls).toEqual(['prompt', 'open', 'pin', 'open']);
    expect(store.getRefreshToken()).toBe('RT-1');
  });

  it('keeps the session when that PIN screen is dismissed', async () => {
    const phone = install({
      sealed: JSON.stringify(tokens(1)),
      promptOpensKey: false,
      confirms: ['userCancel'],
    });
    const store = await launch();
    await store.unlockTokens();
    expect(store.getSessionLock()).toBe('locked');
    expect(phone.sealed).toContain('RT-1');
  });

  // Two codes by SMS and never a third, however often it is opened.
  it('stops sealing on a phone whose Keystore twice could not open what it sealed', async () => {
    const phone = install({ sealed: JSON.stringify(tokens(1)), broken: 'unreadable' });
    for (const n of [2, 3]) {
      const store = await launch();
      await store.unlockTokens();
      expect(store.getSessionLock()).toBe('signedOut');
      store.setTokens(tokens(n)); // the code from the SMS
      await store.tokensPersisted();
    }
    expect(phone.sealed).toBeNull();
    const next = await launch();
    await next.unlockTokens();
    expect(next.getRefreshToken()).toBe('RT-3');
  });

  it('goes on sealing after one bad day, and forgets it once the session opened', async () => {
    const phone = install({ sealed: JSON.stringify(tokens(1)), broken: 'unreadable' });
    for (const n of [2, 3]) {
      phone.broken = 'unreadable';
      const store = await launch();
      await store.unlockTokens();
      store.setTokens(tokens(n));
      await store.tokensPersisted();
      expect(phone.sealed).toContain(`RT-${n}`);

      phone.broken = undefined;
      const next = await launch();
      await next.unlockTokens();
      expect(next.getRefreshToken()).toBe(`RT-${n}`);
    }
  });

  it('seals again after the screen lock was reset, which only ends the old key', async () => {
    const phone = install({ sealed: JSON.stringify(tokens(1)), broken: 'keyInvalidated' });
    const store = await launch();
    await store.unlockTokens();
    expect(store.getSessionLock()).toBe('signedOut');
    expect(phone.sealed).toBeNull();

    store.setTokens(tokens(2));
    await store.tokensPersisted();
    expect(phone.sealed).toContain('RT-2');
  });
});
