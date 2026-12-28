import { createServer, request as rawRequest, type Server } from 'http';
import type { AddressInfo } from 'net';

import { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { GatewayConfigService } from '../../src/config/gateway-config.service';
import { envValidationSchema } from '../../src/config/env.validation';
import { configureGateway } from '../../src/gateway.setup';

// An echo upstream that reflects back what the gateway forwarded, so the test can
// assert the client-supplied internal key was stripped before proxying.
function startEcho(): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          internalKey: req.headers['x-internal-key'] ?? null,
          passthrough: req.headers['x-passthrough'] ?? null,
          requestId: req.headers['x-request-id'] ?? null,
          authorization: req.headers.authorization ?? null,
          status: 'ok',
          service: 'order-service',
          timestamp: '2026-12-28T00:00:00.000Z',
          checks: { capabilityMatrix: { source: 'defaults' } },
        }),
      );
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

describe('Gateway internal-key strip (e2e)', () => {
  let app: INestApplication;
  let echo: { server: Server; url: string };

  beforeAll(async () => {
    echo = await startEcho();
    const testEnv: Record<string, string> = {
      NODE_ENV: 'test',
      GATEWAY_PORT: '8080',
      AUTH_SERVICE_URL: echo.url,
      CUSTOMER_SERVICE_URL: 'http://localhost:3002',
      PRODUCT_SERVICE_URL: 'http://localhost:3003',
      ORDER_SERVICE_URL: echo.url, // route /orders/* at the echo upstream
      PAYMENT_SERVICE_URL: 'http://localhost:3005',
      DELIVERY_SERVICE_URL: 'http://localhost:3006',
      DEPOT_SERVICE_URL: 'http://localhost:3007',
      DASHBOARD_SERVICE_URL: 'http://localhost:3008',
      LOYALTY_SERVICE_URL: 'http://localhost:3009',
      PROMO_SERVICE_URL: 'http://localhost:3010',
      REFERRAL_SERVICE_URL: 'http://localhost:3011',
      CRM_SERVICE_URL: 'http://localhost:3012',
      RECOMMENDATION_SERVICE_URL: 'http://localhost:3013',
      FORECAST_SERVICE_URL: 'http://localhost:3014',
      PAYOUT_SERVICE_URL: 'http://localhost:3016',
      ADMIN_SERVICE_URL: 'http://localhost:3017',
      HR_SERVICE_URL: 'http://localhost:3018',
      CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
      RATE_LIMIT_TTL_SECONDS: '60',
      RATE_LIMIT_MAX: '100',
    };
    Object.assign(process.env, testEnv);
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          validationSchema: envValidationSchema,
          validationOptions: { allowUnknown: true },
          load: [() => ({ ...testEnv })],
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
    await new Promise<void>((resolve) => echo.server.close(() => resolve()));
  });

  // The edge owns CSP and HSTS (Caddyfile, H-23). While helmet also sent its own, the live
  // API host answered with TWO of each and the effective HSTS max-age was settled by header
  // order rather than by a decision. Asserting their ABSENCE here is what keeps the two
  // halves from drifting back into disagreeing with each other.
  it('leaves CSP and HSTS to the edge instead of sending a second copy', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);

    expect(res.headers['content-security-policy']).toBeUndefined();
    expect(res.headers['strict-transport-security']).toBeUndefined();
    // ...while the rest of helmet is still on, so this is a narrowing, not a removal.
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('strips a client-injected x-internal-key but forwards other headers', async () => {
    const res = await request(app.getHttpServer())
      .get('/orders/api/v1/anything')
      .set('x-internal-key', 'attacker-supplied')
      .set('x-passthrough', 'kept')
      .expect(200);

    expect(res.body.internalKey).toBeNull(); // stripped at the gateway
    expect(res.body.passthrough).toBe('kept'); // unrelated headers untouched
  });

  // F-007, F-010: what a service answers inside the docker network was one path away from anybody.
  it.each([
    '/orders/metrics',
    '/orders/docs',
    '/orders/docs-json',
    '/orders/DOCS/swagger-ui.css',
    '/orders/METRICS',
    '/orders/metrics/',
    '/orders//metrics',
    '//orders/metrics',
    '/orders/%6Detrics',
    '/orders/metrics?x=1',
    '/auth/api/v1/access/internal/overrides',
    '/orders/api/v1/orders/internal/track/x',
    '/orders/api/v1/orders/INTERNAL/track/x',
    '/orders/api/v1/orders/%69nternal/track/x',
    '/orders/api/v1/orders%2Finternal%2Ftrack%2Fx',
  ])('answers 404 for %s', async (path) => {
    const res = await request(app.getHttpServer()).get(path).expect(404);
    expect(res.body).toEqual({ statusCode: 404, message: 'Unknown service route' });
  });

  // Sent by hand: a client library tidies the backslash away before the gateway ever sees it.
  it.each([
    ['GET', '/orders/\\metrics'],
    ['GET', '/auth/api/v1/access/\\internal/overrides'],
    ['GET', '/orders/api/v1/\\health'],
    ['POST', '/auth/api/v1/auth/\\register'],
    ['POST', '/auth/api/v1/auth\\register'],
  ])('answers 404 for a backslash: %s %s', async (method, path) => {
    const server = app.getHttpServer() as Server;
    if (!server.listening) await app.listen(0);
    const { port } = server.address() as AddressInfo;
    const status = await new Promise((resolve, reject) => {
      rawRequest({ port, method, path }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
        .on('error', reject)
        .end();
    });
    expect(status).toBe(404);
  });

  it('forwards a backslash in the query, which is only text', async () => {
    await request(app.getHttpServer()).get('/orders/api/v1/x?q=a%5Cb').expect(200);
  });

  it('still forwards a path that only looks like one of them', async () => {
    for (const path of ['/orders/api/v1/metrics', '/orders/api/v1/internals', '/orders/%zz']) {
      await request(app.getHttpServer()).get(path).expect(200);
    }
  });

  it("says whether a service is up, and nothing about how it loads its access rules", async () => {
    for (const path of ['/orders/api/v1/health', '/ORDERS/api/v1/%68ealth/']) {
      const res = await request(app.getHttpServer()).get(path);
      expect(res.text).not.toContain('capabilityMatrix');
    }
    const res = await request(app.getHttpServer()).get('/orders/api/v1/health').expect(200);
    expect(res.body).toEqual({
      status: 'ok',
      service: 'order-service',
      timestamp: '2026-12-28T00:00:00.000Z',
    });
    // Nothing listens on this one.
    await request(app.getHttpServer())
      .get('/forecast/api/v1/health')
      .expect(503, { status: 'error' });
  });

  // F-015, F-030: ours, never the caller's, and the same one everywhere.
  it('mints one id per request, hands it to the service and shows it to the client', async () => {
    const res = await request(app.getHttpServer())
      .get('/orders/api/v1/anything')
      .set('x-request-id', 'chosen-by-the-client')
      .expect(200);
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body.requestId).toBe(res.headers['x-request-id']);
  });

  // F-026: `Origin` can be missing from a browser's request. The browser's own word on where the
  // request comes from is then the only one there is.
  describe('a write riding on the session cookie', () => {
    const write = (path: string, headers: Record<string, string>) =>
      request(app.getHttpServer()).post(path).set('Cookie', 'hm_at=token').set(headers).send({});

    it.each([
      ['another site, by origin', { Origin: 'https://evil.example' }],
      ['another site, with no origin', { 'Sec-Fetch-Site': 'cross-site' }],
    ])('is refused from %s, on the session routes too', async (_who, headers) => {
      for (const path of ['/orders/api/v1/orders', '/auth/api/v1/auth/logout', '/auth/api/v1/auth/token/refresh']) {
        const res = await write(path, headers).expect(403);
        expect(res.body.code).toBe('CSRF_ORIGIN_REFUSED');
      }
    });

    it.each([
      ['our own site', { Origin: 'http://localhost:3000', 'Sec-Fetch-Site': 'same-site' }],
      ['something that is not a browser', {}],
    ])('passes from %s', async (_who, headers) => {
      const res = await write('/orders/api/v1/orders', headers).expect(200);
      expect(res.body.authorization).toBe('Bearer token');
      await write('/auth/api/v1/auth/logout', headers).expect(200);
    });

    it('leaves reads alone', async () => {
      await request(app.getHttpServer())
        .get('/orders/api/v1/orders')
        .set({ Cookie: 'hm_at=token', 'Sec-Fetch-Site': 'cross-site' })
        .expect(200);
    });
  });
});
