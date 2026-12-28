import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AuthenticatedUser } from '@hydromart/platform';

import { Bonus, Deduction, Employee, Payroll } from '../../prisma/generated/client';
import { DAILY_GALLON_BONUS_LABEL } from '../../src/domain/daily-sales-bonus';
import { TerTable } from '../../src/domain/statutory';
import { GALLON_BONUS_LIKE } from '../../src/infrastructure/prisma/ai-read.prisma.repository';
import { HrConfigService } from '../../src/config/hr-config.service';
import { PayrollService } from '../../src/application/services/payroll.service';
import { EmployeeService } from '../../src/application/services/employee.service';
import {
  PayrollRepository,
  PayrollWithItems,
  PayrollWrite,
} from '../../src/application/ports/payroll.repository';
import {
  AttendanceRepository,
  AttendanceSummary,
} from '../../src/application/ports/attendance.repository';
import {
  BonusRepository,
  DeductionRepository,
} from '../../src/application/ports/adjustment.repository';

const user: AuthenticatedUser = { sub: 'hr', role: 'HR' as never, phone: null, depotId: null };
/** HR-3: the `updatedAt` an approver's screen showed, as the approve route receives it. */
const SEEN = '2026-08-03T02:00:00.000Z';

class FakePayrollRepo implements PayrollRepository {

  /**
   * December's reconciliation reads the year off the employee's earlier payslips. A fake
   * just states the answer: tests that care set `ytd`, and everything else gets a year
   * with nothing in it, which is what a first-December employee actually has.
   */
  ytd = { grossIdr: 0, bpjsIdr: 0, withheldIdr: 0, months: 0 };
  async pph21YearToDate(): Promise<{
    grossIdr: number;
    bpjsIdr: number;
    withheldIdr: number;
    months: number;
    unapprovedMonths?: number;
  }> {
    return this.ytd;
  }
  existing: PayrollWithItems | null = null;
  byId: PayrollWithItems | null = null;
  lastWrite?: PayrollWrite;
  regenerated = false;
  status?: string;
  async findByEmployeeAndPeriod(): Promise<PayrollWithItems | null> {
    return this.existing;
  }
  async findById(): Promise<PayrollWithItems | null> {
    return this.byId;
  }
  async create(data: PayrollWrite): Promise<PayrollWithItems> {
    this.lastWrite = data;
    return { id: 'p1', status: 'DRAFT', ...data } as unknown as PayrollWithItems;
  }
  async regenerate(_id: string, data: PayrollWrite): Promise<PayrollWithItems> {
    this.lastWrite = data;
    this.regenerated = true;
    return { id: 'p1', status: 'DRAFT', ...data } as unknown as PayrollWithItems;
  }
  /** HR-3: the version the approve write was told to require. */
  seenUpdatedAt?: Date;
  async setStatus(
    _id: string,
    _from: never,
    status: never,
    _stamp?: unknown,
    seenUpdatedAt?: Date,
  ): Promise<PayrollWithItems> {
    this.status = status;
    this.seenUpdatedAt = seenUpdatedAt;
    return { ...(this.byId as PayrollWithItems), status };
  }
  /** HR-9: the real one takes the employee's lock first; here the guard simply runs before the write. */
  async approveUnderLock(
    id: string,
    _employeeId: string,
    stamp: unknown,
    seenUpdatedAt: Date,
    guard: () => Promise<void>,
  ): Promise<PayrollWithItems> {
    await guard();
    return this.setStatus(id, 'DRAFT' as never, 'APPROVED' as never, stamp, seenUpdatedAt);
  }
  /** D4: no earlier payslip took anything, unless a test says otherwise. */
  repaid = new Map<string, number>();
  async deductedBySourceRefBefore(): Promise<Map<string, number>> {
    return this.repaid;
  }
  // HR-9: the loan line is priced against every other period's approved slips.
  async deductedBySourceRefElsewhere(): Promise<Map<string, number>> {
    return this.repaid;
  }
  lastListFilter?: Parameters<PayrollRepository['list']>[0];
  rows: Payroll[] = [];
  async list(filter: Parameters<PayrollRepository['list']>[0]) {
    this.lastListFilter = filter;
    return { rows: this.rows as (Payroll & { employeeName: string | null })[], total: this.rows.length };
  }
}

function build(opts: {
  employee: Partial<Employee>;
  summary?: AttendanceSummary;
  bonuses?: Partial<Bonus>[];
  deductions?: Partial<Deduction>[];
  repo?: FakePayrollRepo;
  absenceRate?: number;
  weeklyOff?: string;
  holidayDates?: string[];
  /** M24-17: clocked minutes per attended day (+ SOP: minutes late on that day). */
  workedMinutes?: { workDate: string; workingMinutes: number | null; lateMinutes?: number }[];
  overtimePct?: number;
  overtimeOffDayPct?: number;
  /** D2 unpaid break, both weekdays at once; omitted = the shipped 60/90. */
  breakMinutes?: number;
  /** The rota HR built: shift assignments + the shifts/rotations they name (CA-1-38). */
  shifts?: import('../../src/application/ports/shift.repository').ShiftRepository;
  /** Depot SOP daily gallon bonus ladder; '' (the default) = feature off. */
  gallonTiers?: string;
  /** Gallons the depot sold per local day; null = order-service unavailable. */
  dailyGallons?: Record<string, number> | null;
  /** Depot SOP tiered late fines, "telat1,telat2,tidakAbsen"; '' = the old flat rate. */
  lateFineStaff?: string;
  lateFineManager?: string;
  notifications?: import('../../src/application/ports/notification.port').NotificationPort;
  lateTier2After?: number;
  absentAfter?: number;
  /** A whole SalesPort double, for asserting the call was (or was not) made. */
  salesPort?: import('../../src/application/ports/sales.port').SalesPort;
  /** The PMK 168/2023 table; omitted = none loaded, the annualised method (what most tests pin). */
  terTable?: TerTable;
}) {
  const repo = opts.repo ?? new FakePayrollRepo();
  const attendance: AttendanceRepository = {
    countPunches: async () => 0,
    countPendingOlderThan: async () => 0,
    // HR-4: payroll never sweeps photos; the retention route does.
    photosBefore: async () => [],
    clearPhotosBefore: async () => 0,
    findByEmployeeAndDate: async () => null,
    findById: async () => null,
    upsertManual: async () => ({}) as never,
    noteIntegrity: async () => {},
    patchStatus: async () => ({}) as never,
    // CA-1-24: the correction trail is readable now; payroll never asks for it.
    listAdjustments: async () => [],
    recordAdjustment: async () => undefined,
    summary: async () =>
      opts.summary ?? { presentDays: 0, lateDays: 0, leaveDays: 0, pendingDays: 0 },
    summaryMany: async () => new Map(),
    // The franchise owner's summary: payroll never asks for it.
    summaryByDepot: async () => [],
    listWorkedMinutes: async () =>
      (opts.workedMinutes ?? []).map((d) => ({
        workDate: new Date(`${d.workDate}T00:00:00.000Z`),
        workingMinutes: d.workingMinutes,
        lateMinutes: d.lateMinutes ?? 0,
      })),
    create: async () => ({}) as never,
    patchCheckOut: async () => ({}) as never,
    list: async () => ({ rows: [], total: 0 }),
  };
  const bonuses: BonusRepository = {
    create: async () => ({}) as Bonus,
    listByEmployeePeriod: async () => (opts.bonuses ?? []) as Bonus[],
    findById: async () => null,
    delete: async () => undefined,
  };
  const deductions: DeductionRepository = {
    create: async () => ({}) as Deduction,
    listByEmployeePeriod: async () => (opts.deductions ?? []) as Deduction[],
    findById: async () => null,
    delete: async () => undefined,
  };
  const employees = {
    getById: async () =>
      ({ id: 'e1', depotId: 'd1', salaryType: 'DAILY', ...opts.employee }) as Employee,
    findByIdInternal: async () =>
      ({ id: 'e1', depotId: 'd1', salaryType: 'DAILY', ...opts.employee }) as Employee,
  } as unknown as EmployeeService;
  const config = {
    lateDeductionAmount: () => 10000,
    dailyRateTraining: () => 30000,
    absenceDeductionAmount: () => opts.absenceRate ?? 0,
    weeklyOffDays: () => opts.weeklyOff ?? '',
    standardWorkingMinutes: () => 480,
    // D2's shipped defaults. Tests that want the old "the break is paid" behaviour pass 0.
    breakMinutes: (isFriday: boolean) => opts.breakMinutes ?? (isFriday ? 90 : 60),
    overtimeMultiplierPct: () => opts.overtimePct ?? 150,
    overtimeOffDayMultiplierPct: () => opts.overtimeOffDayPct ?? 200,
    dailySalesBonusTiers: () => opts.gallonTiers ?? '',
    tenureRaiseLadder: () => '',
    thrPeriodMonth: () => '',
    lateFineCsv: (isDepotManager: boolean) =>
      (isDepotManager ? opts.lateFineManager : opts.lateFineStaff) ?? '',
    lateTier2AfterMinutes: () => opts.lateTier2After ?? 0,
    absentAfterMinutes: () => opts.absentAfter ?? 0,
    // Q-13: the real statutory defaults, not zeroes. Fixtures without a BPJS number or a
    // PTKP status deduct nothing anyway (enrolment gates BPJS, PTKP gates PPh 21), so the
    // existing assertions are untouched — while a test that DOES enrol someone gets the
    // lawful numbers rather than a convenient fiction.
    pph21TerTable: () => opts.terTable ?? {},
    employerRates: (d?: string | null) => (d === 'd1' ? { healthEmployerPct: 6 } : {}),
    statutoryRates: () => ({
      healthEmployeePct: 1,
      healthCeilingIdr: 12_000_000,
      jhtEmployeePct: 2,
      jpEmployeePct: 1,
      jpCeilingIdr: 10_547_400,
      occupationalCostPct: 5,
      occupationalCostCapIdr: 500_000,
      noNpwpSurchargePct: 20,
    }),
  } as unknown as HrConfigService;
  const holidays = {
    listDates: async () => opts.holidayDates ?? [],
  } as unknown as import('../../src/application/ports/holiday.repository').HolidayRepository;
  const sales =
    opts.salesPort ??
    (opts.dailyGallons === undefined
      ? undefined
      : ({
          depotSales: async () => null,
          depotDailyGallons: async () =>
            opts.dailyGallons === null ? null : new Map(Object.entries(opts.dailyGallons!)),
        } as import('../../src/application/ports/sales.port').SalesPort));
  return {
    repo,
    svc: new PayrollService(
      repo,
      attendance,
      bonuses,
      deductions,
      employees,
      config,
      holidays,
      undefined,
      undefined,
      sales,
      undefined,
      opts.shifts,
      undefined,
      undefined,
      undefined,
      opts.notifications,
    ),
  };
}

