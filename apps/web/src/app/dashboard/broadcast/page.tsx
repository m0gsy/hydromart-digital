'use client';

import { useState } from 'react';
import { Info, Lock, Megaphone, PaperPlaneTilt, UsersThree, Warning } from '@phosphor-icons/react';

import { WaPromoForm, WaResultsPanel, useWaMarketing } from '@/components/campaigns/wa-promo';
import { RequireAuth } from '@/components/require-auth';
import {
  Button,
  Card,
  CenterState,
  Chip,
  ErrorState,
  Field,
  Input,
  LoadError,
  Skeleton,
} from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { campaignStatusLabel } from '@/lib/code-labels';
import { endpoints } from '@/lib/endpoints';
import { formatDateTime } from '@/lib/format';
import { useAuth } from '@/lib/auth-context';
import { useDepot } from '@/lib/depot-context';
import { useConfirm } from '@/components/confirm';
import { useT } from '@/lib/locale-context';
import { canBroadcastToCouriers } from '@/lib/roles';
import { useAsync } from '@/lib/use-async';
import type { Campaign } from '@/lib/types';

// Depot -> courier broadcast (design: Depot Operator cell 6c "Broadcast ke kurir").
// Compose an in-app announcement (level Info / Mendesak / Terjadwal, title, message)
// and send to the depot's active couriers; a "Terkirim" list shows recent sends.

type BroadcastLevel = 'INFO' | 'URGENT' | 'SCHEDULED';

// Spec 11a — broadcast audience. Two different channels behind one composer: "Kurir" is the
// depot→courier in-app announcement (crm broadcasts), the three customer segments are a real
// WhatsApp campaign scoped to this depot (crm campaigns/depot, `depotCampaign` capability).
//
// Both used to go to the courier route with an `audience` field the DTO does not have, so
// behind `forbidNonWhitelisted` EVERY send was a 400 — and had one gone through, "Semua
// pelanggan" would have messaged couriers. The churn chip carried a literal 18.
type Audience = 'couriers' | 'all' | 'churn' | 'new';
const AUDIENCES: Audience[] = ['couriers', 'all', 'churn', 'new'];
const AUDIENCE_KEY: Record<Audience, string> = {
  couriers: 'mgrFix.broadcast.audCouriers',
  all: 'mgrFix.broadcast.audAll',
  churn: 'mgrFix.broadcast.audChurn',
  new: 'mgrFix.broadcast.audNew',
};

// The activity conditions each customer chip both SIZES and SENDS with — one constant, so
// the number on the chip and the audience of the blast cannot drift apart.
const AUDIENCE_CONDITIONS: Record<'all' | 'churn' | 'new', { lapsedDays?: number; newWithinDays?: number }> = {
  all: {},
  churn: { lapsedDays: 60 },
  new: { newWithinDays: 30 },
};

type Broadcast = {
  id: string;
  level: BroadcastLevel;
  title: string;
  body: string;
  createdAt: string;
  // No read/audience counts: BroadcastDto returns id, depotId, title, body, level,
  // createdBy, createdAt, read, readAt — `audienceCount` exists in no backend file, so the
  // "Terbaca 3/12 kurir" line below could only ever have been skipped. Counting an audience
  // is a feature, not a repair; the line went rather than pretend it was one request away.
};

const LEVELS: { key: BroadcastLevel; icon: typeof Info; tone: string; activeBg: string }[] = [
  { key: 'INFO', icon: Info, tone: 'text-brand-800', activeBg: 'bg-brand-50 border-brand-600' },
  { key: 'URGENT', icon: Warning, tone: 'text-white', activeBg: 'bg-[color:var(--danger)] border-[color:var(--danger)]' },
  { key: 'SCHEDULED', icon: Info, tone: 'text-brand-800', activeBg: 'bg-brand-50 border-brand-600' },
];

