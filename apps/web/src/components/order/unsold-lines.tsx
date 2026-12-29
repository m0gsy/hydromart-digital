'use client';

import { useState } from 'react';

import { useToast } from '@/components/toast';
import { ApiError, api } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { useT } from '@/lib/locale-context';
import type { Cart } from '@/lib/types';

/**
 * The cart lines nobody can order here: a product that is no longer sold, or one that only another depot
 * sells. They have no price and are in no total, but they are still in the cart, and the server refuses the
 * whole order while they are. So this names them and takes them out on one tap.
 */
export function UnsoldLines({
  cart,
  onRemoved,
  className = '',
}: {
  cart: Cart | null | undefined;
  onRemoved: () => void;
  className?: string;
}) {
  const { t } = useT();
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const unsold = cart?.removed ?? [];
  if (unsold.length === 0) return null;

  async function takeOut() {
    setBusy(true);
    try {
      for (const line of unsold) await api.del(endpoints.cart.item(line.productId, cart?.depotId), true);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : t('order.toast.removeFailed'), 'error');
    } finally {
      setBusy(false);
      onRemoved();
    }
  }

  return (
    <div className={`text-[12.5px] leading-relaxed text-[color:var(--warning)] ${className}`} role="alert">
      <p>
        {t('order.cart.unsoldLines', {
          names: unsold.map((l) => l.productName ?? t('order.cart.removedUnknown')).join(', '),
        })}
      </p>
      <button
        type="button"
        disabled={busy}
        onClick={() => void takeOut()}
        className="min-h-11 font-bold underline disabled:opacity-60"
      >
        {t('order.cart.takeOutUnsold')}
      </button>
    </div>
  );
}
