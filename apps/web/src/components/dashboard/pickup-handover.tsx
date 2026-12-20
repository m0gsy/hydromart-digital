'use client';

import { useState } from 'react';

import { useConfirm } from '@/components/confirm';
import { RemoteImage } from '@/components/remote-image';
import { useToast } from '@/components/toast';
import { Button, Field, FormError, Input, LoadError, Money } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { paymentMethodLabel } from '@/lib/code-labels';
import {
  settleCounterPayment,
  type CounterMethod,
  type CounterSettlement,
} from '@/lib/counter-settle';
import { endpoints } from '@/lib/endpoints';
import { formatIDR, parseIdr } from '@/lib/format';
import { useT } from '@/lib/locale-context';
import { canRecordWalkInSale } from '@/lib/roles';
import type { DepotPaymentPanel, Order, Page, Payment } from '@/lib/types';
import { useAsync } from '@/lib/use-async';

const METHODS: readonly CounterMethod[] = ['CASH', 'QRIS', 'TRANSFER'];

/** The refillable galons on the order: the number the server accepts empties against. */
const galonCount = (order: Order): number =>
  order.items.reduce((n, i) => (i.isGallon ? n + i.quantity : n), 0);

/**
 * "Ambil sendiri" at the counter: hand the order over, and take the money if it is still owed.
 *
 * The server completes a pick-up through ONE road (`pickup-handover`, behind an open shift and
 * the empties count) and does not look at payment, so this panel is the payment gate: it will
 * not offer the handover while a payment sits PENDING, and it records the money itself when
 * nothing was paid in advance.
 *
 * Only for an APP order collected at the depot. A counter pick-up (`isWalkIn`) is rung up and paid
 * at the till, whose own unpaid-sale card owns a failed payment; and the pick-up flag was
 * backfilled onto every old counter sale, so offering "Catat pembayaran" there would book an
 * old sale's money into today's shift.
 *
 * Gate only: the heavy part is `HandoverPanel`, so a role that may not ring up a counter sale
 * never reads a payment it cannot act on.
 */
export function PickupHandover({
  order,
  onDone,
  onChanged,
}: {
  order: Order;
  /** Everything is finished: reload and close the sheet. */
  onDone: () => void;
  /**
   * The order changed on the server but the sheet has more to say (the goods are out and the
   * payment is not recorded), so reload what is behind it WITHOUT closing. Without this, closing
   * and reopening the sheet showed the order as it was before the handover.
   */
  onChanged?: () => void;
}) {
  const { t } = useT();
  const { customer } = useAuth();
  const open = order.status === 'CREATED' || order.status === 'CONFIRMED';
  // A pick-up always names its depot; without one there is no drawer to book money into.
  if (order.isWalkIn || !order.depotId || !(open || order.status === 'COMPLETED')) return null;
  if (!canRecordWalkInSale(customer?.role)) {
    // Nothing to hand over once it is done, so a finished order says nothing.
    return open ? (
      <p className="rounded-2xl border border-app p-3 text-sm text-muted">
        {t('pickupOps.readOnly')}
      </p>
    ) : null;
  }
  return (
    <HandoverPanel order={order} depotId={order.depotId} onDone={onDone} onChanged={onChanged} />
  );
}

