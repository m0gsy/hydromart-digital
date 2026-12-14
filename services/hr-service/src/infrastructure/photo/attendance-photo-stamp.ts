import { Logger } from '@nestjs/common';
import type sharpType from 'sharp';

import { PhotoStampMeta, PhotoStampPort } from '../../application/ports/photo-stamp.port';
import { HYDROMART_LOGO } from './hydromart-logo';

/**
 * Owner, 2026-12-14: attendance is a photo that says when and where it was taken, instead of face
 * recognition. Compass top left; along the bottom a solid panel with the mini map on the left and,
 * right aligned, which punch, the time, the date, the address, the position and the photo number.
 * A panel rather than bare letters: white text on a white wall could not be read.
 *
 * Map and address come from OpenStreetMap (free, no key). Both fail soft: a punch is never lost
 * because a map did not load.
 */

const TILE = 256;
const ZOOM = 16;
const MAP_PX = 360;
const USER_AGENT = 'hydromart-attendance/1.0';
// A punch waits on these, and the app gives up after 15 s: better no map than no answer.
const FETCH_TIMEOUT_MS = 2500;
const ZONE_NAMES: Record<string, string> = {
  'Asia/Jakarta': 'WIB',
  'Asia/Pontianak': 'WIB',
  'Asia/Makassar': 'WITA',
  'Asia/Jayapura': 'WIT',
};
const ADDRESS_CHARS = 40;
const ACCENT = '#35c6e8';
const PANEL = '#0b1220';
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

export interface StampText {
  title: string;
  time: string;
  date: string;
  address: string[];
  details: string[];
}

/** Address parts joined by commas, breaking only between parts. */
function wrap(parts: string[], limit: number): string[] {
  const lines: string[] = [];
  for (const part of parts) {
    const joined = `${lines[lines.length - 1]}, ${part}`;
    if (lines.length && joined.length <= limit) lines[lines.length - 1] = joined;
    else lines.push(part);
  }
  return lines;
}

export function stampText(meta: PhotoStampMeta, address: string[], timeZone: string): StampText {
  const { headingDeg, altitudeM, accuracyM } = meta;
  const clock = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(meta.takenAt)
      .map((part) => [part.type, part.value]),
  );
  const zone = ZONE_NAMES[timeZone];
  const reading = [
    altitudeM === null ? null : `Ketinggian ${altitudeM.toFixed(1).replace('.', ',')} mdpl`,
    headingDeg === null ? null : `Arah ${Math.round(headingDeg)}° ${CARDINALS[Math.round(headingDeg / 45) % 8]}`,
    `Foto #${meta.index}`,
  ];
  return {
    title: `HYDROMART · ABSEN ${meta.kind === 'in' ? 'MASUK' : 'PULANG'}`,
    time: `${clock.hour}.${clock.minute}.${clock.second}${zone ? ` ${zone}` : ''}`,
    date: new Intl.DateTimeFormat('id-ID', {
      timeZone,
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(meta.takenAt),
    address: wrap(address, ADDRESS_CHARS),
    details: [
      `${meta.lat.toFixed(6)}, ${meta.lng.toFixed(6)}${accuracyM === null ? '' : ` (±${Math.round(accuracyM)} m)`}`,
      reading.filter(Boolean).join(' · '),
    ],
  };
}

const xml = (s: string) =>
  s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c] as string);

/** A dial whose letters turn with the phone, the needle pointing the way the camera faced. */
function compass(u: number, headingDeg: number): string {
  const r = 82 * u;
  const c = r + 32 * u;
  const at = (angle: number, radius: number) => ({
    x: c + Math.sin((angle * Math.PI) / 180) * radius,
    y: c - Math.cos((angle * Math.PI) / 180) * radius,
  });
  const ticks = [0, 45, 90, 135, 180, 225, 270, 315]
    .map((bearing) => {
      const from = at(bearing - headingDeg, r * 0.86);
      const to = at(bearing - headingDeg, r * 0.96);
      return `<line x1="${from.x}" y1="${from.y}" x2="${to.x}" y2="${to.y}" stroke="#fff" stroke-width="${3 * u}"/>`;
    })
    .join('');
  const letters = ['N', 'E', 'S', 'W']
    .map((letter, i) => {
      const angle = (i * 90 - headingDeg + 360) % 360;
      const { x, y } = at(angle, r * 0.62);
      return `<text x="${x}" y="${y}" dy="0.35em" transform="rotate(${angle} ${x} ${y})" text-anchor="middle" font-family="${FONT}" font-weight="bold" font-size="${27 * u}" fill="${letter === 'N' ? '#ff5a5f' : '#fff'}">${letter}</text>`;
    })
    .join('');
  return (
    `<circle cx="${c}" cy="${c}" r="${r}" fill="${PANEL}" fill-opacity="0.62" stroke="#fff" stroke-width="${4 * u}"/>` +
    ticks +
    letters +
    `<polygon points="${c},${c - r * 0.38} ${c + r * 0.13},${c + r * 0.12} ${c},${c} ${c - r * 0.13},${c + r * 0.12}" fill="${ACCENT}"/>`
  );
}

