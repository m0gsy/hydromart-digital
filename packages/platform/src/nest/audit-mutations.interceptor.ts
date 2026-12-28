import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NestInterceptor,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable, catchError, defer, from, of, switchMap, tap, throwError } from 'rxjs';

import { AuditBeforeStore, auditBeforeStorage } from './audit-before';

import { getRequestContext } from '../http/request-context';
import { REQUEST_ID_HEADER } from '../http/request-id';
import { redactUrl } from '../http/request-log';
import { type AuditKind, kindOfAction, mustRecordFirst } from './audit-rules';
import { AuditEvent, AuditWriteError } from './audit-trail';
import { AUDIT_SELF_RECORDED_KEY } from './decorators';
import { reportDegraded } from './metrics';

/**
 * Where a recorded mutation goes. Two implementations exist and they are different on
 * purpose: auth-service owns the audit table, so it writes straight to it; every other
 * service posts to auth-service's internal ingest via `recordAuditEvent`.
 *
 * `record` never throws (see the class note). `recordOrThrow` is for the one case that fails
 * CLOSED (HD-2: a change by the AI web or a machine account). It resolves only once the row
 * is written and rejects when it was not, so the interceptor can refuse the change. Both
 * real sinks used to swallow every error, so the 503 that path promised could never happen.
 */
export interface AuditMutationSink {
  record(event: AuditEvent): Promise<void>;
  recordOrThrow(event: AuditEvent): Promise<void>;
}

export const AUDIT_MUTATION_SINK = 'AUDIT_MUTATION_SINK';

/** Body/param names whose VALUE must never reach the trail, matched case-insensitively. */
// HD-18: `msisdn` is a subscriber number n8n sends to find a customer's orders; never written to the trail.
const SECRET_WORDS = /secret|token|password|apikey|api_key|signature|msisdn/i;
/*
 * Personal data: a phone, an e-mail, an address, an identity or tax number, a bank destination, a birth date, who
 * a parcel is for. The trail has to name the field that moved, never the person it belongs to (and it is read by
 * more people than the table the value came from). Same discipline as hr-service's own trail.
 */
const PII_WORDS =
  /phone|email|address|alamat|rekening|birth|recipient|receiver|fullname|accountnumber|accountno|bankaccount|bankno|holder|customername|buyername|payername|contactname/i;
const PII_SHORT = /(^|[^a-z])(nik|ktp|npwp|dob)([^a-z]|$)/i;
const PII_CAMEL = /[a-z](Nik|Ktp|Npwp|Dob)(?![a-z])/;
/** Where somebody was: kept only for the courier's own location pings, never on any other write. */
const GPS_KEYS = /^(lat|lng|lon|latitude|longitude|accuracy|heading|speed)$/i;
/** `pin` and `otp` only as a WORD: `pin`, `new_pin`, `OTP`, not the middle of `shippingFee`. */
const SECRET_SHORT = /(^|[^a-z])(otp|pin)([^a-z]|$)/i;
/** camelCase: `userPin`, `otpCode`; case-sensitive so `shippingFee` / `Pinned` do not match. */
const SECRET_CAMEL = /[a-z](Otp|Pin)(?![a-z])|^(otp|pin)(?=[A-Z])/;
const isSecretKey = (k: string): boolean =>
  SECRET_WORDS.test(k) ||
  SECRET_SHORT.test(k) ||
  SECRET_CAMEL.test(k) ||
  PII_WORDS.test(k) ||
  PII_SHORT.test(k) ||
  PII_CAMEL.test(k);

/** A value that says nothing about a person: an id, a date, a count or amount, a short code. */
const SAFE_CUSTOMER_STRING =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{4}-\d{2}-\d{2}([T ][0-9:.]+Z?)?|[A-Za-z0-9_-]{1,40})$/i;

export interface RedactOptions {
  /** The caller is a customer: keep only ids, dates, amounts and codes, never free text. */
  customer?: boolean;
  /** A location ping: its coordinates are the record. */
  keepGps?: boolean;
}

