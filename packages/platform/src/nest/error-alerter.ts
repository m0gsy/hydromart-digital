import { hostname } from 'os';

import { redactUrl } from '../http/request-log';

import { captureServerError } from './sentry';

/**
 * Fire-and-forget alerting for unhandled 5xx errors. Zero external deps — POSTs a
 * plain-text payload to an incoming webhook (Slack `text` / Discord `content` are
 * both included, so one URL works for either). Disabled when ALERT_WEBHOOK_URL is
 * blank, so dev/test never phone home.
 *
 * This is the lightweight tier: it tells you *that* something broke, with the
 * route + stack, so you find out before a customer calls. It is NOT aggregation.
 * The aggregation tier IS here now (`./sentry`, called from the same 5xx branch below) and
 * is DSN-gated: with SENTRY_DSN blank this module behaves exactly as it always did.
 */

// ponytail: per-process in-memory dedupe. Resets on restart and is not shared
// across replicas — fine for the single-VPS compose deploy; move to Redis if this
// ever runs multi-replica and you want cluster-wide throttling.
const lastSentAt = new Map<string, number>();

function dedupeSeconds(): number {
  const raw = Number(process.env.ALERT_DEDUPE_SECONDS);
  return Number.isFinite(raw) && raw > 0 ? raw : 60;
}

function serviceName(): string {
  return process.env.SERVICE_NAME || hostname();
}

export interface ServerErrorAlert {
  method: string;
  path: string;
  status: number;
  exception: unknown;
  /** The id the caller was shown, so a complaint, a log line and this alert can be matched. */
  errorId?: string;
}

/*
 * A health endpoint answering 503 is this system TELLING you the database is unreachable. It
 * is not the system failing to do its job — it is the system doing exactly its job.
 *
 * That distinction is a quota question, not a philosophical one. `/health` is polled by the
 * Docker healthcheck every 30s and by Prometheus on its own interval, across 18 services. One
 * database blip of ten minutes therefore produces several HUNDRED identical Sentry events for
 * a single known cause — enough to consume a large share of a month's free-tier quota in one
 * incident, and to bury every real exception underneath it. That already happened: the first
 * ServiceUnavailableException in this project's Sentry came from promo-service's health
 * controller, thrown deliberately on `database !== 'up'`.
 *
 * The absence is covered by better instruments, which is what makes dropping it safe rather
 * than convenient: `PostgresDown` and `ServiceDown` in ops/alert-rules.yml fire on exactly
 * this, both now with promtool fixtures, and the webhook tier below still sends one message a
 * minute. Nothing goes unnoticed; it stops being counted 300 times.
 *
 * Narrow on purpose: 503 only, and only from a health path. A BUG in a health controller is a
 * 500, and a 500 is still reported — which is the difference between suppressing noise and
 * suppressing evidence.
 */
function isHealthSignal(path: string, status: number): boolean {
  return status === 503 && /\/health\/?(\?.*)?$/.test(path);
}

/*
 * No connection to be had: P2024 is the pool timeout, P1xxx the server not answering. It fails
 * EVERY route at once, so keyed by route one outage pages once per route. 2026-12-14: 338 chat
 * messages in the first hour and 797 Sentry events on a single route, one cause.
 */
const DB_UNREACHABLE_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024']);
const DB_UNREACHABLE_WINDOW_SECONDS = 600;

function isDbUnreachable(exception: unknown): boolean {
  const e = exception as { name?: unknown; code?: unknown } | null | undefined;
  return (
    e?.name === 'PrismaClientInitializationError' ||
    (typeof e?.code === 'string' && DB_UNREACHABLE_CODES.has(e.code))
  );
}

/** True (and remembered) when this key has not been let through within the window. */
function firstInWindow(key: string, seconds: number): boolean {
  const now = Date.now();
  if (now - (lastSentAt.get(key) ?? 0) < seconds * 1000) return false;
  lastSentAt.set(key, now);
  // Keep the dedupe map from growing without bound on high-cardinality paths.
  if (lastSentAt.size > 500) lastSentAt.clear();
  return true;
}

/**
 * The ROUTE behind an address: no query string, ids as `:id` (audit F-008).
 *
 * The throttle was keyed by the whole address, so `?ids=1`, `?ids=2`, ... were each a first
 * sighting: one caller of one public route could fill the alert channel. Whatever the caller can
 * vary freely must not be part of the key.
 */
// The long form needs a digit: `franchise-applications` is a name, a token is not.
const ID_SEGMENT = /^(?:[0-9a-f]{8}-[0-9a-f-]{27}|\d+|(?=.*\d)[A-Za-z0-9_-]{20,})$/i;
function routeOf(path: string): string {
  return path
    .split('?')[0]!
    .split('/')
    .map((segment) => (ID_SEGMENT.test(segment) ? ':id' : segment))
    .join('/');
}

/**
 * Sentry gets every repeat, because the count is what it is for, up to this many of one error an
 * hour. Past it the count says nothing new and each event still spends the month's quota, which is
 * how one script could blind the aggregator for everyone (audit F-008).
 */
const SENTRY_MAX_PER_ERROR = 100;
const SENTRY_WINDOW_MS = 60 * 60_000;
const sentToSentry = new Map<string, { since: number; count: number }>();
function underSentryCap(key: string): boolean {
  const now = Date.now();
  const seen = sentToSentry.get(key);
  if (!seen || now - seen.since >= SENTRY_WINDOW_MS) {
    if (sentToSentry.size > 500) sentToSentry.clear();
    sentToSentry.set(key, { since: now, count: 1 });
    return true;
  }
  seen.count += 1;
  return seen.count <= SENTRY_MAX_PER_ERROR;
}

