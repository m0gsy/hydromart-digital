import { PromoConfigService } from '../../src/config/promo-config.service';
import { AppGallonBuyersHttpAdapter } from '../../src/infrastructure/http/app-gallon-buyers.http.adapter';

const KEY = 'internal-key-01';
const config = (over: Partial<Record<string, unknown>> = {}): PromoConfigService =>
  ({ orderServiceUrl: 'http://order:3004', internalServiceKey: KEY, ...over }) as unknown as PromoConfigService;
const query = {
  since: new Date('2026-12-04T17:00:00.000Z'),
  until: new Date('2026-12-10T00:00:00.000Z'),
  depotId: 'd-1' as string | null,
  minGallons: 5,
};
const ok = (body: unknown): Response =>
  ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
const fetchMock = jest.fn();

beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});

describe('AppGallonBuyersHttpAdapter', () => {
  it('calls the internal route with the window, depot, threshold and the internal key', async () => {
    fetchMock.mockResolvedValue(ok({ customerIds: ['c1', 'c2'], truncated: false }));
    const out = await new AppGallonBuyersHttpAdapter(config()).find(query);
    expect(out).toEqual({ customerIds: ['c1', 'c2'], truncated: false });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'http://order:3004/api/v1/orders/internal/app-gallon-buyers?since=2026-12-04T17%3A00%3A00.000Z&until=2026-12-10T00%3A00%3A00.000Z&minGallons=5&depotId=d-1',
    );
    expect(init.method).toBe('GET');
    expect(init.headers).toEqual({ 'x-internal-key': KEY });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('leaves depotId off for a network-wide voucher', async () => {
    fetchMock.mockResolvedValue(ok({ customerIds: [], truncated: false }));
    await new AppGallonBuyersHttpAdapter(config()).find({ ...query, depotId: null });
    expect(String(fetchMock.mock.calls[0]![0])).not.toContain('depotId');
  });

  it('throws, without calling out, when the key or the url is missing', async () => {
    await expect(new AppGallonBuyersHttpAdapter(config({ internalServiceKey: '' })).find(query)).rejects.toThrow(
      /not configured/,
    );
    await expect(new AppGallonBuyersHttpAdapter(config({ orderServiceUrl: '' })).find(query)).rejects.toThrow(
      /not configured/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws on a non-2xx answer so the sweep shows FAILED', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 503, json: async () => ({}) } as unknown as Response);
    await expect(new AppGallonBuyersHttpAdapter(config()).find(query)).rejects.toThrow('order-service responded 503');
  });

  it('throws on a timeout or network failure instead of answering empty', async () => {
    fetchMock.mockRejectedValue(new DOMException('The operation timed out', 'TimeoutError'));
    await expect(new AppGallonBuyersHttpAdapter(config()).find(query)).rejects.toThrow(/timed out/);
  });

  it('throws on a malformed answer instead of granting from it', async () => {
    fetchMock.mockResolvedValue(ok({ customerIds: ['c1', 7], truncated: false }));
    await expect(new AppGallonBuyersHttpAdapter(config()).find(query)).rejects.toThrow(/malformed/);
    fetchMock.mockResolvedValue(ok({}));
    await expect(new AppGallonBuyersHttpAdapter(config()).find(query)).rejects.toThrow(/malformed/);
    fetchMock.mockResolvedValue(ok({ customerIds: ['c1'] }));
    await expect(new AppGallonBuyersHttpAdapter(config()).find(query)).rejects.toThrow(/malformed/);
    fetchMock.mockResolvedValue(ok({ customerIds: 'c1', truncated: false }));
    await expect(new AppGallonBuyersHttpAdapter(config()).find(query)).rejects.toThrow(/malformed/);
    fetchMock.mockResolvedValue(ok({ customerIds: ['c1'], truncated: 'no' }));
    await expect(new AppGallonBuyersHttpAdapter(config()).find(query)).rejects.toThrow(/malformed/);
  });

  it('passes truncated: true through so the service can fail the sweep', async () => {
    fetchMock.mockResolvedValue(ok({ customerIds: ['c1'], truncated: true }));
    expect(await new AppGallonBuyersHttpAdapter(config()).find(query)).toEqual({
      customerIds: ['c1'],
      truncated: true,
    });
  });
});
