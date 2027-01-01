import type { PendingItem } from '@hydromart/platform';

export const PENDING_APPROVALS_READER = Symbol('PENDING_APPROVALS_READER');

/** How many items wait in one queue, and since when the oldest of them has. */
export interface PendingSummary {
  count: number;
  /** When the oldest counted item was raised; null when nothing waits. */
  oldestAt: Date | null;
  /** HD-AK3a: only when `items` was asked for; the N oldest of exactly the counted set, oldest first. */
  items?: PendingItem[];
}

export interface LeavePendingFilter {
  /** The stage the asker decides. */
  status: 'PENDING_MANAGER' | 'PENDING_HR';
  /** Undefined: every depot. A list holds the count to those depots. */
  depotIds: readonly string[] | undefined;
  /** Depots somebody else alone decides; an application of no depot still counts. */
  notDepotIds?: readonly string[];
  /** Account ids whose own applications count even there: nobody decides their own leave. */
  unlessApplicants?: readonly string[];
  /** The asker's own employee record, if they have one: nobody decides their own leave. */
  notEmployeeId: string | null;
  /** Stage 2: not the applications the asker signed at stage 1 (CA-1-40). */
  notManagerDecidedBy: string | null;
  /** HD-AK3a: also answer this many of the oldest. */
  items?: number;
}

export interface HeldPunchFilter {
  /** Undefined: every depot. A list holds the count to those depots. */
  depotIds: readonly string[] | undefined;
  /** The asker's own employee record, if they have one: nobody decides their own day (HR-1). */
  notEmployeeId: string | null;
}

/** HD-11: leave applications as the AI web's Command Center counts them for one person. */
export interface PendingApprovalsReader {
  leave(filter: LeavePendingFilter): Promise<PendingSummary>;
  /** The depots with leave waiting at either stage, among these (undefined: every depot). */
  leaveDepots(depotIds: readonly string[] | undefined): Promise<string[]>;
  /**
   * Punches held PENDING for HR to decide (a late offline sync, or a face the engine could not judge).
   * Only the morning summary asks: the AI web's queue contract names eight queues and this is not one.
   * `oldestAt` is when the oldest went PENDING.
   */
  heldPunches(filter: HeldPunchFilter): Promise<PendingSummary>;
}
