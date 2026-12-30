'use client';

import { useState } from 'react';
import { useT } from '@/lib/locale-context';

import { useToast } from '@/components/toast';
import { Badge, Button, Card, Field, Input, LoadError, Money, Skeleton } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { currentPeriod, type LoanView } from '@/lib/hr';
import { monthName } from '@/lib/partner-bills';
import { useAsync } from '@/lib/use-async';

/** Employee loans / kasbon — auto-deducted from payroll. Shows computed remaining balance. */
export function EmployeeLoans({ employeeId, isAdmin }: { employeeId: string; isAdmin: boolean }) {
  const { t, locale } = useT();
  const { toast: notify } = useToast();
  const [principal, setPrincipal] = useState('');
  const [installment, setInstallment] = useState('');
  const [startPeriod, setStartPeriod] = useState(currentPeriod());
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const loans = useAsync<LoanView[]>(() => api.get<LoanView[]>(endpoints.hr.loans(employeeId), true), [employeeId]);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    const p = Number(principal);
    const inst = Number(installment);
    if (!(p > 0)) return setErr(t('hrFix.loans.principalPositive'));
    if (!(inst > 0)) return setErr(t('hrFix.loans.installmentPositive'));
    setSaving(true);
    try {
      await api.post(endpoints.hr.createLoan, { employeeId, principal: p, installmentAmount: inst, startPeriod, note: note.trim() || undefined }, true);
      notify(t('hrFix.loans.added'));
      setPrincipal(''); setInstallment(''); setNote('');
      loans.reload();
    } catch (e2) {
      setErr(e2 instanceof ApiError ? e2.message : 'Gagal menyimpan.');
    } finally {
      setSaving(false);
    }
  }

  async function stop(id: string) {
    try {
      await api.patch(endpoints.hr.deactivateLoan(id), {}, true);
      loans.reload();
    } catch {
      // `toast()` defaults to tone 'success' — a failure that says nothing about its tone
      // renders GREEN with a tick, which is the one thing a failed write must not look like.
      notify(t('hrFix.loans.stopFailed'), 'error');
    }
  }

  return (
    <Card className="space-y-4 p-5">
      <h2 className="text-sm font-semibold">{t('hrFix.loans.title')}</h2>
      {loans.loading ? <Skeleton className="h-16" /> : (
        <div className="divide-y divide-[color:var(--border)]">
          {/* "Belum ada pinjaman" is what payroll reads before deciding there is nothing
              to deduct this month. */}
          {loans.error ? (
            <LoadError onRetry={loans.reload} />
          ) : (
            (loans.data ?? []).length === 0 && <p className="text-sm text-muted">{t('hrFix.loans.empty')}</p>
          )}
          {(loans.data ?? []).map((l) => (
            <div key={l.id} className="flex flex-wrap items-center justify-between gap-3 py-3 sm:flex-nowrap">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-semibold"><Money amount={Number(l.principal)} /></span>
                  {/*
                    * CA-1-83 — the same three states as /hr/loans, in the same words and
                    * the same colours. This card had its own untranslated copy AND its own
                    * palette: settled read `neutral` here and `success` there, so one fact
                    * about one advance looked different depending on which screen an HR
                    * officer happened to open.
                    */}
                  <Badge tone={l.settled ? 'success' : l.active ? 'brand' : 'neutral'}>
                    {t(
                      l.settled
                        ? 'hrFix.loans.settled'
                        : l.active
                          ? 'hrFix.loans.running'
                          : 'hrFix.loans.stopped',
                    )}
                  </Badge>
                </div>
                <p className="text-sm text-muted">
                  {t('hrFix.loans.terms', { period: monthName(l.startPeriod, locale) })}{' '}
                  <Money amount={Number(l.installmentAmount)} /> · {t('hrFix.loans.remaining')}{' '}
                  <Money amount={l.remaining} />
                  {l.note ? ` · ${l.note}` : ''}
                </p>
              </div>
              {isAdmin && l.active && !l.settled && <Button variant="secondary" onClick={() => stop(l.id)}>{t('hrFix.loans.stop')}</Button>}
            </div>
          ))}
        </div>
      )}

      {isAdmin && (
        <form onSubmit={add} className="grid grid-cols-1 gap-3 border-t border-[color:var(--border)] pt-4 sm:grid-cols-2">
          <Field label={t('hrFix.loans.principal')}><Input type="number" value={principal} onChange={(e) => setPrincipal(e.target.value)} /></Field>
          <Field label={t('hrFix.loans.installment')}><Input type="number" value={installment} onChange={(e) => setInstallment(e.target.value)} /></Field>
          <Field label={t('hrFix.loans.startPeriod')}><Input type="month" value={startPeriod} onChange={(e) => setStartPeriod(e.target.value)} /></Field>
          <Field label={t('hrFix.loans.noteOpt')}><Input value={note} onChange={(e) => setNote(e.target.value)} /></Field>
          {err && <p className="col-span-full text-sm font-medium text-[color:var(--danger)]" role="alert">{err}</p>}
          <div className="col-span-full"><Button type="submit" loading={saving}>{t('hrFix.loans.add')}</Button></div>
        </form>
      )}
    </Card>
  );
}
