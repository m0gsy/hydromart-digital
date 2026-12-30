// @vitest-environment jsdom
/*
 * "Ambil sendiri" at checkout: the customer collects the order at a depot instead of having it
 * delivered. No address, no pin, no courier, no delivery fee, no slot — and no payment started
 * for "bayar di kasir", because the counter rings that up when the order is collected.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post, patch, replace } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  replace: vi.fn(),
}));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post, patch },
  ApiError: class extends Error {},
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({
    customer: { id: 'c-1', role: 'CUSTOMER', fullName: 'Wahyu', phone: '081200000000' },
    ready: true,
  }),
}));
vi.mock('@/lib/location-context', () => ({
  useLocation: () => ({ location: { depotId: 'd-1' } }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace, prefetch: vi.fn() }),
  usePathname: () => '/checkout',
  useSearchParams: () => new URLSearchParams(),
}));

import { LocaleProvider } from '@/lib/locale-context';
import { ToastProvider } from '@/components/toast';
import CheckoutPage from '@/app/checkout/page';

const SAVED = [
  {
    id: 'a-1',
    label: 'Rumah',
    recipientName: 'Wahyu',
    phone: '081234567890',
    addressLine: 'Jl. Satu 1',
    city: 'Jakarta',
    latitude: -6.2,
    longitude: 106.8,
    notes: null,
    isPrimary: true,
  },
];

const ALWAYS_OPEN = Object.fromEntries(
  ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { open: '00:00', close: '24:00' }]),
);

const depotRow = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  code: id.toUpperCase(),
  name,
  address: `Jl. ${name} 9`,
  city: 'Jakarta',
  province: 'DKI',
  lat: -6.2,
  lng: 106.8,
  serviceRadiusKm: 10,
  deliveryFee: 5_000,
  minOrderAmount: null,
  distanceKm: 1.2,
  withinService: true,
  acceptsTransfer: true,
  acceptsQris: true,
  acceptsPickup: true,
  operatingHours: ALWAYS_OPEN,
  holidays: [],
  ...over,
});

const CART = {
  items: [
    {
      productId: 'p1',
      productName: 'Galon 19L',
      sku: 'AIR-19L',
      unit: 'Galon 19L',
      unitPrice: 20_000,
      quantity: 1,
      lineTotal: 20_000,
      isGallon: true,
    },
  ],
  subtotal: 20_000,
  depotId: 'd-1',
  pricingBasis: 'DEPOT',
  reseller: null,
};

/** The nearby read answers every depot, nearest first, exactly as the real route does. */
const serve = (depots: unknown[], extra: (p: string) => unknown | undefined = () => undefined) => {
  get.mockReset().mockImplementation(async (path: string) => {
    const p = String(path);
    const custom = extra(p);
    if (custom !== undefined) return custom;
    if (p.includes('/cart')) return CART;
    if (p.includes('/depots/nearby')) return depots;
    if (p.includes('delivery-options')) {
      return { expressEnabled: false, expressFee: 0, slots: [], pickupHoldHours: 24 };
    }
    if (p.includes('/loyalty/')) return { tier: 'REGULAR', discountRate: 0, pointsBalance: 0 };
    if (p.includes('/addresses')) return SAVED;
    if (p.includes('/methods')) {
      return { CASH: true, TRANSFER: true, QRIS: true, EWALLET: false, VA: false };
    }
    return [];
  });
};

const draw = async () => {
  render(
    <LocaleProvider>
      <ToastProvider>
        <CheckoutPage />
      </ToastProvider>
    </LocaleProvider>,
  );
  await screen.findAllByText(/Alamat pengiriman/);
};

const submitButtons = () => screen.getAllByRole('button', { name: /Buat pesanan/i });
const chooseMode = async (user: ReturnType<typeof userEvent.setup>, label: RegExp) =>
  user.click(await screen.findByRole('button', { name: label }));
const checkoutCalls = () =>
  post.mock.calls.filter(([u]) => String(u).includes('/orders/api/v1/orders/checkout'));
const paymentCalls = () => post.mock.calls.filter(([u]) => String(u).includes('/payments'));

beforeEach(() => {
  // The remembered payment method lives here; a test must not inherit the last one's.
  window.localStorage.clear();
  post.mockReset().mockImplementation(async (url: string) =>
    String(url).includes('/orders/checkout') ? { id: 'o-1', total: 20_000 } : {},
  );
  patch.mockReset().mockResolvedValue({});
  replace.mockReset();
});
afterEach(() => vi.clearAllMocks());

