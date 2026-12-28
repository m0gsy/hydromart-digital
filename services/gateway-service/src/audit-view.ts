import type { NextFunction, Request, RequestHandler, Response } from 'express';
// Deep imports, like the rest of the gateway: the barrel would pull the JWT guard and @nestjs/jwt.
import { getRequestContext } from '@hydromart/platform/dist/http/request-context';
import { requestId } from '@hydromart/platform/dist/http/request-id';
import type { AuditEvent } from '@hydromart/platform/dist/nest/audit-trail';

/**
 * Who OPENED and who DOWNLOADED what, and who was REFUSED.
 *
 * Every service records what is changed (the recorder in `@hydromart/platform`). Nothing recorded a read,
 * and a read is how a customer list, a payroll sheet or a month of money leaves a building. The gateway is
 * the one door every request walks through, so it is the one place that can say so for all of them.
 *
 * - a successful GET by someone signed in is a VIEW, or a DOWNLOAD when the answer is an attachment;
 * - any 403 to someone signed in is a REFUSED, whatever the method: an attempt at what they may not do.
 *
 * Who: the `sub` of a token this deployment can prove it signed (the same check the rate limiter trusts);
 * a request with no verifiable token is nobody and is not recorded. What: the address, the ids and a short
 * list of query parameters (which depot, which window), never a search term. A person who keeps reloading
 * one screen is one row per ten minutes, and what a page asks for on its own (the session check, the unread
 * counters) says nothing about what somebody looked at, so it is not recorded.
 *
 * Never holds a response back: it listens for `finish`, and a recorder that cannot reach auth-service drops
 * the row (its own sink retries and raises the alarm) rather than queueing without limit.
 */

export interface ViewSink {
  record(event: AuditEvent): Promise<void>;
}

/** Who is asking: the verified `sub` of the token, and the role it carries. */
export interface Subject {
  id: string;
  role?: string;
}

export interface ViewAuditOptions {
  /** The verified caller, or null. */
  subjectOf: (req: Request) => Subject | null;
  sink: ViewSink;
  /** The same row for the same person and screen is filed once per window. */
  windowMs?: number;
  /** How many distinct (person, screen) pairs are remembered. */
  maxKeys?: number;
  /** Rows being written at once; past this a row is dropped, not queued. */
  maxInFlight?: number;
  now?: () => number;
}

const DEFAULT_WINDOW_MS = 10 * 60_000;
const DEFAULT_MAX_KEYS = 10_000;
const DEFAULT_MAX_IN_FLIGHT = 200;

/** Calls a page makes by itself. They say nothing about what a person looked at. */
const QUIET: readonly RegExp[] = [
  /^auth\/me$/,
  /^auth\/session$/,
  /^notifications\/(me|ops)$/,
  /^push\/vapid-public-key$/,
  /^access\/capabilities$/,
];

/**
 * What every customer may read: the catalog, the depots, the offers. A customer scrolling the shop would file a row
 * per product and bury the rows that matter, and nothing in them is somebody's data. Their own orders, payments,
 * addresses and profile are not on this list, and neither is a refusal.
 */
const PUBLIC_BROWSE = new Set(['products', 'depots', 'recommendations', 'vouchers', 'crm']);

