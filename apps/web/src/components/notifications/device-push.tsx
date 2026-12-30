'use client';

import { BellSlash } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';

import { useToast } from '@/components/toast';
import { Button } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { endpoints } from '@/lib/endpoints';
import { useT } from '@/lib/locale-context';
import { isNativeShell } from '@/lib/platform';
import { getPushState, subscribeToPush, type PushState } from '@/lib/push';
import { isStaff } from '@/lib/roles';

const DISMISSED_KEY = 'hm.device-push-banner.dismissed';

/**
 * A strip across a console while THIS BROWSER cannot receive a push.
 *
 * None of the six head-office accounts had a device registered: the phone apps ask once on first
 * open (`requestPushOnce`), and a browser can only ask from a tap, which nothing offered. So every
 * approval and alert filed for them waited in the list until somebody happened to open it. The
 * native shells keep their own once-per-install ask, so this is for the web only; it is dismissed
 * for the visit, not for good, because a device that stays unregistered is a notification nobody gets.
 */
export function DevicePushBanner() {
  const { t } = useT();
  const { customer } = useAuth();
  const { toast } = useToast();
  const [state, setState] = useState<PushState | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const eligible = isStaff(customer?.role) && !isNativeShell();

  useEffect(() => {
    if (!eligible) return;
    try {
      setDismissed(window.sessionStorage.getItem(DISMISSED_KEY) === '1');
    } catch {
      /* no storage: the strip simply comes back on the next load */
    }
    let alive = true;
    void getPushState()
      .then((s) => alive && setState(s))
      .catch(() => alive && setState('unsupported'));
    return () => {
      alive = false;
    };
  }, [eligible]);

  if (!eligible || dismissed || (state !== 'unsubscribed' && state !== 'denied')) return null;
  const denied = state === 'denied';

  async function enable() {
    setBusy(true);
    try {
      const next = await subscribeToPush();
      setState(next);
      if (next === 'unsubscribed' || next === 'unsupported') toast(t('dashA.account.devicePush.failed'), 'error');
    } catch {
      toast(t('dashA.account.devicePush.failed'), 'error');
    } finally {
      setBusy(false);
    }
  }

  function later() {
    setDismissed(true);
    try {
      window.sessionStorage.setItem(DISMISSED_KEY, '1');
    } catch {
      /* see above */
    }
  }

  return (
    <div
      role="status"
      className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-app bg-[color:var(--warning-bg)] px-4 py-3"
    >
      <BellSlash size={20} weight="fill" className="shrink-0 text-[color:var(--warning)]" />
      <div className="min-w-0 flex-1 basis-[calc(100%-4rem)] sm:basis-0">
        <p className="text-sm font-semibold">
          {t(denied ? 'opsFix.notif.deviceDeniedTitle' : 'opsFix.notif.deviceOffTitle')}
        </p>
        <p className="text-xs text-muted">
          {t(denied ? 'opsFix.notif.deviceDeniedBody' : 'opsFix.notif.deviceOffBody')}
        </p>
      </div>
      {!denied && (
        <Button onClick={() => void enable()} loading={busy}>
          {t('opsFix.notif.deviceEnable')}
        </Button>
      )}
      <button type="button" onClick={later} className="text-xs font-semibold text-brand-700 hover:underline">
        {t('opsFix.notif.deviceLater')}
      </button>
    </div>
  );
}

/**
 * "Kirim percobaan": a push to this account's own devices, and what became of it. The only way to
 * know a phone or a browser is reachable before the day an approval needs it.
 */
export function PushTestButton() {
  const { t } = useT();
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);

  async function send() {
    setBusy(true);
    try {
      const r = await api.post<{ devices: number; delivered: number }>(endpoints.push.test, undefined, true);
      if (r.devices === 0) toast(t('opsFix.notif.testNone'), 'error');
      else if (r.delivered === 0) toast(t('opsFix.notif.testNoneArrived', { devices: r.devices }), 'error');
      else toast(t('opsFix.notif.testSent', { delivered: r.delivered, devices: r.devices }), 'success');
    } catch (e) {
      toast(e instanceof ApiError ? e.message : t('opsFix.notif.testFailed'), 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Button variant="secondary" loading={busy} onClick={() => void send()}>
      {t('opsFix.notif.testSend')}
    </Button>
  );
}
