import { BadRequestException, Inject, Injectable } from '@nestjs/common';

import { addLocalDays, dayStartUtc } from '@hydromart/platform';

import { DepotConfigService } from '../../config/depot-config.service';
import { CashDay, composeCashDay } from '../../domain/cash-day';
import { courierFees } from '../../domain/closing';
import { DepotNotFoundError } from '../../domain/errors';
import { CashDaySourcesPort } from '../ports/cash-day-sources.port';
import { ClosingSourcesPort } from '../ports/closing-sources.port';
import { DepotRepository } from '../ports/depot.repository';
import { DEPOT_TOKENS } from '../tokens';

/**
 * The cash book's day for one depot: what its sales brought in, what its approvals took out,
 * and what is left to hand in. See `domain/cash-day.ts` for the figures.
 *
 * Computed on every read, never stored: a claim approved a minute ago is in the next answer.
 */
@Injectable()
export class CashDayService {
  constructor(
    @Inject(DEPOT_TOKENS.DepotRepository) private readonly depots: DepotRepository,
    @Inject(DEPOT_TOKENS.CashDaySources) private readonly sources: CashDaySourcesPort,
    private readonly config: DepotConfigService,
    @Inject(DEPOT_TOKENS.ClosingSources) private readonly closing: ClosingSourcesPort,
  ) {}

  /**
   * `withCourierFees` (owner decision 2026-12-30): count the ongkir paid to couriers in cash as
   * money out, as the closing report does, from the same notas. Off by default so the cash book
   * screen that does not ask for it keeps the answer it was built on.
   */
  async day(requestedDepotId: string, date: string, withCourierFees = false): Promise<CashDay> {
    // A uuid is accepted in either case, and the database matches it in either case. But
    // payment-service's rows carry the id as stored (lower case) and are matched to the depot as
    // text, so an id typed in capitals would find the depot, match none of its sales, and answer
    // "nothing was sold" as a figure.
    const depotId = requestedDepotId.toLowerCase();
    if (!(await this.depots.exists(depotId))) {
      throw new DepotNotFoundError();
    }
    const { from, to } = this.window(date);
    const [collected, claims, kasbon, sales] = await Promise.all([
      this.sources.collected(depotId, from, to),
      this.sources.approvedClaims(depotId, from, to),
      this.sources.approvedKasbon(depotId, from, to),
      withCourierFees ? this.closing.sales(depotId, date) : Promise.resolve(null),
    ]);
    if (!withCourierFees) return composeCashDay(depotId, date, { collected, claims, kasbon });
    // Asked for and the notas could not be read: null, so "Keluar" goes unknown, never "no ongkir".
    return composeCashDay(depotId, date, {
      collected,
      claims,
      kasbon,
      courierFees: sales ? courierFees(sales.notas) : null,
    });
  }

  /**
   * The business day as an instant window, half-open (H-16): `${date}T00:00:00.000Z` is 07:00
   * WIB, so a UTC window would put a depot's first seven hours into the day before.
   *
   * The date must be a real calendar day. `2026-02-30` parses (as 2 March) and would answer
   * with another day's money under the date that was asked for.
   */
  private window(date: string): { from: Date; to: Date } {
    const parsed = new Date(`${date}T00:00:00.000Z`);
    // tz-ok: a day key parsed as UTC midnight and read back as UTC is a pure calendar round trip
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      throw new BadRequestException('Tanggal tidak valid (pakai YYYY-MM-DD).');
    }
    const tz = this.config.businessTimeZone;
    const from = dayStartUtc(date, tz);
    return { from, to: addLocalDays(from, 1, tz) };
  }
}
