import { DraftSource } from '../../src/domain/draft-source';
import { randomUUID } from 'node:crypto';

import { CampaignChannel } from '../../src/domain/channel';
import { CampaignStatus } from '../../src/domain/campaign-status';
import { RecipientStatus } from '../../src/domain/recipient-status';
import {
  CampaignRecipientRecord,
  CampaignRecord,
  CampaignRepository,
  CreateCampaignData,
} from '../../src/application/ports/campaign.repository';
import {
  BroadcastForCourier,
  BroadcastRecord,
  BroadcastRepository,
  CreateBroadcastData,
} from '../../src/application/ports/broadcast.repository';
import { SegmentUnavailableError } from '../../src/domain/errors';
import {
  ActivityConditions,
  ActivitySegmentPort,
} from '../../src/application/ports/activity-segment.port';
import { BroadcastDeliveryPort } from '../../src/application/ports/broadcast-delivery.port';
import {
  SavedSegmentRecord,
  SavedSegmentRepository,
} from '../../src/application/ports/saved-segment.repository';
import {
  CustomerDirectoryPort,
  DirectoryRecipient,
  SegmentFilter,
} from '../../src/application/ports/customer-directory.port';
import {
  NotificationRecord,
  NotificationRepository,
  OpsFeedPage,
  OpsNotificationRecord,
  RecordNotificationData,
} from '../../src/application/ports/notification.repository';
import { PERSONAL_OPS_EVENTS } from '../../src/domain/notification-event';

let seq = 0;
const nextDate = (): Date => new Date(1_800_000_000_000 + (seq += 1) * 1000);

export class InMemoryCampaignRepository implements CampaignRepository {
  campaigns: CampaignRecord[] = [];

  private clone(c: CampaignRecord): CampaignRecord {
    return { ...c, recipients: c.recipients.map((r) => ({ ...r })) };
  }

  async create(data: CreateCampaignData): Promise<CampaignRecord> {
    const now = nextDate();
    const id = randomUUID();
    const recipients: CampaignRecipientRecord[] = data.recipients.map((r) => ({
      id: randomUUID(),
      campaignId: id,
      customerId: r.customerId ?? null,
      phone: r.phone,
      name: r.name ?? null,
      status: RecipientStatus.PENDING,
      error: null,
      sentAt: null,
      createdAt: nextDate(),
    }));
    const campaign: CampaignRecord = {
      id,
      name: data.name,
      channel: data.channel ?? CampaignChannel.IN_APP,
      messageTemplate: data.messageTemplate,
      status: CampaignStatus.DRAFT,
      totalRecipients: recipients.length,
      sentCount: 0,
      failedCount: 0,
      createdBy: data.createdBy,
      createdAt: now,
      updatedAt: now,
      sentAt: null,
      scheduledFor: data.scheduledFor ?? null,
      source: data.source ?? DraftSource.STAFF,
      aiSuggestionId: data.aiSuggestionId ?? null,
      aiReason: data.aiReason ?? null,
      aiRequestHash: data.aiRequestHash ?? null,
      depotId: data.depotId ?? null,
      waTemplate: data.waTemplate ?? null,
      offerVoucherId: data.offerVoucherId ?? null,
      offerSnapshot: data.offerSnapshot ?? null,
      recipients,
    };
    this.campaigns.push(campaign);
    return this.clone(campaign);
  }

  async findById(id: string): Promise<CampaignRecord | null> {
    const c = this.campaigns.find((x) => x.id === id);
    return c ? this.clone(c) : null;
  }

  async findByAiSuggestionId(id: string): Promise<CampaignRecord | null> {
    const c = this.campaigns.find((x) => x.aiSuggestionId === id);
    return c ? this.clone(c) : null;
  }

  async findByIdRecipients(id: string): Promise<CampaignRecipientRecord[]> {
    const c = this.campaigns.find((x) => x.id === id);
    return c ? c.recipients.map((r) => ({ ...r })) : [];
  }

