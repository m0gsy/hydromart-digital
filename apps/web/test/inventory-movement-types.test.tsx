// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A depot that ever transferred stock to another one could not open its movement ledger.
 *
 * depot-service writes TRANSFER_OUT and TRANSFER_IN (the two halves of a stock transfer), but the
 * console only knew four movement types: `MOVE_TONE[m.type].bg` read a property of undefined while
 * the ledger drew, and the whole page went blank for exactly the depots that use transfers. A type
 * the console does not know at all must not do that either, so it falls back to a neutral tone and
 * reads as itself.
 */
const { get } = vi.hoisted(() => ({ get: vi.fn() }));

const DEPOTS = [{ id: 'd-1', code: 'JKT-01', name: 'Jakarta Pusat' }];

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post: vi.fn(), patch: vi.fn(), del: vi.fn() },
  ApiError: class extends Error {},
}));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/lib/locale-context', () => ({
  useT: () => ({ t: (k: string) => k, locale: 'id' }),
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u1', role: 'KEPALA_DEPOT' }, ready: true }),
}));
vi.mock('@/components/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({
    depots: DEPOTS,
    selected: DEPOTS[0],
    scopedId: 'd-1',
    ready: true,
    error: null,
    reload: vi.fn(),
  }),
}));

import InventoryPage from '@/app/dashboard/inventory/page';

const LINE = {
  id: 'line-1',
  depotId: 'd-1',
  itemType: 'PRODUK',
  productId: 'p-1',
  label: 'Galon 19L',
  unit: 'galon',
  quantity: 20,
  reserved: 2,
  available: 18,
  lowStock: false,
  minimumStock: 5,
  sellPrice: null,
  hidden: false,
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z',
};

const move = (id: string, type: string, delta: number) => ({
  id,
  itemId: 'line-1',
  itemLabel: `Galon ${id}`,
  itemType: 'PRODUK',
  type,
  delta,
  quantityBefore: 20,
  quantityAfter: 20 + delta,
  reason: null,
  actorId: 'u1',
  orderId: null,
  createdAt: '2026-12-20T03:00:00.000Z',
});

function serve(types: string[]) {
  const rows = types.map((type, i) => move(`m${i}`, type, type === 'TRANSFER_OUT' ? -6 : 6));
  get.mockReset().mockImplementation((raw: unknown) => {
    const path = String(raw ?? '');
    // The depot-wide ledger; the per-line one is `/inventory/<id>/movements`.
    if (path.includes('/inventory/movements')) {
      return Promise.resolve({ items: rows, total: rows.length, page: 1, limit: 50 });
    }
    if (path.includes('/inventory')) return Promise.resolve([LINE]);
    return Promise.resolve([]);
  });
}

async function openLedger() {
  render(<InventoryPage />);
  await waitFor(() => expect(screen.getByText('opsFix.view.movements')).toBeTruthy());
  await userEvent.click(screen.getByRole('button', { name: 'opsFix.view.movements' }));
}

beforeEach(() => get.mockReset());

describe('the depot movement ledger', () => {
  it('draws a depot that has transferred stock instead of going blank', async () => {
    serve(['RECEIPT', 'TRANSFER_OUT', 'TRANSFER_IN']);
    await openLedger();

    // One row per movement, each with its own word (the `t` stub answers the key): all three at once.
    await waitFor(() => expect(screen.getByText('Galon m1')).toBeTruthy());
    expect(screen.getByText(/^opsFix\.movementType\.RECEIPT · /)).toBeTruthy();
    expect(screen.getByText(/^opsFix\.movementType\.TRANSFER_OUT · /)).toBeTruthy();
    expect(screen.getByText(/^opsFix\.movementType\.TRANSFER_IN · /)).toBeTruthy();
    // The sign of the move is the number, not the word: out of this depot, into this depot.
    expect(screen.getByText('-6')).toBeTruthy();
    expect(screen.getAllByText('+6')).toHaveLength(2);
  });

  it('offers the two transfer types as filters, like every other type', async () => {
    serve(['RECEIPT']);
    await openLedger();

    await waitFor(() => expect(screen.getByText('Galon m0')).toBeTruthy());
    for (const type of ['RECEIPT', 'ADJUSTMENT', 'OPNAME', 'SALE', 'TRANSFER_OUT', 'TRANSFER_IN']) {
      expect(screen.getByRole('button', { name: `opsFix.movementType.${type}` })).toBeTruthy();
    }

    await userEvent.click(screen.getByRole('button', { name: 'opsFix.movementType.TRANSFER_OUT' }));
    await waitFor(() =>
      expect(get.mock.calls.some((c) => String(c[0]).includes('/inventory/movements?type=TRANSFER_OUT'))).toBe(true),
    );
  });

  it('shows a movement type it has never heard of as itself, in a neutral tone', async () => {
    serve(['SOMETHING_NEW']);
    await openLedger();

    // Not a thrown TypeError, and not the dictionary key `opsFix.movementType.SOMETHING_NEW`.
    await waitFor(() => expect(screen.getByText('Galon m0')).toBeTruthy());
    expect(screen.getByText(/^SOMETHING_NEW · /)).toBeTruthy();
    expect(screen.queryByText(/opsFix\.movementType\.SOMETHING_NEW/)).toBeNull();
  });
});
