import { Prisma } from '../../prisma/generated/client';
import { ClosingReport } from '../../src/domain/closing';
import { DailyClosePrismaRepository } from '../../src/infrastructure/prisma/daily-close.prisma.repository';
import { GallonIssuePrismaRepository } from '../../src/infrastructure/prisma/gallon-issue.prisma.repository';

/*
 * Where the closing report is kept: on the day's close row, frozen whole when the day is closed
 * (spec docs/superpowers/specs/2026-12-30-closing-report-design.md). The report is tens of
 * kilobytes, so the reads that do not show it must not carry it.
 */

const RECORD_COLUMNS = [
  'id',
  'depotId',
  'businessDate',
  'closedAt',
  'closedBy',
  'cashInIdr',
  'cashOutIdr',
  'konterIdr',
  'codDepositedIdr',
  'codExpectedIdr',
  'note',
  'reopenedAt',
  'reopenedBy',
];
const row = {
  id: 'close-1',
  depotId: 'd1',
  businessDate: new Date('2026-12-27T00:00:00.000Z'),
  closedAt: new Date('2026-12-27T14:05:00.000Z'),
  closedBy: 'kd-1',
  cashInIdr: 465_000,
  cashOutIdr: 0,
  konterIdr: 465_000,
  codDepositedIdr: 240_000,
  codExpectedIdr: 240_000,
  note: null,
  reopenedAt: null,
  reopenedBy: null,
};
const report = { version: 1, date: '2026-12-27', stock: [] } as unknown as ClosingReport;

