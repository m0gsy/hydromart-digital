import { NotificationEvent } from './notification-event';

/**
 * Where a push notification should land when the user taps it.
 *
 * The pipe for this already existed end to end — `PushPayload.url` is declared, filled,
 * shipped inside the FCM `data` block and read by the tap handler. What it carried was
 * the string `'/notifications'`, for all eighteen events: an order arriving, a voucher
 * being granted and a reorder nudge all dropped the user on the same inbox and made them
 * find the thing themselves. This gives each event the screen it is actually about.
 *
 * F2 — the paragraph that used to sit here was wrong, and it was wrong in the direction
 * that hid a bug. It said the operational and HR events "carry no `customerId`, so they
 * never reach a device at all", and used that to justify leaving them on the inbox. HR
 * events do carry one: `leave.service.ts` passes `supervisor.authSubjectId` and
 * `employee.authSubjectId`, and `announcement.service.ts` does the same — so they are
 * pushed, they are tapped, and `/notifications` is `@Roles(CUSTOMER)`. Every one of those
 * taps ended on a 403.
 *
 * The destination stays the inbox anyway, and that is now a decision rather than an
 * oversight: which staff feed a person can open depends on their role, and this service
 * does not know it. `notificationHome()` in the web app does, and the inbox page redirects
 * there — one place, covering the tap, the deep link and the bookmark alike.
 *
 * Order events need the order's id, which is not otherwise in `vars` — the templates
 * quote the human-readable `orderNumber`. Passing the id alongside is deliberate and
 * harmless: `renderMessage()` only substitutes tokens the template actually contains, so
 * a var no template names is invisible in the copy. It falls back to the order list when
 * an emitter has not been taught to send one, which is what an older service still does.
 */
const INBOX = '/notifications';

/**
 * Flow 6a: what the destination may depend on besides the event. Every switch defaults OFF,
 * so a caller that knows nothing sends the old destination.
 */
export interface DestinationOptions {
  /**
   * `/hr/leave` is pruned from the Ops APK up to v1.15.0, where the tap would open a file
   * that is not there (a blank screen). Owner decision 2026-11-19: behind a brake, read
   * fail-closed, switched on once the release that carries the screen is installed.
   */
  leaveScreen?: boolean;
  /**
   * The depot a depot alert is about. Its screen reads the depot from the console's switcher,
   * so an overseer of several depots would open the one selected last and see no problem:
   * `depot=` names the right one (the console selects it when the reader may see it).
   */
  depotId?: string | null;
}

/** `depot=<id>` on a depot screen, when the alert names its depot. */
function forDepot(url: string, depotId: string | null | undefined): string {
  return depotId ? `${url}${url.includes('?') ? '&' : '?'}depot=${encodeURIComponent(depotId)}` : url;
}

/** `path?id=<id>` when the emitter sent the id, else the bare screen. */
function withId(path: string, id: string | undefined): string {
  return id ? `${path}?id=${encodeURIComponent(id)}` : path;
}

const ORDER_EVENTS = new Set<NotificationEvent>([
  NotificationEvent.ORDER_RECEIVED,
  NotificationEvent.ORDER_CONFIRMED,
  NotificationEvent.ORDER_ON_DELIVERY,
  NotificationEvent.ORDER_DELIVERED,
  NotificationEvent.ORDER_COMPLETED,
  NotificationEvent.ORDER_CANCELLED,
  // Both open the order they are about: a reschedule is only actionable next to the
  // delivery it moved, and "you can no longer cancel this yourself" is only useful on the
  // screen that now offers the depot's number instead (H10).
  NotificationEvent.ORDER_DRIVER_ASSIGNED,
  NotificationEvent.DELIVERY_RESCHEDULED,
  // The rating form is on the order itself — tapping "how was it?" must land on the order.
  NotificationEvent.REVIEW_REQUEST,
  // The order the money is about: pay it again, see its refund.
  NotificationEvent.PAYMENT_FAILED,
  NotificationEvent.PAYMENT_REMINDER,
  NotificationEvent.REFUND_PROCESSED,
  // HD-18: the unpaid-order reminder opens the order to pay it.
  NotificationEvent.UNPAID_ORDER,
]);

