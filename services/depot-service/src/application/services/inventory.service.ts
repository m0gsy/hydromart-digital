import { ForbiddenException, Inject, Injectable, Logger, Optional } from '@nestjs/common';

import { can } from '@hydromart/access';

import {
  AuthenticatedUser,
  ImportSummary,
  assertDepotAccess,
  ownerCan,
  runImport,
  parkAuditBeforeOf,
} from '@hydromart/platform';

import {
  InventoryItemType,
  MAX_STOCK_UNITS,
  OwnershipType,
  ReservationStatus,
  StockMovementType,
  available,
  isLowStock,
  isProductLine,
  stockLowEvent,
} from '../../domain/inventory';
import {
  CatalogProductNotFoundError,
  DepotNotFoundError,
  DuplicateInventoryLineError,
  InsufficientStockError,
  InventoryItemNotFoundError,
  InventoryQuantityOutOfRangeError,
  InventoryLineHasSalesError,
  InventoryLineNotEmptyError,
  NegativeStockError,
  ProductLineRequiresProductError,
} from '../../domain/errors';
import {
  DepotMovementFilter,
  DepotProductPrice,
  DepotStockMovementRecord,
  InventoryItemRecord,
  InventoryListFilter,
  InventoryRepository,
  ReservationRecord,
  StockMovementRecord,
} from '../ports/inventory.repository';
import { buildPage, Page } from '../pagination';
import { DepotRepository } from '../ports/depot.repository';
import { EventRelayService } from './event-relay.service';
import { LowStockAlertPort } from '../ports/low-stock-alert.port';
import { ProductCatalogPort } from '../ports/product-catalog.port';
import { UntrackedSaleAlertPort } from '../ports/untracked-sale-alert.port';
import { OrderNumbersPort } from '../ports/order-numbers.port';
import { DEPOT_TOKENS } from '../tokens';
import { Approval, ApprovalType, needsApproval } from '../../domain/approval';
import { ApprovalService } from './approval.service';
import { DepotConfigService } from '../../config/depot-config.service';
import { OPNAME_REVERSAL_REASON } from '../../domain/stock-reasons';

/** An order or depot id inside a ledger reason. */
const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** The English words the stored reasons carry (kept: see readableReasons). */
const OLD_REASON = /^(Opening balance$|Void order |Order )/;

export interface CreateLineInput {
  itemType: InventoryItemType;
  productId?: string | null;
  /** Alternative to productId on import rows: the catalog SKU, resolved to an id. */
  sku?: string | null;
  label: string;
  unit: string;
  quantity: number;
  minimumStock: number;
  /** Per-depot price override for PRODUK lines (IDR); null/omitted = catalog base price. */
  sellPrice?: number | null;
}

export interface ItemView extends InventoryItemRecord {
  lowStock: boolean;
  /** Sellable stock = quantity - reserved. */
  available: number;
}

export interface WastageItem {
  label: string;
  /** Total units lost (absolute sum of negative ADJUSTMENT deltas). */
  qty: number;
  /** qty × sellPrice; omitted for raw lines with no price. */
  lossIdr?: number;
}

export interface WastageSummary {
  depotId: string;
  from: string | null;
  to: string | null;
  /** Sum of every priced item's lossIdr; omitted when no wasted line has a price. */
  totalLossIdr?: number;
  byItem: WastageItem[];
}

export interface ReserveResult {
  orderId: string;
  depotId: string;
  reserved: string[];
  skipped: string[];
}

export interface RestockResult {
  orderId: string;
  depotId: string;
  /** Products whose sale was booked: the stock is back on the shelf (or already was). */
  restocked: string[];
  /** Products whose sale was never booked: the checkout hold was released instead (INV-1). */
  released: string[];
  /** Products with no stock line here, or nothing left to undo. */
  skipped: string[];
}

/**
 * Per-depot inventory (PRD FR-067..074). Raw stock types (Air/Galon/Tutup/Segel) are
 * one line per depot; PRODUK lines are one per product. All quantity changes are recorded
 * in the append-only movement ledger (FR-072 adjustment, FR-073 opname, RECEIPT for opening).
 */
@Injectable()
export class InventoryService {
  constructor(
    @Inject(DEPOT_TOKENS.InventoryRepository) private readonly inventory: InventoryRepository,
    @Inject(DEPOT_TOKENS.DepotRepository) private readonly depots: DepotRepository,
    @Inject(DEPOT_TOKENS.LowStockAlert) private readonly lowStockAlert: LowStockAlertPort,
    @Inject(DEPOT_TOKENS.UntrackedSaleAlert)
    private readonly untrackedSaleAlert: UntrackedSaleAlertPort,
    @Inject(DEPOT_TOKENS.ProductCatalog) private readonly catalog: ProductCatalogPort,
    private readonly approvals: ApprovalService,
    private readonly config: DepotConfigService,
    @Optional() private readonly events?: EventRelayService,
    // Optional: without it a reservation or a ledger line says "(nomor tidak terbaca)".
    @Optional() @Inject(DEPOT_TOKENS.OrderNumbers) private readonly orderNumbers?: OrderNumbersPort,
  ) {
    // DEP-05: a rejected opname variance puts the shelf count back (see reverseOpnameVariance).
    this.approvals.registerReversal(ApprovalType.OPNAME_VARIANCE, (approval, decidedBy) =>
      this.reverseOpnameVariance(approval, decidedBy),
    );
  }

  private readonly logger = new Logger(InventoryService.name);

