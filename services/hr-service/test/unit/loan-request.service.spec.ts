import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AuthenticatedUser } from '@hydromart/platform';

import { LoanRequest, LoanRequestStatus } from '../../prisma/generated/client';
import {
  LoanRequestDecision,
  LoanRequestListFilter,
  LoanRequestListRow,
  LoanRequestRepository,
  LoanRequestWrite,
} from '../../src/application/ports/loan-request.repository';
import {
  LoanRequestService,
  monthlyBasePay,
  addWorkingDays,
  subtractWorkingDays,
} from '../../src/application/services/loan-request.service';
import { EmployeeService } from '../../src/application/services/employee.service';
import { LoanService } from '../../src/application/services/loan.service';

const DEPOT_A = '11111111-1111-1111-1111-111111111111';
const DEPOT_B = '22222222-2222-2222-2222-222222222222';
const ASV = 'asv-account-1';
const STAFF = 'staff-account-1';

// An ASSISTANT_SUPERVISOR carries `depotIds`, not a single `depotId` — the hierarchy walk
// resolves the set onto the token. With neither, `allowedDepots` returns an EMPTY set and
// denies everything, which is the correct behaviour and the wrong fixture.
const asv: AuthenticatedUser = {
  sub: ASV,
  role: 'ASSISTANT_SUPERVISOR' as never,
  phone: '0801',
  depotId: null,
  depotIds: [DEPOT_A],
};
const staff: AuthenticatedUser = {
  sub: STAFF,
  role: 'STAFF_DEPOT' as never,
  phone: '0802',
  depotId: DEPOT_A,
};
const managerOf = (depotId: string): AuthenticatedUser => ({
  sub: 'mgr-account-1',
  role: 'MANAGER' as never,
  phone: '0803',
  depotId,
});

/**
 * In-memory stand-in that MOVES its own `updatedAt`, because a fake that freezes one cannot
 * model the thing half these tests are about: every read would hand back the same version
 * and a stale decision would look identical to a fresh one.
 */
class FakeRepo implements LoanRequestRepository {
  rows: LoanRequest[] = [];
  private seq = 0;
  private pendingClash = false;

  /** Make the next create behave like the partial unique index firing. */
  clashOnce(): void {
    this.pendingClash = true;
  }

  async create(data: LoanRequestWrite): Promise<LoanRequest> {
    if (this.pendingClash) {
      this.pendingClash = false;
      throw Object.assign(new Error('unique'), { code: 'P2002' });
    }
    const row = {
      id: `lr-${++this.seq}`,
      ...data,
      amount: data.amount as never,
      status: 'PENDING' as LoanRequestStatus,
      decidedBy: null,
      decidedAt: null,
      decisionNote: null,
      loanId: null,
      // Recent, so the three-working-day window has not closed on a freshly filed request.
      createdAt: new Date(Date.now() - (100 - this.seq) * 1000),
      updatedAt: new Date(Date.now() - (100 - this.seq) * 1000),
    } as unknown as LoanRequest;
    this.rows.push(row);
    return { ...row };
  }
  async findById(id: string): Promise<LoanRequest | null> {
    const row = this.rows.find((r) => r.id === id);
    return row ? { ...row } : null;
  }
  async listByEmployee(employeeId: string): Promise<LoanRequest[]> {
    return this.rows.filter((r) => r.employeeId === employeeId).map((r) => ({ ...r }));
  }
  async oldestPending(depotIds: readonly string[], excludeEmployeeId: string | null, take: number) {
    return this.rows
      .filter((r) => r.status === 'PENDING' && depotIds.includes(r.depotId) && r.employeeId !== excludeEmployeeId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, take)
      .map((r) => ({ id: r.id, depotId: r.depotId, amount: r.amount, createdAt: r.createdAt }));
  }
  async pendingCountsByDepot(
    depotIds: readonly string[] | undefined,
    excludeEmployeeId: string | null,
  ): Promise<Array<{ depotId: string; count: number; oldestAt: Date }>> {
    const by = new Map<string, { count: number; oldestAt: Date }>();
    for (const r of this.rows)
      if (
        r.status === 'PENDING' &&
        (!depotIds || depotIds.includes(r.depotId)) &&
        r.employeeId !== excludeEmployeeId
      ) {
        const g = by.get(r.depotId);
        by.set(r.depotId, {
          count: (g?.count ?? 0) + 1,
          oldestAt: g && g.oldestAt < r.createdAt ? g.oldestAt : r.createdAt,
        });
      }
    return [...by].map(([depotId, g]) => ({ depotId, ...g }));
  }

  async listAll(
    filter: LoanRequestListFilter,
  ): Promise<{ rows: LoanRequestListRow[]; total: number }> {
    const rows = this.rows.filter(
      (r) =>
        (!filter.status || r.status === filter.status) &&
        (!filter.depotIds || filter.depotIds.includes(r.depotId)),
    );
    return {
      rows: rows
        .slice(filter.skip, filter.skip + filter.take)
        .map((r) => ({ ...r, employeeName: 'Budi', employeeCode: 'HR-0001' })),
      total: rows.length,
    };
  }
  async decide(id: string, decision: LoanRequestDecision): Promise<LoanRequest | null> {
    const row = this.rows.find((r) => r.id === id)!;
    // Mirrors the real repository: only a PENDING request can be decided.
    if (row.status !== 'PENDING') return null;
    Object.assign(row, decision, {
      decidedAt: new Date(),
      updatedAt: new Date(++this.seq * 1000),
    });
    return { ...row };
  }
  async attachLoan(id: string, loanId: string): Promise<LoanRequest> {
    const row = this.rows.find((r) => r.id === id)!;
    row.loanId = loanId;
    row.updatedAt = new Date(++this.seq * 1000);
    return { ...row };
  }
  async listApprovedIn(depotId: string, from: Date, to: Date) {
    return this.rows
      .filter(
        (r) =>
          r.depotId === depotId &&
          r.status === 'APPROVED' &&
          r.decidedAt !== null &&
          r.decidedAt >= from &&
          r.decidedAt < to,
      )
      .sort((a, b) => a.decidedAt!.getTime() - b.decidedAt!.getTime())
      .map((r) => ({
        id: r.id,
        employeeName: 'Budi',
        amount: Number(r.amount),
        decidedAt: r.decidedAt!,
        decidedBy: r.decidedBy,
      }));
  }
  async listPendingFor(depotId: string, limit: number) {
    return this.rows
      .filter((r) => r.depotId === depotId && r.status === 'PENDING')
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit)
      .map((r) => ({ id: r.id, employeeName: 'Budi', amount: Number(r.amount), createdAt: r.createdAt }));
  }
  async listOrphanedApprovals(decidedBefore: Date, limit: number): Promise<string[]> {
    return this.rows
      .filter((r) => r.status === 'APPROVED' && r.loanId === null && r.decidedAt && r.decidedAt < decidedBefore)
      .slice(0, limit)
      .map((r) => r.id);
  }
  /** Loans the approval created that never got linked (request id -> loan id). */
  unlinked = new Map<string, string>();
  async findLoanForApproval(id: string): Promise<string | null> {
    return this.unlinked.get(id) ?? null;
  }
  async reopen(id: string): Promise<void> {
    const row = this.rows.find((r) => r.id === id)!;
    if (row.status !== 'APPROVED' || row.loanId !== null) return;
    Object.assign(row, { status: 'PENDING', decidedBy: null, decidedAt: null, decisionNote: null });
  }
}

