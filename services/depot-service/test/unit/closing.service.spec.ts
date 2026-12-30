import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { AuthenticatedUser } from '@hydromart/platform';

import { ClosingService, businessDayWindow } from '../../src/application/services/closing.service';
import { ClosingReport, SalesNota } from '../../src/domain/closing';
import { DepotNotFoundError } from '../../src/domain/errors';

/*
 * The closing service reads; `composeClosing` adds up (its own spec holds the arithmetic). What is
 * pinned here is that every source is asked for the right depot and the right WIB day, that a
 * source which cannot be read stays `null` on its way in, and that a closed day answers the sheet
 * it froze instead of a fresh one.
 */
const DEPOT = '11111111-1111-4111-8111-111111111111';
const DAY = '2026-12-27';
const FROM = new Date('2026-12-26T17:00:00.000Z');
const TO = new Date('2026-12-27T17:00:00.000Z');

const nota = (id: string, customerId: string, countsAsSale = true): SalesNota => ({
  id,
  orderNumber: `HM-${id}`,
  createdAt: '2026-12-27T01:00:00.000Z',
  status: countsAsSale ? 'COMPLETED' : 'CANCELLED',
  countsAsSale,
  voidReason: null,
  isWalkIn: true,
  isPickup: true,
  customerId,
  recipientName: 'Pembeli',
  cashierId: null,
  cashierName: null,
  driverId: null,
  driverName: null,
  subtotalIdr: 8000,
  deliveryFeeIdr: 0,
  discountIdr: 0,
  totalIdr: 8000,
  items: [{ productName: 'Air Galon 19L', unitPriceIdr: 8000, quantity: 1, lineTotalIdr: 8000, isGallon: true }],
});

const meter = {
  reading: null,
  meterLiters: null,
  varianceLiters: null,
  varianceGallons: null,
  varianceIdr: null,
  referenceVolumeMl: 19000,
  overTolerance: false,
  gallonsSold: 2,
  tank: { levelPct: null },
  openedByName: null,
  closedByName: null,
};

function make() {
  const depots = { findById: jest.fn().mockResolvedValue({ id: DEPOT, name: 'Depot Satu' }) };
  const cash = {
    approvedClaims: jest.fn().mockResolvedValue([
      { id: 'c-1', category: 'FUEL', amountIdr: 12000, description: 'Bensin', reviewedAt: '2026-12-27T04:51:00.000Z', courierId: 'kurir-1', reviewedBy: 'mgr-1' },
    ]),
    approvedKasbon: jest.fn().mockResolvedValue([
      { id: 'k-1', employeeName: 'Karyawan', amountIdr: 50000, decidedAt: '2026-12-27T05:00:00.000Z', decidedBy: 'mgr-2' },
    ]),
  };
  const sources = {
    sales: jest.fn().mockResolvedValue({
      notas: [nota('n1', 'cust-a'), nota('n2', 'cust-b'), nota('n3', 'cust-a'), nota('x1', 'cust-z', false)],
      meter,
    }),
    money: jest.fn().mockResolvedValue([
      { orderId: 'n1', channel: 'counter', method: 'CASH', amountIdr: 8000, count: 1, paidAt: '2026-12-27T01:00:00.000Z' },
    ]),
    refunds: jest.fn().mockResolvedValue([]),
    pendingClaims: jest.fn().mockResolvedValue({ items: [], truncated: false }),
    pendingKasbon: jest.fn().mockResolvedValue({ items: [], truncated: false }),
    agenAmong: jest.fn().mockResolvedValue(['cust-b']),
    courierDeposits: jest.fn().mockResolvedValue([]),
  };
  const closes = {
    find: jest.fn().mockResolvedValue(null),
    findClosing: jest.fn().mockResolvedValue(null),
    // counted last night (DAY is 27 Dec), so it carries into tonight's sheet
    stockCountsBefore: jest.fn().mockResolvedValue({ GALON_KOSONG: { qty: 23, date: '2026-12-26' } }),
  };
  const returns = { gallonsInRange: jest.fn().mockResolvedValue({ gallons: 3, damaged: 1 }) };
  const issues = { issuedInRange: jest.fn().mockResolvedValue(3) };
  const accountNames = jest.fn(async (ids: string[]) => new Map(ids.map((id) => [id, `Nama ${id}`] as const)));
  const service = new ClosingService(
    depots as never,
    cash as never,
    sources as never,
    closes as never,
    returns as never,
    issues as never,
    accountNames as never,
    { businessTimeZone: 'Asia/Jakarta' } as never,
  );
  return { service, depots, cash, sources, closes, returns, issues, accountNames };
}

