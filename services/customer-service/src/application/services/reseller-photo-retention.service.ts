import { Inject, Injectable, Logger } from '@nestjs/common';

import { ResellerRepository } from '../ports/reseller.repository';
import { StoragePort, resellerPhotoKey } from '../ports/storage.port';
import { CUSTOMER_TOKENS } from '../tokens';

/**
 * F-018: the registration photo of an agen who was stopped. It is often a KTP, it proves who may buy at the
 * agen price, and that question ends when the agen does. Driven by admin-service's purge engine (dataset
 * `reseller_photos`); the window is the policy's, not this service's.
 */
@Injectable()
export class ResellerPhotoRetentionService {
  private readonly logger = new Logger(ResellerPhotoRetentionService.name);

  constructor(
    @Inject(CUSTOMER_TOKENS.ResellerRepository) private readonly resellers: ResellerRepository,
    @Inject(CUSTOMER_TOKENS.Storage) private readonly storage: StoragePort,
  ) {}

  /**
   * The object first, then the pointer: the row is the only record of which object to delete. Raises when
   * one could not be removed, so the sweep reports a failure instead of a smaller number.
   */
  async purgeStoppedBefore(cutoff: Date): Promise<{ purged: number }> {
    let purged = 0;
    let failed = 0;
    for (const row of await this.resellers.findStoppedWithPhoto(cutoff)) {
      try {
        const key = resellerPhotoKey(row.photoUrl);
        if (key) await this.storage.remove(key);
        await this.resellers.clearPhoto(row.customerId, row.photoUrl);
        purged += 1;
      } catch (error) {
        failed += 1;
        this.logger.error(`Agen photo of ${row.customerId} not purged: ${(error as Error).message}`);
      }
    }
    if (failed > 0) throw new Error(`${failed} agen photo(s) could not be purged (${purged} were)`);
    return { purged };
  }
}
