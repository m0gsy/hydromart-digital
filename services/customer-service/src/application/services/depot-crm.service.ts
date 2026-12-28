import { DIRECTORY_PAGE_MAX } from '../ports/profile.repository';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  AuthenticatedUser,
  DEFAULT_MAX_ROWS,
  assertDepotAccess,
  assertFresh,
  haversineKm,
  depotServes,
  recordAuditEvent,
} from '@hydromart/platform';

import { AddressRecord, AddressRepository } from '../ports/address.repository';
import { DepotCrmRepository } from '../ports/depot-crm.repository';
import { IdentityPort } from '../ports/identity.port';
import { OrderCrmPort, DepotCustomerOrderStats } from '../ports/order-crm.port';
import { DepotGallonLedgerRow, DepotLedgerPort } from '../ports/depot-ledger.port';
import { ProfileRepository } from '../ports/profile.repository';
import { ChurnRiskPort } from '../ports/churn-risk.port';
import { DepotGeo, DepotProfilePort } from '../ports/depot-profile.port';
import { parseLocation } from '../../domain/pin-location';
import { classifySegment, daysBetween, needsFollowUp, CrmSegment } from '../../domain/crm-segment';
import { CustomerConfigService } from '../../config/customer-config.service';
import { NO_REGION } from '../../domain/region-codes';
import { RegionLookup } from '../../infrastructure/geo/region-lookup';
import { CUSTOMER_TOKENS } from '../tokens';

/**
 * One directory row for the depot CRM list (6a). The cross-service aggregates
 * (order/gallon/deposit) are `null` — "not computed yet", not zero — until the
 * order/depot ports are wired; the FE renders null as "—".
 */
export interface DepotCustomerListItem {
  id: string;
  fullName: string | null;
  phone: string | null;
  orderCount: number | null;
  gallonsOnLoan: number | null;
  /** Of `gallonsOnLoan`, held longer than the depot's limit. Null = not known, never 0. */
  overdueGallons: number | null;
  /** When the oldest gallon still out was handed over; null when none is out or unknown. */
  oldestGallonAt: string | null;
  depositHeldIdr: number | null;
  lastOrderAt: string | null;
  isSubscriber: boolean | null;
  /** CRM lifecycle segment (Fase 4); null when order-service is unreachable. */
  segment: CrmSegment | null;
}

/**
 * One at-risk customer surfaced in the depot CRM follow-up queue (Fase 4).
 *
 * The last order is NOT nullable here even though it is on the underlying stats row:
 * a customer who has never ordered cannot have gone quiet, so `needsFollowUp` excludes
 * them and nothing in this queue lacks a date. The response DTO stays nullable — it is
 * a published contract — but inside the service the invariant is the type.
 */
export interface CrmFollowUp {
  customerId: string;
  name: string | null;
  phone: string | null;
  lastOrderAt: string;
  daysSinceLastOrder: number;
  orderCount: number;
  totalSpentIdr: number;
}

/** Depot CRM lifecycle dashboard (Fase 4, /dashboard/crm). */
export interface CrmDashboard {
  counts: { baru: number; aktif: number; inactive: number; total: number };
  /** Share of customers with >1 order, 0..100. */
  repeatRatePct: number;
  /** Customers past the follow-up threshold, most-overdue first. */
  followUps: CrmFollowUp[];
}

export interface DepotCrmAddress {
  id: string;
  label: string;
  recipientName: string;
  phone: string;
  addressLine: string;
  city: string;
  province: string | null;
  latitude: number | null;
  longitude: number | null;
  isPrimary: boolean;
  /** CA-2-53: the version a pin fix sends back, so it cannot overwrite a newer edit. */
  updatedAt: string;
  /** True/false when the depot serviceRadiusKm is known; null while the depot port is unwired. */
  inRadius: boolean | null;
  distanceKm: number | null;
}

