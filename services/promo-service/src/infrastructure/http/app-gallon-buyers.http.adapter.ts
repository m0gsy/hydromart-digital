import { Injectable } from '@nestjs/common';

import {
  AppGallonBuyersPort,
  AppGallonBuyersQuery,
  AppGallonBuyersResult,
} from '../../application/ports/app-gallon-buyers.port';
import { PromoConfigService } from '../../config/promo-config.service';

@Injectable()
export class AppGallonBuyersHttpAdapter implements AppGallonBuyersPort {
  private static readonly TIMEOUT_MS = 15000;

  constructor(private readonly config: PromoConfigService) {}

  /** Unlike the fail-open adapters, this THROWS: a sweep that cannot ask must report FAILED, not "0 granted". */
  async find(query: AppGallonBuyersQuery): Promise<AppGallonBuyersResult> {
    const { internalServiceKey, orderServiceUrl } = this.config;
    if (!internalServiceKey || !orderServiceUrl) {
      throw new Error('order-service is not configured for the milestone sweep');
    }
    const params = new URLSearchParams({
      since: query.since.toISOString(),
      until: query.until.toISOString(),
      minGallons: String(query.minGallons),
    });
    if (query.depotId) params.set('depotId', query.depotId);
    const response = await fetch(
      `${orderServiceUrl}/api/v1/orders/internal/app-gallon-buyers?${params.toString()}`,
      {
        method: 'GET',
        headers: { 'x-internal-key': internalServiceKey },
        signal: AbortSignal.timeout(AppGallonBuyersHttpAdapter.TIMEOUT_MS),
      },
    );
    if (!response.ok) throw new Error(`order-service responded ${response.status}`);
    const body = (await response.json()) as { customerIds?: unknown; truncated?: unknown };
    const ids = body.customerIds;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string') || typeof body.truncated !== 'boolean') {
      throw new Error('order-service returned a malformed buyers list');
    }
    // `truncated` is the caller's to act on: VoucherService grants the ids, then fails the sweep.
    return { customerIds: ids as string[], truncated: body.truncated };
  }
}
