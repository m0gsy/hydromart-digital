import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * What a handler is about to replace, handed to the audit trail without threading the request through.
 *
 * The recorder writes what a caller SENT. For a price, a voucher, a closed month or a payout account that is
 * half the answer: the other half is what it was before, and only the code that reads the old row knows it.
 * That code calls \`parkAuditBefore({ price: 18000 })\` where it already has the old value; the recorder, which
 * ran the handler inside this store, puts it on the row as \`before\` (redacted like the body).
 *
 * A no-op outside a request (a job, a test): nothing is thrown and nothing is kept.
 */
export interface AuditBeforeStore {
  before?: Record<string, unknown>;
}

export const auditBeforeStorage = new AsyncLocalStorage<AuditBeforeStore>();

/**
 * The values a patch is about to replace: for each field the patch sets, what the row holds now. The caller
 * has read the row already (to check it, to judge freshness), so this costs nothing.
 */
export function parkAuditBeforeOf(current: object, patch: object): void {
  const before: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const held = (current as Record<string, unknown>)[key] ?? null;
    // A date is kept as ISO text: the trail keeps depth one, and an object would read "[object]".
    before[key] = held instanceof Date ? held.toISOString() : held;
  }
  parkAuditBefore(before);
}

/** Every plain field of a row about to be removed (strings, numbers, booleans, dates): what the delete takes away. */
export function parkAuditBeforeRow(row: object): void {
  const before: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      before[key] = value;
    } else if (value instanceof Date) {
      before[key] = value.toISOString();
    }
  }
  parkAuditBefore(before);
}

export function parkAuditBefore(value: unknown): void {
  const store = auditBeforeStorage.getStore();
  if (!store || !value || typeof value !== 'object' || Array.isArray(value)) return;
  store.before = { ...(store.before ?? {}), ...(value as Record<string, unknown>) };
}
