'use client';

import { useState } from 'react';
import { actionLabel } from '@/lib/audit-action';
import { useT } from '@/lib/locale-context';

import {
  Badge,
  Card,
  ErrorState,
  Input,
  ListFooter,
  SectionHeader,
  Skeleton,
} from '@/components/ui';
import { api } from '@/lib/api';
import { useDepot } from '@/lib/depot-context';
import { endpoints } from '@/lib/endpoints';
import {
  auditChangeLines,
  auditEntityLabel,
  fmtDate,
  fmtTime,
  type AuditLog,
  type HrPage,
  type ReadableContext,
} from '@/lib/hr';
import { useDebounce } from '@/lib/use-debounce';
import { usePagedList } from '@/lib/use-paged-list';

/*
 * CA-1-18. The heading here reads "{total} entri" — the real size of the HR audit trail —
 * over its newest 100 rows. An audit trail whose older half is unreachable from the only
 * screen that renders it is not an audit trail; it is a recent-activity feed with the wrong
 * heading. 100 is the DTO's `@Max`.
 */
const PAGE_SIZE = 100;

const ACTION_TONE: Record<string, 'success' | 'warning' | 'danger' | 'neutral'> = {
  POST: 'success',
  PATCH: 'warning',
  PUT: 'warning',
  DELETE: 'danger',
};

export default function AuditPage() {
  const { t, locale } = useT();
  const { depots } = useDepot();
  const [entity, setEntity] = useState('');
  // CA-1-75: one authenticated 100-row page per keystroke, on the audit trail of all things.
  const debouncedEntity = useDebounce(entity);

  const list = usePagedList<AuditLog>(
    (page) =>
      api
        .get<HrPage<AuditLog>>(
          endpoints.hr.audit({ entity: debouncedEntity || undefined, page, pageSize: PAGE_SIZE }),
          true,
        )
        .then((p) => ({ items: p.rows, total: p.total })),
    [debouncedEntity],
  );
  const { error, loading, reload } = list;
  // What a change line says for a depot: its name, or words when this account cannot see it.
  const readable: ReadableContext = {
    t,
    locale,
    depotName: (depotId) =>
      depots.find((d) => d.id === depotId)?.name ?? t('hrFix.common.depotUnnamed'),
  };
  const changes = (l: AuditLog) => auditChangeLines(l, readable);

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      <SectionHeader
        title={t('hrFix.audit.title')}
        subtitle={
          list.rows.length > 0 ? t('hrFix.audit.entries', { n: list.total }) : undefined
        }
      />
      {/* CA-1-78: a placeholder is not a name — it disappears the moment anything is
          typed, and a screen reader announces "edit text" with nothing else. */}
      <Input
        aria-label={t('hrFix.audit.filterHint')}
        placeholder={t('hrFix.audit.filterHint')}
        value={entity}
        onChange={(e) => setEntity(e.target.value)}
        className="max-w-xs"
      />

      {loading && list.rows.length === 0 && (
        <div className="space-y-2">
          {Array.from({ length: 8 }).map((_, i) => (
            <Skeleton key={i} className="h-12" />
          ))}
        </div>
      )}
      {error && <ErrorState message={error} onRetry={reload} />}
      {!loading && !error && list.rows.length === 0 && (
        <Card className="p-8 text-center text-sm text-muted">{t('hrFix.audit.empty')}</Card>
      )}
      {list.rows.length > 0 && (
        <Card className="divide-y divide-[color:var(--border)]">
          {list.rows.map((l) => (
            /*
             * CA-1-03. This trail answered "something happened to an Employee at 14:03".
             * It could not answer either question an audit trail exists for: WHO did it,
             * and WHAT they changed. Both were already in the response — `actorId` was
             * declared on the type and never rendered, and `before`/`after` were not even
             * declared.
             */
            <div key={l.id} className="flex flex-col gap-1.5 p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 sm:flex-nowrap">
                {/* A route-shaped action ("POST employees/internal/provision") is one long
                    token; unbroken, it pushed the date 33px past a 320px screen. */}
                <Badge tone={ACTION_TONE[l.action] ?? 'neutral'}>
                  <span className="[overflow-wrap:anywhere]">{actionLabel(l.action, t)}</span>
                </Badge>
                {/* What the row is about, in words: the record's own id says nothing to a reader. */}
                <span className="min-w-0 flex-1 basis-28 truncate sm:basis-0">
                  <b>{auditEntityLabel(l.entity, t)}</b>
                </span>
                <span className="whitespace-nowrap text-xs text-muted">
                  {fmtDate(l.at)} {fmtTime(l.at)}
                </span>
              </div>
              <p className="text-xs text-muted">
                {/* hr-service names the actor (auth-service holds the accounts). An account it
                    could not name reads as such, not as the start of its id. */}
                {t('hrFix.audit.actor')}{' '}
                <span>
                  {l.actorName ??
                    (l.actorId ? t('hrFix.audit.actorUnknown') : t('hrFix.audit.actorSystem'))}
                </span>
                {l.ip ? ` · ${l.ip}` : ''}
              </p>
              {changes(l).length > 0 && (
                <ul className="flex flex-col gap-0.5 text-xs text-muted">
                  {changes(l).map((c) => (
                    <li key={c.key} className="truncate">
                      <span className="font-semibold">{c.label}</span>
                      {c.from !== undefined && `: ${c.from} → ${c.to}`}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </Card>
      )}
      <ListFooter
        shown={list.rows.length}
        total={list.total}
        hasMore={list.hasMore}
        onMore={list.loadMore}
        loading={loading}
      />
    </div>
  );
}
