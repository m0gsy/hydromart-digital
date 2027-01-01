import { internalServiceKey, optionalSecret, loginTokenSecret } from '@hydromart/platform';
import * as Joi from 'joi';

export const envValidationSchema = Joi.object({
  // One business timezone for the whole platform (H-16); see @hydromart/platform.
  PRICING_TZ: Joi.string().default('Asia/Jakarta'),
  NODE_ENV: Joi.string().valid('development', 'test', 'production').default('development'),
  PAYOUT_SERVICE_PORT: Joi.number().port().default(3016),
  /*
   * Where a courier expense receipt is allowed to come from — the public base URL of the
   * object storage the courier app uploads to (the same one delivery-service serves proof
   * photos from).
   *
   * Optional, and blank means auto-approve is OFF rather than "accept anything". A claim
   * that credits a ledger with nobody in the loop must not be reachable by typing a URL,
   * and a deployment that has not said where receipts live cannot tell the difference.
   */
  RECEIPT_STORAGE_BASE_URL: Joi.string().allow('').default(''),
  PAYOUT_DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgres', 'postgresql'] })
    .required(),
  JWT_ACCESS_SECRET: loginTokenSecret(),
  // Shared service-to-service key: guards POST /courier/ledger/internal (earning push).
  INTERNAL_SERVICE_KEY: internalServiceKey(),
  // PLAT-5: accepted alongside INTERNAL_SERVICE_KEY during a rotation, so moving to a new
  // key is a two-step roll instead of a flag day across all seventeen services. Blank
  // (the default) means no rotation in progress.
  INTERNAL_SERVICE_KEY_PREVIOUS: optionalSecret(16),
  CORS_ALLOWED_ORIGINS: Joi.string().default('http://localhost:3000'),
  RATE_LIMIT_TTL_SECONDS: Joi.number().integer().positive().default(60),
  RATE_LIMIT_MAX: Joi.number().integer().positive().default(100),
  // HQ commission rate applied to gross sales settlements (0.05 = 5%). Reporting only.
  // Expense claims at or under this IDR amount auto-approve (0 = every claim needs a reviewer).
  // 0 since 2026-12-30 (owner decision): an approved claim is paid in cash out of the depot's
  // till, so none is approved without a person.
  EXPENSE_AUTO_APPROVE_MAX_IDR: Joi.number().integer().min(0).default(0),
  // Owner decision 2026-10-14: the smallest cash-out (franchise owner or courier). Below it the
  // request is refused with the figure in the message; 0 disables the floor.
  MIN_WITHDRAWAL_IDR: Joi.number().integer().min(0).default(50000),
  // PYO-5: the most a MANAGER may approve on one expense claim; above it, FINANCE/SUPER_ADMIN.
  EXPENSE_MANAGER_APPROVE_MAX_IDR: Joi.number().integer().min(0).default(500000),
  // Owner decision 2027-01-01: the most an assistant supervisor may approve on one claim; above it, SUPER_ADMIN.
  EXPENSE_ASSISTANT_APPROVE_MAX_IDR: Joi.number().integer().min(0).default(50000),
  // Q-6: also from x-shared. The depot-scope resolver fails CLOSED on it, so an
  // unset value does not degrade tenant isolation — it refuses every scoped request.
  /*
   * CA-4-49: where to ask for a readable link to a courier's expense receipt. The receipt
   * lives in delivery-service's private bucket; this service holds only the URL. Optional
   * even in production — an unset value costs a picture on a review screen, never a
   * refusal, so it must not stop the service booting.
   */
  DELIVERY_SERVICE_URL: Joi.string().uri().allow('').default(''),
  // Flow 6b: an expense claim waiting for a reviewer is sent through crm to the accounts that
  // may decide it. Blank (either) = nobody is woken; the claim still waits in the queue.
  CRM_SERVICE_URL: Joi.string().uri().allow('').default(''),
  OPS_ALERT_PHONE: Joi.string().allow('').default(''),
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
