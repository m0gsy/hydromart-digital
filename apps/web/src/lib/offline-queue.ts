'use client';

import { api, ApiError, uploadFile } from './api';
import { onResume } from './app-lifecycle';
import { queuedDepotIsStale } from './depot-follow';
import { deviceIntegrityToken, prepareDeviceIntegrity } from './device-integrity';
import { endpoints } from './endpoints';
import { translate } from './locale-context';
import { isNativeShell } from './platform';
import { vaultRead, vaultWrite } from './secure-vault';
import { getSession } from './session-store';

/**
 * Offline capture queue for the field surfaces that must not lose work when the signal
 * drops: the HR face punch, the courier shift check-in, proof of delivery — and, since K2.9,
 * every remaining courier action that changes something the courier cannot redo.
 *
 * K2.9: proof of delivery was the ONLY courier action in here, which meant a courier in a
 * dead spot could queue the evidence that they delivered and not the CASH they had just been
 * handed. COD confirmation, the empty-gallon return (a deposit refund), marking a delivery
 * failed and rescheduling it all called the API directly, so the signal dropping lost them.
 * The money one is the worst of the four: the customer has paid, the courier is holding the
 * notes, and nothing anywhere records it.
 *
 * K3.3, decided 25 Aug 2026 and written here because this is where the next person will
 * come to add it: the COUNTER SALE deliberately does NOT join this list, and the reason is
 * not that it would be hard. Adding a `counterSale` kind is small.
 *
 * A counter sale hands the galon over NOW, against a price, a stock level and an open
 * shift that the server has not confirmed. If the queue drains later and the server
 * refuses — the voucher is not valid, the stock is gone, the shift was closed — the goods
 * have already left the depot and somebody has to eat it. Who that is, and whether a
 * cashier may sell at a price nothing has confirmed, is a business decision. It was put to
 * the owner and the answer was no: the till stays online-only.
 *
 * So this is closed, not pending. Reopening it means getting that answer changed first,
 * not writing the job kind.
 *
 * Only these enqueue — a queue behind every call would replay reads and stale writes.
 * Each job carries the device capture time; the server clamps it (it can never be later than
 * the sync, nor older than the depot's offline window) and, for a punch, sends a late sync to
 * HR for approval. A job rejected on business grounds is kept with its message and never
 * retried; the operator discards it.
 *
 * ponytail: IndexedDB, not localStorage — a proof photo plus a face frame blow the ~5 MB
 * localStorage quota. Flush runs on the `online` event, on mount and on demand; Background
 * Sync would need a service worker that can rebuild multipart uploads, so it waits until
 * someone actually reports losing work with the tab closed.
 */

const DB_NAME = 'hm.offline';
const STORE = 'jobs';

export type JobKind =
  | 'hrPunch'
  | 'shiftCheckIn'
  | 'pod'
  | 'codConfirm'
  | 'gallonReturn'
  | 'deliveryFail'
  | 'deliveryReschedule';

export interface HrPunchPayload {
  mode: 'in' | 'out';
  image: string;
  lat: number;
  lng: number;
  /** The fix's accuracy radius in whole metres, when the device gave one. The server uses it to
   *  tell an approximate ("Perkiraan") fix from a real one. */
  accuracyM?: number;
  /** For the photo stamp: metres above sea level and compass heading, when the phone gave them. */
  altitudeM?: number;
  headingDeg?: number;
  /** True when the app confirmed the position did not come from a fake-GPS app. */
  locationChecked?: boolean;
}

export interface ShiftCheckInPayload {
  depotId: string;
  lat: number;
  lng: number;
  /** The fix's accuracy radius in whole metres, when the device gave one. delivery-service names a
   *  refused "Perkiraan" fix by it (2026-11-25); a server older than that refuses the field (400). */
  accuracyM?: number;
}

export interface PodPayload {
  deliveryId: string;
  orderNumber: string;
  /** Data URLs — the File objects themselves cannot survive a reload. */
  photo: string;
  signature?: string;
  /** K2.8: the seal answer the courier gave on this handover. */
  sealIntact: boolean;
  recipientName: string;
  latitude: number;
  longitude: number;
  note?: string;
}

