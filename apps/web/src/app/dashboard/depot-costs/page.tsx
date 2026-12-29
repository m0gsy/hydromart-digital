'use client';

import { Lock } from '@phosphor-icons/react';

import { DepotCosts } from '@/components/depot-costs';
import { RequireAuth } from '@/components/require-auth';
import { CenterState } from '@/components/ui';
import { useAuth } from '@/lib/auth-context';
import { useT } from '@/lib/locale-context';
import { canManageDepotCosts } from '@/lib/roles';

function Gate() {
  const { t } = useT();
  const { customer } = useAuth();
  if (!canManageDepotCosts(customer?.role)) {
    return (
      <CenterState title={t('hrFix.imports.gateTitle')} icon={<Lock size={40} weight="fill" />}>
        {t('hrFix.imports.gateBody')}
      </CenterState>
    );
  }
  return <DepotCosts importHref="/dashboard/depot-costs/import" />;
}

export default function OwnerDepotCostsPage() {
  return (
    <RequireAuth>
      <Gate />
    </RequireAuth>
  );
}
