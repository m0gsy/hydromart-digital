import { createHmac, timingSafeEqual } from 'node:crypto';

import { INestApplication, Logger } from '@nestjs/common';
// Deep import, like main.ts: the barrel would pull the JWT guard and @nestjs/jwt. This module
// needs only @nestjs/common, which the gateway already has.
import { REQUEST_ID_HEADER, requestId } from '@hydromart/platform/dist/http/request-id';
import { HttpAuditSink } from '@hydromart/platform/dist/nest/audit-recorder';
import { reportDegraded } from '@hydromart/platform/dist/nest/metrics';
import { userTokenKeys, verifyUserToken } from '@hydromart/platform/dist/nest/access-token';
import { verifiedExternalCaller } from '@hydromart/platform/dist/nest/external-access';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import helmet from 'helmet';
import { createProxyMiddleware } from 'http-proxy-middleware';

import { viewAudit } from './audit-view';
import { GatewayConfigService } from './config/gateway-config.service';
import { resolveRoute } from './routing/route-table';
import { atCookieName, createSessionRouter, isNative, readCookie } from './routing/session-bff';
import { tokenBucket } from './rate-limit/token-bucket';

// Kept in sync with @hydromart/platform's INTERNAL_KEY_HEADER. Inlined so the
// gateway (a pure proxy) doesn't import the platform barrel, which transitively
// pulls the JWT guard + @nestjs/jwt the gateway has no reason to depend on.
const INTERNAL_KEY_HEADER = 'x-internal-key';

/**
 * J5: the limiter's default key is `req.ip`, which makes a bucket belong to a NETWORK,
 * not to a person. Eight couriers behind one depot router or one 4G hotspot share a
 * single NAT address and therefore a single counter — and `offline-queue.ts` makes them
 * all flush at the same instant when signal returns, so the burst is not hypothetical.
 * Keying on the caller's own identity gives each of them their own budget. Web gains the
 * same fix for free: two staff on one office line stop sharing a counter.
 *
 * L3-SEC-1 — and this is the part that was wrong. The key came from the raw credential:
 *
 *     if (credential) return `t:${sha256(credential)}`;
 *
 * "Anonymous traffic has neither and keeps the IP bucket" was true only of a caller that
 * sends no header. `Authorization: Bearer <anything>` is also anonymous, and it chose its
 * own bucket. Measured against the running gateway, one address, one read endpoint:
 *
 *     no header, IP bucket already spent   ->   0 of 60 passed
 *     junk bearer, rotated per request     ->  28 of 60 passed
 *
 * So an address that was fully rate-limited got its service back by attaching a token
 * nobody issued. A ceiling anyone can opt out of is not a ceiling. The e2e suite passed
 * throughout, because it asserted this behaviour on purpose with the literal identities
 * `courier-a` and `courier-b` — the defect was written down as the specification.
 *
 * Now the identity has to be one we can PROVE we issued: a login token `verifiedClaims` accepts,
 * then keyed on the `sub` claim. Three consequences worth naming:
 *
 *  - An unverifiable credential is treated exactly like no credential — the IP bucket.
 *    That is the pre-J5 answer, and it is the safe direction to be wrong in.
 *  - `sub` rather than the token bytes also fixes the note the old comment left behind:
 *    the access token rotates on refresh, so keying on it handed out a fresh budget every
 *    ~15 minutes. One person is now one bucket across refreshes.
 *  - No key configured means no credential is verifiable, so every caller falls back to
 *    their address. The gateway still boots and still limits, just coarsely; it never
 *    degrades to bypassable.
 *
 * Deliberately reads BOTH transports, because this middleware runs ahead of the
 * cookie -> Authorization translation further down: the browser sends the httpOnly
 * access cookie, the native shell sends the header.
 *
 * The `sub` is a user id, not a credential, so it is used as-is; the old hash existed to
 * keep a usable token out of the limiter's key set and there is no longer a token in it.
 */