/*
 * HR-15. The request is marked APPROVED first and the loan created second (so two approvers cannot
 * both create one). A crash between the two left an APPROVED request with no loan behind it: the
 * employee was told yes, payroll never deducted, and nothing reconciled it. The sweep hands such a
 * request back to PENDING (what the in-process failure path already does) so it can be decided again.
 */
describe('LoanRequestService.reopenOrphaned (HR-15)', () => {
  const NOW = new Date('2026-11-10T03:00:00.000Z');
  const seed = (repo: FakeRepo, over: Record<string, unknown>) => {
    repo.rows.push({
      id: `lr-${repo.rows.length + 1}`,
      employeeId: 'emp-1',
      depotId: DEPOT_A,
      amount: 500000,
      status: 'APPROVED',
      loanId: null,
      decidedBy: 'mgr',
      decidedAt: new Date(NOW.getTime() - 60 * 60_000),
      decisionNote: null,
      ...over,
    } as never);
  };

  it('puts an approval with no loan, older than ten minutes, back to PENDING', async () => {
    const { svc, repo } = make();
    seed(repo, {});
    expect(await svc.reopenOrphaned(NOW)).toEqual({ reopened: 1 });
    expect(repo.rows[0]).toMatchObject({ status: 'PENDING', decidedBy: null, decidedAt: null });
  });

  it('leaves alone one that is fresh (an approval in flight), one with a loan, and one not approved', async () => {
    const { svc, repo } = make();
    seed(repo, { decidedAt: new Date(NOW.getTime() - 2 * 60_000) });
    seed(repo, { loanId: 'loan-1' });
    seed(repo, { status: 'REJECTED' });
    expect(await svc.reopenOrphaned(NOW)).toEqual({ reopened: 0 });
    expect(repo.rows.map((r) => r.status)).toEqual(['APPROVED', 'APPROVED', 'REJECTED']);
  });

  it('an approval whose loan exists but was never linked is linked, not reopened (no second loan)', async () => {
    const { svc, repo } = make();
    seed(repo, {});
    repo.unlinked.set('lr-1', 'loan-9');
    expect(await svc.reopenOrphaned(NOW)).toEqual({ reopened: 0 });
    expect(repo.rows[0]).toMatchObject({ status: 'APPROVED', loanId: 'loan-9' });
  });

  it('one request that cannot be linked does not stop the rest', async () => {
    const { svc, repo } = make();
    seed(repo, {});
    seed(repo, {});
    repo.unlinked.set('lr-1', 'loan-9');
    jest.spyOn(repo, 'attachLoan').mockRejectedValueOnce(new Error('db blip'));
    expect(await svc.reopenOrphaned(NOW)).toEqual({ reopened: 1 });
    expect(repo.rows[0]).toMatchObject({ status: 'APPROVED', loanId: null });
  });

  it('one request that cannot be reopened does not stop the rest', async () => {
    const { svc, repo } = make();
    seed(repo, {});
    seed(repo, {});
    jest.spyOn(repo, 'reopen').mockRejectedValueOnce(new Error('db blip'));
    expect(await svc.reopenOrphaned(NOW)).toEqual({ reopened: 1 });
  });
});

const EMPLOYEE = {
  id: 'emp-1',
  fullName: 'Budi',
  phone: '0802',
  authSubjectId: STAFF,
  depotId: DEPOT_A,
  monthlyRate: 5_000_000,
  dailyRate: null,
};

function make(
  overrides: {
    depotId?: string | null;
    assistant?: string | null;
    /** The depot's franchise owners; absent or null = a company depot. 'THROW' = cannot tell. */
    owners?: readonly string[] | null | 'THROW';
    owed?: number;
    loanFails?: boolean;
  } = {},
) {
  const repo = new FakeRepo();
  const employee = { ...EMPLOYEE, depotId: overrides.depotId ?? EMPLOYEE.depotId };
  if ('depotId' in overrides && overrides.depotId === null) employee.depotId = null as never;
  const employees = {
    getSelf: async () => employee,
    findByIdInternal: async () => employee,
    findByAuthSubjectId: async (id: string) =>
      id === ASV ? { ...employee, id: 'emp-asv', authSubjectId: ASV, phone: '0801' } : null,
  } as unknown as EmployeeService;
  const created: Record<string, unknown>[] = [];
  const loans = {
    openBalance: async () => overrides.owed ?? 0,
    create: async (_u: AuthenticatedUser, input: Record<string, unknown>) => {
      if (overrides.loanFails) throw new Error('payroll unavailable');
      created.push(input);
      return { id: 'loan-1', ...input };
    },
  } as unknown as LoanService;
  const assistant = 'assistant' in overrides ? overrides.assistant : ASV;
  const lookups = { inflight: 0, peak: 0 };
  const supervision = {
    superiorOf: async () => null,
    setSuperior: async () => {},
    assistantOfDepot: async () => {
      lookups.peak = Math.max(lookups.peak, ++lookups.inflight);
      await new Promise((resolve) => setImmediate(resolve));
      lookups.inflight -= 1;
      if (assistant === 'THROW') throw new ServiceUnavailableException('depot-service');
      return assistant ?? null;
    },
    franchiseOwnersOf: async () => {
      if (overrides.owners === 'THROW') throw new ServiceUnavailableException('depot-service');
      return overrides.owners ?? null;
    },
  };
  const sent: { event: string; subjectId: string | null; depotId: string | null | undefined }[] = [];
  const sentVars: Record<string, string>[] = [];
  const notifications = {
    notify: async (
      event: string,
      _p: string,
      vars: Record<string, string>,
      subjectId: string | null,
      depotId?: string | null,
    ) => {
      sent.push({ event, subjectId, depotId });
      sentVars.push(vars);
    },
  };
  return {
    repo,
    lookups,
    created,
    sent,
    sentVars,
    employee,
    svc: new LoanRequestService(repo, employees, loans, supervision, notifications),
  };
}

