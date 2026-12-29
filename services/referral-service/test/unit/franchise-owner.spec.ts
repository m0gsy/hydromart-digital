import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthenticatedUser, DepotScopeGuard, Role, RolesGuard } from '@hydromart/platform';

import { ReferralController } from '../../src/modules/referral.controller';

// Owner decision 2026-12-29: a franchise owner reads the referral summary of the depots they own.
// Run through the real guards, because the decorators are the whole change.
describe('a franchise owner on ReferralController', () => {
  const OWN = '00000000-0000-4000-8000-00000000000a';
  const OTHER = '00000000-0000-4000-8000-00000000000b';
  const enter = async (method: keyof ReferralController, role: Role, query: object): Promise<boolean> => {
    const user = { sub: 'u1', role, phone: null, depotIds: [OWN] } as unknown as AuthenticatedUser;
    const context = {
      getHandler: () => ReferralController.prototype[method],
      getClass: () => ReferralController,
      switchToHttp: () => ({ getRequest: () => ({ params: {}, query, body: {}, user }) }),
    } as unknown as ExecutionContext;
    const reflector = new Reflector();
    return (
      new RolesGuard(reflector).canActivate(context) &&
      (await new DepotScopeGuard(reflector).canActivate(context))
    );
  };

  it.each([
    ['depotSummary', 'depotId'],
  ] as const)('%s: their own depot, not another, and no role that was closed before', async (method, key) => {
    await expect(enter(method, Role.FRANCHISE_OWNER, { [key]: OWN })).resolves.toBe(true);
    await expect(enter(method, Role.FRANCHISE_OWNER, { [key]: OTHER })).rejects.toThrow(ForbiddenException);
    for (const role of [Role.STAFF_DEPOT, Role.KEPALA_DEPOT]) {
      await expect(enter(method, role, { [key]: OWN })).rejects.toThrow(ForbiddenException);
    }
  });
});
