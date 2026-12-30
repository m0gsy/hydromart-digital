'use client';

import { useState } from 'react';

import { Button, Card, ErrorState, Field, Input, Skeleton, Toggle } from '@/components/ui';
import { useToast } from '@/components/toast';
import { api, ApiError } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { useT } from '@/lib/locale-context';
import { useAsync } from '@/lib/use-async';
import type { TaxSettings } from '@/lib/types';

/**
 * Tax and invoice identity: the network's (/hq/tax), or with a `depotId` one depot's own, for its franchise owner. A
 * depot that has none is sold under the network's, so the form then starts from those rates with an empty identity: the
 * company that gets printed must be the owner's, not head office's by accident.
 */
export function TaxSettingsCard({ depotId }: { depotId?: string }) {
  const { t } = useT();
  const { toast } = useToast();
  const loaded = useAsync<TaxSettings>(() => api.get(endpoints.tax.get(depotId), true), [depotId]);
  const [form, setForm] = useState<TaxSettings | null>(null);
  const [busy, setBusy] = useState(false);

  if (loaded.loading) return <Skeleton className="h-96 w-full" />;
  if (loaded.error) return <ErrorState message={t('hq.tax.loadError')} onRetry={loaded.reload} />;

  const stored = loaded.data!;
  const usesNetwork = !!depotId && !(form ?? stored).depotId;
  // Seed the editable form from the loaded settings once.
  const current =
    form ??
    (usesNetwork ? { ...stored, companyName: '', npwp: '', address: '', updatedAt: null } : stored);
  const set = <K extends keyof TaxSettings>(k: K, v: TaxSettings[K]) =>
    setForm({ ...current, [k]: v });

  async function save() {
    setBusy(true);
    try {
      const saved = await api.put<TaxSettings>(
        endpoints.tax.update(depotId),
        {
          ppnPercent: current.ppnPercent,
          priceIncludesTax: current.priceIncludesTax,
          invoiceFormat: current.invoiceFormat,
          companyName: current.companyName,
          npwp: current.npwp,
          address: current.address,
          // CA-2-53: the version this edit started from. The server refuses the write
          // (409) if the stored row has moved since, instead of overwriting whoever
          // saved in between.
          seenUpdatedAt: current.updatedAt ?? undefined,
        },
        true,
      );
      setForm(saved);
      toast(t('hq.tax.saved'), 'success');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'STALE_WRITE') {
        // Drop the draft: keeping it would let the next save overwrite the other
        // admin's change with the same stale values that were just refused.
        setForm(null);
        loaded.reload();
        toast(t('hq.common.staleWrite'), 'error');
        return;
      }
      toast(err instanceof ApiError ? err.message : t('hq.tax.saveError'), 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="flex flex-col gap-4 p-5">
      {usesNetwork && (
        <p className="rounded-xl bg-[color:var(--surface-soft)] px-4 py-3 text-sm text-muted">
          {t('dashC.ownDepot.taxFollowsNetwork')}
        </p>
      )}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label={t('hq.tax.ppn')} htmlFor="ppn">
          <Input
            id="ppn"
            inputMode="numeric"
            value={String(current.ppnPercent)}
            onChange={(e) => set('ppnPercent', Number(e.target.value) || 0)}
          />
        </Field>
        <Field label={t('hq.tax.format')} htmlFor="fmt" hint={t('hq.tax.formatHint')}>
          <Input id="fmt" value={current.invoiceFormat} onChange={(e) => set('invoiceFormat', e.target.value)} />
        </Field>
      </div>

      <div className="flex items-center justify-between gap-4 rounded-xl border border-app p-4">
        <div className="min-w-0">
          <p className="text-sm font-semibold">{t('hq.tax.includes')}</p>
          <p className="text-xs text-muted">{t('hq.tax.includesBody')}</p>
        </div>
        <Toggle on={current.priceIncludesTax} onChange={(v) => set('priceIncludesTax', v)} label={t('hq.tax.includes')} />
      </div>

      <Field label={t('hq.tax.company')} htmlFor="co">
        <Input id="co" value={current.companyName} onChange={(e) => set('companyName', e.target.value)} />
      </Field>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label={t('hq.tax.npwp')} htmlFor="npwp">
          <Input id="npwp" value={current.npwp} onChange={(e) => set('npwp', e.target.value)} />
        </Field>
        <Field label={t('hq.tax.address')} htmlFor="addr">
          <Input id="addr" value={current.address} onChange={(e) => set('address', e.target.value)} />
        </Field>
      </div>

      <div className="flex justify-end">
        <Button onClick={save} loading={busy}>{t('hq.tax.save')}</Button>
      </div>
    </Card>
  );
}
