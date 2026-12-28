export interface PreRegisterResult {
  customerId: string;
  /**
   * created = a new PENDING identity the customer will claim with their first OTP;
   * pending = one already awaiting that OTP; active = the phone already belongs to a
   * verified account, left untouched.
   */
  status: 'created' | 'pending' | 'active';
}

/** The account-side identity of one customer. Both fields may be blank on a PENDING account. */
export interface CustomerIdentity {
  fullName: string | null;
  phone: string | null;
}

/**
 * Identity provisioning and lookup against auth-service, which owns the account row.
 *
 * `preRegisterCustomer` fails HARD: it is the caller's own write, so a row whose identity
 * can't be created must be reported, not silently dropped. `getCustomerNames` is the
 * opposite — a read that decorates a directory listing, so it fails SOFT and the caller
 * falls back to whatever name it already had.
 */
export interface IdentityPort {
  preRegisterCustomer(phone: string, fullName?: string): Promise<PreRegisterResult>;

  /** Account name/phone by customer id. Ids with no account are simply absent from the map. */
  getCustomerNames(ids: string[]): Promise<Map<string, CustomerIdentity>>;

  /**
   * The same lookup, failing HARD: any batch that does not answer throws. For a campaign
   * audience, where a silently missing batch is customers silently not messaged.
   */
  getAccountOwners(ids: string[]): Promise<Map<string, CustomerIdentity>>;

  /**
   * F-019: which of these customers limit what we do with their data. Fails HARD: they are kept off
   * the lists made to approach people, and "could not ask" must not read as "nobody asked".
   */
  restrictedAmong(ids: string[]): Promise<Set<string>>;

  /**
   * The customer account behind a mobile number, or null. Read-only: it never creates one. Fails
   * HARD: "auth-service did not answer" must not read as "not a customer" (B2B prospect intake).
   * A staff phone is a customer row too, so it answers non-null as well.
   */
  customerIdByPhone(phone: string): Promise<string | null>;
}
