// Self-test of the staging AI web's fake hydromart (infra/aiweb-staging/mock/server.mjs):
// the sign-in end to end the way the AI web does it (PKCE, one-time code, token checked with
// the published key), the authenticator step, the kill switch, n8n's machine account and
// notification, and every route and shape held against contracts/ai-v1/*.openapi.json.
//
//   node scripts/aiweb-staging-mock.test.mjs
import assert from 'node:assert/strict';
import { createHash, createHmac, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { AGENT_NOTICE_KINDS, CS_NOTICE_KINDS, LEAD_NOTICE_KINDS, PATTERNS, RECOVERY_CODE, REMINDER_KINDS, TOTP_CODE, createMock, signEvent } from '../infra/aiweb-staging/mock/server.mjs';

const contract = (name) => JSON.parse(readFileSync(new URL(`../contracts/ai-v1/${name}.openapi.json`, import.meta.url), 'utf8'));
const auth = contract('auth');
const notifications = contract('notifications');
const events = contract('events');
const fixtures = JSON.parse(readFileSync(new URL('../infra/aiweb-staging/mock/fixtures.json', import.meta.url), 'utf8'));

const AI_WEB = 'https://staging-ai.example.test';
const MACHINE = { id: randomUUID(), secret: randomBytes(32).toString('hex') };

async function boot(extra = {}, now) {
  const mock = createMock({ env: { MOCK_AI_WEB_URL: AI_WEB, MOCK_MACHINE_ID: MACHINE.id, MOCK_MACHINE_SECRET: MACHINE.secret, ...extra }, ...(now && { now }) });
  await new Promise((r) => mock.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${mock.server.address().port}`;
  const close = () => new Promise((r) => mock.server.close(r));
  return { ...mock, base, close };
}
const json = (method, base, path, body, headers = {}) =>
  fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body), redirect: 'manual' });

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url'), state: randomBytes(32).toString('base64url') };
}
/** The picker's POST: what a click on a person does. Returns the callback URL's code. */
async function pick(mock, user, p, headers = {}) {
  const form = new URLSearchParams({ user: user.id, challenge: p.challenge, state: p.state, return: `${AI_WEB}/masuk/callback` });
  const res = await fetch(`${mock.base}/ai/masuk`, { method: 'POST', body: form, redirect: 'manual', headers });
  assert.equal(res.status, 303);
  const to = new URL(res.headers.get('location'));
  assert.equal(`${to.origin}${to.pathname}`, `${AI_WEB}/masuk/callback`);
  assert.equal(to.searchParams.get('state'), p.state);
  return { code: to.searchParams.get('code'), res };
}
const user = (role, extra = {}) => fixtures.users.find((u) => u.role === role && Object.entries(extra).every(([k, v]) => u[k] === v) && (extra.enrolmentRequired || !u.enrolmentRequired) && (extra.suspended || !u.suspended));

async function jwks(mock) {
  const body = await (await fetch(`${mock.base}/auth/api/v1/auth/jwks`)).json();
  return body.keys;
}
/** Checked the way the AI web's token.ts does it. */
function verifyToken(token, keys) {
  const [h, b, s] = token.split('.');
  const head = JSON.parse(Buffer.from(h, 'base64url').toString());
  assert.equal(head.alg, 'ES256');
  const jwk = keys.find((k) => k.kid === head.kid);
  assert.ok(jwk, 'the token names a published key');
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, format: 'jwk' });
  const sig = Buffer.from(s, 'base64url');
  assert.equal(sig.length, 64);
  assert.ok(verify('sha256', Buffer.from(`${h}.${b}`), { key, dsaEncoding: 'ieee-p1363' }, sig), 'signature');
  return JSON.parse(Buffer.from(b, 'base64url').toString());
}

test('the contracts: routes, patterns and shapes the mock serves', async () => {
  for (const path of ['/auth/api/v1/auth/jwks', '/auth/api/v1/auth/handoff/token', '/auth/api/v1/auth/machine/token']) {
    assert.ok(auth.paths[path], `${path} is in auth.openapi.json`);
  }
  assert.ok(notifications.paths['/crm/api/v1/notifications/external/franchise-application-submitted']);
  const handoff = auth.paths['/auth/api/v1/auth/handoff/token'].post.requestBody.content['application/json'].schema.properties;
  assert.equal(PATTERNS.code, handoff.code.pattern);
  assert.equal(PATTERNS.codeVerifier, handoff.codeVerifier.pattern);
  assert.equal(PATTERNS.totp, handoff.totp.pattern);
  assert.equal(PATTERNS.recoveryCode, handoff.recoveryCode.pattern);
  const notify = notifications.components.schemas.FranchiseApplicationSubmittedNotify.properties;
  assert.equal(PATTERNS.eventId, notify.eventId.pattern);
  assert.equal(PATTERNS.place, notify.city.pattern);
  assert.equal(PATTERNS.place, notify.province.pattern);
  assert.match(TOTP_CODE, new RegExp(PATTERNS.totp));
  assert.match(RECOVERY_CODE, new RegExp(PATTERNS.recoveryCode));

  const mock = await boot();
  try {
    // JWKS: every required field, only the constants the contract names.
    const keys = await jwks(mock);
    assert.equal(keys.length, 1);
    const need = auth.components.schemas.Jwks.properties.keys.items;
    for (const f of need.required) assert.ok(keys[0][f], `jwks key has ${f}`);
    assert.equal(keys[0].kty, need.properties.kty.const);
    assert.equal(keys[0].crv, need.properties.crv.const);
    assert.equal(keys[0].use, need.properties.use.const);
    assert.equal(keys[0].alg, need.properties.alg.const);

    // Token (200 of handoff and of machine): required fields and constants.
    const T = auth.components.schemas.Token;
    const p = pkce();
    const { code } = await pick(mock, user('SUPERVISOR'), p);
    const ok = await (await json('POST', mock.base, '/auth/api/v1/auth/handoff/token', { code, codeVerifier: p.verifier })).json();
    for (const f of T.required) assert.ok(ok[f] !== undefined, `token has ${f}`);
    assert.equal(ok.tokenType, T.properties.tokenType.const);
    assert.equal(ok.expiresIn, T.properties.expiresIn.const);
    const m = await (await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).json();
    for (const f of T.required) assert.ok(m[f] !== undefined, `machine token has ${f}`);
    assert.equal(m.expiresIn, T.properties.expiresIn.const);

    // Every status the mock answers on handoff is one the contract documents.
    const documented = new Set(Object.keys(auth.paths['/auth/api/v1/auth/handoff/token'].post.responses));
    for (const s of [200, 401, 403, 422, 429, 503]) assert.ok(documented.has(String(s)), `handoff documents ${s}`);
    // 400 is the framework's validation answer, not listed; the mock answers it for a bad body.
    const bad = await json('POST', mock.base, '/auth/api/v1/auth/handoff/token', { code: 'x', codeVerifier: 'y' });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).code, 'VALIDATION_ERROR');
  } finally {
    await mock.close();
  }
});

test('sign-in end to end, and the code is single use', async () => {
  const mock = await boot();
  try {
    const p = pkce();
    const person = user('MANAGER');
    const { code } = await pick(mock, person, p);
    assert.match(code, new RegExp(PATTERNS.code));
    const res = await json('POST', mock.base, '/auth/api/v1/auth/handoff/token', { code, codeVerifier: p.verifier });
    assert.equal(res.status, 200);
    const claims = verifyToken((await res.json()).accessToken, await jwks(mock));
    assert.equal(claims.iss, 'hydromart-auth');
    assert.equal(claims.aud, 'hydromart-ai');
    assert.equal(claims.sub, person.id);
    assert.equal(claims.role, 'MANAGER');
    assert.equal(claims.depotId, person.depotId);
    assert.ok(claims.exp > Date.now() / 1000 && claims.exp - claims.nbf === 900);
    // Spent at first use.
    const again = await json('POST', mock.base, '/auth/api/v1/auth/handoff/token', { code, codeVerifier: p.verifier });
    assert.equal(again.status, 401);
    assert.equal((await again.json()).code, 'AUTH_HANDOFF_INVALID');
  } finally {
    await mock.close();
  }
});

test('a wrong verifier spends the code; an unknown return address is refused', async () => {
  const mock = await boot();
  try {
    const p = pkce();
    const { code } = await pick(mock, user('HR'), p);
    const wrong = await json('POST', mock.base, '/auth/api/v1/auth/handoff/token', { code, codeVerifier: pkce().verifier });
    assert.equal(wrong.status, 401);
    const right = await json('POST', mock.base, '/auth/api/v1/auth/handoff/token', { code, codeVerifier: p.verifier });
    assert.equal(right.status, 401, 'spent, right verifier or wrong');

    const q = new URLSearchParams({ challenge: p.challenge, state: p.state, return: 'https://evil.example/masuk/callback' });
    assert.equal((await fetch(`${mock.base}/ai/masuk?${q}`)).status, 400);
    q.set('return', `${AI_WEB}/masuk/callback`);
    q.set('state', 'short');
    assert.equal((await fetch(`${mock.base}/ai/masuk?${q}`)).status, 400);
  } finally {
    await mock.close();
  }
});

test('the picker lists one person per role and continues without a click for the same person', async () => {
  const mock = await boot();
  try {
    const p = pkce();
    const q = new URLSearchParams({ challenge: p.challenge, state: p.state, return: `${AI_WEB}/masuk/callback` });
    const html = await (await fetch(`${mock.base}/ai/masuk?${q}`)).text();
    for (const role of ['STAFF_DEPOT', 'KEPALA_DEPOT', 'ASSISTANT_SUPERVISOR', 'SUPERVISOR', 'MANAGER', 'DIREKTUR', 'FRANCHISE_OWNER', 'HEAD_OFFICE', 'FINANCE', 'HR', 'MARKETING', 'SUPER_ADMIN', 'CUSTOMER']) {
      assert.ok(html.includes(`<small>${role}</small>`), `picker has ${role}`);
    }
    assert.ok(html.includes(TOTP_CODE));
    const { res } = await pick(mock, user('MARKETING'), p);
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const next = pkce();
    const q2 = new URLSearchParams({ challenge: next.challenge, state: next.state, return: `${AI_WEB}/masuk/callback` });
    const quiet = await fetch(`${mock.base}/ai/masuk?${q2}`, { redirect: 'manual', headers: { cookie, referer: `${AI_WEB}/masuk` } });
    assert.equal(quiet.status, 303, 'the AI web sent the same person again: no click');
    q2.set('pick', '1');
    const shown = await fetch(`${mock.base}/ai/masuk?${q2}`, { redirect: 'manual', headers: { cookie, referer: `${AI_WEB}/masuk` } });
    assert.equal(shown.status, 200);
  } finally {
    await mock.close();
  }
});

test('the authenticator step: required, kept once, wrong code, ticket, recovery, lockout', async () => {
  const mock = await boot();
  const handoff = (body) => json('POST', mock.base, '/auth/api/v1/auth/handoff/token', body);
  try {
    const person = user('DIREKTUR');
    let p = pkce();
    let { code } = await pick(mock, person, p);
    let r = await handoff({ code, codeVerifier: p.verifier });
    assert.equal(r.status, 401);
    assert.equal((await r.json()).code, 'AUTH_TOTP_REQUIRED');
    // The same code and verifier again, now with the authenticator's code.
    r = await handoff({ code, codeVerifier: p.verifier, totp: TOTP_CODE });
    assert.equal(r.status, 200);
    const ok = await r.json();
    assert.match(ok.secondFactorTicket, /^[0-9]+[.][A-Za-z0-9_-]+$/);
    assert.equal(ok.secondFactorTicketExpiresIn, 43200);

    // With the ticket the next sign-in needs no code.
    p = pkce();
    ({ code } = await pick(mock, person, p));
    r = await handoff({ code, codeVerifier: p.verifier, secondFactorTicket: ok.secondFactorTicket });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).secondFactorTicket, undefined);
    // A ticket is the person's own.
    p = pkce();
    ({ code } = await pick(mock, user('FINANCE'), p));
    r = await handoff({ code, codeVerifier: p.verifier, secondFactorTicket: ok.secondFactorTicket });
    assert.equal((await r.json()).code, 'AUTH_TOTP_REQUIRED');

    // The recovery code works too.
    p = pkce();
    ({ code } = await pick(mock, user('HEAD_OFFICE'), p));
    r = await handoff({ code, codeVerifier: p.verifier, recoveryCode: RECOVERY_CODE });
    assert.equal(r.status, 200);

    // Five wrong codes lock the person.
    const target = user('SUPER_ADMIN');
    for (let i = 0; i < 5; i += 1) {
      p = pkce();
      ({ code } = await pick(mock, target, p));
      r = await handoff({ code, codeVerifier: p.verifier, totp: '000000' });
      assert.equal(r.status, 422);
      assert.equal((await r.json()).code, 'AUTH_TOTP_INVALID');
    }
    p = pkce();
    ({ code } = await pick(mock, target, p));
    r = await handoff({ code, codeVerifier: p.verifier, totp: TOTP_CODE });
    assert.equal(r.status, 429);
    const locked = await r.json();
    assert.equal(locked.code, 'AUTH_TOTP_LOCKED');
    assert.ok(locked.details.retryAfterSeconds > 0);
  } finally {
    await mock.close();
  }
});

test('the failure fixtures answer with the codes the AI web maps', async () => {
  const mock = await boot();
  try {
    const cases = [
      [user('CUSTOMER'), 403, 'AUTH_HANDOFF_STAFF_ONLY'],
      [user('STAFF_DEPOT', { suspended: true }), 403, 'AUTH_ACCOUNT_SUSPENDED'],
      [user('FINANCE', { enrolmentRequired: true }), 403, 'AUTH_TOTP_ENROLMENT_REQUIRED'],
    ];
    for (const [person, status, code] of cases) {
      const p = pkce();
      const c = (await pick(mock, person, p)).code;
      const r = await json('POST', mock.base, '/auth/api/v1/auth/handoff/token', { code: c, codeVerifier: p.verifier });
      assert.equal(r.status, status);
      assert.equal((await r.json()).code, code);
    }
  } finally {
    await mock.close();
  }
});

test('the kill switch empties the key set and turns tokens off, and back', async () => {
  const mock = await boot();
  try {
    assert.equal((await jwks(mock)).length, 1);
    assert.equal((await fetch(`${mock.base}/_mock/kill`, { method: 'POST', redirect: 'manual' })).status, 303);
    assert.deepEqual(await jwks(mock), []);
    const p = pkce();
    const { code } = await pick(mock, user('MANAGER'), p);
    const r = await json('POST', mock.base, '/auth/api/v1/auth/handoff/token', { code, codeVerifier: p.verifier });
    assert.equal(r.status, 503);
    assert.equal((await r.json()).code, 'AUTH_EXTERNAL_TOKENS_OFF');
    assert.equal((await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).status, 503);
    await fetch(`${mock.base}/_mock/kill`, { method: 'POST', redirect: 'manual' });
    assert.equal((await jwks(mock)).length, 1);
  } finally {
    await mock.close();
  }
});

test('n8n: machine token, then the franchise notification, idempotent, validated, failing on GAGAL', async () => {
  const mock = await boot();
  const note = (token, body, extra = {}) =>
    json('POST', mock.base, '/crm/api/v1/notifications/external/franchise-application-submitted', body, { authorization: `Bearer ${token}`, 'x-workflow': 'wf', ...extra });
  try {
    assert.equal((await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: 'x'.repeat(64) })).status, 401);
    const { accessToken } = await (await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).json();
    const claims = verifyToken(accessToken, await jwks(mock));
    assert.equal(claims.aud, 'hydromart-machine');
    assert.deepEqual(claims.scopes, [
      'franchiseApplicationNotify', 'morningSummaryNotify', 'aiAccessRequestNotify', 'customerReminderNotify', 'maintenanceDueNotify',
      'salesReportNotify', 'aiLeadNotify', 'aiAgentNotify', 'aiCsNotify', 'orderStatusByPhone', 'complianceDueNotify', 'qualityHoldNotify', 'waOptOutSync', 'partnerBillRemind',
      'orderViaWhatsApp', 'aiReadAgent',
    ]);

    const applicationId = randomUUID();
    const body = { eventId: `franchise.application_submitted:${applicationId}`, applicationId, city: 'Bekasi', province: 'Jawa Barat' };
    const first = await note(accessToken, body);
    assert.equal(first.status, 200);
    const { id } = await first.json();
    assert.match(id, /^[0-9a-f-]{36}$/);
    const replay = await note(accessToken, { ...body, eventId: body.eventId.toUpperCase().replace('FRANCHISE.APPLICATION_SUBMITTED', 'franchise.application_submitted') });
    assert.equal((await replay.json()).id, id, 'same eventId, same notification');
    assert.equal(mock.state.calls.notifications.length, 1);

    assert.equal((await note(accessToken, { ...body, extra: 1 })).status, 400);
    assert.equal((await note(accessToken, { ...body, applicationId: randomUUID() })).status, 400);
    assert.equal((await note(accessToken, { ...body, city: '12345' })).status, 400);
    const other = randomUUID();
    assert.equal((await note(accessToken, { eventId: `franchise.application_submitted:${other}`, applicationId: other, city: 'GAGAL', province: 'Jawa Barat' })).status, 500);
    // A person's token is not a machine's, and nothing at all is not a token.
    const p = pkce();
    const { code } = await pick(mock, user('SUPER_ADMIN'), p);
    const human = await (await json('POST', mock.base, '/auth/api/v1/auth/handoff/token', { code, codeVerifier: p.verifier, totp: TOTP_CODE })).json();
    assert.equal((await note(human.accessToken, body)).status, 401);
    assert.equal((await note('nope', body)).status, 401);
  } finally {
    await mock.close();
  }
});

test('n8n: the morning summary needs the machine scope and the Jakarta date of today', async () => {
  const mock = await boot();
  const send = (token, body) =>
    json('POST', mock.base, '/crm/api/v1/notifications/external/morning-summary', body, token ? { authorization: `Bearer ${token}` } : {});
  try {
    const { accessToken } = await (await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).json();
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
    const ok = await send(accessToken, { eventId: `morning-summary:${date}`, date });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { date, recipients: 0, notified: 0, nothingWaiting: 0, whatsapp: 'pending' });
    assert.equal((await send(accessToken, { eventId: 'morning-summary:2020-01-01', date: '2020-01-01' })).status, 400);
    assert.equal((await send(accessToken, { eventId: `morning-summary:${date}`, date: '2020-01-01' })).status, 400);
    assert.equal((await send(accessToken, { eventId: `morning-summary:${date}`, date, extra: 1 })).status, 400);
    assert.equal((await send(accessToken, { eventId: `morning-summary:${date}` })).status, 400);
    const p = pkce();
    const { code } = await pick(mock, user('SUPER_ADMIN'), p);
    const human = await (await json('POST', mock.base, '/auth/api/v1/auth/handoff/token', { code, codeVerifier: p.verifier, totp: TOTP_CODE })).json();
    assert.equal((await send(human.accessToken, { eventId: `morning-summary:${date}`, date })).status, 401);
    assert.equal((await send('nope', { eventId: `morning-summary:${date}`, date })).status, 401);
    assert.equal((await send(null, { eventId: `morning-summary:${date}`, date })).status, 401);
  } finally {
    await mock.close();
  }
});

test('the morning summary day is Jakarta’s, not UTC’s: 17:30Z on 24 Nov is 25 Nov', async () => {
  const mock = await boot({}, () => Date.parse('2026-11-24T17:30:00Z'));
  const send = (token, date) =>
    json('POST', mock.base, '/crm/api/v1/notifications/external/morning-summary', { eventId: `morning-summary:${date}`, date }, { authorization: `Bearer ${token}` });
  try {
    const { accessToken } = await (await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).json();
    assert.equal((await send(accessToken, '2026-11-25')).status, 200);
    assert.equal((await send(accessToken, '2026-11-24')).status, 400);
  } finally {
    await mock.close();
  }
});

test('n8n: customer reminders and the maintenance sweep need the machine token, today in Jakarta and nothing else', async () => {
  // 17:30Z on 25 Nov is 26 Nov in Jakarta: the mock's clock, so the date never straddles midnight.
  const mock = await boot({}, () => Date.parse('2026-11-25T17:30:00Z'));
  const send = (route, token, body) =>
    json('POST', mock.base, `/crm/api/v1/notifications/external/${route}`, body, token ? { authorization: `Bearer ${token}`, 'x-workflow': 'wf' } : {});
  const s = notifications.components.schemas;
  try {
    for (const route of ['customer-reminders', 'maintenance-due']) {
      assert.deepEqual(notifications.paths[`/crm/api/v1/notifications/external/${route}`].post.security, [{ machineToken: [] }]);
    }
    assert.deepEqual(REMINDER_KINDS, s.CustomerReminderTrigger.properties.kind.enum);
    const { accessToken } = await (await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).json();
    const date = '2026-11-26';
    for (const kind of REMINDER_KINDS) {
      const ok = await send('customer-reminders', accessToken, { kind, date });
      assert.equal(ok.status, 200);
      const body = await ok.json();
      assert.deepEqual(body, { kind, date, candidates: 0, truncated: false, notified: 0, skipped: 0, whatsapp: 'pending' });
      assert.deepEqual(Object.keys(body).sort(), [...s.CustomerReminderResult.required].sort());
    }
    const due = await send('maintenance-due', accessToken, { date });
    assert.equal(due.status, 200);
    const dueBody = await due.json();
    assert.deepEqual(dueBody, { date, depots: 0, items: 0, notified: 0, remindLater: 0, whatsapp: 'pending' });
    assert.deepEqual(Object.keys(dueBody).sort(), [...s.MaintenanceDueResult.required].sort());
    assert.deepEqual(mock.state.calls.notifications.map((n) => n.eventId), [
      ...REMINDER_KINDS.map((k) => `customerReminderNotify:${k}:${date}`), `maintenanceDueNotify:${date}`,
    ]);

    for (const bad of [{ kind: 'NOPE', date }, { kind: 'UNPAID_ORDER', date: '2020-01-01' }, { kind: 'UNPAID_ORDER' }, { kind: 'UNPAID_ORDER', date, extra: 1 }, { date }, { kind: null, date }]) {
      assert.equal((await send('customer-reminders', accessToken, bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await send('customer-reminders', accessToken, { kind: 'UNPAID_ORDER', date: '2026-11-25' })).status, 400, 'the UTC day is not today');
    for (const bad of [{ date: '2020-01-01' }, { date: '2026-11-25' }, {}, { date, kind: 'UNPAID_ORDER' }]) {
      assert.equal((await send('maintenance-due', accessToken, bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await json('POST', mock.base, '/crm/api/v1/notifications/external/maintenance-due', [date], { authorization: `Bearer ${accessToken}` })).status, 400);
    const p = pkce();
    const { code } = await pick(mock, user('SUPER_ADMIN'), p);
    const human = await (await json('POST', mock.base, '/auth/api/v1/auth/handoff/token', { code, codeVerifier: p.verifier, totp: TOTP_CODE })).json();
    for (const [route, body] of [['customer-reminders', { kind: 'UNPAID_ORDER', date }], ['maintenance-due', { date }]]) {
      assert.equal((await send(route, human.accessToken, body)).status, 401);
      assert.equal((await send(route, null, body)).status, 401);
    }
  } finally {
    await mock.close();
  }
});

test('n8n: the compliance sweep and the quality hold relay need their machine scopes and the contract body', async () => {
  const mock = await boot({}, () => Date.parse('2026-11-25T17:30:00Z'));
  const send = (route, token, body) =>
    json('POST', mock.base, `/crm/api/v1/notifications/external/${route}`, body, token ? { authorization: `Bearer ${token}`, 'x-workflow': 'wf' } : {});
  const s = notifications.components.schemas;
  try {
    for (const route of ['compliance-due', 'quality-hold']) {
      assert.deepEqual(notifications.paths[`/crm/api/v1/notifications/external/${route}`].post.security, [{ machineToken: [] }]);
    }
    const { accessToken } = await (await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).json();
    const due = await send('compliance-due', accessToken, { date: '2026-11-26' });
    assert.equal(due.status, 200);
    assert.deepEqual(Object.keys(await due.json()).sort(), [...s.ComplianceDueResult.required].sort());
    assert.equal((await send('compliance-due', accessToken, { date: '2026-11-25' })).status, 400);

    const event = { holdDepotId: randomUUID(), status: 'ACTIVE', changedAt: '2026-11-27T03:15:00.000Z' };
    assert.deepEqual(s.QualityHoldTrigger.properties.status.enum, ['ACTIVE', 'ENDED']);
    assert.deepEqual(Object.keys(s.QualityHoldTrigger.properties).sort(), Object.keys(event).sort());
    const ok = await send('quality-hold', accessToken, event);
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.deepEqual(body, { notified: 0, stale: true });
    assert.ok(Object.keys(body).every((k) => k in s.QualityHoldResult.properties));
    for (const bad of [{ ...event, holdDepotId: 'x' }, { ...event, depotId: event.holdDepotId, holdDepotId: undefined }, { ...event, status: 'GONE' }, { ...event, changedAt: 'yesterday' }, { ...event, extra: 1 }, {}]) {
      assert.equal((await send('quality-hold', accessToken, bad)).status, 400, JSON.stringify(bad));
    }
    const p = pkce();
    const { code } = await pick(mock, user('SUPER_ADMIN'), p);
    const human = await (await json('POST', mock.base, '/auth/api/v1/auth/handoff/token', { code, codeVerifier: p.verifier, totp: TOTP_CODE })).json();
    assert.equal((await send('quality-hold', human.accessToken, event)).status, 401);
    assert.equal((await send('quality-hold', null, event)).status, 401);
  } finally {
    await mock.close();
  }
});

test('n8n: the open partner bills read needs the partnerBillRemind scope and answers an empty list', async () => {
  const mock = await boot();
  const open = (token) =>
    json('GET', mock.base, '/payout/api/v1/external/partner-bills/open', undefined, token ? { authorization: `Bearer ${token}` } : {});
  try {
    const { accessToken } = await (await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).json();
    const ok = await open(accessToken);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), []);
    const p = pkce();
    const { code } = await pick(mock, user('SUPER_ADMIN'), p);
    const human = await (await json('POST', mock.base, '/auth/api/v1/auth/handoff/token', { code, codeVerifier: p.verifier, totp: TOTP_CODE })).json();
    assert.equal((await open(human.accessToken)).status, 401);
    assert.equal((await open(null)).status, 401);
  } finally {
    await mock.close();
  }
});

test('n8n: the weekly Sales report trigger and the agent notice need their machine scopes and the contract body', async () => {
  // 25 Nov 2026 is a Wednesday: the week that just ended began Monday 16 Nov (9 days back).
  const mock = await boot({}, () => Date.parse('2026-11-25T03:00:00Z'));
  const send = (route, token, body) =>
    json('POST', mock.base, `/crm/api/v1/notifications/external/${route}`, body, token ? { authorization: `Bearer ${token}`, 'x-workflow': 'wf' } : {});
  const s = notifications.components.schemas;
  try {
    for (const route of ['sales-weekly-ready', 'ai-agent-notice']) {
      assert.deepEqual(notifications.paths[`/crm/api/v1/notifications/external/${route}`].post.security, [{ machineToken: [] }]);
    }
    assert.deepEqual(AGENT_NOTICE_KINDS, s.AiAgentNoticeTrigger.properties.kind.enum);
    const { accessToken } = await (await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).json();
    const entity = randomUUID();
    const ok = await send('sales-weekly-ready', accessToken, { eventId: 'sales-weekly:2026-11-16', weekStart: '2026-11-16', legalEntityIds: [entity] });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.deepEqual(Object.keys(body).sort(), [...s.SalesWeeklyReadyResult.required].sort());
    assert.equal(body.whatsapp, 'pending');
    for (const bad of [
      { eventId: 'sales-weekly:2026-11-23', weekStart: '2026-11-23', legalEntityIds: [entity] }, // this week, not the one that ended
      { eventId: 'sales-weekly:2026-11-17', weekStart: '2026-11-17', legalEntityIds: [entity] }, // not a Monday
      { eventId: 'sales-weekly:2026-11-09', weekStart: '2026-11-09', legalEntityIds: [entity] }, // too old
      { eventId: 'sales-weekly:2026-11-16', weekStart: '2026-11-23', legalEntityIds: [entity] }, // eventId of another week
      { eventId: 'sales-weekly:2026-11-16', weekStart: '2026-11-16', legalEntityIds: [] },
      { eventId: 'sales-weekly:2026-11-16', weekStart: '2026-11-16', legalEntityIds: [entity, entity] },
      { eventId: 'sales-weekly:2026-11-16', weekStart: '2026-11-16', legalEntityIds: ['nope'] },
      { eventId: 'sales-weekly:2026-11-16', weekStart: '2026-11-16', legalEntityIds: [entity], extra: 1 },
    ]) {
      assert.equal((await send('sales-weekly-ready', accessToken, bad)).status, 400, JSON.stringify(bad));
    }
    const notice = { eventId: 'agent-flag:7c1f0f64', agentId: 'keuangan', agentName: 'Agen Keuangan', kind: 'FLAG', bossRole: 'FINANCE' };
    const n = await send('ai-agent-notice', accessToken, notice);
    assert.equal(n.status, 200);
    assert.deepEqual(await n.json(), { recipients: 0, notified: 0, whatsapp: 'pending' });
    for (const bad of [{ ...notice, kind: 'NOPE' }, { ...notice, agentId: 'Keuangan' }, { ...notice, agentName: 'x'.repeat(41) }, { ...notice, depotId: 'x' }, { ...notice, bossRole: '1x' }, { agentId: 'keuangan' }]) {
      assert.equal((await send('ai-agent-notice', accessToken, bad)).status, 400, JSON.stringify(bad));
    }
    const p = pkce();
    const { code } = await pick(mock, user('SUPER_ADMIN'), p);
    const human = await (await json('POST', mock.base, '/auth/api/v1/auth/handoff/token', { code, codeVerifier: p.verifier, totp: TOTP_CODE })).json();
    for (const [route, b] of [['sales-weekly-ready', { eventId: 'sales-weekly:2026-11-16', weekStart: '2026-11-16', legalEntityIds: [entity] }], ['ai-agent-notice', notice]]) {
      assert.equal((await send(route, human.accessToken, b)).status, 401);
      assert.equal((await send(route, null, b)).status, 401);
    }
  } finally {
    await mock.close();
  }
});

test('n8n: the form lead notice needs aiLeadNotify, the contract body and an eventId that matches its kind', async () => {
  const mock = await boot();
  const send = (token, body) =>
    json('POST', mock.base, '/crm/api/v1/notifications/external/ai-lead-notice', body, token ? { authorization: `Bearer ${token}`, 'x-workflow': 'wf' } : {});
  const s = notifications.components.schemas;
  try {
    assert.deepEqual(notifications.paths['/crm/api/v1/notifications/external/ai-lead-notice'].post.security, [{ machineToken: [] }]);
    assert.deepEqual(LEAD_NOTICE_KINDS, s.AiLeadNoticeTrigger.properties.kind.enum);
    const { accessToken } = await (await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).json();
    const prospectId = randomUUID();
    const notice = { eventId: `ai-lead:${prospectId}`, kind: 'NEW', prospectId, legalEntityId: randomUUID(), city: 'Bekasi', province: 'Jawa Barat' };
    const ok = await send(accessToken, notice);
    assert.equal(ok.status, 200);
    assert.deepEqual(Object.keys(await ok.json()).sort(), [...s.AiLeadNoticeResult.required].sort());
    const overdue = { ...notice, kind: 'ESCALATE', eventId: `ai-lead-overdue:${prospectId}:ESCALATE`, picAccountId: randomUUID() };
    assert.equal((await send(accessToken, overdue)).status, 200);
    for (const bad of [
      { ...notice, kind: 'NOPE' },
      { ...notice, eventId: `ai-lead-overdue:${prospectId}:NEW` }, // the eventId of another kind
      { ...overdue, eventId: `ai-lead:${prospectId}` },
      { ...notice, city: 'www.example.com' }, // a link is not a place name
      { ...notice, phone: '0812' }, // nothing personal passes
      { ...notice, legalEntityId: 'nope' },
      { kind: 'NEW' },
    ]) {
      assert.equal((await send(accessToken, bad)).status, 400, JSON.stringify(bad));
    }
    const p = pkce();
    const { code } = await pick(mock, user('SUPER_ADMIN'), p);
    const human = await (await json('POST', mock.base, '/auth/api/v1/auth/handoff/token', { code, codeVerifier: p.verifier, totp: TOTP_CODE })).json();
    assert.equal((await send(human.accessToken, notice)).status, 401);
    assert.equal((await send(null, notice)).status, 401);
  } finally {
    await mock.close();
  }
});

test('the WhatsApp STOP list needs waOptOutSync, the contract paging and the contract body', async () => {
  const mock = await boot();
  const wa = contract('whatsapp');
  const path = '/crm/api/v1/whatsapp/opt-outs';
  const call = (method, token, body, query = '') =>
    json(method, mock.base, path + query, body, token ? { authorization: `Bearer ${token}` } : {});
  try {
    assert.deepEqual(wa.paths[path].get.security, [{ machineToken: [] }]);
    assert.deepEqual(wa.paths[path].post.security, [{ machineToken: [] }]);
    const { accessToken } = await (await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).json();
    const page = await call('GET', accessToken, undefined, '?after=1000&limit=500');
    assert.equal(page.status, 200);
    const body = await page.json();
    assert.deepEqual(Object.keys(body).sort(), [...wa.components.schemas.OptOutPage.required].sort());
    assert.equal(body.nextAfter, 1000);
    for (const q of ['?after=-1', '?limit=0', '?limit=501', '?after=x']) assert.equal((await call('GET', accessToken, undefined, q)).status, 400, q);
    const item = { eventId: 'wa2:7', phone: '081234567890', purpose: 'MARKETING', granted: false, recordedAt: '2026-11-29T01:00:00.000Z' };
    const ok = await call('POST', accessToken, { items: [item] });
    assert.equal(ok.status, 200);
    assert.deepEqual(Object.keys(await ok.json()).sort(), [...wa.components.schemas.OptOutPushResult.required].sort());
    for (const bad of [{ items: [] }, { items: [{ ...item, purpose: 'UTILITY' }] }, { items: [{ ...item, extra: 1 }] }, { items: [{ ...item, recordedAt: 'nope' }] }, {}]) {
      assert.equal((await call('POST', accessToken, bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await call('GET', null)).status, 401);
  } finally {
    await mock.close();
  }
});

test('the alarm webhook, the console, the reset and the health check', async () => {
  const mock = await boot();
  try {
    assert.equal((await json('POST', mock.base, '/alert', { text: 'x' })).status, 204);
    assert.equal(mock.state.calls.alerts.length, 1);
    assert.equal((await fetch(`${mock.base}/health`)).status, 200);
    const page = await (await fetch(`${mock.base}/_mock/`)).text();
    assert.ok(page.includes('/_mock/event') && page.includes('/_mock/kill'));
    await fetch(`${mock.base}/_mock/reset`, { method: 'POST', redirect: 'manual' });
    assert.equal(mock.state.calls.alerts.length, 0);
    assert.equal((await fetch(`${mock.base}/nowhere`)).status, 404);
  } finally {
    await mock.close();
  }
});

test('the event button signs the way hydromart does and posts it to the AI web', async () => {
  const seen = [];
  const { createServer } = await import('node:http');
  const ingress = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({ headers: req.headers, raw });
      res.writeHead(204).end();
    });
  });
  await new Promise((r) => ingress.listen(0, '127.0.0.1', r));
  const secret = randomBytes(32).toString('hex');
  const mock = await boot({ MOCK_HD_EVENT_SECRET: secret, MOCK_INGRESS_URL: `http://127.0.0.1:${ingress.address().port}/api/ingress/hd` });
  try {
    await fetch(`${mock.base}/_mock/event`, { method: 'POST', body: new URLSearchParams({ city: 'Depok' }), redirect: 'manual' });
    assert.equal(seen.length, 1);
    const { headers, raw } = seen[0];
    const { createHmac } = await import('node:crypto');
    const expect = 'sha256=' + createHmac('sha256', secret).update(`${headers['x-hydromart-timestamp']}.${raw}`).digest('hex');
    assert.equal(headers['x-hydromart-signature'], expect);
    const event = JSON.parse(raw);
    assert.equal(headers['x-hydromart-event'], 'franchise.application_submitted');
    assert.match(event.eventId, new RegExp(PATTERNS.eventId));
    assert.equal(event.data.city, 'Depok');
    assert.equal(mock.state.lastEvent.status, 204);
  } finally {
    await mock.close();
    await new Promise((r) => ingress.close(r));
  }
});

test('a key from the environment survives a restart, and no secret is in the repository files', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  const a = createMock({ env: { MOCK_SIGNING_KEY: key } });
  const b = createMock({ env: { MOCK_SIGNING_KEY: key } });
  assert.equal(a.jwk.kid, b.jwk.kid);
  assert.notEqual(createMock({}).jwk.kid, a.jwk.kid, 'without a key a fresh one is made');
  for (const f of ['server.mjs', 'fixtures.json']) {
    const text = readFileSync(new URL(`../infra/aiweb-staging/mock/${f}`, import.meta.url), 'utf8');
    assert.ok(!/BEGIN [A-Z ]*PRIVATE KEY/.test(text), `${f} holds no private key`);
    assert.ok(!/investor/i.test(text), `${f}: say calon mitra`);
  }
});

