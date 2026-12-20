'use client';

import { useState } from 'react';
import { useT } from '@/lib/locale-context';
import Link from 'next/link';
import { ArrowLeft, CheckCircle, Info, Lock } from '@phosphor-icons/react';

import { EntityLink } from '@/components/entity-link';
import { RequireAuth } from '@/components/require-auth';
import { Badge, Button, Card, CenterState, ErrorState, Money, Skeleton } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { itemTypeLabel } from '@/lib/code-labels';
import { endpoints } from '@/lib/endpoints';
import { entityHref } from '@/lib/entity-href';
import { formatDateTime } from '@/lib/format';
import { useAuth } from '@/lib/auth-context';
import { canManageProcurement } from '@/lib/roles';
import { useAsync } from '@/lib/use-async';
import type { PoStatus, PurchaseOrder } from '@/lib/types';
import { useQueryParam } from '@/lib/use-query-param';

// Dictionary KEYS — module scope, so t() runs where each step is rendered.
const STEPS: { status: PoStatus; label: string }[] = [
  { status: 'DRAFT', label: 'hrFix.poDetail.draft' },
  { status: 'SENT', label: 'hrFix.poDetail.sent' },
  { status: 'RECEIVED', label: 'hrFix.poDetail.received' },
];

const STATUS_TONE: Record<PoStatus, 'warning' | 'brand' | 'success'> = {
  DRAFT: 'warning',
  SENT: 'brand',
  RECEIVED: 'success',
};

/** Draft → Dikirim → Diterima progress. */
function Stepper({ status }: { status: PoStatus }) {
  const { t } = useT();
  const active = STEPS.findIndex((s) => s.status === status);
  return (
    <div className="flex items-center gap-2">
      {STEPS.map((s, i) => (
        <div key={s.status} className="flex flex-1 items-center gap-2">
          <div className="flex flex-col items-center gap-1">
            <div
              className={`flex size-8 items-center justify-center rounded-full text-xs font-bold ${
                i <= active ? 'bg-brand-500 text-white' : 'border border-app text-muted'
              }`}
            >
              {i + 1}
            </div>
            <span className={`text-[11px] font-semibold ${i <= active ? '' : 'text-muted'}`}>
              {t(s.label)}
            </span>
          </div>
          {i < STEPS.length - 1 && (
            <div
              className={`h-0.5 flex-1 ${i < active ? 'bg-brand-500' : 'bg-[color:var(--border)]'}`}
            />
          )}
        </div>
      ))}
    </div>
  );
}

