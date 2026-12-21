'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';

import { DetailRow } from '@/components/detail-sheet';
import { Sheet } from '@/components/overlay';
import { Button, ErrorState, LinkButton, Skeleton } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { isServedHere } from '@/lib/deep-link';
import { formatDateTime } from '@/lib/format';
import { useT } from '@/lib/locale-context';
import { feedHref } from '@/lib/notification-access';
import { OPS_EVENT_GROUP, OPS_FILTERS } from '@/lib/ops-notifications';
import type { OpsNotification } from '@/lib/types';

/** What the sheet reads of a notification: the staff feed's rows and a customer's inbox rows both fit it. */
export interface NotificationLike {
  event: string;
  message: string;
  createdAt: string;
  destination?: string | null;
  /** Head office only; absent for everyone else. */
  delivery?: OpsNotification['delivery'];
}

/**
 * The notification a tap opens when its row has no screen of its own for this reader (or the
 * row never had one): the full text, what kind it is, when it came, and for head office how far
 * the push got. Every notification can be opened to here, so none is a dead end.
 *
 * A destination exists in the row's data even when this reader may not open it. The button to
 * it is drawn only when they may (`feedHref`); a head-office screen that the phone app does
 * not carry says so, in words, instead of offering a link that lands on nothing.
 */
export function NotificationDetail({
  notification,
  role,
  desk = false,
  onClose,
}: {
  notification: NotificationLike | null;
  role: string | null | undefined;
  /** The desktop console's list: a phone-console destination opens on its desktop twin. */
  desk?: boolean;
  onClose: () => void;
}) {
  const { t } = useT();
  const n = notification;
  const title = n ? t(`notifications.events.${n.event}`) : '';
  const href = n ? feedHref(n.destination, role, desk) : null;
  const group = n ? OPS_EVENT_GROUP[n.event] : undefined;
  const kindKey = OPS_FILTERS.find((f) => f.key === group)?.labelKey;
  // A head-office screen this build does not carry: the row names it, and the reader is told why it is not offered.
  const desktopOnly = Boolean(
    n && !href && n.destination?.startsWith('/hq') && !isServedHere(n.destination.split('?')[0]!),
  );
  return (
    <Sheet open={n !== null} onClose={onClose} title={title || t('opsFix.notif.title')}>
      {n && (
        <div className="flex flex-col gap-3">
          <p className="whitespace-pre-line text-sm leading-relaxed">{n.message}</p>
          <div className="divide-y divide-[color:var(--border)] rounded-xl border border-app px-3">
            {kindKey && <DetailRow label={t('opsFix.notif.detailKind')}>{t(kindKey)}</DetailRow>}
            <DetailRow label={t('opsFix.notif.detailTime')}>{formatDateTime(n.createdAt)}</DetailRow>
            {n.delivery !== undefined && (
              <DetailRow label={t('opsFix.notif.deliveryTitle')}>
                {n.delivery === null
                  ? t('opsFix.notif.deliveryUnknown')
                  : n.delivery.devices === 0
                    ? t('opsFix.notif.deliveryNone')
                    : t('opsFix.notif.deliveryCount', {
                        delivered: n.delivery.delivered,
                        devices: n.delivery.devices,
                      })}
              </DetailRow>
            )}
          </div>
          {href && (
            <LinkButton href={href} className="w-full" variant="primary">
              {t('opsFix.notif.openScreen')}
            </LinkButton>
          )}
          {desktopOnly && <p className="text-sm text-muted">{t('opsFix.notif.desktopOnly')}</p>}
        </div>
      )}
    </Sheet>
  );
}

/**
 * Opening a notification from outside the list: a tapped push whose screen this reader may not open lands on
 * the list with `?n=<id>`. The row is in the list when it is among those loaded; otherwise it is read by id
 * (it may be older than the page, or the list may be filtered). Closing drops the parameter, so a reload or the
 * Back button does not reopen it.
 *
 * `read` fetches one row (the staff feed's, or the customer's own); `items` is what the list already holds.
 */
export function useOpenedNotification<T extends { id: string }>(
  items: readonly T[],
  read: (id: string) => Promise<T>,
): {
  opened: T | null;
  open: (n: T) => void;
  close: () => void;
  retry: () => void;
  error: string | null;
  loading: boolean;
} {
  const params = useSearchParams();
  const wanted = params.get('n');
  const [opened, setOpened] = useState<T | null>(null);
  const [fetched, setFetched] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    setFetched(null);
    setError(null);
    if (!wanted) return;
    if (items.some((i) => i.id === wanted)) return;
    let alive = true;
    setLoading(true);
    read(wanted)
      .then((row) => alive && setFetched(row))
      .catch((e) => alive && setError(e instanceof ApiError && e.status === 404 ? 'notFound' : 'failed'))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the id (and a retry) decides whether to fetch
  }, [wanted, nonce]);

  const fromUrl = wanted ? (items.find((i) => i.id === wanted) ?? fetched) : null;
  const close = () => {
    setOpened(null);
    setFetched(null);
    setError(null);
    if (wanted && typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.delete('n');
      window.history.replaceState(null, '', url.pathname + url.search + url.hash);
    }
  };
  return { opened: opened ?? fromUrl, open: setOpened, close, retry: () => setNonce((n) => n + 1), error, loading };
}

/** What an unreadable `?n=` says, where the list would otherwise show nothing. */
export function OpenedNotificationNotice({
  error,
  loading,
  onRetry,
}: {
  error: string | null;
  loading: boolean;
  onRetry: () => void;
}) {
  const { t } = useT();
  if (loading) return <Skeleton className="h-12 w-full" />;
  if (!error) return null;
  return error === 'notFound' ? (
    <p role="status" className="rounded-xl border border-app p-3 text-sm text-muted">
      {t('opsFix.notif.notFound')}
    </p>
  ) : (
    <ErrorState message={t('common.somethingWrong')} onRetry={onRetry} />
  );
}

/** The footer of a list that may have more behind it. */
export function LoadMoreFooter({
  hasMore,
  loading,
  error,
  onMore,
}: {
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  onMore: () => void;
}) {
  const { t } = useT();
  if (!hasMore && !error) return null;
  return (
    <div className="flex flex-col items-center gap-2 py-1">
      {error && (
        <span role="alert" className="text-xs font-medium text-[color:var(--danger)]">
          {error}
        </span>
      )}
      {hasMore && (
        <Button variant="secondary" onClick={onMore} loading={loading}>
          {t('common.loadMore')}
        </Button>
      )}
    </div>
  );
}

/** A plain link to a screen, for rows that carry one: kept here so the three lists agree on its look. */
export function RowLink({ href, children, onClick }: { href: string; children: React.ReactNode; onClick: () => void }) {
  return (
    <Link href={href} onClick={onClick} className="min-w-0 flex-1 text-left">
      {children}
    </Link>
  );
}
