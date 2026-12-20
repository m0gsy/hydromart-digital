/**
 * Account ids -> names, as auth-service records them (`AccountNameResolver` from the platform).
 * Fails soft by contract: an unreachable auth-service costs the names, never the list that
 * asked, and an id with no name is simply absent from the map.
 */
export const ACCOUNT_NAMES = Symbol('AccountNames');
