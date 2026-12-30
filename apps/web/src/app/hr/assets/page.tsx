'use client';

import { useState } from 'react';
import { useT } from '@/lib/locale-context';

import { useToast } from '@/components/toast';
import {
  Badge,
  Button,
  Card,
  ErrorState,
  Field,
  Input,
  LinkButton,
  ListFooter,
  LoadError,
  Money,
  SectionHeader,
  Skeleton,
} from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { useDepot } from '@/lib/depot-context';
import { endpoints } from '@/lib/endpoints';
import {
  ASSET_MOVEMENT_LABEL,
  ASSET_STATUS_LABEL,
  ASSET_TYPES,
  ASSET_TYPE_LABEL,
  assetMoveNeedsRecipient,
  assetMovesFrom,
  fmtDate,
  type AssetDetail,
  type AssetMovementKind,
  type AssetStatus,
  type AssetType,
  type Employee,
  type EmployeeAsset,
} from '@/lib/hr';
import { canManageHr } from '@/lib/roles';
import { useAsync } from '@/lib/use-async';
import { usePagedList } from '@/lib/use-paged-list';

/** The DTO's `@Max` on `pageSize`; asking for more is a 400, not a longer answer. */
const PAGE_SIZE = 100;

const STATUSES: AssetStatus[] = ['AVAILABLE', 'ASSIGNED', 'RETURNED', 'MAINTENANCE', 'LOST'];

const STATUS_TONE: Record<AssetStatus, 'success' | 'warning' | 'neutral' | 'danger'> = {
  AVAILABLE: 'success',
  ASSIGNED: 'warning',
  RETURNED: 'neutral',
  MAINTENANCE: 'warning',
  LOST: 'danger',
};

/**
 * The whole roster, paged at the server's own cap.
 *
 * This asked for `pageSize: 200` in one read. `ListEmployeesDto` caps it at 100, so the
 * request was a 400 EVERY time — the screen rendered "Gagal dimuat. Coba lagi" in red above
 * an asset list that had loaded perfectly well, and the two together read as though the
 * assets were what failed.
 *
 * The cost is the one this file's own comment already names: unread, an assigned asset
 * "reads as held by nobody and there is no one to hand it to". Both were true in production.
 *
 * `hq/staff` hit the identical cap and was fixed for it (K-5/C-2); this caller was missed.
 * Paged here for the same reason given there — 200 was never a ceiling anyone could defend,
 * and employee 201 would have been invisible even if the cap had allowed it.
 */
async function readWholeRoster(): Promise<{ rows: Employee[] }> {
  const PAGE = 100;
  const rows: Employee[] = [];
  for (let page = 1; ; page += 1) {
    const p = await api.get<{ rows: Employee[]; total: number }>(
      endpoints.hr.employees({ page, pageSize: PAGE }),
      true,
    );
    rows.push(...p.rows);
    if (p.rows.length < PAGE || rows.length >= p.total) return { rows };
  }
}

