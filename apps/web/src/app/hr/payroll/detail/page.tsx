'use client';

import { useState } from 'react';
import { useT } from '@/lib/locale-context';
import { WarningCircle } from '@phosphor-icons/react';

import { useConfirm } from '@/components/confirm';
import { PayrollShareEditor } from '@/components/hr/payroll-share-editor';
import { useToast } from '@/components/toast';
import { EntityLink } from '@/components/entity-link';
import { HrBack } from '@/components/hr/hr-back';
import { Badge, Button, Card, ErrorState, Money, SectionHeader, Skeleton } from '@/components/ui';
import { useAuth } from '@/lib/auth-context';
import { useDepot } from '@/lib/depot-context';
import { api, ApiError, getBlob } from '@/lib/api';
import { downloadBlob } from '@/lib/csv';
import { endpoints } from '@/lib/endpoints';
import { formatIDR } from '@/lib/format';
import { monthName } from '@/lib/partner-bills';
import { PAYROLL_STATUS_LABEL, fmtDate, type Payroll, type PayrollStatus } from '@/lib/hr';
import { entityHref } from '@/lib/entity-href';
import { canManageHr, canRunPayroll } from '@/lib/roles';
import { canOpenRoute } from '@/lib/route-access';
import { useAsync } from '@/lib/use-async';
import { useQueryParam } from '@/lib/use-query-param';

const TONE: Record<PayrollStatus, 'neutral' | 'success' | 'brand'> = {
  DRAFT: 'neutral',
  APPROVED: 'brand',
  PAID: 'success',
};

/** The slip's month as the attendance filter's two dates: `YYYY-MM-01` to its last day. */
function monthDays(period: string): { from: string; to: string } {
  const [y, m] = period.split('-').map(Number);
  // tz-ok: calendar arithmetic on the slip's own YYYY-MM; no instant is read
  const last = new Date(Date.UTC(y!, m!, 0)).getUTCDate();
  return { from: `${period}-01`, to: `${period}-${String(last).padStart(2, '0')}` };
}

