#!/usr/bin/env node
/**
 * Customer access tokens for the k6 scripts next door, minted the only way this system
 * allows: register, read the dev OTP out of the auth container's log, verify, keep the
 * `hm_at` cookie. Both load scripts want ONE TOKEN PER VU — checkout consumes a
 * server-side cart, so sharing a token means VUs contending on the same cart and a
 * number that measures contention rather than the fan-out under test.
 *
 *   node scripts/load/mint-tokens.mjs 10        # prints a comma-separated TOKENS value
 *
 * Reads the OTP from the compose logs, exactly like test/integration/flow.mjs, so it only
 * works against a stack booted from docker-compose.test.yml — which is the stack the load
 * workflow boots. It is deliberately incapable of running against production.
 */
import { spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';

const GATEWAY = process.env.GATEWAY_URL ?? 'http://localhost:8080';
const COUNT = Number(process.argv[2] ?? 10);
const win = process.platform === 'win32';
const COMPOSE = ['-f', 'docker-compose.yml', '-f', 'docker-compose.test.yml'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, body, token) {
  const res = await fetch(`${GATEWAY}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? JSON.parse(text) : {},
    cookies: res.headers.getSetCookie?.() ?? [],
  };
}

/*
 * Find the line by plain string search, and look for the NORMALISED number.
 *
 * Two independent breakages, both fatal, both invisible until a load run finally got far
 * enough to reach them:
 *
 *   1. auth normalises on the way in. `08123456789` becomes `+628123456789` (PhoneNumber,
 *      E.164), and it is the normalised form that reaches the log line. This searched for
 *      the `08…` form it had sent, which is never what gets written.
 *
 *   2. the pattern was built by pasting the phone into a regex with a backslash in front,
 *      copied from flow.mjs where every phone starts with `+` and the backslash is exactly
 *      right. In front of an `08` number that same backslash is the NUL character escape,
 *      so the pattern could not match anything at all.
 *
 * A phone number is a literal, so it is searched for as one. Nothing is pasted into a
 * pattern, and there is no escaping left to get wrong.
 */
const e164 = (phone) => (phone.startsWith('0') ? `+62${phone.slice(1)}` : phone);

async function readOtp(phone) {
  const marker = `REGISTRATION code for ${e164(phone)}:`;
  for (let i = 0; i < 15; i++) {
    const r = spawnSync('docker', ['compose', ...COMPOSE, 'logs', '--no-log-prefix', 'auth'], {
      encoding: 'utf8',
      shell: win,
    });
    const logs = (r.stdout || '') + (r.stderr || '');
    const at = logs.lastIndexOf(marker);
    if (at >= 0) {
      const code = logs.slice(at + marker.length).match(/\d{4,8}/);
      if (code) return code[0];
    }
    await sleep(1000);
  }
  throw new Error(`OTP for ${phone} not found in auth logs`);
}

const cookieValue = (cookies, name) =>
  cookies.map((c) => new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(c)?.[1]).find(Boolean) ?? null;

/*
 * The dashboard script needs a STAFF token, and there is no staff registration flow —
 * staff are invited. It is signed here from the stack's own secret, exactly the way
 * flow.mjs and the f6 harnesses do, rather than inventing a back door in auth-service.
 */
const signToken = ({ sub, role }) => {
  const secret = process.env.JWT_ACCESS_SECRET ?? 'itest-shared-access-secret-0123456789abcdef';
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
    sub,
    phone: '+620000000000',
    role,
    // AUTH-5: every guard checks issuer and audience now, so a hand-signed token carries them
    // (scripts/seed.mjs does the same). Without these BOTH tokens minted here answer 401 — the
    // staff token used by the performance dashboard included, which is how this workflow was
    // silently broken from the day AUTH-5 shipped, until the franchise token was added and the
    // failure finally had a name.
    iss: 'hydromart-auth',
    aud: 'hydromart-api',
    iat: now,
    exp: now + 3600,
  })}`;
  return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
};

if (process.argv.includes('--staff')) {
  process.stdout.write(signToken({ sub: randomUUID(), role: 'SUPER_ADMIN' }));
  process.exit(0);
}

/*
 * The franchise dashboard scopes to the depots the caller OWNS. A SUPER_ADMIN owns none, so a
 * load run with only the staff token measured an empty page in every green run this workflow
 * ever produced ("this owner has 0 depots"). The seed does create WARALABA depots with real
 * owners (BDG-01, SBY-01): read the owner with the most depots, and sign a token whose subject IS
 * that owner. Fails loudly when there is no owned depot — a token that owns nothing would
 * quietly reproduce the very defect this exists to remove.
 */
if (process.argv.includes('--owner')) {
  // Read the owner straight from the depot database of the stack this workflow booted, the same
  // way the OTP is read from the auth logs above. The depot list over HTTP answers 401 to a
  // token signed here (depot-service does not accept a made-up subject), and a token that owns
  // nothing would quietly reproduce the defect this exists to remove.
  const sql =
    'select "ownerId", count(*) from depots where "ownerId" is not null group by 1 order by 2 desc limit 1';
  const r = spawnSync(
    'docker',
    [
      'compose',
      ...COMPOSE,
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'hydromart',
      '-d',
      'hydromart_depot',
      '-tA',
      '-F',
      '|',
      '-c',
      sql,
    ],
    { encoding: 'utf8', shell: win },
  );
  const [ownerId, depots] = (r.stdout || '').trim().split('|');
  if (r.status !== 0 || !ownerId) {
    throw new Error(
      `no depot with an owner (${(r.stderr || r.stdout || 'no output').trim()}) — did the seed run?`,
    );
  }
  console.error(`owner ${ownerId} owns ${depots} depot(s)`);
  process.stdout.write(signToken({ sub: ownerId, role: 'FRANCHISE_OWNER' }));
  process.exit(0);
}

const stamp = Date.now().toString().slice(-8);
const tokens = [];
for (let i = 0; i < COUNT; i++) {
  const phone = `08${stamp}${String(i).padStart(2, '0')}`;
  const reg = await api('POST', '/auth/api/v1/auth/register', {
    phone,
    fullName: `Load VU ${i}`,
    ageStatement: true,
  });
  if (reg.status >= 400)
    throw new Error(`register ${phone}: HTTP ${reg.status} ${JSON.stringify(reg.body)}`);
  const code = await readOtp(phone);
  const verify = await api('POST', '/auth/api/v1/auth/otp/verify', {
    phone,
    code,
    purpose: 'REGISTRATION',
  });
  const token = cookieValue(verify.cookies, 'hm_at');
  if (!token) throw new Error(`no hm_at cookie for ${phone}: ${JSON.stringify(verify.body)}`);
  tokens.push(token);
  console.error(`minted ${i + 1}/${COUNT}`);
}
// stdout is the value, stderr is the progress — so `TOKENS=$(node … 10)` just works.
process.stdout.write(tokens.join(','));
