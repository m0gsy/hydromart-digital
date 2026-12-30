// A fake hydromart-digital for the AI web's staging copy (D3 staging, part A).
//
// It stands in for the three things the AI web and its n8n call on hydromart, with made-up
// people (fixtures.json) and its own throwaway signing key, so staging never needs a production
// secret and never touches production. Node standard library only.
//
//   GET  /ai/masuk                      the hand-over page: pick a fake person, get a one-time code
//   POST /ai/masuk                      the pick
//   GET  /auth/api/v1/auth/jwks         the public key (empty set when switched off)
//   POST /auth/api/v1/auth/handoff/token  code + PKCE verifier (+ authenticator code) -> token
//   POST /auth/api/v1/auth/machine/token  n8n's machine account -> token
//   POST /crm/api/v1/notifications/external/franchise-application-submitted   n8n's notification
//   POST /crm/api/v1/notifications/external/morning-summary   n8n's 07.00 WIB summary (AI-9)
//   POST /crm/api/v1/notifications/external/ai-access-requested   n8n's "Minta akses" notification
//   POST /crm/api/v1/notifications/external/customer-reminders   n8n's customer reminders (HD-18)
//   POST /crm/api/v1/notifications/external/maintenance-due   n8n's 07.30 WIB maintenance sweep (HD-15)
//   POST /crm/api/v1/notifications/external/compliance-due   n8n's 07.30 WIB permit and lab-test sweep (HD-14)
//   POST /crm/api/v1/notifications/external/quality-hold   n8n's relay of a depot quality hold event (HD-14)
//   GET  /payout/api/v1/external/partner-bills/open   the AI web's read of sent, unpaid partner bills (HD-25): staging has no bills, so []
//   POST /crm/api/v1/notifications/external/sales-weekly-ready   n8n's Monday weekly Sales report trigger (AI-26)
//   POST /crm/api/v1/notifications/external/ai-agent-notice   n8n's relay of an AI agent event (AI-31)
//   POST /crm/api/v1/notifications/external/ai-lead-notice   n8n's relay of a public form lead or its SLA reminder (AI-14)
//   POST /crm/api/v1/notifications/external/ai-cs-notice   n8n's relay of a CS chat handoff or a slow chat (AI-11)
//   GET|POST /crm/api/v1/whatsapp/opt-outs   the WhatsApp STOP list the AI web pulls and pushes (HD-12/13): an empty list, items accepted
//   GET  /dashboard/api/v1/ai/read/scope|money|stock|gallons|customers|targets|hr|visits   the read API: made-up numbers
//                                       derived from the date (money has P-04; targets T-01..T-04, T-03 = P-04, T-04 = C-01); a depot-bound person sees one depot
//   GET  /dashboard/api/v1/dashboard/pending-approvals   the queues a person decides
//   GET  /depot/api/v1/ai/crm/legacy-applications , /auth/api/v1/ai/crm/pic-candidates   fake applicants and PIC candidates (HD-21)
//   GET  /depot/api/v1/ai/team/access   the Tim AI screen's access read (AI-29)
//   GET  /depot/api/v1/ai/cs/access    the CS inbox's access read (AI-11)
//   GET  /depot/api/v1/depots          the public depot list the WhatsApp menu answers opening hours from (AI-10)
//   POST /order/api/v1/machine/orders/by-phone   n8n's order-status lookup for the WhatsApp menu (HD-18)
//   POST /order/api/v1/machine/orders/wa[/catalog|/quote|/cancel]   WhatsApp ordering (HD-3): one made-up product
//   POST /_graph/{version}/{phoneNumberId}/messages   a fake Meta Graph: answers a made-up wamid, keeps no text (AI-10)
//   GET  /depot/api/v1/ai/crm/access , POST|GET /depot/api/v1/ai/drafts/depots/from-crm[/:prospectId]
//                                       the CRM calon mitra's access read and depot draft (HD-21a)
//   POST /alert                         the AI web's alarm webhook
//   GET  /health                        for the container's health check
//   GET  /_mock/ , /_mock/calls         what arrived; kill switch, signed event, reset
//
// The shapes follow contracts/ai-v1/*.openapi.json in this repository; the contract test
// (scripts/aiweb-staging-mock.test.mjs) holds them together, patterns included.
//
// Env (all optional unless said):
//   MOCK_PORT              9911
//   MOCK_AI_WEB_URL        the AI web's origin: the only return address a code is issued for
//                          (auth-service's AI_WEB_RETURN_URL is that plus /masuk/callback)
//   MOCK_SIGNING_KEY       EC P-256 private key, PKCS8 DER, base64. Made at start when absent,
//                          then sessions end with the process.
//   MOCK_MACHINE_ID, MOCK_MACHINE_SECRET   n8n's machine account (without them none is accepted)
//   MOCK_HD_EVENT_SECRET   signs the events the /_mock/ button sends to the AI web
//   MOCK_INGRESS_URL       where it sends them (http://aiweb:3000/api/ingress/hd)
//   MOCK_WA2_APP_SECRET    signs the WhatsApp message the /_mock/ button sends (blank = the button is off)
//   MOCK_WA2_INGRESS_URL   where it sends it (http://aiweb:3000/api/ingress/wa)
//
// Not production: the authenticator code is the fixed 123456, the recovery code STAGE-ABCDE, and
// every state (codes, counters, calls) lives in memory and ends with the process.
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as signBytes,
  timingSafeEqual,
  verify as verifySignature,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

export const TOTP_CODE = '123456';
export const RECOVERY_CODE = 'STAGE-ABCDE';
const CODE_TTL_MS = 60_000;
const KEPT_TTL_MS = 60_000;
const TOKEN_TTL_S = 900;
const TICKET_TTL_S = 43_200;
const LOCK_AFTER = 5;
const LOCK_S = 300;
const MAX_BODY = 64 * 1024;
// Memory stays flat however long it runs: logs keep the newest entries, maps their newest keys.
const MAX_LOG = 200;
const MAX_KEYS = 10_000;
const MAX_CODES = 1_000;

/** hydromart's delivery signature (events.openapi.json): sha256= and the HMAC of "<ts>.<raw body>". */
export const signEvent = (secret, timestamp, raw) =>
  'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex');
function keep(list, entry) {
  list.push(entry);
  if (list.length > MAX_LOG) list.splice(0, list.length - MAX_LOG);
}
function setBounded(map, key, value, max = MAX_KEYS) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

// Copied from the contracts (the test compares them with the files, so they cannot drift).
export const PATTERNS = {
  code: '^[A-Za-z0-9_-]{43}$',
  codeVerifier: '^[A-Za-z0-9._~-]{43,128}$',
  totp: '^\\d{6}$',
  recoveryCode: '^[A-Za-z2-7]{5}-?[A-Za-z2-7]{5}$',
  eventId: '^franchise\\.application_submitted:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
  place: "^(?=.*\\p{L})(?!.*\\.[\\p{L}\\p{M}]{2})[\\p{L}\\p{M} .,'’()-]+$",
};
const RX = {
  code: new RegExp(PATTERNS.code),
  verifier: new RegExp(PATTERNS.codeVerifier),
  totp: new RegExp(PATTERNS.totp),
  recovery: new RegExp(PATTERNS.recoveryCode),
  eventId: new RegExp(PATTERNS.eventId),
  place: new RegExp(PATTERNS.place, 'u'),
  accessEventId: /^ai-access-request:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  random43:/^[A-Za-z0-9_-]{43}$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
};

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (text) => createHash('sha256').update(text).digest();
function same(a, b) {
  const x = sha256(String(a));
  const y = sha256(String(b));
  return timingSafeEqual(x, y);
}
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ---------------------------------------------------------------------------- read API numbers
// Made up and deterministic: a depot's value on a day is its base, times a weekday factor, times
// 1 + trend * a wave of the week number (period 5). Yesterday and the four same weekdays before it
// are five consecutive weeks, so they meet five different wave values and yesterday is never exactly
// "usual": a depot with a positive trend and one with a negative trend land on opposite sides.
const DAY_MS = 86_400_000;
const WEEKDAY = [0.9, 0.95, 1, 1.05, 1.2, 1.4, 1.1]; // Monday first
const WAVE = [0, 3, -2, 1, -1];
const dayNo = (iso) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);
const isoOf = (n) => new Date(n * DAY_MS).toISOString().slice(0, 10);
const validDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && isoOf(dayNo(s)) === s;
const dayValue = (depot, metric, n) =>
  // HD-AK1: P-04 (all orders but cancelled) is a tenth above P-07 (delivered ones); no fixture base of its own.
  Math.round((metric === 'P-04' ? depot.base['P-07'] * 1.1 : depot.base[metric]) * WEEKDAY[(n + 3) % 7] * (1 + depot.trend * WAVE[Math.floor(n / 7) % 5]));
/** First and last day number of the whole calendar period (WIB dates, so plain calendar maths). */
function bounds(unit, date) {
  const n = dayNo(date);
  const d = new Date(n * DAY_MS);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  if (unit === 'day') return [n, n];
  if (unit === 'week') return [n - ((n + 3) % 7), n - ((n + 3) % 7) + 6];
  if (unit === 'month') return [Date.UTC(y, m, 1) / DAY_MS, Date.UTC(y, m + 1, 0) / DAY_MS];
  return [Date.UTC(y, 0, 1) / DAY_MS, Date.UTC(y, 11, 31) / DAY_MS];
}
// What each read route serves: metric -> unit, as the contract's x-metrics names it.
const READ = {
  money: {
    'P-01': 'Rp', 'P-04': 'pesanan', 'P-07': 'pesanan', 'P-08': 'pesanan, Rp', 'P-02': 'Rp', 'P-03': 'Rp', 'U-01': 'Rp', 'U-02': 'Rp, transaksi', 'U-04': 'Rp', 'U-05': 'Rp',
    'L-06': 'Rp', 'L-07': 'Rp', 'L-08': 'persen', 'L-09': 'Rp', 'D-01': 'depot-hari', 'P-13': 'pesanan, Rp',
  },
  // HD-AK2: stock now (S-01 per item with split=depot, S-07 cover days), lab tests (Q-01), the quality hold (Q-02) and the permits (Q-03).
  stock: { 'S-01': 'unit, baris', 'S-07': 'hari', 'Q-01': 'depot x jenis uji', 'Q-02': 'depot', 'Q-03': 'depot x izin' },
  hr: { 'H-01': 'orang', 'H-02': 'hari', 'H-07': 'persen' },
  visits: { 'V-01': 'kunjungan', 'V-02': 'hari', 'V-03': 'tindak lanjut', 'V-04': 'temuan' },
  gallons: { 'G-01': 'galon' },
  customers: { 'C-01': 'orang', 'C-11': 'orang, galon per minggu' },
  targets: { 'T-01': 'Rp', 'T-02': 'galon', 'T-03': 'pesanan', 'T-04': 'orang' },
};
// A target metric and the metric that measures it, as the real route does (T-03 is P-04, T-04 is C-01).
const TARGET_BASE = { 'T-01': 'P-01', 'T-02': 'G-01', 'T-03': 'P-04', 'T-04': 'C-01' };
const READ_UNITS = new Set(['day', 'week', 'month', 'year']);
// AI-21: the metrics a mock answer builds itself (see extraRoute), and the ones that may be split by depot.
const EXTRA = new Set(
  Object.keys(READ.hr).map((m) => `hr:${m}`).concat(
    Object.keys(READ.visits).map((m) => `visits:${m}`),
    ['P-02', 'P-03', 'P-08', 'U-01', 'U-02', 'U-04', 'U-05', 'L-06', 'L-07', 'L-08', 'L-09', 'D-01', 'P-13'].map((m) => `money:${m}`),
    Object.keys(READ.stock).map((m) => `stock:${m}`),
  ),
);
// S-01 takes split=depot too (per-item rows); S-07 and Q-01 to Q-03 are per depot already.
const SPLITTABLE = new Set(['S-01', 'P-08', 'L-07', 'U-02', 'U-04', 'U-05', 'V-01', 'V-02', 'V-03', 'V-04']);
// HD-AK1: bucket=day (one entry per day of from..to, at most 62) and untilTime (an order cut at a WIB clock time).
const BUCKET = new Set(['P-01', 'P-04', 'P-07', 'G-01', 'U-04', 'U-05', 'C-01']);
const UNTIL_TIME = new Set(['P-01', 'P-04']);
const MAX_SERIES_DAYS = 62;
const MAX_C01_DAYS = 7;
const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;
// The role x data group matrix, as far as the mock goes: visits are for the people who run depots and above.
const VISIT_ROLES = new Set(['MACHINE', 'KEPALA_DEPOT', 'ASSISTANT_SUPERVISOR', 'SUPERVISOR', 'MANAGER', 'HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN']);
const ACCESS_GROUPS = ['scope', 'money', 'stock', 'loyalty', 'franchise', 'hr', 'customers', 'delivery', 'gallons', 'visits'];
const ACCESS_KEYS = new Set(['eventId', 'requesterAccountId', 'legalEntityIds', 'group']);
// AI-31: the only metrics a machine token with aiReadAgent may read (AI_AGENT_METRICS in dashboard-service).
const AGENT_METRICS = new Set(['P-01', 'U-02', 'U-04', 'U-05', 'S-01', 'Q-01', 'Q-02', 'Q-03', 'V-02', 'V-03', 'H-02']);
const AGENT_GROUPS = new Set(['money', 'stock', 'hr', 'visits']);
const MACHINE_SCOPES = [
  'franchiseApplicationNotify', 'morningSummaryNotify', 'aiAccessRequestNotify', 'customerReminderNotify', 'maintenanceDueNotify',
  'salesReportNotify', 'aiLeadNotify', 'aiAgentNotify', 'aiCsNotify', 'orderStatusByPhone', 'complianceDueNotify', 'qualityHoldNotify', 'waOptOutSync', 'partnerBillRemind',
  'orderViaWhatsApp', 'aiReadAgent',
];
export const AGENT_NOTICE_KINDS = ['FLAG', 'CAP_REACHED', 'STOPPED', 'STOPPED_ALL', 'CONTENT_READY', 'AD_READY'];
export const LEAD_NOTICE_KINDS = ['NEW', 'REMIND', 'ESCALATE'];
export const CS_NOTICE_KINDS = ['NEW', 'REMIND', 'ESCALATE'];
export const REMINDER_KINDS = ['SUBSCRIPTION_TOMORROW', 'POINTS_EXPIRING', 'UNPAID_ORDER'];
const ACCESS_PER_REQUESTER = 3;
const ACCESS_PER_HOUR = 30;
const HOUR_MS = 3_600_000;