function Detail({ id }: { id: string }) {
  const { t } = useT();
  const { customer } = useAuth();
  const detail = useAsync<PurchaseOrder>(
    () => api.get(endpoints.procurement.purchaseOrders.detail(id), true),
    [id],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /*
   * CA-2-64: what actually turned up, per line.
   *
   * Receiving was one button that booked in the FULL ordered quantity of every line. A
   * supplier who sends 40 of 60 galon — the ordinary case — left the depot choosing
   * between 20 units of stock that are not in the building and none of the 40 that are.
   *
   * Empty means "everything still outstanding", so the button alone still works for a
   * complete delivery and nobody has to type numbers they do not need to.
   */
  const [arriving, setArriving] = useState<Record<number, string>>({});
  /**
   * CA-2-55: why the balance of a line is not coming.
   *
   * A note is what makes a short line FINAL — with one, the PO can finish even though the
   * line never filled; without one, a short line still means "the rest is on its way",
   * which is the ordinary partial delivery. So the box only appears on a line the operator
   * has actually typed a short quantity into.
   */
  const [shortNotes, setShortNotes] = useState<Record<number, string>>({});

  async function act(kind: 'send' | 'receive') {
    setBusy(true);
    setError(null);
    try {
      const url =
        kind === 'send'
          ? endpoints.procurement.purchaseOrders.send(id)
          : endpoints.procurement.purchaseOrders.receive(id);
      const typed = Object.entries(arriving).filter(([, v]) => v.trim() !== '');
      const notes = Object.fromEntries(
        Object.entries(shortNotes).filter(([, v]) => v.trim() !== ''),
      );
      const body =
        kind === 'receive' && typed.length > 0
          ? {
              received: Object.fromEntries(
                (detail.data?.lines ?? []).map((_l, i) => [
                  i,
                  Math.max(0, Math.round(Number(arriving[i] ?? '') || 0)),
                ]),
              ),
              ...(Object.keys(notes).length > 0 ? { notes } : {}),
            }
          : {};
      const res = await api.post<PurchaseOrder>(url, body, true);
      setArriving({});
      setShortNotes({});
      detail.reload();
      // A 201 whose PO is still SENT looked exactly like a receipt that worked. Name the
      // lines that did not make it into stock instead of leaving the operator to guess.
      if (kind === 'receive' && res?.unbooked?.length) {
        setError(
          t('hrFix.poDetail.unbooked', { labels: res.unbooked.map((u) => u.label).join(', ') }),
        );
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t('hrFix.poDetail.actionFailed'));
    } finally {
      setBusy(false);
    }
  }

  if (detail.loading) return <Skeleton className="h-72 w-full" />;
  if (detail.error) return <ErrorState message={detail.error} onRetry={detail.reload} />;
  if (!detail.data) {
    return (
      <CenterState title={t('hrFix.poDetail.notFound')}>
        <Link href="/dashboard/purchase-orders" className="font-bold text-brand-700">
          {t('hrFix.poDetail.backToList')}
        </Link>
      </CenterState>
    );
  }

  const po = detail.data;

  return (
    <div className="flex flex-col gap-4">
      <header className="flex items-center gap-3">
        <Link
          href="/dashboard/purchase-orders"
          className="flex size-11 items-center justify-center rounded-xl border border-app"
          aria-label={t('hrFix.poDetail.backAria')}
        >
          <ArrowLeft size={18} />
        </Link>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-lg font-bold">{po.poNumber}</h1>
          <p className="truncate text-xs text-muted">
            <EntityLink href={entityHref('supplier', po.supplierId, 'dashboard', customer?.role)}>
              {po.supplierName}
            </EntityLink>{' '}
            · {formatDateTime(po.createdAt)}
          </p>
        </div>
        {po.source === 'AI' ? <Badge tone="brand">{t('hrFix.purchaseOrders.aiBadge')}</Badge> : null}
        <Badge tone={STATUS_TONE[po.status]}>
          {t(STEPS.find((s) => s.status === po.status)?.label ?? '')}
        </Badge>
      </header>
      {po.source === 'AI' && po.aiReason ? (
        <p className="text-sm text-muted">
          <span className="font-semibold">{t('hrFix.purchaseOrders.aiReason')}:</span> {po.aiReason}
        </p>
      ) : null}

      <Card className="p-4">
        <Stepper status={po.status} />
      </Card>

      <Card className="overflow-hidden p-0">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-app text-left text-[11px] uppercase tracking-wide text-muted">
              <th className="px-4 py-2 font-bold">{t('hrFix.poDetail.items')}</th>
              <th className="px-4 py-2 text-right font-bold">{t('hrFix.poDetail.qtyPrice')}</th>
              <th className="px-4 py-2 text-right font-bold">{t('hrFix.poDetail.subtotal')}</th>
              {po.status === 'SENT' && (
                <th className="px-4 py-2 text-right font-bold">
                  {t('hrFix.poDetail.arrivingNow')}
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {po.lines.map((l, i) => (
              <tr key={i} className="border-b border-app last:border-0">
                <td className="px-4 py-2">
                  <p className="font-medium">{l.label}</p>
                  <p className="text-xs text-muted">{itemTypeLabel(t, l.itemType)}</p>
                </td>
                <td className="px-4 py-2 text-right tabular-nums">
                  {l.quantity} × <Money amount={l.unitCostIdr} />
                </td>
                <td className="px-4 py-2 text-right font-semibold tabular-nums">
                  <Money amount={l.quantity * l.unitCostIdr} />
                  {(l.receivedQuantity ?? 0) > 0 && (
                    <p className="text-[11px] font-medium text-muted">
                      {t('hrFix.poDetail.receivedSoFar', {
                        received: l.receivedQuantity ?? 0,
                        ordered: l.quantity,
                      })}
                    </p>
                  )}
                  {/* CA-2-55: a recorded shortfall is the reason this line ended short. */}
                  {l.shortfallNote && (
                    <p className="text-[11px] font-medium text-[color:var(--warning)]">
                      {t('hrFix.poDetail.shortfallRecorded', { note: l.shortfallNote })}
                    </p>
                  )}
                </td>
                {po.status === 'SENT' && (
                  <td className="px-4 py-2 text-right">
                    <input
                      type="number"
                      min={0}
                      max={l.quantity - (l.receivedQuantity ?? 0)}
                      inputMode="numeric"
                      value={arriving[i] ?? ''}
                      onChange={(e) => setArriving((a) => ({ ...a, [i]: e.target.value }))}
                      placeholder={String(l.quantity - (l.receivedQuantity ?? 0))}
                      aria-label={t('hrFix.poDetail.arrivingFor', { label: l.label })}
                      className="w-20 rounded-lg border border-app px-2 py-1.5 text-right text-sm tabular-nums"
                    />
                    {/* Only once the operator has typed a quantity BELOW what is still
                        outstanding: a note is how a short line is declared final, and
                        offering it on a full delivery would invite one that means nothing. */}
                    {(arriving[i] ?? '').trim() !== '' &&
                      Math.max(0, Math.round(Number(arriving[i]) || 0)) <
                        l.quantity - (l.receivedQuantity ?? 0) && (
                        <input
                          type="text"
                          maxLength={200}
                          value={shortNotes[i] ?? ''}
                          onChange={(e) =>
                            setShortNotes((n) => ({ ...n, [i]: e.target.value }))
                          }
                          placeholder={t('hrFix.poDetail.shortfallPlaceholder')}
                          aria-label={t('hrFix.poDetail.shortfallFor', { label: l.label })}
                          className="mt-1.5 w-48 rounded-lg border border-app px-2 py-1.5 text-left text-xs"
                        />
                      )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <Card className="px-4 py-1">
        <div className="flex items-center justify-between py-2">
          <span className="text-sm text-muted">{t('hrFix.poDetail.subtotal')}</span>
          <Money amount={po.subtotalIdr} className="font-semibold tabular-nums" />
        </div>
        <div className="flex items-center justify-between border-t border-app py-2">
          <span className="text-sm text-muted">{t('hrFix.poDetail.shipping')}</span>
          <Money amount={po.shippingIdr} className="font-semibold tabular-nums" />
        </div>
        <div className="flex items-center justify-between border-t border-app py-2">
          <span className="text-sm font-bold">{t('hrFix.poDetail.total')}</span>
          <Money amount={po.totalIdr} className="text-lg font-extrabold tabular-nums" />
        </div>
      </Card>

      <Card className="flex items-start gap-2 bg-brand-50 p-3">
        <Info size={18} weight="fill" className="mt-0.5 shrink-0 text-brand-600" />
        <p className="text-sm text-brand-700">
          {t('hrFix.poDetail.receiveHintPre')}
          <strong>RECEIPT +qty</strong>
          {t('hrFix.poDetail.receiveHintPost')}
        </p>
      </Card>

      {error && (
        <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
          {error}
        </p>
      )}

      {po.status === 'DRAFT' && (
        <Button onClick={() => act('send')} loading={busy} className="w-full">
          {t('hrFix.poDetail.sendToSupplier')}
        </Button>
      )}
      {po.status === 'SENT' && (
        <Button onClick={() => act('receive')} loading={busy} className="w-full">
          <CheckCircle size={18} weight="fill" className="mr-1.5" />
          {t('hrFix.poDetail.receiveGoods')}
        </Button>
      )}
      {po.status === 'RECEIVED' && po.receivedAt && (
        <p className="text-center text-sm text-muted">
          {t('hrFix.poDetail.receivedAt', { at: formatDateTime(po.receivedAt) })}
        </p>
      )}
    </div>
  );
}

function Gate({ id }: { id: string }) {
  const { t } = useT();
  const { customer } = useAuth();
  if (!canManageProcurement(customer?.role)) {
    return (
      <CenterState title={t('hrFix.poDetail.managerOnly')} icon={<Lock size={40} weight="fill" />}>
        {t('hrFix.poDetail.gateBody2')}
      </CenterState>
    );
  }
  return <Detail id={id} />;
}

export default function PurchaseOrderDetailPage() {
  const id = useQueryParam('id');
  return (
    <RequireAuth>
      <Gate id={id} />
    </RequireAuth>
  );
}
