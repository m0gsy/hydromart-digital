/**
 * The two readings an attendance photo stamp prints besides the position: height, and the compass
 * heading the phone faced. Both optional: a phone that cannot say simply leaves its line off.
 */

/** Metres above sea level, within what the server accepts. */
export function altitudeOf({ altitude }: { altitude: number | null }): number | undefined {
  if (altitude === null || !Number.isFinite(altitude) || altitude < -500 || altitude > 10000) {
    return undefined;
  }
  return Math.round(altitude * 10) / 10;
}

let heading: number | undefined;

/** The latest compass heading, degrees clockwise from north; undefined until the phone reports one. */
export const compassHeading = (): number | undefined => heading;

/**
 * Listen while a punch screen is open, so the heading is already there when the button is pressed
 * and nobody waits for a sensor. Android's WebView reports it as an ABSOLUTE orientation whose
 * `alpha` runs anticlockwise from north.
 */
export function watchCompass(): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const read = (e: Event) => {
    const { alpha, absolute } = e as DeviceOrientationEvent;
    if (absolute && typeof alpha === 'number') heading = Math.round((360 - alpha) % 360);
  };
  window.addEventListener('deviceorientationabsolute', read);
  return () => {
    window.removeEventListener('deviceorientationabsolute', read);
    heading = undefined;
  };
}
