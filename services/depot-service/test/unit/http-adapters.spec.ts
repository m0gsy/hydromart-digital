import { DepotConfigService } from '../../src/config/depot-config.service';
import { LowStockAlert } from '../../src/application/ports/low-stock-alert.port';
import { LowStockAlertHttpAdapter } from '../../src/infrastructure/http/low-stock-alert.http.adapter';
import { UntrackedSaleAlert } from '../../src/application/ports/untracked-sale-alert.port';
import { AccountRolesHttpAdapter } from '../../src/infrastructure/http/account-roles.http.adapter';
import { UntrackedSaleAlertHttpAdapter } from '../../src/infrastructure/http/untracked-sale-alert.http.adapter';
import { ProductCatalogHttpAdapter } from '../../src/infrastructure/http/product-catalog.http.adapter';
import { OrderSubscriptionHttpAdapter } from '../../src/infrastructure/http/order-subscription.http.adapter';
import { HqComplaintHttpAdapter } from '../../src/infrastructure/http/hq-complaint.http.adapter';
import { OrderLedgerHttpAdapter } from '../../src/infrastructure/http/order-ledger.http.adapter';
import { OrderNumbersHttpAdapter } from '../../src/infrastructure/http/order-numbers.http.adapter';

// Exercises the REAL HTTP adapter code (skip branches, URL/header/body building, res.ok
// branch, fail-open catch) against a mocked global.fetch — the unit the e2e's Fake* stand-in
// never runs. No network, no DB.

const KEY = 'internal-key-01';

function makeConfig(over: Partial<Record<string, unknown>> = {}): DepotConfigService {
  return {
    crmServiceUrl: 'http://crm:3012',
    productServiceUrl: 'http://products:3003',
    alertPhone: '628123456789',
    internalServiceKey: KEY,
    ...over,
  } as unknown as DepotConfigService;
}

function jsonRes(status: number, body: unknown = {}): Response {
  return {
    ok: status < 400,
    status,
    json: async () => body,
  } as unknown as Response;
}

function res(init: { ok?: boolean; status?: number }): Response {
  const status = init.status ?? (init.ok === false ? 500 : 200);
  return { ok: init.ok ?? status < 400, status } as unknown as Response;
}

const alert = (): LowStockAlert => ({
  depotId: 'd1',
  depotName: 'Depot Pusat',
  label: 'Galon 19L',
  quantity: 3,
  minimum: 10,
});

const fetchMock = jest.fn();

beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});

describe('LowStockAlertHttpAdapter', () => {
  it('skips (fail open) when alert phone is blank', async () => {
    await new LowStockAlertHttpAdapter(makeConfig({ alertPhone: '' })).emit(alert(), '');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips (fail open) when crm-service url is blank', async () => {
    await new LowStockAlertHttpAdapter(makeConfig({ crmServiceUrl: '' })).emit(alert(), '');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips (fail open) when no internal key', async () => {
    await new LowStockAlertHttpAdapter(makeConfig({ internalServiceKey: '' })).emit(alert(), '');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts STOCK_LOW to crm internal notifications with x-internal-key on happy path', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new LowStockAlertHttpAdapter(makeConfig()).emit(alert(), 'Bearer x');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://crm:3012/api/v1/notifications/internal',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'x-internal-key': KEY }),
      }),
    );
    const body = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body);
    expect(body).toMatchObject({
      event: 'STOCK_LOW',
      phone: '628123456789',
      depotId: alert().depotId,
      vars: { depot: 'Depot Pusat', item: 'Galon 19L', quantity: '3', minimum: '10' },
    });
  });

  it('fails open (resolves) on non-2xx', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 503 }));
    await expect(
      new LowStockAlertHttpAdapter(makeConfig()).emit(alert(), ''),
    ).resolves.toBeUndefined();
  });

  it('fails open (resolves) when crm-service is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(
      new LowStockAlertHttpAdapter(makeConfig()).emit(alert(), ''),
    ).resolves.toBeUndefined();
  });
});

