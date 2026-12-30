'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowsClockwise,
  CaretRight,
  ChatCircleDots,
  CheckCircle,
  Copy,
  Money as MoneyIcon,
  Receipt,
  ShareNetwork,
  Star,
  WarningCircle,
} from '@phosphor-icons/react';

import { ExternalLink } from '@/components/external-link';
import { RemoteImage } from '@/components/remote-image';
import { OrderProgress, OrderTimeline, PickupProgress } from '@/components/order-views';
import { PickupDepotCard } from '@/components/order/pickup-depot-card';
import { RescheduleSheet } from '@/components/order/reschedule-sheet';
import { ChangeAddressSheet } from '@/components/order/change-address-sheet';
import { Sheet } from '@/components/overlay';
import { RequireAuth } from '@/components/require-auth';
import { useToast } from '@/components/toast';
import {
  Button,
  CenterState,
  ErrorState,
  LinkButton,
  Money,
  RadioCard,
  Skeleton,
  StickyActionBar,
} from '@/components/ui';
import { api, ApiError, uploadFile } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { paymentMethodLabel, paymentStatusLabel } from '@/lib/code-labels';
import { formatSchedule, isExpressWindow } from '@/lib/delivery-schedule';
import { formatAddress, formatDate, formatDateTime, formatIDR, mediaUrl } from '@/lib/format';
import { compressImage } from '@/lib/image';
import {
  hasBeenDispatched,
  isAddressChangeable,
  isCancellable,
  isDepotOnlyCancel,
  isPickupOrder,
  orderStatusKey,
  tone,
} from '@/lib/order-status';
import { needsPayment, offeredMethods } from '@/lib/payments';
import { requestPushOnce } from '@/lib/push';
import { useReorder } from '@/lib/reorder';
import { useT } from '@/lib/locale-context';
import { useAsync } from '@/lib/use-async';
import type {
  DepotPaymentPanel,
  Order,
  Page,
  Payment,
  PaymentMethod,
  PaymentStatus,
} from '@/lib/types';
import { useQueryParam } from '@/lib/use-query-param';
import { whenOrderKnown } from '@/lib/order-id';

// White card in the 2e spec: 22px radius, soft shadow, no border. `surface`
// keeps it theme-aware (white in light, elevated dark surface in dark).
const PANEL = 'surface rounded-[22px] shadow-card';

// Arrival clock time (id-ID) for the real ETA when the order carries one.
const ETA_TIME = new Intl.DateTimeFormat('id-ID', { hour: '2-digit', minute: '2-digit' });

// Status pill dot colour, keyed off the fulfilment tone.
const DOT = {
  active: 'bg-brand-600',
  done: 'bg-[color:var(--success)]',
  cancelled: 'bg-[color:var(--danger)]',
} as const;

// Payment status badge — PENDING amber per spec (#faf1de / #8a6a1f), the rest
// reuse semantic tokens.
const PAY_BADGE: Record<PaymentStatus, string> = {
  PENDING: 'bg-amber-50 text-amber-900',
  PAID: 'bg-[color:var(--success-bg)] text-[color:var(--success)]',
  FAILED: 'bg-[color:var(--danger-bg)] text-[color:var(--danger)]',
  CANCELLED: 'bg-[color:var(--surface-soft)] text-muted',
  REFUNDED: 'bg-[color:var(--surface-soft)] text-muted',
};

// Copy-to-clipboard chip for payment references (VA number, bank account). Tiny
// local helper — the only place the app needs a copy affordance so far.
function CopyButton({
  value,
  onCopy,
  label,
}: {
  value: string;
  onCopy: (text: string) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={() => onCopy(value)}
      className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-brand-50 px-3 py-1.5 text-[12px] font-bold text-brand-800 transition-colors hover:bg-brand-100"
    >
      <Copy size={13} weight="bold" />
      {label}
    </button>
  );
}

/**
 * K2.1b · somewhere to put the receipt this screen has always asked for.
 *
 * Upload and attach in one call: the customer is online — they have just paid — so the
 * upload-then-submit pair the courier PoD uses would only add a way to leave an orphan
 * object in the bucket. Compressed first, because this is a phone photo of a bank app and
 * the raw file is routinely several times the 5 MB ceiling.
 *
 * One receipt per payment: payment-service keeps the first one (a double tap or a retry must
 * not overwrite the evidence staff are checking), so once it is in, the picker gives way to a
 * line saying so and pointing a wrong photo at the depot.
 */
