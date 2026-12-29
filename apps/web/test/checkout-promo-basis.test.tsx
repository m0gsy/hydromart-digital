// @vitest-environment jsdom
/*
 * Item 5 — checkout applies the automatic promos, so this screen has to price delivery on the
 * same basis the server does: ongkir at the promo's per-galon fee on every galon including the
 * free ones. One promo per order (owner decision 2026-12-29): a voucher replaces those promos,
 * so it is quoted on the basket WITHOUT them and the screen drops them while it is applied.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post, patch } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post, patch },
  ApiError: class extends Error {},
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'c-1', role: 'CUSTOMER', fullName: 'Wahyu' }, ready: true }),
}));
// No map pin, so checkout offers the depot PICKER — which is how a shopper changes depot
// mid-checkout, the move this whole file is about.
vi.mock('@/lib/location-context', () => ({
  useLocation: () => ({ location: { depotId: 'd-1' } }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/checkout',
  useSearchParams: () => new URLSearchParams(),
}));

import { LocaleProvider } from '@/lib/locale-context';
import { ToastProvider } from '@/components/toast';
import CheckoutPage from '@/app/checkout/page';

/*
 * Two pinned saved addresses. Since 2026-11-20 the pin decides the depot (no picker): the
 * nearby lookup below answers Depot Satu for the first pin and Depot Dua for the second.
 */
const SAVED = [
  { id: 'a-1', label: 'Rumah', recipientName: 'Wahyu', phone: '081234567890', addressLine: 'Jl. Satu 1', city: 'Jakarta', latitude: -6.2, longitude: 106.8, notes: null, isPrimary: true },
  { id: 'a-2', label: 'Kantor', recipientName: 'Wahyu', phone: '081234567890', addressLine: 'Jl. Dua 2', city: 'Bandung', latitude: -6.9, longitude: 107.6, notes: null, isPrimary: false },
];
/** The pin of the second address (lat -6.9) is the one Depot Dua serves. */


const depotRow = (id: string, name: string, deliveryFee: number) => ({
  id,
  code: id.toUpperCase(),
  name,
  city: 'Jakarta',
  province: 'DKI',
  lat: -6.2,
  lng: 106.8,
  serviceRadiusKm: 10,
  deliveryFee,
  minOrderAmount: null,
  distanceKm: 1,
  withinService: true,
  operatingHours: undefined,
  holidays: [],
});

const line = (unitPrice: number) => ({
  productId: 'p1',
  productName: 'Galon 19L',
  sku: 'AIR-19L',
  unit: 'Galon 19L',
  unitPrice,
  quantity: 1,
  lineTotal: unitPrice,
  isGallon: true,
});

const CART: Record<string, unknown> = {
  items: [line(10_000)],
  subtotal: 10_000,
  depotId: 'd-1',
  pricingBasis: 'DEPOT',
  reseller: null,
  promo: {
    subtotal: 8_000,
    savings: 2_000,
    lines: [{ productId: 'p1', unitPriceAfter: 10_000, freeQty: 1 }],
    shippingFeeOverride: 1_000,
  },
};

const serve = () => {
  get.mockReset().mockImplementation(async (path: string) => {
    const p = String(path);
    if (p.includes('/cart')) return CART;
    if (p.includes('/addresses')) return SAVED.slice(0, 1);
    if (p.includes('/depots/nearby')) return [depotRow('d-1', 'Depot Satu', 5_000)];
    if (p.includes('delivery-options')) return { expressEnabled: false, expressFee: 0, slots: [] };
    if (p.includes('/loyalty/')) return { tier: 'REGULAR', discountRate: 0, pointsBalance: 0 };
    return [];
  });
};

const quoteCalls = () =>
  post.mock.calls.filter(([p]) => String(p).includes('vouchers') && String(p).includes('quote'));

