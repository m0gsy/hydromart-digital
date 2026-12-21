import { CallHandler, ExecutionContext, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { firstValueFrom, of, switchMap, throwError } from 'rxjs';

import { enableAuditTrail, HttpAuditSink } from './audit-recorder';
import { AuditMutationsInterceptor, redactBody } from './audit-mutations.interceptor';
import { AuditEvent, AuditWriteError, recordAuditEventOrThrow } from './audit-trail';
import { AuditSelfRecorded } from './decorators';
import * as metrics from './metrics';

/*
 * The recorder every service now installs once. What it files, what it leaves alone, what it refuses when the
 * trail is down, and how the sink that carries it to auth-service behaves when auth-service is not there.
 */

function ctx(req: Record<string, unknown>, target?: { handler?: () => void; cls?: new () => unknown }): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => target?.handler ?? (() => undefined),
    getClass: () => target?.cls ?? class Plain {},
  } as unknown as ExecutionContext;
}
const handler = (value: unknown = 'ok'): CallHandler => ({ handle: () => of(value) });
const post = (path: string, over: Record<string, unknown> = {}) => ({
  method: 'POST',
  originalUrl: `/api/v1/${path}`,
  user: { sub: 'u-1', role: 'KEPALA_DEPOT' },
  body: {},
  params: {},
  headers: {},
  ...over,
});

