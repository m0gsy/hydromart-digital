import { DeliveryStatus } from '../../domain/delivery-status';
import { ContactMethod, ContactState } from '../../domain/no-show';

export interface ProofRecord {
  photoUrl: string;
  /** DLV-4: metres from the delivery address; null when the order had no coordinates. */
  distanceMeters?: number | null;
  signatureUrl: string | null;
  /**
   * K2.8: what the courier answered about the gallon seal, or NULL if nobody was asked.
   *
   * Three values, three meanings, and the third is the reason this is nullable: `true` and
   * `false` are testimony, NULL is its absence. Every proof written before the column, and
   * every old APK still in somebody's hand, lands in NULL — and defaulting those to `true`
   * would manufacture evidence nobody gave.
   */
  sealIntact: boolean | null;
  recipientName: string;
  latitude: number;
  longitude: number;
  note: string | null;
  capturedAt: Date;
}

/** One order line snapshotted onto the delivery for the courier manifest. */
export interface DeliveryItem {
  name: string;
  qty: number;
}

export interface DeliveryStatusHistoryRecord {
  status: DeliveryStatus;
  changedBy: string | null;
  note: string | null;
  createdAt: Date;
}

export interface DeliveryRecord {
  id: string;
  orderId: string;
  orderNumber: string;
  driverId: string;
  depotId: string | null;
  status: DeliveryStatus;
  destinationAddress: string;
  destinationLat: number | null;
  destinationLng: number | null;
  recipientPhone: string | null;
  /**
   * Snapshotted at assignment. OPTIONAL rather than nullable-required: a row written before
   * the column existed has no owner recorded, and the field being absent says that more
   * honestly than a null every fixture has to spell out.
   */
  customerId?: string | null;
  items: DeliveryItem[] | null;
  codAmount: number | null;
  notes: string | null;
  deliveryWindow: string | null;
  lastLat: number | null;
  lastLng: number | null;
  lastLocationAt: Date | null;
  estimatedArrivalAt: Date | null;
  assignedAt: Date;
  /** HD-6 #20: restarted clock of the successful attempt; null = `assignedAt` is the start. */
  slaStartedAt: Date | null;
  /** HD-6 #19: stored at completion; all three null on rows completed before it shipped. */
  slaThresholdMinutes: number | null;
  slaOnTime: boolean | null;
  /** HD-6 #20: CUSTOMER | COURIER | DEPOT for the last reschedule; null = unknown/none. */
  rescheduleInitiator?: string | null;
  pickedUpAt: Date | null;
  startedAt: Date | null;
  deliveredAt: Date | null;
  failedAt: Date | null;
  failureReason: string | null;
  /** Fixed code (see domain/failure-reason.ts); null on rows failed before it existed. */
  failureReasonCode?: string | null;
  rescheduledFor: Date | null;
  rescheduleSlot: string | null;
  rescheduleNote: string | null;
  proof: ProofRecord | null;
  history: DeliveryStatusHistoryRecord[];
  createdAt: Date;
  updatedAt: Date;
}

/**
 * J8. The four fields a breach decision needs, and nothing else — the full DeliveryRecord
 * drags the proof and the whole status history along for a row the sweep only reads a
 * timestamp off (audit Q-13, same reason `DeliveryPingState` exists).
 */
export interface SlaCandidate {
  id: string;
  orderId: string;
  orderNumber: string;
  depotId: string | null;
  /** HD-6: COALESCE(slaStartedAt, assignedAt), the clock of the attempt now running. */
  clockStartedAt: Date;
}

export interface CreateDeliveryData {
  orderId: string;
  orderNumber: string;
  driverId: string;
  depotId: string | null;
  destinationAddress: string;
  destinationLat: number | null;
  destinationLng: number | null;
  recipientPhone: string | null;
  customerId?: string | null;
  items: DeliveryItem[] | null;
  codAmount: number | null;
  notes: string | null;
  /*
   * B5. Optional, like `customerId` above and for the same reason: a delivery created
   * before the column existed carries no window, and the field being absent says that more
   * honestly than a null every fixture has to spell out.
   */
  deliveryWindow?: string | null;
}

