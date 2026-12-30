import { ClosingReport, StockCount, StockItem } from '../../domain/closing';

export const DAILY_CLOSE_REPOSITORY = Symbol('DailyCloseRepository');

/** One depot's day, as recorded when somebody closed it. */
export interface DailyCloseRecord {
  id: string;
  depotId: string;
  /** 'YYYY-MM-DD' — a business day, not an instant. */
  businessDate: string;
  closedAt: Date;
  closedBy: string;
  cashInIdr: number;
  cashOutIdr: number;
  konterIdr: number;
  codDepositedIdr: number;
  codExpectedIdr: number;
  note: string | null;
  reopenedAt: Date | null;
  reopenedBy: string | null;
}

export interface CloseDayData {
  depotId: string;
  businessDate: string;
  closedBy: string;
  cashInIdr: number;
  cashOutIdr: number;
  konterIdr: number;
  codDepositedIdr: number;
  codExpectedIdr: number;
  note: string | null;
  /**
   * The closing report as it stood at this moment, with the two cash figures kept beside it as
   * columns so a month of closes can be summed without opening thirty reports.
   */
  closing: {
    expectedDepositIdr: number | null;
    depositedCashIdr: number | null;
    /** Null only for a close without inputs whose report could not be composed. */
    report: ClosingReport | null;
  };
}

/** A day's frozen closing report, with who closed it and whether the day has been reopened since. */
export interface FrozenClosing {
  report: ClosingReport;
  closedAt: Date;
  closedBy: string;
  reopenedAt: Date | null;
}

export interface DailyCloseRepository {
  find(depotId: string, businessDate: string): Promise<DailyCloseRecord | null>;
  /**
   * The report frozen when the day was last closed. Null when the day was never closed, or was
   * closed before the report existed. The record `find` answers never carries the report: it is
   * tens of kilobytes, and the screens that read a close do not show it.
   */
  findClosing(depotId: string, businessDate: string): Promise<FrozenClosing | null>;
  /**
   * Each stock item's count on the depot's most recent EARLIER close that holds one, with the
   * day of that close, looking back at most `limit` closes: the next night's opening stock.
   */
  stockCountsBefore(
    depotId: string,
    businessDate: string,
    limit: number,
  ): Promise<Partial<Record<StockItem, StockCount>>>;
  /**
   * Record the close. Upserts on (depot, day): closing a day that HQ reopened replaces the
   * snapshot and clears the reopen marks, rather than leaving two rows disagreeing about
   * the same day.
   */
  close(data: CloseDayData): Promise<DailyCloseRecord>;
  /** Mark a closed day open again. Only HQ reaches this. */
  reopen(depotId: string, businessDate: string, reopenedBy: string): Promise<DailyCloseRecord>;
  /**
   * Every CLOSED day (a reopened day is open again, so it is not one) whose business day falls
   * in [fromDay, toDayExclusive). Backs the monthly settlement variance.
   *
   * Day KEYS ('YYYY-MM-DD'), not instants: `businessDate` is a Postgres DATE and Postgres
   * compares a timestamp parameter with it as a timestamp, so a WIB-midnight instant (17:00Z the
   * day before) pulled the previous month's last day in and dropped this month's last day.
   */
  listForDepotRange(
    depotId: string,
    fromDay: string,
    toDayExclusive: string,
  ): Promise<DailyCloseRecord[]>;
}
