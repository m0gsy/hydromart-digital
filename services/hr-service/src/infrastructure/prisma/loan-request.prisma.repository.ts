import { Injectable } from '@nestjs/common';

import { LoanRequest, Prisma } from '../../../prisma/generated/client';
import {
  ApprovedLoanRequestRow,
  loanNoteFor,
  LoanRequestDecision,
  LoanRequestListFilter,
  LoanRequestListRow,
  LoanRequestRepository,
  LoanRequestWrite,
  PendingLoanRequestRow,
} from '../../application/ports/loan-request.repository';
import { PrismaService } from './prisma.service';

@Injectable()
export class LoanRequestPrismaRepository implements LoanRequestRepository {
  constructor(private readonly prisma: PrismaService) {}

  create(data: LoanRequestWrite): Promise<LoanRequest> {
    return this.prisma.loanRequest.create({ data });
  }

  findById(id: string): Promise<LoanRequest | null> {
    return this.prisma.loanRequest.findUnique({ where: { id } });
  }

  listByEmployee(employeeId: string): Promise<LoanRequest[]> {
    return this.prisma.loanRequest.findMany({
      where: { employeeId },
      orderBy: { createdAt: 'desc' },
    });
  }

  /*
   * The depot is copied onto the REQUEST, not read off the employee, because the queue is
   * answered by whoever runs the depot the request was raised at — and an employee who
   * later moves depot must not drag an open request into a queue their new supervisor
   * never saw. `loans` scopes through the relation for the opposite reason: a loan follows
   * the person.
   */
  async pendingCountsByDepot(
    depotIds: readonly string[] | undefined,
    excludeEmployeeId: string | null,
  ): Promise<Array<{ depotId: string; count: number; oldestAt: Date }>> {
    const groups = await this.prisma.loanRequest.groupBy({
      by: ['depotId'],
      where: {
        status: 'PENDING',
        ...(depotIds ? { depotId: { in: [...depotIds] } } : {}),
        ...(excludeEmployeeId ? { employeeId: { not: excludeEmployeeId } } : {}),
      },
      _count: { _all: true },
      _min: { createdAt: true },
    });
    // A group exists only with a row in it, and `createdAt` is never null: the minimum is there.
    return groups.map((g) => ({
      depotId: g.depotId,
      count: g._count._all,
      oldestAt: g._min.createdAt!,
    }));
  }

