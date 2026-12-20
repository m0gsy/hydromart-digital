import { Injectable, Logger } from '@nestjs/common';

import { OrderStatusPort } from '../../application/ports/order-status.port';
import { DepotConfigService } from '../../config/depot-config.service';

/**
 * INV-2: asks order-service `POST /orders/internal/values` (internal key) for the status of a
 * batch of orders. It is the route payment-service already reads order statuses through, and it
 * answers with a row for each order that exists and nothing for one that does not.
 *
 * Fails CLOSED, and that is the point of the adapter. Anything short of a successful answer in
 * the shape this reads (no URL or key, a refused or timed-out call, a non-2xx, a body that is not
 * a list, a row without an id and a status) is `null`, which the sweep reads as "no verdict" and
 * releases nothing on. A wrong URL or a renamed route answers 404 through the same branch as an
 * outage, so it can never pass for "these orders do not exist".
 */
@Injectable()
export class OrderStatusHttpAdapter implements OrderStatusPort {
  private static readonly TIMEOUT_MS = 8000;
  private readonly logger = new Logger(OrderStatusHttpAdapter.name);

  constructor(private readonly config: DepotConfigService) {}

  async statuses(orderIds: readonly string[]): Promise<Map<string, string> | null> {
    const { orderServiceUrl, internalServiceKey } = this.config;
    try {
      if (!orderServiceUrl || !internalServiceKey) {
        throw new Error('order-service URL or internal key missing');
      }
      const res = await fetch(`${orderServiceUrl}/api/v1/orders/internal/values`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': internalServiceKey },
        body: JSON.stringify({ orderIds }),
        signal: AbortSignal.timeout(OrderStatusHttpAdapter.TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`order-service responded ${res.status}`);
      const rows: unknown = await res.json();
      if (!Array.isArray(rows)) throw new Error('unexpected shape');
      const asked = new Set(orderIds);
      const found = new Map<string, string>();
      for (const row of rows as unknown[]) {
        const { orderId, status } = (row ?? {}) as { orderId?: unknown; status?: unknown };
        if (typeof orderId !== 'string' || typeof status !== 'string') {
          throw new Error('unexpected row');
        }
        // A row for an order nobody asked about proves nothing about the ones that were asked.
        if (asked.has(orderId)) found.set(orderId, status);
      }
      return found;
    } catch (error) {
      this.logger.warn(`order statuses unreadable: ${(error as Error).message}`);
      return null;
    }
  }
}
