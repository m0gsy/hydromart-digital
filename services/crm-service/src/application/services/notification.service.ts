import { Inject, Injectable, Logger, Optional } from '@nestjs/common';

import {
  DestinationOptions,
  destinationFor,
  storedDestinationFor,
} from '../../domain/notification-destination';
import { DestinationBrakesPort } from '../ports/destination-brakes.port';
import { ApproverDirectoryPort } from '../ports/approver-directory.port';
import { StaffEmailPort } from '../ports/staff-email.port';
import { STAFF_EMAIL_TEMPLATES } from '../../domain/staff-email';
import { rolesFor, type Capability } from '@hydromart/access';
import { effectiveScope, type RestrictedCustomers } from '@hydromart/platform';
import {
  MessageLocale,
  NotificationEvent,
  OPS_EVENTS,
  OWNER_CAP_FOR_EVENT,
  OVERSEER_EVENTS,
  PERSONAL_OPS_EVENTS,
  ASSISTANT_DECIDES_EVENTS,
  PREFERRED_ROLES_FOR_EVENT,
  PROMOTIONAL_EVENTS,
  PromotionalEvent,
  STAFF_TOGGLE_FOR_EVENT,
  APPROVER_CAP_FOR_EVENT,
  UNADDRESSED_DECISION_EVENTS,
  mayDecide,
  renderMessage,
  templateFor,
} from '../../domain/notification-event';
import { NotificationStatus } from '../../domain/notification-status';
import {
  NotificationRecord,
  NotificationRepository,
  OpsNotificationRecord,
} from '../ports/notification.repository';
import { DepotStaffPort } from '../ports/depot-staff.port';
import { NotificationPreferencePort } from '../ports/notification-preference.port';
import { StaffPrefsPort } from '../ports/staff-prefs.port';
import { DepotOverseersPort } from '../ports/depot-overseers.port';
import { WhatsappEnqueuePort } from '../ports/whatsapp-enqueue.port';
import { PushService } from './push.service';
import { CRM_TOKENS } from '../tokens';

/** Only a promotion can be withheld, so only its sender has to handle a missing row. */
type FiledRow<E extends NotificationEvent> = E extends PromotionalEvent
  ? NotificationRecord | null
  : NotificationRecord;

/**
 * Event-triggered transactional notifications (FR-093/FR-094). Fired by upstream services
 * (order-service) on lifecycle changes. Delivered via the in-app inbox (stored here) + Web
 * Push; the WhatsApp transport was removed (marketing campaigns still use WhatsApp). Never
 * throws — the notification is a side-effect of an already-committed business action.
 */
@Injectable()
export class NotificationService {
  private readonly logger = new Logger(NotificationService.name);

  constructor(
    @Inject(CRM_TOKENS.NotificationRepository) private readonly repo: NotificationRepository,
    private readonly push: PushService,
    // Optional: crm shipped before this port existed, and a deployment that has not wired
    // it must keep sending rather than fall silent on an absent dependency.
    @Optional()
    @Inject(CRM_TOKENS.NotificationPreference)
    private readonly prefs?: NotificationPreferencePort,
    // F8. Optional for the same reason as `prefs`: a deployment that has not wired it must
    // keep behaving exactly as it did, which is "ops alerts reach the feed and no device".
    @Optional()
    @Inject(CRM_TOKENS.DepotStaff)
    private readonly depotStaff?: DepotStaffPort,
    // Optional like the two above: without it every staff switch reads as on, which is how
    // crm behaved before the switches were wired to anything.
    @Optional()
    @Inject(CRM_TOKENS.StaffPrefs)
    private readonly staffPrefs?: StaffPrefsPort,
    // Optional too: without it only the depot's own staff are woken, as before.
    @Optional()
    @Inject(CRM_TOKENS.DepotOverseers)
    private readonly overseers?: DepotOverseersPort,
    // Flow 6a. Optional, and absent means every brake held: the old destinations.
    @Optional()
    @Inject(CRM_TOKENS.DestinationBrakes)
    private readonly brakes?: DestinationBrakesPort,
    // Flow 6b. Optional: without it a decision event wakes nobody (its row is still in the feed).
    @Optional()
    @Inject(CRM_TOKENS.ApproverDirectory)
    private readonly approvers?: ApproverDirectoryPort,
    // Owner rule 24 Nov 2026, the email channel. Optional: without it the bell and push go out as before.
    @Optional()
    @Inject(CRM_TOKENS.StaffEmail)
    private readonly staffEmail?: StaffEmailPort,
    // HD-12: WhatsApp number 1, after the inbox row and the push. Optional: absent = the old behaviour.
    @Optional()
    @Inject(CRM_TOKENS.WhatsappEnqueue)
    private readonly whatsapp?: WhatsappEnqueuePort,
    // F-019. Optional like the rest; the module always wires it.
    @Optional()
    @Inject(CRM_TOKENS.RestrictedCustomers)
    private readonly restricted?: RestrictedCustomers,
  ) {}

