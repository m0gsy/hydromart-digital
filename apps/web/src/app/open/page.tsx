'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect } from 'react';

import { Spinner } from '@/components/ui';
import { useAuth } from '@/lib/auth-context';
import { resolveDeepLink } from '@/lib/deep-link';

/**
 * Where a tapped web push lands. The service worker cannot tell which role is signed in, so it cannot choose
 * between "the screen the notification is about" and "your own list, with it opened". This page can: it
 * reads who is signed in and sends them where `pushTarget` says, the same decision a tapped tray
 * notification on the phone takes (native-bridge). `to` is the screen crm-service named, `n` the id of the
 * stored notification.
 *
 * `to` is sanitised by `resolveDeepLink`, which keeps only a path of this app: a link that named another
 * origin would let whatever can send a push decide where the browser goes.
 */
function Open() {
  const router = useRouter();
  const params = useSearchParams();
  const { customer, ready } = useAuth();
  const to = params.get('to');
  const n = params.get('n');

  useEffect(() => {
    if (!ready) return;
    const path = to ? resolveDeepLink(to) : null;
    if (!path) {
      router.replace('/');
      return;
    }
    let alive = true;
    // Loaded here and not with every page: notification-access carries the navigation tables.
    void import('@/lib/notification-access')
      .then(({ pushTarget }) => alive && router.replace(pushTarget(path, customer?.role, n)))
      .catch(() => alive && router.replace(path));
    return () => {
      alive = false;
    };
  }, [ready, to, n, customer?.role, router]);

  return (
    <div className="flex justify-center py-24 text-brand-500">
      <Spinner size={28} />
    </div>
  );
}

export default function OpenPage() {
  return (
    <Suspense fallback={null}>
      <Open />
    </Suspense>
  );
}
