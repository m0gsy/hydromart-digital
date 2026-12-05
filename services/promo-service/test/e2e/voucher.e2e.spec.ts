import { randomUUID } from 'node:crypto';
import { TOKEN_AUDIENCE, TOKEN_ISSUER } from '@hydromart/platform';

import { INestApplication, Logger, VersioningType } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AllExceptionsFilter, GlobalValidationPipe, Role } from '@hydromart/platform';

import { PromoModule } from '../../src/modules/promo.module';
import { PROMO_TOKENS } from '../../src/application/tokens';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { InMemoryPromotionRepository, InMemoryVoucherRepository } from '../support/fakes';

const SECRET = 'test-access-secret-that-is-long-enough-01';
const INTERNAL_KEY = 'test-internal-service-key-0123456789';

// What the stubbed order-service buyers port answers; each test sets it.
const buyers: { customerIds: string[]; truncated: boolean } = { customerIds: [], truncated: false };

describe('Voucher HTTP flows (e2e)', () => {
  let app: INestApplication;
  let marketingToken: string;
  let customerToken: string;

  beforeAll(async () => {
    // Joi validationSchema validates process.env and its default('') beats load(), so the
    // InternalAuthGuard would read a blank key. Seed process.env before ConfigModule compiles.
    process.env.INTERNAL_SERVICE_KEY = INTERNAL_KEY;
    const prismaStub = { onModuleInit: jest.fn(), onModuleDestroy: jest.fn() };
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              NODE_ENV: 'test',
              PROMO_SERVICE_PORT: 3010,
              PROMO_DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=public',
              JWT_ACCESS_SECRET: SECRET,
              CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
              RATE_LIMIT_TTL_SECONDS: 60,
              RATE_LIMIT_MAX: 100,
              INTERNAL_SERVICE_KEY: INTERNAL_KEY,
            }),
          ],
        }),
        PromoModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue(prismaStub)
      .overrideProvider(PROMO_TOKENS.VoucherRepository)
      .useValue(new InMemoryVoucherRepository())
      .overrideProvider(PROMO_TOKENS.AppGallonBuyers)
      .useValue({ find: async () => ({ ...buyers }) })
      .overrideProvider(PROMO_TOKENS.PromotionRepository)
      .useValue(new InMemoryPromotionRepository())
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.useGlobalPipes(new GlobalValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();

    const secret = app.get(ConfigService).getOrThrow<string>('JWT_ACCESS_SECRET');
    const jwt = app.get(JwtService);
    marketingToken = jwt.sign(
      { sub: randomUUID(), role: Role.MARKETING, phone: '+62' },
      { secret, issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE },
    );
    customerToken = jwt.sign(
      { sub: randomUUID(), role: Role.CUSTOMER, phone: '+62' },
      { secret, issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE },
    );

    // Seed one voucher for the whole suite (the repo is shared across tests).
    await request(server())
      .post('/api/v1/vouchers')
      .set(auth(marketingToken))
      .send({ code: 'HEMAT10', discountType: 'PERCENTAGE', value: 10 })
      .expect(201);
  });

  afterAll(async () => {
    await app.close();
  });

  const server = () => app.getHttpServer();
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
  const internal = (k: string) => ({ 'x-internal-key': k });

  it('creates a voucher (marketing) and previews it publicly by code', async () => {
    const res = await request(server()).get('/api/v1/vouchers/HEMAT10').expect(200);
    expect(res.body).toMatchObject({ code: 'HEMAT10', discountType: 'PERCENTAGE', value: 10 });
  });

  it('forbids a customer from creating a voucher', async () => {
    await request(server())
      .post('/api/v1/vouchers')
      .set(auth(customerToken))
      .send({ code: 'NOPE5', discountType: 'FIXED', value: 5000 })
      .expect(403);
  });

  it('quotes a discount for an authenticated customer, 401 for anonymous', async () => {
    await request(server())
      .post('/api/v1/vouchers/quote')
      .send({ code: 'HEMAT10', subtotal: 60000 })
      .expect(401);

    const res = await request(server())
      .post('/api/v1/vouchers/quote')
      .set(auth(customerToken))
      .send({ code: 'HEMAT10', subtotal: 60000 })
      .expect(200);
    expect(res.body).toMatchObject({ code: 'HEMAT10', discount: 6000, valid: true });
  });

  it('item-scoped voucher: priced on the matching lines, 422 without lines, 400 on a malformed line', async () => {
    const productId = randomUUID();
    const other = randomUUID();
    await request(server())
      .post('/api/v1/vouchers')
      .set(auth(marketingToken))
      .send({ code: 'GALON20', discountType: 'PERCENTAGE', value: 20, productId })
      .expect(201);

    const quote = (body: object) =>
      request(server()).post('/api/v1/vouchers/quote').set(auth(customerToken)).send(body);
    const lines = [
      { productId, lineTotal: 30000 },
      { productId: other, categoryId: randomUUID(), lineTotal: 30000 },
    ];

    const ok = await quote({ code: 'GALON20', subtotal: 60000, lines }).expect(200);
    expect(ok.body.discount).toBe(6000); // 20% of the 30000 galon line, not of 60000
    await quote({ code: 'GALON20', subtotal: 60000 }).expect(422);
    await quote({ code: 'GALON20', subtotal: 60000, lines: [{ productId: 'nope', lineTotal: -1 }] }).expect(400);

    await request(server())
      .post('/api/v1/vouchers')
      .set(auth(marketingToken))
      .send({ code: 'DUAJENIS20', discountType: 'PERCENTAGE', value: 20, productId, categoryId: randomUUID() })
      .expect(422);
  });

  it('requires the internal service key to redeem (401 without/wrong key)', async () => {
    const body = {
      code: 'HEMAT10',
      customerId: randomUUID(),
      orderId: randomUUID(),
      subtotal: 60000,
    };
    await request(server()).post('/api/v1/vouchers/redeem').send(body).expect(401);
    await request(server())
      .post('/api/v1/vouchers/redeem')
      .set(auth(customerToken))
      .send(body)
      .expect(401);
    await request(server())
      .post('/api/v1/vouchers/redeem')
      .set(internal('wrong-key'))
      .send(body)
      .expect(401);
  });

  it('redeems a voucher via internal auth and returns the applied discount', async () => {
    const res = await request(server())
      .post('/api/v1/vouchers/redeem')
      .set(internal(INTERNAL_KEY))
      .send({ code: 'HEMAT10', customerId: randomUUID(), orderId: randomUUID(), subtotal: 60000 })
      .expect(200);
    expect(res.body).toMatchObject({ discountApplied: 6000 });
  });

  it('authorizes promotion analytics with the existing read roles', async () => {
    const promotion = await request(server())
      .post('/api/v1/promotions')
      .set(auth(marketingToken))
      .send({ title: 'Promo analytics' })
      .expect(201);

    await request(server()).get(`/api/v1/promotions/${promotion.body.id}/analytics`).expect(401);
    await request(server())
      .get(`/api/v1/promotions/${promotion.body.id}/analytics`)
      .set(auth(customerToken))
      .expect(403);
    const analytics = await request(server())
      .get(`/api/v1/promotions/${promotion.body.id}/analytics`)
      .set(auth(marketingToken))
      .expect(200);
    expect(analytics.body).toMatchObject({
      promotionId: promotion.body.id,
      totalUses: 0,
      grossAffectedOrderValueIdr: 0,
      orderValueSource: 'not_applicable',
    });
  });

  describe('galon ke-6 milestone sweep', () => {
    // The redeem DTO requires UUID ids, so the grant holder is a UUID rather than 'c1'.
    const GALLON = randomUUID();
    const HOLDER = randomUUID();
    const sweep = () => request(server()).post('/api/v1/vouchers/internal/milestone-grants');

    it('is guarded by the internal key and wired: 401 without it, an empty sweep with it', async () => {
      await sweep().expect(401);
      await sweep().set(internal('wrong-key')).expect(401);
      const res = await sweep().set(internal(INTERNAL_KEY)).expect(200);
      expect(res.body).toEqual({ vouchers: 0, candidates: 0, granted: 0 });
    });

    it('grants a milestone voucher once through HTTP, a second sweep grants nothing', async () => {
      await request(server())
        .post('/api/v1/vouchers')
        .set(auth(marketingToken))
        .send({
          code: 'GALON6',
          discountType: 'FREE_UNIT',
          value: 1,
          productId: GALLON,
          audience: 'GRANTED',
          appOnly: true,
          grantAfterAppGallons: 5,
          validFrom: '2020-01-01T00:00:00.000Z',
        })
        .expect(201);
      buyers.customerIds = [HOLDER];
      buyers.truncated = false;

      const first = await sweep().set(internal(INTERNAL_KEY)).expect(200);
      expect(first.body).toEqual({ vouchers: 1, candidates: 1, granted: 1 });
      const second = await sweep().set(internal(INTERNAL_KEY)).expect(200);
      expect(second.body).toEqual({ vouchers: 1, candidates: 1, granted: 0 });
    });

    it('a truncated buyers list fails the sweep with a 500 so the cron reports FAILED', async () => {
      buyers.customerIds = [HOLDER];
      buyers.truncated = true;
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        // A plain Error is not a DomainError, so AllExceptionsFilter answers INTERNAL_ERROR / 500.
        const res = await sweep().set(internal(INTERNAL_KEY)).expect(500);
        expect(res.body.code).toBe('INTERNAL_ERROR');
        expect(logged).toHaveBeenCalled(); // the filter logged it; silenced to keep output clean
      } finally {
        logged.mockRestore();
        buyers.truncated = false;
      }
    });

    it('refuses the app-only voucher at the till: 422 VOUCHER_APP_ONLY', async () => {
      const res = await request(server())
        .post('/api/v1/vouchers/redeem')
        .set(internal(INTERNAL_KEY))
        .send({
          code: 'GALON6',
          customerId: HOLDER,
          orderId: randomUUID(),
          subtotal: 60000,
          channel: 'COUNTER',
        })
        .expect(422);
      expect(res.body.code).toBe('VOUCHER_APP_ONLY');
    });

    it('spends the voucher in the app: exactly one unit (8000), not the shipping, not the line', async () => {
      const res = await request(server())
        .post('/api/v1/vouchers/redeem')
        .set(internal(INTERNAL_KEY))
        .send({
          code: 'GALON6',
          customerId: HOLDER,
          orderId: randomUUID(),
          subtotal: 24000,
          shippingFee: 5000,
          channel: 'APP',
          lines: [{ productId: GALLON, categoryId: null, lineTotal: 24000, quantity: 3, unitPrice: 8000 }],
        });
      // Also proves the refused COUNTER attempt above consumed nothing.
      expect(res.status).toBe(200);
      expect(res.body.discountApplied).toBe(8000);
    });

    describe('GET /vouchers/me query handling', () => {
      const wallet = (qs: string) => {
        const token = app
          .get(JwtService)
          .sign(
            { sub: HOLDER, role: Role.CUSTOMER, phone: '+62' },
            { secret: app.get(ConfigService).getOrThrow<string>('JWT_ACCESS_SECRET'), issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE },
          );
        return request(server()).get(`/api/v1/vouchers/me${qs}`).set(auth(token));
      };
      const codes = (body: Array<{ code: string }>) => body.map((v) => v.code);

      it('hides FREE_UNIT with no param, and ignores an unknown param (no 400)', async () => {
        expect(codes((await wallet('').expect(200)).body)).not.toContain('GALON6');
        expect(codes((await wallet('?foo=1').expect(200)).body)).not.toContain('GALON6');
      });

      it('shows FREE_UNIT for supports=FREE_UNIT, even beside an unknown param or a repeated supports', async () => {
        expect(codes((await wallet('?supports=FREE_UNIT').expect(200)).body)).toContain('GALON6');
        expect(codes((await wallet('?supports=FREE_UNIT&foo=1').expect(200)).body)).toContain('GALON6');
        expect(codes((await wallet('?supports=X&supports=FREE_UNIT').expect(200)).body)).toContain('GALON6');
      });
    });
  });
});
