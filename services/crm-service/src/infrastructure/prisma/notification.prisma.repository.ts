import { Injectable } from '@nestjs/common';

import { PERSONAL_OPS_EVENTS } from '../../domain/notification-event';
import { phoneVariants } from '../../domain/phone-variants';
import { normalizeWaPhone } from '../../domain/wa-phone';

import { NotificationStatus } from '../../domain/notification-status';
import {
  NotificationRecord,
  NotificationRepository,
  OpsFeedPage,
  OpsNotificationRecord,
  RecordNotificationData,
} from '../../application/ports/notification.repository';
import { NotificationStatus as PrismaNotificationStatus, Prisma } from '../../../prisma/generated/client';
import { PrismaService } from './prisma.service';

// Prisma enums are structurally distinct from the domain enums; rows are typed with a
// `string` status and cast back to the domain enum here (infra only).
interface NotificationRow {
  id: string;
  event: string;
  customerId: string | null;
  phone: string;
  message: string;
  status: string;
  error: string | null;
  destination: string | null;
  depotId: string | null;
  devices?: number | null;
  delivered?: number | null;
  createdAt: Date;
}

@Injectable()
export class NotificationPrismaRepository implements NotificationRepository {
  constructor(private readonly prisma: PrismaService) {}

  private toRecord(row: NotificationRow): NotificationRecord {
    return { ...row, status: row.status as NotificationStatus };
  }

  async deleteOlderThan(cutoff: Date): Promise<number> {
    // Read receipts are `onDelete: Cascade` on the notification, so they go with it.
    const { count } = await this.prisma.notification.deleteMany({
      where: { createdAt: { lt: cutoff } },
    });
    // CRM-7: campaign recipient lists are names and numbers too, and the purge never reached
    // them. Same window; only rows already delivered or failed — a queued one is still work.
    const recipients = await this.prisma.campaignRecipient.deleteMany({
      where: { createdAt: { lt: cutoff }, status: { in: ['SENT', 'FAILED'] } },
    });
    return count + recipients.count;
  }

  async erasePerson(customerId: string, phone: string | null): Promise<number> {
    // OR, not AND: a campaign recipient who never registered has a phone and no id, and a
    // notification written after registration has both. Either match is the same person.
    // CRM-8: every stored spelling of the number, not only the one auth-service holds.
    const match = phone
      ? [{ customerId }, { phone: { in: phoneVariants(phone) } }]
      : [{ customerId }];
    const [notifications, recipients, subscriptions] = await this.prisma.$transaction([
      this.prisma.notification.deleteMany({ where: { OR: match } }),
      this.prisma.campaignRecipient.deleteMany({ where: { OR: match } }),
      this.prisma.webPushSubscription.deleteMany({ where: { customerId } }),
    ]);
    // HD-12/HD-13: the WhatsApp log and the opt-in codes of this person go; their consent ledger keeps only the
    // STOP rows (the do-not-contact rule), unlinked from the customer. Grants are deleted.
    const wa = normalizeWaPhone(phone ?? '');
    const waMatch = wa ? [{ customerId }, { phone: wa }] : [{ customerId }];
    const [waMessages, waCodes, waGrants] = await this.prisma.$transaction([
      this.prisma.waMessage.deleteMany({ where: { OR: waMatch } }),
      this.prisma.waOptInCode.deleteMany({ where: { OR: wa ? [{ customerId }, { usedPhone: wa }] : [{ customerId }] } }),
      this.prisma.waConsent.deleteMany({ where: { granted: true, OR: waMatch } }),
    ]);
    await this.prisma.waConsent.updateMany({ where: { customerId }, data: { customerId: null } });
    // CRM-8: a saved segment can name customers by id. Drop this one from every list; the
    // segment itself is staff's, and the other people in it are not being erased.
    const segments = await this.prisma.savedSegment.findMany({
      where: { conditions: { path: ['customerIds'], array_contains: [customerId] } },
    });
    for (const segment of segments) {
      const conditions = segment.conditions as { customerIds?: string[] };
      await this.prisma.savedSegment.update({
        where: { id: segment.id },
        data: {
          conditions: {
            ...conditions,
            customerIds: (conditions.customerIds ?? []).filter((id) => id !== customerId),
          },
        },
      });
    }
    return (
      notifications.count + recipients.count + subscriptions.count + segments.length + waMessages.count + waCodes.count + waGrants.count
    );
  }

