import { Logger } from '@nestjs/common';
import type sharpType from 'sharp';

import { PhotoStampMeta, PhotoStampPort } from '../../application/ports/photo-stamp.port';

/**
 * Owner, 2026-12-14: attendance is a photo that says when and where it was taken, instead of face
 * recognition. The layout follows the owner's example: compass top left, mini map bottom left,
 * and date, heading, height, address, altitude and photo number stacked bottom right.
 *
 * Map and address come from OpenStreetMap (free, no key). Both fail soft: a punch is never lost
 * because a map did not load.
 */

const TILE = 256;
const ZOOM = 16;
const MAP_PX = 360;
const USER_AGENT = 'hydromart-attendance/1.0';
const FETCH_TIMEOUT_MS = 4000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const CARDINALS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const FONT = 'Roboto, DejaVu Sans, Arial, sans-serif';

export interface OsmAddress {
  village?: string;
  suburb?: string;
  quarter?: string;
  neighbourhood?: string;
  hamlet?: string;
  city_district?: string;
  district?: string;
  municipality?: string;
  town?: string;
  city?: string;
  county?: string;
  state?: string;
  'ISO3166-2-lvl4'?: string;
}

/** `Kota Bekasi`, `Kabupaten Bekasi`: OpenStreetMap often gives the bare name. */
const titled = (title: string, name: string) => (/^(kota|kabupaten) /i.test(name) ? name : `${title} ${name}`);

/** Kelurahan, kecamatan, kota/kabupaten, province — whichever OpenStreetMap knows. */
export function addressLines(a: OsmAddress): string[] {
  const kelurahan = a.village ?? a.suburb ?? a.quarter ?? a.neighbourhood ?? a.hamlet;
  const kecamatan = a.city_district ?? a.district ?? a.municipality ?? a.town;
  return [
    kelurahan,
    kecamatan && (/^kecamatan /i.test(kecamatan) ? kecamatan : `Kecamatan ${kecamatan}`),
    a.city ? titled('Kota', a.city) : a.county && titled('Kabupaten', a.county),
    // OpenStreetMap files Jakarta under its code alone, with no province name.
    a.state ?? (a['ISO3166-2-lvl4'] === 'ID-JK' ? 'DKI Jakarta' : undefined),
  ].filter((line): line is string => Boolean(line));
}

export function stampTime(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    day: 'numeric',
    month: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const of = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  // Two digits for the day whatever ICU does with `numeric`.
  return `${of.day.padStart(2, '0')} ${MONTHS[Number(of.month) - 1]} ${of.year} ${of.hour}.${of.minute}.${of.second}`;
}

export function stampLines(meta: PhotoStampMeta, address: string[], timeZone: string): string[] {
  const { headingDeg, altitudeM } = meta;
  return [
    stampTime(meta.takenAt, timeZone),
    ...(headingDeg === null
      ? []
      : [`${Math.round(headingDeg)}° ${CARDINALS[Math.round(headingDeg / 45) % 8]}`]),
    // The example's "125 F": the same height again, in feet.
    ...(altitudeM === null ? [] : [`${Math.round(altitudeM * 3.28084)} F`]),
    ...(address.length ? address : [`${meta.lat.toFixed(5)}, ${meta.lng.toFixed(5)}`]),
    ...(altitudeM === null ? [] : [`Altitude:${altitudeM.toFixed(1)}msnm`]),
    `Index number: ${meta.index}`,
  ];
}

const xml = (s: string) =>
  s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c] as string);

/** A ring whose letters turn with the phone, around a needle pointing the way the camera faced. */
function compass(u: number, headingDeg: number): string {
  const r = 115 * u;
  const c = r + 6 * u;
  const letters = [
    ['N', 0],
    ['E', 90],
    ['S', 180],
    ['W', 270],
  ] as const;
  return (
    `<circle cx="${c}" cy="${c}" r="${r * 0.88}" fill="none" stroke="#6b6b6b" stroke-width="${r * 0.2}"/>` +
    letters
      .map(([letter, bearing]) => {
        const angle = (bearing - headingDeg + 360) % 360;
        const x = c + Math.sin((angle * Math.PI) / 180) * r * 0.88;
        const y = c - Math.cos((angle * Math.PI) / 180) * r * 0.88;
        return `<text x="${x}" y="${y}" dy="0.35em" transform="rotate(${angle} ${x} ${y})" text-anchor="middle" font-family="${FONT}" font-weight="bold" font-size="${r * 0.19}" fill="#fff">${letter}</text>`;
      })
      .join('') +
    `<polygon points="${c},${c - r * 0.62} ${c + r * 0.12},${c + r * 0.55} ${c - r * 0.12},${c + r * 0.55}" fill="#00a9d4"/>`
  );
}

