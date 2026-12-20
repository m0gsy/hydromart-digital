import { ConflictException } from '@nestjs/common';
import { validateSync } from 'class-validator';

import { PayrollService } from '../../src/application/services/payroll.service';
import { DepotAssignmentPrismaRepository } from '../../src/infrastructure/prisma/depot-assignment.prisma.repository';
import { ApprovePayrollDto } from '../../src/modules/dto/payroll.dto';

const hq = { sub: 'hr-1', role: 'HR' } as never;
const GENERATED = new Date('2026-10-02T03:00:00.000Z');
/** HR-3: what the approver's screen showed; here the slip has not moved since. */
const SEEN = GENERATED.toISOString();

function build(opts: { moved?: boolean; flag?: boolean; noGuard?: boolean }) {
  // HR-9: the approval is one write under the employee's pay lock, its kasbon guard run inside it.
  const approveUnderLock = jest.fn(
    async (id: string, _employeeId: string, _stamp: unknown, _seen: Date, guard: () => Promise<void>) => {
      await guard();
      return { id, status: 'APPROVED' };
    },
  );
  const repo = {
    findById: async () => ({
      id: 'p1', employeeId: 'e1', periodMonth: '2026-09', status: 'DRAFT', updatedAt: GENERATED,
      items: [],
    }),
    approveUnderLock,
  };
  const movedSince = jest.fn(async () => opts.moved === true);
  const ledger: Record<string, unknown> = { movedSince };
  if (opts.noGuard) delete ledger.movedSince;
  const svc = new PayrollService(
    repo as never,
    {} as never,
    {} as never,
    {} as never,
    { findByIdInternal: async () => ({ id: 'e1', depotId: 'd1', homeDepotId: 'd1' }), getById: async () => ({ id: 'e1' }) } as never,
    { depotAssignmentEnabled: opts.flag ?? true } as never,
    undefined, undefined, undefined, undefined, undefined, undefined,
    ledger as never,
  );
  return { svc, approveUnderLock, movedSince };
}

describe('approving a slip whose depot ledger moved after it was generated', () => {
  it('is refused with a way out: regenerate first', async () => {
    const { svc, approveUnderLock, movedSince } = build({ moved: true });
    await expect(svc.approve(hq, 'p1', SEEN)).rejects.toBeInstanceOf(ConflictException);
    await expect(svc.approve(hq, 'p1', SEEN)).rejects.toThrow(/Hitung ulang/);
    expect(approveUnderLock).not.toHaveBeenCalled();
    // asked about the days up to the END of the slip's month, since the slip was written
    expect(movedSince).toHaveBeenCalledWith('e1', GENERATED, new Date('2026-09-30T00:00:00.000Z'));
  });

  it('goes through when nothing moved', async () => {
    const { svc, approveUnderLock } = build({ moved: false });
    await expect(svc.approve(hq, 'p1', SEEN)).resolves.toMatchObject({ status: 'APPROVED' });
    // HR-3: and the write itself requires the version the approver saw.
    expect(approveUnderLock).toHaveBeenCalledWith(
      'p1',
      'e1',
      { approvedBy: 'hr-1', approvedAt: expect.any(Date) },
      GENERATED,
      expect.any(Function),
    );
  });

  it('is not asked at all with the feature off, or by a repository without the guard', async () => {
    const off = build({ moved: true, flag: false });
    await off.svc.approve(hq, 'p1', SEEN);
    expect(off.movedSince).not.toHaveBeenCalled();
    const bare = build({ moved: true, noGuard: true });
    await expect(bare.svc.approve(hq, 'p1', SEEN)).resolves.toBeDefined();
  });

  // HR-3: a regenerate keeps the slip DRAFT and gives it new numbers. The approver who opened the
  // slip before it is told so (409 STALE_WRITE), and the ledger question is not even reached.
  it('refuses the version the approver saw once the slip has been rewritten since', async () => {
    const { svc, approveUnderLock, movedSince } = build({ moved: false });
    await expect(svc.approve(hq, 'p1', '2026-10-02T02:59:00.000Z')).rejects.toMatchObject({
      code: 'STALE_WRITE',
      status: 409,
    });
    expect(approveUnderLock).not.toHaveBeenCalled();
    expect(movedSince).not.toHaveBeenCalled();
  });
});

// HR-3: the version is required on the route, not optional like the kasbon decision's.
describe('ApprovePayrollDto', () => {
  const failed = (seenUpdatedAt?: unknown) =>
    validateSync(Object.assign(new ApprovePayrollDto(), { seenUpdatedAt })).map((e) => e.property);

  it('requires an ISO 8601 seenUpdatedAt', () => {
    expect(failed()).toEqual(['seenUpdatedAt']);
    expect(failed('')).toEqual(['seenUpdatedAt']);
    expect(failed('kemarin')).toEqual(['seenUpdatedAt']);
    expect(failed(1_785_000_000_000)).toEqual(['seenUpdatedAt']);
  });

  it('accepts the timestamp the slip was shown with', () => {
    expect(failed('2026-10-02T03:00:00.000Z')).toEqual([]);
  });
});

describe('DepotAssignmentPrismaRepository.movedSince', () => {
  it('counts moves written after the slip that take effect inside its month', async () => {
    const count = jest.fn().mockResolvedValueOnce(2).mockResolvedValueOnce(0);
    const repo = new DepotAssignmentPrismaRepository({ employeeDepotMove: { count } } as never);
    const through = new Date('2026-09-30T00:00:00.000Z');
    await expect(repo.movedSince!('e1', GENERATED, through)).resolves.toBe(true);
    await expect(repo.movedSince!('e1', GENERATED, through)).resolves.toBe(false);
    expect(count.mock.calls[0][0]).toEqual({
      where: { employeeId: 'e1', createdAt: { gt: GENERATED }, effectiveDate: { lte: through } },
    });
  });
});
