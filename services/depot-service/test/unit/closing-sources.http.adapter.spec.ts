import { Logger } from '@nestjs/common';

import { DepotConfigService } from '../../src/config/depot-config.service';
import { ClosingSourcesHttpAdapter } from '../../src/infrastructure/http/closing-sources.http.adapter';

/*
 * The closing report's sources. Every failure answers null, never an empty list: an empty list
 * says "there was nothing", and the report would then print a wrong figure.
 */

const DEPOT = '11111111-1111-4111-8111-111111111111';
const DATE = '2026-12-30';
const FROM = new Date('2026-12-29T17:00:00.000Z');
const TO = new Date('2026-12-30T17:00:00.000Z');
const WINDOW = { from: FROM.toISOString(), to: TO.toISOString() };
const AT = '2026-12-30T02:00:00.000Z';

function makeConfig(over: Partial<Record<string, unknown>> = {}): DepotConfigService {
  return {
    orderServiceUrl: 'http://order:3004',
    paymentServiceUrl: 'http://payment:3005',
    payoutServiceUrl: 'http://payout:3016',
    hrServiceUrl: 'http://hr:3018/',
    customerServiceUrl: 'http://customer:3002',
    deliveryServiceUrl: 'http://delivery:3006',
    internalServiceKey: 'internal-key-01',
    ...over,
  } as unknown as DepotConfigService;
}

function res(init: { status?: number; body?: unknown; throwJson?: boolean }): Response {
  const status = init.status ?? 200;
  return {
    ok: status < 400,
    status,
    json: async () => {
      if (init.throwJson) throw new Error('bad json');
      return init.body;
    },
  } as unknown as Response;
}

const ITEM = {
  productName: 'Isi ulang',
  unitPriceIdr: 6_000,
  quantity: 3,
  lineTotalIdr: 18_000,
  isGallon: true,
};
const NOTA = {
  id: 'n1',
  orderNumber: 'HM-1',
  createdAt: AT,
  status: 'COMPLETED',
  countsAsSale: true,
  voidReason: null,
  isWalkIn: false,
  isPickup: false,
  customerId: 'c-1',
  recipientName: 'Pembeli',
  cashierId: 'k-1',
  cashierName: 'Kasir Satu',
  driverId: 'd-1',
  driverName: 'Kurir Satu',
  subtotalIdr: 18_000,
  deliveryFeeIdr: 2_000,
  discountIdr: 1_000,
  totalIdr: 19_000,
  items: [ITEM],
};
const READING = {
  openingM3: 100.5,
  closingM3: 101.5,
  openedAt: AT,
  closedAt: '2026-12-30T13:00:00.000Z',
  openingTankPct: 80,
  closingTankPct: null,
};
const METER = {
  reading: READING,
  meterLiters: 1000,
  varianceLiters: -19,
  varianceGallons: -1,
  varianceIdr: -6_000,
  referenceVolumeMl: 19_000,
  overTolerance: false,
  gallonsSold: 52,
  tank: { levelPct: 40 },
  openedByName: 'Kasir Satu',
  closedByName: null,
};
const SALES = { depotId: DEPOT, date: DATE, notas: [NOTA], truncated: false, meter: METER };
const MONEY = {
  orderId: 'n1',
  channel: 'delivery',
  method: 'CASH',
  amountIdr: 19_000,
  count: 1,
  paidAt: AT,
};
const REFUND = { orderId: 'n1', channel: 'delivery', method: 'QRIS', amountIdr: 6_000, count: 1 };
const CLAIM = {
  id: 'c-1',
  category: 'FUEL',
  amountIdr: 30_000,
  description: 'Bensin',
  courierId: 'd-1',
  createdAt: AT,
};
const KASBON = { id: 'lr1', employeeName: null, amountIdr: 150_000, createdAt: AT };
const DEPOSIT = {
  driverId: 'd-1',
  expectedIdr: 19_000,
  depositedIdr: 18_000,
  shortfallIdr: 1_000,
  settlements: 1,
};

const fetchMock = jest.fn();
const answer = (body: unknown): void => {
  fetchMock.mockResolvedValue(res({ body }));
};
const adapter = (over: Partial<Record<string, unknown>> = {}) =>
  new ClosingSourcesHttpAdapter(makeConfig(over));

/** The URL (without query), the query and the init of the only call made. */
function called() {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  const u = new URL(url as string);
  return { at: u.origin + u.pathname, query: Object.fromEntries(u.searchParams), init };
}

const GET = { method: 'GET', headers: { 'x-internal-key': 'internal-key-01' } };

type Call = (a: ClosingSourcesHttpAdapter) => Promise<unknown>;
const sales: Call = (a) => a.sales(DEPOT, DATE);
const money: Call = (a) => a.money(DEPOT, FROM, TO);
const refunds: Call = (a) => a.refunds(DEPOT, FROM, TO);
const pendingClaims: Call = (a) => a.pendingClaims(DEPOT);
const pendingKasbon: Call = (a) => a.pendingKasbon(DEPOT);
const agenAmong: Call = (a) => a.agenAmong(['c-1', 'c-2']);
const courierDeposits: Call = (a) => a.courierDeposits(DEPOT, FROM, TO);

