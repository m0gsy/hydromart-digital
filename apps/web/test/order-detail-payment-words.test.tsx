// @vitest-environment jsdom
/**
 * The customer's order screen printed the payment as the codes the payment service stores:
 * "Pembayaran · CASH" with a "PENDING" badge. The method and the status are words now, through
 * the same dictionaries the staff screens read — and a method this build does not know is shown
 * as it came, never as a blank or a dictionary key.
 */
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, getCached, post } = vi.hoisted(() => ({
  get: vi.fn(),
  getCached: vi.fn(),
  post: vi.fn(),
}));

vi.mock('@/lib/api', () => ({ api: { get, getCached, post }, ApiError: class extends Error {} }));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'c-1' }, ready: true }),
}));
vi.mock('@/lib/cart-context', () => ({
  useCart: () => ({ bump: vi.fn(), apply: vi.fn(), count: 0 }),
}));
vi.mock('@/components/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/lib/use-query-param', () => ({ useQueryParam: () => 'o-1' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/orders/detail',
  useSearchParams: () => new URLSearchParams('id=o-1'),
}));

import OrderDetailPage from '@/app/orders/detail/page';
import { ToastProvider } from '@/components/toast';
import { LocaleProvider } from '@/lib/locale-context';

const ORDER = {
  id: 'o-1',
  orderNumber: 'HM-0001',
  status: 'CREATED',
  depotId: 'd-1',
  recipientName: 'Wahyu',
  phone: '081234567890',
  addressLine: 'Jl. Mawar 1',
  subtotal: 20000,
  deliveryFee: 5000,
  discount: 0,
  total: 25000,
  items: [
    { productId: 'p-1', productName: 'Galon 19L', quantity: 1, unitPrice: 20000, lineTotal: 20000 },
  ],
  history: [{ status: 'CREATED', createdAt: '2026-08-20T03:00:00.000Z' }],
  reviewed: false,
  createdAt: '2026-08-20T03:00:00.000Z',
};

const payment = (method: string, status: string) => ({
  id: 'pay-1',
  orderId: 'o-1',
  method,
  status,
  amount: 25000,
  createdAt: '2026-08-20T03:00:00.000Z',
});

function serve(row: ReturnType<typeof payment>) {
  get.mockReset().mockImplementation((path: string) => {
    const p = String(path);
    if (p.includes('/orders/o-1')) return Promise.resolve(ORDER);
    if (p.includes('/contact')) return Promise.resolve({ name: 'Depot', contactPhone: null });
    if (p.includes('/payment-info')) return Promise.resolve(null);
    if (p.includes('/payments')) return Promise.resolve({ items: [row], total: 1 });
    return Promise.resolve(null);
  });
}

const show = () =>
  render(
    <LocaleProvider>
      <ToastProvider>
        <OrderDetailPage />
      </ToastProvider>
    </LocaleProvider>,
  );

beforeEach(() => {
  getCached.mockReset().mockResolvedValue(null);
  post.mockReset();
});
afterEach(() => vi.clearAllMocks());

describe('order screen: the payment in words', () => {
  it('says cash and "awaiting payment", not CASH and PENDING', async () => {
    serve(payment('CASH', 'PENDING'));
    show();
    await waitFor(() => expect(screen.getByText('Pembayaran · Tunai')).toBeTruthy());
    expect(screen.getAllByText('Menunggu pembayaran').length).toBeGreaterThan(0);
    expect(screen.queryByText(/CASH|PENDING/)).toBeNull();
  });

  it('says a bank transfer that was settled as "Transfer bank" and "Lunas"', async () => {
    serve(payment('TRANSFER', 'PAID'));
    show();
    await waitFor(() => expect(screen.getByText('Pembayaran · Transfer bank')).toBeTruthy());
    expect(screen.getAllByText('Lunas').length).toBeGreaterThan(0);
    expect(screen.queryByText(/TRANSFER|PAID/)).toBeNull();
  });

  it('shows a method this build does not know as it came', async () => {
    serve(payment('OVO', 'PAID'));
    show();
    await waitFor(() => expect(screen.getByText('Pembayaran · OVO')).toBeTruthy());
  });
});
