import { ForbiddenException } from '@nestjs/common';

import { can, type Capability } from '@hydromart/access';

import { Role } from '../domain/role.enum';
import { AuthenticatedUser } from '../http/authenticated-user';

/**
 * The imperative twin of `@Can`, for a decision taken INSIDE a handler rather than on
 * the route — "writing a per-depot setting needs depotAdmin, writing the GLOBAL default
 * needs more". A route decorator cannot express that, because the answer depends on the
 * request body.
 *
 * Reads the same live map as the guard, so the two can never disagree.
 */
export function assertCapability(
  user: Pick<AuthenticatedUser, 'role'> | undefined,
  capability: Capability,
  depotId?: string | null,
): void {
  if (!user || !can(capability, user.role, depotId ? [depotId] : undefined)) {
    throw new ForbiddenException('You do not have permission to perform this action.');
  }
}

/**
 * The imperative twin of `@OwnerCan`: is this a franchise owner holding `capability`?
 *
 * For a rule INSIDE a service that a franchise owner is not held to at their own depot (a ceiling, a
 * second pair of eyes). False for every other role, SUPER_ADMIN included, so asking it never changes
 * what they may do. It does not say the depot is theirs: assert that first (`assertDepotAccess`).
 */
export function ownerCan(
  user: Pick<AuthenticatedUser, 'role'> | undefined,
  capability: Capability,
  depotId?: string | null,
): boolean {
  return (
    user?.role === Role.FRANCHISE_OWNER &&
    can(capability, user.role, depotId ? [depotId] : undefined)
  );
}