  /**
   * DEP-05: HQ rejected a variance the opname had ALREADY applied. Undo it as a movement of the
   * opposite sign (so the ledger shows both), not by overwriting the count: sales since the
   * opname must survive. Only a variance that carries the line it belongs to can be reversed;
   * those raised before this change do not, and are left alone rather than guessed at.
   */
  private async reverseOpnameVariance(approval: Approval, decidedBy: string): Promise<void> {
    const payload = (approval.payload ?? {}) as { itemId?: unknown; variance?: unknown };
    if (typeof payload.itemId !== 'string' || typeof payload.variance !== 'number') return;
    if (payload.variance === 0) return;
    await this.adjust(
      payload.itemId,
      -payload.variance,
      `${OPNAME_REVERSAL_REASON}: selisih ${payload.variance} dibalik`,
      decidedBy,
    );
  }

  private toView(item: InventoryItemRecord): ItemView {
    const sellable = available(item.quantity, item.reserved);
    return {
      ...item,
      // Low stock is judged on SELLABLE stock (available), not physical quantity:
      // units held by active reservations can't fulfil a new order (FR-074).
      lowStock: isLowStock(sellable, item.minimumStock),
      available: sellable,
    };
  }

  /**
   * Fires a low-stock alert only when a change *crosses* the line into low stock
   * (edge trigger) — not on every subsequent drop while already low, so a low
   * product does not spam the ops number. Measured on AVAILABLE (sellable) stock,
   * so a reservation that exhausts sellable stock alerts even while physical
   * quantity is still on hand; a consume that merely converts a hold into a sale
   * leaves available unchanged and does not re-alert.
   */
  private async alertIfNewlyLow(
    line: InventoryItemRecord,
    availableBefore: number,
    availableAfter: number,
    authorization: string,
  ): Promise<void> {
    if (
      !isLowStock(availableAfter, line.minimumStock) ||
      isLowStock(availableBefore, line.minimumStock)
    ) {
      return;
    }
    // HD-17B: the AI web hears of it too (recorded here, sent by the sweep). After the movement has committed: the edge detection
    // needs the written quantity, and a crash in between costs one missed event, not the stock.
    await this.events?.emit(stockLowEvent(line, availableAfter, new Date()));
    const depot = await this.depots.findById(line.depotId, false);
    await this.lowStockAlert.emit(
      {
        depotId: line.depotId,
        depotName: depot?.name ?? 'Depot (nama tidak terbaca)',
        label: line.label,
        quantity: availableAfter,
        minimum: line.minimumStock,
      },
      authorization,
    );
  }

  /**
   * Bulk-create stock lines from the CSV wizard. Per-row, not transactional (see
   * runImport): a line that already exists comes back `skipped`, so re-uploading a
   * corrected file only adds what is missing.
   */
  async importLines(
    depotId: string,
    rows: readonly CreateLineInput[],
    actorId: string,
    user?: AuthenticatedUser,
  ): Promise<ImportSummary> {
    return runImport(
      rows,
      async (row) => ({
        status: 'created',
        id: (await this.createLine(depotId, row, actorId, user)).id,
      }),
      (err) => err instanceof DuplicateInventoryLineError,
    );
  }

  /**
   * DEP-25 (owner decision 2026-11-09): an HQ-owned (HKP) depot's price changes go through the
   * HQ proposal queue, exactly like its pricing rules. Waralaba depots price independently by
   * design, and a franchise owner sets the price of any depot they own (owner, 2026-12-29). A call
   * with no user is an internal one and is not asked.
   */
  private async assertDirectPrice(
    depotId: string,
    user: AuthenticatedUser | undefined,
    refusal: string,
  ): Promise<void> {
    if (!user || can('priceOverrideDecide', user.role) || ownerCan(user, 'ownerPrice', depotId)) return;
    const depot = await this.depots.findById(depotId, false);
    if (depot?.ownershipType === OwnershipType.HKP) {
      throw new ForbiddenException(refusal);
    }
  }

  async createLine(
    depotId: string,
    input: CreateLineInput,
    actorId: string,
    user?: AuthenticatedUser,
  ): Promise<ItemView> {
    if (
      !Number.isInteger(input.quantity) ||
      input.quantity < 0 ||
      input.quantity > MAX_STOCK_UNITS ||
      !Number.isInteger(input.minimumStock) ||
      input.minimumStock < 0 ||
      input.minimumStock > MAX_STOCK_UNITS
    ) {
      throw new InventoryQuantityOutOfRangeError();
    }
    if (!(await this.depots.exists(depotId))) {
      throw new DepotNotFoundError();
    }
    // Opening a line WITH a price is a direct price change too. Only updateMeta used to ask, so
    // a new line (form or CSV import) was the way round DEP-25: on 27 Nov 2026 one opened at an
    // HKP depot undercut the catalog price at checkout. Same rule, same refusal, before any write.
    if (input.sellPrice != null) {
      await this.assertDirectPrice(
        depotId,
        user,
        'Harga jual depot milik HQ diajukan lewat usulan harga ke HQ, bukan langsung. Simpan baris tanpa harga jual; harga katalog berlaku sampai usulan disetujui.',
      );
    }
    let productId = input.productId ?? null;
    let { label, unit } = input;

    // An import file may name the product by SKU — the code printed on the shelf — instead
    // of a UUID. Resolved first, before the PRODUK-needs-a-product check below, because a
    // SKU-only row legitimately arrives with no id at all.
    if (productId === null && input.sku && isProductLine(input.itemType)) {
      const bySku = await this.catalog.findBySku(input.sku, depotId);
      if (bySku.status !== 'found') {
        // Including 'unavailable': with only a SKU there is nothing to fall back to, and
        // importing the row without an id would create a line no order could ever match.
        throw new CatalogProductNotFoundError();
      }
      productId = bySku.product.id;
      label = bySku.product.name;
      unit = bySku.product.unit;
    }

    // PRODUK lines must reference a product; raw stock lines must not.
    if (isProductLine(input.itemType) !== (productId !== null)) {
      throw new ProductLineRequiresProductError();
    }
    if (await this.inventory.findLine(depotId, input.itemType, productId)) {
      throw new DuplicateInventoryLineError();
    }

    // A PRODUK line is named by the catalog, not by whoever typed the CSV. Two bugs die
    // here: a line pointing at a product that does not exist (the id was hand-typed, or
    // the product was deactivated), and a label that never matched the catalog in the
    // first place. If the catalog is unreachable we take the typed label — depot work
    // does not stop because product-service is down.
    if (productId !== null && productId === (input.productId ?? null)) {
      const lookup = await this.catalog.find(productId, depotId);
      if (lookup.status === 'missing') {
        throw new CatalogProductNotFoundError();
      }
      if (lookup.status === 'found') {
        label = lookup.product.name;
        unit = lookup.product.unit;
      }
    }

    const item = await this.inventory.create({
      depotId,
      itemType: input.itemType,
      productId,
      label,
      unit,
      quantity: 0,
      minimumStock: input.minimumStock,
      sellPrice: input.sellPrice ?? null,
    });

    if (input.quantity > 0) {
      const updated = await this.inventory.applyMovement(item.id, {
        itemId: item.id,
        type: StockMovementType.RECEIPT,
        delta: input.quantity,
        quantityBefore: 0,
        quantityAfter: input.quantity,
        reason: 'Opening balance',
        actorId,
      });
      return this.toView(updated);
    }
    return this.toView(item);
  }

