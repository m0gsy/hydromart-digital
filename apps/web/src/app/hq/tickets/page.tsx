'use client';

import { useState } from 'react';
import { ChatCircleDots, PaperPlaneRight } from '@phosphor-icons/react';

import { HqPageHeader } from '@/components/hq/page-header';
import { TicketDetail } from '@/components/hq/ticket-detail';
import { Badge, Button, Card, Chip, ErrorState, Input, Skeleton } from '@/components/ui';
import { useToast } from '@/components/toast';
import { agoLabel } from '@/lib/hq/stubs';
import { api, ApiError } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { getSession } from '@/lib/session-store';
import { useT } from '@/lib/locale-context';
import { useAsync } from '@/lib/use-async';
import type { DepotAdmin, Page, SupportTicket, TicketPriority, TicketStatus } from '@/lib/types';

// Design 15a — support tickets. Real admin-service track: HEAD_OFFICE + SUPER_ADMIN. List
// with message threads; reply / assign / resolve mutate a ticket. The assignee is shown by
// `assigneeName` (auth-service resolves it); `assigneeId` is only the "is it assigned" flag.
type Filter = 'all' | TicketStatus;

const PRIORITY_TONE: Record<TicketPriority, 'danger' | 'warning' | 'neutral'> = {
  HIGH: 'danger',
  MEDIUM: 'warning',
  LOW: 'neutral',
};
const STATUS_TONE: Record<TicketStatus, 'success' | 'warning' | 'brand'> = {
  RESOLVED: 'success',
  ASSIGNED: 'brand',
  OPEN: 'warning',
};

function minutesAgo(iso: string): number {
  return Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
}