  /**
   * Flow 6b: the accounts that may make the decision this event asks for. The depot's own
   * staff and its overseers (its owners among them), plus every account in a network-wide role holding
   * the capability, each checked with `mayDecide(event, role, [depot])` so a per-depot GRANT/DENY decides
   * as the route would. Throws when the directory cannot be read; the caller logs and pushes nobody.
   *
   * `notFor`: accounts never woken by this one (the person the request is about, or whoever already
   * signed the stage before). `prefer`: when any of these roles holds an account that may decide it,
   * only those are told. `aboveAssistant`: more than an assistant supervisor may approve, so it is a
   * super admin's to decide.
   */
  private async approversFor(
    event: NotificationEvent,
    cap: Capability,
    depotId: string | null,
    prefer: readonly string[] = [],
    notFor: ReadonlySet<string> = new Set(),
    aboveAssistant = false,
  ): Promise<string[]> {
    if (!this.approvers) return [];
    // A capability only network roles hold (a price change) has nobody to find on a roster.
    const onRoster = depotId !== null && rolesFor(cap).some((r) => effectiveScope(r) !== 'GLOBAL');
    // Unless its depot's owner decides it too: they are among the overseers.
    const askAbove = onRoster || (depotId !== null && OWNER_CAP_FOR_EVENT[event] !== undefined);
    const local = onRoster && this.depotStaff ? await this.depotStaff.staffIdsForDepot(depotId) : [];
    const above =
      askAbove && this.overseers
        ? await this.overseers.overseersOfDepot(depotId).catch((error: unknown) => {
            // Managers and owners come only from this lookup: say so, or "nobody was told" has no cause.
            this.logger.warn(`Overseers of depot ${depotId} could not be read: ${(error as Error).message}`);
            return [] as string[];
          })
        : [];
    // SUPER_ADMIN holds every capability; it is nobody's queue, and waking every superuser for
    // every courier's cash would only teach them to mute approvals they do need.
    const networkRoles = rolesFor(cap).filter((r) => r !== 'SUPER_ADMIN' && effectiveScope(r) === 'GLOBAL');
    const network = await this.approvers.staffIdsByRoles(networkRoles);
    const ids = [...new Set([...local, ...above, ...network])].filter((id) => !notFor.has(id));
    const roles = await this.approvers.rolesOf(ids);
    const holders = ids.filter((id) => {
      const role = roles.get(id);
      return role !== undefined && mayDecide(event, role, depotId ? [depotId] : undefined);
    });
    if (ASSISTANT_DECIDES_EVENTS.includes(event)) {
      const are = (role: string) => holders.filter((id) => roles.get(id) === role);
      // An owner among them makes it a franchise depot, where an assistant supervisor decides nothing.
      if (are('FRANCHISE_OWNER').length > 0) {
        return holders.filter((id) => roles.get(id) !== 'ASSISTANT_SUPERVISOR');
      }
      const assistants = are('ASSISTANT_SUPERVISOR');
      const superAdmins = aboveAssistant ? await this.approvers.staffIdsByRoles(['SUPER_ADMIN']) : [];
      return [...new Set([...(assistants.length > 0 ? assistants : holders), ...superAdmins])];
    }
    const preferred = holders.filter((id) => prefer.includes(roles.get(id) ?? ''));
    return preferred.length > 0 ? preferred : holders;
  }

