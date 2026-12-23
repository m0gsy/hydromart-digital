import { generateKeyPairSync, sign } from 'node:crypto';

import { INestApplication, VersioningType } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import {
  AUDIT_MUTATION_SINK,
  AllExceptionsFilter,
  AuditEvent,
  AuditMutationSink,
  GlobalValidationPipe,
  resetExternalKeyStores,
} from '@hydromart/platform';

import { WaOrderService } from '../../src/application/services/wa-order.service';
import { WaOrderDependencyError } from '../../src/domain/errors';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { OrderModule } from '../../src/modules/order.module';

/*
 * WhatsApp ordering (HD-3), through the real guards, interceptor and validation pipe: only n8n's
 * machine token with `orderViaWhatsApp` gets in, a body that is not the contract is a 400, and the
 * audit trail records the call without the number, the name, the pin or the address. What each
 * route decides is WaOrderService's, tested on its own (wa-order-service.spec.ts).
 */
const AUTH_URL = 'http://auth.test';
const MACHINE = '6a1d1c55-0000-4000-8000-00000000bbbb';
const PHONE = '6281234567890';
const ADDRESS = 'Jl. Rahasia Nomor 77 RT 3';
const QUOTE_ID = '0b6f3c2e-6a39-4f3e-9d0e-2b7d8f1c9a10';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const JWK = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig' };
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
function es256(claims: Record<string, unknown>): string {
  const data = `${b64({ alg: 'ES256', kid: 'k1', typ: 'JWT' })}.${b64(claims)}`;
  const sig = sign('sha256', Buffer.from(data), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${data}.${sig.toString('base64url')}`;
}
const exp = (): number => Math.floor(Date.now() / 1000) + 600;
const machineToken = (scopes: string[]): string =>
  es256({ iss: 'hydromart-auth', aud: 'hydromart-machine', sub: MACHINE, scopes, exp: exp() });

const customer = { msisdn: PHONE, name: 'Budi Rahasia', location: { lat: -6.25, lng: 106.92 }, address: ADDRESS, landmark: 'dekat masjid' };
const quoteBody = { mode: 'NEW', customer, productId: '00000000-0000-4000-8000-0000000000a1', quantity: 2 };
const placeBody = {
  ...quoteBody,
  quoteId: QUOTE_ID,
  placeBy: '2026-12-24T03:02:00.000Z',
  method: 'CASH',
  expectedTotal: 50000,
  expectedDelivery: 'ASAP',
};
const cancelBody = { orderNumber: 'HM-20261224-000001', customer: { msisdn: PHONE } };

describe('POST machine/orders/wa* (HD-3)', () => {
  let app: INestApplication;
  const before: AuditEvent[] = [];
  const sink: AuditMutationSink = {
    record: async () => undefined,
    recordOrThrow: async (event) => void before.push(event),
  };
  const wa = {
    catalogFor: jest.fn(async () => ({ kind: 'CATALOG', depot: { name: 'Depot' }, products: [] })),
    quote: jest.fn(async () => ({ kind: 'DEPOT_CLOSED' })),
    place: jest.fn(async () => ({ kind: 'EXPIRED' })),
    cancel: jest.fn(async () => ({ kind: 'CANCELLED', orderNumber: cancelBody.orderNumber, method: 'CASH' })),
  };
  const post = (path: string, token: string | null, body: object) => {
    const req = request(app.getHttpServer()).post(`/api/v1/machine/orders/wa${path}`).set('X-Workflow', 'hd-wa-order');
    return (token ? req.set('Authorization', `Bearer ${token}`) : req).send(body);
  };
  const ok = () => machineToken(['orderViaWhatsApp']);

  beforeAll(async () => {
    resetExternalKeyStores();
    jest.spyOn(global, 'fetch').mockImplementation(async (url) =>
      String(url) === `${AUTH_URL}/api/v1/auth/jwks`
        ? ({ ok: true, json: async () => ({ keys: [JWK] }) } as unknown as Response)
        : ({ ok: false, status: 404, json: async () => ({}) } as unknown as Response),
    );
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              NODE_ENV: 'test',
              ORDER_DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=public',
              JWT_ACCESS_SECRET: 'test-access-secret-that-is-long-enough-01',
              AUTH_SERVICE_URL: AUTH_URL,
              PRODUCT_SERVICE_URL: 'http://localhost:3003',
              DEPOT_SERVICE_URL: 'http://localhost:3007',
              LOYALTY_SERVICE_URL: 'http://localhost:3009',
              PROMO_SERVICE_URL: 'http://localhost:3010',
              REFERRAL_SERVICE_URL: 'http://localhost:3011',
              CRM_SERVICE_URL: 'http://localhost:3012',
              ORDER_ABANDON_MINUTES: 60,
              ORDER_WA_ORDER: 0,
              RATE_LIMIT_TTL_SECONDS: 60,
              RATE_LIMIT_MAX: 100,
            }),
          ],
        }),
        OrderModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue({ onModuleInit: jest.fn(), onModuleDestroy: jest.fn() })
      .overrideProvider(WaOrderService)
      .useValue(wa)
      .overrideProvider(AUDIT_MUTATION_SINK)
      .useValue(sink)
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
    jest.restoreAllMocks();
    resetExternalKeyStores();
  });

  it('runs all four routes for the machine token, and records each without anything personal', async () => {
    await post('/catalog', ok(), { customer }).expect(200, { kind: 'CATALOG', depot: { name: 'Depot' }, products: [] });
    await post('/quote', ok(), quoteBody).expect(200, { kind: 'DEPOT_CLOSED' });
    await post('', ok(), placeBody).expect(200, { kind: 'EXPIRED' });
    await post('/cancel', ok(), cancelBody).expect(200);
    expect(wa.place).toHaveBeenCalledWith({ ...placeBody, placeBy: new Date(placeBody.placeBy) });
    expect(wa.cancel).toHaveBeenCalledWith(cancelBody.orderNumber, PHONE);
    expect(before.map((e) => e.action)).toEqual([
      'machine.orders.wa.catalog.created.requested',
      'machine.orders.wa.quote.created.requested',
      'machine.orders.wa.created.requested',
      'machine.orders.wa.cancel.created.requested',
    ]);
    const trail = JSON.stringify(before);
    for (const secret of [PHONE, 'Budi Rahasia', ADDRESS, '106.92', 'masjid']) expect(trail).not.toContain(secret);
    expect(before[2].metadata).toMatchObject({ customer: '[object]', quoteId: QUOTE_ID, method: 'CASH', via: 'machine', workflow: 'hd-wa-order' });
  });

  it('answers 503 when the service says a dependency is down', async () => {
    wa.quote.mockRejectedValueOnce(new WaOrderDependencyError('harga agen'));
    const res = await post('/quote', ok(), quoteBody).expect(503);
    expect(res.body.code).toBe('ORDER_WA_DEPENDENCY_UNAVAILABLE');
  });

  it.each([
    ['the status-only scope', () => machineToken(['orderStatusByPhone'])],
    ['no scopes', () => machineToken([])],
    ['the AI web token of a SUPER_ADMIN', () => es256({ iss: 'hydromart-auth', aud: 'hydromart-ai', sub: 'sa-1', role: 'SUPER_ADMIN', exp: exp() })],
  ])('refuses %s with 403 on every route', async (_label, token) => {
    const calls = wa.place.mock.calls.length + wa.cancel.mock.calls.length;
    await post('/catalog', token(), { customer }).expect(403);
    await post('/quote', token(), quoteBody).expect(403);
    await post('', token(), placeBody).expect(403);
    await post('/cancel', token(), cancelBody).expect(403);
    expect(wa.place.mock.calls.length + wa.cancel.mock.calls.length).toBe(calls);
  });

  it('refuses no token with 401', async () => {
    await post('/quote', null, quoteBody).expect(401);
  });

  it.each([
    ['/catalog', { customer, extra: 1 }],
    ['/catalog', { customer: { ...customer, msisdn: 'x'.repeat(33) } }],
    ['/catalog', { customer: { ...customer, msisdn: '+6591234567' } }],
    ['/quote', { ...quoteBody, productId: 'p-1' }],
    ['/catalog', { customer: { ...customer, location: { lat: 91, lng: 0 } } }],
    ['/catalog', { customer: { ...customer, ssn: '1' } }],
    ['/quote', { ...quoteBody, mode: 'LATER' }],
    ['/quote', { ...quoteBody, quantity: 21 }],
    ['/quote', { ...quoteBody, customer: { ...customer, address: 'pendek' } }],
    ['', { ...placeBody, quoteId: 'not-a-uuid' }],
    ['', { ...placeBody, placeBy: 'besok' }],
    ['', { ...placeBody, method: 'TRANSFER' }],
    ['', { ...placeBody, expectedTotal: -1 }],
    ['/cancel', { ...cancelBody, customer: { msisdn: PHONE, name: 'x' } }],
    ['/cancel', { customer: { msisdn: PHONE } }],
  ])('refuses a body that is not the contract on %s with 400', async (path, body) => {
    await post(path, ok(), body).expect(400);
  });
});
