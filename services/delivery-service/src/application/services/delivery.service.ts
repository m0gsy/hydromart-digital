import { BadRequestException, Inject, Injectable, Logger, Optional } from '@nestjs/common';

import { can } from '@hydromart/access';
import {
  AuthenticatedUser,
  DeviceIntegrityToken,
  DeviceIntegrityVerdict,
  alertServerError,
  assertDepotAccess,
} from '@hydromart/platform';

import {
  DeliveryAlreadyExistsError,
  DeliveryNotActiveError,
  DeliveryNotFoundError,
  DriverBusyError,
  DriverNotOnShiftError,
  InvalidDeliveryTransitionError,
  NoShowNotEligibleError,
  NotAssignedDriverError,
  DepotOnHoldError,
  OrderAlreadyClaimedError,
  StaleDeliveryStatusError,
  OrderCoordinationError,
  OrderOutOfScopeError,
  StaffCannotCancelOrderError,
  OrderNotClaimableError,
  PaymentLookupUnavailableError,
  ProofTooFarError,
  SelfClaimDisabledError,
  SelfClaimTooSoonError,
} from '../../domain/errors';
import {
  DeliveryStatus,
  OrderFulfilmentStatus,
  canTransition,
  isActive,
  orderStatusFor,
} from '../../domain/delivery-status';
import {
  ContactMethod,
  ContactState,
  NO_SHOW_REASON,
  NoShowPolicy,
  canMarkNoShow,
  noShowEligibleAt,
} from '../../domain/no-show';
import { DeliveryConfigService } from '../../config/delivery-config.service';
import { Page, buildPage } from '../pagination';
import {
  CreateDeliveryData,
  DeliveryRecord,
  DeliveryRepository,
  DeliveryTimestamps,
  ProofRecord,
} from '../ports/delivery.repository';
import { CustomerNotificationPort } from '../ports/customer-notification.port';
import { OrderAdvanceMeta, OrderCoordinationPort } from '../ports/order-coordination.port';
import { CourierPayoutPort } from '../ports/courier-payout.port';
import { DepotLocationPort } from '../ports/depot-location.port';
import { OrderPaymentPort } from '../ports/order-payment.port';
import { OrderLookupPort } from '../ports/order-lookup.port';
import { haversineMeters } from '../../domain/geo';
import { clampCapturedAt } from '../../domain/offline';
import {
  CourierFailureReason,
  FAILURE_REASON_LABELS,
  legacyFailureCode,
} from '../../domain/failure-reason';
import { isOnTime, RescheduleInitiator, slaClockStart } from '../../domain/sla';
import { ShiftService } from './shift.service';
import { DELIVERY_TOKENS } from '../tokens';
import { StoragePort } from '../ports/storage.port';
import { EventPublisherPort } from '../ports/event-publisher.port';

/**
 * The storage key inside a stored proof URL. Both adapters build the URL as
 * `<public base>[/uploads]/pod/<uuid>.<ext>`, so the key is the LAST path segment together with
 * the `pod/` segment in front of it.
 *
 * Not the first "pod/" in the string: the prod public base is
 * `https://nos.jkt-1.neo.id/hydromart-pod`, whose bucket name ends in "pod". Cutting there signed
 * `pod/pod/<uuid>.jpg` while the object sat at `pod/<uuid>.jpg`, so every receipt, PoD and
 * incident link answered NoSuchKey and the retention sweep deleted keys that did not exist
 * (27 Nov 2026).
 */
export function storageKeyFromUrl(url: string): string | null {
  return /(?:^|\/)(pod\/[^/]+)$/.exec(url)?.[1] ?? null;
}

export interface AssignInput {
  orderId: string;
  orderNumber: string;
  driverId: string;
  driverName?: string;
  depotId?: string;
  destinationAddress: string;
  destinationLat?: number;
  destinationLng?: number;
  recipientPhone?: string;
  /**
   * Snapshotted so a notification about this delivery can thread into the customer's
   * in-app feed. Absent for a counter sale, and for every binary released before the
   * field existed — the notification then reaches the phone with a null owner.
   */
  customerId?: string;
  driverPhone?: string;
  items?: { name: string; qty: number }[];
  /**
   * @deprecated Ignored. COD is read from payment-service here — see `OrderPaymentPort`.
   * The field survives because binaries already in Play internal testing still send it and
   * `forbidNonWhitelisted` would 400 them.
   */
  codAmount?: number;
  notes?: string;
  deliveryWindow?: string;
}

/** One person's deliveries as a PDP export shows them (see exportPerson). */
export interface PdpDeliveryExport {
  truncated: boolean;
  items: {
    orderNumber: string;
    status: string;
    destinationAddress: string;
    destinationLat: number | null;
    destinationLng: number | null;
    recipientPhone: string | null;
    notes: string | null;
    deliveryWindow: string | null;
    assignedAt: Date;
    deliveredAt: Date | null;
    proof: { recipientName: string; latitude: number; longitude: number } | null;
  }[];
}

export type ProofInput = Omit<ProofRecord, 'capturedAt'> & {
  /** Device time when the proof was captured offline; absent for a live handover. */
  capturedAt?: Date | null;
};

export interface ListDeliveriesInput {
  status?: DeliveryStatus;
  /** Any-of status filter; overrides `status` when both are present. */
  statuses?: readonly DeliveryStatus[];
  page?: number;
  limit?: number;
  /** Keyset cursor from the previous page's `nextCursor` (audit Q-16). */
  cursor?: string;
  /** Depot scope for staff lists; set by the controller from depotScopeIds (undefined = all). */
  depotIds?: readonly string[];
  /** One order's delivery (flow PR-2a-ii: the order panel names its courier from it). */
  orderId?: string;
  /** P2-4: one customer's deliveries (the depot card's pin hint). */
  customerId?: string;
}

/** No-show gate view for the app timer (design 5a). */
export interface NoShowStatus {
  attempts: number;
  eligibleAt: Date | null;
  canMarkNoShow: boolean;
  /*
   * CA-4-37: the gate the COURIER is being held to, said out loud.
   *
   * `noShowMinContactAttempts` is a per-depot setting, and the screen hard-coded 2 against
   * it — so a depot that raised the bar to three got a button that unlocked one attempt
   * early, and the server then refused the very action the screen had just enabled.
   */
  minAttempts: number;
}

/**
 * A delivery as its own courier sees it, plus the one thing the delivery row cannot say:
 * whether the money for it is currently in the courier's pocket (CA-4-03).
 *
 * `codAmount` is written at assignment and never cleared, so it answers "should cash be
 * collected here", not "was it". Only the payment book answers the second, and the screens
 * that end a delivery need it to know whether to ask about the money at all.
 */
export interface DriverDeliveryView extends DeliveryRecord {
  cashHeld: boolean;
}

export interface RescheduleInput {
  /** Null only for `invalidOrder`: the order goes back to the depot, no new slot. */
  rescheduledFor: Date | null;
  /** "Pesanan tidak valid": a reschedule variant, see `markInvalidOrder`. */
  invalidOrder?: boolean;
  slot?: string;
  note?: string;
  /** Forwarded so the order can be handed back to dispatch on the caller's behalf. */
  authorization?: string;
  /**
   * The courier already took the cash and has handed it back to the customer (CA-4-03).
   * Defaults false — "the courier still has it" — because that is the answer that keeps
   * the money visible in the shift deposit rather than writing it off. See `settleHeldCash`.
   */
  cashReturned?: boolean;
  /** Who asked (HD-6 #20). Defaults to CUSTOMER: the courier's reschedule is the customer's new time. */
  initiator?: RescheduleInitiator;
}

/** Marks a RESCHEDULED row as "courier says the order is invalid"; read in the note and history. */
export const INVALID_ORDER_PREFIX = 'Pesanan tidak valid';

@Injectable()
export class DeliveryService {
  private static readonly MAX_LIMIT = 100;
  /**
   * CA-4-49: how long a photo link stays valid. Fifteen minutes is what a PoD screen
   * needs to open; anything longer is a link that outlives the page it was minted for.
   */
  private static readonly PHOTO_LINK_TTL_SECONDS = 15 * 60;
  private readonly logger = new Logger(DeliveryService.name);

