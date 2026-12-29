import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';

import { HTTP_STATUS } from '@hydromart/platform';

import { OrderConfigService } from '../../src/config/order-config.service';
import {
  CatalogUnavailableError,
  CounterBuyerDirectoryUnconfiguredError,
  InsufficientStockError,
  PaymentReversalFailedError,
  StockCheckUnavailableError,
  VoucherRejectedError,
} from '../../src/domain/errors';
import type { OrderRecord } from '../../src/application/ports/order.repository';
import { InventoryHttpAdapter } from '../../src/infrastructure/http/inventory.http.adapter';
import { DepotDirectoryHttpAdapter } from '../../src/infrastructure/http/depot-directory.http.adapter';
import { DepotPricingHttpAdapter } from '../../src/infrastructure/http/depot-pricing.http.adapter';
import { ForecastCoordinationHttpAdapter } from '../../src/infrastructure/http/forecast-coordination.http.adapter';
import { LoyaltyCoordinationHttpAdapter } from '../../src/infrastructure/http/loyalty-coordination.http.adapter';
import { MembershipHttpAdapter } from '../../src/infrastructure/http/membership.http.adapter';
import { NotificationHttpAdapter } from '../../src/infrastructure/http/notification.http.adapter';
import { ProductCatalogHttpAdapter } from '../../src/infrastructure/http/product-catalog.http.adapter';
import { PromoHttpAdapter } from '../../src/infrastructure/http/promo.http.adapter';
import { ReferralCoordinationHttpAdapter } from '../../src/infrastructure/http/referral-coordination.http.adapter';
import { RecommendationCoordinationHttpAdapter } from '../../src/infrastructure/http/recommendation-coordination.http.adapter';
import { FranchiseRevenueHttpAdapter } from '../../src/infrastructure/http/franchise-revenue.http.adapter';
import { GallonIssueHttpAdapter } from '../../src/infrastructure/http/gallon-issue.http.adapter';
import { CashierShiftHttpAdapter } from '../../src/infrastructure/http/cashier-shift.http.adapter';
import { PaymentReversalHttpAdapter } from '../../src/infrastructure/http/payment-reversal.http.adapter';
import { PaymentCashHttpAdapter } from '../../src/infrastructure/http/payment-cash.http.adapter';
import { DeliverySlaHttpAdapter } from '../../src/infrastructure/http/delivery-sla.http.adapter';
import { DepotCostsHttpAdapter } from '../../src/infrastructure/http/depot-costs.http.adapter';
import { CustomerDirectoryHttpAdapter } from '../../src/infrastructure/http/customer-directory.http.adapter';

// These specs exercise the REAL HTTP adapter code (URL building, headers, res.ok
// branches, fail-open catch, response parsing) against a mocked global.fetch — the
// units the e2e's Fake* stand-ins never run. No network, no DB.

const KEY = 'internal-key-01';

function makeConfig(over: Partial<Record<string, unknown>> = {}): OrderConfigService {
  return {
    productServiceUrl: 'http://product:3003',
    depotServiceUrl: 'http://depot:3007',
    loyaltyServiceUrl: 'http://loyalty:3009',
    promoServiceUrl: 'http://promo:3010',
    referralServiceUrl: 'http://referral:3011',
    crmServiceUrl: 'http://crm:3012',
    recommendationServiceUrl: 'http://reco:3013',
    forecastServiceUrl: 'http://forecast:3014',
    internalServiceKey: KEY,
    ...over,
  } as unknown as OrderConfigService;
}

function res(init: {
  ok?: boolean;
  status?: number;
  body?: unknown;
  throwJson?: boolean;
}): Response {
  const status = init.status ?? (init.ok === false ? 500 : 200);
  return {
    ok: init.ok ?? status < 400,
    status,
    json: async () => {
      if (init.throwJson) throw new Error('bad json');
      return init.body ?? {};
    },
  } as unknown as Response;
}

const fetchMock = jest.fn();

beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});

const order = (): OrderRecord =>
  ({
    id: randomUUID(),
    customerId: randomUUID(),
    depotId: randomUUID(),
    total: 57000.4,
    items: [
      { productId: randomUUID(), productName: 'Galon 19L', sku: 'G19', unit: 'Galon', quantity: 2, unitPrice: 20_000 },
    ],
  }) as unknown as OrderRecord;

