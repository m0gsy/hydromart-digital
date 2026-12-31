import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';

import {
  AuthenticatedUser,
  addLocalDays,
  assertDepotAccess,
  dayStartUtc,
  parkAuditBefore,
} from '@hydromart/platform';

import { DepotConfigService } from '../../config/depot-config.service';

import { CashDirection } from '../../domain/cashbook';
import { ClosingReport, StockItem } from '../../domain/closing';
import { DepotNotFoundError } from '../../domain/errors';
import { CashbookRepository } from '../ports/cashbook.repository';
import { CashierShiftRepository } from '../ports/cashier-shift.repository';
import { ClosedNotice, ClosingNotifierPort } from '../ports/closing-notifier.port';
import { COURIER_COD_PORT, CourierCodPort } from '../ports/courier-cod.port';
import {
  DAILY_CLOSE_REPOSITORY,
  DailyCloseRecord,
  DailyCloseRepository,
} from '../ports/daily-close.repository';
import {
  MONTHLY_CLOSE_REPOSITORY,
  MonthlyCloseRepository,
} from '../ports/monthly-close.repository';
import { DepotRepository } from '../ports/depot.repository';
import { DEPOT_TOKENS } from '../tokens';
import { ClosingService } from './closing.service';

/**
 * What the person closing the day types on the closing screen (owner decision 2026-12-30): the
 * cash they hand in and the physical stock count. The evening meter reading travels through
 * order-service's own meter route, and the note is the close's own.
 */
export interface CloseInputs {
  depositedCashIdr: number;
  stock: { item: StockItem; counted?: number | null; received?: number | null }[];
  /**
   * The cash to hand in as the screen showed it when the person pressed close. Absent from a
   * client that does not send it; then the close is judged on the sheet composed now alone.
   */
  seenExpectedIdr?: number | null;
}

/** The shortest note that explains a difference: long enough to be a word, not a full stop. */
const MIN_DIFFERENCE_NOTE = 4;

/** A closed day, plus what has happened to it since. */
export interface DailyCloseView {
  close: DailyCloseRecord | null;
  /**
   * Cashbook entries recorded AFTER the close but dated inside the closed day — a courier
   * settling late, a correction typed the next morning. Reported rather than refused: the
   * money exists whether or not the book was shut, and a rejected entry would mean cash in
   * a drawer with no record at all.
   */
  lateEntries: number;
  lateAmountIdr: number;
}

/**
 * "Tutup buku": one depot declaring one day counted.
 *
 * The two halves of a depot's cash never met before this. Counter takings post themselves
 * into the cashbook when a cashier shift closes; courier COD lands in delivery-service as
 * each deposit is accepted. This is the place that adds them up, records who signed off,
 * and freezes the numbers as they stood.
 *
 * Snapshotted, not recomputed: the point of closing is to keep what was agreed, so a
 * later correction shows up as a difference instead of quietly rewriting history.
 */
@Injectable()
export class DailyCloseService {
  /** When a closing notice crm did not take is sent again: after a minute, then five more. */
  private static readonly NOTICE_RETRY_MS: readonly number[] = [60_000, 300_000];
  private readonly logger = new Logger(DailyCloseService.name);

  constructor(
    @Inject(DAILY_CLOSE_REPOSITORY) private readonly closes: DailyCloseRepository,
    @Inject(DEPOT_TOKENS.CashbookRepository) private readonly cashbook: CashbookRepository,
    @Inject(DEPOT_TOKENS.CashierShiftRepository) private readonly shifts: CashierShiftRepository,
    @Inject(DEPOT_TOKENS.DepotRepository) private readonly depots: DepotRepository,
    @Inject(COURIER_COD_PORT) private readonly cod: CourierCodPort,
    @Inject(MONTHLY_CLOSE_REPOSITORY) private readonly monthlyCloses: MonthlyCloseRepository,
    private readonly config: DepotConfigService,
    private readonly closing: ClosingService,
    @Optional()
    @Inject(DEPOT_TOKENS.ClosingNotifier)
    private readonly notifier?: ClosingNotifierPort,
  ) {}

  /** Refuses when `businessDate` falls inside a month this depot has already sealed. */
  private async assertMonthOpen(depotId: string, businessDate: string): Promise<void> {
    const sealing = await this.monthlyCloses.findSealing(depotId, businessDate);
    if (sealing) {
      throw new BadRequestException(
        `Bulan ${sealing.businessMonth} sudah ditutup. Buka bulan itu dulu untuk mengubah hari ${businessDate}.`,
      );
    }
  }

  /**
   * The day's window, in the business timezone (H-16).
   *
   * `${date}T00:00:00.000Z` is 07:00 WIB, so a UTC window put the first seven hours of a
   * depot's morning into the previous day's books and pulled the next morning's in. Here
   * that is worse than on a report: these totals are SNAPSHOTTED into `depot_daily_closes`
   * and never recomputed, so a wrong window freezes a wrong money total for good.
   */
  private window(businessDate: string): { from: Date; to: Date } {
    if (Number.isNaN(new Date(`${businessDate}T00:00:00.000Z`).getTime())) {
      throw new BadRequestException('Tanggal tidak valid (pakai YYYY-MM-DD).');
    }
    const tz = this.config.businessTimeZone;
    const from = dayStartUtc(businessDate, tz);
    return { from, to: addLocalDays(from, 1, tz) };
  }

