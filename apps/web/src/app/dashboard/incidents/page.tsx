'use client';

import { useMemo, useState } from 'react';
import type { Icon } from '@phosphor-icons/react';
import {
  Drop,
  FirstAidKit,
  Lightning,
  Lock,
  Truck,
  UsersThree,
  Warning,
  WarningCircle,
} from '@phosphor-icons/react';

import { ExternalLink } from '@/components/external-link';
import { RequireAuth } from '@/components/require-auth';
import { Badge, Button, Card, CenterState, Chip, ErrorState, Field, Input, Skeleton } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { formatDateTime } from '@/lib/format';
import { useAuth } from '@/lib/auth-context';
import { canReadRoster } from '@/lib/drivers-scope';
import { useDepot } from '@/lib/depot-context';
import { useT } from '@/lib/locale-context';
import { FOCUS_RING, focusRowId, useFocusRow } from '@/lib/use-focus-row';
import { canViewIncidents } from '@/lib/roles';
import { useAsync } from '@/lib/use-async';
import type {
  Customer,
  DepotIncident,
  DepotIncidentSeverity,
  DepotIncidentType,
  FieldIncident,
} from '@/lib/types';

const TYPE_ICON: Record<DepotIncidentType, Icon> = {
  COURIER_FALL: FirstAidKit,
  VEHICLE_BREAKDOWN: Truck,
  CUSTOMER_CONFLICT: UsersThree,
  POWER_OUTAGE: Lightning,
  GALLON_DAMAGE: Drop,
  OTHER: WarningCircle,
};

const SEVERITY_BADGE: Record<DepotIncidentSeverity, 'danger' | 'warning' | 'neutral'> = {
  HIGH: 'danger',
  MEDIUM: 'warning',
  LOW: 'neutral',
};

const TYPES = Object.keys(TYPE_ICON) as DepotIncidentType[];
const SEVERITIES: DepotIncidentSeverity[] = ['LOW', 'MEDIUM', 'HIGH'];

const inputClass =
  'surface-elevated w-full rounded-lg border border-app px-3.5 py-2.5 text-sm placeholder:text-[color:var(--text-muted)] focus:outline focus:outline-2 focus:outline-brand-600';

// Left accent by state: resolved is muted; otherwise the severity colour.
function accentClass(incident: DepotIncident): string {
  if (incident.status === 'RESOLVED') return 'border-l-[color:var(--border)]';
  if (incident.severity === 'HIGH') return 'border-l-red-500';
  if (incident.severity === 'MEDIUM') return 'border-l-amber-500';
  return 'border-l-brand-400';
}

function tileClass(incident: DepotIncident): string {
  if (incident.status === 'RESOLVED') return 'bg-[color:var(--surface-muted)] text-[color:var(--text-muted)]';
  if (incident.severity === 'HIGH') return 'bg-red-100 text-red-700';
  if (incident.severity === 'MEDIUM') return 'bg-amber-100 text-amber-700';
  return 'bg-brand-50 text-brand-600';
}

