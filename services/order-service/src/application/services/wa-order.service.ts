import { randomUUID } from 'node:crypto';

import { BadRequestException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { FeatureFlagReader } from '@hydromart/platform';

import { OrderConfigService } from '../../config/order-config.service';
import {
  BelowMinimumOrderError,
  CatalogUnavailableError,
  InsufficientStockError,
  OrderNotCancellableError,
  OutOfServiceAreaError,
  ProductUnavailableError,
  StaleOrderStatusError,
  WaOrderDependencyError,
} from '../../domain/errors';
import { OrderStatus } from '../../domain/order-status';
import {
  WaDeliveryTiming,
  expectedDeliveryOf,
  offeredWaMethods,
  repeatableLines,
  waDeliveryTiming,
} from '../../domain/wa-order';
import { CustomerDirectoryPort } from '../ports/customer-directory.port';
import { DepotLocation } from '../ports/depot-directory.port';
import { MembershipPort } from '../ports/membership.port';
import {
  DeliveryAddressSnapshot,
  OrderRecord,
  OrderRepository,
  WaPaymentMethod,
} from '../ports/order.repository';
import { AccountByPhonePort, PaymentsOfOrdersPort } from '../ports/outreach-lookups.port';
import { ProductCatalogPort } from '../ports/product-catalog.port';
import { ResellerDiscountPort } from '../ports/reseller-discount.port';
import type { WaConsentPort, WaPaymentPort } from '../ports/wa-order.port';
import { ORDER_TOKENS } from '../tokens';
import { OrderService, PricedBasket, SettledBasket } from './order.service';

/** The buyer, as the bot knows them. Personal data, so it travels nested (audit keeps "[object]"). */
export interface WaCustomer {
  msisdn: string;
  /** The WhatsApp profile name, when the bot has one. */
  name?: string | null;
  location?: { lat: number; lng: number } | null;
  address?: string | null;
  landmark?: string | null;
}

export interface WaQuoteInput {
  /** REPEAT = the last order again; NEW = one product to a location the buyer just sent. */
  mode: 'REPEAT' | 'NEW';
  customer: WaCustomer;
  productId?: string | null;
  quantity?: number | null;
}

export interface WaPlaceInput extends WaQuoteInput {
  /** The bot's id for this summary: one summary, at most one order (`wa:<quoteId>`). */
  quoteId: string;
  /** No order is written after this instant (the bot's claim + 120 s). */
  placeBy: Date;
  method: WaPaymentMethod;
  /** What the summary showed; anything else is QUOTE_CHANGED. */
  expectedTotal: number;
  expectedDelivery: string;
}

export type WaDelivery = { kind: 'ASAP' } | { kind: 'SLOT'; at: string; window: string };

export type WaRefusal =
  | {
      kind:
        | 'NO_PREVIOUS_ORDER'
        | 'NEED_LOCATION'
        | 'ACCOUNT_BLOCKED'
        | 'OUT_OF_AREA'
        | 'DEPOT_NOT_ENABLED'
        | 'DEPOT_ON_HOLD'
        | 'DEPOT_CLOSED'
        | 'PRODUCT_UNAVAILABLE'
        | 'REPEAT_TOO_LARGE'
        | 'PAYMENT_UNAVAILABLE'
        | 'EXPIRED';
    }
  | { kind: 'BELOW_MINIMUM'; minimum: number }
  // A pay button tapped again after its order was cancelled: never PLACED for a dead order.
  | { kind: 'ALREADY_CANCELLED'; orderNumber: string };

export interface WaQuote {
  kind: 'QUOTE' | 'QUOTE_CHANGED';
  depot: { name: string };
  items: { productId: string; name: string; quantity: number; unitPrice: number; lineTotal: number }[];
  subtotal: number;
  deliveryFee: number;
  discount: number;
  total: number;
  delivery: WaDelivery;
  expectedDelivery: string;
  methods: WaPaymentMethod[];
  address: { line: string; landmark: string | null };
  /** Orders of this buyer still on their way: how many, and the newest one. */
  openOrders: { count: number; latest: { orderNumber: string; total: number } | null };
  consent: { text: string; stopped: boolean };
}

export interface WaPlaced {
  kind: 'PLACED';
  orderNumber: string;
  trackingToken: string | null;
  method: WaPaymentMethod;
  total: number;
  delivery: WaDelivery;
  expectedDelivery: string;
  /** Whether the number-1 status updates were recorded for this order. Promise them only when RECORDED. */
  updates: 'RECORDED' | 'STOPPED' | 'FAILED';
}

export type WaCatalog =
  | { kind: 'CATALOG'; depot: { name: string }; products: { productId: string; name: string; unitPrice: number }[] }
  | WaRefusal;

export type WaCancelKind =
  | 'CANCELLED'
  | 'ALREADY_CANCELLED'
  | 'TOO_LATE'
  | 'NEEDS_CS'
  | 'NOT_WA_ORDER'
  | 'NOT_FOUND'
  | 'ACCOUNT_BLOCKED';

/** A priced summary, kept whole so place can write exactly what it compared. */
interface Priced {
  kind: 'PRICED';
  customerId: string | null;
  depot: DepotLocation;
  snapshot: DeliveryAddressSnapshot;
  timing: WaDeliveryTiming;
  basket: PricedBasket;
  settled: SettledBasket;
  methods: WaPaymentMethod[];
  recent: OrderRecord[];
}

/** Statuses of an order still on its way to the buyer. */
const OPEN_STATUSES: ReadonlySet<OrderStatus> = new Set([
  OrderStatus.CREATED,
  OrderStatus.CONFIRMED,
  OrderStatus.PREPARING,
  OrderStatus.DRIVER_ASSIGNED,
  OrderStatus.PICKED_UP,
  OrderStatus.ON_DELIVERY,
]);
/** The bot cancels only before a courier is assigned (BR-006 says the same for the app). */
const BOT_CANCELLABLE: ReadonlySet<OrderStatus> = new Set([
  OrderStatus.CREATED,
  OrderStatus.CONFIRMED,
  OrderStatus.PREPARING,
]);
/** How far back "the last order" and "orders on their way" look. */
const RECENT_ORDERS = 20;
const CATALOG_SIZE = 10;
const PLACE_BY_MAX_AHEAD_MS = 5 * 60_000;
export const WA_CANCEL_REASON = 'Dibatalkan pelanggan lewat WhatsApp';
const WA_RECIPIENT_FALLBACK = 'Pelanggan WhatsApp';

/**
 * WhatsApp ordering (plan v3, HD-3): the four machine routes behind number 2's order menu. Prices
 * through checkout's own `priceBasket`/`settleBasket` and writes through `commitPricedOrder`, so a
 * WhatsApp total is a checkout total. No voucher, no express. The agen price is read fail-CLOSED
 * here (owner, 14 Dec): a 503 the bot answers with "coba lagi" beats charging an agen retail.
 */
@Injectable()
export class WaOrderService {
  private readonly logger = new Logger(WaOrderService.name);

  constructor(
    private readonly orderService: OrderService,
    @Inject(ORDER_TOKENS.OrderRepository) private readonly orders: OrderRepository,
    @Inject(ORDER_TOKENS.AccountByPhone) private readonly accounts: AccountByPhonePort,
    @Inject(ORDER_TOKENS.CustomerDirectory) private readonly customers: CustomerDirectoryPort,
    @Inject(ORDER_TOKENS.ProductCatalog) private readonly catalog: ProductCatalogPort,
    @Inject(ORDER_TOKENS.ResellerDiscount) private readonly reseller: ResellerDiscountPort,
    @Inject(ORDER_TOKENS.Membership) private readonly membership: MembershipPort,
    @Inject(ORDER_TOKENS.PaymentsOfOrders) private readonly payments: PaymentsOfOrdersPort,
    @Inject(ORDER_TOKENS.WaPayment) private readonly waPayment: WaPaymentPort,
    @Inject(ORDER_TOKENS.WaConsent) private readonly consent: WaConsentPort,
    private readonly config: OrderConfigService,
    // Fail-open reader (all flags on when admin-service cannot be read), as payment-service reads it.
    @Optional() @Inject(ORDER_TOKENS.FeatureFlags) private readonly flags?: FeatureFlagReader,
  ) {}

  /** "Pesan baru", step 2: the serving depot's products at its own retail price, one each. */
  async catalogFor(customer: WaCustomer, now = new Date()): Promise<WaCatalog> {
    const account = await this.account(customer.msisdn);
    if (account.customerId && !account.orderable) return { kind: 'ACCOUNT_BLOCKED' };
    if (!customer.location) return { kind: 'NEED_LOCATION' };
    const found = await this.depotFor(this.newSnapshot(customer, customer.location), now);
    if ('kind' in found) return found;
    const products = await this.catalog.listActive(CATALOG_SIZE, found.depot.id).catch(() => {
      throw new CatalogUnavailableError();
    });
    if (products.length === 0) return { kind: 'PRODUCT_UNAVAILABLE' };
    let items;
    try {
      ({ items } = await this.orderService.priceLines(
        found.depot.id,
        products.map((p) => ({ productId: p.id, quantity: 1 })),
      ));
    } catch (error) {
      // A product switched off between the list and its price read.
      if (error instanceof ProductUnavailableError) return { kind: 'PRODUCT_UNAVAILABLE' };
      throw error;
    }
    return {
      kind: 'CATALOG',
      depot: { name: found.depot.name ?? '' },
      products: items.map((i) => ({ productId: i.productId, name: i.productName, unitPrice: i.unitPrice })),
    };
  }

  /** The summary the bot shows before the pay buttons. Writes nothing, creates no account. */
  async quote(input: WaQuoteInput, now = new Date()): Promise<WaQuote | WaRefusal> {
    const account = await this.account(input.customer.msisdn);
    if (account.customerId && !account.orderable) return { kind: 'ACCOUNT_BLOCKED' };
    const priced = await this.price(input, account.customerId, now);
    if (priced.kind !== 'PRICED') return priced;
    return this.summary(priced, input.customer.msisdn, 'QUOTE');
  }

  /**
   * A pay button: the order, at most once per summary. A summary already placed answers with the
   * order it placed (stored method, total and time, nothing re-priced), however often n8n retries.
   * Otherwise it is priced again and written only if nothing changed and `placeBy` has not passed.
   */
  async place(input: WaPlaceInput, now = new Date()): Promise<WaPlaced | WaQuote | WaRefusal> {
    if (input.placeBy.getTime() > now.getTime() + PLACE_BY_MAX_AHEAD_MS) {
      throw new BadRequestException('placeBy lebih dari 5 menit ke depan.');
    }
    const { msisdn } = input.customer;
    const key = `wa:${input.quoteId}`;
    let account = await this.account(msisdn);
    if (account.customerId && !account.orderable) return { kind: 'ACCOUNT_BLOCKED' };
    if (account.customerId) {
      const existing = await this.orders.findByIdempotencyKey(account.customerId, key);
      if (existing?.status === OrderStatus.CANCELLED || existing?.status === OrderStatus.VOIDED) {
        return { kind: 'ALREADY_CANCELLED', orderNumber: existing.orderNumber };
      }
      if (existing) return this.placed(existing, msisdn, input.method);
    }
    if (now.getTime() > input.placeBy.getTime()) return { kind: 'EXPIRED' };

    if (!account.customerId) {
      // A new number gets its account at its first pay tap, the way the counter registers a
      // buyer (PENDING_VERIFICATION; the app's OTP later activates the same row).
      await this.customers.resolveByPhone(msisdn, input.customer.name?.trim() || null, null);
      account = await this.account(msisdn);
      if (!account.customerId) throw new WaOrderDependencyError('akun pelanggan');
      if (!account.orderable) return { kind: 'ACCOUNT_BLOCKED' };
    }
    const customerId = account.customerId;

    const priced = await this.price(input, customerId, now);
    if (priced.kind !== 'PRICED') return priced;
    if (
      priced.settled.total !== input.expectedTotal ||
      !priced.methods.includes(input.method) ||
      expectedDeliveryOf(priced.timing) !== input.expectedDelivery
    ) {
      return this.summary(priced, msisdn, 'QUOTE_CHANGED');
    }

    let order: OrderRecord;
    try {
      order = await this.orderService.commitPricedOrder(
        priced.basket,
        priced.settled,
        {
          customerId,
          deliveryWindow: priced.timing.kind === 'SLOT' ? priced.timing.slot : null,
          scheduledFor: priced.timing.kind === 'SLOT' ? priced.timing.at : null,
          idempotencyKey: key,
          snapshot: priced.snapshot,
          waPaymentMethod: input.method,
        },
        // The order adapters on this path (stock, notifications, promo audit) use the internal key.
        '',
        // Not from a cart; the bot's own reply is the buyer's confirmation.
        { clearCart: false, customerNotice: false },
      );
    } catch (error) {
      if (error instanceof InsufficientStockError) return { kind: 'PRODUCT_UNAVAILABLE' };
      throw error;
    }
    return this.placed(order, msisdn, input.method);
  }

  /**
   * BATAL: a WhatsApp order the buyer may still drop themselves. Only unpaid, proof-less orders
   * before a courier: money already moved goes through CS and the depot, where a person refunds it.
   */
  async cancel(
    orderNumber: string,
    msisdn: string,
  ): Promise<{ kind: WaCancelKind; orderNumber: string; method: WaPaymentMethod | null }> {
    const account = await this.account(msisdn);
    const answer = (kind: WaCancelKind, order?: OrderRecord | null) => ({
      kind,
      orderNumber: order?.orderNumber ?? orderNumber,
      method: order?.waPaymentMethod ?? null,
    });
    if (!account.customerId) return answer('NOT_FOUND');
    if (!account.orderable) return answer('ACCOUNT_BLOCKED');
    const customerId = account.customerId;

    // Someone else's order number reads exactly like no order: the route leaks nothing.
    const order = await this.ownOrder(customerId, orderNumber);
    if (!order) return answer('NOT_FOUND');
    if (!order.waPaymentMethod) return answer('NOT_WA_ORDER', order);
    if (order.status === OrderStatus.CANCELLED || order.status === OrderStatus.VOIDED) {
      return answer('ALREADY_CANCELLED', order);
    }
    if (!BOT_CANCELLABLE.has(order.status)) return answer('TOO_LATE', order);

    let payment;
    try {
      payment = (await this.payments.latestByOrder([order.id])).get(order.id);
    } catch {
      throw new WaOrderDependencyError('pembayaran');
    }
    if (payment && (payment.status === 'PAID' || payment.hasProof)) return answer('NEEDS_CS', order);

    try {
      await this.orderService.cancel(customerId, order.id, WA_CANCEL_REASON);
    } catch (error) {
      if (!(error instanceof OrderNotCancellableError) && !(error instanceof StaleOrderStatusError)) throw error;
      // Lost a race: to another BATAL (already cancelled) or to the depot moving the order on.
      const now = await this.ownOrder(customerId, orderNumber);
      return answer(now?.status === OrderStatus.CANCELLED ? 'ALREADY_CANCELLED' : 'TOO_LATE', order);
    }
    return answer('CANCELLED', order);
  }

  private async account(msisdn: string): Promise<{ customerId: string | null; orderable: boolean }> {
    try {
      return await this.accounts.accountByPhone(msisdn);
    } catch {
      throw new WaOrderDependencyError('akun pelanggan');
    }
  }

  private async ownOrder(customerId: string, orderNumber: string): Promise<OrderRecord | null> {
    const { items } = await this.orders.search({ customerId, orderNumber, page: 1, limit: 5 });
    // search matches case-insensitively; a buyer may type "hm-..." in lower case.
    const wanted = orderNumber.toUpperCase();
    return items.find((o) => o.orderNumber.toUpperCase() === wanted) ?? null;
  }

  /** The newest orders of the buyer that were not rung up at a counter, newest first. */
  private async recentOrders(customerId: string | null): Promise<OrderRecord[]> {
    if (!customerId) return [];
    return (await this.orders.search({ customerId, isWalkIn: false, page: 1, limit: RECENT_ORDERS })).items;
  }

  private newSnapshot(customer: WaCustomer, pin: { lat: number; lng: number }): DeliveryAddressSnapshot {
    return {
      recipientName: customer.name?.trim() || WA_RECIPIENT_FALLBACK,
      phone: customer.msisdn,
      addressLine: customer.address?.trim() ?? '',
      // Filled with the depot's city once the depot is known.
      city: '',
      province: null,
      postalCode: null,
      latitude: pin.lat,
      longitude: pin.lng,
      notes: customer.landmark?.trim() || null,
    };
  }

  /**
   * The nearest depot that takes WhatsApp orders and serves the pin, now or at a slot within the
   * horizon. A nearer depot that is not switched on is passed over (owner decision 2026-12-26), so
   * the pilot depot serves its whole radius; once that depot is on, its buyers go to it again.
   */
  private async depotFor(
    snapshot: DeliveryAddressSnapshot,
    now: Date,
  ): Promise<{ depot: DepotLocation; timing: WaDeliveryTiming } | WaRefusal> {
    let depot: DepotLocation;
    let served = false;
    try {
      depot = await this.orderService.resolveDepot(snapshot);
      served = true;
      if (!this.config.waOrder(depot.id)) {
        depot = await this.orderService.resolveDepot(snapshot, (d) => this.config.waOrder(d.id));
      }
    } catch (error) {
      if (error instanceof OutOfServiceAreaError) return { kind: served ? 'DEPOT_NOT_ENABLED' : 'OUT_OF_AREA' };
      // The directory did not answer (DepotUnavailableError, or the read threw): worth a retry.
      throw new WaOrderDependencyError('depot');
    }
    if (depot.onHold) return { kind: 'DEPOT_ON_HOLD' };
    const timing = waDeliveryTiming({
      hours: depot.operatingHours,
      holidays: depot.holidays,
      slots: this.config.deliverySlots(depot.id),
      now,
      tz: this.config.businessTimeZone,
      abandonMinutes: this.config.abandonMinutes,
    });
    if (!timing) return { kind: 'DEPOT_CLOSED' };
    return { depot, timing };
  }

  /** Lines, address, depot, time, price and pay methods: everything a summary states. */
  private async price(input: WaQuoteInput, customerId: string | null, now: Date): Promise<Priced | WaRefusal> {
    const recent = await this.recentOrders(customerId);
    let lines: { productId: string; quantity: number }[];
    let snapshot: DeliveryAddressSnapshot;
    if (input.mode === 'REPEAT') {
      const source = recent.find(
        (o) => o.status !== OrderStatus.CANCELLED && o.status !== OrderStatus.VOIDED && o.subscriptionId === null,
      );
      if (!source || !customerId) return { kind: 'NO_PREVIOUS_ORDER' };
      const repeat = repeatableLines(source.items);
      if (!repeat.ok) return { kind: repeat.reason === 'TOO_LARGE' ? 'REPEAT_TOO_LARGE' : 'NO_PREVIOUS_ORDER' };
      lines = repeat.lines;
      const pinned =
        source.latitude != null && source.longitude != null
          ? source
          : await this.customers.primaryAddress(customerId);
      if (!pinned || pinned.latitude == null || pinned.longitude == null) return { kind: 'NEED_LOCATION' };
      snapshot = {
        recipientName: pinned.recipientName,
        phone: pinned.phone,
        addressLine: pinned.addressLine,
        city: pinned.city,
        province: pinned.province ?? null,
        postalCode: pinned.postalCode,
        latitude: pinned.latitude,
        longitude: pinned.longitude,
        notes: pinned.notes,
      };
    } else {
      if (!input.customer.location) return { kind: 'NEED_LOCATION' };
      if (!input.productId || !input.quantity) throw new BadRequestException('productId dan quantity wajib untuk mode NEW.');
      lines = [{ productId: input.productId, quantity: input.quantity }];
      snapshot = this.newSnapshot(input.customer, input.customer.location);
    }

    const found = await this.depotFor(snapshot, now);
    if ('kind' in found) return found;
    const { depot, timing } = found;
    if (!snapshot.city) snapshot = { ...snapshot, city: depot.city ?? '' };

    // ponytail: a number with no account yet is priced as the brand-new buyer it is (first order,
    // no agen price, no member rate) under a throwaway id; place creates the account first.
    const pricingId = customerId ?? randomUUID();
    let basket: PricedBasket;
    let settled: SettledBasket;
    try {
      basket = await this.orderService.priceBasket(pricingId, depot, lines, false, async () => {
        if (!customerId) return { reseller: null, unavailable: false };
        try {
          return { reseller: await this.reseller.getFor(customerId), unavailable: false };
        } catch {
          throw new WaOrderDependencyError('harga agen');
        }
      });
      settled = await this.orderService.settleBasket(basket, {
        customerId: pricingId,
        voucherInput: null,
        expressFee: 0,
        readMembershipRate: () =>
          customerId
            ? this.membership.getDiscountRateFor(customerId, depot.id)
            : Promise.resolve({ rate: 0, unavailable: false }),
        authorization: '',
      });
    } catch (error) {
      // Thrown only for a depot that has a minimum. (A held depot never gets here: depotFor refused it.)
      if (error instanceof BelowMinimumOrderError) return { kind: 'BELOW_MINIMUM', minimum: depot.minOrderAmount as number };
      if (error instanceof ProductUnavailableError) return { kind: 'PRODUCT_UNAVAILABLE' };
      throw error;
    }

    const codEnabled = this.flags ? await this.flags.isEnabled('payments.cash_on_delivery') : true;
    const methods = offeredWaMethods({ codEnabled, acceptsQris: depot.acceptsQris === true, timing, now });
    if (methods.length === 0) return { kind: 'PAYMENT_UNAVAILABLE' };
    return { kind: 'PRICED', customerId, depot, snapshot, timing, basket, settled, methods, recent };
  }

  private async summary(priced: Priced, msisdn: string, kind: WaQuote['kind']): Promise<WaQuote> {
    let consent: { text: string; stopped: boolean };
    try {
      consent = await this.consent.preview(msisdn);
    } catch {
      // Never a summary promising updates that cannot be sent: crm down or WA HD not configured.
      throw new WaOrderDependencyError('teks persetujuan');
    }
    const open = priced.recent.filter((o) => OPEN_STATUSES.has(o.status));
    return {
      kind,
      depot: { name: priced.depot.name ?? '' },
      items: priced.basket.items.map((i) => ({
        productId: i.productId,
        name: i.productName,
        quantity: i.quantity,
        unitPrice: i.unitPrice,
        lineTotal: i.lineTotal,
      })),
      subtotal: priced.basket.subtotal,
      deliveryFee: priced.settled.deliveryFee,
      discount: priced.settled.discount,
      total: priced.settled.total,
      delivery: deliveryOf(priced.timing),
      expectedDelivery: expectedDeliveryOf(priced.timing),
      methods: priced.methods,
      address: { line: priced.snapshot.addressLine, landmark: priced.snapshot.notes },
      openOrders: {
        count: open.length,
        latest: open[0] ? { orderNumber: open[0].orderNumber, total: open[0].total } : null,
      },
      consent,
    };
  }

  /**
   * The answer for a placed order, first time or replay. Both side calls are idempotent and run
   * every time, so a replay repairs what the first call could not: the payment row (else the
   * accept gate makes it) and the consent records.
   */
  private async placed(order: OrderRecord, msisdn: string, tapped: WaPaymentMethod): Promise<WaPlaced> {
    const method = order.waPaymentMethod ?? tapped;
    await this.waPayment
      .ensure(order.id, method)
      .catch((err: Error) => this.logger.warn(`WA order ${order.orderNumber}: payment not yet made: ${err.message}`));
    let updates: WaPlaced['updates'];
    try {
      updates = await this.consent.recordUtility({ customerId: order.customerId, phone: msisdn, orderId: order.id });
    } catch (err) {
      this.logger.warn(`WA order ${order.orderNumber}: consent not recorded: ${(err as Error).message}`);
      updates = 'FAILED';
    }
    await this.consent
      .recordTerms(order.customerId)
      .catch((err: Error) => this.logger.warn(`WA order ${order.orderNumber}: terms not recorded: ${err.message}`));
    const timing: WaDeliveryTiming =
      order.scheduledFor && order.deliveryWindow
        ? { kind: 'SLOT', at: order.scheduledFor, slot: order.deliveryWindow }
        : { kind: 'ASAP' };
    return {
      kind: 'PLACED',
      orderNumber: order.orderNumber,
      trackingToken: order.trackingToken,
      method,
      total: order.total,
      delivery: deliveryOf(timing),
      expectedDelivery: expectedDeliveryOf(timing),
      updates,
    };
  }
}

const deliveryOf = (timing: WaDeliveryTiming): WaDelivery =>
  timing.kind === 'ASAP' ? { kind: 'ASAP' } : { kind: 'SLOT', at: timing.at.toISOString(), window: timing.slot };
