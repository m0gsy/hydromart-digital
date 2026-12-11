'use client';

import {
  Check,
  HandDeposit,
  House,
  Package,
  Phone,
  Receipt,
  Storefront,
  Truck,
  type Icon,
} from '@phosphor-icons/react';

import { ExternalLink } from '@/components/external-link';
import { Badge } from '@/components/ui';
import { formatDateTime } from '@/lib/format';
import { useT } from '@/lib/locale-context';
import { ORDER_FLOW, orderStatusKey, tone } from '@/lib/order-status';
import type { OrderStatus, OrderStatusEvent } from '@/lib/types';

const TONE_TO_BADGE = {
  active: 'brand',
  done: 'success',
  cancelled: 'danger',
} as const;

/**
 * Compact status badge — consumed by the orders LIST (keep name + props stable). `isPickup` is the
 * only addition: an "ambil sendiri" order has its own words (a courier is never coming for it).
 */
export function StatusBadge({ status, isPickup }: { status: OrderStatus; isPickup?: boolean }) {
  const { t } = useT();
  return <Badge tone={TONE_TO_BADGE[tone(status)]}>{t(orderStatusKey({ status, isPickup }))}</Badge>;
}

/* ---------- Node progress tracker ---------- */

// Five display milestones mapped onto ORDER_FLOW indices. Statuses between two
// nodes (CONFIRMED, DRIVER_ASSIGNED) fold into the node just before them.
const MILESTONES: { labelKey: string; status: OrderStatus; icon: Icon }[] = [
  { labelKey: 'order.progress.placed', status: 'CREATED', icon: Receipt },
  { labelKey: 'order.progress.prepared', status: 'PREPARING', icon: Package },
  { labelKey: 'order.progress.pickedUp', status: 'PICKED_UP', icon: HandDeposit },
  { labelKey: 'order.progress.onWay', status: 'ON_DELIVERY', icon: Truck },
  { labelKey: 'order.progress.arrived', status: 'DELIVERED', icon: House },
];

/** Stepped node tracker through the fulfilment flow, with a status band. */
// Arrival clock time (id-ID) for the customer-facing ETA on the courier card.
const ETA_TIME = new Intl.DateTimeFormat('id-ID', { hour: '2-digit', minute: '2-digit' });