describe('PayrollService.generate', () => {
  it('DAILY base = dailyRate × presentDays; net folds bonus and deductions', async () => {
    const { repo, svc } = build({
      employee: { salaryType: 'DAILY', dailyRate: 50000 as never },
      summary: { presentDays: 20, lateDays: 2, leaveDays: 0, pendingDays: 0 },
      bonuses: [{ id: 'b1', type: 'MANUAL', amount: 100000 as never, note: 'THR' }],
      deductions: [{ id: 'd1', type: 'CASH_ADVANCE', amount: 50000 as never, note: 'Kasbon' }],
    });
    await svc.generate(user, 'e1', '2026-07');
    const w = repo.lastWrite!;
    expect(w.gross).toBe(1_000_000); // 50k × 20
    expect(w.totalBonus).toBe(100_000);
    expect(w.totalDeduction).toBe(20_000 + 50_000); // late 2×10k + kasbon 50k
    expect(w.net).toBe(1_000_000 + 100_000 - 70_000);
    expect(w.items.filter((i) => i.kind === 'DEDUCTION')).toHaveLength(2);
  });

  // Q-13: net used to be gross + bonus − (lateness, absence, manual rows, loans). No
  // BPJS, no PPh 21 — so every payslip overstated take-home pay and the company
  // under-withheld tax it is on the hook for.
  describe('statutory deductions', () => {
    const enrolled = {
      salaryType: 'MONTHLY' as const,
      monthlyRate: 5_000_000 as never,
      bpjsKes: '0001234567890',
      bpjsTk: '9987654321',
      ptkpStatus: 'TK0' as never,
      npwp: '09.254.294.3-407.000',
    };

    it('withholds BPJS and PPh 21, and takes them out of net', async () => {
      const { repo, svc } = build({
        employee: enrolled,
        summary: { presentDays: 31, lateDays: 0, leaveDays: 0, pendingDays: 0 },
      });
      await svc.generate(user, 'e1', '2026-07');
      const w = repo.lastWrite!;

      expect(w.items.filter((i) => i.kind === 'DEDUCTION').map((i) => [i.label, i.amount])).toEqual(
        [
          ['BPJS Kesehatan (karyawan)', 50_000],
          ['BPJS JHT (karyawan)', 100_000],
          ['BPJS Jaminan Pensiun (karyawan)', 50_000],
          ['PPh 21', 2_500],
        ],
      );
      expect(w.gross).toBe(5_000_000);
      expect(w.totalDeduction).toBe(202_500);
      expect(w.net).toBe(5_000_000 - 202_500);
    });

    it('stores the employer BPJS memo, priced on the employee depot rates', async () => {
      const { repo, svc } = build({
        employee: enrolled,
        summary: { presentDays: 31, lateDays: 0, leaveDays: 0, pendingDays: 0 },
      });
      await svc.generate(user, 'e1', '2026-07');
      const w = repo.lastWrite!;
      // depot d1 pays 6% employer Kesehatan in the fixture (see employerRates); 5jt gross.
      expect(w.employerMemo).toEqual({
        ratesDepotId: 'd1',
        lines: [{ label: 'BPJS Kesehatan (perusahaan)', amountIdr: 300_000 }],
      });
      // A memo, never a payslip line: net and deductions are untouched.
      expect(w.totalDeduction).toBe(202_500);
      expect(w.items.some((i) => i.label.includes('perusahaan'))).toBe(false);
    });

    it('deducts nothing statutory for an employee enrolled in neither scheme', async () => {
      const { repo, svc } = build({
        employee: { ...enrolled, bpjsKes: null as never, bpjsTk: null as never },
        summary: { presentDays: 31, lateDays: 0, leaveDays: 0, pendingDays: 0 },
      });
      await svc.generate(user, 'e1', '2026-07');
      // PPh 21 still applies — it is tax, not a scheme — and is HIGHER, because the
      // employee has no BPJS contributions to offset against it.
      const lines = repo.lastWrite!.items.filter((i) => i.kind === 'DEDUCTION');
      expect(lines.map((i) => i.label)).toEqual(['PPh 21']);
      expect(lines[0].amount).toBeGreaterThan(2_500);
    });

    it('withholds no tax when the employee has no PTKP status on file', async () => {
      const { repo, svc } = build({
        employee: { ...enrolled, ptkpStatus: null as never },
        summary: { presentDays: 31, lateDays: 0, leaveDays: 0, pendingDays: 0 },
      });
      await svc.generate(user, 'e1', '2026-07');
      const labels = repo.lastWrite!.items.filter((i) => i.kind === 'DEDUCTION').map((i) => i.label);
      expect(labels).not.toContain('PPh 21');
      expect(labels).toHaveLength(3); // the three BPJS lines still apply
    });

    // The regulated base is gross (base + allowances), not the running total: a lateness
    // deduction does not reduce the wage BPJS is reckoned on.
    it('reckons BPJS on gross, not on gross minus the lateness deduction', async () => {
      const { repo, svc } = build({
        employee: enrolled,
        summary: { presentDays: 31, lateDays: 3, leaveDays: 0, pendingDays: 0 },
      });
      await svc.generate(user, 'e1', '2026-07');
      const health = repo
        .lastWrite!.items.find((i) => i.label === 'BPJS Kesehatan (karyawan)')!;
      expect(health.amount).toBe(50_000); // 1% of 5.000.000, unchanged by the 30.000 late cut
    });

    /*
     * HR-7: PPh 21 is reckoned on the month's WHOLE gross (PP 58/2023, PMK 168/2023): irregular income
     * is part of the month it is received in. The base of BPJS stays the fixed wage.
     */
    describe('HR-7: the PPh 21 base takes in the bonus lines', () => {
      // TK0 is category A: 1% of a month's gross up to 5.000.000, 2% above it.
      const ter: TerTable = {
        A: [
          { upToIdr: 5_000_000, rate: 0.01 },
          { upToIdr: Number.POSITIVE_INFINITY, rate: 0.02 },
        ],
      };
      const month = { presentDays: 31, lateDays: 0, leaveDays: 0, pendingDays: 0 };
      const amountOf = (repo: FakePayrollRepo, label: string): number | undefined =>
        repo.lastWrite!.items.find((i) => i.label === label)?.amount;
      const bpjsOf = (repo: FakePayrollRepo) =>
        repo.lastWrite!.items.filter((i) => i.label.startsWith('BPJS ')).map((i) => [i.label, i.amount]);

      it('reads the TER rate off the gross with the bonus in it, and leaves BPJS on the fixed wage', async () => {
        const plain = build({ employee: enrolled, summary: month, terTable: ter });
        await plain.svc.generate(user, 'e1', '2026-07');
        const paid = build({
          employee: enrolled,
          summary: month,
          terTable: ter,
          bonuses: [{ id: 'b1', type: 'MANUAL', amount: 1_000_000 as never, note: 'Bonus' }],
        });
        await paid.svc.generate(user, 'e1', '2026-07');

        // 5.000.000 is in the 1% band. With a 1.000.000 bonus the month's gross is 6.000.000: the 2% band.
        expect(amountOf(plain.repo, 'PPh 21')).toBe(50_000);
        expect(amountOf(paid.repo, 'PPh 21')).toBe(120_000);
        // BPJS is the same three lines either way (a 6.000.000 base would have been 60.000 / 120.000 / 60.000).
        expect(bpjsOf(paid.repo)).toEqual(bpjsOf(plain.repo));
        expect(bpjsOf(paid.repo)).toHaveLength(3);
        // gross stays the fixed wage: the P&L and the depot split read it as base + allowances.
        expect(paid.repo.lastWrite).toMatchObject({ gross: 5_000_000, totalBonus: 1_000_000 });
      });

      it('counts overtime as part of the base like any other bonus line', async () => {
        // MONTHLY 4.464.000 / (31 x 480) = 300 a minute: a 600 minute Monday is 540 paid, 60 over, x 1.5.
        const worked = [{ workDate: '2026-07-06', workingMinutes: 600 }];
        const { repo, svc } = build({
          employee: { ...enrolled, monthlyRate: 4_464_000 as never },
          summary: month,
          workedMinutes: worked,
          // The overtime (27.000) takes the month's gross from 4.464.000 over this 4.480.000 line.
          terTable: { A: [{ upToIdr: 4_480_000, rate: 0.01 }, { upToIdr: Number.POSITIVE_INFINITY, rate: 0.02 }] },
        });
        await svc.generate(user, 'e1', '2026-07');
        expect(amountOf(repo, 'PPh 21')).toBe(Math.round(4_491_000 * 0.02));
      });

      it('taxes the bonus in its month under the annualised method too, when no TER table is loaded', async () => {
        const plain = build({ employee: enrolled, summary: month });
        await plain.svc.generate(user, 'e1', '2026-07');
        const paid = build({
          employee: enrolled,
          summary: month,
          bonuses: [{ id: 'b1', type: 'MANUAL', amount: 1_000_000 as never, note: 'Bonus' }],
        });
        await paid.svc.generate(user, 'e1', '2026-07');
        // 30.000 a year on the wage is 2.500 a month. The bonus added once: 61.000.000 - 3.050.000 -
        // 2.400.000 - 54.000.000 = 1.550.000 taxable, 77.500 tax, so the month also withholds 47.500.
        expect(amountOf(plain.repo, 'PPh 21')).toBe(2_500);
        expect(amountOf(paid.repo, 'PPh 21')).toBe(50_000);
        expect(bpjsOf(paid.repo)).toEqual(bpjsOf(plain.repo));
      });

      it("puts December's own bonus into the year's gross, as the earlier months' already are", async () => {
        const run = async (bonuses: { id: string; type: 'MANUAL'; amount: never; note: string }[]) => {
          const { repo, svc } = build({ employee: enrolled, summary: month, bonuses });
          // Eleven months of 5.000.000 behind it (the repository's year to date adds bonus lines in too).
          repo.ytd = { grossIdr: 55_000_000, bpjsIdr: 2_200_000, withheldIdr: 0, months: 11 };
          await svc.generate(user, 'e1', '2025-12');
          return amountOf(repo, 'PPh 21');
        };
        // 60.000.000 - 3.000.000 biaya jabatan - 2.400.000 BPJS - 54.000.000 PTKP = 600.000, at 5%.
        expect(await run([])).toBe(30_000);
        // A 6.000.000 bonus makes December's gross 11.000.000: biaya jabatan hits its 500.000 cap, so
        // 66.000.000 - 3.250.000 - 2.400.000 - 54.000.000 = 6.350.000, at 5%.
        expect(
          await run([{ id: 'b1', type: 'MANUAL', amount: 6_000_000 as never, note: 'THR' }]),
        ).toBe(317_500);
      });
    });
  });

  it('pays overtime above the standard shift as a BONUS line (M24-17)', async () => {
    // 31 July 2026 days, no weekly-off, no holiday → 31 working days.
    // MONTHLY 4,464,000 / (31 × 480) = 300 per minute.
    //
    // D2 (owner decision, 2 September 2026): 60 minutes of the day are unpaid break — 90 on
    // a Friday — deducted from any day of 6 hours or more. 2026-07-06 is a Monday, so 600
    // worked minutes are 540 paid: 60 over the standard shift, not 120.
    // 60 × 300 × 1.5 = 27,000.
    const { repo, svc } = build({
      employee: { salaryType: 'MONTHLY', monthlyRate: 4_464_000 as never },
      summary: { presentDays: 20, lateDays: 0, leaveDays: 0, pendingDays: 0 },
      workedMinutes: [{ workDate: '2026-07-06', workingMinutes: 600 }],
    });
    await svc.generate(user, 'e1', '2026-07');
    const line = repo.lastWrite!.items.find((i) => i.label.startsWith('Lembur'));
    expect(line).toMatchObject({ kind: 'BONUS', amount: 27_000 });
    expect(line!.label).toContain('hari kerja 1j');
  });

  it('pays every worked minute on a national holiday, at the off-day rate (M24-17)', async () => {
    // 2026-07-17 is a holiday → all 300 worked minutes are overtime at 2×.
    // 300 × 300/min × 2 = 180,000.
    const { repo, svc } = build({
      employee: { salaryType: 'MONTHLY', monthlyRate: 4_320_000 as never },
      summary: { presentDays: 20, lateDays: 0, leaveDays: 0, pendingDays: 0 },
      holidayDates: ['2026-07-17'],
      workedMinutes: [{ workDate: '2026-07-17', workingMinutes: 300 }],
    });
    await svc.generate(user, 'e1', '2026-07');
    const line = repo.lastWrite!.items.find((i) => i.label.startsWith('Lembur'));
    // 30 working days after the holiday is excluded → 4,320,000/(30×480) = 300/min.
    expect(line).toMatchObject({ kind: 'BONUS', amount: 180_000 });
    expect(line!.label).toContain('hari libur 5j');
  });

  it('treats a weekly-off day the same as a holiday (M24-17)', async () => {
    // 2026-07-05 is a Sunday; weeklyOff '0' makes it an off day.
    const { repo, svc } = build({
      employee: { salaryType: 'DAILY', dailyRate: 96_000 as never },
      summary: { presentDays: 10, lateDays: 0, leaveDays: 0, pendingDays: 0 },
      weeklyOff: '0',
      workedMinutes: [{ workDate: '2026-07-05', workingMinutes: 240 }],
    });
    await svc.generate(user, 'e1', '2026-07');
    // DAILY: 96,000/480 = 200/min. 240 × 200 × 2 = 96,000.
    expect(repo.lastWrite!.items.find((i) => i.label.startsWith('Lembur'))).toMatchObject({
      amount: 96_000,
    });
  });

  it('adds no overtime line when nobody worked past the standard shift (M24-17)', async () => {
    const { repo, svc } = build({
      employee: { salaryType: 'MONTHLY', monthlyRate: 4_000_000 as never },
      summary: { presentDays: 20, lateDays: 0, leaveDays: 0, pendingDays: 0 },
      workedMinutes: [{ workDate: '2026-07-06', workingMinutes: 470 }],
    });
    await svc.generate(user, 'e1', '2026-07');
    expect(repo.lastWrite!.items.some((i) => i.label.startsWith('Lembur'))).toBe(false);
  });

  // Depot SOP §1: bonus target penjualan harian, paid in full per attended day.
  describe('daily gallon-target bonus', () => {
    const SOP = '120:15000,150:20000,180:30000,200:50000,225:75000,250:100000,300:150000';
    const daily = { salaryType: 'DAILY' as const, dailyRate: 60_000 as never };
    const attended = [
      { workDate: '2026-07-01', workingMinutes: 480 },
      { workDate: '2026-07-02', workingMinutes: 480 },
      { workDate: '2026-07-03', workingMinutes: 480 },
    ];

    it('pays the reached tier for every attended day and names the day count', async () => {
      const { repo, svc } = build({
        employee: daily,
        summary: { presentDays: 3, lateDays: 0, leaveDays: 0, pendingDays: 0 },
        workedMinutes: attended,
        gallonTiers: SOP,
        dailyGallons: { '2026-07-01': 130, '2026-07-02': 205, '2026-07-03': 100 },
      });
      await svc.generate(user, 'e1', '2026-07');
      const line = repo.lastWrite!.items.find((i) => i.label.startsWith('Bonus target harian'));
      // 130 gal → 15.000; 205 gal → 50.000; 100 gal → below the ladder, nothing.
      expect(line).toMatchObject({ kind: 'BONUS', amount: 65_000 });
      expect(line!.label).toBe('Bonus target harian (2 hari)');
      // the AI read API finds this line by the writer's own constant, through a LIKE on it
      expect(line!.label.startsWith(DAILY_GALLON_BONUS_LABEL)).toBe(true);
      // LIKE 'prefix%': the label must start with everything before the trailing wildcard
      expect(GALLON_BONUS_LIKE.endsWith('%')).toBe(true);
      expect(line!.label.startsWith(GALLON_BONUS_LIKE.slice(0, -1))).toBe(true);
    });

    it('pays nothing for a day the employee did not attend', async () => {
      const { repo, svc } = build({
        employee: daily,
        summary: { presentDays: 1, lateDays: 0, leaveDays: 0, pendingDays: 0 },
        workedMinutes: [{ workDate: '2026-07-01', workingMinutes: 480 }],
        gallonTiers: SOP,
        // The depot hit 300 gallons on the 2nd, but this employee was not there.
        dailyGallons: { '2026-07-01': 120, '2026-07-02': 300 },
      });
      await svc.generate(user, 'e1', '2026-07');
      expect(
        repo.lastWrite!.items.find((i) => i.label.startsWith('Bonus target harian')),
      ).toMatchObject({ amount: 15_000 });
    });

    it('adds no line at all when no attended day reached a tier', async () => {
      const { repo, svc } = build({
        employee: daily,
        summary: { presentDays: 1, lateDays: 0, leaveDays: 0, pendingDays: 0 },
        workedMinutes: [{ workDate: '2026-07-01', workingMinutes: 480 }],
        gallonTiers: SOP,
        dailyGallons: { '2026-07-01': 90 },
      });
      await svc.generate(user, 'e1', '2026-07');
      expect(repo.lastWrite!.items.some((i) => i.label.startsWith('Bonus target harian'))).toBe(
        false,
      );
    });

    // HR-4: unknown is not zero. A slip written now would be approved and locked with the bonus
    // missing, so nothing is written, and generating again once order-service answers is the way out.
    it('writes no slip when order-service could not answer — null never pays, and never silently', async () => {
      const { repo, svc } = build({
        employee: daily,
        summary: { presentDays: 3, lateDays: 0, leaveDays: 0, pendingDays: 0 },
        workedMinutes: attended,
        gallonTiers: SOP,
        dailyGallons: null,
      });
      await expect(svc.generate(user, 'e1', '2026-07')).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      await expect(svc.generate(user, 'e1', '2026-07')).rejects.toThrow(
        /Data pesanan depot belum bisa dibaca.*Buat ulang/,
      );
      expect(repo.lastWrite).toBeUndefined();
    });

    it('leaves a DRAFT that already exists untouched when the read fails', async () => {
      const { repo, svc } = build({
        employee: daily,
        summary: { presentDays: 3, lateDays: 0, leaveDays: 0, pendingDays: 0 },
        workedMinutes: attended,
        gallonTiers: SOP,
        dailyGallons: null,
      });
      repo.existing = { id: 'p1', status: 'DRAFT' } as PayrollWithItems;
      await expect(svc.generate(user, 'e1', '2026-07')).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(repo.regenerated).toBe(false);
    });

    // A depot that sold nothing answers with an empty map, which is a real answer.
    it('still generates when the depot sold nothing: an empty answer is not an unreadable one', async () => {
      const { repo, svc } = build({
        employee: daily,
        summary: { presentDays: 3, lateDays: 0, leaveDays: 0, pendingDays: 0 },
        workedMinutes: attended,
        gallonTiers: SOP,
        dailyGallons: {},
      });
      await svc.generate(user, 'e1', '2026-07');
      expect(repo.lastWrite).toBeDefined();
      expect(repo.lastWrite!.items.some((i) => i.label.startsWith('Bonus target harian'))).toBe(
        false,
      );
    });

    // The read matters only for a day that was worked: no attended day, no bonus to get wrong.
    it('does not hold up somebody who attended no day when the read failed', async () => {
      const { repo, svc } = build({
        employee: daily,
        summary: { presentDays: 0, lateDays: 0, leaveDays: 0, pendingDays: 0 },
        workedMinutes: [],
        gallonTiers: SOP,
        dailyGallons: null,
      });
      await svc.generate(user, 'e1', '2026-07');
      expect(repo.lastWrite).toBeDefined();
    });

    // The regression that matters most: every depot ships with the setting EMPTY, and none
    // of them may see a single rupiah move.
    it('leaves an unconfigured depot byte-identical to the old payroll', async () => {
      const opts = {
        employee: daily,
        summary: { presentDays: 3, lateDays: 1, leaveDays: 0, pendingDays: 0 },
        workedMinutes: attended,
      };
      const before = build(opts);
      await before.svc.generate(user, 'e1', '2026-07');
      const after = build({ ...opts, dailyGallons: { '2026-07-01': 500 } }); // no gallonTiers
      await after.svc.generate(user, 'e1', '2026-07');
      expect(after.repo.lastWrite).toEqual(before.repo.lastWrite);
    });

    it('never calls order-service when no ladder is configured', async () => {
      const depotDailyGallons = jest.fn(async () => new Map<string, number>());
      const { svc } = build({
        employee: daily,
        summary: { presentDays: 3, lateDays: 0, leaveDays: 0, pendingDays: 0 },
        workedMinutes: attended,
        salesPort: { depotSales: async () => null, depotDailyGallons },
      });
      await svc.generate(user, 'e1', '2026-07');
      expect(depotDailyGallons).not.toHaveBeenCalled();
    });

    it('never calls order-service for an employee with no home depot', async () => {
      const depotDailyGallons = jest.fn(async () => new Map<string, number>());
      const { svc } = build({
        employee: { ...daily, depotId: null },
        summary: { presentDays: 3, lateDays: 0, leaveDays: 0, pendingDays: 0 },
        workedMinutes: attended,
        gallonTiers: SOP,
        salesPort: { depotSales: async () => null, depotDailyGallons },
      });
      await svc.generate(user, 'e1', '2026-07');
      expect(depotDailyGallons).not.toHaveBeenCalled();
    });

    it('asks for the month as LOCAL day keys, not instants', async () => {
      const depotDailyGallons = jest.fn(async () => new Map<string, number>());
      const { svc } = build({
        employee: daily,
        summary: { presentDays: 3, lateDays: 0, leaveDays: 0, pendingDays: 0 },
        workedMinutes: attended,
        gallonTiers: SOP,
        salesPort: { depotSales: async () => null, depotDailyGallons },
      });
      await svc.generate(user, 'e1', '2026-07');
      expect(depotDailyGallons).toHaveBeenCalledWith('d1', '2026-07-01', '2026-07-31');
    });
  });

  // Depot SOP §2: denda telat bertingkat per jabatan.
  describe('tiered late fine', () => {
    const STAFF = '10000,15000,20000';
    const MANAGER = '15000,20000,25000';
    const boundaries = { lateTier2After: 70, absentAfter: 130 };
    // 07.50 start: 40' late = tier 1, 80' = tier 2, 200' = counted as not attended.
    const threeLateDays = [
      { workDate: '2026-07-01', workingMinutes: 480, lateMinutes: 40 },
      { workDate: '2026-07-02', workingMinutes: 480, lateMinutes: 80 },
      { workDate: '2026-07-03', workingMinutes: 480, lateMinutes: 200 },
      { workDate: '2026-07-04', workingMinutes: 480, lateMinutes: 0 },
    ];
    const fineLines = (repo: { lastWrite?: { items: { label: string; amount: number }[] } }) =>
      repo.lastWrite!.items.filter((i) => i.label.startsWith('Denda'));

    it('splits a staff member’s month into the three SOP lines', async () => {
      const { repo, svc } = build({
        employee: { salaryType: 'DAILY', dailyRate: 60_000 as never },
        // 4 attended days out of 31 — the rest land in the "tidak absen" count below.
        summary: { presentDays: 4, lateDays: 3, leaveDays: 27, pendingDays: 0 },
        workedMinutes: threeLateDays,
        lateFineStaff: STAFF,
        ...boundaries,
      });
      await svc.generate(user, 'e1', '2026-07');
      expect(fineLines(repo)).toEqual([
        { kind: 'DEDUCTION', label: 'Denda telat 1 (1 hari)', amount: 10_000 },
        { kind: 'DEDUCTION', label: 'Denda telat 2 (1 hari)', amount: 15_000 },
        { kind: 'DEDUCTION', label: 'Denda tidak absen (1 hari)', amount: 20_000 },
      ]);
      // …and the old flat line is gone, not doubled up with the new ones.
      expect(repo.lastWrite!.items.some((i) => i.label.startsWith('Potongan terlambat'))).toBe(
        false,
      );
    });

    it('charges a kepala depot the manager rates', async () => {
      const { repo, svc } = build({
        employee: {
          salaryType: 'DAILY',
          dailyRate: 80_000 as never,
          role: 'KEPALA_DEPOT',
          joinDate: new Date('2025-01-01T00:00:00.000Z'),
        },
        summary: { presentDays: 4, lateDays: 3, leaveDays: 27, pendingDays: 0 },
        workedMinutes: threeLateDays,
        lateFineStaff: STAFF,
        lateFineManager: MANAGER,
        ...boundaries,
      });
      await svc.generate(user, 'e1', '2026-07');
      expect(fineLines(repo)).toEqual([
        { kind: 'DEDUCTION', label: 'Denda telat 1 (1 hari)', amount: 15_000 },
        { kind: 'DEDUCTION', label: 'Denda telat 2 (1 hari)', amount: 20_000 },
        { kind: 'DEDUCTION', label: 'Denda tidak absen (1 hari)', amount: 25_000 },
      ]);
    });

    // Before this, "tidak absen" was MONTHLY-only, so depot staff on a daily rate were
    // never fined for a missed day at all.
    it('fines a DAILY employee for calendar days nobody turned up for', async () => {
      const { repo, svc } = build({
        employee: { salaryType: 'DAILY', dailyRate: 60_000 as never },
        // July 2026 has 31 working days with no weekly-off configured.
        summary: { presentDays: 29, lateDays: 0, leaveDays: 0, pendingDays: 0 },
        workedMinutes: [],
        lateFineStaff: STAFF,
        ...boundaries,
      });
      await svc.generate(user, 'e1', '2026-07');
      expect(fineLines(repo)).toEqual([
        { kind: 'DEDUCTION', label: 'Denda tidak absen (2 hari)', amount: 40_000 },
      ]);
    });

    // D2: a PENDING punch is a day HR has not decided yet — the schema calls it "counts as
    // nothing". `absentDays` counted every day that was not PRESENT/LATE/LEAVE, so an
    // offline punch synced late, or a supervisor punching outside every geofence, was fined
    // as a full no-show if payroll ran before someone judged it.
    it('does not fine a day whose punch is still PENDING', async () => {
      const { repo, svc } = build({
        employee: { salaryType: 'DAILY', dailyRate: 60_000 as never },
        // 31 working days: 29 attended, 2 awaiting a decision, 0 genuinely missed.
        summary: { presentDays: 29, lateDays: 0, leaveDays: 0, pendingDays: 2 },
        workedMinutes: [],
        lateFineStaff: STAFF,
        ...boundaries,
      });
      await svc.generate(user, 'e1', '2026-07');
      expect(fineLines(repo)).toEqual([]);
    });

    it('adds no line for a step whose rate is 0', async () => {
      const { repo, svc } = build({
        employee: { salaryType: 'DAILY', dailyRate: 60_000 as never },
        summary: { presentDays: 31, lateDays: 1, leaveDays: 0, pendingDays: 0 },
        workedMinutes: [{ workDate: '2026-07-01', workingMinutes: 480, lateMinutes: 40 }],
        lateFineStaff: '0,15000,20000',
        ...boundaries,
      });
      await svc.generate(user, 'e1', '2026-07');
      expect(fineLines(repo)).toEqual([]);
    });

    it('keeps the flat deduction untouched when no tiered fine is configured', async () => {
      const { repo, svc } = build({
        employee: { salaryType: 'DAILY', dailyRate: 60_000 as never },
        summary: { presentDays: 31, lateDays: 3, leaveDays: 0, pendingDays: 0 },
        workedMinutes: threeLateDays,
      });
      await svc.generate(user, 'e1', '2026-07');
      expect(repo.lastWrite!.items.filter((i) => i.kind === 'DEDUCTION')).toEqual([
        { kind: 'DEDUCTION', label: 'Potongan terlambat (3 hari)', amount: 30_000 },
      ]);
    });
  });

  it('TRAINING with no dailyRate falls back to the config training rate', async () => {
    const { repo, svc } = build({
      employee: { salaryType: 'DAILY', dailyRate: null, employmentStatus: 'TRAINING' as never },
      summary: { presentDays: 10, lateDays: 0, leaveDays: 0, pendingDays: 0 },
    });
    await svc.generate(user, 'e1', '2026-07');
    expect(repo.lastWrite!.gross).toBe(300_000); // 30k × 10
  });

  it('MONTHLY base = monthlyRate regardless of present days', async () => {
    const { repo, svc } = build({
      employee: { salaryType: 'MONTHLY', monthlyRate: 4_000_000 as never },
      summary: { presentDays: 18, lateDays: 5, leaveDays: 0, pendingDays: 0 },
    });
    await svc.generate(user, 'e1', '2026-07');
    expect(repo.lastWrite!.gross).toBe(4_000_000);
    expect(repo.lastWrite!.totalDeduction).toBe(50_000); // 5 late × 10k
  });

  it('MONTHLY auto-absence: deducts (workingDays − present − leave) × absenceRate', async () => {
    // July 2026 = 31 days; no weekly-off, one holiday → 30 working days. 20 present + 2 leave
    // → 8 absent × 25k = 200k, on top of 5 late × 10k = 50k.
    const { repo, svc } = build({
      employee: { salaryType: 'MONTHLY', monthlyRate: 4_000_000 as never },
      summary: { presentDays: 20, lateDays: 5, leaveDays: 2, pendingDays: 0 },
      absenceRate: 25_000,
      holidayDates: ['2026-07-17'],
    });
    await svc.generate(user, 'e1', '2026-07');
    expect(repo.lastWrite!.totalDeduction).toBe(250_000); // 200k absence + 50k late
  });

  it('DAILY never gets an absence deduction (missing days already earn nothing)', async () => {
    const { repo, svc } = build({
      employee: { salaryType: 'DAILY', dailyRate: 100_000 as never },
      summary: { presentDays: 5, lateDays: 0, leaveDays: 0, pendingDays: 0 },
      absenceRate: 25_000,
    });
    await svc.generate(user, 'e1', '2026-07');
    expect(repo.lastWrite!.totalDeduction).toBe(0);
  });

  it('rejects a malformed period', async () => {
    const { svc } = build({ employee: {} });
    await expect(svc.generate(user, 'e1', '2026-13')).rejects.toThrow(BadRequestException);
  });

  it('re-generates a DRAFT in place but refuses a locked (APPROVED) payroll', async () => {
    const draft = build({
      employee: { dailyRate: 1000 as never },
      summary: { presentDays: 1, lateDays: 0, leaveDays: 0, pendingDays: 0 },
    });
    draft.repo.existing = { id: 'p1', status: 'DRAFT' } as PayrollWithItems;
    await draft.svc.generate(user, 'e1', '2026-07');
    expect(draft.repo.regenerated).toBe(true);

    const locked = build({ employee: {} });
    locked.repo.existing = { id: 'p1', status: 'APPROVED' } as PayrollWithItems;
    await expect(locked.svc.generate(user, 'e1', '2026-07')).rejects.toThrow(ConflictException);
  });
});