/**
 * K2.9: the cash a courier has already taken.
 *
 * `capturedAt` travels with it and payment-service clamps it onto `paidAt`, because a COD
 * collected at 16:00 and synced at 19:00 belongs to the 16:00 shift. Without that the money
 * would land in whichever shift happened to be open when the signal came back, and shift
 * close would come out short in one drawer and over in another.
 */
export interface CodConfirmPayload {
  paymentId: string;
  cashReceived: number;
}

/** A deposit refund the courier has already handed over in empties. */
export interface GallonReturnPayload {
  depotId: string;
  orderId: string;
  customerId?: string;
  quantity: number;
  condition: string;
  note?: string;
}

export type CourierFailureCode =
  | 'ADDRESS_NOT_FOUND'
  | 'CUSTOMER_REFUSED'
  | 'GOODS_DAMAGED'
  | 'CANNOT_CONTACT'
  | 'OTHER';

export interface DeliveryFailPayload {
  deliveryId: string;
  /** The fixed choice. Jobs queued by older app versions carry only `reason` and replay as they were. */
  reasonCode?: CourierFailureCode;
  /** Optional free text beside the code; never sent empty. */
  note?: string;
  /** Legacy free-text reason (older app versions). */
  reason?: string;
  /**
   * CA-4-03: the courier had already collected this order's cash and has handed it back.
   *
   * Carried through the offline queue like everything else here, because the answer is
   * given on a doorstep and the doorstep is exactly where the signal is worst. Losing it
   * would mean the payment stays PAID and the courier is charged at the end of the shift
   * for money they gave back.
   */
  cashReturned?: boolean;
}

export interface DeliveryReschedulePayload {
  deliveryId: string;
  rescheduledFor: string;
  /** Only CUSTOMER_REQUEST restarts the SLA clock; absent (old queued jobs) = CUSTOMER_REQUEST server-side. */
  reason?: 'CUSTOMER_REQUEST' | 'COURIER_ISSUE';
  slot?: string;
  note?: string;
  /**
   * CA-4-03: the courier had already collected this order's cash and has handed it back.
   *
   * Carried through the offline queue like everything else here, because the answer is
   * given on a doorstep and the doorstep is exactly where the signal is worst. Losing it
   * would mean the payment stays PAID and the courier is charged at the end of the shift
   * for money they gave back.
   */
  cashReturned?: boolean;
}

export type Job =
  | { kind: 'hrPunch'; payload: HrPunchPayload }
  | { kind: 'shiftCheckIn'; payload: ShiftCheckInPayload }
  | { kind: 'pod'; payload: PodPayload }
  | { kind: 'codConfirm'; payload: CodConfirmPayload }
  | { kind: 'gallonReturn'; payload: GallonReturnPayload }
  | { kind: 'deliveryFail'; payload: DeliveryFailPayload }
  | { kind: 'deliveryReschedule'; payload: DeliveryReschedulePayload };

export type QueuedJob = Job & {
  id: string;
  capturedAt: string;
  /**
   * H-24: who captured it. A depot phone is shared — a courier queues a punch offline,
   * hands the phone over, the next person signs in, and the flush used to post THEIR
   * session with the first courier's face frame, filing one person's attendance against
   * the other. Absent only on jobs queued before this shipped.
   */
  owner?: string | null;
  /** Set once the server refused the job for good; it stays until the user discards it. */
  error?: string;
  /** E5: how many times sending has been tried and failed for a reason worth retrying. */
  attempts?: number;
  /** E5: the earliest time worth trying again. Absent means "now". */
  nextAttemptAt?: string;
};

/**
 * E5. How many transient failures a job absorbs before it stops being invisible.
 *
 * Not unbounded: a job that fails the same way forever is a job nobody will ever be told
 * about, and silence is the failure mode this whole file exists to prevent. When the count
 * runs out the job is marked with its last message, which is what puts it in front of the
 * operator.
 */
export const MAX_ATTEMPTS = 6;

