/**
 * Ask the device for the current position.
 *
 * Every caller used to inline `getCurrentPosition` with `enableHighAccuracy: true` and an
 * eight-second timeout, and report EVERY failure as "izinkan akses lokasi". Two things were
 * wrong with that, and a user hit both:
 *
 * 1. A cold GPS on a real phone does not return in eight seconds. High accuracy asks the
 *    satellites; indoors, or from a standing start, that routinely takes half a minute. The
 *    network provider answers in about a second and is accurate to a few hundred metres —
 *    which is far better than the nearest depot needs. So: try precise, briefly; then fall
 *    back to coarse, patiently. A `maximumAge` on the retry accepts a fix the OS already has.
 * 2. Codes 2 and 3 are not code 1. Telling someone to grant a permission they have already
 *    granted sends them into Settings to find nothing wrong, and it cost this app a bug
 *    report that read as "izin sudah di-allow tapi tetap ditolak". The reason now survives
 *    to the screen, so the message can name what actually happened.
 */
import { tryPlugin } from './capacitor';

export type GeoFailure =
  /** The permission really was refused — by Android, or by the WebView layer above it. */
  | 'denied'
  /** No provider could produce a fix: location services off, or no signal. */
  | 'unavailable'
  /** Providers are alive but nothing arrived in time. */
  | 'timeout'
  /** No geolocation API at all. */
  | 'unsupported'
  /** The position was fed by a fake-GPS app (Android says so). */
  | 'mocked';

export class GeoError extends Error {
  constructor(readonly reason: GeoFailure) {
    super(reason);
    this.name = 'GeoError';
  }
}

/**
 * The reason behind any thrown value, for screens that must show one.
 *
 * Three screens had this ternary inlined and two more had nothing at all — those two put
 * `GeoError.message` on screen, and that message is the reason token itself, so a courier
 * whose GPS was slow read the single word "timeout". One helper, so a caller cannot
 * forget. An unknown throw is a timeout: it is the only reason that invites a retry, and
 * the retry is free.
 */
export const geoReason = (err: unknown): GeoFailure =>
  err instanceof GeoError ? err.reason : 'timeout';

const ask = (options: PositionOptions): Promise<GeolocationPosition> =>
  new Promise((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, options),
  );

/** Native first attempt per mode; the browser path reuses `precise` for its first try. */
const OPTIONS = {
  coarse: { enableHighAccuracy: false, timeout: 20_000, maximumAge: 300_000 },
  // ponytail: 30 s covers a cold GPS indoors; raise it if couriers report timeouts.
  precise: { enableHighAccuracy: true, timeout: 30_000, maximumAge: 10_000 },
  // An address pin (2026-11-20): GPS, but for a person waiting on a button — a short, fresh
  // try. Whatever comes back carries its accuracy, and the screen shows it.
  pin: { enableHighAccuracy: true, timeout: 12_000, maximumAge: 30_000 },
} as const satisfies Record<string, PositionOptions>;

type GeoMode = keyof typeof OPTIONS;

const reasonOf = (err: unknown): GeoFailure => {
  const code = (err as GeolocationPositionError | undefined)?.code;
  if (code === 1) return 'denied';
  if (code === 2) return 'unavailable';
  return 'timeout';
};

/**
 * The native fix, when there is a native side to ask.
 *
 * `navigator.geolocation` inside an Android WebView is not the platform's location API — it
 * is Chromium's, and Chromium's NETWORK provider is the one a coarse-only permission can
 * use. In a WebView that provider is frequently unable to answer at all, so the request
 * neither resolves nor errors: it runs out the clock. On the customer build, which then
 * declared only ACCESS_COARSE_LOCATION, that left no working path at all, and every attempt
 * spent 28 seconds arriving at "Sinyal lokasi belum ketemu" whether the phone knew where it
 * was or not. Reported from a real OPPO, 2 September 2026, on three separate screens. (Both
 * binaries declare FINE since 2026-11-20; a person can still grant only the approximate one.)
 *
 * The Capacitor plugin calls Android's own location API, which coarse permission does
 * satisfy. It is asked FIRST in the shell and not at all in a browser.
 *
 * Every failure here falls through to the browser path rather than propagating: an absent
 * plugin is an older binary, and a failing one must not be worse than not having tried.
 * The reason the caller shows still comes from the web API, which has the codes.
 */
