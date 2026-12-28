import { Inject, Injectable } from '@nestjs/common';

import { AccountNameResolver, RestrictedCustomers } from '@hydromart/platform';

import { denseDailySeries, toBusinessDay } from '../../domain/series';
import { DemandModel, resolveModel } from '../../domain/models';
import { ChurnBand } from '../../domain/churn';

const BAND_RANK: Record<ChurnBand, number> = { LOW: 0, MEDIUM: 1, HIGH: 2 };
import { ChurnModel, resolveChurnModel } from '../../domain/churn-models';
import {
  ForecastRepository,
  IngestCommand,
  ProductRefRecord,
} from '../ports/forecast.repository';
import { SettingsCache } from '@hydromart/platform';

import { ForecastConfigService } from '../../config/forecast-config.service';
import { DEFAULT_CHURN_MODEL } from '../../domain/churn-models';
import { DEFAULT_MODEL } from '../../domain/models';

import { FORECAST_TOKENS } from '../tokens';

/** Single-product demand forecast + its history window (the `/demand` response). */
export type ForecastResult = {
  productId: string;
  name: string | null;
  sku: string | null;
  unit: string | null;
  avgDaily: number;
  trendSlope: number;
  predictedDaily: number[];
  predictedTotal: number;
  reorderSuggestion: number;
  confidence: number;
  history: number[];
};

/** Lean per-product row in a depot rollup (no predictedDaily/history — kept small). */
export type ForecastItem = {
  productId: string;
  name: string | null;
  sku: string | null;
  unit: string | null;
  avgDaily: number;
  trendSlope: number;
  predictedTotal: number;
  reorderSuggestion: number;
};

/** Daily-revenue forecast for a depot (or global): rupiah. */
export type SalesForecast = {
  depotId: string | null;
  avgDaily: number;
  trendSlope: number;
  predictedDaily: number[];
  predictedTotal: number;
  history: number[];
};

/** One at-risk customer row in the churn list. */
export type ChurnItem = {
  customerId: string;
  /** §G-3: who they are, so a re-engage list is people rather than eight hex characters. */
  customerName: string | null;
  lastOrderAt: string;
  orderCount: number;
  daysSince: number;
  riskScore: number;
  riskBand: ChurnBand;
};

const DEFAULT_HISTORY_DAYS = 30;
const MIN_HISTORY_DAYS = 7;
const MAX_HISTORY_DAYS = 365;
const DEFAULT_HORIZON_DAYS = 7;
const MIN_HORIZON_DAYS = 1;
const MAX_HORIZON_DAYS = 90;
const MAX_MA_WINDOW = 14;
const DEFAULT_LIMIT = 20;
const MIN_LIMIT = 1;
const MAX_LIMIT = 100;
const DEFAULT_CHURN_LIMIT = 50;
const MIN_CHURN_LIMIT = 1;
const MAX_CHURN_LIMIT = 200;
/** FCS-02: a customer this many churn windows past their last order is lost, not at risk. */
const LOST_AFTER_WINDOWS = 3;
const MIN_CHURN_WINDOW = 7;
const MAX_CHURN_WINDOW = 180;

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

@Injectable()
export class ForecastService {
  constructor(
    @Inject(FORECAST_TOKENS.Repository) private readonly repo: ForecastRepository,
    private readonly config: ForecastConfigService,
    @Inject(FORECAST_TOKENS.AccountNames) private readonly accountNames: AccountNameResolver,
    // PR-J: which model a depot's forecast runs through is a SETTING, not an env var —
    // so turning a candidate on for one depot and off again is a click, not a deploy.
    private readonly settings: SettingsCache,
    @Inject(FORECAST_TOKENS.RestrictedCustomers) private readonly restrictedAmong: RestrictedCustomers,
  ) {}

  async ingest(cmd: IngestCommand): Promise<void> {
    if (await this.repo.hasIngested(cmd.orderId)) return; // idempotent short-circuit
    await this.repo.applyIngest(cmd, toBusinessDay(cmd.at, this.config.businessTimeZone)); // applyIngest is idempotent too (concurrency backstop)
  }

