import { Logger } from '@nestjs/common';

// The gateway takes this file without the rest of the package, and its calls are signed there.
import '../http/service-identity';
import type { AuditKind } from './audit-rules';

/**
 * Client for auth-service's cross-service audit ingest (`POST /api/v1/auth/audit/internal`).
 *
 * H-29: the audit trail existed and had an internal ingest endpoint, but **nothing called
 * it** — every entry in the table came from auth-service's own login/OTP/token events. So
 * the two decisions the business most needs a name and a timestamp against, refunds and
 * price-override approvals, left no record at all. Who approved a Rp 2,000,000 refund was
 * answerable only from an application log line that rotates.
 *
 * It lives here rather than in one service because it is the same three lines in every
 * caller and the register asks for a trail, not two trails.
 *
 * **Fail-open, deliberately.** Auditing must not be able to reject a refund that already
 * settled or a price change that already applied. That is a real limitation, not an
 * oversight: a dropped entry is a gap in the record. It is logged at `error` so the gap is
 * visible, and the honest fix if the trail ever becomes evidential is to write it in the
 * same transaction as the decision — which needs the trail to live in the deciding
 * service's database, not over HTTP.
 */
export interface AuditTrailConfig {
  /** auth-service base URL, no trailing slash. Blank disables recording. */
  authServiceUrl: string;
  /** Shared internal key. Blank disables recording. */
  internalServiceKey: string;
}

export interface AuditEvent {
  /** Dotted action name, e.g. `payment.refund.approved`. */
  action: string;
  /** Acting account id; null for a system-driven decision. */
  actorId?: string | null;
  /** Human-readable subject, e.g. the payment reference or the depot + product. */
  target?: string;
  /** False when the attempt was refused — a rejected approval is still a decision. */
  success?: boolean;
  /** Non-sensitive structured context: amounts, before/after, reason. */
  metadata?: Record<string, unknown>;
  /** What sort of row this is; the trail files it as CHANGE when absent. */
  kind?: AuditKind;
  /** The caller's address and browser, as the service that took the request saw them. */
  ip?: string | null;
  userAgent?: string | null;
}

/**
 * Why a write to the trail failed, and whether trying again could help.
 *
 * `retryable`: the trail was unreachable, slow, or answered 5xx/429 — an outage, which "try again in a moment"
 * is the right answer to. A 4xx is the trail refusing what it was sent: our own bug, which retrying
 * never fixes and refusing a payment over would be the wrong lesson.
 */
export class AuditWriteError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'AuditWriteError';
  }
}

const TIMEOUT_MS = 5000;

/**
 * Records one privileged action. Never throws.
 *
 * `logger` is the calling service's own, so a dropped entry is attributed to the code
 * that owed it rather than to a shared helper nobody owns.
 */
export async function recordAuditEvent(
  config: AuditTrailConfig,
  event: AuditEvent,
  logger: Logger,
): Promise<void> {
  if (!config.authServiceUrl.replace(/\/+$/, '') || !config.internalServiceKey) {
    // Not configured in this environment (local, tests). Silent: warning on every
    // refund in a dev stack trains people to ignore the log.
    return;
  }
  try {
    await recordAuditEventOrThrow(config, event);
  } catch (error) {
    logger.error(
      `Audit entry "${event.action}" was NOT recorded (${(error as Error).message}) — ` +
        `target=${event.target ?? 'n/a'} actor=${event.actorId ?? 'system'}`,
    );
  }
}

/**
 * The same write for a change that must not happen without its row (HD-2: the AI web or a
 * machine account). Resolves once auth-service has stored it; throws when the trail is not
 * configured, cannot be reached, or answers anything but 2xx. The ingest endpoint answers
 * 5xx when its own database write fails, so a 2xx here means the row exists.
 */
export async function recordAuditEventOrThrow(
  config: AuditTrailConfig,
  event: AuditEvent,
): Promise<void> {
  const base = config.authServiceUrl.replace(/\/+$/, '');
  if (!base || !config.internalServiceKey) {
    throw new Error('the audit trail is not configured');
  }
  const basic = {
    actorId: event.actorId ?? undefined,
    action: event.action.slice(0, 120),
    target: event.target?.slice(0, 200),
    success: event.success ?? true,
    metadata: event.metadata,
  };
  const extended = {
    ...basic,
    ...(event.kind && event.kind !== 'CHANGE' ? { kind: event.kind } : {}),
    ...(event.ip ? { ip: event.ip.slice(0, 64) } : {}),
    ...(event.userAgent ? { userAgent: event.userAgent.slice(0, 300) } : {}),
  };
  const post = (body: object) =>
    fetch(`${base}/api/v1/auth/audit/internal`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-key': config.internalServiceKey,
      },
      body: JSON.stringify(body),
      // stdlib timeout — no manual timer to create, clear, or leak.
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  let res: Response;
  try {
    res = await post(extended);
    // A trail still on the version that does not know `kind`, `ip` and `userAgent` (the minute a deploy recreates
    // auth-service after the services that send them) refuses them with a 400, and the row would be lost for good:
    // the same row, in the old shape, is kept.
    if (res.status === 400 && Object.keys(extended).length > Object.keys(basic).length) res = await post(basic);
  } catch (error) {
    // Unreachable, reset, or past the timeout: the trail is down, which is what "try again" is for.
    throw new AuditWriteError(`auth-service unreachable (${(error as Error).message})`, true);
  }
  if (!res.ok) {
    throw new AuditWriteError(
      `auth-service responded ${res.status}`,
      res.status >= 500 || res.status === 429 || res.status === 408,
      res.status,
    );
  }
}
