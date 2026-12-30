import { randomBytes, randomUUID } from 'node:crypto';

import { Optional, Inject, Injectable, Logger } from '@nestjs/common';
import {
  AuthenticatedUser,
  alertServerError,
  assertDepotAccess,
  localDayKey,
  maskedPhoneLabel,
  money,
  parkAuditBefore,
} from '@hydromart/platform';

import {
  BelowMinimumOrderError,
  ExpressUnavailableError,
  CatalogUnavailableError,
  DepotOnHoldError,
  DepotUnavailableError,
  CounterBasketChangedError,
  CounterTotalChangedError,
  CounterDeliveryUnavailableError,
  DuplicateCheckoutError,
  EmptiesReturnedExceedGallonsError,
  EmptyCartError,
  InsufficientStockError,
  InvalidStatusTransitionError,
  OrderAlreadyReviewedError,
  OrderAlreadyRoutedError,
  OrderNotReroutableError,
  OrderNotRoutedError,
  OrderNotReschedulableError,
  InvalidDeliveryScheduleError,
  StaleOrderStatusError,
  OrderAddressNotChangeableError,
  OrderNotCancellableError,
  OrderNotFoundError,
  OrderNotReviewableError,
  OutOfServiceAreaError,
  PinRequiredError,
  ProductUnavailableError,
  ResellerVoucherNotAllowedError,
  VoucherWithPromoError,
  AnonymousVoucherNotAllowedError,
  CounterBuyerUnresolvedError,
  ShippingVoucherAtCounterError,
  NoOpenShiftError,
  NotACounterSaleError,
  OrderAlreadyVoidedError,
  CounterSaleWithCourierError,
  VoidWindowClosedError,
  CounterSaleNotYoursError,
  CounterBelowMinimumError,
  CheckoutModeError,
  EmptiesRequiredError,
  FreeShippingNotForPickupError,
  NotAPickupOrderError,
  PickupDepotClosedError,
  PickupNoCourierError,
  PickupNoScheduleError,
  PickupNotOfferedError,
  PickupOrderFixedError,
  WaPaymentUnreadableError,
  WaQrisNotConfirmedError,
} from '../../domain/errors';
import {
  OrderStatus,
  PICKUP_HANDOVER_FROM,
  PICKUP_NO_COURIER_TARGETS,
  canTransitionFor,
  hasBeenDispatched,
  ADDRESS_CHANGEABLE_STATUSES,
  isCancellable,
  isVoidableInShift,
  notificationEventFor,
} from '../../domain/order-status';
import { isClosedOn } from '../../domain/opening-hours';
import {
  EXPRESS_WINDOW,
  RESCHEDULE_CUTOFF_MINUTES,
  SCHEDULE_HORIZON_DAYS,
  validateSchedule,
} from '../../domain/delivery-schedule';
import { can } from '@hydromart/access';
import { computePpn, dayStartUtc } from '@hydromart/platform';
import { TaxRatePort } from '../ports/tax-rate.port';
import { ANONYMOUS_CUSTOMER_ID } from '../../domain/anonymous';
import { selectNearestDepot } from '../../domain/geo';
import { isOpenAt } from '../../domain/opening-hours';
import {
  AppliedPromoSummary,
  applyOnePromo,
  promoQuoteLine,
  stockLinesFor,
  summarizeAppliedPromos,
  voucherLinesFor,
} from '../../domain/promo-adjustment';
import {
  galonQuantity,
  priceLines,
  resellerApplies,
  resellerDiscountFor,
} from '../../domain/pricing';
import { OrderConfigService } from '../../config/order-config.service';
import { Page, buildPage } from '../pagination';
import { CartRepository } from '../ports/cart.repository';
import {
  CreateOrderData,
  CreateOrderItemData,
  DeliveryAddressSnapshot,
  OrderQuery,
  OrderRecord,
  OrderRepository,
  OrderReviewRecord,
  OrderValue,
  PublicTrackingRecord,
  TrackingSubject,
  RatingSummary,
  WaPaymentMethod,
} from '../ports/order.repository';
import type { WaPaymentPort } from '../ports/wa-order.port';
import { CatalogProduct, ProductCatalogPort } from '../ports/product-catalog.port';
import { DepotDirectoryPort, DepotLocation } from '../ports/depot-directory.port';
import { CustomerDirectoryPort } from '../ports/customer-directory.port';
import { DepotPrice, DepotPricingPort } from '../ports/depot-pricing.port';
import { LoyaltyCoordinationPort } from '../ports/loyalty-coordination.port';
import { ReferralCoordinationPort } from '../ports/referral-coordination.port';
import { RecommendationCoordinationPort } from '../ports/recommendation-coordination.port';
import { FranchiseRevenuePort } from '../ports/franchise-revenue.port';
import { GallonIssuePort } from '../ports/gallon-issue.port';
import { CashierShiftPort } from '../ports/cashier-shift.port';
import { PaymentReversalPort } from '../ports/payment-reversal.port';
import { OrderPaymentRow, PaymentsOfOrdersPort } from '../ports/outreach-lookups.port';
import { ForecastCoordinationPort } from '../ports/forecast-coordination.port';
import { MembershipPort, MembershipRate } from '../ports/membership.port';
import {
  ResellerDiscount,
  ResellerDiscountPort,
  ResellerLookup,
} from '../ports/reseller-discount.port';
import { NotificationPort } from '../ports/notification.port';
import { AutoApplyGift } from '../ports/promo-auto-apply.port';
import { PromoPort, VoucherLine } from '../ports/promo.port';
import {
  AutoApplyAppliedLine,
  AutoApplyQuoteResult,
  PromoAutoApplyPort,
} from '../ports/promo-auto-apply.port';
import { InventoryPort } from '../ports/inventory.port';
import { ORDER_TOKENS } from '../tokens';
import { OutboxTopic, OutboxWrite } from '../ports/outbox.repository';
import { CartService, CartView } from './cart.service';
import { OutboxService } from './outbox.service';

/** One counter sale: depot, lines, and an optional identified buyer. */
/**
 * C12: the priced counter basket, as both the quote route and the sale itself see it.
 * `discount` is the layer only the server knows — tier, agen price, voucher — which is
 * exactly what the cashier screen could never compute for itself.
 */
/**
 * K2.3 / J7 — one abandoned-order sweep round.
 *
 * `cancelled` alone could not tell "nothing was stale" from "everything stale failed to
 * settle its payment", and `scripts/scheduler/sweep.sh` wrote the scheduler heartbeat for
 * both. `ok` is false only when the round failed at something and cancelled nothing.
 */
export interface AbandonedSweepResult {
  cancelled: number;
  /**
   * Of `cancelled`, how many were stalled AT THE DEPOT rather than abandoned by the
   * customer. Reported separately because the two mean opposite things about who is at
   * fault, and both used to land in one number: production cancelled 6 orders on
   * 2026-08-16 and nothing said that 4 of them were depots that stopped working.
   */
  stalled: number;
  /**
   * Stale orders left LIVE because the sweep could not do its work on them: the cancel itself
   * failed, or (PAY-1) payment-service could not say whether the payer had already paid.
   *
   * An order left alone ON PURPOSE because its payer has paid and is waiting for staff is neither
   * `cancelled` nor `failed`: the sweep did what it should, and counting it here would page the
   * scheduler every hour for as long as staff take to look.
   */
  failed: number;
  ok: boolean;
}

export interface CounterBasketQuote {
  items: CreateOrderItemData[];
  subtotal: number;
  discount: number;
  total: number;
  voucherCode: string | null;
  /** Why the catalogue price was used instead of the depot's, or null when it was not. */
  catalogFallback: 'DEPOT_UNREACHABLE' | 'NO_DEPOT' | null;
  /** promo-service could not be read: this basket is priced without any promo. */
  promoUnavailable: boolean;
  /** C12: the agen band is what priced this basket — the screen badges it. */
  agen: boolean;
  /**
   * C11: the ongkir this basket would be charged, 0 for a pick-up.
   *
   * `total` INCLUDES it, because the sale's total does (`subtotal + shippingFee - discount`)
   * and a quote that says a different number than the till collects is the whole defect this
   * item is about. The two used to disagree by exactly the delivery fee.
   */
  shippingFee: number;
  /** Item 5 fase 1: original unitPrice/quantity + what the promo quote decided, one entry
   *  per original line — what `PromoAutoApplyPort.apply()` needs for the audit trail. */
  appliedLines: AutoApplyAppliedLine[];
  /** Item 5 (B): the post-promo lines a product/category-scoped voucher is priced on. */
  voucherLines: VoucherLine[];
  /** Item 5 (#11): gift rows (price 0) and their audit values, kept off `items` until reserve. */
  promoGifts: PromoGifts;
  /** Item 5 (#11): the order discount already inside `discount`, and the rule that gave it. */
  promoOrderDiscount: number;
  orderDiscountRuleId: string | null;
  /** The promos that changed this basket, by name — what the cashier's screen lists. */
  appliedPromos: AppliedPromoSummary[];
  /** No earlier active/completed order for this buyer, AND the cashier is under their daily ceiling. */
  firstOrder: boolean;
  /** A new buyer who would have had the first-order promo, held back by the cashier's daily ceiling. */
  firstOrderCapped: boolean;
  /** I-3: the shipping-promo fields `walkInSale`'s audit call needs, carried out of the
   *  single quote `priceCounterBasket` now runs — 0/null for a pick-up. */
  shippingAppliedRuleId: string | null;
  shippingFeeOverride: number | null;
  originalShippingFee: number;
}

/**
 * What the receipt says about a sale the buyer collects at the depot: the counter pick-up and,
 * since "ambil sendiri", an app order placed as pick-up. Migration 20261211200000 backfills
 * `isPickup` from this very string, so it is not free to change.
 */
export const COUNTER_PICKUP_ADDRESS = 'Ambil langsung di depot';

/** The quote of an order that takes no automatic promo, because its voucher is the promo. */
const NO_PROMO: AutoApplyQuoteResult = {
  lines: [],
  shippingAppliedRuleId: null,
  shippingFeeOverride: null,
};

/** Free products off a BUNDLE_GIFT rule: rows at price 0, their audit values, and what they are worth. */
interface PromoGifts {
  items: CreateOrderItemData[];
  audit: { promoRuleId: string; productId: string; value: number }[];
  value: number;
}
const NO_GIFTS: PromoGifts = { items: [], audit: [], value: 0 };

/** The timeline note a handover writes; `handedOverBy` recognises a retry of it by this. */
const HANDOVER_NOTE = 'Diserahkan di depot';

export interface WalkInSaleInput {
  depotId: string;
  lines: { productId: string; quantity: number }[];
  /** Resolved customer id when a phone was given; omitted for an anonymous sale. */
  customerId?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  /** Voucher from the buyer's own wallet; only meaningful once they are identified. */
  voucherCode?: string | null;
  /** Client-supplied `Idempotency-Key` — a re-tapped Bayar returns the same sale (B-13). */
  idempotencyKey?: string | null;
  /**
   * C11: the buyer came to the depot and asked for it to be delivered.
   *
   * Present = deliver it, absent = today's behaviour exactly. No new enum and no new route:
   * the whole system had only TWO ways to create an order — customer checkout and the
   * counter — and neither could produce a counter sale that a courier would carry. The
   * ongkir was not "forgotten", the path did not exist.
   */
  deliveryAddress?: DeliveryAddressSnapshot | null;
  /**
   * #27: empty galon the buyer handed over AT this sale. Undefined/omitted = not asked;
   * validated against the priced basket's own galon count once that is known.
   */
  emptiesReturned?: number | null;
  /** The total the till showed; a sale that now prices differently is refused (see CounterTotalChangedError). */
  expectedTotalIdr?: number | null;
  /** The cashier's internal note on this sale; never shown to the buyer. */
  counterNote?: string | null;
}

/** Who collects an "ambil sendiri" order, and where. */
export interface PickupInput {
  depotId: string;
  recipientName: string;
  phone: string;
}

export interface CheckoutInput {
  /**
   * Exactly one of `deliveryAddress` (a delivery) and `pickup` (the customer collects it at
   * a depot) — `checkout` refuses both and neither with `CheckoutModeError`.
   */
  deliveryAddress?: DeliveryAddressSnapshot;
  pickup?: PickupInput;
  /** Optional voucher code to apply (validated against the promo-service). */
  voucherCode?: string | null;
  /**
   * The app priced this basket the way the voucher is billed: alone, without the automatic
   * promos. Absent = an app build from before that rule, see `VoucherWithPromoError`.
   */
  voucherReplacesPromos?: boolean;
  /** Optional customer-preferred delivery time-window (free-form label, not slot-checked). */
  deliveryWindow?: string | null;
  /**
   * FR-036: the instant the chosen delivery slot starts (ISO-8601). Validated against the
   * depot's own slots here; absent means the order named no day.
   */
  scheduledFor?: string | null;
  /**
   * "Antar sekarang": the customer wants the express service rather than a scheduled
   * window. A flag rather than a price — the surcharge comes from the depot's settings
   * here, never from the client.
   */
  express?: boolean;
  /**
   * Client-supplied `Idempotency-Key`, one per checkout attempt (B-13). A double tap or a
   * retry after a timeout carries the same key and gets the order the first attempt placed,
   * rather than a second one. Absent = no protection, exactly as before.
   */
  idempotencyKey?: string | null;
}

/**
 * A basket priced at its depot: goods, auto promos, gifts and the per-galon shipping fee.
 * The first of checkout's two pricing steps (`priceBasket`); `settleBasket` adds the
 * customer's own discount (agen price, or member rate + voucher) on top.
 */
export interface PricedBasket {
  depot: DepotLocation;
  /** A pick-up pays no shipping and skips the delivery minimum. */
  pickup: boolean;
  /** Post-promo lines; `commitPricedOrder` adds the gift rows when it stores them. */
  items: CreateOrderItemData[];
  /** Post-promo subtotal. */
  subtotal: number;
  tierPricedTotal: number;
  tieredProductIds: Set<string>;
  appliedLines: AutoApplyAppliedLine[];
  voucherLines: VoucherLine[];
  /** ORDER_DISCOUNT from the auto promo, already capped at `subtotal`. */
  promoOrderDiscount: number;
  /** BUNDLE_GIFT products to reserve with the order, and their audit rows. */
  promoGifts: PromoGifts;
  /** The quote with only the promo that won: one per order (`applyOnePromo`). */
  autoPromoQuote: AutoApplyQuoteResult;
  /** A promo, or the depot's price cut of the day, is on this basket, so no voucher may join it. */
  promoApplied: boolean;
  /** Per-galon fee times galons, without any express surcharge. */
  shippingFee: number;
  catalogFallback: 'DEPOT_UNREACHABLE' | 'NO_DEPOT' | null;
  reseller: ResellerDiscount | null;
  resellerUnavailable: boolean;
}

/** What `settleBasket` adds to a priced basket: the money the order is stored with. */
export interface SettledBasket {
  discount: number;
  /** Shipping plus express, stored as one delivery charge. */
  deliveryFee: number;
  total: number;
  taxAmount: number;
  taxPercent: number | null;
  membershipUnavailable: boolean;
  /** The voucher to burn when the order is written; null for an agen or no voucher. */
  voucherCode: string | null;
}

/** Delivery timing a depot offers, as the checkout screen needs to render it. */
export interface DeliveryOptions {
  slots: string[];
  expressEnabled: boolean;
  expressFee: number;
  expressEtaMinMinutes: number;
  expressEtaMaxMinutes: number;
  /** Local days within the booking horizon on which the depot is shut. */
  closedDates: string[];
  /**
   * How long an accepted "ambil sendiri" order is held before the stalled-order sweep cancels it
   * (the same `stalledHours` the sweep reads), so the screen can say "ambil sebelum ...".
   */
  pickupHoldHours: number;
}

export interface ListOrdersInput {
  page?: number;
  limit?: number;
  /** Keyset cursor from the previous page's `nextCursor` (audit Q-16). */
  cursor?: string;
  status?: OrderStatus;
  depotIds?: readonly string[];
  /** HQ tray of orders that reached no depot (legacy fail-open rows). */
  unrouted?: boolean;
  /** Case-insensitive substring of the order number (audit F-12). */
  orderNumber?: string;
  /** C6: counter sales only, so the till can list its own recent sales. */
  isWalkIn?: boolean;
  /** Placed in [from, to), ISO 8601 (flow 8c-1). */
  from?: string;
  to?: string;
}

/**
 * CA-2-56: the statuses in which moving an order still means something.
 *
 * From DRIVER_ASSIGNED onward a courier is attached to the order at the OLD depot, and from
 * PICKED_UP the goods are physically on that courier's bike. Changing the depot then would
 * not re-route anything — it would only make the record disagree with where the water is.
 */
/** HD-14: the steps that put an order in a courier's hands. Refused for a held depot (see updateStatus). */
const HOLD_BLOCKED_STATUSES: ReadonlySet<OrderStatus> = new Set([
  OrderStatus.DRIVER_ASSIGNED,
  OrderStatus.PICKED_UP,
  OrderStatus.ON_DELIVERY,
]);

/** HD-14: accepted but not yet out for delivery: what the "tertahan" list shows. */
const HELD_LIST_STATUSES: readonly OrderStatus[] = [
  OrderStatus.CONFIRMED,
  OrderStatus.PREPARING,
  OrderStatus.DRIVER_ASSIGNED,
];

const REROUTABLE_STATUSES: ReadonlySet<OrderStatus> = new Set([
  OrderStatus.CREATED,
  OrderStatus.CONFIRMED,
  OrderStatus.PREPARING,
]);

/** "SILVER" → "Silver": a membership tier the way the customer reads it in a message. */
const tierLabel = (tier: string): string => tier.charAt(0) + tier.slice(1).toLowerCase();

/** "Rp 50.000", the way the rest of the notices in this file write money. */
const rupiahLabel = (n: number): string => `Rp ${n.toLocaleString('id-ID')}`;

/**
 * The voucher a checkout burns before its order row exists (B-6), and the code and buyer it
 * tried, which a failed checkout names when it hands the burn back (CHK-1).
 */
interface VoucherBurn {
  code: string;
  customerId: string;
  burn: (orderId: string) => Promise<unknown>;
}

/** F-019: one order as its buyer gets it in a PDP export. */
export type PersonOrderExport = Pick<
  OrderRecord,
  | 'orderNumber'
  | 'status'
  | 'subtotal'
  | 'deliveryFee'
  | 'discount'
  | 'total'
  | 'recipientName'
  | 'phone'
  | 'addressLine'
  | 'city'
  | 'province'
  | 'postalCode'
  | 'latitude'
  | 'longitude'
  | 'notes'
  | 'deliveryWindow'
  | 'isWalkIn'
  | 'isPickup'
> & {
  placedAt: Date;
  items: Pick<
    OrderRecord['items'][number],
    'productName' | 'quantity' | 'unit' | 'unitPrice' | 'lineTotal'
  >[];
};

@Injectable()
export class OrderService {
  private static readonly MAX_LIMIT = 100;
  private readonly logger = new Logger(OrderService.name);

  constructor(
    @Inject(ORDER_TOKENS.OrderRepository) private readonly orders: OrderRepository,
    @Inject(ORDER_TOKENS.CartRepository) private readonly cart: CartRepository,
    @Inject(ORDER_TOKENS.ProductCatalog) private readonly catalog: ProductCatalogPort,
    @Inject(ORDER_TOKENS.DepotDirectory) private readonly depotDirectory: DepotDirectoryPort,
    @Inject(ORDER_TOKENS.DepotPricing) private readonly depotPricing: DepotPricingPort,
    @Inject(ORDER_TOKENS.LoyaltyCoordination)
    private readonly loyalty: LoyaltyCoordinationPort,
    @Inject(ORDER_TOKENS.ReferralCoordination)
    private readonly referral: ReferralCoordinationPort,
    @Inject(ORDER_TOKENS.Membership) private readonly membership: MembershipPort,
    @Inject(ORDER_TOKENS.ResellerDiscount) private readonly resellerDiscount: ResellerDiscountPort,
    @Inject(ORDER_TOKENS.CustomerDirectory)
    private readonly customerDirectory: CustomerDirectoryPort,
    @Inject(ORDER_TOKENS.Notification) private readonly notification: NotificationPort,
    @Inject(ORDER_TOKENS.Promo) private readonly promo: PromoPort,
    @Inject(ORDER_TOKENS.PromoAutoApply) private readonly promoAutoApply: PromoAutoApplyPort,
    @Inject(ORDER_TOKENS.Inventory) private readonly inventory: InventoryPort,
    private readonly cartService: CartService,
    private readonly config: OrderConfigService,
    @Inject(ORDER_TOKENS.RecommendationCoordination)
    private readonly recommendation: RecommendationCoordinationPort,
    @Inject(ORDER_TOKENS.ForecastCoordination)
    private readonly forecastCoordination: ForecastCoordinationPort,
    @Inject(ORDER_TOKENS.FranchiseRevenue)
    private readonly franchiseRevenue: FranchiseRevenuePort,
    @Inject(ORDER_TOKENS.GallonIssue)
    private readonly gallonIssue: GallonIssuePort,
    @Inject(ORDER_TOKENS.CashierShift)
    private readonly cashierShift: CashierShiftPort,
    @Inject(ORDER_TOKENS.PaymentReversal)
    private readonly paymentReversal: PaymentReversalPort,
    private readonly outboxService: OutboxService,
    // PAY-1 (2026-12 audit): the abandoned-order sweep asks it whether a stale order's payer has
    // already paid. Required, not optional: left out, the sweep would quietly cancel paid orders.
    @Inject(ORDER_TOKENS.PaymentsOfOrders)
    private readonly paymentsOfOrders: PaymentsOfOrdersPort,
    // FR-034. Optional, so a deployment (or a test) built without a tax source places orders
    // exactly as it did before: no tax is recorded rather than one being guessed.
    @Optional()
    @Inject(ORDER_TOKENS.TaxRate)
    private readonly taxRate?: TaxRatePort,
    // WhatsApp ordering: the accept gate makes sure a WhatsApp order has its payment. Optional
    // only so the many places that build this service by hand keep compiling; left out, a
    // WhatsApp order cannot be accepted at all (the gate refuses), never accepted unpaid.
    @Optional()
    @Inject(ORDER_TOKENS.WaPayment)
    private readonly waPayment?: WaPaymentPort,
  ) {
    // H-10: the effects live here because this is where the adapters and the
    // franchise-owner lookup are; the dispatcher only decides WHEN they run.
    this.outboxService.register('LOYALTY_AWARD', (id, auth, last) => this.awardLoyalty(id, auth, last));
    this.outboxService.register('REFERRAL_QUALIFY', (id, auth) => this.qualifyReferral(id, auth));
    this.outboxService.register('INVENTORY_CONSUME', (id, auth) => this.consumeStock(id, auth));
    this.outboxService.register('FRANCHISE_REVENUE', (id, auth) =>
      this.postFranchiseRevenue(id, auth),
    );
    this.outboxService.register('GALLON_ISSUE', (id) => this.bookGallonIssue(id));
    this.outboxService.register('GALLON_ISSUE_VOID', (id) => this.reverseGallonIssue(id));
    this.outboxService.register('PAYMENT_REVERSAL', (id) => this.reversePayment(id));
    this.outboxService.register('PAYMENT_REFUND_REQUEST', (id) => this.reversePayment(id, true));
    this.outboxService.register('FRANCHISE_REVENUE_VOID', (id) => this.voidFranchiseRevenue(id));
    this.outboxService.register('REFERRAL_REVERSE', (id) => this.reverseReferralForVoid(id));
    this.outboxService.register('LOYALTY_REVERSE', (id) => this.reverseLoyaltyForVoid(id));
    this.outboxService.register('INVENTORY_RESTOCK', (id) => this.restockForVoid(id));
    // Owner decision 2026-11-20: a cancelled order gives its voucher back. Throws on failure
    // (the adapter does), so the row is retried; promo-service is idempotent per order and
    // still checks the expiry when the voucher is used again.
    this.outboxService.register('VOUCHER_RELEASE', (id) => this.promo.release(id));
  }

  private async reverseReferralForVoid(orderId: string): Promise<void> {
    const order = await this.orders.findById(orderId);
    if (order && order.customerId !== ANONYMOUS_CUSTOMER_ID) {
      await this.referral.reverse(order.customerId, orderId);
    }
  }

  /**
   * VOID-1: takes a voided sale's points back; throws so the outbox retries. loyalty-service
   * reverses once per order, and with nothing earned yet leaves a tombstone that refuses the
   * award when it lands.
   */
  private async reverseLoyaltyForVoid(orderId: string): Promise<void> {
    const order = await this.orders.findById(orderId);
    if (!order || order.customerId === ANONYMOUS_CUSTOMER_ID) return;
    await this.loyalty.reversePoints(
      order.customerId,
      orderId,
      `Penjualan konter ${order.orderNumber} dibatalkan`,
    );
  }

