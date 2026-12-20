import { Injectable } from '@nestjs/common';

import { depotWhere } from '@hydromart/platform';
import { Attendance, AttendanceStatus, Prisma } from '../../../prisma/generated/client';


import {
  AttendanceListRow,
  AttendanceListFilter,
  AttendanceRepository,
  AttendanceSummary,
  CheckOutPatch,
  WorkedMinutesRow,
  CreateAttendanceInput,
  DepotAttendanceSummary,
  ManualAttendanceInput,
  ManualBatchEntry,
} from '../../application/ports/attendance.repository';
import { PrismaService } from './prisma.service';


@Injectable()
export class AttendancePrismaRepository implements AttendanceRepository {
  constructor(private readonly prisma: PrismaService) {}

  findByEmployeeAndDate(employeeId: string, workDate: Date): Promise<Attendance | null> {
    return this.prisma.attendance.findUnique({
      where: { employeeId_workDate: { employeeId, workDate } },
    });
  }

  findById(id: string): Promise<Attendance | null> {
    return this.prisma.attendance.findUnique({ where: { id } });
  }

  upsertManual(input: ManualAttendanceInput): Promise<Attendance> {
    return this.upsertOf(input);
  }

  /** The one upsert `upsertManual` and `upsertManualBatch` both run (not awaited, so a batch can hold it). */
  private upsertOf(input: ManualAttendanceInput) {
    const { employeeId, depotId, workDate, status, lateMinutes, checkInAt, checkOutAt, workingMinutes } =
      input;
    const patch = {
      status,
      ...(lateMinutes !== undefined ? { lateMinutes } : {}),
      ...(checkInAt !== undefined ? { checkInAt } : {}),
      ...(checkOutAt !== undefined ? { checkOutAt } : {}),
      ...(workingMinutes !== undefined ? { workingMinutes } : {}),
    };
    return this.prisma.attendance.upsert({
      where: { employeeId_workDate: { employeeId, workDate } },
      create: { employeeId, depotId, workDate, lateMinutes: lateMinutes ?? 0, ...patch },
      update: patch,
    });
  }

  async upsertManualBatch(entries: readonly ManualBatchEntry[]): Promise<void> {
    if (entries.length === 0) return;
    // HR-8: one transaction, so a failure half-way writes nothing instead of some of the days.
    await this.prisma.$transaction(
      entries.flatMap((e) => [this.upsertOf(e.write), ...(e.trail ? [this.adjustmentOf(e.trail)] : [])]),
    );
  }

  async deleteLeaveDay(employeeId: string, workDate: Date): Promise<boolean> {
    const { count } = await this.prisma.attendance.deleteMany({
      where: { employeeId, workDate, status: 'LEAVE', checkInAt: null },
    });
    return count === 1;
  }

