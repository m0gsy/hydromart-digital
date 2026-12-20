import type { AccountNameResolver } from '@hydromart/platform';

/**
 * auth-service's by-ids route takes v4 UUIDs only and refuses the WHOLE batch for one other
 * value, and several columns here also hold system words or free text ('order-service').
 */
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A stored reference as a person can read it: itself, unless it is a bare id (then null). */
export function readableRef(ref: string): string | null {
  return UUID.test(ref) ? null : ref;
}

/**
 * Names for the account ids among `ids`. An empty map when no resolver is wired, nothing is an
 * account id, or auth-service is silent: a name only decorates a payload the caller can already
 * render, so its absence is never an error.
 */
export async function accountNamesOf(
  resolver: AccountNameResolver | undefined,
  ids: readonly (string | null | undefined)[],
): Promise<Map<string, string>> {
  const accounts = ids.filter((id): id is string => typeof id === 'string' && ACCOUNT_ID.test(id));
  return (await resolver?.(accounts)) ?? new Map<string, string>();
}