describe('PayrollService lifecycle', () => {
  it('approve DRAFT→APPROVED, then pay APPROVED→PAID', async () => {
    const { repo, svc } = build({ employee: {} });
    // CA-1-42: `getById` now reads the period's undecided attendance days, so the
    // fixture carries the period a real payroll always has.
    repo.byId = {
      id: 'p1',
      employeeId: 'e1',
      status: 'DRAFT',
      periodMonth: '2026-07',
    } as PayrollWithItems;
    await svc.approve(user, 'p1', SEEN);
    expect(repo.status).toBe('APPROVED');

    repo.byId = { id: 'p1', employeeId: 'e1', status: 'APPROVED' } as PayrollWithItems;
    await svc.markPaid(user, 'p1');
    expect(repo.status).toBe('PAID');
  });

  // The employee hears their slip is final when it is PAID, not when it is merely approved:
  // an approved slip can still be sent back to DRAFT.
  describe('payslip notice', () => {
    const paidFixture = { id: 'p1', employeeId: 'e1', status: 'APPROVED', periodMonth: '2026-10' };

    it('tells the employee when the slip is paid, in a readable month', async () => {
      const notify = jest.fn(async () => undefined);
      const { repo, svc } = build({
        employee: { id: 'e1', authSubjectId: 'acct-1', phone: '0811', fullName: 'Budi' },
        notifications: { notify },
      });
      repo.byId = paidFixture as PayrollWithItems;
      await svc.markPaid(user, 'p1');
      expect(notify).toHaveBeenCalledWith('PAYSLIP_READY', '0811', { name: 'Budi', period: 'Oktober 2026', payrollId: 'p1' }, 'acct-1');
    });

    it('does not tell anyone on approve', async () => {
      const notify = jest.fn(async () => undefined);
      const { repo, svc } = build({
        employee: { id: 'e1', authSubjectId: 'acct-1', phone: '0811', fullName: 'Budi' },
        notifications: { notify },
      });
      repo.byId = { ...paidFixture, status: 'DRAFT' } as PayrollWithItems;
      await svc.approve(user, 'p1', SEEN);
      expect(notify).not.toHaveBeenCalled();
    });

    it('skips an employee with no login', async () => {
      const notify = jest.fn(async () => undefined);
      const { repo, svc } = build({
        employee: { id: 'e1', authSubjectId: null, phone: '0811', fullName: 'Budi' },
        notifications: { notify },
      });
      repo.byId = paidFixture as PayrollWithItems;
      await svc.markPaid(user, 'p1');
      expect(notify).not.toHaveBeenCalled();
    });

    it('still marks the slip paid when the notice throws', async () => {
      const notify = jest.fn(async () => {
        throw new Error('crm down');
      });
      const { repo, svc } = build({
        employee: { id: 'e1', authSubjectId: 'acct-1', phone: '0811', fullName: 'Budi' },
        notifications: { notify },
      });
      repo.byId = paidFixture as PayrollWithItems;
      await svc.markPaid(user, 'p1');
      expect(repo.status).toBe('PAID');
    });

    it('works with no notification port wired', async () => {
      const { repo, svc } = build({ employee: {} });
      repo.byId = paidFixture as PayrollWithItems;
      await svc.markPaid(user, 'p1');
      expect(repo.status).toBe('PAID');
    });
  });

  // Owner decision 2026-10-14. A slip is not signed off by the person who generated it,
  // except a SUPER_ADMIN, so a one-person desk is never locked out.
  it('refuses approving your own slip unless you are SUPER_ADMIN', async () => {
    const { repo, svc } = build({ employee: {} });
    repo.byId = {
      id: 'p1',
      employeeId: 'e1',
      status: 'DRAFT',
      periodMonth: '2026-07',
      createdBy: 'hr',
    } as PayrollWithItems;
    await expect(svc.approve(user, 'p1', SEEN)).rejects.toThrow(/dibuat oleh akun Anda/);

    const other = { ...user, sub: 'someone-else' };
    await expect(svc.approve(other, 'p1', SEEN)).resolves.toBeDefined();

    repo.byId = {
      id: 'p1',
      employeeId: 'e1',
      status: 'DRAFT',
      periodMonth: '2026-07',
      createdBy: 'root',
    } as PayrollWithItems;
    const root = { ...user, sub: 'root', role: 'SUPER_ADMIN' as never };
    await expect(svc.approve(root, 'p1', SEEN)).resolves.toBeDefined();
  });

  it('takes an APPROVED slip back to DRAFT: SUPER_ADMIN only, reason required, never once PAID', async () => {
    const { repo, svc } = build({ employee: {} });
    const root = { ...user, sub: 'root', role: 'SUPER_ADMIN' as never };
    repo.byId = { id: 'p1', employeeId: 'e1', status: 'APPROVED', approvedBy: 'x' } as PayrollWithItems;

    await expect(svc.unapprove(user, 'p1', 'salah hitung')).rejects.toThrow(/Super Admin/);
    await expect(svc.unapprove(root, 'p1', '   ')).rejects.toThrow(/Alasan wajib/);

    await svc.unapprove(root, 'p1', 'salah hitung');
    expect(repo.status).toBe('DRAFT');

    repo.byId = { id: 'p1', employeeId: 'e1', status: 'PAID' } as PayrollWithItems;
    await expect(svc.unapprove(root, 'p1', 'salah hitung')).rejects.toThrow(ConflictException);
  });

  it('refuses approving a non-DRAFT and paying a non-APPROVED', async () => {
    const { repo, svc } = build({ employee: {} });
    repo.byId = { id: 'p1', employeeId: 'e1', status: 'PAID' } as PayrollWithItems;
    await expect(svc.approve(user, 'p1', SEEN)).rejects.toThrow(ConflictException);
    // CA-1-42: `getById` now reads the period's undecided attendance days, so the
    // fixture carries the period a real payroll always has.
    repo.byId = {
      id: 'p1',
      employeeId: 'e1',
      status: 'DRAFT',
      periodMonth: '2026-07',
    } as PayrollWithItems;
    await expect(svc.markPaid(user, 'p1')).rejects.toThrow(ConflictException);
  });

  // HR-1 (owner decision: SUPER_ADMIN included): the person a slip pays never moves it forward.
  describe('a slip that pays the caller (HR-1)', () => {
    const root = { ...user, sub: 'root', role: 'SUPER_ADMIN' as never };
    const draft = {
      id: 'p1',
      employeeId: 'e1',
      status: 'DRAFT',
      periodMonth: '2026-07',
    } as PayrollWithItems;
    const approved = { ...draft, status: 'APPROVED' } as PayrollWithItems;

    it('refuses to approve it, in words that name what was refused, and writes nothing', async () => {
      const { repo, svc } = build({ employee: { id: 'e1', authSubjectId: 'hr' } });
      repo.byId = draft;
      await expect(svc.approve(user, 'p1', SEEN)).rejects.toThrow(ForbiddenException);
      await expect(svc.approve(user, 'p1', SEEN)).rejects.toThrow(
        'Anda tidak boleh menyetujui slip gaji Anda sendiri',
      );
      expect(repo.status).toBeUndefined();
    });

    it('refuses to mark it paid, and writes nothing', async () => {
      const { repo, svc } = build({ employee: { id: 'e1', authSubjectId: 'hr' } });
      repo.byId = approved;
      await expect(svc.markPaid(user, 'p1')).rejects.toThrow(
        'Anda tidak boleh menandai lunas slip gaji Anda sendiri',
      );
      expect(repo.status).toBeUndefined();
    });

    it('has no exception for a SUPER_ADMIN, even the one who generated the slip', async () => {
      const { repo, svc } = build({ employee: { id: 'e1', authSubjectId: 'root' } });
      // The generator exemption is for whoever generated a slip, not for whoever it pays.
      repo.byId = { ...draft, createdBy: 'root' } as PayrollWithItems;
      await expect(svc.approve(root, 'p1', SEEN)).rejects.toThrow(ForbiddenException);
      repo.byId = approved;
      await expect(svc.markPaid(root, 'p1')).rejects.toThrow(ForbiddenException);
      expect(repo.status).toBeUndefined();
    });

    it('still lets somebody else approve and pay it, a SUPER_ADMIN included', async () => {
      const { repo, svc } = build({ employee: { id: 'e1', authSubjectId: 'hr' } });
      repo.byId = draft;
      await svc.approve(root, 'p1', SEEN);
      expect(repo.status).toBe('APPROVED');
      repo.byId = approved;
      await svc.markPaid(root, 'p1');
      expect(repo.status).toBe('PAID');
    });
  });

  // HR-3: an approval is of the numbers the approver was looking at, not of whatever the slip
  // became in between (a regenerate keeps it DRAFT, so the status alone cannot tell).
  describe('approving the version the approver saw (HR-3)', () => {
    const slip = {
      id: 'p1',
      employeeId: 'e1',
      status: 'DRAFT',
      periodMonth: '2026-07',
      updatedAt: new Date(SEEN),
    } as PayrollWithItems;

    it('approves a slip that still carries that version, and binds the write to it', async () => {
      const { repo, svc } = build({ employee: {} });
      repo.byId = slip;
      await svc.approve(user, 'p1', SEEN);
      expect(repo.status).toBe('APPROVED');
      expect(repo.seenUpdatedAt).toEqual(new Date(SEEN));
    });

    it('is a 409 STALE_WRITE once the slip was regenerated, and approves nothing', async () => {
      const { repo, svc } = build({ employee: {} });
      repo.byId = { ...slip, updatedAt: new Date('2026-08-03T02:00:05.000Z') } as PayrollWithItems;
      await expect(svc.approve(user, 'p1', SEEN)).rejects.toMatchObject({
        code: 'STALE_WRITE',
        status: 409,
      });
      expect(repo.status).toBeUndefined();
    });

    it('refuses an approval that names no version at all', async () => {
      const { repo, svc } = build({ employee: {} });
      repo.byId = slip;
      await expect(svc.approve(user, 'p1', '')).rejects.toMatchObject({ code: 'STALE_WRITE' });
      expect(repo.status).toBeUndefined();
    });

    it('compares the instant, not the text: the same moment in another offset is the same version', async () => {
      const { repo, svc } = build({ employee: {} });
      repo.byId = slip;
      await svc.approve(user, 'p1', '2026-08-03T09:00:00.000+07:00');
      expect(repo.seenUpdatedAt).toEqual(new Date(SEEN));
    });
  });
});

