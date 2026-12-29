/**
 * The employee record behind a staff account.
 *
 * Inviting somebody in the staff console used to create a login and nothing else, so HR
 * had people who could sign in but could not be paid, rostered or clocked in — the mirror
 * image of the HR form creating an employee nobody could log in as.
 *
 * Fails HARD, like hr-service's IdentityPort in the other direction: half a person is
 * worse than a refused invite, and nothing downstream would notice the missing half.
 */
export interface HrDirectoryPort {
  /**
   * Create (or return) the employee row for an account just invited.
   *
   * Idempotent on `authSubjectId`, so re-inviting a phone is a promotion rather than a
   * second employee.
   */
  provisionEmployee(input: ProvisionEmployeeInput): Promise<void>;

  /**
   * The same, for a whole spreadsheet, in ONE call (K-4).
   *
   * The bulk import used to call `provisionEmployee` per row: 500 sequential HTTP hops
   * inside a single request, against a baseline of about three round-trips per row for the
   * whole operation. The verdict is still per row, because auth-service has already minted
   * those accounts and has to report exactly which ones are missing their employee half.
   *
   * Fails hard as a whole, like its single form: if the call itself does not land, no row
   * got its employee record and the import says so rather than reporting 500 successes.
   */
  provisionEmployees(
    inputs: readonly ProvisionEmployeeInput[],
  ): Promise<{ index: number; ok: boolean; message: string | null }[]>;

  /**
   * Carry a switched-off (or switched-back-on) login through to the employee record.
   *
   * Only ever called from the CONSOLE path. The endpoint hr-service calls in the other
   * direction writes without notifying, or the two would keep telling each other about the
   * same change forever.
   */
  setEmployeeActive(authSubjectId: string, active: boolean): Promise<void>;

  /**
   * Carry a depot transfer made in the staff console through to the employee record.
   *
   * The console could move an account between depots and hr-service never heard about it,
   * so the same person sat in one depot for login scoping and another for rostering,
   * attendance geofencing and payroll — with nothing on either screen saying the two
   * disagreed. `setStaffRole` and the invite paths already push their depot; this was the
   * one console write that did not.
   *
   * Same notifying-half / writing-half split as `setEmployeeActive`: the route hr-service
   * calls in the other direction writes without notifying, or the two services would keep
   * telling each other about the same change forever.
   *
   * Fails HARD, like the rest of this port. A depot that disagrees between the two records
   * is precisely the condition being closed, so a refused push must undo the transfer
   * rather than leave half of it standing.
   */
  setEmployeeDepot(authSubjectId: string, depotId: string | null): Promise<void>;

  /**
   * The number an employee moved their own login to. HR keeps a copy, and left alone it goes on showing
   * the number the person gave up.
   */
  setEmployeePhone(authSubjectId: string, phone: string): Promise<void>;

  /**
   * Whether this login has an employee record: a resigned one counts, and so does one with this
   * phone that was never linked to an account. Asked before the console changes a role: HR owns
   * an employee's jabatan, because pay follows it.
   */
  hasEmployee(authSubjectId: string, phone: string): Promise<boolean>;

  /**
   * The depot the employee behind this login BELONGS to; null when no record is linked to it. A login
   * follows its holder to the depot they are lent to, so `assignedDepotId` cannot answer this.
   */
  employeeHomeDepot(authSubjectId: string, phone: string): Promise<string | null>;

  /**
   * Strip identity from one employee record when HQ deletes their account.
   *
   * The per-person form of the departed-staff retention sweep, and it keeps that sweep's
   * split: biometrics, attendance and performance reviews go; payroll, bonuses, deductions
   * and loans stay, ownerless, under the 10-year FINANCIAL rule.
   */
  anonymiseEmployee(authSubjectId: string): Promise<void>;
}

export interface ProvisionEmployeeInput {
  /** auth-service Customer.id — hr-service stores it as `Employee.authSubjectId`. */
  authSubjectId: string;
  fullName: string;
  phone: string;
  /** Absent for a custom role: hr-service has no jabatan for it. */
  role?: string;
  depotId?: string;
  position: string;
  joinDate: string;
  employmentStatus: string;
  salaryType: string;
  dailyRate?: number;
  monthlyRate?: number;
}

export const HR_DIRECTORY_PORT = Symbol('HrDirectoryPort');
