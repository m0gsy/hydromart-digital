import { CrmConfigService } from '../../src/config/crm-config.service';
import { SegmentUnavailableError } from '../../src/domain/errors';
import { CustomerDirectoryHttpAdapter } from '../../src/infrastructure/http/customer-directory.http.adapter';
import { ActivitySegmentHttpAdapter } from '../../src/infrastructure/http/activity-segment.http.adapter';
import { NotificationPreferenceHttpAdapter } from '../../src/infrastructure/http/notification-preference.http.adapter';
import { DepotStaffHttpAdapter } from '../../src/infrastructure/http/depot-staff.http.adapter';
import { StaffPrefsHttpAdapter } from '../../src/infrastructure/http/staff-prefs.http.adapter';
import { StaffEmailHttpAdapter } from '../../src/infrastructure/http/staff-email.http.adapter';
import { DepotOverseersHttpAdapter } from '../../src/infrastructure/http/depot-overseers.http.adapter';

// Exercises the REAL HTTP adapter code (URL building, query-string segment, authorization
// header, res.ok branch, fail-CLOSED catch, response parsing) against a mocked global.fetch —
// the unit the e2e's Fake* stand-ins never run. No network, no DB.

function makeConfig(over: Partial<Record<string, unknown>> = {}): CrmConfigService {
  return {
    customerServiceUrl: 'http://customer:3002',
    ...over,
  } as unknown as CrmConfigService;
}