  constructor(
    @Inject(DELIVERY_TOKENS.DeliveryRepository) private readonly deliveries: DeliveryRepository,
    @Inject(DELIVERY_TOKENS.OrderCoordination) private readonly orders: OrderCoordinationPort,
    @Inject(DELIVERY_TOKENS.CourierPayout) private readonly payout: CourierPayoutPort,
    private readonly shifts: ShiftService,
    private readonly config: DeliveryConfigService,
    @Inject(DELIVERY_TOKENS.DepotLocation) private readonly depots: DepotLocationPort,
    @Inject(DELIVERY_TOKENS.OrderPayment) private readonly payments: OrderPaymentPort,
    @Inject(DELIVERY_TOKENS.OrderLookup) private readonly orderLookup: OrderLookupPort,
    // Optional so an environment with storage disabled still boots; the retention sweep
    // then says out loud that the objects were left behind rather than pretending.
    @Optional() @Inject(DELIVERY_TOKENS.Storage) private readonly storage?: StoragePort,
    @Optional()
    @Inject(DELIVERY_TOKENS.EventPublisher)
    private readonly events?: EventPublisherPort,
    // Optional for the same reason the publisher is: a test double that does not care
    // about notifications should not have to provide one. A missing adapter means the
    // customer is not told, and that is said out loud below rather than assumed.
    @Optional()
    @Inject(DELIVERY_TOKENS.CustomerNotification)
    private readonly customerNotifications?: CustomerNotificationPort,
    @Optional()
    @Inject(DELIVERY_TOKENS.DeviceIntegrity)
    private readonly integrity?: DeviceIntegrityVerdict,
  ) {}

  /**
   * S1 — a courier takes an unclaimed order themselves.
   *
   * Writes NOTHING of its own: every check below is a refusal, and the last line is
   * `assign(...)`, so a self-claim and a dispatch produce the same row through the same
   * code. A second write path here would be a second set of rules about shifts, caps, COD
   * and order status, and the two would drift.
   *
   * The refusals, in the order a courier meets them:
   *
   *  - self-claim is OFF for the depot (0 by default, so every depot starts here);
   *  - the order is not theirs to see — order-service answers 403 from the courier's own
   *    token, and that is the depot gate, not a second copy of it here;
   *  - the order is not PREPARING. That is the only state a dispatcher can hand to a courier
   *    (PREPARING → DRIVER_ASSIGNED is the transition); this used to ask for CONFIRMED, which
   *    order-service then refused, so a claim could never succeed (fixed 2026-11-20);
   *  - the order has not sat long enough. This is the whole of the decision: without the
   *    wait the fastest phone wins every order the instant it is ready, and a
   *    dispatcher who was about to assign it loses the race. `statusChangedAt` is the clock
   *    — `updatedAt` moves for a note edit or a payment write and would make an untouched
   *    order look freshly claimed;
   *  - somebody already has it. `findByOrder` returning ANY row refuses, which is stricter
   *    than `assign` and deliberately so — see below.
   *
   * WHY ANY ROW. `assign` re-opens a RESCHEDULED delivery on purpose, because a dispatcher
   * re-assigning one is making a decision about a promise already given to a customer. A
   * courier claiming it is not: `rescheduledFor` is never cleared by anybody, so the claim
   * would silently throw away a date somebody was told to expect. The same one line refuses
   * a FAILED row for the same reason, and refuses re-attaching COD on top of money that has
   * already been reversed — `assign` reads `codAmount` from the payment method alone and
   * ignores the payment STATUS, which is right for a dispatcher and wrong here.
   */
  async claimByDriver(
    driverId: string,
    orderId: string,
    authorization: string,
  ): Promise<DeliveryRecord> {
    const order = await this.orderLookup.findForClaim(orderId, authorization);
    if (!order) throw new OrderNotClaimableError();
    if (!this.config.courierSelfClaimEnabled(order.depotId)) {
      throw new SelfClaimDisabledError();
    }
    if (order.status !== 'PREPARING') throw new OrderNotClaimableError();
    // No readable clock, no claim: an Invalid Date makes the wait check below false, which
    // would let the order go at once — the one thing the wait is there to stop.
    if (Number.isNaN(order.statusChangedAt.getTime())) throw new OrderNotClaimableError();

    const existing = await this.deliveries.findByOrder(orderId);
    if (existing) throw new DeliveryAlreadyExistsError();

    const waitMs = this.config.courierSelfClaimWaitMinutes(order.depotId) * 60_000;
    if (Date.now() - order.statusChangedAt.getTime() < waitMs) {
      throw new SelfClaimTooSoonError();
    }

    return this.assign(
      driverId,
      {
        orderId: order.id,
        orderNumber: order.orderNumber,
        driverId,
        depotId: order.depotId ?? undefined,
        // The line AND the city, as both consoles send it: the street alone is ambiguous
        // across the cities a depot serves.
        destinationAddress: [order.addressLine, order.city].filter(Boolean).join(', '),
        destinationLat: order.latitude ?? undefined,
        destinationLng: order.longitude ?? undefined,
        recipientPhone: order.phone,
        customerId: order.customerId,
        // A delivery carries what the courier hands over, not the catalogue row — the
        // same two fields a dispatcher's console sends.
        items: order.items.map((i) => ({ name: i.productName, qty: i.quantity })),
        notes: order.notes ?? undefined,
        deliveryWindow: order.deliveryWindow ?? undefined,
      },
      authorization,
    );
  }

  /**
   * Assigns a driver to an order (staff). Enforces one delivery per order, that the
   * driver is checked in and ONLINE, and the active-delivery cap of the depot the driver is
   * on shift at. The order is advanced to DRIVER_ASSIGNED on
   * order-service first (which validates BR-012); the delivery is then recorded.
   */
  async assign(
    actorId: string,
    input: AssignInput,
    authorization: string,
  ): Promise<DeliveryRecord> {
    // One delivery row per order (orderId is unique). A RESCHEDULED row is the exception:
    // reschedule deliberately keeps the order alive for a second attempt, but the row was
    // terminal AND this guard refused a fresh assignment, so a rescheduled order could
    // never be delivered by anyone. Re-open that row instead of rejecting the dispatch.
    const existing = await this.deliveries.findByOrder(input.orderId);
    if (existing && existing.status !== DeliveryStatus.RESCHEDULED) {
      throw new DeliveryAlreadyExistsError();
    }
    // Every delivery must fall inside exactly one shift, or the end-of-shift COD
    // settlement has orders it cannot account for. No shift, no assignment.
    const shift = await this.shifts.assignableShift(input.driverId);
    if (!shift) {
      throw new DriverNotOnShiftError();
    }
    /*
     * The cap is the one of the depot the courier is on SHIFT at (owner decision 2026-11-19),
     * the same one the dispatch view's `canTakeDelivery` reads. It used to be the order's
     * depot: a courier lent across depots was shown as free and then refused, or the reverse.
     */
    const cap = this.shifts.capFor(shift);
    const active = await this.deliveries.countActiveByDriver(input.driverId);
    if (active >= cap) {
      throw new DriverBusyError();
    }

    /*
     * Whether the courier collects on delivery is decided HERE, from payment-service, and
     * the caller's `codAmount` is ignored: the console that clicks this button cannot read
     * payments for two of the five roles allowed to click it (see `OrderPaymentPort`), so
     * every cash order they dispatched went out as non-COD.
     *
     * Read BEFORE the order is advanced. If payment-service cannot answer, this throws and
     * nothing has happened yet — advancing first would leave an order at DRIVER_ASSIGNED
     * with no delivery behind it.
     */
    const payment = await this.payments.forOrder(input.orderId).catch(() => {
      throw new PaymentLookupUnavailableError();
    });
    const codAmount = payment?.method === 'CASH' ? payment.amount : null;

    const assignMeta: OrderAdvanceMeta = {
      driverId: input.driverId,
      driverName: input.driverName,
      driverPhone: input.driverPhone,
    };
    const data: CreateDeliveryData = {
      orderId: input.orderId,
      orderNumber: input.orderNumber,
      driverId: input.driverId,
      depotId: input.depotId ?? null,
      destinationAddress: input.destinationAddress,
      destinationLat: input.destinationLat ?? null,
      destinationLng: input.destinationLng ?? null,
      recipientPhone: input.recipientPhone ?? null,
      customerId: input.customerId ?? null,
      items: input.items ?? null,
      codAmount,
      notes: input.notes ?? null,
      deliveryWindow: input.deliveryWindow ?? null,
    };
    /*
     * The row is written FIRST, atomically with the capacity check (one lock per courier),
     * and the order advanced after. The other way round, a dispatcher who lost the cap race
     * had already moved the order to DRIVER_ASSIGNED and was left with an order that has a
     * courier on paper and no delivery behind it — and an order cannot be moved back.
     * Order-service refusing the move undoes the row instead.
     */
    const delivery = existing
      ? await this.deliveries.reassignIfUnderCap(
          existing.id,
          input.driverId,
          actorId,
          'Penugasan ulang setelah dijadwalkan ulang.',
          cap,
        )
      : await this.deliveries.createIfUnderCap(data, cap);
    try {
      await this.advanceOrder(input.orderId, 'DRIVER_ASSIGNED', authorization, assignMeta);
    } catch (error) {
      await this.deliveries
        .undoAssignment(delivery.id, existing ? existing.driverId : null)
        .catch((undoError: Error) =>
          this.logger.error(
            `Delivery ${delivery.id} could not be taken back after the order refused the assignment: ${undoError.message}`,
          ),
        );
      throw error;
    }
    this.logger.log(
      `Delivery ${delivery.id} ${existing ? 're-assigned' : 'assigned'} to driver ${input.driverId} by ${actorId}`,
    );
    // A courier who claimed it themselves already knows. Everyone else learns from a push.
    if (actorId !== input.driverId) {
      await this.notifyCourierAssigned(delivery, input.driverId, input.driverPhone);
    }
    return delivery;
  }

