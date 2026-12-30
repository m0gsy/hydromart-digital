'use client';

import { useState } from 'react';
import { Image as ImageIcon } from '@phosphor-icons/react';

import { DepotOnlyBadge } from '@/components/depot-only-badge';
import { HqPageHeader } from '@/components/hq/page-header';
import { useToast } from '@/components/toast';
import { Badge, Button, Card, CenterState, ErrorState, Field, FormError, Input, Skeleton } from '@/components/ui';
import { api, ApiError, uploadFile } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { useConfirm } from '@/components/confirm';
import { useAuth } from '@/lib/auth-context';
import { useT } from '@/lib/locale-context';
import { canManagePromotions } from '@/lib/roles';
import { useAsync } from '@/lib/use-async';
import type { Promotion, PromotionPayload } from '@/lib/types';
import { dayEndWib, dayStartWib, todayWib } from '@/lib/wib';

interface PromoForm {
  title: string;
  subtitle: string;
  imageUrl: string;
  ctaLabel: string;
  ctaHref: string;
  voucherCode: string;
  sortOrder: string;
  active: boolean;
  startsAt: string;
  endsAt: string;
}

const EMPTY: PromoForm = {
  title: '', subtitle: '', imageUrl: '', ctaLabel: '', ctaHref: '', voucherCode: '',
  sortOrder: '0', active: true, startsAt: '', endsAt: '',
};

function formFrom(p: Promotion): PromoForm {
  // The WIB day of the stored instant: `slice(0, 10)` read 00:00 WIB as the day before.
  const day = (iso: string | null) => (iso ? todayWib(new Date(iso)) : '');
  return {
    title: p.title, subtitle: p.subtitle ?? '', imageUrl: p.imageUrl ?? '', ctaLabel: p.ctaLabel ?? '',
    ctaHref: p.ctaHref ?? '', voucherCode: p.voucherCode ?? '', sortOrder: String(p.sortOrder),
    active: p.active, startsAt: day(p.startsAt), endsAt: day(p.endsAt),
  };
}

function toPayload(f: PromoForm): PromotionPayload {
  const orNull = (s: string) => (s.trim() ? s.trim() : null);
  return {
    title: f.title.trim(), subtitle: orNull(f.subtitle), imageUrl: orNull(f.imageUrl),
    ctaLabel: orNull(f.ctaLabel), ctaHref: orNull(f.ctaHref), voucherCode: orNull(f.voucherCode),
    sortOrder: Number(f.sortOrder) || 0, active: f.active,
    // Whole WIB days: a banner "until the 30th" used to vanish at 07:00 on the 30th.
    startsAt: f.startsAt ? dayStartWib(f.startsAt) : null,
    endsAt: f.endsAt ? dayEndWib(f.endsAt) : null,
  };
}

function PromoEditor({ promo, onDone, onCancel }: { promo: Promotion | null; onDone: () => void; onCancel: () => void }) {
  const { t } = useT();
  const [form, setForm] = useState<PromoForm>(promo ? formFrom(promo) : EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [imageBusy, setImageBusy] = useState(false);
  const set = (k: keyof PromoForm) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));

  // Item 8 (2026 evaluation list): upload-first, same field the old text input held — a
  // chosen file replaces whatever was there, exactly like retyping the URL would.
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
      setError(err instanceof ApiError ? err.message : t('hq.promotions.imageUploadFailed'));
    } finally {
      setImageBusy(false);
    }
  }

  async function submit() {
    if (!form.title.trim()) {
      setError(t('hq.promotions.needTitle'));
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
        delete payload.active;
        await api.post(endpoints.promotions.create, payload, true);
      }
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('hq.promotions.saveError'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="flex flex-col gap-4 p-5">
      <h2 className="text-lg font-bold">{promo ? t('hq.promotions.editorEdit') : t('hq.promotions.editorNew')}</h2>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label={t('hq.promotions.fields.title')}>
          <Input value={form.title} onChange={set('title')} />
        </Field>
        <Field label={t('hq.promotions.fields.subtitle')}>
          <Input value={form.subtitle} onChange={set('subtitle')} />
        </Field>
        <Field label={t('hq.promotions.fields.image')}>
          <div className="flex items-center gap-2">
            <Input value={form.imageUrl} onChange={set('imageUrl')} placeholder="https://…" />
            <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-app px-3 py-2.5 text-sm font-semibold hover:bg-brand-50">
              <ImageIcon size={16} weight="bold" />
              {imageBusy ? t('hq.promotions.imageUploading') : t('hq.promotions.imageUpload')}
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
        <Field label={t('hq.promotions.fields.voucher')}>
          <Input value={form.voucherCode} onChange={set('voucherCode')} />
        </Field>
        <Field label={t('hq.promotions.fields.ctaLabel')}>
          <Input value={form.ctaLabel} onChange={set('ctaLabel')} />
        </Field>
        <Field label={t('hq.promotions.fields.ctaHref')}>
          <Input value={form.ctaHref} onChange={set('ctaHref')} placeholder="/products" />
        </Field>
        <Field label={t('hq.promotions.fields.order')}>
          <Input type="number" value={form.sortOrder} onChange={set('sortOrder')} />
        </Field>
        {promo && (
          <Field label={t('hq.promotions.fields.active')}>
            <label className="flex items-center gap-2 py-2 text-sm">
              <input type="checkbox" checked={form.active} onChange={(e) => setForm((f) => ({ ...f, active: e.target.checked }))} />
              {t('hq.promotions.fields.active')}
            </label>
          </Field>
        )}
        <Field label={t('hq.promotions.fields.start')} hint={t('hq.promotions.startHint')}>
          <Input type="date" value={form.startsAt} onChange={set('startsAt')} />
        </Field>
        <Field label={t('hq.promotions.fields.end')} hint={t('hq.promotions.endHint')}>
          <Input type="date" value={form.endsAt} onChange={set('endsAt')} />
        </Field>
      </div>
      <FormError message={error} />
      <div className="flex gap-2">
        <Button onClick={submit} loading={busy}>
          {promo ? t('hq.promotions.save') : t('hq.promotions.create')}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          {t('hq.promotions.cancel')}
        </Button>
      </div>
    </Card>
  );
}