  /** Only the event behind a brake pays for reading it. */
  private async destinationOptions(event: NotificationEvent): Promise<DestinationOptions> {
    // Both leave events open the same screen, behind the same brake.
    if (
      (event !== NotificationEvent.LEAVE_SUBMITTED && event !== NotificationEvent.LEAVE_WAITING_HR) ||
      !this.brakes
    ) {
      return {};
    }
    return { leaveScreen: await this.brakes.leaveScreenLive() };
  }

  /**
   * Retention enforcement: drop notification history past its window. admin-service owns
   * the policy and passes the cutoff; this service owns the rows and does the deleting.
   */
  async purgeOlderThan(cutoff: Date): Promise<{ deleted: number }> {
    const deleted = await this.repo.deleteOlderThan(cutoff);
    this.logger.log(`Purged ${deleted} notifications older than ${cutoff.toISOString()}`);
    return { deleted };
  }

  /**
   * UU PDP item 13: forget one person across every table this service keeps them in.
   *
   * Called by auth-service's erasure registry, which reports a dataset it cannot reach as
   * UNENFORCED rather than skipping it — so this endpoint existing at all is half the fix.
   */
  async erasePerson(customerId: string, phone: string | null): Promise<{ erased: number }> {
    const erased = await this.repo.erasePerson(customerId, phone);
    this.logger.log(`PDP erasure: removed ${erased} crm row(s) for ${customerId}`);
    return { erased };
  }

  /**
   * Whether this customer still wants push. Optional dependency: crm predates the port,
   * and a deployment that has not wired it must keep sending rather than go quiet.
   */
  private async pushAllowedFor(customerId: string): Promise<boolean> {
    if (!this.prefs) return true;
    try {
      return await this.prefs.pushAllowed(customerId);
    } catch (e) {
      // The adapter is meant to absorb its own outages, but the fail-open rule belongs
      // here too: an adapter that throws must cost an unwanted push, never a missing
      // order update. Without this the rejection would fall to the chain's `.catch` and
      // skip the send — failing CLOSED through the back door.
      this.logger.warn(`push preference unreadable, assuming allowed: ${(e as Error).message}`);
      return true;
    }
  }

  /**
   * K5.3: the language to write this message in.
   *
   * Unlike `pushAllowedFor`, this one is awaited BEFORE the row is written, and that is a
   * deliberate exception to F1's "no round trip in front of every write". The push
   * preference only gates a side-effect that happens afterwards; the language decides the
   * TEXT that goes into the row, and the inbox keeps that text forever. Rendering first and
   * asking later would mean storing Indonesian and pushing English.
   *
   * Only for customer-addressed events: an ops alert is addressed to a depot's number, not
   * to an account, and has no customer whose language could be read. Fails open to
   * Indonesian, the product default, on any failure at all.
   */
  private async localeFor(customerId: string | null, event: NotificationEvent): Promise<MessageLocale> {
    if (!customerId || !this.prefs || OPS_EVENTS.includes(event)) return 'id';
    try {
      return await this.prefs.localeFor(customerId);
    } catch (e) {
      this.logger.warn(`locale unreadable, writing Indonesian: ${(e as Error).message}`);
      return 'id';
    }
  }

  /**
   * F8. An operational alert has no customer, so it had no push: `notify()` skips the send
   * when `customerId` is null, and every ops event passes null because it is addressed to a
   * phone number rather than to an account. Stock low, stock untracked, a meter variance,
   * the twice-daily sales update — and a HIGH-severity courier incident. None of them had a
   * channel that could wake anybody; they landed in the ops feed and waited for somebody to
   * open a screen.
   *
   * With a depot on the alert, the recipients are that depot's active staff. Fire-and-forget
   * on the same chain as the customer push, and fail-soft the same way: the ops feed row is
   * already written by the time this runs, so an unreachable roster costs a push, never the
   * alert. `Promise.allSettled` because one staff member's dead endpoint must not silence
   * the rest of the shift.
   */
  /**
   * Who a depot alert is for: the depot's own staff and, for the alerts that say something is
   * wrong (stock, meters, couriers), the supervisors and managers above it. An unreadable
   * overseer lookup costs only those extra people, never the depot's own staff.
   */
  private async recipientsForDepot(event: NotificationEvent, depotId: string): Promise<string[]> {
    const own = await this.depotStaff!.staffIdsForDepot(depotId);
    if (!this.overseers || !OVERSEER_EVENTS.includes(event)) return own;
    try {
      return [...new Set([...own, ...(await this.overseers.overseersOfDepot(depotId))])];
    } catch (e) {
      this.logger.warn(`overseers of depot ${depotId} unreadable, depot staff only: ${(e as Error).message}`);
      return own;
    }
  }