const APPLY = { amount: 500_000, reason: 'Biaya sekolah anak' };

// Filed at 03:00 WIB on Saturday 2026-10-17 = Friday 20:00 UTC. The UTC weekday said "Friday, a
// working day", so one working day out came back as Tuesday instead of Monday.
describe('working days are counted on the WIB calendar', () => {
  it('a request filed in the small hours of a WIB Saturday is due the next WIB working day', () => {
    const filed = new Date('2026-10-16T20:00:00Z'); // Sat 03:00 WIB
    const due = addWorkingDays(filed, 1);
    expect(due.toISOString()).toBe('2026-10-18T20:00:00.000Z'); // Mon 03:00 WIB
  });

  it('counting back crosses the same boundary the same way', () => {
    // Mon 03:00 WIB (Sun 20:00 UTC) minus one working day = Fri 03:00 WIB.
    const back = subtractWorkingDays(new Date('2026-10-18T20:00:00Z'), 1);
    expect(back.toISOString()).toBe('2026-10-15T20:00:00.000Z'); // Fri 03:00 WIB
  });

  it('a request filed on a WIB Monday morning is not penalised for UTC still saying Sunday', () => {
    const due = addWorkingDays(new Date('2026-10-18T20:00:00Z'), 3); // Mon 03:00 WIB
    expect(due.toISOString()).toBe('2026-10-21T20:00:00.000Z'); // Thu 03:00 WIB
  });
});

describe('addWorkingDays and monthlyBasePay', () => {
  it('skips weekends when counting back the decision window', () => {
    // Wednesday 14 Oct 2026 minus three working days is Friday 9 Oct.
    expect(addWorkingDays(new Date('2026-10-09T00:00:00Z'), 3).toISOString().slice(0, 10)).toBe('2026-10-14');
    // Monday minus one working day is the Friday before.
    expect(addWorkingDays(new Date('2026-10-09T00:00:00Z'), 1).toISOString().slice(0, 10)).toBe('2026-10-12');
  });

  it('reads a month of base pay: monthly rate, 26 days of a daily rate, or nothing', () => {
    expect(monthlyBasePay({ monthlyRate: '4500000' })).toBe(4_500_000);
    expect(monthlyBasePay({ monthlyRate: null, dailyRate: 100_000 })).toBe(2_600_000);
    expect(monthlyBasePay({})).toBeNull();
  });
});

describe('LoanRequestService.submit', () => {
  it('files a request and tells everybody who may decide it, by depot and not by name', async () => {
    const { svc, sent, sentVars } = make();
    const r = await svc.submit(staff, APPLY);
    expect(r).toMatchObject({ status: 'PENDING', depotId: DEPOT_A, loanId: null });
    // One row for the depot and no recipient: crm finds the assistant supervisor, the managers above,
    // the depot's owners and HR. The applicant is kept out of the push.
    expect(sent).toEqual([{ event: 'LOAN_REQUEST_SUBMITTED', subjectId: null, depotId: DEPOT_A }]);
    expect(sentVars[0].notFor).toBe(staff.sub);
    // The copy reads "Rp{{amount}}": "Rp500.000", never "Rp500000".
    expect(sentVars[0].amount).toBe('500.000');
  });

  /*
   * The refusal that closes four holes at once. `Employee.depotId` is nullable for Asisten
   * SPV / SPV / Manager / Direktur, and without a depot there is no assistant supervisor to
   * decide, no queue for the row to appear in, no scope to check a decider against, and
   * nothing standing between somebody and their own approval.
   */
  it('refuses an applicant who sits above any single depot', async () => {
    const { svc } = make({ depotId: null });
    await expect(svc.submit(staff, APPLY)).rejects.toThrow(BadRequestException);
  });

  it('refuses a nominal that is not a whole positive number, and an empty reason', async () => {
    const { svc } = make();
    await expect(svc.submit(staff, { ...APPLY, amount: 0 })).rejects.toThrow(/bilangan bulat/);
    await expect(svc.submit(staff, { ...APPLY, amount: -1 })).rejects.toThrow(/bilangan bulat/);
    await expect(svc.submit(staff, { ...APPLY, amount: 1.5 })).rejects.toThrow(/bilangan bulat/);
    await expect(svc.submit(staff, { ...APPLY, reason: '   ' })).rejects.toThrow(/Alasan/);
  });

  // Caught, not read-then-written: two tabs racing produce one row and one refusal.
  it('turns the unique-index violation into one open request per person', async () => {
    const { svc, repo } = make();
    repo.clashOnce();
    await expect(svc.submit(staff, APPLY)).rejects.toThrow(ConflictException);
  });

  // Only P2002 means "you already have one". Anything else is a real failure and must
  // surface as itself, not as a friendly message about a request that was never written.
  it('lets a database failure that is not the unique index through unchanged', async () => {
    const { svc, repo } = make();
    jest.spyOn(repo, 'create').mockRejectedValueOnce(
      Object.assign(new Error('boom'), {
        code: 'P1001',
      }),
    );
    await expect(svc.submit(staff, APPLY)).rejects.toThrow('boom');
  });

  // Fail-OPEN, and only here: the decision itself fails closed.
  it('files the request even when nobody can be told about it', async () => {
    const { svc } = make({ assistant: 'THROW' as never });
    await expect(svc.submit(staff, APPLY)).resolves.toMatchObject({ status: 'PENDING' });
  });

  // The notice names the depot, not the assistant: crm finds the managers, the owners and HR as well,
  // so a depot with no assistant recorded is no longer a depot where nobody is told.
  it('files the notice even when the depot has no assistant recorded', async () => {
    const { svc, sent } = make({ assistant: null });
    await svc.submit(staff, APPLY);
    expect(sent).toEqual([{ event: 'LOAN_REQUEST_SUBMITTED', subjectId: null, depotId: DEPOT_A }]);
  });
});

