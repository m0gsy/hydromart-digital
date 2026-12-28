import { ApiProperty, OmitType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { decimalMax } from '@hydromart/platform';

import {
  EMPLOYABLE_ROLES,
  HR_MANAGED_ROLES,
  STAFF_IMPORT_ROLES,
  type EmployableRole,
  type HrManagedRole,
  type StaffImportRole,
} from '@hydromart/access';

import {
  EmploymentStatus,
  EmployeeStatus,
  Gender,
  PtkpStatus,
  SalaryType,
} from '../../../prisma/generated/client';
import type { ImportMode } from '../../application/services/employee.service';

export class CreateEmployeeDto {
  /** Carry a code over from an older system. Omit and the service mints HR-####. */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  employeeCode?: string;

  @IsString()
  @MaxLength(120)
  fullName!: string;

  @IsString()
  @MaxLength(32)
  phone!: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  email?: string;

  /** Optional: an Asisten SPV and up is a full employee with no single home depot. */
  @IsOptional()
  @IsUUID()
  depotId?: string;

  @IsString()
  @MaxLength(80)
  position!: string;

  /**
   * Login role (jabatan). Bounded to `HR_MANAGED_ROLES`, not the whole enum: an employee
   * form must not be a path to a HEAD_OFFICE or SUPER_ADMIN account.
   *
   * REQUIRED on create, because creating an employee now mints their login as well and the
   * account cannot be minted without a role. It stays optional on update — rows written
   * before this release have `role` null and must not become uneditable.
   */
  @IsIn(HR_MANAGED_ROLES as readonly string[])
  role!: HrManagedRole;

  @IsEnum(EmploymentStatus)
  employmentStatus!: EmploymentStatus;

  @IsISO8601()
  joinDate!: string;

  @IsEnum(SalaryType)
  salaryType!: SalaryType;

  @IsOptional()
  @IsNumber()
  @IsPositive()
  @Max(decimalMax(12, 2))
  dailyRate?: number;

  @IsOptional()
  @IsNumber()
  @IsPositive()
  @Max(decimalMax(12, 2))
  monthlyRate?: number;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  bankName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  bankAccount?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  emergencyName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  emergencyPhone?: string;

  // HR-27: no `authSubjectId` here. It used to be a public field, so an HR user could link a
  // new employee to ANY login account. The link is minted server-side (provisionFor on create,
  // ProvisionEmployeeDto over the internal key) and never accepted from a form.

  @IsOptional()
  @IsString()
  @MaxLength(500)
  photoUrl?: string;

  @IsOptional()
  @IsUUID()
  supervisorId?: string;

  @IsOptional()
  @IsUUID()
  shiftId?: string;

  /** Org unit. Must be network-wide or belong to the same depot as this employee. */
  @IsOptional()
  @IsUUID()
  departmentId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  npwp?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  bpjsKes?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  bpjsTk?: string;

  /** KTP number: 16 digits, no spaces. Rejected rather than trimmed — a 15-digit NIK is a
   *  typo, and it is the key the upsert matches on. */
  @IsOptional()
  @Matches(/^\d{16}$/, { message: 'nik harus 16 digit angka' })
  nik?: string;

  @IsOptional()
  @IsISO8601()
  birthDate?: string;

  @IsOptional()
  @IsEnum(Gender)
  gender?: Gender;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  address?: string;

  @IsOptional()
  @IsEnum(PtkpStatus)
  ptkpStatus?: PtkpStatus;

  @IsOptional()
  @IsISO8601()
  contractEndDate?: string;

  /**
   * Last paid day, for a leaver being imported (or corrected in UPSERT mode). Payroll
   * clamps the paid period to joinDate..exitDate, so a spreadsheet that could not carry
   * this column could not record a leaver at all — and since 2026-08-14 a RESIGNED row
   * without this date is REFUSED by payroll rather than paid in full.
   */
  @IsOptional()
  @IsISO8601()
  exitDate?: string;
}

/**
 * An account invited from the HQ staff console, arriving over the internal key so HR gets
 * the employee row that makes them payable and rosterable.
 *
 * `authSubjectId` is REQUIRED here and is the idempotency key: inviting the same phone
 * again is a promotion, never a second employee.
 */
export class ProvisionEmployeeDto extends OmitType(CreateEmployeeDto, ['role'] as const) {
  @IsUUID()
  authSubjectId!: string;

  /**
   * WIDER than the form's `HR_MANAGED_ROLES`, deliberately.
   *
   * That allowlist bounds what an HR user may ASSIGN as somebody's login role — it must not
   * also bound which employees may EXIST. A head-office clerk, a finance officer and the
   * super admin are all on the payroll, and the staff console can invite them; refusing
   * their employee record made every office invite fail 503 and left the account half-made,
   * which is the exact failure this release exists to remove.
   *
   * CUSTOMER stays out: an end customer is not staff, and this route only ever runs behind
   * auth-service's own staff-invite path.
   *
   * Optional because a SUPER_ADMIN-defined custom role has no HR jabatan; that employee is
   * created with `role` null, exactly like a row imported before the column existed.
   */
  @IsOptional()
  @IsIn(EMPLOYABLE_ROLES as readonly string[])
  role?: EmployableRole;
}

/**
 * A whole spreadsheet of invites, provisioned in one call (K-4).
 *
 * auth-service used to POST `internal/provision` once per row: a 500-row import was 500
 * sequential HTTP hops inside one request, on top of the per-row database work. The rows
 * are identical to the single form, and the verdict comes back per row, so a bad row still
 * fails only itself.
 *
 * `@ArrayMaxSize(500)` mirrors auth's own `ImportStaffDto` — this endpoint can never be
 * asked for more than that endpoint accepts.
 */
export class ProvisionEmployeesDto {
  @ApiProperty({ type: [ProvisionEmployeeDto], description: 'Rows to provision, in file order.' })
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ProvisionEmployeeDto)
  rows!: ProvisionEmployeeDto[];
}

