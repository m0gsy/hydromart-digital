// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * Flow 8c-1 (owner decision 2026-11-19: "total satu hari penuh"). The reconciliation read the
 * twenty newest orders and summed THOSE as if they were the day: on a busy day the COD card
 * was short by every order past the twentieth. It now reads every order placed in the chosen
 * WIB day (walked by cursor), totals all of them, and draws the rows twenty at a time.
 */

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post },
  ApiError: class ApiError extends Error {},
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u-1', role: 'MANAGER' } }),
}));
vi.mock('@/components/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/dashboard/payment-recon',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({
    scopedId: 'depot-a',
    selectedId: 'depot-a',
    selected: { id: 'depot-a', name: 'Depot A', code: 'DPT-A' },
    depots: [{ id: 'depot-a', name: 'Depot A', code: 'DPT-A' }],
    ready: true,
    error: null,
    reload: vi.fn(),
    setSelected: vi.fn(),
  }),
}));

import { LocaleProvider } from '@/lib/locale-context';
import PaymentReconPage from '@/app/dashboard/payment-recon/page';

const order = (n: number) => ({
  id: `o-${n}`,
  orderNumber: `HM-20261119-${String(n).padStart(6, '0')}`,
  recipientName: `Pembeli ${n}`,
  total: 1000,
  customerId: 'c-1',
  depotId: 'depot-a',
  status: 'COMPLETED',
});

/** 150 orders over two cursor pages (100 + 50), every one paid in cash. */
function serveDay() {
  const all = Array.from({ length: 150 }, (_, i) => order(i + 1));
  get.mockImplementation(async (url: string) => {
    const q = new URL(url, 'http://x').searchParams;
    return q.get('cursor') === 'c-100'
      ? { items: all.slice(100), total: 150, page: 1, limit: 100, nextCursor: null }
      : { items: all.slice(0, 100), total: 150, page: 1, limit: 100, nextCursor: 'c-100' };
  });
  post.mockImplementation(async (_url: string, body: { orderIds: string[] }) =>
    body.orderIds.map((orderId) => ({ id: `p-${orderId}`, orderId, method: 'CASH', status: 'PAID', amount: 1000 })),
  );
}

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  window.history.replaceState(null, '', '/dashboard/payment-recon');
});
afterEach(() => vi.useRealTimers());

const view = () =>
  render(
    <LocaleProvider>
      <PaymentReconPage />
    </LocaleProvider>,
  );

