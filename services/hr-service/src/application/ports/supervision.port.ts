export const SUPERVISION_PORT = Symbol('SupervisionPort');

/**
 * Who an employee reports to, read from depot-service's `staff_supervision` table.
 *
 * That table is now the ONE place a reporting line is written (the HQ hierarchy page), so
 * this service stopped writing and reading `Employee.supervisorId`. Keeping the local
 * column as the source would mean approving leave against a line nobody maintains.
 *
 * Fail-SOFT at every call site here, matching the notification port next to it: a
 * supervisor lookup that fails must never reject somebody's leave request.
 */
export interface SupervisionPort {
  /** auth-service account id of the superior, or null when none is recorded. */
  superiorOf(authSubjectId: string): Promise<string | null>;

  /**
   * Record a reporting line, by account id on both sides.
   *
   * Throws, unlike the read: the CSV import's `atasan` column is a request the person
   * uploading the file expects to see the result of, so a refusal (a cycle, an unknown
   * account) is reported on that row rather than dropped.
   */
  setSuperior(authSubjectId: string, superiorAuthSubjectId: string): Promise<void>;

  /**
   * auth-service account id of the depot's assistant supervisor, or null when the depot
   * has none recorded yet.
   *
   * Throws, unlike `superiorOf`. This one decides who may approve money or leave, and a lookup
   * that failed is not the same answer as "nobody" — treating a blinked depot-service as
   * "no assistant, so anyone with scope decides" would widen the approval right exactly
   * when the system is least able to say who holds it. Money fails CLOSED.
   */
  assistantOfDepot(depotId: string): Promise<string | null>;

  /**
   * The auth-service account ids of a franchise (WARALABA) depot's current owners, or `null`
   * for a company (HKP) depot.
   *
   * Owner decision 2026-12-30: at a franchise depot a kasbon is decided by the depot's own
   * owner, because the cash leaves that owner's till. Throws like `assistantOfDepot`, and for
   * the same reason: a failed lookup read as "company depot" would hand the decision to head
   * office exactly when the system cannot tell whose the depot is. Money fails CLOSED.
   */
  franchiseOwnersOf(depotId: string): Promise<readonly string[] | null>;
}
