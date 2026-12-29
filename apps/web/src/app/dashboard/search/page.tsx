'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { MagnifyingGlass, Storefront, Package, User, Lock, Receipt } from '@phosphor-icons/react';

import { RequireAuth } from '@/components/require-auth';
import { Card, CenterState, ErrorState, Input, Money, Skeleton } from '@/components/ui';
import { api } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { useAuth } from '@/lib/auth-context';
import { useDepot } from '@/lib/depot-context';
import { useT } from '@/lib/locale-context';
import { statusLabel } from '@/lib/order-status';
import { can, isStaff } from '@/lib/roles';
import { canOpenRoute } from '@/lib/route-access';
import { useAsync } from '@/lib/use-async';
import { useDebounce } from '@/lib/use-debounce';
import type { Customer, DepotAdmin, Order, Page, Product } from '@/lib/types';

/*
 * CA-2-61: the depot console's search did not search orders.
 *
 * Depots and products and a customer-by-phone — everything except the object the console
 * exists to work on. A staff member with an order number in their hand, which is what
 * a customer reads out over the phone, got "Tidak ada hasil". The comment here used to
 * call a unified server endpoint "the follow-up"; it is not needed, because `/hq/search`
 * has searched orders by number over the whole table since audit F-12, through an
 * endpoint this console can call just as well.
 *
 * ponytail: still a client-side fan-out over four existing endpoints. One request per
 * source on a screen somebody opens deliberately is not worth a new backend route.
 */
interface Results {
  depots: DepotAdmin[];
  products: Product[];
  orders: Order[];
  customer: Customer | null;
  /** Sources that could not be asked this time — an outage is not "no results". */
  unreachable: ('depots' | 'products' | 'orders' | 'customers')[];
}

const PHONE_RE = /^\+?\d[\d\s-]{6,}$/;

// Each section may fail for the caller's role or the network — return its empty value, but
// REMEMBER the failure: swallowing it turned "could not search orders" into "no orders".
async function safe<T>(
  p: Promise<T>,
  fallback: T,
  label?: Results['unreachable'][number],
  failures?: Results['unreachable'],
): Promise<T> {
  try {
    return await p;
  } catch {
    if (label && failures) failures.push(label);
    return fallback;
  }
}

async function runSearch(q: string, mayLookupCustomer: boolean, depotId: string | null): Promise<Results> {
  const failures: Results['unreachable'] = [];
  const [depotPage, productPage, orderPage, customer] = await Promise.all([
    safe(api.getCached<Page<DepotAdmin>>(endpoints.depots.manage({ search: q, limit: 8 }), true), {
      items: [],
    } as unknown as Page<DepotAdmin>, 'depots', failures),
    safe(api.get<Page<Product>>(endpoints.products.browse({ search: q, limit: 8, depotId }), true), {
      items: [],
    } as unknown as Page<Product>, 'products', failures),
    // Order-number substring, matched by order-service over the whole table (F-12) —
    // not the last twenty rows filtered in the browser.
    safe(api.get<Page<Order>>(endpoints.orders.manage({ orderNumber: q, limit: 8 }), true), {
      items: [],
    } as unknown as Page<Order>, 'orders', failures),
    mayLookupCustomer && PHONE_RE.test(q.trim())
      ? safe(api.get<Customer>(endpoints.auth.customerLookup(q.trim()), true), null, 'customers', failures)
      : Promise.resolve(null),
  ]);
  return {
    depots: depotPage.items ?? [],
    products: productPage.items ?? [],
    orders: orderPage.items ?? [],
    customer,
    unreachable: failures,
  };
}

function Section({
  title,
  icon,
  count,
  children,
}: {
  title: string;
  icon: React.ReactNode;
  count: number;
  children: React.ReactNode;
}) {
  if (count === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2 text-sm font-extrabold text-muted">
        {icon}
        {title}
      </div>
      {children}
    </div>
  );
}

