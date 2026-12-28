import { ServiceUnavailableException } from '@nestjs/common';

import { ANONYMOUS_CUSTOMER_ID, httpRestrictedCustomers } from './restricted-customers';

describe('httpRestrictedCustomers', () => {
  const cfg = { authServiceUrl: 'http://auth:3001/', internalKey: 'k' };
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('asks auth-service 200 ids at a time, once per id', async () => {
    const sent: string[][] = [];
    global.fetch = jest.fn(async (url, init) => {
      expect(String(url)).toBe('http://auth:3001/api/v1/auth/internal/consents/restricted');
      expect(init).toMatchObject({ method: 'POST', headers: { 'x-internal-key': 'k' } });
      const { ids } = JSON.parse(String((init as RequestInit).body)) as { ids: string[] };
      sent.push(ids);
      return new Response(JSON.stringify({ ids: ids.filter((id) => id.endsWith('7')) }));
    }) as typeof fetch;
    const ids = Array.from({ length: 208 }, (_, i) => `c${i}`);

    const out = await httpRestrictedCustomers(cfg)([...ids, 'c7']);

    expect(sent.map((s) => s.length)).toEqual([200, 8]);
    expect(out.has('c7') && out.has('c207')).toBe(true);
    expect(out.has('c8')).toBe(false);
  });

  it('asks nothing for an empty list', async () => {
    global.fetch = jest.fn() as typeof fetch;
    expect((await httpRestrictedCustomers({})([])).size).toBe(0);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  // A counter sale without a number: auth-service takes only account ids and refuses the whole batch.
  it('leaves the id of a walk-in without a number out of the question', async () => {
    global.fetch = jest.fn(async () => new Response(JSON.stringify({ ids: [] }))) as typeof fetch;
    await httpRestrictedCustomers(cfg)([ANONYMOUS_CUSTOMER_ID]);
    expect(global.fetch).not.toHaveBeenCalled();
    await httpRestrictedCustomers(cfg)(['c1', ANONYMOUS_CUSTOMER_ID]);
    expect(global.fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ body: JSON.stringify({ ids: ['c1'] }) }),
    );
  });

  // "Could not ask" must never read as "nobody asked for a restriction".
  it('fails when it cannot ask', async () => {
    const ask = () => httpRestrictedCustomers(cfg)(['c1']);
    await expect(httpRestrictedCustomers({})(['c1'])).rejects.toBeInstanceOf(ServiceUnavailableException);
    global.fetch = jest.fn(async () => new Response('', { status: 500 })) as typeof fetch;
    await expect(ask()).rejects.toThrow('answered 500');
    global.fetch = jest.fn(async () => Promise.reject(new Error('refused'))) as typeof fetch;
    await expect(ask()).rejects.toThrow('did not answer');
  });
});
