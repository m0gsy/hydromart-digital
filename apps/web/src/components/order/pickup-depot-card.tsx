'use client';

import { ChatCircleDots, MapPin, Receipt } from '@phosphor-icons/react';

import { ExternalLink } from '@/components/external-link';
import { Chip } from '@/components/ui';
import { api } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { formatDateTime } from '@/lib/format';
import { useT } from '@/lib/locale-context';
import { DEPOT_OPEN_LABEL, depotOpenState } from '@/lib/opening-hours';
import { useAsync } from '@/lib/use-async';
import type { DeliveryOptions, Depot, Order } from '@/lib/types';

const PANEL = 'surface rounded-[22px] border border-app';

/**
 * Where to collect an "ambil sendiri" order, and by when. This replaces the delivery-address card:
 * a pick-up has no address of its own, only a depot and a promise that it is held for a while.
 *
 * Every read is fail-soft. The depot's address and phone are a convenience on top of an order that
 * is already placed, so a read that fails removes its line and never the card.
 */
export function PickupDepotCard({
  order,
  payAtCounter,
  fallbackName,
  className = '',
}: {
  order: Order;
  /** The depot's name from a read the page already holds, for when this card's own read fails. */
  fallbackName?: string;
  /** No payment exists yet: the customer pays when they collect. */
  payAtCounter: boolean;
  className?: string;
}) {
  const { t } = useT();
  const depotId = order.depotId;
  const live = order.status === 'CREATED' || order.status === 'CONFIRMED';

  const { data: depot } = useAsync<(Depot & { address?: string }) | null>(
    () =>
      depotId
        ? api.get<Depot & { address?: string }>(endpoints.depots.detail(depotId), true).catch(() => null)
        : Promise.resolve(null),
    [depotId],
  );
  // One depot at a time, signed in: the number is not on the public projection.
  const { data: contact } = useAsync<{ contactPhone: string | null } | null>(
    () =>
      depotId && live
        ? api.get<{ contactPhone: string | null }>(endpoints.depots.contact(depotId), true).catch(() => null)
        : Promise.resolve(null),
    [depotId, live],
  );
  // The hold is the depot's own setting, read from the same place checkout reads it.
  const { data: options } = useAsync<DeliveryOptions | null>(
    () =>
      depotId && live
        ? api.get<DeliveryOptions>(endpoints.orders.deliveryOptions(depotId), true).catch(() => null)
        : Promise.resolve(null),
    [depotId, live],
  );

  const holdHours = options?.pickupHoldHours ?? null;
  // The clock starts when the depot accepts the order: statusChangedAt is that moment once CONFIRMED.
  const holdUntil =
    order.status === 'CONFIRMED' && holdHours !== null && order.statusChangedAt
      ? new Date(new Date(order.statusChangedAt).getTime() + holdHours * 3_600_000)
      : null;
  const state = depot ? depotOpenState(depot.operatingHours, depot.holidays) : null;
  const phone = contact?.contactPhone ?? null;

  return (
    <div className={`${PANEL} flex flex-col gap-2 p-[22px] text-sm ${className}`}>
      <h2 className="text-base font-extrabold">{t('pickup.order.pickAt')}</h2>
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-bold">{depot?.name ?? fallbackName ?? t('pickup.order.badge')}</p>
        {state && (
          <Chip tone={state === 'buka' ? 'success' : state === 'istirahat' ? 'amber' : 'outline'}>
            {t(DEPOT_OPEN_LABEL[state])}
          </Chip>
        )}
      </div>
      {depot?.address && <p className="leading-relaxed text-muted">{depot.address}</p>}

      {live && (
        <p className="flex items-start gap-2 font-semibold">
          <Receipt size={16} weight="fill" className="mt-0.5 shrink-0 text-brand-600" />
          {t('pickup.order.bringNumber', { order: order.orderNumber })}
        </p>
      )}
      {live && payAtCounter && (
        <p className="text-[13px] text-muted">{t('pickup.order.payAtCounter')}</p>
      )}
      {live && holdUntil && (
        <p className="text-[13px] font-semibold">
          {t('pickup.order.holdUntil', { time: formatDateTime(holdUntil.toISOString()) })}
        </p>
      )}
      {live && !holdUntil && holdHours !== null && (
        <p className="text-[13px] text-muted">{t('pickup.order.holdAfter', { hours: holdHours })}</p>
      )}

      <div className="mt-1 flex flex-wrap gap-2">
        {depot?.lat != null && depot.lng != null && (
          <ExternalLink
            href={`https://www.google.com/maps/search/?api=1&query=${depot.lat},${depot.lng}`}
            className="inline-flex h-10 items-center gap-2 rounded-full border border-app px-4 text-[13px] font-bold hover:border-brand-400"
          >
            <MapPin size={16} weight="fill" className="text-brand-600" />
            {t('pickup.order.directions')}
          </ExternalLink>
        )}
        {phone && (
          <ExternalLink
            href={`https://wa.me/${phone.replace(/[^0-9]/g, '')}`}
            className="inline-flex h-10 items-center gap-2 rounded-full border border-app px-4 text-[13px] font-bold hover:border-brand-400"
          >
            <ChatCircleDots size={16} weight="fill" className="text-brand-600" />
            {t('pickup.order.callDepot')}
          </ExternalLink>
        )}
      </div>
    </div>
  );
}
