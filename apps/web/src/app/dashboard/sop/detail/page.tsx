'use client';

import { Lock } from '@phosphor-icons/react';

import { RequireAuth } from '@/components/require-auth';
import { SopDetailScreen } from '@/components/sop-detail';
import { CenterState } from '@/components/ui';
import { useAuth } from '@/lib/auth-context';
import { useT } from '@/lib/locale-context';
import { canReadSops } from '@/lib/roles';

function Gate() {
  const { t } = useT();
  const { customer } = useAuth();
  if (!canReadSops(customer?.role)) {
    return (
      <CenterState title={t('hrFix.imports.gateTitle')} icon={<Lock size={40} weight="fill" />}>
        {t('hrFix.imports.gateBody')}
      </CenterState>
    );
  }
  return <SopDetailScreen side="dashboard" />;
}

export default function OwnerSopDetailPage() {
  return (
    <RequireAuth>
      <Gate />
    </RequireAuth>
  );
}
