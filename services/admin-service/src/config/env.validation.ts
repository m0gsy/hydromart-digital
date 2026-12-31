import { internalServiceKey, optionalSecret, loginTokenSecret } from '@hydromart/platform';
import * as Joi from 'joi';

import { SERVICE_REGISTRY } from './service-registry';

// Each peer service URL is OPTIONAL: an unset URL is omitted from the health roll-up
// (13b) rather than failing boot, so admin-service stays standalone-buildable/testable.
const peerUrlSchema = Object.fromEntries(
  SERVICE_REGISTRY.map((s) => [s.envKey, Joi.string().uri().optional()]),
);

export const envValidationSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'test', 'production').default('development'),
  ADMIN_SERVICE_PORT: Joi.number().port().default(3017),
  ADMIN_DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgres', 'postgresql'] })
    .required(),
  JWT_ACCESS_SECRET: loginTokenSecret(),
  CORS_ALLOWED_ORIGINS: Joi.string().default('http://localhost:3000'),
  RATE_LIMIT_TTL_SECONDS: Joi.number().integer().positive().default(60),
  RATE_LIMIT_MAX: Joi.number().integer().positive().default(100),
  // Shared service-to-service secret. Present so the platform JwtAuthGuard can accept
  // internal-key system calls; admin's own endpoints are JWT + role gated. Blank = off.
  INTERNAL_SERVICE_KEY: internalServiceKey(),
  // PLAT-5: accepted alongside INTERNAL_SERVICE_KEY during a rotation, so moving to a new
  // key is a two-step roll instead of a flag day across all seventeen services. Blank
  // (the default) means no rotation in progress.
  INTERNAL_SERVICE_KEY_PREVIOUS: optionalSecret(16),
  // Peers the scheduled-report sweep reads its rows from (design 15c). Blank = that
  // dataset's run is recorded FAILED, never an empty file that reads as a quiet month.
  ORDER_SERVICE_URL: Joi.string().allow('').default(''),
  PAYMENT_SERVICE_URL: Joi.string().allow('').default(''),
  ...peerUrlSchema,
  // Q-6: shipped to every service by docker-compose's x-shared, and until now
  // validated by none of them. The capability poller reads it; unset, it fails open
  // and every service silently enforces the compiled RBAC defaults forever — which
  // looks exactly like "the matrix edit did nothing".
  AUTH_SERVICE_URL: Joi.string()
    .uri()
    .allow('')
    .default('')
    .when('NODE_ENV', { is: 'production', then: Joi.string().uri().required().invalid('') }),
  // Fraud scan (15b). Defaults are a starting point, not a policy: three refunds in a
  // month puts a customer in front of a human, five calls it HIGH. Nothing here blocks an
  // account — the scan only ever raises a review item.
  // Generic SMTP for emailing scheduled reports and the staff email ("Lamaran waralaba baru").
  // Blank host or from = mail is skipped (a report file is still stored on the export log, the
  // notification is still in the bell); credentials are optional (open relay / LAN).
  SMTP_HOST: Joi.string().allow('').default(''),
  SMTP_PORT: Joi.number().port().default(587),
  SMTP_USER: Joi.string().allow('').default(''),
  SMTP_PASS: Joi.string().allow('').default(''),
  SMTP_FROM: Joi.string().allow('').default(''),
  // The public web host (the same value Caddy and the gateway read), for links in staff
  // email. Blank = the email carries the screen's path without a host.
  WEB_DOMAIN: Joi.string().allow('').default(''),
  FRAUD_SCAN_WINDOW_DAYS: Joi.number().integer().min(1).max(365).default(30),
  FRAUD_SCAN_MIN_REFUNDS: Joi.number().integer().min(2).max(100).default(3),
  FRAUD_SCAN_HIGH_REFUNDS: Joi.number().integer().min(2).max(100).default(5),
});
