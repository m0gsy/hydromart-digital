'use client';

import { useCallback, useEffect, useState } from 'react';

import { Sheet } from '@/components/overlay';
import { PrivacyLink } from '@/components/privacy-sheet';
import { TermsLink } from '@/components/terms-sheet';
import { Button } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { endpoints } from '@/lib/endpoints';
import { useT } from '@/lib/locale-context';
import type { ConsentState } from '@/lib/types';

/**
 * F-035: asks a signed-in customer whose account has no Terms or Privacy consent on record.
 *
 * Only for "never asked". Consent given under older wording stays valid, and that notice lives in
 * Akun. It can be put off, because the server blocks nothing over a missing answer; it then comes
 * back the next time the app opens.
 */
export function ConsentPrompt() {
  const { t } = useT();
  const { customer } = useAuth();
  const customerId = customer?.role === 'CUSTOMER' ? customer.id : null;
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setOpen(false);
    if (!customerId) return;
    let current = true;
    api
      .get<ConsentState[]>(endpoints.pdp.consents, true)
      .then((rows) => {
        if (current) setOpen(rows.some((row) => row.mandatory && !row.decidedAt));
      })
      // Unreadable now: say nothing over it, the next opening asks again.
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [customerId]);

  const later = useCallback(() => setOpen(false), []);

  async function agree() {
    setSaving(true);
    setFailed(false);
    try {
      await api.post(endpoints.pdp.consentAccept, {}, true);
      setOpen(false);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Sheet
      open={open}
      onClose={later}
      title={t('account.consentPrompt.title')}
      footer={
        <div className="flex flex-col gap-2 sm:flex-row-reverse">
          <Button type="button" className="sm:flex-1" loading={saving} onClick={agree}>
            {t('account.consentPrompt.agree')}
          </Button>
          <Button type="button" className="sm:flex-1" variant="secondary" disabled={saving} onClick={later}>
            {t('account.consentPrompt.later')}
          </Button>
        </div>
      }
    >
      <div className="space-y-3 text-sm leading-relaxed">
        <p>{t('account.consentPrompt.why')}</p>
        <p>
          {t('account.consentPrompt.statement')}
          <PrivacyLink>{t('auth.register.consentPrivacy')}</PrivacyLink>
          {t('auth.register.consentMid')}
          <TermsLink>{t('auth.register.consentTerms')}</TermsLink>
          {t('auth.register.consentPost')}
        </p>
        <p className="text-muted">{t('account.consentPrompt.laterNote')}</p>
        {failed && (
          <p className="font-medium text-[color:var(--danger)]" role="alert">
            {t('account.consentPrompt.saveError')}
          </p>
        )}
      </div>
    </Sheet>
  );
}