  oldestPending(depotIds: readonly string[], excludeEmployeeId: string | null, take: number) {
    return this.prisma.loanRequest.findMany({
      where: {
        status: 'PENDING',
        depotId: { in: [...depotIds] },
        ...(excludeEmployeeId ? { employeeId: { not: excludeEmployeeId } } : {}),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take,
      select: { id: true, depotId: true, amount: true, createdAt: true },
    });
  }

  async listAll(
    filter: LoanRequestListFilter,
  ): Promise<{ rows: LoanRequestListRow[]; total: number }> {
    const where: Prisma.LoanRequestWhereInput = {
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.depotIds ? { depotId: { in: [...filter.depotIds] } } : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.loanRequest.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: filter.skip,
        take: filter.take,
        include: { employee: { select: { fullName: true, employeeCode: true } } },
      }),
      this.prisma.loanRequest.count({ where }),
    ]);
    return {
      rows: rows.map(({ employee, ...r }) => ({
        ...r,
        employeeName: employee?.fullName ?? null,
        employeeCode: employee?.employeeCode ?? null,
      })),
      total,
    };
  }

  async decide(id: string, decision: LoanRequestDecision): Promise<LoanRequest | null> {
    // The PENDING guard is part of the write: only one of two concurrent deciders matches.
    const { count } = await this.prisma.loanRequest.updateMany({
      where: { id, status: 'PENDING' },
      data: { ...decision, decidedAt: new Date() },
    });
    return count === 0 ? null : this.prisma.loanRequest.findUnique({ where: { id } });
  }

  attachLoan(id: string, loanId: string): Promise<LoanRequest> {
    return this.prisma.loanRequest.update({ where: { id }, data: { loanId } });
  }

  async listApprovedIn(depotId: string, from: Date, to: Date): Promise<ApprovedLoanRequestRow[]> {
    const rows = await this.prisma.loanRequest.findMany({
      where: { depotId, status: 'APPROVED', decidedAt: { gte: from, lt: to } },
      orderBy: { decidedAt: 'asc' },
      // ponytail: no paging. The caller asks for one depot's day, a handful of rows; the cap only
      // keeps a mistaken wide window from reading the table.
      take: 1000,
      select: {
        id: true,
        amount: true,
        decidedAt: true,
        decidedBy: true,
        employee: { select: { fullName: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      employeeName: r.employee?.fullName ?? null,
      amount: Number(r.amount),
      // The filter is on decidedAt, so a row without one cannot be here.
      decidedAt: r.decidedAt as Date,
      decidedBy: r.decidedBy ?? null,
    }));
  }

  async listPendingFor(depotId: string, limit: number): Promise<PendingLoanRequestRow[]> {
    const rows = await this.prisma.loanRequest.findMany({
      where: { depotId, status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
      // ponytail: no paging. One open request per person, so a depot has a handful; the caller's
      // bound only keeps a mistake from reading the table, and the caller says when it was hit.
      take: limit,
      select: { id: true, amount: true, createdAt: true, employee: { select: { fullName: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      employeeName: r.employee?.fullName ?? null,
      amount: Number(r.amount),
      createdAt: r.createdAt,
    }));
  }

  async listOrphanedApprovals(decidedBefore: Date, limit: number): Promise<string[]> {
    const rows = await this.prisma.loanRequest.findMany({
      where: { status: 'APPROVED', loanId: null, decidedAt: { lt: decidedBefore } },
      orderBy: { decidedAt: 'asc' },
      take: limit,
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  /**
   * The loan an approval created but never got linked to. `decide` writes `Kasbon #<first 8 of the
   * request id>` into Loan.note, so that exact note (same employee, not linked elsewhere) IS the link.
   * Fallback for rows approved before that marker: note exactly 'Kasbon' with the same employee,
   * principal and decider, created within [decidedAt - 1 min, decidedAt + 5 min].
   */
  async findLoanForApproval(id: string): Promise<string | null> {
    const r = await this.prisma.loanRequest.findUnique({ where: { id } });
    if (!r || r.status !== 'APPROVED' || r.loanId || !r.decidedAt) return null;
    const linked = await this.prisma.loanRequest.findMany({
      where: { employeeId: r.employeeId, loanId: { not: null } },
      select: { loanId: true },
    });
    const notLinked = { notIn: linked.map((l) => l.loanId as string) };
    const exact = await this.prisma.loan.findFirst({
      where: { employeeId: r.employeeId, note: loanNoteFor(r.id), id: notLinked },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    if (exact) return exact.id;
    const at = r.decidedAt.getTime();
    const legacy = await this.prisma.loan.findFirst({
      where: {
        employeeId: r.employeeId,
        principal: r.amount,
        note: 'Kasbon',
        createdBy: r.decidedBy,
        createdAt: { gte: new Date(at - 60_000), lte: new Date(at + 5 * 60_000) },
        id: notLinked,
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    return legacy?.id ?? null;
  }

  async reopen(id: string): Promise<void> {
    const decided = { status: 'APPROVED' as const, loanId: null };
    try {
      await this.prisma.loanRequest.updateMany({
        where: { id, ...decided },
        data: { status: 'PENDING', decidedBy: null, decidedAt: null, decisionNote: null },
      });
    } catch (error) {
      // One PENDING request per employee (partial unique index): they filed another while
      // this one was APPROVED. Cancel this one rather than fail the unwind.
      if ((error as { code?: string })?.code !== 'P2002') throw error;
      await this.prisma.loanRequest.updateMany({
        where: { id, ...decided },
        data: {
          status: 'CANCELLED',
          decisionNote: 'Kasbon gagal dibuat; silakan ajukan ulang.',
        },
      });
    }
  }
}
