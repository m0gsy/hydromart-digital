// Mirrors the backend API contracts consumed through the gateway. Kept flat and
// hand-written (no codegen) — the surface the customer app touches is small.

export type OrderStatus =
  | 'CREATED'
  | 'CONFIRMED'
  | 'PREPARING'
  | 'DRIVER_ASSIGNED'
  | 'PICKED_UP'
  | 'ON_DELIVERY'
  | 'DELIVERED'
  | 'COMPLETED'
  | 'CANCELLED'
  /** A counter sale reversed at the till the same day. Distinct from CANCELLED: that is an
   * order that never happened, this is one that happened and was undone. */
  | 'VOIDED';

export type PaymentMethod = 'CASH' | 'TRANSFER' | 'QRIS' | 'EWALLET' | 'VA';
export type PaymentStatus = 'PENDING' | 'PAID' | 'FAILED' | 'CANCELLED' | 'REFUNDED';
export type OtpPurpose = 'REGISTRATION' | 'LOGIN';

export interface Customer {
  id: string;
  phone: string;
  email: string | null;
  fullName: string | null;
  role: string;
  status: string;
  avatarUrl: string | null;
  assignedDepotId?: string | null;
  // STAFF_DEPOT-only vehicle info (null for customers / non-vehicle staff).
  vehicleType?: string | null;
  plateNumber?: string | null;
  createdAt: string;
  // Capabilities this account holds under the CURRENT matrix, computed server-side and
  // sent with the session + /auth/me. Absent on staff-listing rows, which describe
  // someone else's account rather than the caller's.
  capabilities?: string[];
  // How many depots the role reaches, as the server enforces it. Sent with `capabilities`.
  roleScope?: 'LOCKED' | 'RESOLVED' | 'GLOBAL';
}

export interface DepotTeamReport {
  from: string;
  to: string;
  couriers: {
    driverId: string;
    /** The courier's name from the server; absent or null on an older server or an unnamed account. */
    courierName?: string | null;
    delivered: number;
    onTimeRate: number;
    failed: number;
    rating: number | null;
  }[];
  operators: {
    operatorId: string;
    /** Who verified the deposits; absent or null on an older server or an unnamed account. */
    operatorName?: string | null;
    verifiedSettlements: number;
    varianceIdr: number;
  }[];
}

// SEC-4: the access/refresh tokens now live in httpOnly cookies the gateway sets and
// reads — JS never sees them. The client-visible session is just the cached profile;
// the cookie is the real credential (validated on every request server-side).
/**
 * PAR-16: one signed-in device, as `GET /auth/api/v1/sessions` returns it. Named for what
 * it is on screen — `Session` was already taken by the token bundle sign-in returns.
 */
export interface DeviceSession {
  id: string;
  /** CA-3-57: rotation family — compare against `currentSessionFamily()`. */
  familyId?: string;
  createdAt: string;
  expiresAt: string;
  ipAddress: string | null;
  userAgent: string | null;
}

/** One consent decision as it was recorded (UU PDP evidence, oldest first). */
export interface ConsentHistoryEntry {
  id: string;
  purpose: string;
  granted: boolean;
  documentVersion: string;
  source: string;
  recordedAt: string;
}

export interface Session {
  customer: Customer;
  /**
   * CA-3-57: the rotation family this session belongs to, so the devices list can mark the
   * caller's own row. Optional — an older gateway build answers without it, and the list
   * then marks nothing rather than marking the wrong row.
   */
  familyId?: string;
}

export interface OtpChallenge {
  /**
   * AUTH-3: which flow the code belongs to. Login no longer 404s a number with no account —
   * that answer told anybody who asked whether a phone banks here — so the server says
   * which door it opened instead of the client inferring it from an error.
   *
   * Optional so an older gateway still parses; absent reads as LOGIN, which is what the
   * screen assumed before.
   */
  purpose?: 'LOGIN' | 'REGISTRATION';
  phoneMasked: string;
  expiresInSeconds: number;
  /**
   * E4: how long the server will refuse another code. The client used to hold its own
   * copy of this number, guessed it as 30 against a server enforcing 60, and refused
   * nothing while the server 429'd the first honest retry. Optional so an older gateway
   * still parses; the screens fall back to the same default the server ships with.
   */
  resendCooldownSeconds?: number;
  /**
   * True when the SMS gateway had not answered by the time the server replied. The
   * code is valid and probably arriving, so the screen says "sedang dikirim" rather
   * than claiming it is already there. Optional so an older gateway still parses.
   */
  deliveryPending?: boolean;
}

