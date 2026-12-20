import { DeliveryConfigService } from '../../src/config/delivery-config.service';
import { ForbiddenException, Logger } from '@nestjs/common';
import { OrderCoordinationHttpAdapter } from '../../src/infrastructure/http/order-coordination.http.adapter';
import { DepotLocationHttpAdapter } from '../../src/infrastructure/http/depot-location.http.adapter';
import { CustomerNotificationHttpAdapter } from '../../src/infrastructure/http/customer-notification.http.adapter';
import { OpsNotifierHttpAdapter } from '../../src/infrastructure/http/ops-notifier.http.adapter';
import { EventPublisherHttpAdapter } from '../../src/infrastructure/http/event-publisher.http.adapter';
import { CashCollectionHttpAdapter } from '../../src/infrastructure/http/cash-collection.http.adapter';
import { OrderPaymentHttpAdapter } from '../../src/infrastructure/http/order-payment.http.adapter';
import { OrderLookupHttpAdapter } from '../../src/infrastructure/http/order-lookup.http.adapter';
import { CourierPayoutHttpAdapter } from '../../src/infrastructure/http/courier-payout.http.adapter';
import { RatingHttpAdapter } from '../../src/infrastructure/http/rating.http.adapter';
import type { OpsIncidentAlert } from '../../src/application/ports/ops-notifier.port';
import type {
  CashVarianceChargedEvent,
  DeliveryCompletedEvent,
} from '../../src/application/ports/courier-payout.port';

// These specs exercise the REAL delivery HTTP adapter code (URL building, headers,
// res.ok branches, fail-open vs fail-closed, response parsing) against a mocked
// global.fetch — the units the e2e's Fake* stand-ins never run. No network, no DB.

const KEY = 'internal-key-01';

function makeConfig(over: Partial<Record<string, unknown>> = {}): DeliveryConfigService {
  return {
    orderServiceUrl: 'http://order:3005',
    depotServiceUrl: 'http://depot:3007',
    paymentServiceUrl: 'http://payment:3004',
    crmServiceUrl: 'http://crm:3012',
    payoutServiceUrl: 'http://payout:3015',
    adminServiceUrl: 'http://admin:3017',
    internalServiceKey: KEY,
    opsAlertPhone: '628123',
    ...over,
  } as unknown as DeliveryConfigService;
}

function res(init: { ok?: boolean; status?: number; body?: unknown }): Response {
  const status = init.status ?? (init.ok === false ? 500 : 200);
  return {
    ok: init.ok ?? status < 400,
    status,
    json: async () => init.body ?? {},
  } as unknown as Response;
}

const fetchMock = jest.fn();

beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});

