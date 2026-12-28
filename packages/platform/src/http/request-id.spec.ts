import type { IncomingMessage } from 'http';

import { REQUEST_ID_HEADER, requestId } from './request-id';

const from = (remoteAddress: string, sent?: string): IncomingMessage =>
  ({
    headers: sent === undefined ? {} : { [REQUEST_ID_HEADER]: sent },
    socket: { remoteAddress },
  }) as unknown as IncomingMessage;

describe('requestId', () => {
  it('keeps the id the gateway sent over the private network', () => {
    expect(requestId(from('172.18.0.5', 'abcdef12-3456'))).toBe('abcdef12-3456');
  });

  it('mints its own for a public caller, a malformed value, or none at all', () => {
    for (const req of [
      from('203.0.113.9', 'abcdef12-3456'),
      from('172.18.0.5', 'x\ninjected log line'),
      from('172.18.0.5'),
      {} as IncomingMessage,
    ]) {
      expect(requestId(req)).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it('answers the same id every time it is asked, and leaves it on the request', () => {
    const req = from('203.0.113.9');
    const id = requestId(req);
    expect(requestId(req)).toBe(id);
    expect(req.headers[REQUEST_ID_HEADER]).toBe(id);
  });
});
