import { internalServiceKey, optionalSecret, loginTokenSecret, requiredSecret } from '@hydromart/platform';
import * as Joi from 'joi';

import { parseMachineAccounts, parseSigningKey } from './external-access';
import { parseTotpKey } from '../infrastructure/security/totp';

/** Joi custom rule: blank, or a key parseSigningKey accepts (it throws, Joi reports it). */
function signingKey(value: string): string {
  if (value.trim()) parseSigningKey(value.trim());
  return value;
}

/** Joi custom rule: blank, or 32 bytes in base64 (parseTotpKey throws, Joi reports it). */
function totpKey(value: string): string {
  if (value.trim()) parseTotpKey(value.trim());
  return value;
}

/**
 * The only way to run the log-printing OTP channel under NODE_ENV=production. Exists for
 * the E2E stack, which is production-parity by design and scrapes codes from the auth log.
 */
/**
 * AI-3b: the AI web callback a handoff code is sent to. Compared by exact string, so it must be
 * the very string a URL parser writes back (the page re-serialises it), with no userinfo, query
 * or fragment to smuggle anything through, and https outside a laptop: a code in clear text is
 * a token for whoever reads the wire.
 */
export function aiWebReturnUrl(value: string): string {
  if (value === '') return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('AI_WEB_RETURN_URL is not a URL');
  }
  if (url.href !== value) throw new Error(`AI_WEB_RETURN_URL must be written as ${url.href}`);
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('AI_WEB_RETURN_URL may not carry a user, a query or a fragment');
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('AI_WEB_RETURN_URL must be https (http only for localhost)');
  }
  return value;
}

export const CONSOLE_ACK = 'yes-this-prints-login-codes-to-the-log';

/**
 * Boot-time validation of environment variables. The application refuses to start
 * with missing or malformed configuration (fail fast — no silent misconfiguration).
 */
