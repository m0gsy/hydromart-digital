import { OrderStatus } from '../../domain/order-status';

import { OutboxWrite } from './outbox.repository';

/** What the ORDERS_DETAIL report reads of an order — never the address, phone or items. */
export interface OrderTableRow {
  id: string;
  orderNumber: string;
  createdAt: Date;
  status: OrderStatus;
  depotId: string | null;
  customerId: string;
  driverName: string | null;
  isWalkIn: boolean;
  /** The customer collects it at the depot — no courier, no delivery fee. */
  isPickup: boolean;
  subtotal: number;
  discount: number;
  deliveryFee: number;
  total: number;
}

export interface NewVsRepeatRow {
  depotId: string;
  newCustomers: number;
  repeatCustomers: number;
  orders: number;
  revenue: number;
}

export interface OrderItemRecord {
  id: string;
  productId: string;
  productName: string;
  sku: string;
  unit: string;
  /** Snapshotted fill volume (ml). Null = unmeasured line, not zero litres. */
  volumeMl: number | null;
  /** Snapshotted galon flag: delivery fee + report gallon counts read this. */
  isGallon: boolean;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
}

export interface OrderStatusHistoryRecord {
  status: OrderStatus;
  changedBy: string | null;
  note: string | null;
  createdAt: Date;
}

export interface DeliveryAddressSnapshot {
  recipientName: string;
  phone: string;
  addressLine: string;
  city: string;
  province?: string | null;
  postalCode: string | null;
  latitude: number | null;
  longitude: number | null;
  notes: string | null;
}

/** WhatsApp ordering: cash to the courier, or the depot's QRIS from the tracking link. */
export type WaPaymentMethod = 'CASH' | 'QRIS';

