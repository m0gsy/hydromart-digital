'use client';

import { useState } from 'react';

import { EmployeeSelect } from '@/components/hr/employee-select';
import { useConfirm } from '@/components/confirm';
import { useToast } from '@/components/toast';
import { useT } from '@/lib/locale-context';
import { Button, Card, Input, LinkButton, Money, SectionHeader } from '@/components/ui';
import { useAuth } from '@/lib/auth-context';
import { api, ApiError } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import {
  BONUS_TYPE_LABEL,
  BONUS_TYPES,
  DEDUCTION_TYPE_LABEL,
  DEDUCTION_TYPES,
  currentPeriod,
  fmtDate,
  type Bonus,
  type Deduction,
} from '@/lib/hr';
import { canManageHr } from '@/lib/roles';

type Kind = 'bonus' | 'deduction';

export default function AdjustmentsPage() {
  const { customer } = useAuth();
  const { toast } = useToast();
  const { askReason } = useConfirm();
  const { t } = useT();
  const isAdmin = canManageHr(customer?.role);

  const [employeeId, setEmployeeId] = useState('');
  const [period, setPeriod] = useState(currentPeriod());
  const [bonuses, setBonuses] = useState<Bonus[]>([]);
  const [deductions, setDeductions] = useState<Deduction[]>([]);
  const [loaded, setLoaded] = useState(false);

  const [kind, setKind] = useState<Kind>('bonus');
  const [type, setType] = useState<string>('MANUAL');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  async function load() {
    if (!employeeId) {
      toast(t('hrFix.adjustments.fillEmployeeId'), 'error');
      return;
    }
    try {
      const [b, d] = await Promise.all([
        api.get<Bonus[]>(endpoints.hr.bonuses(employeeId, period), true),
        api.get<Deduction[]>(endpoints.hr.deductions(employeeId, period), true),
      ]);
      setBonuses(b);
      setDeductions(d);
      setLoaded(true);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : t('hrFix.adjustments.loadFailed'), 'error');
    }
  }

  async function add() {
    const amt = Number(amount);
    if (!(amt > 0)) {
      toast(t('hrFix.adjustments.amountPositive'), 'error');
      return;
    }
    setBusy(true);
    try {
      const path = kind === 'bonus' ? endpoints.hr.createBonus : endpoints.hr.createDeduction;
      await api.post(
        path,
        { employeeId, type, amount: amt, periodMonth: period, note: note || undefined },
        true,
      );
      toast(
        kind === 'bonus'
          ? t('hrFix.adjustments.bonusAdded')
          : t('hrFix.adjustments.deductionAdded'),
      );
      setAmount('');
      setNote('');
      load();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : t('hrFix.adjustments.saveFailed'), 'error');
    } finally {
      setBusy(false);
    }
  }

  const types = kind === 'bonus' ? BONUS_TYPES : DEDUCTION_TYPES;
  // `Record<string, string>` would index to `string | undefined` under
  // noUncheckedIndexedAccess; the two maps are exhaustive over their own unions, so the
  // lookup is done through a helper that falls back to the raw value rather than crashing
  // on a type the server adds before the web does.
  const typeLabel = (ty: string): string =>
    (kind === 'bonus' ? BONUS_TYPE_LABEL : DEDUCTION_TYPE_LABEL)[
      ty as keyof typeof BONUS_TYPE_LABEL & keyof typeof DEDUCTION_TYPE_LABEL
    ] ?? ty;

  /*
   * CA-1-09 — undo a typo.
   *
   * Deleting is not editing: an adjustment that has already entered an APPROVED payroll is
   * refused by the server, so this is only ever the "typed it wrong a minute ago" path.
   * Behind `askReason` because the money moves either way and the reason is what the next
   * person reads on the audit row.
   */
  const removeAdjustment = async (row: { id: string }, which: Kind) => {
    const reason = await askReason({
      title: t('hrFix.adjustments.remove'),
      message: t('hrFix.adjustments.removeConfirm'),
      label: t('hrFix.adjustments.note'),
      tone: 'danger',
    });
    if (reason === null) return;
    setBusy(true);
    try {
      const path =
        which === 'bonus' ? endpoints.hr.deleteBonus(row.id) : endpoints.hr.deleteDeduction(row.id);
      await api.del(path, true);
      await load();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : t('hrFix.adjustments.removeError'), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <SectionHeader
        title={t('hrFix.adjustments.title')}
        subtitle={t('hrFix.adjustments.subtitle')}
        action={
          isAdmin ? (
            <LinkButton href="/hr/adjustments/import" variant="secondary">
              {t('hrFix.adjustments.importDeductions')}
            </LinkButton>
          ) : undefined
        }
      />

      <Card className="flex flex-wrap items-end gap-3 p-4">
        {/* G-1: was `placeholder={t('hrFix.adjustments.employeeIdHint')}` — a human being asked to paste a UUID. */}
        <EmployeeSelect value={employeeId} onChange={setEmployeeId} className="w-64" />
        <label className="text-sm">
          {t('hrFix.adjustments.period')}
          <Input type="month" value={period} onChange={(e) => setPeriod(e.target.value)} />
        </label>
        <Button variant="secondary" onClick={load}>
          {t('hrFix.adjustments.load')}
        </Button>
      </Card>

      {loaded && (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Card className="p-4">
              <h3 className="mb-2 font-bold text-[color:var(--success)]">{t('hrFix.adjustments.bonus')}</h3>
              {bonuses.length === 0 ? (
                <p className="text-sm text-muted">—</p>
              ) : (
                bonuses.map((b) => (
                  <div key={b.id} className="flex justify-between py-1 text-sm">
                    <span>
                      {t(BONUS_TYPE_LABEL[b.type])}
                      {b.note ? ` · ${b.note}` : ''}{' '}
                      <span className="text-muted">· {fmtDate(b.createdAt)}</span>
                    </span>
                    <span className="flex items-center">
                      <Money amount={Number(b.amount)} />
                      {isAdmin && (
                        <button
                          type="button"
                          onClick={() => void removeAdjustment(b, 'bonus')}
                          disabled={busy}
                          className="ml-2 rounded-lg border border-app px-2 py-1 text-xs font-bold text-[color:var(--danger)]"
                        >
                          {t('hrFix.adjustments.remove')}
                        </button>
                      )}
                    </span>
                  </div>
                ))
              )}
            </Card>
            <Card className="p-4">
              <h3 className="mb-2 font-bold text-[color:var(--danger)]">{t('hrFix.adjustments.deduction')}</h3>
              {deductions.length === 0 ? (
                <p className="text-sm text-muted">—</p>
              ) : (
                deductions.map((d) => (
                  <div key={d.id} className="flex justify-between py-1 text-sm">
                    <span>
                      {t(DEDUCTION_TYPE_LABEL[d.type])}
                      {d.note ? ` · ${d.note}` : ''}{' '}
                      <span className="text-muted">· {fmtDate(d.createdAt)}</span>
                    </span>
                    <span className="flex items-center">
                      <Money amount={Number(d.amount)} />
                      {isAdmin && (
                        <button
                          type="button"
                          onClick={() => void removeAdjustment(d, 'deduction')}
                          disabled={busy}
                          className="ml-2 rounded-lg border border-app px-2 py-1 text-xs font-bold text-[color:var(--danger)]"
                        >
                          {t('hrFix.adjustments.remove')}
                        </button>
                      )}
                    </span>
                  </div>
                ))
              )}
            </Card>
          </div>

          {isAdmin && (
            <Card className="space-y-3 p-4">
              <h3 className="font-bold">{t('hrFix.adjustments.add')}</h3>
              <div className="flex flex-wrap items-end gap-3">
                <label className="text-sm">
                  {t('hrFix.adjustments.kindLabel')}
                  <select
                    value={kind}
                    onChange={(e) => {
                      setKind(e.target.value as Kind);
                      setType(e.target.value === 'bonus' ? 'MANUAL' : 'MANUAL');
                    }}
                    className="surface-elevated block rounded-lg border border-app px-3 py-2.5 text-sm"
                  >
                    <option value="bonus">{t('hrFix.adjustments.bonus')}</option>
                    <option value="deduction">{t('hrFix.adjustments.deduction')}</option>
                  </select>
                </label>
                <label className="text-sm">
                  {t('hrFix.adjustments.type')}
                  <select
                    value={type}
                    onChange={(e) => setType(e.target.value)}
                    className="surface-elevated block rounded-lg border border-app px-3 py-2.5 text-sm"
                  >
                    {/*
                      * CA-1-59, the half the first pass missed. The list rows below were
                      * translated; this picker was not, and the reason is a shadow: the
                      * map parameter was named `t`, hiding the translator from `useT()`.
                      * The metric select on the sibling screen is translated and differs
                      * in nothing else, which is what made the shadow easy to miss.
                      */}
                    {types.map((ty) => (
                      <option key={ty} value={ty}>
                        {t(typeLabel(ty))}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-sm">
                  {t('hrFix.adjustments.amount')}
                  <Input
                    type="number"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    className="w-32"
                  />
                </label>
                <label className="text-sm">
                  {t('hrFix.adjustments.note')}
                  <Input value={note} onChange={(e) => setNote(e.target.value)} className="w-40" />
                </label>
                <Button onClick={add} loading={busy}>
                  {t('hrFix.adjustments.save')}
                </Button>
              </div>
            </Card>
          )}
          {/* This line used to stamp TODAY on rows that were entered weeks ago — every
              adjustment carries its own createdAt, and it is now shown on the row. */}
          <p className="text-xs text-muted">{t('hrFix.adjustments.entersPayroll')}</p>
        </>
      )}
    </div>
  );
}
