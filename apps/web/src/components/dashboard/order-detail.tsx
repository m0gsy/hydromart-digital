'use client';

import { useEffect, useState } from 'react';
import { useT } from '@/lib/locale-context';

import { useConfirm } from '@/components/confirm';
import { PickupHandover } from '@/components/dashboard/pickup-handover';
import { EntityLink } from '@/components/entity-link';
import { ExternalLink } from '@/components/external-link';
import { RemoteImage } from '@/components/remote-image';
import { Sheet } from '@/components/overlay';
import { Badge, Button, Field, Input, LoadError, Money } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { paymentMethodLabel, paymentStatusLabel } from '@/lib/code-labels';
import { endpoints } from '@/lib/endpoints';
import { entityHref } from '@/lib/entity-href';
import { formatAddress, formatDateTime, formatIDR, mediaUrl, parseIdr } from '@/lib/format';
import { isPickupOrder, nextStatus, staffCanAdvance, statusLabel, tone } from '@/lib/order-status';
import { printReceipt } from '@/lib/receipt';
import { thermalErrorKey } from '@/lib/receipt-thermal';
import { useDepot } from '@/lib/depot-context';
import { useDepotContact } from '@/lib/use-depot-contact';
import { useToast } from '@/components/toast';
import { useAuth } from '@/lib/auth-context';
import { canReadRoster } from '@/lib/drivers-scope';
import { can, canConfirmPayment, canRefund as mayRefund, ownerCan } from '@/lib/roles';
import { courierAvailability, dispatchWindowStart, type CourierShift } from '@/lib/roster';
import { useAsync } from '@/lib/use-async';
import { canOpenRoute } from '@/lib/route-access';
import { isServedHere } from '@/lib/deep-link';
import type { CashierShift, Customer, Delivery, Order, Page, Payment } from '@/lib/types';
import { soldBeforeShift } from '@/lib/till-shift';
import { assignBody } from '@/lib/dispatch';

const TONE_BADGE = { active: 'brand', done: 'success', cancelled: 'danger' } as const;

/** Below the 10 minutes payment-service promises for a receipt link. */
const PROOF_LINK_REFRESH_MS = 9 * 60_000;

