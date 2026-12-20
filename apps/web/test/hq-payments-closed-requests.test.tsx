// @vitest-environment jsdom
//
// HD-23: franchise balances are no longer paid out, so a release request filed before that can only
// be closed. HQ still sees it, with why, and may reject it; the approve button is gone.
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post: vi.fn(), patch: vi.fn(), del: vi.fn() },
  getBlob: vi.fn(),
  ApiError: class ApiError extends Error {},
}));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u-1', role: 'SUPER_ADMIN' }, ready: true }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/hq/payments',
  useSearchParams: () => new URLSearchParams(),
}));

import { ConfirmProvider } from '@/components/confirm';
import { LocaleProvider } from '@/lib/locale-context';
import HqPaymentsPage from '@/app/hq/payments/page';

const Wrap = ({ children }: { children: React.ReactNode }) => (
  <LocaleProvider>
    <ConfirmProvider>{children}</ConfirmProvider>
  </LocaleProvider>
);

const request = {
  id: 'r1',
  franchiseOwnerId: 'o1',
  requestedBy: 'u-2',
  amountAtRequest: 500000,
  status: 'PENDING',
  createdAt: '2026-11-01T00:00:00Z',
};

// Returns nothing: a function returned from a hook is run by vitest as its teardown.
const serve = (row: Record<string, unknown>): void => {
  get.mockReset().mockImplementation(async (path: string) => (path.includes('release-requests') ? [row] : []));
};

beforeEach(() => {
  serve(request);
});

describe('release requests filed before the royalty bill', () => {
  it('can be rejected, says why they cannot be approved, and offers no approve button', async () => {
    render(<HqPaymentsPage />, { wrapper: Wrap });
    expect(await screen.findByText(/tidak dapat disetujui lagi/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /tolak/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /setujui & rilis/i })).toBeNull();
  });
});

/*
 * `requestedBy` is a FINANCE or HQ account, not a franchise owner, and the screen's lookup only
 * holds franchise owners: it printed "#u-2" for every request. The server names the requester.
 */
describe('who filed a release request', () => {
  it('is shown by name, never by the start of the account id', async () => {
    serve({ ...request, requestedBy: '3f2a9c1e-5b7d-4e8a-9c0b-1d2e3f4a5b6c', requestedByName: 'Dewi Fiktif' });
    render(<HqPaymentsPage />, { wrapper: Wrap });
    expect(await screen.findByText('Diajukan oleh Dewi Fiktif')).toBeTruthy();
    expect(screen.queryByText(/3f2a9c1e/)).toBeNull();
  });

  it('is said in words when auth-service could not name the account', async () => {
    serve({ ...request, requestedBy: '3f2a9c1e-5b7d-4e8a-9c0b-1d2e3f4a5b6c', requestedByName: null });
    render(<HqPaymentsPage />, { wrapper: Wrap });
    expect(await screen.findByText('Diajukan oleh Pengguna tidak dikenal')).toBeTruthy();
    expect(screen.queryByText(/3f2a9c1e/)).toBeNull();
  });
});