const kepalaDepot = { sub: 'kd-1', role: 'KEPALA_DEPOT', phone: null, depotId: DEPOT } as unknown as AuthenticatedUser;

describe('ClosingService.compose', () => {
  it('asks every source for this depot and the WIB day, half-open', async () => {
    const { service, cash, sources, closes, returns, issues } = make();
    await service.compose(DEPOT, DAY, null);

    expect(sources.sales).toHaveBeenCalledWith(DEPOT, DAY);
    for (const read of [sources.money, sources.refunds, sources.courierDeposits, cash.approvedClaims, cash.approvedKasbon, returns.gallonsInRange, issues.issuedInRange]) {
      expect(read).toHaveBeenCalledWith(DEPOT, FROM, TO);
    }
    expect(sources.pendingClaims).toHaveBeenCalledWith(DEPOT);
    expect(sources.pendingKasbon).toHaveBeenCalledWith(DEPOT);
    expect(closes.stockCountsBefore).toHaveBeenCalledWith(DEPOT, DAY, ClosingService.STOCK_LOOKBACK);
  });

  it('asks which buyers are agen once, about the live notas only, each buyer once', async () => {
    const { service, sources } = make();
    const report = await service.compose(DEPOT, DAY, null);
    expect(sources.agenAmong).toHaveBeenCalledTimes(1);
    expect(sources.agenAmong).toHaveBeenCalledWith(['cust-a', 'cust-b']);
    expect(report.notas?.find((n) => n.id === 'n2')?.kind).toBe('RESELLER');
    expect(report.notas?.find((n) => n.id === 'n1')?.kind).toBe('KASIR');
  });

  it('names who asked for and who approved each bon and kasbon, in one lookup', async () => {
    const { service, accountNames } = make();
    const report = await service.compose(DEPOT, DAY, null);
    expect(accountNames).toHaveBeenCalledTimes(1);
    expect(accountNames).toHaveBeenCalledWith(['kurir-1', 'mgr-1', 'mgr-2']);
    expect(report.moneyOut?.items).toEqual([
      expect.objectContaining({ kind: 'FUEL', requestedBy: 'Nama kurir-1', approvedBy: 'Nama mgr-1' }),
      expect.objectContaining({ kind: 'KASBON', requestedBy: 'Karyawan', approvedBy: 'Nama mgr-2' }),
    ]);
  });

  // Yesterday's deliveries handed in today: the courier is on none of today's notas, so nothing
  // else on the sheet names them. And a courier order-service could not name is asked about again.
  it('names a courier who only handed in cash today, and one a nota came without a name for', async () => {
    const { service, sources, accountNames } = make();
    sources.courierDeposits.mockResolvedValue([
      { driverId: 'kurir-7', expectedIdr: 40000, depositedIdr: 40000, shortfallIdr: 0, settlements: 1 },
    ]);
    sources.sales.mockResolvedValue({
      notas: [{ ...nota('n1', 'cust-a'), isWalkIn: false, isPickup: false, driverId: 'kurir-8', driverName: null }],
      meter,
    });
    const report = await service.compose(DEPOT, DAY, null);
    expect(accountNames).toHaveBeenCalledWith(['kurir-1', 'mgr-1', 'mgr-2', 'kurir-7', 'kurir-8']);
    expect(report.couriers?.map((c) => [c.courierId, c.name])).toEqual([
      ['kurir-7', 'Nama kurir-7'],
      ['kurir-8', 'Nama kurir-8'],
    ]);
  });

  it('asks for no name where a bon or a kasbon carries none', async () => {
    const { service, cash, accountNames } = make();
    cash.approvedClaims.mockResolvedValue([
      { id: 'c-1', category: 'FUEL', amountIdr: 12000, description: 'Bensin', reviewedAt: '2026-12-27T04:51:00.000Z', courierId: '', reviewedBy: null },
    ]);
    cash.approvedKasbon.mockResolvedValue([
      { id: 'k-1', employeeName: null, amountIdr: 50000, decidedAt: '2026-12-27T05:00:00.000Z' },
    ]);
    const report = await service.compose(DEPOT, DAY, null);
    expect(accountNames).toHaveBeenCalledWith([]);
    expect(report.moneyOut?.items.map((i) => [i.requestedBy, i.approvedBy])).toEqual([
      [null, null],
      [null, null],
    ]);
  });

  it('puts the depot name, the gallon ledger, the opening stock and what was typed on the sheet', async () => {
    const { service } = make();
    const report = await service.compose(DEPOT, DAY, {
      depositedCashIdr: 5000,
      stock: [{ item: 'GALON_KOSONG', counted: 22, received: 0 }],
      note: 'catatan',
    });
    expect(report).toMatchObject({ depotId: DEPOT, depotName: 'Depot Satu', date: DAY, note: 'catatan' });
    expect(report.gallons).toEqual({ returned: 3, damaged: 1, issued: 3 });
    // 23 this morning, 3 out and 2 good ones back: 22 should be left, and 22 were counted.
    expect(report.stock[0]).toEqual({ item: 'GALON_KOSONG', openingQty: 23, openingDate: '2026-12-26', receivedQty: 0, usedQty: 1, expectedQty: 22, countedQty: 22, differenceQty: 0 });
    // Cash in 8.000 less bensin 12.000 and kasbon 50.000.
    expect(report.deposit).toEqual({ cashInIdr: 8000, outIdr: 62000, expectedIdr: -54000, depositedIdr: 5000, differenceIdr: 59000 });
  });

  it('keeps an unreadable source unreadable: nothing is asked about agen when there are no notas to ask about', async () => {
    const { service, sources, cash, accountNames } = make();
    sources.sales.mockResolvedValue(null);
    sources.money.mockResolvedValue(null);
    sources.courierDeposits.mockResolvedValue(null);
    cash.approvedClaims.mockResolvedValue(null);
    cash.approvedKasbon.mockResolvedValue(null);
    const report = await service.compose(DEPOT, DAY, null);
    expect(sources.agenAmong).not.toHaveBeenCalled();
    // nobody to name: every list a name would come from is unread
    expect(accountNames).toHaveBeenCalledWith([]);
    expect(report.couriers).toBeNull();
    expect(report.sales).toBeNull();
    expect(report.moneyIn).toBeNull();
    expect(report.moneyOut).toBeNull();
    expect(report.attention).toContainEqual({
      code: 'SOURCE_UNREADABLE',
      detail: 'sales, payments, claims, kasbon, courierDeposits',
    });
  });

  it('says so when the agen list itself could not be read', async () => {
    const { service, sources } = make();
    sources.agenAmong.mockResolvedValue(null);
    const report = await service.compose(DEPOT, DAY, null);
    expect(report.sales).toBeNull();
    expect(report.attention).toContainEqual({ code: 'SOURCE_UNREADABLE', detail: 'agen' });
  });

  // payment rows carry the id as stored and are matched as text: capitals would match nothing.
  it('reads with the depot id in lower case, whatever case it was asked in', async () => {
    const { service, sources, depots } = make();
    const report = await service.compose(DEPOT.toUpperCase(), DAY, null);
    expect(depots.findById).toHaveBeenCalledWith(DEPOT, false);
    expect(sources.sales).toHaveBeenCalledWith(DEPOT, DAY);
    expect(report.depotId).toBe(DEPOT);
  });

  it('refuses a depot that does not exist and a date that is not a calendar day, asking nobody', async () => {
    const { service, depots, sources } = make();
    await expect(service.compose(DEPOT, '2026-02-30', null)).rejects.toBeInstanceOf(BadRequestException);
    depots.findById.mockResolvedValue(null);
    await expect(service.compose(DEPOT, DAY, null)).rejects.toBeInstanceOf(DepotNotFoundError);
    expect(sources.sales).not.toHaveBeenCalled();
  });
});

