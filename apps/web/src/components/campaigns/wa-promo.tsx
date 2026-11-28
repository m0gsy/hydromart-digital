'use client';

import { useEffect, useState } from 'react';
import { WhatsappLogo } from '@phosphor-icons/react';

import { Badge, Button, Card, ErrorState, Field, Input, Skeleton } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { endpoints } from '@/lib/endpoints';
import { formatIDR } from '@/lib/format';
import { useT, useWaStrings } from '@/lib/locale-context';
import { canViewCampaigns } from '@/lib/roles';
import type { Page, Voucher, WaPreview, WaResults } from '@/lib/types';
import { useAsync } from '@/lib/use-async';

/**
 * HD-24: WhatsApp promo on number 1. Every piece here stays out of sight until `/whatsapp/status` says promo is on
 * (and while it loads or fails), and its strings come from the lazy `wa` chunk, not the shared dictionary.
 */
let marketingRead: Promise<boolean> | null = null;

/** One status read is shared by every promo piece; a failed read is forgotten so the next piece asks again. */
export function resetWaMarketingCache(): void {
  marketingRead = null;
}

export function useWaMarketing(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let alive = true;
    marketingRead ??= api
      .get<{ marketing?: boolean }>(endpoints.whatsapp.status, true)
      .then((s) => s.marketing === true)
      .catch(() => {
        marketingRead = null;
        return false;
      });
    void marketingRead.then((v) => alive && setOn(v));
    return () => {
      alive = false;
    };
  }, []);
  return on;
}

const EXCLUDED_KEYS = {
  NO_CONSENT: 'wa.mkt.excludedNoConsent',
  STOPPED: 'wa.mkt.excludedStopped',
  FREQUENCY: 'wa.mkt.excludedFrequency',
  NO_ACCOUNT: 'wa.mkt.excludedNoAccount',
} as const;

/** A draft promo: voucher, a preview of who may be contacted, then the draft. HQ approves it from the campaign list. */
export function WaPromoForm({ depotId, onCreated }: { depotId?: string; onCreated: () => void }) {
  const { t } = useT();
  const ready = useWaStrings();
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [preview, setPreview] = useState<WaPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // A picker for whoever may read vouchers; the typed code is validated by the server either way.
  const vouchers = useAsync<Voucher[]>(
    () =>
      api
        .get<Page<Voucher>>(endpoints.vouchers.browse(1, 100, { status: 'active' }), true)
        .then((p) => p.items)
        .catch(() => []),
    [],
  );
  if (!ready) return null;

  const run = async (fn: () => Promise<void>, fallback: string) => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t(fallback));
    } finally {
      setBusy(false);
    }
  };

  const loadPreview = () =>
    run(async () => {
      setPreview(await api.post<WaPreview>(endpoints.crm.previewWaCampaign, depotId ? { depotId } : {}, true));
    }, 'wa.mkt.previewError');

  const submit = () => {
    if (!name.trim()) return setError(t('wa.mkt.needName'));
    if (!code.trim()) return setError(t('wa.mkt.needVoucher'));
    return run(async () => {
      const body = { name: name.trim(), voucherCode: code.trim(), ...(depotId ? { depotId } : {}) };
      await api.post(depotId ? endpoints.crm.createDepotWaCampaign : endpoints.crm.createWaCampaign, body, true);
      setName('');
      setCode('');
      setPreview(null);
      setDone(t(depotId ? 'wa.mkt.submittedDepot' : 'wa.mkt.submittedHq'));
      onCreated();
    }, 'wa.mkt.submitError');
  };

  return (
    <Card className="flex flex-col gap-3 p-5" testId="wa-promo-form">
      <h2 className="flex items-center gap-2 text-base font-extrabold">
        <WhatsappLogo size={18} weight="fill" className="text-[#25D366]" />
        {t('wa.mkt.title')}
      </h2>
      <p className="text-xs text-muted">{t('wa.mkt.intro')}</p>
      <Field label={t('wa.mkt.nameLabel')} htmlFor="wa-name">
        <Input id="wa-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('wa.mkt.namePh')} />
      </Field>
      <Field label={t('wa.mkt.voucherLabel')} htmlFor="wa-voucher" hint={t('wa.mkt.voucherHint')}>
        <Input
          id="wa-voucher"
          list="wa-vouchers"
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase())}
          placeholder={t('wa.mkt.voucherPh')}
        />
        <datalist id="wa-vouchers">
          {(vouchers.data ?? []).map((v) => (
            <option key={v.id} value={v.code} />
          ))}
        </datalist>
      </Field>
      <Button variant="secondary" onClick={() => void loadPreview()} loading={busy}>
        {t('wa.mkt.preview')}
      </Button>
      {preview && (
        <div className="flex flex-col gap-1 rounded-xl border border-app p-3 text-sm" data-testid="wa-preview">
          <p className="font-semibold">{t('wa.mkt.eligible', { n: preview.eligible })}</p>
          <p className="text-xs text-muted">
            {t('wa.mkt.excludedTitle')}:{' '}
            {(Object.keys(EXCLUDED_KEYS) as (keyof typeof EXCLUDED_KEYS)[])
              .map((k) => t(EXCLUDED_KEYS[k], { n: preview.excluded[k] }))
              .join(', ')}
          </p>
          <p className="text-xs">
            {preview.estimatedCostIdr === null
              ? t('wa.mkt.noRate')
              : t('wa.mkt.cost', { n: formatIDR(preview.estimatedCostIdr) })}
          </p>
          <p className="text-xs text-muted">{t('wa.mkt.room', { n: preview.roomThisMonth })}</p>
        </div>
      )}
      {error && (
        <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
          {error}
        </p>
      )}
      {done && <p className="text-sm font-medium text-[color:var(--success)]">{done}</p>}
      <Button onClick={() => void submit()} loading={busy}>
        {t(depotId ? 'wa.mkt.submitDepot' : 'wa.mkt.submitHq')}
      </Button>
    </Card>
  );
}