// Design 17d — homepage carousel slots. Real: promotions.manage + create/detail.
export default function HqPromotionsPage() {
  const { t } = useT();
  const { customer } = useAuth();
  // Banners are written by `promotionWrite`. Of the roles that reach /hq, only the super admin
  // holds it (MARKETING writes from /dashboard/promotions); head office and the director read
  // them here, and New/Edit/Remove used to be drawn for them and refused on save.
  const mayWrite = canManagePromotions(customer?.role);
  const { toast } = useToast();
  const [editing, setEditing] = useState<Promotion | null | undefined>(undefined);
  const { data, error, loading, reload } = useAsync<Promotion[]>(
    () => api.get<Promotion[]>(endpoints.promotions.manage(), true),
    [],
  );

  // Audit F-14: this used to swallow the failure and reload, so a rejected delete
  // (403, 409, network) redrew the same row and read as "nothing happened".
  const { confirm } = useConfirm();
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
      toast(e instanceof ApiError ? e.message : t('hq.common.actionFailed'), 'error');
    }
    reload();
  }

  return (
    <div className="flex flex-col gap-6">
      <HqPageHeader
        icon={ImageIcon}
        title={t('hq.promotions.title')}
        subtitle={t('hq.promotions.subtitle')}
        action={
          <>
            {mayWrite && editing === undefined && (
              <Button onClick={() => setEditing(null)}>{t('hq.promotions.newBanner')}</Button>
            )}
          </>
        }
      />

      {editing !== undefined && (
        <PromoEditor
          // The list below stays usable: another row's Edit must start a form of its own.
          key={editing?.id ?? 'new'}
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
        <CenterState icon={<ImageIcon size={48} weight="thin" />} title={t('hq.promotions.empty')} />
      ) : (
        <Card className="flex flex-col divide-y divide-[color:var(--border)] p-0">
          {data.map((p) => (
            <div key={p.id} className="flex items-center gap-3 px-4 py-3">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-brand-50 text-xs font-bold text-brand-700">
                {p.sortOrder}
              </span>
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="flex items-center gap-2 font-semibold">
                  <span className="truncate">{p.title}</span>
                  <Badge tone={p.active ? 'success' : 'neutral'}>
                    {p.active ? t('hq.promotions.active') : t('hq.promotions.inactive')}
                  </Badge>
                  <DepotOnlyBadge depotId={p.depotId} />
                </span>
                {p.subtitle && <span className="truncate text-sm text-muted">{p.subtitle}</span>}
              </div>
              {mayWrite && (
                <>
                  <Button variant="ghost" onClick={() => setEditing(p)}>
                    {t('hq.promotions.edit')}
                  </Button>
                  <Button variant="danger" onClick={() => remove(p.id)}>
                    {t('hq.promotions.remove')}
                  </Button>
                </>
              )}
            </div>
          ))}
        </Card>
      )}
    </div>
  );
}
