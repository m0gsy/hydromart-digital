import { expect, test } from '@playwright/test';

// F-025. Every page's policy names its own inline scripts by hash (scripts/csp.mjs). The unit test proves the
// header is built right; only a browser can say that nothing the app does is refused by it, and that a script
// nobody named is.

declare global {
  interface Window {
    __violations: string[];
    __injected?: boolean;
  }
}

const PAGES = [
  '/',
  '/products',
  '/waralaba',
  '/cart',
  '/login',
  '/register',
  '/kebijakan-privasi',
  '/syarat-ketentuan',
  '/hapus-akun',
  '/dashboard',
  '/driver',
  '/hq',
  '/hr/me',
  '/alamat-yang-tidak-ada',
];

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.__violations = [];
    document.addEventListener('securitypolicyviolation', (e) =>
      window.__violations.push(`${e.effectiveDirective} refused ${e.blockedURI} ${e.sample}`),
    );
  });
});

for (const path of PAGES) {
  test(`${path} runs under its own policy`, async ({ page }) => {
    const answer = await page.goto(path);
    const policy = answer?.headers()['content-security-policy'] ?? '';
    expect(policy).toContain("script-src 'self' 'sha256-");
    expect(policy).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    await page.waitForLoadState('networkidle');
    expect(await page.evaluate(() => window.__violations)).toEqual([]);
  });
}

test('a script nobody named does not run', async ({ page }) => {
  await page.goto('/login');
  await page.evaluate(() => {
    const script = document.createElement('script');
    script.textContent = 'window.__injected = true';
    document.body.append(script);
  });
  expect(await page.evaluate(() => window.__injected)).toBeUndefined();
  expect(await page.evaluate(() => window.__violations.length)).toBe(1);
});