describe('payment reconciliation covers the whole day', () => {
  it('totals every order of the day, not the rows drawn', async () => {
    serveDay();
    view();

    await screen.findByText(/HM-20261119-000001/);
    // 150 × Rp 1.000 in the COD card although only twenty rows are on screen.
    expect(screen.getByText(/150\.000/)).toBeTruthy();
    expect(screen.queryByText(/HM-20261119-000021/)).toBeNull();
    // Payments asked in chunks the server takes (100 ids at most), one chunk per call.
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls.map((c) => (c[1] as { orderIds: string[] }).orderIds.length)).toEqual([100, 50]);

    fireEvent.click(screen.getByRole('button', { name: /Muat lebih banyak|Load more/i }));
    expect(await screen.findByText(/HM-20261119-000021/)).toBeTruthy();
  });

  it('does not count a cancelled or voided order as unsettled', async () => {
    get.mockResolvedValue({
      items: [
        { ...order(1), status: 'CANCELLED' },
        { ...order(2), status: 'VOIDED' },
        order(3),
      ],
      total: 3,
      page: 1,
      limit: 100,
      nextCursor: null,
    });
    // Only o-3 has a payment row, and it is still pending.
    post.mockResolvedValue([{ id: 'p-3', orderId: 'o-3', method: 'CASH', status: 'PENDING', amount: 1000 }]);
    view();

    await screen.findByText(/HM-20261119-000001/);
    expect(screen.getByText(/1 belum lunas/)).toBeTruthy();
    expect(screen.getAllByText('Dibatalkan')).toHaveLength(2);
  });

  it('still counts a cancelled order whose payment waits on a receipt for staff', async () => {
    get.mockResolvedValue({
      items: [{ ...order(1), status: 'CANCELLED' }, order(2)],
      total: 2,
      page: 1,
      limit: 100,
      nextCursor: null,
    });
    // PAY-1 / HD-4: the cancellation left o-1's payment PENDING because it holds a receipt.
    post.mockResolvedValue([
      { id: 'p-1', orderId: 'o-1', method: 'QRIS', status: 'PENDING', amount: 1000 },
      { id: 'p-2', orderId: 'o-2', method: 'CASH', status: 'PAID', amount: 1000 },
    ]);
    view();

    await screen.findByText(/HM-20261119-000001/);
    expect(screen.getByText(/1 belum lunas/)).toBeTruthy();
    expect(screen.queryByText('Dibatalkan')).toBeNull();
  });

  it('a half-typed year neither crashes the screen nor reads a day', async () => {
    serveDay();
    view();
    await screen.findByText(/HM-20261119-000001/);
    get.mockClear();
    // Typing 2025 into the year passes through these; before 1924 the zone has no clean offset.
    for (const partial of ['0002-11-18', '0020-11-18', '0202-11-18', '2999-01-01']) {
      fireEvent.change(screen.getByLabelText(/Tanggal|Date/), { target: { value: partial } });
    }
    expect(get).not.toHaveBeenCalled();
    expect(screen.getByText(/HM-20261119-000001/)).toBeTruthy();
  });

  it("asks for the chosen WIB day's window and reads it again on another date", async () => {
    serveDay();
    view();
    await screen.findByText(/HM-20261119-000001/);

    const first = new URL(get.mock.calls[0]![0] as string, 'http://x').searchParams;
    expect(first.get('depotId')).toBe('depot-a');
    // A WIB day runs 17:00Z to 17:00Z.
    expect(first.get('from')).toMatch(/T17:00:00\.000Z$/);
    expect(first.get('to')).toMatch(/T17:00:00\.000Z$/);
    expect(Date.parse(first.get('to')!) - Date.parse(first.get('from')!)).toBe(24 * 3_600_000);
    // The second page is the cursor's, not page 2.
    expect(new URL(get.mock.calls[1]![0] as string, 'http://x').searchParams.get('cursor')).toBe('c-100');

    get.mockClear();
    fireEvent.change(screen.getByLabelText(/Tanggal|Date/), { target: { value: '2026-11-18' } });
    await waitFor(() => expect(get).toHaveBeenCalled());
    const again = new URL(get.mock.calls[0]![0] as string, 'http://x').searchParams;
    expect(again.get('from')).toBe('2026-11-17T17:00:00.000Z');
    expect(again.get('to')).toBe('2026-11-18T17:00:00.000Z');
  });
});

/*
 * Owner request 2026-12-29: tell QRIS, COD and transfer payments apart in the list. The chips
 * narrow the rows only; the cards and the unsettled count keep covering the whole day.
 */