test('the event signature matches the contract test vector', () => {
  const v = events.info['x-hydromart-signature-test-vector'] ?? events['x-hydromart-signature-test-vector'];
  assert.ok(v, 'events.openapi.json carries the vector');
  assert.equal(signEvent(v.secret, v.timestamp, v.body), v.signature);
});

test('the console refuses cross-site posts, changes nothing on GET, and cannot be framed', async () => {
  const mock = await boot();
  const post = (path, headers) => fetch(`${mock.base}${path}`, { method: 'POST', redirect: 'manual', headers });
  try {
    for (const path of ['/_mock/kill', '/_mock/reset', '/_mock/event']) {
      assert.equal((await post(path, { 'sec-fetch-site': 'cross-site' })).status, 403, `${path} cross-site`);
      assert.equal((await post(path, { 'sec-fetch-site': 'same-site' })).status, 403, `${path} same-site`);
      assert.equal((await post(path, { origin: 'https://evil.example' })).status, 403, `${path} other origin`);
      assert.equal((await post(path, { origin: 'null' })).status, 403, `${path} null origin`);
    }
    assert.equal(mock.state.killed, false);
    // A same-origin browser post and a plain client both work.
    const host = new URL(mock.base).host;
    assert.equal((await post('/_mock/kill', { 'sec-fetch-site': 'same-origin', origin: `http://${host}` })).status, 303);
    assert.equal(mock.state.killed, true);
    assert.equal((await post('/_mock/kill', {})).status, 303);
    assert.equal(mock.state.killed, false);
    // The picker's post is guarded the same way.
    assert.equal((await post('/ai/masuk', { 'sec-fetch-site': 'cross-site' })).status, 403);
    // No GET changes state.
    for (const path of ['/_mock/kill', '/_mock/reset', '/_mock/event']) {
      assert.equal((await fetch(`${mock.base}${path}`)).status, 404);
    }
    assert.equal(mock.state.killed, false);
    const page = await fetch(`${mock.base}/_mock/`);
    assert.equal(page.headers.get('content-security-policy'), "frame-ancestors 'none'");
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
  } finally {
    await mock.close();
  }
});

