'use client';

import { useState } from 'react';
import { UserGear } from '@phosphor-icons/react';

import { useConfirm } from '@/components/confirm';
import { useToast } from '@/components/toast';
import { Badge, Card, CenterState, ErrorState, Input, ListFooter, Skeleton } from '@/components/ui';
import { HR_MANAGED_ROLES, OWNER_GRANTABLE_ROLES } from '@hydromart/access';

import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { isServedHere } from '@/lib/deep-link';
import { endpoints } from '@/lib/endpoints';
import { useT } from '@/lib/locale-context';
import { can, ownerMayRunLogin } from '@/lib/roles';
import { fetchAllDepots } from '@/lib/all-depots';
import { useAsync } from '@/lib/use-async';
import { usePagedList } from '@/lib/use-paged-list';
import { useDebounce } from '@/lib/use-debounce';
import type { Customer, DepotAdmin, Page } from '@/lib/types';
import { roleLabel } from '@/lib/custom-role';
import { useCustomRoles, useDisabledRoles } from '@/lib/use-custom-roles';

const FILTER_ROLES = [
  'STAFF_DEPOT',
  'KEPALA_DEPOT',
  'ASSISTANT_SUPERVISOR',
  'SUPERVISOR',
  'MANAGER',
  'DIREKTUR',
  'MARKETING',
  'FINANCE',
  'HR',
  'FRANCHISE_OWNER',
  'HEAD_OFFICE',
  'SUPER_ADMIN',
] as const;

/**
 * Roles for which "which depot" is a real question. The office roles, DIREKTUR and
 * SUPER_ADMIN work above depot level, and FRANCHISE_OWNER is a counterparty.
 */
const DEPOT_SCOPED_ROLES: readonly string[] = [
  'STAFF_DEPOT',
  'KEPALA_DEPOT',
  'ASSISTANT_SUPERVISOR',
  'SUPERVISOR',
  'MANAGER',
];

/** What a login with no employee record can be changed to: roles that work above depot level. */
const OFFICE_ROLES = FILTER_ROLES.filter((r) => !DEPOT_SCOPED_ROLES.includes(r) && r !== 'FRANCHISE_OWNER');

/** Roles the HR "tambah karyawan" form can actually offer in its jabatan dropdown. */
function hrManaged(role: string): boolean {
  return (HR_MANAGED_ROLES as readonly string[]).includes(role);
}

function initials(c: Customer): string {
  const base = c.fullName || c.phone;
  return base
    .split(/\s+/)
    .map((p) => p.charAt(0))
    .join('')
    .slice(0, 2)
    .toUpperCase();
}

/**
 * Every account id HR already has an employee record for.
 *
 * K-5/C-2. This used to be one `pageSize: 500` read. Main caps `ListEmployeesDto.pageSize`
 * at 100, so that read now 400s and the whole reconciliation badge disappears silently —
 * and even before the cap it was a ceiling: employee 501 was absent from the set, so their
 * account showed "no employee record" and clicking it created a SECOND employee row.
 *
 * Paged instead, at the cap, bounded by the `total` the first page reports. Throwing is
 * deliberate — the caller catches it into a null set, which hides the badges rather than
 * showing wrong ones.
 */
async function readLinkedAccountIds(): Promise<Set<string>> {
  const PAGE = 100;
  const linked = new Set<string>();
  for (let page = 1; ; page += 1) {
    const { rows, total } = await api.get<{
      rows: { authSubjectId: string | null }[];
      total: number;
    }>(endpoints.hr.employees({ page, pageSize: PAGE }), true);
    for (const r of rows) if (r.authSubjectId) linked.add(r.authSubjectId);
    if (rows.length < PAGE || page * PAGE >= total) return linked;
  }
}

/**
 * Design 4a/4b — the staff directory: role filter, each account's depot, status, HR record,
 * and the head-office controls on the row. Flow plan 5e: one component, rendered by
 * /hq/staff and by /dashboard/staff — the route the Ops app carries, since it has no /hq.
 * The page draws its own header, and gets the reload its invite button needs.
 */
