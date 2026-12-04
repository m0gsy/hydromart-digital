import { Inject, Injectable, Logger } from '@nestjs/common';
import { assertFresh, isDecisionOnlyPatch, recordAuditEvent } from '@hydromart/platform';

import { PricingAdjustType, PricingRuleRecord, resolveRule } from '../../domain/pricing-rule';
import {
  DepotNotFoundError,
  InvalidPricingWindowError,
  PricingRuleNotFoundError,
} from '../../domain/errors';
import { PricingRuleRepository, UpdatePricingRuleData } from '../ports/pricing-rule.repository';
import { InventoryItemType } from '../../domain/inventory';
import { InventoryRepository } from '../ports/inventory.repository';
import { WholesaleTierRepository } from '../ports/wholesale-tier.repository';
import { pickTierPrice } from '../../domain/wholesale-tier';
import { DepotRepository } from '../ports/depot.repository';
import { DepotConfigService } from '../../config/depot-config.service';
import { DEPOT_TOKENS } from '../tokens';

export interface CreateRuleInput {
  productId: string | null;
  adjustType: PricingAdjustType;
  value: number;
  daysOfWeek: number[];
  startMinute: number | null;
  endMinute: number | null;
  validFrom: Date | null;
  validUntil: Date | null;
  priority: number;
  active: boolean;
}

export interface ResolvedProductPrice {
  productId: string;
  sellPrice?: number;
  adjustType?: PricingAdjustType;
  value?: number;
  /**
   * Wholesale band price for the quantity the caller asked about (design 16b). Present
   * only when a tier matches; it is an absolute unit price, so a caller that honours it
   * must ignore `sellPrice` and the rule adjustment for that line.
   */
  tierPrice?: number;
}

/** The fields of a rule worth reading in the trail; `value` is always a plain number. */
function ruleSnapshot(r: PricingRuleRecord): Record<string, unknown> {
  return {
    depotId: r.depotId,
    productId: r.productId,
    adjustType: r.adjustType,
    value: Number(r.value),
    daysOfWeek: r.daysOfWeek,
    startMinute: r.startMinute,
    endMinute: r.endMinute,
    validFrom: r.validFrom,
    validUntil: r.validUntil,
    priority: r.priority,
    active: r.active,
  };
}

@Injectable()
export class PricingService {
  private readonly logger = new Logger(PricingService.name);

  constructor(
    @Inject(DEPOT_TOKENS.PricingRuleRepository) private readonly rules: PricingRuleRepository,
    @Inject(DEPOT_TOKENS.InventoryRepository) private readonly inventory: InventoryRepository,
    @Inject(DEPOT_TOKENS.DepotRepository) private readonly depots: DepotRepository,
    @Inject(DEPOT_TOKENS.WholesaleTierRepository)
    private readonly tiers: WholesaleTierRepository,
    private readonly config: DepotConfigService,
  ) {}

  private validateWindow(input: {
    startMinute: number | null;
    endMinute: number | null;
    validFrom: Date | null;
    validUntil: Date | null;
  }): void {
    if (
      input.startMinute !== null &&
      input.endMinute !== null &&
      input.endMinute <= input.startMinute
    ) {
      throw new InvalidPricingWindowError('End time must be after start time.');
    }
    if (input.validFrom && input.validUntil && input.validUntil < input.validFrom) {
      throw new InvalidPricingWindowError('Valid-until must not precede valid-from.');
    }
  }

  /**
   * Who changed a dynamic price rule, when, and what it was before: the rule decides what a
   * customer is charged, and depot-service has no trail of its own. Fail-open (see
   * recordAuditEvent): the change has already been written when this runs.
   */
  private async audit(
    action: string,
    rule: PricingRuleRecord,
    actorId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    // Awaited ON PURPOSE, like the price-override audit (H-29): recordAuditEvent never throws and
    // is bounded at 5 s by its own timeout; the write above is already committed; the clients retry
    // a POST only after a 429, never on latency, so a slow auth-service cannot cause a duplicate create.
    await recordAuditEvent(
      {
        // ?? '': a caller that never configured the trail (and its tests) records nothing.
        authServiceUrl: this.config.authServiceUrl ?? '',
        internalServiceKey: this.config.internalServiceKey ?? '',
      },
      {
        action,
        actorId: actorId || null,
        target: await this.targetOf(rule),
        metadata: { ...metadata, depotId: rule.depotId, ruleId: rule.id },
      },
      this.logger,
    );
  }

