export const NOTIFICATION_PORT = Symbol('NOTIFICATION_PORT');

/**
 * One way out of HR to a person: crm-service writes the in-app feed AND sends WhatsApp.
 * hr-service deliberately owns no notification stack of its own.
 *
 * `subjectId` is the recipient's auth account id (Employee.authSubjectId) — an employee
 * without a login has none, so the caller skips them rather than inventing one.
 *
 * A DECISION (a leave or kasbon waiting for a signature) has no single recipient: pass `null` and the
 * depot, and crm-service finds everybody who may decide it there. `vars.notFor` (account ids, comma
 * separated) keeps the people it must not wake, such as the applicant, out of it. `phone` is then
 * the applicant's own, which is also what erases the row when that person is erased.
 *
 * `dedupeKey`: for a notice the sender can raise twice about one fact (a late punch is told at check-in, and
 * again if HR approves it after the check-out held it). crm-service files the first and pushes nothing for
 * the second.
 */
export interface NotificationPort {
  notify(
    event: string,
    phone: string,
    vars: Record<string, string>,
    subjectId: string | null,
    depotId?: string | null,
    dedupeKey?: string,
  ): Promise<void>;
}
