import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NestInterceptor,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthenticatedUser, getRequestContext, isHrMustRecordFirst, refuseFirstEnabled } from '@hydromart/platform';
import { Request } from 'express';
import { Observable, from, throwError } from 'rxjs';
import { catchError, switchMap, tap } from 'rxjs/operators';

import { AuditService } from '../../application/services/audit.service';

const MUTATING = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

/**
 * Routes whose row would say nothing happened. The scheduler ticks one of them; the depot
 * assignment sweep records its own audit row for each assignment it actually applies.
 */
const QUIET_PATHS = [
  '/employees/internal/depot-moves/apply-due',
  // A question from auth-service, POSTed like every internal call. auth audits the change itself.
  '/employees/internal/by-account',
];

/**
 * Writes an AuditLog row for every successful mutating HR request (who did what to which
 * entity, from where). Read requests are skipped. The write is fire-and-forget and swallows
 * its own errors, so audit never breaks the request it trails.
 *
 * ponytail: records action/entity/entityId/actor/ip only. before/after field-diffs are left
 * null — capture them per-handler when a screen actually needs the diff, not globally.
 */
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(private readonly audit: AuditService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<Request>();
    if (!MUTATING.has(request.method) || QUIET_PATHS.some((p) => request.path.endsWith(p))) {
      return next.handle();
    }

    const user = (request as Request & { user?: AuthenticatedUser }).user;
    const { ipAddress } = getRequestContext(request);
    const { entity, entityId } = this.parseRoute(request.path);
    const submitted = this.sanitize(request.body);

    // HR-14: "POST payroll/:id/approve", not "POST" - the verb alone cannot tell a hire from a
    // termination. No matched route (specs, 404s) falls back to the verb.
    const routePath = (request.route as { path?: string } | undefined)?.path;
    const action = routePath
      ? `${request.method} ${routePath.replace(/^\/api(\/v\d+)?\//, '')}`
      : request.method;
    const write = (denied: boolean, body?: unknown): void => {
      void this.audit.record({
        actorId: user?.sub ?? null,
        action: denied ? `DENIED ${action}` : action,
        entity,
        entityId: entityId ?? this.bodyId(body),
        // `after` = the fields the caller submitted (sanitized). A true prior-state `before`
        // is captured explicitly where it matters (e.g. AttendanceAdjustment before/after).
        before: null,
        after: submitted,
        ip: ipAddress,
      });
    };

    const handled = () =>
      next.handle().pipe(
        // A pay action's row was written before it ran; do not write it a second time.
        tap((body) => {
          if (!first) write(false, body);
        }),
        // HR-14: a refused attempt is the row an investigation asks for. Only 401/403 - a 400
        // or 409 touched nobody.
        catchError((err: unknown) => {
          if (err instanceof ForbiddenException || err instanceof UnauthorizedException) write(true);
          // A pay action that failed after its row was written says so, so the row is not read as done. Whatever
          // is written first is a pay action, and its outcome is kept as long as the row it answers.
          else if (first) {
            void this.audit.record({
              ...this.row(request, user, `FAILED ${action}`, undefined, submitted, ipAddress, entity, entityId),
              longKeep: true,
            });
          }
          return throwError(() => err);
        }),
      );

    /*
     * Pay, loans, allowances, bonuses, deductions, HR settings and the employee record that carries the pay
     * rate are written BEFORE they run, and refused (503) when the row cannot be saved: there is never a payroll
     * run with nobody's name on it. Everything else is recorded after, as before, and never refuses anything.
     */
    // AUDIT_REFUSE_FIRST=off is the break-glass: the same rows, written after, never refusing a pay action.
    const first = refuseFirstEnabled() && isHrMustRecordFirst(action);
    if (!first) return handled();
    return from(
      this.audit.recordFirst(this.row(request, user, action, undefined, submitted, ipAddress, entity, entityId)),
    ).pipe(
      catchError(() =>
        throwError(
          () =>
            new ServiceUnavailableException(
              'Catatan aktivitas sedang tidak bisa disimpan, jadi perubahan ini belum dilakukan. Coba lagi sebentar.',
            ),
        ),
      ),
      switchMap(() => handled()),
    );
  }

  private row(
    _request: Request,
    user: AuthenticatedUser | undefined,
    action: string,
    body: unknown,
    submitted: Record<string, unknown> | null,
    ip: string | null,
    entity: string,
    entityId: string | null,
  ) {
    return {
      actorId: user?.sub ?? null,
      action,
      entity,
      entityId: entityId ?? this.bodyId(body),
      before: null,
      after: submitted,
      ip,
    };
  }

  /**
   * Drop heavy/sensitive keys (face frames, vectors, secrets), redact personal data, and cap
   * the payload size.
   *
   * HR-2: this row said WHAT changed by storing the submitted value, so one POST of an
   * employee form put the NIK, the home address, the birth date, the bank account and the
   * salary into a table nothing ever deleted — and the departed-staff scrub rewrote the
   * employee row while leaving every audit copy of it intact. An audit trail needs to name
   * the field that moved and who moved it; it does not need the number itself. The key stays
   * so the trail still reads "salary was changed", the value becomes `[redacted]`.
   */
  private sanitize(body: unknown): Record<string, unknown> | null {
    if (!body || typeof body !== 'object') return null;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
      if (DROP.has(k)) {
        out[k] = '[omitted]';
        continue;
      }
      if (isPersonal(k)) {
        out[k] = v === null || v === undefined ? v : '[redacted]';
        continue;
      }
      const s = typeof v === 'string' ? v : JSON.stringify(v);
      out[k] = s != null && s.length > 500 ? `${s.slice(0, 500)}…` : v;
    }
    return Object.keys(out).length ? out : null;
  }

  /** `/api/v1/employees/<uuid>/face/enroll` -> entity "employees", entityId the uuid (if any). */
  private parseRoute(path: string): { entity: string; entityId: string | null } {
    const segments = path
      .replace(/^\/api(\/v\d+)?\//, '')
      .split('/')
      .filter(Boolean);
    const entity = segments[0] ?? 'unknown';
    const entityId = segments.find((s) => UUID.test(s)) ?? null;
    return { entity, entityId };
  }

  private bodyId(body: unknown): string | null {
    return body && typeof body === 'object' && typeof (body as { id?: unknown }).id === 'string'
      ? (body as { id: string }).id
      : null;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Bodies too heavy or too secret to keep at all — the key is kept, the value never was. */
const DROP = new Set(['image', 'images', 'vector', 'password', 'secret', 'photoUrl', 'sourcePhotoUrl']);

/**
 * HR-2 — personal data whose VALUE has no place in an audit row: identity documents, contact
 * details, home address, next-of-kin, bank destination and pay. Matched case-insensitively on
 * the field name so `bankAccount`, `emergencyPhone` and `monthlyRate` are caught without
 * listing every spelling, and so a new field named like one of these is redacted the day it
 * is added rather than the day somebody notices.
 */
const PERSONAL = [
  'nik',
  'ktp',
  'npwp',
  'bpjs',
  'phone',
  'email',
  'address',
  'birthdate',
  'dob',
  'bank',
  'account',
  'salary',
  'rate',
  'wage',
  'fullname',
  'name',
  'emergency',
];

export function isPersonal(key: string): boolean {
  const k = key.toLowerCase();
  // `name` alone would redact `departmentName` and `shiftName` too — which is harmless, they
  // are not evidence of anything — but `bankName` is the one that matters.
  return PERSONAL.some((p) => k.includes(p));
}
