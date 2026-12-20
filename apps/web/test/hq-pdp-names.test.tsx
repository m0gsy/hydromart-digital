// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The personal-data request queue names the customer in each row: the name the server sent, or
 * words, never the first characters of the customer id. (The consent-lag list further down the
 * same page is id-only on purpose, by privacy design, and is not touched here.)
 */
const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post: vi.fn() },
  ApiError: class extends Error {},
}));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/components/confirm', () => ({
  useConfirm: () => ({ confirm: async () => true, askReason: vi.fn() }),
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u1', role: 'SUPER_ADMIN' }, ready: true }),
}));

import { LocaleProvider } from '@/lib/locale-context';
import HqPdpPage from '@/app/hq/pdp/page';

const ID = '3f2a9c1e-0000-4000-8000-00000000000a';

const request = (over: Record<string, unknown>) => ({
  id: 'r-1',
  customerId: ID,
  customerName: null,
  customerIsStaff: false,
  type: 'EXPORT',
  status: 'PENDING',
  reason: null,
  requestedAt: '2026-12-20T03:00:00.000Z',
  ...over,
});

beforeEach(() => get.mockReset());
afterEach(() => vi.clearAllMocks());

/** The queue answers `rows`; the consent-lag report below it answers an empty page. */
const open = (rows: unknown[]) => {
  get.mockImplementation(async (url: string) =>
    String(url).includes('/consents/report')
      ? { documentVersion: '1', totals: {}, items: [], nextCursor: null }
      : rows,
  );
  return render(<HqPdpPage />, { wrapper: LocaleProvider });
};

describe('hq/pdp request queue', () => {
  it('shows the customer by name when the server has one', async () => {
    open([request({ customerName: 'Budi Fiktif' })]);
    expect(await screen.findByText(/Budi Fiktif/)).toBeTruthy();
  });

  it('says the customer has no name, in words, and never prints id characters', async () => {
    open([request({})]);
    expect(await screen.findByText(/Pelanggan tanpa nama/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('3f2a9c1e');
  });
});
