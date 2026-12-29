import { ForbiddenException } from '@nestjs/common';

import { Role } from '../domain/role.enum';
import { assertDepotAccess, assertRowDepot, depotScopeIds, depotWhere, reportScopeIds } from './depot-scope';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const C = '33333333-3333-3333-3333-333333333333';

describe('depotScopeIds', () => {
  it('forces a locked role to its own depot, allowing only its own request', () => {
    expect(depotScopeIds({ role: Role.KEPALA_DEPOT, depotId: A })).toEqual([A]);
    expect(depotScopeIds({ role: Role.KEPALA_DEPOT, depotId: A }, A)).toEqual([A]);
    expect(depotScopeIds({ role: Role.STAFF_DEPOT, depotId: A })).toEqual([A]);
  });

  it('forbids a locked role asking for another depot', () => {
    expect(() => depotScopeIds({ role: Role.KEPALA_DEPOT, depotId: A }, B)).toThrow(
      ForbiddenException,
    );
  });

  it('forbids a locked role with no assigned depot', () => {
    expect(() => depotScopeIds({ role: Role.KEPALA_DEPOT, depotId: null })).toThrow(
      ForbiddenException,
    );
  });

  // The bug this rename exists to prevent: a supervisor covering many depots must not be
  // narrowed to one of them by a list endpoint that forgot to handle a set.
  it('returns the WHOLE set for a supervisor listing without a filter', () => {
    expect(depotScopeIds({ role: Role.SUPERVISOR, depotIds: [A, B, C] })).toEqual([A, B, C]);
    expect(depotScopeIds({ role: Role.MANAGER, depotIds: [A, B] })).toEqual([A, B]);
  });

  it('narrows a supervisor to one depot inside their set, and forbids one outside it', () => {
    expect(depotScopeIds({ role: Role.SUPERVISOR, depotIds: [A, B] }, B)).toEqual([B]);
    expect(() => depotScopeIds({ role: Role.SUPERVISOR, depotIds: [A, B] }, C)).toThrow(
      ForbiddenException,
    );
  });

  it('forbids a scoped role with an empty set — nothing assigned means nothing seen', () => {
    expect(() => depotScopeIds({ role: Role.SUPERVISOR, depotIds: [] })).toThrow(
      ForbiddenException,
    );
    expect(() => depotScopeIds({ role: Role.ASSISTANT_SUPERVISOR, depotIds: [] }, A)).toThrow(
      ForbiddenException,
    );
  });

  // A franchise owner is no longer network-wide: a list with no filter is THEIR depots, and one
  // they own none of is refused rather than answered with the whole network.
  it('scopes a franchise owner to the depots they own', () => {
    expect(depotScopeIds({ role: Role.FRANCHISE_OWNER, depotIds: [A, B] })).toEqual([A, B]);
    expect(depotScopeIds({ role: Role.FRANCHISE_OWNER, depotIds: [A, B] }, B)).toEqual([B]);
    expect(() => depotScopeIds({ role: Role.FRANCHISE_OWNER, depotIds: [A] }, C)).toThrow(
      ForbiddenException,
    );
    expect(() => depotScopeIds({ role: Role.FRANCHISE_OWNER, depotIds: [] })).toThrow(
      ForbiddenException,
    );
    expect(() => assertDepotAccess({ role: Role.FRANCHISE_OWNER, depotIds: [A] }, C)).toThrow(
      ForbiddenException,
    );
  });

  // The guard resolves an owner's set; a caller built by hand without it has none. A token depot is
  // a placement for staff and no claim for an owner, so it must not stand in for the resolved set.
  it('gives a franchise owner built without the resolved set no depot, whatever their token says', () => {
    const owner = { role: Role.FRANCHISE_OWNER, depotId: A };
    expect(() => depotScopeIds(owner)).toThrow(ForbiddenException);
    expect(() => assertDepotAccess(owner, A)).toThrow(ForbiddenException);
    // Staff keep theirs: the placement IS their claim.
    expect(depotScopeIds({ role: Role.KEPALA_DEPOT, depotId: A })).toEqual([A]);
  });

  it('lets bypass roles see all (undefined) or one requested depot', () => {
    expect(depotScopeIds({ role: Role.HEAD_OFFICE, depotId: null })).toBeUndefined();
    expect(depotScopeIds({ role: Role.DIREKTUR, depotId: null })).toBeUndefined();
    expect(depotScopeIds({ role: Role.SUPER_ADMIN, depotId: null }, B)).toEqual([B]);
    expect(depotScopeIds(undefined)).toBeUndefined();
  });
});

