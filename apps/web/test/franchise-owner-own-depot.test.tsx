// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * Owner decision 2026-12-29: a franchise depot has products, banners, rewards and a tax identity of
 * its own, beside head office's. Two halves here. The console: every write a franchise owner makes
 * names their depot, and everybody else's writes stay the network's. The shop: what one depot owns
 * is offered at that depot and nowhere else.
 */
const { get, post, patch, put, del, role, here } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  put: vi.fn(),
  del: vi.fn(),
  role: { current: 'FRANCHISE_OWNER' },
  here: { depotId: 'd-own' as string | null },
}));
vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post, patch, put, del },
  uploadFile: vi.fn(),
  ApiError: class ApiError extends Error {},
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u1', role: role.current }, ready: true }),
}));
vi.mock('@/lib/locale-context', () => ({
  useT: () => ({
    t: (k: string, p?: { depot?: string }) => (p?.depot ? `${k}|${p.depot}` : k),
    locale: 'id',
  }),
}));
vi.mock('@/components/require-auth', () => ({
  RequireAuth: ({ children }: { children: unknown }) => children,
}));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/components/confirm', () => ({
  useConfirm: () => ({ confirm: vi.fn().mockResolvedValue(true), askReason: vi.fn() }),
}));
vi.mock('@/lib/cart-context', () => ({ useCart: () => ({ bump: vi.fn(), apply: vi.fn() }) }));
vi.mock('@/lib/feature-flags', () => ({ useFeatureFlag: () => true }));
vi.mock('@/lib/location-context', () => ({
  useLocation: () => ({ location: here.depotId ? { lat: 1, lng: 2, depotId: here.depotId } : null }),
}));
vi.mock('@/lib/location-store', () => ({ cartDepotId: () => here.depotId }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));
const DEPOT = { id: 'd-own', name: 'Depot Fiktif', code: 'FIK-01' };
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({ depots: [DEPOT], selected: DEPOT, scopedId: DEPOT.id, ready: true }),
}));

import LoyaltyPage from '@/app/dashboard/loyalty/page';
import ProductsManagePage from '@/app/dashboard/products/manage/page';
import PromotionsPage from '@/app/dashboard/promotions/page';
import OwnerTaxPage from '@/app/dashboard/tax/page';
import { ProductCard } from '@/components/product-card';
import { ProductRecRail } from '@/components/product-rec-rail';
import { RewardCatalogueCard } from '@/components/reward-catalogue-card';
import { TaxSettingsCard } from '@/components/tax-settings-card';
import { soldAt } from '@/lib/depot-price';
import { GROUPS } from '@/lib/ops-nav';
import { canManageProducts, canManagePromotions, canViewPromotions } from '@/lib/roles';
import type { Product } from '@/lib/types';

const product = (id: string, more: Partial<Product> = {}): Product => ({
  id,
  categoryId: null,
  name: `Produk ${id}`,
  sku: `SKU-${id}`,
  description: null,
  unit: 'botol',
  volumeMl: null,
  isGallon: false,
  basePrice: 5000,
  imageUrl: null,
  images: [],
  active: true,
  createdAt: '2026-12-29T00:00:00.000Z',
  updatedAt: '2026-12-29T00:00:00.000Z',
  ...more,
});
const page = (items: unknown[]) => ({ items, total: items.length, page: 1, limit: 100 });
const TAX = {
  depotId: null as string | null,
  ppnPercent: 11,
  priceIncludesTax: true,
  invoiceFormat: 'HM/{YYYY}',
  companyName: 'PT Pusat Fiktif',
  npwp: '01.000',
  address: 'Jl. Pusat',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

/** What each read answers, by the start of its path. */
let answers: Record<string, unknown>;
beforeEach(() => {
  role.current = 'FRANCHISE_OWNER';
  here.depotId = 'd-own';
  answers = {
    '/products/api/v1/categories': [],
    '/loyalty/api/v1/settings': { defs: [], effective: {} },
  };
  get.mockReset().mockImplementation(async (url: string) => {
    const hit = Object.keys(answers).find((k) => url.startsWith(k));
    return hit ? answers[hit] : page([]);
  });
  for (const f of [post, patch, put, del]) f.mockReset().mockResolvedValue({});
});
afterEach(cleanup);
const read = (path: string) => get.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith(path));

