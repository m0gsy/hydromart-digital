// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The depot referral screen names its top referrers: the server's name, or words with the rank
 * ("Pelanggan ke-1"). It never prints characters of a customer id, which nobody can read.
 */
const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() },
  ApiError: class extends Error {},
}));
vi.mock('@/lib/locale-context', () => ({
  useT: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    locale: 'id',
  }),
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u1', role: 'MANAGER' }, ready: true }),
}));
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({ scopedId: 'd-1', selectedId: 'd-1', depots: [], ready: true }),
}));
vi.mock('@/components/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import ReferralPage from '@/app/dashboard/referral/page';

const ID_A = '3f2a9c1e-0000-4000-8000-00000000000a';
const ID_B = '9d8c7b6a-0000-4000-8000-00000000000b';
const ID_C = 'b1b2b3b4-0000-4000-8000-00000000000c';

function serve(topReferrers: unknown[]) {
  get.mockResolvedValue({
    depotId: 'd-1',
    invited: 9,
    qualified: 4,
    conversionPct: 44,
    pointsAwarded: 2000,
    topReferrers,
  });
}

beforeEach(() => get.mockReset());

describe('dashboard referral: top referrers', () => {
  it('shows the name the server sent', async () => {
    serve([{ customerId: ID_A, customerName: 'Budi Fiktif', referralCount: 3, pointsEarned: 1500 }]);
    render(<ReferralPage />);
    expect(await screen.findByText('Budi Fiktif')).toBeTruthy();
    // The avatar carries the initials of the name.
    expect(screen.getByText('BF')).toBeTruthy();
  });

  it('shows a masked phone as it came, and the rank in the avatar instead of digits', async () => {
    serve([{ customerId: ID_A, customerName: '0812****0000', referralCount: 2, pointsEarned: 1000 }]);
    render(<ReferralPage />);
    expect(await screen.findByText('0812****0000')).toBeTruthy();
    expect(screen.getByText('1')).toBeTruthy();
  });

  it('says "customer no. N" when there is no name, and never prints id characters', async () => {
    serve([
      { customerId: ID_A, customerName: null, referralCount: 3, pointsEarned: 1500 },
      // An older server sends no customerName at all.
      { customerId: ID_B, referralCount: 2, pointsEarned: 1000 },
      { customerId: ID_C, customerName: '', referralCount: 1, pointsEarned: 500 },
    ]);
    const { container } = render(<ReferralPage />);
    expect(await screen.findByText('dashC.referral.customerRank:{"n":1}')).toBeTruthy();
    expect(screen.getByText('dashC.referral.customerRank:{"n":2}')).toBeTruthy();
    expect(screen.getByText('dashC.referral.customerRank:{"n":3}')).toBeTruthy();
    const text = (container.textContent ?? '').toLowerCase();
    for (const id of [ID_A, ID_B, ID_C]) {
      expect(text).not.toContain(id.slice(0, 6));
    }
  });
});
