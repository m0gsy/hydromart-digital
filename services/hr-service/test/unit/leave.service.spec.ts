import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AuthenticatedUser, assertDepotAccess } from '@hydromart/platform';

import { Employee, LeaveBalance, LeaveRequest, LeaveStatus } from '../../prisma/generated/client';
import {
  LeaveDecision,
  LeaveListFilter,
  LeaveRepository,
  LeaveRequestWrite,
} from '../../src/application/ports/leave.repository';
import {
  ManualAttendanceInput,
  ManualBatchEntry,
} from '../../src/application/ports/attendance.repository';
import { NotificationPort } from '../../src/application/ports/notification.port';
import { PayrollRepository } from '../../src/application/ports/payroll.repository';
import { SupervisionPort } from '../../src/application/ports/supervision.port';
import { LeaveService, SubmitLeaveInput } from '../../src/application/services/leave.service';
import { EmployeeService } from '../../src/application/services/employee.service';
import { HrConfigService } from '../../src/config/hr-config.service';

const DEPOT_A = '11111111-1111-1111-1111-111111111111';
const DEPOT_B = '22222222-2222-2222-2222-222222222222';
const staff: AuthenticatedUser = {
  sub: 'auth-emp',
  role: 'STAFF_DEPOT' as never,
  phone: '0811',
  depotId: DEPOT_A,
};
const hr: AuthenticatedUser = { sub: 'hr-1', role: 'HR' as never, phone: null, depotId: null };
const manager = (depotId: string): AuthenticatedUser => ({
  sub: 'mgr-1',
  role: 'MANAGER' as never,
  phone: '0800',
  depotId,
});

const EMPLOYEE = {
  id: 'emp-1',
  depotId: DEPOT_A,
  fullName: 'Budi',
  phone: '0811',
  role: 'STAFF_DEPOT',
  authSubjectId: 'auth-emp',
  supervisorId: 'emp-boss',
  // Joined years ago, so every existing expectation here reads the full configured quota.
  joinDate: new Date('2020-01-06T00:00:00.000Z'),
} as Employee;

const SUPERVISOR = {
  id: 'emp-boss',
  depotId: DEPOT_A,
  fullName: 'Sari',
  phone: '0899',
  authSubjectId: 'auth-boss',
  joinDate: new Date('2020-01-06T00:00:00.000Z'),
} as Employee;

class FakeLeaveRepo implements LeaveRepository {
  rows: LeaveRequest[] = [];
  balances: LeaveBalance[] = [];
  /** HR-8: the attendance each approval wrote in its own transaction, one batch per approval. */
  batches: ManualBatchEntry[][] = [];
  attendanceWrites: ManualAttendanceInput[] = [];
  adjustments: { attendanceId: string; reason: string }[] = [];
  /** HR-8: the LEAVE days each revoke removed in its own transaction. */
  deletedLeaveDays: string[] = [];
  private seq = 0;
  async create(data: LeaveRequestWrite): Promise<LeaveRequest> {
    const row = {
      id: `lv-${++this.seq}`,
      status: 'PENDING_MANAGER' as LeaveStatus,
      decisionNote: null,
      ...data,
    } as unknown as LeaveRequest;
    this.rows.push(row);
    return row;
  }
  /** Mirrors the real repository: the check and the insert are one step, with no await between them. */
  async createUnlessOverlapping(
    data: LeaveRequestWrite,
    holding: readonly LeaveStatus[],
  ): Promise<LeaveRequest | null> {
    const clash = this.rows.some(
      (r) =>
        r.employeeId === data.employeeId &&
        holding.includes(r.status) &&
        r.startDate <= data.endDate &&
        r.endDate >= data.startDate,
    );
    return clash ? null : this.create(data);
  }
  async findById(id: string): Promise<LeaveRequest | null> {
    return this.rows.find((r) => r.id === id) ?? null;
  }
  async decide(
    id: string,
    fromStatus: LeaveStatus,
    decision: LeaveDecision,
  ): Promise<LeaveRequest | null> {
    const row = this.rows.find((r) => r.id === id)!;
    // Mirrors the real repository: the write only lands if the request is still where it was read.
    if (row.status !== fromStatus) return null;
    Object.assign(row, decision);
    return row;
  }
  /** `decide`, after the real repository's check: nothing else of theirs already APPROVED over these days. */
  async approve(
    id: string,
    fromStatus: LeaveStatus,
    decision: LeaveDecision,
    attendance: readonly ManualBatchEntry[],
  ): Promise<LeaveRequest | null> {
    const row = this.rows.find((r) => r.id === id);
    if (!row) return null;
    const clash = this.rows.some(
      (r) =>
        r.id !== id &&
        r.employeeId === row.employeeId &&
        r.status === 'APPROVED' &&
        r.startDate <= row.endDate &&
        r.endDate >= row.startDate,
    );
    if (clash) throw new ConflictException('Karyawan ini sudah punya cuti yang disetujui pada tanggal itu');
    const decided = await this.decide(id, fromStatus, decision);
    // Mirrors the real repository: the days are written with the decision, never without it.
    if (decided) {
      this.batches.push([...attendance]);
      for (const e of attendance) {
        this.attendanceWrites.push(e.write);
        if (e.trail) this.adjustments.push(e.trail);
      }
    }
    return decided;
  }
  /** One step in the real repository: decision, quota back, LEAVE rows gone. */
  async revoke(
    id: string,
    fromStatus: LeaveStatus,
    decision: LeaveDecision,
    giveBack: { year: number; days: number } | null,
    leaveDays: readonly Date[],
  ): Promise<LeaveRequest | null> {
    const decided = await this.decide(id, fromStatus, decision);
    if (!decided) return null;
    if (giveBack) await this.releaseUsedDays(decided.employeeId, giveBack.year, giveBack.days);
    this.deletedLeaveDays.push(...leaveDays.map((d) => d.toISOString().slice(0, 10)));
    return decided;
  }
  async list(filter: LeaveListFilter) {
    let rows = this.rows;
    if (filter.employeeId) rows = rows.filter((r) => r.employeeId === filter.employeeId);
    if (filter.depotIds)
      rows = rows.filter((r) => !!r.depotId && filter.depotIds!.includes(r.depotId));
    if (filter.status) rows = rows.filter((r) => r.status === filter.status);
    // PG-06: the real repository joins the name on; the fake carries the field so the
    // types match what the queue actually receives.
    return {
      rows: rows
        .slice(filter.skip, filter.skip + filter.take)
        .map((r) => ({ ...r, employeeName: null })),
      total: rows.length,
    };
  }
  async listBlocking(employeeId: string, statuses: LeaveStatus[]): Promise<LeaveRequest[]> {
    return this.rows.filter((r) => r.employeeId === employeeId && statuses.includes(r.status));
  }
  async findBalance(employeeId: string, year: number): Promise<LeaveBalance | null> {
    return this.balances.find((b) => b.employeeId === employeeId && b.year === year) ?? null;
  }
  async ensureBalance(employeeId: string, year: number, quotaDays: number): Promise<LeaveBalance> {
    const found = await this.findBalance(employeeId, year);
    if (found) return found;
    const row = { id: `bal-${year}`, employeeId, year, quotaDays, usedDays: 0 } as LeaveBalance;
    this.balances.push(row);
    return row;
  }
  async claimUsedDays(employeeId: string, year: number, days: number): Promise<boolean> {
    const row = await this.findBalance(employeeId, year);
    if (!row || row.usedDays + days > row.quotaDays) return false;
    row.usedDays += days;
    return true;
  }
  async releaseUsedDays(employeeId: string, year: number, days: number): Promise<void> {
    const row = await this.findBalance(employeeId, year);
    if (row) row.usedDays = Math.max(row.usedDays - days, 0);
  }
  async setBalance(
    employeeId: string,
    year: number,
    quotaDays: number,
    usedDays: number,
  ): Promise<{ balance: LeaveBalance; existed: boolean }> {
    const found = await this.findBalance(employeeId, year);
    if (found) {
      found.quotaDays = quotaDays;
      found.usedDays = usedDays;
      return { balance: found, existed: true };
    }
    const row = { id: `bal-${year}`, employeeId, year, quotaDays, usedDays } as LeaveBalance;
    this.balances.push(row);
    return { balance: row, existed: false };
  }
}