/** The row of nodes: done ones tick, the current one is dark, the rest are outlined. */
function Tracker({
  milestones,
  activePos,
  completed,
}: {
  milestones: { labelKey: string; status: OrderStatus; icon: Icon }[];
  activePos: number;
  completed: boolean;
}) {
  const { t } = useT();
  return (
    <div className="flex items-start">
      {milestones.map((m, i) => {
        const isDone = completed || i < activePos;
        const isCurrent = !completed && i === activePos;
        // Connector above node i is teal once the previous node is done.
        const prevDone = completed || i - 1 < activePos;
        const Ico = isDone ? Check : m.icon;
        return (
          <div key={m.status} className="relative flex flex-1 flex-col items-center gap-2">
            {i > 0 && (
              <span
                className={`absolute left-[-50%] right-1/2 top-[19px] h-[2px] ${
                  prevDone ? 'bg-brand-600' : 'bg-[color:var(--border)]'
                }`}
              />
            )}
            <span
              className={`relative flex h-11 w-11 items-center justify-center rounded-full ${
                isDone
                  ? 'bg-brand-600 text-on-brand'
                  : isCurrent
                    ? 'bg-[color:var(--text)] text-[color:var(--surface)]'
                    : 'surface border-[1.5px] border-[color:var(--border)] text-muted'
              }`}
            >
              <Ico size={18} weight={isDone || isCurrent ? 'fill' : 'regular'} />
            </span>
            <span
              className={`px-0.5 text-center text-[11px] leading-tight sm:text-[12.5px] ${
                isDone || isCurrent ? 'font-bold' : 'text-muted'
              }`}
            >
              {t(m.labelKey)}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** "Ambil sendiri": placed, ready at the depot, picked up. No courier, no road in between. */
const PICKUP_MILESTONES: { labelKey: string; status: OrderStatus; icon: Icon }[] = [
  { labelKey: 'pickup.order.progress.placed', status: 'CREATED', icon: Receipt },
  { labelKey: 'pickup.order.progress.ready', status: 'CONFIRMED', icon: Storefront },
  { labelKey: 'pickup.order.progress.done', status: 'COMPLETED', icon: HandDeposit },
];

export function PickupProgress({ status }: { status: OrderStatus }) {
  const { t } = useT();
  // Cancelled and voided keep the one red band every order uses, whatever its kind.
  if (status === 'CANCELLED' || status === 'VOIDED') {
    return (
      <div className="flex items-center gap-2.5 rounded-2xl bg-[color:var(--danger-bg)] px-[18px] py-[14px]">
        <span className="h-2.5 w-2.5 rounded-full bg-[color:var(--danger)]" />
        <span className="text-sm font-bold text-[color:var(--danger)]">
          {t(`order.banner.${status}`)}
        </span>
      </div>
    );
  }
  const completed = status === 'COMPLETED';
  const activePos = Math.max(
    0,
    PICKUP_MILESTONES.findIndex((m) => m.status === status),
  );
  return (
    <div>
      <Tracker milestones={PICKUP_MILESTONES} activePos={activePos} completed={completed} />
      <div className="mt-[22px] flex items-center gap-3 rounded-2xl bg-[#f2fafb] px-[18px] py-[14px] dark:bg-brand-50">
        <Storefront size={20} weight="fill" className="shrink-0 text-brand-600" />
        <span className="text-sm font-bold">{t(`pickup.order.banner.${status}`)}</span>
      </div>
    </div>
  );
}

export function OrderProgress({
  status,
  driverName,
  driverPhone,
  eta,
}: {
  status: OrderStatus;
  driverName?: string | null;
  driverPhone?: string | null;
  /** Customer-facing ETA ISO string (order.estimatedArrivalAt); shown while ON_DELIVERY. */
  eta?: string | null;
}) {
  const { t } = useT();
  /*
   * B7. VOIDED used to fall straight through to the tracker below, and the tracker drew it
   * as a LIVE order sitting at step one: `ORDER_FLOW.indexOf('VOIDED')` is −1, so
   * `activePos` fell back to 0 and the customer saw "Dipesan" lit with four steps still to
   * come — for a counter sale the cashier had already reversed and refunded in person.
   *
   * Both terminal-off-track states now take the same door. Their copy differs because the
   * news does: one is a cancelled order, the other a reversed counter sale.
   */
  if (status === 'CANCELLED' || status === 'VOIDED') {
    return (
      <div className="flex items-center gap-2.5 rounded-2xl bg-[color:var(--danger-bg)] px-[18px] py-[14px]">
        <span className="h-2.5 w-2.5 rounded-full bg-[color:var(--danger)]" />
        <span className="text-sm font-bold text-[color:var(--danger)]">
          {t(`order.banner.${status}`)}
        </span>
      </div>
    );
  }

  const currentIdx = ORDER_FLOW.indexOf(status);
  const completed = status === 'COMPLETED';
  // Active node = last milestone whose status index we have reached.
  const activePos = MILESTONES.reduce(
    (acc, m, i) => (ORDER_FLOW.indexOf(m.status) <= currentIdx ? i : acc),
    0,
  );

  return (
    <div>
      <Tracker milestones={MILESTONES} activePos={activePos} completed={completed} />

      {/* Courier / status band. driverName + driverPhone ride on the order payload once a
          courier is assigned (order-service snapshots them from dispatch) — surface a courier
          card with a tel: link so the customer can call the STAFF_DEPOT. Never the recipient's own
          number (that is the customer themselves). */}
      {driverName ? (
        <div className="mt-[22px] flex items-center gap-3 rounded-2xl bg-[#f2fafb] px-[18px] py-[14px] dark:bg-brand-50">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-600 text-on-brand">
            <Truck size={18} weight="fill" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-bold">{driverName}</p>
            <p className="text-[12.5px] text-muted">{t(`order.banner.${status}`)}</p>
            {/*
              CA-3-60. `.text-deep-teal` is a CONSTANT #0b4d57 across themes, and it is right
              where it was designed for: dark text on an always-light surface (the frosted
              hero pills, the white promo button). This banner is not one of those — it sits
              on a surface that goes dark, and the ETA a customer is waiting for was 1.47:1
              against it. `text-brand-800` is pixel-identical in light and brightens under
              dark, the pair cart/page.tsx and account/page.tsx already use.
            */}
            {eta && status === 'ON_DELIVERY' && (
              <p className="text-[12px] font-bold text-brand-800">
                {t('order.detail.eta')} · ± {ETA_TIME.format(new Date(eta))}
              </p>
            )}
          </div>
          {driverPhone && (
            <ExternalLink
              href={`tel:${driverPhone}`}
              aria-label={t('order.detail.callDriver')}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-600 text-on-brand transition-opacity hover:opacity-90"
            >
              <Phone size={17} weight="fill" />
            </ExternalLink>
          )}
        </div>
      ) : (
        <div className="mt-[22px] flex items-center gap-3 rounded-2xl bg-[#f2fafb] px-[18px] py-[14px] dark:bg-brand-50">
          <Truck size={20} weight="fill" className="shrink-0 text-brand-600" />
          <span className="text-sm font-bold">{t(`order.banner.${status}`)}</span>
        </div>
      )}
    </div>
  );
}

/* ---------- Status history ---------- */

/** Vertical, append-only status history in the 2e dot-and-line style. */
export function OrderTimeline({
  history,
  isPickup,
}: {
  history: OrderStatusEvent[];
  isPickup?: boolean;
}) {
  const { t } = useT();
  const events = [...history].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );
  return (
    <ol className="flex flex-col">
      {events.map((event, i) => (
        <li key={`${event.status}-${event.createdAt}`} className="flex gap-3">
          <div className="flex flex-col items-center">
            {i === 0 ? (
              <span className="mt-1 h-3 w-3 shrink-0 rounded-full bg-brand-600 ring-4 ring-brand-50" />
            ) : (
              <span className="mt-1.5 h-[9px] w-[9px] shrink-0 rounded-full bg-[#d8d4c8] dark:bg-[color:var(--border)]" />
            )}
            {i < events.length - 1 && (
              <span
                className="w-[1.5px] flex-1 bg-[#efece4] dark:bg-[color:var(--border-soft)]"
                style={{ minHeight: 18 }}
              />
            )}
          </div>
          <div className="pb-4">
            <p className={`text-[13.5px] ${i === 0 ? 'font-bold' : 'font-semibold'}`}>
              {t(orderStatusKey({ status: event.status, isPickup }))}
            </p>
            <p className="mt-0.5 text-[12px] text-muted">{formatDateTime(event.createdAt)}</p>
            {/* CA-3-60: same as the ETA above — this note sits on `--surface`, which goes dark. */}
            {event.note && (
              <p className="mt-0.5 text-[12px] font-semibold text-brand-800">{event.note}</p>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}