function ProofUpload({
  paymentId,
  proofUrl,
  onUploaded,
}: {
  paymentId: string;
  proofUrl: string | null;
  onUploaded: () => void;
}) {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const src = mediaUrl(proofUrl);

  async function pick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    // Clearing the input lets the same file be picked again after a failed attempt.
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      await uploadFile(endpoints.payments.proof(paymentId), await compressImage(file));
      onUploaded();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('order.detail.proofFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2 rounded-2xl border border-app p-4">
      <p className="text-sm font-bold">{t('order.detail.proofTitle')}</p>
      <p className="text-[12.5px] text-muted">{t('order.detail.proofBody')}</p>
      {src && (
        <RemoteImage
          src={src}
          alt={t('order.detail.proofTitle')}
          width={160}
          height={160}
          className="max-h-40 w-auto rounded-xl border border-app object-contain"
        />
      )}
      {error && (
        <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
          {error}
        </p>
      )}
      {src ? (
        <p className="text-[12.5px] font-semibold" role="status">
          {t('order.detail.proofSent')}
        </p>
      ) : (
        /* `sr-only`, not `hidden`: display:none takes the input out of the tab order, and
           the label around it is not focusable, so uploading proof of transfer needed a
           mouse. Same defect, same fix as components/csv-import.tsx. */
        <label className="flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-app px-4 py-3 text-sm font-bold text-brand-700 hover:border-brand-500 focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-brand-600">
          {busy ? t('order.detail.proofUploading') : t('order.detail.proofPick')}
          <input type="file" accept="image/*" onChange={pick} disabled={busy} className="sr-only" />
        </label>
      )}
    </div>
  );
}

