'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft, Lock } from '@phosphor-icons/react';

import { RequireAuth } from '@/components/require-auth';
import {
  Badge,
  Button,
  Card,
  CenterState,
  ErrorState,
  Field,
  Input,
  Money,
  Skeleton,
} from '@/components/ui';
import { EntityLink } from '@/components/entity-link';
import { api, ApiError } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { entityHref, type EntityKind } from '@/lib/entity-href';
import { formatDateTime } from '@/lib/format';
import { useAuth } from '@/lib/auth-context';
import { useT } from '@/lib/locale-context';
import { canReviewApprovals } from '@/lib/roles';
import { useAsync } from '@/lib/use-async';
import type { Approval, ApprovalStatus, ApprovalType, Customer } from '@/lib/types';
import { useQueryParam } from '@/lib/use-query-param';

/**
 * PR-2a: no screen shows one stock count or one gallon record, so the subject opens the list
 * it belongs to (owner decision 2026-11-18). A cashier shift has no screen at all: text.
 */
const SUBJECT_LIST: Partial<Record<ApprovalType, EntityKind>> = {
  OPNAME_VARIANCE: 'stock',
  GALLON_VARIANCE: 'gallon',
  DEPOSIT_REFUND: 'gallon',
};

const STATUS_TONE: Record<ApprovalStatus, 'brand' | 'success' | 'danger' | 'warning'> = {
  PENDING: 'brand',
  APPROVED: 'success',
  REJECTED: 'danger',
  HELD: 'warning',
};

const num = (v: unknown) => Number(v ?? 0);

function TriStat({ label, value, tone }: { label: string; value: string; tone?: 'danger' }) {
  return (
    <div className="px-2 py-4 text-center">
      <div
        className={`text-xl font-extrabold tabular-nums ${tone === 'danger' ? 'text-[color:var(--danger)]' : ''}`}
      >
        {value}
      </div>
      <div className="mt-0.5 text-[10.5px] font-bold uppercase tracking-wide text-[color:var(--text-muted)]">
        {label}
      </div>
    </div>
  );
}

/** Type-specific snapshot: opname tri-stat, deposit/COD figure rows. */
function Snapshot({ a }: { a: Approval }) {
  const { t } = useT();
  const p = a.payload ?? {};
  if (a.type === 'OPNAME_VARIANCE') {
    const variance = num(p.variance);
    return (
      <Card className="grid grid-cols-3 divide-x divide-[color:var(--border)] p-0">
        <TriStat
          label={t('dashA.approvalDetail.system')}
          value={num(p.system).toLocaleString('id-ID')}
        />
        <TriStat
          label={t('dashA.approvalDetail.physical')}
          value={num(p.physical).toLocaleString('id-ID')}
        />
        <TriStat
          label={t('dashA.approvalDetail.variance')}
          value={`${variance > 0 ? '+' : ''}${variance.toLocaleString('id-ID')}`}
          tone={variance === 0 ? undefined : 'danger'}
        />
      </Card>
    );
  }
  if (a.type === 'DEPOSIT_REFUND') {
    return (
      <Card className="px-4 py-1">
        <RowLine label={t('dashA.approvalDetail.gallonCondition')}>
          <span className="text-sm font-semibold">{String(p.condition ?? '—')}</span>
        </RowLine>
        <RowLine label={t('dashA.approvalDetail.depositReturned')} divider>
          {/* DEPOSIT_REFUND is queued from two places: the payload key is `deposit` from one and
            `depositRefunded` from the damaged-return path. */}
          <Money amount={num(p.deposit ?? p.depositRefunded)} className="font-extrabold tabular-nums" />
        </RowLine>
      </Card>
    );
  }
  if (a.type === 'GALLON_VARIANCE') {
    return (
      <Card className="px-4 py-1">
        <RowLine label={t('dashA.approvalDetail.variance')}>
          <span className="text-sm font-extrabold tabular-nums">
            {num(p.excessGallons).toLocaleString('id-ID')} galon
          </span>
        </RowLine>
      </Card>
    );
  }
  return (
    <Card className="px-4 py-1">
      <RowLine label={t('dashA.approvalDetail.expected')}>
        <Money amount={num(p.expected)} className="font-semibold tabular-nums" />
      </RowLine>
      <RowLine label={t('dashA.approvalDetail.received')} divider>
        <Money amount={num(p.received)} className="font-semibold tabular-nums" />
      </RowLine>
    </Card>
  );
}

