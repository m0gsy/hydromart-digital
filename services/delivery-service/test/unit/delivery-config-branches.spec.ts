import { buildTestConfig } from '../support/fakes';

/**
 * Gap-fill: exercises every DeliveryConfigService getter (URLs, storage, s3, rate
 * limit) plus its ternary/replace branches, which the behaviour-focused specs never
 * touch. Pure delegation to ConfigService — no I/O.
 */
describe('DeliveryConfigService getters', () => {
  it('trims trailing slashes off the required service URLs', () => {
    const cfg = buildTestConfig({
      ORDER_SERVICE_URL: 'http://order:3004///',
      DEPOT_SERVICE_URL: 'http://depot:3007/',
      PAYMENT_SERVICE_URL: 'http://pay:3005//',
    });
    expect(cfg.orderServiceUrl).toBe('http://order:3004');
    expect(cfg.depotServiceUrl).toBe('http://depot:3007');
    expect(cfg.paymentServiceUrl).toBe('http://pay:3005');
  });

  it('treats blank optional integration URLs/keys as disabled', () => {
    const cfg = buildTestConfig();
    expect(cfg.crmServiceUrl).toBe('');
    expect(cfg.payoutServiceUrl).toBe('');
    expect(cfg.internalServiceKey).toBe('');
    expect(cfg.authServiceUrl).toBe('');
    expect(cfg.opsAlertPhone).toBe('');
  });

  it('trims the trailing slash off the auth-service URL', () => {
    expect(buildTestConfig({ AUTH_SERVICE_URL: 'http://auth:3001//' }).authServiceUrl).toBe(
      'http://auth:3001',
    );
  });

  it('trims configured optional integration URLs when present', () => {
    const cfg = buildTestConfig({
      CRM_SERVICE_URL: 'http://crm:3009/',
      PAYOUT_SERVICE_URL: 'http://payout:3010//',
      INTERNAL_SERVICE_KEY: 'k-123',
      OPS_ALERT_PHONE: '628123',
    });
    expect(cfg.crmServiceUrl).toBe('http://crm:3009');
    expect(cfg.payoutServiceUrl).toBe('http://payout:3010');
    expect(cfg.internalServiceKey).toBe('k-123');
    expect(cfg.opsAlertPhone).toBe('628123');
  });

  it('exposes port, node env, and the production flag', () => {
    const dev = buildTestConfig();
    expect(dev.port).toBe(3006);
    expect(dev.nodeEnv).toBe('test');
    expect(dev.isProduction).toBe(false);
    const prod = buildTestConfig({ NODE_ENV: 'production' });
    expect(prod.isProduction).toBe(true);
  });

  it('parses CORS origins, dropping blanks, and the rate-limit tuple', () => {
    const cfg = buildTestConfig({
      CORS_ALLOWED_ORIGINS: 'http://a.test, http://b.test , ,',
      RATE_LIMIT_TTL_SECONDS: '30',
      RATE_LIMIT_MAX: '50',
    });
    expect(cfg.corsOrigins).toEqual(['http://a.test', 'http://b.test']);
    expect(cfg.rateLimit).toEqual({ ttlSeconds: 30, limit: 50 });
  });

  it('defaults the storage driver to local and can switch to s3', () => {
    expect(buildTestConfig().storageDriver).toBe('local');
    expect(buildTestConfig({ STORAGE_DRIVER: 'local' }).storageDriver).toBe('local');
    expect(buildTestConfig({ STORAGE_DRIVER: 's3' }).storageDriver).toBe('s3');
  });

  it('exposes local storage dir + trimmed public base url', () => {
    const cfg = buildTestConfig({
      STORAGE_LOCAL_DIR: '/data/uploads',
      STORAGE_PUBLIC_BASE_URL: 'http://cdn.test/',
    });
    expect(cfg.storageLocalDir).toBe('/data/uploads');
    expect(cfg.storagePublicBaseUrl).toBe('http://cdn.test');
  });

  it('builds the s3 config from the required + defaulted env keys', () => {
    const cfg = buildTestConfig({
      STORAGE_S3_ENDPOINT: 'http://minio:9000',
      STORAGE_S3_BUCKET: 'pod',
      STORAGE_S3_ACCESS_KEY_ID: 'ak',
      STORAGE_S3_SECRET_ACCESS_KEY: 'sk',
    });
    expect(cfg.s3).toEqual({
      endpoint: 'http://minio:9000',
      region: 'auto',
      bucket: 'pod',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
    });
  });

  it('resolves the per-depot business tunables (env fallback)', () => {
    const cfg = buildTestConfig();
    expect(cfg.maxActiveDeliveriesPerDriver('d1')).toBe(1);
    expect(cfg.shiftCheckInRadiusMeters('d1')).toBe(200);
    expect(cfg.shiftBreakQuotaMinutes('d1')).toBe(60);
    expect(cfg.noShowMinContactAttempts('d1')).toBe(2);
    expect(cfg.noShowMinWaitSeconds('d1')).toBe(300);
    expect(cfg.slaMinutes('d1')).toBe(120);
    expect(cfg.courierWeeklyTarget('d1')).toBe(45);
  });

  /*
   * The tunables with no env var at all: their default lives in the code, so nothing in
   * `.env` can move them and only a settings row can. S1's pair is born DEAD at 0 —
   * shipping a new way to claim work switched on by default changes how a depot dispatches
   * before anybody there has agreed to it.
   */
  it('defaults the code-only tunables, per depot and globally', () => {
    const cfg = buildTestConfig();
    expect(cfg.offlineMaxAgeHours()).toBe(12);
    expect(cfg.offlineMaxAgeHours('d1')).toBe(12);
    expect(cfg.courierSelfClaimEnabled()).toBe(0);
    expect(cfg.courierSelfClaimEnabled('d1')).toBe(0);
    expect(cfg.courierSelfClaimWaitMinutes()).toBe(10);
    expect(cfg.courierSelfClaimWaitMinutes('d1')).toBe(10);
  });

  it('lets one depot turn self-claim on without turning it on everywhere', () => {
    const cfg = buildTestConfig({}, [
      { scope: 'DEPOT', depotId: 'd1', key: 'courierSelfClaimEnabled', value: '1' },
      { scope: 'DEPOT', depotId: 'd1', key: 'courierSelfClaimWaitMinutes', value: '30' },
    ]);
    expect(cfg.courierSelfClaimEnabled('d1')).toBe(1);
    expect(cfg.courierSelfClaimWaitMinutes('d1')).toBe(30);
    // …and every other depot, and the global fallback, are untouched.
    expect(cfg.courierSelfClaimEnabled('d2')).toBe(0);
    expect(cfg.courierSelfClaimEnabled()).toBe(0);
  });
});
