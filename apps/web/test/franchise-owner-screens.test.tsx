// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * Owner decision 2026-12-29: a franchise owner runs the depots they own alone, with no approval
 * from head office or HR. The server decides (each route is fenced to their depots); this file is
 * the screen half: the doors and buttons are there for them, and nobody else gained one.
 */
const { askReason, get, getCached, post, del, role } = vi.hoisted(() => ({
  askReason: vi.fn(),
  get: vi.fn(),
  getCached: vi.fn(),
  post: vi.fn(),
  del: vi.fn(),
  role: { current: 'FRANCHISE_OWNER' },
}));
vi.mock('@/lib/api', () => ({
  api: { get, getCached, post, del, patch: vi.fn(), put: vi.fn() },
  ApiError: class ApiError extends Error {},
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u1', role: role.current }, ready: true, signOut: vi.fn() }),
}));
vi.mock('@/lib/locale-context', () => ({ useT: () => ({
    // The sum is the one value these tests read back out of a sentence.
    t: (k: string, p?: { amount?: string }) => (p?.amount ? `${k}|${p.amount}` : k),
    locale: 'id',
  }),
}));
vi.mock('@/components/require-auth', () => ({
  RequireAuth: ({ children }: { children: unknown }) => children,
}));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/components/confirm', () => ({
  useConfirm: () => ({
    confirm: vi.fn().mockResolvedValue(true),
    askReason,
  }),
}));
const DEPOT = { id: 'd-own', name: 'Depot Fiktif', code: 'FIK-01' };
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({
    depots: [DEPOT],
    selected: DEPOT,
    selectedId: DEPOT.id,
    scopedId: DEPOT.id,
    ready: true,
    error: null,
  }),
}));
vi.mock('@/components/csv-import', async (orig) => ({
  ...(await orig<typeof import('@/components/csv-import')>()),
  CsvImport: (p: { endpoint: string; description: string }) => (
    <div data-testid="wizard">{`${p.endpoint}|${p.description}`}</div>
  ),
}));

import OwnerDepotCostsPage from '@/app/dashboard/depot-costs/page';
import OwnerImportDepotCostsPage from '@/app/dashboard/depot-costs/import/page';
import EarningRulesPage from '@/app/dashboard/earning-rules/page';
import ImportPricesPage from '@/app/dashboard/pricing/import/page';
import OwnerRefundsPage from '@/app/dashboard/refunds/page';
import SettingsPage from '@/app/dashboard/settings/page';
import { PaymentSettle } from '@/components/dashboard/order-detail';
import { GROUPS } from '@/lib/ops-nav';
import {
  canDecideRefunds,
  canEndQualityHold,
  canManageDepotCosts,
  canManageEarningRules,
  canRefund,
  canReopenBooks,
  canUseManagerConsole,
  canViewDepotPnl,
  canViewManagedDepot,
  loadSessionCapabilities,
  ownerCan,
} from '@/lib/roles';

const REFUND = {
  id: 'pay-1',
  orderId: '11111111-1111-4111-8111-111111111111',
  orderNumber: 'HM-261229-001',
  customerId: 'c-1',
  method: 'TRANSFER',
  status: 'PAID',
  amount: 250_000,
  refundedAmount: 250_000,
  refundReason: 'galon bocor',
  refundApproval: 'PENDING',
  orderStatus: 'DELIVERED',
  createdAt: '2026-12-29T03:00:00.000Z',
  updatedAt: '2026-12-29T03:00:00.000Z',
};
const rule = (id: string, depotId: string | null) => ({
  id,
  depotId,
  baseFare: 5000,
  peakBonus: 2000,
  onTimeBonus: 1000,
  peakStartHour: 17,
  peakEndHour: 20,
  monthlyTarget: 0,
  tiers: [],
  effectiveDate: '2099-01-01T00:00:00.000Z',
  createdAt: '2026-12-29T00:00:00.000Z',
});

beforeEach(() => {
  role.current = 'FRANCHISE_OWNER';
  askReason.mockReset().mockResolvedValue('galon bocor');
  get.mockReset();
  getCached.mockReset().mockResolvedValue({ hqApprovalThresholdIdr: 100_000 });
  post.mockReset().mockResolvedValue({});
  del.mockReset().mockResolvedValue({});
});
afterEach(() => {
  cleanup();
  loadSessionCapabilities(null, null);
});

