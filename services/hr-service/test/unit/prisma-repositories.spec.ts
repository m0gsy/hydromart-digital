import { ConflictException, Logger } from '@nestjs/common';

import { Prisma } from '../../prisma/generated/client';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { ShiftPrismaRepository } from '../../src/infrastructure/prisma/shift.prisma.repository';
import { DepartmentPrismaRepository } from '../../src/infrastructure/prisma/department.prisma.repository';
import { AllowancePrismaRepository } from '../../src/infrastructure/prisma/allowance.prisma.repository';
import { LeavePrismaRepository } from '../../src/infrastructure/prisma/leave.prisma.repository';
import { DocumentPrismaRepository } from '../../src/infrastructure/prisma/document.prisma.repository';
import { AssetPrismaRepository } from '../../src/infrastructure/prisma/asset.prisma.repository';
import { AnnouncementPrismaRepository } from '../../src/infrastructure/prisma/announcement.prisma.repository';
import {
  BonusPrismaRepository,
  DeductionPrismaRepository,
} from '../../src/infrastructure/prisma/adjustment.prisma.repository';
import { AnalyticsPrismaRepository } from '../../src/infrastructure/prisma/analytics.prisma.repository';
import { AttendancePrismaRepository } from '../../src/infrastructure/prisma/attendance.prisma.repository';
import { AuditPrismaRepository } from '../../src/infrastructure/prisma/audit.prisma.repository';
import { BonusRulePrismaRepository } from '../../src/infrastructure/prisma/bonus-rule.prisma.repository';
import { EmployeePrismaRepository } from '../../src/infrastructure/prisma/employee.prisma.repository';
import { FaceEmbeddingPrismaRepository } from '../../src/infrastructure/prisma/face-embedding.prisma.repository';
import { decryptVector, encryptVector } from '../../src/infrastructure/crypto/face-vector.cipher';
import { HrConfigService } from '../../src/config/hr-config.service';
import { HolidayPrismaRepository } from '../../src/infrastructure/prisma/holiday.prisma.repository';
import { LoanPrismaRepository } from '../../src/infrastructure/prisma/loan.prisma.repository';
import { LoanRequestPrismaRepository } from '../../src/infrastructure/prisma/loan-request.prisma.repository';
import { PayrollPrismaRepository } from '../../src/infrastructure/prisma/payroll.prisma.repository';
import { PerformancePrismaRepository } from '../../src/infrastructure/prisma/performance.prisma.repository';
import { SettingsPrismaRepository } from '../../src/infrastructure/prisma/settings.prisma.repository';

// ── Typed prisma double ───────────────────────────────────────────────
// Every repo here is a thin passthrough, so we mock PrismaService as a bag
// of jest.fn() model accessors and assert the where/data/orderBy handed to
// Prisma plus that the return value flows straight back.

type ModelMock = Record<string, jest.Mock>;

function model(): ModelMock {
  return {
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    delete: jest.fn(),
    deleteMany: jest.fn(),
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    upsert: jest.fn(),
    groupBy: jest.fn(),
    aggregate: jest.fn(),
  };
}

const MODELS = [
  'attendanceMonthRollup',
  'shift',
  'department',
  'allowance',
  'leaveRequest',
  'leaveBalance',
  'employeeDocument',
  'employeeAsset',
  'assetMovement',
  'announcement',
  'announcementRead',
  'shiftRotation',
  'shiftAssignment',
  'shiftReminderSent',
  'announcementTarget',
  'bonus',
  'deduction',
  'employee',
  'employmentHistory',
  'attendance',
  'attendanceAdjustment',
  'auditLog',
  'bonusRule',
  'faceEmbedding',
  'holiday',
  'loan',
  'loanRequest',
  'payroll',
  'payrollItem',
  'performanceReview',
  'serviceSetting',
];

type FakePrisma = Record<string, ModelMock | jest.Mock>;

function makePrisma(): FakePrisma {
  const client: FakePrisma = {};
  for (const name of MODELS) client[name] = model();
  client.$connect = jest.fn();
  client.$disconnect = jest.fn();
  client.$queryRaw = jest.fn().mockResolvedValue([]);
  client.$executeRaw = jest.fn().mockResolvedValue(1);
  // Array form → resolve every op; callback form → run against the same client.
  client.$transaction = jest.fn((arg: unknown) =>
    Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: unknown) => unknown)(client),
  );
  return client;
}

function asService(p: FakePrisma): PrismaService {
  return p as unknown as PrismaService;
}

function m(p: FakePrisma, name: string): ModelMock {
  return p[name] as ModelMock;
}

function tx(p: FakePrisma): jest.Mock {
  return p.$transaction as jest.Mock;
}

// A sentinel that Prisma "returns"; identity is asserted with toBe.
const sentinel = (): object => ({ id: `s-${Math.random()}` });

// ── DepartmentPrismaRepository ─────────────────────────────────────────
describe('DepartmentPrismaRepository', () => {
  const write = { code: 'FIN', name: 'Keuangan', depotId: null, active: true };

  it('create/update/delete/findById are straight passthroughs', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'department').create.mockResolvedValue(out);
    m(p, 'department').update.mockResolvedValue(out);
    m(p, 'department').delete.mockResolvedValue({});
    m(p, 'department').findUnique.mockResolvedValue(out);
    const repo = new DepartmentPrismaRepository(asService(p));

    await expect(repo.create(write)).resolves.toBe(out);
    expect(m(p, 'department').create).toHaveBeenCalledWith({ data: write });
    await expect(repo.update('id1', { active: false })).resolves.toBe(out);
    expect(m(p, 'department').update).toHaveBeenCalledWith({
      where: { id: 'id1' },
      data: { active: false },
    });
    await expect(repo.delete('id1')).resolves.toBeUndefined();
    expect(m(p, 'department').delete).toHaveBeenCalledWith({ where: { id: 'id1' } });
    await expect(repo.findById('id1')).resolves.toBe(out);
  });

  it('counts the employees still pointing at a department', async () => {
    const p = makePrisma();
    m(p, 'employee').count.mockResolvedValue(4);
    const repo = new DepartmentPrismaRepository(asService(p));

    // `Employee.departmentId` has no foreign key, so this count is the only thing between
    // a delete and a set of employees stranded in a unit that no longer exists.
    await expect(repo.countEmployees('dep-1')).resolves.toBe(4);
    expect(m(p, 'employee').count).toHaveBeenCalledWith({ where: { departmentId: 'dep-1' } });
  });

  it('list(depotId) includes the network-wide ones; list() takes every row', async () => {
    const p = makePrisma();
    m(p, 'department').findMany.mockResolvedValue([]);
    const repo = new DepartmentPrismaRepository(asService(p));
    await repo.list(['d1']);
    expect(m(p, 'department').findMany).toHaveBeenCalledWith({
      where: { OR: [{ depotId: { in: ['d1'] } }, { depotId: null }] },
      orderBy: [{ depotId: 'asc' }, { code: 'asc' }],
    });
    await repo.list();
    expect(m(p, 'department').findMany).toHaveBeenLastCalledWith({
      where: {},
      orderBy: [{ depotId: 'asc' }, { code: 'asc' }],
    });
  });
});

// ── AllowancePrismaRepository ──────────────────────────────────────────
describe('AllowancePrismaRepository', () => {
  const write = {
    employeeId: 'e1',
    type: 'TRANSPORT' as const,
    amount: 300_000,
    effectiveFrom: new Date('2026-08-01'),
    effectiveTo: null,
    active: true,
    note: null,
    createdBy: 'hr-1',
  };

  it('create/update/findById are straight passthroughs', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'allowance').create.mockResolvedValue(out);
    m(p, 'allowance').update.mockResolvedValue(out);
    m(p, 'allowance').findUnique.mockResolvedValue(out);
    const repo = new AllowancePrismaRepository(asService(p));

    await expect(repo.create(write)).resolves.toBe(out);
    expect(m(p, 'allowance').create).toHaveBeenCalledWith({ data: write });
    await expect(repo.update('a1', { active: false })).resolves.toBe(out);
    expect(m(p, 'allowance').update).toHaveBeenCalledWith({
      where: { id: 'a1' },
      data: { active: false },
    });
    await expect(repo.findById('a1')).resolves.toBe(out);
  });

  it('listByEmployee puts the active rows first', async () => {
    const p = makePrisma();
    m(p, 'allowance').findMany.mockResolvedValue([]);
    await new AllowancePrismaRepository(asService(p)).listByEmployee('e1');
    expect(m(p, 'allowance').findMany).toHaveBeenCalledWith({
      where: { employeeId: 'e1' },
      orderBy: [{ active: 'desc' }, { effectiveFrom: 'desc' }],
    });
  });

  it('listActiveForPeriod takes rows that overlap the period and are still open', async () => {
    const p = makePrisma();
    const from = new Date('2026-07-01');
    const to = new Date('2026-07-31');
    m(p, 'allowance').findMany.mockResolvedValue([]);
    await new AllowancePrismaRepository(asService(p)).listActiveForPeriod('e1', from, to);
    expect(m(p, 'allowance').findMany).toHaveBeenCalledWith({
      where: {
        employeeId: 'e1',
        active: true,
        effectiveFrom: { lte: to },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: from } }],
      },
      orderBy: { effectiveFrom: 'asc' },
    });
  });
});

// ── LeavePrismaRepository ──────────────────────────────────────────────
describe('LeavePrismaRepository', () => {
  const write = {
    employeeId: 'e1',
    depotId: 'd1',
    type: 'ANNUAL' as const,
    startDate: new Date('2026-07-06'),
    endDate: new Date('2026-07-10'),
    workingDays: 5,
    reason: 'Acara keluarga',
    attachmentUrl: null,
  };

  it('create / findById / decide are straight passthroughs', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'leaveRequest').create.mockResolvedValue(out);
    m(p, 'leaveRequest').findUnique.mockResolvedValue(out);
    m(p, 'leaveRequest').updateMany.mockResolvedValue({ count: 1 });
    const repo = new LeavePrismaRepository(asService(p));

    await expect(repo.create(write)).resolves.toBe(out);
    expect(m(p, 'leaveRequest').create).toHaveBeenCalledWith({ data: write });
    await expect(repo.findById('lv1')).resolves.toBe(out);
    const decision = { status: 'APPROVED' as const, hrDecidedBy: 'hr-1' };
    await expect(repo.decide('lv1', 'PENDING_HR', decision)).resolves.toBe(out);
    // Guarded on the status the caller read: of two concurrent deciders only one matches.
    expect(m(p, 'leaveRequest').updateMany).toHaveBeenCalledWith({
      where: { id: 'lv1', status: 'PENDING_HR' },
      data: decision,
    });

    // Lost the race: nothing matched, and nothing is re-read.
    m(p, 'leaveRequest').updateMany.mockResolvedValue({ count: 0 });
    m(p, 'leaveRequest').findUnique.mockClear();
    await expect(repo.decide('lv1', 'PENDING_HR', decision)).resolves.toBeNull();
    expect(m(p, 'leaveRequest').findUnique).not.toHaveBeenCalled();
  });

  /*
   * HR-8: filing and approving take the same advisory lock on the employee, and what they check
   * and what they write happen under it, in one transaction. The lock call must come FIRST: a
   * check made before it is the read-then-write race this closes.
   */
  describe('the employee lock (HR-8)', () => {
    const lockOf = (p: FakePrisma) =>
      (p as unknown as { $executeRaw: jest.Mock }).$executeRaw.mock.calls[0][0] as {
        strings: string[];
        values: unknown[];
      };
    const holding = ['PENDING_MANAGER', 'PENDING_HR', 'APPROVED'] as const;

    it('createUnlessOverlapping locks, looks for a clash over the same days, then inserts', async () => {
      const p = makePrisma();
      const out = sentinel();
      m(p, 'leaveRequest').findFirst.mockResolvedValue(null);
      m(p, 'leaveRequest').create.mockResolvedValue(out);
      const repo = new LeavePrismaRepository(asService(p));

      await expect(repo.createUnlessOverlapping(write, holding)).resolves.toBe(out);

      expect(tx(p)).toHaveBeenCalledTimes(1);
      const lock = lockOf(p);
      expect(lock.strings.join('?')).toContain('pg_advisory_xact_lock');
      expect(lock.values).toEqual(['leave:e1']);
      // Two inclusive ranges overlap when each starts on or before the other ends, and only the
      // statuses that still hold days count.
      expect(m(p, 'leaveRequest').findFirst).toHaveBeenCalledWith({
        where: {
          employeeId: 'e1',
          status: { in: [...holding] },
          startDate: { lte: write.endDate },
          endDate: { gte: write.startDate },
        },
        select: { id: true },
      });
      expect(m(p, 'leaveRequest').create).toHaveBeenCalledWith({ data: write });
      const order = (fn: jest.Mock) => fn.mock.invocationCallOrder[0];
      const executeRaw = (p as unknown as { $executeRaw: jest.Mock }).$executeRaw;
      expect(order(executeRaw)).toBeLessThan(order(m(p, 'leaveRequest').findFirst));
      expect(order(m(p, 'leaveRequest').findFirst)).toBeLessThan(order(m(p, 'leaveRequest').create));
    });

    it('createUnlessOverlapping writes nothing when something holds those days', async () => {
      const p = makePrisma();
      m(p, 'leaveRequest').findFirst.mockResolvedValue({ id: 'other' });
      const repo = new LeavePrismaRepository(asService(p));

      await expect(repo.createUnlessOverlapping(write, holding)).resolves.toBeNull();
      expect(m(p, 'leaveRequest').create).not.toHaveBeenCalled();
    });

    it('approve locks on the requester, checks no OTHER leave is approved over the same days, then decides', async () => {
      const p = makePrisma();
      const out = sentinel();
      const request = { ...write, id: 'lv1' };
      m(p, 'leaveRequest').findUnique.mockResolvedValueOnce(request).mockResolvedValue(out);
      m(p, 'leaveRequest').findFirst.mockResolvedValue(null);
      m(p, 'leaveRequest').updateMany.mockResolvedValue({ count: 1 });
      const repo = new LeavePrismaRepository(asService(p));
      const decision = { status: 'APPROVED' as const, hrDecidedBy: 'hr-1' };

      const d1 = new Date('2026-07-06T00:00:00.000Z');
      const d2 = new Date('2026-07-07T00:00:00.000Z');
      const upsert = m(p, 'attendance').upsert.mockResolvedValue({});
      const trail = m(p, 'attendanceAdjustment').create.mockResolvedValue({});

      await expect(
        repo.approve('lv1', 'PENDING_HR', decision, [
          { write: { employeeId: 'e1', depotId: 'd1', workDate: d1, status: 'LEAVE' } },
          {
            write: { employeeId: 'e1', depotId: 'd1', workDate: d2, status: 'LEAVE' },
            trail: {
              attendanceId: 'a2',
              reason: 'Diubah menjadi cuti (Cuti tahunan 6 Juli 2026 s.d. 7 Juli 2026)',
              before: { status: 'ABSENT' },
              after: { status: 'LEAVE' },
              approvedBy: null,
            },
          },
        ]),
      ).resolves.toBe(out);

      // HR-8: the days are written inside the approval's own transaction, after the decision.
      expect(tx(p)).toHaveBeenCalledTimes(1);
      expect(upsert).toHaveBeenCalledTimes(2);
      expect(upsert).toHaveBeenCalledWith({
        where: { employeeId_workDate: { employeeId: 'e1', workDate: d1 } },
        create: { employeeId: 'e1', depotId: 'd1', workDate: d1, lateMinutes: 0, status: 'LEAVE' },
        update: { status: 'LEAVE' },
      });
      expect(trail).toHaveBeenCalledWith({
        data: {
          attendanceId: 'a2',
          reason: 'Diubah menjadi cuti (Cuti tahunan 6 Juli 2026 s.d. 7 Juli 2026)',
          before: { status: 'ABSENT' },
          after: { status: 'LEAVE' },
          approvedBy: null,
        },
      });
      expect(m(p, 'leaveRequest').updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        upsert.mock.invocationCallOrder[0] as number,
      );

      expect(lockOf(p).values).toEqual(['leave:e1']);
      expect(m(p, 'leaveRequest').findFirst).toHaveBeenCalledWith({
        where: {
          employeeId: 'e1',
          id: { not: 'lv1' },
          status: 'APPROVED',
          startDate: { lte: write.endDate },
          endDate: { gte: write.startDate },
        },
        select: { id: true },
      });
      // The same status guard as `decide`: of two concurrent deciders only one matches.
      expect(m(p, 'leaveRequest').updateMany).toHaveBeenCalledWith({
        where: { id: 'lv1', status: 'PENDING_HR' },
        data: decision,
      });
    });

    it('approve throws a 409, and decides nothing, when another leave is already approved there', async () => {
      const p = makePrisma();
      m(p, 'leaveRequest').findUnique.mockResolvedValue({ ...write, id: 'lv1' });
      m(p, 'leaveRequest').findFirst.mockResolvedValue({ id: 'lv0' });
      const repo = new LeavePrismaRepository(asService(p));

      await expect(
        repo.approve('lv1', 'PENDING_HR', { status: 'APPROVED' }, []),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(m(p, 'leaveRequest').updateMany).not.toHaveBeenCalled();
    });

    it('approve answers null for a request that is gone, and when somebody decided it first', async () => {
      const p = makePrisma();
      const repo = new LeavePrismaRepository(asService(p));

      const day = {
        write: { employeeId: 'e1', depotId: 'd1', workDate: new Date('2026-07-06'), status: 'LEAVE' as const },
      };
      m(p, 'leaveRequest').findUnique.mockResolvedValueOnce(null);
      await expect(repo.approve('nope', 'PENDING_HR', { status: 'APPROVED' }, [day])).resolves.toBeNull();
      expect((p as unknown as { $executeRaw: jest.Mock }).$executeRaw).not.toHaveBeenCalled();

      m(p, 'leaveRequest').findUnique.mockResolvedValueOnce({ ...write, id: 'lv1' });
      m(p, 'leaveRequest').findFirst.mockResolvedValue(null);
      m(p, 'leaveRequest').updateMany.mockResolvedValue({ count: 0 });
      await expect(repo.approve('lv1', 'PENDING_HR', { status: 'APPROVED' }, [day])).resolves.toBeNull();
      // Lost to another decider: none of the days is written.
      expect(m(p, 'attendance').upsert).not.toHaveBeenCalled();
    });

    // HR-17 + HR-8: the decision, the quota back and the LEAVE rows gone, in one transaction.
    it('revoke locks, decides, gives the days back and removes the unpunched LEAVE rows', async () => {
      const p = makePrisma();
      const out = sentinel();
      m(p, 'leaveRequest').findUnique.mockResolvedValueOnce({ ...write, id: 'lv1' }).mockResolvedValue(out);
      m(p, 'leaveRequest').updateMany.mockResolvedValue({ count: 1 });
      m(p, 'attendance').deleteMany.mockResolvedValue({ count: 2 });
      const repo = new LeavePrismaRepository(asService(p));
      const days = [new Date('2026-07-08T00:00:00.000Z'), new Date('2026-07-09T00:00:00.000Z')];
      const decision = { status: 'CANCELLED' as const, decisionNote: 'Dicabut HR: salah input' };

      await expect(
        repo.revoke('lv1', 'APPROVED', decision, { year: 2026, days: 2 }, days),
      ).resolves.toBe(out);

      expect(tx(p)).toHaveBeenCalledTimes(1);
      const raw = (p as unknown as { $executeRaw: jest.Mock }).$executeRaw.mock.calls;
      expect(lockOf(p).values).toEqual(['leave:e1']);
      expect(m(p, 'leaveRequest').updateMany).toHaveBeenCalledWith({
        where: { id: 'lv1', status: 'APPROVED' },
        data: decision,
      });
      // The quota statement: floored at 0, for that employee and year.
      expect((raw[1][0] as string[]).join('?')).toContain('GREATEST("usedDays" -');
      expect(raw[1].slice(1)).toEqual([2, 'e1', 2026]);
      expect(m(p, 'attendance').deleteMany).toHaveBeenCalledWith({
        where: { employeeId: 'e1', workDate: { in: days }, status: 'LEAVE', checkInAt: null },
      });
    });

    it('revoke of a leave that charged no quota and has no days ahead writes only the decision', async () => {
      const p = makePrisma();
      m(p, 'leaveRequest').findUnique.mockResolvedValue({ ...write, id: 'lv1' });
      m(p, 'leaveRequest').updateMany.mockResolvedValue({ count: 1 });
      const repo = new LeavePrismaRepository(asService(p));

      await repo.revoke('lv1', 'APPROVED', { status: 'CANCELLED' }, null, []);

      // Only the lock: no quota statement, and no delete.
      expect((p as unknown as { $executeRaw: jest.Mock }).$executeRaw).toHaveBeenCalledTimes(1);
      expect(m(p, 'attendance').deleteMany).not.toHaveBeenCalled();
    });

    it('revoke changes nothing for a request that is gone, or that somebody decided first', async () => {
      const p = makePrisma();
      const repo = new LeavePrismaRepository(asService(p));

      m(p, 'leaveRequest').findUnique.mockResolvedValueOnce(null);
      await expect(
        repo.revoke('nope', 'APPROVED', { status: 'CANCELLED' }, { year: 2026, days: 1 }, []),
      ).resolves.toBeNull();
      expect((p as unknown as { $executeRaw: jest.Mock }).$executeRaw).not.toHaveBeenCalled();

      m(p, 'leaveRequest').findUnique.mockResolvedValueOnce({ ...write, id: 'lv1' });
      m(p, 'leaveRequest').updateMany.mockResolvedValue({ count: 0 });
      await expect(
        repo.revoke('lv1', 'APPROVED', { status: 'CANCELLED' }, { year: 2026, days: 1 }, [new Date()]),
      ).resolves.toBeNull();
      // The lock only: the quota and the rows are left alone.
      expect((p as unknown as { $executeRaw: jest.Mock }).$executeRaw).toHaveBeenCalledTimes(1);
      expect(m(p, 'attendance').deleteMany).not.toHaveBeenCalled();
    });
  });

  it('list builds the where from the filter and paginates in one transaction', async () => {
    const p = makePrisma();
    const rows = [sentinel()];
    m(p, 'leaveRequest').findMany.mockResolvedValue(rows);
    m(p, 'leaveRequest').count.mockResolvedValue(1);
    const repo = new LeavePrismaRepository(asService(p));
    await expect(
      repo.list({ employeeId: 'e1', depotIds: ['d1'], status: 'PENDING_HR', skip: 0, take: 20 }),
    ).resolves.toEqual({ rows: rows.map((r) => ({ ...r, employeeName: null })), total: 1 });
    expect(m(p, 'leaveRequest').findMany).toHaveBeenCalledWith({
      where: { employeeId: 'e1', depotId: { in: ['d1'] }, status: 'PENDING_HR' },
      // PG-06: whose leave each row is.
      include: { employee: { select: { fullName: true } } },
      orderBy: { createdAt: 'desc' },
      skip: 0,
      take: 20,
    });
    expect(tx(p)).toHaveBeenCalled();
  });

  it('list with no filter yields an empty where', async () => {
    const p = makePrisma();
    m(p, 'leaveRequest').findMany.mockResolvedValue([]);
    m(p, 'leaveRequest').count.mockResolvedValue(0);
    await new LeavePrismaRepository(asService(p)).list({ skip: 0, take: 20 });
    expect(m(p, 'leaveRequest').findMany).toHaveBeenCalledWith({
      where: {},
      include: { employee: { select: { fullName: true } } },
      orderBy: { createdAt: 'desc' },
      skip: 0,
      take: 20,
    });
  });

  it('listBlocking filters by employee and the given statuses', async () => {
    const p = makePrisma();
    m(p, 'leaveRequest').findMany.mockResolvedValue([]);
    await new LeavePrismaRepository(asService(p)).listBlocking('e1', ['PENDING_HR', 'APPROVED']);
    expect(m(p, 'leaveRequest').findMany).toHaveBeenCalledWith({
      where: { employeeId: 'e1', status: { in: ['PENDING_HR', 'APPROVED'] } },
    });
  });

  it('balance reads, creates on first use, and increments used days', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'leaveBalance').findUnique.mockResolvedValue(out);
    m(p, 'leaveBalance').upsert.mockResolvedValue(out);
    m(p, 'leaveBalance').update.mockResolvedValue(out);
    const repo = new LeavePrismaRepository(asService(p));
    const key = { employeeId_year: { employeeId: 'e1', year: 2026 } };

    await expect(repo.findBalance('e1', 2026)).resolves.toBe(out);
    expect(m(p, 'leaveBalance').findUnique).toHaveBeenCalledWith({ where: key });

    await repo.ensureBalance('e1', 2026, 12);
    expect(m(p, 'leaveBalance').upsert).toHaveBeenCalledWith({
      where: key,
      create: { employeeId: 'e1', year: 2026, quotaDays: 12 },
      // Empty update: a concurrent first request must not reset usedDays.
      update: {},
    });

    // The quota claim is one bounded statement; 1 row changed = claimed, 0 = would overflow.
    const executeRaw = (p as unknown as { $executeRaw: jest.Mock }).$executeRaw;
    executeRaw.mockResolvedValueOnce(1);
    await expect(repo.claimUsedDays('e1', 2026, 5)).resolves.toBe(true);
    executeRaw.mockResolvedValueOnce(0);
    await expect(repo.claimUsedDays('e1', 2026, 5)).resolves.toBe(false);
    executeRaw.mockResolvedValueOnce(1);
    await repo.releaseUsedDays('e1', 2026, 5);
    expect(executeRaw).toHaveBeenCalledTimes(3);
  });

  it('setBalance overwrites quota AND usedDays, and reports whether the year existed', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'leaveBalance').upsert.mockResolvedValue(out);
    const repo = new LeavePrismaRepository(asService(p));
    const key = { employeeId_year: { employeeId: 'e1', year: 2026 } };

    m(p, 'leaveBalance').findUnique.mockResolvedValue(null);
    await expect(repo.setBalance('e1', 2026, 12, 3)).resolves.toEqual({
      balance: out,
      existed: false,
    });
    expect(m(p, 'leaveBalance').upsert).toHaveBeenCalledWith({
      where: key,
      create: { employeeId: 'e1', year: 2026, quotaDays: 12, usedDays: 3 },
      // Unlike ensureBalance, the opening-balance import IS allowed to set usedDays.
      update: { quotaDays: 12, usedDays: 3 },
    });

    m(p, 'leaveBalance').findUnique.mockResolvedValue(out);
    await expect(repo.setBalance('e1', 2026, 15, 0)).resolves.toEqual({
      balance: out,
      existed: true,
    });
  });
});

