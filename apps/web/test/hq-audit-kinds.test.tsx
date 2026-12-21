// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The trail records who changed, who was refused, who opened and who downloaded what. One screen answers
 * all four: it opens on what was changed and what was refused, a tap adds the rest, a name is one person's
 * whole activity, and each row says when (the exact WIB clock) and from where.
 */
const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, patch: vi.fn(), post: vi.fn() },
  ApiError: class ApiError extends Error {},
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u-1', role: 'SUPER_ADMIN' } }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/hq/audit',
  useSearchParams: () => new URLSearchParams(),
}));

import HqAuditPage from '@/app/hq/audit/page';
import { ToastProvider } from '@/components/toast';
import { LocaleProvider } from '@/lib/locale-context';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'e1',
  actorId: 'u-7',
  actorName: 'Rahmat',
  actorEmail: null,
  actorRole: 'KEPALA_DEPOT',
  target: null,
  action: 'depots.price-overrides',
  success: true,
  metadata: null,
  kind: 'CHANGE',
  longKeep: true,
  ip: '203.0.113.9',
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
  createdAt: '2026-12-21T05:30:00.000Z',
  ...over,
});
const page = (items: unknown[]) => ({ items, total: items.length, page: 1, limit: 100 });

const renderPage = () =>
  render(
    <LocaleProvider>
      <ToastProvider>
        <HqAuditPage />
      </ToastProvider>
    </LocaleProvider>,
  );
const lastUrl = () => String(get.mock.calls.at(-1)![0]);

beforeEach(() => {
  get.mockReset().mockResolvedValue(page([row()]));
});

describe('the head-office audit screen', () => {
  it('opens on what was changed and what was refused, and a tap adds the rest', async () => {
    renderPage();
    await screen.findByText('Rahmat');
    expect(decodeURIComponent(lastUrl())).toContain('kind=CHANGE,REFUSED');

    await userEvent.click(screen.getByRole('button', { name: 'Dibuka' }));
    await waitFor(() => expect(decodeURIComponent(lastUrl())).toContain('kind=CHANGE,REFUSED,VIEW'));
    await userEvent.click(screen.getByRole('button', { name: 'Diunduh' }));
    await waitFor(() => expect(decodeURIComponent(lastUrl())).toContain('DOWNLOAD'));
    expect(screen.getByRole('button', { name: 'Dibuka' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps the courier position pings out of sight until somebody asks for them', async () => {
    renderPage();
    await screen.findByText('Rahmat');
    expect(decodeURIComponent(lastUrl())).not.toContain('TRACK');
    await userEvent.click(screen.getByRole('button', { name: 'Posisi kurir' }));
    await waitFor(() => expect(decodeURIComponent(lastUrl())).toContain('TRACK'));
  });

  it('puts back what it opened on with one tap', async () => {
    renderPage();
    await screen.findByText('Rahmat');
    await userEvent.click(screen.getByRole('button', { name: 'Masuk' }));
    await waitFor(() => expect(decodeURIComponent(lastUrl())).toContain('LOGIN'));
    await userEvent.click(await screen.findByRole('button', { name: 'Reset filter' }));
    await waitFor(() => expect(decodeURIComponent(lastUrl())).toContain('kind=CHANGE,REFUSED'));
    expect(decodeURIComponent(lastUrl())).not.toContain('LOGIN');
  });

  it("shows one person's whole activity when their name is pressed, and lets go again", async () => {
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Rahmat' }));
    await waitFor(() => expect(lastUrl()).toContain('actorId=u-7'));
    expect(await screen.findByText('Hanya kegiatan Rahmat')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Semua orang' }));
    await waitFor(() => expect(lastUrl()).not.toContain('actorId'));
  });

  it('says what the row is, where it came from and exactly when (WIB)', async () => {
    get.mockResolvedValue(
      page([row({ kind: 'REFUSED', success: false }), row({ id: 'e2', kind: 'DOWNLOAD', ip: null, userAgent: null })]),
    );
    renderPage();
    await screen.findAllByText('Rahmat');
    const table = screen.getByRole('table');
    expect(within(table).getByText('Ditolak')).toBeTruthy();
    expect(within(table).getByText('Diunduh')).toBeTruthy();
    expect(within(table).getByText('203.0.113.9')).toBeTruthy();
    expect(within(table).getByText(/Chrome\/131/)).toBeTruthy();
    // 05:30 UTC is 12:30 in Jakarta.
    expect(within(table).getAllByText(/12\.30|12:30/).length).toBeGreaterThan(0);
  });

  it('reads a row from before the kinds existed as a change', async () => {
    get.mockResolvedValue(page([row({ kind: undefined, ip: undefined, userAgent: undefined })]));
    renderPage();
    await screen.findByText('Rahmat');
    // The column is called "Perubahan" too: the header and the badge.
    expect(within(screen.getByRole('table')).getAllByText('Perubahan')).toHaveLength(2);
  });
});