  async list(page: number, limit: number, createdBy?: string): Promise<{ items: CampaignRecord[]; total: number }> {
    const all = this.campaigns
      .filter((c) => !createdBy || c.createdBy === createdBy)
      .sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    );
    const start = (page - 1) * limit;
    return {
      items: all.slice(start, start + limit).map((c) => ({ ...this.clone(c), recipients: [] })),
      total: all.length,
    };
  }

  /**
   * Models the real conditional update, DRAFT predicate included. A fake that flipped the
   * status unconditionally would let the double-broadcast bug (B-17) pass its own test.
   */
  async markSending(id: string): Promise<boolean> {
    const c = this.campaigns.find((x) => x.id === id);
    if (!c || c.status !== CampaignStatus.DRAFT) return false;
    c.status = CampaignStatus.SENDING;
    c.updatedAt = nextDate();
    return true;
  }

  async findSending(
    limit: number,
    now: Date,
    exceptDepotIds: readonly string[] = [],
    exceptChannel?: CampaignChannel,
  ): Promise<CampaignRecord[]> {
    return this.campaigns
      .filter((c) => c.status === CampaignStatus.SENDING)
      .filter((c) => c.channel !== exceptChannel)
      .filter((c) => !c.depotId || !exceptDepotIds.includes(c.depotId))
      .filter((c) => c.scheduledFor === null || c.scheduledFor <= now)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit)
      .map((c) => ({ ...this.clone(c), recipients: [] }));
  }

  /** Same claim semantics as Prisma's: only PENDING rows move, and only those come back. */
  async claimRecipients(campaignId: string, limit: number): Promise<CampaignRecipientRecord[]> {
    const c = this.campaigns.find((x) => x.id === campaignId);
    if (!c) return [];
    const claimed = c.recipients
      .filter((r) => r.status === RecipientStatus.PENDING)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit);
    for (const r of claimed) r.status = RecipientStatus.SENDING;
    return claimed.map((r) => ({ ...r }));
  }

  async tally(
    campaignId: string,
  ): Promise<{ pending: number; sent: number; failed: number; skipped: number }> {
    const c = this.campaigns.find((x) => x.id === campaignId);
    const rows = c?.recipients ?? [];
    const count = (s: RecipientStatus): number => rows.filter((r) => r.status === s).length;
    return {
      // SENDING is outstanding work, not a terminal state — see the Prisma repository.
      pending: count(RecipientStatus.PENDING) + count(RecipientStatus.SENDING),
      sent: count(RecipientStatus.SENT),
      failed: count(RecipientStatus.FAILED),
      skipped: count(RecipientStatus.SKIPPED),
    };
  }

  async recordRecipientResult(
    recipientId: string,
    status: RecipientStatus,
    error: string | null,
    sentAt: Date | null,
  ): Promise<void> {
    for (const c of this.campaigns) {
      const r = c.recipients.find((x) => x.id === recipientId);
      if (r) {
        r.status = status;
        r.error = error;
        r.sentAt = sentAt;
        return;
      }
    }
  }

  async finalize(
    id: string,
    sentCount: number,
    failedCount: number,
    sentAt: Date,
    status: CampaignStatus = CampaignStatus.SENT,
  ): Promise<CampaignRecord> {
    const c = this.campaigns.find((x) => x.id === id);
    if (!c) throw new Error('campaign not found');
    if (c.status !== CampaignStatus.SENDING) return this.clone(c);
    c.status = status;
    c.sentCount = sentCount;
    c.failedCount = failedCount;
    c.sentAt = sentAt;
    c.updatedAt = nextDate();
    return this.clone(c);
  }

  async cancel(id: string): Promise<boolean> {
    const c = this.campaigns.find((x) => x.id === id);
    if (!c || (c.status !== CampaignStatus.DRAFT && c.status !== CampaignStatus.SENDING)) return false;
    c.status = CampaignStatus.CANCELLED;
    for (const r of c.recipients) {
      if (r.status === RecipientStatus.PENDING) {
        r.status = RecipientStatus.SKIPPED;
        r.error = 'kampanye dibatalkan';
      }
    }
    c.sentCount = c.recipients.filter((r) => r.status === RecipientStatus.SENT).length;
    c.failedCount = c.recipients.filter((r) => r.status === RecipientStatus.FAILED).length;
    c.updatedAt = nextDate();
    return true;
  }
}

