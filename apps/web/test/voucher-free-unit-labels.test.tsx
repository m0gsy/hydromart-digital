// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post: vi.fn() },
  ApiError: class extends Error {},
}));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ customer: { id: 'c-1', role: 'CUSTOMER' }, ready: true }) }));
vi.mock('@/components/require-auth', () => ({ RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
Element.prototype.scrollIntoView = vi.fn();
vi.mock('@/lib/location-context', () => ({ useLocation: () => ({ location: null, ready: true }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/vouchers',
  useSearchParams: () => new URLSearchParams(),
}));

import { ToastProvider } from '@/components/toast';
import { LocaleProvider } from '@/lib/locale-context';
import { VoucherSummary } from '@/components/voucher-summary';
import VouchersPage from '@/app/vouchers/page';
import RewardsPage from '@/app/rewards/page';
import type { Voucher } from '@/lib/types';

describe('FREE_UNIT is worded as "Gratis N galon", not as a percentage', () => {
  it('in the customer wallet', async () => {
    get.mockResolvedValue([
      { code: 'GALON6JTW', discountType: 'FREE_UNIT', value: 1, minSpend: 0, maxDiscount: null,
        description: 'Hadiah belanja', validUntil: null, status: 'AVAILABLE' },
    ]);
    render(<LocaleProvider><VouchersPage /></LocaleProvider>);
    expect(await screen.findByText('Gratis 1 galon')).toBeTruthy();
    expect(get.mock.calls.some(([path]) => String(path).includes('/vouchers/me?supports=FREE_UNIT'))).toBe(true);
    expect(screen.queryByText(/Diskon 1%/)).toBeNull();
  });

  it('in the rewards page', async () => {
    get.mockImplementation((path: string) =>
      String(path).includes('/vouchers/me')
        ? Promise.resolve([{ code: 'GALON6JTW', discountType: 'FREE_UNIT', value: 1, minSpend: 0, maxDiscount: null,
            description: 'Hadiah belanja', validUntil: null, status: 'AVAILABLE' }])
        : new Promise(() => {}), // every other section stays loading
    );
    render(<LocaleProvider><ToastProvider><RewardsPage /></ToastProvider></LocaleProvider>);
    expect(await screen.findByText('Gratis 1 galon')).toBeTruthy();
    expect(screen.queryByText(/Diskon 1%/)).toBeNull();
  });

  it('in the admin summary, with the app-only badge', () => {
    const v = {
      id: 'v1', code: 'GALON6JTW', description: null, discountType: 'FREE_UNIT', value: 1, minSpend: 0,
      maxDiscount: null, validFrom: null, validUntil: null, usageLimit: null, perCustomerLimit: 1,
      usedCount: 0, active: true, appOnly: true, audience: 'GRANTED', productId: 'p-1',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    } as Voucher;
    render(<LocaleProvider><VoucherSummary voucher={v} depotName={() => ''} /></LocaleProvider>);
    expect(screen.getByText('Gratis 1 galon')).toBeTruthy();
    expect(screen.getByText('Hanya aplikasi')).toBeTruthy();
  });
});