  async demand(params: {
    productId: string;
    depotId?: string | null;
    historyDays?: number;
    horizonDays?: number;
    now?: Date;
  }): Promise<ForecastResult> {
    const historyDays = clamp(params.historyDays ?? DEFAULT_HISTORY_DAYS, MIN_HISTORY_DAYS, MAX_HISTORY_DAYS);
    const horizonDays = clamp(params.horizonDays ?? DEFAULT_HORIZON_DAYS, MIN_HORIZON_DAYS, MAX_HORIZON_DAYS);
    const maWindow = Math.min(historyDays, MAX_MA_WINDOW);

    const today = toBusinessDay(params.now ?? new Date(), this.config.businessTimeZone);
    // FCS-01: the series ends YESTERDAY. Today is still being sold; counted as a full day its
    // half-finished total reads as a collapse in the trend and drags every average down.
    const toDay = today - 1;
    const fromDay = toDay - historyDays + 1;

    // depotId: undefined -> all depots (global), null -> null-depot only, id -> that depot.
    const rows = await this.repo.findDemandRows({
      productId: params.productId,
      depotId: params.depotId,
      fromDay,
      toDay,
    });
    // A global query may return several depot rows per day; denseDailySeries sums duplicate days.
    const series = denseDailySeries(
      rows.map((r) => ({ day: r.day, quantity: r.quantity })),
      { fromDay, toDay },
    );

    // PR-J: the model is a NAME now, and the name comes from a per-depot setting. The
    // comment that used to sit here promised this seam; a comment is not a seam, because
    // nothing could be run in the heuristic's place and therefore nothing could be
    // measured against it. Default is, and stays, the heuristic.
    const f = (await this.modelFor(params.depotId)).predict(series, { horizonDays, maWindow });
    const ref = (await this.repo.findRefs([params.productId]))[0];

    return {
      productId: params.productId,
      name: ref?.name ?? null,
      sku: ref?.sku ?? null,
      unit: ref?.unit ?? null,
      avgDaily: f.avgDaily,
      trendSlope: f.trendSlope,
      predictedDaily: f.predictedDaily,
      predictedTotal: f.predictedTotal,
      reorderSuggestion: f.reorderSuggestion,
      confidence: f.confidence,
      history: series,
    };
  }

  async depotRollup(params: {
    depotId: string;
    historyDays?: number;
    horizonDays?: number;
    limit?: number;
    now?: Date;
  }): Promise<ForecastItem[]> {
    const historyDays = clamp(params.historyDays ?? DEFAULT_HISTORY_DAYS, MIN_HISTORY_DAYS, MAX_HISTORY_DAYS);
    const horizonDays = clamp(params.horizonDays ?? DEFAULT_HORIZON_DAYS, MIN_HORIZON_DAYS, MAX_HORIZON_DAYS);
    const limit = clamp(params.limit ?? DEFAULT_LIMIT, MIN_LIMIT, MAX_LIMIT);
    const maWindow = Math.min(historyDays, MAX_MA_WINDOW);

    const today = toBusinessDay(params.now ?? new Date(), this.config.businessTimeZone);
    // FCS-01: the series ends YESTERDAY. Today is still being sold; counted as a full day its
    // half-finished total reads as a collapse in the trend and drags every average down.
    const toDay = today - 1;
    const fromDay = toDay - historyDays + 1;

    const groups = await this.repo.listDepotProducts({ depotId: params.depotId, fromDay, toDay });
    const model = await this.modelFor(params.depotId);

    const forecasts = groups.map((g) => {
      const series = denseDailySeries(
        g.rows.map((r) => ({ day: r.day, quantity: r.quantity })),
        { fromDay, toDay },
      );
      const f = model.predict(series, { horizonDays, maWindow });
      return { productId: g.productId, f };
    });

    const refs = await this.repo.findRefs(forecasts.map((x) => x.productId));
    const refById = new Map<string, ProductRefRecord>(refs.map((r) => [r.productId, r]));

    return forecasts
      .map(({ productId, f }) => {
        const ref = refById.get(productId);
        return {
          productId,
          name: ref?.name ?? null,
          sku: ref?.sku ?? null,
          unit: ref?.unit ?? null,
          avgDaily: f.avgDaily,
          trendSlope: f.trendSlope,
          predictedTotal: f.predictedTotal,
          reorderSuggestion: f.reorderSuggestion,
        };
      })
      .sort((a, b) => b.predictedTotal - a.predictedTotal || a.productId.localeCompare(b.productId))
      .slice(0, limit);
  }