beforeEach(() => {
  post.mockReset().mockResolvedValue({ code: 'HEMAT', discount: 500, discountType: 'FIXED' });
  patch.mockReset().mockResolvedValue({});
  serve();
});
afterEach(() => vi.clearAllMocks());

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
const applyVoucher = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getAllByText(/^Voucher$/)[0]!);
  await user.type(screen.getByLabelText(/kode voucher/i), 'HEMAT');
  await user.click(screen.getByRole('button', { name: /Terapkan/i }));
  await waitFor(() => expect(quoteCalls().length).toBe(1));
};
const orders = () => post.mock.calls.filter(([p]) => String(p).includes('/orders/checkout'));
const placeOrder = async (user: ReturnType<typeof userEvent.setup>) => {
  const done = screen.queryByRole('button', { name: /^Selesai$/ });
  if (done) await user.click(done);
  await user.click(screen.getAllByRole('button', { name: /Buat pesanan/ })[0]!);
  await waitFor(() => expect(orders()).toHaveLength(1));
  return orders()[0]![1] as Record<string, unknown>;
};
const money = (idr: string) => new RegExp(`Rp\\s*${idr.replace('.', '\\.')}(?!\\d)`);

describe('one promo per order: a voucher or the automatic promos', () => {
  it('quotes the voucher on the basket without the promo: full goods, depot ongkir, paid galons only', async () => {
    const user = userEvent.setup();
    await draw();
    await applyVoucher(user);
    expect(quoteCalls()[0]![1]).toMatchObject({
      subtotal: 10_000,
      shippingFee: 5_000,
      lines: [{ productId: 'p1', quantity: 1, unitPrice: 10_000, lineTotal: 10_000 }],
    });
  });

  it('drops the promo from the bill while the voucher is on it, says so, and asks for the quote only once', async () => {
    const user = userEvent.setup();
    await draw();
    // 10.000 - 2.000 promo + 2 galons x 1.000 promo ongkir.
    expect(document.body.textContent).toMatch(money('10.000'));
    expect(screen.getAllByText('Promo').length).toBeGreaterThan(0);

    await applyVoucher(user);
    await screen.findAllByText('Voucher HEMAT');
    expect(screen.queryByText('Promo')).toBeNull();
    // 10.000 - 500 voucher + 1 galon x 5.000.
    expect(document.body.textContent).toMatch(money('14.500'));
    expect(screen.getAllByText(/voucher dipakai, jadi/i).length).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 80));
    expect(quoteCalls()).toHaveLength(1);
  });

  it('brings the promo back when the voucher is taken off', async () => {
    const user = userEvent.setup();
    await draw();
    await applyVoucher(user);
    await screen.findAllByText('Voucher HEMAT');
    await user.type(screen.getByLabelText(/kode voucher/i), 'X');
    await waitFor(() => expect(screen.getAllByText('Promo').length).toBeGreaterThan(0));
    expect(screen.queryByText(/voucher dipakai, jadi/i)).toBeNull();
  });

  it('tells the server it showed the voucher price', async () => {
    const user = userEvent.setup();
    await draw();
    await applyVoucher(user);
    await screen.findAllByText('Voucher HEMAT');
    expect(await placeOrder(user)).toMatchObject({ voucherCode: 'HEMAT', voucherReplacesPromos: true });
  });

  it('sends neither without a voucher', async () => {
    const user = userEvent.setup();
    await draw();
    const body = await placeOrder(user);
    expect(body.voucherCode).toBeUndefined();
    expect(body.voucherReplacesPromos).toBeUndefined();
  });

  it('says nothing about promos when the basket has none', async () => {
    const user = userEvent.setup();
    get.mockReset().mockImplementation(async (path: string) => {
      const p = String(path);
      if (p.includes('/cart')) return { ...CART, promo: null };
      if (p.includes('/addresses')) return SAVED.slice(0, 1);
      if (p.includes('/depots/nearby')) return [depotRow('d-1', 'Depot Satu', 5_000)];
      if (p.includes('delivery-options')) return { expressEnabled: false, expressFee: 0, slots: [] };
      if (p.includes('/loyalty/')) return { tier: 'REGULAR', discountRate: 0, pointsBalance: 0 };
      return [];
    });
    await draw();
    await applyVoucher(user);
    await screen.findAllByText('Voucher HEMAT');
    expect(screen.queryByText(/voucher dipakai, jadi/i)).toBeNull();
  });
});