describe('the choice itself', () => {
  it('is not offered while no depot has switched pick-up on', async () => {
    serve([depotRow('d-1', 'Depot Satu', { acceptsPickup: false })]);
    await draw();
    await screen.findAllByText(/Depot Satu/);
    expect(screen.queryByRole('button', { name: /Ambil sendiri/ })).toBeNull();
    // The delivery screen is exactly what it was.
    expect(screen.getAllByText(/Alamat pengiriman/).length).toBeGreaterThan(0);
  });

  it('shows delivery and pick-up once a depot offers it', async () => {
    serve([depotRow('d-1', 'Depot Satu')]);
    await draw();
    expect(await screen.findByRole('button', { name: /Ambil sendiri/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Diantar/ })).toBeTruthy();
  });
});

describe('placing a pick-up order', () => {
  it('replaces the address and the slot with the depot, and charges no delivery fee', async () => {
    const user = userEvent.setup();
    serve([depotRow('d-1', 'Depot Satu')]);
    await draw();
    await chooseMode(user, /Ambil sendiri/);

    expect(await screen.findAllByText(/Depot pengambilan/)).not.toHaveLength(0);
    expect(screen.queryAllByText(/Alamat pengiriman/)).toHaveLength(0);
    expect(screen.queryAllByText(/Waktu pengiriman/)).toHaveLength(0);
    // 20.000 of water and nothing else: the 5.000 per gallon of the delivery is gone.
    expect((await screen.findAllByText(/Tanpa ongkir/)).length).toBeGreaterThan(0);
    expect(screen.queryAllByText(/25\.000/)).toHaveLength(0);
    // The nearest depot that is open is already chosen.
    expect((await screen.findAllByText(/Ambil di Depot Satu/)).length).toBeGreaterThan(0);
  });

  // One promo per order: on a delivery the ongkir promo may be the best one, on a pick-up it is worth
  // nothing, so the server has to be asked again and the next best promo shown.
  it('asks the cart again as a pick-up, and shows the promo that order gets', async () => {
    const user = userEvent.setup();
    const promo = (over: object) => ({
      subtotal: 20_000,
      savings: 0,
      lines: [],
      shippingFeeOverride: null,
      orderDiscount: 0,
      gifts: [],
      ...over,
    });
    serve([depotRow('d-1', 'Depot Satu')], (p) => {
      if (!p.includes('/orders/api/v1/cart')) return undefined;
      return p.endsWith('&pickup=1')
        ? { ...CART, promo: promo({ orderDiscount: 1_500 }) }
        : { ...CART, promo: promo({ shippingFeeOverride: 1_000 }) };
    });
    await draw();
    expect((await screen.findAllByText(/21\.000/)).length).toBeGreaterThan(0); // 20.000 + ongkir 1.000

    await chooseMode(user, /Ambil sendiri/);
    expect((await screen.findAllByText(/18\.500/)).length).toBeGreaterThan(0);

    await chooseMode(user, /Diantar/);
    expect((await screen.findAllByText(/21\.000/)).length).toBeGreaterThan(0);
    expect(screen.queryAllByText(/18\.500/)).toHaveLength(0);
  });

  it('sends pickup and no address, window or express, and starts no payment when paying at the counter', async () => {
    const user = userEvent.setup();
    serve([depotRow('d-1', 'Depot Satu')]);
    await draw();
    await chooseMode(user, /Ambil sendiri/);
    await screen.findAllByText(/Ambil di Depot Satu/);

    await user.click(submitButtons()[0]!);

    await waitFor(() => expect(checkoutCalls()).toHaveLength(1));
    const [, body, , headers] = checkoutCalls()[0]!;
    expect(body).toMatchObject({
      pickup: { depotId: 'd-1', recipientName: 'Wahyu', phone: '081200000000' },
    });
    expect(body).not.toHaveProperty('deliveryAddress');
    expect(body.deliveryWindow).toBeUndefined();
    expect(body.scheduledFor).toBeUndefined();
    expect(body.express).toBeUndefined();
    expect(headers['Idempotency-Key']).toBeTruthy();
    // "Bayar di kasir": the order exists, the payment does not — the counter creates it.
    expect(paymentCalls()).toHaveLength(0);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/orders/detail?id=o-1&placed=1'));
  });

  it('starts a transfer when the customer pays ahead', async () => {
    const user = userEvent.setup();
    serve([depotRow('d-1', 'Depot Satu')]);
    await draw();
    await chooseMode(user, /Ambil sendiri/);
    await screen.findAllByText(/Ambil di Depot Satu/);

    await user.click(screen.getAllByText(/Metode pembayaran/i)[0]!);
    await user.click((await screen.findAllByText(/Transfer/))[0]!);
    await user.click(submitButtons()[0]!);

    await waitFor(() => expect(paymentCalls()).toHaveLength(1));
    expect(paymentCalls()[0]![1]).toMatchObject({ orderId: 'o-1', method: 'TRANSFER', amount: 20_000 });
  });

  it('offers cash as paying at the counter, whatever the cash-on-delivery switch says', async () => {
    const user = userEvent.setup();
    serve([depotRow('d-1', 'Depot Satu')], (p) =>
      p.includes('/methods')
        ? { CASH: false, TRANSFER: true, QRIS: true, EWALLET: false, VA: false }
        : undefined,
    );
    await draw();
    await chooseMode(user, /Ambil sendiri/);
    await screen.findAllByText(/Ambil di Depot Satu/);

    await user.click(screen.getAllByText(/Metode pembayaran/i)[0]!);
    expect((await screen.findAllByText(/Bayar di kasir saat ambil/)).length).toBeGreaterThan(0);
  });

  it('will not place an order at a depot that is shut, and says so', async () => {
    const user = userEvent.setup();
    serve([depotRow('d-1', 'Depot Satu', { operatingHours: {} })]);
    await draw();
    await chooseMode(user, /Ambil sendiri/);

    expect((await screen.findAllByText(/Depot Satu sedang tutup/)).length).toBeGreaterThan(0);
    for (const b of submitButtons()) expect(b).toBeDisabled();
    expect(checkoutCalls()).toHaveLength(0);
  });

  it('asks who is collecting before it places the order', async () => {
    const user = userEvent.setup();
    serve([depotRow('d-1', 'Depot Satu')]);
    await draw();
    await chooseMode(user, /Ambil sendiri/);
    await screen.findAllByText(/Ambil di Depot Satu/);

    await user.click(screen.getAllByText(/Depot pengambilan/)[0]!);
    const name = await screen.findByLabelText(/Nama pengambil/);
    fireEvent.change(name, { target: { value: '' } });
    await user.click(screen.getByRole('button', { name: /Selesai|Done/ }));
    await user.click(submitButtons()[0]!);

    expect((await screen.findAllByText(/Isi nama dan nomor HP pengambil/)).length).toBeGreaterThan(0);
    expect(checkoutCalls()).toHaveLength(0);
  });

  it('refuses a free-shipping voucher on a pick-up, because there is no shipping to waive', async () => {
    const user = userEvent.setup();
    serve([depotRow('d-1', 'Depot Satu')]);
    post.mockImplementation(async (url: string) => {
      if (String(url).includes('/vouchers/') && String(url).includes('quote')) {
        return { code: 'ONGKIR', discount: 0, discountType: 'FREE_SHIPPING' };
      }
      return String(url).includes('/orders/checkout') ? { id: 'o-1', total: 20_000 } : {};
    });
    await draw();
    await chooseMode(user, /Ambil sendiri/);
    await screen.findAllByText(/Ambil di Depot Satu/);

    await user.click(screen.getAllByText(/^Voucher$/)[0]!);
    await user.type(await screen.findByPlaceholderText(/HEMAT10/), 'ongkir');
    await user.click(screen.getByRole('button', { name: /Terapkan/ }));

    expect((await screen.findAllByText(/hanya berlaku untuk pesanan yang diantar/)).length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: /Selesai|Done/ }));
    await user.click(submitButtons()[0]!);
    await waitFor(() => expect(checkoutCalls()).toHaveLength(1));
    expect(checkoutCalls()[0]![1].voucherCode).toBeUndefined();
  });
});

