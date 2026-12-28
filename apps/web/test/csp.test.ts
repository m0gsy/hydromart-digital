// F-025. The policy is written twice, by the build for pages and by Caddy for whatever has none, and a
// directive that differs between the two would show up only as something refused in one of them.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

type Rule = { source: string; headers: { key: string; value: string }[] };
type Csp = {
  inlineScripts: (html: string) => string[];
  policy: (input: { apiUrl: string; sentryDsn?: string; hashes: string[] }) => string;
  headerRules: (dir: string, input: { apiUrl: string; sentryDsn?: string }) => Rule[];
  writeRules: (manifest: string, rules: Rule[]) => void;
};
// @ts-expect-error: a plain .mjs build script ships no types; the shape is asserted above.
const csp = (await import('../scripts/csp.mjs')) as Csp;

const PROD = { apiUrl: 'https://api.example.test', sentryDsn: 'https://key@o1.ingest.de.sentry.io/2' };
const sha = (s: string) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;
const byName = (value: string) =>
  new Map(value.split('; ').map((d) => [d.slice(0, d.indexOf(' ')), d.slice(d.indexOf(' ') + 1)]));

describe('the two copies of the policy', () => {
  const caddyfile = readFileSync(join(process.cwd(), '../../infra/caddy/Caddyfile'), 'utf8');
  const line = /^\theader (\??)Content-Security-Policy "(default-src 'self'[^"]*)"/m.exec(caddyfile)!;

  it('agree on every directive but script-src and the hosts the box fills in', () => {
    const caddy = byName(line[2]!);
    const page = byName(csp.policy({ ...PROD, hashes: [] }));
    expect([...page.keys()]).toEqual([...caddy.keys()]);
    for (const [name, value] of page) {
      if (name === 'script-src' || name === 'connect-src') continue;
      expect([name, value]).toEqual([name, caddy.get(name)]);
    }
    expect(page.get('connect-src')).toBe("'self' https://api.example.test https://o1.ingest.de.sentry.io");
    expect(page.get('script-src')).toBe("'self'");
  });

  it('lets the page win: Caddy only fills in a missing one', () => {
    expect(line[1]).toBe('?');
  });

  it('allows plain http photos only where the API itself is plain http', () => {
    expect(csp.policy({ apiUrl: 'http://localhost:8080', hashes: [] })).toMatch(/img-src [^;]* http:;/);
    expect(csp.policy({ ...PROD, hashes: [] })).not.toMatch(/img-src [^;]* http:;/);
  });
});

describe('inlineScripts', () => {
  it('takes what a browser would run, and nothing else', () => {
    const html = [
      '<script>a=1\r\nb=2</script>',
      '<script src="/x.js" async=""></script>',
      '<script type="application/ld+json">{"@type":"Organization"}</script>',
      '<script id="_R_" type="text/javascript">c=3</script>',
    ].join('');
    expect(csp.inlineScripts(html)).toEqual(['a=1\nb=2', 'c=3']);
  });
});

describe('headerRules', () => {
  let build = '';
  const put = (path: string, body: unknown) => {
    const file = join(build, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  };
  const page = (script: string) => `<html><script>${script}</script></html>`;

  beforeEach(() => {
    build = mkdtempSync(join(tmpdir(), 'csp-'));
    put('server/app/index.html', page('home'));
    put('server/app/hq/pdp.html', page('pdp'));
    put('server/app/_not-found.html', page('missing'));
    put('server/pages/500.html', page('broken'));
    put('app-path-routes-manifest.json', {
      '/page': '/',
      '/hq/pdp/page': '/hq/pdp',
      '/_not-found/page': '/_not-found',
      '/manifest.json/route': '/manifest.json',
    });
    put('prerender-manifest.json', { routes: { '/': { initialRevalidateSeconds: false } } });
  });
  afterEach(() => rmSync(build, { recursive: true, force: true }));

  const scriptSrc = (rule: Rule) => /script-src ([^;]*)/.exec(rule.headers[0]!.value)![1];

  it('names each page’s own scripts, after a general rule that covers the 404 and the 500', () => {
    const rules = csp.headerRules(build, PROD);
    expect(rules[0]!.source).toBe('/((?!_next/).*)');
    expect(scriptSrc(rules[0]!)).toBe(`'self' ${sha('missing')} ${sha('broken')}`);
    expect(new Map(rules.slice(1).map((r) => [r.source, scriptSrc(r)]))).toEqual(
      new Map([
        ['/', `'self' ${sha('home')}`],
        ['/hq/pdp', `'self' ${sha('pdp')}`],
      ]),
    );
  });

  it('fails the build on a page whose scripts it cannot know', () => {
    put('app-path-routes-manifest.json', { '/page': '/', '/orders/[id]/page': '/orders/[id]' });
    expect(() => csp.headerRules(build, PROD)).toThrow('/orders/[id]');
    put('app-path-routes-manifest.json', { '/page': '/' });
    put('prerender-manifest.json', { routes: { '/promo': { initialRevalidateSeconds: 60 } } });
    expect(() => csp.headerRules(build, PROD)).toThrow('/promo');
  });

  it('keeps the other headers and leaves one policy per page however often it runs', () => {
    put('routes-manifest.json', {
      version: 3,
      headers: [{ source: '/:path*', headers: [{ key: 'X-Frame-Options', value: 'DENY' }] }],
    });
    const manifest = join(build, 'routes-manifest.json');
    const rules = csp.headerRules(build, PROD);
    csp.writeRules(manifest, rules);
    csp.writeRules(manifest, rules);
    const written = JSON.parse(readFileSync(manifest, 'utf8')) as { version: number; headers: Rule[] };
    expect(written.version).toBe(3);
    expect(written.headers.map((r) => r.source)).toEqual(['/:path*', '/((?!_next/).*)', '/', '/hq/pdp']);
  });
});