describe('InventoryHttpAdapter', () => {
  const items = [{ productId: randomUUID(), quantity: 2 }] as never;

  it('consume: rejects when no internal key so the outbox retries', async () => {
    const a = new InventoryHttpAdapter(makeConfig({ internalServiceKey: '' }));
    await expect(a.consume('d1', 'o1', items, '')).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('consume: skips empty items', async () => {
    const a = new InventoryHttpAdapter(makeConfig());
    await a.consume('d1', 'o1', [] as never, '');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('consume: posts to depot inventory/consume on happy path', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    const a = new InventoryHttpAdapter(makeConfig());
    await a.consume('d1', 'o1', items, '');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://depot:3007/api/v1/depots/d1/inventory/consume',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('consume: rejects on non-2xx so the outbox retries', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 503 }));
    const a = new InventoryHttpAdapter(makeConfig());
    await expect(a.consume('d1', 'o1', items, '')).rejects.toThrow();
  });

  it('reserve: throws InsufficientStockError on 422', async () => {
    fetchMock.mockResolvedValue(
      res({ ok: false, status: HTTP_STATUS.UNPROCESSABLE, body: { message: 'Stok habis' } }),
    );
    const a = new InventoryHttpAdapter(makeConfig());
    await expect(a.reserve('d1', 'o1', items, '')).rejects.toBeInstanceOf(InsufficientStockError);
  });

  // B-6b: reserve used to fail OPEN on everything except a 422 — the previous version of
  // this test asserted exactly that ("fails open on other non-2xx"), which is how the
  // behaviour survived review. A depot-service outage therefore did not stop sales, it
  // silently turned every order in that window into an unreserved one. Reserve is the step
  // that makes a sale safe to promise, so it now fails CLOSED on anything that is not a
  // verdict, matching how the SEC-1 amount guard already treats money.
  it('reserve: succeeds when the depot confirms', async () => {
    fetchMock.mockResolvedValueOnce(res({ ok: true }));
    const a = new InventoryHttpAdapter(makeConfig());
    await expect(a.reserve('d1', 'o1', items, '')).resolves.toBeUndefined();
  });

  it('reserve: fails closed on a depot-service 5xx', async () => {
    fetchMock.mockResolvedValueOnce(res({ ok: false, status: 500 }));
    const a = new InventoryHttpAdapter(makeConfig());
    await expect(a.reserve('d1', 'o1', items, '')).rejects.toBeInstanceOf(
      StockCheckUnavailableError,
    );
  });

  it('reserve: fails closed when depot-service is unreachable', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const a = new InventoryHttpAdapter(makeConfig());
    await expect(a.reserve('d1', 'o1', items, '')).rejects.toBeInstanceOf(
      StockCheckUnavailableError,
    );
  });

  it('reserve: fails closed when the call times out', async () => {
    fetchMock.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    const a = new InventoryHttpAdapter(makeConfig());
    await expect(a.reserve('d1', 'o1', items, '')).rejects.toBeInstanceOf(
      StockCheckUnavailableError,
    );
  });

  it('reserve: fails closed when the internal key is missing — that is a config fault, not a reason to oversell', async () => {
    const a = new InventoryHttpAdapter(makeConfig({ internalServiceKey: '' }));
    await expect(a.reserve('d1', 'o1', items, '')).rejects.toBeInstanceOf(
      StockCheckUnavailableError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reserve: an empty cart is the one genuinely safe skip', async () => {
    const a = new InventoryHttpAdapter(makeConfig());
    await expect(a.reserve('d1', 'o1', [] as never, '')).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('restock: puts a voided sale back, and skips an empty basket', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new InventoryHttpAdapter(makeConfig()).restock('d1', 'o1', items, '');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://depot:3007/api/v1/depots/d1/inventory/restock',
      expect.objectContaining({ method: 'POST' }),
    );
    await new InventoryHttpAdapter(makeConfig()).restock('d1', 'o1', [] as never, '');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // VOID-1: throws like consume, so the INVENTORY_RESTOCK outbox row retries; the void's inline
  // call ignores it, so a depot-service blip still never leaves the order un-voided.
  it('restock: throws on no key, non-2xx and an unreachable depot-service', async () => {
    await expect(
      new InventoryHttpAdapter(makeConfig({ internalServiceKey: '' })).restock('d1', 'o1', items, ''),
    ).rejects.toThrow('No internal key');
    expect(fetchMock).not.toHaveBeenCalled();
    const a = new InventoryHttpAdapter(makeConfig());
    fetchMock.mockResolvedValueOnce(res({ ok: false, status: 503 }));
    await expect(a.restock('d1', 'o1', items, '')).rejects.toThrow('503');
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(a.restock('d1', 'o1', items, '')).rejects.toThrow('ECONNREFUSED');
  });

  it('release: happy path + skips without key', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new InventoryHttpAdapter(makeConfig()).release('d1', 'o1', items, '');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await new InventoryHttpAdapter(makeConfig({ internalServiceKey: '' })).release(
      'd1',
      'o1',
      items,
      '',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('DepotDirectoryHttpAdapter', () => {
  it('carries the quality hold flag as onHold (HD-14); absent or false reads as not held', async () => {
    fetchMock.mockResolvedValue(
      res({
        body: {
          items: [
            { id: 'h', lat: 1, lng: 2, serviceRadiusKm: 5, deliveryFee: 0, qualityHold: { active: true, since: '2026-11-27T00:00:00.000Z' } },
            { id: 'k', lat: 1, lng: 2, serviceRadiusKm: 5, deliveryFee: 0, qualityHold: { active: false, since: null } },
            { id: 'n', lat: 1, lng: 2, serviceRadiusKm: 5, deliveryFee: 0 },
          ],
        },
      }),
    );
    const out = await new DepotDirectoryHttpAdapter(makeConfig()).listActiveDepots();
    expect(out!.map((d) => d.onHold)).toEqual([true, false, false]);
  });

  it('carries acceptsPickup only when depot-service says exactly true; anything else is not offered', async () => {
    const base = { lat: 1, lng: 2, serviceRadiusKm: 5, deliveryFee: 0 };
    fetchMock.mockResolvedValue(
      res({
        body: {
          items: [
            { id: 'yes', ...base, acceptsPickup: true },
            { id: 'no', ...base, acceptsPickup: false },
            // An older depot-service does not send it at all, and a sloppy one may send a string.
            { id: 'absent', ...base },
            { id: 'text', ...base, acceptsPickup: 'true' },
          ],
        },
      }),
    );
    const out = await new DepotDirectoryHttpAdapter(makeConfig()).listActiveDepots();
    expect(out!.map((d) => [d.id, d.acceptsPickup])).toEqual([
      ['yes', true],
      ['no', false],
      ['absent', false],
      ['text', false],
    ]);
  });

  it('maps active depots on happy path', async () => {
    fetchMock.mockResolvedValue(
      res({
        body: {
          items: [
            {
              id: 'd1',
              lat: 1,
              lng: 2,
              serviceRadiusKm: 5,
              deliveryFee: 3000,
              minOrderAmount: 10000,
            },
            { id: 'd2', lat: 3, lng: 4, serviceRadiusKm: 8, deliveryFee: 4000 },
          ],
        },
      }),
    );
    const out = await new DepotDirectoryHttpAdapter(makeConfig()).listActiveDepots();
    expect(out).toHaveLength(2);
    expect(out![1].minOrderAmount).toBeNull();
  });

  const depotRow = (id: string) => ({
    id,
    lat: 1,
    lng: 2,
    serviceRadiusKm: 5,
    deliveryFee: 3000,
  });

  it('reads every page, so depot 101 onward is routable', async () => {
    fetchMock
      .mockResolvedValueOnce(res({ body: { items: [depotRow('d1')], totalPages: 3 } }))
      .mockResolvedValueOnce(res({ body: { items: [depotRow('d2')], totalPages: 3 } }))
      .mockResolvedValueOnce(res({ body: { items: [depotRow('d3')], totalPages: 3 } }));
    const out = await new DepotDirectoryHttpAdapter(makeConfig()).listActiveDepots();
    expect(out!.map((d) => d.id)).toEqual(['d1', 'd2', 'd3']);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      'http://depot:3007/api/v1/depots?limit=100&page=1&includeArea=true',
      'http://depot:3007/api/v1/depots?limit=100&page=2&includeArea=true',
      'http://depot:3007/api/v1/depots?limit=100&page=3&includeArea=true',
    ]);
  });

  it('asks for the drawn area and reads it, treating a malformed one as radius routing', async () => {
    const ring = [
      { lat: 0, lng: 0 },
      { lat: 0, lng: 1 },
      { lat: 1, lng: 1 },
    ];
    fetchMock.mockResolvedValue(
      res({
        body: {
          items: [
            { ...depotRow('poly'), serviceArea: [ring] },
            { ...depotRow('none') },
            { ...depotRow('bad'), serviceArea: [[{ lat: 'x' }]] },
          ],
          totalPages: 1,
        },
      }),
    );
    const out = await new DepotDirectoryHttpAdapter(makeConfig()).listActiveDepots();
    expect(String(fetchMock.mock.calls[0][0])).toContain('includeArea=true');
    expect(out!.map((d) => d.serviceArea)).toEqual([[ring], null, null]);
  });

  it('returns null, not a partial list, when a later page fails', async () => {
    fetchMock
      .mockResolvedValueOnce(res({ body: { items: [depotRow('d1')], totalPages: 2 } }))
      .mockResolvedValueOnce(res({ ok: false, status: 503 }));
    expect(await new DepotDirectoryHttpAdapter(makeConfig()).listActiveDepots()).toBeNull();
  });

  it('stops at the page ceiling when depot-service never stops claiming more', async () => {
    fetchMock.mockResolvedValue(res({ body: { items: [depotRow('d1')], totalPages: 9999 } }));
    const out = await new DepotDirectoryHttpAdapter(makeConfig()).listActiveDepots();
    expect(fetchMock).toHaveBeenCalledTimes(50);
    expect(out).toHaveLength(50);
  });

  // The happy-path case above sends neither field, which only ever exercises the "absent"
  // arm of both guards. The opening-hours reader is what decides whether an order can be
  // placed at all, so the arm that actually carries a schedule needs its own proof — and
  // the guard must let a well-formed blob through unchanged rather than flattening it to
  // "not configured", which `isOpenAt` reads as always open.
  it('passes a well-formed schedule and holiday list through untouched', async () => {
    const operatingHours = { mon: { open: '08.00', close: '17.00' } };
    const holidays = [{ date: '2026-12-25', name: 'Natal' }];
    fetchMock.mockResolvedValue(
      res({
        body: {
          items: [
            {
              id: 'd1',
              lat: 1,
              lng: 2,
              serviceRadiusKm: 5,
              deliveryFee: 3000,
              operatingHours,
              holidays,
            },
          ],
        },
      }),
    );
    const out = await new DepotDirectoryHttpAdapter(makeConfig()).listActiveDepots();
    expect(out![0].operatingHours).toEqual(operatingHours);
    expect(out![0].holidays).toEqual(holidays);
  });

  // A JSON column can hold anything. Neither shape below is a schedule, and reading either
  // as one would let `isOpenAt` decide the depot's trading hours off garbage — so both
  // collapse to "not configured", which is the always-open reading, never a silent close.
  it('reads a malformed schedule blob as "not configured" rather than as a schedule', async () => {
    fetchMock.mockResolvedValue(
      res({
        body: {
          items: [
            {
              id: 'd1',
              lat: 1,
              lng: 2,
              serviceRadiusKm: 5,
              deliveryFee: 3000,
              operatingHours: ['08.00-17.00'],
              holidays: 'Natal',
            },
          ],
        },
      }),
    );
    const out = await new DepotDirectoryHttpAdapter(makeConfig()).listActiveDepots();
    expect(out![0].operatingHours).toEqual({});
    expect(out![0].holidays).toEqual([]);
  });

  it('returns null on non-2xx', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    expect(await new DepotDirectoryHttpAdapter(makeConfig()).listActiveDepots()).toBeNull();
  });

  // Depot SOP §3: the phone numbers come off an internal-key route, never the public
  // projection — they belong to depot staff and must not be scrapeable anonymously.
  it('reads depot contacts over the internal-key route', async () => {
    fetchMock.mockResolvedValue(
      res({ body: { depots: [{ id: 'd1', name: 'Depot Cikini', contactPhone: '0811' }] } }),
    );
    const out = await new DepotDirectoryHttpAdapter(makeConfig()).listContacts();
    expect(out).toEqual([{ id: 'd1', name: 'Depot Cikini', contactPhone: '0811' }]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://depot:3007/api/v1/depots/internal/contacts');
    expect(init.headers['x-internal-key']).toBe(KEY);
  });

  it('returns null for contacts on a non-2xx, a bad body, or a missing internal key', async () => {
    fetchMock.mockResolvedValueOnce(res({ ok: false, status: 500 }));
    expect(await new DepotDirectoryHttpAdapter(makeConfig()).listContacts()).toBeNull();

    fetchMock.mockResolvedValueOnce(res({ body: {} }));
    expect(await new DepotDirectoryHttpAdapter(makeConfig()).listContacts()).toBeNull();

    fetchMock.mockClear();
    expect(
      await new DepotDirectoryHttpAdapter(makeConfig({ internalServiceKey: '' })).listContacts(),
    ).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads the depot owner over the internal-key route', async () => {
    fetchMock.mockResolvedValue(res({ body: { ownerId: 'owner-9', ownershipType: 'WARALABA' } }));
    const out = await new DepotDirectoryHttpAdapter(makeConfig()).findOwner('d1');
    // A depot-service that predates multi-owner depots sends only ownerId: one owner, 100%.
    expect(out).toEqual({
      ownerId: 'owner-9',
      owners: [{ ownerId: 'owner-9', sharePct: 100, isPrimary: true }],
      ownershipType: 'WARALABA',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://depot:3007/api/v1/depots/internal/d1/owner');
    expect(init.headers['x-internal-key']).toBe(KEY);
  });

  it('reports an ownerless franchise depot rather than flattening it to null', async () => {
    fetchMock.mockResolvedValue(res({ body: { ownerId: null, ownershipType: 'WARALABA' } }));
    expect(await new DepotDirectoryHttpAdapter(makeConfig()).findOwner('d1')).toEqual({
      ownerId: null,
      owners: [],
      ownershipType: 'WARALABA',
    });
  });

  it('reads every owner and asks as of the order completion time', async () => {
    const owners = [
      { ownerId: 'a', sharePct: 60, isPrimary: true },
      { ownerId: 'b', sharePct: 40, isPrimary: false },
    ];
    fetchMock.mockResolvedValue(res({ body: { ownerId: 'a', owners, ownershipType: 'WARALABA' } }));
    const asOf = new Date('2026-05-01T10:00:00.000Z');
    const out = await new DepotDirectoryHttpAdapter(makeConfig()).findOwner('d1', asOf);
    expect(out).toEqual({ ownerId: 'a', owners, ownershipType: 'WARALABA' });
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://depot:3007/api/v1/depots/internal/d1/owner?asOf=2026-05-01T10%3A00%3A00.000Z',
    );
  });

  it('treats a malformed owners list or a missing ownership type as no answer', async () => {
    for (const body of [
      { ownerId: 'a', owners: [{ ownerId: 'a' }], ownershipType: 'WARALABA' },
      { ownerId: 'a', owners: 'x', ownershipType: 'WARALABA' },
      {},
      { ownerId: 'a' },
    ]) {
      fetchMock.mockResolvedValueOnce(res({ body }));
      expect(await new DepotDirectoryHttpAdapter(makeConfig()).findOwner('d1')).toBeNull();
    }
  });

  it('returns null for a non-2xx and a missing internal key', async () => {
    fetchMock.mockResolvedValueOnce(res({ ok: false, status: 404 }));
    expect(await new DepotDirectoryHttpAdapter(makeConfig()).findOwner('d1')).toBeNull();

    fetchMock.mockClear();
    expect(
      await new DepotDirectoryHttpAdapter(makeConfig({ internalServiceKey: '' })).findOwner('d1'),
    ).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // S2. `gallonsReturned`/`gallonsDamaged` were hardcoded null in the daily report; the
  // slip that answers them is written in depot-service.
  it('reads gallons returned over a window with the internal key', async () => {
    fetchMock.mockResolvedValue(res({ body: { gallons: 14, damaged: 3 } }));
    const from = new Date('2026-07-14T17:00:00.000Z');
    const to = new Date('2026-07-15T17:00:00.000Z');
    const out = await new DepotDirectoryHttpAdapter(makeConfig()).gallonReturns('d1', from, to);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `http://depot:3007/api/v1/gallon-outstanding/internal/returns-range?depotId=d1&from=${from.toISOString()}&to=${to.toISOString()}`,
    );
    expect((init as { headers: Record<string, string> }).headers['x-internal-key']).toBe(KEY);
    expect(out).toEqual({ gallons: 14, damaged: 3 });
  });

  it('reads a partial returns body as zeroes, not as an outage', async () => {
    fetchMock.mockResolvedValue(res({ body: {} }));
    expect(
      await new DepotDirectoryHttpAdapter(makeConfig()).gallonReturns('d1', new Date(), new Date()),
    ).toEqual({ gallons: 0, damaged: 0 });
  });

  // Null, not zero: "no empties came back today" is a real operational fact.
  it.each([
    ['there is no internal key', { internalServiceKey: '' }, false],
    ['depot-service answers non-2xx', {}, true],
  ])('returns null when %s', async (_label, over, callsFetch) => {
    if (callsFetch) fetchMock.mockResolvedValue(res({ ok: false, status: 503 }));
    const out = await new DepotDirectoryHttpAdapter(makeConfig(over)).gallonReturns(
      'd1',
      new Date(),
      new Date(),
    );
    expect(out).toBeNull();
    if (!callsFetch) expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns null when depot-service is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    expect(
      await new DepotDirectoryHttpAdapter(makeConfig()).gallonReturns('d1', new Date(), new Date()),
    ).toBeNull();
  });

  // HD-4: the QRIS pay card on a WhatsApp order's tracking page.
  it("reads one depot's QRIS from the internal-key route", async () => {
    fetchMock.mockResolvedValue(res({ body: { qrisImageUrl: 'https://f.invalid/q.png' } }));
    const out = await new DepotDirectoryHttpAdapter(makeConfig()).qrisImageUrl('d 1');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://depot:3007/api/v1/depots/internal/d%201/qris');
    expect((init as { headers: Record<string, string> }).headers['x-internal-key']).toBe(KEY);
    expect(out).toBe('https://f.invalid/q.png');
  });

  it.each([
    ['the depot has none', { qrisImageUrl: null }],
    ['the url is blank', { qrisImageUrl: '  ' }],
    ['the body has no url', {}],
  ])('reads no QRIS when %s', async (_label, body) => {
    fetchMock.mockResolvedValue(res({ body }));
    expect(await new DepotDirectoryHttpAdapter(makeConfig()).qrisImageUrl('d1')).toBeNull();
  });

  it('reads no QRIS without a key, on non-2xx, or when depot-service is unreachable', async () => {
    expect(
      await new DepotDirectoryHttpAdapter(makeConfig({ internalServiceKey: '' })).qrisImageUrl('d1'),
    ).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(res({ ok: false, status: 404 }));
    expect(await new DepotDirectoryHttpAdapter(makeConfig()).qrisImageUrl('d1')).toBeNull();
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    expect(await new DepotDirectoryHttpAdapter(makeConfig()).qrisImageUrl('d1')).toBeNull();
  });
});

// I1: the ledger every later deposit refund is measured against. This adapter is the one
// in this file that must NOT fail open — it runs from the completion outbox precisely so a
// failure is retried instead of lost.
describe('GallonIssueHttpAdapter', () => {
  const event = { depotId: 'd1', orderId: 'o1', customerId: 'c1', quantity: 2 };

  it('books the empties against the depot, keyed by the order, with no amount', async () => {
    fetchMock.mockResolvedValue(res({ body: { id: 'gi1' } }));
    await new GallonIssueHttpAdapter(
      makeConfig({ depotServiceUrl: 'http://depot:3007' }),
    ).orderDelivered(event);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://depot:3007/api/v1/depots/d1/gallon-issues/internal/from-order');
    expect(init.headers['x-internal-key']).toBe(KEY);
    const body = JSON.parse(init.body) as Record<string, unknown>;
    expect(body).toEqual({ orderId: 'o1', customerId: 'c1', quantity: 2 });
    // The deposit is derived at the depot from its own rate. A caller that could name it
    // could book money the depot never charged.
    expect('depositHeld' in body).toBe(false);
  });

  it('carries the counter refill empties on the same booking (HD-6)', async () => {
    fetchMock.mockResolvedValue(res({ body: { id: 'gi3' } }));
    await new GallonIssueHttpAdapter(
      makeConfig({ depotServiceUrl: 'http://depot:3007' }),
    ).orderDelivered({ ...event, emptiesReturned: 1 });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body) as Record<string, unknown>;
    expect(body).toEqual({ orderId: 'o1', customerId: 'c1', quantity: 2, emptiesReturned: 1 });
  });

  it('reverses a voided counter sale on the depot, fail-closed (HD-6)', async () => {
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(res({ body: { reversedIssue: true } }));
    const adapter = new GallonIssueHttpAdapter(
      makeConfig({ depotServiceUrl: 'http://depot:3007' }),
    );
    await adapter.orderVoided({ depotId: 'd1', orderId: 'o1' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://depot:3007/api/v1/depots/d1/gallon-issues/internal/void-order');
    expect(init.headers['x-internal-key']).toBe(KEY);
    expect(JSON.parse(init.body)).toEqual({ orderId: 'o1' });

    fetchMock.mockResolvedValue(res({ ok: false, status: 503 }));
    await expect(adapter.orderVoided({ depotId: 'd1', orderId: 'o1' })).rejects.toThrow(/503/);

    fetchMock.mockClear();
    await new GallonIssueHttpAdapter(makeConfig({ depotServiceUrl: '' })).orderVoided({
      depotId: 'd1',
      orderId: 'o1',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('omits the customer for an anonymous counter sale', async () => {
    fetchMock.mockResolvedValue(res({ body: { id: 'gi2' } }));
    await new GallonIssueHttpAdapter(
      makeConfig({ depotServiceUrl: 'http://depot:3007' }),
    ).orderDelivered({ ...event, customerId: null });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body) as Record<string, unknown>;
    expect(body).toEqual({ orderId: 'o1', quantity: 2 });
  });

  // Fails CLOSED, unlike every other adapter here. A swallowed failure is a deposit the
  // depot holds in fact and not in its book, and the next courier return then refunds Rp0.
  it('throws on a refusal so the outbox retries instead of losing the booking', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 503 }));
    await expect(
      new GallonIssueHttpAdapter(
        makeConfig({ depotServiceUrl: 'http://depot:3007' }),
      ).orderDelivered(event),
    ).rejects.toThrow(/503/);
  });

  // The one thing it will not retry forever against: a deployment with no depot
  // integration at all. That is a configuration fact, not an outage.
  it('skips silently when depot integration is not configured', async () => {
    fetchMock.mockClear();
    await new GallonIssueHttpAdapter(makeConfig({ depotServiceUrl: '' })).orderDelivered(event);
    await new GallonIssueHttpAdapter(
      makeConfig({ depotServiceUrl: 'http://depot:3007', internalServiceKey: '' }),
    ).orderDelivered(event);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('FranchiseRevenueHttpAdapter', () => {
  const event = {
    orderId: 'o1',
    orderNumber: 'HM-1',
    franchiseOwnerId: 'owner-9',
    owners: [{ ownerId: 'owner-9', sharePct: 100, isPrimary: true }],
    depotId: 'd1',
    amountIdr: 240000,
    // Goods before discount — the commission base, separate from the credited total.
    commissionBaseIdr: 200000,
    completedAt: '2026-07-28T00:00:00.000Z',
  };

  it('posts the completed order with the internal key', async () => {
    fetchMock.mockResolvedValue(res({ body: { recorded: true } }));
    await new FranchiseRevenueHttpAdapter(
      makeConfig({ payoutServiceUrl: 'http://payout:3016' }),
    ).orderCompleted(event);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://payout:3016/api/v1/payout/revenue/internal');
    expect(init.headers['x-internal-key']).toBe(KEY);
    expect(JSON.parse(init.body)).toMatchObject({
      orderId: 'o1',
      amountIdr: 240000,
      commissionBaseIdr: 200000,
      franchiseOwnerId: 'owner-9',
    });
    // A sole owner goes out in the old shape, so an older payout-service still accepts it.
    expect(JSON.parse(init.body)).not.toHaveProperty('owners');
  });

  it('names every owner when a depot has several', async () => {
    fetchMock.mockResolvedValue(res({ body: { recorded: true } }));
    const owners = [
      { ownerId: 'owner-9', sharePct: 60, isPrimary: true },
      { ownerId: 'owner-8', sharePct: 40, isPrimary: false },
    ];
    await new FranchiseRevenueHttpAdapter(
      makeConfig({ payoutServiceUrl: 'http://payout:3016' }),
    ).orderCompleted({ ...event, owners });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      franchiseOwnerId: 'owner-9',
      owners,
    });
  });

  it('skips the push when payout integration is not configured', async () => {
    await new FranchiseRevenueHttpAdapter(makeConfig({ payoutServiceUrl: '' })).orderCompleted(
      event,
    );
    await new FranchiseRevenueHttpAdapter(
      makeConfig({ payoutServiceUrl: 'http://payout:3016', internalServiceKey: '' }),
    ).orderCompleted(event);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  /*
   * Still swallowed — and now it says NULL rather than nothing, which is a distinction the
   * caller acts on: order.service.ts alerts on a franchise depot that books a 0% commission,
   * and payout being unreachable must not read as a measured zero. An outage would otherwise
   * send somebody hunting a commission_schemes row that is probably right there.
   */
  it('swallows a payout failure and reports NO ANSWER, not a commission of zero', async () => {
    fetchMock.mockResolvedValueOnce(res({ ok: false, status: 500 }));
    await expect(
      new FranchiseRevenueHttpAdapter(
        makeConfig({ payoutServiceUrl: 'http://payout:3016' }),
      ).orderCompleted(event),
    ).resolves.toBeNull();

    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(
      new FranchiseRevenueHttpAdapter(
        makeConfig({ payoutServiceUrl: 'http://payout:3016' }),
      ).orderCompleted(event),
    ).resolves.toBeNull();
  });

  // The whole point of the change: payout has always returned commissionPct here, and the
  // adapter threw the body away.
  it('reports the commission payout actually applied', async () => {
    const adapter = new FranchiseRevenueHttpAdapter(
      makeConfig({ payoutServiceUrl: 'http://payout:3016' }),
    );
    fetchMock.mockResolvedValueOnce(
      res({ body: { recorded: true, commissionPct: 0, schemeSet: true } }),
    );
    await expect(adapter.orderCompleted(event)).resolves.toEqual({
      commissionPct: 0,
      schemeSet: true,
    });
    // A payout that does not say (an older image mid-deploy) is "not set": the alert stays on.
    fetchMock.mockResolvedValueOnce(res({ body: { recorded: true, commissionPct: 15 } }));
    await expect(adapter.orderCompleted(event)).resolves.toEqual({
      commissionPct: 15,
      schemeSet: false,
    });
  });

  /*
   * A 200 whose body is not JSON at all — a proxy's HTML error page is the usual one. The
   * parse must fail to NO ANSWER, never to a commission of zero, for the same reason as the
   * outage case: a manufactured zero sends somebody hunting a scheme row that is fine.
   */
  it('treats a body that will not parse as no answer', async () => {
    fetchMock.mockResolvedValueOnce(res({ throwJson: true }));
    await expect(
      new FranchiseRevenueHttpAdapter(
        makeConfig({ payoutServiceUrl: 'http://payout:3016' }),
      ).orderCompleted(event),
    ).resolves.toBeNull();
  });

  // A body that is not the shape we expect is NO ANSWER. Reading a missing field as 0 would
  // manufacture the exact finding this exists to report.
  it('treats an unparseable body as no answer rather than zero', async () => {
    fetchMock.mockResolvedValueOnce(res({ body: { recorded: true } }));
    await expect(
      new FranchiseRevenueHttpAdapter(
        makeConfig({ payoutServiceUrl: 'http://payout:3016' }),
      ).orderCompleted(event),
    ).resolves.toBeNull();
  });

  it('posts the void so the owner stops being paid for a reversed order', async () => {
    fetchMock.mockResolvedValue(res({ body: { voided: true } }));
    await new FranchiseRevenueHttpAdapter(
      makeConfig({ payoutServiceUrl: 'http://payout:3016' }),
    ).orderVoided('o1', 'refund');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://payout:3016/api/v1/payout/revenue/internal/void');
    expect(init.headers['x-internal-key']).toBe(KEY);
    expect(JSON.parse(init.body)).toEqual({ orderId: 'o1', reason: 'refund' });
  });

  it('skips the void when payout integration is not configured', async () => {
    await new FranchiseRevenueHttpAdapter(makeConfig({ payoutServiceUrl: '' })).orderVoided(
      'o1',
      'refund',
    );
    await new FranchiseRevenueHttpAdapter(
      makeConfig({ payoutServiceUrl: 'http://payout:3016', internalServiceKey: '' }),
    ).orderVoided('o1', 'refund');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws on a payout failure on the void — the FRANCHISE_REVENUE_VOID outbox row retries it', async () => {
    fetchMock.mockResolvedValueOnce(res({ ok: false, status: 500 }));
    await expect(
      new FranchiseRevenueHttpAdapter(
        makeConfig({ payoutServiceUrl: 'http://payout:3016' }),
      ).orderVoided('o1', 'refund'),
    ).rejects.toThrow('500');

    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(
      new FranchiseRevenueHttpAdapter(
        makeConfig({ payoutServiceUrl: 'http://payout:3016' }),
      ).orderVoided('o1', 'refund'),
    ).rejects.toThrow('ECONNREFUSED');
  });
});

describe('DepotPricingHttpAdapter', () => {
  it('returns empty map for no product ids', async () => {
    const out = await new DepotPricingHttpAdapter(makeConfig()).getPrices('d1', []);
    expect(out.prices.size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('builds price map from rows', async () => {
    fetchMock.mockResolvedValue(
      res({
        body: [
          { productId: 'p1', sellPrice: 21000 },
          { productId: 'p2', adjustType: 'PERCENT', value: 10 },
        ],
      }),
    );
    const out = await new DepotPricingHttpAdapter(makeConfig()).getPrices('d1', ['p1', 'p2']);
    expect(out.prices.get('p1')).toEqual({ sellPrice: 21000 });
    expect(out.prices.get('p2')).toEqual({ adjustType: 'PERCENT', value: 10 });
  });

  it('returns empty map (fail open) on non-2xx', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    const out = await new DepotPricingHttpAdapter(makeConfig()).getPrices('d1', ['p1']);
    expect(out.prices.size).toBe(0);
  });
});

describe('ForecastCoordinationHttpAdapter', () => {
  it('skips without key', async () => {
    await new ForecastCoordinationHttpAdapter(
      makeConfig({ internalServiceKey: '' }),
    ).ingestCompletedOrder(order());
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('posts on happy path + fails open on non-2xx', async () => {
    fetchMock.mockResolvedValueOnce(res({ ok: true }));
    await new ForecastCoordinationHttpAdapter(makeConfig()).ingestCompletedOrder(order());
    fetchMock.mockResolvedValueOnce(res({ ok: false, status: 500 }));
    await expect(
      new ForecastCoordinationHttpAdapter(makeConfig()).ingestCompletedOrder(order()),
    ).resolves.toBeUndefined();
  });
});

describe('RecommendationCoordinationHttpAdapter', () => {
  it('skips without key + posts on happy path', async () => {
    await new RecommendationCoordinationHttpAdapter(
      makeConfig({ internalServiceKey: '' }),
    ).recordCompleted(order());
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new RecommendationCoordinationHttpAdapter(makeConfig()).recordCompleted(order());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Flow 7c: each line carries its price, so a promo's free row can be told apart.
    const sent = JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body) as {
      items: { unitPrice?: number }[];
    };
    expect(sent.items.length).toBeGreaterThan(0);
    expect(sent.items.every((i) => typeof i.unitPrice === 'number')).toBe(true);
  });
});

describe('LoyaltyCoordinationHttpAdapter', () => {
  it('skips without key + awards on happy path', async () => {
    await new LoyaltyCoordinationHttpAdapter(makeConfig({ internalServiceKey: '' })).awardPoints(
      'c1',
      'o1',
      50000,
      'd1',
      '',
    );
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new LoyaltyCoordinationHttpAdapter(makeConfig()).awardPoints('c1', 'o1', 50000, 'd1', '');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // Named by order, never by an amount: loyalty-service owns the per-depot earn rate, so a
  // figure computed here would claw back the wrong number at every depot that overrode it.
  it('reverses by order over the internal route', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new LoyaltyCoordinationHttpAdapter(makeConfig()).reversePoints('c1', 'o1', 'Batal');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://loyalty:3009/api/v1/loyalty/internal/reverse-earn');
    const sent = init as { headers: Record<string, string>; body: string };
    expect(sent.headers['x-internal-key']).toBe(KEY);
    expect(JSON.parse(sent.body)).toEqual({ customerId: 'c1', orderId: 'o1', reason: 'Batal' });
  });

  // VOID-1: throws, so the LOYALTY_REVERSE outbox row retries it. The void's inline call ignores
  // the error: the buyer already has their money back, and the void must not stall on loyalty.
  it('reversal throws on no key, non-2xx and unreachable, so the outbox retries', async () => {
    const adapter = new LoyaltyCoordinationHttpAdapter(makeConfig({ internalServiceKey: '' }));
    await expect(adapter.reversePoints('c1', 'o1', 'x')).rejects.toThrow('No internal service key');
    expect(fetchMock).not.toHaveBeenCalled();

    const live = new LoyaltyCoordinationHttpAdapter(makeConfig());
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    await expect(live.reversePoints('c1', 'o1', 'x')).rejects.toThrow('500');
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(live.reversePoints('c1', 'o1', 'x')).rejects.toThrow('ECONNREFUSED');
  });

  it('returns the points loyalty actually awarded, and null when the body carries none', async () => {
    fetchMock.mockResolvedValue(res({ ok: true, body: { pointsEarned: 42 } }));
    await expect(
      new LoyaltyCoordinationHttpAdapter(makeConfig()).awardPoints('c1', 'o1', 50000, 'd1', ''),
    ).resolves.toEqual({ points: 42, tierUpgradedTo: null });

    // The retry of a call whose answer was lost credits nothing new (pointsEarned 0) and reports what the
    // order earned in all: that is the figure the customer is told, so the notice is not lost with the reply.
    fetchMock.mockResolvedValue(res({ ok: true, body: { pointsEarned: 0, pointsOnRecord: 60 } }));
    await expect(
      new LoyaltyCoordinationHttpAdapter(makeConfig()).awardPoints('c1', 'o1', 50000, 'd1', ''),
    ).resolves.toEqual({ points: 60, tierUpgradedTo: null });
    // An order that earned nothing, or whose sale was reversed first, still reads 0.
    fetchMock.mockResolvedValue(res({ ok: true, body: { pointsEarned: 0, pointsOnRecord: 0 } }));
    await expect(
      new LoyaltyCoordinationHttpAdapter(makeConfig()).awardPoints('c1', 'o1', 50000, 'd1', ''),
    ).resolves.toEqual({ points: 0, tierUpgradedTo: null });

    // The tier the earn lifted the customer into rides along; anything that is not a
    // non-empty string (an older loyalty-service omits it) reads as "no upgrade".
    fetchMock.mockResolvedValue(
      res({ ok: true, body: { pointsEarned: 1000, tierUpgradedTo: 'SILVER' } }),
    );
    await expect(
      new LoyaltyCoordinationHttpAdapter(makeConfig()).awardPoints('c1', 'o1', 50000, 'd1', ''),
    ).resolves.toEqual({ points: 1000, tierUpgradedTo: 'SILVER' });
    for (const tierUpgradedTo of [null, '', 7]) {
      fetchMock.mockResolvedValue(res({ ok: true, body: { pointsEarned: 60, tierUpgradedTo } }));
      await expect(
        new LoyaltyCoordinationHttpAdapter(makeConfig()).awardPoints('c1', 'o1', 50000, 'd1', ''),
      ).resolves.toEqual({ points: 60, tierUpgradedTo: null });
    }

    // No count in the body (or an unreadable one) is still a successful award — report
    // unknown rather than a number this service invented from the subtotal.
    fetchMock.mockResolvedValue(res({ ok: true }));
    await expect(
      new LoyaltyCoordinationHttpAdapter(makeConfig()).awardPoints('c1', 'o1', 50000, 'd1', ''),
    ).resolves.toBeNull();
    fetchMock.mockResolvedValue(res({ ok: true, throwJson: true }));
    await expect(
      new LoyaltyCoordinationHttpAdapter(makeConfig()).awardPoints('c1', 'o1', 50000, 'd1', ''),
    ).resolves.toBeNull();
  });

  it('forwards depotId in the POST body', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new LoyaltyCoordinationHttpAdapter(makeConfig()).awardPoints('c1', 'o1', 50000, 'd1', '');
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse((init as RequestInit).body as string)).toMatchObject({
      customerId: 'c1',
      orderId: 'o1',
      subtotal: 50000,
      depotId: 'd1',
    });
  });
});

describe('MembershipHttpAdapter', () => {
  /*
   * E-5: every one of these used to answer a bare `0`, so "this tier is worth nothing",
   * "there is no customer to ask about" and "loyalty-service is down" were the same value.
   * The rate is unchanged; what each answer now also carries is whether it is a fact.
   */
  it('returns 0 without authorization — a guest, not an outage', async () => {
    expect(await new MembershipHttpAdapter(makeConfig()).getDiscountRate('')).toEqual({
      rate: 0,
      unavailable: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('returns a valid discount rate', async () => {
    fetchMock.mockResolvedValue(res({ body: { discountRate: 0.1 } }));
    expect(await new MembershipHttpAdapter(makeConfig()).getDiscountRate('Bearer x')).toEqual({
      rate: 0.1,
      unavailable: false,
    });
  });
  it('clamps an out-of-range rate to 0 — read, and worth nothing', async () => {
    fetchMock.mockResolvedValue(res({ body: { discountRate: 2 } }));
    expect(await new MembershipHttpAdapter(makeConfig()).getDiscountRate('Bearer x')).toEqual({
      rate: 0,
      unavailable: false,
    });
  });
  it('fails open on non-2xx, and says the rate was never read', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    expect(await new MembershipHttpAdapter(makeConfig()).getDiscountRate('Bearer x')).toEqual({
      rate: 0,
      unavailable: true,
    });
  });
  it('scopes the lookup to the fulfilling depot when one is given', async () => {
    fetchMock.mockResolvedValue(res({ body: { discountRate: 0.03 } }));
    await new MembershipHttpAdapter(makeConfig()).getDiscountRate('Bearer x', 'depot 1');
    expect(fetchMock.mock.calls[0][0]).toContain('/loyalty/me?depotId=depot%201');
  });
  it('omits the scope entirely without a depot', async () => {
    fetchMock.mockResolvedValue(res({ body: { discountRate: 0.03 } }));
    await new MembershipHttpAdapter(makeConfig()).getDiscountRate('Bearer x');
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/loyalty\/me$/);
  });
});

describe('NotificationHttpAdapter', () => {
  const send = (phone: string) =>
    new NotificationHttpAdapter(makeConfig()).notify('e', phone, {}, 'c', '');
  const sentPhone = () => JSON.parse(fetchMock.mock.calls.at(-1)?.[1].body).phone;

  // The caller that must not lose a notice (the points a customer has just earned) retries only when a
  // refusal is worth another attempt: the integration is on and the number is one crm would take.
  it('says whether a refused notice is worth trying again: the key is set and the number is usable', () => {
    const adapter = new NotificationHttpAdapter(makeConfig());
    expect(adapter.canNotify('081234567890')).toBe(true);
    expect(adapter.canNotify('+62 812-3456-7890')).toBe(true);
    expect(adapter.canNotify('')).toBe(false);
    expect(adapter.canNotify('hubungi ibu')).toBe(false);
    expect(adapter.canNotify('12345')).toBe(false);
    expect(new NotificationHttpAdapter(makeConfig({ internalServiceKey: '' })).canNotify('081234567890')).toBe(false);
  });

  it('skips without key + notifies on happy path', async () => {
    await new NotificationHttpAdapter(makeConfig({ internalServiceKey: '' })).notify(
      'e',
      '081234567890',
      {},
      'c',
      '',
    );
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(res({ ok: true }));
    await send('081234567890');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  /*
   * crm's SendNotificationDto only accepts digits (optionally +-prefixed) and this adapter
   * is fail-open — a 400 is logged and swallowed. So a human-typed number anywhere upstream
   * (a depot's contact number, the ops alert number) would produce a notification that never
   * arrives and never complains. Normalised once here, where all six callers route through.
   */
  it('strips the separators a human types, keeping a leading +', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await send('0812-3456-7890');
    expect(sentPhone()).toBe('081234567890');
    await send('+62 812 3456 7890');
    expect(sentPhone()).toBe('+6281234567890');
    await send(' (0812) 3456.7890 ');
    expect(sentPhone()).toBe('081234567890');
  });

  it('names a number that is unusable even after stripping, instead of a silent 400', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    for (const bad of ['', 'telp depot', '0812', '-']) {
      fetchMock.mockClear();
      await send(bad);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });

  /*
   * The number does not go into the log.
   *
   * Pino's `redact` cannot reach this one — it walks the object paths of a log record, and
   * an interpolated message is just text by the time pino sees it. auth-service has masked
   * numbers this way for as long as OTP delivery has been logged; the rule was a private
   * static on a service class there, so this service had no copy and logged them whole.
   */
  it('names the unusable number in the log without writing it down', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    fetchMock.mockResolvedValue(res({ ok: true }));
    await send('+62812345678901234');

    const line = String(warn.mock.calls[0]?.[0] ?? '');
    expect(line).not.toContain('+62812345678901234');
    expect(line).toContain('+6281**********234');
    warn.mockRestore();
  });
});

describe('ProductCatalogHttpAdapter', () => {
  it('returns null on 404', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 404 }));
    expect(await new ProductCatalogHttpAdapter(makeConfig()).getProduct('p1', 'd1')).toBeNull();
  });
  it('maps product on happy path', async () => {
    fetchMock.mockResolvedValue(
      res({
        body: {
          id: 'p1',
          name: 'Galon',
          sku: 'G19',
          unit: 'Galon',
          basePrice: 20000,
          active: true,
        },
      }),
    );
    const p = await new ProductCatalogHttpAdapter(makeConfig()).getProduct('p1', 'd1');
    expect(p).toMatchObject({ id: 'p1', basePrice: 20000 });
  });
  it('throws (not fail-open) on non-404 error', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    await expect(new ProductCatalogHttpAdapter(makeConfig()).getProduct('p1', 'd1')).rejects.toThrow();
  });
  it('listActive: the first page of the public catalog, active rows only', async () => {
    fetchMock.mockResolvedValue(
      res({
        body: {
          items: [
            { id: 'p1', name: 'Galon', sku: 'G19', unit: 'Galon', basePrice: 20000, active: true },
            { id: 'p2', name: 'Lama', sku: 'L', unit: 'Pcs', basePrice: 1000, active: false },
          ],
        },
      }),
    );
    const list = await new ProductCatalogHttpAdapter(makeConfig()).listActive(10, 'd1');
    expect(list.map((p) => p.id)).toEqual(['p1']);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://product:3003/api/v1/products?limit=10&page=1&depotId=d1',
    );
    fetchMock.mockResolvedValue(res({ body: {} }));
    expect(await new ProductCatalogHttpAdapter(makeConfig()).listActive(10, 'd1')).toEqual([]);
  });
  it('listActive: an unreadable catalog is CatalogUnavailableError', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 502 }));
    await expect(new ProductCatalogHttpAdapter(makeConfig()).listActive(10, 'd1')).rejects.toBeInstanceOf(CatalogUnavailableError);
  });
});

describe('PromoHttpAdapter', () => {
  /**
   * C4 · handing the voucher back on a void.
   *
   * FAILS OPEN, and that is the whole point of these: the sale is already reversed by the
   * time this runs, so blocking the void over an un-returned voucher would strand the buyer
   * at the counter with neither goods nor refund. Deliberately the opposite of `redeem`,
   * which must fail the checkout (B-6).
   */
  it('release: posts the order id with the internal key', async () => {
    fetchMock.mockResolvedValue(res({ body: { released: true, discountReturned: 5000 } }));
    await new PromoHttpAdapter(makeConfig()).release('order-1');

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toContain('/api/v1/vouchers/release');
    expect(JSON.parse((init as { body: string }).body)).toEqual({ orderId: 'order-1' });
    expect((init as { headers: Record<string, string> }).headers['x-internal-key']).toBeTruthy();
  });

  // CHK-1: a failed checkout names the voucher it tried, so promo-service can keep the slot.
  it('release: sends the tried voucher and buyer along when given', async () => {
    fetchMock.mockResolvedValue(res({ body: { released: false, discountReturned: 0 } }));
    await new PromoHttpAdapter(makeConfig()).release('order-1', {
      code: 'HEMAT10',
      customerId: 'cust-1',
    });

    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse((init as { body: string }).body)).toEqual({
      orderId: 'order-1',
      voucherCode: 'HEMAT10',
      customerId: 'cust-1',
    });
  });

  // 2026-11-20: release THROWS now, so a cancellation's VOUCHER_RELEASE outbox row retries it;
  // the void and checkout paths that want fail-open catch it themselves.
  it('release: throws on a non-2xx, so the outbox retries', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    await expect(new PromoHttpAdapter(makeConfig()).release('order-1')).rejects.toThrow(
      'promo-service responded 500',
    );
  });

  it('release: throws when the transport fails', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(new PromoHttpAdapter(makeConfig()).release('order-1')).rejects.toThrow(
      'ECONNREFUSED',
    );
  });

  it('release: asks nobody, and says so, when no internal key is configured', async () => {
    await expect(
      new PromoHttpAdapter(makeConfig({ internalServiceKey: '' })).release('order-1'),
    ).rejects.toThrow('INTERNAL_SERVICE_KEY');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('quote: returns discount on happy path', async () => {
    fetchMock.mockResolvedValue(res({ body: { discount: 5000 } }));
    const out = await new PromoHttpAdapter(makeConfig()).quote(
      'HEMAT',
      'c1',
      50000,
      3000,
      'Bearer x',
    );
    expect(out).toEqual({ discount: 5000, discountType: undefined });
  });
  /*
   * E-5: `body.discount ?? 0` turned a 200 with no readable discount into a voucher worth
   * nothing — the screen accepted the code, the customer was charged full price, and the
   * order carried a voucher that discounted zero. Every other unreadable answer on this
   * path rejects; this one used to be the exception.
   */
  it.each([
    ['no discount field', {}],
    ['a discount that is not a number', { discount: 'lima ribu' }],
    ['a negative discount', { discount: -5000 }],
  ])('quote: rejects a 200 carrying %s', async (_label, body) => {
    fetchMock.mockResolvedValue(res({ body }));
    await expect(
      new PromoHttpAdapter(makeConfig()).quote('HEMAT', 'c1', 50000, 3000, 'Bearer x'),
    ).rejects.toBeInstanceOf(VoucherRejectedError);
  });

  // A voucher legitimately worth nothing right now is still a readable answer.
  it('quote: accepts an explicit zero discount', async () => {
    fetchMock.mockResolvedValue(res({ body: { discount: 0 } }));
    await expect(
      new PromoHttpAdapter(makeConfig()).quote('HEMAT', 'c1', 50000, 3000, 'Bearer x'),
    ).resolves.toEqual({ discount: 0, discountType: undefined });
  });

  it('quote: forwards discountType so checkout can pick the right ceiling (M5-18)', async () => {
    fetchMock.mockResolvedValue(res({ body: { discount: 3000, discountType: 'FREE_SHIPPING' } }));
    const out = await new PromoHttpAdapter(makeConfig()).quote(
      'ONGKIR',
      'c1',
      50000,
      3000,
      'Bearer x',
    );
    expect(out).toEqual({ discount: 3000, discountType: 'FREE_SHIPPING' });
  });
  it('quote: rejects on non-2xx with server message', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 400, body: { message: 'Kadaluarsa' } }));
    await expect(
      new PromoHttpAdapter(makeConfig()).quote('X', 'c1', 1, 0, 'Bearer x'),
    ).rejects.toBeInstanceOf(VoucherRejectedError);
  });
  it('quote: rejects when the voucher service is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(
      new PromoHttpAdapter(makeConfig()).quote('X', 'c1', 1, 0, 'Bearer x'),
    ).rejects.toBeInstanceOf(VoucherRejectedError);
  });
  // B-6: a blank internal key used to make redeem a no-op, so every voucher was honoured
  // for free until someone noticed. A config fault is not permission to give away money.
  it('redeem: refuses without an internal key, posts on the happy path', async () => {
    await expect(
      new PromoHttpAdapter(makeConfig({ internalServiceKey: '' })).redeem('X', 'c', 'o', 1, 0, ''),
    ).rejects.toBeInstanceOf(VoucherRejectedError);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValue(res({ ok: true }));
    await new PromoHttpAdapter(makeConfig()).redeem('X', 'c', 'o', 1, 0, '');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// Every branch here decides whether cash may be taken, so every branch has to say NO
// unless depot-service positively confirms the caller is on the counter.
describe('CashierShiftHttpAdapter', () => {
  const shift = (over: Partial<Record<string, unknown>> = {}) =>
    new CashierShiftHttpAdapter(makeConfig(over));

  it('confirms an open shift and carries the caller token to that depot', async () => {
    fetchMock.mockResolvedValue(
      res({ ok: true, body: { id: 'shift-1', openedAt: '2026-08-20T01:00:00.000Z' } }),
    );
    expect(await shift().hasOpenShift('depot-1', 'Bearer t')).toBe(true);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://depot:3007/api/v1/cashier-shifts/current?depotId=depot-1');
    expect((init as { headers: Record<string, string> }).headers.authorization).toBe('Bearer t');
  });

  /**
   * C5: this endpoint has always returned the shift; the adapter read `id` to answer
   * yes/no and threw the rest away. `openedAt` is what tells a sale that belongs to the
   * drawer still open from one that belongs to a drawer already counted.
   */
  it('keeps the shift id and the time it opened', async () => {
    fetchMock.mockResolvedValue(
      res({ ok: true, body: { id: 'shift-1', openedAt: '2026-08-20T01:00:00.000Z' } }),
    );
    await expect(shift().openShift('depot-1', 'Bearer t')).resolves.toEqual({
      id: 'shift-1',
      openedAt: new Date('2026-08-20T01:00:00.000Z'),
    });
  });

  // A body without openedAt cannot answer the void question, so it is not a shift here.
  it('treats a shift with no openedAt as none', async () => {
    fetchMock.mockResolvedValue(res({ ok: true, body: { id: 'shift-1' } }));
    await expect(shift().openShift('depot-1', 'Bearer t')).resolves.toBeNull();
  });

  // depot-service answering `null` is not a failure: the caller simply is not on the counter.
  it('reads a null body as "no shift"', async () => {
    fetchMock.mockResolvedValue(res({ ok: true, body: null }));
    expect(await shift().hasOpenShift('depot-1', 'Bearer t')).toBe(false);
  });

  it('refuses without a token, and never asks', async () => {
    expect(await shift().hasOpenShift('depot-1', '')).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses when depot-service is unconfigured', async () => {
    expect(await shift({ depotServiceUrl: '' }).hasOpenShift('depot-1', 'Bearer t')).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails CLOSED on a non-2xx', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    expect(await shift().hasOpenShift('depot-1', 'Bearer t')).toBe(false);
  });

  it('fails CLOSED when depot-service is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    expect(await shift().hasOpenShift('depot-1', 'Bearer t')).toBe(false);
  });

  it('fails CLOSED on an unparseable body', async () => {
    fetchMock.mockResolvedValue(res({ ok: true, throwJson: true }));
    expect(await shift().hasOpenShift('depot-1', 'Bearer t')).toBe(false);
  });
});

// The only outbound call here that must throw rather than log-and-continue: this IS the
// money. A silent failure would mark a sale reversed while payment-service still holds it.
describe('PaymentReversalHttpAdapter', () => {
  const reversal = (over: Partial<Record<string, unknown>> = {}) =>
    new PaymentReversalHttpAdapter(
      makeConfig({ paymentServiceUrl: 'http://payment:3005', ...over }),
    );

  // K2.3: same shape, different endpoint — and the endpoint is the whole difference.
  it('cancelForOrder posts to the cancellation endpoint, not the void one', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await reversal().cancelForOrder('order-1', 'Dibatalkan pelanggan');
    const [url, sent] = fetchMock.mock.calls[0] as [
      string,
      { headers: Record<string, string>; body: string },
    ];
    expect(url).toBe('http://payment:3005/api/v1/payments/internal/cancel-for-order');
    expect(sent.headers['x-internal-key']).toBe(KEY);
    expect(JSON.parse(sent.body)).toEqual({ orderId: 'order-1', reason: 'Dibatalkan pelanggan' });
  });

  it('requestRefundForOrder posts to the refund-request endpoint (D1)', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await reversal().requestRefundForOrder('order-1', 'Gagal');
    const [url, sent] = fetchMock.mock.calls[0] as [string, { body: string }];
    expect(url).toBe('http://payment:3005/api/v1/payments/internal/request-refund-for-order');
    expect(JSON.parse(sent.body)).toEqual({ orderId: 'order-1', reason: 'Gagal' });
  });

  it('posts the order and reason with the internal key', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await reversal().voidForOrder('order-1', 'Salah ukuran');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://payment:3005/api/v1/payments/internal/void-for-order');
    const sent = init as { headers: Record<string, string>; body: string };
    expect(sent.headers['x-internal-key']).toBe(KEY);
    expect(JSON.parse(sent.body)).toEqual({ orderId: 'order-1', reason: 'Salah ukuran' });
  });

  it.each([
    ['payment-service is unconfigured', { paymentServiceUrl: '' }],
    ['there is no internal key', { internalServiceKey: '' }],
  ])('throws rather than skip when %s', async (_label, over) => {
    await expect(reversal(over).voidForOrder('order-1', 'x')).rejects.toBeInstanceOf(
      PaymentReversalFailedError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws on a non-2xx', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    await expect(reversal().voidForOrder('order-1', 'x')).rejects.toBeInstanceOf(
      PaymentReversalFailedError,
    );
  });

  it('throws when payment-service is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(reversal().voidForOrder('order-1', 'x')).rejects.toBeInstanceOf(
      PaymentReversalFailedError,
    );
  });
});