describe('who may open the owner’s doors', () => {
  it('opens products and banners to the owner, and changes nobody else’s access', () => {
    expect(canManageProducts('FRANCHISE_OWNER')).toBe(true);
    expect(canViewPromotions('FRANCHISE_OWNER')).toBe(true);
    expect(canManagePromotions('FRANCHISE_OWNER')).toBe(true);
    for (const r of ['STAFF_DEPOT', 'KEPALA_DEPOT', 'SUPERVISOR', 'CUSTOMER', null]) {
      expect({ r, open: canManageProducts(r) }).toEqual({ r, open: false });
      expect({ r, open: canManagePromotions(r) }).toEqual({ r, open: false });
    }
    // Head office reads banners and does not write them, as before.
    expect(canViewPromotions('HEAD_OFFICE')).toBe(true);
    expect(canManagePromotions('HEAD_OFFICE')).toBe(false);
    const tax = GROUPS.flatMap((g) => g.items).find((i) => i.href === '/dashboard/tax')!;
    expect(tax.show('FRANCHISE_OWNER')).toBe(true);
    for (const r of ['MANAGER', 'FINANCE', 'HEAD_OFFICE', 'SUPER_ADMIN']) expect(tax.show(r)).toBe(false);
  });
});

describe('products of the owner’s depot', () => {
  const OWN = product('p-own', { depotId: 'd-own', active: false });

  it('lists the depot’s own, switched-off ones too, and creates at that depot', async () => {
    answers['/products/api/v1/products/all'] = page([OWN]);
    render(<ProductsManagePage />);
    await screen.findByText('Produk p-own');
    expect(read('/products/api/v1/products/all')[0]).toContain('depotId=d-own');

    await userEvent.click(screen.getByText('dashC.productsManage.newTitle'));
    const type = (id: string, v: string) =>
      userEvent.type(document.getElementById(id) as HTMLInputElement, v);
    await type('pf-name', 'Galon RO');
    await type('pf-sku', 'RO-19');
    await type('pf-unit', 'galon');
    await type('pf-price', '7000');
    // Delivery is charged per gallon off the tick, so a "galon" left unticked is said out loud.
    expect(screen.getByText('hq.catalog.gallonUnticked')).toBeTruthy();
    await userEvent.click(screen.getByLabelText('hq.catalog.fields.isGallon'));
    await userEvent.click(screen.getByText('dashC.productsManage.save'));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]![1]).toMatchObject({ depotId: 'd-own', isGallon: true, basePrice: 7000 });
  });

  it('switches one back on, against the version that was read', async () => {
    answers['/products/api/v1/products/all'] = page([OWN]);
    render(<ProductsManagePage />);
    await userEvent.click(await screen.findByText('dashC.productsManage.activate'));
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0]!.slice(0, 2)).toEqual([
      '/products/api/v1/products/p-own',
      { active: true, seenUpdatedAt: OWN.updatedAt },
    ]);
  });

  it('keeps a manager on the network’s catalogue', async () => {
    role.current = 'MANAGER';
    answers['/products/api/v1/products'] = page([product('p-net')]);
    render(<ProductsManagePage />);
    await screen.findByText('Produk p-net');
    expect(read('/products/api/v1/products/all')).toEqual([]);
    expect(read('/products/api/v1/products')[0]).not.toContain('depotId');
    await userEvent.click(screen.getByText('dashC.productsManage.newTitle'));
    for (const [id, v] of [['pf-name', 'Tutup'], ['pf-sku', 'T-1'], ['pf-unit', 'pcs'], ['pf-price', '500']] as const)
      await userEvent.type(document.getElementById(id) as HTMLInputElement, v);
    await userEvent.click(screen.getByText('dashC.productsManage.save'));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]![1].depotId).toBeUndefined();
  });
});

