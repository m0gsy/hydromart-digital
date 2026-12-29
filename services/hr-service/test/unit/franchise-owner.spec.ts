import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthenticatedUser, DepotScopeGuard, Role, RolesGuard } from '@hydromart/platform';

import { Employee } from '../../prisma/generated/client';
import { BonusRuleService } from '../../src/application/services/bonus-rule.service';
import { DepartmentService } from '../../src/application/services/department.service';
import { EmployeeService } from '../../src/application/services/employee.service';
import { HolidayService } from '../../src/application/services/holiday.service';
import { PayrollService } from '../../src/application/services/payroll.service';
import { ShiftService } from '../../src/application/services/shift.service';
import { BonusController, DeductionController } from '../../src/modules/adjustment.controller';
import { AnnouncementController } from '../../src/modules/announcement.controller';
import { AssetController } from '../../src/modules/asset.controller';
import { AttendanceController } from '../../src/modules/attendance.controller';
import { AuditController } from '../../src/modules/audit.controller';
import { HolidayController, ShiftController, ShiftRotationController } from '../../src/modules/calendar.controller';
import { DepartmentController } from '../../src/modules/department.controller';
import { DepotAssignmentController } from '../../src/modules/depot-assignment.controller';
import { DocumentController } from '../../src/modules/document.controller';
import { EmployeesController } from '../../src/modules/employees.controller';
import { FaceController } from '../../src/modules/face.controller';
import { LeaveController } from '../../src/modules/leave.controller';
import { PerformanceController } from '../../src/modules/performance.controller';
import { BonusRuleController, LoanController } from '../../src/modules/rules.controller';
import { SettingsController } from '../../src/modules/settings.controller';
import { SopController } from '../../src/modules/sop.controller';
import { fakeIdentity } from './support/identity';

/*
 * Owner decision 2026-12-29: a franchise owner runs the people of their own depot, with no HR and no
 * head office above them. The doors are tried through the guards the service installs; what each one
 * may touch is tried on the services, at a depot they own and at one they do not.
 */
const OWN = '00000000-0000-4000-8000-00000000000a';
const OTHER = '00000000-0000-4000-8000-00000000000b';

const as = (role: Role, depotIds?: string[]): AuthenticatedUser =>
  ({ sub: `${role}-1`, role, phone: null, depotId: null, depotIds }) as unknown as AuthenticatedUser;
const owner = as(Role.FRANCHISE_OWNER, [OWN]);
const hr = as(Role.HR);

async function enter(controller: { prototype: object }, method: string, user: AuthenticatedUser, body: object = {}) {
  const handler = (controller.prototype as Record<string, unknown>)[method];
  if (typeof handler !== 'function') throw new Error(`no ${method}`);
  const context = {
    getHandler: () => handler,
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => ({ params: {}, query: {}, body, user }) }),
  } as unknown as ExecutionContext;
  const reflector = new Reflector();
  return (
    new RolesGuard(reflector).canActivate(context) && (await new DepotScopeGuard(reflector).canActivate(context))
  );
}

const OPENED = [
  [EmployeesController, ['create', 'update', 'createAccount', 'import']],
  [DocumentController, ['upload']],
  [FaceController, ['enroll', 'withdraw']],
  [AttendanceController, ['import', 'createManual', 'adjustments', 'adjust', 'decide']],
  [HolidayController, ['create', 'remove']],
  [ShiftController, ['create', 'update', 'remove']],
  [ShiftRotationController, ['create', 'update', 'assign', 'importAssignments']],
  [DepartmentController, ['create', 'update', 'remove']],
  [BonusController, ['create', 'remove']],
  [DeductionController, ['create', 'import', 'remove']],
  [BonusRuleController, ['create', 'update']],
  [LoanController, ['create', 'import', 'deactivate']],
  [AssetController, ['create', 'import', 'update', 'move']],
  [LeaveController, ['importBalances', 'onBehalf', 'revoke', 'hr']],
  [PerformanceController, ['upsert', 'generate']],
  [SopController, ['list', 'unread', 'getById']],
] as const;
const routes = OPENED.flatMap(([c, methods]) => methods.map((m) => [c.name, m, c] as const));

