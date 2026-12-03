import { INestApplication, VersioningType } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AllExceptionsFilter, GlobalValidationPipe } from '@hydromart/platform';

import { PendingApprovalsReader } from '../../src/application/ports/pending-approvals.reader';
import { PAYOUT_TOKENS } from '../../src/application/tokens';
import { envValidationSchema } from '../../src/config/env.validation';
import { PendingApprovalsPrismaReader } from '../../src/infrastructure/prisma/pending-approvals.prisma.reader';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { PayoutModule } from '../../src/modules/payout.module';

const INTERNAL_KEY = 'test-internal-service-key-01';
const ACTOR = '11111111-1111-4111-8111-111111111111';
const D1 = '22222222-2222-4222-8222-222222222222';
const OLDEST = new Date('2026-11-20T01:02:03.000Z');

/** HD-11 over HTTP: courier expense claims waiting for one reviewer, behind the internal key. */
describe('Pending approvals, internal (e2e)', () => {
  let app: INestApplication;
  const reader = {
    expenses: jest.fn<
      ReturnType<PendingApprovalsReader['expenses']>,
      [readonly string[] | undefined, number | undefined]
    >(async () => ({ count: 1, oldestAt: OLDEST })),
  };

  beforeAll(async () => {
    process.env.PAYOUT_DATABASE_URL = 'postgresql://u:p@localhost:5432/db?schema=public';
    process.env.JWT_ACCESS_SECRET = 'test-access-secret-that-is-long-enough-01';
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          validationSchema: envValidationSchema,
          validationOptions: { allowUnknown: true },
          load: [
            () => ({
              NODE_ENV: 'test',
              PAYOUT_SERVICE_PORT: 3016,
              PAYOUT_DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=public',
              JWT_ACCESS_SECRET: 'test-access-secret-that-is-long-enough-01',
              INTERNAL_SERVICE_KEY: INTERNAL_KEY,
              CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
              RATE_LIMIT_TTL_SECONDS: 60,
              RATE_LIMIT_MAX: 100,
            }),
          ],
        }),
        PayoutModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue({ onModuleInit: jest.fn(), onModuleDestroy: jest.fn() })
      .overrideProvider(PAYOUT_TOKENS.PendingApprovalsReader)
      .useValue(reader)
      .compile();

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

  const get = (query: string, key: string | null = INTERNAL_KEY) => {
    const req = request(app.getHttpServer()).get(`/api/v1/pending-approvals/internal/expenses?${query}`);
    return key ? req.set('x-internal-key', key) : req;
  };

  it("counts every amount for a manager too (above the ceiling they can still reject), held to their depots", async () => {
    const res = await get(`actorId=${ACTOR}&role=MANAGER&depotIds=${D1}`).expect(200);
    expect(res.body).toEqual({ count: 1, oldestAt: OLDEST.toISOString() });
    expect(reader.expenses).toHaveBeenLastCalledWith([D1], undefined);
  });

  it('counts across the network for finance', async () => {
    await get(`actorId=${ACTOR}&role=FINANCE`).expect(200);
    expect(reader.expenses).toHaveBeenLastCalledWith(undefined, undefined);
    await get(`actorId=${ACTOR}&role=FINANCE&depotIds=${D1}&depotIds=${D1}`).expect(200);
    expect(reader.expenses).toHaveBeenLastCalledWith([D1, D1], undefined);
  });

  it('passes items=N down, and refuses it outside 1..10', async () => {
    await get(`actorId=${ACTOR}&role=FINANCE&items=5`).expect(200);
    expect(reader.expenses).toHaveBeenLastCalledWith(undefined, 5);
    for (const bad of ['0', '11', 'x', '2.5']) await get(`actorId=${ACTOR}&role=FINANCE&items=${bad}`).expect(400);
  });

  it('turns away a call without the internal key, and a query of the wrong shape', async () => {
    await get(`actorId=${ACTOR}&role=MANAGER`, null).expect(401);
    await get(`role=MANAGER`).expect(400);
    await get(`actorId=${ACTOR}&role=MANAGER&depotIds=`).expect(400);
  });
});

describe('PendingApprovalsPrismaReader', () => {
  const aggregate = jest.fn(async () => ({ _count: { _all: 5 }, _min: { createdAt: OLDEST } }));
  const reader = new PendingApprovalsPrismaReader({ expenseClaim: { aggregate } } as unknown as PrismaService);

  it('counts PENDING claims within the depots it is given', async () => {
    await expect(reader.expenses([D1])).resolves.toEqual({ count: 5, oldestAt: OLDEST });
    expect(aggregate).toHaveBeenLastCalledWith({
      where: { status: 'PENDING', depotId: { in: [D1] } },
      _count: { _all: true },
      _min: { createdAt: true },
    });
    await reader.expenses(undefined);
    expect(aggregate).toHaveBeenLastCalledWith({
      where: { status: 'PENDING' },
      _count: { _all: true },
      _min: { createdAt: true },
    });
  });
});

describe('PendingApprovalsPrismaReader items (HD-AK3a)', () => {
  const aggregate = jest.fn(async () => ({ _count: { _all: 5 }, _min: { createdAt: OLDEST } }));
  const findMany = jest.fn();
  const reader = new PendingApprovalsPrismaReader({ expenseClaim: { aggregate, findMany } } as unknown as PrismaService);

  it('answers no items key and runs no extra query when items is absent', async () => {
    const out = await reader.expenses([D1]);
    expect('items' in out).toBe(false);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('answers the N oldest of the counted set, titled by category, never by the typed description', async () => {
    findMany.mockResolvedValue([
      { id: 'e1', depotId: D1, category: 'FUEL', amount: '75000', createdAt: OLDEST },
      { id: 'e2', depotId: null, category: 'OTHER', amount: '5000', createdAt: OLDEST },
    ]);
    const out = await reader.expenses([D1], 2);
    expect(findMany).toHaveBeenLastCalledWith({
      where: { status: 'PENDING', depotId: { in: [D1] } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 2,
      select: { id: true, depotId: true, category: true, amount: true, createdAt: true },
    });
    expect(out.items).toEqual([
      { id: 'e1', title: 'Klaim biaya bahan bakar', amountRp: 75000, requesterRole: 'KURIR', createdAt: OLDEST.toISOString(), depotId: D1, href: '/dashboard/expense-claims' },
      { id: 'e2', title: 'Klaim biaya lainnya', amountRp: 5000, requesterRole: 'KURIR', createdAt: OLDEST.toISOString(), depotId: null, href: '/dashboard/expense-claims' },
    ]);
    await reader.expenses(undefined, 1);
    expect(findMany.mock.calls.at(-1)![0].where).toEqual({ status: 'PENDING' });
  });
});