test('logs and maps stay bounded, and an oversize body is answered', async () => {
  const mock = await boot();
  try {
    for (let i = 0; i < 260; i += 1) await json('POST', mock.base, '/alert', { text: 'x'.repeat(50_000) });
    assert.equal(mock.state.calls.alerts.length, 200);
    assert.ok(JSON.stringify(mock.state.calls.alerts[0]).length < 200, 'a summary, not the body');

    const { accessToken } = await (await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).json();
    const note = () => {
      const id = randomUUID();
      return json('POST', mock.base, '/crm/api/v1/notifications/external/franchise-application-submitted',
        { eventId: `franchise.application_submitted:${id}`, applicationId: id, city: 'Bekasi', province: 'Jawa Barat' }, { authorization: `Bearer ${accessToken}` });
    };
    for (let i = 0; i < 10_100; i += 100) await Promise.all(Array.from({ length: 100 }, note));
    assert.equal(mock.state.calls.notifications.length, 200);
    assert.equal(mock.state.notified.size, 10_000);

    const big = await fetch(`${mock.base}/alert`, { method: 'POST', body: 'x'.repeat(70_000) });
    assert.equal(big.status, 413);
    assert.equal((await fetch(`${mock.base}/health`)).status, 200, 'still serving');
    assert.equal(mock.server.requestTimeout, 15_000);
    assert.ok(mock.server.headersTimeout <= 15_000);
  } finally {
    await mock.close();
  }
});