  /**
   * VOID-1 / INV-1: puts a voided sale's stock back, or releases its hold if the sale never
   * booked; throws so the outbox retries. depot-service compensates once per (line, order).
   */
  private async restockForVoid(orderId: string): Promise<void> {
    const order = await this.orders.findById(orderId);
    if (!order?.depotId) return;
    await this.inventory.restock(order.depotId, orderId, stockLinesFor(order.items), '');
  }

  /** Backs a voided counter sale out of the owner's ledger; throws so the outbox retries. */
  private async voidFranchiseRevenue(orderId: string): Promise<void> {
    const order = await this.orders.findById(orderId);
    if (!order) return;
    await this.franchiseRevenue.orderVoided(orderId, order.voidReason ?? 'Penjualan dibatalkan');
  }

  /**
   * Gives a cancelled order's money back (the PAYMENT_REVERSAL outbox topic).
   *
   * Idempotent, which is what makes retrying it safe: payment-service answers null once the
   * order has no active payment, and a refund already parked for HQ approval is returned as
   * it stands. The reason is read back off the cancellation itself — the outbox row carries
   * only the order id.
   */
  private async reversePayment(orderId: string, requestOnly = false): Promise<void> {
    const order = await this.orders.findById(orderId);
    if (!order) return;
    const cancellation = [...order.history].reverse().find((h) => h.status === OrderStatus.CANCELLED);
    const reason = cancellation?.note || 'Pesanan dibatalkan';
    if (requestOnly) await this.paymentReversal.requestRefundForOrder(order.id, reason);
    else await this.paymentReversal.cancelForOrder(order.id, reason);
  }

  /**
   * What a cancellation owes its customer, written WITH the status change: the money back and,
   * since 2026-11-20, the voucher back. See OutboxTopic.
   */
  private static cancellationOutbox(orderId: string, holdRefund = false): OutboxWrite[] {
    return [
      // D1: courier-held cash is parked for HQ instead of reversed on the spot.
      { topic: holdRefund ? 'PAYMENT_REFUND_REQUEST' : 'PAYMENT_REVERSAL', orderId },
      { topic: 'VOUCHER_RELEASE', orderId },
    ];
  }

  /**
   * BR-013: award loyalty points for a completed order, then tell the customer.
   *
   * loyalty-service owns the (per-depot) earn rate, so the count comes back from it. The
   * notification rides along rather than sitting in runCompletion: the award may land on a
   * retry hours later, and the customer should still hear about it exactly once — which
   * the outbox gives us, because the row is only marked DONE when this returns.
   */
  private async awardLoyalty(orderId: string, authorization: string, finalAttempt = false): Promise<void> {
    const order = await this.getAny(orderId);
    const award = await this.loyalty.awardPoints(
      order.customerId,
      order.id,
      order.subtotal,
      order.depotId,
      authorization,
    );
    if (award === null) throw new Error(`Loyalty award unverified for order ${orderId}`);
    // The receiver is idempotent per order, so a retry cannot double-credit.
    if (award.points > 0) {
      const told = await this.notification
        .notify(
          'POINTS_EARNED',
          order.phone,
          {
            name: order.recipientName,
            points: String(award.points),
            orderNumber: order.orderNumber,
          },
          order.customerId,
          authorization,
        )
        .catch(() => false);
      // The earn that crossed a threshold gets its own message, after the points one. Best
      // effort like it: a customer who misses "you moved up" still has the tier on their card.
      // The order number rides along so crm dedupes it per order, like the points notice.
      if (award.tierUpgradedTo) {
        await this.notification
          .notify(
            'MEMBERSHIP_TIER_UPGRADED',
            order.phone,
            {
              name: order.recipientName,
              tier: tierLabel(award.tierUpgradedTo),
              orderNumber: order.orderNumber,
            },
            order.customerId,
            authorization,
          )
          .catch(() => false);
      }
      // The points are already credited and the loyalty call above is idempotent, so a retry costs
      // nothing but the notice: crm dedupes it per order. Only when crm could have taken it and did
      // not (it was down or refused): a customer with no usable number is not told by trying again.
      if (!told && this.notification.canNotify(order.phone)) {
        // On the last try the row would end DEAD, with an alert, for a message the customer can also read as a
        // balance in the app: a crm outage longer than the retry window would page for every order of the
        // outage. Say so in the log and let the row finish; the points were never at risk.
        if (finalAttempt) {
          this.logger.warn(
            `Points for order ${orderId} are credited; crm-service never accepted their notice, so it is not sent`,
          );
        } else {
          throw new Error(
            `Points for order ${orderId} are credited; only their notice was not accepted by crm-service`,
          );
        }
      }
    }
  }

  /** FR-092: qualify a pending referral for this customer (rewards both parties). */
  private async qualifyReferral(orderId: string, authorization: string): Promise<void> {
    const order = await this.getAny(orderId);
    await this.referral.qualify(order.customerId, order.id, authorization);
  }

  /** FR-067..074: deduct sold quantities from the fulfilling depot's stock. */
  private async consumeStock(orderId: string, authorization: string): Promise<void> {
    const order = await this.getAny(orderId);
    if (!order.depotId) return;
    await this.inventory.consume(
      order.depotId,
      order.id,
      stockLinesFor(order.items),
      authorization,
    );
  }

  /**
   * I1: book the empties this order carried out into the depot's gallon-issue ledger.
   *
   * That ledger used to be written by nobody but the manual returns screen, so
   * `depositHeld` was 0 for every depot in production — and every courier return then
   * refunded min(rate × qty, 0) = Rp0 and queued a manager approval, because the balance it
   * measures against was an empty book.
   *
   * The deposit figure is NOT sent: depot-service derives it from its own per-depot rate,
   * exactly as it derives a courier refund. An anonymous counter sale books the gallons
   * with no customer — the empties left the depot either way, and the depot's outstanding
   * balance has to say so even when there is nobody to chase for them.
   */
  private async bookGallonIssue(orderId: string): Promise<void> {
    const order = await this.getAny(orderId);
    const quantity = galonQuantity(order.items);
    if (!order.depotId || quantity <= 0) return;
    // HD-6 (#24-A): a refill at the counter takes the empty back as it hands the full one
    // out. Only a PICK-UP does — a counter pick-up (born COMPLETED) or an app order handed over
    // at the counter. A delivery, rung up at the till or placed in the app, has its empties
    // collected by the courier at the door instead.
    // `isPickup` is backfilled by the migration, but a counter pick-up written by the OLD order-service
    // while a deploy was rolling carries isPickup = false; its first status (COMPLETED) still says
    // what it was, so a retried gallon booking does not lose the empties.
    const pickup =
      order.isPickup || (order.isWalkIn && order.history[0]?.status === OrderStatus.COMPLETED);
    const empties = pickup ? await this.orders.emptiesReturnedFor(order.id) : null;
    await this.gallonIssue.orderDelivered({
      depotId: order.depotId,
      orderId: order.id,
      customerId: order.customerId === ANONYMOUS_CUSTOMER_ID ? null : order.customerId,
      quantity,
      ...(empties && empties > 0 ? { emptiesReturned: Math.min(empties, quantity) } : {}),
    });
    // A void can land while this call is in flight: the sweep claimed the row while the sale was
    // still COMPLETED, the void then committed and its GALLON_ISSUE_VOID ran against nothing
    // booked yet (a no-op, DONE), and only now does the issue land. Re-read, and if the order
    // is gone, owe the reversal again through the outbox (not inline: depot-service may be
    // down, and the outbox retries with its cap). depot-service reverses once per ledger row,
    // so a repeat is harmless and a half-booked refill (issue without its return) is completed.
    const after = await this.orders.findById(orderId);
    if (after && (after.status === OrderStatus.VOIDED || after.status === OrderStatus.CANCELLED)) {
      await this.outboxService.requeue('GALLON_ISSUE_VOID', orderId);
    }
  }

  /**
   * HD-6 (#24-A): a voided counter sale gives its gallons back. Throws so the outbox retries;
   * depot-service reverses once per order and does nothing when the sale never booked.
   */
  private async reverseGallonIssue(orderId: string): Promise<void> {
    const order = await this.getAny(orderId);
    if (!order.depotId) return;
    await this.gallonIssue.orderVoided({ depotId: order.depotId, orderId: order.id });
  }

  /**
   * What the checkout screen may offer for delivery timing at this depot. Reading it from
   * the same place `checkout` prices from is the point: the screen used to hold its own
   * slot list and its own express fee, and the fee it showed was never charged.
   *
   * No depot yet (the address has not been chosen) resolves the global values, which is
   * also what an order routed to no depot would be priced at.
   */
  async deliveryOptions(depotId: string | null): Promise<DeliveryOptions> {
    const express = this.config.express(depotId);
    return {
      slots: this.config.deliverySlots(depotId),
      // Depot SOP: nobody is at the counter while it is shut or on its lunch break, so
      // "antar sekarang" is not on offer then. Scheduled slots stay — a customer may order
      // at 22:00 for tomorrow morning. Checkout applies the SAME test before charging, so
      // the screen and the bill cannot disagree about what was available.
      expressEnabled: express.enabled && (await this.depotIsOpen(depotId)),
      expressFee: express.fee,
      expressEtaMinMinutes: express.etaMinMinutes,
      expressEtaMaxMinutes: express.etaMaxMinutes,
      // FR-036: the days a booking would be refused, so the screen stops offering them.
      closedDates: await this.closedDatesFor(depotId),
      pickupHoldHours: this.config.stalledHours,
    };
  }

  /**
   * The local days, within the booking horizon, on which this depot is shut (a holiday or a
   * weekday it does not trade). Empty when the depot is unknown or the directory is down: the
   * screen then offers every day and the server's own check at checkout still decides.
   */
  private async closedDatesFor(depotId: string | null): Promise<string[]> {
    if (!depotId) return [];
    const depots = await this.depotDirectory.listActiveDepots();
    const found = depots?.find((d) => d.id === depotId);
    if (!found) return [];
    const tz = this.config.businessTimeZone;
    const now = Date.now();
    const closed: string[] = [];
    for (let i = 0; i <= SCHEDULE_HORIZON_DAYS; i += 1) {
      const at = new Date(now + i * 86_400_000);
      if (isClosedOn(found.operatingHours, found.holidays, at, tz)) closed.push(localDayKey(at, tz));
    }
    return closed;
  }

  /**
   * Is this depot serving right now? Unknown depot, no depot, or an unreachable directory
   * all answer TRUE: express is a paid upgrade the depot opted into, and a directory blip
   * must not quietly withdraw it. Only a depot that says it is shut is treated as shut.
   */
  private async depotIsOpen(depotId: string | null, depot?: DepotLocation): Promise<boolean> {
    if (!depotId) return true;
    let found = depot;
    if (!found) {
      const depots = await this.depotDirectory.listActiveDepots();
      found = depots?.find((d) => d.id === depotId);
    }
    if (!found) return true;
    return isOpenAt(found.operatingHours, found.holidays, new Date(), this.config.businessTimeZone);
  }

  /**
   * Places an order from the customer's cart. Prices are re-resolved from the
   * catalog (never trusts the client), the delivery address is snapshotted, and
   * the cart is cleared on success.
   */
  async checkout(
    customerId: string,
    input: CheckoutInput,
    authorization = '',
  ): Promise<OrderRecord> {
    /*
     * "Ambil sendiri" is a different kind of checkout, not a delivery with the fee waived: no
     * address, no courier, no slot. Exactly one of the two is asked for, and a pick-up carries
     * nothing that only a delivery has — express, a booked slot, a delivery window.
     */
    const pickup = input.pickup ?? null;
    if (pickup && input.deliveryAddress) throw new CheckoutModeError();
    if (pickup && (input.express || input.scheduledFor || input.deliveryWindow)) {
      throw new PickupNoScheduleError();
    }

    // B-13: the cheap half of idempotency — a retry that arrives after the first attempt
    // committed is answered from the table, before any pricing, reservation or voucher
    // burn happens. The unique index behind reserveThenCreate covers the other half, the
    // retry that arrives while the first attempt is still in flight.
    const idempotencyKey = OrderService.idempotencyKeyOf(input);
    const replay = await this.findReplay(customerId, idempotencyKey);
    if (replay) {
      return replay;
    }

    const lines = await this.cart.findByCustomer(customerId);
    if (lines.length === 0) {
      throw new EmptyCartError();
    }

    // Route to the fulfilling depot first: it prices the goods (per-depot overrides),
    // the delivery fee, and the minimum order amount. Resolution is fail-CLOSED — an
    // order that reaches no depot is an order nobody can see or fulfil, so checkout
    // rejects instead. The pin decides the depot; without one there is no order.
    // A pick-up has no pin to route by: the customer chose the depot, and it is checked below.
    let depot: DepotLocation;
    let snapshot: DeliveryAddressSnapshot;
    if (pickup) {
      depot = await this.resolvePickupDepot(pickup.depotId);
      snapshot = OrderService.pickupSnapshot(pickup);
    } else if (input.deliveryAddress) {
      depot = await this.resolveDepot(input.deliveryAddress);
      snapshot = input.deliveryAddress;
    } else {
      throw new CheckoutModeError();
    }
    const depotId = depot.id;

    // The agen price is read from the caller's token, and fails open: a customer-service
    // outage prices at retail and the order says so (A5), rather than stopping anyone
    // ordering water.
    //
    // One promo per order: with a voucher the automatic promos stand aside. Only for an app that
    // showed that price; an older one is refused below if a promo touched the basket.
    const basket = await this.priceBasket(
      customerId,
      depot,
      lines,
      pickup !== null,
      () => this.resellerDiscount.get(authorization),
      { withoutPromos: !!input.voucherCode?.trim() && input.voucherReplacesPromos === true },
    );

    // "Antar sekarang" is a paid speed upgrade the depot configures. The checkout screen
    // used to show a flat Rp5.000 for it that no order ever included: the customer read a
    // total, and a different one was stored. The price is decided here, from the depot's
    // own settings, and the client only says which service it wants.
    //
    // A depot that has switched express off rejects rather than quietly downgrading the
    // order to scheduled: the customer asked for a delivery in the next hour, and silently
    // selling them a different thing is the worse failure.
    //
    // Between the two pricing steps on purpose: the order checkout refuses things in is
    // part of its contract (below-minimum before express, express before a voucher).
    const express = this.config.express(depotId);
    // The same closed/break test the screen ran in `deliveryOptions`, applied to the depot
    // already resolved above — so an express order placed while the counter is shut is
    // refused rather than billed for a delivery nobody can make.
    const expressAvailable = express.enabled && (await this.depotIsOpen(depotId, depot));
    if (input.express && !expressAvailable) throw new ExpressUnavailableError();
    const expressFee = input.express ? money(express.fee) : 0;
    // FR-036: a booked day is a real instant, checked against THIS depot's slots. Express and a
    // schedule are different services, so asking for both is refused rather than guessed at.
    const schedule = input.scheduledFor
      ? await this.resolveSchedule(depotId, input.scheduledFor, input.express, depot)
      : null;

    const settled = await this.settleBasket(basket, {
      customerId,
      voucherInput: input.voucherCode,
      expressFee,
      // FR-032: the customer's membership tier, read with their token. Fails OPEN (0 rate)
      // so a loyalty outage never blocks checkout.
      readMembershipRate: () => this.membership.getDiscountRate(authorization, depotId),
      authorization,
    });

    return this.commitPricedOrder(
      basket,
      settled,
      {
        customerId,
        // An express order is MARKED as one, whoever placed it: reschedule and the lifecycle
        // sweep both recognise it by this value, and an API client that sent only the flag used
        // to leave it indistinguishable from an order with no preference.
        deliveryWindow: input.express
          ? EXPRESS_WINDOW
          : (input.deliveryWindow ?? schedule?.slot ?? null),
        scheduledFor: schedule?.at ?? null,
        idempotencyKey,
        snapshot,
      },
      authorization,
      { clearCart: true, customerNotice: true },
    );
  }

  /**
   * Checkout's first pricing step: the basket priced at `depot` — depot, tier and dynamic
   * prices, auto promos (cheapest wins, BOGO, gifts, ORDER_DISCOUNT), the delivery minimum
   * and the per-galon shipping fee. Throws `DepotOnHoldError`, `EmptyCartError`,
   * `BelowMinimumOrderError`, and whatever the catalog or `readReseller` throw.
   *
   * `readReseller` is how the caller learns the agen price: checkout reads it from the
   * customer's token. It runs alongside the price lookup, as checkout always has.
   */
  async priceBasket(
    customerId: string,
    depot: DepotLocation,
    lines: { productId: string; quantity: number }[],
    pickup: boolean,
    readReseller: () => Promise<ResellerLookup>,
    /** The order carries a voucher, which replaces the automatic promos: none is asked for. */
    opts: { withoutPromos?: boolean } = {},
  ): Promise<PricedBasket> {
    // HD-14: a depot on a quality hold takes no new order. The flag is read with the depot just
    // now, so there is no cache to outlive a hold.
    if (depot.onHold) throw new DepotOnHoldError();
    // Checkout refuses an empty cart before it routes; this keeps any other caller from
    // writing a Rp0 order.
    if (lines.length === 0) throw new EmptyCartError();
    // Pricing and reseller status are independent of each other, so both are in flight at
    // once (audit S-2). Checkout used to wait out seven upstream calls end to end.
    const [
      {
        items: pricedItems,
        tierPricedTotal,
        tieredProductIds,
        categoryIdByProductId,
        normalUnitPrices,
        catalogFallback,
      },
      resellerLookup,
    ] = await Promise.all([this.priceLines(depot.id, lines), readReseller()]);

    // Item 5 fase 1: auto-apply promo rules (SPECIAL_PRICE/BUY_X_GET_Y), computed BEFORE
    // membership/voucher discounting — see Plan 2's Global Constraints for the stacking
    // decision. Fails open by construction (the port never throws).
    // An agen pays the agen price and gets no promo (owner decision 2026-12-30), as with a voucher.
    const promoQuote = opts.withoutPromos || resellerApplies(resellerLookup.reseller, depot.id)
      ? NO_PROMO
      : await this.promoAutoApply.quote(
          depot.id,
          'APP',
          // The promo competes against the depot's dynamic price (cheapest wins, never stacked):
          // it is judged from the normal price and must beat `currentPrice` to count.
          pricedItems.map((i, idx) =>
            promoQuoteLine(i, normalUnitPrices[idx], categoryIdByProductId.get(i.productId) ?? null, tieredProductIds.has(i.productId)),
          ),
          await this.isFirstOrder(customerId),
        );
    // Gifts are free products from BUNDLE_GIFT rules; whether they can be delivered is settled at
    // reserve time (they are dropped, the order is not, if their stock is short).
    const offeredGifts = await this.buildPromoGifts(depot.id, promoQuote.gifts ?? []);
    const {
      base,
      items,
      subtotal,
      appliedLines,
      quote: autoPromoQuote,
    } = applyOnePromo(
      { items: pricedItems, normalUnitPrices, tieredProductIds },
      promoQuote,
      { deliveryFee: pickup ? 0 : depot.deliveryFee, giftValue: offeredGifts.value },
      opts.withoutPromos,
    );
    const voucherLines = voucherLinesFor(items, categoryIdByProductId);
    // An ORDER_DISCOUNT joins the goods discount, already capped at the subtotal.
    const promoOrderDiscount = autoPromoQuote.orderDiscountAmount ?? 0;
    const promoGifts = autoPromoQuote.gifts?.length ? offeredGifts : NO_GIFTS;

    // Fix 6: the minimum-order check runs against the PRE-promo subtotal. A promo discount
    // must never cause a cart that looked valid on the cart screen (priced before any
    // promo ran) to get rejected at checkout.
    // A pick-up is not a delivery, so the depot's delivery minimum does not apply to it — the
    // same call the counter makes for a sale the buyer takes with them (priceCounterBasket).
    if (!pickup && depot.minOrderAmount !== null && base.subtotal < depot.minOrderAmount) {
      throw new BelowMinimumOrderError(depot.minOrderAmount);
    }
    // Delivery is charged per galon (FR: Rp perUnitFee × galon count), not a flat
    // per-order fee. Non-galon lines (bottled dus, accessories) don't add to it.
    // Item 5 fase 1: a SHIPPING_DISCOUNT promo replaces the depot's own per-galon fee —
    // capped at the depot's own fee (Fix 3): promo-service never learns the depot's actual
    // rate, so nothing else stops an override from RAISING the fee above it.
    // Nobody delivers a pick-up, so there is no per-galon fee at all, whatever promo rule matched.
    const perGalonFee = pickup
      ? 0
      : autoPromoQuote.shippingFeeOverride != null
        ? Math.min(autoPromoQuote.shippingFeeOverride, depot.deliveryFee)
        : depot.deliveryFee;
    const shippingFee = money(perGalonFee * galonQuantity(items));

    return {
      depot,
      pickup,
      items,
      subtotal,
      tierPricedTotal,
      tieredProductIds,
      appliedLines,
      voucherLines,
      promoOrderDiscount,
      promoGifts,
      autoPromoQuote,
      // What the promos really changed on this bill, not what they offered: an ongkir promo above
      // the depot's own fee (or on a pick-up) gave nothing.
      promoApplied:
        appliedLines.some((l) => l.appliedRuleIds.length > 0 || l.freeQty > 0) ||
        // The depot's price cut of the day is a promo to the customer as well.
        base.items.some((i, idx) => i.unitPrice < normalUnitPrices[idx]) ||
        (!pickup && perGalonFee < depot.deliveryFee) ||
        promoOrderDiscount > 0 ||
        promoGifts.items.length > 0,
      shippingFee,
      catalogFallback,
      // A5: `unavailable` is the half that used to be thrown away. The price still falls back
      // to retail, but the order now says that is what happened.
      reseller: resellerLookup.reseller,
      resellerUnavailable: resellerLookup.unavailable,
    };
  }

