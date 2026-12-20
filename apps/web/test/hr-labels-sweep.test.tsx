// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The HR console printing database values at people.
 *
 *  - CA-1-59: `/hr/adjustments` printed `b.type` and `d.type` raw, so the screen where HR
 *    reviews what was added to and taken off a wage read "CASH_ADVANCE" and "ATTENDANCE".
 *  - CA-1-64: employment history printed `changeType`, which hr-service writes as the raw
 *    field name — "monthlyRate", "depotId" — on the record a payslip dispute is settled from.
 *  - CA-1-63: the employee detail never showed role, depot or exit date, all three of which
 *    are on the response.
 *  - CA-1-74: the check-in result printed its status raw and painted it green whatever it
 *    said — including PENDING, which counts as nothing until HR decides.
 */

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() },
  ApiError: class ApiError extends Error {},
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
  usePathname: () => '/hr',
  useSearchParams: () => new URLSearchParams('id=e1'),
}));
vi.mock('@/lib/use-query-param', () => ({ useQueryParam: () => 'e1' }));
vi.mock('@/components/toast', async () => {
  const actual = await vi.importActual<typeof import('@/components/toast')>('@/components/toast');
  return { ...actual, useToast: () => ({ toast: vi.fn() }) };
});
vi.mock('@/components/confirm', () => ({
  useConfirm: () => ({
    confirm: vi.fn().mockResolvedValue(true),
    askReason: vi.fn().mockResolvedValue('alasan'),
  }),
}));
// The page loads on demand: pick an employee, press Muat. The picker is its own screen's
// concern, so it is stubbed down to something the test can set.
vi.mock('@/components/hr/employee-select', () => ({
  EmployeeSelect: ({ onChange }: { onChange: (v: string) => void }) => (
    <button type="button" onClick={() => onChange('e1')}>
      pilih-karyawan
    </button>
  ),
}));
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({
    depots: [{ id: 'depot-1', name: 'Depot Utama' }],
    scopedId: 'depot-1',
    ready: true,
    error: null,
    reload: vi.fn(),
  }),
}));

import AdjustmentsPage from '@/app/hr/adjustments/page';
import EmployeeDetailPage from '@/app/hr/employees/detail/page';
import RulesPage from '@/app/hr/rules/page';

const EMPLOYEE = {
  id: 'e1',
  employeeCode: 'EMP-001',
  fullName: 'Budi Santoso',
  phone: '0811',
  email: null,
  departmentId: null,
  position: 'Kurir',
  role: 'STAFF_DEPOT',
  depotId: 'depot-1',
  status: 'ACTIVE',
  employmentStatus: 'PERMANENT',
  joinDate: '2025-01-06',
  exitDate: '2026-08-31',
  salaryType: 'MONTHLY',
  dailyRate: null,
  monthlyRate: 4000000,
  bankName: null,
  bankAccount: null,
};

beforeEach(() => {
  get.mockReset().mockResolvedValue([]);
});
afterEach(() => vi.clearAllMocks());