  /**
   * CRM-09: an URGENT depot broadcast also wakes the depot's staff. Fire-and-forget and fail-soft,
   * the same as every other push: the broadcast row is already stored, so an unreachable roster
   * costs a push, never the broadcast. Not subject to the per-event staff mute: an urgent notice
   * from the depot's own manager is not a marketing preference.
   */
  announceToDepotStaff(depotId: string, title: string, body: string): void {
    if (!this.depotStaff) return;
    void this.depotStaff
      .staffIdsForDepot(depotId)
      .then((ids) =>
        Promise.allSettled(ids.map((id) => this.push.sendToCustomer(id, { title, body, url: '/driver' }))),
      )
      .catch((e) => this.logger.warn(`Broadcast push for depot ${depotId} failed: ${(e as Error).message}`));
  }

  private pushToDepotStaff(
    event: NotificationEvent,
    message: string,
    depotId: string | null,
    vars: Record<string, string>,
    destination: DestinationOptions,
    notificationId: string,
  ): void {
    // The options the stored row used, so the tap on the push opens the same screen as the tap on the row.
    const url = destinationFor(event, vars, { ...destination, depotId });
    const cap = APPROVER_CAP_FOR_EVENT[event];
    // `notFor` (comma-separated account ids) keeps the person a request is about, and whoever
    // already signed the stage before, out of the push for the stage they cannot decide.
    const notFor = new Set((vars.notFor ?? '').split(',').map((id) => id.trim()).filter(Boolean));
    // Flow 6b: a decision goes to the accounts that may make it; any other depot alert to the
    // depot's staff (and its overseers for the alerts that say something is wrong).
    const recipients = cap
      ? this.approversFor(event, cap, depotId, PREFERRED_ROLES_FOR_EVENT[event], notFor, vars.aboveAssistant === 'true')
      : depotId && this.depotStaff
        ? this.recipientsForDepot(event, depotId)
        : null;
    if (!recipients) return;
    void recipients
      .then(async (ids) => {
        if (ids.length === 0) {
          this.logger.warn(`${event} for depot ${depotId}: no staff to push to`);
          this.recordDelivery(notificationId, 0, 0);
          return;
        }
        this.emailStaff(event, ids, vars, url);
        const wanted = await this.withoutOptedOut(ids, event);
        const optedOut = ids.length - wanted.length;
        const results = await Promise.allSettled(
          wanted.map((id) =>
            this.push.sendToCustomer(id, {
              title: 'Hydromart',
              body: message,
              url,
              n: notificationId,
            }),
          ),
        );
        // One line per alert: how many staff, how many had a registered device, how many
        // got it. "0 devices" means nobody has registered the app, not that FCM failed.
        let devices = 0;
        let delivered = 0;
        for (const r of results) {
          if (r.status === 'fulfilled' && r.value) {
            devices += r.value.devices;
            delivered += r.value.delivered;
          }
        }
        this.logger.log(
          `${event} depot ${depotId}: ${ids.length} staff, ${optedOut} opted out, ${devices} devices, ${delivered} delivered`,
        );
        this.recordDelivery(notificationId, devices, delivered);
      })
      .catch((e) => this.logger.warn(`Ops push for ${event} failed: ${(e as Error).message}`));
  }

  /** Fire-and-forget: what the push reached, kept on the row so the HQ list can say "sent" from "arrived". */
  private recordDelivery(notificationId: string, devices: number, delivered: number): void {
    // Promise.resolve().then so that even a repository that throws before returning a promise is a log line.
    void Promise.resolve()
      .then(() => this.repo.markDelivery(notificationId, devices, delivered))
      .catch((e) => this.logger.warn(`could not record the delivery of ${notificationId}: ${(e as Error).message}`));
  }

