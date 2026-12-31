import { internalServiceKey, optionalSecret, loginTokenSecret, requiredSecret } from '@hydromart/platform';
import * as Joi from 'joi';

/** Boot-time env validation — fail fast on missing/malformed config. */
export const envValidationSchema = Joi.object({
  // One business timezone for the whole platform (H-16); see @hydromart/platform.
  PRICING_TZ: Joi.string().default('Asia/Jakarta'),
  NODE_ENV: Joi.string().valid('development', 'test', 'production').default('development'),
  CUSTOMER_SERVICE_PORT: Joi.number().port().default(3002),
  CUSTOMER_DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgres', 'postgresql'] })
    .required(),
  JWT_ACCESS_SECRET: loginTokenSecret(),
  CORS_ALLOWED_ORIGINS: Joi.string().default('http://localhost:3000'),
  RATE_LIMIT_TTL_SECONDS: Joi.number().integer().positive().default(60),
  RATE_LIMIT_MAX: Joi.number().integer().positive().default(100),
  MAX_ADDRESSES_PER_CUSTOMER: Joi.number().integer().positive().max(100).default(20),
  // Birthday promo (FR-091). Blank LOYALTY_SERVICE_URL = feature disabled (non-breaking).
  LOYALTY_SERVICE_URL: Joi.string().allow('').default(''),
  // Favourite catalog check. Blank = check skipped (unknown product ids are accepted).
  PRODUCT_SERVICE_URL: Joi.string().allow('').default(''),
  // auth-service base URL for pre-registering imported customers. Blank -> every import
  // row fails (503) rather than writing CRM data for an identity that doesn't exist.
  AUTH_SERVICE_URL: Joi.string().allow('').default(''),
  BIRTHDAY_REWARD_POINTS: Joi.number().integer().positive().default(250),
  // Shared service-to-service secret authenticating the birthday reward call to
  // loyalty. Blank = fail-closed (birthday sweep can't award, retries next run).
  INTERNAL_SERVICE_KEY: internalServiceKey(),
  // PLAT-5: accepted alongside INTERNAL_SERVICE_KEY during a rotation, so moving to a new
  // key is a two-step roll instead of a flag day across all seventeen services. Blank
  // (the default) means no rotation in progress.
  INTERNAL_SERVICE_KEY_PREVIOUS: optionalSecret(16),
  ORDER_SERVICE_URL: Joi.string().uri().allow('').default(''),
  // Agen registration-photo storage (SOP §7). Same names and same rules as depot-service:
  // in production the public base URL must be a real origin, because the stored URL is
  // absolute and rendered by consoles that cannot reach a localhost value.
  STORAGE_LOCAL_DIR: Joi.string().default('./var/uploads'),
  STORAGE_PUBLIC_BASE_URL: Joi.string()
    .uri()
    .when('NODE_ENV', {
      is: 'production',
      then: Joi.string()
        .uri()
        .pattern(/localhost|127\.0\.0\.1/, { invert: true })
        .required(),
      otherwise: Joi.string().uri().default('http://localhost:3003'),
    }),
  STORAGE_DRIVER: Joi.string().valid('local', 's3').default('local'),
  STORAGE_S3_ENDPOINT: Joi.string()
    .uri()
    .when('STORAGE_DRIVER', { is: 's3', then: Joi.required() }),
  STORAGE_S3_REGION: Joi.string().default('auto'),
  STORAGE_S3_BUCKET: Joi.string().when('STORAGE_DRIVER', { is: 's3', then: Joi.required() }),
  STORAGE_S3_ACCESS_KEY_ID: Joi.string().when('STORAGE_DRIVER', {
    is: 's3',
    then: Joi.required(),
  }),
  STORAGE_S3_SECRET_ACCESS_KEY: Joi.string().when('STORAGE_DRIVER', {
    is: 's3',
    then: Joi.required(),
  }),
  CRM_NEW_DAYS: Joi.number().integer().positive().default(30),
  CRM_ACTIVE_DAYS: Joi.number().integer().positive().default(90),
  CRM_FOLLOWUP_DAYS: Joi.number().integer().positive().default(60),
  // Q-6: also from x-shared. The depot-scope resolver fails CLOSED on it, so an
  // unset value does not degrade tenant isolation — it refuses every scoped request.
  //
  // J-2 reads the same key for the directory's gallons-on-loan and deposit-held columns;
  // blank there means both render "belum tersambung" rather than a zero nobody checked.
  DEPOT_SERVICE_URL: Joi.string()
    .uri()
    .allow('')
    .default('')
    .when('NODE_ENV', { is: 'production', then: Joi.string().uri().required().invalid('') }),
  // S2: the depot CRM card's churn band. Blank = the card renders "—", which is what it
  // did unconditionally before — never LOW, which is a claim nobody measured.
  FORECAST_SERVICE_URL: Joi.string().uri().allow('').default(''),
  // K4.2 agen price-change notice. Blank = the change still applies and is still audited;
  // only the message to the agen is dropped, which is the fail-open half of that feature.
  CRM_SERVICE_URL: Joi.string().uri().allow('').default(''),
  // AREA-1: HMAC key of the B2B do-not-contact list. Required: a blank key would hash every entry the
  // same way and the list could be rebuilt by anyone. NEVER ROTATE: every stored hash would stop matching.
  PROSPECT_DNC_HMAC_KEY: requiredSecret(32),
  // AREA-1b: how close (metres) a salesperson must be to the pin to check in at a B2B prospect. Open-data pins
  // are rough, so wider than a depot visit; the GPS accuracy must be inside it too. Owner decision 27 Nov: 200.
  PROSPECT_VISIT_RADIUS_M: Joi.number().positive().max(5000).default(200),
});
