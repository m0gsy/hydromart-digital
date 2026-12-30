'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { consoleHome, isStaff } from '@/lib/roles';
import { isServedHere } from '@/lib/deep-link';
import { useLocation } from '@/lib/location-context';
import { useFeatureFlag } from '@/lib/feature-flags';
import { useT } from '@/lib/locale-context';
import { useAsync } from '@/lib/use-async';
import { endpoints } from '@/lib/endpoints';
import { Hero } from '@/components/hero';
import { PromoCarousel } from '@/components/promo-carousel';
import { CategoryGrid } from '@/components/category-grid';
import { NearbyDepots } from '@/components/nearby-depots';
import { LoyaltyHighlight } from '@/components/loyalty-highlight';
import { ActiveOrderCard } from '@/components/active-order-card';
import { ProductRecRail } from '@/components/product-rec-rail';

// Personalized customer Home at `/`. Same route, two emphases branched by auth:
// returning users lead with reorder + live order status (habitual repurchase is
// the #1 lever); guests lead with the value prop + coverage answer, then
// discovery. Every data section hides when empty (see the child components), so
// the page degrades gracefully before the catalog/orders are populated. The
// depot card carries the trust row for both branches.

export default function HomePage() {
  const { customer } = useAuth();
  const router = useRouter();
  // `/` is the customer shop. Any staff role (ops binary or web) belongs in its console, so a
  // session that opens here — cold start, bookmark, back button — is sent on. The role comes
  // from `/auth/me` on mount, so a stale cached CUSTOMER snapshot corrects itself too.
  const staffRole = customer && isStaff(customer.role) ? customer.role : null;
  useEffect(() => {
    if (!staffRole) return;
    // Only to a console this binary carries. The customer app has none: a route it does not
    // serve is a blank screen with no way back, and AppAudienceGate signs that session out.
    const home = consoleHome(staffRole);
    if (isServedHere(home)) router.replace(home);
  }, [staffRole, router]);
  const { location } = useLocation();
  const { t } = useT();

  // Depot-scope best-sellers to the chosen location when known.
  const depotId = location?.depotId ?? null;
  const nearby = depotId ? { depotId } : {};
  const trending = endpoints.recommendations.trending(nearby);

  /*
   * Everything under the hero appears together, once its feeds have answered.
   *
   * Each section draws nothing until its own feed lands, so showing them as they came pushed
   * the rest of the page down while it was being read (layout shift 0.53 on a desktop, where
   * 0.1 is the limit). These are the sections' own reads: `getCached` shares them, so asking
   * here costs no request. A feed that hangs holds the others back for three seconds at most.
   */
  const recommendationsOn = useFeatureFlag('recommendations.ai');
  const isCustomer = !!customer && !staffRole;
  const feeds = useAsync(
    () =>
      Promise.race([
        Promise.allSettled([
          api.getCached(endpoints.promotions.list(depotId)),
          api.getCached(endpoints.products.categories),
          api.getCached(endpoints.loyalty.tiers(depotId)),
          recommendationsOn ? api.getCached(endpoints.recommendations.trending(nearby)) : null,
          recommendationsOn && isCustomer
            ? api.getCached(endpoints.recommendations.reorder(), true)
            : null,
        ]),
        new Promise((resolve) => setTimeout(resolve, 3000, true)),
      ]),
    [trending, depotId, recommendationsOn, isCustomer],
  );
  // Never back to hidden: a reload keeps the previous answer.
  const settled = feeds.data !== null;

  const membershipAndDepot = (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <LoyaltyHighlight />
      <NearbyDepots />
    </div>
  );

  return (
    <div className="flex flex-col gap-[46px]">
      {customer ? (
        <div className="flex flex-col gap-3.5">
          <Hero greetingName={customer.fullName} />
          <ActiveOrderCard />
        </div>
      ) : (
        <Hero />
      )}
      {/* While hidden it is a screen tall, so the footer starts below the fold and stays there. */}
      <div className={`flex flex-col gap-[46px] ${settled ? '' : 'invisible min-h-[100dvh]'}`}>
        {customer && (
          <ProductRecRail
            title={t('home.rail.reorder')}
            subtitle={t('home.rail.reorderSub')}
            endpoint={endpoints.recommendations.reorder()}
            requiresAuth
          />
        )}
        <PromoCarousel depotId={depotId} />
        <CategoryGrid />
        <ProductRecRail title={t('home.rail.trending')} endpoint={trending} />
        {membershipAndDepot}
      </div>
    </div>
  );
}
