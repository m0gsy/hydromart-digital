'use client';

import { Invoice, Lock } from '@phosphor-icons/react';

import { RequireAuth } from '@/components/require-auth';
import { TaxSettingsCard } from '@/components/tax-settings-card';
import { CenterState } from '@/components/ui';
import { useAuth } from '@/lib/auth-context';
import { useDepot } from '@/lib/depot-context';
import { useT } from '@/lib/locale-context';
import { ownerCan } from '@/lib/roles';

/** Tax and invoice identity of a franchise owner's own depot (owner decision 2026-12-29). The network's is /hq/tax. */
function Gate() {
  const { t } = useT();
  const { customer } = useAuth();
  const { scopedId, selected, depots } = useDepot();
  if (!ownerCan('ownerMoney', customer?.role)) {
    return (
      <CenterState title={t('dashC.ownDepot.taxGateTitle')} icon={<Lock size={40} weight="fill" />}>
        {t('dashC.ownDepot.taxGateBody')}
      </CenterState>
    );
  }
  const depot = selected ?? depots.find((d) => d.id === scopedId) ?? null;
  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center gap-2">
        <Invoice size={24} weight="fill" className="text-brand-500" />
        <div>
          <h1 className="text-2xl font-bold">{t('hq.tax.title')}</h1>
          {depot && <p className="text-sm text-muted">{depot.name}</p>}
        </div>
      </div>
      {/* One form per depot: an edit begun for one must not be saved to the other. */}
      {scopedId && <TaxSettingsCard key={scopedId} depotId={scopedId} />}
    </div>
  );
}

export default function OwnerTaxPage() {
  return (
    <RequireAuth>
      <Gate />
    </RequireAuth>
  );
}
