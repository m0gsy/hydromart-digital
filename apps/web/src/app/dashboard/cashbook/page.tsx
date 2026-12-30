'use client';

import { useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowDown, ArrowUp, BookOpen, Export, Lock, Plus, type Icon } from '@phosphor-icons/react';

import { CashierLiabilities } from '@/components/dashboard/cashier-liabilities';
import { RequireAuth } from '@/components/require-auth';
import {
  Button,
  Card,
  CenterState,
  Chip,
  ErrorState,
  Field,
  FormError,
  Input,
  Money,
  Skeleton,
} from '@/components/ui';
import { Sheet } from '@/components/overlay';
import { api, ApiError } from '@/lib/api';
import { downloadCsv, toCsv, type CsvCell } from '@/lib/csv';
import { isServedHere } from '@/lib/deep-link';
import { downloadXlsx } from '@/lib/xlsx';
import { endpoints } from '@/lib/endpoints';
import { useAuth } from '@/lib/auth-context';
import { useDepot } from '@/lib/depot-context';
import { formatIDR } from '@/lib/format';
import { can, canApproveExpense } from '@/lib/roles';
import { useAsync } from '@/lib/use-async';
import { useT } from '@/lib/locale-context';
import type {
  CashDay,
  CashDirection,
  CashOutKind,
  CashbookEntry,
  CashbookResponse,
} from '@/lib/types';
import { useWibDay } from '@/lib/use-wib-day';
import { BUSINESS_TZ, dateInDaysWib, dayStartWib } from '@/lib/wib';