// HD-AK2: the lab rule of depot-service (LAB_TEST_EVERY_DAYS) and the day arithmetic of the stock answers.
const LAB_EVERY_DAYS = { FISIK_MIKRO: 30, ECOLI: 90, KIMIA: 180 };
// The reminder clock never starts before this day (a depot added earlier, or never tested, counts from it).
const LAB_CLOCK_STARTS_ON = '2026-11-27';
const LAB_KINDS = ['FISIK_MIKRO', 'ECOLI', 'KIMIA', 'LENGKAP'];
const STOCK_ITEMS = ['TUTUP', 'SEGEL', 'GALON'];
const COVER_WINDOW_DAYS = 14;
const r1 = (n) => Math.round(n * 10) / 10;
// Orders by hour of the day (sums to 1): a morning and an evening peak, nothing at night.
const HOUR_SHARE = [0, 0, 0, 0, 0, 0.02, 0.06, 0.1, 0.1, 0.07, 0.05, 0.05, 0.06, 0.05, 0.04, 0.05, 0.08, 0.1, 0.09, 0.05, 0.02, 0.01, 0, 0];

function loadFixtures(path) {
  const f = JSON.parse(readFileSync(path, 'utf8'));
  // P-04 (orders not cancelled or void) is a little above P-07 (orders delivered), so it is derived, not stored.
  for (const d of f.depots) d.base['P-04'] = Math.round(d.base['P-07'] * 1.08);
  return { users: f.users, depots: f.depots, totpRoles: new Set(f.totpRoles) };
}

