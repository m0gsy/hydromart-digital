// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * "Laporan closing semua depot" on /hq/profile: the switch that tells an account of every depot
 * that closes its day and of the 22:00 list. It is off until its owner turns it on, and it is
 * offered only to an account that can open the report the notification leads to.
 */

const { get, put } = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
const auth = { customer: null as { id: string; role: string; fullName: string; phone: string; email: null } | null };

vi.mock('@/lib/api', () => ({ api: { get, put }, ApiError: class extends Error {} }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ customer: auth.customer, ready: true }) }));
vi.mock('@/lib/theme-context', () => ({ useTheme: () => ({ resolved: 'light', toggle: vi.fn() }) }));
vi.mock('@/components/dashboard/ops-push', () => ({ DevicePushRow: () => null }));

import { LocaleProvider } from '@/lib/locale-context';
import { ToastProvider } from '@/components/toast';
import HqProfilePage from '@/app/hq/profile/page';

const EVENTS = [
  { id: 'criticalSla', push: true, email: true, wa: false },
  { id: 'closingDigest', push: false, email: false, wa: false },
];
const LABEL = 'Laporan closing semua depot';

const open = (role: string) => {
  auth.customer = { id: 'a-1', role, fullName: 'Akun Satu', phone: '0800', email: null };
  return render(
    <LocaleProvider>
      <ToastProvider>
        <HqProfilePage />
      </ToastProvider>
    </LocaleProvider>,
  );
};

beforeEach(() => {
  get.mockResolvedValue({ events: EVENTS });
  put.mockImplementation(async (_url: string, body: { events: typeof EVENTS }) => body);
});
afterEach(() => vi.clearAllMocks());

describe('the closing digest switch on /hq/profile', () => {
  it('is offered to an account that closes days, off until turned on, and saves beside the other switches', async () => {
    open('DIREKTUR');
    const push = await screen.findByRole('switch', { name: `${LABEL} · Push` });
    expect(push.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(push);
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0]?.[1]).toEqual({
      events: [EVENTS[0], { id: 'closingDigest', push: true, email: false, wa: false }],
    });
  });

  it('is not offered to an account that cannot open the closing report, and its stored row is still saved', async () => {
    open('FINANCE');
    const other = await screen.findByRole('switch', { name: 'SLA depot di bawah ambang · Email' });
    expect(screen.queryByText(LABEL)).toBeNull();

    fireEvent.click(other);
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    // The hidden row travels with the save: hiding a switch never drops what was stored for it.
    expect(put.mock.calls[0]?.[1]).toEqual({
      events: [{ id: 'criticalSla', push: true, email: false, wa: false }, EVENTS[1]],
    });
  });
});
