'use client';

import { useEffect, useState } from 'react';
import { useT } from '@/lib/locale-context';

import { useConfirm } from '@/components/confirm';
import { HrDepotPicker } from '@/components/hr/depot-picker';
import { useToast } from '@/components/toast';
import { Button, Card, ErrorState, Input, SectionHeader, Skeleton } from '@/components/ui';
import { useAuth } from '@/lib/auth-context';
import { api, ApiError } from '@/lib/api';
import { useDepot } from '@/lib/depot-context';
import { endpoints } from '@/lib/endpoints';
import type { SettingsSchema } from '@/lib/hr';
import { isSuperAdmin } from '@/lib/roles';
import { useAsync } from '@/lib/use-async';

/**
 * The two halves of the attendance point. Named here, unlike `long` and `global`, because the
 * line under them is about these keys alone: where the fence centre comes from when they are
 * empty — the depot's own master location, as for the courier fence.
 */
const POINT_KEYS = ['geofenceLat', 'geofenceLng'];

export default function HrSettingsPage() {
  const { t } = useT();
  const { customer } = useAuth();
  const { toast } = useToast();
  const { confirm } = useConfirm();
  // The picker's own list (same context, no second fetch): names for the override line, and
  // the picked depot's master location.
  const { depots } = useDepot();
  const superAdmin = isSuperAdmin(customer?.role);
  const [scope, setScope] = useState<'GLOBAL' | 'DEPOT'>('GLOBAL');
  const [depotId, setDepotId] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const picked = scope === 'DEPOT' ? depots.find((d) => d.id === depotId) : undefined;
  const depotName = (id: string) =>
    depots.find((d) => d.id === id)?.name ?? t('hrFix.common.depotUnnamed');

  const effDepot = scope === 'DEPOT' && depotId ? depotId : undefined;
  const { data, error, loading, reload } = useAsync<SettingsSchema>(
    () => api.get<SettingsSchema>(endpoints.hr.settingsSchema(effDepot), true),
    [effDepot],
  );

  /**
   * Typed values belong to the scope they were typed in. Switching GLOBAL→DEPOT (or to another
   * depot) used to keep them: the box still showed the old number and `save` still read it, so
   * Simpan wrote a value meant for the whole network as one depot's override. Payroll settings
   * — late fines, absence rates — with no trace of where the number came from.
   */
  useEffect(() => {
    setDrafts({});
  }, [scope, depotId]);

  async function save(key: string) {
    // Only what was actually TYPED. Falling back to the effective value made Simpan on an
    // untouched row persist the INHERITED number as an explicit override — a depot silently
    // pinned to today's global default, which then stopped following it.
    const value = drafts[key];
    if (value === undefined) {
      toast(t('hrFix.settings.noChange'), 'error');
      return;
    }
    if (scope === 'DEPOT' && !depotId) {
      toast(t('hrFix.settings.needDepotId'), 'error');
      return;
    }
    try {
      await api.put(
        endpoints.hr.putSetting,
        { scope, depotId: scope === 'DEPOT' ? depotId : undefined, key, value },
        true,
      );
      toast(t('hrFix.settings.saved'));
      reload();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : t('hrFix.settings.saveFailed'), 'error');
    }
  }

  async function reset(key: string) {
    // CA-1-13: these are the fine rates and absence deductions. Removing an override does
    // not restore a blank — it puts the row back on whatever the wider scope says, which
    // is a different number, applied to everybody's pay, with no undo on this screen.
    const ok = await confirm({
      title: t('hrFix.settings.reset'),
      message: t('hrFix.settingsExtra.resetConfirm', {
        scope: scope === 'DEPOT' ? t('hrFix.settings.scopeDepot') : t('hrFix.settings.scopeGlobal'),
      }),
      confirmLabel: t('hrFix.settings.reset'),
    });
    if (!ok) return;
    try {
      await api.del(
        endpoints.hr.resetSetting,
        { scope, depotId: scope === 'DEPOT' ? depotId : undefined, key },
        true,
      );
      toast(t('hrFix.settingsExtra.overrideRemoved'));
      reload();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : t('hrFix.settingsExtra.resetFailed'), 'error');
    }
  }

  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <SectionHeader title={t('hrFix.settings.title')} subtitle={t('hrFix.settings.subtitle')} />

      <Card className="flex flex-wrap items-end gap-3 p-4">
        <label className="text-sm">
          {t('hrFix.settings.scopeLabel')}
          <select
            value={scope}
            onChange={(e) => setScope(e.target.value as 'GLOBAL' | 'DEPOT')}
            className="surface-elevated block rounded-lg border border-app px-3 py-2.5 text-sm"
          >
            {/* CA-1-86: the two options said GLOBAL and DEPOT — database values on the
                screen that decides whether a number binds one depot or the whole network. */}
            <option value="GLOBAL">{t('hrFix.settings.scopeOptionGlobal')}</option>
            <option value="DEPOT">{t('hrFix.settings.scopeOptionDepot')}</option>
          </select>
        </label>
        {/* G-1: was `placeholder={t('hrFix.settings.depotIdHint')}`, next to a depot list this app already holds. */}
        {scope === 'DEPOT' && (
          <HrDepotPicker value={depotId} onChange={setDepotId} includeEmpty={t('hrFix.settings.pickDepot')} />
        )}
      </Card>

      {scope === 'GLOBAL' && !superAdmin && (
        <p className="text-sm text-[color:var(--warning)]">{t('hrFix.settings.globalOnly')}</p>
      )}

      {loading && <Skeleton className="h-64" />}
      {error && <ErrorState message={error} onRetry={reload} />}
      {data && (
        <Card className="divide-y divide-[color:var(--border)]">
          {data.defs.map((d) => {
            // Global-only keys: no per-depot override, and only SUPER_ADMIN may write the global one.
            // Depot-only keys (the attendance point): there is no network default to write. One
            // point for the whole network would put every other depot's staff kilometres off it.
            const locked =
              (!!d.global && (scope === 'DEPOT' || !superAdmin)) || (!!d.depotOnly && scope === 'GLOBAL');
            // Only the network view carries them, and `data` outlives a scope switch while the next
            // read is in flight — so asked of the scope, not of the data alone.
            const overrides = scope === 'GLOBAL' ? data.overrides?.[d.key] : undefined;
            return (
            <div key={d.key} className="flex flex-wrap items-center justify-between gap-3 p-4">
              <div className="min-w-0 break-words">
                <p className="font-medium">{d.label ?? d.key}</p>
                {/* The format, not only the value: "10000,15000,20000" is unguessable from an
                    empty box, and the server rejects anything else outright. */}
                {d.unit && (
                  <p className="text-xs text-muted">
                    {t('hrFix.settings.formatLabel')}: {d.unit}
                  </p>
                )}
                <p className="text-xs text-muted">
                  {t('hrFix.settings.effectiveLabel')}:{' '}
                  {String(data.effective[d.key] ?? '') || t('hrFix.settings.notFilled')}
                </p>
                {d.global && <p className="text-xs text-muted">{t('hrFix.settings.globalOnlyKey')}</p>}
                {d.depotOnly && scope === 'GLOBAL' && (
                  <p className="text-xs text-muted">{t('hrFix.settings.depotOnlyKey')}</p>
                )}
                {/* A network default says nothing about the depots that replaced it; this does.
                    An empty row is a real override too (an empty point = the depot's own location). */}
                {!!overrides?.length && (
                  <p className="text-xs text-muted">
                    {t('hrFix.settings.overriddenBy', {
                      list: overrides
                        .map((o) => `${depotName(o.depotId)} ${o.value ? `(${o.value})` : t('hrFix.settings.notFilled')}`)
                        .join(', '),
                    })}
                  </p>
                )}
                {POINT_KEYS.includes(d.key) && picked?.lat != null && picked.lng != null && (
                  <p className="text-xs text-muted">
                    {t('hrFix.settings.masterLocation', { lat: picked.lat, lng: picked.lng })}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-start gap-2 sm:flex-nowrap">
                {/* CONTROLLED, and keyed to the scope: an uncontrolled box kept the previous
                    scope's number on screen after the switch, which is half of how a GLOBAL
                    value came to be written as a DEPOT override. */}
                {/*
                  CA-1-41: a `w-32` box for a 4.2 KB regulation table is a value nobody can
                  read, check or paste into. `long` comes from the DEF, not from a hardcoded
                  list of key names here — the server already knows which of its settings is
                  a document.

                  `aria-label` is not decoration: `scripts/check-a11y.mjs` RULE 4 fails a
                  bare <textarea>, and rightly — the label above is a <p>, not a <label>, so
                  without this the control has no accessible name at all.
                */}
                {d.long ? (
                  <textarea
                    aria-label={d.label ?? d.key}
                    value={drafts[d.key] ?? String(data.effective[d.key] ?? '')}
                    placeholder={d.unit ?? ''}
                    onChange={(e) => setDrafts((p) => ({ ...p, [d.key]: e.target.value }))}
                    rows={6}
                    spellCheck={false}
                    className="min-h-[7rem] w-full flex-1 rounded-[10px] border border-app bg-[color:var(--surface-elevated)] p-2 font-mono text-[12px] outline-none"
                  />
                ) : (
                  <Input
                    aria-label={d.label ?? d.key}
                    value={drafts[d.key] ?? String(data.effective[d.key] ?? '')}
                    placeholder={d.unit ?? ''}
                    onChange={(e) => setDrafts((p) => ({ ...p, [d.key]: e.target.value }))}
                    className="w-32"
                    disabled={locked}
                  />
                )}
                <Button variant="secondary" disabled={locked} onClick={() => save(d.key)}>
                  {t('hrFix.settings.save')}
                </Button>
                <Button variant="ghost" disabled={locked} onClick={() => reset(d.key)}>
                  {t('hrFix.settings.reset')}
                </Button>
              </div>
            </div>
            );
          })}
        </Card>
      )}
    </div>
  );
}