  /**
   * Applies a catalog edit to every depot line for that product. Pushed by
   * product-service rather than polled: a line copies the product's name when it is
   * opened, so without this a rename left every depot reading a name the catalog had
   * already stopped using.
   *
   * Deactivation hides the lines instead of deleting them — the movement ledger is the
   * depot's record of what it once sold, and an order already in flight still settles
   * against the line, which internal lookups can still see.
   *
   * A product no depot stocks is a no-op returning zeros, not an error: product-service
   * pushes every change and cannot know which ones matter here.
   */
  async applyProductChange(change: {
    productId: string;
    name: string;
    unit: string;
    active: boolean;
  }): Promise<{ renamed: number; hidden: number }> {
    const renamed = await this.inventory.renameByProductId(
      change.productId,
      change.name,
      change.unit,
    );
    const hidden = await this.inventory.setHiddenByProductId(change.productId, !change.active);
    return { renamed, hidden };
  }

  /**
   * Removes a stock line created by mistake. Deliberately narrow: a line that still holds
   * stock has to be counted to zero first (deleting it would make the discrepancy vanish
   * instead of explaining it), and a line that ever sold anything is never deletable —
   * its movements are the depot's sales record. Deactivating the product hides those.
   */
  async deleteLine(itemId: string, user?: AuthenticatedUser): Promise<void> {
    const line = await this.require(itemId, user);
    if (line.quantity !== 0 || line.reserved !== 0) {
      throw new InventoryLineNotEmptyError();
    }
    // Asking whether ANY sale exists, rather than loading every movement the line ever had
    // to look for one (audit S-24) — on an old line that is the table's largest partition.
    if (await this.inventory.countMovements(itemId, StockMovementType.SALE)) {
      throw new InventoryLineHasSalesError();
    }
    await this.inventory.deleteLine(itemId);
  }

  /**
   * Who is holding this line's reserved units — the orders behind the "dipesan" column, by the
   * number staff call them, not by id.
   */
  async listReservations(
    itemId: string,
    user?: AuthenticatedUser,
  ): Promise<(ReservationRecord & { orderNumber: string | null })[]> {
    await this.require(itemId, user);
    const holds = await this.inventory.listReservations(itemId);
    const numbers = await this.numbersOf(holds.map((h) => h.orderId));
    return holds.map((h) => ({ ...h, orderNumber: numbers.get(h.orderId) ?? null }));
  }

  private async numbersOf(orderIds: readonly string[]): Promise<Map<string, string>> {
    if (!this.orderNumbers || orderIds.length === 0) return new Map();
    return this.orderNumbers.numbersOf(orderIds);
  }

  /**
   * A ledger line's reason as a person reads it. The stored text names orders and depots by id
   * ("Order <id>", "Transfer TRF-1 → depot <id>") and is partly English; each id reads back as
   * the order number or the depot name, an id that cannot be read says so in words, and the
   * English words read in Indonesian.
   *
   * Only the reading changes: the stored text stays as it is, because a void's put-back is found
   * again by its exact reason (`writeMovementOnce`), and a retry must still recognise one written
   * before this change.
   */
  private async readableReasons<T extends StockMovementRecord>(rows: T[]): Promise<T[]> {
    const ids = new Set<string>();
    for (const r of rows) for (const id of r.reason?.match(UUID_IN_TEXT) ?? []) ids.add(id);
    if (ids.size === 0 && !rows.some((r) => r.reason && OLD_REASON.test(r.reason))) return rows;
    const [numbers, depots] = await Promise.all([
      this.numbersOf([...ids]),
      ids.size > 0 ? this.depots.findManyByIds([...ids], false) : Promise.resolve([]),
    ]);
    const depotNames = new Map(depots.map((d) => [d.id, d.name]));
    return rows.map((r) => {
      if (!r.reason) return r;
      const words = r.reason
        .replace(/^Opening balance$/, 'Saldo awal')
        .replace(/^Void order /, 'Pesanan dibatalkan ')
        .replace(/^Order /, 'Pesanan ');
      const reason = words.replace(
        UUID_IN_TEXT,
        (id) => numbers.get(id) ?? depotNames.get(id) ?? '(nomor tidak terbaca)',
      );
      return reason === r.reason ? r : { ...r, reason };
    });
  }

  async listForDepot(depotId: string, filter: InventoryListFilter): Promise<ItemView[]> {
    if (!(await this.depots.exists(depotId))) {
      throw new DepotNotFoundError();
    }
    const items = await this.inventory.listForDepot(depotId, filter);
    return items.map((i) => this.toView(i));
  }