describe('assertDepotAccess', () => {
  it('accepts any depot in the caller set and rejects the rest', () => {
    expect(() => assertDepotAccess({ role: Role.SUPERVISOR, depotIds: [A, B] }, B)).not.toThrow();
    expect(() => assertDepotAccess({ role: Role.SUPERVISOR, depotIds: [A, B] }, C)).toThrow(
      ForbiddenException,
    );
  });

  it('falls back to the token depot when the guard has not filled the set in', () => {
    expect(() => assertDepotAccess({ role: Role.KEPALA_DEPOT, depotId: A }, A)).not.toThrow();
    expect(() => assertDepotAccess({ role: Role.KEPALA_DEPOT, depotId: A }, B)).toThrow(
      ForbiddenException,
    );
  });

  it('rejects a null resource depot for a scoped caller, and ignores unscoped ones', () => {
    expect(() => assertDepotAccess({ role: Role.SUPERVISOR, depotIds: [A] }, null)).toThrow(
      ForbiddenException,
    );
    expect(() => assertDepotAccess({ role: Role.HEAD_OFFICE, depotId: null }, null)).not.toThrow();
    expect(() => assertDepotAccess(undefined, C)).not.toThrow();
  });
});

describe('assertRowDepot', () => {
  it('lets a franchise owner write a row of their own depot, never one of another or of no depot', () => {
    const owner = { role: Role.FRANCHISE_OWNER, depotIds: [A] };
    expect(() => assertRowDepot(owner, A)).not.toThrow();
    for (const theirs of [B, null, undefined]) {
      expect(() => assertRowDepot(owner, theirs)).toThrow(ForbiddenException);
    }
  });

  it('checks the depot of everybody else only when the row has one', () => {
    const manager = { role: Role.MANAGER, depotIds: [A] };
    expect(() => assertRowDepot(manager, null)).not.toThrow();
    expect(() => assertRowDepot(manager, A)).not.toThrow();
    expect(() => assertRowDepot(manager, B)).toThrow(ForbiddenException);
    expect(() => assertRowDepot({ role: Role.HEAD_OFFICE }, B)).not.toThrow();
  });
});

describe('depotWhere', () => {
  it('builds an IN filter, or none at all for an unscoped caller', () => {
    expect(depotWhere([A, B])).toEqual({ in: [A, B] });
    expect(depotWhere(undefined)).toBeUndefined();
  });
});

/*
 * SEC-AUDIT XCUT-3. A report route reads a depot SELECTOR, and DepotScopeGuard only checks the
 * depots a request NAMES — so a depot-scoped caller who named none passed the guard and the
 * handler read the absent filter as "every depot". This is the answer both halves need: what
 * the caller asked for when they asked, and what they are responsible for when they did not.
 */
describe('reportScopeIds', () => {
  const manager = { role: Role.MANAGER, depotId: null, depotIds: [A, B] };

  it('keeps what the caller asked for — the guard has already checked it', () => {
    expect(reportScopeIds(manager, [A])).toEqual([A]);
    expect(reportScopeIds(manager, A)).toEqual([A]);
    expect(reportScopeIds(manager, `${A},${B}`)).toEqual([A, B]);
  });

  it('falls back to the depots a scoped caller is responsible for', () => {
    expect(reportScopeIds(manager)).toEqual([A, B]);
    expect(reportScopeIds(manager, '')).toEqual([A, B]);
    expect(reportScopeIds(manager, [])).toEqual([A, B]);
  });

  it('leaves a network-wide caller unfiltered', () => {
    expect(reportScopeIds({ role: Role.HEAD_OFFICE, depotId: null })).toBeUndefined();
  });
});