async function nativePosition(mode: GeoMode): Promise<GeolocationPosition | null> {
  const state = await tryPlugin<{ location?: string; coarseLocation?: string }>(
    'Geolocation',
    'checkPermissions',
  );
  if (!state.ok) return null;
  const granted = (p?: string) => p === 'granted';
  if (!granted(state.value.location) && !granted(state.value.coarseLocation)) {
    const asked = await tryPlugin<{ location?: string; coarseLocation?: string }>(
      'Geolocation',
      'requestPermissions',
    );
    // A refusal here is the real thing — the OS dialog was shown and answered.
    if (!asked.ok) return null;
    if (!granted(asked.value.location) && !granted(asked.value.coarseLocation)) {
      throw new GeoError('denied');
    }
  }
  // Coarse only ("Perkiraan") is NOT asked about here. Android snaps such a fix to a 2 km grid,
  // and the precise fix below already asks for the "Tepat" upgrade itself: with
  // `enableHighAccuracy` the plugin picks its `location` alias and requests it whenever FINE is
  // not granted (@capacitor/geolocation 8.2.2). Asking here as well (2026-11-23..25) put two
  // dialogs in front of every tap, and two "keep approximate" answers make Android stop asking
  // for good: 44 of 56 staff were still on the grid two days later. `approximateOnly` is how a
  // screen says so instead.
  // Coarse by default: a depot is picked by neighbourhood.
  // `precise` is for a PRESENCE check (shift check-in, attendance, proof of delivery): a
  // network fix is off by a few hundred metres and a five-minute-old one may be from the
  // road, so a courier standing in the depot read "526 m from the depot" against a 100 m
  // fence. `pin` is an address pin: GPS too, with less patience. The plugin asks for FINE
  // where the manifest declares it (both binaries since 2026-11-20), and falls back to the
  // network provider itself when GPS has nothing.
  const fix = await tryPlugin<{
    coords?: { latitude?: number; longitude?: number; accuracy?: number; altitude?: number | null };
    timestamp?: number;
  }>('Geolocation', 'getCurrentPosition', OPTIONS[mode]);
  const lat = fix.ok ? fix.value.coords?.latitude : undefined;
  const lng = fix.ok ? fix.value.coords?.longitude : undefined;
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;
  // A presence check must be the phone's real position: Android flags a fix a fake-GPS app fed
  // it, which the WebView never sees. A binary without the plugin is left unchecked.
  const mock = mode === 'precise' ? await tryPlugin<{ mocked?: boolean }>('MockLocation', 'check') : null;
  if (mock?.ok && mock.value.mocked) throw new GeoError('mocked');
  return {
    mockChecked: mock?.ok === true,
    coords: {
      latitude: lat,
      longitude: lng,
      accuracy: fix.ok ? (fix.value.coords?.accuracy ?? Number.NaN) : Number.NaN,
      altitude: fix.ok ? (fix.value.coords?.altitude ?? null) : null,
      altitudeAccuracy: null,
      heading: null,
      speed: null,
      toJSON: () => ({}),
    },
    timestamp: (fix.ok ? fix.value.timestamp : undefined) ?? 0,
    toJSON: () => ({}),
  } as CheckedPosition;
}

/** A position, and whether the phone confirmed it was not faked. */
export type CheckedPosition = GeolocationPosition & { mockChecked?: boolean };

/**
 * Whether this app holds only "Perkiraan" (approximate) location on the phone: the one state no
 * presence check can use, and the one the person has to switch in Settings themselves.
 *
 * Reads the permission and never asks for one — the dialog belongs to the fix. False wherever it
 * cannot tell: a browser, an older binary, location services off.
 */
export async function approximateOnly(): Promise<boolean> {
  const state = await tryPlugin<{ location?: string; coarseLocation?: string } | undefined>(
    'Geolocation',
    'checkPermissions',
  );
  return state.ok && state.value?.coarseLocation === 'granted' && state.value.location !== 'granted';
}

export async function currentPosition({
  precise = false,
  pin = false,
}: { precise?: boolean; pin?: boolean } = {}): Promise<CheckedPosition> {
  const mode: GeoMode = pin ? 'pin' : precise ? 'precise' : 'coarse';
  const native = await nativePosition(mode);
  if (native) return native;
  if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
    throw new GeoError('unsupported');
  }
  try {
    return await ask(
      mode === 'coarse'
        ? { enableHighAccuracy: true, timeout: 8000, maximumAge: 60_000 }
        : OPTIONS[mode],
    );
  } catch (err) {
    // A refusal is final: retrying cannot turn it into a yes, and the second prompt is worse
    // than the first message.
    if (reasonOf(err) === 'denied') throw new GeoError('denied');
    try {
      // A presence check (and a pin) never accepts a fix older than its own first try would.
      return await ask({ ...OPTIONS.coarse, maximumAge: OPTIONS[mode].maximumAge });
    } catch (retry) {
      throw new GeoError(reasonOf(retry));
    }
  }
}
