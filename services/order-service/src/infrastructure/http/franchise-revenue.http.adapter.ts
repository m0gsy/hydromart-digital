import { Injectable, Logger } from '@nestjs/common';

import { OrderConfigService } from '../../config/order-config.service';
import {
  FranchiseRevenuePort,
  OrderRevenueEvent,
  RevenuePostResult,
} from '../../application/ports/franchise-revenue.port';

/**
 * Pushes a completed order to payout-service's internal revenue endpoint, keyed by the
 * shared INTERNAL_SERVICE_KEY (the gateway strips that header on inbound requests, so it
 * only ever travels service-to-service). Mirrors delivery-service's courier earning push.
 *
 * Fails OPEN: a blank payout URL / internal key (integration disabled) or any payout error
 * logs and returns. Payout keys the entry on the order id, so re-pushing is safe.
 */
@Injectable()
export class FranchiseRevenueHttpAdapter implements FranchiseRevenuePort {
  private static readonly TIMEOUT_MS = 5000;
  private readonly logger = new Logger(FranchiseRevenueHttpAdapter.name);

  constructor(private readonly config: OrderConfigService) {}

  async orderCompleted(event: OrderRevenueEvent): Promise<RevenuePostResult | null> {
    const { payoutServiceUrl, internalServiceKey } = this.config;
    if (!payoutServiceUrl || !internalServiceKey) {
      this.logger.debug(
        `Franchise revenue push skipped (payout integration disabled): ${event.orderNumber}`,
      );
      // Integration off is "no answer", not "commission of zero".
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FranchiseRevenueHttpAdapter.TIMEOUT_MS);
    try {
      const res = await fetch(`${payoutServiceUrl}/api/v1/payout/revenue/internal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': internalServiceKey },
        body: JSON.stringify({
          orderId: event.orderId,
          orderNumber: event.orderNumber,
          franchiseOwnerId: event.franchiseOwnerId,
          // Only a depot with SEVERAL owners needs the list. A sole owner is sent in the old shape
          // (franchiseOwnerId, which payout treats as 100%), so this release does not depend on
          // payout-service having been deployed first: a payout that predates `owners` rejects the
          // field, this adapter swallows the failure, and the outbox would mark the revenue done.
          ...(event.owners.length > 1 ? { owners: event.owners } : {}),
          depotId: event.depotId,
          amountIdr: event.amountIdr,
          commissionBaseIdr: event.commissionBaseIdr,
          completedAt: event.completedAt,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`payout-service responded ${res.status}`);
      }
      /*
       * Read the body. It was thrown away, and that single omission is why a WARALABA depot
       * with no commission_schemes row could accrue 0% for HQ on every order with nothing
       * anywhere reporting it: payout returns `commissionPct` here and always has
       * (payout.service.ts:122), and nobody was listening.
       *
       * Parsed defensively — this whole path fails OPEN, so a body that is not the shape we
       * expect must read as "no answer", never as a commission of zero.
       */
      const body = (await res.json().catch(() => null)) as {
        commissionPct?: unknown;
        schemeSet?: unknown;
      } | null;
      return typeof body?.commissionPct === 'number'
        ? { commissionPct: body.commissionPct, schemeSet: body.schemeSet === true }
        : null;
    } catch (error) {
      this.logger.warn(
        `Franchise revenue push failed for ${event.orderNumber}: ${(error as Error).message}`,
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async orderVoided(orderId: string, reason: string): Promise<void> {
    const { payoutServiceUrl, internalServiceKey } = this.config;
    if (!payoutServiceUrl || !internalServiceKey) {
      this.logger.debug(`Franchise revenue reversal skipped (payout disabled): ${orderId}`);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FranchiseRevenueHttpAdapter.TIMEOUT_MS);
    try {
      const res = await fetch(`${payoutServiceUrl}/api/v1/payout/revenue/internal/void`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': internalServiceKey },
        body: JSON.stringify({ orderId, reason }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`payout-service responded ${res.status}`);
      }
    } catch (error) {
      this.logger.warn(
        `Franchise revenue reversal failed for ${orderId}: ${(error as Error).message}`,
      );
      // Rethrown: the FRANCHISE_REVENUE_VOID outbox row retries it; the inline caller ignores it.
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