function RowLine({
  label,
  divider,
  children,
}: {
  label: string;
  divider?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      className={`flex items-center justify-between py-3 ${divider ? 'border-t border-[color:var(--border)]' : ''}`}
    >
      <span className="text-sm font-semibold">{label}</span>
      {children}
    </div>
  );
}

function Detail({ id }: { id: string }) {
  const { t } = useT();
  const { customer } = useAuth();
  const router = useRouter();
  const detail = useAsync<Approval>(() => api.get(endpoints.approvals.detail(id), true), [id]);
  const [note, setNote] = useState('');
  // The two accounts this screen has to name. Batched, cached, and never fatal: a decision
  // screen must render whether or not the staff directory answers.
  const ids = [detail.data?.submittedBy, detail.data?.decidedBy].filter((v): v is string =>
    Boolean(v),
  );
  /*
   * Written as a statement rather than a ternary expression on purpose.
   *
   * `scripts/check-endpoint-contracts.mjs` reads `api.<verb>(endpoints.a.b)` to check that
   * the client and the controller agree on the HTTP verb, and it reads it with a regex.
   * Inside a ternary this call was long enough that prettier broke the line after `api`,
   * the regex stopped matching, and the site was counted as one whose verb nothing
   * verifies. Hoisting the URL into a variable would silence the counter and lose the
   * check with it; keeping the call on one line is what actually restores it.
   */
  const loadNames = async (): Promise<Customer[]> => {
    if (ids.length === 0) return [];
    try {
      return await api.getCached<Customer[]>(endpoints.auth.customersByIds(ids), true);
    } catch {
      return [];
    }
  };
  const namesQ = useAsync<Customer[]>(loadNames, [ids.join(',')]);
  const who = (id: string) => {
    // CA-4-42 (sibling): `?? []` covers a directory read that THREW — the catch above
    // already does that — but not one that resolved to something which is not a list, and
    // `.find` on that blanks a screen whose stated rule is that it renders either way.
    const found = (Array.isArray(namesQ.data) ? namesQ.data : []).find((c) => c.id === id);
    // Words, not a piece of the id: the row says who asked or decided, and an id fragment says nothing.
    return found ? found.fullName || found.phone : t('labels.unnamed.staff');
  };
  const [busy, setBusy] = useState<'APPROVE' | 'REJECT' | 'HOLD' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const decide = async (decision: 'APPROVE' | 'REJECT' | 'HOLD') => {
    if (decision === 'REJECT' && note.trim() === '') {
      setError(t('dashA.approvalDetail.rejectReasonRequired'));
      return;
    }
    setBusy(decision);
    setError(null);
    try {
      await api.patch(
        endpoints.approvals.decide(id),
        { decision, note: note.trim() || undefined },
        true,
      );
      router.push('/dashboard/approvals');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t('dashA.approvalDetail.actionFailed'));
      setBusy(null);
    }
  };

  if (detail.loading) return <Skeleton className="h-72 w-full" />;
  if (detail.error) return <ErrorState message={detail.error} onRetry={detail.reload} />;
  if (!detail.data) {
    return (
      <CenterState title={t('dashA.approvalDetail.notFound')}>
        <Link href="/dashboard/approvals" className="font-bold text-brand-700">
          {t('dashA.approvalDetail.backToQueue')}
        </Link>
      </CenterState>
    );
  }

  const a = detail.data;
  const subjectKind = SUBJECT_LIST[a.type];
  const payload = a.payload ?? {};
  const pending = a.status === 'PENDING' || a.status === 'HELD';

  return (
    <div className="flex flex-col gap-4">
      <header className="flex items-center gap-3">
        <Link
          href="/dashboard/approvals"
          className="flex size-11 items-center justify-center rounded-xl border border-app"
          aria-label={t('dashA.approvalDetail.back')}
        >
          <ArrowLeft size={18} />
        </Link>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-lg font-bold">{a.title}</h1>
          <p className="truncate text-xs text-[color:var(--text-muted)]">
            {formatDateTime(a.createdAt)}
            {/* The words are shown; the id behind them only builds the link, and an item with
                no words shows nothing rather than its raw reference. */}
            {a.subjectLabel && (
              <>
                {' · '}
                <EntityLink
                  href={subjectKind ? entityHref(subjectKind, a.subjectRef, 'dashboard', customer?.role) : null}
                >
                  {a.subjectLabel}
                </EntityLink>
              </>
            )}
          </p>
        </div>
        <Badge tone={STATUS_TONE[a.status]}>{t(`dashA.approvalDetail.type.${a.type}`)}</Badge>
      </header>

      <Snapshot a={a} />

      {/*
       * CA-2-66: who asked, and who decided.
       *
       * `submittedBy` and `decidedBy` have been on the record since the first migration and
       * were on no screen. An approval queue exists to put a NAME against a decision about
       * money — a stock write-off, a deposit shortfall, a price override — and this screen
       * showed the amount, the threshold and the note while answering neither question. The
       * only place the pair could be recovered was the database.
       *
       * Names, not ids: `useAccountNames` is the resolver the other consoles already use,
       * and it falls back to a short id rather than to nothing when the directory is
       * unreadable — an unresolved id is still an answer, an empty row is not.
       */}
      <Card className="px-4 py-1">
        <RowLine label={t('dashA.approvalDetail.submittedByLabel')}>
          <span className="font-semibold">{who(a.submittedBy)}</span>
        </RowLine>
        {a.decidedBy && (
          <RowLine label={t('dashA.approvalDetail.decidedByLabel')} divider>
            <span className="text-right">
              <span className="font-semibold">{who(a.decidedBy)}</span>
              {a.decidedAt && (
                <span className="ml-2 text-xs text-[color:var(--text-muted)]">
                  {formatDateTime(a.decidedAt)}
                </span>
              )}
            </span>
          </RowLine>
        )}
        <RowLine label={t('dashA.approvalDetail.amountLabel')} divider>
          <Money
            amount={Math.abs(a.amountIdr)}
            className="font-extrabold tabular-nums text-[color:var(--danger)]"
          />
        </RowLine>
        <RowLine label={t('dashA.approvalDetail.autoPassLabel')} divider>
          <Money
            amount={a.autoPassThreshold}
            className="font-semibold tabular-nums text-[color:var(--text-muted)]"
          />
        </RowLine>
      </Card>

      {/*
        * CA-4-41 — the sentence the raiser wrote, on the desktop screen too.
        *
        * Every raiser puts an explanation in `payload.note` and neither approval screen has
        * ever rendered it, so both audiences decided money from the numbers alone.
        */}
      {typeof payload.note === 'string' && payload.note.trim() !== '' && (
        <Card className="p-4">
          <div className="text-[11px] font-bold uppercase tracking-wide text-[color:var(--text-muted)]">
            {t('dashA.approvalDetail.raiserNote')}
          </div>
          <p className="mt-1 text-sm">{payload.note}</p>
        </Card>
      )}

      {a.decisionNote && (
        <Card className="p-4">
          <div className="text-[11px] font-bold uppercase tracking-wide text-[color:var(--text-muted)]">
            {t('dashA.approvalDetail.decisionNoteTitle')}
          </div>
          <p className="mt-1 text-sm">{a.decisionNote}</p>
        </Card>
      )}

      {pending ? (
        <Card className="flex flex-col gap-3 p-4">
          <Field label={t('dashA.approvalDetail.noteLabel')} htmlFor="decide-note">
            <Input
              id="decide-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t('dashA.approvalDetail.notePlaceholder')}
            />
          </Field>
          {error && (
            <p className="text-sm font-medium text-[color:var(--danger)]" role="alert">
              {error}
            </p>
          )}
          <div className="flex gap-2">
            <Button
              variant="danger"
              onClick={() => decide('REJECT')}
              loading={busy === 'REJECT'}
              className="flex-1"
            >
              {t('dashA.approvalDetail.reject')}
            </Button>
            <Button
              variant="ghost"
              onClick={() => decide('HOLD')}
              loading={busy === 'HOLD'}
              className="flex-1"
            >
              {t('dashA.approvalDetail.hold')}
            </Button>
            <Button
              onClick={() => decide('APPROVE')}
              loading={busy === 'APPROVE'}
              className="flex-1"
            >
              {t('dashA.approvalDetail.approve')}
            </Button>
          </div>
        </Card>
      ) : (
        <p className="text-sm text-[color:var(--text-muted)]">
          {a.status === 'APPROVED'
            ? t('dashA.approvalDetail.decidedApproved')
            : t('dashA.approvalDetail.decidedRejected')}
        </p>
      )}
    </div>
  );
}

function Gate({ id }: { id: string }) {
  const { t } = useT();
  const { customer } = useAuth();
  if (!canReviewApprovals(customer?.role)) {
    return (
      <CenterState
        title={t('dashA.approvalDetail.gateTitle')}
        icon={<Lock size={40} weight="fill" />}
      >
        {t('dashA.approvalDetail.gateBody')}
      </CenterState>
    );
  }
  return <Detail id={id} />;
}

export default function ApprovalDetailPage() {
  const id = useQueryParam('id');
  return (
    <RequireAuth>
      <Gate id={id} />
    </RequireAuth>
  );
}
