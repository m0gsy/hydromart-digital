'use client';

import Link from 'next/link';
import { useT } from '@/lib/locale-context';

import { EmployeeAllowances } from '@/components/hr/employee-allowances';
import { EmployeeAssets } from '@/components/hr/employee-assets';
import { EmployeeDocuments } from '@/components/hr/employee-documents';
import { EmployeeDepotAssignment } from '@/components/hr/employee-depot-assignment';
import { EmployeeLoans } from '@/components/hr/employee-loans';
import {
  Badge,
  Card,
  ErrorState,
  LinkButton,
  LoadError,
  Money,
  SectionHeader,
  Skeleton,
} from '@/components/ui';
import { useAuth } from '@/lib/auth-context';
import { useDepot } from '@/lib/depot-context';
import { api } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import {
  historyLabel,
  EMPLOYEE_STATUS_LABEL,
  EMPLOYMENT_STATUS_LABEL,
  GENDER_LABEL,
  PTKP_STATUS_LABEL,
  departmentLabel,
  fmtDate,
  historyValue,
  tenureLabel,
  type Department,
  type Employee,
  type EmploymentHistory,
  type HrPage,
  type ReadableContext,
} from '@/lib/hr';
import { can, canManageHr, mayEditEmployee } from '@/lib/roles';
import { useAsync } from '@/lib/use-async';
import { useQueryParam } from '@/lib/use-query-param';
import { HrBack } from '@/components/hr/hr-back';

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4 py-2 text-sm">
      <span className="text-muted">{label}</span>
      <span className="text-right font-medium">{value}</span>
    </div>
  );
}

/** One read each; kept as statements so the endpoint-contract check can read them. */
function fetchEmployee(id: string): Promise<Employee> {
  return api.get<Employee>(endpoints.hr.employee(id), true);
}
function employeeByAccount(account: string): Promise<HrPage<Employee>> {
  return api.get<HrPage<Employee>>(endpoints.hr.employees({ authSubjectId: account, pageSize: 1 }), true);
}