/** A path segment that identifies a row rather than naming a route. */
function isIdSegment(s: string): boolean {
  return (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) ||
    /^\d+$/.test(s) ||
    /^c[a-z0-9]{20,}$/i.test(s) // cuid
  );
}

/**
 * `POST /api/v1/api-keys/<uuid>/rotate` -> `{ slug: 'api-keys.rotate', target: '<uuid>' }`.
 *
 * The last non-id segment of a sub-route IS the verb the operator pressed ("rotate",
 * "replay", "resolve"), which is more use in a trail than the HTTP method. When there is
 * no such segment the method supplies the word instead.
 */
export function describeRoute(
  method: string,
  urlPath: string,
): { action: string; target?: string } {
  const segments = urlPath
    .split('?')[0]
    .split('/')
    .filter(Boolean)
    .filter((s) => s !== 'api' && !/^v\d+$/.test(s));
  const idAt = segments.findIndex(isIdSegment);
  const target = idAt === -1 ? undefined : segments[idAt];
  const named = segments.filter((s) => !isIdSegment(s));
  const verbByMethod: Record<string, string> = {
    POST: 'created',
    PUT: 'changed',
    PATCH: 'changed',
    DELETE: 'deleted',
  };
  // A trailing named segment that sits AFTER an id is the operator's verb; otherwise the
  // method is all we have. The id is what makes it a verb rather than a noun:
  // `/feature-flags/express-fee` names a row, `/api-keys/<id>/rotate` names an action.
  const trailingIsVerb =
    idAt !== -1 && named.length > 1 && segments.lastIndexOf(named[named.length - 1]) > idAt;
  const action = trailingIsVerb
    ? named.join('.')
    : [...named, verbByMethod[method.toUpperCase()] ?? method.toLowerCase()].join('.');
  return { action, target };
}

/** AAS-09: a list this short, of plain values this short, IS the change, so it is kept whole. */
const KEEP_ITEMS = 20;
const KEEP_CHARS = 120;
/** A longer string is a document, not a change: the row keeps the start of it (and a body can never swell the row past what the trail accepts). */
const MAX_VALUE_CHARS = 500;
const isShortPrimitiveList = (v: unknown[]): boolean =>
  v.length <= KEEP_ITEMS &&
  v.every(
    (x) =>
      typeof x === 'number' ||
      typeof x === 'boolean' ||
      (typeof x === 'string' && x.length <= KEEP_CHARS),
  );

/** Shallow copy with secret-looking values replaced. Depth 1 — a trail, not a dump. */
export function redactBody(body: unknown, options: RedactOptions = {}): Record<string, unknown> | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (isSecretKey(k)) {
      out[k] = '[redacted]';
    } else if (GPS_KEYS.test(k) && !options.keepGps) {
      out[k] = '[omitted]';
    } else if (options.customer && typeof v === 'string' && !SAFE_CUSTOMER_STRING.test(v)) {
      // A customer's free text (a note, an address line, a name) is theirs; the row keeps that they sent one.
      out[k] = '[text]';
    } else if (v && typeof v === 'object') {
      // One level is enough to say what changed without copying a payload into the trail.
      // Scopes, an IP allowlist, a webhook's events or a report's recipients used to read
      // "[3 item]": the entry said a list changed and not to what (AAS-09).
      out[k] = Array.isArray(v) ? (isShortPrimitiveList(v) ? v : `[${v.length} item]`) : '[object]';
    } else {
      out[k] = typeof v === 'string' && v.length > MAX_VALUE_CHARS ? `${v.slice(0, MAX_VALUE_CHARS)}…` : v;
    }
  }
  return out;
}

/** What the recorder is told about where it runs. All optional: the per-controller use (a service's own sink) passes none. */
export interface AuditInterceptorOptions {
  /** The service the recorder runs in: stamped on every row, so a row says where the request was taken. */
  service?: string;
  /** A money action whose row cannot be saved first is refused with 503 (the global recorder; the old per-controller use fails open). */
  refuseFirst?: boolean;
  /** Which actions are written first. The real list unless a test says otherwise. */
  mustRecordFirst?: (action: string) => boolean;
}

