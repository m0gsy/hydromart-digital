'use client';

import { Info, Lock, Sparkle } from '@phosphor-icons/react';

import { RequireAuth } from '@/components/require-auth';
import { Card, CenterState, ErrorState, Skeleton } from '@/components/ui';
import { api } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { useAuth } from '@/lib/auth-context';
import { useDepot } from '@/lib/depot-context';
import { useT } from '@/lib/locale-context';
import { can } from '@/lib/roles';
import { useAsync } from '@/lib/use-async';
import type { Recommendation } from '@/lib/types';

// The two tiles that used to sit above the trending list ("4.820 ditampilkan", "26%
// uptake") were invented numbers: recommendation-service has trending products and a
// heuristic score, and no shown/uptake telemetry of any kind. A made-up conversion rate is
// worse than an empty strip — somebody plans against it.

function RecommendationsBody() {
  const { t } = useT();
  const { scopedId, selected, depots, ready } = useDepot();
  // REAL — depot-scoped trending products from recommendation-service.
  const trending = useAsync<Recommendation[]>(
    () => (scopedId ? api.get(endpoints.recommendations.depotTrending({ depotId: scopedId, limit: 6 }), true) : Promise.resolve([])),
    [scopedId],
  );

  const scopedDepot = selected ?? depots.find((d) => d.id === scopedId) ?? null;
  const items = trending.data ?? [];

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-5">
      <div className="flex items-center gap-2">
        <Sparkle size={24} weight="fill" className="text-brand-500" />
        <div>
          <h1 className="text-2xl font-bold">{t('dashC.recommendations.heading')}</h1>
          <p className="text-sm text-[color:var(--text-muted)]">
            {scopedDepot ? `${scopedDepot.name} · ` : ''}{t('dashC.recommendations.subtitle')}
          </p>
        </div>
      </div>

      <Card className="flex flex-col gap-1 p-5">
        <h2 className="mb-2 font-semibold">{t('dashC.recommendations.topTitle')}</h2>
        {ready && depots.length === 0 ? (
          <CenterState title={t('dashC.recommendations.noDepotTitle')} icon={<Sparkle size={40} weight="fill" />}>
            {t('dashC.recommendations.noDepotBody')}
          </CenterState>
        ) : trending.loading ? (
          <Skeleton className="h-40 w-full" />
        ) : trending.error ? (
          <ErrorState message={trending.error} onRetry={trending.reload} />
        ) : items.length === 0 ? (
          <CenterState title={t('dashC.recommendations.noTrendTitle')} icon={<Sparkle size={40} weight="fill" />}>
            {t('dashC.recommendations.noTrendBody')}
          </CenterState>
        ) : (
          <ul className="divide-y divide-[color:var(--border)]">
            {items.map((r, i) => (
              <li key={r.productId} className="flex items-center gap-3 py-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand-50 text-sm font-bold tabular-nums text-brand-600">
                  {i + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{r.name}</p>
                  <p className="text-xs text-[color:var(--text-muted)]">
                    {t('dashC.recommendations.skuUnit', { sku: r.sku, unit: r.unit })}
                  </p>
                </div>
                {/* REAL — units sold in the window, from recommendation-service. */}
                <span className="shrink-0 font-bold tabular-nums text-[color:var(--success)]">
                  {Math.round(r.score ?? 0)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card className="flex items-start gap-3 bg-brand-50 p-4">
        <Info size={22} weight="fill" className="mt-0.5 shrink-0 text-brand-700" />
        <p className="text-[12.5px] text-brand-800/80">
          {t('dashC.recommendations.info')}
        </p>
      </Card>
    </div>
  );
}

function Gate() {
  const { t } = useT();
  const { customer } = useAuth();
  if (!can('depotAdmin', customer?.role)) {
    return (
      <CenterState title={t('dashC.recommendations.gateTitle')} icon={<Lock size={40} weight="fill" />}>
        {t('dashC.recommendations.gateBody')}
      </CenterState>
    );
  }
  return <RecommendationsBody />;
}

export default function RecommendationsPage() {
  return (
    <RequireAuth>
      <Gate />
    </RequireAuth>
  );
}
