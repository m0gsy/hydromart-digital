import { INestApplication, ServiceUnavailableException, VersioningType } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { loadDepotOverrides } from '@hydromart/access';
import { AllExceptionsFilter, GlobalValidationPipe } from '@hydromart/platform';

import {
  HeldPunchFilter,
  LeavePendingFilter,
  PENDING_APPROVALS_READER,
  PendingSummary,
} from '../../src/application/ports/pending-approvals.reader';
import { SUPERVISION_PORT } from '../../src/application/ports/supervision.port';
import { EmployeeService } from '../../src/application/services/employee.service';
import { LoanRequestService } from '../../src/application/services/loan-request.service';
import { PendingApprovalsPrismaReader } from '../../src/infrastructure/prisma/pending-approvals.prisma.reader';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { PendingApprovalsController } from '../../src/modules/pending-approvals.controller';

const INTERNAL_KEY = 'test-internal-service-key-01';
const ACTOR = '11111111-1111-4111-8111-111111111111';
const D1 = '22222222-2222-4222-8222-222222222222';
const D2 = '33333333-3333-4333-8333-333333333333';
const OLDEST = new Date('2026-11-20T01:02:03.000Z');

/**
 * HD-11 over HTTP, with the real internal-key guard and validation pipe: leave at the stage the
 * person decides (never their own), and kasbon by the K1/K2 rule the decision inbox already uses.
 */
