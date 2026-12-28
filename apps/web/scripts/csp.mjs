/*
 * F-025: a Content-Security-Policy that names every inline script by hash, so an injected one does not run.
 *
 * Next writes its bootstrap and each page's data as inline <script>s, which is why Caddy's policy had to say
 * 'unsafe-inline'. The usual way out, a nonce, needs middleware and makes all of these pages render per
 * request. They are all prerendered, so their inline scripts are known the moment the build ends: this reads
 * them back out of the HTML and writes one header per route into the manifest `next start` and the standalone
 * server take their headers from. It runs after `next build` (package.json), and not for the mobile export,
 * which has no server to send a header.
 *
 * A header rule matches its path in any case and a page does not, so /Login is the 404 page under /login's policy:
 * readable, but without its scripts. Nothing links to such an address.
 *
 * A page rendered per request, or revalidated, would be served scripts nobody hashed, which is a page that
 * never starts. So the build fails on one, with its name.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HEADER = 'Content-Security-Policy';
/** Everything but the build's own files: a policy on a .js answer does nothing, and those are most answers. */
const ANY_PAGE = '/((?!_next/).*)';

/** The inline scripts a browser would run. A data block (JSON-LD) is not one, so no policy applies to it. */
export function inlineScripts(html) {
  return [...html.matchAll(/<script(?![^>]*\ssrc=)([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(([, attributes]) => {
      const type = /\stype="([^"]*)"/i.exec(attributes)?.[1];
      return !type || type === 'module' || /javascript/i.test(type);
    })
    // The HTML parser turns CRLF into LF before the script text is hashed.
    .map(([, , text]) => text.replace(/\r\n?/g, '\n'));
}

export function hashOf(script) {
  return `'sha256-${createHash('sha256').update(script).digest('base64')}'`;
}

/** The Caddyfile's policy, word for word but for script-src (test/csp.test.ts compares the two). */
export function policy({ apiUrl, sentryDsn, hashes }) {
  const api = new URL(apiUrl);
  const connect = ["'self'", api.origin, ...(sentryDsn ? [new URL(sentryDsn).origin] : [])];
  // Photos come from the API's own host on a machine without TLS (CI, a laptop).
  const images = ["'self'", 'data:', 'blob:', 'https:', ...(api.protocol === 'http:' ? ['http:'] : [])];
  return [
    "default-src 'self'",
    ["script-src 'self'", ...hashes].join(' '),
    "style-src 'self' 'unsafe-inline'",
    `img-src ${images.join(' ')}`,
    "media-src 'self' blob:",
    "font-src 'self' data:",
    `connect-src ${connect.join(' ')}`,
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

const json = (path) => JSON.parse(readFileSync(path, 'utf8'));

/** One header rule per prerendered page, and one for whatever is not a page (the 404 and the 500). */
export function headerRules(buildDir, { apiUrl, sentryDsn }) {
  const appDir = join(buildDir, 'server', 'app');
  const pages = new Map();
  for (const file of readdirSync(appDir, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.html')) continue;
    const route = `/${relative('.', file).split(sep).join('/').slice(0, -'.html'.length)}`;
    pages.set(route === '/index' ? '/' : route, inlineScripts(readFileSync(join(appDir, file), 'utf8')));
  }

  const routes = Object.entries(json(join(buildDir, 'app-path-routes-manifest.json')))
    .filter(([entry]) => entry.endsWith('/page'))
    .map(([, route]) => route);
  const revalidated = Object.entries(json(join(buildDir, 'prerender-manifest.json')).routes)
    .filter(([, r]) => r.initialRevalidateSeconds !== false)
    .map(([route]) => route);
  const unknown = [...routes.filter((route) => !pages.has(route)), ...revalidated];
  if (unknown.length > 0) {
    throw new Error(
      `F-025: these pages are not fixed at build time, so their inline scripts would be blocked: ${unknown.join(', ')}. ` +
        'Make them static, or give this app a nonce in middleware instead of hashes.',
    );
  }

  const rule = (source, scripts) => ({
    source,
    headers: [
      { key: HEADER, value: policy({ apiUrl, sentryDsn, hashes: [...new Set(scripts.map(hashOf))] }) },
    ],
  });
  const fallback = ['404.html', '500.html']
    .map((name) => join(buildDir, 'server', 'pages', name))
    .filter((path) => existsSync(path))
    .flatMap((path) => inlineScripts(readFileSync(path, 'utf8')));
  const notFound = pages.get('/_not-found') ?? [];
  pages.delete('/_not-found');
  // Next applies every rule that matches and the last one wins, so the general rule goes first.
  return [rule(ANY_PAGE, [...notFound, ...fallback]), ...[...pages].map(([route, scripts]) => rule(route, scripts))];
}

export function writeRules(manifestPath, rules) {
  const manifest = json(manifestPath);
  const others = manifest.headers.filter((r) => !r.headers.some((h) => h.key === HEADER));
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, headers: [...others, ...rules] }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  // The same .env files `next build` read, so the two cannot disagree on the API's address.
  const { default: env } = await import('@next/env');
  env.loadEnvConfig(root, false);
  const build = join(root, '.next');
  const rules = headerRules(build, {
    apiUrl: process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8080',
    sentryDsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  });
  for (const dir of [build, join(build, 'standalone', 'apps', 'web', '.next')]) {
    const manifest = join(dir, 'routes-manifest.json');
    if (existsSync(manifest)) writeRules(manifest, rules);
  }
  const longest = Math.max(...rules.map((r) => r.headers[0].value.length));
  console.log(`csp: ${rules.length} rules, longest ${longest} bytes`);
}
