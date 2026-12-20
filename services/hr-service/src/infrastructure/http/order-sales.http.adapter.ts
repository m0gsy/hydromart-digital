import { Injectable, Logger } from '@nestjs/common';

import { HrConfigService } from '../../config/hr-config.service';
import { SalesPort } from '../../application/ports/sales.port';

/**
 * Fetches per-depot fulfilled sales from order-service's internal endpoint. Fails SOFT:
 * any error / missing config → null (never a fabricated 0). A month with no sales is a real
 * answer (0, or an empty map), so null only ever means "could not read" — and payroll then
 * refuses to write a slip that needs the figure instead of locking in one without its bonus (HR-4).
 */
@Injectable()
export class OrderSalesHttpAdapter implements SalesPort {
  private static readonly TIMEOUT_MS = 5_000;
  private readonly logger = new Logger(OrderSalesHttpAdapter.name);

  constructor(private readonly config: HrConfigService) {}

  async depotSales(depotId: string, from: Date, to: Date): Promise<number | null> {
    const { url, internalKey } = this.config.orderService;
    if (!url || !internalKey) return null;
    const qs = new URLSearchParams({ depotId, from: from.toISOString(), to: to.toISOString() });
    try {
      const res = await fetch(
        `${url.replace(/\/$/, '')}/api/v1/orders/internal/depot-sales?${qs}`,
        {
          // Audit F-3: no deadline meant a hung order-service stalled the whole payroll run.
          headers: { 'x-internal-key': internalKey },
          signal: AbortSignal.timeout(OrderSalesHttpAdapter.TIMEOUT_MS),
        },
      );
      if (!res.ok) {
        this.logger.warn(`depot-sales ${res.status} for depot ${depotId}`);
        return null;
      }
      const body = (await res.json()) as { totalIdr?: number };
      return typeof body.totalIdr === 'number' ? body.totalIdr : null;
    } catch (err) {
      this.logger.warn(`depot-sales fetch failed: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  async depotDailyGallons(
    depotId: string,
    fromDay: string,
    toDay: string,
  ): Promise<Map<string, number> | null> {
    const { url, internalKey } = this.config.orderService;
    if (!url || !internalKey) return null;
    const qs = new URLSearchParams({ depotId, from: fromDay, to: toDay });
    try {
      const res = await fetch(
        `${url.replace(/\/$/, '')}/api/v1/reports/internal/depot-daily-gallons?${qs}`,
        {
          headers: { 'x-internal-key': internalKey },
          signal: AbortSignal.timeout(OrderSalesHttpAdapter.TIMEOUT_MS),
        },
      );
      if (!res.ok) {
        this.logger.warn(`depot-daily-gallons ${res.status} for depot ${depotId}`);
        return null;
      }
      const body = (await res.json()) as { days?: { day: string; gallons: number }[] };
      if (!Array.isArray(body.days)) return null;
      return new Map(body.days.map((d) => [d.day, d.gallons]));
    } catch (err) {
      this.logger.warn(
        `depot-daily-gallons fetch failed: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }
}