describe('CA-1-59 bonus and deduction types are words', () => {
  it('names a CASH_ADVANCE deduction and an ATTENDANCE bonus', async () => {
    get.mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/bonuses'))
        return Promise.resolve([
          { id: 'b1', employeeId: 'e1', type: 'ATTENDANCE', amount: 100000, note: null, createdAt: '2026-09-01T00:00:00.000Z' },
        ]);
      if (u.includes('/deductions'))
        return Promise.resolve([
          { id: 'd1', employeeId: 'e1', type: 'CASH_ADVANCE', amount: 50000, note: null, createdAt: '2026-09-01T00:00:00.000Z' },
        ]);
      return Promise.resolve([]);
    });
    render(<AdjustmentsPage />);
    await userEvent.click(screen.getByText('pilih-karyawan'));
    await userEvent.click(screen.getByText('hrFix.adjustments.load'));
    // Two matches now, and that is the fix: the list row AND the picker option.
    await waitFor(() =>
      expect(screen.getAllByText(/hrFix\.map\.bonusType\.ATTENDANCE/).length).toBeGreaterThan(1),
    );

    /*
     * The negative assertion this test used to carry was `queryByText(/^CASH_ADVANCE/)`,
     * and it could not fail: `kind` defaults to 'bonus', so the deduction options are
     * never mounted on the default tab. It asserted the absence of the one enum the
     * screen cannot show, and stayed green while the picker above it listed
     * "ATTENDANCE / PERFORMANCE / SALES / DEPOT / MANUAL" in bare English.
     *
     * The role mocked here is HR, which holds `hrAdmin`, so the add form IS rendered —
     * the bare options really were on screen for the whole life of that assertion.
     */
    expect(screen.queryByText('ATTENDANCE')).toBeNull();
    expect(screen.queryByText('PERFORMANCE')).toBeNull();
  });

  it('names the deduction picker too, on the tab that actually mounts it', async () => {
    get.mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/deductions'))
        return Promise.resolve([
          { id: 'd1', employeeId: 'e1', type: 'CASH_ADVANCE', amount: 50000, note: null, createdAt: '2026-09-01T00:00:00.000Z' },
        ]);
      return Promise.resolve([]);
    });
    render(<AdjustmentsPage />);
    // The kind select only exists once a load has happened — the add form is gated on it.
    await userEvent.click(screen.getByText('pilih-karyawan'));
    await userEvent.click(screen.getByText('hrFix.adjustments.load'));
    await waitFor(() => expect(screen.getAllByRole('combobox').length).toBeGreaterThan(0));

    // Then the deduction tab, which the old assertion never opened.
    await userEvent.selectOptions(screen.getAllByRole('combobox')[0]!, 'deduction');
    await waitFor(() =>
      expect(screen.getAllByText(/hrFix\.map\.deductionType\./).length).toBeGreaterThan(0),
    );
    expect(screen.queryByText('CASH_ADVANCE')).toBeNull();
    expect(screen.queryByText('ABSENCE')).toBeNull();
  });

  it('names the bonus type on a saved rule, and in the rule picker', async () => {
    get.mockImplementation((url: string) =>
      String(url).includes('bonus-rules')
        ? Promise.resolve([
            {
              id: 'r1',
              depotId: null,
              bonusType: 'PERFORMANCE',
              name: 'Rajin',
              metric: 'ATTENDANCE_RATE',
              op: 'GTE',
              threshold: 95,
              rewardKind: 'FIXED',
              rewardValue: 100000,
              active: true,
            },
          ])
        : Promise.resolve({ items: [] }),
    );
    render(<RulesPage />);
    await waitFor(() => expect(screen.getByText('Rajin')).toBeTruthy());
    // The badge on the saved rule, and every option in the picker below it.
    expect(screen.queryByText('PERFORMANCE')).toBeNull();
    expect(screen.getAllByText(/hrFix\.map\.bonusType\.PERFORMANCE/).length).toBeGreaterThan(0);
  });
});

