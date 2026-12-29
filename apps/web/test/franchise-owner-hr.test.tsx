// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * Owner decision 2026-12-29: a franchise owner is the HR desk of the depots they own, with no HR and
 * no head office above them. hr-service holds every call to their depots; this file is the screen half:
 * the forms offer them only what the server will take, and nobody else's form changed.
 */
const { get, post, patch, push, role } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  push: vi.fn(),
  role: { current: 'FRANCHISE_OWNER' },
}));
vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post, patch, del: vi.fn(), put: vi.fn() },
  ApiError: class ApiError extends Error {},
}));
vi.mock('next/navigation', async (orig) => ({
  ...(await orig<typeof import('next/navigation')>()),
  useRouter: () => ({ push, refresh: vi.fn(), back: vi.fn() }),
  usePathname: () => '/hr',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u1', role: role.current }, ready: true, signOut: vi.fn() }),
}));
vi.mock('@/lib/locale-context', () => ({
  useT: () => ({
    t: (k: string, p?: { phone?: string }) => (p?.phone ? `${k}|${p.phone}` : k),
    locale: 'id',
  }),
}));
vi.mock('@/components/require-auth', () => ({
  RequireAuth: ({ children }: { children: unknown }) => children,
}));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/components/confirm', () => ({
  useConfirm: () => ({ confirm: vi.fn().mockResolvedValue(true), askReason: vi.fn() }),
}));
const DEPOT = { id: 'd-own', name: 'Depot Fiktif', code: 'FIK-01' };
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({ depots: [DEPOT], selected: DEPOT, selectedId: null, scopedId: DEPOT.id, ready: true, error: null }),
}));

import OwnerSopPage from '@/app/dashboard/sop/page';
import CalendarPage from '@/app/hr/calendar/page';
import DepartmentsPage from '@/app/hr/departments/page';
import LeaveQueuePage from '@/app/hr/leave/page';
import BonusRulesPage from '@/app/hr/rules/page';
import ShiftPage from '@/app/hr/shift/page';
import { EmployeeForm } from '@/components/hr/employee-form';
import { DECISION_QUEUES } from '@/lib/decision-queues';
import { EMPTY_EMPLOYEE_FORM } from '@/lib/hr';
import { hrNavItems } from '@/lib/hr-nav';
import { canOpenRoute } from '@/lib/route-access';
import { canManageHr, canReadSops, mayEditEmployee, mayTouchHrRow } from '@/lib/roles';

const mine = { depotId: 'd-own', active: true };
const everybodys = { depotId: null, active: true };
const LISTS: [match: string, answer: unknown][] = [
  ['/depots/scope', [DEPOT]],
  ['/depots', { items: [DEPOT, { id: 'd-other', name: 'Depot Lain', code: 'LAIN-01' }] }],
  ['/holidays', [
    { id: 'h1', date: '2027-01-01', name: 'Tahun Baru', ...everybodys },
    { id: 'h2', date: '2027-01-02', name: 'Libur depot', ...mine },
  ]],
  ['/shift-rotations', [
    { id: 'r1', name: 'Pola umum', pattern: {}, ...everybodys },
    { id: 'r2', name: 'Pola depot', pattern: {}, ...mine },
  ]],
  ['/hr-shifts', [
    { id: 's1', name: 'Pagi umum', startTime: '08:00', endTime: '16:00', ...everybodys },
    { id: 's2', name: 'Pagi depot', startTime: '07:00', endTime: '15:00', ...mine },
  ]],
  ['/departments', [
    { id: 'u1', code: 'FIN', name: 'Keuangan', ...everybodys },
    { id: 'u2', code: 'GDG', name: 'Gudang', ...mine },
  ]],
  ['/bonus-rules', [
    { id: 'b1', name: 'Rajin umum', bonusType: 'ATTENDANCE', metric: 'PRESENT_DAYS', op: 'GTE', threshold: 26, rewardKind: 'FIXED', rewardValue: 1, maxIdr: null, ...everybodys },
    { id: 'b2', name: 'Rajin depot', bonusType: 'ATTENDANCE', metric: 'PRESENT_DAYS', op: 'GTE', threshold: 26, rewardKind: 'FIXED', rewardValue: 1, maxIdr: null, ...mine },
  ]],
];

beforeEach(() => {
  role.current = 'FRANCHISE_OWNER';
  get.mockReset().mockImplementation(async (path: string) => {
    const hit = LISTS.find(([m]) => path.includes(m));
    return hit ? hit[1] : { rows: [], total: 0, items: [], effective: {} };
  });
  post.mockReset().mockResolvedValue({});
  patch.mockReset().mockResolvedValue({});
  push.mockReset();
});
afterEach(cleanup);

