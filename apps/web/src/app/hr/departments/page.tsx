'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useT } from '@/lib/locale-context';

import { useConfirm } from '@/components/confirm';
import { useToast } from '@/components/toast';
import { Button, Card, ErrorState, Input, SectionHeader, Skeleton } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { endpoints } from '@/lib/endpoints';
import { type Department } from '@/lib/hr';
import { useHrDepotChoice } from '@/lib/hr-depot';
import { canManageHr, mayTouchHrRow } from '@/lib/roles';
import { useAsync } from '@/lib/use-async';

export default function DepartmentsPage() {
  const { t } = useT();
  const { customer } = useAuth();
  const { depots, depotId, setDepotId, everywhere } = useHrDepotChoice();
  const { toast } = useToast();
  const { confirm } = useConfirm();
  const isAdmin = canManageHr(customer?.role);

  const departments = useAsync<Department[]>(
    () => api.get<Department[]>(endpoints.hr.departments(), true),
    [],
  );

  const [code, setCode] = useState('');
  const [name, setName] = useState('');

  function fail(e: unknown) {
    toast(e instanceof ApiError ? e.message : t('hrFix.departments.failed'), 'error');
  }

  async function add() {
    if (!code.trim() || !name.trim()) {
      toast(t('hrFix.departments.fillCodeName'), 'error');
      return;
    }
    try {
      await api.post(
        endpoints.hr.createDepartment,
        { code: code.trim(), name: name.trim(), ...(depotId ? { depotId } : {}) },
        true,
      );
      toast(t('hrFix.departments.added'));
      setCode('');
      setName('');
      departments.reload();
    } catch (e) {
      fail(e);
    }
  }

  async function toggle(d: Department) {
    try {
      await api.patch(endpoints.hr.updateDepartment(d.id), { active: !d.active }, true);
      toast(d.active ? t('hrFix.departments.deactivated') : t('hrFix.departments.activated'));
      departments.reload();
    } catch (e) {
      fail(e);
    }
  }

  async function remove(d: Department) {
    // CA-1-12: a ghost button that deleted a department on one tap. The row it removes is
    // referenced by employee records, so this is not only "are you sure" — the server now
    // refuses when anyone still points at it, and this says so before the request.
    const ok = await confirm({
      title: t('hrFix.departments.delete2'),
      message: t('hrFix.departments.deleteConfirm', { name: `${d.code} · ${d.name}` }),
      confirmLabel: t('hrFix.departments.delete2'),
    });
    if (!ok) return;
    try {
      await api.del(endpoints.hr.deleteDepartment(d.id), true);
      toast(t('hrFix.departments.deleted'));
      departments.reload();
    } catch (e) {
      fail(e);
    }
  }

  const depotName = (id: string | null) =>
    id ? (depots.find((d) => d.id === id)?.code ?? 'depot') : t('hrFix.departments.allDepotsLower');

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <SectionHeader
        title={t('hrFix.departments.title')}
        subtitle={t('hrFix.departments.subtitle')}
      />

      <Card className="space-y-3 p-5">
        {departments.loading && <Skeleton className="h-24" />}
        {departments.error && (
          <ErrorState message={departments.error} onRetry={departments.reload} />
        )}
        {departments.data && (
          <ul className="divide-y divide-[color:var(--border)]">
            {departments.data.length === 0 && (
              <li className="py-2 text-sm text-muted">{t('hrFix.departments.emptyBody2')}</li>
            )}
            {departments.data.map((d) => (
              <li
                key={d.id}
                className="flex flex-wrap items-center justify-between gap-x-3 py-2 text-sm"
              >
                {/*
                  CA-1-37. This screen could create, deactivate and DELETE a department and
                  offered no way to see who was in one — so "hapus" was a decision taken
                  without the one fact that decides it.

                  `/hr/employees` has read `?departmentId=` since CA-1-35; the door existed
                  and nothing pointed at it.
                */}
                <Link
                  href={`/hr/employees?departmentId=${encodeURIComponent(d.id)}`}
                  className="-my-3 min-w-[10rem] flex-1 truncate py-3 hover:text-brand-700 hover:underline"
                >
                  <b>{d.code}</b> · {d.name} · {depotName(d.depotId)}
                  {d.active ? '' : ` (${t('hrFix.departments.inactive')})`}
                </Link>
                {mayTouchHrRow(customer?.role, d.depotId) && (
                  <span className="flex shrink-0 gap-1">
                    <Button variant="ghost" onClick={() => toggle(d)}>
                      {d.active
                        ? t('hrFix.departments.deactivate')
                        : t('hrFix.departments.activate')}
                    </Button>
                    <Button variant="ghost" onClick={() => remove(d)}>
                      {t('hrFix.departments.delete2')}
                    </Button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}

        {isAdmin && (
          <div className="flex flex-wrap items-end gap-2 border-t border-app pt-3">
            <label className="text-sm">
              {t('hrFix.departments.codeLabel')}
              <Input
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="FIN"
                className="w-28"
              />
            </label>
            <label className="text-sm">
              {t('hrFix.departments.name2')}
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('hrFix.departments.nameHint')}
              />
            </label>
            <label className="text-sm">
              {t('hrFix.departments.depot2')}
              <select
                value={depotId}
                onChange={(e) => setDepotId(e.target.value)}
                className="surface-elevated block rounded-lg border border-app px-3 py-2.5 text-sm"
              >
                {everywhere && <option value="">{t('hrFix.departments.allDepots')}</option>}
                {depots.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.code}
                  </option>
                ))}
              </select>
            </label>
            <Button onClick={add}>{t('hrFix.departments.add')}</Button>
          </div>
        )}
      </Card>
    </div>
  );
}