function res(init: { ok?: boolean; status?: number; body?: unknown; throwJson?: boolean }): Response {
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

const AUTH = 'Bearer staff-token';

describe('CustomerDirectoryHttpAdapter', () => {
  it('fails closed when customer-service url is not configured', async () => {
    await expect(
      new CustomerDirectoryHttpAdapter(makeConfig({ customerServiceUrl: '' })).resolveSegment({}, AUTH),
    ).rejects.toBeInstanceOf(SegmentUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed when the caller token is missing', async () => {
    await expect(
      new CustomerDirectoryHttpAdapter(makeConfig()).resolveSegment({}, ''),
    ).rejects.toBeInstanceOf(SegmentUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('resolves the audience (no filter -> no query string) forwarding the bearer token', async () => {
    const recipients = [{ customerId: 'c1', name: 'Ani', phone: '0811' }];
    fetchMock.mockResolvedValue(res({ body: recipients }));
    const out = await new CustomerDirectoryHttpAdapter(makeConfig()).resolveSegment({}, AUTH);
    expect(out).toEqual(recipients);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://customer:3002/api/v1/profile/directory',
      expect.objectContaining({ headers: expect.objectContaining({ authorization: AUTH }) }),
    );
  });

  // CUS-06: the directory is paged (5000 a page). A full page means "maybe more", so the next
  // request resumes after the last customerId; a short page ends it. A server that ignores the
  // cursor (the old one) hands back the same full page - that must stop the loop, not spin it.
  it('follows the cursor until a short page (CUS-06)', async () => {
    const page1 = Array.from({ length: 5000 }, (_, i) => ({ customerId: `c${String(i).padStart(5, '0')}`, name: 'A', phone: '1' }));
    const page2 = [{ customerId: 'c99999', name: 'B', phone: '2' }];
    fetchMock.mockResolvedValueOnce(res({ body: page1 })).mockResolvedValueOnce(res({ body: page2 }));
    const out = await new CustomerDirectoryHttpAdapter(makeConfig()).resolveSegment({ city: 'Depok' }, AUTH);
    expect(out).toHaveLength(5001);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toContain('after=c04999');
    expect(fetchMock.mock.calls[1][0]).toContain('city=Depok');
  });

  // 2026-11-20: a customer whose account owner was not found comes back with no number. The
  // page keeps its length (a short page would end the paging early); the number-less row is
  // dropped here, and the cursor still moves past it.
  it('drops a row with no number without cutting the paging short', async () => {
    const page1 = Array.from({ length: 5000 }, (_, i) => ({
      customerId: `c${String(i).padStart(5, '0')}`,
      name: 'A',
      phone: i === 4999 ? '' : '1',
    }));
    const page2 = [{ customerId: 'c99999', name: 'B', phone: '2' }];
    fetchMock.mockResolvedValueOnce(res({ body: page1 })).mockResolvedValueOnce(res({ body: page2 }));
    const out = await new CustomerDirectoryHttpAdapter(makeConfig()).resolveSegment({}, AUTH);
    expect(out).toHaveLength(5000);
    expect(out.some((r) => r.phone === '')).toBe(false);
    expect(fetchMock.mock.calls[1][0]).toContain('after=c04999');
  });

  it('stops when the server ignores the cursor and repeats the page (CUS-06)', async () => {
    const page = Array.from({ length: 5000 }, (_, i) => ({ customerId: `c${String(i).padStart(5, '0')}`, name: 'A', phone: '1' }));
    fetchMock.mockResolvedValue(res({ body: page }));
    const out = await new CustomerDirectoryHttpAdapter(makeConfig()).resolveSegment({}, AUTH);
    expect(out).toHaveLength(5000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('builds the city segment query string', async () => {
    fetchMock.mockResolvedValue(res({ body: [] }));
    await new CustomerDirectoryHttpAdapter(makeConfig()).resolveSegment(
      { city: 'Jakarta Selatan' },
      AUTH,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      'http://customer:3002/api/v1/profile/directory?city=Jakarta+Selatan',
      expect.anything(),
    );
  });

  it('fails closed on non-2xx (never sends to a silently-empty audience)', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 503 }));
    await expect(
      new CustomerDirectoryHttpAdapter(makeConfig()).resolveSegment({}, AUTH),
    ).rejects.toBeInstanceOf(SegmentUnavailableError);
  });

  it('fails closed when customer-service is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(
      new CustomerDirectoryHttpAdapter(makeConfig()).resolveSegment({}, AUTH),
    ).rejects.toBeInstanceOf(SegmentUnavailableError);
  });
});

/*
 * The service-auth twin. A depot manager holds `depotCampaign`, not the head-office right
 * to page the customer directory, so their token cannot be the one that opens it — the
 * internal key is. Same query, same fail-closed branches, different door.
 */
describe('CustomerDirectoryHttpAdapter as a service', () => {
  it('fails closed when the internal key is not configured', async () => {
    await expect(
      new CustomerDirectoryHttpAdapter(makeConfig({ internalServiceKey: '' })).resolveSegmentAsService({}),
    ).rejects.toBeInstanceOf(SegmentUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads the internal route under the internal key, with the same filter', async () => {
    const recipients = [{ customerId: 'c1', name: 'Ani', phone: '0811' }];
    fetchMock.mockResolvedValue(res({ body: recipients }));
    const out = await new CustomerDirectoryHttpAdapter(
      makeConfig({ internalServiceKey: 'k' }),
    ).resolveSegmentAsService({ city: 'Depok' });
    expect(out).toEqual(recipients);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://customer:3002/api/v1/profile/internal/directory?city=Depok');
    expect((init as { headers: Record<string, string> }).headers['x-internal-key']).toBe('k');
  });
});

/*
 * The activity half of a segment. Every branch here is a fail-CLOSED one on purpose: a
 * campaign whose audience could not be resolved must be refused, because the alternative
 * — carrying on with whatever the directory returned — sends to a WIDER audience than the
 * one the screen sized. `truncated` is the subtle one: the response is a valid 200 with a
 * real list, and taking it at face value under-sends while reporting success.
 */
describe('ActivitySegmentHttpAdapter', () => {
  const activityConfig = (over: Partial<Record<string, unknown>> = {}): CrmConfigService =>
    ({ orderServiceUrl: 'http://order:3003', internalServiceKey: 'k', ...over }) as unknown as CrmConfigService;

  it.each([
    ['order-service url is not configured', { orderServiceUrl: '' }],
    ['the internal key is not configured', { internalServiceKey: '' }],
  ])('fails closed when %s', async (_case, over) => {
    await expect(
      new ActivitySegmentHttpAdapter(activityConfig(over)).customersIn({ lapsedDays: 60 }),
    ).rejects.toBeInstanceOf(SegmentUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends every condition as a query param under the internal key', async () => {
    fetchMock.mockResolvedValue(res({ body: { customerIds: ['c1', 'c2'], truncated: false } }));
    const out = await new ActivitySegmentHttpAdapter(activityConfig()).customersIn({
      lapsedDays: 60,
      depotId: 'depot-1',
    });
    expect(out).toEqual(['c1', 'c2']);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/api/v1/reports/internal/segment-customers?');
    expect(url).toContain('lapsedDays=60');
    expect(url).toContain('depotId=depot-1');
    expect((init as { headers: Record<string, string> }).headers['x-internal-key']).toBe('k');
  });

  it('refuses a truncated segment instead of broadcasting to part of it', async () => {
    fetchMock.mockResolvedValue(res({ body: { customerIds: ['c1'], truncated: true } }));
    await expect(
      new ActivitySegmentHttpAdapter(activityConfig()).customersIn({ minOrders: 1 }),
    ).rejects.toBeInstanceOf(SegmentUnavailableError);
  });

  it.each([
    ['a non-2xx answer', () => fetchMock.mockResolvedValue(res({ ok: false, status: 503 }))],
    ['a network error', () => fetchMock.mockRejectedValue(new Error('ECONNREFUSED'))],
  ])('fails closed on %s', async (_case, arrange) => {
    arrange();
    await expect(
      new ActivitySegmentHttpAdapter(activityConfig()).customersIn({ minOrders: 1 }),
    ).rejects.toBeInstanceOf(SegmentUnavailableError);
  });
});

/**
 * F1: this one FAILS OPEN, which is the opposite of its two neighbours above, so the
 * tests are mostly about that. A segment that fails closed loses a campaign nobody has
 * sent yet; a preference that fails closed silently swallows the order-status push
 * somebody is waiting on. Only an explicit `push: false` may mute.
 */
describe('NotificationPreferenceHttpAdapter', () => {
  const adapter = (over: Partial<Record<string, unknown>> = {}) =>
    new NotificationPreferenceHttpAdapter(
      makeConfig({ internalServiceKey: 'k', ...over }),
    );

  it('returns the stored preference when the read succeeds', async () => {
    fetchMock.mockResolvedValue(res({ body: { customerId: 'c1', push: false } }));
    await expect(adapter().pushAllowed('c1')).resolves.toBe(false);
  });

  it('allows when the customer left push on', async () => {
    fetchMock.mockResolvedValue(res({ body: { customerId: 'c1', push: true } }));
    await expect(adapter().pushAllowed('c1')).resolves.toBe(true);
  });

  /*
   * K5.3. Same row, same request — the language rides along with the push preference
   * rather than opening a second endpoint or keeping a second copy of it here. It fails
   * open the same way, to Indonesian: an unreadable preference must cost a reader their
   * language, never the message.
   */
  it('returns the stored language', async () => {
    fetchMock.mockResolvedValue(res({ body: { customerId: 'c1', locale: 'en' } }));
    await expect(adapter().localeFor('c1')).resolves.toBe('en');
  });

  it.each([
    ['a language crm holds no templates for', { locale: 'jv' }],
    ['a row written before the column existed', { push: true }],
  ])('falls back to Indonesian for %s', async (_case, body) => {
    fetchMock.mockResolvedValue(res({ body }));
    await expect(adapter().localeFor('c1')).resolves.toBe('id');
  });

  it('falls back to Indonesian when customer-service is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(adapter().localeFor('c1')).resolves.toBe('id');
  });

  it('sends the internal key and the customer id, on customer-service', async () => {
    fetchMock.mockResolvedValue(res({ body: { push: true } }));
    await adapter().pushAllowed('c 1');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://customer:3002/api/v1/profile/internal/notifications?customerId=c%201');
    expect((init as RequestInit).headers).toMatchObject({ 'x-internal-key': 'k' });
  });

  it('allows when the URL is not configured', async () => {
    await expect(adapter({ customerServiceUrl: '' }).pushAllowed('c1')).resolves.toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('allows when the internal key is not configured', async () => {
    await expect(adapter({ internalServiceKey: '' }).pushAllowed('c1')).resolves.toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('allows on a non-2xx answer', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 503 }));
    await expect(adapter().pushAllowed('c1')).resolves.toBe(true);
  });

  it('allows when the transport fails', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(adapter().pushAllowed('c1')).resolves.toBe(true);
  });

  it('allows on a body it cannot read — that is an outage, not a decision', async () => {
    fetchMock.mockResolvedValue(res({ throwJson: true }));
    await expect(adapter().pushAllowed('c1')).resolves.toBe(true);
  });

  it('allows on a body with no push field at all', async () => {
    fetchMock.mockResolvedValue(res({ body: {} }));
    await expect(adapter().pushAllowed('c1')).resolves.toBe(true);
  });
});

/**
 * F1b: the same endpoint answers the marketing question. `categories.marketing` is an
 * OPT-OUT — absent means never asked, and this repo treats never asked as sendable. Only
 * an explicit `false` refuses.
 */
describe('NotificationPreferenceHttpAdapter · marketingAllowed', () => {
  const adapter = () => new NotificationPreferenceHttpAdapter(makeConfig({ internalServiceKey: 'k' }));

  it('refuses only on an explicit false', async () => {
    fetchMock.mockResolvedValue(res({ body: { categories: { marketing: false } } }));
    await expect(adapter().marketingAllowed('c1')).resolves.toBe(false);
  });

  it('allows when the customer switched it on', async () => {
    fetchMock.mockResolvedValue(res({ body: { categories: { marketing: true } } }));
    await expect(adapter().marketingAllowed('c1')).resolves.toBe(true);
  });

  it('allows when the customer was never asked — no key', async () => {
    fetchMock.mockResolvedValue(res({ body: { categories: {} } }));
    await expect(adapter().marketingAllowed('c1')).resolves.toBe(true);
  });

  it('allows when the customer was never asked — no preferences at all', async () => {
    fetchMock.mockResolvedValue(res({ body: {} }));
    await expect(adapter().marketingAllowed('c1')).resolves.toBe(true);
  });

  // CRM-2: the marketing read REJECTS on any failure; push and locale still fail open.
  it('rejects when the read fails, is refused, or is not configured', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(adapter().marketingAllowed('c1')).rejects.toThrow(/could not be read/);
    fetchMock.mockResolvedValue(res({ ok: false, status: 500 }));
    await expect(adapter().marketingAllowed('c1')).rejects.toThrow(/could not be read/);
    await expect(
      new NotificationPreferenceHttpAdapter(makeConfig({ internalServiceKey: '' })).marketingAllowed('c1'),
    ).rejects.toThrow(/could not be read/);
    await expect(adapter().pushAllowed('c1')).resolves.toBe(true);
  });

  it('does not confuse the push switch with the marketing one', async () => {
    fetchMock.mockResolvedValue(res({ body: { push: false, categories: { marketing: true } } }));
    await expect(adapter().marketingAllowed('c1')).resolves.toBe(true);
    fetchMock.mockResolvedValue(res({ body: { push: true, categories: { marketing: false } } }));
    await expect(adapter().pushAllowed('c1')).resolves.toBe(true);
  });
});

