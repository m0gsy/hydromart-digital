'use client';

import { useRef, useState } from 'react';
import { useT } from '@/lib/locale-context';
import { useBack } from '@/lib/use-back';
import { ArrowLeft, Receipt } from '@phosphor-icons/react';

import { DriverShell } from '@/components/driver/driver-shell';
import { Button, Card, CenterState, ErrorState, Field, FormError, Input, Money, Skeleton } from '@/components/ui';
import { api, ApiError, uploadFile } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { useAuth } from '@/lib/auth-context';
import { useAsync } from '@/lib/use-async';
import { formatIDR } from '@/lib/format';
import { compressImage } from '@/lib/image';
import type { ExpenseCategory, ExpenseClaim, ExpenseClaimStatus, Page } from '@/lib/types';

const WHEN = new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

// Dictionary KEYS, not copy: these are module constants and a hook cannot be called
// here. Every call site below resolves them with t().
const CATEGORIES: { value: ExpenseCategory; label: string }[] = [
  { value: 'FUEL', label: 'hrFix.expenses.fuel' },
  { value: 'PARKING_TOLL', label: 'hrFix.expenses.parking' },
  { value: 'VEHICLE_REPAIR', label: 'hrFix.expenses.service' },
  { value: 'OTHER', label: 'hrFix.expenses.other' },
];
const CATEGORY_LABEL = Object.fromEntries(CATEGORIES.map((c) => [c.value, c.label])) as Record<ExpenseCategory, string>;

const STATUS: Record<ExpenseClaimStatus, { label: string; tone: string }> = {
  PENDING: { label: 'hrFix.expenses.pending', tone: 'text-amber-600' },
  APPROVED: { label: 'hrFix.expenses.approved', tone: 'text-green-600' },
  REJECTED: { label: 'hrFix.expenses.rejected', tone: 'text-red-600' },
};

