// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * Owner decision 2026-12-29: a franchise owner closes and reopens their own depot. What head office
 * closed stays closed until head office opens it, and the screen says so instead of offering a button
 * the server refuses.
 */
const { del, post } = vi.hoisted(() => ({ del: vi.fn(), post: vi.fn() }));
const state = vi.hoisted(() => ({ role: 'FRANCHISE_OWNER', depot: {} as Record<string, unknown> }));

vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(async () => ({ items: [], total: 0 })), getCached: vi.fn(async () => null), patch: vi.fn(), post, del },
  uploadFile: vi.fn(),
  ApiError: class ApiError extends Error {},
}));
vi.mock('@/lib/all-depots', () => ({ fetchAllDepots: async () => [state.depot] }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ customer: { id: 'u-1', role: state.role }, ready: true }) }));
vi.mock('@/components/require-auth', () => ({ RequireAuth: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/dashboard/depots',
  useSearchParams: () => new URLSearchParams(),
}));

import DepotsPage from '@/app/dashboard/depots/page';
import { ConfirmProvider } from '@/components/confirm';
import { LocaleProvider } from '@/lib/locale-context';

const show = async (role: string, over: object) => {
  state.role = role;
  state.depot = {
    id: 'dep-1', code: 'DPT-01', name: 'Depot Menteng', ownershipType: 'WARALABA', ownerId: 'u-1', owners: [], city: 'Jakarta',
    lat: -6.19, lng: 106.84, serviceRadiusKm: 5, deliveryFee: 5000, minOrderAmount: null, operatingHours: {}, holidays: [],
    active: true, closedBy: null, updatedAt: '2026-12-29T01:00:00.000Z', ...over,
  };
  render(
    <LocaleProvider>
      <ConfirmProvider>
        <DepotsPage />
      </ConfirmProvider>
    </LocaleProvider>,
  );
  await screen.findByText('Depot Menteng');
};
const button = (name: RegExp) => screen.queryByRole('button', { name });

beforeEach(() => {
  del.mockReset().mockResolvedValue({});
  // The reroute preview: nobody moves.
  post.mockReset().mockResolvedValue({ affected: 0, unserved: 0 });
});

describe('closing and reopening a depot', () => {
  it('asks the owner before it closes, and "no" closes nothing', async () => {
    await show('FRANCHISE_OWNER', {});
    await userEvent.click(button(/^(Nonaktifkan|Deactivate)$/)!);
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: /^(Batal|Cancel)$/ }));
    expect(del).not.toHaveBeenCalled();

    await userEvent.click(button(/^(Nonaktifkan|Deactivate)$/)!);
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /^(Nonaktifkan|Deactivate)$/ }));
    await waitFor(() => expect(del).toHaveBeenCalledTimes(1));
    expect(String(del.mock.calls[0]![0])).toContain('dep-1');
  });

  it('lets the owner open what an owner closed', async () => {
    await show('FRANCHISE_OWNER', { active: false, closedBy: 'u-1' });
    await userEvent.click(button(/^(Aktifkan|Reactivate)$/)!);
    await waitFor(() => expect(post.mock.calls.some(([url]) => String(url).includes('/reactivate'))).toBe(true));
  });

  it('offers no button for what head office closed, and says who to ask', async () => {
    await show('FRANCHISE_OWNER', { active: false });
    expect(button(/^(Aktifkan|Reactivate)$/)).toBeNull();
    expect(screen.getByText(/ditutup kantor pusat|Head office closed/)).toBeTruthy();
  });

  it('a depot’s manager still has neither button; new depots stay head office’s', async () => {
    await show('MANAGER', {});
    expect(button(/^(Nonaktifkan|Deactivate)$/)).toBeNull();
    expect(button(/depot baru|new depot/i)).toBeNull();
  });
});