// S2. The daily report's two cash figures. Unlike the reversal above this fails SOFT: it
// only reports on money already moved, and a report that refuses to render because one
// service blinked is worse than one that says "—".
describe('PaymentCashHttpAdapter', () => {
  const cash = (over: Partial<Record<string, unknown>> = {}) =>
    new PaymentCashHttpAdapter(makeConfig({ paymentServiceUrl: 'http://payment:3005', ...over }));

  it('POSTs the order ids with the internal key and returns the split', async () => {
    fetchMock.mockResolvedValue(
      res({
        ok: true,
        body: { total: 40000, count: 1, byOrder: [{ orderId: 'o1', amountIdr: 40000 }] },
      }),
    );
    const rows = await cash().cashByOrder(['o1', 'o2']);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://payment:3005/api/v1/payments/internal/cash-collected');
    const sent = init as { method: string; headers: Record<string, string>; body: string };
    expect(sent.method).toBe('POST');
    expect(sent.headers['x-internal-key']).toBe(KEY);
    expect(JSON.parse(sent.body)).toEqual({ orderIds: ['o1', 'o2'] });
    expect(rows).toEqual([{ orderId: 'o1', amountIdr: 40000 }]);
  });

  it('short-circuits an empty id set without a round-trip', async () => {
    expect(await cash().cashByOrder([])).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads a body with no byOrder as an empty split, not as an outage', async () => {
    fetchMock.mockResolvedValue(res({ ok: true, body: { total: 0, count: 0 } }));
    expect(await cash().cashByOrder(['o1'])).toEqual([]);
  });

  it('GETs the depot window and rounds the total', async () => {
    fetchMock.mockResolvedValue(res({ ok: true, body: { total: 25000.4, count: 2 } }));
    const from = new Date('2026-07-14T17:00:00.000Z');
    const to = new Date('2026-07-15T17:00:00.000Z');
    const total = await cash().depotCash('depot-1', from, to);
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `http://payment:3005/api/v1/payments/internal/depot-cash?depotId=depot-1&from=${from.toISOString()}&to=${to.toISOString()}`,
    );
    expect(total).toBe(25000);
  });

  it('reads a body with no total as zero', async () => {
    fetchMock.mockResolvedValue(res({ ok: true, body: {} }));
    expect(await cash().depotCash('depot-1', new Date(), new Date())).toBe(0);
  });

  it.each([
    ['payment-service is unconfigured', { paymentServiceUrl: '' }],
    ['there is no internal key', { internalServiceKey: '' }],
  ])('returns null rather than 0 when %s', async (_label, over) => {
    expect(await cash(over).cashByOrder(['o1'])).toBeNull();
    expect(await cash(over).depotCash('depot-1', new Date(), new Date())).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Null, not 0. "payment-service is down" and "the courier collected nothing" are
  // different answers, and one of them means somebody is holding cash nobody counted.
  it('returns null on a non-2xx and on an unreachable service', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 503 }));
    expect(await cash().cashByOrder(['o1'])).toBeNull();
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    expect(await cash().depotCash('depot-1', new Date(), new Date())).toBeNull();
  });
});

