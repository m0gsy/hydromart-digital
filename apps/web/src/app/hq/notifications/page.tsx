'use client';

import Link from 'next/link';
import { Suspense } from 'react';
import { Bell, Warning } from '@phosphor-icons/react';

import { HqPageHeader } from '@/components/hq/page-header';
import {
  LoadMoreFooter,
  NotificationDetail,
  OpenedNotificationNotice,
  useOpenedNotification,
} from '@/components/notifications/notification-detail';
import { Badge, Button, Card, ErrorState, Skeleton } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { endpoints } from '@/lib/endpoints';
import { formatDateTime } from '@/lib/format';
import { useT } from '@/lib/locale-context';
import { feedHref } from '@/lib/notification-access';
import { HQ_FILTERS, useOpsNotifications } from '@/lib/ops-notifications';
import type { OpsNotification } from '@/lib/types';

// Design 16e — ops notification stream.
//
// "Mark read" used to be a local Set and a toast: the receipt never left the browser, so
// the same alert came back unread on the next visit and on every other device. The read
// state is server-owned (`notifications/ops/:id/read`), and this screen now uses the same
// hook `dashboard/notifications` does rather than a second, weaker copy of the idea.
function HqNotificationsBody() {
  const { t } = useT();
  const { customer } = useAuth();
  // Opens on "Utama": the newest fifty here used to be forty-nine weekly reports and one settlement.
  const {
    feed,
    all: items,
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
  } = useOpsNotifications('main');
  const detail = useOpenedNotification<OpsNotification>(items, (id) =>
    api.get(endpoints.notifications.opsOne(id), true),
  );

  return (
    <div className="flex flex-col gap-6">
      <HqPageHeader
        icon={Bell}
        title={t('hq.notifications.title')}
        subtitle={t('hq.notifications.subtitle')}
        action={
          <>
            {/* As the depot and manager feeds: nothing to mark, no button. */}
            {unreadCount > 0 && (
              <Button variant="secondary" onClick={markAllRead}>
                {t('hq.notifications.markAll')}
              </Button>
            )}
          </>
        }
      />

      {/* Flow 6a (plan PR-6): the same kinds the depot feed filters by. */}
      <div className="flex flex-wrap gap-2">
        {HQ_FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            aria-pressed={filter === f.key}
            onClick={() => setFilter(f.key)}
            className={`tap-44 inline-flex min-h-11 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${
              filter === f.key
                ? 'bg-brand-800 text-on-brand'
                : 'border border-app text-[color:var(--text-muted)] hover:bg-brand-50'
            }`}
          >
            {t(f.labelKey)}
            {f.key === 'unread' && unreadCount > 0 && <span className="tabular-nums">· {unreadCount}</span>}
          </button>
        ))}
      </div>

      <OpenedNotificationNotice error={detail.error} loading={detail.loading} onRetry={detail.retry} />

      {feed.loading ? (
        <Skeleton className="h-64 w-full" />
      ) : feed.error ? (
        <ErrorState message={feed.error} onRetry={feed.reload} />
      ) : visible.length === 0 && filter === 'all' ? (
        <p className="py-4 text-center text-sm text-muted">{t('hq.notifications.empty')}</p>
      ) : visible.length === 0 ? (
        <p className="py-4 text-center text-sm text-muted">
          {filter === 'unread' ? t('opsFix.notif.noUnread') : t('hq.notifications.emptyFilter')}
        </p>
      ) : (
        <div className="flex flex-col gap-2.5">
          {visible.map((n) => {
            const read = isRead(n);
            // Flow 6a: the screen the alert is about. HQ is web-only, so a phone-console
            // destination opens on its desktop twin; a screen this role is refused stays text.
            const href = feedHref(n.destination, customer?.role, true);
            const title = t(`notifications.events.${n.event}`);
            // The whole row is the tap: the screen the alert is about, or, when this reader may not open it,
            // the alert itself in full. A row nobody can open to anything is a dead end.
            const body = (
              <>
                <div className="flex items-center gap-2">
                  <p className="text-sm font-semibold text-brand-700">{title}</p>
                  {n.status === 'FAILED' && <Badge tone="danger">{t('hq.notifications.failed')}</Badge>}
                </div>
                <p className="mt-0.5 text-sm text-muted">{n.message}</p>
                <p className="mt-1 text-xs text-muted">{formatDateTime(n.createdAt)}</p>
              </>
            );
            return (
              <Card key={n.id} className={`flex items-start gap-3 p-3.5 ${read ? 'opacity-60' : ''}`}>
                <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[color:var(--warning-bg)]">
                  <Warning size={16} weight="fill" className="text-[color:var(--warning)]" />
                </span>
                {href ? (
                  <Link href={href} onClick={() => markRead(n)} className="min-w-0 flex-1 text-left">
                    {body}
                  </Link>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      markRead(n);
                      detail.open(n);
                    }}
                    className="min-w-0 flex-1 text-left"
                  >
                    {body}
                  </button>
                )}
                {!read && (
                  <button
                    type="button"
                    onClick={() => markRead(n)}
                    className="shrink-0 text-xs font-semibold text-brand-700 hover:underline"
                  >
                    {t('hq.notifications.markRead')}
                  </button>
                )}
              </Card>
            );
          })}
        </div>
      )}
      <LoadMoreFooter hasMore={hasMore} loading={loadingMore} error={moreError} onMore={() => void loadMore()} />
      <NotificationDetail notification={detail.opened} role={customer?.role} desk onClose={detail.close} />
    </div>
  );
}

export default function HqNotificationsPage() {
  // useSearchParams (the ?n= a tapped push carries) needs a Suspense boundary in an exported page.
  return (
    <Suspense fallback={null}>
      <HqNotificationsBody />
    </Suspense>
  );
}
