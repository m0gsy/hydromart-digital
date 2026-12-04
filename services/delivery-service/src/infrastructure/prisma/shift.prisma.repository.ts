import { Injectable } from '@nestjs/common';

import { ShiftAlreadyOpenError } from '../../domain/errors';
import { ShiftStatus } from '../../domain/shift';
import {
  OpenShiftData,
  ShiftQuery,
  ShiftRecord,
  ShiftRepository,
  ShiftStatusPatch,
} from '../../application/ports/shift.repository';
import { PrismaService } from './prisma.service';

interface ShiftRow {
  id: string;
  driverId: string;
  depotId: string;
  status: string;
  checkInAt: Date;
  checkInLat: number;
  checkInLng: number;
  expectedEndAt: Date;
  checkOutAt: Date | null;
  checkOutLat: number | null;
  checkOutLng: number | null;
  breakSecondsUsed: number;
  breakStartedAt: Date | null;
}

// Open = not checked out yet (see domain isOpen); mirrored here for the query.
const OPEN_STATUSES: ShiftStatus[] = [ShiftStatus.ONLINE, ShiftStatus.BREAK, ShiftStatus.OFFLINE];

@Injectable()
export class ShiftPrismaRepository implements ShiftRepository {
  constructor(private readonly prisma: PrismaService) {}

  private toRecord(row: ShiftRow): ShiftRecord {
    return { ...row, status: row.status as ShiftStatus };
  }

  async open(data: OpenShiftData): Promise<ShiftRecord> {
    try {
      const row = await this.prisma.shift.create({ data });
      return this.toRecord(row);
    } catch (e) {
      // The partial unique index (one non-ENDED shift per driver) is what actually holds when
      // two check-ins race — the service's findOpenByDriver check cannot see a concurrent one.
      if ((e as { code?: string }).code === 'P2002') throw new ShiftAlreadyOpenError();
      throw e;
    }
  }

  async findById(id: string): Promise<ShiftRecord | null> {
    const row = await this.prisma.shift.findUnique({ where: { id } });
    return row ? this.toRecord(row) : null;
  }

  async findOpenByDriver(driverId: string): Promise<ShiftRecord | null> {
    const row = await this.prisma.shift.findFirst({
      where: { driverId, status: { in: OPEN_STATUSES } },
      orderBy: { checkInAt: 'desc' },
    });
    return row ? this.toRecord(row) : null;
  }

  async patchStatus(id: string, patch: ShiftStatusPatch): Promise<ShiftRecord> {
    const row = await this.prisma.shift.update({ where: { id }, data: patch });
    return this.toRecord(row);
  }

  async listOpen(checkedInBefore: Date): Promise<ShiftRecord[]> {
    // ponytail: one read of every open shift; the fleet is tens of couriers. Page it if it ever is thousands.
    const rows = await this.prisma.shift.findMany({
      where: { status: { in: OPEN_STATUSES }, checkInAt: { lte: checkedInBefore } },
      orderBy: { checkInAt: 'asc' },
    });
    return rows.map((r) => this.toRecord(r));
  }

  async closeIfOpen(id: string, patch: ShiftStatusPatch): Promise<boolean> {
    // Compare-and-set: the courier's own check-out may land in the same second.
    const { count } = await this.prisma.shift.updateMany({
      where: { id, status: { in: OPEN_STATUSES } },
      data: patch,
    });
    return count === 1;
  }

  async listByDriver(driverId: string, limit: number): Promise<ShiftRecord[]> {
    const rows = await this.prisma.shift.findMany({
      where: { driverId },
      orderBy: { checkInAt: 'desc' },
      take: limit,
    });
    return rows.map((r) => this.toRecord(r));
  }

  async search(query: ShiftQuery): Promise<ShiftRecord[]> {
    const rows = await this.prisma.shift.findMany({
      where: {
        ...(query.depotId
          ? { depotId: query.depotId }
          : query.depotIds
            ? { depotId: { in: [...query.depotIds] } }
            : {}),
        ...(query.from || query.to
          ? {
              checkInAt: {
                ...(query.from ? { gte: query.from } : {}),
                ...(query.to ? { lte: query.to } : {}),
              },
            }
          : {}),
      },
      orderBy: { checkInAt: 'desc' },
    });
    return rows.map((r) => this.toRecord(r));
  }
}