/**
 * E5. How long a captured job may sit unsent before it is dropped.
 *
 * The payloads here are the photo of an HR punch (with its place) and a delivery photo plus
 * a signature — personal data, on a depot phone people hand to each other (encrypted in
 * the app since F-004, see `SealedRow`; readable in a browser). A punch nobody has managed to sync in two weeks is not going to become
 * useful; the image staying on that phone forever is the part that can still do harm. So
 * the retention rule is about the payload, not about the punch.
 *
 * Two weeks, not one (owner decision 2026-12-17): on 14-17 Dec 2026 the server was out for
 * three days, and a week is too little for a longer outage. It only helps together with the
 * server's own window for an offline punch (`offlineMaxAgeHours`, 14 days by default since
 * the same decision): beyond that the server refuses the punch and HR enters it by hand.
 */
// FTR-012: resolved from the dictionary when a job is marked, so it reads in the reader's
// language. The constant stays for callers and tests, as the Indonesian default.
export const STALE_DEPOT_MESSAGE = translate('errors.offline.staleDepot');

const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

/** 30s, 1m, 2m, 4m, 8m, capped at 15m — the shape of a deploy, then of an outage. */
function backoffMs(attempts: number): number {
  return Math.min(30_000 * 2 ** (attempts - 1), 15 * 60_000);
}

/**
 * F-004: how a job lies on disk inside the app. A face frame, an address or a signature is not readable
 * by copying the app's files off the phone: the key is in the Android Keystore, as the session is. The
 * capture time stays outside, so the retention rule still holds for a row nothing can open any more.
 *
 * A browser has no such place for a key: whoever can read its database can read a key kept beside it.
 * There the job is stored as it is, as before, and so is one captured while the Keystore does not
 * answer, because losing the work is the worse end.
 */
interface SealedRow {
  id: string;
  capturedAt: string;
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
}

const isSealed = (row: QueuedJob | SealedRow): row is SealedRow => 'iv' in row;

const QUEUE_KEY = 'hydromart_queue_key';
let loadingKey: Promise<CryptoKey | null> | null = null;

/**
 * The key, or null where there is none to be had. Only a key is remembered: a miss is asked again.
 * `replace` is for a caller who knows that no row on disk is under the key that cannot be read.
 */
function queueKey(replace = false): Promise<CryptoKey | null> {
  if (!isNativeShell()) return Promise.resolve(null);
  loadingKey ??= loadKey(replace)
    .catch(() => null)
    .then((key) => {
      if (!key) loadingKey = null;
      return key;
    });
  return loadingKey;
}

async function loadKey(replace: boolean): Promise<CryptoKey | null> {
  let read = await vaultRead(QUEUE_KEY);
  if (!read.ok) read = await vaultRead(QUEUE_KEY);
  // A new key because the old one could not be read would strand every job under the old one.
  if (!read.ok && !replace) return null;
  let raw = read.ok ? read.data : null;
  if (raw === null) {
    raw = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    await vaultWrite(raw, QUEUE_KEY);
  }
  const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** The row's own id goes into the seal, so one row's content cannot be put under another's. */
const sealedWith = (iv: Uint8Array<ArrayBuffer>, id: string) => ({
  name: 'AES-GCM',
  iv,
  additionalData: new TextEncoder().encode(id),
});

async function seal(job: QueuedJob): Promise<QueuedJob | SealedRow> {
  const key = await queueKey();
  if (!key) return job;
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const text = new TextEncoder().encode(JSON.stringify(job));
    const data = await crypto.subtle.encrypt(sealedWith(iv, job.id), key, text);
    return { id: job.id, capturedAt: job.capturedAt, iv, data };
  } catch {
    return job;
  }
}

/** The job, or null when nothing can open it any more (the Keystore lost the key). */
async function unseal(row: SealedRow, key: CryptoKey): Promise<QueuedJob | null> {
  try {
    const text = await crypto.subtle.decrypt(sealedWith(row.iv, row.id), key, row.data);
    return JSON.parse(new TextDecoder().decode(text)) as QueuedJob;
  } catch {
    return null;
  }
}

type Listener = (jobs: QueuedJob[]) => void;

const listeners = new Set<Listener>();
let cache: QueuedJob[] = [];
/** Counts what `put` and `discard` did to the stored queue. See `hydrate`. */
let changes = 0;
let hydrated = false;
let unopened = 0;
let flushing: Promise<void> | null = null;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB unavailable'));
  });
}

