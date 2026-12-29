// Per-depot editable business settings (business/settings-editor plan). Global
// default + per-depot override for tunables the server would otherwise read from
// env (delivery-service today; slices 2-5 append more service rows).
import type { Capability } from '@hydromart/access';

import { api } from './api';

export interface SettingDef {
  key: string;
  label: string;
  type: 'int' | 'number' | 'money' | 'string';
  unit?: string;
  min?: number;
  max?: number;
  envDefault: number | string;
  /** Global-only tunable: no per-depot override — server rejects a DEPOT write. */
  global?: boolean;
  /**
   * A write needs this capability ON TOP of the settings gate (the server sends it in the
   * schema). `approvalAutoPassIdr` is the one today: a manager holds the settings gate and
   * not the capability, and was shown an editable box whose save answered 403.
   */
  requires?: Capability;
  /** What a franchise owner needs instead of `requires`, for their own depot. */
  ownerRequires?: Capability;
}

export interface SettingsSchema {
  defs: SettingDef[];
  effective: Record<string, number | string>;
}

export type SettingScope = 'GLOBAL' | 'DEPOT';

// One row per service that exposes GET /settings/schema behind the gateway.
// `label` is a dictionary key, resolved by whichever settings screen renders the row —
// a module-level constant has no translator of its own.
export const SETTINGS_SERVICES = [
  { id: 'delivery', label: 'settings.svcDelivery', base: '/deliveries/api/v1' },
  { id: 'order', label: 'settings.svcOrder', base: '/orders/api/v1' },
  { id: 'payout', label: 'settings.svcPayout', base: '/payout/api/v1' },
  { id: 'loyalty', label: 'settings.svcLoyalty', base: '/loyalty/api/v1' },
  { id: 'referral', label: 'settings.svcReferral', base: '/referrals/api/v1' },
  { id: 'depot', label: 'settings.svcDepot', base: '/depots/api/v1' },
] as const;

export function fetchSettingsSchema(base: string, depotId: string | null): Promise<SettingsSchema> {
  const q = depotId ? `?depotId=${encodeURIComponent(depotId)}` : '';
  return api.get<SettingsSchema>(`${base}/settings/schema${q}`, true);
}

export function putSetting(
  base: string,
  body: { scope: SettingScope; depotId?: string; key: string; value: string },
): Promise<void> {
  return api.put(`${base}/settings`, body, true);
}

export function resetSetting(
  base: string,
  body: { scope: SettingScope; depotId?: string; key: string },
): Promise<void> {
  return api.del(`${base}/settings`, body, true);
}