// ------------------------------------------------------------------ the read API and "Minta akses"
const read = contract('read');
const approvals = contract('approvals');
const READ_PATH = '/dashboard/api/v1/ai/read';
const WIB_DAY = (n) => new Date(Date.parse('2026-11-25T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
const FAKE_DEPOTS = fixtures.depots.map((d) => d.id);

async function tokenOf(mock, person) {
  const p = pkce();
  const { code } = await pick(mock, person, p);
  const r = await json('POST', mock.base, '/auth/api/v1/auth/handoff/token', { code, codeVerifier: p.verifier, totp: TOTP_CODE });
  return (await r.json()).accessToken;
}
const machineToken = async (mock) =>
  (await (await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).json()).accessToken;
const get = (mock, path, token) => fetch(`${mock.base}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });

/** The envelope, checked against the contract's required fields, enums and the metric's own unit. */
function assertEnvelope(body, group, metric) {
  const s = read.components.schemas;
  for (const f of s.AnswerEnvelope.required) assert.ok(body[f] !== undefined, `envelope has ${f}`);
  for (const f of s.Period.required) assert.ok(body.period[f] !== undefined, `period has ${f}`);
  assert.equal(body.period.timeZone, s.Period.properties.timeZone.enum[0]);
  assert.ok(s.Period.properties.unit.enum.includes(body.period.unit));
  for (const f of s.Scope.required) assert.ok(Array.isArray(body.scope[f]), `scope has ${f}`);
  assert.ok(s.AnswerEnvelope.properties.status.enum.includes(body.status));
  assert.ok(!Number.isNaN(Date.parse(body.asOf)));
  if (metric) {
    const spec = read.paths[`${READ_PATH}/${group}`].get['x-metrics'][metric];
    assert.ok(spec, `${metric} is a metric of ${group} in the contract`);
    assert.equal(body.unit, spec.unit);
    assert.equal(body.metricId, metric);
  }
}
const splitOf = (body) => {
  const s = read.components.schemas.DepotSplit;
  for (const f of s.required) assert.ok(body.value[f] !== undefined, `split has ${f}`);
  for (const row of body.value.byDepot) for (const f of s.properties.byDepot.items.required) assert.ok(row[f] !== undefined);
  return new Map(body.value.byDepot.map((r) => [r.depotId, r.value]));
};

test('the read API: scope, split and plain answers hold the contract, and follow the token', async () => {
  const mock = await boot();
  try {
    const hq = await tokenOf(mock, user('HR'));
    const scope = await (await get(mock, `${READ_PATH}/scope?period=day&date=2026-11-24`, hq)).json();
    assertEnvelope(scope, 'scope', null);
    assert.equal(scope.metricId, 'meta.scope');
    assert.equal(scope.unit, 'depot');
    assert.equal(scope.value, FAKE_DEPOTS.length);
    for (const d of scope.depots) for (const f of read.components.schemas.ScopeDepot.required) assert.ok(f in d, `depot has ${f}`);
    // HD-AK1b: the depot facts and the head's name; STG-04 has no head, the AI web then writes "Kepala depot belum tercatat"
    assert.deepEqual(scope.depots.map((d) => [d.ownershipType, d.lat, d.lng, d.headName]), fixtures.depots.map((d) => [d.ownershipType, d.lat, d.lng, d.headName]));
    assert.deepEqual(scope.depots.map((d) => d.headName === null), [false, false, false, true]);
    assert.ok(scope.depots.every((d) => typeof d.ownershipType === 'string' && typeof d.lat === 'number' && typeof d.lng === 'number'));
    assert.deepEqual(scope.depots.map((d) => d.depotId), FAKE_DEPOTS);
    assert.deepEqual(scope.scope.depotIds, FAKE_DEPOTS);
    // Every metric the AI web asks, split and not.
    const asks = [['money', 'P-01', 'day'], ['money', 'P-04', 'day'], ['money', 'P-07', 'day'], ['gallons', 'G-01', 'day'], ['customers', 'C-01', 'month']];
    for (const [group, metric, period] of asks) {
      const date = period === 'month' ? '2026-10-15' : '2026-11-24';
      const plain = await (await get(mock, `${READ_PATH}/${group}?metric=${metric}&period=${period}&date=${date}`, hq)).json();
      assertEnvelope(plain, group, metric);
      assert.equal(typeof plain.value, 'number');
      if (group === 'customers') {
        assert.equal(plain.period.from, '2026-10-01');
        assert.equal(plain.period.to, '2026-10-31');
        assert.equal((await get(mock, `${READ_PATH}/customers?metric=C-01&period=month&date=${date}&split=depot`, hq)).status, 400);
        continue;
      }
      const body = await (await get(mock, `${READ_PATH}/${group}?metric=${metric}&period=${period}&date=${date}&split=depot`, hq)).json();
      assertEnvelope(body, group, metric);
      const rows = splitOf(body);
      assert.deepEqual([...rows.keys()], FAKE_DEPOTS);
      assert.equal(body.value.total, plain.value, 'total is exactly the unsplit answer');
      assert.equal([...rows.values()].reduce((a, b) => a + b, 0), body.value.total);
      const again = await (await get(mock, `${READ_PATH}/${group}?metric=${metric}&period=${period}&date=${date}&split=depot`, hq)).json();
      assert.deepEqual(again.value, body.value, 'the same date, the same numbers');
    }
    // A week is the sum of its seven days.
    const week = await (await get(mock, `${READ_PATH}/money?metric=P-01&period=week&date=2026-11-24`, hq)).json();
    assert.equal(week.period.from, '2026-11-23');
    assert.equal(week.period.to, '2026-11-29');
    let sum = 0;
    for (let i = 23; i <= 29; i += 1) sum += (await (await get(mock, `${READ_PATH}/money?metric=P-01&period=day&date=2026-11-${i}`, hq)).json()).value;
    assert.equal(week.value, sum);

    // A depot-bound person reads only that depot.
    const depot = user('SUPERVISOR');
    const mine = await tokenOf(mock, depot);
    const one = await (await get(mock, `${READ_PATH}/scope?period=day&date=2026-11-24`, mine)).json();
    assert.deepEqual(one.depots.map((d) => d.depotId), [depot.depotId]);
    const split = await (await get(mock, `${READ_PATH}/money?metric=P-01&period=day&date=2026-11-24&split=depot`, mine)).json();
    assert.deepEqual([...splitOf(split).keys()], [depot.depotId]);
  } finally {
    await mock.close();
  }
});

test('the read API: "% dari biasanya" shows variety on any day, above 100 and below 100', async () => {
  const mock = await boot();
  try {
    const hq = await tokenOf(mock, user('HR'));
    const money = async (date) => splitOf(await (await get(mock, `${READ_PATH}/money?metric=P-01&period=day&date=${date}&split=depot`, hq)).json());
    for (let back = 0; back < 30; back += 1) {
      const yesterday = await money(WIB_DAY(-1 - back));
      const past = await Promise.all([1, 2, 3, 4].map((w) => money(WIB_DAY(-1 - back - 7 * w))));
      const pct = FAKE_DEPOTS.map((id) => (yesterday.get(id) / (past.reduce((a, m) => a + m.get(id), 0) / 4)) * 100);
      assert.ok(pct.some((p) => p > 100) && pct.some((p) => p < 100), `${WIB_DAY(-1 - back)}: ${pct.map((p) => p.toFixed(0))}`);
    }
  } finally {
    await mock.close();
  }
});

test('the read API: targets hold the contract, match P-01 and G-01 sums, and one depot has no target', async () => {
  const mock = await boot();
  try {
    const hq = await tokenOf(mock, user('HR'));
    const body = async (path) => (await get(mock, `${READ_PATH}/${path}`, hq)).json();
    for (const [metric, base, group] of [['T-01', 'P-01', 'money'], ['T-02', 'G-01', 'gallons'], ['T-03', 'P-04', 'money']]) {
      const q = `period=month&date=2026-10-15`;
      const split = await body(`targets?metric=${metric}&${q}&split=depot`);
      assertEnvelope(split, 'targets', metric);
      for (const f of ['target', 'actual', 'pct', 'byDepot']) assert.ok(split.value[f] !== undefined, `value has ${f}`);
      const baseSplit = await body(`${group}?metric=${base}&${q}&split=depot`);
      assert.equal(split.value.actual, baseSplit.value.total, 'actual is the base metric');
      assert.deepEqual(split.value.byDepot.map((r) => r.depotId), FAKE_DEPOTS);
      for (const r of split.value.byDepot) {
        for (const f of read.components.schemas.DepotSplit.properties.byDepot.items.required.filter((x) => x !== 'value')) assert.ok(r[f] !== undefined);
        assert.equal(r.actual, baseSplit.value.byDepot.find((b) => b.depotId === r.depotId).value);
      }
      const rows = split.value.byDepot;
      assert.equal(rows.at(-1).target, null, 'the last depot has no target');
      assert.equal(rows.at(-1).pct, null);
      assert.ok(rows.slice(0, -1).every((r) => r.target > 0 && r.pct === Math.round((r.actual / r.target) * 1000) / 10));
      assert.equal(split.value.target, null, 'no network target while a depot has none');
      assert.equal(split.value.pct, null);
      const plain = await body(`targets?metric=${metric}&${q}`);
      assert.equal(plain.status, 'belum_ada');
      assert.equal(plain.value, null);
      assert.ok(plain.reason);
    }
    // a depot-bound person reads only a depot that has a target: the plain answer is the whole cell
    const kepala = await tokenOf(mock, user('KEPALA_DEPOT'));
    const mine = await (await get(mock, `${READ_PATH}/targets?metric=T-01&period=month&date=2026-10-15`, kepala)).json();
    assert.equal(mine.status, 'ok');
    assert.deepEqual(Object.keys(mine.value), ['target', 'actual', 'pct']);
    assert.equal(mine.value.target, fixtures.depots[0].target['T-01']);
    // not a whole month: 400, like C-01
    for (const q of ['period=day&date=2026-10-15', 'period=week&date=2026-10-15', 'period=year&date=2026-10-15']) {
      assert.equal((await get(mock, `${READ_PATH}/targets?metric=T-01&${q}`, hq)).status, 400);
    }
    // a future month sums nothing (the running month's actual stops at today)
    const future = await (await get(mock, `${READ_PATH}/targets?metric=T-01&period=month&date=2999-01-15&split=depot`, hq)).json();
    assert.equal(future.status, 'ok');
    assert.equal(future.value.actual, 0);
    assert.deepEqual(future.value.byDepot.map((r) => r.pct), [0, 0, 0, null]);
    // T-04: actual is C-01 of a closed month, no split, held while the month is open
    const t4 = await body('targets?metric=T-04&period=month&date=2026-10-15');
    assertEnvelope(t4, 'targets', 'T-04');
    assert.equal(t4.status, 'belum_ada', 'STG-04 has no target, so no network target');
    const t4one = await (await get(mock, `${READ_PATH}/targets?metric=T-04&period=month&date=2026-10-15`, kepala)).json();
    assert.equal(t4one.value.target, fixtures.depots[0].target['T-04']);
    assert.equal(t4one.value.actual, (await (await get(mock, `${READ_PATH}/customers?metric=C-01&period=month&date=2026-10-15`, kepala)).json()).value);
    assert.equal((await get(mock, `${READ_PATH}/targets?metric=T-04&period=month&date=2026-10-15&split=depot`, hq)).status, 400);
    assert.equal((await body('targets?metric=T-04&period=month&date=2999-01-15')).status, 'ditahan');
    assert.equal((await get(mock, `${READ_PATH}/targets?metric=T-01&period=month&split=zone`, hq)).status, 400);
    assert.equal((await get(mock, `${READ_PATH}/targets?metric=T-01&period=month`)).status, 401);
  } finally {
    await mock.close();
  }
});

test('the read API: targets with no target anywhere are belum_ada, even split by depot', async () => {
  const f = structuredClone(fixtures);
  for (const d of f.depots) delete d.target;
  const dir = mkdtempSync(join(tmpdir(), 'mock-fx-'));
  writeFileSync(join(dir, 'fixtures.json'), JSON.stringify(f));
  const mock = createMock({ env: { MOCK_AI_WEB_URL: AI_WEB, MOCK_MACHINE_ID: MACHINE.id, MOCK_MACHINE_SECRET: MACHINE.secret }, fixturesPath: join(dir, 'fixtures.json') });
  await new Promise((r) => mock.server.listen(0, '127.0.0.1', r));
  mock.base = `http://127.0.0.1:${mock.server.address().port}`;
  try {
    const hq = await tokenOf(mock, user('HR'));
    const r = await (await get(mock, `${READ_PATH}/targets?metric=T-01&period=month&date=2026-10-15&split=depot`, hq)).json();
    assert.equal(r.status, 'belum_ada');
    assert.equal(r.value, null);
    assert.ok(r.reason);
  } finally {
    await new Promise((r) => mock.server.close(r));
    rmSync(dir, { recursive: true });
  }
});

test('the read API: visits, H-01, H-02, H-07 and the extra money metrics hold the contract (AI-21)', async () => {
  const mock = await boot({}, () => Date.parse('2026-12-10T03:00:00Z'));
  try {
    const hq = await tokenOf(mock, user('HEAD_OFFICE'));
    const q = (group, metric, rest = '') => get(mock, `${READ_PATH}/${group}?metric=${metric}${rest}`, hq);
    const month = '&period=month&date=2026-11-10';
    // V-01 / V-04: plain and split, total = sum
    for (const m of ['V-01', 'V-04']) {
      const plain = await (await q('visits', m, month)).json();
      assertEnvelope(plain, 'visits', m);
      const split = await (await q('visits', m, `${month}&split=depot`)).json();
      assert.equal(split.value.total, plain.value);
      assert.deepEqual([...splitOf(split).keys()], FAKE_DEPOTS);
    }
    // V-02: only per depot, null = never visited; V-03: totals and per depot
    const v2none = await (await q('visits', 'V-02')).json();
    assert.equal(v2none.status, 'belum_ada');
    const v2 = await (await q('visits', 'V-02', '&split=depot')).json();
    assertEnvelope(v2, 'visits', 'V-02');
    assert.equal(v2.value.byDepot.at(-1).days, null);
    const v3 = await (await q('visits', 'V-03', '&split=depot')).json();
    assert.deepEqual(v3.value.byDepot.map((r) => r.depotId), FAKE_DEPOTS);
    assert.equal(v3.value.overdue, v3.value.byDepot.reduce((a, r) => a + r.overdue, 0));
    // a role outside the visits group is refused; a depot-bound supervisor sees its own depot
    for (const role of ['FINANCE', 'HR', 'MARKETING', 'STAFF_DEPOT']) {
      const res = await get(mock, `${READ_PATH}/visits?metric=V-01`, await tokenOf(mock, user(role)));
      assert.equal(res.status, 200);
      const held = await res.json();
      assertEnvelope(held, 'visits', 'V-01');
      assert.equal(held.status, 'ditahan');
      assert.equal(held.value, null);
      assert.ok(held.reason);
    }
    const mine = await (await get(mock, `${READ_PATH}/visits?metric=V-03&split=depot`, await tokenOf(mock, user('SUPERVISOR')))).json();
    assert.equal(mine.value.byDepot.length, 1);
    // H-01 holds the depot of 2 and a neighbour; H-07 a plain percent, held for a group of 2
    const h1 = await (await q('hr', 'H-01', '&date=2026-12-10')).json();
    assertEnvelope(h1, 'hr', 'H-01');
    assert.deepEqual(h1.value.byDepot.map((r) => r.flag), [undefined, undefined, 'ditahan', 'kurang dari 3']);
    const h7 = await (await q('hr', 'H-07', month)).json();
    assertEnvelope(h7, 'hr', 'H-07');
    assert.equal(h7.value, 10.3);
    assert.equal((await q('hr', 'H-07', `${month}&split=depot`)).status, 400);
    const h2 = await (await q('hr', 'H-02', month)).json();
    assert.equal(h2.value.rate.status, 'ok');
    const open = await (await q('hr', 'H-07', '&period=month&date=2026-12-01')).json();
    assert.equal(open.status, 'belum_ada');
    // money extras: ditahan L-07, belum_ada L-08, split only where the contract says
    assert.equal((await (await q('money', 'L-07', month)).json()).status, 'ditahan');
    assert.equal((await (await q('money', 'L-08', month)).json()).status, 'belum_ada');
    assert.equal(typeof (await (await q('money', 'L-06', month)).json()).value, 'number');
    assertEnvelope(await (await q('money', 'U-04', `${month}&split=depot`)).json(), 'money', 'U-04');
    assert.equal((await q('money', 'P-03', `${month}&split=depot`)).status, 400);
    assert.equal((await q('money', 'P-03', month)).status, 200);
  } finally {
    await mock.close();
  }
});

test('the read API: day series, an order cut, C-01 per day, P-04, and P-08 / L-07 per depot (HD-AK1)', async () => {
  const mock = await boot({}, () => Date.parse('2026-12-10T03:00:00Z'));
  try {
    const hq = await tokenOf(mock, user('HEAD_OFFICE'));
    const ask = async (group, query, token = hq) => (await get(mock, `${READ_PATH}/${group}?${query}`, token)).json();
    const status = async (group, query, token = hq) => (await get(mock, `${READ_PATH}/${group}?${query}`, token)).status;
    const day = (metric, date, extra = '') => ask('money', `metric=${metric}&period=day&date=${date}${extra}`);

    // P-04 is a plain metric now: the contract names it, and it splits like P-01
    const p04 = await day('P-04', '2026-11-24');
    assertEnvelope(p04, 'money', 'P-04');
    assert.equal(typeof p04.value, 'number');
    const p04s = await day('P-04', '2026-11-24', '&split=depot');
    assert.equal(p04s.value.total, p04.value);

    // bucket=day: one entry per day, in date order, each the single-day answer; unit "range"
    const series = await ask('money', 'metric=P-01&bucket=day&from=2026-11-20&to=2026-11-24');
    assertEnvelope(series, 'money', 'P-01');
    assert.equal(series.period.unit, 'range');
    assert.deepEqual([series.period.from, series.period.to], ['2026-11-20', '2026-11-24']);
    assert.deepEqual(series.value.days.map((d) => d.date), ['2026-11-20', '2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24']);
    for (const d of series.value.days) assert.equal(d.value, (await day('P-01', d.date)).value);
    // with split: { date, total, byDepot } per day, the depots of the scope
    const split = await ask('money', 'metric=P-01&bucket=day&from=2026-11-23&to=2026-11-24&split=depot');
    for (const d of split.value.days) {
      const one = await day('P-01', d.date, '&split=depot');
      assert.equal(d.total, one.value.total);
      assert.deepEqual(d.byDepot.map((r) => r.depotId), FAKE_DEPOTS);
    }
    // every metric of the brief answers a series; a day not yet happened is belum_ada (today is 10 Dec here)
    for (const [group, metric] of [['money', 'P-04'], ['money', 'P-07'], ['money', 'U-04'], ['money', 'U-05'], ['gallons', 'G-01'], ['customers', 'C-01']]) {
      const body = await ask(group, `metric=${metric}&bucket=day&from=2026-12-09&to=2026-12-12`);
      assertEnvelope(body, group, metric);
      assert.equal(body.value.days.length, 4);
      assert.deepEqual(body.value.days.slice(2), [
        { date: '2026-12-11', status: 'belum_ada', reason: 'Hari ini belum terjadi.' },
        { date: '2026-12-12', status: 'belum_ada', reason: 'Hari ini belum terjadi.' },
      ]);
    }
    const nothing = await ask('money', 'metric=P-01&bucket=day&from=2026-12-11&to=2026-12-12');
    assert.equal(nothing.status, 'belum_ada');
    assert.equal(nothing.value, null);
    // 62 days at most
    assert.equal((await ask('money', 'metric=P-04&bucket=day&from=2026-10-01&to=2026-11-01')).value.days.length, 32);
    assert.equal(await status('money', 'metric=P-04&bucket=day&from=2026-09-23&to=2026-11-24'), 400);
    assert.equal((await ask('money', 'metric=P-04&bucket=day&from=2026-09-24&to=2026-11-24')).value.days.length, 62);
    // the refusals
    for (const q of [
      'metric=P-02&bucket=day&from=2026-11-20&to=2026-11-21', // not a series metric
      'metric=P-01&bucket=week&from=2026-11-20&to=2026-11-21',
      'metric=P-01&bucket=day&period=day&date=2026-11-20',
      'metric=P-01&bucket=day&from=2026-11-20',
      'metric=P-01&bucket=day&from=2026-11-22&to=2026-11-20',
    ]) assert.equal(await status('money', q), 400, q);
    assert.equal(await status('scope', 'period=day&date=2026-11-20&bucket=day'), 400);
    assert.equal(await status('money', 'metric=P-01&bucket=day&from=2026-11-20&to=2026-11-21&untilTime=09:30'), 400, 'bucket and untilTime do not mix');

    // untilTime: P-01 and P-04, period=day only; the share of the day grows with the clock
    const full = (await day('P-01', '2026-11-24')).value;
    const noon = await day('P-01', '2026-11-24', '&untilTime=12:00');
    assertEnvelope(noon, 'money', 'P-01');
    assert.equal(noon.label, 'hanya pesanan yang dibuat sebelum pukul 12:00 WIB');
    assert.ok(noon.value > 0 && noon.value < full);
    assert.equal((await day('P-01', '2026-11-24', '&untilTime=00:00')).value, 0);
    assert.ok((await day('P-01', '2026-11-24', '&untilTime=23:59')).value <= full);
    const cutSplit = await day('P-04', '2026-11-24', '&untilTime=12:00&split=depot');
    assert.equal(cutSplit.value.total, (await day('P-04', '2026-11-24', '&untilTime=12:00')).value);
    assert.equal((await day('P-01', '2026-11-24')).label, undefined, 'no cut, no label');
    for (const q of ['metric=P-07&period=day&untilTime=09:30', 'metric=P-01&period=month&untilTime=09:30', 'metric=P-01&untilTime=09:30', 'metric=P-01&period=day&untilTime=24:00', 'metric=P-01&period=day&untilTime=9:30', 'metric=P-01&period=day&untilTime=09:30:00']) {
      assert.equal(await status('money', q), 400, q);
    }

    // C-01: a day or a range of at most 7 days, "angka sementara"; a group of 1 or 2 is held back
    const c1 = await ask('customers', 'metric=C-01&period=day&date=2026-11-24');
    assertEnvelope(c1, 'customers', 'C-01');
    assert.equal(c1.status, 'ok');
    assert.match(c1.label, /^angka sementara/);
    const week = await ask('customers', 'metric=C-01&from=2026-11-18&to=2026-11-24');
    assert.equal(week.period.unit, 'range');
    assert.match(week.label, /^angka sementara/);
    let sum = 0;
    for (let i = 18; i <= 24; i += 1) sum += (await ask('customers', `metric=C-01&period=day&date=2026-11-${i}`)).value;
    assert.equal(week.value, sum, 'a range is the sum of its days');
    assert.equal(await status('customers', 'metric=C-01&from=2026-11-17&to=2026-11-24'), 400, '8 days');
    assert.equal(await status('customers', 'metric=C-01&period=week&date=2026-11-24'), 400);
    assert.equal(await status('customers', 'metric=C-01&period=day&date=2026-11-24&split=depot'), 400);
    assert.equal((await ask('customers', 'metric=C-01&period=month&date=2026-11-10')).label, undefined, 'a month keeps its answer');
    const kepala = await tokenOf(mock, user('KEPALA_DEPOT'));
    const seen = new Set();
    for (let i = 1; i <= 30; i += 1) {
      const a = await ask('customers', `metric=C-01&period=day&date=2026-11-${String(i).padStart(2, '0')}`, kepala);
      seen.add(a.status);
      if (a.status === 'ditahan') {
        assert.equal(a.value, null);
        assert.ok(a.reason);
      } else assert.ok(a.value === 0 || a.value >= 3);
    }
    assert.ok(seen.has('ditahan') && seen.has('ok'), 'one depot of 2 a day holds some days back: ' + [...seen]);
    const cSeries = await ask('customers', 'metric=C-01&bucket=day&from=2026-11-01&to=2026-11-30', kepala);
    assert.ok(cSeries.value.days.some((d) => d.status === 'ditahan') && cSeries.value.days.some((d) => d.value !== undefined));

    // P-08 per depot: app and counter, every depot once, the total being the unsplit answer
    const p08 = await ask('money', 'metric=P-08&period=month&date=2026-10-15');
    assertEnvelope(p08, 'money', 'P-08');
    assert.deepEqual(Object.keys(p08.value), ['app', 'counter']);
    const p08s = await ask('money', 'metric=P-08&period=month&date=2026-10-15&split=depot');
    assert.deepEqual(p08s.value.total, p08.value);
    assert.deepEqual(p08s.value.byDepot.map((r) => r.depotId), FAKE_DEPOTS);
    for (const k of ['app', 'counter']) {
      for (const field of ['orders', 'revenueIdr']) {
        assert.equal(p08s.value.byDepot.reduce((a, r) => a + r.value[k][field], 0), p08.value[k][field]);
      }
    }
    // L-07 is still held for the mock's people (payroll rule), and now accepts split instead of a 400
    const l07 = await ask('money', 'metric=L-07&period=month&date=2026-10-15&split=depot');
    assert.equal(l07.status, 'ditahan');
    assert.equal(await status('money', 'metric=P-03&period=month&date=2026-10-15&split=depot'), 400);
  } finally {
    await mock.close();
  }
});

test('the read API: refusals use the contract shape (401, 403, 404, 400)', async () => {
  const mock = await boot();
  try {
    const hq = await tokenOf(mock, user('HR'));
    const refusal = async (res, status, code) => {
      assert.equal(res.status, status);
      const body = await res.json();
      for (const f of read.components.schemas.Error.required) assert.ok(body[f] !== undefined, `error has ${f}`);
      assert.equal(body.code, code);
    };
    const money = `${READ_PATH}/money?period=day&date=2026-11-24`;
    await refusal(await get(mock, `${money}&metric=P-01`), 401, 'UNAUTHORIZED');
    await refusal(await get(mock, `${money}&metric=P-01`, 'nope'), 401, 'UNAUTHORIZED');
    await refusal(await get(mock, `${money}&metric=P-04`, await machineToken(mock)), 403, 'FORBIDDEN');
    await refusal(await get(mock, `${money}&metric=P-01`, await tokenOf(mock, user('FRANCHISE_OWNER'))), 403, 'FORBIDDEN');
    await refusal(await get(mock, `${money}&metric=G-01`, hq), 404, 'NOT_FOUND');
    await refusal(await get(mock, `${money}&metric=ZZ-99`, hq), 404, 'NOT_FOUND');
    await refusal(await get(mock, money, hq), 400, 'BAD_REQUEST');
    await refusal(await get(mock, `${READ_PATH}/money?metric=P-01&period=day&date=2026-02-31`, hq), 400, 'BAD_REQUEST');
    await refusal(await get(mock, `${READ_PATH}/money?metric=P-01&period=decade&date=2026-11-24`, hq), 400, 'BAD_REQUEST');
    await refusal(await get(mock, `${READ_PATH}/customers?metric=C-01&date=2026-11-24`, hq), 400, 'BAD_REQUEST');
    const dflt = await (await get(mock, `${READ_PATH}/money?metric=P-01&date=2026-11-24`, hq)).json();
    assert.equal(dflt.period.unit, 'day', 'period defaults to day');
    assert.equal(dflt.period.from, '2026-11-24');
    await refusal(await get(mock, `${money}&metric=P-01&split=legal`, hq), 400, 'BAD_REQUEST');
    for (const group of ['money', 'gallons', 'customers', 'scope']) {
      for (const s of ['200', '400', '401', '403']) assert.ok(read.paths[`${READ_PATH}/${group}`].get.responses[s], `${group} documents ${s}`);
    }
    // The kill switch makes every token worthless, as the empty key set does.
    await fetch(`${mock.base}/_mock/kill`, { method: 'POST', redirect: 'manual' });
    await refusal(await get(mock, `${money}&metric=P-01`, hq), 401, 'UNAUTHORIZED');
  } finally {
    await mock.close();
  }
});

test('pending approvals: the queues of the contract, fewer for a depot-bound person', async () => {
  const mock = await boot();
  const path = '/dashboard/api/v1/dashboard/pending-approvals';
  try {
    assert.ok(approvals.paths[path]);
    const q = approvals.components.schemas.PendingQueue;
    const check = (body) => {
      assert.ok(Array.isArray(body.queues) && body.queues.length > 0);
      for (const item of body.queues) {
        for (const f of q.required) assert.ok(item[f] !== undefined, `queue has ${f}`);
        assert.ok(q.properties.key.enum.includes(item.key));
        assert.ok(item.href.startsWith('/'));
        assert.ok(Number.isInteger(item.count) && item.count >= 0);
        assert.equal(item.oldestAt === null, item.count === 0);
        assert.ok(item.oldestAt === null || !Number.isNaN(Date.parse(item.oldestAt)));
      }
      return body.queues.map((i) => i.key);
    };
    const hq = check(await (await get(mock, path, await tokenOf(mock, user('HR')))).json());
    const depot = check(await (await get(mock, path, await tokenOf(mock, user('SUPERVISOR')))).json());
    assert.ok(hq.length > depot.length);
    // HD-AK3a: items=N answers the N oldest per queue, in the shape of the contract; absent = no items.
    const item = approvals.components.schemas.PendingItem;
    const asked = await (await get(mock, `${path}?items=2`, await tokenOf(mock, user('HR')))).json();
    const one = await (await get(mock, `${path}?items=1`, await tokenOf(mock, user('HR')))).json();
    const all = asked.queues.flatMap((x) => x.items);
    for (const x of asked.queues) {
      assert.ok(x.items.length <= 2 && x.items.length <= x.count);
      assert.deepEqual(x.items.map((i) => i.createdAt), [...x.items.map((i) => i.createdAt)].sort());
      assert.equal(x.items.length === 0, x.count === 0);
    }
    for (const i of all) {
      for (const f of item.required) assert.ok(i[f] !== undefined, `item has ${f}`);
      assert.ok(i.href.startsWith('/') && !Number.isNaN(Date.parse(i.createdAt)));
    }
    assert.ok(all.some((i) => i.amountRp !== null && i.depotId !== null), 'a depot item with an amount');
    assert.ok(all.some((i) => i.depotId === null), 'a network item');
    assert.ok(all.some((i) => i.requesterRole === null));
    assert.ok(one.queues.every((x) => x.items.length <= 1));
    assert.equal(asked.queues.find((x) => x.key === 'leave').items[0].createdAt, asked.queues.find((x) => x.key === 'leave').oldestAt);
    assert.ok(!('items' in (await (await get(mock, path, await tokenOf(mock, user('HR')))).json()).queues[0]));
    for (const bad of ['0', '11', 'x', '1.5']) assert.equal((await get(mock, `${path}?items=${bad}`, await tokenOf(mock, user('HR')))).status, 400);
    assert.equal((await get(mock, path)).status, 401);
    assert.equal((await get(mock, path, await machineToken(mock))).status, 403);
    assert.equal((await get(mock, path, await tokenOf(mock, user('FRANCHISE_OWNER')))).status, 403);
  } finally {
    await mock.close();
  }
});

test('n8n: ai-access-requested needs its machine scope, validates the body, and keeps the caps', async () => {
  const mock = await boot();
  const path = '/crm/api/v1/notifications/external/ai-access-requested';
  const send = (token, body) => json('POST', mock.base, path, body, token ? { authorization: `Bearer ${token}`, 'x-workflow': 'ai7-access-request' } : {});
  const ask = (requester, extra = {}) => ({ eventId: `ai-access-request:${randomUUID()}`, requesterAccountId: requester.id, ...extra });
  try {
    const op = notifications.paths[path].post;
    const schema = notifications.components.schemas.AiAccessRequestedNotify;
    const result = notifications.components.schemas.AiAccessRequestedResult;
    for (const s of ['200', '400', '401', '403']) assert.ok(op.responses[s], `documents ${s}`);
    const token = await machineToken(mock);
    assert.ok(verifyToken(token, await jwks(mock)).scopes.includes('aiAccessRequestNotify'));
    const checkResult = async (res) => {
      assert.equal(res.status, 200);
      const body = await res.json();
      for (const f of result.required) assert.ok(body[f] !== undefined, `result has ${f}`);
      assert.ok(Number.isInteger(body.recipients) && Number.isInteger(body.notified));
      assert.deepEqual(result.properties.whatsapp.enum, [body.whatsapp]);
      if (body.capped !== undefined) assert.equal(body.capped, true);
      return body;
    };
    const asker = user('HEAD_OFFICE');

    // Who may call: nobody, a person.
    assert.equal((await send(null, ask(asker))).status, 401);
    assert.equal((await send(await tokenOf(mock, user('HR')), ask(asker))).status, 401);

    // A known requester: told and recorded; the same eventId again is not new.
    const first = ask(asker, { legalEntityIds: [randomUUID()], group: 'money' });
    assert.deepEqual(await checkResult(await send(token, first)), { recipients: 1, notified: 1, whatsapp: 'pending' });
    assert.deepEqual(await checkResult(await send(token, first)), { recipients: 1, notified: 1, whatsapp: 'pending' });
    assert.equal(mock.state.calls.notifications.length, 1);
    assert.equal(mock.state.calls.notifications[0].workflow, 'ai7-access-request');
    // An unknown requester, and one who can already grant: nobody told, nothing counted.
    const unknown = await checkResult(await send(token, { eventId: `ai-access-request:${randomUUID()}`, requesterAccountId: randomUUID() }));
    assert.deepEqual([unknown.recipients, unknown.notified], [0, 0]);
    assert.equal((await checkResult(await send(token, ask(user('SUPER_ADMIN'))))).recipients, 0);
    assert.equal(mock.state.calls.notifications.length, 1);

    // The cap: 3 distinct eventIds per requester, then capped true; a retry of a filed one still passes.
    assert.equal((await checkResult(await send(token, ask(asker)))).notified, 1);
    assert.equal((await checkResult(await send(token, ask(asker)))).notified, 1);
    const capped = await checkResult(await send(token, ask(asker)));
    assert.deepEqual([capped.notified, capped.capped], [0, true]);
    assert.equal((await checkResult(await send(token, first))).notified, 1);
    assert.equal((await checkResult(await send(token, ask(user('FINANCE'))))).notified, 1, 'another requester is not capped');

    // Validation: an unknown field (a name), missing or malformed ids, a repeat, too many, a group not listed.
    const uuid = randomUUID();
    const bad = [
      ask(asker, { name: 'Budi' }),
      { requesterAccountId: asker.id },
      { eventId: `ai-access-request:${randomUUID()}` },
      { eventId: 'ai-access-request:nope', requesterAccountId: asker.id },
      ask(asker, { requesterAccountId: 'x' }),
      ask(asker, { legalEntityIds: ['x'] }),
      ask(asker, { legalEntityIds: [uuid, uuid.toUpperCase()] }),
      ask(asker, { legalEntityIds: Array.from({ length: 21 }, () => randomUUID()) }),
      ask(asker, { group: 'everything' }),
    ];
    for (const body of bad) assert.equal((await send(token, body)).status, 400, JSON.stringify(body).slice(0, 70));
    for (const group of schema.properties.group.enum) assert.equal((await send(token, ask(user('MARKETING'), { group }))).status, 200);
  } finally {
    await mock.close();
  }
});

const drafts = contract('drafts');

test('CRM calon mitra: access, depot draft with the D1 re-check, replay and status (HD-21a)', async () => {
  const mock = await boot();
  const base = '/depot/api/v1/ai';
  const FROM_CRM = `${base}/drafts/depots/from-crm`;
  const PROSPECT = '00000000-0000-4000-8000-0000000000a1';
  try {
    for (const path of [`${base}/crm/access`, FROM_CRM, `${FROM_CRM}/{prospectId}`]) assert.ok(drafts.paths[path], `${path} is in drafts.openapi.json`);
    const sales = await tokenOf(mock, user('MARKETING'));
    const cp = drafts.components.schemas.CrmDepotDraft;
    const say = (token, body, id = PROSPECT) => json('POST', mock.base, FROM_CRM, body, { authorization: `Bearer ${token}`, 'x-ai-suggestion-id': id });
    const ok = (over = {}) => ({
      prospectId: PROSPECT,
      legacyApplicationId: null,
      proposedName: 'Depot Contoh',
      city: 'Bekasi',
      province: 'Jawa Barat',
      owner: { fullName: 'Budi Contoh', phoneE164: '+6281234567890' },
      prospectusHandedOn: '2026-10-01',
      prospectusSha256: 'a'.repeat(64),
      prospectusVersionLabel: 'v1',
      prospectusReceipt: 'Tanda terima 1',
      agreementSignedOn: '2026-10-20',
      checklist: { ktpNpwp: 'VERIFIED', locationProof: 'VERIFIED', capitalDeposit: 'VERIFIED', fieldSurvey: 'VERIFIED' },
      ...over,
    });
    for (const f of cp.required) assert.ok(f in ok(), `the fixture sends ${f}`);

    // Access: the contract's shape, the one fixed legal entity, and only for people who may enter.
    const access = await (await get(mock, `${base}/crm/access`, sales)).json();
    const a = drafts.components.schemas.CrmAccess;
    for (const f of a.required) assert.ok(access[f] !== undefined, `access has ${f}`);
    assert.deepEqual(access, { full: true, settings: true, legalEntities: [{ id: '00000000-0000-4000-8000-000000000001', name: 'PT Contoh Waralaba' }] });
    assert.equal((await get(mock, `${base}/crm/access`)).status, 401);
    assert.equal((await get(mock, `${base}/crm/access`, await tokenOf(mock, user('SUPERVISOR')))).status, 403);
    assert.equal((await get(mock, `${base}/crm/access`, await machineToken(mock))).status, 403);

    // AI-29: the Tim AI screen's access read follows the built-in matrix; 401 / 403 as the CRM's.
    const teamUrl = '/depot/api/v1/ai/team/access';
    assert.ok(drafts.paths[teamUrl], 'team access is in drafts.openapi.json');
    const team = await (await get(mock, teamUrl, sales)).json();
    for (const f of drafts.components.schemas.AiTeamAccess.required) assert.ok(team[f] !== undefined, `team access has ${f}`);
    assert.deepEqual(team, { read: true, manage: false, stop: false, role: 'MARKETING' });
    assert.equal((await get(mock, teamUrl)).status, 401);
    assert.equal((await get(mock, teamUrl, await tokenOf(mock, user('SUPERVISOR')))).status, 403);
    assert.equal((await get(mock, teamUrl, await machineToken(mock))).status, 403);

    // AI-11: the CS inbox's access read: head office holds all three, Direksi has no read (403), the account id is the person's own.
    const csUrl = '/depot/api/v1/ai/cs/access';
    assert.ok(drafts.paths[csUrl], 'cs access is in drafts.openapi.json');
    const cs = await (await get(mock, csUrl, await tokenOf(mock, user('HEAD_OFFICE')))).json();
    for (const f of drafts.components.schemas.AiCsAccess.required) assert.ok(cs[f] !== undefined, 'cs access has ' + f);
    assert.deepEqual([cs.read, cs.reply, cs.manage, cs.role], [true, true, true, 'HEAD_OFFICE']);
    assert.equal(cs.accountId, user('HEAD_OFFICE').id);
    assert.equal((await get(mock, csUrl)).status, 401);
    assert.equal((await get(mock, csUrl, sales)).status, 403);
    assert.equal((await get(mock, csUrl, await machineToken(mock))).status, 403);

    // Draft: 201, then 200 for the same body, 409 for another, with the contract's statuses.
    const documented = new Set(Object.keys(drafts.paths[FROM_CRM].post.responses));
    for (const s of [200, 201, 400, 401, 403, 409, 422]) assert.ok(documented.has(String(s)), `documents ${s}`);
    const first = await say(sales, ok());
    assert.equal(first.status, 201);
    const made = await first.json();
    for (const f of drafts.components.schemas.CrmDepotDraftCreated.required) assert.ok(made[f] !== undefined, `created has ${f}`);
    assert.equal(made.status, 'DRAFT');
    const again = await say(sales, ok());
    assert.equal(again.status, 200);
    assert.equal((await again.json()).draftId, made.draftId);
    const clash = await say(sales, ok({ city: 'Depok' }));
    assert.equal(clash.status, 409);
    assert.equal((await clash.json()).code, 'DRAFT_CONFLICT');

    // Status.
    const st = await (await get(mock, `${FROM_CRM}/${PROSPECT}`, sales)).json();
    for (const f of drafts.components.schemas.CrmDepotDraftStatus.required) assert.ok(st[f] !== undefined, `status has ${f}`);
    assert.deepEqual([st.draftId, st.status, st.depotId, st.depotCode], [made.draftId, 'DRAFT', null, null]);
    assert.equal((await get(mock, `${FROM_CRM}/00000000-0000-4000-8000-0000000000a2`, sales)).status, 404);
    assert.equal((await get(mock, `${FROM_CRM}/nope`, sales)).status, 400);

    // D1: exactly 14 days passes, 13 is refused with earliestOn; a lacking item lists the items; dates are 400.
    const other = '00000000-0000-4000-8000-0000000000a3';
    const at = (over) => say(sales, ok({ prospectId: other, ...over }), over.prospectId ?? other);
    assert.equal((await at({ prospectusHandedOn: '2026-11-01', agreementSignedOn: '2026-11-15' })).status, 201);
    const early = await at({ prospectId: '00000000-0000-4000-8000-0000000000a4', prospectusHandedOn: '2026-11-01', agreementSignedOn: '2026-11-14' });
    assert.equal(early.status, 422);
    assert.deepEqual(await early.json(), { statusCode: 422, code: 'COOLING_OFF_NOT_MET', message: 'The agreement may not be signed yet.', earliestOn: '2026-11-15' });
    const lacking = await at({ prospectId: '00000000-0000-4000-8000-0000000000a5', checklist: { ...ok().checklist, fieldSurvey: 'SUBMITTED', ktpNpwp: 'REJECTED' } });
    assert.equal(lacking.status, 422);
    const lb = await lacking.json();
    assert.equal(lb.code, 'CHECKLIST_INCOMPLETE');
    assert.deepEqual(lb.items, ['ktpNpwp', 'fieldSurvey']);
    assert.equal((await at({ prospectId: '00000000-0000-4000-8000-0000000000a6', agreementSignedOn: '2099-01-01' })).status, 400);
    assert.equal((await at({ prospectId: '00000000-0000-4000-8000-0000000000a7', prospectusHandedOn: '2026-10-20', agreementSignedOn: '2026-10-01' })).status, 400);

    // An upper-case prospect id is the same prospect (replay), and the header must equal the body's id.
    const upper = await say(sales, ok({ prospectId: PROSPECT.toUpperCase() }), PROSPECT.toUpperCase());
    assert.equal(upper.status, 200);
    assert.equal((await upper.json()).draftId, made.draftId);
    const mismatch = await say(sales, ok(), '00000000-0000-4000-8000-0000000000a9');
    assert.equal(mismatch.status, 400);

    // Validation, the header, and who may call.
    assert.equal((await say(sales, ok({ prospectusSha256: 'A'.repeat(64) }))).status, 400);
    assert.equal((await say(sales, { ...ok(), extra: 1 })).status, 400);
    assert.equal((await say(sales, ok(), 'not-a-uuid')).status, 400);
    assert.equal((await say(await tokenOf(mock, user('SUPERVISOR')), ok())).status, 403);
    assert.equal((await json('POST', mock.base, FROM_CRM, ok(), { 'x-ai-suggestion-id': PROSPECT })).status, 401);

    // Reset empties the drafts.
    await fetch(`${mock.base}/_mock/reset`, { method: 'POST', redirect: 'manual' });
    assert.equal((await get(mock, `${FROM_CRM}/${PROSPECT}`, sales)).status, 404);
  } finally {
    await mock.close();
  }
});

test('CRM calon mitra: the legacy applications and the PIC candidates hold the contract (HD-21 sections 5 and 6)', async () => {
  const mock = await boot();
  const legacyPath = '/depot/api/v1/ai/crm/legacy-applications';
  const picPath = '/auth/api/v1/ai/crm/pic-candidates';
  try {
    for (const path of [legacyPath, picPath]) assert.ok(drafts.paths[path], `${path} is in drafts.openapi.json`);
    const sales = await tokenOf(mock, user('MARKETING'));
    const legacy = await (await get(mock, legacyPath, sales)).json();
    const l = drafts.components.schemas.LegacyApplication;
    assert.equal(legacy.applications.length, 2);
    assert.equal(legacy.truncated, false);
    for (const f of drafts.components.schemas.LegacyApplications.required) assert.ok(legacy[f] !== undefined, `response has ${f}`);
    assert.deepEqual(legacy.applications.map((a) => a.stage), ['PENDING', 'SURVEY']);
    for (const a of legacy.applications) {
      for (const f of l.required) assert.ok(a[f] !== undefined, `application has ${f}`);
      assert.ok(l.properties.stage.enum.includes(a.stage));
      assert.match(a.applicantPhoneE164, new RegExp(l.properties.applicantPhoneE164.pattern));
      assert.deepEqual(Object.keys(a).sort(), [...l.required].sort());
    }
    assert.equal(legacy.applications[0].applicantName, 'Calon Contoh Satu');
    assert.equal(legacy.applications[0].applicantPhoneE164, '+6281200000001');
    assert.ok(legacy.applications[0].submittedAt < legacy.applications[1].submittedAt, 'oldest first');

    const pics = await (await get(mock, picPath, sales)).json();
    const pl = drafts.components.schemas.PicCandidates.properties.people;
    assert.equal(pics.people.length, 2);
    for (const p of pics.people) {
      assert.deepEqual(Object.keys(p).sort(), [...pl.items.required].sort());
      assert.match(p.id, /^[0-9a-f-]{36}$/);
    }
    assert.ok(pics.people.length <= pl.maxItems);

    // Same refusals as the other CRM routes.
    for (const path of [legacyPath, picPath]) {
      assert.equal((await get(mock, path)).status, 401);
      assert.equal((await get(mock, path, await tokenOf(mock, user('SUPERVISOR')))).status, 403);
      assert.equal((await get(mock, path, await machineToken(mock))).status, 403);
      assert.equal((await fetch(`${mock.base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${sales}` } })).status, 404);
    }
  } finally {
    await mock.close();
  }
});

