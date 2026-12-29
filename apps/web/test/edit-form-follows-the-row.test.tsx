// @vitest-environment jsdom
//
// The list stays on screen under an open edit form, so a second "Edit" can be pressed while the
// first form is still open. The form then kept the first record's fields while Save wrote to the
// second record: a promo, a voucher, a banner or a product overwritten with another one's values.
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get, patch, depot } = vi.hoisted(() => ({
  get: vi.fn(),
  patch: vi.fn(),
  depot: { scopedId: 'd-1' },
}));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post: vi.fn(), put: vi.fn(), patch, del: vi.fn() },
  ApiError: class ApiError extends Error {},
  uploadFile: vi.fn(),
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u-1', role: 'SUPER_ADMIN' }, ready: true }),
}));
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({
    selectedId: depot.scopedId,
    selected: null,
    scopedId: depot.scopedId,
    depots: [
      { id: 'd-1', name: 'Depot Satu', code: 'D1' },
      { id: 'd-2', name: 'Depot Dua', code: 'D2' },
    ],
    ready: true,
  }),
}));
vi.mock('@/components/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/components/product-image-input', () => ({ ProductImageInput: () => null }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

import DashboardPaymentsPage from '@/app/dashboard/payments/page';
import DashboardPromoRulesPage from '@/app/dashboard/promo-rules/page';
import DashboardPromotionsPage from '@/app/dashboard/promotions/page';
import DashboardVouchersPage from '@/app/dashboard/vouchers/page';
import HqCatalogPage from '@/app/hq/catalog/page';
import HqPromotionsPage from '@/app/hq/promotions/page';
import { ConfirmProvider } from '@/components/confirm';
import { LocaleProvider } from '@/lib/locale-context';

const NOW = '2026-12-01T00:00:00.000Z';
const page = (items: unknown[]) => ({ items, total: items.length, page: 1, limit: 100 });

const rule = (id: string, name: string, maxQty: number) => ({
  id, name, maxQty, kind: 'BUY_X_GET_Y', depotId: 'd-1', productId: null, categoryId: null, specialPrice: null,
  buyQty: 1, getQty: 1, shippingFeeOverride: null, percentOff: null, minSubtotal: null, discountAmount: null,
  giftProductId: null, firstOrderOnly: true, validFrom: null, validUntil: null, daysOfWeek: [], startTime: null,
  endTime: null, minQty: 1, channels: ['COUNTER'], active: true, createdAt: NOW, updatedAt: NOW,
});
const banner = (id: string, title: string) => ({
  id, title, subtitle: null, imageUrl: null, ctaLabel: null, ctaHref: null, voucherCode: null, sortOrder: 0,
  active: true, startsAt: null, endsAt: null, updatedAt: NOW,
});
const voucher = (id: string, description: string) => ({
  id, code: id, description, discountType: 'PERCENTAGE', value: 10, minSpend: 0, maxDiscount: null, validFrom: null,
  validUntil: null, usageLimit: null, perCustomerLimit: 1, usedCount: 0, active: true, depotId: 'd-1',
  createdAt: NOW, updatedAt: NOW,
});
const product = (id: string, name: string) => ({
  id, name, sku: id, unit: 'pcs', basePrice: 8000, active: true, isGallon: false, volumeMl: null, categoryId: null,
  description: null, imageUrl: null, updatedAt: NOW,
});
const bankOf = (id: string, number: string) => ({
  id, name: id, code: id, paymentBankName: 'Bank', paymentBankAccountNumber: number, paymentBankAccountHolder: id,
  paymentQrisImageUrl: null, updatedAt: NOW,
});

beforeEach(() => {
  depot.scopedId = 'd-1';
  patch.mockReset().mockResolvedValue({});
  get.mockReset().mockImplementation(async (path: string) => {
    const p = String(path);
    if (p.includes('/promo-rules/usage')) return [];
    if (p.includes('/promo-rules')) return [rule('a', 'Baris A', 3), rule('b', 'Baris B', 5)];
    if (p.includes('/promotions/admin')) return [banner('a', 'Baris A'), banner('b', 'Baris B')];
    if (p.includes('/vouchers/api/v1/vouchers')) return page([voucher('a', 'Baris A'), voucher('b', 'Baris B')]);
    if (p.includes('price-history') || p.includes('/categories')) return [];
    if (p.includes('/products')) return page([product('a', 'Baris A'), product('b', 'Baris B')]);
    if (p.includes('/depots/manage/d-1')) return bankOf('d-1', '111');
    if (p.includes('/depots/manage/d-2')) return bankOf('d-2', '222');
    return page([]);
  });
});

const wrap = (Page: ComponentType) => (
  <LocaleProvider>
    <ConfirmProvider>
      <Page />
    </ConfirmProvider>
  </LocaleProvider>
);

const editButtons = () => screen.findAllByRole('button', { name: /^(edit|edit produk|ubah)$/i });

describe('an open edit form follows the row whose Edit was pressed', () => {
  it.each<[string, ComponentType, string, string]>([
    ['promo rules', DashboardPromoRulesPage, 'Baris A', 'Baris B'],
    ['depot banners', DashboardPromotionsPage, 'Baris A', 'Baris B'],
    ['head-office banners', HqPromotionsPage, 'Baris A', 'Baris B'],
    ['depot vouchers', DashboardVouchersPage, 'Baris A', 'Baris B'],
    ['product catalogue', HqCatalogPage, 'Baris A', 'Baris B'],
  ])('%s', async (_name, Page, first, second) => {
    const user = userEvent.setup();
    render(wrap(Page));
    await user.click((await editButtons())[0]!);
    expect(await screen.findByDisplayValue(first)).toBeTruthy();
    await user.click((await editButtons())[1]!);
    expect(await screen.findByDisplayValue(second)).toBeTruthy();
    expect(screen.queryByDisplayValue(first)).toBeNull();
  });

  it('saves the second promo rule with its own values', async () => {
    const user = userEvent.setup();
    render(wrap(DashboardPromoRulesPage));
    await user.click((await editButtons())[0]!);
    await user.click((await editButtons())[1]!);
    await user.click(screen.getByRole('button', { name: 'Simpan' }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(String(patch.mock.calls[0]![0])).toMatch(/\/promo-rules\/b$/);
    expect(patch.mock.calls[0]![1]).toMatchObject({ name: 'Baris B', maxQty: 5 });
  });

  it('starts a copy of the second rule from the second rule', async () => {
    const user = userEvent.setup();
    render(wrap(DashboardPromoRulesPage));
    const copies = await screen.findAllByRole('button', { name: 'Duplikat' });
    await user.click(copies[0]!);
    expect(await screen.findByDisplayValue(/^Baris A \(/)).toBeTruthy();
    await user.click(copies[1]!);
    expect(await screen.findByDisplayValue(/^Baris B \(/)).toBeTruthy();
  });

  it("shows the new depot's bank account after the depot is switched", async () => {
    const view = render(wrap(DashboardPaymentsPage));
    expect(await screen.findByDisplayValue('111')).toBeTruthy();
    depot.scopedId = 'd-2';
    view.rerender(wrap(DashboardPaymentsPage));
    expect(await screen.findByDisplayValue('222')).toBeTruthy();
    expect(screen.queryByDisplayValue('111')).toBeNull();
  });
});