/*
 * F8. The roster lives in auth-service and stays there — crm growing its own depot-to-staff
 * map would be a second copy that drifts the first time somebody changes depots.
 *
 * FAILS SOFT and says why: the ops feed row is already written by the time this runs, so an
 * outage costs a push and never the alert. What it must not do is fail soft SILENTLY, or a
 * misconfigured URL looks exactly like a depot with nobody rostered.
 */
describe('DepotStaffHttpAdapter', () => {
  const cfg = (over: Record<string, unknown> = {}) =>
    ({
      authServiceUrl: 'http://auth.test',
      internalServiceKey: 'k',
      ...over,
    }) as never;

  it('returns the ids auth-service reports', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ids: ['s-1', 's-2'] }) } as never);
    expect(await new DepotStaffHttpAdapter(cfg()).staffIdsForDepot('d-1')).toEqual(['s-1', 's-2']);
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(String(url)).toContain('/auth/internal/staff/depot/d-1');
    expect((init as RequestInit).headers).toMatchObject({ 'x-internal-key': 'k' });
  });

  it('answers empty, not undefined, when the key is missing', async () => {
    expect(await new DepotStaffHttpAdapter(cfg({ internalServiceKey: '' })).staffIdsForDepot('d-1')).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers empty on a refusal', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403 } as never);
    expect(await new DepotStaffHttpAdapter(cfg()).staffIdsForDepot('d-1')).toEqual([]);
  });

  it('answers empty when auth-service is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('timeout'));
    expect(await new DepotStaffHttpAdapter(cfg()).staffIdsForDepot('d-1')).toEqual([]);
  });

  it('drops anything in the list that is not an id', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ids: ['s-1', 7, null] }) } as never);
    expect(await new DepotStaffHttpAdapter(cfg()).staffIdsForDepot('d-1')).toEqual(['s-1']);
  });
});

