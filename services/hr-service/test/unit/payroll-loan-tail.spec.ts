import { ConflictException } from '@nestjs/common';
import { AuthenticatedUser } from '@hydromart/platform';

import { Employee, Loan } from '../../prisma/generated/client';
import { PayrollService } from '../../src/application/services/payroll.service';
import { EmployeeService } from '../../src/application/services/employee.service';
import { HrConfigService } from '../../src/config/hr-config.service';
import {
  PayrollRepository,
  PayrollWithItems,
  PayrollWrite,
} from '../../src/application/ports/payroll.repository';
import { AttendanceRepository } from '../../src/application/ports/attendance.repository';
import {
  BonusRepository,
  DeductionRepository,
} from '../../src/application/ports/adjustment.repository';
import { HolidayRepository } from '../../src/application/ports/holiday.repository';
import { LoanRepository } from '../../src/application/ports/loan.repository';

/*
 * HR-9: two DRAFT slips of consecutive periods near a loan's tail.
 *
 * The slips here run through the real PayrollService against an in-memory ledger whose
 * `deductedBySourceRefElsewhere` mirrors the real where clause (other periods, APPROVED/PAID
 * only), so the generate side and the approve side are exercised together: that is the only
 * way to show the pair converges to the principal in either approval order.
 */

const generator: AuthenticatedUser = { sub: 'hr-1', role: 'HR' as never, phone: null, depotId: null };
const approver: AuthenticatedUser = { sub: 'hr-2', role: 'HR' as never, phone: null, depotId: null };

interface Row {
  id: string;
  employeeId: string;
  periodMonth: string;
  status: 'DRAFT' | 'APPROVED' | 'PAID';
  createdBy: string | null;
  updatedAt: Date;
  items: { kind: string; label: string; amount: number; sourceRef: string | null }[];
}

const asSlip = (row: Row): PayrollWithItems => row as unknown as PayrollWithItems;
const itemsOf = (data: PayrollWrite) =>
  data.items.map((i) => ({
    kind: i.kind as string,
    label: i.label,
    amount: i.amount,
    sourceRef: i.sourceRef ?? null,
  }));

class LedgerRepo {
  rows: Row[] = [];
  /** Every other-period question put to the ledger, so a test can say it was (not) asked. */
  asked: { periodMonth: string; sourceRefs: readonly string[] }[] = [];
  private clock = Date.UTC(2026, 8, 1);

  private tick(): Date {
    this.clock += 1000;
    return new Date(this.clock);
  }

  private byId(id: string): Row {
    const row = this.rows.find((r) => r.id === id);
    if (!row) throw new Error(`no slip ${id}`);
    return row;
  }

  status(id: string): string {
    return this.byId(id).status;
  }

  /** What APPROVED/PAID slips have taken for a loan, whatever their period. */
  collected(sourceRef: string): number {
    return this.rows
      .filter((r) => r.status !== 'DRAFT')
      .flatMap((r) => r.items)
      .filter((i) => i.kind === 'DEDUCTION' && i.sourceRef === sourceRef)
      .reduce((sum, i) => sum + i.amount, 0);
  }

  async findByEmployeeAndPeriod(employeeId: string, periodMonth: string) {
    const row = this.rows.find((r) => r.employeeId === employeeId && r.periodMonth === periodMonth);
    return row ? asSlip(row) : null;
  }

  async findById(id: string) {
    const row = this.rows.find((r) => r.id === id);
    return row ? asSlip(row) : null;
  }

  async create(data: PayrollWrite) {
    const row: Row = {
      id: `p${this.rows.length + 1}`,
      employeeId: data.employeeId,
      periodMonth: data.periodMonth,
      status: 'DRAFT',
      createdBy: data.createdBy,
      updatedAt: this.tick(),
      items: itemsOf(data),
    };
    this.rows.push(row);
    return asSlip(row);
  }

  async regenerate(id: string, data: PayrollWrite) {
    const row = this.byId(id);
    row.items = itemsOf(data);
    row.updatedAt = this.tick();
    return asSlip(row);
  }

