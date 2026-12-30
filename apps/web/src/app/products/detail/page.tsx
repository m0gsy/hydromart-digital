'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  ArrowsClockwise,
  CaretRight,
  Check,
  Clock,
  Drop,
  Plus,
  ShoppingCartSimple,
  Storefront,
  Trophy,
} from '@phosphor-icons/react';

import { RemoteImage } from '@/components/remote-image';
import { FavoriteButton } from '@/components/favorite-button';
import { QuantityStepper } from '@/components/quantity-stepper';
import {
  Button,
  Chip,
  ErrorState,
  MemberPrice,
  Money,
  Skeleton,
  StickyActionBar,
} from '@/components/ui';
import { useToast } from '@/components/toast';
import { api, ApiError } from '@/lib/api';
import { useCart } from '@/lib/cart-context';
import { endpoints } from '@/lib/endpoints';
import { useAuth } from '@/lib/auth-context';
import { tierLabel } from '@/lib/code-labels';
import { useLocation } from '@/lib/location-context';
import { cartDepotId } from '@/lib/location-store';
import { currentPath, setPendingAdd } from '@/lib/pending-add';
import { useT } from '@/lib/locale-context';
import { soldAt, useDepotPrices } from '@/lib/depot-price';
import { memberPrice, useMemberRate } from '@/lib/member';
import { depotOpenState } from '@/lib/opening-hours';
import { useRecommendationProducts } from '@/lib/product-photos';
import { useAsync } from '@/lib/use-async';
import { useFeatureFlag } from '@/lib/feature-flags';
import type {
  Cart,
  Category,
  LoyaltyAccount,
  NearbyDepot,
  Product,
  Recommendation,
} from '@/lib/types';
import { useQueryParam } from '@/lib/use-query-param';