describe('DepotStaffHttpAdapter — a body that is not the shape it promised', () => {
  it('answers empty when auth-service returns no list at all', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) } as never);
    const cfg = { authServiceUrl: 'http://auth.test', internalServiceKey: 'k' } as never;
    expect(await new DepotStaffHttpAdapter(cfg).staffIdsForDepot('d-1')).toEqual([]);
  });
});

/*
 * Staff push switches. Unlike the roster above this THROWS when it cannot find out, so the
 * caller can tell "nobody opted out" from "could not ask" - and for an alert, send to everyone.
 */
describe('StaffPrefsHttpAdapter', () => {
  // An opt-in message asks strictly: "could not ask" must not read as "everybody turned it on".
  it('throws, asked strictly, where it would otherwise answer that nobody is off', async () => {
    for (const over of [{ adminServiceUrl: '' }, { internalServiceKey: '' }]) {
      await expect(new StaffPrefsHttpAdapter(cfg(over)).pushDisabled(['s-1'], 'closingDigest', true)).rejects.toThrow(
        'missing',
      );
    }
    expect((await new StaffPrefsHttpAdapter(cfg({ adminServiceUrl: '' })).pushDisabled([], 'closingDigest', true)).size).toBe(0);
    const real = global.fetch;
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({}) })) as never;
    await expect(new StaffPrefsHttpAdapter(cfg()).pushDisabled(['s-1'], 'closingDigest', true)).rejects.toThrow(
      'without the list',
    );
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ disabled: ['s-1'] }) })) as never;
    expect([...(await new StaffPrefsHttpAdapter(cfg()).pushDisabled(['s-1'], 'closingDigest', true))]).toEqual(['s-1']);
    global.fetch = real;
  });

  const cfg = (over: Record<string, unknown> = {}) =>
    ({ adminServiceUrl: 'http://admin.test', internalServiceKey: 'k', ...over }) as never;

  it('asks admin-service which accounts have push off, with the internal key', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ disabled: ['s-2'] }) } as never);
    const off = await new StaffPrefsHttpAdapter(cfg()).pushDisabled(['s-1', 's-2'], 'newOrder');
    expect([...off]).toEqual(['s-2']);
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(String(url)).toBe('http://admin.test/api/v1/notification-prefs/internal/push-disabled');
    expect((init as RequestInit).headers).toMatchObject({ 'x-internal-key': 'k' });
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      accountIds: ['s-1', 's-2'],
      toggle: 'newOrder',
    });
  });

  it('is a no-op (nobody opted out) when it is not configured, or has nobody to ask about', async () => {
    expect((await new StaffPrefsHttpAdapter(cfg({ adminServiceUrl: '' })).pushDisabled(['s-1'], 'newOrder')).size).toBe(0);
    expect((await new StaffPrefsHttpAdapter(cfg({ internalServiceKey: '' })).pushDisabled(['s-1'], 'newOrder')).size).toBe(0);
    expect((await new StaffPrefsHttpAdapter(cfg()).pushDisabled([], 'newOrder')).size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws on a refusal and on an unreachable service, so the caller can fail open', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500 } as never);
    await expect(new StaffPrefsHttpAdapter(cfg()).pushDisabled(['s-1'], 'newOrder')).rejects.toThrow('500');
    fetchMock.mockRejectedValue(new Error('timeout'));
    await expect(new StaffPrefsHttpAdapter(cfg()).pushDisabled(['s-1'], 'newOrder')).rejects.toThrow('timeout');
  });

  it('drops anything in the list that is not an id, and tolerates a body with no list', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ disabled: ['s-1', 7, null] }) } as never);
    expect([...(await new StaffPrefsHttpAdapter(cfg()).pushDisabled(['s-1'], 'newOrder'))]).toEqual(['s-1']);
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) } as never);
    expect((await new StaffPrefsHttpAdapter(cfg()).pushDisabled(['s-1'], 'newOrder')).size).toBe(0);
  });
});

