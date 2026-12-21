import { Inject, Injectable } from '@nestjs/common';
import { assertFresh, parkAuditBeforeOf, parkAuditBeforeRow } from '@hydromart/platform';

import { WholesaleTier } from '../../domain/wholesale-tier';
import { DepotNotFoundError, WholesaleTierNotFoundError } from '../../domain/errors';
import { DepotRepository } from '../ports/depot.repository';
import {
  UpdateWholesaleTierData,
  WholesaleTierRepository,
} from '../ports/wholesale-tier.repository';
import { DEPOT_TOKENS } from '../tokens';

export interface CreateWholesaleTierInput {
  depotId: string;
  productId?: string | null;
  label: string;
  minQty: number;
  maxQty?: number | null;
  priceIdr: number;
}

/** Depot wholesale pricing tiers (design 16b): quantity-band pricing for bulk buyers. */
@Injectable()
export class WholesaleTierService {
  constructor(
    @Inject(DEPOT_TOKENS.WholesaleTierRepository)
    private readonly tiers: WholesaleTierRepository,
    @Inject(DEPOT_TOKENS.DepotRepository) private readonly depots: DepotRepository,
  ) {}

  private async requireDepot(depotId: string): Promise<void> {
    if (!(await this.depots.exists(depotId))) {
      throw new DepotNotFoundError();
    }
  }

  private async require(id: string): Promise<WholesaleTier> {
    const found = await this.tiers.findById(id);
    if (!found) throw new WholesaleTierNotFoundError();
    return found;
  }

  async create(input: CreateWholesaleTierInput): Promise<WholesaleTier> {
    await this.requireDepot(input.depotId);
    return this.tiers.create({
      depotId: input.depotId,
      productId: input.productId ?? null,
      label: input.label,
      minQty: input.minQty,
      maxQty: input.maxQty ?? null,
      priceIdr: input.priceIdr,
    });
  }

  async list(depotId: string): Promise<WholesaleTier[]> {
    await this.requireDepot(depotId);
    return this.tiers.listForDepot(depotId);
  }

  /** Load one tier (for by-id depot-scope assertion in the controller). */
  get(id: string): Promise<WholesaleTier> {
    return this.require(id);
  }

  /** CA-2-53: refused when the caller's copy is older than the stored tier. */
  async update(
    id: string,
    patch: UpdateWholesaleTierData,
    seenUpdatedAt?: string,
  ): Promise<WholesaleTier> {
    const current = await this.require(id);
    assertFresh(current.updatedAt, seenUpdatedAt);
    // What this replaces, for the audit trail: a wholesale price is money.
    parkAuditBeforeOf(current, patch);
    return this.tiers.update(id, patch);
  }

  async remove(id: string): Promise<void> {
    // What the delete takes away, for the audit trail.
    parkAuditBeforeRow(await this.require(id));
    await this.tiers.delete(id);
  }
}