  async salesForecast(params: {
    depotId?: string | null;
    historyDays?: number;
    horizonDays?: number;
    now?: Date;
  }): Promise<SalesForecast> {
    const historyDays = clamp(params.historyDays ?? DEFAULT_HISTORY_DAYS, MIN_HISTORY_DAYS, MAX_HISTORY_DAYS);
    const horizonDays = clamp(params.horizonDays ?? DEFAULT_HORIZON_DAYS, MIN_HORIZON_DAYS, MAX_HORIZON_DAYS);
    const maWindow = Math.min(historyDays, MAX_MA_WINDOW);

    const today = toBusinessDay(params.now ?? new Date(), this.config.businessTimeZone);
    // FCS-01: the series ends YESTERDAY. Today is still being sold; counted as a full day its
    // half-finished total reads as a collapse in the trend and drags every average down.
    const toDay = today - 1;
    const fromDay = toDay - historyDays + 1;

    // depotId: undefined -> all depots (global sum), null -> null-depot only, id -> that depot.
    const rows = await this.repo.findRevenueRows({ depotId: params.depotId, fromDay, toDay });
    // A global query returns a row per depot per day; denseDailySeries sums duplicate days.
    const series = denseDailySeries(
      rows.map((r) => ({ day: r.day, quantity: r.revenue })),
      { fromDay, toDay },
    );

    // Revenue reuses the demand engine, and therefore the depot's chosen model with it.
    const f = (await this.modelFor(params.depotId)).predict(series, { horizonDays, maWindow });
    return {
      depotId: params.depotId ?? null,
      avgDaily: f.avgDaily,
      trendSlope: f.trendSlope,
      predictedDaily: f.predictedDaily,
      predictedTotal: f.predictedTotal,
      history: series,
    };
  }

  /**
   * One customer's churn band, for the depot CRM card that used to hardcode null (S2).
   *
   * Not "look them up in `churnList`": that list is the top-N most at-risk, so a customer
   * outside it would come back as LOW when the truth is "not in the sample". This scores
   * the one customer through the same pure `churnRisk()` the list uses, with the same
   * window and monetary reference — so the card and the at-risk queue can never disagree
   * about the same person.
   *
   * Null when they have never ordered. That is not low risk; it is no basis for a risk.
   */
  async churnFor(
    customerId: string,
    now?: Date,
  ): Promise<{ riskBand: ChurnBand; riskScore: number; daysSince: number } | null> {
    const row = await this.repo.findCustomerActivity(customerId);
    if (!row) return null;
    const risk = (await this.churnModelFor(row.depotId ?? null)).score(
      { lastOrderAt: row.lastOrderAt, orderCount: row.orderCount, totalSpent: row.totalSpent },
      now ?? new Date(),
      {
        windowDays: clamp(this.config.churnWindowDays, MIN_CHURN_WINDOW, MAX_CHURN_WINDOW),
        monetaryRef: this.config.churnMonetaryRef,
      },
    );
    return { riskBand: risk.riskBand, riskScore: risk.riskScore, daysSince: risk.daysSince };
  }