  /** Low-stock lines (FR-074), optionally scoped to one depot. */
  async listLowStock(depotIds?: string | readonly string[]): Promise<ItemView[]> {
    const items = await this.inventory.listLowStock(depotIds);
    return items.map((i) => this.toView(i));
  }

  async get(itemId: string, user?: AuthenticatedUser): Promise<ItemView> {
    return this.toView(await this.require(itemId, user));
  }

  async updateMeta(
    itemId: string,
    patch: { label?: string; unit?: string; minimumStock?: number; sellPrice?: number | null },
    user?: AuthenticatedUser,
  ): Promise<ItemView> {
    const item = await this.require(itemId, user);
    // What this replaces, for the audit trail: the old selling price is half of "the price changed".
    parkAuditBeforeOf(item, patch);
    if (patch.sellPrice !== undefined) {
      await this.assertDirectPrice(
        item.depotId,
        user,
        'Harga jual depot milik HQ diubah lewat usulan harga ke HQ, bukan langsung.',
      );
    }
    const updated = await this.inventory.update(itemId, patch);
    return this.toView(updated);
  }

  /**
   * Per-depot price overrides for the given products (FR: WARALABA depots price
   * independently). Only PRODUK lines with a set sellPrice are returned; products
   * without an override are absent, so order-service falls back to the catalog base.
   */
  async pricesForProducts(depotId: string, productIds: string[]): Promise<DepotProductPrice[]> {
    return this.inventory.findPrices(depotId, productIds);
  }

  /** Signed correction (FR-072). Positive receives stock, negative consumes it. */
  async adjust(
    itemId: string,
    delta: number,
    reason: string | null,
    actorId: string,
    authorization = '',
    user?: AuthenticatedUser,
  ): Promise<ItemView> {
    const item = await this.require(itemId, user);
    const next = item.quantity + delta;
    if (next < 0) {
      throw new NegativeStockError();
    }
    const updated = await this.inventory.applyMovement(itemId, {
      itemId,
      type: StockMovementType.ADJUSTMENT,
      delta,
      quantityBefore: item.quantity,
      quantityAfter: next,
      reason,
      actorId,
    });
    // Reserved is unchanged by an adjustment, so available moves with quantity. Measured
    // against what the write actually produced, not against the `next` computed from a read
    // that a concurrent adjustment may already have overtaken (CA-2-21).
    await this.alertIfNewlyLow(
      item,
      available(item.quantity, item.reserved),
      available(updated.quantity, updated.reserved),
      authorization,
    );
    return this.toView(updated);
  }

  /**
   * Physical count reconciliation (FR-073): system quantity becomes the counted quantity.
   *
   * Written as the VARIANCE, not as an absolute set (CA-2-21). If a sale lands between the
   * count and the save, "the shelf held 50 and two were sold since" is 48 — clobbering the
   * row with 50 would have swallowed that sale.
   */
  async opname(
    itemId: string,
    countedQuantity: number,
    reason: string | null,
    actorId: string,
    authorization = '',
    user?: AuthenticatedUser,
  ): Promise<ItemView> {
    const item = await this.require(itemId, user);
    const variance = countedQuantity - item.quantity;
    const updated = await this.inventory.applyMovement(itemId, {
      itemId,
      type: StockMovementType.OPNAME,
      delta: variance,
      quantityBefore: item.quantity,
      quantityAfter: countedQuantity,
      reason,
      actorId,
    });
    // INV-2: opname sets the physical quantity only. `reserved` is untouched, so a hold nobody
    // gives back is not fixed by counting the shelf; the hourly hold sweep releases it.
    await this.alertIfNewlyLow(
      item,
      available(item.quantity, item.reserved),
      available(updated.quantity, updated.reserved),
      authorization,
    );
    await this.emitVarianceApproval(item, variance, reason, actorId);
    await this.warnIfReservationsUnbacked(updated, actorId);
    return this.toView(updated);
  }

  /**
   * CA-2-64: an opname can leave the depot owing more stock than it holds.
   *
   * The count is not refused, and must not be. `reserved` is what customers have already
   * paid for or queued for; the physical shelf is what it is, and a service that rejected
   * "I counted 5" because the ledger promised 20 would make the ledger the authority over
   * the building. That is the wrong way round, and the resulting movement row would be a
   * number nobody counted.
   *
   * What was missing is that NOBODY WAS TOLD. Reservations quietly outran the stock, the
   * shortfall surfaced when a courier arrived at a shelf with nothing on it, and the only
   * trace was a negative `available` on a screen that renders it as "0 tersedia".
   *
   * So the count stands and the shortfall is raised — as an approval, on the same queue a
   * manager already works, because someone has to decide which orders get the stock.
   *
   * Best-effort like the variance above: this is a side channel, and an opname that has
   * already been written must not fail because the warning could not be raised.
   */
  private async warnIfReservationsUnbacked(
    item: InventoryItemRecord,
    actorId: string,
  ): Promise<void> {
    const shortfall = item.reserved - item.quantity;
    if (shortfall <= 0) return;
    try {
      await this.approvals.create(
        {
          depotId: item.depotId,
          type: ApprovalType.OPNAME_VARIANCE,
          title: `Stok kurang dari pesanan: ${item.label}`,
          subjectRef: item.label,
          amountIdr: Math.round(shortfall * (item.sellPrice ?? 0)),
          payload: {
            counted: item.quantity,
            reserved: item.reserved,
            shortfall,
            note:
              'Hasil opname di bawah jumlah yang sudah dipesan pelanggan. ' +
              'Pesanan sebanyak selisih ini belum ada barangnya.',
          },
        },
        actorId,
      );
    } catch (error) {
      this.logger.warn(
        `Unbacked reservations not raised for ${item.label} (depot ${item.depotId}): ` +
          `counted ${item.quantity}, reserved ${item.reserved} — ${(error as Error).message}`,
      );
    }
  }

