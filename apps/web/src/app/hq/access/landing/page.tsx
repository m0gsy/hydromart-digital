'use client';

import Link from 'next/link';
import { useState } from 'react';
import { ArrowLeft, MapPin, SquaresFour } from '@phosphor-icons/react';

import { type Capability, type Role } from '@hydromart/access';
import { HQ_GROUPS, hqHubsFor, hqItemsForRole } from '@/lib/hq-nav';
import { Card, Chip } from '@/components/ui';
import { useT } from '@/lib/locale-context';
import { consoleHome } from '@/lib/roles';

import { useEffectiveCapabilities, type CapabilityHolders } from '@/lib/use-effective-capabilities';

// Full rail size (every ready surface) — the denominator for the visible/total counter.
const TOTAL_SURFACES = HQ_GROUPS.flatMap((g) => g.items).length;

const ROLES: Role[] = [
  'SUPER_ADMIN',
  'HEAD_OFFICE',
  'DIREKTUR',
  'MANAGER',
  'SUPERVISOR',
  'ASSISTANT_SUPERVISOR',
  'KEPALA_DEPOT',
  'STAFF_DEPOT',
  'FRANCHISE_OWNER',
  'FINANCE',
  'MARKETING',
];

function capCount(holdersByCap: CapabilityHolders, role: Role): number {
  return (Object.keys(holdersByCap) as Capability[]).filter((c) =>
    (holdersByCap[c] as readonly Role[] | undefined)?.includes(role),
  ).length;
}

// Design 9a — per-role landing views. Picker on the left, preview on the right.
export default function HqLandingPage() {
  const { t } = useT();
  const [role, setRole] = useState<Role>('SUPER_ADMIN');
  // Effective matrix, not the compiled one — the counts here must move when a super admin
  // edits a cell on /hq/access.
  const holdersByCap = useEffectiveCapabilities();

  // Regroup the visible rail under its section headers (spec 9a railPreview) through the
  // SAME function the real rail uses. This screen exists to answer "what does this role
  // see", so a private copy of the filter would let it answer wrongly the moment the two
  // drift — which is exactly what happened when items gained per-capability gates.
  // Non-HQ roles get no groups → noMenu.
  // PR-3c: the rail is hubs now; forms are buttons on their lists, not rail rows.
  const railGroups = hqHubsFor(role);
  const visibleCount = hqItemsForRole(role).length;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link
          href="/hq/access"
          className="tap-44 mb-3 inline-flex items-center gap-1.5 text-sm font-semibold text-brand-700 transition-colors hover:text-brand-800"
        >
          <ArrowLeft size={16} weight="bold" />
          {t('hq.landing.back')}
        </Link>
        <div className="flex items-center gap-2">
          <SquaresFour size={24} weight="fill" className="text-brand-500" />
          <h1 className="text-2xl font-bold">{t('hq.landing.title')}</h1>
        </div>
        <p className="mt-1 text-sm text-muted">{t('hq.landing.subtitle')}</p>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,260px)_1fr]">
        {/* Role picker */}
        <Card className="flex flex-col gap-1 p-2">
          <p className="px-2 py-1.5 text-[11px] font-extrabold uppercase tracking-wide text-muted">
            {t('hq.landing.pickRole')}
          </p>
          {ROLES.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setRole(r)}
              aria-pressed={role === r}
              className={
                'tap-44 flex items-center justify-between rounded-lg px-3 py-2.5 text-left text-sm transition-colors ' +
                (role === r
                  ? 'bg-brand-50 font-bold text-brand-800'
                  : 'font-medium text-muted hover:bg-[color:var(--surface-soft)]')
              }
            >
              <span>{t(`hq.roles.${r}`)}</span>
              <span className="text-xs tabular-nums text-muted">{capCount(holdersByCap, r)}</span>
            </button>
          ))}
        </Card>

        {/* Preview */}
        <Card className="flex flex-col gap-5 p-5">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-lg font-bold">{t(`hq.roles.${role}`)}</h2>
            <Chip tone="tint">{t('hq.landing.capsCount', { n: capCount(holdersByCap, role) })}</Chip>
          </div>

          <div className="flex flex-col gap-1.5">
            <p className="text-xs font-medium uppercase tracking-wide text-muted">
              {t('hq.landing.landsAt')}
            </p>
            <span className="inline-flex w-fit items-center gap-2 rounded-lg bg-[color:var(--surface-soft)] px-3 py-2 font-mono text-sm">
              <MapPin size={16} weight="fill" className="text-brand-600" />
              {/* Where web sign-in sends this role, from the same gates sign-in uses: the
                  hand-kept table here had drifted (a courier shown /dashboard/orders, really
                  /driver). ponytail: compiled defaults — a matrix override on ANOTHER role is
                  not reflected; the Ops app sends a manager to /m/manager instead. */}
              {consoleHome(role)}
            </span>
          </div>

          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium uppercase tracking-wide text-muted">
                {t('hq.landing.menuSeen')}
              </p>
              {railGroups.length > 0 && (
                <span className="text-xs font-bold tabular-nums text-brand-600">
                  {visibleCount}/{TOTAL_SURFACES} {t('hqFix.surfaces')}
                </span>
              )}
            </div>
            {railGroups.length === 0 ? (
              <p className="text-sm text-muted">{t('hq.landing.noMenu')}</p>
            ) : (
              <div className="flex flex-col gap-4">
                {railGroups.map((g) => (
                  <div key={g.headKey} className="flex flex-col gap-2">
                    <p className="text-[11px] font-extrabold uppercase tracking-[0.06em] text-brand-600">
                      {t(`hq.groups.${g.headKey}`)}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {g.items.map((item) => (
                        <Chip key={item.href} tone="outline">
                          {t(`hq.nav.${item.labelKey}`)}
                        </Chip>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </Card>
      </div>
    </div>
  );
}
