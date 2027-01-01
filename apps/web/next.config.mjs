import { fileURLToPath } from 'node:url';

/**
 * The Android binaries ship this app's pages as FILES inside the APK, not as a server
 * they call over the network — a courier with no signal has to be able to open the app
 * at all. `MOBILE_BUILD=1` is what switches this config into producing those files.
 *
 * Set only by scripts/mobile-export.mjs and the CI gate. It must NOT leak into the
 * vitest environment: test/security-headers.test.ts calls `nextConfig.headers!()` with
 * a non-null assertion, and this branch removes `headers` entirely.
 */
const MOBILE = process.env.MOBILE_BUILD === '1';

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Do not announce the framework on every response (`X-Powered-By: Next.js`); it tells a scanner
  // which exploits to try and nothing in the app reads it.
  poweredByHeader: false,
  // Emit a self-contained server bundle (.next/standalone) for the prod Docker image.
  output: MOBILE ? 'export' : 'standalone',
  // J2, and verified on a device: without this, export writes `out/products.html`, while
  // Capacitor's local file server resolves `/products/` by looking for
  // `products/index.html`. Every hard load and every deep link 404s into a white screen.
  ...(MOBILE ? { trailingSlash: true } : {}),
  // Its own directory so a mobile export never clobbers the `.next` a running
  // `next dev` or the server build is using — CI does both in one checkout. Note what
  // ends up here: with `output: 'export'` Next cleans its intermediates out again, so
  // this holds the finished static site and nothing else. It is the directory Capacitor
  // syncs and the static Playwright project serves.
  //
  // Named by the caller (scripts/build-mobile.mjs) so each binary builds STRAIGHT into
  // its own directory. Building into one and renaming afterwards is what Windows refuses
  // with EPERM whenever anything still holds a handle on the tree Next just wrote.
  ...(MOBILE ? { distDir: process.env.MOBILE_OUT_DIR || 'mobile-out' } : {}),
  // npm-workspaces monorepo: trace deps from the repo root, not just apps/web.
  outputFileTracingRoot: fileURLToPath(new URL('../../', import.meta.url)),
  // ponytail: lint runs as its own workspace gate (eslint 8), not inside `next build`.
  eslint: { ignoreDuringBuilds: true },
  // Audit F-8: 223 files import icons from the @phosphor-icons/react BARREL, which is a
  // re-export of ~9,000 components. Without this every one of those routes pulls the
  // whole barrel into its chunk. Next rewrites the barrel import to the individual
  // module at compile time. Same source, a fraction of the JavaScript.
  experimental: {
    optimizePackageImports: ['@phosphor-icons/react'],
  },
  // exceljs brings unzipper, whose S3 helper has a require() of the AWS SDK. Nothing here calls it and
  // the SDK is not installed, but webpack resolves every require it sees, so it gets an empty module.
  webpack: (config) => {
    config.resolve.alias['@aws-sdk/client-s3'] = false;
    return config;
  },
  // Baseline security headers. The Content-Security-Policy is not here because it names each page's inline
  // scripts by hash, and those exist only once the build is done: scripts/csp.mjs adds it afterwards (F-025).
  // HSTS is the TLS proxy's (DEPLOY.md §6).
  //
  // Permissions-Policy: `camera=()` is an EMPTY allowlist, which denies the feature to
  // every origin INCLUDING this one — it is not "only same-origin". Shipping that broke
  // two live features (HR face check-in needs getUserMedia; driver nav and delivery proof
  // need geolocation) with no error anywhere but the browser console. `(self)` is the
  // same-origin-only form we actually wanted. Pinned by test/security-headers.test.ts.
  //
  // Dropped for the mobile export: `headers()` needs a server to send them, and there
  // is none — the pages are files on the device. The protections themselves are not
  // lost, they move to where they belong on that platform: the WebView is the frame,
  // the app is not embeddable, and camera/geolocation are Android runtime permissions.
  //
  // Not "declared in the manifest", which this said until J1: the CUSTOMER binary strips
  // `CAMERA` out of the merged manifest (and stripped `ACCESS_FINE_LOCATION` too until
  // 2026-11-20, see `mobile/android/app/build.gradle`) — and a stripped permission is
  // denied by the system with no dialog at all, which is how geolocation once died there.
  ...(MOBILE
    ? {}
    : {
        async headers() {
          return [
            /*
             * The consoles, told not to be indexed by a crawler that already has the URL.
             *
             * public/robots.txt asks politely and is the only thing the mobile export can
             * carry; this is the half that binds. Measured 2026-08-29: /hq answered 200,
             * prerendered and cached for a year, with neither in place.
             *
             * First entry on purpose — Next applies every matching rule, and putting the
             * narrower one first keeps it readable next to the site-wide block below.
             */
            {
              source: '/:path(hq|dashboard|driver|hr|m)/:rest*',
              headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }],
            },
            {
              source: '/:path(hq|dashboard|driver|hr|m)',
              headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }],
            },
            // The sign-in doors took two of the shop's places in Google's results. Not in
            // robots.txt: a crawler that may not fetch the page never reads this header.
            {
              source: '/:path(login|register)',
              headers: [{ key: 'X-Robots-Tag', value: 'noindex' }],
            },
            {
              source: '/:path*',
              headers: [
                { key: 'X-Frame-Options', value: 'DENY' },
                { key: 'X-Content-Type-Options', value: 'nosniff' },
                { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
                {
                  key: 'Permissions-Policy',
                  value: 'camera=(self), microphone=(), geolocation=(self)',
                },
              ],
            },
          ];
        },
      }),
};

export default nextConfig;