describe('DailyClosePrismaRepository: the frozen closing report', () => {
  const depotDailyClose = {
    findUnique: jest.fn(),
    findMany: jest.fn(async (_args: unknown) => [row]),
    upsert: jest.fn(async (_args: unknown) => row),
    update: jest.fn(async (_args: unknown) => row),
  };
  const $queryRaw = jest.fn();
  const repo = new DailyClosePrismaRepository({ depotDailyClose, $queryRaw } as never);

  beforeEach(() => jest.clearAllMocks());

  it('stores the report and the two cash figures with the close, and replaces them on a re-close', async () => {
    await repo.close({
      depotId: 'd1',
      businessDate: '2026-12-27',
      closedBy: 'kd-1',
      cashInIdr: 465_000,
      cashOutIdr: 0,
      konterIdr: 465_000,
      codDepositedIdr: 240_000,
      codExpectedIdr: 240_000,
      note: 'ok',
      closing: { expectedDepositIdr: 431_000, depositedCashIdr: 322_000, report },
    });
    const arg = depotDailyClose.upsert.mock.calls[0][0] as {
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    };
    for (const side of [arg.create, arg.update]) {
      expect(side).toMatchObject({ expectedDepositIdr: 431_000, depositedCashIdr: 322_000, closingReport: report });
    }
  });

  it('keeps the two cash figures empty when the close had none to give', async () => {
    await repo.close({
      depotId: 'd1',
      businessDate: '2026-12-27',
      closedBy: 'kd-1',
      cashInIdr: 0,
      cashOutIdr: 0,
      konterIdr: 0,
      codDepositedIdr: 0,
      codExpectedIdr: 0,
      note: null,
      closing: { expectedDepositIdr: null, depositedCashIdr: null, report },
    });
    const { update } = depotDailyClose.upsert.mock.calls[0][0] as { update: Record<string, unknown> };
    expect(update).toMatchObject({ expectedDepositIdr: null, depositedCashIdr: null });
  });

  // A close whose report could not be composed has no sheet. The column is cleared, so the
  // sheet of an earlier close of the same day cannot be read as this close's.
  it('clears the report column when the close carries no report', async () => {
    await repo.close({
      depotId: 'd1',
      businessDate: '2026-12-27',
      closedBy: 'kd-1',
      cashInIdr: 0,
      cashOutIdr: 0,
      konterIdr: 0,
      codDepositedIdr: 0,
      codExpectedIdr: 0,
      note: null,
      closing: { expectedDepositIdr: null, depositedCashIdr: null, report: null },
    });
    const arg = depotDailyClose.upsert.mock.calls[0][0] as {
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    };
    for (const side of [arg.create, arg.update]) expect(side.closingReport).toBe(Prisma.DbNull);
  });

  // The record four screens read never carries the report: named columns on every read and write.
  it('reads and answers a close record without the report', async () => {
    depotDailyClose.findUnique.mockResolvedValue(row);
    await repo.find('d1', '2026-12-27');
    await repo.listForDepotRange('d1', '2026-12-01', '2027-01-01');
    await repo.reopen('d1', '2026-12-27', 'hq-1');
    await repo.close({
      depotId: 'd1',
      businessDate: '2026-12-27',
      closedBy: 'kd-1',
      cashInIdr: 0,
      cashOutIdr: 0,
      konterIdr: 0,
      codDepositedIdr: 0,
      codExpectedIdr: 0,
      note: null,
      closing: { expectedDepositIdr: null, depositedCashIdr: null, report },
    });
    const selects = [
      depotDailyClose.findUnique.mock.calls[0][0],
      depotDailyClose.findMany.mock.calls[0][0],
      depotDailyClose.update.mock.calls[0][0],
      depotDailyClose.upsert.mock.calls[0][0],
    ] as { select: Record<string, boolean> }[];
    for (const { select } of selects) {
      expect(Object.keys(select).sort()).toEqual([...RECORD_COLUMNS].sort());
      expect(select).not.toHaveProperty('closingReport');
    }
  });

  it('hands back the frozen report with who closed the day and whether it was reopened', async () => {
    const reopenedAt = new Date('2026-12-28T02:00:00.000Z');
    depotDailyClose.findUnique.mockResolvedValue({
      closingReport: report,
      closedAt: row.closedAt,
      closedBy: 'kd-1',
      reopenedAt,
    });
    await expect(repo.findClosing('d1', '2026-12-27')).resolves.toEqual({
      report,
      closedAt: row.closedAt,
      closedBy: 'kd-1',
      reopenedAt,
    });
    expect(depotDailyClose.findUnique).toHaveBeenCalledWith({
      where: { depotId_businessDate: { depotId: 'd1', businessDate: new Date('2026-12-27') } },
      select: { closingReport: true, closedAt: true, closedBy: true, reopenedAt: true },
    });
  });

  it('answers null for a day never closed, and for one closed before the report existed', async () => {
    depotDailyClose.findUnique.mockResolvedValue(null);
    await expect(repo.findClosing('d1', '2026-12-27')).resolves.toBeNull();
    depotDailyClose.findUnique.mockResolvedValue({
      closingReport: null,
      closedAt: row.closedAt,
      closedBy: 'kd-1',
      reopenedAt: null,
    });
    await expect(repo.findClosing('d1', '2026-12-20')).resolves.toBeNull();
  });

  describe('stockCountsBefore', () => {
    it('takes each item from the latest earlier close that counted it', async () => {
      $queryRaw.mockResolvedValue([
        // newest first: last night nobody counted tutup or tisu
        { day: '2026-12-28', stock: [{ item: 'GALON_KOSONG', countedQty: 17 }, { item: 'TUTUP', countedQty: null }] },
        { day: '2026-12-26', stock: [{ item: 'GALON_KOSONG', countedQty: 23 }, { item: 'TUTUP', countedQty: 500 }, { item: 'SEGEL', countedQty: 0 }] },
      ]);
      // each count with the day it was made: only last night's is carried into tonight's sheet
      await expect(repo.stockCountsBefore('d1', '2026-12-29', 31)).resolves.toEqual({
        GALON_KOSONG: { qty: 17, date: '2026-12-28' },
        TUTUP: { qty: 500, date: '2026-12-26' },
        SEGEL: { qty: 0, date: '2026-12-26' },
      });
      const sql = $queryRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
      // only the stock array leaves the database, only earlier days, newest first, bounded
      expect(sql.sql).toContain(`"closingReport"->'stock'`);
      expect(sql.sql).toContain(`to_char("businessDate", 'YYYY-MM-DD') AS day`);
      expect(sql.sql).toContain('"businessDate" <');
      expect(sql.sql).toContain('"closingReport" IS NOT NULL');
      expect(sql.sql).toContain('ORDER BY "businessDate" DESC');
      expect(sql.values).toEqual(['d1', '2026-12-29', 31]);
    });

    it('reads a first night, and anything that is not a count, as no opening stock', async () => {
      $queryRaw.mockResolvedValue([]);
      await expect(repo.stockCountsBefore('d1', '2026-12-27', 31)).resolves.toEqual({});
      $queryRaw.mockResolvedValue([
        { day: '2026-12-26', stock: null },
        { day: '2026-12-25', stock: 'rusak' },
        { day: '2026-12-24', stock: [null, { item: 'BARANG_LAIN', countedQty: 9 }, { item: 'TISU', countedQty: '8' }, { item: 'SEGEL', countedQty: Number.NaN }] },
      ]);
      await expect(repo.stockCountsBefore('d1', '2026-12-27', 31)).resolves.toEqual({});
    });
  });
});

describe('GallonIssuePrismaRepository.issuedInRange', () => {
  const from = new Date('2026-12-26T17:00:00.000Z');
  const to = new Date('2026-12-27T17:00:00.000Z');

  it('sums the gallons issued at the depot in a half-open window, a void taking its own back out', async () => {
    const aggregate = jest.fn().mockResolvedValue({ _sum: { quantity: 70 } });
    const repo = new GallonIssuePrismaRepository({ gallonIssue: { aggregate } } as never);
    await expect(repo.issuedInRange('d1', from, to)).resolves.toBe(70);
    expect(aggregate).toHaveBeenCalledWith({
      where: { depotId: 'd1', createdAt: { gte: from, lt: to } },
      _sum: { quantity: true },
    });
  });

  it('reads a day with no issue as zero', async () => {
    const aggregate = jest.fn().mockResolvedValue({ _sum: { quantity: null } });
    const repo = new GallonIssuePrismaRepository({ gallonIssue: { aggregate } } as never);
    await expect(repo.issuedInRange('d1', from, to)).resolves.toBe(0);
  });
});