export function StaffDirectory({
  header,
  own,
}: {
  /** The page's header; it is handed the reload its invite needs and the one write gate. */
  header: (ctx: { reload: () => void; canAdmin: boolean }) => React.ReactNode;
  /** A franchise owner's view: the staff of one depot of theirs, movable between their own depots. */
  own?: { depotId: string; depots: { id: string; name: string }[] };
}) {
  const { t } = useT();
  // Deleting is SUPER_ADMIN-only; head office sees every other control on the row.
  const { customer } = useAuth();
  const customRoles = useCustomRoles();
  // Every write on a row — depot move, enable/disable — is gated `staffAdmin` server-side,
  // which DIREKTUR (who may open /hq/staff to read) does not hold. The page's header gets the
  // same answer for its invite and import.
  const canAdminStaff = can('staffAdmin', customer?.role);
  const [roleFilter, setRoleFilter] = useState('');
  // Flow 8c-2: by name or phone over every account (auth-service matches), not by paging.
  const [search, setSearch] = useState('');
  const term = useDebounce(search.trim());
  // Phones are stored E.164 (+62…) and matched as a substring, so "0812…" or "+62 812-…" typed
  // as-is never matched: the digits are sent from the country code on.
  const query = /^[+\d][\d\s-]*$/.test(term)
    ? term.replace(/[\s-]/g, '').replace(/^\+/, '').replace(/^0/, '62')
    : term;

  // Flow PR-8a: The directory walks pages and says "N dari total"; it stopped at a fixed count and
  // drew that as the whole list.
  const list = usePagedList<Customer>(
    (page) =>
      api.get<Page<Customer>>(
        endpoints.auth.staff({
          page,
          limit: 50,
          role: roleFilter || undefined,
          depotId: own?.depotId,
          search: query || undefined,
        }),
        true,
      ),
    [roleFilter, query, own?.depotId],
  );
  const items = list.rows;
  // Fail-soft: with no depot list the rows still render, they just cannot be moved.
  // Read only for those who may move an account: it feeds nothing else on the row. EVERY
  // depot (flow 8a): an option list that stops at 100 cannot move anyone to the 101st.
  const { data: allDepots } = useAsync<DepotAdmin[] | null>(
    () => (canAdminStaff ? fetchAllDepots().catch(() => null) : Promise.resolve(null)),
    [canAdminStaff],
  );
  const depots = own?.depots ?? allDepots ?? [];

  /**
   * Accounts that have no employee record behind them.
   *
   * The safety net for rows written before the two sides created each other, and for a
   * write that failed between the two services. Fail-soft: with no HR list the badges
   * simply do not appear — an unreachable HR service must not make the directory look
   * broken.
   */
  /*
   * D-10: `[]` deps meant this never re-ran, so every badge went stale the moment a row
   * action changed anything — including the action that fixes the very thing the badge
   * reports. `list.reload` was threaded into the rows; this now moves with it.
   */
  const { data: linked, reload: reloadLinked } = useAsync<Set<string> | null>(
    () => readLinkedAccountIds().catch(() => null),
    [],
  );
  const hrEmployeeForm = isServedHere('/hr/employees/new');
  const reloadAll = () => {
    list.reload();
    reloadLinked();
  };

  return (
    <div className="flex flex-col gap-5">
      {header({ reload: reloadAll, canAdmin: canAdminStaff })}

      <Input
        type="search"
        value={search}
        maxLength={80}
        onChange={(e) => setSearch(e.target.value)}
        placeholder={t('hq.staff.searchPlaceholder')}
        aria-label={t('hq.staff.search')}
      />

      {/* Role filter chips */}
      <div className="flex flex-wrap gap-2">
        <FilterChip active={roleFilter === ''} onClick={() => setRoleFilter('')}>
          {t('hq.staff.filterAll')}
        </FilterChip>
        {(own ? OWNER_GRANTABLE_ROLES : [...FILTER_ROLES, ...customRoles.map((r) => r.key)]).map((r) => (
          <FilterChip key={r} active={roleFilter === r} onClick={() => setRoleFilter(r)}>
            {roleLabel(t, r)}
          </FilterChip>
        ))}
      </div>

      {list.loading && items.length === 0 ? (
        <Skeleton className="h-64 w-full" />
      ) : list.error && items.length === 0 ? (
        <ErrorState message={list.error} onRetry={list.reload} />
      ) : items.length === 0 ? (
        <CenterState
          title={term ? t('hq.staff.noMatch') : t('hq.staff.empty')}
          icon={<UserGear size={40} weight="fill" />}
        />
      ) : (
        <div className="flex flex-col gap-2.5">
          {items.map((s) => {
            const active = s.status === 'ACTIVE';
            const mayRun = canAdminStaff || ownerMayRunLogin(customer?.role, s);
            // `flex-wrap`: avatar + name + role badge + two actions on one non-wrapping row
            // ran 310px past a 320px screen, and `body` clips rather than scrolls — the
            // delete button was simply not on the page.
            return (
              <Card key={s.id} className="flex flex-wrap items-center gap-3 p-3.5">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-50 text-sm font-extrabold text-brand-700">
                  {initials(s)}
                </span>
                <div className="min-w-0 flex-1 basis-[calc(100%-4rem)] sm:basis-40">
                  <p className="truncate font-semibold">{s.fullName || s.phone}</p>
                  <p className="truncate text-xs text-muted">{s.phone}</p>
                  {/* Salary and join date are NEVER guessed: the link prefills only what
                      this page actually knows, and HR fills in the rest.

                      C-6: `role` rides along only when the HR form can actually offer it.
                      Its `<select>` is bounded to HR_MANAGED_ROLES, so sending `HR` or
                      `FINANCE` produced a blank dropdown holding a value the server then
                      rejected. The badge still links — that record still needs making —
                      it just leaves the jabatan to be chosen on the form. */}
                  {linked &&
                    !linked.has(s.id) &&
                    s.role !== 'FRANCHISE_OWNER' &&
                    // The Ops app does not carry the HR console's employee form: there the
                    // badge still says what is missing, without a door to a page that is not in
                    // the binary.
                    (hrEmployeeForm && (!own || mayRun) ? (
                      <a
                        href={`/hr/employees/new?fullName=${encodeURIComponent(s.fullName ?? '')}&phone=${encodeURIComponent(s.phone)}${hrManaged(s.role) ? `&role=${s.role}` : ''}${s.assignedDepotId ? `&depotId=${s.assignedDepotId}` : ''}`}
                        className="text-xs font-bold text-[color:var(--warning)] underline"
                      >
                        {t('hq.staff.noEmployeeRecord')}
                      </a>
                    ) : (
                      <span className="text-xs font-bold text-[color:var(--warning)]">
                        {t('hq.staff.noEmployeeRecord')}
                      </span>
                    ))}
                </div>
                {mayRun && (!own || depots.length > 1) && (
                  <DepotPicker staff={s} depots={depots} onMoved={reloadAll} />
                )}
                {/* Only while HR answered that there is no employee record: an employee's
                    jabatan is changed in HR, and the service refuses one here. */}
                {linked && !linked.has(s.id) && canChangeRole(customer, s) ? (
                  <RolePicker staff={s} onChanged={reloadAll} />
                ) : (
                  <Badge tone="brand">{roleLabel(t, s.role)}</Badge>
                )}
                <Badge tone={active ? 'success' : 'neutral'}>
                  {active ? t('hq.staff.status.active') : t('hq.staff.status.inactive')}
                </Badge>
                {mayRun && <ActiveToggle staff={s} onChanged={reloadAll} />}
                {/* AI-3a: SUPER_ADMIN only, never on their own row (the service refuses it). */}
                {canResetTotp(customer, s) && <ResetTotp staff={s} />}
                {(can('staffDelete', customer?.role) || ownerMayRunLogin(customer?.role, s)) && (
                  <DeleteStaff staff={s} onDeleted={reloadAll} />
                )}
              </Card>
            );
          })}
        </div>
      )}
      <ListFooter
        shown={items.length}
        total={list.total}
        hasMore={list.hasMore}
        onMore={list.loadMore}
        loading={list.loading}
        error={list.error}
      />
    </div>
  );
}