  /**
   * Checkout's second pricing step: the customer's own discount on a priced basket — the
   * agen price, or the member rate plus a voucher — then the total and its PPN. Throws
   * `ResellerVoucherNotAllowedError`, `VoucherWithPromoError` (a voucher on a basket an
   * automatic promo already changed), `FreeShippingNotForPickupError` and whatever the
   * voucher quote throws.
   *
   * `readMembershipRate` is how the caller learns the member rate; it is started before
   * the voucher quote and both run at once.
   */
  async settleBasket(
    basket: PricedBasket,
    opts: {
      customerId: string;
      /** The voucher code as the customer typed it; blank or absent for none. */
      voucherInput: string | null | undefined;
      expressFee: number;
      readMembershipRate: () => Promise<MembershipRate>;
      authorization: string;
    },
  ): Promise<SettledBasket> {
    const {
      depot,
      items,
      subtotal,
      tierPricedTotal,
      tieredProductIds,
      voucherLines,
      promoOrderDiscount,
      shippingFee,
      reseller,
    } = basket;

    // Reseller pricing (reseller-only): an active reseller priced either by percent or by
    // the SOP's flat rupiah-per-galon gets that instead of membership/voucher. Fails open
    // (null → normal pricing). The flat price must be in this test too: without it a
    // reseller with no percentage would fall through to the membership+voucher path and
    // never be charged the agen price at all.
    const isReseller = resellerApplies(reseller, depot?.id ?? null);

    // voucherCode is null for resellers so the later redeem block is skipped too.
    const voucherCode = isReseller ? null : opts.voucherInput?.trim().toUpperCase() || null;

    let discount: number;
    // E-5: a tier discount that could not be read is a 0 the customer was charged for, and
    // it left no trace anywhere. Returned so the order can be stamped after it exists, the
    // same way catalogFallback is.
    let membershipUnavailable = false;
    if (isReseller) {
      if (opts.voucherInput?.trim()) throw new ResellerVoucherNotAllowedError();
      // No promo to add: `priceBasket` gives an agen none.
      discount = resellerDiscountFor(reseller!, items, subtotal, tieredProductIds, tierPricedTotal);
    } else {
      if (voucherCode && basket.promoApplied) throw new VoucherWithPromoError();
      // FR-032: the customer's membership tier gives an always-on discount on the
      // subtotal. Scoped to the fulfilling depot — it is the one absorbing the discount, and
      // it sets both the points needed for a tier and what that tier is worth there.
      // Fetched alongside the voucher quote below: the tier rate depends on the depot, the
      // quote on the cart total, and neither on the other (audit S-2).
      const membershipRateP = opts.readMembershipRate();

      // A supplied voucher is validated + priced by the promo-service. Fails CLOSED:
      // an invalid or unreachable voucher rejects checkout (VoucherRejectedError)
      // rather than silently dropping it.
      // A voucher discounts EITHER the goods (PERCENTAGE/FIXED) or the delivery fee
      // (FREE_SHIPPING) — never both. Keeping them apart is what lets each be capped
      // against the bill component it actually belongs to.
      let voucherValueDiscount = 0;
      let voucherShippingDiscount = 0;
      // Pass the delivery fee so a FREE_SHIPPING voucher can waive it.
      // The shipping fee alone, without the express surcharge: a FREE_SHIPPING voucher
      // waives delivery, and paying nothing for a speed upgrade is not what it promises.
      const quoteP = voucherCode
        ? // CA-2-65: the fulfilling depot. A voucher a depot manager requested for their
          // own area used to be spendable network-wide; the quote is where that gets
          // refused, because `redeem` fails open and an already-priced order would stand.
          // C-1 (promo-order-integration review #2): POST-promo `subtotal`, not
          // `pricedSubtotal`. A prior fix batch moved this to the pre-promo value "for the
          // same reason as the minimum-order check" — but `redeem` was never changed
          // off `subtotal`, so that batch made quote and redeem price the SAME voucher
          // against two DIFFERENT subtotals. `quoteFor`/`redeem` on the counter path have
          // the identical symmetry requirement; the owner's call is that vouchers use the
          // POST-promo subtotal everywhere (quote, quoteFor, redeem) and `pricedSubtotal`
          // stays scoped to the minimum-ORDER check alone.
          this.promo.quote(
            voucherCode,
            opts.customerId,
            subtotal,
            shippingFee,
            opts.authorization,
            depot.id,
            voucherLines,
          )
        : Promise.resolve(null);
      // A rejected voucher must still reject checkout, and a rejected quote must not leave
      // the membership call unhandled — allSettled, then rethrow the quote's failure.
      const [membershipSettled, quoteSettled] = await Promise.allSettled([membershipRateP, quoteP]);
      if (quoteSettled.status === 'rejected') throw quoteSettled.reason;
      // getDiscountRate is documented fail-open; a rejection here is a bug in the adapter,
      // not an outage, so it reads as 0 rather than failing a checkout that can be priced.
      const membershipRate =
        membershipSettled.status === 'fulfilled'
          ? membershipSettled.value
          : { rate: 0, unavailable: true };
      membershipUnavailable = membershipRate.unavailable;
      const membershipDiscount = money(subtotal * membershipRate.rate);
      const quote = quoteSettled.value;
      if (quote) {
        if (quote.discountType === 'FREE_SHIPPING') {
          // Nothing to waive on a pick-up, and the quote would pass at Rp0 and burn a use at redeem.
          if (basket.pickup) throw new FreeShippingNotForPickupError();
          voucherShippingDiscount = quote.discount;
        } else {
          voucherValueDiscount = quote.discount;
        }
      }

      // M5-18: a discount on the goods may never eat into the delivery fee, so the
      // membership + value-voucher stack is capped at `subtotal` alone (BR-015 forbids
      // stacking multiple vouchers, not a voucher with a tier benefit). A FREE_SHIPPING
      // voucher is capped separately against the delivery fee it exists to waive, so a
      // small order with a large fee still gets its shipping fully covered.
      const valueDiscount = Math.min(
        subtotal,
        membershipDiscount + voucherValueDiscount + promoOrderDiscount,
      );
      const shippingDiscount = Math.min(shippingFee, voucherShippingDiscount);
      discount = money(valueDiscount + shippingDiscount);
    }
    // Stored as one delivery charge, because that is what it is to the customer and to the
    // receipt. ponytail: if a depot ever needs express reported apart from shipping, that
    // is a column on Order, not a second total.
    const deliveryFee = money(shippingFee + opts.expressFee);
    const total = money(subtotal + deliveryFee - discount);
    // FR-034: the PPN portion of what the customer pays. Prices shown to customers include PPN,
    // so this is carved OUT of the total, never added to it; a tax source that is missing or
    // down records nothing rather than blocking or repricing the order.
    const { amount: taxAmount, percent: taxPercent } = await this.taxPreview(total, depot.id);
    return { discount, deliveryFee, total, taxAmount, taxPercent, membershipUnavailable, voucherCode };
  }

  /**
   * Writes a priced, settled basket as an order: stock reserved and the voucher burned
   * first (gifts dropped, not the order, when their stock is short), then the promo audit,
   * the pricing notes, the favourite depot and the depot's "pesanan baru".
   *
   * `clearCart` empties the customer's cart (checkout orders from it); `customerNotice`
   * sends the buyer's own "pesanan diterima".
   */
  async commitPricedOrder(
    basket: PricedBasket,
    settled: SettledBasket,
    fields: {
      customerId: string;
      deliveryWindow: CreateOrderData['deliveryWindow'];
      scheduledFor: CreateOrderData['scheduledFor'];
      idempotencyKey: CreateOrderData['idempotencyKey'];
      snapshot: DeliveryAddressSnapshot;
      /** WhatsApp ordering: how the order is paid. Absent for every other order. */
      waPaymentMethod?: WaPaymentMethod;
    },
    authorization: string,
    opts: { clearCart: boolean; customerNotice: boolean },
  ): Promise<OrderRecord> {
    const {
      depot,
      pickup,
      items,
      subtotal,
      shippingFee,
      voucherLines,
      appliedLines,
      autoPromoQuote,
      promoOrderDiscount,
      promoGifts,
      catalogFallback,
      resellerUnavailable,
    } = basket;
    const { customerId } = fields;
    const { voucherCode } = settled;
    /*
     * Set when the order coming back is the one an EARLIER attempt with this key placed (a
     * double-tapped Bayar, or n8n retrying a WhatsApp place). That attempt already ran the promo
     * audit, the notes, the favourite depot and the depot's "pesanan baru": running them again
     * sent the depot two alerts for one order.
     */
    let replayed = false;
    const replay = async (): Promise<OrderRecord | null> => {
      const winner = await this.findReplay(customerId, fields.idempotencyKey);
      if (winner) replayed = true;
      return winner;
    };

    const { order, gifts: keptGifts } = await this.reserveThenCreateWithGifts(
      depot.id,
      {
        orderNumber: await this.newOrderNumber(),
        trackingToken: this.newTrackingToken(),
        customerId,
        depotId: depot.id,
        subtotal,
        deliveryFee: settled.deliveryFee,
        discount: settled.discount,
        total: settled.total,
        deliveryWindow: fields.deliveryWindow,
        scheduledFor: fields.scheduledFor,
        taxAmount: settled.taxAmount,
        taxPercent: settled.taxPercent,
        idempotencyKey: fields.idempotencyKey,
        isPickup: pickup,
        ...(fields.waPaymentMethod ? { waPaymentMethod: fields.waPaymentMethod } : {}),
        ...fields.snapshot,
        items,
      },
      promoGifts.items,
      authorization,
      // Burned before the order row is written — see reserveThenCreate. A rejected or
      // failed burn aborts the checkout instead of handing out an unpaid discount.
      // `shippingFee`, NOT `deliveryFee` — the same base the quote was priced on. The
      // port's parameter is named `shippingFee` and promo-service caps FREE_SHIPPING against
      // it; passing the express-inclusive fee made the ledger record a bigger discount than
      // the order actually received, so a voucher `budgetCap` burned down faster than the
      // money it funded and a redeem could fail on a quote that had just passed.
      voucherCode
        ? {
            code: voucherCode,
            customerId,
            burn: (orderId) =>
              this.promo.redeem(
                voucherCode,
                customerId,
                orderId,
                subtotal,
                shippingFee,
                authorization,
                depot.id,
                voucherLines,
                'APP',
              ),
          }
        : undefined,
      replay,
    );
    if (replayed) return order;
    // Item 5 fase 1: fire-and-forget audit record, same pattern as every other fail-open
    // call on this path (notify, claimFavoriteDepot). The price was already locked in by
    // the quote in `priceBasket` — this call can never change what the customer was charged. Sends
    // the exact `appliedLines` that quote produced (promo-service trusts this rather than
    // re-deriving — see Global Constraints' 2026-10-04 correction) plus the depot's own
    // per-galon fee/unit count so a SHIPPING_DISCOUNT's audit row is computed correctly.
    await this.promoAutoApply.apply({
      orderId: order.id,
      lines: appliedLines,
      // A pick-up never paid a shipping fee, so no shipping rule saved it anything: recording
      // one would credit a promo with a discount on a charge that was never made.
      shippingAppliedRuleId: pickup ? null : autoPromoQuote.shippingAppliedRuleId,
      shippingFeeOverride: pickup ? null : autoPromoQuote.shippingFeeOverride,
      originalShippingFee: pickup ? 0 : depot.deliveryFee,
      shippingUnits: pickup ? 0 : galonQuantity(items),
      orderDiscountRuleId: promoOrderDiscount > 0 ? autoPromoQuote.orderDiscountRuleId : null,
      orderDiscountAmount: promoOrderDiscount,
      gifts: promoGifts.audit.filter((g) => keptGifts.some((k) => k.productId === g.productId)),
    });
    if (opts.clearCart) await this.cart.clear(customerId);
    if (catalogFallback) await this.markCatalogPricing(order, catalogFallback);
    if (autoPromoQuote.unavailable) await this.markPromoUnavailable(order);
    if (settled.membershipUnavailable) await this.markMembershipUnavailable(order);
    if (resellerUnavailable) await this.markResellerUnavailable(order);
    /*
     * §I: the depot they just bought from becomes their depot, if they had none. Until now
     * `favoriteDepotId` was written only by a depot's Excel import and by a `PATCH /profile`
     * nothing calls, so a customer who registered themselves and ordered every week was in
     * no depot's directory at all. Only when unset, decided on the far side: the last depot
     * to sell somebody water must not steal them from the one they belong to.
     *
     * Fail-open — the port never throws. The order is placed; a directory row is not worth
     * unwinding it over, and the next order tries again.
     */
    await this.customerDirectory.claimFavoriteDepot(order.customerId, depot.id);

    // FR-093/FR-094: confirm receipt of the placed order over WhatsApp. Fail-open
    // (the adapter never throws) — a notification hiccup must not unwind a placed order.
    if (opts.customerNotice) {
      await this.notification.notify(
        'ORDER_RECEIVED',
        order.phone,
        // `orderId` names no token in any template — it is what crm-service turns into the
        // push notification's destination, so tapping "your order is on its way" opens that
        // order instead of the inbox. Invisible in the message copy either way.
        { name: order.recipientName, orderNumber: order.orderNumber, orderId: order.id },
        order.customerId,
        authorization,
      );
    }
    await this.notifyDepotOfOrder(order, authorization);
    return order;
  }

  /**
   * O6: tell the DEPOT an order just landed on it.
   *
   * Separate from the buyer's own "pesanan diterima": that one is addressed to a person and
   * this one to a place, so it carries a depot and no customer id — crm fans it out to that
   * depot's staff and scopes its ops feed by it, and a customer id here would push the
   * depot's alert to the buyer's phone.
   *
   * Fail-open by contract like every other notify: the port never throws, and an order that
   * is already placed must not be unwound because a message did not go.
   */
  private async notifyDepotOfOrder(order: OrderRecord, authorization: string): Promise<void> {
    if (!order.depotId) return;
    await this.notification.notify(
      'DEPOT_ORDER_INCOMING',
      order.phone,
      {
        orderNumber: order.orderNumber,
        orderId: order.id,
        // Formatted here because the template is a sentence, not a spreadsheet: `25000`
        // read at a glance on a phone is not a price. The depot's own NAME is deliberately
        // absent — the feed is scoped to the reader's depot and the push goes to that
        // depot's staff, so naming it again would be noise this row cannot fill honestly
        // (the name is not on the order).
        total: `Rp ${order.total.toLocaleString('id-ID')}`,
      },
      null,
      authorization,
      order.depotId,
    );
  }

  /**
   * Depot-resolved prices turned into snapshotted order lines. The one block genuinely
   * shared by every order path (checkout, scheduled subscription runs, counter sales):
   * static per-depot override + the winning active pricing rule, with a matching wholesale
   * band outranking both as an absolute unit price (design 16b). Fails OPEN — no depot or
   * an empty price map means catalog base prices with no adjustment.
   *
   * `tierPricedTotal` is the rupiah that came from a wholesale band; only checkout uses it,
   * to keep the reseller percentage off bulk-priced lines (decided 2026-07-27).
   * `tieredProductIds` is the same exclusion, per line rather than as a total — which the
   * SOP flat galon price needs, because it reprices each galon line individually.
   */
  async priceLines(
    depotId: string,
    lines: { productId: string; quantity: number }[],
  ): Promise<{
    items: CreateOrderItemData[];
    subtotal: number;
    tierPricedTotal: number;
    tieredProductIds: Set<string>;
    categoryIdByProductId: Map<string, string | null>;
    normalUnitPrices: number[];
    /** Set when these are catalog prices standing in for the depot's own. */
    catalogFallback: 'DEPOT_UNREACHABLE' | 'NO_DEPOT' | null;
  }> {
    // The depot's overrides and the catalog rows are two different services and neither
    // needs the other's answer, so they are asked at the same time (audit S-22). Waiting
    // for the first before starting the second doubled the latency of every order path.
    const [lookup, productById] = await Promise.all([
      depotId
        ? this.depotPricing.getPrices(
            depotId,
            lines.map((l) => l.productId),
            lines.map((l) => l.quantity),
          )
        : Promise.resolve({ prices: new Map<string, DepotPrice>(), unavailable: false }),
      this.pricedAll(lines.map((l) => l.productId), depotId),
    ]);
    const catalogFallback = !depotId ? 'NO_DEPOT' : lookup.unavailable ? 'DEPOT_UNREACHABLE' : null;
    return { ...priceLines(lines, productById, lookup.prices), catalogFallback };
  }

  /**
   * Leave a trace when an order was priced from the catalog instead of from its depot.
   *
   * On the order's own timeline, so reconciliation and whoever handles the complaint can
   * both see it — an order billed at the wrong price that nobody knows about is a money
   * difference discovered weeks later, at reconciliation, with no way back to the cause.
   *
   * Fail-open, like the pricing lookup it reports on: a failure to write the note must not
   * unwind an order that has already been placed and paid for.
   */
  private async markCatalogPricing(
    order: { id: string; status: OrderStatus; orderNumber: string; depotId: string | null },
    reason: 'DEPOT_UNREACHABLE' | 'NO_DEPOT',
  ): Promise<void> {
    const note =
      reason === 'DEPOT_UNREACHABLE'
        ? 'Harga dasar katalog dipakai: depot tidak terjangkau saat checkout'
        : 'Harga dasar katalog dipakai: order tidak terikat depot';
    try {
      await this.orders.appendNote(order.id, order.status, 'order-service', note);
    } catch (err) {
      this.logger.warn(`Gagal menandai order ${order.orderNumber}: ${(err as Error).message}`);
    }
    // Only the unreachable case alerts. An address with no depot is an ordinary,
    // already-visible state; paging somebody for each one would bury the real outage.
    if (reason === 'DEPOT_UNREACHABLE') {
      alertServerError({
        method: 'POST',
        path: 'checkout/pricing',
        status: 200,
        exception: new Error(
          `Order ${order.orderNumber} (depot ${order.depotId}) dihargai dari katalog: depot-service tidak terjangkau`,
        ),
      });
    }
  }

  /**
   * Leave a trace when promo-service could not be read, so the sale ran at the price
   * without any promo. Same shape as `markCatalogPricing`: fail-open, never unwinds the order.
   * It used to leave one log line that a container restart wiped, and nothing on the order.
   */
  private async markPromoUnavailable(order: {
    id: string;
    status: OrderStatus;
    orderNumber: string;
    depotId: string | null;
  }): Promise<void> {
    try {
      await this.orders.appendNote(
        order.id,
        order.status,
        'order-service',
        'Promo otomatis tidak terbaca saat transaksi: harga tanpa promo',
      );
    } catch (err) {
      this.logger.warn(`Gagal menandai order ${order.orderNumber}: ${(err as Error).message}`);
    }
    alertServerError({
      method: 'POST',
      path: 'checkout/promo',
      status: 200,
      exception: new Error(
        `Order ${order.orderNumber} (depot ${order.depotId}) dijual tanpa promo: promo-service tidak terbaca`,
      ),
    });
  }

  /**
   * Leave a trace when a checkout was priced without the customer's tier discount because
   * loyalty-service could not be read.
   *
   * Same shape and same reasoning as `markCatalogPricing` above: the discount fails OPEN so
   * an outage never blocks a checkout, but a PLATINUM customer charged full price is a
   * complaint that arrives days later, and until now there was nothing on the order, in any
   * ledger or in any log line tied to it, that could answer "kenapa harga saya penuh".
   *
   * No alert: unlike catalog pricing this does not change what the depot is owed, and the
   * loyalty adapter already logs the outage itself.
   */
  /**
   * A5. An agen charged retail because the read failed, said out loud on the order.
   *
   * Same shape and same reasoning as `markMembershipUnavailable` next door: fail open on the
   * price, fail loud on the record. Without it the two outcomes an agen can get — "you are
   * not an agen today" and "we could not find out whether you are" — are the same silent
   * full-price charge, and a complaint that arrives a week later has nothing to read.
   *
   * No alert, for the same reason as membership: it does not change what the depot is owed,
   * and the adapter already logs the outage at `error`.
   */
  private async markResellerUnavailable(order: {
    id: string;
    status: OrderStatus;
    orderNumber: string;
  }): Promise<void> {
    try {
      await this.orders.appendNote(
        order.id,
        order.status,
        'order-service',
        'Harga agen tidak dihitung: customer-service tidak terjangkau saat checkout',
      );
    } catch (err) {
      this.logger.warn(`Gagal menandai order ${order.orderNumber}: ${(err as Error).message}`);
    }
  }

  private async markMembershipUnavailable(order: {
    id: string;
    status: OrderStatus;
    orderNumber: string;
  }): Promise<void> {
    try {
      await this.orders.appendNote(
        order.id,
        order.status,
        'order-service',
        'Diskon membership tidak dihitung: loyalty-service tidak terjangkau saat checkout',
      );
    } catch (err) {
      this.logger.warn(`Gagal menandai order ${order.orderNumber}: ${(err as Error).message}`);
    }
  }

  /**
   * Place an order for explicit lines (no cart), for scheduled subscription deliveries
   * (spec 7b). No voucher; no membership discount (a scheduled run carries no customer
   * token → fail-open 0 rate). The subscription discount is read here rather than passed
   * in: it is a per-depot rate now, and the depot is only known after routing.
   *
   * ORD-04 (owner decision 2026-11-09, option B): a scheduled run applies NEITHER PPN NOR
   * promo rules. The price a subscriber agreed to is the price list less the subscription
   * discount, and it must not drift with a promo that happens to be live on the run date.
   * Revisit only with a business decision; the depot is still notified of every run.
   */
  async placeScheduled(
    customerId: string,
    lines: { productId: string; quantity: number }[],
    address: DeliveryAddressSnapshot,
    idempotencyKey: string | null = null,
    /**
     * D6: which subscription this delivery belongs to. The sweep is the only caller that
     * knows, so it is the only place the link can be recorded. Written and nothing more in
     * this release — the schema rule ships a column one release before the code that reads
     * it, and the reader is D1.
     */
    subscriptionId: string | null = null,
  ): Promise<OrderRecord> {
    if (lines.length === 0) throw new EmptyCartError();
    // H-3: the sweep keys each due delivery, so two overlapping sweeps place one order
    // between them rather than one each. Same guard as checkout (B-13).
    const replay = await this.findReplay(customerId, idempotencyKey);
    if (replay) {
      return replay;
    }
    // Fail-closed like checkout. A subscription whose saved address has no map pin
    // cannot be routed and there is nobody to ask, so the sweep skips it with a log
    // (subscription.service isolates each run) instead of placing a lost order.
    const depot = await this.resolveDepot(address);
    // HD-14: refused BEFORE anything is priced or reserved; the subscription sweep treats this one
    // refusal as a skip, never as a failed cycle.
    if (depot.onHold) throw new DepotOnHoldError();
    const { items, subtotal, catalogFallback } = await this.priceLines(depot.id, lines);
    const deliveryFee = money(depot.deliveryFee * galonQuantity(items));
    const discountRate = this.config.subscriptionDiscountRate(depot.id);
    const discount = money(Math.min(subtotal, subtotal * discountRate));
    const total = money(subtotal + deliveryFee - discount);

    const order = await this.reserveThenCreate(
      depot.id,
      {
        orderNumber: await this.newOrderNumber(),
        trackingToken: this.newTrackingToken(),
        customerId,
        depotId: depot.id,
        subtotal,
        deliveryFee,
        discount,
        total,
        idempotencyKey,
        subscriptionId,
        ...address,
        items,
      },
      '',
    );
    if (catalogFallback) await this.markCatalogPricing(order, catalogFallback);

    // ORD-04: the depot is told like it is on every other creation path. The sweep carries no
    // token; the notification adapters authenticate service-to-service. A replay returned
    // above, so a re-triggered sweep does not ring the depot twice.
    await this.notifyDepotOfOrder(order, '');

    // D9: the send happens AFTER the row exists and the port fails open, so a message that
    // never lands used to leave the order placed, the customer uninformed, and nothing on
    // the order saying so — the only trace a warning in a container log nobody reads.
    //
    // Every other notification in this service has a person in the loop who notices the
    // silence: a customer who just pressed Bayar, a courier watching a screen. A scheduled
    // delivery has nobody. So this one is recorded where a human can find it later.
    const told = await this.notification.notify(
      'ORDER_RECEIVED',
      order.phone,
      { name: order.recipientName, orderNumber: order.orderNumber, orderId: order.id },
      order.customerId,
      '',
    );
    if (!told) await this.markCustomerNotNotified(order);
    return order;
  }

  /**
   * D9: leave a trace on the order when the customer was not told it exists.
   *
   * A note, not a failure: the delivery is real and refusing it because a message bounced
   * would be worse. Written with the same fail-open guard as `markCatalogPricing` — a
   * history table that is down must not take the order with it.
   */
  private async markCustomerNotNotified(order: OrderRecord): Promise<void> {
    try {
      await this.orders.appendNote(
        order.id,
        order.status,
        'order-service',
        'Pelanggan tidak diberi tahu: notifikasi pesanan terjadwal gagal dikirim',
      );
    } catch (err) {
      this.logger.warn(`Gagal menandai order ${order.orderNumber}: ${(err as Error).message}`);
    }
  }

