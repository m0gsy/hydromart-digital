'use client';

import { useState } from 'react';

import { useToast } from '@/components/toast';
import { Button, Field, Input } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { endpoints } from '@/lib/endpoints';
import { useT } from '@/lib/locale-context';

interface Sent {
  phoneMasked: string;
  oldPhoneMasked: string;
  /** False when the old number refused its SMS: the authenticator is then the only way to finish. */
  oldCodeSent: boolean;
  /** This account has an authenticator, which is taken instead of the code to the old number. */
  appCodeAccepted: boolean;
}

/** Refusals that are about the old number or the authenticator. */
const PROOF_ERRORS = new Set([
  'AUTH_OLD_PHONE_CODE_INVALID',
  'AUTH_PHONE_CHANGE_PROOF_REQUIRED',
  'AUTH_TOTP_INVALID',
  'AUTH_TOTP_LOCKED',
]);

/** Refusals after which the codes on this screen are worth nothing: back to the number, to send new ones. */
const START_OVER = new Set([
  'AUTH_OTP_MAX_ATTEMPTS',
  'AUTH_OTP_EXPIRED',
  'AUTH_NO_PENDING_PHONE_CHANGE',
  'AUTH_PHONE_TAKEN',
]);

/** Authenticator apps show `123 456`, and people type what they see. */
const bare = (typed: string) => typed.replace(/\s/g, '');

/**
 * K1.4 — the number was the login identity and the one thing nobody could change.
 *
 * Two steps, because moving an identity on one request is the same shape as stealing one.
 * The second step sends only codes: the destination lives on the server's stored
 * challenge, so a code proving control of one number can never move the account onto
 * another. This screen never sends the new number twice, and that is on purpose.
 *
 * F-002: two codes, one from each number. Being signed in does not show that the person at the screen
 * owns the account. Somebody whose old number is gone answers with their authenticator, if they have one.
 *
 * On success the server revokes every session, including this one. So the last thing this
 * does is sign out locally — the alternative is a screen holding a token the server has
 * already thrown away, which fails on the next request with nothing to explain it.
 */