export interface OrderRecord extends DeliveryAddressSnapshot {
  /**
   * B1: may depot staff close this order by hand right now?
   *
   * Computed on read by the service, never stored — it depends on the depot's
   * `staffCompleteDelivered` setting, which an operator can change without a deploy.
   * Present only on the staff queue; absent everywhere else, which reads as "no".
   *
   * The screen shows the button iff this says so, rather than re-deriving the rule from
   * the status. Three copies of one rule is what A9 was about.
   */
  staffCanComplete?: boolean;
  id: string;
  orderNumber: string;
  /** #34: the public tracking link's key. Null on every order placed before it existed. */
  trackingToken: string | null;
  customerId: string;
  depotId: string | null;
  status: OrderStatus;
  subtotal: number;
  deliveryFee: number;
  discount: number;
  total: number;
  /** Display name of the assigned courier (null until DRIVER_ASSIGNED). */
  driverName: string | null;
  /** Courier user id, set with the name at DRIVER_ASSIGNED; null on orders from before HD-6 A5. */
  driverId: string | null;
  /** Assigned courier's phone (null until DRIVER_ASSIGNED); lets the customer call the driver. */
  driverPhone: string | null;
  /** Customer-facing ETA (null until ON_DELIVERY), set by delivery-service. */
  estimatedArrivalAt: Date | null;
  /** Customer's preferred delivery time-window (free-form label), null when not given. */
  deliveryWindow: string | null;
  /** The real instant the booked delivery slot starts; null when the order named no day. */
  scheduledFor: Date | null;
  /** FR-034: the PPN portion of `total` (0 when none was recorded). The total is unchanged by it. */
  taxAmount: number;
  /** The percent `taxAmount` was taken at, or null when no tax was recorded. */
  taxPercent: number | null;
  /** Cash sale recorded at the depot counter (no courier, no delivery fee). */
  isWalkIn: boolean;
  /**
   * The customer collects the goods at the depot ("ambil sendiri"): a counter pick-up (born
   * COMPLETED) or an app order placed as pick-up. It never has a courier, and it walks
   * `canTransitionFor`'s shorter graph. Separate from `isWalkIn`, which says who rang it up.
   */
  isPickup: boolean;
  /**
   * WhatsApp ordering: how a WhatsApp order is paid. NULL = not a WhatsApp order. The accept gate
   * reads it (a QRIS order is accepted only once paid), and so does the WhatsApp cancel route.
   */
  waPaymentMethod: WaPaymentMethod | null;
  /**
   * C6: when the counter sale was reversed, and why.
   *
   * Both columns existed and were written by the void, and neither reached any read model —
   * so a reversal left no trace a person could look at. The reason is the whole point of a
   * void report: a drawer short by a void nobody can explain is the same as a drawer short.
   */
  voidedAt: Date | null;
  voidReason: string | null;
  /** W4/W14: who rang a counter sale up (user id); null on an app order and on old sales. */
  cashierId?: string | null;
  /**
   * D6: the subscription that produced this delivery, null for an order somebody placed
   * themselves. On the record rather than only in the table so the link is readable —
   * which is the whole point of the column: nothing could see it before.
   */
  subscriptionId: string | null;
  items: OrderItemRecord[];
  history: OrderStatusHistoryRecord[];
  /** Whether the customer has already rated this order (spec 7c). */
  reviewed: boolean;
  /**
   * When the order last changed STATUS — not when the row was last written.
   *
   * The column has existed since the SLA sweep needed it, is indexed CONCURRENTLY, and is
   * written on every transition. It has never reached a read model, so nothing outside
   * this service could tell "confirmed forty minutes ago and still unclaimed" from
   * "confirmed just now": `updatedAt` moves for a note edit or a payment write, and
   * `createdAt` never moves at all. A courier deciding whether an order has been waiting
   * needs this one.
   */
  statusChangedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface OrderReviewRecord {
  id: string;
  orderId: string;
  customerId: string;
  rating: number;
  aspects: string[];
  comment: string | null;
  tipAmount: number;
  createdAt: Date;
}

export interface CreateReviewData {
  orderId: string;
  customerId: string;
  rating: number;
  aspects: string[];
  comment: string | null;
  tipAmount: number;
}

export interface CreateOrderItemData {
  productId: string;
  productName: string;
  sku: string;
  unit: string;
  volumeMl: number | null;
  isGallon: boolean;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
}

export interface CreateOrderData extends DeliveryAddressSnapshot {
  /** Pre-generated id so stock can be reserved (keyed by order id) before the row is created. */
  id?: string;
  orderNumber: string;
  /** #34: the public tracking link's key, generated once at creation. */
  trackingToken: string;
  customerId: string;
  depotId: string | null;
  subtotal: number;
  deliveryFee: number;
  discount: number;
  total: number;
  /** Optional customer-preferred delivery time-window (free-form label). */
  deliveryWindow?: string | null;
  /** The real instant the booked slot starts (FR-036). */
  scheduledFor?: Date | null;
  /** FR-034: the PPN portion of `total`. */
  taxAmount?: number;
  taxPercent?: number | null;
  /** Opening status. Defaults to CREATED; a walk-in sale opens already COMPLETED. */
  status?: OrderStatus;
  /** Cash sale recorded at the depot counter — no cart, no courier, no delivery. */
  isWalkIn?: boolean;
  /** The customer collects it at the depot. See `OrderRecord.isPickup`. */
  isPickup?: boolean;
  /** WhatsApp ordering only. See `OrderRecord.waPaymentMethod`. */
  waPaymentMethod?: WaPaymentMethod | null;
  /**
   * Who rang up a counter sale. Written only by the walk-in path; a delivery order has no
   * cashier and leaves both null. Deliberately NOT on `OrderRecord`: it is read by exactly one
   * report (`cashierSalesForDepot`), and a field on the record would ride every order response
   * in the API for the sake of a table on one screen.
   */
  cashierId?: string | null;
  cashierLabel?: string | null;
  /**
   * #27: empty galon the buyer handed over AT this counter sale. Written only by the
   * walk-in path, same reasoning as `cashierId` above — read by exactly one report
   * (`refillSplitForDepot`), not on `OrderRecord`.
   */
  emptiesReturned?: number | null;
  /**
   * The cashier's internal note on a counter sale. Written only by the walk-in path and
   * deliberately NOT on `OrderRecord`: that record is returned as-is by customer routes, and
   * this is a note about the buyer, not for them. Read back through `counterNotesFor`.
   */
  counterNote?: string | null;
  /**
   * Side effects the order owes the moment it exists, written in the same transaction
   * (H-10). Only a walk-in uses this: it is born COMPLETED, so it earns the completion
   * fan-out at creation rather than at a later transition.
   */
  outbox?: OutboxWrite[];
  /**
   * Client-supplied key for this checkout attempt (B-13). When set, the write is unique
   * per (customerId, key) and a retry carrying the same key raises DuplicateCheckoutError
   * instead of placing a second order.
   */
  idempotencyKey?: string | null;
  /**
   * D6: the subscription that produced this delivery. Set only by the subscription sweep;
   * every other path leaves it null. Recorded so "which orders did this subscription
   * place?" has an answer that is not a pattern match on the idempotency key.
   */
  subscriptionId?: string | null;
  items: CreateOrderItemData[];
}

export interface OrderQuery {
  customerId?: string;
  status?: OrderStatus;
  depotIds?: readonly string[];
  /**
   * C6: counter sales only.
   *
   * The void endpoint had no reachable UI after a refresh — the Batalkan button lived on a
   * sale held in React state, so reloading the page stranded it, and nothing anywhere
   * listed what had been voided. This is what lets the till show its own recent sales
   * instead of only the one it happens to remember.
   */
  isWalkIn?: boolean;
  /**
   * Only orders that reached no depot (`depotId IS NULL`). Legacy rows from when
   * checkout failed open — they match no depot filter, so HQ needs this tray to
   * find and assign them. Takes precedence over `depotIds`.
   */
  unrouted?: boolean;
  /** Case-insensitive substring matched against the order number (audit F-12). */
  orderNumber?: string;
  /** createdAt window, half-open [from, to) (flow 8c-1: a day's reconciliation). */
  from?: Date;
  to?: Date;
  page: number;
  limit: number;
  /**
   * Opaque keyset cursor — the `nextCursor` of the previous page. When present the read
   * seeks straight to that row instead of walking and discarding every row before it
   * (audit Q-16); `page` is then ignored. Absent = the page-number behaviour clients have
   * always had.
   */
  cursor?: string;
}

/** Reporting window. Both bounds optional; open-ended when absent. */
export interface ReportRange {
  from?: Date;
  to?: Date;
}

export interface SalesBucket {
  /** YYYY-MM-DD for daily granularity, YYYY-MM for monthly. */
  period: string;
  orderCount: number;
  revenue: number;
}

export interface CustomerSales {
  customerId: string;
  orderCount: number;
  revenue: number;
}

export interface DepotSales {
  depotId: string;
  orderCount: number;
  revenue: number;
  /**
   * The goods total before discount — `order.subtotal`, summed. NOT `revenue`, which is
   * `subtotal + ongkir − discount`.
   *
   * This is the FRANCHISE COMMISSION BASE, and it is exported because it was the number the
   * reconciliation statement did not have: `order.service.ts:1671` posts
   * `commissionBaseIdr: order.subtotal` on every completed order and payout-service charges
   * the percentage against exactly that, while `/hq/reconciliation` recomputed the same
   * commission from `revenue`. Ongkir the depot pays a courier, and a voucher HQ funded,
   * both moved a bill the owner had already been charged differently (CA-2-09).
   */
  commissionBase: number;
}

/** An order due a review request: who to ask, and about which delivery. */
export interface ReviewRequestTarget {
  orderId: string;
  orderNumber: string;
  customerId: string;
  phone: string;
  recipientName: string;
}

/**
 * #34: the public "lacak pesanan" projection. Every field here is safe to hand to anyone
 * holding the link — no recipient name, phone, address or courier phone. `city` is the
 * delivery city alone (the order's own snapshot), never the street address.
 */
export interface PublicTrackingRecord {
  orderNumber: string;
  status: OrderStatus;
  city: string;
  /** First name only — a public page shows who is coming, not how to reach them directly. */
  driverFirstName: string | null;
  estimatedArrivalAt: Date | null;
  /** Oldest first. Internal fields (changedBy, note) are deliberately not part of this shape. */
  statusHistory: { status: OrderStatus; changedAt: Date }[];
  /**
   * HD-4: a WhatsApp order to pay by QRIS that is still CREATED and unpaid. The depot's own
   * QRIS (a public image, never a bank account), the amount and whether a receipt is already in.
   */
  waQris?: { amount: number; qrisImageUrl: string; proofSent: boolean };
}

/**
 * HD-4: who and what a tracking link points at, for the QRIS pay card and payment-service's
 * receipt upload. It names the buyer, so it is never served on the public route.
 */
export interface TrackingSubject {
  orderId: string;
  customerId: string;
  depotId: string | null;
  status: OrderStatus;
  waPaymentMethod: WaPaymentMethod | null;
  total: number;
}

/**
 * One cashier's counter sales over a range. `cashierId` null is the "not recorded" bucket:
 * every counter sale written before the column existed, which must be reported as exactly
 * that rather than attributed to whoever happens to be on shift when somebody opens the page.
 */
export interface CashierFirstBuyers {
  cashierId: string;
  count: number;
}

export interface CashierSales {
  cashierId: string | null;
  cashierLabel: string | null;
  orderCount: number;
  revenue: number;
}

/**
 * #27: counter sales split by whether the buyer exchanged an empty galon at the till.
 * `notAsked` is sales where the cashier never recorded an answer — a delivery order, or a
 * counter sale rung before this column existed — kept separate rather than folded into
 * `beli`, which would read as "nobody brings their own gallon here" when nobody was asked.
 */
export interface RefillSplit {
  /** Every galon in the sale was exchanged for an empty. */
  refill: number;
  /** Some but not all galons were exchanged. */
  partial: number;
  /** No empty was handed over. */
  beli: number;
  notAsked: number;
}

/** Shipping (ongkir) billed per depot over a range — reconciliation 22a. */
export interface DepotShipping {
  depotId: string;
  shippingBilled: number;
}

/**
 * HD-6 H2: one depot's sales over a window, from the live orders table only (no imported
 * history, no top-N cap). `orders`/`revenueIdr`/`shippingIdr` count every order but CANCELLED and
 * VOIDED, by the day it was created; the cancelled and delivered counts look at the same window
 * across every status.
 */
export interface DepotSalesSummary {
  depotId: string;
  orders: number;
  revenueIdr: number;
  shippingIdr: number;
  appOrders: number;
  appRevenueIdr: number;
  counterOrders: number;
  counterRevenueIdr: number;
  cancelledOrders: number;
  /** DELIVERED or COMPLETED. */
  deliveredOrders: number;
}

/** HD-AK1b: one depot's first and last counted order of one local (WIB) day. */
export interface DepotOrderDay {
  depotId: string;
  /** `YYYY-MM-DD`, the day in the business time zone. */
  day: string;
  /** The earliest and latest `createdAt` of that day, ISO 8601. */
  firstAt: string;
  lastAt: string;
}

/** Refunds settled per depot over a range — reconciliation 22a. */
export interface DepotRefund {
  depotId: string;
  refunded: number;
}

/**
 * What the insight dashboard needs to judge order health, as the database counted it: the
 * window's orders by status, the channel and refund splits of its SALES, and what is in
 * flight right now. Raw counts only; the service turns them into rates.
 *
 * `status` is a plain string so the port does not depend on the database enum.
 */
export interface StatusSummaryRaw {
  window: {
    /** Every status present in the window, cancelled and voided included. */
    byStatus: { status: string; count: number; revenue: number }[];
    /** Sales only (neither cancelled nor voided), split by where they were rung up. */
    channel: { walkIn: number; app: number };
    /** Sales that carry a refund. */
    refunds: { orders: number; amount: number };
  };
  /** In-flight orders by status, whatever day they were placed: the window does not apply. */
  live: {
    byStatus: { status: string; count: number }[];
    /**
     * The in-flight orders among them that the customer collects at the depot, by status. They
     * have no courier and never will, so the "no courier assigned yet" figure must not count them.
     */
    pickupByStatus: { status: string; count: number }[];
  };
}

/**
 * Orders by day-of-week and hour, and by delivery area, for the insight dashboard.
 *
 * Both count SALES only (neither cancelled nor voided). `weekday` is ISO, 1 = Monday .. 7 = Sunday,
 * and `hour` 0..23, both read in the business time zone. Cells with no order are absent. An area
 * is the order's delivery city as typed, trimmed and compared without case.
 */
export interface TimeAreaRaw {
  heat: { weekday: number; hour: number; orders: number; revenue: number }[];
  areas: { area: string; orders: number; revenue: number }[];
}

/** One line of the recent-activity feed: an order and where it stands, with no customer detail. */
export interface RecentActivityRow {
  id: string;
  orderNumber: string;
  status: string;
  total: number;
  isWalkIn: boolean;
  isPickup: boolean;
  depotId: string | null;
  updatedAt: Date;
}

/** Average customer rating (1..5) per depot over a range — depot compare 14d. */
export interface DepotRating {
  depotId: string;
  rating: number;
  reviewCount: number;
}

/** One recent review card for the depot ratings screen (design 14b). */
export interface DepotRatingRecent {
  /** The reviewed order, so the card can open it (flow PR-2a). */
  orderId: string;
  /** Who placed it; order-service's anonymous id for a counter sale with no account. */
  customerId: string;
  /** The order's recipient name (customer name is not stored on the review). */
  customerName: string;
  stars: number;
  comment: string | null;
  createdAt: Date;
}

/** One depot's ratings aggregate: average, count, star distribution + recent reviews (14b). */
export interface DepotRatingsDetail {
  /** Mean 1..5; null when the depot has no reviews in the window. */
  average: number | null;
  count: number;
  distribution: Record<'1' | '2' | '3' | '4' | '5', number>;
  recent: DepotRatingRecent[];
}

/** Mean rating over a set of orders (courier weekly performance, design 4c). */
export interface RatingSummary {
  /** Mean of the reviews found, 1..5; null when none of the orders were reviewed. */
  average: number | null;
  /** How many of the orders had a review. */
  count: number;
}

export interface OrderValue {
  orderId: string;
  /**
   * CA-2-34: the order's current status.
   *
   * payment-service needs it to refuse a refund REJECTION on a cancelled order — the
   * decision the owner took is that a cancelled, paid order gets its money back, full
   * stop. A payment row cannot answer that: it knows nothing about the order beyond an id.
   */
  status: string;
  /**
   * PAY-4: who the order belongs to.
   *
   * payment-service could create a payment against ANY order id — nothing checked that the
   * caller owned it — and the mismatch error then answered with the real total, so the id
   * space could be walked for order values. It cannot answer "whose is this" from a payment
   * row, because a payment row knows nothing about the order beyond its id.
   *
   * Null for a counter sale rung up for somebody with no account.
   */
  customerId: string | null;
  /** The human-readable HM-… number (§G-3): what every other console shows for an order. */
  orderNumber: string;
  totalIdr: number;
  /**
   * The depot the order belongs to, or null while it is still unassigned.
   *
   * payment-service reads it to answer "is this money mine to settle?" (AUTHZ-2). It cannot
   * ask the payment row: `Payment.depotId` is the till of a counter sale and null for every
   * delivery payment.
   */
  depotId: string | null;
}

/**
 * Revenue grouped by the ordered product (22b). OrderItem snapshots productId +
 * productName but NOT a category, so this groups by product — a true category
 * breakdown would need a cross-service join into product-service (not done here).
 */
export interface ProductRevenue {
  productId: string;
  productName: string;
  orderCount: number;
  revenue: number;
}

/** One (cohort-month, months-since-cohort) cell of the retention grid (22b). */
export interface RetentionCell {
  /** Cohort = first-order month, 'YYYY-MM'. */
  cohort: string;
  /** Months elapsed since the cohort month (0 = the cohort's own month). */
  monthIndex: number;
  /** Distinct customers from this cohort active in that later month. */
  customers: number;
}

/** A single customer's lifetime aggregates over the order book (17e / Customer 360). */
export interface CustomerLifetime {
  orderCount: number;
  revenue: number;
  firstOrderAt: Date | null;
  lastOrderAt: Date | null;
}

/**
 * Per-customer order aggregate for a depot's CRM lifecycle (Fase 4). One row per
 * customer who has ordered at the depot (CANCELLED excluded). name/phone snapshot
 * comes from that customer's latest order at the depot — the WA follow-up target.
 */
export interface DepotCustomerAggregate {
  customerId: string;
  name: string | null;
  phone: string | null;
  orderCount: number;
  totalSpent: number;
  firstOrderAt: Date | null;
  lastOrderAt: Date | null;
}

/**
 * Activity-based segment conditions over the order book (Phase 4c, design 21d).
 * Every condition is AND-combined; distinct customers matching them all are counted.
 * `tier` is NOT here — it is owned by loyalty-service and not joinable in order-service.
 */
export interface SegmentConditions {
  /** Last order at-or-after this cutoff (recency = still active). */
  recencyCutoff?: Date;
  /** Last order STRICTLY BEFORE this cutoff (lapsed / at-risk — has ordered, not lately). */
  lapsedCutoff?: Date;
  /** First order at-or-after this cutoff (newly acquired customer). */
  firstOrderCutoff?: Date;
  /** At least this many (non-cancelled) orders (frequency). */
  minOrders?: number;
  /** Has ordered at this depot; also scopes recency/frequency to that depot's orders. */
  depotId?: string;
}

export interface OrderRepository {
  /**
   * PLP-13: of these order ids, the ones that still count as a sale - that is, every status
   * except CANCELLED and VOIDED. Unknown ids are simply absent.
   */
  findCountingIds(ids: readonly string[]): Promise<string[]>;
  /**
   * The next value of the order-number counter, strictly increasing and never repeated.
   *
   * The number used to be six random digits, and `orderNumber` is `@unique` — so a
   * collision was not a cosmetic duplicate, it was a failed insert on a real customer's
   * checkout. At 1,000 orders/day the birthday bound puts that near 40% of days. A
   * Postgres sequence removes the class of bug rather than shrinking its probability:
   * `nextval` is transactional-safe, never hands the same value to two sessions, and
   * costs one round-trip.
   */
  nextOrderSequence(): Promise<number>;
  create(data: CreateOrderData): Promise<OrderRecord>;
  findById(id: string): Promise<OrderRecord | null>;
  /**
   * #34: the narrow read behind the public tracking page. Deliberately its own query, not
   * `findById` plus a filter in the service — `OrderRecord` carries the recipient's name,
   * phone and full address, and a public route must never be one missed field away from
   * handing those to anyone who guesses, or is handed, the link.
   */
  findByTrackingToken(token: string): Promise<PublicTrackingRecord | null>;
  /** HD-4: the order behind a tracking link, with its buyer. Internal readers only. */
  findTrackingSubject(token: string): Promise<TrackingSubject | null>;
  /** The order a previous attempt with this idempotency key already placed, if any (B-13). */
  findByIdempotencyKey(customerId: string, idempotencyKey: string): Promise<OrderRecord | null>;
  /** W14: the counter sale this cashier already rang up under this key, whoever the buyer was. */
  findByCashierIdempotencyKey(cashierId: string, idempotencyKey: string): Promise<OrderRecord | null>;
  /**
   * Writes the fulfilling depot only if the order is still where the caller read it: at
   * `expectedDepotId` (null = still unrouted) and, when given, in one of `allowedStatuses`.
   * A compare-and-set, so two operators routing the same order cannot both win. Null = it
   * had moved since the read and nothing was written.
   */
  assignDepotIf(
    id: string,
    expectedDepotId: string | null,
    allowedStatuses: OrderStatus[] | null,
    depotId: string,
  ): Promise<OrderRecord | null>;
  /**
   * Moves a booked delivery slot (FR-052). A compare-and-set on the status, like every other
   * write that races dispatch: an order that left the allowed statuses since it was read
   * throws StaleOrderStatusError instead of being moved under a courier.
   */
  rescheduleSlot(
    id: string,
    scheduledFor: Date,
    deliveryWindow: string,
    allowedStatuses: OrderStatus[],
  ): Promise<OrderRecord>;
  /**
   * Rewrites the address snapshot only while the order is still at `depotId` and in `status`
   * (compare-and-set), with a history row saying what it was. Throws StaleOrderStatusError
   * when either moved first.
   */
  changeAddressIf(
    id: string,
    depotId: string,
    status: OrderStatus,
    address: DeliveryAddressSnapshot,
    changedBy: string,
    note: string,
  ): Promise<OrderRecord>;
  /** Existing orders only, selected in one query for internal cross-service reporting. */
  findOrderValues(orderIds: string[]): Promise<OrderValue[]>;
  /** Sum of fulfilled (DELIVERED/COMPLETED) order totals for a depot in [from, to). IDR. */
  sumDepotSales(depotId: string, from: Date, to: Date): Promise<number>;
  /**
   * Whether another paid order of the depot reached COMPLETED in [from, before). The 0%
   * commission alert asks this to fire once per depot per day: the answer lives in the
   * database, so a restart (every deploy) cannot forget that today's alert already went.
   */
  completedEarlier(
    depotId: string,
    from: Date,
    before: Date,
    exceptOrderId: string,
  ): Promise<boolean>;
  /**
   * Gallons a depot delivered per LOCAL day in [from, to), bucketed in `tz`.
   *
   * One aggregate query, not `ordersForDepot`: a month of rows is exactly the shape that
   * trips `ReportRangeTooLargeError` at 20.000 orders, and nothing here needs the rows.
   * Days with no delivered gallons are absent from the result, not zero-filled.
   */
  depotDailyGallons(
    depotId: string,
    from: Date,
    to: Date,
    tz: string,
  ): Promise<{ day: string; gallons: number }[]>;
  search(
    query: OrderQuery,
  ): Promise<{ items: OrderRecord[]; total: number; nextCursor: string | null }>;
  /**
   * Orders in any of `statuses` that ENTERED their current status before `before` —
   * candidates for the stale sweep. Oldest first and capped at `limit`, so one tick cannot
   * try to load an unbounded backlog; the next tick continues where this one stopped
   * (audit H-47).
   *
   * B3: "entered", not "was placed". This filtered on `createdAt`, which is the same
   * question only for the CREATED window — an order enters CREATED at the moment it is
   * created. For the CONFIRMED/PREPARING window it is a different question entirely: an
   * order placed 25 hours ago and accepted by the depot ONE MINUTE ago was already past
   * `stalledHours`, so the next tick auto-cancelled it and released its stock out from
   * under a depot that had just started work on it. The longer an order legitimately
   * waited before a depot picked it up, the more certain it was to be killed the instant
   * the depot did.
   *
   * D1: with `exemptSubscriptions` (the default), orders carrying a `subscriptionId` are
   * never candidates. Both sweep windows read "nobody is going to act on this", and that is
   * false for a scheduled delivery: there is no customer at a keyboard to confirm it, and
   * payment is direct to the depot, so unpaid is its normal state. Excluding in the query
   * covers both windows at once and keeps a backlog of scheduled orders from eating the
   * `limit` budget. Pass `false` — the `subscriptionSweepExempt` kill switch — to restore
   * the pre-D1 behaviour.
   */
  findStaleIn(
    statuses: OrderStatus[],
    before: Date,
    limit?: number,
    exemptSubscriptions?: boolean,
  ): Promise<OrderRecord[]>;
  /**
   * Keyset-paginated COMPLETED orders ordered by (createdAt asc, id asc), for the
   * recommendation-service rebuild feed. `cursor` is opaque (the id of the first
   * not-yet-returned row from a prior page) — `null` starts from the beginning.
   * `nextCursor` is the id of the row just past `limit`, or `null` on the last page.
   */
  findCompletedPage(
    cursor: string | null,
    limit: number,
  ): Promise<{ orders: OrderRecord[]; nextCursor: string | null }>;
  /**
   * Customers whose most-recent order predates `cutoff` (candidates for a "time to
   * refill" nudge, spec 5h). One row per customer — the latest order's phone + name.
   */
  findReorderReminderTargets(
    cutoff: Date,
    limit: number,
  ): Promise<{ customerId: string; phone: string; recipientName: string }[]>;
  /**
   * Delivered orders that are due a "how was it?" request: delivered at least `settledBefore`
   * ago (so the water has actually been drunk from, not just dropped off), no longer ago than
   * `notBefore` (a nudge weeks late reads as spam), never asked, never rated, not a counter
   * sale, and with a real customer to ask. Oldest first, bounded.
   */
  findReviewRequestTargets(
    settledBefore: Date,
    notBefore: Date,
    limit: number,
  ): Promise<ReviewRequestTarget[]>;
  /**
   * Marks one order as asked. True only for the caller that set it — a concurrent round finds
   * it already claimed and gets false, so the customer is asked once.
   */
  claimReviewRequest(orderId: string, at: Date): Promise<boolean>;
  /** Persist a customer's review of an order (one per order). */
  createReview(data: CreateReviewData): Promise<OrderReviewRecord>;
  /** The review for an order, or null if not yet rated. */
  findReviewByOrderId(orderId: string): Promise<OrderReviewRecord | null>;
  /** Mean rating over the given orders (courier weekly performance, design 4c). */
  avgRatingForOrders(orderIds: string[]): Promise<RatingSummary>;
  /**
   * Atomically move the order to `status` and append a history row. Sets driverName /
   * driverPhone (at DRIVER_ASSIGNED) and estimatedArrivalAt (at ON_DELIVERY) when given —
   * each is written only when non-null, so a later transition never clobbers a snapshot.
   */
  /**
   * Moves an order to `status`, but only from the `from` it was read at (H-4).
   *
   * The compare-and-set is the whole point: the legality check runs against a row read
   * moments earlier, and two staff — or a courier and the stall sweep — acting together
   * would otherwise both pass it and both write, running the completion fan-out twice.
   * A caller that loses gets StaleOrderStatusError, not a silent overwrite.
   */
  applyStatus(
    id: string,
    from: OrderStatus,
    status: OrderStatus,
    changedBy: string | null,
    note: string | null,
    driverName?: string | null,
    driverPhone?: string | null,
    estimatedArrivalAt?: Date | null,
    /**
     * Side effects this transition earns, written in the SAME transaction as it (H-10).
     * That is the whole point: an order cannot end up COMPLETED without the stock consume
     * and the owner credit being owed somewhere durable.
     */
    outbox?: OutboxWrite[],
    /** Courier identity, written with the name at DRIVER_ASSIGNED (HD-6 A5). */
    driverId?: string | null,
    /**
     * The empties the customer handed back, written with the handover that completes a
     * pick-up order — in the SAME compare-and-set as the status, so a double tap cannot
     * leave a count without the completion it belongs to.
     */
    emptiesReturned?: number | null,
  ): Promise<OrderRecord>;
  /**
   * Append a history row WITHOUT moving the order.
   *
   * For facts about an order that are not transitions — "this was priced from the catalog
   * because the depot was unreachable". Reusing `applyStatus` would work, but the timeline
   * is read by staff, and a repeated status entry reads as something having happened twice.
   */
  appendNote(id: string, status: OrderStatus, changedBy: string, note: string): Promise<void>;
  /**
   * Reverses a counter sale: stamps VOIDED with the reason and appends the history row.
   *
   * Its own method rather than a status transition — VOIDED is deliberately not an edge out
   * of COMPLETED, or every delivered order could be voided past the refund queue. Guarded
   * on the current status so a double-void writes nothing.
   */
  voidWalkIn(
    id: string,
    reason: string,
    changedBy: string,
    at: Date,
    outbox?: OutboxWrite[],
  ): Promise<OrderRecord>;
  /**
   * Revenue/order counts bucketed by day or month (CANCELLED excluded). FR-095/096.
   *
   * `tz` is the business zone the bucket is cut in — required, not defaulted: the columns
   * are naive UTC timestamps, so a caller that forgets it reports every order between
   * midnight and 7am on the previous day (C2).
   */
  salesSeries(
    granularity: 'daily' | 'monthly',
    range: ReportRange,
    tz: string,
    depotIds?: readonly string[],
  ): Promise<SalesBucket[]>;
  /**
   * Highest-spending customers in the window (CANCELLED excluded). FR-097.
   *
   * `depotIds` narrows the report to a set of depots. Omitted means the whole network, which
   * is what a head-office caller asks for; a depot-scoped caller must never reach this
   * without it — see the note on the controller.
   */
  topCustomers(
    range: ReportRange,
    limit: number,
    depotIds?: readonly string[],
  ): Promise<CustomerSales[]>;
  /** Highest-revenue depots in the window (null depot & CANCELLED excluded). FR-098. */
  topDepots(range: ReportRange, limit: number, depotIds?: readonly string[]): Promise<DepotSales[]>;
  shippingByDepot(range: ReportRange, depotIds?: readonly string[]): Promise<DepotShipping[]>;
  /** HD-6 H2: per-depot sales for a window `[from, to)`; a depot with no orders is absent. */
  depotSalesSummary(
    range: { from: Date; to: Date },
    depotIds: readonly string[],
  ): Promise<DepotSalesSummary[]>;
  /**
   * HD-AK1b: per depot and local day of `[from, to)`, the first and last order created that day, counted as
   * sales are (neither cancelled nor voided). A depot-day with no such order is absent.
   */
  depotOrderDays(
    range: { from: Date; to: Date },
    depotIds: readonly string[],
    timeZone: string,
  ): Promise<DepotOrderDay[]>;
  /** Refunds settled per depot (null depot excluded) — reconciliation 22a. */
  refundsByDepot(range: ReportRange, depotIds?: readonly string[]): Promise<DepotRefund[]>;
  /**
   * ORD-08: money refunded on the orders of one depot that still COUNT as sales (not CANCELLED
   * or VOIDED - those are already absent from revenue), by order date, half-open `[from, to)`.
   */
  refundedOnSales(depotId: string, range: { from: Date; to: Date }): Promise<number>;
  /**
   * Record the order's refunded TOTAL (payment-service sends the sum over all its refunded
   * payments). An idempotent set that only ever raises the stored total, so a retried or
   * out-of-order notice cannot lower it. Returns the total held before, for the caller to tell
   * what is new.
   */
  recordRefund(orderId: string, amount: number): Promise<number>;
  /**
   * Order health for the insight dashboard (see {@link StatusSummaryRaw}). `depotIds`
   * narrows every read to a set of depots; omitted is the whole network, and an empty set
   * matches nothing.
   */
  statusSummary(range: ReportRange, depotIds?: readonly string[]): Promise<StatusSummaryRaw>;
  /** Orders by weekday-hour and by area (see {@link TimeAreaRaw}). `tz` is the business zone. */
  timeArea(range: ReportRange, tz: string, depotIds?: readonly string[]): Promise<TimeAreaRaw>;
  /** The orders touched most recently, newest first, narrowed to `depotIds` when given. */
  recentActivity(limit: number, depotIds?: readonly string[]): Promise<RecentActivityRow[]>;
  /** Average rating per depot (orders in-window that have a review), 14d. */
  ratingByDepot(range: ReportRange, depotIds?: readonly string[]): Promise<DepotRating[]>;
  /**
   * One depot's ratings detail: average, count, star distribution, and the most recent
   * reviews (design 14b). Reviews are joined to their parent order for depot + createdAt
   * scoping (OrderReview has no depotId of its own).
   */
  depotRatings(depotId: string, range: ReportRange): Promise<DepotRatingsDetail>;
  /**
   * Revenue per product in the window (CANCELLED excluded), highest first (22b).
   * `depotIds` narrows it to a set of depots; omitted is the whole network (head office).
   */
  revenueByProduct(
    range: ReportRange,
    limit: number,
    depotIds?: readonly string[],
  ): Promise<ProductRevenue[]>;
  /**
   * Retention cells: for each first-order cohort month, distinct customers still
   * ordering `monthIndex` months later (CANCELLED excluded). The service pivots
   * these into per-cohort retention rows (22b). `depotIds` narrows it to a set of depots:
   * a customer is then filed by their first order AT those depots.
   */
  retentionCohort(
    range: ReportRange,
    tz: string,
    depotIds?: readonly string[],
  ): Promise<RetentionCell[]>;
  /** One customer's lifetime revenue/order-count/first-last dates (17e). */
  customerLifetime(customerId: string): Promise<CustomerLifetime>;
  /** Per-customer order aggregates for a depot's CRM lifecycle (Fase 4, CANCELLED excluded). */
  depotCustomerAggregates(depotId: string): Promise<DepotCustomerAggregate[]>;
  /**
   * Distinct customers reachable for a broadcast (design 10d) — anyone with a
   * non-cancelled order (every order carries a phone). Scoped to one depot when given.
   */
  audienceReach(depotId?: string): Promise<number>;
  /** Distinct customers matching all activity-based segment conditions (design 21d). */
  segmentEstimate(conditions: SegmentConditions): Promise<number>;
  /**
   * The customers that `segmentEstimate` counted, capped at `limit` and ordered by id.
   * crm resolves a broadcast audience through this, so it must answer the same segment
   * the estimate sized — a campaign that reaches fewer people than the screen promised
   * is indistinguishable from one that worked.
   */
  segmentCustomerIds(conditions: SegmentConditions, limit: number): Promise<string[]>;
  /**
   * One narrow row per order in the window, oldest first, INCLUDING cancelled and voided ones
   * (the status column says which). Backs the ORDERS_DETAIL scheduled report; `limit` is a
   * hard cap and the caller asks for one more than it shows to learn whether it cut anything.
   */
  ordersForTable(range: ReportRange, limit: number): Promise<OrderTableRow[]>;
  /**
   * Per depot: how many of the window's buyers placed their first-ever order inside it and how
   * many had ordered before, with the window's own order count and revenue. Voided, cancelled
   * and phone-less walk-in orders are out, like every other customer report.
   */
  newVsRepeatByDepot(range: ReportRange, limit: number): Promise<NewVsRepeatRow[]>;
  /**
   * Every order (INCLUDING cancelled) for one depot within the range, oldest first.
   * Backs the depot daily/weekly composites (design 2d/7d) — the service partitions
   * cancelled vs live itself (orders/revenue exclude cancelled; failed counts them).
   */
  ordersForDepot(depotId: string, range: ReportRange): Promise<OrderRecord[]>;
  /**
   * Counter sales for one depot grouped by the cashier who rang them, voided sales excluded
   * (a reversed sale did not happen — the same rule every revenue figure here follows).
   *
   * One aggregate, not `ordersForDepot` plus a loop: the cashier is not on `OrderRecord`, and
   * a day of rows hauled into memory to be counted by a column the database can count is the
   * shape the rest of this file already refuses.
   */
  cashierSalesForDepot(depotId: string, range: ReportRange): Promise<CashierSales[]>;
  /**
   * The cashier's note for each of these orders that has one (orders without a note are
   * absent). Separate from the order read on purpose: see `CreateOrderData.counterNote`.
   */
  counterNotesFor(orderIds: readonly string[]): Promise<Map<string, string>>;
  /**
   * HD-6 (#24-A): the empties the cashier recorded on a counter sale, or null when none were
   * asked. Not on `OrderRecord` for the reason `emptiesReturned` never was (see
   * `CreateOrderData`): this is its one reader besides the refill report.
   */
  emptiesReturnedFor(orderId: string): Promise<number | null>;
  /**
   * How many buyers each cashier at this depot sold to FOR THE FIRST TIME in the range — a
   * sale to a customer with no earlier order (voided and cancelled ones do not count as
   * earlier). The anonymous sentinel is not a buyer. A voided first sale still counts for the
   * cashier: selling to a made-up number and voiding it must not hand the promo out again.
   *
   * Feeds both the daily-cap check at the counter and the cashier column of the daily report,
   * so the number the owner reads is the number the cap enforced.
   */
  firstTimeBuyersByCashier(depotId: string, range: ReportRange): Promise<CashierFirstBuyers[]>;
  /**
   * #27: counter sales classified by whether the buyer handed over an empty galon AT the
   * sale — refill (every galon exchanged), beli (none exchanged), or partial (some but not
   * all). Only sales where the cashier was asked (`emptiesReturned` not null) count; a
   * delivery order or a sale from before this column existed is neither, not "beli".
   */
  refillSplitForDepot(depotId: string, range: ReportRange): Promise<RefillSplit>;
  /**
   * J12: a named set of customers' orders in a window, across every depot.
   *
   * Bounded by the id set the caller passes — the depot's own agen registry — so this is
   * not an unbounded scan wearing a different name. It exists because an agen's attainment
   * is about the agen: gallons they took from a sibling depot are still gallons they took.
   */
  ordersForCustomers(customerIds: string[], range: ReportRange): Promise<OrderRecord[]>;
}
