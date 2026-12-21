import { Injectable, Logger } from '@nestjs/common';

import { OrderConfigService } from '../../config/order-config.service';
import {
  LoyaltyCoordinationPort,
  PointsAward,
} from '../../application/ports/loyalty-coordination.port';

/**
 * Awards points on the loyalty-service when an order completes (BR-013). System-to-system
 * call authenticated by the shared INTERNAL_SERVICE_KEY (x-internal-key). The award fails
 * OPEN: any error (loyalty down, non-2xx, no key) logs and answers null, so completing an
 * order is never blocked by loyalty. Earning is idempotent on the loyalty side, so a retried
 * completion will not double-award. The reversal throws instead (VOID-1): its outbox row
 * retries it, and loyalty-service reverses once per order.
 */
@Injectable()
export class LoyaltyCoordinationHttpAdapter implements LoyaltyCoordinationPort {
  private static readonly TIMEOUT_MS = 5000;
  private readonly logger = new Logger(LoyaltyCoordinationHttpAdapter.name);

  constructor(private readonly config: OrderConfigService) {}

  async awardPoints(
    customerId: string,
    orderId: string,
    subtotal: number,
    depotId: string | null,
    _authorization: string,
  ): Promise<PointsAward | null> {
    const { internalServiceKey } = this.config;
    if (!internalServiceKey) {
      this.logger.warn(`No internal service key; skipped loyalty award for order ${orderId}`);
      return null;
    }
    const url = `${this.config.loyaltyServiceUrl}/api/v1/loyalty/earn`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LoyaltyCoordinationHttpAdapter.TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': internalServiceKey },
        body: JSON.stringify({ customerId, orderId, subtotal, depotId }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`loyalty-service responded ${res.status}`);
      }
      // loyalty owns the earn rate (per-depot), so the awarded count comes back with the
      // account rather than being recomputed here. An unparseable body is still a
      // successful award — report "unknown" (null), never a made-up number.
      const body = (await res.json()) as {
        pointsEarned?: number;
        pointsOnRecord?: number;
        tierUpgradedTo?: unknown;
      };
      if (typeof body?.pointsEarned !== 'number') return null;
      return {
        // What the ORDER has earned, which is what the customer is told: on the retry of a call whose answer
        // was lost `pointsEarned` is 0 (nothing new was credited) and `pointsOnRecord` still says how much
        // the first call did. An older loyalty-service does not send it, and then this is `pointsEarned`.
        points: typeof body.pointsOnRecord === 'number' ? body.pointsOnRecord : body.pointsEarned,
        // Anything but a non-empty string (absent on an older loyalty-service) is "no upgrade".
        tierUpgradedTo:
          typeof body.tierUpgradedTo === 'string' && body.tierUpgradedTo ? body.tierUpgradedTo : null,
      };
    } catch (error) {
      this.logger.warn(`Loyalty award skipped for order ${orderId}: ${(error as Error).message}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async reversePoints(customerId: string, orderId: string, reason: string): Promise<void> {
    const { internalServiceKey } = this.config;
    if (!internalServiceKey) {
      throw new Error(`No internal service key for loyalty reversal of order ${orderId}`);
    }
    const url = `${this.config.loyaltyServiceUrl}/api/v1/loyalty/internal/reverse-earn`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LoyaltyCoordinationHttpAdapter.TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': internalServiceKey },
        body: JSON.stringify({ customerId, orderId, reason }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`loyalty-service responded ${res.status}`);
      }
    } catch (error) {
      this.logger.warn(
        `Loyalty reversal failed for order ${orderId}: ${(error as Error).message}`,
      );
      // VOID-1: rethrown, so the LOYALTY_REVERSE outbox row retries it; the inline caller ignores it.
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