export default function EmployeeDetailPage() {
  const { t, locale } = useT();
  const { depots } = useDepot();
  const idParam = useQueryParam('id');
  // Flow PR-2a-ii: a courier's name elsewhere opens this by LOGIN (`?account=`): HR keys people
  // by employee id, the rest of the app knows a courier by their account.
  const account = useQueryParam('account');
  const byAccount = useAsync<HrPage<Employee> | null>(
    () => (idParam || !account ? Promise.resolve(null) : employeeByAccount(account)),
    [idParam, account],
  );
  const id = idParam || byAccount.data?.rows[0]?.id || '';
  const { customer } = useAuth();
  const mayReadPay = can('payrollRead', customer?.role);
  const isAdmin = canManageHr(customer?.role);

  const emp = useAsync<Employee | null>(() => (id ? fetchEmployee(id) : Promise.resolve(null)), [id]);
  const history = useAsync<EmploymentHistory[]>(
    () => (id ? api.get<EmploymentHistory[]>(endpoints.hr.employeeHistory(id), true) : Promise.resolve([])),
    [id],
  );
  const departments = useAsync<Department[]>(
    () => api.get<Department[]>(endpoints.hr.departments(), true),
    [],
  );

  // A login that could not be looked up is not a person without a record: say so, with retry.
  if (byAccount.error)
    return (
      <div className="mx-auto max-w-3xl space-y-3">
        <HrBack href="/hr/employees" label={t('hrFix.common.back')} />
        <ErrorState message={byAccount.error} onRetry={byAccount.reload} />
      </div>
    );
  // `emp` resolves null only for "no id yet"; a real id either loads or errors. Until the
  // record for the resolved id is in, this is still loading, not "not found".
  if (emp.loading || byAccount.loading || (id && !emp.data && !emp.error))
    return <Skeleton className="mx-auto h-96 max-w-3xl" />;
  if (!id)
    return (
      <div className="mx-auto max-w-3xl space-y-3">
        <HrBack href="/hr/employees" label={t('hrFix.common.back')} />
        <ErrorState message={t('hrFix.deliveryDetail.notFound')} />
      </div>
    );
  if (emp.error)
    return (
      <div className="mx-auto max-w-3xl space-y-3">
        <HrBack href="/hr/employees" label={t('hrFix.common.back')} />
        <ErrorState message={emp.error} onRetry={emp.reload} />
      </div>
    );
  const e = emp.data!;
  // The history holds what the columns held (depot uuids, role codes, bare rates): say them in words.
  const readable: ReadableContext = {
    t,
    locale,
    depotName: (depotId) => depots.find((d) => d.id === depotId)?.name ?? t('hrFix.common.depotUnnamed'),
  };

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <HrBack href="/hr/employees" label={t('hrFix.common.back')} />
      <SectionHeader
        title={e.fullName}
        subtitle={`${e.employeeCode} · ${e.position}`}
        action={
          mayEditEmployee(customer?.role, e) ? (
            <LinkButton href={`/hr/employees/detail/edit?id=${id}`} variant="secondary">
              Edit
            </LinkButton>
          ) : undefined
        }
      />
      <div className="flex flex-wrap gap-2">
        <Badge
          tone={e.status === 'ACTIVE' ? 'success' : e.status === 'RESIGNED' ? 'danger' : 'neutral'}
        >
          {t(EMPLOYEE_STATUS_LABEL[e.status])}
        </Badge>
        <Badge tone="brand">{t(EMPLOYMENT_STATUS_LABEL[e.employmentStatus])}</Badge>
      </div>

      <Card className="divide-y divide-[color:var(--border)] p-5">
        <Row label={t('hrFix.employeeDetail.phone')} value={e.phone} />
        <Row label={t('hrFix.employeeDetail.email')} value={e.email ?? '—'} />
        {/* departmentLabel() answers "Belum diatur" for an id it cannot resolve, so an
            unread list tells you this person has no department when they do. */}
        <Row
          label={t('hrFix.employeeDetail.department')}
          value={
            departments.error
              ? t('hrFix.employeeDetailExtra.unreadable')
              : departmentLabel(departments.data ?? [], e.departmentId, t)
          }
        />
        {/*
          * CA-1-63 — three facts this record carries and the screen never printed.
          *
          * `role` is the jabatan that decides what the person's login can do; `depotId` is
          * where they work, and the one thing every other HR screen scopes by; `exitDate`
          * is the day payroll stops counting them. All three were on the response, and the
          * detail page — the screen somebody opens to answer a question about one employee
          * — showed none of them.
          */}
        <Row
          label={t('hrFix.employeeDetail.role')}
          value={e.role ? t(`hq.roles.${e.role}`) : '—'}
        />
        <Row
          label={t('hrFix.employeeDetail.depot')}
          value={depots.find((d) => d.id === e.depotId)?.name ?? '—'}
        />
        <Row label={t('hrFix.employeeDetail.joinDate')} value={fmtDate(e.joinDate)} />
        {e.exitDate && (
          <Row label={t('hrFix.employeeDetail.exitDate')} value={fmtDate(e.exitDate)} />
        )}
        <Row label={t('hrFix.employeeDetail.tenure')} value={tenureLabel(e.joinDate, t)} />
        <Row
          label={t('hrFix.employeeDetail.salaryType')}
          value={t(`hrFix.map.salaryType.${e.salaryType}`)}
        />
        {/* Pay figures: payrollRead only. Without it the server sends no rate, and "Rp 0" would
            read as a real number. */}
        {mayReadPay && (
          <Row
            label={t('hrFix.employeeDetail.salaryAmount')}
            value={
              <Money amount={Number(e.salaryType === 'DAILY' ? e.dailyRate : e.monthlyRate) || 0} />
            }
          />
        )}
        <Row
          label={t('hrFix.employeeDetail.bank')}
          value={e.bankName ? `${e.bankName} · ${e.bankAccount ?? ''}` : '—'}
        />
        <Row
          label={t('hrFix.employeeDetail.emergency')}
          value={e.emergencyName ? `${e.emergencyName} · ${e.emergencyPhone ?? ''}` : '—'}
        />
        <Row label="NPWP" value={e.npwp ?? '—'} />
        <Row label={t('hrFix.employeeDetail.bpjsKes')} value={e.bpjsKes ?? '—'} />
        <Row label={t('hrFix.employeeDetail.bpjsTk')} value={e.bpjsTk ?? '—'} />
        <Row label={t('hrFix.employeeDetail.nik')} value={e.nik ?? '—'} />
        <Row
          label={t('hrFix.employeeDetail.birthDate')}
          value={e.birthDate ? fmtDate(e.birthDate) : '—'}
        />
        <Row
          label={t('hrFix.employeeDetail.gender')}
          value={e.gender ? t(GENDER_LABEL[e.gender]) : '—'}
        />
        <Row label={t('hrFix.employeeDetail.address')} value={e.address ?? '—'} />
        <Row
          label={t('hrFix.employeeDetail.ptkp')}
          value={e.ptkpStatus ? t(PTKP_STATUS_LABEL[e.ptkpStatus]) : '—'}
        />
        <Row
          label={t('hrFix.employeeDetail.contractEnd')}
          value={e.contractEndDate ? fmtDate(e.contractEndDate) : '—'}
        />
      </Card>

      {mayReadPay && <EmployeeAllowances employeeId={id} />}
      <EmployeeDocuments employeeId={id} isAdmin={isAdmin} />
      <EmployeeAssets employeeId={id} />

      <EmployeeLoans employeeId={id} isAdmin={isAdmin} />

      {can('employeeAssign', customer?.role) && <EmployeeDepotAssignment employeeId={id} />}

      <div className="flex flex-wrap gap-3">
        {mayReadPay && (
          <Link
            href={`/hr/payroll?employeeId=${id}`}
            className="tap-44 text-sm font-semibold text-brand-700 hover:underline"
          >
            {t('hrFix.employeeDetail.viewPayroll')}
          </Link>
        )}
        <Link
          href={`/hr/attendance?employeeId=${id}`}
          className="tap-44 text-sm font-semibold text-brand-700 hover:underline"
        >
          {t('hrFix.employeeDetail.viewAttendance')}
        </Link>
        <Link
          href={`/hr/performance?employeeId=${id}`}
          className="tap-44 text-sm font-semibold text-brand-700 hover:underline"
        >
          Kinerja →
        </Link>
      </div>

      <Card className="p-5">
        <h3 className="mb-3 font-bold">{t('hrFix.employeeDetail.history')}</h3>
        {history.loading && <Skeleton className="h-20" />}
        {history.error && <LoadError onRetry={history.reload} />}
        {history.data && history.data.length === 0 && (
          <p className="text-sm text-muted">{t('hrFix.employeeDetail.noHistory')}</p>
        )}
        {history.data && history.data.length > 0 && (
          <ul className="space-y-2">
            {history.data.map((h) => (
              <li
                key={h.id}
                className="flex justify-between gap-3 border-l-2 border-brand-200 pl-3 text-sm"
              >
                <span>
                  {/* A field added to hr-service's TRACKED list shows its own name rather
                      than blanking the row — the history is evidence, not decoration. */}
                  <b>{historyLabel(h.changeType, t)}</b>
                  {h.fromValue?.value != null && (
                    <>
                      {' '}
                      · {historyValue(h.changeType, h.fromValue.value, readable)} →{' '}
                      {historyValue(h.changeType, h.toValue?.value, readable)}
                    </>
                  )}
                </span>
                <span className="whitespace-nowrap text-muted">{fmtDate(h.effectiveDate)}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
