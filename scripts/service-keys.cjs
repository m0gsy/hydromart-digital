#!/usr/bin/env node
/**
 * F-010: the keys each service proves itself with, one env file per service.
 *
 *   node scripts/service-keys.cjs [--env <file>] [--out <folder>]   (.env, .deploy/service-keys)
 *
 * Everything is worked out from INTERNAL_SERVICE_KEY, so running it again changes nothing and there is
 * no second secret to back up. That key stays in .env on the server; a container gets only the file
 * with its own name (docker-compose.prod.yml, env_file). Who may call whom is infra/service-calls.json.
 * What the keys mean is in packages/platform/src/http/service-identity.ts, which has to derive the same.
 *
 * Prints service names, never a value.
 */
const { createECDH, createHmac, createPrivateKey, createPublicKey } = require('node:crypto');
const { mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');

const hmac = (key, text) => createHmac('sha256', key).update(text).digest('hex');
const inbound = (master, callee) => hmac(master, `inbound:${callee}`);

/**
 * F-033: the P-256 key pair login tokens are signed with, worked out from the server key like the rest,
 * so it needs no backup of its own. The services get the public half, which can check a token and not
 * make one. Only auth-service gets the private half.
 */
function accessTokenKey(master) {
  const ecdh = createECDH('prime256v1');
  for (let n = 0; ; n += 1) {
    const d = createHmac('sha256', master).update(`access-token:${n}`).digest();
    try {
      ecdh.setPrivateKey(d);
    } catch {
      continue; // not a number this curve takes (about 1 in 4 billion): the next one is
    }
    const point = ecdh.getPublicKey();
    const privateKey = createPrivateKey({
      format: 'jwk',
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: point.subarray(1, 33).toString('base64url'),
        y: point.subarray(33).toString('base64url'),
        d: d.toString('base64url'),
      },
    });
    return {
      privateKey,
      publicKey: createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64'),
    };
  }
}

/** { service: { NAME: value } } for every service in `calls` ({ caller: [callee, …] }). */
function serviceKeys(calls, master, previous = '') {
  if (!master) throw new Error('INTERNAL_SERVICE_KEY is empty');
  // The old one too during a rotation: a token signed with it stays valid until it expires.
  const publicKeys = [master, previous].filter(Boolean).map((m) => accessTokenKey(m).publicKey).join(',');
  return Object.fromEntries(
    Object.entries(calls).map(([name, callees]) => {
      for (const callee of callees) {
        if (!calls[callee]) throw new Error(`${name} calls ${callee}, which is not a service`);
      }
      return [
        name,
        {
          SERVICE_KEY_IN: inbound(master, name),
          SERVICE_KEY_IN_PREVIOUS: previous ? inbound(previous, name) : '',
          SERVICE_KEYS_OUT: callees.map((c) => `${c}=${hmac(inbound(master, c), name)}`).join(','),
          // What a script inside the container calls its own service with. No other service knows it.
          INTERNAL_SERVICE_KEY: hmac(master, `own:${name}`),
          INTERNAL_SERVICE_KEY_PREVIOUS: '',
          ACCESS_TOKEN_PUBLIC_KEYS: publicKeys,
          ...(name === 'auth' && {
            ACCESS_TOKEN_SIGNING_KEY: accessTokenKey(master)
              .privateKey.export({ type: 'pkcs8', format: 'der' })
              .toString('base64'),
          }),
        },
      ];
    }),
  );
}

/**
 * One value the way compose reads it: the last line wins, no CR, one layer of quotes off. Compose also
 * drops a comment behind the value and fills in a `$`. A key read differently here gives every container a
 * key the others do not know, so a value where the two could differ is refused, and the deploy stops.
 */
function readEnvFile(path, key) {
  const lines = [...readFileSync(path, 'utf8').matchAll(new RegExp(`^[ \\t]*(?:export[ \\t]+)?${key}[ \\t]*=(.*)$`, 'gm'))];
  const raw = (lines.at(-1)?.[1] ?? '').trim();
  const value = /^(['"]).*\1$/.test(raw) ? raw.slice(1, -1) : raw;
  if (!/^[\w+/=.:-]*$/.test(value)) {
    throw new Error(`${key} may hold letters, digits and _ + / = . : - only, with nothing behind it (openssl rand -hex 32)`);
  }
  return value;
}

const ROOT = resolve(__dirname, '..');
const CALLS = JSON.parse(readFileSync(join(ROOT, 'infra/service-calls.json'), 'utf8'));

/** Writes <out>/<service>.env for every service and returns what it wrote. */
function writeServiceKeys(master, previous = '', out = join(ROOT, '.deploy/service-keys')) {
  const keys = serviceKeys(CALLS, master, previous);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  for (const [name, values] of Object.entries(keys)) {
    const file = join(out, `${name}.env`);
    const text = Object.entries(values).map(([k, v]) => `${k}=${v}\n`).join('');
    // Beside it first: a compose that starts now never reads half a file.
    writeFileSync(`${file}.new`, text, { mode: 0o600 });
    renameSync(`${file}.new`, file);
  }
  return keys;
}

module.exports = { accessTokenKey, serviceKeys, writeServiceKeys };

if (require.main === module) {
  const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
  const envFile = process.argv.includes('--env') ? resolve(arg('--env')) : join(ROOT, '.env');
  const keys = writeServiceKeys(
    readEnvFile(envFile, 'INTERNAL_SERVICE_KEY'),
    readEnvFile(envFile, 'INTERNAL_SERVICE_KEY_PREVIOUS'),
    process.argv.includes('--out') ? resolve(arg('--out')) : undefined,
  );
  console.log(`service-keys: ${Object.keys(keys).length} services: ${Object.keys(keys).join(' ')}`);
}