export interface DeliveryTimestamps {
  pickedUpAt?: Date;
  startedAt?: Date;
  estimatedArrivalAt?: Date;
  deliveredAt?: Date;
  failedAt?: Date | null;
  failureReason?: string | null;
  failureReasonCode?: string | null;
  rescheduledFor?: Date | null;
  rescheduleSlot?: string | null;
  rescheduleNote?: string | null;
  rescheduleInitiator?: string | null;
}

export interface DeliveryQuery {
  driverId?: string;
  /** One order's delivery: `orderId` is unique on the table. */
  orderId?: string;
  /** P2-4: one customer's deliveries (null-customer rows never match). */
  customerId?: string;
  /** Depot to scope to. When set, only that depot's deliveries match (null-depot rows excluded). */
  depotIds?: readonly string[];
  status?: DeliveryStatus;
  /** Any-of status filter. Takes precedence over `status` when both are set. */
  statuses?: readonly DeliveryStatus[];
  page: number;
  limit: number;
  /**
   * Opaque keyset cursor — the previous page's `nextCursor`. Seeks straight to that row
   * instead of walking every row before it (audit Q-16); `page` is ignored when set.
   */
  cursor?: string;
}

/** Reporting window. Both bounds optional; open-ended when absent. */
/** The on-time verdict stored on a delivery at completion (HD-6 #19/#20). */
export interface StoredSla {
  startedAt: Date;
  thresholdMinutes: number;
  onTime: boolean;
}

export interface ReportRange {
  from?: Date;
  to?: Date;
}

/** A delivered delivery reduced to what the weekly performance roll-up needs (4c). */
export interface DeliveredRow {
  orderId: string;
  assignedAt: Date;
  deliveredAt: Date;
  /** HD-6: the stored verdict; null = completed before it was stored (compute it). */
  slaOnTime: boolean | null;
  slaStartedAt: Date | null;
}

/** One depot-leaderboard row: a driver and their delivered count in the window (4c). */
export interface DepotDeliveredCount {
  driverId: string;
  count: number;
}

/** Depot-scoped courier activity used by the manager team report. */
export interface DepotCourierActivity {
  driverId: string;
  delivered: DeliveredRow[];
  failed: number;
}

/** Raw SLA aggregates over the delivery book; formatted into rates by ReportService. */
export interface SlaStats {
  totalDelivered: number;
  onTime: number;
  breached: number;
  /** Sum of delivery minutes ((deliveredAt - clock start)/60000), clock = slaStartedAt ?? assignedAt. */
  sumMinutes: number;
  /** Median delivery minutes (percentile_cont 0.5); null when nothing was delivered. */
  medianMinutes: number | null;
  failedCount: number;
  /** Delivered rows that carry a stored verdict; the rest were graded by the threshold given. */
  storedVerdicts: number;
}

/** Per-depot SLA aggregates (one row per attributed depot); no failedCount — the
 * network roll-up only needs the on-time rate + average, not failure counts. */
export interface DepotSlaStats {
  depotId: string;
  totalDelivered: number;
  onTime: number;
  breached: number;
  sumMinutes: number;
  medianMinutes: number | null;
  storedVerdicts: number;
}

/** The projection behind `findPingState` — no history, no proof. */
export interface DeliveryPingState {
  id: string;
  driverId: string | null;
  status: DeliveryStatus;
  depotId: string | null;
  destinationLat: number | null;
  destinationLng: number | null;
  lastLat: number | null;
  lastLng: number | null;
}

/**
 * One order a courier may be holding cash for in a settlement window: its id, the COD
 * written at assignment, and how the delivery ENDED.
 *
 * CA-4-03: the status is here because the expectation is not symmetric. A DELIVERED order
 * owes its COD whether or not the courier remembered to press "Terima uang" — the goods
 * left the van. A FAILED or RESCHEDULED one owes nothing by default, because nothing was
 * handed over; it owes exactly the cash payment-service says was actually PAID, and no
 * more. Reading `codAmount` on those would invent a debt out of a delivery that never
 * happened.
 */
/** A delivery a courier handed back unfinished, that no settlement lists (see unsettledUnfinished). */
export interface UnfinishedDelivery {
  driverId: string;
  orderId: string;
  at: Date;
}

/** Delivered COD no settlement covers, per courier and depot (see codHeldByCourier). */
export interface CodHeldRow {
  driverId: string;
  depotId: string | null;
  deliveries: number;
  amountIdr: number;
  oldestDeliveredAt: Date;
}

