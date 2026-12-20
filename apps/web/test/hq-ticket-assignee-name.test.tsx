// @vitest-environment jsdom
//
// The ticket queue named its assignee by the full account id (a 36-character UUID). It reads the
// name admin-service resolved, and says so in words when there is none.
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, getCached } = vi.hoisted(() => ({ get: vi.fn(), getCached: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get, getCached, post: vi.fn(), put: vi.fn() },
  ApiError: class extends Error {},
}));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/hq/tickets',
  useSearchParams: () => new URLSearchParams(),
}));

import { LocaleProvider } from '@/lib/locale-context';
import HqTicketsPage from '@/app/hq/tickets/page';

const ASSIGNEE_ID = 'aaaaaaaa-1111-4111-8111-111111111111';

const ticket = (over: Record<string, unknown> = {}) => ({
  id: 'tkt-1',
  subject: 'Galon bocor saat diterima',
  customerRef: 'Ibu Fiktif',
  customerPhone: '0812-0000-0000',
  orderRef: null,
  depotRef: null,
  priority: 'MEDIUM',
  status: 'ASSIGNED',
  assigneeId: ASSIGNEE_ID,
  createdAt: '2026-09-09T02:00:00.000Z',
  messages: [],
  ...over,
});

beforeEach(() => {
  get.mockReset();
  getCached.mockReset().mockResolvedValue({ items: [], total: 0, page: 1, limit: 100 });
});
afterEach(() => vi.clearAllMocks());

describe('/hq/tickets names the assignee', () => {
  it('shows the name, never the account id', async () => {
    get.mockResolvedValue([ticket({ assigneeName: 'Budi Fiktif' })]);
    render(<HqTicketsPage />, { wrapper: LocaleProvider });
    expect(await screen.findByText(/Ditugaskan: Budi Fiktif/)).toBeTruthy();
    expect(screen.queryByText(new RegExp(ASSIGNEE_ID))).toBeNull();
  });

  it('says so in words when the account could not be named', async () => {
    get.mockResolvedValue([ticket({ assigneeName: null })]);
    render(<HqTicketsPage />, { wrapper: LocaleProvider });
    expect(await screen.findByText(/Ditugaskan: Pengguna tidak dikenal/)).toBeTruthy();
    expect(screen.queryByText(new RegExp(ASSIGNEE_ID))).toBeNull();
  });

  it('still says unassigned for a ticket nobody holds', async () => {
    get.mockResolvedValue([ticket({ assigneeId: null, assigneeName: null, status: 'OPEN' })]);
    render(<HqTicketsPage />, { wrapper: LocaleProvider });
    expect(await screen.findByText(/Belum ditugaskan/)).toBeTruthy();
  });
});
