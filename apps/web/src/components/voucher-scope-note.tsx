'use client';

import { api } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { useT } from '@/lib/locale-context';
import { useAsync } from '@/lib/use-async';
import type { Category, Product } from '@/lib/types';

/*
 * "Khusus Galon 19L": a voucher limited to one product or category says so on its card.
 *
 * Without it a customer holding a scoped code sees a discount that looks like it covers the
 * whole basket, and meets the limit only as a smaller figure (or a refusal) at checkout. The
 * server sends the ids; the name comes from the catalogue. While it loads, or if it cannot be
 * read, the card still says it is limited ("produk tertentu") rather than saying nothing.
 */
export function VoucherScopeNote({
  productId,
  productIds,
  categoryId,
  minUnits,
}: {
  productId?: string | null;
  productIds?: string[];
  categoryId?: string | null;
  minUnits?: number | null;
}) {
  const { t } = useT();
  const ids = productIds?.length ? productIds : productId ? [productId] : [];
  const byProduct = ids.length > 0;
  const { data: products } = useAsync<(Product | null)[]>(
    () => Promise.all(ids.map((id) => api.getCached<Product>(endpoints.products.get(id)))),
    [ids.join()],
  );
  const { data: categories } = useAsync<Category[] | null>(
    () => (!byProduct && categoryId ? api.getCached<Category[]>(endpoints.products.categories) : Promise.resolve(null)),
    [byProduct, categoryId],
  );
  if (!byProduct && !categoryId) return null;

  // Every name or none: a partial list would promise less than the voucher covers.
  const name = byProduct
    ? products?.length === ids.length && products.every((p) => p?.name)
      ? products.map((p) => p!.name).join(', ')
      : undefined
    : Array.isArray(categories)
      ? categories.find((c) => c.id === categoryId)?.name
      : undefined;
  const text = name
    ? t(byProduct ? 'profile.rewards.wallet.scopedProduct' : 'profile.rewards.wallet.scopedCategory', { name })
    : t('profile.rewards.wallet.scopedGeneric');
  return (
    <div className="mt-0.5 text-[11.5px] font-semibold text-brand-700">
      {text}
      {minUnits ? ` · ${t('profile.rewards.wallet.minUnits', { n: minUnits })}` : ''}
    </div>
  );
}