// D1: `list` used to take no `user` at all, so a depot manager asking for a whole page of
// a period got every employee's gross/bonus/deduction/net in the chain. `hrView` reaches
// MANAGER, SUPERVISOR and ASSISTANT_SUPERVISOR, so this was three scoped roles wide.
describe('PayrollService.list depot scoping (D1)', () => {
  const manager = (depotIds: readonly string[]): AuthenticatedUser => ({
    sub: 'm1',
    role: 'MANAGER' as never,
    phone: null,
    depotId: depotIds[0] ?? null,
    depotIds,
  });
  const page = { page: 1, pageSize: 30 };

  it('narrows a depot manager to their own depots', async () => {
    const { repo, svc } = build({ employee: {} });
    await svc.list(manager(['dA']), page);
    expect(repo.lastListFilter?.depotIds).toEqual(['dA']);
  });

  it('refuses a depot the caller is not responsible for', async () => {
    const { svc } = build({ employee: {} });
    await expect(svc.list(manager(['dA']), { ...page, depotId: 'dB' })).rejects.toThrow(
      ForbiddenException,
    );
  });

  /*
   * PG-01 — forty draft payslips with nobody's name on them.
   *
   * A payroll row carries `employeeId` and nothing else a person can read, so the queue was
   * forty rows of the same period and the same status, and the DETAIL screen behind each one
   * said "Slip Gaji 2026-08 · 22 hari hadir · Rp 4.150.000" with no name either. HR approved
   * and marked paid without ever seeing whose wage it was, and could not check afterwards.
   *
   * The depot check on the detail already LOADS the owning employee and threw the answer
   * away; the list gets the same answer in one batch read.
   */
  // The list half of PG-01 is a JOIN, so it is proved where the join is written:
  // test/unit/prisma-repositories.spec.ts. This is the detail half.
  // An employee anonymised by retention has no name left. Null, never a blank that reads
  // as somebody — the money rows survive the scrub on purpose (they are audit evidence).
  it('says the name is gone rather than printing an empty one', async () => {
    const { repo, svc } = build({ employee: { id: 'e1', fullName: null as never } });
    // CA-1-42: `getById` now reads the period's undecided attendance days, so the
    // fixture carries the period a real payroll always has.
    repo.byId = {
      id: 'p1',
      employeeId: 'e1',
      status: 'DRAFT',
      periodMonth: '2026-07',
      items: [] as PayrollWithItems['items'],
    } as PayrollWithItems;
    await expect(svc.getById(manager(['dA']), 'p1')).resolves.toMatchObject({
      employeeName: null,
    });
  });

  it('names the person on the payslip itself', async () => {
    const { repo, svc } = build({ employee: { id: 'e1', fullName: 'Sari Wulandari' } });
    // CA-1-42: `getById` now reads the period's undecided attendance days, so the
    // fixture carries the period a real payroll always has.
    repo.byId = {
      id: 'p1',
      employeeId: 'e1',
      status: 'DRAFT',
      periodMonth: '2026-07',
      items: [] as PayrollWithItems['items'],
    } as PayrollWithItems;

    const slip = await svc.getById(manager(['dA']), 'p1');

    expect(slip.employeeName).toBe('Sari Wulandari');
  });

  /*
   * CA-1-42 — owner decision 2026-09-04: pay on time and correct next month.
   *
   * So this does NOT block approval; it makes what is about to be locked visible to whoever
   * locks it. The number matters because a PENDING day moves money in OPPOSITE directions
   * depending on who it belongs to: a monthly employee escapes the absence deduction for
   * it, and a daily one is simply not paid for it (`basePay` counts presentDays, and
   * PENDING is neither PRESENT nor LATE).
   *
   * Read LIVE, not stored: the question at the moment of approval is "how many are
   * undecided right now", and the answer falls to zero on its own as HR works through them.
   */
  it('reports the period undecided attendance days on the payslip (CA-1-42)', async () => {
    const { repo, svc } = build({
      employee: { id: 'e1', fullName: 'Sari' },
      summary: { presentDays: 20, lateDays: 0, leaveDays: 0, pendingDays: 3 },
    });
    repo.byId = {
      id: 'p1',
      employeeId: 'e1',
      status: 'DRAFT',
      periodMonth: '2026-07',
      items: [] as PayrollWithItems['items'],
    } as PayrollWithItems;

    await expect(svc.getById(manager(['dA']), 'p1')).resolves.toMatchObject({ pendingDays: 3 });
  });

  // HR-7: the detail read says how much PPh 21 the pay could not carry, so the slip can say so.
  it('reports the PPh 21 a floored slip did not take (HR-7)', async () => {
    const { repo, svc } = build({ employee: { id: 'e1', fullName: 'Sari' } });
    repo.byId = {
      id: 'p1',
      employeeId: 'e1',
      status: 'DRAFT',
      periodMonth: '2026-07',
      gross: '1000000',
      totalBonus: '0',
      totalDeduction: '1200000',
      net: '0',
      items: [{ kind: 'DEDUCTION', code: 'PPH21', label: 'PPh 21', amount: '150000' }],
    } as unknown as PayrollWithItems;

    await expect(svc.getById(manager(['dA']), 'p1')).resolves.toMatchObject({ pph21NotWithheld: 150_000 });
  });

  it('still approves with days undecided — wages do not wait on a queue (CA-1-42)', async () => {
    const { repo, svc } = build({
      employee: { id: 'e1', fullName: 'Sari' },
      summary: { presentDays: 20, lateDays: 0, leaveDays: 0, pendingDays: 3 },
    });
    repo.byId = {
      id: 'p1',
      employeeId: 'e1',
      status: 'DRAFT',
      periodMonth: '2026-07',
      items: [] as PayrollWithItems['items'],
    } as PayrollWithItems;

    await expect(svc.approve(manager(['dA']), 'p1', SEEN)).resolves.toBeDefined();
  });

  it('leaves an HQ caller unscoped', async () => {
    const { repo, svc } = build({ employee: {} });
    await svc.list({ sub: 'hq', role: 'HEAD_OFFICE' as never, phone: null, depotId: null }, page);
    expect(repo.lastListFilter?.depotIds).toBeUndefined();
  });
});

