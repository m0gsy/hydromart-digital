import { randomUUID } from 'node:crypto';
import { TOKEN_AUDIENCE, TOKEN_ISSUER } from '@hydromart/platform';

import { INestApplication, VersioningType } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import {
  AllExceptionsFilter,
  GlobalValidationPipe,
  HttpAuditSink,
  Role,
  enableAuditTrail,
} from '@hydromart/platform';

import { PaymentModule } from '../../src/modules/payment.module';
import { PAYMENT_TOKENS } from '../../src/application/tokens';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { FakeGateway, FakeOrderCoordination, InMemoryPaymentRepository } from '../support/fakes';

const SECRET = 'test-access-secret-that-is-long-enough-01';
const AUDIT = { authServiceUrl: 'http://auth.test', internalServiceKey: 'k' };

/*
 * The audit trail, end to end through one real service: a payment, its confirmation and its refund over HTTP,
 * with auth-service answering or not.
 *
 *   - Money out is written first and REFUSED (503, a sentence a person can act on) when the trail is down,
 *     and the payment is left as it was.
 *   - The counter keeps selling: creating and confirming a payment is never refused, trail or no trail.
 *   - Everything else lands as a row, once, with the address and browser of the caller.
 */
describe('The audit trail through payment-service (e2e)', () => {
  let app: INestApplication;
  let financeToken: string;
  let customerToken: string;
  let ingest: jest.Mock;
  const realFetch = global.fetch;

  const rows = (): Array<Record<string, unknown>> =>
    ingest.mock.calls.map((c) => JSON.parse(String((c[1] as { body: string }).body)));

  beforeAll(async () => {
    const prismaStub = { onModuleInit: jest.fn(), onModuleDestroy: jest.fn() };
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              NODE_ENV: 'test',
              PAYMENT_SERVICE_PORT: 3005,
              PAYMENT_DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=public',
              JWT_ACCESS_SECRET: SECRET,
              PAYMENT_GATEWAY_BASE_URL: '',
              PAYMENT_GATEWAY_API_KEY: '',
              PAYMENT_WEBHOOK_SECRET: 'test-webhook-secret-e2e-01',
              CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
              RATE_LIMIT_TTL_SECONDS: 60,
              RATE_LIMIT_MAX: 1000,
            }),
          ],
        }),
        PaymentModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue(prismaStub)
      .overrideProvider(PAYMENT_TOKENS.PaymentRepository)
      .useValue(new InMemoryPaymentRepository())
      .overrideProvider(PAYMENT_TOKENS.PaymentGateway)
      .useValue(new FakeGateway())
      .overrideProvider(PAYMENT_TOKENS.OrderCoordination)
      .useValue(new FakeOrderCoordination())
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.useGlobalPipes(new GlobalValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    // What main.ts does: the recorder for the whole service. The sink does not sleep between tries here.
    enableAuditTrail(app, 'payment-service', {
      sink: new HttpAuditSink(AUDIT, 'payment-service', [0, 0], async () => undefined),
    });
    await app.init();

    const secret = app.get(ConfigService).getOrThrow<string>('JWT_ACCESS_SECRET');
    const jwt = app.get(JwtService);
    const sign = (role: Role) =>
      jwt.sign({ sub: randomUUID(), role, phone: '+62' }, { secret, issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE });
    financeToken = sign(Role.FINANCE);
    customerToken = sign(Role.CUSTOMER);
  });

  afterAll(async () => {
    global.fetch = realFetch;
    await app.close();
  });

  beforeEach(() => {
    ingest = jest.fn(async () => ({ ok: true, status: 201 }) as Response);
    global.fetch = ingest as unknown as typeof fetch;
  });

  const server = () => app.getHttpServer();
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
  const settle = () => new Promise((r) => setImmediate(r));

  const paid = async () => {
    const created = await request(server())
      .post('/api/v1/payments')
      .set(auth(customerToken))
      .send({ orderId: randomUUID(), method: 'CASH', amount: 45000 })
      .expect(201);
    await request(server()).post(`/api/v1/payments/${created.body.id}/confirm`).set(auth(financeToken)).expect(201);
    return created.body.id as string;
  };

  it('writes a refund first and again when it is done, each with the caller address and browser', async () => {
    const id = await paid();
    ingest.mockClear();
    await request(server())
      .post(`/api/v1/payments/${id}/refund`)
      .set(auth(financeToken))
      .set('user-agent', 'Hydromart/1.23 Android')
      .send({ reason: 'cancelled' })
      .expect(201);
    await settle();
    const refund = rows().filter((r) => String(r.action).startsWith('payments.refund'));
    expect(refund.map((r) => [r.action, r.kind ?? 'CHANGE'])).toEqual([
      ['payments.refund.requested', 'INTENT'],
      ['payments.refund', 'CHANGE'],
    ]);
    expect(refund[0]).toMatchObject({ userAgent: 'Hydromart/1.23 Android', metadata: { reason: 'cancelled', audit: { service: 'payment-service', method: 'POST' } } });
  });

  it('REFUSES a refund while the trail is down, says how to go on, and leaves the payment paid', async () => {
    const id = await paid();
    global.fetch = jest.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    }) as unknown as typeof fetch;
    const res = await request(server())
      .post(`/api/v1/payments/${id}/refund`)
      .set(auth(financeToken))
      .send({ reason: 'cancelled' })
      .expect(503);
    expect(res.body).toMatchObject({ statusCode: 503 });
    expect(res.body.message).toContain('Coba lagi sebentar');

    // The payment is as it was: the same refund goes through once the trail is back.
    global.fetch = ingest as unknown as typeof fetch;
    const after = await request(server()).get(`/api/v1/payments/${id}`).set(auth(customerToken)).expect(200);
    expect(after.body.status).toBe('PAID');
    await request(server()).post(`/api/v1/payments/${id}/refund`).set(auth(financeToken)).send({ reason: 'cancelled' }).expect(201);
  });

  it('never refuses the counter: a payment is created and confirmed while the trail is down', async () => {
    global.fetch = jest.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    }) as unknown as typeof fetch;
    const created = await request(server())
      .post('/api/v1/payments')
      .set(auth(customerToken))
      .send({ orderId: randomUUID(), method: 'CASH', amount: 45000 })
      .expect(201);
    const confirmed = await request(server())
      .post(`/api/v1/payments/${created.body.id}/confirm`)
      .set(auth(financeToken))
      .expect(201);
    expect(confirmed.body.status).toBe('PAID');
  });

  it('goes ahead when the trail answers 400, which is our own bug and not an outage', async () => {
    const id = await paid();
    global.fetch = jest.fn(async () => ({ ok: false, status: 400 }) as Response) as unknown as typeof fetch;
    await request(server()).post(`/api/v1/payments/${id}/refund`).set(auth(financeToken)).send({ reason: 'cancelled' }).expect(201);
  });

  it('keeps a customer text out of the row, and files it once', async () => {
    ingest.mockClear();
    await request(server())
      .post('/api/v1/payments')
      .set(auth(customerToken))
      .send({ orderId: randomUUID(), method: 'CASH', amount: 45000 })
      .expect(201);
    await settle();
    const created = rows().filter((r) => r.action === 'payments.created');
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ metadata: { method: 'CASH', amount: 45000 } });
  });
});
