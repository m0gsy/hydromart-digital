import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { loadDepotOverrides, loadOverrides } from '@hydromart/access';

import { Can, OwnerCan, Roles } from './decorators';
import { RolesGuard } from './roles.guard';

/**
 * `@OwnerCan` opens ONE route to a franchise owner without touching who else may use it.
 *
 * `hrAdmin` stands in for the route's own capability (no owner holds it) and `franchise` for the
 * owner's (nobody else holds it), so each test can tell which of the two was asked.
 */
class Routes {
  @Can('hrAdmin')
  @OwnerCan('franchise')
  opened(): void {}

  @Can('hrAdmin')
  closed(): void {}

  @OwnerCan('franchise')
  ownerOnlyMarker(): void {}

  @Roles('HR')
  @OwnerCan('franchise')
  rolesList(): void {}
}

@Can('hrAdmin')
class ClassGated {
  @OwnerCan('franchise')
  marked(): void {}
}

const OWN = '11111111-1111-4111-8111-111111111111';

function run(
  cls: new () => object,
  handler: string,
  role: string,
  request: Record<string, unknown> = {},
): boolean {
  const context = {
    getHandler: () => (cls.prototype as Record<string, unknown>)[handler],
    getClass: () => cls,
    switchToHttp: () => ({
      getRequest: () => ({ user: { sub: 'u1', role }, query: {}, params: {}, body: {}, ...request }),
    }),
  } as unknown as ExecutionContext;
  return new RolesGuard(new Reflector()).canActivate(context);
}

describe('@OwnerCan', () => {
  afterEach(() => {
    loadOverrides({});
    loadDepotOverrides([]);
  });

  it('lets a franchise owner use a route whose own capability they do not hold', () => {
    expect(run(Routes, 'opened', 'FRANCHISE_OWNER')).toBe(true);
  });

  it('leaves an unmarked route closed to the owner', () => {
    expect(() => run(Routes, 'closed', 'FRANCHISE_OWNER')).toThrow(ForbiddenException);
  });

  it('changes nothing for the roles the route already served', () => {
    for (const role of ['HR', 'HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN']) {
      expect(run(Routes, 'opened', role)).toBe(true);
    }
  });

  it('gives nobody else a way in', () => {
    for (const role of ['CUSTOMER', 'STAFF_DEPOT', 'KEPALA_DEPOT', 'FINANCE', 'MARKETING', 'C_sales']) {
      expect(() => run(Routes, 'opened', role)).toThrow(ForbiddenException);
    }
  });

  it('keeps a runtime edit of the route capability working for the other roles', () => {
    loadOverrides({ hrAdmin: ['MANAGER'] });
    expect(run(Routes, 'opened', 'MANAGER')).toBe(true);
    expect(() => run(Routes, 'opened', 'HR')).toThrow(ForbiddenException);
    expect(run(Routes, 'opened', 'FRANCHISE_OWNER')).toBe(true);
  });

  it('is what decides for the owner, so taking the owner capability away closes the route', () => {
    loadOverrides({ franchise: [], hrAdmin: ['HR', 'FRANCHISE_OWNER'] });
    expect(() => run(Routes, 'opened', 'FRANCHISE_OWNER')).toThrow(ForbiddenException);
  });

  it('honours a per-depot deny of the owner capability', () => {
    loadDepotOverrides([
      { capability: 'franchise', roleKey: 'FRANCHISE_OWNER', depotId: OWN, effect: 'DENY' },
    ]);
    expect(() => run(Routes, 'opened', 'FRANCHISE_OWNER', { query: { depotId: OWN } })).toThrow(
      ForbiddenException,
    );
  });

  it('is no authorisation rule on its own: without @Can nobody gets in', () => {
    expect(() => run(Routes, 'ownerOnlyMarker', 'FRANCHISE_OWNER')).toThrow(ForbiddenException);
    expect(() => run(Routes, 'ownerOnlyMarker', 'SUPER_ADMIN')).toThrow(ForbiddenException);
  });

  it('does not open a @Roles list', () => {
    expect(() => run(Routes, 'rolesList', 'FRANCHISE_OWNER')).toThrow(ForbiddenException);
  });

  it('fails closed when the handler inherits its @Can from the class', () => {
    expect(() => run(ClassGated, 'marked', 'FRANCHISE_OWNER')).toThrow(ForbiddenException);
    expect(run(ClassGated, 'marked', 'HR')).toBe(true);
  });
});