/** Payment status + staff "confirm received" for cash/transfer/QRIS (settlement). */
export function PaymentSettle({ order }: { order: Order }) {
  const { t } = useT();
  const { customer } = useAuth();
  const { askReason, confirm: askConfirm } = useConfirm();
  const canConfirm = canConfirmPayment(customer?.role);
  // CA-2-24 — the same capability payment-service checks on POST :id/refund, so the button
  // is offered to exactly the roles the server will serve and to nobody else.
  const canRefund = mayRefund(customer?.role);
  const {
    data,
    error: readError,
    reload,
  } = useAsync<Page<Payment>>(
    () => api.get(endpoints.payments.forOrderStaff(order.id), true),
    [order.id],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cash, setCash] = useState('');
  const payment = data?.items[0];
  const isCash = payment?.method === 'CASH';
  // A service-relative proof path only resolves against the gateway; rendering it raw is
  // the same bug that broke the QRIS image on the customer's own payment screen.
  const proofSrc = mediaUrl(payment?.proofUrl);

  // F-001: a receipt link lives 10 to 15 minutes. A screen left open longer asks for a new one
  // before that, so the photo still opens when the operator gets to it.
  useEffect(() => {
    if (!proofSrc) return;
    const timer = setInterval(reload, PROOF_LINK_REFRESH_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `reload` is new on every render
  }, [proofSrc]);

  async function confirm() {
    if (!payment) return;
    // A4-03: marks money received — asked first, like "Tandai gagal" beside it.
    const ok = await askConfirm({
      title: t('hrFix.orderDetail.paidTitle'),
      message: t('hrFix.orderDetail.paidMessage', { order: order.orderNumber }),
      confirmLabel: t('hrFix.orderDetail.paidConfirm'),
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    // Cash settled here (a counter sale whose payment leg failed, or a COD handed over)
    // carries the note the buyer got change from. Confirming without it left cashReceived
    // null on the row, so the printed change was recorded nowhere.
    const received = parseIdr(cash);
    try {
      await api.post(
        endpoints.payments.confirm(payment.id),
        isCash && received > 0 ? { cashReceived: received } : undefined,
        true,
      );
      setCash('');
      reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('hrFix.orderDetail.payFailed'));
    } finally {
      setBusy(false);
    }
  }

  /*
   * CA-2-45 — say a pending payment did NOT arrive.
   *
   * `POST :id/fail` and the `paymentSettle` capability behind it have existed since
   * settlement shipped, and no screen ever called it. The only thing staff could say about
   * a PENDING payment was that it had landed. A transfer that never came, a QRIS scan that
   * was abandoned, a customer who changed their mind at the door — all of them sat PENDING
   * for ever, holding the order's stock and appearing in the settlement queue as work
   * still to do.
   *
   * FAILED is not the end of the road: `needsPayment` treats it as "no active payment", so
   * the customer can pay again. That is why this asks for a plain confirmation rather than
   * a reason — it is reversible by paying, unlike the refund below it.
   */
  async function markFailed() {
    if (!payment) return;
    const ok = await askConfirm({
      title: t('hrFix.orderDetail.failTitle'),
      message: t('hrFix.orderDetail.failMessage', { order: order.orderNumber }),
      confirmLabel: t('hrFix.orderDetail.failConfirm'),
      tone: 'danger',
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(endpoints.payments.fail(payment.id), undefined, true);
      reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('hrFix.orderDetail.payFailed'));
    } finally {
      setBusy(false);
    }
  }

  /*
   * CA-2-24 — start a refund on a payment that already settled.
   *
   * `refundIssue` (FINANCE + MANAGER) has been on the RBAC matrix and on the route since
   * the refund queue shipped, and no screen in the console ever called it: the only refunds
   * that could be started were the ones a customer's own cancellation started for them. A
   * wrong charge, a short delivery or a duplicate QRIS scan had no path at all — the row on
   * the reconciliation screen named the problem and nothing on it could act.
   *
   * `askReason`, not `confirm`: the reason is what the customer and the audit trail read
   * back, and a refund is not undoable, which is the rule step 06 wrote for this whole
   * console. Above the HQ threshold the server parks it for finance instead of moving
   * money, and the row simply comes back as it was.
   */
  async function refund() {
    if (!payment) return;
    const reason = await askReason({
      title: t('hrFix.orderDetail.refundTitle'),
      message: t(
        // Nothing of the owner's own waits for head office (owner, 2026-12-29).
        ownerCan('ownerMoney', customer?.role)
          ? 'hrFix.orderDetail.refundMessageOwner'
          : 'hrFix.orderDetail.refundMessage',
        {
          order: order.orderNumber,
          // A request already waiting is settled for the sum it asks, which may be a part.
          amount: formatIDR(
            (payment.refundApproval === 'PENDING' && payment.refundedAmount) || payment.amount,
          ),
        },
      ),
      label: t('hrFix.orderDetail.refundReason'),
      placeholder: t('hrFix.orderDetail.refundReasonHint'),
      confirmLabel: t('hrFix.orderDetail.refundConfirm'),
      tone: 'danger',
    });
    if (reason === null) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(endpoints.payments.refund(payment.id), { reason }, true);
      reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('hrFix.orderDetail.refundFailed'));
    } finally {
      setBusy(false);
    }
  }

  // An unread payment removes the whole settle panel — the same shape as an order that
  // genuinely has no payment row, except here the cash is real and nobody can confirm it.
  if (!payment) return readError ? <LoadError onRetry={reload} /> : null;
  const pending = payment.status === 'PENDING';
  return (
    <div className="flex flex-col gap-2 rounded-2xl border border-app p-3 text-sm">
      <div className="flex items-center justify-between gap-3">
        <span className="font-medium">
          {t('hrFix.orderDetail.paymentMethod', { method: paymentMethodLabel(t, payment.method) })}
        </span>
        <Badge tone={payment.status === 'PAID' ? 'success' : pending ? 'warning' : 'neutral'}>
          {paymentStatusLabel(t, payment.status)}
        </Badge>
      </div>
      {error && (
        <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
          {error}
        </p>
      )}
      {canConfirm && pending && isCash && (
        <Field
          label={t('hrFix.orderDetail.cashReceived')}
          htmlFor={`settle-cash-${payment.id}`}
          hint={t('hrFix.orderDetail.cashHint')}
        >
          <Input
            id={`settle-cash-${payment.id}`}
            value={cash}
            onChange={(e) => setCash(e.target.value)}
            inputMode="numeric"
            placeholder="50000"
          />
        </Field>
      )}
      {/*
        K2.1b: the receipt the payer uploaded, beside the button that used to be pressed
        blind. `offlineInstruction` has always told a TRANSFER customer to keep their
        receipt and a QRIS customer to show it to staff — and there was nowhere to put it,
        so the proof was a WhatsApp message to whoever's number they had. "Belum diunggah"
        is said out loud rather than guessed: the operator can see there is nothing to
        check before deciding to confirm anyway.
      */}
      {!isCash && (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-bold uppercase tracking-wide text-muted">
            {t('hrFix.orderDetail.proofLabel')}
          </span>
          {proofSrc ? (
            <ExternalLink href={proofSrc} className="self-start">
              <RemoteImage
                src={proofSrc}
                alt={t('hrFix.orderDetail.proofLabel')}
                width={160}
                height={160}
                className="max-h-40 w-auto rounded-xl border border-app object-contain"
              />
            </ExternalLink>
          ) : (
            <span className="text-sm text-muted">{t('hrFix.orderDetail.proofMissing')}</span>
          )}
        </div>
      )}
      {canConfirm && pending && (
        <div className="flex flex-wrap gap-2.5">
          <Button onClick={confirm} loading={busy}>
            Konfirmasi lunas
          </Button>
          <Button variant="secondary" onClick={markFailed} loading={busy}>
            {t('hrFix.orderDetail.failAction')}
          </Button>
        </div>
      )}
      {canRefund && payment.status === 'PAID' && (
        <Button variant="secondary" onClick={refund} loading={busy}>
          {t('hrFix.orderDetail.refundAction')}
        </Button>
      )}
    </div>
  );
}

