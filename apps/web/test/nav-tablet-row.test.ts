import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * From 640px (where the app bar hands over to this nav) to 767px, a signed-in customer's row
 * is logo + location chip + two links + cart + bell + avatar in 576px. It was already 32px too
 * wide at 640px with the old lockup, and the first logo made the cart wrap onto two lines.
 *
 * Measured in a browser (real Nav render, real CSS, Plus Jakarta Sans): after these pins the row
 * fits from 640px up with a full basket ("Rp 1.250.000") and with an empty one, the chip keeps a
 * pin and a caret, and from 768px the subtotal is back. These pins are what keeps that true.
 */
const source = readFileSync(join(__dirname, '../src/components/nav.tsx'), 'utf8');

describe('top nav row between 640px and 767px', () => {
  it('draws the logo at a fixed width and does not let it shrink', () => {
    expect(source).toMatch(/<Link href="\/" className="shrink-0">\s*<BrandMark size="nav" \/>/);
  });

  it('lets the location picker give up room, since its label already truncates', () => {
    expect(source).toMatch(/<div className="hidden min-w-0 sm:block">\s*<LocationSelector compact \/>/);
  });

  it('keeps the cart on one line and shows the subtotal only from md up', () => {
    expect(source).toMatch(/className="relative flex shrink-0 items-center gap-2 whitespace-nowrap /);
    expect(source).toMatch(/<span className="hidden tabular-nums md:inline">\{formatIDR\(/);
  });

  it('names the cart for assistive tech, because below md it is an icon and a badge', () => {
    expect(source).toMatch(/aria-label=\{t\('nav\.cart'\)\}/);
  });
});