  /**
   * Counter sale: the customer walked into the depot, paid cash and left with the goods.
   * No cart, no courier, no delivery fee, no voucher or membership stack.
   *
   * The row is created already COMPLETED and the completion fan-out is run directly, rather
   * than adding a shortcut edge to the status graph — TRANSITIONS keeps COMPLETED reachable
   * only from DELIVERED, so an ordinary delivery order still cannot skip the courier, and
   * TRANSITIONS[COMPLETED] being empty means the walk-in can never be advanced afterwards.
   *
   * `customerId` is the sentinel when the buyer gave no phone; runCompletion() then skips
   * everything identity-bound while still consuming stock and posting revenue.
   */
  async walkInSale(
    user: AuthenticatedUser,
    input: WalkInSaleInput,
    authorization = '',
  ): Promise<OrderRecord> {
    if (input.lines.length === 0) throw new EmptyCartError();
    assertDepotAccess(user, input.depotId);
    // §I: the buyer is resolved HERE, before anything else, because the replay guard below
    // is keyed by customer id — resolving after it would look the retry up under the
    // sentinel and sell the goods a second time. Pre-registration is idempotent per phone,
    // so both attempts resolve to the same account.
    const customerId = await this.resolveCounterBuyer(input);
    // Same replay guard as checkout (B-13). A till on a flaky depot connection is the case
    // that matters most here: the cashier taps Bayar again and must not sell the goods twice.
    // W14: keyed by (cashier, key), not (buyer, key) — a retry that added a phone resolves to a
    // different buyer and used to miss the sale already booked, then book a second one.
    const idempotencyKey = OrderService.idempotencyKeyOf(input);
    // WALK-1: the same lookup answers the lost race inside reserveThenCreate. Its default there
    // is keyed by buyer, and an anonymous sale's buyer is the sentinel every till shares, so a
    // second cashier reusing a key was handed the first cashier's sale (maybe another depot's),
    // past the basket check below.
    const counterReplay = async (): Promise<OrderRecord | null> => {
      const earlier = idempotencyKey
        ? await this.orders.findByCashierIdempotencyKey(user.sub, idempotencyKey)
        : null;
      if (!earlier) return null;
      /**
       * C8: a replay is only a replay if it is the SAME sale.
       *
       * The till holds one attempt key until a submit succeeds, so a cashier who edited the
       * basket after a failure — removed a line the buyer changed their mind about, fixed a
       * quantity — sent the new basket under the old key. The guard matched on the key
       * alone, handed back the FIRST order, and the screen printed a receipt for goods that
       * were never the ones on the counter.
       *
       * Refusing is the honest answer, and it is what an idempotency key means everywhere
       * else: the same key must return the same result, so a key reused with different
       * content is a caller bug, not a retry. The till regenerates its key on a basket edit
       * so a cashier never reaches this — but the guard belongs here, where every client
       * passes.
       */
      if (
        !OrderService.sameBasket(earlier, input.lines) ||
        !OrderService.sameCounterSale(earlier, input, customerId)
      ) {
        throw new CounterBasketChangedError();
      }
      return earlier;
    };
    const replay = await counterReplay();
    if (replay) return replay;
    // Before anything is priced or held: cash is about to change hands, and it has to land
    // in a drawer somebody has opened in their own name and will count at the end.
    if (!(await this.cashierShift.hasOpenShift(input.depotId, authorization))) {
      throw new NoOpenShiftError();
    }

    /*
     * C11 · the buyer is at the counter and wants it delivered.
     *
     * Not "the ongkir was forgotten" — the PATH did not exist. The whole system had two
     * ways to create an order, customer checkout and this one, and neither could produce a
     * counter sale a courier would carry.
     *
     * The hole that is easiest to miss: a walk-in is born COMPLETED and
     * `TRANSITIONS[COMPLETED]` is EMPTY, so a courier could never be assigned to one.
     * Adding an ongkir alone would have charged for a delivery nobody could perform. A
     * delivered counter sale is therefore born CONFIRMED and walks the normal graph, with
     * the completion fan-out firing at proof of delivery rather than at creation.
     */
    const wantsDelivery = !!input.deliveryAddress;
    if (wantsDelivery && !this.config.counterDelivery(input.depotId)) {
      // Refuse rather than quietly hand back a pick-up: taking the money and silently
      // downgrading what was bought is the failure mode this item exists to remove.
      throw new CounterDeliveryUnavailableError();
    }

    // I-3 (promo-order-integration review #2): ONE call now produces the item-level price
    // AND the shipping fee, from the SAME promo quote — `priceCounterBasket` used to be
    // preceded by its own independent `counterShippingFee` quote, a leftover from before Fix
    // 4 existed. Item 5 fase 1: also carries the promo quote's shipping fields forward for
    // the audit call in Step 5's insertion below — nothing else in this method's scope can
    // reconstruct them.
    const {
      items,
      subtotal,
      discount,
      total,
      voucherCode,
      catalogFallback,
      promoUnavailable,
      appliedLines,
      shippingFee,
      shippingAppliedRuleId,
      shippingFeeOverride,
      originalShippingFee,
      voucherLines,
      promoGifts,
      promoOrderDiscount,
      orderDiscountRuleId,
    } = await this.priceCounterBasket(
      customerId,
      input.depotId,
      input.lines,
      input.voucherCode,
      wantsDelivery,
      user.sub,
    );
    // Before anything is held or charged: the cashier collected against the number on the
    // till, and a sale recorded at a different one is a drawer that cannot balance.
    if (input.expectedTotalIdr != null && input.expectedTotalIdr !== total) {
      throw new CounterTotalChangedError(total);
    }

    // #27: validated against the PRICED basket's own galon count, not the raw line
    // quantities the DTO carried — a line priced down to 0 by stock or a catalogue miss
    // must not let a stale empties count through.
    if (input.emptiesReturned != null) {
      const gallons = galonQuantity(items);
      if (input.emptiesReturned > gallons) {
        throw new EmptiesReturnedExceedGallonsError(input.emptiesReturned, gallons);
      }
    }

    // Reserve first: a shortfall must reject before any row exists. Consume then happens in
    // the completion fan-out, exactly as for a delivered order.
    const { order, gifts: keptGifts } = await this.reserveThenCreateWithGifts(
      input.depotId,
      {
        orderNumber: await this.newOrderNumber(),
        trackingToken: this.newTrackingToken(),
        customerId,
        depotId: input.depotId,
        /*
         * C11: a delivery is born CONFIRMED and walks the normal graph.
         *
         * `TRANSITIONS[COMPLETED]` is EMPTY — deliberately, so a delivered order cannot be
         * voided out of the till — which means a counter sale born COMPLETED could never
         * have a courier assigned to it. Charging ongkir on one would have billed for a
         * delivery nobody could perform. This is the hole the plan warns is easiest to miss.
         */
        status: wantsDelivery ? OrderStatus.CONFIRMED : OrderStatus.COMPLETED,
        isWalkIn: true,
        isPickup: !wantsDelivery,
        // Only a fallback: the reports name the cashier by account (cashierId), read when the
        // report is built (owner decision 2026-12-20). Never the whole number, which used to
        // print on the depot's daily PDF.
        cashierId: user.sub,
        cashierLabel: (user.phone && maskedPhoneLabel(user.phone)) || null,
        emptiesReturned: input.emptiesReturned ?? null,
        counterNote: input.counterNote ?? null,
        idempotencyKey,
        // A pick-up is born COMPLETED, so it earns the fan-out at creation rather than at a
        // later transition. A DELIVERY has completed nothing yet: its stock, points and
        // franchise revenue land at proof of delivery through the same path every delivered
        // order uses. Firing them here would credit a sale still on a courier's bike.
        outbox: wantsDelivery
          ? []
          : OrderService.completionTopics(customerId, input.depotId, galonQuantity(items)).map(
              (topic) => ({ topic, orderId: '' }),
            ),
        subtotal,
        deliveryFee: shippingFee,
        discount,
        total: money(subtotal + shippingFee - discount),
        // The address snapshot columns are NOT NULL and are read by the receipt, the order
        // detail sheet and the driver app. For a counter sale they say who bought and where
        // they took delivery — at the counter.
        // C11: a delivery carries the address the buyer gave; a pick-up says, honestly,
        // that it was taken at the counter.
        ...(input.deliveryAddress
          ? input.deliveryAddress
          : {
              recipientName: input.customerName?.trim() || 'Pelanggan walk-in',
              phone: input.customerPhone?.trim() || '-',
              addressLine: COUNTER_PICKUP_ADDRESS,
              city: '-',
              province: '-',
              postalCode: null,
              latitude: null,
              longitude: null,
              notes: null,
            }),
        items,
      },
      promoGifts.items,
      authorization,
      // Burned before the order row is written, exactly as at checkout (B-6). The counter
      // path had the same fail-open shape, and the same consequence.
      // C11 trap: `redeem` gets the SAME shippingFee `quoteFor` was given. If only one of
      // them sees it, the voucher book records a bigger discount than the one handed over.
      voucherCode
        ? {
            code: voucherCode,
            customerId,
            burn: (orderId) =>
              this.promo.redeem(
                voucherCode,
                customerId,
                orderId,
                subtotal,
                shippingFee,
                authorization,
                input.depotId,
                voucherLines,
                'COUNTER',
              ),
          }
        : undefined,
      counterReplay,
    );

    // Item 5 fase 1: same fire-and-forget audit record as the app checkout path. Sends the
    // exact `appliedLines` plus the shipping-quote fields, both out of the single
    // `priceCounterBasket` call above (Fix I-3) — promo-service trusts them rather than
    // re-deriving (see Global Constraints' 2026-10-04 correction).
    await this.promoAutoApply.apply({
      orderId: order.id,
      lines: appliedLines,
      shippingAppliedRuleId,
      shippingFeeOverride,
      originalShippingFee,
      shippingUnits: galonQuantity(items),
      orderDiscountRuleId: promoOrderDiscount > 0 ? orderDiscountRuleId : null,
      orderDiscountAmount: promoOrderDiscount,
      gifts: promoGifts.audit.filter((g) => keptGifts.some((k) => k.productId === g.productId)),
    });
    if (catalogFallback) await this.markCatalogPricing(order, catalogFallback);
    if (promoUnavailable) await this.markPromoUnavailable(order);
    if (wantsDelivery) {
      // C11: a live order now, not a finished one. It joins the dispatch queue and completes
      // at proof of delivery like any other — so no completion fan-out here, and the buyer
      // gets the same "pesanan diterima" every delivery customer gets.
      // No `.catch` here, matching `placeScheduled`: the notification port is fail-open by
      // contract and never throws, so a catch would only be a function nothing ever calls.
      await this.notification.notify(
        'ORDER_RECEIVED',
        order.phone,
        { name: order.recipientName, orderNumber: order.orderNumber, orderId: order.id },
        order.customerId,
        authorization,
      );
      await this.notifyDepotOfOrder(order, authorization);
      return order;
    }
    /*
     * No depot alert for a pick-up either, and that is a scope decision rather than an
     * omission: the staff member who would read it is the one who just typed the sale into
     * the till. O6 exists for orders that ARRIVE and need processing. It also avoids a
     * dead end — an anonymous counter sale has no phone (`-`), and crm refuses a
     * notification whose number is unusable, so the alert would have been silently dropped
     * exactly where it was least useful.
     */
    // No ORDER_RECEIVED for a pick-up: the goods are already in the buyer's hands.
    await this.runCompletion(order, authorization);
    return order;
  }

  /**
   * Undoes a counter sale at the till: wrong item, wrong quantity, buyer changed their mind
   * before leaving. The goods come back over the counter and the money goes back with them.
   *
   * Only a counter sale, and only on the day it was sold. A delivery order has left the depot
   * and belongs to the refund queue; a sale from a previous day belongs to a shift somebody
   * has already counted and signed off, and reversing into it would move settled money.
   *
   * The status write is the gate: it is guarded on COMPLETED in the database itself, so two
   * cashiers hitting void on the same sale cannot both restock and refund it. Everything
   * after that write fails OPEN — by then the buyer already has their goods and their money,
   * and a depot-service or loyalty blip must not leave the sale standing as revenue.
   */
  async voidCounterSale(
    user: AuthenticatedUser,
    orderId: string,
    reason: string,
    now: Date,
    authorization = '',
  ): Promise<OrderRecord> {
    const order = await this.getAny(orderId);
    if (!order.isWalkIn) throw new NotACounterSaleError();
    assertDepotAccess(user, order.depotId);
    if (order.status === OrderStatus.VOIDED) throw new OrderAlreadyVoidedError();
    // W4: the shift window below only proves the sale belongs to the drawer that is open, not
    // that THIS cashier rang it up — another cashier on the same shift could reverse it and
    // pull the money from the owner's drawer. Same capability depot-service gives a manager
    // to close any cashier's shift. First, so no money or status moves for a refused void.
    if (order.cashierId !== user.sub && !can('depotFinance', user.role)) {
      throw new CounterSaleNotYoursError();
    }
    // C5: the window is the SHIFT, not the calendar day. A morning cashier who counted,
    // signed off and went home must not have their sales reversed out of the afternoon
    // drawer — the money would leave a till that never took it, and the morning's booked
    // total would never be corrected.
    const shift = await this.cashierShift.openShift(order.depotId ?? '', authorization);
    if (!isVoidableInShift(order.createdAt, shift?.openedAt ?? null)) {
      throw new VoidWindowClosedError();
    }

    // A counter DELIVERY is born CONFIRMED and only completes at the door, while everything
    // below reverses a COMPLETED sale. It used to refund first, find no COMPLETED row, and tell
    // the cashier "sudah dibatalkan" while the order went on to the courier with its money gone
    // (Jatiwaringin, 1-3 Dec 2026: six orders). One the courier does not hold is cancelled like
    // any staff cancellation: the status first, the money back through the outbox row written
    // with it (K2.3's order, for the same race). One the courier holds is refused untouched.
    // ponytail: the refund goes through cancelForOrder, so above the HQ refund threshold it parks
    // for approval like every cancellation; a till-only straight refund needs its own outbox topic.
    if (order.status !== OrderStatus.COMPLETED) {
      if (order.status === OrderStatus.CANCELLED) throw new OrderAlreadyVoidedError();
      if (!isCancellable(order.status)) throw new CounterSaleWithCourierError();
      return this.updateStatus(orderId, OrderStatus.CANCELLED, user.sub, reason, authorization);
    }

    // The money first, and fail CLOSED on it. An order marked reversed while payment-service
    // still holds the payment PAID would read as revenue the depot no longer has AND as cash
    // the cashier can never account for at close.
    await this.paymentReversal.voidForOrder(orderId, reason);

    const voided = await this.orders.voidWalkIn(orderId, reason, user.sub, now, [
      { topic: 'FRANCHISE_REVENUE_VOID', orderId },
      { topic: 'REFERRAL_REVERSE', orderId },
      // HD-6: the gallons this sale put out (and, for a refill, took back) go back with it.
      ...(order.depotId && galonQuantity(order.items) > 0
        ? [{ topic: 'GALLON_ISSUE_VOID' as const, orderId }]
        : []),
      // VOID-1: the stock and the points go back durably too; the inline calls below stay as
      // the fast path, and the receivers are idempotent per order. Like REFERRAL_REVERSE, the
      // handlers skip a sale with no depot or no named buyer.
      { topic: 'INVENTORY_RESTOCK', orderId },
      { topic: 'LOYALTY_REVERSE', orderId },
    ]);

    /*
     * C3: stop owing what the sale no longer owes, BEFORE anything is handed back.
     *
     * The completion effects are written into the outbox in the same transaction as the
     * status that earns them (H-10). A void reverses them explicitly below — and used to
     * leave those rows PENDING, so the sweep re-applied them minutes later: the stock this
     * call is about to restock was consumed again, the points it is about to reverse were
     * awarded again, and the owner was credited again for money going back over the
     * counter. Cancelled first so the window cannot open at all.
     *
     * Fail-open like everything after the status write: the sale IS reversed by now, and a
     * sweep that runs anyway is refused by the handler's own guard (see `deliver`).
     */
    await this.outboxService
      .cancelForOrder(orderId, `Penjualan ${order.orderNumber} dibatalkan: ${reason}`)
      .catch((err: Error) =>
        this.logger.error(`Outbox ${orderId} tidak bisa dibatalkan: ${err.message}`),
      );

    /*
     * C4: give the buyer their voucher back.
     *
     * `PromoPort` had no reversal method at all, so a void returned the goods and the money
     * while the redemption stayed burned — a single-use voucher spent on a sale that never
     * happened, and nothing anywhere could ask for it back.
     *
     * Fails OPEN, deliberately the opposite of the burn (B-6): a failed BURN leaves money
     * given away against a live voucher and must fail the checkout, but a failed RELEASE
     * leaves one voucher un-returned on a sale that is already reversed. Blocking the void
     * over that would strand the buyer at the counter with neither goods nor refund.
     * Idempotent per order, so a retry costs nothing.
     */
    await this.promo
      .release(orderId)
      .catch((err: Error) =>
        this.logger.error(`Voucher ${orderId} tidak bisa dikembalikan: ${err.message}`),
      );

    // From here on nothing may fail the call. The money is back and the order is reversed;
    // reporting "gagal membatalkan" now would be a lie the cashier acts on, so a hiccup in
    // any of these is swallowed: the outbox rows written with the void retry each one.
    if (order.depotId) {
      await this.inventory
        .restock(
          order.depotId,
          orderId,
          stockLinesFor(order.items),
          authorization,
        )
        .catch(() => {});
    }
    // The franchise owner's ledger is a separate book that this service already wrote to at
    // completion — excluding the order from reports does not touch it, so it has to be
    // backed out explicitly or the owner keeps credit for money handed back to the buyer.
    // Fast path only: the row written with the void retries it until payout answers.
    await this.franchiseRevenue.orderVoided(orderId, reason).catch(() => {});
    // Points are money in the buyer's hands too, so they are taken back as well. Demand and
    // recommendations need no undoing — they fall out of every report with the status.
    if (order.customerId !== ANONYMOUS_CUSTOMER_ID) {
      await this.loyalty
        .reversePoints(
          order.customerId,
          orderId,
          `Penjualan konter ${order.orderNumber} dibatalkan`,
        )
        .catch(() => {});
      await this.referral.reverse(order.customerId, orderId).catch(() => {});
    }
    return voided;
  }

  /**
   * §I: who the counter sale belongs to.
   *
   * A caller that already knows the id (the POS, which has just looked the buyer up) sends
   * it. A caller that only has the phone the cashier typed gets the buyer resolved — or
   * pre-registered — here, rather than being expected to orchestrate that itself. That
   * orchestration used to live in the POS page's browser, so every other client booked the
   * sale against the anonymous sentinel and created nobody.
   *
   * No phone means a genuinely anonymous sale: cash over the counter, nobody named. That is
   * the sentinel's whole purpose and it stays.
   */
  private async resolveCounterBuyer(input: WalkInSaleInput): Promise<string> {
    if (input.customerId) return input.customerId;
    const phone = input.customerPhone?.trim();
    if (!phone) return ANONYMOUS_CUSTOMER_ID;
    // C9: the name the cashier typed, or nothing. It used to fall back to the phone number,
    // which then stood in as a person's name on every screen that lists customers.
    const resolved = await this.customerDirectory.resolveByPhone(
      phone,
      input.customerName?.trim() || null,
      input.depotId,
    );
    // The one counter call that fails CLOSED. Falling back to the sentinel here would make
    // the id non-deterministic, and the replay guard below is keyed by it: a retry after a
    // customer-service blip would miss the sale already recorded under the resolved buyer
    // and sell the same goods a second time. See CounterBuyerUnresolvedError.
    if (!resolved) throw new CounterBuyerUnresolvedError();
    return resolved;
  }

  /**
   * What comes off a counter sale: the buyer's membership tier plus, if they handed one over,
   * a voucher from their own wallet. Both are read by customer id over the internal path —
   * the call carries the CASHIER's token, so anything token-scoped would price the cashier.
   *
   * An anonymous sale gets neither: there is no wallet and no tier to read, and pretending
   * otherwise would be the cashier's benefit applied to a stranger. Membership fails OPEN
   * (0 rate), the voucher fails CLOSED — a voucher the buyer handed over must be honoured or
   * the sale must stop, never silently dropped at full price with the buyer watching.
   */
  /*
   * A1/A9: "may this agen be priced here" and "what are they let off" both moved into
   * domain/pricing.ts, where the cart can reach them too. They were private methods here,
   * so the checkout screen re-derived "is this an agen" from `/resellers/me` and got a
   * different answer — see `resellerApplies` / `resellerDiscountFor`.
   */

  private async counterDiscount(
    customerId: string,
    depotId: string,
    subtotal: number,
    /** C11: the ongkir this sale carries, 0 for a pick-up. Both promo calls must see it. */
    shippingFee: number,
    voucherCode: string | null,
    items: CreateOrderItemData[],
    tieredProductIds: Set<string>,
    tierPricedTotal: number,
    voucherLines: VoucherLine[],
    /** Read once by the caller, by BUYER id: it also decides whether any promo applies. */
    reseller: ResellerDiscount | null,
  ): Promise<{ discount: number; shippingDiscount: number; agen: boolean }> {
    if (customerId === ANONYMOUS_CUSTOMER_ID) {
      if (voucherCode) throw new AnonymousVoucherNotAllowedError();
      return { discount: 0, shippingDiscount: 0, agen: false };
    }
    // An agen is an agen at the till too. This branch used not to exist, so the same buyer
    // paid the flat SOP price online and the list price minus their membership tier in
    // person. It then existed and still never ran: the read went out on the CASHIER's
    // bearer, and `resellerView` lists neither KEPALA_DEPOT nor STAFF_DEPOT, so it 403'd
    // and the adapter reported "not a reseller" (A6). The caller reads the internal route now,
    // which throws rather than quietly charging retail.
    if (resellerApplies(reseller, depotId)) {
      if (voucherCode) throw new ResellerVoucherNotAllowedError();
      // C12: reported, not just applied. The screen shows an "Harga agen" badge, and it has
      // to come from the same read that decided the price — a badge computed separately is
      // a fourth number waiting to disagree with the other three.
      return {
        discount: resellerDiscountFor(
          reseller!,
          items,
          subtotal,
          tieredProductIds,
          tierPricedTotal,
        ),
        shippingDiscount: 0,
        agen: true,
      };
    }
    const membershipRate = await this.membership.getDiscountRateFor(customerId, depotId);
    let voucherDiscount = 0;
    // W2: the shipping part of a voucher is capped by the fee and the goods part by the goods,
    // separately. One `min(subtotal, ...)` over the whole stack cut a free-shipping voucher
    // down to the price of the basket while `redeem` still booked the full ongkir.
    let shippingDiscount = 0;
    if (voucherCode) {
      // No delivery fee exists at the counter, so a FREE_SHIPPING voucher would burn a
      // redemption for nothing. Refuse it rather than spend the buyer's voucher on air.
      // C-1 (promo-order-integration review #2): POST-promo `subtotal` — symmetric with
      // `redeem` in walkInSale(), which was never moved off it. The counter path has no
      // minimum-ORDER check (that only exists in checkout()'s depot.minOrderAmount gate),
      // so nothing here needs the pre-promo value at all.
      const quote = await this.promo.quoteFor(
        voucherCode,
        customerId,
        subtotal,
        shippingFee,
        depotId,
        voucherLines,
      );
      if (quote.discountType === 'FREE_SHIPPING') {
        // C11: a free-shipping voucher is only meaningless when there is no shipping. On a
        // counter DELIVERY it is worth exactly the fee, never more — capping it here rather
        // than trusting the quote keeps a voucher from paying for goods.
        if (shippingFee <= 0) throw new ShippingVoucherAtCounterError();
        shippingDiscount = Math.min(shippingFee, quote.discount);
      } else {
        voucherDiscount = quote.discount;
      }
    }
    // Same ceiling as checkout: the stack can wipe out the goods, never go past them.
    // ponytail: the counter sale reads `.rate` and does NOT stamp a note when the tier was
    // unreadable — the buyer is standing at the till and the cashier can say so out loud,
    // and the note would have to be threaded back out of this pure helper. The checkout
    // path, where the complaint arrives days later, is the one that leaves the trace.
    return {
      discount: money(Math.min(subtotal, money(subtotal * membershipRate.rate) + voucherDiscount)),
      shippingDiscount,
      agen: false,
    };
  }

  /**
   * "Time to refill" nudge sweep (spec 5h): notify customers whose most-recent order
   * predates `days` ago. Ops/scheduler-triggered (mirrors expireAbandoned) — this repo
   * has no cron daemon. Each notification is fail-open (never throws).
   *
   * J7: fail-open per customer meant the round's own failures were unreportable. Five
   * hundred targets and a notification transport that is down returns `{ reminded: 0 }`,
   * which is the same answer as "nobody is due" — and `sweep.sh` wrote the scheduler
   * heartbeat on both. The count of what did NOT go out is now part of the answer, and
   * `ok` is false only when the round sent nothing and lost something.
   */
  async remindStaleCustomers(
    now: Date,
    days = 14,
    limit = 500,
  ): Promise<{ reminded: number; failed: number; ok: boolean }> {
    const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    const targets = await this.orders.findReorderReminderTargets(cutoff, limit);
    let reminded = 0;
    let failed = 0;
    for (const target of targets) {
      const ok = await this.notification
        .notify(
          'REORDER_REMINDER',
          target.phone,
          { name: target.recipientName },
          target.customerId,
          '',
        )
        // ORD-03: `notify` is fail-open and ANSWERS false when the message did not go. Only a
        // truthy answer counts as sent; `.then(() => true)` counted every non-throw.
        .then((delivered) => delivered !== false)
        .catch(() => false);
      if (ok) reminded += 1;
      else failed += 1;
    }
    return { reminded, failed, ok: failed === 0 || reminded > 0 };
  }