describe('going back to a delivery', () => {
  it('places a delivery with its address, under a fresh attempt key', async () => {
    const user = userEvent.setup();
    serve([depotRow('d-1', 'Depot Satu')]);
    // The pick-up attempt fails, so its key is still in hand when the customer changes their mind.
    post.mockReset().mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ id: 'o-2', total: 25_000 });
    await draw();
    await chooseMode(user, /Ambil sendiri/);
    await screen.findAllByText(/Ambil di Depot Satu/);
    await user.click(submitButtons()[0]!);
    await waitFor(() => expect(checkoutCalls()).toHaveLength(1));
    const pickupKey = checkoutCalls()[0]![3]['Idempotency-Key'];

    await chooseMode(user, /Diantar/);
    expect((await screen.findAllByText(/Alamat pengiriman/)).length).toBeGreaterThan(0);
    await user.click(submitButtons()[0]!);

    await waitFor(() => expect(checkoutCalls()).toHaveLength(2));
    const [, body, , headers] = checkoutCalls()[1]!;
    expect(body).toHaveProperty('deliveryAddress');
    expect(body).not.toHaveProperty('pickup');
    // The first key would have handed back the pick-up order instead of placing this delivery.
    expect(headers['Idempotency-Key']).not.toBe(pickupKey);
  });
});