export class InMemoryBroadcastRepository implements BroadcastRepository {
  broadcasts: BroadcastRecord[] = [];
  private readonly reads = new Map<string, Date>(); // key: `${broadcastId}:${courierId}`

  async create(data: CreateBroadcastData): Promise<BroadcastRecord> {
    const record: BroadcastRecord = { id: randomUUID(), ...data, createdAt: nextDate() };
    this.broadcasts.push(record);
    return { ...record };
  }

  async findById(id: string): Promise<BroadcastRecord | null> {
    const b = this.broadcasts.find((x) => x.id === id);
    return b ? { ...b } : null;
  }

  async listForCourier(
    depotId: string,
    courierId: string,
    limit: number,
  ): Promise<BroadcastForCourier[]> {
    return this.broadcasts
      .filter((b) => b.depotId === depotId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map((b) => ({ ...b, readAt: this.reads.get(`${b.id}:${courierId}`) ?? null }));
  }

  async markRead(broadcastId: string, courierId: string, readAt: Date): Promise<void> {
    const key = `${broadcastId}:${courierId}`;
    if (!this.reads.has(key)) this.reads.set(key, readAt); // upsert: first read wins
  }
}

export class InMemoryNotificationRepository implements NotificationRepository {
  records: NotificationRecord[] = [];

  /** Mirrors the Prisma delete: rows strictly older than the cutoff go, and the read
   * receipts hanging off them go with them (cascade in the real schema). */
  async deleteOlderThan(cutoff: Date): Promise<number> {
    const before = this.records.length;
    this.records = this.records.filter((r) => r.createdAt.getTime() >= cutoff.getTime());
    return before - this.records.length;
  }

  /**
   * PDP erasure. Matches on id OR phone for the same reason the real one does: a campaign
   * recipient who never registered has a phone and no id. Campaign recipients and web-push
   * subscriptions have no in-memory stand-in here, so this counts the notification rows only.
   */
  async erasePerson(customerId: string, phone: string | null): Promise<number> {
    const before = this.records.length;
    this.records = this.records.filter(
      (r) => r.customerId !== customerId && (phone === null || r.phone !== phone),
    );
    return before - this.records.length;
  }

  private keys = new Map<string, NotificationRecord>();
  async recordOnce(
    data: RecordNotificationData & { dedupeKey?: string | null },
  ): Promise<{ record: NotificationRecord; created: boolean }> {
    const { dedupeKey, ...rest } = data;
    if (dedupeKey && this.keys.has(dedupeKey)) {
      return { record: this.keys.get(dedupeKey)!, created: false };
    }
    const record = await this.record(rest);
    if (dedupeKey) this.keys.set(dedupeKey, record);
    return { record, created: true };
  }

  async dedupeKeysSince(event: string, since: Date): Promise<string[]> {
    return [...this.keys].filter(([, r]) => r.event === event && r.createdAt >= since).map(([k]) => k);
  }

  async record(data: RecordNotificationData): Promise<NotificationRecord> {
    const rec: NotificationRecord = { id: randomUUID(), ...data, createdAt: nextDate() };
    this.records.push(rec);
    return { ...rec };
  }

  async markFailed(id: string, error: string): Promise<void> {
    const row = this.records.find((r) => r.id === id);
    if (row) {
      row.status = 'FAILED' as NotificationRecord['status'];
      row.error = error;
    }
  }

