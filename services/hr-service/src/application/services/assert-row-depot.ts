import { AuthenticatedUser, Role, assertDepotAccess } from '@hydromart/platform';

/**
 * Who may write a row that belongs to a depot, or to none (a national holiday, a network-wide shift).
 *
 * A row of no depot is every depot's, so a franchise owner is refused it: they run the depots they own
 * and nothing beyond (owner, 2026-12-29). For everybody else the depot is checked when there is one,
 * as these services always did.
 */
export function assertRowDepot(user: AuthenticatedUser, depotId: string | null | undefined): void {
  if (depotId || user.role === Role.FRANCHISE_OWNER) assertDepotAccess(user, depotId);
}
