'use client';

import { useState } from 'react';
import { Crosshair, MapPin, PencilSimple, Plus, Star, Trash, X } from '@phosphor-icons/react';

import { RequireAuth } from '@/components/require-auth';
import { useToast } from '@/components/toast';
import { ConfirmDialog, Sheet } from '@/components/overlay';
import { Button, Card, Chip, ErrorState, Field, Input, Skeleton } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { currentPosition, geoReason } from '@/lib/geo';
import {
  PIN_POOR_M,
  AddressBookForm,
  AddressTextField,
  EMPTY_ADDRESS_FORM,
  addressToBookForm,
  toAddressPayload,
} from '@/lib/addresses';
import { useT } from '@/lib/locale-context';
import { useAsync } from '@/lib/use-async';
import type { Address } from '@/lib/types';
import { formatAddress } from '@/lib/format';

function AddressesInner() {
  const { t } = useT();
  const { toast } = useToast();
  const {
    data: addresses,
    error,
    loading,
    reload,
  } = useAsync<Address[]>(() => api.get(endpoints.addresses.list, true));

  // `editing`: 'new' shows the create form, an id shows that row's edit form, null hides it.
  const [editing, setEditing] = useState<'new' | string | null>(null);
  const [form, setForm] = useState<AddressBookForm>(EMPTY_ADDRESS_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Address | null>(null);

  const set = (k: AddressTextField) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({
      ...f,
      [k]: e.target.value,
      // A typed coordinate is a pin placed by hand: no GPS accuracy to claim for it.
      ...(k === 'latitude' || k === 'longitude'
        ? { pinSource: 'MANUAL' as const, pinAccuracyM: null }
        : {}),
    }));

  const setCoords = (lat: number, lng: number, accuracy: number | null) =>
    setForm((f) => ({
      ...f,
      latitude: String(lat),
      longitude: String(lng),
      pinSource: 'GPS',
      pinAccuracyM: accuracy,
    }));
  const clearPin = () =>
    setForm((f) => ({ ...f, latitude: '', longitude: '', pinSource: null, pinAccuracyM: null }));

  function openCreate() {
    setForm(EMPTY_ADDRESS_FORM);
    setFormError(null);
    setEditing('new');
  }

  function openEdit(a: Address) {
    setForm(addressToBookForm(a));
    setFormError(null);
    setEditing(a.id);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const result = toAddressPayload(form, t);
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      if (editing === 'new') {
        await api.post(endpoints.addresses.create, result.value, true);
      } else if (editing) {
        await api.patch(endpoints.addresses.detail(editing), result.value, true);
      }
      setEditing(null);
      reload();
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : t('profile.addresses.list.saveError'));
    } finally {
      setSaving(false);
    }
  }

  /*
   * H9. The catch here was EMPTY, with a comment claiming "the reload reflects reality".
   * It does not: a refused action and an action that changed nothing look identical from
   * the outside — the row snaps back either way and the customer is left guessing whether
   * the tap registered. The depot-side screens were fixed first and say exactly this
   * (`dashboard/promotions/page.tsx`, Audit F-14); the customer-side ones were missed.
   *
   * The reload still runs on failure, because the list on screen may genuinely be stale —
   * what changes is that the refusal is now said out loud, in the server's own words when
   * it gave any.
   */
  async function act(id: string, fn: () => Promise<unknown>) {
    setBusyId(id);
    try {
      await fn();
    } catch (err) {
      toast(
        err instanceof ApiError ? err.message : t('profile.addresses.list.actionError'),
        'error',
      );
    } finally {
      reload();
      setBusyId(null);
    }
  }

  const setPrimary = (id: string) =>
    act(id, () => api.post(endpoints.addresses.primary(id), undefined, true));

  async function confirmDelete() {
    if (!pendingDelete) return;
    const id = pendingDelete.id;
    await act(id, () => api.del(endpoints.addresses.detail(id), true));
    setPendingDelete(null);
  }

  if (loading) return <Skeleton className="h-96 w-full rounded-2xl" />;
  if (error) return <ErrorState message={error} onRetry={reload} />;

  const list = addresses ?? [];

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3 sm:flex-nowrap">
        <h1 className="hidden text-[30px] font-extrabold tracking-tight sm:block">
          {t('profile.addresses.list.title')}
        </h1>
        <Button type="button" onClick={openCreate} className="rounded-full">
          <Plus size={17} weight="bold" />
          {t('profile.addresses.list.add')}
        </Button>
      </div>

      {list.length === 0 ? (
        <Card className="p-6 text-sm text-muted">{t('profile.addresses.list.empty')}</Card>
      ) : (
        <div className="flex flex-col gap-3">
          {list.map((a) => {
            const pinned = a.latitude !== null && a.longitude !== null;
            const rowBusy = busyId === a.id;
            return (
              <div key={a.id} className="surface flex flex-col gap-2.5 rounded-2xl p-5 shadow-card">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[15px] font-bold">{a.label}</span>
                  {a.isPrimary && (
                    <Chip tone="tint">
                      <Star size={12} weight="fill" />
                      {t('profile.addresses.list.primary')}
                    </Chip>
                  )}
                  {pinned && (
                    <span className="inline-flex items-center gap-1 text-xs font-semibold text-muted">
                      <MapPin size={13} weight="fill" className="text-brand-500" />
                      {t('profile.addresses.list.pinned')}
                    </span>
                  )}
                  {/* Said where the customer can fix it: a rough GPS pin sends couriers astray. */}
                  {pinned && a.pinAccuracyM != null && a.pinAccuracyM > PIN_POOR_M && (
                    <span className="text-xs font-medium text-[color:var(--warning)]">
                      {t('profile.addresses.pin.accuracyPoor', { m: a.pinAccuracyM })}
                    </span>
                  )}
                </div>
                <p className="text-sm font-medium">
                  {a.recipientName} · {a.phone}
                </p>
                <p className="text-sm text-muted">
                  {formatAddress(a)}
                </p>
                <div className="mt-1 flex flex-wrap gap-2">
                  {!a.isPrimary && (
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => setPrimary(a.id)}
                      loading={rowBusy}
                      className="min-h-11 rounded-full px-3.5 py-1.5 text-[13px]"
                    >
                      <Star size={14} />
                      {t('profile.addresses.list.makePrimary')}
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => openEdit(a)}
                    className="min-h-11 rounded-full px-3.5 py-1.5 text-[13px]"
                  >
                    <PencilSimple size={14} />
                    {t('profile.addresses.list.edit')}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => setPendingDelete(a)}
                    disabled={rowBusy}
                    className="min-h-11 rounded-full px-3.5 py-1.5 text-[13px] text-[color:var(--danger)] hover:bg-[color:var(--danger-bg)]"
                  >
                    <Trash size={14} />
                    {t('profile.addresses.list.delete')}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Sheet
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={
          editing === 'new'
            ? t('profile.addresses.sheet.newTitle')
            : t('profile.addresses.sheet.editTitle')
        }
      >
        <AddressForm
          form={form}
          set={set}
          setCoords={setCoords}
          clearPin={clearPin}
          onSubmit={submit}
          onCancel={() => setEditing(null)}
          saving={saving}
          error={formError}
        />
      </Sheet>

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t('profile.addresses.confirm.title')}
        message={
          pendingDelete
            ? t('profile.addresses.confirm.message', { label: pendingDelete.label })
            : ''
        }
        confirmLabel={t('profile.addresses.confirm.confirmLabel')}
        tone="danger"
        loading={pendingDelete ? busyId === pendingDelete.id : false}
        onConfirm={confirmDelete}
        onClose={() => setPendingDelete(null)}
      />
    </div>
  );
}

function AddressForm({
  form,
  set,
  setCoords,
  clearPin,
  onSubmit,
  onCancel,
  saving,
  error,
}: {
  form: AddressBookForm;
  set: (k: AddressTextField) => (e: React.ChangeEvent<HTMLInputElement>) => void;
  setCoords: (lat: number, lng: number, accuracy: number | null) => void;
  clearPin: () => void;
  onSubmit: (e: React.FormEvent) => void;
  onCancel: () => void;
  saving: boolean;
  error: string | null;
}) {
  const { t } = useT();
  const [locating, setLocating] = useState(false);
  const [geoHint, setGeoHint] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const pinned = form.latitude.trim() !== '' && form.longitude.trim() !== '';
  // Of the pin taken in this form only: a stored one's accuracy shows on the list.
  const pinAccuracy = form.pinAccuracyM ?? null;

  async function locate() {
    setGeoHint(null);
    setLocating(true);
    try {
      // Shared `currentPosition`, not a second copy: precise first, then the coarse
      // provider. A phone whose owner chose "Perkiraan" in the Android 12+ permission
      // dialog holds COARSE only, and a high-accuracy-only request there simply times out.
      // A pin: GPS (this is the point the courier drives to), with a person's patience.
      const pos = await currentPosition({ pin: true });
      // Said, not hidden: a fallback to the approximate provider is hundreds of metres off.
      setCoords(
        pos.coords.latitude,
        pos.coords.longitude,
        Number.isFinite(pos.coords.accuracy) ? pos.coords.accuracy : null,
      );
    } catch (err) {
      const reason = geoReason(err);
      setGeoHint(
        reason === 'unsupported'
          ? t('profile.addresses.pin.unsupported')
          : t(`home.location.${reason}`),
      );
    } finally {
      setLocating(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field
          label={t('profile.addresses.form.label')}
          htmlFor="label"
          hint={t('profile.addresses.form.labelHint')}
        >
          <Input id="label" required value={form.label} onChange={set('label')} maxLength={50} />
        </Field>
        <Field label={t('profile.addresses.form.recipient')} htmlFor="recipientName">
          <Input
            id="recipientName"
            required
            value={form.recipientName}
            onChange={set('recipientName')}
          />
        </Field>
      </div>
      <Field label={t('profile.addresses.form.phone')} htmlFor="phone">
        <Input id="phone" required value={form.phone} onChange={set('phone')} inputMode="tel" />
      </Field>
      <Field label={t('profile.addresses.form.address')} htmlFor="addressLine">
        <Input
          id="addressLine"
          required
          value={form.addressLine}
          onChange={set('addressLine')}
          placeholder={t('profile.addresses.form.addressPlaceholder')}
        />
      </Field>
      <Field
        label={t('profile.addresses.form.notes')}
        htmlFor="notes"
        hint={t('profile.addresses.form.notesHint')}
      >
        <Input
          id="notes"
          value={form.notes}
          onChange={set('notes')}
          maxLength={255}
          placeholder={t('profile.addresses.form.notesPlaceholder')}
        />
      </Field>
      <Field label={t('profile.addresses.form.city')} htmlFor="city">
        <Input id="city" required value={form.city} onChange={set('city')} />
      </Field>

      {/* The pin is REQUIRED — depot routing is by distance, so an unpinned address cannot
          be matched to a depot. ponytail: no map picker. One-tap geolocation is the only
          visible control; raw lat/lng is jargon to a customer ordering water. */}
      <div className="flex flex-col gap-2.5 rounded-2xl border border-app bg-[color:var(--surface-soft)] p-4">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <MapPin size={16} weight="fill" className="text-brand-600" />
          {t('profile.addresses.pin.title')}
          <span className="text-xs font-normal text-muted">
            {t('profile.addresses.pin.required')}
          </span>
        </div>
        {pinned ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-[color:var(--success)]">
              {t('profile.addresses.pin.pinned')}
              <span className="font-mono text-xs text-muted">
                ({Number(form.latitude).toFixed(5)}, {Number(form.longitude).toFixed(5)})
              </span>
            </span>
            <Button
              type="button"
              variant="secondary"
              onClick={clearPin}
              className="rounded-full px-3 py-1.5 text-[13px]"
            >
              <X size={14} />
              {t('profile.addresses.pin.clear')}
            </Button>
          </div>
        ) : (
          <Button
            type="button"
            variant="secondary"
            onClick={locate}
            loading={locating}
            className="w-full rounded-full sm:w-auto"
          >
            <Crosshair size={16} />
            {t('profile.addresses.pin.useLocation')}
          </Button>
        )}
        {geoHint && <p className="text-xs text-muted">{geoHint}</p>}
        {pinAccuracy != null && (
          <p
            className={`text-xs ${pinAccuracy > PIN_POOR_M ? 'font-medium text-[color:var(--warning)]' : 'text-muted'}`}
          >
            {t(
              pinAccuracy > PIN_POOR_M
                ? 'profile.addresses.pin.accuracyPoor'
                : 'order.checkout.pinAccuracy',
              {
                m: Math.round(pinAccuracy),
              },
            )}
          </p>
        )}

        <button
          type="button"
          onClick={() => setShowAdvanced((v) => !v)}
          className="self-start text-xs font-semibold text-brand-600 hover:text-brand-700"
        >
          {showAdvanced
            ? t('profile.addresses.pin.hideManual')
            : t('profile.addresses.pin.showManual')}
        </button>
        {showAdvanced && (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Latitude" htmlFor="latitude" hint={t('profile.addresses.form.latHint')}>
              <Input
                id="latitude"
                value={form.latitude}
                onChange={set('latitude')}
                inputMode="decimal"
                placeholder="-6.9147"
              />
            </Field>
            <Field label="Longitude" htmlFor="longitude" hint={t('profile.addresses.form.lngHint')}>
              <Input
                id="longitude"
                value={form.longitude}
                onChange={set('longitude')}
                inputMode="decimal"
                placeholder="107.6098"
              />
            </Field>
          </div>
        )}
      </div>

      {error && (
        <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" loading={saving} className="rounded-full">
          {t('profile.addresses.form.save')}
        </Button>
        <Button type="button" variant="secondary" onClick={onCancel} className="rounded-full">
          {t('profile.addresses.form.cancel')}
        </Button>
      </div>
    </form>
  );
}

export default function AddressesPage() {
  return (
    <RequireAuth>
      <AddressesInner />
    </RequireAuth>
  );
}
