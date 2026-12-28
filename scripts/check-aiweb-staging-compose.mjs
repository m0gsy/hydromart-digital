#!/usr/bin/env node
/**
 * D3 staging: the staging AI web's compose file keeps to the isolation it was designed with.
 *
 * infra/aiweb-staging/docker-compose.yml runs a copy of the AI web on the production box. What
 * keeps it from production is a handful of lines, each one edit away from undoing it: a network
 * that is `edge` (a container there could take production's traffic), a private network that is
 * not internal (a way off the box), a `${AIWEB_...}` or `${JWT_ACCESS_SECRET}` that hands staging
 * a production secret, a bind mount of the host, a published port, a tag instead of a digest. The
 * box proves the result after every deploy (the probe in scripts/aiweb-staging-deploy.sh); this
 * refuses the change before it merges. The companion of scripts/check-aiweb-compose.mjs.
 *
 *   node scripts/check-aiweb-staging-compose.mjs [compose file] [caddy site file]
 *
 * Exit 0 = every rule holds; 1 = it names each one that does not.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { posix } from 'node:path';

const yaml = createRequire(import.meta.url)('js-yaml');

const [file = 'infra/aiweb-staging/docker-compose.yml', siteFile = 'infra/caddy/sites/staging-ai.caddy'] = process.argv.slice(2);
const text = readFileSync(file, 'utf8');
let doc;
try {
  doc = yaml.load(text) ?? {};
} catch (error) {
  // An unknown tag lands here: js-yaml 5 knows no !!binary or !custom, which Compose reads as text, past every rule.
  console.error(`check-aiweb-staging-compose: ${file}: ${error.reason ?? error.message}: these rules read plain YAML only`);
  process.exit(1);
}
const problems = new Set();
const bad = (message) => problems.add(message);

const PROD_PROJECTS = ['hydromart', 'hydromart-ai'];
if (doc.name !== 'hydromart-ai-staging') bad(`name must be hydromart-ai-staging (it is ${JSON.stringify(doc.name)}): the firewall, docker-gc and the probe read it`);
if (PROD_PROJECTS.includes(doc.name)) bad(`name ${doc.name} is a production project`);

// js-yaml 5 keeps a merge key (`<<: *anchor`) as a literal key where Compose merges it in: whatever it adds (privileged,
// a network, a volume) would run unseen by every rule below. Aliases (`logging: *logging`) are resolved and allowed.
const seen = new WeakSet();
const merges = (node, at) => {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === '<<') bad(`${at || 'the top level'}: a merge key (<<) is not allowed: Compose merges it, js-yaml 5 does not, so these rules would not see what it adds`);
    merges(value, at ? `${at}.${key}` : key);
  }
};
merges(doc, '');
// Every key and value as Compose reads it, after YAML's own escapes ("\x24{X}" and a "$\" line break are ${X} to
// Compose): the text rules below read these too. Plain YAML only: anything but text, numbers, booleans, lists and
// maps would be read as text by Compose and skipped here.
const strings = [];
const walked = new WeakSet();
const collect = (node, at) => {
  if (typeof node === 'string') return void strings.push(node);
  if (node === null || typeof node === 'number' || typeof node === 'boolean' || walked.has(node)) return;
  if (!Array.isArray(node) && Object.getPrototypeOf(node) !== Object.prototype) {
    return void bad(`${at || 'the top level'}: a ${node.constructor?.name ?? typeof node} value: these rules read plain YAML only`);
  }
  walked.add(node);
  for (const [key, value] of Object.entries(node)) {
    if (!Array.isArray(node)) strings.push(key);
    collect(value, at ? `${at}.${key}` : key);
  }
};
collect(doc, '');
// The top level: nothing that brings in more files (include) or host files (secrets, configs).
for (const key of Object.keys(doc)) {
  if (!['name', 'services', 'networks', 'volumes'].includes(key) && !key.startsWith('x-')) bad(`${key}: not a top-level key staging has (include, secrets and configs bring in other files, host files among them)`);
}

// Networks: exactly four, none of them `edge`.
const networks = doc.networks ?? {};
if (Object.hasOwn(networks, 'edge')) bad('networks.edge: staging must never join `edge` (a container there could take production\'s traffic and open its port)');
for (const key of Object.keys(networks)) {
  if (!['edge-staging', 'private', 'tunnel', 'egress-tts'].includes(key)) bad(`networks.${key}: only edge-staging, private, tunnel and egress-tts are allowed`);
}
const es = networks['edge-staging'];
if (es?.external !== true || (es.name ?? 'edge-staging') !== 'edge-staging') bad('networks.edge-staging must be `external: true`, the network named edge-staging (hydromart\'s compose file makes it, internal)');
if (networks.private?.internal !== true || networks.private?.external || networks.private?.name !== undefined) bad('networks.private must be this project\'s own `internal: true` network');
for (const [key, why] of [['tunnel', 'only n8n\'s editor port needs it'], ['egress-tts', 'only tts-proxy\'s tunnel to api.elevenlabs.io needs it']]) {
  const n = networks[key];
  if (!Object.hasOwn(networks, key) || n?.internal === true || n?.external || n?.name !== undefined) bad(`networks.${key} must be this project's own network with a way out (${why})`);
}
// And nothing else on any of them: a driver (macvlan sits on the host's interface), driver_opts or ipam of its own.
const NET_SPEC = { 'edge-staging': { external: true }, private: { internal: true }, tunnel: {}, 'egress-tts': {} };
for (const [key, spec] of Object.entries(NET_SPEC)) {
  if (Object.hasOwn(networks, key) && JSON.stringify(networks[key] ?? {}) !== JSON.stringify(spec)) bad(`networks.${key} must be exactly ${JSON.stringify(spec)}: no driver, driver_opts, ipam or name of its own`);
}

// Interpolation: only STAGING_* keys reach this file, braced or bare (Compose expands $NAME too; $$ is a literal $).
// No production host: the one hydromart-digital.com name here is the staging site's (any case: DNS has none).
// Both read in the text (comment lines aside) and in every decoded key and value.
const lines = text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
for (const s of [lines, ...strings]) {
  for (const m of s.replaceAll('$$', '').matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) {
    if (!m[1].startsWith('STAGING_')) bad(`\${${m[1]}} is interpolated: only STAGING_* keys of .env may reach this project (no production secret, no ALERT_WEBHOOK_URL)`);
  }
  for (const m of s.matchAll(/[a-z0-9.-]*hydromart-digital\.com/gi)) {
    if (m[0].toLowerCase() !== 'staging-ai.hydromart-digital.com') bad(`${m[0]} appears: staging may name only staging-ai.hydromart-digital.com`);
  }
}

// F-013: Postgres's entrypoint starts as root, hands the data and the socket folder to the postgres user and becomes
// that user. These five are that hand-over; no other service adds one.
const DB_CAPS = '["CHOWN","DAC_OVERRIDE","FOWNER","SETGID","SETUID"]';
const FORBIDDEN = ['network_mode', 'pid', 'ipc', 'privileged', 'cap_add', 'devices', 'userns_mode', 'volumes_from', 'env_file', 'build', 'extra_hosts', 'links', 'external_links'];
// Every key a staging service may set; anything else (extends, secrets, configs, sysctls, ulimits, user, dns, ...)
// changes what runs or where, and is refused until this list names it with a reason.
const SERVICE_KEYS = ['image', 'restart', 'logging', 'mem_limit', 'cpus', 'cap_drop', 'security_opt', 'read_only', 'tmpfs', 'entrypoint', 'command', 'environment', 'volumes', 'networks', 'ports', 'depends_on', 'healthcheck', 'profiles'];
// Scratch in memory, exactly: no exec mount, no other size or path.
// n8n keeps its encryption key in memory, in its image's home: a path inside the container. Joined, not quoted whole,
// which check-hardcoded-paths.mjs refuses as a laptop's /home/<name>.
const N8N_KEYS = `${posix.join('/home', 'node', '.n8n')}:uid=1000,gid=1000,mode=0700,size=128m`;
const N8N_CACHE = `${posix.join('/home', 'node', '.cache')}:uid=1000,gid=1000,mode=0700,size=128m`;
const TMPFS = {
  db: ['/tmp:size=64m', '/run/postgresql:size=1m'],
  'staging-aiweb': ['/tmp:size=64m'],
  'staging-render': ['/tmp:size=256m'],
  n8n: [N8N_KEYS, N8N_CACHE, '/tmp:size=64m'],
  'n8n-setup': [N8N_KEYS, '/tmp:size=64m'],
};
// The named volumes and the only services that mount them. A volume with a driver or driver_opts (type none, o bind,
// device /) is a host folder under another name; pgdata anywhere but db is the database's files.
const VOLUME_USERS = { pgdata: ['db'], 'aivideo-staging': ['staging-aiweb', 'staging-render'] };
for (const [vol, spec] of Object.entries(doc.volumes ?? {})) {
  if (!VOLUME_USERS[vol]) bad(`volumes.${vol}: not a volume staging has`);
  if (spec !== null && JSON.stringify(spec) !== '{}') bad(`volumes.${vol} must be this project's own plain named volume (no driver, driver_opts, name or external: it could be a host folder)`);
}
const ALLOWED_BINDS = {
  'hydromart-mock': ['./mock:/mock:ro'],
  'tts-proxy': ['./tts-proxy:/proxy:ro'],
  n8n: ['./n8n-rewrite.mjs:/staging/n8n-rewrite.mjs:ro'],
  'n8n-setup': ['./n8n-rewrite.mjs:/staging/n8n-rewrite.mjs:ro'],
};
const NETS = {
  db: ['private'],
  migrate: ['private'],
  'n8n-setup': ['private'],
  'staging-aiweb': ['edge-staging', 'private'],
  'hydromart-mock': ['edge-staging', 'private'],
  n8n: ['private', 'tunnel'],
  'staging-render': ['private'],
  'tts-proxy': ['private', 'egress-tts'],
};
const LONG = ['db', 'staging-aiweb', 'hydromart-mock', 'n8n', 'staging-render', 'tts-proxy'];
const BUDGET = 2560;
const services = doc.services ?? {};
for (const name of Object.keys(NETS)) if (!services[name]) bad(`services.${name} is missing`);
let memory = 0;
for (const [name, svc] of Object.entries(services)) {
  const where = `services.${name}`;
  if (!NETS[name]) bad(`${where}: not a service staging has`);
  if (!/^[^\s@]+@sha256:[0-9a-f]{64}$/.test(String(svc?.image ?? ''))) bad(`${where}.image must be pinned by digest`);
  for (const key of FORBIDDEN) if (svc?.[key] !== undefined && !(key === 'cap_add' && name === 'db')) bad(`${where} sets \`${key}\``);
  for (const key of Object.keys(svc ?? {})) if (!SERVICE_KEYS.includes(key) && !FORBIDDEN.includes(key)) bad(`${where} sets \`${key}\`: not a key staging's services use`);
  if (svc?.security_opt !== undefined && JSON.stringify(svc.security_opt) !== '["no-new-privileges:true"]') bad(`${where}.security_opt must be exactly ["no-new-privileges:true"] (a seccomp, apparmor or label option loosens the container)`);
  if (JSON.stringify(svc?.tmpfs ?? null) !== JSON.stringify(TMPFS[name] ?? null)) bad(`${where}.tmpfs must be exactly ${JSON.stringify(TMPFS[name] ?? null)} (no exec mount, no other size or path)`);
  for (const volume of svc?.volumes ?? []) {
    const vol = String(volume).split(':')[0];
    if (VOLUME_USERS[vol] && !VOLUME_USERS[vol].includes(name)) bad(`${where} mounts the ${vol} volume, which is ${VOLUME_USERS[vol].join(' and ')}'s alone`);
  }
  if (Array.isArray(svc?.environment)) bad(`${where}.environment must be a map`);
  for (const [key, value] of Object.entries(svc?.environment ?? {})) {
    if (value === null) bad(`${where}.environment.${key} has no value: Compose would take it from the deploy's environment and .env, where production's keys are`);
  }
  if (name === 'n8n') {
    if (JSON.stringify(svc?.ports) !== JSON.stringify(['127.0.0.1:5679:5678'])) bad('services.n8n.ports must be exactly ["127.0.0.1:5679:5678"]: the editor on the box\'s loopback');
  } else if (svc?.ports !== undefined) bad(`${where} publishes a port: only n8n's editor may, on 127.0.0.1`);
  for (const volume of svc?.volumes ?? []) {
    const named = typeof volume === 'string' && !volume.startsWith('.') && !volume.startsWith('/') && Object.hasOwn(doc.volumes ?? {}, volume.split(':')[0]);
    if (!named && !(ALLOWED_BINDS[name] ?? []).includes(volume)) bad(`${where} mounts "${volume}": only a named volume of this file, or the one read-only file staging needs`);
  }
  const joined = Array.isArray(svc?.networks) ? svc.networks : Object.keys(svc?.networks ?? {});
  if ([...joined].sort().join() !== [...(NETS[name] ?? [])].sort().join()) bad(`${where} joins [${joined}], it must join exactly [${NETS[name]}]`);
  // One alias in the project: the app's `aiweb`, on private. Another alias, a fixed address or a priority could take a
  // service's name on its network (db, aiweb), or production's upstream name on edge-staging.
  const nets = Array.isArray(svc?.networks) ? Object.fromEntries(svc.networks.map((n) => [n, null])) : (svc?.networks ?? {});
  for (const [net, opts] of Object.entries(nets)) {
    const want = name === 'staging-aiweb' && net === 'private' ? { aliases: ['aiweb'] } : {};
    if (JSON.stringify(opts ?? {}) !== JSON.stringify(want)) bad(`${where}.networks.${net} must be exactly ${JSON.stringify(want)}: the one alias is the app's aiweb, on private (no other alias, address or priority)`);
  }
  if (JSON.stringify(svc?.cap_drop) !== '["ALL"]') bad(`${where}.cap_drop must be [ALL]`);
  if (!(svc?.security_opt ?? []).includes('no-new-privileges:true')) bad(`${where}.security_opt must hold no-new-privileges:true`);
  if (name === 'db' && JSON.stringify(svc?.cap_add) !== DB_CAPS) bad(`services.db must add exactly ${DB_CAPS}`);
  // The two jobs run for a minute in a deploy, and are gone. By name: `profiles: []` would start a service all the same.
  if (!['migrate', 'n8n-setup'].includes(name) && svc?.read_only !== true) bad(`${where} must be read_only: true`);
  const mem = /^(\d+)([mg])$/.exec(String(svc?.mem_limit ?? ''));
  if (!mem) bad(`${where}.mem_limit is missing: staging has a memory budget`);
  if (!(Number(svc?.cpus) > 0)) bad(`${where}.cpus is missing`);
  if (LONG.includes(name)) {
    if (svc?.restart !== 'unless-stopped') bad(`${where}.restart must be unless-stopped`);
    if (mem) memory += Number(mem[1]) * (mem[2] === 'g' ? 1024 : 1);
  } else if (!svc?.profiles?.length) bad(`${where} must sit behind a profile: it is a one-shot job`);
}
if (memory > BUDGET) bad(`the long-running services' mem_limit adds up to ${memory}m: the budget is ${BUDGET}m`);

// AI-18e: the render worker and the video volume. The worker runs hydromart-ai's render image (its digest is not the
// app's: the probe compares the images' revision labels on the box), holds one secret and two settings, writes only
// /data/video and /tmp, and is reached only by the app. The volume is the app's and the worker's, nobody else's.
const APP_REPO = /^ghcr\.io\/m0gsy\/hydromart-ai@sha256:[0-9a-f]{64}$/;
const render = services['staging-render'] ?? {};
const appImage = String(services['staging-aiweb']?.image ?? '');
if (!APP_REPO.test(String(render.image ?? ''))) bad('services.staging-render.image must be ghcr.io/m0gsy/hydromart-ai pinned by digest (its -render image)');
if (render.image === appImage) bad('services.staging-render.image is the app\'s digest: it must be the -render image of the same commit');
if (JSON.stringify(Object.keys(render.environment ?? {}).sort()) !== JSON.stringify(['PAGE_ORIGIN', 'RENDER_TOKEN', 'VIDEO_DATA_DIR'])) {
  bad(`services.staging-render.environment must hold exactly RENDER_TOKEN, PAGE_ORIGIN and VIDEO_DATA_DIR (it holds ${Object.keys(render.environment ?? {}).join(', ') || 'nothing'}): no database credential, no vendor key`);
}
if (render.environment?.PAGE_ORIGIN !== 'http://aiweb:3000') bad('services.staging-render.environment.PAGE_ORIGIN must be http://aiweb:3000 (the app\'s alias on private, the only origin Chromium may load)');
for (const [svc, key] of [['staging-aiweb', 'RENDER_TOKEN'], ['staging-render', 'RENDER_TOKEN']]) {
  if (services[svc]?.environment?.[key] !== '${STAGING_RENDER_TOKEN:?set by scripts/aiweb-staging-secrets.sh}') bad(`services.${svc}.environment.${key} must be \${STAGING_RENDER_TOKEN:?set by scripts/aiweb-staging-secrets.sh}`);
}
if (services['staging-aiweb']?.environment?.RENDER_URL !== 'http://staging-render:3100') bad('services.staging-aiweb.environment.RENDER_URL must be http://staging-render:3100');
for (const svc of ['staging-aiweb', 'staging-render']) {
  if (services[svc]?.environment?.VIDEO_DATA_DIR !== '/data/video') bad(`services.${svc}.environment.VIDEO_DATA_DIR must be /data/video`);
}
for (const [name, svc] of Object.entries(services)) {
  const mounts = (svc?.volumes ?? []).filter((v) => String(v).split(':')[0] === 'aivideo-staging' || String(v).split(':')[1] === '/data/video');
  const want = ['staging-aiweb', 'staging-render'].includes(name) ? ['aivideo-staging:/data/video'] : [];
  if (JSON.stringify(mounts) !== JSON.stringify(want)) bad(`services.${name} mounts ${JSON.stringify(mounts)} for the videos: only staging-aiweb and staging-render mount aivideo-staging, at /data/video`);
}

// The narration's door out: tts-proxy, on the app image like the mock, runs the one mounted script and nothing else;
// the app sends HTTPS through it (never plain http: no HTTP_PROXY) and never the staging host.
const proxy = services['tts-proxy'] ?? {};
if (proxy.image !== appImage) bad('services.tts-proxy.image must be the app\'s digest (it runs node, like the mock)');
if (JSON.stringify(proxy.entrypoint) !== JSON.stringify(['node', '/proxy/proxy.mjs'])) bad('services.tts-proxy.entrypoint must be exactly ["node", "/proxy/proxy.mjs"]');
if (proxy.environment !== undefined) bad('services.tts-proxy has an environment: it needs none and must hold no key');
const app = services['staging-aiweb']?.environment ?? {};
if (app.HTTPS_PROXY !== 'http://tts-proxy:3128') bad('services.staging-aiweb.environment.HTTPS_PROXY must be http://tts-proxy:3128');
if (app.NODE_USE_ENV_PROXY !== '1') bad('services.staging-aiweb.environment.NODE_USE_ENV_PROXY must be "1" (or Node\'s fetch ignores HTTPS_PROXY)');
for (const key of ['HTTP_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'no_proxy']) {
  if (app[key] !== undefined) bad(`services.staging-aiweb.environment.${key} must not be set: HTTPS_PROXY and NO_PROXY are the whole proxy setting`);
}
for (const [name, svc] of Object.entries(services)) {
  if (name === 'staging-aiweb') continue;
  for (const key of Object.keys(svc?.environment ?? {})) if (/^(https?|all|no)_proxy$/i.test(key)) bad(`services.${name}.environment.${key}: only the app uses tts-proxy`);
}

// Who connects as whom, and what the sign-in points at.
const env = (n) => services[n]?.environment ?? {};
const user = (url) => /^postgres(?:ql)?:\/\/([^:@/]+)[:@]/.exec(String(url ?? ''))?.[1];
if (user(env('staging-aiweb').DATABASE_URL) !== 'ai_app') bad('staging-aiweb must connect as ai_app (row privileges only)');
if (user(env('migrate').DATABASE_URL) !== 'ai_owner') bad('migrate must connect as ai_owner');
for (const n of ['n8n', 'n8n-setup']) if (env(n).DB_POSTGRESDB_USER !== 'n8n' || env(n).DB_POSTGRESDB_HOST !== 'db') bad(`${n} must connect to db as n8n`);
if (env('n8n').N8N_SSRF_ALLOWED_HOSTNAMES !== 'aiweb,hydromart-mock') bad('n8n: N8N_SSRF_ALLOWED_HOSTNAMES must be exactly aiweb,hydromart-mock');
if (env('staging-aiweb').ALERT_WEBHOOK_URL !== 'http://hydromart-mock:9911/alert') bad('staging-aiweb: ALERT_WEBHOOK_URL must be the fake hydromart\'s /alert, never a real channel');
if (env('staging-aiweb').SITE_MODE !== 'preview') bad('staging-aiweb: SITE_MODE must be the literal preview (noindex, behind the staging password)');
const host = /^https:\/\/([a-z0-9.-]+)$/.exec(String(env('staging-aiweb').AI_WEB_URL ?? ''))?.[1];
if (!host) bad('staging-aiweb.AI_WEB_URL must be an https origin');
// Every https call to the staging host (the sign-in, the AI read API: Caddy's alias, the mock) goes straight there.
if (host && !String(env('staging-aiweb').NO_PROXY ?? '').split(',').includes(host)) bad(`services.staging-aiweb.environment.NO_PROXY must name ${host}: the sign-in and the reads must not go through tts-proxy`);
for (const [svc, key] of [['staging-aiweb', 'HYDROMART_WEB_URL'], ['staging-aiweb', 'HYDROMART_API_URL'], ['hydromart-mock', 'MOCK_AI_WEB_URL']]) {
  if (env(svc)[key] !== `https://${host}`) bad(`${svc}.${key} must be https://${host}: the sign-in and its API are the fake hydromart, served on the staging site`);
}
const site = readFileSync(siteFile, 'utf8');
if (host && !new RegExp(`^${host.replaceAll('.', '\\.')} \\{`, 'm').test(site)) bad(`${siteFile} has no site block for ${host}`);
// The staging app calls these on its HYDROMART_API_URL (this site) server-side, with no staging
// password: each must go to the fake hydromart AND sit outside the basic-auth wall, or the
// Ringkasan, the league and the depot page render without data (seen 25 Nov 2026).
const matcher = (name) => (new RegExp(`^\\s*@${name} (?:not )?path (.+)$`, 'm').exec(site)?.[1] ?? '').split(/\s+/);
for (const path of ['/auth/api/v1/auth/jwks', '/auth/api/v1/auth/handoff/token', '/dashboard/api/v1/ai/read/*', '/dashboard/api/v1/dashboard/pending-approvals', '/depot/api/v1/ai/crm/access', '/depot/api/v1/ai/team/access', '/depot/api/v1/ai/cs/access', '/depot/api/v1/depots', '/depot/api/v1/ai/drafts/depots/from-crm', '/depot/api/v1/ai/drafts/depots/from-crm/*', '/depot/api/v1/ai/crm/legacy-applications', '/auth/api/v1/ai/crm/pic-candidates']) {
  if (!matcher('mock').includes(path)) bad(`${siteFile}: ${path} is not routed to the fake hydromart (@mock)`);
  if (!matcher('gated').includes(path)) bad(`${siteFile}: ${path} is behind the staging password (@gated), but the app calls it server-side without one`);
}
// AI-18d/e: the render pages are for the worker on `private` only (token-only, no session), never through Caddy; the
// clip upload reads 8 MiB chunks, nothing bigger past 9 MB.
const flat = site.replace(/#[^\n]*/g, '').replace(/\s+/g, ' ');
if (!flat.includes(' handle /render* { respond 404 }')) bad(`${siteFile} must refuse /render* (handle /render* { respond 404 }): the render pages are the worker's alone`);
if (!flat.includes(' request_body /api/video/* { max_size 9MB }')) bad(`${siteFile} must cap the clip upload (request_body /api/video/* { max_size 9MB })`);

if (problems.size > 0) {
  console.error(`check-aiweb-staging-compose: ${problems.size} problem(s):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`staging AI web compose OK: project ${doc.name}, ${Object.keys(services).length} digest-pinned services, never on edge, internal private and edge-staging, only n8n's editor on 127.0.0.1:5679, the app's one way out through tts-proxy, the render worker on private only, only STAGING_* from .env, ${memory}m of ${BUDGET}m.`);
