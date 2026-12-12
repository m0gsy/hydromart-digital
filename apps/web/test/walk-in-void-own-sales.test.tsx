// @vitest-environment jsdom
/**
 * W4: the recent-sales list offers Batalkan only where order-service `voidCounterSale` accepts it:
 * the sale is this user's own, or the role holds `depotFinance`. A sale with no cashier on record
 * is refused to everyone else too.
 */
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, me } = vi.hoisted(() => ({
  get: vi.fn(),
  me: { id: 's1', role: 'STAFF_DEPOT', assignedDepotId: 'depot-1' },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/walk-in',
}));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ customer: me, ready: true }) }));
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, api: { ...actual.api, get, getCached: get, post: vi.fn(), patch: vi.fn() } };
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

const sale = (cashierId: string | null) => ({
  id: 'o-1',
  orderNumber: 'WI-001',
  total: 20000,
  customerId: 'c-1',
  status: 'COMPLETED',
  isWalkIn: true,
  cashierId,
  createdAt: '2026-12-03T09:00:00.000Z',
  items: [],
});

let recent: Array<Record<string, unknown>> = [];

beforeEach(() => {
  me.id = 's1';
  me.role = 'STAFF_DEPOT';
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
    if (p.includes('/orders/manage'))
      return { items: recent, total: recent.length, page: 1, limit: 8 };
    if (p.includes('/products')) return { items: [], total: 0, page: 1, limit: 100 };
    return [];
  });
});
afterEach(() => vi.clearAllMocks());

const voidBtn = () => screen.queryByRole('button', { name: 'Batalkan penjualan WI-001' });
async function show(role: string, cashierId: string | null) {
  me.role = role;
  recent = [sale(cashierId)];
  render(<WalkInPage />, { wrapper });
  await screen.findByText('WI-001');
  // let the shift bar answer so the pre-shift rule has settled
  await waitFor(() => expect(get).toHaveBeenCalledWith(expect.stringContaining('shift'), true));
  await new Promise((r) => setTimeout(r, 50));
}

describe('W4 · Batalkan follows the server rule', () => {
  it('keeps an open delivery on the list after 8 newer sales, so it can still be cancelled', async () => {
    me.role = 'KEPALA_DEPOT';
    const newer = Array.from({ length: 8 }, (_, i) => ({
      ...sale('s1'),
      id: `n-${i}`,
      orderNumber: `WI-1${i}`,
    }));
    recent = [...newer, { ...sale('s1'), status: 'PREPARING' }];
    render(<WalkInPage />, { wrapper });
    expect(await screen.findByText('WI-001')).toBeTruthy();
  });

  it.each(['STAFF_DEPOT', 'KEPALA_DEPOT'])(
    "%s sees no button on another cashier's sale",
    async (role) => {
      await show(role, 's2');
      expect(voidBtn()).toBeNull();
    },
  );
  it("shows it on the user's own sale", async () => {
    await show('STAFF_DEPOT', 's1');
    expect(voidBtn()).not.toBeNull();
  });
  it.each(['MANAGER', 'FINANCE'])("%s sees it on another cashier's sale", async (role) => {
    await show(role, 's2');
    expect(voidBtn()).not.toBeNull();
  });
  it('hides it on a sale with no cashier on record for a staff user', async () => {
    await show('STAFF_DEPOT', null);
    expect(voidBtn()).toBeNull();
  });
});
