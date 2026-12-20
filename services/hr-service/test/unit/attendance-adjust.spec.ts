import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AuthenticatedUser } from '@hydromart/platform';

import { Attendance, Employee } from '../../prisma/generated/client';
import { AttendanceService } from '../../src/application/services/attendance.service';
import {
  AttendanceRepository,
  ManualAttendanceInput,
} from '../../src/application/ports/attendance.repository';
import { EmployeeRepository } from '../../src/application/ports/employee.repository';

const user: AuthenticatedUser = { sub: 'hr', role: 'HR' as never, phone: null, depotId: null };
const employee = { id: 'e1', depotId: 'd1' } as Employee;
const row = {
  id: 'a1',
  employeeId: 'e1',
  depotId: 'd1',
  workDate: new Date('2026-07-01T00:00:00Z'),
  status: 'ABSENT',
  lateMinutes: 0,
  checkInAt: null,
  checkOutAt: null,
} as Attendance;

function build(person: Employee = employee) {
  const adjustments: { before: unknown; after: unknown; reason: string }[] = [];
  let lastUpsert: ManualAttendanceInput | undefined;
  const repo = {
    findById: async (id: string) => (id === 'a1' ? row : null),
    findByEmployeeAndDate: async () => null,
    upsertManual: async (input: ManualAttendanceInput) => {
      lastUpsert = input;
      return { ...row, status: input.status } as Attendance;
    },
    recordAdjustment: async (d: { before: unknown; after: unknown; reason: string }) =>
      void adjustments.push(d),
  } as unknown as AttendanceRepository;
  const employees = { findById: async () => person } as unknown as EmployeeRepository;
  const svc = new AttendanceService(repo, {} as never, {} as never, employees, {} as never);
  return { svc, adjustments, upsert: () => lastUpsert };
}

