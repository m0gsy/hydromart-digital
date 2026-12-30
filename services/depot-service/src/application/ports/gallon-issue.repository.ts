// Gallon-issue domain vocabulary (PRD Module 11c). The mirror of retur galon: empties
// handed OUT on deposit. Issues carry no condition (nothing to grade on the way out), so
// — unlike gallon-return — there is no enum; the record shape lives here, with its port.
//
// I1: the follow-up the note below promised is now built. Fulfilment writes this ledger
// through `createFromOrder`, keyed on `orderId` so an at-least-once completion fan-out
// cannot book the same deposit twice. Before that, the ledger was written by nobody but
// the manual returns screen, `depositHeld` was 0 for every depot in production, and every
// courier return therefore refunded Rp0 and queued a manager approval.
//
// Q-3: this comment used to live in src/domain/gallon-issue.ts, a file whose entire
// runtime content was `export {}` — a doc comment nothing imported, so nobody read it
// where it mattered. The prose moved here; the module is gone.
export interface GallonIssueRecord {
  id: string;
  depotId: string;
  customerId: string | null;
  /** I1: the order fulfilment booked this issue from. Null for a staff-entered row. */
  orderId: string | null;
  quantity: number;
  depositHeld: number;
  note: string | null;
  actorId: string;
  /** DEP-07: the client's key for the submission that booked this row; null otherwise. */
  idempotencyKey?: string | null;
  createdAt: Date;
}

/** The note every imported opening balance carries; also how a re-upload is recognised. */
export const OPENING_BALANCE_NOTE = 'Saldo awal (impor)';

export interface CreateGallonIssueData {
  depotId: string;
  customerId: string | null;
  quantity: number;
  depositHeld: number;
  note: string | null;
  actorId: string;
  /** DEP-07: one random value per manual submission; the same key again is the same row. */
  idempotencyKey?: string | null;
}

/** I1: one delivery's worth of empties, booked from the order that carried them out. */
export interface CreateGallonIssueFromOrderData extends CreateGallonIssueData {
  orderId: string;
}

/** Rollup of a depot's issues (all time): empties handed out + deposit held. */
export interface GallonIssueSummary {
  issues: number;
  gallons: number;
  depositHeld: number;
}

/** One depot's all-time issue totals (network rollup). */
/** One customer's issue (or return) totals at one depot. */
export interface GallonCustomerRow {
  customerId: string;
  gallons: number;
  amountIdr: number;
}

/**
 * I2: one named customer's side of one ledger at one depot. `amountIdr` is deposit HELD on
 * the issue ledger and deposit REFUNDED on the return ledger — the same asymmetry
 * `GallonCustomerRow` already carries, kept so the two can be subtracted directly.
 */
export interface GallonCustomerBalance {
  gallons: number;
  amountIdr: number;
}

/** One issue, reduced to what aging a customer's holding needs. */
export interface GallonIssueAgeRow {
  customerId: string;
  quantity: number;
  createdAt: Date;
}

/** I5: one customer's side of one ledger, at one named depot. */
export interface GallonDepotBalance extends GallonCustomerBalance {
  depotId: string;
}

export interface GallonIssueDepotRow {
  depotId: string;
  gallons: number;
  depositHeld: number;
}

export interface GallonIssueRepository {
  create(data: CreateGallonIssueData): Promise<GallonIssueRecord>;
  /**
   * DEP-07: books the row, or returns the one already booked under (depot, idempotencyKey).
   * `created: false` = a replay; the caller must not repeat the stock move. Race-safe: the
   * unique index decides, not a read.
   */
  createKeyed(data: CreateGallonIssueData): Promise<{ record: GallonIssueRecord; created: boolean }>;
  /**
   * Whether this customer already has an imported opening balance at this depot. Optional so a
   * repository that predates the import need not know about it; the import refuses to run
   * without it (a re-upload would double the balance).
   */
  hasOpeningBalance?(depotId: string, customerId: string): Promise<boolean>;
  /**
   * Books the opening balance unless the customer already has one, as ONE step per depot and
   * customer (advisory lock). `hasOpeningBalance` then `create` let two uploads of the same
   * file both pass the check and both book the deposit. `created: false` = already imported.
   */
  createOpeningOnce?(
    data: CreateGallonIssueData,
  ): Promise<{ record: GallonIssueRecord; created: boolean }>;
  /**
   * I1: idempotent on `orderId`. A completion fan-out is at-least-once, so this WILL be
   * called twice for the same order; the second call must return the row the first wrote
   * rather than book a second deposit — which would inflate what the depot appears to hold
   * and therefore what it later refunds.
   */
  createFromOrder(data: CreateGallonIssueFromOrderData): Promise<GallonIssueRecord>;
  /** HD-6: the issue fulfilment booked from this order, if it ever did (void reversal reads it). */
  findByOrderId(orderId: string): Promise<GallonIssueRecord | null>;
  listForDepot(
    depotId: string,
    page: number,
    limit: number,
  ): Promise<{ items: GallonIssueRecord[]; total: number }>;
  summaryForDepot(depotId: string): Promise<GallonIssueSummary>;
  /**
   * Gallons issued at a depot in `[from, to)`, net of a void's reversal row: the closing
   * report's "keluar" beside the returns of the same window.
   */
  issuedInRange(depotId: string, from: Date, to: Date): Promise<number>;
  /** Per-depot issue totals across the network (SUM quantity, depositHeld). */
  networkSummary(): Promise<GallonIssueDepotRow[]>;
  /**
   * Issue totals per CUSTOMER at one depot (J-2). Rows with no customer are excluded —
   * an anonymous counter issue is not a person anybody can chase for a gallon back.
   */
  perCustomerForDepot(depotId: string): Promise<GallonCustomerRow[]>;
  /**
   * I2: one customer's totals at one depot. `perCustomerForDepot` would answer this too,
   * but it reads every customer of the depot to serve one return — this is the targeted
   * read the cap needs on the hot path.
   */
  summaryForCustomerAtDepot(depotId: string, customerId: string): Promise<GallonCustomerBalance>;
  /**
   * I5: one customer's totals at EVERY depot they have used. The mirror of
   * `perCustomerForDepot` — a depot asks "which of my customers owe me", a customer asks
   * "where am I holding gallons". Depots with no activity are simply absent.
   */
  perDepotForCustomer(customerId: string): Promise<GallonDepotBalance[]>;
  /**
   * The individual issues behind `perCustomerForDepot`, for the customers named, NEWEST first.
   *
   * The totals carry no dates, and aging a holding needs them. Newest first because what is
   * still out is the most recent issues (returns clear the oldest — see `ageOutstanding`), so
   * a caller can stop as soon as the gallons still out are placed. `limit` bounds the read for
   * a depot with a long history; it drops the OLDEST rows, which are exactly the ones a
   * customer with gallons still out is least likely to need.
   */
  newestIssuesForCustomers(
    depotId: string,
    customerIds: readonly string[],
    limit: number,
  ): Promise<GallonIssueAgeRow[]>;
  /** One customer's most recent issues at one depot — the CRM detail deposit ledger. */
  listForCustomerAtDepot(
    depotId: string,
    customerId: string,
    limit: number,
  ): Promise<GallonIssueRecord[]>;
}