describe('Pending approvals, internal (HTTP)', () => {
  let app: INestApplication;
  const leave = jest.fn<Promise<PendingSummary>, [LeavePendingFilter]>(async () => ({
    count: 2,
    oldestAt: OLDEST,
  }));
  const decidableSummary = jest.fn<Promise<PendingSummary>, [string, readonly string[] | undefined, number | undefined]>(
    async () => ({ count: 1, oldestAt: null }),
  );
  const heldPunches = jest.fn<Promise<PendingSummary>, [HeldPunchFilter]>(async () => ({
    count: 23,
    oldestAt: OLDEST,
  }));
  let employee: { id: string } | null = { id: 'emp-me' };
  const leaveDepots = jest.fn<Promise<string[]>, [readonly string[] | undefined]>(async () => []);
  const supervision = {
    franchiseOwnersOf: jest.fn(async (_depotId: string): Promise<string[] | null> => null),
    assistantOfDepot: jest.fn(async (_depotId: string): Promise<string | null> => null),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => ({ INTERNAL_SERVICE_KEY: INTERNAL_KEY })],
        }),
      ],
      controllers: [PendingApprovalsController],
      providers: [
        { provide: PENDING_APPROVALS_READER, useValue: { leave, heldPunches, leaveDepots } },
        { provide: SUPERVISION_PORT, useValue: supervision },
        { provide: EmployeeService, useValue: { findByAuthSubjectId: async () => employee } },
        { provide: LoanRequestService, useValue: { decidableSummary } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.useGlobalPipes(new GlobalValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  const get = (path: string, key: string | null = INTERNAL_KEY) => {
    const req = request(app.getHttpServer()).get(`/api/v1/pending-approvals/internal/${path}`);
    return key ? req.set('x-internal-key', key) : req;
  };

  it('counts stage 1 for a manager, within their depots, never their own application', async () => {
    const res = await get(`leave?actorId=${ACTOR}&role=MANAGER&depotIds=${D1}`).expect(200);
    expect(res.body).toEqual({ count: 2, oldestAt: OLDEST.toISOString() });
    expect(leave).toHaveBeenCalledTimes(1);
    expect(leave).toHaveBeenLastCalledWith({
      status: 'PENDING_MANAGER',
      depotIds: [D1],
      notDepotIds: [],
      unlessApplicants: [],
      notEmployeeId: 'emp-me',
      notManagerDecidedBy: null,
      items: undefined,
    });
  });

  // Owner decision 2027-01-01: a company depot's leave is its assistant supervisor's alone.
  it('leaves out the depots whose assistant supervisor decides, except for that assistant', async () => {
    const D3 = '55555555-5555-4555-8555-555555555555';
    leaveDepots.mockResolvedValue([D1, D2, D3]);
    // D1 has the person asking as its assistant, D2 somebody else, D3 is a franchise.
    supervision.assistantOfDepot.mockImplementation(async (d) => (d === D1 ? ACTOR : 'asv-other'));
    supervision.franchiseOwnersOf.mockImplementation(async (d) => (d === D3 ? ['owner-1'] : null));
    try {
      await get(`leave?actorId=${ACTOR}&role=HR`).expect(200);
      expect(leave).toHaveBeenLastCalledWith(expect.objectContaining({ notDepotIds: [D2], unlessApplicants: ['asv-other'] }));
      expect(leaveDepots).toHaveBeenLastCalledWith(undefined);
      supervision.assistantOfDepot.mockRejectedValue(new ServiceUnavailableException('x'));
      await get(`leave?actorId=${ACTOR}&role=HR`).expect(503);
    } finally {
      leaveDepots.mockResolvedValue([]);
      supervision.assistantOfDepot.mockReset().mockResolvedValue(null);
      supervision.franchiseOwnersOf.mockReset().mockResolvedValue(null);
    }
  });

  it('counts only stage 2 for head office (hrAdmin without leaveApprove), never one they signed at stage 1', async () => {
    employee = null;
    leave.mockClear();
    await get(`leave?actorId=${ACTOR}&role=HEAD_OFFICE`).expect(200);
    employee = { id: 'emp-me' };
    expect(leave).toHaveBeenCalledTimes(1);
    expect(leave).toHaveBeenLastCalledWith({
      status: 'PENDING_HR',
      depotIds: undefined,
      notDepotIds: [],
      unlessApplicants: [],
      notEmployeeId: null,
      notManagerDecidedBy: ACTOR,
      items: undefined,
    });
  });

  it('counts BOTH stages for HR, who decides either, and sums them with the earliest oldestAt', async () => {
    const earlier = new Date('2026-11-01T00:00:00.000Z');
    leave.mockClear();
    leave.mockResolvedValueOnce({ count: 1, oldestAt: OLDEST }).mockResolvedValueOnce({ count: 4, oldestAt: earlier });
    const res = await get(`leave?actorId=${ACTOR}&role=HR`).expect(200);
    expect(res.body).toEqual({ count: 5, oldestAt: earlier.toISOString() });
    expect(leave.mock.calls.map(([f]) => f.status)).toEqual(['PENDING_MANAGER', 'PENDING_HR']);
    leave.mockResolvedValueOnce({ count: 1, oldestAt: earlier }).mockResolvedValueOnce({ count: 0, oldestAt: null });
    const again = await get(`leave?actorId=${ACTOR}&role=HR`).expect(200);
    expect(again.body).toEqual({ count: 1, oldestAt: earlier.toISOString() });
  });

  it('counts each item once, and never a stage-2 item the same person signed at stage 1', async () => {
    const other = '44444444-4444-4444-8444-444444444444';
    const rows = [
      { status: 'PENDING_MANAGER', managerDecidedBy: null, at: OLDEST },
      { status: 'PENDING_HR', managerDecidedBy: ACTOR, at: new Date('2026-10-01T00:00:00.000Z') },
      { status: 'PENDING_HR', managerDecidedBy: other, at: new Date('2026-10-05T00:00:00.000Z') },
    ];
    leave.mockImplementation(async (f) => {
      const hit = rows.filter(
        (r) => r.status === f.status && (f.notManagerDecidedBy === null || r.managerDecidedBy !== f.notManagerDecidedBy),
      );
      return { count: hit.length, oldestAt: hit.map((r) => r.at).sort((a, b) => a.getTime() - b.getTime())[0] ?? null };
    });
    try {
      const res = await get(`leave?actorId=${ACTOR}&role=HR`).expect(200);
      // Three rows, one signed by this person at stage 1: two wait for them, each counted once.
      expect(res.body).toEqual({ count: 2, oldestAt: '2026-10-05T00:00:00.000Z' });
    } finally {
      leave.mockImplementation(async () => ({ count: 2, oldestAt: OLDEST }));
    }
  });

  it('asks nothing for a stage the person does not hold, or holds only where a depot is denied', async () => {
    leave.mockClear();
    const none = await get(`leave?actorId=${ACTOR}&role=KEPALA_DEPOT`).expect(200);
    expect(none.body).toEqual({ count: 0, oldestAt: null });
    expect(leave).not.toHaveBeenCalled();
    loadDepotOverrides([{ capability: 'leaveApprove', roleKey: 'MANAGER', depotId: D1, effect: 'DENY' }]);
    try {
      await get(`leave?actorId=${ACTOR}&role=MANAGER&depotIds=${D1},${D2}`).expect(200);
      expect(leave).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'PENDING_MANAGER', depotIds: [D2] }));
      leave.mockClear();
      await get(`leave?actorId=${ACTOR}&role=MANAGER&depotIds=${D1}`).expect(200);
      expect(leave).not.toHaveBeenCalled();
    } finally {
      loadDepotOverrides([]);
    }
  });

  // The morning summary only: punches held PENDING are decided by whoever holds hrAdmin, at the depots they hold
  // it for, and never by the person whose day it is (HR-1).
  it('counts held punches for HR, never the day of the person asking', async () => {
    const res = await get(`held-punches?actorId=${ACTOR}&role=HR`).expect(200);
    expect(res.body).toEqual({ count: 23, oldestAt: OLDEST.toISOString() });
    expect(heldPunches).toHaveBeenLastCalledWith({ depotIds: undefined, notEmployeeId: 'emp-me' });
    employee = null; // an approver with no employee record of their own is normal (head office)
    try {
      await get(`held-punches?actorId=${ACTOR}&role=DIREKTUR`).expect(200);
      expect(heldPunches).toHaveBeenLastCalledWith({ depotIds: undefined, notEmployeeId: null });
    } finally {
      employee = { id: 'emp-me' };
    }
  });

  it('asks nothing about held punches for a role that does not hold hrAdmin, or only where a depot is denied', async () => {
    heldPunches.mockClear();
    const none = await get(`held-punches?actorId=${ACTOR}&role=FINANCE`).expect(200);
    expect(none.body).toEqual({ count: 0, oldestAt: null });
    expect(heldPunches).not.toHaveBeenCalled();
    // A manager holds hrAdmin in the live settings; here the default says no, so grant it per depot.
    loadDepotOverrides([{ capability: 'hrAdmin', roleKey: 'MANAGER', depotId: D1, effect: 'GRANT' }]);
    try {
      await get(`held-punches?actorId=${ACTOR}&role=MANAGER&depotIds=${D1},${D2}`).expect(200);
      expect(heldPunches).toHaveBeenLastCalledWith(expect.objectContaining({ depotIds: [D1] }));
    } finally {
      loadDepotOverrides([]);
    }
  });

  it('answers kasbon with the decision inbox rule, for the depots given', async () => {
    const res = await get(`kasbon?actorId=${ACTOR}&role=ASSISTANT_SUPERVISOR&depotIds=${D1}&depotIds=${D1}`).expect(200);
    expect(res.body).toEqual({ count: 1, oldestAt: null });
    expect(decidableSummary).toHaveBeenLastCalledWith(ACTOR, [D1, D1], undefined);
  });

  it('passes items=N to both leave stages and kasbon, merges the stages oldest first, and refuses 0 and 11', async () => {
    const mk = (id: string, createdAt: string) => ({
      id, title: 'Cuti tahunan, 2 hari kerja', amountRp: null, requesterRole: null, createdAt, depotId: D1, href: '/hr/leave',
    });
    leave.mockClear();
    leave
      .mockResolvedValueOnce({ count: 2, oldestAt: OLDEST, items: [mk('b', '2026-11-05T00:00:00.000Z'), mk('d', '2026-11-09T00:00:00.000Z')] })
      .mockResolvedValueOnce({ count: 2, oldestAt: OLDEST, items: [mk('a', '2026-11-05T00:00:00.000Z'), mk('c', '2026-11-06T00:00:00.000Z')] });
    const res = await get(`leave?actorId=${ACTOR}&role=HR&items=3`).expect(200);
    expect(res.body.count).toBe(4);
    expect(res.body.items.map((i: { id: string }) => i.id)).toEqual(['a', 'b', 'c']);
    expect(leave.mock.calls.every(([f]) => f.items === 3)).toBe(true);
    // A stage with no items array (nothing waits there) merges as empty.
    leave.mockResolvedValueOnce({ count: 0, oldestAt: null }).mockResolvedValueOnce({ count: 0, oldestAt: null });
    expect((await get(`leave?actorId=${ACTOR}&role=HR&items=3`).expect(200)).body.items).toEqual([]);
    await get(`kasbon?actorId=${ACTOR}&role=ASSISTANT_SUPERVISOR&items=2`).expect(200);
    expect(decidableSummary).toHaveBeenLastCalledWith(ACTOR, undefined, 2);
    // Without items, the answer has no items key.
    expect(Object.keys((await get(`leave?actorId=${ACTOR}&role=HR`).expect(200)).body)).toEqual(['count', 'oldestAt']);
    for (const bad of ['0', '11', 'x', '1.5']) await get(`leave?actorId=${ACTOR}&role=HR&items=${bad}`).expect(400);
  });

  it('turns away a call without the internal key, and a query of the wrong shape', async () => {
    await get(`kasbon?actorId=${ACTOR}&role=MANAGER`, null).expect(401);
    await get(`kasbon?actorId=${ACTOR}&role=MANAGER`, 'wrong-key').expect(401);
    await get(`leave?role=MANAGER`).expect(400);
    await get(`leave?actorId=${ACTOR}&role=MANAGER&depotIds=`).expect(400);
    await get(`leave?actorId=${ACTOR}&role=MANAGER&depotIds=nope`).expect(400);
  });
});