describe('OrderCoordinationHttpAdapter', () => {
  it('throws without authorization (before any fetch)', async () => {
    const a = new OrderCoordinationHttpAdapter(makeConfig());
    await expect(a.advanceStatus('o1', 'PICKED_UP', '')).rejects.toThrow(/authorization/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards holdRefund on a cancel (D1) and omits it otherwise', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    const adapter = new OrderCoordinationHttpAdapter(makeConfig());
    await adapter.advanceStatus('o1', 'CANCELLED', 'Bearer x', { holdRefund: true });
    await adapter.advanceStatus('o1', 'CANCELLED', 'Bearer x');
    const bodies = fetchMock.mock.calls.map((c) => JSON.parse((c[1] as { body: string }).body));
    expect(bodies[0]).toEqual({ status: 'CANCELLED', holdRefund: true });
    expect(bodies[1]).toEqual({ status: 'CANCELLED' });
  });

  it('PATCHes order status on happy path, forwarding driver name + phone when given', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new OrderCoordinationHttpAdapter(makeConfig()).advanceStatus(
      'o1',
      'DELIVERED',
      'Bearer x',
      {
        driverId: 'drv-1',
        driverName: 'Budi',
        driverPhone: '081298765432',
      },
    );
    expect(fetchMock).toHaveBeenCalledWith(
      'http://order:3005/api/v1/orders/o1/status',
      expect.objectContaining({ method: 'PATCH' }),
    );
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toEqual({
      status: 'DELIVERED',
      driverId: 'drv-1',
      driverName: 'Budi',
      driverPhone: '081298765432',
    });
  });

  it('serialises the ETA as an ISO string when given', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    const eta = new Date('2026-07-20T10:30:00.000Z');
    await new OrderCoordinationHttpAdapter(makeConfig()).advanceStatus(
      'o1',
      'ON_DELIVERY',
      'Bearer x',
      {
        estimatedArrivalAt: eta,
      },
    );
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      status: 'ON_DELIVERY',
      estimatedArrivalAt: eta.toISOString(),
    });
  });

  it('forwards the status-history note when given', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new OrderCoordinationHttpAdapter(makeConfig()).advanceStatus('o1', 'PREPARING', 'Bearer x', {
      note: 'Pesanan tidak valid: alamat palsu',
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      status: 'PREPARING',
      note: 'Pesanan tidak valid: alamat palsu',
    });
  });

  it('omits meta fields when not provided', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new OrderCoordinationHttpAdapter(makeConfig()).advanceStatus(
      'o1',
      'PICKED_UP',
      'Bearer x',
    );
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ status: 'PICKED_UP' });
  });

  it('fails closed (throws) on non-2xx', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 403 }));
    await expect(
      new OrderCoordinationHttpAdapter(makeConfig()).advanceStatus('o1', 'PICKED_UP', 'Bearer x'),
    ).rejects.toThrow(/403/);
  });

  it('tells a quality hold (409 DEPOT_ON_HOLD) from a lost race, so the courier is not told "already taken" (HD-14)', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 409, body: { code: 'DEPOT_ON_HOLD' } }));
    const held = await new OrderCoordinationHttpAdapter(makeConfig()).advanceStatus('o1', 'PICKED_UP', 'Bearer x').catch((e) => e);
    expect(held).toMatchObject({ refused: true, onHold: true });
    fetchMock.mockResolvedValue(res({ ok: false, status: 409, body: { code: 'STALE' } }));
    const race = await new OrderCoordinationHttpAdapter(makeConfig()).advanceStatus('o1', 'PICKED_UP', 'Bearer x').catch((e) => e);
    expect(race).toMatchObject({ refused: true, onHold: false });
  });

  it('fails closed (throws) when the order-service is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(
      new OrderCoordinationHttpAdapter(makeConfig()).advanceStatus('o1', 'PICKED_UP', 'Bearer x'),
    ).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe('DepotLocationHttpAdapter', () => {
  it('returns the depot location on happy path', async () => {
    fetchMock.mockResolvedValue(res({ body: { name: 'Depot A', lat: -6.2, lng: 106.8 } }));
    const out = await new DepotLocationHttpAdapter(makeConfig()).find('d1');
    expect(out).toEqual({ id: 'd1', name: 'Depot A', lat: -6.2, lng: 106.8 });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://depot:3007/api/v1/depots/d1',
      expect.objectContaining({ signal: expect.anything() }),
    );
  });

  it('returns null when coordinates are missing', async () => {
    fetchMock.mockResolvedValue(res({ body: { name: 'Depot A' } }));
    expect(await new DepotLocationHttpAdapter(makeConfig()).find('d1')).toBeNull();
  });

  it('throws (fail closed) on non-2xx', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    await expect(new DepotLocationHttpAdapter(makeConfig()).find('d1')).rejects.toThrow(/500/);
  });

  it('throws (fail closed) when depot-service is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('timeout'));
    await expect(new DepotLocationHttpAdapter(makeConfig()).find('d1')).rejects.toThrow(/timeout/);
  });
});

