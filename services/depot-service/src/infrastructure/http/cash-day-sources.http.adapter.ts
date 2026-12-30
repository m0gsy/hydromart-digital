import { Injectable, Logger } from '@nestjs/common';

import { CashDaySourcesPort } from '../../application/ports/cash-day-sources.port';
import { DepotConfigService } from '../../config/depot-config.service';
import { ApprovedClaim, ApprovedKasbon, CollectedRow } from '../../domain/cash-day';

type Row = Record<string, unknown>;

/** A whole, non-negative number of rupiah (or of payments). Anything else is not a figure. */
const amount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const text = (v: unknown): v is string => typeof v === 'string';
const instant = (v: unknown): v is string => text(v) && !Number.isNaN(Date.parse(v));

const isCollected = (r: Row): boolean =>
  text(r.depotId) &&
  (r.channel === 'counter' || r.channel === 'delivery') &&
  text(r.method) &&
  amount(r.amountIdr) &&
  amount(r.count);

const isClaim = (r: Row): boolean =>
  text(r.id) && text(r.category) && amount(r.amountIdr) && text(r.description) && instant(r.reviewedAt);

const isKasbon = (r: Row): boolean =>
  text(r.id) && (r.employeeName === null || text(r.employeeName)) && amount(r.amountIdr) && instant(r.decidedAt);

/**
 * Reads the cash book's three sources from their internal endpoints, authenticated by the
 * shared INTERNAL_SERVICE_KEY (the gateway strips that header inbound, so it only ever travels
 * service-to-service).
 *
 * Fails SOFT to `null`, and a body that is not exactly the expected rows counts as a failure:
 * one row with a missing amount would otherwise be summed as a wrong total, and a wrong total
 * on this screen is cash somebody is asked to hand in.
 */
@Injectable()
export class CashDaySourcesHttpAdapter implements CashDaySourcesPort {
  private static readonly TIMEOUT_MS = 5000;
  private readonly logger = new Logger(CashDaySourcesHttpAdapter.name);

  constructor(private readonly config: DepotConfigService) {}

  collected(depotId: string, from: Date, to: Date): Promise<CollectedRow[] | null> {
    return this.read<CollectedRow>(
      this.config.paymentServiceUrl,
      'payments/internal/depot-money',
      { kind: 'collected', depotIds: depotId, from: from.toISOString(), to: to.toISOString() },
      'rows',
      isCollected,
    );
  }

  approvedClaims(depotId: string, from: Date, to: Date): Promise<ApprovedClaim[] | null> {
    return this.read<ApprovedClaim>(
      this.config.payoutServiceUrl,
      'expenses/internal/approved',
      { depotId, from: from.toISOString(), to: to.toISOString() },
      'items',
      isClaim,
    );
  }

  approvedKasbon(depotId: string, from: Date, to: Date): Promise<ApprovedKasbon[] | null> {
    return this.read<ApprovedKasbon>(
      this.config.hrServiceUrl,
      'loan-requests/internal/approved',
      { depotId, from: from.toISOString(), to: to.toISOString() },
      'items',
      isKasbon,
    );
  }

  private async read<T>(
    baseUrl: string,
    path: string,
    query: Record<string, string>,
    field: 'rows' | 'items',
    isRow: (row: Row) => boolean,
  ): Promise<T[] | null> {
    const key = this.config.internalServiceKey;
    if (!baseUrl || !key) {
      this.logger.warn(`Cash day: ${path} is not configured`);
      return null;
    }
    const url = `${baseUrl.replace(/\/+$/, '')}/api/v1/${path}?${new URLSearchParams(query).toString()}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CashDaySourcesHttpAdapter.TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { 'x-internal-key': key },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`responded ${res.status}`);
      const rows = ((await res.json()) as Record<string, unknown> | null)?.[field];
      if (!Array.isArray(rows) || !rows.every((r) => r !== null && typeof r === 'object' && isRow(r as Row))) {
        throw new Error(`returned an unusable "${field}"`);
      }
      return rows as T[];
    } catch (error) {
      this.logger.warn(`Cash day: ${path} unavailable: ${(error as Error).message}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