// ── AnnouncementPrismaRepository ───────────────────────────────────────
describe('AnnouncementPrismaRepository', () => {
  const write = {
    title: 'Libur',
    body: 'Depot tutup',
    level: 'INFO' as const,
    scheduledAt: null,
    createdBy: 'hr-1',
  };

  it('creates the announcement and its targets in one nested write', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'announcement').create.mockResolvedValue(out);
    const repo = new AnnouncementPrismaRepository(asService(p));
    const targets = [{ dimension: 'DEPOT' as const, value: 'd1' }];

    await expect(repo.create(write, targets)).resolves.toBe(out);
    expect(m(p, 'announcement').create).toHaveBeenCalledWith({
      data: { ...write, targets: { create: targets } },
      include: { targets: true },
    });
  });

  it('always reads targets alongside the row', async () => {
    const p = makePrisma();
    m(p, 'announcement').findUnique.mockResolvedValue(null);
    m(p, 'announcement').findMany.mockResolvedValue([]);
    m(p, 'announcement').count.mockResolvedValue(0);
    const repo = new AnnouncementPrismaRepository(asService(p));

    await repo.findById('an1');
    expect(m(p, 'announcement').findUnique).toHaveBeenCalledWith({
      where: { id: 'an1' },
      include: { targets: true },
    });
    await expect(repo.list({ skip: 0, take: 10 })).resolves.toEqual({ rows: [], total: 0 });
    expect(m(p, 'announcement').findMany).toHaveBeenCalledWith({
      where: {},
      include: { targets: true },
      orderBy: { createdAt: 'desc' },
      skip: 0,
      take: 10,
    });
    await repo.list({ publishedOnly: true, skip: 0, take: 10 });
    expect(m(p, 'announcement').findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { publishedAt: { not: null } } }),
    );
    expect(tx(p)).toHaveBeenCalled();
  });

  it('listDue takes only unpublished rows whose schedule has passed', async () => {
    const p = makePrisma();
    const now = new Date('2026-08-01T09:00:00.000Z');
    m(p, 'announcement').findMany.mockResolvedValue([]);
    const repo = new AnnouncementPrismaRepository(asService(p));

    // H-18: the feed query narrows to THIS employee's audience before `take` applies —
    // the old `where: { publishedAt: { not: null } }` took the newest 50 notices in the
    // company and let other depots' traffic push a depot's own notice out of the window.
    await repo.listFeedFor(
      {
        employeeId: 'emp-1',
        depotId: 'depot-1',
        departmentId: 'dept-1',
        position: '  Kepala Depot  ',
      },
      5,
    );
    expect(m(p, 'announcement').findMany).toHaveBeenCalledWith({
      where: {
        publishedAt: { not: null },
        targets: {
          some: {
            OR: [
              { dimension: 'COMPANY' },
              { dimension: 'EMPLOYEE', value: 'emp-1' },
              { dimension: 'DEPOT', value: 'depot-1' },
              { dimension: 'DEPARTMENT', value: 'dept-1' },
              { dimension: 'POSITION', value: { equals: 'Kepala Depot', mode: 'insensitive' } },
            ],
          },
        },
      },
      include: { targets: true },
      orderBy: { publishedAt: 'desc' },
      take: 5,
    });

    // Staff above a single depot have no depotId: the DEPOT clause must be absent, not
    // `value: null`, or a target with a null value would match them.
    await repo.listFeedFor(
      { employeeId: 'emp-2', depotId: null, departmentId: null, position: '' },
      5,
    );
    expect(m(p, 'announcement').findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          publishedAt: { not: null },
          targets: {
            some: {
              OR: [{ dimension: 'COMPANY' }, { dimension: 'EMPLOYEE', value: 'emp-2' }],
            },
          },
        },
      }),
    );
    await repo.listDue(now);
    expect(m(p, 'announcement').findMany).toHaveBeenLastCalledWith({
      where: { publishedAt: null, scheduledAt: { not: null, lte: now } },
      include: { targets: true },
      orderBy: { scheduledAt: 'asc' },
    });
  });

  // HR-20: claiming is a compare-and-set on publishedAt IS NULL; only one caller sees count 1.
  it('claims a due notice only while it is unpublished', async () => {
    const p = makePrisma();
    const at = new Date('2026-08-01T10:00:00.000Z');
    m(p, 'announcement').updateMany.mockResolvedValueOnce({ count: 1 });
    await expect(
      new AnnouncementPrismaRepository(asService(p)).claimForPublish('an1', at),
    ).resolves.toBe(true);
    expect(m(p, 'announcement').updateMany).toHaveBeenCalledWith({
      where: { id: 'an1', publishedAt: null },
      data: { publishedAt: at },
    });
    m(p, 'announcement').updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      new AnnouncementPrismaRepository(asService(p)).claimForPublish('an1', at),
    ).resolves.toBe(false);
  });

  it('freezes the audience size when it stamps a row published', async () => {
    const p = makePrisma();
    const out = sentinel();
    const at = new Date('2026-08-01T10:00:00.000Z');
    m(p, 'announcement').update.mockResolvedValue(out);
    await expect(
      new AnnouncementPrismaRepository(asService(p)).markPublished('an1', at, 12),
    ).resolves.toBe(out);
    expect(m(p, 'announcement').update).toHaveBeenCalledWith({
      where: { id: 'an1' },
      data: { publishedAt: at, audienceSize: 12 },
    });
  });

  it('marks read with an empty update so the FIRST readAt survives', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'announcementRead').upsert.mockResolvedValue(out);
    m(p, 'announcementRead').count.mockResolvedValue(3);
    m(p, 'announcementRead').findMany.mockResolvedValue([{ announcementId: 'an1' }]);
    const repo = new AnnouncementPrismaRepository(asService(p));

    await expect(repo.markRead('an1', 'e1')).resolves.toBe(out);
    expect(m(p, 'announcementRead').upsert).toHaveBeenCalledWith({
      where: { announcementId_employeeId: { announcementId: 'an1', employeeId: 'e1' } },
      create: { announcementId: 'an1', employeeId: 'e1' },
      update: {},
    });
    await expect(repo.countReads('an1')).resolves.toBe(3);
    await expect(repo.listReadIdsFor('e1', ['an1', 'an2'])).resolves.toEqual(['an1']);
    expect(m(p, 'announcementRead').findMany).toHaveBeenCalledWith({
      where: { employeeId: 'e1', announcementId: { in: ['an1', 'an2'] } },
      select: { announcementId: true },
    });
  });
});

// ── AssetPrismaRepository ──────────────────────────────────────────────
describe('AssetPrismaRepository', () => {
  const write = {
    code: 'MTR-0001',
    type: 'MOTORCYCLE' as const,
    name: 'Honda Beat',
    brand: null,
    serialNo: null,
    value: null,
    depotId: 'd1',
    note: null,
  };

  it('create/update/findById are straight passthroughs', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'employeeAsset').create.mockResolvedValue(out);
    m(p, 'employeeAsset').update.mockResolvedValue(out);
    m(p, 'employeeAsset').findUnique.mockResolvedValue(out);
    const repo = new AssetPrismaRepository(asService(p));

    await expect(repo.create(write)).resolves.toBe(out);
    expect(m(p, 'employeeAsset').create).toHaveBeenCalledWith({ data: write });
    await expect(repo.update('as1', { name: 'Beat 2024' })).resolves.toBe(out);
    expect(m(p, 'employeeAsset').update).toHaveBeenCalledWith({
      where: { id: 'as1' },
      data: { name: 'Beat 2024' },
    });
    await expect(repo.findById('as1')).resolves.toBe(out);
  });

  it('list applies only the filters it was given, and pages', async () => {
    const p = makePrisma();
    m(p, 'employeeAsset').findMany.mockResolvedValue(['a']);
    m(p, 'employeeAsset').count.mockResolvedValue(1);
    const repo = new AssetPrismaRepository(asService(p));

    await expect(
      repo.list({
        depotIds: ['d1'],
        status: 'ASSIGNED',
        type: 'LAPTOP',
        holderId: 'e1',
        skip: 5,
        take: 10,
      }),
    ).resolves.toEqual({ rows: ['a'], total: 1 });
    expect(m(p, 'employeeAsset').findMany).toHaveBeenCalledWith({
      where: { depotId: { in: ['d1'] }, status: 'ASSIGNED', type: 'LAPTOP', holderId: 'e1' },
      orderBy: { code: 'asc' },
      skip: 5,
      take: 10,
    });

    await repo.list({ skip: 0, take: 20 });
    expect(m(p, 'employeeAsset').findMany).toHaveBeenLastCalledWith({
      where: {},
      orderBy: { code: 'asc' },
      skip: 0,
      take: 20,
    });
    expect(tx(p)).toHaveBeenCalled();
  });

  it('a move appends the log and updates the asset in ONE transaction', async () => {
    const p = makePrisma();
    const moved = sentinel();
    m(p, 'assetMovement').create.mockResolvedValue({});
    m(p, 'employeeAsset').update.mockResolvedValue(moved);
    const repo = new AssetPrismaRepository(asService(p));

    const movement = {
      assetId: 'as1',
      kind: 'ASSIGN' as const,
      fromEmployeeId: null,
      toEmployeeId: 'e1',
      condition: null,
      note: null,
      createdBy: 'hr-1',
    };
    await expect(repo.move(movement, { status: 'ASSIGNED', holderId: 'e1' })).resolves.toBe(moved);
    expect(m(p, 'assetMovement').create).toHaveBeenCalledWith({ data: movement });
    expect(m(p, 'employeeAsset').update).toHaveBeenCalledWith({
      where: { id: 'as1' },
      data: { status: 'ASSIGNED', holderId: 'e1' },
    });
    expect(tx(p)).toHaveBeenCalledTimes(1);
  });

  it('lists movements newest first', async () => {
    const p = makePrisma();
    m(p, 'assetMovement').findMany.mockResolvedValue([]);
    await new AssetPrismaRepository(asService(p)).listMovements('as1');
    expect(m(p, 'assetMovement').findMany).toHaveBeenCalledWith({
      where: { assetId: 'as1' },
      orderBy: { movedAt: 'desc' },
    });
  });
});

// ── DocumentPrismaRepository ───────────────────────────────────────────
describe('DocumentPrismaRepository', () => {
  const write = {
    employeeId: 'e1',
    type: 'KTP' as const,
    fileUrl: 'https://cdn/hr/documents/a.jpg',
    fileKey: 'hr/documents/a.jpg',
    mimeType: 'image/jpeg',
    sizeBytes: 1234,
    version: 1,
    uploadedBy: 'hr-1',
    expiresAt: null,
  };

  it('create / findById are straight passthroughs', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'employeeDocument').create.mockResolvedValue(out);
    m(p, 'employeeDocument').findUnique.mockResolvedValue(out);
    const repo = new DocumentPrismaRepository(asService(p));
    await expect(repo.create(write)).resolves.toBe(out);
    expect(m(p, 'employeeDocument').create).toHaveBeenCalledWith({ data: write });
    await expect(repo.findById('doc1')).resolves.toBe(out);
  });

  it('lists an employee’s documents grouped by type, newest version first', async () => {
    const p = makePrisma();
    m(p, 'employeeDocument').findMany.mockResolvedValue([]);
    await new DocumentPrismaRepository(asService(p)).listByEmployee('e1');
    expect(m(p, 'employeeDocument').findMany).toHaveBeenCalledWith({
      where: { employeeId: 'e1' },
      orderBy: [{ type: 'asc' }, { version: 'desc' }],
    });
  });

  it('findCurrent takes the newest row that has not been superseded', async () => {
    const p = makePrisma();
    m(p, 'employeeDocument').findFirst.mockResolvedValue(null);
    await new DocumentPrismaRepository(asService(p)).findCurrent('e1', 'KTP');
    expect(m(p, 'employeeDocument').findFirst).toHaveBeenCalledWith({
      where: { employeeId: 'e1', type: 'KTP', supersededById: null },
      orderBy: { version: 'desc' },
    });
  });

  it('markSuperseded points the old row at its replacement', async () => {
    const p = makePrisma();
    m(p, 'employeeDocument').update.mockResolvedValue({});
    await new DocumentPrismaRepository(asService(p)).markSuperseded('old', 'new');
    expect(m(p, 'employeeDocument').update).toHaveBeenCalledWith({
      where: { id: 'old' },
      data: { supersededById: 'new' },
    });
  });

  it('listPurgeable selects only departed, dormant staff — and returns the storage keys', async () => {
    const p = makePrisma();
    const cutoff = new Date('2026-01-01');
    m(p, 'employeeDocument').findMany.mockResolvedValue([]);
    await new DocumentPrismaRepository(asService(p)).listPurgeable(cutoff);
    expect(m(p, 'employeeDocument').findMany).toHaveBeenCalledWith({
      where: {
        employee: { status: { in: ['RESIGNED', 'INACTIVE'] }, updatedAt: { lt: cutoff } },
      },
      select: { id: true, fileKey: true },
    });
  });

  it('deleteMany reports how many rows went', async () => {
    const p = makePrisma();
    m(p, 'employeeDocument').deleteMany.mockResolvedValue({ count: 2 });
    await expect(new DocumentPrismaRepository(asService(p)).deleteMany(['a', 'b'])).resolves.toBe(
      2,
    );
    expect(m(p, 'employeeDocument').deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['a', 'b'] } },
    });
  });
});

// ── ShiftPrismaRepository ──────────────────────────────────────────────
describe('ShiftPrismaRepository', () => {
  const write = {
    depotId: 'd1',
    name: 'Morning',
    startTime: '08:00',
    endTime: '16:00',
    active: true,
  };

  it('create → shift.create({ data })', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'shift').create.mockResolvedValue(out);
    const repo = new ShiftPrismaRepository(asService(p));
    await expect(repo.create(write)).resolves.toBe(out);
    expect(m(p, 'shift').create).toHaveBeenCalledWith({ data: write });
  });

  it('update → shift.update({ where, data })', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'shift').update.mockResolvedValue(out);
    const repo = new ShiftPrismaRepository(asService(p));
    await expect(repo.update('id1', { active: false })).resolves.toBe(out);
    expect(m(p, 'shift').update).toHaveBeenCalledWith({
      where: { id: 'id1' },
      data: { active: false },
    });
  });

  it('delete → shift.delete({ where })', async () => {
    const p = makePrisma();
    m(p, 'shift').delete.mockResolvedValue({});
    const repo = new ShiftPrismaRepository(asService(p));
    await expect(repo.delete('id1')).resolves.toBeUndefined();
    expect(m(p, 'shift').delete).toHaveBeenCalledWith({ where: { id: 'id1' } });
  });

  // B2: deleting a shift that is still in use now 409s, and this count is what decides.
  // Missing one of the three references would delete a shift out from under a roster.
  it('counts assignments, employees and rotations as one number', async () => {
    const p = makePrisma();
    m(p, 'shiftAssignment').count.mockResolvedValue(2);
    m(p, 'employee').count.mockResolvedValue(3);
    (p.$queryRaw as jest.Mock).mockResolvedValue([{ n: BigInt(4) }]);

    await expect(new ShiftPrismaRepository(asService(p)).countReferences('s1')).resolves.toBe(9);
    expect(m(p, 'shiftAssignment').count).toHaveBeenCalledWith({ where: { shiftId: 's1' } });
    expect(m(p, 'employee').count).toHaveBeenCalledWith({ where: { shiftId: 's1' } });
  });

  // COUNT(*) always returns a row, but an empty result must read as "unused" rather than
  // NaN — a NaN here compares false against every threshold and the delete goes through.
  it('reads a rotation count of nothing as zero', async () => {
    const p = makePrisma();
    m(p, 'shiftAssignment').count.mockResolvedValue(0);
    m(p, 'employee').count.mockResolvedValue(0);
    (p.$queryRaw as jest.Mock).mockResolvedValue([]);

    await expect(new ShiftPrismaRepository(asService(p)).countReferences('s1')).resolves.toBe(0);
  });

  it('findById → shift.findUnique', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'shift').findUnique.mockResolvedValue(out);
    const repo = new ShiftPrismaRepository(asService(p));
    await expect(repo.findById('id1')).resolves.toBe(out);
    expect(m(p, 'shift').findUnique).toHaveBeenCalledWith({ where: { id: 'id1' } });
  });

  /*
   * B4: a depot sees its own shifts PLUS the network-wide ones, exactly as `listRotations`
   * and `findActiveForDepot` already do. This one excluded `depotId: null`, so the three
   * methods disagreed about the same rows — `/hr/shift` printed "shift terhapus" for a
   * shift in daily use, and `/hr/calendar` hid the shift that sets that depot's clock-in.
   */
  it('list(depotId) includes the network-wide shifts too; list() filters nothing', async () => {
    const p = makePrisma();
    m(p, 'shift').findMany.mockResolvedValue([]);
    const repo = new ShiftPrismaRepository(asService(p));
    await repo.list(['d1']);
    expect(m(p, 'shift').findMany).toHaveBeenCalledWith({
      where: { OR: [{ depotId: { in: ['d1'] } }, { depotId: null }] },
      orderBy: [{ depotId: 'asc' }, { startTime: 'asc' }],
    });
    await repo.list();
    expect(m(p, 'shift').findMany).toHaveBeenLastCalledWith({
      where: {},
      orderBy: [{ depotId: 'asc' }, { startTime: 'asc' }],
    });
  });

  // The lock that matters: all three reads answer the same question about a null depot.
  it('agrees with listRotations about network-wide rows', async () => {
    const p = makePrisma();
    m(p, 'shift').findMany.mockResolvedValue([]);
    m(p, 'shiftRotation').findMany.mockResolvedValue([]);
    const repo = new ShiftPrismaRepository(asService(p));
    await repo.list(['d1']);
    await repo.listRotations(['d1']);
    const shiftWhere = m(p, 'shift').findMany.mock.calls[0][0].where;
    const rotationWhere = m(p, 'shiftRotation').findMany.mock.calls[0][0].where;
    expect(shiftWhere).toEqual(rotationWhere);
  });

  it('findActiveForDepot → findFirst with OR + orderBy', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'shift').findFirst.mockResolvedValue(out);
    const repo = new ShiftPrismaRepository(asService(p));
    await expect(repo.findActiveForDepot('d1')).resolves.toBe(out);
    expect(m(p, 'shift').findFirst).toHaveBeenCalledWith({
      where: { active: true, OR: [{ depotId: 'd1' }, { depotId: null }] },
      orderBy: { depotId: 'desc' },
    });
  });
});

