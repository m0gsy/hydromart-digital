import { BadRequestException, Inject, Injectable } from '@nestjs/common';

import {
  AccountNameResolver,
  AuthenticatedUser,
  addLocalDays,
  assertDepotAccess,
  dayStartUtc,
} from '@hydromart/platform';

import { DepotConfigService } from '../../config/depot-config.service';
import { ClosingInputs, ClosingReport, composeClosing } from '../../domain/closing';
import { DepotNotFoundError } from '../../domain/errors';
import { CashDaySourcesPort } from '../ports/cash-day-sources.port';
import { ClosingSourcesPort } from '../ports/closing-sources.port';
import { DAILY_CLOSE_REPOSITORY, DailyCloseRepository } from '../ports/daily-close.repository';
import { DepotRepository } from '../ports/depot.repository';
import { GallonIssueRepository } from '../ports/gallon-issue.repository';
import { GallonReturnRepository } from '../ports/gallon-return.repository';
import { DEPOT_TOKENS } from '../tokens';
import { closingPdf } from './closing-pdf';

/** What the closing screen reads for one depot-day. */
export interface ClosingView {
  /** True: the report frozen when the day was closed. False: composed now from the sources. */
  frozen: boolean;
  /** The day's close as it stands. Null while the day is open, or open again after a reopen. */
  close: { closedAt: string; closedByName: string | null } | null;
  report: ClosingReport;
}

/**
 * The business day as an instant window, half-open: `${date}T00:00:00.000Z` is 07:00 WIB, so a
 * UTC window would put a depot's first seven hours into the day before. The date must be a real
 * calendar day: `2026-02-30` parses (as 2 March) and would answer with another day's money.
 */
export function businessDayWindow(date: string, timeZone: string): { from: Date; to: Date } {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  // tz-ok: a day key parsed as UTC midnight and read back as UTC is a pure calendar round trip
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new BadRequestException('Tanggal tidak valid (pakai YYYY-MM-DD).');
  }
  const from = dayStartUtc(date, timeZone);
  return { from, to: addLocalDays(from, 1, timeZone) };
}

/**
 * The nightly closing report for one depot-day (spec 2026-12-30-closing-report-design.md): reads
 * every source in parallel and hands them to `composeClosing`, which owns the arithmetic.
 *
 * A closed day answers the report frozen at its close. An open day is composed on every read.
 */
@Injectable()
export class ClosingService {
  /** How many earlier closes the opening stock looks back over: a month of nights. */
  static readonly STOCK_LOOKBACK = 31;

  constructor(
    @Inject(DEPOT_TOKENS.DepotRepository) private readonly depots: DepotRepository,
    @Inject(DEPOT_TOKENS.CashDaySources) private readonly cash: CashDaySourcesPort,
    @Inject(DEPOT_TOKENS.ClosingSources) private readonly sources: ClosingSourcesPort,
    @Inject(DAILY_CLOSE_REPOSITORY) private readonly closes: DailyCloseRepository,
    @Inject(DEPOT_TOKENS.GallonReturnRepository) private readonly returns: GallonReturnRepository,
    @Inject(DEPOT_TOKENS.GallonIssueRepository) private readonly issues: GallonIssueRepository,
    @Inject(DEPOT_TOKENS.AccountNames) private readonly accountNames: AccountNameResolver,
    private readonly config: DepotConfigService,
  ) {}

  /** What the screen shows: the frozen report of a closed day, otherwise the day as it stands. */
  async view(user: AuthenticatedUser, depotId: string, date: string): Promise<ClosingView> {
    assertDepotAccess(user, depotId);
    const [record, frozen] = await Promise.all([
      this.closes.find(depotId, date),
      this.closes.findClosing(depotId, date),
    ]);
    const closed = record !== null && record.reopenedAt === null;
    const close = closed
      ? {
          closedAt: record.closedAt.toISOString(),
          closedByName: (await this.accountNames([record.closedBy])).get(record.closedBy) ?? null,
        }
      : null;
    // A day reopened by head office is open again: its old report no longer stands, so it is
    // composed afresh. So is a day closed before the report existed, which has none to show.
    if (closed && frozen) return { frozen: true, close, report: frozen.report };
    return { frozen: false, close, report: await this.compose(depotId, date, null) };
  }

  /** The same view as a printable sheet: nothing on the paper the screen does not show. */
  async pdf(user: AuthenticatedUser, depotId: string, date: string): Promise<Buffer> {
    const view = await this.view(user, depotId, date);
    return closingPdf({ report: view.report, close: view.close, timeZone: this.config.businessTimeZone });
  }

  /**
   * The report as the sources stand right now. `inputs` is what the person closing typed; null
   * for a read of an open day.
   */
  async compose(requestedDepotId: string, date: string, inputs: ClosingInputs | null): Promise<ClosingReport> {
    // Lower case, as the cash book does: payment rows carry the id as stored and are matched as text.
    const depotId = requestedDepotId.toLowerCase();
    const depot = await this.depots.findById(depotId, false);
    if (!depot) throw new DepotNotFoundError();
    const { from, to } = businessDayWindow(date, this.config.businessTimeZone);

    const [sales, money, refunds, claims, kasbon, pendingClaims, pendingKasbon, courierDeposits, returned, issued, openingStock] =
      await Promise.all([
        this.sources.sales(depotId, date),
        this.sources.money(depotId, from, to),
        this.sources.refunds(depotId, from, to),
        this.cash.approvedClaims(depotId, from, to),
        this.cash.approvedKasbon(depotId, from, to),
        this.sources.pendingClaims(depotId),
        this.sources.pendingKasbon(depotId),
        this.sources.courierDeposits(depotId, from, to),
        this.returns.gallonsInRange(depotId, from, to),
        this.issues.issuedInRange(depotId, from, to),
        this.closes.stockCountsBefore(depotId, date, ClosingService.STOCK_LOOKBACK),
      ]);

    // Asked only about the day's own buyers, and only once the day's notas are known.
    const buyers = [...new Set((sales?.notas ?? []).filter((n) => n.countsAsSale).map((n) => n.customerId))];
    const [agenIds, names] = await Promise.all([
      sales ? this.sources.agenAmong(buyers) : Promise.resolve<string[]>([]),
      this.accountNames(
        [
          ...(claims ?? []).flatMap((c) => [c.courierId, c.reviewedBy]),
          ...(kasbon ?? []).map((k) => k.decidedBy),
          // A courier who only hands in yesterday's cash today is on no nota, so nothing names
          // them; and a nota whose courier order-service could not name is asked about again.
          ...(courierDeposits ?? []).map((d) => d.driverId),
          ...(sales?.notas ?? []).filter((n) => !n.driverName).map((n) => n.driverId),
        ].filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    ]);

    return composeClosing(
      depotId,
      date,
      {
        depotName: depot.name,
        sales,
        money,
        refunds,
        claims,
        kasbon,
        pendingClaims,
        pendingKasbon,
        agenIds,
        courierDeposits,
        gallons: { returned: returned.gallons, damaged: returned.damaged, issued },
        names: Object.fromEntries(names),
        openingStock,
      },
      inputs,
    );
  }
}