  async get(
    user: AuthenticatedUser,
    depotId: string,
    businessDate: string,
  ): Promise<DailyCloseView> {
    assertDepotAccess(user, depotId);
    const close = await this.closes.find(depotId, businessDate);
    if (!close) {
      return { close: null, lateEntries: 0, lateAmountIdr: 0 };
    }
    const { from, to } = this.window(businessDate);
    const entries = await this.cashbook.listForDepot(depotId, { from, to });
    const late = entries.filter((e) => e.createdAt.getTime() > close.closedAt.getTime());
    return {
      close,
      lateEntries: late.length,
      lateAmountIdr: late.reduce(
        (sum, e) => sum + (e.direction === CashDirection.IN ? e.amountIdr : -e.amountIdr),
        0,
      ),
    };
  }

  /**
   * Close the day.
   *
   * Refused while a cashier shift is still open: the counter is still taking money into a
   * day somebody is declaring finished, and whatever it takes after this would land outside
   * the total that was signed off.
   */
  async close(
    user: AuthenticatedUser,
    depotId: string,
    businessDate: string,
    note: string | null,
    inputs: CloseInputs | null = null,
  ): Promise<DailyCloseRecord> {
    assertDepotAccess(user, depotId);
    const depot = await this.depots.findById(depotId, false);
    if (!depot) {
      throw new DepotNotFoundError();
    }
    const { from, to } = this.window(businessDate);
    // The totals are frozen here, so a day closed before it begins would freeze zeros.
    if (from.getTime() > Date.now()) {
      throw new BadRequestException(`Hari ${businessDate} belum terjadi, jadi belum bisa ditutup.`);
    }
    const existing = await this.closes.find(depotId, businessDate);
    if (existing && !existing.reopenedAt) {
      throw new BadRequestException('Hari ini sudah ditutup.');
    }
    await this.assertMonthOpen(depotId, businessDate);
    const open = await this.shifts.listOpen(depotId);
    if (open.length > 0) {
      throw new BadRequestException(
        `Masih ada ${open.length} shift kasir terbuka. Tutup shift dulu, baru buku harian.`,
      );
    }

    const typedNote = note?.trim() || null;
    /*
     * The closing report as it stands at this moment, with what was typed. It is stored whole
     * with the close: a later correction must show as a difference against the sheet somebody
     * signed off, never rewrite it.
     *
     * A close with no inputs comes from an app build from before the report (the controller lets
     * no other caller leave them out). It is accepted as it always was, so no depot is locked out; its report says the cash handed in
     * and the stock were not entered.
     */
    let report: ClosingReport | null;
    try {
      report = await this.closing.compose(depotId, businessDate, {
        depositedCashIdr: inputs?.depositedCashIdr ?? null,
        stock: (inputs?.stock ?? []).map((s) => ({
          item: s.item,
          counted: s.counted ?? null,
          received: s.received ?? null,
        })),
        note: typedNote,
      });
    } catch (error) {
      // With inputs the sheet is what is being signed: no sheet, no close.
      if (inputs) throw error;
      // A close without inputs worked before the report existed, and a report that cannot be
      // composed must not be what stops a depot closing its day. It closes with no sheet; the
      // screen composes one when somebody reads the day, and the log says what went wrong.
      this.logger.error(
        `Closing report for depot ${depotId} ${businessDate} could not be composed; the day is closed without it: ${(error as Error).message}`,
      );
      report = null;
    }
    if (inputs && report) DailyCloseService.assertClosable(report, typedNote, inputs.seenExpectedIdr);
    // Fails closed (see CourierCodPort): better no close than a total missing half its money.
    const cod = await this.cod.depositedInWindow(depotId, from, to);
    const entries = await this.cashbook.listForDepot(depotId, { from, to });
    // A cancelled takings row stays in the book; its reversal is a second (OUT) row pointing back.
    const reversedIds = new Set(entries.flatMap((e) => (e.reversesId ? [e.reversesId] : [])));
    const sum = (predicate: (e: (typeof entries)[number]) => boolean) =>
      entries.filter(predicate).reduce((total, e) => total + e.amountIdr, 0);

    const record = await this.closes.close({
      depotId,
      businessDate,
      closedBy: user.sub,
      cashInIdr: sum((e) => e.direction === CashDirection.IN),
      cashOutIdr: sum((e) => e.direction === CashDirection.OUT),
      konterIdr: sum(
        (e) =>
          e.direction === CashDirection.IN &&
          !e.reversesId &&
          !reversedIds.has(e.id) &&
          e.category.trim().toUpperCase() === 'KONTER',
      ),
      codDepositedIdr: cod.depositedIdr,
      codExpectedIdr: cod.expectedIdr,
      note: typedNote,
      closing: {
        expectedDepositIdr: report?.deposit.expectedIdr ?? null,
        depositedCashIdr: report?.deposit.depositedIdr ?? null,
        report,
      },
    });
    this.announce(depot, record, report);
    return record;
  }

