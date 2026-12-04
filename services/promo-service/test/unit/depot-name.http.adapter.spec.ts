import { DepotNameHttpAdapter } from '../../src/infrastructure/http/depot-name.http.adapter';

describe('DepotNameHttpAdapter', () => {
  const cfg = { depotServiceUrl: 'http://depot:3002', internalServiceKey: 'k'.repeat(16) };
  const make = (c: Record<string, string> = cfg) => new DepotNameHttpAdapter(c as never);
  let fetchMock: jest.SpyInstance;
  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch');
  });
  afterEach(() => fetchMock.mockRestore());
  const reply = (body: unknown, ok = true, status = 200) =>
    fetchMock.mockResolvedValue({ ok, status, json: async () => body } as Response);

  it('returns the name, calling the internal route with the key', async () => {
    reply({ active: true, name: 'Jatiwaringin' });
    expect(await make().nameOf('d/1')).toBe('Jatiwaringin');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://depot:3002/api/v1/depots/internal/d%2F1/active');
    expect((init as RequestInit).headers).toEqual({
      accept: 'application/json',
      'x-internal-key': 'k'.repeat(16),
    });
  });

  it.each([
    ['404', () => reply({}, false, 404)],
    ['500', () => reply({}, false, 500)],
    ['no name', () => reply({ active: true })],
    ['empty name', () => reply({ name: '' })],
    ['null body', () => reply(null)],
    ['abort', () => fetchMock.mockRejectedValue(new DOMException('t', 'TimeoutError'))],
    ['network error', () => fetchMock.mockRejectedValue(new Error('ECONNREFUSED'))],
  ])('returns null on %s', async (_n, arrange) => {
    arrange();
    expect(await make().nameOf('d1')).toBeNull();
  });

  it('returns null without calling when the url or key is missing', async () => {
    expect(await make({ depotServiceUrl: '', internalServiceKey: 'k' }).nameOf('d1')).toBeNull();
    expect(await make({ depotServiceUrl: 'http://d', internalServiceKey: '' }).nameOf('d1')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
