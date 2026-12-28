import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

import {
  HR_MANAGED_ROLES,
  STAFF_IMPORT_ROLES,
  type HrManagedRole,
  type StaffImportRole,
} from '@hydromart/access';

import { IsRoleKey } from '../../../common/validators/is-role-key';
import { Role } from '../../../domain/customer/role.enum';

/**
 * A jabatan change in the HR module, pushed onto the login. Same reasoning as
 * `ProvisionStaffDto`, one rung wider: a promotion up the supervision chain is ordinary
 * HR work, but the office roles and SUPER_ADMIN stay out of reach of an employee form.
 */
/** hr-service switching a login off or on when somebody resigns or is re-hired. */
export class SetStaffActiveDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  customerId!: string;

  @ApiProperty({ example: false, description: 'false suspends the login; true restores it.' })
  @IsBoolean()
  active!: boolean;
}

/**
 * hr-service correcting the name or phone behind a login. Both optional and both
 * meaningful when absent: an edit that touched neither never reaches this route.
 */
export class UpdateStaffProfileDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  customerId!: string;

  @ApiPropertyOptional({ example: 'Budi Santoso' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  fullName?: string;

  @ApiPropertyOptional({ example: '081234567890', description: 'The login number itself.' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  phone?: string;

  @ApiPropertyOptional({
    description:
      'HR confirmed closing the never-used customer account that holds the new number. Without it that account answers 409 AUTH_PHONE_UNUSED_CUSTOMER.',
  })
  @IsOptional()
  @IsBoolean()
  closeUnusedCustomer?: boolean;

  @ApiPropertyOptional({ format: 'uuid', description: 'F-002: who in HR asks. Nobody moves their own number here.' })
  @IsOptional()
  @IsUUID()
  actorId?: string;

  @ApiPropertyOptional({ description: 'F-002: their role. Without it the number of a restricted role is not moved.' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  grantedBy?: string;
}

export class AssignStaffRoleDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  customerId!: string;

  @ApiProperty({ enum: HR_MANAGED_ROLES })
  @IsIn(HR_MANAGED_ROLES as readonly string[])
  role!: HrManagedRole & Role;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Depot to assign with the role; null clears it.',
  })
  @IsOptional()
  @IsUUID()
  depotId?: string | null;

  /**
   * SEC-AUDIT CORE-1. Who, on the hr-service side, is asking. The grant rule needs it:
   * `hrAdmin` is held by head office as well as HR, and only HR may promote to MANAGER.
   * Absent = an anonymous internal call, which may grant no restricted role.
   */
  @ApiPropertyOptional({ enum: Role, description: 'Role of the person making the change in hr-service.' })
  @IsOptional()
  @IsRoleKey()
  grantedBy?: Role;
}

/** Everything a provisioning call carries except the one field that decides its power. */
abstract class ProvisionStaffBaseDto {
  @ApiProperty({ example: '+628123456789' })
  @IsString()
  phone!: string;

  @ApiPropertyOptional({ example: 'Budi Santoso' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  fullName?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  depotId?: string;
}

export class ProvisionStaffDto extends ProvisionStaffBaseDto {
  /**
   * Deliberately `@IsIn(STAFF_IMPORT_ROLES)` and not `@IsEnum(Role)`: this route
   * provisions accounts on behalf of an HR user who does not hold `staffAdmin`, so
   * HEAD_OFFICE/SUPER_ADMIN must be unreachable from here.
   *
   * This is the SPREADSHEET path and stays at its narrow allowlist. The single-employee
   * form uses `ProvisionManagedStaffDto` below — same reasoning, one rung wider, because
   * a human typing one name is not the same risk as a file of a thousand rows.
   */
  @ApiProperty({ enum: STAFF_IMPORT_ROLES })
  @IsIn(STAFF_IMPORT_ROLES as readonly string[])
  role!: StaffImportRole & Role;
}

/**
 * Single-employee provisioning from the HR form (`/hr/employees/new`).
 *
 * `HR_MANAGED_ROLES`, matching `AssignStaffRoleDto`: HR may already MOVE an existing
 * account onto SUPERVISOR, so being able to MINT one is not a new authority — it just
 * stops "add employee" from producing someone who cannot log in. The office roles,
 * DIREKTUR, FRANCHISE_OWNER and SUPER_ADMIN stay out of reach of an employee form, and
 * a CSV row still cannot reach even this set.
 */
export class ProvisionManagedStaffDto extends ProvisionStaffBaseDto {
  @ApiProperty({ enum: HR_MANAGED_ROLES })
  @IsIn(HR_MANAGED_ROLES as readonly string[])
  role!: HrManagedRole & Role;

  /**
   * SEC-AUDIT CORE-1. Who, on the hr-service side, is asking. The grant rule needs it:
   * `hrAdmin` is held by head office as well as HR, and only HR may promote to MANAGER.
   * Absent = an anonymous internal call, which may grant no restricted role.
   */
  @ApiPropertyOptional({ enum: Role, description: 'Role of the person making the change in hr-service.' })
  @IsOptional()
  @IsRoleKey()
  grantedBy?: Role;
}

export class PreRegisterCustomerDto {
  @ApiProperty({ example: '+628123456789' })
  @IsString()
  phone!: string;

  @ApiPropertyOptional({ example: 'Siti Aminah' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  fullName?: string;
}

export class CustomerByPhoneDto {
  @ApiProperty({ example: '+628123456789' })
  @IsString()
  @MaxLength(32)
  phone!: string;
}

export class CustomerByPhoneResultDto {
  @ApiProperty({ format: 'uuid', nullable: true, description: 'Null: no account holds that number.' })
  customerId!: string | null;

  @ApiProperty({
    description:
      'WhatsApp ordering: an order may be placed for this account (a CUSTOMER that is ACTIVE or PENDING_VERIFICATION).',
  })
  orderable!: boolean;
}

export class WhatsAppConsentResultDto {
  @ApiProperty({
    enum: ['TERMS', 'PRIVACY'],
    isArray: true,
    description: 'The purposes recorded now; empty when both were already accepted at the version in force.',
  })
  recorded!: string[];
}

export class RestrictedCustomersDto {
  @ApiProperty({ type: [String], description: 'The asked ids whose restriction is in force.' })
  ids!: string[];
}

export class PreRegisterResultDto {
  @ApiProperty({ format: 'uuid' })
  customerId!: string;

  @ApiProperty({
    enum: ['created', 'pending', 'active'],
    description:
      'created = new PENDING identity; pending = one already awaiting its first OTP; active = the phone already belongs to a verified account and was left untouched.',
  })
  status!: 'created' | 'pending' | 'active';
}

/**
 * Batch id lookup. A POST for a read on purpose: a depot directory can hold more ids than
 * fits a query string, and every route on this controller is already a POST.
 */
export class LookupCustomerIdsDto {
  @ApiProperty({ type: [String], format: 'uuid' })
  @IsArray()
  @ArrayMaxSize(200)
  @IsUUID('4', { each: true })
  ids!: string[];
}

/**
 * Retention sweep body. The cutoff comes from admin-service, which owns the policy —
 * this service never derives it, so the legal rule has exactly one home.
 */
export class PurgeBeforeDto {
  @ApiProperty({ type: String, format: 'date-time' })
  @IsISO8601()
  cutoff!: string;
}

/**
 * F8. Active staff account ids at one depot — the recipients of an operational alert about
 * that depot. Ids only, deliberately: crm needs somewhere to send a push, not a roster.
 */
/**
 * Flow 6b: the roles whose holders a decision should reach (crm resolves them from a
 * capability). Bounded: there are twenty-odd roles in all.
 */
export class StaffByRolesDto {
  @ApiProperty({ type: [String], example: ['FINANCE', 'SUPER_ADMIN'] })
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  roles!: string[];
}

export class DepotStaffIdsDto {
  @ApiProperty({ type: [String], format: 'uuid' })
  ids!: string[];
}
