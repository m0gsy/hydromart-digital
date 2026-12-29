// @vitest-environment jsdom
/**
 * W1 W6 W8 W9 W10 W11: the till assumes nothing about how the goods leave or how the buyer pays,
 * asks for the empties on a pick-up with galon, keeps an unpaid sale across a reload, and does
 * not offer a void the server will refuse.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { chooseTerms } from './helpers/till';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post, patch } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/walk-in',
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({
    customer: { id: 's1', role: 'KEPALA_DEPOT', assignedDepotId: 'depot-1' },
    ready: true,
  }),
}));
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, api: { ...actual.api, get, getCached: get, post, patch } };
});
vi.mock('@/lib/receipt', () => ({ printReceipt: () => true }));
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({
    scopedId: 'depot-1',
    ready: true,
    error: null,
    reload: vi.fn(),
    depots: [{ id: 'depot-1', name: 'Depot Cibubur', city: 'Bandung', code: 'CBB' }],
  }),
}));
vi.mock('@/lib/roles', async () => {
  const actual = await vi.importActual<typeof import('@/lib/roles')>('@/lib/roles');
  return { ...actual, canRecordWalkInSale: () => true };
});

import { ToastProvider } from '@/components/toast';
import { LocaleProvider } from '@/lib/locale-context';
import WalkInPage from '@/app/dashboard/walk-in/page';

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <LocaleProvider>
    <ToastProvider>{children}</ToastProvider>
  </LocaleProvider>
);

const PRODUCT = {
  id: 'p-air',
  name: 'Air Galon 19L',
  basePrice: 20000,
  unit: 'Galon',
  isGallon: true,
  imageUrl: null,
  categoryId: null,
};

let quoteTotal = 20000;
let quoteExtra: Record<string, unknown> = {};
let depotPrices: Array<Record<string, unknown>> = [];
let quoteFails = false;
let recent: Array<Record<string, unknown>> = [];
let paymentCalls: string[] = [];
let saleBodies: Array<Record<string, unknown>> = [];
let confirmFails = false;
let orderStatus = 'COMPLETED';
let payments: Array<{ status: string }> = [];

const ORDER = (total: number) => ({
  id: 'o-1',
  orderNumber: 'WI-001',
  total,
  customerId: 'c-1',
  status: 'COMPLETED',
  createdAt: '2026-12-03T09:00:00.000Z',
  items: [{ productId: 'p-air', unitPrice: 20000, quantity: 1 }],
  cashierId: 's1',
});

beforeEach(() => {
  localStorage.clear();
  quoteTotal = 20000;
  quoteExtra = {};
  depotPrices = [];
  quoteFails = false;
  recent = [];
  paymentCalls = [];
  saleBodies = [];
  confirmFails = false;
  orderStatus = 'COMPLETED';
  payments = [];
  post.mockReset().mockImplementation(async (path: string, body: Record<string, unknown>) => {
    const p = String(path);
    if (p.includes('/walk-in/quote')) {
      if (quoteFails) throw new Error('down');
      return {
        subtotalIdr: 20000,
        discountIdr: 0,
        totalIdr: quoteTotal,
        agen: false,
        catalogFallback: null,
        ...quoteExtra,
      };
    }
    if (p.endsWith('/orders/walk-in')) {
      saleBodies.push(body);
      return ORDER(quoteTotal);
    }
    if (p.includes('/payments')) {
      paymentCalls.push(p);
      if (p.endsWith('/confirm') && confirmFails) throw new Error('down');
      return { id: 'pay-1' };
    }
    return {};
  });
  patch.mockReset().mockResolvedValue({});
  get.mockReset().mockImplementation(async (path: string) => {
    const p = String(path);
    if (p.includes('shift')) {
      return {
        id: 'shift-1',
        depotId: 'depot-1',
        cashierName: 'Kasir Satu',
        openingFloat: 200000,
        openedAt: '2026-12-03T08:00:00.000Z',
        status: 'OPEN',
      };
    }
    if (p.includes('/inventory/prices')) return depotPrices;
    if (p.includes('/inventory')) {
      return [
        { id: 'i1', productId: 'p-air', quantity: 12, reserved: 0, available: 12, minimum: 0 },
      ];
    }
    if (p.includes('/orders/manage'))
      return { items: recent, total: recent.length, page: 1, limit: 8 };
    if (p.includes('/for-order/')) return { items: payments };
    if (/\/orders\/api\/v1\/orders\/o-1$/.test(p)) return { ...ORDER(20000), status: orderStatus };
    if (p.includes('/payment-info') || p.includes('/payment')) {
      return { paymentQrisImageUrl: 'https://x/qr.png', paymentBankAccountNumber: '123' };
    }
    if (p.includes('/products/batch')) return [PRODUCT];
    if (p.includes('/products')) return { items: [PRODUCT], total: 1, page: 1, limit: 100 };
    return [];
  });
});
afterEach(() => vi.clearAllMocks());

const payButton = () => screen.getByTestId('counter-pay') as HTMLButtonElement;
async function ringOne() {
  const plus = await screen.findAllByRole('button', { name: /increase quantity/i });
  await userEvent.click(plus[0]!);
  await waitFor(() => expect(screen.getByTestId('counter-mode-pickup')).toBeTruthy());
}
const settled = () =>
  waitFor(() => expect(screen.getAllByText(/20\.000/).length).toBeGreaterThan(0));

describe('W1 · the payment method is never assumed', () => {
  it('keeps Bayar shut until Tunai, QRIS or Transfer is chosen, and forgets it after a sale', async () => {
    render(<WalkInPage />, { wrapper });
    await ringOne();
    await userEvent.click(screen.getByTestId('counter-mode-pickup'));
    await settled();
    expect(payButton().disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Tunai' }).getAttribute('aria-pressed')).toBe(
      'false',
    );

    await userEvent.click(screen.getByRole('button', { name: 'Tunai' }));
    await userEvent.type(document.getElementById('wi-empties')!, '0');
    await waitFor(() => expect(payButton().disabled).toBe(false));
    await userEvent.type(screen.getByLabelText(/uang tunai diterima/i), '20000');
    await userEvent.click(payButton());
    await waitFor(() => expect(screen.getByText(/WI-001/)).toBeTruthy());

    // The next buyer starts from nothing.
    await ringOne();
    expect(screen.getByRole('button', { name: 'Tunai' }).getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(screen.getByTestId('counter-mode-pickup').getAttribute('aria-pressed')).toBe('false');
  });
});

describe('the basket and its subtotal add up to the total', () => {
  // The depot cuts Rp2.000 today. What the server lists the goods at depends on the promo.
  const row = (label: string) => screen.getByText(label).closest('div')!.textContent;
  const basketLine = () => screen.getByText('@', { exact: false, selector: 'li span' }).closest('li')!.textContent;
  beforeEach(() => {
    depotPrices = [{ productId: 'p-air', adjustType: 'FIXED', value: -2000 }];
  });

  it('a free gallon is sold at the normal price, not at the depot price cut', async () => {
    quoteExtra = {
      subtotalIdr: 20000,
      freeItems: [{ productId: 'p-air', quantity: 1 }],
      appliedPromos: [{ ruleId: 'r1', name: 'Pelanggan Baru', effect: 'FREE', amountIdr: 20000 }],
    };
    render(<WalkInPage />, { wrapper });
    await ringOne();
    await waitFor(() => expect(row('Subtotal')).toMatch(/20\.000/));
    expect(basketLine()).toMatch(/@ .*20\.000.*20\.000/);
    expect(basketLine()).not.toMatch(/18\.000/);
  });

  it('a sale without a promo keeps the price cut', async () => {
    quoteTotal = 18000;
    quoteExtra = { subtotalIdr: 18000 };
    render(<WalkInPage />, { wrapper });
    await ringOne();
    // The bar above the products shows the server's total once the quote is in.
    await waitFor(() => expect(screen.getByText('1 item', { exact: false }).textContent).toMatch(/18\.000/));
    expect(row('Subtotal')).toMatch(/18\.000/);
    expect(basketLine()).toMatch(/@ .*18\.000.*18\.000/);
  });

  it('a promo price is taken off the subtotal once, not twice', async () => {
    quoteTotal = 17000;
    quoteExtra = {
      subtotalIdr: 17000,
      appliedPromos: [{ ruleId: 'r2', name: 'Jumat Berkah', effect: 'PRICE', amountIdr: 1000 }],
    };
    render(<WalkInPage />, { wrapper });
    await ringOne();
    await waitFor(() => expect(row('Jumat Berkah')).toMatch(/1\.000/));
    expect(row('Subtotal')).toMatch(/18\.000/);
  });
});

describe('promo could not be read', () => {
  const line = 'Promo tidak terbaca — harga tanpa promo';

  it('says so once, in a status line, and still lets Bayar through', async () => {
    quoteExtra = { promoUnavailable: true };
    render(<WalkInPage />, { wrapper });
    await ringOne();
    await chooseTerms({ method: 'Tunai' });
    await userEvent.type(screen.getByLabelText(/uang tunai diterima/i), '20000');
    expect(await screen.findByText(line)).toBeTruthy();
    await waitFor(() => expect(payButton().disabled).toBe(false));
  });

  it.each([{}, { promoUnavailable: false }])('shows nothing for %j', async (extra) => {
    quoteExtra = extra;
    render(<WalkInPage />, { wrapper });
    await ringOne();
    await settled();
    expect(screen.queryByText(line)).toBeNull();
  });

  async function ringAgain() {
    const plus = await screen.findAllByRole('button', { name: /increase quantity/i });
    await userEvent.click(plus[0]!);
  }

  it('follows the current quote: the re-priced basket without the flag clears the line', async () => {
    quoteExtra = { promoUnavailable: true };
    render(<WalkInPage />, { wrapper });
    await ringOne();
    expect(await screen.findByText(line)).toBeTruthy();
    quoteExtra = {};
    await ringAgain();
    await waitFor(() => expect(screen.queryByText(line)).toBeNull());
  });

  it('drops the line when the basket changed and its re-quote failed (stale answer)', async () => {
    quoteExtra = { promoUnavailable: true };
    render(<WalkInPage />, { wrapper });
    await ringOne();
    expect(await screen.findByText(line)).toBeTruthy();
    quoteFails = true;
    await ringAgain();
    await waitFor(() => expect(screen.queryByText(line)).toBeNull());
  });
});

describe('W6 · AMBIL DI DEPOT or ANTAR is chosen every sale', () => {
  it('shows the chosen mode beside the total and blocks Bayar until one is chosen', async () => {
    render(<WalkInPage />, { wrapper });
    await ringOne();
    await userEvent.click(screen.getByRole('button', { name: 'Tunai' }));
    await settled();
    expect(payButton().disabled).toBe(true);
    expect(screen.getByText(/Pilih AMBIL DI DEPOT atau ANTAR dulu/)).toBeTruthy();

    await userEvent.click(screen.getByTestId('counter-mode-pickup'));
    expect(screen.getByTestId('counter-mode-shown').textContent).toBe('Ambil di depot');
    await userEvent.click(screen.getByTestId('counter-mode-deliver'));
    expect(screen.getByTestId('counter-mode-shown').textContent).toBe('Antar · ongkir …');
  });
});

describe('W9 · the empties are required for a pick-up with galon', () => {
  it('refuses a blank box with the owner copy and sells once 0 is typed', async () => {
    render(<WalkInPage />, { wrapper });
    await ringOne();
    await chooseTerms({ method: 'Tunai' });
    // chooseTerms typed 0; blank it again.
    await userEvent.clear(document.getElementById('wi-empties')!);
    await userEvent.type(screen.getByLabelText(/uang tunai diterima/i), '20000');
    await waitFor(() => expect(payButton().disabled).toBe(false));
    await userEvent.click(payButton());
    expect(
      await screen.findByText('Isi jumlah galon kosong yang dibawa (0 jika tidak ada).'),
    ).toBeTruthy();
    expect(saleBodies).toHaveLength(0);

    await userEvent.type(document.getElementById('wi-empties')!, '0');
    await userEvent.click(payButton());
    await waitFor(() => expect(saleBodies).toHaveLength(1));
    expect(saleBodies[0]!.emptiesReturned).toBe(0);
  });
});

describe('W11 · a Rp0 sale has no payment step', () => {
  it('shows Lunas (gratis) and never calls the payment service', async () => {
    quoteTotal = 0;
    render(<WalkInPage />, { wrapper });
    await ringOne();
    await userEvent.click(screen.getByTestId('counter-mode-pickup'));
    await waitFor(() => expect(screen.getAllByText('Lunas (gratis)').length).toBeGreaterThan(0));
    await userEvent.type(document.getElementById('wi-empties')!, '0');
    await waitFor(() => expect(payButton().disabled).toBe(false));
    await userEvent.click(payButton());
    await waitFor(() => expect(saleBodies).toHaveLength(1));
    expect(paymentCalls).toEqual([]);
    expect(screen.queryByText(/Pembayaran belum tercatat/)).toBeNull();
  });
});

describe('W8 · an unpaid sale survives a reload', () => {
  it('restores the card from storage and clears it once settled', async () => {
    confirmFails = true;
    const first = render(<WalkInPage />, { wrapper });
    await ringOne();
    await chooseTerms();
    await userEvent.type(screen.getByLabelText(/uang tunai diterima/i), '20000');
    await waitFor(() => expect(payButton().disabled).toBe(false));
    await userEvent.click(payButton());
    expect(await screen.findByText(/Pembayaran belum tercatat/)).toBeTruthy();
    first.unmount();

    // The reload: a fresh page, same cashier and depot.
    confirmFails = false;
    render(<WalkInPage />, { wrapper });
    expect(await screen.findByText(/Pembayaran belum tercatat/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /coba lagi catat pembayaran/i }));
    await waitFor(() => expect(screen.queryByText(/Pembayaran belum tercatat/)).toBeNull());
    expect(Object.keys(localStorage).filter((k) => k.includes('unpaid'))).toEqual([]);
  });
});

describe('W10 · the void list only offers what the server will accept', () => {
  it('hides Batalkan on a sale from before the open shift, and opens the card with the cursor in it', async () => {
    recent = [
      {
        ...ORDER(20000),
        id: 'o-old',
        orderNumber: 'WI-OLD',
        createdAt: '2026-12-03T07:00:00.000Z',
      },
      {
        ...ORDER(20000),
        id: 'o-new',
        orderNumber: 'WI-NEW',
        createdAt: '2026-12-03T09:00:00.000Z',
      },
    ];
    render(<WalkInPage />, { wrapper });
    await screen.findByText('WI-NEW');
    // Once the shift bar has answered, the pre-shift sale loses its button.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Batalkan penjualan WI-OLD' })).toBeNull(),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Batalkan penjualan WI-NEW' }));
    await waitFor(() => expect(document.activeElement?.id).toBe('wi-void-reason'));
  });
});

describe('W8 · a stored unpaid entry that can no longer succeed', () => {
  const key = (scope: string) => `hm.walkin.unpaid.${scope}`;
  const entry = {
    order: { id: 'o-1', orderNumber: 'WI-001', total: 20000, customerId: 'c-1' },
    method: 'CASH',
    cashReceived: 20000,
    paymentId: null,
  };
  const seed = (scope = 'depot-1.s1') => localStorage.setItem(key(scope), JSON.stringify(entry));

  it('drops a voided sale and a sale paid elsewhere on restore', async () => {
    seed();
    orderStatus = 'VOIDED';
    const first = render(<WalkInPage />, { wrapper });
    await screen.findByText('Penjualan konter terakhir');
    await waitFor(() => expect(localStorage.getItem(key('depot-1.s1'))).toBeNull());
    expect(screen.queryByText(/Pembayaran belum tercatat/)).toBeNull();
    first.unmount();

    seed();
    orderStatus = 'COMPLETED';
    payments = [{ status: 'PAID' }];
    render(<WalkInPage />, { wrapper });
    await waitFor(() => expect(localStorage.getItem(key('depot-1.s1'))).toBeNull());
  });

  it('keeps a live entry, and the dismiss action clears it from storage', async () => {
    seed();
    render(<WalkInPage />, { wrapper });
    expect(await screen.findByText(/Pembayaran belum tercatat/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Hapus catatan' }));
    // One tap only asks: the payment is still unrecorded.
    expect(screen.getByText(/masih belum tercatat/)).toBeTruthy();
    expect(localStorage.getItem(key('depot-1.s1'))).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Ya, hapus catatan' }));
    expect(screen.queryByText(/Pembayaran belum tercatat/)).toBeNull();
    expect(localStorage.getItem(key('depot-1.s1'))).toBeNull();
  });

  it('is cleared when that sale is voided from the recent list', async () => {
    seed();
    recent = [{ ...ORDER(20000), createdAt: '2026-12-03T09:00:00.000Z' }];
    render(<WalkInPage />, { wrapper });
    expect(await screen.findByText(/Pembayaran belum tercatat/)).toBeTruthy();
    await userEvent.click(await screen.findByRole('button', { name: 'Batalkan penjualan WI-001' }));
    await userEvent.type(screen.getByLabelText(/Alasan/i), 'salah');
    await userEvent.click(screen.getByRole('button', { name: /Ya, batalkan/i }));
    await waitFor(() => expect(screen.queryByText(/Pembayaran belum tercatat/)).toBeNull());
    expect(localStorage.getItem(key('depot-1.s1'))).toBeNull();
  });

  it("does not restore another cashier's entry", async () => {
    seed('depot-1.other');
    render(<WalkInPage />, { wrapper });
    await screen.findByText('Penjualan konter terakhir');
    expect(screen.queryByText(/Pembayaran belum tercatat/)).toBeNull();
    expect(localStorage.getItem(key('depot-1.other'))).not.toBeNull();
  });
});