describe('OpsNotifierHttpAdapter', () => {
  const alert: OpsIncidentAlert = {
    incidentId: 'inc-1',
    category: 'ACCIDENT' as never,
    severity: 'HIGH' as never,
    description: 'truck stuck',
    depotId: 'dep-1',
  };

  it('skips without ops phone', async () => {
    await new OpsNotifierHttpAdapter(makeConfig({ opsAlertPhone: '' })).incidentReported(alert);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips without crm URL', async () => {
    await new OpsNotifierHttpAdapter(makeConfig({ crmServiceUrl: '' })).incidentReported(alert);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips without internal key', async () => {
    await new OpsNotifierHttpAdapter(makeConfig({ internalServiceKey: '' })).incidentReported(
      alert,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('POSTs a COURIER_INCIDENT on happy path', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new OpsNotifierHttpAdapter(makeConfig()).incidentReported(alert);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://crm:3012/api/v1/notifications/internal',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).event).toBe('COURIER_INCIDENT');
  });

  // Staff read the alert: the words the web shows, never HIGH / VEHICLE_BREAKDOWN.
  it('words the severity and the category', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new OpsNotifierHttpAdapter(makeConfig()).incidentReported({
      ...alert,
      category: 'VEHICLE_BREAKDOWN' as never,
    });
    const { vars } = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(vars).toMatchObject({ severity: 'BERAT', category: 'Kendaraan mogok' });
  });

  it('fails open (no throw) on non-2xx', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    await expect(
      new OpsNotifierHttpAdapter(makeConfig()).incidentReported(alert),
    ).resolves.toBeUndefined();
  });

  it('fails open (no throw) when crm-service is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(
      new OpsNotifierHttpAdapter(makeConfig()).incidentReported(alert),
    ).resolves.toBeUndefined();
  });

  // J8. Same channel, but this one has to answer whether it landed — the sweep decides
  // whether to stamp the delivery on that answer, and a wrong `true` loses the breach.
  const breach = { orderId: 'ord-9', orderNumber: 'HM-9', minutes: 200, thresholdMinutes: 120, depotId: 'dep-1' };

  it('POSTs a DELIVERY_SLA_BREACHED and reports success', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await expect(new OpsNotifierHttpAdapter(makeConfig()).slaBreached(breach)).resolves.toBe(true);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.event).toBe('DELIVERY_SLA_BREACHED');
    expect(body.depotId).toBe('dep-1');
    expect(body.vars).toMatchObject({
      // Flow 6a: the id crm opens the order with.
      orderId: 'ord-9',
      order: 'HM-9',
      minutes: '200',
      threshold: '120',
      over: '80',
    });
  });

  it('omits depotId when the delivery was never attributed to one', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new OpsNotifierHttpAdapter(makeConfig()).slaBreached({ ...breach, depotId: null });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty('depotId');
  });

  it('reports SUCCESS when alerting is switched off, so the sweep stops retrying', async () => {
    await expect(
      new OpsNotifierHttpAdapter(makeConfig({ opsAlertPhone: '' })).slaBreached(breach),
    ).resolves.toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports FAILURE on non-2xx so the breach is swept again', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 503 }));
    await expect(new OpsNotifierHttpAdapter(makeConfig()).slaBreached(breach)).resolves.toBe(false);
  });

  it('reports FAILURE when crm-service is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(new OpsNotifierHttpAdapter(makeConfig()).slaBreached(breach)).resolves.toBe(false);
  });

  // Flow 6b: a courier's cash handed in, for crm to send to the accounts that verify it.
  it('POSTs a COURIER_SETTLEMENT_SUBMITTED with the amounts as copy', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new OpsNotifierHttpAdapter(makeConfig()).settlementSubmitted({
      settlementId: 'st-1',
      depotId: 'dep-1',
      depositedAmount: 1500000,
      variance: -5000,
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toMatchObject({ event: 'COURIER_SETTLEMENT_SUBMITTED', depotId: 'dep-1' });
    expect(body.vars).toEqual({ settlementId: 'st-1', amount: 'Rp 1.500.000', variance: '-Rp 5.000' });
  });
});

describe('CashCollectionHttpAdapter', () => {
  it('throws without authorization', async () => {
    await expect(
      new CashCollectionHttpAdapter(makeConfig()).sumCollected(['o1'], ''),
    ).rejects.toThrow(/authorization/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns zero for no order ids (without calling fetch)', async () => {
    const out = await new CashCollectionHttpAdapter(makeConfig()).sumCollected([], 'Bearer x');
    expect(out).toEqual({ total: 0, count: 0, byOrder: [] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sums PAID cash on happy path, and carries the per-order split', async () => {
    fetchMock.mockResolvedValue(
      res({
        body: {
          total: 150000,
          count: 3,
          byOrder: [
            { orderId: 'o1', amountIdr: 50000 },
            { orderId: 'o2', amountIdr: 100000 },
          ],
        },
      }),
    );
    const out = await new CashCollectionHttpAdapter(makeConfig()).sumCollected(
      ['o1', 'o2', 'o3'],
      'Bearer x',
    );
    // C1: the split is what the expected deposit is computed from, one order at a time.
    expect(out).toEqual({
      total: 150000,
      count: 3,
      byOrder: [
        { orderId: 'o1', amountIdr: 50000 },
        { orderId: 'o2', amountIdr: 100000 },
      ],
    });
    // The ids come from the courier's OWN deliveries, so the read goes through the internal
    // route: the bearer route refuses orders outside the caller's CURRENT depot, which is every
    // order of a shift worked before the courier was moved to another depot.
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://payment:3004/api/v1/payments/internal/cash-collected',
    );
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ 'x-internal-key': KEY });
    expect(JSON.parse(init.body as string)).toEqual({ orderIds: ['o1', 'o2', 'o3'] });
  });

  it('fails closed when the internal key is not configured, rather than reading unauthenticated', async () => {
    await expect(
      new CashCollectionHttpAdapter(makeConfig({ internalServiceKey: '' })).sumCollected(
        ['o1'],
        'Bearer x',
      ),
    ).rejects.toThrow(/INTERNAL_SERVICE_KEY/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed (throws) on non-2xx', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    await expect(
      new CashCollectionHttpAdapter(makeConfig()).sumCollected(['o1'], 'Bearer x'),
    ).rejects.toThrow(/500/);
  });
});