describe('UntrackedSaleAlertHttpAdapter', () => {
  const sale = (): UntrackedSaleAlert => ({
    depotId: 'd1',
    depotName: 'Depot Pusat',
    orderId: 'o-9',
    productIds: ['p1', 'p2'],
    stage: 'COMPLETION',
  });

  it.each([['alertPhone'], ['crmServiceUrl'], ['internalServiceKey']])(
    'skips (fail open) when %s is blank',
    async (key) => {
      await new UntrackedSaleAlertHttpAdapter(makeConfig({ [key]: '' })).emit(sale(), '');
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('posts STOCK_UNTRACKED with the order number and the number of untracked products', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new UntrackedSaleAlertHttpAdapter(makeConfig()).emit(
      { ...sale(), orderNumber: 'HM-20261220-0007' },
      'Bearer x',
    );
    const body = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body);
    expect(body).toMatchObject({
      event: 'STOCK_UNTRACKED',
      phone: '628123456789',
      depotId: sale().depotId,
      vars: { depot: 'Depot Pusat', order: 'HM-20261220-0007', count: '2' },
    });
  });

  // The order's id means nothing to the person reading the WhatsApp message.
  it('says the number could not be read rather than sending the order id', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new UntrackedSaleAlertHttpAdapter(makeConfig()).emit({ ...sale(), orderNumber: null }, '');
    const body = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body);
    expect(body.vars.order).toBe('(nomor tidak terbaca)');
    expect(JSON.stringify(body)).not.toContain('o-9');
  });

  // Checkout holds the stock before order-service writes the order: there is no number yet.
  it('calls an order still being placed a new order', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new UntrackedSaleAlertHttpAdapter(makeConfig()).emit(
      { ...sale(), stage: 'CHECKOUT', orderNumber: null },
      '',
    );
    const body = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body);
    expect(body.vars).toMatchObject({ order: 'baru', stage: 'Saat pesanan masuk' });
  });

  // The sale is already recorded by the time this runs; a failed warning must not surface
  // as a failed order.
  it.each([
    ['non-2xx', () => fetchMock.mockResolvedValue(res({ ok: false, status: 500 }))],
    ['an unreachable crm-service', () => fetchMock.mockRejectedValue(new Error('ECONNREFUSED'))],
  ])('fails open (resolves) on %s', async (_label, arrange) => {
    arrange();
    await expect(
      new UntrackedSaleAlertHttpAdapter(makeConfig()).emit(sale(), ''),
    ).resolves.toBeUndefined();
  });
});