  async record(data: RecordNotificationData): Promise<NotificationRecord> {
    const row = await this.prisma.notification.create({
      data: {
        event: data.event,
        customerId: data.customerId,
        phone: data.phone,
        message: data.message,
        status: data.status as unknown as PrismaNotificationStatus,
        error: data.error,
        destination: data.destination,
        depotId: data.depotId,
      },
    });
    return this.toRecord(row);
  }

  async recordOnce(
    data: RecordNotificationData & { dedupeKey?: string | null },
  ): Promise<{ record: NotificationRecord; created: boolean }> {
    const { dedupeKey, ...rest } = data;
    if (!dedupeKey) return { record: await this.record(rest), created: true };
    try {
      const row = await this.prisma.notification.create({
        data: {
          event: rest.event,
          customerId: rest.customerId,
          phone: rest.phone,
          message: rest.message,
          status: rest.status as unknown as PrismaNotificationStatus,
          error: rest.error,
          destination: rest.destination,
          depotId: rest.depotId,
          dedupeKey,
        },
      });
      return { record: this.toRecord(row), created: true };
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== 'P2002') throw error;
      const existing = await this.prisma.notification.findUnique({ where: { dedupeKey } });
      // A unique violation with nothing to read back is some other index, not this one.
      if (!existing) throw error;
      return { record: this.toRecord(existing), created: false };
    }
  }

  async dedupeKeysSince(event: string, since: Date): Promise<string[]> {
    const rows = await this.prisma.notification.findMany({
      where: { event, createdAt: { gte: since }, dedupeKey: { not: null } },
      select: { dedupeKey: true },
    });
    return rows.flatMap((r) => (r.dedupeKey ? [r.dedupeKey] : []));
  }

  async markDelivery(id: string, devices: number, delivered: number): Promise<void> {
    // updateMany for the same reason as markFailed: the row may be purged before the push settles.
    await this.prisma.notification.updateMany({ where: { id }, data: { devices, delivered } });
  }

  async markFailed(id: string, error: string): Promise<void> {
    // `updateMany` rather than `update`: a retention purge can delete the row between the
    // write and the push settling, and a rejected promise there would land in a `.catch`
    // that only logs — noise about a row nobody has any more.
    await this.prisma.notification.updateMany({
      where: { id },
      // Truncated: the column is for a human reading a feed, not for a stack trace.
      data: { status: 'FAILED' as unknown as PrismaNotificationStatus, error: error.slice(0, 500) },
    });
  }

  async listForCustomer(customerId: string, limit: number): Promise<NotificationRecord[]> {
    const rows = await this.prisma.notification.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return rows.map((row) => this.toRecord(row));
  }

  /**
   * The rows one staff member's ops feed is made of. One definition for the feed AND for
   * read-all (CRM-06), so "mark all read" can never touch a row the feed would not show.
   */
  private opsFeedWhere(
    events: string[],
    staffId: string,
    depotIds?: readonly string[],
    decidable: readonly string[] = [],
  ) {
    return {
      event: { in: events },
      AND: [
        // O6: this depot's rows, plus the ones that belong to no depot (every row written
        // before the column existed, and the platform-wide ones).
        ...(depotIds ? [{ OR: [{ depotId: { in: [...depotIds] } }, { depotId: null }] }] : []),
        // CRM-3: somebody's leave or kasbon is theirs alone, whatever depot scope says. A decision
        // filed with no recipient (one row for everyone who may decide it) is the reader's only for an
        // event they may decide, and, when they are tied to depots, only at one of THEIR depots: the
        // clause above lets a row with no depot through for everyone, which is right for a platform-wide
        // alert and wrong for the leave of somebody who belongs to no depot.
        {
          OR: [
            { event: { notIn: PERSONAL_OPS_EVENTS } },
            { customerId: staffId },
            ...(decidable.length > 0
              ? [
                  {
                    customerId: null,
                    event: { in: [...decidable] },
                    ...(depotIds ? { depotId: { in: [...depotIds] } } : {}),
                  },
                ]
              : []),
          ],
        },
      ],
    };
  }

  async listOpsFeedFor(
    events: string[],
    staffId: string,
    limit: number,
    depotIds?: readonly string[],
    page: OpsFeedPage = {},
  ): Promise<OpsNotificationRecord[]> {
    const base = this.opsFeedWhere(events, staffId, depotIds, page.decidable);
    const and: Prisma.NotificationWhereInput[] = [...base.AND];
    if (page.after) {
      const cursor = await this.prisma.notification.findUnique({
        where: { id: page.after },
        select: { id: true, createdAt: true },
      });
      // A cursor that names nothing (purged, or made up) has no next page: an empty answer, never the first page again.
      if (!cursor) return [];
      and.push({
        OR: [
          { createdAt: { lt: cursor.createdAt } },
          { createdAt: cursor.createdAt, id: { lt: cursor.id } },
        ],
      });
    }
    // One query: the feed window plus *this* staff member's receipts (the relation filter
    // keeps other staff's reads out, so `opsReads` holds at most one row per notification).
    const rows = await this.prisma.notification.findMany({
      where: {
        ...base,
        AND: and,
        ...(page.unreadOnly ? { opsReads: { none: { staffId } } } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      include: { opsReads: { where: { staffId }, select: { readAt: true } } },
    });
    return rows.map(({ opsReads, ...row }) => ({
      ...this.toRecord(row),
      readAt: opsReads[0]?.readAt ?? null,
    }));
  }

  async findOpsFor(
    id: string,
    events: string[],
    staffId: string,
    depotIds?: readonly string[],
    decidable?: readonly string[],
  ): Promise<OpsNotificationRecord | null> {
    const base = this.opsFeedWhere(events, staffId, depotIds, decidable);
    const row = await this.prisma.notification.findFirst({
      where: { ...base, AND: [...base.AND, { id }] },
      include: { opsReads: { where: { staffId }, select: { readAt: true } } },
    });
    if (!row) return null;
    const { opsReads, ...rest } = row;
    return { ...this.toRecord(rest), readAt: opsReads[0]?.readAt ?? null };
  }

  async findForCustomer(id: string, customerId: string): Promise<NotificationRecord | null> {
    const row = await this.prisma.notification.findFirst({ where: { id, customerId } });
    return row ? this.toRecord(row) : null;
  }

  async markOpsRead(
    notificationId: string,
    events: string[],
    staffId: string,
    depotIds?: readonly string[],
    decidable?: readonly string[],
  ): Promise<Date | null> {
    // Only a row this reader's own feed would show them: not a customer's inbox row, not another
    // person's leave or kasbon, not a depot's alert they have no part in.
    const base = this.opsFeedWhere(events, staffId, depotIds, decidable);
    const found = await this.prisma.notification.findFirst({
      where: { ...base, AND: [...base.AND, { id: notificationId }] },
      select: { id: true },
    });
    if (!found) return null;
    const read = await this.prisma.opsNotificationRead.upsert({
      where: { notificationId_staffId: { notificationId, staffId } },
      create: { notificationId, staffId },
      update: {}, // idempotent: a repeat read keeps the original timestamp
    });
    return read.readAt;
  }

  async markAllOpsRead(
    events: string[],
    staffId: string,
    limit: number,
    depotIds?: readonly string[],
    decidable?: readonly string[],
  ): Promise<number> {
    const rows = await this.prisma.notification.findMany({
      where: this.opsFeedWhere(events, staffId, depotIds, decidable),
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { id: true },
    });
    if (rows.length === 0) return 0;
    const { count } = await this.prisma.opsNotificationRead.createMany({
      data: rows.map((row) => ({ notificationId: row.id, staffId })),
      skipDuplicates: true,
    });
    return count;
  }
}
