import { ServiceUnavailableException } from '@nestjs/common';

import { ClosingReminderService } from '../../src/application/services/closing-reminder.service';
import { ClosingNotifierHttpAdapter } from '../../src/infrastructure/http/closing-notifier.http.adapter';
import { ClosingSourcesHttpAdapter } from '../../src/infrastructure/http/closing-sources.http.adapter';
import { ClosingInternalController } from '../../src/modules/closing-internal.controller';

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

const depot = (n: number, code = `JKT-0${n}`) => ({ id: `depot-${n}`, code, name: `Depot ${n}` });

/** 22:00 WIB on 30 Dec is 15:00 UTC; 23:30 UTC on 29 Dec is already the 30th in Jakarta. */
const NOW = new Date('2026-12-30T15:00:00.000Z');

function build(over: { sold?: string[] | null; sent?: boolean; active?: ReturnType<typeof depot>[] } = {}) {
  const active = over.active ?? [depot(1), depot(2), depot(3), depot(4), depot(5, 'DEMO-01')];
  // 1 sold and never closed, 2 sold and closed, 3 sold and was reopened, 4 sold nothing, 5 is the demo.
  const closes: Record<string, { reopenedAt: Date | null }> = {
    'depot-2': { reopenedAt: null },
    'depot-3': { reopenedAt: NOW },
  };
  const soldDepots = jest.fn(async (ids: readonly string[], _from: Date, _to: Date) =>
    over.sold === undefined ? ids.filter((id) => id !== 'depot-4') : over.sold,
  );
  const notClosed = jest.fn(async () => over.sent ?? true);
  const find = jest.fn(async (id: string) => closes[id] ?? null);
  const service = new ClosingReminderService(
    { listAllActive: async () => active } as never,
    { soldDepots } as never,
    { find } as never,
    { notClosed } as never,
    { businessTimeZone: 'Asia/Jakarta' } as never,
  );
  return { service, soldDepots, notClosed, find };
}

describe('ClosingReminderService', () => {
  it('names the depots that sold today and are still open, leaving the demo depot out', async () => {
    const { service, soldDepots, notClosed, find } = build();
    await expect(service.remind(NOW)).resolves.toEqual({ ok: true, date: '2026-12-30', depots: 2 });
    expect(soldDepots).toHaveBeenCalledWith(
      ['depot-1', 'depot-2', 'depot-3', 'depot-4'],
      new Date('2026-12-29T17:00:00.000Z'),
      new Date('2026-12-30T17:00:00.000Z'),
    );
    expect(find).toHaveBeenCalledWith('depot-1', '2026-12-30');
    expect(notClosed).toHaveBeenCalledWith('2026-12-30', [
      { depotId: 'depot-1', depotName: 'Depot 1' },
      { depotId: 'depot-3', depotName: 'Depot 3' },
    ]);
  });

  it('takes the business day in Jakarta, not the UTC date', async () => {
    const { service } = build({ sold: [] });
    await expect(service.remind(new Date('2026-12-29T23:30:00.000Z'))).resolves.toMatchObject({
      date: '2026-12-30',
    });
  });

  it('sends nothing when nobody is left to remind', async () => {
    for (const sold of [[], ['depot-2']]) {
      const { service, notClosed } = build({ sold });
      await expect(service.remind(NOW)).resolves.toEqual({ ok: true, date: '2026-12-30', depots: 0 });
      expect(notClosed).not.toHaveBeenCalled();
    }
  });

  it('answers 503 when who sold cannot be read, and reminds nobody', async () => {
    const { service, notClosed } = build({ sold: null });
    await expect(service.remind(NOW)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(notClosed).not.toHaveBeenCalled();
  });

  // 503, not a 200 that says "not ok": sweep.sh sends a quickly refused request again, and crm's
  // keys make the repeat safe. A 200 would be reported and never retried.
  it('answers 503 when crm did not take the list, so the scheduler sends it again', async () => {
    const { service, notClosed } = build({ sent: false });
    await expect(service.remind(NOW)).rejects.toThrow('could not be handed to crm');
    await expect(service.remind(NOW)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(notClosed).toHaveBeenCalledTimes(2);
  });

  it('runs on today when the scheduler calls, behind the internal key', async () => {
    const remind = jest.fn(async () => ({ ok: true, date: '2026-12-30', depots: 0 }));
    await expect(new ClosingInternalController({ remind } as never).unclosedReminder()).resolves.toMatchObject({
      ok: true,
    });
    expect(remind).toHaveBeenCalledWith();
    const handler = ClosingInternalController.prototype.unclosedReminder;
    expect(Reflect.getMetadata('path', handler)).toBe('internal/unclosed-reminder');
    expect(Reflect.getMetadata('__guards__', handler).map((g: { name: string }) => g.name)).toEqual([
      'InternalAuthGuard',
    ]);
    await expect(build({ sold: [] }).service.remind()).resolves.toMatchObject({ ok: true, depots: 0 });
  });
});

describe('ClosingSourcesHttpAdapter.soldDepots', () => {
  const adapter = () =>
    new ClosingSourcesHttpAdapter({ orderServiceUrl: 'http://order', internalServiceKey: 'k' } as never);
  const from = new Date('2026-12-29T17:00:00.000Z');
  const to = new Date('2026-12-30T17:00:00.000Z');
  const answer = (items: unknown) => ({ ok: true, json: async () => ({ items }) });

  it('asks order-service for the window and keeps the asked depots with a live sale', async () => {
    const fetched = jest.fn(async (_url: string, _init: unknown) =>
      answer([
        { depotId: 'a', orders: 3 },
        { depotId: 'b', orders: 0 },
        { depotId: 'stranger', orders: 9 },
      ]),
    );
    global.fetch = fetched as never;
    await expect(adapter().soldDepots(['a', 'b', 'c'], from, to)).resolves.toEqual(['a']);
    const url = new URL(fetched.mock.calls[0][0]);
    expect(url.pathname).toBe('/api/v1/reports/internal/depot-sales-summary');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      depotIds: 'a,b,c',
      from: from.toISOString(),
      to: to.toISOString(),
    });
    expect(fetched.mock.calls[0][1]).toMatchObject({ method: 'GET', headers: { 'x-internal-key': 'k' } });
  });

  it('asks a hundred depots at a time, and is unread when any chunk is', async () => {
    const ids = Array.from({ length: 150 }, (_, n) => `d${n}`);
    const fetched = jest.fn(async (_url: string) => answer([{ depotId: 'd0', orders: 1 }, { depotId: 'd120', orders: 1 }]));
    global.fetch = fetched as never;
    await expect(adapter().soldDepots(ids, from, to)).resolves.toEqual(['d0', 'd120']);
    expect(fetched).toHaveBeenCalledTimes(2);

    fetched.mockImplementationOnce(async () => answer([]));
    fetched.mockImplementationOnce(async () => ({ ok: false, status: 500 }) as never);
    await expect(adapter().soldDepots(ids, from, to)).resolves.toBeNull();
  });

  it.each([
    ['no list', undefined],
    ['a row without a depot', [{ orders: 1 }]],
    ['a row without a count', [{ depotId: 'a' }]],
  ])('reads %s as unread, never as nobody sold', async (_why, items) => {
    global.fetch = jest.fn(async () => answer(items)) as never;
    await expect(adapter().soldDepots(['a'], from, to)).resolves.toBeNull();
  });
});