// ── Bonus / Deduction (adjustment) ─────────────────────────────────────
describe('Bonus/Deduction adjustment repositories', () => {
  it('BonusPrismaRepository forwards create + listByEmployeePeriod', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'bonus').create.mockResolvedValue(out);
    m(p, 'bonus').findMany.mockResolvedValue([]);
    const repo = new BonusPrismaRepository(asService(p));
    const data = {
      employeeId: 'e1',
      type: 'MANUAL' as const,
      amount: 100,
      periodMonth: '2026-07',
      note: null,
      createdBy: null,
    };
    await expect(repo.create(data)).resolves.toBe(out);
    expect(m(p, 'bonus').create).toHaveBeenCalledWith({ data });
    await repo.listByEmployeePeriod('e1', '2026-07');
    expect(m(p, 'bonus').findMany).toHaveBeenCalledWith({
      where: { employeeId: 'e1', periodMonth: '2026-07' },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('DeductionPrismaRepository forwards create + listByEmployeePeriod', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'deduction').create.mockResolvedValue(out);
    m(p, 'deduction').findMany.mockResolvedValue([]);
    const repo = new DeductionPrismaRepository(asService(p));
    const data = {
      employeeId: 'e1',
      type: 'MANUAL' as const,
      amount: 50,
      periodMonth: '2026-07',
      note: 'x',
      createdBy: 'hr',
    };
    await expect(repo.create(data)).resolves.toBe(out);
    expect(m(p, 'deduction').create).toHaveBeenCalledWith({ data });
    await repo.listByEmployeePeriod('e1', '2026-07');
    expect(m(p, 'deduction').findMany).toHaveBeenCalledWith({
      where: { employeeId: 'e1', periodMonth: '2026-07' },
      orderBy: { createdAt: 'desc' },
    });
  });

  /*
   * `findById` and `delete` are how an adjustment is UNDONE — the controller reads the row
   * to check the caller may touch it, then removes it. Neither had a test on either
   * repository: four functions on the money path with nothing pinning them, so a `delete`
   * that quietly became an update, or a `findById` that dropped its where clause, would
   * have travelled to production unremarked.
   */
  it('BonusPrismaRepository reads and removes one row by id', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'bonus').findUnique.mockResolvedValue(out);
    m(p, 'bonus').delete.mockResolvedValue(out);
    const repo = new BonusPrismaRepository(asService(p));

    await expect(repo.findById('b1')).resolves.toBe(out);
    expect(m(p, 'bonus').findUnique).toHaveBeenCalledWith({ where: { id: 'b1' } });
    // Returns nothing: the row is gone, and handing the caller the corpse invites a use.
    await expect(repo.delete('b1')).resolves.toBeUndefined();
    expect(m(p, 'bonus').delete).toHaveBeenCalledWith({ where: { id: 'b1' } });
  });

  it('DeductionPrismaRepository reads and removes one row by id', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'deduction').findUnique.mockResolvedValue(out);
    m(p, 'deduction').delete.mockResolvedValue(out);
    const repo = new DeductionPrismaRepository(asService(p));

    await expect(repo.findById('d1')).resolves.toBe(out);
    expect(m(p, 'deduction').findUnique).toHaveBeenCalledWith({ where: { id: 'd1' } });
    await expect(repo.delete('d1')).resolves.toBeUndefined();
    expect(m(p, 'deduction').delete).toHaveBeenCalledWith({ where: { id: 'd1' } });
  });
});

// ── ShiftPrismaRepository: rotations & assignments (C3) ────────────────
describe('ShiftPrismaRepository rotations & assignments', () => {
  const rotation = { name: 'A', depotId: null, pattern: { '1': 's1' }, active: true };

  it('rotation create/update/findById are straight passthroughs', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'shiftRotation').create.mockResolvedValue(out);
    m(p, 'shiftRotation').update.mockResolvedValue(out);
    m(p, 'shiftRotation').findUnique.mockResolvedValue(out);
    const repo = new ShiftPrismaRepository(asService(p));

    await expect(repo.createRotation(rotation)).resolves.toBe(out);
    expect(m(p, 'shiftRotation').create).toHaveBeenCalledWith({ data: rotation });
    await expect(repo.updateRotation('r1', { active: false })).resolves.toBe(out);
    expect(m(p, 'shiftRotation').update).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: { active: false },
    });
    await expect(repo.findRotationById('r1')).resolves.toBe(out);
  });

  it('listRotations gives a depot its own PLUS the network-wide ones', async () => {
    const p = makePrisma();
    m(p, 'shiftRotation').findMany.mockResolvedValue([]);
    const repo = new ShiftPrismaRepository(asService(p));
    await repo.listRotations(['d1']);
    expect(m(p, 'shiftRotation').findMany).toHaveBeenCalledWith({
      where: { OR: [{ depotId: { in: ['d1'] } }, { depotId: null }] },
      orderBy: [{ depotId: 'asc' }, { name: 'asc' }],
    });
    await repo.listRotations();
    expect(m(p, 'shiftRotation').findMany).toHaveBeenLastCalledWith({
      where: {},
      orderBy: [{ depotId: 'asc' }, { name: 'asc' }],
    });
  });

  it('assign appends; there is no update path for an assignment at all', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'shiftAssignment').create.mockResolvedValue(out);
    const data = {
      employeeId: 'e1',
      shiftId: 's1',
      rotationId: null,
      effectiveFrom: new Date('2026-08-01T00:00:00.000Z'),
      note: null,
      createdBy: 'hr-1',
    };
    await expect(new ShiftPrismaRepository(asService(p)).assign(data)).resolves.toBe(out);
    expect(m(p, 'shiftAssignment').create).toHaveBeenCalledWith({ data });
    expect(m(p, 'shiftAssignment').update).not.toHaveBeenCalled();
  });

  // HR-19: bounded by NEWEST first, so a cut drops superseded history rather than the
  // assignment an employee is working under today. The list still comes back oldest first,
  // which is what the tie-break in `assignmentInForce` (later in the list wins) relies on.
  it('listAllAssignmentsUpTo keeps the newest rows when bounded and returns them oldest first', async () => {
    const p = makePrisma();
    const onDate = new Date('2026-08-03T00:00:00.000Z');
    m(p, 'shiftAssignment').findMany.mockResolvedValue([{ id: 'new' }, { id: 'old' }]);
    const out = await new ShiftPrismaRepository(asService(p)).listAllAssignmentsUpTo(onDate, 5000);
    expect(m(p, 'shiftAssignment').findMany).toHaveBeenCalledWith({
      where: { effectiveFrom: { lte: onDate } },
      orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
      take: 5000,
    });
    expect(out.map((a) => a.id)).toEqual(['old', 'new']);
  });

  describe('claimShiftReminder', () => {
    const day = new Date('2026-10-23T00:00:00.000Z');

    it('wins the claim when the (employee, day) row is new', async () => {
      const p = makePrisma();
      m(p, 'shiftReminderSent').create.mockResolvedValue({});
      await expect(new ShiftPrismaRepository(asService(p)).claimShiftReminder('e1', day)).resolves.toBe(true);
      expect(m(p, 'shiftReminderSent').create).toHaveBeenCalledWith({
        data: { employeeId: 'e1', workDate: day },
      });
    });

    it('loses it when the unique key already exists', async () => {
      const p = makePrisma();
      m(p, 'shiftReminderSent').create.mockRejectedValue(Object.assign(new Error('dup'), { code: 'P2002' }));
      await expect(new ShiftPrismaRepository(asService(p)).claimShiftReminder('e1', day)).resolves.toBe(false);
    });

    it('does not swallow any other database error', async () => {
      const p = makePrisma();
      m(p, 'shiftReminderSent').create.mockRejectedValue(new Error('connection lost'));
      await expect(new ShiftPrismaRepository(asService(p)).claimShiftReminder('e1', day)).rejects.toThrow('connection lost');
    });
  });

  it('listAssignmentsUpTo takes only what had already started, oldest first', async () => {
    const p = makePrisma();
    const onDate = new Date('2026-08-03T00:00:00.000Z');
    m(p, 'shiftAssignment').findMany.mockResolvedValue([]);
    const repo = new ShiftPrismaRepository(asService(p));

    await repo.listAssignmentsUpTo('e1', onDate);
    expect(m(p, 'shiftAssignment').findMany).toHaveBeenCalledWith({
      where: { employeeId: 'e1', effectiveFrom: { lte: onDate } },
      orderBy: [{ effectiveFrom: 'asc' }, { createdAt: 'asc' }],
    });
    await repo.listAssignments('e1');
    expect(m(p, 'shiftAssignment').findMany).toHaveBeenLastCalledWith({
      where: { employeeId: 'e1' },
      orderBy: { effectiveFrom: 'desc' },
    });
  });
});

// ── AnalyticsPrismaRepository ──────────────────────────────────────────
describe('AnalyticsPrismaRepository', () => {
  /*
   * CA-1-43. Same two exclusions as the documents read: a leaver's contract end is not a
   * warning, and the list is a prompt to act rather than a register.
   */
  it('endingEmployments asks only for unfinished contracts of staff who are still here', async () => {
    const p = makePrisma();
    const cutoff = new Date('2026-08-01T00:00:00.000Z');
    m(p, 'employee').findMany.mockResolvedValue([
      {
        id: 'e-1',
        employeeCode: 'HR-0001',
        fullName: 'Budi',
        employmentStatus: 'PROBATION',
        contractEndDate: new Date('2026-07-02T00:00:00.000Z'),
      },
    ]);
    const repo = new AnalyticsPrismaRepository(asService(p));
    await expect(repo.endingEmployments(cutoff, ['d1'])).resolves.toEqual([
      {
        employeeId: 'e-1',
        employeeCode: 'HR-0001',
        fullName: 'Budi',
        employmentStatus: 'PROBATION',
        contractEndDate: '2026-07-02',
      },
    ]);
    const where = m(p, 'employee').findMany.mock.calls[0][0].where;
    expect(where.contractEndDate).toEqual({ not: null, lte: cutoff });
    expect(where.status).toEqual({ not: 'RESIGNED' });
    expect(where.depotId).toEqual({ in: ['d1'] });
  });

  /*
   * CA-1-47. A replaced document's old expiry is history, not a warning, and a leaver's
   * lapsed licence is nobody's problem — so both are filtered out at the query, where the
   * caller cannot forget them.
   */
  it('expiringDocuments asks only for current documents of staff who are still here', async () => {
    const p = makePrisma();
    const cutoff = new Date('2026-08-01T00:00:00.000Z');
    m(p, 'employeeDocument').findMany.mockResolvedValue([
      {
        type: 'SIM',
        expiresAt: new Date('2026-07-02T00:00:00.000Z'),
        employee: { id: 'e-1', employeeCode: 'HR-0001', fullName: 'Budi' },
      },
    ]);
    const repo = new AnalyticsPrismaRepository(asService(p));
    await expect(repo.expiringDocuments(cutoff, ['d1'])).resolves.toEqual([
      {
        employeeId: 'e-1',
        employeeCode: 'HR-0001',
        fullName: 'Budi',
        type: 'SIM',
        expiresAt: '2026-07-02',
      },
    ]);
    const where = m(p, 'employeeDocument').findMany.mock.calls[0][0].where;
    expect(where.supersededById).toBeNull();
    expect(where.expiresAt).toEqual({ not: null, lte: cutoff });
    expect(where.employee).toEqual({
      depotId: { in: ['d1'] },
      status: { not: 'RESIGNED' },
    });
  });

  /*
   * CA-1-62. Both lookups exist so the directory export can print the code a human typed
   * instead of the uuid the column stores. Neither has a Prisma relation to ride on.
   */
  it('departmentCodesByIds asks once for the distinct ids and returns an id->code map', async () => {
    const p = makePrisma();
    m(p, 'department').findMany.mockResolvedValue([
      { id: 'd1', code: 'OPS' },
      { id: 'd2', code: 'FIN' },
    ]);
    const repo = new AnalyticsPrismaRepository(asService(p));
    await expect(repo.departmentCodesByIds(['d1', 'd2', 'd1'])).resolves.toEqual(
      new Map([
        ['d1', 'OPS'],
        ['d2', 'FIN'],
      ]),
    );
    expect(m(p, 'department').findMany).toHaveBeenCalledWith({
      where: { id: { in: ['d1', 'd2'] } },
      select: { id: true, code: true },
    });
  });

  it('shiftNamesByIds returns an id->name map', async () => {
    const p = makePrisma();
    m(p, 'shift').findMany.mockResolvedValue([{ id: 's1', name: 'Pagi' }]);
    const repo = new AnalyticsPrismaRepository(asService(p));
    await expect(repo.shiftNamesByIds(['s1'])).resolves.toEqual(new Map([['s1', 'Pagi']]));
    expect(m(p, 'shift').findMany).toHaveBeenCalledWith({
      where: { id: { in: ['s1'] } },
      select: { id: true, name: true },
    });
  });

  it('neither lookup queries at all when a page of employees carries no ids', async () => {
    const p = makePrisma();
    const repo = new AnalyticsPrismaRepository(asService(p));
    await expect(repo.departmentCodesByIds([])).resolves.toEqual(new Map());
    await expect(repo.shiftNamesByIds([])).resolves.toEqual(new Map());
    expect(m(p, 'department').findMany).not.toHaveBeenCalled();
    expect(m(p, 'shift').findMany).not.toHaveBeenCalled();
  });

  it('headcountByStatus maps groupBy rows', async () => {
    const p = makePrisma();
    m(p, 'employee').groupBy.mockResolvedValue([{ status: 'ACTIVE', _count: { _all: 5 } }]);
    const repo = new AnalyticsPrismaRepository(asService(p));
    await expect(repo.headcountByStatus(['d1'])).resolves.toEqual([{ key: 'ACTIVE', count: 5 }]);
    expect(m(p, 'employee').groupBy).toHaveBeenCalledWith({
      by: ['status'],
      where: { depotId: { in: ['d1'] } },
      _count: { _all: true },
    });
  });

  it('headcountByEmploymentStatus maps groupBy rows (ACTIVE only)', async () => {
    const p = makePrisma();
    m(p, 'employee').groupBy.mockResolvedValue([
      { employmentStatus: 'PERMANENT', _count: { _all: 3 } },
    ]);
    const repo = new AnalyticsPrismaRepository(asService(p));
    await expect(repo.headcountByEmploymentStatus()).resolves.toEqual([
      { key: 'PERMANENT', count: 3 },
    ]);
    expect(m(p, 'employee').groupBy).toHaveBeenCalledWith({
      by: ['employmentStatus'],
      where: { depotId: undefined, status: 'ACTIVE' },
      _count: { _all: true },
    });
  });

  it('attendanceByStatus maps groupBy rows', async () => {
    const p = makePrisma();
    const wd = new Date('2026-07-01');
    m(p, 'attendance').groupBy.mockResolvedValue([{ status: 'PRESENT', _count: { _all: 2 } }]);
    const repo = new AnalyticsPrismaRepository(asService(p));
    await expect(repo.attendanceByStatus(wd, ['d1'])).resolves.toEqual([
      { key: 'PRESENT', count: 2 },
    ]);
    expect(m(p, 'attendance').groupBy).toHaveBeenCalledWith({
      by: ['status'],
      where: { workDate: wd, depotId: { in: ['d1'] } },
      _count: { _all: true },
    });
  });

  /*
   * HR-4: the photo sweep reads the values first (so the objects can be deleted) and clears
   * the columns after, both bounded per run — an unbounded UPDATE here would hold the table
   * every attendance write needs.
   */
  it('reads attendance photo values before the cutoff, then clears those rows', async () => {
    const p = makePrisma();
    const cutoff = new Date('2026-06-19T00:00:00.000Z');
    const where = {
      workDate: { lt: cutoff },
      OR: [{ checkInPhotoUrl: { not: null } }, { checkOutPhotoUrl: { not: null } }],
    };
    m(p, 'attendance').findMany.mockResolvedValueOnce([
      { checkInPhotoUrl: 'hr/attendance/a.jpg', checkOutPhotoUrl: null },
      { checkInPhotoUrl: null, checkOutPhotoUrl: 'hr/attendance/b.jpg' },
    ]);
    const repo = new AttendancePrismaRepository(asService(p));

    await expect(repo.photosBefore(cutoff, 500)).resolves.toEqual([
      'hr/attendance/a.jpg',
      'hr/attendance/b.jpg',
    ]);
    expect(m(p, 'attendance').findMany).toHaveBeenLastCalledWith({
      where,
      select: { checkInPhotoUrl: true, checkOutPhotoUrl: true },
      take: 500,
    });

    m(p, 'attendance').findMany.mockResolvedValueOnce([{ id: 'a-1' }, { id: 'a-2' }]);
    m(p, 'attendance').updateMany.mockResolvedValue({ count: 2 });
    await expect(repo.clearPhotosBefore(cutoff, 500)).resolves.toBe(2);
    expect(m(p, 'attendance').updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['a-1', 'a-2'] } },
      data: { checkInPhotoUrl: null, checkOutPhotoUrl: null },
    });

    // Nothing old enough: no UPDATE at all.
    m(p, 'attendance').updateMany.mockClear();
    m(p, 'attendance').findMany.mockResolvedValueOnce([]);
    await expect(repo.clearPhotosBefore(cutoff, 500)).resolves.toBe(0);
    expect(m(p, 'attendance').updateMany).not.toHaveBeenCalled();
  });

  it('summaryMany counts PRESENT/LATE/LEAVE per employee in one grouped query', async () => {
    const p = makePrisma();
    m(p, 'attendance').groupBy.mockResolvedValue([
      { employeeId: 'e1', status: 'PRESENT', _count: { _all: 18 } },
      { employeeId: 'e1', status: 'LATE', _count: { _all: 2 } },
      { employeeId: 'e1', status: 'LEAVE', _count: { _all: 1 } },
      { employeeId: 'e2', status: 'ABSENT', _count: { _all: 3 } },
    ]);
    const repo = new AttendancePrismaRepository(asService(p));
    const out = await repo.summaryMany(
      ['e1', 'e2'],
      new Date('2026-07-01'),
      new Date('2026-07-31'),
    );

    // Same arithmetic as summary(): presentDays counts PRESENT *and* LATE.
    expect(out.get('e1')).toEqual({ presentDays: 20, lateDays: 2, leaveDays: 1, pendingDays: 0 });
    expect(out.get('e2')).toEqual({ presentDays: 0, lateDays: 0, leaveDays: 0, pendingDays: 0 });
    expect(m(p, 'attendance').groupBy).toHaveBeenCalledTimes(1);
  });

  it('summaryMany asks nothing for an empty employee list', async () => {
    const p = makePrisma();
    const repo = new AttendancePrismaRepository(asService(p));
    expect((await repo.summaryMany([], new Date(), new Date())).size).toBe(0);
    expect(m(p, 'attendance').groupBy).not.toHaveBeenCalled();
  });

  // HR-2: a day held PENDING (a check-out past the shift cap, among other holds) pays no worked
  // time and no overtime, because payroll reads worked minutes off PRESENT and LATE rows only.
  it('listWorkedMinutes reads PRESENT and LATE days only, never a PENDING one', async () => {
    const p = makePrisma();
    const rows = [{ workDate: new Date('2026-07-06'), workingMinutes: 600, lateMinutes: 0, depotId: 'd1' }];
    m(p, 'attendance').findMany.mockResolvedValue(rows);
    const from = new Date('2026-07-01');
    const to = new Date('2026-07-31');
    const repo = new AttendancePrismaRepository(asService(p));

    await expect(repo.listWorkedMinutes('e1', from, to)).resolves.toBe(rows);
    expect(m(p, 'attendance').findMany).toHaveBeenCalledWith({
      where: { employeeId: 'e1', workDate: { gte: from, lte: to }, status: { in: ['PRESENT', 'LATE'] } },
      select: { workDate: true, workingMinutes: true, lateMinutes: true, depotId: true },
      orderBy: { workDate: 'asc' },
    });
  });

  it('depotSummaryFacts answers every depot in three queries, keyed by depot', async () => {
    const p = makePrisma();
    const wd = new Date('2026-07-01');
    m(p, 'attendance').groupBy.mockResolvedValue([
      { depotId: 'd1', status: 'LATE', _count: { _all: 2 } },
      { depotId: 'd1', status: 'PRESENT', _count: { _all: 7 } },
      { depotId: 'd2', status: 'ABSENT', _count: { _all: 1 } },
      // A punch with no depot on it cannot be attributed and must not crash the roll-up.
      { depotId: null, status: 'PRESENT', _count: { _all: 5 } },
    ]);
    m(p, 'employee').groupBy
      .mockResolvedValueOnce([
        { depotId: 'd1', _count: { _all: 9 } },
        { depotId: null, _count: { _all: 3 } },
      ])
      // HD-6 H2: the second read is who the month is waiting for.
      .mockResolvedValueOnce([
        { depotId: 'd1', _count: { _all: 8 } },
        { depotId: null, _count: { _all: 1 } },
      ]);
    // Prisma hands back a Decimal from a raw SUM; Number() reads it through toString.
    (p.$queryRaw as jest.Mock).mockResolvedValue([
      {
        depotId: 'd1',
        net: { toString: () => '0' },
        gross: { toString: () => '11000000' },
        // COUNT comes back from a raw query as a bigint.
        count: BigInt(9),
        draft: BigInt(3),
        final: BigInt(6),
      },
    ]);

    const repo = new AnalyticsPrismaRepository(asService(p));
    const facts = await repo.depotSummaryFacts(wd, '2026-07', ['d1', 'd2', 'd3']);

    expect(facts.get('d1')).toEqual({
      lateToday: 2,
      absentToday: 0,
      presentToday: 7,
      payrollMtdNet: 0,
      // CA-2-59: gross comes back from the same raw SUM, read the same way.
      payrollMtdGross: 11_000_000,
      // Flow 5a: and how many payslips stand behind it, so 0 can mean "not run yet".
      payrollCount: 9,
      payrollDraftCount: 3,
      // HD-6 H2: 6 employees finished, 8 expected: the month is not finished, whatever the slip count.
      payrollFinalCount: 6,
      payrollExpectedCount: 8,
      activeHeadcount: 9,
    });
    // Employed at any time in July: joined on or before the 31st (a mid-month joiner), and either
    // still active or left on or after the 1st (a mid-month leaver counts; one who left in June does not).
    const expectedWhere = m(p, 'employee').groupBy.mock.calls.at(-1)![0].where;
    expect(expectedWhere).toEqual({
      depotId: { in: ['d1', 'd2', 'd3'] },
      joinDate: { lte: new Date('2026-07-31T00:00:00.000Z') },
      OR: [{ status: 'ACTIVE' }, { exitDate: { gte: new Date('2026-07-01T00:00:00.000Z') } }],
    });
    expect(facts.get('d2')?.absentToday).toBe(1);
    // A depot with nothing at all is simply absent — the service decides what that means.
    expect(facts.has('d3')).toBe(false);
    expect(m(p, 'attendance').groupBy).toHaveBeenCalledTimes(1);
    // the cost totals, and the slips by the employee's own depot (finished check)
    expect(p.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('depotSummaryFacts reads a null payroll sum as zero, and asks nothing for no depots', async () => {
    const p = makePrisma();
    m(p, 'attendance').groupBy.mockResolvedValue([]);
    m(p, 'employee').groupBy.mockResolvedValue([]);
    (p.$queryRaw as jest.Mock).mockResolvedValue([{ depotId: 'd1', net: null, gross: null }]);
    const repo = new AnalyticsPrismaRepository(asService(p));

    const facts = await repo.depotSummaryFacts(new Date('2026-07-01'), '2026-07', ['d1']);
    expect(facts.get('d1')?.payrollMtdNet).toBe(0);
    expect(facts.get('d1')?.payrollMtdGross).toBe(0);

    const none = await repo.depotSummaryFacts(new Date('2026-07-01'), '2026-07', []);
    expect(none.size).toBe(0);
    expect(p.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('payrollTotals converts Decimals (and null → 0), scoped by depot', async () => {
    const p = makePrisma();
    const dec = (n: number): Prisma.Decimal => ({ toNumber: () => n }) as unknown as Prisma.Decimal;
    m(p, 'payroll').aggregate.mockResolvedValue({
      _sum: { gross: dec(1000), totalBonus: dec(100), totalDeduction: null, net: dec(900) },
      _count: { _all: 4 },
    });
    const repo = new AnalyticsPrismaRepository(asService(p));
    await expect(repo.payrollTotals('2026-07', ['d1'])).resolves.toEqual({
      gross: 1000,
      totalBonus: 100,
      totalDeduction: 0,
      net: 900,
      count: 4,
    });
    expect(m(p, 'payroll').aggregate).toHaveBeenCalledWith({
      where: { periodMonth: '2026-07', employee: { depotId: { in: ['d1'] } } },
      _sum: { gross: true, totalBonus: true, totalDeduction: true, net: true },
      _count: { _all: true },
    });
  });

  it('payrollTotals without depot omits the employee filter', async () => {
    const p = makePrisma();
    m(p, 'payroll').aggregate.mockResolvedValue({
      _sum: { gross: null, totalBonus: null, totalDeduction: null, net: null },
      _count: { _all: 0 },
    });
    const repo = new AnalyticsPrismaRepository(asService(p));
    await expect(repo.payrollTotals('2026-07')).resolves.toEqual({
      gross: 0,
      totalBonus: 0,
      totalDeduction: 0,
      net: 0,
      count: 0,
    });
    expect(m(p, 'payroll').aggregate).toHaveBeenCalledWith({
      where: { periodMonth: '2026-07' },
      _sum: { gross: true, totalBonus: true, totalDeduction: true, net: true },
      _count: { _all: true },
    });
  });

  it('payrollByStatus maps groupBy rows, scoped by depot', async () => {
    const p = makePrisma();
    m(p, 'payroll').groupBy.mockResolvedValue([{ status: 'PAID', _count: { _all: 7 } }]);
    const repo = new AnalyticsPrismaRepository(asService(p));
    await expect(repo.payrollByStatus('2026-07', ['d1'])).resolves.toEqual([
      { key: 'PAID', count: 7 },
    ]);
    expect(m(p, 'payroll').groupBy).toHaveBeenCalledWith({
      by: ['status'],
      where: { periodMonth: '2026-07', employee: { depotId: { in: ['d1'] } } },
      _count: { _all: true },
    });
  });

  it('payrollByStatus / payrollForReport without depot omit the employee filter', async () => {
    const p = makePrisma();
    m(p, 'payroll').groupBy.mockResolvedValue([]);
    m(p, 'payroll').findMany.mockResolvedValue([]);
    const repo = new AnalyticsPrismaRepository(asService(p));
    await repo.payrollByStatus('2026-07');
    expect(m(p, 'payroll').groupBy).toHaveBeenCalledWith({
      by: ['status'],
      where: { periodMonth: '2026-07' },
      _count: { _all: true },
    });
    await repo.payrollForReport('2026-07');
    expect(m(p, 'payroll').findMany).toHaveBeenCalledWith({
      where: { periodMonth: '2026-07' },
      include: { employee: { select: { employeeCode: true, fullName: true, depotId: true } } },
      orderBy: [{ employee: { employeeCode: 'asc' } }, { id: 'asc' }],
      take: 500,
    });
  });

  it('employeesForReport → employee.findMany ordered by code', async () => {
    const p = makePrisma();
    m(p, 'employee').findMany.mockResolvedValue([]);
    const repo = new AnalyticsPrismaRepository(asService(p));
    await repo.employeesForReport(['d1']);
    expect(m(p, 'employee').findMany).toHaveBeenCalledWith({
      where: { depotId: { in: ['d1'] } },
      orderBy: [{ employeeCode: 'asc' }, { id: 'asc' }],
      take: 500,
    });
  });

  it('attendanceForReport → attendance.findMany with range + include, excluding PENDING', async () => {
    const p = makePrisma();
    const from = new Date('2026-07-01');
    const to = new Date('2026-07-31');
    m(p, 'attendance').findMany.mockResolvedValue([]);
    const repo = new AnalyticsPrismaRepository(asService(p));
    await repo.attendanceForReport(from, to, ['d1']);
    expect(m(p, 'attendance').findMany).toHaveBeenCalledWith({
      where: {
        workDate: { gte: from, lte: to },
        depotId: { in: ['d1'] },
        status: { not: 'PENDING' },
      },
      include: { employee: { select: { employeeCode: true, fullName: true } } },
      orderBy: [{ workDate: 'asc' }, { employeeId: 'asc' }, { id: 'asc' }],
      take: 500,
    });
  });

  it('payrollForReport → payroll.findMany scoped + include', async () => {
    const p = makePrisma();
    m(p, 'payroll').findMany.mockResolvedValue([]);
    const repo = new AnalyticsPrismaRepository(asService(p));
    await repo.payrollForReport('2026-07', ['d1']);
    expect(m(p, 'payroll').findMany).toHaveBeenCalledWith({
      where: { periodMonth: '2026-07', employee: { depotId: { in: ['d1'] } } },
      include: { employee: { select: { employeeCode: true, fullName: true, depotId: true } } },
      orderBy: [{ employee: { employeeCode: 'asc' } }, { id: 'asc' }],
      take: 500,
    });
  });

  it('attendanceRollupsForReport reads the kept month counts, depot-scoped, with the person', async () => {
    const p = makePrisma();
    m(p, 'attendanceMonthRollup').findMany.mockResolvedValue([
      {
        month: '2026-03',
        present: 18,
        late: 2,
        absent: 1,
        leave: 1,
        holiday: 3,
        employee: { employeeCode: 'HR-9', fullName: 'Karyawan dihapus' },
      },
    ]);
    const repo = new AnalyticsPrismaRepository(asService(p));
    const out = await repo.attendanceRollupsForReport('2026-03', '2026-04', ['d1']);
    expect(m(p, 'attendanceMonthRollup').findMany).toHaveBeenCalledWith({
      where: { month: { gte: '2026-03', lte: '2026-04' }, depotId: { in: ['d1'] } },
      include: { employee: { select: { employeeCode: true, fullName: true } } },
      orderBy: [{ month: 'asc' }, { id: 'asc' }],
      take: 50000,
    });
    expect(out).toEqual([
      { month: '2026-03', employeeCode: 'HR-9', fullName: 'Karyawan dihapus', present: 18, late: 2, absent: 1, leave: 1, holiday: 3 },
    ]);
    await repo.attendanceRollupsForReport('2026-03', '2026-04');
    expect(m(p, 'attendanceMonthRollup').findMany.mock.calls[1][0].where).toEqual({
      month: { gte: '2026-03', lte: '2026-04' },
    });
  });

  // ── C4 report fetchers ──────────────────────────────────────────────
  const summary = { employee: { select: { employeeCode: true, fullName: true } } };
  const from = new Date('2026-07-01');
  const to = new Date('2026-07-31');

  it('lateForReport takes LATE rows only — an absence has no arrival to be late by', async () => {
    const p = makePrisma();
    m(p, 'attendance').findMany.mockResolvedValue([]);
    await new AnalyticsPrismaRepository(asService(p)).lateForReport(from, to, ['d1']);
    expect(m(p, 'attendance').findMany).toHaveBeenCalledWith({
      where: { workDate: { gte: from, lte: to }, depotId: { in: ['d1'] }, status: 'LATE' },
      include: summary,
      orderBy: [{ lateMinutes: 'desc' }, { workDate: 'asc' }, { id: 'asc' }],
      take: 500,
    });
  });

  it('leaveForReport matches by OVERLAP, so leave crossing the edge is included', async () => {
    const p = makePrisma();
    m(p, 'leaveRequest').findMany.mockResolvedValue([]);
    await new AnalyticsPrismaRepository(asService(p)).leaveForReport(from, to, ['d1']);
    expect(m(p, 'leaveRequest').findMany).toHaveBeenCalledWith({
      where: { startDate: { lte: to }, endDate: { gte: from }, depotId: { in: ['d1'] } },
      include: summary,
      orderBy: [{ startDate: 'asc' }, { employeeId: 'asc' }, { id: 'asc' }],
      take: 500,
    });
  });

  it('performanceForReport ranks by score and scopes through the employee', async () => {
    const p = makePrisma();
    m(p, 'performanceReview').findMany.mockResolvedValue([]);
    const repo = new AnalyticsPrismaRepository(asService(p));
    await repo.performanceForReport('2026-07', ['d1']);
    expect(m(p, 'performanceReview').findMany).toHaveBeenCalledWith({
      where: { periodMonth: '2026-07', employee: { depotId: { in: ['d1'] } } },
      include: summary,
      orderBy: [{ score: 'desc' }, { id: 'asc' }],
      take: 500,
    });
    await repo.performanceForReport('2026-07');
    expect(m(p, 'performanceReview').findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { periodMonth: '2026-07' } }),
    );
  });

  it('assetsForReport includes the holder', async () => {
    const p = makePrisma();
    m(p, 'employeeAsset').findMany.mockResolvedValue([]);
    await new AnalyticsPrismaRepository(asService(p)).assetsForReport(['d1']);
    expect(m(p, 'employeeAsset').findMany).toHaveBeenCalledWith({
      where: { depotId: { in: ['d1'] } },
      include: { holder: { select: { employeeCode: true, fullName: true } } },
      orderBy: [{ status: 'asc' }, { code: 'asc' }, { id: 'asc' }],
      take: 500,
    });
  });

  it('announcementsForReport aggregates the read count in the query', async () => {
    const p = makePrisma();
    m(p, 'announcement').findMany.mockResolvedValue([]);
    await new AnalyticsPrismaRepository(asService(p)).announcementsForReport(from, to);
    expect(m(p, 'announcement').findMany).toHaveBeenCalledWith({
      where: { publishedAt: { gte: from, lte: to } },
      include: { targets: true, _count: { select: { reads: true } } },
      orderBy: [{ publishedAt: 'desc' }, { id: 'asc' }],
      take: 500,
    });
  });

  it('announcementsForReport narrows to a depot-scoped caller', async () => {
    const p = makePrisma();
    m(p, 'announcement').findMany.mockResolvedValue([]);
    await new AnalyticsPrismaRepository(asService(p)).announcementsForReport(from, to, ['d1']);
    // CA-1-31: COMPANY reaches everyone so it must survive; DEPOT reaches only the named
    // depots. Term for term the same rule as the console list and the by-id read.
    expect(m(p, 'announcement').findMany).toHaveBeenCalledWith({
      where: {
        publishedAt: { gte: from, lte: to },
        OR: [
          { targets: { some: { dimension: 'COMPANY' } } },
          { targets: { some: { dimension: 'DEPOT', value: { in: ['d1'] } } } },
        ],
      },
      include: { targets: true, _count: { select: { reads: true } } },
      orderBy: [{ publishedAt: 'desc' }, { id: 'asc' }],
      take: 500,
    });
  });

  it('walks an export past the first page with a cursor', async () => {
    const p = makePrisma();
    const page = Array.from({ length: 500 }, (_, i) => ({ id: `e-${i}` }));
    m(p, 'employee')
      .findMany.mockResolvedValueOnce(page)
      .mockResolvedValueOnce([{ id: 'e-500' }]);
    const rows = await new AnalyticsPrismaRepository(asService(p)).employeesForReport(['d1']);
    expect(rows).toHaveLength(501);
    expect(m(p, 'employee').findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: { id: 'e-499' }, skip: 1 }),
    );
  });

  it('refuses an export past the row ceiling rather than cutting the file short', async () => {
    const p = makePrisma();
    // Every page full: the export would never end, which is the range that must not be
    // silently truncated into a payroll file nobody can tell is incomplete.
    m(p, 'employee').findMany.mockResolvedValue(
      Array.from({ length: 500 }, (_, i) => ({ id: `e-${i}` })),
    );
    await expect(
      new AnalyticsPrismaRepository(asService(p)).employeesForReport(['d1']),
    ).rejects.toThrow(/melebihi 50000 baris/);
  });
});

