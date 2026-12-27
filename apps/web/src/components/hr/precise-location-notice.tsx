'use client';

import { useEffect, useState } from 'react';
import { MapPinArea } from '@phosphor-icons/react';

import { onResume } from '@/lib/app-lifecycle';
import { callPlugin } from '@/lib/capacitor';
import { approximateOnly } from '@/lib/geo';
import { useT } from '@/lib/locale-context';

/**
 * Whether this phone's app holds only "Perkiraan" right now. Read again whenever the app comes
 * back to the front — which is what returning from Settings is.
 */
export function useApproximateOnly(): boolean {
  const [approximate, setApproximate] = useState(false);

  useEffect(() => {
    let alive = true;
    const check = () => {
      void approximateOnly().then((yes) => {
        if (alive) setApproximate(yes);
      });
    };
    check();
    const stop = onResume(check);
    return () => {
      alive = false;
      stop();
    };
  }, []);

  return approximate;
}

/**
 * Says so when this phone's app holds only "Perkiraan" (Android's approximate location).
 *
 * 2026-11-25: 44 of the 56 staff who punched that week were in that state, and with the HR fence
 * switched off nothing told them — their punches carried a point up to kilometres away, and the
 * courier shift check-in refused them at the depot door. The phone has to be switched in
 * Settings by the person holding it, so the notice names where, and its button opens this app's
 * page there (2026-12-27; `AppSettingsPlugin`). The written path stays: a button that a phone
 * cannot honour does nothing.
 *
 * It never blocks a check-in (the server decides what a fix is worth) and never asks for a
 * permission itself: the fix's own request is the one dialog, and a second one burns the two
 * answers Android allows. It goes away once the switch is made.
 */
export function PreciseLocationNotice({ className = '' }: { className?: string }) {
  const { t } = useT();
  const approximate = useApproximateOnly();

  if (!approximate) return null;
  return (
    // The ink sits on the card's own line: amber-800 on the always-light amber-50 ground, in both
    // themes (scripts/check-theme-tokens.mjs). The icon and the text inherit it.
    <div role="status" className={`flex items-start gap-2.5 rounded-2xl bg-amber-50 px-3.5 py-3 text-amber-800 ${className}`}>
      <MapPinArea size={18} weight="fill" aria-hidden className="mt-0.5 shrink-0" />
      <div className="text-xs leading-snug">
        <p>
          <span className="font-bold">{t('hrFix.preciseLocation.title')}</span>{' '}
          {t('hrFix.preciseLocation.body')}
        </p>
        <button
          type="button"
          onClick={() => callPlugin('AppSettings', 'open')}
          className="mt-2.5 inline-flex min-h-11 items-center rounded-full bg-white px-4 text-sm font-bold text-amber-800"
        >
          {t('hrFix.preciseLocation.openSettings')}
        </button>
      </div>
    </div>
  );
}
