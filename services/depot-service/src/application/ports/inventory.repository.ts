import { InventoryItemType, ReservationStatus, StockMovementType } from '../../domain/inventory';

export interface InventoryItemRecord {
  id: string;
  depotId: string;
  itemType: InventoryItemType;
  productId: string | null;
  label: string;
  unit: string;
  quantity: number;
  reserved: number;
  minimumStock: number;
  /** Per-depot price override (PRODUK lines); null = use catalog base price. */
  sellPrice: number | null;
  /** True once the catalog product was deactivated: kept and settleable, but off the list. */
  hidden: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** One stock line as a scheduled report reads it. */
export interface StockSnapshotRow {
  depotCode: string;
  depotName: string;
  label: string;
  unit: string;
  quantity: number;
  reserved: number;
  minimumStock: number;
  lastMovementAt: Date | null;
}

/** A depot's price override for one product. */
export interface DepotProductPrice {
  productId: string;
  sellPrice: number;
}

export interface ReservationRecord {
  id: string;
  itemId: string;
  orderId: string;
  quantity: number;
  status: ReservationStatus;
}

/** INV-2: a hold the sweep looks at, with the depot whose shelf it holds stock on. */
export interface StaleHoldRecord extends ReservationRecord {
  depotId: string;
}

export interface StockMovementRecord {
  id: string;
  itemId: string;
  type: StockMovementType;
  delta: number;
  quantityBefore: number;
  quantityAfter: number;
  reason: string | null;
  actorId: string;
  orderId: string | null;
  createdAt: Date;
}

export interface DepotStockMovementRecord extends StockMovementRecord {
  itemLabel: string;
  itemType: InventoryItemType;
}

export interface DepotMovementFilter {
  type?: StockMovementType;
  from?: Date;
  to?: Date;
  page: number;
  limit: number;
  /**
   * Opaque keyset cursor — the previous page's `nextCursor`. stock_movements is the
   * fastest-growing table in the system, so paging it by OFFSET is the worst case for
   * Q-16; with a cursor the read seeks straight to the row. `page` is ignored when set.
   */
  cursor?: string;
}

export interface CreateInventoryItemData {
  depotId: string;
  itemType: InventoryItemType;
  productId: string | null;
  label: string;
  unit: string;
  quantity: number;
  minimumStock: number;
  sellPrice?: number | null;
}

export interface InventoryListFilter {
  itemType?: InventoryItemType;
  lowStockOnly?: boolean;
}

export interface UpdateInventoryItemData {
  label?: string;
  unit?: string;
  minimumStock?: number;
  sellPrice?: number | null;
}

export interface RecordMovementData {
  itemId: string;
  type: StockMovementType;
  delta: number;
  quantityBefore: number;
  quantityAfter: number;
  reason: string | null;
  actorId: string;
  /** Set only on SALE movements; keys idempotent order deduction. */
  orderId?: string | null;
}

/** What `compensateVoidedLine` did for one line of a voided counter sale (INV-1). */
export type VoidLineOutcome = 'RESTOCKED' | 'RELEASED' | 'NOTHING';

export interface InventoryRepository {
  create(data: CreateInventoryItemData): Promise<InventoryItemRecord>;
  findById(id: string): Promise<InventoryItemRecord | null>;
  findLine(
    depotId: string,
    itemType: InventoryItemType,
    productId: string | null,
  ): Promise<InventoryItemRecord | null>;
  /**
   * Price overrides for the given products at a depot (PRODUK lines with a
   * non-null sellPrice). Products without an override are simply absent from the
   * result — the caller falls back to the catalog base price.
   */
  findPrices(depotId: string, productIds: string[]): Promise<DepotProductPrice[]>;
  listForDepot(depotId: string, filter: InventoryListFilter): Promise<InventoryItemRecord[]>;
  /**
   * Lines at or below their minimum, for one depot, several, or the whole network.
   * The predicate is evaluated in SQL (audit S-13), so the caller never receives rows it
   * has to filter — and a page bound cannot drop a depot that is actually out of stock.
   */
  listLowStock(depotIds?: string | readonly string[]): Promise<InventoryItemRecord[]>;
  update(itemId: string, patch: UpdateInventoryItemData): Promise<InventoryItemRecord>;
  /**
   * Applies a catalog change to every depot's line for one product at once — a rename
   * reaches all of them, or none. Returns the number of lines touched.
   */
  renameByProductId(productId: string, label: string, unit: string): Promise<number>;
  /** Hides (or restores) every line for a product when the catalog switches it off/on. */
  setHiddenByProductId(productId: string, hidden: boolean): Promise<number>;
  /** Removes a line and, by cascade, its movements and reservations. */
  deleteLine(itemId: string): Promise<void>;
  /** ACTIVE holds on one line, newest first — who is holding the "dipesan" units. */
  listReservations(itemId: string): Promise<ReservationRecord[]>;
  /**
   * Apply `movement.delta` to the line and append the movement row, in one transaction.
   *
   * The caller passes the delta, never the resulting quantity: the adapter adds it to
   * whatever the row holds at write time, so two concurrent adjustments both land
   * (CA-2-21). `quantityBefore`/`quantityAfter` on the stored movement are overwritten
   * with the values the write actually produced. Throws NegativeStockError when the delta
   * would take the line below zero, or when the line no longer exists.
   */
  applyMovement(itemId: string, movement: RecordMovementData): Promise<InventoryItemRecord>;
  /** True if a movement for this item already recorded the given order (SALE idempotency). */
  hasMovementForOrder(itemId: string, orderId: string): Promise<boolean>;
  /** The line's movement of this type carrying exactly this reason, if any. */
  findMovementByReason(
    itemId: string,
    type: StockMovementType,
    reason: string,
  ): Promise<{ delta: number } | null>;
  /**
   * `applyMovement`, but only if the line has no movement of this type and reason yet; null
   * when it has. The check and the write happen under one lock on the line, so two concurrent
   * callers cannot both write (the reason is not a DB unique).
   */
  applyMovementOnce(itemId: string, movement: RecordMovementData): Promise<InventoryItemRecord | null>;
  /**
   * INV-1: undoes one line of a voided counter sale by what actually happened to it, in ONE
   * transaction under the line's row lock (the lock `applyMovementOnce` takes and the one a SALE
   * write needs), so a consume racing the void is either seen here or lands after it:
   *
   *  - a SALE movement exists for (line, order): writes `adjustment` once, keyed by its type and
   *    reason, so a replay is a no-op, and answers RESTOCKED;
   *  - no SALE, but the hold is ACTIVE: releases it, with no quantity change, and answers RELEASED;
   *  - neither: answers NOTHING (also the answer to a replay of the line above).
   *
   * With no SALE, both answers also leave a zero-delta movement carrying the order (once), so a
   * consume still in flight cannot book a SALE for the voided order after this call.
   */
  compensateVoidedLine(
    itemId: string,
    orderId: string,
    adjustment: RecordMovementData,
  ): Promise<VoidLineOutcome>;
  listMovements(itemId: string): Promise<StockMovementRecord[]>;
  /**
   * How many movements of one type a line has. Asked instead of loading the whole history
   * to look for a single row (audit S-24) — on a line that has been selling for a year the
   * history is the biggest thing in the table.
   */
  countMovements(itemId: string, type: StockMovementType): Promise<number>;
  /**
   * The lines for MANY products at one depot, in one read (audit S-3). Order fulfilment
   * asked for them one product at a time — five round-trips per cart line before anything
   * was written.
   */
  findLines(
    depotId: string,
    itemType: InventoryItemType,
    productIds: string[],
  ): Promise<InventoryItemRecord[]>;
  /**
   * Which of these lines already carry a movement for this order — the retry check for a
   * whole order in one read instead of one per line.
   */
  itemsWithMovementForOrder(orderId: string, itemIds: string[]): Promise<Set<string>>;
  listForDepotMovements(
    depotId: string,
    filter: DepotMovementFilter,
  ): Promise<{ items: DepotStockMovementRecord[]; total: number; nextCursor: string | null }>;
  /**
   * Negative-delta ADJUSTMENT movements for a depot's lines in the window, each joined
   * with its line's label + sellPrice. Backs the depot wastage summary — the service
   * groups by item, sums the (absolute) lost quantity, and values it at sellPrice.
   */
  wastageAdjustments(
    depotId: string,
    range: { from?: Date; to?: Date },
  ): Promise<{ itemId: string; label: string; sellPrice: number | null; delta: number }[]>;