describe('ProductCatalogHttpAdapter', () => {
  const product = {
    id: 'p1',
    name: 'Air Galon 19L',
    sku: 'AIR-19L',
    unit: 'Galon',
    active: true,
  };

  it('maps a found product', async () => {
    fetchMock.mockResolvedValue(jsonRes(200, product));
    await expect(new ProductCatalogHttpAdapter(makeConfig()).find('p1')).resolves.toEqual({
      status: 'found',
      product,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://products:3003/api/v1/products/p1',
      expect.objectContaining({ headers: { accept: 'application/json' } }),
    );
  });

  // 404 covers "no such product" AND "deactivated" — the endpoint is active-only, and
  // both are reasons to refuse opening a stock line.
  it('reports a 404 as missing, not as an outage', async () => {
    fetchMock.mockResolvedValue(jsonRes(404));
    await expect(new ProductCatalogHttpAdapter(makeConfig()).find('gone')).resolves.toEqual({
      status: 'missing',
    });
  });

  // 'unavailable' is what lets the caller accept the line anyway: a catalog outage must
  // not stop a depot registering its stock.
  it.each([
    ['a 5xx', () => fetchMock.mockResolvedValue(jsonRes(503))],
    ['an unreachable product-service', () => fetchMock.mockRejectedValue(new Error('ETIMEDOUT'))],
  ])('reports %s as unavailable', async (_label, arrange) => {
    arrange();
    await expect(new ProductCatalogHttpAdapter(makeConfig()).find('p1')).resolves.toEqual({
      status: 'unavailable',
    });
  });

  it('resolves a product by exact sku, ignoring a search hit that merely contains it', async () => {
    fetchMock.mockResolvedValue(
      jsonRes(200, { items: [{ ...product, id: 'p2', sku: 'AIR-19L-XL' }, product] }),
    );
    await expect(new ProductCatalogHttpAdapter(makeConfig()).findBySku('AIR-19L')).resolves.toEqual(
      {
        status: 'found',
        product,
      },
    );
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://products:3003/api/v1/products?search=AIR-19L&limit=20',
    );
  });

  it('reports a sku no product carries as missing', async () => {
    fetchMock.mockResolvedValue(jsonRes(200, { items: [] }));
    await expect(
      new ProductCatalogHttpAdapter(makeConfig()).findBySku('TIDAK-ADA'),
    ).resolves.toEqual({ status: 'missing' });
  });

  it('reports unavailable without calling out when no product-service url is set', async () => {
    await expect(
      new ProductCatalogHttpAdapter(makeConfig({ productServiceUrl: '' })).find('p1'),
    ).resolves.toEqual({ status: 'unavailable' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// Every adapter arms a timer that aborts its own request. Without letting it fire, a
// dependency that accepts the connection and then hangs would keep a stock movement or a
// line creation waiting forever instead of failing open.
describe('an outbound call that hangs is aborted and still settles', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const aborted = new Error('The operation was aborted');
            aborted.name = 'AbortError';
            reject(aborted);
          });
        }),
    );
  });
  afterEach(() => jest.useRealTimers());

  const cases: [string, () => Promise<unknown>][] = [
    ['low-stock.emit', () => new LowStockAlertHttpAdapter(makeConfig()).emit(alert(), '')],
    [
      'untracked-sale.emit',
      () =>
        new UntrackedSaleAlertHttpAdapter(makeConfig()).emit(
          { depotId: 'd1', depotName: 'D', orderId: 'o1', productIds: ['p1'], stage: 'CHECKOUT' },
          '',
        ),
    ],
    ['product-catalog.find', () => new ProductCatalogHttpAdapter(makeConfig()).find('p1')],
    ['product-catalog.findBySku', () => new ProductCatalogHttpAdapter(makeConfig()).findBySku('X')],
    [
      'hq-complaint.open',
      () =>
        new HqComplaintHttpAdapter(makeConfig({ adminServiceUrl: 'http://admin:3016' })).open({
          depotId: 'd1',
          customerRef: '081234567890',
          customerPhone: '081234567890',
          subject: 'Galon bocor',
          body: 'Galon bocor saat diterima.',
        }),
    ],
  ];

  it.each(cases)('%s', async (_name, run) => {
    // The handler has to be attached before the timer fires, or the rejection lands unhandled.
    const settled = run().then(
      () => 'settled',
      () => 'settled',
    );
    await jest.advanceTimersByTimeAsync(10_000);
    expect(await settled).toBe('settled');
    expect(fetchMock).toHaveBeenCalled();
  });
});

/**
 * D10 · the depot's plans run on order-service's engine, not on a second one grown here.
 *
 * This adapter is the one in this file that must NOT fail open. A depot row saved without
 * its engine subscription is exactly the thing D10 removes — a plan the console shows and
 * nothing runs — so a failure has to reach the operator while they are still on the screen.
 */
// Owner decision 2026-11-21: where each depot-made plan delivers from now.
describe('OrderSubscriptionHttpAdapter.servingDepots', () => {
  const cfg = (over: Partial<Record<string, unknown>> = {}) =>
    makeConfig({ orderServiceUrl: 'http://order:3004', ...over });
  const setFetch = (impl: unknown) => ((globalThis as { fetch: unknown }).fetch = impl);

  it('posts the engine ids with the internal key and maps the answer', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      jsonRes(200, {
        items: [
          { id: 'e1', depotId: 'd1' },
          { id: 'e2', depotId: null },
          { id: 7, depotId: 'junk' },
        ],
      }),
    );
    setFetch(fetchMock);
    const out = await new OrderSubscriptionHttpAdapter(cfg()).servingDepots(['e1', 'e2']);
    expect([...out.entries()]).toEqual([
      ['e1', 'd1'],
      ['e2', null],
    ]);
    const [url, init] = fetchMock.mock.calls[0] as [
      string,
      RequestInit & { headers: Record<string, string> },
    ];
    expect(url).toBe('http://order:3004/api/v1/subscriptions/internal/serving-depots');
    expect(init.headers['x-internal-key']).toBe(KEY);
    expect(JSON.parse(init.body as string)).toEqual({ ids: ['e1', 'e2'] });
  });

  it('throws when it is not wired or the engine does not answer', async () => {
    await expect(
      new OrderSubscriptionHttpAdapter(cfg({ orderServiceUrl: '' })).servingDepots(['e1']),
    ).rejects.toThrow('belum dikonfigurasi');
    setFetch(jest.fn().mockResolvedValue(jsonRes(503, { message: 'down' })));
    await expect(new OrderSubscriptionHttpAdapter(cfg()).servingDepots(['e1'])).rejects.toThrow('down');
    setFetch(
      jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('html');
        },
      }),
    );
    await expect(new OrderSubscriptionHttpAdapter(cfg()).servingDepots(['e1'])).rejects.toThrow(
      'order-service responded 200',
    );
  });
});

