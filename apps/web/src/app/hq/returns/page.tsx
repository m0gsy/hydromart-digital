'use client';

import { Recycle } from '@phosphor-icons/react';

import { HqPageHeader } from '@/components/hq/page-header';
import { Card, ErrorState, Money, Skeleton } from '@/components/ui';
import { api } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { useT } from '@/lib/locale-context';
import { useAsync } from '@/lib/use-async';
import type {
  DepotAdmin,
  GallonIssueSummary,
  GallonOutstanding,
  GallonReturnSummary,
  Page,
} from '@/lib/types';

interface ReturnRow {
  depot: DepotAdmin;
  circulating: number;
  deposit: number;
}

// Design 16b — empty-gallon returns network-wide. Per depot: outstanding gallons
// (issued − returned) and deposit still held (issue deposit − refunded). All real.
export default function HqReturnsPage() {
  const { t } = useT();

  const data = useAsync<{ rows: ReturnRow[]; unreadable: string[] }>(async () => {
    const list = await api.getCached<Page<DepotAdmin>>(
      endpoints.depots.manage({ limit: 100 }),
      true,
    );
    const depots = list.items.filter((d) => d.active);
    /*
     * One grouped call answers for every depot, where the per-depot reads below are two
     * requests each — a hundred for a fifty-depot network, 8s to settle with eighty-six depots
     * in measurement. The grouped rollup is the one the compare and reconciliation screens
     * already read; a depot with no gallons on either ledger simply has no row, which is zero.
     * The fan-out stays as the FALLBACK, because it is what lets one unreadable depot cost one
     * row instead of the page (CA-2-69).
     */
    try {
      const network = await api.get<GallonOutstanding[]>(endpoints.gallonNetwork.outstanding, true);
      const byDepot = new Map(network.map((r) => [r.depotId, r]));
      return {
        rows: depots.map((depot) => ({
          depot,
          circulating: byDepot.get(depot.id)?.outstanding ?? 0,
          deposit: byDepot.get(depot.id)?.netDeposit ?? 0,
        })),
        unreadable: [] as string[],
      };
    } catch {
      /* fall through to the per-depot reads */
    }
    /*
     * CA-2-69: one depot that cannot be read must not blank the other thirty-nine.
     *
     * `Promise.all` rejects on the first failure, so a single slow or unreachable depot
     * turned this whole page into an error state — a network view that disappears exactly
     * when part of the network is in trouble.
     *
     * The depots that DID answer are shown, and the ones that did not are named. Quietly
     * rendering fewer rows would be worse than the error it replaces: the totals under the
     * table would be short by an unknown amount and read as a healthier network.
     */
    const settled = await Promise.allSettled(
      depots.map(async (depot) => {
        const [ret, iss] = await Promise.all([
          api.get<GallonReturnSummary>(endpoints.returns.summary(depot.id), true),
          api.get<GallonIssueSummary>(endpoints.gallonIssues.summary(depot.id), true),
        ]);
        return {
          depot,
          circulating: Math.max(0, iss.gallons - ret.gallons),
          deposit: Math.max(0, iss.depositHeld - ret.depositRefunded),
        };
      }),
    );
    const rows = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    const unreadable = depots
      .filter((_d, i) => settled[i]!.status === 'rejected')
      .map((d) => d.name);
    return { rows, unreadable };
  });

  const rows = data.data?.rows ?? [];
  const unreadable = data.data?.unreadable ?? [];
  const totalCirculating = rows.reduce((n, r) => n + r.circulating, 0);
  const totalDeposit = rows.reduce((n, r) => n + r.deposit, 0);

  return (
    <div className="flex flex-col gap-6">
      <HqPageHeader
        icon={Recycle}
        title={t('hq.returns.title')}
        subtitle={t('hq.returns.subtitle')}
      />

      {unreadable.length > 0 && (
        <p
          className="rounded-xl border border-app bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800"
          role="status"
        >
          {t('hq.returns.partial', { depots: unreadable.join(', ') })}
        </p>
      )}

      {data.loading ? (
        <Skeleton className="h-64 w-full" />
      ) : data.error ? (
        <ErrorState message={data.error} onRetry={data.reload} />
      ) : rows.length === 0 ? (
        <p className="py-4 text-center text-sm text-muted">{t('hq.returns.empty')}</p>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Card className="flex flex-col gap-1 p-4">
              <p className="text-xs font-medium uppercase tracking-wide text-muted">
                {t('hq.returns.totalCirculating')}
              </p>
              <p className="text-2xl font-bold tabular-nums">{totalCirculating}</p>
            </Card>
            <Card className="flex flex-col gap-1 p-4">
              <p className="text-xs font-medium uppercase tracking-wide text-muted">
                {t('hq.returns.totalDeposit')}
              </p>
              <Money amount={totalDeposit} className="text-2xl font-bold" />
            </Card>
          </div>

          <Card className="overflow-x-auto p-0">
            <table className="w-full min-w-[440px] text-sm">
              <thead>
                <tr className="border-b border-app text-left text-xs uppercase tracking-wide text-muted">
                  <th className="px-4 py-3 font-medium">{t('hq.returns.depot')}</th>
                  <th className="px-4 py-3 text-right font-medium">
                    {t('hq.returns.circulating')}
                  </th>
                  <th className="px-4 py-3 text-right font-medium">{t('hq.returns.deposit')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[color:var(--border)]">
                {rows.map((r) => (
                  <tr key={r.depot.id}>
                    <td className="px-4 py-3">
                      <span className="font-medium">{r.depot.name}</span>
                      <span className="ml-2 font-mono text-xs text-muted">{r.depot.code}</span>
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">{r.circulating}</td>
                    <td className="px-4 py-3 text-right tabular-nums">
                      <Money amount={r.deposit} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </>
      )}
    </div>
  );
}
