// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The promotion analytics card names its top customers: the server's name, or words with the
 * rank ("Pelanggan ke-1"). It never prints a customer id, which nobody can read.
 */
const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() },
  ApiError: class extends Error {},
  uploadFile: vi.fn(),
}));
vi.mock('@/lib/locale-context', () => ({
  useT: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    locale: 'id',
  }),
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u1', role: 'MARKETING' }, ready: true }),
}));
vi.mock('@/lib/depot-context', () => ({ useDepot: () => ({ scopedId: 'dep-1' }) }));
vi.mock('@/components/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/components/confirm', () => ({
  useConfirm: () => ({ confirm: async () => true, askReason: vi.fn() }),
}));

import PromotionsPage from '@/app/dashboard/promotions/page';

const ID_A = '3f2a9c1e-0000-4000-8000-00000000000a';
const ID_B = '9d8c7b6a-0000-4000-8000-00000000000b';
const ID_C = 'b1b2b3b4-0000-4000-8000-00000000000c';

const PROMO = {
  id: 'p-1',
  title: 'Promo Air',
  subtitle: null,
  imageUrl: null,
  ctaLabel: null,
  ctaHref: null,
  voucherCode: 'HEMAT10',
  sortOrder: 0,
  active: true,
  startsAt: null,
  endsAt: null,
};

function analyticsWith(topCustomers: unknown[]) {
  return {
    promotionId: 'p-1',
    title: 'Promo Air',
    voucherCode: 'HEMAT10',
    totalUses: 5,
    usesLast7Days: 3,
    totalSavingsIdr: 25_000,
    affectedOrderIds: [],
    affectedOrderCount: 5,
    grossAffectedOrderValueIdr: 100_000,
    dailyUses: [{ day: '2026-12-20', uses: 3 }],
    topCustomers,
    orderValueSource: 'ok',
  };
}

async function openAnalytics(topCustomers: unknown[]) {
  get.mockImplementation(async (url: string) =>
    String(url).includes('/analytics') ? analyticsWith(topCustomers) : [PROMO],
  );
  const view = render(<PromotionsPage />);
  fireEvent.click(await screen.findByText('opsFix.promoAnalytics.open'));
  return view;
}

beforeEach(() => get.mockReset());

describe('dashboard promotions analytics: top customers', () => {
  it('shows the name the server sent, and a masked phone as it came', async () => {
    await openAnalytics([
      { customerId: ID_A, customerName: 'Budi Fiktif', uses: 3, savingsIdr: 15_000 },
      { customerId: ID_B, customerName: '0812****0000', uses: 2, savingsIdr: 10_000 },
    ]);
    expect(await screen.findByText('Budi Fiktif')).toBeTruthy();
    expect(screen.getByText('0812****0000')).toBeTruthy();
  });

  it('says "customer no. N" when there is no name, and never prints an id', async () => {
    const { container } = await openAnalytics([
      { customerId: ID_A, customerName: null, uses: 3, savingsIdr: 15_000 },
      // An older server sends no customerName at all.
      { customerId: ID_B, uses: 2, savingsIdr: 10_000 },
      { customerId: ID_C, customerName: '', uses: 1, savingsIdr: 5_000 },
    ]);
    expect(await screen.findByText('opsFix.promoAnalytics.customerRank:{"n":1}')).toBeTruthy();
    expect(screen.getByText('opsFix.promoAnalytics.customerRank:{"n":2}')).toBeTruthy();
    expect(screen.getByText('opsFix.promoAnalytics.customerRank:{"n":3}')).toBeTruthy();
    const text = (container.textContent ?? '').toLowerCase();
    for (const id of [ID_A, ID_B, ID_C]) expect(text).not.toContain(id.slice(0, 8));
  });
});