export interface DepotDepositLedgerEntry {
  id: string;
  type: 'ISSUE' | 'RETURN';
  quantity: number;
  amountIdr: number;
  at: string;
}

export interface DepotRecentOrder {
  id: string;
  /** What staff call the order (HM-...); the id only links to it. */
  orderNumber: string;
  status: string;
  totalIdr: number;
  placedAt: string;
}

export interface DepotCustomerDetail {
  profile: {
    id: string;
    fullName: string | null;
    phone: string | null;
    /** null = "not computed yet" (cross-service aggregate unwired), not zero. */
    isSubscriber: boolean | null;
    orderCount: number | null;
    totalSpentIdr: number | null;
    gallonsOnLoan: number | null;
    /** Of `gallonsOnLoan`, held longer than the depot's limit. Null = not known, never 0. */
    overdueGallons: number | null;
    /** When the oldest gallon still out was handed over; null when none is out or unknown. */
    oldestGallonAt: string | null;
    depositHeldIdr: number | null;
    /** Manager churn-risk panel (12b); null while the forecast aggregate is unwired. */
    churnRisk: 'LOW' | 'MEDIUM' | 'HIGH' | null;
  };
  addresses: DepotCrmAddress[];
  depositLedger: DepotDepositLedgerEntry[];
  recentOrders: DepotRecentOrder[];
}

/**
 * Case-insensitive contains over the ORDER SNAPSHOT's name and phone.
 *
 * W9. Searching used to happen here, over the whole directory, after every row had been read
 * and decorated. It now happens in the query — except for these two fields, which are
 * order-service's copy and exist nowhere in this database. So the match still runs in memory,
 * but only to turn the needle into a list of ids the query can use.
 */
function snapshotMatches(s: DepotCustomerOrderStats, q: string): boolean {
  const needle = q.toLowerCase();
  return (
    (s.name?.toLowerCase().includes(needle) ?? false) ||
    (s.phone?.toLowerCase().includes(needle) ?? false)
  );
}

/**
 * Depot customer directory (Depot Operator 6a/7a, Depot Manager 12b). Profile + address data
 * is served from customer-service; order counts and the gallon-deposit ledger are read
 * cross-service over `OrderCrmPort` / `DepotLedgerPort`, both of which fail soft.
 *
 * Anything still unwired is `null`, never a fabricated 0 — see the field comments. Left:
 * `isSubscriber` (depot subscriptions have no customer id to match on), `churnRisk`
 * (forecast-service has no port here) and address `inRadius` (needs depot serviceRadiusKm).
 */
/**
 * Does the depot serve this address? Its drawn area when it has one, else its radius, the
 * same two rules order-service routes checkout by, so the CRM card never says "in range"
 * for an address the shop would refuse. Null when the address or the depot cannot be placed.
 */
function servedBy(
  geo: DepotGeo | null,
  lat: number | null,
  lng: number | null,
  distanceKm: number | null,
): boolean | null {
  if (geo === null || lat === null || lng === null || distanceKm === null) return null;
  return depotServes({ lat, lng }, { id: '', ...geo });
}

@Injectable()
export class DepotCrmService {
  private readonly logger = new Logger(DepotCrmService.name);

  constructor(
    @Inject(CUSTOMER_TOKENS.DepotCrmRepository) private readonly crm: DepotCrmRepository,
    @Inject(CUSTOMER_TOKENS.AddressRepository) private readonly addresses: AddressRepository,
    @Inject(CUSTOMER_TOKENS.ProfileRepository) private readonly profiles: ProfileRepository,
    @Inject(CUSTOMER_TOKENS.OrderCrmPort) private readonly orderCrm: OrderCrmPort,
    @Inject(CUSTOMER_TOKENS.DepotLedgerPort) private readonly depotLedger: DepotLedgerPort,
    @Inject(CUSTOMER_TOKENS.IdentityPort) private readonly identity: IdentityPort,
    private readonly config: CustomerConfigService,
    // Optional and LAST on purpose: every existing test double builds this service with
    // seven arguments, and without these two the three fields they feed simply stay null —
    // exactly what they were before. A required parameter here would have meant editing
    // dozens of call sites to say "and this one is still unwired".
    @Optional()
    @Inject(CUSTOMER_TOKENS.DepotProfilePort)
    private readonly depotProfile?: DepotProfilePort,
    @Optional()
    @Inject(CUSTOMER_TOKENS.ChurnRiskPort)
    private readonly churn?: ChurnRiskPort,
    @Optional()
    private readonly regions?: RegionLookup,
  ) {}