function make(
  opts: {
    holidays?: string[];
    weeklyOff?: string;
    quota?: number;
    joinDate?: Date;
    /** HR-8: the status of the employee's slip per period ("2026-07"); absent = no slip yet. */
    slips?: Record<string, 'DRAFT' | 'APPROVED' | 'PAID'>;
    /** The assistant supervisor recorded for the depot, and its franchise owners; absent = neither. */
    assistant?: string;
    owners?: string[];
  } = {},
) {
  const repo = new FakeLeaveRepo();
  // HR-8: the approval and the revoke write attendance in their own transaction (the repository);
  // the service only reads the rows that are there.
  const { attendanceWrites, batches, adjustments, deletedLeaveDays } = repo;
  /** HR-02: rows that already exist for the employee, keyed by YYYY-MM-DD. */
  const existingAttendance = new Map<string, Record<string, unknown>>();
  const attendance = {
    findByEmployeeAndDate: async (_employeeId: string, workDate: Date) =>
      (existingAttendance.get(workDate.toISOString().slice(0, 10)) ?? null) as never,
  } as never;
  /** Read at call time, so a test can close a month after the leave was approved. */
  const slips: Record<string, 'DRAFT' | 'APPROVED' | 'PAID'> = { ...opts.slips };
  const payrolls = opts.slips
    ? ({
        findByEmployeeAndPeriod: async (_employeeId: string, period: string) =>
          slips[period] ? { status: slips[period] } : null,
      } as unknown as PayrollRepository)
    : undefined;
  const employees = {
    getSelf: async (user: AuthenticatedUser) => {
      if (user.sub !== 'auth-emp') throw new NotFoundException('Akun ini belum tertaut');
      return opts.joinDate ? ({ ...EMPLOYEE, joinDate: opts.joinDate } as Employee) : EMPLOYEE;
    },
    /*
     * CA-1-44: the same lookup every other HR write uses — 404 for a stranger, and the
     * caller held to that employee's depot.
     */
    getById: async (user: AuthenticatedUser, id: string) => {
      if (id !== EMPLOYEE.id) throw new NotFoundException('Karyawan tidak ditemukan');
      assertDepotAccess(user, EMPLOYEE.depotId);
      return EMPLOYEE;
    },
    findByIdInternal: async (id: string) =>
      id === EMPLOYEE.id ? EMPLOYEE : id === SUPERVISOR.id ? SUPERVISOR : null,
    // The reporting line resolves by ACCOUNT now, through depot-service's supervision
    // table — Employee.supervisorId is no longer written or read.
    findByAuthSubjectId: async (accountId: string) =>
      accountId === SUPERVISOR.authSubjectId
        ? SUPERVISOR
        : accountId === EMPLOYEE.authSubjectId
          ? EMPLOYEE
          : null,
  } as unknown as EmployeeService;
  const config = {
    weeklyOffDays: () => opts.weeklyOff ?? '',
    annualLeaveQuotaDays: () => opts.quota ?? 12,
  } as unknown as HrConfigService;
  const holidays = { listDates: async () => opts.holidays ?? [] } as never;
  const sent: {
    event: string;
    phone: string;
    vars: Record<string, string>;
    subjectId: string | null;
    depotId: string | null | undefined;
  }[] = [];
  const notifications: NotificationPort = {
    notify: async (event, phone, vars, subjectId, depotId) => {
      sent.push({ event, phone, vars, subjectId, depotId });
    },
  };
  const supervision = {
    franchiseOwnersOf: async (depotId: string) => (depotId === DEPOT_A ? (opts.owners ?? null) : null),
    // Another depot has another assistant, so a rule that asks about the wrong depot is caught.
    assistantOfDepot: async (depotId: string) =>
      depotId === DEPOT_A ? (opts.assistant ?? null) : 'asv-of-another-depot',
  } as unknown as SupervisionPort;
  return {
    repo,
    attendanceWrites,
    batches,
    deletedLeaveDays,
    existingAttendance,
    adjustments,
    slips,
    sent,
    employees,
    svc: new LeaveService(repo, attendance, employees, config, supervision, holidays, notifications, payrolls),
  };
}

const APPLY: SubmitLeaveInput = {
  type: 'ANNUAL',
  startDate: '2026-07-06',
  endDate: '2026-07-10',
  reason: 'Acara keluarga',
};

async function approvedRequest(ctx: ReturnType<typeof make>, apply = APPLY) {
  const req = await ctx.svc.submit(staff, apply);
  await ctx.svc.decideManager(manager(DEPOT_A), req.id, true);
  return ctx.svc.decideHr(hr, req.id, true);
}

/*
 * HR-17 (owner choice 2026-11-09). An APPROVED leave was terminal, yet it blocked overlapping
 * requests and held quota. HR can now revoke it, with a reason: the request becomes CANCELLED, the
 * quota for the days still ahead comes back, and their LEAVE rows are removed. Days already taken
 * stay taken - the past is not rewritten.
 */
