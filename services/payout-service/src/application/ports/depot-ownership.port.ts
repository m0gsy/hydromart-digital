/**
 * Whose a depot is, as depot-service records it.
 *
 * Owner decision 2026-12-30: at a franchise (WARALABA) depot an expense claim is decided by the
 * depot's own franchise owner, because the cash leaves that owner's till. Owner decision 2027-01-01:
 * at a company (HKP) depot it is decided by the depot's assistant supervisor. A super admin stays as
 * the fallback for both.
 */
export interface DepotOwnershipPort {
  /**
   * The account ids of a franchise depot's current owners, or `null` for a company depot.
   *
   * Throws when depot-service cannot say. A failed lookup read as "company depot" would hand a
   * franchise owner's money to head office exactly when the system cannot tell whose it is, so
   * this fails CLOSED: the decision is refused and can be tried again.
   */
  franchiseOwnersOf(depotId: string): Promise<readonly string[] | null>;

  /**
   * The account id of the depot's recorded assistant supervisor, or `null` when it has none. Throws
   * like `franchiseOwnersOf`, for the same reason.
   */
  assistantOf(depotId: string): Promise<string | null>;
}
