'use client';

import { useEffect } from 'react';

import { ExternalLink } from '@/components/external-link';
import { api } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { useT } from '@/lib/locale-context';
import { isNativeShell } from '@/lib/platform';
import { useAsync } from '@/lib/use-async';
import { franchise as franchiseID } from '@/lib/dictionaries/id/franchise';
import { franchise as franchiseEN } from '@/lib/dictionaries/en/franchise';

/**
 * Partner applications live in the AI web form. When the server gives its URL (`url` set), this
 * page is a notice plus a button to that form (the web also redirects); without one, or when the
 * lookup fails, a short "moved, try later" notice. Nothing renders while the answer loads.
 */
export default function FranchiseApplicationPage() {
  const { locale } = useT();
  const copy = locale === 'en' ? franchiseEN : franchiseID;
  const lead = useAsync<{ url: string | null }>(() => api.get(endpoints.franchiseApps.leadForm), []);
  const url = lead.data?.url ?? null;

  useEffect(() => {
    if (url && !isNativeShell()) window.location.replace(url);
  }, [url]);

  if (lead.loading) return null;
  if (!url) {
    return (
      <div className="mx-auto max-w-[640px]">
        <h1 className="text-[22px] font-extrabold tracking-[-0.02em]">{copy.title}</h1>
        <p className="mt-3 text-[14px] leading-relaxed">{copy.unavailableNotice}</p>
      </div>
    );
  }
  return (
    <div className="mx-auto max-w-[640px]">
      <h1 className="text-[22px] font-extrabold tracking-[-0.02em]">{copy.title}</h1>
      <p className="mt-3 text-[14px] leading-relaxed">{copy.movedNotice}</p>
      <ExternalLink
        href={url}
        className="mt-5 inline-flex rounded-[10px] bg-brand-600 px-5 py-2.5 text-[14px] font-bold text-white"
      >
        {copy.openForm}
      </ExternalLink>
    </div>
  );
}
