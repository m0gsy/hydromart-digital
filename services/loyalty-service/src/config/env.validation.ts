import { internalServiceKey, optionalSecret, loginTokenSecret } from '@hydromart/platform';
import * as Joi from 'joi';

export const envValidationSchema = Joi.object({
  // One business timezone for the whole platform (H-16); see @hydromart/platform.
  PRICING_TZ: Joi.string().default('Asia/Jakarta'),
  NODE_ENV: Joi.string().valid('development', 'test', 'production').default('development'),
  LOYALTY_SERVICE_PORT: Joi.number().port().default(3009),
  LOYALTY_DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgres', 'postgresql'] })
    .required(),
  JWT_ACCESS_SECRET: loginTokenSecret(),
  CORS_ALLOWED_ORIGINS: Joi.string().default('http://localhost:3000'),
  RATE_LIMIT_TTL_SECONDS: Joi.number().integer().positive().default(60),
  RATE_LIMIT_MAX: Joi.number().integer().positive().default(100),
  LOYALTY_EARN_RATE_RUPIAH: Joi.number().integer().positive().default(1000),
  LOYALTY_POINT_EXPIRY_MONTHS: Joi.number().integer().positive().default(12),
  // LOY-2: ceiling on one manual points correction. Tunable per depot in the console.
  LOYALTY_ADJUST_MAX_POINTS: Joi.number().integer().positive().default(1000),
  // PAR-01: the expiry sweep is scheduled but inert until this is 1. Defaults OFF so the
  // release that connects it cannot expire a backlog of points nobody decided to expire.
  LOYALTY_POINT_EXPIRY_SWEEP_ENABLED: Joi.number().integer().min(0).max(1).default(0),
  // Shared service-to-service secret guarding /loyalty/earn + /loyalty/reward
  // (system-triggered). Blank = fail-closed (internal calls rejected).
  INTERNAL_SERVICE_KEY: internalServiceKey(),
  // PLAT-5: accepted alongside INTERNAL_SERVICE_KEY during a rotation, so moving to a new
  // key is a two-step roll instead of a flag day across all seventeen services. Blank
  // (the default) means no rotation in progress.
  INTERNAL_SERVICE_KEY_PREVIOUS: optionalSecret(16),
  // customer-service base URL, used to resolve a depot's customers for depot-scoped
  // loyalty aggregates. Blank = no directory → depot summary returns zeros (fail-open).
  CUSTOMER_SERVICE_URL: Joi.string().uri().optional().allow(''),
  // Q-6: also from x-shared. The depot-scope resolver fails CLOSED on it, so an
  // unset value does not degrade tenant isolation — it refuses every scoped request.
  DEPOT_SERVICE_URL: Joi.string()
    .uri()
    .allow('')
    .default('')
    .when('NODE_ENV', { is: 'production', then: Joi.string().uri().required().invalid('') }),
  // Q-6: shipped to every service by docker-compose's x-shared, and until now
  // validated by none of them. The capability poller reads it; unset, it fails open
  // and every service silently enforces the compiled RBAC defaults forever — which
  // looks exactly like "the matrix edit did nothing".
  AUTH_SERVICE_URL: Joi.string()
    .uri()
    .allow('')
    .default('')
    .when('NODE_ENV', { is: 'production', then: Joi.string().uri().required().invalid('') }),
});
