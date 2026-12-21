import { Injectable } from '@nestjs/common';

import type { PendingItem } from '@hydromart/platform';

import { DashboardConfigService } from '../../config/dashboard-config.service';
import {
  AnyQueueKey,
  PendingApprovalSourcesPort,
  PendingAsker,
  PendingCount,
} from '../../application/ports/pending-approval-sources.port';

type Holder = 'depot' | 'payment' | 'payout' | 'delivery' | 'hr';

/** Which service holds each queue, and the segment of its internal count route. */
const ROUTES: Record<AnyQueueKey, { holder: Holder; segment: string }> = {
  priceOverrides: { holder: 'depot', segment: 'price-overrides' },
  refunds: { holder: 'payment', segment: 'refunds' },
  expenses: { holder: 'payout', segment: 'expenses' },
  settlements: { holder: 'delivery', segment: 'settlements' },
  leave: { holder: 'hr', segment: 'leave' },
  kasbon: { holder: 'hr', segment: 'kasbon' },
  franchiseApplications: { holder: 'depot', segment: 'franchise-applications' },
  approvals: { holder: 'depot', segment: 'approvals' },
  // Morning summary only (not one of the AI web's eight).
  heldPunches: { holder: 'hr', segment: 'held-punches' },
};

/**
 * HD-11: asks each holding service, with the internal key, how many items wait for one person.
 * The person travels as data (account, role, depots), read by the caller from their verified
 * token; the key only proves the request came from this service.
 */
@Injectable()
export class PendingApprovalSourcesHttpAdapter implements PendingApprovalSourcesPort {
  private static readonly TIMEOUT_MS = 5000;
  /** The most depots one internal call takes (the services' DTOs refuse more); also keeps the query under Node's 16 KB header limit. */
  private static readonly DEPOTS_PER_CALL = 100;

  constructor(private readonly config: DashboardConfigService) {}

  async count(queue: AnyQueueKey, asker: PendingAsker, items?: number): Promise<PendingCount> {
    const { depotIds } = asker;
    if (!depotIds || depotIds.length <= PendingApprovalSourcesHttpAdapter.DEPOTS_PER_CALL) {
      return this.countOnce(queue, asker, items);
    }
    // Every counted item belongs to exactly one depot (the queues that have none are never
    // sent a depot list), so the chunks never overlap: counts add, the oldest is the earliest.
    const size = PendingApprovalSourcesHttpAdapter.DEPOTS_PER_CALL;
    const chunks: PendingAsker[] = [];
    for (let i = 0; i < depotIds.length; i += size) {
      chunks.push({ ...asker, depotIds: depotIds.slice(i, i + size) });
    }
    const parts = await Promise.all(chunks.map((chunk) => this.countOnce(queue, chunk, items)));
    const total = parts.reduce<PendingCount>(
      (sum, part) => ({
        count: sum.count + part.count,
        oldestAt: part.oldestAt && (!sum.oldestAt || part.oldestAt < sum.oldestAt) ? part.oldestAt : sum.oldestAt,
      }),
      { count: 0, oldestAt: null },
    );
    // An older holder that ignores items answers none: keep the count, say nothing of items.
    if (!items || !parts.every((p) => p.items)) return total;
    // The N oldest of the whole are among each chunk's N oldest: merge, oldest first, ties by id.
    const merged = parts
      .flatMap((p) => p.items ?? [])
      .sort((a, b) => (a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt.localeCompare(b.createdAt)));
    return { ...total, items: merged.slice(0, items) };
  }

  private async countOnce(queue: AnyQueueKey, asker: PendingAsker, items?: number): Promise<PendingCount> {
    const { holder, segment } = ROUTES[queue];
    // payment, payout and hr are optional here (blank in a stack without them): unanswered.
    const base = {
      depot: this.config.depotServiceUrl,
      delivery: this.config.deliveryServiceUrl,
      payment: this.config.paymentServiceUrl,
      payout: this.config.payoutServiceUrl,
      hr: this.config.hrServiceUrl,
    }[holder];
    if (!base) throw new Error(`${holder}-service is not configured`);
    const params = new URLSearchParams({ actorId: asker.actorId, role: asker.role });
    if (asker.depotIds) params.set('depotIds', asker.depotIds.join(','));
    if (items) params.set('items', String(items));
    const res = await fetch(`${base}/api/v1/pending-approvals/internal/${segment}?${params}`, {
      headers: { 'x-internal-key': this.config.internalServiceKey, accept: 'application/json' },
      signal: AbortSignal.timeout(PendingApprovalSourcesHttpAdapter.TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`${holder}-service answered ${res.status}`);
    return PendingApprovalSourcesHttpAdapter.parse(await res.json(), items);
  }

  /** Only a well-formed answer becomes a number on the Command Center; anything else is "unavailable". */
  private static parse(body: unknown, wantItems?: number): PendingCount {
    const { count, oldestAt, items } = (body ?? {}) as { count?: unknown; oldestAt?: unknown; items?: unknown };
    const at = typeof oldestAt === 'string' ? Date.parse(oldestAt) : Number.NaN;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
      throw new Error('the count is not a whole number');
    }
    if (oldestAt !== null && Number.isNaN(at)) throw new Error('the oldest time is not a time');
    const base = { count, oldestAt: oldestAt === null ? null : new Date(at).toISOString() };
    // Absent `items` (a holder not yet deployed) is not "nothing waits": keep the count, omit items.
    if (!wantItems || items === undefined) return base;
    return { ...base, items: PendingApprovalSourcesHttpAdapter.parseItems(items).slice(0, wantItems) };
  }

  /** Every field of an item is checked; one that is malformed makes the whole queue "unavailable". */
  private static parseItems(items: unknown): PendingItem[] {
    if (!Array.isArray(items)) throw new Error('the items are not a list');
    return items.map((raw) => {
      const i = (raw ?? {}) as Record<string, unknown>;
      const okNullable = (v: unknown, type: 'string' | 'number') => v === null || typeof v === type;
      if (
        typeof i.id !== 'string' ||
        typeof i.title !== 'string' ||
        !okNullable(i.amountRp, 'number') ||
        !okNullable(i.requesterRole, 'string') ||
        typeof i.createdAt !== 'string' ||
        Number.isNaN(Date.parse(i.createdAt)) ||
        !okNullable(i.depotId, 'string') ||
        typeof i.href !== 'string' ||
        !i.href.startsWith('/')
      ) {
        throw new Error('an item is malformed');
      }
      return {
        id: i.id,
        title: i.title,
        amountRp: i.amountRp as number | null,
        requesterRole: i.requesterRole as string | null,
        createdAt: new Date(i.createdAt).toISOString(),
        depotId: i.depotId as string | null,
        href: i.href,
      };
    });
  }
}