// ── AttendancePrismaRepository ─────────────────────────────────────────
describe('AttendancePrismaRepository', () => {
  it('findByEmployeeAndDate → composite findUnique', async () => {
    const p = makePrisma();
    const wd = new Date('2026-07-01');
    const out = sentinel();
    m(p, 'attendance').findUnique.mockResolvedValue(out);
    const repo = new AttendancePrismaRepository(asService(p));
    await expect(repo.findByEmployeeAndDate('e1', wd)).resolves.toBe(out);
    expect(m(p, 'attendance').findUnique).toHaveBeenCalledWith({
      where: { employeeId_workDate: { employeeId: 'e1', workDate: wd } },
    });
  });

  it('findById → findUnique by id', async () => {
    const p = makePrisma();
    m(p, 'attendance').findUnique.mockResolvedValue(null);
    const repo = new AttendancePrismaRepository(asService(p));
    await expect(repo.findById('a1')).resolves.toBeNull();
    expect(m(p, 'attendance').findUnique).toHaveBeenCalledWith({ where: { id: 'a1' } });
  });

  it('upsertManual with full patch builds create+update', async () => {
    const p = makePrisma();
    const wd = new Date('2026-07-01');
    const ci = new Date('2026-07-01T08:00:00Z');
    const co = new Date('2026-07-01T16:00:00Z');
    m(p, 'attendance').upsert.mockResolvedValue(sentinel());
    const repo = new AttendancePrismaRepository(asService(p));
    await repo.upsertManual({
      employeeId: 'e1',
      depotId: 'd1',
      workDate: wd,
      status: 'LATE',
      lateMinutes: 5,
      checkInAt: ci,
      checkOutAt: co,
    });
    expect(m(p, 'attendance').upsert).toHaveBeenCalledWith({
      where: { employeeId_workDate: { employeeId: 'e1', workDate: wd } },
      create: {
        employeeId: 'e1',
        depotId: 'd1',
        workDate: wd,
        lateMinutes: 5,
        status: 'LATE',
        checkInAt: ci,
        checkOutAt: co,
      },
      update: { status: 'LATE', lateMinutes: 5, checkInAt: ci, checkOutAt: co },
    });
  });

  it('upsertManual with minimal input defaults lateMinutes to 0', async () => {
    const p = makePrisma();
    const wd = new Date('2026-07-01');
    m(p, 'attendance').upsert.mockResolvedValue(sentinel());
    const repo = new AttendancePrismaRepository(asService(p));
    await repo.upsertManual({ employeeId: 'e1', depotId: 'd1', workDate: wd, status: 'ABSENT' });
    expect(m(p, 'attendance').upsert).toHaveBeenCalledWith({
      where: { employeeId_workDate: { employeeId: 'e1', workDate: wd } },
      create: { employeeId: 'e1', depotId: 'd1', workDate: wd, lateMinutes: 0, status: 'ABSENT' },
      update: { status: 'ABSENT' },
    });
  });

  it('recordAdjustment serializes before/after, null → JsonNull', async () => {
    const p = makePrisma();
    m(p, 'attendanceAdjustment').create.mockResolvedValue({});
    const repo = new AttendancePrismaRepository(asService(p));
    await repo.recordAdjustment({
      attendanceId: 'a1',
      reason: 'fix',
      before: { x: 1 },
      after: null,
      approvedBy: 'hr',
    });
    expect(m(p, 'attendanceAdjustment').create).toHaveBeenCalledWith({
      data: {
        attendanceId: 'a1',
        reason: 'fix',
        before: { x: 1 },
        after: Prisma.JsonNull,
        approvedBy: 'hr',
      },
    });
  });

  it('create → attendance.create({ data })', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'attendance').create.mockResolvedValue(out);
    const repo = new AttendancePrismaRepository(asService(p));
    const input = {
      employeeId: 'e1',
      depotId: 'd1',
      workDate: new Date('2026-07-01'),
      checkInAt: new Date(),
      checkInPhotoUrl: null,
      checkInScore: 0.9,
      checkInLat: 1,
      checkInLng: 2,
      lateMinutes: 0,
      status: 'PRESENT' as const,
    };
    await expect(repo.create(input)).resolves.toBe(out);
    expect(m(p, 'attendance').create).toHaveBeenCalledWith({ data: input });
  });

  // Q-8: summary() no longer runs three counts in a read-only transaction — it asks
  // summaryMany() for the one employee, which is a single groupBy.
  it('summary reads one grouped query and maps the status split', async () => {
    const p = makePrisma();
    const from = new Date('2026-07-01');
    const to = new Date('2026-07-31');
    m(p, 'attendance').groupBy.mockResolvedValue([
      { employeeId: 'e1', status: 'PRESENT', _count: { _all: 17 } },
      { employeeId: 'e1', status: 'LATE', _count: { _all: 3 } },
      { employeeId: 'e1', status: 'LEAVE', _count: { _all: 1 } },
      // D2: counted on its own so payroll can keep it out of absence.
      { employeeId: 'e1', status: 'PENDING', _count: { _all: 2 } },
    ]);
    const repo = new AttendancePrismaRepository(asService(p));
    await expect(repo.summary('e1', from, to)).resolves.toEqual({
      presentDays: 20,
      lateDays: 3,
      leaveDays: 1,
      pendingDays: 2,
    });
    expect(m(p, 'attendance').groupBy).toHaveBeenCalledWith({
      by: ['employeeId', 'status'],
      where: { employeeId: { in: ['e1'] }, workDate: { gte: from, lte: to } },
      _count: { _all: true },
    });
    expect(m(p, 'attendance').count).not.toHaveBeenCalled();
  });

  it('summary returns zeroes for an employee with no rows in the window', async () => {
    const p = makePrisma();
    m(p, 'attendance').groupBy.mockResolvedValue([]);
    const repo = new AttendancePrismaRepository(asService(p));
    await expect(repo.summary('e1', new Date(), new Date())).resolves.toEqual({
      presentDays: 0,
      lateDays: 0,
      leaveDays: 0,
      pendingDays: 0,
    });
  });

  const checkOutPatch = () => ({
    checkOutAt: new Date(),
    checkOutPhotoUrl: null,
    checkOutScore: 0.8,
    checkOutLat: 1,
    checkOutLng: 2,
    workingMinutes: 480,
  });

  it('patchCheckOut closes only a row that is still open, and returns it', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'attendance').updateMany.mockResolvedValue({ count: 1 });
    m(p, 'attendance').findUnique.mockResolvedValue(out);
    const repo = new AttendancePrismaRepository(asService(p));
    const patch = checkOutPatch();
    await expect(repo.patchCheckOut('a1', patch)).resolves.toBe(out);
    expect(m(p, 'attendance').updateMany).toHaveBeenCalledWith({
      where: { id: 'a1', checkOutAt: null },
      data: patch,
    });
  });

  it('noteIntegrity writes the verdict beside the punch it is about', async () => {
    const p = makePrisma();
    const repo = new AttendancePrismaRepository(asService(p));
    await repo.noteIntegrity('a1', 'in', 'MEETS_DEVICE_INTEGRITY');
    await repo.noteIntegrity('a1', 'out', 'NO_INTEGRITY');
    expect(m(p, 'attendance').update.mock.calls.map(([arg]) => arg)).toEqual([
      { where: { id: 'a1' }, data: { checkInIntegrity: 'MEETS_DEVICE_INTEGRITY' } },
      { where: { id: 'a1' }, data: { checkOutIntegrity: 'NO_INTEGRITY' } },
    ]);
  });

  it('patchCheckOut answers null for a row a twin already closed, and reads nothing', async () => {
    const p = makePrisma();
    m(p, 'attendance').updateMany.mockResolvedValue({ count: 0 });
    const repo = new AttendancePrismaRepository(asService(p));
    await expect(repo.patchCheckOut('a1', checkOutPatch())).resolves.toBeNull();
    expect(m(p, 'attendance').findUnique).not.toHaveBeenCalled();
  });

  it('patchStatus → attendance.update with the settled status', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'attendance').update.mockResolvedValue(out);
    const repo = new AttendancePrismaRepository(asService(p));
    await expect(repo.patchStatus('a1', 'ABSENT')).resolves.toBe(out);
    expect(m(p, 'attendance').update).toHaveBeenCalledWith({
      where: { id: 'a1' },
      data: { status: 'ABSENT' },
    });
  });

  it('list filters by status for the PENDING approval queue', async () => {
    const p = makePrisma();
    m(p, 'attendance').findMany.mockResolvedValue([]);
    m(p, 'attendance').count.mockResolvedValue(0);
    const repo = new AttendancePrismaRepository(asService(p));
    await repo.list({ status: 'PENDING', skip: 0, take: 1 });
    expect(m(p, 'attendance').findMany).toHaveBeenCalledWith({
      where: { status: 'PENDING' },
      // CA-1-01: the name travels with the row now — approving an attendance without
      // it is a decision about a person nobody named.
      include: { employee: { select: { fullName: true } } },
      orderBy: { workDate: 'desc' },
      skip: 0,
      take: 1,
    });
  });

  it('list builds full where from filter and paginates in a transaction', async () => {
    const p = makePrisma();
    const from = new Date('2026-07-01');
    const to = new Date('2026-07-31');
    const rows = [sentinel()];
    m(p, 'attendance').findMany.mockResolvedValue(rows);
    m(p, 'attendance').count.mockResolvedValue(1);
    const repo = new AttendancePrismaRepository(asService(p));
    await expect(
      repo.list({ depotIds: ['d1'], employeeId: 'e1', from, to, skip: 10, take: 5 }),
    ).resolves.toEqual({ rows: rows.map((r) => ({ ...r, employeeName: null })), total: 1 });
    const where = { depotId: { in: ['d1'] }, employeeId: 'e1', workDate: { gte: from, lte: to } };
    expect(m(p, 'attendance').findMany).toHaveBeenCalledWith({
      where,
      // CA-1-01: the name travels with the row now — approving an attendance without
      // it is a decision about a person nobody named.
      include: { employee: { select: { fullName: true } } },
      orderBy: { workDate: 'desc' },
      skip: 10,
      take: 5,
    });
    expect(m(p, 'attendance').count).toHaveBeenCalledWith({ where });
  });

  it('list with empty filter yields empty where', async () => {
    const p = makePrisma();
    m(p, 'attendance').findMany.mockResolvedValue([]);
    m(p, 'attendance').count.mockResolvedValue(0);
    const repo = new AttendancePrismaRepository(asService(p));
    await repo.list({ skip: 0, take: 20 });
    expect(m(p, 'attendance').findMany).toHaveBeenCalledWith({
      where: {},
      // CA-1-01: the name travels with the row now.
      include: { employee: { select: { fullName: true } } },
      orderBy: { workDate: 'desc' },
      skip: 0,
      take: 20,
    });
  });

  it('list with an open-ended range covers gte-only and lte-only', async () => {
    const p = makePrisma();
    const from = new Date('2026-07-01');
    const to = new Date('2026-07-31');
    m(p, 'attendance').findMany.mockResolvedValue([]);
    m(p, 'attendance').count.mockResolvedValue(0);
    const repo = new AttendancePrismaRepository(asService(p));
    await repo.list({ from, skip: 0, take: 20 });
    expect(m(p, 'attendance').findMany).toHaveBeenLastCalledWith({
      where: { workDate: { gte: from } },
      // CA-1-01: the name travels with the row now — approving an attendance without
      // it is a decision about a person nobody named.
      include: { employee: { select: { fullName: true } } },
      orderBy: { workDate: 'desc' },
      skip: 0,
      take: 20,
    });
    await repo.list({ to, skip: 0, take: 20 });
    expect(m(p, 'attendance').findMany).toHaveBeenLastCalledWith({
      where: { workDate: { lte: to } },
      // CA-1-01: the name travels with the row now — approving an attendance without
      // it is a decision about a person nobody named.
      include: { employee: { select: { fullName: true } } },
      orderBy: { workDate: 'desc' },
      skip: 0,
      take: 20,
    });
  });
});

