import { ConflictException, Injectable } from '@nestjs/common';
import { depotWhere } from '@hydromart/platform';
import { Optional } from '@nestjs/common';
import { PayrollStatus, Prisma } from '../../../prisma/generated/client';
import { HrConfigService } from '../../config/hr-config.service';
import { pph21NotWithheld, slipPph21Idr } from '../../domain/statutory';

import {
  PayrollListRow,
  PayrollRepository,
  PayrollShareRow,
  PayrollShareWrite,
  PayrollWithItems,
  PayrollWrite,
} from '../../application/ports/payroll.repository';
import { PrismaService } from './prisma.service';

const withItems = { include: { items: true } } as const;

/**
 * Turns the payroll status guard's "no row matched" into the caller's answer (H-6).
 *
 * On these writes P2025 only ever means `status` (or, for an approval, `updatedAt`, HR-3) was not
 * what the caller read — somebody approved, paid or regenerated first. A 409 tells them; a raw
 * P2025 would be a 500.
 */
function rejectStalePayroll(error: unknown): never {
  if ((error as { code?: string })?.code === 'P2025') {
    throw new ConflictException(
      'Payroll ini sudah diubah orang lain. Muat ulang lalu coba lagi.',
    );
  }
  throw error;
}

/**
 * Turns the unique index's "this period already has a payroll" into the caller's answer (D9).
 *
 * `generate` reads whether the period exists and then writes, outside a transaction. Two
 * calls at once both read null and both create; `@@unique([employeeId, periodMonth])` stops
 * the duplicate — so no money is doubled — but the loser used to get a raw P2002, which
 * leaves the operator with a 500 and no idea their colleague already generated the slip.
 */
function rejectDuplicatePayroll(error: unknown): never {
  if ((error as { code?: string })?.code === 'P2002') {
    throw new ConflictException(
      'Payroll periode ini baru saja dibuat orang lain. Muat ulang lalu coba lagi.',
    );
  }
  throw error;
}

@Injectable()
export class PayrollPrismaRepository implements PayrollRepository {
  constructor(
    private readonly prisma: PrismaService,
    // Optional: absent (specs) the depot scope is the employee's live depot, as it always was.
    @Optional() private readonly config?: HrConfigService,
  ) {}

  findByEmployeeAndPeriod(
    employeeId: string,
    periodMonth: string,
  ): Promise<PayrollWithItems | null> {
    return this.prisma.payroll.findUnique({
      where: { employeeId_periodMonth: { employeeId, periodMonth } },
      ...withItems,
    });
  }

  findById(id: string): Promise<PayrollWithItems | null> {
    return this.prisma.payroll.findUnique({ where: { id }, ...withItems });
  }

  create(data: PayrollWrite): Promise<PayrollWithItems> {
    const { items, shares, snapshot, employerMemo, ...fields } = data;
    return this.prisma.payroll
      .create({
        data: {
          ...fields,
          ...(snapshot ? { snapshot: snapshot as unknown as Prisma.InputJsonValue } : {}),
          ...(employerMemo ? { employerMemo: employerMemo as unknown as Prisma.InputJsonValue } : {}),
          items: { create: items },
          ...(shares && shares.length > 0 ? { shares: { create: shares } } : {}),
        },
        ...withItems,
      })
      .catch(rejectDuplicatePayroll);
  }

  regenerate(id: string, data: PayrollWrite): Promise<PayrollWithItems> {
    // Recompute only the money/day totals + lines; identity (employee/period/createdBy) is fixed.
    return this.prisma
      .$transaction(async (tx) => {
        await tx.payrollItem.deleteMany({ where: { payrollId: id } });
        if (data.shares !== undefined) await tx.payrollDepotShare.deleteMany({ where: { payrollId: id } });
        return tx.payroll.update({
          where: { id, status: 'DRAFT' },
          data: {
            gross: data.gross,
            totalBonus: data.totalBonus,
            totalDeduction: data.totalDeduction,
            net: data.net,
            presentDays: data.presentDays,
            ...(data.snapshot ? { snapshot: data.snapshot as unknown as Prisma.InputJsonValue } : {}),
            ...(data.employerMemo
              ? { employerMemo: data.employerMemo as unknown as Prisma.InputJsonValue }
              : {}),
            items: { create: data.items },
            ...(data.shares && data.shares.length > 0 ? { shares: { create: data.shares } } : {}),
          },
          ...withItems,
        });
      })
      .catch(rejectStalePayroll);
  }

