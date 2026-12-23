'use client';

import { useState } from 'react';
import { CheckCircle, MapPin, Package, Truck } from '@phosphor-icons/react';

import { RemoteImage } from '@/components/remote-image';
import { Card, CenterState, Skeleton } from '@/components/ui';
import { api, ApiError, uploadFile } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { formatDateTime, formatIDR, mediaUrl } from '@/lib/format';
import { compressImage } from '@/lib/image';
import { statusLabel, tone } from '@/lib/order-status';
import { useAsync } from '@/lib/use-async';
import { useQueryParam } from '@/lib/use-query-param';
import { useT } from '@/lib/locale-context';
import { track as trackID } from '@/lib/dictionaries/id/track';
import { track as trackEN } from '@/lib/dictionaries/en/track';
import type { PublicTracking } from '@/lib/types';

/**
 * #34 — "lacak pesanan", the public link. No login, no app shell: a stranger holding this
 * URL (a buyer forwarding it to whoever is waiting for the delivery) sees only what
 * `PublicTrackingResponseDto` sends — order-service's own narrow projection, not this
 * screen's choice. There is nothing here to redact; the fields that would matter (name,
 * phone, street address) simply never arrive.
 *
 * Its own small dictionary (lib/dictionaries/{id,en}/track.ts), loaded directly rather than
 * through the main locale aggregator — the same shape /waralaba already uses for a screen
 * reached with no session.
 */
const TONE_STYLE: Record<ReturnType<typeof tone>, { fg: string; bg: string }> = {
  active: { fg: 'text-brand-700', bg: 'bg-brand-50' },
  done: { fg: 'text-[color:var(--success)]', bg: 'bg-[color:var(--success-bg)]' },
  cancelled: { fg: 'text-[color:var(--danger)]', bg: 'bg-[color:var(--danger-bg)]' },
};

function StatusIcon({ status }: { status: PublicTracking['status'] }) {
  if (status === 'COMPLETED' || status === 'DELIVERED')
    return <CheckCircle size={22} weight="fill" />;
  if (status === 'ON_DELIVERY' || status === 'PICKED_UP') return <Truck size={22} weight="fill" />;
  if (status === 'CANCELLED' || status === 'VOIDED') return <Package size={22} />;
  return <Package size={22} weight="fill" />;
}

export default function PublicTrackPage() {
  const { locale } = useT();
  const copy = locale === 'en' ? trackEN : trackID;
  const token = useQueryParam('token');
  const state = useAsync<PublicTracking>(
    () => (token ? api.get(endpoints.orders.track(token)) : Promise.reject(new Error('no token'))),
    [token],
  );

  if (!token) {
    return (
      <CenterState title={copy.noToken} icon={<MapPin size={40} weight="fill" />}>
        {copy.noTokenBody}
      </CenterState>
    );
  }

  return (
    <div className="mx-auto flex min-h-screen max-w-md flex-col gap-4 p-4">
      <h1 className="mt-2 text-center text-lg font-extrabold">{copy.title}</h1>

      {state.loading ? (
        <Skeleton className="h-64 w-full" />
      ) : state.error || !state.data ? (
        // Not split by status: useAsync keeps only the message, and the two likely causes
        // here (a stale/mistyped link, order-service unreachable) read the same to someone
        // with no account to sign into and investigate from — "not found" covers both.
        <CenterState title={copy.notFound} icon={<MapPin size={40} weight="fill" />}>
          {copy.notFoundBody}
        </CenterState>
      ) : (
        <TrackBody tracking={state.data} copy={copy} token={token} onChanged={state.reload} />
      )}
    </div>
  );
}

