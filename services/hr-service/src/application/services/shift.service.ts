import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AuthenticatedUser,
  ImportSummary,
  Role,
  assertDepotAccess,
  depotScopeIds,
  runImport,
} from '@hydromart/platform';

import { Prisma, Shift, ShiftAssignment, ShiftRotation } from '../../../prisma/generated/client';
import { SHIFT_REPOSITORY, ShiftRepository } from '../ports/shift.repository';
import { assertNotSelf } from './assert-not-self';
import { assertRowDepot } from './assert-row-depot';
import { EmployeeService } from './employee.service';

export interface ShiftInput {
  depotId?: string;
  name: string;
  startTime: string;
  endTime: string;
  active?: boolean;
}

export interface RotationInput {
  name: string;
  depotId?: string;
  /** Weekday (0 = Sunday) to Shift.id. Omitted or null = day off. */
  pattern: Record<string, string | null>;
  active?: boolean;
}

export interface AssignmentInput {
  employeeId: string;
  shiftId?: string;
  rotationId?: string;
  /** ISO date; the assignment applies from this day onward until a newer one starts. */
  effectiveFrom: string;
  note?: string;
}

/**
 * Work shifts, weekly rotations, and who is on which. Attendance reads the assignment when
 * deciding whether a punch is late — see domain/shift-rotation.ts for the precedence.
 */
@Injectable()
export class ShiftService {
  constructor(
    @Inject(SHIFT_REPOSITORY) private readonly repo: ShiftRepository,
    private readonly employees: EmployeeService,
  ) {}

  async list(user: AuthenticatedUser, depotIdParam?: string): Promise<Shift[]> {
    return this.repo.list(depotScopeIds(user, depotIdParam) ?? undefined);
  }

  async create(user: AuthenticatedUser, input: ShiftInput): Promise<Shift> {
    assertRowDepot(user, input.depotId);
    return this.repo.create({
      depotId: input.depotId ?? null,
      name: input.name,
      startTime: input.startTime,
      endTime: input.endTime,
      active: input.active ?? true,
    });
  }

