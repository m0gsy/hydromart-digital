import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

const SERVICES = join(__dirname, '..', '..', '..', '..', 'services');

function controllers(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name === 'dist') return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return controllers(path);
    return entry.name.endsWith('.controller.ts') ? [path] : [];
  });
}

// Audit F-009: a form whose text fields have no limit holds them all in memory, and one customer
// account could take auth-service or payment-service down with it.
it('every upload route limits what the form carries besides its file', () => {
  const uploads = readdirSync(SERVICES)
    .flatMap((service) => controllers(join(SERVICES, service, 'src')))
    .flatMap((path) =>
      readFileSync(path, 'utf8')
        .split('FileInterceptor(')
        .slice(1)
        .map((call) => ({ path, limits: call.slice(0, call.indexOf('async ')) })),
    );
  expect(uploads.length).toBeGreaterThanOrEqual(11);
  const open = uploads.filter(({ limits }) => !/\.\.\.UPLOAD_LIMITS|\bfields: 0\b/.test(limits));
  expect(open.map(({ path }) => path)).toEqual([]);
});