/**
 * Assign a courier to a PREPARING order (9b). POST /deliveries advances the order
 * to DRIVER_ASSIGNED. Picks the courier from the active-driver roster
 * (GET /auth/drivers, dispatch-accessible).
 */
function AssignCourier({ order, onDone }: { order: Order; onDone: () => void }) {
  const { t } = useT();
  // The ORDER's depot, not the viewer's: a manager of several depots names one, and the courier
  // has to be one of that depot's own anyway.
  const rosterUrl = order.depotId
    ? endpoints.auth.driversAt(order.depotId)
    : endpoints.auth.drivers;
  const drivers = useAsync<Customer[]>(() => api.get(rosterUrl, true), [rosterUrl]);
  // Who may actually be handed a delivery right now. delivery-service refuses an
  // assignment to a courier with no open shift, so offering them here only produced a
  // rejection after the click — the dropdown says so up front instead.
  const { data: shifts } = useAsync<CourierShift[] | null>(() => {
    return (
      api
        .get<CourierShift[]>(
          endpoints.deliveries.shiftsOnDuty(dispatchWindowStart()),
          true,
        )
        /*
         * C-1: `null`, NOT `[]`. Fail-soft means the list stays selectable and the service
         * keeps the final say — but an empty array is a real answer meaning "nobody is on
         * shift", and the guard below reads `shifts != null`. Catching to `[]` therefore
         * disabled every courier and labelled them all "belum buka shift", so one transient
         * 5xx from delivery-service blocked dispatch entirely — the exact opposite of what
         * this catch is for.
         */
        .catch(() => null)
    );
  }, [order.depotId]);
  const [driverId, setDriverId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (driverId === '') {
      setError(t('hrFix.orderDetail.pickCourierFirst'));
      return;
    }
    const driver = drivers.data?.find((d) => d.id === driverId);
    setBusy(true);
    setError(null);
    try {
      await api.post(
        endpoints.deliveries.assign,
        assignBody(order, driverId, driver),
        true,
      );
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('hrFix.orderDetail.assignFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2 border-t border-app pt-3">
      <p className="text-sm font-semibold">{t('hrFix.orderDetail.assignCourier')}</p>
      {drivers.loading ? (
        <p className="text-sm text-muted">{t('hrFix.orderDetail.loadingCouriers')}</p>
      ) : drivers.error ? (
        <p className="text-sm font-medium text-[color:var(--danger)]">{drivers.error}</p>
      ) : !drivers.data || drivers.data.length === 0 ? (
        <p className="text-sm text-muted">{t('hrFix.orderDetail.noCouriers')}</p>
      ) : (
        <Field label={t('hrFix.orderDetail.courier')} htmlFor="d-id">
          <select
            id="d-id"
            value={driverId}
            onChange={(e) => setDriverId(e.target.value)}
            className="w-full rounded-xl border border-app bg-transparent px-3 py-2.5 text-sm font-medium"
          >
            <option value="">{t('hrFix.orderDetail.pickCourier')}</option>
            {drivers.data.map((d) => {
              // Flow 5b: the same rule as the queue's picker — the server's answer (shift + cap).
              const { state, active } = courierAvailability(shifts ?? null, d.id);
              return (
                <option key={d.id} value={d.id} disabled={state !== 'ok'}>
                  {d.fullName || d.phone}
                  {state === 'offshift'
                    ? ` ${t('hrFix.orderDetail.noShift')}`
                    : state === 'busy'
                      ? ` ${t('hrFix.orderDetail.courierFull', { n: active })}`
                      : ''}
                </option>
              );
            })}
          </select>
        </Field>
      )}
      {error && (
        <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
          {error}
        </p>
      )}
      <div className="flex justify-end">
        <Button
          onClick={submit}
          loading={busy}
          disabled={!drivers.data || drivers.data.length === 0}
        >
          Tugaskan &amp; kirim
        </Button>
      </div>
    </div>
  );
}

/**
 * Flow PR-2a-ii: an order knows its courier by NAME only; its one delivery knows who. Asked only
 * when the reader may read deliveries AND open where the courier link goes, so the lookup never
 * costs a 403. Null until known, or when it is not.
 */
export function useOrderCourierId(
  orderId: string | undefined,
  target: string,
  role?: string | null,
): string | null {
  const enabled = Boolean(orderId) && can('trackingRead', role) && canOpenRoute(target, role);
  const found = useAsync<Page<Delivery> | null>(
    () => (enabled && orderId ? deliveryForOrder(orderId) : Promise.resolve(null)),
    [orderId, enabled],
  );
  return found.data?.items[0]?.driverId ?? null;
}

async function deliveryForOrder(orderId: string): Promise<Page<Delivery> | null> {
  try {
    return await api.get<Page<Delivery>>(endpoints.deliveries.forOrder(orderId), true);
  } catch {
    return null;
  }
}

/** Full order drill-down (7a/3i): items, address, status timeline, advance + assign. */
export function OrderDetail({
  order,
  onClose,
  onChanged,
}: {
  order: Order;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { t, locale } = useT();
  const { toast } = useToast();
  // The depot's name and own line for the struk header. This screen has no cashier or shift
  // to name, only the depot the order belongs to.
  const depotContact = useDepotContact(order.depotId);
  const { customer } = useAuth();
  const { askReason } = useConfirm();
  const [advancing, setAdvancing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // "Ambil sendiri": the customer collects it, so no courier, no delivery window, and the only
  // step by hand is "terima" — the handover below is what completes it.
  const pickup = isPickupOrder(order);
  const next = nextStatus(order.status);
  const canAdvance = staffCanAdvance(order.status, order.staffCanComplete, pickup) && next;
  // Picking a courier needs the roster; a role that may open the order without it has nothing
  // to pick from, and the dropdown used to fail with a 403 it could never recover from.
  const canAssign = !pickup && order.status === 'PREPARING' && canReadRoster(customer?.role);
  // The team screen reports on the console's own depot: an order from another depot (under
  // "Semua depot") would open a card that says the courier delivered nothing this month.
  const { scopedId } = useDepot();
  const courierId = useOrderCourierId(
    order.driverName && order.depotId === scopedId ? order.id : undefined,
    '/dashboard/team-performance',
    customer?.role,
  );
  // The recipient on an order is not always its account holder (a gift, an office): the name
  // stays the recipient's, and the account opens from its own link. Only for this console's
  // depot: the customer screen reads the customer's relationship with the scoped depot.
  const buyerHref =
    order.depotId === scopedId
      ? entityHref('customer', order.customerId, 'dashboard', customer?.role)
      : null;

  async function advance() {
    if (!next) return;
    setAdvancing(true);
    setError(null);
    try {
      await api.patch(endpoints.orders.status(order.id), { status: next }, true);
      onChanged();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('hrFix.orderDetail.updateFailed'));
      setAdvancing(false);
    }
  }

  function done() {
    onChanged();
    onClose();
  }

  // A wrong input, undone before a courier has it. A counter sale goes through the till's own
  // void; any other order is the ordinary staff cancel, which releases the stock and returns the
  // money.
  const beforeCourier =
    order.status === 'CREATED' || order.status === 'CONFIRMED' || order.status === 'PREPARING';
  // The till void's own rules, so the button is only offered where the server accepts it: the
  // viewer's shift at this depot is open and already was at the sale, and the sale is theirs (or
  // they hold `depotFinance`). A failed shift read offers nothing.
  const tillSale =
    beforeCourier &&
    Boolean(order.isWalkIn) &&
    can('walkInSale', customer?.role) &&
    (order.cashierId === customer?.id || can('depotFinance', customer?.role));
  const till = useAsync<CashierShift | null>(
    () =>
      tillSale && order.depotId
        ? api.get<CashierShift | null>(endpoints.cashierShifts.current(order.depotId), true)
        : Promise.resolve(null),
    [order.id, tillSale],
  );
  const canCancel = order.isWalkIn
    ? tillSale && till.data?.status === 'OPEN' && !soldBeforeShift(order.createdAt, till.data)
    : beforeCourier &&
      // Back in the queue after a courier had it: that ends in the delivery's own flow.
      !order.history.some((h) => ['DRIVER_ASSIGNED', 'PICKED_UP', 'ON_DELIVERY'].includes(h.status)) &&
      can('orderFulfilment', customer?.role);

  async function cancelOrder() {
    const reason = await askReason({
      title: t('hrFix.orderDetail.cancelOrder'),
      message: t('hrFix.orderDetail.cancelPrompt'),
      label: t('common.reason'),
      confirmLabel: t('hrFix.orderDetail.cancelOrder'),
      tone: 'danger',
    });
    if (!reason) return;
    setCancelling(true);
    setError(null);
    try {
      if (order.isWalkIn) {
        await api.post(endpoints.orders.voidWalkIn(order.id), { reason }, true);
      } else {
        // stale-write-ok: a status transition; `onlyBeforeCourier` makes the server refuse an order
        // a courier has taken since this panel read it.
        await api.patch(endpoints.orders.status(order.id), { status: 'CANCELLED', note: reason, onlyBeforeCourier: true }, true);
      }
      done();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('hrFix.orderDetail.updateFailed'));
      setCancelling(false);
    }
  }

  return (
    <Sheet open onClose={onClose} title={order.orderNumber}>
      <div className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-3">
          <div className="text-sm text-muted">{formatDateTime(order.createdAt)}</div>
          <div className="flex items-center gap-2">
            {/* A zero-fee, already-COMPLETED order is a counter sale, not a broken delivery. */}
            {order.isWalkIn && <Badge tone="neutral">{t('hrFix.orderDetail.walkIn')}</Badge>}
            {/* A counter pick-up is already a walk-in; this is the app order collected at the depot. */}
            {pickup && !order.isWalkIn && <Badge tone="neutral">{t('pickupOps.badge')}</Badge>}
            {order.waPaymentMethod && <Badge tone="neutral">{t(`wa.orderBadge.${order.waPaymentMethod}`)}</Badge>}
            <Badge tone={TONE_BADGE[tone(order.status)]}>{statusLabel(order.status)}</Badge>
          </div>
        </div>

        <div className="rounded-2xl border border-app p-3 text-sm">
          <p className="font-semibold">
            {order.recipientName}
            {buyerHref && (
              <>
                {' · '}
                <EntityLink href={buyerHref}>{t('opsFix.entityLinks.customerAccount')}</EntityLink>
              </>
            )}
          </p>
          <p className="text-muted">{order.phone}</p>
          <p className="text-muted">
            {formatAddress(order, true)}
          </p>
          {order.notes && (
            <p className="mt-1 text-muted">
              {t('hrFix.orderDetail.notes', { notes: order.notes })}
            </p>
          )}
          {/*
            B5. The customer picks a delivery window at checkout, is shown a confirmation of
            it, and it reached nobody: not this sheet, not the courier payload. The depot
            scheduling the run was blind to a choice the customer had already been promised.
          */}
          {!pickup && order.deliveryWindow && (
            <p className="mt-1 font-medium text-brand-700">
              {t('hrFix.orderDetail.window')}: {order.deliveryWindow}
            </p>
          )}
          {!pickup && order.driverName && (
            <p className="mt-1 font-medium">
              <EntityLink href={entityHref('courier', courierId, 'dashboard', customer?.role)}>
                {t('hrFix.orderDetail.courier', { name: order.driverName })}
              </EntityLink>
            </p>
          )}
          {/* Flow PR-7d: a dispute about THIS order, its form already filled. */}
          {/* This console's depot only, like the links above: a dispute is filed under the
              depot whose list shows it. */}
          {order.depotId === scopedId &&
            can('depotDisputes', customer?.role) &&
            isServedHere('/dashboard/disputes') && (
            <p className="mt-1">
              <EntityLink href={`/dashboard/disputes?order=${encodeURIComponent(order.id)}`}>
                {t('dashA.disputes.createTitle')}
              </EntityLink>
            </p>
          )}
        </div>

        <div>
          <p className="mb-1.5 text-sm font-semibold">{t('hrFix.orderDetail.items')}</p>
          <ul className="flex flex-col gap-1.5 text-sm">
            {order.items.map((it) => (
              <li key={it.id} className="flex justify-between gap-3">
                <span>
                  {it.quantity}× {it.productName}
                </span>
                <Money amount={it.lineTotal} className="tabular-nums" />
              </li>
            ))}
          </ul>
          <dl className="mt-2 border-t border-app pt-2 text-sm">
            <div className="flex justify-between">
              <dt className="text-muted">{t('hrFix.orderDetail.subtotal')}</dt>
              <dd className="tabular-nums">
                <Money amount={order.subtotal} />
              </dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-muted">{t('hrFix.orderDetail.deliveryFee')}</dt>
              <dd className="tabular-nums">
                <Money amount={order.deliveryFee} />
              </dd>
            </div>
            {order.discount > 0 && (
              <div className="flex justify-between">
                <dt className="text-muted">{t('hrFix.orderDetail.discount')}</dt>
                <dd className="tabular-nums text-[color:var(--success)]">
                  −<Money amount={order.discount} />
                </dd>
              </div>
            )}
            <div className="flex justify-between font-semibold">
              <dt>{t('hrFix.orderDetail.total')}</dt>
              <dd className="tabular-nums">
                <Money amount={order.total} />
              </dd>
            </div>
          </dl>
        </div>

        <PaymentSettle order={order} />

        {/* Keyed on the order so a different order never inherits this one's half-typed handover. */}
        {pickup && <PickupHandover key={order.id} order={order} onChanged={onChanged} onDone={done} />}

        {order.status === 'CANCELLED' && (
          // ponytail: a real per-refund status timeline (9a) needs a staff-readable
          // payment-by-order endpoint (payment reads are customer-scoped today).
          // Surface the cancellation + the refund rule honestly instead of faking it.
          <div className="rounded-2xl border border-red-200 bg-red-50 p-3 text-sm dark:border-red-900/40 dark:bg-red-950/20">
            <p className="font-semibold text-[color:var(--danger)]">
              {t('hrFix.orderDetail.cancelled')}
            </p>
            <p className="text-[color:var(--danger)]/80">
              {t('hrFix.orderDetail.onlineRefundHint')}
            </p>
          </div>
        )}

        {order.history.length > 0 && (
          <div>
            <p className="mb-1.5 text-sm font-semibold">{t('hrFix.orderDetail.statusHistory')}</p>
            <ol className="flex flex-col gap-2">
              {order.history.map((h, i) => (
                <li key={`${h.status}-${i}`} className="flex gap-2.5 text-sm">
                  <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-brand-500" />
                  <div>
                    <p className="font-medium">{statusLabel(h.status)}</p>
                    <p className="text-xs text-muted">{formatDateTime(h.createdAt)}</p>
                    {h.note && <p className="text-xs text-muted">{h.note}</p>}
                  </div>
                </li>
              ))}
            </ol>
          </div>
        )}

        {error && (
          <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
            {error}
          </p>
        )}

        <div className="flex flex-wrap gap-2">
          <Button
            variant="ghost"
            onClick={() =>
              printReceipt(
                order,
                { t, locale },
                undefined,
                undefined,
                { depotName: depotContact?.name ?? null, depotPhone: depotContact?.phone ?? null },
                (f) => toast(t(thermalErrorKey(f.code)), 'error'),
              )
            }
          >
            {t('hrFix.orderDetail.printReceipt2')}
          </Button>
          {canAdvance && (
            <Button onClick={advance} loading={advancing}>
              {t('hrFix.orderDetail.advanceTo', { status: statusLabel(next) })}
            </Button>
          )}
          {canCancel && (
            <Button variant="danger" onClick={cancelOrder} loading={cancelling}>
              {t('hrFix.orderDetail.cancelOrder')}
            </Button>
          )}
        </div>
        {canAssign && <AssignCourier order={order} onDone={done} />}
      </div>
    </Sheet>
  );
}