/**
 * December is the month that makes the other eleven honest. The engine must switch method
 * on the period alone — no flag, no setting — and it must never produce a negative
 * deduction, because an employer cannot refund tax through payroll.
 */
describe('PPh 21 in December', () => {
  it('reconciles against the year already withheld instead of estimating again', async () => {
    const { svc, repo } = build({
      employee: {
        salaryType: 'MONTHLY' as const,
        monthlyRate: 20_000_000 as never,
        ptkpStatus: 'TK0',
        npwp: '123',
        bpjsKes: '1',
        bpjsTk: '1',
      },
      summary: { presentDays: 22, lateDays: 0, leaveDays: 0, pendingDays: 0 },
    });
    repo.ytd = { grossIdr: 220_000_000, bpjsIdr: 6_600_000, withheldIdr: 1_000_000, months: 11 };
    await svc.generate(user, 'e1', '2025-12');
    const tax = repo.lastWrite?.items.find((i) => i.label === 'PPh 21');
    // A year of Rp 20jt/month owes far more than Rp 1jt, so December collects the gap —
    // which is much larger than any single ordinary month.
    expect(Number(tax?.amount ?? 0)).toBeGreaterThan(10_000_000);
  });

  it('withholds nothing in December when the year already took enough', async () => {
    const { svc, repo } = build({
      employee: {
        salaryType: 'MONTHLY' as const,
        monthlyRate: 20_000_000 as never,
        ptkpStatus: 'TK0',
        npwp: '123',
        bpjsKes: '1',
        bpjsTk: '1',
      },
      summary: { presentDays: 22, lateDays: 0, leaveDays: 0, pendingDays: 0 },
    });
    repo.ytd = { grossIdr: 220_000_000, bpjsIdr: 6_600_000, withheldIdr: 900_000_000, months: 11 };
    await svc.generate(user, 'e1', '2025-12');
    expect(repo.lastWrite?.items.some((i) => i.label === 'PPh 21')).toBe(false);
  });

  // HR-05(a): a November still in DRAFT is missing from the year to date, so December
  // under-reconciles. It cannot be fixed here, but it must not be silent.
  it('warns when an earlier month of the year is still unapproved', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { svc, repo } = build({
      employee: { salaryType: 'MONTHLY' as const, monthlyRate: 20_000_000 as never, ptkpStatus: 'TK0' },
      summary: { presentDays: 22, lateDays: 0, leaveDays: 0, pendingDays: 0 },
    });
    repo.ytd = { grossIdr: 0, bpjsIdr: 0, withheldIdr: 0, months: 0, unapprovedMonths: 2 } as typeof repo.ytd;
    await svc.generate(user, 'e1', '2025-12');
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/2 earlier month.*unapproved/));
    warn.mockRestore();
  });

  // HR-05(b): statutory lines carry an explicit code so the year-to-date never reads labels.
  it('tags BPJS and PPh 21 lines with codes', async () => {
    const { svc, repo } = build({
      employee: {
        salaryType: 'MONTHLY' as const,
        monthlyRate: 20_000_000 as never,
        ptkpStatus: 'TK0',
        npwp: '123',
        bpjsKes: '1',
        bpjsTk: '1',
      },
      summary: { presentDays: 22, lateDays: 0, leaveDays: 0, pendingDays: 0 },
    });
    await svc.generate(user, 'e1', '2025-11');
    const items = repo.lastWrite?.items ?? [];
    expect(items.filter((i) => i.label.startsWith('BPJS ')).every((i) => i.code === 'BPJS')).toBe(true);
    expect(items.find((i) => i.label === 'PPh 21')?.code).toBe('PPH21');
  });

  it('leaves every other month on the monthly method', async () => {
    const { svc, repo } = build({
      employee: {
        salaryType: 'MONTHLY' as const,
        monthlyRate: 20_000_000 as never,
        ptkpStatus: 'TK0',
        npwp: '123',
        bpjsKes: '1',
        bpjsTk: '1',
      },
      summary: { presentDays: 22, lateDays: 0, leaveDays: 0, pendingDays: 0 },
    });
    repo.ytd = { grossIdr: 220_000_000, bpjsIdr: 6_600_000, withheldIdr: 0, months: 11 };
    await svc.generate(user, 'e1', '2025-11');
    const tax = Number(repo.lastWrite?.items.find((i) => i.label === 'PPh 21')?.amount ?? 0);
    // November ignores the year to date entirely: it is one month's estimate.
    expect(tax).toBeGreaterThan(0);
    expect(tax).toBeLessThan(5_000_000);
  });
});