// S2. `slaPct` on the monthly review. order-service has no delivery timings — an order's
// status says it was delivered, never whether it was late — so this asks the service that
// measures it, and fails soft rather than inferring a percentage.
describe('DeliverySlaHttpAdapter', () => {
  const sla = (over: Partial<Record<string, unknown>> = {}) =>
    new DeliverySlaHttpAdapter(makeConfig({ deliveryServiceUrl: 'http://delivery:3006', ...over }));

  it('asks for one depot over the window with the internal key', async () => {
    fetchMock.mockResolvedValue(res({ body: { slaRate: 0.876, totalDelivered: 40 } }));
    const from = new Date('2026-06-30T17:00:00.000Z');
    const to = new Date('2026-07-31T17:00:00.000Z');
    expect(await sla().onTimeRate('d1', from, to)).toBe(0.876);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `http://delivery:3006/api/v1/reports/internal/sla?depotIds=d1&from=${from.toISOString()}&to=${to.toISOString()}`,
    );
    expect((init as { headers: Record<string, string> }).headers['x-internal-key']).toBe(KEY);
  });

  // slaRate is 0 when nothing was delivered. That is a true statement about a quiet month
  // and a false one about a depot's punctuality, so it must not reach the screen as 0%.
  it('returns null for a window with no deliveries', async () => {
    fetchMock.mockResolvedValue(res({ body: { slaRate: 0, totalDelivered: 0 } }));
    expect(await sla().onTimeRate('d1', new Date(), new Date())).toBeNull();
  });

  it('returns null when the body carries no rate', async () => {
    fetchMock.mockResolvedValue(res({ body: { totalDelivered: 12 } }));
    expect(await sla().onTimeRate('d1', new Date(), new Date())).toBeNull();
  });

  it.each([
    ['delivery-service is unconfigured', { deliveryServiceUrl: '' }],
    ['there is no internal key', { internalServiceKey: '' }],
  ])('returns null without a round-trip when %s', async (_label, over) => {
    expect(await sla(over).onTimeRate('d1', new Date(), new Date())).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns null on a non-2xx and when delivery-service is unreachable', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    expect(await sla().onTimeRate('d1', new Date(), new Date())).toBeNull();
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    expect(await sla().onTimeRate('d1', new Date(), new Date())).toBeNull();
  });
});

