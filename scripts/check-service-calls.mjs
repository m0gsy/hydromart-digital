#!/usr/bin/env node
// F-010: infra/service-calls.json says which service may call which, and a service gets a key for
// exactly those. Too short and a call is refused in production the first time somebody makes it; too
// long and a service that is broken into can go where it never had business.
//
// So the list has to be what docker-compose.prod.yml already says: a service is given the address of
// every service it calls (*_SERVICE_URL), and the scheduler's targets are in its crontab. And every
// service with keys has to be handed its file, under its own name, in production and in the test stack.
//
// Run: node scripts/check-service-calls.mjs [repo root]
import { readFileSync } from 'node:fs';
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
  if (!isShared(lines) && !lines.some((l) => /^\s+INTERNAL_SERVICE_KEY:|service-keys\//.test(l))) continue;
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

for (const [file, { services }] of [['docker-compose.prod.yml', prod], ['docker-compose.test.yml', test]]) {
  for (const [name, lines] of Object.entries(services)) {
    if (!calls[name]) continue;
    const text = lines.join('\n');
    if (!text.includes(`path: .deploy/service-keys/${name}.env,`)) problems.push(`${file}: ${name} is not given .deploy/service-keys/${name}.env`);
    if (!new RegExp(`^ +SERVICE_NAME: ${name}$`, 'm').test(text)) problems.push(`${file}: ${name} does not have SERVICE_NAME: ${name}`);
  }
}

if (problems.length > 0) {
  console.error(problems.map((p) => `check-service-calls: ${p}`).join('\n'));
  process.exit(1);
}
const edges = Object.values(calls).flat().length;
console.log(`check-service-calls: ${Object.keys(calls).length} services, ${edges} allowed calls, all accounted for`);