export default function PayrollDetailPage() {
  const { t, locale } = useT();
  const id = useQueryParam('id');
  const { customer } = useAuth();
  const { depots } = useDepot();
  const { toast } = useToast();
  const { confirm } = useConfirm();
  const [busy, setBusy] = useState(false);
  const [revokeReason, setRevokeReason] = useState('');

  const { data, error, loading, reload } = useAsync<Payroll>(
    () => api.get<Payroll>(endpoints.hr.payrollById(id), true),
    [id],
  );

  /*
   * CA-1-11 — both buttons below move real money and neither asked. "Setujui" freezes a
   * payroll run somebody may still be correcting; "Tandai Dibayar" says the transfers
   * left the bank. Neither has an undo on this screen, and the two sit side by side in
   * the same place, so a mis-tap on a phone is one pixel of travel from the right button.
   */
  async function act(
    path: string,
    ok: string,
    question: string,
    confirmLabel: string,
    body?: unknown,
  ) {
    if (!(await confirm({ title: confirmLabel, message: question, tone: 'primary', confirmLabel })))
      return;
    setBusy(true);
    try {
      await api.post(path, body, true);
      toast(ok);
      reload();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'STALE_WRITE') {
        // HR-3: the slip changed after this screen loaded it. Showing it again IS the answer: what
        // was about to be approved is no longer what was on screen.
        toast(t('hrFix.payrollDetail.approveStale'), 'error');
        reload();
      } else {
        toast(e instanceof ApiError ? e.message : t('hrFix.payrollDetail.failed'), 'error');
      }
    } finally {
      setBusy(false);
    }
  }

  // SUPER_ADMIN only, and only while APPROVED. The reason travels to the audit log.
  async function unapprove() {
    const reason = revokeReason.trim();
    if (!reason) return;
    setBusy(true);
    try {
      await api.post(endpoints.hr.unapprovePayroll(id), { reason }, true);
      toast(t('hrFix.payrollDetail.unapproved'));
      setRevokeReason('');
      reload();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : t('hrFix.payrollDetail.failed'), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function downloadSlip() {
    try {
      // Named for the person and the month, never the slip id; no character a file name refuses.
      const who = (data?.employeeName ?? 'karyawan').replace(/[\\/:*?"<>|\s]+/g, '-');
      downloadBlob(`slip-gaji-${data?.periodMonth ?? ''}-${who}.pdf`, await getBlob(endpoints.hr.payrollSlip(id)));
    } catch (e) {
      toast(e instanceof Error ? e.message : t('hrFix.payrollDetail.downloadFailed'), 'error');
    }
  }

  if (loading) return <Skeleton className="mx-auto h-96 max-w-2xl" />;
  if (error)
    return (
      <div className="mx-auto max-w-2xl space-y-3">
        <HrBack href="/hr/payroll" label={t('hrFix.common.back')} />
        <ErrorState message={error} onRetry={reload} />
      </div>
    );
  const p = data!;
  const canRun = canRunPayroll(customer?.role);
  const pendingHref = `/hr/attendance?${new URLSearchParams({ employeeId: p.employeeId, ...monthDays(p.periodMonth) })}`;
  const ptkpHref = `/hr/employees/detail/edit?id=${encodeURIComponent(p.employeeId)}`;


  return (
    <div className="mx-auto max-w-2xl space-y-5">
      {/* PG-01: the slip named nobody, and the Approve / Mark paid buttons below act on
          real money. The name is the title now; the period is the subtitle it always was. */}
      <HrBack href="/hr/payroll" label={t('hrFix.common.back')} />
      <SectionHeader
        title={
          <EntityLink href={entityHref('employee', p.employeeName ? p.employeeId : null, 'hq', customer?.role)}>
            {p.employeeName ?? t('hrFix.payroll.unnamedEmployee')}
          </EntityLink>
        }
        subtitle={`${t('hrFix.myPayrollDetail.slipTitle', { period: monthName(p.periodMonth, locale) })} · ${t('hrFix.payrollDetail.presentDays', { days: p.presentDays })}`}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={downloadSlip}>
              {t('hrFix.payrollDetail.downloadPdf')}
            </Button>
            <Badge tone={TONE[p.status]}>{t(PAYROLL_STATUS_LABEL[p.status])}</Badge>
          </div>
        }
      />

      <Card className="p-5">
        <table className="w-full text-sm">
          <tbody className="divide-y divide-[color:var(--border)]">
            {(p.items ?? []).map((it) => (
              <tr key={it.id}>
                <td className="py-2">{it.label}</td>
                <td
                  className={`py-2 text-right tabular-nums ${it.kind === 'DEDUCTION' ? 'text-[color:var(--danger)]' : ''}`}
                >
                  {it.kind === 'DEDUCTION' ? '−' : ''}
                  <Money amount={Math.abs(Number(it.amount))} />
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-app font-bold">
              <td className="pt-3">{t('hrFix.payrollDetail.netPay')}</td>
              <td className="pt-3 text-right">
                <Money amount={Number(p.net)} />
              </td>
            </tr>
            {(p.pph21NotWithheld ?? 0) > 0 && (
              <tr>
                {/* HR-7: tax the pay could not carry is not lost; December collects it. */}
                <td colSpan={2} className="pt-2 text-xs text-muted">
                  {t(
                    p.periodMonth.endsWith('-12')
                      ? 'hrFix.payrollDetail.pph21NotWithheldDecember'
                      : 'hrFix.payrollDetail.pph21NotWithheld',
                    { amount: formatIDR(p.pph21NotWithheld ?? 0) },
                  )}
                </td>
              </tr>
            )}
          </tfoot>
        </table>
      </Card>

      {(p.shares ?? []).length > 1 && (
        <Card className="space-y-2 p-4">
          <h2 className="text-sm font-semibold">{t('hrFix.payrollDetail.allocation')}</h2>
          <p className="text-xs text-muted">{t('hrFix.payrollDetail.allocationHint')}</p>
          <ul className="divide-y divide-[color:var(--border)] text-sm">
            {(p.shares ?? []).map((sh) => (
              <li key={sh.depotId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span className="font-medium">
                  {depots.find((d) => d.id === sh.depotId)?.name ?? t('hrFix.payrollDetail.otherDepot')}
                  <span className="text-muted"> · {t('hrFix.payrollDetail.allocationDays', { days: sh.days })}</span>
                </span>
                <Money amount={sh.net} className="font-bold" />
              </li>
            ))}
          </ul>
        </Card>
      )}

      {canRun && customer?.role !== 'FRANCHISE_OWNER' && p.status !== 'PAID' && (p.shares ?? []).length > 0 && (
        <PayrollShareEditor key={`${p.id}-${p.status}`} payroll={p} onSaved={reload} />
      )}

      {/*
        * CA-1-56 — `grid-cols-3` at every width. Three money cards side by side on a 360pt
        * phone leave about 100pt each, and "Rp 4.250.000" does not fit in 100pt: the
        * figures wrapped mid-number or clipped. Two columns on a phone, three from `sm:`.
        */}
      <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
        <Card className="p-3">
          <p className="text-muted">Gross</p>
          <Money amount={Number(p.gross)} className="font-bold" />
        </Card>
        <Card className="p-3">
          <p className="text-muted">Bonus</p>
          <Money amount={Number(p.totalBonus)} className="font-bold" />
        </Card>
        <Card className="p-3">
          <p className="text-muted">{t('hrFix.payrollDetail.deduction')}</p>
          <Money amount={Number(p.totalDeduction)} className="font-bold" />
        </Card>
      </div>

      {/*
        * CA-1-69 — `approvedAt` and `paidAt` are on the record and were rendered nowhere.
        *
        * The status badge says PAID; it does not say WHEN, or by whose approval it got
        * there. On the one screen where somebody answers "has this month been paid yet",
        * the two dates that answer it were in the response and off the page.
        */}
      {(p.approvedAt || p.paidAt) && (
        <Card className="grid grid-cols-1 gap-2 p-4 text-sm sm:grid-cols-2">
          {p.approvedAt && (
            <div>
              <p className="text-muted">{t('hrFix.payrollDetail.approvedAt')}</p>
              <p className="font-semibold tabular-nums">{fmtDate(p.approvedAt)}</p>
            </div>
          )}
          {p.paidAt && (
            <div>
              <p className="text-muted">{t('hrFix.payrollDetail.paidAt')}</p>
              <p className="font-semibold tabular-nums">{fmtDate(p.paidAt)}</p>
            </div>
          )}
        </Card>
      )}

      {/*
        CA-1-42: what is about to be locked, said out loud.
        Owner decision 2026-09-04 is pay-on-time-and-correct-next-month, so this warns
        rather than blocks — a whole depot's wages must not wait on one attendance queue.
        The direction of the error is worth stating: a PENDING day escapes the absence
        deduction for a monthly employee and is simply not paid for a daily one.
      */}
      {p.status === 'DRAFT' && (p.pendingDays ?? 0) > 0 && (
        <Card className="flex items-start gap-2.5 border-[color:var(--warning)] p-4">
          <WarningCircle
            size={18}
            weight="fill"
            className="mt-0.5 flex-shrink-0 text-[color:var(--warning)]"
          />
            <p className="text-sm">
              {/* PR-2b: the warning opens the very days it counts. */}
              <EntityLink href={canOpenRoute(pendingHref, customer?.role) ? pendingHref : null}>
                {t('hrFix.payrollDetail.pendingWarning', { n: p.pendingDays ?? 0 })}
              </EntityLink>
            </p>
        </Card>
      )}

      {/* HR-11: PPh 21 is 0 because the PTKP status is missing, not because nothing is owed. */}
      {p.status === 'DRAFT' && p.ptkpMissing && (
        <Card className="flex items-start gap-2.5 border-[color:var(--warning)] p-4">
          <WarningCircle
            size={18}
            weight="fill"
            className="mt-0.5 flex-shrink-0 text-[color:var(--warning)]"
          />
            <p className="text-sm">
              {/* The PTKP status is set on the employee's form, which only HR admins may edit. */}
              <EntityLink
                href={canManageHr(customer?.role) && canOpenRoute(ptkpHref, customer?.role) ? ptkpHref : null}
              >
                {t('hrFix.payrollDetail.ptkpMissing')}
              </EntityLink>
            </p>
        </Card>
      )}

      {/* HR-05: December reconciles against approved months only; say which are missing. */}
      {p.status === 'DRAFT' && (p.unapprovedEarlierMonths ?? 0) > 0 && (
        <Card className="flex items-start gap-2.5 border-[color:var(--warning)] p-4">
          <WarningCircle
            size={18}
            weight="fill"
            className="mt-0.5 flex-shrink-0 text-[color:var(--warning)]"
          />
          <p className="text-sm">
            {t('hrFix.payrollDetail.decemberWarning', { n: p.unapprovedEarlierMonths ?? 0 })}
          </p>
        </Card>
      )}

      {canRun && (
        <div className="flex gap-3">
          {p.status === 'DRAFT' && (
            <Button
              variant="secondary"
              onClick={() =>
                act(
                  endpoints.hr.regeneratePayroll(id),
                  t('hrFix.payrollDetail.regenerated'),
                  t('hrFix.payrollDetail.regenerateConfirm'),
                  t('hrFix.payrollDetail.regenerate'),
                )
              }
              loading={busy}
            >
              {t('hrFix.payrollDetail.regenerate')}
            </Button>
          )}
          {p.status === 'DRAFT' && (
            <Button
              onClick={() =>
                act(
                  endpoints.hr.approvePayroll(id),
                  t('hrFix.payrollDetail.approved'),
                  (p.pendingDays ?? 0) > 0
                    ? t('hrFix.payrollDetail.approveConfirmPending', {
                        net: formatIDR(Number(p.net)),
                        n: p.pendingDays ?? 0,
                      })
                    : t('hrFix.payrollDetail.approveConfirm', { net: formatIDR(Number(p.net)) }),
                  t('hrFix.payrollDetail.approve'),
                  // HR-3: approve what is on screen, not whatever the slip has become since.
                  { seenUpdatedAt: p.updatedAt },
                )
              }
              loading={busy}
            >
              {t('hrFix.payrollDetail.approve')}
            </Button>
          )}
          {p.status === 'APPROVED' && customer?.role === 'SUPER_ADMIN' && (
            <div className="flex flex-1 flex-wrap items-center gap-2">
              <input
                value={revokeReason}
                onChange={(e) => setRevokeReason(e.target.value)}
                placeholder={t('hrFix.payrollDetail.unapproveReason')}
                aria-label={t('hrFix.payrollDetail.unapproveReason')}
                className="min-w-[200px] flex-1 rounded-xl border border-app bg-transparent px-3 py-2 text-sm"
              />
              <Button
                variant="secondary"
                onClick={unapprove}
                loading={busy}
                disabled={revokeReason.trim().length < 3}
              >
                {t('hrFix.payrollDetail.unapprove')}
              </Button>
            </div>
          )}
          {p.status === 'APPROVED' && (
            <Button
              onClick={() =>
                act(
                  endpoints.hr.payPayroll(id),
                  t('hrFix.payrollDetail.markedPaid'),
                  t('hrFix.payrollDetail.markPaidConfirm', { net: formatIDR(Number(p.net)) }),
                  t('hrFix.payrollDetail.markPaid'),
                )
              }
              loading={busy}
            >
              {t('hrFix.payrollDetail.markPaid')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