export default function ProductDetailPage() {
  const id = useQueryParam('id');
  const router = useRouter();
  const { customer } = useAuth();
  const { apply } = useCart();
  const rate = useMemberRate();
  const { location } = useLocation();
  const { t } = useT();

  const {
    data: product,
    error,
    loading,
    reload,
  } = useAsync<Product>(() => api.get(endpoints.products.get(id)), [id]);

  // Category name for the breadcrumb + tint pill — same source the catalog uses.
  const { data: categories } = useAsync<Category[]>(
    () => api.getCached<Category[]>(endpoints.products.categories),
    [],
  );
  const category = categories?.find((c) => c.id === product?.categoryId) ?? null;

  // Signed-in member's own tier — drives the amber note (hidden for guests). The
  // teaser member-price chip below still uses `rate` (entry-tier teaser).
  // ponytail: useMemberRate already fetches loyalty/me internally but doesn't
  // expose the tier; a second read is the lazy way to name the tier without
  // touching member.ts.
  // CA-3-15: scoped to the depot that will BILL. Tier thresholds and member rates are
  // per-depot settings, so an unscoped read answers against the GLOBAL ladder — and this
  // page was the only one of seven `loyalty.me` callers that sent no depot. The note it
  // draws sits beside a price the same page charges from `cartDepotId()`, so the two
  // disagreed whenever a depot overrode the rate.
  const { data: account } = useAsync<LoyaltyAccount | null>(
    () =>
      customer ? api.get(endpoints.loyalty.me(location?.depotId ?? null), true) : Promise.resolve(null),
    [customer, location?.depotId],
  );

  // Best-effort delivery discovery: nearest depot to the user's chosen location.
  // Never blocks the page — resolves to null when no location is set or none found.
  const { data: depot } = useAsync<NearbyDepot | null>(
    () =>
      location
        ? api
            .get<NearbyDepot[]>(
              endpoints.depots.nearby({ lat: location.lat, lng: location.lng, limit: 1 }),
            )
            .then((d) => d[0] ?? null)
        : Promise.resolve(null),
    [location?.lat, location?.lng],
  );

  // Frequently-bought-together — fed by the related-products source. No price on
  // Recommendation, so the mini-cards show name + unit only (never fabricated).
  // PG-03: the shelf price for this product at the shopper's depot.
  const shelf = useDepotPrices(product ? [product.id] : []);

  /*
   * CA-3-16 / CA-3-18. `depots.nearby` answers with the NEAREST depot, which is not the
   * same as one that serves this address or one that is open. The card printed "Dikirim
   * dari X", a green "Buka" chip and "tiba hari ini" over both — for a depot 40 km outside
   * its own radius at eleven at night. Checkout then refuses the order, or takes it and
   * lets `expireAbandoned` cancel it about an hour later with nobody told.
   *
   * `withinService` and `depotOpenState` are the two answers the server already computes;
   * this screen simply stopped ignoring them.
   */
  const serves = depot?.withinService === true;
  const openState = depot ? depotOpenState(depot.operatingHours, depot.holidays) : 'tutup';
  const shelfPrice = (product && shelf.prices.get(product.id)) ?? product?.basePrice ?? 0;
  const soldHere = !product || soldAt(product, location?.depotId);

  const recommendationsOn = useFeatureFlag('recommendations.ai');
  const subscriptionsOn = useFeatureFlag('subscriptions.galon');
  const { data: related } = useAsync<Recommendation[]>(
    () =>
      recommendationsOn
        ? api.get<Recommendation[]>(endpoints.recommendations.related(id))
        : Promise.resolve([]),
    [id, recommendationsOn],
  );
  // The four that will actually be drawn, and their photos — one catalogue call for the
  // row, never one per card. Hooks run before the early returns below, so the slice is
  // computed here rather than at the render site.
  const relatedCandidates = (related ?? []).slice(0, 4);
  const relatedProducts = useRecommendationProducts(relatedCandidates);
  // Another depot's own product cannot be bought here, so it is not suggested here.
  const shownRelated = relatedCandidates.filter((item) => {
    const other = relatedProducts.get(item.productId);
    return !other || soldAt(other, location?.depotId);
  });

  const [qty, setQty] = useState(1);
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [activeImg, setActiveImg] = useState(0);

  // Effective gallery: the primary imageUrl first, then any extra images[]. Legacy
  // products carry only imageUrl, so the strip below simply shows the one real photo.
  const gallery = product
    ? [product.imageUrl, ...(product.images ?? [])].filter((u): u is string => Boolean(u))
    : [];
  const mainImg = gallery[activeImg] ?? gallery[0] ?? null;

  async function addToCart() {
    if (!customer) {
      // G1: the quantity chosen on this screen travels too — signing in must not silently
      // reset it to one.
      setPendingAdd({ productId: id, quantity: qty });
      router.push(`/login?next=${encodeURIComponent(currentPath())}`);
      return;
    }
    setAdding(true);
    setAddError(null);
    try {
      // Audit F-7: the POST already returns the priced cart; no follow-up GET.
      apply(
        await api.post<Cart>(
          endpoints.cart.items(cartDepotId()),
          { productId: id, quantity: qty },
          true,
        ),
      );
      setAdded(true);
    } catch (e) {
      setAddError(e instanceof ApiError ? e.message : t('shop.pdp.addError'));
    } finally {
      setAdding(false);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      {/* breadcrumb — Belanja › {category} › {product} */}
      <nav
        aria-label="breadcrumb"
        className="flex flex-wrap items-center gap-2 text-[13px] font-semibold text-muted"
      >
        <Link href="/products" className="tap-44 hover:text-brand-700">
          {t('nav.shop')}
        </Link>
        {category && (
          <>
            <CaretRight size={12} weight="bold" className="text-brand-300" />
            <Link href={`/products?category=${category.id}`} className="tap-44 hover:text-brand-700">
              {category.name}
            </Link>
          </>
        )}
        {product && (
          <>
            <CaretRight size={12} weight="bold" className="text-brand-300" />
            <span className="text-[color:var(--text)]">{product.name}</span>
          </>
        )}
      </nav>

      {loading ? (
        <div className="grid grid-cols-1 gap-8 sm:grid-cols-2 sm:gap-12">
          <Skeleton className="aspect-square rounded-[24px]" />
          <div className="flex flex-col gap-4">
            <Skeleton className="h-9 w-2/3" />
            <Skeleton className="h-6 w-1/3" />
            <Skeleton className="h-24 w-full rounded-2xl" />
          </div>
        </div>
      ) : error || !product ? (
        <ErrorState message={error ?? t('shop.pdp.notFound')} onRetry={reload} />
      ) : (
        // The two-column case already guards its tracks with `minmax(0,…)`; the implicit
        // single-column one did not, and a grid track defaults to `min-width:auto` — so the
        // widest descendant sized the whole column and the busiest customer screen ran 93px
        // past a 320px phone (135px with a nine-figure price), with `body` clipping the
        // difference rather than scrolling it. Measured, both locales.
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-8 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] sm:gap-12">
          {/* gallery — main image + a thumbnail strip when the product has >1 photo */}
          <div className="flex flex-col gap-3">
            <div className="flex aspect-square items-center justify-center overflow-hidden rounded-[24px] bg-[color:var(--surface-soft)]">
              {/* Audit F-11: the LCP element on the busiest customer screen. */}
              {mainImg ? (
                <RemoteImage
                  src={mainImg}
                  alt={product.name}
                  priority
                  className="h-full w-full object-cover"
                  // CA-3-63: and this one is the LCP element.
                  fallback={<Drop size={96} weight="thin" className="text-brand-300" />}
                />
              ) : (
                <Drop size={96} weight="thin" className="text-brand-300" />
              )}
            </div>
            {gallery.length > 1 && (
              <div className="grid grid-cols-4 gap-3">
                {gallery.map((url, i) => (
                  <button
                    key={`${url}-${i}`}
                    type="button"
                    onClick={() => setActiveImg(i)}
                    aria-label={t('shop.pdp.viewImage', { n: i + 1 })}
                    aria-current={i === activeImg}
                    className={`flex aspect-square items-center justify-center overflow-hidden rounded-[14px] border-2 bg-[color:var(--surface-soft)] transition-colors ${
                      i === activeImg
                        ? 'border-brand-600'
                        : 'border-transparent hover:border-brand-300'
                    }`}
                  >
                    <RemoteImage
                      src={url}
                      alt=""
                      className="h-full w-full object-cover"
                      fallback={<Drop size={20} weight="thin" className="text-brand-300" />}
                    />
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* info */}
          <div className="flex flex-col gap-[18px]">
            <div className="flex flex-col gap-2.5">
              {category && (
                <span className="w-fit rounded-full bg-brand-50 px-[13px] py-[5px] text-xs font-extrabold text-brand-800">
                  {category.name}
                </span>
              )}
              <h1 className="text-[32px] font-extrabold leading-[1.1] tracking-[-0.03em]">
                {product.name}
              </h1>
              <p className="text-sm text-muted">
                {t('shop.pdp.unitSku', { unit: product.unit, sku: product.sku })}
              </p>
            </div>

            {/* PG-03: the depot's price, from the same function the cart is billed by. When
                the depot could not be asked this is the catalogue price and it says so —
                it used to print the catalogue price either way, and the cart then charged
                something else. */}
            <div className="flex items-baseline gap-3">
              <Money amount={shelfPrice} className="text-[30px] font-extrabold tracking-tight" />
              {rate > 0 && <MemberPrice amount={memberPrice(shelfPrice, rate)} />}
            </div>
            {shelf.basis === 'CATALOG' && shelf.depotKnown && (
              <p className="text-xs text-muted">{t('customerFix.checkout.catalogPricing')}</p>
            )}

            {/* member note — signed-in members only, names the tier */}
            {customer && account && account.discountRate > 0 && (
              <div className="flex items-center gap-2 rounded-xl bg-[color:var(--warning-bg)] px-3.5 py-2.5 text-[13px] text-[color:var(--warning)]">
                <Trophy size={16} weight="fill" />
                <span>
                  <span className="font-extrabold">{tierLabel(t, account.tier)}</span>
                  {' · '}
                  {t('shop.pdp.memberDiscount', {
                    percent: Math.round(account.discountRate * 100),
                  })}
                </span>
              </div>
            )}

            {/* delivery answer */}
            <div className="surface flex flex-col gap-3 rounded-[18px] border border-app p-[18px]">
              {depot ? (
                <>
                  <div className="flex items-center gap-3">
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-50">
                      <Storefront size={18} weight="fill" className="text-brand-600" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-bold">
                        {t('shop.pdp.deliveredFrom', { depot: depot.name })}
                      </p>
                      <p className="text-[12.5px] text-muted">
                        {t('shop.pdp.deliveryMeta', {
                          km: depot.distanceKm.toFixed(1).replace('.', ','),
                        })}{' '}
                        <Money amount={depot.deliveryFee} />
                      </p>
                    </div>
                    <Chip tone={openState === 'buka' ? 'success' : 'amber'}>
                      {t(
                        openState === 'buka'
                          ? 'shop.pdp.open'
                          : openState === 'istirahat'
                            ? 'shop.pdp.onBreak'
                            : 'shop.pdp.closed',
                      )}
                    </Chip>
                  </div>
                  {/* The cut-off promises TODAY. It may only be said by a depot that is
                      open and actually delivers here; otherwise it is the sentence the
                      customer will quote back when the order does not arrive. */}
                  <div className="flex items-center gap-2 border-t border-app pt-3 text-[13px] font-bold text-[color:var(--text)]">
                    <Clock size={16} weight="fill" className="text-brand-600" />
                    {openState === 'buka' && serves
                      ? t('shop.pdp.cutoff')
                      : !serves
                        ? t('shop.pdp.outOfArea', {
                            depot: depot.name,
                            km: depot.distanceKm.toFixed(1).replace('.', ','),
                          })
                        : t('shop.pdp.closedNote')}
                  </div>
                </>
              ) : (
                <div className="flex items-center gap-3">
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-50">
                    <Storefront size={18} weight="fill" className="text-brand-600" />
                  </span>
                  <p className="text-sm font-semibold text-muted">{t('shop.pdp.setLocation')}</p>
                </div>
              )}
            </div>

            {/* A2. These two sat AFTER the sticky bar. The bar is pinned to the bottom of
                the viewport on mobile, so the confirmation you get for adding to cart — and
                the error you get when it fails — rendered underneath the very CTA that
                produced them. Moved above it, where a message about the button belongs.

                The product description below the bar stays where it is on purpose: that is
                long-form content you scroll through, and keeping the CTA pinned over it is
                exactly what a sticky action bar is for. */}
            {added && (
              <Link href="/cart" className="text-sm font-semibold text-brand-700">
                {t('shop.pdp.toCart')}
              </Link>
            )}
            {addError && (
              <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
                {addError}
              </p>
            )}
            {/* Flow PR-7b: the subscription form, opened on this product. */}
            {!soldHere && (
              <p className="rounded-xl bg-[color:var(--surface-soft)] px-3.5 py-2.5 text-[13px] font-semibold text-muted">
                {t('shop.pdp.notSoldHere')}
              </p>
            )}
            {subscriptionsOn && soldHere && (
              <Link
                href={`/subscriptions?product=${encodeURIComponent(id)}`}
                className="inline-flex min-h-11 items-center gap-1.5 self-start text-sm font-semibold text-brand-700"
              >
                <ArrowsClockwise size={16} weight="bold" />
                {t('shop.pdp.subscribe')}
              </Link>
            )}

            {/* qty + CTA — sticky on mobile, inline on desktop */}
            <StickyActionBar>
              <QuantityStepper value={qty} onChange={setQty} disabled={adding} />
              <Button
                onClick={addToCart}
                loading={adding}
                disabled={!soldHere}
                className="h-[54px] min-w-0 flex-1 basis-full rounded-full text-[15.5px] font-extrabold sm:basis-auto"
              >
                {added ? (
                  <>
                    <Check size={19} weight="bold" /> {t('shop.pdp.added')}
                  </>
                ) : (
                  <>
                    <ShoppingCartSimple size={19} weight="fill" /> {t('shop.pdp.addToCart')}{' '}
                    <Money amount={qty * shelfPrice} />
                  </>
                )}
              </Button>
              <FavoriteButton productId={id} className="h-[54px] w-[54px]" />
            </StickyActionBar>

            {product.description && (
              <p className="text-sm leading-[1.7] text-muted">{product.description}</p>
            )}
          </div>
        </div>
      )}

      {/* Frequently bought together — omitted entirely when there's no related data */}
      {product && shownRelated.length > 0 && (
        <section className="mt-6">
          <h2 className="mb-4 text-[21px] font-extrabold tracking-tight">
            {t('shop.pdp.related')}
          </h2>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            {shownRelated.map((item) => (
              <FbtCard
                key={item.productId}
                item={item}
                product={relatedProducts.get(item.productId)}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

// Horizontal mini-card for the frequently-bought row. Duplicates the add-to-cart
// wiring of ProductRecRail's RailCard — ponytail: the shared rail renders a
// different (row vs tile) layout, so this page needs its own card shape. The photo
// lookup is NOT duplicated: `useRecommendationProducts` is the one both call, because
// this card being a pre-fix copy of that one is exactly how H1 happened. It now carries the
// NAME too — recommendation-service mirrors the name off the order item that last bought the
// product, so after a rename this row disagreed with the page it sits on.
function FbtCard({ item, product }: { item: Recommendation; product?: Product }) {
  const name = product?.name ?? item.name;
  const imageUrl = product?.imageUrl;
  const router = useRouter();
  const { t } = useT();
  const { customer } = useAuth();
  const { bump, apply } = useCart();
  const { toast } = useToast();
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState(false);

  async function add(e: React.MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (!customer) {
      setPendingAdd({ productId: item.productId, quantity: 1 });
      router.push(`/login?next=${encodeURIComponent(currentPath())}`);
      return;
    }
    setAdding(true);
    bump(1); // optimistic badge until the server's own cart lands
    try {
      // Audit F-7: POST /cart/items answers with the whole priced cart — adopting it
      // replaces the GET that used to follow every single add.
      apply(
        await api.post<Cart>(
          endpoints.cart.items(cartDepotId()),
          { productId: item.productId, quantity: 1 },
          true,
        ),
      );
      setAdded(true);
    } catch (e) {
      // CA-3-34, same shape as the cart's three: the badge rolled back and nothing said why,
      // so a tap that hit "stok habis" was indistinguishable from a tap that missed. A toast
      // rather than inline text because this card is rendered INSIDE a <Link> with no room
      // for a message — the reason CA-3-24 chose a toast for the same shape on product-card.
      toast(e instanceof ApiError ? e.message : t('shop.pdp.addError'), 'error');
      bump(-1);
    } finally {
      setAdding(false);
    }
  }

  return (
    <Link
      href={`/products/detail?id=${item.productId}`}
      className="surface flex items-center gap-[13px] rounded-[18px] p-3 shadow-card transition-shadow hover:shadow-lift"
    >
      <span className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-[color:var(--surface-soft)]">
        {/*
          H1. This drew the placeholder drop UNCONDITIONALLY, so a related product's photo
          could never reach this row however many were uploaded — the identical defect the
          home rail had, in the card that was copied from it before the fix landed.
        */}
        {imageUrl ? (
          <RemoteImage
            src={imageUrl}
            alt={name}
            className="h-full w-full object-cover"
            fallback={<Drop size={30} weight="thin" className="text-brand-300" />}
          />
        ) : (
          <Drop size={30} weight="thin" className="text-brand-300" />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <h3 className="line-clamp-2 text-[13.5px] font-bold leading-snug">{name}</h3>
        <p className="mt-0.5 text-[13px] text-muted">{item.unit}</p>
      </div>
      <button
        onClick={add}
        disabled={adding}
        aria-label={t('shop.card.addAria', { name })}
        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-brand-50 text-brand-700 transition-colors hover:bg-brand-600 hover:text-on-brand disabled:opacity-50"
      >
        {added ? <Check size={16} weight="bold" /> : <Plus size={16} weight="bold" />}
      </button>
    </Link>
  );
}