function SearchBody() {
  const { t } = useT();
  const { scopedId } = useDepot();
  const { customer } = useAuth();
  const [input, setInput] = useState('');
  const [q, setQ] = useState('');
  // `auth/customers/lookup` matches a phone against EVERY account on the network and returns
  // name, email and role — there is no per-depot version of it. Depot head and supervisors do
  // not hold `customerPhoneLookup` on purpose, so the source is not queried for them (it used
  // to be, and its 403 was swallowed into an empty result) and the screen says so.
  const mayLookupCustomer = can('customerPhoneLookup', customer?.role);
  // MARKETING may look a number up but not read the depot directory the link would open.
  const customerHref = (phone: string) => `/dashboard/customers?q=${encodeURIComponent(phone)}`;
  const mayOpenCustomer = canOpenRoute('/dashboard/customers', customer?.role);
  // Typing searches by itself once it settles; Enter still searches at once.
  const settled = useDebounce(input, 300);
  useEffect(() => {
    setQ(settled);
  }, [settled]);
  const res = useAsync<Results | null>(
    () => (q.trim() ? runSearch(q.trim(), mayLookupCustomer, scopedId) : Promise.resolve(null)),
    [q, mayLookupCustomer, scopedId],
  );

  const total = res.data
    ? res.data.depots.length +
      res.data.products.length +
      res.data.orders.length +
      (res.data.customer ? 1 : 0)
    : 0;

  const found = res.data?.customer;
  const foundCard = found && (
    <Card className={mayOpenCustomer ? 'p-3.5 transition-colors hover:border-brand-600' : 'p-3.5'}>
      <p className="font-semibold">{found.fullName || found.phone}</p>
      <p className="text-xs text-muted">{found.phone}</p>
    </Card>
  );

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center gap-2">
        <MagnifyingGlass size={24} weight="fill" className="text-brand-500" />
        <h1 className="text-2xl font-bold">{t('dashC.search.heading')}</h1>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          setQ(input);
        }}
      >
        <Input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={t('dashC.search.placeholder')}
          autoFocus
        />
        {!mayLookupCustomer && (
          <p className="mt-1.5 text-xs text-muted">{t('dashC.search.customerUnavailable')}</p>
        )}
      </form>

      {!q.trim() ? (
        <CenterState
          title={t('dashC.search.startTitle')}
          icon={<MagnifyingGlass size={40} weight="fill" />}
        >
          {t('dashC.search.startBody')}
        </CenterState>
      ) : res.loading ? (
        <Skeleton className="h-64 w-full" />
      ) : res.error ? (
        // "Tidak ada hasil untuk <q>" is a statement about the catalogue. A search that
        // could not run is a statement about the search.
        <ErrorState message={res.error} onRetry={res.reload} />
      ) : res.data && res.data.unreachable.length > 0 && total === 0 ? (
        <ErrorState
          message={t('dashC.search.partial', {
            sources: res.data.unreachable.map((k) => t(`dashC.search.${k}`)).join(', '),
          })}
          onRetry={res.reload}
        />
      ) : total === 0 ? (
        <CenterState
          title={t('dashC.search.noResultsTitle')}
          icon={<MagnifyingGlass size={40} weight="fill" />}
        >
          {t('dashC.search.noResultsBody', { q })}
        </CenterState>
      ) : (
        <div className="flex flex-col gap-5">
          {res.data && res.data.unreachable.length > 0 && (
            <p className="rounded-xl border border-app px-3.5 py-2.5 text-xs text-muted" role="status">
              {t('dashC.search.partial', {
                sources: res.data.unreachable.map((k) => t(`dashC.search.${k}`)).join(', '),
              })}
            </p>
          )}
          <Section
            title={t('dashC.search.depots')}
            icon={<Storefront size={16} weight="fill" />}
            count={res.data!.depots.length}
          >
            {res.data!.depots.map((d) => (
              <Link key={d.id} href="/dashboard/depots">
                <Card className="flex items-center justify-between gap-3 p-3.5 transition-colors hover:border-brand-600">
                  <div>
                    <p className="font-semibold">{d.name}</p>
                    <p className="text-xs text-muted">
                      {d.code} · {d.city}
                    </p>
                  </div>
                </Card>
              </Link>
            ))}
          </Section>

          <Section
            title={t('dashC.search.products')}
            icon={<Package size={16} weight="fill" />}
            count={res.data!.products.length}
          >
            {res.data!.products.map((p) => (
              <Card key={p.id} className="flex items-center justify-between gap-3 p-3.5">
                <div>
                  <p className="font-semibold">{p.name}</p>
                  <p className="text-xs text-muted">{p.sku}</p>
                </div>
                <Money amount={p.basePrice} className="font-semibold" />
              </Card>
            ))}
          </Section>

          <Section
            title={t('dashC.search.orders')}
            icon={<Receipt size={16} weight="fill" />}
            count={res.data!.orders.length}
          >
            {res.data!.orders.map((o) => (
              // The queue opens an order in its panel; `/dashboard/orders/<id>` is no route.
              <Link key={o.id} href={`/dashboard/orders?order=${encodeURIComponent(o.id)}`}>
                <Card className="flex items-center justify-between gap-3 p-3.5 transition-colors hover:border-brand-600">
                  <div>
                    <p className="font-semibold">{o.orderNumber}</p>
                    <p className="text-xs text-muted">{statusLabel(o.status)}</p>
                  </div>
                  <Money amount={o.total} className="font-semibold" />
                </Card>
              </Link>
            ))}
          </Section>

          {res.data!.customer && (
            <Section
              title={t('dashC.search.customers')}
              icon={<User size={16} weight="fill" />}
              count={1}
            >
              {mayOpenCustomer ? (
                <Link href={customerHref(res.data!.customer.phone)}>{foundCard}</Link>
              ) : (
                foundCard
              )}
            </Section>
          )}
        </div>
      )}
    </div>
  );
}

function Gate() {
  const { t } = useT();
  const { customer } = useAuth();
  if (!isStaff(customer?.role)) {
    return (
      <CenterState title={t('dashC.search.gateTitle')} icon={<Lock size={40} weight="fill" />}>
        {t('dashC.search.gateBody')}
      </CenterState>
    );
  }
  return <SearchBody />;
}

export default function SearchPage() {
  return (
    <RequireAuth>
      <Gate />
    </RequireAuth>
  );
}
