// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../src/lib/api';

const post = vi.fn();
const upload = vi.fn();

// Who is signed in, for the H-24 owner binding. Hoisted so the module mock below can read
// it after each vi.resetModules() in freshQueue().
const session = vi.hoisted(() => ({ owner: 'courier-1' as string | null }));

vi.mock('../src/lib/session-store', () => ({
  getSession: () => (session.owner ? { customer: { id: session.owner } } : null),
  setSession: () => {},
  subscribe: () => () => {},
}));

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return {
    ...actual,
    api: { ...actual.api, post: (...a: unknown[]) => post(...a) },
    uploadFile: (...a: unknown[]) => upload(...a),
  };
});

async function freshQueue() {
  vi.resetModules();
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase('hm.offline');
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
  return import('../src/lib/offline-queue');
}

const punch = {
  kind: 'hrPunch' as const,
  payload: { mode: 'in' as const, image: 'data:x', lat: -6.2, lng: 106.8 },
};

/** Pretend `who` is signed in on this device. */
function signIn(who: string | null): void {
  session.owner = who;
}

describe('offline queue', () => {
  beforeEach(() => {
    post.mockReset();
    upload.mockReset();
    signIn('courier-1');
  });

  // H-24: a depot phone is shared. A punch queued offline by one courier used to flush
  // under whoever signed in next — the server resolves the employee from the token, so
  // one person's face frame filed the other person's attendance.
  it('does not send, or even show, a job the signed-in user did not capture', async () => {
    const { runOrQueue, flush, pending } = await freshQueue();
    post.mockRejectedValue(new ApiError(0, 'offline'));
    await runOrQueue(punch);
    expect(pending()).toHaveLength(1);

    signIn('courier-2');
    post.mockReset();
    post.mockResolvedValue({ id: 'a1' });
    await flush();

    expect(post).not.toHaveBeenCalled();
    expect(pending()).toHaveLength(0);

    // It is held, not lost: the courier who captured it signs back in and it goes.
    signIn('courier-1');
    await flush();
    expect(post).toHaveBeenCalledTimes(1);
    expect(pending()).toHaveLength(0);
  });

  it('sends straight through when the network is there, adding the capture time', async () => {
    const { runOrQueue, pending } = await freshQueue();
    post.mockResolvedValue({ id: 'a1', status: 'PRESENT' });

    const sent = await runOrQueue<{ id: string }>(punch);

    expect(sent).toEqual({ outcome: 'sent', result: { id: 'a1', status: 'PRESENT' } });
    expect(post.mock.calls[0]![1]).toMatchObject({ image: 'data:x', lat: -6.2 });
    expect(typeof post.mock.calls[0]![1].capturedAt).toBe('string');
    // The wire payload carries no `mode` — that only chooses the endpoint.
    expect(post.mock.calls[0]![1]).not.toHaveProperty('mode');
    expect(pending()).toHaveLength(0);
  });

  // 2026-11-23: hr-service tells an approximate ("Perkiraan") fix partly by its accuracy, so a
  // punch that waited on the phone has to arrive with it rather than lose it in IndexedDB.
  it('keeps a queued punch\'s accuracy all the way to the server', async () => {
    const { runOrQueue, flush, pending } = await freshQueue();
    post.mockRejectedValueOnce(new ApiError(0, 'offline'));
    await runOrQueue({ ...punch, payload: { ...punch.payload, accuracyM: 2000 } });
    expect(pending()).toHaveLength(1);

    post.mockResolvedValue({ id: 'a1' });
    await flush();

    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]![1]).toMatchObject({ lat: -6.2, lng: 106.8, accuracyM: 2000 });
    expect(typeof post.mock.calls[1]![1].capturedAt).toBe('string');
    expect(pending()).toHaveLength(0);
  });

  // 2026-11-25: delivery-service names a refused "Perkiraan" shift check-in by the same accuracy,
  // so a check-in that waited on the phone keeps it too, beside its capture time.
  it("keeps a queued shift check-in's accuracy all the way to delivery-service", async () => {
    const { runOrQueue, flush, pending } = await freshQueue();
    const { endpoints } = await import('../src/lib/endpoints');
    post.mockRejectedValueOnce(new ApiError(0, 'offline'));
    await runOrQueue({
      kind: 'shiftCheckIn',
      payload: { depotId: 'depot-1', lat: -6.2, lng: 106.8, accuracyM: 2000 },
    });
    expect(pending()).toHaveLength(1);

    post.mockResolvedValue({ id: 's1' });
    await flush();

    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]![0]).toBe(endpoints.deliveries.shifts.checkIn);
    expect(post.mock.calls[1]![1]).toMatchObject({ depotId: 'depot-1', lat: -6.2, lng: 106.8, accuracyM: 2000 });
    expect(typeof post.mock.calls[1]![1].capturedAt).toBe('string');
    expect(pending()).toHaveLength(0);
  });

  it('queues the job when the device is offline', async () => {
    const { runOrQueue, pending } = await freshQueue();
    post.mockRejectedValue(new ApiError(0, 'Cannot reach the server.'));

    await expect(runOrQueue(punch)).resolves.toEqual({ outcome: 'queued' });
    expect(pending()).toHaveLength(1);
    expect(pending()[0]!.kind).toBe('hrPunch');
  });

  // A 401 at capture time is a lapsed session, not a lost network. Queuing it silently
  // left the courier tapping a button that appeared to do nothing; it has to reach them.
  it('surfaces a 401 instead of hiding a lapsed session in the queue', async () => {
    const { runOrQueue, pending } = await freshQueue();
    post.mockRejectedValue(new ApiError(401, 'Unauthorized'));

    await expect(runOrQueue(punch)).rejects.toThrow('Unauthorized');
    expect(pending()).toHaveLength(0);
  });

  // ...but a job already captured offline is still valid work: flush must hold it for the
  // next sign-in rather than burning it.
  it('flush keeps a queued job when the session has lapsed', async () => {
    const { runOrQueue, flush, pending } = await freshQueue();
    post.mockRejectedValueOnce(new ApiError(0, 'offline'));
    await runOrQueue(punch);

    post.mockRejectedValue(new ApiError(401, 'Unauthorized'));
    await flush();

    expect(pending()).toHaveLength(1);
    expect(pending()[0]!.error).toBeUndefined();
  });

  it('lets a real rejection through instead of hiding it in the queue', async () => {
    const { runOrQueue, pending } = await freshQueue();
    post.mockRejectedValue(new ApiError(400, 'Sudah check-in hari ini'));

    await expect(runOrQueue(punch)).rejects.toThrow('Sudah check-in hari ini');
    expect(pending()).toHaveLength(0);
  });

  it('flush replays a queued job with its original capture time and clears it', async () => {
    const { runOrQueue, flush, pending } = await freshQueue();
    post.mockRejectedValueOnce(new ApiError(0, 'offline'));
    await runOrQueue(punch);
    const queuedAt = pending()[0]!.capturedAt;

    post.mockResolvedValue({ id: 'a1' });
    await flush();

    expect(post.mock.calls.at(-1)?.[1]?.capturedAt).toBe(queuedAt);
    expect(pending()).toHaveLength(0);
  });

  it('keeps the job when flush finds the network still down', async () => {
    const { runOrQueue, flush, pending } = await freshQueue();
    post.mockRejectedValue(new ApiError(0, 'offline'));
    await runOrQueue(punch);

    await flush();

    expect(pending()).toHaveLength(1);
    expect(pending()[0]!.error).toBeUndefined();
  });

  it('marks a rejected job with the server message and never retries it', async () => {
    const { runOrQueue, flush, pending } = await freshQueue();
    post.mockRejectedValueOnce(new ApiError(0, 'offline'));
    await runOrQueue(punch);

    // Not the age refusal: that one is tried again on purpose (offline-queue-retry.test.ts).
    post.mockRejectedValue(new ApiError(400, 'Sudah check-in hari ini'));
    await flush();
    expect(pending()[0]!.error).toBe('Sudah check-in hari ini');

    const callsAfterReject = post.mock.calls.length;
    await flush();
    expect(post.mock.calls.length).toBe(callsAfterReject);
  });

  it('discards a job on request', async () => {
    const { runOrQueue, discard, pending } = await freshQueue();
    post.mockRejectedValue(new ApiError(0, 'offline'));
    await runOrQueue(punch);

    await discard(pending()[0]!.id);

    expect(pending()).toHaveLength(0);
  });

  it('uploads a queued proof photo before completing the delivery', async () => {
    const { runOrQueue } = await freshQueue();
    upload.mockResolvedValue({ url: 'https://cdn/p.jpg' });
    post.mockResolvedValue({ id: 'del-1' });

    await runOrQueue({
      kind: 'pod',
      payload: {
        deliveryId: 'del-1',
        orderNumber: 'HM-1',
        photo: 'data:image/jpeg;base64,/9j/4AAQ',
        sealIntact: true,
        recipientName: 'Budi',
        latitude: -6.2,
        longitude: 106.8,
      },
    });

    expect(upload).toHaveBeenCalledTimes(1); // no signature drawn
    expect(post.mock.calls[0]![1]).toMatchObject({
      photoUrl: 'https://cdn/p.jpg',
      signatureUrl: undefined,
      // K2.8b: the seal answer travels with the proof, through the queue as well as live.
      // It used to be dropped on the floor — the courier answered and nothing kept it.
      sealIntact: true,
      recipientName: 'Budi',
    });
  });

  // WEB-05: a completion that fails and is retried must not upload the same photo again each time.
  it('WEB-05 · reuses the uploaded photo when the completion is retried', async () => {
    const { runOrQueue, flush } = await freshQueue();
    upload.mockReset().mockResolvedValue({ url: 'https://cdn/p.jpg' });
    post.mockReset().mockRejectedValueOnce(new ApiError(0, 'offline')).mockResolvedValue({ id: 'del-1' });
    await runOrQueue({
      kind: 'pod',
      payload: {
        deliveryId: 'del-9',
        orderNumber: 'HM-9',
        photo: 'data:image/jpeg;base64,/9j/4AAQ',
        sealIntact: true,
        recipientName: 'Budi',
        latitude: -6.2,
        longitude: 106.8,
      },
    });
    expect(upload).toHaveBeenCalledTimes(1);
    await flush();
    expect(upload).toHaveBeenCalledTimes(1); // the retry reused it
    expect(post).toHaveBeenCalledTimes(2);
  });

  /**
   * The only automatic trigger used to be the `online` event, which an Android WebView
   * reports through `navigator.onLine` and cannot be relied on, plus the queue banner
   * mounting — which happens once, because it lives in the driver layout and moving
   * between courier screens does not remount it. A courier who regained signal while
   * sitting on the same screen sent nothing.
   */
  it('flushes when the app comes back to the front', async () => {
    const queue = await freshQueue();
    post.mockRejectedValue(new ApiError(0, 'offline'));
    await queue.runOrQueue(punch);
    expect(queue.pending()).toHaveLength(1);

    post.mockReset();
    post.mockResolvedValue({ id: 'att-1' });
    // What `app-lifecycle` listens to; in the shell `appStateChange` fires alongside it.
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));

    await vi.waitFor(() => expect(post).toHaveBeenCalled());
    await vi.waitFor(() => expect(queue.pending()).toHaveLength(0));
  });

  it('survives a reload: a queued job is read back from IndexedDB', async () => {
    const first = await freshQueue();
    post.mockRejectedValue(new ApiError(0, 'offline'));
    await first.runOrQueue(punch);

    // Same origin, new module instance — as after a page refresh.
    vi.resetModules();
    const reloaded = await import('../src/lib/offline-queue');
    const restored = await reloaded.hydrate();

    expect(restored).toHaveLength(1);
    expect(restored[0]!.kind).toBe('hrPunch');
  });

  // Two tabs each hold their own copy of the queue; both flushed it and every job went out twice.
  describe('cross-tab flush lock', () => {
    afterEach(() => {
      Reflect.deleteProperty(navigator, 'locks');
    });

    it('stands down when another tab holds the lock, and sends nothing', async () => {
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: { request: vi.fn(async (_n: string, _o: unknown, cb: (l: unknown) => unknown) => cb(null)) },
      });
      post.mockRejectedValueOnce(new ApiError(0, 'offline'));
      const q = await freshQueue();
      await q.runOrQueue(punch);
      post.mockReset();
      post.mockResolvedValue({});
      await q.flush(true);
      expect(post).not.toHaveBeenCalled();
      expect(q.pending().length).toBe(1);
    });

    it('holds the lock while it sends, asks for it without waiting, and re-reads the stored queue', async () => {
      const request = vi.fn(async (_n: string, _o: unknown, cb: (l: unknown) => unknown) => cb({}));
      Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
      post.mockRejectedValueOnce(new ApiError(0, 'offline'));
      const q = await freshQueue();
      await q.runOrQueue(punch);
      post.mockReset();
      post.mockResolvedValue({});
      await q.flush(true);
      expect(request).toHaveBeenCalledWith('hm-offline-flush', { ifAvailable: true }, expect.any(Function));
      expect(post).toHaveBeenCalledTimes(1);
      expect(q.pending().length).toBe(0);
    });

    it('still flushes where the Web Locks API does not exist', async () => {
      Reflect.deleteProperty(navigator, 'locks');
      post.mockRejectedValueOnce(new ApiError(0, 'offline'));
      const q = await freshQueue();
      await q.runOrQueue(punch);
      post.mockReset();
      post.mockResolvedValue({});
      await q.flush(true);
      expect(post).toHaveBeenCalledTimes(1);
    });
  });
});
