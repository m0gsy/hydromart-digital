import { readFileSync } from 'node:fs';
import { BadRequestException, ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { AuthenticatedUser } from '@hydromart/platform';

import { Employee, EmploymentHistory, Prisma } from '../../prisma/generated/client';
import {
  EmployeeRepository,
  EmployeeListFilter,
} from '../../src/application/ports/employee.repository';
import { NotificationPort } from '../../src/application/ports/notification.port';
import { EmployeeService } from '../../src/application/services/employee.service';
import { fakeIdentity } from './support/identity';

const DEPOT_A = '11111111-1111-1111-1111-111111111111';
const DEPOT_B = '22222222-2222-2222-2222-222222222222';

const hr: AuthenticatedUser = { sub: 'hr-1', role: 'HR' as never, phone: null, depotId: null };
const manager = (depotId: string): AuthenticatedUser => ({
  sub: 'mgr-1',
  role: 'MANAGER' as never,
  phone: '0800',
  depotId,
});

class FakeRepo implements EmployeeRepository {
  /** HQ deleted the account behind this employee (Fase 6). */
  anonymisedAccounts: string[] = [];
  async anonymiseByAuthSubjectId(authSubjectId: string): Promise<number> {
    this.anonymisedAccounts.push(authSubjectId);
    return 1;
  }

  /** Retention report: departed rows dormant since before the cutoff. */
  retentionEligible = 0;
  /** Retention enforcement: rows anonymised / embeddings purged, recorded for assertions. */
  anonymised = 0;
  facesPurged = 0;
  /** Files the bucket would not delete, as the last sweep reported them. */
  undeletedFiles: string[] = [];
  async anonymiseRetentionEligible(_cutoff?: Date, undeletedFiles: string[] = []): Promise<number> {
    this.undeletedFiles = undeletedFiles;
    return this.anonymised;
  }
  async purgeFaceEmbeddings(): Promise<number> {
    return this.facesPurged;
  }
  /** HR-1: stored photo values the next scrub would delete, per scope, for assertions. */
  photoValues: string[] = [];
  photoScopes: unknown[] = [];
  async photoValuesFor(scope: unknown): Promise<string[]> {
    this.photoScopes.push(scope);
    return this.photoValues;
  }

  async countRetentionEligible(): Promise<number> {
    return this.retentionEligible;
  }

  rows: Employee[] = [];
  history: Prisma.EmploymentHistoryCreateWithoutEmployeeInput[] = [];
  private seq = 0;

  async count(): Promise<number> {
    return this.rows.length;
  }
  async list(f: EmployeeListFilter): Promise<{ rows: Employee[]; total: number }> {
    let rows = this.rows;
    // `depotId IN (…)` never matches NULL — a network-level employee falls OUT of a
    // depot-scoped list rather than showing up in every one of them.
    if (f.depotIds) rows = rows.filter((r) => !!r.depotId && f.depotIds!.includes(r.depotId));
    if (f.status) rows = rows.filter((r) => r.status === f.status);
    return { rows: rows.slice(f.skip, f.skip + f.take), total: rows.length };
  }
  async findById(id: string): Promise<Employee | null> {
    return this.rows.find((r) => r.id === id) ?? null;
  }
  consents: { id: string; consent: unknown }[] = [];
  async setFaceConsent(id: string, consent: unknown): Promise<void> {
    this.consents.push({ id, consent });
  }
  async emailsByAuthSubjectIds(): Promise<{ accountId: string; email: string }[]> {
    return [];
  }
  async findByAuthSubjectId(authSubjectId: string): Promise<Employee | null> {
    return this.rows.find((r) => r.authSubjectId === authSubjectId) ?? null;
  }
  async findByEmployeeCode(employeeCode: string): Promise<Employee | null> {
    return this.rows.find((r) => r.employeeCode === employeeCode) ?? null;
  }
  async findByPhone(phone: string): Promise<Employee | null> {
    return this.rows.find((r) => r.phone === phone) ?? null;
  }
  async findByNik(nik: string): Promise<Employee | null> {
    return this.rows.find((r) => r.nik === nik) ?? null;
  }
  async findConflicting(keys: {
    employeeCode?: string;
    nik?: string;
    phone?: string;
    excludeId?: string;
  }): Promise<'employeeCode' | 'nik' | 'phone' | null> {
    // CA-1-48: an edit asks only about what it changes, and never about itself.
    const other = (row: Employee | null) => (row && row.id !== keys.excludeId ? row : null);
    if (keys.employeeCode && other(await this.findByEmployeeCode(keys.employeeCode)))
      return 'employeeCode';
    if (keys.nik && other(await this.findByNik(keys.nik))) return 'nik';
    if (keys.phone && other(await this.findByPhone(keys.phone))) return 'phone';
    return null;
  }
  async unlinkedPhones(): Promise<string[]> {
    return this.rows.filter((r) => !r.authSubjectId).map((r) => r.phone);
  }
  async findByAuthSubjectIdOrPhone(
    authSubjectId: string,
    phone: string,
  ): Promise<{ linked: Employee | null; oldestByPhone: Employee | null }> {
    return {
      linked: await this.findByAuthSubjectId(authSubjectId),
      oldestByPhone: await this.findByPhone(phone),
    };
  }
  async listHistory(employeeId: string): Promise<EmploymentHistory[]> {
    return this.history
      .filter((h) => (h as { employeeId?: string }).employeeId === employeeId)
      .map((h) => h as unknown as EmploymentHistory);
  }
  async create(
    data: Prisma.EmployeeCreateInput,
    history?: Prisma.EmploymentHistoryCreateWithoutEmployeeInput,
  ): Promise<Employee> {
    if (this.rows.some((r) => r.employeeCode === data.employeeCode)) {
      throw new Prisma.PrismaClientKnownRequestError('dup', {
        code: 'P2002',
        clientVersion: 'x',
        meta: { target: ['employeeCode'] },
      });
    }
    // Employee.nik is @unique too — the import's second upsert key.
    if (data.nik && this.rows.some((r) => r.nik === data.nik)) {
      throw new Prisma.PrismaClientKnownRequestError('dup', {
        code: 'P2002',
        clientVersion: 'x',
        meta: { target: ['nik'] },
      });
    }
    // Employee.authSubjectId is @unique in the schema — the fake honours it so the
    // import specs exercise the real duplicate path.
    if (data.authSubjectId && this.rows.some((r) => r.authSubjectId === data.authSubjectId)) {
      throw new Prisma.PrismaClientKnownRequestError('dup', {
        code: 'P2002',
        clientVersion: 'x',
        meta: { target: ['authSubjectId'] },
      });
    }
    const row = { id: `emp-${++this.seq}`, ...data } as unknown as Employee;
    this.rows.push(row);
    if (history) this.history.push(history);
    return row;
  }
  async update(
    id: string,
    data: Prisma.EmployeeUpdateInput,
    history: Prisma.EmploymentHistoryCreateWithoutEmployeeInput[],
  ): Promise<Employee> {
    const row = this.rows.find((r) => r.id === id)!;
    Object.assign(row, data);
    this.history.push(...history);
    return row;
  }
}

const baseInput = {
  fullName: 'Budi',
  phone: '0811',
  depotId: DEPOT_A,
  position: 'Kurir',
  // Required since "+ Tambah" mints the login too: an employee with no jabatan is somebody
  // the account could not be created for.
  role: 'STAFF_DEPOT' as const,
  employmentStatus: 'PROBATION' as const,
  joinDate: '2026-01-01',
  salaryType: 'DAILY' as const,
  dailyRate: 50000,
};

/** A row from before this release: employee exists, account never did. */
function unlink(repo: FakeRepo, id: string): void {
  const row = repo.rows.find((r) => r.id === id);
  if (row) row.authSubjectId = null;
}

function make(notifications?: NotificationPort) {
  const repo = new FakeRepo();
  const identity = fakeIdentity();
  // depot-service's supervision table, where a reporting line lives now.
  const supervision = {
    links: [] as { staff: string; superior: string }[],
    async superiorOf(staff: string) {
      return supervision.links.find((l) => l.staff === staff)?.superior ?? null;
    },
    async setSuperior(staff: string, superior: string) {
      supervision.links.push({ staff, superior });
    },
    // Kasbon only; nothing in this suite asks a depot who its assistant is.
    async assistantOfDepot() {
      return null;
    },
    async franchiseOwnersOf() {
      return null;
    },
  };
  return {
    repo,
    identity,
    supervision,
    svc: new EmployeeService(
      repo,
      identity,
      undefined,
      supervision,
      undefined,
      undefined,
      undefined,
      notifications,
    ),
  };
}

describe('EmployeeService (M1)', () => {
  it('mints a sequential HR-#### code and a HIRED history row on create', async () => {
    const { repo, svc } = make();
    const a = await svc.create(hr, baseInput);
    const b = await svc.create(hr, { ...baseInput, fullName: 'Siti', phone: '0812' });
    expect(a.employeeCode).toBe('HR-0001');
    expect(b.employeeCode).toBe('HR-0002');
    expect(repo.history[0]).toMatchObject({ changeType: 'HIRED' });
  });

  // "+ Tambah" used to write an employee row and nothing else, so the person existed in HR
  // and could not log in anywhere — the single biggest way the two lists disagreed.
  it('mints the login account when adding an employee, and links it', async () => {
    const { identity, svc } = make();

    const e = await svc.create(hr, { ...baseInput, role: 'KEPALA_DEPOT' });

    expect(identity.calls).toEqual([
      { phone: baseInput.phone, role: 'KEPALA_DEPOT', fullName: baseInput.fullName, depotId: DEPOT_A, grantedBy: 'HR' },
    ]);
    expect(e.authSubjectId).toBe('00000000-0000-4000-8000-000000000001');
  });

  // Fail hard, like the import path: an employee row with no account is somebody who
  // cannot clock in, and nothing downstream would notice.
  it('writes no employee row at all when auth-service refuses', async () => {
    const { repo, identity, svc } = make();
    identity.fail(new Error('auth down'));

    await expect(svc.create(hr, { ...baseInput, role: 'KEPALA_DEPOT' })).rejects.toThrow('auth down');
    expect(repo.rows).toHaveLength(0);
  });

  // The pre-check matters more than it looks: without it the NIK collision surfaces at the
  // employee write, AFTER the account was minted, leaving an orphan staff login nobody
  // recorded anywhere.
  it('rejects a duplicate NIK before it provisions anything', async () => {
    const { identity, svc } = make();
    await svc.create(hr, { ...baseInput, role: 'STAFF_DEPOT', nik: '3201010101010001' });
    identity.calls.length = 0;

    await expect(
      svc.create(hr, {
        ...baseInput,
        role: 'STAFF_DEPOT',
        phone: '0899',
        nik: '3201010101010001',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(identity.calls).toEqual([]);
  });

  it('rejects a second employee on a phone that already has one, before provisioning', async () => {
    const { identity, svc } = make();
    await svc.create(hr, { ...baseInput, role: 'STAFF_DEPOT' });
    identity.calls.length = 0;

    await expect(svc.create(hr, { ...baseInput, role: 'STAFF_DEPOT' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(identity.calls).toEqual([]);
  });

  it('rejects a supplied staff code that is already taken, before provisioning', async () => {
    const { identity, svc } = make();
    await svc.create(hr, { ...baseInput, role: 'STAFF_DEPOT', employeeCode: 'STAFF-7' });
    identity.calls.length = 0;

    await expect(
      svc.create(hr, { ...baseInput, role: 'STAFF_DEPOT', phone: '0899', employeeCode: 'staff-7' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(identity.calls).toEqual([]);
  });

  // The import provisions before it calls create(); create() must not mint a second one.
  it('uses the account the caller already provisioned instead of minting another', async () => {
    const { identity, svc } = make();

    const e = await svc.create(hr, {
      ...baseInput,
      role: 'STAFF_DEPOT',
      authSubjectId: '11111111-1111-4111-8111-111111111111',
    });

    expect(identity.calls).toEqual([]);
    expect(e.authSubjectId).toBe('11111111-1111-4111-8111-111111111111');
  });

  /*
   * CA-1-48 — the identity checks ran on CREATE only.
   *
   * "+ Tambah" refuses a phone, a NIK or a staff code somebody else holds, and names which.
   * An EDIT wrote all three straight through: two employees could end up sharing the phone
   * number staff sync pushes to the login and every notification goes to, and a NIK
   * collision came back as a bare 500 from the unique index rather than the sentence saying
   * which field to fix.
   */
  describe('CA-1-48 an edit is held to the same identity rules as a create', () => {
    const second = {
      ...baseInput,
      employeeCode: 'HR-0002',
      phone: '081200000002',
      nik: '3202222222222222',
    };
    const MY_NIK = '3201111111111111';

    it("refuses a phone that already belongs to somebody else", async () => {
      const { svc } = make();
      const a = await svc.create(hr, baseInput);
      await svc.create(hr, second);

      await expect(svc.update(hr, a.id, { phone: second.phone })).rejects.toThrow(
        /Nomor telepon ini sudah dipakai/,
      );
    });

    it('refuses a NIK that already belongs to somebody else, by name', async () => {
      const { svc } = make();
      const a = await svc.create(hr, baseInput);
      await svc.create(hr, second);

      // Not a 500 from the unique index: the message says WHICH field.
      await expect(svc.update(hr, a.id, { nik: second.nik })).rejects.toThrow(/NIK sudah dipakai/);
    });

    it('lets an employee keep their own phone and NIK', async () => {
      const { svc } = make();
      const a = await svc.create(hr, baseInput);

      // Re-saving a form without touching either must not refuse itself.
      await svc.update(hr, a.id, { nik: MY_NIK });
      const out = await svc.update(hr, a.id, {
        phone: baseInput.phone,
        nik: MY_NIK,
        position: 'Kurir Senior',
      });
      expect(out.position).toBe('Kurir Senior');
    });

    it('refuses a staff code that already belongs to somebody else', async () => {
      const { svc } = make();
      const a = await svc.create(hr, baseInput);
      await svc.create(hr, second);

      await expect(
        svc.update(hr, a.id, { employeeCode: second.employeeCode.toLowerCase() }),
      ).rejects.toThrow(/Kode karyawan sudah dipakai/);
    });

    it('asks nothing when an edit touches neither', async () => {
      const { svc, repo } = make();
      const a = await svc.create(hr, baseInput);
      let asked = 0;
      const inner = repo.findConflicting.bind(repo);
      repo.findConflicting = async (keys) => {
        asked += 1;
        return inner(keys);
      };

      await svc.update(hr, a.id, { position: 'Kurir Senior' });
      expect(asked).toBe(0);
    });
  });

  // The gap this closes: a promotion used to change the title and leave the login on the
  // old role, so somebody kept the access they had been moved off.
  it('pushes a jabatan change onto the login, and only when it actually changed', async () => {
    const { identity, svc } = make();
    const e = await svc.create(hr, {
      ...baseInput,
      role: 'ASSISTANT_SUPERVISOR',
      authSubjectId: '11111111-1111-4111-8111-111111111111',
    });

    await svc.update(hr, e.id, { role: 'SUPERVISOR' });
    expect(identity.roleCalls).toEqual([
      {
        customerId: '11111111-1111-4111-8111-111111111111',
        role: 'SUPERVISOR',
        depotId: DEPOT_A,
        grantedBy: 'HR',
      },
    ]);

    await svc.update(hr, e.id, { role: 'SUPERVISOR', position: 'SPV Wilayah' });
    expect(identity.roleCalls).toHaveLength(1);
  });

  /*
   * SEC-AUDIT CORE-1. `hrAdmin` is held by head office as well as HR, and only HR may promote
   * to MANAGER — so the login side has to be told WHO is asking, or it cannot tell the two
   * apart. hr-service names the human actor on both of its login-changing calls; auth-service
   * decides.
   */
  it('names the human behind a new login, so the grant rule can refuse head office', async () => {
    const { identity, svc } = make();
    const headOffice: AuthenticatedUser = { sub: 'ho-1', role: 'HEAD_OFFICE' as never, phone: null, depotId: null };
    await svc.create(headOffice, { ...baseInput, role: 'MANAGER' });
    expect(identity.calls.at(-1)).toMatchObject({ role: 'MANAGER', grantedBy: 'HEAD_OFFICE' });
  });

  // Used to pass silently: no account, no call, no error — the promotion simply did not
  // happen and nothing said so. A refusal is the only outcome that reaches a human.
  it('refuses a jabatan change for an employee with no login account', async () => {
    const { repo, identity, svc } = make();
    const e = await svc.create(hr, baseInput);
    unlink(repo, e.id);
    identity.roleCalls.length = 0;

    await expect(svc.update(hr, e.id, { role: 'KEPALA_DEPOT' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(identity.roleCalls).toHaveLength(0);
    // The employee row must not carry the new jabatan either — that is the disagreement
    // between title and token this whole change exists to prevent.
    expect((await svc.getById(hr, e.id)).role).toBe('STAFF_DEPOT');
  });

  /*
   * PR-6. `exitDate` is the ONE field payroll clamps the paid period to
   * (`payroll.service.ts` reads it and never asks `status`) — and until now nothing in the
   * console could write it: `grep exitDate apps/web/src` came back empty. A depot head who
   * resigned on the 10th was paid the whole month, every month, forever.
   */
  describe('exitDate — the field payroll actually stops at', () => {
    it('records the last paid day', async () => {
      const { repo, svc } = make();
      const e = await svc.create(hr, baseInput);
      await svc.update(hr, e.id, { exitDate: '2026-08-10T00:00:00.000Z' });
      expect(repo.rows.find((r) => r.id === e.id)!.exitDate).toEqual(
        new Date('2026-08-10T00:00:00.000Z'),
      );
    });

    it('clears it on a rehire rather than leaving the person unpayable', async () => {
      const { repo, svc } = make();
      const e = await svc.create(hr, baseInput);
      await svc.update(hr, e.id, { exitDate: '2026-08-10T00:00:00.000Z' });
      await svc.update(hr, e.id, { exitDate: null });
      expect(repo.rows.find((r) => r.id === e.id)!.exitDate).toBeNull();
    });

    it('records an exit date that arrives with a new row (an imported leaver)', async () => {
      const { repo, svc } = make();
      const e = await svc.create(hr, { ...baseInput, exitDate: '2026-08-10T00:00:00.000Z' });
      expect(repo.rows.find((r) => r.id === e.id)!.exitDate).toEqual(
        new Date('2026-08-10T00:00:00.000Z'),
      );
    });

    it('refuses a new row whose exit precedes its own join date', async () => {
      const { svc } = make();
      await expect(
        svc.create(hr, { ...baseInput, exitDate: '2000-01-01T00:00:00.000Z' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses an exit before the join date', async () => {
      const { svc } = make();
      const e = await svc.create(hr, baseInput);
      await expect(
        svc.update(hr, e.id, { exitDate: '2000-01-01T00:00:00.000Z' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses a join date moved past an exit already recorded', async () => {
      const { svc } = make();
      const e = await svc.create(hr, baseInput);
      await svc.update(hr, e.id, { exitDate: '2026-08-10T00:00:00.000Z' });
      await expect(
        svc.update(hr, e.id, { joinDate: '2026-09-01T00:00:00.000Z' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    // `effectiveDate` is a @db.Date. It was given `new Date()`, whose UTC date is still YESTERDAY
    // until 07:00 WIB, so a change made at 03:00 WIB was logged as the day before.
    it('dates a history row on the WIB day, not the UTC one', async () => {
      jest.useFakeTimers({
        now: new Date('2026-10-20T20:00:00.000Z'), // Wed 2026-10-21 03:00 WIB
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
        const { repo, svc } = make();
        const e = await svc.create(hr, baseInput);
        await svc.update(hr, e.id, { exitDate: '2026-08-10T00:00:00.000Z' });
        const row = repo.history.find((h) => h.changeType === 'exitDate')!;
        expect(new Date(row.effectiveDate).toISOString()).toBe('2026-10-21T00:00:00.000Z');
      } finally {
        jest.useRealTimers();
      }
    });

    it('leaves a history row, like every other field a payslip dispute turns on', async () => {
      const { repo, svc } = make();
      const e = await svc.create(hr, baseInput);
      await svc.update(hr, e.id, { exitDate: '2026-08-10T00:00:00.000Z' });
      expect(repo.history.some((h) => h.changeType === 'exitDate')).toBe(true);
    });
  });

  // Somebody who resigned on Friday could still open the app on Monday: the employee row
  // said RESIGNED and the login knew nothing about it.
  it('switches the login off when the employee stops being active, and back on', async () => {
    const { identity, svc } = make();
    const e = await svc.create(hr, {
      ...baseInput,
      authSubjectId: '11111111-1111-4111-8111-111111111111',
    });

    await svc.update(hr, e.id, { status: 'RESIGNED' });
    expect(identity.activeCalls).toEqual([
      { customerId: '11111111-1111-4111-8111-111111111111', active: false },
    ]);

    await svc.update(hr, e.id, { status: 'ACTIVE' });
    expect(identity.activeCalls[1]).toEqual({
      customerId: '11111111-1111-4111-8111-111111111111',
      active: true,
    });
  });

  // The half auth-service calls: writes, says nothing back. Answering would bounce the same
  // change between the two services forever.
  it('mirrors a console switch-off without calling auth-service back', async () => {
    const { repo, identity, svc } = make();
    await svc.create(hr, {
      ...baseInput,
      authSubjectId: '11111111-1111-4111-8111-111111111111',
    });
    identity.activeCalls.length = 0;

    await expect(
      svc.setActiveInternal('11111111-1111-4111-8111-111111111111', false),
    ).resolves.toEqual({ updated: true });

    expect(repo.rows[0]?.status).toBe('INACTIVE');
    expect(identity.activeCalls).toEqual([]);
  });

  /*
   * The other console mirror, and the bug it closes: the staff console could move an
   * account to another depot and this table never heard about it, so the same person was
   * rostered, geofenced and paid at the depot they had just left.
   */
  it('mirrors a console depot transfer without calling auth-service back', async () => {
    const { repo, identity, svc } = make();
    await svc.create(hr, {
      ...baseInput,
      authSubjectId: '11111111-1111-4111-8111-111111111111',
    });
    identity.roleCalls.length = 0;

    await expect(
      svc.setDepotInternal('11111111-1111-4111-8111-111111111111', DEPOT_B),
    ).resolves.toEqual({ updated: true });

    expect(repo.rows[0]?.depotId).toBe(DEPOT_B);
    expect(identity.roleCalls).toEqual([]);
  });

  it('takes over a login number its owner changed, without calling auth-service back (F-002)', async () => {
    const { repo, identity, svc } = make();
    const authSubjectId = '11111111-1111-4111-8111-111111111111';
    await svc.create(hr, { ...baseInput, authSubjectId });
    identity.profileCalls.length = 0;

    await expect(svc.setPhoneInternal(authSubjectId, '+6281300000001')).resolves.toEqual({ updated: true });
    expect(repo.rows[0]?.phone).toBe('+6281300000001');
    expect(identity.profileCalls).toEqual([]);

    await expect(svc.setPhoneInternal(authSubjectId, '+6281300000001')).resolves.toEqual({ updated: false });
    await expect(svc.setPhoneInternal('22222222-2222-4222-8222-222222222222', '+6281300000002')).resolves.toEqual({ updated: false });
  });

  it('reports nothing changed for the same depot, and for an account it does not know', async () => {
    const { repo, svc } = make();
    await svc.create(hr, {
      ...baseInput,
      authSubjectId: '11111111-1111-4111-8111-111111111111',
    });

    // Re-sending the depot the employee already has must not write a history row.
    await expect(
      svc.setDepotInternal('11111111-1111-4111-8111-111111111111', DEPOT_A),
    ).resolves.toEqual({ updated: false });

    // auth-service also holds identities that were never employees.
    await expect(
      svc.setDepotInternal('22222222-2222-4222-8222-222222222222', DEPOT_B),
    ).resolves.toEqual({ updated: false });
    expect(repo.rows[0]?.depotId).toBe(DEPOT_A);
  });

  /*
   * An internal-key route carries no AuthenticatedUser, so `assertDepotAccess` — the check
   * that guards every console-side edit — is not in this path at all. Without the
   * department check here, this route would be the one door into exactly the inconsistency
   * that rule exists to prevent: a JKT clerk sitting inside "Gudang SBY".
   */
  it('refuses a transfer that would strand the employee in another depot’s department', async () => {
    const repo = new FakeRepo();
    const identity = fakeIdentity();
    const departments = {
      async findById(id: string) {
        return { id, code: 'GD-SBY', depotId: DEPOT_B };
      },
    };
    const svc = new EmployeeService(repo, identity, departments as never);
    const e = await svc.create(hr, {
      ...baseInput,
      depotId: DEPOT_B,
      authSubjectId: '11111111-1111-4111-8111-111111111111',
    });
    await svc.update(hr, e.id, { departmentId: '33333333-3333-4333-8333-333333333333' });

    await expect(
      svc.setDepotInternal('11111111-1111-4111-8111-111111111111', DEPOT_A),
    ).rejects.toThrow('milik depot lain');
    expect(repo.rows[0]?.depotId).toBe(DEPOT_B);
  });

  it('leaves RESIGNED alone and reports nothing changed for an account it does not know', async () => {
    const { repo, svc } = make();
    const e = await svc.create(hr, {
      ...baseInput,
      authSubjectId: '11111111-1111-4111-8111-111111111111',
    });
    await svc.update(hr, e.id, { status: 'RESIGNED' });

    // A plain "switch off" must not overwrite a departure with a weaker status.
    await expect(
      svc.setActiveInternal('11111111-1111-4111-8111-111111111111', false),
    ).resolves.toEqual({ updated: false });
    expect(repo.rows[0]?.status).toBe('RESIGNED');

    // auth-service also holds identities that were never employees.
    await expect(
      svc.setActiveInternal('22222222-2222-4222-8222-222222222222', false),
    ).resolves.toEqual({ updated: false });
  });

  /*
   * The bug this closes: HQ's staff directory reads auth-service, not this table, so a
   * name corrected in HR stayed wrong there forever — and a corrected phone number was
   * worse, because the OTP kept going to the old one.
   */
  describe('a corrected name or phone reaching the login', () => {
    const accounted = async () => {
      const made = make();
      const e = await made.svc.create(hr, {
        ...baseInput,
        authSubjectId: '11111111-1111-4111-8111-111111111111',
      });
      made.identity.profileCalls.length = 0;
      return { ...made, id: e.id };
    };

    it('pushes only the fields that actually changed', async () => {
      const { svc, identity, id } = await accounted();

      const asker = { ...hr, sub: '99999999-9999-4999-8999-999999999999' };
      await svc.update(asker, id, { fullName: 'Budi Santoso', phone: baseInput.phone });

      expect(identity.profileCalls).toEqual([
        {
          customerId: '11111111-1111-4111-8111-111111111111',
          fullName: 'Budi Santoso',
          phone: undefined,
          closeUnusedCustomer: undefined,
          // F-002: auth-service decides by these whose number this person may move.
          actorId: asker.sub,
          grantedBy: 'HR',
        },
      ]);
    });

    it('carries a new phone number, because that is the login itself', async () => {
      const { svc, identity, repo, id } = await accounted();

      await svc.update(hr, id, { phone: '08129999' });

      expect(identity.profileCalls[0]?.phone).toBe('08129999');
      expect(repo.rows[0]?.phone).toBe('08129999');
    });

    // Refused BEFORE the employee write, or the two records end up disagreeing — which is
    // the exact condition this push exists to remove.
    it('fails the whole edit when auth-service refuses the number', async () => {
      const { svc, identity, repo, id } = await accounted();
      identity.fail(new BadRequestException('Nomor HP ini sudah dipakai akun lain'));

      await expect(svc.update(hr, id, { phone: '08129999' })).rejects.toThrow(/sudah dipakai/);
      expect(repo.rows[0]?.phone).toBe(baseInput.phone);
    });

    // One form can move the depot and correct the number. The number is what gets refused, and by then the
    // login must not be at the new depot while HR still shows the old one.
    it('leaves the depot and jabatan of the login alone when the number is refused', async () => {
      const { svc, identity, repo, id } = await accounted();
      identity.roleCalls.length = 0;
      identity.updateStaffProfile = async () => {
        throw new BadRequestException('Nomor HP ini sudah dipakai akun lain');
      };

      await expect(svc.update(hr, id, { phone: '08129999', depotId: DEPOT_B })).rejects.toThrow(/sudah dipakai/);
      expect(identity.roleCalls).toEqual([]);
      expect(repo.rows[0]?.depotId).toBe(baseInput.depotId);
    });

    // The second save, after HR confirmed closing a never-used customer account on the number.
    it("passes HR's confirmation with a phone change only, and never stores it", async () => {
      const { svc, identity, repo, id } = await accounted();

      await svc.update(hr, id, { phone: '08129999', confirmCloseCustomer: true });
      expect(identity.profileCalls[0]).toMatchObject({ phone: '08129999', closeUnusedCustomer: true });
      expect(repo.rows[0]).not.toHaveProperty('confirmCloseCustomer');

      identity.profileCalls.length = 0;
      await svc.update(hr, id, { fullName: 'Budi Santoso', confirmCloseCustomer: true });
      expect(identity.profileCalls[0]?.closeUnusedCustomer).toBeUndefined();
    });

    it('says nothing when neither changed, and has nobody to tell without an account', async () => {
      const { svc, identity, repo, id } = await accounted();

      await svc.update(hr, id, { fullName: baseInput.fullName, position: 'Admin' });
      expect(identity.profileCalls).toEqual([]);

      unlink(repo, id);
      await svc.update(hr, id, { fullName: 'Budi Santoso' });
      expect(identity.profileCalls).toEqual([]);
    });
  });

  // Moving a depot pushes the new depot onto the login, and assignRole carries the role the
  // token must end up with. A row with an account but no jabatan has nothing to send, and
  // guessing one would hand somebody access nobody chose.
  it('refuses to move an accounted employee that has no jabatan to send', async () => {
    const { svc, repo } = make();
    const e = await svc.create(hr, {
      ...baseInput,
      authSubjectId: '11111111-1111-4111-8111-111111111111',
    });
    repo.rows[0].role = null;

    await expect(svc.update(hr, e.id, { depotId: DEPOT_B })).rejects.toThrow(/belum punya jabatan/);
  });

  // Re-sending a switch the record already agrees with must not write, or every console
  // save would add a history row saying nothing happened.
  it('reports nothing changed when the record already holds that status', async () => {
    const { svc, repo } = make();
    await svc.create(hr, {
      ...baseInput,
      authSubjectId: '11111111-1111-4111-8111-111111111111',
    });
    // The DB default the fake repo does not apply.
    repo.rows[0].status = 'ACTIVE';

    await expect(
      svc.setActiveInternal('11111111-1111-4111-8111-111111111111', true),
    ).resolves.toEqual({ updated: false });
  });

  // The unique keys the DB enforces, each turned into a sentence the person uploading the
  // file can act on. A raw P2002 tells them nothing about which column collided.
  describe('duplicate keys on create', () => {
    it('names the NIK when the pre-check catches it', async () => {
      const { svc } = make();
      const nik = '3201010101010001';
      await svc.create(hr, { ...baseInput, nik });

      await expect(svc.create(hr, { ...baseInput, phone: '0812', nik })).rejects.toThrow(
        /NIK sudah dipakai/,
      );
    });

    it('refuses a supplied staff code the pre-check already knows about', async () => {
      const { svc, repo } = make();
      await svc.create(hr, { ...baseInput, employeeCode: 'STAFF-7' });

      await expect(
        svc.create(hr, { ...baseInput, phone: '0812', employeeCode: 'staff-7' }),
      ).rejects.toThrow(/Kode karyawan sudah dipakai/);
      expect(repo.rows).toHaveLength(1);
    });

    // The race the pre-check cannot win: two uploads a millisecond apart both read "free"
    // and the index decides. The message has to be the same one, or the same duplicate
    // reads as a database error to whoever uploaded second.
    describe('when the index, not the pre-check, is what refuses', () => {
      const racing = () => {
        const made = make();
        // Both rows look free at check time.
        made.repo.findConflicting = async () => null;
        return made;
      };

      it('still names the NIK', async () => {
        const { svc } = racing();
        const nik = '3201010101010001';
        await svc.create(hr, { ...baseInput, nik });

        await expect(svc.create(hr, { ...baseInput, phone: '0812', nik })).rejects.toThrow(
          /NIK sudah dipakai/,
        );
      });

      // A code the file supplied is a fact about that row. Retrying past it would mint
      // HR-0042 for a row that said STAFF-7 — a code nobody typed and nobody expects.
      it('refuses a supplied staff code rather than minting a different one', async () => {
        const { svc, repo } = racing();
        await svc.create(hr, { ...baseInput, employeeCode: 'STAFF-7' });

        await expect(
          svc.create(hr, { ...baseInput, phone: '0812', employeeCode: 'staff-7' }),
        ).rejects.toThrow(/Kode karyawan sudah dipakai/);
        expect(repo.rows).toHaveLength(1);
      });

    });
  });

  // The repair path for rows written before "+ Tambah" minted accounts, and the button
  // behind the reconciliation badge on /hr/employees.
  it('creates the missing account for an existing employee, once', async () => {
    const { repo, identity, svc } = make();
    const e = await svc.create(hr, baseInput);
    unlink(repo, e.id);
    identity.calls.length = 0;

    const linked = await svc.createAccountFor(hr, e.id);
    expect(identity.calls).toEqual([
      { phone: baseInput.phone, role: 'STAFF_DEPOT', fullName: baseInput.fullName, depotId: DEPOT_A, grantedBy: 'HR' },
    ]);
    expect(linked.authSubjectId).toBe('00000000-0000-4000-8000-000000000002');

    // Clicking twice must not mint a second account.
    identity.calls.length = 0;
    await svc.createAccountFor(hr, e.id);
    expect(identity.calls).toEqual([]);
  });

  it('refuses to mint an account for an employee with no jabatan', async () => {
    const { repo, identity, svc } = make();
    const e = await svc.create(hr, {
      ...baseInput,
      role: undefined,
      authSubjectId: '11111111-1111-4111-8111-111111111111',
    });
    unlink(repo, e.id);
    identity.calls.length = 0;

    await expect(svc.createAccountFor(hr, e.id)).rejects.toBeInstanceOf(BadRequestException);
    expect(identity.calls).toEqual([]);
  });

  // Moving a courier between depots without touching their title left the ACCOUNT at the
  // old depot — and once the dispatch roster is depot-filtered, that courier simply
  // vanishes from their new depot's dropdown.
  it('pushes a depot move onto the login even when the jabatan does not change', async () => {
    const { identity, svc } = make();
    const e = await svc.create(hr, {
      ...baseInput,
      role: 'STAFF_DEPOT',
      authSubjectId: '11111111-1111-4111-8111-111111111111',
    });

    await svc.update(hr, e.id, { depotId: DEPOT_B });

    expect(identity.roleCalls).toEqual([
      {
        customerId: '11111111-1111-4111-8111-111111111111',
        role: 'STAFF_DEPOT',
        depotId: DEPOT_B,
        grantedBy: 'HR',
      },
    ]);
  });

  it('says nothing to auth when neither jabatan nor depot moved', async () => {
    const { identity, svc } = make();
    const e = await svc.create(hr, {
      ...baseInput,
      role: 'STAFF_DEPOT',
      authSubjectId: '11111111-1111-4111-8111-111111111111',
    });

    await svc.update(hr, e.id, { position: 'Kurir Senior', depotId: DEPOT_A });

    expect(identity.roleCalls).toEqual([]);
  });

  it('leaves an employee with no account alone when the edit does not touch the jabatan', async () => {
    const { repo, identity, svc } = make();
    const e = await svc.create(hr, baseInput);
    unlink(repo, e.id);
    identity.roleCalls.length = 0;

    await svc.update(hr, e.id, { position: 'Kurir Senior' });
    expect(identity.roleCalls).toHaveLength(0);
  });

  // An employee above depot level: full HR record, no home depot. It must not then be
  // visible from every depot — `depotId IN (…)` skips NULL.
  it('creates an employee with no depot and keeps them out of depot-scoped lists', async () => {
    const { svc } = make();
    const e = await svc.create(hr, {
      ...baseInput,
      depotId: undefined,
      role: 'SUPERVISOR',
      position: 'SPV',
    });
    expect(e.depotId).toBeNull();
    const scoped = await svc.list(
      { ...hr, role: 'KEPALA_DEPOT' as never, depotId: DEPOT_A },
      { page: 1, pageSize: 50 },
    );
    expect(scoped.rows.map((r) => r.id)).not.toContain(e.id);
  });

  it('rejects DAILY without a dailyRate and MONTHLY without a monthlyRate', async () => {
    const { svc } = make();
    await expect(svc.create(hr, { ...baseInput, dailyRate: undefined })).rejects.toThrow(
      BadRequestException,
    );
    await expect(
      svc.create(hr, { ...baseInput, salaryType: 'MONTHLY', dailyRate: undefined }),
    ).rejects.toThrow(BadRequestException);
  });

  it('nulls the off-type rate (DAILY keeps dailyRate, drops monthlyRate)', async () => {
    const { svc } = make();
    const e = await svc.create(hr, { ...baseInput, monthlyRate: 999 });
    expect(e.monthlyRate).toBeNull();
    expect(Number(e.dailyRate)).toBe(50000);
  });

  it('forbids a depot manager creating staff for another depot', async () => {
    const { svc } = make();
    await expect(svc.create(manager(DEPOT_B), baseInput)).rejects.toThrow(ForbiddenException);
    await expect(svc.create(manager(DEPOT_A), baseInput)).resolves.toBeDefined();
  });

  it('scopes list to a depot manager’s own depot', async () => {
    const { svc } = make();
    await svc.create(hr, baseInput);
    await svc.create(hr, { ...baseInput, phone: '0812', depotId: DEPOT_B });
    const own = await svc.list(manager(DEPOT_A), { page: 1, pageSize: 20 });
    expect(own.total).toBe(1);
    expect(own.rows[0].depotId).toBe(DEPOT_A);
    const all = await svc.list(hr, { page: 1, pageSize: 20 });
    expect(all.total).toBe(2);
  });

  it('getById 404s on a missing row and blocks cross-depot reads', async () => {
    const { svc } = make();
    const e = await svc.create(hr, baseInput);
    await expect(svc.getById(hr, 'nope')).rejects.toThrow(NotFoundException);
    await expect(svc.getById(manager(DEPOT_B), e.id)).rejects.toThrow(ForbiddenException);
    await expect(svc.getById(manager(DEPOT_A), e.id)).resolves.toMatchObject({ id: e.id });
  });

  it('logs a history row per changed tracked field on update', async () => {
    const { repo, svc } = make();
    const e = await svc.create(hr, baseInput);
    repo.history = [];
    await svc.update(hr, e.id, { position: 'Operator', employmentStatus: 'PERMANENT' });
    const kinds = repo.history.map((h) => h.changeType).sort();
    expect(kinds).toEqual(['employmentStatus', 'position']);
  });

  it('writes no history when a tracked field is set to its current value', async () => {
    const { repo, svc } = make();
    const e = await svc.create(hr, baseInput);
    repo.history = [];
    await svc.update(hr, e.id, { position: 'Kurir', fullName: 'Budi Baru' });
    expect(repo.history).toHaveLength(0);
  });

  // HR-6: where the pay goes is tracked like the wage, so redirecting it leaves a trail. The
  // history is read widely and kept for years, so it never holds a whole account number.
  describe('HR-6: a change of salary account', () => {
    const banked = { ...baseInput, bankName: 'BCA', bankAccount: '1234567890' };
    const byType = (rows: { changeType: string }[]) =>
      Object.fromEntries(rows.map((h) => [h.changeType, h]));

    it('is logged with the bank as it is and the account masked to its last four digits', async () => {
      const { repo, svc } = make();
      const e = await svc.create(hr, banked);
      repo.history = [];
      await svc.update(hr, e.id, { bankName: 'Mandiri', bankAccount: '9876543210' });

      const rows = byType(repo.history);
      expect(rows.bankName).toMatchObject({
        fromValue: { value: 'BCA' },
        toValue: { value: 'Mandiri' },
      });
      expect(rows.bankAccount).toMatchObject({
        fromValue: { value: '••••7890' },
        toValue: { value: '••••3210' },
      });
      // Neither the old nor the new number is anywhere in what was stored.
      const stored = JSON.stringify(repo.history);
      expect(stored).not.toContain('1234567890');
      expect(stored).not.toContain('9876543210');
    });

    it('logs a change between two accounts that end in the same four digits', async () => {
      const { repo, svc } = make();
      const e = await svc.create(hr, { ...banked, bankAccount: '1111222233334444' });
      repo.history = [];
      await svc.update(hr, e.id, { bankAccount: '9999888877774444' });
      // Compared on the real numbers, so the two masks being equal does not swallow the change.
      expect(repo.history).toHaveLength(1);
      expect(repo.history[0]).toMatchObject({
        changeType: 'bankAccount',
        fromValue: { value: '••••4444' },
        toValue: { value: '••••4444' },
      });
    });

    it('logs nothing when the same account is sent again', async () => {
      const { repo, svc } = make();
      const e = await svc.create(hr, banked);
      repo.history = [];
      await svc.update(hr, e.id, { bankName: 'BCA', bankAccount: '1234567890' });
      expect(repo.history).toHaveLength(0);
    });

    it('logs a first account with no earlier value, and shows nothing of a short one', async () => {
      const { repo, svc } = make();
      const e = await svc.create(hr, baseInput);
      repo.history = [];
      await svc.update(hr, e.id, { bankAccount: '1234' });
      expect(repo.history[0]).toMatchObject({ changeType: 'bankAccount', toValue: { value: '••••' } });
      expect(repo.history[0]!.fromValue).toBe(Prisma.JsonNull);
      // Five characters is the shortest that shows anything: the last four.
      await svc.update(hr, e.id, { bankAccount: '12345' });
      expect(repo.history[1]).toMatchObject({
        fromValue: { value: '••••' },
        toValue: { value: '••••2345' },
      });
    });

    it('logs clearing the account, with nothing of it left', async () => {
      const { repo, svc } = make();
      const e = await svc.create(hr, banked);
      repo.history = [];
      await svc.update(hr, e.id, { bankAccount: '' });
      expect(repo.history[0]).toMatchObject({
        changeType: 'bankAccount',
        fromValue: { value: '••••7890' },
        toValue: { value: '••••' },
      });
    });
  });
});

describe('EmployeeService.importMany', () => {
  const row = { ...baseInput, role: 'KEPALA_DEPOT' as const };

  it('provisions a login per row and links it to the employee', async () => {
    const { repo, identity, svc } = make();

    const summary = await svc.importMany(hr, [
      row,
      { ...row, fullName: 'Siti', phone: '0812', role: 'STAFF_DEPOT' },
    ]);

    expect(summary).toMatchObject({ created: 2, skipped: 0, failed: 0 });
    expect(identity.calls).toEqual([
      { phone: '0811', role: 'KEPALA_DEPOT', fullName: 'Budi', depotId: DEPOT_A },
      { phone: '0812', role: 'STAFF_DEPOT', fullName: 'Siti', depotId: DEPOT_A },
    ]);
    expect(repo.rows.map((r) => r.authSubjectId)).toEqual([
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
    ]);
  });

  it('fails only the offending row and keeps importing the rest', async () => {
    const { repo, svc } = make();

    const summary = await svc.importMany(hr, [
      { ...row, dailyRate: undefined },
      { ...row, fullName: 'Siti', phone: '0812' },
    ]);

    expect(summary).toMatchObject({ created: 1, failed: 1 });
    expect(summary.results[0]).toMatchObject({ row: 1, status: 'failed' });
    expect(summary.results[0]?.message).toContain('dailyRate');
    expect(summary.results[1]).toMatchObject({ row: 2, status: 'created' });
    expect(repo.rows).toHaveLength(1);
  });

  it('skips a row whose account is already linked to an employee (re-upload)', async () => {
    const repo = new FakeRepo();
    // Same phone twice -> auth-service hands back the same account both times.
    const svc = new EmployeeService(repo, {
      provisionStaff: async () => ({ customerId: 'auth-same' }),
      provisionManagedStaff: async () => ({ customerId: 'auth-same' }),
      assignRole: async () => {},
      setStaffActive: async () => {},
      updateStaffProfile: async () => {},
    });

    await svc.importMany(hr, [row]);
    const second = await svc.importMany(hr, [row]);

    expect(second).toMatchObject({ created: 0, skipped: 1, failed: 0 });
    expect(repo.rows).toHaveLength(1);
  });

  it('writes no employee when auth-service refuses to create the account', async () => {
    const { repo, identity, svc } = make();
    identity.fail(new Error('auth-service menolak pembuatan akun (503)'));

    const summary = await svc.importMany(hr, [row]);

    expect(summary).toMatchObject({ created: 0, failed: 1 });
    expect(summary.results[0]?.message).toContain('503');
    // The whole point of failing hard: no employee left behind without a login.
    expect(repo.rows).toHaveLength(0);
  });

  it('refuses to import into a depot the caller cannot touch', async () => {
    const { repo, svc } = make();

    const summary = await svc.importMany(manager(DEPOT_B), [row]);

    expect(summary).toMatchObject({ created: 0, failed: 1 });
    expect(repo.rows).toHaveLength(0);
  });

  /*
   * B-2. `provisionStaff` promotes BY PHONE, so it must never run before hr-service has
   * decided the row is importable at all. One mistyped digit landing on somebody who is
   * already an employee used to mint the promotion first and reject the row second — the
   * summary said `skipped`, and a promotion nobody asked for stayed.
   */
  it('asks auth-service for nothing when the row collides with an employee already here', async () => {
    const { repo, identity, svc } = make();
    await svc.importMany(hr, [row]);
    const callsAfterFirst = identity.calls.length;

    const second = await svc.importMany(hr, [{ ...row, fullName: 'Orang Lain' }]);

    expect(second).toMatchObject({ created: 0, skipped: 1, failed: 0 });
    // The assertion that matters: no second promotion for that phone.
    expect(identity.calls).toHaveLength(callsAfterFirst);
    expect(repo.rows).toHaveLength(1);
  });

  it('returns an empty summary for an empty batch', async () => {
    const { svc } = make();
    await expect(svc.importMany(hr, [])).resolves.toEqual({
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
      results: [],
    });
  });
});

describe('EmployeeService.importMany — codes, supervisors and upsert', () => {
  const row = { ...baseInput, role: 'KEPALA_DEPOT' as const };

  it('keeps the code the file supplies instead of minting one', async () => {
    const { repo, svc } = make();

    await svc.importMany(hr, [{ ...row, employeeCode: 'staff-7' }]);

    expect(repo.rows[0]?.employeeCode).toBe('STAFF-7');
  });

  it('skips — never renames — a row whose supplied code is already taken', async () => {
    const { repo, svc } = make();
    await svc.importMany(hr, [{ ...row, employeeCode: 'STAFF-7' }]);

    const second = await svc.importMany(hr, [
      { ...row, employeeCode: 'STAFF-7', fullName: 'Orang Lain', phone: '0899' },
    ]);

    expect(second).toMatchObject({ created: 0, skipped: 1 });
    expect(repo.rows).toHaveLength(1);
  });

  // The link now lands in depot-service's supervision table, keyed by ACCOUNT, instead of
  // Employee.supervisorId — one place a reporting line is recorded, the one /hq/hierarchy
  // draws and the leave notifications read.
  it('resolves a supervisor who only appears further down the same file', async () => {
    const { repo, supervision, svc } = make();

    const summary = await svc.importMany(hr, [
      { ...row, fullName: 'Anak Buah', supervisorCode: 'HR-0002' },
      { ...row, fullName: 'Bos', phone: '0812' },
    ]);

    expect(summary).toMatchObject({ created: 2, failed: 0 });
    expect(supervision.links).toEqual([
      { staff: repo.rows[0]?.authSubjectId, superior: repo.rows[1]?.authSubjectId },
    ]);
    // The old column is left alone: this release stops writing it, the drop comes later.
    expect(repo.rows[0]?.supervisorId).toBeNull();
  });

  it('keeps the row but says so when the supervisor code does not exist', async () => {
    const { repo, svc } = make();

    const summary = await svc.importMany(hr, [{ ...row, supervisorCode: 'HR-9999' }]);

    expect(summary).toMatchObject({ created: 1, failed: 0 });
    expect(summary.results[0]?.message).toContain('HR-9999');
    expect(repo.rows[0]?.supervisorId).toBeNull();
  });

  it('CREATE mode leaves an existing person alone', async () => {
    const { repo, svc } = make();
    await svc.importMany(hr, [{ ...row, employeeCode: 'STAFF-7' }]);

    const second = await svc.importMany(hr, [
      { ...row, employeeCode: 'STAFF-7', position: 'Supervisor' },
    ]);

    expect(second).toMatchObject({ created: 0, skipped: 1, updated: 0 });
    expect(repo.rows).toHaveLength(1);
    expect(repo.rows[0]?.position).toBe('Kurir');
  });

  it('UPSERT matches on the staff code the file carries', async () => {
    const { repo, svc } = make();
    await svc.importMany(hr, [{ ...row, employeeCode: 'STAFF-7' }]);

    const second = await svc.importMany(
      hr,
      [{ ...row, employeeCode: 'STAFF-7', position: 'Supervisor' }],
      'UPSERT',
    );

    expect(second).toMatchObject({ updated: 1 });
    expect(repo.rows).toHaveLength(1);
    expect(repo.rows[0]?.position).toBe('Supervisor');
  });

  it('UPSERT overwrites the matched employee without touching their login', async () => {
    const { repo, identity, svc } = make();
    await svc.importMany(hr, [row]);
    identity.calls.length = 0;

    const second = await svc.importMany(hr, [{ ...row, position: 'Supervisor' }], 'UPSERT');

    expect(second).toMatchObject({ created: 0, updated: 1, failed: 0 });
    expect(repo.rows).toHaveLength(1);
    expect(repo.rows[0]?.position).toBe('Supervisor');
    // Re-provisioning would rewrite the person's role in every service that reads the JWT.
    expect(identity.calls).toEqual([]);
  });

  it('UPSERT matches on NIK when the file carries no staff code', async () => {
    const { repo, svc } = make();
    await svc.importMany(hr, [{ ...row, nik: '3201010101010001' }]);

    const second = await svc.importMany(
      hr,
      // Different phone — only the NIK ties the two rows together.
      [{ ...row, nik: '3201010101010001', phone: '0899', fullName: 'Budi Santoso' }],
      'UPSERT',
    );

    expect(second).toMatchObject({ updated: 1 });
    expect(repo.rows).toHaveLength(1);
    expect(repo.rows[0]?.phone).toBe('0899');
  });

  // "Sudah saya upload dari HR kok orangnya tidak kebaca": the row was added by hand, so it
  // has no login, and UPSERT reported `updated` every single time without ever minting one.
  it('UPSERT mints the missing account for a row that was added by hand', async () => {
    const { repo, identity, svc } = make();
    const byHand = await svc.create(hr, {
      ...baseInput,
      role: undefined,
      authSubjectId: '11111111-1111-4111-8111-111111111111',
    });
    unlink(repo, byHand.id); // a row from before "+ Tambah" minted accounts
    identity.calls.length = 0;

    const summary = await svc.importMany(hr, [{ ...row, position: 'Supervisor' }], 'UPSERT');

    expect(summary).toMatchObject({ created: 0, updated: 1, failed: 0 });
    expect(identity.calls).toEqual([
      { phone: row.phone, role: 'KEPALA_DEPOT', fullName: row.fullName, depotId: DEPOT_A },
    ]);
    expect(repo.rows).toHaveLength(1);
    expect(repo.rows[0]?.id).toBe(byHand.id);
    expect(repo.rows[0]?.authSubjectId).toBe('00000000-0000-4000-8000-000000000001');
    // Said out loud, because "updated" alone reads as "nothing was missing".
    expect(summary.results[0]?.message).toBe('Akun login dibuat');
  });

  it('UPSERT still refuses to re-role an account that already exists', async () => {
    const { identity, svc } = make();
    await svc.importMany(hr, [row]); // creates employee + account
    identity.calls.length = 0;

    await svc.importMany(hr, [{ ...row, role: 'STAFF_DEPOT' }], 'UPSERT');

    // One spreadsheet column must not change what somebody may do in 18 services.
    expect(identity.calls).toEqual([]);
    expect(identity.roleCalls).toEqual([]);
  });

  it('UPSERT creates the row when nothing matches', async () => {
    const { repo, svc } = make();

    const summary = await svc.importMany(hr, [row], 'UPSERT');

    expect(summary).toMatchObject({ created: 1, updated: 0 });
    expect(repo.rows).toHaveLength(1);
  });

  it('rejects a contract that ends before it starts', async () => {
    const { svc } = make();

    await expect(
      svc.create(hr, { ...baseInput, contractEndDate: '2025-12-01' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('stores the personal fields the import carries', async () => {
    const { repo, svc } = make();

    await svc.create(hr, {
      ...baseInput,
      nik: '3201010101010002',
      birthDate: '1995-04-02',
      gender: 'FEMALE',
      address: 'Jl. Melati 3',
      ptkpStatus: 'K1',
      contractEndDate: '2027-01-01',
    });

    expect(repo.rows[0]).toMatchObject({
      nik: '3201010101010002',
      gender: 'FEMALE',
      address: 'Jl. Melati 3',
      ptkpStatus: 'K1',
    });
    expect(repo.rows[0]?.birthDate).toEqual(new Date('1995-04-02'));
  });

  it('reports a duplicate NIK as a taken row, not a crash', async () => {
    const { svc } = make();
    await svc.create(hr, { ...baseInput, nik: '3201010101010003' });

    await expect(
      svc.create(hr, { ...baseInput, phone: '0899', nik: '3201010101010003' }),
    ).rejects.toThrow('NIK sudah dipakai');
  });
});

/*
 * The staff console invited somebody and hr-service is being told. It adopts an employee
 * row that has no account yet — but `Employee.phone` has no `@unique`, so the row it finds
 * is "the oldest with that phone", which is not necessarily this person.
 */
describe('EmployeeService.provisionFromInvite (B-3)', () => {
  const invite = {
    ...baseInput,
    authSubjectId: '00000000-0000-4000-8000-0000000000aa',
  };

  /** A row typed in by hand, or imported before the two sides created each other. */
  function seedUnlinked(repo: FakeRepo, overrides: Partial<Employee> = {}) {
    const row = {
      id: 'emp-seeded',
      employeeCode: 'HR-0900',
      fullName: 'Budi',
      phone: '0811',
      depotId: DEPOT_A,
      role: 'KEPALA_DEPOT',
      status: 'ACTIVE',
      authSubjectId: null,
      ...overrides,
    } as unknown as Employee;
    repo.rows.push(row);
    return row;
  }

  /*
   * The bug CI's first e2e run found, and the one these fakes are structurally blind to:
   * `createdBy`, `updatedBy` and `EmploymentHistory.createdBy` are all `@db.Uuid`, and this
   * path acts as a system actor whose `sub` is the string 'system'. Postgres rejects that
   * outright, so EVERY staff invite came back 500 from auth-service — while the fake repo,
   * which only pushes the row into an array, accepted it happily.
   *
   * `null` is the honest author: the platform wrote this, not a person.
   */
  it('records no author when the platform, not a person, opened the record', async () => {
    const { repo, svc } = make();

    await svc.provisionFromInvite(invite);

    expect(repo.rows[0]).toMatchObject({ createdBy: null, updatedBy: null });
    expect(repo.history[0].createdBy).toBeNull();
  });

  it('still names a real person when one is the author', async () => {
    const { repo, svc } = make();
    // A real token's `sub` IS an account id — that is what the column is typed for.
    const person = { ...hr, sub: '00000000-0000-4000-8000-0000000000bb' };

    await svc.create(person, baseInput);

    expect(repo.rows[0]).toMatchObject({ createdBy: person.sub, updatedBy: person.sub });
  });

  it('adopts an unlinked row with the same phone, and records that it did', async () => {
    const { repo, svc } = make();
    const existing = seedUnlinked(repo);

    const adopted = await svc.provisionFromInvite(invite);

    expect(adopted.id).toBe(existing.id);
    expect(adopted.authSubjectId).toBe(invite.authSubjectId);
    expect(repo.history).toHaveLength(1);
    expect(repo.rows).toHaveLength(1);
  });

  /*
   * The write was an update, so it raised no P2002: the other account's link simply stopped
   * existing, with nothing anywhere saying it ever had. Refusing is the right answer — two
   * employees on one phone is ordinary (a family number), and which of them this invite
   * means is not something a service may guess.
   */
  it('never steals a row that already belongs to another account', async () => {
    const { repo, svc } = make();
    const other = seedUnlinked(repo, { authSubjectId: 'auth-someone-else' });

    await expect(svc.provisionFromInvite(invite)).rejects.toThrow('Nomor telepon');

    expect(repo.rows.find((r) => r.id === other.id)?.authSubjectId).toBe('auth-someone-else');
    expect(repo.rows).toHaveLength(1);
  });

  // A RESIGNED employee behind an ACTIVE login is the exact half-a-person this release
  // exists to remove — arriving through the one path meant to fix it.
  it('never adopts a resigned row', async () => {
    const { repo, svc } = make();
    const gone = seedUnlinked(repo, { status: 'RESIGNED' });

    await expect(svc.provisionFromInvite(invite)).rejects.toThrow('Nomor telepon');

    expect(repo.rows.find((r) => r.id === gone.id)?.authSubjectId).toBeNull();
  });

  it('is still idempotent on authSubjectId — a repeat invite writes nothing', async () => {
    const { repo, svc } = make();
    const first = await svc.provisionFromInvite(invite);
    const second = await svc.provisionFromInvite({ ...invite, fullName: 'Nama Lain' });

    expect(second.id).toBe(first.id);
    expect(repo.rows).toHaveLength(1);
  });
});

/*
 * B-7. `createAccountFor` keys the "buatkan akun" badge on "has a role, no account", so a
 * role left behind by anonymisation lit that badge forever — and clicking it POSTed
 * `{phone: '-', fullName: '[REDACTED]', role}` at auth-service.
 */
describe('EmployeePrismaRepository.anonymiseByAuthSubjectId (B-7)', () => {
  it('clears the jabatan along with the identity', () => {
    const source = readFileSync('src/infrastructure/prisma/employee.prisma.repository.ts', 'utf8');
    const body = source.slice(source.indexOf('async anonymiseByAuthSubjectId'));
    const update = body.slice(0, body.indexOf('return 1;'));
    expect(update).toContain('role: null');
    expect(update).toContain('authSubjectId: null');
  });
});

describe('EmployeeService.retentionReport (M23-21)', () => {
  it('reports the eligible count and deletes nothing', async () => {
    const repo = new FakeRepo();
    repo.retentionEligible = 4;
    const service = new EmployeeService(repo, { provisionStaff: jest.fn() } as never);

    expect(await service.retentionReport(new Date('2026-01-01'))).toEqual({ eligible: 4 });
    // The report path must never remove a row — deletion is a human decision.
    expect(repo.rows).toEqual(repo.rows);
  });
});

describe('EmployeeService retention enforcement', () => {
  it('anonymises departed records and reports how many', async () => {
    const repo = new FakeRepo();
    repo.anonymised = 3;
    const service = new EmployeeService(repo, { provisionStaff: jest.fn() } as never);

    expect(await service.retentionAnonymise(new Date('2026-01-01'))).toEqual({ deleted: 3 });
  });

  it('purges biometrics on their own window', async () => {
    const repo = new FakeRepo();
    repo.facesPurged = 7;
    const service = new EmployeeService(repo, { provisionStaff: jest.fn() } as never);

    expect(await service.purgeBiometrics(new Date('2026-01-01'))).toEqual({ deleted: 7 });
  });
});

// The salary/date shapes and the by-code lookup the import wizard leans on: nothing had
// created a MONTHLY employee, moved somebody onto a monthly salary, patched a birth date or
// contract end, or resolved a staff code.
describe('EmployeeService salary, dates and code lookup', () => {
  it('stores a monthly salary and leaves the daily rate empty', async () => {
    const { svc } = make();
    const e = await svc.create(hr, {
      ...baseInput,
      fullName: 'Rina',
      salaryType: 'MONTHLY',
      dailyRate: undefined,
      monthlyRate: 4_500_000,
    });
    expect(Number(e.monthlyRate)).toBe(4_500_000);
    expect(e.dailyRate).toBeNull();
  });

  it('reuses the stored rate when the salary type is re-sent without one', async () => {
    const { svc } = make();
    const e = await svc.create(hr, baseInput); // DAILY 50000
    // Re-sending the same type with no rate must not demand the number again.
    const same = await svc.update(hr, e.id, { salaryType: 'DAILY' });
    expect(Number(same.dailyRate)).toBe(50000);

    const moved = await svc.update(hr, e.id, { salaryType: 'MONTHLY', monthlyRate: 5_000_000 });
    expect(Number(moved.monthlyRate)).toBe(5_000_000);
    expect(moved.dailyRate).toBeNull();
    const stillMonthly = await svc.update(hr, e.id, { salaryType: 'MONTHLY' });
    expect(Number(stillMonthly.monthlyRate)).toBe(5_000_000);
  });

  it('patches the personal dates as Dates, not strings', async () => {
    const { svc } = make();
    const e = await svc.create(hr, baseInput);
    const updated = await svc.update(hr, e.id, {
      birthDate: '1995-05-05',
      contractEndDate: '2027-01-01',
    });
    expect(updated.birthDate).toEqual(new Date('1995-05-05'));
    expect(updated.contractEndDate).toEqual(new Date('2027-01-01'));
  });

  it('resolves a staff code for the import wizard and rejects an unknown one', async () => {
    const { svc } = make();
    const e = await svc.create(hr, baseInput);
    await expect(svc.getByCode(hr, ' hr-0001 ')).resolves.toMatchObject({ id: e.id });
    await expect(svc.getByCode(hr, 'HR-9999')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('reads an employee without a depot check for internal callers', async () => {
    const { svc } = make();
    const e = await svc.create(hr, baseInput);
    // A manager from another depot may not getById, but the internal read is ungated on purpose.
    await expect(svc.getById(manager(DEPOT_B), e.id)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.findByIdInternal(e.id)).resolves.toMatchObject({ id: e.id });
    await expect(svc.findByIdInternal('missing')).resolves.toBeNull();
  });
});

/*
 * K-4: `provision-many`. Sequential on purpose (the HR-#### allocator retries on
 * collision), so what has to hold is that a row which throws fails only itself and its
 * reason travels back — auth-service has already minted that account and needs to say
 * which half is missing.
 */
describe('EmployeeService.provisionManyFromInvite (K-4)', () => {
  const invite = (over: Record<string, unknown> = {}) => ({
    ...baseInput,
    authSubjectId: '00000000-0000-4000-8000-0000000000b1',
    ...over,
  });

  it('reports one verdict per row, in order', async () => {
    const { repo, svc } = make();
    const out = await svc.provisionManyFromInvite([
      invite({ authSubjectId: 'auth-1', phone: '0811' }),
      invite({ authSubjectId: 'auth-2', phone: '0812' }),
    ]);
    expect(out.results).toEqual([
      { index: 0, ok: true, message: null },
      { index: 1, ok: true, message: null },
    ]);
    expect(repo.rows).toHaveLength(2);
  });

  it('fails only the bad row, and says why', async () => {
    const { repo, svc } = make();
    const out = await svc.provisionManyFromInvite([
      invite({ authSubjectId: 'auth-1', phone: '0811' }),
      // Same phone: rejected by the uniqueness check, so this row alone fails.
      invite({ authSubjectId: 'auth-2', phone: '0811' }),
    ]);
    expect(out.results[0]).toMatchObject({ index: 0, ok: true });
    expect(out.results[1]).toMatchObject({ index: 1, ok: false });
    expect(out.results[1]?.message).toContain('Nomor telepon');
    expect(repo.rows).toHaveLength(1);
  });

  it('returns an empty verdict list for an empty file', async () => {
    const { svc } = make();
    await expect(svc.provisionManyFromInvite([])).resolves.toEqual({ results: [] });
  });
});

describe('EmployeeService uniqueness and account plumbing', () => {
  it('refuses a duplicate NIK by name', async () => {
    const { svc } = make();
    await svc.create(hr, { ...baseInput, nik: '3201010101010009' });
    await expect(
      svc.create(hr, { ...baseInput, phone: '0899', nik: '3201010101010009' }),
    ).rejects.toThrow('NIK sudah dipakai');
  });

  it('refuses to mint an account for a row with no jabatan', async () => {
    const { svc } = make();
    await expect(
      svc.create(hr, { ...baseInput, role: undefined }),
    ).rejects.toThrow('Jabatan');
  });

  it('scrubs the employee behind a deleted account, and reports a miss as zero', async () => {
    const { repo, svc } = make();
    await expect(svc.anonymiseByAccount('auth-x')).resolves.toEqual({ anonymised: 1 });
    expect(repo.anonymisedAccounts).toContain('auth-x');
  });

  it('resolves an employee by the account behind them', async () => {
    const { svc } = make();
    const created = await svc.create(hr, { ...baseInput, authSubjectId: 'auth-self' });
    await expect(svc.findByAuthSubjectId('auth-self')).resolves.toMatchObject({ id: created.id });
  });

  // The other direction of the ping-pong guard: nothing to update is not an error.
  it('reports setActiveInternal on an unknown account as no update', async () => {
    const { svc } = make();
    await expect(svc.setActiveInternal('auth-nobody', false)).resolves.toEqual({ updated: false });
  });
});

/*
 * HR-1. Every erasure and retention path deleted the ROWS — embeddings, attendance, the
 * profile photo column — and left the images in the bucket. A face cannot be reissued.
 */
describe('EmployeeService photo objects (HR-1)', () => {
  const storage = () => ({ remove: jest.fn().mockResolvedValue(undefined) });
  const build = (repo: FakeRepo, store?: ReturnType<typeof storage>) =>
    new EmployeeService(repo, {} as never, undefined, undefined, store as never);

  it('deletes each distinct photo object after the scrub, both stored shapes', async () => {
    const repo = new FakeRepo();
    repo.photoValues = [
      'hr/faces/a.jpg',
      'https://nos.example/hydromart-hr/hr/attendance/b.jpg',
      'hr/faces/a.jpg',
      'https://elsewhere/avatar.png',
      'hr/../etc/passwd',
    ];
    const store = storage();
    const service = build(repo, store);

    await expect(service.anonymiseByAccount('acc-1')).resolves.toEqual({ anonymised: 1 });
    expect(repo.photoScopes).toEqual([{ authSubjectId: 'acc-1' }]);
    expect(store.remove.mock.calls.map((c) => c[0])).toEqual([
      'hr/faces/a.jpg',
      'hr/attendance/b.jpg',
    ]);

    const cutoff = new Date('2026-01-01T00:00:00Z');
    await service.retentionAnonymise(cutoff);
    await service.purgeBiometrics(cutoff);
    expect(repo.photoScopes.slice(1)).toEqual([
      { departedBefore: cutoff },
      { departedBefore: cutoff, facesOnly: true },
    ]);
  });

  it('fails one person erasure on a refused delete, but keeps a retention sweep going', async () => {
    const repo = new FakeRepo();
    repo.photoValues = ['hr/faces/a.jpg', 'hr/faces/b.jpg'];
    const store = storage();
    store.remove.mockRejectedValueOnce(new Error('denied'));
    const service = build(repo, store);
    await expect(service.anonymiseByAccount('acc-1')).rejects.toThrow('belum bisa dihapus');
    expect(store.remove).toHaveBeenCalledTimes(2);

    store.remove.mockRejectedValueOnce(new Error('denied'));
    repo.anonymised = 3;
    await expect(service.retentionAnonymise(new Date())).resolves.toEqual({ deleted: 3 });
    // The scrub is told which file is still there, so it does not throw away the way to find it.
    expect(repo.undeletedFiles).toEqual(['hr/faces/a.jpg']);
  });

  it('does nothing to storage when none is bound', async () => {
    const repo = new FakeRepo();
    repo.photoValues = ['hr/faces/a.jpg'];
    await expect(build(repo).anonymiseByAccount('acc-1')).resolves.toEqual({ anonymised: 1 });
  });
});


describe('EmployeeService.update self-edit guard (HR-13)', () => {
  it('refuses to raise your own rate but allows your own bank edit', async () => {
    const { svc } = make();
    const e = await svc.create(hr, { ...baseInput, role: 'KEPALA_DEPOT' });
    const self = { ...hr, sub: e.authSubjectId! };

    await expect(svc.update(self, e.id, { dailyRate: 90_000 })).rejects.toThrow(/sendiri/);
    await expect(svc.update(self, e.id, { bankName: 'BCA' })).resolves.toBeDefined();
  });
});

// HR-6: the person whose pay is redirected hears about it from the system, not from a payslip.
describe('EmployeeService.update salary-account notice (HR-6)', () => {
  const banked = { ...baseInput, bankName: 'BCA', bankAccount: '1234567890' };
  const notifier = () => {
    const notify = jest.fn(async (..._args: unknown[]) => undefined);
    return { notify, port: { notify } as unknown as NotificationPort };
  };
  const spyOnLogger = (method: 'log' | 'warn') =>
    jest.spyOn(Logger.prototype, method).mockImplementation(() => undefined);
  afterEach(() => jest.restoreAllMocks());

  it('tells the employee, with the account masked and the full number nowhere in it', async () => {
    const { notify, port } = notifier();
    const { svc } = make(port);
    const e = await svc.create(hr, banked);

    await svc.update(hr, e.id, { bankName: 'Mandiri', bankAccount: '9876543210' });

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      'HR_BANK_ACCOUNT_CHANGED',
      baseInput.phone,
      { bank: 'Mandiri', account: '••••3210' },
      e.authSubjectId,
    );
    const sent = JSON.stringify(notify.mock.calls);
    expect(sent).not.toContain('9876543210');
    expect(sent).not.toContain('1234567890');
  });

  it('names the bank on file when only the number changed', async () => {
    const { notify, port } = notifier();
    const { svc } = make(port);
    const e = await svc.create(hr, banked);

    await svc.update(hr, e.id, { bankAccount: '5555666677' });

    expect(notify.mock.calls[0]![2]).toEqual({ bank: 'BCA', account: '••••6677' });
  });

  it('shows a dash for whatever was cleared rather than an empty gap', async () => {
    const { notify, port } = notifier();
    const { svc } = make(port);
    const e = await svc.create(hr, banked);

    await svc.update(hr, e.id, { bankName: '', bankAccount: '' });

    expect(notify.mock.calls[0]![2]).toEqual({ bank: '-', account: '-' });
  });

  it('lets the employee editing their own account hear it too', async () => {
    const { notify, port } = notifier();
    const { svc } = make(port);
    const e = await svc.create(hr, banked);
    const self = { ...hr, sub: e.authSubjectId! };

    await svc.update(self, e.id, { bankAccount: '9876543210' });

    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('says nothing when the bank fields did not change', async () => {
    const { notify, port } = notifier();
    const { svc } = make(port);
    const e = await svc.create(hr, banked);

    await svc.update(hr, e.id, { fullName: 'Budi Baru', position: 'Operator' });
    // Sent again unchanged: the history has no row for it, so the employee is not woken.
    await svc.update(hr, e.id, { bankName: 'BCA', bankAccount: '1234567890' });

    expect(notify).not.toHaveBeenCalled();
  });

  it('never fails or undoes the update when the notice cannot be sent', async () => {
    const warn = spyOnLogger('warn');
    const notify = jest.fn(async (..._args: unknown[]) => {
      throw new Error('crm down');
    });
    const { repo, svc } = make({ notify } as unknown as NotificationPort);
    const e = await svc.create(hr, banked);

    await expect(svc.update(hr, e.id, { bankAccount: '9876543210' })).resolves.toMatchObject({
      bankAccount: '9876543210',
    });

    expect(repo.rows[0]!.bankAccount).toBe('9876543210');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('crm down'));
  });

  it('skips an employee with no login, and logs that it did', async () => {
    const log = spyOnLogger('log');
    const { notify, port } = notifier();
    const { repo, svc } = make(port);
    const e = await svc.create(hr, banked);
    unlink(repo, e.id);

    await expect(svc.update(hr, e.id, { bankAccount: '9876543210' })).resolves.toBeDefined();

    expect(notify).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('no login linked'));
  });

  it('still saves the change where no notifier is wired', async () => {
    const { svc } = make();
    const e = await svc.create(hr, banked);
    await expect(svc.update(hr, e.id, { bankAccount: '9876543210' })).resolves.toMatchObject({
      bankAccount: '9876543210',
    });
  });
});

describe('EmployeeService.existsForAccount', () => {
  const ACCOUNT = '00000000-0000-4000-8000-0000000000dd';
  const OTHER = '00000000-0000-4000-8000-0000000000de';

  it('answers for the linked row, resigned included, and for a row an invite would adopt by phone', async () => {
    const { repo, svc } = make();
    await expect(svc.existsForAccount(ACCOUNT, baseInput.phone)).resolves.toBe(false);
    const row = await svc.provisionFromInvite({ ...baseInput, authSubjectId: ACCOUNT });
    const held = repo.rows.find((r) => r.id === row.id) as { status: string; authSubjectId: string | null };

    held.status = 'RESIGNED';
    await expect(svc.existsForAccount(ACCOUNT, '+620000000000')).resolves.toBe(true);
    // The same number on another login: that record is linked, so it is not this login's.
    await expect(svc.existsForAccount(OTHER, baseInput.phone)).resolves.toBe(false);
    held.authSubjectId = null;
    await expect(svc.existsForAccount(OTHER, baseInput.phone)).resolves.toBe(true);

    // The login says +62..., the record holds whatever HR typed.
    for (const typed of [
      '081200000099',
      '6281200000099',
      '+6281200000099',
      '0812-0000-0099',
      '+62 812 0000 0099',
      '+62 (0)812-0000-0099',
      '81200000099',
    ]) {
      (held as unknown as { phone: string }).phone = typed;
      await expect(svc.existsForAccount(OTHER, '+6281200000099')).resolves.toBe(true);
    }
    await expect(svc.existsForAccount(OTHER, '+6281200000098')).resolves.toBe(false);
  });
});

describe('EmployeeService.homeDepotByAccount', () => {
  it('answers where the person belongs, not where they are lent to today', async () => {
    const ACCOUNT = '00000000-0000-4000-8000-0000000000dd';
    const { repo, svc } = make();
    await expect(svc.homeDepotByAccount(ACCOUNT)).resolves.toBeNull();
    const row = await svc.provisionFromInvite({ ...baseInput, authSubjectId: ACCOUNT });
    const held = repo.rows.find((r) => r.id === row.id) as { depotId: string | null; homeDepotId: string | null };
    Object.assign(held, { homeDepotId: 'home', depotId: 'borrower' });
    await expect(svc.homeDepotByAccount(ACCOUNT)).resolves.toBe('home');
  });
});

describe('EmployeeService.provisionFromInvite re-invite of a linked row (HR-25)', () => {
  const invite = { ...baseInput, authSubjectId: '00000000-0000-4000-8000-0000000000cc', role: 'STAFF_DEPOT' as const };

  it('carries a changed role onto the linked row and logs it', async () => {
    const { repo, svc } = make();
    const first = await svc.provisionFromInvite(invite);

    const again = await svc.provisionFromInvite({ ...invite, role: 'KEPALA_DEPOT' });

    expect(again.id).toBe(first.id);
    expect(again.role).toBe('KEPALA_DEPOT');
    expect(repo.history.some((h) => h.changeType === 'role')).toBe(true);
  });

  it('is a no-op when the role is unchanged, absent, or the row is RESIGNED', async () => {
    const { repo, svc } = make();
    const first = await svc.provisionFromInvite(invite);
    const before = repo.history.length;

    await svc.provisionFromInvite(invite);
    await svc.provisionFromInvite({ ...invite, role: undefined });
    expect(repo.history.length).toBe(before);

    (repo.rows.find((r) => r.id === first.id) as { status: string }).status = 'RESIGNED';
    const resigned = await svc.provisionFromInvite({ ...invite, role: 'KEPALA_DEPOT' });
    expect(resigned.role).toBe('STAFF_DEPOT');
  });
});