  setStatus(
    id: string,
    from: PayrollStatus,
    status: PayrollStatus,
    stamp: { approvedBy?: string | null; approvedAt?: Date | null; paidAt?: Date },
    seenUpdatedAt?: Date,
  ): Promise<PayrollWithItems> {
    return this.prisma.payroll
      .update({
        // HR-3: `updatedAt` moves on every rewrite, so a slip regenerated since the caller read it
        // (still DRAFT, new numbers) no longer matches and the write loses.
        where: { id, status: from, ...(seenUpdatedAt ? { updatedAt: seenUpdatedAt } : {}) },
        data: { status, ...stamp },
        ...withItems,
      })
      .catch(rejectStalePayroll);
  }

  approveUnderLock(
    id: string,
    employeeId: string,
    stamp: { approvedBy: string; approvedAt: Date },
    seenUpdatedAt: Date,
    guard: () => Promise<void>,
  ): Promise<PayrollWithItems> {
    return this.prisma
      .$transaction(
        async (tx) => {
          // HR-9: one lock per employee's pay, held to commit. A second approval of this person
          // waits here, so its guard reads the loan ledger with the first one's slip already in it.
          await tx.$executeRaw(
            Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`payroll:${employeeId}`}, 0))`,
          );
          await guard();
          return tx.payroll.update({
            where: { id, status: 'DRAFT', updatedAt: seenUpdatedAt },
            data: { status: 'APPROVED', ...stamp },
            ...withItems,
          });
        },
        // The wait for the lock counts against the timeout; an approver clears slips one by one.
        { maxWait: 10_000, timeout: 20_000 },
      )
      .catch(rejectStalePayroll);
  }

  async deductedBySourceRefBefore(
    employeeId: string | null,
    beforePeriodMonth: string,
    sourceRefs: readonly string[],
  ): Promise<Map<string, number>> {
    // "YYYY-MM" sorts as it dates, so a string `lt` IS "every earlier period".
    return this.sumTaken(sourceRefs, {
      // `employeeId: null` = any employee. The sourceRef IS the loan, so the employee
      // clause only narrows; omitting it is what lets one query serve a page of loans
      // belonging to different people (CA-1-34).
      // HR-9: only a slip somebody approved has taken the instalment. A DRAFT that was never
      // approved reduced the balance of a loan nobody had been charged for.
      ...(employeeId ? { employeeId } : {}),
      periodMonth: { lt: beforePeriodMonth },
      status: { in: ['APPROVED', 'PAID'] as PayrollStatus[] },
    });
  }

  deductedBySourceRefElsewhere(
    employeeId: string,
    periodMonth: string,
    sourceRefs: readonly string[],
  ): Promise<Map<string, number>> {
    // HR-9: `not` rather than `lt` — a later period's approved slip took its share too, and a
    // slip of this period priced without it would over-collect once both are approved.
    return this.sumTaken(sourceRefs, {
      employeeId,
      periodMonth: { not: periodMonth },
      status: { in: ['APPROVED', 'PAID'] as PayrollStatus[] },
    });
  }

  /** DEDUCTION lines per `sourceRef` over the slips `payroll` selects (the loan ledger). */
  private async sumTaken(
    sourceRefs: readonly string[],
    payroll: Prisma.PayrollWhereInput,
  ): Promise<Map<string, number>> {
    if (sourceRefs.length === 0) return new Map();
    const rows = await this.prisma.payrollItem.groupBy({
      by: ['sourceRef'],
      where: { kind: 'DEDUCTION', sourceRef: { in: [...sourceRefs] }, payroll },
      _sum: { amount: true },
    });
    return new Map(rows.map((r) => [r.sourceRef as string, Number(r._sum.amount ?? 0)]));
  }

  async pph21YearToDate(
    employeeId: string,
    year: number,
    beforePeriodMonth: string,
  ): Promise<{
    grossIdr: number;
    bpjsIdr: number;
    withheldIdr: number;
    months: number;
    unapprovedMonths: number;
  }> {
    // "YYYY-MM" sorts as it dates, so `gte "<year>-01"` + `lt beforePeriodMonth` is
    // exactly "this year, up to but not including the month being computed".
    const where = {
      employeeId,
      periodMonth: { gte: `${year}-01`, lt: beforePeriodMonth },
    };
    const all = await this.prisma.payroll.findMany({
      where,
      select: {
        id: true,
        gross: true,
        totalBonus: true,
        totalDeduction: true,
        net: true,
        status: true,
      },
    });
    // HR-05: only APPROVED/PAID money counts; a DRAFT is reported so December can warn.
    const payrolls = all.filter((p) => (['APPROVED', 'PAID'] as PayrollStatus[]).includes(p.status));
    const unapprovedMonths = all.filter((p) => p.status === 'DRAFT').length;
    if (payrolls.length === 0) {
      return { grossIdr: 0, bpjsIdr: 0, withheldIdr: 0, months: 0, unapprovedMonths };
    }

    // The two statutory lines are matched by the labels `statutory.ts` writes. They are
    // the only lines whose amounts belong in this sum: a lateness fine is not tax, and
    // BPJS is what makes the annual taxable figure right.
    const items = await this.prisma.payrollItem.findMany({
      where: { payrollId: { in: payrolls.map((p) => p.id) }, kind: 'DEDUCTION' },
      select: { payrollId: true, code: true, label: true, amount: true },
    });
    // HR-05: a slip that carries ANY code is read by code alone, so a manual deduction
    // whose note happens to read "PPh 21" is not tax. Only slips from before the column
    // existed (no coded item at all) fall back to the labels statutory.ts wrote.
    const coded = new Set(items.filter((i) => i.code).map((i) => i.payrollId));
    const isBpjs = (i: (typeof items)[number]): boolean =>
      coded.has(i.payrollId) ? i.code === 'BPJS' : i.label.startsWith('BPJS ');
    const total = (lines: typeof items): number => lines.reduce((t, i) => t + Number(i.amount), 0);
    const bpjsIdr = total(items.filter(isBpjs));
    // HR-7: tax a floored slip assessed but its pay never carried is not counted as withheld, so
    // December collects it (pph21NotWithheld). A slip that was not floored (every imported one)
    // counts in full.
    let withheldIdr = 0;
    for (const p of payrolls) {
      const tax = slipPph21Idr(items.filter((i) => i.payrollId === p.id));
      withheldIdr +=
        tax -
        pph21NotWithheld(
          {
            gross: Number(p.gross),
            totalBonus: Number(p.totalBonus),
            totalDeduction: Number(p.totalDeduction),
            net: Number(p.net),
          },
          tax,
        );
    }
    return {
      // The whole gross, bonus lines included (HR-7): the same base PPh 21 is withheld on.
      grossIdr: payrolls.reduce((sum, p) => sum + Number(p.gross) + Number(p.totalBonus), 0),
      bpjsIdr,
      withheldIdr,
      months: payrolls.length,
      unapprovedMonths,
    };
  }

  async replaceShares(
    payrollId: string,
    shares: PayrollShareWrite[],
    allowed: readonly PayrollStatus[],
  ): Promise<PayrollShareRow[]> {
    const row = await this.prisma.payroll
      .update({
        where: { id: payrollId, status: { in: [...allowed] } },
        data: { shares: { deleteMany: {}, create: shares } },
        include: { shares: { orderBy: { depotId: 'asc' } } },
      })
      .catch(rejectStalePayroll);
    return row.shares.map(toShareRow);
  }

  async findShares(payrollId: string): Promise<PayrollShareRow[]> {
    const rows = await this.prisma.payrollDepotShare.findMany({
      where: { payrollId },
      orderBy: { depotId: 'asc' },
      take: 100,
    });
    return rows.map(toShareRow);
  }

  async list(filter: {
    periodMonth?: string;
    employeeId?: string;
    status?: PayrollStatus;
    depotIds?: readonly string[];
    skip: number;
    take: number;
  }): Promise<{ rows: PayrollListRow[]; total: number }> {
    if (this.config?.depotAssignmentEnabled && filter.depotIds) return this.listByShare(filter);
    const where = {
      ...(filter.periodMonth ? { periodMonth: filter.periodMonth } : {}),
      ...(filter.employeeId ? { employeeId: filter.employeeId } : {}),
      ...(filter.status ? { status: filter.status } : {}),
      // D1: a payroll row carries no depot of its own — the scope lives on the employee it
      // belongs to. A null-depot employee never matches an `IN`, so head-office staff stay
      // correctly invisible to depot roles.
      ...(filter.depotIds ? { employee: { depotId: depotWhere(filter.depotIds) } } : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.payroll.findMany({
        where,
        // PG-01: the name comes from the relation the depot filter above already joins on,
        // so the queue costs the same query it always did and the rows stop being
        // indistinguishable from each other.
        include: { employee: { select: { fullName: true } } },
        orderBy: { createdAt: 'desc' },
        skip: filter.skip,
        take: filter.take,
      }),
      this.prisma.payroll.count({ where }),
    ]);
    return {
      rows: rows.map(({ employee, ...payroll }) => ({
        ...payroll,
        employeeName: employee?.fullName ?? null,
      })),
      total,
    };
  }

  /**
   * The depot-scoped list once payslips can be split. A payslip belongs to every depot that
   * carries a share of it; one written before the split existed (no shares) belongs to the
   * employee's live depot, exactly as before. The home depot is returned so the service can
   * tell a caller who only borrowed the person from the depot that employs them.
   */
  private async listByShare(filter: {
    periodMonth?: string;
    employeeId?: string;
    status?: PayrollStatus;
    depotIds?: readonly string[];
    skip: number;
    take: number;
  }): Promise<{ rows: PayrollListRow[]; total: number }> {
    const ids = [...(filter.depotIds ?? [])];
    const where: Prisma.PayrollWhereInput = {
      ...(filter.periodMonth ? { periodMonth: filter.periodMonth } : {}),
      ...(filter.employeeId ? { employeeId: filter.employeeId } : {}),
      ...(filter.status ? { status: filter.status } : {}),
      OR: [
        { shares: { some: { depotId: { in: ids } } } },
        { shares: { none: {} }, employee: { depotId: { in: ids } } },
      ],
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.payroll.findMany({
        where,
        include: {
          employee: { select: { fullName: true, homeDepotId: true, depotId: true } },
          shares: true,
        },
        orderBy: { createdAt: 'desc' },
        skip: filter.skip,
        take: filter.take,
      }),
      this.prisma.payroll.count({ where }),
    ]);
    return {
      rows: rows.map(({ employee, shares, ...payroll }) => ({
        ...payroll,
        employeeName: employee?.fullName ?? null,
        homeDepotId: employee ? (employee.homeDepotId ?? employee.depotId) : null,
        shares: shares.map(toShareRow),
      })),
      total,
    };
  }
}

function toShareRow(r: {
  depotId: string;
  days: number;
  gross: Prisma.Decimal;
  bonus: Prisma.Decimal;
  deduction: Prisma.Decimal;
  shortfall: Prisma.Decimal;
  net: Prisma.Decimal;
}): PayrollShareRow {
  return {
    depotId: r.depotId,
    days: r.days,
    gross: Number(r.gross),
    bonus: Number(r.bonus),
    deduction: Number(r.deduction),
    shortfall: Number(r.shortfall),
    net: Number(r.net),
  };
}
