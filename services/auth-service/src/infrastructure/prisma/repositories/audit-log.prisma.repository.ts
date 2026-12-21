import { Injectable } from '@nestjs/common';
import { nextCursor, pageArgs } from '@hydromart/platform';
import { Prisma } from '@prisma/client';

import {
  AuditLogEntry,
  AuditLogListItem,
  AuditLogQuery,
  AuditLogRepository,
} from '../../../application/ports/audit-log.repository';
import { AUDIT_CATEGORIES } from '../../../application/services/audit.service';
import { PrismaService } from '../prisma.service';

/** Most rows the list will count; the screen shows this number when there are more. */
const COUNT_CAP = 10_000;

@Injectable()
export class AuditLogPrismaRepository implements AuditLogRepository {
  constructor(private readonly prisma: PrismaService) {}

  async deleteOlderThan(cutoff: Date, longKeepCutoff?: Date): Promise<number> {
    const { count } = await this.prisma.auditLog.deleteMany({
      where: {
        OR: [
          { longKeep: false, createdAt: { lt: cutoff } },
          ...(longKeepCutoff ? [{ longKeep: true, createdAt: { lt: longKeepCutoff } }] : []),
        ],
      },
    });
    return count;
  }

  async record(entry: AuditLogEntry): Promise<void> {
    await this.prisma.auditLog.create({
      data: {
        customerId: entry.customerId,
        action: entry.action,
        success: entry.success,
        ipAddress: entry.ipAddress,
        userAgent: entry.userAgent,
        metadata: (entry.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
        ...(entry.kind ? { kind: entry.kind } : {}),
        ...(entry.longKeep ? { longKeep: true } : {}),
      },
    });
  }

  async list(
    query: AuditLogQuery,
  ): Promise<{ items: AuditLogListItem[]; total: number; nextCursor: string | null }> {
    const category = query.type ? AUDIT_CATEGORIES[query.type] : undefined;
    const where: Prisma.AuditLogWhereInput = {
      ...(query.action ? { action: query.action } : {}),
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(query.success !== undefined ? { success: query.success } : {}),
      ...(query.kinds?.length ? { kind: { in: query.kinds } } : {}),
      ...(query.from || query.to
        ? {
            createdAt: {
              ...(query.from ? { gte: query.from } : {}),
              ...(query.to ? { lt: query.to } : {}),
            },
          }
        : {}),
      // Depot scope lives in the JSON metadata (folded in on cross-service ingest).
      ...(query.depotId ? { metadata: { path: ['depotId'], equals: query.depotId } } : {}),
      ...(category
        ? { OR: category.map((s) => ({ action: { contains: s, mode: 'insensitive' as const } })) }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        // `id` last so the cursor cannot straddle two rows written in the same tick.
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...pageArgs(query),
      }),
      // The trail grows by the million: counting every match on each page turn would scan the table. Count up to the cap
      // and stop; past it the screen says "narrow the filter" instead of a number nobody can use.
      this.prisma.auditLog.count({ where, take: COUNT_CAP + 1 }),
    ]);

    // Resolve actor identity in one extra query. The staff set is small, so an
    // IN-lookup is cheaper than denormalizing actor columns onto every audit row.
    // ponytail: if the actor set ever grows huge, snapshot actorEmail/role on write.
    const actorIds = [...new Set(rows.map((r) => r.customerId).filter((id): id is string => !!id))];
    const actors = actorIds.length
      ? await this.prisma.customer.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, email: true, fullName: true, role: true },
        })
      : [];
    const byId = new Map(actors.map((a) => [a.id, a]));

    const items = rows.map((row): AuditLogListItem => {
      const actor = row.customerId ? byId.get(row.customerId) : undefined;
      return {
        id: row.id,
        customerId: row.customerId,
        action: row.action,
        success: row.success,
        ipAddress: row.ipAddress,
        userAgent: row.userAgent,
        metadata: (row.metadata ?? null) as Record<string, unknown> | null,
        kind: row.kind,
        longKeep: row.longKeep,
        createdAt: row.createdAt,
        actorEmail: actor?.email ?? null,
        actorName: actor?.fullName ?? null,
        actorRole: actor?.role ?? null,
      };
    });
    return { items, total: Math.min(total, COUNT_CAP), nextCursor: nextCursor(rows, query.limit) };
  }
}
