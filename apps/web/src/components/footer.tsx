'use client';

import Link from 'next/link';

import { useT } from '@/lib/locale-context';
import { ExternalLink } from '@/components/external-link';
import { BrandMark } from '@/components/ui';

// Site footer, rendered once in the root layout below <main>. Deep-teal band
// (1c Fresh Flow) spanning full width with a centered inner container. Items
// with an href render as real links; the rest are plain text (no dead ends).
// Static content — no data fetching. ('use client' kept for the icon import.)

type FooterLink = { label: string; href?: string };

export function Footer() {
  const { t } = useT();

  const COLUMNS: { heading: string; links: FooterLink[] }[] = [
    {
      heading: t('auth.footer.shop'),
      links: [
        { label: t('auth.footer.allProducts'), href: '/products' },
        // Searches, not category ids: the ids are database-generated and the footer is
        // static. Still a real filter — three identical "all products" links were not.
        { label: t('auth.footer.gallonRefill'), href: '/products?search=galon' },
        { label: t('auth.footer.bottled'), href: '/products?search=botol' },
      ],
    },
    {
      heading: t('auth.footer.account'),
      links: [
        { label: t('auth.footer.myOrders'), href: '/orders' },
        { label: t('auth.footer.rewards'), href: '/rewards' },
        { label: t('auth.footer.address'), href: '/addresses' },
      ],
    },
    {
      heading: t('auth.footer.help'),
      links: [
        { label: t('auth.footer.howToOrder'), href: '/help' },
        { label: t('auth.footer.becomePartner'), href: 'https://depothydromart.id/' },
        { label: 'hello@hydromart-digital.com', href: 'mailto:hello@hydromart-digital.com' },
      ],
    },
  ];

  // Hidden below `sm:`, where a four-column link farm under every screen is web furniture
  // the app has no use for. The two links that are not furniture — the privacy policy and
  // the account-deletion page Play requires to be reachable in-app — moved into /account in
  // the same change, so hiding this never takes them away.
  return (
    <footer className="bg-deep-teal mt-10 hidden text-white sm:block">
      <div className="mx-auto w-full max-w-[1216px] px-5 pb-[30px] pt-11 sm:px-8">
        <div className="grid grid-cols-1 gap-8 sm:grid-cols-2 lg:grid-cols-[1.4fr_1fr_1fr_1fr]">
          <div className="flex flex-col gap-3">
            <BrandMark on="panel" />
            <p className="max-w-[280px] text-[13.5px] leading-[1.55] text-white/65">
              {t('auth.footer.tagline')}
            </p>
          </div>

          {COLUMNS.map((col) => (
            <nav key={col.heading} aria-label={col.heading} className="flex flex-col gap-2.5 text-[13.5px]">
              <h2 className="text-[13.5px] font-extrabold">{col.heading}</h2>
              {col.links.map((link) =>
                link.href?.startsWith('https:') ? (
                  <ExternalLink key={link.label} href={link.href} className="text-white/65 hover:text-white">
                    {link.label}
                  </ExternalLink>
                ) : link.href ? (
                  /* prefetch={false}: a footer link is a destination somebody scrolls to
                     find, not the next screen. These sat below the fold on every page and
                     were prefetched anyway — /products?search=galon competed with the tab
                     bar's own /products prefetch for the same budget. */
                  <Link
                    key={link.label}
                    href={link.href}
                    prefetch={false}
                    className="text-white/65 hover:text-white"
                  >
                    {link.label}
                  </Link>
                ) : (
                  <span key={link.label} className="text-white/65">
                    {link.label}
                  </span>
                ),
              )}
            </nav>
          ))}
        </div>

        <div className="mt-8 flex flex-col gap-2 border-t border-white/15 pt-5 text-[13px] text-white/65 sm:flex-row sm:items-center sm:justify-between">
          <span>{t('auth.footer.copyright')}</span>
          <span className="flex gap-4">
            {/* CA-3-51: desktop was orphaned too — the terms page had no link outside the
                must-accept banner in /account. */}
            <Link href="/syarat-ketentuan" prefetch={false} className="text-white/65 hover:text-white">
              {t('account.consents.purpose.TERMS')}
            </Link>
            <Link href="/kebijakan-privasi" prefetch={false} className="text-white/65 hover:text-white">
              {t('privacy.title')}
            </Link>
            {/* Play wants the account-deletion page reachable without signing in; a footer
                link is also how the reviewer finds it from the listing URL. */}
            <Link href="/hapus-akun" prefetch={false} className="text-white/65 hover:text-white">
              {t('deleteAccount.navLabel')}
            </Link>
          </span>
        </div>
      </div>
    </footer>
  );
}