  /**
   * Tell the courier a delivery is theirs. Addressed to their ACCOUNT (the push is keyed by
   * account id); crm still requires some phone, so the courier's own number when the console
   * sent one and the ops number otherwise. Fail-open like every notice here: the assignment
   * is committed and a crm outage must not unwind it.
   */
  private async notifyCourierAssigned(
    delivery: { id: string; orderNumber: string },
    driverId: string,
    driverPhone?: string | null,
  ): Promise<void> {
    if (!this.customerNotifications) return;
    const phone = driverPhone || this.config.opsAlertPhone;
    if (!phone) {
      this.logger.warn(`Delivery ${delivery.id} assigned — no phone to address the courier push`);
      return;
    }
    await this.customerNotifications
      .notify(
        'COURIER_DELIVERY_ASSIGNED',
        phone,
        { orderNumber: delivery.orderNumber, deliveryId: delivery.id },
        driverId,
      )
      .catch((e: Error) => this.logger.warn(`Courier push for ${delivery.id} failed: ${e.message}`));
  }

  async pickup(driverId: string, id: string, authorization: string): Promise<DeliveryRecord> {
    return this.advance(
      driverId,
      id,
      DeliveryStatus.PICKED_UP,
      { pickedUpAt: new Date() },
      authorization,
    );
  }

  async start(driverId: string, id: string, authorization: string): Promise<DeliveryRecord> {
    return this.advance(
      driverId,
      id,
      DeliveryStatus.ON_DELIVERY,
      { startedAt: new Date() },
      authorization,
    );
  }

  /** Completes the delivery with proof: photo + GPS + timestamp mandatory, signature optional. */
  /*
   * `replayed`: why three of these methods answer instead of conflicting.
   *
   * Every courier action that changes something they cannot redo rides the offline capture
   * queue (apps/web/src/lib/offline-queue.ts, K2.9), and the queue retries a job it never
   * got an answer for — which includes the answer lost AFTER the server applied the change.
   *
   * On the retry `assertTransition` raised a 409, and `isRetryable` in that file correctly
   * does not retry a 409: the job was marked failed and the courier was shown an error for
   * work that had landed. The queue exists so a courier in a dead spot does not lose their
   * work; telling them it failed when it did not is the same lie by another route.
   *
   * `ownedByDriver` above has already established this is the same courier's delivery, and
   * DELIVERED and FAILED are terminal states in `TRANSITIONS` — nothing leaves them — so a
   * second arrival at one is a replay and cannot be anything else. It is answered with the
   * record, which is what the first attempt would have returned.
   */
  async complete(
    driverId: string,
    id: string,
    proof: ProofInput,
    authorization: string,
    device?: DeviceIntegrityToken | null,
  ): Promise<DeliveryRecord> {
    const delivery = await this.ownedByDriver(driverId, id);
    // Already delivered, by this driver: a replay, not a second delivery. See `replayed`.
    if (delivery.status === DeliveryStatus.DELIVERED) return delivery;
    this.assertTransition(delivery.status, DeliveryStatus.DELIVERED);
    // Proof queued offline keeps the handover time, floored at assignment so a wrong device
    // clock cannot fake an impossibly fast delivery and inflate the courier's on-time rate.
    const capturedAt = clampCapturedAt(
      proof.capturedAt,
      new Date(),
      this.config.offlineMaxAgeHours(delivery.depotId),
      slaClockStart(delivery),
    );
    /*
     * DLV-4 — is the courier where the order was going?
     *
     * The proof carries the courier's own GPS reading, and nothing compared it to the
     * destination: "delivered" could be stamped from the depot, from home, or from anywhere
     * at all, and the photo is of whatever the camera was pointed at. The coordinates are on
     * the record precisely so somebody can ask this question.
     *
     * The distance is always measured and always stored. Whether it REFUSES the handover is
     * a per-depot setting that ships off — turning a geofence on for a live fleet with no
     * measurement first locks couriers out of deliveries they are standing at, and a pinned
     * address is often hundreds of metres from the door. Off, the evidence still exists and
     * can be read, which is what was missing.
     */
    const distanceMeters = this.proofDistance(delivery, proof);
    if (
      distanceMeters !== null &&
      this.config.proofRadiusEnforced(delivery.depotId) &&
      distanceMeters > this.config.proofRadiusMeters(delivery.depotId)
    ) {
      throw new ProofTooFarError(distanceMeters, this.config.proofRadiusMeters(delivery.depotId));
    }

    // H-8: the proof is written FIRST, and it is what makes the rest legitimate. The order
    // used to be marched to DELIVERED and then COMPLETED before this line ran, so a proof
    // write that failed left an order closed, its stock consumed, its points awarded and
    // its courier paid, with no evidence anyone had handed over anything.
    //
    // The status guard rides along: a re-tapped Selesai matches no row and raises rather
    // than paying the courier twice for one handover (H-5).
    // HD-6 #19/#20: graded once, here, on the clock of THIS attempt; everything downstream
    // (reports, courier pay) reads what is stored.
    const startedAt = slaClockStart(delivery);
    // One chain for every reader: the depot's own setting, else the global one /hq/sla-policy
    // saves, else the env default (all of it is `slaMinutes`).
    const thresholdMinutes = this.config.slaMinutes(delivery.depotId);
    const completed = await this.deliveries.completeWithProof(
      id,
      delivery.status,
      { ...proof, distanceMeters },
      driverId,
      capturedAt,
      // AAS-11: recorded in the same transaction as the handover. Only when a fan-out is
      // bound at all; without one nothing is owed to anybody.
      this.events ? this.deliveredEvent(delivery, capturedAt, proof.recipientName) : undefined,
      { startedAt, thresholdMinutes, onTime: isOnTime(startedAt, capturedAt, thresholdMinutes) },
    );
    this.logger.log(`Delivery ${id} completed by driver ${driverId}`);
    // Proof of delivery is the real-world close of the order: nothing downstream of it is
    // staff- or customer-driven. Without this step the order sits at DELIVERED forever and
    // order-service never runs its COMPLETED block — no loyalty points (BR-013), no referral
    // qualification (FR-092) and, worst of all, no stock consume (FR-067..074), so the
    // checkout hold is never settled and sellable stock drifts negative.
    //
    // Both advances are fail-open now that they run after the proof: the handover happened
    // and is recorded, and no order-service outage can un-happen it. A lagging order is
    // recoverable by hand from the proof; a lost proof is not recoverable at all.
    for (const status of ['DELIVERED', 'COMPLETED'] as const) {
      try {
        await this.advanceOrder(delivery.orderId, status, authorization);
      } catch {
        this.logger.error(
          `Order ${delivery.orderId} has proof of delivery but could not be moved to ${status}`,
        );
        break;
      }
    }
    // Credit the courier's earnings (design 6b). Fail-open + idempotent: a completed
    // delivery must never roll back because its earning push did.
    void this.pushEarning(completed);
    // H-30: the event partners subscribe to. Fan-out, signing and retries belong to
    // admin-service; this only reports that the handover happened.
    void this.publishDelivered(completed, capturedAt, proof.recipientName);
    void this.noteIntegrity(id, device);
    return completed;
  }