  /**
   * Best-effort: raise an OPNAME_VARIANCE approval when the loss value clears the depot's
   * threshold (the ApprovalService auto-passes anything under it, so this only surfaces the
   * ones a manager must actually decide). ponytail: the rupiah value uses the PRODUK
   * sellPrice; raw lines (no price) value to 0 and never emit — give raw types a per-unit
   * value if their opname must be approvable too. Never blocks the opname on failure.
   */
  private async emitVarianceApproval(
    item: InventoryItemRecord,
    variance: number,
    reason: string | null,
    actorId: string,
  ): Promise<void> {
    if (variance === 0) return;
    const amountIdr = Math.round(variance * (item.sellPrice ?? 0));
    if (!needsApproval(amountIdr, this.config.approvalAutoPassIdr(item.depotId))) return;
    try {
      await this.approvals.create(
        {
          depotId: item.depotId,
          type: ApprovalType.OPNAME_VARIANCE,
          title: `Selisih opname ${item.label}`,
          subjectRef: item.label,
          amountIdr,
          payload: {
            // DEP-05: which line, so a rejection can put the count back.
            itemId: item.id,
            system: item.quantity,
            physical: item.quantity + variance,
            variance,
            reason: reason ?? undefined,
          },
        },
        actorId,
      );
    } catch (error) {
      // Approval emission is a side channel — a failure here must not fail the opname.
      // Q-4: logged, because a lost emission means a stock variance nobody is asked to
      // approve; the count still stands, but the review it was supposed to trigger does not.
      this.logger.warn(
        `Opname variance approval not raised for ${item.label} (depot ${item.depotId}, ` +
          `variance ${variance}): ${(error as Error).message}`,
      );
    }
  }

  /**
   * Holds stock for an order at checkout so two customers cannot both buy the last
   * unit (oversell prevention). Each product maps to the depot's PRODUK line;
   * products the depot does not stock are skipped (never block checkout). If any
   * stocked product lacks enough sellable stock (quantity - reserved), the whole
   * reservation is rejected (InsufficientStockError) before any hold is written.
   * Idempotent per order: a line already reserved for this order is a no-op. A hold the
   * order gave back (RELEASED: rerouted away and now back, or released by a failed checkout
   * attempt before its retry) is not a hold, so it is taken again under the same check.
   *
   * INV-2: two concurrent checkouts cannot both take the last unit. `reserveAtomic` locks every
   * line FOR UPDATE, re-checks availability under the lock and writes all holds in one
   * transaction. The `findReservation` pre-check above only spares a retry the work; a retry
   * that slips past it still cannot hold twice (the unique (item, order) hold rolls it back,
   * and taking back a released hold is a compare-and-set on RELEASED).
   */
  async reserveForOrder(
    depotId: string,
    orderId: string,
    items: { productId: string; quantity: number }[],
    // ponytail: actorId kept for signature symmetry with consume/adjust; reservations
    // carry no actor column, so it is currently unused.
    _actorId: string,
    authorization = '',
  ): Promise<ReserveResult> {
    if (!(await this.depots.exists(depotId))) {
      throw new DepotNotFoundError();
    }
    const reserved: string[] = [];
    const skipped: string[] = [];
    const plans: {
      itemId: string;
      productId: string;
      quantity: number;
      line: InventoryItemRecord;
      retake: boolean;
    }[] = [];

    const lines = await this.lineIndex(depotId, items);
    for (const { productId, quantity } of items) {
      if (quantity <= 0) {
        continue;
      }
      const line = lines.get(productId);
      if (!line) {
        skipped.push(productId);
        continue;
      }
      // Already held for this order (retry), or already sold under it — report reserved, don't
      // double-hold. A RELEASED row is neither: the order gave that hold back, so it is planned
      // again and `reserveAtomic` re-activates the row instead of inserting a second one.
      const held = await this.inventory.findReservation(line.id, orderId);
      if (held && held.status !== ReservationStatus.RELEASED) {
        reserved.push(productId);
        continue;
      }
      plans.push({ itemId: line.id, productId, quantity, line, retake: held !== null });
    }

    if (plans.length > 0) {
      // The availability re-check + all holds happen in one serializable, row-locked
      // transaction, so concurrent orders can't both claim the last unit (all-or-nothing).
      const { shortfalls } = await this.inventory.reserveAtomic(
        plans.map((p) => ({ itemId: p.itemId, quantity: p.quantity, retake: p.retake })),
        orderId,
      );
      if (shortfalls.length > 0) {
        const productByItem = new Map(plans.map((p) => [p.itemId, p.productId]));
        throw new InsufficientStockError(
          shortfalls.map((s) => ({
            productId: productByItem.get(s.itemId) ?? s.itemId,
            requested: s.requested,
            available: s.available,
          })),
        );
      }
      // Reserving drops available, so this is where a line first becomes sellable-low
      // (physical quantity is untouched). Edge-triggered per line.
      for (const p of plans) {
        reserved.push(p.productId);
        await this.alertIfNewlyLow(
          p.line,
          available(p.line.quantity, p.line.reserved),
          available(p.line.quantity, p.line.reserved + p.quantity),
          authorization,
        );
      }
    }
    /*
     * K2.6 — the warning moves to the moment the promise is made.
     *
     * A product the depot has no stock line for is pushed onto `skipped` and the checkout
     * goes through, which is right: a customer's order must not fail because paperwork is
     * missing. What was wrong is that nobody was told until `consumeForOrder` fired the
     * alert at completion — hours later, with the goods already gone and nothing left for
     * the operator to decide. The information existed here the whole time.
     *
     * Guarded, like the completion one: the hold is already written and a warning must
     * never roll back a customer's checkout. It is a consequence of the sale, not a
     * condition of it.
     */
    if (skipped.length > 0) {
      try {
        const depot = await this.depots.findById(depotId, false);
        await this.untrackedSaleAlert.emit(
          {
            depotId,
            depotName: depot?.name ?? 'Depot (nama tidak terbaca)',
            orderId,
            orderNumber: (await this.numbersOf([orderId])).get(orderId) ?? null,
            productIds: skipped,
            stage: 'CHECKOUT',
          },
          authorization,
        );
      } catch (error) {
        this.logger.warn(
          `Untracked-sale alert for order ${orderId} at checkout failed: ${(error as Error).message}`,
        );
      }
    }
    return { orderId, depotId, reserved, skipped };
  }

