'use client';

import { useState } from 'react';
import { IdentificationBadge } from '@phosphor-icons/react';

import { DevicePushRow } from '@/components/dashboard/ops-push';
import { HqPageHeader } from '@/components/hq/page-header';
import { Card, ErrorState, Skeleton, Toggle } from '@/components/ui';
import { useToast } from '@/components/toast';
import { api, ApiError } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { useAuth } from '@/lib/auth-context';
import { useT } from '@/lib/locale-context';
import { useTheme } from '@/lib/theme-context';
import { useAsync } from '@/lib/use-async';
import type { AdminNotificationPrefs, NotificationChannelPref } from '@/lib/types';
import { roleLabel } from '@/lib/custom-role';
import { can } from '@/lib/roles';

// Design 23a — admin profile & notification prefs. The account block is REAL (the signed-in
// user IS auth.me). Language + theme controls are real. The per-EVENT channel matrix is now
// REAL admin-service track: GET/PUT /notification-prefs (keyed by the current user).
type Channel = 'push' | 'email' | 'wa';

// The closing digest is sent by push alone, and only to these roles (crm-service's
// ClosingNoticeService). A switch for a channel nothing sends on, or for an account nothing is
// sent to, would be saved and then never heard from.
const CLOSING_DIGEST = 'closingDigest';
const CLOSING_DIGEST_ROLES: readonly string[] = ['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'];

export default function HqProfilePage() {
  const { t, locale, setLocale } = useT();
  const { resolved, toggle: toggleTheme } = useTheme();
  const { customer } = useAuth();
  const { toast } = useToast();
  const query = useAsync<AdminNotificationPrefs>(() => api.get(endpoints.admin.notifPrefs, true));
  const [events, setEvents] = useState<NotificationChannelPref[] | null>(null);

  const rows = events ?? query.data?.events ?? [];
  // The digest opens the day's report, which needs `dailyClose`: an account that cannot open it
  // (Finance), or that the digest is never sent to, is not offered the switch. The row stays in
  // what is saved, so hiding it never drops a stored choice.
  const digestOffered =
    CLOSING_DIGEST_ROLES.includes(customer?.role ?? '') && can('dailyClose', customer?.role);
  const shown = rows.filter((e) => e.id !== CLOSING_DIGEST || digestOffered);

  async function setChan(id: string, chan: Channel, v: boolean) {
    const next = rows.map((e) => (e.id === id ? { ...e, [chan]: v } : e));
    setEvents(next);
    try {
      const saved = await api.put<AdminNotificationPrefs>(endpoints.admin.notifPrefs, { events: next }, true);
      setEvents(saved.events);
      toast(t('hq.profile.saved'), 'success');
    } catch (err) {
      setEvents(rows); // roll back
      toast(err instanceof ApiError ? err.message : t('hq.profile.saveError'), 'error');
    }
  }

  const account = customer && [
    { label: t('hq.profile.name'), value: customer.fullName ?? '—' },
    { label: t('hq.profile.phone'), value: customer.phone },
    { label: t('hq.profile.email'), value: customer.email ?? '—' },
    { label: t('hq.profile.role'), value: customer.role ? roleLabel(t, customer.role) : '—' },
  ];

  const channels: Channel[] = ['push', 'email', 'wa'];

  return (
    <div className="flex flex-col gap-6">
      <HqPageHeader icon={IdentificationBadge} title={t('hq.profile.title')} subtitle={t('hq.profile.subtitle')} />

      <Card className="p-5">
        <p className="mb-3 text-sm font-extrabold">{t('hq.profile.account')}</p>
        <div className="grid grid-cols-2 gap-x-7 gap-y-4">
          {account?.map((r) => (
            <div key={r.label} className="min-w-0">
              <div className="text-xs font-bold uppercase tracking-wide text-muted">{r.label}</div>
              <div className="mt-1 truncate text-sm font-bold">{r.value}</div>
            </div>
          ))}
        </div>
      </Card>

      <Card className="p-5">
        <div className="mb-3">
          <p className="text-sm font-extrabold">{t('hq.profile.notifTitle')}</p>
          <p className="text-xs text-muted">{t('hq.profile.notifBody')}</p>
        </div>
        {/* This browser's own registration, and a test: head office had no device registered at all. */}
        <div className="mb-4 rounded-xl border border-app">
          <DevicePushRow />
        </div>
        {query.loading && <Skeleton className="h-40 w-full" />}
        {query.error && <ErrorState message={t('hq.profile.notifError')} onRetry={query.reload} />}
        {query.data && (
          <div className="min-w-0 overflow-x-auto">
            <table className="w-full min-w-[420px] border-collapse text-sm">
              <thead>
                <tr className="border-b border-app text-xs font-medium uppercase tracking-wide text-muted">
                  <th className="py-2 text-left">{t('hq.profile.event')}</th>
                  {channels.map((c) => (
                    <th key={c} className="px-2 py-2 text-center">
                      {t(`hq.profile.chan.${c}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.map((e) => (
                  <tr key={e.id} className="border-b border-app last:border-0">
                    <td className="py-2.5 pr-3">{t(`hq.profile.events.${e.id}`)}</td>
                    {channels.map((c) => (
                      <td key={c} className="px-2 py-2.5">
                        <div className="flex justify-center">
                          {e.id === CLOSING_DIGEST && c !== 'push' ? (
                            <span className="text-muted" aria-hidden="true">
                              —
                            </span>
                          ) : (
                            <Toggle
                              on={e[c]}
                              onChange={(v) => setChan(e.id, c, v)}
                              label={`${t(`hq.profile.events.${e.id}`)} · ${t(`hq.profile.chan.${c}`)}`}
                            />
                          )}
                        </div>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card className="flex flex-col gap-3 p-5">
        <p className="text-sm font-extrabold">{t('hq.profile.language')}</p>
        <p className="text-xs text-muted">{t('hq.profile.languageBody')}</p>
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex gap-1 rounded-full border border-app bg-[color:var(--surface-muted)] p-[3px]">
            {(['id', 'en'] as const).map((lng) => (
              <button
                key={lng}
                type="button"
                onClick={() => setLocale(lng)}
                aria-pressed={locale === lng}
                className={`tap-44 min-h-11 rounded-full px-3.5 py-[5px] text-xs font-extrabold uppercase transition-colors ${
                  locale === lng ? 'bg-brand-600 text-on-brand' : 'text-muted'
                }`}
              >
                {lng}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={toggleTheme}
            className="tap-44 rounded-full border border-app px-3.5 py-[6px] text-xs font-extrabold transition-colors hover:bg-[color:var(--surface-soft)]"
          >
            {resolved === 'dark' ? t('hq.common.theme.light') : t('hq.common.theme.dark')}
          </button>
        </div>
      </Card>
    </div>
  );
}
