// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/* The daily report and the Insight card no longer close a day: they lead to the closing screen. */
const { get, post, role } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  role: { current: 'KEPALA_DEPOT' },
}));

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, api: { ...actual.api, get, getCached: get, post } };
});
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u1', role: role.current }, ready: true, signOut: vi.fn() }),
}));
vi.mock('@/lib/locale-context', () => ({
  useT: () => ({ t: (k: string) => k, locale: 'id', setLocale: vi.fn() }),
  translate: (k: string) => k,
}));
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({ depots: [{ id: 'd1', name: 'Depot Satu' }], selected: null, scopedId: 'd1', ready: true }),
}));
vi.mock('@/components/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/dashboard/reports',
  useSearchParams: () => new URLSearchParams(),
}));

import ReportsPage from '@/app/dashboard/reports/page';
import { BooksCard } from '@/components/insight/widgets/books';
import { todayWib } from '@/lib/wib';

let dailyClose: unknown;
beforeEach(() => {
  get.mockReset();
  post.mockReset();
  post.mockResolvedValue({});
  role.current = 'KEPALA_DEPOT';
  dailyClose = { close: null, lateEntries: 0, lateAmountIdr: 0 };
  get.mockImplementation(async (url: string) => {
    if (url.includes('/daily-close')) return dailyClose;
    if (url.includes('/monthly-close')) return { close: null, missingDays: [] };
    throw new Error('not served in this test');
  });
});

const href = (name: string) => screen.getByRole('link', { name }).getAttribute('href');
const closingHref = () => `/dashboard/closing?depot=d1&day=${todayWib()}`;

describe('one way to close a day', () => {
  it('the daily report links an open day to the closing screen and posts nothing', async () => {
    render(<ReportsPage />);
    await screen.findByRole('link', { name: 'opsFix.reports.closeBooks' });
    expect(href('opsFix.reports.closeBooks')).toBe(closingHref());
    expect(screen.queryByRole('button', { name: 'opsFix.reports.closeBooks' })).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it('a closed day still says so, links to its report, and head office may still reopen it', async () => {
    role.current = 'SUPER_ADMIN';
    dailyClose = { close: { closedAt: '2026-12-27T14:00:00.000Z', reopenedAt: null }, lateEntries: 0, lateAmountIdr: 0 };
    render(<ReportsPage />);
    expect(await screen.findByText('opsFix.reports.booksClosed')).toBeTruthy();
    expect(href('opsFix.reports.seeClosing')).toBe(closingHref());
    fireEvent.click(screen.getByRole('button', { name: 'opsFix.reports.reopen' }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/depots/api/v1/depots/d1/daily-close/reopen',
        { businessDate: todayWib() },
        true,
      ),
    );
  });

  it("the Insight card's detail link opens the closing screen of the same depot", async () => {
    render(
      <BooksCard
        ctx={
          {
            role: 'KEPALA_DEPOT',
            depotId: 'd1',
            range: { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' },
          } as never
        }
      />,
    );
    await waitFor(() =>
      expect(
        screen.getAllByRole('link').some((a) => a.getAttribute('href') === '/dashboard/closing?depot=d1'),
      ).toBe(true),
    );
  });
});
