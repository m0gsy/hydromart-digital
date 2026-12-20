import { Logger } from '@nestjs/common';
import { ServiceUnavailableException } from '@nestjs/common';
import { SettingRow, SettingsCache } from '@hydromart/platform';

import {
  InvalidPricingWindowError,
  InvalidPurchaseOrderTransitionError,
} from '../../src/domain/errors';
import { DepotConfigService } from '../../src/config/depot-config.service';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { SettingsPrismaRepository } from '../../src/infrastructure/prisma/settings.prisma.repository';
import { HealthController } from '../../src/modules/health.controller';
import { LowStockAlertHttpAdapter } from '../../src/infrastructure/http/low-stock-alert.http.adapter';
import { nextShift, ShiftKind } from '../../src/domain/shift';

describe('DepotConfigService', () => {
  const env: Record<string, string> = {
    DEPOT_SERVICE_PORT: '3010',
    RATE_LIMIT_TTL_SECONDS: '60',
    RATE_LIMIT_MAX: '100',
    GALLON_DEPOSIT_IDR: '20000',
    APPROVAL_AUTO_PASS_IDR: '100000',
    DEPOT_HOLD_RECONCILE_MINUTES: '60',
  };
  const config = {
    get: jest.fn((key: string, dflt?: unknown) => (key in env ? env[key] : dflt)),
    getOrThrow: jest.fn((key: string) => env[key]),
  };
  const settings = { effective: jest.fn((_k, _t, envValue: number) => envValue) };
  const svc = new DepotConfigService(config as never, settings as never);

  // HD-22: only a plain https URL turns the /waralaba cutover on; anything else is off.
  it('reads the partner form URL, and treats blank or a non-https value as off', () => {
    expect(svc.franchiseLeadFormUrl).toBeNull();
    env.FRANCHISE_LEAD_FORM_URL = ' https://ai.example.test/daftar-mitra ';
    expect(svc.franchiseLeadFormUrl).toBe('https://ai.example.test/daftar-mitra');
    env.FRANCHISE_LEAD_FORM_URL = 'http://ai.example.test/daftar-mitra';
    expect(svc.franchiseLeadFormUrl).toBeNull();
    env.FRANCHISE_LEAD_FORM_URL = 'javascript:alert(1)';
    expect(svc.franchiseLeadFormUrl).toBeNull();
    // Boots anyway: one warning naming the key, never the value; nothing for blank or a good URL.
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    svc.onModuleInit();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('FRANCHISE_LEAD_FORM_URL');
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('alert');
    env.FRANCHISE_LEAD_FORM_URL = 'https://ai.example.test/x';
    svc.onModuleInit();
    delete env.FRANCHISE_LEAD_FORM_URL;
    svc.onModuleInit();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('reads env-derived and tunable config values', () => {
    expect(svc.nodeEnv).toBe('development');
    expect(svc.isProduction).toBe(false);
    expect(svc.port).toBe(3010);
    expect(svc.rateLimit).toEqual({ ttlSeconds: 60, limit: 100 });
    // K-1: one getter behind both names, so a pricing rule's "today" and a daily close's
    // "today" are the same day.
    expect(svc.pricingTimeZone).toBe('Asia/Jakarta');
    expect(svc.businessTimeZone).toBe(svc.pricingTimeZone);
    // Blank = the daily close's courier-COD half fails closed rather than reporting zero.
    expect(svc.deliveryServiceUrl).toBe('');
    expect(svc.crmServiceUrl).toBe('');
    expect(svc.alertPhone).toBe('');
    expect(svc.internalServiceKey).toBe('');
    expect(svc.paymentServiceUrl).toBe('');
    // CA-2-58: blank = a depot complaint is not mirrored to head office, and the incident
    // says so on its own row rather than pretending it was forwarded.
    expect(svc.adminServiceUrl).toBe('');
    // H-29: blank = no audit trail in this environment, and a trailing slash is stripped
    // so the route is not built with a double slash.
    expect(svc.authServiceUrl).toBe('');
    // INV-2: a number, not the text the environment hands over.
    expect(svc.holdReconcileMinutes).toBe(60);
    // Both the default (no depotId) and explicit-depotId branches of each tunable getter.
    expect(svc.gallonDepositIdr()).toBe(20000);
    expect(svc.gallonDepositIdr('depot-1')).toBe(20000);
    expect(svc.approvalAutoPassIdr()).toBe(100000);
    expect(svc.approvalAutoPassIdr('depot-1')).toBe(100000);
  });

  // Self-pickup switch: a constant 0 default (there is no env variable behind it), then the
  // network row, then the depot's own row — the real cache resolves the order, not a stub.
  it('pickupEnabled: off by default, the network row turns it on, a depot row beats the network row', async () => {
    const rows: SettingRow[] = [];
    const cache = new SettingsCache({ loadAll: async () => [...rows] });
    const real = new DepotConfigService(config as never, cache);
    const row = (scope: 'GLOBAL' | 'DEPOT', depotId: string | null, value: string): SettingRow => ({
      scope,
      depotId,
      key: 'pickupEnabled',
      value,
    });

    await cache.refresh();
    expect(real.pickupEnabled()).toBe(false);
    expect(real.pickupEnabled('depot-1')).toBe(false);

    rows.push(row('GLOBAL', null, '1'));
    await cache.refresh();
    expect(real.pickupEnabled()).toBe(true);
    expect(real.pickupEnabled('depot-1')).toBe(true);

    // A depot that opted out stays out while the network is on, and one that opted in stays in.
    rows.push(row('DEPOT', 'depot-2', '0'));
    await cache.refresh();
    expect(real.pickupEnabled('depot-1')).toBe(true);
    expect(real.pickupEnabled('depot-2')).toBe(false);

    rows.length = 0;
    rows.push(row('GLOBAL', null, '0'), row('DEPOT', 'depot-3', '1'));
    await cache.refresh();
    expect(real.pickupEnabled('depot-3')).toBe(true);
    expect(real.pickupEnabled('depot-1')).toBe(false);
    expect(real.pickupEnabled()).toBe(false);
  });

  it('strips a trailing slash from the audit-trail base URL', () => {
    env.AUTH_SERVICE_URL = 'http://auth:3001//';
    expect(svc.authServiceUrl).toBe('http://auth:3001');
    delete env.AUTH_SERVICE_URL;
  });

  it('trims and drops blank CORS origins', () => {
    config.get.mockImplementationOnce(() => ' a , ,b ');
    expect(svc.corsOrigins).toEqual(['a', 'b']);
  });

  it('flags production when NODE_ENV=production', () => {
    env.NODE_ENV = 'production';
    expect(svc.isProduction).toBe(true);
    delete env.NODE_ENV;
  });

  it('defaults QRIS storage to local disk and strips a trailing slash from the public base', () => {
    expect(svc.storageDriver).toBe('local');
    expect(svc.storageLocalDir).toBe('./var/uploads');
    expect(svc.storagePublicBaseUrl).toBe('http://localhost:3007');

    env.STORAGE_PUBLIC_BASE_URL = 'https://cdn.example/bucket//';
    expect(svc.storagePublicBaseUrl).toBe('https://cdn.example/bucket');
    delete env.STORAGE_PUBLIC_BASE_URL;
  });

  it('reads the S3 block when the driver is s3', () => {
    Object.assign(env, {
      STORAGE_DRIVER: 's3',
      STORAGE_S3_ENDPOINT: 'https://nos.jkt-1.neo.id',
      STORAGE_S3_BUCKET: 'hydromart-depots',
      STORAGE_S3_ACCESS_KEY_ID: 'k',
      STORAGE_S3_SECRET_ACCESS_KEY: 's',
    });
    expect(svc.storageDriver).toBe('s3');
    expect(svc.s3).toEqual({
      endpoint: 'https://nos.jkt-1.neo.id',
      region: 'auto',
      bucket: 'hydromart-depots',
      accessKeyId: 'k',
      secretAccessKey: 's',
    });
    for (const k of [
      'STORAGE_DRIVER',
      'STORAGE_S3_ENDPOINT',
      'STORAGE_S3_BUCKET',
      'STORAGE_S3_ACCESS_KEY_ID',
      'STORAGE_S3_SECRET_ACCESS_KEY',
    ]) {
      delete env[k];
    }
  });
});

describe('PrismaService lifecycle', () => {
  it('connects on init and disconnects on destroy', async () => {
    const prisma = new PrismaService();
    const connect = jest.spyOn(prisma, '$connect').mockResolvedValue(undefined);
    const disconnect = jest.spyOn(prisma, '$disconnect').mockResolvedValue(undefined);
    await prisma.onModuleInit();
    await prisma.onModuleDestroy();
    expect(connect).toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalled();
  });
});

describe('SettingsPrismaRepository', () => {
  const serviceSetting = {
    findMany: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
    create: jest.fn(),
    deleteMany: jest.fn(),
  };
  const prisma = { serviceSetting } as unknown as PrismaService;
  const repo = new SettingsPrismaRepository(prisma);
  beforeEach(() => jest.clearAllMocks());

  it('maps loaded rows to SettingRow', async () => {
    serviceSetting.findMany.mockResolvedValue([
      { scope: 'GLOBAL', depotId: null, key: 'k', value: '1' },
    ]);
    expect(await repo.loadAll()).toEqual([
      { scope: 'GLOBAL', depotId: null, key: 'k', value: '1' },
    ]);
  });

  it('updates an existing row on upsert', async () => {
    serviceSetting.findFirst.mockResolvedValue({ id: 'row-1' });
    await repo.upsert({ scope: 'DEPOT', depotId: 'd', key: 'k', value: '2', updatedBy: 'u' });
    expect(serviceSetting.update).toHaveBeenCalledWith({
      where: { id: 'row-1' },
      data: { value: '2', updatedBy: 'u' },
    });
    expect(serviceSetting.create).not.toHaveBeenCalled();
  });

  it('creates a new row when none exists', async () => {
    serviceSetting.findFirst.mockResolvedValue(null);
    await repo.upsert({ scope: 'GLOBAL', depotId: null, key: 'k', value: '3', updatedBy: 'u' });
    expect(serviceSetting.create).toHaveBeenCalledWith({
      data: { scope: 'GLOBAL', depotId: null, key: 'k', value: '3', updatedBy: 'u' },
    });
  });

  it('removes by scope/depot/key', async () => {
    await repo.remove('DEPOT', 'd', 'k');
    expect(serviceSetting.deleteMany).toHaveBeenCalledWith({
      where: { scope: 'DEPOT', depotId: 'd', key: 'k' },
    });
  });
});

describe('HealthController', () => {
  it('reports ok when the database probe succeeds', async () => {
    const prisma = { $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]) };
    const status = await new HealthController(prisma as never).check();
    expect(status).toMatchObject({ status: 'ok', checks: { database: 'up' } });
  });

  it('throws ServiceUnavailable when the database probe fails', async () => {
    const prisma = { $queryRaw: jest.fn().mockRejectedValue(new Error('down')) };
    await expect(new HealthController(prisma as never).check()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});

describe('LowStockAlertHttpAdapter timeout', () => {
  afterEach(() => jest.useRealTimers());

  it('aborts the request when crm-service hangs past the timeout', async () => {
    jest.useFakeTimers();
    const abort = jest.fn(() => rejectFetch(new Error('The operation was aborted')));
    const AbortSpy = jest
      .spyOn(global, 'AbortController')
      .mockImplementation(() => ({ abort, signal: {} }) as never);
    let rejectFetch: (e: Error) => void = () => {};
    global.fetch = jest.fn(
      () =>
        new Promise((_resolve, reject) => {
          rejectFetch = reject;
        }),
    ) as never;
    const config = {
      alertPhone: '628',
      crmServiceUrl: 'http://crm',
      internalServiceKey: 'k',
    } as never;
    const promise = new LowStockAlertHttpAdapter(config).emit(
      { depotId: 'd', depotName: 'D', label: 'L', quantity: 1, minimum: 2 },
      'Bearer x',
    );
    jest.advanceTimersByTime(5000);
    expect(abort).toHaveBeenCalled();
    // The abort rejects the pending fetch; emit fails open (resolves) — no dangling promise.
    await expect(promise).resolves.toBeUndefined();
    AbortSpy.mockRestore();
  });
});

describe('domain errors with optional messages', () => {
  it('uses the default and a custom message for windowed errors', () => {
    expect(new InvalidPricingWindowError().message).toBe('Invalid pricing rule window.');
    expect(new InvalidPricingWindowError('custom window').message).toBe('custom window');
    expect(new InvalidPurchaseOrderTransitionError().message).toBe(
      'This purchase order cannot make that transition.',
    );
    expect(new InvalidPurchaseOrderTransitionError('custom transition').message).toBe(
      'custom transition',
    );
  });
});

describe('nextShift cycle', () => {
  it('cycles MORNING → EVENING → OFF → MORNING', () => {
    expect(nextShift(ShiftKind.MORNING)).toBe(ShiftKind.EVENING);
    expect(nextShift(ShiftKind.EVENING)).toBe(ShiftKind.OFF);
    expect(nextShift(ShiftKind.OFF)).toBe(ShiftKind.MORNING);
  });
});