  async listAdjustments(attendanceId: string) {
    // Newest first: the question this answers is "what was changed, and why", and the last
    // change is the one that explains the row as it stands now.
    const rows = await this.prisma.attendanceAdjustment.findMany({
      where: { attendanceId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => ({
      id: r.id,
      attendanceId: r.attendanceId,
      reason: r.reason,
      before: r.before,
      after: r.after,
      approvedBy: r.approvedBy,
      createdAt: r.createdAt,
    }));
  }

  async recordAdjustment(data: {
    attendanceId: string;
    reason: string;
    before: unknown;
    after: unknown;
    approvedBy: string | null;
  }): Promise<void> {
    await this.adjustmentOf(data);
  }

  private adjustmentOf(data: {
    attendanceId: string;
    reason: string;
    before: unknown;
    after: unknown;
    approvedBy: string | null;
  }) {
    return this.prisma.attendanceAdjustment.create({
      data: {
        attendanceId: data.attendanceId,
        reason: data.reason,
        before: (data.before ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        after: (data.after ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        approvedBy: data.approvedBy,
      },
    });
  }

  create(input: CreateAttendanceInput): Promise<Attendance> {
    return this.prisma.attendance.create({ data: input });
  }

  /**
   * Q-8: this was three COUNTs over the same table and the same filter, wrapped in a
   * read-only `$transaction` — a snapshot bought for arithmetic that summaryMany()
   * already does in one grouped query. Delegating keeps exactly one definition of what
   * "present / late / leave" means; the two used to be kept in step by a comment.
   */
  async photosBefore(cutoff: Date, limit: number): Promise<string[]> {
    const rows = await this.prisma.attendance.findMany({
      where: {
        workDate: { lt: cutoff },
        OR: [{ checkInPhotoUrl: { not: null } }, { checkOutPhotoUrl: { not: null } }],
      },
      select: { checkInPhotoUrl: true, checkOutPhotoUrl: true },
      take: limit,
    });
    return rows
      .flatMap((r) => [r.checkInPhotoUrl, r.checkOutPhotoUrl])
      .filter((v): v is string => !!v);
  }

  async clearPhotosBefore(cutoff: Date, limit: number): Promise<number> {
    // Bounded the same way the read is, so one sweep cannot lock the whole table: the ids
    // are taken first and the update names them.
    const rows = await this.prisma.attendance.findMany({
      where: {
        workDate: { lt: cutoff },
        OR: [{ checkInPhotoUrl: { not: null } }, { checkOutPhotoUrl: { not: null } }],
      },
      select: { id: true },
      take: limit,
    });
    if (rows.length === 0) return 0;
    const { count } = await this.prisma.attendance.updateMany({
      where: { id: { in: rows.map((r) => r.id) } },
      data: { checkInPhotoUrl: null, checkOutPhotoUrl: null },
    });
    return count;
  }

  async summary(employeeId: string, from: Date, to: Date): Promise<AttendanceSummary> {
    const byEmployee = await this.summaryMany([employeeId], from, to);
    return (
      byEmployee.get(employeeId) ?? { presentDays: 0, lateDays: 0, leaveDays: 0, pendingDays: 0 }
    );
  }

  /**
   * The same three counts as `summary`, for a whole set of employees, in one grouped query
   * (audit S-6). The performance dashboard used to call `summary` per employee — three
   * counts each, 600 queries for a 200-person depot.
   */
  async summaryMany(
    employeeIds: string[],
    from: Date,
    to: Date,
  ): Promise<Map<string, AttendanceSummary>> {
    const out = new Map<string, AttendanceSummary>();
    if (employeeIds.length === 0) return out;

    const rows = await this.prisma.attendance.groupBy({
      by: ['employeeId', 'status'],
      where: { employeeId: { in: employeeIds }, workDate: { gte: from, lte: to } },
      _count: { _all: true },
    });
    for (const row of rows) {
      const entry = out.get(row.employeeId) ?? {
        presentDays: 0,
        lateDays: 0,
        leaveDays: 0,
        pendingDays: 0,
      };
      // PRESENT and LATE are both days worked; LATE additionally counts as late. Same
      // arithmetic as summary(), which counts PRESENT+LATE for presentDays.
      if (row.status === 'PRESENT' || row.status === 'LATE') entry.presentDays += row._count._all;
      if (row.status === 'LATE') entry.lateDays += row._count._all;
      if (row.status === 'LEAVE') entry.leaveDays += row._count._all;
      // D2: counted so payroll can leave it out of absence rather than fine it as a no-show.
      if (row.status === 'PENDING') entry.pendingDays += row._count._all;
      out.set(row.employeeId, entry);
    }
    return out;
  }

  /** M24-17: worked minutes per attended day, so payroll can rate holidays separately. */
  listWorkedMinutes(employeeId: string, from: Date, to: Date): Promise<WorkedMinutesRow[]> {
    return this.prisma.attendance.findMany({
      where: { employeeId, workDate: { gte: from, lte: to }, status: { in: ['PRESENT', 'LATE'] } },
      select: { workDate: true, workingMinutes: true, lateMinutes: true, depotId: true },
      orderBy: { workDate: 'asc' },
    });
  }

  async countPunches(employeeId: string): Promise<number> {
    const [ins, outs] = await Promise.all([
      this.prisma.attendance.count({ where: { employeeId, checkInAt: { not: null } } }),
      this.prisma.attendance.count({ where: { employeeId, checkOutAt: { not: null } } }),
    ]);
    return ins + outs;
  }

  countPendingOlderThan(cutoff: Date): Promise<number> {
    // updatedAt, not createdAt: a check-out can put a days-old check-in row into the queue, and
    // a row's last write is when it went (or last stood) PENDING.
    return this.prisma.attendance.count({ where: { status: 'PENDING', updatedAt: { lt: cutoff } } });
  }

  /**
   * Writes the check-out only while the row is still open, so the twin of a check-out in flight
   * cannot overwrite the first one (and orphan its frame). Null when it was already closed.
   */
  async patchCheckOut(id: string, patch: CheckOutPatch): Promise<Attendance | null> {
    const { count } = await this.prisma.attendance.updateMany({
      where: { id, checkOutAt: null },
      data: patch,
    });
    return count === 0 ? null : this.prisma.attendance.findUnique({ where: { id } });
  }

  patchStatus(id: string, status: AttendanceStatus): Promise<Attendance> {
    return this.prisma.attendance.update({ where: { id }, data: { status } });
  }

  async list(filter: AttendanceListFilter): Promise<{ rows: AttendanceListRow[]; total: number }> {
    const where: Prisma.AttendanceWhereInput = {
      ...(filter.depotIds ? { depotId: depotWhere(filter.depotIds) } : {}),
      ...(filter.employeeId ? { employeeId: filter.employeeId } : {}),
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.from || filter.to
        ? {
            workDate: {
              ...(filter.from ? { gte: filter.from } : {}),
              ...(filter.to ? { lte: filter.to } : {}),
            },
          }
        : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.attendance.findMany({
        where,
        // CA-1-01: whose day this is. One join on a relation this row already has —
        // the same shape PG-01 gave payroll and PG-06 gave leave.
        include: { employee: { select: { fullName: true } } },
        orderBy: { workDate: 'desc' },
        skip: filter.skip,
        take: filter.take,
      }),
      this.prisma.attendance.count({ where }),
    ]);
    return {
      rows: rows.map(({ employee, ...attendance }) => ({
        ...attendance,
        employeeName: employee?.fullName ?? null,
      })),
      total,
    };
  }

  async summaryByDepot(
    depotIds: readonly string[],
    from: Date,
    to: Date,
  ): Promise<DepotAttendanceSummary[]> {
    if (depotIds.length === 0) return [];
    const where = { depotId: { in: [...depotIds] }, workDate: { gte: from, lte: to } };
    const [byStatus, people] = await Promise.all([
      this.prisma.attendance.groupBy({
        by: ['depotId', 'status'],
        where,
        _count: { _all: true },
        _sum: { lateMinutes: true },
      }),
      // Distinct people per depot: group by (depot, employee) and count the groups.
      this.prisma.attendance.groupBy({ by: ['depotId', 'employeeId'], where }),
    ]);
    const out = new Map<string | null, DepotAttendanceSummary>();
    const entry = (depotId: string | null): DepotAttendanceSummary => {
      let e = out.get(depotId);
      if (!e) {
        e = { depotId, present: 0, late: 0, absent: 0, leave: 0, holiday: 0, pending: 0, lateMinutes: 0, employees: 0 };
        out.set(depotId, e);
      }
      return e;
    };
    for (const row of byStatus) {
      const e = entry(row.depotId);
      const n = row._count._all;
      if (row.status === 'PRESENT') e.present += n;
      else if (row.status === 'LATE') {
        e.late += n;
        e.lateMinutes += row._sum.lateMinutes ?? 0;
      } else if (row.status === 'ABSENT') e.absent += n;
      else if (row.status === 'LEAVE') e.leave += n;
      else if (row.status === 'HOLIDAY') e.holiday += n;
      else if (row.status === 'PENDING') e.pending += n;
    }
    for (const row of people) entry(row.depotId).employees += 1;
    return [...out.values()];
  }
}