export interface Product {
  id: string;
  /** The depot whose own product it is. Null or absent = the network's, sold everywhere. */
  depotId?: string | null;
  categoryId: string | null;
  name: string;
  sku: string;
  description: string | null;
  unit: string;
  /** Fill volume in millilitres (19000 = 19L). Null = unmeasured, not zero litres. */
  volumeMl: number | null;
  /** Refillable galon line: drives the per-galon delivery fee and gallon counts. */
  isGallon: boolean;
  basePrice: number;
  imageUrl: string | null;
  /** Additional gallery images beyond the primary imageUrl. Gallery = [imageUrl, ...images]. */
  images: string[];
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

/** A ranked product suggestion (reorder / related / trending rails). */
export interface Recommendation {
  productId: string;
  name: string;
  sku: string;
  unit: string;
  /** Units sold; only the staff route sends it. */
  score?: number;
  /** Reorder rail only (flow 7c): units on the customer's latest order of it. */
  lastQuantity?: number;
}

/** A catalog category (public /products/categories). */
export interface Category {
  id: string;
  name: string;
  slug: string;
  sortOrder: number;
  active: boolean;
  /** CA-2-53: the version a form edits against. Absent on the public list. */
  updatedAt?: string;
}

/** A marketing banner shown on the customer Home (public /vouchers/promotions). */
export interface Promotion {
  id: string;
  /** The depot whose own banner it is. Null or absent = the network's. */
  depotId?: string | null;
  title: string;
  subtitle: string | null;
  imageUrl: string | null;
  ctaLabel: string | null;
  ctaHref: string | null;
  voucherCode: string | null;
  sortOrder: number;
  active: boolean;
  startsAt: string | null;
  endsAt: string | null;
  /** CA-2-53: the version a form edits against. */
  updatedAt: string;
}

export interface PromotionPayload {
  title: string;
  subtitle?: string | null;
  imageUrl?: string | null;
  ctaLabel?: string | null;
  ctaHref?: string | null;
  voucherCode?: string | null;
  sortOrder?: number;
  active?: boolean;
  startsAt?: string | null;
  endsAt?: string | null;
}

export interface PromotionAnalytics {
  promotionId: string;
  title: string;
  voucherCode: string | null;
  totalUses: number;
  usesLast7Days: number;
  totalSavingsIdr: number;
  affectedOrderIds: string[];
  affectedOrderCount: number;
  grossAffectedOrderValueIdr: number | null;
  dailyUses: { day: string; uses: number }[];
  // `customerName` is null (or absent on an older server) when the viewer's role may not see
  // customer names; the screen then says "customer no. N".
  topCustomers: {
    customerId: string;
    customerName?: string | null;
    uses: number;
    savingsIdr: number;
  }[];
  orderValueSource: 'ok' | 'unavailable' | 'not_applicable';
}

export type PromoRuleKind =
  | 'SPECIAL_PRICE'
  | 'BUY_X_GET_Y'
  | 'SHIPPING_DISCOUNT'
  | 'PERCENTAGE_OFF'
  | 'ORDER_DISCOUNT'
  | 'BUNDLE_GIFT';
export type PromoRuleChannel = 'APP' | 'COUNTER';

export interface PromoRule {
  id: string;
  name: string;
  kind: PromoRuleKind;
  depotId: string | null;
  productId: string | null;
  categoryId: string | null;
  specialPrice: number | null;
  buyQty: number | null;
  getQty: number | null;
  shippingFeeOverride: number | null;
  percentOff: number | null;
  minSubtotal: number | null;
  discountAmount: number | null;
  giftProductId: string | null;
  firstOrderOnly: boolean;
  validFrom: string | null;
  validUntil: string | null;
  daysOfWeek: number[];
  startTime: string | null;
  endTime: string | null;
  minQty: number;
  maxQty: number | null;
  channels: PromoRuleChannel[];
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

/** How often a promo rule has actually fired (promo-rules/usage). A rule that never did is absent. */
export interface PromoRuleUsage {
  promoRuleId: string;
  /** Distinct orders the rule applied to. */
  orders: number;
  /** Rupiah the rule took off. */
  totalDiscount: number;
  lastAppliedAt: string | null;
}

/**
 * A rule's usage plus the value of the orders it was applied to (promo-rules/usage-value).
 * The value covers the rule's most recent sampled orders only: `valuedOrders` of `orders`.
 * `grossOrderValue` is null when order-service could not be read — unknown, never zero. It is
 * the total of orders that used the promo, not revenue the promo caused.
 */
export interface PromoRuleValueUsage extends PromoRuleUsage {
  valuedOrders: number;
  valuedDiscount: number;
  grossOrderValue: number | null;
  valueSource: 'ok' | 'unavailable';
}

/** The answer to promo-rules/simulate: the same shape the checkout's promo quote uses. */
export interface PromoSimulation {
  lines: {
    productId: string;
    appliedRuleIds: string[];
    unitPriceAfter: number;
    freeQty: number;
    lineTotal: number;
  }[];
  shippingAppliedRuleId: string | null;
  shippingFeeOverride: number | null;
  orderDiscountRuleId: string | null;
  orderDiscountAmount: number;
  gifts: { promoRuleId: string; productId: string; quantity: number; triggerProductId: string }[];
}

export interface PromoRulePayload {
  name: string;
  kind: PromoRuleKind;
  depotId?: string | null;
  productId?: string | null;
  categoryId?: string | null;
  specialPrice?: number | null;
  buyQty?: number | null;
  getQty?: number | null;
  shippingFeeOverride?: number | null;
  percentOff?: number | null;
  minSubtotal?: number | null;
  discountAmount?: number | null;
  giftProductId?: string | null;
  firstOrderOnly?: boolean;
  validFrom?: string | null;
  validUntil?: string | null;
  daysOfWeek?: number[];
  startTime?: string | null;
  endTime?: string | null;
  minQty?: number;
  maxQty?: number | null;
  channels?: PromoRuleChannel[];
  active?: boolean;
  /** CA-2-53: sent only on PATCH, equal to the row's `updatedAt` as last read — the server
   *  rejects the write (409) if the row moved since. Never sent on create. */
  seenUpdatedAt?: string;
}

/** A depot annotated with distance from the user's location (public /depots/nearby). */
export interface NearbyDepot {
  id: string;
  code: string;
  name: string;
  address: string;
  city: string;
  province: string;
  lat: number;
  lng: number;
  serviceRadiusKm: number;
  deliveryFee: number;
  minOrderAmount: number | null;
  /** L2.3: whether this depot can be paid that way — never where the money goes. */
  acceptsTransfer?: boolean;
  acceptsQris?: boolean;
  /** "Ambil sendiri": a customer may order here and collect it at the counter. Absent = not offered. */
  acceptsPickup?: boolean;
  /** Great-circle km from the queried point, nearest first. */
  distanceKm: number;
  /** True when distanceKm <= serviceRadiusKm (depot delivers to the point). */
  withinService: boolean;
  /** Weekly hours incl. the optional midday break; absent = never configured (= open). */
  operatingHours?: Record<string, DepotHours>;
  holidays?: DepotHoliday[];
  /** HD-14: the depot is on a quality hold (no reason ever reaches here). Absent = not held. */
  qualityHold?: { active: boolean; since: string | null };
}

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}

export interface CartLine {
  productId: string;
  productName: string;
  sku: string;
  unit: string;
  unitPrice: number;
  /** Without the depot's price cut of the day: what a voucher order pays. Absent on an older API. */
  normalUnitPrice?: number;
  quantity: number;
  lineTotal: number;
  /** Catalog flag delivery is charged on — see `galonQuantity` in lib/pricing.ts. */
  isGallon: boolean;
  /** Catalogue category, for pricing a category-scoped voucher. Absent on an older API. */
  categoryId?: string | null;
  /** The catalogue photo, so the basket shows what the shop showed. Null = none. */
  imageUrl: string | null;
}

/**
 * A4: what the agen is let off on THIS basket, decided by the server with the same
 * function that bills it. The screen used to derive `isReseller` itself and then admit it
 * could not compute the number ("dihitung saat pesan"), because the flat SOP price applies
 * per galon line and excludes wholesale-band lines — neither of which the cart carried.
 */
export interface CartReseller {
  /** False when the agen is registered at a different depot than the one selling (A9). */
  applies: boolean;
  discountPct: number;
  flatGallonPriceIdr: number;
  /** Rupiah off this basket; null when these are catalog prices, so no honest number exists. */
  discount: number | null;
}

/** What the automatic promo rules take off this basket; checkout applies the same ones. */
export interface CartPromo {
  /** Subtotal after promos. */
  subtotal: number;
  /** Rupiah off, already reflected in `subtotal`. */
  savings: number;
  lines: { productId: string; unitPriceAfter: number; freeQty: number }[];
  shippingFeeOverride: number | null;
  /** ORDER_DISCOUNT: rupiah off the goods, on top of `savings`. Absent on an older API. */
  orderDiscount?: number;
  /** BUNDLE_GIFT: free products the basket earns (named, summed per product). */
  gifts?: { productId: string; productName: string; quantity: number }[];
}

export interface Cart {
  items: CartLine[];
  subtotal: number;
  /** The depot this cart was priced for, or null when none was sent. */
  depotId: string | null;
  /** `CATALOG` = these are catalog base prices, NOT the depot's own. Never assume DEPOT. */
  pricingBasis: 'DEPOT' | 'CATALOG';
  reseller: CartReseller | null;
  /**
   * CA-3-23: lines the server dropped because the product is delisted or gone. Empty
   * almost always. Optional here because an older API answers without it.
   */
  removed?: CartRemovedLine[];
  /** Null/absent when no promo applies (or an older API answers without it). */
  promo?: CartPromo | null;
}

/** A cart line that can no longer be sold. `productName` is null when the product is gone. */
export interface CartRemovedLine {
  productId: string;
  productName: string | null;
  quantity: number;
}

export interface DeliveryAddress {
  recipientName: string;
  phone: string;
  addressLine: string;
  city: string;
  province?: string | null;
  postalCode?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  notes?: string | null;
}

/** A saved delivery address from the customer's address book. */
/*
 * `province` and `postalCode` are optional: the delivery-address form stopped asking
 * for them. Both columns remain in the database and old addresses keep their values,
 * so anything rendering a historical order still prints what was captured then.
 */
export interface Address {
  id: string;
  label: string;
  recipientName: string;
  phone: string;
  addressLine: string;
  city: string;
  province?: string | null;
  postalCode: string | null;
  latitude: number | null;
  longitude: number | null;
  /** Metres of possible error of a GPS pin; null when unknown (typed, older, or not GPS). */
  pinAccuracyM?: number | null;
  pinSource?: 'GPS' | 'MANUAL' | 'STAFF' | 'IMPORT' | 'COURIER' | null;
  notes: string | null;
  isPrimary: boolean;
}

export interface OrderItem {
  id: string;
  productId: string;
  productName: string;
  sku: string;
  unit: string;
  /** A refillable galon line: the count an "ambil sendiri" handover accepts empties against. */
  isGallon?: boolean;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
}

export interface OrderStatusEvent {
  status: OrderStatus;
  changedBy: string | null;
  note: string | null;
  createdAt: string;
}

/**
 * Delivery timing a depot offers, straight from its settings. The express surcharge here
 * is the one the order is charged — checkout holds no prices of its own.
 */
export interface DeliveryOptions {
  slots: string[];
  expressEnabled: boolean;
  expressFee: number;
  expressEtaMinMinutes: number;
  expressEtaMaxMinutes: number;
  /** Local days (`YYYY-MM-DD`) within the booking horizon on which the depot is shut. */
  closedDates?: string[];
  /** Hours an accepted "ambil sendiri" order is held before it is cancelled (order-service `stalledHours`). */
  pickupHoldHours?: number;
}

export interface Order extends DeliveryAddress {
  /** The cashier's own note on a counter sale. Staff routes only; a customer never receives it. */
  counterNote?: string | null;
  /** The cashier who rang a counter sale; null on legacy rows. Staff list only. */
  cashierId?: string | null;
  id: string;
  orderNumber: string;
  /** #34: the public "lacak pesanan" link's key. Null for an order placed before it existed. */
  trackingToken: string | null;
  customerId: string;
  depotId: string | null;
  status: OrderStatus;
  subtotal: number;
  deliveryFee: number;
  discount: number;
  total: number;
  items: OrderItem[];
  history: OrderStatusEvent[];
  reviewed: boolean;
  /** Cash sale recorded at the depot counter — no courier, no delivery fee. */
  isWalkIn: boolean;
  /**
   * The customer collects it at the depot ("ambil sendiri", or a pick-up rung up at the counter):
   * no courier, no delivery fee, and a shorter status road. Absent on a server that predates it.
   */
  isPickup?: boolean;
  /** WhatsApp ordering: how a WhatsApp order is paid; null (or absent) for every other order. */
  waPaymentMethod?: 'CASH' | 'QRIS' | null;
  /** C6: when a counter sale was reversed, and why. Both were written and neither was
   *  ever readable, so a reversal left no trace anybody could look at. */
  voidedAt?: string | null;
  voidReason?: string | null;
  /**
   * B1: staff queue only. Whether the server will let depot staff close this DELIVERED
   * order by hand right now — it depends on a per-depot setting, so the server answers it
   * and this screen reflects the answer instead of re-deriving one. Absent reads as no.
   */
  staffCanComplete?: boolean;
  /**
   * B5: the delivery time-window the customer chose at checkout. Written by checkout,
   * stored by order-service, returned by its own response DTO — and then absent from THIS
   * type, so no screen in the app could read it. The depot scheduling the run and the
   * courier holding the box were both flying blind on a choice the customer had made and
   * been shown a confirmation for.
   */
  deliveryWindow?: string | null;
  /** FR-036: the real instant the booked delivery slot starts (null: no day was booked). */
  scheduledFor?: string | null;
  /** FR-034: the PPN portion already inside `total` (0 / absent when none was recorded). */
  taxAmount?: number;
  /** The PPN percent `taxAmount` was taken at. */
  taxPercent?: number | null;
  /** The landmark (patokan) the customer wrote for the courier. */
  notes?: string | null;
  driverName: string | null;
  /** Assigned courier's phone (null until DRIVER_ASSIGNED) — lets the customer call the driver. */
  driverPhone: string | null;
  /** Customer-facing ETA ISO string (null until ON_DELIVERY), set by delivery-service. */
  estimatedArrivalAt: string | null;
  /**
   * When the order last changed STATUS — not when the row was last written.
   *
   * Optional here on purpose: the column has been written on every transition since the SLA
   * sweep needed it, but only started reaching this read model one release ago, so a client
   * that outlives a rollback must not crash on its absence.
   */
  statusChangedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type SubscriptionFrequency = 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY';
export type SubscriptionStatus = 'ACTIVE' | 'PAUSED' | 'CANCELLED';

// Recurring galon subscription (spec 7b).
export interface Subscription {
  id: string;
  customerId: string;
  productId: string;
  productName: string;
  unit: string;
  quantity: number;
  frequency: SubscriptionFrequency;
  status: SubscriptionStatus;
  nextDeliveryAt: string;
  /**
   * D3: the delivery address snapshot the sweep routes from. The API has always returned
   * it; the client simply did not know it existed — so a plan whose address has no map pin
   * showed "Aktif" forever while delivering nothing, and the screen had no way to say why.
   */
  latitude: number | null;
  longitude: number | null;
  /**
   * K1.9: the rest of that same snapshot. The card could say a plan was unroutable and
   * still could not say WHERE it was going, which is the first thing anybody asks before
   * moving it.
   */
  addressLine: string;
  createdAt: string;
  updatedAt: string;
}

// Customer's rating of an order (spec 7c).
export interface OrderReview {
  id: string;
  orderId: string;
  customerId: string;
  rating: number;
  aspects: string[];
  comment: string | null;
  tipAmount: number;
  createdAt: string;
}

export interface Payment {
  id: string;
  orderId: string;
  customerId: string;
  method: PaymentMethod;
  status: PaymentStatus;
  amount: number;
  reference: string | null;
  instruction: string | null;
  /** K2.1: the receipt the payer uploaded, or null when there is none (see the port). */
  proofUrl: string | null;
  // COD only (design 7a): cash tendered + change given back, set on confirm.
  cashReceived?: number | null;
  changeGiven?: number | null;
  /** HQ refund-approval state and the refund itself — what the customer is told about it. */
  refundApproval?: RefundApproval;
  /** The 1-3 working-day refund promise falls due here; null for older rows. */
  refundDueAt?: string | null;
  refundedAmount?: number | null;
  refundedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

/* ---------- Release 2: loyalty, vouchers, referrals ---------- */

export type MembershipTier = 'REGULAR' | 'SILVER' | 'GOLD' | 'PLATINUM';
export type PointsTxnType = 'EARN' | 'EXPIRE' | 'ADJUST' | 'REWARD' | 'REDEEM';

export interface LoyaltyAccount {
  customerId: string;
  tier: MembershipTier;
  pointsBalance: number;
  lifetimePoints: number;
  discountRate: number;
}

export interface TierBenefit {
  tier: MembershipTier;
  threshold: number;
  discountRate: number;
}

export interface PointsTransaction {
  id: string;
  type: PointsTxnType;
  points: number;
  orderId: string | null;
  reason: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export interface VoucherQuote {
  code: string;
  /**
   * FREE_SHIPPING was missing here while promo-service has always been able to return it, so
   * the checkout summary folded a delivery waiver into the goods discount and capped it at the
   * subtotal. It discounts the ongkir instead — see the split in app/checkout/page.tsx.
   */
  discountType: DiscountType;
  discount: number;
  valid: true;
}

/** A redeemable reward in the points catalog (loyalty /rewards/catalog). */
export interface RewardItem {
  id: string;
  /** The depot that hands it out. Null or absent = the network's, collected at any depot. */
  depotId?: string | null;
  name: string;
  unit: string;
  pointsCost: number;
  imageUrl: string | null;
  /** Remaining stock; null = unlimited. */
  stock: number | null;
  /**
   * PAR-04: false = retired. Absent from `/rewards/catalog`, which only ever returns the
   * live ones — the management list (`/rewards/items`) is where a retired row is visible,
   * and being able to see one is what makes restoring it possible.
   */
  active?: boolean;
  /** CA-2-53: the version a form edits against. Absent on the customer catalogue. */
  updatedAt?: string;
}

/** Result of redeeming points for a reward (loyalty /rewards/redeem). */
export interface RewardRedemption {
  redemptionId: string;
  rewardItemId: string;
  pointsSpent: number;
  /** Spendable balance after the debit. */
  pointsBalance: number;
}

/** UU PDP tahap 1 (item 13). Only PENDING rows can still be decided. */
export type DataSubjectRequestType = 'EXPORT' | 'DELETE' | 'RESTRICT';
export type DataSubjectRequestStatus = 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'REJECTED';

export interface DataSubjectRequest {
  id: string;
  customerId: string;
  /** Account name behind `customerId` (§G-3). Only the staff queue fills it. */
  customerName: string | null;
  /** The requester holds a staff role now; approving erases a working login (queue only). */
  customerIsStaff?: boolean;
  type: DataSubjectRequestType;
  status: DataSubjectRequestStatus;
  reason: string | null;
  requestedAt: string;
  processedBy: string | null;
  processedAt: string | null;
}

/** UU PDP tahap 2. `decidedAt: null` = never asked, which is not the same as refused. */
export type ConsentPurpose = 'TERMS' | 'PRIVACY' | 'MARKETING' | 'AGE_OR_GUARDIAN' | 'RESTRICTION';

export interface ConsentState {
  purpose: ConsentPurpose;
  granted: boolean;
  mandatory: boolean;
  withdrawable: boolean;
  decidedAt: string | null;
  documentVersion: string | null;
}

/**
 * W10. "Do I have to accept anything again?" — the answer for one account.
 *
 * `enforcement` is a single literal on purpose. It is the server saying out loud that it
 * does not act on this: no block, no downgrade, no sign-out. The screen that reads it is
 * held to the same promise, so the field is carried into the client type rather than
 * dropped as noise.
 */
export interface ConsentPending {
  documentVersion: string;
  /** Mandatory purposes still owed. MARKETING never appears — an opt-in is not owed. */
  purposes: ConsentPurpose[];
  mustAccept: boolean;
  enforcement: 'UNENFORCED';
}

/**
 * One account's lag, for the fleet report, read by the PDP desk only. The name, or for a nameless
 * account the masked phone, so the desk can tell the rows apart; never the whole phone. Both are
 * optional because during a deploy the web can meet the older auth-service, which sends neither.
 *
 * The three lists are not exclusive — an account can be behind on TERMS and never have been
 * asked about PRIVACY — and "never asked" is not "refused". Both facts are kept apart here
 * because collapsing them is the exact mistake this data exists to prevent.
 */
export interface ConsentLagCustomer {
  customerId: string;
  customerName?: string | null;
  phoneMasked?: string | null;
  neverAsked: ConsentPurpose[];
  refused: ConsentPurpose[];
  outdated: ConsentPurpose[];
}

export interface ConsentLagTotals {
  population: number;
  /** The only exclusive count. The other three overlap and do NOT sum to `population`. */
  current: number;
  neverAsked: number;
  refused: number;
  outdated: number;
}

export interface ConsentLagReport {
  documentVersion: string;
  totals: ConsentLagTotals;
  items: ConsentLagCustomer[];
  /** Keyset: null on the last page. */
  nextCursor: string | null;
}

export type RedemptionStatus = 'ACTIVE' | 'USED' | 'CANCELLED';

/**
 * A redemption row (loyalty /rewards/redemptions/me and /active). ACTIVE is the only
 * state the customer can still cancel — once staff mark it USED the reward is gone.
 */
export interface RedemptionListItem {
  id: string;
  rewardItemId: string;
  rewardName: string;
  customerId: string;
  /** Chosen collection depot; null on rows made before the question was asked. */
  depotId: string | null;
  pointsSpent: number;
  status: RedemptionStatus;
  usedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
}

/** FREE_UNIT: value = number of free units (whole, 1..99); a product or category scope is required. */
export type DiscountType = 'PERCENTAGE' | 'FIXED' | 'FREE_SHIPPING' | 'FREE_UNIT';

/** An admin voucher record (vouchers GET /vouchers; admin list includes inactive). */
export interface Voucher {
  id: string;
  code: string;
  description: string | null;
  discountType: DiscountType;
  value: number;
  minSpend: number;
  maxDiscount: number | null;
  validFrom: string | null;
  validUntil: string | null;
  usageLimit: number | null;
  perCustomerLimit: number;
  productId?: string | null;
  categoryId?: string | null;
  productIds?: string[];
  /** "Beli N galon": covered units the basket must hold. */
  minUnits?: number | null;
  /** Where it may be spent; null = every depot (head office only). */
  depotId?: string | null;
  /** PUBLIC: anybody with the code. GRANTED: only the customers it is given to. */
  audience?: 'PUBLIC' | 'GRANTED';
  /** Total discount the code may give before it stops; null = no limit. */
  budgetCap?: number | null;
  /** Galon ke-6: only app orders may spend it. */
  appOnly?: boolean;
  /** Auto-grant after this many qualifying app gallons; null = never. */
  grantAfterAppGallons?: number | null;
  usedCount: number;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Create/patch payload for a voucher (vouchers POST/PATCH). `code` is create-only. */
export interface VoucherPayload {
  code?: string;
  description?: string | null;
  discountType?: DiscountType;
  value?: number;
  minSpend?: number;
  maxDiscount?: number | null;
  validFrom?: string | null;
  validUntil?: string | null;
  usageLimit?: number | null;
  perCustomerLimit?: number;
  budgetCap?: number | null;
  /** Item 5 (B): limit the discount to one product OR one category; null/absent = whole order. */
  productId?: string | null;
  categoryId?: string | null;
  productIds?: string[];
  /** "Beli N galon": covered units the basket must hold. */
  minUnits?: number | null;
  active?: boolean;
  /** Where it may be spent; null = every depot. A depot-scoped author must name one of theirs. */
  depotId?: string | null;
  audience?: 'PUBLIC' | 'GRANTED';
  appOnly?: boolean;
  grantAfterAppGallons?: number | null;
}

export type VoucherStatus = 'AVAILABLE' | 'USED' | 'EXPIRED' | 'UPCOMING' | 'SOLD_OUT';

/** A voucher in the customer's wallet (vouchers /vouchers/me). */
export interface MyVoucher {
  code: string;
  description: string | null;
  discountType: DiscountType;
  value: number;
  minSpend: number;
  maxDiscount: number | null;
  validUntil: string | null;
  /** Limited to this product / category; both null or absent = the whole order. */
  productId?: string | null;
  categoryId?: string | null;
  productIds?: string[];
  /** "Beli N galon": covered units the basket must hold. */
  minUnits?: number | null;
  status: VoucherStatus;
}

export type SavedPaymentType = 'CASH' | 'TRANSFER' | 'QRIS' | 'EWALLET' | 'VA';

/** A saved payment instrument (customers /payment-methods). */
export interface SavedPaymentMethod {
  id: string;
  type: SavedPaymentType;
  label: string;
  maskedIdentifier: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SavedPaymentMethodPayload {
  type: SavedPaymentType;
  label: string;
  maskedIdentifier?: string;
  isDefault?: boolean;
}

/** Notification channel preferences (customers /profile/notifications). */
export interface NotificationPreferences {
  customerId: string;
  push: boolean;
  email: boolean;
  whatsapp: boolean;
  /** Per-app fine-grained category mutes (design 7b). Empty = all on. */
  categories: Record<string, boolean>;
  /**
   * K5.3: the language this customer's messages are written in ('id' | 'en').
   *
   * The app's own language lives in this browser; this is the copy the SERVER reads, because
   * WhatsApp and push are rendered by crm-service and it has no browser to ask.
   */
  locale: string;
}

/**
 * Every event crm-service can file, mirroring `NotificationEvent` there.
 *
 * F3: this union was missing five of them — `BROADCAST` most visibly, because a campaign
 * is the one event a customer is guaranteed to see, and it rendered as the literal string
 * `notifications.events.BROADCAST`. The dictionary test asserts both dictionaries name
 * every member, so adding one here fails until it has a title in Bahasa and English.
 */
export type NotificationEvent =
  | 'ORDER_RECEIVED'
  | 'ORDER_CONFIRMED'
  | 'ORDER_ON_DELIVERY'
  | 'ORDER_DELIVERED'
  | 'ORDER_COMPLETED'
  | 'ORDER_CANCELLED'
  // B6: sent when a courier is assigned — the moment BR-006 ends the customer's own right
  // to cancel. B4: sent by delivery-service since reschedule shipped, and refused by crm
  // for want of a member here, so 100% of them were lost.
  | 'ORDER_DRIVER_ASSIGNED'
  | 'DELIVERY_RESCHEDULED'
  | 'CUSTOMER_REGISTERED'
  // O6: addressed to a DEPOT rather than to a buyer — the depot's own "an order arrived".
  | 'DEPOT_ORDER_INCOMING'
  | 'DEPOT_ORDER_RESCHEDULED'
  | 'DEPOT_ORDER_ADDRESS_CHANGED'
  | 'DEPOT_ORDER_CANCELLED'
  | 'DEPOT_PAYMENT_PROOF'
  | 'DEPOT_PAYMENT_UNCONFIRMED'
  | 'SHIFT_REMINDER'
  | 'LOAN_REQUEST_SUBMITTED'
  | 'LOAN_REQUEST_APPROVED'
  | 'LOAN_REQUEST_REJECTED'
  | 'STAFF_BORROW_REQUESTED'
  | 'STAFF_BORROW_APPROVED'
  | 'STAFF_BORROW_REJECTED'
  // Customer-facing events crm has always sent. They were missing here, so their inbox title
  // rendered as the raw dictionary key. test/notification-event-parity guards the list now.
  | 'PHONE_CHANGED'
  | 'RESELLER_DEACTIVATED'
  | 'RESELLER_PRICE_CHANGED'
  | 'SUBSCRIPTION_PAUSED'
  | 'PAYMENT_FAILED'
  | 'PAYMENT_REMINDER'
  | 'REFUND_PROCESSED'
  | 'APPROVAL_REQUESTED'
  // Flow 6b: decisions, to the accounts that may make them (crm APPROVER_CAP_FOR_EVENT).
  | 'COURIER_SETTLEMENT_SUBMITTED'
  | 'PRICE_OVERRIDE_PROPOSED'
  | 'EXPENSE_CLAIM_SUBMITTED'
  | 'EXPENSE_CLAIM_APPROVED'
  | 'EXPENSE_CLAIM_REJECTED'
  | 'REFUND_REQUESTED'
  // AI-5: raised by n8n, to the accounts that may review franchise applications.
  | 'FRANCHISE_APPLICATION_SUBMITTED'
  // HD-12: WhatsApp number 1 near / at a monthly cap, for the accounts that read its cost.
  | 'WA_CAP_WARNING'
  | 'WA_CAP_REACHED'
  // AI-9: the Direksi morning summary, one row per recipient.
  | 'MORNING_SUMMARY'
  // AI-7c: someone asks for AI web access, one row per person who can grant it.
  | 'AI_ACCESS_REQUESTED'
  // HD-18: customer reminders n8n triggers, one row per customer per thing.
  | 'SUBSCRIPTION_TOMORROW'
  | 'POINTS_EXPIRING'
  | 'UNPAID_ORDER'
  // HD-15: depot equipment due for service by days or water volume, one row per recipient.
  | 'MAINTENANCE_DUE'
  // HD-14: a depot permit near expiry / a lab test overdue.
  | 'PERMIT_DUE'
  | 'LAB_TEST_DUE'
  // HD-14: a depot quality hold began or ended, told to staff only.
  | 'QUALITY_HOLD'
  | 'SALES_WEEKLY_REPORT'
  | 'AI_AGENT_FLAG'
  | 'AI_AGENT_CAP'
  | 'AI_AGENT_STOPPED'
  | 'AI_CONTENT_READY'
  | 'AI_AD_READY'
  | 'AI_LEAD_NEW'
  | 'AI_LEAD_REMIND'
  | 'AI_LEAD_ESCALATE'
  | 'AI_CS_NEW'
  | 'AI_CS_REMIND'
  | 'AI_CS_ESCALATE'
  | 'VISIT_FINDING'
  | 'FOLLOW_UP_OVERDUE'
  // HD-23: the monthly royalty bill, one row per franchise owner.
  | 'PARTNER_BILL'
  | 'PARTNER_BILL_VOID'
  | 'VOUCHER_EXPIRING'
  | 'COURIER_DELIVERY_ASSIGNED'
  | 'COURIER_SHIFT_AUTO_CLOSED'
  | 'DELIVERY_SLA_BREACHED'
  | 'STOCK_LOW'
  | 'STOCK_UNTRACKED'
  | 'METER_VARIANCE'
  | 'COURIER_INCIDENT'
  | 'DEPOT_SALES_UPDATE'
  | 'DEPOT_DAY_CLOSED'
  | 'DEPOT_NOT_CLOSED'
  | 'CLOSING_DIGEST'
  | 'POINTS_EARNED'
  // MEMBERSHIP_TIER_UPGRADED (2026-09): the earn that crosses a tier threshold. Sent right
  // after POINTS_EARNED for the same order, from the same order-service completion.
  | 'MEMBERSHIP_TIER_UPGRADED'
  | 'VOUCHER_GRANTED'
  | 'REORDER_REMINDER'
  // Customer-facing, from depot-service's overdue-gallon sweep and order-service's review
  // sweep respectively — shipped 2026-09-28 without an entry in either dictionary, so both
  // rendered as the literal key `notifications.events.…` in real customers' inboxes for a
  // day. The `satisfies` on each dictionary's `events` map (below) makes that class of gap
  // a build failure from here on, the way F3 tried to with a per-event test and could not.
  | 'GALLON_RETURN_REMINDER'
  | 'REVIEW_REQUEST'
  | 'LEAVE_SUBMITTED'
  | 'LEAVE_WAITING_HR'
  | 'LEAVE_APPROVED'
  | 'LEAVE_REJECTED'
  | 'HR_ANNOUNCEMENT'
  | 'PAYSLIP_READY'
  | 'ATTENDANCE_LATE'
  | 'ATTENDANCE_REJECTED'
  | 'HR_BANK_ACCOUNT_CHANGED'
  | 'BROADCAST';

/**
 * The events crm-service files into the STAFF ops feed rather than a customer inbox —
 * mirrors `OPS_EVENTS` in `crm-service/src/domain/notification-event.ts`.
 *
 * F4: the filter chips grouped two of these nine, so seven kinds of alert — an untracked
 * sale, a water-meter variance, the daily sales figure and all four HR events — were
 * reachable by no chip at all. Declared here so a test can assert the map covers it.
 */
export const OPS_EVENTS = [
  'DEPOT_ORDER_INCOMING',
  'DEPOT_ORDER_RESCHEDULED',
  'DEPOT_ORDER_ADDRESS_CHANGED',
  'DEPOT_ORDER_CANCELLED',
  'DEPOT_PAYMENT_PROOF',
  'DEPOT_PAYMENT_UNCONFIRMED',
  'APPROVAL_REQUESTED',
  'COURIER_SETTLEMENT_SUBMITTED',
  'PRICE_OVERRIDE_PROPOSED',
  'EXPENSE_CLAIM_SUBMITTED',
  'EXPENSE_CLAIM_APPROVED',
  'EXPENSE_CLAIM_REJECTED',
  'REFUND_REQUESTED',
  'FRANCHISE_APPLICATION_SUBMITTED',
  'WA_CAP_WARNING',
  'WA_CAP_REACHED',
  'MORNING_SUMMARY',
  'AI_ACCESS_REQUESTED',
  'MAINTENANCE_DUE',
  'PERMIT_DUE',
  'LAB_TEST_DUE',
  'QUALITY_HOLD',
  'SALES_WEEKLY_REPORT',
  'AI_AGENT_FLAG',
  'AI_AGENT_CAP',
  'AI_AGENT_STOPPED',
  'AI_CONTENT_READY',
  'AI_AD_READY',
  'AI_LEAD_NEW',
  'AI_LEAD_REMIND',
  'AI_LEAD_ESCALATE',
  'AI_CS_NEW',
  'AI_CS_REMIND',
  'AI_CS_ESCALATE',
  'VISIT_FINDING',
  'FOLLOW_UP_OVERDUE',
  'PARTNER_BILL',
  'PARTNER_BILL_VOID',
  'COURIER_DELIVERY_ASSIGNED',
  'COURIER_SHIFT_AUTO_CLOSED',
  'DELIVERY_SLA_BREACHED',
  'STOCK_LOW',
  'STOCK_UNTRACKED',
  'METER_VARIANCE',
  'COURIER_INCIDENT',
  'DEPOT_SALES_UPDATE',
  'DEPOT_DAY_CLOSED',
  'DEPOT_NOT_CLOSED',
  'CLOSING_DIGEST',
  'LEAVE_SUBMITTED',
  'LEAVE_WAITING_HR',
  'LEAVE_APPROVED',
  'LEAVE_REJECTED',
  'HR_ANNOUNCEMENT',
  'LOAN_REQUEST_SUBMITTED',
  'LOAN_REQUEST_APPROVED',
  'LOAN_REQUEST_REJECTED',
  'STAFF_BORROW_REQUESTED',
  'STAFF_BORROW_APPROVED',
  'STAFF_BORROW_REJECTED',
  'SHIFT_REMINDER',
  'PAYSLIP_READY',
  'ATTENDANCE_LATE',
  'ATTENDANCE_REJECTED',
  'HR_BANK_ACCOUNT_CHANGED',
] as const satisfies readonly NotificationEvent[];

// A row from the customer's notification feed (crm-service audit trail).
export interface Notification {
  id: string;
  event: NotificationEvent;
  customerId: string | null;
  phone: string;
  message: string;
  status: 'SENT' | 'FAILED';
  error: string | null;
  /**
   * O1: the in-app screen a tap on this row opens, or null when it opens nothing. Written
   * by crm since the release before this one, so older rows carry null and stay plain text.
   */
  destination: string | null;
  createdAt: string;
}

export interface ProfileUpdatePayload {
  fullName?: string;
  email?: string;
}

export interface ReferralCode {
  customerId: string;
  code: string;
  createdAt: string;
}

export interface ReferralSummary {
  code: ReferralCode;
  referrals: unknown[];
  referredCount: number;
  qualifiedCount: number;
  pointsEarned: number;
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/* ---------- CRM broadcast campaigns (staff-facing) ---------- */

export type CampaignStatus =
  | 'DRAFT'
  | 'SENDING'
  | 'SENT'
  | 'COMPLETED_WITH_FAILURES'
  | 'CANCELLED';

// Recipient as sent to POST /campaigns; name feeds the {{name}} template token.
export interface RecipientInput {
  phone: string;
  name?: string;
  customerId?: string;
}

// Attribute segment (FR-087): tier and/or primary-address city. Resolved to
// recipients server-side from customer-service.
export interface CampaignSegment {
  tier?: string;
  city?: string;
}

export type RecipientStatus = 'PENDING' | 'SENT' | 'FAILED';

// One recipient's delivery outcome (crm campaign detail GET).
export interface CampaignRecipient {
  id: string;
  customerId: string | null;
  phone: string;
  name: string | null;
  status: RecipientStatus;
  error: string | null;
  sentAt: string | null;
}

// Full campaign incl. message body + per-recipient report (detail GET).
export interface CampaignDetail extends Campaign {
  messageTemplate: string;
  updatedAt: string;
  recipients: CampaignRecipient[];
}

// List-item shape (no message body / recipients — those come from the detail GET).
export interface Campaign {
  id: string;
  name: string;
  channel: string;
  status: CampaignStatus;
  totalRecipients: number;
  sentCount: number;
  failedCount: number;
  createdBy: string;
  createdAt: string;
  sentAt: string | null;
  /** When a scheduled campaign is due; null = due the moment it is queued. */
  scheduledFor: string | null;
  /** HD-17: AI = a DRAFT the AI web made; a person reviews it and presses Kirim. Absent on older responses. */
  source?: 'STAFF' | 'AI';
  aiReason?: string | null;
}

/* ---------- Operational dashboard (MVP #6, staff-facing) ---------- */

export interface SalesReport {
  granularity: string;
  from: string | null;
  to: string | null;
  buckets: { period: string; orderCount: number; revenue: number }[];
}

/**
 * Order health for a window (`GET reports/status-summary`). What each number counts matters:
 * - `orders` / `revenue`: orders that are neither cancelled nor voided, by the day they were
 *   placed, gross of refunds, unpaid and delivery fees included.
 * - `cancelRate`: cancelled / (orders + cancelled); a voided sale (a cashier's undo) is in
 *   neither. `null` when nothing was placed. `refundRate` is refunded sales / sales.
 * - `live` is what is in flight RIGHT NOW whatever day it was placed; the window does not
 *   apply. `unrouted` is the part with no courier yet.
 */
export interface StatusSummary {
  from: string | null;
  to: string | null;
  window: {
    orders: number;
    revenue: number;
    aov: number | null;
    cancelled: number;
    voided: number;
    completed: number;
    walkIn: number;
    app: number;
    refundedOrders: number;
    refundedAmount: number;
    cancelRate: number | null;
    refundRate: number | null;
    byStatus: Record<string, number>;
  };
  live: { inProgress: number; unrouted: number; byStatus: Record<string, number> };
}

/**
 * Orders by weekday and hour, and by delivery city (GET reports/time-area). Sales only (neither
 * cancelled nor voided), by the day and hour they were PLACED in the business zone.
 * `heat[weekday][hour]` is orders with weekday 0 = Monday .. 6 = Sunday. An order with no city is
 * in no area, so the areas can add up to fewer than `orders`.
 */
export interface TimeAreaReport {
  from: string | null;
  to: string | null;
  orders: number;
  revenue: number;
  heat: number[][];
  byWeekday: { weekday: number; orders: number; revenue: number }[];
  byArea: { area: string; orders: number; revenue: number }[];
  otherAreas: { areas: number; orders: number; revenue: number } | null;
}

/** One line of the recent-activity feed: where an order stands, never who it is for. */
export interface RecentActivity {
  items: {
    id: string;
    orderNumber: string;
    status: string;
    total: number;
    isWalkIn: boolean;
    /** Collected at the depot ("ambil sendiri"). Absent on a server that predates the flag. */
    isPickup?: boolean;
    depotId: string | null;
    updatedAt: string;
  }[];
}

export interface TopCustomers {
  from: string | null;
  to: string | null;
  /** `customerName` is filled by dashboard-service (§G-3); null when the account has none. */
  items: { customerId: string; customerName: string | null; orderCount: number; revenue: number }[];
}

// 22b — revenue share per product (order-service has no category column, so grouping
// is always 'product'; the web labels it "per produk" honestly).
export interface RevenueByProduct {
  grouping: 'product';
  from: string | null;
  to: string | null;
  items: {
    productId: string;
    productName: string;
    orderCount: number;
    revenue: number;
    share: number;
  }[];
}

// 22b — retention grid: rows = first-order-month cohorts, cells = retention ratio (0..1).
export interface RetentionCohort {
  from: string | null;
  to: string | null;
  rows: { label: string; cohortSize: number; cells: number[] }[];
}

// 17e — one customer's lifetime aggregate + recent orders (Customer 360).
export interface CustomerSummary {
  customerId: string;
  orderCount: number;
  revenue: number;
  firstOrderAt: string | null;
  lastOrderAt: string | null;
  recentOrders: {
    id: string;
    orderNumber: string;
    status: string;
    total: number;
    createdAt: string;
  }[];
}

/** `GET vouchers/burn-summary`: rupiah of discount actually spent, in total and per voucher. */
export interface VoucherBurnSummary {
  totalUsed: number;
  byVoucher: Record<string, number>;
}

// 18c — HQ network subscription aggregate. estMonthlyDeliveries is an estimate (no
// rupiah MRR is derivable — subscriptions snapshot no price).
export interface SubscriptionNetworkSummary {
  activeSubscriptions: number;
  activeSubscribers: number;
  estMonthlyDeliveries: number;
  plans: {
    productName: string;
    frequency: 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY';
    subscribers: number;
  }[];
}

/** P3-3: active plans a depot change would re-route (POST subscriptions/admin/reroute-preview). */
export interface SubscriptionReroutePreview {
  affected: number;
  /** Of `affected`, the plans no depot would serve any more. */
  unserved: number;
  moves: { fromDepotId: string | null; toDepotId: string | null; count: number }[];
}

export interface TopDepots {
  from: string | null;
  to: string | null;
  /**
   * `revenue` is `subtotal + ongkir − discount`. `commissionBase` is the goods total before
   * discount — the base payout-service actually charges the franchise cut on (CA-2-09).
   */
  items: { depotId: string; orderCount: number; revenue: number; commissionBase: number }[];
}

export interface DeliverySla {
  from: string | null;
  to: string | null;
  thresholdMinutes: number;
  totalDelivered: number;
  onTime: number;
  breached: number;
  /** null when nothing was delivered in range: show "-", never 0%. */
  slaRate: number | null;
  avgMinutes: number | null;
  /** Median minutes (steady against one very late delivery). Older servers omit it. */
  medianMinutes?: number | null;
  failedCount: number;
}

export interface ExecutiveDashboard {
  from: string | null;
  to: string | null;
  sales: SalesReport | null;
  topCustomers: TopCustomers | null;
  topDepots: TopDepots | null;
  deliverySla: DeliverySla | null;
  sources: { order: 'ok' | 'unavailable'; delivery: 'ok' | 'unavailable' };
}

export type OperationalCogsUncoveredReason =
  'NO_MATCHING_RECEIVED_PO' | 'AMBIGUOUS_ITEM_LABEL' | 'AMBIGUOUS_PO_COST';

export interface OperationalMonthlyPnl {
  /**
   * False when the reader may not see pay figures (payrollRead, owner decision 2026-11-19):
   * payroll and every figure net of it are null BY DESIGN, not unread. Absent = an older server.
   */
  payVisible?: boolean;
  depotId: string;
  month: string;
  from: string;
  to: string;
  reportType: 'OPERATIONAL_MANAGEMENT';
  disclaimer: string;
  revenueIdr: number | null;
  cogsIdr: number | null;
  coveredCogsIdr: number | null;
  grossProfitIdr: number | null;
  payrollIdr: number | null;
  courierCommissionIdr: number | null;
  expenseClaimIdr: number | null;
  refundIdr: number | null;
  /** HD-16: imported fixed costs; null = none entered (belum diisi), and the profit is then without them. */
  fixedCostIdr?: number | null;
  fixedCostStatus?: 'entered' | 'not_entered' | 'unavailable' | 'hidden' | 'partial';
  /** Laba bersih — the one formula (netProfit, @hydromart/platform) the network P&L also uses. */
  netProfitIdr: number | null;
  netMarginPct: number | null;
  /** Deprecated: cash out and gross − cash out, kept for the installed Ops app (≤ v1.15.0). */
  opexIdr: number | null;
  netOperatingProfitIdr: number | null;
  marginPct: number | null;
  costCoverage: {
    amountIdr: number | null;
    coveredAmountIdr: number;
    totalUnits: number;
    coveredUnits: number;
    uncoveredUnits: number;
    status: 'complete' | 'partial';
    valuationMethod: 'LATEST_RECEIVED_DIRECT_PRODUCT_COST';
    uncoveredItems: {
      itemId: string;
      itemType: string;
      label: string;
      units: number;
      reason: OperationalCogsUncoveredReason;
    }[];
  } | null;
  opexCoverage: {
    amountIdr: number | null;
    coveredAmountIdr: number;
    status: 'complete' | 'partial';
    includedEntries: number;
    excludedProcurementAmountIdr: number;
    excludedProcurementEntries: number;
    unverifiedProcurementAmountIdr: number;
    unverifiedProcurementEntries: number;
    exclusionRule: 'NORMALIZED_CATEGORY_PO_AND_RECEIVED_PO_SOURCE_REF';
  } | null;
  sources: {
    order: 'ok' | 'unavailable';
    depot: 'ok' | 'partial' | 'unavailable';
    /** 'pending': the month's payroll has not been run yet, so its wages are unknown. */
    payroll: 'ok' | 'pending' | 'unavailable';
    payout: 'ok' | 'unavailable';
    refunds: 'ok' | 'unavailable';
  };
}

export interface FranchiseDepotSummary {
  depotId: string;
  code: string;
  name: string;
  active: boolean;
  orderCount: number;
  revenue: number;
  lowStockCount: number;
}

// HQ network roll-up (dashboard-service GET /dashboard/network): one row per depot
// with real revenue/orders (order-service), on-time SLA (delivery-service), and
// low-stock count (depot-service). slaRate is null when a depot has no delivered
// orders in range.
export interface NetworkDepotRow {
  depotId: string;
  code: string;
  name: string;
  active: boolean;
  ownershipType: string;
  /** Null when this depot fell outside the top-N revenue report — not a depot that sold
   *  nothing. Render `—`, never Rp 0 (audit E-3). */
  revenue: number | null;
  /**
   * CA-2-09: the goods total BEFORE discount, which is what payout-service charges the
   * franchise percentage on. `revenue` is what the customer paid; these are two different
   * numbers and the reconciliation statement needs the billed one. Null on the same terms
   * as `revenue`.
   */
  commissionBase: number | null;
  orderCount: number | null;
  slaRate: number | null;
  avgMinutes: number | null;
  medianMinutes?: number | null;
  rating: number | null;
  lowStockCount: number;
}

// Current user's active device session (auth-service GET /sessions). No geo lookup, so
// no location; userAgent is the raw device string.
export interface AdminSession {
  id: string;
  createdAt: string;
  expiresAt: string;
  ipAddress: string | null;
  userAgent: string | null;
}

// Network gallon rollup (depot-service GET /gallon-outstanding): per-depot empties still
// at customers (issued − returned) + deposit still held (held − refunded).
export interface GallonOutstanding {
  depotId: string;
  issued: number;
  returned: number;
  outstanding: number;
  depositHeld: number;
  depositRefunded: number;
  netDeposit: number;
}

export interface NetworkDashboard {
  from: string | null;
  to: string | null;
  depots: NetworkDepotRow[];
  sources: {
    depot: 'ok' | 'unavailable';
    /** 'partial': the revenue report answered, but some depots fell outside its top-N. */
    order: 'ok' | 'partial' | 'unavailable';
    delivery: 'ok' | 'unavailable';
    inventory: 'ok' | 'unavailable';
  };
}

/**
 * CA-2-59 — one depot's line in the network profit-and-loss.
 *
 * Every money term is nullable, and null means "could not be read", never zero. A cost
 * silently rendered as Rp 0 is the one way a report like this flatters the business.
 */
export interface NetworkPnlDepotRow {
  depotId: string;
  code: string;
  name: string;
  active: boolean;
  revenueIdr: number | null;
  cogsIdr: number | null;
  payrollIdr: number | null;
  courierCommissionIdr: number | null;
  expenseClaimIdr: number | null;
  refundIdr: number | null;
  /** HD-16: imported fixed costs; null = none entered (belum diisi), and the profit is then without them. */
  fixedCostIdr?: number | null;
  fixedCostStatus?: 'entered' | 'not_entered' | 'unavailable' | 'hidden' | 'partial';
  netProfitIdr: number | null;
}

/** HD-16 (D22): the fixed costs head office entered for one month. */
export interface DepotFixedCostMonth {
  month: string;
  totalIdr: number;
  byDepot: { depotId: string; depotCode: string; depotName: string; totalIdr: number }[];
  rows: {
    id: string;
    depotId: string;
    depotCode: string;
    depotName: string;
    month: string;
    category: string;
    amountIdr: number;
    note: string | null;
  }[];
}

export interface NetworkPnl {
  /**
   * False when the reader may not see pay figures (payrollRead, owner decision 2026-11-19):
   * payroll and every figure net of it are null BY DESIGN, not unread. Absent = an older server.
   */
  payVisible?: boolean;
  month: string;
  from: string;
  to: string;
  reportType: 'OPERATIONAL_MANAGEMENT';
  disclaimer: string;
  depots: NetworkPnlDepotRow[];
  totals: Omit<NetworkPnlDepotRow, 'depotId' | 'code' | 'name' | 'active'>;
  sources: {
    depot: 'ok' | 'unavailable';
    order: 'ok' | 'partial' | 'unavailable';
    goods: 'ok' | 'partial' | 'unavailable';
    payroll: 'ok' | 'partial' | 'unavailable';
    payout: 'ok' | 'unavailable';
    refunds: 'ok' | 'unavailable';
    fixedCosts?: 'ok' | 'unavailable' | 'hidden';
  };
}

/** HD-16 PR-B (D22, D25): the P&L of each legal entity for a month. */
export interface LegalEntityPnl {
  payVisible: boolean;
  month: string;
  disclaimer: string;
  entities: {
    legalEntityId: string | null;
    name: string;
    nameUnread?: boolean;
    depots: { depotId: string; code: string; name: string }[];
    totals: NetworkPnl['totals'];
  }[];
  excluded: { depotId: string; code: string; name: string; reason: string }[];
  excludedTotals?: NetworkPnl['totals'] | null;
  sources: { legalEntities: 'ok' | 'unavailable' };
}

export interface FranchiseHr {
  lateToday: number;
  absentToday: number;
  presentToday: number;
  payrollMtdNet: number;
  activeHeadcount: number;
}

export interface FranchiseCrm {
  baru: number;
  aktif: number;
  inactive: number;
  total: number;
  followUpCount: number;
  repeatRatePct: number;
}

export interface FranchiseDashboard {
  from: string | null;
  to: string | null;
  depots: FranchiseDepotSummary[];
  totals: { depotCount: number; revenue: number; orderCount: number; lowStockCount: number };
  deliverySla: DeliverySla | null;
  hr: FranchiseHr | null;
  crm: FranchiseCrm | null;
  sources: {
    depot: 'ok' | 'unavailable';
    // 'partial': the revenue report came back at its limit, so a depot missing from it is
    // unmeasured rather than zero.
    order: 'ok' | 'partial' | 'unavailable';
    delivery: 'ok' | 'unavailable';
    inventory: 'ok' | 'unavailable';
    hr: 'ok' | 'unavailable';
    crm: 'ok' | 'unavailable';
  };
}

/* ---------- Depot inventory (staff-facing) ---------- */

// Base-stock singletons (AIR/GALON/TUTUP/SEGEL) + per-product lines (PRODUK).
export type InventoryItemType = 'AIR' | 'GALON' | 'TUTUP' | 'SEGEL' | 'PRODUK';

// Minimal depot view for the inventory selector (browse returns the full record).
export interface Depot {
  id: string;
  code: string;
  name: string;
  /*
   * L2.3: served by `PublicDepotView`, same as `NearbyDepot`, so the same two booleans ride
   * along. Optional because the admin depot form fills this shape from the full record,
   * which answers the question with the details themselves instead.
   */
  acceptsTransfer?: boolean;
  acceptsQris?: boolean;
  /** "Ambil sendiri": a customer may order here and collect it at the counter. Absent = not offered. */
  acceptsPickup?: boolean;
  city: string;
  /**
   * The depot's master location. `PublicDepotView` (browse, `/depots/scope`) always sends it;
   * optional because not every place that fills this shape has it.
   */
  lat?: number;
  lng?: number;
  /** Per-galon delivery fee. Checkout previews the ongkir from the depot the customer picks. */
  deliveryFee: number;
  minOrderAmount: number | null;
  /** HD-14: on a quality hold (the fact and the day, never why). Absent = not held. */
  qualityHold?: { active: boolean; since: string | null };
  /** Weekly hours incl. the optional midday break; absent = never configured (= open). */
  operatingHours?: Record<string, DepotHours>;
  holidays?: DepotHoliday[];
}

// ---- Payout / komisi (payout-service, "Keuangan · usulan") ----
export type LedgerEntryType =
  'SALE_SETTLEMENT' | 'COMMISSION' | 'STOCK_PURCHASE' | 'WITHDRAWAL' | 'ADJUSTMENT';
export type WithdrawalStatus = 'PROCESSING' | 'PAID' | 'FAILED';

export interface LedgerEntry {
  id: string;
  franchiseOwnerId: string;
  depotId: string | null;
  type: LedgerEntryType;
  amount: number;
  description: string;
  occurredAt: string;
  createdAt: string;
}

export interface Withdrawal {
  id: string;
  franchiseOwnerId: string;
  amount: number;
  bankAccountRef: string;
  status: WithdrawalStatus;
  reference: string;
  createdAt: string;
  updatedAt: string;
}

export interface PayoutSummary {
  availableBalance: number;
  monthRevenue: number;
  monthCommission: number;
  nextPayoutDate: string;
  recentEntries: LedgerEntry[];
  recentWithdrawals: Withdrawal[];
}

// HQ commission scheme per depot (payout-service, design 21c).
export interface CommissionScheme {
  id: string;
  depotId: string;
  ownerName: string | null;
  pct: number;
  effectiveDate: string;
  createdAt: string;
}

// Per-depot payment destination (franchise: money goes direct to each depot).
// Static QRIS + bank account shown to the customer at pay time; confirmed by staff.
export interface DepotPaymentInfo {
  paymentBankName: string | null;
  paymentBankAccountNumber: string | null;
  paymentBankAccountHolder: string | null;
  paymentQrisImageUrl: string | null;
}

/** GET /depots/:id/payment-info — the payment panel's own payload (carries the name). */
export interface DepotPaymentPanel extends DepotPaymentInfo {
  name: string;
}

/** One owner of a franchise depot and their percent of its revenue (shares sum to 100). */
export interface DepotOwnerShare {
  ownerId: string;
  sharePct: number;
  isPrimary: boolean;
}

// Full admin record (from GET /depots/manage) + the create/update payload shape.
export interface DepotAdmin extends Depot, DepotPaymentInfo {
  ownershipType: string;
  address: string;
  province: string;
  lat: number;
  lng: number;
  serviceRadiusKm: number;
  deliveryFee: number;
  minOrderAmount: number | null;
  active: boolean;
  /** The franchise owner who closed it; null on a closed depot = head office did. */
  closedBy?: string | null;
  // Franchise owner account id (null for company-owned depots) — drives the payout card.
  ownerId?: string | null;
  /** Every owner of a franchise depot and their revenue share (empty for a company depot). */
  owners?: DepotOwnerShare[];
  /** The depot's own WhatsApp number for the SOP sales update; null = use the ops number. */
  contactPhone?: string | null;
  operatingHours?: Record<string, DepotHours>;
  holidays?: DepotHoliday[];
  /** Drawn service area (polygons of corners); null/absent = served by the radius. */
  serviceArea?: { lat: number; lng: number }[][] | null;
  /** CA-2-53: the version a form edits against. */
  updatedAt: string;
}

// One franchise owner's payout standing (payout-service GET payout/hq/owner/:ownerId).
export interface OwnerPayoutBalance {
  franchiseOwnerId: string;
  availableBalance: number;
  nextPayoutDate: string;
}

export interface DepotHours {
  open: string;
  close: string;
  /** Optional midday closure. Both must be set for the break to count. */
  breakStart?: string;
  breakEnd?: string;
}
export interface DepotHoliday {
  date: string;
  label?: string;
}

export interface DepotPayload {
  code: string;
  name: string;
  ownershipType: string;
  // Required by depot-service for WARALABA; null clears it on a company-owned depot.
  ownerId: string | null;
  /** All owners and shares (empty clears them on a company depot). `ownerId` is the primary. */
  owners: DepotOwnerShare[];
  address: string;
  city: string;
  province: string;
  lat: number;
  lng: number;
  deliveryFee: number;
  minOrderAmount: number | null;
  serviceRadiusKm?: number;
  /** The depot's own WhatsApp number for the SOP sales update; null = use the ops number. */
  contactPhone?: string | null;
  paymentBankName?: string | null;
  paymentBankAccountNumber?: string | null;
  paymentBankAccountHolder?: string | null;
  paymentQrisImageUrl?: string | null;
  /** Absent = leave it alone; null clears it (radius routing again). */
  serviceArea?: { lat: number; lng: number }[][] | null;
}

// Delivery (delivery-service). Live-tracking slice consumed by the ops console.
export type DeliveryStatus =
  'ASSIGNED' | 'PICKED_UP' | 'ON_DELIVERY' | 'DELIVERED' | 'FAILED' | 'RESCHEDULED';

export interface DeliveryStatusHistoryEntry {
  status: DeliveryStatus;
  changedBy: string | null;
  note: string | null;
  createdAt: string;
}

export interface ProofOfDelivery {
  photoUrl: string;
  signatureUrl: string | null;
  /** K2.8: the courier's seal answer. `null` = nobody was ever asked, not "yes". */
  sealIntact: boolean | null;
  recipientName: string;
  latitude: number;
  longitude: number;
  note: string | null;
  capturedAt: string;
}

/** One order line snapshotted onto the delivery for the courier manifest. */
export interface DeliveryItem {
  name: string;
  qty: number;
}

export interface Delivery {
  id: string;
  orderId: string;
  orderNumber: string;
  driverId: string;
  depotId: string | null;
  status: DeliveryStatus;
  destinationAddress: string;
  destinationLat: number | null;
  destinationLng: number | null;
  /**
   * I3: who the empties belong to. Snapshotted at assignment and returned by the driver
   * detail read all along — the returns screen simply never read it, so every
   * courier-collected empty was recorded against nobody and no per-customer deposit
   * balance existed to reconcile. Null on deliveries that predate the snapshot.
   */
  customerId?: string | null;
  // Snapshotted at assignment (delivery-service). recipientPhone is the CUSTOMER's
  // own number (courier → customer); items is the manifest; codAmount is whole-IDR
  // cash to collect, null/0 = non-COD. Absent from legacy deliveries.
  recipientPhone?: string | null;
  items?: DeliveryItem[] | null;
  codAmount?: number | null;
  /**
   * CA-4-03: does the courier currently hold this order's cash? Decided by the SERVER from
   * payment-service, because `codAmount` is written at assignment and never cleared — it
   * says cash SHOULD be collected here, never that it WAS. Only present on the courier's
   * own delivery read; absent elsewhere, which reads as false.
   */
  cashHeld?: boolean;
  /** Delivery note / landmark (patokan) snapshotted from the order. */
  notes?: string | null;
  /**
   * B5b: the delivery time-window the customer chose at checkout, snapshotted onto the
   * delivery at assignment. It was stored by order-service and reached nobody — least of
   * all the person whose day it governs, holding the box.
   */
  deliveryWindow?: string | null;
  lastLat: number | null;
  lastLng: number | null;
  lastLocationAt: string | null;
  /** Customer-facing ETA ISO string, computed at ON_DELIVERY start. */
  estimatedArrivalAt?: string | null;
  assignedAt: string;
  // Present on the driver detail read (getForDriver); absent from the tracking list.
  pickedUpAt?: string | null;
  startedAt?: string | null;
  deliveredAt?: string | null;
  failedAt?: string | null;
  failureReason?: string | null;
  /** A fixed code beside the text; absent on rows failed before codes existed. */
  failureReasonCode?: string | null;
  rescheduledFor?: string | null;
  rescheduleSlot?: string | null;
  rescheduleNote?: string | null;
  proof?: ProofOfDelivery | null;
  history?: DeliveryStatusHistoryEntry[];
}

/**
 * I5: one depot where the signed-in customer is still holding gallons, or still has a
 * deposit sitting with it. `null` from the API means depot-service could not be read —
 * NOT "you have no deposit", which is why the screen distinguishes the two.
 */
export interface MyDepotDeposit {
  depotId: string;
  depotName: string;
  gallonsOnLoan: number;
  depositHeldIdr: number;
}

/** No-show gate status returned by the contact-attempt endpoint (design 5a). */
export interface NoShowStatus {
  attempts: number;
  eligibleAt: string | null;
  canMarkNoShow: boolean;
  /** CA-4-37: the per-depot threshold the courier is held to. The screen hard-coded 2. */
  minAttempts: number;
}

/** CA-4-29/CA-4-37: the four tuned numbers the courier app renders (delivery-service). */
export interface DriverSettings {
  urbanSpeedKmph: number;
  routeStopMinutes: number;
  noShowMinContactAttempts: number;
  noShowMinWaitSeconds: number;
  /**
   * CA-4-37: the app used to hard-code 1. The server has had a per-depot cap all along and
   * read it on every assign, so a depot that raised the cap saw the app go on refusing a
   * second delivery for a reason it could not show.
   */
  maxActiveDeliveriesPerDriver: number;
  /** S1. 0 = self-claim off for this depot, which is how every depot starts. */
  courierSelfClaimEnabled: number;
  courierSelfClaimWaitMinutes: number;
}

// Courier shift (delivery-service). Front door of the driver app (design 3a/3b).
export type ShiftStatus = 'ONLINE' | 'BREAK' | 'OFFLINE' | 'ENDED';

export interface Shift {
  id: string;
  driverId: string;
  depotId: string;
  status: ShiftStatus;
  checkInAt: string;
  checkInLat: number;
  checkInLng: number;
  expectedEndAt: string;
  checkOutAt: string | null;
  checkOutLat: number | null;
  checkOutLng: number | null;
  breakSecondsUsed: number;
  breakStartedAt: string | null;
  // Derived by the service, shown but never stored.
  breakSecondsRemaining: number;
  acceptsAssignments: boolean;
}

// Courier end-of-shift COD settlement (delivery-service, design 2d/9a).
export type SettlementStatus = 'SUBMITTED' | 'VERIFIED' | 'DISPUTED';

/**
 * Cash couriers hold that no settlement lists yet (GET settlements/unsettled): the COD recorded
 * on deliveries made in the last 30 days, plus the PAID cash payment-service still reports on
 * deliveries handed back unfinished.
 */
export interface UnsettledCodReport {
  since: string;
  deliveries: number;
  amountIdr: number;
  /** Of amountIdr: PAID cash on deliveries handed back unfinished. */
  failedCashIdr: number;
  /** 'unavailable': payment-service could not be read, so failedCashIdr is unknown, not zero. */
  failedCashSource: 'ok' | 'unavailable';
  couriers: {
    driverId: string;
    deliveries: number;
    amountIdr: number;
    failedCashIdr: number;
    oldestDeliveredAt: string;
  }[];
}

export interface CashSettlement {
  id: string;
  shiftId: string;
  driverId: string;
  depotId: string;
  status: SettlementStatus;
  orderIds: string[];
  // Whole IDR. Expected is the PAID-cash total snapshotted at submit.
  expectedAmount: number;
  depositedAmount: number;
  // depositedAmount - expectedAmount. Negative = shortfall (courier owes).
  variance: number;
  chargedToDriver: boolean;
  // Who raised a shortfall charge still awaiting a second person; null = none pending.
  chargeRequestedBy?: string | null;
  chargeRequestedAt?: string | null;
  note: string | null;
  verifiedBy: string | null;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/*
 * Courier earnings ledger (payout-service, design 2c/6b).
 *
 * CA-4-25: `INCENTIVE` was missing here while payout-service has always written it — it is
 * the ladder bonus, the single credit a courier is most likely to go looking for. The
 * `Record<CourierLedgerEntryType, string>` label map on the history screen therefore had no
 * entry for it, so a bonus row rendered with its type label blank: money in the ledger with
 * nothing saying what it was for.
 */
export type CourierLedgerEntryType =
  'EARNING' | 'INCENTIVE' | 'DEDUCTION' | 'CASH_VARIANCE' | 'WITHDRAWAL' | 'ADJUSTMENT';

export interface CourierLedgerEntry {
  id: string;
  courierId: string;
  depotId: string | null;
  type: CourierLedgerEntryType;
  // Signed IDR: positive = credit, negative = debit.
  amount: number;
  description: string;
  sourceRef: string | null;
  occurredAt: string;
  createdAt: string;
}

export interface CourierWithdrawal {
  id: string;
  courierId: string;
  amount: number;
  bankAccountRef: string;
  status: WithdrawalStatus;
  reference: string;
  createdAt: string;
  updatedAt: string;
}

export interface CourierEarningsSummary {
  availableBalance: number;
  monthEarnings: number;
  /** Paid deliveries this MONTH at the courier's depot — the ladder's own tally (CA-4-18). */
  monthDeliveries: number;
  recentEntries: CourierLedgerEntry[];
  recentWithdrawals: CourierWithdrawal[];
}

// Courier weekly performance card (delivery-service, design 4c).
export interface CourierPerformance {
  weekStart: string;
  delivered: number;
  deliveredPrev: number;
  perDay: number[];
  onTime: number;
  onTimeRate: number;
  failed: number;
  rating: number | null;
  ratingPrev: number | null;
  rank: number | null;
  rankPrev: number | null;
  depotCouriers: number;
  target: number;
  targetMet: boolean;
}

// Courier expense claims (payout-service, design 6a).
export type ExpenseCategory = 'FUEL' | 'PARKING_TOLL' | 'VEHICLE_REPAIR' | 'OTHER';
export type ExpenseClaimStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface ExpenseClaim {
  id: string;
  courierId: string;
  depotId: string | null;
  category: ExpenseCategory;
  amount: number;
  description: string;
  receiptUrl: string | null;
  status: ExpenseClaimStatus;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  ledgerEntryId: string | null;
  createdAt: string;
  updatedAt: string;
}

// One rung of a rule's monthly delivery-count incentive ladder.
export interface CourierIncentiveTier {
  deliveries: number;
  bonus: number;
}

// Courier earning rule (payout-service, design 6b). Effective-dated; depotId null = network default.
export interface CourierEarningRule {
  id: string;
  depotId: string | null;
  baseFare: number;
  peakBonus: number;
  onTimeBonus: number;
  peakStartHour: number;
  peakEndHour: number;
  /** Monthly earnings target shown to the courier (IDR); 0 = none configured. */
  monthlyTarget: number;
  /** Incentive ladder, ascending by delivery count; empty = no incentives. */
  tiers: CourierIncentiveTier[];
  effectiveDate: string;
  createdAt: string;
}

// Courier field incident (delivery-service, design 4b). HIGH alerts ops.
// Named Courier* to avoid the HQ admin IncidentSeverity below.
export type CourierIncidentCategory =
  | 'ACCIDENT'
  | 'VEHICLE_BREAKDOWN'
  | 'THEFT_OR_THREAT'
  | 'CUSTOMER_DISPUTE'
  | 'PRODUCT_DAMAGE'
  | 'OTHER';

export type CourierIncidentSeverity = 'LOW' | 'MEDIUM' | 'HIGH';

export interface FieldIncident {
  id: string;
  /** CA-4-48: who reported it — the depot's review list needs the name behind this. */
  driverId: string;
  deliveryId: string | null;
  category: CourierIncidentCategory;
  severity: CourierIncidentSeverity;
  description: string;
  photoUrl: string | null;
  createdAt: string;
}

// Depot broadcast (crm-service, design 8a). In-app ops announcement for couriers at a depot.
export type BroadcastLevel = 'INFO' | 'URGENT' | 'SCHEDULED';

export interface Broadcast {
  id: string;
  depotId: string;
  title: string;
  body: string;
  level: BroadcastLevel;
  createdBy: string;
  createdAt: string;
  read: boolean;
  readAt: string | null;
}

// Ops notification (crm-service). Operational alert feed for staff.
export interface OpsNotification {
  id: string;
  event: string;
  customerId: string | null;
  phone: string;
  message: string;
  status: 'SENT' | 'FAILED';
  error: string | null;
  createdAt: string;
  /** When the *calling* staff member read it; null = unread by them. */
  readAt: string | null;
  /**
   * The in-app screen a tap on this row opens (an order in the queue, the payments screen...),
   * or null when it opens nothing. Older rows carry null and stay plain text.
   */
  destination?: string | null;
  /** Head office only: how many devices the push went to and on how many it arrived; null otherwise. */
  delivery?: { devices: number; delivered: number } | null;
}

// Retur galon (depot-service GallonReturn). Empties handed back + deposit refunded.
export type GallonCondition = 'GOOD' | 'DAMAGED';

export interface GallonReturn {
  id: string;
  depotId: string;
  customerId: string | null;
  quantity: number;
  condition: GallonCondition;
  depositRefunded: number;
  note: string | null;
  actorId: string;
  createdAt: string;
}

export interface GallonReturnSummary {
  returns: number;
  gallons: number;
  damaged: number;
  depositRefunded: number;
}

// Empty gallon issued to a customer on deposit (depot-service GallonIssue, 11c).
export interface GallonIssue {
  id: string;
  depotId: string;
  customerId: string | null;
  quantity: number;
  depositHeld: number;
  note: string | null;
  actorId: string;
  createdAt: string;
}

export interface GallonIssueSummary {
  issues: number;
  gallons: number;
  depositHeld: number;
}

// Mirrors depot-service ItemView: the stock record plus derived available/low-stock.
/**
 * CA-2-54: stock in transit between two depots. SENT means the sender's book is already
 * short of it and the receiver's has not gained it yet — that gap is the whole point of
 * showing these at all.
 */
export type StockTransferStatus = 'SENT' | 'RECEIVED' | 'CANCELLED';

export interface StockTransfer {
  id: string;
  reference: string;
  fromDepotId: string;
  toDepotId: string;
  productId: string;
  label: string;
  unit: string;
  quantity: number;
  status: StockTransferStatus;
  note: string | null;
  sentBy: string;
  sentAt: string;
  receivedBy: string | null;
  receivedAt: string | null;
  cancelReason: string | null;
}

export interface InventoryItem {
  id: string;
  depotId: string;
  itemType: InventoryItemType;
  productId: string | null;
  label: string;
  unit: string;
  quantity: number;
  reserved: number;
  minimumStock: number;
  sellPrice: number | null;
  /** quantity − reserved. */
  available: number;
  lowStock: boolean;
  /** A deactivated product's line: still in the table, no longer something the depot sells. */
  hidden?: boolean;
}

/** An order's live hold on a stock line — what the "dipesan" column is made of. */
export interface StockReservation {
  id: string;
  itemId: string;
  orderId: string;
  /** The number staff call the order by; null when order-service could not say. */
  orderNumber?: string | null;
  quantity: number;
  status: 'ACTIVE' | 'RELEASED' | 'CONSUMED';
}

// One row in a stock line's append-only movement ledger (10b).
// TRANSFER_OUT / TRANSFER_IN: the two halves of a stock transfer between depots (depot-service writes
// them); a depot that never transferred stock never sees them, which is how they went unlisted here.
export type StockMovementType =
  | 'RECEIPT'
  | 'ADJUSTMENT'
  | 'OPNAME'
  | 'SALE'
  | 'TRANSFER_OUT'
  | 'TRANSFER_IN';

export interface StockMovement {
  id: string;
  itemId: string;
  type: StockMovementType;
  delta: number;
  quantityBefore: number;
  quantityAfter: number;
  reason: string | null;
  actorId: string;
  orderId: string | null;
  createdAt: string;
}

export interface DepotStockMovement extends StockMovement {
  itemLabel: string;
  itemType: InventoryItemType;
}

// Procurement — supplier directory + purchase orders (depot-service, design 7a/9d/11b).
export interface Supplier {
  id: string;
  depotId: string;
  name: string;
  code: string;
  contactPhone: string | null;
  categories: string[];
  onTimeRate: number | null;
  createdAt: string;
  /** CA-2-53: the version a form edits against. */
  updatedAt: string;
}

export type PoStatus = 'DRAFT' | 'SENT' | 'RECEIVED';

export interface PoLine {
  itemType: InventoryItemType;
  label: string;
  quantity: number;
  unitCostIdr: number;
  /** Catalogue product a PRODUK line orders; absent on the raw stock types. */
  productId?: string;
  /**
   * CA-2-64: how much of this line has actually arrived. Absent on every PO written before
   * partial receipt shipped, and read as 0 — the same thing it meant then.
   */
  receivedQuantity?: number;
  /**
   * CA-2-55: why the balance of this line is not coming. Its presence is what closes a
   * short line, so the PO can finish instead of sitting in SENT forever.
   */
  shortfallNote?: string;
}

export interface PurchaseOrder {
  id: string;
  depotId: string;
  poNumber: string;
  supplierId: string;
  supplierName: string;
  status: PoStatus;
  lines: PoLine[];
  subtotalIdr: number;
  shippingIdr: number;
  totalIdr: number;
  expectedAt: string | null;
  receivedAt: string | null;
  /** HD-17: AI = a DRAFT the AI web made; staff review it and press Kirim. */
  source?: 'STAFF' | 'AI';
  aiReason?: string | null;
  createdAt: string;
  /** Only on a receive response: lines that arrived but could not be booked to stock. */
  unbooked?: { index: number; label: string; quantity: number; reason: string }[];
}

// Per-depot resolved price for one product (depot-service resolvePrices, 11a).
// Both fields optional: override-only, rule-only, or both. Neither = catalog base.
export interface ResolvedPrice {
  productId: string;
  sellPrice?: number;
  adjustType?: PricingAdjustType;
  value?: number;
  /**
   * Wholesale band price for the quantity asked about (design 16b) — an ABSOLUTE unit price,
   * so a line that has one ignores `sellPrice` and the rule adjustment. Only present when the
   * caller sent `quantities`; see `computeEffective` in lib/pricing.ts.
   */
  tierPrice?: number;
}

/* ---------- Demand forecast (staff-facing planning) ---------- */

// Lean per-product row in a depot rollup (mirrors forecast-service ForecastItem).
export interface ForecastItem {
  productId: string;
  name: string | null;
  sku: string | null;
  unit: string | null;
  avgDaily: number;
  trendSlope: number;
  predictedTotal: number;
  reorderSuggestion: number;
}

// Single-product forecast + its history window (mirrors forecast-service ForecastResult).
export interface ForecastResult extends ForecastItem {
  predictedDaily: number[];
  confidence: number; // 0..1 trust in the projection (history density/stability/length)
  history: number[];
}

// Depot (or global) revenue forecast in rupiah (mirrors forecast-service sales response).
export interface SalesForecast {
  depotId: string | null;
  avgDaily: number;
  trendSlope: number;
  predictedDaily: number[];
  predictedTotal: number;
  history: number[];
}

export type ChurnRiskBand = 'LOW' | 'MEDIUM' | 'HIGH';

// One at-risk customer row (mirrors forecast-service churn response item).
export interface ChurnCustomer {
  customerId: string;
  /** Account name behind `customerId` (§G-3). Null when the account has none. */
  customerName: string | null;
  lastOrderAt: string;
  orderCount: number;
  daysSince: number;
  riskScore: number;
  riskBand: ChurnRiskBand;
}

/* ---------- Dynamic pricing (staff-facing) ---------- */

/**
 * CA-2-35: `ABSOLUTE` means the value IS the price.
 *
 * The other two are relative — PERCENT multiplies the current price, FIXED adds to it —
 * so the HQ form's "harga tetap" used to be stored as `target - basePrice` and drifted
 * whenever the catalogue moved. The one choice whose whole promise is "this number and no
 * other" was the one that did not keep it.
 */
export type PricingAdjustType = 'PERCENT' | 'FIXED' | 'ABSOLUTE';

export interface PricingRule {
  id: string;
  depotId: string;
  productId: string | null;
  adjustType: PricingAdjustType;
  value: number;
  daysOfWeek: number[];
  startMinute: number | null;
  endMinute: number | null;
  validFrom: string | null;
  validUntil: string | null;
  priority: number;
  active: boolean;
  /** CA-2-53: the version a form edits against. */
  updatedAt: string;
}

export interface PricingRulePayload {
  productId?: string | null;
  adjustType: PricingAdjustType;
  value: number;
  daysOfWeek: number[];
  startMinute: number | null;
  endMinute: number | null;
  validFrom: string | null;
  validUntil: string | null;
  priority: number;
  active: boolean;
}

// HQ Backend Phase 3 — audit trail (8a), tax settings (19f/24d), refund queue (14a).
export interface AuditEntry {
  id: string;
  actorId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  actorRole: string | null;
  action: string;
  target: string | null;
  success: boolean;
  metadata: Record<string, unknown> | null;
  /** CHANGE, INTENT, VIEW, DOWNLOAD, REFUSED or LOGIN. Rows from before the trail kept kinds read as CHANGE. */
  kind?: string;
  /** Money, price, pay and access rows: kept ten years. */
  longKeep?: boolean;
  /** Where the request came from, and in what browser or app. Head office only; a depot's own list has neither. */
  ip?: string | null;
  userAgent?: string | null;
  createdAt: string;
}

export interface TaxSettings {
  /** Whose settings these are: a depot's own, or null or absent for the network's. */
  depotId?: string | null;
  ppnPercent: number;
  priceIncludesTax: boolean;
  invoiceFormat: string;
  companyName: string;
  npwp: string;
  address: string;
  updatedAt: string | null;
}

export type RefundApproval = 'NONE' | 'PENDING' | 'APPROVED' | 'REJECTED';

// A payment awaiting HQ refund approval. Depot & order number are not owned by
// payment-service, so the queue exposes orderId/customerId only (residual gap).
export interface RefundQueueItem {
  id: string;
  orderId: string;
  /** The order's HM-… number (§G-3). Null when order-service could not be read. */
  orderNumber: string | null;
  customerId: string;
  method: PaymentMethod;
  status: PaymentStatus;
  amount: number;
  /** DEP-26: what is being asked back; less than `amount` for a part-refund. Null on older rows. */
  refundedAmount?: number | null;
  refundReason: string | null;
  /** Who raised it: a user id, `order-service` for a cancellation, or null for older rows. */
  refundRequestedBy?: string | null;
  /** That person's name (the masked phone when the account has no name); null for a system request or an unreadable account. */
  refundRequestedByName?: string | null;
  /** The 1-3 working-day refund promise falls due here; null for older rows. */
  refundDueAt?: string | null;
  refundApproval: RefundApproval;
  /**
   * CA-2-34: the order's status, or null when order-service could not be read.
   *
   * `CANCELLED` and `null` both mean the same thing to this screen: do not offer to reject.
   * A cancelled order that was paid gets its money back — that is the rule — and an
   * unreadable order cannot be proven not to be cancelled, which the server refuses on.
   */
  orderStatus: string | null;
  createdAt: string;
  updatedAt: string;
}

// HQ settlement dashboard (6a): one payment-method's unsettled (PENDING) total + count,
// network-wide. Method is the raw enum; the console maps it to a display label.
/**
 * `revenue-by-method` widens this by one member vs `unsettled-by-method`: 'OTHER' is a
 * historical row the server could not map onto a real payment method — see the
 * RevenueMethodRow note in payment-service's payment.service.ts.
 */
export interface UnsettledMethodBucket {
  method: PaymentMethod | 'OTHER';
  amount: number;
  count: number;
}

/**
 * `GET payments/unsettled-aging`: unsettled money by method and by how long it has waited, in WIB
 * calendar days. The server names the buckets; `amounts[i]` and `counts[i]` belong to `buckets[i]`.
 */
export interface UnsettledAging {
  asOf: string;
  buckets: string[];
  rows: { method: PaymentMethod; amounts: number[]; counts: number[] }[];
}

// HQ payout-release queue (6a): an owner with a positive network balance awaiting
// release. payout-service does not own owner/depot names, so only the owner id is
// exposed (residual gap — the console shortens it for display).
export interface PendingPayout {
  franchiseOwnerId: string;
  availableBalance: number;
  nextPayoutDate: string;
}

// PYO-3: the payout destination on file. One per franchise owner or courier, verified by
// head office before any money is sent to it.
export interface PayoutBankAccount {
  id: string;
  subjectId: string;
  subjectType: 'OWNER' | 'COURIER';
  bankName: string;
  accountNumber: string;
  accountHolder: string;
  status: 'PENDING' | 'VERIFIED' | 'REJECTED';
  verifiedBy: string | null;
  verifiedAt: string | null;
  rejectedReason: string | null;
  createdAt: string;
  updatedAt: string;
}

// PYO-2: an HQ release waiting for its second person. FINANCE raises it, a director or
// super admin answers it, and the balance only moves on approval.
export interface ReleaseRequest {
  id: string;
  franchiseOwnerId: string;
  bankAccountRef: string | null;
  amountAtRequest: number;
  requestedBy: string;
  /** Who filed the request, by name; null when auth-service could not name the account. */
  requestedByName?: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  decidedBy: string | null;
  decidedAt: string | null;
  reason: string | null;
  withdrawalId: string | null;
  createdAt: string;
}

// HQ price-override approval queue (7a). depotName/productName/currentPrice are
// denormalized snapshots captured at propose time so the queue renders fully.
export type PriceAdjustType = 'PERCENT' | 'FIXED';
export interface PriceOverrideProposalItem {
  id: string;
  depotId: string;
  depotName: string;
  productId: string;
  productName: string;
  currentPrice: number;
  adjustType: PriceAdjustType;
  value: number;
  note: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  proposedBy: string;
  /** Account name behind `proposedBy` (§G-3). Null when the account has none. */
  proposedByName: string | null;
  decidedBy: string | null;
  /** The reason HQ gave when deciding; null when none was given. */
  decisionReason?: string | null;
  /** HD-17: AI = drafted by the AI web; HQ still decides. Absent on older responses. */
  source?: 'STAFF' | 'AI';
  aiReason?: string | null;
  createdAt: string;
  updatedAt: string;
}

// Platform administration (admin-service). Feature flags (8b), system settings (8b),
// and the aggregate per-service health roll-up (13b).
export type FlagState = 'ROLLOUT' | 'ACTIVE' | 'BETA' | 'OFF';
export interface FeatureFlag {
  id: string;
  key: string;
  label: string;
  description: string;
  state: FlagState;
  rolloutPct: number | null;
  updatedAt: string;
}
export interface SystemSettings {
  defaultTimezone: string;
  currency: string;
  serviceRadiusKm: number;
  updatedAt: string;
}

// admin-service integration & governance (13d / 19c / 13c / 15c).
export type ApiKeyEnvironment = 'PROD' | 'STAGING';
export interface ApiKey {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  environment: ApiKeyEnvironment;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}
/** Create/rotate response — carries the full secret exactly once. */
export interface CreatedApiKey extends ApiKey {
  token: string;
}

/**
 * CA-2-43: one attempt to deliver one event to one endpoint.
 *
 * `DEAD` is the state that matters to an operator: the dispatcher gave up after its
 * retries, and only a replay moves it.
 */
export interface WebhookDelivery {
  id: string;
  endpointId: string;
  event: string;
  payload: unknown;
  status: 'PENDING' | 'DELIVERED' | 'FAILED' | 'DEAD';
  attempts: number;
  nextAttemptAt: string;
  responseStatus: number | null;
  lastError: string | null;
  occurredAt: string;
  deliveredAt: string | null;
}

export interface WebhookEndpoint {
  id: string;
  url: string;
  events: string[];
  active: boolean;
  lastDeliveryStatus: string | null;
  deliveryRatePct: number | null;
  createdAt: string;
}

export type ExportFormat = 'XLSX' | 'CSV' | 'PDF';
export type ExportStatus = 'PENDING' | 'DONE' | 'FAILED';
export interface ExportLogEntry {
  id: string;
  dataset: string;
  requestedById: string | null;
  requestedByEmail: string;
  format: ExportFormat;
  rowCount: number | null;
  status: ExportStatus;
  /** Name of the stored file, when the run produced one. */
  fileName: string | null;
  /** True when this row has a file to download (13c was a list of claims before). */
  hasFile: boolean;
  /** AAS-16: the browser reported this export (dataset and row count are its word). */
  clientReported?: boolean;
  createdAt: string;
}

/** A computed (unsaved) performance score for one employee in one month. */
export interface ScoredEmployee {
  employeeId: string;
  employeeCode: string;
  fullName: string;
  depotId: string | null;
  position: string;
  score: {
    attendance: number | null;
    discipline: number | null;
    sales: number | null;
    /** Weighted mean of the components that could be measured; null when none could. */
    final: number | null;
  };
}

/** The conditions behind a saved audience — the same shape a campaign segment takes. */
export interface SegmentConditions {
  tier?: string;
  city?: string;
  recencyDays?: number;
  lapsedDays?: number;
  newWithinDays?: number;
  minOrders?: number;
  depotId?: string;
  customerIds?: string[];
}
export interface SavedSegment {
  id: string;
  name: string;
  conditions: SegmentConditions;
  createdBy: string;
  createdAt: string;
}

export type ReportCadence = 'DAILY' | 'WEEKLY' | 'MONTHLY';
/** What goes IN a scheduled report — the three groupings hq/reports/export really has. */
export type ReportDataset =
  | 'REVENUE_BY_DEPOT'
  | 'REVENUE_BY_PRODUCT'
  | 'REVENUE_BY_METHOD'
  | 'ORDERS_DETAIL'
  | 'NEW_VS_REPEAT'
  | 'COD_UNSETTLED'
  | 'FAILED_DELIVERIES'
  | 'PROMO_COST'
  | 'KASBON_BALANCE'
  | 'STOCK_LEVELS'
  | 'METER_READINGS';
export interface ScheduledReport {
  id: string;
  name: string;
  cadence: ReportCadence;
  recipients: string[];
  format: ExportFormat;
  dataset: ReportDataset;
  nextRunAt: string | null;
  lastRunAt: string | null;
  /**
   * CA-2-66: whether that last run produced the file. `lastRunAt` is stamped either way —
   * on purpose, so a failing schedule does not become a hot loop — which is exactly why a
   * broken weekly report and a working one used to look identical on the list. Null =
   * never run.
   */
  lastRunOk: boolean | null;
  /** Why it failed, when it did. */
  lastError: string | null;
  enabled: boolean;
  createdAt: string;
}
export interface ServiceHealth {
  name: string;
  status: 'up' | 'down';
  latencyMs: number;
  httpStatus: number | null;
}

// Support tickets (15a) — admin-service.
export type TicketPriority = 'LOW' | 'MEDIUM' | 'HIGH';
export type TicketStatus = 'OPEN' | 'ASSIGNED' | 'RESOLVED';
export type TicketAuthorType = 'CUSTOMER' | 'STAFF';
export interface TicketMessage {
  id: string;
  authorType: TicketAuthorType;
  body: string;
  createdAt: string;
}
export interface SupportTicket {
  id: string;
  subject: string;
  customerRef: string;
  customerPhone: string;
  orderRef: string | null;
  /** CA-2-58: the depot this complaint is about, when it is about one. */
  depotRef: string | null;
  priority: TicketPriority;
  status: TicketStatus;
  assigneeId: string | null;
  /** The assignee by name; null when unassigned or auth-service could not name the account. */
  assigneeName?: string | null;
  createdAt: string;
  messages: TicketMessage[];
}

// Fraud & risk flags (15b) — admin-service.
export type FraudEntityType = 'ORDER' | 'ACCOUNT';
export type FraudLevel = 'LOW' | 'MEDIUM' | 'HIGH';
export type FraudStatus = 'OPEN' | 'REVIEWED' | 'BLOCKED' | 'CLEARED';
export interface FraudFlag {
  id: string;
  entityType: FraudEntityType;
  entityRef: string;
  /**
   * What the reviewer reads instead of `entityRef`: the account's name (the masked phone when it has
   * none) or a readable order reference. Null when only an id exists.
   */
  entityLabel?: string | null;
  score: number;
  level: FraudLevel;
  signals: string[];
  status: FraudStatus;
  /** The reason typed with the latest decision; null when none was given. */
  decisionReason?: string | null;
  createdAt: string;
}

// Incident timeline (14c) — admin-service.
export type IncidentSeverity = 'CRITICAL' | 'WARNING' | 'INFO';
export type IncidentStatus = 'ONGOING' | 'RESOLVED';
export interface IncidentUpdate {
  id: string;
  note: string;
  createdAt: string;
}
export interface Incident {
  id: string;
  title: string;
  severity: IncidentSeverity;
  affectedService: string;
  status: IncidentStatus;
  startedAt: string;
  resolvedAt: string | null;
  note: string | null;
  updates: IncidentUpdate[];
}

/**
 * CA-5-01: one scheduled sweep as /hq/health shows it.
 *
 * The list is driven by the crontab's own job registry in admin-service, never by the
 * table of runs — a sweep that has NEVER reported must appear as NEVER_RAN rather than
 * not appear, which is exactly what the per-job marker files inside the scheduler
 * container could not express.
 */
export type SweepVerdict = 'OK' | 'FAILING' | 'OVERDUE' | 'NEVER_RAN' | 'DORMANT';

export interface SweepStatus {
  job: string;
  label: string;
  everyMinutes: number;
  verdict: SweepVerdict;
  /** Why this sweep is switched off, when it is. Null for every live sweep. */
  dormantReason: string | null;
  lastRunAt: string | null;
  /** Last run that actually WORKED — a different claim from lastRunAt, kept separate. */
  lastOkAt: string | null;
  ok: boolean | null;
  detail: string | null;
  consecutiveFailures: number;
  host: string | null;
  overdueAfterMinutes: number;
}

export interface SystemHealth {
  services: ServiceHealth[];
  upCount: number;
  total: number;
  checkedAt: string;
}

// Depot operational incidents inbox (depot-service, design 6b operator + 13b manager).
// Prefixed Depot* to avoid the admin-service HQ Incident/IncidentSeverity/IncidentStatus
// types above (same collision reason the courier FieldIncident is Courier*-prefixed).
export type DepotIncidentType =
  | 'COURIER_FALL'
  | 'VEHICLE_BREAKDOWN'
  | 'CUSTOMER_CONFLICT'
  | 'POWER_OUTAGE'
  | 'GALLON_DAMAGE'
  | 'OTHER';
export type DepotIncidentSeverity = 'LOW' | 'MEDIUM' | 'HIGH';
export type DepotIncidentStatus = 'OPEN' | 'IN_PROGRESS' | 'RESOLVED';

export interface DepotIncident {
  id: string;
  depotId: string;
  type: DepotIncidentType;
  severity: DepotIncidentSeverity;
  status: DepotIncidentStatus;
  title: string;
  description: string | null;
  reportedBy: string;
  courierName: string | null;
  orderRef: string | null;
  /** CA-2-58: the complainant's number, when the operator took one. */
  customerPhone: string | null;
  /** CA-2-58: the HQ ticket this complaint was mirrored into, or null when it was not. */
  hqTicketRef: string | null;
  resolutionNote: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

// Courier shift roster (depot-service, design 6d/7b). One cell per (staff, day) of a week.
export type ShiftKind = 'MORNING' | 'EVENING' | 'OFF';

export interface ShiftAssignment {
  id: string;
  depotId: string;
  staffId: string;
  staffName: string;
  /** ISO date of the week's Monday, e.g. "2026-07-14". */
  weekStart: string;
  /** 0=Mon .. 6=Sun. */
  day: number;
  shift: ShiftKind;
}

// Depot-manager approval queue (depot-service, design 1c/2a-2c/10c/12a). A depot-scoped
// inbox of value decisions (opname loss, deposit refund, COD shortfall). No collision with
// the admin RefundApproval string-union above, so these keep the plain Approval* names.
export type ApprovalType =
  | 'OPNAME_VARIANCE'
  | 'DEPOSIT_REFUND'
  | 'COD_VARIANCE'
  // M15-11: empties handed back beyond what the depot has outstanding.
  | 'GALLON_VARIANCE';
export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'HELD';

export interface Approval {
  id: string;
  depotId: string;
  type: ApprovalType;
  status: ApprovalStatus;
  title: string;
  submittedBy: string;
  /** What the item is about, as an id or an item label: for links, never shown to a person. */
  subjectRef: string | null;
  /** `subjectRef` in words ("Shift kasir · 20 Des 2026"); absent on an older server. */
  subjectLabel?: string | null;
  /** Signed rupiah at stake (loss/refund/shortfall). */
  amountIdr: number;
  /** Per-type snapshot: {system,physical,variance} | {condition,deposit} | {expected,received}. */
  payload: Record<string, unknown>;
  autoPassThreshold: number;
  decisionNote: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
}

export interface ApprovalCounts {
  total: number;
  byType: Record<ApprovalType, number>;
}

// Governance & config (0004_admin_config) — admin-service.
// SLA policy (19d).
export interface SlaPolicy {
  onTimeThresholdMinutes: number;
  healthyBandPct: number;
  criticalBandPct: number;
  updatedAt: string;
}

// Retention & backup (19e).
export type DataClass = 'FINANCIAL' | 'OPERATIONAL' | 'HR' | 'MARKETING';

export interface RetentionPolicy {
  id: string;
  dataset: string;
  windowLabel: string;
  windowDays: number;
  /** M23-21: what kind of data this is; FINANCIAL is never purged. */
  dataClass: DataClass;
  /** Server-derived from dataClass — do not compute this in the UI. */
  purgeExempt: boolean;
  updatedAt: string;
}
/**
 * What the nightly dump and the weekly tested-restore drill last reported (H-37).
 * "NONE" = that job has never run. The drill verdict is separate from the backup's
 * because a dump existing and a dump having been restored are different claims.
 */
export interface BackupStatus {
  status: string;
  lastBackupAt: string | null;
  detail: string | null;
  drillStatus: string;
  lastDrillAt: string | null;
  drillDetail: string | null;
}
export interface RetentionOverview {
  policies: RetentionPolicy[];
  backup: BackupStatus;
}

// Security policy (19b). Active sessions are NOT here — they live in auth-service.
export interface SecurityPolicy {
  idleTimeoutMinutes: number;
  require2fa: boolean;
  ipAllowlist: string[];
  updatedAt: string;
}

// Per-admin notification prefs (23a). Event ids are canonical; labels are i18n on the web.
export type NotificationEventId =
  'criticalSla' | 'newFranchiseApp' | 'morningSummary' | 'aiAccessRequest' | 'salesWeekly' | 'aiAgent' | 'aiLead' | 'aiCs' | 'maintenanceDue' | 'visitFinding' | 'payoutPending' | 'systemIncident' | 'dailyDigest' | 'closingDigest';
export interface NotificationChannelPref {
  id: NotificationEventId;
  push: boolean;
  email: boolean;
  wa: boolean;
}
export interface AdminNotificationPrefs {
  events: NotificationChannelPref[];
  updatedAt: string;
}

// First-run onboarding wizard state (23b).
export type OnboardingStep =
  'verify2fa' | 'addDepot' | 'inviteHeadOffice' | 'setPricingTax' | 'enablePayments';
export interface OnboardingState {
  verify2fa: boolean;
  addDepot: boolean;
  inviteHeadOffice: boolean;
  setPricingTax: boolean;
  enablePayments: boolean;
  updatedAt: string;
}

// Depot CRM — depot-scoped customer directory (Depot Operator 6a/7a, Manager 12b).
// `Customer` is already taken, so these are prefixed. There is no member tier here: the old
// BASIC column was dead (nothing wrote it); the real tier lives in loyalty-service.
export interface DepotCustomer {
  id: string;
  fullName: string | null;
  phone: string | null;
  // null = aggregate not computed yet (cross-service unwired); render as "—".
  orderCount: number | null;
  gallonsOnLoan: number | null;
  /** Of `gallonsOnLoan`, held longer than the depot's limit. Null = not known — never 0. */
  overdueGallons: number | null;
  /** When the oldest gallon still out was handed over; null when none is out or unknown. */
  oldestGallonAt: string | null;
  depositHeldIdr: number | null;
  lastOrderAt: string | null;
  isSubscriber: boolean | null;
  /** CRM lifecycle segment (Fase 4); null when order data is unavailable. */
  segment: 'BARU' | 'AKTIF' | 'INACTIVE' | null;
}

/** Depot CRM lifecycle dashboard (Fase 4, /dashboard/crm). */
export interface CrmDashboard {
  counts: { baru: number; aktif: number; inactive: number; total: number };
  repeatRatePct: number;
  followUps: CrmFollowUp[];
}

export interface CrmFollowUp {
  customerId: string;
  name: string | null;
  phone: string | null;
  lastOrderAt: string | null;
  daysSinceLastOrder: number | null;
  orderCount: number;
  totalSpentIdr: number;
}

export interface DepotCustomerAddress {
  id: string;
  label: string;
  recipientName: string;
  phone: string;
  addressLine: string;
  city: string;
  province: string;
  latitude: number | null;
  longitude: number | null;
  isPrimary: boolean;
  /** CA-2-53: sent back with a pin fix. */
  updatedAt?: string;
  /** null while the depot serviceRadiusKm port is unwired. */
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
    // null = aggregate not computed yet (cross-service unwired); render as "—".
    isSubscriber: boolean | null;
    orderCount: number | null;
    totalSpentIdr: number | null;
    gallonsOnLoan: number | null;
    /** Of `gallonsOnLoan`, held longer than the depot's limit. Null = not known — never 0. */
    overdueGallons: number | null;
    /** When the oldest gallon still out was handed over; null when none is out or unknown. */
    oldestGallonAt: string | null;
    depositHeldIdr: number | null;
    churnRisk: 'LOW' | 'MEDIUM' | 'HIGH' | null;
  };
  addresses: DepotCustomerAddress[];
  depositLedger: DepotDepositLedgerEntry[];
  recentOrders: DepotRecentOrder[];
}

// Depot Operator reports (design 2d Laporan harian / 7d Laporan mingguan). orders/
// revenue/gallonsDelivered/revenueByDay/topProducts/perCourier are real order-service
// figures; the cash columns are read from payment-service and gallon returns from
// depot-service, each null when its owner could not be read.
export interface DepotDailyCourier {
  name: string;
  completed: number;
  failed: number;
  /** Null = payment-service could not be read; not 0, which reads as "collected nothing". */
  codIdr: number | null;
}

export interface DepotDailyReport {
  depotId: string;
  date: string;
  orders: number;
  revenueIdr: number;
  gallonsDelivered: number;
  // null = order-service can't join the source yet (depot gallon-returns / payment COD);
  // render "—", never a fabricated 0.
  gallonsReturned: number | null;
  gallonsDamaged: number | null;
  /** Cash the couriers brought back on the day's delivery orders. Excludes counter sales. */
  codCollectedIdr: number | null;
  /** Counter cash payment-service booked against this depot in the same window. */
  cashInDrawerIdr: number | null;
  failedDeliveries: number;
  perCourier: DepotDailyCourier[];
  /** All 24 hours of the business day; hours with no orders are present as zeros. */
  byHour: DepotHourBucket[];
  /** Counter sales by the cashier who rang them, biggest first. `cashierId` null = not recorded. */
  perCashier: DepotDailyCashier[];
  /** #27: counter galon sales split by whether an empty came back at the till. */
  refillSplit: DepotRefillSplit;
}

/** #27: counter sales classified by whether the buyer exchanged an empty galon. */
export interface DepotRefillSplit {
  refill: number;
  partial: number;
  beli: number;
  notAsked: number;
}

/** One hour (0..23, business time zone) of a depot report. */
export interface DepotHourBucket {
  hour: number;
  orders: number;
  revenueIdr: number;
}

export interface DepotDailyCashier {
  cashierId: string | null;
  label: string | null;
  orders: number;
  revenueIdr: number;
  /** Buyers this cashier sold to for the first time today (absent from an older server). */
  newBuyers?: number;
}

export interface DepotWeeklyReport {
  depotId: string;
  from: string;
  to: string;
  orders: number;
  revenueIdr: number;
  avgPerDayIdr: number;
  revenueByDay: { day: string; revenueIdr: number }[];
  /** The window by hour of day; hours with no orders are present as zeros. */
  byHour: DepotHourBucket[];
  topProducts: { label: string; qty: number }[];
  topCourier?: { name: string; delivered: number; rating?: number };
}

// Cross-depot comparison (order-service reports depot-compare, design 14d). orders/revenue
// are real; SLA/wastage/net-profit have no order-service source so the compare page shows "—".
export interface ReportDepotCompareRow {
  depotId: string;
  orders: number;
  revenueIdr: number;
  // Read from delivery-service / depot-service / hr-service. Null when a source could not
  // be read, or when the window is open-ended (they are all range reads) — never 0.
  /** On-time share, 0..100 with one decimal. */
  slaPct: number | null;
  /** Gallons that came back damaged in the window. */
  wastageGallons: number | null;
  netProfitIdr: number | null;
}
export interface ReportDepotCompare {
  from: string | null;
  to: string | null;
  depots: ReportDepotCompareRow[];
}

// Per-courier commission for a depot over a window (delivery-service commission, design 11c).
// Every figure is real: `delivered` + `shortfallIdr` from delivery-service's own records,
// `grossIdr` + `paidDeliveries` from what payout-service actually credited the courier
// (audit E-1 — this used to be `delivered × a flat rate configured in a service that pays
// nobody`, so the manager's report and the courier's ledger never matched). courierId is the
// driver id — the console resolves the display name from the active drivers roster.
export interface CommissionCourier {
  courierId: string;
  delivered: number;
  /** Deliveries the payer paid for. Below `delivered` = an earning push was lost. */
  paidDeliveries: number;
  grossIdr: number;
  shortfallIdr: number;
  netIdr: number;
}
export interface CommissionRun {
  depotId: string;
  from: string;
  to: string;
  couriers: CommissionCourier[];
  /** Null when `source` is 'unavailable' — never a figure worked out without the payer. */
  totalIdr: number | null;
  source: 'payout' | 'unavailable';
}

// One depot's customer ratings aggregate (order-service reports depot-ratings, design 14b).
// average/count/distribution/recent are all real order-review data.
export interface DepotRatingsReport {
  depotId: string;
  from: string | null;
  to: string | null;
  average: number | null;
  count: number;
  distribution: Record<'1' | '2' | '3' | '4' | '5', number>;
  recent: {
    /** Flow PR-2a. Optional: absent from a server older than this screen. */
    orderId?: string;
    customerId?: string;
    customerName: string;
    stars: number;
    comment: string | null;
    createdAt: string;
  }[];
}

/** The cash terms behind `netCashFlowIdr` (arus kas bersih); each null when its owning service could not be read. */
export interface ReportProfitBreakdown {
  revenueIdr: number;
  /** Purchases RECEIVED in the month, not accrual cost of goods sold — the catalog has no unit cost. */
  cogsIdr: number | null;
  opexIdr: number | null;
  payrollIdr: number | null;
}

// #34: the public "lacak pesanan" projection — deliberately minimal, nothing a stranger
// holding the link should not see (no recipient name, phone, address, or courier phone).
export interface PublicTracking {
  orderNumber: string;
  status: OrderStatus;
  city: string;
  driverFirstName: string | null;
  estimatedArrivalAt: string | null;
  statusHistory: { status: OrderStatus; changedAt: string }[];
  /** HD-4: a WhatsApp order to pay by QRIS, still waiting for its money. */
  waQris?: { amount: number; qrisImageUrl: string; proofSent: boolean };
}

// One depot's monthly ops review (order-service reports depot-monthly). orders/revenue/
// activeCustomers are real; slaPct comes from delivery-service and netProfitIdr from
// depot-service + hr-service — each null when its source could not be read, never 0.
export interface ReportDepotMonthly {
  /**
   * False when the reader may not see pay figures (payrollRead, owner decision 2026-11-19):
   * payroll and every figure net of it are null BY DESIGN, not unread. Absent = an older server.
   */
  payVisible?: boolean;
  depotId: string;
  month: string;
  orders: number;
  revenueIdr: number;
  activeCustomers: number;
  refundedIdr: number;
  /**
   * Arus kas bersih: (revenue − refunded) − purchases − net payroll − cash out. Null the moment
   * ANY term is missing — see `profitBreakdown` for which one. Not laba bersih: that is the
   * depot P&L's `netProfitIdr` (OperationalMonthlyPnl). Optional: an older order-service
   * image sends only the deprecated name below.
   */
  netCashFlowIdr?: number | null;
  /** Deprecated: the same figure as netCashFlowIdr, for the installed Ops app. */
  netProfitIdr: number | null;
  profitBreakdown: ReportProfitBreakdown;
  /** On-time share for the month, 0..100 with one decimal. Null when nothing was delivered. */
  slaPct: number | null;
  // Depot SOP: the monthly review is read in galon, against last month.
  gallons: number;
  prevGallons: number;
  gallonsDelta: number;
  /** null when last month sold nothing — there is no percentage to report off zero. */
  growthPct: number | null;
  avgGallonsPerDay: number;
  /**
   * Approvals reviewed, stock-count variance and settlement variance for the month.
   * Null = depot-service could not be read; zeroes = a genuinely clean month.
   */
  governance: ReportDepotGovernance | null;
  topCourier?: { name: string; delivered: number };
}

export interface ReportDepotGovernance {
  /** Approvals a PERSON decided; an auto-passed one is not review. */
  approvalsReviewed: number;
  /** Net rupiah value of the month's stock counts; negative = the shelves held less. */
  opnameVarianceIdr: number;
  /** COD deposited minus expected, across the days the depot actually closed. */
  settlementVarianceIdr: number;
  /** Days closed in the month — the cover behind the variance above. */
  daysClosed: number;
}

// Depot wastage summary (depot-service inventory wastage). qty is real lost quantity per
// item; lossIdr/totalLossIdr present only where the line carries a sellPrice.
export interface InventoryWastageItem {
  label: string;
  qty: number;
  lossIdr?: number;
}
export interface InventoryWastageSummary {
  depotId: string;
  from: string | null;
  to: string | null;
  totalLossIdr?: number;
  byItem: InventoryWastageItem[];
}

// ── Depot water-meter reconciliation (order-service) ──

/** One day's dial readings, in cubic metres. Litres are always derived. */
export interface MeterReading {
  depotId: string;
  date: string;
  openingM3: number;
  closingM3: number | null;
  sourceOpeningM3: number | null;
  sourceClosingM3: number | null;
  /** #24: 0..100, read at the same two moments. Null = not measured, never 0% full. */
  openingTankPct: number | null;
  closingTankPct: number | null;
  openedBy: string;
  openedAt: string;
  closedBy: string | null;
  closedAt: string | null;
  alertedAt: string | null;
  note: string | null;
  /**
   * Owner decision 2026-11-20: the latest correction of a previous day (who, when, why).
   * Absent from a server older than the change.
   */
  correctedAt?: string | null;
  correctedBy?: string | null;
  correctionReason?: string | null;
  /** CA-2-53: the version a form edits against. */
  updatedAt: string;
}

/** #24: the tank read as litres and a rough time-to-empty, never a guessed rate. */
export interface TankStatus {
  levelPct: number | null;
  liters: number | null;
  capacityLiters: number;
  avgDailyLiters: number | null;
  hoursRemaining: number | null;
}

/**
 * Meter vs sales for one day. Every nullable field is null for a REASON — the day is
 * not closed yet, nothing was delivered to price the gap with, the raw-water meter was
 * not read. Render those as "—", never as 0.
 */
export interface MeterReconciliation {
  depotId: string;
  date: string;
  reading: MeterReading | null;
  meterLiters: number | null;
  soldLiters: number;
  /** Order lines with no recorded volume; the variance excludes them. */
  unmeasuredLines: number;
  gallonsDelivered: number;
  revenueIdr: number;
  /** Decision 27-A: the gallon lines of the day's counting orders, and how many gallons they were. */
  gallonSalesIdr: number;
  gallonsSold: number;
  varianceLiters: number | null;
  varianceGallons: number | null;
  varianceIdr: number | null;
  roYieldPct: number | null;
  referenceVolumeMl: number;
  toleranceLiters: number;
  overTolerance: boolean;
  tank: TankStatus;
  /** "Dikoreksi oleh X": the corrector's name, when the server could resolve it. */
  correctedByName?: string | null;
}

export interface MeterHistoryRow {
  day: string;
  meterLiters: number | null;
  soldLiters: number;
  varianceLiters: number | null;
  varianceGallons: number | null;
  varianceIdr: number | null;
  sourceLiters: number | null;
  roYieldPct: number | null;
}

// ── Depot-manager console (depot-service, design 13a/13c/14a/14c/14d/15c/15d/16b) ──

// Monthly depot targets (13a). Actuals are derived in the page from order/delivery reports.
export interface DepotTarget {
  id: string;
  depotId: string;
  month: string;
  revenueTargetIdr: number;
  ordersTarget: number;
  slaTargetPct: number;
  newCustomersTarget: number;
  /** Gallons sold in the month (AI read metric G-01); 0 = not set. */
  gallonsTarget: number;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

// Depot cashbook (14c). direction IN/OUT; summary is computed server-side over the window.
export type CashDirection = 'IN' | 'OUT';
export interface CashbookEntry {
  id: string;
  depotId: string;
  direction: CashDirection;
  category: string;
  label: string;
  amountIdr: number;
  occurredAt: string;
  sourceRef: string | null;
  /**
   * CA-2-22: the entry this one cancels, for a correction.
   *
   * The book is append-only on purpose — a ledger you can edit is a ledger nobody can
   * audit — so a mistake is put right by posting the opposite. Null on every ordinary
   * entry.
   */
  reversesId: string | null;
  /** Why it was corrected. Always set when `reversesId` is. */
  reversalReason: string | null;
  actorId: string;
  createdAt: string;
}
/** One cashier's turn at the counter (depot-service). */
export interface CashierShift {
  id: string;
  depotId: string;
  cashierId: string;
  cashierName: string;
  status: 'OPEN' | 'CLOSED';
  openingFloat: number;
  openedAt: string;
  closedAt: string | null;
  countedCash: number | null;
  /** Float + cash taken, computed server-side. Null while the shift is open. */
  expectedCash: number | null;
  /** Counted − expected. Negative = short. */
  variance: number | null;
  note: string | null;
  /** A shortfall HQ rejected on THIS shift: the cashier owes it. */
  liabilityIdr?: number | null;
  /** What this cashier still owes from earlier shifts (DEP-05). */
  carriedLiabilityIdr?: number;
  liabilitySettledAt?: string | null;
  liabilityNote?: string | null;
}

export interface CashierShiftBoard {
  open: CashierShift[];
  closed: CashierShift[];
}

/** Whether a depot's day is closed (tutup buku) and what arrived after (GET daily-close). */
export interface DailyCloseView {
  close: { businessDate: string; closedAt: string; reopenedAt: string | null } | null;
  lateEntries: number;
  lateAmountIdr: number;
}

/*
 * The nightly closing report, copied from services/depot-service/src/domain/closing.ts in the
 * same order. A null figure could not be read: it is drawn as a dash, never as 0.
 */
export type ClosingKind = 'KASIR' | 'ANTARAN' | 'AMBIL' | 'RESELLER';

export type StockItem = 'GALON_KOSONG' | 'TUTUP' | 'SEGEL' | 'TISU';

export interface ClosingSalesLine {
  kind: Exclude<ClosingKind, 'RESELLER'>;
  productName: string;
  unitPriceIdr: number;
  quantity: number;
  amountIdr: number;
  isGallon: boolean;
}

export interface ClosingSales {
  lines: ClosingSalesLine[];
  reseller: {
    notas: number;
    gallons: number;
    otherUnits: number;
    amountIdr: number;
    avgGallonPriceIdr: number | null;
  } | null;
  free: { units: number; gallons: number };
  otherDiscountIdr: number;
  ongkir: { notas: number; gallons: number; amountIdr: number };
  adjustmentIdr: number;
  gallons: number;
  revenueIdr: number;
}

export interface ClosingNotaRow {
  id: string;
  orderNumber: string;
  at: string;
  status: string;
  countsAsSale: boolean;
  voidReason: string | null;
  kind: ClosingKind | null;
  buyer: string;
  gallons: number;
  freeGallons: number;
  totalIdr: number;
  methods: string[] | null;
  cashierName: string | null;
  courierName: string | null;
}

export interface ClosingCashierRow {
  cashierId: string;
  name: string;
  notas: number;
  gallons: number;
  revenueIdr: number;
  cashIdr: number | null;
  nonCashIdr: number | null;
}

export interface ClosingCourierRow {
  courierId: string;
  name: string;
  delivered: number;
  failed: number;
  gallons: number;
  ongkirIdr: number;
  cashCollectedIdr: number | null;
  expectedIdr: number | null;
  depositedIdr: number | null;
  shortfallIdr: number | null;
  settlements: number | null;
}

export interface ClosingMoneyOutItem {
  kind: 'FUEL' | 'KASBON' | 'OTHER' | 'ONGKIR';
  id: string;
  label: string;
  amountIdr: number;
  at: string | null;
  requestedBy: string | null;
  approvedBy: string | null;
  notas: number | null;
  gallons: number | null;
}

export type ClosingAttentionCode =
  | 'SOURCE_UNREADABLE'
  | 'NOTAS_CANCELLED'
  | 'NOTAS_VOIDED'
  | 'NOTAS_NOT_FINISHED'
  | 'REFUNDS'
  | 'PENDING_CLAIMS'
  | 'PENDING_KASBON'
  | 'FEE_WITHOUT_COURIER'
  | 'SALES_DO_NOT_ADD_UP'
  | 'DEPOSIT_NOT_ENTERED'
  | 'CASH_DIFFERENCE'
  | 'METER_NOT_READ'
  | 'METER_NOT_CLOSED'
  | 'METER_OVER_TOLERANCE'
  | 'STOCK_DIFFERENCE'
  | 'STOCK_NOT_COUNTED'
  | 'STOCK_OPENING_OLD'
  | 'NO_NONCASH_PAYMENTS';

export interface ClosingAttentionItem {
  code: ClosingAttentionCode;
  count?: number;
  amountIdr?: number;
  detail?: string;
}

export interface ClosingStockRow {
  item: StockItem;
  openingQty: number | null;
  openingDate: string | null;
  receivedQty: number | null;
  usedQty: number | null;
  expectedQty: number | null;
  countedQty: number | null;
  differenceQty: number | null;
}

export interface ClosingReport {
  version: 1;
  depotId: string;
  depotName: string;
  date: string;
  summary: {
    gallonsSold: number | null;
    revenueIdr: number | null;
    cashToDepositIdr: number | null;
    depositedCashIdr: number | null;
    cashDifferenceIdr: number | null;
    meterVarianceGallons: number | null;
  };
  meter: {
    openingM3: number;
    closingM3: number | null;
    openedAt: string;
    closedAt: string | null;
    openedByName: string | null;
    closedByName: string | null;
    meterLiters: number | null;
    meterGallons: number | null;
    gallonsSold: number;
    varianceGallons: number | null;
    varianceIdr: number | null;
    overTolerance: boolean;
    tankPct: number | null;
  } | null;
  sales: ClosingSales | null;
  notas: ClosingNotaRow[] | null;
  cashiers: ClosingCashierRow[] | null;
  couriers: ClosingCourierRow[] | null;
  moneyIn: {
    cashCounterIdr: number;
    cashDeliveryIdr: number;
    cashIdr: number;
    qrisIdr: number;
    transferIdr: number;
    otherIdr: number;
    nonCashIdr: number;
    nonCashRows: { orderId: string; orderNumber: string | null; method: string; amountIdr: number; paidAt: string }[];
  } | null;
  moneyOut: {
    totalIdr: number;
    fuelIdr: number;
    kasbonIdr: number;
    otherIdr: number;
    ongkirIdr: number;
    items: ClosingMoneyOutItem[];
  } | null;
  deposit: {
    cashInIdr: number | null;
    outIdr: number | null;
    expectedIdr: number | null;
    depositedIdr: number | null;
    differenceIdr: number | null;
  };
  gallons: { returned: number; damaged: number; issued: number };
  stock: ClosingStockRow[];
  attention: ClosingAttentionItem[];
  note: string | null;
}

/** `GET daily-close/report`: the sheet frozen at the close, or the day as it stands. */
export interface ClosingView {
  frozen: boolean;
  close: { closedAt: string; closedByName: string | null } | null;
  report: ClosingReport;
}

/** `POST daily-close` from the closing screen. A blank stock field is left out, never sent as 0. */
export interface CloseDayBody {
  businessDate: string;
  note?: string;
  closing: {
    depositedCashIdr: number;
    stock: { item: StockItem; counted?: number; received?: number }[];
    /** The cash to hand in this screen showed: the server refuses (409) when it has moved. */
    seenExpectedIdr: number;
  };
}

/** The same for a month, plus the days of it still open (GET monthly-close). */
export interface MonthlyCloseView {
  close: { businessMonth: string; closedAt: string; reopenedAt: string | null } | null;
  missingDays: string[];
}

export interface CashbookResponse {
  entries: CashbookEntry[];
  summary: { inIdr: number; outIdr: number; netIdr: number };
}

/** How the cash book groups what went out: Bensin, Kasbon, Bon lain, Ongkir kurir. */
export type CashOutKind = 'FUEL' | 'KASBON' | 'OTHER' | 'ONGKIR';

/**
 * One depot's cash day (depot-service `cashbook/day`), owner decision 2026-12-30.
 *
 * Kas bersih = (cashIn + nonCash) - out, and the cash to hand in = cashIn - out. A figure the
 * server could not read is null and is drawn as a dash: a 0 would name an amount to hand in.
 */
export interface CashDay {
  depotId: string;
  /** The business (WIB) day, YYYY-MM-DD. */
  date: string;
  /** Cash sales paid in the day: the counter and courier COD. */
  cashIn: { totalIdr: number; counterIdr: number; deliveryIdr: number; count: number } | null;
  /** Every other method paid in the day. `otherIdr` is e-wallet and virtual account. */
  nonCash: {
    totalIdr: number;
    qrisIdr: number;
    transferIdr: number;
    otherIdr: number;
    count: number;
  } | null;
  /** Expense claims and kasbon approved in the day, oldest first. */
  out: {
    totalIdr: number;
    fuelIdr: number;
    kasbonIdr: number;
    otherIdr: number;
    /**
     * Courier ongkir, paid in cash from the till every night (owner decision 2026-12-30): the
     * delivery fees of the day's live notas, per courier. Present when the day was asked with
     * `fees=1`, and then already inside `totalIdr`, `netIdr` and `cashToDepositIdr`.
     */
    ongkirIdr?: number;
    /** `at` is null for an ONGKIR row: it is owed for the day, not approved at a moment. */
    items: { kind: CashOutKind; id: string; label: string; amountIdr: number; at: string | null }[];
  } | null;
  netIdr: number | null;
  cashToDepositIdr: number | null;
}

// Order disputes (15c).
export type DisputeCategory = 'WRONG_ITEM' | 'NOT_RECEIVED' | 'OVERCHARGED' | 'QUALITY' | 'OTHER';
export type DisputeStatus = 'OPEN' | 'RESOLVED' | 'REJECTED';
export type DisputeResolution = 'REFUND' | 'RESEND' | 'REJECTED';
export interface OrderDispute {
  id: string;
  depotId: string;
  orderRef: string;
  customerName: string;
  category: DisputeCategory;
  description: string;
  amountIdr: number;
  courierName: string | null;
  status: DisputeStatus;
  resolution: DisputeResolution | null;
  resolutionNote: string | null;
  raisedBy: string;
  resolvedBy: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

// Equipment maintenance (14a). Due by days OR by water volume, whichever comes first (HD-15);
// status is derived from nextDueAt and the meter at read time.
export type MaintenanceStatus = 'DUE' | 'SOON' | 'HEALTHY' | 'NEW';
export interface MaintenanceItem {
  id: string;
  depotId: string;
  name: string;
  category: string;
  /** Null for a volume-only item. */
  intervalDays: number | null;
  /** Cubic metres through the depot meter between services; null for a days-only item. */
  intervalM3: number | null;
  lastServicedAt: string | null;
  /** Null for a volume-only item. */
  nextDueAt: string | null;
  status: MaintenanceStatus;
  daysSinceService: number;
  /** Null when there is no volume limit or the meter could not be read; never 0 for "unknown". */
  m3SinceService: number | null;
  /** Complete days since the service with no closed meter reading. */
  meterDaysMissing: number | null;
  dueBy: 'DAYS' | 'VOLUME' | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

// B2B wholesale price tiers (15d).
export interface WholesaleTier {
  id: string;
  depotId: string;
  productId: string | null;
  label: string;
  minQty: number;
  maxQty: number | null;
  priceIdr: number;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

// Manager-managed standing orders (16b). Distinct from the customer `Subscription` above.
export type DepotSubscriptionCadence = 'DAILY' | 'EVERY_3_DAYS' | 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY';
export type DepotSubscriptionStatus = 'ACTIVE' | 'PAUSED' | 'CANCELLED';
export interface DepotSubscription {
  id: string;
  depotId: string;
  customerId: string | null;
  customerName: string;
  productLabel: string;
  quantity: number;
  cadence: DepotSubscriptionCadence;
  status: DepotSubscriptionStatus;
  nextRunAt: string | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

// Weekly team huddle (13c).
export interface HuddleAgendaItem {
  title: string;
  note: string;
}
export interface HuddleActionItem {
  text: string;
  assignee: string;
  done: boolean;
}
export interface HuddleNote {
  id: string;
  depotId: string;
  weekStart: string;
  heldAt: string;
  attendance: string | null;
  agenda: HuddleAgendaItem[];
  actionItems: HuddleActionItem[];
  recordedBy: string;
  createdAt: string;
  updatedAt: string;
}

// Depot-scoped loyalty rollup (17a) — aggregated over the depot's own customers.
export interface DepotLoyaltySummary {
  depotId: string;
  totalMembers: number;
  pointsOutstanding: number;
  redeemedThisMonth: number;
  tiers: { REGULAR: number; SILVER: number; GOLD: number; PLATINUM: number };
}

// Depot-scoped referral rollup (17b). `customerName` is the referrer's name, or the masked phone
// of an account with none; null when the viewer's role may not see customer names.
export interface DepotReferralTopReferrer {
  customerId: string;
  customerName?: string | null;
  referralCount: number;
  pointsEarned: number;
}
export interface DepotReferralSummary {
  depotId: string;
  invited: number;
  qualified: number;
  conversionPct: number;
  pointsAwarded: number;
  topReferrers: DepotReferralTopReferrer[];
}

// Shift handover checklist (14d).
export type HandoverItemState = 'DONE' | 'PARTIAL' | 'PENDING';
export interface HandoverItem {
  title: string;
  subtext: string;
  state: HandoverItemState;
}
export interface ShiftHandover {
  id: string;
  depotId: string;
  fromShift: string;
  toShift: string;
  fromStaff: string;
  toStaff: string;
  items: HandoverItem[];
  note: string | null;
  signedAt: string | null;
  recordedBy: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * C12: the server's price for a counter basket. `totalIdr` is what the till charges — the
 * cashier screen stopped adding shelf prices up itself, because the discount layer (tier,
 * agen band, voucher) only ever existed on the server.
 */
/** What the counter learns about a typed phone number — nothing beyond this. */
export interface CounterCustomerLookup {
  registered: boolean;
  firstName: string | null;
}

/** The cashier's own tally for the open shift. Not the drawer: no cash figure. */
export interface CounterShiftSummary {
  orderCount: number;
  revenueIdr: number;
}

export interface AppliedPromo {
  /** The rule behind it, so the till ticks it on the strip. Absent from an older server. */
  ruleId?: string;
  name: string;
  /** PRICE is already out of the subtotal; ORDER is inside discountIdr; SHIPPING inside the ongkir. */
  effect: 'PRICE' | 'FREE' | 'ORDER' | 'SHIPPING' | 'GIFT';
  amountIdr: number;
}

export interface CounterQuote {
  /** Absent from a server that predates the promo breakdown. */
  appliedPromos?: AppliedPromo[];
  /** The identified buyer has no earlier order, so first-order-only promos apply. */
  firstOrder?: boolean;
  /** A new buyer held back from that promo by this cashier's daily ceiling. */
  firstOrderCapped?: boolean;
  /**
   * Units handed over at no charge (buy-X-get-Y, bundle gifts), per product. They leave the
   * depot and the stock like any other unit. Absent from a server that predates it.
   */
  freeItems?: { productId: string; quantity: number }[];
  subtotalIdr: number;
  discountIdr: number;
  totalIdr: number;
  /** The agen band priced this basket; the screen badges it. */
  agen: boolean;
  catalogFallback: string | null;
  /** C11: the ongkir already inside totalIdr, 0 for a pick-up. Its own line at the till. */
  shippingIdr: number;
  /** promo-service could not be read: priced without promos. Absent from an older server. */
  promoUnavailable?: boolean;
}

/**
 * CA-1-20 — the answer `POST /payroll/generate-batch` has always given, finally rendered.
 *
 * `failed` is the half that matters: a batch that quietly skipped somebody is worse than no
 * batch at all, because a missing payslip is invisible until payday.
 */
export interface GenerateBatchFailure {
  employeeId: string;
  name: string;
  reason: string;
}

export interface GenerateBatchResult {
  generated: number;
  failed: GenerateBatchFailure[];
}

/** PRD-1: one recorded move of a product's base price, for the HQ catalog panel. */
export interface PriceChange {
  id: string;
  productId: string;
  /** The staff account that made the change. */
  changedBy: string;
  /** That staff member by name; null when auth-service could not name the account. */
  changedByName?: string | null;
  fromPrice: number;
  toPrice: number;
  changedAt: string;
}

/** `GET reports/rating-by-depot`: the average per depot with how many reviews it rests on. */
export interface RatingByDepotReport {
  from: string | null;
  to: string | null;
  items: { depotId: string; rating: number; reviewCount: number }[];
}

/** HD-14: a depot's quality hold (the note is staff text, shown to staff only). */
export interface QualityHold {
  id: string;
  depotId: string;
  status: 'ACTIVE' | 'ENDED';
  reasonCode: 'LAB_FAIL' | 'PERMIT' | 'COMPLAINT' | 'OTHER';
  note: string | null;
  startedAt: string;
  endedAt: string | null;
  endRetestId: string | null;
}

export interface DepotLabTest {
  id: string;
  depotId: string;
  kind: 'FISIK_MIKRO' | 'KIMIA' | 'ECOLI' | 'LENGKAP';
  takenOn: string;
  resultOn: string;
  result: 'PASS' | 'FAIL';
  labName: string;
  reportNo: string;
  recordedByRole: string;
  createdAt: string;
}

export interface DepotPermit {
  id: string;
  depotId: string;
  kind: string;
  number: string;
  validUntil: string;
}

// ---- B2B prospects (customer-service) ----
export type ProspectStatus = 'NEW' | 'CONTACTED' | 'VISITED' | 'INTERESTED' | 'CONVERTED' | 'LOST' | 'DO_NOT_CONTACT';

/** A list row: the business, never a person (no phone, contact or note). */
export interface ProspectRow {
  id: string;
  name: string;
  category: string;
  address: string | null;
  latitude: number;
  longitude: number;
  kecamatanCode: string | null;
  kelurahanCode: string | null;
  ownerDepotId: string | null;
  ownerSource: 'AUTO' | 'HQ';
  status: ProspectStatus;
  assignedToId: string | null;
  source: string;
  sourceDate: string | null;
  createdAt: string;
  updatedAt: string;
  hasPhone: boolean;
}

export interface ProspectVisit {
  id: string;
  outcome: string;
  distanceM: number;
  visitedAt: string;
}

/** One prospect as a Work holder opens it. */
export interface ProspectDetail extends ProspectRow {
  phoneE164: string | null;
  contactName: string | null;
  note: string | null;
  licence: string | null;
  sourceId: string | null;
  sourceDataset: string | null;
  customerId: string | null;
  convertedAt: string | null;
  lostReason: string | null;
  assignedAt: string | null;
  lastActivityAt: string | null;
  /** Only on GET /:id. */
  visits?: ProspectVisit[];
}

/** POST /:id/visits: the row after the check-in (status may have moved to VISITED) and the visit. */
export interface ProspectVisitResult {
  prospect: ProspectDetail;
  visit: ProspectVisit;
}

export interface ProspectPage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface ProspectCoverage {
  total: number;
  onMap: number;
  byCategory: { category: string; total: number; withPhone: number; withPhonePct: number }[];
  byStatus: { status: ProspectStatus; total: number }[];
  bySource: { source: string; total: number }[];
  dataAge: { newestDays: number; medianDays: number; oldestDays: number } | null;
  thirdPartyCostIdr: number | null;
}

export interface ProspectAssignee {
  id: string;
  name: string;
}

// WhatsApp number 1 (crm-service, HD-12/HD-13).
export interface WaCode {
  id: string;
  code: string;
  expiresAt: string;
  link: string;
}
export type WaMeState = 'GRANTED' | 'STOPPED' | 'NONE';
export interface WaMe {
  state: WaMeState;
  /** `+62 8xx-xxxx-1234`, already masked by the server. */
  phone: string | null;
  /** HD-24: the promo switch; only present while WhatsApp promo is on. */
  promo?: WaMeState;
}
/** HD-24: who a WhatsApp promo would reach and why the rest are left out. */
export interface WaPreview {
  eligible: number;
  excluded: Record<'NO_CONSENT' | 'STOPPED' | 'FREQUENCY' | 'NO_ACCOUNT', number>;
  /** null = no rate entered yet. */
  estimatedCostIdr: number | null;
  roomThisMonth: number;
}
/** HD-24: counts only, from the message ledger. */
export interface WaResults {
  queued: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  failedCodes: Record<string, number>;
  cancelled: number;
  skipped: Record<string, number>;
  stoppedAfter: number;
  costIdr: number | null;
  ordersSince: { days: number; customers: number } | null;
}
export type WaContactState = 'OPTED_IN' | 'STOPPED' | 'NONE';
export type WaCategory = 'UTILITY' | 'MARKETING' | 'AUTHENTICATION' | 'SERVICE';
export type WaTemplateStatus = 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'PAUSED';
export interface WaOverview {
  state: 'OFF' | 'INCOMPLETE' | 'PAUSED' | 'ON';
  missing: string[];
  month: string;
  categories: {
    category: WaCategory;
    monthlyMessages: number | null;
    rateIdr: number | null;
    monthlyCostIdr: number | null;
    paused: boolean;
    messages: number;
    costIdr: number | null;
  }[];
  templates: {
    id: string;
    name: string;
    language: string;
    event: string | null;
    category: string;
    bodyParams: number;
    status: string;
    statusReason: string | null;
  }[];
  problems: { id: string; status: string; skipReason: string | null; templateName: string; createdAt: string }[];
}