export function ChangePhone({ currentPhone }: { currentPhone: string }) {
  const { t } = useT();
  const { toast } = useToast();
  const { signOut } = useAuth();

  const [open, setOpen] = useState(false);
  /** Null until the codes have been sent; then the masked destinations the server reports. */
  const [sent, setSent] = useState<Sent | null>(null);
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  /** From the old number, or from the authenticator while `withApp`. */
  const [proof, setProof] = useState('');
  const [withApp, setWithApp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The error is about `proof`, not about the code from the new number. */
  const [aboutProof, setAboutProof] = useState(false);

  function reset() {
    setOpen(false);
    setSent(null);
    setPhone('');
    setCode('');
    setProof('');
    setWithApp(false);
    setError(null);
  }

  async function sendCode() {
    if (!phone.trim()) {
      setError(t('hrFix.accountEdit.newPhoneRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setAboutProof(false);
      const answer = await api.post<Sent>(endpoints.auth.requestPhoneChange, { phone: phone.trim() }, true);
      setCode('');
      setProof('');
      setWithApp(answer.oldCodeSent === false);
      setSent(answer);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('hrFix.accountEdit.sendFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    setAboutProof(Boolean(code.trim()));
    if (!code.trim()) {
      setError(t('hrFix.accountEdit.codeRequired'));
      return;
    }
    if (!proof.trim()) {
      setError(t(withApp ? 'hrFix.accountEdit.appCodeRequired' : 'hrFix.accountEdit.oldCodeRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // Only the codes. The number is not sent again — see the note above.
      await api.post(
        endpoints.auth.confirmPhoneChange,
        { code: bare(code), [withApp ? 'appCode' : 'oldCode']: bare(proof) },
        true,
      );
      toast(t('hrFix.accountEdit.changed'), 'success');
      signOut();
    } catch (err) {
      const refusal = err instanceof ApiError ? (err.code ?? '') : '';
      setAboutProof(PROOF_ERRORS.has(refusal));
      if (START_OVER.has(refusal)) setSent(null);
      setError(err instanceof ApiError ? err.message : t('hrFix.accountEdit.confirmFailed'));
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <Field label={t('hrFix.accountEdit.phone')} hint={t('hrFix.accountEdit.phoneIsLogin')}>
        <div className="flex items-center justify-between gap-3">
          <span className="text-[15px] font-semibold">{currentPhone}</span>
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="tap-44 text-[12.5px] font-bold text-brand-700 hover:text-brand-800"
          >
            {t('hrFix.accountEdit.changePhone')}
          </button>
        </div>
      </Field>
    );
  }

  return (
    /*
     * CA-3-67. This block renders INSIDE the profile <form> (account/edit/page.tsx:184-220),
     * whatever the comment above it claims. Every button here is `type="button"`, so the
     * buttons were never the problem — implicit submission was: Enter in a text field
     * submits the enclosing form, so a customer typing their new number and pressing Enter
     * SAVED THEIR PROFILE and never sent the code. The screen looked like it did nothing.
     *
     * Keydown bubbles, so one handler on the wrapper covers the number field and the code
     * field, and it runs the same action the primary button runs — Enter now means what the
     * button means, which is what a reader assumes it already meant. A button keeps its own
     * Enter: on "Cancel" it must cancel.
     */
    <div
      className="flex flex-col gap-3 rounded-[14px] border border-app p-3"
      onKeyDown={(e) => {
        if (e.key !== 'Enter' || e.target instanceof HTMLButtonElement) return;
        e.preventDefault();
        if (!busy) void (sent === null ? sendCode() : confirm());
      }}
    >
      {sent === null ? (
        <Field
          label={t('hrFix.accountEdit.newPhone')}
          htmlFor="change-phone-new"
          hint={t('hrFix.accountEdit.phoneIsLogin')}
          error={error ?? undefined}
        >
          <Input
            id="change-phone-new"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
        </Field>
      ) : (
        <>
          <Field
            label={t('hrFix.accountEdit.code')}
            htmlFor="change-phone-code"
            hint={t('hrFix.accountEdit.codeSentTo', { phone: sent.phoneMasked })}
            error={aboutProof ? undefined : (error ?? undefined)}
          >
            <Input
              id="change-phone-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </Field>
          <Field
            label={t(withApp ? 'hrFix.accountEdit.appCode' : 'hrFix.accountEdit.oldCode')}
            htmlFor="change-phone-proof"
            hint={
              withApp
                ? t('hrFix.accountEdit.appCodeHint')
                : t('hrFix.accountEdit.oldCodeSentTo', { phone: sent.oldPhoneMasked })
            }
            error={aboutProof ? (error ?? undefined) : undefined}
          >
            <Input
              id="change-phone-proof"
              // A recovery code has letters in it.
              inputMode={withApp ? 'text' : 'numeric'}
              autoComplete="off"
              value={proof}
              onChange={(e) => setProof(e.target.value)}
            />
          </Field>
          {sent.appCodeAccepted && sent.oldCodeSent !== false && (
            <button
              type="button"
              onClick={() => {
                setWithApp(!withApp);
                setProof('');
                setError(null);
              }}
              className="tap-44 self-start text-left text-[12.5px] font-bold text-brand-700 hover:text-brand-800"
            >
              {t(withApp ? 'hrFix.accountEdit.useOldNumber' : 'hrFix.accountEdit.useAppCode')}
            </button>
          )}
        </>
      )}
      {/* On the first step too: an old number that is dead can stop the change right there. */}
      {!sent?.appCodeAccepted && <p className="text-xs text-muted">{t('hrFix.accountEdit.oldNumberLost')}</p>}
      <div className="flex gap-2">
        <Button type="button" loading={busy} onClick={sent === null ? sendCode : confirm}>
          {sent === null
            ? t('hrFix.accountEdit.sendCode')
            : t('hrFix.accountEdit.confirmChange')}
        </Button>
        <Button type="button" variant="secondary" disabled={busy} onClick={reset}>
          {t('hrFix.accountEdit.cancelChange')}
        </Button>
      </div>
    </div>
  );
}
