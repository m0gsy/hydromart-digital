import sharp from 'sharp';

import {
  addressLines,
  AttendancePhotoStamp,
  overlay,
  remember,
  stampText,
} from '../../src/infrastructure/photo/attendance-photo-stamp';
import { PhotoStampMeta } from '../../src/application/ports/photo-stamp.port';

const meta: PhotoStampMeta = {
  takenAt: new Date('2026-12-14T01:51:35Z'),
  lat: -6.1754,
  lng: 106.8272,
  altitudeM: 37.7,
  headingDeg: 229,
  accuracyM: 12,
  index: 198,
  kind: 'in',
};
const ADDRESS = {
  village: 'Jatibening Baru',
  city_district: 'Pondok Gede',
  city: 'Bekasi',
  state: 'Jawa Barat',
};

describe('the words on the stamp', () => {
  it('says which punch, when and where, to the second and the metre', () => {
    expect(stampText(meta, addressLines(ADDRESS), 'Asia/Jakarta')).toEqual({
      title: 'HYDROMART · ABSEN MASUK',
      time: '08.51.35 WIB',
      date: 'Senin, 14 Desember 2026',
      address: ['Jatibening Baru, Kecamatan Pondok Gede', 'Kota Bekasi, Jawa Barat'],
      details: ['-6.175400, 106.827200 (±12 m)', 'Ketinggian 37,7 mdpl · Arah 229° SW · Foto #198'],
    });
  });

  it('leaves off what the phone did not say, and keeps the position when the address is unknown', () => {
    const bare: PhotoStampMeta = { ...meta, kind: 'out', altitudeM: null, headingDeg: null, accuracyM: null };
    expect(stampText(bare, [], 'Asia/Jakarta')).toMatchObject({
      title: 'HYDROMART · ABSEN PULANG',
      address: [],
      details: ['-6.175400, 106.827200', 'Foto #198'],
    });
  });

  it('tells the time where the depot is, not where the server is', () => {
    const newYear = { ...meta, takenAt: new Date('2026-12-31T17:00:05Z') };
    expect(stampText(newYear, [], 'Asia/Jakarta')).toMatchObject({ time: '00.00.05 WIB', date: 'Jumat, 1 Januari 2027' });
    expect(stampText(newYear, [], 'Asia/Makassar').time).toBe('01.00.05 WITA');
    expect(stampText(newYear, [], 'Asia/Jayapura').time).toBe('02.00.05 WIT');
    expect(stampText(newYear, [], 'UTC').time).toBe('17.00.05');
  });

  it('does not write Kecamatan twice, and skips what the map does not know', () => {
    expect(addressLines({ suburb: 'Menteng', district: 'Kecamatan Menteng' })).toEqual([
      'Menteng',
      'Kecamatan Menteng',
    ]);
    expect(addressLines({})).toEqual([]);
    expect(addressLines({ city: 'Jakarta Pusat', 'ISO3166-2-lvl4': 'ID-JK' })).toEqual([
      'Kota Jakarta Pusat',
      'DKI Jakarta',
    ]);
    expect(addressLines({ county: 'Bogor' })).toEqual(['Kabupaten Bogor']);
    expect(addressLines({ city: 'Kota Bandung' })).toEqual(['Kota Bandung']);
  });

  it('cannot be broken out of by a place name, and draws the compass only with a heading', () => {
    const text = stampText(meta, ['Jalan <A&B>'], 'Asia/Jakarta');
    const plain = overlay(960, 1280, text, null, false);
    expect(plain.top).toContain('Jalan &lt;A&amp;B&gt;');
    expect(plain.top).not.toContain('<polygon');
    expect(plain.top).not.toContain('stroke="#fff" stroke-width'); // no frame without a map
    expect(overlay(960, 1280, text, 229).top).toContain('<polygon');
  });
});

