'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowRight,
  ArrowsClockwise,
  CaretDown,
  CheckCircle,
  Coin,
  Copy,
  Crown,
  Drop,
  Gift,
  Medal,
  ShoppingBag,
  Sparkle,
  Storefront,
  Ticket,
  WarningCircle,
} from '@phosphor-icons/react';

import { RequireAuth } from '@/components/require-auth';
import { Sheet } from '@/components/overlay';
import { VoucherScopeNote } from '@/components/voucher-scope-note';
import { Button, Card, ErrorState, Field, Input, Segmented, Skeleton } from '@/components/ui';
import { useToast } from '@/components/toast';
import { api, ApiError } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { tierLabel } from '@/lib/code-labels';
import { fetchAllPages } from '@/lib/fetch-all-pages';
import { formatDateTime, formatIDR } from '@/lib/format';
import { useLocation } from '@/lib/location-context';
import { useT } from '@/lib/locale-context';
import { tierProgress } from '@/lib/loyalty';
import { useLoyaltyRules } from '@/lib/loyalty-rules';
import { useReferralRules } from '@/lib/referral-rules';
import { useAsync } from '@/lib/use-async';
import type {
  LoyaltyAccount,
  MyVoucher,
  Page,
  PointsTransaction,
  Depot,
  RedemptionListItem,
  RedemptionStatus,
  ReferralSummary,
  RewardItem,
  RewardRedemption,
  TierBenefit,
  VoucherStatus,
} from '@/lib/types';

const idr = (n: number) => n.toLocaleString('id-ID');

const GRADIENT = 'linear-gradient(120deg,#0b4d57,#0c97ac)';

/* ============================ Hero (membership + points) ============================ */

function Hero({
  account,
  tiers,
  onRedeemClick,
}: {
  account: LoyaltyAccount;
  tiers: TierBenefit[];
  onRedeemClick: () => void;
}) {
  const { t } = useT();
  const ladder = [...tiers].sort((a, b) => a.threshold - b.threshold);
  const progress = tierProgress(ladder, account.lifetimePoints);
  /*
   * There is deliberately no "poin kamu senilai Rp X" line here any more.
   *
   * It used to read `Math.round(pointsBalance * 10)` — an invented rate. No backend
   * defines a point-to-rupiah conversion at all: rewards are bought with `pointsCost`
   * from the catalog below, and the only real rate in the system is loyalty's
   * `earnRateRupiah` (Rp 1000 spent = 1 point earned), which is the inverse of this and
   * a hundred times off. Every customer was shown a discount value they could not
   * actually spend. The balance and the catalog are both real; that is enough.
   */

  return (
    <div className="mb-4 grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
      {/* membership — fixed deep-teal → teal gradient (inline so tokens never flip it) */}
      <div
        className="relative overflow-hidden rounded-3xl text-white"
        style={{ background: GRADIENT, padding: '28px 30px' }}
      >
        <div className="flex items-center gap-2.5 text-[12.5px] font-extrabold uppercase tracking-wide" style={{ color: 'rgba(255,255,255,.75)' }}>
          <Medal size={17} weight="fill" className="text-[#8fe3ee]" />
          {t('profile.rewards.hero.membership')}
        </div>

        <div className="mt-3 flex flex-wrap items-end gap-3">
          <span className="text-[34px] font-extrabold leading-none tracking-tight">{tierLabel(t, account.tier)}</span>
          {account.discountRate > 0 && (
            <span
              className="rounded-full text-xs font-extrabold"
              style={{ background: 'rgba(255,255,255,.16)', padding: '4px 12px' }}
            >
              {t('profile.rewards.hero.tierDiscount', { pct: Math.round(account.discountRate * 100) })}
            </span>
          )}
        </div>

        {progress.next ? (
          <div className="relative z-10 mt-6">
            <div className="mb-2 flex items-center justify-between text-[13px]">
              <span style={{ color: 'rgba(255,255,255,.85)' }}>
                {t('profile.rewards.hero.toNextShort')} <strong className="text-white">{tierLabel(t, progress.next.tier)}</strong>
              </span>
              <span className="font-extrabold tabular-nums">
                {idr(account.lifetimePoints)} / {idr(progress.next.threshold)} {t('profile.rewards.points.unit')}
              </span>
            </div>
            <div className="overflow-hidden rounded-full" style={{ height: 9, background: 'rgba(255,255,255,.18)' }}>
              <div className="h-full rounded-full bg-[#8fe3ee]" style={{ width: `${Math.round(progress.fraction * 100)}%` }} />
            </div>
            <p className="mt-2 text-xs" style={{ color: 'rgba(255,255,255,.72)' }}>
              {t('profile.rewards.hero.toNext', { n: idr(progress.pointsToNext) })}{' '}
              <strong className="text-white">{tierLabel(t, progress.next.tier)}</strong>.
            </p>
          </div>
        ) : ladder.length > 0 ? (
          /* Only a ladder that was actually read can say "you are at the top" — with the
             tier list unread there is no next tier to find, and a BRONZE member would be
             crowned. */
          <p className="relative z-10 mt-6 flex items-center gap-1.5 text-sm font-bold text-[#8fe3ee]">
            <Crown size={18} weight="fill" /> {t('profile.rewards.hero.topTier')}
          </p>
        ) : null}

        <Drop size={200} weight="fill" className="pointer-events-none absolute -bottom-10 -right-8" style={{ color: 'rgba(255,255,255,.06)' }} />
      </div>

      {/* points balance — fixed ink card (inline #16282e so dark mode can't flip it) */}
      <div
        className="flex flex-col justify-center gap-1.5 rounded-3xl text-white"
        style={{ background: '#16282e', padding: '26px 28px' }}
      >
        <div className="text-[12.5px] font-bold" style={{ color: 'rgba(255,255,255,.6)' }}>
          {t('profile.rewards.points.label')}
        </div>
        <div className="flex items-baseline gap-2">
          <span className="text-[44px] font-extrabold leading-none tracking-tight tabular-nums">{idr(account.pointsBalance)}</span>
          <span className="text-[15px] font-bold text-[#5ccbdd]">{t('profile.rewards.points.unit')}</span>
        </div>
        <button
          type="button"
          onClick={onRedeemClick}
          className="mt-3 flex items-center justify-center gap-2 rounded-full text-sm font-extrabold transition-opacity hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#5ccbdd]"
          style={{ height: 46, background: '#5ccbdd', color: '#0c1518' }}
        >
          {t('profile.rewards.points.redeemCta')}
          <ArrowRight size={15} weight="bold" />
        </button>
      </div>
    </div>
  );
}

