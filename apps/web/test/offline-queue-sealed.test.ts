/**
 * @vitest-environment jsdom
 * @vitest-environment-options { "url": "https://localhost/" }
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ApiError } from '../src/lib/api';

/**
 * F-004: a face frame, a signature and an address wait on the phone until there is signal. Inside the
 * app they lie there sealed, and nothing about that may cost a courier their work.
 */

const post = vi.fn();
vi.mock('../src/lib/session-store', () => ({
  getSession: () => ({ customer: { id: 'courier-1' } }),
  setSession: () => {},
  subscribe: () => () => {},
}));
vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return { ...actual, api: { ...actual.api, post: (...a: unknown[]) => post(...a) } };
});

const punch = {
  kind: 'hrPunch' as const,
  payload: { mode: 'in' as const, image: 'data:image/jpeg;base64,FACE', lat: -6.2, lng: 106.8 },
};
const KEY = 'hydromart_queue_key';

let vault: Record<string, string>;
let vaultAnswers: boolean;

/** The next launch of the app: nothing in memory, the disk as it was. */
async function launch() {
  vi.resetModules();
  return import('../src/lib/offline-queue');
}

/** Everything on disk, as somebody copying the app's files would find it. */
async function disk(): Promise<Record<string, unknown>[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('hm.offline', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('jobs');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const all = db.transaction('jobs').objectStore('jobs').getAll();
  await new Promise((resolve) => (all.onsuccess = resolve));
  db.close();
  return all.result as Record<string, unknown>[];
}

async function write(row: { id: string }): Promise<void> {
  await disk(); // makes the store
  const db = await new Promise<IDBDatabase>((resolve) => {
    const req = indexedDB.open('hm.offline', 1);
    req.onsuccess = () => resolve(req.result);
  });
  const put = db.transaction('jobs', 'readwrite').objectStore('jobs').put(row, row.id);
  await new Promise((resolve) => (put.onsuccess = resolve));
  db.close();
}

const readable = (rows: unknown[]) =>
  rows.map((row) =>
    Object.values(row as object)
      .map((v) => (v instanceof ArrayBuffer ? Buffer.from(v).toString('latin1') : JSON.stringify(v)))
      .join(),
  ).join();

beforeEach(async () => {
  post.mockReset().mockRejectedValue(new ApiError(0, 'offline'));
  vault = {};
  vaultAnswers = true;
  const busy = () => Object.assign(new Error('busy'), { code: 'keystoreBusy' });
  (window as unknown as { Capacitor: unknown }).Capacitor = {
    isNativePlatform: () => true,
    Plugins: {
      SecureStorage: {
        internalGetItem: async ({ prefixedKey }: { prefixedKey: string }) => {
          if (!vaultAnswers) throw busy();
          return { data: vault[prefixedKey] ?? null };
        },
        internalSetItem: async ({ prefixedKey, data }: { prefixedKey: string; data: string }) => {
          vault[prefixedKey] = data;
        },
      },
    },
  };
  await new Promise((resolve) => {
    const req = indexedDB.deleteDatabase('hm.offline');
    req.onsuccess = resolve;
    req.onerror = resolve;
  });
});
afterEach(() => {
  delete (window as unknown as { Capacitor?: unknown }).Capacitor;
});

it('leaves nothing readable on the phone, and sends the job after the app was closed', async () => {
  await (await launch()).runOrQueue(punch);
  const rows = await disk();
  expect(rows).toHaveLength(1);
  expect(Object.keys(rows[0]!).sort()).toEqual(['capturedAt', 'data', 'id', 'iv']);
  expect(readable(rows)).not.toMatch(/FACE|hrPunch|courier-1|106\.8/);

  post.mockResolvedValue({});
  const queue = await launch();
  await queue.flush();
  expect(post).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({ image: punch.payload.image, capturedAt: rows[0]!.capturedAt }),
    true,
  );
  expect(await disk()).toHaveLength(0);
});

it('sends a job stored by an app from before this, and seals the ones that stay', async () => {
  await write({ ...punch, id: 'old', capturedAt: new Date().toISOString() } as never);
  const queue = await launch();
  await queue.flush();
  expect(queue.pending().map((j) => j.id)).toEqual(['old']);
  expect(readable(await disk())).not.toContain('FACE');
});

it('keeps the work when the phone will not give the key, and seals it once it does', async () => {
  vaultAnswers = false;
  const queue = await launch();
  expect((await queue.runOrQueue(punch)).outcome).toBe('queued');
  expect(vault[KEY]).toBeUndefined();
  expect(await disk()).toHaveLength(1);

  vaultAnswers = true;
  const next = await launch();
  expect(await next.hydrate()).toHaveLength(1);
  expect(readable(await disk())).not.toContain('FACE');
});

it('does not call a queue empty that it could not open, and never replaces its key', async () => {
  await (await launch()).runOrQueue(punch);
  const key = vault[KEY];

  vaultAnswers = false;
  const queue = await launch();
  await queue.hydrate();
  vaultAnswers = true;
  expect(await queue.hydrate()).toHaveLength(1); // the same launch: it asked again
  expect(vault[KEY]).toBe(key);
});

it('still sends what it can read while the phone will not give the key', async () => {
  await (await launch()).runOrQueue(punch);
  vaultAnswers = false;
  const queue = await launch();
  await queue.runOrQueue(punch); // stored as it is
  expect(queue.pending()).toHaveLength(1);
  expect(queue.unopenedCount()).toBe(1);

  post.mockReset().mockResolvedValue({});
  await queue.flush();
  expect(post).toHaveBeenCalledTimes(1);
  expect(queue.pending()).toEqual([]);

  vaultAnswers = true;
  await queue.flush();
  expect(post).toHaveBeenCalledTimes(2);
  expect(queue.unopenedCount()).toBe(0);
  expect(await disk()).toHaveLength(0);
});

it('makes a new key when the old one cannot be read and nothing lies under it', async () => {
  vaultAnswers = false;
  await (await launch()).runOrQueue(punch); // stored as it is
  const queue = await launch();
  expect(await queue.hydrate()).toHaveLength(1);
  expect(vault[KEY]).toBeDefined();
  expect(readable(await disk())).not.toContain('FACE');
});

it('does not hang on a row it can neither open nor delete', async () => {
  await (await launch()).runOrQueue(punch);
  const [row] = await disk();
  await write({ ...row, capturedAt: new Date(Date.now() - 15 * 86_400_000).toISOString() } as never);
  delete vault[KEY];
  const remove = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => {
    throw new Error('the disk is full');
  });
  expect(await (await launch()).hydrate()).toEqual([]);
  remove.mockRestore();
});

it('drops a job nothing can open any more once it is past its two weeks, and says so before', async () => {
  await (await launch()).runOrQueue(punch);
  delete vault[KEY]; // the Keystore lost it
  const queue = await launch();
  expect(await queue.hydrate()).toEqual([]);
  expect(queue.unopenedCount()).toBe(1);
  const [row] = await disk();
  expect(row).toBeDefined();

  await write({ ...row, capturedAt: new Date(Date.now() - 15 * 86_400_000).toISOString() } as never);
  expect(await (await launch()).hydrate()).toEqual([]);
  expect(await disk()).toHaveLength(0);
});

it('does not lose a job queued while the stored ones are being opened', async () => {
  await (await launch()).runOrQueue(punch);
  const queue = await launch();
  await Promise.all([queue.hydrate(), queue.runOrQueue(punch), queue.flush()]);
  expect(queue.pending()).toHaveLength(2);
});
