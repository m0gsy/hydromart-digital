import { internalServiceKey, optionalSecret, loginTokenSecret } from '@hydromart/platform';
import * as Joi from 'joi';

export const envValidationSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'test', 'production').default('development'),
  PRODUCT_SERVICE_PORT: Joi.number().port().default(3003),
  PRODUCT_DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgres', 'postgresql'] })
    .required(),
  JWT_ACCESS_SECRET: loginTokenSecret(),
  // Root dir the local-disk storage adapter writes product images under (dev).
  STORAGE_LOCAL_DIR: Joi.string().default('./var/uploads'),
  // Public base URL uploaded images are reachable at. Local: returned URLs are
  // `${STORAGE_PUBLIC_BASE_URL}/uploads/<key>`. In production it MUST be a real
  // public origin (a localhost value would bake unreachable image URLs into the
  // catalog); dev falls back to this service direct.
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
  // Which storage adapter backs uploads: 'local' (disk, dev) or 's3' (BiznetGio NEO
  // / any S3-compatible endpoint, prod). The STORAGE_S3_* keys are required when 's3'.
  // NEO (primary): endpoint = https://nos.jkt-1.neo.id, bucket = hydromart-products,
  // region = jkt-1, STORAGE_PUBLIC_BASE_URL = https://nos.jkt-1.neo.id/hydromart-products.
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
  // depot-service, pushed to when a product is renamed or deactivated so its stock lines
  // follow. Both blank = push disabled (fail-open); depot labels then go stale silently.
  DEPOT_SERVICE_URL: Joi.string().uri().allow('').default(''),
  INTERNAL_SERVICE_KEY: internalServiceKey(),
  // PLAT-5: accepted alongside INTERNAL_SERVICE_KEY during a rotation, so moving to a new
  // key is a two-step roll instead of a flag day across all seventeen services. Blank
  // (the default) means no rotation in progress.
  INTERNAL_SERVICE_KEY_PREVIOUS: optionalSecret(16),
  CORS_ALLOWED_ORIGINS: Joi.string().default('http://localhost:3000'),
  RATE_LIMIT_TTL_SECONDS: Joi.number().integer().positive().default(60),
  RATE_LIMIT_MAX: Joi.number().integer().positive().default(100),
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