describe('CourierPayoutHttpAdapter', () => {
  const completed: DeliveryCompletedEvent = {
    courierId: 'c1',
    depotId: 'd1',
    deliveryId: 'del1',
    deliveredAt: new Date().toISOString(),
    onTime: true,
  };
  const variance: CashVarianceChargedEvent = {
    courierId: 'c1',
    depotId: 'd1',
    settlementId: 's1',
    amount: 5000,
  };

  it('deliveryCompleted: skips without payout URL', async () => {
    await new CourierPayoutHttpAdapter(makeConfig({ payoutServiceUrl: '' })).deliveryCompleted(
      completed,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('deliveryCompleted: skips without internal key', async () => {
    await new CourierPayoutHttpAdapter(makeConfig({ internalServiceKey: '' })).deliveryCompleted(
      completed,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('deliveryCompleted: POSTs to the earning endpoint on happy path', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new CourierPayoutHttpAdapter(makeConfig()).deliveryCompleted(completed);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://payout:3015/api/v1/courier/ledger/internal',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  /*
   * E-1. The commission report reads this instead of `delivered × a flat rate configured
   * here`. Unlike the pushes above it must NOT fail open: answering an outage with a local
   * rate is exactly how a manager's report and a courier's ledger came to state two
   * different amounts for the same deliveries.
   */
  describe('paidEarnings', () => {
    const call = (over = {}) =>
      new CourierPayoutHttpAdapter(makeConfig(over)).paidEarnings(
        'd1',
        new Date('2026-06-01T00:00:00.000Z'),
        new Date('2026-07-01T00:00:00.000Z'),
      );

    it('reads the depot window and returns the payer rows', async () => {
      const couriers = [{ courierId: 'c1', earnedIdr: 27500, paidDeliveries: 2 }];
      fetchMock.mockResolvedValue(res({ ok: true, body: { couriers } }));

      await expect(call()).resolves.toEqual(couriers);

      const url = String(fetchMock.mock.calls[0][0]);
      expect(url).toContain('/api/v1/courier/ledger/internal/depot-earnings');
      expect(url).toContain('depotId=d1');
      expect(url).toContain('from=2026-06-01T00%3A00%3A00.000Z');
    });

    it.each([
      ['a non-2xx', () => fetchMock.mockResolvedValue(res({ ok: false, status: 503 }))],
      ['an unreachable service', () => fetchMock.mockRejectedValue(new Error('ECONNREFUSED'))],
      ['a 200 with no rows in it', () => fetchMock.mockResolvedValue(res({ ok: true, body: {} }))],
    ])('answers null on %s rather than a number of its own', async (_label, arrange) => {
      arrange();
      await expect(call()).resolves.toBeNull();
    });

    it('answers null, not an empty report, when payout is not configured', async () => {
      await expect(call({ payoutServiceUrl: '' })).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('cashVarianceCharged: POSTs to the variance endpoint and reports it landed', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await expect(
      new CourierPayoutHttpAdapter(makeConfig()).cashVarianceCharged(variance),
    ).resolves.toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://payout:3015/api/v1/courier/ledger/variance/internal',
    );
  });

  it('fails open (no throw) on non-2xx', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    await expect(
      new CourierPayoutHttpAdapter(makeConfig()).deliveryCompleted(completed),
    ).resolves.toBeUndefined();
  });

  /*
   * CA-2-32. The charge push still never throws, but it no longer reports success it did
   * not have: the three ways it can be lost each answer false, and SettlementService turns
   * that into a refused verify rather than a settlement that says a courier was charged.
   */
  it.each([
    ['a non-2xx', () => fetchMock.mockResolvedValue(res({ ok: false, status: 500 })), {}],
    ['an unreachable service', () => fetchMock.mockRejectedValue(new Error('ECONNREFUSED')), {}],
    ['payout not being configured', () => undefined, { payoutServiceUrl: '' }],
  ])('reports the charge as NOT taken on %s', async (_label, arrange, over) => {
    arrange();
    await expect(
      new CourierPayoutHttpAdapter(makeConfig(over)).cashVarianceCharged(variance),
    ).resolves.toBe(false);
  });
});

describe('RatingHttpAdapter', () => {
  it('returns empty for no order ids (without fetch)', async () => {
    const out = await new RatingHttpAdapter(makeConfig()).avgRating([]);
    expect(out).toEqual({ average: null, count: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns empty (skips) without internal key', async () => {
    const out = await new RatingHttpAdapter(makeConfig({ internalServiceKey: '' })).avgRating([
      'o1',
    ]);
    expect(out).toEqual({ average: null, count: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns the mean rating on happy path', async () => {
    fetchMock.mockResolvedValue(res({ body: { average: 4.5, count: 8 } }));
    const out = await new RatingHttpAdapter(makeConfig()).avgRating(['o1', 'o2']);
    expect(out).toEqual({ average: 4.5, count: 8 });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://order:3005/api/v1/orders/reviews/ratings/internal',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('preserves a null average from the service', async () => {
    fetchMock.mockResolvedValue(res({ body: { average: null, count: 0 } }));
    expect(await new RatingHttpAdapter(makeConfig()).avgRating(['o1'])).toEqual({
      average: null,
      count: 0,
    });
  });

  it('fails open (empty) on non-2xx', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    expect(await new RatingHttpAdapter(makeConfig()).avgRating(['o1'])).toEqual({
      average: null,
      count: 0,
    });
  });

  it('fails open (empty) when order-service is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('timeout'));
    expect(await new RatingHttpAdapter(makeConfig()).avgRating(['o1'])).toEqual({
      average: null,
      count: 0,
    });
  });
});

/*
 * S1. The bearer this adapter carries IS the depot gate, so the test that matters most is
 * the one asserting WHICH token goes out: `GET /orders/manage/:id` is `@Can('orderQueue')`
 * followed by `assertDepotAccess`, and STAFF_DEPOT is in `orderQueue`. Sending the internal
 * key instead would authenticate as the system principal, bypass both, and oblige this
 * service to grow its own copy of a rule that already exists next door.
 */
describe('OrderLookupHttpAdapter (S1)', () => {
  const COURIER = 'Bearer courier-token';
  const adapter = () => new OrderLookupHttpAdapter(makeConfig());

  // JSON has no dates; the wait check calls getTime() on this, and every real claim threw.
  it('hands back statusChangedAt as a Date', async () => {
    fetchMock.mockResolvedValue(
      res({ body: { id: 'o1', status: 'PREPARING', statusChangedAt: '2026-11-20T01:00:00.000Z' } }),
    );
    const order = await adapter().findForClaim('o1', COURIER);
    expect(order?.statusChangedAt).toBeInstanceOf(Date);
    expect(order?.statusChangedAt.toISOString()).toBe('2026-11-20T01:00:00.000Z');
  });

  it("carries the COURIER's bearer, never the internal key", async () => {
    fetchMock.mockResolvedValue(res({ body: { id: 'o1', status: 'PREPARING' } }));
    await adapter().findForClaim('o1', COURIER);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://order:3005/api/v1/orders/manage/o1');
    expect(init.headers.authorization).toBe(COURIER);
    expect(init.headers['x-internal-key']).toBeUndefined();
  });

  it('throws without authorization, before any fetch', async () => {
    await expect(adapter().findForClaim('o1', '')).rejects.toThrow(/authorization/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  /*
   * Three answers, kept apart. A courier who reads "coba lagi" after being refused will
   * keep trying: 403 is "not your depot", 404 is "no such order", anything else is a
   * failure to report as one.
   */
  it('tells a refusal from an absence from a failure', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 403 }));
    await expect(adapter().findForClaim('o1', COURIER)).rejects.toBeInstanceOf(ForbiddenException);

    fetchMock.mockResolvedValue(res({ ok: false, status: 404 }));
    await expect(adapter().findForClaim('o1', COURIER)).resolves.toBeNull();

    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    await expect(adapter().findForClaim('o1', COURIER)).rejects.toThrow(/responded 500/);

    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(adapter().findForClaim('o1', COURIER)).rejects.toThrow(/ECONNREFUSED/);
  });
});

// Every adapter arms an AbortController so a hung owner cannot pin a courier's screen open.
// The abort callback itself only runs when the timer fires, which no other spec waits for —
// leaving the one line that enforces the timeout unexecuted.
describe('the 5s timeout actually aborts', () => {
  const hang = () =>
    jest.fn(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () =>
            reject(new Error('The operation was aborted')),
          );
        }),
    );

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  /** Attach the assertion BEFORE the timer fires, or the rejection lands unhandled. */
  async function settleAfterTimeout<T>(assertion: Promise<T>): Promise<T> {
    await jest.advanceTimersByTimeAsync(5000);
    return assertion;
  }

  /*
   * CA-4-03. Both of this adapter's calls are money questions asked of another service, so
   * a hung payment-service must not hold a courier's screen open at the doorstep. The
   * reversal one matters most: it is armed while the courier is standing there having just
   * handed cash back, and it fails CLOSED — the delivery refuses to end rather than ending
   * with the payment still PAID, which would charge them for it at settlement.
   */
  it('order payment read gives up and rethrows', async () => {
    global.fetch = hang() as never;
    await settleAfterTimeout(
      expect(
        new OrderPaymentHttpAdapter(makeConfig()).forOrder('a2f0d0f8-0000-4000-8000-000000000001'),
      ).rejects.toThrow(/aborted/),
    );
  });

  it('cash reversal gives up and rethrows rather than ending the delivery', async () => {
    global.fetch = hang() as never;
    await settleAfterTimeout(
      expect(
        new OrderPaymentHttpAdapter(makeConfig()).reverseCash(
          'a2f0d0f8-0000-4000-8000-000000000001',
          'dikembalikan',
          'drv-7',
        ),
      ).rejects.toThrow(/aborted/),
    );
  });

  // A hung order-service must not pin the claim button open either.
  it('order lookup for a claim gives up and rethrows', async () => {
    global.fetch = hang() as never;
    await settleAfterTimeout(
      expect(
        new OrderLookupHttpAdapter(makeConfig()).findForClaim('o1', 'Bearer t'),
      ).rejects.toThrow(/aborted/),
    );
  });

  it('cash collection gives up and rethrows', async () => {
    global.fetch = hang() as never;
    await settleAfterTimeout(
      expect(
        new CashCollectionHttpAdapter(makeConfig()).sumCollected(['o1'], 'Bearer t'),
      ).rejects.toThrow(/aborted/),
    );
  });

  it('depot lookup gives up and rethrows', async () => {
    global.fetch = hang() as never;
    await settleAfterTimeout(
      expect(new DepotLocationHttpAdapter(makeConfig()).find('dep-1')).rejects.toThrow(/aborted/),
    );
  });

  it('order coordination gives up and rethrows', async () => {
    global.fetch = hang() as never;
    await settleAfterTimeout(
      expect(
        new OrderCoordinationHttpAdapter(makeConfig()).advanceStatus(
          'o1',
          'ON_DELIVERY' as never,
          'Bearer t',
        ),
      ).rejects.toThrow(/aborted/),
    );
  });

  it('payout push fails OPEN on the same timeout', async () => {
    global.fetch = hang() as never;
    await settleAfterTimeout(
      expect(
        new CourierPayoutHttpAdapter(makeConfig()).deliveryCompleted({
          deliveryId: 'd1',
        } as DeliveryCompletedEvent),
      ).resolves.toBeUndefined(),
    );
  });

  it('ops alert fails OPEN on the same timeout', async () => {
    global.fetch = hang() as never;
    await settleAfterTimeout(
      expect(
        new OpsNotifierHttpAdapter(makeConfig()).incidentReported({
          severity: 'HIGH',
          category: 'ACCIDENT',
          description: 'ban pecah',
        } as OpsIncidentAlert),
      ).resolves.toBeUndefined(),
    );
  });

  it('rating read fails OPEN on the same timeout', async () => {
    global.fetch = hang() as never;
    await settleAfterTimeout(
      expect(new RatingHttpAdapter(makeConfig()).avgRating(['o1'])).resolves.toEqual({
        average: null,
        count: 0,
      }),
    );
  });
});

// A body that arrives without the fields we read is not an error — it is 0 / '' / null, never
// NaN or "undefined" rendered into a courier's screen.
describe('missing fields in an owner response', () => {
  it('cash collection reads absent totals as zero', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue({ ok: true, status: 200, json: async () => ({}) }) as never;
    // C1: an absent `byOrder` reads as "no PAID cash on any order", which is the
    // fail-closed direction — the expectation then falls back to the COD on the
    // delivery row instead of quietly forgiving the courier the whole shift.
    expect(
      await new CashCollectionHttpAdapter(makeConfig()).sumCollected(['o1'], 'Bearer t'),
    ).toEqual({
      total: 0,
      count: 0,
      byOrder: [],
    });
  });

  it('a depot with coordinates but no name still anchors the radius check', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ lat: -6.2, lng: 106.8 }),
    }) as never;
    expect(await new DepotLocationHttpAdapter(makeConfig()).find('dep-1')).toEqual({
      id: 'dep-1',
      name: '',
      lat: -6.2,
      lng: 106.8,
    });
  });

  it('a rating body with no count reports zero ratings', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue({ ok: true, status: 200, json: async () => ({ average: 4.5 }) }) as never;
    expect(await new RatingHttpAdapter(makeConfig()).avgRating(['o1'])).toEqual({
      average: 4.5,
      count: 0,
    });
  });
});

