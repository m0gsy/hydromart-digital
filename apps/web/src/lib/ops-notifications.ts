'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';

import { api, ApiError } from './api';
import { endpoints } from './endpoints';
import { useAsync } from './use-async';
import type { OpsNotification } from './types';

/**
 * Shared ops-notification feed state for the desktop ops centre and the manager mobile
 * console — one behaviour, two presentations. Read receipts live in crm-service and are
 * per staff member, so marking read here is one-way and survives a reload (there is no
 * "mark unread": an alert someone has seen is seen).
 */

export type OpsNotifGroup = 'orders' | 'stock' | 'courier' | 'sales' | 'reports' | 'hr';
/**
 * `main`: everything except the routine reports. Head office's newest fifty were forty-nine weekly sales
 * reports and one settlement, so the one chip that is not a filter on one kind of alert is the one it opens on.
 */
export type OpsNotifFilter = 'all' | 'main' | 'unread' | OpsNotifGroup;

/** Chip row, shared so desktop and mobile offer the same filters (styling stays local). */
export const OPS_FILTERS: { key: OpsNotifFilter; labelKey: string }[] = [
  { key: 'all', labelKey: 'opsFix.notif.filterAll' },
  { key: 'unread', labelKey: 'opsFix.notif.filterUnread' },
  // O6: the depot's own arriving orders — the first ops event a depot's staff will read
  // every day, so it sits ahead of the ledger chips rather than under "Semua".
  { key: 'orders', labelKey: 'opsFix.notif.filterOrders' },
  { key: 'stock', labelKey: 'opsFix.notif.filterStock' },
  { key: 'courier', labelKey: 'opsFix.notif.filterCourier' },
  { key: 'sales', labelKey: 'opsFix.notif.filterSales' },
  { key: 'reports', labelKey: 'opsFix.notif.filterReports' },
  { key: 'hr', labelKey: 'opsFix.notif.filterHr' },
];

/** Head office's chips: "Utama" first (its default), "Semua" last. */
export const HQ_FILTERS: { key: OpsNotifFilter; labelKey: string }[] = [
  { key: 'main', labelKey: 'opsFix.notif.filterMain' },
  ...OPS_FILTERS.filter((f) => f.key !== 'all'),
  { key: 'all', labelKey: 'opsFix.notif.filterAll' },
];

/**
 * Every event crm-service files into the ops feed, and the chip it answers to.
 *
 * F4: this named two of the nine. The other seven — an untracked sale, a meter variance,
 * the daily sales figure and all four HR events — were filed, listed under "Semua", and
 * reachable by no chip, so nobody hunting for one could narrow to it. `OPS_EVENTS` in
 * `types.ts` mirrors the service's own list and a test asserts this map covers all of it,
 * so a tenth event fails here rather than arriving invisible.
 */