describe('the stamped picture', () => {
  const flat = (width: number, height: number, background = '#808080') =>
    sharp({ create: { width, height, channels: 3, background } }).jpeg().toBuffer();
  const tile = () =>
    sharp({ create: { width: 256, height: 256, channels: 3, background: '#00ff00' } }).png().toBuffer();

  async function fakeFetch() {
    const png = await tile();
    const calls: string[] = [];
    const impl = (async (url: string) => {
      calls.push(url);
      return url.includes('nominatim')
        ? new Response(JSON.stringify({ address: ADDRESS }))
        : new Response(new Uint8Array(png));
    }) as unknown as typeof fetch;
    return { impl, calls };
  }

  /** Mean colour of one region of the output. */
  async function mean(jpeg: Buffer, left: number, top: number, width: number, height: number) {
    const { channels } = await sharp(await sharp(jpeg).extract({ left, top, width, height }).toBuffer()).stats();
    return channels.map((c) => c.mean);
  }

  /** A corner of the square the map belongs in, clear of the pin and the attribution. */
  const mapCorner = (width: number, height: number) => {
    const { map } = overlay(width, height, stampText(meta, addressLines(ADDRESS), 'Asia/Jakarta'), 229);
    return [map.left + 8, map.top + 8, 30, 30] as const;
  };

  it('lays a dark panel along the bottom with the map inside it', async () => {
    const { impl, calls } = await fakeFetch();
    const out = await new AttendancePhotoStamp('Asia/Jakarta', impl).stamp(await flat(480, 640), meta);

    expect(await sharp(out).metadata()).toMatchObject({ format: 'jpeg', width: 720, height: 960 });
    const [r, g, b] = await mean(out, ...mapCorner(720, 960));
    expect([r < 80, g > 200, b < 80]).toEqual([true, true, true]);
    // Above the panel the photo is untouched; inside it, between map and edge, it is dark.
    expect((await mean(out, 300, 400, 100, 100))[0]).toBeGreaterThan(120);
    expect((await mean(out, 0, 955, 720, 4))[0]).toBeLessThan(70);
    expect(calls.some((u) => u.startsWith('https://tile.openstreetmap.org/16/'))).toBe(true);
  });

  it('puts the logo top right', async () => {
    const { impl } = await fakeFetch();
    const out = await new AttendancePhotoStamp('Asia/Jakarta', impl).stamp(await flat(960, 1280), meta);
    // The card is 131 px at this size, 26 px from the corner: white card, blue and green letters.
    const [r, g, b] = await mean(out, 960 - 26 - 131, 26, 131, 131);
    expect(r).toBeLessThan(g);
    expect(r).toBeLessThan(230);
    expect((await mean(out, 960 - 26 - 70, 34, 12, 8))[0]).toBeGreaterThan(220);
    expect(b).toBeGreaterThan(r);
  });

  it('keeps the words readable on a white wall', async () => {
    const { impl } = await fakeFetch();
    const out = await new AttendancePhotoStamp('Asia/Jakarta', impl).stamp(await flat(960, 1280, '#ffffff'), meta);

    expect((await mean(out, 700, 1270, 250, 8))[0]).toBeLessThan(90);
  });

  it('asks for an address once per place, and reuses the map tiles', async () => {
    const { impl, calls } = await fakeFetch();
    const stamp = new AttendancePhotoStamp('Asia/Jakarta', impl);
    await stamp.stamp(await flat(960, 1280), meta);
    const first = calls.length;
    await stamp.stamp(await flat(960, 1280), { ...meta, index: 199 });

    expect(calls).toHaveLength(first);
    expect(calls.filter((u) => u.includes('nominatim'))).toHaveLength(1);
  });

  it('holds the map of every depot, so a morning of punches does not fetch it again', async () => {
    const { impl, calls } = await fakeFetch();
    const stamp = new AttendancePhotoStamp('Asia/Jakarta', impl);
    // A hundred depots at about six tiles each.
    for (let i = 0; i < 600; i++) await stamp['tile'](i, 0);
    await stamp['tile'](0, 0);

    expect(calls).toHaveLength(600);
  });

  it('still stamps when neither the map nor the address can be had', async () => {
    const down = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    const out = await new AttendancePhotoStamp('Asia/Jakarta', down).stamp(await flat(1920, 1080), meta);

    expect(await sharp(out).metadata()).toMatchObject({ width: 1200, height: 675 });
  });

  it('draws no map when the tile server refuses, and writes no address when it names no place', async () => {
    const refusing = (async (url: string) =>
      url.includes('nominatim')
        ? new Response('{}')
        : new Response('blocked', { status: 429 })) as unknown as typeof fetch;
    const out = await new AttendancePhotoStamp('Asia/Jakarta', refusing).stamp(await flat(960, 1280), meta);

    // Bottom left is plain panel: neither the green tile nor the untouched grey.
    expect((await mean(out, 40, 1220, 30, 30))[1]).toBeLessThan(100);
  });

  it('keeps nobody waiting on the address queue: the third place at once goes without', async () => {
    const { impl, calls } = await fakeFetch();
    const stamp = new AttendancePhotoStamp('Asia/Jakarta', impl);
    const frame = await flat(720, 960);
    await Promise.all([0, 1, 2, 3].map((i) => stamp.stamp(frame, { ...meta, lat: meta.lat + i * 0.01 })));

    expect(calls.filter((u) => u.includes('nominatim'))).toHaveLength(2);
  }, 20_000);

  it('starts a cache over once it is full', () => {
    const cache = new Map<string, number>([['a', 1]]);
    expect(remember(cache, 'b', 2, 1)).toBe(2);
    expect([...cache.keys()]).toEqual(['b']);
  });

  it('uses the platform fetch unless given another', () => {
    expect(new AttendancePhotoStamp('Asia/Jakarta')).toBeInstanceOf(AttendancePhotoStamp);
  });

  it('turns a sideways phone photo upright before stamping it', async () => {
    const { impl } = await fakeFetch();
    const sideways = await sharp(await flat(1280, 960)).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const out = await new AttendancePhotoStamp('Asia/Jakarta', impl).stamp(sideways, meta);

    expect(await sharp(out).metadata()).toMatchObject({ width: 960, height: 1280 });
  });
});
