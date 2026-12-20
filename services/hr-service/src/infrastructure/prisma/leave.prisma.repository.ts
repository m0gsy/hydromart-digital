import { ConflictException, Injectable } from '@nestjs/common';

import { depotWhere } from '@hydromart/platform';

import { LeaveBalance, LeaveRequest, LeaveStatus, Prisma } from '../../../prisma/generated/client';

import {
  LeaveDecision,
  LeaveListRow,
  LeaveListFilter,
  LeaveRepository,
  LeaveRequestWrite,
} from '../../application/ports/leave.repository';
import { ManualBatchEntry } from '../../application/ports/attendance.repository';
import { createAdjustmentRow, upsertAttendanceRow } from './attendance.prisma.repository';
import { PrismaService } from './prisma.service';

/**
 * HR-8: one lock per employee, held to the end of the transaction. Filing and approving leave for the
 * same person take turns on it, so "is anything in the way?" and what follows it are one step. Taken
 * with `$executeRaw`: the lock function answers `void`, which a raw query cannot read back.
 */
function lockEmployee(tx: Prisma.TransactionClient, employeeId: string): Promise<number> {
  return tx.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`leave:${employeeId}`}, 0))`,
  );
}

/** Days back to a year's balance, never below 0; on whichever client the caller holds. */
function releaseDays(
  db: Prisma.TransactionClient,
  employeeId: string,
  year: number,
  days: number,
): Promise<number> {
  return db.$executeRaw`
    UPDATE leave_balances
    SET "usedDays" = GREATEST("usedDays" - ${days}::int, 0), "updatedAt" = now()
    WHERE "employeeId" = ${employeeId}::uuid AND "year" = ${year}::int`;
}

@Injectable()
export class LeavePrismaRepository implements LeaveRepository {
  constructor(private readonly prisma: PrismaService) {}

  create(data: LeaveRequestWrite): Promise<LeaveRequest> {
    return this.prisma.leaveRequest.create({ data });
  }

  createUnlessOverlapping(
    data: LeaveRequestWrite,
    holding: readonly LeaveStatus[],
  ): Promise<LeaveRequest | null> {
    return this.prisma.$transaction(async (tx) => {
      await lockEmployee(tx, data.employeeId);
      // Two inclusive ranges overlap when each starts on or before the other ends.
      const clash = await tx.leaveRequest.findFirst({
        where: {
          employeeId: data.employeeId,
          status: { in: [...holding] },
          startDate: { lte: data.endDate },
          endDate: { gte: data.startDate },
        },
        select: { id: true },
      });
      return clash ? null : tx.leaveRequest.create({ data });
    });
  }

  findById(id: string): Promise<LeaveRequest | null> {
    return this.prisma.leaveRequest.findUnique({ where: { id } });
  }

  async decide(
    id: string,
    fromStatus: LeaveStatus,
    decision: LeaveDecision,
  ): Promise<LeaveRequest | null> {
    // The status the caller read is part of the write: of two concurrent deciders only one matches.
    const { count } = await this.prisma.leaveRequest.updateMany({
      where: { id, status: fromStatus },
      data: decision,
    });
    return count === 0 ? null : this.prisma.leaveRequest.findUnique({ where: { id } });
  }

  approve(
    id: string,
    fromStatus: LeaveStatus,
    decision: LeaveDecision,
    attendance: readonly ManualBatchEntry[],
  ): Promise<LeaveRequest | null> {
    return this.prisma.$transaction(
      async (tx) => {
        const request = await tx.leaveRequest.findUnique({ where: { id } });
        if (!request) return null;
        await lockEmployee(tx, request.employeeId);
        // Another leave of theirs already approved over these days: approving this one too would
        // settle the same days twice and charge their quota twice.
        const clash = await tx.leaveRequest.findFirst({
          where: {
            employeeId: request.employeeId,
            id: { not: id },
            status: 'APPROVED',
            startDate: { lte: request.endDate },
            endDate: { gte: request.startDate },
          },
          select: { id: true },
        });
        if (clash) {
          throw new ConflictException(
            'Karyawan ini sudah punya cuti yang disetujui pada tanggal itu. Tolak pengajuan ini, atau cabut cuti yang lain dulu.',
          );
        }
        const { count } = await tx.leaveRequest.updateMany({
          where: { id, status: fromStatus },
          data: decision,
        });
        if (count === 0) return null;
        // The days land with the approval: payroll counts LEAVE rows, so an approval without them
        // would read as absence.
        for (const entry of attendance) {
          await upsertAttendanceRow(tx, entry.write);
          if (entry.trail) await createAdjustmentRow(tx, entry.trail);
        }
        return tx.leaveRequest.findUnique({ where: { id } });
      },
      // A leave may run up to 366 days, one upsert each: past the 5 s default on a long one.
      { timeout: 30_000 },
    );
  }

  revoke(
    id: string,
    fromStatus: LeaveStatus,
    decision: LeaveDecision,
    giveBack: { year: number; days: number } | null,
    leaveDays: readonly Date[],
  ): Promise<LeaveRequest | null> {
    return this.prisma.$transaction(async (tx) => {
      const request = await tx.leaveRequest.findUnique({ where: { id } });
      if (!request) return null;
      await lockEmployee(tx, request.employeeId);
      const { count } = await tx.leaveRequest.updateMany({
        where: { id, status: fromStatus },
        data: decision,
      });
      if (count === 0) return null;
      if (giveBack) await releaseDays(tx, request.employeeId, giveBack.year, giveBack.days);
      if (leaveDays.length > 0) {
        // Only LEAVE rows nobody punched into: a day somebody worked since stays worked.
        await tx.attendance.deleteMany({
          where: {
            employeeId: request.employeeId,
            workDate: { in: [...leaveDays] },
            status: 'LEAVE',
            checkInAt: null,
          },
        });
      }
      return tx.leaveRequest.findUnique({ where: { id } });
    });
  }

  async list(filter: LeaveListFilter): Promise<{ rows: LeaveListRow[]; total: number }> {
    const where = {
      ...(filter.employeeId ? { employeeId: filter.employeeId } : {}),
      ...(filter.depotIds ? { depotId: depotWhere(filter.depotIds) } : {}),
      ...(filter.status ? { status: filter.status } : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.leaveRequest.findMany({
        where,
        // PG-06: whose leave this is. One join on a relation this row already has.
        include: { employee: { select: { fullName: true } } },
        orderBy: { createdAt: 'desc' },
        skip: filter.skip,
        take: filter.take,
      }),
      this.prisma.leaveRequest.count({ where }),
    ]);
    return {
      rows: rows.map(({ employee, ...leave }) => ({
        ...leave,
        employeeName: employee?.fullName ?? null,
      })),
      total,
    };
  }

  listBlocking(employeeId: string, statuses: LeaveStatus[]): Promise<LeaveRequest[]> {
    return this.prisma.leaveRequest.findMany({
      where: { employeeId, status: { in: statuses } },
    });
  }

  findBalance(employeeId: string, year: number): Promise<LeaveBalance | null> {
    return this.prisma.leaveBalance.findUnique({
      where: { employeeId_year: { employeeId, year } },
    });
  }

  ensureBalance(employeeId: string, year: number, quotaDays: number): Promise<LeaveBalance> {
    // upsert with an empty update: a concurrent first request must not clobber usedDays.
    return this.prisma.leaveBalance.upsert({
      where: { employeeId_year: { employeeId, year } },
      create: { employeeId, year, quotaDays },
      update: {},
    });
  }

  async setBalance(
    employeeId: string,
    year: number,
    quotaDays: number,
    usedDays: number,
  ): Promise<{ balance: LeaveBalance; existed: boolean }> {
    const existing = await this.findBalance(employeeId, year);
    const balance = await this.prisma.leaveBalance.upsert({
      where: { employeeId_year: { employeeId, year } },
      create: { employeeId, year, quotaDays, usedDays },
      update: { quotaDays, usedDays },
    });
    return { balance, existed: existing !== null };
  }

  async claimUsedDays(employeeId: string, year: number, days: number): Promise<boolean> {
    // One statement: the bound is checked against the CURRENT row, so two approvals racing
    // for the last days cannot both fit.
    const changed = await this.prisma.$executeRaw`
      UPDATE leave_balances
      SET "usedDays" = "usedDays" + ${days}::int, "updatedAt" = now()
      WHERE "employeeId" = ${employeeId}::uuid AND "year" = ${year}::int
        AND "usedDays" + ${days}::int <= "quotaDays"`;
    return changed === 1;
  }

  async releaseUsedDays(employeeId: string, year: number, days: number): Promise<void> {
    await releaseDays(this.prisma, employeeId, year, days);
  }
}