  /**
   * Record a first-checkout depot as this customer's favourite — §I. Only when they have
   * none: see `claimFavoriteDepotIfUnset` for why moving an existing one would be wrong.
   */
  /**
   * P2-2: a depot fixes the pin of one of its customers' addresses — typed coordinates or a
   * Google Maps link, read by the same parser the imports use. Only a customer of this depot
   * (the AUTHZ-A7 rule the detail card applies), only an address of that customer, only a pin
   * that is in this depot's own area today, and recorded with the pin it replaced: a pin
   * decides which depot their orders and subscriptions route to, so one depot must not move
   * another's customer onto its own patch, and a wrong correction has to be traceable.
   */
  async setAddressPin(
    user: AuthenticatedUser,
    customerId: string,
    addressId: string,
    depotId: string,
    location: string,
    /** CA-2-53: the address version the card showed; a pin someone moved since is refused. */
    seenUpdatedAt?: string,
  ): Promise<AddressRecord> {
    assertDepotAccess(user, depotId);
    let pin: { latitude: number; longitude: number };
    try {
      pin = parseLocation(location);
    } catch (err) {
      // The parser says what to do instead ("Link pendek tidak bisa dibaca…"), in Indonesian.
      throw new BadRequestException((err as Error).message);
    }
    const [profile, address, geo] = await Promise.all([
      this.profiles.findByCustomerId(customerId),
      this.addresses.findByIdForCustomer(customerId, addressId),
      this.depotProfile ? this.depotProfile.geo(depotId) : Promise.resolve(null),
    ]);
    // The favourite proves it; order history is asked only when it does not.
    const member =
      profile?.favoriteDepotId === depotId ||
      (await this.orderCrm.customerOrders(depotId, customerId)).length > 0;
    if (!member) throw new NotFoundException('Pelanggan ini tidak terdaftar di depot ini.');
    if (!address) throw new NotFoundException('Alamat ini tidak ditemukan.');
    assertFresh(address.updatedAt, seenUpdatedAt);
    if (address.latitude != null && address.longitude != null) {
      // A pin in another depot's area is that depot's (or head office's) to move: fixing it
      // here would route the customer to this depot. Unknown area = not checkable = refused.
      const km = geo ? haversineKm(address.latitude, address.longitude, geo.lat, geo.lng) : null;
      if (servedBy(geo, address.latitude, address.longitude, km) !== true) {
        throw new ForbiddenException(
          'Pin alamat ini ada di luar area depot ini; minta depot yang melayaninya atau kantor pusat untuk membetulkannya.',
        );
      }
      if (address.latitude === pin.latitude && address.longitude === pin.longitude) {
        return address; // the same pin: what is known about it (a GPS accuracy) stays
      }
    }
    // A staff pin claims no GPS accuracy: whoever typed it vouches for it instead.
    const updated = await this.addresses.update(customerId, addressId, {
      ...pin,
      pinSource: 'STAFF',
      pinAccuracyM: null,
      ...(this.regions?.codesFor(pin.latitude, pin.longitude, 'STAFF', null) ?? NO_REGION),
    });
    await recordAuditEvent(
      {
        authServiceUrl: this.config.authServiceUrl,
        internalServiceKey: this.config.internalServiceKey,
      },
      {
        action: 'customer.address.location.set',
        actorId: user.sub,
        target: customerId,
        metadata: {
          depotId,
          addressId,
          before: address.latitude == null ? null : [address.latitude, address.longitude],
          after: [pin.latitude, pin.longitude],
        },
      },
      this.logger,
    );
    return updated;
  }

