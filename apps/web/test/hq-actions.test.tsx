// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const { downloadXlsx, downloadCsv } = vi.hoisted(() => ({
  downloadXlsx: vi.fn(),
  downloadCsv: vi.fn(),
}));
const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post },
  ApiError: class ApiError extends Error {},
}));
vi.mock('@/lib/xlsx', () => ({ downloadXlsx }));
vi.mock('@/lib/csv', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  downloadCsv,
}));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast }) }));

import { formatDateTime } from '@/lib/format';
import { LocaleProvider } from '@/lib/locale-context';
import HqAuditPage from '@/app/hq/audit/page';
import HqChurnPage from '@/app/hq/churn/page';

const renderPage = (node: React.ReactElement): void => {
  render(<LocaleProvider>{node}</LocaleProvider>);
};

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  downloadXlsx.mockReset();
  downloadCsv.mockReset();
  toast.mockReset();
  post.mockResolvedValue({ id: 'camp-1' });
});
afterEach(() => vi.clearAllMocks());

/*
 * These two buttons said the work had happened and did nothing. A toast is the only
 * feedback either produced, so from the operator's side a re-engagement campaign that was
 * never created is indistinguishable from one that was.
 */
describe('hq/audit export', () => {
  const ENTRY = {
    id: 'a-1',
    actorName: 'Sari',
    actorEmail: 's@x.id',
    actorRole: 'SUPER_ADMIN',
    target: 'depot-1',
    action: 'depot.update',
    createdAt: new Date().toISOString(),
  };

  it('writes a real workbook from the rows on screen', async () => {
    get.mockResolvedValue({ items: [ENTRY], total: 1, page: 1, limit: 100 });
    const user = userEvent.setup();
    renderPage(<HqAuditPage />);

    await user.click(await screen.findByRole('button', { name: /Ekspor|Export/i }));

    expect(downloadXlsx).toHaveBeenCalledTimes(1);
    const [fileName, , body] = downloadXlsx.mock.calls[0] ?? [];
    expect(String(fileName)).toMatch(/\.xlsx$/);
    // Words and the WIB clock, not the role code and the UTC ISO string.
    expect(body).toEqual([
      ['Sari', 'Super admin', 'depot-1', 'depot.update', '', formatDateTime(ENTRY.createdAt), 'Perubahan', ''],
    ]);
  });

  // The prod 4 Dec row: a promo switched on. The screen read "Promo · rule diubah · PB" and no more.
  const PROMO = {
    ...ENTRY,
    id: 'a-2',
    target: 'Jatiwaringin · PB',
    action: 'promo.rule.updated',
    metadata: {
      before: { name: 'PB', active: false },
      after: { name: 'PB', active: true },
      ruleId: 'r1',
      depotId: 'd1',
    },
  };

  it('shows what a promo change was, in its own column', async () => {
    get.mockResolvedValue({ items: [PROMO], total: 1, page: 1, limit: 100 });
    renderPage(<HqAuditPage />);

    expect(await screen.findByRole('columnheader', { name: 'Perubahan' })).toBeTruthy();
    expect(screen.getByText('Status: Nonaktif → Aktif')).toBeTruthy();
    expect(screen.getByText('Promo · Aturan diubah')).toBeTruthy();
  });

  it('carries the column into the export, lines joined by "; "', async () => {
    const two = {
      ...PROMO,
      metadata: { before: { name: 'PB', active: false }, after: { name: 'PB2', active: true } },
    };
    get.mockResolvedValue({ items: [two], total: 1, page: 1, limit: 100 });
    const user = userEvent.setup();
    renderPage(<HqAuditPage />);

    await user.click(await screen.findByRole('button', { name: /Ekspor|Export/i }));

    const [, headers, body] = downloadXlsx.mock.calls[0] ?? [];
    expect(headers).toEqual(['Pelaku', 'Peran', 'Objek', 'Aksi', 'Perubahan', 'Waktu', 'Jenis', 'Dari mana']);
    expect(body).toEqual([
      [
        'Sari',
        'Super admin',
        'Jatiwaringin · PB',
        'promo.rule.updated',
        'Nama: PB → PB2; Status: Nonaktif → Aktif',
        formatDateTime(ENTRY.createdAt),
        'Perubahan',
        '',
      ],
    ]);
  });

  // The server records the first id in the request path, so most rows carry a bare UUID.
  const BARE_ID = '3f2a9c1e-5b7d-4e8a-9c0b-1d2e3f4a5b6c';

  it('reads the role in words and drops a bare-id target on screen, keeping a code', async () => {
    get.mockResolvedValue({
      items: [
        { ...ENTRY, id: 'a-1', target: BARE_ID },
        { ...ENTRY, id: 'a-2', actorName: 'Dewi', actorRole: 'HEAD_OFFICE', target: 'HM-261220-001' },
      ],
      total: 2,
      page: 1,
      limit: 100,
    });
    renderPage(<HqAuditPage />);

    expect(await screen.findByText('HM-261220-001')).toBeTruthy();
    expect(screen.queryByText(BARE_ID)).toBeNull();
    expect(screen.getByText('Super admin')).toBeTruthy();
    expect(screen.getByText('Head office')).toBeTruthy();
    expect(screen.queryByText('SUPER_ADMIN')).toBeNull();
    expect(screen.queryByText('HEAD_OFFICE')).toBeNull();
  });

  it('keeps the target id in the file, where an investigator greps for it', async () => {
    get.mockResolvedValue({ items: [{ ...ENTRY, target: BARE_ID }], total: 1, page: 1, limit: 100 });
    const user = userEvent.setup();
    renderPage(<HqAuditPage />);

    await user.click(await screen.findByRole('button', { name: /Ekspor|Export/i }));

    expect(downloadXlsx.mock.calls[0]?.[2]?.[0]?.[2]).toBe(BARE_ID);
  });

  it('writes the time on the WIB clock, not as a UTC ISO string', async () => {
    // 01:03 UTC is 08:03 WIB.
    get.mockResolvedValue({
      items: [{ ...ENTRY, createdAt: '2026-12-20T01:03:00.000Z' }],
      total: 1,
      page: 1,
      limit: 100,
    });
    const user = userEvent.setup();
    renderPage(<HqAuditPage />);

    await user.click(await screen.findByRole('button', { name: /Ekspor|Export/i }));

    const time = String(downloadXlsx.mock.calls[0]?.[2]?.[0]?.[5]);
    expect(time).not.toContain('T01:03');
    expect(time).toMatch(/08[.:]03/);
  });

  // An export of nothing is a file the reader has to open to discover is empty.
  it('refuses to write an empty file', async () => {
    get.mockResolvedValue({ items: [], total: 0, page: 1, limit: 100 });
    const user = userEvent.setup();
    renderPage(<HqAuditPage />);

    await user.click(await screen.findByRole('button', { name: /Ekspor|Export/i }));
    expect(downloadXlsx).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.anything(), 'error');
  });
});

