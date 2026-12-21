import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { KEEP_DAYS_LONG, isHrLongKeep, type AccountNameResolver } from '@hydromart/platform';

import { AuditLog } from '../../../prisma/generated/client';
import { ACCOUNT_NAMES } from '../ports/account-names.port';
import { AUDIT_REPOSITORY, AuditRepository, AuditWrite } from '../ports/audit.repository';

/** A trail row plus the actor's name, when auth-service knows one. */
export type AuditLogRow = AuditLog & { actorName: string | null };

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(
    @Inject(AUDIT_REPOSITORY) private readonly repo: AuditRepository,
    @Optional() @Inject(ACCOUNT_NAMES) private readonly accountNames?: AccountNameResolver,
  ) {}

  private static labelled(entry: AuditWrite): AuditWrite {
    return { ...entry, longKeep: entry.longKeep ?? isHrLongKeep(entry.action) };
  }

  /**
   * Persist an entry BEFORE the money action it trails runs: a failure propagates, so the request is refused
   * instead of going ahead with nobody's name on it.
   */
  async recordFirst(entry: AuditWrite): Promise<void> {
    await this.repo.write(AuditService.labelled(entry));
  }

  /** Persist an audit entry. Failure must never break the mutating request it trails. */
  async record(entry: AuditWrite): Promise<void> {
    try {
      await this.repo.write(AuditService.labelled(entry));
    } catch (err) {
      this.logger.warn(`audit write failed for ${entry.action} ${entry.entity}: ${String(err)}`);
    }
  }

  /**
   * HR-2 — the HR trail kept every row forever. `audit_logs` in auth-service has had a
   * two-year window since the retention console shipped; this table is a second audit trail in
   * a second database that the sweep had never heard of, so it grew without limit and held the
   * personal data of people who left years ago. Same window, same console.
   */
  async purgeOlderThan(cutoff: Date): Promise<{ purged: number }> {
    // Pay rows outlive the policy: ten years, whatever the policy says.
    const longKeepCutoff = new Date(Math.min(cutoff.getTime(), Date.now() - KEEP_DAYS_LONG * 86_400_000));
    const purged = await this.repo.deleteBefore(cutoff, longKeepCutoff);
    this.logger.log(`Retention: deleted ${purged} HR audit row(s) before ${cutoff.toISOString()}`);
    return { purged };
  }

  // hrAdmin-only endpoint (guarded at the controller); no depot scope — audit is HQ-wide.
  // CA-1-26: `/hr/audit` reads `HrPage<AuditLog>` — four fields — and this answered two.
  // The declared return type said so out loud and still nobody noticed, because the client
  // asserts the shape with a cast rather than being handed it.
  async list(query: {
    entity?: string;
    entityId?: string;
    actorId?: string;
    page: number;
    pageSize: number;
  }): Promise<{ rows: AuditLogRow[]; total: number; page: number; pageSize: number }> {
    const { rows, total } = await this.repo.list({
      entity: query.entity,
      entityId: query.entityId,
      actorId: query.actorId,
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    });
    // The actor id is an auth-service account id; the screen reads a name, so it is resolved here.
    const names =
      (await this.accountNames?.(rows.flatMap((r) => (r.actorId ? [r.actorId] : [])))) ??
      new Map<string, string>();
    return {
      rows: rows.map((r) => ({ ...r, actorName: (r.actorId && names.get(r.actorId)) || null })),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }
}