  /**
   * "How was your delivery?" — asks each customer to rate an order a little while after it
   * arrived. Nothing prompted a rating before: the review screen was reachable only by a
   * customer who opened the order on their own, so most deliveries were never rated.
   *
   * Scheduler-triggered like the refill nudge. An order is due once it has been delivered for
   * `reviewRequestDelayMinutes` and until `reviewRequestWindowHours` have passed; it is asked
   * at most once, and never if it was already rated, was a counter sale, or has no real
   * customer behind it (see `findReviewRequestTargets`).
   *
   * The order is CLAIMED before the message is sent, not after. Claim-then-send means a round
   * that dies in between loses one nudge; send-then-claim would send it again on the next
   * round. A missing prompt is invisible, a duplicate one is spam — so lose the prompt.
   *
   * Counts follow the other sweeps (J7): `ok` is false only when the round lost something and
   * asked nobody.
   */
  async requestReviews(
    now: Date,
    limit = 200,
  ): Promise<{ asked: number; skipped: number; failed: number; ok: boolean }> {
    const settledBefore = new Date(now.getTime() - this.config.reviewRequestDelayMinutes * 60_000);
    const notBefore = new Date(now.getTime() - this.config.reviewRequestWindowHours * 3_600_000);
    // The limit arrives as a query string; anything that is not a sane whole number falls back
    // to the default instead of reaching the database as NaN.
    const bound = Number.isFinite(limit) ? Math.min(Math.max(1, Math.trunc(limit)), 500) : 200;
    const targets = await this.orders.findReviewRequestTargets(settledBefore, notBefore, bound);

    let asked = 0;
    let skipped = 0;
    let failed = 0;
    for (const target of targets) {
      // Another round (or a retry of this one) already took it: not ours to send.
      if (!(await this.orders.claimReviewRequest(target.orderId, now))) {
        skipped += 1;
        continue;
      }
      // D9: the port says whether the message actually went, so a refusal or an outage is a
      // failure in the round's own count rather than a nudge that vanished into a success.
      const delivered = await this.notification
        .notify(
          'REVIEW_REQUEST',
          target.phone,
          { name: target.recipientName, orderNumber: target.orderNumber, orderId: target.orderId },
          target.customerId,
          '',
        )
        .catch(() => false);
      if (delivered) asked += 1;
      else failed += 1;
    }
    return { asked, skipped, failed, ok: failed === 0 || asked > 0 };
  }

  async listForCustomer(customerId: string, input: ListOrdersInput): Promise<Page<OrderRecord>> {
    return this.search({ ...input, customerId });
  }

  /**
   * F-019: every order of one person, for a PDP export: what they bought, where it went and what it
   * cost. The courier's phone and the cashier are other people's data and stay out.
   */
  async exportPerson(customerId: string): Promise<{ items: PersonOrderExport[]; truncated: boolean }> {
    // ponytail: one person's orders; the cap only bounds a pathological account, and says so.
    const { items, total } = await this.orders.search({ customerId, page: 1, limit: 1000 });
    return {
      items: items.map((o) => ({
        orderNumber: o.orderNumber,
        status: o.status,
        placedAt: o.createdAt,
        items: o.items.map(({ productName, quantity, unit, unitPrice, lineTotal }) => ({
          productName,
          quantity,
          unit,
          unitPrice,
          lineTotal,
        })),
        subtotal: o.subtotal,
        deliveryFee: o.deliveryFee,
        discount: o.discount,
        total: o.total,
        recipientName: o.recipientName,
        phone: o.phone,
        addressLine: o.addressLine,
        city: o.city,
        province: o.province,
        postalCode: o.postalCode,
        latitude: o.latitude,
        longitude: o.longitude,
        notes: o.notes,
        deliveryWindow: o.deliveryWindow,
        isWalkIn: o.isWalkIn,
        isPickup: o.isPickup,
      })),
      truncated: total > items.length,
    };
  }

  /**
   * Orders still in flight for a customer: every status that is not terminal. One count per
   * open status through `search` rather than a bespoke repository method — this runs once per
   * account erasure, never on a hot path.
   */
  async countOpenForCustomer(customerId: string): Promise<number> {
    const open = Object.values(OrderStatus).filter(
      (s) => s !== OrderStatus.COMPLETED && s !== OrderStatus.CANCELLED && s !== OrderStatus.VOIDED,
    );
    const pages = await Promise.all(
      open.map((status) => this.search({ customerId, status, limit: 1 })),
    );
    return pages.reduce((sum, p) => sum + p.total, 0);
  }

  /**
   * Internal keyset-paginated feed of COMPLETED orders for recommendation-service's
   * rebuild backfill (service-to-service, `GET /orders/internal/completed`).
   */
  async listCompletedPage(
    cursor: string | null,
    limit?: number,
  ): Promise<{ orders: OrderRecord[]; nextCursor: string | null }> {
    const clamped = Math.min(200, Math.max(1, limit ?? 100));
    return this.orders.findCompletedPage(cursor, clamped);
  }

  /** Total fulfilled sales for a depot in [from, to) — feeds hr-service SALES_TOTAL bonus rules. */
  sumDepotSales(depotId: string, from: Date, to: Date): Promise<number> {
    return this.orders.sumDepotSales(depotId, from, to);
  }

  /** Per-customer order aggregates for a depot's CRM lifecycle (Fase 4). */
  depotCustomerAggregates(depotId: string) {
    return this.orders.depotCustomerAggregates(depotId);
  }

  /**
   * One customer's most recent orders at one depot — the "Pesanan terakhir" panel on the
   * depot CRM detail screen, which rendered a permanent "Belum ada pesanan" because
   * customer-service had no way to ask.
   *
   * Depot-scoped on purpose: a depot operator reading a customer's card should see what
   * that customer bought HERE, not their history across the network.
   */
  async customerOrdersAtDepot(
    depotId: string,
    customerId: string,
    limit = 5,
  ): Promise<OrderRecord[]> {
    const { items } = await this.orders.search({
      customerId,
      depotIds: [depotId],
      page: 1,
      limit: Math.min(50, Math.max(1, limit)),
    });
    return items;
  }

  /** Staff view across all customers, optionally filtered by status. */
  async listAll(input: ListOrdersInput): Promise<Page<OrderRecord>> {
    const page = await this.search(input);
    return { ...page, items: page.items.map((o) => this.withStaffActions(o)) };
  }

  /**
   * B1: whether staff may close this order by hand, decided here rather than on the screen.
   *
   * `DELIVERED -> COMPLETED` had no human trigger. The only path was delivery-service's
   * fail-open loop, which breaks on the first failure and writes a log line — so an order
   * whose DELIVERED landed and whose COMPLETED did not sat there forever: no stock consume,
   * no points, no franchise revenue. Measured on the stack: the server has always accepted
   * the staff transition (200); nothing offered it.
   *
   * The completion effects were already made durable and idempotent by H-10 — they are
   * written into the outbox in the same transaction as the status — so this is the trigger
   * and nothing else. Retrying it cannot double anything.
   *
   * Kill switch `staffCompleteDelivered` (per-depot, default on): off takes the button away
   * and leaves delivery-service's own path exactly as it is.
   */
  private withStaffActions(order: OrderRecord): OrderRecord {
    return {
      ...order,
      staffCanComplete:
        order.status === OrderStatus.DELIVERED && this.config.staffCompleteDelivered(order.depotId),
    };
  }

  /**
   * Staff assigns the fulfilling depot for an order that has none — the legacy rows
   * checkout used to create when routing failed open. Only ever fills a blank: an
   * order already at a depot keeps it, so this can't be used to move work between
   * depots behind the operator's back.
   *
   * K2.7 — this now RESERVES, and that reverses a decision this comment used to defend.
   *
   * The old text read: "Stock is NOT reserved retroactively: the reserve step never ran for
   * these rows, and silently holding stock now would surprise the depot mid-day. The
   * operator checks availability when they pick the order up."
   *
   * The last sentence is the whole argument, and it describes a mechanism that does not
   * exist: the operator queue shows no availability at all, so nobody was checking anything.
   * What actually happened is that HQ routed an order to a depot, the depot's ledger stayed
   * silent about it, and the shortfall surfaced hours later at `consumeForOrder` — the same
   * "trace arrives too late" shape as K2.6. Routing an order to a depot IS the promise that
   * the depot will fill it; a promise with nothing held behind it is the oversell this
   * service reserves at checkout precisely to prevent.
   *
   * Fails CLOSED, before the assignment is written, for the same reason checkout does: a
   * shortfall must refuse the routing while somebody is still on the screen to pick a
   * different depot. `InsufficientStockError` names the products and the numbers, so the
   * refusal tells the operator what to do instead of only that they cannot.
   *
   * Idempotent by construction — `OrderAlreadyRoutedError` means this runs at most once per
   * order, so there is no second hold to worry about, and the reservation is keyed to the
   * order id exactly like the checkout one.
   */
  async assignDepot(orderId: string, depotId: string, authorization = ''): Promise<OrderRecord> {
    const order = await this.orders.findById(orderId);
    if (!order) throw new OrderNotFoundError();
    if (order.depotId) throw new OrderAlreadyRoutedError();
    const depots = await this.depotDirectory.listActiveDepots();
    if (depots === null) throw new DepotUnavailableError();
    const target = depots.find((d) => d.id === depotId);
    if (!target) throw new DepotUnavailableError();
    // HD-14: a held depot is not a place to send an order to.
    if (target.onHold) throw new DepotOnHoldError();
    // Before the write: an order recorded at a depot that cannot fill it is the state this
    // exists to prevent, and it is not undone by the operator trying again.
    await this.inventory.reserve(
      depotId,
      orderId,
      stockLinesFor(order.items),
      authorization,
    );
    const assigned = await this.orders.assignDepotIf(orderId, null, null, depotId);
    if (assigned) return assigned;
    // Lost the race to another operator. The hold taken above is keyed (order, depot): hand it
    // back unless the winner routed to the very same depot, whose hold it is now.
    await this.releaseLostHold(orderId, depotId, order.items, authorization);
    throw new OrderAlreadyRoutedError();
  }

  /** The loser of a routing race gives back its own depot's hold, never the winner's. */
  private async releaseLostHold(
    orderId: string,
    depotId: string,
    items: OrderRecord['items'],
    authorization: string,
  ): Promise<void> {
    const now = await this.orders.findById(orderId);
    if (now?.depotId === depotId) return;
    await this.inventory
      .release(depotId, orderId, stockLinesFor(items), authorization)
      .catch((err: Error) =>
        this.logger.warn(`Hold ${orderId}@${depotId} tidak terlepas: ${err.message}`),
      );
  }

  /**
   * CA-2-56 — a misrouted order was stuck at the wrong depot for good.
   *
   * `assignDepot` refuses anything already routed, and nothing else could change a depot.
   * So an order sent to the wrong one — by a mis-tap, or by a router that picked a depot
   * that turned out to have no stock — could never be moved. The operator's only outs were
   * to cancel it (losing the customer's order and any payment already taken) or to have the
   * wrong depot deliver it, and the second is what actually happened.
   *
   * The order of the three steps is the whole safety argument:
   *
   *  1. Reserve at the NEW depot first, which fails CLOSED. A shortfall refuses the move
   *     while the operator is still on the screen, and the order stays exactly where it was.
   *  2. Write the new depot with a compare-and-set on the depot and status that were read, so
   *     two operators cannot both move it. The loser gives back its own hold and gets a 409.
   *  3. Only then release the old hold, which fails OPEN — the move has already happened, and
   *     a depot-service blip must not strand the order. depot-service's hourly hold sweep
   *     (INV-2) releases a hold left on a depot the order moved away from; there is never a
   *     moment with NO hold.
   */
  async rerouteDepot(
    user: AuthenticatedUser,
    orderId: string,
    depotId: string,
    authorization = '',
  ): Promise<OrderRecord> {
    const order = await this.orders.findById(orderId);
    if (!order) throw new OrderNotFoundError();
    if (!order.depotId) throw new OrderNotRoutedError();
    /*
     * Scoped on the depot the order is LEAVING, which is the one whose promise is being
     * withdrawn and whose stock is about to be released. `assignDepot` needs no such check
     * because an unrouted order belongs to no depot at all — this one always does, and
     * without this a depot-locked operator could move another depot's order away from it.
     */
    assertDepotAccess(user, order.depotId);
    // The customer chose this depot to collect from; moving the order would send them to a counter
    // they did not pick. They cancel and order again instead.
    if (order.isPickup) throw new PickupOrderFixedError();
    if (order.depotId === depotId) return order;
    // Where it was, for the audit trail: the row's own `depotId` is where it goes.
    parkAuditBefore({ depotId: order.depotId, status: order.status });
    if (!REROUTABLE_STATUSES.has(order.status)) {
      throw new OrderNotReroutableError(order.status);
    }
    const depots = await this.depotDirectory.listActiveDepots();
    if (depots === null) throw new DepotUnavailableError();
    const target = depots.find((d) => d.id === depotId);
    if (!target) throw new DepotUnavailableError();
    // HD-14: a held depot is not a place to send an order to.
    if (target.onHold) throw new DepotOnHoldError();

    const lines = stockLinesFor(order.items);
    await this.inventory.reserve(depotId, orderId, lines, authorization);
    const moved = await this.orders.assignDepotIf(
      orderId,
      order.depotId,
      [...REROUTABLE_STATUSES],
      depotId,
    );
    if (!moved) {
      await this.releaseLostHold(orderId, depotId, order.items, authorization);
      throw new StaleOrderStatusError();
    }
    // After the write: the order is at the new depot for certain, so letting go of the old
    // hold can no longer strand it. Fails open — depot-service's hold sweep (INV-2) releases
    // a missed one, because the order no longer sits at that depot.
    await this.inventory
      .release(order.depotId, orderId, lines, authorization)
      .catch((err: Error) =>
        this.logger.warn(`Hold lama ${orderId}@${order.depotId} tidak terlepas: ${err.message}`),
      );
    return moved;
  }

  /**
   * Owner decision 2026-11-20: the customer changes the delivery address before the order is
   * prepared (CREATED / CONFIRMED).
   *
   * Only to an address the order's OWN depot serves. Same depot means the same prices and
   * fee (the fee is per galon, not per distance), so the payment already made — possibly
   * into that depot's own account — stays right. Another depot would be another order: the
   * customer is told to cancel and order again, or to call the depot.
   */
  async changeAddress(
    customerId: string,
    orderId: string,
    address: DeliveryAddressSnapshot,
  ): Promise<OrderRecord> {
    let order = await this.getForCustomer(customerId, orderId);
    if (order.isPickup) throw new PickupOrderFixedError();
    if (!ADDRESS_CHANGEABLE_STATUSES.includes(order.status)) {
      throw new OrderAddressNotChangeableError('STATUS');
    }
    if (!order.depotId) throw new OrderAddressNotChangeableError('UNROUTED');
    // The same address again is not a change: no write, no history row, no depot message.
    if (OrderService.sameAddress(order, address)) return order;
    if (address.latitude === null || address.longitude === null) {
      throw new OrderAddressNotChangeableError('NO_PIN');
    }
    const depots = await this.depotDirectory.listActiveDepots();
    if (depots === null || depots.length === 0) throw new DepotUnavailableError();
    const own = depots.find((d) => d.id === order.depotId);
    // "Serves" is the routing rule itself (drawn area, else radius), asked of the own depot
    // alone: a nearer depot that opened since checkout is no reason to refuse a typo fix.
    if (!own || !selectNearestDepot(address.latitude, address.longitude, [own])) {
      if (selectNearestDepot(address.latitude, address.longitude, depots)) {
        throw new OrderAddressNotChangeableError('OTHER_DEPOT');
      }
      throw new OutOfServiceAreaError();
    }
    const before = [order.addressLine, order.city].filter(Boolean).join(', ');
    // Two tries: a CREATED → CONFIRMED move in between (the depot accepting it) loses the
    // compare-and-set on the status read, yet CONFIRMED still allows the change.
    for (let attempt = 0; ; attempt += 1) {
      try {
        const moved = await this.orders.changeAddressIf(
          order.id,
          own.id,
          order.status,
          address,
          customerId,
          `Alamat diubah pelanggan (sebelumnya: ${before})`,
        );
        // The depot may have printed the old address; fail-open like every notify.
        await this.notification
          .notify(
            'DEPOT_ORDER_ADDRESS_CHANGED',
            moved.phone,
            {
              orderNumber: moved.orderNumber,
              orderId: moved.id,
              address: [moved.addressLine, moved.city].filter(Boolean).join(', '),
            },
            null,
            '',
            own.id,
          )
          .catch((err: Error) => this.logger.warn(`Depot not told of address change: ${err.message}`));
        return moved;
      } catch (error) {
        if (!(error instanceof StaleOrderStatusError)) throw error;
        const now = await this.orders.findById(order.id);
        if (
          attempt > 0 ||
          !now ||
          now.depotId !== own.id ||
          !ADDRESS_CHANGEABLE_STATUSES.includes(now.status)
        ) {
          throw new OrderAddressNotChangeableError('STATUS');
        }
        order = now;
      }
    }
  }

  private static sameAddress(order: OrderRecord, a: DeliveryAddressSnapshot): boolean {
    return (
      order.recipientName === a.recipientName &&
      order.phone === a.phone &&
      order.addressLine === a.addressLine &&
      order.city === a.city &&
      order.latitude === a.latitude &&
      order.longitude === a.longitude &&
      (order.notes ?? null) === (a.notes ?? null)
    );
  }

  async getForCustomer(customerId: string, orderId: string): Promise<OrderRecord> {
    const order = await this.orders.findById(orderId);
    // Cross-tenant reads return 404 (never reveal another customer's order).
    if (!order || order.customerId !== customerId) {
      throw new OrderNotFoundError();
    }
    return order;
  }

  findOrderValues(orderIds: string[]): Promise<OrderValue[]> {
    return this.orders.findOrderValues(orderIds);
  }

  /** Spec 7c: rate a delivered/completed order (once). */
  async reviewOrder(
    customerId: string,
    orderId: string,
    input: { rating: number; aspects: string[]; comment?: string; tipAmount?: number },
  ): Promise<OrderReviewRecord> {
    const order = await this.getForCustomer(customerId, orderId);
    if (order.status !== OrderStatus.DELIVERED && order.status !== OrderStatus.COMPLETED) {
      throw new OrderNotReviewableError(order.status);
    }
    if (await this.orders.findReviewByOrderId(order.id)) {
      throw new OrderAlreadyReviewedError();
    }
    return this.orders.createReview({
      orderId: order.id,
      customerId,
      rating: input.rating,
      aspects: input.aspects,
      comment: input.comment?.trim() || null,
      // The tip is for the courier. A pick-up had none, and a number recorded here would read as
      // money the customer gave to somebody. The screen hides the field; this is the backstop.
      tipAmount: order.isPickup ? 0 : (input.tipAmount ?? 0),
    });
  }

  /** The customer's own review for an order, or null if not yet rated. */
  async getReview(customerId: string, orderId: string): Promise<OrderReviewRecord | null> {
    await this.getForCustomer(customerId, orderId); // ownership/404 guard
    return this.orders.findReviewByOrderId(orderId);
  }

  /** Mean rating over a set of orders — courier weekly performance (design 4c). */
  async ratingSummary(orderIds: string[]): Promise<RatingSummary> {
    return this.orders.avgRatingForOrders(orderIds);
  }

  async getAny(orderId: string): Promise<OrderRecord> {
    const order = await this.orders.findById(orderId);
    if (!order) {
      throw new OrderNotFoundError();
    }
    return order;
  }

  /**
   * #34: the public "lacak pesanan" read. No auth, no depot scope — the token IS the
   * credential, which is exactly why `findByTrackingToken` answers from its own narrow
   * projection rather than `OrderRecord`.
   */
  async publicTracking(token: string): Promise<PublicTrackingRecord> {
    const tracking = await this.orders.findByTrackingToken(token);
    if (!tracking) {
      throw new OrderNotFoundError();
    }
    const waQris = await this.waQrisCard(token);
    return waQris ? { ...tracking, waQris } : tracking;
  }

  /**
   * HD-4: the pay card of a WhatsApp order to pay by QRIS while it still waits for its money:
   * CREATED, latest payment not PAID, and the depot has a QRIS. Any failed read leaves the card
   * off (never an error): the page still shows the status, and the WhatsApp reply carries the
   * total. Staff confirming the payment is what moves the order on, so a card shown a moment
   * after payment only offers a second receipt, which the upload route keeps as evidence.
   */
  private async waQrisCard(token: string): Promise<PublicTrackingRecord['waQris']> {
    try {
      const order = await this.orders.findTrackingSubject(token);
      if (
        !order?.depotId ||
        order.waPaymentMethod !== 'QRIS' ||
        order.status !== OrderStatus.CREATED
      ) {
        return undefined;
      }
      const [latest, qrisImageUrl] = await Promise.all([
        this.paymentsOfOrders.latestByOrder([order.orderId]).then((m) => m.get(order.orderId)),
        this.depotDirectory.qrisImageUrl(order.depotId),
      ]);
      if (latest?.status === 'PAID' || !qrisImageUrl) return undefined;
      // A receipt staff rejected (FAILED) is no receipt: the picker comes back for a new one.
      const proofSent = latest?.status === 'PENDING' && latest.hasProof === true;
      return { amount: order.total, qrisImageUrl, proofSent };
    } catch (error) {
      this.logger.warn(`QRIS card left off a tracking page: ${(error as Error).message}`);
      return undefined;
    }
  }

  /** HD-4: the order behind a tracking link, for payment-service's receipt upload. */
  async trackingSubject(token: string): Promise<TrackingSubject> {
    const subject = await this.orders.findTrackingSubject(token);
    if (!subject) {
      throw new OrderNotFoundError();
    }
    return subject;
  }

  /** BR-006: a customer may cancel only before a driver is assigned. */
  async cancel(
    customerId: string,
    orderId: string,
    reason?: string,
    authorization = '',
  ): Promise<OrderRecord> {
    const order = await this.getForCustomer(customerId, orderId);
    // K2.4: the status alone is not the window. A rescheduled order sits on PREPARING
    // again, and BR-006 would hand the customer back a right that ended when the goods
    // left the depot — releasing stock that has physically moved.
    if (!isCancellable(order.status) || hasBeenDispatched(order.history)) {
      throw new OrderNotCancellableError(order.status);
    }
    // K2.3: a cancelled order gives the money back — but the STATUS goes first now.
    //
    // The reversal used to run before the status write, failing closed. It lost every race
    // to anyone moving the order in between: staff advancing it to DRIVER_ASSIGNED made the
    // status write throw StaleOrderStatusError AFTER the payment had already been failed or
    // refunded — a live order with its money gone, and a refund that cannot be taken back.
    // The status write is the compare-and-set that decides whether the cancellation happens
    // at all, so it comes first, and it carries a PAYMENT_REVERSAL outbox row in the same
    // transaction: a cancelled order always owes the reversal, and the outbox retries it
    // until it lands. Through the shared write, which stays silent because the actor is the customer.
    const cancelled = await this.applyStatusNotifying(
      order,
      OrderStatus.CANCELLED,
      customerId,
      reason ?? null,
      authorization,
      undefined,
      undefined,
      undefined,
      OrderService.cancellationOutbox(order.id),
    );
    // Right now, on the request that earned it; a failure here leaves the row for the sweep.
    await this.outboxService.processForOrder(cancelled.id, authorization);
    await this.releaseStock(cancelled, authorization);
    // The customer's own cancel is silent to the customer, which left the depot preparing an
    // order that no longer existed. Fail-open like every notify: the order IS cancelled.
    await this.notifyDepotOfCancel(cancelled, authorization);
    return cancelled;
  }

  /** The depot's side of a customer cancel; same addressing as `notifyDepotOfOrder`. */
  private async notifyDepotOfCancel(order: OrderRecord, authorization: string): Promise<void> {
    if (!order.depotId) return;
    await this.notification.notify(
      'DEPOT_ORDER_CANCELLED',
      order.phone,
      {
        orderNumber: order.orderNumber,
        orderId: order.id,
        total: `Rp ${order.total.toLocaleString('id-ID')}`,
      },
      null,
      authorization,
      order.depotId,
    );
  }

  /**
   * FR-034: the PPN already inside `total` — what checkout records on the order, and what the
   * screen shows beside its total before the order exists. One function, so the figure the
   * customer reads and the figure that is stored cannot disagree. Prices shown to customers
   * include PPN, so this is carved OUT of the total, never added; no source, an unreadable rate
   * or a zero rate answers nothing rather than blocking or repricing anything.
   */
  async taxPreview(
    total: number,
    depotId?: string,
  ): Promise<{ amount: number; percent: number | null }> {
    const tax = this.taxRate ? await this.taxRate.current(depotId) : null;
    const amount =
      tax && tax.percent > 0 && total > 0 ? computePpn(total, tax.percent, true, tax.rounding) : 0;
    return { amount, percent: amount > 0 && tax ? tax.percent : null };
  }

  /**
   * A requested delivery instant, checked against the depot's slots (FR-036/FR-052). Returns
   * the instant and the slot label it starts, or throws the refusal that names the reason.
   */
  private async resolveSchedule(
    depotId: string | null,
    requested: string,
    express?: boolean,
    depot?: DepotLocation,
  ): Promise<{ at: Date; slot: string }> {
    if (express) throw new InvalidDeliveryScheduleError('EXPRESS');
    const at = new Date(requested);
    if (Number.isNaN(at.getTime())) throw new InvalidDeliveryScheduleError('NOT_A_DATE');
    const verdict = validateSchedule({
      at,
      slots: this.config.deliverySlots(depotId),
      now: new Date(),
    });
    if (!verdict.ok) throw new InvalidDeliveryScheduleError(verdict.reason);
    // The slots say WHEN in a day; whether the depot trades on that day is the depot's own
    // calendar. An unknown depot or an unreachable directory books the slot, as depotIsOpen does:
    // not knowing is not the same as knowing it is shut.
    if (await this.depotClosedOn(depotId, at, depot)) {
      throw new InvalidDeliveryScheduleError('CLOSED_DAY');
    }
    return { at, slot: verdict.slot };
  }

