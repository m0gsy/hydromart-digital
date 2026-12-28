#!/usr/bin/env node
/*
 * F-025: every inline script a page carries must be one its own policy allows, or the page never starts.
 * Asked of a RUNNING site, because the header is written by the build (apps/web/scripts/csp.mjs) and passes
 * through Caddy, and either can drop or replace it without any test noticing.
 *
 *   node scripts/check-web-csp.mjs --url https://hydromart-digital.com [/path ...]
 */
import { hashOf, inlineScripts } from '../apps/web/scripts/csp.mjs';

const args = process.argv.slice(2);
const at = args.indexOf('--url');
const base = at === -1 ? '' : (args.splice(at, 2)[1] ?? '').replace(/\/$/, '');
if (!base) {
  console.error('usage: check-web-csp.mjs --url <web origin> [/path ...]');
  process.exit(2);
}
// One page of every shell, and an address that does not exist: the 404 has scripts of its own.
const DEFAULT = ['/', '/login', '/register', '/products', '/kebijakan-privasi', '/dashboard', '/driver', '/hq', '/hr', '/tidak-ada'];

let failed = 0;
for (const path of args.length > 0 ? args : DEFAULT) {
  const answer = await fetch(base + path, { signal: AbortSignal.timeout(20_000) });
  const html = await answer.text();
  const policy = answer.headers.get('content-security-policy') ?? '';
  const scriptSrc = /(?:^|;)\s*script-src ([^;]*)/.exec(policy)?.[1] ?? '';
  const scripts = inlineScripts(html);
  const blocked = scripts.filter((s) => !scriptSrc.includes(hashOf(s)));
  const problem = !scriptSrc
    ? 'has no script-src'
    : scriptSrc.includes("'unsafe-inline'")
      ? "still allows 'unsafe-inline'"
      : scripts.length === 0
        ? 'has no inline script at all, so this is not the page it should be'
        : blocked.length > 0
          ? `blocks ${blocked.length} of its own ${scripts.length} inline scripts, first: ${blocked[0].slice(0, 80)}`
          : '';
  if (problem) failed += 1;
  console.log(`${problem ? '!!' : 'ok'} ${path} (${answer.status}) ${problem || `${scripts.length} inline scripts, all named`}`);
}
process.exit(failed > 0 ? 1 : 0);