  /** F-005: after the handover, beside the courier's way. Recorded for whoever has a reason to doubt one. */
  private async noteIntegrity(id: string, device?: DeviceIntegrityToken | null): Promise<void> {
    if (!device || !this.integrity) return;
    try {
      await this.deliveries.noteProofIntegrity(id, await this.integrity(device));
    } catch (e) {
      this.logger.warn(`Device check of delivery ${id} was not recorded: ${(e as Error).message}`);
    }
  }

  /**
   * Offers `delivery.delivered` to partner webhook subscribers. Fail-open by contract.
   *
   * Takes the handover time and recipient as arguments rather than re-reading them off the
   * record: at the call site both are known and non-null, and defending against a shape
   * that cannot occur there would only add branches nothing can exercise.
   */
  private async publishDelivered(
    delivery: DeliveryRecord,
    deliveredAt: Date,
    recipientName: string,
  ): Promise<void> {
    if (!this.events) return;
    const { event, eventId, payload } = this.deliveredEvent(delivery, deliveredAt, recipientName);
    // The outbox row already exists (written with the handover); this sends it now.
    await this.events.publish(event, payload, deliveredAt, eventId);
  }

  /** One shape for both the transactional write and the inline send. */
  private deliveredEvent(
    delivery: DeliveryRecord,
    deliveredAt: Date,
    recipientName: string,
  ): { event: string; eventId: string; payload: Record<string, unknown> } {
    return {
      event: 'delivery.delivered',
      // AAS-11: a delivery completes once, so the key is its id.
      eventId: `delivery.delivered:${delivery.id}`,
      payload: {
        deliveryId: delivery.id,
        orderId: delivery.orderId,
        orderNumber: delivery.orderNumber,
        depotId: delivery.depotId,
        driverId: delivery.driverId,
        deliveredAt: deliveredAt.toISOString(),
        recipientName,
      },
    };
  }

  /** Reports a completed delivery to payout-service. On-time = beat the SLA window. */
  private async pushEarning(delivery: DeliveryRecord): Promise<void> {
    if (!delivery.deliveredAt) return;
    // FORWARD-ONLY for money: a delivery completed now always carries its stored verdict. A
    // row without one (completed before HD-6) is graded as it always was, so no earning that
    // was approved or paid can change.
    const onTime =
      delivery.slaOnTime ??
      isOnTime(delivery.assignedAt, delivery.deliveredAt, this.config.slaMinutes(delivery.depotId));
    await this.payout.deliveryCompleted({
      courierId: delivery.driverId,
      depotId: delivery.depotId,
      deliveryId: delivery.id,
      deliveredAt: delivery.deliveredAt.toISOString(),
      onTime,
    });
  }

  /**
   * Marks the delivery failed and closes its order. A FAILED delivery is terminal — use
   * `reschedule` when the order should live on for a second attempt — so leaving the order
   * mid-flight stranded it at ON_DELIVERY forever, still holding its stock reservation.
   * Cancelling releases that hold through order-service's normal cancel path.
   */
  async fail(
    driverId: string,
    id: string,
    reason: string | undefined,
    authorization = '',
    cashReturned = false,
    reasonCode?: CourierFailureReason,
    note?: string,
  ): Promise<DeliveryRecord> {
    // The fixed pick wins; the old free text is what an old app (or a queued job) sends.
    if (!reasonCode && !reason) throw new BadRequestException('Pilih alasan gagal.');
    const failureReasonCode = reasonCode ?? legacyFailureCode(reason ?? null);
    const cleanNote = note?.trim();
    const failureReason = reasonCode
      ? cleanNote
        ? `${FAILURE_REASON_LABELS[reasonCode]}: ${cleanNote}`
        : FAILURE_REASON_LABELS[reasonCode]
      : (reason as string);
    const delivery = await this.ownedByDriver(driverId, id);
    // Already failed, by this driver: a replay, not a second failure. See `replayed`.
    if (delivery.status === DeliveryStatus.FAILED) {
      return this.finishFailureReplay(delivery, driverId, cashReturned, authorization);
    }
    this.assertTransition(delivery.status, DeliveryStatus.FAILED);
    this.logger.warn(`Delivery ${id} failed by driver ${driverId}: ${failureReason}`);
    /*
     * The status moves FIRST, and only the winner goes on to touch money and the order. The
     * cash reversal and the order cancel used to run before this write, so a Selesai that
     * landed a moment earlier still had its cash handed back and its order cancelled by the
     * Gagal that then lost the compare-and-set.
     *
     * A reversal that cannot be confirmed still refuses the whole transition (CA-4-03): the
     * status is put back, so the delivery never reads FAILED over a payment that is still PAID.
     * If even the put-back is lost the retry lands in `finishFailureReplay`, which does the
     * reversal — it is idempotent (it acts only on a payment that is still PAID).
     */
    let failed: DeliveryRecord;
    try {
      failed = await this.deliveries.applyStatus(
        id,
        delivery.status,
        DeliveryStatus.FAILED,
        { failedAt: new Date(), failureReason, failureReasonCode },
        driverId,
        failureReason,
      );
    } catch (error) {
      return this.replayIfAlreadyAt(error, id, DeliveryStatus.FAILED, (won) =>
        this.finishFailureReplay(won, driverId, cashReturned, authorization),
      );
    }
    try {
      await this.settleHeldCash(failed, driverId, cashReturned, 'gagal');
    } catch (error) {
      await this.deliveries
        .applyStatus(
          id,
          DeliveryStatus.FAILED,
          delivery.status,
          { failedAt: null, failureReason: null, failureReasonCode: null },
          driverId,
          'Pengembalian tunai gagal dikonfirmasi; status dikembalikan.',
        )
        .catch((undoError: Error) =>
          this.logger.error(`Delivery ${id} stays FAILED, undo refused: ${undoError.message}`),
        );
      throw error;
    }
    // D1: the courier did not hand the cash back, so the refund waits for HQ (see `cancelOrderFor`).
    await this.cancelOrderFor(failed.orderId, authorization, false, !cashReturned);
    return failed;
  }

  /**
   * A second arrival at FAILED. Answers with the record, and when the courier says the cash
   * went back, makes sure it did: the first attempt may have died between the status write
   * and the reversal. The order is cancelled again only in that case, where it may never have
   * been; an order-service refusal then just means the first attempt already did it.
   */
  private async finishFailureReplay(
    delivery: DeliveryRecord,
    driverId: string,
    cashReturned: boolean,
    authorization: string,
  ): Promise<DeliveryRecord> {
    if (!cashReturned) return delivery;
    await this.settleHeldCash(delivery, driverId, true, 'gagal');
    await this.cancelOrderFor(delivery.orderId, authorization, true);
    return delivery;
  }

  /**
   * The loser of a status compare-and-set re-reads: if the winner took the row to the very
   * state this call wanted, it was a duplicate and gets the winner's answer (200 — the
   * offline queue treats a 409 as permanent). Any other outcome is a real conflict.
   */
  private async replayIfAlreadyAt(
    error: unknown,
    id: string,
    wanted: DeliveryStatus,
    replay: (won: DeliveryRecord) => Promise<DeliveryRecord>,
  ): Promise<DeliveryRecord> {
    if (!(error instanceof StaleDeliveryStatusError)) throw error;
    const now = await this.deliveries.findById(id);
    if (now?.status === wanted) return replay(now);
    throw error;
  }

  /**
   * The money half of ending a delivery that did not deliver (CA-4-03).
   *
   * A courier can take the cash at the door and only then discover the goods are wrong, or
   * agree a new slot — both Gagal and Jadwal-ulang are reachable from ON_DELIVERY. Until
   * now the delivery simply stopped being DELIVERED and the end-of-shift deposit, which
   * only counted DELIVERED rows, stopped mentioning the money at all. No shortfall, no
   * dispute, no trace: the one shape of missing cash nothing in the system could see.
   *
   * Owner decision D1 (2 September 2026) is that the courier is asked rather than assumed
   * about, because both assumptions cost somebody real money. Assume the cash went back to
   * the customer and it vanishes from the books. Assume the courier kept it and a courier
   * who did the right thing gets a shortfall that can be charged against their pay.
   *
   *   cashReturned = true   the notes are back with the customer -> reverse the payment,
   *                         so it stops being PAID and the deposit stops asking for it
   *   cashReturned = false  the courier still has it -> leave the payment PAID, which is
   *                         precisely what puts it back into the expected deposit
   *
   * No-op unless payment-service reports this order's payment as CASH and PAID. Everything
   * else — prepaid, no payment row, a PENDING COD never collected — is a delivery with no
   * money attached, and `cashReturned` is meaningless for it.
   *
   * Deliberately NOT fail-open, unlike `cancelOrderFor` below. That one may swallow an
   * outage because a lost failure REPORT is unrecoverable while a stuck order is not. Here
   * the trade runs the other way: swallowing the outage would mark the delivery ended while
   * the payment stayed PAID, which silently charges the courier for money they handed back.
   * So a reversal that cannot be confirmed refuses the whole transition, and the courier can
   * try again with the goods and the cash still in a known state.
   */
  private async settleHeldCash(
    delivery: DeliveryRecord,
    driverId: string,
    cashReturned: boolean,
    outcome: string,
  ): Promise<void> {
    if (!cashReturned) return;
    const payment = await this.payments.forOrder(delivery.orderId);
    if (payment?.method !== 'CASH' || payment.status !== 'PAID') return;
    await this.payments.reverseCash(
      delivery.orderId,
      `Kurir mengembalikan tunai di tempat — pengantaran ${outcome} (${delivery.orderNumber}).`,
      driverId,
    );
    this.logger.log(
      `Delivery ${delivery.id} ${outcome}: cash of ${payment.amount} returned to the customer ` +
        `by driver ${driverId}; payment reversed so the shift deposit does not ask for it.`,
    );
  }