describe('the HR doors', () => {
  it.each(routes)('%s.%s opens for the owner, stays open for HR, and stays shut for the depot', async (_n, method, c) => {
    await expect(enter(c, method, owner)).resolves.toBe(true);
    await expect(enter(c, method, hr)).resolves.toBe(true);
    for (const role of [Role.CUSTOMER, Role.STAFF_DEPOT, Role.KEPALA_DEPOT, Role.MANAGER, Role.FINANCE]) {
      await expect(enter(c, method, as(role, [OWN]))).rejects.toThrow(ForbiddenException);
    }
  });

  it('refuses a body that names another depot before the service is reached', async () => {
    for (const c of [EmployeesController, HolidayController, ShiftController, DepartmentController, AssetController]) {
      await expect(enter(c, 'create', owner, { depotId: OTHER })).rejects.toThrow(ForbiddenException);
      await expect(enter(c, 'create', owner, { depotId: OWN })).resolves.toBe(true);
    }
  });

  it.each([
    [SettingsController, 'put'],
    [AuditController, 'list'],
    [AnnouncementController, 'create'],
    [DepotAssignmentController, 'plan'],
    [DepotAssignmentController, 'approve'],
    [SopController, 'create'],
    [SopController, 'addVersion'],
    [SopController, 'upload'],
  ] as const)('keeps %p %s, which reaches past one depot, with head office', async (c, method) => {
    await expect(enter(c, method, owner)).rejects.toThrow(ForbiddenException);
  });
});

describe('a row that belongs to a depot, or to every depot', () => {
  const rows: Record<string, { id: string; depotId: string | null }> = {
    own: { id: 'own', depotId: OWN },
    other: { id: 'other', depotId: OTHER },
    everywhere: { id: 'everywhere', depotId: null },
  };
  const repo = {
    create: jest.fn(async (d: object) => d),
    update: jest.fn(async (_id: string, d: object) => d),
    delete: jest.fn(async () => undefined),
    remove: jest.fn(async () => undefined),
    findById: jest.fn(async (id: string) => rows[id] ?? null),
    findRotationById: jest.fn(async (id: string) => (rows[id] ? { ...rows[id], pattern: {} } : null)),
    createRotation: jest.fn(async (d: object) => d),
    updateRotation: jest.fn(async (_id: string, d: object) => d),
    countReferences: jest.fn(async () => 0),
    countEmployees: jest.fn(async () => 0),
    assign: jest.fn(async (d: object) => d),
    list: jest.fn(async () => []),
  };
  const employees = { getById: jest.fn(async () => ({ id: 'e1', depotId: OWN, homeDepotId: OWN })) };
  const shift = new ShiftService(repo as never, employees as never);
  const holiday = new HolidayService(repo as never);
  const department = new DepartmentService(repo as never);
  const rule = new BonusRuleService(repo as never);
  const RULE = {
    bonusType: 'ATTENDANCE', name: 'Rajin', metric: 'PRESENT_DAYS', op: 'GTE', threshold: 26, rewardKind: 'FIXED', rewardValue: 100_000,
  };

  type Write = (user: AuthenticatedUser, depotId: string | undefined) => Promise<unknown>;
  const creates: [string, Write][] = [
    ['shift', (u, depotId) => shift.create(u, { name: 'Pagi', startTime: '08:00', endTime: '16:00', depotId } as never)],
    ['rotation', (u, depotId) => shift.createRotation(u, { name: 'Pola', pattern: {}, depotId } as never)],
    ['holiday', (u, depotId) => holiday.create(u, { date: '2027-01-01', name: 'Libur', depotId })],
    ['department', (u, depotId) => department.create(u, { code: 'GDG', name: 'Gudang', depotId } as never)],
    ['bonus rule', (u, depotId) => rule.create(u, { ...RULE, depotId } as never)],
  ];
  it.each(creates)('a %s: made for their own depot only, while HR still makes one for all', async (_what, create) => {
    await expect(create(owner, OWN)).resolves.toMatchObject({ depotId: OWN });
    await expect(create(owner, OTHER)).rejects.toThrow(ForbiddenException);
    await expect(create(owner, undefined)).rejects.toThrow(ForbiddenException);
    await expect(create(hr, undefined)).resolves.toMatchObject({ depotId: null });
  });

  const touches: [string, (u: AuthenticatedUser, id: string) => Promise<unknown>][] = [
    ['edits a shift', (u, id) => shift.update(u, id, { name: 'Sore' })],
    ['removes a shift', (u, id) => shift.remove(u, id)],
    ['edits a rotation', (u, id) => shift.updateRotation(u, id, { name: 'Pola' })],
    ['removes a holiday', (u, id) => holiday.remove(u, id)],
    ['edits a department', (u, id) => department.update(u, id, { name: 'Gudang' })],
    ['removes a department', (u, id) => department.remove(u, id)],
    ['edits a bonus rule', (u, id) => rule.update(u, id, { active: false })],
  ];
  it.each(touches)('%s of their own depot, not another’s and not everybody’s', async (_what, touch) => {
    await expect(touch(owner, 'own')).resolves.not.toThrow();
    await expect(touch(owner, 'other')).rejects.toThrow(ForbiddenException);
    await expect(touch(owner, 'everywhere')).rejects.toThrow(ForbiddenException);
    await expect(touch(hr, 'everywhere')).resolves.not.toThrow();
  });

  it('cannot turn their own shift or rotation into everybody’s', async () => {
    await expect(shift.update(owner, 'own', { depotId: null } as never)).rejects.toThrow(ForbiddenException);
    await expect(shift.updateRotation(owner, 'own', { depotId: null } as never)).rejects.toThrow(ForbiddenException);
  });

  it('rosters their people on their own shifts or the network’s, not another depot’s', async () => {
    const roster = (over: object) => shift.assign(owner, { employeeId: 'e1', effectiveFrom: '2027-01-01', ...over } as never);
    await expect(roster({ shiftId: 'other' })).rejects.toThrow(ForbiddenException);
    await expect(roster({ rotationId: 'other' })).rejects.toThrow(ForbiddenException);
    await expect(roster({ shiftId: 'own' })).resolves.toBeDefined();
    await expect(roster({ shiftId: 'everywhere' })).resolves.toBeDefined();
  });
});