describe('payment reconciliation filters the list by payment method', () => {
  const chip = (name: RegExp) => screen.getByRole('button', { name });
  const names = () => screen.queryAllByText(/^HM-20261119-/).map((el) => el.textContent!.slice(-1));

  /** 1 COD paid, 2 QRIS paid, 3 transfer pending, 4 without any payment. */
  const serveMixed = () => {
    get.mockResolvedValue({ items: [1, 2, 3, 4].map(order), total: 4, page: 1, limit: 100, nextCursor: null });
    post.mockResolvedValue([
      { id: 'p-1', orderId: 'o-1', method: 'CASH', status: 'PAID', amount: 1000 },
      { id: 'p-2', orderId: 'o-2', method: 'QRIS', status: 'PAID', amount: 1000 },
      { id: 'p-3', orderId: 'o-3', method: 'TRANSFER', status: 'PENDING', amount: 1000 },
    ]);
  };

  it('starts on every method, with the number of orders on each', async () => {
    serveMixed();
    view();
    await screen.findByText(/HM-20261119-000001/);
    expect(chip(/^Semua · 4$/).getAttribute('aria-pressed')).toBe('true');
    expect(chip(/^COD · 1$/).getAttribute('aria-pressed')).toBe('false');
    expect(chip(/^QRIS · 1$/)).toBeTruthy();
    expect(chip(/^Transfer · 1$/)).toBeTruthy();
    expect(chip(/^Belum ada metode · 1$/)).toBeTruthy();
    // Nobody paid with these today, so they take no room.
    expect(screen.queryByRole('button', { name: /E-wallet|Virtual account/ })).toBeNull();
    expect(names()).toEqual(['1', '2', '3', '4']);
  });

  it.each([
    [/^COD/, '1'],
    [/^QRIS/, '2'],
    [/^Transfer/, '3'],
    [/^Belum ada metode/, '4'],
  ])('%s shows only its own orders, and the day keeps its totals', async (name, id) => {
    serveMixed();
    view();
    await screen.findByText(/HM-20261119-000001/);
    fireEvent.click(chip(name));
    expect(names()).toEqual([id]);
    expect(chip(name).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/2 belum lunas/)).toBeTruthy();
    fireEvent.click(chip(/^Semua/));
    expect(names()).toEqual(['1', '2', '3', '4']);
  });

  it('never cuts the order number or the buyer short, however narrow the phone', async () => {
    serveMixed();
    view();
    const ref = await screen.findByText('HM-20261119-000001 · Pembeli 1');
    expect(ref.className).not.toMatch(/truncate|line-clamp|text-ellipsis/);
  });

  it('counts and pages the filtered rows, twenty at a time', async () => {
    serveDay();
    view();
    await screen.findByText(/HM-20261119-000001/);
    fireEvent.click(screen.getByRole('button', { name: /Muat lebih banyak|Load more/i }));
    expect(screen.getAllByText(/^HM-20261119-/)).toHaveLength(40);
    // Another method starts at twenty again.
    fireEvent.click(chip(/^COD · 150$/));
    expect(screen.getAllByText(/^HM-20261119-/)).toHaveLength(20);
    fireEvent.click(chip(/^QRIS · 0$/));
    expect(screen.queryByText(/^HM-20261119-/)).toBeNull();
    expect(screen.getByText('Tidak ada transaksi dengan metode ini pada tanggal itu.')).toBeTruthy();
  });

  it('keeps the chosen method when the date changes', async () => {
    serveMixed();
    view();
    await screen.findByText(/HM-20261119-000001/);
    fireEvent.click(chip(/^QRIS/));
    get.mockClear();
    fireEvent.change(screen.getByLabelText(/Tanggal|Date/), { target: { value: '2026-11-18' } });
    await waitFor(() => expect(get).toHaveBeenCalled());
    await waitFor(() => expect(names()).toEqual(['2']));
    expect(chip(/^QRIS/).getAttribute('aria-pressed')).toBe('true');
  });
});

/*
 * The cash book links here with the day it shows (`?day=`), so "Masuk" opens on the orders of
 * that day and not on today's.
 */
describe('payment reconciliation opens on the day a link names', () => {
  const windowOf = (call: unknown[]) => {
    const q = new URL(call[0] as string, 'http://x').searchParams;
    return [q.get('from'), q.get('to')];
  };

  it('reads the linked day, not today', async () => {
    window.history.replaceState(null, '', '/dashboard/payment-recon?day=2026-11-18');
    serveDay();
    view();
    await screen.findByText(/HM-20261119-000001/);
    expect(windowOf(get.mock.calls[0]!)).toEqual(['2026-11-17T17:00:00.000Z', '2026-11-18T17:00:00.000Z']);
    expect((screen.getByLabelText(/Tanggal|Date/) as HTMLInputElement).value).toBe('2026-11-18');
  });

  // On a move inside the app the address is updated after this screen's first render.
  it('follows the linked day when the address catches up a moment later', async () => {
    serveDay();
    view();
    await screen.findByText(/HM-20261119-000001/);
    get.mockClear();
    act(() => {
      window.history.replaceState(null, '', '/dashboard/payment-recon?day=2026-11-18');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(windowOf(get.mock.calls[0]!)).toEqual(['2026-11-17T17:00:00.000Z', '2026-11-18T17:00:00.000Z']);
  });

  it('ignores a day that is not one, and stays on today', async () => {
    window.history.replaceState(null, '', '/dashboard/payment-recon?day=besok');
    serveDay();
    view();
    await screen.findByText(/HM-20261119-000001/);
    const [from, to] = windowOf(get.mock.calls[0]!);
    expect(Date.parse(to!)).toBeGreaterThan(Date.now());
    expect(Date.parse(from!)).toBeLessThanOrEqual(Date.now());
  });
});