describe('what the screen costs a customer who never uses pick-up', () => {
  it('asks for no depot directory at all when nobody offers pick-up, and reads nearby once', async () => {
    serve([depotRow('d-1', 'Depot Satu', { acceptsPickup: false })]);
    await draw();
    await screen.findAllByText(/Depot Satu/);
    const reads = get.mock.calls.map(([p]) => String(p));
    // The pin of the saved address answers the question: no plain-directory read, and the nearby
    // read is the one delivery already made.
    expect(reads.filter((p) => p.includes('/depots/api/v1/depots?'))).toHaveLength(0);
    expect(reads.filter((p) => p.includes('/depots/nearby'))).toHaveLength(1);
  });
});

describe('a customer with no saved address and no chosen location', () => {
  const pinless = () =>
    serve(
      [],
      (p) => {
        if (p.includes('/addresses')) return [];
        if (p.includes('/depots/api/v1/depots?')) {
          return {
            items: [
              depotRow('d-9', 'Depot Sembilan', { distanceKm: undefined, withinService: undefined }),
              depotRow('d-1', 'Depot Satu', { distanceKm: undefined, withinService: undefined }),
            ],
          };
        }
        return undefined;
      },
    );

  it('reads the whole directory, and is asked to choose rather than handed whichever sorts first', async () => {
    const user = userEvent.setup();
    pinless();
    await draw();
    await chooseMode(user, /Ambil sendiri/);

    // The sheet opens by itself: with no point to measure from there is no "nearest".
    expect((await screen.findAllByText(/Pilih depot pengambilan/)).length).toBeGreaterThan(0);
    expect(await screen.findByText('Depot Sembilan')).toBeTruthy();
    expect(screen.queryAllByText(/Ambil di Depot/)).toHaveLength(0);
    for (const b of submitButtons()) expect(b).toBeDisabled();
    expect(get.mock.calls.some(([p]) => String(p).includes('limit=100'))).toBe(true);

    await user.click(screen.getByText('Depot Satu'));
    await user.click(await screen.findByRole('button', { name: /Selesai|Done/ }));
    await user.click(submitButtons()[0]!);
    await waitFor(() => expect(checkoutCalls()).toHaveLength(1));
    expect(checkoutCalls()[0]![1].pickup.depotId).toBe('d-1');
  });
});

