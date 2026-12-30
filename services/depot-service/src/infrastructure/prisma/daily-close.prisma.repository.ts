import { Injectable } from '@nestjs/common';

import { Prisma } from '../../../prisma/generated/client';
import {
  CloseDayData,
  DailyCloseRecord,
  DailyCloseRepository,
  FrozenClosing,
} from '../../application/ports/daily-close.repository';
import { ClosingReport, STOCK_ITEMS, StockCount, StockItem } from '../../domain/closing';
import { PrismaService } from './prisma.service';

/**
 * The columns a close record is made of. Named, not `*`: the frozen closing report sits on the
 * same row and is tens of kilobytes, and a list of a month's closes must not drag thirty along.
 */
const RECORD = {
  id: true,
  depotId: true,
  businessDate: true,
  closedAt: true,
  closedBy: true,
  cashInIdr: true,
  cashOutIdr: true,
  konterIdr: true,
  codDepositedIdr: true,
  codExpectedIdr: true,
  note: true,
  reopenedAt: true,
  reopenedBy: true,
} as const;

/** DB row -> record. `businessDate` goes back out as the 'YYYY-MM-DD' the caller sent. */
function toRecord(row: {
  id: string;
  depotId: string;
  businessDate: Date;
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
}): DailyCloseRecord {
  // tz-ok: businessDate is @db.Date — already the depot's local trading day.
  return { ...row, businessDate: row.businessDate.toISOString().slice(0, 10) };
}

@Injectable()
export class DailyClosePrismaRepository implements DailyCloseRepository {
  constructor(private readonly prisma: PrismaService) {}

  async find(depotId: string, businessDate: string): Promise<DailyCloseRecord | null> {
    const row = await this.prisma.depotDailyClose.findUnique({
      where: { depotId_businessDate: { depotId, businessDate: new Date(businessDate) } },
      select: RECORD,
    });
    return row ? toRecord(row) : null;
  }

  async findClosing(depotId: string, businessDate: string): Promise<FrozenClosing | null> {
    const row = await this.prisma.depotDailyClose.findUnique({
      where: { depotId_businessDate: { depotId, businessDate: new Date(businessDate) } },
      select: { closingReport: true, closedAt: true, closedBy: true, reopenedAt: true },
    });
    if (!row || row.closingReport === null) return null;
    return {
      // Written by `close` below from a ClosingReport, and by nothing else.
      report: row.closingReport as unknown as ClosingReport,
      closedAt: row.closedAt,
      closedBy: row.closedBy,
      reopenedAt: row.reopenedAt,
    };
  }

  async stockCountsBefore(
    depotId: string,
    businessDate: string,
    limit: number,
  ): Promise<Partial<Record<StockItem, StockCount>>> {
    // Only the report's `stock` array is read, not the report: a screen that opens asks for this
    // every time. Newest close first, so the first count met for an item is its latest one.
    // tz-ok: businessDate is a date column, already the depot's local trading day.
    const rows = await this.prisma.$queryRaw<{ stock: unknown; day: string }[]>(Prisma.sql`
      SELECT "closingReport"->'stock' AS stock, to_char("businessDate", 'YYYY-MM-DD') AS day
      FROM "depot_daily_closes"
      WHERE "depotId" = ${depotId}::uuid
        AND "businessDate" < ${businessDate}::date
        AND "closingReport" IS NOT NULL
      ORDER BY "businessDate" DESC
      LIMIT ${limit}`);
    const counts: Partial<Record<StockItem, StockCount>> = {};
    for (const { stock, day } of rows) {
      if (!Array.isArray(stock)) continue;
      for (const entry of stock as { item?: unknown; countedQty?: unknown }[]) {
        const item = STOCK_ITEMS.find((known) => known === entry?.item);
        if (!item || counts[item] !== undefined) continue;
        if (typeof entry.countedQty === 'number' && Number.isFinite(entry.countedQty)) {
          counts[item] = { qty: entry.countedQty, date: day };
        }
      }
    }
    return counts;
  }

  /**
   * Upsert, not insert: closing a day HQ reopened replaces the snapshot and clears the
   * reopen marks. Two rows for one day would be two answers to "what did this depot take".
   */
  async close(data: CloseDayData): Promise<DailyCloseRecord> {
    const businessDate = new Date(data.businessDate);
    const values = {
      closedAt: new Date(),
      closedBy: data.closedBy,
      cashInIdr: data.cashInIdr,
      cashOutIdr: data.cashOutIdr,
      konterIdr: data.konterIdr,
      codDepositedIdr: data.codDepositedIdr,
      codExpectedIdr: data.codExpectedIdr,
      note: data.note,
      expectedDepositIdr: data.closing.expectedDepositIdr,
      depositedCashIdr: data.closing.depositedCashIdr,
      // Replaced whole on a re-close: the report of a reopened day is the one of its last close.
      // A close that has no report clears the column, so an earlier close's sheet cannot be
      // read as this one's.
      closingReport:
        data.closing.report === null
          ? Prisma.DbNull
          : (data.closing.report as unknown as Prisma.InputJsonValue),
      reopenedAt: null,
      reopenedBy: null,
    };
    const row = await this.prisma.depotDailyClose.upsert({
      where: { depotId_businessDate: { depotId: data.depotId, businessDate } },
      create: { depotId: data.depotId, businessDate, ...values },
      update: values,
      select: RECORD,
    });
    return toRecord(row);
  }

  async reopen(
    depotId: string,
    businessDate: string,
    reopenedBy: string,
  ): Promise<DailyCloseRecord> {
    const row = await this.prisma.depotDailyClose.update({
      where: { depotId_businessDate: { depotId, businessDate: new Date(businessDate) } },
      data: { reopenedAt: new Date(), reopenedBy },
      select: RECORD,
    });
    return toRecord(row);
  }

  async listForDepotRange(
    depotId: string,
    fromDay: string,
    toDayExclusive: string,
  ): Promise<DailyCloseRecord[]> {
    const rows = await this.prisma.depotDailyClose.findMany({
      where: {
        depotId,
        businessDate: { gte: new Date(fromDay), lt: new Date(toDayExclusive) },
        reopenedAt: null,
      },
      orderBy: { businessDate: 'asc' },
      select: RECORD,
    });
    return rows.map(toRecord);
  }
}
