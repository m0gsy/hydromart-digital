'use client';

import Link from 'next/link';
import { ArrowLeft, CheckCircle, Copy, Ticket } from '@phosphor-icons/react';

import { useState } from 'react';

import { RequireAuth } from '@/components/require-auth';
import { VoucherScopeNote } from '@/components/voucher-scope-note';
import { ErrorState, Skeleton } from '@/components/ui';
import { api } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { formatDateTime, formatIDR } from '@/lib/format';
import { useT } from '@/lib/locale-context';
import { useAsync } from '@/lib/use-async';
import type { MyVoucher, VoucherStatus } from '@/lib/types';

// Faded rendering for spent/expired/sold-out vouchers (mirrors the /rewards wallet).
const VOUCHER_MUTED: Record<VoucherStatus, boolean> = {
  AVAILABLE: false,
  USED: true,
  EXPIRED: true,
  UPCOMING: false,
  SOLD_OUT: true,
};

/*
 * CA-3-42: the wallet never said which of these a voucher was.
 *
 * Only AVAILABLE can be spent today. UPCOMING was drawn exactly like AVAILABLE — full
 * opacity AND a "Pakai" button — so a voucher that does not work yet was offered as one
 * that does, and the customer found out at checkout. USED, EXPIRED and SOLD_OUT were faded
 * but unlabelled, which says "something is wrong with this" without saying what.
 */
const USABLE_NOW: Record<VoucherStatus, boolean> = {
  AVAILABLE: true,
  USED: false,
  EXPIRED: false,
  UPCOMING: false,
  SOLD_OUT: false,
};

const STATUS_TONE: Record<VoucherStatus, string> = {
  AVAILABLE: 'text-[color:var(--success)]',
  UPCOMING: 'text-[color:var(--warning)]',
  USED: 'text-muted',
  EXPIRED: 'text-muted',
  SOLD_OUT: 'text-muted',
};

/** Copy + "use it" for one voucher the customer actually holds. */
function VoucherActions({ code }: { code: string }) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked — the code is on screen, same fallback as /rewards */
    }
  }

  return (
    <div className="mt-2.5 flex items-center gap-2">
      <button
        type="button"
        onClick={copy}
        className="inline-flex items-center gap-1.5 rounded-full border border-app px-3 py-1.5 text-[12px] font-bold transition-colors hover:bg-brand-50"
      >
        {copied ? <CheckCircle size={14} weight="fill" /> : <Copy size={14} weight="bold" />}
        {copied ? t('profile.rewards.wallet.copied') : t('profile.rewards.wallet.copy')}
      </button>
      <Link
        href={`/checkout?voucher=${encodeURIComponent(code)}`}
        className="inline-flex items-center rounded-full bg-brand-600 px-3 py-1.5 text-[12px] font-bold text-on-brand transition-colors hover:bg-brand-700"
      >
        {t('profile.rewards.wallet.use')}
      </Link>
    </div>
  );
}

function VouchersInner() {
  const { t } = useT();
  const { data, error, loading, reload } = useAsync<MyVoucher[]>(() =>
    api.get(endpoints.vouchers.me, true),
  );

  return (
    <div className="mx-auto flex w-full max-w-[720px] flex-col gap-5">
      <div className="flex items-center gap-3">
        <Link
          href="/account"
          aria-label={t('nav.account')}
          className="flex h-11 w-11 items-center justify-center rounded-full border border-app transition-colors hover:bg-brand-50"
        >
          <ArrowLeft size={18} weight="bold" />
        </Link>
        <h1 className="hidden text-[22px] font-extrabold tracking-tight sm:block">{t('profile.rewards.wallet.title')}</h1>
      </div>

      {loading ? (
        <Skeleton className="h-28 w-full rounded-2xl" />
      ) : error ? (
        <ErrorState message={error} onRetry={reload} />
      ) : !data || data.length === 0 ? (
        <div
          className="rounded-2xl border border-app p-8 text-center text-sm text-muted"
          style={{ background: 'var(--surface-muted)' }}
        >
          {t('profile.rewards.wallet.empty')}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          {data.map((v) => {
            const muted = VOUCHER_MUTED[v.status];
            const fixed = v.discountType === 'FIXED';
            const discount =
              v.discountType === 'FREE_UNIT'
                ? t('profile.rewards.wallet.freeUnit', { n: v.value })
                : fixed
                  ? formatIDR(v.value)
                  : t('profile.rewards.wallet.pct', { pct: v.value });
            return (
              <div
                key={v.code}
                className={`surface relative flex items-center gap-3.5 rounded-[18px] border border-app px-[18px] py-4 ${muted ? 'opacity-60' : ''}`}
              >
                <span
                  className="absolute -left-[9px] top-1/2 h-[18px] w-[18px] -translate-y-1/2 rounded-full"
                  style={{ background: 'var(--surface-muted)' }}
                />
                <span
                  className="absolute -right-[9px] top-1/2 h-[18px] w-[18px] -translate-y-1/2 rounded-full"
                  style={{ background: 'var(--surface-muted)' }}
                />
                <span
                  className={`flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-xl ${fixed ? 'bg-[color:var(--warning-bg)]' : 'bg-brand-50'}`}
                >
                  <Ticket size={22} weight="fill" className={fixed ? 'text-[color:var(--warning)]' : 'text-brand-600'} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[15px] font-extrabold leading-tight">{discount}</div>
                  <div className="mt-0.5 truncate text-xs text-muted">
                    {v.description ?? t('profile.rewards.wallet.minSpend', { amount: formatIDR(v.minSpend) })}
                  </div>
                  <VoucherScopeNote
                    productId={v.productId}
                    productIds={v.productIds}
                    categoryId={v.categoryId}
                    minUnits={v.minUnits}
                  />
                  <div className="mt-2 flex items-center gap-2">
                    <code className="rounded-[7px] border border-dashed border-app px-[9px] py-[3px] font-mono text-xs font-bold tracking-wide">
                      {v.code}
                    </code>
                    {v.validUntil && (
                      <span className="text-[11.5px] text-muted">
                        {t('profile.rewards.wallet.until', {
                          date: formatDateTime(v.validUntil).split(',')[0] ?? '',
                        })}
                      </span>
                    )}
                  </div>
                  {/*
                    K1.2: the wallet used to stop at showing the code. Copy is the same
                    control /rewards already gives the referral code, and "Pakai" is a link
                    rather than an apply API — checkout already loads the customer's
                    vouchers and already has the field, so all this screen owes it is the
                    code in the URL. Spent and expired vouchers get neither.
                  */}
                  {/* CA-3-42: say which state this is, always — and only offer "Pakai"
                      for the one state that can actually be spent today. */}
                  <div className={`mt-1.5 text-[11.5px] font-bold ${STATUS_TONE[v.status]}`}>
                    {t(`profile.rewards.wallet.status.${v.status}`)}
                  </div>
                  {USABLE_NOW[v.status] && <VoucherActions code={v.code} />}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default function VouchersPage() {
  return (
    <RequireAuth>
      <VouchersInner />
    </RequireAuth>
  );
}
