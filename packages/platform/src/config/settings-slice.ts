import { BadRequestException, Logger } from '@nestjs/common';

import { coerce, SettingRow, SettingsCache, SettingType, SettingsSource } from './settings';
import { AuthenticatedUser } from '../http/authenticated-user';
import { recordAuditEvent } from '../nest/audit-trail';
import { scopedDepotSet } from '../nest/depot-scope';

/** One tunable a service exposes on its settings screen. */
export interface SettingDef {
  key: string;
  label: string;
  type: SettingType;
  unit?: string;
  envDefault: number | string;
  min?: number;
  max?: number;
  /**
   * `string` settings only: a regex the value must match, source form, anchored by the
   * author. `min`/`max` cannot police a string, and a free-text tunable that something
   * downstream has to parse — a slot list, a code format — fails at the reader rather
   * than at the person who typed it otherwise.
   */
  pattern?: string;
  /** true = GLOBAL scope only; a per-depot override is refused. */
  global?: boolean;
  /**
   * true = DEPOT scope only; a GLOBAL value is refused. For a value that describes one depot
   * (where it stands), so a network default would put every other depot in the wrong place.
   */
  depotOnly?: boolean;
}

/** Per key, the depots that replaced the network value (the GLOBAL view of `schema`). */
export type SettingOverrides = Record<string, Array<{ depotId: string; value: string }>>;

/**
 * The GLOBAL view of `schema` (no depot named) lists, per key, EVERY depot that replaced the
 * network value and what it runs on: the platform fee agreed with each depot, its discounts, its
 * fees. That is what a head-office screen wants and what a depot-scoped reader must not get: the
 * route names no depot, so DepotScopeGuard has nothing to compare, and `settingsRead` reaches a
 * MANAGER and a franchise owner. An owner reading another franchisee's agreed fee is the case that
 * matters.
 *
 * A caller with no depot scope (head office and the like) gets the answer unchanged; a scoped one
 * gets only the rows of its own depots, none when it has no depot. It narrows rather than refuses:
 * the network defaults it also reads are `settingsRead`'s to show, and only the per-depot rows
 * belong to somebody else.
 */
export function narrowSettingsSchema<T extends { defs: SettingDef[]; overrides?: SettingOverrides }>(
  user: AuthenticatedUser | undefined,
  schema: T,
): T {
  if (!schema.overrides) return schema;
  const scope = scopedDepotSet(user);
  if (!scope) return schema;
  const mine = new Set(scope);
  const overrides: SettingOverrides = {};
  for (const [key, rows] of Object.entries(schema.overrides)) {
    const own = rows.filter((row) => mine.has(row.depotId));
    if (own.length > 0) overrides[key] = own;
  }
  return { ...schema, overrides };
}

export interface SettingsSliceRepository extends SettingsSource {
  upsert(row: SettingRow & { updatedBy: string }): Promise<void>;
  remove(scope: 'GLOBAL' | 'DEPOT', depotId: string | null, key: string): Promise<void>;
}

export interface PutSettingInput {
  scope: 'GLOBAL' | 'DEPOT';
  depotId: string | null;
  key: string;
  value: string;
  updatedBy: string;
}

/**
 * Refuse a value the store cannot keep as typed.
 *
 * `coerce` is deliberately forgiving because it also runs on the READ path, where a
 * malformed stored value must fall back rather than throw. On the WRITE path that same
 * forgiveness is a trap, and it sprang: `coerce('0.05', 'int')` is `Math.trunc(0.05)` — a
 * silent `0` — and `min: 0` then waves it through.
 *
 * Not hypothetical. Production is serving `silverDiscountPct = goldDiscountPct =
 * platinumDiscountPct = 0` right now, against coded defaults of 2/5/8. The field's unit is
 * `%` and it wants `5`; somebody typed the rate, `0.05`, and was told nothing. Every
 * customer the app calls GOLD has been paying full price since.
 *
 * A value that changes when it is stored is a unit mistake, not a rounding question. The
 * message names the unit, because naming it is the whole fix: the next person types `5`.
 */
function assertStorable(def: SettingDef, raw: string): void {
  if (def.type === 'string') return;

  const trimmed = raw.trim();
  const n = Number(trimmed);
  if (trimmed === '' || !Number.isFinite(n)) {
    // Today this stores 0 — the same silent zero, by the other door.
    throw new BadRequestException(
      `${def.key} must be a number${def.unit ? ` in ${def.unit}` : ''} — got "${raw}"`,
    );
  }
  if ((def.type === 'int' || def.type === 'money') && !Number.isInteger(n)) {
    const advice =
      def.unit === '%' ? 'Enter the percentage itself (5, not 0.05).' : 'Enter a whole number.';
    throw new BadRequestException(
      `${def.key} is a whole number${def.unit ? ` in ${def.unit}` : ''}, so "${raw}" would be stored as ${Math.trunc(n)}. ${advice}`,
    );
  }
}

/**
 * Q-1: seven services shipped a byte-identical copy of this class — same three
 * methods, same four validation messages, same cache handling. The only real
 * variation was the defs table each one owns, and referral-service's "every
 * tunable here is global" note, which is now just `global: true` on its defs.
 *
 * Services subclass this and pass their own defs; the schema/put/reset behaviour
 * lives in one place, which is also the only reason Q-7's TTL fix was a one-line
 * change instead of seven.
 */
export abstract class SettingsSliceService {
  private static readonly logger = new Logger(SettingsSliceService.name);

  protected constructor(
    protected readonly repo: SettingsSliceRepository,
    public readonly cache: SettingsCache,
    protected readonly defs: SettingDef[],
    protected readonly defByKey: Record<string, SettingDef>,
  ) {}

