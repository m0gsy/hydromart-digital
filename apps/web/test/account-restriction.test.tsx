// @vitest-environment jsdom
//
// F-019. UU PDP gives a person the right to have their data left alone without being deleted. Head office
// decides the request; ending it is theirs alone, so the screen must offer exactly one of the two.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post, del } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), del: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: vi.fn().mockResolvedValue([]), post, del },
  ApiError: class extends Error {},
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({
    customer: { id: 'c-1', role: 'CUSTOMER', fullName: 'Wahyu', phone: '081234567890' },
    ready: true,
    signOut: vi.fn(),
  }),
}));
vi.mock('@/lib/cart-context', () => ({ useCart: () => ({ bump: vi.fn(), apply: vi.fn(), count: 0 }) }));
vi.mock('@/lib/location-context', () => ({ useLocation: () => ({ location: null }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/account',
  useSearchParams: () => new URLSearchParams(),
}));

import { LocaleProvider } from '@/lib/locale-context';
import { endpoints } from '@/lib/endpoints';
import { id } from '@/lib/dictionaries/id';
import { ToastProvider } from '@/components/toast';
import AccountPage from '@/app/account/page';

const words = id.account.privacyData;
let since: string | null = null;

beforeEach(() => {
  since = null;
  post.mockReset().mockResolvedValue({});
  del.mockReset().mockImplementation(async () => {
    since = null;
    return {};
  });
  get.mockReset().mockImplementation(async (path: string) => {
    if (path === endpoints.pdp.myRestriction) return { since };
    if (path.includes('/loyalty/me')) return { pointsBalance: 0, lifetimePoints: 0, tier: 'BRONZE' };
    if (path.includes('/profile/notifications')) return {};
    return [];
  });
});

async function openSheet() {
  render(
    <LocaleProvider>
      <ToastProvider>
        <AccountPage />
      </ToastProvider>
    </LocaleProvider>,
  );
  await userEvent.click(await screen.findByText(words.title));
}

describe('limiting how my data is used', () => {
  it('says what it means before asking, then files the request', async () => {
    await openSheet();
    await userEvent.click(await screen.findByRole('button', { name: words.requestRestrict }));
    expect(post).not.toHaveBeenCalled();

    const message = await screen.findByText(words.restrictConfirm);
    const dialog = message.closest('[role="dialog"],[role="alertdialog"]') as HTMLElement;
    await userEvent.click(within(dialog).getByRole('button', { name: words.requestRestrict }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![1]).toMatchObject({ type: 'RESTRICT' });
  });

  it('shows since when it has been in force, and lets only its owner end it', async () => {
    since = '2026-12-29T03:00:00.000Z';
    await openSheet();
    const end = await screen.findByRole('button', { name: words.endRestriction });
    expect(screen.queryByRole('button', { name: words.requestRestrict })).toBeNull();

    await userEvent.click(end);
    expect(del).toHaveBeenCalledWith(endpoints.pdp.myRestriction, true);
    // Back to the offer, from what the server now says rather than from what was clicked.
    expect(await screen.findByRole('button', { name: words.requestRestrict })).toBeTruthy();
  });
});
