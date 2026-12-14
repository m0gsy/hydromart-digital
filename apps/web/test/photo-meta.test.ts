// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { altitudeOf, compassHeading, watchCompass } from '@/lib/photo-meta';

const orientation = (alpha: number | null, absolute: boolean) =>
  window.dispatchEvent(
    Object.assign(new Event('deviceorientationabsolute'), { alpha, absolute }),
  );

describe('the readings a photo stamp prints', () => {
  it('keeps a height the server will take, and drops one it would refuse', () => {
    expect(altitudeOf({ altitude: 37.68 })).toBe(37.7);
    expect([null, Number.NaN, -501, 10001].map((altitude) => altitudeOf({ altitude }))).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('reads the compass clockwise from north, only while a punch screen is open', () => {
    const stop = watchCompass();
    orientation(131, true); // alpha runs anticlockwise: 131° is south-west on a compass
    expect(compassHeading()).toBe(229);

    orientation(90, false); // relative orientation says nothing about north
    orientation(null, true);
    expect(compassHeading()).toBe(229);

    stop();
    expect(compassHeading()).toBeUndefined();
    orientation(0, true);
    expect(compassHeading()).toBeUndefined();
  });
});
