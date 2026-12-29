import { Capability } from '@hydromart/access';
import { SettingType } from '@hydromart/platform';

export interface SettingDef {
  key: string;
  label: string;
  type: SettingType;
  unit?: string;
  min?: number;
  max?: number;
  envDefault: number | string;
  /** Global-only tunable: no per-depot override is offered (server rejects DEPOT scope). */
  global?: boolean;
  /**
   * A tunable whose WRITE needs more than `depotAdmin`, at either scope.
   *
   * Most business settings are a depot's own business. One is not: the auto-pass threshold
   * decides how much money moves without a human looking at it, and the manager who decides
   * the queue is the manager who would be raising it. Named here rather than in the
   * controller so the schema read can hand the same fact to the console (`requires`), and
   * the input a role may not save is disabled instead of failing after the click.
   */
  requires?: Capability;
  /**
   * What a franchise owner needs instead of `requires`, for a depot they own (owner, 2026-12-29).
   * Unset = the setting stays with whoever holds `requires`.
   */
  ownerRequires?: Capability;
}

// Business tunables ONLY. Env keys stay the boot-time fallback; values here are the
// documented defaults so the UI can show "ikut default (N)" before any override.
// envDefault must mirror this service's env.validation.ts defaults
export const SETTING_DEFS: SettingDef[] = [
  {
    key: 'gallonDepositIdr',
    label: 'Deposit galon',
    type: 'money',
    unit: 'Rp',
    min: 0,
    max: 1000000,
    envDefault: 20000,
    // DEP-31: a refund uses the CURRENT rate, so a depot admin who changed it after customers
    // paid changed what those customers get back. Head office and the superuser only, the same
    // capability as the approval auto-pass limit. No `ownerRequires`: it is the customers' money, so a
    // franchise owner does not set it either.
    requires: 'approvalThresholdWrite',
  },
  {
    key: 'visitCheckInRadiusM',
    label: 'Radius check-in kunjungan supervisor',
    type: 'int',
    unit: 'm',
    min: 0,
    max: 5000,
    envDefault: 200,
  },
  {
    key: 'gallonMaxHoldDays',
    label: 'Batas hari galon dipinjam',
    type: 'int',
    unit: 'hari',
    min: 1,
    max: 365,
    envDefault: 14,
  },
  {
    key: 'gallonReminderEveryDays',
    label: 'Jeda pengingat galon',
    type: 'int',
    unit: 'hari',
    min: 1,
    max: 90,
    envDefault: 7,
  },
  {
    key: 'approvalAutoPassIdr',
    label: 'Batas auto-pass approval',
    type: 'money',
    unit: 'Rp',
    min: 0,
    max: 100000000,
    envDefault: 100000,
    // Owner decision D7: head office and the superuser, nobody else — see the capability. Except a
    // franchise owner at their own depot (2026-12-29): the money that passes unreviewed there is theirs.
    requires: 'approvalThresholdWrite',
    ownerRequires: 'ownerMoney',
  },
  /*
   * Customer self-pickup ("ambil sendiri") through the app: may a customer order here and collect
   * it at the depot instead of having it delivered. Born OFF — a depot opts in, because a pickup
   * order has nobody delivering it, so the depot has to be ready to hand it over at the counter.
   * order-service reads the answer off the public depot view as `acceptsPickup`.
   * `SettingType` has no boolean, so 0/1 int — the same shape as the courier self-claim switch.
   */
  {
    key: 'pickupEnabled',
    label: 'Pelanggan boleh ambil sendiri (aplikasi)',
    type: 'int',
    min: 0,
    max: 1,
    envDefault: 0,
  },
];

// Null-prototype so keys like `constructor`/`toString` don't resolve to inherited
// Object.prototype members and slip past the `if (!def) throw` unknown-key guard.
export const SETTING_DEF_BY_KEY: Record<string, SettingDef> = Object.assign(
  Object.create(null),
  Object.fromEntries(SETTING_DEFS.map((d) => [d.key, d])),
);
