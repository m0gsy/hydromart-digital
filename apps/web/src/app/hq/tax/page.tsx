'use client';

import Link from 'next/link';
import { ArrowRight, Invoice } from '@phosphor-icons/react';

import { HqPageHeader } from '@/components/hq/page-header';
import { TaxSettingsCard } from '@/components/tax-settings-card';
import { useT } from '@/lib/locale-context';

// Design 19f — tax & invoice settings. Real payment-service track: loads the network's tax
// settings and saves via PUT. Feeds the invoice template (screen 24d), which reads the
// same live settings.
export default function HqTaxPage() {
  const { t } = useT();
  return (
    <div className="flex flex-col gap-6">
      <HqPageHeader
        icon={Invoice}
        title={t('hq.tax.title')}
        subtitle={t('hq.tax.subtitle')}
        action={
          <Link href="/hq/invoice-template" className="tap-44 inline-flex items-center gap-1.5 text-sm font-semibold text-brand-700 hover:text-brand-800">
            {t('hq.tax.previewLink')}
            <ArrowRight size={15} weight="bold" />
          </Link>
        }
      />

      <TaxSettingsCard />
    </div>
  );
}