function Composer({ depotId, onSent }: { depotId: string; onSent: () => void }) {
  const { t } = useT();
  const [level, setLevel] = useState<BroadcastLevel>('INFO');
  const [audience, setAudience] = useState<Audience>('couriers');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Every customer chip is sized from the SAME conditions it will send with. `all` keeps
  // the cheaper audience-reach read — an empty segment is exactly "reachable at this depot".
  const toCustomers = audience !== 'couriers';
  const reach = useAsync<{ count: number } | null>(() => {
    if (!toCustomers) return Promise.resolve(null);
    if (audience === 'all') return api.get<{ count: number }>(endpoints.reports.audienceReach(depotId), true);
    return api.get<{ count: number }>(
      endpoints.segments.estimate({ depotId, ...AUDIENCE_CONDITIONS[audience] }),
      true,
    );
  }, [depotId, audience, toCustomers]);
  const audienceSize = reach.data?.count ?? null;

  const { confirm } = useConfirm();
  async function send() {
    if (!title.trim() || !body.trim()) {
      setError(t('dashA.broadcast.titleRequired'));
      return;
    }
    if (toCustomers) {
      if (
        !(await confirm({
          title: t('hrFix.confirmGap.broadcastTitle'),
          message: t('hrFix.confirmGap.broadcastMessage'),
          confirmLabel: t('hrFix.confirmGap.broadcastConfirm'),
        }))
      )
        return;
    }
    setBusy(true);
    setError(null);
    try {
      if (toCustomers) {
        // A customer blast is a WhatsApp campaign, not a courier notice. The depot's own
        // conditions ride along; the server pins the depot again from the guarded field.
        //
        // OPS-04: creating it is a DRAFT — the route's own summary says so — and this
        // screen used to stop right there. The form cleared, no error appeared, and none of
        // the customers the button had just counted were messaged. Sending is the second
        // call, and it is the one that matters.
        const draft = await api.post<{ id: string; recipients?: unknown[] }>(
          endpoints.crm.createDepotCampaign,
          {
            depotId,
            name: title.trim(),
            messageTemplate: `${title.trim()}

${body.trim()}`,
            segment: AUDIENCE_CONDITIONS[audience],
          },
          true,
        );
        await api.post(endpoints.crm.sendDepotCampaign(draft.id), undefined, true);
      } else {
        await api.post(endpoints.broadcasts.create, { depotId, level, title: title.trim(), body: body.trim() }, true);
      }
      setTitle('');
      setBody('');
      setLevel('INFO');
      onSent();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('dashA.broadcast.sendError'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="flex flex-col gap-4 p-5">
      <h2 className="text-base font-extrabold">{t('dashA.broadcast.newMessage')}</h2>
      <div>
        <p className="mb-2 text-[11.5px] font-bold">{t('mgrFix.broadcast.audienceLabel')}</p>
        <div className="flex flex-wrap gap-2">
          {AUDIENCES.map((a) => {
            const active = audience === a;
            const count = a === audience ? audienceSize : null;
            return (
              <button
                key={a}
                type="button"
                onClick={() => setAudience(a)}
                aria-pressed={active}
                className={`min-h-11 rounded-xl border px-3 py-2 text-[12px] font-extrabold transition ${
                  active ? 'border-brand-600 bg-brand-50 text-brand-800' : 'border-app bg-[color:var(--surface)] text-[color:var(--text-muted)]'
                }`}
              >
                {t(AUDIENCE_KEY[a])}
                {count != null && <span className="ml-1.5 tabular-nums opacity-70">{count.toLocaleString('id-ID')}</span>}
              </button>
            );
          })}
        </div>
        {/* No chip count is not "nobody is in this segment" — say which one it is. */}
        {reach.error && <LoadError onRetry={reach.reload} className="mt-2" />}
      </div>
      <div>
        <p className="mb-2 text-[11.5px] font-bold">{t('dashA.broadcast.levelLabel')}</p>
        <div className="flex gap-2">
          {LEVELS.map((l) => {
            const active = level === l.key;
            const Icon = l.icon;
            return (
              <button
                key={l.key}
                type="button"
                onClick={() => setLevel(l.key)}
                className={`tap-44 flex flex-1 items-center justify-center gap-1.5 rounded-xl border py-2.5 text-[12.5px] font-extrabold transition ${
                  active ? `${l.activeBg} ${l.tone}` : 'border-app bg-[color:var(--surface)] text-[color:var(--text-muted)]'
                }`}
              >
                <Icon size={14} weight="fill" />
                {t(`dashA.broadcast.level.${l.key}`)}
              </button>
            );
          })}
        </div>
      </div>
      <Field label={t('dashA.broadcast.titleLabel')} htmlFor="bc-title">
        <Input id="bc-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('dashA.broadcast.titlePlaceholder')} />
      </Field>
      <Field label={t('dashA.broadcast.bodyLabel')} htmlFor="bc-body">
        <textarea
          id="bc-body"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          rows={3}
          placeholder={t('dashA.broadcast.bodyPlaceholder')}
          className="w-full rounded-xl border border-app bg-[color:var(--surface)] px-3.5 py-3 text-[13px] outline-none focus:border-brand-600"
        />
      </Field>
      {error && (
        <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
          {error}
        </p>
      )}
      {toCustomers && (
        <p className="flex items-start gap-2 rounded-xl bg-amber-50 px-3.5 py-2.5 text-[11px] text-amber-800">
          <Info size={15} weight="fill" className="mt-0.5 shrink-0" />
          {t('mgrFix.broadcast.customerNote')}
        </p>
      )}
      <div className="flex items-center justify-between gap-3">
        <span className="flex items-center gap-2 text-xs font-semibold text-[color:var(--text-muted)]">
          <UsersThree size={16} weight="fill" className="text-brand-800" />
          {toCustomers ? t(AUDIENCE_KEY[audience]) : t('dashA.broadcast.toActiveCouriers')}
        </span>
        <Button onClick={send} loading={busy}>
          <PaperPlaneTilt size={17} weight="fill" className="mr-1.5" />
          {toCustomers && audienceSize != null
            ? t('mgrFix.broadcast.sendCustomers', { n: audienceSize })
            : t('dashA.broadcast.send')}
        </Button>
      </div>
    </Card>
  );
}

function SentList({ items }: { items: Broadcast[] }) {
  const { t } = useT();
  if (items.length === 0) {
    return <p className="py-2 text-sm text-[color:var(--text-muted)]">{t('dashA.broadcast.emptySent')}</p>;
  }
  return (
    <div className="flex flex-col gap-2.5">
      {items.map((b) => (
        <Card key={b.id} className="border-l-4 border-l-brand-600 p-3.5">
          <div className="flex items-center gap-2">
            <Chip tone={b.level === 'URGENT' ? 'amber' : 'tint'}>
              {t(`dashA.broadcast.levelBadge.${b.level}`)}
            </Chip>
            <span className="ml-auto text-[10.5px] text-[color:var(--text-muted)]">{formatDateTime(b.createdAt)}</span>
          </div>
          <p className="mt-1.5 text-[12.5px] font-extrabold">{b.title}</p>
        </Card>
      ))}
    </div>
  );
}

/** CRM-05: how the customer campaigns this person created went. */
function MyCampaigns({ version }: { version: number }) {
  const { t } = useT();
  const [openId, setOpenId] = useState<string | null>(null);
  const list = useAsync<{ items: Campaign[] }>(() => api.get(endpoints.crm.myCampaigns, true), [version]);
  const items = list.data?.items ?? [];
  if (list.loading || list.error) return null;
  return (
    <div className="flex flex-col gap-2.5" data-testid="my-campaigns">
      <p className="text-[11px] font-extrabold uppercase tracking-wide text-[color:var(--text-muted)]">
        {t('dashA.broadcast.myCampaignsLabel')}
      </p>
      {items.length === 0 ? (
        <p className="py-2 text-sm text-[color:var(--text-muted)]">{t('dashA.broadcast.myCampaignsEmpty')}</p>
      ) : (
        items.map((c) => (
          <Card key={c.id} className="p-3.5">
            <div className="flex items-center gap-2">
              <span className="text-[12.5px] font-extrabold">{c.name}</span>
              <Chip tone="tint">{campaignStatusLabel(t, c.status)}</Chip>
            </div>
            <p className="mt-1 text-[11px] text-[color:var(--text-muted)]">
              {t('dashA.broadcast.myCampaignCounts', { total: c.totalRecipients, sent: c.sentCount, failed: c.failedCount })}
            </p>
            {c.channel === 'WHATSAPP' && (
              <>
                <Button variant="ghost" onClick={() => setOpenId(openId === c.id ? null : c.id)}>
                  {t('wa.mkt.results.show')}
                </Button>
                {openId === c.id && <WaResultsPanel id={c.id} />}
              </>
            )}
          </Card>
        ))
      )}
    </div>
  );
}

function BroadcastBody() {
  const { t } = useT();
  const { scopedId, selected, depots, ready } = useDepot();
  const feed = useAsync<Broadcast[]>(
    () => (scopedId ? api.get(endpoints.broadcasts.forDepot(scopedId), true) : Promise.resolve([])),
    [scopedId],
  );
  const depot = selected ?? depots.find((d) => d.id === scopedId) ?? null;
  const marketing = useWaMarketing();
  const [version, setVersion] = useState(0);

  if (ready && depots.length === 0) {
    return (
      <CenterState title={t('dashA.broadcast.noDepotTitle')} icon={<Megaphone size={40} weight="fill" />}>
        {t('dashA.broadcast.noDepotBody')}
      </CenterState>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center gap-2">
        <Megaphone size={24} weight="fill" className="text-brand-500" />
        <div>
          <h1 className="text-2xl font-bold">{t('dashA.broadcast.heading')}</h1>
          {depot && <p className="text-[12.5px] text-[color:var(--text-muted)]">{t('dashA.broadcast.viaCourierNotif', { name: depot.name })}</p>}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_360px]">
        <div className="flex flex-col gap-5">
          {scopedId && <Composer depotId={scopedId} onSent={feed.reload} />}
          {scopedId && marketing && <WaPromoForm depotId={scopedId} onCreated={() => setVersion((v) => v + 1)} />}
        </div>
        <div className="flex flex-col gap-3">
          <p className="text-[11px] font-extrabold uppercase tracking-wide text-[color:var(--text-muted)]">{t('dashA.broadcast.sentLabel')}</p>
          {feed.loading ? (
            <Skeleton className="h-40 w-full" />
          ) : feed.error ? (
            <ErrorState message={feed.error} onRetry={feed.reload} />
          ) : (
            <SentList items={feed.data ?? []} />
          )}
          <MyCampaigns version={version} />
        </div>
      </div>
    </div>
  );
}

function Gate() {
  const { t } = useT();
  const { customer } = useAuth();
  if (!canBroadcastToCouriers(customer?.role)) {
    return (
      <CenterState title={t('dashA.broadcast.gateTitle')} icon={<Lock size={40} weight="fill" />}>
        {t('dashA.broadcast.gateBody')}
      </CenterState>
    );
  }
  return <BroadcastBody />;
}

export default function BroadcastPage() {
  return (
    <RequireAuth>
      <Gate />
    </RequireAuth>
  );
}