  async listForCustomer(customerId: string, limit: number): Promise<NotificationRecord[]> {
    return this.records
      .filter((r) => r.customerId === customerId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  /** `${notificationId}:${staffId}` → readAt. */
  reads = new Map<string, Date>();

  private window(events: string[], limit: number): NotificationRecord[] {
    return this.records
      .filter((r) => events.includes(r.event))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
  }

  /**
   * What the reader's feed would show them, mirroring the Prisma filter row for row: this depot's rows
   * plus the ones belonging to no depot; personal rows only to their addressee; a decision filed with
   * no recipient only for an event the reader may decide, and, when they are tied to depots, only at one
   * of theirs (a decision with no depot is an unscoped reader's alone).
   */
  private visible(
    r: NotificationRecord,
    staffId: string,
    depotIds?: readonly string[],
    decidable: readonly string[] = [],
  ): boolean {
    if (depotIds && r.depotId !== null && !depotIds.includes(r.depotId)) return false;
    if (!PERSONAL_OPS_EVENTS.includes(r.event as never)) return true;
    if (r.customerId === staffId) return true;
    if (r.customerId !== null || !decidable.includes(r.event)) return false;
    return !depotIds || (r.depotId !== null && depotIds.includes(r.depotId));
  }

  async listOpsFeedFor(
    events: string[],
    staffId: string,
    limit: number,
    depotIds?: readonly string[],
    page: OpsFeedPage = {},
  ): Promise<OpsNotificationRecord[]> {
    let rows = this.records
      .filter((r) => events.includes(r.event))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    if (page.after) {
      const at = rows.findIndex((r) => r.id === page.after);
      // A cursor that names nothing has no next page, mirroring the Prisma repository.
      rows = at < 0 ? [] : rows.slice(at + 1);
    }
    return rows
      .filter((r) => this.visible(r, staffId, depotIds, page.decidable))
      .filter((r) => !page.unreadOnly || !this.reads.has(`${r.id}:${staffId}`))
      .slice(0, limit)
      .map((r) => ({ ...r, readAt: this.reads.get(`${r.id}:${staffId}`) ?? null }));
  }

  async findOpsFor(
    id: string,
    events: string[],
    staffId: string,
    depotIds?: readonly string[],
    decidable?: readonly string[],
  ): Promise<OpsNotificationRecord | null> {
    const r = this.records.find((x) => x.id === id && events.includes(x.event));
    if (!r || !this.visible(r, staffId, depotIds, decidable)) return null;
    return { ...r, readAt: this.reads.get(`${r.id}:${staffId}`) ?? null };
  }

  async findForCustomer(id: string, customerId: string): Promise<NotificationRecord | null> {
    const r = this.records.find((x) => x.id === id && x.customerId === customerId);
    return r ? { ...r } : null;
  }

  async markDelivery(id: string, devices: number, delivered: number): Promise<void> {
    const row = this.records.find((r) => r.id === id);
    if (row) Object.assign(row, { devices, delivered });
  }

  async markOpsRead(
    notificationId: string,
    events: string[],
    staffId: string,
    depotIds?: readonly string[],
    decidable?: readonly string[],
  ): Promise<Date | null> {
    const found = this.records.find((r) => r.id === notificationId && events.includes(r.event));
    if (!found || !this.visible(found, staffId, depotIds, decidable)) return null;
    const key = `${notificationId}:${staffId}`;
    const existing = this.reads.get(key);
    if (existing) return existing;
    const readAt = nextDate();
    this.reads.set(key, readAt);
    return readAt;
  }

  async markAllOpsRead(
    events: string[],
    staffId: string,
    limit: number,
    depotIds?: readonly string[],
    decidable?: readonly string[],
  ): Promise<number> {
    let marked = 0;
    const visible = this.window(events, limit).filter((r) => this.visible(r, staffId, depotIds, decidable));
    for (const r of visible) {
      const key = `${r.id}:${staffId}`;
      if (this.reads.has(key)) continue;
      this.reads.set(key, nextDate());
      marked += 1;
    }
    return marked;
  }
}

/** Directory fake: returns a seeded audience, filtered by city. Throws if `down`. */
export class FakeCustomerDirectory implements CustomerDirectoryPort {
  recipients: (DirectoryRecipient & { city?: string })[] = [];
  down = false;
  lastAuth?: string;
  asService = false;

  async resolveSegment(filter: SegmentFilter, authorization: string): Promise<DirectoryRecipient[]> {
    this.lastAuth = authorization;
    return this.match(filter);
  }

  async resolveSegmentAsService(filter: SegmentFilter): Promise<DirectoryRecipient[]> {
    this.asService = true;
    return this.match(filter);
  }

  private match(filter: SegmentFilter): DirectoryRecipient[] {
    if (this.down) throw new SegmentUnavailableError('directory down');
    return this.recipients
      .filter((r) => !filter.city || r.city?.toLowerCase() === filter.city.toLowerCase())
      .map(({ customerId, name, phone }) => ({ customerId, name, phone }));
  }
}

/** Activity-segment fake: returns a seeded id list. Throws if `down` (order-service is out). */
export class FakeActivitySegment implements ActivitySegmentPort {
  customerIds: string[] = [];
  down = false;
  lastConditions?: ActivityConditions;

  async customersIn(conditions: ActivityConditions): Promise<string[]> {
    if (this.down) throw new SegmentUnavailableError('order-service down');
    this.lastConditions = conditions;
    return this.customerIds;
  }
}

/** WhatsApp fake: reports success unless a phone is registered via failOn(...). Never throws. */
/**
 * Campaign delivery fake. Records what the sweep tried to deliver, and can be told to
 * throw for a given phone so the FAILED branch is reachable — the port throws on failure
 * rather than returning an outcome, because the inbox write either happens or raises.
 */
export class FakeBroadcastDelivery implements BroadcastDeliveryPort {
  sent: { phone: string; message: string; customerId: string }[] = [];
  private readonly failPhones = new Set<string>();
  private readonly errors = new Map<string, Error>();

  /** Fail one phone with a specific error (an opt-out, an outage). */
  throwOn(phone: string, error: Error): void {
    this.errors.set(phone, error);
  }

  failOn(...phones: string[]): void {
    for (const p of phones) this.failPhones.add(p);
  }

  async deliver(phone: string, message: string, customerId: string): Promise<void> {
    // Recorded before the throw: this list is what the sweep ATTEMPTED, which is what the
    // per-recipient rendering tests assert. Whether it succeeded is on the recipient row.
    this.sent.push({ phone, message, customerId });
    const specific = this.errors.get(phone);
    if (specific) throw specific;
    if (this.failPhones.has(phone)) throw new Error('simulated failure');
  }
}

/** Saved-segment fake: upsert by name, newest first. Mirrors the unique index. */
export class InMemorySavedSegmentRepository implements SavedSegmentRepository {
  rows: SavedSegmentRecord[] = [];

  async list(limit: number): Promise<SavedSegmentRecord[]> {
    return [...this.rows]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async findById(id: string): Promise<SavedSegmentRecord | null> {
    const r = this.rows.find((x) => x.id === id);
    return r ? { ...r } : null;
  }

  async upsertByName(data: {
    name: string;
    conditions: SegmentFilter;
    createdBy: string;
  }): Promise<SavedSegmentRecord> {
    const existing = this.rows.find((r) => r.name === data.name);
    if (existing) {
      existing.conditions = data.conditions;
      existing.createdBy = data.createdBy;
      existing.updatedAt = nextDate();
      return { ...existing };
    }
    const now = nextDate();
    const record: SavedSegmentRecord = {
      id: randomUUID(),
      name: data.name,
      conditions: data.conditions,
      createdBy: data.createdBy,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.push(record);
    return { ...record };
  }

  async remove(id: string): Promise<boolean> {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => r.id !== id);
    return this.rows.length < before;
  }
}

/** HD-14: which depots are on a quality hold. Empty by default; `fail` makes the read throw. */
export class FakeHeldDepots {
  held = new Set<string>();
  fail = false;
  async heldDepotIds(): Promise<ReadonlySet<string>> {
    if (this.fail) throw new Error('depot-service down');
    return new Set(this.held);
  }
  /** Depots known to the directory, by id; a depot is held when it is in `held`. */
  known = new Map<string, string>();
  since = new Map<string, string>();
  async depotsById(): Promise<ReadonlyMap<string, { name: string; held: boolean; since: string | null }>> {
    if (this.fail) throw new Error('depot-service down');
    return new Map([...this.known].map(([id, name]) => [id, { name, held: this.held.has(id), since: this.since.get(id) ?? null }]));
  }
}