describe('PendingApprovalsPrismaReader', () => {
  const aggregate = jest.fn(async () => ({ _count: { _all: 6 }, _min: { createdAt: OLDEST } }));
  const reader = new PendingApprovalsPrismaReader({ leaveRequest: { aggregate } } as unknown as PrismaService);

  it('counts one stage, held to the depots given, without the asker and their stage-1 signature', async () => {
    await expect(
      reader.leave({ status: 'PENDING_HR', depotIds: [D1], notEmployeeId: 'emp-me', notManagerDecidedBy: ACTOR }),
    ).resolves.toEqual({ count: 6, oldestAt: OLDEST });
    expect(aggregate).toHaveBeenLastCalledWith({
      where: {
        status: 'PENDING_HR',
        depotId: { in: [D1] },
        employeeId: { not: 'emp-me' },
        OR: [{ managerDecidedBy: null }, { managerDecidedBy: { not: ACTOR } }],
      },
      _count: { _all: true },
      _min: { createdAt: true },
    });
    await reader.leave({ status: 'PENDING_MANAGER', depotIds: undefined, notEmployeeId: null, notManagerDecidedBy: null });
    expect(aggregate).toHaveBeenLastCalledWith({
      where: { status: 'PENDING_MANAGER' },
      _count: { _all: true },
      _min: { createdAt: true },
    });
  });
});