/** A DRAFT WhatsApp campaign is a request: nothing leaves until a second HQ person presses Kirim. */
export function WaAwaiting() {
  const { t } = useT();
  const ready = useWaStrings();
  const marketing = useWaMarketing();
  return ready && marketing ? <Badge tone="warning">{t('wa.mkt.awaiting')}</Badge> : null;
}

const SKIP_REASONS = ['NO_CONSENT', 'STOPPED', 'FREQUENCY', 'PEER_STOP_UNKNOWN'];

/** Counts only, from the message ledger. Who may read campaigns reads the HQ route; a depot manager reads their own. */
export function WaResultsPanel({ id }: { id: string }) {
  const { t } = useT();
  const { customer } = useAuth();
  const own = !canViewCampaigns(customer?.role);
  const ready = useWaStrings();
  const marketing = useWaMarketing();
  // Nothing asks for results while promo is off (the routes would answer 404).
  const res = useAsync<WaResults | null>(
    () => (marketing ? api.get<WaResults>(own ? endpoints.crm.myWaResults(id) : endpoints.crm.waResults(id), true) : Promise.resolve(null)),
    [id, own, marketing],
  );
  if (!ready || !marketing) return null;
  if (res.loading) return <Skeleton className="h-24 w-full" />;
  if (res.error || !res.data) return <ErrorState message={t('wa.mkt.results.loadError')} onRetry={res.reload} />;
  const r = res.data;
  const skipped = Object.entries(r.skipped);
  const cells: [string, number][] = [
    ['queued', r.queued],
    ['sent', r.sent],
    ['delivered', r.delivered],
    ['read', r.read],
    ['failed', r.failed],
    ['cancelled', r.cancelled],
    ['stoppedAfter', r.stoppedAfter],
  ];
  return (
    <div className="flex flex-col gap-2" data-testid="wa-results">
      <p className="text-sm font-semibold">{t('wa.mkt.results.title')}</p>
      <dl className="grid grid-cols-3 gap-2 text-center text-sm">
        {cells.map(([k, n]) => (
          <div key={k} className="rounded-2xl border border-app p-2">
            <dt className="text-xs text-muted">{t(`wa.mkt.results.${k}`)}</dt>
            <dd className="font-bold tabular-nums">{n}</dd>
          </div>
        ))}
      </dl>
      {skipped.length > 0 && (
        <p className="text-xs text-muted">
          {t('wa.mkt.results.skipped')}:{' '}
          {skipped.map(([reason, n]) => `${SKIP_REASONS.includes(reason) ? t(`wa.mkt.skip.${reason}`) : reason} ${n}`).join(', ')}
        </p>
      )}
      <p className="text-xs">
        {t('wa.mkt.results.cost')}: {r.costIdr === null ? t('wa.mkt.results.noRate') : formatIDR(r.costIdr)}
      </p>
      <p className="text-xs">
        {r.ordersSince
          ? t('wa.mkt.results.ordersSince', { days: r.ordersSince.days, n: r.ordersSince.customers })
          : t('wa.mkt.results.ordersTooSoon')}
      </p>
    </div>
  );
}