/** An account deleted in the staff console; the employee record behind it is scrubbed. */
export class AnonymiseEmployeeDto {
  @IsUUID()
  authSubjectId!: string;
}

/** Staff notification email: the accounts whose HR email admin-service wants. */
export class EmailsByAccountsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @IsUUID('all', { each: true })
  accountIds!: string[];
}

/** A login switched off (or back on) in the staff console, arriving over the internal key. */
export class SetEmployeeActiveDto {
  @IsUUID()
  authSubjectId!: string;

  @IsBoolean()
  active!: boolean;
}

/** Whether a login has an employee record, asked by auth-service over the internal key. */
export class EmployeeByAccountDto {
  @IsUUID()
  authSubjectId!: string;

  /** The login's number: finds a record that was never linked to an account. */
  @IsString()
  @MaxLength(20)
  phone!: string;
}

/** A login its owner moved to another number, arriving over the internal key (F-002). */
export class SetEmployeePhoneDto {
  @IsUUID()
  authSubjectId!: string;

  @Matches(/^\+628\d{7,11}$/)
  phone!: string;
}

/**
 * A depot transfer made in the staff console, arriving over the internal key.
 *
 * `depotId` is optional AND nullable because the console genuinely sends null: an
 * employee above any single depot (Asisten SPV, SPV, Manager, Direktur) has no home
 * depot, and auth-service only refuses null for the roles that are depot-locked.
 */
export class SetEmployeeDepotDto {
  @IsUUID()
  authSubjectId!: string;

  @IsOptional()
  @IsUUID()
  depotId?: string | null;
}

/** One CSV row: the create fields plus the login role to provision, minus authSubjectId
 * (the import gets that back from auth-service, it is never supplied by the file). */
export class ImportEmployeeRowDto extends OmitType(CreateEmployeeDto, ['role'] as const) {
  /** Narrower than the form's `HR_MANAGED_ROLES`: a spreadsheet may only mint depot staff. */
  @IsIn(STAFF_IMPORT_ROLES as readonly string[])
  role!: StaffImportRole;

  /** Required here even though the form allows none: both import roles are depot-locked. */
  @IsUUID()
  depotId!: string;

  /** The supervisor's staff code (`HR-0007`), resolved server-side after every row is in. */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  supervisorCode?: string;
}

