'use client';

import Link from 'next/link';
import { useState } from 'react';

import { api } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { useAsync } from '@/lib/use-async';
import { useT } from '@/lib/locale-context';
import type { Promotion } from '@/lib/types';
import { resolveDeepLink } from '@/lib/deep-link';

// Home promo duo (public promo feed). A discovery surface: renders nothing while
// loading, on error, or when empty — never blocks the page. The first promo is a
// deep-teal card whose CTA copies its voucher code; the second is an amber card
// whose CTA links to the shop.

function CodePill({ code, teal }: { code: string; teal: boolean }) {
  return (
    <span
      className={
        teal
          ? 'rounded-[10px] border-[1.5px] border-dashed border-white/45 px-3.5 py-1.5 font-mono text-[13px] font-bold tracking-[0.08em]'
          : 'rounded-[10px] border-[1.5px] border-dashed border-[rgba(122,90,15,0.4)] px-3.5 py-1.5 font-mono text-[13px] font-bold tracking-[0.08em] text-[#5c3d05] dark:text-[color:var(--warning)]'
      }
    >
      {code}
    </span>
  );
}

function TealCard({ promo }: { promo: Promotion }) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);

  async function copy() {
    if (!promo.voucherCode) return;
    try {
      await navigator.clipboard.writeText(promo.voucherCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard unavailable — no-op */
    }
  }

  return (
    <div className="bg-deep-teal flex h-full flex-col justify-between gap-5 rounded-[22px] p-7 text-white shadow-card">
      <div>
        <h2 className="text-[22px] font-extrabold tracking-tight">{promo.title}</h2>
        {promo.subtitle && <p className="mt-1.5 text-sm text-white/75">{promo.subtitle}</p>}
      </div>
      {promo.voucherCode && (
        <div className="flex items-center gap-3">
          <CodePill code={promo.voucherCode} teal />
          <button
            onClick={copy}
            className="inline-flex rounded-full bg-white px-[18px] py-[9px] text-[13.5px] font-extrabold text-deep-teal transition-transform hover:scale-[1.03]"
          >
            {copied ? t('home.promo.copied') : t('home.promo.copyCode')}
          </button>
        </div>
      )}
    </div>
  );
}

/** Exported for CA-3-61's test: the carousel picks a card variant, the test needs this one. */
export function AmberCard({ promo }: { promo: Promotion }) {
  const { t } = useT();
  return (
    /*
     * CA-3-61 — in dark mode this card was amber text on an amber card.
     *
     * The background is a literal `bg-amber-50` with no dark variant, so it stayed a pale
     * cream block; the title and subtitle switched to `var(--warning)`, which in dark mode
     * is #e0b64a. Pale amber on pale cream: the title of a promotion, and the line that
     * explains it, both effectively invisible on the home screen.
     *
     * Both halves move together now. `--warning-bg` is the token that already pairs with
     * `--warning` in each theme, so the card is cream in light and a translucent amber in
     * dark, and the text stays readable on whichever it is.
     */
    <div className="flex h-full flex-col justify-between gap-5 rounded-[22px] bg-[color:var(--warning-bg)] p-7 shadow-card">
      <div>
        <h2 className="text-[22px] font-extrabold tracking-tight text-[#3e2a02] dark:text-[color:var(--warning)]">
          {promo.title}
        </h2>
        {promo.subtitle && (
          <p className="mt-1.5 text-sm text-[#5c3d05] dark:text-[color:var(--warning)]">
            {promo.subtitle}
          </p>
        )}
      </div>
      <div className="flex items-center gap-3">
        {promo.voucherCode && <CodePill code={promo.voucherCode} teal={false} />}
        {/* `ctaHref` is server data typed by whoever created the promotion, and it went
            into `href` unread. An absolute URL there navigates the WebView off the app;
            a path this binary pruned is a blank screen with no way back. `resolveDeepLink`
            is the check that already exists for App Links and notification taps — the
            mechanism was built, this call site just never used it. */}
        <Link
          href={(promo.ctaHref && resolveDeepLink(promo.ctaHref)) || '/products'}
          className="inline-flex rounded-full bg-[#8a6a1f] px-[18px] py-[9px] text-[13.5px] font-extrabold text-white transition-transform hover:scale-[1.03]"
        >
          {promo.ctaLabel || t('home.promo.shopNow')}
        </Link>
      </div>
    </div>
  );
}

/** The network's banners, plus the shopper's own depot's. */
export function PromoCarousel({ depotId = null }: { depotId?: string | null }) {
  const { t } = useT();
  const { data, loading, error } = useAsync<Promotion[]>(
    // Audit F-13: home banners are reference data, not live state.
    () => api.getCached<Promotion[]>(endpoints.promotions.list(depotId)),
    [depotId],
  );

  const first = data?.[0];
  if (loading || error || !first) return null;
  const second = data[1];

  return (
    <section className="flex flex-col gap-3" aria-label={t('home.promo.aria')}>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <TealCard promo={first} />
        {second && <AmberCard promo={second} />}
      </div>
      {/*
        H2. This was gated on `data.length > 2`, and it is the ONLY inbound link the
        252-line /promo screen has — so a depot running one or two promotions had a screen
        nobody could reach at all. Production ran zero on 22 Aug 2026.

        The old reason ("the carousel already shows every promo") does not survive reading
        the page it gates: /promo also lists the customer's vouchers and the products a
        promo applies to, neither of which this duo draws. It is never redundant, so the
        link shows whenever the carousel does.
      */}
      <Link href="/promo" className="self-end text-sm font-extrabold text-brand-800 hover:underline">
        {t('home.promo.seeAll')}
      </Link>
    </section>
  );
}