// ── AuditPrismaRepository ──────────────────────────────────────────────
describe('AuditPrismaRepository', () => {
  it('write serializes snapshots (non-null passthrough)', async () => {
    const p = makePrisma();
    m(p, 'auditLog').create.mockResolvedValue({});
    const repo = new AuditPrismaRepository(asService(p));
    await repo.write({
      actorId: 'u1',
      action: 'UPDATE',
      entity: 'Employee',
      entityId: 'e1',
      before: { a: 1 },
      after: { a: 2 },
      ip: '127.0.0.1',
    });
    expect(m(p, 'auditLog').create).toHaveBeenCalledWith({
      data: {
        actorId: 'u1',
        action: 'UPDATE',
        entity: 'Employee',
        entityId: 'e1',
        before: { a: 1 },
        after: { a: 2 },
        ip: '127.0.0.1',
      },
    });
  });

  it('write maps nullish snapshots to JsonNull', async () => {
    const p = makePrisma();
    m(p, 'auditLog').create.mockResolvedValue({});
    const repo = new AuditPrismaRepository(asService(p));
    await repo.write({
      actorId: null,
      action: 'DELETE',
      entity: 'Loan',
      entityId: null,
      before: null,
      after: null,
      ip: null,
    });
    expect(m(p, 'auditLog').create).toHaveBeenCalledWith({
      data: {
        actorId: null,
        action: 'DELETE',
        entity: 'Loan',
        entityId: null,
        before: Prisma.JsonNull,
        after: Prisma.JsonNull,
        ip: null,
      },
    });
  });

  it('list paginates in a transaction', async () => {
    const p = makePrisma();
    const rows = [sentinel()];
    m(p, 'auditLog').findMany.mockResolvedValue(rows);
    m(p, 'auditLog').count.mockResolvedValue(1);
    const repo = new AuditPrismaRepository(asService(p));
    await expect(
      repo.list({ entity: 'Employee', entityId: 'e1', actorId: 'u1', skip: 0, take: 50 }),
    ).resolves.toEqual({ rows, total: 1 });
    const where = { entity: 'Employee', entityId: 'e1', actorId: 'u1' };
    expect(m(p, 'auditLog').findMany).toHaveBeenCalledWith({
      where,
      orderBy: { at: 'desc' },
      skip: 0,
      take: 50,
    });
    expect(m(p, 'auditLog').count).toHaveBeenCalledWith({ where });
  });

  // HR-2: this trail is a second audit table in a second database, and the retention sweep
  // had never been pointed at it, so it grew forever with departed staff's data in it.
  it('deleteBefore removes rows older than the cutoff', async () => {
    const p = makePrisma();
    m(p, 'auditLog').deleteMany.mockResolvedValue({ count: 7 });
    const repo = new AuditPrismaRepository(asService(p));
    await expect(repo.deleteBefore(new Date('2026-01-01'))).resolves.toBe(7);
    // A pay row is never swept unless a (ten-year) cutoff for it is given: the database refuses it, and one
    // refused row fails the whole statement.
    expect(m(p, 'auditLog').deleteMany).toHaveBeenCalledWith({
      where: { OR: [{ longKeep: false, at: { lt: new Date('2026-01-01') } }] },
    });
    await repo.deleteBefore(new Date('2026-01-01'), new Date('2016-01-01'));
    expect(m(p, 'auditLog').deleteMany).toHaveBeenLastCalledWith({
      where: {
        OR: [
          { longKeep: false, at: { lt: new Date('2026-01-01') } },
          { longKeep: true, at: { lt: new Date('2016-01-01') } },
        ],
      },
    });
  });
});

// ── BonusRulePrismaRepository ──────────────────────────────────────────
describe('BonusRulePrismaRepository', () => {
  const write = {
    depotId: 'd1',
    bonusType: 'ATTENDANCE' as const,
    name: 'Perfect',
    metric: 'present',
    op: '>=',
    threshold: 26,
    rewardKind: 'FIXED',
    rewardValue: 100000,
    active: true,
    createdBy: 'hr',
  };

  it('create/update/findById passthrough', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'bonusRule').create.mockResolvedValue(out);
    m(p, 'bonusRule').update.mockResolvedValue(out);
    m(p, 'bonusRule').findUnique.mockResolvedValue(out);
    const repo = new BonusRulePrismaRepository(asService(p));
    await expect(repo.create(write)).resolves.toBe(out);
    expect(m(p, 'bonusRule').create).toHaveBeenCalledWith({ data: write });
    await expect(repo.update('r1', { active: false })).resolves.toBe(out);
    expect(m(p, 'bonusRule').update).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: { active: false },
    });
    await expect(repo.findById('r1')).resolves.toBe(out);
    expect(m(p, 'bonusRule').findUnique).toHaveBeenCalledWith({ where: { id: 'r1' } });
  });

  it('listActiveForDepot merges depot + global defaults', async () => {
    const p = makePrisma();
    m(p, 'bonusRule').findMany.mockResolvedValue([]);
    const repo = new BonusRulePrismaRepository(asService(p));
    await repo.listActiveForDepot('d1');
    expect(m(p, 'bonusRule').findMany).toHaveBeenCalledWith({
      where: { active: true, OR: [{ depotId: 'd1' }, { depotId: null }] },
      orderBy: { createdAt: 'asc' },
    });
  });

  it('list scopes: undefined → all, null → global, id → depot', async () => {
    const p = makePrisma();
    m(p, 'bonusRule').findMany.mockResolvedValue([]);
    const repo = new BonusRulePrismaRepository(asService(p));
    await repo.list();
    expect(m(p, 'bonusRule').findMany).toHaveBeenLastCalledWith({
      where: {},
      orderBy: { createdAt: 'desc' },
    });
    await repo.list(null);
    expect(m(p, 'bonusRule').findMany).toHaveBeenLastCalledWith({
      where: { depotId: null },
      orderBy: { createdAt: 'desc' },
    });
    await repo.list('d1');
    expect(m(p, 'bonusRule').findMany).toHaveBeenLastCalledWith({
      where: { depotId: 'd1' },
      orderBy: { createdAt: 'desc' },
    });
    // CA-1-31: an array is a depot-scoped caller. Their own depots AND the global defaults,
    // because a global rule pays out at every depot — the same merge `listActiveForDepot`
    // does one method up.
    await repo.list(['d1', 'd2']);
    expect(m(p, 'bonusRule').findMany).toHaveBeenLastCalledWith({
      where: { OR: [{ depotId: { in: ['d1', 'd2'] } }, { depotId: null }] },
      orderBy: { createdAt: 'desc' },
    });
  });
});

// ── EmployeePrismaRepository ───────────────────────────────────────────
describe('EmployeePrismaRepository list by login (flow PR-2a-ii)', () => {
  it('narrows to the employee behind one login', async () => {
    const p = makePrisma();
    m(p, 'employee').findMany.mockResolvedValue([]);
    m(p, 'employee').count.mockResolvedValue(0);
    await new EmployeePrismaRepository(p as never).list({ authSubjectId: 'auth-9', skip: 0, take: 1 });
    expect(m(p, 'employee').findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ authSubjectId: 'auth-9' }) }),
    );
  });
});