// The depot's own price cut of the day is a promo to the customer too: a voucher pays the normal price.
describe("a voucher and the depot's price cut of the day", () => {
  const cutCart = {
    ...CART,
    items: [{ ...line(7_000), normalUnitPrice: 8_000, quantity: 2, lineTotal: 14_000 }],
    subtotal: 14_000,
    promo: null,
  };
  const serveCut = (minOrderAmount: number | null = null) =>
    get.mockReset().mockImplementation(async (path: string) => {
      const p = String(path);
      if (p.includes('/cart')) return cutCart;
      if (p.includes('/addresses')) return SAVED.slice(0, 1);
      if (p.includes('/depots/nearby')) return [{ ...depotRow('d-1', 'Depot Satu', 5_000), minOrderAmount }];
      if (p.includes('delivery-options')) return { expressEnabled: false, expressFee: 0, slots: [] };
      if (p.includes('/loyalty/')) return { tier: 'REGULAR', discountRate: 0, pointsBalance: 0 };
      return [];
    });

  it('shows, quotes and orders at the normal price while the voucher is on, and the cut again without it', async () => {
    const user = userEvent.setup();
    serveCut();
    await draw();
    // 2 x 7.000 + 2 galons x 5.000 ongkir.
    expect(document.body.textContent).toMatch(money('24.000'));

    await applyVoucher(user);
    await screen.findAllByText('Voucher HEMAT');
    expect(quoteCalls()[0]![1]).toMatchObject({
      subtotal: 16_000,
      lines: [{ productId: 'p1', quantity: 2, unitPrice: 8_000, lineTotal: 16_000 }],
    });
    // 16.000 - 500 voucher + 10.000 ongkir.
    expect(document.body.textContent).toMatch(money('25.500'));
    expect(document.body.textContent).not.toMatch(money('14.000'));
    expect(screen.getAllByText(/voucher dipakai, jadi/i).length).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 80));
    expect(quoteCalls()).toHaveLength(1);

    await user.type(screen.getByLabelText(/kode voucher/i), 'X');
    await waitFor(() => expect(document.body.textContent).toMatch(money('24.000')));
  });

  it('holds the delivery minimum against the price the order is sold at', async () => {
    const user = userEvent.setup();
    serveCut(15_000);
    await draw();
    const button = () => screen.getAllByRole('button', { name: /Buat pesanan/, hidden: true })[0] as HTMLButtonElement;
    await waitFor(() => expect(button().disabled).toBe(true));
    await applyVoucher(user);
    await waitFor(() => expect(button().disabled).toBe(false));
  });
});

describe('checkout prices on the post-promo basket (item 5)', () => {
  it('shows the order discount and the gifts the basket earns', async () => {
    get.mockReset().mockImplementation(async (path: string) => {
      const p = String(path);
      if (p.includes('/cart')) {
        return {
          ...CART,
          promo: {
            subtotal: 8_000,
            savings: 2_000,
            lines: [],
            shippingFeeOverride: null,
            orderDiscount: 1_000,
            gifts: [{ productId: 'g1', productName: 'Botol 600ml', quantity: 2 }],
          },
        };
      }
      if (p.includes('/addresses')) return SAVED.slice(0, 1);
      if (p.includes('/depots/nearby')) return [depotRow('d-1', 'Depot Satu', 5_000)];
      if (p.includes('delivery-options')) return { expressEnabled: false, expressFee: 0, slots: [] };
      if (p.includes('/loyalty/')) return { tier: 'REGULAR', discountRate: 0, pointsBalance: 0 };
      return [];
    });
    render(
      <LocaleProvider>
        <ToastProvider>
          <CheckoutPage />
        </ToastProvider>
      </LocaleProvider>,
    );
    expect((await screen.findAllByText('Diskon belanja')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Gratis 2× Botol 600ml').length).toBeGreaterThan(0);
  });
});
