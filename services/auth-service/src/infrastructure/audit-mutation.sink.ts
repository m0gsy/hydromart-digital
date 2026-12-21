import { Injectable } from '@nestjs/common';
import { AuditEvent, AuditMutationSink } from '@hydromart/platform';

import { AuditService } from '../application/services/audit.service';

/**
 * auth-service writes its own trail directly.
 *
 * The other services post to `POST /auth/audit/internal`; this one owns the table, so
 * going out over HTTP to itself would add a network hop, a shared-secret check and a
 * failure mode, to reach a repository that is already injected here.
 *
 * CA-2-67: the actions this now covers are the ones the register found missing — who
 * changed the RBAC matrix, who invited or disabled staff, who moved somebody between
 * depots. `AuditAction` above lists login and OTP events because those were the only
 * things ever recorded; a role grant left no row at all.
 */
@Injectable()
export class AuthAuditMutationSink implements AuditMutationSink {
  constructor(private readonly audit: AuditService) {}

  async record(event: AuditEvent): Promise<void> {
    await this.audit.record({
      // The trail's actor column is `customerId` — accounts and staff share one table.
      customerId: event.actorId ?? null,
      action: `auth.${event.action}`,
      success: event.success ?? true,
      ipAddress: event.ip ?? null,
      userAgent: event.userAgent ?? null,
      metadata: { ...(event.metadata ?? {}), ...(event.target ? { target: event.target } : {}) },
      ...(event.kind ? { kind: event.kind } : {}),
    });
  }

  /**
   * HD-2: a change by the AI web or a machine account runs only once its row is stored.
   * `record` above swallows a failed write (AuditService.record); `ingest` lets it through,
   * and writes the same row.
   */
  async recordOrThrow(event: AuditEvent): Promise<void> {
    await this.audit.ingest({
      actorId: event.actorId ?? null,
      action: `auth.${event.action}`,
      target: event.target,
      success: event.success ?? true,
      metadata: event.metadata,
      ...(event.kind ? { kind: event.kind } : {}),
      ...(event.ip ? { ipAddress: event.ip } : {}),
      ...(event.userAgent ? { userAgent: event.userAgent } : {}),
    });
  }
}