describe('banners of the owner’s depot', () => {
  const banner = (id: string, depotId: string | null) => ({
    id, depotId, title: `Banner ${id}`, subtitle: null, imageUrl: null, ctaLabel: null, ctaHref: null,
    voucherCode: null, sortOrder: 0, active: true, startsAt: null, endsAt: null, updatedAt: 'v1',
  });

  it('reads and creates at that depot', async () => {
    answers['/vouchers/api/v1/promotions/admin'] = [banner('b-own', 'd-own')];
    render(<PromotionsPage />);
    await screen.findByText('Banner b-own');
    expect(read('/vouchers/api/v1/promotions/admin')).toEqual([
      '/vouchers/api/v1/promotions/admin?depotId=d-own',
    ]);
    await userEvent.click(screen.getByText('hrFix.promotions.newPromo'));
    await userEvent.type(screen.getByPlaceholderText('hrFix.promotions.headlineHint'), 'Buka lagi');
    await userEvent.click(screen.getByText('hrFix.promotions.create'));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]![1]).toMatchObject({ depotId: 'd-own', title: 'Buka lagi' });
  });

  it('shows marketing every banner and says which depot one belongs to', async () => {
    role.current = 'MARKETING';
    answers['/vouchers/api/v1/promotions/admin'] = [banner('b-net', null), banner('b-own', 'd-own')];
    answers['/depots/api/v1/depots'] = page([DEPOT]);
    render(<PromotionsPage />);
    expect(await screen.findByText('dashC.ownDepot.badge|Depot Fiktif')).toBeTruthy();
    expect(screen.getAllByText(/^dashC\.ownDepot\.badge/)).toHaveLength(1);
    expect(read('/vouchers/api/v1/promotions/admin')).toEqual(['/vouchers/api/v1/promotions/admin']);
    await userEvent.click(screen.getByText('hrFix.promotions.newPromo'));
    await userEvent.type(screen.getByPlaceholderText('hrFix.promotions.headlineHint'), 'Nasional');
    await userEvent.click(screen.getByText('hrFix.promotions.create'));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]![1].depotId).toBeUndefined();
  });
});

describe('rewards of the owner’s depot', () => {
  const REWARD = { id: 'r-own', depotId: 'd-own', name: 'Botol', unit: '1 buah', pointsCost: 50, imageUrl: null, stock: 3, active: true, updatedAt: 'v1' };

  it('are on the owner’s loyalty screen, and on nobody else’s', async () => {
    answers['/loyalty/api/v1/rewards/items'] = [REWARD];
    answers['/loyalty/api/v1/loyalty/tiers'] = [];
    render(<LoyaltyPage />);
    expect(await screen.findByText('Botol')).toBeTruthy();
    expect(read('/loyalty/api/v1/rewards/items')).toEqual(['/loyalty/api/v1/rewards/items?depotId=d-own']);
    cleanup();
    get.mockClear();
    role.current = 'MANAGER';
    render(<LoyaltyPage />);
    await screen.findByText('dashB.loyalty.title');
    expect(read('/loyalty/api/v1/rewards/items')).toEqual([]);
  });

  it('are created at that depot, and head office’s for the network', async () => {
    answers['/loyalty/api/v1/rewards/items'] = [];
    const add = async () => {
      await screen.findByText('hq.loyalty.rewardsEmpty');
      const [name, unit, points] = screen.getAllByRole('textbox').concat(screen.getAllByRole('spinbutton'));
      await userEvent.type(name!, 'Tumbler');
      await userEvent.type(unit!, '1 buah');
      await userEvent.type(points!, '100');
      await userEvent.click(screen.getByText('hq.loyalty.addItem'));
      await waitFor(() => expect(post).toHaveBeenCalled());
      const sent = post.mock.calls[0]!;
      post.mockClear();
      cleanup();
      return sent;
    };
    render(<RewardCatalogueCard depotId="d-own" />);
    const own = await add();
    expect(own[0]).toBe('/loyalty/api/v1/rewards/items');
    expect(own[1]).toMatchObject({ depotId: 'd-own', name: 'Tumbler', pointsCost: 100, stock: null });
    render(<RewardCatalogueCard />);
    expect((await add())[1].depotId).toBeUndefined();
  });
});

