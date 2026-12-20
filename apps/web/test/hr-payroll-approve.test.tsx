// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * HR-3 — approving is approving the slip as it was on screen.
 *
 * A regenerate keeps a slip DRAFT while it rewrites every number, so the approver who opened the
 * slip before it was regenerated would have approved figures they never saw. The screen now sends
 * back the `updatedAt` it was shown; the server refuses (409 STALE_WRITE) when the slip has moved,
 * and the screen's job is to say so and show the slip again, not to keep a button that would
 * approve the old numbers.
 */

const { get, post, toast, FakeApiError } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  toast: vi.fn(),
  FakeApiError: class extends Error {
    constructor(
      public readonly status: number,
      message: string,
      public readonly code?: string,
    ) {
      super(message);
    }
  },
}));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post, patch: vi.fn(), put: vi.fn(), del: vi.fn() },
  ApiError: FakeApiError,
  getBlob: vi.fn(),
}));
vi.mock('@/lib/locale-context', () => ({
  useT: () => ({
    t: (k: string, v?: Record<string, unknown>) => (v ? `${k}:${Object.values(v).join('/')}` : k),
    locale: 'id',
  }),
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u1', role: 'HR' }, ready: true, signOut: vi.fn() }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/hr/payroll/detail',
  useSearchParams: () => new URLSearchParams('id=pr-1'),
}));
vi.mock('@/lib/use-query-param', () => ({ useQueryParam: () => 'pr-1' }));
vi.mock('@/components/toast', async () => {
  const actual = await vi.importActual<typeof import('@/components/toast')>('@/components/toast');
  return { ...actual, useToast: () => ({ toast }) };
});
vi.mock('@/components/confirm', () => ({
  useConfirm: () => ({ confirm: vi.fn().mockResolvedValue(true) }),
}));
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({ depots: [], scopedId: null, ready: true, error: null, reload: vi.fn() }),
}));

import PayrollDetailPage from '@/app/hr/payroll/detail/page';
import { endpoints } from '@/lib/endpoints';

const SHOWN = '2026-12-01T03:00:00.000Z';
const DRAFT = {
  id: 'pr-1',
  employeeId: 'e1',
  employeeName: 'Budi',
  periodMonth: '2026-11',
  status: 'DRAFT',
  gross: 4250000,
  net: 4000000,
  totalBonus: 250000,
  totalDeduction: 500000,
  presentDays: 22,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: SHOWN,
  approvedAt: null,
  paidAt: null,
  items: [],
};

const approveButton = () => screen.findByRole('button', { name: 'hrFix.payrollDetail.approve' });

beforeEach(() => {
  get.mockReset().mockResolvedValue(DRAFT);
  post.mockReset().mockResolvedValue({});
  toast.mockReset();
});
afterEach(() => vi.clearAllMocks());

describe('HR-3: approving the version on screen', () => {
  it('sends the updatedAt the slip was shown with, and reloads the slip once it is approved', async () => {
    const user = userEvent.setup();
    render(<PayrollDetailPage />);
    await user.click(await approveButton());

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith(
      endpoints.hr.approvePayroll('pr-1'),
      { seenUpdatedAt: SHOWN },
      true,
    );
    await waitFor(() => expect(toast).toHaveBeenCalledWith('hrFix.payrollDetail.approved'));
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(1));
  });

  it('a slip that changed since is not approved: it says so in words, and shows the slip again', async () => {
    post.mockRejectedValue(
      new FakeApiError(409, 'Data ini sudah diubah orang lain sejak Anda membukanya.', 'STALE_WRITE'),
    );
    const user = userEvent.setup();
    render(<PayrollDetailPage />);
    const readsBefore = get.mock.calls.length;
    await user.click(await approveButton());

    // The screen's own wording, from the dictionary, not the server's sentence.
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith('hrFix.payrollDetail.approveStale', 'error'),
    );
    // And it went back to the server: the slip on screen is the one that can be approved now.
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(readsBefore));
  });

  it('leaves every other refusal in the server’s own words, with no reload', async () => {
    post.mockRejectedValue(
      new FakeApiError(409, 'Hanya payroll DRAFT yang bisa disetujui (saat ini PAID)', 'CONFLICT'),
    );
    const user = userEvent.setup();
    render(<PayrollDetailPage />);
    await user.click(await approveButton());
    const reads = get.mock.calls.length;

    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        'Hanya payroll DRAFT yang bisa disetujui (saat ini PAID)',
        'error',
      ),
    );
    expect(get.mock.calls.length).toBe(reads);
  });

  it('says plainly that it failed when the error is not one the server sent', async () => {
    post.mockRejectedValue(new TypeError('Failed to fetch'));
    const user = userEvent.setup();
    render(<PayrollDetailPage />);
    await user.click(await approveButton());

    await waitFor(() => expect(toast).toHaveBeenCalledWith('hrFix.payrollDetail.failed', 'error'));
  });

  it('sends no body with the other actions: regenerate is unchanged', async () => {
    const user = userEvent.setup();
    render(<PayrollDetailPage />);
    await user.click(await screen.findByRole('button', { name: 'hrFix.payrollDetail.regenerate' }));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith(endpoints.hr.regeneratePayroll('pr-1'), undefined, true);
  });
});