export class ImportEmployeesDto {
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ImportEmployeeRowDto)
  rows!: ImportEmployeeRowDto[];

  /** Default CREATE: an existing person is reported `skipped`, never overwritten. */
  @IsOptional()
  @IsIn(['CREATE', 'UPSERT'])
  mode?: ImportMode;
}

/** Every field optional; adds the lifecycle `status` (ACTIVE/INACTIVE/RESIGNED). */
export class UpdateEmployeeDto {
  @IsOptional() @IsString() @MaxLength(120) fullName?: string;
  @IsOptional() @IsString() @MaxLength(32) phone?: string;
  @IsOptional() @IsString() @MaxLength(160) email?: string;
  @IsOptional() @IsUUID() depotId?: string;
  @IsOptional() @IsString() @MaxLength(80) position?: string;
  /** Changing this re-roles the login too — see EmployeeService.update. */
  @IsOptional() @IsIn(HR_MANAGED_ROLES as readonly string[]) role?: HrManagedRole;
  @IsOptional() @IsEnum(EmploymentStatus) employmentStatus?: EmploymentStatus;
  @IsOptional() @IsISO8601() joinDate?: string;
  @IsOptional() @IsEnum(SalaryType) salaryType?: SalaryType;
  @IsOptional() @IsNumber() @IsPositive() dailyRate?: number;
  @IsOptional() @IsNumber() @IsPositive() monthlyRate?: number;
  @IsOptional() @IsString() @MaxLength(80) bankName?: string;
  @IsOptional() @IsString() @MaxLength(40) bankAccount?: string;
  @IsOptional() @IsString() @MaxLength(120) emergencyName?: string;
  @IsOptional() @IsString() @MaxLength(32) emergencyPhone?: string;
  // No `authSubjectId` (F-002): pointed at somebody else's login, the next edit of the phone moved theirs.
  @IsOptional() @IsString() @MaxLength(500) photoUrl?: string;
  @IsOptional() @IsUUID() supervisorId?: string;
  @IsOptional() @IsUUID() shiftId?: string;
  @IsOptional() @IsUUID() departmentId?: string;
  @IsOptional() @IsString() @MaxLength(40) npwp?: string;
  @IsOptional() @IsString() @MaxLength(40) bpjsKes?: string;
  @IsOptional() @IsString() @MaxLength(40) bpjsTk?: string;
  @IsOptional() @Matches(/^\d{16}$/, { message: 'nik harus 16 digit angka' }) nik?: string;
  @IsOptional() @IsISO8601() birthDate?: string;
  @IsOptional() @IsEnum(Gender) gender?: Gender;
  @IsOptional() @IsString() @MaxLength(300) address?: string;
  @IsOptional() @IsEnum(PtkpStatus) ptkpStatus?: PtkpStatus;
  @IsOptional() @IsISO8601() contractEndDate?: string;
  @IsOptional() @IsEnum(EmployeeStatus) status?: EmployeeStatus;
  /**
   * Last paid day. `null` clears it — a rehire whose exit date stayed behind would be paid
   * nothing forever, since payroll clamps the period to joinDate..exitDate. Clearing it on
   * a row still marked RESIGNED makes payroll refuse instead: set the status back too.
   */
  @IsOptional()
  @ValidateIf((o: UpdateEmployeeDto) => o.exitDate !== null)
  @IsISO8601()
  exitDate?: string | null;
  /**
   * HR confirmed closing the never-used customer account that holds the new phone (the 409
   * HR_PHONE_UNUSED_CUSTOMER a first save answers). Never stored.
   */
  @IsOptional() @IsBoolean() confirmCloseCustomer?: boolean;
}

export class ListEmployeesDto {
  @IsOptional()
  @IsUUID()
  depotId?: string;

  /** The employee behind one login (flow PR-2a-ii: a courier's name opens their HR record). */
  @IsOptional()
  @IsUUID()
  authSubjectId?: string;

  @IsOptional()
  @IsEnum(EmployeeStatus)
  status?: EmployeeStatus;

  @IsOptional()
  @IsUUID()
  departmentId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  page = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 20;
}

/** Retention report body — the cutoff is computed by admin-service, never here. */
export class RetentionReportDto {
  @ApiProperty({ type: String, format: 'date-time' })
  @IsISO8601()
  cutoff!: string;
}