const timeFmt = new Intl.DateTimeFormat('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: BUSINESS_TZ });

/** A figure the server could not read. Never drawn as 0: a 0 here names an amount to hand in. */
const DASH = '—';
// Dictionary KEYS, module scope, so t() runs at the call site.
const OUT_KIND_LABEL: Record<CashOutKind, string> = {
  FUEL: 'opsFix.cashbook.fuel',
  KASBON: 'opsFix.cashbook.kasbon',
  OTHER: 'opsFix.cashbook.otherOut',
  ONGKIR: 'opsFix.cashbook.courierFee',
};

/**
 * The cash book before a depot is chosen, or while its day has not been read: every figure
 * unknown. Not zeros, for the reason on DASH.
 */
const NO_DAY: Pick<CashDay, 'cashIn' | 'nonCash' | 'out' | 'netIdr' | 'cashToDepositIdr'> = {
  cashIn: null,
  nonCash: null,
  out: null,
  netIdr: null,
  cashToDepositIdr: null,
};

/**
 * One figure of the day (owner decision 2026-12-30). `amount` null = not read, drawn as a dash.
 * With `href` the whole card is the way to what the figure is made of.
 */
function StatCard({
  label,
  amount,
  variant,
  lines,
  href,
  linkLabel,
}: {
  label: string;
  amount: number | null;
  variant: 'in' | 'out' | 'balance';
  /** What the figure is made of, one short line each. */
  lines: string[];
  href?: string;
  linkLabel?: string;
}) {
  const tone =
    variant === 'balance'
      ? ''
      : variant === 'in'
        ? 'text-[color:var(--success)]'
        : 'text-[color:var(--danger)]';
  const sign = variant === 'in' ? '+' : variant === 'out' ? '−' : '';
  const muted = variant === 'balance' ? 'opacity-80' : 'text-[color:var(--text-muted)]';
  const body: ReactNode = (
    <>
      <p className={`text-xs font-medium ${muted}`}>{label}</p>
      <span className={`break-words text-base font-extrabold leading-tight tabular-nums sm:text-lg ${tone}`}>
        {amount === null ? (
          DASH
        ) : (
          <>
            {sign}
            <Money amount={amount} />
          </>
        )}
      </span>
      {lines.map((line) => (
        <p key={line} className={`text-[11px] leading-snug ${muted}`}>
          {line}
        </p>
      ))}
      {href && linkLabel && (
        <span className="mt-1 text-[11px] font-semibold text-brand-600 underline">{linkLabel}</span>
      )}
    </>
  );
  const cardClass =
    variant === 'balance' ? 'h-full bg-brand-700 p-4 text-on-brand' : 'h-full p-4';
  const inner = 'flex h-full flex-col gap-1';
  return (
    <Card className={cardClass} elevated={variant !== 'balance'}>
      {href?.startsWith('#') ? (
        <a href={href} className={inner}>
          {body}
        </a>
      ) : href ? (
        <Link href={href} className={inner}>
          {body}
        </Link>
      ) : (
        <div className={inner}>{body}</div>
      )}
    </Card>
  );
}

/** Inline "Catat kas" form → POST an entry, then reload the ledger. */
function CreateForm({ depotId, onDone }: { depotId: string; onDone: () => void }) {
  const { t } = useT();
  const [direction, setDirection] = useState<CashDirection>('IN');
  const [category, setCategory] = useState('');
  const [label, setLabel] = useState('');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    const amountIdr = Number(amount);
    if (!category.trim() || !label.trim() || !Number.isFinite(amountIdr) || amountIdr <= 0) {
      setError(t('opsFix.cashbook.required'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.post(
        endpoints.cashbook.create,
        { depotId, direction, category: category.trim(), label: label.trim(), amountIdr },
        true,
      );
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('opsFix.cashbook.saveError'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex gap-2">
        {(['IN', 'OUT'] as const).map((d) => (
          <button
            key={d}
            type="button"
            onClick={() => setDirection(d)}
            aria-pressed={direction === d}
          >
            <Chip tone={direction === d ? 'ink' : 'outline'}>
              {d === 'IN' ? t('opsFix.cashbook.in') : t('opsFix.cashbook.out')}
            </Chip>
          </button>
        ))}
      </div>
      <Field label={t('opsFix.cashbook.category')} htmlFor="cb-category">
        <Input
          id="cb-category"
          value={category}
          onChange={(e) => setCategory(e.target.value)}
          placeholder={t('opsFix.cashbook.categoryPlaceholder')}
        />
      </Field>
      <Field label={t('opsFix.cashbook.note')} htmlFor="cb-label">
        <Input
          id="cb-label"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder={t('opsFix.cashbook.notePlaceholder')}
        />
      </Field>
      <Field label={t('opsFix.cashbook.amount')} htmlFor="cb-amount">
        <Input
          id="cb-amount"
          type="number"
          inputMode="numeric"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          placeholder={t('opsFix.cashbook.amountPlaceholder')}
        />
      </Field>
      {error && (
        <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
          {error}
        </p>
      )}
      <div className="flex justify-end">
        <Button onClick={submit} loading={busy}>
          {t('opsFix.cashbook.save')}
        </Button>
      </div>
    </Card>
  );
}

function CashbookBody() {
  const { t } = useT();
  const { customer } = useAuth();
  const { scopedId } = useDepot();
  const [showForm, setShowForm] = useState(false);
  /*
   * CA-2-22: the entry being corrected, and the reason for it.
   *
   * The route existed with no way in — `check-route-parity` caught that, and a correction
   * path nobody can reach from the console is the same class of bug as the one it fixes.
   */
  const [correcting, setCorrecting] = useState<CashbookEntry | null>(null);
  const [reason, setReason] = useState('');
  const [correctBusy, setCorrectBusy] = useState(false);
  const [correctError, setCorrectError] = useState<string | null>(null);

  async function submitCorrection() {
    if (!correcting || reason.trim().length < 4) {
      return setCorrectError(t('opsFix.cashbook.needReason'));
    }
    setCorrectBusy(true);
    setCorrectError(null);
    try {
      await api.post(endpoints.cashbook.reverse(correcting.id), { reason: reason.trim() }, true);
      setCorrecting(null);
      setReason('');
      // The server dates the reversal now: on an earlier day it would never show, and the
      // entry would keep offering a correction the server refuses. Show the day it landed on.
      if (wibDay.isToday) book.reload();
      else wibDay.reset();
    } catch (err) {
      setCorrectError(err instanceof ApiError ? err.message : t('opsFix.cashbook.correctError'));
    } finally {
      setCorrectBusy(false);
    }
  }

  // Flow 8c-2: any WIB day, not "today in the browser's zone". The window was the browser's
  // midnight with no end, so a phone set to another zone read a different day.
  const wibDay = useWibDay();
  const { day, isToday } = wibDay;
  const dayLabel = useMemo(
    () =>
      new Date(dayStartWib(day)).toLocaleDateString('id-ID', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        timeZone: BUSINESS_TZ,
      }),
    [day],
  );
  /*
   * Owner decision 2026-12-30: the figures are the day's sales and approvals, read by
   * depot-service from the services that own them. Not the entries below, which hold only
   * what a shift close posted and what somebody typed.
   */
  const cashDay = useAsync<CashDay | null>(() => {
    if (!scopedId) return Promise.resolve(null);
    // At call time: a reload on resume after WIB midnight reads the new day.
    return api.get(endpoints.cashbook.day({ depotId: scopedId, date: wibDay.current() }), true);
  }, [scopedId, day]);
  const book = useAsync<CashbookResponse>(() => {
    if (!scopedId) return Promise.resolve({ entries: [], summary: { inIdr: 0, outIdr: 0, netIdr: 0 } });
    // At call time: a reload on resume after WIB midnight reads the new day.
    const from = dayStartWib(wibDay.current());
    // The next day's first instant: the server reads `to` exclusive.
    const to = dayStartWib(dateInDaysWib(1, new Date(from)));
    return api.get(endpoints.cashbook.list({ depotId: scopedId, from, to }), true);
  }, [scopedId, day]);

  const figures = cashDay.data ?? NO_DAY;
  const { cashIn, nonCash, out } = figures;
  // A depot was read and something in it came back unknown: say so, and offer another try.
  const partlyUnread =
    cashDay.data != null && (cashIn === null || nonCash === null || out === null);

  /*
   * "Catatan lain": what somebody typed, newest first (server order isn't guaranteed).
   *
   * The rows a cashier shift posts when it closes (`shift:<id>`) are left out: that cash is
   * the counter's takings, already inside "Masuk (tunai)" above, and listing it here under
   * "tidak dihitung" would read as money that went missing.
   */
  const notes = [...(book.data?.entries ?? [])]
    .filter((e) => !e.sourceRef?.startsWith('shift:'))
    .sort((a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime());

  const role = customer?.role;
  const mayOpenClaims = canApproveExpense(role);
  const mayOpenKasbon = can('kasbonApprove', role) && isServedHere('/hr/loans/requests');

  /**
   * The day as a file: the figures, what went out, then the notes. Built from what is already
   * on screen — no export endpoint involved, same as the daily depot report.
   *
   * Masuk/Keluar are separate columns rather than one signed column: that is the shape a
   * bookkeeper's sheet already has. An unread figure is written as words, so a SUM over the
   * column cannot quietly treat it as 0.
   */
  function exportBook(format: 'csv' | 'xlsx') {
    const headers = [
      t('opsFix.cashbook.xSection'),
      t('opsFix.cashbook.xTime'),
      t('opsFix.cashbook.note'),
      t('opsFix.cashbook.in'),
      t('opsFix.cashbook.out'),
    ];
    const summary = t('opsFix.cashbook.xSummary');
    const cell = (v: number | null): CsvCell => (v === null ? t('opsFix.cashbook.xUnread') : v);
    const rows: CsvCell[][] = [
      [summary, '', t('opsFix.cashbook.cashIn'), cell(cashIn?.totalIdr ?? null), ''],
      [summary, '', t('opsFix.cashbook.nonCash'), cell(nonCash?.totalIdr ?? null), ''],
      [summary, '', t('opsFix.cashbook.outApproved'), '', cell(out?.totalIdr ?? null)],
      [summary, '', t('opsFix.cashbook.net'), cell(figures.netIdr), ''],
      [summary, '', t('opsFix.cashbook.toDeposit'), cell(figures.cashToDepositIdr), ''],
      ...(out?.items ?? []).map((i): CsvCell[] => [
        t('opsFix.cashbook.out'),
        i.at ? timeFmt.format(new Date(i.at)) : '',
        `${t(OUT_KIND_LABEL[i.kind])} · ${i.label}`,
        '',
        i.amountIdr,
      ]),
      ...notes.map((e): CsvCell[] => [
        t('opsFix.cashbook.notes'),
        timeFmt.format(new Date(e.occurredAt)),
        `${e.category} · ${e.label}`,
        e.direction === 'IN' ? e.amountIdr : '',
        e.direction === 'OUT' ? e.amountIdr : '',
      ]),
    ];
    if (format === 'csv') {
      downloadCsv(`buku-kas-${day}.csv`, toCsv(headers, rows));
      return;
    }
    return downloadXlsx(`buku-kas-${day}.xlsx`, headers, rows, t('opsFix.cashbook.title'));
  }

  const reconHref = `/dashboard/payment-recon?day=${day}`;
  const named = (key: string, amount: number) => `${t(key)} ${formatIDR(amount)}`;

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3 sm:flex-nowrap">
        <div className="flex items-center gap-2">
          <BookOpen size={24} weight="fill" className="text-brand-500" />
          <div>
            <h1 className="text-2xl font-bold">{t('opsFix.cashbook.title')}</h1>
            <p className="text-sm text-[color:var(--text-muted)]">{dayLabel}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {isToday && <Chip tone="tint">{t('opsFix.cashbook.today')}</Chip>}
          <label className="flex items-center gap-2 text-sm">
            <span className="text-muted">{t('opsFix.cashbook.day')}</span>
            <Input className="w-auto" {...wibDay.inputProps} />
          </label>
        </div>
      </div>

      {cashDay.loading ? (
        <Skeleton className="h-64 w-full" testId="cash-day-loading" />
      ) : cashDay.error ? (
        <ErrorState message={cashDay.error} onRetry={cashDay.reload} />
      ) : (
        <>
          {/* Two across on a phone: four amounts in one row do not fit a 360px screen. */}
          <div className="grid grid-cols-2 gap-3">
            <StatCard
              label={t('opsFix.cashbook.cashIn')}
              amount={cashIn?.totalIdr ?? null}
              variant="in"
              lines={
                cashIn
                  ? [
                      named('opsFix.cashbook.counter', cashIn.counterIdr),
                      named('opsFix.cashbook.cod', cashIn.deliveryIdr),
                    ]
                  : []
              }
              href={reconHref}
              linkLabel={t('opsFix.cashbook.seeRecon')}
            />
            <StatCard
              label={t('opsFix.cashbook.nonCash')}
              amount={nonCash?.totalIdr ?? null}
              variant="in"
              lines={
                nonCash
                  ? [
                      named('opsFix.cashbook.qris', nonCash.qrisIdr),
                      named('opsFix.cashbook.transfer', nonCash.transferIdr),
                      // E-wallet and virtual account: shown only when a depot took any.
                      ...(nonCash.otherIdr > 0
                        ? [named('opsFix.cashbook.otherMethods', nonCash.otherIdr)]
                        : []),
                    ]
                  : []
              }
              href={reconHref}
              linkLabel={t('opsFix.cashbook.seeRecon')}
            />
            <StatCard
              label={t('opsFix.cashbook.outApproved')}
              amount={out?.totalIdr ?? null}
              variant="out"
              lines={
                out
                  ? [
                      named('opsFix.cashbook.fuel', out.fuelIdr),
                      named('opsFix.cashbook.kasbon', out.kasbonIdr),
                      named('opsFix.cashbook.otherOut', out.otherIdr),
                      // Courier ongkir is cash out of the till too (owner decision 2026-12-30),
                      // and is already inside the total the server sent.
                      ...(out.ongkirIdr === undefined
                        ? []
                        : [named('opsFix.cashbook.courierFee', out.ongkirIdr)]),
                    ]
                  : []
              }
              href="#rincian-keluar"
              linkLabel={t('opsFix.cashbook.seeOut')}
            />
            <StatCard
              label={t('opsFix.cashbook.net')}
              amount={figures.netIdr}
              variant="balance"
              lines={[t('opsFix.cashbook.netHint')]}
            />
          </div>

          {/* What the depot hands in. QRIS and transfers are already in the bank account, so
              they are in "Kas bersih" and not here. */}
          <Card className="flex items-center justify-between gap-3 border-2 border-brand-600 p-4" testId="cash-to-deposit">
            <div className="min-w-0">
              <p className="font-semibold">{t('opsFix.cashbook.toDeposit')}</p>
              <p className="text-xs text-[color:var(--text-muted)]">{t('opsFix.cashbook.toDepositHint')}</p>
            </div>
            <span className="shrink-0 text-xl font-extrabold tabular-nums">
              {figures.cashToDepositIdr === null ? DASH : <Money amount={figures.cashToDepositIdr} />}
            </span>
          </Card>

          {partlyUnread && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-app px-3 py-2 text-sm"
              role="status"
            >
              <span>{t('opsFix.cashbook.unread')}</span>
              <Button variant="secondary" onClick={cashDay.reload}>
                {t('opsFix.cashbook.retry')}
              </Button>
            </div>
          )}

          <section id="rincian-keluar" className="flex scroll-mt-4 flex-col gap-2">
            <h2 className="text-sm font-semibold">{t('opsFix.cashbook.outDetail')}</h2>
            {out === null ? (
              <p className="text-sm text-[color:var(--text-muted)]">{DASH}</p>
            ) : out.items.length === 0 ? (
              <p className="text-sm text-[color:var(--text-muted)]">{t('opsFix.cashbook.outEmpty')}</p>
            ) : (
              <Card className="p-0">
                <ul className="m-0 flex list-none flex-col divide-y divide-[color:var(--border)] p-0">
                  {out.items.map((item) => (
                    <li key={`${item.kind}-${item.id}`} className="flex items-center gap-3 p-4">
                      <div className="min-w-0 flex-1">
                        <p className="break-words font-medium">{item.label}</p>
                        <p className="text-xs text-[color:var(--text-muted)]">
                          {/* An ongkir row has no moment: it is owed for the day. */}
                          {item.at ? timeFmt.format(new Date(item.at)) : DASH} · {t(OUT_KIND_LABEL[item.kind])}
                        </p>
                      </div>
                      <span className="shrink-0 text-sm font-semibold tabular-nums text-[color:var(--danger)]">
                        −<Money amount={item.amountIdr} />
                      </span>
                    </li>
                  ))}
                </ul>
              </Card>
            )}
            {(mayOpenClaims || mayOpenKasbon) && (
              <p className="flex flex-wrap gap-x-4 gap-y-1 text-[12.5px]">
                {mayOpenClaims && (
                  <Link href="/dashboard/expense-claims" className="font-semibold text-brand-600 hover:underline">
                    {t('opsFix.cashbook.seeClaims')}
                  </Link>
                )}
                {mayOpenKasbon && (
                  <Link href="/hr/loans/requests" className="font-semibold text-brand-600 hover:underline">
                    {t('opsFix.cashbook.seeKasbon')}
                  </Link>
                )}
              </p>
            )}
          </section>
        </>
      )}

      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">{t('opsFix.cashbook.notes')}</h2>
        <Button variant="secondary" onClick={() => setShowForm((v) => !v)}>
          <Plus size={16} weight="bold" />
          {t('opsFix.cashbook.record')}
        </Button>
      </div>
      {/* Owner decision 2026-12-30: a typed entry changes none of the figures above. Saying so
          is the point: somebody who thinks a note lowers what they hand in will write one. */}
      <p className="-mt-3 text-xs text-[color:var(--text-muted)]">{t('opsFix.cashbook.notesHint')}</p>

      {scopedId && <CashierLiabilities depotId={scopedId} />}

      {showForm && scopedId && (
        <CreateForm
          depotId={scopedId}
          onDone={() => {
            setShowForm(false);
            // A new entry is dated now: show the day it landed on.
            if (isToday) book.reload();
            else wibDay.reset();
          }}
        />
      )}

      <Sheet
        open={correcting !== null}
        onClose={() => {
          setCorrecting(null);
          setReason('');
          setCorrectError(null);
        }}
        title={t('opsFix.cashbook.correctTitle')}
      >
        <div className="flex flex-col gap-3 pb-2">
          {/* The original stays; this posts its opposite. Saying so is the point — an
              operator who thinks they are deleting a row will not write a useful reason. */}
          <p className="text-sm text-muted">{t('opsFix.cashbook.correctBody')}</p>
          {correcting && (
            <p className="rounded-lg border border-app px-3 py-2 text-sm">
              <span className="font-semibold">{correcting.label}</span>
              <span className="ml-2 tabular-nums text-muted">
                {correcting.direction === 'IN' ? '+' : '−'}
                <Money amount={correcting.amountIdr} />
              </span>
            </p>
          )}
          <Field label={t('opsFix.cashbook.reason')} htmlFor="cb-reason">
            <Input
              id="cb-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={t('opsFix.cashbook.reasonPlaceholder')}
            />
          </Field>
          <FormError message={correctError} />
          <Button onClick={submitCorrection} loading={correctBusy}>
            {t('opsFix.cashbook.correctConfirm')}
          </Button>
        </div>
      </Sheet>

      {book.loading ? (
        <Skeleton className="h-24 w-full" />
      ) : book.error ? (
        <ErrorState message={book.error} onRetry={book.reload} />
      ) : notes.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">{t('opsFix.cashbook.notesEmpty')}</p>
      ) : (
        <Card className="flex flex-col divide-y divide-[color:var(--border)] p-0">
          {notes.map((e) => {
            const isIn = e.direction === 'IN';
            const ArrowIcon: Icon = isIn ? ArrowDown : ArrowUp;
            /*
             * CA-2-22: a correction is possible on an ordinary entry, once.
             *
             * A reversal cannot itself be reversed — undoing one is recording the original
             * again — and an entry that has already been corrected is done. Both are refused
             * by the server too; hiding the button is the courtesy on top of the rule.
             */
            const corrected = notes.some((x) => x.reversesId === e.id);
            const canCorrect = !e.reversesId && !corrected;
            return (
              <div key={e.id} className="flex flex-wrap items-center gap-3 p-4 sm:flex-nowrap">
                <span
                  className={`flex size-9 shrink-0 items-center justify-center rounded-full ${
                    isIn
                      ? 'bg-[color:var(--success-bg)] text-[color:var(--success)]'
                      : 'bg-[color:var(--surface-soft)] text-[color:var(--danger)]'
                  }`}
                >
                  <ArrowIcon size={16} weight="bold" />
                </span>
                <div className="min-w-0 flex-1 basis-32 sm:basis-0">
                  <p className="font-medium">{e.label}</p>
                  <p className="text-xs text-[color:var(--text-muted)]">
                    {timeFmt.format(new Date(e.occurredAt))} · {e.category}
                  </p>
                </div>
                <span
                  className={`shrink-0 text-sm font-semibold tabular-nums ${
                    isIn ? 'text-[color:var(--success)]' : 'text-[color:var(--danger)]'
                  }`}
                >
                  {isIn ? '+' : '−'}
                  <Money amount={e.amountIdr} />
                </span>
                {canCorrect && (
                  <button
                    type="button"
                    onClick={() => setCorrecting(e)}
                    className="ml-auto shrink-0 rounded-lg border border-app px-2.5 py-1.5 text-xs font-bold text-muted transition-colors hover:border-brand-600 hover:text-brand-700"
                  >
                    {t('opsFix.cashbook.correct')}
                  </button>
                )}
              </div>
            );
          })}
        </Card>
      )}

      <div className="flex gap-3">
        <Button
          variant="secondary"
          className="flex-1"
          onClick={() => void exportBook('xlsx')}
          disabled={cashDay.data == null}
        >
          <Export size={16} weight="bold" />
          {t('opsFix.cashbook.exportExcel')}
        </Button>
        <Button
          variant="secondary"
          className="flex-1"
          onClick={() => exportBook('csv')}
          disabled={cashDay.data == null}
        >
          <Export size={16} weight="bold" />
          CSV
        </Button>
      </div>

      {/*
        "Tutup buku hari ini" used to sit here as a dead button beside the real one on the
        daily report. Two buttons for one irreversible action is how a depot closes the
        wrong date — and only the report page has the date picker, the "Buku ditutup"
        state and the late-entry warning that make the action safe to take.
      */}
      {/*
        The day is closed on the Closing screen now, for the depot and day this book shows. An
        account that reads the book and may not close a day (Finance, a supervisor) is still
        pointed at the daily report, which is where it can see whether the day is closed.
      */}
      <p className="text-center text-[12.5px] text-[color:var(--text-muted)]">
        {t('opsFix.cashbook.closeBookAt')}{' '}
        {can('dailyClose', customer?.role) ? (
          <Link
            href={`/dashboard/closing?${new URLSearchParams({ ...(scopedId ? { depot: scopedId } : {}), day }).toString()}`}
            className="font-semibold text-brand-600 hover:underline"
          >
            {t('closing.title')}
          </Link>
        ) : (
          <Link href="/dashboard/reports" className="font-semibold text-brand-600 hover:underline">
            {t('opsFix.cashbook.dailyReport')}
          </Link>
        )}
        .
      </p>
    </div>
  );
}

function Gate() {
  const { t } = useT();
  const { customer } = useAuth();
  if (!can('depotFinance', customer?.role)) {
    return (
      <CenterState title={t('opsFix.cashbook.gate')} icon={<Lock size={40} weight="fill" />}>
        {t('opsFix.cashbook.gateBody')}
      </CenterState>
    );
  }
  return <CashbookBody />;
}

export default function CashbookPage() {
  return (
    <RequireAuth>
      <Gate />
    </RequireAuth>
  );
}