describe('an order that already exists for this attempt', () => {
  it('keeps its key when the customer changes their mind after the payment failed to start', async () => {
    const user = userEvent.setup();
    serve([depotRow('d-1', 'Depot Satu')]);
    post.mockReset().mockImplementation(async (url: string) => {
      if (String(url).includes('/orders/checkout')) return { id: 'o-1', total: 20_000 };
      throw new Error('payment gateway down');
    });
    await draw();
    await chooseMode(user, /Ambil sendiri/);
    await screen.findAllByText(/Ambil di Depot Satu/);
    await user.click(screen.getAllByText(/Metode pembayaran/i)[0]!);
    await user.click((await screen.findAllByText(/Transfer/))[0]!);
    await user.click(screen.getByRole('button', { name: /Selesai|Done/ }));
    await user.click(submitButtons()[0]!);
    await waitFor(() => expect(paymentCalls()).toHaveLength(1));
    const firstKey = checkoutCalls()[0]![3]['Idempotency-Key'];

    // Flipping back would rotate the key, and the next press would meet an empty cart instead of
    // the order it just placed. The control does nothing; pressing again returns THAT order.
    await chooseMode(user, /Diantar/);
    expect(screen.queryAllByText(/Alamat pengiriman/)).toHaveLength(0);
    await user.click(submitButtons()[0]!);
    await waitFor(() => expect(checkoutCalls()).toHaveLength(2));
    expect(checkoutCalls()[1]![3]['Idempotency-Key']).toBe(firstKey);
    expect(checkoutCalls()[1]![1]).toHaveProperty('pickup');
  });

  it('rotates the key when a customer who has placed nothing picks another depot', async () => {
    const user = userEvent.setup();
    serve([depotRow('d-1', 'Depot Satu'), depotRow('d-2', 'Depot Dua', { distanceKm: 3 })]);
    post.mockReset().mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ id: 'o-2', total: 20_000 });
    await draw();
    await chooseMode(user, /Ambil sendiri/);
    await screen.findAllByText(/Ambil di Depot Satu/);
    await user.click(submitButtons()[0]!);
    await waitFor(() => expect(checkoutCalls()).toHaveLength(1));
    const firstKey = checkoutCalls()[0]![3]['Idempotency-Key'];

    await user.click(screen.getAllByText(/Depot pengambilan/)[0]!);
    await user.click(await screen.findByText('Depot Dua'));
    // Changing depot re-reads the cart, which shows the skeleton for a moment; the sheet is back after.
    await user.click(await screen.findByRole('button', { name: /Selesai|Done/ }));
    await user.click(submitButtons()[0]!);
    await waitFor(() => expect(checkoutCalls()).toHaveLength(2));
    expect(checkoutCalls()[1]![1].pickup.depotId).toBe('d-2');
    expect(checkoutCalls()[1]![3]['Idempotency-Key']).not.toBe(firstKey);
  });
});

describe('vouchers and depots that cannot take a pick-up', () => {
  it('does not carry a free-shipping voucher across the flip even when the delivery fee was Rp0', async () => {
    const user = userEvent.setup();
    // Fee 0: price, subtotal and depot are identical in both modes, so only the mode can re-ask.
    serve([depotRow('d-1', 'Depot Satu', { deliveryFee: 0 })]);
    post.mockImplementation(async (url: string) => {
      if (String(url).includes('quote')) return { code: 'ONGKIR', discount: 0, discountType: 'FREE_SHIPPING' };
      return String(url).includes('/orders/checkout') ? { id: 'o-1', total: 20_000 } : {};
    });
    await draw();
    await user.click(screen.getAllByText(/^Voucher$/)[0]!);
    await user.type(await screen.findByPlaceholderText(/HEMAT10/), 'ongkir');
    await user.click(screen.getByRole('button', { name: /Terapkan/ }));
    await screen.findAllByText(/ONGKIR/);
    await user.click(screen.getByRole('button', { name: /Selesai|Done/ }));

    await chooseMode(user, /Ambil sendiri/);
    await screen.findAllByText(/Ambil di Depot Satu/);
    await user.click(submitButtons()[0]!);
    await waitFor(() => expect(checkoutCalls()).toHaveLength(1));
    expect(checkoutCalls()[0]![1].voucherCode).toBeUndefined();
  });

  it('will not place an order at a depot on a quality hold', async () => {
    const user = userEvent.setup();
    serve([depotRow('d-1', 'Depot Satu', { qualityHold: { active: true, since: '2026-12-10' } })]);
    await draw();
    await chooseMode(user, /Ambil sendiri/);
    await screen.findAllByText(/Ambil di Depot Satu/);
    for (const b of submitButtons()) expect(b).toBeDisabled();
    expect(checkoutCalls()).toHaveLength(0);
  });

  it('remembers a counter payment as nothing, so the next delivery does not default to cash on delivery', async () => {
    const user = userEvent.setup();
    serve([depotRow('d-1', 'Depot Satu')]);
    await draw();
    await chooseMode(user, /Ambil sendiri/);
    await screen.findAllByText(/Ambil di Depot Satu/);
    await user.click(submitButtons()[0]!);
    await waitFor(() => expect(replace).toHaveBeenCalled());
    expect(window.localStorage.getItem('hm.checkout.lastMethod.c-1')).toBeNull();
  });
});
