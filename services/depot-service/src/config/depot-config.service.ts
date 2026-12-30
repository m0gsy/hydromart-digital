import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BUSINESS_TIME_ZONE, SettingsCache } from '@hydromart/platform';

import { SETTING_DEF_BY_KEY } from './setting-defs';

/** The private bucket finding photos go to, or null while the owner has not set one up. */
export interface VisitS3Settings {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

@Injectable()
export class DepotConfigService implements OnModuleInit {
  constructor(
    private readonly config: ConfigService,
    private readonly settings: SettingsCache,
  ) {}

  /** HD-22: a typo in FRANCHISE_LEAD_FORM_URL must never stop the service; say so once, key only. */
  onModuleInit(): void {
    const raw = this.config.get<string>('FRANCHISE_LEAD_FORM_URL', '').trim();
    if (raw && !this.franchiseLeadFormUrl) {
      new Logger(DepotConfigService.name).warn('FRANCHISE_LEAD_FORM_URL is not a valid https URL; the /waralaba cutover stays off');
    }
  }

  private num(key: string): number {
    return Number(this.config.getOrThrow(key));
  }

  /**
   * Effective business value: depot override ?? global override ?? `envValue`.
   * `envValue` is always the getter's own current ENV read (not
   * `SETTING_DEF_BY_KEY[key].envDefault` — that field is only the UI's documented
   * default and, for a couple of keys, intentionally differs from the real ENV
   * default; using it here would silently change today's behavior).
   */
  private tunable(key: string, envValue: number, depotId: string | null): number {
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
    return this.num('DEPOT_SERVICE_PORT');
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
  // Low-stock alerting (optional). Both blank in dev = feature off (no alert emitted).
  get crmServiceUrl(): string {
    return this.config.get<string>('CRM_SERVICE_URL', '');
  }
  /**
   * HD-22: where prospective partners apply now (the AI web form). Blank or anything that is
   * not an https URL = null = /waralaba keeps its own form, exactly as before.
   */
  get franchiseLeadFormUrl(): string | null {
    const url = this.config.get<string>('FRANCHISE_LEAD_FORM_URL', '').trim();
    return /^https:\/\/[^\s]+$/i.test(url) ? url : null;
  }
  get alertPhone(): string {
    return this.config.get<string>('DEPOT_ALERT_PHONE', '');
  }
  /** Customer contact lookup for the gallon reminder sweep. Blank = reminders cannot be addressed. */
  get customerServiceUrl(): string {
    return this.config.get<string>('CUSTOMER_SERVICE_URL', '').replace(/\/+$/, '');
  }
  /** Catalog read for PRODUK line validation. Blank = accept lines unvalidated. */
  get productServiceUrl(): string {
    return this.config.get<string>('PRODUCT_SERVICE_URL', '').replace(/\/+$/, '');
  }
  // Closing a cashier's shift asks payment-service what that depot's drawer took. Blank =
  // the shift cannot be closed at all; a made-up "expected" would accuse a cashier of a
  // shortfall that only ever existed in the config.
  get paymentServiceUrl(): string {
    return this.config.get<string>('PAYMENT_SERVICE_URL', '');
  }
  // Closing a day's books asks delivery-service what COD the depot accepted. Blank = the
  // day cannot be closed: counting only the counter cash and calling it the day's takings
  // is worse than refusing.
  get deliveryServiceUrl(): string {
    return this.config.get<string>('DELIVERY_SERVICE_URL', '').replace(/\/+$/, '');
  }
  /**
   * D10: the subscription engine. A depot-created plan is made THERE, not here — growing a
   * second engine in this service would inherit none of what D1, D2, D4, D6, D8 and D9
   * repaired. Blank means the console cannot create one, and says so rather than saving a
   * row nothing will ever run.
   */
  get orderServiceUrl(): string {
    return this.config.get<string>('ORDER_SERVICE_URL', '').replace(/\/+$/, '');
  }
  /** Shared secret sent as x-internal-key on the crm internal notification call. */
  get internalServiceKey(): string {
    return this.config.get<string>('INTERNAL_SERVICE_KEY', '');
  }
  /**
   * CA-2-58: admin-service, where head office's complaint queue lives. A customer complaint
   * recorded here is mirrored there so the two records finally meet. Blank = no mirror, and
   * the incident says so on its own row rather than pretending it was forwarded.
   */
  get adminServiceUrl(): string {
    return this.config.get<string>('ADMIN_SERVICE_URL', '').replace(/\/+$/, '');
  }
  /** hr-service: which SOP version is in force at a depot (visit checklists). Blank = no SOP shown. */
  get hrServiceUrl(): string {
    return this.config.get<string>('HR_SERVICE_URL', '').replace(/\/+$/, '');
  }
  /**
   * payout-service: the expense claims a depot approved, for the cash book's "Keluar". Blank =
   * that figure reads "—" on the screen (fail-soft), never 0.
   */
  get payoutServiceUrl(): string {
    return this.config.get<string>('PAYOUT_SERVICE_URL', '').replace(/\/+$/, '');
  }
  /** auth-service base URL — where the shared audit trail lives (H-29). */
  get authServiceUrl(): string {
    return this.config.get<string>('AUTH_SERVICE_URL', '').replace(/\/+$/, '');
  }
  // Static-QRIS image storage. Same contract as product/auth/delivery-service: the URL
  // handed back is absolute, because the customer's payment screen renders it directly.
  get storageLocalDir(): string {
    return this.config.get<string>('STORAGE_LOCAL_DIR', './var/uploads');
  }
  get storagePublicBaseUrl(): string {
    return this.config
      .get<string>('STORAGE_PUBLIC_BASE_URL', 'http://localhost:3007')
      .replace(/\/+$/, '');
  }
  get storageDriver(): 'local' | 's3' {
    return this.config.get<string>('STORAGE_DRIVER', 'local') === 's3' ? 's3' : 'local';
  }
  get s3(): {
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
  } {
    return {
      endpoint: this.config.getOrThrow<string>('STORAGE_S3_ENDPOINT'),
      region: this.config.get<string>('STORAGE_S3_REGION', 'auto'),
      bucket: this.config.getOrThrow<string>('STORAGE_S3_BUCKET'),
      accessKeyId: this.config.getOrThrow<string>('STORAGE_S3_ACCESS_KEY_ID'),
      secretAccessKey: this.config.getOrThrow<string>('STORAGE_S3_SECRET_ACCESS_KEY'),
    };
  }
  /**
   * Private bucket for finding photos (HD-15B): the shared endpoint and region, bucket
   * hydromart-visits, objects under the `visits/` prefix. The key is the delivery account's unless a
   * dedicated one is set (compose fallback; owner, 27 Nov 2026: NEO keys are per account).
   */
  get visitS3(): VisitS3Settings | null {
    const bucket = this.config.get<string>('VISIT_STORAGE_S3_BUCKET', '');
    const accessKeyId = this.config.get<string>('VISIT_STORAGE_S3_ACCESS_KEY_ID', '');
    const secretAccessKey = this.config.get<string>('VISIT_STORAGE_S3_SECRET_ACCESS_KEY', '');
    // Optional on purpose: until the bucket is named, photo upload answers 503 and everything else
    // about visits works.
    if (!bucket || !accessKeyId || !secretAccessKey) return null;
    return {
      endpoint: this.config.getOrThrow<string>('STORAGE_S3_ENDPOINT'),
      region: this.config.get<string>('STORAGE_S3_REGION', 'auto'),
      bucket,
      accessKeyId,
      secretAccessKey,
    };
  }
  /**
   * The zone every business day boundary is measured in (H-16). One getter, because a
   * pricing rule's "today" and a daily close's "today" have to be the same day.
   */
  get businessTimeZone(): string {
    return this.config.get<string>('PRICING_TZ', BUSINESS_TIME_ZONE);
  }
  get pricingTimeZone(): string {
    return this.businessTimeZone;
  }
  /** Per-gallon deposit refunded on a courier-recorded return (design 2e). Server derives
   *  the refund as GALLON_DEPOSIT_IDR × quantity — the courier never enters an amount. */
  gallonDepositIdr(depotId: string | null = null): number {
    return this.tunable('gallonDepositIdr', this.num('GALLON_DEPOSIT_IDR'), depotId);
  }
  /** Days a customer may hold a depot's gallons before they count as overdue. */
  gallonMaxHoldDays(depotId: string | null = null): number {
    return this.tunable('gallonMaxHoldDays', this.num('GALLON_MAX_HOLD_DAYS'), depotId);
  }
  /**
   * HD-15B: how many metres from the depot's map point a supervisor may check in. 0 = not fenced
   * (the visit is still recorded, flagged `fenceChecked: false`). Per-depot override allowed.
   */
  visitCheckInRadiusM(depotId: string | null = null): number {
    return this.tunable('visitCheckInRadiusM', this.num('VISIT_CHECKIN_RADIUS_M'), depotId);
  }
  /**
   * HD-15B PR-6: supervisor-visit notices (findings, overdue follow-ups) go out. Off until the Ops
   * build that shows the visit screens is on phones: a push to a route an older app lacks lands on '/'.
   */
  get visitNotifyEnabled(): boolean {
    return String(this.config.get('VISIT_NOTIFY_ENABLED', 'false')) === 'true';
  }
  /** INV-2: how old (minutes) a stock hold must be before the hold sweep looks at its order. */
  get holdReconcileMinutes(): number {
    return this.num('DEPOT_HOLD_RECONCILE_MINUTES');
  }
  /** Days between reminders to one overdue customer. */
  gallonReminderEveryDays(depotId: string | null = null): number {
    return this.tunable('gallonReminderEveryDays', this.num('GALLON_REMINDER_EVERY_DAYS'), depotId);
  }
  /** Manager approval queue: value changes at/under this rupiah amount auto-pass without review. */
  approvalAutoPassIdr(depotId: string | null = null): number {
    return this.tunable('approvalAutoPassIdr', this.num('APPROVAL_AUTO_PASS_IDR'), depotId);
  }
  /**
   * Customer self-pickup through the app ("ambil sendiri"). Off until head office (network row)
   * or the depot itself (its own row, which wins) turns it on. The default is the constant 0:
   * there is deliberately no env variable behind it.
   */
  pickupEnabled(depotId: string | null = null): boolean {
    return this.tunable('pickupEnabled', 0, depotId) === 1;
  }
}