  /**
   * Tells crm the day is closed. Deliberately not awaited: the close is written, and a slow or
   * broken notice must neither delay nor fail it.
   *
   * A notice crm did not take is sent again after a minute and after five more. Days are closed
   * in the evening, which is also when a deploy restarts the services; crm keys every row on the
   * close, so a notice that did arrive is not filed twice. A day closed with no sheet (the report
   * could not be composed) is still announced, with its figures unknown.
   */
  private announce(
    depot: { id: string; name: string },
    record: DailyCloseRecord,
    report: ClosingReport | null,
  ): void {
    const notifier = this.notifier;
    if (!notifier) return;
    const notice: ClosedNotice = {
      depotId: depot.id,
      depotName: depot.name,
      date: record.businessDate,
      closedAt: record.closedAt.toISOString(),
      gallons: report?.summary.gallonsSold ?? null,
      revenueIdr: report?.summary.revenueIdr ?? null,
      expectedIdr: report?.deposit.expectedIdr ?? null,
      depositedIdr: report?.deposit.depositedIdr ?? null,
    };
    const send = (laterMs: readonly number[]): void => {
      void Promise.resolve()
        .then(() => notifier.closed(notice))
        .then((sent) => {
          if (sent || laterMs.length === 0) return;
          // unref: a pending retry must not keep a stopping process alive.
          setTimeout(() => send(laterMs.slice(1)), laterMs[0]).unref();
        })
        .catch((e: Error) => this.logger.warn(`closing notice for ${depot.name} not sent: ${e.message}`));
    };
    send(DailyCloseService.NOTICE_RETRY_MS);
  }

  /**
   * What the closing screen's "Tutup hari" refuses. Only for a close that carries inputs: an
   * older app build sends none and closes as it always did.
   */
  private static assertClosable(
    report: ClosingReport,
    note: string | null,
    seenExpectedIdr: number | null | undefined,
  ): void {
    // No figure to hand in against: a source behind the cash formula could not be read.
    // Closing now would freeze "unknown" where the depot's cash should be.
    if (report.deposit.expectedIdr === null) {
      throw new ServiceUnavailableException(
        'Tunai yang harus disetor belum bisa dihitung karena ada data yang belum terbaca. Coba tutup lagi sebentar lagi.',
      );
    }
    // What is signed is this sheet, composed now. When the cash to hand in is no longer the
    // figure the person had on screen (a sale or an approved bon in the seconds between), they
    // would sign a difference they never saw: refuse, and the screen shows the new figure.
    if (seenExpectedIdr !== undefined && seenExpectedIdr !== null && seenExpectedIdr !== report.deposit.expectedIdr) {
      throw new ConflictException(
        'Tunai yang harus disetor berubah sejak layar ini dibuka. Lihat angka yang baru, lalu tutup lagi.',
      );
    }
    // Reached only by a request made by hand: the screen cannot send inputs without the cash.
    if (report.deposit.depositedIdr === null) {
      throw new BadRequestException('Uang yang disetor belum diisi.');
    }
    if (report.meter && report.meter.closingM3 === null) {
      throw new BadRequestException('Meter pagi sudah diisi tapi meter malam belum. Isi meter malam dulu.');
    }
    if (report.deposit.differenceIdr !== 0 && (note ?? '').length < MIN_DIFFERENCE_NOTE) {
      throw new BadRequestException(
        'Uang yang disetor berbeda dari yang harus disetor. Isi catatan alasannya dulu.',
      );
    }
  }

  /**
   * Reopen a closed day. HQ only (the route carries `dailyCloseReopen`), because a depot
   * that can reopen its own books can rewrite a total it already signed off.
   *
   * The row stays and is marked rather than deleted: who reopened it and when is exactly
   * the question anybody asks afterwards.
   */
  async reopen(depotId: string, businessDate: string, actorId: string): Promise<DailyCloseRecord> {
    const existing = await this.closes.find(depotId, businessDate);
    if (!existing) {
      throw new BadRequestException('Hari ini belum pernah ditutup.');
    }
    if (existing.reopenedAt) {
      return existing;
    }
    await this.assertMonthOpen(depotId, businessDate);
    // The figures that were sealed: reopening a day is how a closed book gets changed. The two
    // from the closing report go with them, because the next close replaces that report.
    const frozen = await this.closes.findClosing(depotId, businessDate);
    parkAuditBefore({
      closedBy: existing.closedBy,
      cashInIdr: existing.cashInIdr,
      cashOutIdr: existing.cashOutIdr,
      konterIdr: existing.konterIdr,
      codDepositedIdr: existing.codDepositedIdr,
      codExpectedIdr: existing.codExpectedIdr,
      expectedDepositIdr: frozen?.report.deposit.expectedIdr ?? null,
      depositedCashIdr: frozen?.report.deposit.depositedIdr ?? null,
    });
    return this.closes.reopen(depotId, businessDate, actorId);
  }
}