export const OPS_EVENT_GROUP: Record<string, OpsNotifGroup> = {
  DEPOT_ORDER_INCOMING: 'orders',
  DEPOT_ORDER_RESCHEDULED: 'orders',
  DEPOT_ORDER_ADDRESS_CHANGED: 'orders',
  DEPOT_ORDER_CANCELLED: 'orders',
  DEPOT_PAYMENT_PROOF: 'orders',
  DEPOT_PAYMENT_UNCONFIRMED: 'orders',
  APPROVAL_REQUESTED: 'orders',
  // Flow 6b: the courier's cash is a courier matter; a price change is the depot's sales.
  COURIER_SETTLEMENT_SUBMITTED: 'courier',
  PRICE_OVERRIDE_PROPOSED: 'sales',
  // A courier's claim is a courier matter; a refund is about an order.
  EXPENSE_CLAIM_SUBMITTED: 'courier',
  EXPENSE_CLAIM_APPROVED: 'courier',
  EXPENSE_CLAIM_REJECTED: 'courier',
  REFUND_REQUESTED: 'orders',
  // AI-5: a prospective franchise partner is a sales lead, and "Sales" is who it is for.
  FRANCHISE_APPLICATION_SUBMITTED: 'sales',
  // HD-12: a cost cap is a money matter, filed with the approvals.
  WA_CAP_WARNING: 'orders',
  WA_CAP_REACHED: 'orders',
  // AI-9: approvals waiting are decisions, the same bucket as the other approval alerts.
  MORNING_SUMMARY: 'orders',
  // AI-7c: a request waiting for a decision, the same bucket.
  AI_ACCESS_REQUESTED: 'orders',
  // HD-15: equipment maintenance is a depot upkeep matter, filed with stock.
  MAINTENANCE_DUE: 'stock',
  PERMIT_DUE: 'stock',
  LAB_TEST_DUE: 'stock',
  QUALITY_HOLD: 'stock',
  // AI-26: the weekly Sales report is a sales matter, like a new franchise application.
  SALES_WEEKLY_REPORT: 'reports',
  // AI-31: an agent needs a person's attention, the same bucket as the access request.
  AI_AGENT_FLAG: 'orders',
  AI_AGENT_CAP: 'orders',
  AI_AGENT_STOPPED: 'orders',
  AI_CONTENT_READY: 'orders',
  AI_AD_READY: 'orders',
  // AI-14: a calon mitra is a sales matter, like the weekly report.
  AI_LEAD_NEW: 'sales',
  AI_LEAD_REMIND: 'sales',
  AI_LEAD_ESCALATE: 'sales',
  AI_CS_NEW: 'orders',
  AI_CS_REMIND: 'orders',
  AI_CS_ESCALATE: 'orders',
  VISIT_FINDING: 'stock',
  FOLLOW_UP_OVERDUE: 'stock',
  // HD-23: a bill to pay is a money matter, filed with the approvals.
  PARTNER_BILL: 'orders',
  PARTNER_BILL_VOID: 'orders',
  COURIER_DELIVERY_ASSIGNED: 'courier',
  COURIER_SHIFT_AUTO_CLOSED: 'courier',
  DELIVERY_SLA_BREACHED: 'courier',
  STOCK_LOW: 'stock',
  // A sale the depot has no stock line for, and a meter reading that disagrees with the
  // litres sold, are both "the stock ledger is wrong" — the same person chases them.
  STOCK_UNTRACKED: 'stock',
  METER_VARIANCE: 'stock',
  COURIER_INCIDENT: 'courier',
  // The daily figure and the weekly report are routine reports, not alerts: 3,448 daily figures in 90 days.
  DEPOT_SALES_UPDATE: 'reports',
  DEPOT_DAY_CLOSED: 'reports',
  CLOSING_DIGEST: 'reports',
  // A day still open is something to act on, so it stays on "Utama" with the money matters.
  DEPOT_NOT_CLOSED: 'orders',
  LEAVE_SUBMITTED: 'hr',
  LEAVE_WAITING_HR: 'hr',
  LEAVE_APPROVED: 'hr',
  LEAVE_REJECTED: 'hr',
  HR_ANNOUNCEMENT: 'hr',
  LOAN_REQUEST_SUBMITTED: 'hr',
  LOAN_REQUEST_APPROVED: 'hr',
  LOAN_REQUEST_REJECTED: 'hr',
  STAFF_BORROW_REQUESTED: 'hr',
  STAFF_BORROW_APPROVED: 'hr',
  STAFF_BORROW_REJECTED: 'hr',
  SHIFT_REMINDER: 'hr',
  PAYSLIP_READY: 'hr',
  ATTENDANCE_LATE: 'hr',
  ATTENDANCE_REJECTED: 'hr',
  HR_BANK_ACCOUNT_CHANGED: 'hr',
};

/** Pure: apply the chip filter. `read` decides unread-ness (server receipt + local overlay). */
export function filterOpsFeed(
  feed: OpsNotification[],
  filter: OpsNotifFilter,
  isRead: (n: OpsNotification) => boolean,
): OpsNotification[] {
  return feed.filter((n) => {
    if (filter === 'unread') return !isRead(n);
    if (filter === 'all') return true;
    if (filter === 'main') return OPS_EVENT_GROUP[n.event] !== 'reports';
    return OPS_EVENT_GROUP[n.event] === filter;
  });
}

/** Pure: bucket a newest-first feed by day, preserving order. `label` renders the heading. */
export function groupOpsFeedByDay(
  feed: OpsNotification[],
  label: (iso: string) => string,
): { label: string; items: OpsNotification[] }[] {
  const out: { label: string; items: OpsNotification[] }[] = [];
  for (const n of feed) {
    const key = label(n.createdAt);
    const last = out[out.length - 1];
    if (last && last.label === key) last.items.push(n);
    else out.push({ label: key, items: [n] });
  }
  return out;
}

