// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, api: { ...actual.api, get, getCached: get } };
});
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u1', role: 'SUPER_ADMIN' }, ready: true, signOut: vi.fn() }),
}));
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({
    depots: [{ id: 'd1', name: 'Depot Satu', code: 'D1' }],
    selected: { id: 'd1', name: 'Depot Satu', code: 'D1' },
    selectedId: 'd1',
    scopedId: 'd1',
    ready: true,
  }),
}));
vi.mock('@/components/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { LocaleProvider } from '@/lib/locale-context';
import AuditPage from '@/app/dashboard/audit/page';

beforeEach(() => get.mockReset());

describe('/dashboard/audit target', () => {
  const entry = (id: string, target: string | null) => ({
    id,
    actorName: 'Kepala',
    actorEmail: null,
    actorRole: 'KEPALA_DEPOT',
    action: 'depot.update',
    target,
    success: true,
    metadata: null,
    createdAt: '2026-12-04T10:42:41Z',
  });

  // The server records the first id in the request path, so most rows carry a bare UUID.
  it('prints a number or a code as the target, and nothing for a bare id', async () => {
    const bareId = '3f2a9c1e-5b7d-4e8a-9c0b-1d2e3f4a5b6c';
    get.mockResolvedValue({
      items: [entry('a-1', bareId), entry('a-2', 'HM-261220-001'), entry('a-3', null)],
      total: 3,
      page: 1,
      limit: 50,
    });
    render(
      <LocaleProvider>
        <AuditPage />
      </LocaleProvider>,
    );

    expect(await screen.findByText(/· HM-261220-001/)).toBeTruthy();
    expect(screen.queryByText(new RegExp(bareId))).toBeNull();
    expect(screen.queryByText(/3f2a9c1e/)).toBeNull();
  });
});

describe('/dashboard/audit shows price and promo changes', () => {
  it('reads the change under the action and badges a promo row as Harga', async () => {
    get.mockResolvedValue({
      items: [
        {
          id: 'a-1',
          actorName: 'Kepala',
          actorEmail: null,
          actorRole: 'KEPALA_DEPOT',
          action: 'promo.rule.updated',
          target: 'PB',
          success: true,
          metadata: { before: { name: 'PB', active: false }, after: { name: 'PB', active: true } },
          createdAt: '2026-12-04T10:42:41Z',
        },
      ],
      total: 1,
      page: 1,
      limit: 50,
    });
    render(
      <LocaleProvider>
        <AuditPage />
      </LocaleProvider>,
    );

    expect(await screen.findByText('Status: Nonaktif → Aktif')).toBeTruthy();
    expect(screen.getByText(/Promo · Aturan diubah/)).toBeTruthy();
    // The chip and the row badge both read "Harga".
    expect(screen.getAllByText('Harga').length).toBe(2);
  });
});