describe('DepotOverseersHttpAdapter', () => {
  const cfg = (over: Record<string, unknown> = {}) =>
    ({ depotServiceUrl: 'http://depot.test', internalServiceKey: 'k', ...over }) as never;

  it('returns the ids depot-service reports, with the internal key', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ids: ['a', 'b'] }) } as never);
    expect(await new DepotOverseersHttpAdapter(cfg()).overseersOfDepot('d-1')).toEqual(['a', 'b']);
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(String(url)).toBe('http://depot.test/api/v1/depots/internal/d-1/overseers');
    expect((init as RequestInit).headers).toMatchObject({ 'x-internal-key': 'k' });
  });

  it('is an empty list, with no request, when it is not configured', async () => {
    expect(await new DepotOverseersHttpAdapter(cfg({ depotServiceUrl: '' })).overseersOfDepot('d-1')).toEqual([]);
    expect(await new DepotOverseersHttpAdapter(cfg({ internalServiceKey: '' })).overseersOfDepot('d-1')).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws on a refusal and on an unreachable service, so the caller can say so', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500 } as never);
    await expect(new DepotOverseersHttpAdapter(cfg()).overseersOfDepot('d-1')).rejects.toThrow('500');
    fetchMock.mockRejectedValue(new Error('timeout'));
    await expect(new DepotOverseersHttpAdapter(cfg()).overseersOfDepot('d-1')).rejects.toThrow('timeout');
  });

  it('drops anything that is not an id and tolerates a body with no list', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ids: ['a', 7, null] }) } as never);
    expect(await new DepotOverseersHttpAdapter(cfg()).overseersOfDepot('d-1')).toEqual(['a']);
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) } as never);
    expect(await new DepotOverseersHttpAdapter(cfg()).overseersOfDepot('d-1')).toEqual([]);
  });
});

