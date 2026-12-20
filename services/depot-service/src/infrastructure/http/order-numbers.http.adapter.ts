import { Injectable, Logger } from '@nestjs/common';

import { OrderNumbersPort } from '../../application/ports/order-numbers.port';
import { DepotConfigService } from '../../config/depot-config.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `internal/values` takes 1 to 500 distinct ids per call. */
const BATCH = 500;

/**
 * Reads order numbers from order-service's `POST /orders/internal/values` (internal key), the
 * route this service already reads order statuses through; each row carries `orderNumber`.
 *
 * Fail-soft, unlike the status adapter: a number is a label, not a verdict, so anything short
 * of a clean answer leaves that batch out and the screen reads "(nomor tidak terbaca)".
 */
@Injectable()
export class OrderNumbersHttpAdapter implements OrderNumbersPort {
  private static readonly TIMEOUT_MS = 5000;
  private readonly logger = new Logger(OrderNumbersHttpAdapter.name);

  constructor(private readonly config: DepotConfigService) {}

  async numbersOf(orderIds: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const { orderServiceUrl, internalServiceKey } = this.config;
    const ids = [...new Set(orderIds.filter((id) => UUID.test(id)))];
    if (!orderServiceUrl || !internalServiceKey || ids.length === 0) return out;
    for (let i = 0; i < ids.length; i += BATCH) {
      try {
        const res = await fetch(`${orderServiceUrl}/api/v1/orders/internal/values`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-internal-key': internalServiceKey },
          body: JSON.stringify({ orderIds: ids.slice(i, i + BATCH) }),
          signal: AbortSignal.timeout(OrderNumbersHttpAdapter.TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`order-service responded ${res.status}`);
        const rows: unknown = await res.json();
        if (!Array.isArray(rows)) throw new Error('unexpected shape');
        for (const row of rows as { orderId?: unknown; orderNumber?: unknown }[]) {
          if (typeof row?.orderId === 'string' && typeof row.orderNumber === 'string' && row.orderNumber) {
            out.set(row.orderId, row.orderNumber);
          }
        }
      } catch (error) {
        this.logger.warn(`order numbers unreadable: ${(error as Error).message}`);
      }
    }
    return out;
  }
}