// H-30: the producer half of the partner webhook fan-out. Fail-open by contract — see
// EventPublisherPort: a partner integration must not cost a courier their handover.
describe('EventPublisherHttpAdapter', () => {
  const at = new Date('2026-08-04T09:00:00.000Z');

  it('POSTs the event to admin-service with the internal key', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new EventPublisherHttpAdapter(makeConfig()).publish('delivery.delivered', { a: 1 }, at);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://admin:3017/api/v1/webhooks/events');
    expect(init.headers['x-internal-key']).toBe(KEY);
    expect(JSON.parse(init.body)).toEqual({
      event: 'delivery.delivered',
      payload: { a: 1 },
      occurredAt: at.toISOString(),
    });
  });

  it('sends the eventId when the caller has one (AAS-11)', async () => {
    fetchMock.mockResolvedValue(res({ ok: true }));
    await new EventPublisherHttpAdapter(makeConfig()).publish('e', {}, at, 'e:1');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).eventId).toBe('e:1');
  });

  it('publishes nothing when the fan-out is not configured', async () => {
    await new EventPublisherHttpAdapter(makeConfig({ adminServiceUrl: '' })).publish('e', {}, at);
    await new EventPublisherHttpAdapter(makeConfig({ internalServiceKey: '' })).publish(
      'e',
      {},
      at,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // AAS-11: the adapter is only the TRANSPORT now. It reports a failure so the relay can keep
  // the event in the outbox; the fail-open promise to the courier lives in EventRelayService.
  it('throws on a non-2xx and on an unreachable admin-service, so the outbox keeps the event', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 503 }));
    await expect(new EventPublisherHttpAdapter(makeConfig()).publish('e', {}, at)).rejects.toThrow(
      /503/,
    );

    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(new EventPublisherHttpAdapter(makeConfig()).publish('e', {}, at)).rejects.toThrow(
      /ECONNREFUSED/,
    );
  });
});