  async schema(depotId: string | null): Promise<{
    defs: SettingDef[];
    effective: Record<string, number | string>;
    /** GLOBAL view only (no depotId): where a depot replaced the value shown. */
    overrides?: SettingOverrides;
  }> {
    // Q-7: a read, so the cache's own TTL decides whether this costs a query.
    await this.cache.ensureFresh();
    const effective: Record<string, number | string> = {};
    for (const def of this.defs) {
      effective[def.key] = this.cache.effective(def.key, def.type, def.envDefault, depotId);
    }
    if (depotId !== null) return { defs: this.defs, effective };
    // The network value is not what a depot with its own row runs on, and an edit here does
    // not reach it: the GLOBAL view says which depots those are.
    const rows = this.cache.depotRows();
    const overrides: SettingOverrides = {};
    for (const def of this.defs) {
      const own = rows.filter((r) => r.key === def.key);
      if (own.length > 0) {
        overrides[def.key] = own.map((r) => ({ depotId: r.depotId as string, value: r.value }));
      }
    }
    return { defs: this.defs, effective, overrides };
  }

  /**
   * Every check `put` makes before it writes, runnable on its own. A bulk import validates
   * all of a row's settings first and writes only if they all pass, so a bad third value
   * cannot leave the first two stored.
   */
  validate(input: Pick<PutSettingInput, 'scope' | 'depotId' | 'key' | 'value'>): {
    def: SettingDef;
    coerced: number | string;
  } {
    const def = this.defByKey[input.key];
    if (!def) {
      throw new BadRequestException(`Unknown setting: ${input.key}`);
    }
    if (input.scope === 'DEPOT' && !input.depotId) {
      throw new BadRequestException('depotId required for a DEPOT override');
    }
    if (def.global && input.scope === 'DEPOT') {
      throw new BadRequestException(`${input.key} is a global-only setting; no per-depot override`);
    }
    if (def.depotOnly && input.scope === 'GLOBAL') {
      throw new BadRequestException(`${input.key} is a per-depot setting; no network default`);
    }
    assertStorable(def, input.value);
    const coerced = coerce(input.value, def.type);
    if (def.type === 'string' && def.pattern && !new RegExp(def.pattern).test(String(coerced))) {
      throw new BadRequestException(`${input.key} must match ${def.pattern}`);
    }
    // A `string` def with a range is a number kept as text, where '' means "not set" (a
    // coordinate): anything else in it must be a number in that range.
    const ranged =
      def.type !== 'string' ||
      (input.value.trim() !== '' && (def.min != null || def.max != null));
    if (ranged) {
      const n = Number(coerced);
      if (!Number.isFinite(n)) {
        throw new BadRequestException(`${input.key} must be a number — got "${input.value}"`);
      }
      if (def.min != null && n < def.min) {
        throw new BadRequestException(`${input.key} below min ${def.min}`);
      }
      if (def.max != null && n > def.max) {
        throw new BadRequestException(`${input.key} above max ${def.max}`);
      }
    }
    return { def, coerced };
  }

  async put(input: PutSettingInput): Promise<void> {
    const { def, coerced } = this.validate(input);
    // The value being replaced, read before the write, because "changed to 5" without
    // "from 0" does not answer the question anybody asks this trail.
    const previous = this.cache.effective(
      input.key,
      def.type,
      def.envDefault,
      input.scope === 'GLOBAL' ? null : input.depotId,
    );
    await this.repo.upsert({
      scope: input.scope,
      depotId: input.scope === 'GLOBAL' ? null : input.depotId,
      key: input.key,
      value: String(coerced),
      updatedBy: input.updatedBy,
    });
    // A write, not a read: the caller must see its own edit, TTL or no TTL.
    await this.cache.refresh();
    await this.audit('settings.changed', input.updatedBy, input.key, {
      scope: input.scope,
      depotId: input.scope === 'GLOBAL' ? null : input.depotId,
      from: previous,
      to: coerced,
      unit: def.unit,
    });
  }

  async reset(
    scope: 'GLOBAL' | 'DEPOT',
    depotId: string | null,
    key: string,
    resetBy = '',
  ): Promise<void> {
    if (scope === 'DEPOT' && !depotId) {
      throw new BadRequestException('depotId required for a DEPOT override');
    }
    await this.repo.remove(scope, scope === 'GLOBAL' ? null : depotId, key);
    await this.cache.refresh();
    await this.audit('settings.reset', resetBy, key, {
      scope,
      depotId: scope === 'GLOBAL' ? null : depotId,
    });
  }

  /**
   * CA-2-67: every tunable in this store is a business number — commission rates, the
   * absence fine, the delivery radius, the tax rounding method — and changing one changed
   * nothing that could be looked up afterwards. Eight services subclass this, so the trail
   * had eight holes and one place to close them.
   *
   * Fail-open like the rest of the trail (see recordAuditEvent): a setting that has already
   * been written and re-cached cannot be rolled back because its record did not post.
   *
   * ponytail: the ingest config is read from the environment rather than threaded through
   * eight subclass constructors and eight ConfigServices. `AUTH_SERVICE_URL` and
   * `INTERNAL_SERVICE_KEY` are the same two names in all eighteen services and are already
   * validated at boot by each one's env.validation — this reads the value those checks
   * guarantee, and a blank one simply disables recording.
   */
  private async audit(
    action: string,
    actorId: string,
    key: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await recordAuditEvent(
      {
        authServiceUrl: process.env.AUTH_SERVICE_URL ?? '',
        internalServiceKey: process.env.INTERNAL_SERVICE_KEY ?? '',
      },
      { action, actorId: actorId || null, target: key, metadata },
      SettingsSliceService.logger,
    );
  }
}