/*
 * CA-1-38 / CA-1-39 — payroll reads the rota HR actually built, net of the unpaid break.
 *
 * The standard day used to come from one per-depot number, so a depot running two shift
 * lengths priced overtime off the wrong line for everyone on the shorter one. And the span a
 * shift declares is GROSS: owner decision D2 takes 60 minutes out of it (90 on a Friday)
 * before anything counts as overtime.
 *
 * None of this was reachable from a test before — nothing wired the shift repository — which
 * is why payroll.service.ts sat at 80% branches while every assertion in the file passed.
 */
describe('PayrollService · CA-1-38/CA-1-39 the roster decides the standard day', () => {
  /** A shift row, cast once here so each case reads as data rather than as ceremony. */
  const shift = (id: string, startTime: string, endTime: string) =>
    ({ id, startTime, endTime, depotId: 'd1', name: id }) as never;

  const rota = (o: Record<string, unknown>) => o as never;

  const MONDAY = [{ workDate: '2026-07-06', workingMinutes: 600 }];
  const base = {
    summary: { presentDays: 20, lateDays: 0, leaveDays: 0, pendingDays: 0 },
    workedMinutes: MONDAY,
  };
  const overtimeLine = (repo: { lastWrite?: { items: { label: string }[] } | null }) =>
    repo.lastWrite?.items.find((i) => i.label.startsWith('Lembur'));

  it('takes the standard day from the assigned shift, not the depot default', async () => {
    const { repo, svc } = build({
      ...base,
      employee: { salaryType: 'MONTHLY', monthlyRate: 4_464_000 as never, shiftId: 's-long' },
      breakMinutes: 0,
      shifts: rota({
        listAssignmentsUpTo: async () => [],
        findRotationById: async () => null,
        // 07:00–17:00 is a 600-minute day, so today's 600 worked minutes are NOT overtime —
        // the 480-minute depot default would have called 120 of them overtime and paid it.
        findById: async () => shift('s-long', '07:00', '17:00'),
        findActiveForDepot: async () => null,
      }),
    });
    await svc.generate(user, 'e1', '2026-07');
    expect(overtimeLine(repo)).toBeUndefined();
  });

  it('takes the unpaid break off BOTH the worked day and the rostered span', async () => {
    const { repo, svc } = build({
      ...base,
      workedMinutes: [{ workDate: '2026-07-06', workingMinutes: 660 }],
      employee: { salaryType: 'MONTHLY', monthlyRate: 4_464_000 as never, shiftId: 's-long' },
      // D2's default: 60 unpaid minutes on a Monday, and it comes off BOTH sides — the day
      // worked AND the span it is measured against. So a courier who works exactly their
      // 600-minute roster earns no overtime (540 paid against a 540 standard), and only the
      // 60 minutes BEYOND the roster are overtime here.
      shifts: rota({
        listAssignmentsUpTo: async () => [],
        findRotationById: async () => null,
        findById: async () => shift('s-long', '07:00', '17:00'),
        findActiveForDepot: async () => null,
      }),
    });
    await svc.generate(user, 'e1', '2026-07');
    expect(overtimeLine(repo)).toBeDefined();
  });

  it('reads a rotation pattern, whose blank days are days off', async () => {
    const { repo, svc } = build({
      ...base,
      employee: { salaryType: 'MONTHLY', monthlyRate: 4_464_000 as never },
      breakMinutes: 0,
      shifts: rota({
        listAssignmentsUpTo: async () => [
          { id: 'a1', employeeId: 'e1', rotationId: 'r1', shiftId: null, effectiveFrom: new Date('2026-01-01') },
        ],
        findRotationById: async () => ({ id: 'r1', name: 'R', pattern: { 0: null, 1: 's1', 2: 's1', 3: 's1', 4: 's1', 5: 's1', 6: 's1' } }),
        findById: async () => shift('s1', '07:00', '17:00'),
        findActiveForDepot: async () => null,
      }),
    });
    await svc.generate(user, 'e1', '2026-07');
    expect(overtimeLine(repo)).toBeUndefined();
  });

  it('queries each distinct shift once, however many days name it', async () => {
    const seen: string[] = [];
    const { repo, svc } = build({
      ...base,
      employee: { salaryType: 'MONTHLY', monthlyRate: 4_464_000 as never },
      breakMinutes: 0,
      shifts: rota({
        listAssignmentsUpTo: async () => [
          { id: 'a1', employeeId: 'e1', rotationId: 'r1', shiftId: null, effectiveFrom: new Date('2026-01-01') },
        ],
        // Six days on one shift, one on another: a weekly pattern names two or three shifts
        // across seven days and this must not become seven queries.
        findRotationById: async () => ({ id: 'r1', name: 'R', pattern: { 0: 's1', 1: 's1', 2: 's1', 3: 's1', 4: 's1', 5: 's1', 6: 's2' } }),
        findById: async (id: string) => {
          seen.push(id);
          return shift(id, '07:00', id === 's1' ? '17:00' : '15:00');
        },
        findActiveForDepot: async () => null,
      }),
    });
    await svc.generate(user, 'e1', '2026-07');
    expect(seen.sort()).toEqual(['s1', 's2']);
    // Two different shift lengths, so there is no single uniform standard day to price by.
    expect(repo.lastWrite).toBeTruthy();
  });

  it('treats a dangling shift id as no span, not as a zero-hour day', async () => {
    const { repo, svc } = build({
      ...base,
      employee: { salaryType: 'MONTHLY', monthlyRate: 4_464_000 as never },
      breakMinutes: 0,
      shifts: rota({
        listAssignmentsUpTo: async () => [
          { id: 'a1', employeeId: 'e1', rotationId: 'r1', shiftId: null, effectiveFrom: new Date('2026-01-01') },
        ],
        findRotationById: async () => ({ id: 'r1', name: 'R', pattern: { 0: 'gone', 1: 'gone', 2: 'gone', 3: 'gone', 4: 'gone', 5: 'gone', 6: 'gone' } }),
        // ShiftService.remove can leave a pattern naming an id that no longer resolves.
        findById: async () => null,
        findActiveForDepot: async () => null,
      }),
    });
    await svc.generate(user, 'e1', '2026-07');
    expect(repo.lastWrite).toBeTruthy();
  });

  it('falls back to the depot shift when the employee is on no roster', async () => {
    const { repo, svc } = build({
      ...base,
      employee: { salaryType: 'MONTHLY', monthlyRate: 4_464_000 as never },
      breakMinutes: 0,
      shifts: rota({
        listAssignmentsUpTo: async () => [],
        findRotationById: async () => null,
        findById: async () => null,
        findActiveForDepot: async () => shift('s-depot', '07:00', '17:00'),
      }),
    });
    await svc.generate(user, 'e1', '2026-07');
    expect(overtimeLine(repo)).toBeUndefined();
  });

  it('keeps the configured standard day when nothing rosters the employee at all', async () => {
    const { repo, svc } = build({
      ...base,
      employee: { salaryType: 'MONTHLY', monthlyRate: 4_464_000 as never },
      breakMinutes: 0,
      shifts: rota({
        listAssignmentsUpTo: async () => [],
        findRotationById: async () => null,
        findById: async () => null,
        findActiveForDepot: async () => null,
      }),
    });
    await svc.generate(user, 'e1', '2026-07');
    // No span anywhere, so the 480-minute default stands and 120 minutes are overtime.
    expect(overtimeLine(repo)).toBeDefined();
  });
});

