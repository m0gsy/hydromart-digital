import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class CrmConfigService {
  constructor(private readonly config: ConfigService) {}

  private num(key: string): number {
    return Number(this.config.getOrThrow(key));
  }

  get nodeEnv(): string {
    return this.config.get<string>('NODE_ENV', 'development');
  }
  get isProduction(): boolean {
    return this.nodeEnv === 'production';
  }
  get port(): number {
    return this.num('CRM_SERVICE_PORT');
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
   * customer-service base URL for the CRM broadcast directory (FR-087 segmentation). Blank
   * disables segment targeting — a segment request then fails closed (SegmentUnavailableError).
   *
   * no-deploy-probe: fails CLOSED and loudly, on the request, to the caller. The deploy
   * probes credentials whose absence is SILENT (CMP-05); this one announces itself the
   * first time anybody asks for a segment, so a probe would add nothing.
   */
  get customerServiceUrl(): string {
    return this.config.get<string>('CUSTOMER_SERVICE_URL', '').trim();
  }

  /**
   * order-service base URL + the shared internal key, for resolving the ACTIVITY half of a
   * broadcast segment (lapsed / new / frequent / ordered-at-depot). Blank either one and an
   * activity segment fails closed — the campaign is refused rather than sent to a wider
   * audience than the one that was sized.
   */
  get orderServiceUrl(): string {
    return this.config.get<string>('ORDER_SERVICE_URL', '').trim();
  }
  /** HD-24: promo-service base URL, for the voucher a WhatsApp campaign offers. Blank = such a campaign is refused. */
  get promoServiceUrl(): string {
    return this.config.get<string>('PROMO_SERVICE_URL', '').trim();
  }
  /**
   * F8. auth-service base URL, for resolving which staff an ops alert about a depot should
   * wake. Already validated (and required in production) by env.validation for the
   * capability poller; this getter just names the second reader.
   */
  get authServiceUrl(): string {
    return this.config.get<string>('AUTH_SERVICE_URL', '').trim();
  }
  /** depot-service base URL, for who oversees a depot. Blank = only the depot's own staff are woken. */
  get depotServiceUrl(): string {
    return this.config.get<string>('DEPOT_SERVICE_URL', '').trim();
  }
  /**
   * admin-service base URL, for staff push-toggle preferences and the staff email channel. Blank =
   * every toggle reads as on, and no notification is emailed.
   */
  get adminServiceUrl(): string {
    return this.config.get<string>('ADMIN_SERVICE_URL', '').trim();
  }
  /** loyalty-service base URL, for the point lots about to expire (HD-18). Blank = that reminder fails 503. */
  get loyaltyServiceUrl(): string {
    return this.config.get<string>('LOYALTY_SERVICE_URL', '').trim();
  }
  /** dashboard-service base URL, for the approval queues of the morning summary (AI-9). */
  get dashboardServiceUrl(): string {
    return this.config.get<string>('DASHBOARD_SERVICE_URL', '').trim().replace(/\/+$/, '');
  }
  /** AI web origin, for the link in the weekly Sales report email (AI-26). Blank = that notice fails 503. */
  get aiWebUrl(): string {
    return this.config.get<string>('AI_WEB_URL', '').trim().replace(/\/+$/, '');
  }
  get internalServiceKey(): string {
    return this.config.get<string>('INTERNAL_SERVICE_KEY', '').trim();
  }

  /**
   * VAPID keypair + subject for Web Push (design 7b transport). Blank public/private keys
   * disable push (the adapter no-ops); the app still stores notifications + sends WhatsApp.
   */
  get vapid(): { publicKey: string; privateKey: string; subject: string } {
    return {
      publicKey: this.config.get<string>('VAPID_PUBLIC_KEY', '').trim(),
      privateKey: this.config.get<string>('VAPID_PRIVATE_KEY', '').trim(),
      subject: this.config.get<string>('VAPID_SUBJECT', 'mailto:ops@hydromart.id').trim(),
    };
  }

  /**
   * Firebase service-account credentials for FCM HTTP v1 — the Android transport. Blank
   * values disable Android push exactly as blank VAPID keys disable browser push: CI has
   * no Firebase project, and a service that cannot boot without one cannot be tested.
   *
   * The private key arrives from env with its newlines escaped, because that is the only
   * way a PEM survives a .env file and a docker-compose `environment:` block. They have to
   * be turned back into real ones or `createSign` rejects the key as malformed — which
   * surfaces much later as "every Android push fails" rather than as a config error.
   */
  get fcm(): { projectId: string; clientEmail: string; privateKey: string } {
    return {
      projectId: this.config.get<string>('FCM_PROJECT_ID', '').trim(),
      clientEmail: this.config.get<string>('FCM_CLIENT_EMAIL', '').trim(),
      privateKey: this.config.get<string>('FCM_PRIVATE_KEY', '').trim().replace(/\\n/g, '\n'),
    };
  }

  /**
   * WhatsApp number 1 (HD-12/HD-13). Everything blank is OFF: `ready` is false, nothing is sent and
   * nothing is answered. A half-filled set also reads as not ready, with the missing KEY NAMES (never the
   * values) so HQ can see what is left, and it never blocks boot: a bad env-set must not take crm down.
   * no-deploy-probe: WhatsApp is switched on deliberately by the owner; an incomplete set shows as OFF with the missing key names on /hq/whatsapp
   */
  get whatsapp(): {
    enabled: boolean;
    ready: boolean;
    /** HD-24: marketing sends, on top of `ready`. */
    marketing: boolean;
    missing: string[];
    accessToken: string;
    appSecret: string;
    verifyToken: string;
    phoneNumberId1: string;
    wabaId1: string;
    graphVersion: string;
    number1E164: string;
    legalEntityName: string;
    peerMaxAgeSeconds: number;
    sharedInbox: boolean;
  } {
    const str = (key: string): string => this.config.get<string>(key, '').trim();
    const enabled = str('WA_ENABLED').toLowerCase() === 'true';
    const required = [
      'WA_ACCESS_TOKEN',
      'WA_APP_SECRET',
      'WA_VERIFY_TOKEN',
      'WA_PHONE_NUMBER_ID_1',
      'WA_WABA_ID_1',
      'WA_GRAPH_VERSION',
      'WA_NUMBER_1_E164',
      'WA_LEGAL_ENTITY_NAME',
    ];
    const missing = enabled ? required.filter((key) => !str(key)) : [];
    // Policy value, not a price: three missed 60 s polls of the AI web before its STOP list counts as stale.
    const peerMaxAge = Number(str('WA_PEER_MAX_AGE_SECONDS'));
    return {
      enabled,
      ready: enabled && missing.length === 0,
      marketing: enabled && missing.length === 0 && str('WA_MARKETING_ENABLED').toLowerCase() === 'true',
      missing,
      accessToken: str('WA_ACCESS_TOKEN'),
      appSecret: str('WA_APP_SECRET'),
      verifyToken: str('WA_VERIFY_TOKEN'),
      phoneNumberId1: str('WA_PHONE_NUMBER_ID_1'),
      wabaId1: str('WA_WABA_ID_1'),
      graphVersion: str('WA_GRAPH_VERSION'),
      number1E164: str('WA_NUMBER_1_E164'),
      legalEntityName: str('WA_LEGAL_ENTITY_NAME'),
      sharedInbox: str('WA_SHARED_INBOX').toLowerCase() === 'true',
      peerMaxAgeSeconds: Number.isFinite(peerMaxAge) && peerMaxAge > 0 ? peerMaxAge : 180,
    };
  }
}
