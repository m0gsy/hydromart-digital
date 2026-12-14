import sharp from 'sharp';

import {
  addressLines,
  AttendancePhotoStamp,
  overlaySvg,
  remember,
  stampLines,
  stampTime,
} from '../../src/infrastructure/photo/attendance-photo-stamp';
import { PhotoStampMeta } from '../../src/application/ports/photo-stamp.port';

const meta: PhotoStampMeta = {
  takenAt: new Date('2026-12-14T01:51:35Z'),
  lat: -6.1754,
  lng: 106.8272,
  altitudeM: 37.7,
  headingDeg: 229,
  index: 198,
};
const ADDRESS = {
  village: 'Jatibening Baru',
  city_district: 'Pondok Gede',
  city: 'Bekasi',
  state: 'Jawa Barat',
};

describe('the words on the stamp', () => {
  it('prints the example line for line', () => {
    expect(stampLines(meta, addressLines(ADDRESS), 'Asia/Jakarta')).toEqual([
      '14 Des 2026 08.51.35',
      '229° SW',
      '124 F',
      'Jatibening Baru',
      'Kecamatan Pondok Gede',
      'Kota Bekasi',
      'Jawa Barat',
      'Altitude:37.7msnm',
      'Index number: 198',
    ]);
  });

  it('leaves off what the phone did not say, and gives coordinates when the address is unknown', () => {
    expect(stampLines({ ...meta, altitudeM: null, headingDeg: null }, [], 'Asia/Jakarta')).toEqual([
      '14 Des 2026 08.51.35',
      '-6.17540, 106.82720',
      'Index number: 198',
    ]);
  });

  it('tells the time where the depot is, not where the server is', () => {
    expect(stampTime(new Date('2026-12-31T17:00:05Z'), 'Asia/Jakarta')).toBe('01 Jan 2027 00.00.05');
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
    const svg = overlaySvg(900, 1200, ['Jalan <A&B>'], null);
    expect(svg).toContain('Jalan &lt;A&amp;B&gt;');
    expect(svg).not.toContain('<polygon');
    expect(overlaySvg(900, 1200, [], 229)).toContain('<polygon');
  });
});

describe('the stamped picture', () => {
  const grey = (width: number, height: number) =>
    sharp({ create: { width, height, channels: 3, background: '#808080' } }).jpeg().toBuffer();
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

  it('puts the map bottom left and the words bottom right of an upright photo', async () => {
    const { impl, calls } = await fakeFetch();
    const out = await new AttendancePhotoStamp('Asia/Jakarta', impl).stamp(await grey(480, 640), meta);
    const info = await sharp(out).metadata();

    expect(info).toMatchObject({ format: 'jpeg', width: 720, height: 960 });
    const [r, g, b] = await mean(out, 0, 960 - 80, 60, 40);
    expect(g).toBeGreaterThan(200);
    expect(r).toBeLessThan(80);
    expect(b).toBeLessThan(80);
    // White letters on the grey photo lift the bottom-right corner above its flat 128.
    expect((await mean(out, 420, 700, 300, 250))[0]).toBeGreaterThan(133);
    expect(calls.some((u) => u.startsWith('https://tile.openstreetmap.org/16/'))).toBe(true);
  });

  it('asks for an address once per place, and reuses the map tiles', async () => {
    const { impl, calls } = await fakeFetch();
    const stamp = new AttendancePhotoStamp('Asia/Jakarta', impl);
    await stamp.stamp(await grey(960, 1280), meta);
    const first = calls.length;
    await stamp.stamp(await grey(960, 1280), { ...meta, index: 199 });

    expect(calls).toHaveLength(first);
    expect(calls.filter((u) => u.includes('nominatim'))).toHaveLength(1);
  });

  it('still stamps when neither the map nor the address can be had', async () => {
    const down = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    const out = await new AttendancePhotoStamp('Asia/Jakarta', down).stamp(await grey(1920, 1080), meta);

    expect(await sharp(out).metadata()).toMatchObject({ width: 1200, height: 675 });
  });

  it('draws no map when the tile server refuses, and writes coordinates when it names no place', async () => {
    const refusing = (async (url: string) =>
      url.includes('nominatim')
        ? new Response('{}')
        : new Response('blocked', { status: 429 })) as unknown as typeof fetch;
    const out = await new AttendancePhotoStamp('Asia/Jakarta', refusing).stamp(await grey(960, 1280), meta);

    expect((await mean(out, 0, 1200, 60, 40))[1]).toBeLessThan(200);
  });

  it('keeps nobody waiting on the address queue: the fourth place at once gets coordinates', async () => {
    const { impl, calls } = await fakeFetch();
    const stamp = new AttendancePhotoStamp('Asia/Jakarta', impl);
    const frame = await grey(720, 960);
    await Promise.all([0, 1, 2, 3].map((i) => stamp.stamp(frame, { ...meta, lat: meta.lat + i * 0.01 })));

    expect(calls.filter((u) => u.includes('nominatim'))).toHaveLength(3);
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
    const sideways = await sharp(await grey(1280, 960)).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const out = await new AttendancePhotoStamp('Asia/Jakarta', impl).stamp(sideways, meta);

    expect(await sharp(out).metadata()).toMatchObject({ width: 960, height: 1280 });
  });
});
