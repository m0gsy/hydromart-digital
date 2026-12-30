'use client';

import { useEffect, useState } from 'react';
import { Buildings, Storefront } from '@phosphor-icons/react';

import { OwnersEditor } from '@/components/hq/owners-editor';
import { RerouteWarning, movesDepot, useRerouteGate } from '@/components/dashboard/reroute-warning';
import { ServiceAreaEditor } from '@/components/hq/service-area-editor';
import { Button, Card, Field, Input, RadioCard } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { EMPTY_DEPOT_FORM, ownerRowsFromDepot, toDepotPayload, type DepotForm } from '@/lib/depots';
import { endpoints } from '@/lib/endpoints';
import { useT } from '@/lib/locale-context';
import { areaToText, parseAreaText } from '@/lib/service-area-text';
import type { DepotAdmin } from '@/lib/types';

function formFromDepot(d: DepotAdmin): DepotForm {
  return {
    code: d.code,
    name: d.name,
    ownershipType: d.ownershipType,
    owners: ownerRowsFromDepot(d),
    address: d.address,
    city: d.city,
    province: d.province,
    lat: String(d.lat),
    lng: String(d.lng),
    serviceRadiusKm: String(d.serviceRadiusKm),
    deliveryFee: String(d.deliveryFee),
    minOrderAmount: d.minOrderAmount == null ? '' : String(d.minOrderAmount),
    contactPhone: d.contactPhone ?? '',
    paymentBankName: d.paymentBankName ?? '',
    paymentBankAccountNumber: d.paymentBankAccountNumber ?? '',
    paymentBankAccountHolder: d.paymentBankAccountHolder ?? '',
    paymentQrisImageUrl: d.paymentQrisImageUrl ?? '',
  };
}

