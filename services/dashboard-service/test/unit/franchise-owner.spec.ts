import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthenticatedUser, DepotScopeGuard, Role, RolesGuard } from '@hydromart/platform';

import { DashboardController } from '../../src/modules/dashboard.controller';

// Owner decision 2026-12-29: a franchise owner reads the monthly profit and loss of the depots they own.
// Run through the real guards, because the decorators are the whole change.
describe('a franchise owner on DashboardController', () => {
  const OWN = '00000000-0000-4000-8000-00000000000a';
  const OTHER = '00000000-0000-4000-8000-00000000000b';
  const enter = async (method: keyof DashboardController, role: Role, query: object): Promise<boolean> => {
    const user = { sub: 'u1', role, phone: null, depotIds: [OWN] } as unknown as AuthenticatedUser;
    const context = {
      getHandler: () => DashboardController.prototype[method],
      getClass: () => DashboardController,
      switchToHttp: () => ({ getRequest: () => ({ params: {}, query, body: {}, user }) }),
    } as unknown as ExecutionContext;
    const reflector = new Reflector();
    return (
      new RolesGuard(reflector).canActivate(context) &&
      (await new DepotScopeGuard(reflector).canActivate(context))
    );
  };

  it.each([
    ['monthlyPnl', 'depotId'],
  ] as const)('%s: their own depot, not another, and no role that was closed before', async (method, key) => {
    await expect(enter(method, Role.FRANCHISE_OWNER, { [key]: OWN })).resolves.toBe(true);
    await expect(enter(method, Role.FRANCHISE_OWNER, { [key]: OTHER })).rejects.toThrow(ForbiddenException);
    for (const role of [Role.STAFF_DEPOT, Role.KEPALA_DEPOT]) {
      await expect(enter(method, role, { [key]: OWN })).rejects.toThrow(ForbiddenException);
    }
  });

  it('answers the network P&L, which names no depot, for their own depots alone', async () => {
    await expect(enter('networkPnl', Role.FRANCHISE_OWNER, {})).resolves.toBe(true);
    await expect(enter('networkPnl', Role.KEPALA_DEPOT, {})).rejects.toThrow(ForbiddenException);
    const dashboard = { networkPnl: jest.fn() };
    const controller = new DashboardController(dashboard as never, {} as never);
    const owner = { sub: 'u1', role: Role.FRANCHISE_OWNER, depotIds: [OWN] } as unknown as AuthenticatedUser;
    await controller.networkPnl({ month: '2026-12' } as never, 'Bearer x', owner);
    // The last argument: payroll and net profit are theirs to read (payrollRead).
    expect(dashboard.networkPnl).toHaveBeenCalledWith('2026-12', 'Bearer x', [OWN], true);
  });

  it('keeps the rest of the class closed to them', async () => {
    for (const method of ['legalEntityPnl', 'executive', 'network'] as const) {
      await expect(enter(method, Role.FRANCHISE_OWNER, {})).rejects.toThrow(ForbiddenException);
    }
  });

  it('leaves every role that read the P&L before reading it still', async () => {
    for (const role of [Role.MANAGER, Role.SUPERVISOR, Role.ASSISTANT_SUPERVISOR]) {
      await expect(enter('monthlyPnl', role, { depotId: OWN })).resolves.toBe(true);
      await expect(enter('networkPnl', role, {})).resolves.toBe(true);
    }
  });
});
