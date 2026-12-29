import { InstantRange } from './ai-money-sources.port';

/** depot-service `internal/ai-stock/position`: one depot's visible stock lines, now. */
export interface StockPositionRow {
  depotId: string;
  lines: number;
  lowLines: number;
  outLines: number;
  /** `onHandUnits` = quantity, reserved units included (null from a depot-service that predates it); `availableUnits` = quantity - reserved. */
  byType: { itemType: string; availableUnits: number; onHandUnits: number | null; lines: number }[];
}

/** depot-service `internal/ai-stock/wastage` and `/opname`: units and purchase-price value per depot and type. */
export interface StockLossRow {
  depotId: string;
  itemType: string;
  units: number;
  valueIdr: number | null;
  unpricedUnits: number;
}

export interface OpenPurchaseRow {
  depotId: string;
  orders: number;
  valueIdr: number;
}

/** depot-service `internal/ai-stock/order-use`: units taken by orders in a window, per depot and item type. */
export interface OrderUseRow {
  depotId: string;
  itemType: string;
  units: number;
}

/** depot-service `internal/ai-stock/lab-tests`: one depot x test kind (every kind is present, LENGKAP included). */
export interface LabTestRow {
  depotId: string;
  kind: string;
  latest: { takenOn: string; resultOn: string; result: string; labName: string } | null;
  dueOn: string | null;
}

/** depot-service `internal/ai-stock/permits`: the last valid day of each kind of permit a depot has recorded. */
export interface PermitRow {
  depotId: string;
  kind: string;
  validUntil: string;
}

/** depot-service `internal/ai-stock/holds`: the active quality hold of a depot. */
export interface ActiveHoldRow {
  depotId: string;
  reasonCode: string;
  note: string | null;
  startedAt: string;
}

/** One day of order-service `reports/meter/:depotId`. */
export interface MeterDayRow {
  day: string;
  meterLiters: number | null;
  soldLiters: number;
  varianceLiters: number | null;
  varianceGallons: number | null;
  varianceIdr: number | null;
  /** Raw-water litres of the day; null unless both source readings exist. */
  sourceLiters: number | null;
  roYieldPct: number | null;
}

/** forecast-service `forecast/sales` for one depot: rupiah per day ahead. */
export interface SalesForecastRow {
  predictedDaily: number[];
  predictedTotal: number;
}

/** What the sales forecast was asked over, so the answer can say it. */
export const FORECAST_HISTORY_DAYS = 30;
export const FORECAST_HORIZON_DAYS = 7;

/**
 * HD-6 H4: the stock, meter and forecast facts the AI read API reads. Every method answers `null`
 * when its service cannot (down, unwired, refused, or an answer that is not whole), so a metric
 * says belum_ada and never a partial sum. Callers pass only the depots they may read.
 */
export interface AiStockSourcesPort {
  /** At most 100 depots per call. */
  position(depotIds: readonly string[]): Promise<StockPositionRow[] | null>;
  wastage(depotIds: readonly string[], range: InstantRange): Promise<StockLossRow[] | null>;
  opname(depotIds: readonly string[], range: InstantRange): Promise<StockLossRow[] | null>;
  openPurchases(depotIds: readonly string[]): Promise<OpenPurchaseRow[] | null>;
  /** Units taken by orders (negative order movements only) in `[from, to)`; a depot-item with none is absent. */
  orderUse(depotIds: readonly string[], range: InstantRange): Promise<OrderUseRow[] | null>;
  /** Every depot x lab test kind of these depots (those that exist). */
  labTests(depotIds: readonly string[]): Promise<LabTestRow[] | null>;
  /** The active hold of each depot that has one. */
  holds(depotIds: readonly string[]): Promise<ActiveHoldRow[] | null>;
  /** Each kind of permit these depots have recorded; a depot without one has no row. */
  permits(depotIds: readonly string[]): Promise<PermitRow[] | null>;
  /** One depot, days `from`..`to` (`YYYY-MM-DD`, WIB, at most 92 of them); only days with a reading are returned. */
  meterDays(depotId: string, from: string, to: string): Promise<MeterDayRow[] | null>;
  /** One depot, the next 7 days from today. */
  salesForecast(depotId: string): Promise<SalesForecastRow | null>;
}
