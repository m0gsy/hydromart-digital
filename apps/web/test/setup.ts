import * as jestDomMatchers from '@testing-library/jest-dom/matchers';
import type { TestingLibraryMatchers } from '@testing-library/jest-dom/matchers';
import { cleanup, configure } from '@testing-library/react';
import { afterEach, expect } from 'vitest';

import { id } from '@/lib/dictionaries/id';
import { insight } from '@/lib/dictionaries/id/insight';
import { walkIn } from '@/lib/dictionaries/id/opsFixWalkIn';
import { wa } from '@/lib/dictionaries/id/wa';

// jest-dom's own `@testing-library/jest-dom/vitest` entry imports `vitest` from where jest-dom
// is installed, the repo root. npm installs vitest 4 under apps/web instead, because one of
// vitest's optional peers clashes with the puppeteer-core that lighthouse brings to the root.
// From the root that entry finds no vitest at all, so the matchers and their types are
// registered here, against the vitest this app runs.
expect.extend(jestDomMatchers);

declare module 'vitest' {
  interface Assertion<T = any> extends TestingLibraryMatchers<any, T> {}
  interface AsymmetricMatchersContaining extends TestingLibraryMatchers<any, any> {}
}

// Vitest doesn't auto-register RTL cleanup (no globals) — do it once here so
// mounted trees don't leak across tests.
afterEach(cleanup);

// The insight strings are a lazy chunk in the app; tests read them straight off the default dictionary.
Object.assign(id, { insight });
// So are the counter till's (`opsFix.walkIn`).
Object.assign(id.opsFix, { walkIn });
// And the WhatsApp copy (wa.*).
Object.assign(id, { wa });

// `findBy*` and `waitFor` give up after 1s by default. Under `--coverage` on a busy machine (and
// on the shared CI runner) a render that fetches before it draws can take longer than that, and
// the test fails with "Unable to find …" although nothing is wrong: two unrelated files did
// exactly that in the same run. A longer ceiling costs nothing when the element appears, and a
// genuinely missing one still fails, five seconds later (see also `testTimeout` in vitest.config).
configure({ asyncUtilTimeout: 5000 });

// Vitest's jsdom environment hands over `window.localStorage` as a bare object with none
// of Storage's methods on it, so any code that persists something throws `setItem is not
// a function` — in a `try/catch` it looks like the browser refused, which is worse than a
// failure. Real browsers and the Android WebView both have the real thing; this only
// restores what the test environment dropped. Node-environment tests have no window and
// skip it.
if (typeof window !== 'undefined' && typeof window.localStorage?.setItem !== 'function') {
  const store = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    },
  });
}
