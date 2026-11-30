import { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { enableMetrics } from '@hydromart/platform/dist/nest/metrics';
import request from 'supertest';

import { GatewayConfigService } from '../../src/config/gateway-config.service';
import { envValidationSchema } from '../../src/config/env.validation';
import { configureGateway } from '../../src/gateway.setup';

// This proxy has no Prisma side-effect to auto-load .env, so seed the vars the
// validationSchema requires before ConfigModule validates process.env.
const testEnv: Record<string, string> = {
  NODE_ENV: 'test',
  GATEWAY_PORT: '8080',
  AUTH_SERVICE_URL: 'http://localhost:3001',
  CUSTOMER_SERVICE_URL: 'http://localhost:3002',
  PRODUCT_SERVICE_URL: 'http://localhost:3003',
  ORDER_SERVICE_URL: 'http://localhost:3004',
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
  MOBILE_MIN_VERSION_CODE: '7',
  MOBILE_UPDATE_MESSAGE: 'Perbarui aplikasinya.',
};

// enableMetrics also installs guardProcess, which exits the process on an uncaught exception.
// Here jest must see such an exception as a failed test instead of losing its worker to it.
jest.mock('@hydromart/platform/dist/nest/process-guard', () => ({ guardProcess: jest.fn() }));

describe('Gateway ingress (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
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
    // The order main.ts uses: metrics first, so its middleware sees every proxied request.
    enableMetrics(app, 'gateway-service');
    configureGateway(app, app.get(GatewayConfigService));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  const server = () => app.getHttpServer();

  it('serves its own health check (not proxied)', async () => {
    const res = await request(server()).get('/health').expect(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.service).toBe('gateway-service');
  });

  // F5. Public and unauthenticated on purpose: the shell reads it before the user has
  // done anything, and a version too old to be trusted is exactly the one that must
  // still be able to be told so.
  it('serves the mobile version gate itself, with no auth', async () => {
    const res = await request(server()).get('/mobile-config').expect(200);
    expect(res.body).toEqual({ minVersionCode: 7, updateMessage: 'Perbarui aplikasinya.' });
  });

  it('returns 404 JSON for an unknown service segment', async () => {
    const res = await request(server()).get('/nonsense/foo').expect(404);
    expect(res.body).toEqual({ statusCode: 404, message: 'Unknown service route' });
  });

  // 30 Nov 2026: the proxy's pathRewrite left a bare segment (`/orders`, `/admin?x=1`) with no
  // path, the metrics label read req.path = null after the response, and the uncaught TypeError
  // took the gateway's process down. Whatever the upstream answers, the gateway must live on,
  // and the request is counted under `/`, the path its upstream was asked for.
  it.each(['/orders', '/admin?x=1'])('survives a bare service segment: %s', async (url) => {
    await request(server()).get(url);
    await request(server()).get('/health').expect(200);
    const metrics = await request(server()).get('/metrics').expect(200);
    expect(metrics.text).toContain('route="/"');
  });
});
