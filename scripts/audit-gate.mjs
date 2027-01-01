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

// GHSA id -> why it is accepted (no fix without a breaking change; low real risk).
// Re-check every release; delete the entry the moment a non-breaking fix exists.
//
// Empty since 2027-01-01. uuid and unzipper (both under exceljs) are fixed by `overrides` in the root
// package.json, the second with an alias in apps/web/next.config.mjs. Every sharp here is past its two
// advisories. GitHub withdrew the ones on braces (2026-10-23) and picomatch (2026-11-18).
const ALLOWLIST = {};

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