describe('who may do what', () => {
  it('the owner is HR for their depots, and nobody else gained it', () => {
    expect(canManageHr('FRANCHISE_OWNER')).toBe(true);
    expect(canReadSops('FRANCHISE_OWNER')).toBe(true);
    for (const r of ['CUSTOMER', 'STAFF_DEPOT', 'KEPALA_DEPOT', 'ASSISTANT_SUPERVISOR', 'SUPERVISOR', 'MANAGER', 'FINANCE', 'MARKETING']) {
      expect(canManageHr(r)).toBe(false);
      expect(canReadSops(r)).toBe(false);
      expect(mayTouchHrRow(r, 'd-own')).toBe(false);
    }
  });

  it('a row for every depot is HR’s alone', () => {
    expect(mayTouchHrRow('FRANCHISE_OWNER', 'd-own')).toBe(true);
    expect(mayTouchHrRow('FRANCHISE_OWNER', null)).toBe(false);
    expect(mayTouchHrRow('HR', null)).toBe(true);
  });

  it('edits their own staff, not a manager placed there', () => {
    const e = { role: 'STAFF_DEPOT', authSubjectId: 'acc-1' };
    expect(mayEditEmployee('FRANCHISE_OWNER', e)).toBe(true);
    expect(mayEditEmployee('FRANCHISE_OWNER', { ...e, role: 'MANAGER' })).toBe(false);
    // No jabatan in HR: an old row nobody can sign in with, or a custom role kept only on the login.
    expect(mayEditEmployee('FRANCHISE_OWNER', { role: null, authSubjectId: null })).toBe(true);
    expect(mayEditEmployee('FRANCHISE_OWNER', { ...e, role: null })).toBe(false);
    expect(mayEditEmployee('HR', { ...e, role: 'MANAGER' })).toBe(true);
    expect(mayEditEmployee('MANAGER', e)).toBe(false);
  });

  it('opens the bonus rules, and keeps the network’s settings and trail with HR', () => {
    const rows = (r: string) => hrNavItems(r).map((i) => i.href as string);
    expect(rows('FRANCHISE_OWNER')).toContain('/hr/rules');
    for (const href of ['/hr/settings', '/hr/audit']) {
      expect(rows('FRANCHISE_OWNER')).not.toContain(href);
      expect(canOpenRoute(href, 'FRANCHISE_OWNER')).toBe(false);
      expect(rows('HR')).toContain(href);
      expect(canOpenRoute(href, 'HR')).toBe(true);
    }
    expect(canOpenRoute('/dashboard/sop', 'FRANCHISE_OWNER')).toBe(true);
    expect(canOpenRoute('/dashboard/sop', 'MANAGER')).toBe(false);
  });
});