function HandoverPanel({
  order,
  depotId,
  onDone,
  onChanged,
}: {
  order: Order;
  depotId: string;
  onDone: () => void;
  onChanged?: () => void;
}) {
  const { t } = useT();
  const { toast } = useToast();
  const { confirm: askConfirm } = useConfirm();

  const payments = useAsync<Page<Payment>>(
    () => api.get(endpoints.payments.forOrderStaff(order.id), true),
    [order.id],
  );
  const [empties, setEmpties] = useState('');
  // W1: never defaulted, so a sticky QRIS cannot record a QRIS payment for a cash buyer.
  const [method, setMethod] = useState<CounterMethod | null>(null);
  const [cash, setCash] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The goods left in THIS session. After that nothing here may hand the order over again, and a
  // payment that fails is a payment to retry, not a failed handover.
  const [handedOver, setHandedOver] = useState(false);
  // The payment row a failed attempt already created: a retry confirms it instead of minting another.
  const [heldPaymentId, setHeldPaymentId] = useState<string | null>(null);
  // The money leg has failed at least once. Sticky, unlike `error`, so the warning that the goods
  // are already out stays on screen through every retry instead of blinking off while it runs.
  const [payFailed, setPayFailed] = useState(false);

  const rows = payments.data?.items ?? [];
  const known = payments.data !== null;
  const paid = rows.some((p) => p.status === 'PAID');
  const pending = paid ? undefined : rows.find((p) => p.status === 'PENDING');
  const refunded = rows.some((p) => p.status === 'REFUNDED');
  // Past the handover: the order sheet was reopened on a finished order, or the goods just left.
  const recover = handedOver || order.status === 'COMPLETED';
  // Money still to take: nothing active on the order and something owed. A refunded payment on a
  // finished order was paid and given back, which is not an unrecorded sale.
  const collect = known && order.total > 0 && !paid && !pending && !(recover && refunded);

  // Where the money goes for QRIS/transfer, read only once there is money to take.
  const payTo = useAsync<DepotPaymentPanel | null>(
    () =>
      collect
        ? api.get<DepotPaymentPanel>(endpoints.depots.paymentInfo(depotId), true)
        : Promise.resolve(null),
    [depotId, collect],
  );
  const qrisUrl = payTo.data?.paymentQrisImageUrl ?? null;
  const bankAccount = payTo.data?.paymentBankAccountNumber ?? null;
  // A method the depot never configured cannot be taken: nothing to scan or transfer to.
  const methodReady: Record<CounterMethod, boolean> = {
    CASH: true,
    QRIS: !!qrisUrl,
    TRANSFER: !!bankAccount,
  };

  const galons = galonCount(order);
  const typed = empties.trim();
  const emptiesNum = Number(typed);
  // 0 is an answer (nobody brought one back); blank is not.
  const emptiesOk =
    galons === 0 ||
    (typed !== '' && Number.isInteger(emptiesNum) && emptiesNum >= 0 && emptiesNum <= galons);
  const received = parseIdr(cash);
  const short = method === 'CASH' && cash !== '' && received < order.total;
  const change = cash === '' ? 0 : received - order.total;
  const payOk = !collect || (method !== null && (method !== 'CASH' || received >= order.total));
  // Fail closed: payment is this screen's gate, so an unread or mid-check answer offers nothing.
  const ready = known && !payments.error && !payments.loading;
  const canSubmit = !busy && ready && !pending && payOk && (recover ? collect : emptiesOk);
  // A payment row exists for this method already: changing it now would confirm the wrong thing.
  const locked = heldPaymentId !== null;

  // Reopened on a finished order with nothing owed (or not read yet): nothing for this panel to do.
  if (order.status === 'COMPLETED' && !handedOver && !collect) return null;

  function say(err: unknown, fallback: string): string {
    if (!(err instanceof ApiError)) return fallback;
    if (err.code === 'ORDER_NO_OPEN_SHIFT') return t('pickupOps.noShift');
    if (err.code === 'ORDER_INVALID_STATUS_TRANSITION') return t('pickupOps.statusChanged');
    return err.message;
  }

  /** Leg two: record the money. Safe to repeat — it picks up from whatever the last attempt reached. */
  async function recordPayment(afterHandover: boolean) {
    if (method === null) return;
    setBusy(true);
    setError(null);
    const attempt: CounterSettlement = {
      order: { id: order.id, total: order.total, customerId: order.customerId },
      method,
      cashReceived: received,
      paymentId: heldPaymentId,
    };
    try {
      await settleCounterPayment(attempt, depotId);
    } catch (err) {
      // Keeps what the attempt got as far as, so the retry skips a leg it already completed.
      setHeldPaymentId(attempt.paymentId ?? null);
      setPayFailed(true);
      setError(say(err, t('pickupOps.paymentFailed')));
      // The order is COMPLETED now, and the sheet stays open to say so: refresh what is behind it.
      if (afterHandover) onChanged?.();
      setBusy(false);
      return;
    }
    // The first press did both legs, so it says both; a retry only has the money left to report.
    const named = { order: order.orderNumber };
    toast(
      afterHandover ? t('pickupOps.handedOverPaid', named) : t('pickupOps.paymentRecorded', named),
    );
    setBusy(false);
    onDone();
  }

  async function handOver() {
    const ok = await askConfirm({
      title: t('pickupOps.confirmTitle'),
      message: t('pickupOps.confirmMessage', { order: order.orderNumber }),
      confirmLabel: t('pickupOps.handoverAction'),
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(
        endpoints.orders.pickupHandover(order.id),
        galons > 0 ? { emptiesReturned: emptiesNum } : {},
        true,
      );
    } catch (err) {
      if (err instanceof ApiError && err.code === 'ORDER_INVALID_STATUS_TRANSITION') onChanged?.();
      setError(say(err, t('pickupOps.handoverFailed')));
      setBusy(false);
      return;
    }
    setHandedOver(true);
    if (!collect) {
      toast(t('pickupOps.handedOver', { order: order.orderNumber }));
      setBusy(false);
      onDone();
      return;
    }
    await recordPayment(true);
  }

  /** "Catat pembayaran" on a finished order, and the retry after a handover whose money failed. */
  async function record() {
    if (!handedOver) {
      const ok = await askConfirm({
        title: t('pickupOps.recordConfirmTitle'),
        message: t('pickupOps.recordConfirmMessage', {
          order: order.orderNumber,
          method: paymentMethodLabel(t, method),
          amount: formatIDR(order.total),
        }),
        confirmLabel: t('pickupOps.recordAction'),
      });
      if (!ok) return;
    }
    await recordPayment(false);
  }

  return (
    <section
      className="flex flex-col gap-3 rounded-2xl border border-app p-3 text-sm"
      aria-label={t('pickupOps.title')}
    >
      {handedOver && payFailed ? (
        // One live region for the whole warning: the title and the error are announced together.
        <div role="alert" className="rounded-xl border border-[color:var(--danger)] p-3">
          <p className="font-semibold text-[color:var(--danger)]">{t('pickupOps.partialTitle')}</p>
          {error ? <p className="text-[color:var(--danger)]">{error}</p> : null}
          <p className="mt-1 text-muted">{t('pickupOps.partialHint')}</p>
        </div>
      ) : (
        <>
          <p className="font-semibold">
            {recover && !handedOver ? t('pickupOps.unrecordedTitle') : t('pickupOps.title')}
          </p>
          {recover && !handedOver && <p className="text-muted">{t('pickupOps.unrecordedNote')}</p>}
        </>
      )}

      {!recover && galons > 0 && (
        <Field
          label={t('pickupOps.emptiesLabel')}
          htmlFor={`pickup-empties-${order.id}`}
          hint={t('pickupOps.emptiesHint', { max: galons })}
          error={
            typed !== '' && !emptiesOk ? t('pickupOps.emptiesInvalid', { max: galons }) : undefined
          }
        >
          <Input
            id={`pickup-empties-${order.id}`}
            type="number"
            inputMode="numeric"
            min={0}
            max={galons}
            value={empties}
            onChange={(e) => setEmpties(e.target.value)}
            placeholder="0"
            disabled={busy}
          />
        </Field>
      )}

      {payments.error && <LoadError onRetry={payments.reload} />}
      {!known && !payments.error && <p className="text-muted">{t('pickupOps.checking')}</p>}

      {paid && <p className="font-medium text-[color:var(--success)]">{t('pickupOps.paid')}</p>}

      {pending && (
        <div className="flex flex-col gap-2">
          <p className="text-[color:var(--warning)]">
            {t('pickupOps.pendingNote', { method: paymentMethodLabel(t, pending.method) })}
          </p>
          <Button
            variant="secondary"
            className="self-start"
            onClick={payments.reload}
            loading={payments.loading}
          >
            {t('pickupOps.recheck')}
          </Button>
        </div>
      )}

      {collect && (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <span className="text-muted">{t('pickupOps.total')}</span>
            <Money amount={order.total} className="text-base font-extrabold" />
          </div>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">{t('pickupOps.method')}</legend>
            <div className="flex flex-wrap gap-2">
              {METHODS.map((m) => (
                <Button
                  key={m}
                  type="button"
                  variant={method === m ? 'primary' : 'ghost'}
                  disabled={busy || locked || !methodReady[m]}
                  aria-pressed={method === m}
                  onClick={() => setMethod(m)}
                >
                  {m === 'CASH' ? t('pickupOps.cash') : m}
                </Button>
              ))}
            </div>
            {payTo.error ? (
              <LoadError onRetry={payTo.reload} />
            ) : (
              // Said only once the depot has answered: before that every method but cash is "off".
              payTo.data &&
              (!methodReady.QRIS || !methodReady.TRANSFER) && (
                <p className="text-xs text-muted">{t('pickupOps.methodOffHint')}</p>
              )
            )}
            {method === null && (
              <p className="text-xs font-semibold text-[color:var(--danger)]">
                {t('pickupOps.chooseMethod')}
              </p>
            )}
          </fieldset>

          {method === 'QRIS' && qrisUrl && (
            // A depot-uploaded URL, not a bundled asset: same as the till.
            <RemoteImage
              src={qrisUrl}
              alt={t('pickupOps.qrisAlt')}
              className="mx-auto max-h-64 w-auto rounded-xl border border-app"
            />
          )}
          {method === 'TRANSFER' && (
            <div className="rounded-xl border border-app p-3 text-sm">
              <p className="font-medium">{payTo.data?.paymentBankName}</p>
              <p className="font-mono text-lg font-bold">{bankAccount}</p>
              <p className="text-muted">
                {t('pickupOps.accountHolder', {
                  name: payTo.data?.paymentBankAccountHolder ?? '—',
                })}
              </p>
            </div>
          )}
          {method === 'CASH' && (
            <>
              <Field
                label={t('pickupOps.cashReceived')}
                htmlFor={`pickup-cash-${order.id}`}
                error={
                  short
                    ? t('pickupOps.cashShort', { amount: formatIDR(order.total - received) })
                    : undefined
                }
              >
                <Input
                  id={`pickup-cash-${order.id}`}
                  value={cash}
                  onChange={(e) => setCash(e.target.value.replace(/[^0-9]/g, ''))}
                  inputMode="numeric"
                  placeholder="50000"
                  disabled={busy || locked}
                />
              </Field>
              <div className="flex items-center justify-between">
                <span className="text-muted">
                  {short ? t('pickupOps.stillShort') : t('pickupOps.change')}
                </span>
                <Money
                  amount={Math.abs(change)}
                  className={`text-xl font-extrabold ${short ? 'text-[color:var(--danger)]' : ''}`}
                />
              </div>
            </>
          )}
        </div>
      )}

      {!handedOver && <FormError message={error} />}

      <Button onClick={recover ? record : handOver} loading={busy} disabled={!canSubmit}>
        {handedOver && payFailed
          ? t('pickupOps.retryAction')
          : recover
            ? t('pickupOps.recordAction')
            : t('pickupOps.handoverAction')}
      </Button>
    </section>
  );
}
