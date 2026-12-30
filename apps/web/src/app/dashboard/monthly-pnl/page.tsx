'use client';

import { ChartPieSlice, Lock, WarningCircle } from '@phosphor-icons/react';

import { useMemo, useState } from 'react';

import { RequireAuth } from '@/components/require-auth';
import { Badge, Card, CenterState, ErrorState, Skeleton } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { useDepot } from '@/lib/depot-context';
import { endpoints } from '@/lib/endpoints';
import { formatIDR } from '@/lib/format';
import { useT } from '@/lib/locale-context';
import { canViewDepotPnl } from '@/lib/roles';
import type { OperationalCogsUncoveredReason, OperationalMonthlyPnl } from '@/lib/types';
import { useAsync } from '@/lib/use-async';
import { recentMonthsWib } from '@/lib/wib';

/*
 * CA-2-63, two bugs in three lines.
 *
 * The month came from `toISOString()`, which is UTC — Jakarta is UTC+7, so between midnight
 * and 07:00 on the first of a month this asked for the PREVIOUS month's profit and loss
 * under a heading naming this one. And it was a module constant: frozen when the bundle
 * loaded, and computed on whichever machine rendered the page.
 *
 * The bigger one: there was no way to read any month but the current. A profit-and-loss
 * report you cannot look back through is not a report — on the first of the month it shows
 * a day of trading, and the month everybody actually wants to close the books on became
 * unreachable the moment it ended.
 */

const money = (value: number | null | undefined): string => (value == null ? '—' : formatIDR(value));

