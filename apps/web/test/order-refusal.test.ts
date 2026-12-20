import { describe, expect, it } from 'vitest';

import { id } from '@/lib/dictionaries/id';
import { checkoutRefusalText, stockShortfalls, unavailableProductName } from '@/lib/order-refusal';

/**
 * Checkout was told "Insufficient stock at the fulfilling depot: 3f2a… (need 3, have 1)." and
 * printed it. A customer cannot read a product uuid, but the cart holds the product's name, so
 * the screen now says which line it is — and, when the sentence does not match or the id is not in
 * the cart, falls back to the plain wording the error code already carries.
 */
const GALON = '3f2a9c1e-5b7d-4e21-9a40-0c8d2b6e1f77';
const AIR = '9d1c7e30-aa51-4c0b-b3f2-66e0d4a8c912';
const STRANGER = '00000000-0000-4000-8000-000000000001';

const LINES = [
  { productId: GALON, productName: 'Galon 19L' },
  { productId: AIR, productName: 'Air 600 ml' },
];

/** The real Indonesian dictionary, with `{token}` filled the way `t` does. */
function t(key: string, vars?: Record<string, string | number>): string {
  const value = key
    .split('.')
    .reduce<unknown>((acc, part) => (acc as Record<string, unknown> | undefined)?.[part], id);
  const text = typeof value === 'string' ? value : key;
  return vars ? text.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m)) : text;
}

const STOCK = `Insufficient stock at the fulfilling depot: ${GALON} (need 3, have 1), ${AIR} (need 2, have 0).`;

describe('stockShortfalls', () => {
  it('names every short cart line with what was asked for and what the depot has', () => {
    expect(stockShortfalls(STOCK, LINES)).toEqual([
      { name: 'Galon 19L', need: 3, have: 1 },
      { name: 'Air 600 ml', need: 2, have: 0 },
    ]);
  });

  it('matches an id whatever its letter case', () => {
    const upper = `Insufficient stock at the fulfilling depot: ${GALON.toUpperCase()} (need 1, have 0).`;
    expect(stockShortfalls(upper, LINES)).toEqual([{ name: 'Galon 19L', need: 1, have: 0 }]);
  });

  it('leaves out an id that is not in the cart instead of inventing a name', () => {
    const mixed = `Insufficient stock at the fulfilling depot: ${STRANGER} (need 9, have 0), ${AIR} (need 2, have 0).`;
    expect(stockShortfalls(mixed, LINES)).toEqual([{ name: 'Air 600 ml', need: 2, have: 0 }]);
  });

  it('finds nothing in a sentence it does not know, or in no sentence at all', () => {
    expect(stockShortfalls('Some items are out of stock at the fulfilling depot.', LINES)).toEqual([]);
    expect(stockShortfalls('', LINES)).toEqual([]);
    expect(stockShortfalls(undefined, LINES)).toEqual([]);
  });
});

describe('unavailableProductName', () => {
  it('names the cart line an "is no longer available" refusal points at', () => {
    expect(unavailableProductName(`Product ${AIR} is no longer available.`, LINES)).toBe('Air 600 ml');
  });

  it('is null for an id the cart does not hold, another sentence, or nothing', () => {
    expect(unavailableProductName(`Product ${STRANGER} is no longer available.`, LINES)).toBeNull();
    expect(unavailableProductName('Something else happened.', LINES)).toBeNull();
    expect(unavailableProductName(undefined, LINES)).toBeNull();
  });
});

describe('checkoutRefusalText', () => {
  const plain = 'Stok sebagian barang di depot belum cukup. Kurangi jumlahnya atau coba lagi nanti.';

  it('says which products ran short, in Indonesian, with the numbers', () => {
    const text = checkoutRefusalText(
      { code: 'ORDER_INSUFFICIENT_STOCK', message: plain, serverMessage: STOCK },
      LINES,
      t,
    );
    expect(text).toBe(
      'Stok Galon 19L (butuh 3, tersedia 1), Air 600 ml (butuh 2, tersedia 0) di depot belum cukup. ' +
        'Kurangi jumlahnya di keranjang, lalu coba lagi.',
    );
    expect(text).not.toContain(GALON);
  });

  it('says which product is gone', () => {
    const text = checkoutRefusalText(
      {
        code: 'ORDER_PRODUCT_UNAVAILABLE',
        message: 'Salah satu produk di keranjangmu sudah tidak tersedia.',
        serverMessage: `Product ${GALON} is no longer available.`,
      },
      LINES,
      t,
    );
    expect(text).toBe('Galon 19L sudah tidak tersedia. Hapus dari keranjang, lalu coba lagi.');
  });

  it('keeps the wording of the code when the product cannot be found, never the id', () => {
    const stock = checkoutRefusalText(
      {
        code: 'ORDER_INSUFFICIENT_STOCK',
        message: plain,
        serverMessage: `Insufficient stock at the fulfilling depot: ${STRANGER} (need 3, have 1).`,
      },
      LINES,
      t,
    );
    expect(stock).toBe(plain);
    expect(stock).not.toContain(STRANGER);
  });

  it('keeps the message when the server sentence was not kept at all', () => {
    expect(checkoutRefusalText({ code: 'ORDER_INSUFFICIENT_STOCK', message: plain }, LINES, t)).toBe(plain);
    expect(checkoutRefusalText({ code: 'ORDER_PRODUCT_UNAVAILABLE', message: 'x' }, LINES, t)).toBe('x');
  });

  it('leaves every other refusal exactly as it was', () => {
    expect(
      checkoutRefusalText(
        { code: 'ORDER_OUT_OF_SERVICE_AREA', message: 'Alamat ini di luar jangkauan semua depot kami.', serverMessage: STOCK },
        LINES,
        t,
      ),
    ).toBe('Alamat ini di luar jangkauan semua depot kami.');
    expect(checkoutRefusalText({ message: 'Tidak bisa membuat pesanan.' }, LINES, t)).toBe(
      'Tidak bisa membuat pesanan.',
    );
  });
});
