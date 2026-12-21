'use client';

import Link from 'next/link';
import { Suspense, useMemo } from 'react';
import { Bell, CaretRight, Lock, Package, Siren, Warning, type Icon } from '@phosphor-icons/react';

import {
  LoadMoreFooter,
  NotificationDetail,
  OpenedNotificationNotice,
  useOpenedNotification,
} from '@/components/notifications/notification-detail';
import { RequireAuth } from '@/components/require-auth';
import { Badge, Card, CenterState, ErrorState, Skeleton } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { endpoints } from '@/lib/endpoints';
import { feedHref } from '@/lib/notification-access';
import { isNativeShell } from '@/lib/platform';
import { useT, type TVars } from '@/lib/locale-context';
import { OPS_FILTERS, groupOpsFeedByDay, useOpsNotifications } from '@/lib/ops-notifications';
import { canViewOpsNotifications } from '@/lib/roles';
import type { OpsNotification } from '@/lib/types';

type T = (key: string, vars?: TVars) => string;

// Per-event presentation. The ops feed only emits STOCK_LOW + COURIER_INCIDENT today
// (crm-service OPS_EVENTS); anything new falls back to the neutral bell style.
const EVENT_STYLE: Record<string, { icon: Icon; iconClass: string; bgClass: string; labelKey: string }> = {
  STOCK_LOW: { icon: Warning, iconClass: 'text-[color:var(--danger)]', bgClass: 'bg-[color:var(--danger-bg)]', labelKey: 'opsFix.notif.stockLow' },
  COURIER_INCIDENT: { icon: Siren, iconClass: 'text-red-700', bgClass: 'bg-red-50', labelKey: 'opsFix.notif.courierIncident' },
};
const FALLBACK_STYLE = { icon: Package, iconClass: 'text-brand-700', bgClass: 'bg-brand-50' };

function dayBucket(iso: string, t: T): string {
  const d = new Date(iso);
  const now = new Date();
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOf(now) - startOf(d)) / 86_400_000);
  if (diffDays <= 0) return t('opsFix.notif.today');
  if (diffDays === 1) return t('opsFix.notif.yesterday');
  return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' });
}