export function rateLimitKey(
  req: Request,
  secret = '',
  secure = false,
  authServiceUrl?: string,
  publicKeys = '',
): string {
  // GW-4: the session cookie is prefixed wherever TLS allows it, so read the name in use.
  const credential = req.headers.authorization ?? readCookie(req, atCookieName(secure));
  if (credential) {
    const sub = verifiedClaims(credential, secret, publicKeys)?.sub;
    if (sub) return `u:${sub}`;
  }
  // HD-2: an AI-web or machine token, verified against the keys auth-service publishes, is
  // one ACCOUNT: every such request arrives from the AI web's single address, and keying them
  // on it would make every AI user and every workflow share one budget.
  const external = verifiedExternalCaller(credential, authServiceUrl);
  if (external) return `a:${external.sub}`;
  return `i:${req.ip ?? 'unknown'}`;
}

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** True when the request names an Origin that is not one of the configured web/native origins. */
export function foreignOrigin(origin: string | undefined, allowed: readonly string[]): boolean {
  return origin !== undefined && !allowed.includes(origin);
}

/**
 * A write that another site is making with this browser's cookies (audit F-026).
 *
 * `Origin` first: it names who is asking. `Sec-Fetch-Site` second, because a browser can leave
 * `Origin` out and that used to pass; the browser writes this one itself and a page cannot. The
 * native shell is cross-site by construction (`https://localhost`), carries a bearer token and no
 * cookie, and is already named in the allowed origins.
 *
 * This is what stands in for an anti-CSRF token here, on top of `SameSite=Lax`: there is no form a
 * server rendered to put a token in, and both headers are ones a hostile page cannot forge.
 */
export function crossSiteWrite(req: Request, allowed: readonly string[]): boolean {
  if (!UNSAFE_METHODS.has(req.method)) return false;
  if (foreignOrigin(req.headers.origin, allowed)) return true;
  return req.headers['sec-fetch-site'] === 'cross-site' && !isNative(req);
}

const CSRF_REFUSED = {
  statusCode: 403,
  code: 'CSRF_ORIGIN_REFUSED',
  message: 'Permintaan ini berasal dari situs yang tidak dikenali.',
};

/**
 * Addresses a service answers inside the docker network and the internet has no business with.
 *
 * `/<service>/metrics` (audit F-007): every service mounts it outside its guards because Prometheus
 * carries no token, and the proxy handed it to anybody. Caddy only covered the gateway's own.
 *
 * Any `internal` segment (audit F-010): those routes are service-to-service, called direct, and were
 * reachable from outside with only the shared key in the way.
 *
 * 404 rather than 403, because a refusal that names the path confirms it.
 */
export function isPrivatePath(path: string): boolean {
  const segments = plainSegments(path);
  // The API documentation (`docs`, `docs-json`, `docs-yaml`) is for whoever is on the box.
  return /^(metrics|docs(-.*)?)$/.test(segments[1] ?? '') || segments.includes('internal');
}

/**
 * Every rule below reads the address with one parser, and the proxy sends it on with another: Node's
 * `url.parse` turns a backslash into a slash. `/orders/\metrics` was then not private to us and
 * `/metrics` to the service, and `.../auth/\register` spent paid SMS outside the OTP limit. No route
 * of ours has a backslash in it, so an address that does is nobody's.
 */
export const hasBackslash = (url: string): boolean => url.split('?', 1)[0].includes('\\');

/** The path as a router reads it: an encoded letter, a capital or an extra slash changes nothing. */
function plainSegments(path: string): string[] {
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // A broken escape matches no route behind us either; judge it as it was typed.
  }
  return decoded.toLowerCase().split('/').filter(Boolean);
}

/** `/<service>/api/v1/health`, the one service path whose answer is trimmed for the public. */
export function isServiceHealth(path: string): boolean {
  return /^[a-z0-9-]+\/api\/v\d+\/health$/.test(plainSegments(path).join('/'));
}
const HEALTH_TIMEOUT_MS = 5_000;

/**
 * A service's health without its `checks` (audit F-007): up or down is public, how the access rules
 * are loaded is not. Whoever needs the detail asks the container, as the healthcheck does.
 */