describe('the people of the depot', () => {
  const person = (over: Partial<Employee> = {}): Employee =>
    ({
      id: 'e1', employeeCode: 'HR-0001', fullName: 'Budi', phone: '+628110000001', depotId: OWN, homeDepotId: OWN,
      role: 'STAFF_DEPOT', authSubjectId: 'acct-1', departmentId: null, status: 'ACTIVE', salaryType: 'DAILY',
      dailyRate: 100_000, monthlyRate: null, joinDate: new Date('2026-01-01T00:00:00.000Z'), contractEndDate: null,
      exitDate: null, ...over,
    }) as unknown as Employee;

  function make(rows: Employee[] = [person()]) {
    const repo = {
      count: async () => rows.length,
      create: jest.fn(async (data: object) => {
        const row = { id: `new-${rows.length}`, ...data } as unknown as Employee;
        rows.push(row);
        return row;
      }),
      update: jest.fn(async (id: string, data: object) => Object.assign(rows.find((r) => r.id === id)!, data)),
      findById: async (id: string) => rows.find((r) => r.id === id) ?? null,
      findByAuthSubjectId: async (sub: string) => rows.find((r) => r.authSubjectId === sub) ?? null,
      findByEmployeeCode: async (code: string) => rows.find((r) => r.employeeCode === code) ?? null,
      findByPhone: async (phone: string) => rows.find((r) => r.phone === phone) ?? null,
      findConflicting: async () => null,
    };
    const identity = fakeIdentity();
    const supervision = { setSuperior: jest.fn(async () => undefined) };
    return {
      repo,
      identity,
      supervision,
      service: new EmployeeService(repo as never, identity, undefined, supervision as never),
    };
  }
  const NEW = {
    fullName: 'Sari', phone: '081100000002', position: 'Kurir', role: 'STAFF_DEPOT', employmentStatus: 'PROBATION',
    joinDate: '2027-01-01', salaryType: 'DAILY', dailyRate: 100_000, depotId: OWN,
  } as const;

  it('adds somebody to their own depot, and says who asked for the login', async () => {
    const { service, identity } = make();
    await expect(service.create(owner, { ...NEW })).resolves.toMatchObject({ depotId: OWN, role: 'STAFF_DEPOT' });
    expect(identity.calls.at(-1)).toMatchObject({ role: 'STAFF_DEPOT', depotId: OWN, grantedBy: 'FRANCHISE_OWNER' });
  });

  it.each([
    ['at another depot', { depotId: OTHER }],
    ['at no depot', { depotId: undefined }],
    ['as a manager', { role: 'MANAGER' }],
    ['as an area supervisor', { role: 'ASSISTANT_SUPERVISOR' }],
    ['on a login named by its id', { authSubjectId: 'acct-9' }],
  ])('is refused somebody %s, before any login is made', async (_what, over) => {
    const { service, identity, repo } = make();
    await expect(service.create(owner, { ...NEW, ...over } as never)).rejects.toThrow(ForbiddenException);
    expect(identity.calls).toHaveLength(0);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('edits, promotes and lets go of their own staff', async () => {
    const { service, identity } = make();
    await service.update(owner, 'e1', { position: 'Kasir' });
    await service.update(owner, 'e1', { role: 'KEPALA_DEPOT' });
    expect(identity.roleCalls.at(-1)).toMatchObject({ customerId: 'acct-1', role: 'KEPALA_DEPOT', grantedBy: 'FRANCHISE_OWNER' });
    await service.update(owner, 'e1', { status: 'RESIGNED', exitDate: '2026-12-29' });
    expect(identity.activeCalls.at(-1)).toEqual({ customerId: 'acct-1', active: false });
  });

  it.each([
    ['somebody of another depot', { depotId: OTHER, homeDepotId: OTHER }, { position: 'Kasir' }],
    ['somebody lent in from another depot', { homeDepotId: OTHER }, { position: 'Kasir' }],
    ['somebody of no depot', { depotId: null, homeDepotId: null }, { position: 'Kasir' }],
    ['a manager placed at their depot', { role: 'MANAGER' }, { position: 'Kasir' }],
    ['their own staff into a manager', {}, { role: 'MANAGER' }],
    ['their own staff into another depot', {}, { depotId: OTHER }],
    ['the login their own staff is linked to', {}, { authSubjectId: 'acct-9' }],
  ])('may not change %s', async (_what, row, input) => {
    const { service, repo, identity } = make([person(row as Partial<Employee>)]);
    await expect(service.update(owner, 'e1', input as never)).rejects.toThrow(ForbiddenException);
    expect(repo.update).not.toHaveBeenCalled();
    expect(identity.roleCalls).toHaveLength(0);
  });

  it('makes a login for their own staff, not for a manager placed there', async () => {
    const mine = make([person({ authSubjectId: null })]);
    await mine.service.createAccountFor(owner, 'e1');
    expect(mine.identity.calls.at(-1)).toMatchObject({ grantedBy: 'FRANCHISE_OWNER' });
    const boss = make([person({ authSubjectId: null, role: 'MANAGER' as never })]);
    await expect(boss.service.createAccountFor(owner, 'e1')).rejects.toThrow(ForbiddenException);
    expect(boss.identity.calls).toHaveLength(0);
  });

  it('imports row by row: a row of another depot fails alone, and no login is made for it', async () => {
    const { service, identity } = make();
    const summary = await service.importMany(owner, [
      { ...NEW },
      { ...NEW, phone: '081100000003', depotId: OTHER },
      { ...NEW, phone: '081100000004', role: 'KEPALA_DEPOT' },
    ] as never);
    expect(summary.results.map((r) => r.status)).toEqual(['created', 'failed', 'created']);
    expect(identity.calls).toHaveLength(2);
    expect(identity.calls.every((c) => (c as { grantedBy?: string }).grantedBy === 'FRANCHISE_OWNER')).toBe(true);
  });

  it('an update-import may not reach another depot’s record by its code', async () => {
    const { service, repo, identity } = make([
      person({ authSubjectId: null, depotId: OTHER, homeDepotId: OTHER } as Partial<Employee>),
    ]);
    const summary = await service.importMany(owner, [{ ...NEW, employeeCode: 'HR-0001' }] as never, 'UPSERT');
    expect(summary.results[0]).toMatchObject({ status: 'failed' });
    expect(repo.update).not.toHaveBeenCalled();
    expect(identity.calls).toHaveLength(0);
  });

  it('names a supervisor of their own depots in an import; anybody else’s code reads as unknown', async () => {
    const { service, supervision } = make([
      person(),
      person({ id: 'e2', employeeCode: 'HR-0002', depotId: OTHER, homeDepotId: OTHER, authSubjectId: 'acct-2' } as Partial<Employee>),
    ]);
    const rows = [
      { ...NEW, supervisorCode: 'HR-0001' },
      { ...NEW, phone: '081100000003', supervisorCode: 'HR-0002' },
    ];
    const summary = await service.importMany(owner, rows as never);
    expect(summary.results.map((r) => r.status)).toEqual(['created', 'created']);
    expect(supervision.setSuperior).toHaveBeenCalledTimes(1);
    expect(summary.results[1]!.message).toMatch(/HR-0002/);
  });
});

describe('signing a payslip the owner generated', () => {
  const at = new Date('2027-01-02T03:00:00.000Z');
  const build = (home: string) => {
    const approveUnderLock = jest.fn(async (id: string) => ({ id, status: 'APPROVED' }));
    const employee = { id: 'e1', depotId: home, homeDepotId: home };
    const repo = {
      findById: async () => ({
        id: 'p1', employeeId: 'e1', periodMonth: '2026-12', status: 'DRAFT', updatedAt: at, createdBy: owner.sub, items: [],
      }),
      approveUnderLock,
    };
    const none = {} as never;
    // The real depot check, on the one employee there is.
    const real = new EmployeeService({ findById: async () => employee, findByAuthSubjectId: async () => null } as never, fakeIdentity());
    return new PayrollService(repo as never, none, none, none, real, { depotAssignmentEnabled: false } as never);
  };

  it('needs nobody else at their own depot, and is refused at another', async () => {
    await expect(build(OWN).approve(owner, 'p1', at.toISOString())).resolves.toMatchObject({ status: 'APPROVED' });
    await expect(build(OTHER).approve(owner, 'p1', at.toISOString())).rejects.toThrow(ForbiddenException);
  });

  it('still needs a second person everywhere else', async () => {
    const maker = { ...hr, sub: owner.sub } as AuthenticatedUser;
    await expect(build(OWN).approve(maker, 'p1', at.toISOString())).rejects.toThrow(/persetujuan harus dari orang lain/);
  });
});
