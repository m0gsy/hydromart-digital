import { Inject, Injectable, Logger } from '@nestjs/common';

import { ExportStatus } from '../../domain/export';
import { renderTable, reportFileName } from '../../domain/report-file';
import { nextRunAfter, reportWindow } from '../../domain/report-window';
import { ExportLogRepository } from '../ports/export-log.repository';
import { ReportMailer } from '../ports/report-mailer.port';
import { ReportSourcePort } from '../ports/report-source.port';
import {
  ScheduledReportRecord,
  ScheduledReportRepository,
} from '../ports/scheduled-report.repository';
import { ADMIN_TOKENS } from '../tokens';

/** What one sweep tick got through. Reported to the caller and to the cron log. */
export interface ReportSweepResult {
  due: number;
  produced: number;
  failed: number;
  /**
   * J7: false when reports came due and none of them was produced.
   *
   * `failed` was counted and unread — `sweep.sh` refreshed the scheduler heartbeat on the
   * HTTP 200 alone, so an hour where every due report threw wrote the same green marker
   * as an hour with nothing due.
   */
  ok: boolean;
}

/**
 * Runs the scheduled reports that have come due (design 15c).
 *
 * This did not exist. The screen had full CRUD, `nextRunAt` was documented as "advisory
 * metadata for the future scheduler", and nothing ever produced a file — which is also why
 * `hq/exports` was permanently empty: nothing wrote an export log either.
 *
 * The file is stored on the export-log row (downloadable from `hq/exports`) and, when SMTP
 * is configured, mailed to `recipients` as an attachment. Mail is best-effort: it is never
 * allowed to fail a run, and an unconfigured transport is logged, not reported as sent.
 */
@Injectable()
export class ScheduledReportRunnerService {
  /**
   * Schedules per tick. Bounded like every other sweep here: a tick is a unit of progress,
   * and whatever is not reached stays due for the next one.
   */
  private static readonly MAX_PER_SWEEP = 10;
  /**
   * How long a claimed schedule stays out of the due list. Comfortably above one render + send;
   * if a run dies, the schedule comes due again after this rather than being lost.
   */
  private static readonly LEASE_MS = 15 * 60_000;
  private readonly logger = new Logger(ScheduledReportRunnerService.name);

  constructor(
    @Inject(ADMIN_TOKENS.ScheduledReportRepository)
    private readonly schedules: ScheduledReportRepository,
    @Inject(ADMIN_TOKENS.ExportLogRepository) private readonly logs: ExportLogRepository,
    @Inject(ADMIN_TOKENS.ReportSource) private readonly source: ReportSourcePort,
    @Inject(ADMIN_TOKENS.ReportMailer) private readonly mailer: ReportMailer,
  ) {}

  async runDue(now = new Date()): Promise<ReportSweepResult> {
    const due = await this.schedules.findDue(now, ScheduledReportRunnerService.MAX_PER_SWEEP);
    const result: ReportSweepResult = { due: due.length, produced: 0, failed: 0, ok: true };

    for (const schedule of due) {
      // Claim before producing anything: another runner holding the same due row would
      // otherwise render the same file and email it to the same people a second time.
      const claimed = await this.schedules.claimRun(
        schedule.id,
        schedule.nextRunAt,
        new Date(now.getTime() + ScheduledReportRunnerService.LEASE_MS),
      );
      if (!claimed) continue;
      const outcome = await this.runOne(schedule, now);
      if (outcome.ok) result.produced += 1;
      else result.failed += 1;
      /*
       * `lastRunAt` is stamped whether it worked or not — deliberately, so a schedule that
       * fails every tick does not become a hot loop re-running every minute.
       *
       * CA-2-66: which is exactly why the outcome has to be stamped BESIDE it. Without
       * that, head office saw a fresh timestamp every Monday and had no way to learn the
       * file had not been produced for a month. The runner has always known; there was
       * nowhere on the schedule to write the answer down.
       */
      await this.schedules.update(schedule.id, {
        lastRunAt: now,
        lastRunOk: outcome.ok,
        lastError: outcome.error,
        nextRunAt: nextRunAfter(schedule.cadence, now),
      });
    }
    result.ok = result.failed === 0 || result.produced > 0;
    return result;
  }

  private async runOne(
    schedule: ScheduledReportRecord,
    now: Date,
  ): Promise<{ ok: boolean; error: string | null }> {
    const { from, to } = reportWindow(schedule.cadence, now);
    // Everybody the file goes to (F-015): this row is the only record of who received it.
    const sentTo = schedule.recipients.join(', ') || 'scheduler';
    try {
      // The period before this one, for the revenue datasets' comparison columns: the window a
      // run at `from` would have reported on.
      const previous = reportWindow(schedule.cadence, from);
      const table = await this.source.tableFor(schedule.dataset, from, to, previous);
      const content = await renderTable(table, schedule.format, schedule.name);
      const fileName = reportFileName(schedule.name, from, schedule.format);
      await this.logs.create({
        dataset: schedule.dataset,
        requestedByEmail: sentTo,
        format: schedule.format,
        rowCount: table.rows.length,
        status: ExportStatus.DONE,
        content,
        fileName,
      });
      // Fail-open: the mailer never throws and a failed send does not fail the run — the
      // file is already stored and downloadable from `hq/exports`.
      if (schedule.recipients.length > 0) {
        await this.mailer.send({ to: schedule.recipients, subject: schedule.name, fileName, content });
      }
      return { ok: true, error: null };
    } catch (error) {
      // The failure is RECORDED, not swallowed. An unreachable service would otherwise
      // produce an empty spreadsheet, and an empty revenue report reads as a quiet month
      // rather than as an outage — the one confusion this whole feature exists to avoid.
      this.logger.warn(`scheduled report ${schedule.id} failed: ${(error as Error).message}`);
      await this.logs.create({
        dataset: schedule.dataset,
        requestedByEmail: sentTo,
        format: schedule.format,
        rowCount: null,
        status: ExportStatus.FAILED,
      });
      // Truncated: this is a screen label, not a stack trace, and an unbounded message
      // from a third party has no business being stored whole.
      return { ok: false, error: (error as Error).message.slice(0, 500) };
    }
  }
}
