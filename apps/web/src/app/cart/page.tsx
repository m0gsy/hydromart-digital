'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowLeft,
  ArrowRight,
  CaretUp,
  Clock,
  Drop,
  Plus,
  ShieldCheck,
  ShoppingCart,
  Tag,
  Trash,
} from '@phosphor-icons/react';

import { useConfirm } from '@/components/confirm';
import { Sheet } from '@/components/overlay';
import { QuantityStepper } from '@/components/quantity-stepper';
import { UnsoldLines } from '@/components/order/unsold-lines';
import { RemoteImage } from '@/components/remote-image';
import { useRecommendationProducts } from '@/lib/product-photos';
import { RequireAuth } from '@/components/require-auth';
import { useToast } from '@/components/toast';
import { ErrorState, LinkButton, Money, Skeleton, StickyActionBar } from '@/components/ui';
import { ApiError, api } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { useCart } from '@/lib/cart-context';
import { soldAt } from '@/lib/depot-price';
import { useT } from '@/lib/locale-context';
import { useLocation } from '@/lib/location-context';
import { memberDiscount } from '@/lib/pricing';
import { useAsync } from '@/lib/use-async';
import { useFeatureFlag } from '@/lib/feature-flags';
import type { Cart, CartLine, LoyaltyAccount, Recommendation } from '@/lib/types';