describe('LoanRequestService kasbon limit and decision window', () => {
  it('refuses more than one month of base pay and a missing rate', async () => {
    const { svc } = make();
    await expect(svc.submit(staff, { amount: 5_000_001, reason: 'sakit' })).rejects.toThrow(
      /melebihi batas 1x gaji pokok/,
    );
  });

  it('counts what is still owed against the limit', async () => {
    const { svc } = make({ owed: 4_500_000 });
    await expect(svc.submit(staff, { amount: 600_000, reason: 'x' })).rejects.toThrow(
      /sisa kasbon Anda Rp4\.500\.000/,
    );
    await expect(svc.submit(staff, { amount: 500_000, reason: 'x' })).resolves.toMatchObject({
      status: 'PENDING',
    });
  });

  it('closes a request nobody answered in three working days, and refuses to decide it', async () => {
    const { svc, repo } = make();
    const stale = await repo.create({ employeeId: 'emp-1', depotId: DEPOT_A, amount: 100000, reason: 'x' });
    const row = repo.rows.find((r) => r.id === stale.id)!;
    (row as { createdAt: Date }).createdAt = new Date(Date.now() - 10 * 86_400_000);

    const mine = await svc.listSelf(staff);
    expect(mine.find((r) => r.id === stale.id)?.status).toBe('CANCELLED');
    expect(mine.find((r) => r.id === stale.id)?.decisionNote).toMatch(/Kedaluwarsa/);

    // The approver arriving late is told so, and the request is closed rather than approved.
    const late = await repo.create({ employeeId: 'emp-1', depotId: DEPOT_A, amount: 100000, reason: 'z' });
    (repo.rows.find((r) => r.id === late.id)! as { createdAt: Date }).createdAt = new Date(
      Date.now() - 10 * 86_400_000,
    );
    await expect(
      svc.decide(asv, late.id, {
        approve: true,
        seenUpdatedAt: repo.rows.find((r) => r.id === late.id)!.updatedAt.toISOString(),
      } as never),
    ).rejects.toThrow(/kedaluwarsa/);
    expect(repo.rows.find((r) => r.id === late.id)?.status).toBe('CANCELLED');
  });

  it('counts back three working days over a weekend', () => {
    // Wed 14 Oct 2026 minus three working days is Fri 9 Oct.
    expect(subtractWorkingDays(new Date('2026-10-14T00:00:00Z'), 3).toISOString().slice(0, 10)).toBe('2026-10-09');
  });

  it('warns that a pending request is past its window (overdue) before it is closed', async () => {
    const { svc, repo } = make();
    const stale = await repo.create({ employeeId: 'emp-1', depotId: DEPOT_A, amount: 100000, reason: 'x' });
    const row = repo.rows.find((r) => r.id === stale.id)!;
    (row as { createdAt: Date }).createdAt = new Date(Date.now() - 10 * 86_400_000);
    const fresh = await repo.create({ employeeId: 'emp-1', depotId: DEPOT_A, amount: 100000, reason: 'y' });

    const { rows } = await svc.listAll(asv, {});
    expect(rows.find((r) => r.id === stale.id)).toMatchObject({ overdue: true, status: 'PENDING' });
    expect(rows.find((r) => r.id === fresh.id)?.overdue).toBe(false);
    // Seen by the approver as overdue; the applicant's own list is what closes it.
    expect((await svc.listSelf(staff)).find((r) => r.id === stale.id)?.status).toBe('CANCELLED');
  });
});

/*
 * The depot cash book's kasbon line. A kasbon counts on the day it was APPROVED (that is when the
 * cash left the till), at the employee's depot, and the window is half-open so one approved on
 * the stroke of midnight belongs to exactly one day.
 */
describe('LoanRequestService.approvedIn (cash book)', () => {
  const from = new Date('2026-12-29T17:00:00.000Z');
  const to = new Date('2026-12-30T17:00:00.000Z');
  const seed = (repo: FakeRepo, over: Record<string, unknown>) => {
    repo.rows.push({
      id: `lr-${repo.rows.length + 1}`,
      employeeId: 'emp-1',
      depotId: DEPOT_A,
      amount: 100000,
      status: 'APPROVED',
      loanId: 'loan-1',
      decidedBy: 'mgr',
      decidedAt: new Date('2026-12-30T03:00:00.000Z'),
      decisionNote: null,
      ...over,
    } as never);
  };

  it('answers the depot kasbon approved in the window, oldest first, in whole rupiah', async () => {
    const { svc, repo } = make();
    seed(repo, { amount: 50000.4 });
    seed(repo, { decidedAt: from });
    expect(await svc.approvedIn(DEPOT_A, from, to)).toEqual([
      { id: 'lr-2', employeeName: 'Budi', amountIdr: 100000, decidedAt: '2026-12-29T17:00:00.000Z', decidedBy: 'mgr' },
      { id: 'lr-1', employeeName: 'Budi', amountIdr: 50000, decidedAt: '2026-12-30T03:00:00.000Z', decidedBy: 'mgr' },
    ]);
  });

  // The closing report's "still waiting": a request nobody decided is not money out yet.
  it('pendingFor answers the depot requests still waiting, oldest first, in whole rupiah', async () => {
    const { svc, repo } = make();
    const createdAt = new Date('2026-12-27T03:00:00.000Z');
    seed(repo, { status: 'PENDING', decidedBy: null, decidedAt: null, amount: 100000.4, createdAt });
    seed(repo, { createdAt });
    seed(repo, { status: 'PENDING', decidedBy: null, decidedAt: null, depotId: DEPOT_B, createdAt });
    seed(repo, { status: 'REJECTED', createdAt });
    expect(await svc.pendingFor(DEPOT_A)).toEqual({
      items: [{ id: 'lr-1', employeeName: 'Budi', amountIdr: 100000, createdAt: '2026-12-27T03:00:00.000Z' }],
      truncated: false,
    });
    expect(await svc.pendingFor('33333333-3333-3333-3333-333333333333')).toEqual({ items: [], truncated: false });
  });

  // A cut list must say so: read as the whole of it, today's request would look decided or absent.
  it('pendingFor lists the oldest up to the cap and says when more are waiting', async () => {
    const { svc, repo } = make();
    const cap = LoanRequestService.PENDING_CAP;
    const waiting = { status: 'PENDING', decidedBy: null, decidedAt: null, createdAt: new Date('2026-12-27T03:00:00.000Z') };
    for (let i = 0; i < cap; i += 1) seed(repo, waiting);
    expect((await svc.pendingFor(DEPOT_A)).truncated).toBe(false);
    seed(repo, waiting);
    const out = await svc.pendingFor(DEPOT_A);
    expect(out.truncated).toBe(true);
    expect(out.items).toHaveLength(cap);
  });

  it('leaves out the end of the window, another depot, and anything not approved', async () => {
    const { svc, repo } = make();
    seed(repo, { decidedAt: to });
    seed(repo, { decidedAt: new Date(from.getTime() - 1) });
    seed(repo, { depotId: DEPOT_B });
    seed(repo, { status: 'PENDING', decidedAt: null });
    seed(repo, { status: 'REJECTED' });
    seed(repo, { status: 'CANCELLED' });
    expect(await svc.approvedIn(DEPOT_A, from, to)).toEqual([]);
  });
});