export default function AssetsPage() {
  const { t } = useT();
  const { customer } = useAuth();
  const { depots } = useDepot();
  const { toast } = useToast();
  const isAdmin = canManageHr(customer?.role);

  const [status, setStatus] = useState<'' | AssetStatus>('');
  const [type, setType] = useState<'' | AssetType>('');
  const [open, setOpen] = useState<string | null>(null);

  /*
   * CA-1-18. The asset register stopped at 100 rows. A register that cannot show every row
   * cannot answer the question it exists for — where is item 101, and who is holding it —
   * and it gave no sign that a row was missing rather than absent. 100 is the DTO's `@Max`.
   */
  const assets = usePagedList<EmployeeAsset>(
    (page) =>
      api
        .get<{ rows: EmployeeAsset[]; total: number }>(
          endpoints.hr.assets({
            ...(status ? { status } : {}),
            ...(type ? { type } : {}),
            page,
            pageSize: PAGE_SIZE,
          }),
          true,
        )
        .then((p) => ({ items: p.rows, total: p.total })),
    [status, type],
  );
  /*
   * CA-1-02. This asked for ACTIVE staff only, and then used the answer to NAME the person
   * holding each asset. So a laptop still assigned to somebody who left resolved to nobody,
   * and the row read "dipegang karyawan" — the one state HR needs to see, rendered as the
   * one state that looks fine. Kit that walked out the door was invisible by construction.
   *
   * The whole roster now, because naming is a lookup over history. The recipient picker
   * still offers only people who are here — see where it filters.
   */
  const employees = useAsync<{ rows: Employee[] }>(() => readWholeRoster(), []);

  const staff = employees.data?.rows ?? [];
  const holder = (id: string | null) => staff.find((e) => e.id === id) ?? null;
  /*
   * CA-1-02: named, and marked when the holder has left. "dipegang karyawan" for somebody
   * who resigned six months ago is worse than saying nothing — it reads as normal.
   */
  const nameOf = (id: string | null) => {
    if (!id) return '—';
    const e = holder(id);
    if (!e) return t('hrFix.assets.holderUnknown');
    return e.status === 'ACTIVE' ? e.fullName : t('hrFix.assets.holderLeft', { name: e.fullName });
  };
  const depotName = (id: string) => depots.find((d) => d.id === id)?.code ?? 'depot';

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <SectionHeader
        title={t('hrFix.assets.title')}
        subtitle={t('hrFix.assets.subtitle')}
        action={
          isAdmin ? (
            <LinkButton href="/hr/assets/import" variant="secondary">
              Import Excel
            </LinkButton>
          ) : undefined
        }
      />

      <Card className="space-y-4 p-5">
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-sm">
            Status
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value as '' | AssetStatus)}
              className="surface-elevated block rounded-lg border border-app px-3 py-2.5 text-sm"
            >
              <option value="">{t('hrFix.assets.all')}</option>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {t(ASSET_STATUS_LABEL[s])}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm">
            {t('hrFix.assets.kind2')}
            <select
              value={type}
              onChange={(e) => setType(e.target.value as '' | AssetType)}
              className="surface-elevated block rounded-lg border border-app px-3 py-2.5 text-sm"
            >
              <option value="">{t('hrFix.assets.all')}</option>
              {ASSET_TYPES.map((ty) => (
                <option key={ty} value={ty}>
                  {t(ASSET_TYPE_LABEL[ty])}
                </option>
              ))}
            </select>
          </label>
        </div>

        {assets.loading && assets.rows.length === 0 && <Skeleton className="h-32" />}
        {assets.error && <ErrorState message={assets.error} onRetry={assets.reload} />}
        {/* The roster names every holder and fills the hand-over picker. Unread, an assigned
            asset reads as held by nobody and there is no one to hand it to. */}
        {employees.error && <LoadError onRetry={employees.reload} />}
        {!assets.error && (
          <ul className="divide-y divide-[color:var(--border)]">
            {!assets.loading && assets.rows.length === 0 && (
              <li className="py-3 text-sm text-muted">{t('hrFix.assets.empty')}</li>
            )}
            {assets.rows.map((a) => (
              <li key={a.id} className="space-y-2 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <b>{a.code}</b>
                      <Badge tone={STATUS_TONE[a.status]}>{t(ASSET_STATUS_LABEL[a.status])}</Badge>
                    </div>
                    <p className="text-sm text-muted">
                      {t(ASSET_TYPE_LABEL[a.type])} · {a.name}
                      {a.brand ? ` · ${a.brand}` : ''}
                      {a.serialNo ? ` · SN ${a.serialNo}` : ''} · {depotName(a.depotId)}
                      {a.status === 'ASSIGNED' ? ` · dipegang ${nameOf(a.holderId)}` : ''}
                    </p>
                    {a.value && (
                      <p className="text-xs text-muted">
                        {t('hrFix.assets.valueLabel')}
                        <Money amount={Number(a.value)} />
                      </p>
                    )}
                  </div>
                  <Button variant="ghost" onClick={() => setOpen(open === a.id ? null : a.id)}>
                    {open === a.id ? t('hrFix.assets.close') : t('hrFix.assets.history')}
                  </Button>
                </div>
                {open === a.id && (
                  <AssetPanel
                    asset={a}
                    staff={staff}
                    isAdmin={isAdmin}
                    onMoved={() => {
                      assets.reload();
                      toast(t('hrFix.assets.moveSaved'));
                    }}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
        <ListFooter
          shown={assets.rows.length}
          total={assets.total}
          hasMore={assets.hasMore}
          onMore={assets.loadMore}
          loading={assets.loading}
        />
      </Card>

      {isAdmin && <NewAsset onCreated={assets.reload} />}
    </div>
  );
}

/** Movement history plus the legal next moves for this asset's current state. */
function AssetPanel({
  asset,
  staff,
  isAdmin,
  onMoved,
}: {
  asset: EmployeeAsset;
  staff: Employee[];
  isAdmin: boolean;
  onMoved: () => void;
}) {
  const { t } = useT();
  const { toast } = useToast();
  const detail = useAsync<AssetDetail>(
    () => api.get<AssetDetail>(endpoints.hr.asset(asset.id), true),
    [asset.id, asset.status, asset.holderId],
  );
  const moves = assetMovesFrom(asset.status);
  const [kind, setKind] = useState<AssetMovementKind>(moves[0] ?? 'RETURN');
  const [to, setTo] = useState('');
  const [condition, setCondition] = useState('');
  const [saving, setSaving] = useState(false);
  // Editing the asset's own details. `PATCH /employee-assets/:id` has always existed and
  // nothing called it, so a serial typed wrong at registration could only be fixed in the
  // database. Status and holder are deliberately NOT here — those move via /movements, so
  // that every change of hands leaves a trail.
  const [editing, setEditing] = useState(false);
  const [details, setDetails] = useState({ name: '', brand: '', serialNo: '', note: '' });
  const [editSaving, setEditSaving] = useState(false);

  function startEdit() {
    setDetails({
      name: asset.name,
      brand: asset.brand ?? '',
      serialNo: asset.serialNo ?? '',
      note: asset.note ?? '',
    });
    setEditing(true);
  }

  async function saveDetails(e: React.FormEvent) {
    e.preventDefault();
    if (!details.name.trim()) {
      toast(t('hrFix.assets.nameRequired'), 'error');
      return;
    }
    setEditSaving(true);
    try {
      await api.patch(
        endpoints.hr.asset(asset.id),
        {
          name: details.name.trim(),
          brand: details.brand.trim(),
          serialNo: details.serialNo.trim(),
          note: details.note.trim(),
          // CA-2-53: the version this edit started from; the server refuses (409) if it moved.
          seenUpdatedAt: asset.updatedAt,
        },
        true,
      );
      setEditing(false);
      onMoved();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('hrFix.assets.detailFailed'), 'error');
    } finally {
      setEditSaving(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (assetMoveNeedsRecipient(kind) && !to) {
      toast(t('hrFix.assets.pickRecipient'), 'error');
      return;
    }
    setSaving(true);
    try {
      await api.post(
        endpoints.hr.moveAsset(asset.id),
        {
          kind,
          ...(assetMoveNeedsRecipient(kind) ? { toEmployeeId: to } : {}),
          ...(condition.trim() ? { condition: condition.trim() } : {}),
        },
        true,
      );
      setCondition('');
      setTo('');
      onMoved();
      detail.reload();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('hrFix.assets.moveFailed'), 'error');
    } finally {
      setSaving(false);
    }
  }

  const nameOf = (id: string | null) => {
    if (!id) return '—';
    const e = staff.find((x) => x.id === id);
    if (!e) return t('hrFix.assets.holderUnknown');
    return e.status === 'ACTIVE' ? e.fullName : t('hrFix.assets.holderLeft', { name: e.fullName });
  };

  return (
    <div className="space-y-3 rounded-lg border border-app p-3">
      {detail.loading && <Skeleton className="h-16" />}
      {/* A hand-over trail that renders nothing is read as an asset nobody moved. */}
      {detail.error && <LoadError onRetry={detail.reload} />}
      {detail.data && (
        <ol className="space-y-1 text-sm">
          {detail.data.movements.length === 0 && (
            <li className="text-muted">{t('hrFix.assets.noMoves')}</li>
          )}
          {detail.data.movements.map((m) => (
            <li key={m.id} className="text-muted">
              <b className="text-app">{t(ASSET_MOVEMENT_LABEL[m.kind])}</b> · {fmtDate(m.movedAt)}
              {m.fromEmployeeId
                ? t('hrFix.assets.movedFrom', { name: nameOf(m.fromEmployeeId) })
                : ''}
              {/* CA-1-88: "dari" went through the dictionary and its two neighbours on the
                  same line did not, so one sentence read half in each language. */}
              {m.toEmployeeId ? t('hrFix.assets.movedTo', { name: nameOf(m.toEmployeeId) }) : ''}
              {m.condition ? t('hrFix.assets.movedCondition', { condition: m.condition }) : ''}
            </li>
          ))}
        </ol>
      )}

      {isAdmin &&
        (editing ? (
          <form
            onSubmit={saveDetails}
            className="grid grid-cols-1 gap-3 border-t border-app pt-3 sm:grid-cols-2"
          >
            <Field label={t('hrFix.assets.assetName')}>
              <Input
                value={details.name}
                onChange={(e) => setDetails((d) => ({ ...d, name: e.target.value }))}
              />
            </Field>
            <Field label={t('hrFix.assets.brand')}>
              <Input
                value={details.brand}
                onChange={(e) => setDetails((d) => ({ ...d, brand: e.target.value }))}
              />
            </Field>
            <Field label={t('hrFix.assets.serial')}>
              <Input
                value={details.serialNo}
                onChange={(e) => setDetails((d) => ({ ...d, serialNo: e.target.value }))}
              />
            </Field>
            <Field label={t('hrFix.assets.note')}>
              <Input
                value={details.note}
                onChange={(e) => setDetails((d) => ({ ...d, note: e.target.value }))}
              />
            </Field>
            <div className="col-span-full flex gap-2">
              <Button type="submit" loading={editSaving}>
                {t('hrFix.assets.saveDetail')}
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() => setEditing(false)}
                disabled={editSaving}
              >
                {t('hrFix.assets.cancel2')}
              </Button>
            </div>
          </form>
        ) : moves.length === 0 ? (
          <div className="space-y-2 border-t border-app pt-3">
            <p className="text-sm text-muted">{t('hrFix.assets.writtenOff')}</p>
            <Button variant="secondary" onClick={startEdit}>
              {t('hrFix.assets.editDetail')}
            </Button>
          </div>
        ) : (
          <form onSubmit={submit} className="grid grid-cols-1 gap-3 border-t border-app pt-3 sm:grid-cols-2">
            <Field label={t('hrFix.assets.movement')}>
              <select
                value={kind}
                onChange={(e) => setKind(e.target.value as AssetMovementKind)}
                className="surface-elevated w-full rounded-lg border border-app px-3.5 py-2.5 text-sm"
              >
                {moves.map((k) => (
                  <option key={k} value={k}>
                    {t(ASSET_MOVEMENT_LABEL[k])}
                  </option>
                ))}
              </select>
            </Field>
            {assetMoveNeedsRecipient(kind) && (
              <Field label={t('hrFix.assets.recipient')}>
                <select
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                  className="surface-elevated w-full rounded-lg border border-app px-3.5 py-2.5 text-sm"
                >
                  <option value="">{t('hrFix.assets.pickEmployee')}</option>
                  {staff
                    // Only people who are still here can be handed an asset.
                    .filter((s) => s.status === 'ACTIVE' && s.depotId === asset.depotId)
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.employeeCode} · {s.fullName}
                      </option>
                    ))}
                </select>
              </Field>
            )}
            <Field label={t('hrFix.assets.condition')}>
              <Input
                value={condition}
                onChange={(e) => setCondition(e.target.value)}
                placeholder={t('hrFix.assets.conditionHint')}
              />
            </Field>
            <div className="col-span-full flex gap-2">
              <Button type="submit" loading={saving}>
                {t('hrFix.assets.recordMovement')}
              </Button>
              <Button type="button" variant="secondary" onClick={startEdit} disabled={saving}>
                {t('hrFix.assets.editDetail2')}
              </Button>
            </div>
          </form>
        ))}
    </div>
  );
}

function NewAsset({ onCreated }: { onCreated: () => void }) {
  const { t } = useT();
  const { depots } = useDepot();
  const { toast } = useToast();
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [type, setType] = useState<AssetType>('MOTORCYCLE');
  const [depotId, setDepotId] = useState('');
  const [brand, setBrand] = useState('');
  const [serialNo, setSerialNo] = useState('');
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!code.trim() || !name.trim() || !depotId) {
      toast(t('hrFix.assets.fillRequired'), 'error');
      return;
    }
    setSaving(true);
    try {
      await api.post(
        endpoints.hr.createAsset,
        {
          code: code.trim(),
          name: name.trim(),
          type,
          depotId,
          ...(brand.trim() ? { brand: brand.trim() } : {}),
          ...(serialNo.trim() ? { serialNo: serialNo.trim() } : {}),
          ...(Number(value) > 0 ? { value: Number(value) } : {}),
        },
        true,
      );
      toast(t('hrFix.assets.registered'));
      setCode('');
      setName('');
      setBrand('');
      setSerialNo('');
      setValue('');
      onCreated();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('hrFix.assets.registerFailed'), 'error');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="space-y-4 p-5">
      <h2 className="text-sm font-semibold">{t('hrFix.assets.register')}</h2>
      <form onSubmit={submit} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={t('hrFix.assets.code')}>
          <Input value={code} onChange={(e) => setCode(e.target.value)} placeholder="MTR-0001" />
        </Field>
        <Field label={t('hrFix.assets.name')}>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Honda Beat" />
        </Field>
        <Field label={t('hrFix.assets.type')}>
          <select
            value={type}
            onChange={(e) => setType(e.target.value as AssetType)}
            className="surface-elevated w-full rounded-lg border border-app px-3.5 py-2.5 text-sm"
          >
            {ASSET_TYPES.map((ty) => (
              <option key={ty} value={ty}>
                {t(ASSET_TYPE_LABEL[ty])}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('hrFix.assets.ownerDepot')}>
          <select
            value={depotId}
            onChange={(e) => setDepotId(e.target.value)}
            className="surface-elevated w-full rounded-lg border border-app px-3.5 py-2.5 text-sm"
          >
            <option value="">{t('hrFix.assets.pickDepot')}</option>
            {depots.map((d) => (
              <option key={d.id} value={d.id}>
                {d.code}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('hrFix.assets.brandOpt')}>
          <Input value={brand} onChange={(e) => setBrand(e.target.value)} />
        </Field>
        <Field label={t('hrFix.assets.serialOpt')}>
          <Input value={serialNo} onChange={(e) => setSerialNo(e.target.value)} />
        </Field>
        <Field label={t('hrFix.assets.valueOpt')}>
          <Input type="number" value={value} onChange={(e) => setValue(e.target.value)} />
        </Field>
        <div className="col-span-full">
          <Button type="submit" loading={saving}>
            {t('hrFix.assets.registerSubmit')}
          </Button>
        </div>
      </form>
    </Card>
  );
}