// S2. The cost side of net profit: goods + till from depot-service, payroll from hr-service.
// One adapter for two services because it is one question — splitting it would let a caller
// fetch half a P&L and believe it had one.
describe('DepotCostsHttpAdapter', () => {
  const costs = (over: Partial<Record<string, unknown>> = {}) =>
    new DepotCostsHttpAdapter(makeConfig({ hrServiceUrl: 'http://hr:3018', ...over }));
  const FROM = new Date('2026-06-30T17:00:00.000Z');
  const TO = new Date('2026-07-31T17:00:00.000Z');

  it('reads goods and till from depot-service over the internal key', async () => {
    fetchMock.mockResolvedValue(res({ body: { cogsIdr: 4_000_000, opexIdr: 1_900_000 } }));
    const out = await costs().costs('d1', FROM, TO);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `http://depot:3007/api/v1/cashbook/internal/depot-costs?depotId=d1&from=${FROM.toISOString()}&to=${TO.toISOString()}`,
    );
    expect((init as { headers: Record<string, string> }).headers['x-internal-key']).toBe(KEY);
    expect(out).toEqual({ cogsIdr: 4_000_000, opexIdr: 1_900_000 });
  });

  it('reads payroll for the REPORTED month, not for today', async () => {
    fetchMock.mockResolvedValue(res({ body: { payrollMtdNet: 3_000_000 } }));
    expect(await costs().payroll('d1', '2026-07')).toBe(3_000_000);
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'http://hr:3018/api/v1/hr-reports/internal/depot-summary?depotId=d1&periodMonth=2026-07',
    );
  });

  it('reads a partial body as zeroes once the service did answer', async () => {
    fetchMock.mockResolvedValue(res({ body: {} }));
    expect(await costs().costs('d1', FROM, TO)).toEqual({ cogsIdr: 0, opexIdr: 0 });
    expect(await costs().payroll('d1', '2026-07')).toBe(0);
  });

  // Null per source, so the SERVICE can refuse to publish a partial profit. This layer only
  // says honestly which half it could not get.
  it.each([
    ['depot-service is unconfigured', { depotServiceUrl: '' }, 'costs'],
    ['hr-service is unconfigured', { hrServiceUrl: '' }, 'payroll'],
    ['there is no internal key', { internalServiceKey: '' }, 'costs'],
  ])('returns null without a round-trip when %s', async (_label, over, which) => {
    const a = costs(over);
    const out =
      which === 'costs' ? await a.costs('d1', FROM, TO) : await a.payroll('d1', '2026-07');
    expect(out).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns null on a non-2xx and when the service is unreachable', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    expect(await costs().costs('d1', FROM, TO)).toBeNull();
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    expect(await costs().payroll('d1', '2026-07')).toBeNull();
  });

  it('reads the governance figures over the internal key', async () => {
    fetchMock.mockResolvedValue(
      res({
        body: {
          approvalsReviewed: 3,
          opnameVarianceIdr: -40_000,
          settlementVarianceIdr: -20_000,
          daysClosed: 30,
        },
      }),
    );
    const out = await costs().governance('d1', FROM, TO);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `http://depot:3007/api/v1/reports/internal/governance?depotId=d1&from=${FROM.toISOString()}&to=${TO.toISOString()}`,
    );
    expect((init as { headers: Record<string, string> }).headers['x-internal-key']).toBe(KEY);
    expect(out).toEqual({
      approvalsReviewed: 3,
      opnameVarianceIdr: -40_000,
      settlementVarianceIdr: -20_000,
      daysClosed: 30,
    });
  });

  it('reads a governance body missing every field as zeroes, not as null', async () => {
    fetchMock.mockResolvedValue(res({ body: {} }));
    await expect(costs().governance('d1', FROM, TO)).resolves.toEqual({
      approvalsReviewed: 0,
      opnameVarianceIdr: 0,
      settlementVarianceIdr: 0,
      daysClosed: 0,
    });
  });

  it('returns null governance without a round-trip when depot-service is unconfigured', async () => {
    await expect(costs({ depotServiceUrl: '' }).governance('d1', FROM, TO)).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// Both of these exist because a counter sale runs on the CASHIER's token: quoting or
// pricing by token there would answer about the cashier, not the buyer.
describe('counter-sale reads that name the buyer', () => {
  it('membership: reads the named customer over the internal key', async () => {
    fetchMock.mockResolvedValue(res({ ok: true, body: { discountRate: 0.05 } }));
    const rate = await new MembershipHttpAdapter(makeConfig()).getDiscountRateFor('cust-9', 'd1');
    expect(rate).toEqual({ rate: 0.05, unavailable: false });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://loyalty:3009/api/v1/loyalty/accounts/cust-9?depotId=d1');
    expect((init as { headers: Record<string, string> }).headers['x-internal-key']).toBe(KEY);
  });

  it('membership: falls back to the global ladder with no depot, and fails open at 0', async () => {
    fetchMock.mockResolvedValue(res({ ok: true, body: { discountRate: 0.03 } }));
    await new MembershipHttpAdapter(makeConfig()).getDiscountRateFor('cust-9');
    expect(fetchMock.mock.calls[0][0]).toBe('http://loyalty:3009/api/v1/loyalty/accounts/cust-9');

    // Fail OPEN: an always-on benefit must never block a sale.
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    await expect(
      new MembershipHttpAdapter(makeConfig()).getDiscountRateFor('cust-9'),
    ).resolves.toEqual({ rate: 0, unavailable: true });
    // No internal key is a misconfigured path, not a buyer without a tier — the difference
    // between "nothing to give" and "never asked" is the whole of E-5.
    await expect(
      new MembershipHttpAdapter(makeConfig({ internalServiceKey: '' })).getDiscountRateFor('c'),
    ).resolves.toEqual({ rate: 0, unavailable: true });
  });

  it('promo: quotes the named wallet over the internal route', async () => {
    fetchMock.mockResolvedValue(
      res({ ok: true, body: { discount: 5000, discountType: 'PERCENT' } }),
    );
    const quote = await new PromoHttpAdapter(makeConfig()).quoteFor('HEMAT', 'cust-9', 40000, 0);
    expect(quote).toEqual({ discount: 5000, discountType: 'PERCENT' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://promo:3010/api/v1/vouchers/quote/internal');
    expect(JSON.parse((init as { body: string }).body)).toEqual({
      code: 'HEMAT',
      customerId: 'cust-9',
      subtotal: 40000,
      shippingFee: 0,
    });
  });

  // Fail CLOSED: a voucher the buyer handed over must be honoured or the sale must stop —
  // never silently dropped at full price with them watching.
  it('promo: rejects rather than charge full price when the quote cannot be made', async () => {
    await expect(
      new PromoHttpAdapter(makeConfig({ internalServiceKey: '' })).quoteFor('X', 'c', 1, 0),
    ).rejects.toBeInstanceOf(VoucherRejectedError);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValue(
      res({ ok: false, status: 422, body: { message: 'Minimum belum' } }),
    );
    await expect(new PromoHttpAdapter(makeConfig()).quoteFor('X', 'c', 1, 0)).rejects.toThrow(
      'Minimum belum',
    );

    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(
      new PromoHttpAdapter(makeConfig()).quoteFor('X', 'c', 1, 0),
    ).rejects.toBeInstanceOf(VoucherRejectedError);
  });
});

describe('ReferralCoordinationHttpAdapter', () => {
  it('reverses a voided referral over internal auth and fails closed', async () => {
    fetchMock.mockResolvedValueOnce(res({ ok: true })).mockResolvedValueOnce(res({ ok: false, status: 503 }));
    const adapter = new ReferralCoordinationHttpAdapter(makeConfig());
    await adapter.reverse('c1', 'o1');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://referral:3011/api/v1/referrals/internal/void-qualification',
      expect.objectContaining({ method: 'POST' }),
    );
    await expect(adapter.reverse('c1', 'o1')).rejects.toThrow('503');
  });
  it('rejects without key + qualifies on happy path', async () => {
    await expect(new ReferralCoordinationHttpAdapter(makeConfig({ internalServiceKey: '' })).qualify(
      'c1',
      'o1',
      '',
    )).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new ReferralCoordinationHttpAdapter(makeConfig()).qualify('c1', 'o1', '');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

/*
 * §I: order-service telling customer-service where somebody just bought, so a
 * self-registered customer appears in that depot's directory.
 *
 * Fails OPEN on every path — the order is already placed and paid for, and a directory row
 * is not worth unwinding it over. `false` therefore means "not recorded", never an error.
 */
describe('CustomerDirectoryHttpAdapter', () => {
  const config = makeConfig({ customerServiceUrl: 'http://customer:3002' });
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    (globalThis as { fetch: unknown }).fetch = originalFetch;
    jest.restoreAllMocks();
  });

  function quiet(adapter: CustomerDirectoryHttpAdapter) {
    jest.spyOn(adapter['logger'], 'warn').mockImplementation(() => undefined);
    return adapter;
  }

  it('posts the claim over the internal key and reports what was written', async () => {
    const fetchMock = jest.fn().mockResolvedValue(res({ body: { claimed: true } }));
    (globalThis as { fetch: unknown }).fetch = fetchMock;

    await expect(
      new CustomerDirectoryHttpAdapter(config).claimFavoriteDepot('c1', 'd1'),
    ).resolves.toBe(true);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://customer:3002/api/v1/customers/internal/favorite-depot');
    expect(init.headers['x-internal-key']).toBe(KEY);
    expect(JSON.parse(init.body)).toEqual({ customerId: 'c1', depotId: 'd1' });
  });

  it('reports false when the customer already had a favourite', async () => {
    (globalThis as { fetch: unknown }).fetch = jest
      .fn()
      .mockResolvedValue(res({ body: { claimed: false } }));
    await expect(
      new CustomerDirectoryHttpAdapter(config).claimFavoriteDepot('c1', 'd1'),
    ).resolves.toBe(false);
  });

  it('calls nothing when there is no internal key', async () => {
    const fetchMock = jest.fn();
    (globalThis as { fetch: unknown }).fetch = fetchMock;
    const adapter = new CustomerDirectoryHttpAdapter(makeConfig({ internalServiceKey: '' }));
    await expect(adapter.claimFavoriteDepot('c1', 'd1')).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails open on a refusal, on an unreachable service, and on an unreadable body', async () => {
    (globalThis as { fetch: unknown }).fetch = jest.fn().mockResolvedValue(res({ ok: false }));
    await expect(
      quiet(new CustomerDirectoryHttpAdapter(config)).claimFavoriteDepot('c1', 'd1'),
    ).resolves.toBe(false);

    (globalThis as { fetch: unknown }).fetch = jest
      .fn()
      .mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(
      quiet(new CustomerDirectoryHttpAdapter(config)).claimFavoriteDepot('c1', 'd1'),
    ).resolves.toBe(false);

    (globalThis as { fetch: unknown }).fetch = jest
      .fn()
      .mockResolvedValue(res({ throwJson: true }));
    await expect(
      quiet(new CustomerDirectoryHttpAdapter(config)).claimFavoriteDepot('c1', 'd1'),
    ).resolves.toBe(false);
  });

  // §I: the counter buyer. Resolution used to happen in the POS page's browser, so any
  // other client posting /orders/walk-in with a phone created nobody.
  describe('resolveByPhone', () => {
    it('posts the phone and hands back the account it resolved', async () => {
      const fetchMock = jest.fn().mockResolvedValue(res({ body: { customerId: 'c9' } }));
      (globalThis as { fetch: unknown }).fetch = fetchMock;

      await expect(
        new CustomerDirectoryHttpAdapter(config).resolveByPhone('0811', 'Budi', 'd1'),
      ).resolves.toBe('c9');

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('http://customer:3002/api/v1/customers/internal/resolve-by-phone');
      expect(init.headers['x-internal-key']).toBe(KEY);
      expect(JSON.parse(init.body)).toEqual({ phone: '0811', fullName: 'Budi', depotId: 'd1' });
    });

    /*
     * K3.1 — "could not reach it" and "there is nothing to reach" must not be the same answer.
     *
     * Both used to return null, and the counter fails CLOSED for a named buyer, so the
     * cashier got "coba lagi" against a wall: with no INTERNAL_SERVICE_KEY the answer is
     * identical for as long as that deployment stands. They retried, it failed, they
     * retried, and nothing said the key was missing.
     */
    it('refuses outright, without a request, when there is no internal key to use', async () => {
      const fetchMock = jest.fn();
      (globalThis as { fetch: unknown }).fetch = fetchMock;

      await expect(
        new CustomerDirectoryHttpAdapter(makeConfig({ internalServiceKey: '' })).resolveByPhone(
          '0811',
          'Budi',
          'd1',
        ),
      ).rejects.toBeInstanceOf(CounterBuyerDirectoryUnconfiguredError);
      // Not a network problem, so no network call — and the message says retrying will not help.
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('leaves the depot out for a WhatsApp buyer (no depot yet)', async () => {
      const fetchMock = jest.fn().mockResolvedValue(res({ body: { customerId: 'c9' } }));
      (globalThis as { fetch: unknown }).fetch = fetchMock;
      await expect(new CustomerDirectoryHttpAdapter(config).resolveByPhone('0811', null, null)).resolves.toBe('c9');
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ phone: '0811' });
    });

    // The transient case keeps answering null, which is what makes the two tellable apart.
    it('still answers null when the service is simply unreachable', async () => {
      (globalThis as { fetch: unknown }).fetch = jest
        .fn()
        .mockRejectedValue(new Error('ECONNREFUSED'));
      await expect(
        new CustomerDirectoryHttpAdapter(config).resolveByPhone('0811', 'Budi', 'd1'),
      ).resolves.toBeNull();
    });

    // C9: an unnamed counter buyer must OMIT the key, not send null. The DTO reads absent
    // as "unnamed"; a null would have to be special-cased there, and the day it is not, the
    // buyer is created with a literal null for a name.
    it('omits fullName entirely when the cashier typed no name', async () => {
      const fetchMock = jest.fn().mockResolvedValue(res({ body: { customerId: 'c9' } }));
      (globalThis as { fetch: unknown }).fetch = fetchMock;

      await expect(
        new CustomerDirectoryHttpAdapter(config).resolveByPhone('0811', null, 'd1'),
      ).resolves.toBe('c9');

      const body = JSON.parse(fetchMock.mock.calls[0][1].body) as Record<string, unknown>;
      expect(body).toEqual({ phone: '0811', depotId: 'd1' });
      expect('fullName' in body).toBe(false);
    });

    /**
     * D10: where a subscription created FOR this customer by depot staff delivers. Read
     * here rather than typed by whoever filled the form — that is what stops an operator
     * from putting somebody else's address on a standing order.
     */
    it('reads the customer primary address', async () => {
      const fetchMock = jest.fn().mockResolvedValue(
        res({
          body: {
            recipientName: 'Budi',
            phone: '081234567890',
            addressLine: 'Jl. Merdeka 10',
            city: 'Bandung',
            province: 'Jawa Barat',
            postalCode: '40111',
            latitude: -6.9,
            longitude: 107.6,
            notes: null,
          },
        }),
      );
      (globalThis as { fetch: unknown }).fetch = fetchMock;

      await expect(
        new CustomerDirectoryHttpAdapter(config).primaryAddress('c1'),
      ).resolves.toMatchObject({ addressLine: 'Jl. Merdeka 10', latitude: -6.9 });
      expect(String(fetchMock.mock.calls[0]![0])).toContain(
        '/addresses/internal/primary?customerId=c1',
      );
    });

    // Never invents one. The caller refuses the subscription instead of sending water to a
    // guess, so `null` has to survive an outage, a refusal and an unreadable body alike.
    it('answers null on a refusal, an outage and a body that is not an address', async () => {
      (globalThis as { fetch: unknown }).fetch = jest.fn().mockResolvedValue(res({ ok: false }));
      await expect(
        quiet(new CustomerDirectoryHttpAdapter(config)).primaryAddress('c1'),
      ).resolves.toBeNull();

      (globalThis as { fetch: unknown }).fetch = jest.fn().mockResolvedValue(res({ body: {} }));
      await expect(
        quiet(new CustomerDirectoryHttpAdapter(config)).primaryAddress('c1'),
      ).resolves.toBeNull();

      const blank = quiet(new CustomerDirectoryHttpAdapter(makeConfig({ internalServiceKey: '' })));
      await expect(blank.primaryAddress('c1')).resolves.toBeNull();
    });

    // P3-5: the saved address a plan follows, by id — the same reader, the same null.
    it('reads one saved address by id, without its id (a snapshot carries none); null when gone', async () => {
      const fetchMock = jest.fn().mockResolvedValue(
        res({ body: { id: 'a-1', recipientName: 'Budi', addressLine: 'Jl. Merdeka 10', latitude: -6.9 } }),
      );
      (globalThis as { fetch: unknown }).fetch = fetchMock;
      await expect(
        new CustomerDirectoryHttpAdapter(config).addressById('c1', 'a-1'),
      ).resolves.toEqual(expect.objectContaining({ addressLine: 'Jl. Merdeka 10', latitude: -6.9 }));
      const read = await new CustomerDirectoryHttpAdapter(config).addressById('c1', 'a-1');
      expect(read).not.toHaveProperty('id');
      expect(String(fetchMock.mock.calls[0]![0])).toContain(
        '/addresses/internal/by-id?customerId=c1&addressId=a-1',
      );

      (globalThis as { fetch: unknown }).fetch = jest.fn().mockResolvedValue(res({ ok: false }));
      await expect(
        quiet(new CustomerDirectoryHttpAdapter(config)).addressById('c1', 'a-1'),
      ).resolves.toBeNull();
    });

    // K3.1: the assertion that used to stand here was the defect, written down as an
    // expectation — "resolves to null when there is no internal key". That null then became
    // "coba lagi" on a cashier's screen, forever. It is now the refusal test above.

    /*
     * K3.1 note, because the comment that used to sit here was wrong in a way worth
     * recording: it read "fails OPEN: the sale is booked anonymously rather than a cashier
     * being stopped with the buyer standing at the counter."
     *
     * The ADAPTER fails open — it answers null. The SALE does not: `resolveCounterBuyer`
     * throws `CounterBuyerUnresolvedError` on that null, deliberately, because the replay
     * guard is keyed by buyer id and falling back to the sentinel would let a retry sell the
     * same goods twice. So the cashier IS stopped. Null here means "ask again", not
     * "proceed".
     */
    it('answers null on a refusal, an outage, and an unreadable body', async () => {
      (globalThis as { fetch: unknown }).fetch = jest.fn().mockResolvedValue(res({ ok: false }));
      await expect(
        quiet(new CustomerDirectoryHttpAdapter(config)).resolveByPhone('0811', 'Budi', 'd1'),
      ).resolves.toBeNull();

      (globalThis as { fetch: unknown }).fetch = jest
        .fn()
        .mockRejectedValue(new Error('ECONNREFUSED'));
      await expect(
        quiet(new CustomerDirectoryHttpAdapter(config)).resolveByPhone('0811', 'Budi', 'd1'),
      ).resolves.toBeNull();

      (globalThis as { fetch: unknown }).fetch = jest
        .fn()
        .mockResolvedValue(res({ throwJson: true }));
      await expect(
        quiet(new CustomerDirectoryHttpAdapter(config)).resolveByPhone('0811', 'Budi', 'd1'),
      ).resolves.toBeNull();
    });
  });
});
