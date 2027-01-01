import { ForbiddenException } from '@nestjs/common';
import { AuthenticatedUser, Role } from '@hydromart/platform';

import { SupervisionPort } from '../ports/supervision.port';

/**
 * Who alone decides what the people of this depot ask for: the assistant supervisor recorded for a
 * company (HKP) depot (owner decision 2027-01-01). Null where the usual approvers still decide: a
 * franchise depot, a company depot with no assistant recorded, or somebody who belongs to no depot.
 *
 * Throws when depot-service cannot say. "Cannot tell" is not "nobody", and reading it so would hand
 * the decision to people the owner took it from.
 */
export async function decidingAssistant(
  supervision: SupervisionPort,
  depotId: string | null,
): Promise<string | null> {
  if (!depotId || (await supervision.franchiseOwnersOf(depotId))) return null;
  return supervision.assistantOfDepot(depotId);
}

/** Refuse everybody but that assistant. A super admin stays as the fallback for when they are away. */
export function assertAssistantDecides(
  user: AuthenticatedUser,
  assistant: string | null,
  message: string,
): void {
  if (!assistant || assistant === user.sub || user.role === Role.SUPER_ADMIN) return;
  throw new ForbiddenException(message);
}
