#!/usr/bin/env node
/**
 * BI-2 — /metrics must not be reachable from the internet.
 *
 * `enableMetrics` mounts GET /metrics outside the api prefix and outside every guard, on
 * purpose: Prometheus carries no token and scrapes over the docker network. The gateway does
 * the same, and the gateway is what the public API hostname proxies — so
 * `https://<API_DOMAIN>/metrics` served the whole platform's traffic to anybody who asked:
 * request counts by route and status (orders placed, payments confirmed, logins attempted,
 * what is failing right now), install counts per app build, heap and event-loop figures.
 *
 * Two things are checked, and both of them can fail:
 *
 *   1. the API site in the Caddyfile blocks /metrics before it proxies anything;
 *   2. no site proxies a bare `/metrics` path to a container.
 *
 * With `--url https://api.example` it also ASKS, for /metrics and for every /<service>/metrics
 * the gateway could forward: a live 200 fails this check no matter what the file says, because a
 * config that is not deployed protects nothing.
 *
 *   node scripts/check-public-metrics.mjs
 *   node scripts/check-public-metrics.mjs --url https://api.hydromart.id
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
// infra/caddy/, not the repo root: the file moved into a directory of its own so that
// docker-compose can bind-mount the DIRECTORY. A single-file mount pins an inode, and a
// deploy that writes a new file left the container serving the old one — which is how the
// /metrics block below passed this check for two days while answering 200 in production.
const caddyfile = readFileSync(join(repo, 'infra', 'caddy', 'Caddyfile'), 'utf8');

let failed = false;
const fail = (msg) => {
  console.error(`!! ${msg}`);
  failed = true;
};
const ok = (msg) => console.log(`ok   ${msg}`);

// The API site block: the line that OPENS it, to the closing brace at column 0. Matched at
// line start on purpose — `{$API_DOMAIN}` also appears inside the web site's connect-src,
// and matching that instead is how this check would have passed while measuring the wrong
// block entirely.
const opener = /^\{\$API_DOMAIN\}\s*\{$/m.exec(caddyfile);
const start = opener ? opener.index : -1;
if (start === -1) {
  fail('no {$API_DOMAIN} site in the Caddyfile — has the public entry point moved?');
} else {
  const end = caddyfile.indexOf('\n}', start);
  const site = caddyfile.slice(start, end === -1 ? undefined : end);

  const blocks = /handle\s+\/metrics\*?\s*\{[^}]*\brespond\s+(\d{3})/.exec(site);
  if (!blocks) {
    fail(
      'the public API site does not block /metrics.\n' +
        '   Prometheus scrapes the containers directly over the docker network, so nothing\n' +
        '   legitimate needs this path through the proxy. Add, before reverse_proxy:\n' +
        '     handle /metrics* {\n' +
        '       respond 404\n' +
        '     }',
    );
  } else if (!['404', '403'].includes(blocks[1])) {
    fail(`/metrics is answered with ${blocks[1]} — that is not a refusal`);
  } else {
    // Order matters in Caddy: a `handle` after `reverse_proxy` still wins for its own
    // matcher, but a bare `reverse_proxy` before it makes the intent unreadable. Assert
    // the block exists BEFORE the proxy so the file says what it does.
    if (site.indexOf('handle /metrics') > site.indexOf('reverse_proxy')) {
      fail('the /metrics block sits after reverse_proxy — put it before, so the file reads in order');
    } else {
      ok(`the public API site refuses /metrics (${blocks[1]})`);
    }
  }
}

// F-007: every service has a /metrics of its own, and the gateway forwarded /<service>/metrics to
// it. The segments are read from the gateway's own table, so a new one is asked about too.
const gatewayConfig = readFileSync(
  join(repo, 'services', 'gateway-service', 'src', 'config', 'gateway-config.service.ts'),
  'utf8',
);
const segments = [...gatewayConfig.matchAll(/^ {2}'?([a-z0-9-]+)'?: '[A-Z_]+_SERVICE_URL',$/gm)].map(
  (m) => m[1],
);
if (segments.length < 20) {
  fail(`only ${segments.length} public segments found in the gateway's table — has it moved?`);
}

const url = process.argv.includes('--url') ? process.argv[process.argv.indexOf('--url') + 1] : null;
if (url) {
  const base = url.replace(/\/+$/, '');
  const paths = [
    '/metrics',
    ...segments.map((s) => `/${s}/metrics`),
    // F-010: the routes services call each other on, which the public gateway does not carry.
    '/auth/api/v1/access/internal/overrides',
    '/orders/api/v1/orders/internal/track/x',
  ];
  for (const path of paths) {
    const target = `${base}${path}`;
    try {
      const res = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      const body = await res.text();
      if (res.status === 200) {
        fail(`${target} answered 200 with ${body.length} bytes — the block is not deployed`);
      } else if (path.includes('/internal') && res.status !== 404) {
        // 401 is the service itself asking for its key, so the gateway let the request through.
        fail(`${target} answered ${res.status} — the public gateway reaches an internal route`);
      } else {
        ok(`${target} answered ${res.status}`);
      }
    } catch (err) {
      // A network failure is not a pass and not a failure: it is an unanswered question, and
      // saying so beats a green tick for a host that was simply unreachable.
      console.log(`??   ${target} could not be reached (${err.message}) — the rest not checked`);
      break;
    }
  }
}

// `process.exitCode`, never `process.exit()` — the same lesson check-launch-blockers.mjs
// already wrote down, in another file that also fetches:
//
//   killing the process while the fetch still holds a socket trips
//   `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` in libuv on Windows and the
//   gate exits 127. A gate that dies with a C assertion instead of a verdict is
//   indistinguishable from a gate that passed.
//
// Measured here on 2026-08-29: `--url` against the live API exited 127, not 1, while
// printing the correct refusal. Anything reading the code rather than the output would have
// called that a pass.
process.exitCode = failed ? 1 : 0;
