import { randomUUID } from 'node:crypto';

import { LeavePrismaRepository } from '../../src/infrastructure/prisma/leave.prisma.repository';
import { LoanRequestPrismaRepository } from '../../src/infrastructure/prisma/loan-request.prisma.repository';
import { describeRace, freshPrisma, race } from './db';

describeRace('hr on real Postgres — concurrent deciders', () => {
  let drop: () => Promise<void>;
  let prisma: Awaited<ReturnType<typeof freshPrisma>>['prisma'];
  let loanRequests: LoanRequestPrismaRepository;
  let leave: LeavePrismaRepository;

  beforeAll(async () => {
    const db = await freshPrisma();
    drop = db.drop;
    prisma = db.prisma;
    loanRequests = new LoanRequestPrismaRepository(prisma as never);
    leave = new LeavePrismaRepository(prisma as never);
  });
  afterAll(async () => drop?.());

  const employee = () =>
    prisma.employee.create({
      data: {
        employeeCode: `E-${randomUUID().slice(0, 8)}`,
        fullName: 'Budi',
        phone: '0811',
        position: 'Kasir',
        employmentStatus: 'PERMANENT',
        joinDate: new Date('2026-01-01'),
        salaryType: 'MONTHLY',
        monthlyRate: 5_000_000,
      },
    });

  it('twenty approvers of one kasbon request: exactly one wins the decision', async () => {
    const emp = await employee();
    const request = await prisma.loanRequest.create({
      data: { employeeId: emp.id, depotId: randomUUID(), amount: 500_000, reason: 'sekolah' },
    });

    const results = await race(
      Array.from({ length: 20 }, () => () =>
        loanRequests.decide(request.id, {
          status: 'APPROVED',
          decidedBy: randomUUID(),
          decisionNote: null,
          loanId: null,
        }),
      ),
    );

    const winners = results.filter((r) => (r as PromiseFulfilledResult<unknown>).value);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    // Only the winner goes on to create a loan; the other nineteen get null and create none.
    expect(winners).toHaveLength(1);
  });

  it('twenty HR approvers of one leave request: exactly one wins the decision', async () => {
    const emp = await employee();
    const request = await prisma.leaveRequest.create({
      data: {
        employeeId: emp.id,
        type: 'ANNUAL',
        startDate: new Date('2026-07-06'),
        endDate: new Date('2026-07-10'),
        workingDays: 5,
        reason: 'x',
        status: 'PENDING_HR',
      },
    });

    const results = await race(
      Array.from({ length: 20 }, () => () =>
        leave.decide(request.id, 'PENDING_HR', { status: 'APPROVED', hrDecidedBy: randomUUID() }),
      ),
    );

    expect(results.filter((r) => (r as PromiseFulfilledResult<unknown>).value)).toHaveLength(1);
  });

  // HR-8: the overlap check and the insert are one step behind a lock on the employee. Read and
  // write apart, N submits racing each saw "nothing in the way" and every one of them landed.
  it('twenty overlapping submits of one employee: exactly one lands', async () => {
    const emp = await employee();
    const request = (start: string, end: string) => ({
      employeeId: emp.id,
      depotId: null,
      type: 'ANNUAL' as const,
      startDate: new Date(start),
      endDate: new Date(end),
      workingDays: 5,
      reason: 'x',
      attachmentUrl: null,
    });
    const holding = ['PENDING_MANAGER', 'PENDING_HR', 'APPROVED'] as const;

    const results = await race(
      Array.from({ length: 20 }, (_, i) => () =>
        // Every range shares 8 July, so each overlaps every other.
        leave.createUnlessOverlapping(
          request(`2026-07-0${(i % 3) + 6}`, `2026-07-${i % 2 ? '10' : '12'}`),
          holding,
        ),
      ),
    );

    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    const landed = results.filter((r) => (r as PromiseFulfilledResult<unknown>).value);
    expect(landed).toHaveLength(1);
    expect(await prisma.leaveRequest.count({ where: { employeeId: emp.id } })).toBe(1);

    // Ranges that do not touch are not blocked by the lock: it only serialises, it never refuses.
    const apart = await race(
      [18, 20, 22].map((day) => () =>
        leave.createUnlessOverlapping(request(`2026-07-${day}`, `2026-07-${day}`), holding),
      ),
    );
    expect(apart.every((r) => (r as PromiseFulfilledResult<unknown>).value)).toBe(true);
  });

  it('two overlapping leaves approved at once: exactly one is approved', async () => {
    const emp = await employee();
    const pending = (start: string, end: string) =>
      prisma.leaveRequest.create({
        data: {
          employeeId: emp.id,
          type: 'SICK',
          startDate: new Date(start),
          endDate: new Date(end),
          workingDays: 3,
          reason: 'x',
          status: 'PENDING_HR',
        },
      });
    const first = await pending('2026-08-03', '2026-08-05');
    const second = await pending('2026-08-05', '2026-08-07');

    const results = await race(
      [first, second].map((r) => () =>
        leave.approve(r.id, 'PENDING_HR', { status: 'APPROVED', hrDecidedBy: randomUUID() }, []),
      ),
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(await prisma.leaveRequest.count({ where: { employeeId: emp.id, status: 'APPROVED' } })).toBe(1);
  });

  it('approvals racing for the last days of a quota never overflow it', async () => {
    for (let round = 0; round < 5; round++) {
      const emp = await employee();
      await leave.ensureBalance(emp.id, 2026, 12);

      // Ten approvals of 5 days each against a 12-day quota: at most two can fit.
      const results = await race(
        Array.from({ length: 10 }, () => () => leave.claimUsedDays(emp.id, 2026, 5)),
      );

      const claimed = results.filter((r) => (r as PromiseFulfilledResult<boolean>).value);
      expect(claimed).toHaveLength(2);
      const balance = (await leave.findBalance(emp.id, 2026))!;
      expect(balance.usedDays).toBe(10);
      expect(balance.usedDays).toBeLessThanOrEqual(balance.quotaDays);
    }
  });

  it('releasing claimed days never takes usedDays below zero', async () => {
    const emp = await employee();
    await leave.ensureBalance(emp.id, 2026, 12);
    await leave.claimUsedDays(emp.id, 2026, 3);

    await leave.releaseUsedDays(emp.id, 2026, 10);

    expect((await leave.findBalance(emp.id, 2026))!.usedDays).toBe(0);
  });
});
