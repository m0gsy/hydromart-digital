import { randomUUID } from 'crypto';
import type { IncomingMessage } from 'http';

import { isTrustedProxyPeer } from './request-context';

/** One id per request, minted by the gateway and carried to the service behind it. */
export const REQUEST_ID_HEADER = 'x-request-id';

const WELL_FORMED = /^[A-Za-z0-9-]{8,64}$/;

const known = new WeakMap<IncomingMessage, string>();

/**
 * The id this request is known by in the log, the alert, Sentry, the audit trail and, on a 500, on
 * the customer's screen (audit F-030). Without it "gagal bayar" could only be matched to a log line
 * by guessing from the clock.
 *
 * The gateway throws away whatever a client sent and writes its own, so a value that arrives from a
 * private peer is ours. Anything else gets a fresh one: a caller must not choose what our log says.
 * Written back on the request, and remembered, so every later reader sees the same id.
 */
export function requestId(req: IncomingMessage): string {
  const existing = known.get(req);
  if (existing) return existing;
  const headers = (req.headers ??= {});
  const sent = headers[REQUEST_ID_HEADER];
  if (
    typeof sent === 'string' &&
    WELL_FORMED.test(sent) &&
    isTrustedProxyPeer(req.socket?.remoteAddress)
  ) {
    known.set(req, sent);
    return sent;
  }
  const minted = randomUUID();
  headers[REQUEST_ID_HEADER] = minted;
  known.set(req, minted);
  return minted;
}