describe('ClosingService.view', () => {
  const frozenReport = { version: 1, depotId: DEPOT, date: DAY, note: 'beku' } as unknown as ClosingReport;
  const record = { closedAt: new Date('2026-12-27T14:05:00.000Z'), closedBy: 'kd-1', reopenedAt: null as Date | null };
  const frozen = () => ({ report: frozenReport, closedAt: record.closedAt, closedBy: 'kd-1', reopenedAt: null });

  it('an open day is composed now, and has no close', async () => {
    const { service, sources } = make();
    const view = await service.view(kepalaDepot, DEPOT, DAY);
    expect(view).toMatchObject({ frozen: false, close: null });
    expect(view.report.depotName).toBe('Depot Satu');
    expect(sources.sales).toHaveBeenCalled();
  });

  it('a closed day answers the sheet it froze, with who closed it, and reads no source', async () => {
    const { service, closes, sources } = make();
    closes.find.mockResolvedValue(record);
    closes.findClosing.mockResolvedValue(frozen());
    await expect(service.view(kepalaDepot, DEPOT, DAY)).resolves.toEqual({
      frozen: true,
      close: { closedAt: '2026-12-27T14:05:00.000Z', closedByName: 'Nama kd-1' },
      report: frozenReport,
    });
    expect(sources.sales).not.toHaveBeenCalled();
  });

  it('a day closed before the report existed is shown closed, with the day as the sources hold it now', async () => {
    const { service, closes } = make();
    closes.find.mockResolvedValue(record);
    const view = await service.view(kepalaDepot, DEPOT, DAY);
    expect(view).toMatchObject({ frozen: false, close: { closedAt: '2026-12-27T14:05:00.000Z' } });
    expect(view.report.depotName).toBe('Depot Satu');
  });

  it('a day head office reopened is open again: its old sheet no longer stands', async () => {
    const { service, closes, sources } = make();
    closes.find.mockResolvedValue({ ...record, reopenedAt: new Date('2026-12-28T02:00:00.000Z') });
    closes.findClosing.mockResolvedValue({ ...frozen(), reopenedAt: new Date('2026-12-28T02:00:00.000Z') });
    const view = await service.view(kepalaDepot, DEPOT, DAY);
    expect(view).toMatchObject({ frozen: false, close: null });
    expect(view.report).not.toBe(frozenReport);
    expect(sources.sales).toHaveBeenCalled();
  });

  it('shows no name rather than an account id when the closer cannot be named', async () => {
    const { service, closes, accountNames } = make();
    closes.find.mockResolvedValue(record);
    closes.findClosing.mockResolvedValue(frozen());
    accountNames.mockResolvedValue(new Map());
    expect((await service.view(kepalaDepot, DEPOT, DAY)).close).toEqual({
      closedAt: '2026-12-27T14:05:00.000Z',
      closedByName: null,
    });
  });

  it("refuses another depot's sheet before reading anything", async () => {
    const { service, closes } = make();
    const other = '22222222-2222-4222-8222-222222222222';
    await expect(service.view(kepalaDepot, other, DAY)).rejects.toBeInstanceOf(ForbiddenException);
    expect(closes.find).not.toHaveBeenCalled();
  });
});

describe('businessDayWindow', () => {
  it('is the WIB day as instants, half-open', () => {
    expect(businessDayWindow(DAY, 'Asia/Jakarta')).toEqual({ from: FROM, to: TO });
  });

  it.each(['2026-02-30', '2026-13-01', 'kemarin', '2026-12-27T00:00:00Z'])('refuses %s', (date) => {
    expect(() => businessDayWindow(date, 'Asia/Jakarta')).toThrow(BadRequestException);
  });
});
