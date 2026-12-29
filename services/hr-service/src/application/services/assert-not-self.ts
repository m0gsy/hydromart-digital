import { ForbiddenException } from '@nestjs/common';
import { AuthenticatedUser } from '@hydromart/platform';

import { Employee } from '../../../prisma/generated/client';
import { assertOwnersPerson } from './assert-row-depot';

/** Fields that decide an employee's authority or pay: never self-editable (HR-13). */
const SELF_LOCKED = [
  'role',
  'status',
  'employmentStatus',
  'authSubjectId',
  'salaryType',
  'dailyRate',
  'monthlyRate',
] as const;

/**
 * Refuses when the caller is editing their OWN record. With `input`, only the locked fields
 * count (a name or bank fix is fine); without it (allowances) any touch is refused.
 *
 * HR-1: the same refusal guards every write that could move money into the caller's own pay (slip
 * approval, bonus, deduction, attendance, kasbon). No role is exempt, SUPER_ADMIN included.
 * `action` completes "Anda tidak boleh ... Anda sendiri" for the thing that was refused; the
 * default is the HR-13 wording.
 *
 * Every one of those writes also has to be about somebody a franchise owner may change, so that is asked
 * here too, first and whatever the fields.
 */
export function assertNotSelf(
  user: AuthenticatedUser,
  employee: Pick<Employee, 'role' | 'authSubjectId' | 'depotId' | 'homeDepotId'>,
  input?: Record<string, unknown>,
  action = 'mengubah jabatan, status, gaji, atau tunjangan',
): void {
  assertOwnersPerson(user, employee);
  if (!employee.authSubjectId || employee.authSubjectId !== user.sub) return;
  if (input && !SELF_LOCKED.some((k) => input[k] !== undefined)) return;
  throw new ForbiddenException(`Anda tidak boleh ${action} Anda sendiri`);
}
