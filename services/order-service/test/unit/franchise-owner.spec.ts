import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthenticatedUser, DepotScopeGuard, Role, RolesGuard } from '@hydromart/platform';

import { ReportController } from '../../src/modules/report.controller';

// Owner decision 2026-12-29: a franchise owner reads the ratings and the comparison of the depots they own.
// Run through the real guards, because the decorators are the whole change.
describe('a franchise owner on ReportController', () => {
  const OWN = '00000000-0000-4000-8000-00000000000a';
  const OTHER = '00000000-0000-4000-8000-00000000000b';
  const enter = async (method: keyof ReportController, role: Role, query: object): Promise<boolean> => {
    const user = { sub: 'u1', role, phone: null, depotIds: [OWN] } as unknown as AuthenticatedUser;
    const context = {
      getHandler: () => ReportController.prototype[method],
      getClass: () => ReportController,
      switchToHttp: () => ({ getRequest: () => ({ params: {}, query, body: {}, user }) }),
    } as unknown as ExecutionContext;
    const reflector = new Reflector();
    return (
      new RolesGuard(reflector).canActivate(context) &&
      (await new DepotScopeGuard(reflector).canActivate(context))
    );
  };

  it.each([
    ['depotRatings', 'depotId'],
    ['depotCompare', 'depotIds'],
  ] as const)('%s: their own depot, not another, and no role that was closed before', async (method, key) => {
    await expect(enter(method, Role.FRANCHISE_OWNER, { [key]: OWN })).resolves.toBe(true);
    await expect(enter(method, Role.FRANCHISE_OWNER, { [key]: OTHER })).rejects.toThrow(ForbiddenException);
    for (const role of [Role.STAFF_DEPOT, Role.KEPALA_DEPOT]) {
      await expect(enter(method, role, { [key]: OWN })).rejects.toThrow(ForbiddenException);
    }
  });

  it('compares several of their depots, and refuses the list when one is not theirs', async () => {
    await expect(enter('depotCompare', Role.FRANCHISE_OWNER, { depotIds: `${OWN},${OTHER}` })).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('asks the rating roll-up, which names no depot, for their own depots alone', async () => {
    await expect(enter('ratingByDepot', Role.FRANCHISE_OWNER, {})).resolves.toBe(true);
    await expect(enter('ratingByDepot', Role.KEPALA_DEPOT, {})).rejects.toThrow(ForbiddenException);
    const reports = { ratingByDepot: jest.fn() };
    const controller = new ReportController(reports as never, {} as never);
    const owner = { sub: 'u1', role: Role.FRANCHISE_OWNER, depotIds: [OWN] } as unknown as AuthenticatedUser;
    await controller.ratingByDepot({} as never, owner);
    expect(reports.ratingByDepot).toHaveBeenCalledWith(expect.anything(), [OWN]);
  });

  it('keeps the reports that stay head office’s closed to them', async () => {
    await expect(enter('topCustomers', Role.FRANCHISE_OWNER, {})).rejects.toThrow(ForbiddenException);
  });
});