describe('tax of the owner’s depot', () => {
  const fields = () =>
    ['ppn', 'co', 'npwp', 'addr'].map((id) => (document.getElementById(id) as HTMLInputElement).value);

  it('starts from head office’s rate but never from its company, and saves a first version', async () => {
    answers['/payments/api/v1/tax-settings'] = TAX;
    put.mockResolvedValue({ ...TAX, depotId: 'd-own', companyName: 'CV Fiktif', updatedAt: 'v2' });
    render(<OwnerTaxPage />);
    expect(await screen.findByText('dashC.ownDepot.taxFollowsNetwork')).toBeTruthy();
    expect(fields()).toEqual(['11', '', '', '']);
    await userEvent.type(document.getElementById('co')!, 'CV Fiktif');
    // Still head office's until it is saved.
    expect(screen.getByText('dashC.ownDepot.taxFollowsNetwork')).toBeTruthy();
    await userEvent.click(screen.getByText('hq.tax.save'));
    await waitFor(() => expect(put).toHaveBeenCalled());
    const [url, body] = put.mock.calls[0]!;
    expect(url).toBe('/payments/api/v1/tax-settings?depotId=d-own');
    expect(body).toMatchObject({ ppnPercent: 11, companyName: 'CV Fiktif', npwp: '' });
    // The version read was head office's row, not this depot's: sending it would refuse the first save.
    expect(body.seenUpdatedAt).toBeUndefined();
    await waitFor(() => expect(screen.queryByText('dashC.ownDepot.taxFollowsNetwork')).toBeNull());
  });

  it('edits the depot’s own row, and the network’s without a depot', async () => {
    answers['/payments/api/v1/tax-settings'] = { ...TAX, depotId: 'd-own', companyName: 'CV Fiktif' };
    render(<OwnerTaxPage />);
    await screen.findByText('hq.tax.save');
    expect(fields()[1]).toBe('CV Fiktif');
    await userEvent.click(screen.getByText('hq.tax.save'));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put.mock.calls[0]![1].seenUpdatedAt).toBe(TAX.updatedAt);
    cleanup();

    answers['/payments/api/v1/tax-settings'] = TAX;
    render(<TaxSettingsCard />);
    await screen.findByText('hq.tax.save');
    expect(fields()[1]).toBe('PT Pusat Fiktif');
    expect(screen.queryByText('dashC.ownDepot.taxFollowsNetwork')).toBeNull();
  });

  it('is closed to everybody else', async () => {
    role.current = 'MANAGER';
    render(<OwnerTaxPage />);
    expect(await screen.findByText('dashC.ownDepot.taxGateTitle')).toBeTruthy();
    expect(get).not.toHaveBeenCalled();
  });
});

describe('the shop', () => {
  it('sells a depot’s own product there and the network’s everywhere', () => {
    expect(soldAt({ depotId: 'd-own' }, 'd-own')).toBe(true);
    expect(soldAt({ depotId: 'd-own' }, 'd-2')).toBe(false);
    expect(soldAt({ depotId: 'd-own' }, null)).toBe(false);
    expect(soldAt({ depotId: null }, null)).toBe(true);
    expect(soldAt({}, 'd-2')).toBe(true);
  });

  it('gives a favourite of another depot no add button', () => {
    role.current = 'CUSTOMER';
    const mine = render(<ProductCard product={product('p-1', { depotId: 'd-own' })} />);
    expect(within(mine.container).getByRole('button')).toBeTruthy();
    cleanup();
    here.depotId = 'd-2';
    render(<ProductCard product={product('p-1', { depotId: 'd-own' })} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('shop.card.notSoldHere')).toBeTruthy();
  });

  it('does not suggest what only another depot sells', async () => {
    role.current = 'CUSTOMER';
    here.depotId = 'd-2';
    const rec = (id: string) => ({ productId: id, name: `Produk ${id}`, sku: id, unit: 'botol' });
    answers['/rails'] = [rec('p-net'), rec('p-own')];
    answers['/products/api/v1/products/batch'] = [product('p-net'), product('p-own', { depotId: 'd-own' })];
    render(<ProductRecRail title="Terlaris" endpoint="/rails" />);
    await screen.findByText('Produk p-net');
    await waitFor(() => expect(screen.queryByText('Produk p-own')).toBeNull());
  });
});
