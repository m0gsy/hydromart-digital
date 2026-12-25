import type { ServiceArea } from '@hydromart/platform';

import { Holiday, OperatingHours } from '../../domain/opening-hours';

/** The subset of a depot the order-service needs to route + price an order at checkout. */
export interface DepotLocation {
  id: string;
  lat: number;
  lng: number;
  serviceRadiusKm: number;
  /** The fulfilling depot's flat delivery fee (IDR). Overrides the flat config fee. */
  deliveryFee: number;
  /** Minimum order subtotal (IDR) the depot accepts, or null for no minimum. */
  minOrderAmount: number | null;
  /**
   * Drawn polygons. When present they, not `serviceRadiusKm`, decide whether the depot serves
   * a point (see `selectNearestDepot`); null/absent means the radius does.
   */
  serviceArea?: ServiceArea | null;
  // The three below are what the public projection carries beyond routing and pricing.
  // Optional because a depot legitimately has none of them: nobody has filled the
  // opening-hours form in yet. Absent reads as "always open", never as "shut" — see
  // isOpenAt — so a depot that has not configured hours keeps behaving as it always did.
  /** Depot's own name, for the messages a broadcast or a courier reads. */
  name?: string;
  /** Weekly hours incl. the optional midday break. */
  operatingHours?: OperatingHours;
  /** Dated full-day closures. */
  holidays?: Holiday[];
  /**
   * HD-14: the depot is on a quality hold (read fresh with the depot on every directory call).
   * Absent reads as "not on hold"; an UNREADABLE directory is a different thing and fails closed.
   */
  onHold?: boolean;
  /**
   * "Ambil sendiri": this depot takes pick-up orders from the app (its `pickupEnabled` setting).
   * Absent reads as NOT offered — an older depot-service does not send it, and a pick-up
   * promised by a counter nobody switched on is the worse failure.
   */
  acceptsPickup?: boolean;
  /** WhatsApp ordering: the depot's city, for the address snapshot of a WhatsApp order. */
  city?: string;
  /**
   * WhatsApp ordering: the depot has a QRIS image, so a WhatsApp order may be paid by QRIS.
   * Absent reads as no QRIS: the bot then offers cash only.
   */
  acceptsQris?: boolean;
}

/**
 * Reads active depots (with their service area, fee, and minimum) from the
 * depot-service. Used to stamp the fulfilling depot and price its delivery fee.
 *
 * Returns `null` when the directory is UNREACHABLE, versus a `DepotLocation[]`
 * when it responded — an empty array means the platform simply has no active
 * depots. This lets the caller distinguish a genuine out-of-service-area address
 * (depots exist, none covers it) from an outage. Both now REJECT checkout: an
 * order stamped with no depot is invisible to every queue and reserves no stock,
 * which is worse than asking the customer to try again.
 */
/** Who owns a depot, and whether it is meant to have an owner at all. */
export interface DepotOwnerShare {
  ownerId: string;
  /** Percent of the depot's revenue this owner takes. */
  sharePct: number;
  isPrimary: boolean;
}

export interface DepotOwnership {
  /** The primary owner (older depot-services send only this). */
  ownerId: string | null;
  /** Every owner and their share as of the asked moment; empty for a company depot. */
  owners: DepotOwnerShare[];
  ownershipType: 'WARALABA' | 'HKP';
}

/** One active depot's name and its own WhatsApp number (internal-key route). */
export interface DepotContact {
  id: string;
  name: string;
  /** Null = no number of its own; the caller falls back to the HQ ops number. */
  contactPhone: string | null;
}

/** Empties handed back at one depot over a window, in GALLONS (damaged is a subset). */
export interface DepotGallonReturns {
  gallons: number;
  damaged: number;
}

export interface DepotDirectoryPort {
  listActiveDepots(): Promise<DepotLocation[] | null>;
  /**
   * Every active depot with its own phone number, for operational messages addressed to
   * the depot. Read from the internal-key route rather than the public projection: a
   * depot's WhatsApp number belongs to its staff and must not be scrapeable anonymously.
   * Null when depot-service is unreachable or the key is unset.
   */
  listContacts(): Promise<DepotContact[] | null>;
  /**
   * Ownership of one depot, for crediting a completed order. Not part of the public depot
   * projection, so this reads the internal-key route. Null when depot-service is unreachable
   * or the key is unset (caller skips the push). An HKP depot legitimately has no owner; a
   * WARALABA depot with no owners is a data defect the caller logs.
   *
   * `asOf` is when the order completed: the split that applied THEN, so a push retried after
   * HQ edits the shares still books the original agreement.
   */
  findOwner(depotId: string, asOf?: Date): Promise<DepotOwnership | null>;
  /**
   * Gallons returned at one depot in [from, to) — the daily report's `gallonsReturned`
   * and `gallonsDamaged`, which order-service cannot know: the return slip is written in
   * depot-service. Null when depot-service is unreachable or the key is unset, so the
   * report can say "—" instead of claiming nothing came back.
   */
  gallonReturns(depotId: string, from: Date, to: Date): Promise<DepotGallonReturns | null>;
  /**
   * HD-4: the depot's own QRIS image, for a WhatsApp order's pay card on the tracking page.
   * Null when the depot has none, depot-service is unreachable or the key is unset: the card
   * is then left off rather than shown without a code to scan.
   */
  qrisImageUrl(depotId: string): Promise<string | null>;
}