  /**
   * The depot's PRODUK line for each product on an order, by productId. One read for the
   * whole order (audit S-3) — reserve, release and consume all walked the lines one product
   * at a time, and every one of those walks was a round-trip per cart line.
   */
  private async lineIndex(
    depotId: string,
    items: { productId: string }[],
  ): Promise<Map<string, InventoryItemRecord>> {
    const productIds = [...new Set(items.map((i) => i.productId))];
    const lines = await this.inventory.findLines(depotId, InventoryItemType.PRODUK, productIds);
    return new Map(lines.map((line) => [line.productId as string, line]));
  }

  /**
   * Releases an order's stock holds (on cancellation). Each product maps to the
   * depot's PRODUK line; a released or absent hold is a no-op (idempotent).
   */
  async releaseForOrder(
    depotId: string,
    orderId: string,
    items: { productId: string; quantity: number }[],
  ): Promise<{ orderId: string; depotId: string; released: string[] }> {
    if (!(await this.depots.exists(depotId))) {
      throw new DepotNotFoundError();
    }
    const released: string[] = [];
    // One read for every product on the order, not one per product (audit S-3/S-10).
    const lines = await this.lineIndex(depotId, items);
    for (const { productId } of items) {
      const line = lines.get(productId);
      if (!line) {
        continue;
      }
      await this.inventory.releaseReservation(line.id, orderId);
      released.push(productId);
    }
    return { orderId, depotId, released };
  }

  /**
   * Deducts sold quantities from a depot's PRODUK stock lines when an order
   * completes. Each sold product maps to that depot's PRODUK line by productId;
   * a product the depot does not stock is skipped (recorded in `skipped`), never
   * an error. SALE movements are allowed to drive stock negative so the ledger
   * reflects reality (surfaced by low-stock + reconciled at opname) rather than
   * silently dropping a sale.
   *
   * Idempotent per (line, order): a SALE movement carries its orderId and the DB
   * holds a unique (itemId, orderId), so a retried order-COMPLETED re-reports the
   * same line as consumed without deducting again. The pre-check handles the common
   * sequential retry; the unique index is the backstop for a concurrent double-fire.
   */
  async consumeForOrder(
    depotId: string,
    orderId: string,
    items: { productId: string; quantity: number }[],
    actorId: string,
    authorization = '',
  ): Promise<{ orderId: string; depotId: string; consumed: string[]; skipped: string[] }> {
    const depot = await this.depots.findById(depotId, false);
    if (!depot) {
      throw new DepotNotFoundError();
    }
    const consumed: string[] = [];
    const skipped: string[] = [];
    // Two reads for the whole order instead of two per line (audit S-3): the depot's lines
    // for every product sold, and the set of those lines that already carry a movement for
    // this order. A ten-line order used to spend fifty round-trips before writing anything.
    const lines = await this.lineIndex(depotId, items);
    const alreadyConsumed = await this.inventory.itemsWithMovementForOrder(
      orderId,
      [...lines.values()].map((l) => l.id),
    );
    for (const { productId, quantity } of items) {
      if (quantity <= 0) {
        continue;
      }
      const line = lines.get(productId);
      if (!line) {
        skipped.push(productId);
        continue;
      }
      // Already deducted for this order (retry) — report consumed, don't deduct again.
      // DEP-03: but DO finish the reservation. The SALE and the settlement are two writes; a
      // crash between them left the hold ACTIVE, and skipping it here kept those units
      // "reserved" for good. Settling is idempotent (it only acts on an ACTIVE hold).
      if (alreadyConsumed.has(line.id)) {
        await this.inventory.consumeReservation(line.id, orderId);
        consumed.push(productId);
        continue;
      }
      const next = line.quantity - quantity;
      await this.inventory.applyMovement(line.id, {
        itemId: line.id,
        type: StockMovementType.SALE,
        delta: -quantity,
        quantityBefore: line.quantity,
        quantityAfter: next,
        reason: `Order ${orderId}`,
        actorId,
        orderId,
      });
      // Convert the checkout-time hold into a real deduction (releases reserved units).
      await this.inventory.consumeReservation(line.id, orderId);
      // Available is measured after both writes: when a reservation existed the
      // sale leaves available flat (already low since checkout — no re-alert); an
      // unreserved sale drops available and can newly cross the threshold.
      const fresh = await this.inventory.findById(line.id);
      if (fresh) {
        await this.alertIfNewlyLow(
          line,
          available(line.quantity, line.reserved),
          available(fresh.quantity, fresh.reserved),
          authorization,
        );
      }
      consumed.push(productId);
    }
    // A product with no stock line here was still sold — nothing was deducted and the
    // shelf empties with the ledger none the wiser. The sale stands (a customer's order
    // must not fail over missing paperwork), so the depot gets told instead. Warned at
    // consume, not at reserve: every path — online checkout and counter sale alike —
    // funnels through here exactly once, so this is the one place it cannot double-fire
    // or be skipped.
    if (skipped.length > 0) {
      // Guarded, unlike the low-stock alert: by this point stock is already deducted and
      // the order is completing, so a throwing notifier would fail a write that has
      // partly happened. The warning is a consequence of the sale, never a condition.
      try {
        await this.untrackedSaleAlert.emit(
          {
            depotId,
            depotName: depot.name,
            orderId,
            orderNumber: (await this.numbersOf([orderId])).get(orderId) ?? null,
            productIds: skipped,
            stage: 'COMPLETION',
          },
          authorization,
        );
      } catch (error) {
        this.logger.warn(
          `Untracked-sale alert for order ${orderId} failed: ${(error as Error).message}`,
        );
      }
    }
    return { orderId, depotId, consumed, skipped };
  }

