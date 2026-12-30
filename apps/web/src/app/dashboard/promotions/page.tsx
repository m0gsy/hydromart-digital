'use client';

import { useState } from 'react';
import { ArrowLeft, CheckCircle, Image as ImageIcon, Lock, Megaphone } from '@phosphor-icons/react';

import { DepotOnlyBadge } from '@/components/depot-only-badge';
import { RequireAuth } from '@/components/require-auth';
import { useToast } from '@/components/toast';
import { Badge, Button, Card, CenterState, ErrorState, Field, FormError, Input, Money, Skeleton } from '@/components/ui';
import { api, ApiError, uploadFile } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { formatIDR } from '@/lib/format';
import { useAuth } from '@/lib/auth-context';
import { useConfirm } from '@/components/confirm';
import { useDepot } from '@/lib/depot-context';
import { useT } from '@/lib/locale-context';
import { canManagePromotions, canViewPromotions, ownerCan } from '@/lib/roles';
import { dayEndWib, dayStartWib, todayWib } from '@/lib/wib';
import { useAsync } from '@/lib/use-async';
import type { Promotion, PromotionAnalytics as PromotionAnalyticsView, PromotionPayload } from '@/lib/types';

interface PromoForm {
  title: string;
  subtitle: string;
  imageUrl: string;
  ctaLabel: string;
  ctaHref: string;
  voucherCode: string;
  sortOrder: string;
  active: boolean;
  startsAt: string; // yyyy-mm-dd
  endsAt: string;
}

const EMPTY: PromoForm = {
  title: '',
  subtitle: '',
  imageUrl: '',
  ctaLabel: '',
  ctaHref: '',
  voucherCode: '',
  sortOrder: '0',
  active: true,
  startsAt: '',
  endsAt: '',
};

function formFrom(p: Promotion): PromoForm {
  // The WIB day of the stored instant: `slice(0, 10)` read 00:00 WIB as the day before.
  const day = (iso: string | null) => (iso ? todayWib(new Date(iso)) : '');
  return {
    title: p.title,
    subtitle: p.subtitle ?? '',
    imageUrl: p.imageUrl ?? '',
    ctaLabel: p.ctaLabel ?? '',
    ctaHref: p.ctaHref ?? '',
    voucherCode: p.voucherCode ?? '',
    sortOrder: String(p.sortOrder),
    active: p.active,
    startsAt: day(p.startsAt),
    endsAt: day(p.endsAt),
  };
}

function toPayload(f: PromoForm): PromotionPayload {
  const orNull = (s: string) => (s.trim() ? s.trim() : null);
  return {
    title: f.title.trim(),
    subtitle: orNull(f.subtitle),
    imageUrl: orNull(f.imageUrl),
    ctaLabel: orNull(f.ctaLabel),
    ctaHref: orNull(f.ctaHref),
    voucherCode: orNull(f.voucherCode),
    sortOrder: Number(f.sortOrder) || 0,
    active: f.active,
    // Whole WIB days: a banner "until the 30th" used to vanish at 07:00 on the 30th.
    startsAt: f.startsAt ? dayStartWib(f.startsAt) : null,
    endsAt: f.endsAt ? dayEndWib(f.endsAt) : null,
  };
}