function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(STORE, mode);
        let request: IDBRequest<T> | null = null;
        // Close on the way out: a connection left open blocks any later version change or
        // deletion of the database, which then hangs rather than failing.
        transaction.oncomplete = () => {
          db.close();
          resolve(request?.result as T);
        };
        // A full disk is told by `abort` alone, when the transaction commits.
        transaction.onerror = transaction.onabort = () => {
          db.close();
          reject(transaction.error ?? new Error('IndexedDB write failed'));
        };
        request = run(transaction.objectStore(STORE));
      }),
  );
}

function emit(): void {
  const mine = pending();
  listeners.forEach((fn) => fn(mine));
}

/** What is on disk. `unopened` counts the sealed jobs this phone could not open just now, or never will. */
async function readAll(): Promise<{ jobs: QueuedJob[]; unopened: number; complete: boolean }> {
  const rows = (await tx<(QueuedJob | SealedRow)[]>('readonly', (s) => s.getAll())) ?? [];
  let key = rows.length > 0 ? await queueKey() : null;
  if (!key && rows.length > 0 && !rows.some(isSealed)) key = await queueKey(true);
  const jobs: QueuedJob[] = [];
  let unopened = 0;
  let complete = true;
  for (const row of rows) {
    if (!isSealed(row)) {
      jobs.push(row);
      if (key) await reseal(row).catch(() => {});
      continue;
    }
    const job = key ? await unseal(row, key) : null;
    if (job) {
      jobs.push(job);
    } else if (expired(row, Date.now())) {
      // Not `discard`: that counts as a change, and `hydrate` reads again after every change.
      await tx('readwrite', (s) => s.delete(row.id)).catch(() => {});
    } else {
      unopened += 1;
      // The key did not answer, which is not "nothing queued": the next hydrate asks again.
      if (!key) complete = false;
    }
  }
  return { jobs, unopened, complete };
}

/**
 * A row stored by an app from before F-004, or while the Keystore did not answer. Over the row that is
 * there, never as a new one: it may have been sent and discarded in the meantime.
 */
async function reseal(job: QueuedJob): Promise<void> {
  const row = await seal(job);
  await tx('readwrite', (s) => {
    const at = s.openCursor(job.id);
    at.onsuccess = () => void at.result?.update(row);
    return at;
  });
}

/** Load the stored queue once per page load. Safe to call repeatedly. */
export async function hydrate(): Promise<QueuedJob[]> {
  if (hydrated || typeof indexedDB === 'undefined') return cache;
  try {
    let read: Awaited<ReturnType<typeof readAll>>;
    let seen: number;
    // Opening the rows takes a moment. A job queued or discarded meanwhile is in none of what was read.
    do {
      seen = changes;
      read = await readAll();
    } while (seen !== changes);
    unopened = read.unopened;
    cache = read.jobs.sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
    // E5: only NOW. This used to be set before the read, so a `getAll()` that threw left
    // `cache = []` and `hydrated = true` for the rest of the page load — queued work
    // present on disk, invisible in the UI and skipped by every flush, with no retry.
    hydrated = read.complete;
  } catch {
    cache = [];
  }
  emit();
  return cache;
}

/** The signed-in customer id, or null when nobody is signed in on this device. */
function currentOwner(): string | null {
  return getSession()?.customer?.id ?? null;
}

/**
 * Jobs the signed-in user may see and send. A job left by someone else stays on the
 * device, invisible and unsent, until they sign back in.
 *
 * An `owner`-less job predates H-24 and can only have come from this device's previous
 * session, so it is still flushed rather than stranded — a window one deploy wide.
 */
function ownedByCurrent(job: QueuedJob): boolean {
  const owner = currentOwner();
  return job.owner == null || job.owner === owner;
}

export function pending(): QueuedJob[] {
  return cache.filter(ownedByCurrent);
}

/** Jobs lying on this phone that it cannot open. Nobody can say whose they are or what they hold. */
export function unopenedCount(): number {
  return unopened;
}