export default function HqTicketsPage() {
  const { t } = useT();
  const { toast } = useToast();
  const [filter, setFilter] = useState<Filter>('all');
  /*
   * CA-2-58. A complaint used to be recorded in two systems that never saw each
   * other: here, and as a CUSTOMER_CONFLICT incident in the depot's own inbox. A
   * ticket could not even name a depot, so head office could not ask the one
   * question this queue exists for — which depot is this about.
   */
  const [depotFilter, setDepotFilter] = useState('');
  /*
   * The network's depots, read the way every other /hq screen reads them — NOT through
   * `useDepot()`. HQ is network-scoped and its layout mounts no `DepotProvider` on purpose,
   * so `useDepot()` here threw "useDepot must be used within <DepotProvider>" on every
   * render and the whole page became the root error screen. That shipped with CA-2-58 and
   * nothing caught it: every test of this page mocked `useDepot`, which is exactly the one
   * call that could not work.
   *
   * A failed read costs the filter its names, never the queue: a ticket then shows its
   * depot's raw id, and "all depots" still works.
   */
  // ponytail: first 100 depots, like broadcast/compare/commission; page it (readAllPages, as
  // hq/hierarchy does) once the network outgrows one page.
  const depotList = useAsync<Page<DepotAdmin>>(() =>
    api.getCached(endpoints.depots.manage({ limit: 100 }), true),
  );
  const depots = depotList.data?.items ?? [];
  const depotName = (id: string | null) =>
    id ? (depots.find((d) => d.id === id)?.name ?? id) : null;
  // Which ticket's thread is open. One at a time: a queue with every thread expanded is
  // a queue nobody can scan.
  const [openId, setOpenId] = useState<string | null>(null);
  /*
   * `rows` rather than `query.data` everywhere below, and the guard is the point.
   *
   * The screen read the payload as an array and never checked. `(query.data ?? []).length`
   * on an object is `undefined`, which is not `=== 0`, so the empty branch is skipped and
   * `.map` runs on something that has none — an uncaught TypeError that kills the WHOLE
   * page, because there is no error boundary between here and the root. Reproduced in
   * jsdom: `TypeError: (query.data ?? []).map is not a function`.
   *
   * The route itself is healthy — measured through the gateway with a real SUPER_ADMIN
   * token on 2026-09-10: `GET /admin/api/v1/tickets` → `200 []`, and a create → `201`. So
   * this is not what is failing today; it is what turns any future shape change, or any
   * proxy that wraps a body, from a wrong list into a dead screen.
   */
  const query = useAsync<SupportTicket[]>(
    () =>
      api.get(
        endpoints.admin.tickets.list({
          status: filter === 'all' ? undefined : filter,
          depotRef: depotFilter || undefined,
        }),
        true,
      ),
    [filter, depotFilter],
  );

  // An answer that is not a list is not an empty list — it is an answer nobody can render.
  const rows = Array.isArray(query.data) ? query.data : [];
  const malformed = query.data != null && !Array.isArray(query.data);

  const chips: Filter[] = ['all', 'OPEN', 'ASSIGNED', 'RESOLVED'];
  const label = (f: Filter) => (f === 'all' ? t('hq.tickets.all') : t(`hq.tickets.status.${f}`));

  async function assign(tk: SupportTicket) {
    try {
      const me = getSession()?.customer;
      await api.post(endpoints.admin.tickets.assign(tk.id), { assigneeId: me?.id ?? 'me' }, true);
      toast(t('hq.tickets.assigned'), 'success');
      query.reload();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('hq.tickets.saveError'), 'error');
    }
  }
  async function resolve(tk: SupportTicket) {
    try {
      await api.post(endpoints.admin.tickets.resolve(tk.id), {}, true);
      toast(t('hq.tickets.resolved', { subject: tk.subject }), 'success');
      query.reload();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('hq.tickets.saveError'), 'error');
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <HqPageHeader icon={ChatCircleDots} title={t('hq.tickets.title')} subtitle={t('hq.tickets.subtitle')} />

      <NewTicket onCreated={query.reload} />

      <div className="flex flex-wrap gap-2">
        {chips.map((f) => (
          <button
            key={f}
            type="button"
            onClick={() => setFilter(f)}
            aria-pressed={filter === f}
            className={`min-h-11 rounded-full border px-3.5 py-1.5 text-xs font-bold transition-colors ${
              filter === f ? 'border-brand-600 bg-brand-50 text-brand-800' : 'border-app text-muted hover:bg-[color:var(--surface-soft)]'
            }`}
          >
            {label(f)}
          </button>
        ))}
        <select
          aria-label={t('hq.tickets.depotFilter')}
          value={depotFilter}
          onChange={(e) => setDepotFilter(e.target.value)}
          className="surface-elevated min-h-11 rounded-full border border-app px-3.5 py-1.5 text-xs font-bold text-muted"
        >
          <option value="">{t('hq.tickets.allDepots')}</option>
          {depots.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
      </div>

      {query.loading ? (
        <Skeleton className="h-96 w-full" />
      ) : query.error || malformed ? (
        /*
         * The server's own words first. `useAsync` already holds a human message — the 403
         * that names the missing capability, the 502 from a service that is down — and this
         * screen threw it away for one generic line, so every different failure read as the
         * same failure and a report could only ever say "it errored". The generic line stays
         * as the fallback, because a malformed payload has no server message to show.
         */
        <ErrorState message={query.error ?? t('hq.tickets.loadError')} onRetry={query.reload} />
      ) : rows.length === 0 ? (
        <Card className="p-8">
          <p className="text-center text-sm text-muted">{t('hq.tickets.empty')}</p>
        </Card>
      ) : (
        <div className="flex flex-col gap-3">
          {rows.map((tk) => (
            <Card key={tk.id} className="flex flex-col gap-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold">{tk.subject}</span>
                  <Badge tone={PRIORITY_TONE[tk.priority]}>{t(`hq.tickets.priority.${tk.priority}`)}</Badge>
                  <Badge tone={STATUS_TONE[tk.status]}>{t(`hq.tickets.status.${tk.status}`)}</Badge>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {/* CA-2-58: which depot this is about, when it is about one. */}
                  {tk.depotRef && <Chip tone="tint">{depotName(tk.depotRef)}</Chip>}
                  {tk.orderRef && (
                    <Chip tone="outline">
                      {t('hq.tickets.order')} {tk.orderRef}
                    </Chip>
                  )}
                </div>
              </div>
              <p className="text-xs text-muted">
                {tk.customerRef} · {tk.customerPhone} ·{' '}
                {tk.assigneeId ? t('hq.tickets.assignedTo', { who: tk.assigneeName ?? t('hqFix.names.unknownUser') }) : t('hq.tickets.unassigned')}
              </p>
              {/*
                Opened on demand, and re-read rather than expanded from the row: the row is
                a snapshot from when the queue loaded, so a reply written since then is on
                the server and not here. That is the whole reason the by-id route exists.
              */}
              <button
                type="button"
                onClick={() => setOpenId((current) => (current === tk.id ? null : tk.id))}
                className="self-start text-[12.5px] font-bold text-brand-700 underline underline-offset-2"
              >
                {t(openId === tk.id ? 'hq.tickets.detailHide' : 'hq.tickets.detailShow')}
              </button>
              {openId === tk.id && <TicketDetail ticketId={tk.id} />}

              <div className="flex flex-col gap-2 rounded-xl bg-[color:var(--surface-soft)] p-3">
                {tk.messages.map((m) => (
                  <div key={m.id} className={m.authorType === 'STAFF' ? 'text-right' : ''}>
                    <span
                      className={
                        'inline-block max-w-[85%] rounded-2xl px-3 py-1.5 text-sm ' +
                        (m.authorType === 'STAFF' ? 'bg-brand-600 text-on-brand' : 'surface border border-app')
                      }
                    >
                      {m.body}
                    </span>
                    <p className="mt-0.5 text-[10.5px] text-muted">
                      {m.authorType === 'STAFF' ? t('hq.tickets.agent') : t('hq.tickets.customer')} ·{' '}
                      {agoLabel(minutesAgo(m.createdAt), t)}
                    </p>
                  </div>
                ))}
              </div>

              {tk.status !== 'RESOLVED' && <ReplyBox ticketId={tk.id} onSent={query.reload} />}

              {tk.status !== 'RESOLVED' && (
                <div className="flex justify-end gap-2">
                  {!tk.assigneeId && (
                    <Button variant="secondary" onClick={() => assign(tk)}>
                      {t('hq.tickets.assign')}
                    </Button>
                  )}
                  <Button onClick={() => resolve(tk)}>{t('hq.tickets.resolve')}</Button>
                </div>
              )}
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Open a ticket on a customer's behalf.
 *
 * The queue could be filtered, replied to, assigned and resolved — and nothing anywhere
 * could put a row in it, so every one of those acted on a list that could not grow. Staff
 * type down what the customer said; the complaint becomes the thread's first message,
 * attributed to the CUSTOMER, because that is who said it.
 */
function NewTicket({ onCreated }: { onCreated: () => void }) {
  const { t } = useT();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ subject: '', customerRef: '', customerPhone: '', orderRef: '', body: '' });

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));
  const ready = form.subject.trim() && form.customerRef.trim() && form.customerPhone.trim() && form.body.trim();

  async function submit() {
    if (!ready) return;
    setBusy(true);
    try {
      await api.post(
        endpoints.admin.tickets.create,
        {
          subject: form.subject.trim(),
          customerRef: form.customerRef.trim(),
          customerPhone: form.customerPhone.trim(),
          // Omitted rather than sent empty: an order reference of '' is not a reference.
          ...(form.orderRef.trim() ? { orderRef: form.orderRef.trim() } : {}),
          body: form.body.trim(),
        },
        true,
      );
      setForm({ subject: '', customerRef: '', customerPhone: '', orderRef: '', body: '' });
      setOpen(false);
      toast(t('hq.tickets.created'), 'success');
      onCreated();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('hq.tickets.saveError'), 'error');
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <div>
        <Button variant="secondary" onClick={() => setOpen(true)}>
          {t('hq.tickets.newTicket')}
        </Button>
      </div>
    );
  }

  return (
    <Card className="flex flex-col gap-3 p-4">
      <p className="font-semibold">{t('hq.tickets.newTicket')}</p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Input value={form.subject} onChange={set('subject')} placeholder={t('hq.tickets.subjectPlaceholder')} />
        <Input value={form.customerRef} onChange={set('customerRef')} placeholder={t('hq.tickets.customerPlaceholder')} />
        <Input value={form.customerPhone} onChange={set('customerPhone')} inputMode="tel" placeholder={t('hq.tickets.phonePlaceholder')} />
        <Input value={form.orderRef} onChange={set('orderRef')} placeholder={t('hq.tickets.orderPlaceholder')} />
      </div>
      <Input value={form.body} onChange={set('body')} placeholder={t('hq.tickets.bodyPlaceholder')} />
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={() => setOpen(false)}>
          {t('hq.common.cancel')}
        </Button>
        <Button onClick={submit} disabled={!ready} loading={busy}>
          {t('hq.tickets.createTicket')}
        </Button>
      </div>
    </Card>
  );
}

function ReplyBox({ ticketId, onSent }: { ticketId: string; onSent: () => void }) {
  const { t } = useT();
  const { toast } = useToast();
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);

  async function send() {
    const text = body.trim();
    if (!text) return;
    setBusy(true);
    try {
      await api.post(endpoints.admin.tickets.reply(ticketId), { body: text }, true);
      setBody('');
      toast(t('hq.tickets.replied'), 'success');
      onSent();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('hq.tickets.saveError'), 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex items-center gap-2">
      <Input
        value={body}
        onChange={(e) => setBody(e.target.value)}
        placeholder={t('hq.tickets.replyPlaceholder')}
        onKeyDown={(e) => {
          if (e.key === 'Enter') send();
        }}
      />
      <Button onClick={send} disabled={!body.trim()} loading={busy}>
        <PaperPlaneRight size={16} /> {t('hq.tickets.send')}
      </Button>
    </div>
  );
}
