import { can } from '@hydromart/access';
import type { AccountNameResolver } from '@hydromart/platform';

/**
 * auth-service's by-ids route takes v4 UUIDs only and refuses the WHOLE batch for one other
 * value, so anything that is not an account id is filtered out before the call.
 */
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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
  if (!resolver || accounts.length === 0) return new Map<string, string>();
  try {
    return await resolver(accounts);
  } catch {
    return new Map<string, string>();
  }
}

/**
 * Names of customers, for a viewer who may see who a customer is. A role barred from customer
 * identity (FINANCE, for one) gets no names at all, so the screen shows words instead; the
 * same two capabilities guard the customer directory and the by-ids lookup in auth-service.
 */
export async function customerNamesFor(
  resolver: AccountNameResolver | undefined,
  viewerRole: string | null | undefined,
  ids: readonly (string | null | undefined)[],
): Promise<Map<string, string>> {
  if (!can('customerDirectory', viewerRole) && !can('customerNameLookup', viewerRole)) {
    return new Map<string, string>();
  }
  return accountNamesOf(resolver, ids);
}
