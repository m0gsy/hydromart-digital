// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

/*
 * Flow 6a (plan PR-6): "/hq/notifications (saat ini tanpa tujuan sama sekali) memakai tujuan
 * dan filter jenis". Its rows were plain text, and the feed had no kinds to filter by.
 */

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, api: { ...actual.api, get, getCached: get, post: vi.fn().mockResolvedValue({}) } };
});
const who = vi.hoisted(() => ({ role: 'SUPER_ADMIN' }));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u-1', role: who.role }, ready: true }),
}));
vi.mock('@/lib/locale-context', () => ({
  useT: () => ({ t: (k: string) => k, locale: 'id', setLocale: vi.fn() }),
  translate: (k: string) => k,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/hq/notifications',
  useSearchParams: () => new URLSearchParams(),
}));

import HqNotificationsPage from '@/app/hq/notifications/page';

const row = (id: string, event: string, destination: string | null) => ({
  id,
  event,
  destination,
  message: `pesan ${id}`,
  status: 'SENT',
  readAt: null,
  createdAt: '2026-11-20T01:00:00.000Z',
});

afterEach(() => {
  get.mockReset();
  who.role = 'SUPER_ADMIN';
});

describe('/hq/notifications', () => {
  it('links a row to its screen (an approval on the desktop console) and filters by kind', async () => {
    get.mockResolvedValue([
      row('n-1', 'APPROVAL_REQUESTED', '/m/manager/approvals/detail?id=a-1'),
      row('n-2', 'STOCK_LOW', '/dashboard/inventory?low=1&depot=d-1'),
      row('n-3', 'BROADCAST', null),
    ]);
    render(<HqNotificationsPage />);

    // The whole row is the link now (title, text and time), so the name is matched, not equalled.
    const approval = await screen.findByRole('link', { name: /notifications\.events\.APPROVAL_REQUESTED/ });
    expect(approval.getAttribute('href')).toBe('/dashboard/approvals/detail?id=a-1');
    expect(screen.getByRole('link', { name: /notifications\.events\.STOCK_LOW/ }).getAttribute('href')).toBe(
      '/dashboard/inventory?low=1&depot=d-1',
    );
    // No destination: not a link. The row opens the alert in full instead (a button).
    expect(screen.queryByRole('link', { name: /notifications\.events\.BROADCAST/ })).toBeNull();
    expect(screen.getByRole('button', { name: /notifications\.events\.BROADCAST/ })).toBeTruthy();

    // A chip asks the server for its own kind (the newest fifty are not always that kind) and then shows it.
    fireEvent.click(screen.getByRole('button', { name: 'opsFix.notif.filterStock' }));
    await screen.findByText('pesan n-2');
    expect(screen.queryByText('pesan n-1')).toBeNull();
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(1));
    expect(String(get.mock.calls.at(-1)![0])).toContain('events=');
    expect(String(get.mock.calls.at(-1)![0])).toContain('STOCK_LOW');
  });

  it('opens an alert in full when its row has no screen, and offers the next page when the page was full', async () => {
    get.mockResolvedValue(
      Array.from({ length: 50 }, (_, i) => row(`n-${i}`, 'BROADCAST', null)),
    );
    render(<HqNotificationsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /pesan n-0/ }));
    // The detail sheet shows the full text, the kind and the time.
    expect((await screen.findAllByText('pesan n-0')).length).toBeGreaterThan(1);
    // A full page may have another behind it.
    expect(screen.getByRole('button', { name: 'common.loadMore' })).toBeTruthy();
  });

  // Review: a reader refused the screen gets text, not a link; an empty kind says so; with
  // everything read there is no "mark all read" and the unread chip says nothing is unread.
  it('keeps a refused screen as text, and says why a filtered list is empty', async () => {
    who.role = 'CUSTOMER';
    get.mockResolvedValue([{ ...row('n-2', 'STOCK_LOW', '/dashboard/inventory?low=1'), readAt: '2026-11-20T02:00:00.000Z' }]);
    render(<HqNotificationsPage />);
    await screen.findByText('pesan n-2');
    expect(screen.queryByRole('link', { name: /notifications\.events\.STOCK_LOW/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'hq.notifications.markAll' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'opsFix.notif.filterUnread' }));
    expect(await screen.findByText('opsFix.notif.noUnread')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'opsFix.notif.filterCourier' }));
    expect(await screen.findByText('hq.notifications.emptyFilter')).toBeTruthy();
  });
});