describe('forms that may name every depot', () => {
  it.each([
    ['holidays and shifts', CalendarPage, /Libur depot/, 'hrFix.calendar.scopeAll', 2],
    ['departments', DepartmentsPage, /Gudang/, 'hrFix.departments.allDepots', 1],
    ['rotations', ShiftPage, 'Pola depot', 'hrFix.shift.allDepots', 1],
    ['bonus rules', BonusRulesPage, /Rajin depot/, 'hrFix.rules.allDepotsGlobal', 1],
  ] as const)('%s: the owner is not offered "every depot", HR still is', async (_what, Page, row, all, n) => {
    render(<Page />);
    await screen.findAllByText(row);
    expect(screen.queryAllByRole('option', { name: all })).toHaveLength(0);
    cleanup();
    role.current = 'HR';
    render(<Page />);
    await screen.findAllByText(row);
    expect(screen.queryAllByRole('option', { name: all })).toHaveLength(n);
  });

  it('sends the owner’s depot without them having to pick it', async () => {
    render(<DepartmentsPage />);
    await screen.findByText(/Gudang/);
    await userEvent.type(screen.getByPlaceholderText('FIN'), 'KSR');
    await userEvent.type(screen.getByPlaceholderText('hrFix.departments.nameHint'), 'Kasir');
    await userEvent.click(screen.getByRole('button', { name: 'hrFix.departments.add' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]![1]).toEqual({ code: 'KSR', name: 'Kasir', depotId: 'd-own' });
  });

  it('puts the buttons on the owner’s own rows only', async () => {
    render(<CalendarPage />);
    await screen.findByText('Libur depot', { exact: false });
    await screen.findByText('Pagi depot');
    // One holiday and one shift are theirs; HR may delete all four.
    expect(screen.getAllByRole('button', { name: 'hrFix.calendar.delete' })).toHaveLength(2);
    cleanup();
    role.current = 'HR';
    render(<CalendarPage />);
    await screen.findByText('Pagi depot');
    expect(screen.getAllByRole('button', { name: 'hrFix.calendar.delete' })).toHaveLength(4);
  });
});

describe('adding an employee', () => {
  const FILLED = {
    ...EMPTY_EMPLOYEE_FORM, fullName: 'Sari', phone: '081100000002', position: 'Kurir', joinDate: '2027-01-01',
    role: 'STAFF_DEPOT' as const, depotId: 'd-own', dailyRate: '100000',
  };
  const options = () => screen.getAllByRole('option').map((o) => o.textContent);

  it('offers the owner their depots and the two depot roles', async () => {
    render(<EmployeeForm initial={EMPTY_EMPLOYEE_FORM} />);
    await screen.findByRole('option', { name: 'Depot Fiktif' });
    expect(options()).not.toContain('Depot Lain');
    expect(options()).toContain('hrFix.map.role.KEPALA_DEPOT');
    expect(options()).not.toContain('hrFix.map.role.MANAGER');
    cleanup();
    role.current = 'HR';
    render(<EmployeeForm initial={EMPTY_EMPLOYEE_FORM} />);
    await screen.findByRole('option', { name: 'Depot Lain' });
    expect(options()).toContain('hrFix.map.role.MANAGER');
  });

  it('reads the number back once, and never asks whose it is', async () => {
    render(<EmployeeForm initial={FILLED} />);
    await userEvent.click(screen.getByRole('button', { name: 'hrFix.employeeForm.addEmployee' }));
    expect(await screen.findByText('hrFix.employeeForm.readBack|081100000002')).toBeTruthy();
    expect(post).not.toHaveBeenCalled();
    expect(get.mock.calls.some(([p]) => String(p).includes('lookup'))).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'hrFix.employeeForm.readBackSave' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![1]).toMatchObject({ depotId: 'd-own', role: 'STAFF_DEPOT' });
    expect(post.mock.calls[0]![1]).not.toHaveProperty('authSubjectId');
  });

  it('asks again when the number changes after it was read back', async () => {
    render(<EmployeeForm initial={FILLED} />);
    await userEvent.click(screen.getByRole('button', { name: 'hrFix.employeeForm.addEmployee' }));
    await screen.findByText('hrFix.employeeForm.readBack|081100000002');
    await userEvent.type(screen.getByDisplayValue('081100000002'), '9');
    expect(screen.queryByRole('button', { name: 'hrFix.employeeForm.readBackSave' })).toBeNull();
  });
});

describe('leave', () => {
  const request = (id: string, status: string) => ({
    id, employeeId: 'e1', employeeName: id, type: 'ANNUAL', status, startDate: '2027-01-04', endDate: '2027-01-05',
    workingDays: 2, reason: 'Keluarga', decisionNote: null,
  });

  it('opens on both stages for the owner, and lets them decide each', async () => {
    get.mockImplementation(async (path: string) =>
      path.includes('PENDING_MANAGER')
        ? { rows: [request('Budi', 'PENDING_MANAGER')], total: 1 }
        : path.includes('PENDING_HR')
          ? { rows: [request('Sari', 'PENDING_HR')], total: 1 }
          : { rows: [], total: 0 },
    );
    render(<LeaveQueuePage />);
    await screen.findByText('Budi');
    await screen.findByText('Sari');
    const approve = screen.getAllByRole('button', { name: 'hrFix.leave.approve' });
    expect(approve).toHaveLength(2);
    await userEvent.click(approve[0]!);
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(String(patch.mock.calls[0]![0])).toContain('/Budi/manager-decision');
  });

  it('counts both stages for the owner, one for HR and one for a manager', async () => {
    const leave = DECISION_QUEUES.find((q) => q.key === 'leave')!;
    get.mockImplementation(async (path: string) => ({ total: path.includes('PENDING_HR') ? 2 : 3 }));
    await expect(leave.count!('FRANCHISE_OWNER', null)).resolves.toBe(5);
    await expect(leave.count!('HR', null)).resolves.toBe(2);
    await expect(leave.count!('MANAGER', null)).resolves.toBe(3);
  });
});

describe('SOPs', () => {
  it('lists them for the owner inside their own console, with nothing to write', async () => {
    get.mockResolvedValue([
      { id: 'sop-1', title: 'Isi ulang galon', createdAt: '2026-11-01T00:00:00.000Z', versionCount: 1, current: null, upcoming: null },
    ]);
    render(<OwnerSopPage />);
    await screen.findByText('Isi ulang galon');
    expect(screen.getByText('hq.sop.detail').closest('a')!.getAttribute('href')).toBe('/dashboard/sop/detail?id=sop-1');
    expect(screen.queryByText('hq.sop.add')).toBeNull();
    cleanup();
    role.current = 'MANAGER';
    render(<OwnerSopPage />);
    expect(screen.queryByText('Isi ulang galon')).toBeNull();
  });
});