  /** `<depot name> · <product name>` like the H-29 audit; each part falls back to its id alone. */
  private async targetOf(rule: PricingRuleRecord): Promise<string> {
    const depotName = await this.nameOrId(
      rule.depotId,
      async () => (await this.depots.findById(rule.depotId, false))?.name,
    );
    const productId = rule.productId;
    const productName =
      productId === null
        ? 'Semua produk'
        : await this.nameOrId(
            productId,
            async () => (await this.inventory.findLine(rule.depotId, InventoryItemType.PRODUK, productId))?.label,
          );
    return `${depotName} · ${productName}`;
  }

  // The rule write is already committed: a failed lookup must never turn it into a 500.
  private async nameOrId(id: string, lookup: () => Promise<string | undefined>): Promise<string> {
    try {
      return (await lookup()) || id;
    } catch (err) {
      this.logger.warn(`audit name lookup failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
      return id;
    }
  }

  async create(depotId: string, input: CreateRuleInput, actorId: string): Promise<PricingRuleRecord> {
    if (!(await this.depots.exists(depotId))) {
      throw new DepotNotFoundError();
    }
    this.validateWindow(input);
    const created = await this.rules.create({ depotId, ...input });
    await this.audit('depot.pricing_rule.created', created, actorId, ruleSnapshot(created));
    return created;
  }

  async list(depotId: string): Promise<PricingRuleRecord[]> {
    return this.rules.listForDepot(depotId);
  }

  /** Load one rule (for by-id depot-scope assertion in the controller). */
  async get(id: string): Promise<PricingRuleRecord> {
    const found = await this.rules.findById(id);
    if (!found) throw new PricingRuleNotFoundError();
    return found;
  }

  /**
   * CA-2-53: refused when the caller's copy is older than the stored rule. Two people on
   * the pricing screen at once used to produce whichever of them saved last — on the row
   * that decides what a customer is charged.
   */
  async update(
    id: string,
    patch: UpdatePricingRuleData,
    actorId: string,
    seenUpdatedAt?: string,
  ): Promise<PricingRuleRecord> {
    const existing = await this.rules.findById(id);
    if (!existing) {
      throw new PricingRuleNotFoundError();
    }
    if (!isDecisionOnlyPatch(patch)) assertFresh(existing.updatedAt, seenUpdatedAt);
    this.validateWindow({
      startMinute: patch.startMinute ?? existing.startMinute,
      endMinute: patch.endMinute ?? existing.endMinute,
      validFrom: patch.validFrom ?? existing.validFrom,
      validUntil: patch.validUntil ?? existing.validUntil,
    });
    const before = ruleSnapshot(existing);
    const updated = await this.rules.update(id, patch);
    await this.audit('depot.pricing_rule.updated', updated, actorId, {
      before,
      after: ruleSnapshot(updated),
    });
    return updated;
  }

  async remove(id: string, actorId: string): Promise<void> {
    const existing = await this.rules.findById(id);
    if (!existing) {
      throw new PricingRuleNotFoundError();
    }
    await this.rules.delete(id);
    await this.audit('depot.pricing_rule.deleted', existing, actorId, ruleSnapshot(existing));
  }

  /**
   * Per-product resolved pricing for checkout: the static sellPrice override (if any)
   * plus the single winning active rule (if any). A product with neither is omitted;
   * order-service then falls back to the catalog base price.
   */
  /**
   * `quantities` is positional against `productIds`; a quantity of 0/absent means the
   * caller only wants the unit price and no wholesale band is considered.
   */
  async resolvePrices(
    depotId: string,
    productIds: string[],
    now: Date = new Date(),
    quantities: number[] = [],
  ): Promise<ResolvedProductPrice[]> {
    if (productIds.length === 0) return [];
    const wantsTiers = quantities.some((q) => q > 0);
    const [overrides, activeRules, tiers] = await Promise.all([
      this.inventory.findPrices(depotId, productIds),
      this.rules.listActiveForDepot(depotId),
      wantsTiers ? this.tiers.listForDepot(depotId) : Promise.resolve([]),
    ]);
    const overrideByProduct = new Map(overrides.map((o) => [o.productId, o.sellPrice]));
    const tz = this.config.pricingTimeZone;

    const out: ResolvedProductPrice[] = [];
    productIds.forEach((productId, i) => {
      const sellPrice = overrideByProduct.get(productId);
      const rule = resolveRule(activeRules, productId, now, tz);
      const qty = quantities[i] ?? 0;
      const tierPrice = qty > 0 ? pickTierPrice(tiers, productId, qty) : undefined;
      if (sellPrice === undefined && !rule && tierPrice === undefined) return;
      out.push({
        productId,
        ...(sellPrice !== undefined ? { sellPrice } : {}),
        ...(rule ? { adjustType: rule.adjustType, value: rule.value } : {}),
        ...(tierPrice !== undefined ? { tierPrice } : {}),
      });
    });
    return out;
  }
}
