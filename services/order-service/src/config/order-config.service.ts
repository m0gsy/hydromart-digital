import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BUSINESS_TIME_ZONE, SettingsCache } from '@hydromart/platform';

import { SETTING_DEF_BY_KEY } from './setting-defs';

@Injectable()
export class OrderConfigService {
  constructor(
    private readonly config: ConfigService,
    private readonly settings: SettingsCache,
  ) {}

  private num(key: string): number {
    return Number(this.config.getOrThrow(key));
  }

  /**
   * Effective business value: depot override ?? global override ?? `envValue`.
   * `envValue` is always the getter's own current ENV read, not
   * `SETTING_DEF_BY_KEY[key].envDefault` (that field is only the UI's documented default).
   */
  private tunable(key: string, envValue: number, depotId: string | null = null): number {
    const def = SETTING_DEF_BY_KEY[key];
    return this.settings.effective(key, def.type, envValue, depotId) as number;
  }

  get nodeEnv(): string {
    return this.config.get<string>('NODE_ENV', 'development');
  }
  get isProduction(): boolean {
    return this.nodeEnv === 'production';
  }
  get port(): number {
    return this.num('ORDER_SERVICE_PORT');
  }
  get productServiceUrl(): string {
    return this.config.getOrThrow<string>('PRODUCT_SERVICE_URL').replace(/\/+$/, '');
  }
  get depotServiceUrl(): string {
    return this.config.getOrThrow<string>('DEPOT_SERVICE_URL').replace(/\/+$/, '');
  }
  get loyaltyServiceUrl(): string {
    return this.config.getOrThrow<string>('LOYALTY_SERVICE_URL').replace(/\/+$/, '');
  }
  get customerServiceUrl(): string {
    return this.config.getOrThrow<string>('CUSTOMER_SERVICE_URL').replace(/\/+$/, '');
  }
  get promoServiceUrl(): string {
    return this.config.getOrThrow<string>('PROMO_SERVICE_URL').replace(/\/+$/, '');
  }
  get referralServiceUrl(): string {
    return this.config.getOrThrow<string>('REFERRAL_SERVICE_URL').replace(/\/+$/, '');
  }
  get crmServiceUrl(): string {
    return this.config.getOrThrow<string>('CRM_SERVICE_URL').replace(/\/+$/, '');
  }
  /** admin-service, for the feature-flag read. Blank = flags unreadable = all enabled. */
  get adminServiceUrl(): string {
    return this.config.get<string>('ADMIN_SERVICE_URL', '').replace(/\/+$/, '');
  }
  get recommendationServiceUrl(): string {
    return this.config.get<string>('RECOMMENDATION_SERVICE_URL', '').replace(/\/+$/, '');
  }
  get forecastServiceUrl(): string {
    return this.config.get<string>('FORECAST_SERVICE_URL', '').replace(/\/+$/, '');
  }
  /** Blank disables the franchise revenue push (dev default), like the other optionals. */
  get payoutServiceUrl(): string {
    return this.config.get<string>('PAYOUT_SERVICE_URL', '').replace(/\/+$/, '');
  }
  get internalServiceKey(): string {
    return this.config.get<string>('INTERNAL_SERVICE_KEY', '');
  }
  /** auth-service, for an account's display name (a corrected meter day's "oleh X"). */
  get authServiceUrl(): string {
    return this.config.get<string>('AUTH_SERVICE_URL', '').replace(/\/+$/, '');
  }
  /**
   * Age (minutes) after which an unconfirmed CREATED order is auto-cancelled. The
   * abandoned-order sweep runs platform-wide (no single depot in scope), so this
   * stays a no-arg getter; it still resolves a GLOBAL override through the cache.
   */
  get abandonMinutes(): number {
    return this.tunable('abandonMinutes', this.num('ORDER_ABANDON_MINUTES'));
  }
  /**
   * Age (hours) after which an order still sitting at CONFIRMED/PREPARING is treated as
   * stalled and auto-cancelled, giving back its stock hold. Deliberately far longer than
   * `abandonMinutes`: the depot has already accepted this order, so the sweep must not
   * pull it out from under a depot that is merely slow. Same platform-wide GLOBAL
   * resolution as the abandonment window.
   */
  /**
   * D1 kill switch: are subscription deliveries exempt from the stale sweep?
   *
   * On (default) is the fix — a scheduled delivery is never a sweep candidate in either
   * window. Off restores the pre-D1 behaviour exactly: scheduled orders age out like any
   * other, which is what to reach for if exempting them ever leaves stock reserved for
   * orders a depot has genuinely abandoned. Global, because the sweep has no depot scope.
   */
  get subscriptionSweepExempt(): boolean {
    return (
      this.tunable('subscriptionSweepExempt', this.num('ORDER_SUBSCRIPTION_SWEEP_EXEMPT')) === 1
    );
  }
  get stalledHours(): number {
    return this.tunable('stalledHours', this.num('ORDER_STALLED_HOURS'));
  }
  /** Minutes after a delivery before the customer is asked to rate it. Global: the sweep has no depot scope. */
  get reviewRequestDelayMinutes(): number {
    return this.tunable(
      'reviewRequestDelayMinutes',
      this.num('ORDER_REVIEW_REQUEST_DELAY_MINUTES'),
    );
  }
  /** Hours after a delivery beyond which it is too late to ask. */
  get reviewRequestWindowHours(): number {
    return this.tunable('reviewRequestWindowHours', this.num('ORDER_REVIEW_REQUEST_WINDOW_HOURS'));
  }
  /**
   * Fraction off the subtotal of every subscription delivery (spec 7b). Settings hold
   * whole percent (an operator types "5"); the pricing code wants 0.05. Scoped to the
   * depot the subscription's address routes to — the depot that funds the discount.
   */
  subscriptionDiscountRate(depotId: string | null = null): number {
    return (
      this.tunable(
        'subscriptionDiscountPct',
        this.num('ORDER_SUBSCRIPTION_DISCOUNT_PCT'),
        depotId,
      ) / 100
    );
  }
  /**
   * A1 kill switch: does the cart quote the depot's own price, or catalog base prices?
   *
   * Off is a genuine revert — checkout is untouched either way, because checkout has
   * always re-resolved prices itself and never asked the cart for one.
   */
  cartDepotPricing(depotId: string | null = null): boolean {
    return this.tunable('cartDepotPricing', this.num('ORDER_CART_DEPOT_PRICING'), depotId) === 1;
  }
  /**
   * B1 kill switch: may depot staff close a DELIVERED order by hand?
   *
   * Off removes the action from the screen and changes nothing else — delivery-service's
   * own advance keeps running, which is the behaviour this switch reverts to.
   */
  staffCompleteDelivered(depotId: string | null): boolean {
    return (
      this.tunable(
        'staffCompleteDelivered',
        this.num('ORDER_STAFF_COMPLETE_DELIVERED'),
        depotId,
      ) === 1
    );
  }
  /**
   * Express delivery, as the fulfilling depot has it configured. `fee` is charged, not
   * previewed: it used to be a constant in the checkout screen that the customer saw and
   * the order never included.
   */
  express(depotId: string | null): {
    enabled: boolean;
    fee: number;
    etaMinMinutes: number;
    etaMaxMinutes: number;
  } {
    return {
      enabled: this.tunable('expressEnabled', this.num('ORDER_EXPRESS_ENABLED'), depotId) === 1,
      fee: this.tunable('expressFee', this.num('ORDER_EXPRESS_FEE'), depotId),
      etaMinMinutes: this.tunable(
        'expressEtaMinMinutes',
        this.num('ORDER_EXPRESS_ETA_MIN_MINUTES'),
        depotId,
      ),
      etaMaxMinutes: this.tunable(
        'expressEtaMaxMinutes',
        this.num('ORDER_EXPRESS_ETA_MAX_MINUTES'),
        depotId,
      ),
    };
  }

