#!/usr/bin/env node
// F-010: infra/service-calls.json says which service may call which, and a service gets a key for
// exactly those. Too short and a call is refused in production the first time somebody makes it; too
// long and a service that is broken into can go where it never had business.
//
// So the list has to be what docker-compose.prod.yml already says: a service is given the address of
// every service it calls (*_SERVICE_URL), and the scheduler's targets are in its crontab. And every
// service with keys has to be handed its file, only its own, under its own name, in production and in
// the test stack.
//
// auth-service's internal routes also name their callers one by one (@InternalCallers). A service that
// calls a route which does not name it is refused in production, so that is checked here too.
//
// Run: node scripts/check-service-calls.mjs [repo root]
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.argv[2] ?? '.';
const read = (file) => readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');
const calls = JSON.parse(read('infra/service-calls.json'));
const problems = [];

/** { service: its lines } of a compose file, and the lines of its x-shared block. */
function compose(file) {
  const [head, body] = read(file).split(/^services:$/m);
  const services = {};
  let name;
  for (const line of body.split('\n')) {
    name = /^ {2}([\w-]+):$/.exec(line)?.[1] ?? name;
    if (name && !/^\s*#/.test(line)) (services[name] ??= []).push(line);
  }
  const shared = /^x-shared:.*\n((?: .*\n|\n)*)/m.exec(head)?.[1].split('\n') ?? [];
  return { services, shared };
}
const targets = (lines) =>
  lines.flatMap((l) => /^\s+\w+_SERVICE_URL: http:\/\/([\w-]+):\d+$/.exec(l)?.[1] ?? []);

const prod = compose('docker-compose.prod.yml');
const test = compose('docker-compose.test.yml');
const isShared = (lines) => lines.some((l) => l.trim() === '<<: *shared');

const wanted = {};
for (const [name, lines] of Object.entries(prod.services)) {
  if (!isShared(lines) && !lines.some((l) => l.includes('service-keys/'))) continue;
  wanted[name] = new Set([...(isShared(lines) ? targets(prod.shared) : []), ...targets(lines)]);
}
// The gateway knows every address because it forwards people's requests there. In its own name it only
// writes to the audit trail, and it is the one container the internet talks to.
wanted.gateway = new Set(['auth']);
for (const line of read('scripts/scheduler/crontab').split('\n')) {
  const job = /^[^#]*sweep\.sh \S+(?: ([\w-]+):\d+)?\s*$/.exec(line);
  if (job) wanted.scheduler.add(job[1] ?? 'order');
}
wanted.scheduler.add('admin'); // where every sweep reports that it ran

for (const name of new Set([...Object.keys(wanted), ...Object.keys(calls)])) {
  const has = new Set(calls[name] ?? []);
  const should = wanted[name] ?? new Set();
  if (!calls[name]) problems.push(`${name} is not in infra/service-calls.json`);
  if (!wanted[name]) problems.push(`${name} is in infra/service-calls.json but is no service of docker-compose.prod.yml`);
  for (const callee of should) if (!has.has(callee)) problems.push(`${name} calls ${callee}, which infra/service-calls.json does not allow`);
  for (const callee of has) if (!should.has(callee)) problems.push(`infra/service-calls.json lets ${name} call ${callee}, and nothing says it does`);
}

// The key all the others are worked out from. A container that holds it can sign as any service. Handing it the
// whole .env does the same; `$` stays out of that pattern because compose's own messages name the file.
for (const file of ['docker-compose.yml', 'docker-compose.prod.yml', 'docker-compose.test.yml']) {
  read(file).split('\n').forEach((line, i) => {
    if (/^[^#]*INTERNAL_SERVICE_KEY|^[^#$]*[\s[{'"/]\.env(?![\w.-])/.test(line)) problems.push(`${file}:${i + 1} hands a container the server's key; a service gets its own from its env_file`);
  });
}

for (const [file, { services }] of [['docker-compose.prod.yml', prod], ['docker-compose.test.yml', test]]) {
  for (const [name, lines] of Object.entries(services)) {
    if (!calls[name]) continue;
    const text = lines.join('\n');
    const files = [...text.matchAll(/service-keys\/([^,\s\]}'"]+)/g)].map((m) => m[1]);
    if (files.join() !== `${name}.env`) problems.push(`${file}: ${name} must be given .deploy/service-keys/${name}.env and no other key file (it has: ${files.join(', ') || 'none'})`);
    if (!new RegExp(`^ +SERVICE_NAME: ${name}$`, 'm').test(text)) problems.push(`${file}: ${name} does not have SERVICE_NAME: ${name}`);
  }
}

/** Every .ts file under a folder that is no test. */
const sources = (dir) =>
  readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) return sources(path);
    return /(?<!\.spec|\.d)\.ts$/.test(e.name) ? [path] : [];
  });

const AUTH = 'services/auth-service/src/modules/auth';
const routes = [];
for (const file of sources(AUTH).filter((f) => /\/internal[\w-]*\.controller\.ts$/.test(f))) {
  for (const [, names, path] of read(file).matchAll(/@InternalCallers\(([^)]*)\)\n\s*@(?:Get|Post|Put|Patch|Delete)\('([^']+)'\)/g)) {
    // `...BACKEND_SERVICES`: everybody but the two that have no business reading people.
    const callers = names.startsWith('...') ? Object.keys(calls).filter((n) => n !== 'gateway' && n !== 'scheduler') : [...names.matchAll(/'([\w-]+)'/g)].map((m) => m[1]);
    // The path as a caller writes it: whole behind auth/internal/, or as a string of its own that is put there.
    const written = path.replace(/:\w+/g, String.raw`[^/'"]+`);
    routes.push({ path, callers, use: new RegExp(`(?:auth/internal/|['"\`])${written}(?=['"\`?\\s]|$)`, 'm') });
  }
}
if (routes.length === 0) problems.push(`no @InternalCallers route found in ${AUTH}: this check no longer reads it`);
const users = Object.keys(calls).flatMap((name) => {
  if (name === 'auth') return []; // its own container is always let in
  if (name === 'scheduler') return [[name, read('scripts/scheduler/crontab')]];
  const src = `services/${name}-service/src`;
  // `job: '…'` is the name of a sweep on admin's health screen, not a call.
  return existsSync(join(root, src)) ? sources(src).map((f) => [name, read(f).replace(/\bjob: '[^']*'/g, '')]) : [];
});
let named = 0;
for (const [name, text] of users) {
  if (!text.includes('auth/internal/')) continue;
  for (const { path, callers, use } of routes) {
    if (!use.test(text)) continue;
    named++;
    if (!callers.includes(name)) problems.push(`${name} calls auth/internal/${path}, whose @InternalCallers does not name it`);
  }
}

if (problems.length > 0) {
  console.error(problems.map((p) => `check-service-calls: ${p}`).join('\n'));
  process.exit(1);
}
const edges = Object.values(calls).flat().length;
console.log(`check-service-calls: ${Object.keys(calls).length} services, ${edges} allowed calls, all accounted for; ${named} uses of auth's ${routes.length} internal routes, all named`);