describe('LoanRequestService.cancel', () => {
  it('withdraws my own pending request', async () => {
    const { svc } = make();
    const r = await svc.submit(staff, APPLY);
    await expect(svc.cancel(staff, r.id)).resolves.toMatchObject({ status: 'CANCELLED' });
  });

  it('404s on somebody else’s, and refuses one already decided', async () => {
    const { svc, repo } = make();
    const r = await svc.submit(staff, APPLY);
    await expect(svc.cancel(staff, 'nope')).rejects.toThrow(NotFoundException);
    await repo.decide(r.id, {
      status: 'APPROVED',
      decidedBy: ASV,
      decisionNote: null,
      loanId: 'loan-1',
    });
    await expect(svc.cancel(staff, r.id)).rejects.toThrow(ConflictException);
  });
});

describe('LoanRequestService.decide — concurrent deciders', () => {
  const approve = (r: { updatedAt: Date }) => ({
    approve: true,
    installmentAmount: 100_000,
    startPeriod: '2026-10',
    seenUpdatedAt: r.updatedAt.toISOString(),
  });

  it('the loser of two approvals creates no loan (the employee is deducted once)', async () => {
    const { svc, repo, created } = make();
    const r = await svc.submit(staff, APPLY);
    const real = repo.decide.bind(repo);
    // The OTHER approver commits first: the request is no longer PENDING when ours is claimed.
    jest.spyOn(repo, 'decide').mockImplementationOnce(async (id, decision) => {
      await real(id, { ...decision, decidedBy: 'someone-else' });
      return real(id, decision);
    });

    await expect(svc.decide(asv, r.id, approve(r))).rejects.toThrow(/sudah diputuskan/);

    expect(created).toHaveLength(0);
    expect(repo.rows[0]).toMatchObject({ status: 'APPROVED', decidedBy: 'someone-else' });
  });

  it('an approval whose loan cannot be created goes back to PENDING, not APPROVED-with-nothing', async () => {
    const { svc, repo } = make({ loanFails: true });
    const r = await svc.submit(staff, APPLY);

    await expect(svc.decide(asv, r.id, approve(r))).rejects.toThrow('payroll unavailable');

    expect(repo.rows[0]).toMatchObject({ status: 'PENDING', decidedBy: null, loanId: null });
  });

  // HR-9: `create` can throw AFTER its row committed (the reply lost on the way back). Reopening
  // then lets the next approval create a second loan, so the approval's own loan is looked for first.
  it('an approval whose loan DID commit is linked, not reopened: no second loan', async () => {
    const { svc, repo, sent } = make({ loanFails: true });
    const r = await svc.submit(staff, APPLY);
    repo.unlinked.set(r.id, 'loan-9'); // what the failed call left behind

    await expect(svc.decide(asv, r.id, approve(r))).resolves.toMatchObject({
      status: 'APPROVED',
      loanId: 'loan-9',
    });

    expect(repo.rows[0]).toMatchObject({ status: 'APPROVED', loanId: 'loan-9' });
    expect(sent.at(-1)).toMatchObject({ event: 'LOAN_REQUEST_APPROVED' });
  });

  it('when that lookup fails too, the request is reopened as before and the first error surfaces', async () => {
    const { svc, repo } = make({ loanFails: true });
    const r = await svc.submit(staff, APPLY);
    jest.spyOn(repo, 'findLoanForApproval').mockRejectedValueOnce(new Error('db blip'));

    await expect(svc.decide(asv, r.id, approve(r))).rejects.toThrow('payroll unavailable');

    expect(repo.rows[0]).toMatchObject({ status: 'PENDING', decidedBy: null, loanId: null });
  });

  it('a rejection that loses to an approval changes nothing and says so', async () => {
    const { svc, repo } = make();
    const r = await svc.submit(staff, APPLY);
    const real = repo.decide.bind(repo);
    jest.spyOn(repo, 'decide').mockImplementationOnce(async (id, decision) => {
      await real(id, { ...decision, status: 'APPROVED', decidedBy: 'someone-else' });
      return real(id, decision);
    });

    await expect(
      svc.decide(asv, r.id, { approve: false, note: 'tidak', seenUpdatedAt: r.updatedAt.toISOString() }),
    ).rejects.toThrow(/sudah diputuskan/);
    expect(repo.rows[0].status).toBe('APPROVED');
  });

  it('a lost guarded decide that reads PENDING (or missing) still answers generically', async () => {
    const { svc, repo } = make();
    const r = await svc.submit(staff, APPLY);
    jest.spyOn(repo, 'decide').mockResolvedValueOnce(null);
    await expect(svc.cancel(staff, r.id)).rejects.toThrow(/sudah diputuskan/);
    jest.spyOn(repo, 'decide').mockResolvedValueOnce(null);
    jest.spyOn(repo, 'findById').mockResolvedValueOnce(r).mockResolvedValueOnce(null);
    await expect(svc.cancel(staff, r.id)).rejects.toThrow(/sudah diputuskan/);
  });

  it('withdrawing a request that was decided meanwhile is refused', async () => {
    const { svc, repo } = make();
    const r = await svc.submit(staff, APPLY);
    const real = repo.decide.bind(repo);
    jest.spyOn(repo, 'decide').mockImplementationOnce(async (id, decision) => {
      await real(id, { ...decision, status: 'REJECTED', decidedBy: ASV });
      return real(id, decision);
    });

    await expect(svc.cancel(staff, r.id)).rejects.toThrow(/sudah ditolak/);
    expect(repo.rows[0].status).toBe('REJECTED');
  });
});

describe('LoanRequestService.decide — expiry loses to a concurrent decision (S7)', () => {
  it.each([
    ['APPROVED', /sudah disetujui/],
    ['REJECTED', /sudah ditolak/],
    ['CANCELLED', /sudah dibatalkan/],
  ])('reports the real state when the request is already %s', async (status, message) => {
    const { svc, repo } = make();
    const r = await svc.submit(staff, APPLY);
    (repo.rows[0] as { createdAt: Date }).createdAt = new Date(Date.now() - 10 * 86_400_000);
    const real = repo.decide.bind(repo);
    jest.spyOn(repo, 'decide').mockImplementationOnce(async (id, decision) => {
      await real(id, { ...decision, status: status as 'APPROVED', decidedBy: 'someone-else' });
      return real(id, decision);
    });

    await expect(
      svc.decide(asv, r.id, { approve: true, seenUpdatedAt: r.updatedAt.toISOString() } as never),
    ).rejects.toThrow(message);
    expect(repo.rows[0].status).toBe(status);
  });
});