describe('the global recorder', () => {
  let recorded: AuditEvent[];
  let sink: { record: jest.Mock; recordOrThrow: jest.Mock };
  let degraded: jest.SpyInstance;

  beforeEach(() => {
    recorded = [];
    sink = {
      record: jest.fn(async (e: AuditEvent) => {
        recorded.push(e);
      }),
      recordOrThrow: jest.fn(async (e: AuditEvent) => {
        recorded.push(e);
      }),
    };
    degraded = jest.spyOn(metrics, 'reportDegraded').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const recorder = (options: ConstructorParameters<typeof AuditMutationsInterceptor>[2] = {}) =>
    new AuditMutationsInterceptor(sink, new Reflector(), { service: 'order-service', ...options });
  const run = async (i: AuditMutationsInterceptor, req: Record<string, unknown>, h: CallHandler = handler(), c = ctx(req)) => {
    const out = await firstValueFrom(i.intercept(c, h));
    await Promise.resolve();
    return out;
  };

  it('files a write once, however many recorders sit on the way to the handler', async () => {
    const req = post('orders/12/notes');
    const inner = recorder();
    const outer = recorder();
    await run(outer, req, { handle: () => inner.intercept(ctx(req), handler()) });
    expect(sink.record).toHaveBeenCalledTimes(1);
  });

  it('leaves a handler that writes its own fuller row alone', async () => {
    class Login {
      @AuditSelfRecorded('writes auth.login.* with the browser itself')
      login(): void {}
    }
    const req = post('auth/login');
    await run(recorder(), req, handler(), ctx(req, { handler: Login.prototype.login, cls: Login }));
    expect(sink.record).not.toHaveBeenCalled();
  });

  it("does not record another service's call, which is the caller's own request recorded where it started", async () => {
    await run(recorder(), post('stock/consume', { headers: { 'x-internal-key': 'k' }, user: undefined }));
    expect(sink.record).not.toHaveBeenCalled();
  });

  it('says where the request was taken, from where and in what browser', async () => {
    await run(
      recorder(),
      post('orders/12/notes', {
        socket: { remoteAddress: '10.0.0.5' },
        headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.5', 'user-agent': 'Hydromart/1.23 Android' },
        body: { note: 'ok' },
      }),
    );
    expect(recorded[0]).toMatchObject({
      action: 'orders.notes',
      actorId: 'u-1',
      ip: '203.0.113.9',
      userAgent: 'Hydromart/1.23 Android',
      metadata: { note: 'ok', audit: { service: 'order-service', method: 'POST' } },
    });
  });

  it('keeps the name of the field that moved and never the personal value in it', async () => {
    await run(
      recorder(),
      post('customers/9', {
        method: 'PATCH',
        body: {
          phone: '0811111',
          contactEmail: 'a@b.c',
          deliveryAddress: 'Jl. Mawar 1',
          npwp: '1',
          recipientName: 'Budi',
          birthDate: '2000-01-01',
          bankAccount: '123',
          segment: 'gold',
        },
      }),
    );
    expect(recorded[0]!.metadata).toMatchObject({
      phone: '[redacted]',
      contactEmail: '[redacted]',
      deliveryAddress: '[redacted]',
      npwp: '[redacted]',
      recipientName: '[redacted]',
      birthDate: '[redacted]',
      bankAccount: '[redacted]',
      segment: 'gold',
    });
  });

  it('keeps coordinates only for a courier location ping', async () => {
    expect(redactBody({ lat: -6.2, lng: 106.8, orderId: 'o-1' })).toEqual({ lat: '[omitted]', lng: '[omitted]', orderId: 'o-1' });
    expect(redactBody({ lat: -6.2, lng: 106.8 }, { keepGps: true })).toEqual({ lat: -6.2, lng: 106.8 });
    await run(recorder(), post('couriers/location', { body: { lat: -6.2, lng: 106.8 } }));
    await run(recorder(), post('orders/12/notes', { body: { lat: -6.2, lng: 106.8, note: 'x' } }));
    expect(recorded[0]!.metadata).toMatchObject({ lat: -6.2, lng: 106.8 });
    expect(recorded[1]!.metadata).toMatchObject({ lat: '[omitted]', lng: '[omitted]' });
  });

  it('keeps only ids, dates, amounts and codes of what a customer sends, never their words', async () => {
    await run(
      recorder(),
      post('carts/items', {
        user: { sub: 'c-1', role: 'CUSTOMER' },
        body: {
          productId: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
          quantity: 2,
          voucherCode: 'BELI1GRATIS1',
          deliverOn: '2026-12-22',
          note: 'tolong taruh di depan pagar, rumah warna hijau',
        },
      }),
    );
    expect(recorded[0]!.metadata).toMatchObject({
      productId: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      quantity: 2,
      voucherCode: 'BELI1GRATIS1',
      deliverOn: '2026-12-22',
      note: '[text]',
    });
  });

  it('files a lookup that travels as POST as a view, and a file as a download', async () => {
    await run(recorder(), post('walk-in/quote'));
    await run(recorder(), post('b2b-prospects/export'));
    expect(recorded.map((e) => [e.action, e.kind])).toEqual([
      ['walk-in.quote.created', 'VIEW'],
      ['b2b-prospects.export.created', 'DOWNLOAD'],
    ]);
  });

  it('files a refusal from inside a handler as REFUSED, with what was tried', async () => {
    const i = recorder();
    await expect(
      firstValueFrom(i.intercept(ctx(post('refunds/9/approve')), { handle: () => throwError(() => new ForbiddenException('no')) })),
    ).rejects.toThrow(ForbiddenException);
    await Promise.resolve();
    expect(recorded[0]).toMatchObject({ kind: 'REFUSED', success: false, metadata: { status: 403 } });
  });

  it('never lets the label of where a row was taken replace a field of the request, or the reverse', async () => {
    await run(recorder(), post('payments', { body: { method: 'CASH', service: 'express', amount: 5 } }));
    expect(recorded[0]!.metadata).toMatchObject({
      method: 'CASH',
      service: 'express',
      amount: 5,
      audit: { service: 'order-service', method: 'POST' },
    });
  });

  it('puts the id of what a write created on its row', async () => {
    await run(recorder(), post('vouchers'), handler({ id: 'v-1', code: 'X' }));
    expect(recorded[0]!.metadata).toMatchObject({ createdId: 'v-1' });
  });

  it('uses the real refuse-first list unless it is told another', async () => {
    const real = new AuditMutationsInterceptor(sink, new Reflector(), { service: 'payment-service', refuseFirst: true });
    await run(real, post('payments/3f2504e0-4f89-11d3-9a0c-0305e82c3301/refund/approve', { body: { amount: 1 } }));
    expect(sink.recordOrThrow.mock.calls[0]![0]).toMatchObject({
      action: 'payments.refund.approve.requested',
      kind: 'INTENT',
    });
    sink.recordOrThrow.mockClear();
    // A counter leg is never written first, whatever the sink answers.
    await run(real, post('payments/staff'));
    await run(real, post('orders/walk-in'));
    expect(sink.recordOrThrow).not.toHaveBeenCalled();
  });

  describe('a money action', () => {
    const refund = () => post('refunds/9/approve', { body: { amount: 50000 } });
    const first = { mustRecordFirst: (a: string) => a === 'refunds.approve', refuseFirst: true };

    it('is written before it runs and again when it is done', async () => {
      const order: string[] = [];
      sink.recordOrThrow.mockImplementation(async (e: AuditEvent) => {
        order.push(`intent:${e.action}:${e.kind}`);
      });
      sink.record.mockImplementation(async (e: AuditEvent) => {
        order.push(`result:${e.action}`);
      });
      await run(recorder(first), refund(), {
        handle: () => {
          order.push('handler');
          return of('done');
        },
      });
      expect(order).toEqual(['intent:refunds.approve.requested:INTENT', 'handler', 'result:refunds.approve']);
    });

    it('is refused, with words a person can act on, when the trail is down, and never reaches its handler', async () => {
      sink.recordOrThrow.mockRejectedValue(new AuditWriteError('auth-service unreachable', true));
      const h = jest.fn(() => of('done'));
      const rejection = (await firstValueFrom(recorder(first).intercept(ctx(refund()), { handle: h })).catch((e) => e)) as ServiceUnavailableException;
      expect(rejection).toBeInstanceOf(ServiceUnavailableException);
      expect(rejection.getResponse()).toMatchObject({
        statusCode: 503,
        error: 'AUDIT_UNAVAILABLE',
        message: expect.stringContaining('Coba lagi sebentar'),
      });
      expect(h).not.toHaveBeenCalled();
      expect(degraded).toHaveBeenCalledWith('audit-trail');
    });

    it.each([
      ['a 4xx, which is our own bug and which retrying never fixes', new AuditWriteError('auth-service responded 400', false, 400)],
      ['a trail that is not configured', new Error('the audit trail is not configured')],
    ])('goes ahead on %s, and says so loudly', async (_name, error) => {
      sink.recordOrThrow.mockRejectedValue(error);
      const out = await run(recorder(first), refund());
      expect(out).toBe('ok');
      expect(degraded).toHaveBeenCalledWith('audit-trail');
      expect(sink.record).toHaveBeenCalledTimes(1);
    });

    it('is not written first when it is not on the list, and is never refused by the old per-controller use', async () => {
      await run(recorder(first), post('orders/12/notes'));
      expect(sink.recordOrThrow).not.toHaveBeenCalled();
      sink.recordOrThrow.mockRejectedValue(new AuditWriteError('down', true));
      expect(await run(recorder({ ...first, refuseFirst: false }), refund())).toBe('ok');
    });
  });
});

describe('HttpAuditSink', () => {
  const config = { authServiceUrl: 'http://auth:3001/', internalServiceKey: 'k' };
  let fetchMock: jest.Mock;
  let degraded: jest.SpyInstance;
  const reply = (status: number) => ({ ok: status < 300, status }) as Response;
  const sinkOf = () => new HttpAuditSink(config, 'order-service', [0, 0], async () => undefined);
  const event: AuditEvent = { action: 'refunds.approve', actorId: 'u-1', target: 'x' };

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    degraded = jest.spyOn(metrics, 'reportDegraded').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('tries again when the trail is briefly down, and files the row', async () => {
    fetchMock.mockResolvedValueOnce(reply(503)).mockResolvedValueOnce(reply(503)).mockResolvedValueOnce(reply(201));
    await sinkOf().record(event);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(degraded).not.toHaveBeenCalled();
  });

  it('gives up after the last try, logs the entry and raises the alarm, and never throws', async () => {
    fetchMock.mockRejectedValue(new Error('connect ECONNREFUSED'));
    await expect(sinkOf().record(event)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(degraded).toHaveBeenCalledWith('audit-trail');
  });

  it('clears the alarm when the trail answers again', async () => {
    const sink = sinkOf();
    fetchMock.mockResolvedValue(reply(503));
    await sink.record(event);
    fetchMock.mockReset().mockResolvedValue(reply(201));
    await sink.record(event);
    expect(degraded).toHaveBeenLastCalledWith('audit-trail', false);
  });

  it('does not send the same rejected row three times', async () => {
    fetchMock.mockResolvedValue(reply(400));
    await sinkOf().record(event);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(degraded).toHaveBeenCalledWith('audit-trail');
  });

  it('waits between tries with its own timer when it is not given one', async () => {
    fetchMock.mockResolvedValueOnce(reply(503)).mockResolvedValueOnce(reply(201));
    await new HttpAuditSink(config, 'order-service', [1]).record(event);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('drops a row, and says so, rather than holding every write of a long outage in memory', async () => {
    const releases: Array<() => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { releases.push(() => resolve(reply(201))); }));
    const sink = new HttpAuditSink(config, 'order-service', [], async () => undefined);
    const waiting = Array.from({ length: 500 }, () => sink.record(event));
    await Promise.resolve();
    await sink.record(event); // the 501st: dropped at once, not queued
    expect(fetchMock).toHaveBeenCalledTimes(500);
    expect(degraded).toHaveBeenCalledWith('audit-trail');
    releases.forEach((release) => release());
    await Promise.all(waiting);
  });

  it('is configured only with both an address and a key', () => {
    expect(new HttpAuditSink({ authServiceUrl: 'http://auth', internalServiceKey: '' }, 'x').configured).toBe(false);
    expect(new HttpAuditSink({ authServiceUrl: '/', internalServiceKey: 'k' }, 'x').configured).toBe(false);
    expect(new HttpAuditSink({ authServiceUrl: 'http://auth', internalServiceKey: 'k' }, 'x').configured).toBe(true);
  });

  it('does nothing, quietly, where no trail is configured (a laptop, a test)', async () => {
    await new HttpAuditSink({ authServiceUrl: '', internalServiceKey: '' }, 'x').record(event);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('says whether the trail was down or refused the row, for the one caller that must tell them apart', async () => {
    const sink = sinkOf();
    fetchMock.mockResolvedValueOnce(reply(503));
    await expect(sink.recordOrThrow(event)).rejects.toMatchObject({ retryable: true, status: 503 });
    fetchMock.mockResolvedValueOnce(reply(400));
    await expect(sink.recordOrThrow(event)).rejects.toMatchObject({ retryable: false, status: 400 });
    fetchMock.mockRejectedValueOnce(new Error('timeout'));
    await expect(sink.recordOrThrow(event)).rejects.toMatchObject({ retryable: true });
  });

  it('sends the kind, address and browser only when there is something to say, and bounds what it sends', async () => {
    fetchMock.mockResolvedValue(reply(201));
    await recordAuditEventOrThrow(config, { ...event, action: 'a'.repeat(300) });
    await recordAuditEventOrThrow(config, { ...event, kind: 'INTENT', ip: '203.0.113.9', userAgent: 'UA' });
    const [plain, rich] = fetchMock.mock.calls.map((c) => JSON.parse(c[1].body));
    expect(plain).not.toHaveProperty('kind');
    expect(plain).not.toHaveProperty('ip');
    expect(plain.action).toHaveLength(120);
    expect(rich).toMatchObject({ kind: 'INTENT', ip: '203.0.113.9', userAgent: 'UA' });
    expect(fetchMock.mock.calls[0][0]).toBe('http://auth:3001/api/v1/auth/audit/internal');
  });
});

describe('enableAuditTrail', () => {
  const app = () => {
    const useGlobalInterceptors = jest.fn();
    return { useGlobalInterceptors, get: jest.fn(() => new Reflector()) } as never as {
      useGlobalInterceptors: jest.Mock;
      get: jest.Mock;
    };
  };
  const env = process.env;
  afterEach(() => {
    process.env = env;
    jest.restoreAllMocks();
  });

  it('installs one global recorder for the service', () => {
    const a = app();
    enableAuditTrail(a as never, 'order-service', {
      config: { authServiceUrl: 'http://auth:3001', internalServiceKey: 'k' },
    });
    expect(a.useGlobalInterceptors).toHaveBeenCalledTimes(1);
    expect(a.useGlobalInterceptors.mock.calls[0]![0]).toBeInstanceOf(AuditMutationsInterceptor);
  });

  it('says so, and raises the alarm, when a production service has no way to reach the trail', () => {
    const degraded = jest.spyOn(metrics, 'reportDegraded').mockImplementation(() => undefined);
    process.env = { ...env, NODE_ENV: 'production', AUTH_SERVICE_URL: '', INTERNAL_SERVICE_KEY: '' };
    enableAuditTrail(app() as never, 'order-service');
    expect(degraded).toHaveBeenCalledWith('audit-trail');
  });

  it('installs the sink it is given (auth-service writes straight to its own table)', () => {
    const own = { record: jest.fn(), recordOrThrow: jest.fn() };
    const a = app();
    expect(enableAuditTrail(a as never, 'auth-service', { sink: own })).toBe(own);
  });
});


describe('what a handler says it is replacing', () => {
  it('lands on the row as `before`, from the service that reads the old value, without the request threaded through', async () => {
    const recorded: AuditEvent[] = [];
    const sink = {
      record: jest.fn(async (e: AuditEvent) => void recorded.push(e)),
      recordOrThrow: jest.fn(async () => undefined),
    };
    const interceptor = new AuditMutationsInterceptor(sink, new Reflector(), { service: 'depot-service' });
    const { parkAuditBefore } = await import('./audit-before');
    const req = post('inventory/12', {
      method: 'PATCH',
      body: { price: 20000 },
    });
    await firstValueFrom(
      interceptor.intercept(ctx(req), {
        handle: () =>
          of('ok').pipe(
            // The old price is read somewhere down the call, asynchronously, as in a service.
            switchMap(async (v) => {
              await new Promise((r) => setImmediate(r));
              parkAuditBefore({ price: 18000, name: 'Galon', bankAccount: '123' });
              return v;
            }),
          ),
      }),
    );
    await Promise.resolve();
    expect(recorded[0]!.metadata).toMatchObject({
      price: 20000,
      before: { price: 18000, name: 'Galon', bankAccount: '[redacted]' },
    });
  });

  it('does nothing, quietly, outside a request', async () => {
    const { parkAuditBefore } = await import('./audit-before');
    expect(() => parkAuditBefore({ price: 1 })).not.toThrow();
  });
});
