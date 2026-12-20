'use client';

import Link from 'next/link';
import {
  ArrowLeft,
  ClockCounterClockwise,
  Drop,
  Lock,
  Phone,
  ShoppingCart,
  Warning,
} from '@phosphor-icons/react';

import { OverdueGallons } from '@/components/dashboard/overdue-gallons';
import { EntityLink } from '@/components/entity-link';
import { StatusBadge } from '@/components/order-views';
import { ExternalLink } from '@/components/external-link';
import { RemoteImage } from '@/components/remote-image';
import { RequireAuth } from '@/components/require-auth';
import { Badge, Button, Card, CenterState, Chip, ErrorState, LinkButton, Money, Skeleton } from '@/components/ui';
import { api } from '@/lib/api';
import { churnRiskLabel } from '@/lib/code-labels';
import { endpoints } from '@/lib/endpoints';
import { entityHref } from '@/lib/entity-href';
import { formatAddress, formatDateTime, formatIDR, mediaUrl } from '@/lib/format';
import { useAuth } from '@/lib/auth-context';
import { useDepot } from '@/lib/depot-context';
import { useT } from '@/lib/locale-context';
import {
  canViewDepotCrm,
  canUseManagerConsole,
  canViewResellers,
  canWriteDepotCrm,
} from '@/lib/roles';
import { AddressPinFix } from '@/components/dashboard/address-pin-fix';
import { podPinHint } from '@/lib/pod-pin';
import { canOpenRoute } from '@/lib/route-access';
import { CustomerReferralCard } from '@/components/dashboard/customer-referral-card';
import { useAsync } from '@/lib/use-async';
import type { Reseller } from '@/lib/reseller';
import type { Delivery, DepotCustomerDetail, OrderStatus, Page } from '@/lib/types';
import { useQueryParam } from '@/lib/use-query-param';

function initials(name: string | null): string {
  if (!name) return '?';
  const parts = name.trim().split(/\s+/);
  return (parts[0]![0]! + (parts[1]?.[0] ?? '')).toUpperCase();
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Card className="p-4 text-center">
      <p className="text-xs text-[color:var(--text-muted)]">{label}</p>
      <p className="mt-1 text-lg font-bold tabular-nums">{children}</p>
    </Card>
  );
}

const CHURN_TONE = { LOW: 'success', MEDIUM: 'warning', HIGH: 'danger' } as const;

