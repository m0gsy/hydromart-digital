import { HTTP_LOG_OPTIONS, redactUrl } from './request-log';

describe('redactUrl (audit F-032)', () => {
  it.each([
    ['/customers?phone=081234567890&page=2', '/customers?phone=[redacted]&page=2'],
    ['/customers?page=2&q=Siti%20Aminah', '/customers?page=2&q=[redacted]'],
    ['/x?EMAIL=a@b.co#top', '/x?EMAIL=[redacted]#top'],
    ['/customers/+6281234567890/orders', '/customers/[phone]/orders'],
    ['/x?to=%2B6281234567890', '/x?to=[phone]'],
  ])('%s', (url, clean) => {
    expect(redactUrl(url)).toBe(clean);
  });

  it('leaves ids, dates and amounts readable', () => {
    const url = '/orders/6f1c0812-3456-4789-8abc-081234567890?from=2026-12-28&total=125000';
    expect(redactUrl(url)).toBe(url);
  });
});

describe('HTTP_LOG_OPTIONS', () => {
  it('cleans the address, the parsed query and the params pino logs beside each other', () => {
    const logged = HTTP_LOG_OPTIONS.serializers.req({
      url: '/customers?phone=081234567890',
      query: { phone: '081234567890', page: 2, to: '081234567890' },
      params: { id: '081234567890' },
    });
    expect(JSON.stringify(logged)).not.toContain('081234567890');
    expect(logged.query).toMatchObject({ page: 2 });
  });

  it('adds nothing to a request that has none of them', () => {
    expect(HTTP_LOG_OPTIONS.serializers.req({ url: undefined, query: null })).toEqual({
      url: undefined,
      query: null,
    });
  });
});
