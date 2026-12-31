import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { CourierCodHttpAdapter } from '../../src/infrastructure/http/courier-cod.http.adapter';
import { DailyClosePrismaRepository } from '../../src/infrastructure/prisma/daily-close.prisma.repository';
import { CloseDayDto, DailyCloseController } from '../../src/modules/daily-close.controller';

/**
 * The courier half of a depot's takings. Fails CLOSED like the payment adapter beside it:
 * a day closed with COD silently missing records a total nobody can reproduce.
 */
describe('CourierCodHttpAdapter', () => {
  const configured = {
    deliveryServiceUrl: 'http://delivery:3006',
    internalServiceKey: 'k',
  } as never;
  const blank = { deliveryServiceUrl: '', internalServiceKey: '' } as never;
  const fetchMock = jest.fn();
  const originalFetch = global.fetch;
  const from = new Date('2026-08-04T00:00:00.000Z');
  const to = new Date('2026-08-05T00:00:00.000Z');

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = fetchMock as never;
  });
  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('refuses to answer at all when delivery-service is not configured', async () => {
    await expect(
      new CourierCodHttpAdapter(blank).depositedInWindow('d1', from, to),
    ).rejects.toThrow('DELIVERY_SERVICE_URL');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks for the window and returns the three numbers', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ depositedIdr: 500_000, expectedIdr: 520_000, settlements: 3 }),
    });

    const out = await new CourierCodHttpAdapter(configured).depositedInWindow('d1', from, to);

    expect(out).toEqual({ depositedIdr: 500_000, expectedIdr: 520_000, settlements: 3 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/api/v1/settlements/internal/deposited?depotId=d1');
    expect(String(url)).toContain('from=2026-08-04T00%3A00%3A00.000Z');
    expect(init.headers['x-internal-key']).toBe('k');
  });

  /*
   * E-6. This test used to assert `{0, 0, 0}` under a comment saying a partial answer must
   * not become a confident zero inside a signed-off total — which is exactly what it was
   * pinning. A 200 with the figures missing means the answer could not be read, and the
   * depot's day book was closed on the difference: no cash outstanding, nothing to explain.
   */
  it.each([
    ['an empty body', {}],
    ['one figure missing', { depositedIdr: 500_000, expectedIdr: 520_000 }],
    ['a figure that is not a number', { depositedIdr: 'n/a', expectedIdr: 0, settlements: 0 }],
  ])('refuses to close the book on %s', async (_label, body) => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => body });

    await expect(
      new CourierCodHttpAdapter(configured).depositedInWindow('d1', from, to),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('raises when delivery-service refuses or cannot be reached', async () => {
    const adapter = new CourierCodHttpAdapter(configured);

    fetchMock.mockResolvedValue({ ok: false, status: 503 });
    await expect(adapter.depositedInWindow('d1', from, to)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );

    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(adapter.depositedInWindow('d1', from, to)).rejects.toThrow('tidak terjangkau');
  });
});