export function subscribe(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

async function put(job: QueuedJob): Promise<void> {
  // Sealed before the transaction opens: IndexedDB closes one that waits for anything but itself.
  const row = await seal(job);
  await tx('readwrite', (s) => s.put(row, job.id));
  changes += 1;
  cache = [...cache.filter((j) => j.id !== job.id), job];
  emit();
}

export async function discard(id: string): Promise<void> {
  try {
    await tx('readwrite', (s) => s.delete(id));
  } catch {
    // A row we cannot delete is a row the user asked to be rid of — drop it from view anyway.
  }
  changes += 1;
  cache = cache.filter((j) => j.id !== id);
  emit();
}

/** Send a job now. Used both for the live attempt and for every flush. */
async function run(job: Job, capturedAt: string): Promise<unknown> {
  if (job.kind === 'hrPunch') {
    const { mode, ...rest } = job.payload;
    // Asked for now and not at capture: a token is good for minutes, and a job can wait for days.
    const integrityToken = await deviceIntegrityToken([
      currentOwner() ?? '',
      mode,
      capturedAt,
      rest.lat,
      rest.lng,
      rest.image,
    ]);
    return api.post(
      mode === 'in' ? endpoints.hr.checkIn : endpoints.hr.checkOut,
      { ...rest, capturedAt, integrityToken },
      true,
    );
  }
  if (job.kind === 'shiftCheckIn') {
    return api.post(endpoints.deliveries.shifts.checkIn, { ...job.payload, capturedAt }, true);
  }
  // K2.9. The cash first: this is the one where the customer has already paid.
  if (job.kind === 'codConfirm') {
    const { paymentId, cashReceived } = job.payload;
    return api.post(endpoints.payments.confirm(paymentId), { cashReceived, capturedAt }, true);
  }
  /*
   * No `capturedAt` here, and the reason is worth stating rather than leaving as an
   * inconsistency next to the COD job above.
   *
   * The global pipe runs `forbidNonWhitelisted`, so a field a DTO does not declare is a 400.
   * COD earns the field because `paidAt` already exists and decides which cashier's shift
   * the notes belong to — get that wrong and one drawer is short while another is over. A
   * gallon return has no such column and no shift dimension; giving it one is a schema
   * decision, not a queueing one. Recorded at sync time, which is late but true, instead of
   * lost entirely — which is what happened before.
   */
  if (job.kind === 'gallonReturn') {
    return api.post(endpoints.deliveries.gallonReturns.create, job.payload, true);
  }
  /*
   * PATCH, not POST — the service declares both of these that way, and posting to them
   * returns 404, which `isRetryable` would read as a refusal and throw at the courier.
   *
   * And NO `capturedAt` on these two, unlike the money jobs above. The global pipe runs
   * `forbidNonWhitelisted`, so a field a DTO does not declare is a 400 — and declaring one
   * these services would then ignore is a field that lies. What the two money jobs need it
   * for (which shift the cash belongs to, when the deposit moved) has no equivalent here:
   * the status history records when the state changed, and for a queued job that IS the
   * sync. If that ever needs to be the doorstep time instead, it is a DTO plus a clamp in
   * delivery-service, not a change here.
   */
  if (job.kind === 'deliveryFail') {
    const { deliveryId, ...rest } = job.payload;
    return api.patch(endpoints.deliveries.driver.fail(deliveryId), rest, true);
  }
  if (job.kind === 'deliveryReschedule') {
    const { deliveryId, ...rest } = job.payload;
    return api.patch(endpoints.deliveries.driver.reschedule(deliveryId), rest, true);
  }
  const p = job.payload;
  const photoUrl = await uploadOnce(p.photo, 'photo.jpg', 'image/jpeg');
  const signatureUrl = p.signature
    ? await uploadOnce(p.signature, 'signature.png', 'image/png')
    : undefined;
  const integrityToken = await deviceIntegrityToken([
    currentOwner() ?? '',
    p.deliveryId,
    capturedAt,
    p.latitude,
    p.longitude,
    photoUrl,
  ]);
  const sent = await api.post(
    endpoints.deliveries.driver.complete(p.deliveryId),
    {
      photoUrl,
      signatureUrl,
      sealIntact: p.sealIntact,
      recipientName: p.recipientName,
      latitude: p.latitude,
      longitude: p.longitude,
      note: p.note,
      capturedAt,
      integrityToken,
    },
    true,
  );
  // Delivered: the uploads are spent. Until here a retry reuses them (WEB-05).
  uploaded.delete(p.photo);
  if (p.signature) uploaded.delete(p.signature);
  return sent;
}

/**
 * WEB-05: the proof photo and signature are uploaded BEFORE the completion is posted, and a
 * completion that fails and is retried (up to six times) used to upload them again each time,
 * leaving an orphan file per attempt. Remember what was uploaded for a capture until the
 * completion lands. In memory on purpose: a reload re-uploads once, which is the old behaviour.
 */
const uploaded = new Map<string, string>();
async function uploadOnce(dataUrl: string, name: string, type: string): Promise<string> {
  const known = uploaded.get(dataUrl);
  if (known) return known;
  const url = await uploadDataUrl(dataUrl, name, type);
  uploaded.set(dataUrl, url);
  return url;
}

async function uploadDataUrl(dataUrl: string, name: string, type: string): Promise<string> {
  const blob = await (await fetch(dataUrl)).blob();
  const { url } = await uploadFile(endpoints.deliveries.driver.upload, new File([blob], name, {
    type: blob.type || type,
  }));
  return url;
}

/** True when the failure is "the network isn't there", as opposed to a real rejection. */
function isOffline(e: unknown): boolean {
  return e instanceof ApiError && e.status === 0;
}

/**
 * Session gone. Deliberately NOT folded into isOffline(): a 401 at capture time means the
 * courier must sign in again, and swallowing it into the queue leaves them staring at a
 * screen that quietly did nothing. A job ALREADY queued is a different story — the punch
 * itself is still valid, so flush() keeps it and retries after the next sign-in.
 */
function isUnauthenticated(e: unknown): boolean {
  return e instanceof ApiError && e.status === 401;
}

/**
 * E5. Worth trying again, as opposed to refused.
 *
 * The old code had no such idea: anything that was not status 0 or 401 was written down as
 * a final refusal, and a job carrying one is skipped by every later flush. So one 502 from
 * the gateway during a deploy — the most ordinary failure this app has — permanently killed
 * a courier's queued punch, and only an operator noticing and discarding it cleared it.
 *
 * 5xx is us and will be gone shortly. 408 and 429 are explicitly "come back". Anything else
 * in the 4xx range is the server saying no on the merits — already checked in, outside the
 * geofence, delivery already closed — and retrying that is just noise.
 *
 * A failure that is not an `ApiError` at all (the photo upload's `fetch`, a blob that will
 * not read) counts as retryable too: the realistic cause is the same dropped connection,
 * and `MAX_ATTEMPTS` stops a genuinely broken payload from looping forever.
 */
function isRetryable(e: unknown): boolean {
  if (!(e instanceof ApiError)) return true;
  return e.status === 0 || e.status === 408 || e.status === 429 || e.status >= 500;
}

/**
 * A punch the server refused only for its age. That limit is a setting HR can raise, so the answer can
 * change: on 17 Dec 2026 thirty punches from a three-day outage were refused hours before it was raised,
 * and nothing in this file would ever have sent them again. The text is attendance.service.ts's own.
 */
function refusedAsTooOld(job: QueuedJob): boolean {
  return job.kind === 'hrPunch' && (job.error ?? '').startsWith('Absen offline sudah terlalu lama');
}

/** Past the retention window: the payload has to go, whatever became of the job. */
function expired(job: Pick<QueuedJob, 'capturedAt'>, now: number): boolean {
  const captured = Date.parse(job.capturedAt);
  return Number.isFinite(captured) && now - captured > RETENTION_MS;
}

/**
 * Try the job now; queue it if the device is offline. Anything else (already checked in,
 * outside the geofence, delivery already closed) still throws so the caller can show it.
 */
export async function runOrQueue<T = unknown>(
  job: Job,
): Promise<{ outcome: 'sent'; result: T } | { outcome: 'queued'; result?: undefined }> {
  await hydrate();
  const capturedAt = new Date().toISOString();
  try {
    return { outcome: 'sent', result: (await run(job, capturedAt)) as T };
  } catch (e) {
    // E5: a 5xx at capture used to propagate to the caller, and the work was simply gone —
    // the courier saw an error, the punch existed nowhere. Anything retryable is captured
    // now; only a real refusal still throws, because that one the courier must be told.
    if (!isRetryable(e)) throw e;
    await put({ ...job, id: crypto.randomUUID(), capturedAt, owner: currentOwner() });
    return { outcome: 'queued' };
  }
}

/**
 * Push everything queued. Jobs the server refuses on business grounds are marked and left
 * for the user to discard; jobs that fail because we are still offline stay untouched.
 */
/**
 * Only one TAB flushes at a time. The `flushing` promise above stops a second flush in the same
 * page; two tabs (or a tab and the resumed app) each hold their own copy of the queue and each
 * sent every job - a courier's Selesai or a punch went out twice. The Web Lock makes the second
 * one stand down, and the holder re-reads the stored queue first, so it never sends a job that
 * another tab has already delivered and discarded.
 *
 * No lock API (an old WebView): falls back to the in-page guard alone, which is what it was.
 */
async function withFlushLock(work: () => Promise<void>): Promise<void> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks?.request) return work();
  await locks.request('hm-offline-flush', { ifAvailable: true }, async (lock) => {
    if (!lock) return; // another tab is flushing; it will send everything that is due
    hydrated = false;
    await hydrate();
    await work();
  });
}