function MonthlyPnlBody() {
  const { t } = useT();
  const { selected, depots, scopedId } = useDepot();
  const depot = selected ?? depots.find((item) => item.id === scopedId) ?? null;
  // Twelve months back: a year is what a depot compares against, and it is one <select>.
  const months = useMemo(() => recentMonthsWib(12), []);
  const [monthKey, setMonthKey] = useState(months[0]!.key);
  const monthLabel = months.find((m) => m.key === monthKey)?.label ?? monthKey;
  const report = useAsync<OperationalMonthlyPnl | null>(
    () =>
      depot
        ? api.get(endpoints.dashboard.monthlyPnl(depot.id, monthKey), true)
        : Promise.resolve(null),
    [depot?.id, monthKey],
  );

  if (!depot && !report.loading) {
    return <CenterState title={t('mgrFix.pnl.noDepot')}>{t('mgrFix.pnl.noDepotBody')}</CenterState>;
  }

  return (
    <div className="mx-auto flex max-w-xl flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3 sm:flex-nowrap">
        <div className="flex items-center gap-2">
          <ChartPieSlice size={24} weight="fill" className="text-brand-500" />
          <div>
            <h1 className="text-2xl font-bold">{t('mgrFix.pnl.title')}</h1>
            <p className="text-sm text-muted">
              {t('mgrFix.pnl.subtitle', { depot: depot?.name ?? '', month: monthLabel })}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 sm:flex-col sm:items-end">
          <Badge tone="brand">{t('mgrFix.pnl.operational')}</Badge>
          <select
            value={monthKey}
            onChange={(e) => setMonthKey(e.target.value)}
            aria-label={t('mgrFix.pnl.monthLabel')}
            className="surface-elevated rounded-lg border border-app px-3 py-2 text-sm focus:outline focus:outline-2 focus:outline-brand-600"
          >
            {months.map((m) => (
              <option key={m.key} value={m.key}>
                {m.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {report.loading ? (
        <Skeleton className="h-80 w-full" />
      ) : report.error ? (
        <ErrorState message={report.error} onRetry={report.reload} />
      ) : report.data ? (
        <PnlReport data={report.data} />
      ) : null}
    </div>
  );
}

/** HPP is the one depot-service term in laba bersih; cash-out coverage no longer is. */
const cogsStatus = (data: OperationalMonthlyPnl): 'ok' | 'partial' | 'unavailable' =>
  data.costCoverage === null ? 'unavailable' : data.costCoverage.status === 'partial' ? 'partial' : 'ok';

function PnlReport({ data }: { data: OperationalMonthlyPnl }) {
  const { t } = useT();
  // `?? 'unavailable'`: a response from the previous dashboard image (deploy skew, or a
  // rollback of that one service) has no payroll/payout/refunds source, and no figure for them.
  const s = {
    ...data.sources,
    payroll: data.sources.payroll ?? 'unavailable',
    payout: data.sources.payout ?? 'unavailable',
    refunds: data.sources.refunds ?? 'unavailable',
  };
  // Not read on purpose for a reader without payrollRead: neither "partial" nor "unavailable".
  const payHidden = data.payVisible === false;
  const partial =
    s.order === 'unavailable' ||
    cogsStatus(data) !== 'ok' ||
    (!payHidden && s.payroll !== 'ok') ||
    s.payout === 'unavailable' ||
    s.refunds === 'unavailable';

  return (
    <>
      {partial && (
        <div
          className="flex gap-2 rounded-xl bg-[color:var(--warning-bg)] p-3 text-sm text-[color:var(--warning)]"
          role="status"
        >
          <WarningCircle size={20} weight="fill" className="shrink-0" />
          <span>{t('mgrFix.pnl.partial')}</span>
        </div>
      )}

      {payHidden ? (
        <p className="rounded-xl bg-[color:var(--surface-muted)] px-4 py-3 text-sm text-muted" role="note">
          {t('mgrFix.pnl.payHidden')}
        </p>
      ) : (
        <div className="grid grid-cols-2 gap-3">
          <Card elevated className="flex flex-col gap-1 bg-brand-700 p-4 text-on-brand">
            <p className="text-xs font-medium uppercase tracking-wide text-on-brand/70">
              {t('mgrFix.pnl.netProfit')}
            </p>
            <p className="text-2xl font-bold tabular-nums">{money(data.netProfitIdr)}</p>
          </Card>
          <Card className="flex flex-col gap-1 p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-muted">
              {t('mgrFix.pnl.netMargin')}
            </p>
            <p className="text-2xl font-bold tabular-nums">
              {data.netMarginPct == null ? '—' : `${data.netMarginPct.toLocaleString('id-ID')}%`}
            </p>
          </Card>
        </div>
      )}

      <Card className="flex flex-col px-5 py-2">
        <PnlLine label={t('mgrFix.pnl.revenue')} value={data.revenueIdr} bold border />
        <PnlLine label={t('mgrFix.pnl.cogs')} value={data.cogsIdr} negative indent border />
        <PnlLine label={t('mgrFix.pnl.grossProfit')} value={data.grossProfitIdr} bold border />
        {!payHidden && (
          <PnlLine label={t('mgrFix.pnl.payroll')} value={data.payrollIdr} negative indent border />
        )}
        <PnlLine
          label={t('mgrFix.pnl.courierCommission')}
          value={data.courierCommissionIdr}
          negative
          indent
          border
        />
        <PnlLine
          label={t('mgrFix.pnl.expenseClaims')}
          value={data.expenseClaimIdr}
          negative
          indent
          border
        />
        <PnlLine label={t('mgrFix.pnl.refunds')} value={data.refundIdr} negative indent border />
        {!payHidden && data.fixedCostStatus && (
          <>
            <PnlLine label={t('mgrFix.pnl.fixedCosts')} value={data.fixedCostIdr ?? null} negative indent border />
            {data.fixedCostStatus === 'unavailable' && (
              <p className="pb-2 text-xs text-[color:var(--warning)]">{t('mgrFix.pnl.fixedUnavailable')}</p>
            )}
            {data.fixedCostStatus === 'not_entered' && (
              <p className="pb-2 text-xs text-muted">{t('mgrFix.pnl.fixedNotEntered')}</p>
            )}
          </>
        )}
        {!payHidden && (
          <PnlLine label={t('mgrFix.pnl.netProfit')} value={data.netProfitIdr} bold brand />
        )}
      </Card>

      <SourceCard data={data} payHidden={payHidden} />
      {data.costCoverage?.status === 'partial' && <CoverageCard data={data} />}

      <p className="rounded-xl bg-[color:var(--surface-muted)] px-4 py-3 text-xs text-muted">
        {t('mgrFix.pnl.formula')} {t('mgrFix.pnl.disclaimer')}
      </p>
    </>
  );
}

function SourceCard({ data, payHidden }: { data: OperationalMonthlyPnl; payHidden: boolean }) {
  const { t } = useT();
  return (
    <Card className="space-y-3 p-4">
      <h2 className="text-sm font-bold">{t('mgrFix.pnl.sources')}</h2>
      <SourceRow label={t('mgrFix.pnl.orderSource')} status={data.sources.order} />
      <SourceRow label={t('mgrFix.pnl.costSource')} status={cogsStatus(data)} />
      {!payHidden && (
        <SourceRow label={t('mgrFix.pnl.payrollSource')} status={data.sources.payroll ?? 'unavailable'} />
      )}
      <SourceRow label={t('mgrFix.pnl.payoutSource')} status={data.sources.payout ?? 'unavailable'} />
      <SourceRow label={t('mgrFix.pnl.refundSource')} status={data.sources.refunds ?? 'unavailable'} />
    </Card>
  );
}

function SourceRow({
  label,
  status,
}: {
  label: string;
  status: 'ok' | 'partial' | 'pending' | 'unavailable';
}) {
  const { t } = useT();
  const tone = status === 'ok' ? 'success' : status === 'unavailable' ? 'danger' : 'warning';
  return (
    <div className="flex items-center justify-between gap-3 text-sm">
      <span>{label}</span>
      <Badge tone={tone}>{t(`mgrFix.pnl.status.${status}`)}</Badge>
    </div>
  );
}

function CoverageCard({ data }: { data: OperationalMonthlyPnl }) {
  const { t } = useT();
  const coverage = data.costCoverage!;
  const percent =
    coverage.totalUnits === 0
      ? 100
      : Math.round((coverage.coveredUnits / coverage.totalUnits) * 100);
  return (
    <Card className="space-y-3 p-4">
      <div>
        <h2 className="text-sm font-bold">{t('mgrFix.pnl.coverage')}</h2>
        <p className="text-xs text-muted">
          {t('mgrFix.pnl.coverageSummary', {
            covered: coverage.coveredUnits,
            total: coverage.totalUnits,
            percent,
          })}
        </p>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-[color:var(--surface-muted)]">
        <div className="h-full bg-brand-500" style={{ width: `${percent}%` }} />
      </div>
      <p className="text-sm">
        {t('mgrFix.pnl.coveredCogs')}:{' '}
        <strong className="tabular-nums">{money(data.coveredCogsIdr)}</strong>
      </p>
      <ul className="space-y-2">
        {coverage.uncoveredItems.map((item) => (
          <li
            key={`${item.itemId}-${item.reason}`}
            className="rounded-lg bg-[color:var(--surface-muted)] p-3 text-xs"
          >
            <p className="font-semibold">
              {item.label} · {t('mgrFix.pnl.units', { n: item.units })}
            </p>
            <p className="text-muted">{reasonLabel(item.reason, t)}</p>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function reasonLabel(reason: OperationalCogsUncoveredReason, t: (key: string) => string): string {
  return t(`mgrFix.pnl.reason.${reason}`);
}

function PnlLine({
  label,
  value,
  bold,
  indent,
  border,
  negative,
  brand,
}: {
  label: string;
  value: number | null;
  bold?: boolean;
  indent?: boolean;
  border?: boolean;
  negative?: boolean;
  brand?: boolean;
}) {
  const valueColor = brand ? 'text-brand-700' : negative ? 'text-[color:var(--danger)]' : '';
  const display = value === null ? '—' : `${negative ? '−' : ''}${formatIDR(value)}`;
  return (
    <div
      className={`flex items-center justify-between gap-3 py-2.5 ${border ? 'border-b border-[color:var(--border)]' : ''}`}
    >
      <span className={`text-sm ${bold ? 'font-bold' : 'text-muted'} ${indent ? 'pl-3' : ''}`}>
        {label}
      </span>
      <span
        className={`text-sm font-semibold tabular-nums ${bold ? 'font-bold' : ''} ${valueColor}`}
      >
        {display}
      </span>
    </div>
  );
}

function Gate() {
  const { t } = useT();
  const { customer } = useAuth();
  if (!canViewDepotPnl(customer?.role)) {
    return (
      <CenterState title={t('mgrFix.pnl.gate')} icon={<Lock size={40} weight="fill" />}>
        {t('mgrFix.pnl.gateBody')}
      </CenterState>
    );
  }
  return <MonthlyPnlBody />;
}

export default function MonthlyPnlPage() {
  return (
    <RequireAuth>
      <Gate />
    </RequireAuth>
  );
}
