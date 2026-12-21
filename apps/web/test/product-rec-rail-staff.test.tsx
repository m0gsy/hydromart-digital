// @vitest-environment jsdom
import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getCached, auth } = vi.hoisted(() => ({
  getCached: vi.fn(),
  auth: { customer: null as { id: string; role?: string } | null },
}));

vi.mock('@/components/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), getCached, post: vi.fn() },
  ApiError: class ApiError extends Error {},
}));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ customer: auth.customer }) }));
vi.mock('@/lib/cart-context', () => ({ useCart: () => ({ bump: vi.fn(), apply: vi.fn() }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

import { LocaleProvider } from '@/lib/locale-context';
import { ProductRecRail } from '@/components/product-rec-rail';

/*
 * The "Pesan lagi" rail asks recommendation-service for the shopper's own reorder list, which answers a staff account
 * with a 403. The audit trail files every 403 to a signed-in person as a refusal, and a kepala depot, depot staff or
 * franchise owner who opens the shop (`/` and `/orders` draw the rail for one render before they send staff on to
 * their console) filled the "Ditolak" list with refusals that mean nothing.
 */
const ENDPOINT = '/recommendations/api/v1/recommendations/reorder';
const STAFF = ['STAFF_DEPOT', 'KEPALA_DEPOT', 'FRANCHISE_OWNER', 'SUPER_ADMIN'];

const renderRail = () =>
  render(
    <LocaleProvider>
      <ProductRecRail title="Pesan lagi" endpoint={ENDPOINT} requiresAuth />
    </LocaleProvider>,
  );
const asked = () => getCached.mock.calls.some((c) => String(c[0]) === ENDPOINT);

describe('the reorder rail', () => {
  beforeEach(() => {
    getCached.mockReset();
    getCached.mockResolvedValue([]);
  });

  it('asks for the list when a customer is signed in', async () => {
    auth.customer = { id: 'c-1', role: 'CUSTOMER' };
    renderRail();
    await waitFor(() => expect(asked()).toBe(true));
  });

  it.each(STAFF)('does not ask when a %s is signed in', async (role) => {
    auth.customer = { id: 's-1', role };
    renderRail();
    // Let the rail settle: it must have drawn without ever calling the endpoint.
    await new Promise((r) => setTimeout(r, 30));
    expect(asked()).toBe(false);
  });

  it('does not ask when nobody is signed in either', async () => {
    auth.customer = null;
    renderRail();
    await new Promise((r) => setTimeout(r, 30));
    expect(asked()).toBe(false);
  });
});
