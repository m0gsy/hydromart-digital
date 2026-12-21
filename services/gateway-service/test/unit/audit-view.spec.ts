import { EventEmitter } from 'node:events';

import type { Request, Response } from 'express';

import { splitPath, viewAudit } from '../../src/audit-view';
import type { AuditEvent } from '@hydromart/platform/dist/nest/audit-trail';

/*
 * Who opened and downloaded what, and who was refused, as the one door every request walks through sees it.
 */
function harness(over: { windowMs?: number; maxKeys?: number; maxInFlight?: number } = {}) {
  let clock = 1_000_000;
  const recorded: AuditEvent[] = [];
  const sink = {
    record: jest.fn(async (e: AuditEvent) => {
      recorded.push(e);
    }),
  };
  const handler = viewAudit({
    subjectOf: (req) =>
      req.headers.authorization === 'Bearer good'
        ? { id: 'u-1' }
        : req.headers.authorization === 'Bearer customer'
          ? { id: 'c-1', role: 'CUSTOMER' }
          : null,
    sink,
    now: () => clock,
    ...over,
  });
  const serve = async (
    path: string,
    o: {
      method?: string;
      status?: number;
      auth?: string;
      query?: Record<string, unknown>;
      disposition?: string;
    } = {},
  ) => {
    const req = {
      method: o.method ?? 'GET',
      path,
      // The proxy rewrites `path` (the service segment goes) before the answer; `originalUrl` keeps what was asked.
      originalUrl: `${path}?x=1`,
      query: o.query ?? {},
      headers: { authorization: o.auth ?? 'Bearer good', 'user-agent': 'Hydromart/1.23', 'x-forwarded-for': '203.0.113.9' },
      socket: { remoteAddress: '10.0.0.5' },
    } as unknown as Request;
    const res = Object.assign(new EventEmitter(), {
      statusCode: o.status ?? 200,
      getHeader: (name: string) => (name === 'content-disposition' ? o.disposition : undefined),
    }) as unknown as Response;
    const next = jest.fn();
    handler(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    res.emit('finish');
    await Promise.resolve();
    await Promise.resolve();
  };
  return { recorded, sink, serve, tick: (ms: number) => (clock += ms) };
}

describe('splitPath', () => {
  it('reads the service segment and the route behind it', () => {
    expect(splitPath('/orders/api/v1/orders/manage/3f2504e0-4f89-11d3-9a0c-0305e82c3301')).toEqual({
      segment: 'orders',
      rest: 'orders/manage/3f2504e0-4f89-11d3-9a0c-0305e82c3301',
    });
    expect(splitPath('/health')).toBeNull();
    expect(splitPath('/mobile-config')).toBeNull();
  });
});

describe('the view recorder', () => {
  it('files a signed-in read as a VIEW, with who, where from and what was opened', async () => {
    const { recorded, serve } = harness();
    await serve('/orders/api/v1/orders/manage/3f2504e0-4f89-11d3-9a0c-0305e82c3301', {
      query: { depotId: 'd-1', q: 'budi', page: '2' },
    });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      action: 'orders.manage.viewed',
      actorId: 'u-1',
      kind: 'VIEW',
      success: true,
      target: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      ip: '203.0.113.9',
      userAgent: 'Hydromart/1.23',
      metadata: { via: 'orders', depotId: 'd-1', page: '2', status: 200, audit: { service: 'gateway-service', method: 'GET' } },
    });
    // A search term is never kept.
    expect(JSON.stringify(recorded[0])).not.toContain('budi');
  });

  it('names a path with nothing but ids by its service, and says nothing it does not know', async () => {
    const { recorded, serve } = harness();
    await serve('/orders/api/v1/12');
    expect(recorded[0]).toMatchObject({ action: 'orders.viewed', target: '12' });
  });

  it('files an attachment as a DOWNLOAD', async () => {
    const { recorded, serve } = harness();
    await serve('/payout/api/v1/payout/hq/export', { disposition: 'attachment; filename="payout.csv"' });
    expect(recorded[0]).toMatchObject({ action: 'payout.hq.export.downloaded', kind: 'DOWNLOAD' });
  });

  it('files a 403 to someone signed in as REFUSED, for any method', async () => {
    const { recorded, serve } = harness();
    await serve('/payment/api/v1/payments/3f2504e0-4f89-11d3-9a0c-0305e82c3301/refund', { method: 'POST', status: 403 });
    await serve('/hr/api/v1/payroll', { status: 403 });
    expect(recorded.map((e) => [e.action, e.kind, e.success])).toEqual([
      ['payments.refund.refused', 'REFUSED', false],
      ['payroll.refused', 'REFUSED', false],
    ]);
  });

  it('says nothing about a write that worked (the service records what it changed), an anonymous request, or anything but 2xx and 403', async () => {
    const { recorded, serve } = harness();
    await serve('/orders/api/v1/orders', { method: 'POST', status: 201 });
    await serve('/orders/api/v1/orders', { auth: 'Bearer forged' });
    await serve('/orders/api/v1/orders', { status: 401 });
    await serve('/orders/api/v1/orders', { status: 404 });
    await serve('/orders/api/v1/orders', { status: 500 });
    await serve('/orders/api/v1/orders', { status: 304 });
    expect(recorded).toEqual([]);
  });

  it('ignores what a page asks for by itself', async () => {
    const { recorded, serve } = harness();
    await serve('/auth/api/v1/auth/me');
    await serve('/crm/api/v1/notifications/ops');
    await serve('/crm/api/v1/notifications/me');
    await serve('/health');
    expect(recorded).toEqual([]);
    // ...but opening one notification is a read.
    await serve('/crm/api/v1/notifications/ops/3f2504e0-4f89-11d3-9a0c-0305e82c3301');
    expect(recorded).toHaveLength(1);
  });

  it('does not file a customer scrolling the shop, but does file what is theirs and every refusal', async () => {
    const { recorded, serve } = harness();
    await serve('/products/api/v1/products', { auth: 'Bearer customer' });
    await serve('/depots/api/v1/depots/nearby', { auth: 'Bearer customer' });
    await serve('/vouchers/api/v1/vouchers/available', { auth: 'Bearer customer' });
    await serve('/crm/api/v1/notifications/me/3f2504e0-4f89-11d3-9a0c-0305e82c3301', { auth: 'Bearer customer' });
    expect(recorded).toEqual([]);
    await serve('/orders/api/v1/orders/mine', { auth: 'Bearer customer' });
    await serve('/products/api/v1/products/admin', { auth: 'Bearer customer', status: 403 });
    // The same screen for staff is filed: it is a person looking at the shop's data, not a customer shopping.
    await serve('/products/api/v1/products', { auth: 'Bearer good' });
    expect(recorded.map((e) => [e.action, e.actorId])).toEqual([
      ['orders.mine.viewed', 'c-1'],
      ['products.admin.refused', 'c-1'],
      ['products.viewed', 'u-1'],
    ]);
  });

  it('keeps a secret in the address out of the row, and a long route name in it', async () => {
    const { recorded, serve } = harness();
    await serve('/auth/api/v1/invites/Xk3vQp9ZrT2mLw8YbN4cHd7Aj/accept');
    await serve(`/auth/api/v1/handoff/${'a1b2c3d4'.repeat(8)}`);
    await serve('/depot/api/v1/price-override-requests');
    expect(recorded.map((e) => [e.action, (e.metadata as { path: string }).path])).toEqual([
      ['invites.accept.viewed', '/invites/[token]/accept'],
      ['handoff.viewed', '/handoff/[token]'],
      ['price-override-requests.viewed', '/price-override-requests'],
    ]);
    expect(JSON.stringify(recorded)).not.toContain('Xk3vQp9ZrT2mLw8YbN4cHd7Aj');
    expect(JSON.stringify(recorded)).not.toContain('a1b2c3d4a1b2c3d4');
  });

  it('keeps the status the gateway answered with, whatever a filter in the query says', async () => {
    const { recorded, serve } = harness();
    await serve('/orders/api/v1/orders', { query: { status: 'PAID', depotId: 'd-1' } });
    expect(recorded[0]!.metadata).toMatchObject({ status: 200, depotId: 'd-1', via: 'orders' });
  });

  it('files the same screen once per window per person, and again when the window has passed', async () => {
    const { recorded, serve, tick } = harness();
    for (let i = 0; i < 5; i += 1) await serve('/depot/api/v1/inventory');
    expect(recorded).toHaveLength(1);
    // Another screen, another depot, another kind are other rows.
    await serve('/depot/api/v1/inventory', { query: { depotId: 'd-2' } });
    await serve('/depot/api/v1/cashbook');
    expect(recorded).toHaveLength(3);
    tick(11 * 60_000);
    await serve('/depot/api/v1/inventory');
    expect(recorded).toHaveLength(4);
  });

  it('remembers a bounded number of screens, and drops a row rather than queueing without limit', async () => {
    const small = harness({ maxKeys: 2 });
    await small.serve('/a/api/v1/one');
    await small.serve('/a/api/v1/two');
    await small.serve('/a/api/v1/three');
    // `one` was forgotten, so it is filed again.
    await small.serve('/a/api/v1/one');
    expect(small.recorded).toHaveLength(4);

    let release: () => void = () => undefined;
    const slow = {
      record: jest.fn(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      ),
    };
    const handler = viewAudit({ subjectOf: () => ({ id: 'u-1' }), sink: slow, maxInFlight: 1 });
    const fire = (path: string) => {
      const res = Object.assign(new EventEmitter(), { statusCode: 200, getHeader: () => undefined }) as unknown as Response;
      handler({ method: 'GET', path, originalUrl: path, query: {}, headers: {}, socket: {} } as unknown as Request, res, () => undefined);
      res.emit('finish');
    };
    fire('/a/api/v1/one');
    fire('/a/api/v1/two');
    expect(slow.record).toHaveBeenCalledTimes(1);
    release();
  });

  it('never lets a failing trail, or a request it cannot read, touch the answer', async () => {
    const failing = { record: jest.fn(async () => Promise.reject(new Error('down'))) };
    const handler = viewAudit({ subjectOf: () => ({ id: 'u-1' }), sink: failing });
    const res = Object.assign(new EventEmitter(), { statusCode: 200, getHeader: () => undefined }) as unknown as Response;
    const next = jest.fn();
    handler({ method: 'GET', path: '/a/api/v1/one', originalUrl: '/a/api/v1/one', query: {}, headers: {}, socket: {} } as unknown as Request, res, next);
    expect(() => res.emit('finish')).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(next).toHaveBeenCalled();
    expect(failing.record).toHaveBeenCalledTimes(1);

    const throwing = viewAudit({
      subjectOf: () => {
        throw new Error('bad token');
      },
      sink: failing,
    });
    const res2 = Object.assign(new EventEmitter(), { statusCode: 200, getHeader: () => undefined }) as unknown as Response;
    throwing({ method: 'GET', path: '/a/api/v1/two', originalUrl: '/a/api/v1/two', query: {}, headers: {}, socket: {} } as unknown as Request, res2, () => undefined);
    expect(() => res2.emit('finish')).not.toThrow();
  });
});
