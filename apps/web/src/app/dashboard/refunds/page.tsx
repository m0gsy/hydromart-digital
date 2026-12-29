'use client';

import { Lock } from '@phosphor-icons/react';

import { RefundQueue } from '@/components/refund-queue';
import { RequireAuth } from '@/components/require-auth';
import { CenterState } from '@/components/ui';
import { useAuth } from '@/lib/auth-context';
import { useT } from '@/lib/locale-context';
import { canDecideRefunds } from '@/lib/roles';

function Gate() {
  const { t } = useT();
  const { customer } = useAuth();
  if (!canDecideRefunds(customer?.role)) {
    return (
      <CenterState title={t('hrFix.imports.gateTitle')} icon={<Lock size={40} weight="fill" />}>
        {t('hrFix.imports.gateBody')}
      </CenterState>
    );
  }
  return <RefundQueue side="dashboard" />;
}

export default function OwnerRefundsPage() {
  return (
    <RequireAuth>
      <Gate />
    </RequireAuth>
  );
}