describe('EmployeePrismaRepository retention (M23-21)', () => {
  const CUTOFF = new Date('2026-01-01T00:00:00.000Z');
  const DEPARTED = { status: { in: ['RESIGNED', 'INACTIVE'] }, updatedAt: { lt: CUTOFF } };

  it('counts only departed rows dormant since before the cutoff', async () => {
    const p = makePrisma();
    m(p, 'employee').count.mockResolvedValue(5);
    expect(await new EmployeePrismaRepository(p as never).countRetentionEligible(CUTOFF)).toBe(5);
    expect(m(p, 'employee').count).toHaveBeenCalledWith({ where: DEPARTED });
  });

  // HR-1: the photo values the scrub is about to delete, read while the rows still exist.
  it('collects profile, face and attendance photos — or faces only — per scope', async () => {
    const p = makePrisma();
    m(p, 'employee').findMany.mockResolvedValue([
      {
        photoUrl: 'hr/photos/p.jpg',
        faceEmbeddings: [{ sourcePhotoUrl: 'hr/faces/f.jpg' }, { sourcePhotoUrl: null }],
        attendance: [{ checkInPhotoUrl: 'hr/attendance/i.jpg', checkOutPhotoUrl: null }],
      },
      { photoUrl: null, faceEmbeddings: [] },
    ]);
    const repo = new EmployeePrismaRepository(p as never);

    expect(await repo.photoValuesFor({ authSubjectId: 'acc-1' })).toEqual([
      'hr/faces/f.jpg',
      'hr/photos/p.jpg',
      'hr/attendance/i.jpg',
    ]);
    expect(m(p, 'employee').findMany).toHaveBeenLastCalledWith({
      where: { authSubjectId: 'acc-1' },
      select: {
        photoUrl: true,
        faceEmbeddings: { select: { sourcePhotoUrl: true } },
        attendance: { select: { checkInPhotoUrl: true, checkOutPhotoUrl: true } },
      },
    });

    expect(await repo.photoValuesFor({ departedBefore: CUTOFF, facesOnly: true })).toEqual([
      'hr/faces/f.jpg',
    ]);
    expect(m(p, 'employee').findMany).toHaveBeenLastCalledWith({
      where: DEPARTED,
      select: { photoUrl: true, faceEmbeddings: { select: { sourcePhotoUrl: true } } },
    });
  });

  // F-018: the KTP scan is a file too, and only the end of the window removes it. Deleting one login keeps it.
  it('lists the filed documents for the retention sweep', async () => {
    const p = makePrisma();
    m(p, 'employee').findMany.mockResolvedValue([
      {
        photoUrl: null,
        faceEmbeddings: [],
        attendance: [],
        documents: [{ fileKey: 'hr/documents/ktp.jpg' }],
      },
    ]);
    expect(
      await new EmployeePrismaRepository(p as never).photoValuesFor({ departedBefore: CUTOFF }),
    ).toEqual(['hr/documents/ktp.jpg']);
    expect(m(p, 'employee').findMany).toHaveBeenLastCalledWith({
      where: DEPARTED,
      select: expect.objectContaining({ documents: { select: { fileKey: true } } }),
    });
  });

  it('does nothing at all when no record is eligible', async () => {
    const p = makePrisma();
    m(p, 'employee').findMany.mockResolvedValue([]);
    expect(await new EmployeePrismaRepository(p as never).anonymiseRetentionEligible(CUTOFF)).toBe(
      0,
    );
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  it('deletes the non-financial rows and strips identity — money records untouched', async () => {
    const p = makePrisma();
    m(p, 'employee').findMany.mockResolvedValue([{ id: 'e1' }, { id: 'e2' }]);

    const out = await new EmployeePrismaRepository(p as never).anonymiseRetentionEligible(CUTOFF, [
      'hr/documents/ktp.jpg',
    ]);

    expect(out).toBe(2);
    // Whoever still has a file in the bucket waits for the next sweep, row and all.
    expect(m(p, 'employee').findMany).toHaveBeenCalledWith({
      where: { ...DEPARTED, documents: { none: { fileKey: { in: ['hr/documents/ktp.jpg'] } } } },
      select: { id: true },
    });
    expect(p.$transaction).toHaveBeenCalledTimes(1);
    const ids = { employeeId: { in: ['e1', 'e2'] } };
    // HD-6 A7: the month counts are written first and idempotently, before the raw rows go.
    expect(p.$executeRaw).toHaveBeenCalledTimes(1);
    const rollupSql = ((p.$executeRaw as jest.Mock).mock.calls[0][0] as string[]).join('?');
    expect(rollupSql).toContain('INSERT INTO "attendance_month_rollups"');
    expect(rollupSql).toContain('ON CONFLICT ("employeeId", "month", "depotId") DO NOTHING');
    // Filed under the depot of each attendance row, not the employee's current depot.
    expect(rollupSql).toContain('GROUP BY a."employeeId", a."depotId"');
    expect(
      (p.$executeRaw as jest.Mock).mock.invocationCallOrder[0],
    ).toBeLessThan(m(p, 'attendance').deleteMany.mock.invocationCallOrder[0]);
    expect(m(p, 'faceEmbedding').deleteMany).toHaveBeenCalledWith({ where: ids });
    expect(m(p, 'attendance').deleteMany).toHaveBeenCalledWith({ where: ids });
    expect(m(p, 'performanceReview').deleteMany).toHaveBeenCalledWith({ where: ids });
    expect(m(p, 'employeeDocument').deleteMany).toHaveBeenCalledWith({ where: ids });
    expect(m(p, 'leaveRequest').deleteMany).toHaveBeenCalledWith({ where: ids });
    expect(m(p, 'loanRequest').updateMany).toHaveBeenCalledWith({
      where: ids,
      data: { reason: '-', decisionNote: null },
    });
    // Payroll, bonuses, deductions and loans are proof that wages were paid: they must
    // survive a tax audit, so the sweep must never touch them.
    expect(m(p, 'payroll').deleteMany).not.toHaveBeenCalled();
    expect(m(p, 'bonus').deleteMany).not.toHaveBeenCalled();
    expect(m(p, 'deduction').deleteMany).not.toHaveBeenCalled();
    expect(m(p, 'loan').deleteMany).not.toHaveBeenCalled();
    // The employee row survives too — deleting it would orphan those money records.
    expect(m(p, 'employee').deleteMany).not.toHaveBeenCalled();
    // HR-2: the trail kept a copy of everything the scrub rewrites. The rows stay (who did
    // what, when); the payloads that held the NIK, the address and the salary do not.
    expect(m(p, 'auditLog').updateMany).toHaveBeenCalledWith({
      where: { entityId: { in: ['e1', 'e2'] } },
      data: { before: Prisma.JsonNull, after: Prisma.JsonNull },
    });
    expect(m(p, 'employee').updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['e1', 'e2'] } },
      data: {
        fullName: 'Karyawan dihapus',
        phone: '-',
        email: null,
        photoUrl: null,
        authSubjectId: null,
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
    });
  });

  // HQ deleting ONE account. Same split as the retention sweep, so "deleted" means one
  // thing: identity and biometrics go, the wage records survive the tax window.
  it('anonymises the one employee behind an auth account', async () => {
    const p = makePrisma();
    m(p, 'employee').findUnique.mockResolvedValue({ id: 'e9' });

    const out = await new EmployeePrismaRepository(p as never).anonymiseByAuthSubjectId('auth-9');

    expect(out).toBe(1);
    const ids = { employeeId: 'e9' };
    expect(p.$executeRaw).toHaveBeenCalledTimes(1);
    expect(
      (p.$executeRaw as jest.Mock).mock.invocationCallOrder[0],
    ).toBeLessThan(m(p, 'attendance').deleteMany.mock.invocationCallOrder[0]);
    expect(m(p, 'faceEmbedding').deleteMany).toHaveBeenCalledWith({ where: ids });
    expect(m(p, 'attendance').deleteMany).toHaveBeenCalledWith({ where: ids });
    expect(m(p, 'performanceReview').deleteMany).toHaveBeenCalledWith({ where: ids });
    expect(m(p, 'payroll').deleteMany).not.toHaveBeenCalled();
    // HR-2: the rows about this person, and the ones they filed themselves.
    expect(m(p, 'auditLog').updateMany).toHaveBeenCalledWith({
      where: { OR: [{ entityId: 'e9' }, { actorId: 'auth-9' }] },
      data: { before: Prisma.JsonNull, after: Prisma.JsonNull },
    });
    expect(m(p, 'employee').update).toHaveBeenCalledWith({
      where: { id: 'e9' },
      data: {
        fullName: 'Karyawan dihapus',
        phone: '-',
        email: null,
        photoUrl: null,
        authSubjectId: null,
        // B-7: the jabatan leaves with the person, or the "buatkan akun" badge lights
        // forever on a row with nobody behind it.
        role: null,
        status: 'RESIGNED',
      },
    });
  });

  it('writes nothing when the auth account has no employee', async () => {
    const p = makePrisma();
    m(p, 'employee').findUnique.mockResolvedValue(null);

    expect(await new EmployeePrismaRepository(p as never).anonymiseByAuthSubjectId('ghost')).toBe(
      0,
    );
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  // HR-3: consent is written as a row, and withdrawing puts all three columns back to
  // "never asked" — which is what the absence of consent means here.
  it('records and withdraws biometric consent', async () => {
    const p = makePrisma();
    const repo = new EmployeePrismaRepository(p as never);
    await repo.setFaceConsent('e1', { by: 'u1', source: 'HR_DESK' });
    const written = m(p, 'employee').update.mock.calls[0][0].data;
    expect(written.faceConsentAt).toBeInstanceOf(Date);
    expect(written).toMatchObject({ faceConsentBy: 'u1', faceConsentSource: 'HR_DESK' });

    await repo.setFaceConsent('e1', null);
    expect(m(p, 'employee').update.mock.calls[1][0].data).toEqual({
      faceConsentAt: null,
      faceConsentBy: null,
      faceConsentSource: null,
    });
  });

  it('purges biometrics through the employee relation, on their own window', async () => {
    const p = makePrisma();
    m(p, 'faceEmbedding').deleteMany.mockResolvedValue({ count: 4 });
    expect(await new EmployeePrismaRepository(p as never).purgeFaceEmbeddings(CUTOFF)).toBe(4);
    expect(m(p, 'faceEmbedding').deleteMany).toHaveBeenCalledWith({
      where: { employee: DEPARTED },
    });
  });
});

describe('EmployeePrismaRepository', () => {
  it('count → employee.count()', async () => {
    const p = makePrisma();
    m(p, 'employee').count.mockResolvedValue(42);
    const repo = new EmployeePrismaRepository(asService(p));
    await expect(repo.count()).resolves.toBe(42);
    expect(m(p, 'employee').count).toHaveBeenCalledWith();
  });

  it('list builds where with depot/status/search and paginates', async () => {
    const p = makePrisma();
    const rows = [sentinel()];
    m(p, 'employee').findMany.mockResolvedValue(rows);
    m(p, 'employee').count.mockResolvedValue(1);
    const repo = new EmployeePrismaRepository(asService(p));
    await expect(
      repo.list({
        depotIds: ['d1'],
        status: 'ACTIVE',
        departmentId: 'dep1',
        search: 'ali',
        skip: 5,
        take: 10,
      }),
    ).resolves.toEqual({ rows, total: 1 });
    const where = {
      depotId: { in: ['d1'] },
      status: 'ACTIVE',
      departmentId: 'dep1',
      OR: [
        { fullName: { contains: 'ali', mode: 'insensitive' } },
        { employeeCode: { contains: 'ali', mode: 'insensitive' } },
        { phone: { contains: 'ali' } },
      ],
    };
    expect(m(p, 'employee').findMany).toHaveBeenCalledWith({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      skip: 5,
      take: 10,
    });
    expect(m(p, 'employee').count).toHaveBeenCalledWith({ where });
  });

  it('list with empty filter yields empty where', async () => {
    const p = makePrisma();
    m(p, 'employee').findMany.mockResolvedValue([]);
    m(p, 'employee').count.mockResolvedValue(0);
    const repo = new EmployeePrismaRepository(asService(p));
    await repo.list({ skip: 0, take: 20 });
    expect(m(p, 'employee').findMany).toHaveBeenCalledWith({
      where: {},
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      skip: 0,
      take: 20,
    });
  });

  it('emailsByAuthSubjectIds answers only linked accounts with a non-blank email', async () => {
    const p = makePrisma();
    m(p, 'employee').findMany.mockResolvedValue([
      { authSubjectId: 'a1', email: ' budi@example.com ' },
      { authSubjectId: 'a2', email: '   ' },
      { authSubjectId: null, email: 'x@example.com' },
    ]);
    const repo = new EmployeePrismaRepository(asService(p));
    await expect(repo.emailsByAuthSubjectIds(['a1', 'a2'])).resolves.toEqual([
      { accountId: 'a1', email: 'budi@example.com' },
    ]);
    expect(m(p, 'employee').findMany).toHaveBeenCalledWith({
      where: { authSubjectId: { in: ['a1', 'a2'] }, status: 'ACTIVE', email: { not: null } },
      select: { authSubjectId: true, email: true },
    });
  });

  it('findById / findByAuthSubjectId / listHistory passthrough', async () => {
    const p = makePrisma();
    m(p, 'employee').findUnique.mockResolvedValue(null);
    m(p, 'employmentHistory').findMany.mockResolvedValue([]);
    const repo = new EmployeePrismaRepository(asService(p));
    await repo.findById('e1');
    expect(m(p, 'employee').findUnique).toHaveBeenCalledWith({ where: { id: 'e1' } });
    await repo.findByAuthSubjectId('auth1');
    expect(m(p, 'employee').findUnique).toHaveBeenLastCalledWith({
      where: { authSubjectId: 'auth1' },
    });
    await repo.listHistory('e1');
    expect(m(p, 'employmentHistory').findMany).toHaveBeenCalledWith({
      where: { employeeId: 'e1' },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('resolves the import keys: staff code, NIK, and phone (oldest match)', async () => {
    const p = makePrisma();
    m(p, 'employee').findUnique.mockResolvedValue(null);
    m(p, 'employee').findFirst.mockResolvedValue(null);
    const repo = new EmployeePrismaRepository(asService(p));

    await repo.findByEmployeeCode('HR-0001');
    expect(m(p, 'employee').findUnique).toHaveBeenLastCalledWith({
      where: { employeeCode: 'HR-0001' },
    });

    await repo.findByNik('3201010101010001');
    expect(m(p, 'employee').findUnique).toHaveBeenLastCalledWith({
      where: { nik: '3201010101010001' },
    });

    // Phone is not unique, so the oldest row wins — the same one on every re-upload.
    await repo.findByPhone('+628123');
    expect(m(p, 'employee').findFirst).toHaveBeenCalledWith({
      where: { phone: '+628123' },
      orderBy: { createdAt: 'asc' },
    });
  });

  // The import's duplicate check. Which key collided decides what the row's error says,
  // and the order is deliberate: a staff code is typed by hand, a NIK is copied off a card,
  // a shared phone is the likeliest innocent one.
  describe('findConflicting', () => {
    const repoWith = (hit: unknown) => {
      const p = makePrisma();
      m(p, 'employee').findFirst.mockResolvedValue(hit);
      return { p, repo: new EmployeePrismaRepository(asService(p)) };
    };

    it('asks only about the keys it was given, and only for the three columns', async () => {
      const { p, repo } = repoWith(null);

      await expect(repo.findConflicting({ phone: '+628123' })).resolves.toBeNull();

      expect(m(p, 'employee').findFirst).toHaveBeenCalledWith({
        where: { OR: [{ phone: '+628123' }] },
        select: { employeeCode: true, nik: true, phone: true },
      });
    });

    it('widens the OR with the staff code and NIK when the row carries them', async () => {
      const { p, repo } = repoWith(null);

      await repo.findConflicting({ phone: '+628123', employeeCode: 'HR-1', nik: '3201' });

      expect(m(p, 'employee').findFirst).toHaveBeenCalledWith({
        where: { OR: [{ phone: '+628123' }, { employeeCode: 'HR-1' }, { nik: '3201' }] },
        select: { employeeCode: true, nik: true, phone: true },
      });
    });

    /*
     * CA-1-48: an EDIT asks about the fields it is changing, and never about the row it is
     * editing — re-saving a form without touching the phone must not refuse itself.
     */
    it('excludes the row being edited', async () => {
      const { p, repo } = repoWith(null);

      await repo.findConflicting({ nik: '3201', excludeId: 'e-1' });

      expect(m(p, 'employee').findFirst).toHaveBeenCalledWith({
        where: { OR: [{ nik: '3201' }], NOT: { id: 'e-1' } },
        select: { employeeCode: true, nik: true, phone: true },
      });
    });

    it('asks nothing at all when an edit changes none of the three', async () => {
      const { p, repo } = repoWith(null);

      await expect(repo.findConflicting({ excludeId: 'e-1' })).resolves.toBeNull();

      expect(m(p, 'employee').findFirst).not.toHaveBeenCalled();
    });

    it('names the most specific collision it can', async () => {
      const both = { employeeCode: 'HR-1', nik: '3201', phone: '+628123' };
      await expect(
        repoWith(both).repo.findConflicting({
          phone: '+628123',
          employeeCode: 'HR-1',
          nik: '3201',
        }),
      ).resolves.toBe('employeeCode');

      await expect(
        repoWith(both).repo.findConflicting({ phone: '+628123', nik: '3201' }),
      ).resolves.toBe('nik');

      // Same phone, different code and NIK: the family share a number.
      await expect(
        repoWith({ employeeCode: 'HR-2', nik: '9999', phone: '+628123' }).repo.findConflicting({
          phone: '+628123',
          employeeCode: 'HR-1',
          nik: '3201',
        }),
      ).resolves.toBe('phone');
    });
  });

  // One bounded read for both questions the re-upload path asks, instead of two.
  it('finds the linked row and the oldest phone match in one read', async () => {
    const p = makePrisma();
    const rows = [
      { id: 'e1', authSubjectId: null, phone: '+628123' },
      { id: 'e2', authSubjectId: 'auth-1', phone: '+628999' },
    ];
    m(p, 'employee').findMany.mockResolvedValue(rows);
    const repo = new EmployeePrismaRepository(asService(p));

    await expect(repo.findByAuthSubjectIdOrPhone('auth-1', '+628123')).resolves.toEqual({
      linked: rows[1],
      oldestByPhone: rows[0],
    });
    expect(m(p, 'employee').findMany).toHaveBeenCalledWith({
      where: { OR: [{ authSubjectId: 'auth-1' }, { phone: '+628123' }] },
      orderBy: { createdAt: 'asc' },
      take: expect.any(Number),
    });
  });

  it('reports nulls rather than a wrong row when neither key matches', async () => {
    const p = makePrisma();
    m(p, 'employee').findMany.mockResolvedValue([]);
    const repo = new EmployeePrismaRepository(asService(p));

    await expect(repo.findByAuthSubjectIdOrPhone('auth-1', '+628123')).resolves.toEqual({
      linked: null,
      oldestByPhone: null,
    });
  });

  it('reads only the phone of records no login is linked to', async () => {
    const p = makePrisma();
    m(p, 'employee').findMany.mockResolvedValue([{ phone: '0812-3456-7890' }, { phone: '-' }]);

    await expect(new EmployeePrismaRepository(asService(p)).unlinkedPhones()).resolves.toEqual([
      '0812-3456-7890',
      '-',
    ]);
    expect(m(p, 'employee').findMany).toHaveBeenCalledWith({
      where: { authSubjectId: null },
      select: { phone: true },
    });
  });

  it('create nests history only when provided', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'employee').create.mockResolvedValue(out);
    const repo = new EmployeePrismaRepository(asService(p));
    const data = { fullName: 'A' } as unknown as Prisma.EmployeeCreateInput;
    const hist = { field: 'x' } as unknown as Prisma.EmploymentHistoryCreateWithoutEmployeeInput;
    await repo.create(data, hist);
    expect(m(p, 'employee').create).toHaveBeenCalledWith({
      data: { ...data, history: { create: hist } },
    });
    await repo.create(data);
    expect(m(p, 'employee').create).toHaveBeenLastCalledWith({ data });
  });

  it('update nests history only when the array is non-empty', async () => {
    const p = makePrisma();
    m(p, 'employee').update.mockResolvedValue(sentinel());
    const repo = new EmployeePrismaRepository(asService(p));
    const data = { fullName: 'B' } as unknown as Prisma.EmployeeUpdateInput;
    const hist = [
      { field: 'x' },
    ] as unknown as Prisma.EmploymentHistoryCreateWithoutEmployeeInput[];
    await repo.update('e1', data, hist);
    expect(m(p, 'employee').update).toHaveBeenCalledWith({
      where: { id: 'e1' },
      data: { ...data, history: { create: hist } },
    });
    await repo.update('e1', data, []);
    expect(m(p, 'employee').update).toHaveBeenLastCalledWith({ where: { id: 'e1' }, data });
  });
});

// ── FaceEmbeddingPrismaRepository ──────────────────────────────────────
// B-19: the template is biometric data that cannot be reissued, so it is written as
// AES-256-GCM ciphertext and never as the plaintext Float[] it used to be.
const faceConfig = { faceEncryptionKey: 'unit-test-face-key' } as HrConfigService;

describe('FaceEmbeddingPrismaRepository', () => {
  it('create encrypts the vector and leaves the plaintext column empty', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'faceEmbedding').create.mockResolvedValue(out);
    const repo = new FaceEmbeddingPrismaRepository(asService(p), faceConfig);
    const data = { employeeId: 'e1', vector: [0.1, 0.2], quality: 0.9, sourcePhotoUrl: null };
    await expect(repo.create(data)).resolves.toBe(out);

    const written = m(p, 'faceEmbedding').create.mock.calls[0][0].data;
    expect(written.vector).toEqual([]);
    expect(written.vectorEnc).toBeInstanceOf(Buffer);
    expect(written.vectorEnc.toString('latin1')).not.toContain('0.1');
    expect(decryptVector(written.vectorEnc, 'unit-test-face-key')).toEqual([0.1, 0.2]);
  });

  it('lists the faces still without a local template: active, stored photo, consenting ACTIVE employee', async () => {
    const p = makePrisma();
    m(p, 'faceEmbedding').findMany.mockResolvedValue([]);
    const repo = new FaceEmbeddingPrismaRepository(asService(p), faceConfig);
    await repo.listActiveWithoutLocalTemplate(50);
    await repo.listActiveWithoutLocalTemplate(50, ['set-aside']);
    const where = {
      active: true,
      vectorEnc: null,
      vector: { isEmpty: true },
      sourcePhotoUrl: { startsWith: 'hr/faces/' },
      employee: { status: 'ACTIVE', faceConsentAt: { not: null } },
    };
    expect(m(p, 'faceEmbedding').findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { ...where, id: { notIn: ['set-aside'] } } }),
    );
    expect(m(p, 'faceEmbedding').findMany).toHaveBeenNthCalledWith(1, {
      where,
      select: { id: true, employeeId: true, sourcePhotoUrl: true },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
  });

  it('stores a local template encrypted, and only on a row still active', async () => {
    const p = makePrisma();
    m(p, 'faceEmbedding')
      .updateMany.mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    const repo = new FaceEmbeddingPrismaRepository(asService(p), faceConfig);
    await expect(repo.setVectorIfActive('fe1', [0.6, 0.8])).resolves.toBe(true);
    const { where, data } = m(p, 'faceEmbedding').updateMany.mock.calls[0][0];
    expect(where).toEqual({
      id: 'fe1',
      active: true,
      employee: { status: 'ACTIVE', faceConsentAt: { not: null } },
    });
    expect(data.vector).toEqual([]);
    expect(decryptVector(data.vectorEnc, 'unit-test-face-key')).toEqual([0.6, 0.8]);
    await expect(repo.setVectorIfActive('gone', [1])).resolves.toBe(false);
  });

  it('counts an employee\'s active templates without reading one (flow 5d)', async () => {
    const p = makePrisma();
    m(p, 'faceEmbedding').count.mockResolvedValue(3);
    const repo = new FaceEmbeddingPrismaRepository(asService(p), faceConfig);
    await expect(repo.countActiveByEmployee('e1')).resolves.toBe(3);
    expect(m(p, 'faceEmbedding').count).toHaveBeenCalledWith({
      where: { employeeId: 'e1', active: true },
    });
    expect(m(p, 'faceEmbedding').findMany).not.toHaveBeenCalled();
  });

  it('create stores no ciphertext for a remote-gallery driver, which has no vector', async () => {
    const p = makePrisma();
    m(p, 'faceEmbedding').create.mockResolvedValue(sentinel());
    const repo = new FaceEmbeddingPrismaRepository(asService(p), faceConfig);
    await repo.create({ employeeId: 'e1', vector: [], quality: 1, sourcePhotoUrl: null });
    expect(m(p, 'faceEmbedding').create.mock.calls[0][0].data.vectorEnc).toBeNull();
  });

  it('listActiveByEmployee filters active and decrypts', async () => {
    const p = makePrisma();
    const vectorEnc = encryptVector([0.5, -0.25], 'unit-test-face-key');
    m(p, 'faceEmbedding').findMany.mockResolvedValue([{ employeeId: 'e1', vector: [], vectorEnc }]);
    const repo = new FaceEmbeddingPrismaRepository(asService(p), faceConfig);
    await expect(repo.listActiveByEmployee('e1')).resolves.toEqual([
      { employeeId: 'e1', vector: [0.5, -0.25], vectorEnc },
    ]);
    expect(m(p, 'faceEmbedding').findMany).toHaveBeenCalledWith({
      where: { employeeId: 'e1', active: true },
    });
  });

  // Enrolments made before B-19 have no ciphertext and must keep verifying.
  it('reads a legacy plaintext row unchanged', async () => {
    const p = makePrisma();
    m(p, 'faceEmbedding').findMany.mockResolvedValue([
      { employeeId: 'e1', vector: [0.7], vectorEnc: null },
    ]);
    const repo = new FaceEmbeddingPrismaRepository(asService(p), faceConfig);
    await expect(repo.listActiveByEmployee('e1')).resolves.toEqual([
      { employeeId: 'e1', vector: [0.7], vectorEnc: null },
    ]);
  });

  it('listActiveVectorsExcept selects + maps owned vectors', async () => {
    const p = makePrisma();
    m(p, 'faceEmbedding').findMany.mockResolvedValue([
      { employeeId: 'e2', vector: [], vectorEnc: encryptVector([1, 2], 'unit-test-face-key') },
    ]);
    const repo = new FaceEmbeddingPrismaRepository(asService(p), faceConfig);
    await expect(repo.listActiveVectorsExcept('e1')).resolves.toEqual([
      { employeeId: 'e2', vector: [1, 2] },
    ]);
    expect(m(p, 'faceEmbedding').findMany).toHaveBeenCalledWith({
      where: { active: true, employeeId: { not: 'e1' } },
      select: { employeeId: true, vector: true, vectorEnc: true },
    });
  });

  // HR-3: withdrawal has to leave nothing behind — a deactivated row is still a face.
  it('deleteForEmployee deletes every template and returns the stored frames', async () => {
    const p = makePrisma();
    m(p, 'faceEmbedding').findMany.mockResolvedValue([
      { sourcePhotoUrl: 'hr/faces/a.jpg' },
      { sourcePhotoUrl: null },
    ]);
    m(p, 'faceEmbedding').deleteMany.mockResolvedValue({ count: 2 });
    const repo = new FaceEmbeddingPrismaRepository(asService(p), faceConfig);
    await expect(repo.deleteForEmployee('e1')).resolves.toEqual(['hr/faces/a.jpg']);
    expect(m(p, 'faceEmbedding').deleteMany).toHaveBeenCalledWith({ where: { employeeId: 'e1' } });
  });

  it('deactivateForEmployee → updateMany active:false', async () => {
    const p = makePrisma();
    m(p, 'faceEmbedding').updateMany.mockResolvedValue({ count: 2 });
    const repo = new FaceEmbeddingPrismaRepository(asService(p), faceConfig);
    await repo.deactivateForEmployee('e1');
    expect(m(p, 'faceEmbedding').updateMany).toHaveBeenCalledWith({
      where: { employeeId: 'e1', active: true },
      data: { active: false },
    });
  });
});

// ── HolidayPrismaRepository ────────────────────────────────────────────
describe('HolidayPrismaRepository', () => {
  it('create → holiday.create', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'holiday').create.mockResolvedValue(out);
    const repo = new HolidayPrismaRepository(asService(p));
    const data = { date: new Date('2026-08-17'), name: 'Independence', depotId: null };
    await expect(repo.create(data)).resolves.toBe(out);
    expect(m(p, 'holiday').create).toHaveBeenCalledWith({ data });
  });

  it('list builds where from depot + range, and empty', async () => {
    const p = makePrisma();
    const from = new Date('2026-08-01');
    const to = new Date('2026-08-31');
    m(p, 'holiday').findMany.mockResolvedValue([]);
    const repo = new HolidayPrismaRepository(asService(p));
    await repo.list({ depotIds: ['d1'], from, to });
    expect(m(p, 'holiday').findMany).toHaveBeenCalledWith({
      where: { depotId: { in: ['d1'] }, date: { gte: from, lte: to } },
      orderBy: { date: 'asc' },
    });
    await repo.list({});
    expect(m(p, 'holiday').findMany).toHaveBeenLastCalledWith({
      where: {},
      orderBy: { date: 'asc' },
    });
    await repo.list({ from });
    expect(m(p, 'holiday').findMany).toHaveBeenLastCalledWith({
      where: { date: { gte: from } },
      orderBy: { date: 'asc' },
    });
    await repo.list({ to });
    expect(m(p, 'holiday').findMany).toHaveBeenLastCalledWith({
      where: { date: { lte: to } },
      orderBy: { date: 'asc' },
    });
  });

  it('delete / findById passthrough', async () => {
    const p = makePrisma();
    m(p, 'holiday').delete.mockResolvedValue({});
    m(p, 'holiday').findUnique.mockResolvedValue(null);
    const repo = new HolidayPrismaRepository(asService(p));
    await expect(repo.delete('h1')).resolves.toBeUndefined();
    expect(m(p, 'holiday').delete).toHaveBeenCalledWith({ where: { id: 'h1' } });
    await repo.findById('h1');
    expect(m(p, 'holiday').findUnique).toHaveBeenCalledWith({ where: { id: 'h1' } });
  });

  it('listDates returns ISO YYYY-MM-DD for national + depot holidays', async () => {
    const p = makePrisma();
    const from = new Date('2026-08-01');
    const to = new Date('2026-08-31');
    m(p, 'holiday').findMany.mockResolvedValue([{ date: new Date('2026-08-17T00:00:00Z') }]);
    const repo = new HolidayPrismaRepository(asService(p));
    await expect(repo.listDates('d1', from, to)).resolves.toEqual(['2026-08-17']);
    expect(m(p, 'holiday').findMany).toHaveBeenCalledWith({
      where: { date: { gte: from, lte: to }, OR: [{ depotId: null }, { depotId: 'd1' }] },
      select: { date: true },
    });
  });
});

// ── LoanPrismaRepository ───────────────────────────────────────────────
describe('LoanPrismaRepository', () => {
  const write = {
    employeeId: 'e1',
    principal: 1000000,
    installmentAmount: 300000,
    startPeriod: '2026-07',
    note: null,
    active: true,
    createdBy: 'hr',
  };

  it('create/update/findById passthrough', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'loan').create.mockResolvedValue(out);
    m(p, 'loan').update.mockResolvedValue(out);
    m(p, 'loan').findUnique.mockResolvedValue(out);
    const repo = new LoanPrismaRepository(asService(p));
    await expect(repo.create(write)).resolves.toBe(out);
    expect(m(p, 'loan').create).toHaveBeenCalledWith({ data: write });
    await expect(repo.update('l1', { active: false })).resolves.toBe(out);
    expect(m(p, 'loan').update).toHaveBeenCalledWith({
      where: { id: 'l1' },
      data: { active: false },
    });
    await expect(repo.findById('l1')).resolves.toBe(out);
    expect(m(p, 'loan').findUnique).toHaveBeenCalledWith({ where: { id: 'l1' } });
  });

  it('listByEmployee / listActiveByEmployee ordering', async () => {
    const p = makePrisma();
    m(p, 'loan').findMany.mockResolvedValue([]);
    const repo = new LoanPrismaRepository(asService(p));
    await repo.listByEmployee('e1');
    expect(m(p, 'loan').findMany).toHaveBeenCalledWith({
      where: { employeeId: 'e1' },
      orderBy: { createdAt: 'desc' },
    });
    await repo.listActiveByEmployee('e1');
    expect(m(p, 'loan').findMany).toHaveBeenLastCalledWith({
      where: { employeeId: 'e1', active: true },
      orderBy: { createdAt: 'asc' },
    });
  });

  /*
   * CA-1-34. The depot lives on the EMPLOYEE, not on the loan, so the scope is a filter on
   * the relation the row already has — the same relation that carries the name and the
   * staff code the list needs.
   */
  it('listAll scopes by the employee’s depot and names the borrower', async () => {
    const p = makePrisma();
    m(p, 'loan').findMany.mockResolvedValue([
      { id: 'l1', employee: { fullName: 'Budi', employeeCode: 'K001' } },
    ]);
    m(p, 'loan').count.mockResolvedValue(1);
    const repo = new LoanPrismaRepository(asService(p));

    await expect(
      repo.listAll({ depotIds: ['d1', 'd2'], activeOnly: true, skip: 5, take: 10 }),
    ).resolves.toEqual({
      rows: [{ id: 'l1', employeeName: 'Budi', employeeCode: 'K001' }],
      total: 1,
    });
    const where = { active: true, employee: { depotId: { in: ['d1', 'd2'] } } };
    expect(m(p, 'loan').findMany).toHaveBeenCalledWith({
      where,
      include: { employee: { select: { fullName: true, employeeCode: true } } },
      orderBy: { createdAt: 'desc' },
      skip: 5,
      take: 10,
    });
    expect(m(p, 'loan').count).toHaveBeenCalledWith({ where });
  });

  it('listAll with no scope and no filter asks for everything', async () => {
    const p = makePrisma();
    m(p, 'loan').findMany.mockResolvedValue([{ id: 'l1', employee: null }]);
    m(p, 'loan').count.mockResolvedValue(1);
    const repo = new LoanPrismaRepository(asService(p));

    // HQ sits above depots, so it gets an unfiltered read — and an anonymised employee has
    // no row left to name, which is a null, not a crash.
    await expect(repo.listAll({ skip: 0, take: 20 })).resolves.toEqual({
      rows: [{ id: 'l1', employeeName: null, employeeCode: null }],
      total: 1,
    });
    expect(m(p, 'loan').findMany).toHaveBeenLastCalledWith({
      where: {},
      include: { employee: { select: { fullName: true, employeeCode: true } } },
      orderBy: { createdAt: 'desc' },
      skip: 0,
      take: 20,
    });
  });
});

