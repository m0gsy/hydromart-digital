import { InventoryItemType } from '../../domain/inventory';
import { PoLine } from '../../domain/purchase-order';
import { LabTestKind, LabTestResult, QualityHoldReason } from '../../domain/quality-hold';

/** HD-6 H4: the stock facts the AI read API asks for. Every list is capped; past the cap the repo refuses, never cuts. */
export interface StockLineRow {
  depotId: string;
  itemType: InventoryItemType;
  quantity: number;
  reserved: number;
  minimumStock: number;
}

export interface MovementRow {
  id: string;
  itemId: string;
  depotId: string;
  itemType: InventoryItemType;
  productId: string | null;
  delta: number;
  reason: string | null;
  createdAt: Date;
}

export interface RejectedOpnameRow {
  depotId: string;
  createdAt: Date;
  itemId: string | null;
  variance: number | null;
}

/** One purchase order: RECEIVED (it set a price) or SENT (still expected). */
export interface PurchaseOrderRow {
  depotId: string;
  status: 'SENT' | 'RECEIVED';
  createdAt: Date;
  receivedAt: Date | null;
  lines: PoLine[];
}

/** One depot's units consumed by orders (negative SALE deltas, sign flipped) in a window, per item type. */
export interface OrderUseRow {
  depotId: string;
  itemType: InventoryItemType;
  units: number;
}

/** Depots with the day they were added, and every lab test recorded for them (HD-AK2). */
export interface LabSource {
  depots: { id: string; createdAt: Date }[];
  tests: { depotId: string; kind: LabTestKind; takenOn: string; resultOn: string; result: LabTestResult; labName: string }[];
}

/** Q-03: one permit; `kind` is staff text. The number never leaves the depot screens. */
export interface PermitRow {
  depotId: string;
  kind: string;
  validUntil: string;
}

export interface ActiveHoldRow {
  depotId: string;
  reasonCode: QualityHoldReason;
  note: string | null;
  startedAt: Date;
}

export interface AiStockRepository {
  /** Visible (not hidden) stock lines of these depots. */
  stockLines(depotIds: readonly string[]): Promise<StockLineRow[]>;
  /**
   * Negative ADJUSTMENT movements in `[from, to)`, WITHOUT the gallons lent with a delivery and the
   * reversals of rejected counts (filtered in the query, so a depot that lends a lot never hits the cap).
   */
  lossAdjustments(depotIds: readonly string[], from: Date, to: Date): Promise<MovementRow[]>;
  /** OPNAME movements in `[from, to)`. */
  opnameMovements(depotIds: readonly string[], from: Date, to: Date): Promise<MovementRow[]>;
  /** Opname variances HQ rejected, raised within `[from, to)` (plus a margin the caller sets). */
  rejectedOpnames(depotIds: readonly string[], from: Date, to: Date): Promise<RejectedOpnameRow[]>;
  /** Per depot, its newest RECEIVED orders received up to `asOf` (a bounded number: older prices are "no price"). */
  receivedPurchaseOrders(depotIds: readonly string[], asOf: Date): Promise<PurchaseOrderRow[]>;
  /** Orders SENT and not yet received. */
  sentPurchaseOrders(depotIds: readonly string[]): Promise<PurchaseOrderRow[]>;
  /** Gallons handed back damaged in `[from, to)`, one row per return. */
  damagedGallons(depotIds: readonly string[], from: Date, to: Date): Promise<{ depotId: string; quantity: number; createdAt: Date }[]>;
  /** HD-AK2 S-07: per depot and item type, units taken by orders in `[from, to)`: movements with an order and a negative delta only. */
  orderUse(depotIds: readonly string[], from: Date, to: Date): Promise<OrderUseRow[]>;
  /** HD-AK2 Q-01: these depots (those that exist) and all their lab tests. */
  labSource(depotIds: readonly string[]): Promise<LabSource>;
  /** HD-AK2 Q-02: the ACTIVE hold of each of these depots that has one. */
  activeHolds(depotIds: readonly string[]): Promise<ActiveHoldRow[]>;
  /** Q-03: every permit recorded for these depots. */
  permits(depotIds: readonly string[]): Promise<PermitRow[]>;
}

export const AI_STOCK_REPOSITORY = Symbol('AiStockRepository');