export function alertServerError({
  method,
  path: address,
  status,
  exception,
  errorId,
}: ServerErrorAlert): void {
  const svc = serviceName();
  const path = redactUrl(address);
  const errName = exception instanceof Error ? exception.name : 'UnknownError';
  const errorKey = `${svc}|${method} ${routeOf(address)}|${errName}`;
  const dbDown = isDbUnreachable(exception);
  /*
   * Sentry first, and deliberately BEFORE the chat dedupe below: the webhook is throttled to one
   * message a minute per route so a chat channel stays readable, and applying that same
   * throttle to the aggregator would hide exactly the thing an aggregator is for — that
   * this 500 has now happened four hundred times. No-op unless SENTRY_DSN is set.
   *
   * The database being unreachable is the exception: the count says nothing and spends the
   * month's quota, so it is sent once per service per window. So is the hundredth copy of one
   * error within the hour.
   */
  if (
    !isHealthSignal(path, status) &&
    (dbDown
      ? firstInWindow(`${svc}|sentry-db`, DB_UNREACHABLE_WINDOW_SECONDS)
      : underSentryCap(errorKey))
  ) {
    captureServerError(exception, { method, path: routeOf(address), status, errorId });
  }

  const url = process.env.ALERT_WEBHOOK_URL;
  if (!url) return; // the chat tier is disabled

  // A health 503 and a pool timeout are the same news, and share one message.
  const oneCause = dbDown || isHealthSignal(path, status);
  const allowed = oneCause
    ? firstInWindow(`${svc}|database-unreachable`, DB_UNREACHABLE_WINDOW_SECONDS)
    : firstInWindow(errorKey, dedupeSeconds());
  if (!allowed) return; // throttled

  const stack =
    exception instanceof Error ? (exception.stack ?? exception.message) : String(exception);
  const text = [
    `🚨 *${svc}* — HTTP ${status} on \`${method} ${path}\``,
    ...(errorId ? [`id: ${errorId}`] : []),
    '```',
    redactAlertText(stack),
    '```',
  ].join('\n');

  // Never let alerting break the request path: no await, swallow every failure.
  // The timeout matters as much as the catch — a webhook host that accepts the
  // connection and never answers would otherwise hold a socket per 5xx.
  void fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, content: text }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => undefined);
}

/** `postgres://user:pass@host` → `postgres://***:***@host`. */
const CREDENTIALED_URL = /\b([a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/@]{1,200}:[^\s/@]{1,200}@/gi;
/**
 * `key=abc`, `"password": "abc"`, `x-internal-key: abc` — the value goes.
 *
 * PLAT-7: the unquoted form stops at whitespace, which is right for a header or an env
 * assignment and wrong for the quoted form — `"password": "hunter two"` redacted `hunter`
 * and published ` two"`. A passphrase with a space in it is the ordinary case for the one
 * field here a human chooses. So a QUOTED value is consumed to its closing quote, and only
 * an unquoted one stops at whitespace.
 */
const SECRET_ASSIGNMENT =
  /((?:api[_-]?key|secret|token|password|passwd|pwd|authorization|internal[_-]?key)["'\s]*[:=]\s*)(?:"([^"]*)"|'([^']*)'|([^\s"',;)}]+))/gi;
/** A bare high-entropy blob (JWT segment, hex key, base64 secret) with no label. */
const OPAQUE_BLOB = /\b[A-Za-z0-9+_-]{32,}={0,2}\b/g;
/** The lengths are bounded, here and above, so a long echoed input cannot make either one slow. */
const EMAIL = /\b[\w.+-]{1,64}@[\w-]{1,63}\.[\w.-]{1,190}\b/g;
/**
 * Indonesian mobile numbers, the PII most likely to sit in a domain error.
 * Deliberately narrow (`+628…` / `08…`): a looser digit-run pattern eats
 * timestamps and turns every alert into `[phone]`.
 */
const PHONE = /(?:\+62|\b0)8\d{7,11}\b/g;

/**
 * The people and the secrets out of an error, the rest left alone: for our own log, where the whole
 * stack and the ids in it are what the entry is for. A Prisma or adapter error quotes the row.
 */
export function redactLogText(raw: string): string {
  return raw
    .replace(CREDENTIALED_URL, '$1***:***@')
    .replace(SECRET_ASSIGNMENT, '$1***')
    .replace(EMAIL, '[email]')
    .replace(PHONE, '[phone]');
}

const MAX_FRAMES = 6;
const MAX_CHARS = 1500;

/**
 * H-21: an unhandled 5xx stack goes to a third-party chat webhook — Slack or
 * Discord — which is outside the trust boundary and usually outside the country.
 * A stack is not just a code path: Prisma, Joi and fetch errors carry connection
 * strings, header values and the offending record's fields into `message`, and
 * every frame carries an absolute container path.
 *
 * So the alert keeps what makes it actionable (error name, message shape, the
 * first few frames) and drops what makes it a disclosure. Exported for the test —
 * the redaction is the point of this module, not an implementation detail.
 */
export function redactAlertText(raw: string): string {
  const frames = raw.split('\n').slice(0, MAX_FRAMES).join('\n');
  return (
    redactLogText(frames)
      .replace(OPAQUE_BLOB, '[redacted]')
      // Absolute paths locate the deploy and leak the build layout; the frame is
      // just as readable relative to the workspace root.
      .replace(/(?:\/app\/|[A-Za-z]:\\|\/home\/[^/\s]+\/)/g, '')
      .slice(0, MAX_CHARS)
  );
}
