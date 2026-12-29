import { ForbiddenException } from '@nestjs/common';
import { OWNER_GRANTABLE_ROLES } from '@hydromart/access';
import { AuthenticatedUser, Role, assertDepotAccess } from '@hydromart/platform';

import { Employee } from '../../../prisma/generated/client';
import { homeDepotOf } from '../../domain/depot-on';

/** Kept under this name for this service's callers; the rule itself is shared. */
export { assertRowDepot } from '@hydromart/platform';

/**
 * Whose record, pay and days a franchise owner may change: the depot staff and heads of depot who BELONG
 * to a depot they own (owner, 2026-12-29).
 *
 * Not somebody lent in, who is another depot's person and often another company's. Not a manager or
 * supervisor placed there, who answers to head office and holds rights over other depots. A login with no
 * jabatan on its HR record is one of those too: a custom role is kept only on the login.
 */
export function assertOwnersPerson(
  user: AuthenticatedUser,
  employee: Pick<Employee, 'role' | 'authSubjectId' | 'depotId' | 'homeDepotId'>,
): void {
  if (user.role !== Role.FRANCHISE_OWNER) return;
  assertDepotAccess(user, homeDepotOf(employee));
  const theirs = employee.role
    ? (OWNER_GRANTABLE_ROLES as readonly string[]).includes(employee.role)
    : !employee.authSubjectId;
  if (!theirs) {
    throw new ForbiddenException('Karyawan dengan jabatan ini diatur kantor pusat, bukan pemilik depot.');
  }
}

/** The same question, for a caller that has another path when the answer is no. */
export function isOwnersPerson(...args: Parameters<typeof assertOwnersPerson>): boolean {
  try {
    assertOwnersPerson(...args);
    return true;
  } catch {
    return false;
  }
}