  /**
   * Closes the order behind a failed delivery. Fail-open: the courier's record of the
   * failure must never be lost because order-service was unreachable — a stuck order is
   * recoverable by hand, a lost failure report is not.
   */
  private async cancelOrderFor(
    orderId: string,
    authorization: string,
    refusalIsFine = false,
    /**
     * D1 (owner, 3 Dec): the courier still holds the cash. order-service then asks
     * payment-service to PARK the customer's refund for HQ rather than reverse it, so the
     * payment stays PAID and the courier's deposit still expects the notes. payment-service
     * ignores the flag for anything that is not courier-held cash.
     */
    holdRefund = false,
  ): Promise<void> {
    try {
      await this.advanceOrder(
        orderId,
        'CANCELLED',
        authorization,
        holdRefund ? { holdRefund: true } : undefined,
      );
    } catch (exception) {
      // A replay asking again: order-service refusing means it is already cancelled.
      if (refusalIsFine && exception instanceof OrderAlreadyClaimedError) return;
      /*
       * Fail-open stays — the comment above is right, a lost failure report is worse than a
       * stuck order. What was wrong is that NOBODY WAS TOLD.
       *
       * `logger.error` wrote one line into a container log, and the resulting state is
       * invisible to every query anyone would think to run: the delivery reads FAILED, the
       * order is still alive holding its stock reservation, the customer has been told
       * nothing, and `order_status_history` has no row because the cancellation never
       * happened. "Recoverable by hand" needs a hand that knows.
       *
       * The staff cancel route now refuses a caller without `orderFulfilment` before any write
       * (every `tracking` role holds it today, asserted in packages/access capabilities.spec.ts),
       * so a 403 here would mean the matrix was edited between the two services.
       */
      alertServerError({
        method: 'POST',
        path: `/internal/orders/${orderId}/cancel-after-failed-delivery`,
        status: 0,
        exception,
      });
      this.logger.error(
        `Delivery failed but order ${orderId} could not be cancelled — it is still holding ` +
          `stock and the customer has not been told. Cancel it by hand, or check whether the ` +
          `caller holds orderFulfilment (tracking alone is not enough).`,
      );
    }
  }

  /**
   * Records a contact attempt (design 5a) and returns the no-show gate status the
   * app timer shows. Only allowed while the delivery is still in progress.
   */
  async recordContactAttempt(
    driverId: string,
    id: string,
    method: ContactMethod,
    note?: string,
    now: Date = new Date(),
  ): Promise<NoShowStatus> {
    const delivery = await this.ownedByDriver(driverId, id);
    if (!isActive(delivery.status)) {
      throw new DeliveryNotActiveError();
    }
    const state = await this.deliveries.recordContactAttempt(id, driverId, method, note ?? null);
    return this.noShowStatus(state, delivery.depotId, now);
  }

  /**
   * CA-4-30 — the no-show screen's state, readable rather than only writable.
   *
   * The gate lives entirely on the server, but the only route that reported it was the
   * POST that ADDS an attempt. So a courier whose app was killed — a phone that swapped
   * apps while they were knocking, a battery saver, a crash — came back to a screen that
   * said "0 percobaan" and a 05:00 countdown, over a delivery that already had two
   * attempts and a running clock. The only way to see the truth was to make another
   * attempt, which is exactly what the gate exists to stop them faking.
   */
  async contactStatus(driverId: string, id: string, now: Date = new Date()): Promise<NoShowStatus> {
    const delivery = await this.ownedByDriver(driverId, id);
    const state = await this.deliveries.contactState(id);
    return this.noShowStatus(state, delivery.depotId, now);
  }

  private noShowStatus(state: ContactState, depotId: string | null, now: Date): NoShowStatus {
    const policy = this.noShowPolicy(depotId);
    return {
      attempts: state.attempts,
      eligibleAt: noShowEligibleAt(state, policy),
      canMarkNoShow: canMarkNoShow(state, policy, now),
      minAttempts: policy.minAttempts,
    };
  }

  /**
   * Fails the delivery as a no-show (design 5a), only once the contact-attempt +
   * wait gate is satisfied. Recorded as a FAILED with a no-show reason.
   */
  async markNoShow(
    driverId: string,
    id: string,
    now: Date = new Date(),
    authorization = '',
  ): Promise<DeliveryRecord> {
    const delivery = await this.ownedByDriver(driverId, id);
    // Already marked no-show: a replay of the offline queue, not a second failure.
    if (delivery.status === DeliveryStatus.FAILED && delivery.failureReason === NO_SHOW_REASON) {
      return delivery;
    }
    this.assertTransition(delivery.status, DeliveryStatus.FAILED);
    const state = await this.deliveries.contactState(id);
    if (!canMarkNoShow(state, this.noShowPolicy(delivery.depotId), now)) {
      throw new NoShowNotEligibleError(
        this.config.noShowMinContactAttempts(delivery.depotId),
        this.config.noShowMinWaitSeconds(delivery.depotId),
      );
    }
    this.logger.warn(`Delivery ${id} failed as no-show by driver ${driverId}`);
    // Status first, order second — see `fail`. No cash here, so a lost race is a plain replay.
    let failed: DeliveryRecord;
    try {
      failed = await this.deliveries.applyStatus(
        id,
        delivery.status,
        DeliveryStatus.FAILED,
        { failedAt: new Date(), failureReason: NO_SHOW_REASON, failureReasonCode: 'NO_SHOW' },
        driverId,
        NO_SHOW_REASON,
      );
    } catch (error) {
      return this.replayIfAlreadyAt(error, id, DeliveryStatus.FAILED, async (won) => won);
    }
    // No answer to "did the cash go back" exists here, so any cash still PAID counts as held (D1).
    await this.cancelOrderFor(failed.orderId, authorization, false, true);
    return failed;
  }

  /**
   * A repeat of a reschedule that already landed. Re-runs the two steps that follow the
   * status write and may not have happened (the cash reversal throws; the order hand-back
   * can be refused once it already moved), then answers with the record.
   */
  private async finishRescheduleReplay(
    delivery: DeliveryRecord,
    driverId: string,
    input: RescheduleInput,
  ): Promise<DeliveryRecord> {
    // Always retried, whatever the cash answer: the first attempt may have died on the
    // hand-back alone, and the order would stay pinned to the abandoned attempt.
    await this.settleHeldCash(delivery, driverId, input.cashReturned ?? false, 'dijadwalkan ulang');
    try {
      await this.advanceOrder(
        delivery.orderId,
        'PREPARING',
        input.authorization ?? '',
        this.handBackMeta(input),
      );
    } catch (error) {
      if (!(error instanceof OrderAlreadyClaimedError)) throw error;
    }
    return delivery;
  }

  /** An invalid order carries its reason onto the order's status history for the depot. */
  private handBackMeta(input: RescheduleInput): OrderAdvanceMeta | undefined {
    return input.invalidOrder && input.note ? { note: input.note } : undefined;
  }

  /** A repeat of the same request: same date to the millisecond, or the same invalid-order note. */
  private sameReschedule(row: DeliveryRecord, input: RescheduleInput): boolean {
    if (input.invalidOrder) {
      return row.rescheduledFor === null && row.rescheduleNote === (input.note ?? null);
    }
    return row.rescheduledFor?.getTime() === input.rescheduledFor?.getTime();
  }