  /** Is this depot shut for the whole local day of `at` (holiday, or a non-trading weekday)? */
  private async depotClosedOn(
    depotId: string | null,
    at: Date,
    depot?: DepotLocation,
  ): Promise<boolean> {
    if (!depotId) return false;
    let found = depot;
    if (!found) {
      const depots = await this.depotDirectory.listActiveDepots();
      found = depots?.find((d) => d.id === depotId);
    }
    if (!found) return false;
    return isClosedOn(found.operatingHours, found.holidays, at, this.config.businessTimeZone);
  }

  /**
   * FR-052: the customer moves their own order to another slot.
   *
   * Allowed while the goods have not left the depot (the same window as cancelling), only for
   * a delivery that has a slot to move (express has none), and until two hours before the slot
   * it is currently booked for — the depot has already planned that morning. The new instant
   * passes the same checks checkout applies. The write is a compare-and-set on the status, so a
   * dispatch that lands between the read and the write wins and the move is refused.
   */
  async reschedule(
    customerId: string,
    orderId: string,
    requested: string,
    authorization = '',
  ): Promise<OrderRecord> {
    const order = await this.getForCustomer(customerId, orderId);
    if (order.isWalkIn || order.deliveryWindow === EXPRESS_WINDOW) {
      throw new OrderNotReschedulableError('EXPRESS');
    }
    if (order.isPickup) throw new PickupOrderFixedError();
    if (!isCancellable(order.status) || hasBeenDispatched(order.history)) {
      throw new OrderNotReschedulableError('STATUS');
    }
    if (
      order.scheduledFor &&
      order.scheduledFor.getTime() - Date.now() < RESCHEDULE_CUTOFF_MINUTES * 60_000
    ) {
      throw new OrderNotReschedulableError('TOO_LATE');
    }
    const next = await this.resolveSchedule(order.depotId, requested);
    let moved: OrderRecord;
    try {
      moved = await this.orders.rescheduleSlot(order.id, next.at, next.slot, [
        OrderStatus.CREATED,
        OrderStatus.CONFIRMED,
        OrderStatus.PREPARING,
      ]);
    } catch (error) {
      if (error instanceof StaleOrderStatusError) throw new OrderNotReschedulableError('STATUS');
      throw error;
    }
    await this.notifyDepotOfReschedule(moved, next.at, next.slot, authorization);
    return moved;
  }

  /**
   * The depot planned a morning around the old slot, so it is told the slot moved — addressed to
   * the DEPOT (no customer id: the buyer is not pushed their own change). Fail-open like every
   * notify: the order is already moved and a message that did not go must not undo it.
   */
  private async notifyDepotOfReschedule(
    order: OrderRecord,
    at: Date,
    slot: string,
    authorization: string,
  ): Promise<void> {
    if (!order.depotId) return;
    const day = new Intl.DateTimeFormat('id-ID', {
      weekday: 'long',
      day: 'numeric',
      month: 'short',
      timeZone: this.config.businessTimeZone,
    }).format(at);
    await this.notification.notify(
      'DEPOT_ORDER_RESCHEDULED',
      order.phone,
      { orderNumber: order.orderNumber, orderId: order.id, when: `${day}, ${slot}` },
      null,
      authorization,
      order.depotId,
    );
  }

  /**
   * Auto-cancels orders that never went anywhere, releasing the stock they held.
   * Admin-triggered sweep (mirrors loyalty/expire). Two windows, because the two cases
   * are not the same risk:
   *
   * - CREATED beyond `abandonMinutes` — an order that was placed but never confirmed.
   *   (M4-18: this is NOT an abandoned cart. A cart that was never checked out has no
   *   order row at all and is swept by nothing here.)
   *   PAY-1 (2026-12 audit): except one whose payment is PENDING with a receipt. That payer has
   *   paid and is waiting for staff to check it; see `ordersAwaitingStaff`.
   * - CONFIRMED / PREPARING beyond `stalledHours` — the depot accepted it and then
   *   nothing happened. These used to be swept by nothing at all, so an order that was
   *   never paid for held its reservation forever. The window is long and per-depot
   *   tunable precisely because a depot may legitimately be slow: payment here is direct
   *   to the depot, so "unpaid" is a normal state for a live order and is NOT the signal.
   *
   * Anything from DRIVER_ASSIGNED on is delivery-service's to close (a failed delivery
   * cancels its own order), so it is deliberately out of scope here.
   */
  async expireAbandoned(
    changedBy: string,
    authorization = '',
    olderThanMinutes?: number,
  ): Promise<AbandonedSweepResult> {
    const minutes = olderThanMinutes ?? this.config.abandonMinutes;
    const now = Date.now();
    const sweeps: { statuses: OrderStatus[]; before: Date; note: string; stalled?: boolean }[] = [
      {
        statuses: [OrderStatus.CREATED],
        before: new Date(now - minutes * 60_000),
        // The customer reads these notes on the order timeline, so they are in Indonesian.
        note: 'Dibatalkan otomatis: pesanan tidak dikonfirmasi dalam batas waktu.',
      },
      {
        statuses: [OrderStatus.CONFIRMED, OrderStatus.PREPARING],
        before: new Date(now - this.config.stalledHours * 3_600_000),
        note: 'Dibatalkan otomatis: pesanan tidak diproses depot dalam batas waktu.',
        stalled: true,
      },
    ];
    let cancelledCount = 0;
    let failedCount = 0;
    /*
     * Counted per SWEEP, not just in total, because the two mean opposite things about who
     * is at fault. A CREATED order swept after an hour is a customer who walked away — normal,
     * and nobody needs waking. A CONFIRMED/PREPARING order swept after a day is a DEPOT that
     * took the job and then stopped: the customer waited, the stock stayed reserved, and the
     * first anyone hears of it is the cancellation.
     *
     * Measured in production 2026-08-16: 4 of the 6 auto-cancellations that day were the
     * stalled kind. Nothing reported that, because both sweeps landed in one number.
     */
    const stalledDepots = new Set<string>();
    let stalledCount = 0;
    for (const sweep of sweeps) {
      const stale = await this.orders.findStaleIn(
        sweep.statuses,
        sweep.before,
        undefined,
        this.config.subscriptionSweepExempt,
      );
      // PAY-1: only the CREATED window. A stalled order was accepted by a depot, so somebody has
      // already looked at it; whatever its payment holds, payment-service keeps a receipt PENDING.
      const awaitingStaff = sweep.stalled ? new Set<string>() : await this.ordersAwaitingStaff(stale);
      for (const order of stale) {
        // PAY-1: payment-service could not say who has paid, so none of these may be cancelled.
        // Counted like any other order left live (J7): a round that did nothing is not a clean one.
        if (awaitingStaff === null) {
          failedCount += 1;
          continue;
        }
        if (awaitingStaff.has(order.id)) continue;
        let cancelled: OrderRecord;
        try {
          // W2: through the shared write, so the customer hears about a cancellation nobody
          // asked them about — the sweep used to take the order away in silence.
          //
          // K2.3: the status write comes first and carries the PAYMENT_REVERSAL outbox row
          // (see `cancel()`). An order somebody moved since we read it fails the
          // compare-and-set here — and now that is ALL it costs: nothing has been refunded,
          // and it is no longer allowed to abort the rest of the sweep.
          cancelled = await this.applyStatusNotifying(
            order,
            OrderStatus.CANCELLED,
            changedBy,
            // A pick-up that nobody collected is the customer's no-show, not a depot that
            // stalled; the timeline says which, because staff and customer both read it.
            order.isPickup && sweep.stalled
              ? 'Dibatalkan otomatis: pesanan ambil sendiri tidak diambil tepat waktu.'
              : sweep.note,
            authorization,
            undefined,
            undefined,
            undefined,
            // A pick-up that sat accepted for a day was never collected — or WAS collected and
            // simply never handed over in the console, in which case an automatic refund would tell
            // the customer their money is coming back for water they took. So a PAID one is parked
            // for HQ to decide (payment-service reads the same flag for the courier's held cash).
            OrderService.cancellationOutbox(order.id, order.isPickup && sweep.stalled === true),
          );
        } catch (error) {
          if (error instanceof StaleOrderStatusError) {
            this.logger.log(`Abandoned order ${order.id} skipped: it moved on since the sweep read it`);
            continue;
          }
          // J7: counted, not swallowed. A round that could settle nothing must not answer
          // with the same body as a round with nothing stale.
          failedCount += 1;
          this.logger.warn(
            `Abandoned order ${order.id} left live: could not be cancelled (${(error as Error).message})`,
          );
          continue;
        }
        await this.outboxService.processForOrder(cancelled.id, authorization);
        await this.releaseStock(cancelled, authorization);
        cancelledCount += 1;
        // Counted as a stalled depot only when a depot stalled. A pick-up nobody came for sat in
        // CONFIRMED because the CUSTOMER did not show, and an alert saying "the depot accepted
        // the order and then stopped working it" would be false and teach people to ignore it.
        if (sweep.stalled && !order.isPickup) {
          stalledCount += 1;
          if (order.depotId) stalledDepots.add(order.depotId);
        }
      }
    }
    /*
     * A depot that stops working its queue is an operational failure, and until now it
     * reached nobody: the sweep cancelled the order a day later and the only party told was
     * the customer, whose order was already gone. The depot never learned it had stalled,
     * so nothing changed and it stalled again.
     *
     * Raised only for the STALLED sweep. Abandoned checkouts are ordinary and alerting on
     * them would be a line people stop reading — the trap this repo has paid for twice.
     *
     * This says the queue was abandoned; it does not say why. That question needs the depot,
     * and this is what starts the conversation instead of the silence that was there before.
     */
    if (stalledCount > 0) {
      alertServerError({
        method: 'POST',
        path: 'orders/expire-abandoned#stalled-at-depot',
        status: 200,
        exception: new Error(
          `${stalledCount} pesanan dibatalkan otomatis karena macet di depot lebih dari ` +
            `${this.config.stalledHours} jam (depot: ${[...stalledDepots].join(', ') || 'tidak tercatat'}). ` +
            `Pelanggan sudah menunggu selama itu dan stoknya tertahan; depotnya menerima ` +
            `pesanan lalu berhenti mengerjakannya.`,
        ),
      });
    }
    return {
      cancelled: cancelledCount,
      stalled: stalledCount,
      failed: failedCount,
      ok: failedCount === 0 || cancelledCount > 0,
    };
  }

  /**
   * PAY-1 (2026-12 audit): the stale CREATED orders the sweep must leave alone because their
   * payer has already paid. The latest payment is PENDING and carries a receipt: the money has
   * probably reached the depot, and cancelling the order would leave it there with no order, no
   * refund and no flag. They stay CREATED, stock held, until staff confirm or reject the payment;
   * after a rejection the payment is FAILED and the next round cancels the order as before.
   *
   * An order row says nothing about how it is paid (`paymentMethod` lives on imported sales only),
   * so every candidate is looked up: no payment row, a cash payment and a payment without a
   * receipt are all answered "not held" and cancelled as they always were.
   *
   * Fails CLOSED. Returns null when payment-service cannot answer, and the caller then leaves every
   * candidate live: not being able to tell is not evidence that nobody paid. Cash orders wait one
   * round with the rest, because there is no telling them apart without that same answer.
   *
   * ponytail: held orders stay candidates every round and the read is the oldest 500, so 500
   * unattended ones would starve the sweep; add paging to `findStaleIn` if that ever shows.
   */
  private async ordersAwaitingStaff(stale: OrderRecord[]): Promise<Set<string> | null> {
    if (stale.length === 0) return new Set();
    let latest: Map<string, OrderPaymentRow>;
    try {
      latest = await this.paymentsOfOrders.latestByOrder(stale.map((o) => o.id));
    } catch (error) {
      this.logger.warn(
        `Abandoned-order sweep left ${stale.length} order(s) live: payment-service could not say whether they were paid (${(error as Error).message})`,
      );
      return null;
    }
    const held = new Set<string>();
    for (const order of stale) {
      const payment = latest.get(order.id);
      if (payment?.status === 'PENDING' && payment.hasProof) held.add(order.id);
    }
    if (held.size > 0) {
      this.logger.log(
        `Abandoned-order sweep left ${held.size} order(s) live: their payment holds a receipt waiting for staff`,
      );
    }
    return held;
  }

  /**
   * Credits a completed order to the fulfilling depot's franchise owner (design 6a).
   * A missing depot or a known HKP depot has no franchise credit. An unavailable owner
   * lookup or failed payout leaves the completion outbox row pending for retry.
   */
  private async postFranchiseRevenue(orderId: string, _authorization: string): Promise<void> {
    const order = await this.getAny(orderId);
    if (!order.depotId || !(order.total > 0)) return;
    // The split that applied when the order COMPLETED, not whatever HQ has set by the time an
    // outbox retry gets here: the agreement at the moment of the sale is the one being paid.
    const completedAt = order.status === OrderStatus.COMPLETED ? order.statusChangedAt : new Date();
    const ownership = await this.depotDirectory.findOwner(order.depotId, completedAt);
    if (!ownership) throw new Error(`Depot ownership unavailable for order ${orderId}`);
    const franchiseOwnerId = ownership.ownerId;
    if (!franchiseOwnerId || ownership.owners.length === 0) {
      // An HKP depot has no owner by design; a WARALABA one without an owner means this
      // order's revenue and HQ's commission are booked for nobody. Never fail silently.
      if (ownership.ownershipType === 'WARALABA') {
        this.logger.error(
          `Franchise depot ${order.depotId} has no owner: revenue for order ${order.orderNumber} was not booked to any ledger.`,
        );
        throw new Error(`Franchise depot ${order.depotId} has no owner`);
      }
      return;
    }
    const posted = await this.franchiseRevenue.orderCompleted({
      orderId: order.id,
      orderNumber: order.orderNumber,
      franchiseOwnerId,
      owners: ownership.owners,
      depotId: order.depotId,
      amountIdr: order.total,
      // Goods only, before discount: the commission base. `order.total` still carries ongkir
      // and the discount, and it stays the amount the owner is credited.
      commissionBaseIdr: order.subtotal,
      // The real completion time. `new Date()` here was the moment of the push, so an outbox retry
      // after midnight on the last day of a month booked the sale into the wrong WIB month.
      completedAt: completedAt.toISOString(),
    });
    if (!posted) throw new Error(`Franchise revenue unverified for order ${orderId}`);

    /*
     * A counter sale voided while this push was in flight: the guard at the top of the outbox
     * delivery had already passed, and the void's own reversal found nothing to back out
     * because this credit had not landed yet. Reverse it now that it has.
     */
    const after = await this.orders.findById(orderId);
    if (posted && after?.status === OrderStatus.VOIDED) {
      await this.franchiseRevenue.orderVoided(orderId, after.voidReason ?? 'Penjualan dibatalkan');
    }

    /*
     * A franchise depot taking a 0% commission.
     *
     * `payout.service.ts:179` is `(await this.schemes.currentForDepot(depotId))?.pct ?? 0`, so
     * a WARALABA depot with no `commission_schemes` row accrues nothing for HQ — and the
     * ledger BALANCES, the statement PRINTS, and every number reconciles. That is what makes
     * it dangerous: there is no broken thing to notice, only money that never arrived.
     *
     * This is the ownerId guard six lines above, applied to the other half of the same
     * question. That one asks "is there a ledger to credit"; this one asks "is there a rate to
     * credit it at". A 0% HQ entered on purpose is a rate (`schemeSet`), and it is quiet:
     * a new franchise can run at 0% until its agreement names a number.
     *
     * `null` means the push did not land — the path fails OPEN, and payout being down is an
     * outage, not a commission finding. Only a real, measured 0 is reported.
     *
     * alertServerError, not logger.error: ops runs Prometheus and no log aggregation, so the
     * ownerId guard's own `logger.error` lands somewhere nobody reads. Repeating that would
     * ship a second silent failure to watch the first one.
     *
     * Once per depot per WIB day, and it names the depot and the screen that fixes it. Per
     * order it sent 30 identical messages in two days (1-2 Dec, BKS-JATIWARINGIN), the
     * depot id was a UUID the redactor blanks, and nothing said where the rate is set: a
     * page nobody can act on, burying the one real 503 between them.
     *
     * "Once" is asked of the database, not of this process: only the depot's FIRST completed
     * order of the WIB day alerts. A per-process map forgot on every restart, and every deploy
     * restarts this service: 4 Dec it paged 08:33 and again 09:27 WIB, the 08:56 deploy between.
     */
    if (ownership.ownershipType === 'WARALABA' && posted.commissionPct === 0 && !posted.schemeSet) {
      const tz = this.config.businessTimeZone;
      const dayStart = dayStartUtc(localDayKey(completedAt, tz), tz);
      // Fails open: an unanswered "already alerted?" pages twice rather than re-push the revenue.
      const alertedToday = await this.orders
        .completedEarlier(order.depotId, dayStart, completedAt, order.id)
        .catch(() => false);
      if (alertedToday) return;
      const depotName =
        (await this.depotDirectory.listContacts().catch(() => null))?.find((d) => d.id === order.depotId)
          ?.name ?? order.depotId;
      alertServerError({
        method: 'POST',
        path: 'payout/revenue/internal',
        status: 200,
        exception: new Error(
          `Depot waralaba ${depotName} tidak punya commission_schemes: order ${order.orderNumber} ` +
            'membukukan komisi HQ 0% (tagihan mitra ikut kosong). Isi persentasenya (0 bila memang 0%) di ' +
            'HQ > Rekonsiliasi keuangan > Skema komisi (/hq/forms/commission). Alert ini muncul sekali ' +
            'per depot per hari.',
        ),
      });
    }
  }

  /**
   * Everything a completed order sets in motion. Every step is fail-open (a downstream
   * outage never blocks completion) and idempotent downstream, keyed by order id.
   *
   * A walk-in sale reaches this the same way a delivered order does, minus the four
   * identity-bound effects: an anonymous counter sale has no customer to give points to,
   * refer, or message. Stock, demand history and franchise revenue are NOT skipped — those
   * happened for real regardless of who bought.
   */
  private async runCompletion(updated: OrderRecord, authorization: string): Promise<void> {
    // H-10: the four effects that MOVE MONEY OR STOCK are already owed durably by the
    // time we get here — they were written into the outbox in the same transaction as the
    // status change. Delivering them now keeps the happy path instant; anything that fails
    // stays PENDING for the sweep instead of vanishing into a swallowed catch.
    await this.outboxService.processForOrder(updated.id, authorization);

    // Everything below is best-effort by design and stays that way: a missed
    // recommendation or forecast row costs nobody money. (The points notification moved
    // into the LOYALTY_AWARD handler — it is the award that knows what to announce, and
    // it has to announce it whether the award landed now or on a later sweep.)
    // Feeds the recommendation-service read model (co-buy/reorder/trending).
    // Belt-and-suspenders: the adapter is already fail-open, but never let a bug
    // there escape and block completion.
    await this.recommendation.recordCompleted(updated).catch(() => {});
    // Feeds forecast-service's per-product/per-depot demand history. Same fail-open
    // guard as above — the adapter never throws, but never let a bug there block completion.
    await this.forecastCoordination.ingestCompletedOrder(updated).catch(() => {});
  }

  /**
   * What a completing order owes, as outbox rows (H-10).
   *
   * Computed from the order rather than from live lookups so it can be written inside the
   * status transaction. An anonymous counter sale earns nothing identity-bound; an
   * unrouted order has no depot to consume from and no owner to credit.
   */
  private static completionOutbox(order: OrderRecord): OutboxWrite[] {
    return OrderService.completionTopics(
      order.customerId,
      order.depotId,
      galonQuantity(order.items),
    ).map((topic) => ({
      topic,
      orderId: order.id,
    }));
  }

  /**
   * Which effects a completing order owes. An anonymous counter sale earns nothing
   * identity-bound; an unrouted order has no depot to consume from and no owner to credit.
   */
  private static completionTopics(
    customerId: string,
    depotId: string | null,
    gallons: number,
  ): OutboxTopic[] {
    const topics: OutboxTopic[] = [];
    if (customerId !== ANONYMOUS_CUSTOMER_ID) {
      topics.push('LOYALTY_AWARD', 'REFERRAL_QUALIFY');
    }
    if (depotId) {
      topics.push('INVENTORY_CONSUME', 'FRANCHISE_REVENUE');
      // I1: only an order that actually carried gallons out owes a deposit booking, and it
      // owes it whether or not anybody is named on it — an anonymous counter sale still
      // takes the empties off the depot's shelf. No depot means no ledger to write to.
      if (gallons > 0) topics.push('GALLON_ISSUE');
    }
    return topics;
  }

  /**
   * Reserves the depot's stock, then writes the order — the one order-creating step every
   * path shares (checkout, scheduled subscription runs, counter sales).
   *
   * Reserving first is deliberate: a shortfall must reject before any row exists. What was
   * missing is the other half — a create that throws (a DB blip, a constraint) left the hold
   * standing with no order to ever release it, so the depot silently lost that stock until
   * opname. The compensating release only ever undoes a hold this call itself placed.
   */
  /**
   * Item 5 (#11): "pelanggan baru" means no active or completed order yet, anywhere. A
   * customer we cannot look up, and the anonymous counter buyer, are treated as NOT new: a
   * first-order discount handed to a repeat customer by mistake costs more than one withheld
   * from a new customer by a failed read.
   */
  /**
   * Whether this cashier has already given the first-order promo to as many buyers today as the
   * depot allows. Fails CLOSED like `isFirstOrder`: if today's count cannot be read the promo is
   * withheld, never handed out unchecked — the sale itself is not blocked either way.
   * No cashier named (an internal caller) means no ceiling to apply.
   */
  private async counterFirstOrderCapReached(depotId: string, cashierId?: string): Promise<boolean> {
    if (!cashierId) return false;
    try {
      const tz = this.config.businessTimeZone;
      const now = new Date();
      const rows = await this.orders.firstTimeBuyersByCashier(depotId, {
        from: dayStartUtc(localDayKey(now, tz), tz),
        to: new Date(now.getTime() + 1000),
      });
      const served = rows.find((r) => r.cashierId === cashierId)?.count ?? 0;
      return served >= this.config.counterFirstOrderDailyCap(depotId);
    } catch {
      return true;
    }
  }

  private async isFirstOrder(customerId: string): Promise<boolean> {
    if (customerId === ANONYMOUS_CUSTOMER_ID) return false;
    try {
      return (await this.orders.customerLifetime(customerId)).orderCount === 0;
    } catch {
      return false;
    }
  }

  /**
   * Item 5 (#11): turns the gifts promo-service earned into order rows. Free (price 0), at the
   * depot's own product data; a product that cannot be read or sold is simply left out, since
   * a gift is a bonus and never a reason to fail a checkout. The audit value is what the gift
   * would have cost at the depot's price. Gifts are not counted for delivery: the fee is
   * decided from the goods the customer pays for (and BOGO units), before gifts are known.
   */
  private async buildPromoGifts(
    depotId: string,
    gifts: AutoApplyGift[],
  ): Promise<PromoGifts> {
    const byProduct = new Map<string, number>();
    const byRuleAndProduct = new Map<string, { promoRuleId: string; productId: string; quantity: number }>();
    for (const g of gifts) {
      byProduct.set(g.productId, (byProduct.get(g.productId) ?? 0) + g.quantity);
      const key = `${g.promoRuleId}:${g.productId}`;
      const entry = byRuleAndProduct.get(key) ?? { promoRuleId: g.promoRuleId, productId: g.productId, quantity: 0 };
      entry.quantity += g.quantity;
      byRuleAndProduct.set(key, entry);
    }
    const items: CreateOrderItemData[] = [];
    const unitPriceOf = new Map<string, number>();
    for (const [productId, quantity] of byProduct) {
      try {
        const priced = await this.priceLines(depotId, [{ productId, quantity }]);
        const row = priced.items[0];
        unitPriceOf.set(productId, row.unitPrice);
        items.push({ ...row, unitPrice: 0, quantity, lineTotal: 0 });
      } catch {
        // Unreadable or not for sale: no gift.
      }
    }
    const audit = [...byRuleAndProduct.values()]
      .filter((e) => unitPriceOf.has(e.productId))
      .map((e) => ({
        promoRuleId: e.promoRuleId,
        productId: e.productId,
        value: money((unitPriceOf.get(e.productId) as number) * e.quantity),
      }));
    return { items, audit, value: audit.reduce((sum, a) => sum + a.value, 0) };
  }