  /**
   * Undoes a reversed counter sale line by line, by what actually happened to each line
   * (INV-1):
   *
   *  - a SALE was booked: the stock it took out goes back. An ADJUSTMENT rather than a negative
   *    SALE, and with no orderId on the movement: the unique (item, order) index already holds
   *    the sale's own row, and overwriting or duplicating it would erase the fact that the sale
   *    happened. The reason names the order so the two rows read as a pair in the movement log.
   *  - no SALE yet, but the checkout hold is still ACTIVE: the sale was voided before its
   *    consume landed, and the void cancelled that consume. Nothing ever left the shelf, so
   *    nothing goes back on it; the hold is released. This used to write the ADJUSTMENT anyway,
   *    which put units on the books that never left and kept the hold ACTIVE for good.
   *  - neither: there is nothing to undo.
   *
   * With no SALE, the line also gets a zero-delta movement carrying the order, so a consume that
   * was already on its way cannot book the sale after the void (it sees the line as done).
   *
   * Idempotent per (line, order): the put-back is keyed by its reason (`Void order <id>`),
   * because the unique (item, order) index cannot carry it. A retry after a mid-loop failure
   * skips the lines already restocked instead of putting them back twice (they still report
   * as restocked); a released hold is not ACTIVE any more, so its retry is a no-op (skipped).
   * Each line is decided and written in one transaction (see `compensateVoidedLine`).
   */
  async restockForOrder(
    depotId: string,
    orderId: string,
    items: { productId: string; quantity: number }[],
    actorId: string,
  ): Promise<RestockResult> {
    if (!(await this.depots.exists(depotId))) {
      throw new DepotNotFoundError();
    }
    const restocked: string[] = [];
    const released: string[] = [];
    const skipped: string[] = [];
    // One put-back per product: two lines of the same product are one movement, because the
    // movement is keyed by (line, order) and a second one would read as "already restocked".
    const totals = new Map<string, number>();
    for (const { productId, quantity } of items) {
      if (quantity > 0) totals.set(productId, (totals.get(productId) ?? 0) + quantity);
    }
    for (const [productId, quantity] of totals) {
      const line = await this.inventory.findLine(depotId, InventoryItemType.PRODUK, productId);
      if (!line) {
        skipped.push(productId);
        continue;
      }
      const reason = `Void order ${orderId}`;
      const next = line.quantity + quantity;
      // The SALE check and the write share one lock: a retry (or a concurrent twin) finds the
      // put-back and does nothing, and a consume cannot land between the check and the write.
      const outcome = await this.inventory.compensateVoidedLine(line.id, orderId, {
        itemId: line.id,
        type: StockMovementType.ADJUSTMENT,
        delta: quantity,
        quantityBefore: line.quantity,
        quantityAfter: next,
        reason,
        actorId,
        orderId: null,
      });
      if (outcome === 'RESTOCKED') {
        restocked.push(productId);
      } else if (outcome === 'RELEASED') {
        released.push(productId);
        this.logger.log(
          `INV-1: order ${orderId} was voided before its stock consume landed; released the hold on ${productId} instead of restocking`,
        );
      } else {
        skipped.push(productId);
      }
    }
    return { orderId, depotId, restocked, released, skipped };
  }

  /**
   * Procurement goods-receipt: append a RECEIPT movement of `quantity` to the depot's
   * raw stock line for `itemType` (Air/Galon/Tutup/Segel singleton, productId null).
   * Called in-process by PurchaseOrderService.receive — a direct method call, no HTTP.
   * Throws InventoryItemNotFoundError if the depot has no such line; the caller receives
   * best-effort, so a missing line does not fail the whole PO.
   * A PRODUK line is booked into the stock line of the catalogue product the PO line names
   * (`productId`); the four raw types leave it null and hit the singleton.
   */
  async receiveStock(
    depotId: string,
    itemType: InventoryItemType,
    quantity: number,
    actorId: string,
    reason: string,
    productId: string | null = null,
  ): Promise<ItemView> {
    const line = await this.inventory.findLine(depotId, itemType, productId);
    if (!line) {
      throw new InventoryItemNotFoundError();
    }
    const next = line.quantity + quantity;
    const updated = await this.inventory.applyMovement(line.id, {
      itemId: line.id,
      type: StockMovementType.RECEIPT,
      delta: quantity,
      quantityBefore: line.quantity,
      quantityAfter: next,
      reason,
      actorId,
    });
    return this.toView(updated);
  }