  claimFavoriteDepot(customerId: string, depotId: string): Promise<boolean> {
    return this.profiles.claimFavoriteDepotIfUnset(customerId, depotId);
  }

  /**
   * Ids of this depot's members whose ACCOUNT name or phone matches the needle.
   *
   * No try/catch: IdentityHttpAdapter.getCustomerNames already swallows a failed batch and
   * returns whatever it managed to read, so this port cannot throw — a catch here would be
   * a branch no test could ever enter. Its degraded mode is an EMPTY map, and that is the
   * case worth pinning: search then narrows to what SQL can match on its own instead of
   * failing the whole console.
   */
  private async accountMatches(depotId: string, search: string): Promise<string[]> {
    const memberIds = await this.crm.findIdsByDepot(depotId);
    if (memberIds.length === 0) return [];
    const identities = await this.identity.getCustomerNames(memberIds);
    const needle = search.toLowerCase();
    return [...identities.entries()]
      .filter(
        ([, who]) =>
          (who.fullName?.toLowerCase().includes(needle) ?? false) ||
          (who.phone?.toLowerCase().includes(needle) ?? false),
      )
      .map(([customerId]) => customerId);
  }

  async listDepotCustomers(
    depotId: string,
    q?: string,
    page = 1,
    limit = DEFAULT_MAX_ROWS,
  ): Promise<DepotCustomerListItem[]> {
    // A needle of spaces is not a needle: it must not reach the query as an empty ILIKE
    // that matches, and costs, everything.
    const search = q?.trim() || undefined;
    /*
     * W9. The order aggregate lands BEFORE the directory query rather than beside it,
     * because it is an INPUT to that query on two counts: its ids are §I's third membership
     * source, and its names are the only ones order-service holds. Both used to be folded
     * in afterwards, which is what made the read unbounded — the whole depot had to be in
     * memory before anything could be dropped.
     */
    const stats = await this.orderCrm.depotCustomerStats(depotId);
    /*
     * The needle has to reach the identity the SCREEN shows, and that is not always the one
     * this database holds. The row's name and phone are overridden below with the account's
     * own, so an operator reads an account phone off the list, types it back, and the query
     * looks only at `addresses.phone` — zero rows, every time the two differ, which is the
     * ordinary case for a household or office recipient. Moving the filter into SQL for W9
     * is what introduced that: the old in-memory pass saw the account fields because it ran
     * after they were merged.
     *
     * No new port method: this is the same `qMatchedIds` channel order-service's snapshots
     * already use for "matched somewhere this query cannot see". One batch read, and only
     * when there is a needle. Fails soft like every other use of this port — a search that
     * 500s is worse than one matching on fewer columns.
     */
    const accountMatchedIds = search ? await this.accountMatches(depotId, search) : [];
    const [profileRows, ledger, subscriberIds] = await Promise.all([
      this.crm.listDepotCustomers(depotId, {
        q: search,
        orderedIds: stats.map((s) => s.customerId),
        qMatchedIds: search
          ? [
              ...new Set([
                ...stats.filter((s) => snapshotMatches(s, search)).map((s) => s.customerId),
                ...accountMatchedIds,
              ]),
            ]
          : [],
        limit,
        offset: (page - 1) * limit,
      }),
      // J-2. `null` (not []) when depot-service is unreachable or unconfigured, so the two
      // columns can say "belum tersambung" instead of printing a zero nobody checked.
      this.depotLedger.gallonsByCustomer(depotId),
      // S2. One read for the whole directory, not one per row: the answer is a set.
      this.depotProfile ? this.depotProfile.subscriberIds(depotId) : Promise.resolve(null),
    ]);
    const subscribers = subscriberIds && new Set(subscriberIds);
    const ledgerBy = ledger && new Map(ledger.map((row) => [row.customerId, row]));
    const statsBy = new Map(stats.map((s) => [s.customerId, s]));

    // The account name, not the primary address's recipient — a customer who never saved
    // an address has an account name but no address, and used to list as "Tanpa nama".
    // Asked for the PAGE, not the depot.
    const identities = await this.identity.getCustomerNames(profileRows.map((r) => r.customerId));
    const now = new Date();
    const t = this.config.crmThresholds;
    return profileRows.map((r) => {
      const s = statsBy.get(r.customerId);
      const account = identities.get(r.customerId);
      return {
        id: r.customerId,
        // Account, then the primary address's recipient, then the order snapshot: somebody
        // who has only ever ordered here has no row in either of the first two.
        fullName: account?.fullName ?? r.fullName ?? s?.name ?? null,
        phone: account?.phone ?? r.phone ?? s?.phone ?? null,
        // Order aggregates from order-service; null (not 0) when it had no data / was unreachable.
        orderCount: s ? s.orderCount : null,
        lastOrderAt: s?.lastOrderAt ? s.lastOrderAt.toISOString() : null,
        segment: s ? classifySegment(s, now, t) : null,
        // J-2: real now. `null` means the ledger could not be read at all — a customer who
        // simply owes nothing comes back as 0, and the two are not the same answer.
        gallonsOnLoan: ledgerBy ? (ledgerBy.get(r.customerId)?.gallonsOnLoan ?? 0) : null,
        ...DepotCrmService.gallonAge(ledgerBy?.get(r.customerId), ledgerBy !== null),
        depositHeldIdr: ledgerBy ? (ledgerBy.get(r.customerId)?.depositHeldIdr ?? 0) : null,
        // S2: matched on the linked account id. A subscription typed in as a free-text name
        // is one nobody linked, not one that does not exist — which is why the create route
        // now insists on a real customer. Null (not false) when depot-service went quiet.
        isSubscriber: subscribers ? subscribers.has(r.customerId) : null,
      };
    });
  }

