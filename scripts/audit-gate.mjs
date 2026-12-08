#!/usr/bin/env node
// Dependency-vulnerability CI gate (T4).
//
// Fails CI when `npm audit --omit=dev` reports a high/critical advisory that is
// NOT in the reviewed allowlist below. Production deps only — dev/build tooling
// vulns don't ship. New unreviewed highs block the PR; that's the point.
//
// To accept a residual vuln: add its GHSA id here WITH a one-line rationale and
// an upgrade path. This list IS the triage record — keep it honest, prune it
// when a real fix lands. Plain node + `npm audit --json`, no extra dependency.
//
// Run: npm run audit:ci

import { execFileSync } from 'node:child_process';

// GHSA id -> why it's accepted (no fix without a breaking change; low real risk).
// Re-check every release; delete the entry the moment a non-breaking fix exists.
//
// Go-live sign-off 2026-10-18: the product owner (lwahyualdi) accepted the residual high
// advisories listed below for go-live. Review again when upstream ships a fix or at the next audit.
const ALLOWLIST = {
  // exceljs@4 pulls a vulnerable archiver/zip chain. This CVE is in v3/v5 with a
  // `buf` argument; exceljs passes none, and hr-service only GENERATES reports
  // from trusted HR-authored data (never parses attacker-supplied xlsx).
  // Moderate, so it does not block the gate anyway — kept as the triage record.
  'GHSA-w5hq-g745-h8pq': 'exceljs>uuid buffer-bounds — v3/v5 with buf arg; exceljs passes no buf',

  // brace-expansion (GHSA-mh99-v99m-4gvg, GHSA-rgw5-rvv9-x895) and postcss
  // (GHSA-qx2v-qp2m-jg93, GHSA-6g55-p6wh-862q, GHSA-r28c-9q8g-f849,
  // GHSA-fxqj-rqcc-2cmp) were allowlisted here until 2026-08-05. Both are now
  // FIXED by patch-level `overrides` in the root package.json — 1.1.18 / 2.1.4
  // and ^8.5.23. Entries deleted rather than kept: an allowlist that outlives
  // its vuln stops being a triage record.

  // sharp@0.34.5 is next's OPTIONAL image-optimization engine. No
  // images.remotePatterns is configured, so only local/bundled assets are
  // optimized — no attacker-controlled image reaches libvips. hr-service's own
  // sharp is bumped to 0.35.3 (patched); this entry is next's copy only.
  'GHSA-f88m-g3jw-g9cj':
    'sharp libvips CVEs — next optional image-opt, local assets only; hr-service on 0.35.3',

  // ── 2026-09-09 advisory wave ──────────────────────────────────────────────
  // These four appeared overnight from the registry, with no repo change: `main`
  // itself went red on a commit whose CI had been green hours earlier. The two
  // CRITICAL `next` ids in the same wave were NOT allowlisted — they are fixed,
  // by 15.5.21 -> 15.5.25 in apps/web (a patch bump), which also drops `next`
  // from critical to moderate. What is left here is what has no fix to take.
  //
  // adm-zip (GHSA-xcpc-8h2w-3j85, GHSA-vwc7-r8mq-g2x9, GHSA-7q85-xj36-vmfc) and js-yaml
  // (GHSA-pm4m-ph32-ghv5) lived here until 2026-10-01, both "no fix without a parent
  // bump" at the time. Both were wrong about that: onnxruntime-node 1.27.0 -> 1.30.0
  // (still inside hr-service's own `^1.20.0`) widens its adm-zip pin from ^0.5.16 to
  // ^0.6.0, which resolves to the fixed 0.6.1 — `npm update` inside the existing range
  // did it, no override needed. @nestjs/swagger's 11.4.7 (still inside every service's
  // own `^11.0.0`) carries js-yaml 5.3.0, past pm4m's <=5.2.1. Entries deleted rather
  // than kept: an allowlist that outlives its vuln stops being a triage record.

  // sharp libheif, the SECOND advisory on the path GHSA-f88m above already
  // documents: next's OPTIONAL image-optimization engine. No images.remotePatterns
  // is configured, so only local/bundled assets reach libvips/libheif; hr-service's
  // own sharp is on 0.35.3.
  'GHSA-rgj7-g3m4-5g8c': 'sharp libheif CVEs — next optional image-opt, local assets only',

  // postcss, all four: the ROOT postcss is 8.5.25 (patched, via the override that
  // has been here since 2026-08-05). The vulnerable copy is next/node_modules/postcss
  // @8.4.31 — next BUNDLES its own, so the override cannot reach it. Every one of
  // these needs attacker-controlled CSS: a `</style>` in stringify output, or a
  // sourceMappingURL comment. This copy processes the app's OWN stylesheets at BUILD
  // time in CI. No user CSS is compiled, at build time or at run time.
  'GHSA-qx2v-qp2m-jg93': 'postcss </style> XSS — next-bundled build-time copy, our own CSS only',
  'GHSA-6g55-p6wh-862q':
    'postcss sourceMappingURL file read — next-bundled build-time copy, our own CSS only',
  'GHSA-fxqj-rqcc-2cmp':
    'postcss sourceMappingURL (incomplete fix) — next-bundled build-time copy, our own CSS only',
  'GHSA-r28c-9q8g-f849':
    'postcss source-map path traversal — next-bundled build-time copy, our own CSS only',

  // multer's four entries (GHSA-wc9g/qfvm/qvfw/535w) lived here until 2026-10-01 as
  // "no fix to take: @nestjs/platform-express pins multer 2.2.0". That was checked
  // against 11.1.28; 11.2.7 — still inside every service's own `^11.0.0`, a patch-level
  // ask, not the major bump the old note assumed — pins multer 2.4.0, past every one of
  // these ranges. `npm update` inside the existing range did it, no override needed.

  // ── 2026-10-03 ────────────────────────────────────────────────────────────
  // braces (GHSA-vfj7-8cjw-p6xm, CWE-674 stack-exhaustion DoS, CVSS A:H/C:N/I:N):
  // no fix to take. `npm view braces versions` tops out at 3.0.3, which IS the
  // vulnerable "<=3.0.3" range — the advisory predates any patched release, so
  // there is nothing to bump to yet (re-check and delete this entry the moment
  // 3.0.4+ exists). Chain: gateway-service's http-proxy-middleware@3.0.7 ->
  // micromatch@4.0.8 -> braces@3.0.3 (confirmed via `npm ls braces --all`).
  // Not reachable: the only call site is `services/gateway-service/src/
  // gateway.setup.ts`'s `createProxyMiddleware({ pathRewrite: { [`^/${segment}`]:
  // '' } })`, where `segment` comes from `config.upstreams()` — server-configured
  // route names, never request-derived. The DoS needs attacker CONTROL OF THE
  // GLOB PATTERN itself (deeply nested `{...}`), not of the string being
  // matched; no request data ever reaches a pattern argument in this gateway.
  'GHSA-vfj7-8cjw-p6xm':
    'braces stack-exhaustion DoS — no fix published yet; gateway only matches server-configured route segments, no attacker-controlled pattern',
  // ── 2026-11-18 ────────────────────────────────────────────────────────────
  // Accepted by the product owner (lwahyualdi) on 2026-11-18, after the advisory turned every
  // PR's CI red at once (it was published after main's last green run).
  // picomatch (GHSA-fc5q-39xc-vjpf, ReDoS through single-branch repeated extglobs, "<=4.0.7"):
  // no fix to take. `npm view picomatch versions` tops out at 4.0.7, inside the range, and
  // the 2.x line ends at 2.3.2. Two chains, and neither hands picomatch a pattern from a request:
  // - gateway-service: http-proxy-middleware@3.0.7 -> micromatch@4.0.8 -> picomatch@2.3.2,
  //   the same chain as braces above. micromatch is reached only from `matchPathFilter` for a
  //   GLOB `pathFilter`; `gateway.setup.ts` passes none, so it defaults to the string '/' and
  //   is matched with `indexOf` (node_modules/http-proxy-middleware/dist/path-filter.js).
  // - web: @sentry/nextjs -> @rollup/plugin-commonjs -> picomatch@4.0.4, at build time only,
  //   over the plugin's own include/exclude globs.
  // The ReDoS needs attacker control of the PATTERN. Delete this entry once a patched release
  // exists.
  'GHSA-fc5q-39xc-vjpf':
    'picomatch extglob ReDoS — no fix published; gateway passes no glob pathFilter (string "/" via indexOf), web copy is build-time only',
  // ── 2026-12-08 ────────────────────────────────────────────────────────────
  // Accepted by the product owner (lwahyualdi) on 2026-12-08, after the advisory turned main
  // red (CI 47954803899; it was published at 22:12 UTC on 7 Dec, after main's last green run).
  // unzipper (GHSA-2756-j7rr-9464, zip slip: Extract and Open's directory extract check the
  // target with a string prefix, so `../dest-evil/x` escapes `dest`, "<=0.12.3"). Chain:
  // exceljs@4.4.0 -> unzipper@0.10.14 (exceljs asks for ^0.10.11, and 0.10.x has no fix).
  // The fix cannot be taken without breaking a build: 0.12.4+ has `require('@aws-sdk/client-s3')`
  // in lib/Open/index.js, which webpack must resolve, so `next build` of apps/web fails
  // ("Module not found", PR #1256's first commit). Not reachable: exceljs calls unzipper only
  // in its streaming WorkbookReader, through `Parse({ forceStream: true })`, never Extract or
  // Open; nothing here uses WorkbookReader, and our one xlsx read (apps/web/src/lib/xlsx.ts,
  // `workbook.xlsx.load`) goes through JSZip. Upgrade path: delete this entry once exceljs
  // depends on unzipper >= 0.12.4, or take the override with an `@aws-sdk/client-s3: false`
  // webpack alias in apps/web/next.config.mjs.
  'GHSA-2756-j7rr-9464':
    'unzipper zip slip in Extract/Open — exceljs only Parses (WorkbookReader, unused here); fixed 0.12.x breaks next build (requires @aws-sdk/client-s3)',
};