/* ============================ Voucher wallet ============================ */

/** CA-3-42: the tone for each wallet state; only AVAILABLE can be spent today. */
const VOUCHER_STATUS_TONE: Record<VoucherStatus, string> = {
  AVAILABLE: 'text-[color:var(--success)]',
  UPCOMING: 'text-[color:var(--warning)]',
  USED: 'text-muted',
  EXPIRED: 'text-muted',
  SOLD_OUT: 'text-muted',
};

const VOUCHER_MUTED: Record<VoucherStatus, boolean> = {
  AVAILABLE: false,
  USED: true,
  EXPIRED: true,
  UPCOMING: false,
  SOLD_OUT: true,
};

function VoucherWallet({ onHistory }: { onHistory: () => void }) {
  const { t } = useT();
  const { data, error, loading, reload } = useAsync<MyVoucher[]>(() => api.get(endpoints.vouchers.me, true));

  return (
    <section>
      <div className="mb-3 flex items-baseline justify-between">
        <h2 className="text-xl font-extrabold tracking-tight">{t('profile.rewards.wallet.title')}</h2>
        <button type="button" onClick={onHistory} className="text-[13.5px] font-bold text-brand-700 hover:underline">
          {t('profile.rewards.wallet.history')} →
        </button>
      </div>
      {loading ? (
        <Skeleton className="h-28 w-full rounded-2xl" />
      ) : error ? (
        <ErrorState message={error} onRetry={reload} />
      ) : !data || data.length === 0 ? (
        <div className="rounded-2xl border border-app p-6 text-center text-sm text-muted" style={{ background: 'var(--surface-muted)' }}>
          {t('profile.rewards.wallet.empty')}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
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
                {/* ticket notches */}
                <span className="absolute -left-[9px] top-1/2 h-[18px] w-[18px] -translate-y-1/2 rounded-full" style={{ background: 'var(--surface-muted)' }} />
                <span className="absolute -right-[9px] top-1/2 h-[18px] w-[18px] -translate-y-1/2 rounded-full" style={{ background: 'var(--surface-muted)' }} />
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
                        {t('profile.rewards.wallet.until', { date: formatDateTime(v.validUntil).split(',')[0] ?? '' })}
                      </span>
                    )}
                  </div>
                  {/* CA-3-42: which state this voucher is in. UPCOMING was drawn exactly
                      like AVAILABLE, so a voucher that does not work yet looked like one
                      that does — and the customer found out at checkout. */}
                  <div className={`mt-1.5 text-[11.5px] font-bold ${VOUCHER_STATUS_TONE[v.status]}`}>
                    {t(`profile.rewards.wallet.status.${v.status}`)}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/* ============================ Redeem catalog ============================ */

function RedeemCatalog({
  depotId: shopDepotId,
  balance,
  onRedeemed,
  anchorRef,
}: {
  /** The customer's depot: what it hands out of its own is listed beside the network's rewards. */
  depotId: string | null;
  balance: number;
  onRedeemed: (newBalance: number) => void;
  anchorRef: React.RefObject<HTMLDivElement | null>;
}) {
  const { t } = useT();
  const { toast } = useToast();
  const { data, error, loading, reload } = useAsync<RewardItem[]>(
    () => api.get(endpoints.rewards.catalog(shopDepotId)),
    [shopDepotId],
  );
  const [pending, setPending] = useState<string | null>(null);
  // Which depot the customer will collect from is asked here rather than guessed later:
  // the staff queue is only scopable if the customer actually said where they will turn up.
  const [choosing, setChoosing] = useState<RewardItem | null>(null);
  const depots = useAsync<Depot[]>(() =>
    fetchAllPages<Depot>(({ page, limit }) => api.get(endpoints.depots.browse({ page, limit }))),
  );
  // A depot's own reward is handed over by that depot only.
  const collectAt = (depots.data ?? []).filter((d) => !choosing?.depotId || d.id === choosing.depotId);

  // APP-06: ONE key per (item, depot) attempt. A request whose answer was lost and is tapped
  // again must carry the same key, or the server's per-customer dedupe never sees a repeat and
  // the points are spent twice. Dropped only once the server accepted it, so a later redemption
  // of the same item is a genuinely new purchase.
  const attemptKeys = useRef(new Map<string, string>());

  async function redeem(item: RewardItem, depotId: string) {
    setPending(item.id);
    const slot = `${item.id}:${depotId}`;
    const idempotencyKey = attemptKeys.current.get(slot) ?? crypto.randomUUID();
    attemptKeys.current.set(slot, idempotencyKey);
    try {
      const result = await api.post<RewardRedemption>(
        endpoints.rewards.redeem,
        { rewardItemId: item.id, idempotencyKey, depotId },
        true,
      );
      attemptKeys.current.delete(slot);
      onRedeemed(result.pointsBalance);
      toast(t('profile.rewards.catalog.redeemed', { name: item.name }), 'success');
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('profile.rewards.catalog.redeemError'), 'error');
    } finally {
      setPending(null);
      setChoosing(null);
    }
  }

  return (
    <section ref={anchorRef} className="scroll-mt-4">
      <h2 className="mb-3 text-xl font-extrabold tracking-tight">{t('profile.rewards.catalog.title')}</h2>
      {loading ? (
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
          <Skeleton className="h-56 rounded-[18px]" />
          <Skeleton className="h-56 rounded-[18px]" />
          <Skeleton className="h-56 rounded-[18px]" />
        </div>
      ) : error ? (
        <ErrorState message={error} onRetry={reload} />
      ) : !data || data.length === 0 ? (
        <div className="rounded-2xl border border-app p-6 text-center text-sm text-muted" style={{ background: 'var(--surface-muted)' }}>
          {t('profile.rewards.catalog.empty')}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
          {data.map((item) => {
            const outOfStock = item.stock !== null && item.stock <= 0;
            const affordable = balance >= item.pointsCost;
            return (
              <div key={item.id} className="surface flex flex-col overflow-hidden rounded-[18px] border border-app">
                <div
                  className="flex aspect-[1.5] items-center justify-center"
                  style={{
                    background: 'var(--surface-soft)',
                    backgroundImage:
                      'repeating-linear-gradient(45deg, transparent 0 6px, rgba(11,77,87,.05) 6px 7px)',
                  }}
                >
                  <Gift size={30} weight="duotone" className="text-brand-400" />
                </div>
                <div className="flex flex-1 flex-col gap-1 p-3.5">
                  <div className="text-sm font-bold leading-snug">{item.name}</div>
                  <div className="text-xs text-muted">{item.unit}</div>
                  <div className="mt-2.5 flex items-center justify-between">
                    <span className="flex items-center gap-1.5 text-sm font-extrabold text-brand-800">
                      <Coin size={15} weight="fill" className="text-[color:var(--warning)]" />
                      {idr(item.pointsCost)}
                    </span>
                    {outOfStock ? (
                      <span className="rounded-full bg-[color:var(--surface-soft)] px-3 py-1.5 text-xs font-extrabold text-muted">
                        {t('profile.rewards.catalog.soldOut')}
                      </span>
                    ) : affordable ? (
                      <Button className="rounded-full px-4 py-2 text-xs" loading={pending === item.id} onClick={() => setChoosing(item)}>
                        {t('profile.rewards.catalog.redeem')}
                      </Button>
                    ) : (
                      <span className="rounded-full bg-[color:var(--surface-soft)] px-3 py-1.5 text-xs font-extrabold text-muted">
                        {t('profile.rewards.catalog.short')}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Sheet
        open={choosing !== null}
        onClose={() => setChoosing(null)}
        title={t('profile.rewards.catalog.pickDepotTitle')}
      >
        <p className="mb-3 text-sm text-muted">{t('profile.rewards.catalog.pickDepotBody')}</p>
        {depots.loading ? (
          <Skeleton className="h-24 w-full rounded-xl" />
        ) : depots.error ? (
          <ErrorState message={depots.error} onRetry={depots.reload} />
        ) : (
          <ul className="flex flex-col gap-2">
            {collectAt.map((depot) => (
              <li key={depot.id}>
                <button
                  type="button"
                  disabled={pending !== null}
                  onClick={() => choosing && redeem(choosing, depot.id)}
                  className="w-full rounded-[14px] border border-app px-4 py-3 text-left transition-colors hover:border-brand-600 disabled:opacity-60"
                >
                  <span className="block text-sm font-bold">{depot.name}</span>
                  <span className="block text-xs text-muted">{depot.city}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Sheet>
    </section>
  );
}

/* ============================ My redemptions (M14-03) ============================ */

const REDEMPTION_TONE: Record<RedemptionStatus, string> = {
  ACTIVE: 'bg-brand-50 text-brand-700',
  USED: 'bg-[color:var(--surface-soft)] text-muted',
  CANCELLED: 'bg-[color:var(--surface-soft)] text-muted',
};

function MyRedemptions({
  reloadKey,
  onCancelled,
}: {
  reloadKey: number;
  onCancelled: (newBalance: number) => void;
}) {
  const { t } = useT();
  const { toast } = useToast();
  const { data, error, loading, reload } = useAsync<RedemptionListItem[]>(
    () => api.get(endpoints.rewards.myRedemptions, true),
    [reloadKey],
  );
  /*
   * H14. The collection depot is asked at redemption time and comes straight back on the
   * row, and this screen printed the reward, the date and the points and dropped it — so
   * the customer held a code with nowhere written on it to take the code.
   *
   * `getCached` because the depot directory does not move while someone reads their
   * redemptions, and the redeem sheet on this same screen fetches the same list.
   */
  const depots = useAsync<Page<Depot>>(() => api.getCached(endpoints.depots.browse({ limit: 50 })));
  const depotName = new Map((depots.data?.items ?? []).map((d) => [d.id, d.name]));
  const [pending, setPending] = useState<string | null>(null);

  async function cancel(row: RedemptionListItem) {
    setPending(row.id);
    try {
      const result = await api.post<RewardRedemption>(
        endpoints.rewards.cancelRedemption(row.id),
        {},
        true,
      );
      onCancelled(result.pointsBalance);
      toast(t('profile.rewards.redemptions.cancelled'), 'success');
      reload();
    } catch (err) {
      // The server refuses a cancel once staff marked the reward handed over — show its
      // reason rather than a generic failure, so the customer knows why.
      toast(err instanceof ApiError ? err.message : t('profile.rewards.redemptions.cancelError'), 'error');
    } finally {
      setPending(null);
    }
  }

  return (
    <section className="mt-[26px]">
      <h2 className="mb-3 text-xl font-extrabold tracking-tight">{t('profile.rewards.redemptions.title')}</h2>
      {loading ? (
        <Skeleton className="h-24 w-full rounded-2xl" />
      ) : error ? (
        <ErrorState message={error} onRetry={reload} />
      ) : !data || data.length === 0 ? (
        <div className="rounded-2xl border border-app p-6 text-center text-sm text-muted" style={{ background: 'var(--surface-muted)' }}>
          {t('profile.rewards.redemptions.empty')}
        </div>
      ) : (
        <ul className="flex flex-col gap-2.5">
          {data.map((row) => (
            <li key={row.id} className="surface flex flex-wrap items-center gap-3 rounded-[18px] border border-app px-[18px] py-4">
              <span className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-xl bg-brand-50">
                <Gift size={22} weight="fill" className="text-brand-600" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[15px] font-extrabold leading-tight">{row.rewardName}</div>
                <div className="mt-0.5 text-xs text-muted">
                  {formatDateTime(row.createdAt)} · {idr(row.pointsSpent)} {t('profile.rewards.points.unit')}
                </div>
                {/*
                  Rows made before the question was asked carry `depotId: null` — three of
                  the four in production. Naming a depot for them would invent one, so they
                  are told the truth instead: any depot will hand it over.
                */}
                <div className="mt-0.5 flex items-center gap-1 text-xs font-bold text-brand-700">
                  <Storefront size={13} weight="fill" />
                  {row.depotId
                    ? t('profile.rewards.redemptions.collectAt', {
                        depot: depotName.get(row.depotId) ?? t('profile.rewards.redemptions.collectDepotUnknown'),
                      })
                    : t('profile.rewards.redemptions.collectAnyDepot')}
                </div>
                {row.status === 'ACTIVE' && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <code className="rounded-[7px] border border-dashed border-app px-[9px] py-[3px] font-mono text-xs font-bold uppercase tracking-wide">
                      {t('profile.rewards.redemptions.code')} {row.id.slice(0, 8)}
                    </code>
                    <span className="text-[11.5px] text-muted">{t('profile.rewards.redemptions.codeHint')}</span>
                  </div>
                )}
              </div>
              <span className={`min-h-11 rounded-full px-3 py-1.5 text-xs font-extrabold ${REDEMPTION_TONE[row.status]}`}>
                {t(`profile.rewards.redemptions.status.${row.status}`)}
              </span>
              {row.status === 'ACTIVE' && (
                <Button
                  variant="secondary"
                  className="rounded-full px-4 py-2 text-xs"
                  loading={pending === row.id}
                  onClick={() => cancel(row)}
                >
                  {t('profile.rewards.redemptions.cancel')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/* ============================ How points work ============================ */

/**
 * `depotId` scopes the earn rate: it is a per-depot setting, and this card used to state
 * "1 poin setiap Rp 1.000" as a literal — the number a depot that changed its rate would
 * still be reading back to its own customers.
 */
function HowPointsWork({ depotId }: { depotId: string | null }) {
  const { t } = useT();
  const earnRate = useLoyaltyRules(depotId).data?.earnRateRupiah ?? null;
  const refereePoints = useReferralRules().data?.refereePoints ?? null;
  const rules = [
    { icon: ShoppingBag, key: 'earn' },
    { icon: ArrowsClockwise, key: 'reorder' },
    { icon: Gift, key: 'refer' },
  ] as const;
  return (
    <div className="surface flex flex-col gap-3.5 rounded-[20px] border border-app p-[22px]">
      <div className="text-base font-extrabold">{t('profile.rewards.how.title')}</div>
      {rules.map(({ icon: Icon, key }) => (
        <div key={key} className="flex gap-3">
          <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg bg-brand-50">
            <Icon size={18} weight="fill" className="text-brand-600" />
          </span>
          <div>
            <div className="text-[13.5px] font-bold">{t(`profile.rewards.how.${key}.title`)}</div>
            <div className="mt-0.5 text-xs leading-snug text-muted">
              {/* Two rows carry a number, and both are settings — dashed until read.
                  CA-3-45: the refer row said "+50 poin" against a setting that has paid
                  500 for as long as it has existed. */}
              {t(`profile.rewards.how.${key}.body`, {
                amount: earnRate == null ? '—' : formatIDR(earnRate),
                referee: refereePoints == null ? '—' : String(refereePoints),
              })}
            </div>
          </div>
        </div>
      ))}
      <div className="mt-0.5 flex items-center gap-2.5 rounded-[14px] border border-app bg-[color:var(--warning-bg)] px-3.5 py-3">
        <WarningCircle size={17} weight="fill" className="flex-shrink-0 text-[color:var(--warning)]" />
        <span className="text-[11.5px] leading-snug text-[color:var(--warning)]">{t('profile.rewards.how.expiry')}</span>
      </div>
    </div>
  );
}

/* ============================ Ledger + Referral (additive, real features) ============================ */

function LedgerCard({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { t } = useT();
  const { data, error, loading, reload } = useAsync<Page<PointsTransaction>>(() =>
    api.get(endpoints.loyalty.transactions({ limit: 10 }), true),
  );

  if (loading) return <Skeleton className="h-40 w-full rounded-2xl" />;
  if (error) return <ErrorState message={error} onRetry={reload} />;
  const items = data?.items ?? [];

  return (
    <Card className="flex flex-col p-5">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex items-center justify-between gap-2 rounded-lg text-left font-bold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600"
      >
        {open ? t('profile.rewards.ledger.hide') : t('profile.rewards.ledger.show')}
        <CaretDown size={18} weight="bold" className={`text-muted transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open &&
        (items.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted">{t('profile.rewards.ledger.empty')}</p>
        ) : (
          <ul className="mt-3 divide-y divide-[color:var(--border)]">
            {items.map((txn) => (
              <li key={txn.id} className="flex items-center justify-between py-2.5 text-sm">
                <span>
                  <span className="block font-semibold">
                    {/* Flow PR-2c: points earned on an order open that order. */}
                    {txn.orderId ? (
                      <Link href={`/orders/detail?id=${txn.orderId}`} className="hover:underline">
                        {t(`profile.rewards.txn.${txn.type}`)}
                      </Link>
                    ) : (
                      t(`profile.rewards.txn.${txn.type}`)
                    )}
                  </span>
                  <span className="block text-xs text-muted">{formatDateTime(txn.createdAt)}</span>
                </span>
                <span className={`font-extrabold tabular-nums ${txn.points < 0 ? 'text-[color:var(--danger)]' : 'text-[color:var(--success)]'}`}>
                  {txn.points > 0 ? '+' : ''}
                  {idr(txn.points)}
                </span>
              </li>
            ))}
          </ul>
        ))}
    </Card>
  );
}

function ReferralCard() {
  const { t } = useT();
  const { data, error, loading, reload } = useAsync<ReferralSummary>(() => api.get(endpoints.referrals.me, true));
  const [copied, setCopied] = useState(false);
  const [code, setCode] = useState('');
  const [redeeming, setRedeeming] = useState(false);
  const [redeemError, setRedeemError] = useState<string | null>(null);
  const [redeemed, setRedeemed] = useState(false);

  async function copy() {
    if (!data) return;
    try {
      await navigator.clipboard.writeText(data.code.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked; the code is visible on screen */
    }
  }

  async function redeem(e: React.FormEvent) {
    e.preventDefault();
    setRedeeming(true);
    setRedeemError(null);
    try {
      await api.post(endpoints.referrals.redeem, { code: code.trim() }, true);
      setRedeemed(true);
      setCode('');
    } catch (err) {
      setRedeemError(err instanceof ApiError ? err.message : t('profile.rewards.referral.redeemError'));
    } finally {
      setRedeeming(false);
    }
  }

  if (loading) return <Skeleton className="h-52 w-full rounded-2xl" />;
  if (error) return <ErrorState message={error} onRetry={reload} />;
  if (!data) return null;

  const stats = [
    { label: t('profile.rewards.referral.statReferred'), value: idr(data.referredCount) },
    { label: t('profile.rewards.referral.statQualified'), value: idr(data.qualifiedCount) },
    { label: t('profile.rewards.referral.statPoints'), value: idr(data.pointsEarned) },
  ];

  return (
    <Card className="flex flex-col gap-5 p-5">
      <span className="flex items-center gap-2 font-bold">
        <Gift size={20} weight="fill" className="text-brand-600" />
        {t('profile.rewards.referral.title')}
      </span>
      <div>
        <p className="mb-1.5 text-sm text-muted">{t('profile.rewards.referral.codeLabel')}</p>
        <div className="flex items-center gap-2">
          <code className="flex-1 rounded-xl border-2 border-dashed border-brand-300 bg-brand-50 px-4 py-3 text-center text-lg font-extrabold tracking-[0.2em] text-brand-800">
            {data.code.code}
          </code>
          <Button variant="secondary" onClick={copy} type="button" aria-label={t('profile.rewards.referral.copyAria')}>
            {copied ? <CheckCircle size={18} weight="fill" /> : <Copy size={18} weight="bold" />}
            {copied ? t('profile.rewards.referral.copied') : t('profile.rewards.referral.copy')}
          </Button>
        </div>
        <p className="mt-2 text-xs text-muted">{t('profile.rewards.referral.hint')}</p>
      </div>
      <div className="grid grid-cols-3 gap-2 text-center">
        {stats.map((s) => (
          <div key={s.label} className="rounded-xl bg-brand-50 p-3">
            <p className="text-xl font-extrabold tabular-nums text-brand-800">{s.value}</p>
            <p className="text-xs text-muted">{s.label}</p>
          </div>
        ))}
      </div>
      <form onSubmit={redeem} className="flex flex-col gap-2 border-t border-app pt-4">
        <Field label={t('profile.rewards.referral.haveCode')} htmlFor="referralCode">
          <div className="flex items-center gap-2">
            <Input id="referralCode" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="A1B2C3D4" autoCapitalize="characters" disabled={redeemed} />
            <Button type="submit" loading={redeeming} disabled={!code.trim() || redeemed}>
              {t('profile.rewards.referral.use')}
            </Button>
          </div>
        </Field>
        {redeemed && (
          <p className="flex items-center gap-1.5 text-sm font-semibold text-[color:var(--success)]" role="status">
            <CheckCircle size={16} weight="fill" />
            {t('profile.rewards.referral.redeemed')}
          </p>
        )}
        {redeemError && (
          <p className="text-sm font-semibold text-[color:var(--danger)]" role="alert">
            {redeemError}
          </p>
        )}
      </form>
    </Card>
  );
}

/* ============================ Page ============================ */

/** Which stack of this screen a phone is looking at. Desktop shows all three at once. */
type RewardsTab = 'tukar' | 'voucher' | 'riwayat';

function RewardsInner() {
  const { t } = useT();
  const { location } = useLocation();
  /**
   * Plain state, not `?tab=`. The obvious version puts the tab in the URL so a link can
   * point at one, and it does not work here: the App Router does not re-render this screen
   * for a query-only push, and `useQueryParam`'s popstate subscription does not fire for
   * one either — the picker moved and the section under it did not. Rather than ship a URL
   * contract that is right half the time, the tab is local. Back then leaves the screen
   * instead of walking through three tabs, which on a phone is the better answer anyway.
   */
  const [tab, setTab] = useState<RewardsTab>('tukar');
  /*
   * H15. These two read the loyalty account UNSCOPED while the home teaser reads it scoped
   * to the shopper's depot, so one account could answer twice in one session. The points
   * were never at risk — loyalty-service keeps one balance per customer on purpose — but
   * the TIER and the DISCOUNT RATE are re-derived against the depot's own ladder, so the
   * same customer could read GOLD on the home screen and SILVER two taps later, with two
   * different percentages promised.
   *
   * The truth chosen is the one the customer will actually be charged: the standing at the
   * depot they are shopping from. That is already the argument written on the home teaser
   * — a teaser promising a rate the local depot does not give is worse than no teaser —
   * and a rewards screen quoting a rate checkout will not honour is the same fault, one
   * screen along. No depot yet (a first visit, location not set) falls back to the
   * network-wide ladder, which is what `depotId = null` means to the service.
   */
  const depotId = location?.depotId ?? null;
  const account = useAsync<LoyaltyAccount>(() => api.get(endpoints.loyalty.me(depotId), true), [depotId]);
  const tiers = useAsync<TierBenefit[]>(() => api.get(endpoints.loyalty.tiers(depotId)), [depotId]);
  const [balance, setBalance] = useState<number | null>(null);
  const [ledgerOpen, setLedgerOpen] = useState(false);
  // Bumped after a redeem so the redemption list picks the new row up without a page reload.
  const [redemptionsKey, setRedemptionsKey] = useState(0);
  const catalogRef = useRef<HTMLDivElement>(null);

  const acc = account.data;
  const liveBalance = balance ?? acc?.pointsBalance ?? 0;

  const scrollToCatalog = () => catalogRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const showLedger = () => {
    setLedgerOpen(true);
    /*
     * CA-3-41: on a phone this button did nothing at all.
     *
     * The ledger lives inside `tab === 'riwayat' ? 'lg:block' : 'hidden lg:block'`, so
     * below `lg` it is display:none unless that tab is the active one — and
     * `scrollIntoView` on a hidden element scrolls nowhere. On a desktop the block is
     * always visible, which is why this was only ever broken on the screen most customers
     * use. Switching the tab is what makes the target exist.
     */
    setTab('riwayat');
    // After the tab switch has painted, or the element is still hidden when we measure it.
    requestAnimationFrame(() =>
      document
        .getElementById('rewards-ledger')
        ?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
    );
  };

  return (
    <div className="mx-auto w-full max-w-[1216px] pb-14">
      <h1 className="mb-5 hidden items-center gap-2.5 text-[30px] font-extrabold tracking-tight sm:flex">
        <Sparkle size={28} weight="fill" className="text-brand-600" />
        {t('profile.rewards.title')}
      </h1>

      {account.loading || tiers.loading ? (
        <Skeleton className="mb-4 h-64 w-full rounded-3xl" />
      ) : account.error ? (
        <ErrorState message={account.error} onRetry={account.reload} />
      ) : acc ? (
        <Hero account={{ ...acc, pointsBalance: liveBalance }} tiers={tiers.data ?? []} onRedeemClick={scrollToCatalog} />
      ) : null}

      {/* Below `lg:` this screen is four stacked screens' worth of content — wallet, catalog,
          redemptions, ledger — and the balance at the top is what people come for. The tabs
          pick one; every section stays mounted, so switching costs no request and the desktop
          stack is literally the same markup with the picker gone. */}
      <Segmented
        className="mb-4 w-full justify-between lg:hidden"
        value={tab}
        onChange={setTab}
        options={[
          { value: 'tukar', label: t('profile.rewards.tabs.redeem') },
          { value: 'voucher', label: t('profile.rewards.tabs.vouchers') },
          { value: 'riwayat', label: t('profile.rewards.tabs.history') },
        ]}
      />

      <div className={tab === 'voucher' ? 'lg:block' : 'hidden lg:block'}>
        <VoucherWallet onHistory={showLedger} />
      </div>

      <div
        className={`mt-[26px] gap-4 lg:grid lg:grid-cols-[minmax(0,1fr)_320px] lg:items-start ${
          tab === 'tukar' ? 'grid' : 'hidden'
        }`}
      >
        <RedeemCatalog
          depotId={depotId}
          balance={liveBalance}
          onRedeemed={(newBalance) => {
            setBalance(newBalance);
            setRedemptionsKey((k) => k + 1);
          }}
          anchorRef={catalogRef}
        />
        <HowPointsWork depotId={depotId} />
      </div>

      <div className={tab === 'riwayat' ? 'lg:block' : 'hidden lg:block'}>
        <MyRedemptions reloadKey={redemptionsKey} onCancelled={setBalance} />

        <div id="rewards-ledger" className="mt-6 grid grid-cols-1 gap-5 scroll-mt-4 md:grid-cols-2">
          <LedgerCard open={ledgerOpen} onToggle={() => setLedgerOpen((v) => !v)} />
          <ReferralCard />
        </div>
      </div>
    </div>
  );
}

export default function RewardsPage() {
  return (
    <RequireAuth>
      <RewardsInner />
    </RequireAuth>
  );
}
