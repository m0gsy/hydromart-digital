'use client';

import { Drop, Info, Lock, Warning } from '@phosphor-icons/react';
import { useT } from '@/lib/locale-context';

import { RequireAuth } from '@/components/require-auth';
import { Card, CenterState, ErrorState, Skeleton } from '@/components/ui';
import { api } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { useAuth } from '@/lib/auth-context';
import { useDepot } from '@/lib/depot-context';
import { formatIDR } from '@/lib/format';
import { canViewManagedDepot } from '@/lib/roles';
import { useAsync } from '@/lib/use-async';
import { BUSINESS_TZ, monthRangeWib } from '@/lib/wib';
import type { InventoryWastageSummary } from '@/lib/types';

// Read at render, not at import: the Ops app stays open for days, and a month frozen when the page
// was first loaded keeps reporting last month after the 1st.
const monthLabel = (): string =>
  new Intl.DateTimeFormat('id-ID', { month: 'long', year: 'numeric', timeZone: BUSINESS_TZ }).format(
    new Date(),
  );

function WastageBody() {
  const { t } = useT();
  const { selected, depots, scopedId } = useDepot();
  const depot = selected ?? depots.find((d) => d.id === scopedId) ?? depots[0] ?? null;
  const depotName = depot?.name ?? t('opsFix.wastage.allDepots');
  // Current business-calendar month window [first, first-of-next).
  const { from: MONTH_FROM, to: MONTH_TO } = monthRangeWib();

  const summary = useAsync<InventoryWastageSummary | null>(
    () =>
      depot
        ? api.get(endpoints.inventory.wastage(depot.id, { from: MONTH_FROM, to: MONTH_TO }), true)
        : Promise.resolve(null),
    [depot?.id],
  );

  const data = summary.data;
  const items = data?.byItem ?? [];
  const totalUnits = items.reduce((s, b) => s + b.qty, 0);

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-5">
      <div className="flex items-center gap-2">
        <Warning size={24} weight="fill" className="text-brand-500" />
        <div>
          <h1 className="text-2xl font-bold">{t('hrFix.wastage.title')}</h1>
          <p className="text-sm text-[color:var(--text-muted)]">
            {depotName} · {monthLabel()} · {t('hrFix.wastage.fromAdjustment')}
          </p>
        </div>
      </div>

      {summary.loading ? (
        <Skeleton className="h-64 w-full" />
      ) : summary.error ? (
        <ErrorState message={summary.error} onRetry={summary.reload} />
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Card className="flex flex-col gap-1 p-5">
              <span className="text-xs text-[color:var(--text-muted)]">{t('hrFix.wastage.value')}</span>
              <span className="text-3xl font-bold tabular-nums text-[color:var(--danger)]">
                {data?.totalLossIdr != null ? formatIDR(data.totalLossIdr) : '—'}
              </span>
              <span className="text-xs text-[color:var(--text-muted)]">
                {data?.totalLossIdr != null ? t('opsFix.wastage.pricedItems') : t('opsFix.wastage.noSalePrice')}
              </span>
            </Card>
            <Card className="flex flex-col gap-1 p-5">
              <span className="text-xs text-[color:var(--text-muted)]">{t('hrFix.wastage.units')}</span>
              <span className="text-3xl font-bold tabular-nums">{totalUnits.toLocaleString('id-ID')}</span>
              <span className="text-xs text-[color:var(--text-muted)]">{t('hrFix.wastage.itemKinds', { count: items.length })}</span>
            </Card>
          </div>

          <Card className="flex flex-col gap-1 p-5">
            <h2 className="mb-2 flex items-center gap-2 font-semibold">
              <Drop size={18} weight="fill" className="text-brand-500" />
              {t('hrFix.wastage.details')}
            </h2>
            {items.length === 0 ? (
              <p className="py-3 text-sm text-[color:var(--text-muted)]">{t('hrFix.wastage.empty')}</p>
            ) : (
              <ul className="divide-y divide-[color:var(--border)]">
                {items.map((b) => (
                  <li key={b.label} className="flex items-center gap-3 py-3">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium">{b.label}</p>
                      <p className="text-xs text-[color:var(--text-muted)]">
                        {b.qty.toLocaleString('id-ID')} unit
                      </p>
                    </div>
                    <span className="shrink-0 font-bold tabular-nums text-[color:var(--danger)]">
                      {b.lossIdr != null ? `−${formatIDR(b.lossIdr)}` : '—'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </>
      )}

      <Card className="flex items-start gap-3 bg-brand-50 p-4">
        <Info size={22} weight="fill" className="mt-0.5 shrink-0 text-brand-700" />
        <p className="text-[12.5px] text-brand-800/80">
          {t('hrFix.wastage.sourceHintBefore')}{' '}
          <strong>ADJUSTMENT</strong>{t('hrFix.wastage.sourceHint')}</p>
      </Card>
    </div>
  );
}

function Gate() {
  const { t } = useT();
  const { customer } = useAuth();
  if (!canViewManagedDepot(customer?.role)) {
    return (
      <CenterState title={t('hrFix.wastage.managerOnly')} icon={<Lock size={40} weight="fill" />}>
        {t('hrFix.wastage.gateBody2')}
      </CenterState>
    );
  }
  return <WastageBody />;
}

export default function WastagePage() {
  return (
    <RequireAuth>
      <Gate />
    </RequireAuth>
  );
}
