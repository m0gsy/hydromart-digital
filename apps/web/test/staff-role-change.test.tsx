// @vitest-environment jsdom
/**
 * Owner decision 24 Dec 2026: SUPER_ADMIN changes the role of a login that has no employee record
 * from its row. An employee's jabatan is changed in HR, so their row keeps the plain badge.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get, patch, confirm, who, hr } = vi.hoisted(() => ({
  get: vi.fn(),
  patch: vi.fn(),
  confirm: vi.fn(),
  who: { role: 'SUPER_ADMIN', off: [] as string[] },
  hr: { linked: [] as string[], down: false },
}));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post: vi.fn(), patch, del: vi.fn() },
  ApiError: class ApiError extends Error {},
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'me', role: who.role }, ready: true }),
}));
vi.mock('@/lib/locale-context', () => ({ useT: () => ({ t: (k: string) => k, locale: 'id' }) }));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/components/confirm', () => ({ useConfirm: () => ({ confirm }) }));
vi.mock('@/lib/use-custom-roles', () => ({
  useCustomRoles: () => [],
  useDisabledRoles: () => new Set(who.off),
}));

import { StaffDirectory, canChangeRole } from '@/components/staff/staff-directory';
import { ApiError } from '@/lib/api';

const admin = { id: 'a1', fullName: 'Akun Kantor', phone: '+620000000001', role: 'SUPER_ADMIN', status: 'ACTIVE' };

beforeEach(() => {
  who.role = 'SUPER_ADMIN';
  who.off = [];
  hr.linked = [];
  hr.down = false;
  patch.mockReset().mockResolvedValue({});
  confirm.mockReset().mockResolvedValue(true);
  get.mockReset().mockImplementation((url: string) => {
    if (url.includes('/employees')) {
      if (hr.down) return Promise.reject(new Error('hr down'));
      return Promise.resolve({ rows: hr.linked.map((authSubjectId) => ({ authSubjectId })), total: hr.linked.length });
    }
    if (url.includes('/staff')) return Promise.resolve({ items: [admin], total: 1, page: 1, limit: 50 });
    return Promise.resolve({ items: [], total: 0 });
  });
});

const draw = async () => {
  render(<StaffDirectory header={() => null} />);
  await screen.findByText('Akun Kantor');
};
const picker = () => screen.findByRole('combobox', { name: 'hq.staff.role' });

describe('changing the role of a login with no employee record', () => {
  it('offers office roles only, asks first, then saves', async () => {
    await draw();
    const select = (await picker()) as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual([
      'DIREKTUR', 'MARKETING', 'FINANCE', 'HR', 'HEAD_OFFICE', 'SUPER_ADMIN',
    ]);
    fireEvent.change(select, { target: { value: 'HEAD_OFFICE' } });
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/auth/api/v1/auth/staff/a1/role', { role: 'HEAD_OFFICE' }, true),
    );
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('does not offer a role that is switched off', async () => {
    who.off = ['MARKETING'];
    await draw();
    expect([...((await picker()) as HTMLSelectElement).options].map((o) => o.value)).not.toContain('MARKETING');
  });

  it('saves nothing when the question is declined', async () => {
    confirm.mockResolvedValue(false);
    await draw();
    fireEvent.change(await picker(), { target: { value: 'HEAD_OFFICE' } });
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(patch).not.toHaveBeenCalled();
  });

  it('shows the refusal of the service on the row', async () => {
    patch.mockRejectedValue(new (ApiError as unknown as new (m: string) => Error)('Akun ini punya data karyawan.'));
    await draw();
    fireEvent.change(await picker(), { target: { value: 'HEAD_OFFICE' } });
    expect((await screen.findByRole('alert')).textContent).toBe('Akun ini punya data karyawan.');
  });

  it.each([
    ['an employee', () => { hr.linked = ['a1']; }],
    ['an unread HR list', () => { hr.down = true; }],
    ['a viewer who is not SUPER_ADMIN', () => { who.role = 'HEAD_OFFICE'; }],
  ])('keeps the plain badge for %s', async (_name, arrange) => {
    arrange();
    await draw();
    await waitFor(() => expect(get.mock.calls.some(([u]) => String(u).includes('/employees'))).toBe(true));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole('combobox', { name: 'hq.staff.role' })).toBeNull();
  });

  it('never for the own row, an owner or a deleted account', () => {
    const me = { id: 'me', role: 'SUPER_ADMIN' } as const;
    const row = { id: 'x', role: 'HEAD_OFFICE', status: 'ACTIVE' } as const;
    expect(canChangeRole(me, row)).toBe(true);
    expect(canChangeRole(me, { ...row, id: 'me' })).toBe(false);
    expect(canChangeRole(me, { ...row, role: 'FRANCHISE_OWNER' })).toBe(false);
    expect(canChangeRole(me, { ...row, status: 'DELETED' })).toBe(false);
    expect(canChangeRole(null, row)).toBe(false);
    expect(canChangeRole({ id: 'me', role: 'HEAD_OFFICE' }, row)).toBe(false);
  });
});
