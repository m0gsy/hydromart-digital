import { Logger } from '@nestjs/common';

import { DepotConfigService } from '../../src/config/depot-config.service';
import { OrderStatusHttpAdapter } from '../../src/infrastructure/http/order-status.http.adapter';

// INV-2. This answer decides whether a stock hold is given back. "No such order" may only ever be
// a successful, well-formed answer that leaves the order out. Every other way of not getting one
// (a wrong URL or a renamed route, which answer 404; a timeout; a 5xx; a body of the wrong
// shape) must come back as null, never as an empty map, or one bad deploy would release every
// hold in the network and the depots would oversell.

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

function makeConfig(over: Partial<Record<string, unknown>> = {}): DepotConfigService {
  return {
    orderServiceUrl: 'http://order:3004',
    internalServiceKey: 'internal-key-01',
    ...over,
  } as unknown as DepotConfigService;
}

function res(init: { status?: number; body?: unknown; throwJson?: boolean }): Response {
  const status = init.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (init.throwJson) throw new Error('bad json');
      return init.body;
    },
  } as unknown as Response;
}

const fetchMock = jest.fn();

describe('OrderStatusHttpAdapter (INV-2)', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  it('asks the batch route with the internal key and maps each existing order to its status and depot', async () => {
    fetchMock.mockResolvedValue(
      res({
        body: [
          { orderId: A, orderNumber: 'HM-1', totalIdr: 1, depotId: null, customerId: null, status: 'CANCELLED' },
          { orderId: B, status: 'PREPARING', depotId: 'depot-2' },
        ],
      }),
    );

    const out = await new OrderStatusHttpAdapter(makeConfig()).statuses([A, B]);

    expect(out).toEqual(
      new Map([
        [A, { status: 'CANCELLED', depotId: null }],
        [B, { status: 'PREPARING', depotId: 'depot-2' }],
      ]),
    );
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://order:3004/api/v1/orders/internal/values');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      'content-type': 'application/json',
      'x-internal-key': 'internal-key-01',
    });
    expect(JSON.parse(String(init.body))).toEqual({ orderIds: [A, B] });
  });

  it('an order the answer leaves out is absent from the map: that is how "no such order" reads', async () => {
    fetchMock.mockResolvedValue(res({ body: [{ orderId: A, status: 'VOIDED', depotId: 'depot-1' }] }));

    const out = await new OrderStatusHttpAdapter(makeConfig()).statuses([A, B]);

    expect(out).toEqual(new Map([[A, { status: 'VOIDED', depotId: 'depot-1' }]]));
    expect(out?.has(B)).toBe(false);
  });

  it('a successful answer that lists nobody is an empty map, which is not the same as no answer', async () => {
    fetchMock.mockResolvedValue(res({ body: [] }));

    expect(await new OrderStatusHttpAdapter(makeConfig()).statuses([A])).toEqual(new Map());
    expect(warn).not.toHaveBeenCalled();
  });

  it('ignores a row for an order nobody asked about', async () => {
    fetchMock.mockResolvedValue(
      res({
        body: [
          { orderId: A, status: 'CREATED', depotId: null },
          { orderId: B, status: 'CANCELLED', depotId: null },
        ],
      }),
    );

    expect(await new OrderStatusHttpAdapter(makeConfig()).statuses([A])).toEqual(
      new Map([[A, { status: 'CREATED', depotId: null }]]),
    );
  });

  it.each([
    ['order-service is not configured', { orderServiceUrl: '' }],
    ['there is no internal key', { internalServiceKey: '' }],
  ])('has no answer, and makes no call, when %s', async (_label, over) => {
    expect(await new OrderStatusHttpAdapter(makeConfig(over)).statuses([A])).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  // A 404 here is a wrong URL or a renamed route as much as anything: it can never mean "missing".
  it.each([
    ['a 404 (wrong URL, renamed route)', res({ status: 404, body: { code: 'HTTP_ERROR' } })],
    ['a 400 (the batch was refused)', res({ status: 400, body: { message: ['orderIds'] } })],
    ['a 500', res({ status: 500, body: {} })],
    ['a 503', res({ status: 503, body: {} })],
    ['a body that is not JSON', res({ throwJson: true })],
    ['an object instead of a list', res({ body: { items: [] } })],
    ['no body at all', res({ body: undefined })],
    ['a null body', res({ body: null })],
    ['a row that is null', res({ body: [null] })],
    ['a row that is not an object', res({ body: ['CANCELLED'] })],
    ['a row without an id', res({ body: [{ status: 'CANCELLED', depotId: null }] })],
    ['a row without a status', res({ body: [{ orderId: A, depotId: null }] })],
    ['a row with a status that is not text', res({ body: [{ orderId: A, status: 3, depotId: null }] })],
    // The depot decides whether a live order's hold is "away"; a row that cannot say is not trusted.
    ['a row without a depot', res({ body: [{ orderId: A, status: 'CANCELLED' }] })],
    ['a row with a depot that is not text', res({ body: [{ orderId: A, status: 'CREATED', depotId: 7 }] })],
    [
      'one good row and one bad one: the answer as a whole is not trusted',
      res({ body: [{ orderId: A, status: 'CANCELLED', depotId: null }, { orderId: B }] }),
    ],
  ])('has no answer for %s', async (_label, response) => {
    fetchMock.mockResolvedValue(response);

    expect(await new OrderStatusHttpAdapter(makeConfig()).statuses([A, B])).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('has no answer when order-service cannot be reached or times out', async () => {
    fetchMock.mockRejectedValue(new Error('The operation was aborted due to timeout'));

    expect(await new OrderStatusHttpAdapter(makeConfig()).statuses([A])).toBeNull();
    expect(String(warn.mock.calls[0][0])).toContain('timeout');
  });
});