/*
 * CA-1-06 — a month that has not finished cannot be paid.
 *
 * Generating mid-month fined every day the employee had not worked yet: the summary counts
 * absences against a FULL month of working days, so the days still in the future read as
 * days missed.
 */
describe('PayrollService · CA-1-06 an unfinished month cannot be paid', () => {
  const key = (offsetMonths: number) => {
    const d = new Date();
    d.setDate(1);
    d.setMonth(d.getMonth() + offsetMonths);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  };
  const svcOf = () =>
    build({
      employee: { salaryType: 'DAILY', dailyRate: 100_000 as never },
      summary: { presentDays: 1, lateDays: 0, leaveDays: 0, pendingDays: 0 },
    }).svc;

  it('refuses the current month', async () => {
    await expect(svcOf().generate(user, 'e1', key(0))).rejects.toThrow(/belum selesai/i);
  });

  it('refuses a future month', async () => {
    await expect(svcOf().generate(user, 'e1', key(1))).rejects.toThrow(/belum selesai/i);
  });
});

// HR-06: a DRAFT regenerated later must not pick up a raise, promotion or PTKP change made
// after it was first written. The first generate freezes what it read; regenerate replays it.
describe('PayrollService.generate snapshot (HR-06)', () => {
  const live = {
    salaryType: 'MONTHLY' as const,
    monthlyRate: 20_000_000 as never,
    role: 'STAFF_DEPOT' as never,
    ptkpStatus: 'TK0' as never,
  };
  const summary = { presentDays: 22, lateDays: 0, leaveDays: 0, pendingDays: 0 };
  const base = (r: FakePayrollRepo) =>
    Number(r.lastWrite?.items.find((i) => i.kind === 'BASE')?.amount ?? 0);

  it('writes what it read on the first generate', async () => {
    const { svc, repo } = build({ employee: live, summary });
    await svc.generate(user, 'e1', '2025-11');
    expect(repo.lastWrite?.snapshot).toEqual({
      salaryType: 'MONTHLY',
      dailyRate: null,
      monthlyRate: '20000000',
      role: 'STAFF_DEPOT',
      ptkpStatus: 'TK0',
    });
  });

  it('regenerate replays the snapshot, not the raise made since', async () => {
    const fresh = build({ employee: live, summary });
    await fresh.svc.generate(user, 'e1', '2025-11');
    const fullBase = base(fresh.repo);

    const { svc, repo } = build({ employee: live, summary });
    repo.existing = {
      id: 'p1',
      status: 'DRAFT',
      snapshot: { salaryType: 'MONTHLY', dailyRate: null, monthlyRate: '10000000', role: 'STAFF_DEPOT', ptkpStatus: 'TK0' },
    } as unknown as PayrollWithItems;
    await svc.generate(user, 'e1', '2025-11');

    expect(repo.regenerated).toBe(true);
    expect(base(repo)).toBe(fullBase / 2);
    expect((repo.lastWrite?.snapshot as { monthlyRate: string }).monthlyRate).toBe('10000000');
  });

  it('refreshSnapshot takes today\'s values and re-freezes them', async () => {
    const fresh = build({ employee: live, summary });
    await fresh.svc.generate(user, 'e1', '2025-11');
    const fullBase = base(fresh.repo);

    const { svc, repo } = build({ employee: live, summary });
    repo.existing = {
      id: 'p1',
      status: 'DRAFT',
      snapshot: { salaryType: 'MONTHLY', dailyRate: null, monthlyRate: '10000000', role: 'STAFF_DEPOT', ptkpStatus: 'TK0' },
    } as unknown as PayrollWithItems;
    await svc.generate(user, 'e1', '2025-11', { refreshSnapshot: true });

    expect(base(repo)).toBe(fullBase);
    expect((repo.lastWrite?.snapshot as { monthlyRate: string }).monthlyRate).toBe('20000000');
  });

  it('a draft from before the snapshot existed uses live values and gets one', async () => {
    const { svc, repo } = build({ employee: live, summary });
    repo.existing = { id: 'p1', status: 'DRAFT', snapshot: null } as unknown as PayrollWithItems;
    await svc.generate(user, 'e1', '2025-11');
    expect((repo.lastWrite?.snapshot as { monthlyRate: string }).monthlyRate).toBe('20000000');
  });
});