  /**
   * C11: may this depot deliver a sale rung up at its own counter?
   *
   * Off means the counter refuses the request rather than taking the money and handing the
   * buyer a pick-up they did not ask for.
   */
  counterDelivery(depotId: string | null = null): boolean {
    return this.tunable('counterDelivery', this.num('ORDER_COUNTER_DELIVERY'), depotId) === 1;
  }

  /** See the `waOrder` setting: this depot takes WhatsApp orders. Off unless switched on. */
  waOrder(depotId: string): boolean {
    return this.tunable('waOrder', this.num('ORDER_WA_ORDER'), depotId) === 1;
  }

  /** See the `counterFirstOrderDailyCap` setting: first-time buyers per cashier per day. */
  counterFirstOrderDailyCap(depotId: string | null = null): number {
    return this.tunable(
      'counterFirstOrderDailyCap',
      this.num('ORDER_COUNTER_FIRST_ORDER_DAILY_CAP'),
      depotId,
    );
  }

  /**
   * Scheduled windows the depot offers, in the order they should be shown. Stored as one
   * comma-separated string because that is what the settings screen can edit; the write
   * path enforces the `HH.MM-HH.MM` shape, so a bad entry never reaches here.
   */
  deliverySlots(depotId: string | null): string[] {
    const def = SETTING_DEF_BY_KEY.deliverySlots;
    const raw = this.settings.effective(
      'deliverySlots',
      def.type,
      this.config.getOrThrow<string>('ORDER_DELIVERY_SLOTS'),
      depotId,
    ) as string;
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  /**
   * Nominal galon fill (ml) the water-meter variance is divided by to read as
   * "setara galon". Per-depot: a depot whose main line is 15L counts in 15L units.
   */
  meterReferenceVolumeMl(depotId: string | null = null): number {
    return this.tunable(
      'meterReferenceVolumeMl',
      this.num('ORDER_METER_REFERENCE_VOLUME_ML'),
      depotId,
    );
  }
  /** Litres of meter-vs-sales variance tolerated before the ops alert fires. */
  meterVarianceToleranceLiters(depotId: string | null = null): number {
    return this.tunable(
      'meterVarianceToleranceLiters',
      this.num('ORDER_METER_VARIANCE_TOLERANCE_LITERS'),
      depotId,
    );
  }
  /** #24: the tank's litre capacity. 0 = not configured, never a real zero-litre tank. */
  meterTankCapacityLiters(depotId: string | null = null): number {
    return this.tunable(
      'meterTankCapacityLiters',
      this.num('ORDER_METER_TANK_CAPACITY_LITERS'),
      depotId,
    );
  }
  /** Ops number for staff alerts. Blank disables alerting (dev default), never throws. */
  get alertPhone(): string {
    return this.config.get<string>('ORDER_ALERT_PHONE', '');
  }
  get corsOrigins(): string[] {
    return this.config
      .get<string>('CORS_ALLOWED_ORIGINS', 'http://localhost:3000')
      .split(',')
      .map((o) => o.trim())
      .filter((o) => o.length > 0);
  }
  get rateLimit(): { ttlSeconds: number; limit: number } {
    return { ttlSeconds: this.num('RATE_LIMIT_TTL_SECONDS'), limit: this.num('RATE_LIMIT_MAX') };
  }
  /**
   * Timezone that decides which calendar day a counter sale belongs to, and therefore
   * whether it can still be voided at the till. Mirrors depot-service's PRICING_TZ: the
   * cashier's day is the depot's day, not UTC's.
   */
  /**
   * Where a voided counter sale's refund is sent. Blank = a counter sale cannot be voided
   * at all, which is the honest failure: without it the order would be marked reversed while
   * payment-service still held the money.
   */
  get paymentServiceUrl(): string {
    return this.config.get<string>('PAYMENT_SERVICE_URL', '').replace(/\/+$/, '');
  }
  /**
   * Where on-time delivery is measured. Blank = the monthly review reports `slaPct` as null,
   * which is what it did unconditionally before — order-service has no delivery timings of
   * its own and must not invent a percentage from order status alone.
   */
  get deliveryServiceUrl(): string {
    return this.config.get<string>('DELIVERY_SERVICE_URL', '').replace(/\/+$/, '');
  }
  /**
   * Where the depot's payroll is. Blank = the monthly review reports net profit as null —
   * a profit computed from a payroll nobody could fetch is not a small error.
   */
  get hrServiceUrl(): string {
    return this.config.get<string>('HR_SERVICE_URL', '').replace(/\/+$/, '');
  }
  /**
   * The one business timezone (H-16). Every day/month boundary this service reckons —
   * the counter void window, the order number's date part, the daily/monthly reports —
   * comes from here, so they cannot disagree about which day it is.
   */
  get businessTimeZone(): string {
    return this.config.get<string>('PRICING_TZ', BUSINESS_TIME_ZONE);
  }
}
