import { ConfigService } from '@nestjs/config';

import { GatewayConfigService } from '../../src/config/gateway-config.service';

// Minimal ConfigService double: get(key, default) and getOrThrow(key).
function makeConfig(values: Record<string, string>): ConfigService {
  return {
    get: (key: string, def?: unknown) => (key in values ? values[key] : def),
    getOrThrow: (key: string) => {
      if (!(key in values)) throw new Error(`missing ${key}`);
      return values[key];
    },
  } as unknown as ConfigService;
}

const ALL_UPSTREAMS: Record<string, string> = {
  AUTH_SERVICE_URL: 'http://auth:1/',
  CUSTOMER_SERVICE_URL: 'http://customer:1',
  PRODUCT_SERVICE_URL: 'http://product:1',
  ORDER_SERVICE_URL: 'http://order:1',
  PAYMENT_SERVICE_URL: 'http://payment:1',
  DELIVERY_SERVICE_URL: 'http://delivery:1',
  DEPOT_SERVICE_URL: 'http://depot:1',
  DASHBOARD_SERVICE_URL: 'http://dashboard:1',
  LOYALTY_SERVICE_URL: 'http://loyalty:1',
  PROMO_SERVICE_URL: 'http://promo:1',
  REFERRAL_SERVICE_URL: 'http://referral:1',
  CRM_SERVICE_URL: 'http://crm:1',
  RECOMMENDATION_SERVICE_URL: 'http://reco:1',
  FORECAST_SERVICE_URL: 'http://forecast:1',
  PAYOUT_SERVICE_URL: 'http://payout:1',
  ADMIN_SERVICE_URL: 'http://admin:1',
  HR_SERVICE_URL: 'http://hr:1',
};

const BASE = {
  ...ALL_UPSTREAMS,
  GATEWAY_PORT: '8080',
  RATE_LIMIT_TTL_SECONDS: '60',
  RATE_LIMIT_MAX: '100',
  RATE_LIMIT_OTP_MAX: '20',
  RATE_LIMIT_OTP_WINDOW_SECONDS: '3600',
  RATE_LIMIT_BURST_MAX: '100',
};