function NotifRow({
  n,
  read,
  onToggle,
  onOpen,
}: {
  n: OpsNotification;
  read: boolean;
  onToggle: () => void;
  onOpen: () => void;
}) {
  const { t } = useT();
  const { customer } = useAuth();
  const style = EVENT_STYLE[n.event];
  const RIcon = style?.icon ?? FALLBACK_STYLE.icon;
  const failed = n.status === 'FAILED';
  // The row opens what the alert is about (an order, the payments screen); tapping it also
  // marks it read. A row with nowhere to go for this reader opens its detail (the full text, what it is, when),
  // so no notification is a dead end. Flow 6a: no link when this role may not open the screen it is about.
  const href = feedHref(n.destination, customer?.role, !isNativeShell());
  const className = `flex w-full items-start gap-3 rounded-xl px-3 py-3 text-left transition-colors hover:bg-[color:var(--surface-soft)] ${read ? 'opacity-65' : ''}`;
  const title = style ? t(style.labelKey) : t(`notifications.events.${n.event}`);
  const inner = (
    <>
      <span className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${style?.bgClass ?? FALLBACK_STYLE.bgClass}`}>
        <RIcon size={17} weight="fill" className={style?.iconClass ?? FALLBACK_STYLE.iconClass} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <p className="text-sm font-semibold">{title}</p>
          {failed && <Badge tone="danger">{t('dashB.notifications.sendFailed')}</Badge>}
        </div>
        <p className="mt-0.5 text-sm text-muted">{n.message}</p>
        <p className="mt-1 text-xs tabular-nums text-muted">{new Date(n.createdAt).toLocaleString('id-ID')}</p>
      </div>
      {!read && <span className="mt-2 h-2 w-2 shrink-0 rounded-full bg-[color:var(--danger)]" aria-hidden />}
      {href && <CaretRight size={16} className="mt-2.5 shrink-0 text-[color:var(--text-muted)]" aria-hidden />}
    </>
  );
  return href ? (
    <Link href={href} onClick={onToggle} className={className}>
      {inner}
    </Link>
  ) : (
    <button
      type="button"
      onClick={() => {
        onToggle();
        onOpen();
      }}
      className={className}
    >
      {inner}
    </button>
  );
}

function FilterChip({ active, count, onClick, children }: { active: boolean; count?: number; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`tap-44 inline-flex items-center gap-1.5 min-h-11 rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${
        active ? 'bg-brand-800 text-on-brand' : 'border border-app text-[color:var(--text-muted)] hover:bg-brand-50'
      }`}
    >
      {children}
      {count != null && count > 0 && <span className="tabular-nums">· {count}</span>}
    </button>
  );
}

function NotificationsBody() {
  const { t } = useT();
  const { customer } = useAuth();
  const {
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
  } = useOpsNotifications();
  // A tapped push that this role may not open lands here with ?n=<id>: its detail opens on top of the list.
  const detail = useOpenedNotification<OpsNotification>(all, (id) =>
    api.get(endpoints.notifications.opsOne(id), true),
  );

  // Group the filtered feed by day bucket, preserving the newest-first order.
  const groups = useMemo(() => groupOpsFeedByDay(visible, (iso) => dayBucket(iso, t)), [visible, t]);

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Bell size={24} weight="fill" className="text-brand-500" />
          <h1 className="text-2xl font-bold">{t('opsFix.notif.title')}</h1>
        </div>
        {unreadCount > 0 && (
          <button
            type="button"
            onClick={markAllRead}
            className="text-sm font-semibold text-brand-700 hover:underline"
          >
            {t('opsFix.notif.markAllRead')}
          </button>
        )}
      </div>
      <p className="text-[12.5px] text-muted">{t('dashB.notifications.subtitle')}</p>
      <OpenedNotificationNotice error={detail.error} loading={detail.loading} onRetry={detail.retry} />

      <div className="flex flex-wrap gap-2">
        {OPS_FILTERS.map((f) => (
          <FilterChip
            key={f.key}
            active={filter === f.key}
            count={f.key === 'unread' ? unreadCount : undefined}
            onClick={() => setFilter(f.key)}
          >
            {t(f.labelKey)}
          </FilterChip>
        ))}
      </div>

      {feed.loading ? (
        <Skeleton className="h-64 w-full" />
      ) : feed.error ? (
        <ErrorState message={feed.error} onRetry={feed.reload} />
      ) : visible.length === 0 && filter === 'all' ? (
        <CenterState title={t('dashB.notifications.empty')} icon={<Bell size={40} weight="fill" />}>
          {t('dashB.notifications.emptyBody')}
        </CenterState>
      ) : visible.length === 0 ? (
        <CenterState
          title={filter === 'unread' ? t('opsFix.notif.noUnread') : t('opsFix.notif.emptyFilter')}
          icon={<Bell size={40} weight="fill" />}
        >
          {t('opsFix.notif.readNote')}
        </CenterState>
      ) : (
        <Card className="flex flex-col gap-1 p-2">
          {groups.map((g) => (
            <div key={g.label}>
              <p className="px-3 pb-1 pt-2 text-[10.5px] font-bold uppercase tracking-wide text-[color:var(--text-muted)]">{g.label}</p>
              {g.items.map((n) => (
                <NotifRow
                  key={n.id}
                  n={n}
                  read={isRead(n)}
                  onToggle={() => markRead(n)}
                  onOpen={() => detail.open(n)}
                />
              ))}
            </div>
          ))}
        </Card>
      )}
      <LoadMoreFooter hasMore={hasMore} loading={loadingMore} error={moreError} onMore={() => void loadMore()} />
      <NotificationDetail
        notification={detail.opened}
        role={customer?.role}
        desk={!isNativeShell()}
        onClose={detail.close}
      />
    </div>
  );
}

function Gate() {
  const { t } = useT();
  const { customer } = useAuth();
  if (!canViewOpsNotifications(customer?.role)) {
    return (
      <CenterState title={t('dashB.notifications.gateTitle')} icon={<Lock size={40} weight="fill" />}>
        {t('dashB.notifications.gateBody')}
      </CenterState>
    );
  }
  return <NotificationsBody />;
}

export default function OpsNotificationsPage() {
  return (
    <RequireAuth>
      {/* useSearchParams (the ?n= a tapped push carries) needs a Suspense boundary in an exported page. */}
      <Suspense fallback={null}>
        <Gate />
      </Suspense>
    </RequireAuth>
  );
}