/*
 * The COD read. Everything here fails CLOSED on purpose: a null would be taken as "this
 * order has no payment", which on an unreachable service sends the courier out to collect
 * nothing on a cash sale.
 */
describe('OrderPaymentHttpAdapter', () => {
  const ORDER = 'a2f0d0f8-0000-4000-8000-000000000001';

  /*
   * CA-4-03 — the reversal. Reached when a courier answers "sudah saya kembalikan" on a
   * delivery they are ending as Gagal or Jadwal-ulang.
   *
   * Fails CLOSED like every other call here, and the direction matters: a swallowed failure
   * would end the delivery with the payment still PAID, which silently charges the courier
   * at settlement for money they had just handed back.
   */
  it('reverses a collected cash payment over the internal key, naming who did it', async () => {
    fetchMock.mockResolvedValueOnce(res({ body: {} }));

    await new OrderPaymentHttpAdapter(makeConfig()).reverseCash(ORDER, 'dikembalikan', 'drv-7');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://payment:3004/api/v1/payments/internal/void-for-order');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['x-internal-key']).toBe(KEY);
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
    // The audit trail must name the courier, not the service that happened to call it.
    expect(JSON.parse(String(init.body))).toEqual({
      orderId: ORDER,
      reason: 'dikembalikan',
      changedBy: 'drv-7',
    });
  });

  it('throws when payment-service refuses the reversal', async () => {
    fetchMock.mockResolvedValueOnce(res({ ok: false, status: 503 }));

    await expect(
      new OrderPaymentHttpAdapter(makeConfig()).reverseCash(ORDER, 'r', 'drv-7'),
    ).rejects.toThrow('503');
  });

  it('refuses to reverse anything when the internal key is not configured', async () => {
    // Blank key = fail-closed, the rule .env.example already states for this key.
    await expect(
      new OrderPaymentHttpAdapter(makeConfig({ internalServiceKey: '' })).reverseCash(
        ORDER,
        'r',
        'drv-7',
      ),
    ).rejects.toThrow('not configured');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a payment with no status rather than guessing where the money is', async () => {
    fetchMock.mockResolvedValueOnce(
      res({ body: { items: [{ method: 'CASH', amount: 90000 }], total: 1 } }),
    );

    // Defaulting to PENDING would say "the courier is not holding it" about an order that
    // may well be PAID; defaulting to PAID would invent a debt. Neither is ours to guess.
    await expect(new OrderPaymentHttpAdapter(makeConfig()).forOrder(ORDER)).rejects.toThrow(
      'no status',
    );
  });

  it('reads the order payment over the internal key, never a bearer', async () => {
    fetchMock.mockResolvedValueOnce(
      res({ body: { items: [{ method: 'CASH', amount: 175000, status: 'PENDING' }], total: 1 } }),
    );
    const out = await new OrderPaymentHttpAdapter(makeConfig()).forOrder(ORDER);
    expect(out).toEqual({ method: 'CASH', amount: 175000, status: 'PENDING' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`http://payment:3004/api/v1/payments/internal/for-order/${ORDER}`);
    expect((init.headers as Record<string, string>)['x-internal-key']).toBe(KEY);
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it('returns null when the order has no payment row yet', async () => {
    fetchMock.mockResolvedValueOnce(res({ body: { items: [], total: 0 } }));
    expect(await new OrderPaymentHttpAdapter(makeConfig()).forOrder(ORDER)).toBeNull();
  });

  it('throws on a non-2xx rather than reporting "no payment"', async () => {
    fetchMock.mockResolvedValueOnce(res({ ok: false, status: 503 }));
    await expect(new OrderPaymentHttpAdapter(makeConfig()).forOrder(ORDER)).rejects.toThrow(/503/);
  });

  it('throws on a payment with no method or amount', async () => {
    fetchMock.mockResolvedValueOnce(res({ body: { items: [{ amount: 1000 }] } }));
    await expect(new OrderPaymentHttpAdapter(makeConfig()).forOrder(ORDER)).rejects.toThrow(
      /method\/amount/,
    );
  });

  it('refuses to run at all when the internal key is blank', async () => {
    await expect(
      new OrderPaymentHttpAdapter(makeConfig({ internalServiceKey: '' })).forOrder(ORDER),
    ).rejects.toThrow(/INTERNAL_SERVICE_KEY/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses to run when the payment-service URL is blank', async () => {
    await expect(
      new OrderPaymentHttpAdapter(makeConfig({ paymentServiceUrl: '' })).forOrder(ORDER),
    ).rejects.toThrow(/INTERNAL_SERVICE_KEY/);
  });
});

/**
 * The customer notification for a reschedule. Fail-open in every direction, and each
 * reason logged by name — a notification that silently never goes out is how somebody
 * stands at their door waiting for a delivery that was moved.
 */
describe('CustomerNotificationHttpAdapter', () => {
  const vars = { orderNumber: 'HM-1', rescheduledFor: '2026-08-02T02:00:00.000Z' };

  it('posts to crm with the internal key and a normalised phone', async () => {
    fetchMock.mockResolvedValue({ ok: true } as never);
    await new CustomerNotificationHttpAdapter(makeConfig()).notify(
      'DELIVERY_RESCHEDULED',
      '0812-3456-7890',
      vars,
      'cust-1',
    );
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://crm:3012/api/v1/notifications/internal');
    expect((init.headers as Record<string, string>)['x-internal-key']).toBe(KEY);
    // The separators a human types are stripped; crm rejects anything else.
    expect(JSON.parse(init.body as string)).toEqual({
      event: 'DELIVERY_RESCHEDULED',
      phone: '081234567890',
      customerId: 'cust-1',
      vars,
    });
  });

  it('says so and sends nothing when crm is not configured', async () => {
    await new CustomerNotificationHttpAdapter(makeConfig({ internalServiceKey: '' })).notify(
      'DELIVERY_RESCHEDULED',
      '08123',
      vars,
      null,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a phone crm would reject rather than posting it', async () => {
    await new CustomerNotificationHttpAdapter(makeConfig()).notify(
      'DELIVERY_RESCHEDULED',
      'hubungi kantor',
      vars,
      null,
    );
    expect(fetchMock).not.toHaveBeenCalled();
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
    await new CustomerNotificationHttpAdapter(makeConfig()).notify(
      'DELIVERY_RESCHEDULED',
      '+62812345678901234',
      vars,
      null,
    );

    const line = String(warn.mock.calls[0]?.[0] ?? '');
    expect(line).not.toContain('+62812345678901234');
    expect(line).toContain('+6281**********234');
    warn.mockRestore();
  });

  it('swallows a non-2xx — the reschedule is already committed', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 503 } as never);
    await expect(
      new CustomerNotificationHttpAdapter(makeConfig()).notify('X', '08123456789', vars, null),
    ).resolves.toBeUndefined();
  });

  it('swallows a network failure too', async () => {
    fetchMock.mockRejectedValue(new Error('timeout'));
    await expect(
      new CustomerNotificationHttpAdapter(makeConfig()).notify('X', '08123456789', vars, null),
    ).resolves.toBeUndefined();
  });
});

/*
 * F8. A HIGH-severity field incident reached the ops feed and no device at all: crm skips
 * push when there is no `customerId`, and an ops alert has none — it is addressed to a
 * phone number. The depot id is what gives it a set of devices to reach, so it has to
 * survive the wire.
 */
describe('OpsNotifierHttpAdapter — F8 depot routing', () => {
  it('sends the depot so crm can wake that depot’s staff', async () => {
    fetchMock.mockResolvedValue({ ok: true } as never);
    await new OpsNotifierHttpAdapter(makeConfig()).incidentReported({
      incidentId: 'inc-1',
      category: 'ACCIDENT' as never,
      severity: 'HIGH' as never,
      description: 'truck stuck',
      depotId: 'dep-1',
    });
    const body = JSON.parse(String((fetchMock.mock.calls.at(-1)![1] as RequestInit).body));
    expect(body).toMatchObject({ event: 'COURIER_INCIDENT', depotId: 'dep-1' });
    // Flow 6a: the incident's id rides along for crm's destination.
    expect(body.vars.incidentId).toBe('inc-1');
  });

  it('omits it entirely rather than sending null — better no push than the wrong shift', async () => {
    fetchMock.mockResolvedValue({ ok: true } as never);
    await new OpsNotifierHttpAdapter(makeConfig()).incidentReported({
      incidentId: 'inc-2',
      category: 'ACCIDENT' as never,
      severity: 'HIGH' as never,
      description: 'truck stuck',
      depotId: null,
    });
    const body = JSON.parse(String((fetchMock.mock.calls.at(-1)![1] as RequestInit).body));
    expect(body).not.toHaveProperty('depotId');
  });
});
