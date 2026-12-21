#!/usr/bin/env node
/**
 * The audit recorder is on wherever writes are taken, and its refuse list names real routes.
 *
 *   node scripts/check-audit-rules.mjs
 *
 * Two ways a trail goes quietly wrong, and this holds both:
 *
 *  1. A service that takes writes does not install the recorder (`enableAuditTrail(app, name)` beside
 *     `enableMetrics` in its main.ts). Every mutating request of that service then leaves no row, and nothing
 *     says so. Each service is either on, or listed below with the reason.
 *  2. `REFUSE_FIRST` (packages/platform/src/nest/audit-rules.ts) is an EXACT list of the actions a money change
 *     makes. A route renamed in a controller stops matching its entry, and the change it guarded is silently no
 *     longer written first. Every entry must still be the action of a real route.
 *
 * The action of a route is what \`describeRoute\` makes of its URL (audit-mutations.interceptor.ts): the named
 * segments, joined by dots, with the verb appended when no named segment follows an id. A path parameter counts
 * as an id.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT, controllers, serviceNames } from './lib/route-inventory.mjs';

/** Services that do not install the global recorder, each with why. A service with no reason must install it. */
const NOT_GLOBAL = new Map([
  ['gateway-service', 'a pure proxy; it records who opened, downloaded and was refused itself (src/audit-view.ts)'],
  ['hr-service', 'writes its own trail, and writes pay first (src/infrastructure/http/audit.interceptor.ts)'],
  [
    'face-service',
    "called by hr-service with the internal key, which the recorder skips: the person who punched is recorded in hr-service's own trail",
  ],
  ['dashboard-service', 'reads only: it has no mutating route (checked below, so adding one fails here)'],
]);

const UUID = '00000000-0000-4000-8000-000000000000';
const isId = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) || /^\d+$/.test(s) || /^c[a-z0-9]{20,}$/i.test(s);

/** The same slug `describeRoute` makes (packages/platform/src/nest/audit-mutations.interceptor.ts). */
export function slugOf(method, full) {
  const segments = full
    .replace(/:[A-Za-z0-9_]+/g, UUID)
    .split('?')[0]
    .split('/')
    .filter(Boolean)
    .filter((s) => s !== 'api' && !/^v\d+$/.test(s));
  const idAt = segments.findIndex(isId);
  const named = segments.filter((s) => !isId(s));
  const verbs = { POST: 'created', PUT: 'changed', PATCH: 'changed', DELETE: 'deleted' };
  const trailingIsVerb = idAt !== -1 && named.length > 1 && segments.lastIndexOf(named[named.length - 1]) > idAt;
  return trailingIsVerb ? named.join('.') : [...named, verbs[method] ?? method.toLowerCase()].join('.');
}

const problems = [];
const all = controllers(ROOT);
const mutating = (service) =>
  all.filter((c) => c.service === service).flatMap((c) => c.routes.filter((r) => r.method !== 'GET'));

for (const service of serviceNames(ROOT)) {
  const main = join(ROOT, 'services', service, 'src', 'main.ts');
  if (!existsSync(main)) continue;
  const on = new RegExp(`enableAuditTrail\\(\\s*app,\\s*'${service}'`).test(readFileSync(main, 'utf8'));
  const reason = NOT_GLOBAL.get(service);
  if (!on && !reason) {
    problems.push(`${service}: main.ts does not call enableAuditTrail(app, '${service}') — its writes are not recorded. Install it beside enableMetrics, or list the service in NOT_GLOBAL with the reason.`);
  }
  if (on && reason) problems.push(`${service}: listed in NOT_GLOBAL but it installs the recorder — delete the entry.`);
  if (service === 'dashboard-service' && mutating(service).length > 0) {
    problems.push(`dashboard-service: has a mutating route now — install enableAuditTrail(app, 'dashboard-service') and drop it from NOT_GLOBAL.`);
  }
}
for (const service of NOT_GLOBAL.keys()) {
  if (!serviceNames(ROOT).includes(service)) problems.push(`NOT_GLOBAL names ${service}, which is not a service any more — delete the entry.`);
}

// 2. The refuse list names real routes.
const rules = readFileSync(join(ROOT, 'packages/platform/src/nest/audit-rules.ts'), 'utf8');
const listed = [...(/export const REFUSE_FIRST[^=]*= new Set\(\[([\s\S]*?)\]\);/.exec(rules)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
if (listed.length < 50) problems.push(`REFUSE_FIRST: read only ${listed.length} entries — the list moved or this reader broke.`);
const real = new Set();
for (const c of all) for (const r of c.routes) if (r.method !== 'GET') real.add(slugOf(r.method, r.full));
for (const action of listed) {
  if (!real.has(action)) problems.push(`REFUSE_FIRST names "${action}", which no controller route makes — a route was renamed or removed; update the list.`);
}

if (problems.length > 0) {
  console.error(`Audit rules check FAILED — ${problems.length} problem(s):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`Audit rules check OK — the recorder is on in every service that takes writes, and all ${listed.length} refuse-first actions are real routes.`);
