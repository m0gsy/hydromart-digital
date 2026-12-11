// @vitest-environment jsdom
/*
 * "Ambil sendiri" as the customer reads it once the order is placed: no courier card, no address,
 * no slot, no tracking link — a depot to collect from, a number to say at the counter, and a clock
 * for how long it is held.
 */
import { render, screen } from '@testing-library/react';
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
// `placed=1` is how checkout hands the customer to this screen; every other key is the order id.
const { placedFlag } = vi.hoisted(() => ({ placedFlag: { on: false } }));
vi.mock('@/lib/use-query-param', () => ({
  useQueryParam: (key: string) => (key === 'placed' ? (placedFlag.on ? '1' : null) : 'o-1'),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/orders/detail',
  useSearchParams: () => new URLSearchParams('id=o-1'),
}));

import { LocaleProvider } from '@/lib/locale-context';
import { ToastProvider } from '@/components/toast';
import { OrderTimeline, PickupProgress, StatusBadge } from '@/components/order-views';
import OrderDetailPage from '@/app/orders/detail/page';

const ALWAYS_OPEN = Object.fromEntries(
  ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { open: '00:00', close: '24:00' }]),
);

const order = (status: string, over: Record<string, unknown> = {}) => ({
  id: 'o-1',
  orderNumber: 'HM-0001',
  trackingToken: 'tok-1',
  status,
  depotId: 'd-1',
  isPickup: true,
  isWalkIn: false,
  recipientName: 'Budi',
  phone: '081234567890',
  addressLine: 'Ambil langsung di depot',
  city: '-',
  subtotal: 20000,
  deliveryFee: 0,
  discount: 0,
  total: 20000,
  items: [
    { id: 'i-1', productId: 'p-1', productName: 'Galon 19L', quantity: 1, unit: 'Galon', unitPrice: 20000, lineTotal: 20000 },
  ],
  history: [{ status: 'CREATED', changedBy: null, note: null, createdAt: '2026-12-11T03:00:00.000Z' }],
  reviewed: false,
  driverName: null,
  driverPhone: null,
  estimatedArrivalAt: null,
  statusChangedAt: '2026-12-11T04:00:00.000Z',
  createdAt: '2026-12-11T03:00:00.000Z',
  updatedAt: '2026-12-11T04:00:00.000Z',
  ...over,
});

function serve(status: string, over: Record<string, unknown> = {}, payments: unknown[] = []) {
  get.mockReset().mockImplementation((path: string) => {
    const p = String(path);
    if (p.includes('/orders/api/v1/orders/o-1')) return Promise.resolve(order(status, over));
    if (p.includes('/contact')) return Promise.resolve({ name: 'Depot Kemang', contactPhone: '081298765432' });
    if (p.includes('/payment-info')) return Promise.resolve(null);
    if (p.includes('delivery-options')) {
      return Promise.resolve({ slots: [], expressEnabled: false, expressFee: 0, pickupHoldHours: 24 });
    }
    if (p.includes('/payments')) return Promise.resolve({ items: payments, total: payments.length });
    if (p.includes('/depots/api/v1/depots/d-1')) {
      return Promise.resolve({
        id: 'd-1',
        name: 'Depot Kemang',
        address: 'Jl. Kemang Raya 9',
        city: 'Jakarta',
        lat: -6.26,
        lng: 106.81,
        operatingHours: ALWAYS_OPEN,
        holidays: [],
      });
    }
    return Promise.resolve(null);
  });
}

const renderPage = () =>
  render(
    <LocaleProvider>
      <ToastProvider>
        <OrderDetailPage />
      </ToastProvider>
    </LocaleProvider>,
  );

beforeEach(() => {
  placedFlag.on = false;
  getCached.mockReset().mockResolvedValue({ CASH: true, TRANSFER: true, QRIS: true, EWALLET: false, VA: false });
  post.mockReset();
});
afterEach(() => vi.clearAllMocks());

describe('PickupProgress', () => {
  it.each([
    ['CREATED', /Depot sedang memeriksa pesananmu/],
    ['CONFIRMED', /Pesananmu siap diambil di depot/],
    ['COMPLETED', /Pesanan sudah kamu ambil/],
  ])('says in words where a %s pick-up stands', (status, words) => {
    render(
      <LocaleProvider>
        <PickupProgress status={status as never} />
      </LocaleProvider>,
    );
    expect(screen.getByText(words)).toBeInTheDocument();
    // Three steps, none of them a courier's.
    expect(screen.getByText('Dipesan')).toBeInTheDocument();
    expect(screen.getAllByText('Siap diambil').length).toBeGreaterThan(0);
    expect(screen.getByText('Sudah diambil')).toBeInTheDocument();
    expect(screen.queryByText(/Diantar|Dalam perjalanan/)).toBeNull();
  });

  it('keeps the one red band for a cancelled pick-up', () => {
    render(
      <LocaleProvider>
        <PickupProgress status="CANCELLED" />
      </LocaleProvider>,
    );
    expect(screen.queryByText('Sudah diambil')).toBeNull();
  });
});

describe('StatusBadge', () => {
  it('uses the pick-up words only for a pick-up', () => {
    render(
      <LocaleProvider>
        <StatusBadge status="CONFIRMED" isPickup />
        <StatusBadge status="CONFIRMED" />
      </LocaleProvider>,
    );
    expect(screen.getByText('Siap diambil')).toBeInTheDocument();
    expect(screen.getByText('Dikonfirmasi')).toBeInTheDocument();
  });
});