describe('PendingApprovalsPrismaReader depots somebody else decides', () => {
  const aggregate = jest.fn(async () => ({ _count: { _all: 1 }, _min: { createdAt: OLDEST } }));
  const findMany = jest.fn(async () => [{ depotId: D1 }, { depotId: null }, { depotId: D2 }]);
  const reader = new PendingApprovalsPrismaReader({ leaveRequest: { aggregate, findMany } } as unknown as PrismaService);

  it('leaves those depots out, but keeps an application of no depot and the assistants’ own', async () => {
    await reader.leave({ status: 'PENDING_HR', depotIds: undefined, notDepotIds: [D2], unlessApplicants: ['asv-2'], notEmployeeId: null, notManagerDecidedBy: ACTOR });
    expect(aggregate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          status: 'PENDING_HR',
          AND: [{ OR: [{ depotId: null }, { depotId: { notIn: [D2] } }, { employee: { authSubjectId: { in: ['asv-2'] } } }] }],
          OR: [{ managerDecidedBy: null }, { managerDecidedBy: { not: ACTOR } }],
        },
      }),
    );
  });

  it('names each depot with leave waiting once, and no null', async () => {
    await expect(reader.leaveDepots([D1, D2])).resolves.toEqual([D1, D2]);
    expect(findMany).toHaveBeenLastCalledWith({
      where: { status: { in: ['PENDING_MANAGER', 'PENDING_HR'] }, depotId: { in: [D1, D2] } },
      distinct: ['depotId'],
      select: { depotId: true },
    });
    await reader.leaveDepots(undefined);
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { status: { in: ['PENDING_MANAGER', 'PENDING_HR'] } } }),
    );
  });
});