describe('what the franchise owner may do, and nobody else gained', () => {
  const OPENED = {
    canRefund,
    canDecideRefunds,
    canReopenBooks,
    canManageDepotCosts,
    canManageEarningRules,
    canEndQualityHold,
    canViewDepotPnl,
    canViewManagedDepot,
  };

  it('opens each of them to the owner and to no depot role', () => {
    for (const [name, allowed] of Object.entries(OPENED)) {
      expect({ name, open: allowed('FRANCHISE_OWNER') }).toEqual({ name, open: true });
      for (const r of ['STAFF_DEPOT', 'KEPALA_DEPOT', 'CUSTOMER', null])
        expect({ name, r, open: allowed(r) }).toEqual({ name, r, open: false });
    }
    // The phone console of a manager stays the manager's.
    expect(canUseManagerConsole('FRANCHISE_OWNER')).toBe(false);
  });

  it('is the owner’s alone, and follows the list the server sent', () => {
    expect(ownerCan('ownerMoney', 'SUPER_ADMIN')).toBe(false);
    expect(ownerCan('orderReportsDepot', 'MANAGER')).toBe(false);
    // The kill switch: a super admin takes `ownerMoney` out of the matrix.
    loadSessionCapabilities('FRANCHISE_OWNER', ['franchise'], 'RESOLVED');
    expect(canRefund('FRANCHISE_OWNER')).toBe(false);
    expect(canViewDepotPnl('FRANCHISE_OWNER')).toBe(true);
  });

  it('draws the owner’s two rows for the owner only', () => {
    const rows = GROUPS.flatMap((g) => g.items).filter((i) =>
      ['/dashboard/refunds', '/dashboard/depot-costs'].includes(i.href),
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.show('FRANCHISE_OWNER')).toBe(true);
      for (const r of ['MANAGER', 'FINANCE', 'HEAD_OFFICE', 'SUPER_ADMIN'])
        expect(row.show(r)).toBe(false);
    }
  });
});

describe('the refund queue of the owner’s depots', () => {
  it('states no head-office threshold, and approves what waits', async () => {
    get.mockResolvedValue({ items: [REFUND], total: 1 });
    render(<OwnerRefundsPage />);
    expect(await screen.findByText('hq.refunds.ownerSubtitle')).toBeTruthy();
    expect(screen.queryByText('hq.refunds.subtitle')).toBeNull();
    // The order opens in the console the owner is in.
    expect(screen.getByRole('link').getAttribute('href')).toBe(
      `/dashboard/orders?order=${REFUND.orderId}`,
    );
    await userEvent.click(screen.getByText('hq.refunds.approve'));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/payments/api/v1/payments/pay-1/refund/approve',
        {},
        true,
      ),
    );
  });

  it('is closed to a manager without the right', async () => {
    role.current = 'KEPALA_DEPOT';
    render(<OwnerRefundsPage />);
    expect(await screen.findByText('hrFix.imports.gateTitle')).toBeTruthy();
    expect(get).not.toHaveBeenCalled();
  });
});

describe('refunding from the order', () => {
  const settle = async (refund: Record<string, unknown>) => {
    get.mockResolvedValue({
      items: [{ ...REFUND, proofUrl: null, refundApproval: 'NONE', refundedAmount: null, ...refund }],
      total: 1,
    });
    render(<PaymentSettle order={{ id: 'o-1', orderNumber: 'HM-1', status: 'DELIVERED' } as never} />);
    await userEvent.click(await screen.findByText('hrFix.orderDetail.refundAction'));
    await waitFor(() => expect(askReason).toHaveBeenCalled());
    return askReason.mock.calls[0]![0].message as string;
  };

  it('names the sum that goes back on that press: all of it, or the part already asked for', async () => {
    expect(await settle({})).toBe('hrFix.orderDetail.refundMessageOwner|Rp 250.000');
    cleanup();
    askReason.mockClear();
    expect(await settle({ refundApproval: 'PENDING', refundedAmount: 150_000 })).toBe(
      'hrFix.orderDetail.refundMessageOwner|Rp 150.000',
    );
  });
});