function Expenses() {
  const { t } = useT();
  const back = useBack();
  const { customer } = useAuth();
  const depotId = customer?.assignedDepotId ?? null;

  const load = useAsync<Page<ExpenseClaim>>(
    () => api.get(endpoints.courierPayout.expenses, true),
    [],
  );
  // CA-4-21: dashed until it lands. A promise with a made-up number in it is the bug this
  // row is about, and `getCached` because a threshold changes when someone edits a setting,
  // not while a courier fills in a form.
  const limit =
    useAsync<{ autoApproveMaxIdr: number }>(
      () => api.getCached(endpoints.courierPayout.expenseLimit, true),
      [],
    ).data?.autoApproveMaxIdr ?? null;

  const [category, setCategory] = useState<ExpenseCategory>('FUEL');
  const [amount, setAmount] = useState('');
  const [desc, setDesc] = useState('');
  const [receipt, setReceipt] = useState<File | null>(null);
  const receiptInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const want = Number(amount) || 0;

  const submit = async () => {
    // Owner decision 2027-01-02: no claim without a receipt. The server refuses one too.
    if (!receipt) return;
    setBusy(true);
    setError(null);
    try {
      /*
       * CA-4-21 + the auto-approve gate. The screen has always promised "small claims are
       * approved automatically", and the server has always required a receipt for that — and
       * there was no way to attach one. So the promise could not be kept, and the only thing
       * that COULD satisfy the server was a URL typed by hand, which is why payout-service
       * now only trusts a URL from this bucket.
       *
       * Same upload the incident and proof screens use — one storage path, one place where a
       * receipt can come from.
       */
      const blob = await compressImage(receipt);
      const { url: receiptUrl } = await uploadFile(
        endpoints.deliveries.driver.upload,
        new File([blob], 'receipt.jpg', { type: blob.type || 'image/jpeg' }),
      );
      await api.post(
        endpoints.courierPayout.expenses,
        { category, amount: want, description: desc.trim(), depotId: depotId ?? undefined, receiptUrl },
        true,
      );
      setAmount('');
      setDesc('');
      setReceipt(null);
      // The field keeps the old file's name otherwise, beside a button that waits for a new one.
      if (receiptInput.current) receiptInput.current.value = '';
      await load.reload();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t('hrFix.expenses.submitFailed'));
    } finally {
      setBusy(false);
    }
  };

  const claims = load.data?.items ?? [];

  return (
    <div className="space-y-3 px-4 py-5">
      <header className="flex items-center gap-3">
        <button type="button" onClick={back} className="flex size-11 items-center justify-center rounded-xl border border-[color:var(--border)]">
          <ArrowLeft size={18} />
        </button>
        <div className="flex-1 text-sm font-extrabold">{t('hrFix.expenses.title')}</div>
      </header>

      <Card className="space-y-3 p-4">
        <Field label={t('hrFix.expenses.kind')}>
          <div className="grid grid-cols-2 gap-2">
            {CATEGORIES.map((c) => (
              <button
                key={c.value}
                type="button"
                onClick={() => setCategory(c.value)}
                className={`min-h-11 rounded-xl border p-2.5 text-sm font-bold ${
                  category === c.value
                    ? 'border-brand-600 bg-brand-50 text-brand-700'
                    : 'border-[color:var(--border)]'
                }`}
              >
                {t(c.label)}
              </button>
            ))}
          </div>
        </Field>
        <Field label={t('hrFix.expenses.amount')} htmlFor="amount">
          <Input
            id="amount"
            inputMode="numeric"
            placeholder="0"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9]/g, ''))}
          />
        </Field>
        <Field label={t('hrFix.expenses.note')} htmlFor="desc">
          <Input
            id="desc"
            placeholder={t('hrFix.expenses.noteHint')}
            value={desc}
            onChange={(e) => setDesc(e.target.value)}
            maxLength={280}
          />
        </Field>
        <Field label={t('hrFix.expenses.receipt')} htmlFor="receipt">
          <input
            ref={receiptInput}
            id="receipt"
            type="file"
            accept="image/*"
            capture="environment"
            onChange={(e) => setReceipt(e.target.files?.[0] ?? null)}
            className="block w-full text-sm"
          />
          <p className="mt-1 text-[11px] text-[color:var(--text-muted)]">
            {receipt ? t('hrFix.expenses.receiptPicked') : t('hrFix.expenses.receiptHint')}
          </p>
        </Field>
        <FormError message={error} />
        <Button loading={busy} disabled={want <= 0 || desc.trim() === '' || !receipt} className="w-full" onClick={submit}>
          {t('hrFix.expenses.submitClaim')}
        </Button>
        <p className="text-center text-[11px] text-[color:var(--text-muted)]">
          {/* CA-4-21: "small claims" said nothing about what small means, so a courier
              could not tell why one claim cleared instantly and the next waited on a
              manager. The figure is a per-depot setting, read from the server. */}
          {/* Owner decision 2026-12-30: an approved claim is paid in cash at the depot, and
              out of the box none is approved without a person (the limit is 0). */}
          {limit === null || limit <= 0
            ? t('hrFix.expenses.needsApproval')
            : t('hrFix.expenses.autoApprove', { amount: formatIDR(limit) })}
        </p>
      </Card>

      <div className="text-sm font-extrabold">{t('hrFix.expenses.history')}</div>
      {load.loading ? (
        <Skeleton className="h-24 w-full" />
      ) : load.error ? (
        <ErrorState message={load.error} onRetry={load.reload} />
      ) : claims.length === 0 ? (
        <CenterState icon={<Receipt size={32} />} title={t('hrFix.expenses.emptyTitle')}>
          {t('hrFix.expenses.emptyBody2')}
        </CenterState>
      ) : (
        <div className="flex flex-col gap-2">
          {claims.map((c) => (
            <Card key={c.id} className="flex items-center justify-between p-3.5">
              <div className="min-w-0">
                <div className="truncate text-sm font-bold">{t(CATEGORY_LABEL[c.category])}</div>
                <div className="truncate text-[12px] text-[color:var(--text-muted)]">{c.description}</div>
                <div className="text-[11px] tabular-nums text-[color:var(--text-muted)]">
                  {WHEN.format(new Date(c.createdAt))} · <span className={STATUS[c.status].tone}>{t(STATUS[c.status].label)}</span>
                </div>
                {/*
                  CA-4-24: the reason was already on the wire and never drawn.
                  `reviewNote` is required when a claim is rejected — the reviewer had to
                  type it — and the courier was told only "Ditolak". They could not tell a
                  missing receipt from a category that is not claimable, so the only way to
                  find out was to file it again and be refused again.
                */}
                {c.status === 'REJECTED' && c.reviewNote && (
                  <div className="mt-1 text-[11.5px] leading-snug text-[color:var(--danger)]">
                    {t('hrFix.expenses.rejectedReason', { reason: c.reviewNote })}
                  </div>
                )}
              </div>
              <Money amount={c.amount} className="shrink-0 text-sm font-extrabold" />
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}

export default function DriverExpensesPage() {
  return (
    <DriverShell nav={false}>
      <Expenses />
    </DriverShell>
  );
}
