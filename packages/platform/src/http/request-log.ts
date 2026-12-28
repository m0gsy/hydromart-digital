import { requestId } from './request-id';

/** Query parameters that carry a person (what staff type into a customer search) or a key to their order. */
const PERSONAL_KEYS = ['phone', 'email', 'q', 'search', 'name', 'fullName', 'token'];
const PERSONAL_KEY_SET = new Set(PERSONAL_KEYS.map((key) => key.toLowerCase()));
const PERSONAL_PARAM = new RegExp(`([?&](?:${PERSONAL_KEYS.join('|')})=)[^&#]*`, 'gi');
/**
 * The same number in a path segment, or under a parameter nobody listed. `+` may arrive encoded, and
 * people type 0812-3456-7890. Not after a hyphen and not at the start of a UUID: either end of one can
 * be all digits.
 */
const PHONE_IN_URL =
  /(?<![A-Za-z0-9-])(?![0-9a-f]{8}-[0-9a-f]{4}-)(?:(?:\+|%2B)?62|0)(?:[-. +]|%20)?8(?:(?:[-. +]|%20)?\d){7,11}(?![A-Za-z0-9])/gi;
/** The guest's receipt link: whoever has the token has the order (`orders/track/:token`). */
const TRACK_TOKEN = /(\/track\/)[^/?#]+/gi;

/**
 * A request address without the person in it (audit F-032).
 *
 * The till and the staff screens look a customer up by phone in the query string. Every service
 * logged that address whole, and the chat alert repeated it above a stack that WAS redacted. The
 * log, the alert and Sentry all go through here, so there is one list of what is personal in a URL.
 */
export function redactUrl(url: string): string {
  return url
    .replace(PERSONAL_PARAM, '$1[redacted]')
    .replace(TRACK_TOKEN, '$1[token]')
    .replace(PHONE_IN_URL, '[phone]');
}

const redactRecord = (value: unknown): unknown =>
  value && typeof value === 'object'
    ? Object.fromEntries(
        Object.entries(value).map(([key, v]) => [
          key,
          PERSONAL_KEY_SET.has(key.toLowerCase())
            ? '[redacted]'
            : typeof v === 'string'
              ? redactUrl(v)
              : v,
        ]),
      )
    : value;

/** The fields of pino's serialized request that can hold the address. */
interface LoggedRequest {
  url?: unknown;
  query?: unknown;
  params?: unknown;
}

/**
 * The pino-http options every service shares: the request id, an address with no person in it, and
 * which of our own services called (known once its guard has run, so it is on the closing line).
 * Spread into `pinoHttp`. pino logs the parsed query and params beside the address, so all three
 * are cleaned. Its own file, free of guards, so the gateway can deep-import it.
 */
export const HTTP_LOG_OPTIONS = {
  genReqId: requestId,
  customProps: (req: object): object =>
    'internalCaller' in req ? { caller: req.internalCaller } : {},
  serializers: {
    req: (req: LoggedRequest): LoggedRequest => ({
      ...req,
      ...(typeof req.url === 'string' ? { url: redactUrl(req.url) } : {}),
      ...(req.query === undefined ? {} : { query: redactRecord(req.query) }),
      ...(req.params === undefined ? {} : { params: redactRecord(req.params) }),
    }),
  },
};