  /**
   * CRM lifecycle dashboard for a depot (Fase 4): segment counts, repeat rate, and the
   * follow-up queue (customers past the follow-up threshold, most-overdue first). The WA
   * follow-up link is built client-side from `phone` — no auto-send.
   *
   * ponytail: queue is DERIVED on read (no persisted follow-up table / cron) — it self-clears
   * when a customer orders again. Add a `crm_follow_ups` table only if ops need to mark
   * "contacted" or assign an owner; the segment math above is the reusable core either way.
   */
  async getCrmDashboard(depotId: string): Promise<CrmDashboard> {
    const stats = await this.orderCrm.depotCustomerStats(depotId);
    const now = new Date();
    const t = this.config.crmThresholds;
    const counts = { baru: 0, aktif: 0, inactive: 0, total: stats.length };
    let repeat = 0;
    const followUps: CrmFollowUp[] = [];
    for (const s of stats) {
      const seg = classifySegment(s, now, t);
      if (seg === 'BARU') counts.baru++;
      else if (seg === 'AKTIF') counts.aktif++;
      else counts.inactive++;
      if (s.orderCount > 1) repeat++;
      if (needsFollowUp(s, now, t)) followUps.push(this.toFollowUp(s, now));
    }
    // F-019: somebody who asked us to limit processing is served, not called.
    const restricted = await this.identity.restrictedAmong(followUps.map((f) => f.customerId));
    // Longest-silent first — who to call today. Both sides are non-null here: only rows
    // that passed needsFollowUp are in this list, and that requires a last order.
    followUps.sort((a, b) => b.daysSinceLastOrder - a.daysSinceLastOrder);
    return {
      counts,
      repeatRatePct: counts.total > 0 ? Math.round((repeat / counts.total) * 100) : 0,
      followUps: followUps.filter((f) => !restricted.has(f.customerId)),
    };
  }