/** Everything drawn over the photo except the map: compass and the text block. */
export function overlaySvg(width: number, height: number, lines: string[], headingDeg: number | null): string {
  const u = width / 1200;
  const size = 46 * u;
  const right = width - 10 * u;
  const bottom = height - 18 * u;
  const text = lines
    .map((line, i) => {
      const y = bottom - (lines.length - 1 - i) * 57 * u;
      const at = (dx: number, fill: string, opacity: number) =>
        `<text x="${right + dx}" y="${y + dx}" text-anchor="end" font-family="${FONT}" font-size="${size}" fill="${fill}" fill-opacity="${opacity}">${xml(line)}</text>`;
      return at(2.5 * u, '#000', 0.65) + at(0, '#fff', 1);
    })
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${
    headingDeg === null ? '' : compass(u, headingDeg)
  }${text}</svg>`;
}

const PIN = `<svg xmlns="http://www.w3.org/2000/svg" width="${MAP_PX}" height="${MAP_PX}">
<path d="M180 180C172 164 158 152 158 137a22 22 0 1 1 44 0c0 15-14 27-22 43z" fill="#ea4335" stroke="#a52714" stroke-width="2"/>
<circle cx="180" cy="137" r="8" fill="#7a1a10"/>
<rect x="0" y="${MAP_PX - 26}" width="190" height="26" fill="#fff" fill-opacity="0.75"/>
<text x="6" y="${MAP_PX - 7}" font-family="${FONT}" font-size="17" fill="#333">© OpenStreetMap</text>
</svg>`;

/** A cache that starts over when full: a fleet has few depots, so this hardly ever happens. */
export function remember<V>(cache: Map<string, V>, key: string, value: V, limit: number): V {
  if (cache.size >= limit) cache.clear();
  cache.set(key, value);
  return value;
}

export class AttendancePhotoStamp implements PhotoStampPort {
  private readonly logger = new Logger(AttendancePhotoStamp.name);
  private readonly tiles = new Map<string, Buffer>();
  private readonly addresses = new Map<string, string[]>();
  private nextGeocodeAt = 0;

  constructor(
    private readonly timeZone: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async stamp(frame: Buffer, meta: PhotoStampMeta): Promise<Buffer> {
    // Lazy, like the face engine: an install without the native module still boots.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sharp = require('sharp') as typeof sharpType;
    const { autoOrient } = await sharp(frame).metadata();
    const photo = await sharp(frame)
      .rotate()
      .resize({ width: Math.min(Math.max(autoOrient.width, 720), 1200) })
      .jpeg({ quality: 95 })
      .toBuffer({ resolveWithObject: true });
    const { width, height } = photo.info;

    const [address, map] = await Promise.all([this.address(meta), this.miniMap(sharp, meta)]);
    const overlay = overlaySvg(width, height, stampLines(meta, address, this.timeZone), meta.headingDeg);
    const layers = [{ input: Buffer.from(overlay), left: 0, top: 0 }];
    if (map) {
      const side = Math.round((MAP_PX * width) / 1200);
      layers.unshift({ input: await sharp(map).resize(side, side).toBuffer(), left: 0, top: height - side });
    }
    return sharp(photo.data).composite(layers).jpeg({ quality: 85 }).toBuffer();
  }

  private async get(url: string): Promise<Response> {
    const res = await this.fetchImpl(url, {
      headers: { 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    return res;
  }

  private async address({ lat, lng }: PhotoStampMeta): Promise<string[]> {
    // About 110 m: a whole depot shares one lookup, and a kelurahan does not change in that.
    const key = `${lat.toFixed(3)},${lng.toFixed(3)}`;
    const known = this.addresses.get(key);
    if (known) return known;
    // Nominatim allows one request a second. A queue longer than a few seconds is skipped: the
    // stamp falls back to coordinates rather than keeping a person waiting at the door.
    const wait = Math.max(0, this.nextGeocodeAt - Date.now());
    if (wait > 3000) return [];
    this.nextGeocodeAt = Date.now() + wait + 1100;
    try {
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      const res = await this.get(
        `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=16&accept-language=id&lat=${lat}&lon=${lng}`,
      );
      const lines = addressLines(((await res.json()) as { address?: OsmAddress }).address ?? {});
      return lines.length ? remember(this.addresses, key, lines, 500) : lines;
    } catch (err) {
      this.logger.warn(`Address for a photo not found: ${String(err)}`);
      return [];
    }
  }

  private async tile(x: number, y: number): Promise<Buffer> {
    const key = `${x}/${y}`;
    const known = this.tiles.get(key);
    if (known) return known;
    const res = await this.get(`https://tile.openstreetmap.org/${ZOOM}/${key}.png`);
    return remember(this.tiles, key, Buffer.from(await res.arrayBuffer()), 200);
  }

  /** A square of map centred on the point, with a pin; null when the tiles cannot be had. */
  private async miniMap(sharp: typeof sharpType, { lat, lng }: PhotoStampMeta): Promise<Buffer | null> {
    const world = TILE * 2 ** ZOOM;
    const rad = (lat * Math.PI) / 180;
    const left = Math.round(((lng + 180) / 360) * world - MAP_PX / 2);
    const top = Math.round(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * world - MAP_PX / 2);
    const x0 = Math.floor(left / TILE);
    const y0 = Math.floor(top / TILE);
    const columns = Math.floor((left + MAP_PX - 1) / TILE) - x0 + 1;
    const rows = Math.floor((top + MAP_PX - 1) / TILE) - y0 + 1;
    try {
      const layers = await Promise.all(
        Array.from({ length: columns * rows }, async (_, i) => ({
          input: await this.tile(x0 + (i % columns), y0 + Math.floor(i / columns)),
          left: (i % columns) * TILE,
          top: Math.floor(i / columns) * TILE,
        })),
      );
      const sheet = await sharp({
        create: { width: columns * TILE, height: rows * TILE, channels: 3, background: '#e5e3df' },
      })
        .composite(layers)
        .png()
        .toBuffer();
      const square = await sharp(sheet)
        .extract({ left: left - x0 * TILE, top: top - y0 * TILE, width: MAP_PX, height: MAP_PX })
        .toBuffer();
      return await sharp(square).composite([{ input: Buffer.from(PIN) }]).png().toBuffer();
    } catch (err) {
      this.logger.warn(`Map for a photo not drawn: ${String(err)}`);
      return null;
    }
  }
}