export const AUDIT_INTERCEPTOR_OPTIONS = 'AUDIT_INTERCEPTOR_OPTIONS';

/**
 * A courier on a delivery reports where they are about every 15 seconds. The trail keeps a point on their route,
 * not four a minute: one per courier per two minutes (and never more than this many couriers remembered).
 */
const TRACK_EVERY_MS = 120_000;
const TRACK_MAX_ACTORS = 5_000;

const SEEN = '__auditRecorded';
const AUDIT_REFUSED = 'The audit trail is unavailable, so this change was not made.';
const AUDIT_RETRY =
  'Catatan aktivitas sedang tidak bisa disimpan, jadi perubahan ini belum dilakukan. Coba lagi sebentar.';

/**
 * Records every state-changing request.
 *
 * CA-2-67: three groups of privileged writes left no trace at all — money settings, role
 * and RBAC-matrix changes, and admin-service's API keys, feature flags, webhooks and
 * security policy. admin-service had no audit client of any kind, although the
 * cross-service ingest path it needed had existed since H-29.
 *
 * Why an interceptor and not a call in each handler: the handlers are thin pass-throughs
 * and most of them do not even take `@CurrentUser()`, so hand-placing ~400 calls would mean
 * threading an actor through services that have no other use for one — and the next
 * controller somebody adds would silently not be covered. Installed ONCE per service
 * (`enableAuditTrail`), so a new controller is covered the day it is written.
 *
 * Once per request: the old per-controller instances may still sit under this one, and the first
 * to see a request marks it, so a row is never filed twice. A handler that writes a fuller row of
 * its own says so with `@AuditSelfRecorded`. A call from another service to a route made for services
 * is the caller's own request, already recorded where it started. One to a route made for PEOPLE goes in
 * as super admin (`JwtAuthGuard`), so it is recorded under the calling service's name (F-010), after the
 * change and never in its way: nobody is at a screen to try again.
 *
 * Money and price changes (`mustRecordFirst`) are written BEFORE they run, and refused when the trail
 * is down: there is never a refund with nobody's name on it. Every other write is recorded after, with
 * retries, and a gap is alarmed. A counter sale is never refused.
 *
 * Reads are ignored here: the gateway records who opened and downloaded what.
 */