// ── LoanRequestPrismaRepository ────────────────────────────────────────
describe('LoanRequestPrismaRepository', () => {
  const write = { employeeId: 'e1', depotId: 'd1', amount: 500000, reason: 'sekolah' };

  it('pendingCountsByDepot groups PENDING by depot, scoped, without one employee', async () => {
    const p = makePrisma();
    const oldest = new Date('2026-11-20T01:02:03.000Z');
    m(p, 'loanRequest').groupBy.mockResolvedValue([
      { depotId: 'd1', _count: { _all: 3 }, _min: { createdAt: oldest } },
    ]);
    const repo = new LoanRequestPrismaRepository(asService(p));
    await expect(repo.pendingCountsByDepot(['d1', 'd2'], 'e9')).resolves.toEqual([
      { depotId: 'd1', count: 3, oldestAt: oldest },
    ]);
    expect(m(p, 'loanRequest').groupBy).toHaveBeenCalledWith({
      by: ['depotId'],
      where: { status: 'PENDING', depotId: { in: ['d1', 'd2'] }, employeeId: { not: 'e9' } },
      _count: { _all: true },
      _min: { createdAt: true },
    });
    await repo.pendingCountsByDepot(undefined, null);
    expect(m(p, 'loanRequest').groupBy).toHaveBeenLastCalledWith({
      by: ['depotId'],
      where: { status: 'PENDING' },
      _count: { _all: true },
      _min: { createdAt: true },
    });
  });

  it('oldestPending reads the N oldest PENDING of the depots, without one employee, oldest first', async () => {
    const p = makePrisma();
    const rows = [{ id: 'r1' }];
    m(p, 'loanRequest').findMany.mockResolvedValue(rows);
    const repo = new LoanRequestPrismaRepository(asService(p));
    await expect(repo.oldestPending(['d1'], 'e9', 2)).resolves.toBe(rows);
    expect(m(p, 'loanRequest').findMany).toHaveBeenLastCalledWith({
      where: { status: 'PENDING', depotId: { in: ['d1'] }, employeeId: { not: 'e9' } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 2,
      select: { id: true, depotId: true, amount: true, createdAt: true },
    });
    await repo.oldestPending(['d1'], null, 1);
    expect(m(p, 'loanRequest').findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { status: 'PENDING', depotId: { in: ['d1'] } } }),
    );
  });

  it('create/findById/listByEmployee/decide passthrough', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'loanRequest').create.mockResolvedValue(out);
    m(p, 'loanRequest').findUnique.mockResolvedValue(out);
    m(p, 'loanRequest').findMany.mockResolvedValue([out]);
    m(p, 'loanRequest').update.mockResolvedValue(out);
    m(p, 'loanRequest').updateMany.mockResolvedValue({ count: 1 });
    const repo = new LoanRequestPrismaRepository(asService(p));

    await expect(repo.create(write)).resolves.toBe(out);
    expect(m(p, 'loanRequest').create).toHaveBeenCalledWith({ data: write });

    await expect(repo.findById('lr1')).resolves.toBe(out);
    expect(m(p, 'loanRequest').findUnique).toHaveBeenCalledWith({ where: { id: 'lr1' } });

    await expect(repo.listByEmployee('e1')).resolves.toEqual([out]);
    expect(m(p, 'loanRequest').findMany).toHaveBeenCalledWith({
      where: { employeeId: 'e1' },
      orderBy: { createdAt: 'desc' },
    });

    // `decidedAt` is stamped here, not by the caller: one clock, one writer.
    await expect(
      repo.decide('lr1', {
        status: 'APPROVED',
        decidedBy: 'asv',
        decisionNote: null,
        loanId: 'l1',
      }),
    ).resolves.toBe(out);
    // Guarded on PENDING in the write itself: only one of two concurrent deciders matches.
    const [[call]] = m(p, 'loanRequest').updateMany.mock.calls;
    expect(call.where).toEqual({ id: 'lr1', status: 'PENDING' });
    expect(call.data).toMatchObject({ status: 'APPROVED', decidedBy: 'asv', loanId: 'l1' });
    expect(call.data.decidedAt).toBeInstanceOf(Date);

    // Lost the race: nothing matched, and nothing is re-read.
    m(p, 'loanRequest').updateMany.mockResolvedValue({ count: 0 });
    m(p, 'loanRequest').findUnique.mockClear();
    await expect(
      repo.decide('lr1', { status: 'REJECTED', decidedBy: 'x', decisionNote: 'n', loanId: null }),
    ).resolves.toBeNull();
    expect(m(p, 'loanRequest').findUnique).not.toHaveBeenCalled();
  });

  it('attachLoan links the loan, and reopen unwinds an approval whose loan never existed', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'loanRequest').update.mockResolvedValue(out);
    m(p, 'loanRequest').updateMany.mockResolvedValue({ count: 1 });
    const repo = new LoanRequestPrismaRepository(asService(p));

    await expect(repo.attachLoan('lr1', 'l1')).resolves.toBe(out);
    expect(m(p, 'loanRequest').update).toHaveBeenCalledWith({
      where: { id: 'lr1' },
      data: { loanId: 'l1' },
    });

    await repo.reopen('lr1');
    expect(m(p, 'loanRequest').updateMany).toHaveBeenCalledWith({
      where: { id: 'lr1', status: 'APPROVED', loanId: null },
      data: { status: 'PENDING', decidedBy: null, decidedAt: null, decisionNote: null },
    });
  });

  // S6
  // The cash book's kasbon line: half-open on decidedAt, so midnight belongs to one day only.
  it('listApprovedIn reads one depot approved kasbon in a half-open window, oldest first', async () => {
    const p = makePrisma();
    const from = new Date('2026-12-29T17:00:00.000Z');
    const to = new Date('2026-12-30T17:00:00.000Z');
    m(p, 'loanRequest').findMany.mockResolvedValue([
      { id: 'lr1', amount: '150000.00', decidedAt: from, decidedBy: 'mgr', employee: { fullName: 'Budi' } },
      { id: 'lr2', amount: 50000, decidedAt: to, decidedBy: null, employee: null },
    ]);
    const repo = new LoanRequestPrismaRepository(asService(p));
    await expect(repo.listApprovedIn('d1', from, to)).resolves.toEqual([
      { id: 'lr1', employeeName: 'Budi', amount: 150000, decidedAt: from, decidedBy: 'mgr' },
      { id: 'lr2', employeeName: null, amount: 50000, decidedAt: to, decidedBy: null },
    ]);
    expect(m(p, 'loanRequest').findMany).toHaveBeenLastCalledWith({
      where: { depotId: 'd1', status: 'APPROVED', decidedAt: { gte: from, lt: to } },
      orderBy: { decidedAt: 'asc' },
      take: 1000,
      select: {
        id: true,
        amount: true,
        decidedAt: true,
        decidedBy: true,
        employee: { select: { fullName: true } },
      },
    });
  });

  // The closing report's "still waiting": one depot, PENDING only, oldest first, capped.
  it('listPendingFor reads one depot pending kasbon, oldest first', async () => {
    const p = makePrisma();
    const createdAt = new Date('2026-12-27T03:00:00.000Z');
    m(p, 'loanRequest').findMany.mockResolvedValue([
      { id: 'lr1', amount: '100000.00', createdAt, employee: { fullName: 'Budi' } },
      { id: 'lr2', amount: 50000, createdAt, employee: null },
    ]);
    const repo = new LoanRequestPrismaRepository(asService(p));
    await expect(repo.listPendingFor('d1', 201)).resolves.toEqual([
      { id: 'lr1', employeeName: 'Budi', amount: 100000, createdAt },
      { id: 'lr2', employeeName: null, amount: 50000, createdAt },
    ]);
    expect(m(p, 'loanRequest').findMany).toHaveBeenLastCalledWith({
      where: { depotId: 'd1', status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
      take: 201,
      select: { id: true, amount: true, createdAt: true, employee: { select: { fullName: true } } },
    });
  });

  describe('findLoanForApproval', () => {
    const decidedAt = new Date('2026-11-10T03:00:00Z');
    const setup = (loans: Array<{ id: string } | null>) => {
      const p = makePrisma();
      m(p, 'loanRequest').findUnique.mockResolvedValue({
        id: 'abcdef12-0000', employeeId: 'e1', amount: 500000, status: 'APPROVED', loanId: null, decidedAt, decidedBy: 'mgr',
      });
      m(p, 'loanRequest').findMany.mockResolvedValue([{ loanId: 'l0' }]);
      for (const l of loans) m(p, 'loan').findFirst.mockResolvedValueOnce(l);
      return { p, repo: new LoanRequestPrismaRepository(asService(p)) };
    };

    it('matches the exact request note for the same employee, excluding loans linked elsewhere', async () => {
      const { p, repo } = setup([{ id: 'l1' }]);
      expect(await repo.findLoanForApproval('abcdef12-0000')).toBe('l1');
      expect(m(p, 'loan').findFirst).toHaveBeenCalledTimes(1);
      expect(m(p, 'loan').findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { employeeId: 'e1', note: 'Kasbon #abcdef12', id: { notIn: ['l0'] } },
        }),
      );
    });

    it('falls back to a bare Kasbon note only inside decidedAt -1 min .. +5 min', async () => {
      const { p, repo } = setup([null, { id: 'l2' }]);
      expect(await repo.findLoanForApproval('abcdef12-0000')).toBe('l2');
      expect(m(p, 'loan').findFirst).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            note: 'Kasbon',
            createdBy: 'mgr',
            createdAt: {
              gte: new Date(decidedAt.getTime() - 60_000),
              lte: new Date(decidedAt.getTime() + 5 * 60_000),
            },
          }),
        }),
      );
    });

    it('returns null when nothing matches or the request is not an unlinked approval', async () => {
      const { p, repo } = setup([null, null]);
      expect(await repo.findLoanForApproval('abcdef12-0000')).toBeNull();
      m(p, 'loanRequest').findUnique.mockResolvedValue({ status: 'PENDING', loanId: null, decidedAt: null });
      expect(await repo.findLoanForApproval('x')).toBeNull();
      m(p, 'loanRequest').findUnique.mockResolvedValue(null);
      expect(await repo.findLoanForApproval('x')).toBeNull();
    });
  });

  // HR-15
  it('listOrphanedApprovals reads the approved requests with no loan, oldest first', async () => {
    const p = makePrisma();
    m(p, 'loanRequest').findMany.mockResolvedValue([{ id: 'lr1' }, { id: 'lr2' }]);
    const repo = new LoanRequestPrismaRepository(asService(p));
    const cutoff = new Date('2026-11-10T03:00:00Z');
    expect(await repo.listOrphanedApprovals(cutoff, 50)).toEqual(['lr1', 'lr2']);
    expect(m(p, 'loanRequest').findMany).toHaveBeenCalledWith({
      where: { status: 'APPROVED', loanId: null, decidedAt: { lt: cutoff } },
      orderBy: { decidedAt: 'asc' },
      take: 50,
      select: { id: true },
    });
  });

  it('reopen cancels instead when the employee has filed another request meanwhile', async () => {
    const p = makePrisma();
    // The partial unique index (one PENDING per employee) refuses the reopen.
    m(p, 'loanRequest').updateMany
      .mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }))
      .mockResolvedValueOnce({ count: 1 });
    const repo = new LoanRequestPrismaRepository(asService(p));

    await repo.reopen('lr1');

    expect(m(p, 'loanRequest').updateMany).toHaveBeenLastCalledWith({
      where: { id: 'lr1', status: 'APPROVED', loanId: null },
      data: expect.objectContaining({ status: 'CANCELLED' }),
    });
  });

  it('reopen lets an unexpected failure through', async () => {
    const p = makePrisma();
    m(p, 'loanRequest').updateMany.mockRejectedValue(new Error('db down'));
    const repo = new LoanRequestPrismaRepository(asService(p));

    await expect(repo.reopen('lr1')).rejects.toThrow('db down');
  });

  /*
   * The depot is read off the REQUEST, not through the employee relation the way `loans`
   * does it — an employee who moves depot must not drag an open request into a queue the
   * new supervisor never saw. A loan follows the person; a request stays where it was
   * raised.
   */
  it('scopes the queue by the depot on the row, and names the applicant', async () => {
    const p = makePrisma();
    m(p, 'loanRequest').findMany.mockResolvedValue([
      { id: 'lr1', employee: { fullName: 'Budi', employeeCode: 'HR-0001' } },
      { id: 'lr2', employee: null },
    ]);
    m(p, 'loanRequest').count.mockResolvedValue(2);
    const repo = new LoanRequestPrismaRepository(asService(p));

    await expect(
      repo.listAll({ depotIds: ['d1'], status: 'PENDING', skip: 0, take: 20 }),
    ).resolves.toEqual({
      rows: [
        { id: 'lr1', employeeName: 'Budi', employeeCode: 'HR-0001' },
        // An anonymised employee has no row left to name — a null, not a crash.
        { id: 'lr2', employeeName: null, employeeCode: null },
      ],
      total: 2,
    });
    const where = { status: 'PENDING', depotId: { in: ['d1'] } };
    expect(m(p, 'loanRequest').findMany).toHaveBeenLastCalledWith({
      where,
      orderBy: { createdAt: 'desc' },
      skip: 0,
      take: 20,
      include: { employee: { select: { fullName: true, employeeCode: true } } },
    });
    expect(m(p, 'loanRequest').count).toHaveBeenCalledWith({ where });
  });

  it('asks for everything when the reader sits above depots and filters nothing', async () => {
    const p = makePrisma();
    m(p, 'loanRequest').findMany.mockResolvedValue([]);
    m(p, 'loanRequest').count.mockResolvedValue(0);
    const repo = new LoanRequestPrismaRepository(asService(p));

    await expect(repo.listAll({ skip: 0, take: 20 })).resolves.toEqual({ rows: [], total: 0 });
    expect(m(p, 'loanRequest').findMany).toHaveBeenLastCalledWith({
      where: {},
      orderBy: { createdAt: 'desc' },
      skip: 0,
      take: 20,
      include: { employee: { select: { fullName: true, employeeCode: true } } },
    });
  });
});

