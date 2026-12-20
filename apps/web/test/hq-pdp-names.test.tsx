// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The PDP desk's page names people in words wherever it lists them: the request queue by the name
 * the server sent, the consent-lag list by name or, for a nameless account, the masked phone, and
 * the export file by name and day. Never the first characters of a customer id.
 */
const { get, post, downloadBlob } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  downloadBlob: vi.fn(),
}));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post },
  ApiError: class extends Error {},
}));
vi.mock('@/lib/csv', async (original) => ({
  ...(await original<typeof import('@/lib/csv')>()),
  downloadBlob,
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

const lagRow = (over: Record<string, unknown>) => ({
  customerId: ID,
  neverAsked: ['PRIVACY'],
  refused: [],
  outdated: [],
  ...over,
});

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  downloadBlob.mockReset();
});
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

/** The queue answers `rows`; the consent-lag report below it answers `lag`. */
const open = (rows: unknown[], lag: unknown[] = []) => {
  get.mockImplementation(async (url: string) =>
    String(url).includes('/consents/report')
      ? { documentVersion: '1', totals: {}, items: lag, nextCursor: null }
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

describe('hq/pdp consent-lag list', () => {
  it('shows the name, or the masked phone for a nameless account, never an id fragment', async () => {
    open(
      [],
      [
        lagRow({ customerName: 'Siti Fiktif', phoneMasked: '+6281******111' }),
        lagRow({ customerId: 'bbbbbbbb-0000-4000-8000-00000000000b', phoneMasked: '+6281******222' }),
      ],
    );
    expect(await screen.findByText('Siti Fiktif')).toBeTruthy();
    expect(screen.getByText('+6281******222')).toBeTruthy();
    // A named account does not also print its phone, and nobody prints an id.
    expect(screen.queryByText('+6281******111')).toBeNull();
    expect(document.body.textContent).not.toContain('3f2a9c1e');
    expect(document.body.textContent).not.toContain('bbbbbbbb');
  });

  it('says so in words when the server sent neither, as an older auth-service does', async () => {
    open([], [lagRow({})]);
    expect(await screen.findByText('tanpa nama')).toBeTruthy();
    expect(document.body.textContent).not.toContain('3f2a9c1e');
  });
});

describe('hq/pdp export download', () => {
  // 03:00 on the 21st in WIB, still the 20th in UTC: the day in the name is the business day.
  const approveAt = async (row: Record<string, unknown>) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-20T20:00:00.000Z') });
    post.mockResolvedValue({ export: { ok: true } });
    open([request(row)]);
    fireEvent.click(await screen.findByRole('button', { name: 'Setujui' }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    return downloadBlob.mock.calls[0]?.[0] as string;
  };

  it('is named after the person and the WIB day, not the customer id', async () => {
    const name = await approveAt({ customerName: 'Budi Fiktif' });
    expect(name).toBe('data-pribadi-budi-fiktif-2026-12-21.json');
    expect(name).not.toContain('3f2a9c1e');
  });

  it('says "pelanggan" when the account has no name', async () => {
    const name = await approveAt({});
    expect(name).toBe('data-pribadi-pelanggan-2026-12-21.json');
    expect(name).not.toContain('3f2a9c1e');
  });
});