  /**
   * Item 5 (#11): reserve and create with the gifts on the order, or without them if their
   * stock is what is short. The reserve is the first thing `reserveThenCreate` does, before
   * any voucher burn or row, so a shortfall leaves nothing behind and the retry is clean. If
   * the order cannot be filled even without the gifts the original error surfaces.
   */
  private async reserveThenCreateWithGifts(
    depotId: string,
    data: Omit<CreateOrderData, 'id'>,
    gifts: CreateOrderItemData[],
    authorization: string,
    voucher?: VoucherBurn,
    replay?: () => Promise<OrderRecord | null>,
  ): Promise<{ order: OrderRecord; gifts: CreateOrderItemData[] }> {
    if (gifts.length > 0) {
      try {
        const order = await this.reserveThenCreate(
          depotId,
          { ...data, items: [...data.items, ...gifts] },
          authorization,
          voucher,
          replay,
        );
        return { order, gifts };
      } catch (error) {
        if (!(error instanceof InsufficientStockError)) throw error;
      }
    }
    return {
      order: await this.reserveThenCreate(depotId, data, authorization, voucher, replay),
      gifts: [],
    };
  }

  /**
   * Reserve stock, burn the voucher, then write the order — in that order, and all three
   * abort the checkout if they fail.
   *
   * B-6: the voucher used to be redeemed AFTER the order was created, fail-open, with the
   * discount already applied to the stored total. A failed burn therefore gave the
   * customer the discount and left the voucher live and reusable, with a comment saying
   * "a failure here never unwinds a placed order". Fail-open is the wrong default when
   * the step that failed is the one that makes the discount legitimate.
   *
   * The order id is generated here rather than by the database, which is what makes the
   * correct order possible: the redemption can be keyed to the order before the order row
   * exists. If the burn or the write then fails, the stock and the voucher are both handed
   * back (K2.5, CHK-1).
   *
   * `replay` finds the order an earlier attempt with this key already placed, for the two
   * places below where a lost race is answered with the winner. It defaults to the buyer-keyed
   * lookup checkout uses; a counter sale passes its own (WALK-1).
   */
  private async reserveThenCreate(
    depotId: string,
    data: Omit<CreateOrderData, 'id'>,
    authorization: string,
    voucher?: VoucherBurn,
    replay: () => Promise<OrderRecord | null> = () =>
      this.findReplay(data.customerId, data.idempotencyKey),
  ): Promise<OrderRecord> {
    const id = randomUUID();
    const lines = stockLinesFor(data.items);
    try {
      await this.inventory.reserve(depotId, id, lines, authorization);
    } catch (error) {
      /*
       * The second tap of a double-tapped Bayar lands here when the first one has already
       * taken the stock: the customer would be told "stok habis" for an order that exists.
       * Nothing was held under this attempt's id, so there is nothing to hand back — only
       * the winner to answer with.
       */
      const winner = await replay();
      if (winner) return winner;
      throw error;
    }
    let burned = false;
    try {
      if (voucher) {
        await voucher.burn(id);
        burned = true;
      }
      return await this.orders.create({
        ...data,
        id,
        // The outbox rows are built before the id exists (it is generated here so stock can
        // be reserved against it); stamp them now so they point at the order they belong to.
        ...(data.outbox ? { outbox: data.outbox.map((m) => ({ ...m, orderId: id })) } : {}),
      });
    } catch (error) {
      // Fail-open like every other inventory call: what the caller must see is why the
      // order could not be written, never a release that also failed on the way out.
      await this.inventory
        .release(depotId, id, lines, authorization)
        .catch((err: Error) =>
          this.logger.warn(`Hold checkout ${id}@${depotId} tidak terlepas: ${err.message}`),
        );
      /*
       * K2.5: the same is true of the voucher, and for far longer. The burn happens BEFORE
       * the row is written (B-6, deliberately: a burn that fails must abort the checkout
       * rather than hand out an unpaid discount) against an id generated here so stock
       * could be held. When the write loses the unique-index race — a double-tapped Bayar
       * — that id never becomes an order, and the redemption against it stood anyway: the
       * voucher spent on an order number that does not exist, invisible to the customer
       * and to support alike.
       *
       * `release` fails OPEN, exactly as it does on a counter void: what the caller must
       * see is why their checkout failed, never a second failure on the way out.
       *
       * CHK-1: released whenever a burn was ATTEMPTED, not only when it answered. A redeem
       * that timed out on this side may still have committed in promo-service, and that
       * redemption is just as orphaned. Safe when nothing was burned: the release is keyed
       * by this attempt's own fresh id, so it is a no-op there and can never hand back
       * another attempt's (the winner's) redemption. A redeem still running inside
       * promo-service when this release lands would commit after it, so the release names
       * the voucher it tried: finding nothing yet, promo-service keeps this id's slot and
       * the late redeem burns nothing.
       */
      if (voucher) {
        await this.promo
          .release(id, { code: voucher.code, customerId: voucher.customerId })
          .catch(() => {});
      }
      // B-13, the in-flight half: two taps got past the pre-check together and the unique
      // index picked a winner. The loser has just handed its stock back and now answers
      // with the winner's order — one order, one hold, which is what the customer expects
      // from pressing a button twice.
      // Also the burn that failed because the winner already spent the voucher: a loser whose
      // error is anything but the unique violation still owes the customer the winner's order.
      if (error instanceof DuplicateCheckoutError || !burned) {
        const winner = await replay();
        if (winner) {
          return winner;
        }
      }
      throw error;
    }
  }

  /**
   * The order a previous attempt with this key already placed, or null (B-13). The loser of
   * an in-flight race burned a voucher use against an order id that will never exist;
   * `reserveThenCreate` hands that redemption back (K2.5).
   */
  private async findReplay(
    customerId: string,
    idempotencyKey: string | null | undefined,
  ): Promise<OrderRecord | null> {
    return idempotencyKey ? this.orders.findByIdempotencyKey(customerId, idempotencyKey) : null;
  }

  /** Blank, whitespace or absent all mean "no key" — and NULL never collides in the index. */
  /**
   * C12 · what the counter basket actually costs — the ONE function both the quote and the
   * sale go through.
   *
   * The cashier screen used to add up shelf prices itself while the server applied tier,
   * agen and voucher on top, so three different numbers reached three different places:
   * the cash-short guard used the screen's total (an agen handing over exact money was
   * refused by the till), the change on screen differed from the change on the receipt, and
   * a cashier who trusted the screen collected more than was recorded — a phantom surplus
   * at shift close.
   *
   * Extracted rather than copied on purpose. A second implementation of this is the same
   * bug again with an extra place to forget.
   *
   * Identity is an INPUT here, never something this resolves. `resolveByPhone` mints an
   * account, so a quote that took a phone number would print a customer on every keystroke
   * — people who never bought anything, in the broadcast audience, who will never turn the
   * opt-out off because nobody is behind them. The cashier identifies the buyer with a
   * deliberate tap instead; see the `identify` route.
   */
  /**
   * C12: the quote route's entry. Prices the basket for whoever the cashier has (or has
   * not) identified — an anonymous basket gets depot prices and no discount layer, which is
   * the honest answer rather than a guess at who is standing there.
   */
  async quoteCounterBasket(
    customerId: string | null,
    depotId: string,
    lines: { productId: string; quantity: number }[],
    voucherCode: string | null,
    authorization = '',
    /**
     * C11: the cashier ticked "antar". The quote has to know, because the fee is part of
     * what the buyer is about to be asked for — quoting a pick-up total and then charging a
     * delivery one is how a till loses the difference.
     */
    wantsDelivery = false,
    /** Who is at the till: the first-order daily ceiling is per cashier, and the quote must
     *  apply the same one the sale will. */
    cashierId?: string,
  ): Promise<CounterBasketQuote> {
    if (lines.length === 0) throw new EmptyCartError();
    void authorization;
    // Refused HERE as well as at the sale, and deliberately with the same error: a cashier
    // who can get a delivery quote but not a delivery sale has been told the depot offers
    // something it does not, with a customer standing in front of them.
    if (wantsDelivery && !this.config.counterDelivery(depotId)) {
      throw new CounterDeliveryUnavailableError();
    }
    // I-3: one call now covers both the item-level price and the shipping fee (see
    // `priceCounterBasket`'s doc) — this used to be a second, independent quote via
    // `counterShippingFee`.
    return this.priceCounterBasket(
      customerId ?? ANONYMOUS_CUSTOMER_ID,
      depotId,
      lines,
      voucherCode,
      wantsDelivery,
      cashierId,
    );
  }

  /**
   * Puts each order's cashier note on it - for the people allowed to ring up a counter sale
   * and nobody else.
   *
   * The note is about the buyer ("bayar sisanya besok"), so it is not part of `OrderRecord`,
   * which customer routes return as-is. Staff routes call this instead. A caller without
   * `walkInSale` (a courier reading the depot's queue, anyone else) gets the orders back
   * untouched, and the lookup is not even made.
   */
  async attachCounterNotes<T extends { id: string }>(
    user: AuthenticatedUser,
    orders: readonly T[],
  ): Promise<(T & { counterNote?: string })[]> {
    if (orders.length === 0 || !can('walkInSale', user.role, user.depotId ? [user.depotId] : undefined)) {
      return [...orders];
    }
    const notes = await this.orders.counterNotesFor(orders.map((o) => o.id));
    return orders.map((o) => {
      const note = notes.get(o.id);
      return note ? { ...o, counterNote: note } : { ...o };
    });
  }

  /**
   * A cashier's own tally since their shift opened: how many sales and how much, all payment
   * methods together.
   *
   * Deliberately NOT the drawer: no cash/non-cash split and no "should be in the till". The
   * close counts the drawer blind — the cashier enters what they counted and the server knows
   * what it should hold — and a number that revealed the second would let a short drawer be
   * counted into balance. Voids are already excluded by the report query.
   */
  async counterShiftSummary(
    user: AuthenticatedUser,
    depotId: string,
    from: Date,
    now: Date = new Date(),
  ): Promise<{ orderCount: number; revenueIdr: number }> {
    assertDepotAccess(user, depotId);
    // `to` is exclusive in the report query; a second of slack keeps a sale rung this instant.
    const rows = await this.orders.cashierSalesForDepot(depotId, {
      from,
      to: new Date(now.getTime() + 1000),
    });
    const mine = rows.find((r) => r.cashierId === user.sub);
    return { orderCount: mine?.orderCount ?? 0, revenueIdr: mine?.revenue ?? 0 };
  }

  /**
   * C12: resolve a counter buyer by phone, because the cashier asked for it.
   *
   * The one place in the counter flow that may mint an account, and it only runs on a
   * deliberate tap. Returns the same shape the screen needs to show who it found.
   */
  async identifyCounterBuyer(
    depotId: string,
    phone: string,
    name: string | null,
    authorization = '',
  ): Promise<{ customerId: string }> {
    void authorization;
    // Returns the id and nothing else on purpose: the screen re-quotes with it, and the
    // quote is where tier, agen and voucher are decided. Reporting a rate here as well
    // would be a second opinion on the same question.
    return {
      customerId: await this.resolveCounterBuyer({
        depotId,
        customerPhone: phone,
        customerName: name,
      } as WalkInSaleInput),
    };
  }

  /**
   * C11 + I-3 (promo-order-integration review #2): prices a counter basket AND, in the same
   * pass, the delivery fee for it — one `priceLines` call, one `promoAutoApply.quote()` call.
   *
   * This used to be two independent methods (`counterShippingFee` + `priceCounterBasket`),
   * each re-fetching the same depot's lines and re-running the same promo quote: a leftover
   * from before Fix 4 (free galons pay delivery) existed, when the shipping math did not yet
   * need the item-level promo result. A fail-open timeout on ONE of the two calls but not the
   * other could make the billed delivery fee disagree with the item-level promo the order was
   * actually built from. There is now exactly one `quote()` call to disagree with itself.
   *
   * Shipping is read through the depot directory and FAIL-CLOSED when `wantsDelivery` —
   * quoting a delivery fee for a depot nobody could reach would be inventing a price at the
   * till, with the buyer standing there. A pick-up skips the directory call entirely, exactly
   * as before.
   *
   * TRAP: ongkir must never be smuggled in as a product line — `resellerDiscountFor` cuts
   * every galon line down to `flatGallonPriceIdr`, so an ongkir hidden as a galon would be
   * discounted to Rp5.000 for an agen and would report as goods sold rather than as delivery.
   */
  async priceCounterBasket(
    customerId: string,
    depotId: string,
    lines: { productId: string; quantity: number }[],
    voucherCodeInput?: string | null,
    /** C11: the cashier ticked "antar" — present only to decide whether a shipping fee is
     *  charged at all. The fee itself is computed below, from the SAME promo quote the
     *  item-level pricing uses. */
    wantsDelivery = false,
    /** The cashier ringing this up, for the daily first-order ceiling. Absent = not capped. */
    cashierId?: string,
  ): Promise<CounterBasketQuote> {
    // HD-14 (owner decision #28): the counter stops selling during a hold, like online orders.
    // Both the quote and the sale price through here, so neither can pass. Fails CLOSED (an
    // unreadable directory refuses), like the cashier-shift check.
    await this.assertDepotSelling(depotId);
    const {
      items: pricedItems,
      tierPricedTotal,
      tieredProductIds,
      categoryIdByProductId,
      normalUnitPrices,
      catalogFallback,
    } = await this.priceLines(depotId, lines);
    // Item 5 fase 1: auto-apply promo rules for the counter channel, computed BEFORE
    // membership/voucher discounting (same ordering as the app checkout path — see Plan 2's
    // Global Constraints). `channel: 'COUNTER'` is how a Senin-Optimis-style counter-only
    // rule distinguishes itself from an app order. ONE call for both the item-level discount
    // below and the shipping-fee math (Fix I-3) — see the method doc.
    //
    // An agen pays the agen price and gets no promo (owner decision 2026-12-30), so who is buying is
    // settled first. Fails CLOSED: a person is standing at the till and can be asked to retry.
    const reseller =
      customerId === ANONYMOUS_CUSTOMER_ID ? null : await this.resellerDiscount.getFor(customerId);
    const isAgen = resellerApplies(reseller, depotId);
    const isNewBuyer = !isAgen && (await this.isFirstOrder(customerId));
    const firstOrderCapped = isNewBuyer && (await this.counterFirstOrderCapReached(depotId, cashierId));
    // A buyer over the cashier's daily ceiling is still served — just without the promo that
    // is only for new customers. Quote and sale both pass through here, so they cannot differ.
    const firstOrder = isNewBuyer && !firstOrderCapped;
    // One promo per order: a voucher the buyer hands over replaces the automatic promos. The till
    // shows this very quote, so it needs no flag from the client the way checkout does.
    const voucherCode = voucherCodeInput?.trim().toUpperCase() || null;
    const promoQuote = voucherCode || isAgen
      ? NO_PROMO
      : await this.promoAutoApply.quote(
          depotId,
          'COUNTER',
          // The promo competes against the depot's dynamic price (cheapest wins, never stacked):
          // it is judged from the normal price and must beat `currentPrice` to count.
          pricedItems.map((i, idx) =>
            promoQuoteLine(i, normalUnitPrices[idx], categoryIdByProductId.get(i.productId) ?? null, tieredProductIds.has(i.productId)),
          ),
          firstOrder,
        );
    // Read before the promo is chosen: what an ongkir promo is worth depends on the depot's fee.
    const depot = wantsDelivery
      ? (await this.depotDirectory.listActiveDepots())?.find((d) => d.id === depotId)
      : null;
    if (depot === undefined) throw new DepotUnavailableError();
    const offeredGifts = await this.buildPromoGifts(depotId, promoQuote.gifts ?? []);
    const {
      base,
      items,
      subtotal,
      appliedLines,
      quote: autoPromoQuote,
    } = applyOnePromo(
      { items: pricedItems, normalUnitPrices, tieredProductIds },
      promoQuote,
      { deliveryFee: depot?.deliveryFee ?? 0, giftValue: offeredGifts.value },
      voucherCode !== null,
    );
    const voucherLines = voucherLinesFor(items, categoryIdByProductId);
    const promoOrderDiscount = autoPromoQuote.orderDiscountAmount ?? 0;
    const promoGifts = autoPromoQuote.gifts?.length ? offeredGifts : NO_GIFTS;

    let shippingFee = 0;
    let shippingAppliedRuleId: string | null = null;
    let shippingFeeOverride: number | null = null;
    let originalShippingFee = 0;
    let shippingSaved = 0;
    if (depot) {
      // W5: the app checkout refuses a cart under the depot's minimum; the counter never did, so
      // a Rp8.000 antar went out on a Rp16.000 ongkir. Same basis as checkout (Fix 6): the
      // PRE-promo subtotal. Pick-up is not a delivery and is never held to it.
      if (depot.minOrderAmount !== null && base.subtotal < depot.minOrderAmount) {
        throw new CounterBelowMinimumError(depot.minOrderAmount);
      }
      originalShippingFee = depot.deliveryFee;
      shippingAppliedRuleId = autoPromoQuote.shippingAppliedRuleId;
      shippingFeeOverride = autoPromoQuote.shippingFeeOverride;
      // Fix 4: free galons pay delivery too (owner decision — a free BOGO galon still takes a
      // seat on the truck). `items` above already carries any BOGO free units from the SAME
      // quote, so no second application is needed to count them.
      // Fix 3: never let a SHIPPING_DISCOUNT override RAISE the fee above the depot's own —
      // promo-service has no way to guard this itself, since it never learns the depot's rate.
      const perGalonFee =
        shippingFeeOverride != null ? Math.min(shippingFeeOverride, depot.deliveryFee) : depot.deliveryFee;
      shippingFee = money(perGalonFee * galonQuantity(items));
      shippingSaved = money((depot.deliveryFee - perGalonFee) * galonQuantity(items));
    }

    const { discount: personalDiscount, shippingDiscount, agen } = await this.counterDiscount(
      customerId,
      depotId,
      subtotal,
      shippingFee,
      voucherCode,
      items,
      tieredProductIds,
      tierPricedTotal,
      voucherLines,
      reseller,
    );
    // The order discount is the till's too, and applies to a walk-in with no account as well.
    // W2: the shipping part rides on top of the goods ceiling, capped by the fee in counterDiscount.
    const discount = money(
      Math.min(subtotal, personalDiscount + promoOrderDiscount) + shippingDiscount,
    );
    return {
      items,
      subtotal,
      discount,
      // C11: the same arithmetic the sale does. `redeem` computes
      // `money(subtotal + shippingFee - discount)` for the order it creates, and this used to
      // leave the fee out — so a quoted counter delivery under-collected by exactly the ongkir.
      total: money(subtotal + shippingFee - discount),
      shippingFee,
      voucherCode,
      catalogFallback,
      promoUnavailable: autoPromoQuote.unavailable === true,
      agen,
      appliedLines,
      voucherLines,
      promoGifts,
      promoOrderDiscount,
      orderDiscountRuleId: autoPromoQuote.orderDiscountRuleId ?? null,
      firstOrder,
      firstOrderCapped,
      appliedPromos: summarizeAppliedPromos({
        appliedLines,
        orderDiscount: { ruleId: autoPromoQuote.orderDiscountRuleId ?? null, amount: promoOrderDiscount },
        shipping: { ruleId: shippingAppliedRuleId, saved: shippingSaved },
        gifts: promoGifts.audit,
        ruleNames: autoPromoQuote.ruleNames ?? {},
      }),
      shippingAppliedRuleId,
      shippingFeeOverride,
      originalShippingFee,
    };
  }

  /**
   * W14: buyer, delivery and voucher must match too, not only the lines — adding a phone, a
   * voucher or an address after a timeout is a different sale, not a retry of the first.
   * ponytail: the voucher is not stored on the order, so "voucher added" is read as a voucher
   * on the retry against an order that carries no discount at all; add a column if that misses.
   */
  private static sameCounterSale(
    order: OrderRecord,
    input: WalkInSaleInput,
    customerId: string,
  ): boolean {
    if (order.customerId !== customerId) return false;
    const delivered = order.addressLine !== COUNTER_PICKUP_ADDRESS;
    if (delivered !== !!input.deliveryAddress) return false;
    if (input.deliveryAddress && order.addressLine !== input.deliveryAddress.addressLine) {
      return false;
    }
    return !(input.voucherCode?.trim() && order.discount === 0);
  }

  /**
   * C8: does this basket match the sale that key already produced?
   *
   * Compared as a multiset of (product, quantity): line ORDER is not part of what the
   * cashier sold, so reordering the same goods is still the same sale.
   */
  private static sameBasket(
    order: OrderRecord,
    lines: { productId: string; quantity: number }[],
  ): boolean {
    // W3: a promo GIFT row is free and may be another product than anything on the till, so the
    // paid-sibling rule below cannot see it. A free row the cashier never sent is not part of
    // what was rung up.
    const sent = new Set(lines.map((l) => l.productId));
    order = {
      ...order,
      items: order.items.filter((i) => i.unitPrice > 0 || sent.has(i.productId)),
    };
    const key = (rows: { productId: string; quantity: number }[]) =>
      rows
        .map((r) => `${r.productId}:${r.quantity}`)
        .sort()
        .join('|');
    return key(OrderService.collapsePromoFreeRows(order.items)) === key(lines);
  }

  /**
   * C8 fix: undoes the paid+free split `applyPromoQuote` makes for a BUY_X_GET_Y match, so
   * `sameBasket` compares against what the cashier's ORIGINAL `input.lines` actually looked
   * like. Without this, a BOGO-matched order's STORED `items` carries an extra free row the
   * retry's `input.lines` never had — the cashier re-sends the basket they rang up, which
   * has no concept of a free row — and a legitimate retry was wrongly refused as
   * `CounterBasketChangedError`, exactly the failure mode a replay guard exists to prevent.
   *
   * A promo-free row is `unitPrice === 0` AND shares its productId with another row that
   * has `unitPrice > 0` — precisely the shape `applyPromoQuote` produces, and nothing else:
   * a genuinely free catalog item with no paid sibling row is left alone. Free units are
   * BONUS units added on top, not a split of what was ordered, so the paid row's `quantity`
   * is unchanged by the promo and is exactly what the retry will send.
   */
  private static collapsePromoFreeRows(
    items: { productId: string; quantity: number; unitPrice: number }[],
  ): { productId: string; quantity: number }[] {
    const paidProductIds = new Set(items.filter((i) => i.unitPrice > 0).map((i) => i.productId));
    return items.filter((i) => !(i.unitPrice === 0 && paidProductIds.has(i.productId)));
  }

  private static idempotencyKeyOf(input: { idempotencyKey?: string | null }): string | null {
    return input.idempotencyKey?.trim() || null;
  }

  /**
   * Releases any stock this order held (on cancellation). Fail-open, no-op if unrouted. The
   * voucher goes back through the VOUCHER_RELEASE outbox row the cancellation wrote.
   */
  private async releaseStock(order: OrderRecord, authorization: string): Promise<void> {
    if (!order.depotId) {
      return;
    }
    await this.inventory.release(
      order.depotId,
      order.id,
      stockLinesFor(order.items),
      authorization,
    );
  }

  /**
   * Moves the order AND tells the customer about it — the one place a status write turns
   * into a message.
   *
   * The notification used to live inside `updateStatus` alone, and three roads reach a
   * status write: the customer's own cancel, staff and delivery-service through
   * `updateStatus`, and the hourly abandoned sweep. So a cancellation by hand sent
   * ORDER_CANCELLED and the identical cancellation by the sweep sent nothing at all.
   * Measured on production (W2): payment is cash at the depot, so a CASH order is never
   * PAID by a gateway and CREATED→CONFIRMED needs a human at the counter — an order placed
   * after the 21.00 close was auto-cancelled sixty minutes later and the customer's order
   * simply disappeared, silently, overnight.
   *
   * Silent when the actor IS the customer: they are looking at the screen that confirmed
   * it. Same call `notificationEventFor` makes for VOIDED, and it leaves the customer's own
   * cancel exactly as it was.
   */
  private async applyStatusNotifying(
    order: OrderRecord,
    to: OrderStatus,
    changedBy: string | null,
    note: string | null,
    authorization: string,
    ...rest: [
      driverName?: string | null,
      driverPhone?: string | null,
      estimatedArrivalAt?: Date | null,
      outbox?: OutboxWrite[],
      driverId?: string | null,
      emptiesReturned?: number | null,
    ]
  ): Promise<OrderRecord> {
    const updated = await this.orders.applyStatus(
      order.id,
      order.status,
      to,
      changedBy,
      note,
      ...rest,
    );
    // FR-093/FR-094: notify the customer over WhatsApp on notable lifecycle changes.
    // Delivery progress reaches here too — delivery-service advances the order status
    // over HTTP, so ON_DELIVERY/DELIVERED notifications flow through this one point.
    // B6: `order.status` is where this transition came FROM, and it decides whether
    // COMPLETED speaks. Proof of delivery walks DELIVERED then COMPLETED in one loop, so
    // without it the customer gets two messages seconds apart about the same doorstep.
    const event = changedBy === order.customerId ? null : notificationEventFor(to, order.status);
    if (event) {
      await this.notification.notify(
        event,
        updated.phone,
        {
          name: updated.recipientName,
          orderNumber: updated.orderNumber,
          orderId: updated.id,
          // Only ORDER_DRIVER_ASSIGNED names a courier; every other template ignores it.
          driver: updated.driverName ?? '',
        },
        updated.customerId,
        authorization,
      );
    }
    return updated;
  }

