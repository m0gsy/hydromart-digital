import { randomUUID } from 'node:crypto';
import { TOKEN_AUDIENCE, TOKEN_ISSUER } from '@hydromart/platform';

import { INestApplication, VersioningType } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AllExceptionsFilter, GlobalValidationPipe, Role } from '@hydromart/platform';

import { ForecastModule } from '../../src/modules/forecast.module';
import { FORECAST_TOKENS } from '../../src/application/tokens';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { envValidationSchema } from '../../src/config/env.validation';
import { FakeForecastRepository, FakeOrderFeed } from '../support/fakes';

const SECRET = 'test-access-secret-that-is-long-enough-01';
const INTERNAL_KEY = 'test-internal-service-key-01';

function ingestBody(overrides: Record<string, unknown> = {}) {
  return {
    orderId: randomUUID(),
    customerId: randomUUID(),
    depotId: randomUUID(),
    total: 85000,
    items: [
      { productId: randomUUID(), productName: 'Aqua 19L', sku: 'AQ19', unit: 'galon', quantity: 3 },
      {
        productId: randomUUID(),
        productName: 'Aqua 600ml',
        sku: 'AQ06',
        unit: 'botol',
        quantity: 5,
      },
    ],
    ...overrides,
  };
}

describe('Forecast HTTP flows (e2e)', () => {
  let app: INestApplication;
  let repo: FakeForecastRepository;
  let feed: FakeOrderFeed;
  // F-019: the churn list leaves out whoever limits the use of their data; auth-service is not in this test.
  const restricted = jest.fn().mockResolvedValue(new Set<string>());
  let signStaff: (role: Role, depotId?: string | null) => string;
  let managerToken: string;
  let customerToken: string;
  let superAdminToken: string;
  let marketingToken: string;
  let operatorToken: string;

  beforeAll(async () => {
    // Joi's validationSchema validates raw process.env, not the `load()` factory below —
    // so every required key must be seeded here too (and INTERNAL_SERVICE_KEY defaults to ''
    // → the guard would fail closed), or ConfigModule.forRoot throws before compile.
    process.env.INTERNAL_SERVICE_KEY = INTERNAL_KEY;
    process.env.JWT_ACCESS_SECRET = SECRET;
    process.env.FORECAST_DATABASE_URL = 'postgresql://u:p@localhost:5432/db?schema=public';

    repo = new FakeForecastRepository();
    feed = new FakeOrderFeed();

    // PR-J: the settings slice reads its own table on the first request. An empty result
    // means "no override anywhere", which resolves every key to its env default — today's
    // behaviour, and what every assertion below still expects.
    const prismaStub = {
      onModuleInit: jest.fn(),
      onModuleDestroy: jest.fn(),
      serviceSetting: { findMany: jest.fn().mockResolvedValue([]) },
    };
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
              FORECAST_SERVICE_PORT: 3014,
              FORECAST_DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=public',
              JWT_ACCESS_SECRET: SECRET,
              INTERNAL_SERVICE_KEY: INTERNAL_KEY,
              ORDER_SERVICE_URL: 'http://localhost:3004',
              CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
              RATE_LIMIT_TTL_SECONDS: 60,
              RATE_LIMIT_MAX: 100,
            }),
          ],
        }),
        ForecastModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue(prismaStub)
      .overrideProvider(FORECAST_TOKENS.Repository)
      .useValue(repo)
      .overrideProvider(FORECAST_TOKENS.OrderFeed)
      .useValue(feed)
      .overrideProvider(FORECAST_TOKENS.RestrictedCustomers)
      .useValue(restricted)
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.useGlobalPipes(new GlobalValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();

    const secret = app.get(ConfigService).getOrThrow<string>('JWT_ACCESS_SECRET');
    const jwt = app.get(JwtService);
    // MANAGER is depot-locked by the platform DepotScopeGuard: a token acting on a specific
    // depotId must carry that depotId claim. Tests that hit a runtime depotId mint a bound token
    // via signStaff; the unbound managerToken is only for depot-agnostic routes (e.g. /sales).
    signStaff = (role, depotId) =>
      jwt.sign(
        { sub: randomUUID(), role, phone: '+62', depotId: depotId ?? null },
        { secret, issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE },
      );
    // A MANAGER covers a resolved SET of depots; with no hierarchy in this isolated stack the
    // guard falls back to the token depot, so the token must carry one (production always does).
    managerToken = signStaff(Role.MANAGER, randomUUID());
    customerToken = jwt.sign(
      { sub: randomUUID(), role: Role.CUSTOMER, phone: '+62' },
      { secret, issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE },
    );
    superAdminToken = jwt.sign(
      { sub: randomUUID(), role: Role.SUPER_ADMIN, phone: '+62' },
      { secret, issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE },
    );
    marketingToken = jwt.sign(
      { sub: randomUUID(), role: Role.MARKETING, phone: '+62' },
      { secret, issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE },
    );
    operatorToken = jwt.sign(
      { sub: randomUUID(), role: Role.KEPALA_DEPOT, phone: '+62' },
      { secret, issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE },
    );
  });

  afterAll(async () => {
    await app.close();
  });

  const server = () => app.getHttpServer();
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

  it('rejects ingest with no internal key (401) and a wrong key (401)', async () => {
    await request(server()).post('/api/v1/forecast/ingest').send(ingestBody()).expect(401);
    await request(server())
      .post('/api/v1/forecast/ingest')
      .set('x-internal-key', 'wrong-key')
      .send(ingestBody())
      .expect(401);
  });

  it('accepts ingest with the right internal key and makes the data queryable', async () => {
    const productId = randomUUID();
    const depotId = randomUUID();
    // Depot-locked manager may only query its own depot — bind the token to this depotId.
    const depotManagerToken = signStaff(Role.MANAGER, depotId);
    const body = ingestBody({
      depotId,
      items: [{ productId, productName: 'Aqua 19L', sku: 'AQ19', unit: 'galon', quantity: 4 }],
    });

    await request(server())
      .post('/api/v1/forecast/ingest')
      .set('x-internal-key', INTERNAL_KEY)
      .send(body)
      .expect(200);

    // FCS-01: history ends yesterday, so read it from the day after the ingest.
    jest.useFakeTimers({ now: Date.now() + 36 * 3_600_000, advanceTimers: true });
    try {
      const demand = await request(server())
        .get('/api/v1/forecast/demand')
        .query({ productId, depotId })
        .set(auth(depotManagerToken))
        .expect(200);
      expect(demand.body.productId).toBe(productId);
      expect(demand.body.name).toBe('Aqua 19L');
      expect(demand.body.predictedDaily.length).toBe(7); // default horizon

      const rollup = await request(server())
        .get(`/api/v1/forecast/depot/${depotId}`)
        .set(auth(depotManagerToken))
        .expect(200);
      expect(rollup.body.map((i: { productId: string }) => i.productId)).toContain(productId);
    } finally {
      jest.useRealTimers();
    }
  });

  it('gates demand + depot rollup to planning staff (403 customer, 401 anon)', async () => {
    const productId = randomUUID();
    const depotId = randomUUID();

    await request(server()).get('/api/v1/forecast/demand').query({ productId }).expect(401);
    await request(server())
      .get('/api/v1/forecast/demand')
      .query({ productId })
      .set(auth(customerToken))
      .expect(403);
    await request(server())
      .get(`/api/v1/forecast/depot/${depotId}`)
      .set(auth(customerToken))
      .expect(403);
  });

  it('rebuild is restricted to SUPER_ADMIN (403 customer) and pulls the order feed (200)', async () => {
    await request(server()).post('/api/v1/forecast/rebuild').set(auth(customerToken)).expect(403);
    // A planning role that is not SUPER_ADMIN is also rejected (method-level @Roles override).
    await request(server()).post('/api/v1/forecast/rebuild').set(auth(managerToken)).expect(403);

    const productId = randomUUID();
    const depotId = randomUUID();
    feed.orders = [
      {
        orderId: randomUUID(),
        customerId: randomUUID(),
        depotId,
        total: 40000,
        at: new Date(),
        items: [{ productId, productName: 'Vit 19L', sku: 'VIT19', unit: 'galon', quantity: 2 }],
      },
    ];

    const res = await request(server())
      .post('/api/v1/forecast/rebuild')
      .set(auth(superAdminToken))
      .expect(200);
    expect(res.body).toMatchObject({ ingested: 1, pages: 1 });

    const demand = await request(server())
      .get('/api/v1/forecast/demand')
      .query({ productId, depotId })
      .set(auth(superAdminToken))
      .expect(200);
    expect(demand.body.productId).toBe(productId);
  });

  it('sales forecast is gated to planning staff (200 manager, 403 customer)', async () => {
    const sales = await request(server())
      .get('/api/v1/forecast/sales')
      .set(auth(superAdminToken))
      .expect(200);
    expect(sales.body).toHaveProperty('predictedDaily');
    expect(sales.body.depotId).toBeNull(); // global when depotId omitted, for head office
    // FCT-2: a manager omitting the depot gets its own depot's forecast, not the network's.
    const own = await request(server())
      .get('/api/v1/forecast/sales')
      .set(auth(managerToken))
      .expect(200);
    expect(own.body.depotId).not.toBeNull();

    await request(server()).get('/api/v1/forecast/sales').set(auth(customerToken)).expect(403);
  });

  it('churn list is gated to CHURN_ROLES (200 marketing, 403 depot-operator, 403 customer)', async () => {
    const churn = await request(server())
      .get('/api/v1/forecast/churn')
      .set(auth(marketingToken))
      .expect(200);
    expect(churn.body).toHaveProperty('customers');
    expect(Array.isArray(churn.body.customers)).toBe(true);

    // KEPALA_DEPOT is a planning role but NOT in CHURN_ROLES → rejected by the method override.
    await request(server()).get('/api/v1/forecast/churn').set(auth(operatorToken)).expect(403);
    await request(server()).get('/api/v1/forecast/churn').set(auth(customerToken)).expect(403);
  });
});