/** The only query parameters kept: which depot, which window, which page of a list. Never a search term. */
const KEEP_QUERY = ['depotId', 'from', 'to', 'date', 'month', 'status', 'type', 'kind', 'page', 'limit'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isId = (s: string): boolean => UUID.test(s) || /^\d+$/.test(s) || /^c[a-z0-9]{20,}$/i.test(s);
/**
 * A long random string in a path is a secret (a reset or invite link, a hand-off code), not a place. Routes are
 * lower-case words, so mixed case with a digit, or a long hex string, is not one of ours.
 */
const isOpaque = (s: string): boolean =>
  s.length >= 20 &&
  /^[A-Za-z0-9_-]+$/.test(s) &&
  !isId(s) &&
  (/^[0-9a-f]{32,}$/i.test(s) || (/[A-Z]/.test(s) && /\d/.test(s)));

/** `/orders/api/v1/orders/manage/<id>` -> `{ segment: 'orders', rest: 'orders/manage/<id>' }`. */
export function splitPath(path: string): { segment: string; rest: string } | null {
  const m = /^\/([a-z0-9-]+)\/api\/v\d+\/(.+?)\/?$/i.exec(path);
  return m ? { segment: m[1]!.toLowerCase(), rest: m[2]! } : null;
}

/** `orders/manage/<id>` -> `orders.manage` and the first id, for the dotted action and the target. */
function describe(rest: string): { slug: string; target?: string; path: string } {
  const parts = rest.split('/').filter(Boolean);
  const named = parts.filter((p) => !isId(p) && !isOpaque(p));
  const path = parts.map((p) => (isOpaque(p) ? '[token]' : p)).join('/');
  return { slug: named.join('.').toLowerCase(), target: parts.find(isId), path };
}

export function viewAudit(options: ViewAuditOptions): RequestHandler {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
  const maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
  const now = options.now ?? Date.now;
  const seen = new Map<string, number>();
  let inFlight = 0;

  const remember = (key: string, at: number): boolean => {
    const last = seen.get(key);
    if (last !== undefined && at - last < windowMs) return false;
    seen.delete(key);
    seen.set(key, at);
    // Insertion order is age order, so the oldest go first when the table is full.
    while (seen.size > maxKeys) seen.delete(seen.keys().next().value as string);
    return true;
  };

  const record = (req: Request, res: Response): void => {
    const status = res.statusCode;
    const method = req.method.toUpperCase();
    const read = method === 'GET' || method === 'HEAD';
    const refused = status === 403;
    if (!(read && status >= 200 && status < 300) && !refused) return;

    // `originalUrl`, not `path`: the proxy rewrites the path (it drops the service segment) before the answer.
    const parts = splitPath((req.originalUrl ?? req.path).split('?')[0]!);
    if (!parts) return;
    if (QUIET.some((q) => q.test(parts.rest))) return;
    const who = options.subjectOf(req);
    if (!who) return;
    const actor = who.id;
    if (!refused && who.role === 'CUSTOMER' && PUBLIC_BROWSE.has(parts.segment)) return;

    const downloaded =
      !refused && /^attachment/i.test(String(res.getHeader('content-disposition') ?? ''));
    const kind = refused ? 'REFUSED' : downloaded ? 'DOWNLOAD' : 'VIEW';
    const { slug, target, path } = describe(parts.rest);
    const query = KEEP_QUERY.flatMap((name) => {
      const v = req.query?.[name];
      return typeof v === 'string' && v.length <= 64 ? [[name, v] as const] : [];
    });
    const at = now();
    const key = [actor, kind, parts.segment, parts.rest, query.map(([k, v]) => `${k}=${v}`).join('&')].join('|');
    if (!remember(key, at)) return;
    if (inFlight >= maxInFlight) return;

    const verb = refused ? 'refused' : downloaded ? 'downloaded' : 'viewed';
    const context = getRequestContext(req);
    const event: AuditEvent = {
      action: `${slug || parts.segment}.${verb}`,
      actorId: actor,
      ...(target ? { target } : {}),
      success: !refused,
      kind,
      ...(context.ipAddress ? { ip: context.ipAddress } : {}),
      ...(context.userAgent ? { userAgent: String(context.userAgent) } : {}),
      metadata: {
        audit: { service: 'gateway-service', method, requestId: requestId(req) },
        // The query first: a `?status=` filter must not overwrite the status the gateway answered with.
        ...Object.fromEntries(query),
        via: parts.segment,
        path: `/${path}`,
        status,
      },
    };
    inFlight += 1;
    void options.sink
      .record(event)
      .catch(() => undefined)
      .finally(() => {
        inFlight -= 1;
      });
  };

  return (req: Request, res: Response, next: NextFunction): void => {
    res.on('finish', () => {
      try {
        record(req, res);
      } catch {
        // A trail that cannot be written must never touch the answer the person already has.
      }
    });
    next();
  };
}
