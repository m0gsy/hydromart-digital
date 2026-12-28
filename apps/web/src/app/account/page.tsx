'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  ArrowsClockwise,
  Bank,
  Bell,
  ChartLineUp,
  ClipboardText,
  CreditCard,
  DeviceMobile,
  FileText,
  Gift,
  Megaphone,
  Hash,
  Headset,
  Heart,
  MapPin,
  Medal,
  Money,
  Moon,
  PencilSimple,
  Plus,
  QrCode,
  Receipt,
  ShieldCheck,
  SignOut,
  SlidersHorizontal,
  Storefront,
  Tag,
  Translate,
  TrashSimple,
} from '@phosphor-icons/react';

import { Sheet, ConfirmDialog } from '@/components/overlay';
import { GallonDepositCard } from '@/components/gallon-deposit-card';
import { WaOptInCard } from '@/components/wa-opt-in-card';
import {
  Button,
  Chip,
  ErrorState,
  Field,
  Input,
  CenterState,
  LinkButton,
  ListRow,
  Segmented,
  Skeleton,
  Toggle,
} from '@/components/ui';
import { useToast } from '@/components/toast';
import { api, ApiError } from '@/lib/api';
import { downloadBlob } from '@/lib/csv';
import { endpoints } from '@/lib/endpoints';
import { useAuth } from '@/lib/auth-context';
import { tierLabel } from '@/lib/code-labels';
import { useLocation } from '@/lib/location-context';
import { useT } from '@/lib/locale-context';
import { useTheme } from '@/lib/theme-context';
import { canViewDashboard, consoleHome, isStaff } from '@/lib/roles';
import { getPushState, subscribeToPush, unsubscribeFromPush } from '@/lib/push';
import type { PushState } from '@/lib/push';
import { useAsync } from '@/lib/use-async';
import { useQueryState } from '@/lib/use-query-param';
import { useFeatureFlag } from '@/lib/feature-flags';
import { pdpDeadline, pdpOverdue } from '@/lib/pdp-sla';
import { formatDateTime } from '@/lib/format';
import { currentSessionFamily } from '@/lib/session-device';
import type {
  Customer,
  ConsentPending,
  ConsentPurpose,
  ConsentState,
  DeviceSession,
  ConsentHistoryEntry,
  DataSubjectRequest,
  DataSubjectRequestType,
  LoyaltyAccount,
  NotificationPreferences,
  SavedPaymentMethod,
  SavedPaymentType,
} from '@/lib/types';

// Hardcoding this meant the number on the screen was whoever last remembered to bump
// it, and support has no way to tell which build a user is actually on. Baked at build
// time from the release tag (see apps/web/Dockerfile); `dev` on a local run.
const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION || 'dev';

/** A group of rows reads as one card; the divider is what separates the rows inside it. */
const GROUP =
  'surface divide-y divide-[color:var(--border-soft)] rounded-2xl border border-app px-4';

const ROW_ICON = 'text-brand-600';

const PAY_ICON: Record<SavedPaymentType, typeof Money> = {
  CASH: Money,
  TRANSFER: Bank,
  QRIS: QrCode,
  EWALLET: DeviceMobile,
  VA: Hash,
};

/* ---------- Payment methods (sheet body) ---------- */
const PAY_TYPES: SavedPaymentType[] = ['CASH', 'TRANSFER', 'QRIS', 'EWALLET', 'VA'];