  async update(user: AuthenticatedUser, id: string, input: Partial<ShiftInput>): Promise<Shift> {
    const shift = await this.repo.findById(id);
    if (!shift) throw new NotFoundException('Shift tidak ditemukan');
    assertRowDepot(user, shift.depotId);
    if (input.depotId !== undefined) assertRowDepot(user, input.depotId);
    return this.repo.update(id, {
      ...(input.depotId !== undefined ? { depotId: input.depotId } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.startTime !== undefined ? { startTime: input.startTime } : {}),
      ...(input.endTime !== undefined ? { endTime: input.endTime } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
    });
  }

  /**
   * B2: a shift in use is not deletable.
   *
   * `ShiftAssignment.shiftId` and `Employee.shiftId` are bare UUID columns with no foreign
   * key, and a rotation names shifts inside its `pattern` JSON — so deleting "Pagi" used to
   * succeed and leave every row pointing at it dangling. `shiftIdForDay` then returned an id
   * `findById` could not resolve, `assignedShiftStart` became null, and the clock-in time
   * dropped to the depot shift and then to `workStartTime`. Lateness — and `lateMinutes`,
   * which reaches payroll — changed for everyone on that shift, with no trace and no screen
   * saying so. The UI's own answer for the dangling id is the string "shift terhapus".
   *
   * Deactivating is the intended way out and already exists on `update`, so the refusal
   * names it: history keeps working, and nobody's past attendance is re-judged.
   */
  async remove(user: AuthenticatedUser, id: string): Promise<void> {
    const shift = await this.repo.findById(id);
    if (!shift) throw new NotFoundException('Shift tidak ditemukan');
    assertRowDepot(user, shift.depotId);
    const references = await this.repo.countReferences(id);
    if (references > 0) {
      throw new ConflictException(
        `Shift ini masih dipakai ${references} data (jadwal, rotasi, atau karyawan). ` +
          'Nonaktifkan shift ini daripada menghapusnya.',
      );
    }
    await this.repo.delete(id);
  }

  // ── rotations (C3) ──────────────────────────────────────────────────

  async listRotations(user: AuthenticatedUser, depotIdParam?: string): Promise<ShiftRotation[]> {
    return this.repo.listRotations(depotScopeIds(user, depotIdParam) ?? undefined);
  }

  async createRotation(user: AuthenticatedUser, input: RotationInput): Promise<ShiftRotation> {
    assertRowDepot(user, input.depotId);
    const pattern = this.cleanPattern(input.pattern);
    await this.assertPatternShiftsExist(user, pattern);
    return this.repo.createRotation({
      name: input.name,
      depotId: input.depotId ?? null,
      pattern: pattern as Prisma.InputJsonValue,
      active: input.active ?? true,
    });
  }

  async updateRotation(
    user: AuthenticatedUser,
    id: string,
    input: Partial<RotationInput>,
  ): Promise<ShiftRotation> {
    const rotation = await this.repo.findRotationById(id);
    if (!rotation) throw new NotFoundException('Rotasi shift tidak ditemukan');
    assertRowDepot(user, rotation.depotId);
    if (input.depotId !== undefined) assertRowDepot(user, input.depotId);
    const pattern = input.pattern !== undefined ? this.cleanPattern(input.pattern) : undefined;
    if (pattern) await this.assertPatternShiftsExist(user, pattern);
    return this.repo.updateRotation(id, {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.depotId !== undefined ? { depotId: input.depotId } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
      ...(pattern ? { pattern: pattern as Prisma.InputJsonValue } : {}),
    });
  }

  // ── assignments (C3) ────────────────────────────────────────────────

  /** Append a new assignment. Nothing is edited: the old one stays as history. */
  async assign(user: AuthenticatedUser, input: AssignmentInput): Promise<ShiftAssignment> {
    const employee = await this.employees.getById(user, input.employeeId); // 404 + depot check
    // HR-1: the shift decides who is late and which days pay overtime, so nobody sets their own.
    assertNotSelf(user, employee, undefined, 'mengatur shift');
    if (!input.shiftId === !input.rotationId) {
      // Both or neither: there would be no single answer to "which shift today?".
      throw new BadRequestException('Isi salah satu: shiftId atau rotationId');
    }
    const shift = input.shiftId ? await this.repo.findById(input.shiftId) : null;
    if (input.shiftId && !shift) throw new NotFoundException('Shift tidak ditemukan');
    const rotation = input.rotationId ? await this.repo.findRotationById(input.rotationId) : null;
    if (input.rotationId && !rotation) throw new NotFoundException('Rotasi shift tidak ditemukan');
    // A franchise owner rosters their people on their own shifts or the network's, not another depot's.
    const schedule = (shift ?? rotation)?.depotId;
    if (schedule && user.role === Role.FRANCHISE_OWNER) assertDepotAccess(user, schedule);
    const effectiveFrom = new Date(`${input.effectiveFrom.slice(0, 10)}T00:00:00.000Z`);
    if (Number.isNaN(effectiveFrom.getTime())) {
      throw new BadRequestException('effectiveFrom bukan tanggal yang sah');
    }
    return this.repo.assign({
      employeeId: input.employeeId,
      shiftId: input.shiftId ?? null,
      rotationId: input.rotationId ?? null,
      effectiveFrom,
      note: input.note ?? null,
      createdBy: user.sub,
    });
  }

  /**
   * Which shift somebody worked, from when - loaded from the sheets kept before the app.
   * The shift is named (not its id) and must be usable by the employee depot; an assignment
   * the employee already has for that shift and date is skipped, so a file can be re-sent.
   * Append-only like every assignment: this adds history, it never edits one.
   */
  async importAssignments(
    user: AuthenticatedUser,
    rows: { employeeCode: string; shiftName: string; effectiveFrom: string; note?: string }[],
  ): Promise<ImportSummary> {
    return runImport(rows, async (row) => {
      const employee = await this.employees.getByCode(user, row.employeeCode); // depot gate
      assertNotSelf(user, employee, undefined, 'mengimpor riwayat shift'); // HR-1
      const day = row.effectiveFrom.slice(0, 10);
      const effectiveFrom = new Date(`${day}T00:00:00.000Z`);
      if (Number.isNaN(effectiveFrom.getTime())) throw new Error('effectiveFrom bukan tanggal yang sah');
      const wanted = row.shiftName.trim().toLowerCase();
      const usable = (await this.repo.list(employee.depotId ? [employee.depotId] : undefined)).filter(
        (s) => s.active && s.name.trim().toLowerCase() === wanted,
      );
      if (usable.length === 0) throw new Error(`Shift "${row.shiftName}" tidak ditemukan`);
      // A depot's own shift beats a network-wide one of the same name.
      const found = usable.find((s) => s.depotId === employee.depotId) ?? usable[0];
      const existing = await this.repo.listAssignments(employee.id);
      if (existing.some((a) => a.shiftId === found.id && a.effectiveFrom.getTime() === effectiveFrom.getTime())) {
        return { status: 'skipped', message: 'Penugasan shift ini sudah ada' };
      }
      const created = await this.repo.assign({
        employeeId: employee.id,
        shiftId: found.id,
        rotationId: null,
        effectiveFrom,
        note: row.note ?? 'Impor riwayat shift',
        createdBy: user.sub,
      });
      return { status: 'created', id: created.id };
    });
  }

  async listAssignments(user: AuthenticatedUser, employeeId: string): Promise<ShiftAssignment[]> {
    await this.employees.getById(user, employeeId); // 404 + depot check
    return this.repo.listAssignments(employeeId);
  }

  /**
   * B3: every shift a pattern names must exist, and be one this caller may use.
   *
   * `cleanPattern` only ever tidied the KEYS. `assign` in this same file already validates
   * that a `shiftId` exists — so one write path checked and the other did not, and a
   * rotation could point at a random id, another depot's shift, or one already deleted. The
   * consequence is B2's: `shiftIdForDay` returns an id, `findById` returns null, and the
   * clock-in time silently falls through to a different rung with nothing recorded.
   *
   * A null value is a day off and is skipped. Ids are de-duplicated first — a weekly pattern
   * usually names two or three shifts across seven days.
   */
  private async assertPatternShiftsExist(
    user: AuthenticatedUser,
    pattern: Record<string, string | null>,
  ): Promise<void> {
    const ids = [...new Set(Object.values(pattern).filter((v): v is string => v !== null))];
    for (const id of ids) {
      const shift = await this.repo.findById(id);
      if (!shift) throw new NotFoundException(`Shift ${id} tidak ditemukan`);
      // A network-wide shift (null depot) is usable by everyone; a depot's own is not.
      if (shift.depotId) assertDepotAccess(user, shift.depotId);
    }
  }

  /** Weekday keys only, blank shift ids normalised to null (a day off). */
  private cleanPattern(pattern: Record<string, string | null>): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    for (const [key, value] of Object.entries(pattern)) {
      const day = Number(key);
      if (!Number.isInteger(day) || day < 0 || day > 6) continue;
      out[String(day)] = typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
    }
    return out;
  }
}
