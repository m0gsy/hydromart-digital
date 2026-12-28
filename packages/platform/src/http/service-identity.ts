import { createHmac, timingSafeEqual } from 'node:crypto';

/** Header a service-to-service call proves itself with. The gateway drops it from every outside request. */
export const INTERNAL_KEY_HEADER = 'x-internal-key';

/**
 * F-010: which service is calling, instead of "somebody who knows the key".
 *
 * One key shared by every service made each of them super admin on all the others, and nothing said
 * who had used it. Now each container holds only its own keys (`scripts/service-keys.mjs` makes them
 * on the server, from INTERNAL_SERVICE_KEY, which stays there):
 *
 *   SERVICE_KEY_IN    proves a call was made to THIS service. It can check any caller's signature and
 *                     sign for no other service.
 *   SERVICE_KEYS_OUT  one key per service this one calls (`infra/service-calls.json`), good for that
 *                     caller and that service only.
 *
 * A call carries `v1.<caller>.<expires>.<signature>`. What is signed names the caller, the service
 * called, the method and the path, so a header that leaks opens that one door for five minutes. The
 * body is not signed: the calls never leave the server's own network.
 *
 * Without these variables (a laptop, a unit test) the shared key works as it always did.
 */
const VERSION = 'v1';
const LIFETIME_S = 5 * 60;
/** A caller's clock may run ahead by this much. */
const SKEW_S = 60;
/** The caller's name when all it had was the shared key. */
export const UNNAMED_SERVICE = 'shared-key';

type ReadEnv = (name: string) => string | undefined;

const hmac = (key: string, text: string): string =>
  createHmac('sha256', key).update(text).digest('hex');

/** Length-checked then timing-safe, so neither a key's value nor its length leaks via timing. */
export function safeEqualSecret(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export interface ServiceCall {
  caller: string;
  callee: string;
  method: string;
  /** The path as it is on the wire, without the query. */
  path: string;
}

const signature = (key: string, call: ServiceCall, expires: string): string =>
  hmac(
    key,
    [VERSION, call.caller, call.callee, expires, call.method.toUpperCase(), call.path].join('\n'),
  );

/** The header value for one call. `key` is the caller's key for that service. */
export function signServiceCall(key: string, call: ServiceCall, nowMs: number = Date.now()): string {
  const expires = String(Math.floor(nowMs / 1000) + LIFETIME_S);
  return [VERSION, call.caller, expires, signature(key, call, expires)].join('.');
}

/** What the guards need of a request: express's, or a test's. */
export interface InternalRequest {
  method?: string;
  url?: string;
  originalUrl?: string;
  headers?: Record<string, unknown>;
}

/**
 * The service behind a request, or null when it proves none.
 *
 * INTERNAL_SERVICE_KEY(_PREVIOUS) is still accepted as it is. In production each container has its own
 * value there, which no other service knows: it is how a script inside a container calls the service
 * it is in.
 */
export function serviceCaller(req: InternalRequest, read: ReadEnv): string | null {
  const provided = req.headers?.[INTERNAL_KEY_HEADER];
  if (typeof provided !== 'string' || provided.length === 0) return null;
  if (!provided.startsWith(`${VERSION}.`)) {
    const shared = [read('INTERNAL_SERVICE_KEY'), read('INTERNAL_SERVICE_KEY_PREVIOUS')];
    return shared.some((key) => !!key && safeEqualSecret(provided, key)) ? UNNAMED_SERVICE : null;
  }

  const [, caller = '', expires = '', given = '', ...rest] = provided.split('.');
  const callee = read('SERVICE_NAME');
  if (!callee || rest.length > 0 || !/^[a-z-]{1,40}$/.test(caller) || !/^\d{1,12}$/.test(expires)) {
    return null;
  }
  const left = Number(expires) - Date.now() / 1000;
  if (left <= 0 || left > LIFETIME_S + SKEW_S) return null;
  const call = {
    caller,
    callee,
    method: req.method ?? '',
    path: (req.originalUrl ?? req.url ?? '').split('?')[0]!,
  };
  // Its own key, the one from before a rotation, or (a service that has not been given a key file yet,
  // while its callers have) the same key worked out from the shared one.
  const shared = read('INTERNAL_SERVICE_KEY');
  const own = [
    read('SERVICE_KEY_IN') || (shared && hmac(shared, `inbound:${callee}`)),
    read('SERVICE_KEY_IN_PREVIOUS'),
  ];
  return own.some((key) => !!key && safeEqualSecret(given, signature(hmac(key, caller), call, expires)))
    ? caller
    : null;
}

/**
 * Sign every call this process makes to another service.
 *
 * Every adapter already sends the header through `fetch`, so this is done there, once: an adapter
 * written tomorrow is signed too, and none of them has to know which service it is talking to. A
 * request without the header, or to a host there is no key for, goes out as it was.
 */
export function signInternalCalls(env: NodeJS.ProcessEnv = process.env): void {
  const caller = env.SERVICE_NAME;
  const keys = new Map(
    (env.SERVICE_KEYS_OUT ?? '')
      .split(',')
      .filter(Boolean)
      .map((pair) => pair.split('=') as [string, string]),
  );
  if (!caller || keys.size === 0) return;

  const send = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has(INTERNAL_KEY_HEADER)) return send(input, init);
    const url = new URL(input instanceof Request ? input.url : input);
    const key = keys.get(url.hostname);
    if (!key) return send(input, init);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    headers.set(
      INTERNAL_KEY_HEADER,
      signServiceCall(key, { caller, callee: url.hostname, method, path: url.pathname }),
    );
    return send(input, { ...init, headers });
  };
}

// On import and not from each main.ts: the first call of a service is made while it starts (the RBAC
// overrides), and a service that forgot this line would be refused by all the others.
signInternalCalls();