describe('PendingApprovalsPrismaReader held punches', () => {
  const aggregate = jest.fn(async () => ({ _count: { _all: 23 }, _min: { updatedAt: OLDEST } }));
  const reader = new PendingApprovalsPrismaReader({ attendance: { aggregate } } as unknown as PrismaService);

  it('counts the punches still PENDING, held to the depots given and without the own punches of the person asking', async () => {
    await expect(reader.heldPunches({ depotIds: [D1], notEmployeeId: 'emp-me' })).resolves.toEqual({
      count: 23,
      oldestAt: OLDEST,
    });
    expect(aggregate).toHaveBeenLastCalledWith({
      where: { status: 'PENDING', depotId: { in: [D1] }, employeeId: { not: 'emp-me' } },
      _count: { _all: true },
      _min: { updatedAt: true },
    });
    await reader.heldPunches({ depotIds: undefined, notEmployeeId: null });
    expect(aggregate).toHaveBeenLastCalledWith({
      where: { status: 'PENDING' },
      _count: { _all: true },
      _min: { updatedAt: true },
    });
  });
});

describe('PendingApprovalsPrismaReader items (HD-AK3a)', () => {
  const T1 = new Date('2026-11-20T01:02:03.000Z');
  const aggregate = jest.fn(async () => ({ _count: { _all: 6 }, _min: { createdAt: T1 } }));
  const findMany = jest.fn(async () => [
    { id: 'l1', depotId: D1, type: 'SICK', workingDays: 2, createdAt: T1 },
  ]);
  const reader = new PendingApprovalsPrismaReader({ leaveRequest: { aggregate, findMany } } as unknown as PrismaService);

  it('answers the same set as the count, titled from type and days only, never the reason', async () => {
    const filter = { status: 'PENDING_MANAGER', depotIds: [D1], notEmployeeId: 'emp-me', notManagerDecidedBy: null } as const;
    expect('items' in (await reader.leave(filter))).toBe(false);
    expect(findMany).not.toHaveBeenCalled();
    const out = await reader.leave({ ...filter, items: 2 });
    const where = { status: 'PENDING_MANAGER', depotId: { in: [D1] }, employeeId: { not: 'emp-me' } };
    expect(aggregate).toHaveBeenLastCalledWith(expect.objectContaining({ where }));
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 2 }),
    );
    expect(out.items).toEqual([
      { id: 'l1', title: 'Cuti sakit, 2 hari kerja', amountRp: null, requesterRole: null, createdAt: T1.toISOString(), depotId: D1, href: '/hr/leave' },
    ]);
  });
});