describe('hq/churn re-engage', () => {
  const AT_RISK = {
    customerId: 'c-1',
    customerName: 'Bima',
    lastOrderAt: '2026-05-01T00:00:00.000Z',
    orderCount: 4,
    daysSince: 90,
    riskScore: 0.8,
    riskBand: 'HIGH',
  };

  it('creates and sends a real one-customer campaign', async () => {
    get.mockResolvedValue({ customers: [AT_RISK] });
    const user = userEvent.setup();
    renderPage(<HqChurnPage />);

    await user.click(await screen.findByRole('button', { name: /Re-engage|Hubungi/i }));

    const [createPath, createBody] = post.mock.calls[0] ?? [];
    expect(createPath).toBe('/crm/api/v1/campaigns');
    // `customerIds`, not an explicit recipient list: this screen has no phone number, and
    // the customer directory is what turns the id into a reachable one.
    expect(createBody).toMatchObject({ segment: { customerIds: ['c-1'] } });
    // A draft nobody dispatches is the same dead button one layer down.
    expect(post.mock.calls[1]?.[0]).toBe('/crm/api/v1/campaigns/camp-1/send');
  });

  describe('a customer with no name', () => {
    const UNNAMED = {
      ...AT_RISK,
      customerId: '3f2a9c1e-0000-4000-8000-00000000000a',
      customerName: null,
    };

    it('is listed in words, not as characters of the id', async () => {
      get.mockResolvedValue({ customers: [UNNAMED] });
      renderPage(<HqChurnPage />);

      expect(await screen.findByText('Pelanggan tanpa nama')).toBeTruthy();
      expect(document.body.textContent).not.toContain('3f2a9c1e');
    });

    it('gets a campaign named for the risk band and the day, never for the id', async () => {
      get.mockResolvedValue({ customers: [UNNAMED] });
      const user = userEvent.setup();
      renderPage(<HqChurnPage />);

      await user.click(await screen.findByRole('button', { name: /Re-engage|Hubungi/i }));

      const body = post.mock.calls[0]?.[1] as { name: string };
      expect(body.name).toMatch(/^Reaktivasi — pelanggan risiko tinggi, \d/);
      expect(body.name).not.toContain('3f2a9c1e');
    });
  });
});
