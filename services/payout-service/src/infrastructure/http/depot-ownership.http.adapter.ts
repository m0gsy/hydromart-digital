import { Injectable, ServiceUnavailableException } from '@nestjs/common';

import { DepotOwnershipPort } from '../../application/ports/depot-ownership.port';
import { PayoutConfigService } from '../../config/payout-config.service';

/**
 * Reads a depot's ownership from depot-service's internal route (the one order-service asks
 * before crediting a franchise owner), signed as this service.
 *
 * Every doubt is a 503, never "company depot": see the port.
 */
@Injectable()
export class DepotOwnershipHttpAdapter implements DepotOwnershipPort {
  private static readonly TIMEOUT_MS = 5000;

  constructor(private readonly config: PayoutConfigService) {}

  async franchiseOwnersOf(depotId: string): Promise<readonly string[] | null> {
    const { depotServiceUrl, internalServiceKey } = this.config;
    if (!depotServiceUrl || !internalServiceKey) {
      throw new ServiceUnavailableException('Kepemilikan depot belum bisa dipastikan; coba lagi nanti.');
    }
    let body: { ownerId?: unknown; owners?: unknown; ownershipType?: unknown } | null;
    try {
      const res = await fetch(
        `${depotServiceUrl}/api/v1/depots/internal/${encodeURIComponent(depotId)}/owner`,
        {
          method: 'GET',
          headers: { 'x-internal-key': internalServiceKey },
          signal: AbortSignal.timeout(DepotOwnershipHttpAdapter.TIMEOUT_MS),
        },
      );
      if (!res.ok) throw new Error(`depot-service responded ${res.status}`);
      body = (await res.json()) as typeof body;
    } catch {
      throw new ServiceUnavailableException('Kepemilikan depot belum bisa dipastikan; coba lagi nanti.');
    }
    if (body?.ownershipType === 'HKP') return null;
    if (body?.ownershipType !== 'WARALABA') {
      throw new ServiceUnavailableException('Kepemilikan depot belum bisa dipastikan; coba lagi nanti.');
    }
    const owners = Array.isArray(body.owners) ? body.owners : [];
    const ids = owners.flatMap((o) =>
      typeof (o as { ownerId?: unknown } | null)?.ownerId === 'string'
        ? [(o as { ownerId: string }).ownerId]
        : [],
    );
    // The primary owner, for a depot recorded before it could have several.
    if (typeof body.ownerId === 'string') ids.push(body.ownerId);
    return [...new Set(ids)];
  }
}
