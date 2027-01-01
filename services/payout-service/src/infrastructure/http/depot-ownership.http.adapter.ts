import { Injectable, ServiceUnavailableException } from '@nestjs/common';

import { DepotOwnershipPort } from '../../application/ports/depot-ownership.port';
import { PayoutConfigService } from '../../config/payout-config.service';

const unsure = () =>
  new ServiceUnavailableException('Kepemilikan depot belum bisa dipastikan; coba lagi nanti.');

/**
 * Reads a depot's ownership and its assistant supervisor from depot-service's internal routes,
 * signed as this service.
 *
 * Every doubt is a 503, never "company depot": see the port.
 */
@Injectable()
export class DepotOwnershipHttpAdapter implements DepotOwnershipPort {
  private static readonly TIMEOUT_MS = 5000;

  constructor(private readonly config: PayoutConfigService) {}

  async franchiseOwnersOf(depotId: string): Promise<readonly string[] | null> {
    const { depotServiceUrl, internalServiceKey } = this.config;
    if (!depotServiceUrl || !internalServiceKey) throw unsure();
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
      throw unsure();
    }
    if (body?.ownershipType === 'HKP') return null;
    if (body?.ownershipType !== 'WARALABA') throw unsure();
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

  async assistantOf(depotId: string): Promise<string | null> {
    const { depotServiceUrl, internalServiceKey } = this.config;
    if (!depotServiceUrl || !internalServiceKey) throw unsure();
    let body: { assistantSupervisorId?: unknown } | null;
    try {
      const res = await fetch(
        `${depotServiceUrl}/api/v1/depots/internal/${encodeURIComponent(depotId)}/assistant`,
        {
          method: 'GET',
          headers: { 'x-internal-key': internalServiceKey },
          signal: AbortSignal.timeout(DepotOwnershipHttpAdapter.TIMEOUT_MS),
        },
      );
      if (!res.ok) throw new Error(`depot-service responded ${res.status}`);
      body = (await res.json()) as typeof body;
    } catch {
      throw unsure();
    }
    if (body?.assistantSupervisorId === null) return null;
    if (typeof body?.assistantSupervisorId === 'string') return body.assistantSupervisorId;
    throw unsure();
  }
}