  /**
   * The email channel. Owner rule 24 Nov 2026: every staff notification an n8n workflow raises
   * goes out on the bell and push, email, and (once Meta is ready) WhatsApp. A kind with an email
   * template (STAFF_EMAIL_TEMPLATES) is emailed to the same accounts as its push, before anyone's
   * push switch applies: admin-service keeps to each one's EMAIL switch for the same toggle.
   * Reached only for a newly filed row, like the push, so a retry or a replay of the event emails
   * nobody twice. Fire-and-forget: the row is the record, and a refusal costs the email only.
   */
  private emailStaff(event: NotificationEvent, ids: string[], vars: Record<string, string>, path: string): void {
    const template = STAFF_EMAIL_TEMPLATES[event];
    const toggle = STAFF_TOGGLE_FOR_EVENT[event];
    if (!template || !toggle || !this.staffEmail) return;
    void this.staffEmail
      .send({
        accountIds: ids,
        toggle,
        subject: renderMessage(template.subject, vars),
        text: renderMessage(template.body, vars),
        path,
      })
      .catch((e) => this.logger.warn(`Email for ${event} failed: ${(e as Error).message}`));
  }

  /**
   * Drop the staff who switched push off for this kind of alert on their settings screen.
   *
   * Fails OPEN: if admin-service cannot be reached nobody is dropped, because an alert nobody
   * sees costs more than one a person asked not to get. An event without a switch is untouched.
   */
  private async withoutOptedOut(ids: string[], event: NotificationEvent): Promise<string[]> {
    const toggle = STAFF_TOGGLE_FOR_EVENT[event];
    if (!toggle || !this.staffPrefs || ids.length === 0) return ids;
    try {
      const off = await this.staffPrefs.pushDisabled(ids, toggle);
      return off.size === 0 ? ids : ids.filter((id) => !off.has(id));
    } catch (e) {
      this.logger.warn(`staff prefs unreadable for ${event}, sending to all: ${(e as Error).message}`);
      return ids;
    }
  }

  async notify<E extends NotificationEvent>(
    event: E,
    phone: string,
    vars: Record<string, string>,
    customerId: string | null = null,
    depotId: string | null = null,
    dedupeKey: string | null = null,
  ): Promise<FiledRow<E>> {
    const { record } = await this.notifyOnce(event, phone, vars, customerId, depotId, dedupeKey);
    return record as FiledRow<E>;
  }

