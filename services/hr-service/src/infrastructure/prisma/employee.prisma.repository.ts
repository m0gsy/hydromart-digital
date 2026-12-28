import { Injectable } from '@nestjs/common';

import { depotWhere } from '@hydromart/platform';
import { Employee, EmploymentHistory, Prisma } from '../../../prisma/generated/client';


import {
  DepotFlipExtras,
  DepotMoveWrite,
  EmployeeListFilter,
  EmployeeRepository,
} from '../../application/ports/employee.repository';
import { PrismaService } from './prisma.service';


/**
 * How many rows sharing one phone the invite lookup will read. A family number covers a
 * handful of people at most; the cap is here so a data-entry accident cannot turn one
 * lookup into a table scan, not because 25 is a meaningful business number.
 */
const SHARED_PHONE_CAP = 25;

@Injectable()
export class EmployeePrismaRepository implements EmployeeRepository {
  constructor(private readonly prisma: PrismaService) {}

  count(): Promise<number> {
    return this.prisma.employee.count();
  }

  /** Tombstone written over a departed employee's identity. Not blank — a blank name
   * reads as a data bug to whoever opens an old payroll slip. */
  private static readonly REDACTED = 'Karyawan dihapus';

  /**
   * HD-6 A7: the month counts of the attendance rows a scrub is about to delete, written FIRST
   * and in the same transaction, so the deletion can never happen without them. Idempotent: a
   * (employee, month, depot) that already has a rollup is left alone, and a re-run after the rows are
   * gone finds nothing to count.
   */
  private rollUpAttendance(where: Prisma.Sql) {
    return this.prisma.$executeRaw`
      INSERT INTO "attendance_month_rollups"
        ("id", "employeeId", "depotId", "month", "present", "late", "absent", "leave", "holiday")
      SELECT gen_random_uuid(), a."employeeId", a."depotId", to_char(a."workDate", 'YYYY-MM'),
        count(*) FILTER (WHERE a."status" = 'PRESENT'),
        count(*) FILTER (WHERE a."status" = 'LATE'),
        count(*) FILTER (WHERE a."status" = 'ABSENT'),
        count(*) FILTER (WHERE a."status" = 'LEAVE'),
        count(*) FILTER (WHERE a."status" = 'HOLIDAY')
      FROM "attendance" a
      WHERE ${where}
      GROUP BY a."employeeId", a."depotId", to_char(a."workDate", 'YYYY-MM')
      ON CONFLICT ("employeeId", "month", "depotId") DO NOTHING`;
  }

  async anonymiseRetentionEligible(cutoff: Date, undeletedFiles: string[] = []): Promise<number> {
    const doomed = await this.prisma.employee.findMany({
      where: {
        status: { in: ['RESIGNED', 'INACTIVE'] },
        updatedAt: { lt: cutoff },
        documents: { none: { fileKey: { in: undeletedFiles } } },
      },
      select: { id: true },
    });
    if (doomed.length === 0) return 0;
    const ids = doomed.map((e) => e.id);

    // One transaction: an employee whose identity was scrubbed but whose face embedding
    // survived would be the worst of both outcomes.
    await this.prisma.$transaction([
      this.rollUpAttendance(Prisma.sql`a."employeeId" = ANY(${ids}::uuid[])`),
      this.prisma.faceEmbedding.deleteMany({ where: { employeeId: { in: ids } } }),
      this.prisma.attendance.deleteMany({ where: { employeeId: { in: ids } } }),
      this.prisma.performanceReview.deleteMany({ where: { employeeId: { in: ids } } }),
      // HR-2: the trail kept a copy of everything the scrub is about to rewrite — a POST of
      // the employee form with the NIK, the address and the salary in it. The rows stay (who
      // did what, when), their payloads do not.
      this.prisma.auditLog.updateMany({
        where: { entityId: { in: ids } },
        data: { before: Prisma.JsonNull, after: Prisma.JsonNull },
      }),
      // F-018: the KTP scan and the contract, and why somebody was off sick. The caller has already
      // deleted the files, from the values photoValuesFor read first.
      this.prisma.employeeDocument.deleteMany({ where: { employeeId: { in: ids } } }),
      this.prisma.leaveRequest.deleteMany({ where: { employeeId: { in: ids } } }),
      // The loan is money and stays; the reason somebody gave for needing it is not.
      this.prisma.loanRequest.updateMany({
        where: { employeeId: { in: ids } },
        data: { reason: '-', decisionNote: null },
      }),
      this.prisma.employee.updateMany({
        where: { id: { in: ids } },
        data: {
          fullName: EmployeePrismaRepository.REDACTED,
          // employeeCode is UNIQUE and referenced by payroll history, so it stays; it
          // identifies a row, not a person. ptkpStatus stays too: it is how the tax was worked out.
          phone: '-',
          email: null,
          photoUrl: null,
          authSubjectId: null,
          // F-018: the scrub took the name and left the number on the ID card beside the wages.
          nik: null,
          birthDate: null,
          gender: null,
          address: null,
          npwp: null,
          bpjsKes: null,
          bpjsTk: null,
          bankName: null,
          bankAccount: null,
          emergencyName: null,
          emergencyPhone: null,
        },
      }),
    ]);
    return ids.length;
  }