/** The logo on a white card, top right, the compass's size so the two corners balance. */
function logo(width: number, u: number): string {
  const size = 164 * u;
  const x = width - 32 * u - size;
  const y = 32 * u;
  const inset = 18 * u;
  return (
    `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="${26 * u}" fill="#fff" fill-opacity="0.95"/>` +
    `<image x="${x + inset}" y="${y + inset}" width="${size - 2 * inset}" height="${size - 2 * inset}" xlink:href="${HYDROMART_LOGO}"/>`
  );
}

/** Where everything goes: the panel behind the map, then the text, frame and compass above it. */
export function overlay(width: number, height: number, text: StampText, headingDeg: number | null, mapped = true) {
  // Scaled by whichever side is the tighter, so a landscape frame is not half covered.
  const u = Math.min(width / 1200, height / 1600);
  const pad = 32 * u;
  const rows = [
    { line: text.title, size: 30, height: 44, weight: 'bold', fill: ACCENT },
    { line: text.time, size: 84, height: 96, weight: 'bold', fill: '#fff' },
    { line: text.date, size: 38, height: 54, weight: 'normal', fill: '#fff' },
    ...text.address.map((line) => ({ line, size: 34, height: 46, weight: 'normal', fill: '#fff' })),
    ...text.details.map((line) => ({ line, size: 28, height: 40, weight: 'normal', fill: '#c3ccd8' })),
  ];
  const panelHeight = Math.round(pad * 1.75 + rows.reduce((sum, row) => sum + row.height, 0) * u);
  const panelTop = height - panelHeight;
  const side = Math.round(Math.min(panelHeight - 2 * pad, width * 0.34));
  const box = { left: Math.round(pad), top: Math.round(panelTop + (panelHeight - side) / 2), side };

  let y = panelTop + pad * 0.75;
  const words = rows
    .map((row) => {
      y += row.height * u;
      // The baseline sits a quarter of the type size above the bottom of its row.
      return `<text x="${width - pad}" y="${y - row.size * 0.25 * u}" text-anchor="end" font-family="${FONT}" font-weight="${row.weight}" font-size="${row.size * u}" fill="${row.fill}">${xml(row.line)}</text>`;
    })
    .join('');
  const svg = (body: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}">${body}</svg>`;
  return {
    map: box,
    panel: svg(
      `<rect x="0" y="${panelTop}" width="${width}" height="${panelHeight}" fill="${PANEL}" fill-opacity="0.76"/>` +
        `<rect x="0" y="${panelTop}" width="${width}" height="${8 * u}" fill="${ACCENT}"/>`,
    ),
    top: svg(
      (headingDeg === null ? '' : compass(u, headingDeg)) +
        logo(width, u) +
        (mapped
          ? `<rect x="${box.left}" y="${box.top}" width="${side}" height="${side}" fill="none" stroke="#fff" stroke-width="${5 * u}"/>`
          : '') +
        words,
    ),
  };
}

const PIN = `<svg xmlns="http://www.w3.org/2000/svg" width="${MAP_PX}" height="${MAP_PX}">
<path d="M180 180C172 164 158 152 158 137a22 22 0 1 1 44 0c0 15-14 27-22 43z" fill="#ea4335" stroke="#a52714" stroke-width="2"/>
<circle cx="180" cy="137" r="8" fill="#7a1a10"/>
<rect x="0" y="${MAP_PX - 26}" width="190" height="26" fill="#fff" fill-opacity="0.75"/>
<text x="6" y="${MAP_PX - 7}" font-family="${FONT}" font-size="17" fill="#333">© OpenStreetMap</text>
</svg>`;

// A map is about six tiles, so this is room for well over a hundred depots. At 200 it emptied on
// nearly every punch once more than about thirty depots punched.
const TILE_CACHE = 1000;

/** A cache that starts over when full: sized so that this hardly ever happens. */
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
    const text = stampText(meta, address, this.timeZone);
    const { panel, top, map: box } = overlay(width, height, text, meta.headingDeg, map !== null);
    const layers = [{ input: Buffer.from(panel), left: 0, top: 0 }];
    if (map) {
      const square = await sharp(map).resize(box.side, box.side).toBuffer();
      layers.push({ input: square, left: box.left, top: box.top });
    }
    layers.push({ input: Buffer.from(top), left: 0, top: 0 });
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
    if (wait > 1500) return [];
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
    return remember(this.tiles, key, Buffer.from(await res.arrayBuffer()), TILE_CACHE);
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