/**
 * The email channel. admin-service applies the switches and sends; this only hands it over,
 * and THROWS on a refusal so the caller can log it (the notification is filed either way).
 */
describe('StaffEmailHttpAdapter', () => {
  const cfg = (over: Record<string, unknown> = {}) =>
    ({ adminServiceUrl: 'http://admin.test', internalServiceKey: 'k', ...over }) as never;
  const email = {
    accountIds: ['s-1', 's-2'],
    toggle: 'newFranchiseApp',
    subject: 'Lamaran waralaba baru: calon mitra di Bekasi, Jawa Barat',
    text: 'Lamaran waralaba baru dari calon mitra di Bekasi, Jawa Barat.',
    path: '/hq/applications/detail?id=app-1',
  };

  it('hands the email to admin-service with the internal key, exactly as given', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sent: 2, failed: 0, skipped: 0 }) } as never);
    await new StaffEmailHttpAdapter(cfg()).send(email);
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(String(url)).toBe('http://admin.test/api/v1/notification-prefs/internal/email');
    expect((init as RequestInit).method).toBe('POST');
    expect((init as RequestInit).headers).toMatchObject({ 'x-internal-key': 'k' });
    expect(JSON.parse((init as RequestInit).body as string)).toEqual(email);
  });

  it('is a quiet no-op when admin-service is not configured', async () => {
    await new StaffEmailHttpAdapter(cfg({ adminServiceUrl: '' })).send(email);
    await new StaffEmailHttpAdapter(cfg({ internalServiceKey: '' })).send(email);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws on a refusal and on an unreachable service', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 400 } as never);
    await expect(new StaffEmailHttpAdapter(cfg()).send(email)).rejects.toThrow('400');
    fetchMock.mockRejectedValue(new Error('timeout'));
    await expect(new StaffEmailHttpAdapter(cfg()).send(email)).rejects.toThrow('timeout');
  });
});
