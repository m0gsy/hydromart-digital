import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';

import { localDayKey } from '@hydromart/platform';

import { DepotConfigService } from '../../config/depot-config.service';
import { ClosingNotifierPort } from '../ports/closing-notifier.port';
import { ClosingSourcesPort } from '../ports/closing-sources.port';
import { DAILY_CLOSE_REPOSITORY, DailyCloseRepository } from '../ports/daily-close.repository';
import { DEPOT_TOKENS } from '../tokens';
import { businessDayWindow } from './closing.service';
import { DepotService } from './depot.service';

/** The demo depot (app store review) sells to nobody who could close it. */
const DEMO_CODE = /^DEMO-/i;

/**
 * The 22:00 WIB reminder (owner decision 30 Dec 2026): every active depot that sold today and has
 * not closed its day is named to crm. A depot head office reopened and nobody closed again is open.
 */
@Injectable()
export class ClosingReminderService {
  constructor(
    private readonly depots: DepotService,
    @Inject(DEPOT_TOKENS.ClosingSources) private readonly sources: ClosingSourcesPort,
    @Inject(DAILY_CLOSE_REPOSITORY) private readonly closes: DailyCloseRepository,
    @Inject(DEPOT_TOKENS.ClosingNotifier) private readonly notifier: ClosingNotifierPort,
    private readonly config: DepotConfigService,
  ) {}

  /**
   * `depots` is how many were reminded. THROWS 503 when order-service cannot say who sold
   * ("could not ask" is never "nobody sold") and when crm did not take the list: sweep.sh sends a
   * request refused that quickly again, up to three more times, and reports the round failed if
   * none got through. crm keys every row on depot and day, so a repeat files nothing twice.
   */
  async remind(now = new Date()): Promise<{ ok: true; date: string; depots: number }> {
    const tz = this.config.businessTimeZone;
    const date = localDayKey(now, tz);
    const { from, to } = businessDayWindow(date, tz);
    const active = (await this.depots.listAllActive()).filter((d) => !DEMO_CODE.test(d.code));
    const sold = await this.sources.soldDepots(
      active.map((d) => d.id),
      from,
      to,
    );
    if (sold === null) throw new ServiceUnavailableException('The day\'s sales could not be read; retry');

    const open: { depotId: string; depotName: string }[] = [];
    for (const depot of active) {
      if (!sold.includes(depot.id)) continue;
      const close = await this.closes.find(depot.id, date);
      if (!close || close.reopenedAt) open.push({ depotId: depot.id, depotName: depot.name });
    }
    if (open.length === 0) return { ok: true, date, depots: 0 };
    if (!(await this.notifier.notClosed(date, open))) {
      throw new ServiceUnavailableException('The reminder could not be handed to crm; retry');
    }
    return { ok: true, date, depots: open.length };
  }
}
