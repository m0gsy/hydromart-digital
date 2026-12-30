import { DepotConfigService } from '../../src/config/depot-config.service';
import { CashDaySourcesHttpAdapter } from '../../src/infrastructure/http/cash-day-sources.http.adapter';

/*
 * The cash book's three sources. Every failure answers null, never an empty list: an empty list
 * says "nothing was sold" or "nothing was spent", and the screen would then name an amount to
 * hand in that is wrong.
 *
 * The bodies below are the ones the three producers' own specs pin (payment-service
 * `depot-money`, payout-service `expenses/internal/approved`, hr-service
 * `loan-requests/internal/approved`).
 */

const DEPOT = '11111111-1111-4111-8111-111111111111';
const FROM = new Date('2026-12-29T17:00:00.000Z');
const TO = new Date('2026-12-30T17:00:00.000Z');

function makeConfig(over: Partial<Record<string, unknown>> = {}): DepotConfigService {
  return {
    paymentServiceUrl: 'http://payment:3005',
    payoutServiceUrl: 'http://payout:3016',
    hrServiceUrl: 'http://hr:3018/',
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

const fetchMock = jest.fn();
const COLLECTED = { depotId: DEPOT, channel: 'counter', method: 'CASH', amountIdr: 433_000, count: 30 };
const CLAIM = {
  id: 'c-1',
  category: 'FUEL',
  amountIdr: 30_000,
  description: 'Bensin',
  reviewedAt: '2026-12-30T02:00:00.000Z',
};
const KASBON = { id: 'lr1', employeeName: 'Budi', amountIdr: 150_000, decidedAt: '2026-12-30T03:00:00.000Z' };

describe('CashDaySourcesHttpAdapter', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it('collected: asks payment-service for this depot, the collected kind and the window, with the internal key', async () => {
    fetchMock.mockResolvedValue(res({ body: { rows: [COLLECTED], unplaced: { orders: 0, amountIdr: 0 } } }));

    await expect(new CashDaySourcesHttpAdapter(makeConfig()).collected(DEPOT, FROM, TO)).resolves.toEqual([
      COLLECTED,
    ]);

    const [url, init] = fetchMock.mock.calls[0];
    const u = new URL(url as string);
    expect(u.origin + u.pathname).toBe('http://payment:3005/api/v1/payments/internal/depot-money');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      kind: 'collected',
      depotIds: DEPOT,
      from: FROM.toISOString(),
      to: TO.toISOString(),
    });
    expect(init).toMatchObject({ method: 'GET', headers: { 'x-internal-key': 'internal-key-01' } });
  });

  it('approvedClaims: asks payout-service for the depot and the window', async () => {
    fetchMock.mockResolvedValue(res({ body: { items: [CLAIM] } }));

    await expect(new CashDaySourcesHttpAdapter(makeConfig()).approvedClaims(DEPOT, FROM, TO)).resolves.toEqual([
      CLAIM,
    ]);

    const u = new URL(fetchMock.mock.calls[0][0] as string);
    expect(u.origin + u.pathname).toBe('http://payout:3016/api/v1/expenses/internal/approved');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      depotId: DEPOT,
      from: FROM.toISOString(),
      to: TO.toISOString(),
    });
  });

  it('approvedKasbon: asks hr-service, and a name that is null is still a row', async () => {
    const anon = { ...KASBON, id: 'lr2', employeeName: null };
    fetchMock.mockResolvedValue(res({ body: { items: [KASBON, anon] } }));

    await expect(new CashDaySourcesHttpAdapter(makeConfig()).approvedKasbon(DEPOT, FROM, TO)).resolves.toEqual([
      KASBON,
      anon,
    ]);

    // The trailing slash on the configured base does not double up.
    const u = new URL(fetchMock.mock.calls[0][0] as string);
    expect(u.origin + u.pathname).toBe('http://hr:3018/api/v1/loan-requests/internal/approved');
  });

  it('an empty answer is an empty list: a day with nothing in it is known, not unknown', async () => {
    fetchMock.mockResolvedValue(res({ body: { items: [] } }));
    await expect(new CashDaySourcesHttpAdapter(makeConfig()).approvedClaims(DEPOT, FROM, TO)).resolves.toEqual([]);
  });

  describe('answers null, never a list', () => {
    it.each([
      ['the service URL is blank', { payoutServiceUrl: '' }],
      ['the internal key is blank', { internalServiceKey: '' }],
    ])('when %s (and calls nobody)', async (_why, over) => {
      await expect(
        new CashDaySourcesHttpAdapter(makeConfig(over)).approvedClaims(DEPOT, FROM, TO),
      ).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
      ['the service answers 503', res({ status: 503, body: {} })],
      ['the service refuses the window (422)', res({ status: 422, body: {} })],
      ['the body is not JSON', res({ throwJson: true })],
      ['the body is null', res({ body: null })],
      ['the list is missing', res({ body: {} })],
      ['the list is not a list', res({ body: { items: 'none' } })],
      ['a row is not an object', res({ body: { items: [null] } })],
      ['a row has no amount', res({ body: { items: [{ ...CLAIM, amountIdr: undefined }] } })],
      ['an amount is negative', res({ body: { items: [{ ...CLAIM, amountIdr: -1 }] } })],
      ['an amount is not a number', res({ body: { items: [{ ...CLAIM, amountIdr: '30000' }] } })],
      ['an amount is not finite', res({ body: { items: [{ ...CLAIM, amountIdr: Number.NaN }] } })],
      ['a row has no approval time', res({ body: { items: [{ ...CLAIM, reviewedAt: 'kemarin' }] } })],
      ['one bad row sits among good ones', res({ body: { items: [CLAIM, { ...CLAIM, id: 7 }] } })],
    ])('when %s', async (_why, response) => {
      fetchMock.mockResolvedValue(response);
      await expect(new CashDaySourcesHttpAdapter(makeConfig()).approvedClaims(DEPOT, FROM, TO)).resolves.toBeNull();
    });

    it('when the call itself fails or times out', async () => {
      fetchMock.mockRejectedValue(new Error('aborted'));
      await expect(new CashDaySourcesHttpAdapter(makeConfig()).collected(DEPOT, FROM, TO)).resolves.toBeNull();
    });

    it.each([
      ['a channel this service does not know', { ...COLLECTED, channel: 'kiosk' }],
      ['a count that is not a number', { ...COLLECTED, count: null }],
      ['no depot', { ...COLLECTED, depotId: undefined }],
      ['no method', { ...COLLECTED, method: undefined }],
    ])('when a payment row has %s', async (_why, bad) => {
      fetchMock.mockResolvedValue(res({ body: { rows: [bad] } }));
      await expect(new CashDaySourcesHttpAdapter(makeConfig()).collected(DEPOT, FROM, TO)).resolves.toBeNull();
    });

    it.each([
      ['a name that is neither text nor null', { ...KASBON, employeeName: 7 }],
      ['no decision time', { ...KASBON, decidedAt: null }],
      ['no id', { ...KASBON, id: undefined }],
    ])('when a kasbon row has %s', async (_why, bad) => {
      fetchMock.mockResolvedValue(res({ body: { items: [bad] } }));
      await expect(new CashDaySourcesHttpAdapter(makeConfig()).approvedKasbon(DEPOT, FROM, TO)).resolves.toBeNull();
    });
  });
});