describe('the settings head office keeps', () => {
  const def = (key: string, more: object) => ({
    key,
    label: key,
    type: 'money',
    envDefault: 1,
    requires: 'approvalThresholdWrite',
    ...more,
  });

  it('opens the auto-pass bar at the owner’s depot, and not the gallon deposit', async () => {
    get.mockImplementation(async (url: string) =>
      url.startsWith('/depots/')
        ? {
            defs: [def('approvalAutoPassIdr', { ownerRequires: 'ownerMoney' }), def('gallonDepositIdr', {})],
            effective: {},
          }
        : { defs: [], effective: {} },
    );
    render(<SettingsPage />);
    await userEvent.click(await screen.findByText('settings.scopeDepot'));
    await userEvent.selectOptions(screen.getByLabelText('settings.pickDepot'), DEPOT.id);
    await waitFor(() => expect(document.getElementById('setting-approvalAutoPassIdr')).toBeTruthy());
    expect(document.getElementById('setting-gallonDepositIdr')).toBeNull();
    expect(screen.getAllByText('settings.writeDenied')).toHaveLength(1);
    cleanup();

    role.current = 'MANAGER';
    render(<SettingsPage />);
    await userEvent.click(await screen.findByText('settings.scopeDepot'));
    await userEvent.selectOptions(screen.getByLabelText('settings.pickDepot'), DEPOT.id);
    expect(await screen.findAllByText('settings.writeDenied')).toHaveLength(2);
  });
});

describe('courier pay', () => {
  it('offers the owner their depots and no network default, in the form and in the list', async () => {
    get.mockResolvedValue([rule('r-net', null), rule('r-own', 'd-own')]);
    render(<EarningRulesPage />);
    await screen.findByText('Depot Fiktif');
    // Both are scheduled; only their own can be deleted.
    expect(screen.getAllByText('opsFix.earningRules.deleteAction')).toHaveLength(1);

    await userEvent.click(screen.getByText('opsFix.earningRules.newRule'));
    expect(screen.queryByText('opsFix.earningRules.networkDefault')).toBeNull();
    await userEvent.click(screen.getByText('opsFix.earningRules.apply'));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]![1]).toMatchObject({ depotId: 'd-own' });
  });

  it('keeps the network default for finance', async () => {
    role.current = 'FINANCE';
    get.mockResolvedValue([rule('r-net', null), rule('r-own', 'd-own')]);
    render(<EarningRulesPage />);
    await screen.findByText('Depot Fiktif');
    expect(screen.getAllByText('opsFix.earningRules.deleteAction')).toHaveLength(2);
    await userEvent.click(screen.getByText('opsFix.earningRules.newRule'));
    expect(screen.getByText('opsFix.earningRules.networkDefault')).toBeTruthy();
    await userEvent.click(screen.getByText('opsFix.earningRules.apply'));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]![1].depotId).toBeUndefined();
  });
});

describe('fixed costs and prices', () => {
  it('leads the owner to the import in their own console', async () => {
    get.mockResolvedValue({ month: '2026-12', rows: [], byDepot: [], totalIdr: 0 });
    render(<OwnerDepotCostsPage />);
    const link = await screen.findByText('hq.depotCosts.importButton');
    expect(link.closest('a')!.getAttribute('href')).toBe('/dashboard/depot-costs/import');
    cleanup();
    render(<OwnerImportDepotCostsPage />);
    expect(screen.getByTestId('wizard').textContent).toContain('/depot-fixed-costs/import');
    cleanup();
    role.current = 'MANAGER';
    render(<OwnerImportDepotCostsPage />);
    expect(screen.queryByTestId('wizard')).toBeNull();
  });

  it('tells the owner their price applies at once, and a manager that it waits', () => {
    render(<ImportPricesPage />);
    expect(screen.getByTestId('wizard').textContent).toMatch(/desc\.pricingOwner$/);
    cleanup();
    role.current = 'MANAGER';
    render(<ImportPricesPage />);
    expect(screen.getByTestId('wizard').textContent).toMatch(/desc\.pricing$/);
  });
});
