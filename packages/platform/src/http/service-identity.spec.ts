import {
  INTERNAL_KEY_HEADER,
  UNNAMED_SERVICE,
  serviceCaller,
  signInternalCalls,
  signServiceCall,
} from './service-identity';

/** The generator the deploy runs: what it makes is what this has to accept. */
const { serviceKeys } = jest.requireActual<{
  serviceKeys: (
    calls: Record<string, string[]>,
    master: string,
    previous?: string,
  ) => Record<string, Record<string, string>>;
}>('../../../../scripts/service-keys.cjs');

const CALLS = { order: ['payment', 'customer'], customer: ['payment'], payment: [] };
const keys = serviceKeys(CALLS, 'a-master-key-that-stays-on-the-server');
const PATH = '/api/v1/payments/internal/for-order';

/** What a service reads from its own environment, and nothing else. */
const inside = (service: string, from = keys) => (name: string) =>
  name === 'SERVICE_NAME' ? service : from[service]?.[name];
const keyFor = (caller: string, callee: string) =>
  new Map(keys[caller]!.SERVICE_KEYS_OUT!.split(',').map((p) => p.split('=') as [string, string])).get(callee)!;
const call = { caller: 'order', callee: 'payment', method: 'POST', path: PATH };
const request = (value: unknown, over = {}) => ({
  method: 'POST',
  originalUrl: `${PATH}?orderId=1`,
  headers: { [INTERNAL_KEY_HEADER]: value },
  ...over,
});

describe('serviceCaller', () => {
  it('names the service that made the call', () => {
    const header = signServiceCall(keyFor('order', 'payment'), call);
    expect(serviceCaller(request(header), inside('payment'))).toBe('order');
  });

  // The finding: one service's key opened every other service.
  it('refuses a token at any service it was not made for', () => {
    const header = signServiceCall(keyFor('order', 'payment'), call);
    expect(serviceCaller(request(header), inside('customer'))).toBeNull();
  });

  it('refuses a service that signs with another name, or with its own key for a third service', () => {
    const asOrder = signServiceCall(keyFor('customer', 'payment'), call);
    expect(serviceCaller(request(asOrder), inside('payment'))).toBeNull();
    const elsewhere = signServiceCall(keyFor('order', 'customer'), call);
    expect(serviceCaller(request(elsewhere), inside('payment'))).toBeNull();
  });

  it('holds for one method and one path', () => {
    const header = signServiceCall(keyFor('order', 'payment'), call);
    expect(serviceCaller(request(header, { method: 'DELETE' }), inside('payment'))).toBeNull();
    expect(
      serviceCaller(request(header, { originalUrl: '/api/v1/payments/1/refund' }), inside('payment')),
    ).toBeNull();
  });

  it('is over after five minutes, and cannot be made to last longer', () => {
    const key = keyFor('order', 'payment');
    const old = signServiceCall(key, call, Date.now() - 301_000);
    expect(serviceCaller(request(old), inside('payment'))).toBeNull();
    const tomorrow = signServiceCall(key, call, Date.now() + 86_400_000);
    expect(serviceCaller(request(tomorrow), inside('payment'))).toBeNull();
  });

  it.each([
    ['nothing', undefined],
    ['an empty header', ''],
    ['a repeated header', ['a', 'b']],
    ['half a token', 'v1.order'],
    ['a token with something after it', `${signServiceCall(keyFor('order', 'payment'), call)}.x`],
    ['a name that is not one', 'v1.Order Service.1798444800.aa'],
    ['a time that is not one', 'v1.order.soon.aa'],
  ])('refuses %s', (_what, value) => {
    expect(serviceCaller(request(value), inside('payment'))).toBeNull();
  });

  it('refuses every token while this service has no key of its own', () => {
    const header = signServiceCall(keyFor('order', 'payment'), call);
    expect(serviceCaller(request(header), () => undefined)).toBeNull();
    expect(serviceCaller(request(header), (n) => (n === 'SERVICE_NAME' ? 'payment' : ''))).toBeNull();
  });

  it('knows a caller by the key from before a rotation as well', () => {
    const next = serviceKeys(CALLS, 'the-next-master-key', 'a-master-key-that-stays-on-the-server');
    const header = signServiceCall(keyFor('order', 'payment'), call);
    expect(serviceCaller(request(header), inside('payment', next))).toBe('order');
    const without = serviceKeys(CALLS, 'the-next-master-key');
    expect(serviceCaller(request(header), inside('payment', without))).toBeNull();
  });

  it('knows it while only the callers have been given their keys', () => {
    const header = signServiceCall(keyFor('order', 'payment'), call);
    const before = (n: string) =>
      ({ SERVICE_NAME: 'payment', INTERNAL_SERVICE_KEY: 'a-master-key-that-stays-on-the-server' })[n];
    expect(serviceCaller(request(header), before)).toBe('order');
  });

  it('takes the shared key where there is one, and a container’s own only inside it', () => {
    const shared = (n: string) => ({ INTERNAL_SERVICE_KEY: 'now', INTERNAL_SERVICE_KEY_PREVIOUS: 'before' })[n];
    expect(serviceCaller(request('now'), shared)).toBe(UNNAMED_SERVICE);
    expect(serviceCaller(request('before'), shared)).toBe(UNNAMED_SERVICE);
    expect(serviceCaller(request('later'), shared)).toBeNull();

    const own = keys.order!.INTERNAL_SERVICE_KEY!;
    expect(serviceCaller(request(own), inside('order'))).toBe(UNNAMED_SERVICE);
    expect(serviceCaller(request(own), inside('payment'))).toBeNull();
  });
});