export function createMock({ env = process.env, now = () => Date.now(), fixturesPath } = {}) {
  const fixtures = loadFixtures(fixturesPath ?? fileURLToPath(new URL('./fixtures.json', import.meta.url)));
  const aiWeb = new URL(env.MOCK_AI_WEB_URL || 'http://localhost:3000').origin;
  const returnUrl = `${aiWeb}/masuk/callback`;
  const secure = aiWeb.startsWith('https:');
  const ingressUrl = env.MOCK_INGRESS_URL || 'http://aiweb:3000/api/ingress/hd';
  const waIngressUrl = env.MOCK_WA2_INGRESS_URL || 'http://aiweb:3000/api/ingress/wa';

  const privateKey = env.MOCK_SIGNING_KEY
    ? createPrivateKey({ key: Buffer.from(env.MOCK_SIGNING_KEY, 'base64'), format: 'der', type: 'pkcs8' })
    : generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  const publicKey = createPublicKey(privateKey);
  const jwk = publicKey.export({ format: 'jwk' });
  // RFC 7638 thumbprint: the same key always gets the same kid.
  const kid = b64u(sha256(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })));
  const publicJwk = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, kid, use: 'sig', alg: 'ES256' };
  // The second-factor ticket's MAC key: derived from the signing key, never stored.
  const ticketKey = createHmac('sha256', 'mock-ticket').update(privateKey.export({ format: 'der', type: 'pkcs8' })).digest();

  const state = {
    killed: false,
    codes: new Map(), // code -> { challenge, user, exp, kept }
    fails: new Map(), // user id -> { n, lockedUntil }
    notified: new Map(), // lower-case eventId -> notification id
    accessAsks: new Map(), // lower-case ai-access-requested eventId -> { requester, at }
    crmDrafts: new Map(), // lower-case prospectId -> the depot draft (HD-21a)
    waQuotes: new Map(), // quoteId -> orderNumber (HD-3: one summary, one order)
    waOrders: new Map(), // orderNumber -> { digits, method, total, status }
    calls: fresh(),
    lastEvent: null,
    lastWa: null,
  };
  function fresh() {
    return { tokens: 0, refusedTokens: 0, handoffs: 0, notifications: [], refusedNotifications: 0, alerts: [], graphSends: 0 };
  }

  function jwt(claims, ttl = TOKEN_TTL_S) {
    const t = Math.floor(now() / 1000);
    const head = b64u(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid }));
    const body = b64u(JSON.stringify({ iss: 'hydromart-auth', nbf: t, iat: t, exp: t + ttl, ...claims }));
    const sig = signBytes('sha256', Buffer.from(`${head}.${body}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    return `${head}.${body}.${b64u(sig)}`;
  }
  function readJwt(token) {
    const parts = String(token).split('.');
    if (parts.length !== 3) return null;
    try {
      const sig = Buffer.from(parts[2], 'base64url');
      const ok = sig.length === 64 &&
        verifySignature('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, sig);
      return ok ? JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) : null;
    } catch {
      return null;
    }
  }
  const ticketMac = (userId, exp) => b64u(createHmac('sha256', ticketKey).update(`${userId}.${exp}`).digest());
  function makeTicket(userId) {
    const exp = Math.floor(now() / 1000) + TICKET_TTL_S;
    return `${exp}.${ticketMac(userId, exp)}`;
  }
  function ticketOk(userId, ticket) {
    if (typeof ticket !== 'string' || ticket.length > 100) return false;
    const m = /^([0-9]+)[.]([A-Za-z0-9_-]+)$/.exec(ticket);
    if (!m || Number(m[1]) * 1000 <= now()) return false;
    return same(m[2], ticketMac(userId, m[1]));
  }

  const errorBody = (statusCode, code, message, details) => ({ statusCode, code, message, ...(details ? { details } : {}) });

  function issueCode(user, challenge) {
    const code = randomBytes(32).toString('base64url');
    for (const [c, v] of state.codes) if (v.exp < now()) state.codes.delete(c);
    setBounded(state.codes, code, { challenge, user, exp: now() + CODE_TTL_MS, kept: false }, MAX_CODES);
    return code;
  }

  // ------------------------------------------------------------------ handoff/token
  function handoff(body) {
    state.calls.handoffs += 1;
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const { code, codeVerifier, totp, recoveryCode, secondFactorTicket } = b;
    const bad =
      typeof code !== 'string' || !RX.code.test(code) ||
      typeof codeVerifier !== 'string' || !RX.verifier.test(codeVerifier) ||
      (totp !== undefined && (typeof totp !== 'string' || !RX.totp.test(totp))) ||
      (recoveryCode !== undefined && (typeof recoveryCode !== 'string' || !RX.recovery.test(recoveryCode))) ||
      (secondFactorTicket !== undefined && (typeof secondFactorTicket !== 'string' || secondFactorTicket.length > 100));
    if (bad) return [400, errorBody(400, 'VALIDATION_ERROR', 'The request body is not what the contract asks for')];
    if (state.killed) return [503, errorBody(503, 'AUTH_EXTERNAL_TOKENS_OFF', 'AI web tokens are switched off')];

    const entry = state.codes.get(code);
    const invalid = [401, errorBody(401, 'AUTH_HANDOFF_INVALID', 'Unknown, used or expired code, or the wrong verifier')];
    if (!entry || entry.exp <= now()) {
      state.codes.delete(code);
      return invalid;
    }
    const challenge = createHash('sha256').update(codeVerifier).digest('base64url');
    if (!same(challenge, entry.challenge)) {
      state.codes.delete(code); // spent, right verifier or wrong
      return invalid;
    }
    const user = entry.user;
    if (user.role === 'CUSTOMER') {
      state.codes.delete(code);
      return [403, errorBody(403, 'AUTH_HANDOFF_STAFF_ONLY', 'The AI web is for staff')];
    }
    if (user.suspended) {
      state.codes.delete(code);
      return [403, errorBody(403, 'AUTH_ACCOUNT_SUSPENDED', 'This account is suspended')];
    }
    let ticket = null;
    if (fixtures.totpRoles.has(user.role)) {
      if (user.enrolmentRequired) {
        state.codes.delete(code);
        return [403, errorBody(403, 'AUTH_TOTP_ENROLMENT_REQUIRED', 'Set up an authenticator first')];
      }
      const fail = state.fails.get(user.id) ?? { n: 0, lockedUntil: 0 };
      if (fail.lockedUntil > now()) {
        state.codes.delete(code);
        return [429, errorBody(429, 'AUTH_TOTP_LOCKED', 'Too many wrong codes', { retryAfterSeconds: Math.ceil((fail.lockedUntil - now()) / 1000) })];
      }
      if (!ticketOk(user.id, secondFactorTicket)) {
        if (totp === undefined && recoveryCode === undefined) {
          if (!entry.kept) {
            entry.kept = true;
            entry.exp = now() + KEPT_TTL_MS; // once, for 60 more seconds
          }
          return [401, errorBody(401, 'AUTH_TOTP_REQUIRED', 'The second factor is missing')];
        }
        state.codes.delete(code);
        if (totp === TOTP_CODE || recoveryCode === RECOVERY_CODE) {
          state.fails.delete(user.id);
          ticket = makeTicket(user.id);
        } else {
          fail.n += 1;
          if (fail.n >= LOCK_AFTER) {
            fail.n = 0;
            fail.lockedUntil = now() + LOCK_S * 1000;
          }
          setBounded(state.fails, user.id, fail);
          return [422, errorBody(422, 'AUTH_TOTP_INVALID', 'Wrong or used authenticator code')];
        }
      }
    }
    state.codes.delete(code);
    const token = jwt({ aud: 'hydromart-ai', sub: user.id, role: user.role, depotId: user.depotId ?? null });
    return [200, {
      tokenType: 'Bearer',
      accessToken: token,
      expiresIn: TOKEN_TTL_S,
      ...(ticket ? { secondFactorTicket: ticket, secondFactorTicketExpiresIn: TICKET_TTL_S } : {}),
    }];
  }

  // ----------------------------------------------------------------- machine + notification
  function machineToken(body) {
    if (state.killed) return [503, errorBody(503, 'AUTH_EXTERNAL_TOKENS_OFF', 'Switched off')];
    const ok =
      env.MOCK_MACHINE_ID && env.MOCK_MACHINE_SECRET &&
      typeof body?.accountId === 'string' && typeof body?.secret === 'string' &&
      same(body.accountId, env.MOCK_MACHINE_ID) && same(body.secret, env.MOCK_MACHINE_SECRET);
    if (!ok) {
      state.calls.refusedTokens += 1;
      return [401, { message: 'Unknown account, wrong secret, or a secret past its day' }];
    }
    state.calls.tokens += 1;
    return [200, {
      tokenType: 'Bearer',
      accessToken: jwt({ aud: 'hydromart-machine', sub: env.MOCK_MACHINE_ID, scopes: MACHINE_SCOPES }),
      expiresIn: TOKEN_TTL_S,
    }];
  }

  function machineAllowed(req, scope) {
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    const claims = auth ? readJwt(auth[1]) : null;
    const t = now() / 1000;
    if (!claims || claims.aud !== 'hydromart-machine' || !(claims.exp > t) ||
      !Array.isArray(claims.scopes) || !claims.scopes.includes(scope)) {
      state.calls.refusedNotifications += 1;
      return false;
    }
    return true;
  }
  const refusedToken = () => [401, errorBody(401, 'UNAUTHORIZED', 'Invalid or expired access token.')];

  // AI-9's 07.00 WIB summary: the body is exactly today's eventId + date (Asia/Jakarta). The answer is
  // the real route's shape with every count zero: staging has no people to notify.
  function morningSummary(req, body) {
    if (!machineAllowed(req, 'morningSummaryNotify')) return refusedToken();
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(now());
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    if (Object.keys(b).sort().join(',') !== 'date,eventId' || b.date !== today || b.eventId !== `morning-summary:${today}`) {
      return [400, errorBody(400, 'VALIDATION_ERROR', ['The notification is not what the contract asks for'])];
    }
    keep(state.calls.notifications, {
      workflow: String(req.headers['x-workflow'] ?? '').slice(0, 120) || null,
      eventId: b.eventId, city: null, province: null,
    });
    return [200, { date: today, recipients: 0, notified: 0, nothingWaiting: 0, whatsapp: 'pending' }];
  }

  // HD-18's customer reminders and HD-15's maintenance sweep: n8n only says "now", with today's
  // Jakarta date (and, for reminders, the kind). The answers are the real routes' shapes with every
  // count zero: staging has no customers and no depots to remind.
  function trigger(req, body, scope, keys, answer) {
    if (!machineAllowed(req, scope)) return refusedToken();
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    if (Object.keys(b).sort().join(',') !== keys || b.date !== todayWib() ||
      (b.kind !== undefined && !REMINDER_KINDS.includes(b.kind))) {
      return [400, errorBody(400, 'VALIDATION_ERROR', ['The trigger is not what the contract asks for'])];
    }
    keep(state.calls.notifications, {
      workflow: String(req.headers['x-workflow'] ?? '').slice(0, 120) || null,
      eventId: [scope, b.kind, b.date].filter(Boolean).join(':'), city: null, province: null,
    });
    return [200, { ...b, ...answer, whatsapp: 'pending' }];
  }
  const customerReminders = (req, body) =>
    trigger(req, body, 'customerReminderNotify', 'date,kind', { candidates: 0, truncated: false, notified: 0, skipped: 0 });
  const maintenanceDue = (req, body) =>
    trigger(req, body, 'maintenanceDueNotify', 'date', { depots: 0, items: 0, notified: 0, remindLater: 0 });

  const complianceDue = (req, body) =>
    trigger(req, body, 'complianceDueNotify', 'date', { depots: 0, items: 0, notified: 0, remindLater: 0 });

  // HD-14's relay of depot.quality_hold_changed (QualityHoldTrigger). The mock keeps no hold state, so a
  // well-formed event is "stale" (the depot is not on hold here): 200, nobody told, do not retry.
  function qualityHold(req, body) {
    if (!machineAllowed(req, 'qualityHoldNotify')) return refusedToken();
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const valid =
      Object.keys(b).sort().join(',') === 'changedAt,holdDepotId,status' &&
      typeof b.holdDepotId === 'string' && RX.uuid.test(b.holdDepotId) &&
      ['ACTIVE', 'ENDED'].includes(b.status) &&
      typeof b.changedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(b.changedAt) && !Number.isNaN(Date.parse(b.changedAt));
    if (!valid) return [400, errorBody(400, 'VALIDATION_ERROR', ['The notification is not what the contract asks for'])];
    keep(state.calls.notifications, {
      workflow: String(req.headers['x-workflow'] ?? '').slice(0, 120) || null,
      eventId: `quality-hold:${b.holdDepotId}:${b.status}:${b.changedAt}`, city: null, province: null,
    });
    return [200, { notified: 0, stale: true }];
  }

  // AI-26's Monday trigger: ids only. eventId is sales-weekly:<weekStart>; weekStart a real Monday that is
  // 7 to 13 days back (the week that just ended, accepted until its own Sunday), as the real weekRefusal.
  // Staging has no staff to notify: the real shape with every count zero (an id is "unknown": no legal
  // entity is modelled here).
  function salesWeeklyReady(req, body) {
    if (!machineAllowed(req, 'salesReportNotify')) return refusedToken();
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const ids = b.legalEntityIds;
    const valid =
      Object.keys(b).sort().join(',') === 'eventId,legalEntityIds,weekStart' &&
      typeof b.weekStart === 'string' && validDay(b.weekStart) && b.eventId === `sales-weekly:${b.weekStart}` &&
      Array.isArray(ids) && ids.length >= 1 && ids.length <= 50 &&
      ids.every((i) => typeof i === 'string' && RX.uuid.test(i)) &&
      new Set(ids.map((i) => i.toLowerCase())).size === ids.length;
    if (!valid) return [400, errorBody(400, 'VALIDATION_ERROR', ['The trigger is not what the contract asks for'])];
    const since = dayNo(todayWib()) - dayNo(b.weekStart);
    if (((dayNo(b.weekStart) % 7) + 7) % 7 !== 4) return [400, errorBody(400, 'BAD_REQUEST', 'weekStart must be a Monday')];
    if (since < 7 || since > 13) return [400, errorBody(400, 'BAD_REQUEST', 'weekStart must be the week that just ended (Asia/Jakarta)')];
    keep(state.calls.notifications, {
      workflow: String(req.headers['x-workflow'] ?? '').slice(0, 120) || null,
      eventId: b.eventId, city: null, province: null,
    });
    return [200, { weekStart: b.weekStart, legalEntities: 0, unknownEntities: ids.length, inactiveEntities: 0, recipients: 0, notified: 0, whatsapp: 'pending' }];
  }

  // AI-31's relay of an agent event: ids and a kind only (AiAgentNoticeTrigger). Nobody to tell in staging.
  function aiAgentNotice(req, body) {
    if (!machineAllowed(req, 'aiAgentNotify')) return refusedToken();
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const valid =
      Object.keys(b).every((k) => ['eventId', 'agentId', 'agentName', 'kind', 'bossRole'].includes(k)) &&
      typeof b.eventId === 'string' && /^[A-Za-z0-9:._-]{1,120}$/.test(b.eventId) &&
      typeof b.agentId === 'string' && /^[a-z][a-z0-9-]{1,39}$/.test(b.agentId) &&
      typeof b.agentName === 'string' && b.agentName.length >= 1 && b.agentName.length <= 40 && /^[\p{L}\p{N} ]+$/u.test(b.agentName) &&
      AGENT_NOTICE_KINDS.includes(b.kind) &&
      (b.bossRole === undefined || (typeof b.bossRole === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(b.bossRole)));
    if (!valid) return [400, errorBody(400, 'VALIDATION_ERROR', ['The notification is not what the contract asks for'])];
    keep(state.calls.notifications, {
      workflow: String(req.headers['x-workflow'] ?? '').slice(0, 120) || null,
      eventId: b.eventId, city: null, province: null,
    });
    return [200, { recipients: 0, notified: 0, whatsapp: 'pending' }];
  }

  // HD-12/13: number 1's STOP list. Staging has no customers, so the pull is an empty page and the push is
  // checked against the contract and counted; the scope is the AI web machine account's `waOptOutSync`.
  function waOptOuts(req, url, body) {
    if (!machineAllowed(req, 'waOptOutSync')) return refusedToken();
    if (req.method === 'GET') {
      const after = url.searchParams.get('after') ?? '0';
      const limit = url.searchParams.get('limit') ?? '500';
      if (!/^[0-9]{1,15}$/.test(after) || !/^[0-9]{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 500) {
        return [400, errorBody(400, 'VALIDATION_ERROR', ['after and limit must be whole numbers'])];
      }
      return [200, { items: [], nextAfter: Number(after) }];
    }
    const items = body && typeof body === 'object' && Array.isArray(body.items) ? body.items : null;
    const valid =
      items !== null && items.length >= 1 && items.length <= 200 &&
      items.every((i) => i && typeof i === 'object' &&
        Object.keys(i).every((k) => ['eventId', 'phone', 'purpose', 'granted', 'recordedAt'].includes(k)) &&
        typeof i.eventId === 'string' && i.eventId.length >= 1 && i.eventId.length <= 80 &&
        typeof i.phone === 'string' && i.phone.length <= 32 && i.purpose === 'MARKETING' &&
        typeof i.granted === 'boolean' && typeof i.recordedAt === 'string' && !Number.isNaN(Date.parse(i.recordedAt)));
    if (!valid) return [400, errorBody(400, 'VALIDATION_ERROR', ['The items are not what the contract asks for'])];
    return [200, { accepted: items.length, duplicates: 0 }];
  }

  // AI-14's relay of a public form lead (AiLeadNoticeTrigger): ids and place names. Nobody to tell in staging.
  function aiLeadNotice(req, body) {
    if (!machineAllowed(req, 'aiLeadNotify')) return refusedToken();
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const place = (v) => typeof v === 'string' && v.length >= 1 && v.length <= 80 && /^(?=.*\p{L})(?!.*\.[\p{L}\p{M}]{2})[\p{L}\p{M} .,'’()-]+$/u.test(v);
    const valid =
      Object.keys(b).every((k) => ['eventId', 'kind', 'prospectId', 'legalEntityId', 'city', 'province', 'picAccountId'].includes(k)) &&
      LEAD_NOTICE_KINDS.includes(b.kind) &&
      typeof b.prospectId === 'string' && RX.uuid.test(b.prospectId) &&
      typeof b.legalEntityId === 'string' && RX.uuid.test(b.legalEntityId) &&
      (b.picAccountId === undefined || (typeof b.picAccountId === 'string' && RX.uuid.test(b.picAccountId))) &&
      place(b.city) && place(b.province) &&
      b.eventId === (b.kind === 'NEW' ? `ai-lead:${b.prospectId.toLowerCase()}` : `ai-lead-overdue:${b.prospectId.toLowerCase()}:${b.kind}`);
    if (!valid) return [400, errorBody(400, 'VALIDATION_ERROR', ['The notification is not what the contract asks for'])];
    keep(state.calls.notifications, {
      workflow: String(req.headers['x-workflow'] ?? '').slice(0, 120) || null,
      eventId: b.eventId, city: b.city, province: b.province,
    });
    return [200, { skipped: false, recipients: 0, notified: 0, whatsapp: 'pending' }];
  }

  // AI-11's relay of a CS chat (AiCsNoticeTrigger): a conversation id and a kind, never a customer's data. Nobody to tell in staging.
  function aiCsNotice(req, body) {
    if (!machineAllowed(req, 'aiCsNotify')) return refusedToken();
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const valid =
      Object.keys(b).every((k) => ['eventId', 'kind', 'conversationId'].includes(k)) &&
      CS_NOTICE_KINDS.includes(b.kind) &&
      typeof b.conversationId === 'string' && RX.uuid.test(b.conversationId) &&
      typeof b.eventId === 'string' &&
      new RegExp(`^${b.kind === 'NEW' ? `ai-cs:${b.conversationId.toLowerCase()}` : `ai-cs-overdue:${b.conversationId.toLowerCase()}:${b.kind}`}(:[0-9]{1,6})?$`).test(b.eventId);
    if (!valid) return [400, errorBody(400, 'VALIDATION_ERROR', ['The notification is not what the contract asks for'])];
    keep(state.calls.notifications, {
      workflow: String(req.headers['x-workflow'] ?? '').slice(0, 120) || null,
      eventId: b.eventId, city: null, province: null,
    });
    return [200, { recipients: 0, notified: 0, whatsapp: 'pending' }];
  }

  // HD-18's order status for the WhatsApp menu (OrdersByPhoneRequest): 0800000000 has no orders, 0800000503 is the
  // "cannot answer" case, any other number gets one made-up order. No address, name or courier, as the contract says.
  function ordersByPhone(req, body) {
    if (!machineAllowed(req, 'orderStatusByPhone')) return refusedToken();
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    if (Object.keys(b).some((k) => k !== 'msisdn') || typeof b.msisdn !== 'string' || b.msisdn.length < 1 || b.msisdn.length > 32) {
      return [400, errorBody(400, 'VALIDATION_ERROR', ['The request is not what the contract asks for'])];
    }
    const digits = b.msisdn.replace(/\D/g, '');
    if (digits.endsWith('800000000')) return [200, { orders: [] }];
    if (digits.endsWith('800000503')) return [503, errorBody(503, 'SERVICE_UNAVAILABLE', 'The order lookup cannot answer now')];
    return [200, { orders: [{
      orderNumber: 'HM-20261128-000001', createdAt: '2026-11-28 09:41', items: [{ name: 'Galon isi ulang 19 L', quantity: 2 }], total: 24000,
      paymentStatus: 'PENDING', paymentMethod: 'CASH', status: 'ON_DELIVERY', depot: 'Depot Contoh Satu', deliveryWindow: '10.00 - 12.00', scheduledFor: '2026-11-28 10:00',
      waPaymentMethod: null,
    }] }];
  }

  // WhatsApp ordering (HD-3, contracts/ai-v1/orders.openapi.json Wa*): one made-up depot and product, delivered ASAP.
  // Numbers ending 800000503 answer 503, 800000403 ACCOUNT_BLOCKED, 800000000 NO_PREVIOUS_ORDER on REPEAT. A quoteId
  // places once (a replay answers the stored order) and a placed order cancels once; nothing personal is kept.
  const WA_PRODUCT = { productId: '00000000-0000-4000-8000-0000000000a1', name: 'Galon isi ulang 19 L', unitPrice: 12000 };
  const WA_FEE = 5000;
  const WA_CONSENT = 'Dengan menekan tombol bayar, kamu setuju dengan Syarat dan Kebijakan Privasi, dan setuju Hydromart (PT Contoh) mengirim pemberitahuan pesanan ke nomor WhatsApp ini: pesanan dikonfirmasi, kurir berangkat dan tiba, pembayaran, dan pengingat langganan. Balas STOP kapan saja untuk berhenti.';
  const waObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  const waOnly = (o, keys) => Object.keys(o).every((k) => keys.includes(k));
  const waStr = (v, min, max) => typeof v === 'string' && v.length >= min && v.length <= max;
  function waCustomerOk(c, keys = ['msisdn', 'name', 'location', 'address', 'landmark']) {
    // An Indonesian mobile in any common spelling, as hydromart validates it (else 400).
    if (!waObj(c) || !waOnly(c, keys) || !waStr(c.msisdn, 1, 32) || !/^(\+?62|0)8\d{7,11}$/.test(c.msisdn)) return false;
    if (c.name !== undefined && !waStr(c.name, 0, 100)) return false;
    if (c.address !== undefined && !waStr(c.address, 10, 200)) return false;
    if (c.landmark !== undefined && !waStr(c.landmark, 0, 200)) return false;
    if (c.location !== undefined) {
      const l = c.location;
      if (!waObj(l) || !waOnly(l, ['lat', 'lng']) || typeof l.lat !== 'number' || typeof l.lng !== 'number') return false;
      if (Math.abs(l.lat) > 90 || Math.abs(l.lng) > 180) return false;
    }
    return true;
  }
  const badWa = () => [400, errorBody(400, 'VALIDATION_ERROR', ['The request is not what the contract asks for'])];
  const waDigits = (b) => b.customer.msisdn.replace(/\D/g, '');
  function waGate(req, b) {
    if (!machineAllowed(req, 'orderViaWhatsApp')) return refusedToken();
    if (waDigits(b).endsWith('800000503')) return [503, errorBody(503, 'SERVICE_UNAVAILABLE', 'The order service cannot answer now')];
    if (waDigits(b).endsWith('800000403')) return [200, { kind: 'ACCOUNT_BLOCKED' }];
    return null;
  }
  function waQuoteOf(b, kind = 'QUOTE') {
    if (b.mode === 'NEW' && !b.customer.location) return { kind: 'NEED_LOCATION' };
    if (b.mode === 'REPEAT' && waDigits(b).endsWith('800000000')) return { kind: 'NO_PREVIOUS_ORDER' };
    const quantity = b.mode === 'NEW' ? b.quantity : 2;
    const subtotal = WA_PRODUCT.unitPrice * quantity;
    const deliveryFee = WA_FEE * quantity;
    return {
      kind, depot: { name: 'Depot Contoh Satu' },
      items: [{ productId: WA_PRODUCT.productId, name: WA_PRODUCT.name, quantity, unitPrice: WA_PRODUCT.unitPrice, lineTotal: subtotal }],
      subtotal, deliveryFee, discount: 0, total: subtotal + deliveryFee, delivery: { kind: 'ASAP' }, expectedDelivery: 'ASAP',
      methods: ['CASH', 'QRIS'],
      address: b.mode === 'NEW' ? { line: b.customer.address ?? '', landmark: b.customer.landmark ?? null } : { line: 'Jl. Contoh No. 1', landmark: null },
      openOrders: { count: 0, latest: null }, consent: { text: WA_CONSENT, stopped: false },
    };
  }
  function waQuoteBodyOk(b, extra = []) {
    if (!waObj(b) || !waOnly(b, ['customer', 'mode', 'productId', 'quantity', ...extra]) || !waCustomerOk(b.customer)) return false;
    if (b.mode !== 'REPEAT' && b.mode !== 'NEW') return false;
    if (b.productId !== undefined && !RX.uuid.test(String(b.productId))) return false;
    if (b.quantity !== undefined && !(Number.isInteger(b.quantity) && b.quantity >= 1 && b.quantity <= 20)) return false;
    if (b.mode === 'NEW' && b.customer.location && (b.productId !== WA_PRODUCT.productId || b.quantity === undefined)) return false;
    return true;
  }
  function waCatalog(req, body) {
    if (!waObj(body) || !waOnly(body, ['customer']) || !waCustomerOk(body.customer)) return badWa();
    const gate = waGate(req, body);
    if (gate) return gate;
    if (!body.customer.location) return [200, { kind: 'NEED_LOCATION' }];
    return [200, { kind: 'CATALOG', depot: { name: 'Depot Contoh Satu' }, products: [WA_PRODUCT] }];
  }
  function waQuote(req, body) {
    if (!waQuoteBodyOk(body)) return badWa();
    return waGate(req, body) ?? [200, waQuoteOf(body)];
  }
  function waPlace(req, body) {
    const extra = ['quoteId', 'placeBy', 'method', 'expectedTotal', 'expectedDelivery'];
    if (!waQuoteBodyOk(body, extra) || !RX.uuid.test(String(body.quoteId)) || !['CASH', 'QRIS'].includes(body.method)) return badWa();
    if (!Number.isInteger(body.expectedTotal) || body.expectedTotal < 0 || !waStr(body.expectedDelivery, 1, 40)) return badWa();
    const placeBy = Date.parse(body.placeBy);
    if (typeof body.placeBy !== 'string' || Number.isNaN(placeBy) || placeBy > now() + 5 * 60_000) return badWa();
    const gate = waGate(req, body);
    if (gate) return gate;
    const placed = (orderNumber) => {
      const o = state.waOrders.get(orderNumber);
      return [200, { kind: 'PLACED', orderNumber, trackingToken: o.token, method: o.method, total: o.total, delivery: { kind: 'ASAP' }, expectedDelivery: 'ASAP', updates: 'RECORDED' }];
    };
    const known = state.waQuotes.get(body.quoteId.toLowerCase());
    // A pay button tapped again after its order was cancelled is never PLACED.
    if (known && state.waOrders.get(known).status === 'CANCELLED') return [200, { kind: 'ALREADY_CANCELLED', orderNumber: known }];
    if (known) return placed(known);
    if (now() > placeBy) return [200, { kind: 'EXPIRED' }];
    const quote = waQuoteOf(body);
    if (quote.kind !== 'QUOTE') return [200, quote];
    if (quote.total !== body.expectedTotal || quote.expectedDelivery !== body.expectedDelivery) return [200, { ...quote, kind: 'QUOTE_CHANGED' }];
    const orderNumber = `HM-MOCK-${String(state.waOrders.size + 1).padStart(6, '0')}`;
    state.waOrders.set(orderNumber, { digits: waDigits(body), method: body.method, total: quote.total, status: 'CREATED', token: randomUUID() });
    state.waQuotes.set(body.quoteId.toLowerCase(), orderNumber);
    return placed(orderNumber);
  }
  function waCancel(req, body) {
    if (!waObj(body) || !waOnly(body, ['orderNumber', 'customer']) || !waStr(body.orderNumber, 1, 40) || !waCustomerOk(body.customer, ['msisdn'])) {
      return badWa();
    }
    const gate = waGate(req, body);
    if (gate) return gate;
    // Matched however the buyer cases it; the answer carries the stored spelling.
    const o = state.waOrders.get(body.orderNumber.toUpperCase());
    const mine = o && o.digits === waDigits(body);
    const answer = (kind) => [200, { kind, orderNumber: mine ? body.orderNumber.toUpperCase() : body.orderNumber, method: mine ? o.method : null }];
    if (!mine) return answer('NOT_FOUND');
    if (o.status === 'CANCELLED') return answer('ALREADY_CANCELLED');
    o.status = 'CANCELLED';
    return answer('CANCELLED');
  }

  // The anonymous depot list (PagedPublicDepotResponseDto, trimmed to what the menu reads): made-up depots, no bank data.
  const OPEN = { open: '08:00', close: '17:00' };
  const PUBLIC_DEPOTS = fixtures.depots.map((d, i) => ({
    id: d.id, code: d.code, name: d.label, address: `Jl. Contoh No. ${i + 1}`, city: 'Bekasi', province: 'Jawa Barat',
    lat: -6.24 - i / 100, lng: 106.99, serviceRadiusKm: 5, deliveryFee: 0, minOrderAmount: null,
    operatingHours: { mon: OPEN, tue: OPEN, wed: OPEN, thu: OPEN, fri: OPEN, sat: { open: '08:00', close: '13:00' } },
    holidays: [], active: true, acceptsTransfer: false, acceptsQris: false, qualityHold: { active: false, since: null },
  }));
  function publicDepots(url) {
    const page = Number(url.searchParams.get('page') ?? '1');
    const limit = Number(url.searchParams.get('limit') ?? '20');
    if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      return [400, errorBody(400, 'VALIDATION_ERROR', ['page and limit must be whole numbers'])];
    }
    return [200, { items: PUBLIC_DEPOTS.slice((page - 1) * limit, page * limit), total: PUBLIC_DEPOTS.length, page, limit, totalPages: Math.ceil(PUBLIC_DEPOTS.length / limit) }];
  }

  // A fake Meta Graph for number 2: the send answers a made-up message id and keeps no text and no number.
  function graphSend(req, path, body) {
    if (!/^\/_graph\/v[0-9.]{1,8}\/[A-Za-z0-9_-]{1,40}\/messages$/.test(path)) return [404, errorBody(404, 'NOT_FOUND', 'not here')];
    if (!/^Bearer .+/.test(req.headers.authorization ?? '')) return [401, { error: { message: 'Invalid OAuth access token.', type: 'OAuthException', code: 190 } }];
    if (!body || typeof body !== 'object' || body.messaging_product !== 'whatsapp' || typeof body.to !== 'string') {
      return [400, { error: { message: 'Invalid parameter', type: 'OAuthException', code: 100 } }];
    }
    state.calls.graphSends += 1;
    return [200, { messaging_product: 'whatsapp', contacts: [{ input: body.to, wa_id: body.to }], messages: [{ id: `wamid.MOCK${randomUUID().replaceAll('-', '').toUpperCase()}` }] }];
  }

  // "Minta akses": ids only (contract AiAccessRequestedNotify). A requester that is a fixture person
  // who cannot grant access counts toward the caps (3 distinct eventIds per requester, 30 overall,
  // rolling hour); anyone else is "unknown": 200, nobody told, not counted.
  function accessRequested(req, body) {
    if (!machineAllowed(req, 'aiAccessRequestNotify')) return refusedToken();
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const ids = b.legalEntityIds;
    const valid =
      Object.keys(b).every((k) => ACCESS_KEYS.has(k)) &&
      typeof b.eventId === 'string' && RX.accessEventId.test(b.eventId) &&
      typeof b.requesterAccountId === 'string' && RX.uuid.test(b.requesterAccountId) &&
      (ids === undefined ||
        (Array.isArray(ids) && ids.length <= 20 && ids.every((i) => typeof i === 'string' && RX.uuid.test(i)) &&
          new Set(ids.map((i) => i.toLowerCase())).size === ids.length)) &&
      (b.group === undefined || ACCESS_GROUPS.includes(b.group));
    if (!valid) return [400, errorBody(400, 'VALIDATION_ERROR', ['The notification is not what the contract asks for'])];
    const requester = fixtures.users.find((u) => u.id === b.requesterAccountId.toLowerCase());
    if (!requester || requester.role === 'SUPER_ADMIN') return [200, { recipients: 0, notified: 0, whatsapp: 'pending' }];
    const key = b.eventId.toLowerCase();
    if (!state.accessAsks.has(key)) {
      const recent = [...state.accessAsks.values()].filter((a) => a.at > now() - HOUR_MS);
      if (recent.length >= ACCESS_PER_HOUR || recent.filter((a) => a.requester === requester.id).length >= ACCESS_PER_REQUESTER) {
        return [200, { recipients: 1, notified: 0, whatsapp: 'pending', capped: true }];
      }
      setBounded(state.accessAsks, key, { requester: requester.id, at: now() });
      keep(state.calls.notifications, {
        workflow: String(req.headers['x-workflow'] ?? '').slice(0, 120) || null,
        eventId: b.eventId, city: null, province: null,
      });
    }
    return [200, { recipients: 1, notified: 1, whatsapp: 'pending' }];
  }

  // ------------------------------------------------------------------------- the read API
  // The person's own token (aud hydromart-ai). A franchise owner holds no aiRead (the default): 403. A machine
  // token is 403 too, except one with aiReadAgent on the metrics the scheduled agents need (AI-31), over every
  // depot. A depot-bound person (depotId claim) reads that depot.
  function reader(req, group, metric) {
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    const claims = auth ? readJwt(auth[1]) : null;
    if (!claims || state.killed || !(claims.exp > now() / 1000)) return { fail: refusedToken() };
    if (claims.aud === 'hydromart-machine' && claims.scopes?.includes('aiReadAgent') && AGENT_GROUPS.has(group) && AGENT_METRICS.has(metric)) {
      // As the real API: a machine never gets text that staff typed.
      const depots = fixtures.depots.map((d) => ({
        ...d,
        labs: d.labs.map((t) => ({ ...t, labName: null })),
        hold: d.hold && { ...d.hold, note: null },
        permits: d.permits.map((p) => ({ ...p, kind: null })),
      }));
      return { role: 'MACHINE', depots };
    }
    if (claims.aud !== 'hydromart-ai' || claims.role === 'FRANCHISE_OWNER') {
      return { fail: [403, errorBody(403, 'FORBIDDEN', 'This token may not read this.')] };
    }
    return { role: claims.role, depots: claims.depotId ? fixtures.depots.filter((d) => d.id === claims.depotId) : fixtures.depots };
  }
  const todayWib = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(now());

  /** HD-AK2: [weekday 0 = Monday][hour] of a depot metric over the days n0..n1, split by the hour shares. */
  function heatOf(depots, metric, from, to) {
    const heat = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
    for (const d of depots) {
      for (let n = from; n <= to; n += 1) {
        const total = dayValue(d, metric, n);
        for (let h = 0; h < 24; h += 1) heat[(n + 3) % 7][h] += Math.round(total * HOUR_SHARE[h]);
      }
    }
    return heat;
  }

  /** HD-AK2: the day a lab test of `kind` falls due: one interval after the latest test of the kind or a LENGKAP, or after the depot was added. */
  function labDue(d, kind, today) {
    const ago = d.labs.filter((t) => t.kind === kind || t.kind === 'LENGKAP').map((t) => t.takenAgo);
    const last = today - (ago.length > 0 ? Math.min(...ago) : d.createdDaysAgo);
    return isoOf(Math.max(last, dayNo(LAB_CLOCK_STARTS_ON)) + LAB_EVERY_DAYS[kind]);
  }

  /** HD-AK2: the stock group's S-01 (with split=depot), S-07 and Q-01 to Q-03, all about now. */
  function stockRoute(metric, depots, split, answer) {
    const today = dayNo(todayWib());
    const nowDate = isoOf(today);
    if (metric === 'S-01') {
      const items = (d) => STOCK_ITEMS.map((item) => ({ item, onHand: d.stock[item].onHand, available: d.stock[item].available }));
      const byType = {};
      for (const d of depots) for (const i of items(d)) byType[i.item] = (byType[i.item] ?? 0) + i.available;
      const lines = depots.length * STOCK_ITEMS.length;
      const value = {
        depots: depots.length,
        lines,
        lowLines: depots.reduce((a, d) => a + STOCK_ITEMS.filter((i) => d.stock[i].use14 > 0 && (d.stock[i].onHand * COVER_WINDOW_DAYS) / d.stock[i].use14 < 2).length, 0),
        outLines: 0,
        availableByType: byType,
        byDepot: depots.map((d) => ({ depotId: d.id, lines: STOCK_ITEMS.length, lowLines: STOCK_ITEMS.filter((i) => d.stock[i].use14 > 0 && (d.stock[i].onHand * COVER_WINDOW_DAYS) / d.stock[i].use14 < 2).length, outLines: 0, ...(split ? { items: items(d) } : {}) })),
      };
      return answer('day', nowDate, { value, label: 'posisi saat ini (data contoh)' });
    }
    if (metric === 'S-07') {
      const byDepot = depots.map((d) => ({
        depotId: d.id,
        code: d.code,
        items: STOCK_ITEMS.map((item) => {
          const s = d.stock[item];
          if (item === 'GALON') return { item, onHand: s.onHand, dailyUse: null, coverDays: null, reason: 'tidak berlaku' };
          if (!(s.use14 > 0)) return { item, onHand: s.onHand, dailyUse: 0, coverDays: null, reason: 'belum ada pemakaian' };
          return { item, onHand: s.onHand, dailyUse: r1(s.use14 / COVER_WINDOW_DAYS), coverDays: r1((s.onHand * COVER_WINDOW_DAYS) / s.use14) };
        }),
      }));
      return answer('day', nowDate, { value: { windowDays: COVER_WINDOW_DAYS, byDepot }, label: 'cukup untuk N hari (data contoh)' });
    }
    if (metric === 'Q-01') {
      const byDepot = depots.map((d) => ({
        depotId: d.id,
        code: d.code,
        tests: LAB_KINDS.map((kind) => {
          const t = d.labs.filter((x) => x.kind === kind).sort((a, b) => a.takenAgo - b.takenAgo)[0];
          return {
            kind,
            latest: t ? { takenOn: isoOf(today - t.takenAgo), resultOn: isoOf(today - t.takenAgo + 1), result: t.result, labName: t.labName } : null,
            dueOn: kind === 'LENGKAP' ? null : labDue(d, kind, today),
          };
        }),
      }));
      return answer('day', nowDate, { value: { byDepot }, label: 'uji lab air (data contoh)' });
    }
    if (metric === 'Q-03') {
      const byDepot = depots.map((d) => ({ depotId: d.id, code: d.code, permits: d.permits.map((p) => ({ kind: p.kind, validUntil: isoOf(today + p.validDays) })) }));
      return answer('day', nowDate, { value: { byDepot }, label: 'izin depot (data contoh)' });
    }
    const wib = (n) => new Date(Date.parse(`${isoOf(n)}T09:00:00+07:00`)).toISOString();
    const byDepot = depots.map((d) => ({
      depotId: d.id,
      code: d.code,
      hold: d.hold ? { active: true, startedAt: wib(today - d.hold.startedDaysAgo), reasonCode: d.hold.reasonCode, note: d.hold.note } : { active: false },
    }));
    return answer('day', nowDate, { value: { byDepot }, label: 'hold mutu air (data contoh)' });
  }

  function envelope(depots, unit, date, over) {
    const [from, to] = bounds(unit, date);
    const wib = (n) => new Date(Date.parse(`${isoOf(n)}T00:00:00+07:00`)).toISOString();
    return {
      period: { unit, from: isoOf(from), to: isoOf(to), timeZone: 'Asia/Jakarta', fromAt: wib(from), toAt: wib(to + 1) },
      scope: { depotIds: depots.map((d) => d.id), legalEntityIds: [] },
      status: 'ok',
      asOf: new Date(now()).toISOString(),
      ...over,
    };
  }

  function readRoute(req, group, q) {
    const who = reader(req, group, q.get('metric'));
    if (who.fail) return who.fail;
    const bad = (m) => [400, errorBody(400, 'BAD_REQUEST', m)];
    const unit = q.get('period') ?? 'day';
    const date = q.get('date') ?? todayWib();
    if (!READ_UNITS.has(unit) || !validDay(date)) return bad('period must be day, week, month or year, and date a real day');
    const { depots } = who;
    if (group === 'scope') {
      if (q.get('split') || q.get('bucket') || q.get('untilTime')) return bad('scope cannot be split, bucketed or cut');
      return [200, envelope(depots, unit, date, {
        metricId: 'meta.scope', value: depots.length, unit: 'depot',
        // HD-AK1b: the depot facts and the head's name (null where the fixtures name none: "Kepala depot belum tercatat").
        depots: depots.map((d) => ({ depotId: d.id, code: d.code, label: d.label, ownershipType: d.ownershipType, lat: d.lat, lng: d.lng, headName: d.headName })),
      })];
    }
    const metric = q.get('metric');
    if (!metric) return bad('metric is required');
    const unitName = READ[group][metric];
    if (!unitName) return [404, errorBody(404, 'NOT_FOUND', 'Not a metric of this group (staging answers only the metrics its fixtures cover).')];
    const split = q.get('split');
    const bucket = q.get('bucket');
    const until = q.get('untilTime');
    if (bucket !== null) {
      if (until !== null) return bad('untilTime goes with period=day, not with bucket=day');
      if (bucket !== 'day' || !BUCKET.has(metric)) return bad('bucket=day answers only P-01, P-04, P-07, G-01, U-04, U-05 and C-01');
      return seriesRoute(req, group, metric, depots, q, split, bad);
    }
    if (until !== null && (!UNTIL_TIME.has(metric) || q.get('period') !== 'day' || !CLOCK.test(until))) {
      return bad('untilTime is HH:MM (WIB), with period=day, on P-01 and P-04 only');
    }
    if (metric === 'C-11') return stoppedRoute(depots, q, split, bad);
    if (metric === 'D-01') {
      // HD-AK1b: one named day that has happened (period=day), never a range, week, month, year or a future date.
      if (q.get('period') !== 'day' || q.get('from') !== null || q.get('to') !== null) return bad('D-01 is for period=day only');
      if (date > todayWib()) return bad('D-01 cannot be answered for a day that has not happened');
      if (split !== null) return bad('D-01 is per depot already: no split');
    }
    if (EXTRA.has(`${group}:${metric}`)) {
      if (split !== null && (split !== 'depot' || !SPLITTABLE.has(metric))) return bad('this metric cannot be split like that');
      // As the real route: a role that may not read visits gets the held envelope, not a 403.
      if (group === 'visits' && !VISIT_ROLES.has(who.role)) {
        return [200, envelope(depots, unit, date, { metricId: metric, unit: READ.visits[metric], value: null, status: 'ditahan', reason: 'Data kunjungan hanya untuk peran yang boleh membaca kunjungan supervisor.' })];
      }
      return extraRoute(group, metric, depots, unit, date, split !== null, bad);
    }
    if (split !== null && (split !== 'depot' || group === 'customers')) return bad('this metric cannot be split like that');
    if (metric === 'C-01') {
      // Owner decision 1 Dec 2026: C-01 is also answered for period=day or a from..to range of at most 7 days, as "angka sementara".
      const ranged = q.get('from') !== null || q.get('to') !== null;
      if (ranged || q.get('period') === 'day') return customerDays(depots, q, ranged, unit, date, bad);
      if (unit !== 'month') return bad('C-01 is a whole month, or period=day, or a range of at most 7 days');
    }
    if (group === 'targets') return targetRoute(depots, metric, unit, date, split, bad);
    const [from, to] = bounds(unit, date);
    // untilTime: the share of the day's orders created before that clock time (made up, linear in the minutes).
    const share = until === null ? 1 : (Number(until.slice(0, 2)) * 60 + Number(until.slice(3))) / 1440;
    const sum = (d) => {
      let t = 0;
      for (let n = from; n <= to; n += 1) t += dayValue(d, metric, n);
      return until === null ? t : Math.round(t * share);
    };
    const byDepot = depots.map((d) => ({ depotId: d.id, value: sum(d) }));
    const total = byDepot.reduce((a, v) => a + v.value, 0);
    return [200, envelope(depots, unit, date, {
      metricId: metric, value: split ? { total, byDepot } : total, unit: unitName,
      ...(until === null ? {} : { label: `hanya pesanan yang dibuat sebelum pukul ${until} WIB` }),
    })];
  }

  /** The envelope of a from..to range (the real API echoes it as unit "range"). */
  function envelopeRange(depots, a, b, over) {
    const e = envelope(depots, 'day', isoOf(a), {});
    e.period = { ...e.period, unit: 'range', to: isoOf(b), toAt: new Date(Date.parse(`${isoOf(b + 1)}T00:00:00+07:00`)).toISOString() };
    return { ...e, ...over };
  }

  /** The days of a from..to question (both required, no period or date), or the 400. */
  function rangeOf(q, maxDays, bad) {
    const from = q.get('from') ?? '';
    const to = q.get('to') ?? '';
    if (q.get('period') !== null || q.get('date') !== null || !validDay(from) || !validDay(to)) return { fail: bad('send from and to (real days), without period or date') };
    const [a, b] = [dayNo(from), dayNo(to)];
    if (a > b) return { fail: bad('from is after to') };
    if (b - a + 1 > maxDays) return { fail: bad(`at most ${maxDays} days`) };
    return { a, b };
  }

  // HD-AK3b: C-11, regular customers of ONE depot who stopped, as of today; the rows are worked out in the fixtures and carry no identity.
  function stoppedRoute(depots, q, split, bad) {
    if (split !== null) return bad('C-11 cannot be split');
    const depotId = q.get('depotId');
    let one = depots.length === 1 ? depots[0] : undefined;
    if (depotId !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(depotId)) return bad('depotId must be a uuid');
    if (depotId !== null) one = depots.find((d) => d.id === depotId.toLowerCase());
    else if (!one) return bad('Pelanggan rutin berhenti dijawab untuk satu depot; sebutkan depotId, atau pakai akun yang hanya membaca satu depot.');
    const today = dayNo(todayWib());
    const make = (over) => [200, envelope(one ? [one] : [], 'day', isoOf(today), { metricId: 'C-11', unit: READ.customers['C-11'], ...over })];
    if (!one) return make({ value: null, status: 'ditahan', reason: 'Depot ini tidak ada dalam cakupan baca Anda.' });
    const days = one.hold ? one.hold.startedDaysAgo : 14;
    if (days < 7) return make({ value: null, status: 'belum_ada', reason: `Hold baru ${days} hari; pelanggan rutin dinilai setelah 7 hari.` });
    const lost = one.stopped.map((r) => ({ ...r, drop: r.gallonsPerWeekBefore - r.gallonsPerWeekSince })).sort((a, b) => b.drop - a.drop);
    if (lost.length > 0 && lost.length < 3) {
      return make({ value: null, status: 'ditahan', reason: 'kurang dari 3: kelompok sekecil ini tidak dijawab dengan angkanya, supaya tidak menunjuk satu atau dua orang.' });
    }
    return make({
      value: {
        since: isoOf(today - days),
        sinceReason: one.hold ? 'hold' : 'default',
        people: lost.length,
        gallonsPerWeekLost: r1(lost.reduce((a, r) => a + r.drop, 0)),
        rows: lost.map((r, i) => ({
          label: `Pelanggan rutin ${String(i + 1).padStart(2, '0')}`,
          ordersPerWeekBefore: r.ordersPerWeekBefore,
          gallonsPerWeekBefore: r.gallonsPerWeekBefore,
          gallonsPerWeekSince: r.gallonsPerWeekSince,
          lastOrderOn: isoOf(today - r.lastOrderDaysAgo),
        })),
      },
      label: 'pelanggan rutin yang berhenti (data contoh); nama dan nomor hanya di HYDROMART',
    });
  }

  // HD-AK1: C-01 per day, provisional ("angka sementara"); a group of 1 or 2 is held back, as for a month.
  function customerDays(depots, q, ranged, unit, date, bad) {
    let a;
    let b;
    if (ranged) {
      const r = rangeOf(q, MAX_C01_DAYS, bad);
      if (r.fail) return r.fail;
      ({ a, b } = r);
    } else {
      [a, b] = bounds(unit, date);
    }
    const make = (over) => [200, ranged ? envelopeRange(depots, a, b, over) : envelope(depots, unit, date, over)];
    const out = { metricId: 'C-01', unit: 'orang' };
    let total = 0;
    for (const d of depots) for (let n = a; n <= b; n += 1) total += dayValue(d, 'C-01', n);
    if (total > 0 && total < 3) {
      return make({ ...out, value: null, status: 'ditahan', reason: 'kurang dari 3: kelompok sekecil ini tidak dijawab dengan angkanya, supaya tidak menunjuk satu atau dua orang.' });
    }
    return make({ ...out, value: total, label: 'angka sementara (hari atau rentang pendek, belum menunggu pembatalan yang terlambat); pelanggan baru pada periode ini' });
  }

  // HD-AK1: bucket=day, one entry per day of from..to, each the metric's own single-day answer.
  function seriesRoute(req, group, metric, depots, q, split, bad) {
    const r = rangeOf(q, MAX_SERIES_DAYS, bad);
    if (r.fail) return r.fail;
    const today = dayNo(todayWib());
    const days = [];
    const answers = [];
    for (let n = r.a; n <= r.b; n += 1) {
      const date = isoOf(n);
      if (n > today) {
        days.push({ date, status: 'belum_ada', reason: 'Hari ini belum terjadi.' });
        continue;
      }
      const [st, body] = readRoute(req, group, new URLSearchParams({ metric, period: 'day', date, ...(split === null ? {} : { split }) }));
      if (st !== 200) return [st, body];
      answers.push(body);
      if (body.status === 'ok') days.push(split === null ? { date, value: body.value } : { date, ...body.value });
      else days.push({ date, status: body.status, reason: body.reason });
    }
    const good = answers.find((x) => x.status === 'ok');
    const out = { metricId: metric, unit: READ[group][metric] };
    if (good) return [200, envelopeRange(depots, r.a, r.b, { ...out, value: { days }, ...(good.label ? { label: good.label } : {}) })];
    const held = answers.length > 0 && answers.every((x) => x.status === 'ditahan');
    return [200, envelopeRange(depots, r.a, r.b, { ...out, value: null, status: held ? 'ditahan' : 'belum_ada', reason: answers.find((x) => x.reason)?.reason ?? 'Rentang ini belum terjadi.' })];
  }

  // AI-21: visits V-01..V-04, HR H-01, H-02 and H-07, and the money metrics the assistants read beyond P-01 and P-07.
  // Made-up numbers from the fixtures; the rules follow the contract's x-metrics (closed months only for people,
  // whole months for L-*, groups under 3 held back, V-02 only per depot, a point-in-time metric answers today).
  function extraRoute(group, metric, depots, unit, date, split, bad) {
    const today = dayNo(todayWib());
    const settled = (lastDay) => lastDay + 1 + 7 <= today; // a closed month is answered from the 8th of the next one
    const out = { metricId: metric, unit: READ[group][metric] };
    const answer = (u, d, over) => [200, envelope(depots, u, d, { ...out, ...over })];
    const none = (reason, u = unit, d = date) => answer(u, d, { value: null, status: 'belum_ada', reason });
    const held = (reason, u = unit, d = date) => answer(u, d, { value: null, status: 'ditahan', reason });
    const [from, to] = bounds(unit, date);
    const people = depots.reduce((a, d) => a + d.people, 0);

    if (group === 'stock') return stockRoute(metric, depots, split, answer);

    if (metric === 'P-13') {
      // HD-AK2: orders and gallons by weekday x hour (WIB), made up from the day values; weekday 0 = Monday.
      const heat = heatOf(depots, 'P-07', from, to);
      const heatGallons = heatOf(depots, 'G-01', from, to);
      const orders = heat.reduce((a, row) => a + row.reduce((x, y) => x + y, 0), 0);
      const avg = depots.length === 0 ? 0 : depots.reduce((a, d) => a + d.base['P-01'] / d.base['P-07'], 0) / depots.length;
      return answer(unit, date, {
        value: {
          heat,
          heatGallons,
          byWeekday: heat.map((row, weekday) => {
            const o = row.reduce((x, y) => x + y, 0);
            return { weekday, orders: o, revenueIdr: Math.round(o * avg) };
          }),
          byArea: [{ label: 'Bekasi', orders, revenueIdr: Math.round(orders * avg) }],
          otherAreas: { orders: 0, revenueIdr: 0 },
        },
        label: 'pesanan menurut hari dan jam WIB; heatGallons = galon seperti G-01 (data contoh)',
      });
    }

    if (metric === 'D-01') {
      // HD-AK1b, the depot-day status. Made up but fixed: every past day is closed, except yesterday of STG-02 (not closed yet);
      // today is never closed, and STG-03 has no order yet today. A depot opens at its fixture's usual time plus 0 to 3 minutes by
      // the day, and its last order is in the afternoon (cut at the clock on today). The usual time is the fixture's, around 07.10.
      const at = (n, hhmm) => Date.parse(`${isoOf(n)}T${hhmm}:00+07:00`);
      const n = dayNo(date);
      const byDepot = depots.map((d) => {
        const first = at(n, d.firstOrderTime) + (n % 4) * 60_000;
        const none = n === today && d.code === 'STG-03';
        const started = !none && first <= now();
        const last = Math.min(at(n, `${16 + (n % 3)}:30`), now());
        return {
          depotId: d.id,
          code: d.code,
          dailyClosed: n < today && !(n === today - 1 && d.code === 'STG-02'),
          firstOrderAt: started ? new Date(first).toISOString() : null,
          lastOrderAt: started ? new Date(Math.max(first, last)).toISOString() : null,
          usualFirstOrderTime: d.firstOrderTime,
        };
      });
      return answer('day', date, { value: { byDepot }, label: 'status hari depot (data contoh)' });
    }

    if (group === 'visits') {
      const count = (d) => {
        let t = 0;
        for (let n = from; n <= to; n += 1) if ((n + d.visits.seed) % 5 === 0 && (metric === 'V-01' || n % 2 === 0)) t += 1;
        return t;
      };
      if (metric === 'V-01' || metric === 'V-04') {
        const byDepot = depots.map((d) => ({ depotId: d.id, value: count(d) }));
        const total = byDepot.reduce((a, r) => a + r.value, 0);
        return answer(unit, date, { value: split ? { total, byDepot } : total });
      }
      // V-02 and V-03 are about now: the answer is today whatever period was sent.
      const nowDate = isoOf(today);
      if (metric === 'V-02') {
        if (!split) return none('V-02 hanya dijawab per depot (split=depot): satu angka untuk seluruh jaringan tidak berarti apa-apa.', 'day', nowDate);
        return answer('day', nowDate, { value: { byDepot: depots.map((d) => ({ depotId: d.id, days: d.visits.lastDays })) } });
      }
      const total = { open: depots.reduce((a, d) => a + d.visits.open, 0), overdue: depots.reduce((a, d) => a + d.visits.overdue, 0) };
      const value = split ? { ...total, byDepot: depots.map((d) => ({ depotId: d.id, open: d.visits.open, overdue: d.visits.overdue })) } : total;
      return answer('day', nowDate, { value });
    }

    if (group === 'hr') {
      if (metric === 'H-01') {
        // Today only. A depot of 1 or 2 is held, then the smallest neighbours until at least 6 people are held.
        if (unit !== 'day' || date !== isoOf(today)) return none('Karyawan aktif hanya bisa dijawab untuk hari ini; riwayat status karyawan belum disimpan.');
        const cells = depots.map((d) => ({ depotId: d.id, value: d.people, flag: undefined }));
        const small = cells.filter((c) => c.value > 0 && c.value < 3);
        let heldPeople = 0;
        for (const c of small) {
          c.flag = 'kurang dari 3';
          heldPeople += c.value;
        }
        const rest = cells.filter((c) => !c.flag && c.value > 0).sort((a, b) => a.value - b.value);
        while (small.length > 0 && heldPeople < 6 && rest.length > 0) {
          const next = rest.shift();
          next.flag = 'ditahan';
          heldPeople += next.value;
        }
        const totalHeld = small.length > 0 && heldPeople < 6;
        const byDepot = cells.map((c) => (c.flag ? { depotId: c.depotId, value: null, flag: c.flag } : { depotId: c.depotId, value: c.value }));
        return answer(unit, date, { value: { total: totalHeld ? null : people, ...(totalHeld ? { totalFlag: 'ditahan' } : {}), byDepot } });
      }
      if (unit !== 'month' && !(unit === 'year' && metric === 'H-02')) return bad(`${metric} is one whole month`);
      if (metric === 'H-07' && split) return bad('H-07 is a total');
      if (!settled(to)) return none('Hanya dijawab untuk bulan yang sudah tutup, mulai tanggal 8 bulan berikutnya, supaya catatan yang terlambat masuk sudah ikut.');
      if (metric === 'H-07') {
        const exits = depots.reduce((a, d) => a + d.exits, 0);
        if (people < 3 || (exits > 0 && exits < 3)) return held('Karyawan di balik angka turnover kurang dari 3; angkanya tidak diberikan.');
        return answer(unit, date, { value: Math.round((exits / people) * 1000) / 10 });
      }
      if (people < 3) return held('Karyawan di balik angka kehadiran kurang dari 3; angkanya tidak diberikan.');
      const scheduledDays = people * Math.round((to - from + 1) * 0.8);
      const present = Math.round(scheduledDays * 0.8);
      const late = Math.round(scheduledDays * 0.06);
      const leave = Math.round(scheduledDays * 0.04);
      const absent = scheduledDays - present - late - leave;
      return answer(unit, date, {
        value: {
          present, late, absentRecorded: Math.round(absent / 3), leave, pending: 0, scheduledDays, absent, unscheduledDays: 0,
          rate: { status: 'ok', value: Math.round(((present + late) / scheduledDays) * 1000) / 10, unit: 'persen' },
        },
      });
    }

    // money
    const revenue = (d) => {
      let t = 0;
      for (let n = from; n <= to; n += 1) t += dayValue(d, 'P-01', n);
      return t;
    };
    const refund = (d) => Math.round(revenue(d) * 0.01);
    const net = (d) => revenue(d) - refund(d);
    const totalOf = (f) => depots.reduce((a, d) => a + f(d), 0);
    if (metric === 'P-02') return answer(unit, date, { value: { refundIdr: totalOf(refund), refundOfCancelledAndVoidOrdersIdr: Math.round(totalOf(refund) / 4) } });
    if (metric === 'P-03') return answer(unit, date, { value: totalOf(net) });
    if (metric === 'U-01') {
      const total = totalOf(net);
      const cash = Math.round(total * 0.45);
      const byMethod = { CASH: { amountIdr: cash, count: Math.round(cash / 55_000) }, QRIS: { amountIdr: total - cash, count: Math.round((total - cash) / 60_000) } };
      return answer(unit, date, { value: { totalIdr: total, byMethod } });
    }
    const sumObjects = (list) => {
      const add = (a, b) => (typeof a === 'number' ? a + b : Object.fromEntries(Object.keys(a).map((k) => [k, add(a[k], b[k])])));
      return list.reduce(add);
    };
    const orders = (d) => {
      let t = 0;
      for (let n = from; n <= to; n += 1) t += dayValue(d, 'P-07', n);
      return t;
    };
    const shapes = {
      // HD-AK1: app (delivery) and counter orders and revenue; the app takes 70% of orders and 75% of revenue.
      'P-08': (d) => {
        const o = orders(d);
        const r = revenue(d);
        const appOrders = Math.round(o * 0.7);
        const appRevenue = Math.round(r * 0.75);
        return { app: { orders: appOrders, revenueIdr: appRevenue }, counter: { orders: o - appOrders, revenueIdr: r - appRevenue } };
      },
      'U-02': (d) => {
        const idr = Math.round(revenue(d) * 0.03);
        const count = Math.max(1, Math.round(idr / 60_000));
        return { totalIdr: idr, count, byMethod: { QRIS: { amountIdr: idr, count } }, byAge: { '0-1': Math.round(idr * 0.5), '2-3': Math.round(idr * 0.3), '4-7': Math.round(idr * 0.2), '8+': 0 } };
      },
      'U-04': (d) => {
        const collected = Math.round(revenue(d) * 0.4);
        const deposited = Math.round(collected * 0.9);
        return { collectedIdr: collected, depositedIdr: deposited, undepositedIdr: collected - deposited, expectedIdr: deposited, shortfallIdr: 0, surplusIdr: 0 };
      },
      'U-05': (d) => ({ cashIdr: Math.round(revenue(d) * 0.1), shiftVariance: { shifts: 3, shortfallIdr: 15_000, surplusIdr: 0 } }),
    };
    if (shapes[metric]) {
      const one = shapes[metric];
      const total = sumObjects(depots.map(one));
      return answer(unit, date, { value: split ? { total, byDepot: depots.map((d) => ({ depotId: d.id, code: d.code, value: one(d) })) } : total });
    }
    // L-06..L-09: whole calendar months only.
    if (unit !== 'month') return bad(`${metric} is a whole month`);
    if (metric === 'L-06') return answer(unit, date, { value: Math.round(totalOf(revenue) * 0.35), label: 'laba kotor = omzet dikurangi HPP' });
    if (metric === 'L-07') return held('Gaji bulan ini belum selesai: laba bersih ditahan sampai penggajian selesai.');
    if (metric === 'L-08') return none('Laba bersih belum bisa dihitung, jadi margin bersih belum ada.');
    return answer(unit, date, { value: Math.round(totalOf(net) * 0.12), label: 'arus kas bersih, bukan laba' });
  }

  // T-01..T-04: one whole month (T-04 has no split and, like C-01, waits for a closed month). actual = the base metric's sums, up to today for the running month
  // (a pace, as the real route answers it); target is the depot's fixed figure, null where it has none.
  function targetRoute(depots, metric, unit, date, split, bad) {
    if (unit !== 'month') return bad(`${metric} is a whole month`);
    const [from, last] = bounds('month', date);
    if (metric === 'T-04') {
      if (split) return bad('T-04 cannot be split');
      // the real route holds an open month (running, or closed less than 8 days ago) like C-01 does
      if (dayNo(todayWib()) < last + 8) return [200, envelope(depots, unit, date, { metricId: metric, unit: READ.targets[metric], value: null, status: 'ditahan', reason: 'angka orang atau kurir hanya dijawab untuk bulan yang sudah ditutup, mulai tanggal 8 bulan berikutnya.' })];
    }
    // The running month's actual stops at today, as the real route's does ("sampai hari ini"); the mock's own
    // P-01 month answer is the whole month, which is fine for staging. A future month sums nothing: actual 0,
    // pct 0, like the real route (its scope runs to the period's end and the base metric has no orders).
    const to = Math.min(last, dayNo(todayWib()));
    const base = TARGET_BASE[metric];
    const cell = (actual, target) => ({ target, actual, pct: target === null ? null : Math.round((actual / target) * 1000) / 10 });
    const rows = depots.map((d) => {
      let actual = 0;
      for (let n = from; n <= to; n += 1) actual += dayValue(d, base, n);
      return { depotId: d.id, ...cell(actual, d.target?.[metric] ?? null) };
    });
    const actual = rows.reduce((a, r) => a + r.actual, 0);
    const every = rows.every((r) => r.target !== null);
    const target = every ? rows.reduce((a, r) => a + r.target, 0) : null;
    const out = { metricId: metric, unit: READ.targets[metric] };
    const none = (reason) => [200, envelope(depots, unit, date, { ...out, value: null, status: 'belum_ada', reason })];
    // As the real route: no depot with a target is belum_ada even when split by depot.
    if (rows.every((r) => r.target === null)) return none('Belum ada target bulan ini untuk depot yang boleh Anda baca; tidak dibandingkan dengan 0.');
    if (!split && !every) {
      return none('Belum ada target bulan ini untuk setiap depot yang boleh Anda baca; angka jaringan tidak dibandingkan dengan target yang tidak lengkap.');
    }
    const value = split ? { ...cell(actual, target), byDepot: rows } : cell(actual, target);
    return [200, envelope(depots, unit, date, { ...out, value })];
  }

  // The queues a person decides: three for an HQ person, two for a depot-bound one. Counts are
  // fixed; the oldest item is a fixed number of hours old at the moment of asking.
  function pendingApprovals(req, params) {
    const who = reader(req);
    if (who.fail) return who.fail;
    const ago = (h) => new Date(now() - h * HOUR_MS).toISOString();
    // HD-AK3a: ?items=N adds the N oldest items of each queue (the set the count counts), oldest first.
    const asked = params.get('items');
    if (asked !== null && !/^(10|[1-9])$/.test(asked)) return [400, errorBody(400, 'BAD_REQUEST', 'items harus bilangan bulat 1 sampai 10')];
    const depotId = who.depots[0]?.id ?? null;
    const row = (n, key, title, amountRp, hoursAgo, href, depot = depotId) => ({
      id: `00000000-0000-4000-8000-${key}${String(n).padStart(2, '0')}`.slice(0, 36), title, amountRp, requesterRole: null, createdAt: ago(hoursAgo), depotId: depot, href,
    });
    const items = (list) => (asked === null ? {} : { items: list.slice(0, Number(asked)) });
    return [200, { queues: [
      ...(who.depots.length > 1 ? [{ key: 'priceOverrides', count: 3, oldestAt: ago(52), href: '/hq/pricing', ...items([
        row(1, 'aaaaaaaa00', 'Ubah harga Galon 19L di JKT-01', 2000, 52, '/hq/pricing'),
        row(2, 'aaaaaaaa00', 'Ubah harga Galon 19L di JKT-01', 1500, 40, '/hq/pricing'),
        row(3, 'aaaaaaaa00', 'Ubah harga Refill 5L di JKT-01', 500, 20, '/hq/pricing'),
      ]) }] : []),
      { key: 'leave', count: 2, oldestAt: ago(30), href: '/hr/leave', ...items([
        row(1, 'bbbbbbbb00', 'Cuti sakit, 2 hari kerja', null, 30, '/hr/leave'),
        row(2, 'bbbbbbbb00', 'Cuti tahunan, 3 hari kerja', null, 10, '/hr/leave'),
      ]) },
      { key: 'kasbon', count: 0, oldestAt: null, href: '/hr/kasbon', ...items([]) },
      ...(who.depots.length > 1 ? [{ key: 'franchiseApplications', count: 1, oldestAt: ago(100), href: '/hq/applications', ...items([
        row(1, 'cccccccc00', 'Pengajuan franchise, tahap survei', null, 100, '/hq/applications/00000000-0000-4000-8000-cccccccc0001', null),
      ]) }] : []),
    ] }];
  }

  // ------------------------------------------------------------------ CRM calon mitra (HD-21a)
  // Staging does not model the capability matrix: any person who may enter the CRM (the four
  // roles that hold prospectRead built in) is answered full and settings, and may draft. The
  // D1 checks and the one-row-per-prospect rules are the real ones (drafts.openapi.json).
  // SALES_LEAD stands for a custom role that holds prospectSettings (the weekly Sales report's readers).
  const CRM_ROLES = new Set(['MARKETING', 'DIREKTUR', 'HEAD_OFFICE', 'SUPER_ADMIN', 'SALES_LEAD']);
  const CHECKLIST_KEYS = ['ktpNpwp', 'locationProof', 'capitalDeposit', 'fieldSurvey'];
  const CHECKLIST_STATES = new Set(['NOT_STARTED', 'SUBMITTED', 'VERIFIED', 'REJECTED']);
  const CRM_KEYS = ['prospectId', 'legacyApplicationId', 'proposedName', 'city', 'province', 'owner', 'prospectusHandedOn', 'prospectusSha256', 'prospectusVersionLabel', 'prospectusReceipt', 'agreementSignedOn', 'checklist'];

  function crmPerson(req) {
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    const claims = auth ? readJwt(auth[1]) : null;
    if (!claims || state.killed || !(claims.exp > now() / 1000)) return { fail: refusedToken() };
    if (claims.aud !== 'hydromart-ai' || !CRM_ROLES.has(claims.role)) {
      return { fail: [403, errorBody(403, 'FORBIDDEN', 'You do not have permission to perform this action.')] };
    }
    return { claims };
  }

  function crmAccess(req) {
    const who = crmPerson(req);
    if (who.fail) return who.fail;
    return [200, { full: true, settings: true, legalEntities: [{ id: '00000000-0000-4000-8000-000000000001', name: 'PT Contoh Waralaba' }] }];
  }

  // AI-29: the Tim AI screen's access read, with the built-in matrix (staging does not model overrides).
  const TEAM_ROLES = { DIREKTUR: [true, true], SUPER_ADMIN: [true, true], HEAD_OFFICE: [false, true], FINANCE: [false, false], MARKETING: [false, false] };
  function teamAccess(req) {
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    const claims = auth ? readJwt(auth[1]) : null;
    if (!claims || state.killed || !(claims.exp > now() / 1000)) return refusedToken();
    const row = TEAM_ROLES[claims.role];
    if (claims.aud !== 'hydromart-ai' || !row) return [403, errorBody(403, 'FORBIDDEN', 'You do not have permission to perform this action.')];
    return [200, { read: true, manage: row[0], stop: row[1], role: claims.role }];
  }

  // AI-11: the CS inbox's access read, the built-in matrix (HEAD_OFFICE and SUPER_ADMIN hold all three; Direksi only manage, so no read = 403).
  const CS_ROLES = new Set(['HEAD_OFFICE', 'SUPER_ADMIN']);
  function csAccess(req) {
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    const claims = auth ? readJwt(auth[1]) : null;
    if (!claims || state.killed || !(claims.exp > now() / 1000)) return refusedToken();
    if (claims.aud !== 'hydromart-ai' || !CS_ROLES.has(claims.role)) return [403, errorBody(403, 'FORBIDDEN', 'You do not have permission to perform this action.')];
    return [200, { read: true, reply: true, manage: true, accountId: claims.sub, role: claims.role }];
  }

  // Obviously fake people, the same on every run: the shapes of drafts.openapi.json, nothing real.
  const LEGACY_SAMPLE = [
    { id: '00000000-0000-4000-8000-0000000000f1', stage: 'PENDING', applicantName: 'Calon Contoh Satu', applicantPhoneE164: '+6281200000001', city: 'Bekasi', province: 'Jawa Barat', proposedName: 'Depot Contoh Satu', investmentAmountIdr: 150000000, firstSource: 'contoh-ig', privacyConsentVersion: '2026-11-24', submittedAt: '2026-11-01T03:00:00.000Z' },
    { id: '00000000-0000-4000-8000-0000000000f2', stage: 'SURVEY', applicantName: 'Calon Contoh Dua', applicantPhoneE164: '+6281200000002', city: 'Depok', province: 'Jawa Barat', proposedName: null, investmentAmountIdr: 300000000, firstSource: null, privacyConsentVersion: null, submittedAt: '2026-11-05T03:00:00.000Z' },
  ];
  const PIC_SAMPLE = [
    { id: '00000000-0000-4000-8000-000000000011', fullName: 'Contoh Marketing Satu' },
    { id: '00000000-0000-4000-8000-000000000012', fullName: 'Contoh Marketing Dua' },
  ];

  function crmLegacy(req) {
    const who = crmPerson(req);
    if (who.fail) return who.fail;
    return [200, { applications: LEGACY_SAMPLE, truncated: false }];
  }

  function crmPics(req) {
    const who = crmPerson(req);
    if (who.fail) return who.fail;
    return [200, { people: PIC_SAMPLE }];
  }

  const str = (v, min, max) => typeof v === 'string' && v.trim().length >= min && v.trim().length <= max;
  function crmDraftValid(b) {
    if (!b || typeof b !== 'object' || Array.isArray(b)) return false;
    if (Object.keys(b).some((k) => !CRM_KEYS.includes(k))) return false;
    const o = b.owner;
    const c = b.checklist;
    return (
      RX.uuid.test(b.prospectId ?? '') &&
      (b.legacyApplicationId === undefined || b.legacyApplicationId === null || RX.uuid.test(b.legacyApplicationId)) &&
      str(b.proposedName, 3, 80) && str(b.city, 1, 120) && str(b.province, 1, 120) &&
      o && typeof o === 'object' && Object.keys(o).sort().join() === 'fullName,phoneE164' &&
      str(o.fullName, 2, 120) && /^[+]62[0-9]{8,13}$/.test(o.phoneE164 ?? '') &&
      typeof b.prospectusHandedOn === 'string' && validDay(b.prospectusHandedOn) &&
      typeof b.agreementSignedOn === 'string' && validDay(b.agreementSignedOn) &&
      /^[0-9a-f]{64}$/.test(b.prospectusSha256 ?? '') &&
      str(b.prospectusVersionLabel, 1, 40) && str(b.prospectusReceipt, 1, 200) &&
      c && typeof c === 'object' && Object.keys(c).sort().join() === [...CHECKLIST_KEYS].sort().join() &&
      CHECKLIST_KEYS.every((k) => CHECKLIST_STATES.has(c[k]))
    );
  }

  function crmDraft(req, body) {
    const who = crmPerson(req);
    if (who.fail) return who.fail;
    if (!RX.uuid.test(req.headers['x-ai-suggestion-id'] ?? '')) return [400, errorBody(400, 'BAD_REQUEST', 'X-AI-Suggestion-Id must be a UUID.')];
    if (!crmDraftValid(body)) return [400, errorBody(400, 'BAD_REQUEST', ['The draft is not what the contract asks for'])];
    // The header carries the prospect id, in either case.
    if (req.headers['x-ai-suggestion-id'].toLowerCase() !== body.prospectId.toLowerCase()) {
      return [400, errorBody(400, 'BAD_REQUEST', 'X-AI-Suggestion-Id must equal the prospectId of the body.')];
    }
    // The D1 re-check, in the real order: dates (400), checklist (422), cooling-off (422).
    const handed = dayNo(body.prospectusHandedOn);
    const signed = dayNo(body.agreementSignedOn);
    if (signed > dayNo(todayWib())) return [400, errorBody(400, 'INVALID_DRAFT_DATES', 'agreementSignedOn is in the future.')];
    if (handed > signed) return [400, errorBody(400, 'INVALID_DRAFT_DATES', 'prospectusHandedOn is after agreementSignedOn.')];
    const items = CHECKLIST_KEYS.filter((k) => body.checklist[k] !== 'VERIFIED');
    if (items.length) return [422, { ...errorBody(422, 'CHECKLIST_INCOMPLETE', 'Not every checklist item is VERIFIED.'), items }];
    if (signed < handed + 14) {
      return [422, { ...errorBody(422, 'COOLING_OFF_NOT_MET', 'The agreement may not be signed yet.'), earliestOn: isoOf(handed + 14) }];
    }
    const key = body.prospectId.toLowerCase();
    // The same canonical flattening as depot-service's requestHashOf: fixed field order, nested keys in order, ids lower-cased.
    const flat = [
      key, body.legacyApplicationId?.toLowerCase() ?? null, body.proposedName, body.city, body.province,
      body.owner.fullName, body.owner.phoneE164, body.prospectusHandedOn, body.agreementSignedOn,
      body.prospectusSha256, body.prospectusVersionLabel, body.prospectusReceipt,
      ...CHECKLIST_KEYS.map((k) => body.checklist[k]),
    ];
    const hash = createHash('sha256').update(JSON.stringify(flat)).digest('hex');
    const existing = state.crmDrafts.get(key);
    if (existing) {
      if (existing.status === 'ACTIVATED') return [409, { ...errorBody(409, 'ALREADY_ONBOARDED', 'Already a depot.'), depotId: existing.depotId, depotCode: existing.depotCode }];
      if (existing.status === 'DRAFT') {
        if (existing.hash !== hash) return [409, errorBody(409, 'DRAFT_CONFLICT', 'A pending draft has different content.')];
        return [200, { draftId: existing.id, status: 'DRAFT', createdAt: existing.createdAt }];
      }
      Object.assign(existing, { status: 'DRAFT', hash, decisionNote: null, updatedAt: new Date(now()).toISOString() });
      return [201, { draftId: existing.id, status: 'DRAFT', createdAt: existing.createdAt }];
    }
    const at = new Date(now()).toISOString();
    const row = { id: randomUUID(), status: 'DRAFT', hash, decisionNote: null, depotId: null, depotCode: null, createdAt: at, updatedAt: at };
    setBounded(state.crmDrafts, key, row);
    return [201, { draftId: row.id, status: 'DRAFT', createdAt: at }];
  }

  function crmDraftStatus(req, prospectId) {
    const who = crmPerson(req);
    if (who.fail) return who.fail;
    if (!RX.uuid.test(prospectId)) return [400, errorBody(400, 'BAD_REQUEST', 'prospectId must be a UUID.')];
    const row = state.crmDrafts.get(prospectId.toLowerCase());
    if (!row) return [404, errorBody(404, 'DEPOT_DRAFT_NOT_FOUND', 'No depot draft for this prospect.')];
    return [200, { draftId: row.id, status: row.status, decisionNote: row.decisionNote, depotId: row.depotId, depotCode: row.depotCode, updatedAt: row.updatedAt }];
  }

  function notification(req, body) {
    if (!machineAllowed(req, 'franchiseApplicationNotify')) return refusedToken();
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const keys = Object.keys(b).sort().join(',');
    const idPart = typeof b.eventId === 'string' ? b.eventId.split(':')[1] : '';
    const valid =
      keys === 'applicationId,city,eventId,province' &&
      typeof b.eventId === 'string' && RX.eventId.test(b.eventId.toLowerCase()) &&
      typeof b.applicationId === 'string' && RX.uuid.test(b.applicationId) &&
      b.applicationId.toLowerCase() === idPart.toLowerCase() &&
      [b.city, b.province].every((v) => typeof v === 'string' && v.length >= 1 && v.length <= 100 && RX.place.test(v));
    if (!valid) return [400, errorBody(400, 'VALIDATION_ERROR', ['The notification is not what the contract asks for'])];
    if (b.city === 'GAGAL') return [500, errorBody(500, 'SERVICE_UNAVAILABLE', 'simulated failure')];
    const key = b.eventId.toLowerCase();
    let id = state.notified.get(key);
    if (!id) {
      id = randomUUID();
      setBounded(state.notified, key, id);
      keep(state.calls.notifications, {
        workflow: String(req.headers['x-workflow'] ?? '').slice(0, 120) || null,
        eventId: b.eventId, city: b.city, province: b.province,
      });
    }
    return [200, { id }];
  }
  // -------------------------------------------------------------------------- pages
  const page = (title, inner) =>
    `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>${esc(title)}</title>` +
    `<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}button{font:inherit;padding:.4rem .8rem;margin:.2rem 0;cursor:pointer}` +
    `li{list-style:none}pre{background:#f4f4f4;padding:.6rem;overflow:auto}</style></head><body>${inner}</body></html>`;

  function handoffParams(q) {
    const challenge = q.get('challenge') ?? '';
    const st = q.get('state') ?? '';
    const ret = q.get('return') ?? '';
    if (!RX.random43.test(challenge) || !RX.random43.test(st)) return null;
    if (ret !== returnUrl) return null;
    return { challenge, state: st, ret };
  }
  const refuse = (res, text) => send(res, 400, page('Ditolak', `<h1>Ditolak</h1><p>${esc(text)}</p>`), 'text/html; charset=utf-8');

  function continueTo(res, params, user) {
    const code = issueCode(user, params.challenge);
    const to = new URL(params.ret);
    to.search = new URLSearchParams({ code, state: params.state }).toString();
    res.writeHead(303, {
      location: to.toString(),
      'set-cookie': `mock_user=${user.id}; Path=/ai; HttpOnly; SameSite=Lax; Max-Age=43200${secure ? '; Secure' : ''}`,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    res.end();
  }

  function pickerPage(params) {
    const hidden = ['challenge', 'state', 'return']
      .map((k) => `<input type="hidden" name="${k}" value="${esc(k === 'return' ? params.ret : params[k])}">`)
      .join('');
    const rows = fixtures.users
      .map((u) => `<li><button name="user" value="${esc(u.id)}">${esc(u.name)}</button> <small>${esc(u.role)}</small></li>`)
      .join('');
    return page('Staging: pilih orang',
      `<h1>Hydromart palsu (staging)</h1><p>Pilih orang rekaan untuk masuk ke Web AI. Tidak ada data asli di sini.</p>` +
      `<p>Peran ${[...fixtures.totpRoles].map(esc).join(', ')} meminta kode autentikator: <b>${TOTP_CODE}</b>` +
      ` (kode pemulihan <b>${RECOVERY_CODE}</b>).</p><form method="post" action="/ai/masuk">${hidden}<ul>${rows}</ul></form>`);
  }

  function consolePage() {
    const c = state.calls;
    return page('Staging: hydromart palsu',
      `<h1>Hydromart palsu (staging)</h1>` +
      `<p>Token AI: <b>${state.killed ? 'MATI (saklar)' : 'hidup'}</b></p>` +
      `<form method="post" action="/_mock/kill"><button>${state.killed ? 'Hidupkan lagi' : 'Matikan token AI'}</button></form>` +
      `<form method="post" action="/_mock/event"><label>Kota <input name="city" value="Bekasi" maxlength="100"></label> ` +
      `<button>Kirim peristiwa lamaran waralaba (bertanda tangan)</button></form>` +
      `<p>Terakhir: ${state.lastEvent ? esc(JSON.stringify(state.lastEvent)) : 'belum ada'}</p>` +
      (env.MOCK_WA2_APP_SECRET
        ? `<form method="post" action="/_mock/wa"><label>Pesan WhatsApp nomor 2 <input name="text" value="Halo" maxlength="500"></label> ` +
          `<button>Kirim pesan masuk (bertanda tangan)</button></form><p>Terakhir: ${state.lastWa ? esc(JSON.stringify(state.lastWa)) : 'belum ada'}</p>`
        : '') +
      `<form method="post" action="/_mock/reset"><button>Kosongkan catatan dan kode</button></form>` +
      `<h2>Panggilan</h2><pre>${esc(JSON.stringify({ ...c, notifications: c.notifications.length, alerts: c.alerts.length }, null, 2))}</pre>` +
      `<p><a href="/_mock/calls">Rincian (JSON)</a></p>`);
  }

  // One made-up customer writes to number 2: Meta's message shape, signed sha256=hex(HMAC(raw body)) with the app secret.
  async function sendWa(text) {
    const secret = env.MOCK_WA2_APP_SECRET;
    if (!secret) return { sent: false, why: 'MOCK_WA2_APP_SECRET is not set' };
    const raw = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{ id: 'MOCKWABA', changes: [{ field: 'messages', value: {
        messaging_product: 'whatsapp',
        metadata: { display_phone_number: '628000000000', phone_number_id: 'MOCKPHONEID' },
        contacts: [{ profile: { name: 'Contoh Pelanggan' }, wa_id: '6281200000099' }],
        messages: [{ from: '6281200000099', id: `wamid.MOCKIN${randomUUID().replaceAll('-', '').toUpperCase()}`, timestamp: String(Math.floor(now() / 1000)), type: 'text', text: { body: text } }],
      } }] }],
    });
    try {
      const r = await fetch(waIngressUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` },
        body: raw,
        signal: AbortSignal.timeout(10_000),
      });
      return { sent: true, status: r.status };
    } catch (error) {
      return { sent: false, why: String(error?.cause?.code ?? error?.name ?? 'error') };
    }
  }

  async function sendEvent(city) {
    const applicationId = randomUUID();
    const event = {
      id: randomUUID(),
      event: 'franchise.application_submitted',
      occurredAt: new Date(now()).toISOString(),
      eventId: `franchise.application_submitted:${applicationId}`,
      data: { applicationId, city, province: 'Jawa Barat' },
    };
    const raw = JSON.stringify(event);
    const ts = String(Math.floor(now() / 1000));
    const secret = env.MOCK_HD_EVENT_SECRET;
    if (!secret) return { sent: false, why: 'MOCK_HD_EVENT_SECRET is not set' };
    const signature = signEvent(secret, ts, raw);
    try {
      const r = await fetch(ingressUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hydromart-event': event.event,
          'x-hydromart-delivery': event.id,
          'x-hydromart-timestamp': ts,
          'x-hydromart-signature': signature,
        },
        body: raw,
        signal: AbortSignal.timeout(10_000),
      });
      return { sent: true, status: r.status, eventId: event.eventId };
    } catch (error) {
      return { sent: false, why: String(error?.cause?.code ?? error?.name ?? 'error') };
    }
  }

  // ------------------------------------------------------------------------ server
  function send(res, status, body, type = 'application/json') {
    const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    const html = type.startsWith('text/html') ? { 'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY' } : {};
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...html });
    res.end(text);
  }
  const readBody = (req) =>
    new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) resolve(null);
        else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', () => resolve(null));
    });
  const parseJson = (raw) => {
    try {
      return raw === '' ? {} : JSON.parse(raw);
    } catch {
      return null;
    }
  };
  const cookieOf = (req, name) => new RegExp(`(?:^|; )${name}=([^;]*)`).exec(req.headers.cookie ?? '')?.[1];

  // Browsers send the login wall's credentials by themselves, so a page on any other site could
  // post to the console. Refused when the browser says the request is cross-site (Sec-Fetch-Site)
  // or names another origin; a request with neither header (curl, the servers) is not a browser.
  function crossSite(req) {
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none') return true;
    const origin = req.headers.origin;
    if (origin === undefined) return false;
    try {
      return new URL(origin).host !== req.headers.host;
    } catch {
      return true;
    }
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    const path = url.pathname;
    const post = req.method === 'POST';
    const raw = post ? await readBody(req) : '';
    if (raw === null) {
      res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
      return res.end(JSON.stringify(errorBody(413, 'PAYLOAD_TOO_LARGE', 'Too large')), () => req.destroy());
    }
    if (post && (path.startsWith('/_mock/') || path === '/ai/masuk') && crossSite(req)) {
      return send(res, 403, errorBody(403, 'FORBIDDEN', 'Cross-site request refused'));
    }
    try {
      if (req.method === 'GET' && path === '/health') return send(res, 200, { ok: true });

      if (req.method === 'GET' && path === '/auth/api/v1/auth/jwks') {
        return send(res, 200, { keys: state.killed ? [] : [publicJwk] });
      }
      if (post && path === '/auth/api/v1/auth/handoff/token') {
        const [status, body] = handoff(parseJson(raw));
        return send(res, status, body);
      }
      if (post && path === '/auth/api/v1/auth/machine/token') {
        const [status, body] = machineToken(parseJson(raw));
        return send(res, status, body);
      }
      if (post && path === '/crm/api/v1/notifications/external/franchise-application-submitted') {
        const [status, body] = notification(req, parseJson(raw));
        return send(res, status, body);
      }
      if (post && path === '/crm/api/v1/notifications/external/morning-summary') {
        const [status, body] = morningSummary(req, parseJson(raw));
        return send(res, status, body);
      }
      if (post && path === '/crm/api/v1/notifications/external/sales-weekly-ready') {
        const [status, body] = salesWeeklyReady(req, parseJson(raw));
        return send(res, status, body);
      }
      if (post && path === '/crm/api/v1/notifications/external/ai-agent-notice') {
        const [status, body] = aiAgentNotice(req, parseJson(raw));
        return send(res, status, body);
      }
      if ((post || req.method === 'GET') && path === '/crm/api/v1/whatsapp/opt-outs') {
        const [status, body] = waOptOuts(req, url, post ? parseJson(raw) : null);
        return send(res, status, body);
      }
      if (post && path === '/crm/api/v1/notifications/external/ai-lead-notice') {
        const [status, body] = aiLeadNotice(req, parseJson(raw));
        return send(res, status, body);
      }
      if (post && path === '/crm/api/v1/notifications/external/ai-cs-notice') {
        const [status, body] = aiCsNotice(req, parseJson(raw));
        return send(res, status, body);
      }
      if (post && path === '/order/api/v1/machine/orders/by-phone') {
        const [status, body] = ordersByPhone(req, parseJson(raw));
        return send(res, status, body);
      }
      const waRoute = { '/order/api/v1/machine/orders/wa/catalog': waCatalog, '/order/api/v1/machine/orders/wa/quote': waQuote,
        '/order/api/v1/machine/orders/wa': waPlace, '/order/api/v1/machine/orders/wa/cancel': waCancel }[path];
      if (post && waRoute) {
        const [status, body] = waRoute(req, parseJson(raw));
        return send(res, status, body);
      }
      if (req.method === 'GET' && path === '/depot/api/v1/depots') {
        const [status, body] = publicDepots(url);
        return send(res, status, body);
      }
      if (post && path.startsWith('/_graph/')) {
        const [status, body] = graphSend(req, path, parseJson(raw));
        return send(res, status, body);
      }
      if (post && path === '/crm/api/v1/notifications/external/ai-access-requested') {
        const [status, body] = accessRequested(req, parseJson(raw));
        return send(res, status, body);
      }
      if (post && path === '/crm/api/v1/notifications/external/customer-reminders') {
        const [status, body] = customerReminders(req, parseJson(raw));
        return send(res, status, body);
      }
      if (post && path === '/crm/api/v1/notifications/external/maintenance-due') {
        const [status, body] = maintenanceDue(req, parseJson(raw));
        return send(res, status, body);
      }
      if (post && path === '/crm/api/v1/notifications/external/compliance-due') {
        const [status, body] = complianceDue(req, parseJson(raw));
        return send(res, status, body);
      }
      if (post && path === '/crm/api/v1/notifications/external/quality-hold') {
        const [status, body] = qualityHold(req, parseJson(raw));
        return send(res, status, body);
      }
      if (req.method === 'GET' && path.startsWith('/dashboard/api/v1/ai/read/')) {
        const group = path.slice('/dashboard/api/v1/ai/read/'.length);
        if (['scope', 'money', 'stock', 'gallons', 'customers', 'targets', 'hr', 'visits'].includes(group)) {
          const [status, body] = readRoute(req, group, url.searchParams);
          return send(res, status, body);
        }
      }
      if (req.method === 'GET' && path === '/payout/api/v1/external/partner-bills/open') {
        // HD-25: only a machine token with partnerBillRemind; staging holds no bills.
        const [status, body] = machineAllowed(req, 'partnerBillRemind') ? [200, []] : refusedToken();
        return send(res, status, body);
      }
      if (req.method === 'GET' && path === '/dashboard/api/v1/dashboard/pending-approvals') {
        const [status, body] = pendingApprovals(req, url.searchParams);
        return send(res, status, body);
      }
      if (req.method === 'GET' && path === '/depot/api/v1/ai/crm/legacy-applications') {
        const [status, body] = crmLegacy(req);
        return send(res, status, body);
      }
      if (req.method === 'GET' && path === '/auth/api/v1/ai/crm/pic-candidates') {
        const [status, body] = crmPics(req);
        return send(res, status, body);
      }
      if (req.method === 'GET' && path === '/depot/api/v1/ai/crm/access') {
        const [status, body] = crmAccess(req);
        return send(res, status, body);
      }
      if (req.method === 'GET' && path === '/depot/api/v1/ai/team/access') {
        const [status, body] = teamAccess(req);
        return send(res, status, body);
      }
      if (req.method === 'GET' && path === '/depot/api/v1/ai/cs/access') {
        const [status, body] = csAccess(req);
        return send(res, status, body);
      }
      if (post && path === '/depot/api/v1/ai/drafts/depots/from-crm') {
        const [status, body] = crmDraft(req, parseJson(raw));
        return send(res, status, body);
      }
      if (req.method === 'GET' && path.startsWith('/depot/api/v1/ai/drafts/depots/from-crm/')) {
        const [status, body] = crmDraftStatus(req, path.slice('/depot/api/v1/ai/drafts/depots/from-crm/'.length));
        return send(res, status, body);
      }
      if (post && path === '/alert') {
        const alert = parseJson(raw);
        keep(state.calls.alerts, { size: raw.length, keys: alert && typeof alert === 'object' ? Object.keys(alert).slice(0, 5) : [] });
        return send(res, 204);
      }

      if (req.method === 'GET' && path === '/ai/masuk') {
        const params = handoffParams(url.searchParams);
        if (!params) return refuse(res, 'Tautan masuk tidak sah: tantangan, status atau alamat kembali salah.');
        const known = fixtures.users.find((u) => u.id === cookieOf(req, 'mock_user'));
        let fromAiWeb = false;
        try {
          fromAiWeb = new URL(req.headers.referer ?? '').origin === aiWeb;
        } catch {
          // no referrer: show the picker
        }
        if (known && fromAiWeb && url.searchParams.get('pick') !== '1') return continueTo(res, params, known);
        return send(res, 200, pickerPage(params), 'text/html; charset=utf-8');
      }
      if (post && path === '/ai/masuk') {
        const form = new URLSearchParams(raw);
        const params = handoffParams(form);
        const user = fixtures.users.find((u) => u.id === form.get('user'));
        if (!params || !user) return refuse(res, 'Pilihan tidak sah.');
        return continueTo(res, params, user);
      }

      if (req.method === 'GET' && (path === '/_mock' || path === '/_mock/')) {
        return send(res, 200, consolePage(), 'text/html; charset=utf-8');
      }
      if (req.method === 'GET' && path === '/_mock/calls') return send(res, 200, { killed: state.killed, ...state.calls });
      if (post && path === '/_mock/kill') {
        state.killed = !state.killed;
        res.writeHead(303, { location: '/_mock/' });
        return res.end();
      }
      if (post && path === '/_mock/reset') {
        state.codes.clear();
        state.fails.clear();
        state.notified.clear();
        state.accessAsks.clear();
        state.crmDrafts.clear();
        state.waQuotes.clear();
        state.waOrders.clear();
        state.calls = fresh();
        state.lastEvent = null;
        state.lastWa = null;
        res.writeHead(303, { location: '/_mock/' });
        return res.end();
      }
      if (post && path === '/_mock/wa') {
        state.lastWa = await sendWa((new URLSearchParams(raw).get('text') || 'Halo').slice(0, 500));
        res.writeHead(303, { location: '/_mock/' });
        return res.end();
      }
      if (post && path === '/_mock/event') {
        const city = new URLSearchParams(raw).get('city') || 'Bekasi';
        state.lastEvent = await sendEvent(city.slice(0, 100));
        res.writeHead(303, { location: '/_mock/' });
        return res.end();
      }
      return send(res, 404, errorBody(404, 'NOT_FOUND', 'not here'));
    } catch (error) {
      console.error(`mock: ${error?.message ?? error}`);
      return send(res, 500, errorBody(500, 'SERVICE_UNAVAILABLE', 'mock error'));
    }
  });

  return { server, state, jwk: publicJwk, returnUrl };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.MOCK_PORT || 9911);
  const { server } = createMock();
  server.listen(port, () => console.log(`hydromart mock listening on ${port}`));
}
