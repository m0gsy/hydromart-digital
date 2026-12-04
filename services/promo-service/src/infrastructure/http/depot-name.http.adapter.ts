import { Injectable } from '@nestjs/common';

import { DepotNamePort } from '../../application/ports/depot-name.port';
import { PromoConfigService } from '../../config/promo-config.service';

/**
 * depot-service's internal "active" route (guarded by the internal key; answers inactive depots too).
 * Only feeds a label, so every failure is null: it never throws.
 */
@Injectable()
export class DepotNameHttpAdapter implements DepotNamePort {
  constructor(private readonly config: PromoConfigService) {}

  async nameOf(depotId: string): Promise<string | null> {
    const base = this.config.depotServiceUrl;
    const key = this.config.internalServiceKey;
    if (!base || !key) return null;
    try {
      const res = await fetch(
        `${base}/api/v1/depots/internal/${encodeURIComponent(depotId)}/active`,
        {
          headers: { accept: 'application/json', 'x-internal-key': key },
          signal: AbortSignal.timeout(3_000),
        },
      );
      if (!res.ok) return null;
      const body = (await res.json()) as { name?: unknown } | null;
      return typeof body?.name === 'string' && body.name ? body.name : null;
    } catch {
      return null;
    }
  }
}