  /**
   * CA-2-57: the gallon ledgers, wired to the physical GALON line.
   *
   * Two ledgers already recorded every empty that left and every empty that came back, and
   * neither ever touched stock. So the depot's gallon count only ever moved when somebody
   * typed it, and "galon beredar" (a deposit ledger) and "galon di depot" (a physical count)
   * drifted apart quietly, forever, with an opname the only way to find out.
   *
   * `delta` is signed: negative when empties go out with a delivery, positive when they come
   * back. Returns `null` when the depot has no GALON line at all, and otherwise the SHORTFALL
   * — how much of a negative delta the line could not cover.
   *
   * Two deliberate choices, both because the LEDGER is the fact here and the physical count
   * is the thing that was never maintained:
   *
   *  - The delta is CLAMPED rather than allowed to hit the SQL floor
   *    (`inventory.prisma.repository.ts` throws NegativeStockError below zero). A gallon
   *    that physically left the depot left it; refusing to book the movement because the
   *    count was already wrong would lose the one record that says so.
   *  - The shortfall is RETURNED, not swallowed. The caller queues it for a manager. A
   *    swallowed failure here is stock held in fact and not in book, which is the same
   *    class of silence this row is about.
   *
   * `orderId` makes the write idempotent through the existing `@@unique([itemId, orderId])`:
   * the completion fan-out is at-least-once, and the PRODUK SALE row for the same order
   * lives on a different `itemId`, so there is no collision with it.
   */
  async moveRawLine(
    depotId: string,
    itemType: InventoryItemType,
    delta: number,
    actorId: string,
    reason: string,
    orderId?: string,
  ): Promise<{ shortfall: number } | null> {
    const line = await this.inventory.findLine(depotId, itemType, null);
    if (!line) return null;
    if (orderId && (await this.inventory.hasMovementForOrder(line.id, orderId))) {
      return { shortfall: 0 };
    }
    // No order to key on (a manual record): the reason carries the ledger row's id, so the
    // same reason on the same line means this move already happened (replay after a throw).
    // The shortfall is rebuilt from what was actually applied, so a replay can still raise
    // the approval the first call died before raising.
    const shortfallOf = (appliedDelta: number): number => (delta < 0 ? -delta + appliedDelta : 0);
    if (!orderId) {
      const done = await this.inventory.findMovementByReason(
        line.id,
        StockMovementType.ADJUSTMENT,
        reason,
      );
      if (done) return { shortfall: shortfallOf(done.delta) };
    }
    const applied = delta < 0 ? -Math.min(-delta, line.quantity) : delta;
    const movement = {
      itemId: line.id,
      type: StockMovementType.ADJUSTMENT,
      delta: applied,
      quantityBefore: line.quantity,
      quantityAfter: line.quantity + applied,
      reason,
      actorId,
      ...(orderId ? { orderId } : {}),
    };
    if (orderId) {
      if (applied !== 0) await this.inventory.applyMovement(line.id, movement);
    } else if (!(await this.inventory.applyMovementOnce(line.id, movement))) {
      // A concurrent twin wrote it between our read and our write.
      const twin = await this.inventory.findMovementByReason(
        line.id,
        StockMovementType.ADJUSTMENT,
        reason,
      );
      return { shortfall: shortfallOf(twin?.delta ?? applied) };
    }
    // Without an order the row is written even when nothing could be taken (delta 0, a
    // marker), so a replay after a refill finds it and reuses its delta instead of re-taking.
    return { shortfall: shortfallOf(applied) };
  }

  /**
   * Depot wastage from the movement ledger: every negative-delta ADJUSTMENT in the window,
   * grouped by line. qty is the real lost quantity; lossIdr values it at the line's sellPrice
   * (ponytail: raw lines like Galon/Air carry no price → qty only, no rupiah — give them a
   * per-unit value if their wastage must be costed too). Window bounds are optional.
   */
  async wastageSummary(depotId: string, from?: Date, to?: Date): Promise<WastageSummary> {
    const rows = await this.inventory.wastageAdjustments(depotId, { from, to });
    const byItem = new Map<string, { label: string; qty: number; sellPrice: number | null }>();
    for (const r of rows) {
      const cur = byItem.get(r.itemId) ?? { label: r.label, qty: 0, sellPrice: r.sellPrice };
      cur.qty += Math.abs(r.delta);
      byItem.set(r.itemId, cur);
    }
    let totalLoss = 0;
    let anyPriced = false;
    const items: WastageItem[] = [...byItem.values()]
      .sort((a, b) => b.qty - a.qty)
      .map((i) => {
        if (i.sellPrice != null) {
          const lossIdr = Math.round(i.qty * i.sellPrice);
          totalLoss += lossIdr;
          anyPriced = true;
          return { label: i.label, qty: i.qty, lossIdr };
        }
        return { label: i.label, qty: i.qty };
      });
    return {
      depotId,
      from: from ? from.toISOString() : null,
      to: to ? to.toISOString() : null,
      byItem: items,
      ...(anyPriced ? { totalLossIdr: totalLoss } : {}),
    };
  }

  async movements(itemId: string, user?: AuthenticatedUser): Promise<StockMovementRecord[]> {
    await this.require(itemId, user);
    return this.readableReasons(await this.inventory.listMovements(itemId));
  }

  async listMovementsForDepot(
    depotId: string,
    filter: DepotMovementFilter,
  ): Promise<Page<DepotStockMovementRecord>> {
    if (!(await this.depots.exists(depotId))) {
      throw new DepotNotFoundError();
    }
    const { items, total, nextCursor } = await this.inventory.listForDepotMovements(
      depotId,
      filter,
    );
    return buildPage(await this.readableReasons(items), total, filter.page, filter.limit, nextCursor);
  }

  /**
   * Load a stock line by id, and — AUTHZ-A1 — refuse it to a caller the row's depot is not
   * theirs. Every by-id operation on this service goes through here, which is why the check
   * lives here and not in each of the seven handlers. `user` is optional because the
   * internal service-to-service callers have no principal; `assertDepotAccess` is a no-op
   * for those and for unscoped roles.
   */
  private async require(itemId: string, user?: AuthenticatedUser): Promise<InventoryItemRecord> {
    const item = await this.inventory.findById(itemId);
    if (!item) {
      throw new InventoryItemNotFoundError();
    }
    assertDepotAccess(user, item.depotId);
    return item;
  }
}
