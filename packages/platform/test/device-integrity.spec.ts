import { createHash } from 'node:crypto';

import { httpDeviceIntegrity } from '../src/nest/device-integrity';

const cfg = { crmServiceUrl: 'http://crm:3012/', internalKey: 'k' };
const boundTo = ['in', '2026-12-28T01:00:00.000Z', -6.2, 106.8, 'data:x'];

describe('httpDeviceIntegrity (F-005)', () => {
  const fetchMock = jest.fn();
  const realFetch = global.fetch;
  beforeAll(() => {
    global.fetch = fetchMock as never;
  });
  afterAll(() => {
    global.fetch = realFetch;
  });
  beforeEach(() => fetchMock.mockReset());

  it('asks crm-service about the token and the hash of what it has to be bound to', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ verdict: 'MEETS_DEVICE_INTEGRITY' }) });
    await expect(httpDeviceIntegrity(cfg)({ token: 't', boundTo })).resolves.toBe('MEETS_DEVICE_INTEGRITY');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://crm:3012/api/v1/device-integrity/internal/verdict');
    expect(init.headers['x-internal-key']).toBe('k');
    expect(JSON.parse(init.body)).toEqual({
      token: 't',
      requestHash: createHash('sha256')
        .update('in|2026-12-28T01:00:00.000Z|-6.2|106.8|data:x')
        .digest('hex'),
    });
  });

  it('records what the phone said when it could not get a token, without asking anybody', async () => {
    await expect(httpDeviceIntegrity(cfg)({ token: 'error:-1', boundTo })).resolves.toBe('error:-1');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['is not configured', () => undefined, {}],
    ['refuses', () => fetchMock.mockResolvedValue({ ok: false, status: 500 }), cfg],
    ['is down', () => fetchMock.mockRejectedValue(new Error('ECONNREFUSED')), cfg],
  ])('says NOT_VERIFIED when crm-service %s, and never throws', async (_what, arrange, config) => {
    arrange();
    await expect(httpDeviceIntegrity(config)({ token: 't', boundTo })).resolves.toBe('NOT_VERIFIED');
  });
});
