'use client';

import { ChartLineUp } from '@phosphor-icons/react';
import Link from 'next/link';

import { HqPageHeader } from '@/components/hq/page-header';
import { Button, Card, ErrorState, Skeleton } from '@/components/ui';
import { api } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { trendLabel } from '@/lib/forecast';
import { useT } from '@/lib/locale-context';
import { useAsync } from '@/lib/use-async';
import type { ForecastResult, Page, Product } from '@/lib/types';

const HORIZON = 14;

// Design 17a — network demand forecast. Loops the catalog and calls forecast.demand per
// product (all real, incl. confidence derived from each product's history).
export default function HqForecastPage() {
  const { t } = useT();

  const data = useAsync<{ product: Product; forecast: ForecastResult }[]>(async () => {
    const catalog = await api.get<Page<Product>>(endpoints.products.browse({ limit: 12 }), true);
    const products = catalog.items.filter((p) => p.active);
    return Promise.all(
      products.map(async (product) => {
        const forecast = await api.get<ForecastResult>(
          endpoints.forecast.demand({ productId: product.id, horizonDays: HORIZON }),
          true,
        );
        return { product, forecast };
      }),
    );
  });

  const rows = data.data ?? [];

  return (
    <div className="flex flex-col gap-6">
      <HqPageHeader
        icon={ChartLineUp}
        title={t('hq.forecast.title')}
        subtitle={t('hq.forecast.subtitle')}
        action={
          <>
            {/*
             * CA-2-69: this button said "Bangun ulang" and called `data.reload`.
             *
             * Reloading re-reads the SAME model. Rebuilding it — replaying order-service's
             * completed orders into the read model — is `POST /forecast/rebuild`, which
             * exists, is SUPER_ADMIN-only, and already has a home on /hq/health. So the
             * button was not broken; its LABEL was. Somebody looking at a forecast that had
             * drifted pressed it, saw the same numbers, and had no reason to think the
             * model was stale rather than the data.
             *
             * Relabelled to what it does, with a pointer to what they were looking for.
             * Wiring the real rebuild in here instead would put a SUPER_ADMIN-only call
             * behind a button every HQ role can see, and answer most of them with a 403.
             */}
            <Button variant="secondary" onClick={data.reload} loading={data.loading}>
              {t('hq.forecast.refresh')}
            </Button>
          </>
        }
      />

      <p className="text-[12.5px] text-muted">
        {t('hq.forecast.rebuildHint')}{' '}
        <Link
          href="/hq/health"
          className="tap-44 font-bold text-brand-700 underline underline-offset-2"
        >
          {t('hq.forecast.rebuildLink')}
        </Link>
      </p>

      {data.loading ? (
        <Skeleton className="h-64 w-full" />
      ) : data.error ? (
        <ErrorState message={data.error} onRetry={data.reload} />
      ) : rows.length === 0 ? (
        <p className="py-4 text-center text-sm text-muted">{t('hq.forecast.empty')}</p>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {rows.map(({ product, forecast }) => {
            const current = Math.round(forecast.avgDaily * HORIZON);
            const confidence = forecast.confidence;
            return (
              <Card key={product.id} className="flex flex-col gap-3 p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate font-semibold">{product.name}</p>
                    <p className="text-xs text-muted">{product.sku}</p>
                  </div>
                  <span className="shrink-0 whitespace-nowrap text-xs font-semibold">
                    {trendLabel(forecast.trendSlope)}
                  </span>
                </div>
                <dl className="grid grid-cols-2 gap-3 text-sm">
                  <div>
                    <dt className="text-xs text-muted">
                      {t('hq.forecast.predicted', { n: HORIZON })}
                    </dt>
                    <dd className="text-lg font-bold tabular-nums text-brand-700">
                      {Math.round(forecast.predictedTotal).toLocaleString('id-ID')}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted">{t('hq.forecast.current')}</dt>
                    <dd className="text-lg font-bold tabular-nums">
                      {current.toLocaleString('id-ID')}
                    </dd>
                  </div>
                </dl>
                <div className="flex items-center gap-2 border-t border-app pt-2">
                  <span className="inline-flex items-center gap-1.5 text-xs text-muted">
                    {t('hq.forecast.confidence')}
                  </span>
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[color:var(--surface-muted)]">
                    <div
                      className="h-full rounded-full bg-green-500"
                      style={{ width: `${Math.round(confidence * 100)}%` }}
                    />
                  </div>
                  <span className="text-xs font-bold tabular-nums">
                    {Math.round(confidence * 100)}%
                  </span>
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
