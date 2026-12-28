import { INestApplication, VersioningType } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AuthModule } from '../../src/modules/auth/auth.module';
import { HealthModule } from '../../src/modules/health/health.module';
import { AUTH_TOKENS } from '../../src/application/tokens';
import { OtpPurpose } from '../../src/domain/otp/otp-purpose.enum';
import { GlobalValidationPipe } from '../../src/common/pipes/validation.pipe';
import { AllExceptionsFilter } from '../../src/common/filters/all-exceptions.filter';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { envValidationSchema } from '../../src/config/env.validation';
import {
  FakeOtpDelivery,
  InMemoryAuditLogRepository,
  InMemoryConsentRepository,
  InMemoryCustomerRepository,
  InMemoryOtpTokenRepository,
  InMemoryRefreshTokenRepository,
} from '../support/fakes';

describe('Auth HTTP flows (e2e)', () => {
  let app: INestApplication;
  let delivery: FakeOtpDelivery;
  const requiredEnv = {
    AUTH_DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=public',
    JWT_ACCESS_SECRET: 'test-access-secret-that-is-long-enough-01',
    JWT_REFRESH_SECRET: 'test-refresh-secret-that-is-long-enough-1',
    OTP_PEPPER: 'test-otp-pepper-value',
    // AUTH-1: one code per number per day, so the cap is reachable in a single request pair.
    // The register -> verify journey below sends exactly one code, which fits.
    OTP_DAILY_MAX_PER_NUMBER: '1',
  };
  const previousEnv = Object.fromEntries(
    Object.keys(requiredEnv).map((key) => [key, process.env[key]]),
  );

  beforeAll(async () => {
    Object.assign(process.env, requiredEnv);
    delivery = new FakeOtpDelivery();
    const prismaStub = { onModuleInit: jest.fn(), onModuleDestroy: jest.fn() };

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
              AUTH_SERVICE_PORT: 3001,
              ...requiredEnv,
              JWT_ACCESS_TTL: 900,
              JWT_REFRESH_TTL: 2592000,
              OTP_TTL_SECONDS: 300,
              OTP_LENGTH: 6,
              OTP_MAX_ATTEMPTS: 5,
              OTP_RESEND_COOLDOWN_SECONDS: 60,
              OTP_DELIVERY_CHANNEL: 'console',
              CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
              RATE_LIMIT_TTL_SECONDS: 60,
              RATE_LIMIT_MAX: 100,
            }),
          ],
        }),
        AuthModule,
        HealthModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue(prismaStub)
      .overrideProvider(AUTH_TOKENS.CustomerRepository)
      .useValue(new InMemoryCustomerRepository())
      .overrideProvider(AUTH_TOKENS.OtpTokenRepository)
      .useValue(new InMemoryOtpTokenRepository())
      .overrideProvider(AUTH_TOKENS.RefreshTokenRepository)
      .useValue(new InMemoryRefreshTokenRepository())
      .overrideProvider(AUTH_TOKENS.AuditLogRepository)
      .useValue(new InMemoryAuditLogRepository())
      // Registration now writes a consent ledger row (UU PDP tahap 2); the stubbed
      // Prisma has no tables, so the in-memory ledger stands in for it here.
      .overrideProvider(AUTH_TOKENS.ConsentRepository)
      .useValue(new InMemoryConsentRepository())
      .overrideProvider(AUTH_TOKENS.OtpDeliveryPort)
      .useValue(delivery)
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.useGlobalPipes(new GlobalValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const server = () => app.getHttpServer();

  it('completes the register → verify → me → refresh journey', async () => {
    const phone = '081234567890';

    const register = await request(server())
      .post('/api/v1/auth/register')
      .send({ phone, fullName: 'Budi', ageStatement: true })
      .expect(200);
    expect(register.body.phoneMasked).toContain('*');

    const code = delivery.lastCode as string;
    expect(code).toMatch(/^\d{6}$/);

    const verify = await request(server())
      .post('/api/v1/auth/otp/verify')
      .send({ phone, code, purpose: OtpPurpose.REGISTRATION })
      .expect(200);
    expect(verify.body.accessToken).toBeDefined();
    expect(verify.body.refreshToken).toBeDefined();
    expect(verify.body.customer.status).toBe('ACTIVE');

    const { accessToken, refreshToken } = verify.body;

    const me = await request(server())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    expect(me.body.phone).toBe('+6281234567890');

    // F-009: forty 1 MB text fields beside a photo used to be held in memory, from any account.
    await request(server())
      .post('/api/v1/auth/me/avatar')
      .set('Authorization', `Bearer ${accessToken}`)
      .field('note', 'x'.repeat(1024 * 1024))
      .attach('file', Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'a.png')
      .expect(400);

    const refreshed = await request(server())
      .post('/api/v1/auth/token/refresh')
      .send({ refreshToken })
      .expect(200);
    expect(refreshed.body.refreshToken).not.toBe(refreshToken);
  });

  /*
   * AUTH-1, over HTTP. The first code is spent, so the second is a LOGIN one and is not held back
   * by the cooldown — only by the cap. The
   * refusal is a 429 with its own code and an Indonesian sentence, sends no SMS, and carries no
   * Retry-After: the web client retries a 429 that has one, and waiting does not lift this.
   */
  it('refuses a second code for the same number within 24 hours: 429, no SMS', async () => {
    const phone = '081234567891';
    await request(server()).post('/api/v1/auth/register').send({ phone, ageStatement: true }).expect(200);
    await request(server())
      .post('/api/v1/auth/otp/verify')
      .send({ phone, code: delivery.lastCode, purpose: OtpPurpose.REGISTRATION })
      .expect(200);
    const sent = delivery.sent.length;

    const res = await request(server())
      .post('/api/v1/auth/otp/resend')
      .send({ phone, purpose: OtpPurpose.LOGIN })
      .expect(429);

    expect(res.body).toMatchObject({ statusCode: 429, code: 'AUTH_OTP_DAILY_LIMIT' });
    expect(res.body.message).toContain('24 jam');
    expect(res.headers['retry-after']).toBeUndefined();
    expect(delivery.sent).toHaveLength(sent);
  });

  it('rejects access to a protected route without a token', async () => {
    await request(server()).get('/api/v1/auth/me').expect(401);
  });

  it('returns 422 for an invalid phone number', async () => {
    const res = await request(server())
      .post('/api/v1/auth/register')
      .send({ phone: '12345', ageStatement: true })
      .expect(422);
    expect(res.body.code).toBe('AUTH_INVALID_PHONE');
  });

  it('returns 422 for a signup without the age statement, before looking at the number', async () => {
    const res = await request(server())
      .post('/api/v1/auth/register')
      .send({ phone: '081234567892' })
      .expect(422);
    expect(res.body.code).toBe('AUTH_AGE_STATEMENT_REQUIRED');
    expect(res.body.message).toContain('izin orang tua');
  });

  it('returns 400 for a payload that fails validation', async () => {
    const res = await request(server())
      .post('/api/v1/auth/register')
      .send({ phone: '', extra: 'nope' })
      .expect(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('serves the health endpoint as public', async () => {
    // Prisma is stubbed (no $queryRaw), so the DB check reports down → 503,
    // but the route is reachable without auth, proving @Public() works.
    await request(server()).get('/api/v1/health').expect(503);
  });
});