describe('signInternalCalls', () => {
  const real = globalThis.fetch;
  const sent = jest.fn();
  const header = (n = 0) => new Headers(sent.mock.calls[n][1]?.headers).get(INTERNAL_KEY_HEADER);
  beforeEach(() => {
    sent.mockReset().mockResolvedValue(new Response());
    globalThis.fetch = sent;
    signInternalCalls({ SERVICE_NAME: 'order', ...keys.order } as never);
  });
  afterEach(() => {
    globalThis.fetch = real;
  });

  it('puts a token of its own on a call to a service, which that service accepts', async () => {
    const init = { method: 'POST', headers: { 'x-internal-key': 'own', 'content-type': 'application/json' }, body: '{}' };
    // Plain http is what services speak to each other inside the compose network.
    // nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request
    await fetch(`http://payment:3005${PATH}?orderId=1`, init);
    expect(serviceCaller(request(header()), inside('payment'))).toBe('order');
    expect(sent.mock.calls[0][1]).toMatchObject({ method: 'POST', body: '{}' });
    expect(new Headers(sent.mock.calls[0][1].headers).get('content-type')).toBe('application/json');
    expect(init.headers['x-internal-key']).toBe('own'); // the adapter's own object is left alone
  });

  it('signs a URL and a Request the same way', async () => {
    await fetch(new URL(`http://payment:3005${PATH}`), { headers: { 'x-internal-key': 'own' } });
    expect(serviceCaller(request(header(), { method: 'GET' }), inside('payment'))).toBe('order');
    await fetch(new Request(`http://payment:3005${PATH}`, { method: 'POST', headers: { 'x-internal-key': 'own' } }));
    expect(serviceCaller(request(header(1)), inside('payment'))).toBe('order');
  });

  it('leaves every other request as it was', async () => {
    await fetch('https://oauth2.googleapis.com/token', { method: 'POST' });
    expect(sent.mock.calls[0]).toEqual(['https://oauth2.googleapis.com/token', { method: 'POST' }]);
    await fetch('http://localhost:3004/api/v1/x', { headers: { 'x-internal-key': 'own' } });
    expect(header(1)).toBe('own');
  });

  it('does nothing without keys', () => {
    globalThis.fetch = sent;
    signInternalCalls({});
    signInternalCalls({ SERVICE_NAME: 'order' });
    expect(globalThis.fetch).toBe(sent);
  });

  it('answers an address nobody can call the way fetch does, as a rejected promise', async () => {
    await expect(fetch('/relative', { headers: { 'x-internal-key': 'own' } })).rejects.toThrow();
  });
});
