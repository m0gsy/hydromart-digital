import { Inject, Injectable, Logger, Optional } from '@nestjs/common';

import { assertFresh, addLocalDays, dayStartUtc, localDayKey } from '@hydromart/platform';

import { OrderConfigService } from '../../config/order-config.service';
import { MeterReadingBackwardsError, MeterCorrectionReasonRequiredError,
  MeterReadingNotOpenedError } from '../../domain/errors';
import {
  MeterHistoryRow,
  MeterReading,
  MeterReconciliation,
  MeterReconciliationWithTank,
  SoldTotals,
  TankStatus,
  litersBetween,
  reconcile,
  sumSoldLiters,
  tankStatus,
} from '../../domain/meter-reading';
import { NotificationPort } from '../ports/notification.port';
import { MeterReadingRepository, UpsertMeterReadingData } from '../ports/meter-reading.repository';
import { OrderRecord, OrderRepository } from '../ports/order.repository';
import { OrderStatus } from '../../domain/order-status';
import { ORDER_TOKENS } from '../tokens';
import { DepotDirectoryPort } from '../ports/depot-directory.port';
import { gallonQty, isDelivered, type ReportTable } from './report.service';
import { AccountNamesPort } from '../ports/account-names.port';

/**
 * The sales side of one day, from that day's orders. CANCELLED never counts, and neither does
 * VOIDED: a reversed sale is not a sale (ORD-19; the reports already excluded both).
 */
function totalsFrom(rows: OrderRecord[]): SoldTotals {
  const live = rows.filter(
    (r) => r.status !== OrderStatus.CANCELLED && r.status !== OrderStatus.VOIDED,
  );
  const { soldLiters, unmeasuredLines } = sumSoldLiters(live.flatMap((r) => r.items));
  return {
    soldLiters,
    unmeasuredLines,
    gallonsDelivered: live
      .filter((r) => isDelivered(r.status))
      .reduce((s, r) => s + gallonQty(r), 0),
    revenueIdr: Math.round(live.reduce((s, r) => s + r.total, 0)),
    // Net of the order's own discount (promo, voucher, member...): a line total is price x quantity, before it.
    gallonSalesIdr: live.reduce((s, r) => {
      const net = r.subtotal > 0 ? Math.max(0, (r.subtotal - r.discount) / r.subtotal) : 1;
      return s + net * r.items.reduce((t, i) => t + (i.isGallon ? i.lineTotal : 0), 0);
    }, 0),
    gallonsSold: live.reduce((s, r) => s + gallonQty(r), 0),
  };
}

export interface SaveMeterReadingInput {
  depotId: string;
  date: string;
  actorId: string;
  authorization: string;
  openingM3?: number;
  closingM3?: number;
  sourceOpeningM3?: number;
  sourceClosingM3?: number;
  /** #24: 0..100, same partial-upsert shape as the dial readings above. Range is DTO-validated. */
  openingTankPct?: number;
  closingTankPct?: number;
  note?: string;
  /** Owner decision 2026-11-20: required when `date` is a previous day. */
  correctionReason?: string;
}

const TANK_HISTORY_DAYS = 7;

/**
 * Depot water-meter reconciliation. The operator writes the dial twice a day; this
 * compares the water that left the plant against the litres the day's recorded
 * sales account for, and raises one ops alert per day when the gap is too wide.
 *
 * The sales side deliberately reuses report.service's own `gallonQty`/`isDelivered`
 * and the same WIB day window as `depotDaily`, so the two screens can never disagree
 * about what "today" or "a galon" means.
 */
@Injectable()
export class MeterService {
  /** Depots per METER_READINGS report; the same ceiling `report-table` uses elsewhere. */
  private static readonly TABLE_ROWS = 5000;
  private readonly logger = new Logger(MeterService.name);