/**
 * Move one staff account between depots, inline on their row.
 *
 * Saves on change rather than behind an edit form: it is one field, and the service is the
 * one that decides whether the move is legal (a depot-locked role may not end up with no
 * depot). A refusal is shown on the row instead of being swallowed.
 */
function DepotPicker({
  staff,
  depots,
  onMoved,
}: {
  staff: Customer;
  depots: { id: string; name: string }[];
  onMoved: () => void;
}) {
  const { t } = useT();
  const { confirm } = useConfirm();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /*
   * D-9: a depot is meaningless for the office roles, and the control PATCHed on `onChange`
   * with no confirmation — one scroll wheel over a focused select moved somebody's depot.
   * Rendered only where the field means something, and it asks first.
   */
  if (depots.length === 0 || !DEPOT_SCOPED_ROLES.includes(staff.role)) return null;

  async function move(depotId: string) {
    const target = depots.find((d) => d.id === depotId)?.name ?? t('hq.staff.noDepot');
    const ok = await confirm({
      title: t('common.confirmTitle'),
      message: t('hq.staff.depotMoveConfirm', {
        name: staff.fullName || staff.phone,
        depot: target,
      }),
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await api.patch(endpoints.auth.setStaffDepot(staff.id), { depotId: depotId || null }, true);
      onMoved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('hq.staff.depotMoveFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <select
        aria-label={t('hq.staff.depot')}
        disabled={busy}
        value={staff.assignedDepotId ?? ''}
        onChange={(e) => void move(e.target.value)}
        className="rounded-lg border border-app bg-transparent px-2 py-1 text-xs font-medium"
      >
        <option value="">{t('hq.staff.noDepot')}</option>
        {depots.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
          </option>
        ))}
      </select>
      {error && (
        <p className="text-[11px] font-medium text-[color:var(--danger)]" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** SUPER_ADMIN by name, as the service checks it; never one's own row, a deleted account or an owner. */
export function canChangeRole(
  viewer: Pick<Customer, 'id' | 'role'> | null | undefined,
  staff: Pick<Customer, 'id' | 'role' | 'status'>,
): boolean {
  return viewer?.role === 'SUPER_ADMIN' && canResetTotp(viewer, staff) && staff.role !== 'FRANCHISE_OWNER';
}

/**
 * Change the role of a login that is not an employee, in place of its role badge.
 *
 * Re-inviting the phone was the only way, and an invite opens an employee record with a salary.
 */
function RolePicker({ staff, onChanged }: { staff: Customer; onChanged: () => void }) {
  const { t } = useT();
  const { confirm } = useConfirm();
  const disabledRoles = useDisabledRoles();
  const offered: readonly string[] = OFFICE_ROLES.filter((r) => !disabledRoles.has(r));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function change(role: string) {
    const ok = await confirm({
      title: t('common.confirmTitle'),
      message: t('hq.staff.roleChangeConfirm', {
        name: staff.fullName || staff.phone,
        role: roleLabel(t, role),
      }),
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await api.patch(endpoints.auth.setStaffRole(staff.id), { role }, true);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('hq.staff.roleChangeFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <select
        aria-label={t('hq.staff.role')}
        disabled={busy}
        value={staff.role}
        onChange={(e) => void change(e.target.value)}
        className="rounded-lg border border-app bg-transparent px-2 py-1 text-xs font-medium"
      >
        {/* A depot, custom or switched-off role is shown as it is, but is not one of the choices. */}
        {!offered.includes(staff.role) && (
          <option value={staff.role} disabled>
            {roleLabel(t, staff.role)}
          </option>
        )}
        {offered.map((r) => (
          <option key={r} value={r}>
            {roleLabel(t, r)}
          </option>
        ))}
      </select>
      {error && (
        <p className="text-[11px] font-medium text-[color:var(--danger)]" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * Switch one staff login off or back on.
 *
 * The console had no way to do this at all, so a resignation only ever travelled HR → auth.
 * Switching off here also switches their employee record to INACTIVE (a RESIGNED row keeps
 * its stronger status — that carries a reason this button does not know).
 */
function ActiveToggle({ staff, onChanged }: { staff: Customer; onChanged: () => void }) {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = staff.status === 'ACTIVE';

  // A deleted account is anonymised; there is nothing left to switch back on.
  if (staff.status === 'DELETED') return null;

  async function toggle() {
    setBusy(true);
    setError(null);
    try {
      await api.patch(endpoints.auth.setStaffActive(staff.id), { active: !active }, true);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('hq.staff.statusChangeFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={() => void toggle()}
        disabled={busy}
        className="tap-44 rounded-lg border border-app px-2.5 py-1 text-xs font-bold text-muted transition-colors hover:bg-brand-50 disabled:opacity-50"
      >
        {active ? t('hq.staff.deactivate') : t('hq.staff.activate')}
      </button>
      {error && (
        <p className="text-[11px] font-medium text-[color:var(--danger)]" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * Delete a staff account. SUPER_ADMIN, or the owner of the depot it works at, and it cannot be undone: the identity is
 * anonymised across every service and the login is closed for good.
 *
 * The confirmation is a re-typed name, not a "are you sure?" dialog. Nobody reads those,
 * and this is the one action in the console with nothing behind it.
 */
/**
 * AI-3a: a staff member who lost the phone with their authenticator cannot pass the AI web's
 * second step; SUPER_ADMIN removes it here and they set it up again on /account/autentikator.
 * The service audits the reset and refuses one's own.
 */
/** SUPER_ADMIN only (accessMatrixWrite), never on one's own row, never on a deleted account. */
export function canResetTotp(
  viewer: Pick<Customer, 'id' | 'role'> | null | undefined,
  staff: Pick<Customer, 'id' | 'status'>,
): boolean {
  return Boolean(viewer) && can('accessMatrixWrite', viewer?.role) && staff.id !== viewer?.id && staff.status !== 'DELETED';
}

export function ResetTotp({ staff }: { staff: Customer }) {
  const { t } = useT();
  const { confirm } = useConfirm();
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const name = staff.fullName || staff.phone;

  async function reset() {
    // Busy before the question, so a double click cannot open two and send two.
    setBusy(true);
    const ok = await confirm({
      title: t('common.confirmTitle'),
      message: t('hq.staff.totpResetConfirm', { name }),
    });
    if (!ok) {
      setBusy(false);
      return;
    }
    try {
      const res = await api.del<{ removed: boolean }>(endpoints.auth.resetTotp(staff.id), true);
      toast(
        res?.removed ? t('hq.staff.totpResetDone', { name }) : t('hq.staff.totpResetNone', { name }),
        res?.removed ? 'success' : 'info',
      );
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('hq.staff.totpResetFailed'), 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      onClick={reset}
      disabled={busy}
      className="tap-44 rounded-lg border border-app px-2.5 py-1 text-xs font-bold text-muted transition-colors hover:bg-[color:var(--surface-soft)] disabled:opacity-50"
    >
      {t('hq.staff.totpReset')}
    </button>
  );
}

function DeleteStaff({ staff, onDeleted }: { staff: Customer; onDeleted: () => void }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = staff.fullName || staff.phone;

  if (staff.status === 'DELETED') return null;

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await api.del(endpoints.auth.deleteStaff(staff.id), true);
      setOpen(false);
      onDeleted();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('hq.staff.deleteFailed'));
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="tap-44 rounded-lg border border-red-300 px-2.5 py-1 text-xs font-bold text-red-600 transition-colors hover:bg-red-50"
      >
        {t('hq.staff.delete')}
      </button>
    );
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <p className="text-[11px] font-semibold text-[color:var(--danger)]">
        {t('hq.staff.deleteConfirm', { name: label })}
      </p>
      <div className="flex gap-1">
        <input
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          aria-label={t('hq.staff.deleteConfirm', { name: label })}
          className="w-40 rounded-lg border border-app bg-transparent px-2 py-1 text-xs"
        />
        <button
          type="button"
          disabled={busy || typed.trim() !== label}
          onClick={() => void remove()}
          className="rounded-lg bg-red-600 px-2.5 py-1 text-xs font-bold text-white disabled:opacity-40"
        >
          {t('hq.staff.delete')}
        </button>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="tap-44 rounded-lg border border-app px-2.5 py-1 text-xs font-bold text-muted"
        >
          {t('hq.staff.form.cancel')}
        </button>
      </div>
      {error && (
        <p className="text-[11px] font-medium text-[color:var(--danger)]" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function FilterChip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={
        'tap-44 min-h-11 rounded-full px-3 py-1.5 text-xs font-bold transition-colors ' +
        (active ? 'bg-brand-600 text-on-brand' : 'border border-app text-muted hover:bg-brand-50')
      }
    >
      {children}
    </button>
  );
}
