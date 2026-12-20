// @vitest-environment jsdom
/**
 * The depot's churn list and a customer's detail card printed the risk band the forecast service
 * computes as its code ("HIGH"). Both say it in words now, and the HQ churn page, which asked the
 * insight dashboard's lazily loaded strings for the same words and so printed a dictionary key
 * unless that dashboard had been opened first, reads them from the same shared place.
 */
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('@/lib/api', () => ({ api: { get, getCached: get }, ApiError: class extends Error {} }));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u-1', role: 'MANAGER' }, ready: true }),
}));
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({ selectedId: 'd-1', selected: { id: 'd-1', name: 'Depot Satu', code: 'D1' } }),
}));
vi.mock('@/components/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import ChurnPage from '@/app/dashboard/churn/page';
import { LocaleProvider } from '@/lib/locale-context';

const row = (name: string, riskBand: 'LOW' | 'MEDIUM' | 'HIGH') => ({
  customerId: `c-${name}`,
  customerName: name,
  lastOrderAt: '2026-11-01T00:00:00.000Z',
  orderCount: 3,
  daysSince: 50,
  riskScore: 0.5,
  riskBand,
});

beforeEach(() => get.mockReset());
afterEach(() => vi.clearAllMocks());

describe('depot churn list: the risk band in words', () => {
  it('says "Risiko tinggi", "Risiko sedang" and "Risiko rendah", never HIGH, MEDIUM or LOW', async () => {
    get.mockResolvedValue({
      customers: [row('Ayu', 'HIGH'), row('Bayu', 'MEDIUM'), row('Cici', 'LOW')],
    });
    render(
      <LocaleProvider>
        <ChurnPage />
      </LocaleProvider>,
    );

    expect(await screen.findByText('Risiko tinggi')).toBeTruthy();
    expect(screen.getByText('Risiko sedang')).toBeTruthy();
    expect(screen.getByText('Risiko rendah')).toBeTruthy();
    expect(screen.queryByText('HIGH')).toBeNull();
    expect(screen.queryByText('MEDIUM')).toBeNull();
    expect(screen.queryByText('LOW')).toBeNull();
  });
});
