import type { PendingItem } from '@hydromart/platform';

/** The eight queues HD-11 counts, in the order the owner listed them (24 Nov 2026). */
export const PENDING_QUEUE_KEYS = [
  'priceOverrides',
  'refunds',
  'expenses',
  'settlements',
  'leave',
  'kasbon',
  'franchiseApplications',
  'approvals',
] as const;

export type PendingQueueKey = (typeof PENDING_QUEUE_KEYS)[number];

/**
 * Queues only the morning summary reads. They are NOT among the eight the AI web's contract names
 * (contracts/ai-v1/approvals.openapi.json), so `PENDING_QUEUE_KEYS` and the AI-facing answer stay as
 * they are; the internal answer for crm appends these.
 */
export const SUMMARY_ONLY_QUEUE_KEYS = ['heldPunches'] as const;
export type SummaryOnlyQueueKey = (typeof SUMMARY_ONLY_QUEUE_KEYS)[number];

/** Any queue a holding service can count. */
export type AnyQueueKey = PendingQueueKey | SummaryOnlyQueueKey;

/** The person a count is for, as their verified token says. */
export interface PendingAsker {
  actorId: string;
  role: string;
  /** Undefined: the whole network. Never empty: an account with no depot is answered 0 here. */
  depotIds?: readonly string[];
}

export interface PendingCount {
  count: number;
  /** UTC ISO time the oldest counted item was raised; null when nothing waits. */
  oldestAt: string | null;
  /** HD-AK3a: only when `items` was asked for; the N oldest of exactly the counted set. */
  items?: PendingItem[];
}

/** Each queue's count, from the service that holds it. */
export interface PendingApprovalSourcesPort {
  /** Rejects when that service cannot answer: not configured, unreachable, refused, malformed. */
  count(queue: AnyQueueKey, asker: PendingAsker, items?: number): Promise<PendingCount>;
}