  /** BR-012: staff advance an order along the legal status graph. */
  async updateStatus(
    orderId: string,
    to: OrderStatus,
    changedBy: string,
    note?: string,
    authorization = '',
    driverName?: string,
    driverPhone?: string,
    estimatedArrivalAt?: string,
    driverId?: string,
    /** D1: cancelling with the courier still holding the cash — park the refund for HQ. */
    holdRefund = false,
    /** A wrong input being undone: never an order a courier has, or has had. */
    onlyBeforeCourier = false,
  ): Promise<OrderRecord> {
    return this.transitionStatus(
      true,
      orderId,
      to,
      changedBy,
      note,
      authorization,
      driverName,
      driverPhone,
      estimatedArrivalAt,
      driverId,
      holdRefund,
      onlyBeforeCourier,
    );
  }

  /**
   * `updateStatus` itself. `waGate` false is for `confirmPaid` alone: payment-service calls it
   * BECAUSE the payment is PAID, and asking payment-service back from inside that call is the
   * one place the gate could only get in the way.
   */
  private async transitionStatus(
    waGate: boolean,
    orderId: string,
    to: OrderStatus,
    changedBy: string,
    note?: string,
    authorization = '',
    driverName?: string,
    driverPhone?: string,
    estimatedArrivalAt?: string,
    driverId?: string,
    holdRefund = false,
    onlyBeforeCourier = false,
  ): Promise<OrderRecord> {
    const order = await this.getAny(orderId);
    if (!canTransitionFor(order.isPickup, order.status, to)) {
      // A live pick-up has no courier, so a courier step (or COMPLETED, which only the handover
      // reaches) gets the answer that names the way out. One that is already over keeps the
      // ordinary invalid-transition answer.
      throw order.isPickup &&
        PICKUP_HANDOVER_FROM.includes(order.status) &&
        PICKUP_NO_COURIER_TARGETS.has(to)
        ? new PickupNoCourierError()
        : new InvalidStatusTransitionError(order.status, to);
    }
    // Staff may cancel an order on the road (a failed delivery closes this way), so the graph
    // above accepts it. A screen that only means to undo a wrong input says so, and is judged on
    // the order as it is now: goods that left the depot keep their stock hold, and cash a courier
    // still holds is not refunded from under their deposit. `applyStatus` compare-and-sets on the
    // status read here, which closes the race with an assignment.
    if (onlyBeforeCourier && (!isCancellable(order.status) || hasBeenDispatched(order.history))) {
      throw new OrderNotCancellableError(order.status);
    }
    // HD-14: no courier is assigned to, and none takes out, an order of a held depot. Cancelling,
    // preparing and everything after the order is out for delivery stay open.
    if (HOLD_BLOCKED_STATUSES.has(to) && order.depotId && (await this.depotIsHeld(order.depotId))) {
      throw new DepotOnHoldError();
    }
    if (waGate && order.waPaymentMethod && order.status === OrderStatus.CREATED && to === OrderStatus.CONFIRMED) {
      await this.waAcceptGate(order.id, order.waPaymentMethod);
    }
    // K2.3: staff and delivery-service cancel through here too. The reversal is owed through
    // the outbox, written with the status (see `cancel()` for why it no longer runs first).
    const updated = await this.applyStatusNotifying(
      order,
      to,
      changedBy,
      note ?? null,
      authorization,
      to === OrderStatus.DRIVER_ASSIGNED ? (driverName ?? null) : undefined,
      to === OrderStatus.DRIVER_ASSIGNED ? (driverPhone ?? null) : undefined,
      to === OrderStatus.ON_DELIVERY && estimatedArrivalAt
        ? new Date(estimatedArrivalAt)
        : undefined,
      // H-10: written in the same transaction as the transition that earns them, so an
      // order cannot be COMPLETED without its stock consume and owner credit being owed.
      to === OrderStatus.COMPLETED
        ? OrderService.completionOutbox(order)
        : to === OrderStatus.CANCELLED
          ? OrderService.cancellationOutbox(order.id, holdRefund)
          : [],
      to === OrderStatus.DRIVER_ASSIGNED ? (driverId ?? null) : undefined,
    );
    if (to === OrderStatus.CANCELLED) {
      await this.outboxService.processForOrder(updated.id, authorization);
    }
    if (to === OrderStatus.COMPLETED) {
      await this.runCompletion(updated, authorization);
    }
    // Staff cancellation releases any stock the order held (customer cancels go through cancel()).
    if (to === OrderStatus.CANCELLED) {
      await this.releaseStock(updated, authorization);
    }
    return updated;
  }

  /**
   * The counter hands an "ambil sendiri" order to the customer — the only road to COMPLETED for a
   * pick-up, deliberately not a staff status step (`canTransitionFor` has no such edge).
   *
   * What a plain status PATCH would skip, and this does not:
   *  - the empties: how many galon kosong the customer gave back, written in the SAME
   *    compare-and-set as the status, so depot-service books the return with the issue;
   *  - the drawer: cash may change hands at the counter right now, and it has to land in a
   *    shift somebody opened in their own name (the same rule as a counter sale).
   *
   * The completion fan-out is the one every finished order runs (points, referral, stock,
   * franchise revenue, gallon book), so a pick-up earns exactly what a delivery earns.
   *
   * Payment is NOT checked here: a customer who pays at the counter is handed the goods first and
   * rung up after, as a counter sale is. The console refuses to offer the button while a
   * transfer or QRIS is still waiting to be confirmed.
   */
  async pickupHandover(
    user: AuthenticatedUser,
    orderId: string,
    input: { emptiesReturned?: number | null },
    authorization = '',
  ): Promise<OrderRecord> {
    const order = await this.getAny(orderId);
    if (!order.isPickup) throw new NotAPickupOrderError();
    assertDepotAccess(user, order.depotId);
    // A retry of a handover that already went through (its answer was lost on the wire) is that
    // handover, not a second one: nothing is booked twice and the counter is not told "409".
    if (OrderService.handedOverBy(order, user.sub)) return order;
    if (!PICKUP_HANDOVER_FROM.includes(order.status)) {
      throw new InvalidStatusTransitionError(order.status, OrderStatus.COMPLETED);
    }
    // HD-14: goods do not leave a depot on a quality hold, and the handover is the moment they do.
    // Checked as a counter sale is, fail-CLOSED: with the directory unreadable the hold cannot be
    // known. An order accepted before the hold stays on the "tertahan" list for a person to cancel.
    if (order.depotId) await this.assertDepotSelling(order.depotId);
    if (order.depotId && !(await this.cashierShift.hasOpenShift(order.depotId, authorization))) {
      throw new NoOpenShiftError();
    }
    // The count is wanted whenever gallons were sold, even if it is 0: left blank, depot-service
    // books every gallon as issued and never returned, and the customer is said to owe them.
    const gallons = galonQuantity(order.items);
    let empties: number | null = null;
    if (gallons > 0) {
      if (input.emptiesReturned == null) throw new EmptiesRequiredError();
      if (input.emptiesReturned > gallons) {
        throw new EmptiesReturnedExceedGallonsError(input.emptiesReturned, gallons);
      }
      empties = input.emptiesReturned;
    }
    let updated: OrderRecord;
    try {
      updated = await this.applyStatusNotifying(
        order,
        OrderStatus.COMPLETED,
        user.sub,
        HANDOVER_NOTE,
        authorization,
        undefined,
        undefined,
        undefined,
        OrderService.completionOutbox(order),
        undefined,
        empties,
      );
    } catch (error) {
      // Two taps at once: the loser finds the handover already done by this same person and is
      // given that order back. It does not run the fan-out a second time.
      if (error instanceof StaleOrderStatusError) {
        const now = await this.getAny(orderId);
        if (OrderService.handedOverBy(now, user.sub)) return now;
      }
      throw error;
    }
    await this.runCompletion(updated, authorization);
    return updated;
  }

  /** COMPLETED by this person's own handover: that is the last thing written to the timeline. */
  private static handedOverBy(order: OrderRecord, subject: string): boolean {
    const last = order.history[order.history.length - 1];
    return (
      order.status === OrderStatus.COMPLETED &&
      last?.status === OrderStatus.COMPLETED &&
      last.changedBy === subject &&
      last.note === HANDOVER_NOTE
    );
  }

  /**
   * Confirms an order once its payment settles PAID. Called by payment-service over the
   * internal service-auth path (no end-user token). Advances CREATED→CONFIRMED, which
   * fires the ORDER_CONFIRMED WhatsApp. Idempotent: an order already past CREATED
   * (staff-confirmed, in delivery, completed, or cancelled) is left untouched, so a
   * duplicate webhook or a cash-on-delivery confirm is a safe no-op.
   */
  async confirmPaid(orderId: string, changedBy: string): Promise<OrderRecord> {
    const order = await this.getAny(orderId);
    if (order.status !== OrderStatus.CREATED) {
      return order;
    }
    return this.transitionStatus(false, orderId, OrderStatus.CONFIRMED, changedBy);
  }

  /**
   * WhatsApp ordering: a depot accepts a WhatsApp order only with its payment in place. A cash
   * order needs its PENDING CASH row, because that row is what tells the courier to collect and
   * what the courier's deposit counts; it is created here if placing the order could not. A QRIS
   * order needs its payment PAID: accepted unpaid, the courier would deliver without collecting,
   * since a QRIS order carries no cash to collect. Staff confirm the proof in Pembayaran, and that
   * confirmation accepts the order (`confirmPaid`, which skips this gate).
   *
   * ponytail: the consent is not retried here (the plan's step 4): the gate does not know the
   * buyer's WhatsApp number. A consent that failed at place only means no status updates for that
   * order, the safe direction; the replay of the place call retries it.
   */
  private async waAcceptGate(orderId: string, method: WaPaymentMethod): Promise<void> {
    let payment: { method: string; status: string };
    try {
      if (!this.waPayment) throw new Error('WhatsApp payment port not wired');
      payment = await this.waPayment.ensure(orderId, method);
    } catch (err) {
      this.logger.warn(`WA order ${orderId}: payment not readable at accept: ${(err as Error).message}`);
      throw new WaPaymentUnreadableError();
    }
    const paid = payment.status === 'PAID';
    const cashOwed = method === 'CASH' && payment.method === 'CASH' && payment.status === 'PENDING';
    if (!paid && !cashOwed) throw new WaQrisNotConfirmedError(method);
  }

  /**
   * Record the order's refunded TOTAL (payment-service coordination, 22a). `amount` is the sum
   * over every refunded payment of the order, so a second part-refund adds to the first instead
   * of overwriting it. The customer hears only what is new; a repeated notice says nothing.
   */
  async recordRefund(orderId: string, amount: number): Promise<void> {
    const order = await this.getAny(orderId); // 404 if the order doesn't exist
    const before = await this.orders.recordRefund(orderId, amount);
    const added = amount - before;
    if (added <= 0) return;
    // A refund is only recorded once it has SETTLED (an over-threshold one waits in HQ's
    // queue and calls this when approved), so this is "your money is on its way", never a
    // promise. Fail-open like every notify.
    await this.notifyCustomer('REFUND_PROCESSED', order, { amount: rupiahLabel(added) });
  }

  /**
   * payment-service tells us something happened to a payment, and we say it to whoever needs
   * to hear it: the buyer (failed, or still waiting) or the depot (a receipt to verify).
   * The contact details live on the order, which is why this is here and not over there.
   */
  async notifyPaymentEvent(
    orderId: string,
    kind: 'FAILED' | 'REMINDER' | 'PROOF_UPLOADED' | 'UNCONFIRMED',
    amount: number,
    reason?: 'REJECTED' | 'EXPIRED',
  ): Promise<void> {
    const order = await this.getAny(orderId);
    if (kind === 'PROOF_UPLOADED' || kind === 'UNCONFIRMED') {
      if (!order.depotId) return;
      await this.notification.notify(
        kind === 'UNCONFIRMED' ? 'DEPOT_PAYMENT_UNCONFIRMED' : 'DEPOT_PAYMENT_PROOF',
        order.phone,
        { orderNumber: order.orderNumber, orderId: order.id, amount: rupiahLabel(amount) },
        null,
        '',
        order.depotId,
      );
      return;
    }
    // A cancelled order has nothing left to pay: "please pay" would be wrong, and the
    // cancellation already said what there was to say.
    if (order.status === OrderStatus.CANCELLED) return;
    if (kind === 'REMINDER') {
      await this.notifyCustomer('PAYMENT_REMINDER', order, { amount: rupiahLabel(amount) });
      return;
    }
    await this.notifyCustomer('PAYMENT_FAILED', order, {
      reason: reason === 'EXPIRED' ? 'melewati batas waktu' : 'bukti pembayaran tidak sesuai',
    });
  }

  /** One customer-addressed notice about an order; skips counter sales with no customer. */
  private async notifyCustomer(
    event: string,
    order: OrderRecord,
    vars: Record<string, string>,
  ): Promise<void> {
    if (!order.customerId || order.customerId === ANONYMOUS_CUSTOMER_ID) return;
    await this.notification.notify(
      event,
      order.phone,
      { name: order.recipientName, orderNumber: order.orderNumber, orderId: order.id, ...vars },
      order.customerId,
      '',
    );
  }

  /**
   * Re-adds an order's still-available lines back into the customer's cart.
   *
   * I-2 (promo-order-integration review #2): a BOGO-matched order stores a paid row
   * (`P×4`) and a separate free row (`P×1`) for the SAME product. `cart.upsert` SETS the
   * quantity rather than adding to it, so replaying one `upsert` per STORED row left the
   * cart holding whichever row's quantity happened to apply last — depending on row order,
   * never the total the customer actually bought. `collapsePromoFreeRows` (already used by
   * the replay guard, for the identical reason) drops the free row first: free units are
   * bonus on top of what was ordered, not a split of it, so the paid row's own quantity is
   * exactly what "pesan lagi" should put back in the cart.
   */
  async repeat(customerId: string, orderId: string): Promise<CartView> {
    const order = await this.getForCustomer(customerId, orderId);
    const items = OrderService.collapsePromoFreeRows(order.items);
    for (const item of items) {
      const product = await this.catalog.getProduct(item.productId, order.depotId);
      if (product && product.active) {
        await this.cart.upsert(customerId, item.productId, item.quantity);
      }
    }
    // As the depot sells it, or a product only that depot has would come back as gone.
    return this.cartService.view(customerId, order.depotId);
  }

  /**
   * HD-14: refuses a counter sale at a held depot. Fails CLOSED: with the directory unreadable the
   * flag cannot be known, and a counter sale already needs depot-service for prices and stock.
   * A depot absent from the active list has no hold to speak of (its own checks refuse it).
   */
  private async assertDepotSelling(depotId: string): Promise<void> {
    const held = await this.heldDepotIdSet();
    if (held === null) throw new DepotUnavailableError();
    if (held.has(depotId)) throw new DepotOnHoldError();
  }

  /**
   * HD-14: is this depot held, for the courier steps. Fails OPEN on an unreadable directory, unlike
   * a sale: a courier on the road must not be stuck by a directory blip, and no new sale is let in.
   */
  private async depotIsHeld(depotId: string): Promise<boolean> {
    const held = await this.heldDepotIdSet();
    if (held === null) {
      this.logger.warn(`Quality hold of ${depotId} not checked: depot directory unreachable`);
      return false;
    }
    return held.has(depotId);
  }

  /** How long the held-depot ids are reused by courier steps and counter calls (ms). A hold waits at most this long to bite there; checkout reads the depot fresh. */
  static heldCacheMs = 5_000;
  private heldCache: { at: number; ids: ReadonlySet<string> } | null = null;

  /**
   * The ids of depots on a quality hold, or null when the directory cannot be read (never cached, so an
   * outage is retried at once). Only the ids are kept: every courier step and counter call used to
   * download every directory page just to read one flag.
   */
  private async heldDepotIdSet(): Promise<ReadonlySet<string> | null> {
    const now = Date.now();
    const age = this.heldCache ? now - this.heldCache.at : -1;
    // A clock that stepped back makes the age negative: refetch rather than trust it.
    if (this.heldCache && age >= 0 && age < OrderService.heldCacheMs) return this.heldCache.ids;
    const depots = await this.depotDirectory.listActiveDepots();
    if (depots === null) return null;
    const ids = new Set(depots.filter((d) => d.onHold).map((d) => d.id));
    this.heldCache = { at: now, ids };
    return ids;
  }

  /**
   * HD-14: the "tertahan" list. Online orders already accepted at a held depot but not yet out for
   * delivery wait here for a person: cancel and refund through the ordinary staff cancel (reason
   * "quality hold"), or leave them to go out after the hold. `scope` is the caller's depot set
   * (undefined = every depot). Out-for-delivery orders finish normally and are not listed.
   */
  async heldOrders(scope: readonly string[] | undefined): Promise<OrderRecord[]> {
    const depots = await this.depotDirectory.listActiveDepots();
    if (depots === null) throw new DepotUnavailableError();
    const heldIds = depots
      .filter((d) => d.onHold && (scope === undefined || scope.includes(d.id)))
      .map((d) => d.id);
    if (heldIds.length === 0) return [];
    const pages = await Promise.all(
      HELD_LIST_STATUSES.map((status) =>
        this.orders.search({ page: 1, limit: OrderService.MAX_LIMIT, status, depotIds: heldIds }),
      ),
    );
    return pages
      .flatMap((p) => p.items)
      .filter((o) => !o.isWalkIn)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  /** The active depots, as checkout routes against them; null when the directory is down. */
  activeDepots(): Promise<DepotLocation[] | null> {
    return this.depotDirectory.listActiveDepots();
  }

  /**
   * The depot a customer chose to collect from — never routed by distance, the customer picks it.
   * Fail-closed like `resolveDepot`: an unreachable directory is DepotUnavailableError, and the
   * depot has to be on the active list, offer pick-up, not be on a quality hold, and be OPEN now
   * (owner decision 2026-12-11: nobody is at a shut counter to hand the goods over, and a night
   * order would only be cancelled by the abandoned-order sweep before anyone saw it).
   */
  private async resolvePickupDepot(depotId: string): Promise<DepotLocation> {
    const depots = await this.depotDirectory.listActiveDepots();
    if (depots === null || depots.length === 0) throw new DepotUnavailableError();
    const depot = depots.find((d) => d.id === depotId);
    if (!depot || depot.acceptsPickup !== true) throw new PickupNotOfferedError();
    if (depot.onHold) throw new DepotOnHoldError();
    if (!isOpenAt(depot.operatingHours, depot.holidays, new Date(), this.config.businessTimeZone)) {
      throw new PickupDepotClosedError();
    }
    return depot;
  }

  /** The address columns are NOT NULL and read by the receipt and the queue: say, honestly, "at the depot". */
  private static pickupSnapshot(pickup: PickupInput): DeliveryAddressSnapshot {
    return {
      recipientName: pickup.recipientName,
      phone: pickup.phone,
      addressLine: COUNTER_PICKUP_ADDRESS,
      city: '-',
      province: '-',
      postalCode: null,
      latitude: null,
      longitude: null,
      notes: null,
    };
  }

  /**
   * Resolves the fulfilling depot for a delivery address, and never returns null.
   *
   * This used to fail OPEN — an address with no map pin, or a directory outage,
   * placed the order with `depotId = null`. Such an order matches no depot queue
   * (`IN` filters skip nulls), reserves no stock, and can never be dispatched: it
   * is lost the moment it is placed. So every path now ends in a depot or an error
   * the caller can act on:
   *   - address has coordinates  → nearest depot within radius, else out-of-service
   *   - no coordinates           → PinRequiredError (owner decision 2026-11-20)
   *   - directory down / no depots → DepotUnavailableError (retry later)
   */
  // Public since 2026-11-20: a subscription checks its address with the SAME rule the
  // sweep will route it by (subscription.service assertDeliverable).
  // `takes` leaves depots out before the nearest is picked; WhatsApp ordering passes the depots
  // that take its orders. Checkout and subscriptions leave it out, so every active depot counts.
  async resolveDepot(
    address: DeliveryAddressSnapshot,
    takes: (depot: DepotLocation) => boolean = () => true,
  ): Promise<DepotLocation> {
    if (address.latitude == null || address.longitude == null) {
      throw new PinRequiredError();
    }
    const depots = await this.depotDirectory.listActiveDepots();
    if (depots === null || depots.length === 0) {
      throw new DepotUnavailableError();
    }
    const nearest = selectNearestDepot(address.latitude, address.longitude, depots.filter(takes));
    if (!nearest) throw new OutOfServiceAreaError();
    return nearest;
  }

  /**
   * Resolve + validate every line's product in ONE call (audit S-7; DB-7 before it made the
   * per-line calls at least concurrent). Same fail semantics as priced():
   * CatalogUnavailableError on a fetch failure, ProductUnavailableError for a missing or
   * inactive product — the batch route omits those rather than failing the whole reply, so
   * the check lives here.
   */
  private async pricedAll(productIds: string[], depotId: string): Promise<Map<string, CatalogProduct>> {
    const unique = [...new Set(productIds)];
    let found;
    try {
      found = await this.catalog.getProducts(unique, depotId);
    } catch {
      throw new CatalogUnavailableError();
    }
    const products = new Map<string, CatalogProduct>();
    for (const id of unique) {
      const product = found.get(id);
      if (!product || !product.active) {
        throw new ProductUnavailableError(id);
      }
      products.set(id, product);
    }
    return products;
  }

  private async search(
    input: ListOrdersInput & { customerId?: string },
  ): Promise<Page<OrderRecord>> {
    const page = Math.max(1, input.page ?? 1);
    const limit = Math.min(OrderService.MAX_LIMIT, Math.max(1, input.limit ?? 20));
    const query: OrderQuery = {
      page,
      limit,
      cursor: input.cursor,
      customerId: input.customerId,
      status: input.status,
      depotIds: input.depotIds,
      unrouted: input.unrouted,
      orderNumber: input.orderNumber,
      // C6 filter: the controller parsed it and the repository honours it, but this mapper dropped
      // it, so the till's "recent counter sales" listed every order of the depot (delivery
      // orders included, each with a void button).
      isWalkIn: input.isWalkIn,
      from: input.from ? new Date(input.from) : undefined,
      to: input.to ? new Date(input.to) : undefined,
    };
    const { items, total, nextCursor } = await this.orders.search(query);
    return buildPage(items, total, page, limit, nextCursor);
  }

  /**
   * `HM-<WIB date>-<counter>` (H-12, H-16).
   *
   * Two defects in one line before this: the suffix was six random digits against a
   * UNIQUE column — a collision failed a real customer's checkout, and at ~1,000
   * orders/day that is close to a 40% chance on any given day — and the date part was
   * built from `getUTC*`, so every order placed between 00:00 and 07:00 WIB was stamped
   * with the previous day. The counter is now a Postgres sequence (no collision is
   * possible, not merely unlikely) and the date is the WIB calendar date.
   *
   * The counter is global rather than per-day: it only has to make the number unique,
   * and the date already tells a human when the order was placed.
   */
  private async newOrderNumber(now = new Date()): Promise<string> {
    const ymd = localDayKey(now, this.config.businessTimeZone).replace(/-/g, '');
    const seq = await this.orders.nextOrderSequence();
    return `HM-${ymd}-${String(seq).padStart(6, '0')}`;
  }

  /**
   * #34: the public tracking link's key. 16 random bytes (128 bits) is far past what an
   * attacker could ever brute-force through a rate-limited public route — unlike
   * `orderNumber`, which is sequential and exists to be read in order, this exists to never
   * be guessed.
   */
  private newTrackingToken(): string {
    return randomBytes(16).toString('base64url');
  }
}
