import { INestApplication, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import {
  AuditInterceptorOptions,
  AuditMutationSink,
  AuditMutationsInterceptor,
} from './audit-mutations.interceptor';
import { refuseFirstEnabled } from './audit-rules';
import { AuditTrailConfig, AuditWriteError, recordAuditEventOrThrow, type AuditEvent } from './audit-trail';
import { reportDegraded } from './metrics';

/** Waits before the second and third try of a row the first try could not file: 2 s, then 10 s. */
const RETRY_DELAYS_MS = [2_000, 10_000];

/**
 * Rows being filed (or waiting to try again) at once. A long outage of the trail at a busy hour would otherwise
 * hold a timer and a request body for every write of the outage; past this a row is dropped and logged, which is
 * what the retries end in anyway.
 */
const MAX_IN_FLIGHT = 500;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    // A pending retry must not keep a stopping process alive.
    timer.unref?.();
  });

/**
 * The recorder every service but auth-service uses: posts to auth-service's internal ingest.
 *
 * `record` (everything that is not refuse-first) tries again after 2 s and after 10 s, and when the trail is
 * still unreachable it writes the entry to the service's log (already redacted) and raises the degraded
 * alarm that is already wired to Prometheus, so a gap is something somebody is told about. It never throws.
 *
 * `recordOrThrow` is the strict write (the INTENT row before a money action): it resolves only once the row is
 * stored and rejects with an `AuditWriteError` that says whether the trail was down (`retryable`) or refused it.
 */
export class HttpAuditSink implements AuditMutationSink {
  private readonly logger = new Logger('AuditTrail');
  private failing = false;
  private inFlight = 0;

  constructor(
    private readonly config: AuditTrailConfig,
    private readonly service: string,
    private readonly delays: readonly number[] = RETRY_DELAYS_MS,
    private readonly wait: (ms: number) => Promise<void> = sleep,
  ) {}

  get configured(): boolean {
    return Boolean(this.config.authServiceUrl.replace(/\/+$/, '') && this.config.internalServiceKey);
  }

  async record(event: AuditEvent): Promise<void> {
    if (!this.configured) return; // the startup check has already said so, once
    if (this.inFlight >= MAX_IN_FLIGHT) {
      this.failing = true;
      reportDegraded('audit-trail');
      this.logger.error(
        `Audit entry "${event.action}" was NOT recorded (${MAX_IN_FLIGHT} rows already waiting on the trail) — ` +
          `service=${this.service} actor=${event.actorId ?? 'system'} target=${event.target ?? 'n/a'}`,
      );
      return;
    }
    this.inFlight += 1;
    try {
      await this.send(event);
    } finally {
      this.inFlight -= 1;
    }
  }

  private async send(event: AuditEvent): Promise<void> {
    let last: unknown;
    for (let attempt = 0; attempt <= this.delays.length; attempt += 1) {
      try {
        await recordAuditEventOrThrow(this.config, event);
        this.reachable();
        return;
      } catch (error) {
        last = error;
        // A 4xx is the trail refusing what it was sent: trying again sends the same thing.
        if (error instanceof AuditWriteError && !error.retryable) break;
        if (attempt < this.delays.length) await this.wait(this.delays[attempt]!);
      }
    }
    this.failing = true;
    reportDegraded('audit-trail');
    this.logger.error(
      `Audit entry "${event.action}" was NOT recorded (${(last as Error).message}) — service=${this.service} ` +
        `actor=${event.actorId ?? 'system'} target=${event.target ?? 'n/a'} kind=${event.kind ?? 'CHANGE'}`,
    );
  }

  /**
   * The strict write. It keeps the alarm's books too: a refused money change that never clears the alarm (the
   * ordinary rows kept succeeding on their retries, so nothing ever turned it off) would stay red until a restart.
   */
  async recordOrThrow(event: AuditEvent): Promise<void> {
    try {
      await recordAuditEventOrThrow(this.config, event);
    } catch (error) {
      this.failing = true;
      reportDegraded('audit-trail');
      throw error;
    }
    this.reachable();
  }

  /** The trail answered: whatever raised the alarm is over. */
  private reachable(): void {
    reportDegraded('audit-trail', false);
    if (this.failing) {
      this.failing = false;
      this.logger.log('audit trail reachable again');
    }
  }
}

/**
 * Turns the audit trail on for a whole service: every mutating request is recorded, none needs a decorator.
 * Call it beside `enableMetrics` in `main.ts`, before `listen`.
 *
 * The config comes from the two variables every service already has for calling auth-service
 * (`AUTH_SERVICE_URL`, `INTERNAL_SERVICE_KEY`). A production service without them would record nothing and
 * say nothing, so it says so, loudly, and raises the same alarm a failed write does.
 */
export function enableAuditTrail(
  app: INestApplication,
  serviceName: string,
  opts: { sink?: AuditMutationSink; config?: AuditTrailConfig; options?: AuditInterceptorOptions } = {},
): AuditMutationSink {
  const config: AuditTrailConfig = opts.config ?? {
    authServiceUrl: process.env.AUTH_SERVICE_URL ?? '',
    internalServiceKey: process.env.INTERNAL_SERVICE_KEY ?? '',
  };
  const http = new HttpAuditSink(config, serviceName);
  const sink = opts.sink ?? http;
  if (!opts.sink && !http.configured && process.env.NODE_ENV === 'production') {
    new Logger('AuditTrail').error(
      `${serviceName}: AUTH_SERVICE_URL or INTERNAL_SERVICE_KEY is not set, so NOTHING is recorded by this service`,
    );
    reportDegraded('audit-trail');
  }
  const refuseFirst = refuseFirstEnabled();
  if (!refuseFirst) {
    new Logger('AuditTrail').warn(
      `${serviceName}: AUDIT_REFUSE_FIRST=off, so money actions go ahead when the trail cannot be written (the alarm is raised instead of a refusal). Turn it back on once the trail is healthy.`,
    );
  }
  app.useGlobalInterceptors(
    new AuditMutationsInterceptor(sink, app.get(Reflector, { strict: false }), {
      service: serviceName,
      refuseFirst,
      ...opts.options,
    }),
  );
  return sink;
}