  /** The same compare-and-set the real write makes: status AND the version the approver saw. */
  async setStatus(
    id: string,
    from: string,
    status: Row['status'],
    _stamp: unknown,
    seenUpdatedAt?: Date,
  ) {
    const row = this.byId(id);
    if (row.status !== from || (seenUpdatedAt && seenUpdatedAt.getTime() !== row.updatedAt.getTime())) {
      throw new ConflictException('stale');
    }
    row.status = status;
    row.updatedAt = this.tick();
    return asSlip(row);
  }

  /** HR-9: the kasbon guard, then the same compare-and-set, as the real write runs them under the lock. */
  async approveUnderLock(
    id: string,
    _employeeId: string,
    stamp: unknown,
    seenUpdatedAt: Date,
    guard: () => Promise<void>,
  ) {
    await guard();
    return this.setStatus(id, 'DRAFT', 'APPROVED', stamp, seenUpdatedAt);
  }

  async deductedBySourceRefElsewhere(
    employeeId: string,
    periodMonth: string,
    sourceRefs: readonly string[],
  ): Promise<Map<string, number>> {
    this.asked.push({ periodMonth, sourceRefs });
    const taken = new Map<string, number>();
    for (const row of this.rows) {
      if (row.employeeId !== employeeId || row.periodMonth === periodMonth) continue;
      if (row.status !== 'APPROVED' && row.status !== 'PAID') continue;
      for (const item of row.items) {
        if (item.kind === 'DEDUCTION' && item.sourceRef && sourceRefs.includes(item.sourceRef)) {
          taken.set(item.sourceRef, (taken.get(item.sourceRef) ?? 0) + item.amount);
        }
      }
    }
    return taken;
  }
}

/** A kasbon of 500.000 repaid 300.000 a month from 2026-07: the second instalment is the tail. */
const loan = (over: Record<string, unknown> = {}): Loan =>
  ({
    id: 'l1',
    principal: 500_000,
    installmentAmount: 300_000,
    startPeriod: '2026-07',
    note: 'Kasbon',
    active: true,
    ...over,
  }) as unknown as Loan;

