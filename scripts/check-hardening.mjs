#!/usr/bin/env node
/*
 * F-013: every production container drops every Linux capability, cannot gain one, and cannot write
 * to its own disk; and every image, ours and other people's, is named by digest.
 *
 *   node scripts/check-hardening.mjs [repo root]
 *
 * The rendered result of docker-compose.yml + docker-compose.prod.yml is judged, not the anchor, so
 * a service added without `<<: *hardened`, or one that overrides a key of it, is caught here. What a
 * container needs beyond nothing is listed below with its reason; the list is the review.
 * scripts/check-hardened-boot.sh proves the containers still work this way.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const yaml = createRequire(import.meta.url)('js-yaml');
const ROOT = process.argv[2] ?? '.';

const CAP_ADD = {
  postgres: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'], // root hands the data to user postgres
  scheduler: ['SETGID', 'SETUID'], // crond sets the user of every job
  cadvisor: ['SYSLOG', 'SYS_PTRACE'], // OOM kills are read from the kernel log
  caddy: ['NET_BIND_SERVICE'], // ports 80 and 443
};

const problems = [];
const load = (file) => yaml.load(readFileSync(join(ROOT, file), 'utf8')).services ?? {};
// js-yaml 5 leaves `<<` as a literal key. An anchor may merge another anchor, so to the bottom.
const flat = (node = {}) => {
  const { '<<': merged, ...own } = node;
  return merged ? { ...flat(merged), ...own } : own;
};

const base = load('docker-compose.yml');
const prod = load('docker-compose.prod.yml');
const names = [...new Set([...Object.keys(base), ...Object.keys(prod)])];
for (const name of names) {
  const svc = { ...flat(base[name]), ...flat(prod[name]) };
  const bad = (text) => problems.push(`${name}: ${text}`);
  if (svc.privileged) bad('is privileged, which is every capability at once');
  if (JSON.stringify(svc.cap_drop) !== '["ALL"]') bad('must `cap_drop: [ALL]`');
  if (!(svc.security_opt ?? []).includes('no-new-privileges:true')) bad('must set security_opt no-new-privileges:true');
  if (svc.read_only !== true) bad('must be read_only: true');
  if (!(svc.tmpfs ?? []).some((t) => String(t).startsWith('/tmp:'))) bad('must mount /tmp as a tmpfs with a size');
  for (const t of svc.tmpfs ?? []) if (!/:.*size=/.test(t)) bad(`tmpfs ${t} has no size: it could take the container's whole memory`);
  const added = [...(svc.cap_add ?? [])].sort();
  if (JSON.stringify(added) !== JSON.stringify(CAP_ADD[name] ?? [])) {
    bad(`adds [${added}], and this check allows [${CAP_ADD[name] ?? []}]. Write the reason beside CAP_ADD if it is needed.`);
  }
  const image = String(svc.image ?? '');
  // Ours carry the commit as their tag, and deploy.sh checks who signed them.
  if (!image.startsWith('${IMAGE_PREFIX') && !/@sha256:[0-9a-f]{64}$/.test(image)) bad(`image ${image || '(none)'} is not pinned by digest`);
}

// The AI web's two stacks, on the same server. Theirs may write to their own disk where they say why.
for (const file of ['infra/aiweb/docker-compose.yml', 'infra/aiweb-staging/docker-compose.yml']) {
  for (const [name, raw] of Object.entries(load(file))) {
    const svc = flat(raw);
    if (svc.privileged || JSON.stringify(svc.cap_drop) !== '["ALL"]' || !(svc.security_opt ?? []).includes('no-new-privileges:true')) {
      problems.push(`${file}: ${name} must drop every capability and set no-new-privileges, and not be privileged`);
    }
    if (JSON.stringify([...(svc.cap_add ?? [])].sort()) !== JSON.stringify(name === 'db' ? CAP_ADD.postgres : [])) {
      problems.push(`${file}: ${name} adds [${svc.cap_add}], which this check does not allow`);
    }
  }
}

// F-027: with a blank CLAMD_HOST hr-service scans nothing and says nothing. Only this file decides that.
if (flat(flat(prod.hr).environment).CLAMD_HOST !== 'clamav' || !prod.clamav) {
  problems.push('hr: CLAMD_HOST must be the clamav service of this file, or uploaded documents are not scanned');
}

const scanners = Object.keys(prod).filter((name) => (flat(prod[name]).networks ?? []).includes?.('scan'));
if (String(flat(prod.clamav).networks) !== 'scan' || scanners.sort().join() !== 'clamav,hr') {
  problems.push('clamav: it answers whoever reaches it, so it sits on the network `scan` alone, and only hr joins it there');
}

const dockerfiles = ['services', 'apps']
  .flatMap((dir) => readdirSync(join(ROOT, dir)).map((d) => join(dir, d, 'Dockerfile')))
  .concat(existsSync(join(ROOT, 'docker')) ? readdirSync(join(ROOT, 'docker')).filter((f) => f.endsWith('Dockerfile')).map((f) => join('docker', f)) : [])
  .filter((f) => existsSync(join(ROOT, f)));
for (const file of dockerfiles) {
  for (const [, image] of readFileSync(join(ROOT, file), 'utf8').matchAll(/^FROM\s+(\S+)/gm)) {
    // A stage reference (`FROM node-base`) carries no tag and is not pulled.
    if (image.includes(':') && !/@sha256:[0-9a-f]{64}$/.test(image)) problems.push(`${file}: FROM ${image} is not pinned by digest`);
  }
}

if (problems.length > 0) {
  console.error(problems.map((p) => `!! ${p}`).join('\n'));
  process.exit(1);
}
console.log(`ok: ${names.length} production services are hardened, and they and ${dockerfiles.length} Dockerfiles name images by digest`);
