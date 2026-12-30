'use client';

import { useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { Export, Lock, ShareNetwork, WhatsappLogo } from '@phosphor-icons/react';

import { useConfirm } from '@/components/confirm';
import { ClosingReportSections } from '@/components/dashboard/closing-report';
import { RequireAuth } from '@/components/require-auth';
import { Button, Card, CenterState, ErrorState, Field, FormError, Input, Skeleton } from '@/components/ui';
import { api, ApiError, getBlob } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { DASH, clock, closingText, money, rupiah, rupiahTyped } from '@/lib/closing-text';
import { downloadBlob } from '@/lib/csv';
import { useDepot } from '@/lib/depot-context';
import { endpoints } from '@/lib/endpoints';
import { useT } from '@/lib/locale-context';
import { openExternal } from '@/lib/platform';
import { can, canViewMeterReading } from '@/lib/roles';
import type { CloseDayBody, ClosingReport, ClosingView, StockItem } from '@/lib/types';
import { useAsync } from '@/lib/use-async';
import { useQueryParam } from '@/lib/use-query-param';
import { useWibDay } from '@/lib/use-wib-day';

const STOCK: StockItem[] = ['GALON_KOSONG', 'TUTUP', 'SEGEL', 'TISU'];
/** The shortest reason the server accepts beside a cash difference. */
const MIN_NOTE = 4;
/** The server's ceilings (CloseInputsDto, StockCountDto). */
const MAX_CASH = 1_000_000_000;
const MAX_COUNT = 1_000_000;

/** Digits only, for a count of things: "1.000" tutup is a thousand. */
const digits = (v: string) => v.replace(/\D/g, '');


type Counts = Partial<Record<StockItem, { counted?: string; received?: string }>>;

/** A blank field is left out: "not counted" is not the same answer as 0. */
function stockBody(counts: Counts): CloseDayBody['closing']['stock'] {
  return STOCK.flatMap((item) => {
    const { counted, received } = counts[item] ?? {};
    if (!counted && !received) return [];
    return [
      {
        item,
        ...(counted ? { counted: Number(counted) } : {}),
        ...(received ? { received: Number(received) } : {}),
      },
    ];
  });
}

/** What the person closing types, and the close itself. */
function CloseForm({
  report,
  depotId,
  date,
  meterHref,
  reload,
}: {
  report: ClosingReport;
  depotId: string;
  date: string;
  /** The meter form for this day, or null when it cannot be reached from here. */
  meterHref: string | null;
  /** Reads the day again. What is typed stays: the form is kept while the same day reloads. */
  reload: () => void;
}) {
  const { t } = useT();
  const { customer } = useAuth();
  const { confirm } = useConfirm();
  const [cash, setCash] = useState('');
  const [counts, setCounts] = useState<Counts>({});
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const expected = report.deposit.expectedIdr;
  const deposited = rupiahTyped(cash);
  const countTooBig = STOCK.some((item) =>
    (['counted', 'received'] as const).some((field) => Number(counts[item]?.[field] ?? 0) > MAX_COUNT),
  );
  const difference = expected === null || deposited === null ? null : deposited - expected;
  const blocked =
    expected === null
      ? t('closing.form.needExpected')
      : deposited === null
        ? t('closing.form.needCash')
        : deposited > MAX_CASH
          ? t('closing.form.tooMuch')
          : countTooBig
            ? t('closing.form.countTooBig')
            : difference !== 0 && note.trim().length < MIN_NOTE
          ? t('closing.form.needNote')
          : null;
  const meterMissing = report.attention.some(
    (a) => a.code === 'METER_NOT_CLOSED' || a.code === 'METER_NOT_READ',
  );

  const type = (item: StockItem, field: 'counted' | 'received', value: string) =>
    setCounts((c) => ({ ...c, [item]: { ...c[item], [field]: digits(value) } }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (blocked || deposited === null || expected === null) return;
    const [y, m, d] = date.split('-');
    const ok = await confirm({
      title: t('closing.form.confirmTitle', { date: `${d}/${m}/${y}` }),
      message: t('closing.form.confirmBody', {
        amount: rupiah(deposited),
        difference: difference === 0 || difference === null ? t('closing.text.even') : rupiah(difference),
      }),
      confirmLabel: t('closing.form.submit'),
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    const body: CloseDayBody = {
      businessDate: date,
      ...(note.trim() ? { note: note.trim() } : {}),
      // The figure on this screen goes with the close: the server composes the sheet afresh and
      // refuses when its cash to hand in is no longer this one.
      closing: { depositedCashIdr: deposited, stock: stockBody(counts), seenExpectedIdr: expected },
    };
    try {
      // What is signed is the sheet the server composes at that moment, not the one on this
      // screen. A late sale or a bon approved since it was read moves the cash to hand in, and
      // the person would sign a difference they never saw: read the day again first, and when
      // the figure moved show the new one instead of closing. The server makes the same check
      // on the figure sent below, which covers the moment between this read and the close.
      const fresh = await api.get<ClosingView>(endpoints.depots.closingReport(depotId, date), true);
      if (fresh.report.deposit.expectedIdr !== expected) {
        reload();
        setError(t('closing.form.changed'));
        return;
      }
      await api.post(endpoints.depots.closeDay(depotId), body, true);
      reload();
    } catch (err) {
      // The server's refusals are Indonesian sentences written for this reader. A refusal can
      // mean the day moved under the form, so the figures are read again beside the sentence.
      setError(err instanceof ApiError ? err.message : t('closing.form.error'));
      reload();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="p-4">
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4" aria-labelledby="closing-form">
        <h2 id="closing-form" className="text-sm font-extrabold">
          {t('closing.form.title')}
        </h2>
        {/* Before the fields: following it leaves this screen, and what is typed below with it. */}
        {meterMissing && meterHref && canViewMeterReading(customer?.role) && (
          <Link
            href={meterHref}
            className="inline-flex min-h-11 items-center text-sm font-semibold text-brand-600 underline"
          >
            {t('closing.form.meter')}
          </Link>
        )}
        <Field label={t('closing.form.cash')} htmlFor="closing-cash" hint={t('closing.form.cashHint')}>
          <Input
            id="closing-cash"
            inputMode="numeric"
            autoComplete="off"
            value={cash}
            onChange={(e) => setCash(e.target.value)}
          />
        </Field>

        {/* One row each on a phone, side by side from the small breakpoint up: in three narrow
            columns a million-rupiah figure broke in the middle of the number at 360 px. */}
        <dl className="m-0 grid grid-cols-1 gap-2 sm:grid-cols-3 sm:text-center" aria-live="polite">
          {(
            [
              ['expected', money(expected)],
              ['deposited', money(deposited)],
              ['difference', money(difference)],
            ] as const
          ).map(([key, value]) => (
            <div
              key={key}
              className="flex items-baseline justify-between gap-3 rounded-xl bg-[color:var(--surface-soft)] px-3 py-2 sm:block sm:px-1"
            >
              <dt className="text-xs text-muted">{t(`closing.form.${key}`)}</dt>
              <dd className="m-0 whitespace-nowrap text-sm font-extrabold tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>

        {STOCK.map((item) => (
          <fieldset key={item} className="m-0 grid grid-cols-2 gap-3 border-0 p-0">
            <legend className="mb-1 text-sm font-semibold">{t(`closing.stockItem.${item}`)}</legend>
            {(['counted', 'received'] as const).map((field) => (
              <label key={field} className="flex min-w-0 flex-col gap-1 text-xs text-muted">
                {t(`closing.form.${field}`)}
                <Input
                  inputMode="numeric"
                  autoComplete="off"
                  aria-label={t(
                    field === 'counted' ? 'closing.form.stockItemCounted' : 'closing.form.stockItemReceived',
                    { item: t(`closing.stockItem.${item}`) },
                  )}
                  value={counts[item]?.[field] ?? ''}
                  onChange={(e) => type(item, field, e.target.value)}
                />
              </label>
            ))}
          </fieldset>
        ))}

        <Field label={t('closing.form.note')} htmlFor="closing-note">
          <textarea
            id="closing-note"
            rows={2}
            maxLength={500}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="surface-elevated w-full rounded-lg border border-app px-3.5 py-2.5 text-sm focus:outline focus:outline-2 focus:outline-brand-600"
          />
        </Field>

        {blocked && (
          <p id="closing-blocked" className="text-sm text-muted">
            {blocked}
          </p>
        )}
        {expected === null && (
          <Button type="button" variant="secondary" onClick={reload}>
            {t('closing.form.reload')}
          </Button>
        )}
        <FormError message={error} />
        <Button
          type="submit"
          loading={busy}
          disabled={blocked !== null}
          aria-describedby={blocked ? 'closing-blocked' : undefined}
        >
          <Lock size={16} weight="bold" /> {t('closing.form.submit')}
        </Button>
      </form>
    </Card>
  );
}

/** PDF download, the WhatsApp summary, and the share sheet where the browser can hand it a file. */
function Actions({ view, depotId, date }: { view: ClosingView; depotId: string; date: string }) {
  const { t } = useT();
  const [busy, setBusy] = useState<'pdf' | 'share' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [canShare, setCanShare] = useState(false);
  const fileName = `closing-${date}.pdf`;

  // After mount: the server render has no `navigator`.
  useEffect(() => {
    const probe = new File([''], 'closing.pdf', { type: 'application/pdf' });
    setCanShare(navigator.canShare?.({ files: [probe] }) ?? false);
  }, []);

  async function run(kind: 'pdf' | 'share') {
    setBusy(kind);
    setError(null);
    try {
      const blob = await getBlob(endpoints.depots.closingReportPdf(depotId, date));
      if (kind === 'pdf') downloadBlob(fileName, blob);
      else {
        await navigator.share({ files: [new File([blob], fileName, { type: 'application/pdf' })] });
        // The sheet names every buyer: a copy handed to the share sheet is recorded as an export,
        // as a saved one is by downloadBlob.
        void import('@/lib/export-log').then((m) => m.recordBrowserExport(fileName)).catch(() => undefined);
      }
    } catch (err) {
      // Closing the share sheet is not a failure.
      if ((err as Error).name !== 'AbortError') {
        setError(
          err instanceof ApiError
            ? err.message
            : t(kind === 'pdf' ? 'closing.actions.pdfError' : 'closing.actions.shareError'),
        );
      }
    } finally {
      setBusy(null);
    }
  }

  function whatsapp() {
    // No number: WhatsApp asks which chat or group.
    const url = `https://wa.me/?text=${encodeURIComponent(closingText(view.report, view.close, t, view.frozen))}`;
    if (!openExternal(url)) window.open(url, '_blank', 'noopener,noreferrer');
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        {/* Each as wide as its words need, never wrapped; they grow to fill the row, so two share a
            row where both fit (360 px) and each takes a full row where they do not (320 px). */}
        <Button className="flex-auto whitespace-nowrap" variant="secondary" onClick={() => void run('pdf')} loading={busy === 'pdf'}>
          <Export size={16} weight="bold" /> {t('closing.actions.pdf')}
        </Button>
        <Button className="flex-auto whitespace-nowrap" variant="secondary" onClick={whatsapp}>
          <WhatsappLogo size={16} weight="bold" /> {t('closing.actions.whatsapp')}
        </Button>
        {canShare && (
          <Button className="flex-auto whitespace-nowrap" variant="secondary" onClick={() => void run('share')} loading={busy === 'share'}>
            <ShareNetwork size={16} weight="bold" /> {t('closing.actions.share')}
          </Button>
        )}
      </div>
      <FormError message={error} />
    </div>
  );
}

function ClosingBody() {
  const { t } = useT();
  const { scopedId, depots } = useDepot();
  // Not rolling over: this screen edits the day it shows. A figure typed before WIB midnight and
  // sent after it must go to the day the person was looking at, as on the meter form.
  const wibDay = useWibDay(false, useQueryParam('day'));
  const { day } = wibDay;
  const state = useAsync<ClosingView | null>(() => {
    if (!scopedId) return Promise.resolve(null);
    return api.get(endpoints.depots.closingReport(scopedId, wibDay.current()), true);
  }, [scopedId, day]);

  if (!scopedId) {
    return (
      <CenterState title={t('closing.pickDepot')} icon={<Lock size={40} weight="fill" />}>
        {t('closing.pickDepotBody')}
      </CenterState>
    );
  }

  // Only the report of the depot and day on screen. It stays up while the same one is read
  // again (coming back to the app), so what was typed in the form is not thrown away.
  const view =
    state.data && state.data.report.depotId === scopedId && state.data.report.date === day
      ? state.data
      : null;
  const depotName = depots.find((d) => d.id === scopedId)?.name;

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold">{t('closing.title')}</h1>
          {depotName && <p className="text-sm text-muted">{depotName}</p>}
          {view && (
            <p className="mt-1 text-sm font-semibold" role="status">
              {view.close
                ? t('closing.closedBy', {
                    time: clock(view.close.closedAt),
                    name: view.close.closedByName ?? DASH,
                  })
                : t('closing.notClosed')}
            </p>
          )}
        </div>
        <label className="flex items-center gap-2 text-sm">
          <span className="whitespace-nowrap text-muted">{t('closing.day')}</span>
          <Input className="w-auto" {...wibDay.inputProps} />
        </label>
      </div>

      {view ? (
        // Keyed: a figure typed for one depot and day must never be posted to another.
        <div key={`${scopedId}:${day}`} className="flex flex-col gap-5">
          {state.error && <FormError message={state.error} />}
          <Actions view={view} depotId={scopedId} date={day} />
          {view.close && !view.frozen && (
            <p className="rounded-xl bg-[color:var(--surface-soft)] px-3 py-2 text-sm" role="note">
              {t('closing.notFrozen')}
            </p>
          )}
          {!view.close && (
            <CloseForm
              report={view.report}
              depotId={scopedId}
              date={day}
              // The meter form is today's only: it takes no day.
              meterHref={wibDay.isToday ? `/dashboard/meter?depot=${scopedId}` : null}
              reload={state.reload}
            />
          )}
          <ClosingReportSections report={view.report} />
        </div>
      ) : state.loading ? (
        <Skeleton className="h-72 w-full" testId="closing-loading" />
      ) : (
        <ErrorState message={state.error ?? t('closing.loadError')} onRetry={state.reload} />
      )}
    </div>
  );
}

function Gate() {
  const { t } = useT();
  const { customer } = useAuth();
  if (!can('dailyClose', customer?.role)) {
    return (
      <CenterState title={t('closing.gate')} icon={<Lock size={40} weight="fill" />}>
        {t('closing.gateBody')}
      </CenterState>
    );
  }
  return <ClosingBody />;
}

export default function ClosingPage() {
  return (
    <RequireAuth>
      <Gate />
    </RequireAuth>
  );
}
