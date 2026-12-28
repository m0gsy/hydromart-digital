export interface CustomerProfileRecord {
  customerId: string;
  pointBalance: number;
  favoriteDepotId: string | null;
  birthdate: Date | null;
  lastBirthdayRewardYear: number | null;
  createdAt: Date;
  updatedAt: Date;
}

/** A broadcast recipient resolved from a customer's primary address (FR-087). */
export interface DirectoryRecipient {
  customerId: string;
  name: string;
  phone: string;
}

/** Attribute filter for the CRM broadcast audience (FR-087). Empty = all reachable customers. */
export interface SegmentFilter {
  city?: string;
  /** CUS-06: resume after this customerId (the last one of the previous page). */
  after?: string;
  /** CUS-06: page size; capped at DIRECTORY_PAGE_MAX, which is also the default. */
  limit?: number;
}

/**
 * CUS-06: the audience read is a raw query, so the bounds middleware never saw it and it returned
 * the whole network. A page is at most this many rows; a caller that needs more follows `after`.
 */
export const DIRECTORY_PAGE_MAX = 5000;

export interface ProfileRepository {
  findByCustomerId(customerId: string): Promise<CustomerProfileRecord | null>;
  /** Whether a customer profile exists for this id (reseller registration precondition). */
  exists(customerId: string): Promise<boolean>;
  /** Create a default (0 points) profile. */
  create(customerId: string): Promise<CustomerProfileRecord>;
  updateFavoriteDepot(
    customerId: string,
    favoriteDepotId: string | null,
  ): Promise<CustomerProfileRecord>;
  /**
   * Point a customer at this depot ONLY if they have no favourite yet (§I).
   *
   * A first checkout, a counter sale and a depot's import all go through here, and none of them
   * may move a customer a depot already recorded, or the last depot to sell them water (or to
   * type their number into a sheet, F-023) would silently steal them from whoever they belong
   * to. Creates the profile when there is none. Returns whether it wrote.
   */
  claimFavoriteDepotIfUnset(customerId: string, favoriteDepotId: string): Promise<boolean>;
  updateBirthdate(customerId: string, birthdate: Date | null): Promise<CustomerProfileRecord>;
  /**
   * Customer ids whose birthday falls on the given month/day and who have NOT
   * yet been rewarded in `year` (FR-091). Drives the birthday-promo sweep.
   */
  findBirthdayCandidates(month: number, day: number, year: number): Promise<string[]>;
  /** Stamp the last birthday-reward year so a re-run within the same year is a no-op. */
  markBirthdayRewarded(customerId: string, year: number): Promise<void>;
  /**
   * Broadcast recipients matching an attribute segment (FR-087). Joins each profile to its
   * PRIMARY address for a reachable phone + name; customers without a primary address are
   * excluded (nothing to broadcast to).
   */
  findSegment(filter: SegmentFilter): Promise<DirectoryRecipient[]>;
  /** PRM-9: the contact for one customer, without paging the whole directory. */
  findRecipient(customerId: string): Promise<DirectoryRecipient | null>;
}