test('AI-11: the CS notice needs aiCsNotify, the contract body and an eventId that matches its kind and chat', async () => {
  const mock = await boot();
  const path = '/crm/api/v1/notifications/external/ai-cs-notice';
  const send = (token, body) => json('POST', mock.base, path, body, token ? { authorization: `Bearer ${token}`, 'x-workflow': 'wf' } : {});
  const s = notifications.components.schemas;
  try {
    assert.deepEqual(notifications.paths[path].post.security, [{ machineToken: [] }]);
    assert.deepEqual(CS_NOTICE_KINDS, s.AiCsNoticeTrigger.properties.kind.enum);
    const { accessToken } = await (await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).json();
    const conversationId = randomUUID();
    const notice = { eventId: 'ai-cs:' + conversationId, kind: 'NEW', conversationId };
    const ok = await send(accessToken, notice);
    assert.equal(ok.status, 200);
    assert.deepEqual(Object.keys(await ok.json()).sort(), [...s.AiCsNoticeResult.required].sort());
    assert.equal((await send(accessToken, { ...notice, eventId: notice.eventId + ':2' })).status, 200); // a second round
    assert.equal((await send(accessToken, { ...notice, kind: 'ESCALATE', eventId: 'ai-cs-overdue:' + conversationId + ':ESCALATE' })).status, 200);
    for (const bad of [
      { ...notice, kind: 'NOPE' },
      { ...notice, eventId: 'ai-cs-overdue:' + conversationId + ':NEW' },
      { ...notice, kind: 'REMIND' }, // the eventId of another kind
      { ...notice, eventId: 'ai-cs:' + randomUUID() }, // another chat
      { ...notice, text: 'halo' }, // nothing from the customer passes
      { ...notice, conversationId: 'nope' },
      { kind: 'NEW' },
    ]) {
      assert.equal((await send(accessToken, bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await send(null, notice)).status, 401);
    const calls = await (await fetch(mock.base + '/_mock/calls')).json();
    assert.equal(calls.notifications.length, 3);
    assert.ok(calls.notifications.every((n) => n.city === null), 'no customer data is kept');
  } finally {
    await mock.close();
  }
});

test('AI-10: order status by phone, the public depot list and the fake Graph send answer what the menu reads', async () => {
  const mock = await boot();
  const orders = contract('orders');
  try {
    const { accessToken } = await (await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).json();
    const byPhone = (msisdn, token = accessToken) =>
      json('POST', mock.base, '/order/api/v1/machine/orders/by-phone', { msisdn }, token ? { authorization: 'Bearer ' + token } : {});
    const one = await (await byPhone('081200000099')).json();
    const item = orders.components.schemas.MachineOrder;
    for (const f of item.required) assert.ok(one.orders[0][f] !== undefined, 'order has ' + f);
    assert.deepEqual(Object.keys(one.orders[0]).sort(), Object.keys(item.properties).sort(), 'no address, name or courier');
    assert.equal(one.orders[0].waPaymentMethod, null);
    assert.deepEqual(await (await byPhone('0800000000')).json(), { orders: [] });
    assert.equal((await byPhone('0800000503')).status, 503);
    assert.equal((await byPhone('x'.repeat(33))).status, 400);
    assert.equal((await byPhone('081200000099', null)).status, 401);
    assert.equal((await json('POST', mock.base, '/order/api/v1/machine/orders/by-phone', { msisdn: '1', extra: 1 }, { authorization: 'Bearer ' + accessToken })).status, 400);

    const depots = await (await fetch(mock.base + '/depot/api/v1/depots?limit=2')).json();
    assert.deepEqual([depots.items.length, depots.total, depots.page, depots.limit], [2, fixtures.depots.length, 1, 2]);
    assert.deepEqual(Object.keys(depots.items[0]).filter((k) => /bank|account/i.test(k)), [], 'no bank data');
    assert.ok(depots.items[0].operatingHours.mon.open);
    assert.equal((await fetch(mock.base + '/depot/api/v1/depots?page=0')).status, 400);

    const graph = (path, body, token = 'tok') => json('POST', mock.base, path, body, token ? { authorization: 'Bearer ' + token } : {});
    const sent = await (await graph('/_graph/v21.0/MOCKPHONEID/messages', { messaging_product: 'whatsapp', to: '6281200000099', type: 'text', text: { body: 'x' } })).json();
    assert.match(sent.messages[0].id, /^wamid\.MOCK[0-9A-F]{32}$/);
    assert.equal((await graph('/_graph/v21.0/MOCKPHONEID/messages', {}, null)).status, 401);
    assert.equal((await graph('/_graph/v21.0/MOCKPHONEID/messages', { to: '1' })).status, 400);
    assert.equal((await graph('/_graph/v21.0/MOCKPHONEID/other', { messaging_product: 'whatsapp', to: '1' })).status, 404);
    const calls = await (await fetch(mock.base + '/_mock/calls')).json();
    assert.equal(calls.graphSends, 1);
    assert.ok(!JSON.stringify(calls).includes('6281200000099'), 'the number is not kept');
  } finally {
    await mock.close();
  }
});

test('HD-3: WhatsApp ordering answers the contract kinds, places a summary once and cancels once', async () => {
  const mock = await boot();
  const orders = contract('orders');
  try {
    const { accessToken } = await (await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).json();
    const call = (path, body, token = accessToken) =>
      json('POST', mock.base, '/order/api/v1/machine/orders/wa' + path, body, token ? { authorization: 'Bearer ' + token } : {});
    const customer = { msisdn: '6281200000099' };
    const kinds = orders.components.schemas.WaOrderResult.properties.kind.enum;

    const catalog = await (await call('/catalog', { customer: { ...customer, location: { lat: -6.25, lng: 106.92 } } })).json();
    assert.equal(catalog.kind, 'CATALOG');
    const product = catalog.products[0];
    assert.deepEqual((await (await call('/catalog', { customer })).json()), { kind: 'NEED_LOCATION' });

    const quote = await (await call('/quote', { mode: 'REPEAT', customer })).json();
    assert.ok(kinds.includes(quote.kind) && quote.kind === 'QUOTE');
    for (const f of ['items', 'total', 'delivery', 'expectedDelivery', 'methods', 'address', 'openOrders', 'consent']) assert.ok(quote[f] !== undefined, 'quote has ' + f);
    const fresh = await (await call('/quote', {
      mode: 'NEW', productId: product.productId, quantity: 3,
      customer: { ...customer, location: { lat: -6.25, lng: 106.92 }, address: 'Jl. Contoh No. 99 RT 2', landmark: 'dekat masjid' },
    })).json();
    assert.equal(fresh.items[0].quantity, 3);
    assert.deepEqual(await (await call('/quote', { mode: 'REPEAT', customer: { msisdn: '0800000000' } })).json(), { kind: 'NO_PREVIOUS_ORDER' });
    assert.deepEqual(await (await call('/quote', { mode: 'REPEAT', customer: { msisdn: '0800000403' } })).json(), { kind: 'ACCOUNT_BLOCKED' });
    assert.equal((await call('/quote', { mode: 'REPEAT', customer: { msisdn: '0800000503' } })).status, 503);

    const quoteId = randomUUID();
    const place = { mode: 'REPEAT', customer, quoteId, placeBy: new Date(Date.now() + 120_000).toISOString(), method: 'QRIS', expectedTotal: quote.total, expectedDelivery: 'ASAP' };
    const placed = await (await call('', place)).json();
    assert.equal(placed.kind, 'PLACED');
    assert.equal(placed.updates, 'RECORDED');
    const again = await (await call('', { ...place, method: 'CASH', placeBy: new Date(Date.now() - 1000).toISOString() })).json();
    assert.deepEqual([again.orderNumber, again.method], [placed.orderNumber, 'QRIS'], 'one summary, one order');
    assert.deepEqual(await (await call('', { ...place, quoteId: randomUUID(), placeBy: new Date(Date.now() - 1000).toISOString() })).json(), { kind: 'EXPIRED' });
    assert.equal((await (await call('', { ...place, quoteId: randomUUID(), expectedTotal: 1 })).json()).kind, 'QUOTE_CHANGED');
    assert.equal((await call('', { ...place, placeBy: new Date(Date.now() + 6 * 60_000).toISOString() })).status, 400);

    const cancel = (orderNumber, msisdn = customer.msisdn) => call('/cancel', { orderNumber, customer: { msisdn } });
    assert.deepEqual(await (await cancel(placed.orderNumber, '6289999999')).json(), { kind: 'NOT_FOUND', orderNumber: placed.orderNumber, method: null });
    assert.deepEqual(await (await cancel(placed.orderNumber)).json(), { kind: 'CANCELLED', orderNumber: placed.orderNumber, method: 'QRIS' });
    assert.equal((await (await cancel(placed.orderNumber)).json()).kind, 'ALREADY_CANCELLED');
    assert.deepEqual(await (await cancel(placed.orderNumber.toLowerCase())).json(), { kind: 'ALREADY_CANCELLED', orderNumber: placed.orderNumber, method: 'QRIS' });
    const tappedAgain = await (await call('', place)).json();
    assert.deepEqual(tappedAgain, { kind: 'ALREADY_CANCELLED', orderNumber: placed.orderNumber }, 'never PLACED for a cancelled order');
    assert.ok(kinds.includes(tappedAgain.kind));

    for (const [path, bad] of [
      ['/catalog', { customer, extra: 1 }],
      ['/catalog', { customer: { msisdn: 'x'.repeat(33) } }],
      ['/catalog', { customer: { msisdn: '+6591234567' } }],
      ['/quote', { mode: 'NEW', customer: { ...customer, location: { lat: 1, lng: 2 } }, productId: 'galon-19', quantity: 1 }],
      ['/quote', { mode: 'LATER', customer }],
      ['/quote', { mode: 'NEW', customer: { ...customer, location: { lat: 1, lng: 2 }, address: 'pendek' }, productId: product.productId, quantity: 1 }],
      ['/quote', { mode: 'NEW', customer: { ...customer, location: { lat: 1, lng: 2 } }, productId: product.productId, quantity: 21 }],
      ['', { ...place, quoteId: 'not-a-uuid' }],
      ['', { ...place, method: 'TRANSFER' }],
      ['/cancel', { orderNumber: placed.orderNumber, customer: { msisdn: '1', name: 'x' } }],
    ]) {
      assert.equal((await call(path, bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await call('/quote', { mode: 'REPEAT', customer }, null)).status, 401);
    const calls = JSON.stringify(await (await fetch(mock.base + '/_mock/calls')).json());
    assert.ok(!calls.includes('6281200000099'), 'the number is not kept in the calls');
  } finally {
    await mock.close();
  }
});

test('AI-10: the /_mock/ button sends a WhatsApp message signed with the app secret, and only when the secret is set', async () => {
  let got = null;
  const sink = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      got = { raw: Buffer.concat(chunks).toString(), sig: req.headers['x-hub-signature-256'] };
      res.writeHead(200).end();
    });
  });
  await new Promise((r) => sink.listen(0, '127.0.0.1', r));
  const secret = 'w'.repeat(40);
  const off = await boot();
  const on = await boot({ MOCK_WA2_APP_SECRET: secret, MOCK_WA2_INGRESS_URL: 'http://127.0.0.1:' + sink.address().port + '/api/ingress/wa' });
  try {
    assert.ok(!(await (await fetch(off.base + '/_mock/')).text()).includes('/_mock/wa'));
    assert.ok((await (await fetch(on.base + '/_mock/')).text()).includes('/_mock/wa'));
    await fetch(off.base + '/_mock/wa', { method: 'POST', body: new URLSearchParams({ text: 'Halo' }), redirect: 'manual' });
    assert.equal(got, null, 'nothing is sent without the secret');
    assert.equal(off.state.lastWa.sent, false);
    await fetch(on.base + '/_mock/wa', { method: 'POST', body: new URLSearchParams({ text: 'Halo CS' }), redirect: 'manual' });
    assert.equal(got.sig, 'sha256=' + createHmac('sha256', secret).update(got.raw).digest('hex'));
    const message = JSON.parse(got.raw).entry[0].changes[0].value.messages[0];
    assert.equal(message.text.body, 'Halo CS');
    assert.match(message.id, /^wamid\./);
    assert.deepEqual(on.state.lastWa, { sent: true, status: 200 });
  } finally {
    await off.close();
    await on.close();
    await new Promise((r) => sink.close(r));
  }
});