  constructor(
    @Inject(ORDER_TOKENS.MeterReadingRepository)
    private readonly readings: MeterReadingRepository,
    @Inject(ORDER_TOKENS.OrderRepository) private readonly orders: OrderRepository,
    @Inject(ORDER_TOKENS.Notification) private readonly notifications: NotificationPort,
    private readonly config: OrderConfigService,
    // Only the scheduled report names depots; optional so a build with four args still works.
    @Optional()
    @Inject(ORDER_TOKENS.DepotDirectory)
    private readonly depotDirectory?: DepotDirectoryPort,
    // The corrector's name on a corrected day; optional, the note then has no name.
    @Optional()
    @Inject(ORDER_TOKENS.AccountNames)
    private readonly accountNames?: AccountNamesPort,
  ) {}

  /** "2026-12-20" as "20 Desember 2026"; a calendar day, so read in UTC (no zone shift). */
  private static dayInWords(day: string): string {
    const at = new Date(`${day}T00:00:00.000Z`);
    if (Number.isNaN(at.getTime())) return day;
    return new Intl.DateTimeFormat('id-ID', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(at);
  }

  /** Today's WIB calendar day (the default end of the history window). */
  today(now: Date = new Date()): string {
    return localDayKey(now, this.config.businessTimeZone);
  }

  /**
   * HD-15: the water through each depot's meter over WIB days `from`..`to` inclusive, for
   * volume-based maintenance, one answer per range in the order asked. Only a CLOSED day counts,
   * as closing minus opening; a day with no closing, or a closing below its opening (a typo or a
   * replaced meter), adds nothing and is not a reading day, so the caller sees how many days the
   * figure rests on. One read per depot, covering its earliest `from` to its latest `to`, summed
   * per range in memory: a network sweep is one query per depot, never one per range.
   */
  async volumes(
    ranges: ReadonlyArray<{ depotId: string; from: string; to: string }>,
  ): Promise<Array<{ m3: number; readingDays: number; spanDays: number }>> {
    const span = (r: { from: string; to: string }): number =>
      r.from > r.to ? 0 : (Date.parse(`${r.to}T00:00:00.000Z`) - Date.parse(`${r.from}T00:00:00.000Z`)) / 86_400_000 + 1;
    const live = ranges.filter((r) => r.from <= r.to);
    const depots = [...new Set(live.map((r) => r.depotId))];
    const rowsOf = new Map<string, Awaited<ReturnType<MeterReadingRepository['listForRange']>>>();
    for (const depotId of depots) {
      const mine = live.filter((r) => r.depotId === depotId);
      const from = mine.reduce((a, r) => (r.from < a ? r.from : a), mine[0].from);
      const to = mine.reduce((a, r) => (r.to > a ? r.to : a), mine[0].to);
      rowsOf.set(depotId, await this.readings.listForRange(depotId, from, to));
    }
    return ranges.map((r) => {
      const spanDays = span(r);
      if (spanDays === 0) return { m3: 0, readingDays: 0, spanDays };
      const used = (rowsOf.get(r.depotId) ?? []).filter(
        (x) => x.date >= r.from && x.date <= r.to && x.closingM3 !== null && x.closingM3 >= x.openingM3,
      );
      const m3 = used.reduce((sum, x) => sum + (x.closingM3! - x.openingM3), 0);
      return { m3: Math.round(m3 * 1000) / 1000, readingDays: used.length, spanDays };
    });
  }

  /** The WIB day key `n` days before the day key `day`. */
  dayKeyBefore(day: string, n: number): string {
    const tz = this.config.businessTimeZone;
    return localDayKey(addLocalDays(dayStartUtc(day, tz), -n, tz), tz);
  }

  /**
   * The METER_READINGS scheduled report: per depot with a reading in the window, built from
   * `history()` — the same reconciliation the meter screen draws, so the file cannot disagree
   * with it about litres, variance or RO recovery.
   *
   * The window arrives as instants (WIB midnights); readings are keyed by local day, so both
   * ends are converted to day keys and `to` is exclusive like every other report window.
   */
  async reportTable(range: { from?: Date; to?: Date }): Promise<ReportTable> {
    const tz = this.config.businessTimeZone;
    const from = range.from ? localDayKey(range.from, tz) : '2000-01-01';
    const to = range.to
      ? localDayKey(new Date(range.to.getTime() - 1), tz)
      : localDayKey(new Date(), tz);
    const cap = MeterService.TABLE_ROWS;
    const ids = from > to ? [] : await this.readings.depotIdsWithReadings(from, to, cap + 1);
    const names = new Map(
      ((await this.depotDirectory?.listContacts()) ?? []).map((d) => [d.id, d.name]),
    );

    const rows: ReportTable['rows'] = [];
    for (const depotId of ids.slice(0, cap)) {
      const days = await this.history(depotId, from, to);
      const sum = (pick: (r: MeterHistoryRow) => number | null): number | null => {
        const vals = days.map(pick).filter((v): v is number => v !== null);
        return vals.length === 0 ? null : Math.round(vals.reduce((s, v) => s + v, 0));
      };
      const yields = days.map((r) => r.roYieldPct).filter((v): v is number => v !== null);
      const iso = (day: string): string => dayStartUtc(day, tz).toISOString();
      rows.push([
        names.get(depotId) ?? depotId,
        days.length,
        iso(days[0].day),
        iso(days[days.length - 1].day),
        sum((r) => r.meterLiters),
        sum((r) => r.soldLiters),
        sum((r) => r.varianceLiters),
        yields.length === 0
          ? null
          : Math.round((yields.reduce((s, v) => s + v, 0) / yields.length) * 10) / 10,
      ]);
    }
    return {
      columns: [
        { key: 'depot', label: 'Depot', type: 'text' },
        { key: 'readingDays', label: 'Hari ada bacaan', type: 'int' },
        { key: 'firstReading', label: 'Bacaan pertama', type: 'date' },
        { key: 'lastReading', label: 'Bacaan terakhir', type: 'date' },
        { key: 'meterLiters', label: 'Air lewat meter (L)', type: 'int' },
        { key: 'soldLiters', label: 'Air terjual (L)', type: 'int' },
        { key: 'varianceLiters', label: 'Selisih meter vs jual (L)', type: 'int' },
        { key: 'roYieldPct', label: 'Rata-rata RO recovery (%)', type: 'percent' },
      ],
      rows,
      truncated: ids.length > cap,
    };
  }

  /**
   * Partial upsert: the morning call carries `openingM3`, the evening one `closingM3`.
   * Validation runs against the merged row, not the patch, so an evening write is
   * still checked against the morning number it never sent.
   */
  /**
   * CA-2-53: an upsert on [depotId, date], so a second operator saving the same day used to
   * replace the first one's readings. A caller editing a day that already has readings must
   * say which version it read; the first save of a day has nothing to lose.
   */
  async save(
    input: SaveMeterReadingInput,
    seenUpdatedAt?: string,
  ): Promise<MeterReconciliationWithTank> {
    const existing = await this.readings.findForDate(input.depotId, input.date);
    const opening = input.openingM3 ?? existing?.openingM3 ?? null;
    if (opening === null) {
      throw new MeterReadingNotOpenedError();
    }
    const closing = input.closingM3 ?? existing?.closingM3 ?? null;
    if (closing !== null && closing < opening) {
      throw new MeterReadingBackwardsError('produksi');
    }
    const sourceOpening = input.sourceOpeningM3 ?? existing?.sourceOpeningM3 ?? null;
    const sourceClosing = input.sourceClosingM3 ?? existing?.sourceClosingM3 ?? null;
    if (sourceOpening !== null && sourceClosing !== null && sourceClosing < sourceOpening) {
      throw new MeterReadingBackwardsError('air baku');
    }
    // Validation first, freshness second — the order the rest of this repo already uses
    // (`bonus-rule.service.ts`, `retention.service.ts`). "Your closing reading is below
    // your opening one" is a more useful answer than "reload the page", and a malformed
    // write is refused under either one.
    assertFresh(existing?.updatedAt ?? null, seenUpdatedAt);

    // Owner decision 2026-11-20: a previous day is corrected only with a reason, and the day
    // then says who corrected it, when and why. Today's own saves are the normal flow.
    const today = localDayKey(new Date(), this.config.businessTimeZone);
    let correctionReason: string | undefined;
    if (input.date < today) {
      correctionReason = input.correctionReason?.trim();
      if (!correctionReason || correctionReason.length < 4) throw new MeterCorrectionReasonRequiredError();
    }

    const patch: UpsertMeterReadingData = {
      depotId: input.depotId,
      date: input.date,
      actorId: input.actorId,
      ...(input.openingM3 !== undefined ? { openingM3: input.openingM3 } : {}),
      ...(input.closingM3 !== undefined ? { closingM3: input.closingM3 } : {}),
      ...(input.sourceOpeningM3 !== undefined ? { sourceOpeningM3: input.sourceOpeningM3 } : {}),
      ...(input.sourceClosingM3 !== undefined ? { sourceClosingM3: input.sourceClosingM3 } : {}),
      ...(input.openingTankPct !== undefined ? { openingTankPct: input.openingTankPct } : {}),
      ...(input.closingTankPct !== undefined ? { closingTankPct: input.closingTankPct } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(correctionReason !== undefined ? { correctionReason } : {}),
    };
    const saved = await this.readings.upsertForDate(patch);
    if (!saved) {
      throw new MeterReadingNotOpenedError();
    }

    const result = await this.reconcileWith(input.depotId, input.date, saved);
    await this.maybeAlert(result, saved, input.authorization);
    return result;
  }

  async reconcile(depotId: string, date: string): Promise<MeterReconciliationWithTank> {
    const reading = await this.readings.findForDate(depotId, date);
    return this.reconcileWith(depotId, date, reading);
  }

  /**
   * `reconcile`, with the names of who read the dial in the morning and in the evening: the
   * closing report prints both. A name that cannot be read is null, never the account id.
   */
  async reconcileNamed(
    depotId: string,
    date: string,
  ): Promise<MeterReconciliationWithTank & { openedByName: string | null; closedByName: string | null }> {
    const result = await this.reconcile(depotId, date);
    const nameOf = (id: string | null | undefined): Promise<string | null> =>
      id && this.accountNames ? this.accountNames.nameOf(id) : Promise.resolve(null);
    const [openedByName, closedByName] = await Promise.all([
      nameOf(result.reading?.openedBy),
      nameOf(result.reading?.closedBy),
    ]);
    return { ...result, openedByName, closedByName };
  }

  /**
   * Per-day rows for the history chart. Days with no reading are simply absent.
   *
   * The window is read ONCE and bucketed by day. It used to call `soldTotals` inside the
   * loop — one unbounded order read per day on the chart, 92 of them for a quarter, each
   * pulling that day's orders with the full item/history include (audit H-48).
   */
  async history(depotId: string, from: string, to: string): Promise<MeterHistoryRow[]> {
    const readings = await this.readings.listForRange(depotId, from, to);
    if (readings.length === 0) return [];

    // C2: a meter reading is taken by depot staff on a LOCAL day, so the sales compared
    // against it must be cut on the same day. `${day}T00:00:00Z` is midnight UTC — 07:00
    // WIB — so every order in the first seven hours of the day landed on the day before,
    // and the variance alert fired at both ends of it.
    const tz = this.config.businessTimeZone;
    const windowStart = dayStartUtc(from, tz);
    const windowEnd = addLocalDays(dayStartUtc(to, tz), 1, tz);
    const byDay = new Map<string, OrderRecord[]>();
    for (const order of await this.orders.ordersForDepot(depotId, {
      from: windowStart,
      to: windowEnd,
    })) {
      const day = localDayKey(order.createdAt, tz);
      const bucket = byDay.get(day);
      if (bucket) bucket.push(order);
      else byDay.set(day, [order]);
    }

    const rows: MeterHistoryRow[] = [];
    for (const reading of readings) {
      const totals = totalsFrom(byDay.get(reading.date) ?? []);
      const result = reconcile({
        depotId,
        date: reading.date,
        reading,
        totals,
        referenceVolumeMl: this.config.meterReferenceVolumeMl(depotId),
        toleranceLiters: this.config.meterVarianceToleranceLiters(depotId),
      });
      rows.push({
        day: reading.date,
        meterLiters: result.meterLiters,
        soldLiters: result.soldLiters,
        varianceLiters: result.varianceLiters,
        varianceGallons: result.varianceGallons,
        varianceIdr: result.varianceIdr,
        sourceLiters: reading.sourceOpeningM3 === null ? null : litersBetween(reading.sourceOpeningM3, reading.sourceClosingM3),
        roYieldPct: result.roYieldPct,
      });
    }
    return rows;
  }

  private async reconcileWith(
    depotId: string,
    date: string,
    reading: MeterReading | null,
  ): Promise<MeterReconciliationWithTank> {
    const result = reconcile({
      depotId,
      date,
      reading,
      totals: await this.soldTotals(depotId, date),
      referenceVolumeMl: this.config.meterReferenceVolumeMl(depotId),
      toleranceLiters: this.config.meterVarianceToleranceLiters(depotId),
    });
    const [tank, correctedByName] = await Promise.all([
      this.tankStatus(depotId, reading),
      reading?.correctedBy && this.accountNames
        ? this.accountNames.nameOf(reading.correctedBy)
        : Promise.resolve(null),
    ]);
    return { ...result, tank, correctedByName };
  }

  /**
   * #24: the latest % reading turned into litres and a rough time-to-empty, using the
   * depot's own trailing consumption rather than a guessed rate.
   */
  private async tankStatus(depotId: string, reading: MeterReading | null): Promise<TankStatus> {
    const levelPct = reading?.closingTankPct ?? reading?.openingTankPct ?? null;
    const capacityLiters = this.config.meterTankCapacityLiters(depotId);
    const avgDailyLiters = await this.avgDailyLiters(depotId, reading?.date ?? null);
    return tankStatus(levelPct, capacityLiters, avgDailyLiters);
  }

  /** Trailing window ending on the reading's own day — "recent", not "ever". */
  private async avgDailyLiters(
    depotId: string,
    throughDate: string | null,
  ): Promise<number | null> {
    if (throughDate === null) return null;
    const tz = this.config.businessTimeZone;
    const from = localDayKey(
      addLocalDays(dayStartUtc(throughDate, tz), -(TANK_HISTORY_DAYS - 1), tz),
      tz,
    );
    const rows = (await this.history(depotId, from, throughDate)).filter(
      (r) => r.meterLiters !== null,
    );
    if (rows.length === 0) return null;
    const total = rows.reduce((s, r) => s + (r.meterLiters as number), 0);
    return Math.round((total / rows.length) * 100) / 100;
  }

  /**
   * The sales side of one WIB day, from the same rows `depotDaily` reads.
   * CANCELLED orders are excluded there and here.
   */
  private async soldTotals(depotId: string, date: string): Promise<SoldTotals> {
    const tz = this.config.businessTimeZone;
    const from = dayStartUtc(date, tz);
    const to = addLocalDays(from, 1, tz);
    return totalsFrom(await this.orders.ordersForDepot(depotId, { from, to }));
  }

  /**
   * One alert per depot-day. `alertedAt` is the guard: an operator who corrects a
   * mistyped dial and saves again must not fire a second alert for the same day.
   * Fails OPEN like every other notification here — a reading is never rejected
   * because its alert could not be delivered.
   */
  private async maybeAlert(
    result: MeterReconciliation,
    reading: MeterReading,
    authorization: string,
  ): Promise<void> {
    if (!result.overTolerance || reading.alertedAt !== null) {
      return;
    }
    const phone = this.config.alertPhone;
    if (!phone) {
      this.logger.debug(`Meter variance alert skipped for ${reading.depotId} (alerting disabled)`);
      return;
    }
    try {
      // Staff read this: the depot by name and the day in words, never an id or "2026-12-20".
      const depotName = ((await this.depotDirectory?.listContacts()) ?? []).find(
        (d) => d.id === reading.depotId,
      )?.name;
      await this.notifications.notify(
        'METER_VARIANCE',
        phone,
        {
          depot: depotName ?? '(nama depot tidak terbaca)',
          date: MeterService.dayInWords(reading.date),
          variance: String(result.varianceLiters),
          gallons: String(result.varianceGallons),
        },
        null,
        authorization,
        // The depot id is what makes crm push this to the depot's STAFF; without it the alert
        // reached the ops number and the feed, never a device.
        reading.depotId,
      );
      await this.readings.markAlerted(reading.depotId, reading.date);
    } catch (error) {
      this.logger.warn(`Meter variance alert skipped: ${(error as Error).message}`);
    }
  }
}
