/**
 * UU PDP tahap 1 — data-subject requests (item 13).
 *
 * Two rights ship first: EXPORT (give the customer a copy of what we hold) and DELETE
 * (stop holding their identity). Consent withdrawal is deliberately NOT here: consent
 * today is the signup checkbox with no record of its own, so "withdraw" would have
 * nothing to revoke. It needs a consent ledger first.
 *
 * Neither right executes on the customer's click. A request enters a queue that HEAD
 * OFFICE works through, because both are irreversible from the customer's side and an
 * account can be taken over — an automatic delete button is a takeover's best weapon.
 *
 * RESTRICT (F-019, Pasal 11) goes through the same queue: keep serving me, stop everything else.
 * Lifting it again is the customer's own click; it takes nothing away from them.
 */

export const DATA_SUBJECT_REQUEST_TYPES = ['EXPORT', 'DELETE', 'RESTRICT'] as const;
export type DataSubjectRequestType = (typeof DATA_SUBJECT_REQUEST_TYPES)[number];

// IN_PROGRESS: an approval has claimed the request and is running its side effects. It is not a
// decision - a crash mid-erasure leaves it here, and it can be resumed once the claim is stale.
export const DATA_SUBJECT_REQUEST_STATUSES = [
  'PENDING',
  'IN_PROGRESS',
  'COMPLETED',
  'REJECTED',
] as const;
export type DataSubjectRequestStatus = (typeof DATA_SUBJECT_REQUEST_STATUSES)[number];

export interface DataSubjectRequestRecord {
  id: string;
  customerId: string;
  type: DataSubjectRequestType;
  status: DataSubjectRequestStatus;
  /** Why the customer asked (DELETE) or why staff refused (REJECTED). Free text. */
  reason: string | null;
  requestedAt: Date;
  processedBy: string | null;
  processedAt: Date | null;
}

/**
 * A DELETE cannot remove everything. Records under the FINANCIAL retention class must
 * survive a tax audit for ten years (item 12), so deletion anonymises instead: every
 * identifier is destroyed, the money rows keep their amounts and lose their owner.
 *
 * This is the list of fields the anonymisation must clear. It lives in the domain so a
 * new PII column is a compile-time decision rather than something a reviewer has to
 * notice.
 */
export interface AnonymisedIdentity {
  /** Unique columns cannot simply be blanked — they get a per-account tombstone value. */
  phone: string;
  email: null;
  fullName: string;
  avatarUrl: null;
  googleSub: null;
  /** HD-8: the campaign codes go with the identity they were linked to. */
  firstSource: null;
  lastSource: null;
}

/** Tombstone that keeps the UNIQUE constraint satisfiable without carrying a number. */
export function anonymisedIdentity(customerId: string): AnonymisedIdentity {
  return {
    phone: `deleted-${customerId}`,
    email: null,
    fullName: 'Pengguna dihapus',
    avatarUrl: null,
    googleSub: null,
    firstSource: null,
    lastSource: null,
  };
}

/** Only a PENDING request can be decided; deciding twice would re-run the side effect. */
export function isDecidable(record: DataSubjectRequestRecord): boolean {
  return record.status === 'PENDING';
}

/** An approval may start on PENDING, or resume one that was claimed and never finished. */
export function isApprovable(record: DataSubjectRequestRecord): boolean {
  return record.status === 'PENDING' || record.status === 'IN_PROGRESS';
}

/**
 * F-019: how long a request may stay open before ops is told. The law gives 3x24 hours (72, see
 * apps/web/src/lib/pdp-sla.ts); at 48 there is still a day left to answer in.
 */
export const DEADLINE_ALERT_MS = 48 * 60 * 60_000;

/** How long a claim is respected before another approval may take the work over. */
export const CLAIM_STALE_MS = 10 * 60_000;