  /**
   * The same scrub for ONE employee, triggered by HQ deleting their account rather than by
   * the retention cutoff. Identical split, deliberately: biometrics, attendance and reviews
   * go; payroll, bonuses, deductions and loans stay ownerless under the 10-year FINANCIAL
   * rule. Reusing the shape means "deleted" means one thing here, not two.
   */
  async anonymiseByAuthSubjectId(authSubjectId: string): Promise<number> {
    const employee = await this.prisma.employee.findUnique({
      where: { authSubjectId },
      select: { id: true },
    });
    if (!employee) return 0;

    await this.prisma.$transaction([
      this.rollUpAttendance(Prisma.sql`a."employeeId" = ${employee.id}::uuid`),
      this.prisma.faceEmbedding.deleteMany({ where: { employeeId: employee.id } }),
      this.prisma.attendance.deleteMany({ where: { employeeId: employee.id } }),
      this.prisma.performanceReview.deleteMany({ where: { employeeId: employee.id } }),
      // HR-2: the audit payloads about this person, and the ones they filed themselves.
      this.prisma.auditLog.updateMany({
        where: { OR: [{ entityId: employee.id }, { actorId: authSubjectId }] },
        data: { before: Prisma.JsonNull, after: Prisma.JsonNull },
      }),
      this.prisma.employee.update({
        where: { id: employee.id },
        data: {
          fullName: EmployeePrismaRepository.REDACTED,
          phone: '-',
          email: null,
          photoUrl: null,
          authSubjectId: null,
          // B-7: the jabatan goes with the identity. `createAccountFor` keys the "buatkan
          // akun" badge on "has a role, no account", so leaving it set made every
          // anonymised row light that badge forever — and clicking it POSTed
          // `{phone: '-', fullName: '[REDACTED]', role}` at auth-service, which for a
          // MANAGER or SUPERVISOR reaches `PhoneNumber.create('-')`. A role is what somebody
          // does; there is nobody here any more.
          role: null,
          status: 'RESIGNED',
        },
      }),
    ]);
    return 1;
  }

  async setFaceConsent(
    employeeId: string,
    consent: { by: string | null; source: 'SELF' | 'HR_DESK' } | null,
  ): Promise<void> {
    await this.prisma.employee.update({
      where: { id: employeeId },
      data: {
        faceConsentAt: consent ? new Date() : null,
        faceConsentBy: consent?.by ?? null,
        faceConsentSource: consent?.source ?? null,
      },
    });
  }

  async photoValuesFor(
    scope: { authSubjectId: string } | { departedBefore: Date; facesOnly?: boolean },
  ): Promise<string[]> {
    const facesOnly = 'departedBefore' in scope && scope.facesOnly === true;
    // An account deletion keeps the filed documents until the window ends, so only that sweep lists them.
    const withDocuments = 'departedBefore' in scope && !facesOnly;
    const rows = await this.prisma.employee.findMany({
      where:
        'authSubjectId' in scope
          ? { authSubjectId: scope.authSubjectId }
          : { status: { in: ['RESIGNED', 'INACTIVE'] }, updatedAt: { lt: scope.departedBefore } },
      select: {
        photoUrl: true,
        faceEmbeddings: { select: { sourcePhotoUrl: true } },
        ...(facesOnly
          ? {}
          : { attendance: { select: { checkInPhotoUrl: true, checkOutPhotoUrl: true } } }),
        ...(withDocuments ? { documents: { select: { fileKey: true } } } : {}),
      },
    });
    const values: (string | null)[] = [];
    for (const row of rows) {
      for (const face of row.faceEmbeddings) values.push(face.sourcePhotoUrl);
      if (facesOnly) continue;
      values.push(row.photoUrl);
      for (const day of row.attendance ?? []) {
        values.push(day.checkInPhotoUrl, day.checkOutPhotoUrl);
      }
      for (const document of row.documents ?? []) values.push(document.fileKey);
    }
    return values.filter((v): v is string => !!v);
  }