describe('HR-17 LeaveService.revoke', () => {
  const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  // Two weeks out, long enough that every day of a 5-day range is still ahead (no weekly-off in the fake config).
  const FUTURE: SubmitLeaveInput = { type: 'ANNUAL', startDate: day(20), endDate: day(24), reason: 'Rencana' };

  it('cancels an approved leave, returns the quota, deletes the future LEAVE rows, tells the employee', async () => {
    const ctx = make();
    const req = await approvedRequest(ctx, FUTURE);
    const used = ctx.repo.balances[0]!.usedDays;
    expect(used).toBeGreaterThan(0);

    const out = await ctx.svc.revoke(hr, req.id, '  keperluan operasional  ');

    expect(out.status).toBe('CANCELLED');
    expect(out.decisionNote).toBe('Dicabut HR: keperluan operasional');
    expect(ctx.repo.balances[0]!.usedDays).toBe(0);
    expect(ctx.deletedLeaveDays).toHaveLength(used);
    expect(ctx.sent.at(-1)).toMatchObject({ event: 'LEAVE_REJECTED' });
    expect(ctx.sent.at(-1)!.vars.reason).toMatch(/Dicabut HR/);
  });

  it('frees the dates again: the same range can be applied for afterwards', async () => {
    const ctx = make();
    const req = await approvedRequest(ctx, FUTURE);
    await ctx.svc.revoke(hr, req.id, 'dibatalkan');
    await expect(ctx.svc.submit(staff, FUTURE)).resolves.toMatchObject({ status: 'PENDING_MANAGER' });
  });

  it('only returns the days still ahead when the leave is already running', async () => {
    const ctx = make();
    const req = await approvedRequest(ctx, { ...FUTURE, startDate: day(-2), endDate: day(2) });
    const before = ctx.repo.balances[0]!.usedDays;
    const out = await ctx.svc.revoke(hr, req.id, 'dipanggil kembali');
    expect(out.status).toBe('CANCELLED');
    const returned = before - ctx.repo.balances[0]!.usedDays;
    expect(returned).toBe(ctx.deletedLeaveDays.length);
    expect(returned).toBeLessThan(before); // the days already taken stay charged
    expect(ctx.deletedLeaveDays.every((d) => d > day(0))).toBe(true);
  });

  it('refuses a leave that is entirely in the past, one that is not approved, a blank reason, and the applicant', async () => {
    const ctx = make();
    const past = await approvedRequest(ctx); // 2026-07: over
    await expect(ctx.svc.revoke(hr, past.id, 'x')).rejects.toThrow(BadRequestException);
    await expect(ctx.svc.revoke(hr, past.id, 'alasan jelas')).rejects.toThrow(ConflictException);

    const pending = await ctx.svc.submit(staff, FUTURE);
    await expect(ctx.svc.revoke(hr, pending.id, 'alasan jelas')).rejects.toThrow(ConflictException);

    const ok = make();
    const approved = await approvedRequest(ok, FUTURE);
    await expect(ok.svc.revoke(hr, approved.id, '   ')).rejects.toThrow(BadRequestException);
    // The applicant cannot revoke their own approved leave through the approver path.
    await expect(ok.svc.revoke(staff, approved.id, 'alasan jelas')).rejects.toThrow(ForbiddenException);
    await expect(ok.svc.revoke(hr, 'nope', 'alasan jelas')).rejects.toThrow(NotFoundException);
  });

  it('treats a missing reason like a blank one', async () => {
    const ctx = make();
    const req = await approvedRequest(ctx, FUTURE);
    await expect(ctx.svc.revoke(hr, req.id, undefined as never)).rejects.toThrow(BadRequestException);
  });

  it('a revoke that loses the race to another change answers 409 and returns no quota', async () => {
    const ctx = make();
    const req = await approvedRequest(ctx, FUTURE);
    const used = ctx.repo.balances[0]!.usedDays;
    jest.spyOn(ctx.repo, 'decide').mockResolvedValueOnce(null);
    await expect(ctx.svc.revoke(hr, req.id, 'alasan jelas')).rejects.toThrow(ConflictException);
    expect(ctx.repo.balances[0]!.usedDays).toBe(used);
  });

  it('does not touch the quota for a type that never consumed it', async () => {
    const ctx = make();
    const req = await approvedRequest(ctx, { ...FUTURE, type: 'SICK' });
    await ctx.svc.revoke(hr, req.id, 'alasan jelas');
    expect(ctx.repo.balances[0]?.usedDays ?? 0).toBe(0);
  });
});

describe('CA-1-44 LeaveService.submitFor — HR files for somebody else', () => {
  /*
   * `submit` resolved the applicant with `getSelf`, so an application could only ever come
   * from the person taking the leave. That leaves out staff whose record has no login at
   * all, and the courier who phones in sick at 5am: HR took the call and had nowhere to
   * write it down, so the day was entered as an ABSENT correction and the leave ledger
   * never saw it.
   */
  it('records the application against the employee, not against the HR officer', async () => {
    const { svc, repo } = make();
    const req = await svc.submitFor(hr, EMPLOYEE.id, APPLY);

    expect(req).toMatchObject({
      employeeId: EMPLOYEE.id,
      depotId: DEPOT_A,
      workingDays: 5,
      status: 'PENDING_MANAGER',
    });
    expect(repo.rows).toHaveLength(1);
  });

  it('files into the ordinary queue — filing is not approving', async () => {
    const { svc, attendanceWrites } = make();
    const req = await svc.submitFor(hr, EMPLOYEE.id, APPLY);
    expect(req.status).toBe('PENDING_MANAGER');
    // Approval is what writes the LEAVE attendance rows. Filing writes none: those days are
    // not yet leave, and an HR officer filing a form has not decided anything.
    expect(attendanceWrites).toEqual([]);
  });

  it('applies every rule the self-service path applies', async () => {
    const { svc } = make();
    await svc.submitFor(hr, EMPLOYEE.id, APPLY);
    // The overlap check reads the EMPLOYEE's other requests, whoever typed them.
    await expect(svc.submitFor(hr, EMPLOYEE.id, APPLY)).rejects.toThrow(ConflictException);
    await expect(
      svc.submitFor(hr, EMPLOYEE.id, { ...APPLY, startDate: '2026-07-10', endDate: '2026-07-06' }),
    ).rejects.toThrow(BadRequestException);
  });

  it('holds the filer to that employee’s depot', async () => {
    const { svc } = make();
    await expect(svc.submitFor(manager(DEPOT_B), EMPLOYEE.id, APPLY)).rejects.toThrow();
  });

  it('404s an employee who does not exist', async () => {
    const { svc } = make();
    await expect(svc.submitFor(hr, 'nobody', APPLY)).rejects.toThrow(NotFoundException);
  });
});

