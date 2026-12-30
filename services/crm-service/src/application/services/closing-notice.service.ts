import { Inject, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';

import {
  ClosingFigures,
  businessDateLabel,
  closedDigestLine,
  closingKeys,
  closingSummary,
  notClosedDigest,
} from '../../domain/closing-notice';
import { NotificationEvent } from '../../domain/notification-event';
import { ApproverDirectoryPort } from '../ports/approver-directory.port';
import { DepotOverseersPort } from '../ports/depot-overseers.port';
import { DepotStaffPort } from '../ports/depot-staff.port';
import { StaffPrefsPort } from '../ports/staff-prefs.port';
import { CRM_TOKENS } from '../tokens';
import { NotificationService } from './notification.service';

export type ClosingNotice =
  | (ClosingFigures & {
      kind: 'CLOSED';
      depotId: string;
      depotName: string;
      date: string;
      closedAt: string;
    })
  | { kind: 'NOT_CLOSED'; date: string; depots: { depotId: string; depotName: string }[] };

export interface ClosingNoticeResult {
  depots: number;
  /** Depot rows this call filed (a retry files none twice). */
  notified: number;
  /** Digest rows this call filed. */
  digest: number;
}

/** The switch the depot row's own push rides (STAFF_TOGGLE_FOR_EVENT[DEPOT_DAY_CLOSED]). */
const DEPOT_DAY_CLOSED_SWITCH = 'dailySummary';

/** The network-wide roles that may turn the digest on. */
const DIGEST_ROLES: readonly string[] = ['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'];

/**
 * The closing report's notifications (owner decision 30 Dec 2026), bell and push only. A depot's row
 * is filed once with no recipient, so notifyOnce pushes its staff and overseers; an account with the
 * digest switch on gets a row of its own. The dedupe keys make a retry file nothing twice.
 */
@Injectable()
export class ClosingNoticeService {
  private readonly logger = new Logger(ClosingNoticeService.name);

  constructor(
    private readonly notifications: NotificationService,
    @Inject(CRM_TOKENS.ApproverDirectory) private readonly directory: ApproverDirectoryPort,
    @Inject(CRM_TOKENS.DepotStaff) private readonly staff: DepotStaffPort,
    @Inject(CRM_TOKENS.DepotOverseers) private readonly overseers: DepotOverseersPort,
    @Optional()
    @Inject(CRM_TOKENS.StaffPrefs)
    private readonly prefs?: StaffPrefsPort,
  ) {}

  /** THROWS 503 when a row could not be filed or the digest's readers are unknown; retry is safe. */
  async run(notice: ClosingNotice): Promise<ClosingNoticeResult> {
    return notice.kind === 'CLOSED' ? this.closed(notice) : this.notClosed(notice);
  }

  private async closed(notice: Extract<ClosingNotice, { kind: 'CLOSED' }>): Promise<ClosingNoticeResult> {
    const { depotId, depotName, date, closedAt } = notice;
    const depot = await this.file(
      NotificationEvent.DEPOT_DAY_CLOSED,
      { depot: depotName, date: businessDateLabel(date), summary: closingSummary(notice), depotId },
      null,
      depotId,
      closingKeys.closed(depotId, date, closedAt),
    );
    // Whoever is pushed as the depot's staff or overseer does not hear the same close twice. That
    // push rides the "Ringkasan harian depot" switch, so one of them who turned it off is not told
    // there and keeps the digest they asked for; otherwise they would hear of no close at all.
    const recipients = await this.readable(async () => {
      const [wanted, own, above] = await Promise.all([
        this.digestRecipients(),
        this.staff.staffIdsForDepot(depotId),
        this.overseers.overseersOfDepot(depotId),
      ]);
      const depotSide = new Set([...own, ...above]);
      const both = wanted.filter((id) => depotSide.has(id));
      if (both.length === 0) return wanted;
      const muted = await this.switches().pushDisabled(both, DEPOT_DAY_CLOSED_SWITCH, true);
      return wanted.filter((id) => !depotSide.has(id) || muted.has(id));
    });
    const summary = closedDigestLine(depotName, date, notice);
    const digest = await this.fileDigest(recipients, { summary, depotId }, (id) =>
      closingKeys.closedDigest(depotId, date, closedAt, id),
    );
    return this.answer(1, [depot], digest);
  }

  private async notClosed(notice: Extract<ClosingNotice, { kind: 'NOT_CLOSED' }>): Promise<ClosingNoticeResult> {
    const { date, depots } = notice;
    if (depots.length === 0) return { depots: 0, notified: 0, digest: 0 };
    const rows: (boolean | null)[] = [];
    // One at a time: a row's push fans out on its own, and the list is a few dozen depots at most.
    for (const { depotId, depotName } of depots) {
      rows.push(
        await this.file(
          NotificationEvent.DEPOT_NOT_CLOSED,
          { depot: depotName, date: businessDateLabel(date), depotId },
          null,
          depotId,
          closingKeys.notClosed(depotId, date),
        ),
      );
    }
    const recipients = await this.readable(() => this.digestRecipients());
    const summary = notClosedDigest(
      date,
      depots.map((d) => d.depotName),
    );
    const digest = await this.fileDigest(recipients, { summary }, (id) => closingKeys.notClosedDigest(date, id));
    return this.answer(depots.length, rows, digest);
  }

  /**
   * Active network-wide accounts that switched the digest on. FAILS CLOSED, unlike
   * NotificationService.withoutOptedOut: sending to all is right for an alert nobody should miss and
   * wrong for a digest nobody asked for, so switches that cannot be read mean nobody, and a retry.
   */
  private async digestRecipients(): Promise<string[]> {
    const ids = await this.directory.staffIdsByRoles(DIGEST_ROLES);
    const roles = await this.directory.rolesOf(ids);
    const active = ids.filter((id) => DIGEST_ROLES.includes(roles.get(id) ?? ''));
    const off = await this.switches().pushDisabled(active, 'closingDigest', true);
    return active.filter((id) => !off.has(id));
  }

  /** The staff switches, or a throw: without them nobody can be shown to have asked. */
  private switches(): StaffPrefsPort {
    if (!this.prefs) throw new Error('staff switches are not configured');
    return this.prefs;
  }

  private async readable(read: () => Promise<string[]>): Promise<string[]> {
    try {
      return await read();
    } catch (e) {
      this.logger.warn(`closing notice: digest recipients unreadable: ${(e as Error).message}`);
      throw new ServiceUnavailableException('The digest recipients could not be read; retry');
    }
  }

  private async fileDigest(
    recipients: string[],
    vars: Record<string, string>,
    keyOf: (recipient: string) => string,
  ): Promise<(boolean | null)[]> {
    const rows: (boolean | null)[] = [];
    for (const id of recipients) {
      rows.push(await this.file(NotificationEvent.CLOSING_DIGEST, vars, id, null, keyOf(id)));
    }
    return rows;
  }

  /** True: filed now. False: it was already there. Null: it could not be filed. */
  private async file(
    event: NotificationEvent,
    vars: Record<string, string>,
    recipient: string | null,
    depotId: string | null,
    key: string,
  ): Promise<boolean | null> {
    try {
      return (await this.notifications.notifyOnce(event, '', vars, recipient, depotId, key)).created;
    } catch (e) {
      this.logger.warn(`closing notice ${key} failed: ${(e as Error).message}`);
      return null;
    }
  }

  private answer(depots: number, rows: (boolean | null)[], digest: (boolean | null)[]): ClosingNoticeResult {
    const failed = [...rows, ...digest].filter((r) => r === null).length;
    if (failed > 0) throw new ServiceUnavailableException(`${failed} notification(s) could not be filed; retry`);
    return { depots, notified: rows.filter(Boolean).length, digest: digest.filter(Boolean).length };
  }
}
