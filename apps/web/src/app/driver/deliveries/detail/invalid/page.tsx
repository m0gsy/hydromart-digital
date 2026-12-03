'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ArrowLeft, XCircle } from '@phosphor-icons/react';

import { CashReturnedAsk } from '@/components/driver/cash-returned-ask';
import { DriverShell } from '@/components/driver/driver-shell';
import { Button, Card, Field, FormError, Input } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { useBack } from '@/lib/use-back';
import { endpoints } from '@/lib/endpoints';
import { useAsync } from '@/lib/use-async';
import type { Delivery } from '@/lib/types';
import { useT } from '@/lib/locale-context';
import { useQueryParam } from '@/lib/use-query-param';

const REASON_MAX = 200;

function InvalidOrder() {
  const router = useRouter();
  const back = useBack();
  const { t } = useT();
  const id = useQueryParam('id');
  const [reason, setReason] = useState('');
  /*
   * CA-4-03: whether this courier is holding the order's cash is the SERVER's answer, not
   * a guess from `codAmount` — that column says cash should be collected here, never that
   * it was. Read here so the question below appears only when there is real money at stake.
   */
  const delivery = useAsync<Delivery>(
    () => api.get<Delivery>(endpoints.deliveries.driver.get(id), true),
    [id],
  );
  const [cashReturned, setCashReturned] = useState<boolean | null>(null);
  const mustAnswerCash = Boolean(delivery.data?.cashHeld);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    const text = reason.trim();
    if (!text) return;
    setBusy(true);
    setError(null);
    try {
      // Online only: the reason is typed text and the cash answer must reach the server once.
      await api.patch(
        endpoints.deliveries.driver.invalidOrder(id),
        { reason: text, cashReturned: cashReturned ?? false },
        true,
      );
      router.replace('/driver');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t('driver.invalidOrder.error'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 px-4 py-5">
      <header className="flex items-center gap-3">
        <button type="button" onClick={back} className="flex size-11 items-center justify-center rounded-xl border border-[color:var(--border)]">
          <ArrowLeft size={18} />
        </button>
        <div className="text-sm font-extrabold">{t('driver.invalidOrder.title')}</div>
      </header>

      <Card className="space-y-4 p-4">
        <p className="text-sm text-[color:var(--text-muted)]">{t('driver.invalidOrder.intro')}</p>
        <Field label={t('driver.invalidOrder.reasonLabel')} htmlFor="reason">
          <Input id="reason" maxLength={REASON_MAX} placeholder={t('driver.invalidOrder.reasonPlaceholder')} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </Card>

      {mustAnswerCash && (
        <CashReturnedAsk
          amount={delivery.data?.codAmount}
          value={cashReturned}
          onChange={setCashReturned}
        />
      )}

      <FormError message={error} />

      <Button loading={busy} disabled={!reason.trim() || (mustAnswerCash && cashReturned === null)} className="flex w-full items-center justify-center gap-2" onClick={submit}>
        <XCircle size={19} weight="fill" />
        {t('driver.invalidOrder.submit')}
      </Button>
    </div>
  );
}

export default function InvalidOrderPage() {
  return (
    <DriverShell nav={false}>
      <InvalidOrder />
    </DriverShell>
  );
}
