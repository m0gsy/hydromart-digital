// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { BrandMark } from '@/components/ui';

const LIGHT = 'public/brand/hydromart-logo.png';
const DARK = 'public/brand/hydromart-logo-dark.png';

/** Width, height and colour type out of the PNG's own IHDR chunk: what the browser will decode. */
function png(file: string) {
  const bytes = readFileSync(join(process.cwd(), file));
  return { bytes, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), colourType: bytes[25] };
}

const pictures = (container: HTMLElement) => [...container.querySelectorAll('img')];

describe('BrandMark', () => {
  // Two pictures sit inside on the page surface, and a screen reader must still hear ONE logo.
  // The name lives on the wrapper; the pictures are decoration of it.
  it('is a single logo named Hydromart, whichever pictures are inside', () => {
    render(<BrandMark />);
    expect(screen.getAllByRole('img', { name: 'Hydromart' })).toHaveLength(1);
  });

  // The logo's blue is 3.1:1 on the dark theme's surface, so the dark theme gets its own
  // picture instead of a white plate. Both are in the markup; the stylesheet shows one.
  it('carries a light-ground and a dark-ground picture on the page surface', () => {
    const { container } = render(<BrandMark />);
    const [light, dark] = pictures(container);
    expect(light?.getAttribute('src')).toBe('/brand/hydromart-logo.png');
    expect(light?.className).toContain('brand-logo-light');
    expect(dark?.getAttribute('src')).toBe('/brand/hydromart-logo-dark.png');
    expect(dark?.className).toContain('brand-logo-dark');
  });

  // A fixed dark panel (footer, login hero) is dark in BOTH themes: only the dark-ground picture,
  // and nothing to switch.
  it('shows only the dark-ground picture on a dark panel', () => {
    const { container } = render(<BrandMark on="panel" />);
    const all = pictures(container);
    expect(all).toHaveLength(1);
    expect(all[0]?.getAttribute('src')).toBe('/brand/hydromart-logo-dark.png');
    expect(all[0]?.className).not.toContain('brand-logo-dark');
  });

  /*
   * width/height are what lets the browser reserve the box before the PNG arrives (no layout
   * shift) and what `h-auto` keeps the ratio from. Swap a file for one with another ratio and
   * forget these, and the logo is squashed on every screen; the two files must also match each
   * other, or switching theme would move everything beside the logo.
   */
  it("declares the files' real pixel size, and the two files agree", () => {
    const { container } = render(<BrandMark />);
    const light = png(LIGHT);
    const dark = png(DARK);
    expect([dark.width, dark.height]).toEqual([light.width, light.height]);
    for (const img of pictures(container)) {
      expect(Number(img.getAttribute('width'))).toBe(light.width);
      expect(Number(img.getAttribute('height'))).toBe(light.height);
    }
  });

  // The width is a clamp() on the viewport, so a 320px bar and a 428px bar both get a logo that
  // fits next to what is beside it; and it may shrink further, never overflow its container.
  it('scales with the viewport and never exceeds its container', () => {
    const widths = new Set<string>();
    for (const size of ['md', 'nav', 'lg'] as const) {
      const { container, unmount } = render(<BrandMark size={size} />);
      const img = pictures(container)[0]!;
      expect(img.className).toContain('max-w-full');
      expect(img.className).toContain('h-auto');
      widths.add(img.className.split(' ').find((c) => c.startsWith('w-['))!);
      unmount();
    }
    expect(widths.size).toBe(3);
  });

  // A "transparent" logo that is really a box of grey would carry its own background onto
  // every surface, which is the whole thing these assets exist to avoid.
  it('ships PNGs with real transparency', () => {
    for (const file of [LIGHT, DARK]) {
      const { bytes, colourType } = png(file);
      expect(colourType === 6 || (colourType === 3 && bytes.includes('tRNS'))).toBe(true);
    }
  });

  // Both theme switches have to exist: the OS setting, and the manual override that the
  // `[data-theme]` attribute carries (design 24b). Miss the second and a user who forced light
  // on a dark phone sees a dark-ground logo on white.
  it('switches pictures with the OS theme and with the manual data-theme override', () => {
    const css = readFileSync(join(process.cwd(), 'src/app/globals.css'), 'utf8');
    expect(css).toMatch(/\.brand-logo-dark\s*\{\s*display:\s*none/);
    expect(css).toMatch(/prefers-color-scheme:\s*dark\)[^}]*\{[\s\S]*?:not\(\[data-theme='light'\]\)\s*\.brand-logo-dark/);
    expect(css).toMatch(/:root\[data-theme='dark'\]\s*\.brand-logo-dark/);
    expect(css).toMatch(/:root\[data-theme='dark'\]\s*\.brand-logo-light/);
  });
});