// Design 3b — HQ depot onboarding/edit form. Reuses the shared DepotForm validation
// (EMPTY_DEPOT_FORM / toDepotPayload) and the same create/detail endpoints as the ops
// depot console; only the presentation (RadioCard ownership) differs.
export function DepotForm({
  depot,
  initial,
  submitTo,
  onDone,
  onCancel,
}: {
  depot: DepotAdmin | null;
  // Prefill for a new depot (e.g. an approved franchise application). Ignored when editing.
  initial?: Partial<DepotForm>;
  // Where a NEW depot is posted instead of the plain create (HD-21b: activating a CRM draft).
  submitTo?: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  const [form, setForm] = useState<DepotForm>(
    depot ? formFromDepot(depot) : { ...EMPTY_DEPOT_FORM, ...initial },
  );
  // The drawn area is edited as text and compared with what was loaded, so a save that did
  // not touch it sends nothing (and cannot clobber a change made elsewhere in the meantime).
  const initialArea = areaToText(depot?.serviceArea);
  const [areaText, setAreaText] = useState(initialArea);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // P3-4: subscribers this edit re-routes, said before the second press that saves anyway.
  const reroute = useRerouteGate();
  const { reset: resetReroute } = reroute;
  // Any edit after the warning is a different change: the warning goes, and is asked again.
  useEffect(() => resetReroute(), [form, areaText, resetReroute]);
  const set = (k: keyof DepotForm) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));
  const setOwnership = (v: string) => setForm((f) => ({ ...f, ownershipType: v }));

  async function submit() {
    const parsed = toDepotPayload(form, t);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    const area = parseAreaText(areaText, t);
    if (!area.ok) {
      setError(area.error);
      return;
    }
    // Compared as the text the editor would show, so reflowing the same corners is no edit.
    const areaChanged = areaToText(area.value) !== initialArea;
    if (areaChanged) parsed.value.serviceArea = area.value;
    setBusy(true);
    setError(null);
    try {
      if (depot && (areaChanged || movesDepot(depot, parsed.value))) {
        const goAhead = await reroute.check({
          depotId: depot.id,
          lat: parsed.value.lat,
          lng: parsed.value.lng,
          serviceRadiusKm: parsed.value.serviceRadiusKm,
          ...(areaChanged ? { serviceArea: area.value } : {}),
        });
        if (!goAhead) return;
      }
      // CA-2-53: the stamp goes on the edit only. `api.post` below makes a new depot,
      // and a record that does not exist yet has no version to name.
      if (depot)
        await api.patch(
          endpoints.depots.detail(depot.id),
          { ...parsed.value, seenUpdatedAt: depot.updatedAt },
          true,
        );
      else await api.post(submitTo ?? endpoints.depots.create, parsed.value, true);
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('hq.depots.form.saveError'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="flex flex-col gap-4 p-5">
      <h2 className="text-lg font-bold">
        {depot ? t('hq.depots.form.titleEdit', { name: depot.name }) : t('hq.depots.form.titleNew')}
      </h2>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={t('hq.depots.form.code')} htmlFor="d-code">
          <Input
            id="d-code"
            value={form.code}
            onChange={set('code')}
            placeholder={t('hrFix.hqDepotForm.codeHint')}
          />
        </Field>
        <Field label={t('hq.depots.form.name')} htmlFor="d-name">
          <Input
            id="d-name"
            value={form.name}
            onChange={set('name')}
            placeholder={t('hrFix.hqDepotForm.nameHint')}
          />
        </Field>
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-sm font-medium">{t('hq.depots.form.ownership')}</span>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <RadioCard selected={form.ownershipType === 'HKP'} onSelect={() => setOwnership('HKP')}>
            <Buildings size={22} weight="fill" className="text-brand-600" />
            <span className="text-sm font-semibold">{t('hq.depots.form.central')}</span>
          </RadioCard>
          <RadioCard
            selected={form.ownershipType === 'WARALABA'}
            onSelect={() => setOwnership('WARALABA')}
          >
            <Storefront size={22} weight="fill" className="text-brand-600" />
            <span className="text-sm font-semibold">{t('hq.depots.form.franchise')}</span>
          </RadioCard>
        </div>
      </div>

      {form.ownershipType === 'WARALABA' && (
        <OwnersEditor value={form.owners} onChange={(owners) => setForm((f) => ({ ...f, owners }))} />
      )}

      <Field label={t('hq.depots.form.address')} htmlFor="d-addr">
        <Input
          id="d-addr"
          value={form.address}
          onChange={set('address')}
          placeholder={t('hrFix.hqDepotForm.addressHint')}
        />
      </Field>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={t('hq.depots.form.city')} htmlFor="d-city">
          <Input
            id="d-city"
            value={form.city}
            onChange={set('city')}
            placeholder={t('hrFix.hqDepotForm.cityHint')}
          />
        </Field>
        <Field label={t('hq.depots.form.province')} htmlFor="d-prov">
          <Input
            id="d-prov"
            value={form.province}
            onChange={set('province')}
            placeholder={t('hrFix.hqDepotForm.provinceHint')}
          />
        </Field>
        <Field label={t('hq.depots.form.lat')} htmlFor="d-lat">
          <Input
            id="d-lat"
            inputMode="decimal"
            value={form.lat}
            onChange={set('lat')}
            placeholder="-6.1944"
          />
        </Field>
        <Field label={t('hq.depots.form.lng')} htmlFor="d-lng">
          <Input
            id="d-lng"
            inputMode="decimal"
            value={form.lng}
            onChange={set('lng')}
            placeholder="106.8412"
          />
        </Field>
        <Field
          label={t('hq.depots.form.radius')}
          htmlFor="d-rad"
          hint={t('hq.depots.form.radiusHint')}
        >
          <Input
            id="d-rad"
            inputMode="decimal"
            value={form.serviceRadiusKm}
            onChange={set('serviceRadiusKm')}
            placeholder="5"
          />
        </Field>
        <Field label={t('hq.depots.form.fee')} htmlFor="d-fee">
          <Input
            id="d-fee"
            inputMode="numeric"
            value={form.deliveryFee}
            onChange={set('deliveryFee')}
            placeholder="5000"
          />
        </Field>
        <Field
          label={t('hq.depots.form.minOrder')}
          htmlFor="d-min"
          hint={t('hq.depots.form.minOrderHint')}
        >
          <Input
            id="d-min"
            inputMode="numeric"
            value={form.minOrderAmount}
            onChange={set('minOrderAmount')}
            placeholder="20000"
          />
        </Field>
      </div>

      <ServiceAreaEditor
        value={areaText}
        onChange={setAreaText}
        depotLat={form.lat}
        depotLng={form.lng}
        radiusKm={form.serviceRadiusKm}
      />

      <Field
        label={t('hrFix.hqDepotForm.whatsapp')}
        htmlFor="d-phone"
        hint={t('hrFix.hqDepotForm.whatsappHint')}
      >
        <Input
          id="d-phone"
          inputMode="tel"
          value={form.contactPhone}
          onChange={set('contactPhone')}
          placeholder="081234567890"
        />
      </Field>

      <div className="flex flex-col gap-1.5">
        <span className="text-sm font-medium">{t('hq.depots.form.payment')}</span>
        <p className="text-xs text-muted">{t('hq.depots.form.paymentHint')}</p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label={t('hq.depots.form.bankName')} htmlFor="d-bank">
            <Input
              id="d-bank"
              value={form.paymentBankName}
              onChange={set('paymentBankName')}
              placeholder="BCA"
            />
          </Field>
          <Field label={t('hq.depots.form.accountNumber')} htmlFor="d-acct">
            <Input
              id="d-acct"
              inputMode="numeric"
              value={form.paymentBankAccountNumber}
              onChange={set('paymentBankAccountNumber')}
              placeholder="1234567890"
            />
          </Field>
          <Field label={t('hq.depots.form.accountHolder')} htmlFor="d-holder">
            <Input
              id="d-holder"
              value={form.paymentBankAccountHolder}
              onChange={set('paymentBankAccountHolder')}
              placeholder={t('hrFix.hqDepotForm.ownerHint')}
            />
          </Field>
          <Field
            label={t('hq.depots.form.qris')}
            htmlFor="d-qris"
            hint={t('hq.depots.form.qrisHint')}
          >
            <Input
              id="d-qris"
              value={form.paymentQrisImageUrl}
              onChange={set('paymentQrisImageUrl')}
              placeholder="https://…/qris.png"
            />
          </Field>
        </div>
      </div>

      {error && (
        <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
          {error}
        </p>
      )}
      {reroute.impact && <RerouteWarning impact={reroute.impact} />}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel} disabled={busy}>
          {t('hq.depots.form.cancel')}
        </Button>
        <Button onClick={submit} loading={busy}>
          {depot ? t('hq.depots.form.save') : t('hq.depots.form.create')}
        </Button>
      </div>
    </Card>
  );
}