  /**
   * OPNAME movements for a depot's lines in the window, joined with the line's sellPrice.
   *
   * Both signs, unlike `wastageAdjustments`: a physical count that finds MORE than the
   * system says is as much a variance as one that finds less, and reporting only the losses
   * would describe a depot that miscounts in both directions as one that only loses stock.
   */
  opnameVariances(
    depotId: string,
    range: { from?: Date; to?: Date },
  ): Promise<{ sellPrice: number | null; delta: number }[]>;

  /**
   * Every visible stock line in the network with its depot and last movement, ordered by
   * depot code then label. For a scheduled report; `limit` bounds the read.
   */
  stockSnapshot(limit: number): Promise<StockSnapshotRow[]>;

  /** The reservation this order holds on this line, if any (any status). */
  findReservation(itemId: string, orderId: string): Promise<ReservationRecord | null>;
  /**
   * Place ACTIVE holds on several lines for one order in a SINGLE serializable
   * transaction: each line is locked FOR UPDATE, availability re-checked under the
   * lock (closes the last-unit TOCTOU), then all-or-nothing — if any line is short,
   * nothing is written and its shortfall is returned; otherwise every line gets
   * `reserved += quantity` and a reservation row.
   *
   * `retake`: the order already has a RELEASED row on that line (it was rerouted away and is
   * back, or a checkout attempt gave the hold up before its retry). That row becomes ACTIVE
   * again, with the new quantity and a fresh `createdAt`, under the same availability check.
   * If another call took it back first, the whole reservation throws `ReservationChangedError`
   * and writes nothing.
   */
  reserveAtomic(
    plans: { itemId: string; quantity: number; retake?: boolean }[],
    orderId: string,
  ): Promise<{ shortfalls: { itemId: string; requested: number; available: number }[] }>;
  /**
   * INV-2: the ACTIVE holds older than `olderThan` that belong to the `maxOrders` oldest orders
   * holding any, oldest first, each with the depot its stock line belongs to. Only holds that
   * old: a younger hold of the same order is not listed, so nothing that fresh can be released
   * by a caller walking this list.
   */
  listStaleHolds(olderThan: Date, maxOrders: number): Promise<StaleHoldRecord[]>;
  /** Release an ACTIVE hold (cancel): status -> RELEASED, reserved -= quantity. Idempotent no-op otherwise. */
  releaseReservation(itemId: string, orderId: string): Promise<void>;
  /** Convert an ACTIVE hold on completion: status -> CONSUMED, reserved -= quantity. Idempotent no-op otherwise. */
  consumeReservation(itemId: string, orderId: string): Promise<void>;
}