export async function flush(ignoreBackoff = false): Promise<void> {
  if (flushing) return flushing;
  flushing = withFlushLock(async () => {
    await hydrate();
    const now = Date.now();
    for (const job of [...cache]) {
      if (!ownedByCurrent(job)) continue;
      // Checked before `job.error`, so a refused job's face frame does not outlive the
      // window either just because nobody pressed discard.
      if (expired(job, now)) {
        await discard(job.id);
        continue;
      }
      // A refused job waits for the person to discard it, with two exceptions: a punch refused for its
      // age, and somebody pressing "Kirim sekarang", who is asking for another answer. That button used
      // to skip exactly the jobs it was pressed for.
      if (job.error && !ignoreBackoff && !refusedAsTooOld(job)) continue;
      // A job captured at one depot cannot be sent by someone who now belongs to another: it
      // would be refused (403), or filed against the wrong depot. Say so plainly and leave it
      // for the person to discard, instead of retrying it into a silent failure.
      if (
        (job.kind === 'shiftCheckIn' || job.kind === 'gallonReturn') &&
        queuedDepotIsStale(job.payload.depotId)
      ) {
        await put({ ...job, error: translate('errors.offline.staleDepot') });
        continue;
      }
      // Waiting out its backoff. Skipped rather than returned: a later job may be due.
      if (!ignoreBackoff && job.nextAttemptAt && Date.parse(job.nextAttemptAt) > now) continue;
      try {
        await run(job, job.capturedAt);
        await discard(job.id);
      } catch (e) {
        // No network, or the session lapsed — keep the rest for the next attempt either way.
        if (isOffline(e) || isUnauthenticated(e)) return;
        const message = e instanceof Error ? e.message : translate('errors.offline.sendFailed');
        if (!isRetryable(e)) {
          await put({ ...job, error: message });
          continue;
        }
        const attempts = (job.attempts ?? 0) + 1;
        await put(
          attempts >= MAX_ATTEMPTS
            ? // Out of attempts. Marked, because a job that keeps failing silently is a job
              // nobody will ever be told about — which is the failure this file exists to
              // prevent. The message is the last real one from the server.
              { ...job, attempts, error: message }
            : {
                ...job,
                error: undefined,
                attempts,
                nextAttemptAt: new Date(now + backoffMs(attempts)).toISOString(),
              },
        );
      }
    }
  }).finally(() => {
    flushing = null;
  });
  return flushing;
}

/**
 * Flush now, ignoring every backoff timer. For the "coba lagi" the operator presses when
 * they know the gateway is back — waiting out a 15-minute window in front of someone who
 * can see the queue is its own kind of broken.
 */
export function flushNow(): Promise<void> {
  return flush(true);
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => void flush());
  // The `online` event alone is not a plan on Android. A WebView reports connectivity
  // through `navigator.onLine`, which is unreliable there, and the only other trigger is
  // the queue banner mounting — which happens once, because it lives in the driver
  // layout and navigating between courier screens does not remount it. A courier who
  // regains signal while sitting on the same screen sent nothing until they came back to
  // the app. Coming back to the app is now the trigger.
  onResume(() => void flush());
  prepareDeviceIntegrity();
}