test('the read API: D-01, the depot-day status (HD-AK1b)', async () => {
  // 10:00 WIB on 10 Dec 2026
  const mock = await boot({}, () => Date.parse('2026-12-10T03:00:00Z'));
  try {
    const hq = await tokenOf(mock, user('HEAD_OFFICE'));
    const ask = async (query, token = hq) => (await get(mock, `${READ_PATH}/money?metric=D-01&${query}`, token)).json();
    const status = async (query, token = hq) => (await get(mock, `${READ_PATH}/money?metric=D-01&${query}`, token)).status;
    const spec = read.paths[`${READ_PATH}/money`].get['x-metrics']['D-01'];
    assert.ok(spec, 'D-01 is in the contract');

    const yesterday = await ask('period=day&date=2026-12-09');
    assertEnvelope(yesterday, 'money', 'D-01');
    assert.equal(yesterday.status, 'ok');
    assert.deepEqual(yesterday.value.byDepot.map((r) => r.depotId), FAKE_DEPOTS);
    for (const r of yesterday.value.byDepot) assert.deepEqual(Object.keys(r).sort(), ['code', 'dailyClosed', 'depotId', 'firstOrderAt', 'lastOrderAt', 'usualFirstOrderTime']);
    // yesterday: exactly one depot (STG-02) is not closed, every depot had orders, usual first order around 07.10
    assert.deepEqual(yesterday.value.byDepot.filter((r) => !r.dailyClosed).map((r) => r.code), ['STG-02']);
    for (const r of yesterday.value.byDepot) {
      assert.ok(Date.parse(r.firstOrderAt) <= Date.parse(r.lastOrderAt));
      assert.match(r.usualFirstOrderTime, /^07:(05|10|20)$/);
      assert.equal(new Date(Date.parse(r.firstOrderAt) + 7 * 3_600_000).toISOString().slice(0, 10), '2026-12-09');
    }
    assert.equal(yesterday.value.byDepot.find((r) => r.code === 'STG-01').usualFirstOrderTime, '07:10');

    // today: nobody closed, and one depot (STG-03) has no order yet
    const today = await ask('period=day&date=2026-12-10');
    assert.ok(today.value.byDepot.every((r) => r.dailyClosed === false));
    const idle = today.value.byDepot.filter((r) => r.firstOrderAt === null);
    assert.deepEqual(idle.map((r) => [r.code, r.lastOrderAt]), [['STG-03', null]]);
    assert.ok(today.value.byDepot.filter((r) => r.firstOrderAt !== null).every((r) => Date.parse(r.lastOrderAt) <= Date.parse('2026-12-10T03:00:00Z')));
    // the same question twice is the same answer (deterministic), and a token for one depot sees only that depot
    assert.deepEqual((await ask('period=day&date=2026-12-09')).value, yesterday.value);
    const own = await tokenOf(mock, user('KEPALA_DEPOT'));
    const mine = await ask('period=day&date=2026-12-09', own);
    assert.deepEqual(mine.value.byDepot.map((r) => r.depotId), mine.scope.depotIds);

    // the refusals: any period but day, a future day, bucket, split and untilTime
    for (const q of ['period=week&date=2026-12-09', 'period=month&date=2026-12-09', 'from=2026-12-08&to=2026-12-09', 'date=2026-12-09', 'period=day&date=2026-12-11', 'period=day&date=2026-12-09&bucket=day', 'period=day&date=2026-12-09&split=depot', 'period=day&date=2026-12-09&untilTime=09:00']) {
      assert.equal(await status(q), 400, q);
    }
  } finally {
    await mock.close();
  }
});