// Owner decision 2026-11-21: no change of owners while the depot's revenue is still owed.
describe('OrderLedgerHttpAdapter', () => {
  const cfg = (over: Partial<Record<string, unknown>> = {}) =>
    makeConfig({ orderServiceUrl: 'http://order:3004', ...over });
  const set = (impl: unknown) => ((globalThis as { fetch: unknown }).fetch = impl);

  it('asks order-service for one depot with the internal key', async () => {
    const fetchMock = jest.fn().mockResolvedValue(jsonRes(200, { pending: 2 }));
    set(fetchMock);
    await expect(new OrderLedgerHttpAdapter(cfg()).pendingRevenue('dep 1')).resolves.toBe(2);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe('http://order:3004/api/v1/orders/outbox/internal/pending-revenue?depotId=dep%201');
    expect(init.headers['x-internal-key']).toBe(KEY);
  });

  it('fails closed: unwired, unreachable, refused or unreadable is never "nothing owed"', async () => {
    await expect(new OrderLedgerHttpAdapter(cfg({ orderServiceUrl: '' })).pendingRevenue('d')).rejects.toThrow(
      'Belum bisa memastikan',
    );
    set(jest.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    await expect(new OrderLedgerHttpAdapter(cfg()).pendingRevenue('d')).rejects.toThrow('Belum bisa memastikan');
    set(jest.fn().mockResolvedValue(jsonRes(500, { pending: 0 })));
    await expect(new OrderLedgerHttpAdapter(cfg()).pendingRevenue('d')).rejects.toThrow('Belum bisa memastikan');
    set(jest.fn().mockResolvedValue(jsonRes(200, { nope: true })));
    await expect(new OrderLedgerHttpAdapter(cfg()).pendingRevenue('d')).rejects.toThrow('Belum bisa memastikan');
    set(jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => { throw new Error('html'); } }));
    await expect(new OrderLedgerHttpAdapter(cfg()).pendingRevenue('d')).rejects.toThrow('Belum bisa memastikan');
  });
});

describe('OrderSubscriptionHttpAdapter pause/resume (DEP-23)', () => {
  const cfg = () => makeConfig({ orderServiceUrl: 'http://order:3004' });

  it.each([
    ['pause', 'pause'],
    ['resume', 'resume'],
  ] as const)('%s calls the engine internal route with the internal key', async (method, path) => {
    const fetchMock = jest.fn().mockResolvedValue(jsonRes(200, { id: 'eng-9' }));
    (globalThis as { fetch: unknown }).fetch = fetchMock;

    await new OrderSubscriptionHttpAdapter(cfg())[method]('eng-9');

    const [url, init] = fetchMock.mock.calls[0] as [
      string,
      RequestInit & { headers: Record<string, string> },
    ];
    expect(url).toBe('http://order:3004/api/v1/subscriptions/internal/eng-9/' + path);
    expect(init.method).toBe('POST');
    expect(init.headers['x-internal-key']).toBe(KEY);
  });

  it('carries the engine own refusal through and fails closed', async () => {
    (globalThis as { fetch: unknown }).fetch = jest
      .fn()
      .mockResolvedValue(jsonRes(409, { message: 'Langganan sudah dibatalkan' }));
    await expect(new OrderSubscriptionHttpAdapter(cfg()).pause('eng-9')).rejects.toThrow(
      /sudah dibatalkan/,
    );
  });

  it('falls back to the status code when the engine sends no JSON message', async () => {
    (globalThis as { fetch: unknown }).fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => {
        throw new Error('not json');
      },
    });
    await expect(new OrderSubscriptionHttpAdapter(cfg()).resume('eng-9')).rejects.toThrow(
      /responded 502/,
    );
  });

  it('refuses when the integration is not configured', async () => {
    await expect(
      new OrderSubscriptionHttpAdapter(makeConfig({ orderServiceUrl: '' })).pause('eng-9'),
    ).rejects.toThrow(/belum dikonfigurasi/);
  });
});