  /**
   * Courier: "Pesanan tidak valid". Owner decision 3 Dec: the order goes back to the depot
   * (PREPARING) and the depot cancels it. A variant of reschedule, with the same cash
   * question and the same hand-back, but no new slot and no customer notice. The note
   * (`Pesanan tidak valid: <alasan>`) is the marker, so no migration is needed. RESCHEDULED
   * is never a courier failure, so this stays out of the failure statistics.
   */
  async markInvalidOrder(
    driverId: string,
    id: string,
    input: { reason: string; cashReturned?: boolean; authorization?: string },
  ): Promise<DeliveryRecord> {
    const reason = input.reason?.trim();
    if (!reason) throw new BadRequestException('Tulis alasan pesanan tidak valid.');
    return this.reschedule(driverId, id, {
      rescheduledFor: null,
      invalidOrder: true,
      note: `${INVALID_ORDER_PREFIX}: ${reason}`.slice(0, 255),
      cashReturned: input.cashReturned,
      authorization: input.authorization,
      initiator: 'DEPOT',
    });
  }

  /**
   * Reschedules the delivery to a later slot (design 3c). The delivery goes
   * RESCHEDULED (non-active, frees the driver) and the order is NOT advanced —
   * dispatch re-assigns it later. The customer notice is best-effort.
   */
  async reschedule(driverId: string, id: string, input: RescheduleInput): Promise<DeliveryRecord> {
    const delivery = await this.ownedByDriver(driverId, id);
    /*
     * Narrower than the two above, because a reschedule carries a decision.
     *
     * DELIVERED and FAILED are terminal, so a second one can only be a replay. RESCHEDULED
     * is not: dispatch re-assigns from it, and a courier asking for a DIFFERENT date is
     * making a new request, not repeating one. So the replay must say the same thing —
     * same date to the millisecond — and anything else still conflicts.
     */
    if (delivery.status === DeliveryStatus.RESCHEDULED && this.sameReschedule(delivery, input)) {
      return this.finishRescheduleReplay(delivery, driverId, input);
    }
    this.assertTransition(delivery.status, DeliveryStatus.RESCHEDULED);
    /*
     * CA-4-33: a new delivery time in the PAST is not a reschedule.
     *
     * The date was taken as typed and written straight onto the delivery, and the customer
     * is told about it — so a mis-typed year told somebody their water was coming last
     * March. Nothing downstream could catch it either: dispatch reads `rescheduledFor` to
     * decide what to assign next, and a date already gone sorts to the front of that queue.
     *
     * The floor is NOW rather than "today", so a courier agreeing "in an hour" still works
     * and only a genuinely elapsed time is refused. Guarded here, in the one method every
     * caller routes through, rather than in the DTO — a `min` on the input is a courtesy,
     * not the rule (the offline queue replays a body nothing re-validates in the browser).
     */
    if (input.rescheduledFor && input.rescheduledFor.getTime() < Date.now()) {
      throw new BadRequestException('Waktu antar ulang tidak boleh sudah lewat');
    }
    // Status first, money second — see `fail`. A reversal that throws leaves the row
    // RESCHEDULED; the retry lands in `finishRescheduleReplay`.
    let updated: DeliveryRecord;
    try {
      updated = await this.deliveries.applyStatus(
        id,
        delivery.status,
        DeliveryStatus.RESCHEDULED,
        {
          rescheduledFor: input.rescheduledFor,
          rescheduleSlot: input.slot ?? null,
          rescheduleNote: input.note ?? null,
          // The courier endpoint is "the new time agreed with the customer" (design 3c).
          rescheduleInitiator: input.initiator ?? 'CUSTOMER',
        },
        driverId,
        input.note ?? null,
      );
    } catch (error) {
      if (!(error instanceof StaleDeliveryStatusError)) throw error;
      const now = await this.deliveries.findById(id);
      if (now?.status === DeliveryStatus.RESCHEDULED && this.sameReschedule(now, input)) {
        return this.finishRescheduleReplay(now, driverId, input);
      }
      throw error;
    }
    try {
      await this.settleHeldCash(delivery, driverId, input.cashReturned ?? false, 'dijadwalkan ulang');
    } catch (error) {
      await this.deliveries
        .applyStatus(
          id,
          DeliveryStatus.RESCHEDULED,
          delivery.status,
          {
            rescheduledFor: null,
            rescheduleSlot: null,
            rescheduleNote: null,
            rescheduleInitiator: null,
          },
          driverId,
          'Pengembalian tunai gagal dikonfirmasi; status dikembalikan.',
        )
        .catch((undoError: Error) =>
          this.logger.error(`Delivery ${id} stays RESCHEDULED, undo refused: ${undoError.message}`),
        );
      throw error;
    }
    // Hand the order back to the dispatch queue. reschedule frees the courier, so leaving
    // the order on the abandoned attempt's status (ON_DELIVERY etc.) pinned it there: the
    // re-assignment could not advance it and the order could never be delivered.
    await this.advanceOrder(
      delivery.orderId,
      'PREPARING',
      input.authorization ?? '',
      this.handBackMeta(input),
    );
    // The person waiting at home is the one this change is about, and for a long time
    // they were the only party not told: the courier picked a new slot, the order went
    // back to the queue, and this line logged "notice pending". crm's internal endpoint
    // has been carrying order, depot, promo, hr and auth notifications for months.
    if (input.rescheduledFor) {
      await this.notifyRescheduled(delivery, { ...input, rescheduledFor: input.rescheduledFor });
    }
    return updated;
  }

  /**
   * Tell the customer their delivery moved. Fail-open at every step, because the
   * reschedule is already committed: no adapter, no phone on the delivery, or a crm
   * error each log why and return.
   *
   * `recipientPhone` is nullable — a walk-in counter sale has no one to call — so the
   * absence is reported as itself rather than sent to crm as an empty string, which crm
   * would 400 and the adapter would swallow.
   *
   * `customerId` is snapshotted at assignment — the column shipped two releases before this
   * line, and its index one — so the notice threads into that customer's in-app feed as well
   * as reaching their phone. A delivery assigned before the column existed, or a counter sale
   * with no account behind it, carries null: crm stores a null owner and the notice is
   * phone-only, which is the honest outcome rather than a guessed one.
   */
  private async notifyRescheduled(
    delivery: {
      id: string;
      orderNumber: string;
      recipientPhone: string | null;
      customerId?: string | null;
    },
    input: { rescheduledFor: Date; slot?: string | null; note?: string | null },
  ): Promise<void> {
    if (!this.customerNotifications) {
      this.logger.warn(`Delivery ${delivery.id} rescheduled — no notification adapter configured`);
      return;
    }
    if (!delivery.recipientPhone) {
      this.logger.warn(
        `Delivery ${delivery.id} rescheduled — no recipient phone on the delivery, customer not told`,
      );
      return;
    }
    await this.customerNotifications.notify(
      'DELIVERY_RESCHEDULED',
      delivery.recipientPhone,
      {
        orderNumber: delivery.orderNumber,
        // The customer reads this: a WIB day, never "2026-12-21T03:00:00.000Z".
        rescheduledFor: this.rescheduleDay(input.rescheduledFor),
        // Meta refuses an empty template parameter, so a reschedule without a slot label never
        // reached WhatsApp at all. The agreed clock time stands in for the missing label.
        slot: input.slot?.trim() || `pukul ${this.rescheduleClock(input.rescheduledFor)} WIB`,
        note: input.note ?? '',
      },
      delivery.customerId ?? null,
    );
  }

