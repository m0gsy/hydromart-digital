import { describe, expect, it } from 'vitest';

import { id } from '@/lib/dictionaries/id';
import { insight } from '@/lib/dictionaries/id/insight';
import { formatDateTime } from '@/lib/format';
import { paymentMethodLabel, tierLabel } from '@/lib/code-labels';
import { exportTable, type ExportContext } from '@/lib/insight/export';

// The real Indonesian words, read the way `t` reads them: a missing key comes back as itself.
const dictionary = { ...id, insight } as unknown as Record<string, unknown>;
const t = (key: string): string => {
  const found = key.split('.').reduce<unknown>(
    (acc, part) => (acc as Record<string, unknown> | undefined)?.[part],
    dictionary,
  );
  return typeof found === 'string' ? found : key;
};
const ctx = (depotNames: Record<string, string> = {}): ExportContext => ({ t, depotNames });

const DEPOT = '3f2a9c1e-0000-4000-8000-00000000000a';
const OTHER = '9d8c7b6a-0000-4000-8000-00000000000b';

describe('exportTable', () => {
  it('leaves out how to reach or find a person: phone, address, email and coordinates', () => {
    const sheet = exportTable(
      [
        {
          status: 'PICKED_UP',
          recipientName: 'Budi Fiktif',
          recipientPhone: '081200000000',
          destinationAddress: 'Jl. Contoh No. 1',
          destinationLat: -6.2,
          destinationLng: 106.8,
          email: 'budi@example.com',
        },
      ],
      ctx(),
    );
    expect(sheet?.headers).toHaveLength(2);
    const text = JSON.stringify(sheet);
    for (const leaked of ['081200000000', 'Jl. Contoh', '-6.2', '106.8', 'budi@example.com']) {
      expect(text).not.toContain(leaked);
    }
  });

  it('exports a list of records, and the first list of records inside an object', () => {
    expect(
      exportTable(
        [
          { orderCount: 1, note: 'x' },
          { orderCount: 2, note: null },
        ],
        ctx(),
      ),
    ).toEqual({
      headers: ['Jumlah pesanan', 'Catatan'],
      rows: [
        [1, 'x'],
        [2, null],
      ],
    });
    expect(exportTable({ total: 5, rows: [{ revenue: 9 }] }, ctx())?.headers).toEqual(['Omzet (Rp)']);
  });

  it('leaves out nested values instead of printing [object Object]', () => {
    const table = exportTable([{ orderCount: 1, nested: { x: 1 }, list: [1, 2] }], ctx());
    expect(table?.headers).toEqual(['Jumlah pesanan']);
  });

  it('has no table for a bare number, an empty list, or a list of non-records', () => {
    expect(exportTable(5, ctx())).toBeNull();
    expect(exportTable([], ctx())).toBeNull();
    expect(exportTable([1, 2, 3], ctx())).toBeNull();
    expect(exportTable({ total: 5 }, ctx())).toBeNull();
    expect(exportTable([{ nested: { x: 1 } }], ctx())).toBeNull();
    expect(exportTable(null, ctx())).toBeNull();
  });

  describe('headers', () => {
    it('are Indonesian words for the keys the screens know, never the API key', () => {
      const table = exportTable([{ orderCount: 1, slaRate: 0.9, lowStockCount: 2 }], ctx());
      expect(table?.headers).toEqual(['Jumlah pesanan', 'Ketepatan kirim', 'Barang menipis']);
    });

    it('spell out a key nobody has written words for, instead of printing it as it is', () => {
      const table = exportTable([{ weirdNewField: 1, snake_case_key: 2 }], ctx());
      expect(table?.headers).toEqual(['Weird new field', 'Snake case key']);
    });

    it('keep the order the keys first appear in', () => {
      const table = exportTable([{ revenue: 1 }, { orderCount: 2, revenue: 3 }], ctx());
      expect(table?.headers).toEqual(['Omzet (Rp)', 'Jumlah pesanan']);
    });

    it('stay unique when two keys share one word', () => {
      const table = exportTable([{ courierName: 'Budi Fiktif', driverName: 'Budi Fiktif' }], ctx());
      expect(table?.headers).toEqual(['Kurir', 'Driver name']);
    });
  });

  describe('values', () => {
    it('turn true and false into Ya and Tidak', () => {
      const table = exportTable([{ active: true }, { active: false }], ctx());
      expect(table?.rows).toEqual([['Ya'], ['Tidak']]);
    });

    it('turn an ISO timestamp into WIB text, and leave a plain day alone', () => {
      const table = exportTable(
        [{ createdAt: '2026-12-20T03:00:00.000Z', day: '2026-12-20' }],
        ctx(),
      );
      const [row] = table!.rows;
      expect(row![0]).toBe(formatDateTime('2026-12-20T03:00:00.000Z'));
      expect(String(row![0])).not.toMatch(/T03:00|Z$/);
      expect(row![1]).toBe('2026-12-20');
    });

    it('turn a code into the shared label helpers’ words', () => {
      const table = exportTable(
        [{ method: 'CASH', tier: 'GOLD', status: 'ONLINE', itemType: 'GALON' }],
        ctx(),
      );
      expect(table?.rows[0]).toEqual([
        paymentMethodLabel(t, 'CASH'),
        tierLabel(t, 'GOLD'),
        'Siaga',
        'Galon',
      ]);
    });

    it('spell out a code that has an underscore and no word, and leave other text as it is', () => {
      const table = exportTable(
        [{ status: 'SOME_NEW_STATE', source: 'ZZ', sku: 'AIR19L', name: 'GALON_BIRU' }],
        ctx(),
      );
      // A sku and a name are written text, not codes: they are never rewritten.
      expect(table?.rows[0]).toEqual(['Some new state', 'ZZ', 'AIR19L', 'GALON_BIRU']);
    });

    it('keep numbers as numbers and a missing value as empty', () => {
      const table = exportTable([{ revenue: 1500 }, { revenue: null }], ctx());
      expect(table?.rows).toEqual([[1500], [null]]);
    });
  });

  describe('depots and ids', () => {
    it('turns a depot id into the depot name in the same place', () => {
      const table = exportTable(
        [
          { depotId: DEPOT, orderCount: 4 },
          { depotId: OTHER, orderCount: 1 },
        ],
        ctx({ [DEPOT]: 'Depot Satu', [OTHER]: 'Depot Dua' }),
      );
      expect(table).toEqual({
        headers: ['Depot', 'Jumlah pesanan'],
        rows: [
          ['Depot Satu', 4],
          ['Depot Dua', 1],
        ],
      });
    });

    it('says in words that a depot could not be named, and drops the column when none can be named', () => {
      const some = exportTable(
        [{ depotId: DEPOT }, { depotId: OTHER }, { depotId: null }].map((r) => ({ ...r, orderCount: 1 })),
        ctx({ [DEPOT]: 'Depot Satu' }),
      );
      // Never a blank for a depot that exists, never its id; a row with no depot stays empty.
      expect(some?.rows).toEqual([['Depot Satu', 1], ['Depot (nama tidak terbaca)', 1], [null, 1]]);
      expect(JSON.stringify(some)).not.toContain(OTHER);
      const none = exportTable([{ depotId: DEPOT, orderCount: 1 }], ctx());
      expect(none?.headers).toEqual(['Jumlah pesanan']);
    });

    it('drops the depot id when the row already carries the depot’s name', () => {
      const table = exportTable([{ depotId: DEPOT, depotName: 'Depot Satu', revenue: 5 }], ctx({ [DEPOT]: 'Depot Satu' }));
      expect(table?.headers).toEqual(['Depot', 'Omzet (Rp)']);
      expect(table?.rows).toEqual([['Depot Satu', 5]]);
    });

    it('does not add a depot column to a row that is the depot and already carries its name', () => {
      const table = exportTable(
        [{ depotId: DEPOT, code: 'D1', name: 'Depot Satu', revenue: 5 }],
        ctx({ [DEPOT]: 'Depot Satu' }),
      );
      expect(table?.headers).toEqual(['Kode', 'Nama', 'Omzet (Rp)']);
      expect(table?.rows).toEqual([['D1', 'Depot Satu', 5]]);
    });

    it('drops a record id, a customer, courier, driver or product id, and any bare UUID', () => {
      const table = exportTable(
        [
          {
            id: DEPOT,
            customerId: 'c-1',
            courierId: 'k-1',
            driverId: 'drv-aaaaaa',
            productId: 'p-1',
            verifiedBy: OTHER,
            customerName: 'Budi Fiktif',
            orderCount: 2,
          },
        ],
        ctx(),
      );
      expect(table?.headers).toEqual(['Pelanggan', 'Jumlah pesanan']);
      expect(table?.rows).toEqual([['Budi Fiktif', 2]]);
      expect(JSON.stringify(table)).not.toContain(DEPOT);
    });

    it('has no table when nothing is left after the ids go', () => {
      expect(exportTable([{ id: DEPOT, customerId: OTHER }], ctx())).toBeNull();
    });
  });
});