@Injectable()
export class AuditMutationsInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AuditMutationsInterceptor.name);
  /** The last time a position of each courier was filed. */
  private readonly lastTrack = new Map<string, number>();

  constructor(
    @Optional() @Inject(AUDIT_MUTATION_SINK) private readonly sink?: AuditMutationSink,
    @Optional() private readonly reflector?: Reflector,
    @Optional() @Inject(AUDIT_INTERCEPTOR_OPTIONS) private readonly options: AuditInterceptorOptions = {},
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest();
    const method = String(req?.method ?? 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return next.handle();
    }
    if (req?.[SEEN]) return next.handle();
    // HD-2: a change made by the AI web or a machine account is the one case that fails
    // CLOSED. Plan Eksekusi section 4: every such change is recorded with the account type,
    // the workflow and the AI proposal it came from, and if it cannot be recorded it is
    // refused. So the entry is written BEFORE the handler runs, and a sink that is missing
    // or failing stops the change.
    const via: string | undefined = req?.user?.via;
    if (!this.sink && !via) {
      return next.handle();
    }
    if (this.selfRecorded(context)) return next.handle();
    const service: string | undefined = req?.user?.sub === 'system' ? req.internalCaller : undefined;
    if (req?.headers?.['x-internal-key'] && !service) return next.handle();
    req[SEEN] = true;

    // The row outlives the request and staff read it, so a receipt link's token is not part of its name.
    const url = redactUrl(String(req.originalUrl ?? req.url ?? ''));
    const { action, target } = describeRoute(method, url);
    const actorId: string | null = service ? null : (req.user?.sub ?? null);
    const kind = kindOfAction(action);
    // A list another service asked for with a body is not a change, and there are thousands a day.
    if (service && kind === 'VIEW') return next.handle();
    const redact: RedactOptions = {
      customer: req.user?.role === 'CUSTOMER',
      // Coordinates are kept for exactly one thing: the courier's own position.
      keepGps: kind === 'TRACK',
    };
    const where = this.where(req);
    // What the handler says it is replacing (`parkAuditBefore`), read when the row is written.
    const parked: AuditBeforeStore = {};
    // Under one key of its own: a request body can carry a field called `method` (a payment's, a delivery's) and
    // the label must neither replace it nor be replaced by it.
    // The same id the service's log and a 500 carry, so a row can be followed across services.
    const requestId = headerValue(req, REQUEST_ID_HEADER);
    const labels = this.options.service
      ? {
          audit: {
            service: this.options.service,
            method,
            ...(requestId ? { requestId } : {}),
            ...(service ? { caller: service } : {}),
          },
        }
      : {};

    const metadataNow = (): Record<string, unknown> => {
      const body = redactBody(req.body, redact) ?? {};
      // The depot-scoped audit view filters on a TOP-LEVEL `depotId`. A write addressed by path
      // (`PATCH /depots/:depotId`) or made by a depot-assigned account carried it only inside
      // `params` or not at all, so those rows never reached the depot's own screen. Body wins:
      // it is what the caller said they were acting on.
      const scope =
        body.depotId === undefined
          ? (req.params?.depotId ?? req.user?.depotId ?? undefined)
          : undefined;
      return {
        ...body,
        ...(typeof scope === 'string' && scope ? { depotId: scope } : {}),
        ...(req.params && Object.keys(req.params).length ? { params: req.params } : {}),
        ...(via
          ? {
              via,
              workflow: headerValue(req, 'x-workflow'),
              proposalId: headerValue(req, 'x-ai-proposal'),
              // HD-17: the AI web's suggestion a draft came from; the same id is on the row.
              suggestionId: headerValue(req, 'x-ai-suggestion-id'),
            }
          : {}),
        ...labels,
      };
    };

    const event = (
      row: { action: string; kind: AuditKind; success: boolean },
      extra?: Record<string, unknown>,
    ): AuditEvent => {
      // AAS-09: a handler that read the row it is about to replace parks it on the request
      // (`req.auditBefore`). Read at write time, after the handler ran, and redacted like
      // the body — so a singleton policy change records what it changed FROM.
      const before = redactBody(req.auditBefore ?? parked.before);
      const meta = metadataNow();
      return {
        action: row.action,
        actorId,
        target,
        success: row.success,
        ...(row.kind !== 'CHANGE' ? { kind: row.kind } : {}),
        ...where,
        // What the request SENT wins over what happened to it on a shared name (a PATCH that sends `status` must not
        // lose it to the HTTP code); the outcome is kept whole under the `audit` key beside the service and method.
        metadata: {
          ...extra,
          ...meta,
          ...(extra && Object.keys(extra).length > 0
            ? { audit: { ...(meta.audit as Record<string, unknown> | undefined), ...extra } }
            : {}),
          ...(before ? { before } : {}),
        },
      };
    };

    /** A position is one point per courier per two minutes; the rest of what they report is not a row. */
    const trackedRecently = (): boolean => {
      if (kind !== 'TRACK' || !actorId) return false;
      const now = Date.now();
      const last = this.lastTrack.get(actorId);
      if (last !== undefined && now - last < TRACK_EVERY_MS) return true;
      this.lastTrack.delete(actorId);
      this.lastTrack.set(actorId, now);
      while (this.lastTrack.size > TRACK_MAX_ACTORS) this.lastTrack.delete(this.lastTrack.keys().next().value as string);
      return false;
    };

    const write = (success: boolean, extra?: Record<string, unknown>): void => {
      if (success && trackedRecently()) return;
      // A refused request (401/403 from inside a handler) is a REFUSED row, not a failed change.
      const refused = !success && extra?.status !== undefined && [401, 403].includes(Number(extra.status));
      void this.sink!
        .record(event({ action, kind: refused ? 'REFUSED' : kind, success }, extra))
        .catch((err) => {
          this.logger.error(`audit entry dropped for ${action}: ${(err as Error).message}`);
        });
    };

    // Deferred, so the handler is not even asked for until the decision to run it is made.
    const handled = defer(() =>
      // Subscribed INSIDE the store: the handler starts on subscribe, and a store entered before that
      // would not be the one it runs in.
      new Observable<unknown>((subscriber) =>
        auditBeforeStorage.run(parked, () => next.handle().subscribe(subscriber)),
      ).pipe(
        tap({
          next: (body: unknown) => {
            const id =
              body && typeof body === 'object' && typeof (body as { id?: unknown }).id === 'string'
                ? (body as { id: string }).id
                : undefined;
            write(true, id ? { createdId: id } : undefined);
          },
          // A refused change is a decision too — a failed attempt to grant oneself a
          // capability is exactly what this trail exists to show.
          error: (err: unknown) =>
            write(false, {
              error: (err as Error)?.message?.slice(0, 200),
              ...(err instanceof HttpException ? { status: err.getStatus() } : {}),
            }),
        }),
      ),
    );

    if (via) {
      if (!this.sink) {
        return throwError(() => new ServiceUnavailableException(AUDIT_REFUSED));
      }
      return from(
        this.sink.recordOrThrow({
          ...event({ action: `${action}.requested`, kind: 'INTENT', success: true }),
        }),
      ).pipe(
        // Placed before switchMap, so it sees only the record: a handler's own error passes.
        catchError((err: unknown) => {
          this.logger.error(
            `audit entry failed, change refused: ${action}: ${(err as Error).message}`,
          );
          return throwError(() => new ServiceUnavailableException(AUDIT_REFUSED));
        }),
        switchMap(() => handled),
      );
    }

    if (this.options.refuseFirst && !service && kind === 'CHANGE' && (this.options.mustRecordFirst ?? mustRecordFirst)(action)) {
      return from(
        this.sink!.recordOrThrow(event({ action: `${action}.requested`, kind: 'INTENT', success: true })),
      ).pipe(
        catchError((err: unknown) => {
          // Only an outage of the trail refuses the change. A 4xx or a missing configuration is our own
          // fault, which "try again" does not fix: the change goes ahead and the gap is raised.
          if (err instanceof AuditWriteError && err.retryable) {
            this.logger.error(`audit trail down, change refused: ${action}: ${err.message}`);
            reportDegraded('audit-trail');
            return throwError(
              () =>
                new ServiceUnavailableException({
                  statusCode: 503,
                  error: 'AUDIT_UNAVAILABLE',
                  message: AUDIT_RETRY,
                }),
            );
          }
          this.logger.error(`audit entry for ${action} cannot be written (${(err as Error).message}); change NOT refused`);
          reportDegraded('audit-trail');
          return of(undefined);
        }),
        switchMap(() => handled),
      );
    }
    return handled;
  }

  /** A handler (or its controller) that writes its own, fuller row. */
  private selfRecorded(context: ExecutionContext): boolean {
    if (!this.reflector) return false;
    return Boolean(
      this.reflector.getAllAndOverride(AUDIT_SELF_RECORDED_KEY, [context.getHandler(), context.getClass()]),
    );
  }

  /** Where the request came from: the address and browser as the platform's own helper reads them (a proxy header only behind our own proxy). */
  private where(req: unknown): { ip?: string; userAgent?: string } {
    try {
      const { ipAddress, userAgent } = getRequestContext(req as Parameters<typeof getRequestContext>[0]);
      return {
        ...(ipAddress ? { ip: ipAddress } : {}),
        ...(userAgent ? { userAgent: String(userAgent) } : {}),
      };
    } catch {
      return {};
    }
  }
}

/** A caller-supplied label for the trail: one string, trimmed, bounded. */
function headerValue(req: { headers?: Record<string, unknown> }, name: string): string | null {
  const value = req.headers?.[name];
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 120) : null;
}