function build(
  opts: {
    loans?: Loan[];
    noLoansPort?: boolean;
    deductionRows?: { id: string; type: string; amount: number; note: string | null }[];
  } = {},
) {
  const repo = new LedgerRepo();
  const attendance = {
    summary: async () => ({ presentDays: 20, lateDays: 0, leaveDays: 0, pendingDays: 0 }),
    listWorkedMinutes: async () => [],
  } as unknown as AttendanceRepository;
  const bonuses = { listByEmployeePeriod: async () => [] } as unknown as BonusRepository;
  const deductions = {
    listByEmployeePeriod: async () => opts.deductionRows ?? [],
  } as unknown as DeductionRepository;
  const employees = {
    getById: async () =>
      ({
        id: 'e1',
        depotId: 'd1',
        salaryType: 'MONTHLY',
        monthlyRate: 5_000_000,
        employeeCode: 'HR-0001',
        fullName: 'Budi',
        authSubjectId: 'auth-e1',
      }) as unknown as Employee,
  } as unknown as EmployeeService;
  const config = {
    lateDeductionAmount: () => 10000,
    dailyRateTraining: () => 30000,
    absenceDeductionAmount: () => 0,
    weeklyOffDays: () => '',
    tenureRaiseLadder: () => '',
    thrPeriodMonth: () => '',
    standardWorkingMinutes: () => 480,
    breakMinutes: () => 0,
    overtimeMultiplierPct: () => 150,
    overtimeOffDayMultiplierPct: () => 200,
    dailySalesBonusTiers: () => '',
    lateFineCsv: () => '',
    lateTier2AfterMinutes: () => 30,
    absentAfterMinutes: () => 0,
    pph21TerTable: () => ({}),
    employerRates: () => ({}),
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
  const holidays = { listDates: async () => [] } as unknown as HolidayRepository;
  const allLoans = opts.loans ?? [];
  const listByEmployee = jest.fn(async () => allLoans);
  const loans = opts.noLoansPort
    ? undefined
    : ({
        // Generate prices only the active ones; the approve guard reads them all.
        listActiveByEmployee: async () =>
          allLoans.filter((l) => (l as unknown as { active: boolean }).active),
        listByEmployee,
      } as unknown as LoanRepository);
  const svc = new PayrollService(
    repo as unknown as PayrollRepository,
    attendance,
    bonuses,
    deductions,
    employees,
    config,
    holidays,
    undefined,
    loans,
  );
  return { repo, svc, listByEmployee };
}

/** The `updatedAt` an approver's screen would show for this slip right now (HR-3). */
const seen = (slip: PayrollWithItems) => slip.updatedAt.toISOString();
/** The kasbon instalment printed on a slip. */
const kasbonOf = (slip: PayrollWithItems) =>
  Number(slip.items.find((i) => i.sourceRef === 'l1')?.amount);
const line = (sourceRef: string, amount: number): Row['items'][number] => ({
  kind: 'DEDUCTION',
  label: 'Cicilan: Kasbon',
  amount,
  sourceRef,
});
const seeded = (over: Partial<Row>): Row => ({
  id: 'seed',
  employeeId: 'e1',
  periodMonth: '2026-08',
  status: 'DRAFT',
  createdBy: null,
  updatedAt: new Date('2026-09-01T00:00:00.000Z'),
  items: [],
  ...over,
});

describe('HR-9 kasbon instalments across two DRAFT slips near the loan tail', () => {
  it('refuses the second approval; regenerating it takes only the tail, ending at the principal', async () => {
    const { repo, svc } = build({ loans: [loan()] });
    const jul = await svc.generate(generator, 'e1', '2026-07');
    const aug = await svc.generate(generator, 'e1', '2026-08');
    // Both were priced against an untouched balance: 300.000 + 300.000 on a 500.000 loan.
    expect(kasbonOf(jul)).toBe(300_000);
    expect(kasbonOf(aug)).toBe(300_000);

    await expect(svc.approve(approver, jul.id, seen(jul))).resolves.toMatchObject({ status: 'APPROVED' });
    await expect(svc.approve(approver, aug.id, seen(aug))).rejects.toBeInstanceOf(ConflictException);
    await expect(svc.approve(approver, aug.id, seen(aug))).rejects.toThrow(/Buat ulang slip ini/);
    expect(repo.status(aug.id)).toBe('DRAFT');
    expect(repo.collected('l1')).toBe(300_000);

    const fixed = await svc.generate(generator, 'e1', '2026-08');
    expect(kasbonOf(fixed)).toBe(200_000);
    await expect(svc.approve(approver, fixed.id, seen(fixed))).resolves.toMatchObject({
      status: 'APPROVED',
    });
    expect(repo.collected('l1')).toBe(500_000);
  });

  it('converges the other way round too: the earlier month approved second', async () => {
    const { repo, svc } = build({ loans: [loan()] });
    const jul = await svc.generate(generator, 'e1', '2026-07');
    const aug = await svc.generate(generator, 'e1', '2026-08');

    await svc.approve(approver, aug.id, seen(aug));
    await expect(svc.approve(approver, jul.id, seen(jul))).rejects.toThrow(/melebihi sisa kasbon/);
    expect(repo.status(jul.id)).toBe('DRAFT');

    // The LATER period's approved slip counts when the earlier one is priced again.
    const fixed = await svc.generate(generator, 'e1', '2026-07');
    expect(kasbonOf(fixed)).toBe(200_000);
    await svc.approve(approver, fixed.id, seen(fixed));
    expect(repo.collected('l1')).toBe(500_000);
  });

  it('prices a slip against PAID slips of other periods, and never against a DRAFT', async () => {
    const { repo, svc } = build({ loans: [loan()] });
    repo.rows.push(
      seeded({ id: 'paid', periodMonth: '2026-09', status: 'PAID', items: [line('l1', 300_000)] }),
      seeded({ id: 'draft', periodMonth: '2026-10', status: 'DRAFT', items: [line('l1', 300_000)] }),
    );
    const jul = await svc.generate(generator, 'e1', '2026-07');
    // 500.000 - 300.000 (the PAID slip of a LATER month) = 200.000 left. The DRAFT took nothing:
    // counting it too would leave 0 and print no kasbon line at all.
    expect(kasbonOf(jul)).toBe(200_000);
    expect(repo.asked).toEqual([{ periodMonth: '2026-07', sourceRefs: ['l1'] }]);
  });

  it('a slip with no loan line is approved without a single loan question', async () => {
    const { repo, svc, listByEmployee } = build({ loans: [loan({ startPeriod: '2026-12' })] });
    const slip = await svc.generate(generator, 'e1', '2026-07');
    expect(slip.items.some((i) => i.sourceRef)).toBe(false);
    const askedWhileGenerating = repo.asked.length;

    await expect(svc.approve(approver, slip.id, seen(slip))).resolves.toMatchObject({
      status: 'APPROVED',
    });
    expect(listByEmployee).not.toHaveBeenCalled();
    expect(repo.asked).toHaveLength(askedWhileGenerating);
  });

  it('a manual deduction (its own id as sourceRef) is not a kasbon line', async () => {
    const { repo, svc, listByEmployee } = build({
      loans: [loan({ startPeriod: '2026-12' })],
      deductionRows: [{ id: 'd1', type: 'OTHER', amount: 50_000, note: 'Seragam' }],
    });
    const slip = await svc.generate(generator, 'e1', '2026-07');
    expect(slip.items.find((i) => i.sourceRef === 'd1')).toBeDefined();
    const askedWhileGenerating = repo.asked.length;

    await expect(svc.approve(approver, slip.id, seen(slip))).resolves.toMatchObject({
      status: 'APPROVED',
    });
    // The loans were read to see whether 'd1' is one, and none is: no balance question follows.
    expect(listByEmployee).toHaveBeenCalledTimes(1);
    expect(repo.asked).toHaveLength(askedWhileGenerating);
  });

  it('adds up two lines of the same loan, and counts a loan switched off since', async () => {
    const { repo, svc } = build({ loans: [loan({ active: false })] });
    repo.rows.push(
      seeded({ id: 'jul', periodMonth: '2026-07', status: 'PAID', items: [line('l1', 300_000)] }),
      // 150.000 alone would fit the 200.000 left; the two together (300.000) do not.
      seeded({ id: 'aug', periodMonth: '2026-08', items: [line('l1', 150_000), line('l1', 150_000)] }),
    );
    await expect(svc.approve(approver, 'aug', '2026-09-01T00:00:00.000Z')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(repo.status('aug')).toBe('DRAFT');

    repo.rows[1]!.items = [line('l1', 150_000)];
    await expect(svc.approve(approver, 'aug', '2026-09-01T00:00:00.000Z')).resolves.toMatchObject({
      status: 'APPROVED',
    });
  });

  it('lets a slip through that lands exactly on the principal', async () => {
    const { repo, svc } = build({ loans: [loan()] });
    repo.rows.push(
      seeded({ id: 'jul', periodMonth: '2026-07', status: 'APPROVED', items: [line('l1', 300_000)] }),
      seeded({ id: 'aug', periodMonth: '2026-08', items: [line('l1', 200_000)] }),
    );
    await expect(svc.approve(approver, 'aug', '2026-09-01T00:00:00.000Z')).resolves.toMatchObject({
      status: 'APPROVED',
    });
  });

  it('is not asked at all where the loans port is not wired', async () => {
    const { repo, svc } = build({ noLoansPort: true });
    repo.rows.push(
      seeded({ id: 'jul', periodMonth: '2026-07', status: 'PAID', items: [line('l1', 300_000)] }),
      seeded({ id: 'aug', periodMonth: '2026-08', items: [line('l1', 300_000)] }),
    );
    await expect(svc.approve(approver, 'aug', '2026-09-01T00:00:00.000Z')).resolves.toMatchObject({
      status: 'APPROVED',
    });
    expect(repo.asked).toEqual([]);
  });

  // loanDeductionFor rounds the final stub, so the guard has to round the principal the same
  // way, or a slip priced by the rules could never be approved.
  it('does not wedge on a fractional principal: the rounded final stub still fits', async () => {
    const { repo, svc } = build({ loans: [loan({ principal: 500_000.5 })] });
    const jul = await svc.generate(generator, 'e1', '2026-07');
    await svc.approve(approver, jul.id, seen(jul));

    const aug = await svc.generate(generator, 'e1', '2026-08');
    expect(kasbonOf(aug)).toBe(200_001);
    await expect(svc.approve(approver, aug.id, seen(aug))).resolves.toMatchObject({
      status: 'APPROVED',
    });
    expect(repo.collected('l1')).toBe(500_001);
  });
});