describe('CA-1-63 / CA-1-64 the employee detail', () => {
  beforeEach(() => {
    get.mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/history'))
        return Promise.resolve([
          {
            id: 'h1',
            employeeId: 'e1',
            changeType: 'monthlyRate',
            fromValue: { value: '3500000' },
            toValue: { value: '4000000' },
            effectiveDate: '2026-08-01T00:00:00.000Z',
          },
          {
            id: 'h2',
            employeeId: 'e1',
            changeType: 'somethingNewNobodyMapped',
            fromValue: null,
            toValue: null,
            effectiveDate: '2026-08-02T00:00:00.000Z',
          },
          // HR-6: the salary account, as hr-service logs it (the number already masked).
          {
            id: 'h3',
            employeeId: 'e1',
            changeType: 'bankName',
            fromValue: { value: 'BCA' },
            toValue: { value: 'Mandiri' },
            effectiveDate: '2026-08-03T00:00:00.000Z',
          },
          {
            id: 'h4',
            employeeId: 'e1',
            changeType: 'bankAccount',
            fromValue: { value: '••••7890' },
            toValue: { value: '••••3210' },
            effectiveDate: '2026-08-03T00:00:00.000Z',
          },
          // What the service stores is the column's value: a depot uuid, a role code, a JS Date's text.
          {
            id: 'h5',
            employeeId: 'e1',
            changeType: 'depotId',
            fromValue: { value: 'depot-1' },
            toValue: { value: '3f2a9c1e-0b7d-4e55-9a41-6d2f8b7c1a90' },
            effectiveDate: '2026-08-04T00:00:00.000Z',
          },
          {
            id: 'h6',
            employeeId: 'e1',
            changeType: 'role',
            fromValue: { value: 'STAFF_DEPOT' },
            toValue: { value: 'KEPALA_DEPOT' },
            effectiveDate: '2026-08-05T00:00:00.000Z',
          },
          {
            id: 'h7',
            employeeId: 'e1',
            changeType: 'exitDate',
            fromValue: { value: 'Mon Aug 31 2026 00:00:00 GMT+0000 (Coordinated Universal Time)' },
            toValue: { value: 'Tue Sep 15 2026 00:00:00 GMT+0000 (Coordinated Universal Time)' },
            effectiveDate: '2026-08-06T00:00:00.000Z',
          },
        ]);
      if (u.includes('/employees/e1')) return Promise.resolve(EMPLOYEE);
      return Promise.resolve([]);
    });
  });

  it('shows the role, the depot and the exit date the record already carried', async () => {
    render(<EmployeeDetailPage />);
    await waitFor(() => expect(screen.getByText('hrFix.employeeDetail.role')).toBeTruthy());
    expect(screen.getByText('hrFix.employeeDetail.depot')).toBeTruthy();
    expect(screen.getByText('Depot Utama')).toBeTruthy();
    expect(screen.getByText('hrFix.employeeDetail.exitDate')).toBeTruthy();
  });

  it('names a history row by its field, not by its database column', async () => {
    render(<EmployeeDetailPage />);
    await waitFor(() =>
      expect(screen.getByText('hrFix.map.historyChange.monthlyRate')).toBeTruthy(),
    );
  });

  // HR-6: a redirected wage is on the history, so it must read "Nomor rekening", not "bankAccount".
  it('names the salary account fields and shows the masked number as sent', async () => {
    render(<EmployeeDetailPage />);
    await waitFor(() => expect(screen.getByText('hrFix.map.historyChange.bankName')).toBeTruthy());
    expect(screen.getByText('hrFix.map.historyChange.bankAccount')).toBeTruthy();
    expect(screen.queryByText('bankName')).toBeNull();
    expect(screen.queryByText('bankAccount')).toBeNull();
    expect(document.body.textContent).toContain('••••7890 → ••••3210');
  });

  /*
   * The label was already words; the values beside it were not: a depot move printed two uuids,
   * a promotion two role codes, a raise two bare numbers and a leaving day a JS Date's text.
   */
  it('says the values of a history row in words', async () => {
    render(<EmployeeDetailPage />);
    await waitFor(() => expect(screen.getByText('hrFix.map.historyChange.depotId')).toBeTruthy());
    const text = document.body.textContent ?? '';
    // A depot in the switcher is named; one it does not list reads as words, never as its uuid.
    expect(text).toContain('Depot Utama → hrFix.common.depotUnnamed');
    expect(text).not.toContain('3f2a9c1e');
    expect(text).toContain('hq.roles.STAFF_DEPOT → hq.roles.KEPALA_DEPOT');
    expect(text).toContain('Rp 3.500.000 → Rp 4.000.000');
    expect(text).toContain('31 Agu 2026 → 15 Sep 2026');
  });

  it('falls back to the raw name for a field nobody has mapped yet', async () => {
    // hr-service writes whatever is in its TRACKED list; a new entry should show its own
    // name rather than blanking the row. The history is evidence, not decoration.
    render(<EmployeeDetailPage />);
    await waitFor(() => expect(screen.getByText('somethingNewNobodyMapped')).toBeTruthy());
  });
});