function OrderDetailInner({ id }: { id: string }) {
  const { t, locale } = useT();
  const { toast } = useToast();
  const {
    data: order,
    error,
    loading,
    reload,
  } = useAsync<Order>(() => whenOrderKnown(id, (k) => api.get(endpoints.orders.get(k), true)), [id]);
  const { data: payments, reload: reloadPayments } = useAsync<Page<Payment>>(
    () => whenOrderKnown(id, (k) => api.get(endpoints.payments.forOrder(k), true)),
    [id],
  );
  // The routed depot's payment destination (bank / static QRIS), shown when a
  // transfer/QRIS payment is still pending. Authenticated and one depot at a time —
  // the bank details used to ride along on the public depot payload, which published
  // every depot's account number to anonymous callers. Fail-soft (null on error).
  const depotId = order?.depotId ?? null;
  const { data: depot } = useAsync<DepotPaymentPanel | null>(
    () => (depotId ? api.get(endpoints.depots.paymentInfo(depotId), true) : Promise.resolve(null)),
    [depotId],
  );

  /*
   * H10. The depot's own number, asked for only inside the window where it is the answer —
   * a courier is already holding the order, so the customer cannot stop it and the depot
   * still can. Outside that window this resolves to null and costs nothing.
   *
   * Fail-soft on purpose, exactly like the help screen: no number, no button. A depot that
   * never filled its phone in must not be offered as a call to nobody.
   */
  // K2.4: a second attempt puts the order back on PREPARING, so the status alone would
  // reopen the customer's cancel button on goods that already left the depot. Once
  // dispatched, this is the depot's call — which is exactly what `depotOnly` already says.

  // O5: the same filter as checkout — this screen offers the methods again when a payment
  // was never completed, and must not re-offer the two that cannot work.
  const { data: methodsAvailable } = useAsync<Record<string, boolean>>(() =>
    api.getCached(endpoints.payments.methods),
  );
  const dispatched = order ? hasBeenDispatched(order.history ?? []) : false;
  const depotOnly = order
    ? isDepotOnlyCancel(order.status) || (isCancellable(order.status) && dispatched)
    : false;
  const { data: contact } = useAsync<{ name: string; contactPhone: string | null } | null>(
    () =>
      depotId && depotOnly
        ? api
            .get<{ name: string; contactPhone: string | null }>(
              endpoints.depots.contact(depotId),
              true,
            )
            .catch(() => null)
        : Promise.resolve(null),
    [depotId, depotOnly],
  );
  const depotPhone = contact?.contactPhone ?? null;

  const [action, setAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const reorder = useReorder();
  const [payMethod, setPayMethod] = useState<PaymentMethod>('CASH');
  // Cancel-with-reason (spec 10b): open the reason sheet, then submit the chosen reason.
  const [cancelOpen, setCancelOpen] = useState(false);
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const [addressOpen, setAddressOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState<string>('');
  // One-time success banner right after checkout (spec 5b): gone on any reload
  // without the ?placed=1 flag, so it never re-shows on a revisit.
  // Read the same way as the id above: `useSearchParams()` here was the one call site
  // in the app with no <Suspense> around it, which on its own is enough to fail an
  // exported build.
  const placed = useQueryParam('placed') === '1';

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast(t('order.detail.copied'));
    } catch {
      /* clipboard unavailable (insecure context / denied) — no-op, value is still visible */
    }
  }

  // Auto-poll while the order is still in flight. Refs keep the latest reloaders
  // without churning the interval; clearInterval on unmount guards state writes.
  const reloadRef = useRef(reload);
  const reloadPaymentsRef = useRef(reloadPayments);
  reloadRef.current = reload;
  reloadPaymentsRef.current = reloadPayments;
  const status = order?.status;
  useEffect(() => {
    if (!status || tone(status) !== 'active') return;
    const t = setInterval(() => {
      reloadRef.current();
      reloadPaymentsRef.current();
    }, 15000);
    return () => clearInterval(t);
  }, [status]);

  // F3b: the first order is the moment asking for notification permission makes sense to
  // the person being asked. No-op on the web and on every visit but the one straight
  // after checkout.
  useEffect(() => {
    if (placed) void requestPushOnce();
  }, [placed]);

  async function pay() {
    if (!order) return;
    setAction('pay');
    setActionError(null);
    try {
      await api.post(
        endpoints.payments.initiate,
        { orderId: id, method: chosenMethod ?? payMethod, amount: order.total },
        true,
      );
      reloadPayments();
    } catch (e) {
      setActionError(e instanceof ApiError ? e.message : t('order.detail.payError'));
    } finally {
      setAction(null);
    }
  }

  async function cancel() {
    setAction('cancel');
    setActionError(null);
    try {
      // Backend CancelOrderDto.reason is optional; send the chosen reason when set.
      await api.post(
        endpoints.orders.cancel(id),
        cancelReason ? { reason: cancelReason } : {},
        true,
      );
      setCancelOpen(false);
      reload();
      toast(t('order.toast.cancelled'));
    } catch (e) {
      setActionError(e instanceof ApiError ? e.message : t('order.detail.cancelError'));
    } finally {
      setAction(null);
    }
  }

  async function repeat() {
    if (!order) return;
    setAction('repeat');
    setActionError(null);
    // On success the cart opens and the spinner stays until it does.
    const failed = await reorder(order);
    if (failed) {
      setActionError(failed);
      setAction(null);
    }
  }

  if (loading) return <Skeleton className="h-96 w-full" />;
  if (error || !order)
    return <ErrorState message={error ?? t('order.detail.notFound')} onRetry={reload} />;

  const payment = payments?.items[0];
  const toneKey = tone(order.status);
  // "Ambil sendiri": collected at the depot. No courier, no address, no slot, no tracking link,
  // and cash means the counter, so the delivery-shaped parts of this screen give way below.
  const pickup = isPickupOrder(order);
  // A pick-up can still be paid ahead, but never in cash through the app: cash is the counter's.
  const payMethods = offeredMethods(methodsAvailable ?? null, depot).filter(
    (m) => !pickup || m.value === 'TRANSFER' || m.value === 'QRIS',
  );
  const chosenMethod = payMethods.some((m) => m.value === payMethod) ? payMethod : payMethods[0]?.value;
  // A delivery that owes a payment nags for it; a pick-up with none yet is normally paid at the
  // counter, so the form only appears when there is a way to pay ahead, and never in the sticky bar.
  const owesPayment = needsPayment(order, payment) && payMethods.length > 0;

  return (
    <div className="mx-auto flex w-full max-w-[1216px] flex-col gap-4">
      {/* Success banner (spec 5b) — one-time, shown only when arriving from checkout. */}
      {placed && (
        <div className={`${PANEL} flex flex-wrap items-center gap-3.5 p-[22px]`} role="status">
          <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[color:var(--success-bg)]">
            <CheckCircle size={28} weight="fill" className="text-[color:var(--success)]" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-base font-extrabold">{t('order.detail.successTitle')}</p>
            <p className="mt-0.5 text-[13px] text-muted">
              {pickup ? t('pickup.order.successBody') : t('order.detail.successBody')}
            </p>
          </div>
          {/* A9. This was `hidden sm:block`, so on a phone the ETA vanished entirely — the
              one number the customer opened this screen for, missing on the device they
              opened it on. It is not hidden now: it wraps onto its own full-width line
              below `sm:` and keeps its place at the right of the banner above it. */}
          {!pickup && (
          <div className="w-full shrink-0 text-left sm:w-auto sm:text-right">
            <p className="text-[11px] font-bold text-muted">{t('order.detail.eta')}</p>
            {/* Real ETA once the courier starts the run (order.estimatedArrivalAt, set by
                delivery-service at ON_DELIVERY); falls back to the static window pre-dispatch. */}
            <p className="text-sm font-extrabold">
              {order.estimatedArrivalAt
                ? `± ${ETA_TIME.format(new Date(order.estimatedArrivalAt))}`
                : t('order.detail.etaValue')}
            </p>
          </div>
          )}
        </div>
      )}

      {/* breadcrumb — the app bar's back chevron is this, below `sm:`, and says it in one
          control instead of a row of text. */}
      <div className="hidden items-center gap-2 text-[13px] font-semibold text-muted sm:flex">
        <Link href="/orders" className="transition-colors hover:text-brand-600">
          {t('nav.orders')}
        </Link>
        <CaretRight size={11} weight="bold" />
        <span className="text-[color:var(--text)]">#{order.orderNumber}</span>
      </div>

      {/* header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-[30px] font-extrabold" style={{ letterSpacing: '-0.03em' }}>
            #{order.orderNumber}
          </h1>
          <p className="mt-1 text-sm text-muted">
            {t('order.detail.placedMeta', {
              date: formatDateTime(order.createdAt),
              n: order.items.length,
            })}{' '}
            <Money amount={order.total} className="font-bold text-[color:var(--text)]" />
          </p>
          {order.scheduledFor && (
            <p className="mt-0.5 text-sm font-semibold">
              {t('order.detail.scheduledFor')}: {formatSchedule(order.scheduledFor, locale)}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-2 rounded-full bg-brand-50 px-[18px] py-[9px] text-[13.5px] font-extrabold text-brand-800">
            <span className={`h-2 w-2 rounded-full ${DOT[toneKey]}`} />
            {t(orderStatusKey(order))}
          </span>
          {/* #34: a stranger holding this link sees status + ETA only — order-service's own
              narrow public projection, never this order's name/phone/address. */}
          {order.trackingToken && !pickup && (
            <Button
              variant="ghost"
              onClick={() => copy(`${window.location.origin}/track?token=${order.trackingToken}`)}
            >
              <ShareNetwork size={16} weight="bold" /> {t('order.detail.shareTracking')}
            </Button>
          )}
        </div>
      </div>

      {/* progress stepper */}
      <div className={`${PANEL} px-4 py-5 sm:px-[30px] sm:py-[26px]`}>
        {pickup ? (
          <PickupProgress status={order.status} />
        ) : (
          <OrderProgress
            status={order.status}
            driverName={order.driverName}
            driverPhone={order.driverPhone}
            eta={order.estimatedArrivalAt}
          />
        )}
      </div>

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        {/* LEFT */}
        <div className="flex flex-col gap-4">
          {/* items */}
          <div className={`${PANEL} flex flex-col gap-3 p-[22px]`}>
            <h2 className="text-base font-extrabold">{t('order.detail.items')}</h2>
            {order.items.map((item) => (
              <div key={item.id} className="flex items-center gap-3">
                <div
                  className="h-[52px] w-[52px] shrink-0 rounded-xl"
                  style={{ background: 'var(--surface-muted)' }}
                />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold">
                    {item.quantity}×{' '}
                    {/* Flow PR-2c: the product is one tap away, to buy it again or read it. */}
                    <Link href={`/products/detail?id=${item.productId}`} className="hover:underline">
                      {item.productName}
                    </Link>
                  </p>
                  <p className="text-[12.5px] text-muted">{item.unit}</p>
                </div>
                <Money amount={item.lineTotal} className="text-sm font-bold" />
              </div>
            ))}
            <div className="mt-1 flex flex-col gap-2 border-t border-[color:var(--border-soft)] pt-3 text-[13.5px]">
              <div className="flex justify-between">
                <span className="text-muted">{t('order.detail.subtotal')}</span>
                <Money amount={order.subtotal} className="font-bold" />
              </div>
              {!pickup && (
                <div className="flex justify-between">
                  <span className="text-muted">{t('order.detail.delivery')}</span>
                  <Money amount={order.deliveryFee} className="font-bold" />
                </div>
              )}
              {order.discount > 0 && (
                <div className="flex justify-between">
                  <span className="text-muted">{t('order.detail.discount')}</span>
                  <span className="font-bold text-[color:var(--success)]">
                    −<Money amount={order.discount} />
                  </span>
                </div>
              )}
              <div className="mt-1 flex justify-between border-t border-[color:var(--border-soft)] pt-3 text-[15.5px] font-extrabold">
                <span>{t('order.detail.total')}</span>
                <Money amount={order.total} />
              </div>
              {(order.taxAmount ?? 0) > 0 && (
                <div className="flex justify-between text-xs text-muted">
                  <span>{t('order.detail.taxIncluded', { pct: order.taxPercent ?? 0 })}</span>
                  <Money amount={order.taxAmount ?? 0} />
                </div>
              )}
            </div>
          </div>

          {/* payment + delivery */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {payment && (
              <div className={`${PANEL} flex items-start gap-3 p-[22px]`}>
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand-50">
                  <MoneyIcon size={18} weight="fill" className="text-brand-600" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold">
                    {t('order.detail.payment')} · {paymentMethodLabel(t, payment.method)}
                  </p>
                  {payment.instruction && (
                    <p className="mt-0.5 text-[12.5px] text-muted">{payment.instruction}</p>
                  )}
                  <span
                    className={`mt-2 inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-bold ${PAY_BADGE[payment.status]}`}
                  >
                    {paymentStatusLabel(t, payment.status)}
                  </span>
                  {/* The refund, in the customer's terms: where it is, and the 1-3 working-day
                      promise the FAQ makes. Read from the same payment row — nothing new is
                      stored for it. */}
                  {payment.status === 'REFUNDED' ? (
                    <p className="mt-2 text-[12.5px] text-muted">
                      {t('order.detail.refundDone', {
                        amount: formatIDR(payment.refundedAmount ?? payment.amount),
                      })}
                    </p>
                  ) : payment.refundApproval === 'PENDING' ? (
                    <p className="mt-2 text-[12.5px] text-muted">
                      {t('order.detail.refundPending')}
                      {payment.refundDueAt &&
                        ` ${t('order.detail.refundDue', { date: formatDate(payment.refundDueAt) })}`}
                    </p>
                  ) : payment.refundApproval === 'REJECTED' ? (
                    <p className="mt-2 text-[12.5px] text-muted">{t('order.detail.refundRejected')}</p>
                  ) : null}
                </div>
              </div>
            )}

            {/* delivery-to — or, for a pick-up, where to collect it */}
            {pickup ? (
              <PickupDepotCard
                order={order}
                fallbackName={depot?.name}
                payAtCounter={!payment}
                className={payment ? '' : 'sm:col-span-2'}
              />
            ) : (
            <div
              className={`${PANEL} flex flex-col gap-1.5 p-[22px] text-sm ${payment ? '' : 'sm:col-span-2'}`}
            >
              <h2 className="text-base font-extrabold">{t('order.detail.deliveryAddress')}</h2>
              <p className="text-sm font-bold">
                {order.recipientName} · {order.phone}
              </p>
              <p className="leading-relaxed text-muted">
                {formatAddress(order, true)}
              </p>
              {order.notes && (
                <p className="text-[12.5px] text-muted">
                  {t('order.detail.notes')}:{' '}
                  <span className="font-bold text-[color:var(--text)]">{order.notes}</span>
                </p>
              )}
              {/* 2026-11-20: before the depot starts preparing, the address can still move. */}
              {isAddressChangeable(order.status) && (
                <button
                  type="button"
                  onClick={() => setAddressOpen(true)}
                  className="mt-1 self-start text-[13px] font-bold text-brand-700 hover:text-brand-800"
                >
                  {t('order.detail.changeAddress')}
                </button>
              )}
            </div>
            )}
          </div>

          {/* Direct-to-depot payment instructions: bank transfer / static QRIS, shown
              while the payment is pending. Money goes to the depot; staff confirm manually. */}
          {payment &&
            payment.status === 'PENDING' &&
            (payment.method === 'TRANSFER' || payment.method === 'QRIS') &&
            depot && (
              <div className={`${PANEL} flex flex-col gap-3 p-[22px]`}>
                <h2 className="text-base font-extrabold">
                  {payment.method === 'QRIS'
                    ? t('order.detail.qrisTitle')
                    : t('order.detail.transferTitle')}
                </h2>
                {payment.method === 'TRANSFER' &&
                  (depot.paymentBankAccountNumber ? (
                    <div className="flex flex-col gap-1 rounded-2xl border border-app p-4 text-sm">
                      <p className="text-muted">
                        {depot.paymentBankName ?? t('order.detail.bankFallback')}
                      </p>
                      <div className="flex items-center gap-2">
                        <p className="font-mono text-lg font-bold tracking-wide">
                          {depot.paymentBankAccountNumber}
                        </p>
                        <CopyButton
                          value={depot.paymentBankAccountNumber}
                          onCopy={copy}
                          label={t('order.detail.copy')}
                        />
                      </div>
                      {depot.paymentBankAccountHolder && (
                        <p className="text-muted">
                          {t('order.detail.accountHolder', {
                            name: depot.paymentBankAccountHolder,
                          })}
                        </p>
                      )}
                      <p className="mt-1 font-bold">
                        {t('order.detail.nominal')}: <Money amount={order.total} />
                      </p>
                    </div>
                  ) : (
                    <p className="text-sm text-muted">{t('hrFix.orderDetailPay.noBankAccount')}</p>
                  ))}
                {payment.method === 'QRIS' &&
                  (depot.paymentQrisImageUrl ? (
                    <div className="flex flex-col items-center gap-2 rounded-2xl border border-app p-4">
                      <RemoteImage
                        src={mediaUrl(depot.paymentQrisImageUrl)}
                        alt={t('order.detail.qrisAlt', { depot: depot.name })}
                        width={224}
                        height={224}
                        className="h-56 w-56 rounded-xl object-contain"
                      />
                      <p className="text-sm font-bold">
                        Nominal: <Money amount={order.total} />
                      </p>
                    </div>
                  ) : (
                    <p className="text-sm text-muted">{t('hrFix.orderDetailPay.noQris')}</p>
                  ))}
                <p className="text-[12.5px] text-muted">
                  {t('order.detail.payDirect', { depot: depot.name })}{' '}
                  {t('order.detail.transferAck')}
                </p>
                {/*
                  K2.1b: somewhere to put the receipt this screen has always asked for.
                  Until now "simpan bukti transfer" and "tunjukkan bukti ke staf" meant a
                  WhatsApp message to whichever number the customer happened to have, and
                  the depot's only affordance was a Konfirmasi button pressed blind.
                */}
                <ProofUpload
                  paymentId={payment.id}
                  proofUrl={payment.proofUrl}
                  onUploaded={reloadPayments}
                />
              </div>
            )}

          {/* Gateway payment instructions: VA number / e-wallet reference (spec 5e).
              payment.reference + instruction come from the gateway charge; no depot needed.
              ponytail: e-wallet is provider-generic (no GoPay/OVO/DANA sub-screen) — the
              gateway returns one reference/instruction, so a provider chooser would be a no-op. */}
          {payment &&
            payment.status === 'PENDING' &&
            (payment.method === 'VA' || payment.method === 'EWALLET') &&
            payment.reference && (
              <div className={`${PANEL} flex flex-col gap-3 p-[22px]`}>
                <h2 className="text-base font-extrabold">
                  {payment.method === 'VA'
                    ? t('order.detail.vaTitle')
                    : t('order.detail.ewalletTitle')}
                </h2>
                <div className="flex flex-col gap-1 rounded-2xl border border-app p-4 text-sm">
                  <div className="flex items-center gap-2">
                    <p className="font-mono text-lg font-bold tracking-wide">{payment.reference}</p>
                    <CopyButton
                      value={payment.reference}
                      onCopy={copy}
                      label={t('order.detail.copy')}
                    />
                  </div>
                  <p className="mt-1 font-bold">
                    {t('order.detail.nominal')}: <Money amount={order.total} />
                  </p>
                </div>
                {payment.instruction && (
                  <p className="text-[12.5px] text-muted">{payment.instruction}</p>
                )}
              </div>
            )}

          {/* pay form — kept so a still-unpaid order can be settled (spec omits it,
              but dropping it would regress the payment flow). */}
          {owesPayment && (
            <div className={`${PANEL} flex flex-col gap-3 p-[22px]`}>
              <div>
                <h2 className="text-base font-extrabold">
                  {payment
                    ? t('order.detail.payRetry')
                    : pickup
                      ? t('pickup.order.payAheadTitle')
                      : t('order.detail.payTitle')}
                </h2>
                <p className="text-sm text-muted">
                  {pickup && !payment ? (
                    t('pickup.checkout.payAheadHint')
                  ) : (
                    <>
                      {t('order.detail.choosePayment')}{' '}
                      <Money amount={order.total} className="font-bold text-[color:var(--text)]" />.
                    </>
                  )}
                </p>
              </div>
              <div className="flex flex-col gap-2">
                {payMethods.map((m) => (
                  <RadioCard
                    key={m.value}
                    selected={chosenMethod === m.value}
                    onSelect={() => setPayMethod(m.value)}
                    className="gap-3 p-3.5"
                  >
                    <span
                      className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2 ${
                        chosenMethod === m.value ? 'border-brand-600' : 'border-app'
                      }`}
                    >
                      {chosenMethod === m.value && (
                        <span className="h-2 w-2 rounded-full bg-brand-600" />
                      )}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-sm font-bold">{t(m.label)}</span>
                      <span className="block text-[12.5px] text-muted">{t(m.hint)}</span>
                    </span>
                  </RadioCard>
                ))}
              </div>
              <Button
                onClick={pay}
                loading={action === 'pay'}
                // The sticky bar carries "bayar" below `lg:` for a delivery; a pick-up's bar says
                // "pesan lagi" (paying ahead is optional), so its button must be on screen everywhere.
                className={pickup ? 'rounded-full' : 'hidden rounded-full lg:inline-flex'}
              >
                {t('order.detail.payNow')}
              </Button>
            </div>
          )}

          {actionError && (
            <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
              {actionError}
            </p>
          )}

          {/* actions — the primary one is in the sticky bar below `lg:`, so this copy of it
              only exists where the bar does not. */}
          <div className="flex flex-wrap gap-3">
            <Button
              onClick={repeat}
              loading={action === 'repeat'}
              className="hidden rounded-full lg:inline-flex"
            >
              <ArrowsClockwise size={17} weight="fill" />
              {t('order.detail.reorder')}
            </Button>
            {(order.status === 'DELIVERED' || order.status === 'COMPLETED') && !order.reviewed && (
              <LinkButton
                href={`/orders/detail/review?id=${order.id}`}
                variant="secondary"
                className="rounded-full"
              >
                <Star size={17} weight="fill" />
                {t('review.rateCta')}
              </LinkButton>
            )}
            {!pickup && isCancellable(order.status) && !dispatched && !isExpressWindow(order.deliveryWindow) && (
              <Button
                variant="secondary"
                onClick={() => setRescheduleOpen(true)}
                className="rounded-full"
              >
                {t('order.detail.reschedule')}
              </Button>
            )}
            {isCancellable(order.status) && !dispatched && (
              <Button
                variant="secondary"
                onClick={() => setCancelOpen(true)}
                className="rounded-full hover:border-[color:var(--danger)] hover:text-[color:var(--danger)]"
              >
                {t('order.detail.cancel')}
              </Button>
            )}
            <LinkButton
              href={`/help?order=${encodeURIComponent(order.orderNumber)}`}
              variant="ghost"
              className="rounded-full"
            >
              <WarningCircle size={17} weight="fill" />
              {t('order.detail.reportProblem')}
            </LinkButton>
          </div>

          {/*
            H10. The cancel button used to just vanish here. A rule the customer cannot see
            is indistinguishable from a bug, so it is stated — and the door that IS still
            open is offered next to it rather than left for them to find.
          */}
          {depotOnly && (
            <div className="mt-3 flex flex-wrap items-center gap-3 rounded-[14px] border border-app px-4 py-3">
              <p className="min-w-0 flex-1 text-[13px] text-muted">
                {t('order.detail.cancelClosed')}
              </p>
              {depotPhone && (
                <ExternalLink
                  href={`https://wa.me/${depotPhone.replace(/[^0-9]/g, '')}`}
                  className="flex h-11 shrink-0 items-center gap-2 rounded-full bg-brand-600 px-4 text-[13px] font-extrabold text-on-brand transition-colors hover:bg-brand-700"
                >
                  <ChatCircleDots size={16} weight="fill" />
                  {t('order.detail.contactDepot')}
                </ExternalLink>
              )}
            </div>
          )}
        </div>

        {/* RIGHT — timeline */}
        <div className={`${PANEL} flex flex-col gap-3.5 p-[22px]`}>
          <h2 className="text-base font-extrabold">{t('order.detail.history')}</h2>
          <OrderTimeline history={order.history} isPickup={pickup} />
        </div>
      </div>

      {/* The one action this screen is for, kept on screen. An order detail is a long page —
          items, address, payment, timeline — and "bayar" or "pesan lagi" used to be at the
          bottom of all of it. A direct child of the scrolling column on purpose: wrapped in
          a breakpoint div, `sticky` resolves against a box exactly as tall as the bar.
          `unstickAt="lg"` matches where the inline copies above come back. */}
      <StickyActionBar className="lg:hidden" unstickAt="lg">
        {owesPayment && !pickup ? (
          <Button
            onClick={pay}
            loading={action === 'pay'}
            className="h-13 flex-1 rounded-full font-extrabold"
          >
            {t('order.detail.payNow')}
          </Button>
        ) : (
          <Button
            onClick={repeat}
            loading={action === 'repeat'}
            className="h-13 flex-1 rounded-full font-extrabold"
          >
            <ArrowsClockwise size={17} weight="fill" />
            {t('order.detail.reorder')}
          </Button>
        )}
      </StickyActionBar>

      {addressOpen && (
        <ChangeAddressSheet
          order={order}
          onClose={() => setAddressOpen(false)}
          onDone={() => {
            setAddressOpen(false);
            reload();
          }}
        />
      )}

      {rescheduleOpen && (
        <RescheduleSheet
          order={order}
          onClose={() => setRescheduleOpen(false)}
          onDone={() => {
            setRescheduleOpen(false);
            reload();
          }}
        />
      )}

      {/* Cancel-with-reason sheet (spec 10b) — Sheet (not ConfirmDialog) so it can
          host the reason radios; the reason rides along in the cancel POST. */}
      <Sheet
        open={cancelOpen}
        onClose={() => setCancelOpen(false)}
        title={t('order.detail.cancelTitle')}
      >
        <div className="flex flex-col gap-4">
          <p className="text-sm text-muted">{t('order.detail.cancelIntro')}</p>
          <div className="flex flex-col gap-2">
            <p className="text-[11px] font-extrabold uppercase tracking-wide text-muted">
              {t('order.detail.cancelReasonLabel')}
            </p>
            {(['wrongOrder', 'changedMind', 'tooSlow', 'other'] as const).map((key) => {
              const label = t(`order.detail.cancelReasons.${key}`);
              const on = cancelReason === label;
              return (
                <RadioCard
                  key={key}
                  selected={on}
                  onSelect={() => setCancelReason(label)}
                  className="items-center gap-3 p-3.5"
                >
                  <span
                    className={`flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border-2 ${
                      on ? 'border-brand-600' : 'border-app'
                    }`}
                  >
                    {on && <span className="h-2 w-2 rounded-full bg-brand-600" />}
                  </span>
                  <span className="text-sm font-semibold">{label}</span>
                </RadioCard>
              );
            })}
          </div>
          {actionError && (
            <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
              {actionError}
            </p>
          )}
          <Button
            variant="danger"
            onClick={cancel}
            loading={action === 'cancel'}
            className="h-12 rounded-2xl"
          >
            {t('order.detail.cancelConfirm')}
          </Button>
        </div>
      </Sheet>
    </div>
  );
}

export default function OrderDetailPage() {
  const { t } = useT();
  const id = useQueryParam('id');
  /*
   * A link with no `?id=` never gets one, and the screen sat on its skeleton for good.
   * Decided in an effect, from the address itself: during the first render of a push the
   * query string still belongs to the screen being left, and Next writes the new one before
   * effects run. Never on the server, so the exported page is the skeleton either way and
   * hydration has nothing to disagree with.
   */
  const [noId, setNoId] = useState(false);
  useEffect(() => {
    setNoId(!id && !new URLSearchParams(window.location.search).get('id'));
  }, [id]);
  return (
    <RequireAuth>
      {noId ? (
        <CenterState
          icon={<Receipt size={40} weight="duotone" />}
          title={t('order.detail.notFound')}
          action={<LinkButton href="/orders">{t('nav.orders')}</LinkButton>}
        />
      ) : (
        <OrderDetailInner id={id} />
      )}
    </RequireAuth>
  );
}