describe('ClosingSourcesHttpAdapter', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => warn.mockRestore());

  it('sales: asks order-service for the day, and keeps only the domain fields', async () => {
    answer({
      ...SALES,
      notas: [{ ...NOTA, phone: '0812', items: [{ ...ITEM, sku: 'x' }] }],
      meter: {
        ...METER,
        reading: { ...READING, alertedAt: AT },
        tank: { levelPct: 40, capacityL: 2000 },
        extra: 1,
      },
    });

    await expect(sales(adapter())).resolves.toStrictEqual({ notas: [NOTA], meter: METER });

    const { at, query, init } = called();
    expect(at).toBe('http://order:3004/api/v1/reports/internal/closing-sales');
    expect(query).toEqual({ depotId: DEPOT, date: DATE });
    expect(init).toMatchObject(GET);
  });

  it('sales: a day whose meter was not read is still a day', async () => {
    const meter = { ...METER, reading: null, meterLiters: null, varianceGallons: null };
    answer({ ...SALES, meter });
    await expect(sales(adapter())).resolves.toStrictEqual({ notas: [NOTA], meter });
  });

  it('sales: a truncated day is not the day, and the log says so', async () => {
    answer({ ...SALES, truncated: true });
    await expect(sales(adapter())).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('truncated'));
  });

  it('sales: an answer for another depot or another day is refused, however well formed', async () => {
    answer({ ...SALES, date: '2026-12-26' });
    await expect(sales(adapter())).resolves.toBeNull();
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('another depot or day'));
    answer({ ...SALES, depotId: '22222222-2222-4222-8222-222222222222' });
    await expect(sales(adapter())).resolves.toBeNull();
    answer({ ...SALES, depotId: undefined });
    await expect(sales(adapter())).resolves.toBeNull();
    // The same depot id in capitals is the same depot.
    answer({ ...SALES, depotId: DEPOT.toUpperCase() });
    await expect(sales(adapter())).resolves.not.toBeNull();
  });

  it('money: asks payment-service for the rows in the window', async () => {
    answer({ rows: [{ ...MONEY, reference: 'x' }] });

    await expect(money(adapter())).resolves.toStrictEqual([MONEY]);

    const { at, query, init } = called();
    expect(at).toBe('http://payment:3005/api/v1/payments/internal/depot-money-rows');
    expect(query).toEqual({ depotId: DEPOT, ...WINDOW });
    expect(init).toMatchObject(GET);
  });

  // The rows route places a delivery order's refund by the order's depot. The older
  // depot-refunds-by-order reads counter payments only and would leave it out.
  it('refunds: reads { rows } and gives one figure per order, however many methods it was paid by', async () => {
    answer({
      rows: [
        REFUND,
        { ...REFUND, channel: 'counter', method: 'CASH', amountIdr: 2_000 },
        { ...REFUND, orderId: 'n2', amountIdr: 500 },
      ],
    });

    await expect(refunds(adapter())).resolves.toStrictEqual([
      { orderId: 'n1', refundedIdr: 8_000 },
      { orderId: 'n2', refundedIdr: 500 },
    ]);

    const { at, query, init } = called();
    expect(at).toBe('http://payment:3005/api/v1/payments/internal/depot-refund-rows');
    expect(query).toEqual({ depotId: DEPOT, ...WINDOW });
    expect(init).toMatchObject(GET);
  });

  it('pendingClaims: asks payout-service for the depot', async () => {
    answer({ items: [CLAIM], truncated: true });

    await expect(pendingClaims(adapter())).resolves.toStrictEqual({ items: [CLAIM], truncated: true });

    const { at, query, init } = called();
    expect(at).toBe('http://payout:3016/api/v1/expenses/internal/pending');
    expect(query).toEqual({ depotId: DEPOT });
    expect(init).toMatchObject(GET);
  });

  it('pendingKasbon: asks hr-service, and a trailing slash on the base does not double up', async () => {
    answer({ items: [KASBON], truncated: false });

    await expect(pendingKasbon(adapter())).resolves.toStrictEqual({ items: [KASBON], truncated: false });

    const { at, query, init } = called();
    expect(at).toBe('http://hr:3018/api/v1/loan-requests/internal/pending');
    expect(query).toEqual({ depotId: DEPOT });
    expect(init).toMatchObject(GET);
  });

  it('agenAmong: posts each id once and returns only ids it asked about', async () => {
    answer({ customerIds: ['c-2', 'c-9'] });

    await expect(adapter().agenAmong(['c-1', 'c-2', 'c-1'])).resolves.toEqual(['c-2']);

    const { at, query, init } = called();
    expect(at).toBe('http://customer:3002/api/v1/customers/internal/reseller/among');
    expect(query).toEqual({});
    expect(init).toMatchObject({
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-key': 'internal-key-01' },
    });
    expect(JSON.parse(init.body as string)).toEqual({ customerIds: ['c-1', 'c-2'] });
  });

  it('agenAmong: nobody to ask about is an empty list, with no call', async () => {
    await expect(adapter().agenAmong([])).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('courierDeposits: asks delivery-service for the window', async () => {
    answer({ items: [DEPOSIT] });

    await expect(courierDeposits(adapter())).resolves.toStrictEqual([DEPOSIT]);

    const { at, query, init } = called();
    expect(at).toBe('http://delivery:3006/api/v1/settlements/internal/by-courier');
    expect(query).toEqual({ depotId: DEPOT, ...WINDOW });
    expect(init).toMatchObject(GET);
  });

  describe.each<[string, string, Call]>([
    ['sales', 'orderServiceUrl', sales],
    ['money', 'paymentServiceUrl', money],
    ['refunds', 'paymentServiceUrl', refunds],
    ['pendingClaims', 'payoutServiceUrl', pendingClaims],
    ['pendingKasbon', 'hrServiceUrl', pendingKasbon],
    ['agenAmong', 'customerServiceUrl', agenAmong],
    ['courierDeposits', 'deliveryServiceUrl', courierDeposits],
  ])('%s answers null', (_name, urlKey, call) => {
    it.each([
      ['the service URL is blank', { [urlKey]: '' }],
      ['the internal key is blank', { internalServiceKey: '' }],
    ])('when %s (and calls nobody)', async (_why, over) => {
      await expect(call(adapter(over))).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^Closing report: .* is not configured$/));
    });

    it.each([
      ['the service answers 503', res({ status: 503, body: {} })],
      ['the body is not JSON', res({ throwJson: true })],
      ['the body is null', res({ body: null })],
    ])('when %s', async (_why, response) => {
      fetchMock.mockResolvedValue(response);
      await expect(call(adapter())).resolves.toBeNull();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^Closing report: .* unavailable: /));
    });

    it('when the call itself fails or times out', async () => {
      fetchMock.mockRejectedValue(new Error('aborted'));
      await expect(call(adapter())).resolves.toBeNull();
    });
  });

  describe('an unusable body is null', () => {
    const nota = (over: object) => ({ ...SALES, notas: [{ ...NOTA, ...over }] });
    const meter = (over: object) => ({ ...SALES, meter: { ...METER, ...over } });

    it.each<[string, Call, unknown]>([
      ['sales: notas missing', sales, { ...SALES, notas: undefined }],
      ['sales: a nota without id', sales, nota({ id: undefined })],
      ['sales: a negative amount', sales, nota({ totalIdr: -1 })],
      ['sales: a string quantity', sales, nota({ items: [{ ...ITEM, quantity: '3' }] })],
      ['sales: countsAsSale not boolean', sales, nota({ countsAsSale: 'yes' })],
      ['sales: truncated missing', sales, { ...SALES, truncated: undefined }],
      ['sales: meter missing', sales, { ...SALES, meter: undefined }],
      ['sales: overTolerance not boolean', sales, meter({ overTolerance: 0 })],
      ['sales: non-numeric openingM3', sales, meter({ reading: { ...READING, openingM3: '100' } })],
      ['sales: openedAt not a date', sales, meter({ reading: { ...READING, openedAt: 'pagi' } })],
      ['sales: reading missing', sales, meter({ reading: undefined })],
      ['sales: tank missing', sales, meter({ tank: undefined })],
      ['money: unknown channel', money, { rows: [{ ...MONEY, channel: 'kiosk' }] }],
      ['money: negative amount', money, { rows: [{ ...MONEY, amountIdr: -1 }] }],
      ['money: bad paidAt', money, { rows: [{ ...MONEY, paidAt: 'kemarin' }] }],
      ['money: rows not a list', money, { rows: 'none' }],
      ['refunds: a bare array', refunds, [REFUND]],
      ['refunds: a row without orderId', refunds, { rows: [{ ...REFUND, orderId: undefined }] }],
      ['refunds: a negative amount', refunds, { rows: [{ ...REFUND, amountIdr: -1 }] }],
      ['pendingClaims: items missing', pendingClaims, { truncated: false }],
      ['pendingClaims: truncated missing', pendingClaims, { items: [CLAIM] }],
      ['pendingClaims: bad amount', pendingClaims, { items: [{ ...CLAIM, amountIdr: '1' }], truncated: false }],
      ['pendingKasbon: items missing', pendingKasbon, { truncated: false }],
      ['pendingKasbon: truncated missing', pendingKasbon, { items: [KASBON] }],
      ['pendingKasbon: bad amount', pendingKasbon, { items: [{ ...KASBON, amountIdr: -5 }], truncated: false }],
      [
        'pendingKasbon: employeeName a number',
        pendingKasbon,
        { items: [{ ...KASBON, employeeName: 7 }], truncated: false },
      ],
      ['agenAmong: customerIds missing', agenAmong, {}],
      ['agenAmong: an id that is not a string', agenAmong, { customerIds: ['c-1', 2] }],
      ['courierDeposits: items missing', courierDeposits, {}],
      ['courierDeposits: a negative figure', courierDeposits, { items: [{ ...DEPOSIT, shortfallIdr: -1 }] }],
    ])('%s', async (_why, call, body) => {
      answer(body);
      await expect(call(adapter())).resolves.toBeNull();
    });
  });
});