describe('DailyClosePrismaRepository', () => {
  const row = {
    id: 'close-1',
    depotId: 'd1',
    businessDate: new Date('2026-08-04T00:00:00.000Z'),
    closedAt: new Date('2026-08-04T15:00:00.000Z'),
    closedBy: 'kd-1',
    cashInIdr: 300_000,
    cashOutIdr: 50_000,
    konterIdr: 300_000,
    codDepositedIdr: 500_000,
    codExpectedIdr: 520_000,
    note: null,
    reopenedAt: null,
    reopenedBy: null,
  };
  const depotDailyClose = {
    findUnique: jest.fn(),
    findMany: jest.fn(),
    // Declared with its argument: a zero-arg `jest.fn` types `mock.calls` as `[][]`, and the
    // assertion below reads calls[0][0] to check the upsert key.
    upsert: jest.fn(async (_args: unknown) => row),
    update: jest.fn(async () => ({ ...row, reopenedAt: new Date(), reopenedBy: 'hq-1' })),
  };
  const repo = new DailyClosePrismaRepository({ depotDailyClose } as never);

  beforeEach(() => jest.clearAllMocks());

  it('hands the business date back as the YYYY-MM-DD it was asked with', async () => {
    depotDailyClose.findUnique.mockResolvedValue(row);

    await expect(repo.find('d1', '2026-08-04')).resolves.toMatchObject({
      businessDate: '2026-08-04',
      konterIdr: 300_000,
    });
  });

  it('reports an unclosed day as null', async () => {
    depotDailyClose.findUnique.mockResolvedValue(null);
    await expect(repo.find('d1', '2026-08-04')).resolves.toBeNull();
  });

  it('lists a range of closed days oldest first, mapping each business date', async () => {
    depotDailyClose.findMany.mockResolvedValue([row]);
    await expect(repo.listForDepotRange('d1', '2026-08-01', '2026-09-01')).resolves.toEqual([
      expect.objectContaining({ businessDate: '2026-08-04', codExpectedIdr: 520_000 }),
    ]);
    expect(depotDailyClose.findMany).toHaveBeenCalledWith({
      // Day keys as DATEs, and only days still closed (a reopened day is open again).
      where: {
        depotId: 'd1',
        businessDate: { gte: new Date('2026-08-01'), lt: new Date('2026-09-01') },
        reopenedAt: null,
      },
      orderBy: { businessDate: 'asc' },
      // Named columns: the frozen closing report on the same row is never dragged along.
      select: expect.not.objectContaining({ closingReport: true }),
    });
  });

  // Upsert, so re-closing a reopened day replaces the snapshot instead of adding a second
  // answer to "what did this depot take".
  it('upserts on (depot, day) and clears the reopen marks', async () => {
    await repo.close({
      depotId: 'd1',
      businessDate: '2026-08-04',
      closedBy: 'kd-1',
      cashInIdr: 1,
      cashOutIdr: 2,
      konterIdr: 3,
      codDepositedIdr: 4,
      codExpectedIdr: 5,
      note: 'ok',
      closing: { expectedDepositIdr: null, depositedCashIdr: null, report: { version: 1 } as never },
    });

    const arg = depotDailyClose.upsert.mock.calls[0][0] as {
      where: { depotId_businessDate: { depotId: string } };
      create: { note: string | null };
      update: { reopenedAt: Date | null; reopenedBy: string | null };
    };
    expect(arg.where.depotId_businessDate.depotId).toBe('d1');
    expect(arg.update.reopenedAt).toBeNull();
    expect(arg.update.reopenedBy).toBeNull();
    expect(arg.create.note).toBe('ok');
  });

  it('marks a reopen rather than deleting the row', async () => {
    const out = await repo.reopen('d1', '2026-08-04', 'hq-1');
    expect(depotDailyClose.update).toHaveBeenCalled();
    expect(out.reopenedBy).toBe('hq-1');
  });
});

describe('DailyCloseController (delegation)', () => {
  const service = {
    get: jest.fn(async () => ({ close: null, lateEntries: 0, lateAmountIdr: 0 })),
    close: jest.fn(async () => ({ id: 'close-1' })),
    reopen: jest.fn(async () => ({ id: 'close-1' })),
  };
  const view = { frozen: false, close: null, report: { version: 1 } };
  const closing = { view: jest.fn(async () => view) };
  const ctrl = new DailyCloseController(service as never, closing as never);
  const user = { sub: 'kd-1', role: 'KEPALA_DEPOT', phone: null, depotId: 'd1' } as never;

  beforeEach(() => jest.clearAllMocks());

  it('passes the caller through on read and close, so the depot check runs in the service', async () => {
    await ctrl.get('d1', { businessDate: '2026-08-04' }, user);
    expect(service.get).toHaveBeenCalledWith(user, 'd1', '2026-08-04');

    await ctrl.close('d1', { businessDate: '2026-08-04', note: 'ok' }, user, '13701');
    expect(service.close).toHaveBeenCalledWith(user, 'd1', '2026-08-04', 'ok', null);
  });

  it('sends a null note when none was typed', async () => {
    await ctrl.close('d1', { businessDate: '2026-08-04' }, user, '13701');
    expect(service.close).toHaveBeenCalledWith(user, 'd1', '2026-08-04', null, null);
  });

  // 1.29.1 (build 16601) is the first app with the closing screen. The website always has it.
  it.each([
    ['the website', undefined],
    ['the first build with the closing screen', '16601'],
    ['a later build', '17001'],
    ['a version nobody can read', 'latest'],
    ['an empty version', ''],
  ])('refuses a close with no cash figure from %s', (_who, version) => {
    expect(() => ctrl.close('d1', { businessDate: '2026-08-04' }, user, version)).toThrow(BadRequestException);
    expect(service.close).not.toHaveBeenCalled();
  });

  it('still takes one from a build made before that screen, so no depot is locked out of closing', async () => {
    await ctrl.close('d1', { businessDate: '2026-08-04' }, user, '16501');
    expect(service.close).toHaveBeenCalledTimes(1);
  });

  // The closing screen's close carries what was typed; an older app build's carries nothing.
  it('hands the closing inputs to the service as they were typed', async () => {
    const inputs = { depositedCashIdr: 322_000, stock: [{ item: 'GALON_KOSONG' as const, counted: 23 }] };
    await ctrl.close('d1', { businessDate: '2026-12-27', note: 'kasbon', closing: inputs }, user);
    expect(service.close).toHaveBeenCalledWith(user, 'd1', '2026-12-27', 'kasbon', inputs);
  });

  it('reads the closing report with the caller, so the depot check runs in the service', async () => {
    await expect(ctrl.report('d1', { businessDate: '2026-12-27' }, user)).resolves.toBe(view);
    expect(closing.view).toHaveBeenCalledWith(user, 'd1', '2026-12-27');
  });

  // Reopening carries the ACTOR, not the caller object: the row records who did it.
  it('reopens with the actor id', async () => {
    await ctrl.reopen('d1', { businessDate: '2026-08-04' }, { sub: 'hq-1', role: 'HEAD_OFFICE' } as never);
    expect(service.reopen).toHaveBeenCalledWith('d1', '2026-08-04', 'hq-1');
  });
});