export const envValidationSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'test', 'production').default('development'),
  AUTH_SERVICE_PORT: Joi.number().port().default(3001),
  // Where a multi-depot caller's depot set is resolved (DepotScopeGuard). Optional rather
  // than required: without it the guard falls back to the depot on the caller's own token,
  // which narrows access and never widens it — auth-service must still boot and sign people
  // in when depot-service is unreachable.
  DEPOT_SERVICE_URL: Joi.string().uri().optional(),

  AUTH_DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgres', 'postgresql'] })
    .required(),

  JWT_ACCESS_SECRET: loginTokenSecret(),
  JWT_REFRESH_SECRET: requiredSecret(32),
  JWT_ACCESS_TTL: Joi.number().integer().positive().default(900),
  JWT_REFRESH_TTL: Joi.number().integer().positive().default(2592000),

  OTP_TTL_SECONDS: Joi.number().integer().positive().max(600).default(300),
  OTP_LENGTH: Joi.number().integer().min(4).max(8).default(6),
  OTP_MAX_ATTEMPTS: Joi.number().integer().positive().default(5),
  OTP_RESEND_COOLDOWN_SECONDS: Joi.number().integer().positive().default(60),
  // AUTH-1: how many codes one number may be sent in any 24 hours, whatever they were for. The
  // cooldown above is a minute per purpose, which is 1,440 paid SMS a day to one stranger's phone
  // (more, with the purposes alternated). A person needs a handful: real volume is 1-18 codes a
  // DAY across the whole platform. It is per number, so it does not touch the gateway's per-IP
  // tier; a number that sends no SMS (the Play reviewer's fixed code) is exempt.
  //
  // 20 Dec (owner): 30 a number, of which one requesting address may spend 10. With one cap of 10,
  // a stranger who knew the number could spend the owner's whole day from one address; now they
  // spend 10 and the owner, asking from their own address, still gets a code.
  OTP_DAILY_MAX_PER_NUMBER: Joi.number().integer().positive().default(30),
  OTP_DAILY_MAX_PER_NUMBER_IP: Joi.number().integer().positive().default(10),
  // `console` writes the login code into the container log, where anyone who can read logs
  // can sign in as any customer. It is a dev channel, so production must name a real one —
  // fail at boot rather than run a whole deploy quietly broadcasting OTPs.
  //
  // The one exception is the E2E stack, which runs NODE_ENV=production on purpose (prod
  // parity) and reads codes back from the auth log. It says so out loud via OTP_CONSOLE_ACK
  // below; the value is deliberately unpleasant so nobody sets it out of habit.
  OTP_DELIVERY_CHANNEL: Joi.string().valid('console', 'sms', 'zenziva').default('console'),
  OTP_CONSOLE_ACK: Joi.string().allow('').default(''),
  OTP_PEPPER: requiredSecret(16),

  // J6: the Play reviewer cannot receive an Indonesian SMS, and "we could not sign in" is
  // the most common rejection for an app that is entirely behind a login. One nominated
  // phone number gets a FIXED code instead of a random one — issued, hashed, stored,
  // expired, attempt-limited and consumed exactly like any other, because there is no
  // shortcut in the verify path at all and there must never be one. It is not delivered:
  // the reviewer reads the code off the Play listing, and the number may be a SIM nobody
  // here owns.
  //
  // Both blank = the feature does not exist. A phone WITHOUT a code fails at boot rather
  // than half-enabling — that number would keep getting random codes while looking
  // configured, which is the failure you find during review and not before. A code
  // without a phone is inert and matches nothing.
  //
  // Whoever knows this pair can sign in as these accounts, so each must be a dedicated
  // demo account with no real orders — never a real person's number. The customer binary
  // needs a CUSTOMER and Ops needs a staff role, and one phone carries one role, so this
  // is a comma-separated LIST: one number per binary, both reviewable at once. Point the
  // staff one at a demo depot — a reviewer on a production depot reads live customer PII.
  REVIEWER_PHONE: Joi.string().allow('').default(''),
  REVIEWER_OTP_CODE: Joi.string()
    .allow('')
    .pattern(/^\d*$/, 'digits')
    .default('')
    .when('REVIEWER_PHONE', {
      is: Joi.string().min(1).required(),
      then: Joi.string().min(4).required(),
    }),
  /*
   * AUTH-8: the day the fixed code stops working, whatever the other two say.
   *
   * The pair above is set once for a review that lasts days, and nothing ever turns it off
   * again — it survives every deploy until somebody remembers a variable nobody looks at.
   * That is what made a documented trade into a standing backdoor. Required as soon as a
   * reviewer phone is configured, and read on every issue rather than at boot, so the
   * feature dies on its own schedule with no restart and no reminder.
   */
  REVIEWER_OTP_EXPIRES_AT: Joi.string()
    .allow('')
    .isoDate()
    .default('')
    .when('REVIEWER_PHONE', {
      is: Joi.string().min(1).required(),
      then: Joi.string().isoDate().required(),
    }),

  /*
   * HD-3: ES256 tokens for the AI web and machine accounts. Blank signing key = the
   * feature is off (an empty JWKS, the kill switch). A value that does not parse fails the
   * boot rather than looking configured while every token is refused.
   */
  AI_TOKEN_SIGNING_KEY: Joi.string().allow('').default('').custom(signingKey),
  /**
   * AI-3b: the AI web's handoff callback, exactly (https://<ai web>/masuk/callback). A handoff
   * code is sent there and nowhere else; blank = no handoff page works (503).
   */
  AI_WEB_RETURN_URL: Joi.string().allow('').default('').custom(aiWebReturnUrl),
  AI_TOKEN_SIGNING_KEY_PREVIOUS: Joi.string().allow('').default('').custom(signingKey),
  MACHINE_ACCOUNTS: Joi.string()
    .allow('')
    .default('')
    .custom((value: string) => {
      parseMachineAccounts(value);
      return value;
    }),
  /*
   * HD-4: seals the authenticator secrets and keys the recovery-code hashes and the
   * second-factor tickets. Blank = no authenticator: setting one up answers 503, and so
   * does an AI-web sign-in for the roles that need one. Changing it voids every enrolment.
   */
  TOTP_ENCRYPTION_KEY: Joi.string().allow('').default('').custom(totpKey),

  // Registration welcome via crm-service (internal service auth). Both blank = disabled.
  CRM_SERVICE_URL: Joi.string().uri().allow('').default(''),
  // UU PDP tahap 1 (item 13). Blank is allowed so a dev box boots without it; the
  // adapter then fails closed at call time rather than silently half-processing.
  CUSTOMER_SERVICE_URL: Joi.string().uri().allow('').default(''),
  // hr-service, for the employee row behind an invited staff account. Blank is allowed so
  // the service still boots, but an invite then fails 503 rather than half-creating a person.
  HR_SERVICE_URL: Joi.string().uri().allow('').default(''),
  INTERNAL_SERVICE_KEY: internalServiceKey(),
  // PLAT-5: accepted alongside INTERNAL_SERVICE_KEY during a rotation, so moving to a new
  // key is a two-step roll instead of a flag day across all seventeen services. Blank
  // (the default) means no rotation in progress.
  INTERNAL_SERVICE_KEY_PREVIOUS: optionalSecret(16),
  // F-033: public keys a login token may be signed with; scripts/service-keys.cjs writes them.
  ACCESS_TOKEN_PUBLIC_KEYS: Joi.string().allow('').default(''),
  // The private half, for this service alone. Blank = sign with JWT_ACCESS_SECRET (a developer machine).
  ACCESS_TOKEN_SIGNING_KEY: Joi.string().allow('').default('').custom(signingKey),
  // CA-2-06: where the idle-session limit lives. Blank = no idle limit (fail-open).
  ADMIN_SERVICE_URL: Joi.string().allow('').default(''),

  SMS_API_BASE_URL: Joi.string().uri().allow('').optional(),
  SMS_API_TOKEN: Joi.string().allow('').optional(),
  SMS_SENDER_ID: Joi.string().allow('').default('HYDROMART'),

  // Zenziva masking SMS (OTP_DELIVERY_CHANNEL=zenziva). Credentials come from the
  // Zenziva console's HTTP API panel; the sender mask is configured there, not here.
  ZENZIVA_BASE_URL: Joi.string().uri().default('https://console.zenziva.net'),
  ZENZIVA_USERKEY: Joi.string().allow('').optional(),
  ZENZIVA_PASSKEY: Joi.string().allow('').optional(),

  // Root dir the local-disk storage adapter writes avatar images under (dev).
  STORAGE_LOCAL_DIR: Joi.string().default('./var/uploads'),
  // Public base URL uploaded images are reachable at. Local: returned URLs are
  // `${STORAGE_PUBLIC_BASE_URL}/uploads/<key>`. In production it MUST be a real
  // public origin (a localhost value would bake unreachable image URLs into the
  // account); dev falls back to this service direct.
  STORAGE_PUBLIC_BASE_URL: Joi.string()
    .uri()
    .when('NODE_ENV', {
      is: 'production',
      then: Joi.string()
        .uri()
        .pattern(/localhost|127\.0\.0\.1/, { invert: true })
        .required(),
      otherwise: Joi.string().uri().default('http://localhost:3001'),
    }),
  // Which storage adapter backs uploads: 'local' (disk, dev) or 's3' (BiznetGio NEO
  // / any S3-compatible endpoint, prod). The STORAGE_S3_* keys are required when 's3'.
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

  CORS_ALLOWED_ORIGINS: Joi.string().default('http://localhost:3000'),
  RATE_LIMIT_TTL_SECONDS: Joi.number().integer().positive().default(60),
  RATE_LIMIT_MAX: Joi.number().integer().positive().default(100),
})
  // If a delivery channel is selected, its provider credentials must be present.
  // `.required()` in the condition is load-bearing: a Joi key is optional by default,
  // so `valid('sms')` alone is also satisfied by OTP_DELIVERY_CHANNEL being *absent* —
  // which would demand that channel's credentials from every deploy that never picked
  // it. The key carries a `console` default, so absent must not match.
  .when(Joi.object({ OTP_DELIVERY_CHANNEL: Joi.valid('sms').required() }).unknown(), {
    // `.invalid('')` for the same reason as the zenziva branch below: concat unions the
    // allowed values, so `.required()` on a base that `.allow('')` only means "present".
    then: Joi.object({
      SMS_API_BASE_URL: Joi.string().uri().invalid('').required(),
      SMS_API_TOKEN: Joi.string().invalid('').required(),
    }),
  })
  .when(Joi.object({ OTP_DELIVERY_CHANNEL: Joi.valid('zenziva').required() }).unknown(), {
    // `.invalid('')`, not just `.required()` — for the exact reason the branch below spells
    // out for the channel: a `when` branch is CONCAT'ed onto the base key, and concat UNIONS
    // allowed values. The base is `Joi.string().allow('').optional()`, so `.required()` alone
    // only means "must be PRESENT", and the empty string stays allowed.
    //
    // That is not a theoretical gap. docker-compose.prod.yml:107-110 interpolates these with
    // `:-`, so the key is ALWAYS present — which makes "absent", the one case `.required()`
    // catches, the one case production cannot produce. An empty ZENZIVA_USERKEY booted green
    // and then failed at the first send, per customer, with nothing upstream saying why.
    then: Joi.object({
      ZENZIVA_USERKEY: Joi.string().invalid('').required(),
      ZENZIVA_PASSKEY: Joi.string().invalid('').required(),
    }),
  })
  // H-26: production must name a real channel. `console` only prints the code into the
  // container log, so a deploy left on it is one log read away from signing in as any
  // customer — and the prod compose used to fall back to it silently.
  .when(
    Joi.object({
      NODE_ENV: Joi.valid('production').required(),
      OTP_CONSOLE_ACK: Joi.invalid(CONSOLE_ACK),
    }).unknown(),
    // `.invalid()`, not `.valid()`: a `when` branch is concat'ed onto the base key, and
    // concat UNIONS allowed values — so re-listing sms/zenziva would leave console allowed.
    { then: Joi.object({ OTP_DELIVERY_CHANNEL: Joi.invalid('console').required() }) },
  );