describe('OrderSubscriptionHttpAdapter', () => {
  const input = {
    customerId: 'c1',
    productId: 'p1',
    quantity: 2,
    frequency: 'WEEKLY' as const,
    firstDeliveryAt: new Date('2026-09-01T00:00:00Z'),
    depotId: 'd-1',
  };
  const cfg = (over: Partial<Record<string, unknown>> = {}) =>
    makeConfig({ orderServiceUrl: 'http://order:3004', ...over });

  it('creates the engine subscription and hands back its id', async () => {
    const fetchMock = jest.fn().mockResolvedValue(jsonRes(200, { id: 'eng-9' }));
    (globalThis as { fetch: unknown }).fetch = fetchMock;

    await expect(new OrderSubscriptionHttpAdapter(cfg()).create(input)).resolves.toEqual({ id: 'eng-9' });

    const [url, init] = fetchMock.mock.calls[0] as [
      string,
      RequestInit & { headers: Record<string, string> },
    ];
    expect(url).toBe('http://order:3004/api/v1/subscriptions/internal');
    expect(init.headers['x-internal-key']).toBe(KEY);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toEqual({
      customerId: 'c1',
      productId: 'p1',
      quantity: 2,
      frequency: 'WEEKLY',
      firstDeliveryAt: '2026-09-01T00:00:00.000Z',
      // The depot making the plan: the engine refuses one whose address another depot serves.
      depotId: 'd-1',
    });
    // No address travels: the engine reads the customer's own, which is what stops an
    // operator from typing one on somebody else's behalf.
    expect('address' in body).toBe(false);
  });

  it('hands back the depot that serves the address when the engine names it', async () => {
    (globalThis as { fetch: unknown }).fetch = jest
      .fn()
      .mockResolvedValue(jsonRes(200, { id: 'eng-9', servingDepotId: 'd-serving' }));
    await expect(new OrderSubscriptionHttpAdapter(cfg()).create(input)).resolves.toEqual({
      id: 'eng-9',
      servingDepotId: 'd-serving',
    });
  });

  // The engine knows WHY far better than this layer does. "This customer has no saved
  // address" is something an operator can act on; flattening it to "failed" wastes it.
  it('carries the engine own refusal through, word for word', async () => {
    (globalThis as { fetch: unknown }).fetch = jest
      .fn()
      .mockResolvedValue(jsonRes(422, { message: 'Pelanggan ini belum punya alamat tersimpan' }));

    await expect(new OrderSubscriptionHttpAdapter(cfg()).create(input)).rejects.toThrow(
      /belum punya alamat tersimpan/,
    );
  });

  it('throws on a 2xx that carries no id, rather than inventing a link', async () => {
    (globalThis as { fetch: unknown }).fetch = jest.fn().mockResolvedValue(jsonRes(200, {}));
    await expect(new OrderSubscriptionHttpAdapter(cfg()).create(input)).rejects.toThrow(
      /order-service responded 200|Langganan tidak bisa dibuat/,
    );
  });

  // A deployment with no engine configured must refuse loudly too. Saving a depot row here
  // would recreate the exact bug: a plan on screen that nothing will ever run.
  it('refuses when the engine is not configured, and calls nothing', async () => {
    const fetchMock = jest.fn();
    (globalThis as { fetch: unknown }).fetch = fetchMock;

    await expect(
      new OrderSubscriptionHttpAdapter(cfg({ orderServiceUrl: '' })).create(input),
    ).rejects.toThrow(/belum dikonfigurasi/);
    await expect(
      new OrderSubscriptionHttpAdapter(cfg({ internalServiceKey: '' })).create(input),
    ).rejects.toThrow(/belum dikonfigurasi/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

/*
 * CA-2-58 — the mirror that carries a depot's customer complaint to head office.
 *
 * Fails SOFT and returns null, which the caller stores: a complaint that did not travel is
 * shown as not travelled. Refusing to save the depot's own record because admin-service was
 * down would throw away the copy that is certainly wanted.
 */
describe('HqComplaintHttpAdapter', () => {
  const complaint = {
    depotId: 'd1',
    customerRef: '081234567890',
    customerPhone: '081234567890',
    subject: 'Galon bocor',
    body: 'Galon bocor saat diterima.',
    orderRef: 'HM-260909-001',
  };

  it('posts to the internal route with the shared key and returns the ticket id', async () => {
    fetchMock.mockResolvedValue(jsonRes(201, { id: 'tkt-9' }));
    const adapter = new HqComplaintHttpAdapter(
      makeConfig({ adminServiceUrl: 'http://admin:3016' }),
    );
    expect(await adapter.open(complaint)).toBe('tkt-9');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://admin:3016/api/v1/tickets/internal/from-depot');
    expect((init.headers as Record<string, string>)['x-internal-key']).toBe(KEY);
    expect(JSON.parse(init.body as string)).toMatchObject({
      depotRef: 'd1',
      customerPhone: '081234567890',
      subject: 'Galon bocor',
    });
  });

  it('does nothing when head office is not configured', async () => {
    const adapter = new HqComplaintHttpAdapter(makeConfig({ adminServiceUrl: '' }));
    expect(await adapter.open(complaint)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does nothing without the internal key', async () => {
    const adapter = new HqComplaintHttpAdapter(
      makeConfig({ adminServiceUrl: 'http://admin:3016', internalServiceKey: '' }),
    );
    expect(await adapter.open(complaint)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns null when head office refuses, rather than throwing', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    const adapter = new HqComplaintHttpAdapter(
      makeConfig({ adminServiceUrl: 'http://admin:3016' }),
    );
    expect(await adapter.open(complaint)).toBeNull();
  });

  it('returns null when the call itself fails', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const adapter = new HqComplaintHttpAdapter(
      makeConfig({ adminServiceUrl: 'http://admin:3016' }),
    );
    expect(await adapter.open(complaint)).toBeNull();
  });

  it('returns null when the answer carries no id', async () => {
    // A 200 with a body we cannot read a ticket out of is not a mirror that happened.
    fetchMock.mockResolvedValue(jsonRes(200, {}));
    const adapter = new HqComplaintHttpAdapter(
      makeConfig({ adminServiceUrl: 'http://admin:3016' }),
    );
    expect(await adapter.open(complaint)).toBeNull();
  });

  it('omits the order reference when there is none', async () => {
    fetchMock.mockResolvedValue(jsonRes(201, { id: 'tkt-10' }));
    const adapter = new HqComplaintHttpAdapter(
      makeConfig({ adminServiceUrl: 'http://admin:3016' }),
    );
    await adapter.open({ ...complaint, orderRef: null });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).orderRef).toBeUndefined();
  });
});

describe('AccountRolesHttpAdapter', () => {
  const cfg = (over: Record<string, unknown> = {}) =>
    ({ authServiceUrl: 'http://auth.test', internalServiceKey: 'k', ...over }) as never;

  it('maps each account id to its role, with the internal key', async () => {
    fetchMock.mockResolvedValue(
      { ok: true, json: async () => [{ id: 'a', role: 'MANAGER' }, { id: 'b', role: 'SUPERVISOR' }] } as never,
    );
    const roles = await new AccountRolesHttpAdapter(cfg()).rolesOf(['a', 'b']);
    expect(roles).toEqual(new Map([['a', 'MANAGER'], ['b', 'SUPERVISOR']]));
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(String(url)).toBe('http://auth.test/api/v1/auth/internal/customers/by-ids');
    expect((init as RequestInit).headers).toMatchObject({ 'x-internal-key': 'k' });
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ ids: ['a', 'b'] });
  });

  it('answers null (not an empty map) when it cannot find out', async () => {
    expect(await new AccountRolesHttpAdapter(cfg({ authServiceUrl: '' })).rolesOf(['a'])).toBeNull();
    expect(await new AccountRolesHttpAdapter(cfg({ internalServiceKey: '' })).rolesOf(['a'])).toBeNull();
    fetchMock.mockResolvedValue(res({ ok: false, status: 503 }) as never);
    expect(await new AccountRolesHttpAdapter(cfg()).rolesOf(['a'])).toBeNull();
    fetchMock.mockRejectedValue(new Error('timeout'));
    expect(await new AccountRolesHttpAdapter(cfg()).rolesOf(['a'])).toBeNull();
  });

  it('is an empty map, with no request, for nobody; and skips malformed rows', async () => {
    expect(await new AccountRolesHttpAdapter(cfg()).rolesOf([])).toEqual(new Map());
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue({ ok: true, json: async () => [{ id: 'a' }, { role: 'X' }, null, { id: 'c', role: 'MANAGER' }] } as never);
    expect(await new AccountRolesHttpAdapter(cfg()).rolesOf(['a', 'c'])).toEqual(new Map([['c', 'MANAGER']]));
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ not: 'a list' }) } as never);
    expect(await new AccountRolesHttpAdapter(cfg()).rolesOf(['a'])).toEqual(new Map());
  });
});