  async purgeFaceEmbeddings(cutoff: Date): Promise<number> {
    const { count } = await this.prisma.faceEmbedding.deleteMany({
      where: {
        employee: { status: { in: ['RESIGNED', 'INACTIVE'] }, updatedAt: { lt: cutoff } },
      },
    });
    return count;
  }

  countRetentionEligible(cutoff: Date): Promise<number> {
    // `updatedAt` is the only dormancy clock the schema has — there is no resignedAt —
    // so a record touched recently is deliberately not counted as dormant. ACTIVE staff
    // are never eligible no matter how old the row is.
    return this.prisma.employee.count({
      where: { status: { in: ['RESIGNED', 'INACTIVE'] }, updatedAt: { lt: cutoff } },
    });
  }

  async list(filter: EmployeeListFilter): Promise<{ rows: Employee[]; total: number }> {
    const where: Prisma.EmployeeWhereInput = {
      ...(filter.depotIds
        ? filter.byHome
          ? {
              AND: [
                {
                  OR: [
                    { homeDepotId: depotWhere(filter.depotIds) },
                    { homeDepotId: null, depotId: depotWhere(filter.depotIds) },
                  ],
                },
              ],
            }
          : { depotId: depotWhere(filter.depotIds) }
        : {}),
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.departmentId ? { departmentId: filter.departmentId } : {}),
      ...(filter.authSubjectId ? { authSubjectId: filter.authSubjectId } : {}),
      ...(filter.search
        ? {
            OR: [
              { fullName: { contains: filter.search, mode: 'insensitive' } },
              { employeeCode: { contains: filter.search, mode: 'insensitive' } },
              { phone: { contains: filter.search } },
            ],
          }
        : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.employee.findMany({
        where,
        // id breaks ties (bulk imports share a createdAt) so skip/take paging never repeats or drops a row.
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: filter.skip,
        take: filter.take,
      }),
      this.prisma.employee.count({ where }),
    ]);
    return { rows, total };
  }

  findById(id: string): Promise<Employee | null> {
    return this.prisma.employee.findUnique({ where: { id } });
  }

  findByEmployeeCode(employeeCode: string): Promise<Employee | null> {
    return this.prisma.employee.findUnique({ where: { employeeCode } });
  }

  findByPhone(phone: string): Promise<Employee | null> {
    return this.prisma.employee.findFirst({ where: { phone }, orderBy: { createdAt: 'asc' } });
  }

  findByNik(nik: string): Promise<Employee | null> {
    return this.prisma.employee.findUnique({ where: { nik } });
  }

  async findConflicting(keys: {
    employeeCode?: string;
    nik?: string;
    phone?: string;
    excludeId?: string;
  }): Promise<'employeeCode' | 'nik' | 'phone' | null> {
    // CA-1-48: an edit asks about the fields it is CHANGING, so each key is optional now.
    // Nothing to ask about is nothing to refuse.
    const or: Prisma.EmployeeWhereInput[] = [];
    if (keys.phone) or.push({ phone: keys.phone });
    if (keys.employeeCode) or.push({ employeeCode: keys.employeeCode });
    if (keys.nik) or.push({ nik: keys.nik });
    if (or.length === 0) return null;
    // Only the three columns are selected — the caller wants a verdict, not a person, and
    // an employee row carries salary and NIK it has no business loading for a check.
    const hit = await this.prisma.employee.findFirst({
      where: keys.excludeId ? { OR: or, NOT: { id: keys.excludeId } } : { OR: or },
      select: { employeeCode: true, nik: true, phone: true },
    });
    if (!hit) return null;
    // Ordered so the message names the most specific collision: a staff code is typed by
    // hand, a NIK is copied off a card, a shared phone is the likeliest innocent one.
    if (keys.employeeCode && hit.employeeCode === keys.employeeCode) return 'employeeCode';
    if (keys.nik && hit.nik === keys.nik) return 'nik';
    return 'phone';
  }

  async emailsByAuthSubjectIds(
    authSubjectIds: string[],
  ): Promise<{ accountId: string; email: string }[]> {
    const rows = await this.prisma.employee.findMany({
      where: { authSubjectId: { in: authSubjectIds }, status: 'ACTIVE', email: { not: null } },
      select: { authSubjectId: true, email: true },
    });
    return rows.flatMap((r) =>
      r.authSubjectId && r.email?.trim() ? [{ accountId: r.authSubjectId, email: r.email.trim() }] : [],
    );
  }

  async unlinkedPhones(): Promise<string[]> {
    const rows = await this.prisma.employee.findMany({
      where: { authSubjectId: null },
      select: { phone: true },
    });
    return rows.map((r) => r.phone);
  }

  findByAuthSubjectId(authSubjectId: string): Promise<Employee | null> {
    return this.prisma.employee.findUnique({ where: { authSubjectId } });
  }

  async findByAuthSubjectIdOrPhone(
    authSubjectId: string,
    phone: string,
  ): Promise<{ linked: Employee | null; oldestByPhone: Employee | null }> {
    // `authSubjectId` is unique so it contributes at most one row; a phone is not (a family
    // shares a number), so the read is bounded and ordered — `findByPhone`'s own contract is
    // "the oldest match, the same row every re-upload, rather than a coin flip".
    const rows = await this.prisma.employee.findMany({
      where: { OR: [{ authSubjectId }, { phone }] },
      orderBy: { createdAt: 'asc' },
      take: SHARED_PHONE_CAP,
    });
    return {
      linked: rows.find((r) => r.authSubjectId === authSubjectId) ?? null,
      oldestByPhone: rows.find((r) => r.phone === phone) ?? null,
    };
  }

  listHistory(employeeId: string): Promise<EmploymentHistory[]> {
    return this.prisma.employmentHistory.findMany({
      where: { employeeId },
      orderBy: { createdAt: 'desc' },
    });
  }

  create(
    data: Prisma.EmployeeCreateInput,
    history?: Prisma.EmploymentHistoryCreateWithoutEmployeeInput,
  ): Promise<Employee> {
    // Born at a depot means born HOME at that depot; a mismatch would give payroll two
    // answers to "where does this person belong" from day one.
    if (data.depotId != null && data.homeDepotId !== data.depotId) {
      throw new Error('depot: an employee created at a depot must carry homeDepotId = depotId');
    }
    return this.prisma.employee.create({
      data: history ? { ...data, history: { create: history } } : data,
    });
  }

  update(
    id: string,
    data: Prisma.EmployeeUpdateInput,
    history: Prisma.EmploymentHistoryCreateWithoutEmployeeInput[],
    move?: DepotMoveWrite,
    extras?: DepotFlipExtras,
  ): Promise<Employee> {
    // The depot gate: depotId / homeDepotId only ever change together with a ledger row, in
    // this one statement. A caller that forgets the move would silently rewrite where
    // yesterday's punch and last month's payslip belong.
    const touchesDepot = data.depotId !== undefined || data.homeDepotId !== undefined;
    if (touchesDepot && !move) {
      throw new Error('depot: depotId/homeDepotId must be written with a ledger move');
    }
    return this.prisma.employee.update({
      where: { id },
      data: {
        ...data,
        ...(history.length ? { history: { create: history } } : {}),
        ...(move ? { depotMoves: { create: move } } : {}),
        ...(extras?.assignment
          ? { depotAssignments: { update: { where: { id: extras.assignment.id }, data: extras.assignment.data } } }
          : {}),
        ...(extras?.movePendingRequestsTo
          ? {
              loanRequests: {
                updateMany: {
                  where: { status: 'PENDING' },
                  data: { depotId: extras.movePendingRequestsTo },
                },
              },
              leaveRequests: {
                updateMany: {
                  where: { status: { in: ['PENDING_MANAGER', 'PENDING_HR'] } },
                  data: { depotId: extras.movePendingRequestsTo },
                },
              },
            }
          : {}),
      },
    });
  }
}
