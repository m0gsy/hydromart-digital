'use client';

import type { ReactNode } from 'react';

import { api } from '@/lib/api';
import { fetchAllDepots } from '@/lib/all-depots';
import { endpoints } from '@/lib/endpoints';
import { fetchAllPages } from '@/lib/fetch-all-pages';
import { useAsync } from '@/lib/use-async';
import type { Category, DepotAdmin, Product } from '@/lib/types';

/*
 * Pick a product, category or depot from the real list instead of pasting a 36-character id.
 *
 * A mistyped id does not error: the rule or voucher saves against something that does not
 * exist and simply never applies, so the promo the operator thinks is running is not running
 * (the same defect CA-2-64 fixed on the pricing screen). The lists are read in full via
 * `fetchAllPages`, never a silent first page.
 *
 * If the list cannot be loaded the select still shows the CURRENT value as an option, so an
 * edit never blanks a saved id by accident.
 */
const SELECT_CLASS =
  'w-full rounded-lg border border-app bg-surface px-3 py-2.5 text-sm focus:outline focus:outline-2 focus:outline-brand-600';

interface Option {
  id: string;
  label: string;
}

function OptionSelect({
  id,
  value,
  onChange,
  emptyLabel,
  options,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  emptyLabel: ReactNode;
  options: Option[];
}) {
  const known = options.some((o) => o.id === value);
  return (
    <select id={id} className={SELECT_CLASS} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{emptyLabel}</option>
      {value && !known && <option value={value}>{value}</option>}
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

interface PickerProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  /** Label of the "none" row (e.g. "Semua produk"). */
  emptyLabel: ReactNode;
}

/**
 * Everything a depot sells (never a silent first page), for pickers and for tools that need prices: the network's
 * products plus that depot's own. Without a depot, the network's only.
 */
export function useProductList(depotId?: string | null) {
  return useAsync<Product[]>(
    () => fetchAllPages<Product>(({ page, limit }) => api.get(endpoints.products.browse({ page, limit, depotId }))),
    [depotId],
  );
}

export function ProductSelect({ depotId, ...props }: PickerProps & { depotId?: string | null }) {
  const { data } = useProductList(depotId);
  return <OptionSelect {...props} options={(data ?? []).map((p) => ({ id: p.id, label: p.name }))} />;
}

/** Several products at once: a tick list. A saved id the catalogue no longer lists stays visible. */
export function ProductChecklist({
  value,
  onChange,
  emptyLabel,
  label,
  depotId,
}: {
  label: string;
  depotId?: string | null;
  value: string[];
  onChange: (value: string[]) => void;
  emptyLabel: ReactNode;
}) {
  const { data } = useProductList(depotId);
  const options = (data ?? []).map((p) => ({ id: p.id, label: p.name }));
  const unknown = value.filter((id) => !options.some((o) => o.id === id));
  return (
    <div
      role="group"
      aria-label={label}
      className="flex max-h-48 flex-col gap-1.5 overflow-y-auto rounded-lg border border-app p-3 text-sm">
      {value.length === 0 && <p className="text-muted">{emptyLabel}</p>}
      {[...options, ...unknown.map((id) => ({ id, label: id }))].map((o) => (
        <label key={o.id} className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={value.includes(o.id)}
            onChange={(e) =>
              onChange(e.target.checked ? [...value, o.id] : value.filter((id) => id !== o.id))
            }
          />
          {o.label}
        </label>
      ))}
    </div>
  );
}

export function CategorySelect(props: PickerProps) {
  const { data } = useAsync<Category[]>(() => api.get<Category[]>(endpoints.products.categories), []);
  return <OptionSelect {...props} options={(data ?? []).map((c) => ({ id: c.id, label: c.name }))} />;
}

export function DepotSelect(props: PickerProps) {
  const { data } = useAsync<DepotAdmin[]>(() => fetchAllDepots(), []);
  return <OptionSelect {...props} options={(data ?? []).map((d) => ({ id: d.id, label: d.name }))} />;
}