function CartInner() {
  const { t } = useT();
  const { toast } = useToast();
  const { confirm } = useConfirm();
  const { apply, bump } = useCart();
  const { location } = useLocation();

  // A2: priced at the shopper's chosen depot, so the number on this screen is the number
  // checkout bills. Without it this list showed catalog base prices and the receipt showed
  // the depot's — measured Rp20.000 here against Rp22.000 billed, on a live +10% rule.
  const depotId = location?.depotId ?? null;
  const { data, error, loading, reload } = useAsync<Cart>(
    () => api.get(endpoints.cart.view(depotId), true),
    [depotId],
  );
  // Fail-soft: no membership / signed-out loyalty → rate stays 0, no error surfaced.
  // Quoted against the shopper's chosen location, since the rate is a per-depot setting
  // and this line is real money ("hemat Rp X"), not a badge.
  const { data: account } = useAsync<LoyaltyAccount>(
    () => api.get(endpoints.loyalty.me(location?.depotId ?? null), true),
    [location?.depotId],
  );
  const recommendationsOn = useFeatureFlag('recommendations.ai');
  const recs = useAsync<Recommendation[]>(
    () =>
      recommendationsOn
        ? api.get(endpoints.recommendations.trending({ limit: 4 }))
        : Promise.resolve([]),
    [recommendationsOn],
  );
  /*
   * CA-3-62. The cart's own LINES were fixed; the add-on strip underneath them still drew a
   * grey droplet for every card. Four identical tiles above four different products, on the
   * screen where somebody checks what they are about to buy.
   *
   * `useRecommendationProducts` exists for exactly this and the product page's own
   * "Sering dibeli bersama" already uses it — recommendation-service answers ids and names,
   * never photos, so the catalogue has to be asked in one batched call.
   */
  const addOnProducts = useRecommendationProducts(recs.data);

  // Local, authoritative view of the lines — seeded from the fetch, then mutated
  // optimistically so qty/remove don't reload the whole list (kills the flicker).
  const [lines, setLines] = useState<CartLine[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [showSummary, setShowSummary] = useState(false);
  const seeded = useRef(false);

  useEffect(() => {
    if (data) {
      setLines(data.items);
      seeded.current = true;
    }
  }, [data]);

  const subtotal = lines.reduce((sum, l) => sum + l.lineTotal, 0);
  const totalQty = lines.reduce((sum, l) => sum + l.quantity, 0);
  /*
   * CA-3-09: an agen is not billed the membership discount, and never was.
   *
   * `order.service.ts` prices a reseller EITHER by percent or by the SOP's flat rupiah per
   * galon, INSTEAD of membership and voucher — the branches are exclusive. This screen
   * showed the member percentage anyway, and hid the agen figure the server had already
   * computed and sent (`cart.reseller`, A4). So the one customer whose bill is governed by
   * a different rule was quoted the rule that does not apply to them.
   */
  const resellerApplies = data?.reseller?.applies === true;
  const rate = resellerApplies ? 0 : (account?.discountRate ?? 0);
  // A7: floored here and rounded everywhere else, so this screen quoted Rp1 less than
  // the bill on ordinary baskets. One formula now, shared with checkout and the server.
  /*
   * Auto-promos, from the server that bills them. Only trusted while the lines on screen are
   * the lines it priced: an optimistic quantity change would otherwise pair a new subtotal
   * with the old savings until the reply lands.
   */
  const promoMatches =
    data?.promo != null &&
    lines.length === data.items.length &&
    lines.every((l) => data.items.some((d) => d.productId === l.productId && d.quantity === l.quantity));
  const promoOff = promoMatches ? data!.promo!.savings : 0;
  // ORDER_DISCOUNT and BUNDLE_GIFT ride the same preview and are trusted on the same terms.
  const orderOff = promoMatches ? (data!.promo!.orderDiscount ?? 0) : 0;
  const promoGifts = promoMatches ? (data!.promo!.gifts ?? []) : [];
  const memberOff = memberDiscount(subtotal - promoOff, rate);
  /*
   * `reseller.discount` is null when these are catalogue prices, and null is not zero: it
   * means "no honest number exists yet", which is exactly what the A4 comment on the type
   * says. Shown as such rather than as a confident Rp 0.
   */
  const resellerOff = resellerApplies ? data!.reseller!.discount : null;
  const discount = resellerApplies ? (resellerOff ?? 0) : memberOff;
  // Capped at the goods the way the server caps the whole stack: never into the delivery fee.
  const goods = subtotal - promoOff;
  const total = goods - Math.min(goods, discount + orderOff);

  async function setQuantity(productId: string, quantity: number) {
    const prev = lines;
    const line = prev.find((l) => l.productId === productId);
    if (!line) return;
    const delta = quantity - line.quantity;
    setLines(
      prev.map((l) =>
        l.productId === productId ? { ...l, quantity, lineTotal: l.unitPrice * quantity } : l,
      ),
    );
    setBusy(productId);
    bump(delta);
    try {
      // Audit F-7: PUT answers with the whole priced cart. The old code discarded it
      // and re-GET the same thing, so one quantity tap cost two round-trips.
      const next = await api.put<Cart>(endpoints.cart.item(productId, depotId), { quantity }, true);
      setLines(next.items);
      apply(next);
    } catch (e) {
      // CA-3-34: the rollback below is correct and was the whole of it — the row snapped
      // back to its old number with no word said, which reads as the app ignoring the tap.
      // A real reason ("stok tinggal 2") beats the generic line, same as product-card.tsx.
      toast(e instanceof ApiError ? e.message : t('order.toast.updateFailed'), 'error');
      setLines(prev);
      bump(-delta);
      reload();
    } finally {
      setBusy(null);
    }
  }

  async function remove(productId: string) {
    const prev = lines;
    const line = prev.find((l) => l.productId === productId);
    if (!line) return;
    setLines(prev.filter((l) => l.productId !== productId));
    setBusy(productId);
    bump(-line.quantity);
    try {
      const next = await api.del<Cart>(endpoints.cart.item(productId, depotId), true);
      setLines(next.items);
      apply(next);
    } catch (e) {
      // CA-3-34: a deleted row reappearing silently is the worst of the three — it looks
      // like the app undid a deliberate choice on its own.
      toast(e instanceof ApiError ? e.message : t('order.toast.removeFailed'), 'error');
      setLines(prev);
      bump(line.quantity);
      reload();
    } finally {
      setBusy(null);
    }
  }

  async function clear() {
    // CA-3-29: "Kosongkan keranjang" sat next to the per-line trash icons, ran instantly,
    // and had no undo — a cart built over several sessions, gone on one tap. The failure
    // path below restores the lines locally, but only for a request that FAILED; a
    // successful clear nobody meant is simply gone.
    const ok = await confirm({
      title: t('order.cart.clear'),
      message: t('order.cart.clearConfirm', { n: String(totalQty) }),
      confirmLabel: t('order.cart.clear'),
    });
    if (!ok) return;
    const prev = lines;
    setLines([]);
    bump(-totalQty);
    try {
      // DELETE /cart is the one cart write that answers 204 — nothing to adopt.
      await api.del(endpoints.cart.clear, true);
      apply({ items: [], subtotal: 0, depotId, pricingBasis: 'CATALOG', reseller: null });
    } catch (e) {
      // CA-3-34: reuses `updateFailed` on purpose — after a confirm dialog the statement
      // the reader needs is "your cart did not change", which is the same statement.
      toast(e instanceof ApiError ? e.message : t('order.toast.updateFailed'), 'error');
      setLines(prev);
      bump(totalQty);
      reload();
    }
  }

  // Recommendation has no price, so we can't build the new line optimistically — but
  // POST already returns the priced cart. Audit F-7: this was THREE round-trips (post,
  // get, refresh) for one tap; it is one now.
  async function addOn(productId: string) {
    bump(1);
    try {
      const next = await api.post<Cart>(
        endpoints.cart.items(depotId),
        { productId, quantity: 1 },
        true,
      );
      setLines(next.items);
      apply(next);
      toast(t('order.toast.added'));
    } catch {
      bump(-1);
      toast(t('order.toast.addFailed'), 'error');
    }
  }

  if (loading || (!seeded.current && !error)) {
    return (
      <div className="flex flex-col gap-3">
        {Array.from({ length: 3 }).map((_, i) => (
          <Skeleton key={i} className="h-24 w-full rounded-2xl" />
        ))}
      </div>
    );
  }
  if (error) return <ErrorState message={error} onRetry={reload} />;
  if (lines.length === 0) {
    return (
      <div className="mx-auto mt-6 flex max-w-sm flex-col items-center gap-3 rounded-[20px] border border-app surface px-6 py-[34px] text-center shadow-card">
        <div className="flex h-16 w-16 items-center justify-center rounded-full bg-brand-50 text-brand-600">
          <ShoppingCart size={28} weight="fill" />
        </div>
        <h2 className="text-[16px] font-extrabold">{t('order.cart.emptyTitle')}</h2>
        <p className="text-[13.5px] leading-relaxed text-muted">{t('order.cart.emptyBody')}</p>
        <UnsoldLines cart={data} onRemoved={reload} />
        <LinkButton href="/products" className="mt-1 rounded-full">
          {t('order.cart.startShopping')}
          <ArrowRight size={16} />
        </LinkButton>
      </div>
    );
  }

  // Another depot's own product cannot be bought here, so it is not suggested here.
  const recItems = (recs.data ?? []).filter((rec) => {
    const product = addOnProducts.get(rec.productId);
    return !product || soldAt(product, depotId);
  });

  // One summary, two places: the rail at `lg:`, the sheet below it. Writing it twice is how
  // the two drift.
  const summary = (
    <>
      <div className="flex justify-between text-[14px]">
        <span className="text-muted">{t('order.cart.subtotal')}</span>
        <Money amount={subtotal} className="font-bold" />
      </div>
      {promoOff > 0 && (
        <div className="flex justify-between text-[14px]">
          <span className="text-muted">{t('order.cart.promoDiscount')}</span>
          <span className="font-bold text-[color:var(--success)]">
            −<Money amount={promoOff} />
          </span>
        </div>
      )}
      {orderOff > 0 && (
        <div className="flex justify-between text-[14px]">
          <span className="text-muted">{t('order.cart.orderDiscount')}</span>
          <span className="font-bold text-[color:var(--success)]">
            −<Money amount={orderOff} />
          </span>
        </div>
      )}
      {promoGifts.length > 0 && (
        <div className="flex flex-col gap-0.5 text-[13.5px]">
          {promoGifts.map((g) => (
            <span key={g.productId} className="font-semibold text-[color:var(--success)]">
              {t('order.cart.giftLine', { qty: g.quantity, name: g.productName })}
            </span>
          ))}
          <span className="text-[12px] text-muted">{t('order.cart.giftNote')}</span>
        </div>
      )}
      {rate > 0 && (
        <div className="flex justify-between text-[14px]">
          <span className="text-muted">
            {t('order.cart.memberDiscount', { pct: Math.round(rate * 100) })}
          </span>
          <span className="font-bold text-[color:var(--success)]">
            −<Money amount={discount} />
          </span>
        </div>
      )}
      {/* CA-3-09: the agen's own line, from the server that bills it. */}
      {resellerApplies && (
        <div className="flex justify-between text-[14px]">
          <span className="text-muted">{t('order.cart.resellerDiscount')}</span>
          {resellerOff === null ? (
            <span className="text-[13px] font-medium text-muted">
              {t('order.cart.resellerAtCheckout')}
            </span>
          ) : (
            <span className="font-bold text-[color:var(--success)]">
              −<Money amount={resellerOff} />
            </span>
          )}
        </div>
      )}
      <div className="flex justify-between border-t border-[color:var(--border-soft)] pt-3.5 text-[16px] font-extrabold">
        <span>{t('order.cart.estTotal')}</span>
        <Money amount={total} />
      </div>
      {/* CA-3-10: the response has always said which basis these prices came from, and this
          screen has never repeated it. When a depot IS chosen and the answer still came back
          CATALOG, the numbers above are not what checkout will bill — the shopper is told
          here rather than at the payment screen. With no depot chosen yet the catalogue
          price is simply what they get, and saying so on every first visit is noise. */}
      {data?.pricingBasis === 'CATALOG' && depotId !== null && (
        <p className="text-[12.5px] leading-relaxed text-muted">
          {t('customerFix.checkout.catalogPricing')}
        </p>
      )}
      {/*
       * CA-3-23: a line whose product was delisted used to vanish between one visit and the
       * next, with no message — the only sign was a total that had gone down. The server
       * now names them; this is where the customer reads it.
       */}
      <UnsoldLines cart={data} onRemoved={reload} />
      <p className="text-[12.5px] leading-relaxed text-muted">{t('order.cart.shippingNote')}</p>
      {/* G7. The hint named a thing the customer owns and then left them to find it: the
          voucher wallet is a real screen, and this was the one place that mentioned
          vouchers without linking to it. */}
      <Link
        href="/vouchers"
        className="flex items-center gap-2 rounded-[14px] bg-amber-50 px-3.5 py-[11px] text-[12.5px] font-semibold text-amber-900 hover:bg-amber-100"
      >
        <Tag size={16} weight="fill" className="flex-shrink-0 text-amber-600" />
        {t('order.cart.voucherHint')}
      </Link>
      <div className="flex justify-center gap-4 pt-1 text-[11.5px] font-bold text-muted">
        <span className="inline-flex items-center gap-1.5">
          <ShieldCheck size={14} weight="fill" className="text-brand-600" />
          {t('order.cart.trustSecure')}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Clock size={14} weight="fill" className="text-brand-600" />
          {t('order.cart.trustFast')}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Drop size={14} weight="fill" className="text-brand-600" />
          {t('order.cart.trustSealed')}
        </span>
      </div>
    </>
  );

  return (
    <div className="flex flex-col gap-5">
      {/* Below `sm:` the app bar carries this title. */}
      <h1 className="hidden text-[30px] font-extrabold tracking-[-0.03em] sm:block">
        {t('order.cart.title')}{' '}
        <span className="text-[15px] font-bold text-muted">
          {t('order.cart.itemCount', { n: totalQty })}
        </span>
      </h1>

      <div className="grid grid-cols-1 items-start gap-7 lg:grid-cols-[minmax(0,1fr)_380px]">
        {/* lines */}
        <div className="flex flex-col gap-3">
          {lines.map((line) => (
            <div
              key={line.productId}
              className="surface flex flex-wrap items-center gap-4 rounded-[20px] p-4 shadow-card"
            >
              {/*
                The basket showed a grey droplet for every line — three identical tiles
                above three different products, on the screen where somebody checks they
                picked the right thing before paying. The photo was never missing from the
                catalogue; it was dropped in order-service, two adapters upstream.
              */}
              <div className="flex h-[84px] w-[84px] flex-shrink-0 items-center justify-center overflow-hidden rounded-[14px] bg-[color:var(--surface-soft)]">
                {line.imageUrl ? (
                  <RemoteImage
                    src={line.imageUrl}
                    alt={line.productName}
                    className="h-full w-full object-cover"
                    fallback={<Drop size={30} weight="thin" className="text-brand-300" />}
                  />
                ) : (
                  <Drop size={30} weight="thin" className="text-brand-300" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-[15px] font-bold">{line.productName}</p>
                <p className="mt-0.5 text-[13px] text-muted">
                  <Money amount={line.unitPrice} /> · {line.unit}
                </p>
                {/*
                 * CA-3-17: a "Stok tersedia" badge stood here on every line, always, with
                 * no stock data behind it — the cart response carries none and the only
                 * stock API is staff-scoped per depot. A badge that is true by construction
                 * is not information; it is a promise the app cannot keep the first time a
                 * depot runs out, and the customer reads it as a check that was made.
                 *
                 * Removed rather than faked. Bringing it back honestly needs a customer-
                 * facing stock read for the depot pricing the cart — a real feature, not a
                 * label.
                 */}
              </div>
              <div className="flex w-full items-center justify-between gap-4 sm:w-auto sm:justify-start">
                <QuantityStepper
                  value={line.quantity}
                  onChange={(q) => setQuantity(line.productId, q)}
                  disabled={busy === line.productId}
                />
                <div className="w-[92px] text-right text-[15.5px] font-extrabold tabular-nums">
                  <Money amount={line.lineTotal} />
                </div>
                <button
                  type="button"
                  aria-label={t('order.cart.removeAria', { name: line.productName })}
                  onClick={() => remove(line.productId)}
                  disabled={busy === line.productId}
                  className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full text-[color:var(--danger)] transition-colors hover:bg-[color:var(--danger-bg)] active:scale-90 disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600"
                >
                  <Trash size={18} />
                </button>
              </div>
            </div>
          ))}

          <div className="flex items-center justify-between px-1 py-1.5">
            <button
              onClick={clear}
              className="inline-flex items-center gap-1.5 text-[13.5px] font-bold text-muted transition-colors hover:text-[color:var(--danger)]"
            >
              <Trash size={15} />
              {t('order.cart.clear')}
            </button>
            <Link
              href="/products"
              className="inline-flex items-center gap-1.5 text-[13.5px] font-bold text-brand-600 transition-colors hover:text-brand-700"
            >
              <ArrowLeft size={15} />
              {t('order.cart.continueShopping')}
            </Link>
          </div>

          {/* add-on rail */}
          {recItems.length > 0 && (
            <div className="mt-4">
              <h2 className="mb-3 text-[17px] font-extrabold tracking-tight">
                {t('order.cart.addOnTitle')}
              </h2>
              {/* Scrolls sideways on a phone — four stacked cards pushed the total another
                  screen down. From `sm:` up there is room for the grid it was. */}
              <div className="-mx-4 flex snap-x gap-3 overflow-x-auto px-4 pb-1 sm:mx-0 sm:grid sm:grid-cols-2 sm:overflow-visible sm:px-0">
                {recItems.map((rec) => (
                  <div
                    key={rec.productId}
                    className="surface flex w-[230px] flex-none snap-start items-center gap-3 rounded-[16px] p-[11px] shadow-card sm:w-auto"
                  >
                    <Link
                      href={`/products/detail?id=${rec.productId}`}
                      className="flex h-14 w-14 flex-shrink-0 items-center justify-center overflow-hidden rounded-xl bg-[color:var(--surface-soft)]"
                    >
                      {addOnProducts.get(rec.productId)?.imageUrl ? (
                        <RemoteImage
                          src={addOnProducts.get(rec.productId)!.imageUrl!}
                          alt={rec.name}
                          className="h-full w-full object-cover"
                          fallback={<Drop size={22} weight="thin" className="text-brand-300" />}
                        />
                      ) : (
                        <Drop size={22} weight="thin" className="text-brand-300" />
                      )}
                    </Link>
                    <Link
                      href={`/products/detail?id=${rec.productId}`}
                      className="min-w-0 flex-1 text-[13px] font-bold leading-snug hover:text-brand-700"
                    >
                      <span className="line-clamp-2">{rec.name}</span>
                    </Link>
                    <button
                      onClick={() => addOn(rec.productId)}
                      aria-label={t('order.cart.addOnAria', { name: rec.name })}
                      className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-brand-50 text-brand-800 transition-colors hover:bg-brand-600 hover:text-on-brand"
                    >
                      <Plus size={14} weight="bold" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* summary rail — only where there is a column for it */}
        <div className="surface hidden flex-col gap-3.5 rounded-[22px] p-6 shadow-card lg:sticky lg:top-20 lg:flex">
          <h2 className="text-[17px] font-extrabold">{t('order.cart.summary')}</h2>
          {summary}
          <LinkButton
            href="/checkout"
            className="h-13 w-full rounded-full text-[15px] font-extrabold"
          >
            {t('order.cart.checkout')}
            <ArrowRight size={17} />
          </LinkButton>
        </div>
      </div>

      {/* Everywhere narrower, the rail landed at the bottom of a long scroll: the total and
          the checkout button were permanently below the fold. */}
      {/* `unstickAt="lg"` because the bar is `lg:hidden` and the summary rail returns at
          `lg:`. With the default `sm:` it went static at 640px while still being the only
          total on screen until 1024 — a long cart on a tablet then had neither a pinned
          total nor the rail. */}
      <StickyActionBar className="lg:hidden" unstickAt="lg">
        <button
          type="button"
          onClick={() => setShowSummary(true)}
          className="flex min-h-11 min-w-0 flex-col items-start justify-center"
        >
          <span className="inline-flex items-center gap-1 text-[11.5px] font-bold text-muted">
            {t('order.cart.summary')}
            <CaretUp size={11} weight="bold" />
          </span>
          <Money amount={total} className="text-[17px] font-extrabold" />
        </button>
        <LinkButton
          href="/checkout"
          className="h-13 flex-1 rounded-full text-[15px] font-extrabold"
        >
          {t('order.cart.checkout')}
          <ArrowRight size={17} />
        </LinkButton>
      </StickyActionBar>

      <Sheet
        open={showSummary}
        onClose={() => setShowSummary(false)}
        title={t('order.cart.summary')}
      >
        <div className="flex flex-col gap-3.5">{summary}</div>
      </Sheet>
    </div>
  );
}

export default function CartPage() {
  return (
    <RequireAuth>
      <CartInner />
    </RequireAuth>
  );
}
