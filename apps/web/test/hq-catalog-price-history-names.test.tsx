// @vitest-environment jsdom
//
// The catalog's price history printed who moved a price as the first eight characters of an
// account id. It reads the staff member's name, and says so in words when there is none.
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, getCached } = vi.hoisted(() => ({ get: vi.fn(), getCached: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get, getCached, post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() },
  ApiError: class extends Error {},
}));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/components/product-image-input', () => ({ ProductImageInput: () => null }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/hq/catalog',
  useSearchParams: () => new URLSearchParams(),
}));

import { LocaleProvider } from '@/lib/locale-context';
import HqCatalogPage from '@/app/hq/catalog/page';

const STAFF_ID = 'bbbbbbbb-2222-4222-8222-222222222222';

const change = (over: Record<string, unknown>) => ({
  id: 'pc-1',
  productId: 'p-1',
  changedBy: STAFF_ID,
  fromPrice: 20_000,
  toPrice: 22_000,
  changedAt: '2026-12-20T01:03:00.000Z',
  ...over,
});

function serve(history: unknown[]) {
  get.mockImplementation(async (path: string) => {
    if (path.includes('price-history')) return history;
    if (path.includes('/products/all')) {
      return {
        items: [{ id: 'p-1', name: 'Air Galon', sku: 'AIR-19', unit: 'Galon', basePrice: 22_000, active: true }],
        total: 1,
        page: 1,
        limit: 100,
      };
    }
    return [];
  });
}

async function openHistory() {
  render(<HqCatalogPage />, { wrapper: LocaleProvider });
  await userEvent.click(await screen.findByRole('button', { name: /edit produk/i }));
}

beforeEach(() => {
  get.mockReset();
  getCached.mockReset().mockResolvedValue([]);
});
afterEach(() => vi.clearAllMocks());

describe('/hq/catalog price history names who moved the price', () => {
  it('shows the staff name, never the start of the account id', async () => {
    serve([change({ changedByName: 'Budi Fiktif' })]);
    await openHistory();
    expect(await screen.findByText(/Budi Fiktif/)).toBeTruthy();
    expect(screen.queryByText(/bbbbbbbb/)).toBeNull();
  });

  it('says so in words when the account could not be named', async () => {
    serve([change({ changedByName: null })]);
    await openHistory();
    expect(await screen.findByText(/Pengguna tidak dikenal/)).toBeTruthy();
    expect(screen.queryByText(/bbbbbbbb/)).toBeNull();
  });
});
