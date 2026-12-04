// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() },
  ApiError: class ApiError extends Error {},
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { role: 'SUPER_ADMIN', assignedDepotId: 'depot-1' }, ready: true }),
}));
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({
    scopedId: 'depot-1',
    ready: true,
    error: null,
    reload: vi.fn(),
    depots: [{ id: 'depot-1', name: 'Depot Utama', code: 'DU' }],
    selected: { id: 'depot-1', name: 'Depot Utama', code: 'DU' },
  }),
}));
vi.mock('@/components/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/confirm', () => ({ useConfirm: () => ({ confirm: async () => true }) }));

import { LocaleProvider } from '@/lib/locale-context';
import { id as idDict } from '@/lib/dictionaries/id';
import DashboardPricingPage from '@/app/dashboard/pricing/page';
import HqPricingRuleFormPage from '@/app/hq/forms/pricing-rule/page';

get.mockImplementation(async (path: string) =>
  String(path).includes('/rules') ? [] : { items: [], total: 0, page: 1, limit: 50 },
);

describe('dynamic price screens say where it applies and that the cheaper of price and promo wins', () => {
  it('dashboard/pricing', async () => {
    render(<DashboardPricingPage />, { wrapper: LocaleProvider });
    expect(await screen.findByText(idDict.dashboard.pricing.promoNote)).toBeTruthy();
  });

  it('hq/forms/pricing-rule', async () => {
    render(<HqPricingRuleFormPage />, { wrapper: LocaleProvider });
    expect(await screen.findByText(idDict.hq.forms.pricingRule.promoNote)).toBeTruthy();
  });
});