function DetailBody({ id }: { id: string }) {
  const { t } = useT();
  const { scopedId } = useDepot();

  const detail = useAsync<DepotCustomerDetail>(
    () =>
      scopedId
        ? api.get(endpoints.depotCrm.detail(id, scopedId), true)
        : Promise.reject(new Error(t('hrFix.customerDetail.pickDepot'))),
    [id, scopedId],
  );

  const { customer } = useAuth();
  const isManager = canUseManagerConsole(customer?.role);
  const canFixPin = canWriteDepotCrm(customer?.role);
  // P2-4: the last deliveries to this customer, to spot a pin couriers keep finding wrong.
  // Read only for whoever can fix it; a refusal or outage simply shows no suggestion.
  const pods = useAsync<Page<Delivery> | null>(
    () =>
      canFixPin && scopedId
        ? api.get(
            endpoints.deliveries.list({
              depotId: scopedId,
              customerId: id,
              statuses: ['DELIVERED'],
              limit: 20,
            }),
            true,
          )
        : Promise.resolve(null),
    [id, scopedId, canFixPin],
  );

  // SOP §7: if this customer is an agen, show their registration photo here too — this is
  // the screen a depot opens to check who they are dealing with. 404 = not an agen, which
  // is the common case, so the lookup fails soft to null rather than surfacing an error.
  const reseller = useAsync<Reseller | null>(
    () =>
      canViewResellers(customer?.role)
        ? api.get<Reseller>(endpoints.resellers.detail(id), true).catch(() => null)
        : Promise.resolve(null),
    [id, customer?.role],
  );

  return (
    <div className="flex flex-col gap-5">
      <Link
        href="/dashboard/customers"
        className="tap-44 inline-flex items-center gap-1.5 text-sm font-medium text-brand-600 hover:underline"
      >
        <ArrowLeft size={16} />
        {t('dashA.customerDetail.back')}
      </Link>

      {/* Only the FIRST load blanks the card: a reload after a pin fix keeps it, and the
          address the person just fixed stays where they were looking. */}
      {detail.loading && !detail.data ? (
        <Skeleton className="h-64 w-full" />
      ) : detail.error ? (
        <ErrorState message={detail.error} onRetry={detail.reload} />
      ) : !detail.data ? (
        <CenterState title={t('dashA.customerDetail.notFoundTitle')}>{t('dashA.customerDetail.notFoundBody')}</CenterState>
      ) : (
        (() => {
          const { profile, addresses, depositLedger, recentOrders } = detail.data!;
          return (
            <>
              {/* Header */}
              <div className="flex items-center gap-3">
                <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-brand-100 text-lg font-bold text-brand-800">
                  {initials(profile.fullName)}
                </span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="truncate text-2xl font-bold">
                      {profile.fullName ?? t('dashA.customerDetail.noName')}
                    </h1>
                    {profile.isSubscriber && <Chip tone="tint">{t('dashA.customerDetail.subscriber')}</Chip>}
                  </div>
                  <p className="text-sm text-[color:var(--text-muted)]">{profile.phone ?? '—'}</p>
                </div>
              </div>

              {/* Stats */}
              <div className="grid grid-cols-3 gap-3">
                <Stat label={t('dashA.customerDetail.totalOrders')}>{profile.orderCount ?? '—'}</Stat>
                <Stat label={t('dashA.customerDetail.totalSpent')}>
                  {profile.totalSpentIdr == null ? '—' : <Money amount={profile.totalSpentIdr} />}
                </Stat>
                <Stat label={t('dashA.customerDetail.gallonsOnLoan')}>
                  {/* J-2: unread and zero are different answers — see GallonCell. */}
                  {profile.gallonsOnLoan == null ? (
                    <span className="text-[color:var(--text-muted)]">{t('hrFix.customerDetail.notLinked')}</span>
                  ) : (
                    <span className={profile.gallonsOnLoan >= 3 ? 'text-[color:var(--danger)]' : ''}>
                      {profile.gallonsOnLoan}
                    </span>
                  )}
                </Stat>
              </div>

              <OverdueGallons
                overdue={profile.overdueGallons}
                oldestAt={profile.oldestGallonAt}
                variant="line"
              />

              {/* SOP §7 — agen registration photo, when this customer is one. */}
              {reseller.data?.photoUrl && (
                <Card className="flex items-center gap-3 p-4">
                  <RemoteImage
                    src={mediaUrl(reseller.data.photoUrl)}
                    alt={t('dashA.customerDetail.resellerDocTitle')}
                    width={64}
                    height={64}
                    className="h-16 w-16 rounded-xl object-cover"
                  />
                  <div>
                    <p className="text-sm font-semibold">
                      {t('dashA.customerDetail.resellerDocTitle')}
                    </p>
                    <p className="text-xs text-[color:var(--text-muted)]">
                      {t('dashA.customerDetail.resellerDocNote')}
                    </p>
                  </div>
                </Card>
              )}

              {/* Manager churn-risk panel (12b) — only when the forecast aggregate is present. */}
              {isManager && profile.churnRisk && (
                <Card className="flex items-center gap-3 p-4">
                  <Warning size={22} weight="fill" className="text-[color:var(--warning)]" />
                  <div>
                    <p className="text-sm font-semibold">{t('dashA.customerDetail.churnTitle')}</p>
                    <p className="text-xs text-[color:var(--text-muted)]">
                      {t('dashA.customerDetail.churnBody')}
                    </p>
                  </div>
                  <Badge tone={CHURN_TONE[profile.churnRisk]}>{churnRiskLabel(t, profile.churnRisk)}</Badge>
                </Card>
              )}

              {/* Deposit galon ledger */}
              <section>
                <div className="mb-2 flex items-center gap-2">
                  <Drop size={18} weight="fill" className="text-brand-500" />
                  <h2 className="text-lg font-bold">{t('dashA.customerDetail.depositTitle')}</h2>
                </div>
                <Card className="p-4">
                  {depositLedger.length === 0 ? (
                    <p className="text-sm text-[color:var(--text-muted)]">{t('dashA.customerDetail.depositEmpty')}</p>
                  ) : (
                    <ul className="flex flex-col gap-2">
                      {depositLedger.map((e) => (
                        <li key={e.id} className="flex items-center justify-between gap-3 text-sm">
                          <div>
                            <span className="font-medium">
                              {e.type === 'ISSUE'
                                ? t('dashA.customerDetail.ledgerIssue', { n: e.quantity })
                                : t('dashA.customerDetail.ledgerReturn', { n: e.quantity })}
                            </span>
                            <p className="text-xs text-[color:var(--text-muted)]">{formatDateTime(e.at)}</p>
                          </div>
                          <span
                            className={`font-semibold tabular-nums ${
                              e.type === 'ISSUE' ? 'text-[color:var(--success)]' : 'text-[color:var(--danger)]'
                            }`}
                          >
                            {e.type === 'ISSUE' ? '+' : '−'}
                            {formatIDR(e.amountIdr)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
              </section>

              <CustomerReferralCard customerId={id} role={customer?.role} />

              {/* Recent orders */}
              <section>
                <div className="mb-2 flex items-center gap-2">
                  <ClockCounterClockwise size={18} weight="fill" className="text-brand-500" />
                  <h2 className="text-lg font-bold">{t('dashA.customerDetail.ordersTitle')}</h2>
                </div>
                <Card className="p-4">
                  {recentOrders.length === 0 ? (
                    <p className="text-sm text-[color:var(--text-muted)]">{t('dashA.customerDetail.ordersEmpty')}</p>
                  ) : (
                    <ul className="flex flex-col gap-2">
                      {recentOrders.map((o) => (
                        <li key={o.id} className="flex items-center justify-between gap-3 text-sm">
                          <div>
                            <span className="flex items-center gap-2 font-medium">
                              <EntityLink href={entityHref('order', o.id, 'dashboard', customer?.role)}>
                                {/* Absent while customer-service is a release behind the web. */}
                                {o.orderNumber || t('opsFix.inv.reservedOrderUnread')}
                              </EntityLink>
                              <StatusBadge status={o.status as OrderStatus} />
                            </span>
                            <p className="text-xs text-[color:var(--text-muted)]">{formatDateTime(o.placedAt)}</p>
                          </div>
                          <Money amount={o.totalIdr} className="font-semibold" />
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
              </section>

              {addresses.length > 0 && (
                <section>
                  <h2 className="mb-2 text-lg font-bold">{t('dashA.customerDetail.addressesTitle')}</h2>
                  <div className="flex flex-col gap-2">
                    {addresses.map((a) => (
                      <Card key={a.id} className="flex items-start justify-between gap-3 p-4">
                        <div className="min-w-0">
                          <p className="font-semibold">
                            {a.label}
                            {a.isPrimary && <Chip tone="outline" className="ml-2">{t('dashA.customerDetail.primary')}</Chip>}
                          </p>
                          <p className="text-sm text-[color:var(--text-muted)]">
                            {formatAddress(a)}
                          </p>
                          {scopedId && (
                            <AddressPinFix
                              customerId={id}
                              depotId={scopedId}
                              address={a}
                              canFix={canFixPin}
                              hint={podPinHint(a, pods.data?.items ?? [])}
                              onSaved={() => {
                                detail.reload();
                                pods.reload();
                              }}
                            />
                          )}
                        </div>
                        {a.inRadius != null && (
                          <Badge tone={a.inRadius ? 'success' : 'warning'}>
                            {a.inRadius ? t('dashA.customerDetail.inRadius') : t('dashA.customerDetail.outRadius')}
                          </Badge>
                        )}
                      </Card>
                    ))}
                  </div>
                </section>
              )}

              {/* Footer actions */}
              <div className="flex gap-3">
                {profile.phone ? (
                  <ExternalLink href={`tel:${profile.phone}`} className="flex-1">
                    <Button variant="secondary" className="w-full">
                      <Phone size={16} className="mr-1" />
                      {t('dashA.customerDetail.call')}
                    </Button>
                  </ExternalLink>
                ) : (
                  <Button variant="secondary" className="flex-1" disabled>
                    <Phone size={16} className="mr-1" />
                    Hubungi
                  </Button>
                )}
                {/* CA-3-70: was <Link><Button> — a control inside a control. The order is made
                    at the till, which opens with this customer on it; the queue it used to
                    open creates nothing, and refuses a role that only reads the directory. */}
                {/* The till sells for `assignedDepotId ?? scopedId`: a manager viewing another
                    depot's customer would book the sale at their own depot. */}
                {canOpenRoute('/dashboard/walk-in', customer?.role) &&
                  (customer?.assignedDepotId ?? scopedId) === scopedId && (
                  <LinkButton
                    href={
                      profile.phone
                        ? `/dashboard/walk-in?phone=${encodeURIComponent(profile.phone)}`
                        : '/dashboard/walk-in'
                    }
                    className="w-full flex-1"
                  >
                    <ShoppingCart size={16} className="mr-1" />
                    {t('dashA.customerDetail.createOrder')}
                  </LinkButton>
                )}
              </div>
            </>
          );
        })()
      )}
    </div>
  );
}

function Gate() {
  const { t } = useT();
  const { customer } = useAuth();
  const routeId = useQueryParam('id');
  if (!canViewDepotCrm(customer?.role)) {
    return (
      <CenterState title={t('dashA.customerDetail.gateTitle')} icon={<Lock size={40} weight="fill" />}>
        {t('dashA.customerDetail.gateBody')}
      </CenterState>
    );
  }
  return <DetailBody id={routeId} />;
}

export default function CustomerDetailPage() {
  return (
    <RequireAuth>
      <Gate />
    </RequireAuth>
  );
}
