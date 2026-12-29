// @vitest-environment jsdom
/*
 * A depot that ran short, or a product that was delisted while it sat in the cart, refused the
 * order with a sentence naming the product by its uuid — in English:
 *
 *   Insufficient stock at the fulfilling depot: 3f2a9c1e-… (need 3, have 1).
 *
 * and checkout printed it under the button. Checkout holds the cart, so it now says which line
 * it is, in Indonesian. When the sentence cannot be matched to a cart line it says the plain
 * thing the error code already means, and never the id.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post, patch, del } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));

// The real error carries the code and the server's own sentence beside the message (lib/api.ts).
vi.mock('@/lib/api', () => {
  class ApiError extends Error {
    constructor(
      public status: number,
      message: string,
      public code?: string,
      public serverMessage?: string,
    ) {
      super(message);
    }
  }
  return { api: { get, getCached: get, post, patch, del }, ApiError };
});
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'c-1', role: 'CUSTOMER', fullName: 'Wahyu' }, ready: true }),
}));
vi.mock('@/lib/location-context', () => ({
  useLocation: () => ({ location: { depotId: 'd-1' } }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/checkout',
  useSearchParams: () => new URLSearchParams(),
}));

import { ApiError } from '@/lib/api';
import { LocaleProvider } from '@/lib/locale-context';
import { ToastProvider } from '@/components/toast';
import CheckoutPage from '@/app/checkout/page';

const GALON = '3f2a9c1e-5b7d-4e21-9a40-0c8d2b6e1f77';
const STRANGER = '00000000-0000-4000-8000-000000000001';

const SAVED = [
  { id: 'a-1', label: 'Rumah', recipientName: 'Wahyu', phone: '081234567890', addressLine: 'Jl. Satu 1', city: 'Jakarta', latitude: -6.2, longitude: 106.8, notes: null, isPrimary: true },
];

const DEPOT = {
  id: 'd-1',
  code: 'D-1',
  name: 'Depot Satu',
  city: 'Jakarta',
  province: 'DKI',
  lat: -6.2,
  lng: 106.8,
  serviceRadiusKm: 10,
  deliveryFee: 5_000,
  minOrderAmount: null,
  distanceKm: 1,
  withinService: true,
  acceptsTransfer: true,
  acceptsQris: true,
  operatingHours: undefined,
  holidays: [],
};

const CART = {
  items: [
    {
      productId: GALON,
      productName: 'Galon 19L',
      sku: 'AIR-19L',
      unit: 'Galon 19L',
      unitPrice: 20_000,
      quantity: 3,
      lineTotal: 60_000,
      isGallon: true,
    },
  ],
  subtotal: 60_000,
  depotId: 'd-1',
  pricingBasis: 'DEPOT',
  reseller: null,
};

const PLAIN_STOCK = 'Stok sebagian barang di depot belum cukup. Kurangi jumlahnya atau coba lagi nanti.';

function refuseWith(error: Error) {
  post.mockReset().mockImplementation(async (url: string) => {
    if (String(url).includes('/orders/checkout')) throw error;
    return {};
  });
}

const draw = async () => {
  render(
    <LocaleProvider>
      <ToastProvider>
        <CheckoutPage />
      </ToastProvider>
    </LocaleProvider>,
  );
  await screen.findAllByText(/Depot Satu/);
};

const enabledSubmit = () =>
  screen
    .getAllByRole('button', { name: /Buat pesanan/i })
    .find((b) => !(b as HTMLButtonElement).disabled);

const submit = async () => {
  // The button is disabled until the depot and the cart have answered.
  await waitFor(() => expect(enabledSubmit()).toBeTruthy());
  await userEvent.click(enabledSubmit()!);
};

beforeEach(() => {
  patch.mockReset().mockResolvedValue({});
  get.mockReset().mockImplementation(async (path: string) => {
    const p = String(path);
    if (p.includes('/cart')) return CART;
    if (p.includes('/depots/nearby')) return [DEPOT];
    if (p.includes('delivery-options')) return { expressEnabled: false, expressFee: 0, slots: [] };
    if (p.includes('/loyalty/')) return { tier: 'REGULAR', discountRate: 0, pointsBalance: 0 };
    if (p.includes('/addresses')) return SAVED;
    if (p.includes('payment-methods') || p.includes('/methods')) {
      return { CASH: true, TRANSFER: true, QRIS: true, EWALLET: false, VA: false };
    }
    return [];
  });
});
afterEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

describe('checkout says which product the refusal is about', () => {
  // Another depot's own product, or one nobody sells any more: in the cart, in no total, and refused.
  it('says before the press that this depot does not sell a line, and takes it out', async () => {
    let held = true;
    const others = get.getMockImplementation()!;
    get.mockImplementation(async (path: string) =>
      String(path).includes('/cart')
        ? { ...CART, removed: held ? [{ productId: STRANGER, productName: 'Teh Botol', quantity: 1 }] : [] }
        : others(path),
    );
    del.mockReset().mockImplementation(async () => {
      held = false;
      return CART;
    });
    await draw();
    expect((await screen.findAllByText(/Teh Botol tidak dijual di depot yang melayanimu/)).length).toBeGreaterThan(0);
    expect(enabledSubmit()).toBeUndefined();

    await userEvent.click(screen.getAllByRole('button', { name: 'Keluarkan dari keranjang' })[0]!);
    expect(String(del.mock.calls[0]![0])).toContain(`/cart/items/${STRANGER}`);
    await waitFor(() => expect(enabledSubmit()).toBeTruthy());
    expect(screen.queryByText(/Teh Botol/)).toBeNull();
  });

  it('names the product that ran short, with what was asked for and what the depot has', async () => {
    refuseWith(
      new ApiError(
        422,
        PLAIN_STOCK,
        'ORDER_INSUFFICIENT_STOCK',
        `Insufficient stock at the fulfilling depot: ${GALON} (need 3, have 1).`,
      ),
    );
    await draw();
    await submit();

    expect(
      (await screen.findAllByText(/Stok Galon 19L \(butuh 3, tersedia 1\) di depot belum cukup/)).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(new RegExp(GALON))).toBeNull();
  });

  it('names the product that is gone', async () => {
    refuseWith(
      new ApiError(
        422,
        'Salah satu produk di keranjangmu sudah tidak tersedia. Hapus produk itu, lalu coba lagi.',
        'ORDER_PRODUCT_UNAVAILABLE',
        `Product ${GALON} is no longer available.`,
      ),
    );
    await draw();
    await submit();

    expect(
      (await screen.findAllByText(/Galon 19L sudah tidak tersedia\. Hapus dari keranjang/)).length,
    ).toBeGreaterThan(0);
  });

  it('says the plain wording, never an id, when the product is not in the cart', async () => {
    refuseWith(
      new ApiError(
        422,
        PLAIN_STOCK,
        'ORDER_INSUFFICIENT_STOCK',
        `Insufficient stock at the fulfilling depot: ${STRANGER} (need 3, have 1).`,
      ),
    );
    await draw();
    await submit();

    expect((await screen.findAllByText(PLAIN_STOCK)).length).toBeGreaterThan(0);
    expect(screen.queryByText(new RegExp(STRANGER))).toBeNull();
  });

  it('leaves any other refusal as the server worded it', async () => {
    refuseWith(new ApiError(422, 'Alamat ini di luar jangkauan semua depot kami.', 'ORDER_OUT_OF_SERVICE_AREA'));
    await draw();
    await submit();

    await waitFor(() =>
      expect(screen.getAllByText('Alamat ini di luar jangkauan semua depot kami.').length).toBeGreaterThan(0),
    );
  });
});