describe('GatewayConfigService', () => {
  it('exposes port as a number', () => {
    expect(new GatewayConfigService(makeConfig(BASE)).port).toBe(8080);
  });

  it('defaults nodeEnv to development and reports isProduction false', () => {
    const svc = new GatewayConfigService(makeConfig(BASE));
    expect(svc.nodeEnv).toBe('development');
    expect(svc.isProduction).toBe(false);
  });

  it('reports isProduction true when NODE_ENV=production', () => {
    const svc = new GatewayConfigService(makeConfig({ ...BASE, NODE_ENV: 'production' }));
    expect(svc.isProduction).toBe(true);
  });

  it('splits, trims and drops empty CORS origins', () => {
    const svc = new GatewayConfigService(
      makeConfig({ ...BASE, CORS_ALLOWED_ORIGINS: 'http://a.com, http://b.com , ' }),
    );
    expect(svc.corsOrigins).toEqual([
      'http://a.com',
      'http://b.com',
      'https://localhost',
      'capacitor://localhost',
    ]);
  });

  it('defaults CORS origins when unset', () => {
    expect(new GatewayConfigService(makeConfig(BASE)).corsOrigins).toEqual([
      'http://localhost:3000',
      'https://localhost',
      'capacitor://localhost',
    ]);
  });

  // F2: the shipped app is served from `https://localhost`, so it is always allowed —
  // an env var that has to be edited by hand on the VPS is an env var that gets
  // forgotten, and the failure mode is every request from the app failing CORS.
  it('never duplicates a native origin the env already listed', () => {
    const svc = new GatewayConfigService(
      makeConfig({ ...BASE, CORS_ALLOWED_ORIGINS: 'https://localhost, http://a.com' }),
    );
    expect(svc.corsOrigins).toEqual(['https://localhost', 'http://a.com', 'capacitor://localhost']);
  });

  it('reads the rate-limit config as numbers', () => {
    expect(new GatewayConfigService(makeConfig(BASE)).rateLimit).toEqual({
      ttlSeconds: 60,
      limit: 100,
      // Its own ceiling: past this one every request is a paid SMS, not a CPU cycle.
      otpLimit: 20,
      otpWindowSeconds: 3600,
      burstLimit: 100,
    });
  });

  // AUTH-1: the OTP tier used to refill over `ttlSeconds`, so moving the general window moved
  // the paid-SMS ceiling with it. They are two settings now, read independently.
  it('reads the OTP window apart from the general limiter window', () => {
    const { ttlSeconds, otpWindowSeconds } = new GatewayConfigService(
      makeConfig({ ...BASE, RATE_LIMIT_TTL_SECONDS: '30', RATE_LIMIT_OTP_WINDOW_SECONDS: '7200' }),
    ).rateLimit;
    expect(ttlSeconds).toBe(30);
    expect(otpWindowSeconds).toBe(7200);
  });

  // F5: the kill switch is an env edit and a restart — no rebuild, no Play review. It is
  // off (0) unless somebody turns it on, which is how it will normally sit.
  it('reads the mobile version gate, defaulting to off', () => {
    expect(new GatewayConfigService(makeConfig(BASE)).mobile).toEqual({
      minVersionCode: 0,
      updateMessage: '',
    });
  });

  it('reads a configured minimum version and trims its message', () => {
    const svc = new GatewayConfigService(
      makeConfig({
        ...BASE,
        MOBILE_MIN_VERSION_CODE: '42',
        MOBILE_UPDATE_MESSAGE: '  Perbarui.  ',
      }),
    );
    expect(svc.mobile).toEqual({ minVersionCode: 42, updateMessage: 'Perbarui.' });
  });

  /*
   * N5. Two binaries are built from the same run and carry the SAME versionCode series, so
   * one global floor could not tell them apart: raising it to stop a broken customer
   * release also stopped every courier mid-delivery and every cashier mid-shift. A kill
   * switch nobody dares pull is not a kill switch.
   */
  it('answers a per-package floor when one is configured', () => {
    const svc = new GatewayConfigService(
      makeConfig({
        ...BASE,
        MOBILE_MIN_VERSION_CODE: '10',
        MOBILE_MIN_VERSION_CODE_BY_ID: 'id.hydromart.app=1200, id.hydromart.ops=0',
      }),
    );
    expect(svc.mobileFor('id.hydromart.app').minVersionCode).toBe(1200);
    // The ops app is explicitly NOT blocked by the customer app's floor.
    expect(svc.mobileFor('id.hydromart.ops').minVersionCode).toBe(0);
  });

  it('falls back to the global floor for a package nobody named', () => {
    const svc = new GatewayConfigService(
      makeConfig({ ...BASE, MOBILE_MIN_VERSION_CODE: '10', MOBILE_MIN_VERSION_CODE_BY_ID: 'id.hydromart.app=1200' }),
    );
    expect(svc.mobileFor('id.hydromart.ops').minVersionCode).toBe(10);
    // And for a build old enough not to send an id at all — the gate ships inside a binary
    // that cannot be changed later, so the old question must keep working.
    expect(svc.mobileFor().minVersionCode).toBe(10);
  });

  // This endpoint is on the path of every app launch. A typo must cost the aiming, not
  // the launch.
  it('ignores an unparseable entry instead of failing the launch', () => {
    const svc = new GatewayConfigService(
      makeConfig({ ...BASE, MOBILE_MIN_VERSION_CODE: '7', MOBILE_MIN_VERSION_CODE_BY_ID: 'id.hydromart.app=abc' }),
    );
    expect(svc.mobileFor('id.hydromart.app').minVersionCode).toBe(7);
  });

  it('maps every segment to its upstream and strips trailing slashes', () => {
    const map = new GatewayConfigService(makeConfig(BASE)).upstreams();
    expect(map.auth).toBe('http://auth:1'); // trailing slash stripped
    expect(map.customers).toBe('http://customer:1');
    expect(map['b2b-prospects']).toBe('http://customer:1');
    // the machine order routes in contracts/ai-v1 use the singular /order segment
    expect(map.orders).toBe('http://order:1');
    expect(map.order).toBe('http://order:1');
    // depot-service is reused across several public segments
    // the AI web's contract (contracts/ai-v1) uses the singular /depot segment
    expect(map.depot).toBe('http://depot:1');
    expect(map.incidents).toBe('http://depot:1');
    expect(map.approvals).toBe('http://depot:1');
    expect(map.procurement).toBe('http://depot:1');
    expect(map.shifts).toBe('http://depot:1');
    expect(map['visit-templates']).toBe('http://depot:1');
    expect(map.visits).toBe('http://depot:1');
    // hr-service backs many segments
    expect(map.employees).toBe('http://hr:1');
    expect(map['hr-reports']).toBe('http://hr:1');
    // Kasbon and the bonus-rule engine: the console calls both through the gateway.
    expect(map.loans).toBe('http://hr:1');
    expect(map['bonus-rules']).toBe('http://hr:1');
  });

  it('throws when a required upstream env var is missing', () => {
    const missingAuth: Record<string, string> = { ...BASE };
    delete missingAuth.AUTH_SERVICE_URL;
    expect(() => new GatewayConfigService(makeConfig(missingAuth)).upstreams()).toThrow(
      /AUTH_SERVICE_URL/,
    );
  });
});