function PaymentsBody() {
  const { t } = useT();
  const { toast } = useToast();
  const { data, error, loading, reload } = useAsync<SavedPaymentMethod[]>(() =>
    api.get(endpoints.paymentMethods.list, true),
  );
  const [adding, setAdding] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<SavedPaymentMethod | null>(null);
  const [busy, setBusy] = useState(false);

  // add-form state
  const [type, setType] = useState<SavedPaymentType>('EWALLET');
  const [label, setLabel] = useState('');
  const [masked, setMasked] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setFormError(null);
    try {
      await api.post(
        endpoints.paymentMethods.create,
        { type, label: label.trim(), maskedIdentifier: masked.trim() || undefined },
        true,
      );
      setAdding(false);
      setLabel('');
      setMasked('');
      reload();
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : t('account.payments.addError'));
    } finally {
      setBusy(false);
    }
  }

  /*
   * CA-3-31. Neither of these had a catch. "Jadikan utama" awaited a POST with nothing
   * around it, so a rejected promise became an unhandled rejection and the row simply did
   * not move — the customer taps again, and again, and the card that gets charged is still
   * the old one. Remove had a `finally` but no `catch`: the sheet closed and the method
   * stayed, which reads as "deleted" until the next visit.
   */
  async function setDefault(id: string) {
    try {
      await api.post(endpoints.paymentMethods.default(id), {}, true);
      reload();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('account.payments.defaultError'), 'error');
    }
  }

  async function remove() {
    if (!removeTarget) return;
    setBusy(true);
    try {
      await api.del(endpoints.paymentMethods.detail(removeTarget.id), true);
      setRemoveTarget(null);
      reload();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('account.payments.removeError'), 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {loading ? (
        <Skeleton className="h-16 w-full rounded-xl" />
      ) : error ? (
        <ErrorState message={error} onRetry={reload} />
      ) : !data || data.length === 0 ? (
        <p className="text-sm text-muted">{t('account.payments.empty')}</p>
      ) : (
        <div className="flex flex-col gap-2.5">
          {data.map((m) => {
            const Icon = PAY_ICON[m.type];
            return (
              <div
                key={m.id}
                className="flex items-center gap-3 rounded-[14px] border border-app px-[15px] py-[13px]"
              >
                <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg bg-brand-50">
                  <Icon size={18} weight="fill" className={ROW_ICON} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-extrabold">{m.label}</div>
                  {m.maskedIdentifier && (
                    <div className="mt-0.5 truncate text-[11.5px] text-muted">
                      {m.maskedIdentifier}
                    </div>
                  )}
                </div>
                {m.isDefault ? (
                  <Chip tone="tint">{t('account.payments.default')}</Chip>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => setDefault(m.id)}
                      className="text-xs font-extrabold text-brand-700 hover:underline"
                    >
                      {t('account.payments.makeDefault')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setRemoveTarget(m)}
                      className="text-xs font-bold text-muted hover:text-[color:var(--danger)]"
                    >
                      {t('account.payments.delete')}
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* The add form expands in place. It used to be a sheet of its own, and a sheet inside
          a sheet gives the hardware back button two things to close at once. */}
      {adding ? (
        <form onSubmit={add} className="flex flex-col gap-4 rounded-2xl border border-app p-4">
          <Field label={t('account.payments.type')}>
            <div className="flex flex-wrap gap-2">
              {PAY_TYPES.map((ty) => {
                const Icon = PAY_ICON[ty];
                const active = ty === type;
                return (
                  <button
                    key={ty}
                    type="button"
                    onClick={() => setType(ty)}
                    aria-pressed={active}
                    className={`flex items-center gap-1.5 rounded-full border-2 px-3 py-1.5 text-xs font-extrabold transition-colors ${active ? 'border-brand-600 bg-brand-50 text-brand-800' : 'border-app text-muted'}`}
                  >
                    <Icon size={14} weight="fill" />
                    {ty}
                  </button>
                );
              })}
            </div>
          </Field>
          <Field
            label={t('account.payments.label')}
            hint={t('account.payments.labelHint')}
            htmlFor="pm-label"
          >
            <Input
              id="pm-label"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              required
            />
          </Field>
          <Field
            label={t('account.payments.masked')}
            hint={t('account.payments.maskedHint')}
            htmlFor="pm-masked"
            error={formError ?? undefined}
          >
            <Input id="pm-masked" value={masked} onChange={(e) => setMasked(e.target.value)} />
          </Field>
          <Button type="submit" loading={busy} disabled={!label.trim()}>
            {t('account.payments.save')}
          </Button>
        </form>
      ) : (
        <Button variant="secondary" onClick={() => setAdding(true)}>
          <Plus size={14} weight="bold" />
          {t('account.payments.add')}
        </Button>
      )}

      <ConfirmDialog
        open={removeTarget !== null}
        title={t('account.payments.delete')}
        message={removeTarget?.label ?? ''}
        confirmLabel={t('account.payments.delete')}
        loading={busy}
        onConfirm={remove}
        onClose={() => setRemoveTarget(null)}
      />
    </div>
  );
}

/* ---------- Personal data (sheet body) ---------- */
/**
 * UU PDP (item 13, F-019): ask for a copy, ask us to do no more with it than serve you, ask to be
 * deleted. None runs on the click — head office decides, so this is a request form
 * plus the state of what was asked, not a self-service delete button.
 */
function PrivacyDataBody() {
  const { t } = useT();
  const { toast } = useToast();
  const { data, error, loading, reload } = useAsync<DataSubjectRequest[]>(() =>
    api.get(endpoints.pdp.mine, true),
  );
  const [pending, setPending] = useState<DataSubjectRequestType | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmRestrict, setConfirmRestrict] = useState(false);
  const restriction = useAsync<{ since: string | null }>(() =>
    api.get(endpoints.pdp.myRestriction, true),
  );
  const [ending, setEnding] = useState(false);

  async function endRestriction() {
    setEnding(true);
    try {
      await api.del(endpoints.pdp.myRestriction, true);
      toast(t('account.privacyData.restrictionEnded'), 'success');
      restriction.reload();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('account.privacyData.submitError'), 'error');
    } finally {
      setEnding(false);
    }
  }

  async function submit(type: DataSubjectRequestType) {
    setPending(type);
    try {
      await api.post(endpoints.pdp.request, { type }, true);
      toast(t('account.privacyData.submitted'), 'success');
      reload();
    } catch (err) {
      // A duplicate open request comes back with its own message; show it verbatim.
      toast(err instanceof ApiError ? err.message : t('account.privacyData.submitError'), 'error');
    } finally {
      setPending(null);
      setConfirmDelete(false);
      setConfirmRestrict(false);
    }
  }

  async function download() {
    try {
      const payload = await api.get<unknown>(endpoints.pdp.myExport, true);
      downloadBlob(
        'hydromart-data.json',
        new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
      );
    } catch {
      toast(t('account.privacyData.downloadError'), 'error');
    }
  }

  /*
   * CA-3-54: the Download button appears only while an approval is still good.
   *
   * The server refuses outside that window either way — this screen was never the gate,
   * and treating it as one is what let a cookie and curl walk around the queue. What it
   * does do is stop offering a button whose only outcome is a 403, seven days after head
   * office decided (owner decision 2026-09-04).
   */
  const EXPORT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
  const completedExport = (data ?? []).some(
    (r) =>
      r.type === 'EXPORT' &&
      r.status === 'COMPLETED' &&
      !!r.processedAt &&
      Date.now() - new Date(r.processedAt).getTime() <= EXPORT_WINDOW_MS,
  );

  return (
    <div>
      <p className="mb-3 text-sm text-muted">{t('account.privacyData.body')}</p>

      {/* F-019: asked for once and decided by head office; ended here, by them alone. */}
      {restriction.data?.since && (
        <div className="mb-3 rounded-xl border border-app bg-[color:var(--surface-soft)] p-3">
          <p className="text-[13px]">
            {t('account.privacyData.restricted', { date: formatDateTime(restriction.data.since) })}
          </p>
          <Button className="mt-2" variant="secondary" loading={ending} onClick={endRestriction}>
            {t('account.privacyData.endRestriction')}
          </Button>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" loading={pending === 'EXPORT'} onClick={() => submit('EXPORT')}>
          {t('account.privacyData.requestExport')}
        </Button>
        {!restriction.data?.since && (
          <Button variant="secondary" onClick={() => setConfirmRestrict(true)}>
            {t('account.privacyData.requestRestrict')}
          </Button>
        )}
        <Button variant="secondary" onClick={() => setConfirmDelete(true)}>
          {t('account.privacyData.requestDelete')}
        </Button>
        {completedExport && (
          <Button variant="secondary" onClick={download}>
            {t('account.privacyData.download')}
          </Button>
        )}
      </div>

      {loading ? (
        <Skeleton className="mt-3 h-16 w-full rounded-xl" />
      ) : error ? (
        <div className="mt-3">
          <ErrorState message={error} onRetry={reload} />
        </div>
      ) : (data ?? []).length === 0 ? (
        <p className="mt-3 text-sm text-muted">{t('account.privacyData.empty')}</p>
      ) : (
        <ul className="mt-3 divide-y divide-[color:var(--border-soft)]">
          {(data ?? []).map((row) => (
            <li
              key={row.id}
              className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm"
            >
              <span>
                <span className="block font-semibold">
                  {t(`account.privacyData.type.${row.type}`)}
                </span>
                <span className="block text-xs text-muted">{formatDateTime(row.requestedAt)}</span>
                {/*
                  K1.6. The copy above now promises 3x24 hours, and a promise printed on one
                  screen and measured on none is the shape this codebase keeps finding. The
                  date the customer is owed an answer by is on their own row.
                */}
                {row.status === 'PENDING' && (
                  <span
                    className={`block text-xs ${
                      pdpOverdue(row.requestedAt, row.status)
                        ? 'font-semibold text-[color:var(--danger)]'
                        : 'text-muted'
                    }`}
                  >
                    {pdpOverdue(row.requestedAt, row.status)
                      ? t('account.privacyData.overdue')
                      : t('account.privacyData.deadline', {
                          date: formatDateTime(pdpDeadline(row.requestedAt).toISOString()),
                        })}
                  </span>
                )}
                {row.status === 'REJECTED' && row.reason && (
                  <span className="block text-xs text-[color:var(--danger)]">{row.reason}</span>
                )}
              </span>
              <Chip tone="outline">{t(`account.privacyData.status.${row.status}`)}</Chip>
            </li>
          ))}
        </ul>
      )}

      <ConfirmDialog
        open={confirmDelete}
        title={t('account.privacyData.requestDelete')}
        message={t('account.privacyData.deleteConfirm')}
        confirmLabel={t('account.privacyData.requestDelete')}
        loading={pending === 'DELETE'}
        onConfirm={() => submit('DELETE')}
        onClose={() => setConfirmDelete(false)}
      />
      <ConfirmDialog
        open={confirmRestrict}
        title={t('account.privacyData.requestRestrict')}
        message={t('account.privacyData.restrictConfirm')}
        confirmLabel={t('account.privacyData.requestRestrict')}
        tone="primary"
        loading={pending === 'RESTRICT'}
        onConfirm={() => submit('RESTRICT')}
        onClose={() => setConfirmRestrict(false)}
      />
    </div>
  );
}

/* ---------- Consents (sheet body) ---------- */
/**
 * UU PDP tahap 2 — the consent ledger. Mandatory purposes are shown but not switchable:
 * hiding them would leave the customer unable to see what they are held to, and offering
 * a switch the server refuses would be a lie in the UI.
 */
function ConsentBody() {
  const { t } = useT();
  const { toast } = useToast();
  const { data, error, loading, reload } = useAsync<ConsentState[]>(() =>
    api.get(endpoints.pdp.consents, true),
  );
  const [pending, setPending] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const history = useAsync<ConsentHistoryEntry[]>(() =>
    api.get(endpoints.pdp.consentHistory, true),
  );
  /*
   * W10. The Terms/Privacy wording moves; an acceptance recorded under the old text stays
   * on file and stays valid, so nobody is locked out — but until this call there was no
   * way for the person to LEARN that the text had changed, on the one screen where their
   * consent is the subject.
   *
   * It is deliberately part of this sheet and not a startup interstitial. See the notice
   * below for why that is a requirement and not a layout preference.
   */
  const acceptance = useAsync<ConsentPending>(() => api.get(endpoints.pdp.consentPending, true));
  const [accepting, setAccepting] = useState(false);

  async function toggle(row: ConsentState, granted: boolean) {
    setPending(row.purpose);
    try {
      await api.put(endpoints.pdp.consents, { purpose: row.purpose, granted }, true);
      toast(t('account.consents.saved'), 'success');
      reload();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('account.consents.saveError'), 'error');
    } finally {
      setPending(null);
    }
  }

  /*
   * Re-confirming is the SAME PUT the toggles use, once per owed purpose — no second write
   * path, so the ledger keeps one shape and the old row survives as evidence of what was
   * agreed and when. Sequential rather than parallel: there are at most two mandatory
   * purposes, and a failure that names one row beats a Promise.all that names none.
   */
  async function acceptPending(purposes: ConsentPurpose[]) {
    setAccepting(true);
    try {
      for (const purpose of purposes) {
        await api.put(endpoints.pdp.consents, { purpose, granted: true }, true);
      }
      toast(t('account.consents.saved'), 'success');
      reload();
      acceptance.reload();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('account.consents.saveError'), 'error');
    } finally {
      setAccepting(false);
    }
  }

  return (
    <div>
      <p className="mb-1 text-sm text-muted">{t('account.consents.body')}</p>

      {/*
        The notice, and the shape it is NOT.

        `enforcement: 'UNENFORCED'` is the server stating that it does nothing about this
        answer: an account that ignores it keeps working, keeps its orders, and keeps the
        lawful basis those orders already had. A modal with no close button, or a sheet that
        will not open until this is answered, would enforce in the UI what the server
        deliberately does not — and would be a harder wall than any rule that actually
        exists. So this is an inline panel inside a sheet the customer opened themselves,
        with the toggles below it still usable.

        Silent is the other failure. This repo's rule is "UNENFORCED not silent": the gap
        gets said out loud on the screen, in `unenforced` below, rather than left to be
        inferred from the absence of a blocker.
      */}
      {acceptance.data?.mustAccept && (
        <div className="mb-3 rounded-xl border border-app bg-[color:var(--surface-soft)] p-3">
          <p className="text-[13px] font-bold">{t('account.consentPending.title')}</p>
          <p className="mt-0.5 text-[12.5px] text-muted">
            {t('account.consentPending.body', { v: acceptance.data.documentVersion })}
          </p>
          <p className="mt-1 text-[12px] text-muted">{t('account.consentPending.unenforced')}</p>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <Button
              loading={accepting}
              onClick={() => acceptPending(acceptance.data?.purposes ?? [])}
            >
              {t('account.consentPending.accept')}
            </Button>
            {/* Labelled with the purpose names the list below already uses: these two
                documents ARE the two mandatory purposes. `terms.title` looks like the
                obvious key and is not in the merged dictionary — id/terms.ts is imported
                directly by the pages that render it, so it would have printed the key. */}
            <Link
              href="/syarat-ketentuan"
              className="text-[12.5px] font-bold text-brand-700 underline underline-offset-2"
            >
              {t('account.consents.purpose.TERMS')}
            </Link>
            <Link
              href="/kebijakan-privasi"
              className="text-[12.5px] font-bold text-brand-700 underline underline-offset-2"
            >
              {t('account.consents.purpose.PRIVACY')}
            </Link>
          </div>
        </div>
      )}
      {loading ? (
        <Skeleton className="h-24 w-full rounded-xl" />
      ) : error ? (
        <ErrorState message={error} onRetry={reload} />
      ) : (
        <div className="divide-y divide-[color:var(--border-soft)]">
          {(data ?? []).map((row) => (
            <ListRow
              key={row.purpose}
              title={t(`account.consents.purpose.${row.purpose}`)}
              subtitle={
                row.decidedAt
                  ? t('account.consents.since', {
                      date: formatDateTime(row.decidedAt).split(',')[0] ?? '',
                    })
                  : t('account.consents.never')
              }
              trailing={
                row.withdrawable ? (
                  <Toggle
                    on={row.granted}
                    disabled={pending === row.purpose}
                    onChange={(v) => toggle(row, v)}
                    label={t(`account.consents.purpose.${row.purpose}`)}
                  />
                ) : (
                  <Chip tone="tint">{t('account.consents.mandatory')}</Chip>
                )
              }
            />
          ))}
        </div>
      )}

      {/*
        The history, and the reason it belongs on the same sheet rather than its own screen.
        UU PDP is about being able to answer "what did I agree to, and when" — the toggles
        above answer only "what is true now". `GET /account/consents/history` was built for
        exactly that and reachable from nowhere, so the evidence existed and the person it
        was about could not see it.

        Collapsed by default: the current state is what somebody opens this sheet for.
      */}
      <button
        type="button"
        onClick={() => setShowHistory((v) => !v)}
        className="mt-4 text-[12.5px] font-bold text-brand-700 underline underline-offset-2"
      >
        {t(showHistory ? 'account.consentHistory.hide' : 'account.consentHistory.show')}
      </button>

      {showHistory && (
        <div className="mt-2">
          <h3 className="text-sm font-bold">{t('account.consentHistory.title')}</h3>
          {history.loading ? (
            <Skeleton className="mt-2 h-20 w-full rounded-xl" />
          ) : history.error ? (
            <ErrorState
              message={history.error ?? t('account.consentHistory.loadError')}
              onRetry={history.reload}
            />
          ) : (history.data ?? []).length === 0 ? (
            <p className="mt-2 text-sm text-muted">{t('account.consentHistory.empty')}</p>
          ) : (
            <ul className="mt-2 flex flex-col gap-2">
              {(history.data ?? []).map((row) => (
                <li key={row.id} className="rounded-xl border border-app px-3 py-2 text-[13px]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold">
                      {t(`account.consents.purpose.${row.purpose}`)}
                    </span>
                    <Chip tone={row.granted ? 'success' : 'outline'}>
                      {t(
                        row.granted
                          ? 'account.consentHistory.granted'
                          : 'account.consentHistory.withdrawn',
                      )}
                    </Chip>
                  </div>
                  <div className="mt-0.5 text-[12px] text-muted">
                    {formatDateTime(row.recordedAt)} ·{' '}
                    {t('account.consentHistory.version', { v: row.documentVersion })} ·{' '}
                    {t('account.consentHistory.via', { source: row.source })}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/* ---------- Preferences (sheet body): notifications + language + theme ---------- */
function PrefsBody() {
  const { t, locale, setLocale } = useT();
  const { theme, setTheme } = useTheme();
  const { toast } = useToast();
  const { data, error, loading, reload } = useAsync<NotificationPreferences>(() =>
    api.get(endpoints.preferences.notifications, true),
  );
  const [local, setLocal] = useState<NotificationPreferences | null>(null);
  const prefs = local ?? data;

  /*
   * F6. This switch wrote a preference row and did NOTHING else — it never asked the OS for
   * permission and never registered the device. The only place the app ever asks is
   * `requestPushOnce`, after a first order. So a customer who had not ordered yet could
   * turn this on, watch it stay on, and never receive a single notification for as long as
   * they kept the app.
   *
   * The switch is the device's real state now. The stored preference still matters — crm
   * reads it before every push — but it is the second half, not the whole thing, and when
   * the two disagree the device is the one telling the truth.
   */
  const [pushState, setPushState] = useState<PushState | null>(null);
  useEffect(() => {
    let alive = true;
    void getPushState().then((s) => alive && setPushState(s));
    return () => {
      alive = false;
    };
  }, []);
  const pushOn = pushState === 'subscribed';
  const pushImpossible = pushState === 'unsupported';

  async function togglePush(value: boolean) {
    if (!prefs) return;
    const before = pushState;
    setPushState(value ? 'subscribed' : 'unsubscribed'); // optimistic
    try {
      const next = value ? await subscribeToPush() : await unsubscribeFromPush();
      setPushState(next);
      if (value && next !== 'subscribed') {
        // Granted-and-registered is the only "on" there is. Anything else must not read as
        // on, and must say which wall was hit — the OS dialog is not coming back by itself.
        toast(
          t(next === 'denied' ? 'account.prefs.push.denied' : 'account.prefs.push.failed'),
          'error',
        );
        return;
      }
      // The preference row follows the device, so crm's own check agrees with what the
      // customer just did. A failure here costs the preference, never the subscription.
      setLocal({ ...prefs, push: value });
      await api.patch(endpoints.preferences.notifications, { push: value }, true);
    } catch {
      setPushState(before);
      setLocal(prefs);
      toast(t('account.prefs.saveError'), 'error');
    }
  }

  /**
   * F1b: the marketing opt-out.
   *
   * Promotional broadcasts go to existing customers who were never offered the checkbox at
   * signup, because the consent ledger writes no row for somebody never asked and filtering
   * to consent-granted-only would empty the audience rather than narrow it. That position
   * only holds up if leaving is one tap, and this is the tap.
   *
   * Stored under `categories` — the jsonb map already on the record — so there is no
   * migration. Absent means ON, which is the same "never asked is not a refusal" rule the
   * rest of the system runs on.
   */
  /**
   * K5.3: the language switch, finally saved somewhere the sender can read.
   *
   * It has always written localStorage and nothing else, so a customer reading the app in
   * English still got every order update in Indonesian: WhatsApp and push are rendered
   * server-side by crm-service, which has no browser to ask. This is the only screen a
   * customer sets their own language on, so it is the one that writes the row — the staff
   * consoles have the same switch and no row of their own to write to.
   */
  async function changeLocale(next: 'id' | 'en') {
    if (next === locale) return;
    setLocale(next); // the UI follows immediately; the row is what may fail
    if (!prefs) return;
    const before = prefs;
    setLocal({ ...prefs, locale: next });
    try {
      await api.patch(endpoints.preferences.notifications, { locale: next }, true);
    } catch {
      setLocal(before);
      toast(t('account.prefs.saveError'), 'error');
    }
  }

  /*
   * The adoption that used to live here — "a device that has never been asked takes the
   * person's stored language" — moved to `<LocaleSync/>` in the root layout. It was correct
   * and it only ever ran on THIS screen, so a second device that opened the app anywhere
   * else stayed Indonesian while its owner's order updates arrived in English. One owner,
   * mounted app-wide, same semantics.
   */

  const marketingOn = prefs?.categories?.marketing !== false;

  async function toggleMarketing(value: boolean) {
    if (!prefs) return;
    const next = { ...prefs, categories: { ...prefs.categories, marketing: value } };
    setLocal(next); // optimistic
    try {
      await api.patch(
        endpoints.preferences.notifications,
        { categories: { marketing: value } },
        true,
      );
    } catch (err) {
      setLocal(prefs); // revert
      toast(err instanceof ApiError ? err.message : t('account.prefs.saveError'), 'error');
    }
  }

  // F1: `email` and `whatsapp` were switches for two channels that exist nowhere in this
  // repo — crm sends the in-app inbox row and Web Push, and nothing else. Turning one off
  // stopped nothing because nothing was being sent; turning it on promised a channel that
  // could never arrive. The stored fields are left alone: removing a column is a migration
  // for no gain, and a control nobody can see cannot mislead anybody.

  if (loading) return <Skeleton className="h-24 w-full rounded-xl" />;
  if (error) return <ErrorState message={error} onRetry={reload} />;
  if (!prefs) return null;

  return (
    <div className="divide-y divide-[color:var(--border-soft)]">
      <ListRow
        icon={<Bell size={18} weight="fill" className={ROW_ICON} />}
        title={t('account.prefs.push.title')}
        subtitle={t(pushImpossible ? 'account.prefs.push.unsupported' : 'account.prefs.push.body')}
        trailing={
          <Toggle
            on={pushOn}
            disabled={pushState === null || pushImpossible}
            onChange={togglePush}
            label={t('account.prefs.push.title')}
          />
        }
      />

      <ListRow
        icon={<Megaphone size={18} weight="fill" className={ROW_ICON} />}
        title={t('account.prefs.marketing.title')}
        subtitle={t('account.prefs.marketing.body')}
        trailing={
          <Toggle
            on={marketingOn}
            onChange={toggleMarketing}
            label={t('account.prefs.marketing.title')}
          />
        }
      />

      <ListRow
        icon={<Translate size={18} weight="fill" className={ROW_ICON} />}
        title={t('account.language')}
        subtitle={t('account.languageBody')}
        trailing={
          <Segmented
            value={locale}
            onChange={(next) => void changeLocale(next as 'id' | 'en')}
            className="uppercase"
            options={[
              { value: 'id', label: 'id' },
              { value: 'en', label: 'en' },
            ]}
          />
        }
      />

      {/* Theme (light / dark / follow system) — provider already app-wide, this is the customer toggle */}
      <ListRow
        icon={<Moon size={18} weight="fill" className={ROW_ICON} />}
        title={t('account.theme')}
        subtitle={t('account.themeBody')}
        trailing={
          <Segmented
            value={theme}
            onChange={setTheme}
            options={(['light', 'dark', 'system'] as const).map((th) => ({
              value: th,
              label: t(`account.theme_${th}`),
            }))}
          />
        }
      />
    </div>
  );
}

/* ---------- Devices & sessions (sheet body) — PAR-16 ---------- */
/**
 * `GET /sessions`, `POST /sessions/:id/revoke` and `POST /auth/logout/all` all existed and
 * were reachable from no screen in the app. The last one is the one that matters: "sign out
 * everywhere" is what a person needs the moment their phone is stolen, and the only way to
 * run it was a hand-made HTTP request.
 *
 * `endpoints.auth.sessions` being declared in the endpoints table was enough to make the
 * route-parity gate call the first two "reachable from a screen" — a table entry is not a
 * screen, and that is worth knowing about that gate.
 */
function DevicesBody() {
  const { t } = useT();
  const { toast } = useToast();
  const { signOut } = useAuth();
  const { data, error, loading, reload } = useAsync<DeviceSession[]>(() =>
    api.get(endpoints.auth.sessions, true),
  );
  const [pending, setPending] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);

  async function revoke(id: string) {
    setPending(id);
    try {
      await api.post(endpoints.auth.revokeSession(id), {}, true);
      toast(t('account.devices.revoked'), 'success');
      reload();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('account.devices.revokeError'), 'error');
    } finally {
      setPending(null);
    }
  }

  async function logoutAll() {
    setPending('all');
    try {
      await api.post(endpoints.auth.logoutAll, {}, true);
      toast(t('account.devices.loggedOutAll'), 'success');
      // This device's own session is among the ones just revoked, so staying signed in
      // locally would leave the app holding a token the server no longer honours — every
      // later request a 401 with no explanation.
      signOut();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('account.devices.logoutAllError'), 'error');
      setPending(null);
    }
  }

  const sessions = data ?? [];
  /*
   * CA-3-57 — which of these is the phone in your hand.
   *
   * Nothing marked it, so the dangerous row and the harmless one looked identical: same
   * shape, same "Keluarkan" button. The person most likely to open this screen thinks
   * their account has been taken and is deciding which row to revoke — and revoking their
   * own signs THEM out while leaving the intruder signed in.
   *
   * Matched on the rotation family, which survives the fifteen-minute refresh that changes
   * every row id. Null (older gateway, storage disabled, a session that predates this)
   * marks nothing rather than marking the wrong one.
   */
  const myFamily = currentSessionFamily();

  return (
    <div>
      <p className="mb-1 text-sm text-muted">{t('account.devices.body')}</p>
      {loading ? (
        <Skeleton className="h-24 w-full rounded-xl" />
      ) : error ? (
        <ErrorState message={error ?? t('account.devices.loadError')} onRetry={reload} />
      ) : sessions.length === 0 ? (
        <p className="py-4 text-sm text-muted">{t('account.devices.empty')}</p>
      ) : (
        <div className="divide-y divide-[color:var(--border-soft)]">
          {sessions.map((row) => {
            const isThisDevice = myFamily != null && row.familyId === myFamily;
            return (
              <ListRow
                key={row.id}
                title={
                  <span className="flex flex-wrap items-center gap-1.5">
                    {row.userAgent?.trim() || t('account.devices.unknownDevice')}
                    {isThisDevice && <Chip tone="tint">{t('account.devices.thisDevice')}</Chip>}
                  </span>
                }
                subtitle={`${t('account.devices.since', {
                  date: formatDateTime(row.createdAt),
                })} · ${row.ipAddress ?? '—'}`}
                trailing={
                  <Button
                    variant="ghost"
                    disabled={pending !== null}
                    onClick={() => void revoke(row.id)}
                  >
                    {isThisDevice
                      ? t('account.devices.revokeThis')
                      : t('account.devices.revoke')}
                  </Button>
                }
              />
            );
          })}
        </div>
      )}

      <Button
        className="mt-4 w-full"
        variant="danger"
        disabled={pending !== null || sessions.length === 0}
        onClick={() => setConfirmAll(true)}
      >
        {t('account.devices.logoutAll')}
      </Button>

      <ConfirmDialog
        open={confirmAll}
        title={t('account.devices.logoutAll')}
        message={t('account.devices.logoutAllConfirm')}
        confirmLabel={t('account.devices.logoutAll')}
        onClose={() => setConfirmAll(false)}
        onConfirm={() => {
          setConfirmAll(false);
          void logoutAll();
        }}
      />
    </div>
  );
}

/* ---------- The four settings that have no route of their own ---------- */
type SheetKey = 'payments' | 'prefs' | 'privacyData' | 'consents' | 'devices';

const SHEETS = [
  { key: 'payments', titleKey: 'account.payments.title', icon: CreditCard, Body: PaymentsBody },
  { key: 'prefs', titleKey: 'account.prefs.title', icon: SlidersHorizontal, Body: PrefsBody },
  {
    key: 'privacyData',
    titleKey: 'account.privacyData.title',
    icon: ShieldCheck,
    Body: PrivacyDataBody,
  },
  { key: 'consents', titleKey: 'account.consents.title', icon: ClipboardText, Body: ConsentBody },
  { key: 'devices', titleKey: 'account.devices.title', icon: DeviceMobile, Body: DevicesBody },
] as const satisfies readonly {
  key: SheetKey;
  titleKey: string;
  icon: typeof Money;
  Body: () => React.ReactNode;
}[];

/*
 * CA-3-50 — three of those five rows are CUSTOMER-only on the server, and a staff or
 * courier account was offered all five.
 *
 * `profile/notifications` (Preferensi) is `@Roles(Role.CUSTOMER)` by deliberate design:
 * the table holds one audience, and staff pushes ignore a customer's own mutes, so a
 * preference row keyed by a staff account would be a row nothing reads. Data pribadi and
 * Persetujuan are the PDP routes, scoped to the data subject in the same way. So an
 * operator who opened /account got three rows that could only ever open onto an error —
 * and no explanation, because a 403 renders as a load failure.
 *
 * The same treatment K1.3 already gave the shopping links: the row is not offered rather
 * than offered and denied. Payments and Devices stay — both answer for any account.
 */
const CUSTOMER_ONLY_SHEETS: readonly SheetKey[] = ['prefs', 'privacyData', 'consents'];

/* ---------- Profile card ---------- */
function ProfileCard({ customer, subtitle }: { customer: Customer; subtitle: string }) {
  const { t } = useT();
  const initial = customer.fullName?.trim()?.[0]?.toUpperCase() ?? '?';

  return (
    <div className="flex items-center gap-3.5 rounded-2xl bg-[color:var(--text)] p-4 text-[color:var(--surface)]">
      <span className="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-full bg-brand-600 text-lg font-extrabold text-on-brand">
        {initial}
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-extrabold">{customer.fullName ?? '—'}</div>
        <div className="truncate text-xs text-[color:var(--surface)]/70">{subtitle}</div>
      </div>
      <Link
        href="/account/edit"
        className="tap-44 flex items-center gap-1.5 rounded-full bg-white/15 px-3.5 py-1.5 text-xs font-extrabold text-brand-300"
      >
        <PencilSimple size={14} weight="bold" />
        {t('account.profileCard.edit')}
      </Link>
    </div>
  );
}

/* ---------- Page ---------- */
export default function AccountPage() {
  const { customer, ready, signOut } = useAuth();
  const { t } = useT();
  const router = useRouter();
  /*
   * H15. This said "global on purpose: the customer's card across the network, not their
   * standing at one depot" — and the home teaser said the opposite, scoping the same read
   * to the shopper's depot. Two deliberate choices, one account, two answers.
   *
   * Resolved toward the depot: the tier badge on this screen sits next to a discount the
   * customer will be charged at checkout, and checkout prices at the depot. A card that
   * names a network tier the local depot does not honour is a promise the till breaks.
   */
  const { location } = useLocation();
  const depotId = location?.depotId ?? null;
  /*
   * K1.3: a staff account has no loyalty account — the read answered for nobody and its
   * tier decorated a screen that should not have been showing shop rows in the first
   * place. `null` keeps `useAsync` from firing at all rather than firing and discarding.
   */
  const staff = isStaff(customer?.role);
  const { data: loyalty } = useAsync<LoyaltyAccount>(
    () => (staff ? Promise.resolve(null as never) : api.get(endpoints.loyalty.me(depotId), true)),
    [depotId, staff],
  );
  // `?sheet=devices` — the staff settings' "Perangkat masuk" — opens that sheet at once. Only
  // devices: it is the one sheet every account is offered. Cleared from the URL once read.
  const [sheetParam, clearSheetParam] = useQueryState('sheet');
  const [sheet, setSheet] = useState<SheetKey | null>(sheetParam === 'devices' ? 'devices' : null);
  useEffect(() => {
    if (sheetParam) clearSheetParam('');
  }, [sheetParam, clearSheetParam]);
  // `subscriptions.galon` OFF: no entry point to a screen that can no longer create a plan.
  const subscriptionsOn = useFeatureFlag('subscriptions.galon');

  if (ready && !customer) {
    return (
      <CenterState
        icon={<Receipt size={40} weight="duotone" />}
        title={t('account.guestTitle')}
        /*
         * H7. This was a bare `/login`, so signing in from the account screen landed the
         * customer in the CATALOGUE — the one screen they had just navigated away from.
         * Every other sign-in door in the app already carries `?next=`; this one did not.
         */
        action={
          <div className="flex flex-col items-center gap-2">
            <LinkButton href={`/login?next=${encodeURIComponent('/account')}`}>
              {t('nav.signIn')}
            </LinkButton>
            {/*
              H5 (absorbed by K1.5). `/help` is linked from exactly two places: this screen,
              which a guest never gets past, and the footer, which is `hidden ... sm:block`.
              So on a phone, a person who is not signed in has no route to the help page at
              all — and the help page is where the depot's number is. The one audience most
              likely to need it was the one audience that could not reach it.
            */}
            <LinkButton href="/help" variant="secondary">
              {t('help.title')}
            </LinkButton>
          </div>
        }
      >
        {t('account.guestBody')}
      </CenterState>
    );
  }
  /*
   * H6. This was `return null`, and it ran for the WHOLE window between mount and `ready`
   * — so /account was a blank page while auth settled. That window is not instant on the
   * device this ships to: a cold start waits on the biometric unlock, several seconds of
   * a screen saying nothing at all, which reads as a crash rather than as loading.
   *
   * Skeletons rather than a spinner, in the shape of what is about to arrive, so the
   * layout does not jump when it does.
   */
  if (!customer) {
    return (
      <div
        className="flex flex-col gap-4"
        role="status"
        aria-busy="true"
        aria-label={t('account.title')}
      >
        <Skeleton className="h-[76px] w-full rounded-2xl" />
        <Skeleton className="h-24 w-full rounded-2xl" />
        <Skeleton className="h-64 w-full rounded-2xl" />
      </div>
    );
  }

  // The same door the phone bar opens: the depot home for a role that reads it, else the
  // role's own console. /dashboard/orders refused HR, marketing and the franchise owner.
  const opsHref = canViewDashboard(customer.role) ? '/dashboard' : consoleHome(customer.role);
  const showOps = isStaff(customer.role);
  const tier = loyalty?.tier;
  const memberSub = tier ? t('account.memberTier', { tier: tierLabel(t, tier) }) : customer.phone;

  // One list, two presentations: rows below `lg:`, the sidebar above it. Two arrays would
  // drift the first time a destination is added.
  /*
   * K1.3: two menus, not one. A courier or an operator was handed rewards, vouchers,
   * favourites, subscriptions, referral and the franchise application — none of which a
   * staff account can use — while the one row they came for sat at the bottom. Everything
   * in `shopLinks` belongs to a shopping account; everything below it belongs to anyone.
   */
  const shopLinks = [
    { href: '/orders', label: t('account.nav.orders'), icon: Receipt },
    { href: '/addresses', label: t('account.nav.addresses'), icon: MapPin },
    { href: '/rewards', label: t('account.nav.rewards'), icon: Medal },
    { href: '/vouchers', label: t('profile.rewards.wallet.title'), icon: Gift },
    { href: '/favorites', label: t('account.nav.favorites'), icon: Heart },
    ...(subscriptionsOn
      ? [{ href: '/subscriptions', label: t('subscriptions.title'), icon: ArrowsClockwise }]
      : []),
    { href: '/referral', label: t('account.nav.referral'), icon: Gift },
    /*
     * H3. `/waralaba` is a real franchise application form whose only way in was the
     * desktop footer — `hidden ... sm:block` — so on a phone, and therefore inside both
     * APKs, the form did not exist. The privacy policy and the deletion page already
     * moved here for exactly this reason; this one was missed.
     */
    { href: '/waralaba', label: t('franchise.navLabel'), icon: Storefront },
    /*
     * K4.1. There was nothing on the agen side: an agen had no way to see whether they
     * were still active or at what price, and the only trace was a badge on checkout that
     * vanished exactly when the read failed — i.e. exactly when the price was wrong. The
     * row is offered to every shopping account rather than gated on being one, because the
     * screen answers "you are not an agen, and here is what one is" too.
     */
    { href: '/agen', label: t('agen.accountRow'), icon: Tag },
  ];
  const links = [
    ...(showOps ? [] : shopLinks),
    // Both audiences keep these: a staff member needs the depot's number and their own
    // notification inbox exactly as much as a customer does.
    { href: '/notifications', label: t('notifications.title'), icon: Bell },
    { href: '/help', label: t('help.title'), icon: Headset },
    ...(showOps ? [{ href: opsHref, label: t('account.ops'), icon: ChartLineUp }] : []),
    // AI-3a: the second step of the AI web sign-in, set up here.
    ...(showOps
      ? [{ href: '/account/autentikator', label: t('account.nav.authenticator'), icon: ShieldCheck }]
      : []),
  ];

  function logout() {
    signOut();
    router.push('/');
  }

  return (
    <div>
      {/* Below `sm:` the app bar carries this title, so rendering it here as well would show
          it twice. Above `sm:` the app bar is gone and the page owns its heading again. */}
      <h1 className="mb-5 hidden text-[28px] font-extrabold tracking-[-0.03em] sm:block">
        {t('account.title')}
      </h1>

      {/* grid-cols-1 below lg: the implicit `auto` column grew to the profile card's one-line
          name and pushed the page 2px past a 320px screen. */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[264px_minmax(0,1fr)] lg:items-start">
        {/* desktop sidebar (spec 4f) */}
        <aside className="hidden lg:sticky lg:top-20 lg:block">
          <div className="surface flex flex-col gap-1.5 rounded-[20px] border border-app p-3.5">
            {links.map(({ href, label, icon: Icon }) => (
              <Link
                key={label}
                href={href}
                className="flex items-center gap-3 rounded-xl px-[13px] py-[11px] text-[13.5px] font-bold text-[#3d565e] transition-colors hover:bg-[color:var(--surface-muted)] dark:text-[color:var(--text)]"
              >
                <Icon size={18} weight="fill" className="text-muted" />
                {label}
              </Link>
            ))}
            <button
              type="button"
              onClick={logout}
              className="mt-1.5 flex items-center gap-3 rounded-xl border-t border-app px-[13px] pb-1 pt-3.5 text-[13.5px] font-bold text-[color:var(--danger)] transition-colors hover:bg-[color:var(--danger-bg)]"
            >
              <SignOut size={18} />
              {t('account.logout')}
            </button>
          </div>
        </aside>

        <div className="flex flex-col gap-4">
          <ProfileCard customer={customer} subtitle={memberSub} />

          <GallonDepositCard />

          {/* HD-12/13: hidden while the channel is off; a staff account has no customer ledger. */}
          {!showOps && <WaOptInCard />}

          <div className={`${GROUP} lg:hidden`}>
            {links.map(({ href, label, icon: Icon }) => (
              <ListRow
                key={label}
                href={href}
                title={label}
                icon={<Icon size={18} weight="fill" className={ROW_ICON} />}
              />
            ))}
          </div>

          <div className={GROUP}>
            {SHEETS.filter(({ key }) => !showOps || !CUSTOMER_ONLY_SHEETS.includes(key)).map(({ key, titleKey, icon: Icon }) => (
              <ListRow
                key={key}
                title={t(titleKey)}
                icon={<Icon size={18} weight="fill" className={ROW_ICON} />}
                onClick={() => setSheet(key)}
              />
            ))}
          </div>

          {/* The footer is hidden below `sm:`, and these two links cannot go with it: Play
              requires the account-deletion page to be reachable from inside the app, and the
              privacy policy is the other half of the same obligation. */}
          <div className={GROUP}>
            {/* CA-3-15/CA-3-51: the terms page existed and nothing on a phone reached it —
                its only link in the whole app sat inside `{acceptance.data?.mustAccept && (`
                above, so it appeared for the one reader already being made to agree and for
                nobody else. `t('terms.title')` would print the key here: the 9.4 KB terms
                dictionary is deliberately loaded only by the pages that render it, so this
                uses the merged key the consent list beside it already uses. */}
            <ListRow
              href="/syarat-ketentuan"
              title={t('account.consents.purpose.TERMS')}
              icon={<FileText size={18} weight="fill" className={ROW_ICON} />}
            />
            <ListRow
              href="/kebijakan-privasi"
              title={t('privacy.title')}
              icon={<FileText size={18} weight="fill" className={ROW_ICON} />}
            />
            <ListRow
              href="/hapus-akun"
              tone="danger"
              title={t('deleteAccount.navLabel')}
              icon={<TrashSimple size={18} weight="fill" className="text-[color:var(--danger)]" />}
            />
          </div>

          {/* mobile logout + version */}
          <button
            type="button"
            onClick={logout}
            className="flex items-center justify-center gap-2 rounded-2xl border border-[color:var(--danger-bg)] surface p-4 text-sm font-extrabold text-[color:var(--danger)] transition-colors hover:bg-[color:var(--danger-bg)] lg:hidden"
          >
            <SignOut size={17} weight="fill" />
            {t('account.logout')}
          </button>
          <p className="text-center text-xs font-medium text-muted">
            {t('account.version', { v: APP_VERSION })}
          </p>
        </div>
      </div>

      {/* Bodies mount with their sheet, so opening /account is one request now, not five. */}
      {SHEETS.map(({ key, titleKey, Body }) => (
        <Sheet key={key} open={sheet === key} onClose={() => setSheet(null)} title={t(titleKey)}>
          <Body />
        </Sheet>
      ))}
    </div>
  );
}