// HR-05: the December warning reaches the screen. Read live when the slip opens, like
// `pendingDays`, and only on a DRAFT December slip — the one that can still be corrected.
describe('PayrollService.getById unapprovedEarlierMonths (HR-05)', () => {
  const draftDec = { id: 'p1', employeeId: 'e1', status: 'DRAFT', periodMonth: '2025-12', items: [] as PayrollWithItems['items'] };

  it('reports earlier DRAFT months on a DRAFT December slip', async () => {
    const { repo, svc } = build({ employee: {} });
    repo.byId = draftDec as PayrollWithItems;
    repo.ytd = { grossIdr: 0, bpjsIdr: 0, withheldIdr: 0, months: 0, unapprovedMonths: 2 } as typeof repo.ytd;
    expect((await svc.getById(user, 'p1')).unapprovedEarlierMonths).toBe(2);
  });

  it('says nothing when there are none, outside December, or once approved', async () => {
    const { repo, svc } = build({ employee: {} });
    repo.ytd = { grossIdr: 0, bpjsIdr: 0, withheldIdr: 0, months: 0, unapprovedMonths: 2 } as typeof repo.ytd;
    repo.byId = { ...draftDec, periodMonth: '2025-11' } as PayrollWithItems;
    expect((await svc.getById(user, 'p1')).unapprovedEarlierMonths).toBeUndefined();
    repo.byId = { ...draftDec, status: 'APPROVED' } as PayrollWithItems;
    expect((await svc.getById(user, 'p1')).unapprovedEarlierMonths).toBeUndefined();
    repo.byId = draftDec as PayrollWithItems;
    repo.ytd = { grossIdr: 0, bpjsIdr: 0, withheldIdr: 0, months: 0, unapprovedMonths: 0 } as typeof repo.ytd;
    expect((await svc.getById(user, 'p1')).unapprovedEarlierMonths).toBeUndefined();
  });
});

// HR-11: with no PTKP on file PPh 21 is 0 by design (the data is missing, not the tax), but the
// slip said nothing, so the zero read as a computed result. The detail read now flags it.
describe('PayrollService.getById ptkpMissing (HR-11)', () => {
  const draft = { id: 'p1', employeeId: 'e1', status: 'DRAFT', periodMonth: '2025-11', items: [] as PayrollWithItems['items'] };

  it('flags a DRAFT slip priced without a PTKP status', async () => {
    const { repo, svc } = build({ employee: { ptkpStatus: null } });
    repo.byId = draft as PayrollWithItems;
    expect((await svc.getById(user, 'p1')).ptkpMissing).toBe(true);
  });

  it('says nothing when the employee has one, or once the slip is approved', async () => {
    const { repo, svc } = build({ employee: { ptkpStatus: 'TK0' } });
    repo.byId = draft as PayrollWithItems;
    expect((await svc.getById(user, 'p1')).ptkpMissing).toBeUndefined();

    const nokey = build({ employee: { ptkpStatus: null } });
    nokey.repo.byId = { ...draft, status: 'APPROVED' } as PayrollWithItems;
    expect((await nokey.svc.getById(user, 'p1')).ptkpMissing).toBeUndefined();
  });

  // The slip is priced from its frozen snapshot (HR-06), so that is what decides.
  it('reads the frozen snapshot, not the employee as they are today', async () => {
    const { repo, svc } = build({ employee: { ptkpStatus: 'TK0' } });
    repo.byId = {
      ...draft,
      snapshot: { salaryType: 'MONTHLY', dailyRate: null, monthlyRate: '1', role: null, ptkpStatus: null },
    } as unknown as PayrollWithItems;
    expect((await svc.getById(user, 'p1')).ptkpMissing).toBe(true);
  });
});