test('the read API (HD-AK2): stock per item, cover days, lab tests, the hold and P-13 gallons hold the contract with fixed cases', async () => {
  // 10 Jan 2027, 12:00 WIB: late enough that the lab reminder clock (27 Nov 2026) no longer decides a due day for a tested depot.
  const mock = await boot({}, () => Date.parse('2027-01-10T05:00:00Z'));
  try {
    const hq = await tokenOf(mock, user('HR'));
    const body = async (path, status = 200) => {
      const res = await get(mock, `${READ_PATH}/${path}`, hq);
      assert.equal(res.status, status, path);
      return res.json();
    };
    const stockSpec = read.paths[`${READ_PATH}/stock`].get;
    assert.deepEqual(stockSpec.parameters.find((p) => p.name === 'metric').schema.enum.slice(-4), ['S-07', 'Q-01', 'Q-02', 'Q-03']);
    const [stg1, stg2, stg3, stg4] = fixtures.depots.map((d) => d.id);

    // S-01: plain keeps its shape; split=depot adds the per-item rows for TUTUP, SEGEL, GALON.
    const plain = await body('stock?metric=S-01');
    assertEnvelope(plain, 'stock', 'S-01');
    assert.deepEqual(Object.keys(plain.value.byDepot[0]).sort(), ['depotId', 'lines', 'lowLines', 'outLines']);
    const split = await body('stock?metric=S-01&split=depot');
    assertEnvelope(split, 'stock', 'S-01');
    assert.deepEqual(split.value.byDepot[0].items, [
      { item: 'TUTUP', onHand: 30, available: 28 },
      { item: 'SEGEL', onHand: 400, available: 396 },
      { item: 'GALON', onHand: 900, available: 880 },
    ]);
    assert.deepEqual(split.value.byDepot.map(({ items, ...r }) => r), plain.value.byDepot);
    assert.equal(plain.period.unit, 'day');
    assert.equal(plain.period.from, '2027-01-10');

    // S-07: one depot under 2 days on TUTUP, GALON null "tidak berlaku", an unused item null "belum ada pemakaian".
    const cover = await body('stock?metric=S-07');
    assertEnvelope(cover, 'stock', 'S-07');
    const items = (id) => cover.value.byDepot.find((d) => d.depotId === id).items;
    assert.deepEqual(items(stg1)[0], { item: 'TUTUP', onHand: 30, dailyUse: 20, coverDays: 1.5 });
    assert.ok(cover.value.byDepot.some((d) => d.items.some((i) => i.item === 'TUTUP' && i.coverDays < 2)));
    assert.deepEqual(items(stg1)[2], { item: 'GALON', onHand: 900, dailyUse: null, coverDays: null, reason: 'tidak berlaku' });
    assert.ok(cover.value.byDepot.every((d) => d.items.find((i) => i.item === 'GALON').coverDays === null));
    assert.deepEqual(items(stg3)[0], { item: 'TUTUP', onHand: 100, dailyUse: 0, coverDays: null, reason: 'belum ada pemakaian' });
    assert.equal(items(stg2)[1].coverDays, 3);
    assert.deepEqual(cover.value.byDepot.map((d) => d.code), fixtures.depots.map((d) => d.code));

    // Q-01: a FAIL ECOLI, a test due within 7 days, and a depot with no test of its own; LENGKAP has no due day and counts for the others.
    const lab = await body('stock?metric=Q-01');
    assertEnvelope(lab, 'stock', 'Q-01');
    const tests = (id) => lab.value.byDepot.find((d) => d.depotId === id).tests;
    const kinds = (id) => tests(id).map((t) => t.kind);
    assert.deepEqual(kinds(stg1), ['FISIK_MIKRO', 'ECOLI', 'KIMIA', 'LENGKAP']);
    assert.deepEqual(tests(stg1)[1], { kind: 'ECOLI', latest: { takenOn: '2027-01-07', resultOn: '2027-01-08', result: 'FAIL', labName: 'Lab Contoh A' }, dueOn: '2027-04-07' });
    assert.deepEqual(tests(stg2)[0].dueOn, '2027-01-17', 'one test due within 7 days');
    assert.equal((Date.parse(tests(stg2)[0].dueOn) - Date.parse('2027-01-10')) / 86_400_000, 7);
    assert.deepEqual(tests(stg3)[0], { kind: 'FISIK_MIKRO', latest: null, dueOn: '2026-12-27' }, 'no test: the rule counts from the reminder clock, never before 27 Nov 2026');
    assert.equal(tests(stg1)[3].dueOn, null);
    assert.deepEqual(tests(stg4)[3].latest, { takenOn: '2027-01-05', resultOn: '2027-01-06', result: 'PASS', labName: 'Lab Contoh B' });
    assert.equal(tests(stg4)[0].dueOn, '2027-02-04', 'a LENGKAP counts for FISIK_MIKRO (5 days ago + 30)');
    assert.equal(tests(stg4)[0].latest, null);

    // Q-02: one active LAB_FAIL hold since two days ago; everyone else { active: false }.
    const hold = await body('stock?metric=Q-02');
    assertEnvelope(hold, 'stock', 'Q-02');
    const holds = new Map(hold.value.byDepot.map((d) => [d.depotId, d.hold]));
    assert.deepEqual(holds.get(stg1), { active: true, startedAt: '2027-01-08T02:00:00.000Z', reasonCode: 'LAB_FAIL', note: 'Uji E. coli gagal; uji ulang dijadwalkan.' });
    assert.ok(['LAB_FAIL', 'PERMIT', 'COMPLAINT', 'OTHER'].includes(holds.get(stg1).reasonCode));
    for (const id of [stg2, stg3, stg4]) assert.deepEqual(holds.get(id), { active: false });

    // Q-03: a permit that ends in 12 days, one that ended, and a depot with none recorded.
    const permits = await body('stock?metric=Q-03');
    assertEnvelope(permits, 'stock', 'Q-03');
    const ends = new Map(permits.value.byDepot.map((d) => [d.depotId, d.permits]));
    assert.deepEqual(ends.get(stg1)[0], { kind: 'SLHS', validUntil: '2027-01-22' });
    assert.deepEqual(ends.get(stg2), [{ kind: 'SLHS', validUntil: '2027-01-06' }]);
    assert.deepEqual(ends.get(stg3), []);

    // AI-31: the agents' machine account reads its own list over every depot, and nothing else.
    const { accessToken } = await (await json('POST', mock.base, '/auth/api/v1/auth/machine/token', { accountId: MACHINE.id, secret: MACHINE.secret })).json();
    for (const path of ['stock?metric=S-01', 'stock?metric=Q-01', 'stock?metric=Q-02', 'stock?metric=Q-03', 'visits?metric=V-02&split=depot', 'visits?metric=V-03&split=depot', 'hr?metric=H-02&period=month&date=2026-11-15', 'money?metric=U-02&period=week&date=2027-01-04']) {
      const res = await get(mock, `${READ_PATH}/${path}`, accessToken);
      assert.equal(res.status, 200, path);
      const said = await res.json();
      assert.equal(said.scope.depotIds.length, fixtures.depots.length, path);
      assert.doesNotMatch(JSON.stringify(said.value), /Lab Contoh|SLHS|Uji E/, `${path}: no text that staff typed`);
    }
    for (const path of ['stock?metric=S-07', 'visits?metric=V-01', 'hr?metric=H-01&period=month', 'money?metric=L-07&period=month', 'scope?period=day', 'customers?metric=C-01&period=month', 'gallons?metric=G-01']) {
      assert.equal((await get(mock, `${READ_PATH}/${path}`, accessToken)).status, 403, path);
    }

    // The 400s: split only on S-01, never bucket or untilTime on stock; unknown metric 404.
    for (const q of ['S-07&split=depot', 'Q-01&split=depot', 'Q-02&split=depot', 'Q-03&split=depot', 'S-01&split=city', 'S-07&bucket=day', 'Q-02&untilTime=09:00&period=day']) {
      await body(`stock?metric=${q}`, 400);
    }
    await body('stock?metric=S-02', 404);
    assert.equal((await get(mock, `${READ_PATH}/stock?metric=S-07`)).status, 401);

    // A depot-bound person reads their depot only.
    const mine = await tokenOf(mock, user('SUPERVISOR'));
    const one = await (await get(mock, `${READ_PATH}/stock?metric=Q-02`, mine)).json();
    assert.equal(one.value.byDepot.length, 1);

    // P-13: heat and heatGallons, 7 x 24, Monday first, deterministic.
    const heat = await body('money?metric=P-13&period=week&date=2027-01-10');
    assertEnvelope(heat, 'money', 'P-13');
    for (const grid of [heat.value.heat, heat.value.heatGallons]) {
      assert.equal(grid.length, 7);
      assert.ok(grid.every((row) => row.length === 24 && row.every((n) => Number.isInteger(n) && n >= 0)));
    }
    const sum = (g) => g.flat().reduce((a, b) => a + b, 0);
    assert.ok(sum(heat.value.heatGallons) > 0);
    assert.equal(heat.value.heatGallons[0][3], 0, 'no gallons at night');
    assert.deepEqual((await body('money?metric=P-13&period=week&date=2027-01-10')).value, heat.value);
    assert.equal(heat.value.byWeekday.reduce((a, w) => a + w.orders, 0), sum(heat.value.heat));
    await body('money?metric=P-13&period=week&date=2027-01-10&split=depot', 400);
  } finally {
    await mock.close();
  }
});