describe('LoanRequestService.decide', () => {
  it('approves, sets the terms, and creates the loan the payslip will name', async () => {
    const { svc, created, sent } = make();
    const r = await svc.submit(staff, APPLY);
    const decided = await svc.decide(asv, r.id, {
      approve: true,
      installmentAmount: 100_000,
      startPeriod: '2026-10',
      seenUpdatedAt: r.updatedAt.toISOString(),
    });
    expect(decided).toMatchObject({ status: 'APPROVED', loanId: 'loan-1', decidedBy: ASV });
    // `note` is short and carries 8 chars of the request id (the link the sweep uses); never the full UUID.
    expect(created[0]).toEqual({
      employeeId: 'emp-1',
      principal: 500_000,
      installmentAmount: 100_000,
      startPeriod: '2026-10',
      note: `Kasbon #${r.id.slice(0, 8)}`,
    });
    expect(sent.at(-1)).toEqual({ event: 'LOAN_REQUEST_APPROVED', subjectId: STAFF });
  });

  it('demands the terms on an approval, and a reason on a rejection', async () => {
    const { svc } = make();
    const r = await svc.submit(staff, APPLY);
    const seenUpdatedAt = r.updatedAt.toISOString();
    await expect(svc.decide(asv, r.id, { approve: true, seenUpdatedAt })).rejects.toThrow(
      /Cicilan/,
    );
    await expect(
      svc.decide(asv, r.id, { approve: true, installmentAmount: 0, seenUpdatedAt }),
    ).rejects.toThrow(/Cicilan/);
    await expect(
      svc.decide(asv, r.id, { approve: true, installmentAmount: 100, seenUpdatedAt }),
    ).rejects.toThrow(/YYYY-MM/);
    await expect(
      svc.decide(asv, r.id, {
        approve: true,
        installmentAmount: 100,
        startPeriod: '2026-13',
        seenUpdatedAt,
      }),
    ).rejects.toThrow(/YYYY-MM/);
    await expect(svc.decide(asv, r.id, { approve: false, seenUpdatedAt })).rejects.toThrow(
      /Alasan penolakan/,
    );
  });

  it('rejects with the reason the applicant will read', async () => {
    const { svc, sent } = make();
    const r = await svc.submit(staff, APPLY);
    const decided = await svc.decide(asv, r.id, {
      approve: false,
      note: '  Belum ada anggaran  ',
      seenUpdatedAt: r.updatedAt.toISOString(),
    });
    expect(decided).toMatchObject({ status: 'REJECTED', decisionNote: 'Belum ada anggaran' });
    expect(sent.at(-1)).toEqual({ event: 'LOAN_REQUEST_REJECTED', subjectId: STAFF });
  });

  it('never lets anybody sign off their own', async () => {
    const { svc } = make();
    const r = await svc.submit(staff, APPLY);
    await expect(
      svc.decide(staff, r.id, {
        approve: true,
        installmentAmount: 100_000,
        startPeriod: '2026-10',
        seenUpdatedAt: r.updatedAt.toISOString(),
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('refuses a decider from another depot, and one who is not the assistant', async () => {
    const { svc } = make();
    const r = await svc.submit(staff, APPLY);
    const seenUpdatedAt = r.updatedAt.toISOString();
    // Out of scope entirely.
    await expect(
      svc.decide(managerOf(DEPOT_B), r.id, { approve: false, note: 'x', seenUpdatedAt }),
    ).rejects.toThrow(ForbiddenException);
    // In scope, but this depot HAS an assistant and it is not them (K1).
    await expect(
      svc.decide(managerOf(DEPOT_A), r.id, { approve: false, note: 'x', seenUpdatedAt }),
    ).rejects.toThrow(/asisten supervisor/);
  });

  /*
   * K2: a depot with no assistant recorded is in nobody's DERIVED scope —
   * `depotsForAssistants` cannot reach a depot that hangs off nobody — so the only way in
   * is a direct grant, and `assertDepotAccess` is that check.
   */
  it('lets the depot’s manager decide when no assistant is recorded', async () => {
    const { svc } = make({ assistant: null });
    const r = await svc.submit(staff, APPLY);
    await expect(
      svc.decide(managerOf(DEPOT_A), r.id, {
        approve: false,
        note: 'Belum bisa',
        seenUpdatedAt: r.updatedAt.toISOString(),
      }),
    ).resolves.toMatchObject({ status: 'REJECTED' });
  });

  /*
   * Money fails CLOSED. A lookup that failed is not the same answer as "no assistant" —
   * treating it as one would widen the approval right exactly when the system is least
   * able to say who holds it.
   */
  it('raises rather than guessing when depot-service cannot say who decides', async () => {
    const { svc } = make({ assistant: 'THROW' as never });
    const r = await svc.submit(staff, APPLY);
    await expect(
      svc.decide(managerOf(DEPOT_A), r.id, {
        approve: true,
        installmentAmount: 100,
        startPeriod: '2026-10',
        seenUpdatedAt: r.updatedAt.toISOString(),
      }),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('404s on a request nobody raised', async () => {
    const { svc } = make();
    await expect(svc.decide(asv, 'nope', { approve: false, note: 'x' })).rejects.toThrow(
      NotFoundException,
    );
  });

  // CA-2-53, unconditionally: two approvers on one request must not both write.
  it('refuses a decision built on a copy somebody else already answered against', async () => {
    const { svc } = make();
    const r = await svc.submit(staff, APPLY);
    const stale = r.updatedAt.toISOString();
    await svc.decide(asv, r.id, { approve: false, note: 'Belum bisa', seenUpdatedAt: stale });
    await expect(
      svc.decide(asv, r.id, { approve: false, note: 'Lagi', seenUpdatedAt: stale }),
    ).rejects.toMatchObject({ code: 'STALE_WRITE', status: 409 });
    // …and a decision naming no version at all is refused the same way.
    await expect(svc.decide(asv, r.id, { approve: false, note: 'Lagi' })).rejects.toMatchObject({
      code: 'STALE_WRITE',
    });
  });

  it('refuses a second decision on a request already answered', async () => {
    const { svc, repo } = make();
    const r = await svc.submit(staff, APPLY);
    const decided = await svc.decide(asv, r.id, {
      approve: false,
      note: 'Belum bisa',
      seenUpdatedAt: r.updatedAt.toISOString(),
    });
    const fresh = (await repo.findById(decided.id))!;
    await expect(
      svc.decide(asv, r.id, {
        approve: false,
        note: 'x',
        seenUpdatedAt: fresh.updatedAt.toISOString(),
      }),
    ).rejects.toThrow(ConflictException);
  });
});

describe('LoanRequestService.listAll / listSelf', () => {
  it('scopes the queue by depot and pages it', async () => {
    const { svc } = make();
    await svc.submit(staff, APPLY);
    const mine = await svc.listAll(managerOf(DEPOT_A), { status: 'PENDING' });
    expect(mine.total).toBe(1);
    expect(mine.rows[0]).toMatchObject({ employeeName: 'Budi', employeeCode: 'HR-0001' });
    const theirs = await svc.listAll(managerOf(DEPOT_B), {});
    expect(theirs.total).toBe(0);
    // Page size is clamped, like every other HR list.
    const clamped = await svc.listAll(managerOf(DEPOT_A), { page: 0, pageSize: 5000 });
    expect(clamped.total).toBe(1);
  });

  it('hands me back everything I ever asked for', async () => {
    const { svc } = make();
    await svc.submit(staff, APPLY);
    await expect(svc.listSelf(staff)).resolves.toHaveLength(1);
  });
});

import { LoanRequestInternalController } from '../../src/modules/loan-request-internal.controller';

describe('LoanRequestInternalController (HR-15)', () => {
  it('runs the reconciliation and returns its count', async () => {
    const requests = { reopenOrphaned: jest.fn().mockResolvedValue({ reopened: 2 }) };
    const controller = new LoanRequestInternalController(requests as never);
    expect(await controller.reopenOrphaned()).toEqual({ reopened: 2 });
  });
});

/*
 * The decision inbox's kasbon count (flow follow-up, owner 2026-11-19): the same K1/K2 rule as
 * `decide`, so the badge never counts a request that would answer 403.
 */
/*
 * Owner decision 2026-12-30. A kasbon is cash out of the depot's till, and at a franchise depot
 * that till is the franchise owner's. So there it is decided, approved OR rejected, by the depot's
 * own owner: not by the assistant supervisor, a manager or HR. A super admin stays as the
 * fallback, and a company depot keeps the K1/K2 rule.
 */
describe('LoanRequestService.decide — a franchise depot is decided by its owner', () => {
  const OWNER = 'owner-account-1';
  const owner: AuthenticatedUser = {
    sub: OWNER,
    role: 'FRANCHISE_OWNER' as never,
    phone: '0810',
    depotId: null,
    depotIds: [DEPOT_A],
  };
  const superAdmin: AuthenticatedUser = { sub: 'sa-1', role: 'SUPER_ADMIN' as never, phone: '0811', depotId: null };
  const hr: AuthenticatedUser = { sub: 'hr-1', role: 'HR' as never, phone: '0812', depotId: null };
  const yes = (r: { updatedAt: Date }) => ({
    approve: true,
    installmentAmount: 100_000,
    startPeriod: '2026-10',
    seenUpdatedAt: r.updatedAt.toISOString(),
  });
  const no = (r: { updatedAt: Date }) => ({
    approve: false,
    note: 'tidak',
    seenUpdatedAt: r.updatedAt.toISOString(),
  });

  it('lets the owner approve, even where an assistant supervisor is recorded', async () => {
    const { svc, created } = make({ owners: [OWNER], assistant: ASV });
    const r = await svc.submit(staff, APPLY);
    await expect(svc.decide(owner, r.id, yes(r))).resolves.toMatchObject({
      status: 'APPROVED',
      decidedBy: OWNER,
      loanId: 'loan-1',
    });
    expect(created).toHaveLength(1);
  });

  it('lets the owner reject', async () => {
    const { svc } = make({ owners: ['somebody-else', OWNER], assistant: null });
    const r = await svc.submit(staff, APPLY);
    await expect(svc.decide(owner, r.id, no(r))).resolves.toMatchObject({ status: 'REJECTED' });
  });

  it.each([
    ['the assistant supervisor recorded for the depot', asv],
    ['a manager whose scope reaches the depot', managerOf(DEPOT_A)],
    ['HR', hr],
  ])('refuses %s to approve or to reject, and creates no loan', async (_who, user) => {
    const { svc, repo, created } = make({ owners: [OWNER], assistant: ASV });
    const r = await svc.submit(staff, APPLY);
    await expect(svc.decide(user, r.id, yes(r))).rejects.toThrow(
      'Kasbon di depot waralaba diputuskan oleh pemilik waralabanya.',
    );
    await expect(svc.decide(user, r.id, no(r))).rejects.toBeInstanceOf(ForbiddenException);
    expect(repo.rows[0]!.status).toBe('PENDING');
    expect(created).toHaveLength(0);
  });

  // Matched against the depot's recorded owners, not against the role.
  it('refuses a franchise owner who is not an owner of this depot', async () => {
    const { svc, repo } = make({ owners: ['somebody-else'], assistant: null });
    const r = await svc.submit(staff, APPLY);
    await expect(svc.decide(owner, r.id, yes(r))).rejects.toBeInstanceOf(ForbiddenException);
    expect(repo.rows[0]!.status).toBe('PENDING');
  });

  it('a franchise depot with no owner recorded is decided by nobody but a super admin', async () => {
    const { svc } = make({ owners: [], assistant: null });
    const r = await svc.submit(staff, APPLY);
    await expect(svc.decide(managerOf(DEPOT_A), r.id, yes(r))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.decide(superAdmin, r.id, yes(r))).resolves.toMatchObject({ status: 'APPROVED' });
  });

  it('keeps a super admin as the fallback', async () => {
    const { svc } = make({ owners: [OWNER], assistant: ASV });
    const r = await svc.submit(staff, APPLY);
    await expect(svc.decide(superAdmin, r.id, yes(r))).resolves.toMatchObject({
      status: 'APPROVED',
      decidedBy: 'sa-1',
    });
  });

  // A lookup that failed is not "company depot": that reading would hand the decision to the
  // assistant supervisor or head office exactly when the system cannot tell whose the depot is.
  it('refuses everybody while depot-service cannot say whose the depot is', async () => {
    const { svc, repo, created } = make({ owners: 'THROW', assistant: ASV });
    const r = await svc.submit(staff, APPLY);
    for (const user of [asv, owner, superAdmin]) {
      await expect(svc.decide(user, r.id, yes(r))).rejects.toBeInstanceOf(ServiceUnavailableException);
    }
    expect(repo.rows[0]!.status).toBe('PENDING');
    expect(created).toHaveLength(0);
  });

  it('counts a franchise depot in its owner\'s inbox, and in nobody else\'s', async () => {
    const { svc, repo } = make({ owners: [OWNER], assistant: ASV });
    await repo.create({ employeeId: 'emp-1', depotId: DEPOT_A, amount: 100000, reason: 'a' });
    await repo.create({ employeeId: 'emp-2', depotId: DEPOT_A, amount: 100000, reason: 'b' });
    await expect(svc.decidableCount(owner)).resolves.toEqual({ total: 2 });
    // The assistant recorded for the depot does not decide there, so it is not their queue.
    await expect(svc.decidableCount(asv)).resolves.toEqual({ total: 0 });
    await expect(svc.decidableSummary('mgr-account-1', undefined)).resolves.toMatchObject({ count: 0 });
  });

  it('the inbox count fails closed too', async () => {
    const { svc, repo } = make({ owners: 'THROW', assistant: ASV });
    await repo.create({ employeeId: 'emp-1', depotId: DEPOT_A, amount: 100000, reason: 'a' });
    await expect(svc.decidableCount(owner)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe('LoanRequestService.decidableCount', () => {
  async function seed(repo: FakeRepo) {
    await repo.create({ employeeId: 'emp-1', depotId: DEPOT_A, amount: 100000, reason: 'a' });
    await repo.create({ employeeId: 'emp-2', depotId: DEPOT_A, amount: 100000, reason: 'b' });
    // the caller's own request: never theirs to decide
    await repo.create({ employeeId: 'emp-asv', depotId: DEPOT_A, amount: 100000, reason: 'mine' });
  }

  it("counts a depot's requests for its own assistant supervisor, never their own", async () => {
    const { svc, repo } = make({ assistant: ASV });
    await seed(repo);
    await expect(svc.decidableCount(asv)).resolves.toEqual({ total: 2 });
  });

  it('counts none where another assistant decides (K2: decide would answer 403)', async () => {
    const { svc, repo } = make({ assistant: 'someone-else' });
    await seed(repo);
    await expect(svc.decidableCount(asv)).resolves.toEqual({ total: 0 });
  });

  it('counts a depot with no assistant recorded for whoever reaches it', async () => {
    const { svc, repo } = make({ assistant: null });
    await seed(repo);
    await expect(svc.decidableCount(asv)).resolves.toEqual({ total: 2 });
  });

  it('fails closed when depot-service cannot say who decides', async () => {
    const { svc, repo } = make({ assistant: 'THROW' });
    await seed(repo);
    await expect(svc.decidableCount(asv)).rejects.toThrow();
  });

  it('counts only PENDING requests', async () => {
    const { svc, repo } = make({ assistant: ASV });
    const done = await repo.create({ employeeId: 'emp-1', depotId: DEPOT_A, amount: 1, reason: 'x' });
    repo.rows.find((r) => r.id === done.id)!.status = 'REJECTED' as never;
    await expect(svc.decidableCount(asv)).resolves.toEqual({ total: 0 });
  });
});

/** HD-11: the same rule for the AI web's Command Center, with the oldest request's time. */
describe('LoanRequestService.decidableSummary', () => {
  const DEPOT_C = '33333333-3333-3333-3333-333333333333';
  const OLD = new Date('2026-11-01T00:00:00.000Z');

  it('reads the oldest decidable request across every depot it counts', async () => {
    const { svc, repo } = make({ assistant: ASV });
    await repo.create({ employeeId: 'emp-1', depotId: DEPOT_A, amount: 1, reason: 'a' });
    await repo.create({ employeeId: 'emp-2', depotId: DEPOT_B, amount: 1, reason: 'b' });
    await repo.create({ employeeId: 'emp-3', depotId: DEPOT_C, amount: 1, reason: 'c' });
    await repo.create({ employeeId: 'emp-asv', depotId: DEPOT_C, amount: 1, reason: 'mine' });
    // The second depot's request is the oldest; the first and third are recent.
    repo.rows[1]!.createdAt = OLD;
    await expect(svc.decidableSummary(ASV, undefined)).resolves.toEqual({ count: 3, oldestAt: OLD });
  });

  it('asks about every depot at once, not one after another', async () => {
    const { svc, repo, lookups } = make({ assistant: ASV });
    await repo.create({ employeeId: 'emp-1', depotId: DEPOT_A, amount: 1, reason: 'a' });
    await repo.create({ employeeId: 'emp-2', depotId: DEPOT_B, amount: 1, reason: 'b' });
    await repo.create({ employeeId: 'emp-3', depotId: DEPOT_C, amount: 1, reason: 'c' });
    await svc.decidableSummary(ASV, undefined);
    expect(lookups.peak).toBe(3);
  });

  it('answers the N oldest items of exactly the counted depots, titled by kind only, never the reason', async () => {
    const { svc, repo } = make({ assistant: ASV });
    await repo.create({ employeeId: 'emp-1', depotId: DEPOT_A, amount: 1500, reason: 'hubungi 081234567890' });
    await repo.create({ employeeId: 'emp-2', depotId: DEPOT_B, amount: 2500, reason: 'b' });
    await repo.create({ employeeId: 'emp-asv', depotId: DEPOT_B, amount: 9, reason: 'mine' });
    repo.rows[1]!.createdAt = OLD;
    const out = await svc.decidableSummary(ASV, undefined, 1);
    expect(out.count).toBe(2);
    expect(out.items).toEqual([
      { id: repo.rows[1]!.id, title: 'Pengajuan kasbon', amountRp: 2500, requesterRole: null, createdAt: OLD.toISOString(), depotId: DEPOT_B, href: '/hr/loans/requests' },
    ]);
    expect(JSON.stringify(out)).not.toContain('0812');
    expect('items' in (await svc.decidableSummary(ASV, undefined))).toBe(false);
  });

  it('asks for no items when no depot is this person to decide', async () => {
    const { svc, repo } = make({ assistant: 'someone-else' });
    await repo.create({ employeeId: 'emp-1', depotId: DEPOT_A, amount: 1, reason: 'a' });
    await expect(svc.decidableSummary(ASV, undefined, 3)).resolves.toEqual({ count: 0, oldestAt: null, items: [] });
  });

  it('answers nothing for depots another assistant decides, held to the depots given', async () => {
    const { svc, repo } = make({ assistant: 'someone-else' });
    await repo.create({ employeeId: 'emp-1', depotId: DEPOT_A, amount: 1, reason: 'a' });
    await repo.create({ employeeId: 'emp-2', depotId: DEPOT_B, amount: 1, reason: 'b' });
    await expect(svc.decidableSummary(ASV, [DEPOT_A])).resolves.toEqual({ count: 0, oldestAt: null });
  });
});