  /**
   * `notify`, also saying whether this call filed the row (false: the dedupe key already had one, or the
   * customer limits processing and this is a promotion, which leaves no row at all: `record` is null).
   *
   * That question THROWS when it cannot be answered: "could not ask" must not read as "nobody asked".
   */
  async notifyOnce(
    event: NotificationEvent,
    phone: string,
    vars: Record<string, string>,
    customerId: string | null = null,
    depotId: string | null = null,
    dedupeKey: string | null = null,
  ): Promise<{ record: NotificationRecord | null; created: boolean }> {
    if (customerId && this.restricted && (PROMOTIONAL_EVENTS as readonly NotificationEvent[]).includes(event)) {
      if ((await this.restricted([customerId])).has(customerId)) return { record: null, created: false };
    }
    const message = renderMessage(templateFor(event, await this.localeFor(customerId, event)), vars);
    const destination: DestinationOptions = {
      ...(await this.destinationOptions(event)),
      depotId: OPS_EVENTS.includes(event) ? depotId : null,
    };
    /*
     * The row first, the transport after — the reverse of how this used to read.
     *
     * F1 keeps the push fire-and-forget: transport must never block or fail an
     * already-committed notification, and the preference read must not put a cross-service
     * round trip in front of every write. That is unchanged. What changes (K5.4) is that
     * the row is written BEFORE the push is fired, so the chain has an id to come back to
     * — and a push that dies stops being a log line reading "skipped" on a row that claims
     * it was sent. Until this, nothing in the system had ever written FAILED or filled the
     * `error` column: two columns whose whole job is to say a message did not arrive.
     */
    const row = {
      event,
      customerId,
      phone,
      message,
      status: NotificationStatus.SENT,
      error: null,
      // O1a: the column ships and starts filling one release before the client reads it,
      // so the list is never half-tappable — by the time the reader lands, every row
      // written since this release already carries its destination.
      destination: storedDestinationFor(event, vars, destination),
      // O6: which depot this row belongs to. Null for customer rows — a customer's order
      // update is not a depot's alert — and null for every ops row written before the
      // column existed.
      depotId: OPS_EVENTS.includes(event) ? depotId : null,
    };
    // Only a sender that names its event pays for the dedupe; everyone else keeps the plain append.
    const { record, created } = dedupeKey
      ? await this.repo.recordOnce({ ...row, dedupeKey })
      : { record: await this.repo.record(row), created: true };

    // A retried send of the same event: the customer already has this row (and its push),
    // so nothing is sent a second time. A row that FAILED to push is not retried here either -
    // the failure is recorded on it, and a duplicate push is the worse outcome.
    if (!created) return { record, created };

    const failed = (e: unknown) => {
      const reason = (e as Error).message;
      this.logger.warn(`Push for ${event} failed: ${reason}`);
      // Fail-soft on the bookkeeping too: if THIS write dies the message is still in the
      // customer's inbox, and an unhandled rejection here would be a second outage on top
      // of the first.
      void this.repo
        .markFailed(record.id, reason)
        .catch((err) => this.logger.warn(`could not mark ${record.id} failed: ${(err as Error).message}`));
    };

    if (customerId) {
      // A staff kind with an email template (AI-9) goes to this one account by email too.
      this.emailStaff(event, [customerId], vars, destinationFor(event, vars, destination));
      void this.pushAllowedFor(customerId)
        // An alert addressed to one staff account (an approval waiting on them) honours that
        // person's own switch, exactly as a depot-wide one does.
        .then(async (allowed) =>
          allowed && (await this.withoutOptedOut([customerId], event)).length > 0
            ? this.push.sendToCustomer(customerId, {
                title: 'Hydromart',
                body: message,
                url: destinationFor(event, vars, destination),
                n: record.id,
              })
            : undefined,
        )
        // CRM-07: the senders swallow errors and report counts, so "every device refused it" is
        // a return value, not a throw. No device at all is not a failure: the inbox row is the
        // delivery.
        .then((sent) => {
          if (sent) this.recordDelivery(record.id, sent.devices, sent.delivered);
          if (sent && sent.devices > 0 && sent.delivered === 0) {
            failed(new Error(`push tidak sampai ke ${sent.devices} perangkat`));
          }
        })
        // A customer who muted push has not suffered a failed delivery — `pushAllowedFor`
        // resolves, nothing is sent, and the row stays SENT. Only a throw lands here.
        .catch(failed);
      // WhatsApp is additive: the row and the push above are already on their way, and this never throws.
      void this.whatsapp?.enqueue({ event, customerId, notificationId: record.id, dedupeKey, vars });
    } else if (APPROVER_CAP_FOR_EVENT[event] || (depotId && OPS_EVENTS.includes(event))) {
      // No customer to push to, but a depot whose staff this is for. The preference check
      // above is deliberately NOT applied: it is a customer's mute on their own order
      // updates, not a staff member's opt-out from an incident at the depot they work at.
      this.pushToDepotStaff(event, message, depotId, vars, destination, record.id);
    }
    // The number that received this is no longer the customer's: its WhatsApp consent ends with it.
    if (event === NotificationEvent.PHONE_CHANGED) void this.whatsapp?.phoneChanged(phone);
    return { record, created };
  }

  /** The dedupe keys of this event's rows from `since` on: how a sender counts what it already raised. */
  async recentDedupeKeys(event: NotificationEvent, since: Date): Promise<string[]> {
    return this.repo.dedupeKeysSince(event, since);
  }

  /** A customer's own notification inbox, newest first. */
  async listForCustomer(customerId: string, limit = 30): Promise<NotificationRecord[]> {
    return this.repo.listForCustomer(customerId, Math.min(Math.max(limit, 1), 100));
  }