describe('OrderNumbersHttpAdapter', () => {
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';
  const cfg = (over: Partial<Record<string, unknown>> = {}) =>
    makeConfig({ orderServiceUrl: 'http://orders:3004', ...over });

  it('reads each order number through internal/values with the internal key', async () => {
    fetchMock.mockResolvedValue(
      jsonRes(200, [
        { orderId: A, orderNumber: 'HM-1' },
        { orderId: B, orderNumber: 'HM-2' },
      ]),
    );
    const out = await new OrderNumbersHttpAdapter(cfg()).numbersOf([A, B, A]);
    expect([...out]).toEqual([
      [A, 'HM-1'],
      [B, 'HM-2'],
    ]);
    const [url, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string>; body: string }];
    expect(url).toBe('http://orders:3004/api/v1/orders/internal/values');
    expect(init.headers['x-internal-key']).toBe(KEY);
    // Distinct ids only: the route refuses a list with repeats.
    expect(JSON.parse(init.body)).toEqual({ orderIds: [A, B] });
  });

  it('asks for nothing when there is no id worth asking about, or no way to ask', async () => {
    expect((await new OrderNumbersHttpAdapter(cfg()).numbersOf(['not-an-id'])).size).toBe(0);
    expect((await new OrderNumbersHttpAdapter(cfg({ orderServiceUrl: '' })).numbersOf([A])).size).toBe(0);
    expect((await new OrderNumbersHttpAdapter(cfg({ internalServiceKey: '' })).numbersOf([A])).size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks in batches of 500, the most the route takes', async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`);
    fetchMock.mockResolvedValue(jsonRes(200, []));
    await new OrderNumbersHttpAdapter(cfg()).numbersOf(ids);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const sizes = fetchMock.mock.calls.map((c) => JSON.parse((c[1] as { body: string }).body).orderIds.length);
    expect(sizes).toEqual([500, 1]);
  });

  // A number is a label: a refused, unreachable or odd answer leaves the label out, never the screen.
  it.each([
    ['a refusal', () => fetchMock.mockResolvedValue(jsonRes(503))],
    ['an unreachable order-service', () => fetchMock.mockRejectedValue(new Error('ECONNREFUSED'))],
    ['an answer that is not a list', () => fetchMock.mockResolvedValue(jsonRes(200, { rows: [] }))],
  ])('returns no numbers on %s', async (_label, arrange) => {
    arrange();
    await expect(new OrderNumbersHttpAdapter(cfg()).numbersOf([A])).resolves.toEqual(new Map());
  });

  it('skips a row without a usable number', async () => {
    fetchMock.mockResolvedValue(
      jsonRes(200, [null, { orderId: A, orderNumber: '' }, { orderId: 7, orderNumber: 'HM-7' }, { orderId: B, orderNumber: 'HM-2' }]),
    );
    const out = await new OrderNumbersHttpAdapter(cfg()).numbersOf([A, B]);
    expect([...out]).toEqual([[B, 'HM-2']]);
  });
});