describe('the order screen for a pick-up', () => {
  it('shows the depot to collect from, the number to say, and how long it is held', async () => {
    serve('CONFIRMED');
    renderPage();

    expect(await screen.findByText('Ambil di')).toBeInTheDocument();
    expect(await screen.findByText('Jl. Kemang Raya 9')).toBeInTheDocument();
    expect(screen.getByText(/Sebutkan nomor pesanan HM-0001 di kasir/)).toBeInTheDocument();
    expect(await screen.findByText(/Ambil sebelum/)).toBeInTheDocument();
    expect(screen.getByText(/Buka di peta/)).toBeInTheDocument();
    expect(await screen.findByText(/Hubungi depot/)).toBeInTheDocument();
  });

  it('says it is paid at the counter while no payment exists', async () => {
    serve('CONFIRMED');
    renderPage();
    expect(await screen.findByText(/Kamu membayar di kasir saat mengambil/)).toBeInTheDocument();
  });

  it('has no courier, no ETA, no delivery fee, no address change, no reschedule, no tracking link', async () => {
    serve('CREATED');
    renderPage();
    await screen.findByText('Ambil di');

    expect(screen.queryByText(/Perkiraan tiba|Estimasi/i)).toBeNull();
    expect(screen.queryByText(/Ongkir/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /ubah alamat|change address/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Jadwalkan ulang|reschedule/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /bagikan|share/i })).toBeNull();
  });

  it('still lets the customer cancel while the depot has not handed it over', async () => {
    serve('CONFIRMED');
    renderPage();
    expect(await screen.findByRole('button', { name: /batalkan pesanan|cancel order/i })).toBeInTheDocument();
  });

  it('offers paying ahead by transfer or QRIS but never cash through the app', async () => {
    serve('CREATED');
    renderPage();
    await screen.findByText('Ambil di');

    expect((await screen.findAllByText(/Transfer/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/QRIS/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Tunai/)).toBeNull();
  });

  it('does not nag a pick-up for payment from the sticky bar', async () => {
    serve('CREATED');
    renderPage();
    await screen.findByText('Ambil di');
    // The bar offers "pesan lagi", the way every settled order does, not "bayar sekarang".
    expect(screen.queryAllByRole('button', { name: /^Bayar sekarang$/ }).length).toBe(1);
  });

  it('reads a delivery exactly as before', async () => {
    serve('CONFIRMED', { isPickup: false, addressLine: 'Jl. Mawar 1', city: 'Jakarta', deliveryFee: 5000, total: 25000 });
    renderPage();
    expect(await screen.findByText('Alamat pengiriman')).toBeInTheDocument();
    expect(screen.queryByText('Ambil di')).toBeNull();
    expect(screen.getByText('Dikonfirmasi')).toBeInTheDocument();
  });
});

describe('right after checkout', () => {
  it('tells a pick-up customer what happens next, with no delivery estimate', async () => {
    placedFlag.on = true;
    serve('CREATED');
    renderPage();
    expect(await screen.findByText(/Pesananmu sudah masuk ke depot/)).toBeInTheDocument();
    expect(screen.getByText(/dibatalkan otomatis/)).toBeInTheDocument();
    expect(screen.queryByText(/Estimasi tiba/)).toBeNull();
  });

  it('still shows a delivery its estimate', async () => {
    placedFlag.on = true;
    serve('CREATED', { isPickup: false, addressLine: 'Jl. Mawar 1', city: 'Jakarta' });
    renderPage();
    expect(await screen.findByText(/Estimasi tiba/)).toBeInTheDocument();
  });
});

describe('how long it is held', () => {
  it('counts the hold from the moment the depot accepted it', async () => {
    serve('CONFIRMED', { statusChangedAt: '2026-12-11T04:00:00.000Z' });
    renderPage();
    // 24 hours after 04:00 UTC on the 11th is the 12th.
    expect(await screen.findByText(/Ambil sebelum .*12/)).toBeInTheDocument();
  });

  it('says how long it will be held while the depot has not accepted it yet', async () => {
    serve('CREATED');
    renderPage();
    expect(await screen.findByText(/ditahan 24 jam sejak depot menerimanya/)).toBeInTheDocument();
  });
});

describe('the timeline', () => {
  const history = [
    { status: 'CREATED', changedBy: null, note: null, createdAt: '2026-12-11T03:00:00.000Z' },
    { status: 'CONFIRMED', changedBy: 'staff', note: null, createdAt: '2026-12-11T03:10:00.000Z' },
  ] as never;

  it('uses the pick-up words for a pick-up and the ordinary ones for a delivery', () => {
    const { unmount } = render(
      <LocaleProvider>
        <OrderTimeline history={history} isPickup />
      </LocaleProvider>,
    );
    expect(screen.getByText('Siap diambil')).toBeInTheDocument();
    unmount();
    render(
      <LocaleProvider>
        <OrderTimeline history={history} />
      </LocaleProvider>,
    );
    expect(screen.getByText('Dikonfirmasi')).toBeInTheDocument();
  });
});

describe('paying a delivery when cash on delivery is switched off', () => {
  it('pays by the first method on offer, not by a cash the server would refuse', async () => {
    getCached.mockReset().mockResolvedValue({ CASH: false, TRANSFER: true, QRIS: true, EWALLET: false, VA: false });
    serve('CREATED', { isPickup: false, addressLine: 'Jl. Mawar 1', city: 'Jakarta', deliveryFee: 5000, total: 25000 });
    post.mockResolvedValue({});
    renderPage();
    await screen.findByText('Alamat pengiriman');
    const pay = (await screen.findAllByRole('button', { name: /^Bayar sekarang$/ }))[0]!;
    pay.click();
    await vi.waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]![1]).toMatchObject({ orderId: 'o-1', method: 'TRANSFER' });
  });
});