/** A delivery handed back unfinished inside a report window (see failedInWindow). */
export interface FailedDeliveryRow {
  orderNumber: string;
  driverId: string;
  depotId: string | null;
  status: DeliveryStatus;
  at: Date;
  reason: string | null;
}

/** One courier's delivered COD that no settlement covers yet (see unsettledCod). */
export interface UnsettledCod {
  driverId: string;
  deliveries: number;
  amountIdr: number;
  oldestDeliveredAt: Date;
}

export interface CodBearing {
  orderId: string;
  codAmount: number | null;
  status: DeliveryStatus;
}

export interface DeliveryRepository {
  create(data: CreateDeliveryData): Promise<DeliveryRecord>;
  findById(id: string): Promise<DeliveryRecord | null>;
  findByOrder(orderId: string): Promise<DeliveryRecord | null>;
  countActiveByDriver(driverId: string): Promise<number>;
  /** The same count for many couriers in one read (the dispatch view); absent = none active. */
  countActiveByDrivers(driverIds: readonly string[]): Promise<Map<string, number>>;
  /**
   * The cap check and the write as one atomic step per courier (the count-then-create in the
   * service let two dispatchers both pass). Throws DriverBusyError at `max`.
   */
  createIfUnderCap(data: CreateDeliveryData, max: number): Promise<DeliveryRecord>;
  /** Same, for re-opening a RESCHEDULED row; a row that is no longer RESCHEDULED conflicts. */
  reassignIfUnderCap(
    id: string,
    driverId: string,
    changedBy: string,
    note: string | null,
    max: number,
  ): Promise<DeliveryRecord>;
  /**
   * Takes back an assignment whose order could not be advanced: a fresh row
   * (`previousDriverId` null) is deleted, a re-opened one goes back to RESCHEDULED under the
   * courier it had. Only acts while the row is still ASSIGNED.
   */
  undoAssignment(id: string, previousDriverId: string | null): Promise<void>;
  /** Append a contact attempt (design 5a) and return the updated contact state. */
  recordContactAttempt(
    deliveryId: string,
    driverId: string,
    method: ContactMethod,
    note: string | null,
  ): Promise<ContactState>;
  /** Contact-attempt count + first attempt time, for the no-show gate. */
  contactState(deliveryId: string): Promise<ContactState>;
  search(
    query: DeliveryQuery,
  ): Promise<{ items: DeliveryRecord[]; total: number; nextCursor: string | null }>;
  /**
   * Orders the driver DELIVERED with `deliveredAt` in [from, to] — the orders a shift's
   * COD settlement is computed over. Every delivered order, cash or not.
   *
   * C1: carries `codAmount` as well as the id. Proof of delivery never marks the payment
   * PAID, so payment-service alone answers zero for a courier who collected the cash and
   * skipped "Terima uang" — and the settlement then expected nothing. The COD written on
   * the delivery row at assignment is the half of the answer that survives that.
   *
   * CA-4-03: this used to select `status = DELIVERED` only, and that is where collected
   * money went missing. A courier can take the cash at the door and then mark the delivery
   * Gagal (wrong goods, a dispute) or Jadwal-ulang — both are reachable from ON_DELIVERY —
   * and the row then failed the filter entirely. The cash was real, it was in the courier's
   * pocket, and the end-of-shift expectation did not mention it: no shortfall, no dispute,
   * no trace. Now every delivery the courier CLOSED in this window is returned, whatever it
   * closed as, and the caller decides what each one owes.
   *
   * "Closed in this window" is read from the timestamp each ending actually writes:
   * `deliveredAt` for DELIVERED, `failedAt` for FAILED, and the status-history row for
   * RESCHEDULED — which has no completion column of its own (`rescheduledFor` is the FUTURE
   * slot, not when the courier gave it back).
   */
  codBearingInWindow(driverId: string, from: Date, to: Date): Promise<CodBearing[]>;
  /**
   * D1 follow-up: where the cash of one order stands in the courier's deposit. DEPOSITED when a
   * settlement lists the order; AWAITING_DEPOSIT when the courier closed the delivery inside one
   * of their shifts, so a settlement WILL list it; NONE otherwise (nobody closed it, or it was
   * closed outside every shift, so no deposit will ever ask for it).
   */
  courierDepositStatus(orderId: string): Promise<CourierDepositStatus>;
  /**
   * Cash-on-delivery a depot's couriers delivered since `since` that no settlement covers yet:
   * per courier, how many deliveries, the COD recorded on them, and when the oldest was
   * delivered. A delivery counts until its order id appears in ANY settlement (submitted,
   * verified or disputed), because from then on the money is the cashier's to chase, not the
   * courier's to hand in. Only DELIVERED rows with a COD amount: what a failed or rescheduled
   * delivery left in a courier's pocket is a payment-service fact this read cannot see.
   */
  unsettledCod(depotId: string, since: Date): Promise<UnsettledCod[]>;
  /**
   * HD-6 H2: the same "no settlement lists the order yet" test over a delivered-at window
   * `[from, to)` instead of a rolling 30 days: COD that should have been handed in for the period
   * and is not in any deposit. Whole depot, not per courier.
   */
  undepositedCodInWindow(
    depotId: string,
    from: Date,
    to: Date,
  ): Promise<{ deliveries: number; amountIdr: number }>;
  /**
   * FAILED and RESCHEDULED deliveries of a depot touched since `since` that no settlement lists:
   * the orders a courier handed back without finishing. They carry no COD of their own to
   * settle, but a courier may still be holding cash taken at the door, which only
   * payment-service knows. At most `limit` rows, newest first.
   */
  unsettledUnfinished(depotId: string, since: Date, limit: number): Promise<UnfinishedDelivery[]>;
  /**
   * Network-wide twin of `unsettledCod` for the scheduled report: DELIVERED COD in [since, until)
   * that no settlement lists, grouped by courier AND depot, biggest first. At most `limit` rows.
   */
  codHeldByCourier(since: Date, until: Date, limit: number): Promise<CodHeldRow[]>;
  /** FAILED and RESCHEDULED deliveries handed back in [from, to), newest first. At most `limit` rows. */
  failedInWindow(from: Date, to: Date, limit: number): Promise<FailedDeliveryRow[]>;
  /**
   * Deliveries the driver DELIVERED in [from, to) — timestamps + order id, for the
   * weekly performance roll-up (count, per-day bars, on-time rate, rating batch). 4c.
   */
  driverDeliveredInWindow(driverId: string, from: Date, to: Date): Promise<DeliveredRow[]>;
  /** How many of the driver's deliveries FAILED (failedAt) in [from, to). 4c. */
  driverFailedCountInWindow(driverId: string, from: Date, to: Date): Promise<number>;
  /**
   * Delivered-count per driver at `depotId` in [from, to) — the depot leaderboard the
   * courier's weekly rank is read off (design 4c). Only drivers with ≥1 delivery appear.
   */
  depotDeliveredCountsInWindow(
    depotId: string,
    from: Date,
    to: Date,
  ): Promise<DepotDeliveredCount[]>;
  /** Delivered orders and failures per courier at one depot in [from,to). */
  depotCourierActivityInWindow(
    depotId: string,
    from: Date,
    to: Date,
  ): Promise<DepotCourierActivity[]>;
  /**
   * Just enough of a delivery to accept a GPS ping: who owns it, whether it is still
   * moving, and the coordinates the ETA is computed from (audit S-17). A ping used to read
   * the whole row — the full status history and the delivery proof — every few seconds,
   * per courier on the road, only to check a driver id and a status.
   */
  findPingState(id: string): Promise<DeliveryPingState | null>;
  /** Overwrite the latest driver position and refresh ETA when one can be estimated. */
  updateLocation(
    id: string,
    lat: number,
    lng: number,
    estimatedArrivalAt?: Date,
  ): Promise<DeliveryRecord>;
  /**
   * Move the delivery to `status`, set the matching timestamp, append history — but only
   * from the `from` the caller read it at (H-5).
   *
   * The legality check runs against a snapshot. Without the compare-and-set two taps on a
   * courier's phone, or a driver and a dispatcher acting together, both pass it and both
   * write; the loser now gets StaleDeliveryStatusError instead of overwriting.
   */
  applyStatus(
    id: string,
    from: DeliveryStatus,
    status: DeliveryStatus,
    timestamps: DeliveryTimestamps,
    changedBy: string | null,
    note: string | null,
  ): Promise<DeliveryRecord>;
  /**
   * Record proof of delivery and mark the delivery DELIVERED atomically, from `from` only.
   *
   * The guard is what stops a re-tapped Selesai paying the courier for one handover twice
   * (H-5); the proof row and the status move together so neither can exist without the
   * other (H-8).
   */
  completeWithProof(
    id: string,
    from: DeliveryStatus,
    proof: Omit<ProofRecord, 'capturedAt'>,
    changedBy: string,
    /** Handover time — server time for a live proof, clamped device time for an offline one. */
    capturedAt: Date,
    /**
     * AAS-11: a partner event recorded in the SAME transaction as the handover, so a crash
     * cannot leave a completed delivery whose event was never written. Absent = none owed.
     */
    event?: { event: string; eventId: string; payload: Record<string, unknown> },
    /** HD-6: the verdict, written in the same update as the handover. */
    sla?: StoredSla,
  ): Promise<DeliveryRecord>;
  /** F-005: what Google Play said about the phone, written after the handover was answered. */
  noteProofIntegrity(deliveryId: string, verdict: string): Promise<void>;
  /**
   * UU PDP retention: delete proof-of-delivery rows (photo/signature URL, recipient name,
   * GPS) captured before `cutoff`, and return every URL they held so the objects go too.
   */
  purgeProofsBefore(cutoff: Date): Promise<{ count: number; urls: string[] }>;
  /**
   * UU PDP item 13: forget one person, now rather than when a window expires.
   *
   * `docs/AUDIT_L3.md` §4.2 measured what "when the window expires" left standing here:
   * 153 rows in `deliveries.recipientPhone` with no window at all, and 76 recipient names
   * on proofs that DO have one — 365 days, which means the row disappears some day, not the
   * day the person asked.
   *
   * Scrub, not delete. A delivery is the other half of an order, and orders are FINANCIAL
   * (ten years, written into the erasure registry's exemptions); deleting the delivery
   * would leave an order nobody can explain. What goes is the person: the recipient's phone
   * on the delivery, the recipient's name on the proof. The proof PHOTO stays until its own
   * 365-day sweep — the objects are the retention executor's job and it already deletes
   * them, and racing it from here would leave rows pointing at nothing.
   *
   * Idempotent: a retry rewrites the same blanks and reports the same count.
   */
  erasePerson(customerId: string, phone: string | null): Promise<number>;
  /** One person's deliveries (by account, or by the number on rows made before it), newest first. */
  listForPerson(
    customerId: string,
    phone: string | null,
  ): Promise<{ items: DeliveryRecord[]; truncated: boolean }>;
  /**
   * Delivery SLA aggregates over the window: delivered on-time vs breached +
   * failures. When `depotIds` is a non-empty array, only deliveries snapshotted
   * to one of those depots count (null-depot deliveries excluded) — used for
   * per-franchise scoping; undefined/empty means all depots (global).
   */
  slaStats(range: ReportRange, thresholdMinutes: number, depotIds?: string[]): Promise<SlaStats>;
  /**
   * SLA aggregates grouped per depot over the window. Deliveries with a null
   * depotId are excluded (unattributable). Powers the HQ network roll-up
   * (dashboard-service) — one row per depot that has ≥1 delivered order.
   */
  slaStatsByDepot(
    range: ReportRange,
    thresholdMinutes: number,
    depotIds?: readonly string[],
  ): Promise<DepotSlaStats[]>;
  /**
   * J8. Deliveries still on the road (ASSIGNED/PICKED_UP/ON_DELIVERY) whose SLA clock
   * (slaStartedAt, else assignedAt) began before `assignedBefore` and whose breach has not
   * been reported yet.
   *
   * `assignedBefore` is a COARSE filter — the SLA window is per-depot, so this cannot
   * decide a breach, only narrow the set the caller has to look at. The caller applies
   * that depot's own threshold. Bounded by `limit`: a sweep must not be able to load an
   * unbounded backlog into memory the first time it runs against a real book.
   */
  findUnalertedInFlight(assignedBefore: Date, limit: number): Promise<SlaCandidate[]>;
  /**
   * J8. Stamp `slaAlertedAt` so the next sweep skips this delivery. Only ever called
   * after the alert actually reached ops, which is what makes the sweep retry rather
   * than lose a breach when crm is down.
   */
  markSlaAlerted(id: string, at: Date): Promise<void>;
}

export type CourierDepositStatus = 'DEPOSITED' | 'AWAITING_DEPOSIT' | 'NONE';