test('the read API: C-11 regular customers who stopped, per ONE depot, no identity (HD-AK3b)', async () => {
  const mock = await boot({}, () => Date.parse('2026-12-10T03:00:00Z'));
  try {
    const hq = await tokenOf(mock, user('HEAD_OFFICE'));
    const ask = async (query, token = hq) => get(mock, `${READ_PATH}/customers?metric=C-11${query}`, token);
    const [stg1, stg2, stg3, stg4] = FAKE_DEPOTS;

    // 4 stopped regulars: rows, largest weekly loss first, labelled in order, four rate fields and a date, nothing else
    const four = await (await ask(`&depotId=${stg2}`)).json();
    assertEnvelope(four, 'customers', 'C-11');
    assert.equal(four.status, 'ok');
    assert.equal(four.value.people, 4);
    assert.equal(four.value.sinceReason, 'default');
    assert.equal(four.value.since, '2026-11-26', '14 days before 10 Dec');
    assert.deepEqual(four.value.rows.map((r) => r.label), ['Pelanggan rutin 01', 'Pelanggan rutin 02', 'Pelanggan rutin 03', 'Pelanggan rutin 04']);
    const drops = four.value.rows.map((r) => r.gallonsPerWeekBefore - r.gallonsPerWeekSince);
    assert.deepEqual(drops, [...drops].sort((a, b) => b - a));
    assert.equal(four.value.gallonsPerWeekLost, Math.round(drops.reduce((a, b) => a + b, 0) * 10) / 10);
    for (const r of four.value.rows) assert.deepEqual(Object.keys(r).sort(), ['gallonsPerWeekBefore', 'gallonsPerWeekSince', 'label', 'lastOrderOn', 'ordersPerWeekBefore']);
    assert.doesNotMatch(JSON.stringify(four), /customerId|"name"|phone|orderId/i);

    // 2 people: held back whole; none: a real 0; a hold of 2 days: belum_ada with the contract's words
    const two = await (await ask(`&depotId=${stg3}`)).json();
    assert.deepEqual([two.status, two.value], ['ditahan', null]);
    assert.match(two.reason, /kurang dari 3/);
    const none = await (await ask(`&depotId=${stg4}`)).json();
    assert.deepEqual([none.status, none.value.people, none.value.rows], ['ok', 0, []]);
    const fresh = await (await ask(`&depotId=${stg1}`)).json();
    assert.deepEqual([fresh.status, fresh.value, fresh.reason], ['belum_ada', null, 'Hold baru 2 hari; pelanggan rutin dinilai setelah 7 hari.']);

    // per ONE depot: a network reader must name it; a depot-bound person needs no depotId; unknown depot is belum_ada
    assert.equal((await ask('')).status, 400);
    const unknown = await (await ask('&depotId=00000000-0000-4000-9000-0000000000ff')).json();
    assert.deepEqual([unknown.status, unknown.reason], ['ditahan', 'Depot ini tidak ada dalam cakupan baca Anda.']);
    assert.equal((await ask('&depotId=not-a-uuid')).status, 400);
    assert.equal((await (await ask(`&depotId=${stg2.toUpperCase()}`)).json()).status, 'ok');
    const mine = await tokenOf(mock, user('SUPERVISOR'));
    assert.equal((await ask('', mine)).status, 200);
    // no split, no bucket, no untilTime; no token is 401
    for (const q of ['&split=depot', '&bucket=day&from=2026-12-01&to=2026-12-02', '&untilTime=09:00&period=day']) assert.equal((await ask(`&depotId=${stg2}${q}`)).status, 400, q);
    assert.equal((await get(mock, `${READ_PATH}/customers?metric=C-11&depotId=${stg2}`)).status, 401);
  } finally {
    await mock.close();
  }
});