describe('AttendanceService manual override', () => {
  it('adjust applies the new status and records a before/after audit row', async () => {
    const { svc, adjustments, upsert } = build();
    const out = await svc.adjust(user, 'a1', { status: 'LEAVE', reason: 'cuti disetujui' });
    expect(out.status).toBe('LEAVE');
    expect(upsert()?.status).toBe('LEAVE');
    expect(adjustments).toHaveLength(1);
    expect(adjustments[0]).toMatchObject({ reason: 'cuti disetujui' });
    expect((adjustments[0].before as { status: string }).status).toBe('ABSENT');
    expect((adjustments[0].after as { status: string }).status).toBe('LEAVE');
  });

  /*
   * CA-1-24 — the correction trail is readable.
   *
   * `recordAdjustment` has written these since the correction path existed and NOTHING
   * could read them: no repository method, no route, no screen. So the trail that exists
   * precisely to answer "why does this payslip say that" could only be reached by opening
   * the database, which for everyone who has to answer that question is the same as not
   * having it at all.
   */
  it('lists the corrections filed against a row, scoped like the correction itself', async () => {
    const rows = [
      { id: 'adj-1', attendanceId: 'a1', reason: 'salah input', before: null, after: null, approvedBy: 'hr', createdAt: new Date() },
    ];
    const repo = {
      findById: async (id: string) => (id === 'a1' ? row : null),
      findByEmployeeAndDate: async () => null,
      upsertManual: async () => row,
      recordAdjustment: async () => undefined,
      listAdjustments: async (id: string) => (id === 'a1' ? rows : []),
    } as unknown as AttendanceRepository;
    const employees = { findById: async () => employee } as unknown as EmployeeRepository;
    const svc = new AttendanceService(repo, {} as never, {} as never, employees, {} as never);

    await expect(svc.listAdjustments(user, 'a1')).resolves.toEqual(rows);
    // Same 404 as `adjust`: an id that is not a row is not a row for either verb.
    await expect(svc.listAdjustments(user, 'nope')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('adjust 404s an unknown attendance id', async () => {
    const { svc } = build();
    await expect(svc.adjust(user, 'nope', { status: 'LEAVE', reason: 'x' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('adjust keeps the stored status when the patch only moves the times', async () => {
    const { svc, upsert } = build();
    await svc.adjust(user, 'a1', {
      reason: 'lupa absen pulang',
      checkInAt: '2026-07-01T01:00:00.000Z',
      checkOutAt: '2026-07-01T10:00:00.000Z',
    });
    expect(upsert()).toMatchObject({
      status: 'ABSENT', // unchanged
      checkInAt: new Date('2026-07-01T01:00:00.000Z'),
      checkOutAt: new Date('2026-07-01T10:00:00.000Z'),
    });
  });

  /*
   * HR-03 — a correction that moves the times must move the minutes, and must not rewrite a
   * month whose slip is already approved or paid. Payroll reads workingMinutes (overtime), and
   * the import path already refuses a closed month; the correction path did neither.
   */
  describe('HR-03', () => {
    const withTimes = { ...row, status: 'PRESENT', checkInAt: new Date('2026-07-01T01:00:00Z') } as Attendance;
    const make = (existing: Attendance, slip: { status: string } | null) => {
      let last: ManualAttendanceInput | undefined;
      const repo = {
        findById: async () => existing,
        upsertManual: async (i: ManualAttendanceInput) => {
          last = i;
          return { ...existing } as Attendance;
        },
        recordAdjustment: async () => undefined,
      } as unknown as AttendanceRepository;
      const employees = { findById: async () => employee } as unknown as EmployeeRepository;
      const payrolls = { findByEmployeeAndPeriod: jest.fn(async () => slip) };
      const svc = new AttendanceService(
        repo, {} as never, {} as never, employees, {} as never,
        undefined, undefined, undefined, payrolls as never,
      );
      return { svc, last: () => last, payrolls };
    };

    it('recomputes workingMinutes when the check-out time is corrected', async () => {
      const { svc, last } = make(withTimes, null);
      await svc.adjust(user, 'a1', { reason: 'lupa pulang', checkOutAt: '2026-07-01T10:30:00.000Z' });
      expect(last()?.workingMinutes).toBe(570);
    });

    it('recomputes from both new times when both are given', async () => {
      const { svc, last } = make(row, null);
      await svc.adjust(user, 'a1', {
        reason: 'x',
        checkInAt: '2026-07-01T01:00:00.000Z',
        checkOutAt: '2026-07-01T09:00:00.000Z',
      });
      expect(last()?.workingMinutes).toBe(480);
    });

    it('leaves minutes alone when the patch does not touch the times', async () => {
      const { svc, last } = make(withTimes, null);
      await svc.adjust(user, 'a1', { reason: 'x', status: 'LATE' });
      expect(last()?.workingMinutes).toBeUndefined();
    });

    it('never records a negative span', async () => {
      const { svc, last } = make(withTimes, null);
      await svc.adjust(user, 'a1', { reason: 'x', checkOutAt: '2026-07-01T00:00:00.000Z' });
      expect(last()?.workingMinutes).toBe(0);
    });

    it('409s when that month slip is APPROVED or PAID, before touching the row', async () => {
      const { svc, last, payrolls } = make(withTimes, { status: 'APPROVED' });
      await expect(svc.adjust(user, 'a1', { reason: 'x', status: 'LEAVE' })).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(payrolls.findByEmployeeAndPeriod).toHaveBeenCalledWith('e1', '2026-07');
      expect(last()).toBeUndefined();
    });

    it('allows the correction while the slip is still a DRAFT', async () => {
      const { svc, last } = make(withTimes, { status: 'DRAFT' });
      await svc.adjust(user, 'a1', { reason: 'x', status: 'LEAVE' });
      expect(last()?.status).toBe('LEAVE');
    });
  });

  it('404s an attendance row whose employee is gone, on both write paths', async () => {
    const repo = {
      findById: async () => row,
      findByEmployeeAndDate: async () => null,
      upsertManual: async () => row,
      recordAdjustment: async () => undefined,
    } as unknown as AttendanceRepository;
    const employees = { findById: async () => null } as unknown as EmployeeRepository;
    const svc = new AttendanceService(repo, {} as never, {} as never, employees, {} as never);
    await expect(svc.adjust(user, 'a1', { status: 'LEAVE', reason: 'x' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      svc.createManual(user, {
        employeeId: 'gone',
        workDate: '2026-07-02',
        status: 'HOLIDAY',
        reason: 'x',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  // CA-1-14: a day that already has a record is refused outright, and nothing is written.
  // Without the guard this upserts, so the row's photo, GPS, check-in time and lateMinutes
  // stay behind a status that now contradicts them — and payroll counts the new status.
  it('createManual refuses a day that already has a record, and writes nothing', async () => {
    const adjustments: { before: unknown }[] = [];
    const upserts: ManualAttendanceInput[] = [];
    const repo = {
      findById: async () => row,
      findByEmployeeAndDate: async () => row,
      upsertManual: async (input: ManualAttendanceInput) => {
        upserts.push(input);
        return { ...row, status: input.status } as Attendance;
      },
      recordAdjustment: async (d: { before: unknown }) => void adjustments.push(d),
    } as unknown as AttendanceRepository;
    const employees = { findById: async () => employee } as unknown as EmployeeRepository;
    const svc = new AttendanceService(repo, {} as never, {} as never, employees, {} as never);
    await expect(
      svc.createManual(user, {
        employeeId: 'e1',
        workDate: '2026-07-01',
        status: 'HOLIDAY',
        reason: 'libur depot',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(upserts).toHaveLength(0);
    expect(adjustments).toHaveLength(0);
  });

  it('createManual upserts a day (no check-in) and audits it', async () => {
    const { svc, adjustments, upsert } = build();
    const out = await svc.createManual(user, {
      employeeId: 'e1',
      workDate: '2026-07-02',
      status: 'HOLIDAY',
      reason: 'libur depot',
    });
    expect(out.status).toBe('HOLIDAY');
    expect(upsert()?.employeeId).toBe('e1');
    expect(adjustments).toHaveLength(1);
  });

  // HR-1: a day's status and times are what a slip is made of, so nobody corrects or fills in
  // their OWN attendance, whatever their role. `user.sub` ('hr') is the login behind this employee.
  describe('never the caller’s own attendance (HR-1)', () => {
    const mine = { ...employee, authSubjectId: 'hr' } as Employee;
    const root: AuthenticatedUser = { ...user, role: 'SUPER_ADMIN' as never };

    it('refuses to correct it, a SUPER_ADMIN included, and writes nothing', async () => {
      const { svc, adjustments, upsert } = build(mine);
      await expect(svc.adjust(user, 'a1', { status: 'LEAVE', reason: 'x' })).rejects.toThrow(
        'Anda tidak boleh mengoreksi absensi Anda sendiri',
      );
      await expect(svc.adjust(root, 'a1', { status: 'LEAVE', reason: 'x' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(upsert()).toBeUndefined();
      expect(adjustments).toHaveLength(0);
    });

    it('refuses a manual entry for it, a SUPER_ADMIN included, and writes nothing', async () => {
      const { svc, adjustments, upsert } = build(mine);
      const input = { employeeId: 'e1', workDate: '2026-07-02', status: 'HOLIDAY' as const, reason: 'x' };
      await expect(svc.createManual(user, input)).rejects.toThrow(
        'Anda tidak boleh mengisi absensi manual Anda sendiri',
      );
      await expect(svc.createManual(root, input)).rejects.toBeInstanceOf(ForbiddenException);
      expect(upsert()).toBeUndefined();
      expect(adjustments).toHaveLength(0);
    });

    it('still lets the same caller correct and fill in somebody else’s', async () => {
      const { svc, upsert } = build({ ...mine, authSubjectId: 'somebody-else' } as Employee);
      await svc.adjust(user, 'a1', { status: 'LEAVE', reason: 'cuti disetujui' });
      expect(upsert()?.status).toBe('LEAVE');
      await svc.createManual(root, { employeeId: 'e1', workDate: '2026-07-02', status: 'HOLIDAY', reason: 'x' });
      expect(upsert()?.status).toBe('HOLIDAY');
    });
  });
});

/*
 * HR-2, the manual path: HR_MAX_SHIFT_HOURS holds a counted day whose shift is longer than the cap
 * until HR decides. A correction that moves the times and leaves a day that long is held the same
 * way, so one mistyped date cannot pay a day of overtime; naming the status is HR deciding.
 */
describe('AttendanceService.adjust past the shift cap (HR-2)', () => {
  const IN = '2026-07-01T01:00:00.000Z';
  const after = (hours: number, minutes = 0) =>
    new Date(Date.parse(IN) + (hours * 60 + minutes) * 60_000).toISOString();
  const day = (over: Partial<Attendance>) =>
    ({ ...row, status: 'PRESENT', checkInAt: new Date(IN), ...over }) as Attendance;
  const make = (existing: Attendance) => {
    let last: ManualAttendanceInput | undefined;
    const repo = {
      findById: async () => existing,
      upsertManual: async (i: ManualAttendanceInput) => {
        last = i;
        return { ...existing, status: i.status } as Attendance;
      },
      recordAdjustment: async () => undefined,
    } as unknown as AttendanceRepository;
    const employees = { findById: async () => employee } as unknown as EmployeeRepository;
    const svc = new AttendanceService(repo, {} as never, {} as never, employees, {
      maxShiftHours: 18,
    } as never);
    return { svc, last: () => last };
  };

  it('holds a counted day whose corrected check-out makes the shift longer than the cap', async () => {
    const { svc, last } = make(day({}));
    const out = await svc.adjust(user, 'a1', { reason: 'salah tanggal', checkOutAt: after(18, 1) });
    expect(last()).toMatchObject({ status: 'PENDING', workingMinutes: 1081 });
    expect(out.status).toBe('PENDING');
  });

  it('lets exactly the cap, and anything shorter, keep the day’s status', async () => {
    const exact = make(day({}));
    await exact.svc.adjust(user, 'a1', { reason: 'x', checkOutAt: after(18) });
    expect(exact.last()).toMatchObject({ status: 'PRESENT', workingMinutes: 1080 });

    const late = make(day({ status: 'LATE' }));
    await late.svc.adjust(user, 'a1', { reason: 'x', checkOutAt: after(9) });
    expect(late.last()).toMatchObject({ status: 'LATE', workingMinutes: 540 });
  });

  it('holds a LATE day too', async () => {
    const { svc, last } = make(day({ status: 'LATE' }));
    await svc.adjust(user, 'a1', { reason: 'x', checkOutAt: after(20) });
    expect(last()?.status).toBe('PENDING');
  });

  it('does not override a status HR names itself: that is their decision', async () => {
    const { svc, last } = make(day({}));
    await svc.adjust(user, 'a1', { reason: 'shift malam 19 jam, benar', status: 'PRESENT', checkOutAt: after(19) });
    expect(last()).toMatchObject({ status: 'PRESENT', workingMinutes: 1140 });
  });

  it('leaves a day that is not counted as it is: PENDING already waits, ABSENT stays rejected', async () => {
    const pending = make(day({ status: 'PENDING' }));
    await pending.svc.adjust(user, 'a1', { reason: 'x', checkOutAt: after(20) });
    expect(pending.last()?.status).toBe('PENDING');

    const absent = make(day({ status: 'ABSENT' }));
    await absent.svc.adjust(user, 'a1', { reason: 'x', checkOutAt: after(20) });
    expect(absent.last()?.status).toBe('ABSENT');
  });

  it('resolves a held day: HR sets the true check-out and the status, and the minutes follow', async () => {
    const { svc, last } = make(day({ status: 'PENDING', checkOutAt: new Date(after(23)) }));
    await svc.adjust(user, 'a1', { reason: 'lupa absen pulang', status: 'PRESENT', checkOutAt: after(9) });
    expect(last()).toMatchObject({ status: 'PRESENT', workingMinutes: 540 });
  });

  it('asks nothing of a patch that moves no time', async () => {
    const { svc, last } = make(day({ checkOutAt: new Date(after(20)) }));
    await svc.adjust(user, 'a1', { reason: 'x', lateMinutes: 5 });
    expect(last()?.status).toBe('PRESENT');
    expect(last()?.workingMinutes).toBeUndefined();
  });
});