async function publicHealth(target: string, res: Response): Promise<void> {
  try {
    const upstream = await fetch(`${target}/api/v1/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    const body = (await upstream.json()) as { service?: string; timestamp?: string };
    res.status(upstream.status).json({
      status: upstream.ok ? 'ok' : 'error',
      service: body.service,
      timestamp: body.timestamp,
    });
  } catch {
    res.status(503).json({ status: 'error' });
  }
}

/**
 * The `sub` (and the `role`, which the audit trail reads) of a token this deployment can prove it signed, or
 * null for anything else.
 *
 * Not a full authorisation check and not a substitute for one — each service still
 * verifies for itself. This answers one question: may this caller be trusted to NAME its
 * own rate-limit bucket? Only a signature we can check can answer yes.
 *
 * A login token is ES256 under auth-service's key pair, of which only the public half is here (F-033).
 * HS256 under the shared secret counts only where no public key is set, as on a developer machine.
 * The token's `alg` picks the check and never how it is done: each check pins its own algorithm and
 * its own key. Trusting `alg` further is
 * the classic JWT forgery: `none` makes every signature valid, and naming an asymmetric
 * algorithm invites the verifier to check a public key as if it were a secret.
 */
export function verifiedClaims(
  credential: string,
  secret: string,
  publicKeys = '',
): { sub: string; role?: string } | null {
  const token = credential.startsWith('Bearer ') ? credential.slice(7).trim() : credential.trim();
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [head, body, sig] = parts;

  let header: { alg?: unknown };
  let payload: { sub?: unknown; role?: unknown; exp?: unknown };
  try {
    header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (header?.alg === 'ES256') {
    const person = verifyUserToken(token, userTokenKeys(publicKeys));
    return person && { sub: person.sub, role: person.role };
  }
  // With no secret set, anybody can sign with the empty one.
  if (header?.alg !== 'HS256' || !secret || publicKeys) return null;

  const expected = createHmac('sha256', secret).update(`${head}.${body}`).digest();
  const given = Buffer.from(sig, 'base64url');
  // timingSafeEqual THROWS on a length mismatch, and a wrong-length signature is the
  // commonest malformed input there is — so the length is checked first, not caught after.
  if (given.length !== expected.length) return null;
  if (!timingSafeEqual(given, expected)) return null;

  // An expired token is authentic, so it cannot be forged — but honouring it forever would
  // let one harvested token keep minting a private bucket long after it stopped being a
  // login. `exp` is seconds since the epoch (RFC 7519 §4.1.4).
  if (typeof payload?.exp === 'number' && payload.exp * 1000 <= Date.now()) return null;

  if (typeof payload?.sub !== 'string' || payload.sub.length === 0) return null;
  return typeof payload.role === 'string' ? { sub: payload.sub, role: payload.role } : { sub: payload.sub };
}

/**
 * Wires the gateway's request pipeline onto the underlying Express instance:
 * helmet + CORS, an owned `GET /health`, one proxy per known service segment,
 * and a catch-all 404 for unknown segments. Shared by main.ts and the e2e test.
 *
 * Call BEFORE app.init()/listen() so these handlers sit ahead of Nest's own
 * router + fallback 404 (which init() registers) in the middleware stack.
 */
/**
 * `trust proxy = 1` and a publicly bound gateway port are safe apart and a rate-limit
 * bypass together.
 *
 * The gateway's port is published to loopback only (`${PUBLIC_BIND:-127.0.0.1}:8080`), so
 * Caddy is the sole path in and the one X-Forwarded-For hop it appends is trustworthy.
 * Set `PUBLIC_BIND=0.0.0.0` — which .env.production.example offers as an ordinary option
 * for a bare-IP box — and anyone can reach 8080 directly and prepend their own
 * X-Forwarded-For. Express believes the LAST hop it does not own, so every request can
 * carry a fresh fake client IP and the per-IP limiter counts each one separately: the
 * limit stops existing, and nothing looks wrong.
 *
 * Two comments have documented this since the line was written. A comment does not refuse
 * to boot. Production does, and says which of the two to change.
 */
export function trustProxyHops(
  nodeEnv: string,
  publicBind: string | undefined,
  webDomain: string | undefined,
): number {
  const bind = (publicBind ?? '').trim();
  const domain = (webDomain ?? '').trim();
  // Empty = compose's own default, which is loopback. `::1` is the IPv6 spelling of it.
  const loopbackOnly =
    bind === '' || bind === '127.0.0.1' || bind === 'localhost' || bind === '::1';

  // No Caddy in front (the documented bare-IP deploy). Trusting a hop that does not exist
  // lets EVERY client name its own IP, so the per-IP limiter counts a different fake
  // address each request. This has been the standing state of any bare-IP box: the bind
  // was the deliberate choice, the trust was the leftover.
  if (domain === '') return 0;

  // Caddy IS in front and the port is public too, so both paths are open at once: one
  // through the proxy, one straight past it carrying whatever X-Forwarded-For it likes.
  // Two comments have documented this since the line was written; a comment does not
  // refuse to boot.
  if (!loopbackOnly && nodeEnv === 'production') {
    throw new Error(
      `PUBLIC_BIND=${bind} publishes the gateway port beyond loopback while WEB_DOMAIN=${domain} ` +
        'puts Caddy in front, so the trusted X-Forwarded-For hop can be forged by anyone who ' +
        'skips the proxy and the per-IP rate limit stops existing. Either set ' +
        'PUBLIC_BIND=127.0.0.1 so Caddy is the only way in, or drop WEB_DOMAIN and run ' +
        'genuinely bare — refusing to start rather than serving an unlimited edge.',
    );
  }
  return 1;
}

/**
 * GW-1 — whether a request issues an OTP, asked the way auth-service's ROUTER asks it.
 *
 * The tier matched `req.path` exactly, and Express routing does not: case-insensitive and
 * non-strict by default, so `/auth/api/v1/auth/REGISTER` and `.../register/` reached the same
 * handler while skipping this bucket — 20 paid SMS a minute became 600. Normalised the same
 * way the router normalises, so the only paths that miss the tier are ones that also miss
 * the handler. `me/phone` sends two codes, to the old number and the new one.
 */
export function isOtpIssuingPath(path: string): boolean {
  const normalised = path
    .toLowerCase()
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '');
  return /^\/auth\/api\/v\d+\/auth\/(register|login|otp\/resend|me\/phone)$/.test(normalised);
}

/**
 * AUTH-1 — the OTP tier: `otpLimit` code requests per `otpWindowSeconds`, per address.
 *
 * It refilled over the general limiter's `RATE_LIMIT_TTL_SECONDS` (60), so "20" meant a paid SMS
 * every 3 seconds for as long as a script ran, about 1,200 an hour from one address. The window is
 * its own setting now, an hour by default, so 20 means 20 an hour. `now` is for tests, like the
 * bucket's own.
 */
export function otpTier(
  rateLimit: Pick<GatewayConfigService['rateLimit'], 'otpLimit' | 'otpWindowSeconds'>,
  now?: () => number,
) {
  return tokenBucket({
    capacity: rateLimit.otpLimit,
    refillPerSecond: rateLimit.otpLimit / rateLimit.otpWindowSeconds,
    keyGenerator: (req) => `otp:${req.ip}`,
    skip: (req) => !isOtpIssuingPath(req.path),
    message: 'Too many verification requests',
    // CA-3-36: its own code, so the OTP screen keeps the specific sentence this tier
    // deliberately chose rather than falling back to the general one.
    code: 'RATE_LIMITED_OTP',
    now,
  });
}

const PRIVATE_V4 = [/^10\./, /^127\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./];

/**
 * GW-3 — `/metrics` answers the docker network and nobody else.
 *
 * Caddy 404s it for the internet (BI-2), but a bare-IP deploy has no Caddy: the gateway port
 * is published straight out and the platform's traffic figures went with it. Prometheus
 * scrapes over the private network, so the SOCKET peer is the test — never `req.ip`, which
 * `trust proxy` would let a caller write for themselves.
 */
export function isPrivatePeer(address: string | undefined): boolean {
  if (!address) return false;
  const v4 = address.startsWith('::ffff:') ? address.slice(7) : address;
  if (PRIVATE_V4.some((range) => range.test(v4))) return true;
  const lower = address.toLowerCase();
  return lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd');
}

export function metricsForPrivateNetworkOnly(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (isPrivatePeer(req.socket.remoteAddress)) return next();
  // 404, not 403, for the reason Caddy gives: a refusal that names the path confirms it.
  res.status(404).json({ statusCode: 404, message: 'Not Found' });
}

/**
 * GW-3 — a production gateway with no WEB_DOMAIN has no TLS in front of it: sessions,
 * cookies and OTP codes cross the network in the clear. The bare-IP deploy is documented and
 * stays allowed, but it is no longer silent — the boot log says what it costs.
 */
export function insecureTransportWarning(
  nodeEnv: string,
  webDomain: string | undefined,
): string | null {
  if (nodeEnv !== 'production' || (webDomain ?? '').trim() !== '') return null;
  return (
    'WEB_DOMAIN is empty: no TLS terminates in front of this gateway. Session cookies are ' +
    'sent without Secure, and every login, OTP and token crosses the network in plain text. ' +
    'Set WEB_DOMAIN and start with --profile tls before real users sign in.'
  );
}

/**
 * GW-4: whether the session cookies may be Secure — and therefore prefixed.
 *
 * `isProduction` alone was the wrong question and the integration stack proved it: that
 * stack runs NODE_ENV=production over plain HTTP, so Secure cookies are set and no browser
 * would keep them. TLS is terminated by Caddy, and Caddy is in front exactly when WEB_DOMAIN
 * names a host — the same signal `insecureTransportWarning` reads.
 */
export function cookiesAreSecure(nodeEnv: string, webDomain: string | undefined): boolean {
  return nodeEnv === 'production' && (webDomain ?? '').trim() !== '';
}

export function configureGateway(app: INestApplication, config: GatewayConfigService): void {
  const expressApp = app.getHttpAdapter().getInstance() as Express;
  const secureCookies = cookiesAreSecure(config.nodeEnv, process.env.WEB_DOMAIN);
  const allowedOrigins = config.corsOrigins;

  // B-2: the limiter keys on `req.ip`. Behind Caddy every request arrives from
  // Caddy's address, so without this the socket peer IS the proxy and all traffic from
  // all users shares ONE counter — the configured limit stops being per-user and becomes
  // per-deployment. One staff member opening one HQ page could 429 the whole platform.
  //
  // `1` = trust exactly one hop (Caddy) and no further, so a client cannot prepend its own
  // X-Forwarded-For entry and be believed. This is only safe because the gateway's port is
  // bound to loopback in docker-compose.prod.yml (H-19) — Caddy is the sole path in. If
  // that port is ever published again, this line becomes a rate-limit bypass.
  expressApp.set(
    'trust proxy',
    trustProxyHops(config.nodeEnv, process.env.PUBLIC_BIND, process.env.WEB_DOMAIN),
  );

  // H-23 continued. Caddy terminates TLS and is the only place that sees it, so the edge
  // owns Content-Security-Policy and Strict-Transport-Security for this host (Caddyfile
  // says so in as many words). helmet's defaults sent a SECOND copy of both, and the live
  // API host was answering with two of each: two CSP headers — browsers enforce the
  // intersection, so that one worked by accident — and two HSTS headers whose max-age
  // disagreed, 31536000 from Caddy against 15552000 here. Which of those a browser obeys
  // is decided by header order, not by anything anyone chose.
  //
  // The consequence is the one the Caddyfile already accepts for the web app: a bare-IP
  // deploy with no `--profile tls` gets neither. HSTS asserts nothing without HTTPS to
  // assert it over, and this host serves JSON — `/docs` is fail-closed in production — so
  // there is no document for a policy to protect. Everything else helmet does (noSniff,
  // referrer-policy, frameguard, and the rest) is untouched.
  app.use(helmet({ contentSecurityPolicy: false, hsts: false }));
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!hasBackslash(req.url)) return next();
    res.status(404).json({ statusCode: 404, message: 'Unknown service route' });
    return undefined;
  });

  // One id per request, ours and never the caller's: it goes to the service behind this one, into
  // both logs and the audit trail, and back to the browser (audit F-015, F-030).
  app.use((req: Request, res: Response, next: NextFunction) => {
    delete req.headers[REQUEST_ID_HEADER];
    res.setHeader(REQUEST_ID_HEADER, requestId(req));
    next();
  });
  app.enableCors({ origin: config.corsOrigins, credentials: true });

  // SEC-3: edge rate-limit at the single public ingress (per-IP), using the RATE_LIMIT_*
  // config that was already carried here for this purpose. /health is exempt so probes
  // never trip it. ponytail: default in-memory store — correct for the current single
  // gateway instance; swap in a shared store (rate-limit-redis, and the Redis container
  // Q-9 removed) once the gateway scales horizontally, so counters are shared across
  // instances instead of each replica granting the full quota on its own.
  /*
   * The OTP tier, and it is a BILLING control before it is an availability one.
   *
   * Every call that issues a code sends a real SMS through Zenziva, and Zenziva invoices per
   * message. auth-service caps RESENDS per customer — but nothing capped a caller who walks
   * a different phone number on each request, which is the shape that costs money: one IP,
   * one script, and every request past the ceiling is a paid message to a stranger's handset.
   *
   * Keyed by address because these callers hold no credential yet, and deliberately strict:
   * a human registering needs three calls, so twenty an hour (RATE_LIMIT_OTP_MAX over
   * RATE_LIMIT_OTP_WINDOW_SECONDS) is roughly seven honest attempts an hour. AUTH-1: that hour
   * is the OTP tier's own window; it used to borrow the general limiter's minute.
   */
  app.use(otpTier(config.rateLimit));

  /*
   * The general limiter. One bucket, not two windows.
   *
   * `RATE_LIMIT_MAX` per `RATE_LIMIT_TTL_SECONDS` is the SUSTAINED rate, so it becomes the
   * refill; `RATE_LIMIT_BURST_MAX` is how much may be spent at once, so it becomes the
   * capacity. Those are exactly the two things the fixed window and the burst window were
   * each trying to express alone — and the bucket has no wall-clock boundary to double up
   * across, which is the leak that made the second window necessary in the first place.
   *
   * `/health` and `/mobile-config` stay exempt: the first is how anything knows the gateway
   * is alive, and the second is read once per app launch by every installed device before
   * the user has done anything. A 429 on either fails the one check whose job is to answer.
   */
  app.use(
    tokenBucket({
      capacity: config.rateLimit.burstLimit,
      refillPerSecond: config.rateLimit.limit / config.rateLimit.ttlSeconds,
      keyGenerator: (req) =>
        rateLimitKey(
          req,
          config.accessTokenSecret,
          secureCookies,
          config.upstreams().auth,
          config.accessTokenPublicKeys,
        ),
      skip: (req) => req.path === '/health' || req.path === '/mobile-config',
    }),
  );

  /*
   * Who opened and who downloaded what, and who was refused (the audit trail): every request walks through
   * here, so this is the one place that can say so for all of them. After the limiter, so a request it
   * turned away is not a read; it files on `finish` and never holds an answer back.
   */
  const auditSink = new HttpAuditSink(
    {
      authServiceUrl: config.upstreams().auth,
      internalServiceKey: process.env.INTERNAL_SERVICE_KEY ?? '',
    },
    'gateway-service',
  );
  if (!auditSink.configured && config.isProduction) {
    // Without the key auth-service refuses every row, and the gateway would go on saying nothing about it.
    new Logger('AuditTrail').error(
      'gateway-service: INTERNAL_SERVICE_KEY is not set, so NOTHING is recorded about who opens or downloads what',
    );
    reportDegraded('audit-trail');
  }
  app.use(
    viewAudit({
      subjectOf: (req) => {
        const credential =
          req.headers.authorization ?? readCookie(req, atCookieName(secureCookies));
        const claims = credential
          ? verifiedClaims(credential, config.accessTokenSecret, config.accessTokenPublicKeys)
          : null;
        return claims && { id: claims.sub, role: claims.role };
      },
      sink: auditSink,
    }),
  );

  const upstreams = config.upstreams();
  const proxies = new Map<string, RequestHandler>();
  for (const [segment, target] of Object.entries(upstreams)) {
    proxies.set(
      segment,
      createProxyMiddleware({
        target,
        changeOrigin: true,
        pathRewrite: { [`^/${segment}`]: '' },
      }) as unknown as RequestHandler,
    );
  }

  const instance = expressApp;

  instance.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'gateway-service', timestamp: new Date().toISOString() });
  });

  /**
   * F5. The minimum version the installed app is allowed to be. Read once per launch, by
   * the shell, before anything else happens.
   *
   * This has to exist BEFORE the first Play upload. A version gate cannot be added later
   * to a binary already on someone's phone — the only code that could enforce it is the
   * code that is not in that build. The endpoint may return `0` forever and never block
   * anybody; what matters is that every shipped binary knows to ask.
   *
   * Owned by the gateway rather than proxied, like `/health`: there is no service behind
   * it, and for the same reason it is NOT in `apps/web/src/lib/endpoints/` —
   * `check-endpoint-contracts.mjs` fails any path with no owning service, and adding an
   * allowlist file to hold one string is more machinery than the literal it replaces.
   */
  instance.get('/mobile-config', (req, res) => {
    // N5: `?id=` names WHICH binary is asking. Absent (older builds in the field) answers
    // the global floor, exactly as before — the gate ships in a binary that cannot be
    // changed later, so the endpoint has to keep answering the version of the question
    // those builds know how to ask.
    const id = typeof req.query.id === 'string' ? req.query.id : undefined;
    res.json(config.mobileFor(id));
  });

  // SEC-4: BFF session lifecycle (login-verify/refresh/logout) — owns httpOnly cookies.
  // Mounted ahead of the proxy; non-session /auth/* paths fall through untouched.
  // Ahead of it, the check every other cookie write gets: these three routes never reached it.
  instance.use(
    /^\/auth\/api\/v\d+\/auth\/(otp\/verify|token\/refresh|logout)\/?$/i,
    (req, res, next) => {
      if (crossSiteWrite(req, allowedOrigins)) return void res.status(403).json(CSRF_REFUSED);
      next();
    },
  );
  instance.use('/auth', createSessionRouter(upstreams.auth, secureCookies));

  instance.use((req, res, next) => {
    if (isPrivatePath(req.path)) {
      res.status(404).json({ statusCode: 404, message: 'Unknown service route' });
      return;
    }
    // Defense-in-depth: the internal service key authenticates trusted service-to-service
    // calls as a SUPER_ADMIN system principal (platform JwtAuthGuard). Those calls go
    // direct via *_SERVICE_URL and never transit the gateway, so strip any client-supplied
    // header here — a browser must never be able to inject it and escalate.
    delete req.headers[INTERNAL_KEY_HEADER];
    // SEC-4: translate the httpOnly access cookie into the bearer header services expect,
    // so the browser holds no readable token. An explicit Authorization header (none from
    // the SPA now) is left intact.
    if (!req.headers.authorization) {
      const at = readCookie(req, atCookieName(secureCookies));
      if (at) {
        // The cookie is sent by the browser on its own, so a write riding on it needs a second
        // proof that the page making it is ours. SameSite=Lax already withholds the cookie from
        // cross-site requests; this is the layer behind it. A request that says nothing about
        // where it comes from is not a browser page and passes.
        if (crossSiteWrite(req, allowedOrigins)) {
          res.status(403).json(CSRF_REFUSED);
          return;
        }
        req.headers.authorization = `Bearer ${at}`;
      }
    }
    const route = resolveRoute(req.path, upstreams);
    if (route && req.method === 'GET' && isServiceHealth(req.path)) {
      void publicHealth(route.target, res);
      return;
    }
    const proxy = route ? proxies.get(route.segment) : undefined;
    if (!proxy) {
      res.status(404).json({ statusCode: 404, message: 'Unknown service route' });
      return;
    }
    proxy(req, res, next);
  });
}