/** Inline resolve form (add note → PATCH resolve, then reload the list). */
function ResolveForm({ incident, onDone }: { incident: DepotIncident; onDone: () => void }) {
  const { t } = useT();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (note.trim().length < 3) {
      setError(t('dashB.incidents.noteTooShort'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.patch(endpoints.incidents.resolve(incident.id), { note: note.trim() }, true);
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('dashB.incidents.resolveError'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 flex flex-col gap-2 border-t border-app pt-3">
      <Field label={t('dashB.incidents.noteLabel')} htmlFor={`note-${incident.id}`}>
        <Input
          id={`note-${incident.id}`}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder={t('dashB.incidents.notePlaceholder')}
          autoFocus
        />
      </Field>
      {error && (
        <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onDone} disabled={busy}>
          {t('dashB.incidents.cancel')}
        </Button>
        <Button onClick={submit} loading={busy}>
          {t('dashB.incidents.markDone')}
        </Button>
      </div>
    </div>
  );
}

function IncidentCard({ incident, onChanged }: { incident: DepotIncident; onChanged: () => void }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const resolved = incident.status === 'RESOLVED';
  const Ic = TYPE_ICON[incident.type];

  // reporter · orderRef · quote · time — join only the parts that exist.
  const meta = [
    incident.courierName,
    incident.orderRef,
    incident.description ? `'${incident.description}'` : null,
    formatDateTime(incident.createdAt),
  ].filter(Boolean);

  return (
    <Card className={`flex flex-col border-l-4 p-4 ${accentClass(incident)}`}>
      <div className="flex flex-wrap items-start gap-3 sm:flex-nowrap">
        <div className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl ${tileClass(incident)}`}>
          <Ic size={22} weight="fill" />
        </div>

        <div className="min-w-0 flex-1 basis-[calc(100%-4rem)] sm:basis-0">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-semibold">{incident.title}</p>
            {resolved ? (
              <Badge tone="success">{t('dashB.incidents.resolved')}</Badge>
            ) : (
              <Badge tone={SEVERITY_BADGE[incident.severity]}>{t(`dashB.incidents.severity.${incident.severity}`)}</Badge>
            )}
            {incident.status === 'IN_PROGRESS' && <Chip tone="amber">{t('dashB.incidents.inProgress')}</Chip>}
            {/*
              * CA-2-58: whether this complaint reached head office at all. Before this, a
              * complaint recorded here reached nobody outside the depot — and looked
              * exactly the same either way, which is the half worth showing.
              */}
            {incident.type === 'CUSTOMER_CONFLICT' &&
              (incident.hqTicketRef ? (
                <Chip tone="success">{t('dashB.incidents.forwarded')}</Chip>
              ) : (
                <Chip tone="outline">{t('dashB.incidents.notForwarded')}</Chip>
              ))}
          </div>
          <p className="mt-1 text-xs text-[color:var(--text-muted)]">
            {t(`dashB.incidents.type.${incident.type}`)} · {meta.join(' · ')}
          </p>
        </div>

        <div className="ml-auto shrink-0">
          <Button variant={resolved ? 'ghost' : 'secondary'} onClick={() => setOpen((v) => !v)}>
            {resolved ? t('dashB.incidents.detail') : t('dashB.incidents.followUp')}
          </Button>
        </div>
      </div>

      {open && resolved && (
        <div className="mt-3 border-t border-app pt-3 text-sm">
          <p className="text-[color:var(--text-muted)]">
            {incident.resolutionNote ?? t('dashB.incidents.noResolutionNote')}
          </p>
          {incident.resolvedAt && (
            <p className="mt-1 text-xs text-[color:var(--text-muted)]">
              {t('dashB.incidents.resolvedAt', { time: formatDateTime(incident.resolvedAt) })}
            </p>
          )}
        </div>
      )}
      {open && !resolved && <ResolveForm incident={incident} onDone={onChanged} />}
    </Card>
  );
}

type StatusFilter = 'ALL' | 'OPEN' | 'IN_PROGRESS' | 'RESOLVED';

/*
 * The half of this screen that was missing.
 *
 * The inbox reads depot-service's incident queue, resolves from it and counts it - and
 * nothing on any depot console could put a row into it. `POST /incidents/api/v1/incidents`
 * has been live the whole time, `endpoints.incidents.create()` has been declared the whole
 * time, and it had no caller: an operator whose power went out, or whose gallon shipment
 * arrived cracked, had a screen that could only tell them there was nothing to see.
 *
 * Same endpoint and same DTO the server already validates - title 3..120, an enum type and
 * severity, the rest optional - so nothing new is invented on either side.
 */
function ReportForm({ depotId, onDone }: { depotId: string; onDone: () => void }) {
  const { t } = useT();
  const [type, setType] = useState<DepotIncidentType>('GALLON_DAMAGE');
  const [severity, setSeverity] = useState<DepotIncidentSeverity>('MEDIUM');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [courierName, setCourierName] = useState('');
  const [orderRef, setOrderRef] = useState('');
  // CA-2-58: on a customer complaint this is also what carries it to head office —
  // a ticket nobody can call back on is a row, not a complaint.
  const [customerPhone, setCustomerPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    // Mirrors CreateIncidentDto's @MinLength(3) rather than letting the server answer 400:
    // the operator typing this is standing in a depot with the incident still happening.
    if (title.trim().length < 3) {
      setError(t('dashB.incidents.titleTooShort'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.post(
        endpoints.incidents.create(),
        {
          depotId,
          type,
          severity,
          title: title.trim(),
          description: description.trim() || undefined,
          courierName: courierName.trim() || undefined,
          orderRef: orderRef.trim() || undefined,
          customerPhone: customerPhone.trim() || undefined,
        },
        true,
      );
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('dashB.incidents.reportError'));
      setBusy(false);
    }
  }

  return (
    <Card className="flex flex-col gap-3 p-4">
      <p className="font-semibold">{t('dashB.incidents.reportTitle')}</p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={t('dashB.incidents.typeLabel')} htmlFor="i-type">
          <select
            id="i-type"
            value={type}
            onChange={(e) => setType(e.target.value as DepotIncidentType)}
            className={inputClass}
          >
            {TYPES.map((v) => (
              <option key={v} value={v}>
                {t(`dashB.incidents.type.${v}`)}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('dashB.incidents.severityLabel')} htmlFor="i-sev">
          <select
            id="i-sev"
            value={severity}
            onChange={(e) => setSeverity(e.target.value as DepotIncidentSeverity)}
            className={inputClass}
          >
            {SEVERITIES.map((v) => (
              <option key={v} value={v}>
                {t(`dashB.incidents.severity.${v}`)}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('dashB.incidents.courierLabel')} htmlFor="i-courier">
          <Input
            id="i-courier"
            value={courierName}
            onChange={(e) => setCourierName(e.target.value)}
            placeholder={t('dashB.incidents.courierPlaceholder')}
          />
        </Field>
        <Field label={t('dashB.incidents.orderRefLabel')} htmlFor="i-order">
          <Input
            id="i-order"
            value={orderRef}
            onChange={(e) => setOrderRef(e.target.value)}
            placeholder={t('dashB.incidents.orderRefPlaceholder')}
          />
        </Field>
        {/*
          * CA-2-58: only on a complaint, because only a complaint travels. Asking for a
          * number when a courier has fallen off a motorbike would be noise.
          */}
        {type === 'CUSTOMER_CONFLICT' && (
          <Field
            label={t('dashB.incidents.customerPhoneLabel')}
            htmlFor="i-phone"
            hint={t('dashB.incidents.customerPhoneHint')}
          >
            <Input
              id="i-phone"
              value={customerPhone}
              onChange={(e) => setCustomerPhone(e.target.value)}
              placeholder={t('dashB.incidents.customerPhonePlaceholder')}
            />
          </Field>
        )}
      </div>
      <Field label={t('dashB.incidents.titleLabel')} htmlFor="i-title">
        <Input
          id="i-title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={120}
          placeholder={t('dashB.incidents.titlePlaceholder')}
        />
      </Field>
      <Field label={t('dashB.incidents.descriptionLabel')} htmlFor="i-desc">
        <textarea
          id="i-desc"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={3}
          maxLength={1000}
          className={inputClass}
          placeholder={t('dashB.incidents.descriptionPlaceholder')}
        />
      </Field>
      {error && (
        <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onDone} disabled={busy}>
          {t('dashB.incidents.cancel')}
        </Button>
        <Button onClick={submit} loading={busy}>
          {t('dashB.incidents.submitReport')}
        </Button>
      </div>
    </Card>
  );
}

/**
 * CA-4-48 — the incidents nobody could review.
 *
 * A courier's field report is stored by delivery-service, and `escalatesToOps` pushes HIGH
 * severity to the ops feed. LOW and MEDIUM were, in the domain's own words, "logged for
 * later review" — but the only other read on that table was the courier's own history, so
 * the later review could be done by exactly one person: whoever wrote it. A breakdown, a
 * customer dispute, a damaged load: recorded, and invisible to the depot that had to act.
 *
 * They belong beside the depot's own incident inbox rather than inside it: this is a
 * different table with a different owner, and a courier's report has no resolve workflow.
 * The names come from the dispatch roster the console already reads — a raw driver uuid on
 * screen would be a second way of saying nothing.
 */
function CourierFieldIncidents({ depotId }: { depotId: string }) {
  const { t } = useT();
  const { customer } = useAuth();
  const rosterReadable = canReadRoster(customer?.role);
  // Flow 6a: a COURIER_INCIDENT push opens this list on the report it is about.
  const focusId = useFocusRow();
  const incidents = useAsync<FieldIncident[]>(
    () => api.get<FieldIncident[]>(endpoints.deliveries.incidents.forDepot(depotId), true),
    [depotId, focusId],
  );
  // The same roster dispatch uses. It is a name lookup, so its failure is not the list's:
  // an incident with an unresolved courier still reads, it just says less.
  const drivers = useAsync<Customer[]>(
    // SUPERVISOR reads incidents without holding the roster; the read would only 403.
    () =>
      rosterReadable
        ? api.get<Customer[]>(endpoints.auth.driversAt(depotId), true)
        : Promise.resolve([] as Customer[]),
    [depotId, rosterReadable],
  );
  const nameOf = (driverId: string) =>
    drivers.data?.find((d) => d.id === driverId)?.fullName ?? t('dashB.incidents.courierUnknown');

  const rows = incidents.data ?? [];
  return (
    <Card className="flex flex-col gap-3 p-4">
      <h3 className="font-bold">{t('dashB.incidents.fieldTitle')}</h3>
      <p className="text-sm text-muted">{t('dashB.incidents.fieldSubtitle')}</p>
      {incidents.loading ? (
        <Skeleton className="h-24 w-full" />
      ) : incidents.error ? (
        <ErrorState message={incidents.error} onRetry={incidents.reload} />
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted">{t('dashB.incidents.fieldEmpty')}</p>
      ) : (
        <ul className="divide-y divide-[color:var(--border)]">
          {rows.map((i) => (
            <li
              key={i.id}
              id={focusRowId(i.id)}
              aria-current={i.id === focusId ? 'true' : undefined}
              className={`flex flex-wrap items-start justify-between gap-2 py-2.5 ${i.id === focusId ? `${FOCUS_RING} rounded-lg` : ''}`}
            >
              <div className="min-w-0">
                <p className="text-sm font-semibold">
                  {t(`dashB.incidents.courierCategory.${i.category}`)} · {nameOf(i.driverId)}
                </p>
                <p className="text-sm text-muted">{i.description}</p>
                <p className="text-xs text-muted">{formatDateTime(i.createdAt)}</p>
                {/* CA-4-49: an expiring link the server minted for this read. The stored
                    value is the object's id, and the bucket is private — a reviewer gets a
                    fresh link, never one that keeps working. */}
                {i.photoUrl && (
                  <ExternalLink
                    href={i.photoUrl}
                    className="text-sm font-semibold text-brand-700 hover:underline"
                  >
                    {t('dashB.incidents.fieldPhoto')}
                  </ExternalLink>
                )}
              </div>
              <Badge tone={SEVERITY_BADGE[i.severity]}>
                {t(`dashB.incidents.severity.${i.severity}`)}
              </Badge>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function IncidentsBody() {
  const { t } = useT();
  const { scopedId, selected, depots, ready } = useDepot();
  const [filter, setFilter] = useState<StatusFilter>('ALL');
  const [reporting, setReporting] = useState(false);

  // Fetch the depot's incidents once (no status filter) and slice client-side so the
  // chip counts stay accurate regardless of the active filter.
  const list = useAsync<DepotIncident[]>(
    () => (scopedId ? api.get(endpoints.incidents.list({ depotId: scopedId }), true) : Promise.resolve([])),
    [scopedId],
  );

  const all = useMemo(() => list.data ?? [], [list.data]);
  const openCount = all.filter((i) => i.status === 'OPEN').length;
  const inProgressCount = all.filter((i) => i.status === 'IN_PROGRESS').length;
  const unresolved = openCount + inProgressCount;
  const shown = filter === 'ALL' ? all : all.filter((i) => i.status === filter);

  const scopedDepot = selected ?? depots.find((d) => d.id === scopedId) ?? null;

  const CHIPS: { key: StatusFilter; label: string; count?: number }[] = [
    { key: 'ALL', label: t('dashB.incidents.chipAll'), count: all.length },
    { key: 'OPEN', label: t('dashB.incidents.chipOpen'), count: openCount },
    { key: 'IN_PROGRESS', label: t('dashB.incidents.chipInProgress'), count: inProgressCount },
    { key: 'RESOLVED', label: t('dashB.incidents.chipResolved') },
  ];

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3 sm:flex-nowrap">
        <div className="flex items-center gap-2">
          <Warning size={24} weight="fill" className="text-brand-500" />
          <div>
            <h1 className="text-2xl font-bold">{t('dashB.incidents.title')}</h1>
            {scopedDepot && (
              <p className="text-[12.5px] text-[color:var(--text-muted)]">
                {scopedDepot.name} · {t('dashB.incidents.open', { n: unresolved })}
              </p>
            )}
          </div>
        </div>
        {scopedId && (
          <Button variant={reporting ? 'ghost' : 'secondary'} onClick={() => setReporting((v) => !v)}>
            {reporting ? t('dashB.incidents.cancel') : t('dashB.incidents.reportTitle')}
          </Button>
        )}
      </div>

      {reporting && scopedId && (
        <ReportForm
          depotId={scopedId}
          onDone={() => {
            setReporting(false);
            list.reload();
          }}
        />
      )}

      <div className="flex flex-wrap gap-2">
        {CHIPS.map((c) => (
          <button key={c.key} type="button" className="tap-44" onClick={() => setFilter(c.key)} aria-pressed={filter === c.key}>
            <Chip tone={filter === c.key ? 'ink' : 'outline'}>
              {c.label}
              {c.count != null && ` · ${c.count}`}
            </Chip>
          </button>
        ))}
      </div>

      {ready && depots.length === 0 ? (
        <CenterState title={t('dashB.incidents.noDepots')} icon={<Warning size={40} weight="fill" />}>
          {t('dashB.incidents.noDepotsBody')}
        </CenterState>
      ) : list.loading ? (
        <Skeleton className="h-64 w-full" />
      ) : list.error ? (
        <ErrorState message={list.error} onRetry={list.reload} />
      ) : shown.length === 0 ? (
        <CenterState title={t('dashB.incidents.noIncidents')} icon={<Warning size={40} weight="fill" />}>
          {filter === 'ALL' ? t('dashB.incidents.emptyAll') : t('dashB.incidents.emptyFilter')}
        </CenterState>
      ) : (
        <div className="flex flex-col gap-3">
          {shown.map((incident) => (
            <IncidentCard key={incident.id} incident={incident} onChanged={list.reload} />
          ))}
        </div>
      )}

      {scopedId && <CourierFieldIncidents depotId={scopedId} />}
    </div>
  );
}

function Gate() {
  const { t } = useT();
  const { customer } = useAuth();
  if (!canViewIncidents(customer?.role)) {
    return (
      <CenterState title={t('dashB.incidents.gateTitle')} icon={<Lock size={40} weight="fill" />}>
        {t('dashB.incidents.gateBody')}
      </CenterState>
    );
  }
  return <IncidentsBody />;
}

export default function IncidentsPage() {
  return (
    <RequireAuth>
      <Gate />
    </RequireAuth>
  );
}