describe('ClosingNotifierHttpAdapter', () => {
  const adapter = (over: object = {}) =>
    new ClosingNotifierHttpAdapter({ crmServiceUrl: 'http://crm', internalServiceKey: 'k', ...over } as never);
  const notice = {
    depotId: 'd',
    depotName: 'Depot Satu',
    date: '2026-12-30',
    closedAt: '2026-12-30T13:00:00.000Z',
    gallons: 70,
    revenueIdr: 475_000,
    expectedIdr: 431_000,
    depositedIdr: null,
  };

  it('posts each notice to crm with the internal key and says true on 2xx', async () => {
    const fetched = jest.fn(async (_url: string, _init: { body: string }) => ({ ok: true }));
    global.fetch = fetched as never;
    await expect(adapter().closed(notice)).resolves.toBe(true);
    await expect(adapter().notClosed('2026-12-30', [{ depotId: 'd', depotName: 'Depot Satu' }])).resolves.toBe(true);
    expect(fetched.mock.calls[0][0]).toBe('http://crm/api/v1/notifications/internal/closing-notice');
    expect(fetched.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-key': 'k' },
    });
    expect(JSON.parse(fetched.mock.calls[0][1].body)).toEqual({ kind: 'CLOSED', ...notice });
    expect(JSON.parse(fetched.mock.calls[1][1].body)).toEqual({
      kind: 'NOT_CLOSED',
      date: '2026-12-30',
      depots: [{ depotId: 'd', depotName: 'Depot Satu' }],
    });
  });

  it('fails open: unconfigured, refused, unreachable or too slow answers false', async () => {
    global.fetch = jest.fn() as never;
    await expect(adapter({ crmServiceUrl: '' }).closed(notice)).resolves.toBe(false);
    await expect(adapter({ internalServiceKey: '' }).closed(notice)).resolves.toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();

    global.fetch = jest.fn(async () => ({ ok: false, status: 503 })) as never;
    await expect(adapter().closed(notice)).resolves.toBe(false);

    jest.useFakeTimers();
    global.fetch = jest.fn(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))),
    ) as never;
    const slow = adapter().closed(notice);
    await jest.advanceTimersByTimeAsync(30_000);
    await expect(slow).resolves.toBe(false);
    jest.useRealTimers();
  });
});