function TrackBody({
  tracking,
  copy,
  token,
  onChanged,
}: {
  tracking: PublicTracking;
  copy: typeof trackID;
  token: string;
  onChanged: () => void;
}) {
  const t = tone(tracking.status);
  const style = TONE_STYLE[t];

  return (
    <>
      {tracking.waQris && (
        <QrisCard qris={tracking.waQris} copy={copy} token={token} onChanged={onChanged} />
      )}
      <Card className="flex flex-col items-center gap-2 p-6 text-center">
        <span
          className={`flex h-14 w-14 items-center justify-center rounded-full ${style.bg} ${style.fg}`}
        >
          <StatusIcon status={tracking.status} />
        </span>
        <p className="text-sm font-semibold text-muted">{tracking.orderNumber}</p>
        <p className={`text-xl font-extrabold ${style.fg}`}>{statusLabel(tracking.status)}</p>
        <p className="text-sm text-muted">{tracking.city}</p>
        {tracking.estimatedArrivalAt && t === 'active' && (
          <p className="mt-1 text-sm font-semibold">
            {copy.eta.replace('{time}', formatDateTime(tracking.estimatedArrivalAt))}
          </p>
        )}
        {tracking.driverFirstName && t === 'active' && (
          <p className="text-sm text-muted">
            {copy.deliveredBy.replace('{name}', tracking.driverFirstName)}
          </p>
        )}
      </Card>

      <Card className="flex flex-col gap-3 p-4">
        <h2 className="text-sm font-bold text-muted">{copy.history}</h2>
        <ol className="flex flex-col gap-3">
          {tracking.statusHistory.map((h, i) => (
            <li key={`${h.status}-${h.changedAt}`} className="flex items-start gap-3">
              <span
                className={`mt-1 h-2.5 w-2.5 flex-shrink-0 rounded-full ${
                  i === tracking.statusHistory.length - 1
                    ? 'bg-brand-600'
                    : 'bg-[color:var(--border)]'
                }`}
              />
              <div className="flex flex-col">
                <span className="text-sm font-semibold">{statusLabel(h.status)}</span>
                <span className="text-xs text-muted">{formatDateTime(h.changedAt)}</span>
              </div>
            </li>
          ))}
        </ol>
      </Card>
    </>
  );
}

/**
 * HD-4: a WhatsApp order paid by QRIS, from the link the WhatsApp reply carried. The depot's own
 * QRIS (never a bank account), the amount, and the receipt upload; order-service sends this card
 * only while the order is CREATED and unpaid. No login: the link token is the credential, and
 * payment-service takes one receipt per payment (later uploads store nothing).
 */
function QrisCard({
  qris,
  copy,
  token,
  onChanged,
}: {
  qris: NonNullable<PublicTracking['waQris']>;
  copy: typeof trackID;
  token: string;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [kept, setKept] = useState(false);

  async function pick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    // Clearing the input lets the same file be picked again after a failed attempt.
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const { outcome } = await uploadFile<{ outcome: 'SENT' | 'KEPT_CANCELLED' }>(
        endpoints.payments.trackProof(token),
        await compressImage(file),
      );
      // A cancelled order's page reloads without this card, so the answer stays here instead.
      if (outcome === 'KEPT_CANCELLED') setKept(true);
      else onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : copy.proofFailed);
    } finally {
      setBusy(false);
    }
  }

  if (kept) {
    return (
      <Card className="p-4 text-center">
        <p className="text-sm font-semibold" role="status">
          {copy.proofKept}
        </p>
      </Card>
    );
  }
  const src = mediaUrl(qris.qrisImageUrl);
  return (
    <Card className="flex flex-col items-center gap-3 p-4 text-center">
      <h2 className="text-base font-extrabold">{copy.qrisTitle}</h2>
      {src && (
        <RemoteImage
          src={src}
          alt={copy.qrisAlt}
          width={224}
          height={224}
          className="h-56 w-56 rounded-xl object-contain"
        />
      )}
      <p className="text-sm text-muted">{copy.qrisBody.replace('{amount}', formatIDR(qris.amount))}</p>
      {qris.proofSent ? (
        <p className="text-sm font-semibold text-[color:var(--success)]" role="status">
          {copy.proofSent}
        </p>
      ) : (
        <>
          {error && (
            <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
              {error}
            </p>
          )}
          {/* `sr-only`, not `hidden`, so the picker stays in the tab order (as ProofUpload). */}
          <label className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-app px-4 py-3 text-sm font-bold text-brand-700 hover:border-brand-500 focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-brand-600">
            {busy ? copy.proofUploading : copy.proofPick}
            <input type="file" accept="image/*" onChange={pick} disabled={busy} className="sr-only" />
          </label>
        </>
      )}
    </Card>
  );
}
