import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { INestApplication, Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';

import { envValidationSchema } from '../../src/config/env.validation';
import { GatewayConfigService } from '../../src/config/gateway-config.service';
import { configureGateway } from '../../src/gateway.setup';
import { atCookieName } from '../../src/routing/session-bff';
import { loginKeyPair } from '../login-key-pair';

// enableMetrics' process guard would turn an uncaught error into an exit; this suite does not install it.
const SECRET = 'e2e-access-secret-that-is-long-enough-0123456789';
const KEY = 'e2e-internal-key';
const USER = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
const { publicKeys, login } = loginKeyPair();

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
function token(sub: string, secret = SECRET): string {
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({ sub, exp: Math.floor(Date.now() / 1000) + 600 });
  const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

/*
 * Who opened what, through the REAL gateway: a signed token (in a header or in the session cookie) names the
 * person, the proxied read is recorded at auth-service's ingest with the shared key, and a token nobody signed
 * names nobody. Two stub servers stand in for the order service and for auth-service.
 */
describe('The gateway records who opened what (e2e)', () => {
  let app: INestApplication;
  let moduleRef: TestingModule;
  let upstream: http.Server;
  let auth: http.Server;
  const ingested: { key: string | undefined; body: Record<string, unknown> }[] = [];
  const saved = { ...process.env };

  const listen = (handler: http.RequestListener) =>
    new Promise<http.Server>((resolve) => {
      const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s));
    });
  const urlOf = (s: http.Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  const received = async (n: number) => {
    const until = Date.now() + 3000;
    while (ingested.length < n && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  };

  beforeAll(async () => {
    upstream = await listen((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    });
    auth = await listen((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        ingested.push({ key: req.headers['x-internal-key'] as string | undefined, body: JSON.parse(raw || '{}') });
        res.statusCode = 201;
        res.end('{"recorded":true}');
      });
    });
    const urls = (port: string) => `http://localhost:${port}`;
    const env: Record<string, string> = {
      NODE_ENV: 'test',
      GATEWAY_PORT: '8080',
      CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
      RATE_LIMIT_TTL_SECONDS: '60',
      RATE_LIMIT_MAX: '1000',
      MOBILE_MIN_VERSION_CODE: '7',
      JWT_ACCESS_SECRET: SECRET,
      ACCESS_TOKEN_PUBLIC_KEYS: publicKeys,
      INTERNAL_SERVICE_KEY: KEY,
      AUTH_SERVICE_URL: urlOf(auth),
      ORDER_SERVICE_URL: urlOf(upstream),
    };
    for (const [name, port] of Object.entries({
      CUSTOMER: '3002', PRODUCT: '3003', PAYMENT: '3005', DELIVERY: '3006', DEPOT: '3007', DASHBOARD: '3008',
      LOYALTY: '3009', PROMO: '3010', REFERRAL: '3011', CRM: '3012', RECOMMENDATION: '3013', FORECAST: '3014',
      PAYOUT: '3016', ADMIN: '3017', HR: '3018',
    })) env[`${name}_SERVICE_URL`] = urls(port);
    Object.assign(process.env, env);
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          validationSchema: envValidationSchema,
          validationOptions: { allowUnknown: true },
          load: [() => ({ ...env })],
        }),
      ],
      providers: [GatewayConfigService],
    }).compile();
    app = moduleRef.createNestApplication();
    configureGateway(app, app.get(GatewayConfigService));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await new Promise((r) => upstream.close(r));
    await new Promise((r) => auth.close(r));
    process.env = saved;
  });

  beforeEach(() => {
    ingested.length = 0;
  });

  it('records a signed-in read with the shared key, who did it and from where', async () => {
    await request(app.getHttpServer())
      .get(`/orders/api/v1/orders/manage/${USER}?depotId=d-1&q=budi`)
      .set('Authorization', `Bearer ${token(USER)}`)
      .set('User-Agent', 'Hydromart/1.23')
      .expect(200);
    await received(1);
    expect(ingested).toHaveLength(1);
    expect(ingested[0]!.key).toBe(KEY);
    expect(ingested[0]!.body).toMatchObject({
      action: 'orders.manage.viewed',
      actorId: USER,
      kind: 'VIEW',
      userAgent: 'Hydromart/1.23',
      metadata: { via: 'orders', depotId: 'd-1', status: 200 },
    });
    expect(JSON.stringify(ingested[0]!.body)).not.toContain('budi');
  });

  it('names the person whose login token was signed by key pair (F-033)', async () => {
    await request(app.getHttpServer())
      .get(`/orders/api/v1/orders/manage/${USER}`)
      .set('Authorization', `Bearer ${login({ sub: USER })}`)
      .expect(200);
    await received(1);
    expect(ingested[0]?.body).toMatchObject({ action: 'orders.manage.viewed', actorId: USER });
  });

  it('knows the person from the session cookie, and says so when a signed-in browser is refused', async () => {
    // A write from a page that is not ours is refused before the cookie is turned into a bearer: the
    // refusal is still the signed-in person's, read from the cookie itself.
    await request(app.getHttpServer())
      .post('/orders/api/v1/orders')
      .set('Cookie', `${atCookieName(false)}=${token(USER)}`)
      .set('Origin', 'https://evil.example')
      .send({})
      .expect(403);
    await received(1);
    expect(ingested[0]!.body).toMatchObject({ kind: 'REFUSED', actorId: USER, success: false });
  });

  it('names nobody for a token it cannot prove it signed', async () => {
    await request(app.getHttpServer())
      .get(`/orders/api/v1/orders/manage/${USER}`)
      .set('Authorization', `Bearer ${token(USER, 'another-secret-another-secret-12345')}`)
      .expect(200);
    await request(app.getHttpServer()).get(`/orders/api/v1/orders/manage/${USER}`).expect(200);
    await new Promise((r) => setTimeout(r, 150));
    expect(ingested).toEqual([]);
  });

  it.each([
    [false, 0],
    [true, 1],
  ])('says once, in production only, that nothing is recorded when the key is missing (production: %s)', async (production, said) => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const key = process.env.INTERNAL_SERVICE_KEY;
    process.env.INTERNAL_SERVICE_KEY = '';
    const other = moduleRef.createNestApplication();
    try {
      const real = other.get(GatewayConfigService);
      const config = new Proxy(real, {
        get: (target, prop, receiver) => (prop === 'isProduction' ? production : Reflect.get(target, prop, receiver)),
      });
      configureGateway(other, config);
      await other.init();
      expect(error.mock.calls.filter(([m]) => String(m).includes('INTERNAL_SERVICE_KEY'))).toHaveLength(said);
    } finally {
      process.env.INTERNAL_SERVICE_KEY = key;
      error.mockRestore();
      await other.close();
    }
  });

  it('answers the mobile gate for one binary by its id', async () => {
    const res = await request(app.getHttpServer()).get('/mobile-config?id=id.hydromart.ops').expect(200);
    expect(res.body).toHaveProperty('minVersionCode');
  });
});