/** The server's page size (crm-service answers fifty by default). A page this full may have another behind it. */
const PAGE = 50;

/** What the server is asked for a chip: the events of its group, or the unread, or everything. */
export function queryForFilter(filter: OpsNotifFilter): { events?: string[]; unread?: boolean } {
  if (filter === 'all') return {};
  if (filter === 'unread') return { unread: true };
  const events = Object.entries(OPS_EVENT_GROUP)
    .filter(([, group]) => (filter === 'main' ? group !== 'reports' : group === filter))
    .map(([event]) => event);
  return { events };
}

export function useOpsNotifications(initialFilter: OpsNotifFilter = 'all') {
  const [filter, setFilter] = useState<OpsNotifFilter>(initialFilter);
  const query = useMemo(() => queryForFilter(filter), [filter]);
  // The first page is cut by the chip on the SERVER: a chip over the newest fifty rows is empty whenever
  // the newest fifty are something else.
  const feed = useAsync<OpsNotification[]>(
    () => api.get(endpoints.notifications.opsPage(query), true),
    [filter],
  );
  const [later, setLater] = useState<OpsNotification[]>([]);
  const [lastPage, setLastPage] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  // A new first page (another chip, or a refetch on coming back to the app) starts the pages over.
  useEffect(() => {
    setLater([]);
    setLastPage(null);
    setMoreError(null);
  }, [feed.data]);

  // Optimistic overlay over the server receipts: the row greys out immediately instead of
  // waiting on a refetch. Cleared naturally on reload, when the server value takes over.
  const [justRead, setJustRead] = useState<Set<string>>(new Set());

  const all = useMemo(() => [...(feed.data ?? []), ...later], [feed.data, later]);
  const hasMore = (lastPage ?? feed.data?.length ?? 0) >= PAGE;
  const isRead = useCallback((n: OpsNotification) => n.readAt != null || justRead.has(n.id), [justRead]);
  const unreadCount = all.filter((n) => !isRead(n)).length;
  const visible = useMemo(() => filterOpsFeed(all, filter, isRead), [all, filter, isRead]);

  /** The next page, starting after the last row shown. A failure is said under the rows and the button retries it. */
  const loadMore = useCallback(async () => {
    const last = all[all.length - 1];
    if (!last || loadingMore) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const page = await api.get<OpsNotification[]>(
        endpoints.notifications.opsPage({ ...query, cursor: last.id }),
        true,
      );
      setLater((prev) => [...prev, ...page]);
      setLastPage(page.length);
    } catch (e) {
      setMoreError(e instanceof ApiError ? e.message : 'Something went wrong.');
    } finally {
      setLoadingMore(false);
    }
  }, [all, loadingMore, query]);

  /** Undo one optimistic mark. Non-blocking still, but no longer silently wrong. */
  const unmark = useCallback((ids: string[]) => {
    setJustRead((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.delete(id);
      return next;
    });
  }, []);

  const markRead = useCallback(
    (n: OpsNotification) => {
      if (n.readAt != null) return;
      setJustRead((prev) => new Set(prev).add(n.id));
      // Still fire-and-forget — a failed receipt must not block the reader — but the
      // optimistic grey-out is ROLLED BACK when the receipt does not land. Swallowing the
      // failure outright left the row looking read until a reload nobody performs, which
      // is how an unread alert disappears without ever being seen.
      void api
        .post(endpoints.notifications.opsRead(n.id), undefined, true)
        .catch(() => unmark([n.id]));
    },
    [unmark],
  );

  const markAllRead = useCallback(() => {
    const ids = all.map((n) => n.id);
    setJustRead(new Set(ids));
    void api
      .post(endpoints.notifications.opsReadAll, undefined, true)
      .catch(() => unmark(ids));
  }, [all, unmark]);

  return {
    feed,
    all,
    visible,
    filter,
    setFilter,
    isRead,
    unreadCount,
    markRead,
    markAllRead,
    hasMore,
    loadMore,
    loadingMore,
    moreError,
  };
}
