import { Injectable, Logger } from '@nestjs/common';

import {
  OrderCoordinationPort,
  TrackedOrder,
  UnknownOrdersError,
} from '../../application/ports/order-coordination.port';
import { PaymentConfigService } from '../../config/payment-config.service';

/**
 * Confirms an order via order-service's system-to-system endpoint, authenticated by the
 * shared INTERNAL_SERVICE_KEY. Fails OPEN: a blank order URL/key disables it and any error
 * is swallowed — a settled payment must never fail because the order-confirm callback did.
 */
@Injectable()
export class OrderCoordinationHttpAdapter implements OrderCoordinationPort {
  /** The most order ids `internal/values` takes in one call (its DTO refuses more). */
  private static readonly VALUES_BATCH = 500;
  private static readonly TIMEOUT_MS = 5000;
  private readonly logger = new Logger(OrderCoordinationHttpAdapter.name);

  constructor(private readonly config: PaymentConfigService) {}

  async orderByTrackingToken(token: string): Promise<TrackedOrder | null> {
    const { orderServiceUrl, internalServiceKey } = this.config;
    if (!orderServiceUrl || !internalServiceKey) {
      throw new Error('order coordination is not configured');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OrderCoordinationHttpAdapter.TIMEOUT_MS);
    try {
      const res = await fetch(
        `${orderServiceUrl}/api/v1/orders/internal/track/${encodeURIComponent(token)}`,
        { headers: { 'x-internal-key': internalServiceKey }, signal: controller.signal },
      );
      const body = (await res.json().catch(() => null)) as (Partial<TrackedOrder> & { code?: string }) | null;
      // Only order-service's own "no such order" is an unknown link. A bare 404 (a release
      // without this route, mid-deploy) is an outage, not a stranger's guess.
      if (res.status === 404 && body?.code === 'ORDER_NOT_FOUND') return null;
      if (!res.ok || !body) {
        throw new Error(`order-service responded ${res.status}`);
      }
      if (
        typeof body.orderId !== 'string' ||
        typeof body.customerId !== 'string' ||
        typeof body.status !== 'string' ||
        typeof body.total !== 'number'
      ) {
        throw new Error('order-service returned an unreadable tracked order');
      }
      return {
        orderId: body.orderId,
        customerId: body.customerId,
        depotId: typeof body.depotId === 'string' ? body.depotId : null,
        status: body.status,
        waPaymentMethod:
          body.waPaymentMethod === 'CASH' || body.waPaymentMethod === 'QRIS'
            ? body.waPaymentMethod
            : null,
        total: body.total,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async getOrderForPayment(orderId: string): Promise<{
    total: number;
    customerId: string | null;
    depotId: string | null;
    isPickup: boolean;
  } | null> {
    const { orderServiceUrl, internalServiceKey } = this.config;
    if (!orderServiceUrl || !internalServiceKey) {
      return null; // coordination disabled in this environment → skip validation
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OrderCoordinationHttpAdapter.TIMEOUT_MS);
    try {
      const res = await fetch(`${orderServiceUrl}/api/v1/orders/${orderId}/internal-total`, {
        headers: { 'x-internal-key': internalServiceKey },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`order-service responded ${res.status}`);
      }
      const body = (await res.json()) as {
        total?: number;
        customerId?: string | null;
        depotId?: string | null;
        isPickup?: boolean;
      };
      if (typeof body.total !== 'number') {
        throw new Error('order-service returned no total');
      }
      // Fail CLOSED like the total read it replaces: a failed fetch throws, so a payment is
      // never created against an order nobody could confirm the owner of.
      return {
        total: body.total,
        customerId: body.customerId ?? null,
        depotId: body.depotId ?? null,
        // Only a literal true: an order-service that does not send the field has no pickup.
        isPickup: body.isPickup === true,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The order's authoritative total, for the SEC-1 amount check.
   *
   * PAY-4 folded this into `getOrderForPayment`: the same endpoint answers both questions,
   * and two copies of the fetch would be two places for the fail-closed contract to drift.
   */
  async getOrderTotal(orderId: string): Promise<number | null> {
    return (await this.getOrderForPayment(orderId))?.total ?? null;
  }


  /**
   * Reuses the same `internal/values` batch the refund queue reads for order numbers, so
   * this adds an endpoint to nobody. Any failure answers null and the caller refuses the
   * settlement — see the port note.
   */
  async getOrderDepot(orderId: string): Promise<string | null> {
    const { orderServiceUrl, internalServiceKey } = this.config;
    if (!orderServiceUrl || !internalServiceKey || orderId.length === 0) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OrderCoordinationHttpAdapter.TIMEOUT_MS);
    try {
      const res = await fetch(`${orderServiceUrl}/api/v1/orders/internal/values`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': internalServiceKey },
        body: JSON.stringify({ orderIds: [orderId] }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`order-service responded ${res.status}`);
      const rows = (await res.json()) as { orderId?: string; depotId?: string | null }[];
      return rows.find((r) => r.orderId === orderId)?.depotId ?? null;
    } catch (error) {
      this.logger.warn(`Order depot lookup failed for ${orderId}: ${(error as Error).message}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async confirmPaid(orderId: string): Promise<void> {
    await this.post(
      `/api/v1/orders/${orderId}/internal-confirm`,
      undefined,
      `Order confirm skipped for ${orderId}`,
    );
  }

  async notifyPaymentEvent(
    orderId: string,
    kind: 'FAILED' | 'REMINDER' | 'PROOF_UPLOADED' | 'UNCONFIRMED',
    amount: number,
    reason?: 'REJECTED' | 'EXPIRED',
  ): Promise<void> {
    await this.post(
      `/api/v1/orders/${orderId}/internal-payment-notice`,
      { kind, amount, ...(reason ? { reason } : {}) },
      `Payment ${kind} notice skipped for ${orderId}`,
    );
  }

  async notifyRefunded(orderId: string, amount: number): Promise<void> {
    await this.post(
      `/api/v1/orders/${orderId}/internal-refund`,
      { amount },
      `Refund notify skipped for ${orderId}`,
    );
  }

  /**
   * CA-2-34. Same round trip as `getOrderNumbers` — `internal/values` carries both — so
   * this is `getValues` asked for a different field rather than a second endpoint.
   */
  async getOrderStatuses(orderIds: string[]): Promise<Map<string, string>> {
    return this.getValues(orderIds, 'status');
  }

  async getOrderNumbers(orderIds: string[]): Promise<Map<string, string>> {
    return this.getValues(orderIds, 'orderNumber');
  }

  async getOrderDepots(orderIds: string[]): Promise<Map<string, string>> {
    return this.getValues(orderIds, 'depotId');
  }

  async getOrderDepotsStrict(orderIds: string[]): Promise<Map<string, string | null>> {
    const { orderServiceUrl, internalServiceKey } = this.config;
    if (!orderServiceUrl || !internalServiceKey) throw new Error('order-service is not wired');
    const unique = [...new Set(orderIds.filter((id) => id.length > 0))];
    const out = new Map<string, string | null>();
    for (let i = 0; i < unique.length; i += OrderCoordinationHttpAdapter.VALUES_BATCH) {
      const batch = unique.slice(i, i + OrderCoordinationHttpAdapter.VALUES_BATCH);
      const res = await fetch(`${orderServiceUrl}/api/v1/orders/internal/values`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': internalServiceKey },
        body: JSON.stringify({ orderIds: batch }),
        signal: AbortSignal.timeout(OrderCoordinationHttpAdapter.TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`order-service responded ${res.status}`);
      const rows = (await res.json()) as { orderId?: string; depotId?: string | null }[];
      for (const r of rows) if (r.orderId) out.set(r.orderId, r.depotId ?? null);
      const missing = batch.filter((id) => !out.has(id));
      if (missing.length > 0) throw new UnknownOrdersError(missing);
    }
    return out;
  }

  /** One field of `internal/values`, keyed by order id. Fails SOFT: the map just misses. */
  private async getValues(
    orderIds: string[],
    field: 'orderNumber' | 'status' | 'depotId',
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const { orderServiceUrl, internalServiceKey } = this.config;
    const unique = [...new Set(orderIds.filter((id) => id.length > 0))];
    if (!orderServiceUrl || !internalServiceKey || unique.length === 0) return out;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OrderCoordinationHttpAdapter.TIMEOUT_MS);
    try {
      const res = await fetch(`${orderServiceUrl}/api/v1/orders/internal/values`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': internalServiceKey },
        body: JSON.stringify({ orderIds: unique }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`order-service responded ${res.status}`);
      const rows = (await res.json()) as Record<string, string | undefined>[];
      for (const r of rows) {
        const value = r[field];
        if (r.orderId && value) out.set(r.orderId, value);
      }
    } catch (error) {
      /*
       * Fail SOFT, unlike getOrderTotal: this decorates a queue, it does not price
       * anything. CA-2-34's rejection guard reads the same map and treats an ABSENT
       * answer as a refusal — that decision belongs to the caller, not here.
       */
      this.logger.warn(`Order ${field} unresolved: ${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
    return out;
  }

  async getHistoricalRevenueByMethod(
    range: { from?: Date; to?: Date },
  ): Promise<{ method: string; orders: number; revenue: number }[]> {
    const { orderServiceUrl, internalServiceKey } = this.config;
    if (!orderServiceUrl || !internalServiceKey) return [];
    const p = new URLSearchParams();
    if (range.from) p.set('from', range.from.toISOString());
    if (range.to) p.set('to', range.to.toISOString());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OrderCoordinationHttpAdapter.TIMEOUT_MS);
    try {
      const res = await fetch(
        `${orderServiceUrl}/api/v1/sales-import/summary-by-method?${p}`,
        { headers: { 'x-internal-key': internalServiceKey }, signal: controller.signal },
      );
      if (!res.ok) throw new Error(`order-service responded ${res.status}`);
      const body = (await res.json()) as {
        rows: { label: string; orders: number; revenue: number }[];
      };
      return body.rows.map((r) => ({ method: r.label, orders: r.orders, revenue: r.revenue }));
    } catch (error) {
      this.logger.warn(`Historical revenue-by-method unavailable: ${(error as Error).message}`);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  /** POST to order-service over the internal-key path, failing open (logged, never thrown). */
  private async post(path: string, body: unknown, skipMsg: string): Promise<void> {
    const { orderServiceUrl, internalServiceKey } = this.config;
    if (!orderServiceUrl || !internalServiceKey) {
      return; // feature disabled in this environment
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OrderCoordinationHttpAdapter.TIMEOUT_MS);
    try {
      const res = await fetch(`${orderServiceUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': internalServiceKey },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`order-service responded ${res.status}`);
      }
    } catch (error) {
      this.logger.warn(`${skipMsg}: ${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }
}
