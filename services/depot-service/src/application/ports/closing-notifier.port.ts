/** One close, as the depot's people are told of it. A figure is null when it was not read or typed. */
export interface ClosedNotice {
  depotId: string;
  depotName: string;
  date: string;
  /** ISO instant of this close: a reopened day closed again is a new notice. */
  closedAt: string;
  gallons: number | null;
  revenueIdr: number | null;
  expectedIdr: number | null;
  depositedIdr: number | null;
}

/**
 * Tells crm-service that a depot closed its day, or which depots have not. Best effort: it never
 * throws, so a close is never failed by its notice. `true` = crm accepted it (2xx).
 */
export interface ClosingNotifierPort {
  closed(notice: ClosedNotice): Promise<boolean>;
  notClosed(date: string, depots: readonly { depotId: string; depotName: string }[]): Promise<boolean>;
}