  async churnList(params: {
    /** One depot's list. Null/omitted = every depot the caller may read (see `depotIds`). */
    depotId?: string | null;
    /**
     * The depots the ROWS may come from: the caller's scope. A manager over three depots reads
     * all three, and must not read the other ninety. Each row is scored with ITS depot's
     * model whatever the scope (a row with no depot: the global model), so one customer has
     * one band here, on the depot list and on the CRM card.
     */
    depotIds?: readonly string[];
    limit?: number;
    windowDays?: number;
    now?: Date;
  }): Promise<{ customers: ChurnItem[] }> {
    const windowDays = clamp(
      params.windowDays ?? this.config.churnWindowDays,
      MIN_CHURN_WINDOW,
      MAX_CHURN_WINDOW,
    );
    const limit = clamp(params.limit ?? DEFAULT_CHURN_LIMIT, MIN_CHURN_LIMIT, MAX_CHURN_LIMIT);
    const now = params.now ?? new Date();

    // Repo returns the oldest `limit` (index-ordered by lastOrderAt asc) - already the most at-risk.
    // FCS-02: but only among customers still worth calling. Past LOST_AFTER_WINDOWS windows
    // without an order they are lost, not at risk, and being the oldest they would otherwise
    // take every slot of the call sheet forever.
    const rows = await this.repo.listCustomerActivity({
      depotId: params.depotId,
      depotIds: params.depotIds,
      limit,
      lastOrderSince: new Date(now.getTime() - windowDays * LOST_AFTER_WINDOWS * 86_400_000),
    });
    /*
     * Each row is scored with ITS depot's model (owner decision 2026-11-19), as the depot list
     * and the CRM card (`churnFor`: `row.depotId ?? null`, the same key) already did. HQ read
     * every row through the global model, so a depot that picked its own saw a customer as
     * HIGH while head office rated the same person MEDIUM. One settings snapshot for the whole
     * page: refreshed once, then resolved per depot without waiting again.
     */
    await this.settings.ensureFresh();
    const models = new Map<string | null, ChurnModel>();
    const modelOf = (depotId: string | null): ChurnModel => {
      let model = models.get(depotId);
      if (!model) {
        model = this.churnModelNow(depotId);
        models.set(depotId, model);
      }
      return model;
    };

    // F-019: a customer who asked us to limit processing is not scored for a call sheet.
    const restricted = await this.restrictedAmong(rows.map((r) => r.customerId));
    const customers = rows
      .filter((r) => !restricted.has(r.customerId))
      .map((r) => {
        const churnModel = modelOf(r.depotId ?? null);
        const risk = churnModel.score(
          { lastOrderAt: r.lastOrderAt, orderCount: r.orderCount, totalSpent: r.totalSpent },
          now,
          { windowDays, monetaryRef: this.config.churnMonetaryRef },
        );
        return {
          customerId: r.customerId,
          customerName: null as string | null,
          lastOrderAt: r.lastOrderAt.toISOString(),
          orderCount: r.orderCount,
          daysSince: risk.daysSince,
          riskScore: risk.riskScore,
          riskBand: risk.riskBand,
        };
      })
      // Band first: two depots' models put their scores on different scales, but HIGH means
      // HIGH under any of them. A list scored by one model orders exactly as before (its band
      // only ever rises with its score).
      .sort(
        (a, b) =>
          BAND_RANK[b.riskBand] - BAND_RANK[a.riskBand] ||
          b.riskScore - a.riskScore ||
          b.daysSince - a.daysSince ||
          a.customerId.localeCompare(b.customerId),
      )
      .slice(0, limit);

    // §G-3, after the slice: the list is a call sheet, and a name is what makes it one.
    // Only the rows that survive the cut are looked up. Fail-soft — the risk ranking is
    // the answer, the names decorate it.
    const names = await this.accountNames(customers.map((c) => c.customerId));
    for (const c of customers) c.customerName = names.get(c.customerId) ?? null;

    return { customers };
  }

  /**
   * The depot's demand model. Unknown names resolve to the heuristic rather than throwing:
   * this reads configuration on a request path, and a typo in a per-depot setting must
   * degrade to the forecast everybody else gets, not take that depot's stock screen down.
   */
  private async modelFor(depotId: string | null | undefined): Promise<DemandModel> {
    await this.settings.ensureFresh();
    return resolveModel(
      this.settings.effective('forecast.demandModel', 'string', DEFAULT_MODEL, depotId ?? null) as string,
    );
  }

  /**
   * The churn half of the same seam. Read per depot, resolved the same forgiving way, and
   * defaulting to the RFM-lite heuristic that has always run.
   */
  private async churnModelFor(depotId: string | null | undefined): Promise<ChurnModel> {
    await this.settings.ensureFresh();
    return this.churnModelNow(depotId);
  }

  /** The same choice from the snapshot already in hand (the caller has refreshed it). */
  private churnModelNow(depotId: string | null | undefined): ChurnModel {
    return resolveChurnModel(
      this.settings.effective('forecast.churnModel', 'string', DEFAULT_CHURN_MODEL, depotId ?? null) as string,
    );
  }

}