export function destinationFor(
  event: NotificationEvent,
  vars: Record<string, string> = {},
  options: DestinationOptions = {},
): string {
  if (ORDER_EVENTS.has(event)) {
    const id = vars.orderId;
    // `?id=` and not `/orders/<id>`: F1 turned every dynamic segment into a query
    // parameter so the app could be exported as files. The client rewrites the old shape
    // too, because notifications sent before that change are still on people's phones.
    return id ? `/orders/detail?id=${encodeURIComponent(id)}` : '/orders';
  }
  switch (event) {
    case NotificationEvent.POINTS_EARNED:
    case NotificationEvent.POINTS_EXPIRING:
    case NotificationEvent.MEMBERSHIP_TIER_UPGRADED:
      return '/rewards';
    case NotificationEvent.VOUCHER_GRANTED:
    case NotificationEvent.VOUCHER_EXPIRING:
      return '/vouchers';
    // "Your gallon is probably running low" — the point of the message is to reorder,
    // so it opens the catalogue, not a record of what was ordered before.
    case NotificationEvent.REORDER_REMINDER:
      return '/products';
    // The customer's own gallon deposit card lives on the account screen: how many they hold
    // and how much deposit is waiting for them is exactly what the message is about.
    case NotificationEvent.GALLON_RETURN_REMINDER:
      return '/account';
    // HD-18: tomorrow's delivery is looked up (and paused) on the subscriptions screen.
    case NotificationEvent.SUBSCRIPTION_TOMORROW:
      return '/subscriptions';
    case NotificationEvent.CUSTOMER_REGISTERED:
      return '/';
    /*
     * The kasbon events, and they are the first HR events to name a screen rather than fall
     * back to the inbox.
     *
     * They can, because unlike leave the two directions land on two screens that are not
     * role-ambiguous: the decider's queue and the applicant's own request list. `/hr/me/*`
     * is self-service and open to any signed-in employee; `/hr/loans/requests` is
     * `kasbonApprove`, which is exactly the set of people this event is ever sent to.
     *
     * This is what makes the push worth sending at all. A notification that wakes a phone
     * and then drops the person on a list of notifications has told them something is
     * waiting without taking them to it.
     *
     * `/hr/loans/**` must survive the mobile route pruning for this to land — see
     * `SURFACES.ops.serves` in apps/web/scripts/build-mobile.mjs, which fails the build if
     * it ever stops being exported.
     */
    case NotificationEvent.LOAN_REQUEST_SUBMITTED:
      return '/hr/loans/requests';
    /*
     * O6: a new or rescheduled order for the depot opens in the ops queue, which deep-links
     * with `?order=<id>` (dashboard/orders/page.tsx). Without a case these fell to the inbox
     * — the push woke the phone and left the operator to find the order by hand.
     * `/dashboard` is served by the ops binary (only `hq` and the HR console are pruned).
     */
    case NotificationEvent.DEPOT_ORDER_INCOMING:
    case NotificationEvent.DEPOT_ORDER_RESCHEDULED:
    case NotificationEvent.DEPOT_ORDER_ADDRESS_CHANGED:
    case NotificationEvent.DEPOT_ORDER_CANCELLED:
    case NotificationEvent.DEPOT_PAYMENT_UNCONFIRMED:
    // Flow 6a: an order on the road past its depot's SLA opens that order too.
    case NotificationEvent.DELIVERY_SLA_BREACHED:
    // The receipt is checked beside its order (order-detail's proof panel, then "Konfirmasi
    // lunas"). `/dashboard/payments` is the depot's QRIS settings, `depotAdmin` only, so the
    // depot head who gets this push was opening a screen that refused them.
    case NotificationEvent.DEPOT_PAYMENT_PROOF:
      return vars.orderId
        ? `/dashboard/orders?order=${encodeURIComponent(vars.orderId)}`
        : '/dashboard/orders';
    case NotificationEvent.LOAN_REQUEST_APPROVED:
    case NotificationEvent.LOAN_REQUEST_REJECTED:
      return '/hr/me/kasbon';
    // One screen for both ends: what waits for the decider, and what the asker asked for. Web only.
    case NotificationEvent.STAFF_BORROW_REQUESTED:
    case NotificationEvent.STAFF_BORROW_APPROVED:
    case NotificationEvent.STAFF_BORROW_REJECTED:
      return '/hr/depot-requests';
    // The courier's own claims, with the reviewer's reason.
    case NotificationEvent.EXPENSE_CLAIM_APPROVED:
    case NotificationEvent.EXPENSE_CLAIM_REJECTED:
      return '/driver/expenses';
    // The courier's own delivery; `/driver/deliveries/detail` is in the ops binary (asserted
    // by build-mobile.mjs). Falls back to the list when an emitter sent no delivery id.
    case NotificationEvent.COURIER_DELIVERY_ASSIGNED:
      return vars.deliveryId
        ? `/driver/deliveries/detail?id=${encodeURIComponent(vars.deliveryId)}`
        : '/driver';
    // The courier's deposit screen (`/driver/settlement` is a static ops-binary route).
    case NotificationEvent.COURIER_SHIFT_AUTO_CLOSED:
      return '/driver/settlement';
    // The manager's phone console; `/m/manager` is asserted by build-mobile.mjs.
    case NotificationEvent.APPROVAL_REQUESTED:
      return vars.approvalId
        ? `/m/manager/approvals/detail?id=${encodeURIComponent(vars.approvalId)}`
        : '/m/manager/approvals';
    // Self-service HR pages, open to any signed-in employee. Flow 6a: the slip itself.
    case NotificationEvent.PAYSLIP_READY:
      return vars.payrollId ? withId('/hr/me/payroll/detail', vars.payrollId) : '/hr/me/payroll';
    case NotificationEvent.ATTENDANCE_LATE:
    case NotificationEvent.ATTENDANCE_REJECTED:
      return '/hr/me/attendance';
    // HR-6: no self-service page shows the salary account, so the tap opens the employee's own HR hub.
    case NotificationEvent.HR_BANK_ACCOUNT_CHANGED:
      return '/hr/me';
    // The reminder is about punching in, so it opens the check-in screen.
    case NotificationEvent.SHIFT_REMINDER:
      return '/hr/me/check-in';
    /*
     * Flow 6a (plan PR-6): the events that still fell to the inbox. Every screen below is in
     * the Ops APK from v1.15.0 on; `/hr/leave` is the one that is not, hence its brake.
     * The depot screens are `depotFinance`/ops pages the alert's recipients already open.
     */
    case NotificationEvent.STOCK_LOW:
    case NotificationEvent.STOCK_UNTRACKED:
      return forDepot('/dashboard/inventory?low=1', options.depotId);
    case NotificationEvent.METER_VARIANCE:
      return forDepot('/dashboard/meter', options.depotId);
    case NotificationEvent.COURIER_INCIDENT:
      return forDepot(withId('/dashboard/incidents', vars.incidentId), options.depotId);
    case NotificationEvent.DEPOT_SALES_UPDATE:
      return forDepot('/dashboard/reports', options.depotId);
    // Where a day is closed in every app build in the field; the closing screen is web only so far.
    case NotificationEvent.DEPOT_DAY_CLOSED:
    case NotificationEvent.DEPOT_NOT_CLOSED:
      return forDepot('/dashboard/reports', options.depotId);
    // A close names its depot (a uuid, or nothing); the 22:00 list is about several.
    case NotificationEvent.CLOSING_DIGEST:
      return forDepot('/dashboard/reports', /^[0-9a-f-]{36}$/i.test(vars.depotId ?? '') ? vars.depotId : null);
    // Flow 6b: the screen that decides it. Settlements is in the Ops APK; pricing is head
    // office's, which no APK carries (a tap there lands home, the web opens it).
    case NotificationEvent.COURIER_SETTLEMENT_SUBMITTED:
      return forDepot(withId('/dashboard/settlements', vars.settlementId), options.depotId);
    case NotificationEvent.PRICE_OVERRIDE_PROPOSED:
      return '/hq/pricing';
    // The expense queue is in the Ops APK. So is a franchise owner's refund queue; the web sends finance on
    // to its twin, head office's (web only), which is also where a refund with no depot known is decided.
    case NotificationEvent.EXPENSE_CLAIM_SUBMITTED:
      return forDepot(withId('/dashboard/expense-claims', vars.claimId), options.depotId);
    case NotificationEvent.REFUND_REQUESTED:
      return options.depotId ? forDepot('/dashboard/refunds', options.depotId) : '/hq/refunds';
    // AI-5: the application itself (head office's, web only like pricing), or the list.
    case NotificationEvent.FRANCHISE_APPLICATION_SUBMITTED:
      return vars.applicationId ? withId('/hq/applications/detail', vars.applicationId) : '/hq/applications';
    // HD-12: the WhatsApp cost screen.
    case NotificationEvent.WA_CAP_WARNING:
    case NotificationEvent.WA_CAP_REACHED:
      return '/hq/whatsapp';
    // AI-9: the queue screen the summary names (an href of the HD-11 queue contract), else the inbox.
    // AI-7c: the screen where access is granted (HQ legal entities, the AI access matrix).
    case NotificationEvent.AI_ACCESS_REQUESTED:
      return '/hq/legal-entities';
    // HD-15: the depot console's maintenance list (in the Ops APK).
    // A depot digest carries its depot (a uuid, or nothing), like other depot events; the page
    // does not filter by it yet, so the tap opens the whole maintenance list.
    case NotificationEvent.MAINTENANCE_DUE:
      return forDepot('/dashboard/maintenance', /^[0-9a-f-]{36}$/i.test(vars.depotId ?? '') ? vars.depotId : null);
    // HD-14: the depot's quality card (lab tests and permits), same console as maintenance.
    case NotificationEvent.PERMIT_DUE:
    case NotificationEvent.LAB_TEST_DUE:
    case NotificationEvent.QUALITY_HOLD:
      return forDepot('/dashboard/quality', /^[0-9a-f-]{36}$/i.test(vars.depotId ?? '') ? vars.depotId : null);
    // HD-15B: the supervisor view in the Ops APK: the visit itself, or the depot's visit list.
    case NotificationEvent.VISIT_FINDING:
      return withId('/dashboard/visits/detail', /^[0-9a-f-]{36}$/i.test(vars.visitId ?? '') ? vars.visitId : undefined);
    case NotificationEvent.FOLLOW_UP_OVERDUE:
      return forDepot('/dashboard/visits', /^[0-9a-f-]{36}$/i.test(vars.depotId ?? '') ? vars.depotId : null);
    // HD-23: the owner's payout page, where the bills sent to them are listed.
    case NotificationEvent.PARTNER_BILL:
    case NotificationEvent.PARTNER_BILL_VOID:
      return '/dashboard/payout';
    case NotificationEvent.MORNING_SUMMARY:
      return /^\/[a-z0-9/-]+$/.test(vars.href ?? '') ? vars.href : INBOX;
    case NotificationEvent.LEAVE_SUBMITTED:
    case NotificationEvent.LEAVE_WAITING_HR:
      return options.leaveScreen ? withId('/hr/leave', vars.leaveId) : INBOX;
    case NotificationEvent.LEAVE_APPROVED:
    case NotificationEvent.LEAVE_REJECTED:
      return withId('/hr/me/leave', vars.leaveId);
    case NotificationEvent.HR_ANNOUNCEMENT:
      return withId('/hr/me/announcements', vars.announcementId);
    // The screen that can resume it (D2). The emitter used to try to say so itself, through an
    // argument that is the caller's token, so the row was never tappable.
    case NotificationEvent.SUBSCRIPTION_PAUSED:
      return '/subscriptions';
    default:
      return INBOX;
  }
}

/**
 * O1 — the destination as it is STORED on the audit row, which is not the same thing as
 * the destination a push payload gets. A push always needs somewhere to land, so
 * `destinationFor` falls back to the inbox; a row inside that same inbox must not become
 * a link back to the list it is already in. Null means "this row is not tappable", and
 * the client renders it as plain text rather than an affordance that lies.
 */
export function storedDestinationFor(
  event: NotificationEvent,
  vars: Record<string, string> = {},
  options: DestinationOptions = {},
): string | null {
  const url = destinationFor(event, vars, options);
  return url === INBOX ? null : url;
}