// The body the closing screen posts. Whole rupiah, never negative, one row per stock item.
describe('CloseDayDto: the closing inputs', () => {
  const errorsOf = async (body: unknown): Promise<number> =>
    (await validate(plainToInstance(CloseDayDto, body), { whitelist: true, forbidNonWhitelisted: true })).length;
  const day = { businessDate: '2026-12-27' };
  const ok = { depositedCashIdr: 322_000, stock: [{ item: 'GALON_KOSONG', counted: 23, received: 0 }] };

  it('accepts a close with no inputs, as an older app build sends it', async () => {
    expect(await errorsOf(day)).toBe(0);
    expect(await errorsOf({ ...day, note: 'ok' })).toBe(0);
  });

  it('accepts the cash handed in and a count per item, any of them left blank', async () => {
    expect(await errorsOf({ ...day, closing: ok })).toBe(0);
    expect(await errorsOf({ ...day, closing: { depositedCashIdr: 0, stock: [] } })).toBe(0);
    expect(await errorsOf({ ...day, closing: { ...ok, stock: [{ item: 'TISU' }, { item: 'SEGEL', counted: 0 }] } })).toBe(0);
  });

  // The figure the screen showed travels with the close; it can be negative, and older clients send none.
  it('accepts the cash to hand in the screen showed, negative too', async () => {
    expect(await errorsOf({ ...day, closing: { ...ok, seenExpectedIdr: 431_000 } })).toBe(0);
    expect(await errorsOf({ ...day, closing: { ...ok, seenExpectedIdr: -54_000 } })).toBe(0);
    expect(await errorsOf({ ...day, closing: { ...ok, seenExpectedIdr: 0 } })).toBe(0);
  });

  it.each([
    ['a seen figure as text', { ...ok, seenExpectedIdr: '431000' }],
    ['a seen figure with cents', { ...ok, seenExpectedIdr: 431_000.5 }],
    ['an absurd seen figure', { ...ok, seenExpectedIdr: -1_000_000_001 }],
    ['no cash figure', { stock: [] }],
    ['a negative amount', { ...ok, depositedCashIdr: -1 }],
    ['an amount with cents', { ...ok, depositedCashIdr: 1000.5 }],
    ['an amount as text', { ...ok, depositedCashIdr: '322000' }],
    ['an absurd amount', { ...ok, depositedCashIdr: 1_000_000_001 }],
    ['no stock list', { depositedCashIdr: 1 }],
    ['an item nobody counts', { ...ok, stock: [{ item: 'BARANG_LAIN', counted: 1 }] }],
    ['the same item twice', { ...ok, stock: [{ item: 'TUTUP', counted: 1 }, { item: 'TUTUP', counted: 2 }] }],
    ['a negative count', { ...ok, stock: [{ item: 'TUTUP', counted: -1 }] }],
    ['a count with a fraction', { ...ok, stock: [{ item: 'TUTUP', received: 1.5 }] }],
    ['more rows than there are items', { ...ok, stock: ['GALON_KOSONG', 'TUTUP', 'SEGEL', 'TISU', 'TISU'].map((item) => ({ item })) }],
    ['a field the form does not have', { ...ok, expectedDepositIdr: 1 }],
    // A list passes a nested check with nothing in it: it would be inputs with no cash figure.
    ['a list where the inputs go', []],
    ['a list of inputs', [ok]],
    ['text where the inputs go', 'tutup'],
  ])('refuses %s', async (_why, closing) => {
    expect(await errorsOf({ ...day, closing })).toBeGreaterThan(0);
  });
});