function audit() {
  try {
    // audit exits non-zero when vulns exist; capture stdout regardless.
    // shell:true on Windows only — npm is npm.cmd there, and Node 25 rejects
    // spawning a .cmd without a shell. Args are static, so no injection risk
    // (the one thing the resulting DEP0190 warning cautions about). CI is Linux
    // (plain `npm`, no shell, no warning).
    return execFileSync('npm', ['audit', '--omit=dev', '--json'], {
      // AUT-021: `node scripts/audit-gate.mjs mobile` audits mobile/'s own lockfile (it sits
      // outside the npm workspaces, so the root audit never saw it).
      cwd: process.argv[2] || undefined,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      shell: process.platform === 'win32',
    });
  } catch (e) {
    if (e.stdout) return e.stdout;
    throw e;
  }
}

const report = JSON.parse(audit());
if (
  report.error ||
  report.auditReportVersion !== 2 ||
  !report.metadata?.vulnerabilities ||
  !report.vulnerabilities ||
  typeof report.vulnerabilities !== 'object'
) {
  console.error('npm audit did not return a valid advisory report; blocking CI.');
  process.exit(1);
}
const vulns = report.vulnerabilities || {};
const blockers = [];

for (const [name, v] of Object.entries(vulns)) {
  if (v.severity !== 'high' && v.severity !== 'critical') continue;
  const ids = [
    ...new Set(
      (v.via || [])
        .filter((x) => typeof x === 'object' && x.url)
        .map((x) => x.url.split('/').pop()),
    ),
  ];
  // Direct advisories on this package that aren't allowlisted. A package whose
  // vuln is purely inherited (no own advisory id) is gated via its parent, so
  // an empty id list here means "not the root" — don't double-count it.
  const unreviewed = ids.filter((id) => !ALLOWLIST[id]);
  if (ids.length && unreviewed.length) {
    blockers.push({ name, severity: v.severity, ids: unreviewed });
  }
}

const meta = report.metadata?.vulnerabilities || {};
console.log(
  `npm audit (prod): ${meta.critical || 0} critical, ${meta.high || 0} high, ` +
    `${meta.moderate || 0} moderate — ${Object.keys(ALLOWLIST).length} allowlisted`,
);

if (blockers.length) {
  console.error('\n✗ Unreviewed high/critical vulnerabilities block CI:\n');
  for (const b of blockers) {
    console.error(`  ${b.severity.toUpperCase()} ${b.name}: ${b.ids.join(', ')}`);
  }
  console.error(
    '\nFix the dependency, or (if truly unfixable + not reachable) add the GHSA' +
      ' id to ALLOWLIST in scripts/audit-gate.mjs with a rationale.\n',
  );
  process.exit(1);
}

console.log('✓ No unreviewed high/critical production vulnerabilities.');
