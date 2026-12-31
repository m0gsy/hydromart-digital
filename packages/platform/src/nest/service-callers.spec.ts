import { ExecutionContext, ForbiddenException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';

import { signServiceCall } from '../http/service-identity';
import { INTERNAL_KEY_HEADER, InternalCallers } from './internal-auth.guard';
import { JwtAuthGuard } from './jwt-auth.guard';
import * as metrics from './metrics';

/*
 * F-033: a service's key used to open every route people use, as SUPER_ADMIN, on each service it may
 * call at all. The dozen routes services do use name them now, with the same @InternalCallers the
 * internal routes have. A call nobody named is reported first, and refused where the stack says so.
 */
describe('a service on a route meant for people', () => {
  const { serviceKeys } = jest.requireActual<{
    serviceKeys: (calls: Record<string, string[]>, master: string) => Record<string, Record<string, string>>;
  }>('../../../../scripts/service-keys.cjs');
  const keys = serviceKeys({ dashboard: ['order'], crm: ['order'], order: [] }, 'a-master-key-that-stays-on-the-server');
  const PATH = '/api/v1/reports/sales';

  class Routes {
    @InternalCallers('dashboard')
    named() {}
    open() {}
  }

  const ask = async (caller: 'dashboard' | 'crm' | null, route: keyof Routes, env: Record<string, string> = {}) => {
    const header = caller
      ? signServiceCall(keys[caller]!.SERVICE_KEYS_OUT!.split('=')[1]!, { caller, callee: 'order', method: 'GET', path: PATH })
      : keys.order!.INTERNAL_SERVICE_KEY;
    const request = { method: 'GET', originalUrl: `${PATH}?from=x`, headers: { [INTERNAL_KEY_HEADER]: header }, user: undefined };
    const guard = new JwtAuthGuard(
      new Reflector(),
      {} as JwtService,
      { get: (name: string) => ({ ...keys.order, SERVICE_NAME: 'order', ...env })[name] } as unknown as ConfigService,
    );
    await guard.canActivate({
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => Routes.prototype[route],
      getClass: () => Routes,
    } as unknown as ExecutionContext);
    return request.user;
  };

  let warn: jest.SpyInstance;
  let degraded: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    degraded = jest.spyOn(metrics, 'reportDegraded').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const STRICT = { UNNAMED_SERVICE_CALLS: 'refuse' };

  it('is let in where the route names it, and nothing is reported', async () => {
    await expect(ask('dashboard', 'named', STRICT)).resolves.toMatchObject({ sub: 'system' });
    expect(warn).not.toHaveBeenCalled();
    expect(degraded).not.toHaveBeenCalled();
  });

  it.each([
    ['crm', 'named'],
    ['dashboard', 'open'],
  ] as const)('is reported and still let in where it is not named (%s, %s)', async (caller, route) => {
    await expect(ask(caller, route)).resolves.toMatchObject({ sub: 'system' });
    // Which service and which door, and never the query, which can hold a name or a phone number.
    expect(warn.mock.calls.flat().join(' ')).toContain(`${caller} called GET ${PATH},`);
    expect(degraded).toHaveBeenCalledWith('unnamed-service-call');
  });

  it('is refused there on a stack that says so', async () => {
    await expect(ask('crm', 'named', STRICT)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(ask('dashboard', 'open', STRICT)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('is let in without a name from inside the service’s own container', async () => {
    await expect(ask(null, 'open', STRICT)).resolves.toMatchObject({ sub: 'system' });
    expect(warn).not.toHaveBeenCalled();
  });
});
