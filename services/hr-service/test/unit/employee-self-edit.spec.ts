import { ForbiddenException } from '@nestjs/common';
import { AuthenticatedUser } from '@hydromart/platform';

import { Employee } from '../../prisma/generated/client';
import { assertNotSelf } from '../../src/application/services/assert-not-self';

/** HR-13: nobody edits their own pay, role, status or login link. */
const me: AuthenticatedUser = { sub: 'sub-1', role: 'HR' as never, phone: null, depotId: null };
const mine = { id: 'e1', authSubjectId: 'sub-1' } as Employee;
const theirs = { id: 'e2', authSubjectId: 'sub-2' } as Employee;

describe('assertNotSelf (HR-13)', () => {
  it.each(['role', 'status', 'employmentStatus', 'authSubjectId', 'salaryType', 'dailyRate', 'monthlyRate'])(
    'refuses a self-edit of %s',
    (field) => {
      expect(() => assertNotSelf(me, mine, { [field]: 1 })).toThrow(ForbiddenException);
    },
  );

  it('lets somebody edit a self field on another person', () => {
    expect(() => assertNotSelf(me, theirs, { role: 'X' })).not.toThrow();
  });

  it('lets somebody edit their own harmless fields', () => {
    expect(() => assertNotSelf(me, mine, { address: 'Jl. A', bankName: 'BCA' })).not.toThrow();
  });

  it('ignores fields sent as undefined', () => {
    expect(() => assertNotSelf(me, mine, { role: undefined })).not.toThrow();
  });

  it('with no allowed-field list, refuses any touch (allowance path)', () => {
    expect(() => assertNotSelf(me, mine)).toThrow(ForbiddenException);
    expect(() => assertNotSelf(me, theirs)).not.toThrow();
  });

  // HR-1: the same refusal now guards every write that could pay the caller, so it says which.
  it('names what was refused when the caller says so, and keeps the HR-13 wording otherwise', () => {
    expect(() => assertNotSelf(me, mine, undefined, 'menyetujui slip gaji')).toThrow(
      'Anda tidak boleh menyetujui slip gaji Anda sendiri',
    );
    expect(() => assertNotSelf(me, mine)).toThrow(
      'Anda tidak boleh mengubah jabatan, status, gaji, atau tunjangan Anda sendiri',
    );
  });

  it('has no role exception: SUPER_ADMIN is refused on their own record too (HR-1)', () => {
    const root: AuthenticatedUser = { ...me, role: 'SUPER_ADMIN' as never };
    expect(() => assertNotSelf(root, mine, undefined, 'menambah bonus')).toThrow(ForbiddenException);
    expect(() => assertNotSelf(root, theirs, undefined, 'menambah bonus')).not.toThrow();
  });

  it('an employee with no login can be acted on by anybody', () => {
    expect(() => assertNotSelf(me, { ...theirs, authSubjectId: null }, undefined, 'menambah bonus')).not.toThrow();
  });
});