  /**
   * Staff operational feed (PRD 10d): recent notifications for operational events, with
   * the caller's own read receipts. Read state is per staff member, never shared.
   *
   * `personalOnly`: an account whose role is tied to a depot but has none assigned yet. It has no
   * depot's alerts to read and no decision to make, only what is addressed to it.
   */
  async listOpsFeed(
    staffId: string,
    depotIds?: readonly string[],
    limit = 50,
    role?: string | null,
    options: OpsFeedOptions = {},
  ): Promise<OpsNotificationRecord[]> {
    const scope = this.feedScope(role, depotIds, options.personalOnly);
    let events: string[] = scope.events;
    // [] is a filter that matches nothing (every name asked for was unknown), not "no filter".
    if (options.events) events = events.filter((e) => options.events!.includes(e));
    return this.repo.listOpsFeedFor(events, staffId, clampLimit(limit), depotIds, {
      after: options.after,
      unreadOnly: options.unreadOnly,
      decidable: scope.decidable,
    });
  }

  /** One row of the staff feed, as this reader would see it; null when it is not theirs. */
  async getOps(
    id: string,
    staffId: string,
    depotIds?: readonly string[],
    role?: string | null,
    personalOnly = false,
  ): Promise<OpsNotificationRecord | null> {
    const scope = this.feedScope(role, depotIds, personalOnly);
    return this.repo.findOpsFor(id, scope.events, staffId, depotIds, scope.decidable);
  }

  /** One row of a customer's own inbox; null when it is not theirs. */
  async getMine(id: string, customerId: string): Promise<NotificationRecord | null> {
    return this.repo.findForCustomer(id, customerId);
  }

  /**
   * Flow 6b: what a reader's feed is made of. A decision's row is for the readers who may make it: a
   * courier's cash and its shortfall is not the other couriers' business, and a price change is head
   * office's. Anything addressed to one person is theirs whatever their role (the repository holds it to
   * them, a leave that was filed for one supervisor before decisions went to everybody included), and every
   * other depot alert needs `opsNotif`.
   *
   * `decidable` is the part of that for the decisions filed with no recipient: the events the reader
   * holds the capability for. The repository reads such a row as theirs only for these, and at their own
   * depots. `undefined` (no reader named) is every event and every decision.
   */
  private feedScope(
    role: string | null | undefined,
    depotIds?: readonly string[],
    personalOnly = false,
  ): { events: NotificationEvent[]; decidable: NotificationEvent[] } {
    if (role === undefined) return { events: OPS_EVENTS, decidable: UNADDRESSED_DECISION_EVENTS };
    const events = OPS_EVENTS.filter((event) => {
      if (PERSONAL_OPS_EVENTS.includes(event)) return true;
      if (personalOnly) return false;
      return mayDecide(event, role, depotIds);
    });
    const decidable = personalOnly
      ? []
      : UNADDRESSED_DECISION_EVENTS.filter((event) => mayDecide(event, role, depotIds));
    return { events, decidable };
  }

  /** Mark one ops notification read for this staff member. Idempotent; null when it is not in their feed. */
  async markOpsRead(
    notificationId: string,
    staffId: string,
    depotIds?: readonly string[],
    role?: string | null,
    personalOnly = false,
  ): Promise<Date | null> {
    const scope = this.feedScope(role, depotIds, personalOnly);
    return this.repo.markOpsRead(notificationId, scope.events, staffId, depotIds, scope.decidable);
  }

  /**
   * Mark the whole current feed read for this staff member. Idempotent. The list shows a page of fifty and
   * loads more on request, so "all" is every row they have loaded and then some: up to `MARK_ALL_LIMIT`.
   */
  async markAllOpsRead(
    staffId: string,
    depotIds?: readonly string[],
    limit = MARK_ALL_LIMIT,
    role?: string | null,
    personalOnly = false,
  ): Promise<number> {
    const scope = this.feedScope(role, depotIds, personalOnly);
    const window = Math.min(Math.max(limit, 1), MARK_ALL_LIMIT);
    return this.repo.markAllOpsRead(scope.events, staffId, window, depotIds, scope.decidable);
  }
}

/** What narrows a staff feed beyond who is reading it. */
export interface OpsFeedOptions {
  /** Only these events (the feed's own filter chips, applied on the server so a page is not mostly filtered out). */
  events?: string[];
  /** The id of the last row of the previous page. */
  after?: string;
  unreadOnly?: boolean;
  personalOnly?: boolean;
}

const clampLimit = (limit: number): number => Math.min(Math.max(limit, 1), 100);
const MARK_ALL_LIMIT = 1000;