  /** The card is for serving them and still opens; only the reason to approach them is withheld. */
  private async bandUnlessRestricted(churn: ChurnRiskPort, customerId: string) {
    const open = await this.identity.restrictedAmong([customerId]).then(
      (restricted) => restricted.size === 0,
      () => false,
    );
    return open ? churn.bandFor(customerId) : null;
  }

  /**
   * Only ever called for a row that passed `needsFollowUp`, which is false without a
   * `lastOrderAt` — so the date is present by construction. It was re-checked here with
   * a ternary that could not take its null branch; asserting the invariant instead keeps
   * the caller's guarantee visible rather than quietly duplicated.
   */
  private toFollowUp(s: DepotCustomerOrderStats, now: Date): CrmFollowUp {
    const lastOrderAt = s.lastOrderAt as Date;
    return {
      customerId: s.customerId,
      name: s.name,
      phone: s.phone,
      lastOrderAt: lastOrderAt.toISOString(),
      daysSinceLastOrder: daysBetween(lastOrderAt, now),
      orderCount: s.orderCount,
      totalSpentIdr: Math.round(s.totalSpent),
    };
  }

  /** Ids of all customers whose favourite depot is this one (service-to-service). */
  listCustomerIdsByDepot(
    depotId: string,
    after?: string,
    limit: number = DIRECTORY_PAGE_MAX,
  ): Promise<string[]> {
    return this.crm.findIdsByDepotPage(
      depotId,
      after,
      Math.min(Math.max(limit, 1), DIRECTORY_PAGE_MAX),
    );
  }