// ── PayrollPrismaRepository ────────────────────────────────────────────
describe('PayrollPrismaRepository', () => {
  const write = {
    employeeId: 'e1',
    periodMonth: '2026-07',
    gross: 5000000,
    totalBonus: 100000,
    totalDeduction: 50000,
    net: 5050000,
    presentDays: 22,
    createdBy: 'hr',
    items: [{ kind: 'BASE' as const, label: 'Base', amount: 5000000, sourceRef: null }],
  };

  /**
   * A stored payslip row as `pph21YearToDate` reads it (HR-7). Whole by default: its pay carried every
   * deduction, so `net` is what is left of gross and bonus. Pass `net` to describe a floored slip.
   */
  const slip = (o: {
    id: string;
    gross: number;
    status: string;
    bonus?: number;
    deduction?: number;
    net?: number;
  }) => {
    const bonus = o.bonus ?? 0;
    const deduction = o.deduction ?? 0;
    return {
      id: o.id,
      gross: o.gross,
      totalBonus: bonus,
      totalDeduction: deduction,
      net: o.net ?? o.gross + bonus - deduction,
      status: o.status,
    };
  };

  it('findByEmployeeAndPeriod includes items', async () => {
    const p = makePrisma();
    m(p, 'payroll').findUnique.mockResolvedValue(null);
    const repo = new PayrollPrismaRepository(asService(p));
    await repo.findByEmployeeAndPeriod('e1', '2026-07');
    expect(m(p, 'payroll').findUnique).toHaveBeenCalledWith({
      where: { employeeId_periodMonth: { employeeId: 'e1', periodMonth: '2026-07' } },
      include: { items: true },
    });
  });

  it('findById includes items', async () => {
    const p = makePrisma();
    m(p, 'payroll').findUnique.mockResolvedValue(null);
    const repo = new PayrollPrismaRepository(asService(p));
    await repo.findById('pr1');
    expect(m(p, 'payroll').findUnique).toHaveBeenCalledWith({
      where: { id: 'pr1' },
      include: { items: true },
    });
  });

  /*
   * PG-01 — the approval queue with nobody's name on it.
   *
   * A payroll row carries `employeeId` and nothing a human reads, so forty draft payslips
   * for one month were forty identical-looking rows, and HR approved and marked them paid
   * without ever seeing whose wage each was. The name comes from the employee relation the
   * DEPOT FILTER on this same query already joins on — so the queue costs what it always
   * did and the rows stop being indistinguishable.
   */
  it('leave list joins the employee name too (PG-06)', async () => {
    const p = makePrisma();
    m(p, 'leaveRequest').findMany.mockResolvedValue([
      { id: 'lv1', employeeId: 'e1', employee: { fullName: 'Budi Santoso' } },
    ]);
    m(p, 'leaveRequest').count.mockResolvedValue(1);
    const repo = new LeavePrismaRepository(asService(p));

    const out = await repo.list({ skip: 0, take: 20 });

    expect(m(p, 'leaveRequest').findMany).toHaveBeenCalledWith(
      expect.objectContaining({ include: { employee: { select: { fullName: true } } } }),
    );
    expect(out.rows).toEqual([{ id: 'lv1', employeeId: 'e1', employeeName: 'Budi Santoso' }]);
  });

  it('list joins the employee name onto every row', async () => {
    const p = makePrisma();
    m(p, 'payroll').findMany.mockResolvedValue([
      { id: 'pr1', employeeId: 'e1', employee: { fullName: 'Sari Wulandari' } },
      { id: 'pr2', employeeId: 'e2', employee: null },
    ]);
    m(p, 'payroll').count.mockResolvedValue(2);
    const repo = new PayrollPrismaRepository(asService(p));

    const out = await repo.list({ skip: 0, take: 30 });

    expect(m(p, 'payroll').findMany).toHaveBeenCalledWith(
      expect.objectContaining({ include: { employee: { select: { fullName: true } } } }),
    );
    expect(out.rows).toEqual([
      { id: 'pr1', employeeId: 'e1', employeeName: 'Sari Wulandari' },
      // An anonymised employee (retention) has no name left — null, never a blank row that
      // reads as somebody.
      { id: 'pr2', employeeId: 'e2', employeeName: null },
    ]);
  });

  it('create splits items into nested create', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'payroll').create.mockResolvedValue(out);
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(repo.create(write)).resolves.toBe(out);
    const { items, ...fields } = write;
    expect(m(p, 'payroll').create).toHaveBeenCalledWith({
      data: { ...fields, items: { create: items } },
      include: { items: true },
    });
  });

  // D9: `generate` reads "does a payroll exist for this period?" and then writes, outside a
  // transaction. Two clicks at once both read null and both create; the unique index stops
  // the duplicate, but a raw P2002 reached the operator as a 500.
  it('create turns a duplicate (period already generated) into a 409', async () => {
    const p = makePrisma();
    m(p, 'payroll').create.mockRejectedValue(Object.assign(new Error('dup'), { code: 'P2002' }));
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(repo.create(write)).rejects.toBeInstanceOf(ConflictException);
  });

  it('create rethrows any other write failure', async () => {
    const p = makePrisma();
    const boom = new Error('db down');
    m(p, 'payroll').create.mockRejectedValue(boom);
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(repo.create(write)).rejects.toBe(boom);
  });

  it('regenerate drops old items then updates money/day fields in a transaction', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'payrollItem').deleteMany.mockResolvedValue({ count: 1 });
    m(p, 'payroll').update.mockResolvedValue(out);
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(repo.regenerate('pr1', write)).resolves.toBe(out);
    expect(tx(p)).toHaveBeenCalled();
    expect(m(p, 'payrollItem').deleteMany).toHaveBeenCalledWith({ where: { payrollId: 'pr1' } });
    // H-6: still DRAFT, or the regenerate rewrites numbers somebody has already approved.
    expect(m(p, 'payroll').update).toHaveBeenCalledWith({
      where: { id: 'pr1', status: 'DRAFT' },
      data: {
        gross: write.gross,
        totalBonus: write.totalBonus,
        totalDeduction: write.totalDeduction,
        net: write.net,
        presentDays: write.presentDays,
        items: { create: write.items },
      },
      include: { items: true },
    });
  });

  // HR-06: the frozen inputs are written on create and on regenerate, and only when given.
  const snapshot = {
    salaryType: 'MONTHLY',
    dailyRate: null,
    monthlyRate: '20000000',
    role: 'STAFF_DEPOT',
    ptkpStatus: 'TK0',
  };

  it('create writes the frozen snapshot when the slip carries one', async () => {
    const p = makePrisma();
    m(p, 'payroll').create.mockResolvedValue(sentinel());
    const repo = new PayrollPrismaRepository(asService(p));
    await repo.create({ ...write, snapshot });
    expect(m(p, 'payroll').create.mock.calls[0][0].data.snapshot).toEqual(snapshot);
  });

  it('regenerate writes the frozen snapshot when the slip carries one', async () => {
    const p = makePrisma();
    m(p, 'payrollItem').deleteMany.mockResolvedValue({ count: 0 });
    m(p, 'payroll').update.mockResolvedValue(sentinel());
    const repo = new PayrollPrismaRepository(asService(p));
    await repo.regenerate('pr1', { ...write, snapshot });
    expect(m(p, 'payroll').update.mock.calls[0][0].data.snapshot).toEqual(snapshot);
  });

  it('setStatus stamps actor/timestamps', async () => {
    const p = makePrisma();
    const out = sentinel();
    const approvedAt = new Date();
    m(p, 'payroll').update.mockResolvedValue(out);
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(
      repo.setStatus('pr1', 'DRAFT', 'APPROVED', { approvedBy: 'hr', approvedAt }),
    ).resolves.toBe(out);
    // H-6: the status the caller read is part of the WHERE, so an approval cannot land on
    // a payroll somebody has already paid.
    expect(m(p, 'payroll').update).toHaveBeenCalledWith({
      where: { id: 'pr1', status: 'DRAFT' },
      data: { status: 'APPROVED', approvedBy: 'hr', approvedAt },
      include: { items: true },
    });
  });

  // HR-3: a regenerate leaves the slip DRAFT, so the status guard alone cannot tell the approver's
  // copy from the new one. The version they saw is part of the WHERE too.
  it('setStatus with the version the caller saw also requires that updatedAt', async () => {
    const p = makePrisma();
    const out = sentinel();
    const approvedAt = new Date();
    const seenUpdatedAt = new Date('2026-12-01T03:00:00.000Z');
    m(p, 'payroll').update.mockResolvedValue(out);
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(
      repo.setStatus('pr1', 'DRAFT', 'APPROVED', { approvedBy: 'hr', approvedAt }, seenUpdatedAt),
    ).resolves.toBe(out);
    expect(m(p, 'payroll').update).toHaveBeenCalledWith({
      where: { id: 'pr1', status: 'DRAFT', updatedAt: seenUpdatedAt },
      data: { status: 'APPROVED', approvedBy: 'hr', approvedAt },
      include: { items: true },
    });
  });

  it('setStatus loses to a slip regenerated since the caller read it: a 409, nothing approved', async () => {
    const p = makePrisma();
    // The where clause matches no row once `updatedAt` has moved: Prisma answers P2025.
    m(p, 'payroll').update.mockRejectedValue(Object.assign(new Error('no row'), { code: 'P2025' }));
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(
      repo.setStatus('pr1', 'DRAFT', 'APPROVED', {}, new Date('2026-12-01T03:00:00.000Z')),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  /*
   * HR-9: an approval takes the employee's payroll lock first, runs the kasbon guard under it, and
   * writes under it, so two approvals of different months of one person take turns.
   */
  it('approveUnderLock locks the employee, runs the guard, then writes the guarded approval', async () => {
    const p = makePrisma();
    const out = sentinel();
    const approvedAt = new Date();
    const seenUpdatedAt = new Date('2026-12-01T03:00:00.000Z');
    m(p, 'payroll').update.mockResolvedValue(out);
    const guard = jest.fn().mockResolvedValue(undefined);
    const repo = new PayrollPrismaRepository(asService(p));

    await expect(
      repo.approveUnderLock('pr1', 'e1', { approvedBy: 'hr', approvedAt }, seenUpdatedAt, guard),
    ).resolves.toBe(out);

    const raw = (p as unknown as { $executeRaw: jest.Mock }).$executeRaw;
    const lock = raw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    expect(lock.strings.join('?')).toContain('pg_advisory_xact_lock');
    expect(lock.values).toEqual(['payroll:e1']);
    expect(raw.mock.invocationCallOrder[0]).toBeLessThan(guard.mock.invocationCallOrder[0] as number);
    expect(guard.mock.invocationCallOrder[0]).toBeLessThan(
      m(p, 'payroll').update.mock.invocationCallOrder[0] as number,
    );
    expect(m(p, 'payroll').update).toHaveBeenCalledWith({
      where: { id: 'pr1', status: 'DRAFT', updatedAt: seenUpdatedAt },
      data: { status: 'APPROVED', approvedBy: 'hr', approvedAt },
      include: { items: true },
    });
  });

  it('approveUnderLock writes nothing when the guard refuses', async () => {
    const p = makePrisma();
    const repo = new PayrollPrismaRepository(asService(p));
    const refusal = new ConflictException('kasbon');
    await expect(
      repo.approveUnderLock('pr1', 'e1', { approvedBy: 'hr', approvedAt: new Date() }, new Date(), () =>
        Promise.reject(refusal),
      ),
    ).rejects.toBe(refusal);
    expect(m(p, 'payroll').update).not.toHaveBeenCalled();
  });

  it('approveUnderLock reports a slip moved on since it was read as a conflict', async () => {
    const p = makePrisma();
    m(p, 'payroll').update.mockRejectedValue(Object.assign(new Error('no row'), { code: 'P2025' }));
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(
      repo.approveUnderLock('pr1', 'e1', { approvedBy: 'hr', approvedAt: new Date() }, new Date(), async () => {}),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('setStatus reports a lost status guard as a conflict, not a 500', async () => {
    const p = makePrisma();
    m(p, 'payroll').update.mockRejectedValue(Object.assign(new Error('no row'), { code: 'P2025' }));
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(repo.setStatus('pr1', 'DRAFT', 'APPROVED', {})).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('setStatus rethrows any other write failure', async () => {
    const p = makePrisma();
    const boom = Object.assign(new Error('down'), { code: 'P1001' });
    m(p, 'payroll').update.mockRejectedValue(boom);
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(repo.setStatus('pr1', 'DRAFT', 'APPROVED', {})).rejects.toBe(boom);
  });

  // D4: the loan repayment ledger — what earlier payslips actually took, per loan.
  it('deductedBySourceRefBefore sums earlier periods per sourceRef', async () => {
    const p = makePrisma();
    m(p, 'payrollItem').groupBy.mockResolvedValue([
      { sourceRef: 'l1', _sum: { amount: 600_000 } },
      { sourceRef: 'l2', _sum: { amount: null } },
    ]);
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(repo.deductedBySourceRefBefore('e1', '2026-09', ['l1', 'l2'])).resolves.toEqual(
      new Map([
        ['l1', 600_000],
        ['l2', 0],
      ]),
    );
    expect(m(p, 'payrollItem').groupBy).toHaveBeenCalledWith({
      by: ['sourceRef'],
      where: {
        kind: 'DEDUCTION',
        sourceRef: { in: ['l1', 'l2'] },
        // "YYYY-MM" sorts as it dates, so `lt` is every earlier period. HR-9: and only a slip
        // somebody approved has taken anything: a DRAFT nobody signed off is not a repayment.
        payroll: {
          employeeId: 'e1',
          periodMonth: { lt: '2026-09' },
          status: { in: ['APPROVED', 'PAID'] },
        },
      },
      _sum: { amount: true },
    });
  });

  /**
   * December's reconciliation reads the year off the payslips themselves rather than an
   * accumulator table — one record of what was withheld, not two that can drift.
   */
  it('pph21YearToDate sums gross, BPJS and PPh 21 off the earlier approved payslips', async () => {
    const p = makePrisma();
    m(p, 'payroll').findMany.mockResolvedValue([
      slip({ id: 'pr1', gross: 10_000_000, deduction: 700_000, status: 'APPROVED' }),
      slip({ id: 'pr2', gross: 12_000_000, status: 'PAID' }),
    ]);
    m(p, 'payrollItem').findMany.mockResolvedValue([
      // Legacy slips (no item carries a code): matched by the labels statutory.ts wrote.
      { payrollId: 'pr1', code: null, label: 'BPJS Kesehatan (karyawan)', amount: 100_000 },
      { payrollId: 'pr1', code: null, label: 'BPJS JHT (karyawan)', amount: 200_000 },
      { payrollId: 'pr1', code: null, label: 'PPh 21', amount: 350_000 },
      // Not statutory: a fine is not tax and must not enter the reconciliation.
      { payrollId: 'pr1', code: null, label: 'Denda keterlambatan', amount: 50_000 },
    ]);
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(repo.pph21YearToDate('e1', 2026, '2026-12')).resolves.toEqual({
      grossIdr: 22_000_000,
      bpjsIdr: 300_000,
      withheldIdr: 350_000,
      months: 2,
      unapprovedMonths: 0,
    });
    expect(m(p, 'payroll').findMany).toHaveBeenCalledWith({
      where: {
        employeeId: 'e1',
        // The year, up to but not including the month being computed.
        periodMonth: { gte: '2026-01', lt: '2026-12' },
      },
      // HR-7: the bonus, and what the pay could carry of the deductions, are read off the slip too.
      select: {
        id: true,
        gross: true,
        totalBonus: true,
        totalDeduction: true,
        net: true,
        status: true,
      },
    });
  });

  // HR-7: the tax base is the month's whole gross, so December accumulates the bonus lines too.
  it('pph21YearToDate counts the bonus lines in the gross it accumulates', async () => {
    const p = makePrisma();
    m(p, 'payroll').findMany.mockResolvedValue([
      slip({ id: 'pr1', gross: 5_000_000, bonus: 1_000_000, status: 'APPROVED' }),
      slip({ id: 'pr2', gross: 5_000_000, bonus: 250_000, status: 'PAID' }),
    ]);
    m(p, 'payrollItem').findMany.mockResolvedValue([]);
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(repo.pph21YearToDate('e1', 2026, '2026-12')).resolves.toMatchObject({
      grossIdr: 11_250_000,
      months: 2,
    });
  });

  /*
   * HR-7: a slip whose pay could not carry its deductions prints them all at full value and floors
   * net at 0 (D4). The shortfall comes off the PPh 21 line first, so tax that was never taken is
   * not counted as withheld, and December collects it.
   */
  describe('pph21YearToDate on a slip whose net was floored (HR-7)', () => {
    const year = async (slips: ReturnType<typeof slip>[]) => {
      const p = makePrisma();
      m(p, 'payroll').findMany.mockResolvedValue(slips);
      m(p, 'payrollItem').findMany.mockResolvedValue([
        { payrollId: 'pr1', code: 'BPJS', label: 'BPJS JHT (karyawan)', amount: 20_000 },
        { payrollId: 'pr1', code: 'PPH21', label: 'PPh 21', amount: 100_000 },
        { payrollId: 'pr2', code: 'PPH21', label: 'PPh 21', amount: 100_000 },
      ]);
      return new PayrollPrismaRepository(asService(p)).pph21YearToDate('e1', 2026, '2026-12');
    };

    it('does not count tax the pay could not carry', async () => {
      // 1.000.000 earned, 1.150.000 assessed: 150.000 uncollected, more than the whole 100.000 of tax,
      // so none of it was taken. A slip that was whole beside it still counts in full.
      const floored = slip({ id: 'pr1', gross: 1_000_000, deduction: 1_150_000, net: 0, status: 'APPROVED' });
      const whole = slip({ id: 'pr2', gross: 5_000_000, deduction: 100_000, status: 'PAID' });
      await expect(year([floored, whole])).resolves.toMatchObject({
        withheldIdr: 100_000,
        // BPJS stays as printed: only the tax is held to what was taken.
        bpjsIdr: 20_000,
        grossIdr: 6_000_000,
      });
    });

    it('counts the part of the tax the shortfall did not reach', async () => {
      // 60.000 uncollected: the tax comes off first, so 40.000 of the 100.000 was taken.
      const floored = slip({ id: 'pr1', gross: 1_000_000, deduction: 1_060_000, net: 0, status: 'APPROVED' });
      await expect(year([floored])).resolves.toMatchObject({ withheldIdr: 40_000 });
    });

    it('never counts a negative tax, however large the shortfall', async () => {
      const floored = slip({ id: 'pr1', gross: 100_000, deduction: 900_000, net: 0, status: 'APPROVED' });
      await expect(year([floored])).resolves.toMatchObject({ withheldIdr: 0 });
    });

    it('counts a slip from before the floor, whose negative net was the whole deduction, in full', async () => {
      // net = gross + bonus - deduction exactly, so nothing was left uncollected.
      const legacy = slip({ id: 'pr1', gross: 100_000, deduction: 900_000, status: 'PAID' });
      expect(legacy.net).toBe(-800_000);
      await expect(year([legacy])).resolves.toMatchObject({ withheldIdr: 100_000 });
    });
  });

  // HR-05(b): a manual deduction whose note is "PPh 21" must not count as withheld tax once
  // the slip carries explicit codes; and HR-05(a): a DRAFT month is reported, not summed.
  it('pph21YearToDate trusts codes on coded slips and counts DRAFT months apart', async () => {
    const p = makePrisma();
    m(p, 'payroll').findMany.mockResolvedValue([
      slip({ id: 'pr1', gross: 10_000_000, deduction: 1_227_000, status: 'APPROVED' }),
      slip({ id: 'pr2', gross: 99_000_000, status: 'DRAFT' }),
    ]);
    m(p, 'payrollItem').findMany.mockResolvedValue([
      { payrollId: 'pr1', code: 'BPJS', label: 'BPJS Kesehatan (karyawan)', amount: 100_000 },
      { payrollId: 'pr1', code: 'PPH21', label: 'PPh 21', amount: 350_000 },
      { payrollId: 'pr1', code: null, label: 'PPh 21', amount: 777_000 },
    ]);
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(repo.pph21YearToDate('e1', 2026, '2026-12')).resolves.toEqual({
      grossIdr: 10_000_000,
      bpjsIdr: 100_000,
      withheldIdr: 350_000,
      months: 1,
      unapprovedMonths: 1,
    });
  });

  // A first-December employee has no year behind them, and must not cost a second query.
  it('pph21YearToDate returns an empty year without reading items', async () => {
    const p = makePrisma();
    m(p, 'payroll').findMany.mockResolvedValue([]);
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(repo.pph21YearToDate('e1', 2026, '2026-12')).resolves.toEqual({
      grossIdr: 0,
      bpjsIdr: 0,
      withheldIdr: 0,
      months: 0,
      unapprovedMonths: 0,
    });
    expect(m(p, 'payrollItem').findMany).not.toHaveBeenCalled();
  });

  /*
   * CA-1-34: `employeeId: null` means "whoever the loan belongs to". The network-wide loan
   * list asks about many people's loans in one query, and `sourceRef` already identifies
   * the loan — narrowing by employee as well would make the query wrong for that caller,
   * silently returning zero repaid for every row that is not theirs.
   */
  it('deductedBySourceRefBefore drops the employee clause when asked about anybody', async () => {
    const p = makePrisma();
    m(p, 'payrollItem').groupBy.mockResolvedValue([{ sourceRef: 'l1', _sum: { amount: 250_000 } }]);
    const repo = new PayrollPrismaRepository(asService(p));

    await expect(repo.deductedBySourceRefBefore(null, '2026-09', ['l1'])).resolves.toEqual(
      new Map([['l1', 250_000]]),
    );
    expect(m(p, 'payrollItem').groupBy).toHaveBeenCalledWith({
      by: ['sourceRef'],
      where: {
        kind: 'DEDUCTION',
        sourceRef: { in: ['l1'] },
        // No `employeeId` at all — the period and the status are the only narrowing left.
        payroll: { periodMonth: { lt: '2026-09' }, status: { in: ['APPROVED', 'PAID'] } },
      },
      _sum: { amount: true },
    });
  });

  it('deductedBySourceRefBefore asks the database nothing when there are no loans', async () => {
    const p = makePrisma();
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(repo.deductedBySourceRefBefore('e1', '2026-09', [])).resolves.toEqual(new Map());
    expect(m(p, 'payrollItem').groupBy).not.toHaveBeenCalled();
  });

  // HR-9: the generate side prices a loan line against what EVERY other period's approved slips
  // took, so two DRAFT slips near a loan's tail cannot each take the last instalment.
  it('deductedBySourceRefElsewhere sums APPROVED/PAID slips of every other period', async () => {
    const p = makePrisma();
    m(p, 'payrollItem').groupBy.mockResolvedValue([
      { sourceRef: 'l1', _sum: { amount: 300_000 } },
      { sourceRef: 'l2', _sum: { amount: null } },
    ]);
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(repo.deductedBySourceRefElsewhere('e1', '2026-09', ['l1', 'l2'])).resolves.toEqual(
      new Map([
        ['l1', 300_000],
        ['l2', 0],
      ]),
    );
    expect(m(p, 'payrollItem').groupBy).toHaveBeenCalledWith({
      by: ['sourceRef'],
      where: {
        kind: 'DEDUCTION',
        sourceRef: { in: ['l1', 'l2'] },
        // `not`, not `lt`: a LATER period's approved slip took its share too. Only the slip being
        // priced (its own period) is left out, and a DRAFT nobody approved has taken nothing.
        payroll: {
          employeeId: 'e1',
          periodMonth: { not: '2026-09' },
          status: { in: ['APPROVED', 'PAID'] },
        },
      },
      _sum: { amount: true },
    });
  });

  it('deductedBySourceRefElsewhere asks the database nothing when there are no loans', async () => {
    const p = makePrisma();
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(repo.deductedBySourceRefElsewhere('e1', '2026-09', [])).resolves.toEqual(new Map());
    expect(m(p, 'payrollItem').groupBy).not.toHaveBeenCalled();
  });

  it('list builds where + paginates in a transaction', async () => {
    const p = makePrisma();
    const rows = [sentinel()];
    m(p, 'payroll').findMany.mockResolvedValue(rows);
    m(p, 'payroll').count.mockResolvedValue(1);
    const repo = new PayrollPrismaRepository(asService(p));
    await expect(
      repo.list({
        periodMonth: '2026-07',
        employeeId: 'e1',
        status: 'PAID',
        depotIds: ['dA'],
        skip: 0,
        take: 10,
      }),
    ).resolves.toEqual({ rows: rows.map((r) => ({ ...r, employeeName: null })), total: 1 });
    // D1: the depot lives on the owning employee, so the scope is a relation filter.
    const where = {
      periodMonth: '2026-07',
      employeeId: 'e1',
      status: 'PAID',
      employee: { depotId: { in: ['dA'] } },
    };
    expect(m(p, 'payroll').findMany).toHaveBeenCalledWith({
      where,
      // PG-01: whose wage each row is, off the relation the depot filter already joins.
      include: { employee: { select: { fullName: true } } },
      orderBy: { createdAt: 'desc' },
      skip: 0,
      take: 10,
    });
    expect(m(p, 'payroll').count).toHaveBeenCalledWith({ where });
  });

  it('list with empty filter yields empty where', async () => {
    const p = makePrisma();
    m(p, 'payroll').findMany.mockResolvedValue([]);
    m(p, 'payroll').count.mockResolvedValue(0);
    const repo = new PayrollPrismaRepository(asService(p));
    await repo.list({ skip: 0, take: 10 });
    expect(m(p, 'payroll').findMany).toHaveBeenCalledWith({
      where: {},
      include: { employee: { select: { fullName: true } } },
      orderBy: { createdAt: 'desc' },
      skip: 0,
      take: 10,
    });
  });
});

// ── PerformancePrismaRepository ────────────────────────────────────────
describe('PerformancePrismaRepository', () => {
  it('upsert builds create + update from write', async () => {
    const p = makePrisma();
    const out = sentinel();
    m(p, 'performanceReview').upsert.mockResolvedValue(out);
    const repo = new PerformancePrismaRepository(asService(p));
    const data = {
      employeeId: 'e1',
      periodMonth: '2026-07',
      score: 90,
      metrics: { punctuality: 1 },
      reviewerId: 'hr',
      note: 'ok',
    };
    await expect(repo.upsert(data)).resolves.toBe(out);
    expect(m(p, 'performanceReview').upsert).toHaveBeenCalledWith({
      where: { employeeId_periodMonth: { employeeId: 'e1', periodMonth: '2026-07' } },
      create: {
        employeeId: 'e1',
        periodMonth: '2026-07',
        score: 90,
        metrics: { punctuality: 1 },
        reviewerId: 'hr',
        note: 'ok',
      },
      update: { score: 90, metrics: { punctuality: 1 }, reviewerId: 'hr', note: 'ok' },
    });
  });

  // A recomputation omits managerNote; only a manager writing one passes it. Spreading it
  // in unconditionally would null the manager's words on every score recalculation.
  it('writes managerNote only when the caller passed one', async () => {
    const p = makePrisma();
    const repo = new PerformancePrismaRepository(asService(p));
    const base = { employeeId: 'e1', periodMonth: '2026-07', score: 90 } as never;

    await repo.upsert({ ...(base as object), managerNote: 'bagus' } as never);
    expect(m(p, 'performanceReview').upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ managerNote: 'bagus' }) }),
    );

    await repo.upsert(base);
    expect(m(p, 'performanceReview').upsert.mock.calls[1][0].update).not.toHaveProperty(
      'managerNote',
    );
  });

  it('listByEmployee / findById passthrough', async () => {
    const p = makePrisma();
    m(p, 'performanceReview').findMany.mockResolvedValue([]);
    m(p, 'performanceReview').findUnique.mockResolvedValue(null);
    const repo = new PerformancePrismaRepository(asService(p));
    await repo.listByEmployee('e1');
    expect(m(p, 'performanceReview').findMany).toHaveBeenCalledWith({
      where: { employeeId: 'e1' },
      orderBy: { periodMonth: 'desc' },
    });
    await repo.findById('pr1');
    expect(m(p, 'performanceReview').findUnique).toHaveBeenCalledWith({ where: { id: 'pr1' } });
  });
});

// ── SettingsPrismaRepository ───────────────────────────────────────────
describe('SettingsPrismaRepository', () => {
  it('loadAll selects + maps rows', async () => {
    const p = makePrisma();
    m(p, 'serviceSetting').findMany.mockResolvedValue([
      { scope: 'GLOBAL', depotId: null, key: 'k', value: 'v-a' },
    ]);
    const repo = new SettingsPrismaRepository(asService(p));
    await expect(repo.loadAll()).resolves.toEqual([
      { scope: 'GLOBAL', depotId: null, key: 'k', value: 'v-a' },
    ]);
    expect(m(p, 'serviceSetting').findMany).toHaveBeenCalledWith({
      select: { scope: true, depotId: true, key: true, value: true },
    });
  });

  it('upsert updates when a matching row exists', async () => {
    const p = makePrisma();
    m(p, 'serviceSetting').findFirst.mockResolvedValue({ id: 'row1' });
    m(p, 'serviceSetting').update.mockResolvedValue({});
    const repo = new SettingsPrismaRepository(asService(p));
    await repo.upsert({ scope: 'DEPOT', depotId: 'd1', key: 'k', value: 'v1', updatedBy: 'hr' });
    expect(m(p, 'serviceSetting').findFirst).toHaveBeenCalledWith({
      where: { scope: 'DEPOT', depotId: 'd1', key: 'k' },
      select: { id: true },
    });
    expect(m(p, 'serviceSetting').update).toHaveBeenCalledWith({
      where: { id: 'row1' },
      data: { value: 'v1', updatedBy: 'hr' },
    });
    expect(m(p, 'serviceSetting').create).not.toHaveBeenCalled();
  });

  it('upsert creates when no row exists', async () => {
    const p = makePrisma();
    m(p, 'serviceSetting').findFirst.mockResolvedValue(null);
    m(p, 'serviceSetting').create.mockResolvedValue({});
    const repo = new SettingsPrismaRepository(asService(p));
    await repo.upsert({ scope: 'GLOBAL', depotId: null, key: 'k', value: 'v2', updatedBy: 'hr' });
    expect(m(p, 'serviceSetting').create).toHaveBeenCalledWith({
      data: { scope: 'GLOBAL', depotId: null, key: 'k', value: 'v2', updatedBy: 'hr' },
    });
    expect(m(p, 'serviceSetting').update).not.toHaveBeenCalled();
  });

  it('remove → deleteMany on the scope/depot/key', async () => {
    const p = makePrisma();
    m(p, 'serviceSetting').deleteMany.mockResolvedValue({ count: 1 });
    const repo = new SettingsPrismaRepository(asService(p));
    await repo.remove('DEPOT', 'd1', 'k');
    expect(m(p, 'serviceSetting').deleteMany).toHaveBeenCalledWith({
      where: { scope: 'DEPOT', depotId: 'd1', key: 'k' },
    });
  });
});

// ── PrismaService lifecycle ────────────────────────────────────────────
describe('PrismaService', () => {
  it('onModuleInit connects and logs', async () => {
    const svc = new PrismaService();
    const connect = jest.spyOn(svc, '$connect').mockResolvedValue(undefined);
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    await svc.onModuleInit();
    expect(connect).toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('Connected to PostgreSQL');
    connect.mockRestore();
    log.mockRestore();
  });

  it('onModuleDestroy disconnects', async () => {
    const svc = new PrismaService();
    const disconnect = jest.spyOn(svc, '$disconnect').mockResolvedValue(undefined);
    await svc.onModuleDestroy();
    expect(disconnect).toHaveBeenCalled();
    disconnect.mockRestore();
  });
});