  /** "Senin, 21 Desember 2026" in the business zone. */
  private rescheduleDay(at: Date): string {
    return new Intl.DateTimeFormat('id-ID', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: this.config.businessTimeZone,
    }).format(at);
  }

  /** "10.00" in the business zone. */
  private rescheduleClock(at: Date): string {
    return new Intl.DateTimeFormat('id-ID', {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZone: this.config.businessTimeZone,
    }).format(at);
  }

  private noShowPolicy(depotId: string | null): NoShowPolicy {
    return {
      minAttempts: this.config.noShowMinContactAttempts(depotId),
      minWaitSeconds: this.config.noShowMinWaitSeconds(depotId),
    };
  }

  /**
   * Records the driver's latest position for live tracking (PRD 10a). Only the
   * assigned driver may ping, and only while the delivery is still in progress
   * (a delivered/failed delivery no longer moves). Latest position overwrites the
   * previous one — no track history is kept in the MVP.
   */
  async reportLocation(
    driverId: string,
    id: string,
    lat: number,
    lng: number,
  ): Promise<DeliveryRecord> {
    // A projection, not the whole delivery (audit S-17): a ping arrives every few seconds
    // per courier on the road, and it used to drag the full status history and the delivery
    // proof back with it just to check an id and a status.
    const state = await this.deliveries.findPingState(id);
    if (!state) {
      throw new DeliveryNotFoundError();
    }
    if (state.driverId !== driverId) {
      throw new NotAssignedDriverError();
    }
    if (!isActive(state.status)) {
      throw new DeliveryNotActiveError();
    }
    const eta = await this.estimateArrival({ ...state, lastLat: lat, lastLng: lng });
    return this.deliveries.updateLocation(id, lat, lng, eta);
  }

  /**
   * The courier's own view of one delivery, plus whether they are holding its cash.
   *
   * CA-4-03. `cashHeld` used to be decided on the phone: the screen called the STAFF
   * payment route with the courier's own token and turned any failure into
   * `.catch(() => false)`. Three separate things therefore rendered as "cash already
   * taken" — a 403 (the route is guarded by `paymentSettle`, which not every dispatching
   * role holds), a 429, and a phone that lost signal between the two requests. Deciding it
   * here removes all three: the internal key never 403s.
   *
   * Fails OPEN, and open here means TRUE. If payment-service cannot answer, the courier is
   * asked whether they returned the cash rather than not asked — one extra tap against
   * silently losing the money. A wrong `true` costs nothing downstream: `settleHeldCash`
   * re-reads the payment and does nothing unless it really is CASH and PAID, and the
   * deposit is computed from payment-service directly, never from this flag.
   *
   * An order with no COD never had cash at the door, so it is answered without asking.
   */
  async getForDriver(driverId: string, id: string): Promise<DriverDeliveryView> {
    const delivery = await this.deliveries.findById(id);
    if (!delivery || delivery.driverId !== driverId) {
      throw new DeliveryNotFoundError();
    }
    if (!delivery.codAmount) return { ...delivery, cashHeld: false };
    try {
      const payment = await this.payments.forOrder(delivery.orderId);
      return { ...delivery, cashHeld: payment?.method === 'CASH' && payment.status === 'PAID' };
    } catch (error) {
      this.logger.warn(
        `payment status unreadable for order ${delivery.orderId} (${(error as Error).message}) — ` +
          'assuming the courier is holding the cash so they are asked rather than not asked',
      );
      return { ...delivery, cashHeld: true };
    }
  }

  async getAny(id: string): Promise<DeliveryRecord> {
    const delivery = await this.deliveries.findById(id);
    if (!delivery) {
      throw new DeliveryNotFoundError();
    }
    return delivery;
  }

  async listForDriver(driverId: string, input: ListDeliveriesInput): Promise<Page<DeliveryRecord>> {
    return this.search({ ...input, driverId });
  }

  async listAll(input: ListDeliveriesInput): Promise<Page<DeliveryRecord>> {
    return this.search(input);
  }

  /**
   * Delete proof-of-delivery records older than `cutoff`, and the photos with them.
   *
   * The window is NOT computed here any more. admin-service owns the retention policy
   * for every dataset and sends the cutoff; deriving it a second time from a depot
   * setting gave the same legal rule two owners that could silently disagree.
   *
   * H-22: the row alone was never erasure. The photo is of someone's doorstep, often with
   * them in frame, and it outlived the record by however long the bucket kept it.
   */
  /**
   * UU PDP item 13: scrub one person from this service's rows.
   *
   * Called by auth-service's erasure registry, which reports a dataset it cannot reach as
   * UNENFORCED rather than skipping it — so the endpoint existing is half the fix.
   */
  /**
   * A PDP export: what this service holds ABOUT the person — where it went, the pin, the
   * landmark, who signed. Not the courier's live position, staff ids or raw storage links:
   * those are other people's data and internal handles.
   */
  async exportPerson(customerId: string, phone: string | null): Promise<PdpDeliveryExport> {
    const { items, truncated } = await this.deliveries.listForPerson(customerId, phone);
    return {
      truncated,
      items: items.map((d) => ({
        orderNumber: d.orderNumber,
        status: d.status,
        destinationAddress: d.destinationAddress,
        destinationLat: d.destinationLat,
        destinationLng: d.destinationLng,
        recipientPhone: d.recipientPhone,
        notes: d.notes,
        deliveryWindow: d.deliveryWindow,
        assignedAt: d.assignedAt,
        deliveredAt: d.deliveredAt,
        proof: d.proof
          ? {
              recipientName: d.proof.recipientName,
              latitude: d.proof.latitude,
              longitude: d.proof.longitude,
            }
          : null,
      })),
    };
  }

  async erasePerson(customerId: string, phone: string | null): Promise<{ erased: number }> {
    const erased = await this.deliveries.erasePerson(customerId, phone);
    this.logger.log(`PDP erasure: scrubbed ${erased} delivery row(s) for ${customerId}`);
    return { erased };
  }

  /**
   * CA-4-49 — a time-limited link to one stored photo, minted on demand.
   *
   * Owner decision 2026-09-04: expiring signed links, not a public bucket. Fifteen minutes
   * is what a PoD screen needs, and a dispute reviewer months later gets a fresh link
   * rather than an old one that still works — which is the whole point.
   *
   * Returns null when there is nothing to sign: no photo on the row, a URL whose key
   * cannot be derived (a hand-typed value from before the upload path existed), or no
   * storage bound at all. The caller turns that into a 404, never into a broken image.
   */
  async signedPhotoUrl(url: string | null): Promise<string | null> {
    if (!url || !this.storage) return null;
    const key = storageKeyFromUrl(url);
    if (!key) return null;
    return this.storage.signedUrl(key, DeliveryService.PHOTO_LINK_TTL_SECONDS);
  }

  /**
   * DLV-4: metres between the proof's GPS reading and the order's destination, or null when
   * the order carries no pinned coordinates — an address problem, not a courier one, and
   * inventing a zero would hide it.
   */
  private proofDistance(
    delivery: { destinationLat: number | null; destinationLng: number | null },
    proof: ProofInput,
  ): number | null {
    if (delivery.destinationLat === null || delivery.destinationLng === null) return null;
    return Math.round(
      haversineMeters(proof.latitude, proof.longitude, delivery.destinationLat, delivery.destinationLng),
    );
  }

  async purgeProofsOlderThan(cutoff: Date): Promise<{ purged: number }> {
    const { count: purged, urls } = await this.deliveries.purgeProofsBefore(cutoff);
    for (const url of urls) {
      const key = storageKeyFromUrl(url);
      if (!key) {
        this.logger.warn(`Retention: cannot derive a storage key from ${url}; object left behind`);
        continue;
      }
      if (!this.storage) {
        this.logger.warn(`Retention: no storage bound; ${key} not deleted`);
        continue;
      }
      try {
        await this.storage.remove(key);
      } catch (err) {
        // The row is already gone; a bucket that refuses one delete must not abort the
        // sweep for every other customer. Logged so the leftover object is findable.
        this.logger.error(
          `Retention: deleted the proof row but not ${key}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    if (purged > 0) {
      this.logger.log(
        `Purged ${purged} proof-of-delivery record(s) and ${urls.length} object(s) older than ${cutoff.toISOString()}`,
      );
    }
    return { purged };
  }

  private async advance(
    driverId: string,
    id: string,
    to: DeliveryStatus,
    timestamps: DeliveryTimestamps,
    authorization: string,
  ): Promise<DeliveryRecord> {
    const delivery = await this.ownedByDriver(driverId, id);
    this.assertTransition(delivery.status, to);
    // At ON_DELIVERY start, compute the customer-facing ETA once and both persist it
    // locally and push it onto the order payload the customer reads.
    const eta =
      to === DeliveryStatus.ON_DELIVERY ? await this.estimateArrival(delivery) : undefined;
    const orderStatus = orderStatusFor(to);
    // Status first (the guarded write), order second: the shape `assign` uses. The other way
    // round, a courier who lost the compare-and-set had already moved the order. If
    // order-service refuses, the delivery goes back to where it was.
    const updated = await this.deliveries.applyStatus(
      id,
      delivery.status,
      to,
      eta ? { ...timestamps, estimatedArrivalAt: eta } : timestamps,
      driverId,
      null,
    );
    if (orderStatus) {
      try {
        await this.advanceOrder(
          delivery.orderId,
          orderStatus,
          authorization,
          eta ? { estimatedArrivalAt: eta } : undefined,
        );
      } catch (error) {
        await this.deliveries
          .applyStatus(id, to, delivery.status, {}, driverId, 'Order-service menolak; status dikembalikan.')
          .catch((undoError: Error) =>
            this.logger.error(`Delivery ${id} stays ${to}, undo refused: ${undoError.message}`),
          );
        throw error;
      }
    }
    return updated;
  }

  /**
   * Estimates arrival at ON_DELIVERY start: straight-line distance ÷ an assumed
   * urban speed. Origin = the driver's last GPS ping if we have one, else the
   * depot's coordinates. Returns undefined (no estimate) when the destination has
   * no coordinates or no origin can be resolved — the customer UI falls back
   * gracefully. Best-effort: a depot-lookup failure never blocks the transition.
   */
  private async estimateArrival(
    delivery: Pick<
      DeliveryRecord,
      'destinationLat' | 'destinationLng' | 'lastLat' | 'lastLng' | 'depotId'
    >,
  ): Promise<Date | undefined> {
    if (delivery.destinationLat == null || delivery.destinationLng == null) return undefined;
    let originLat = delivery.lastLat;
    let originLng = delivery.lastLng;
    if (originLat == null || originLng == null) {
      const depot = delivery.depotId
        ? await this.depots.find(delivery.depotId).catch(() => null)
        : null;
      if (!depot) return undefined;
      originLat = depot.lat;
      originLng = depot.lng;
    }
    const meters = haversineMeters(
      originLat,
      originLng,
      delivery.destinationLat,
      delivery.destinationLng,
    );
    const metersPerMinute = (this.config.urbanSpeedKmph(delivery.depotId) * 1000) / 60;
    const minutes = meters / metersPerMinute;
    return new Date(Date.now() + minutes * 60_000);
  }

  /**
   * B2: staff take a delivery back off a courier who cannot finish it.
   *
   * Every escape hatch the domain already allows — ASSIGNED / PICKED_UP / ON_DELIVERY to
   * FAILED or RESCHEDULED — was keyed to `ownedByDriver`, so ONLY the courier holding the
   * delivery could take it. A courier whose phone dies takes the order with them: it
   * freezes mid-flight, and the stock reserved at checkout stays held behind it. Dispatch
   * could not route around it either, because `assign` refuses while a live delivery row
   * exists and only the courier could move it to RESCHEDULED.
   *
   * Two actions, because the two situations are different money:
   *
   * - `releaseByStaff` frees the courier and hands the ORDER back to the dispatch queue.
   *   The customer is still getting their water; somebody else takes it. Same move the
   *   courier's own reschedule makes, and `assign` re-opens the RESCHEDULED row.
   * - `cancelByStaff` ends it. The order is cancelled, which is what gives the checkout
   *   hold back — a frozen order holds stock nobody can sell.
   *
   * Authorised by depot rather than by ownership: this is the depot's dispatcher acting on
   * their own depot's work, which is exactly the thing the courier cannot do.
   */
  async releaseByStaff(
    user: AuthenticatedUser,
    id: string,
    reason: string,
    authorization = '',
  ): Promise<DeliveryRecord> {
    const delivery = await this.staffOwned(user, id);
    this.assertTransition(delivery.status, DeliveryStatus.RESCHEDULED);
    this.logger.warn(`Delivery ${id} released by staff ${user.sub}: ${reason}`);
    const updated = await this.deliveries.applyStatus(
      id,
      delivery.status,
      DeliveryStatus.RESCHEDULED,
      // A depot release is how the courier is swapped: it must NOT restart the SLA clock.
      { rescheduleNote: reason, rescheduleInitiator: 'DEPOT' },
      user.sub,
      reason,
    );
    // Back to the dispatch queue. Leaving the order on the abandoned attempt's status
    // (PICKED_UP, ON_DELIVERY) pins it there: the re-assignment cannot advance it and the
    // order can never be delivered — the same trap the courier's reschedule fixed.
    await this.advanceOrder(delivery.orderId, 'PREPARING', authorization);
    return updated;
  }

  async cancelByStaff(
    user: AuthenticatedUser,
    id: string,
    reason: string,
    authorization = '',
  ): Promise<DeliveryRecord> {
    /*
     * `tracking` alone is not enough: SUPERVISOR / ASSISTANT_SUPERVISOR hold it but not
     * `orderFulfilment`, so order-service refused the cancel (403) AFTER the delivery had
     * already gone FAILED. Refused here, before any write.
     */
    if (!can('orderFulfilment', user.role)) throw new StaffCannotCancelOrderError();
    const delivery = await this.staffOwned(user, id);
    this.assertTransition(delivery.status, DeliveryStatus.FAILED);
    this.logger.warn(`Delivery ${id} cancelled by staff ${user.sub}: ${reason}`);
    // Status first (see `fail`): a courier's Selesai that landed in between wins, and the
    // order is never cancelled/refunded over delivered goods. The loser only answers.
    let failed: DeliveryRecord;
    try {
      failed = await this.deliveries.applyStatus(
        id,
        delivery.status,
        DeliveryStatus.FAILED,
        { failedAt: new Date(), failureReason: reason, failureReasonCode: 'DEPOT_CANCELLED' },
        user.sub,
        reason,
      );
    } catch (error) {
      // The winner's order cancel may have failed open: retry it (a refusal means it landed).
      return this.replayIfAlreadyAt(error, id, DeliveryStatus.FAILED, async (won) => {
        await this.cancelOrderFor(won.orderId, authorization, true);
        return won;
      });
    }
    // Fail-open on order-service exactly like the courier's own failure report.
    await this.cancelOrderFor(failed.orderId, authorization);
    return failed;
  }

  /** A delivery this staff member's depot owns. The staff counterpart of `ownedByDriver`. */
  private async staffOwned(user: AuthenticatedUser, id: string): Promise<DeliveryRecord> {
    const delivery = await this.getAny(id);
    assertDepotAccess(user, delivery.depotId);
    return delivery;
  }

  private async ownedByDriver(driverId: string, id: string): Promise<DeliveryRecord> {
    const delivery = await this.getAny(id);
    if (delivery.driverId !== driverId) {
      throw new NotAssignedDriverError();
    }
    return delivery;
  }

  private assertTransition(from: DeliveryStatus, to: DeliveryStatus): void {
    if (!canTransition(from, to)) {
      throw new InvalidDeliveryTransitionError(from, to);
    }
  }

  // ponytail: no cross-service transaction — order-service is advanced first
  // (it validates BR-012), then the delivery is persisted locally. A failure
  // between the two is logged and surfaced; local persistence shares one DB and
  // effectively never half-commits.
  private async advanceOrder(
    orderId: string,
    status: OrderFulfilmentStatus,
    authorization: string,
    meta?: OrderAdvanceMeta,
  ): Promise<void> {
    try {
      await this.orders.advanceStatus(orderId, status, authorization, meta);
    } catch (error) {
      this.logger.error(
        `Order sync to ${status} failed for order ${orderId}: ${(error as Error).message}`,
      );
      /*
       * A refused transition is not a failure to retry. Until this, every one of them came
       * back as `OrderCoordinationError` — "Could not update the order for this delivery.
       * Please try again.", in English, on an otherwise Indonesian screen — so the courier
       * who lost a race by half a second was told to retry something that will never
       * succeed. A dropped signal still raises the 422; only a refusal lands on the 409.
       */
      if ((error as { onHold?: boolean }).onHold) {
        throw new DepotOnHoldError();
      }
      if ((error as { refused?: boolean }).refused) {
        throw new OrderAlreadyClaimedError();
      }
      if ((error as { denied?: boolean }).denied) {
        throw new OrderOutOfScopeError();
      }
      throw new OrderCoordinationError();
    }
  }

  private async search(
    input: ListDeliveriesInput & { driverId?: string },
  ): Promise<Page<DeliveryRecord>> {
    const page = Math.max(1, input.page ?? 1);
    const limit = Math.min(DeliveryService.MAX_LIMIT, Math.max(1, input.limit ?? 20));
    const { items, total, nextCursor } = await this.deliveries.search({
      page,
      limit,
      cursor: input.cursor,
      driverId: input.driverId,
      depotIds: input.depotIds,
      orderId: input.orderId,
      customerId: input.customerId,
      status: input.status,
      statuses: input.statuses,
    });
    return buildPage(items, total, page, limit, nextCursor);
  }
}