function PromoEditor({
  promo,
  depotId,
  onDone,
  onCancel,
}: {
  promo: Promotion | null;
  /** A new banner of this depot only; absent = the network's. */
  depotId?: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  const [form, setForm] = useState<PromoForm>(promo ? formFrom(promo) : EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [imageBusy, setImageBusy] = useState(false);
  const set = (k: keyof PromoForm) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));

  // Item 8 (2026 evaluation list): upload-first, same field the old text input held.
  async function pickImage(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setImageBusy(true);
    setError(null);
    try {
      const { url } = await uploadFile(endpoints.promotions.uploadImage, file);
      setForm((f) => ({ ...f, imageUrl: url }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('hrFix.promotions.imageUploadFailed'));
    } finally {
      setImageBusy(false);
    }
  }

  async function submit() {
    if (!form.title.trim()) {
      setError(t('hrFix.promotions.headlineRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const payload = toPayload(form);
      if (promo) {
        await api.patch(
          endpoints.promotions.detail(promo.id),
          // CA-2-53: the version this edit started from; the server refuses (409) if it moved.
          { ...payload, seenUpdatedAt: promo.updatedAt },
          true,
        );
      } else {
        // Create defaults to active; visibility is toggled via edit (backend
        // CreatePromotionDto has no `active` field, so sending it 400s).
        delete payload.active;
        await api.post(endpoints.promotions.create, { ...payload, depotId }, true);
      }
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('hrFix.promotions.saveFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="flex flex-col gap-4 p-5">
      <h2 className="text-lg font-bold">{promo ? t('hrFix.promotions.edit') : t('hrFix.promotions.new')}</h2>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label={t('hrFix.promotions.headline')}>
          <Input value={form.title} onChange={set('title')} placeholder={t('hrFix.promotions.headlineHint')} />
        </Field>
        <Field label={t('hrFix.promotions.subhead')}>
          <Input value={form.subtitle} onChange={set('subtitle')} placeholder={t('hrFix.promotions.subheadHint')} />
        </Field>
        <Field label={t('hrFix.promotions.imageUrl')}>
          <div className="flex items-center gap-2">
            <Input value={form.imageUrl} onChange={set('imageUrl')} placeholder="https://…" />
            <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-app px-3 py-2.5 text-sm font-semibold hover:bg-brand-50">
              <ImageIcon size={16} weight="bold" />
              {imageBusy ? t('hrFix.promotions.imageUploading') : t('hrFix.promotions.imageUpload')}
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                className="sr-only"
                disabled={imageBusy}
                onChange={pickImage}
              />
            </label>
          </div>
        </Field>
        <Field label={t('hrFix.promotions.voucherCode')}>
          <Input value={form.voucherCode} onChange={set('voucherCode')} placeholder="ONGKIRGRATIS" />
        </Field>
        <Field label={t('hrFix.promotions.ctaLabel')}>
          <Input value={form.ctaLabel} onChange={set('ctaLabel')} placeholder={t('hrFix.promotions.ctaLabelHint')} />
        </Field>
        <Field label={t('hrFix.promotions.ctaHref')}>
          <Input value={form.ctaHref} onChange={set('ctaHref')} placeholder="/products" />
        </Field>
        <Field label={t('hrFix.promotions.sortOrder')}>
          <Input type="number" value={form.sortOrder} onChange={set('sortOrder')} />
        </Field>
        {promo && (
          <Field label={t('hrFix.promotions.active')} hint={t('hrFix.promotions.activeHint')}>
            <label className="flex items-center gap-2 py-2 text-sm">
              <input
                type="checkbox"
                checked={form.active}
                onChange={(e) => setForm((f) => ({ ...f, active: e.target.checked }))}
              />
              Tampilkan promo
            </label>
          </Field>
        )}
        <Field label={t('hrFix.promotions.startsAt')} hint={t('hrFix.promotions.startsHint')}>
          <Input type="date" value={form.startsAt} onChange={set('startsAt')} />
        </Field>
        <Field label={t('hrFix.promotions.endsAt')} hint={t('hrFix.promotions.endsHint')}>
          <Input type="date" value={form.endsAt} onChange={set('endsAt')} />
        </Field>
      </div>
      <FormError message={error} />
      <div className="flex gap-2">
        <Button onClick={submit} loading={busy}>
          {promo ? t('hrFix.promotions.save') : t('hrFix.promotions.create')}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          {t('hrFix.promotions.cancel2')}
        </Button>
      </div>
    </Card>
  );
}

function Kpi({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-app bg-[color:var(--surface)] p-4">
      <p className="text-[11px] font-bold uppercase tracking-wide text-[color:var(--text-muted)]">{label}</p>
      <div className="mt-1 text-xl font-extrabold tabular-nums">{children}</div>
    </div>
  );
}

/** 10a — per-promo analytics: usage/savings/order-impact + 7-day usage + terms + top users. */
function PromoAnalytics({ promo, onBack }: { promo: Promotion; onBack: () => void }) {
  const { locale, t } = useT();
  const { data, error, loading, reload } = useAsync<PromotionAnalyticsView>(
    () => api.get<PromotionAnalyticsView>(endpoints.promotions.analytics(promo.id), true),
    [promo.id],
  );

  if (loading) return <Skeleton className="h-72 w-full" />;
  if (error) return <ErrorState message={error} onRetry={reload} />;
  if (!data) {
    return (
      <CenterState title={t('opsFix.promoAnalytics.emptyTitle')}>
        {t('opsFix.promoAnalytics.emptyBody')}
      </CenterState>
    );
  }

  const max = Math.max(...data.dailyUses.map((bucket) => bucket.uses), 1);
  const dayLabel = (day: string) =>
    new Intl.DateTimeFormat(locale === 'id' ? 'id-ID' : 'en-US', {
      weekday: 'short',
      timeZone: 'UTC',
    }).format(new Date(`${day}T00:00:00.000Z`));
  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onBack}
          className="flex h-9 w-9 items-center justify-center rounded-xl bg-[color:var(--surface-soft)] hover:bg-brand-50"
          aria-label={t('opsFix.promoAnalytics.back')}
        >
          <ArrowLeft size={18} weight="bold" />
        </button>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="truncate text-xl font-extrabold tracking-tight">{data.voucherCode || data.title}</h1>
            <Badge tone={promo.active ? 'success' : 'neutral'}>{promo.active ? t('hrFix.promotions.active') : t('hrFix.promotions.inactive')}</Badge>
          </div>
          <p className="truncate text-xs text-muted">{promo.subtitle || promo.title}</p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Kpi label={t('opsFix.promoAnalytics.used')}>
          {data.totalUses}
          <span className="mt-1 block text-[11px] font-bold text-[color:var(--success)]">{t('opsFix.promoAnalytics.thisWeek', { n: data.usesLast7Days })}</span>
        </Kpi>
        <Kpi label={t('opsFix.promoAnalytics.savingsGiven')}><Money amount={data.totalSavingsIdr} /></Kpi>
        <Kpi label={t('opsFix.promoAnalytics.ordersAffected')}>{data.affectedOrderCount}</Kpi>
        <Kpi label={t('opsFix.promoAnalytics.orderValue')}>
          {data.grossAffectedOrderValueIdr === null ? '—' : <Money amount={data.grossAffectedOrderValueIdr} />}
        </Kpi>
      </div>

      {data.orderValueSource === 'unavailable' && (
        <p className="text-[12.5px] text-muted">{t('opsFix.promoAnalytics.sourceUnavailable')}</p>
      )}

      {data.totalUses === 0 && (
        <Card className="p-0">
          <CenterState title={t('opsFix.promoAnalytics.emptyTitle')}>
            {t('opsFix.promoAnalytics.emptyBody')}
          </CenterState>
        </Card>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.5fr_1fr]">
        <Card className="p-5">
          <p className="mb-4 text-sm font-bold">{t('opsFix.promoAnalytics.usage7d')}</p>
          <div className="flex h-28 items-end justify-between gap-2">
            {data.dailyUses.map((bucket) => (
              <div key={bucket.day} className="flex flex-1 flex-col items-center gap-2">
                <div
                  className={`w-full rounded-md ${bucket.uses === max ? 'bg-brand-500' : 'bg-brand-100'}`}
                  style={{ height: `${Math.round((bucket.uses / max) * 96)}px` }}
                />
                <span className="text-[10px] font-semibold text-muted">{dayLabel(bucket.day)}</span>
              </div>
            ))}
          </div>
        </Card>
        <div className="flex flex-col gap-4">
          <Card className="p-5">
            <p className="mb-3 text-sm font-bold">{t('opsFix.promoAnalytics.terms')}</p>
            <ul className="flex flex-col gap-2 text-xs">
              {promo.subtitle && (
                <li className="flex items-center gap-2"><CheckCircle size={15} weight="fill" className="text-[color:var(--success)]" />{promo.subtitle}</li>
              )}
              {promo.endsAt && (
                <li className="flex items-center gap-2">
                  <CheckCircle size={15} weight="fill" className="text-[color:var(--success)]" />
                  s.d. {new Date(promo.endsAt).toLocaleDateString('id-ID', { day: 'numeric', month: 'short' })}
                </li>
              )}
              {promo.voucherCode && (
                <li className="flex items-center gap-2"><CheckCircle size={15} weight="fill" className="text-[color:var(--success)]" />Kode {promo.voucherCode}</li>
              )}
            </ul>
          </Card>
          <Card className="p-5">
            <p className="mb-3 text-sm font-bold">{t('opsFix.promoAnalytics.topUsers')}</p>
            {data.topCustomers.length === 0 ? (
              <p className="text-xs text-muted">{t('opsFix.promoAnalytics.noCustomers')}</p>
            ) : (
              data.topCustomers.map((customer, index) => (
                <div key={customer.customerId} className="flex items-center justify-between gap-3 py-1 text-xs">
                  <span className="min-w-0 truncate font-medium">
                    {customer.customerName || t('opsFix.promoAnalytics.customerRank', { n: index + 1 })}
                  </span>
                  <span className="shrink-0 text-right font-bold tabular-nums">
                    {t('opsFix.promoAnalytics.customerUses', { n: customer.uses })}
                    <span className="block text-[10px] font-medium text-muted">
                      {t('opsFix.promoAnalytics.customerSavings', { amount: formatIDR(customer.savingsIdr) })}
                    </span>
                  </span>
                </div>
              ))
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}

function PromotionsAdmin() {
  const { t } = useT();
  const { customer } = useAuth();
  // A franchise owner runs the banners of their own depot, and is shown only those.
  const own = ownerCan('ownerDepot', customer?.role);
  const { scopedId } = useDepot();
  // promotionWrite excludes KEPALA_DEPOT: it may read the list, and the server refuses the rest.
  const canWrite = canManagePromotions(customer?.role) && (!own || !!scopedId);
  const { toast } = useToast();
  const { confirm } = useConfirm();
  const [editing, setEditing] = useState<Promotion | null | undefined>(undefined); // undefined = closed, null = new
  const [analytics, setAnalytics] = useState<Promotion | null>(null);
  const { data, error, loading, reload } = useAsync<Promotion[]>(
    () =>
      own && !scopedId
        ? Promise.resolve([])
        : api.get<Promotion[]>(endpoints.promotions.manage(own ? scopedId : null), true),
    [own, own && scopedId],
  );

  if (analytics) return <PromoAnalytics promo={analytics} onBack={() => setAnalytics(null)} />;

  if (customer && !canViewPromotions(customer.role)) {
    return (
      <CenterState icon={<Lock size={48} weight="thin" />} title={t('hrFix.promotions.denied')}>
        {t('hrFix.promotions.deniedBody')}
      </CenterState>
    );
  }

  // Audit F-14: a rejected delete used to be swallowed, so the row simply reappeared
  // and the operator had no way to tell a refusal from a no-op.
  async function remove(id: string) {
    if (
      !(await confirm({
        title: t('hrFix.confirmGap.deleteTitle'),
        message: t('hrFix.confirmGap.deleteMessage'),
        confirmLabel: t('hrFix.confirmGap.deleteConfirm'), tone: 'danger',
      }))
    )
      return;
    try {
      await api.del(endpoints.promotions.detail(id), true);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : t('hrFix.promotions.deleteFailed'), 'error');
    }
    reload();
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-2 sm:flex-nowrap">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold">
            <Megaphone size={24} weight="fill" className="text-brand-600" /> {t('hq.promotions.title')}
          </h1>
          <p className="text-sm text-muted">{t(own ? 'dashC.ownDepot.bannerSubtitle' : 'hq.promotions.subtitle')}</p>
        </div>
        {canWrite && editing === undefined && <Button onClick={() => setEditing(null)}>{t('hrFix.promotions.newPromo')}</Button>}
      </div>

      {editing !== undefined && (
        <PromoEditor
          // One form per depot and per banner: a banner begun for one depot must not be saved to
          // another, and the list below stays usable, so another row's Edit starts its own form.
          key={`${own ? scopedId : 'network'}:${editing?.id ?? 'new'}`}
          depotId={own ? (scopedId ?? undefined) : undefined}
          promo={editing}
          onCancel={() => setEditing(undefined)}
          onDone={() => {
            setEditing(undefined);
            reload();
          }}
        />
      )}

      {loading ? (
        <Skeleton className="h-40 w-full" />
      ) : error ? (
        <ErrorState message={error} onRetry={reload} />
      ) : !data || data.length === 0 ? (
        <CenterState icon={<Megaphone size={48} weight="thin" />} title={t('hrFix.promotions.empty')}>
          {t('hrFix.promotions.emptyBody')}
        </CenterState>
      ) : (
        <div className="flex flex-col divide-y divide-[color:var(--border)]">
          {data.map((p) => (
            <div key={p.id} className="flex flex-wrap items-center gap-3 py-3 sm:flex-nowrap">
              <div className="flex min-w-0 flex-1 basis-full flex-col sm:basis-0">
                <span className="flex flex-wrap items-center gap-2 font-semibold">
                  {p.title}
                  <Badge tone={p.active ? 'success' : 'neutral'}>{p.active ? t('hrFix.promotions.active') : t('hrFix.promotions.inactive')}</Badge>
                  {!own && <DepotOnlyBadge depotId={p.depotId} />}
                </span>
                {p.subtitle && <span className="truncate text-sm text-muted">{p.subtitle}</span>}
              </div>
              <Button variant="ghost" onClick={() => setAnalytics(p)}>
                {t('opsFix.promoAnalytics.open')}
              </Button>
              {canWrite && (
                <>
                  <Button variant="ghost" onClick={() => setEditing(p)}>
                    Edit
                  </Button>
                  <Button variant="danger" onClick={() => remove(p.id)}>
                    {t('hrFix.promotions.delete2')}
                  </Button>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function PromotionsPage() {
  return (
    <RequireAuth>
      <PromotionsAdmin />
    </RequireAuth>
  );
}