  /**
   * One customer's card at one depot.
   *
   * Every cross-service number here used to be a hardcoded `null`, so the screen said
   * "belum tersambung" forever even though the directory one click away was already
   * showing the same customer's real order count. It now asks the same two ports the
   * list does, plus the two per-customer reads that only this screen needs.
   *
   * ponytail: `depotCustomerStats` is a whole-depot aggregate filtered down to one row.
   * That is one extra HTTP call the list already makes for every customer at once — add a
   * per-customer variant upstream only if a depot's directory ever gets big enough to hurt.
   */
  async getDepotDetail(customerId: string, depotId: string): Promise<DepotCustomerDetail> {
    const [
      profile,
      addressRecords,
      identities,
      stats,
      ledgerRows,
      ledger,
      orders,
      subscriberIds,
      geo,
      churnRisk,
    ] = await Promise.all([
      this.profiles.findByCustomerId(customerId),
      this.addresses.listByCustomer(customerId),
      this.identity.getCustomerNames([customerId]),
      this.orderCrm.depotCustomerStats(depotId),
      // J-2: null (not []) when depot-service could not answer at all.
      this.depotLedger.gallonsByCustomer(depotId),
      this.depotLedger.customerLedger(depotId, customerId),
      this.orderCrm.customerOrders(depotId, customerId),
      this.depotProfile ? this.depotProfile.subscriberIds(depotId) : Promise.resolve(null),
      // S2. Where the depot is, so each saved address can be judged against its radius.
      this.depotProfile ? this.depotProfile.geo(depotId) : Promise.resolve(null),
      this.churn ? this.bandUnlessRestricted(this.churn, customerId) : Promise.resolve(null),
    ]);
    const primary = addressRecords.find((a) => a.isPrimary) ?? addressRecords[0] ?? null;
    const account = identities.get(customerId);
    const stat = stats.find((s) => s.customerId === customerId);
    /*
     * AUTHZ-A7. The depot in the URL is the caller's (DepotScopeGuard saw to that); the
     * CUSTOMER was never checked at all, so this card answered for any id with a full name,
     * phone number and complete address book — every place that person takes delivery — at
     * a depot they have never dealt with. Ids are not secret: each depot's own directory
     * prints them.
     *
     * Belonging is what the directory itself means by it, and both halves were already
     * read above: this depot is their favourite, or they have ordered from it. Answered as
     * NOT FOUND rather than forbidden — at this depot, that is simply true.
     */
    if (profile?.favoriteDepotId !== depotId && !stat) {
      throw new NotFoundException('Pelanggan ini tidak terdaftar di depot ini.');
    }
    const gallons = ledgerRows?.find((r) => r.customerId === customerId);

    return {
      profile: {
        id: customerId,
        // Same rule as the list: account name first, address recipient as the fallback.
        fullName: account?.fullName ?? primary?.recipientName ?? null,
        phone: account?.phone ?? primary?.phone ?? null,
        // Same null-vs-zero rule as the directory: a customer who has never ordered comes
        // back as 0, order-service being unreachable comes back as null. Different answers.
        orderCount: stats.length > 0 ? (stat?.orderCount ?? 0) : null,
        totalSpentIdr: stats.length > 0 ? Math.round(stat?.totalSpent ?? 0) : null,
        gallonsOnLoan: ledgerRows ? (gallons?.gallonsOnLoan ?? 0) : null,
        ...DepotCrmService.gallonAge(gallons, ledgerRows !== null),
        depositHeldIdr: ledgerRows ? (gallons?.depositHeldIdr ?? 0) : null,
        // Same rule as the directory — see there.
        isSubscriber: subscriberIds ? subscriberIds.includes(customerId) : null,
        // S2: scored by forecast-service, one customer at a time. Null covers both "the
        // service could not be read" and "they have never ordered" — neither of which is
        // LOW, the one answer a manager acts on by doing nothing.
        churnRisk,
      },
      addresses: addressRecords.map((a) => this.toAddress(a, geo)),
      depositLedger: ledger,
      recentOrders: orders.map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        status: o.status,
        totalIdr: o.totalIdr,
        placedAt: o.placedAt,
      })),
    };
  }

  /**
   * The two "how long" figures for one customer, with the same three-way honesty as
   * `gallonsOnLoan` beside them: a ledger that could not be read is `null`; a customer with no
   * row owes nothing (0, no date); and a row from a depot-service that predates the fields is
   * `null` too — not known — because a 0 there would read as "nobody is late".
   */
  private static gallonAge(
    row: DepotGallonLedgerRow | undefined,
    ledgerRead: boolean,
  ): { overdueGallons: number | null; oldestGallonAt: string | null } {
    if (!ledgerRead) return { overdueGallons: null, oldestGallonAt: null };
    if (!row) return { overdueGallons: 0, oldestGallonAt: null };
    return {
      overdueGallons: row.overdueGallons ?? null,
      oldestGallonAt: row.oldestIssuedAt ?? null,
    };
  }

  private toAddress(a: AddressRecord, geo: DepotGeo | null): DepotCrmAddress {
    // S2. Both null unless BOTH ends have coordinates: an address nobody pinned cannot be
    // in or out of a radius, and answering "0 km, in range" for it would send a courier to
    // a place the system does not actually know. Same haversine order-service routes
    // checkout with (@hydromart/platform), so the shop and the card cannot disagree.
    const measurable = geo !== null && a.latitude !== null && a.longitude !== null;
    const distanceKm = measurable
      ? Math.round(
          haversineKm(a.latitude as number, a.longitude as number, geo.lat, geo.lng) * 10,
        ) / 10
      : null;
    return {
      id: a.id,
      label: a.label,
      recipientName: a.recipientName,
      phone: a.phone,
      addressLine: a.addressLine,
      city: a.city,
      province: a.province ?? null,
      latitude: a.latitude,
      longitude: a.longitude,
      isPrimary: a.isPrimary,
      updatedAt: a.updatedAt.toISOString(),
      inRadius: servedBy(geo, a.latitude, a.longitude, distanceKm),
      distanceKm,
    };
  }
}
