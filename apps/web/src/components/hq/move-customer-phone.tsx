'use client';

import { useState } from 'react';

import { useConfirm } from '@/components/confirm';
import { useToast } from '@/components/toast';
import { Button, Field, FormError, Input } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { useT } from '@/lib/locale-context';
import type { Customer } from '@/lib/types';

/**
 * F-002. The way back in for a customer whose old number is dead: they cannot get the code sent there,
 * so a super admin who has checked who they are moves the number (owner decision 28 Dec 2026). The server
 * signs every phone out, records who did it and refuses anybody else.
 */
export function MoveCustomerPhone({ customer, onMoved }: { customer: Customer; onMoved: (phone: string) => void }) {
  const { t } = useT();
  const { toast } = useToast();
  const { confirm } = useConfirm();
  const [open, setOpen] = useState(false);
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = customer.fullName || customer.phone;

  // stale-write-ok: `seenPhone` is the version here. The server refuses once the account has another number.
  const move = (closeUnusedCustomer?: true) =>
    api.patch<Customer>(
      endpoints.auth.moveCustomerPhone(customer.id),
      { phone: phone.trim(), seenPhone: customer.phone, closeUnusedCustomer },
      true,
    );

  /** The number is on an account nobody ever used, often the same person signing up again. Whose, first. */
  async function moveOntoUnused(): Promise<Customer | null> {
    const other = await api
      .get<Customer>(endpoints.auth.customerLookup(phone.trim()), true)
      .catch(() => null);
    const agreed = await confirm({
      title: t('hqFix.customers.moveUnusedTitle'),
      message: t('hqFix.customers.moveUnusedBody', { other: other?.fullName || t('hqFix.customers.moveNoName') }),
      confirmLabel: t('hqFix.customers.moveUnusedConfirm'),
      tone: 'danger',
    });
    return agreed ? move(true) : null;
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const sure = await confirm({
        title: t('hqFix.customers.movePhone'),
        message: t('hqFix.customers.moveConfirm', { name, from: customer.phone, to: phone.trim() }),
        confirmLabel: t('hqFix.customers.moveSave'),
        tone: 'danger',
      });
      if (!sure) return;
      const moved = await move().catch((err: unknown) => {
        if (err instanceof ApiError && err.code === 'AUTH_PHONE_UNUSED_CUSTOMER') return moveOntoUnused();
        throw err;
      });
      if (!moved) return;
      toast(t('hqFix.customers.moveDone', { name }), 'success');
      setOpen(false);
      setPhone('');
      onMoved(moved.phone);
    } catch (err) {
      const taken = err instanceof ApiError && err.code === 'AUTH_PHONE_TAKEN';
      setError(
        taken ? t('hqFix.customers.moveTaken') : err instanceof ApiError ? err.message : t('hqFix.customers.moveFailed'),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3 border-t border-app pt-3">
      <Button
        variant="secondary"
        className="self-start"
        aria-expanded={open}
        disabled={busy}
        onClick={() => {
          setOpen((v) => !v);
          setError(null);
        }}
      >
        {t('hqFix.customers.movePhone')}
      </Button>
      {open && (
        <form onSubmit={submit} className="flex flex-col gap-3">
          <p className="text-sm text-muted">{t('hqFix.customers.moveHelp')}</p>
          <Field label={t('hqFix.customers.moveNew')} htmlFor="move-phone">
            <Input
              id="move-phone"
              type="tel"
              inputMode="tel"
              autoComplete="off"
              maxLength={20}
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="0812…"
            />
          </Field>
          <FormError message={error} />
          <Button type="submit" className="self-start" loading={busy} disabled={!phone.trim()}>
            {t('hqFix.customers.moveSave')}
          </Button>
        </form>
      )}
    </div>
  );
}