describe('LeaveService.submit', () => {
  it('freezes the working days and starts at the manager stage', async () => {
    const { svc } = make();
    const req = await svc.submit(staff, APPLY);
    expect(req).toMatchObject({ workingDays: 5, status: 'PENDING_MANAGER', depotId: DEPOT_A });
  });

  it('does not charge a holiday or a weekly-off day inside the range', async () => {
    const { svc } = make({ holidays: ['2026-07-08'], weeklyOff: '0' });
    const req = await svc.submit(staff, { ...APPLY, endDate: '2026-07-13' });
    // Mon 6th → Mon 13th is 8 days; the Wed holiday and Sunday the 12th cost nothing.
    expect(req.workingDays).toBe(6);
  });

  it('rejects an inverted range and a range with no working day', async () => {
    const { svc } = make({ weeklyOff: '0' });
    await expect(
      svc.submit(staff, { ...APPLY, startDate: '2026-07-10', endDate: '2026-07-06' }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      svc.submit(staff, { ...APPLY, startDate: '2026-07-05', endDate: '2026-07-05' }),
    ).rejects.toThrow(/hari kerja/);
  });

  // HR-16: nothing bounded the range, so a request for 2020 through 9999 walked every day to
  // find the working ones (and, once approved, wrote an attendance row for each of them).
  it('HR-16: rejects a range longer than a year', async () => {
    const { svc } = make();
    await expect(
      svc.submit(staff, { ...APPLY, startDate: '2026-07-06', endDate: '2027-07-07' }),
    ).rejects.toThrow(/1 tahun|366/);
    await expect(
      svc.submit(staff, { ...APPLY, startDate: '2026-07-06', endDate: '9999-12-31' }),
    ).rejects.toThrow(BadRequestException);
    // a full year is not refused for its LENGTH (it may still hit the quota, which is a
    // different rule with a different message)
    const full = await svc
      .submit(staff, { ...APPLY, startDate: '2026-07-06', endDate: '2027-07-05' })
      .catch((e: Error) => e);
    expect(String((full as Error).message ?? '')).not.toMatch(/366/);
  });

  it('rejects a second application that overlaps a pending one', async () => {
    const { svc } = make();
    await svc.submit(staff, APPLY);
    await expect(svc.submit(staff, { ...APPLY, startDate: '2026-07-09' })).rejects.toThrow(
      ConflictException,
    );
  });

  it('allows a second application that does not overlap', async () => {
    const { svc } = make();
    await svc.submit(staff, APPLY);
    const second = await svc.submit(staff, {
      ...APPLY,
      startDate: '2026-07-13',
      endDate: '2026-07-14',
    });
    expect(second.workingDays).toBe(2);
  });

  it('refuses annual leave beyond the remaining quota', async () => {
    const { svc } = make({ quota: 3 });
    await expect(svc.submit(staff, APPLY)).rejects.toThrow(/Sisa kuota/);
  });

  it('lets sick leave through even with no quota left', async () => {
    const { svc } = make({ quota: 0 });
    const req = await svc.submit(staff, { ...APPLY, type: 'SICK' });
    expect(req.workingDays).toBe(5);
  });

  it('files one decision row for the depot with no recipient, and keeps the applicant out of it', async () => {
    const { sent, svc } = make();
    const request = await svc.submit(staff, APPLY);
    expect(sent).toHaveLength(1);
    // crm finds everybody who may sign stage one at that depot; this names no one.
    expect(sent[0]).toMatchObject({
      event: 'LEAVE_SUBMITTED',
      phone: EMPLOYEE.phone,
      subjectId: null,
      depotId: EMPLOYEE.depotId,
    });
    expect(sent[0].vars.notFor).toBe(EMPLOYEE.authSubjectId);
    // Flow 6a: leaveId is what the tap opens.
    // Read by a person: the type and days in words, never ANNUAL or 2026-07-06.
    expect(sent[0].vars).toMatchObject({
      name: 'Budi',
      type: 'tahunan',
      from: '6 Juli 2026',
      to: '10 Juli 2026',
      leaveId: request.id,
    });
  });

  // HR files leave for somebody with no login (a courier who phones in sick). Nothing about the notice
  // depended on the applicant having an account except the old reporting-line lookup, which is gone.
  it('tells the deciders about a request filed for an employee with no login', async () => {
    const ctx = make();
    const noLogin = { ...EMPLOYEE, authSubjectId: null };
    (ctx.employees as { getById: unknown }).getById = async () => noLogin;
    await ctx.svc.submitFor(hr, EMPLOYEE.id, APPLY);
    expect(ctx.sent).toHaveLength(1);
    expect(ctx.sent[0]).toMatchObject({ event: 'LEAVE_SUBMITTED', subjectId: null, depotId: EMPLOYEE.depotId });
    expect(ctx.sent[0].vars).not.toHaveProperty('notFor');
  });

  it('tells HR when stage one is signed, and wakes neither the applicant nor whoever signed it', async () => {
    const ctx = make();
    const req = await ctx.svc.submit(staff, APPLY);
    const signer = manager(DEPOT_A);
    await ctx.svc.decideManager(signer, req.id, true);
    expect(ctx.sent.map((s) => s.event)).toEqual(['LEAVE_SUBMITTED', 'LEAVE_WAITING_HR']);
    const waiting = ctx.sent[1]!;
    expect(waiting).toMatchObject({ phone: EMPLOYEE.phone, subjectId: null, depotId: DEPOT_A });
    expect(waiting.vars.leaveId).toBe(req.id);
    expect(waiting.vars.notFor.split(',').sort()).toEqual([EMPLOYEE.authSubjectId, signer.sub].sort());
  });

  it('says nothing more when HR signs stage two, except to the employee', async () => {
    const ctx = make();
    await approvedRequest(ctx);
    expect(ctx.sent.map((s) => s.event)).toEqual(['LEAVE_SUBMITTED', 'LEAVE_WAITING_HR', 'LEAVE_APPROVED']);
  });

  it('still saves the decision when the notice for HR cannot be filed', async () => {
    const ctx = make();
    const req = await ctx.svc.submit(staff, APPLY);
    (ctx.employees as { findByIdInternal: unknown }).findByIdInternal = async () => {
      throw new Error('db down');
    };
    await expect(ctx.svc.decideManager(manager(DEPOT_A), req.id, true)).resolves.toMatchObject({
      status: 'PENDING_HR',
    });
  });
});

describe('LeaveService approval flow', () => {
  it('writes one LEAVE attendance row per working day, only on the HR approval', async () => {
    const ctx = make();
    const req = await ctx.svc.submit(staff, APPLY);
    await ctx.svc.decideManager(manager(DEPOT_A), req.id, true);
    expect(ctx.attendanceWrites).toHaveLength(0);

    const approved = await ctx.svc.decideHr(hr, req.id, true);
    expect(approved.status).toBe('APPROVED');
    expect(ctx.attendanceWrites).toHaveLength(5);
    expect(ctx.attendanceWrites[0]).toMatchObject({
      employeeId: 'emp-1',
      depotId: DEPOT_A,
      status: 'LEAVE',
    });
    expect(ctx.attendanceWrites.map((w) => w.workDate.toISOString().slice(0, 10))).toEqual([
      '2026-07-06',
      '2026-07-07',
      '2026-07-08',
      '2026-07-09',
      '2026-07-10',
    ]);
  });

  // HR-02: approval overwrote whatever the day already held, including a day the person
  // actually punched in and worked, with no trace that it had.
  it('HR-02: never overwrites a day the person actually worked; the rest still become LEAVE', async () => {
    const ctx = make();
    ctx.existingAttendance.set('2026-07-08', {
      id: 'att-worked',
      status: 'PRESENT',
      checkInAt: new Date('2026-07-08T01:00:00Z'),
    });
    await approvedRequest(ctx);

    const days = ctx.attendanceWrites.map((w) => w.workDate.toISOString().slice(0, 10));
    expect(days).not.toContain('2026-07-08');
    expect(days).toEqual(['2026-07-06', '2026-07-07', '2026-07-09', '2026-07-10']);
  });

  it('HR-02: a day that held an ABSENT mark becomes LEAVE and the change is recorded', async () => {
    const ctx = make();
    ctx.existingAttendance.set('2026-07-07', { id: 'att-absent', status: 'ABSENT', checkInAt: null });
    await approvedRequest(ctx);

    expect(ctx.attendanceWrites.map((w) => w.workDate.toISOString().slice(0, 10))).toContain(
      '2026-07-07',
    );
    expect(ctx.adjustments).toEqual([
      expect.objectContaining({
        attendanceId: 'att-absent',
        // Which leave, in words a person reads; never the request's id.
        reason: 'Diubah menjadi cuti (Cuti tahunan 6 Juli 2026 s.d. 10 Juli 2026)',
      }),
    ]);
  });

  it('skips a holiday when stamping the attendance rows', async () => {
    const ctx = make({ holidays: ['2026-07-08'] });
    await approvedRequest(ctx);
    expect(ctx.attendanceWrites.map((w) => w.workDate.toISOString().slice(0, 10))).not.toContain(
      '2026-07-08',
    );
  });

  it('moves the quota on approval, never on submit', async () => {
    const ctx = make();
    const req = await ctx.svc.submit(staff, APPLY);
    expect((await ctx.repo.findBalance('emp-1', 2026))!.usedDays).toBe(0);
    await ctx.svc.decideManager(manager(DEPOT_A), req.id, true);
    await ctx.svc.decideHr(hr, req.id, true);
    expect((await ctx.repo.findBalance('emp-1', 2026))!.usedDays).toBe(5);
  });

  it('leaves the quota alone for sick leave, but still stamps attendance', async () => {
    const ctx = make();
    await approvedRequest(ctx, { ...APPLY, type: 'SICK' });
    expect(ctx.attendanceWrites).toHaveLength(5);
    expect(await ctx.repo.findBalance('emp-1', 2026)).toBeNull();
  });

  it('lets HR reject what the manager already approved', async () => {
    const ctx = make();
    const req = await ctx.svc.submit(staff, APPLY);
    await ctx.svc.decideManager(manager(DEPOT_A), req.id, true);
    const decided = await ctx.svc.decideHr(hr, req.id, false, 'Kuota depot habis');
    expect(decided.status).toBe('REJECTED');
    expect(ctx.attendanceWrites).toHaveLength(0); // nothing stamped for a rejection
  });

  it('notifies the employee on approval and on rejection', async () => {
    const ctx = make();
    const approved = await approvedRequest(ctx);
    expect(ctx.sent.map((s) => s.event)).toEqual(['LEAVE_SUBMITTED', 'LEAVE_WAITING_HR', 'LEAVE_APPROVED']);
    expect(ctx.sent[2].vars.leaveId).toBe(approved.id);

    const other = make();
    const req = await other.svc.submit(staff, APPLY);
    await other.svc.decideManager(manager(DEPOT_A), req.id, false, 'Depot sedang sibuk');
    expect(other.sent.map((s) => s.event)).toEqual(['LEAVE_SUBMITTED', 'LEAVE_REJECTED']);
    expect(other.sent[1].vars.reason).toBe('Depot sedang sibuk');
  });

  it('demands a reason when rejecting', async () => {
    const ctx = make();
    const req = await ctx.svc.submit(staff, APPLY);
    await expect(ctx.svc.decideManager(manager(DEPOT_A), req.id, false)).rejects.toThrow(
      /Alasan penolakan/,
    );
    await expect(ctx.svc.decideManager(manager(DEPOT_A), req.id, false, '   ')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('refuses to skip the manager stage', async () => {
    const ctx = make();
    const req = await ctx.svc.submit(staff, APPLY);
    await expect(ctx.svc.decideHr(hr, req.id, true)).rejects.toThrow(ConflictException);
    expect(ctx.attendanceWrites).toHaveLength(0);
  });

  describe('concurrent deciders and the quota', () => {
    // Two approvals both passed the in-memory status check, both settled, and the quota was
    // charged twice. The decision now only lands if the request is still where it was read,
    // and the quota is claimed first, bounded by quotaDays.
    it('refuses an approval that would overflow the quota, charging nothing', async () => {
      const ctx = make();
      const first = await ctx.svc.submit(staff, APPLY);
      const second = await ctx.svc.submit(staff, {
        ...APPLY,
        startDate: '2026-07-13',
        endDate: '2026-07-17',
      });
      ctx.repo.balances[0].quotaDays = 7; // 5 + 5 > 7
      await ctx.svc.decideManager(manager(DEPOT_A), first.id, true);
      await ctx.svc.decideHr(hr, first.id, true);
      await ctx.svc.decideManager(manager(DEPOT_A), second.id, true);

      await expect(ctx.svc.decideHr(hr, second.id, true)).rejects.toThrow(/Sisa kuota cuti 2 hari/);

      expect(ctx.repo.balances[0].usedDays).toBe(5);
      expect(ctx.repo.rows.find((r) => r.id === second.id)!.status).toBe('PENDING_HR');
      expect(ctx.attendanceWrites).toHaveLength(5); // only the first request's days
    });

    it('a decider that loses the race hands its claimed days back and writes nothing', async () => {
      const ctx = make();
      const req = await ctx.svc.submit(staff, APPLY);
      await ctx.svc.decideManager(manager(DEPOT_A), req.id, true);
      const real = ctx.repo.approve.bind(ctx.repo);
      // A cancellation (or the other approver) lands between our read and our write. HR-8: an
      // approval goes through `approve` (decide, the overlap re-check and the attendance rows in
      // one transaction), not `decide`.
      jest.spyOn(ctx.repo, 'approve').mockImplementationOnce(async (id, from, decision, attendance) => {
        ctx.repo.rows.find((r) => r.id === id)!.status = 'CANCELLED';
        return real(id, from, decision, attendance);
      });

      await expect(ctx.svc.decideHr(hr, req.id, true)).rejects.toThrow(/diputuskan orang lain/);

      expect(ctx.repo.balances[0].usedDays).toBe(0);
      expect(ctx.attendanceWrites).toHaveLength(0);
      expect(ctx.repo.rows[0].status).toBe('CANCELLED');
    });

    it('refuses an approval when the balance row does not exist', async () => {
      const ctx = make();
      const req = await ctx.svc.submit(staff, APPLY);
      await ctx.svc.decideManager(manager(DEPOT_A), req.id, true);
      ctx.repo.balances.length = 0;

      await expect(ctx.svc.decideHr(hr, req.id, true)).rejects.toThrow(/Saldo cuti/);
      expect(ctx.repo.rows[0].status).toBe('PENDING_HR');
    });
  });

  it('refuses to decide the same request twice', async () => {
    const ctx = make();
    const approved = await approvedRequest(ctx);
    await expect(ctx.svc.decideHr(hr, approved.id, true)).rejects.toThrow(ConflictException);
    expect(ctx.attendanceWrites).toHaveLength(5); // not stamped again
  });

  it('keeps a manager out of another depot’s queue', async () => {
    const ctx = make();
    const req = await ctx.svc.submit(staff, APPLY);
    await expect(ctx.svc.decideManager(manager(DEPOT_B), req.id, true)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('404s on an unknown request', async () => {
    const { svc } = make();
    await expect(svc.decideManager(hr, 'nope', true)).rejects.toThrow(NotFoundException);
  });
});

describe('LeaveService cancel', () => {
  it('withdraws a pending application', async () => {
    const ctx = make();
    const req = await ctx.svc.submit(staff, APPLY);
    expect((await ctx.svc.cancel(staff, req.id)).status).toBe('CANCELLED');
  });

  it('cannot withdraw once it is approved', async () => {
    const ctx = make();
    const approved = await approvedRequest(ctx);
    await expect(ctx.svc.cancel(staff, approved.id)).rejects.toThrow(ConflictException);
  });

  it('cannot withdraw somebody else’s application', async () => {
    const ctx = make();
    const req = await ctx.svc.submit(staff, APPLY);
    ctx.repo.rows[0] = { ...req, employeeId: 'someone-else' } as LeaveRequest;
    await expect(ctx.svc.cancel(staff, req.id)).rejects.toThrow(ForbiddenException);
  });
});

describe('LeaveService reads', () => {
  it('lists only my own applications', async () => {
    const ctx = make();
    await ctx.svc.submit(staff, APPLY);
    const mine = await ctx.svc.listSelf(staff);
    expect(mine.total).toBe(1);
  });

  it('creates the year balance on first read with the configured quota', async () => {
    const { svc } = make({ quota: 15 });
    expect(await svc.myBalance(staff, 2026)).toMatchObject({
      year: 2026,
      quotaDays: 15,
      usedDays: 0,
    });
  });

  // 2026-12-31 20:00 UTC is 03:00 WIB on 1 January 2027. The UTC year is still 2026, so the
  // screen opened on an expired balance for the first seven hours of every year.
  it('opens on the BUSINESS year, not the UTC one, in the first hours of 1 January WIB', async () => {
    jest.useFakeTimers({
      now: new Date('2026-12-31T20:00:00.000Z'),
      doNotFake: [
        'nextTick',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
        'queueMicrotask',
        'performance',
        'hrtime',
      ],
    });
    try {
      const { svc } = make({ quota: 12 });
      expect(await svc.myBalance(staff)).toMatchObject({ year: 2027 });
    } finally {
      jest.useRealTimers();
    }
  });

  // CA-1-46. Without the proration a November joiner opens the year with the full quota
  // and can book a fortnight off for two months of work — and `submit`'s ceiling check
  // reads the same number, so it lets them.
  it('prorates the first calendar year and pays the full quota after it', async () => {
    const joinDate = new Date('2026-11-01T00:00:00.000Z');
    const first = await make({ quota: 12, joinDate }).svc.myBalance(staff, 2026);
    expect(first.quotaDays).toBe(2); // Nov + Dec

    const second = await make({ quota: 12, joinDate }).svc.myBalance(staff, 2027);
    expect(second.quotaDays).toBe(12);
  });

  it('refuses leave beyond the prorated first-year quota', async () => {
    const { svc } = make({ quota: 12, joinDate: new Date('2026-11-01T00:00:00.000Z') });
    await expect(
      svc.submit(staff, {
        type: 'ANNUAL',
        startDate: '2026-12-07',
        endDate: '2026-12-11', // 5 working days against a 2-day quota
        reason: 'liburan',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('reads the current year balance when no year is asked for', async () => {
    const { svc } = make({ quota: 15 });
    const thisYear = new Date().getUTCFullYear();
    expect(await svc.myBalance(staff)).toMatchObject({ year: thisYear, quotaDays: 15 });
  });

  it('forces a depot manager to their own depot in the approval queue', async () => {
    const ctx = make();
    await ctx.svc.submit(staff, APPLY);
    expect((await ctx.svc.listForApproval(manager(DEPOT_A))).total).toBe(1);
    expect((await ctx.svc.listForApproval(manager(DEPOT_B))).total).toBe(0);
    expect((await ctx.svc.listForApproval(hr, { status: 'PENDING_MANAGER' })).total).toBe(1);
  });
});

describe('LeaveService without optional collaborators', () => {
  // The decision notice names a depot, not a person, so it is filed whether or not the applicant has a
  // login; the notice back to the employee needs their account, and is skipped without one.
  it('files the decision notice anyway, and tells an employee with no linked account nothing', async () => {
    const repo = new FakeLeaveRepo();
    const attendance = {
      findByEmployeeAndDate: async () => null,
      upsertManual: async () => ({}) as never,
    } as never;
    const unlinked = { ...EMPLOYEE, authSubjectId: null };
    const employees = {
      getSelf: async () => unlinked,
      findByIdInternal: async () => ({ ...SUPERVISOR, authSubjectId: null }),
      // CA-1-40 asks who the decider is; an approver with no employee row is normal.
      findByAuthSubjectId: async () => null,
    } as unknown as EmployeeService;
    const config = {
      weeklyOffDays: () => '',
      annualLeaveQuotaDays: () => 12,
    } as unknown as HrConfigService;
    const sent: string[] = [];
    const notifications: NotificationPort = {
      notify: async (event) => void sent.push(event),
    };
    const svc = new LeaveService(
      repo,
      attendance,
      employees,
      config,
      { franchiseOwnersOf: async () => null, assistantOfDepot: async () => null } as never,
      { listDates: async () => [] } as never,
      notifications,
    );

    const req = await svc.submit(staff, APPLY);
    await svc.decideManager(manager(DEPOT_A), req.id, false, 'tidak disetujui');
    expect(sent).toEqual(['LEAVE_SUBMITTED']);
  });

  it('works with no holiday repository and no notification port', async () => {
    const repo = new FakeLeaveRepo();
    const writes = repo.attendanceWrites;
    const attendance = { findByEmployeeAndDate: async () => null } as never;
    const employees = {
      getSelf: async () => EMPLOYEE,
      findByIdInternal: async () => EMPLOYEE,
      // CA-1-40: the decider lookup. Null = this approver has no employee row of their own.
      findByAuthSubjectId: async () => null,
    } as unknown as EmployeeService;
    const config = {
      weeklyOffDays: () => '',
      annualLeaveQuotaDays: () => 12,
    } as unknown as HrConfigService;
    const svc = new LeaveService(repo, attendance, employees, config, { franchiseOwnersOf: async () => null, assistantOfDepot: async () => null } as never);

    const req = await svc.submit(staff, APPLY);
    await svc.decideManager(manager(DEPOT_A), req.id, true);
    const approved = await svc.decideHr(hr, req.id, true);
    expect(approved.status).toBe('APPROVED');
    expect(writes).toHaveLength(5);
  });
});

/*
 * CA-1-40 — two stages, two people.
 *
 * Both decision paths checked exactly one thing: does this account reach the request's depot.
 * `leaveApprove` (stage 1) is MANAGER + HR and `hrAdmin` (stage 2) includes HR, so an HR
 * staffer with an employee record of their own held BOTH stages over their OWN application —
 * the two-stage flow collapsed into one click by the applicant.
 */
describe('LeaveService · CA-1-40 nobody signs both stages, nobody signs their own', () => {
  /** An HR account that is ALSO the applicant — the exact overlap the card describes. */
  function selfApplicant(ctx: ReturnType<typeof make>) {
    (ctx.employees as { findByAuthSubjectId: unknown }).findByAuthSubjectId = async (
      accountId: string,
    ) => (accountId === 'hr-1' ? { ...EMPLOYEE, authSubjectId: 'hr-1' } : null);
  }

  it('refuses stage 1 from the applicant', async () => {
    const ctx = make();
    const req = await ctx.svc.submit(staff, APPLY);
    selfApplicant(ctx);
    await expect(ctx.svc.decideManager(hr, req.id, true)).rejects.toThrow(/sendiri/i);
  });

  it('refuses stage 2 from the applicant', async () => {
    const ctx = make();
    const req = await ctx.svc.submit(staff, APPLY);
    await ctx.svc.decideManager(manager(DEPOT_A), req.id, true);
    selfApplicant(ctx);
    await expect(ctx.svc.decideHr(hr, req.id, true)).rejects.toThrow(/sendiri/i);
  });

  it('refuses stage 2 from whoever signed stage 1', async () => {
    const ctx = make();
    const req = await ctx.svc.submit(staff, APPLY);
    // One account holding both capabilities signs stage 1, then reaches for stage 2.
    await ctx.svc.decideManager(hr, req.id, true);
    // Two signatures from one account are one signature written twice.
    await expect(ctx.svc.decideHr(hr, req.id, true)).rejects.toThrow(/orang lain/i);
  });

  // Owner decision 2026-12-29: a franchise owner has nobody above them at their own depot.
  describe('a franchise owner', () => {
    const owner = (...depotIds: string[]): AuthenticatedUser =>
      ({ sub: 'fo-1', role: 'FRANCHISE_OWNER', phone: null, depotId: null, depotIds }) as never;

    it('approves their own staff in one go, and only the employee is told', async () => {
      const ctx = make();
      const req = await ctx.svc.submit(staff, APPLY);
      const done = await ctx.svc.decideManager(owner(DEPOT_A), req.id, true, 'silakan');
      expect(done).toMatchObject({ status: 'APPROVED', managerDecidedBy: 'fo-1', hrDecidedBy: 'fo-1' });
      expect(ctx.batches).toHaveLength(1);
      expect(ctx.sent.map((s) => s.event)).toEqual(['LEAVE_SUBMITTED', 'LEAVE_APPROVED']);
    });

    it('gives the last word after a manager signed, and rejects in one go too', async () => {
      const ctx = make();
      const signed = await ctx.svc.submit(staff, APPLY);
      await ctx.svc.decideManager(manager(DEPOT_A), signed.id, true);
      await expect(ctx.svc.decideHr(owner(DEPOT_A), signed.id, true)).resolves.toMatchObject({ status: 'APPROVED' });
      const second = make();
      const req = await second.svc.submit(staff, APPLY);
      await expect(second.svc.decideManager(owner(DEPOT_A), req.id, false, 'depot ramai')).resolves.toMatchObject({
        status: 'REJECTED',
      });
    });

    it('leaves the request signed once when the quota refuses, for them to decide again', async () => {
      const ctx = make({ quota: 1 });
      const req = await ctx.svc.submit(staff, { ...APPLY, type: 'SICK' });
      Object.assign(ctx.repo.rows[0]!, { type: 'ANNUAL' });
      await expect(ctx.svc.decideManager(owner(DEPOT_A), req.id, true)).rejects.toThrow();
      expect(ctx.repo.rows[0]!.status).toBe('PENDING_HR');
      await expect(ctx.svc.decideHr(owner(DEPOT_A), req.id, false, 'kuota habis')).resolves.toMatchObject({
        status: 'REJECTED',
      });
    });

    it('is refused at a depot they do not own, at either stage', async () => {
      const ctx = make();
      const req = await ctx.svc.submit(staff, APPLY);
      await expect(ctx.svc.decideManager(owner(DEPOT_B), req.id, true)).rejects.toBeInstanceOf(ForbiddenException);
      await ctx.svc.decideManager(manager(DEPOT_A), req.id, true);
      await expect(ctx.svc.decideHr(owner(DEPOT_B), req.id, true)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(ctx.svc.revoke(owner(DEPOT_B), req.id, 'alasan')).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('signs only the first stage for somebody lent in: the quota is their own depot’s', async () => {
      const ctx = make();
      const req = await ctx.svc.submit(staff, APPLY);
      const lent = { ...EMPLOYEE, homeDepotId: DEPOT_B };
      Object.assign(ctx.employees, {
        findByIdInternal: async () => lent,
        // What EmployeeService.getById does for a franchise owner and a borrowed person.
        getById: async () => {
          throw new ForbiddenException();
        },
      });
      await expect(ctx.svc.decideManager(owner(DEPOT_A), req.id, true)).resolves.toMatchObject({ status: 'PENDING_HR' });
      await expect(ctx.svc.decideHr(owner(DEPOT_A), req.id, true)).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // Owner decision 2027-01-01: at a company depot the assistant supervisor alone decides.
  describe('an assistant supervisor at their company depot', () => {
    const as = (role: string, sub: string, ...depotIds: string[]): AuthenticatedUser =>
      ({ sub, role, phone: null, depotId: null, depotIds: depotIds.length ? depotIds : undefined }) as never;
    const asv = as('ASSISTANT_SUPERVISOR', 'asv-1', DEPOT_A);
    const superAdmin = as('SUPER_ADMIN', 'sa-1');

    it('approves in one go, and only the employee is told', async () => {
      const ctx = make({ assistant: 'asv-1' });
      const req = await ctx.svc.submit(staff, APPLY);
      const done = await ctx.svc.decideManager(asv, req.id, true, 'silakan');
      expect(done).toMatchObject({ status: 'APPROVED', managerDecidedBy: 'asv-1', hrDecidedBy: 'asv-1' });
      expect(ctx.batches).toHaveLength(1);
      expect(ctx.sent.map((s) => s.event)).toEqual(['LEAVE_SUBMITTED', 'LEAVE_APPROVED']);
    });

    it('rejects in one go, with the reason', async () => {
      const ctx = make({ assistant: 'asv-1' });
      const req = await ctx.svc.submit(staff, APPLY);
      await expect(ctx.svc.decideManager(asv, req.id, false, 'depot ramai')).resolves.toMatchObject({ status: 'REJECTED' });
    });

    it('refuses a manager, HR and another assistant, at either stage, and nothing moves', async () => {
      const ctx = make({ assistant: 'asv-1' });
      const req = await ctx.svc.submit(staff, APPLY);
      for (const who of [manager(DEPOT_A), hr, as('ASSISTANT_SUPERVISOR', 'asv-2', DEPOT_A)]) {
        await expect(ctx.svc.decideManager(who, req.id, true)).rejects.toThrow('asisten supervisor depotnya');
        await expect(ctx.svc.decideManager(who, req.id, false, 'tidak')).rejects.toBeInstanceOf(ForbiddenException);
        await expect(ctx.svc.decideHr(who, req.id, true)).rejects.toBeInstanceOf(ForbiddenException);
      }
      expect(ctx.repo.rows[0]!.status).toBe('PENDING_MANAGER');
    });

    it('keeps a super admin as the fallback, whose one answer is enough too', async () => {
      const ctx = make({ assistant: 'asv-1' });
      const req = await ctx.svc.submit(staff, APPLY);
      await expect(ctx.svc.decideManager(superAdmin, req.id, true)).resolves.toMatchObject({ status: 'APPROVED' });
    });

    it('can finish a request the quota refused halfway', async () => {
      const ctx = make({ assistant: 'asv-1', quota: 1 });
      const req = await ctx.svc.submit(staff, { ...APPLY, type: 'SICK' });
      Object.assign(ctx.repo.rows[0]!, { type: 'ANNUAL' });
      await expect(ctx.svc.decideManager(asv, req.id, true)).rejects.toThrow();
      expect(ctx.repo.rows[0]!.status).toBe('PENDING_HR');
      await expect(ctx.svc.decideHr(asv, req.id, false, 'kuota habis')).resolves.toMatchObject({ status: 'REJECTED' });
    });

    it('never decides their own leave: that takes a manager and HR, as before', async () => {
      const ctx = make({ assistant: 'auth-emp' });
      const req = await ctx.svc.submit(staff, APPLY);
      await expect(
        ctx.svc.decideManager(as('ASSISTANT_SUPERVISOR', 'auth-emp', DEPOT_A), req.id, true),
      ).rejects.toThrow(/sendiri/i);
      await expect(ctx.svc.decideManager(manager(DEPOT_A), req.id, true)).resolves.toMatchObject({ status: 'PENDING_HR' });
      await expect(ctx.svc.decideHr(hr, req.id, true)).resolves.toMatchObject({ status: 'APPROVED' });
    });

    it('has no say at a franchise depot, which stays its owner’s and the two signatures’', async () => {
      const ctx = make({ assistant: 'asv-1', owners: ['fo-1'] });
      const req = await ctx.svc.submit(staff, APPLY);
      await expect(ctx.svc.decideManager(asv, req.id, true)).rejects.toBeInstanceOf(ForbiddenException);
      expect(ctx.repo.rows[0]!.status).toBe('PENDING_MANAGER');
      await expect(ctx.svc.decideManager(manager(DEPOT_A), req.id, true)).resolves.toMatchObject({ status: 'PENDING_HR' });
    });

    it('decides nothing while depot-service cannot say who the assistant is', async () => {
      const ctx = make({ assistant: 'asv-1' });
      const req = await ctx.svc.submit(staff, APPLY);
      Object.assign((ctx.svc as unknown as { supervision: object }).supervision, {
        assistantOfDepot: async () => {
          throw new ServiceUnavailableException('x');
        },
      });
      for (const who of [asv, manager(DEPOT_A), superAdmin]) {
        await expect(ctx.svc.decideManager(who, req.id, true)).rejects.toBeInstanceOf(ServiceUnavailableException);
      }
      expect(ctx.repo.rows[0]!.status).toBe('PENDING_MANAGER');
    });
  });

  it('still allows the normal two-person path', async () => {
    const ctx = make();
    const req = await ctx.svc.submit(staff, APPLY);
    await ctx.svc.decideManager(manager(DEPOT_A), req.id, true);
    const done = await ctx.svc.decideHr(hr, req.id, true);
    expect(done.status).toBe('APPROVED');
  });

  it('does not 404 an approver who has no employee record of their own', async () => {
    const ctx = make();
    const req = await ctx.svc.submit(staff, APPLY);
    // Head office and the superuser have no Employee row; findByAuthSubjectId returns null.
    // `getSelf` would have thrown here, which is why the guard uses the lookup that cannot.
    await ctx.svc.decideManager(manager(DEPOT_A), req.id, true);
    const done = await ctx.svc.decideHr(hr, req.id, true);
    expect(done.status).toBe('APPROVED');
  });
});

/*
 * HR-8: three holes around leave.
 *
 * Two submits racing each passed the overlap read and both landed over the same days. An approval
 * wrote its attendance rows one by one, so a failure part-way left some of them under a request
 * already APPROVED. And leave could be approved, or revoked, into a month whose slip was already
 * approved or paid, rewriting what that slip was priced on.
 */
describe('HR-8 LeaveService', () => {
  const OVERLAP = 'Sudah ada pengajuan cuti pada rentang tanggal tersebut';

  describe('two submits racing over the same days', () => {
    it('lands one request and refuses the other, whoever filed it', async () => {
      const ctx = make();
      const results = await Promise.allSettled([
        ctx.svc.submit(staff, APPLY),
        ctx.svc.submitFor(hr, EMPLOYEE.id, APPLY),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const lost = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(lost?.reason).toBeInstanceOf(ConflictException);
      expect(lost?.reason.message).toBe(OVERLAP);
      expect(ctx.repo.rows).toHaveLength(1);
      // The refused one told nobody: only the request that landed notified the supervisor.
      expect(ctx.sent).toHaveLength(1);
    });

    it('refuses at the locked check even when the early read saw nothing in the way', async () => {
      const ctx = make();
      await ctx.svc.submit(staff, APPLY);
      // The stale read a racing submit had: the first request was not visible to it yet.
      jest.spyOn(ctx.repo, 'listBlocking').mockResolvedValueOnce([]);

      await expect(ctx.svc.submit(staff, APPLY)).rejects.toThrow(OVERLAP);
      expect(ctx.repo.rows).toHaveLength(1);
    });

    it('asks for the statuses that hold days, an approved leave among them', async () => {
      const ctx = make();
      const filing = jest.spyOn(ctx.repo, 'createUnlessOverlapping');
      await ctx.svc.submit(staff, APPLY);
      expect(filing).toHaveBeenCalledWith(expect.objectContaining({ employeeId: 'emp-1' }), [
        'PENDING_MANAGER',
        'PENDING_HR',
        'APPROVED',
      ]);
    });
  });

  describe('the approval re-checks for another approved leave over the same days', () => {
    it('refuses the second of two overlapping requests and gives its quota claim back', async () => {
      const ctx = make();
      const first = await ctx.svc.submit(staff, APPLY); // 6-10 July
      // Filed over 8-12 July before the lock existed: written straight to the repository, as old rows were.
      const second = await ctx.repo.create({
        employeeId: EMPLOYEE.id,
        depotId: DEPOT_A,
        type: 'ANNUAL',
        startDate: new Date('2026-07-08T00:00:00.000Z'),
        endDate: new Date('2026-07-12T00:00:00.000Z'),
        workingDays: 5,
        reason: 'Tumpang tindih',
        attachmentUrl: null,
      });
      await ctx.svc.decideManager(manager(DEPOT_A), first.id, true);
      await ctx.svc.decideManager(manager(DEPOT_A), second.id, true);
      await ctx.svc.decideHr(hr, first.id, true);
      expect(ctx.repo.balances[0]!.usedDays).toBe(5);

      await expect(ctx.svc.decideHr(hr, second.id, true)).rejects.toBeInstanceOf(ConflictException);

      // The 5 days the second approval had claimed went back, and it wrote nothing.
      expect(ctx.repo.balances[0]!.usedDays).toBe(5);
      expect(ctx.repo.rows.find((r) => r.id === second.id)!.status).toBe('PENDING_HR');
      expect(ctx.attendanceWrites).toHaveLength(5);
    });

    it('a decision that claimed no quota gives none back when it loses', async () => {
      const ctx = make();
      const req = await ctx.svc.submit(staff, APPLY);
      // The manager stage claims nothing: only the final approval charges days.
      jest.spyOn(ctx.repo, 'decide').mockResolvedValueOnce(null);
      const release = jest.spyOn(ctx.repo, 'releaseUsedDays');

      await expect(ctx.svc.decideManager(manager(DEPOT_A), req.id, true)).rejects.toThrow(
        /diputuskan orang lain/,
      );
      expect(release).not.toHaveBeenCalled();
    });
  });

  describe('a month whose slip is already approved or paid', () => {
    it.each([
      ['PAID', 'dibayar'],
      ['APPROVED', 'disetujui'],
    ] as const)('refuses approving leave into a %s slip, and changes nothing', async (status, said) => {
      const ctx = make({ slips: { '2026-07': status } });
      const req = await ctx.svc.submit(staff, APPLY);
      await ctx.svc.decideManager(manager(DEPOT_A), req.id, true);

      await expect(ctx.svc.decideHr(hr, req.id, true)).rejects.toThrow(
        `Slip 2026-07 sudah ${said} - batalkan persetujuannya dulu sebelum menyetujui cuti`,
      );
      expect(ctx.repo.rows[0]!.status).toBe('PENDING_HR');
      expect(ctx.repo.balances[0]!.usedDays).toBe(0);
      expect(ctx.attendanceWrites).toEqual([]);
    });

    it('lets a DRAFT slip through, and a closed month the leave does not touch', async () => {
      const ctx = make({ slips: { '2026-07': 'DRAFT', '2026-06': 'PAID' } });
      const approved = await approvedRequest(ctx);
      expect(approved.status).toBe('APPROVED');
      expect(ctx.attendanceWrites).toHaveLength(5);
    });

    it('looks at every month the leave touches', async () => {
      const crossing = { ...APPLY, startDate: '2026-06-30', endDate: '2026-07-01' };
      const closedJune = make({ slips: { '2026-06': 'PAID' } });
      const june = await closedJune.svc.submit(staff, crossing);
      await closedJune.svc.decideManager(manager(DEPOT_A), june.id, true);
      await expect(closedJune.svc.decideHr(hr, june.id, true)).rejects.toThrow(/Slip 2026-06 sudah dibayar/);

      const closedJuly = make({ slips: { '2026-07': 'APPROVED' } });
      const july = await closedJuly.svc.submit(staff, crossing);
      await closedJuly.svc.decideManager(manager(DEPOT_A), july.id, true);
      await expect(closedJuly.svc.decideHr(hr, july.id, true)).rejects.toThrow(/Slip 2026-07 sudah disetujui/);
    });

    it('refuses revoking leave into a closed month, and revokes once the slip is a DRAFT again', async () => {
      const day = (offset: number): string =>
        new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      const ahead = { ...APPLY, startDate: day(20), endDate: day(24) };
      const ctx = make({ slips: {} });
      const req = await approvedRequest(ctx, ahead);
      const used = ctx.repo.balances[0]!.usedDays;
      // Whichever months those days fall in (the range may cross a month end).
      const months = [ahead.startDate.slice(0, 7), ahead.endDate.slice(0, 7)];
      for (const month of months) ctx.slips[month] = 'PAID';

      await expect(ctx.svc.revoke(hr, req.id, 'alasan jelas')).rejects.toThrow(
        /Slip \d{4}-\d{2} sudah dibayar - batalkan persetujuannya dulu sebelum mencabut cuti/,
      );
      expect(ctx.repo.rows[0]!.status).toBe('APPROVED');
      expect(ctx.repo.balances[0]!.usedDays).toBe(used);
      expect(ctx.deletedLeaveDays).toEqual([]);

      for (const month of months) ctx.slips[month] = 'DRAFT';
      await expect(ctx.svc.revoke(hr, req.id, 'alasan jelas')).resolves.toMatchObject({
        status: 'CANCELLED',
      });
    });
  });

  describe('the approval writes its attendance in one go', () => {
    it('hands every day to the approval itself, in one batch', async () => {
      const ctx = make();
      await approvedRequest(ctx);
      expect(ctx.batches).toHaveLength(1);
      expect(ctx.batches[0]).toHaveLength(5);
    });

    it('puts the trail line of a changed day in the same batch as its write', async () => {
      const ctx = make();
      ctx.existingAttendance.set('2026-07-07', { id: 'att-absent', status: 'ABSENT', checkInAt: null });
      await approvedRequest(ctx);

      const entries = ctx.batches[0]!;
      const changed = entries.find((e) => e.write.workDate.toISOString().startsWith('2026-07-07'));
      expect(changed?.trail).toMatchObject({
        attendanceId: 'att-absent',
        before: { status: 'ABSENT' },
        after: { status: 'LEAVE' },
        approvedBy: null,
      });
      // A day with no row yet has nothing to trail.
      expect(entries.filter((e) => e.trail)).toHaveLength(1);
    });
  });
});
