import { randomUUID } from 'node:crypto';

import { ForbiddenException } from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

import { SettingRow, SettingsCache } from '@hydromart/platform';

import { DeliveryConfigService } from '../../src/config/delivery-config.service';
import { DeliveryStatus, OrderFulfilmentStatus } from '../../src/domain/delivery-status';
import { slaClockStart } from '../../src/domain/sla';
import {
  DeliveryAlreadyExistsError,
  DriverBusyError,
  SettlementChargePendingError,
  SettlementNoChargePendingError,
  SettlementNotSubmittedError,
  StaleDeliveryStatusError,
} from '../../src/domain/errors';
import {
  CreateDeliveryData,
  CodBearing,
  UnsettledCod,
  UnfinishedDelivery,
  CodHeldRow,
  FailedDeliveryRow,
  DeliveredRow,
  DeliveryQuery,
  DeliveryPingState,
  DeliveryRecord,
  DeliveryRepository,
  DeliveryTimestamps,
  DepotCourierActivity,
  DepotDeliveredCount,
  DepotSlaStats,
  ProofRecord,
  ReportRange,
  SlaCandidate,
  SlaStats,
  StoredSla,
} from '../../src/application/ports/delivery.repository';
import { ClaimableOrder, OrderLookupPort } from '../../src/application/ports/order-lookup.port';
import { ContactMethod, ContactState } from '../../src/domain/no-show';
import {
  OrderAdvanceMeta,
  OrderCoordinationPort,
} from '../../src/application/ports/order-coordination.port';
import { DepotLocation, DepotLocationPort } from '../../src/application/ports/depot-location.port';
import {
  OrderPaymentPort,
  OrderPaymentSnapshot,
} from '../../src/application/ports/order-payment.port';
import {
  OpenShiftData,
  ShiftQuery,
  ShiftRecord,
  ShiftRepository,
  ShiftStatusPatch,
} from '../../src/application/ports/shift.repository';
import { ShiftStatus } from '../../src/domain/shift';
import {
  CreateIncidentData,
  IncidentRecord,
  IncidentRepository,
} from '../../src/application/ports/incident.repository';
import {
  OpsIncidentAlert,
  OpsNotifierPort,
  OpsSlaBreachAlert,
  OpsSettlementAlert,
} from '../../src/application/ports/ops-notifier.port';
import {
  CashCollected,
  CashCollectionPort,
} from '../../src/application/ports/cash-collection.port';
import { RatingPort, RatingSummary } from '../../src/application/ports/rating.port';
import {
  CashVarianceChargedEvent,
  CourierPaidEarnings,
  CourierPayoutPort,
  DeliveryCompletedEvent,
} from '../../src/application/ports/courier-payout.port';
import {
  CourierDeposit,
  CourierShortfall,
  CreateSettlementData,
  OperatorSettlementStats,
  ResolveSettlementPatch,
  SettlementQuery,
  SettlementRecord,
  SettlementRepository,
} from '../../src/application/ports/settlement.repository';
import { SettlementStatus, canResolve } from '../../src/domain/settlement';
import { SettingsRepository } from '../../src/application/ports/settings.repository';

let seq = 0;
const nextDate = (): Date => new Date(1_800_000_000_000 + (seq += 1) * 1000);

// Realm-safe deep clone. `structuredClone` is a Node builtin whose Dates carry the
// outer-realm Date prototype, so inside Jest's vm sandbox `toBeInstanceOf(Date)`
// fails ("Expected Date, Received Date"). Rebuilding Dates with the sandbox's own
// `new Date` keeps `instanceof` honest. ponytail: handles only Date/array/plain-object
// (all these records ever hold); widen if a Map/Set/etc. ever appears.
function clone<T>(value: T): T {
  if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => clone(v)) as unknown as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, clone(v)]),
    ) as T;
  }
  return value;
}

const ACTIVE: DeliveryStatus[] = [
  DeliveryStatus.ASSIGNED,
  DeliveryStatus.PICKED_UP,
  DeliveryStatus.ON_DELIVERY,
];

/** J8: the states a delivery is still on the road in — the ones an SLA can still be blown by. */
const IN_FLIGHT: DeliveryStatus[] = [
  DeliveryStatus.ASSIGNED,
  DeliveryStatus.PICKED_UP,
  DeliveryStatus.ON_DELIVERY,
];

export class InMemoryDeliveryRepository implements DeliveryRepository {
  rows: DeliveryRecord[] = [];
  /** J8: stands in for the `slaAlertedAt` column. */
  slaAlerted = new Map<string, Date>();
  attempts: {
    deliveryId: string;
    driverId: string;
    method: ContactMethod;
    note: string | null;
    createdAt: Date;
  }[] = [];

  async create(data: CreateDeliveryData): Promise<DeliveryRecord> {
    const now = nextDate();
    const rec: DeliveryRecord = {
      ...data,
      // B5: optional on the create payload (a delivery made before the column existed
      // carries no window), required on the record — so it is defaulted here, once.
      deliveryWindow: data.deliveryWindow ?? null,
      id: randomUUID(),
      status: DeliveryStatus.ASSIGNED,
      lastLat: null,
      lastLng: null,
      lastLocationAt: null,
      estimatedArrivalAt: null,
      assignedAt: now,
      slaStartedAt: null,
      slaThresholdMinutes: null,
      slaOnTime: null,
      rescheduleInitiator: null,
      pickedUpAt: null,
      startedAt: null,
      deliveredAt: null,
      failedAt: null,
      failureReason: null,
      failureReasonCode: null,
      rescheduledFor: null,
      rescheduleSlot: null,
      rescheduleNote: null,
      proof: null,
      history: [{ status: DeliveryStatus.ASSIGNED, changedBy: null, note: null, createdAt: now }],
      createdAt: now,
      updatedAt: now,
    };
    this.rows.push(rec);
    return clone(rec);
  }
  async findById(id: string): Promise<DeliveryRecord | null> {
    const row = this.rows.find((r) => r.id === id);
    return row ? clone(row) : null;
  }
  // Audit S-17: the narrow ping read. It returns ONLY the columns the real projection
  // selects, so a service that starts reading history off it fails here first.
  pingStateCalls = 0;
  async findPingState(id: string): Promise<DeliveryPingState | null> {
    this.pingStateCalls += 1;
    const row = this.rows.find((r) => r.id === id);
    return row
      ? {
          id: row.id,
          driverId: row.driverId,
          status: row.status,
          depotId: row.depotId,
          destinationLat: row.destinationLat,
          destinationLng: row.destinationLng,
          lastLat: row.lastLat,
          lastLng: row.lastLng,
        }
      : null;
  }
  async findByOrder(orderId: string): Promise<DeliveryRecord | null> {
    const row = this.rows.find((r) => r.orderId === orderId);
    return row ? clone(row) : null;
  }
  async listForPerson(customerId: string, phone: string | null) {
    const items = this.rows
      .filter(
        (r) =>
          r.customerId === customerId ||
          (phone !== null && r.customerId == null && r.recipientPhone === phone),
      )
      .map((r) => clone(r));
    return { items, truncated: false };
  }

  /** PDP erasure: the person goes, the delivery stays (it is half of a FINANCIAL order). */
  async erasePerson(customerId: string, phone: string | null): Promise<number> {
    let n = 0;
    for (const row of this.rows) {
      if (row.customerId !== customerId && (phone === null || row.recipientPhone !== phone))
        continue;
      row.recipientPhone = null;
      row.notes = null;
      if (row.status === 'DELIVERED' || row.status === 'FAILED') {
        row.destinationAddress = '';
        row.destinationLat = null;
        row.destinationLng = null;
      }
      if (row.proof) row.proof.recipientName = '';
      n += 1;
    }
    return n;
  }

  async countActiveByDrivers(driverIds: readonly string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const id of driverIds) {
      const n = await this.countActiveByDriver(id);
      if (n > 0) out.set(id, n);
    }
    return out;
  }

  async countActiveByDriver(driverId: string): Promise<number> {
    return this.rows.filter((r) => r.driverId === driverId && ACTIVE.includes(r.status)).length;
  }
  async createIfUnderCap(data: CreateDeliveryData, max: number): Promise<DeliveryRecord> {
    if ((await this.countActiveByDriver(data.driverId)) >= max) throw new DriverBusyError();
    return this.create(data);
  }
  async reassignIfUnderCap(
    id: string,
    driverId: string,
    changedBy: string,
    note: string | null,
    max: number,
  ): Promise<DeliveryRecord> {
    if ((await this.countActiveByDriver(driverId)) >= max) throw new DriverBusyError();
    const row = this.rows.find((r) => r.id === id);
    if (!row || row.status !== DeliveryStatus.RESCHEDULED) throw new DeliveryAlreadyExistsError();
    Object.assign(row, {
      driverId,
      status: DeliveryStatus.ASSIGNED,
      pickedUpAt: null,
      startedAt: null,
      estimatedArrivalAt: null,
      // Only a CUSTOMER reschedule restarts the SLA clock; a re-opened alert is judged afresh.
      ...(row.rescheduleInitiator === 'CUSTOMER' ? { slaStartedAt: new Date() } : {}),
      updatedAt: nextDate(),
    });
    this.slaAlerted.delete(id);
    row.history.push({
      status: DeliveryStatus.ASSIGNED,
      changedBy,
      note,
      createdAt: row.updatedAt,
    });
    return clone(row);
  }
  async undoAssignment(id: string, previousDriverId: string | null): Promise<void> {
    const row = this.rows.find((r) => r.id === id);
    if (!row || row.status !== DeliveryStatus.ASSIGNED) return;
    if (previousDriverId === null) {
      this.rows.splice(this.rows.indexOf(row), 1);
      return;
    }
    row.status = DeliveryStatus.RESCHEDULED;
    row.driverId = previousDriverId;
  }
  async recordContactAttempt(
    deliveryId: string,
    driverId: string,
    method: ContactMethod,
    note: string | null,
  ): Promise<ContactState> {
    this.attempts.push({ deliveryId, driverId, method, note, createdAt: nextDate() });
    return this.contactState(deliveryId);
  }
  async contactState(deliveryId: string): Promise<ContactState> {
    const mine = this.attempts
      .filter((a) => a.deliveryId === deliveryId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return { attempts: mine.length, firstAttemptAt: mine[0]?.createdAt ?? null };
  }
  async search(
    query: DeliveryQuery,
  ): Promise<{ items: DeliveryRecord[]; total: number; nextCursor: string | null }> {
    const all = this.rows
      .filter((r) => !query.driverId || r.driverId === query.driverId)
      .filter((r) => !query.orderId || r.orderId === query.orderId)
      .filter((r) => !query.customerId || r.customerId === query.customerId)
      .filter((r) => !query.depotIds || (r.depotId != null && query.depotIds.includes(r.depotId)))
      .filter((r) => !query.status || r.status === query.status)
      .sort((a, b) => b.assignedAt.getTime() - a.assignedAt.getTime());
    // Models the real repository: a cursor seeks past that row and ignores `page`.
    const start = query.cursor
      ? all.findIndex((r) => r.id === query.cursor) + 1
      : (query.page - 1) * query.limit;
    const items = all.slice(start, start + query.limit);
    return {
      items: items.map((r) => clone(r)),
      total: all.length,
      nextCursor: items.length === query.limit ? (items[items.length - 1]?.id ?? null) : null,
    };
  }
  /** Order ids a settlement already lists; tests set it (the fake has no settlement table). */
  settledOrderIds = new Set<string>();
  async courierDepositStatus(orderId: string) {
    return this.settledOrderIds.has(orderId) ? ('DEPOSITED' as const) : ('NONE' as const);
  }
  async undepositedCodInWindow(depotId: string, from: Date, to: Date) {
    const rows = this.rows.filter(
      (r) =>
        r.depotId === depotId &&
        r.status === DeliveryStatus.DELIVERED &&
        !!r.codAmount &&
        r.codAmount > 0 &&
        !!r.deliveredAt &&
        r.deliveredAt >= from &&
        r.deliveredAt < to &&
        !this.settledOrderIds.has(r.orderId),
    );
    return { deliveries: rows.length, amountIdr: rows.reduce((s, r) => s + (r.codAmount ?? 0), 0) };
  }
  async unsettledCod(depotId: string, since: Date): Promise<UnsettledCod[]> {
    const byDriver = new Map<string, UnsettledCod>();
    for (const r of this.rows) {
      if (
        r.depotId !== depotId ||
        r.status !== DeliveryStatus.DELIVERED ||
        !(r.codAmount && r.codAmount > 0) ||
        !r.deliveredAt ||
        r.deliveredAt.getTime() < since.getTime() ||
        this.settledOrderIds.has(r.orderId)
      ) {
        continue;
      }
      const cur = byDriver.get(r.driverId);
      byDriver.set(r.driverId, {
        driverId: r.driverId,
        deliveries: (cur?.deliveries ?? 0) + 1,
        amountIdr: (cur?.amountIdr ?? 0) + r.codAmount,
        oldestDeliveredAt:
          cur && cur.oldestDeliveredAt.getTime() < r.deliveredAt.getTime()
            ? cur.oldestDeliveredAt
            : r.deliveredAt,
      });
    }
    return [...byDriver.values()].sort(
      (a, b) => b.amountIdr - a.amountIdr || a.driverId.localeCompare(b.driverId),
    );
  }

  async unsettledUnfinished(
    depotId: string,
    since: Date,
    limit: number,
  ): Promise<UnfinishedDelivery[]> {
    return this.rows
      .filter(
        (r) =>
          r.depotId === depotId &&
          (r.status === DeliveryStatus.FAILED || r.status === DeliveryStatus.RESCHEDULED) &&
          r.updatedAt.getTime() >= since.getTime() &&
          !this.settledOrderIds.has(r.orderId),
      )
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .slice(0, limit)
      .map((r) => ({ driverId: r.driverId, orderId: r.orderId, at: r.updatedAt }));
  }

  async codHeldByCourier(since: Date, until: Date, limit: number): Promise<CodHeldRow[]> {
    const groups = new Map<string, CodHeldRow>();
    for (const r of this.rows) {
      if (
        r.status !== DeliveryStatus.DELIVERED ||
        !(r.codAmount && r.codAmount > 0) ||
        !r.deliveredAt ||
        r.deliveredAt.getTime() < since.getTime() ||
        r.deliveredAt.getTime() >= until.getTime() ||
        this.settledOrderIds.has(r.orderId)
      ) {
        continue;
      }
      const key = `${r.driverId}|${r.depotId}`;
      const cur = groups.get(key);
      groups.set(key, {
        driverId: r.driverId,
        depotId: r.depotId,
        deliveries: (cur?.deliveries ?? 0) + 1,
        amountIdr: (cur?.amountIdr ?? 0) + r.codAmount,
        oldestDeliveredAt:
          cur && cur.oldestDeliveredAt.getTime() < r.deliveredAt.getTime()
            ? cur.oldestDeliveredAt
            : r.deliveredAt,
      });
    }
    return [...groups.values()]
      .sort((a, b) => b.amountIdr - a.amountIdr || a.driverId.localeCompare(b.driverId))
      .slice(0, limit);
  }

  async failedInWindow(from: Date, to: Date, limit: number): Promise<FailedDeliveryRow[]> {
    return this.rows
      .filter(
        (r) =>
          (r.status === DeliveryStatus.FAILED || r.status === DeliveryStatus.RESCHEDULED) &&
          (r.failedAt ?? r.updatedAt).getTime() >= from.getTime() &&
          (r.failedAt ?? r.updatedAt).getTime() < to.getTime(),
      )
      .map((r) => ({
        orderNumber: r.orderNumber,
        driverId: r.driverId,
        depotId: r.depotId,
        status: r.status,
        at: r.failedAt ?? r.updatedAt,
        reason: r.failureReason ?? r.rescheduleNote ?? null,
      }))
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .slice(0, limit);
  }

  async codBearingInWindow(driverId: string, from: Date, to: Date): Promise<CodBearing[]> {
    // Mirrors the Prisma query: each ending is matched on the timestamp it actually writes.
    // RESCHEDULED has none of its own, so the status-history row is the anchor there too
    // (`rescheduledFor` is the future slot, not the moment the job was handed back).
    const inWindow = (at: Date | null | undefined): boolean =>
      at != null && at.getTime() >= from.getTime() && at.getTime() <= to.getTime();
    return this.rows
      .filter((r) => {
        if (r.driverId !== driverId) return false;
        if (r.status === DeliveryStatus.DELIVERED) return inWindow(r.deliveredAt);
        if (r.status === DeliveryStatus.FAILED) return inWindow(r.failedAt);
        if (r.status === DeliveryStatus.RESCHEDULED) {
          return (r.history ?? []).some(
            (h) => h.status === DeliveryStatus.RESCHEDULED && inWindow(h.createdAt),
          );
        }
        return false;
      })
      .map((r) => ({ orderId: r.orderId, codAmount: r.codAmount, status: r.status }));
  }
  async driverDeliveredInWindow(driverId: string, from: Date, to: Date): Promise<DeliveredRow[]> {
    return this.rows
      .filter(
        (r) =>
          r.driverId === driverId &&
          r.status === DeliveryStatus.DELIVERED &&
          r.deliveredAt !== null &&
          r.deliveredAt.getTime() >= from.getTime() &&
          r.deliveredAt.getTime() < to.getTime(),
      )
      .map((r) => ({
        orderId: r.orderId,
        assignedAt: r.assignedAt,
        deliveredAt: r.deliveredAt!,
        slaOnTime: r.slaOnTime,
        slaStartedAt: r.slaStartedAt,
      }));
  }
  async driverFailedCountInWindow(driverId: string, from: Date, to: Date): Promise<number> {
    return this.rows.filter(
      (r) =>
        r.driverId === driverId &&
        r.failedAt !== null &&
        r.failedAt.getTime() >= from.getTime() &&
        r.failedAt.getTime() < to.getTime(),
    ).length;
  }
  async depotDeliveredCountsInWindow(
    depotId: string,
    from: Date,
    to: Date,
  ): Promise<DepotDeliveredCount[]> {
    const byDriver = new Map<string, number>();
    for (const r of this.rows) {
      if (
        r.depotId === depotId &&
        r.status === DeliveryStatus.DELIVERED &&
        r.deliveredAt !== null &&
        r.deliveredAt.getTime() >= from.getTime() &&
        r.deliveredAt.getTime() < to.getTime()
      ) {
        byDriver.set(r.driverId, (byDriver.get(r.driverId) ?? 0) + 1);
      }
    }
    return [...byDriver].map(([driverId, count]) => ({ driverId, count }));
  }
  async depotCourierActivityInWindow(
    depotId: string,
    from: Date,
    to: Date,
  ): Promise<DepotCourierActivity[]> {
    const grouped = new Map<string, DepotCourierActivity>();
    for (const row of this.rows) {
      const deliveredInWindow =
        row.deliveredAt !== null &&
        row.deliveredAt.getTime() >= from.getTime() &&
        row.deliveredAt.getTime() < to.getTime();
      const failedInWindow =
        row.failedAt !== null &&
        row.failedAt.getTime() >= from.getTime() &&
        row.failedAt.getTime() < to.getTime();
      if (row.depotId !== depotId || (!deliveredInWindow && !failedInWindow)) continue;
      const activity = grouped.get(row.driverId) ?? {
        driverId: row.driverId,
        delivered: [],
        failed: 0,
      };
      if (deliveredInWindow) {
        activity.delivered.push({
          orderId: row.orderId,
          assignedAt: row.assignedAt,
          deliveredAt: row.deliveredAt!,
          slaOnTime: row.slaOnTime,
          slaStartedAt: row.slaStartedAt,
        });
      }
      if (failedInWindow) activity.failed += 1;
      grouped.set(row.driverId, activity);
    }
    return [...grouped.values()].map((row) => clone(row));
  }
  async updateLocation(
    id: string,
    lat: number,
    lng: number,
    estimatedArrivalAt?: Date,
  ): Promise<DeliveryRecord> {
    const row = this.rows.find((r) => r.id === id)!;
    Object.assign(row, {
      lastLat: lat,
      lastLng: lng,
      lastLocationAt: nextDate(),
      updatedAt: nextDate(),
      ...(estimatedArrivalAt ? { estimatedArrivalAt } : {}),
    });
    return clone(row);
  }
  async applyStatus(
    id: string,
    from: DeliveryStatus,
    status: DeliveryStatus,
    timestamps: DeliveryTimestamps,
    changedBy: string | null,
    note: string | null,
  ): Promise<DeliveryRecord> {
    // The compare-and-set the real repository does in its WHERE (H-5).
    const row = this.rows.find((r) => r.id === id && r.status === from);
    if (!row) throw new StaleDeliveryStatusError();
    Object.assign(row, timestamps, { status, updatedAt: nextDate() });
    row.history.push({ status, changedBy, note, createdAt: row.updatedAt });
    return clone(row);
  }
  async completeWithProof(
    id: string,
    from: DeliveryStatus,
    proof: Omit<ProofRecord, 'capturedAt'>,
    changedBy: string,
    capturedAt: Date,
    _event?: { event: string; eventId: string; payload: Record<string, unknown> },
    sla?: StoredSla,
  ): Promise<DeliveryRecord> {
    // One handover, one proof row, one courier earning — however many times Selesai is
    // tapped. Same guard the real repository carries (H-5).
    const row = this.rows.find((r) => r.id === id && r.status === from);
    if (!row) throw new StaleDeliveryStatusError();
    const now = nextDate();
    row.status = DeliveryStatus.DELIVERED;
    row.deliveredAt = capturedAt;
    if (sla) {
      row.slaStartedAt = sla.startedAt;
      row.slaThresholdMinutes = sla.thresholdMinutes;
      row.slaOnTime = sla.onTime;
    }
    row.updatedAt = now;
    row.proof = { ...proof, capturedAt };
    row.history.push({ status: DeliveryStatus.DELIVERED, changedBy, note: null, createdAt: now });
    return clone(row);
  }
  readonly proofIntegrity: Record<string, string> = {};
  async noteProofIntegrity(deliveryId: string, verdict: string): Promise<void> {
    this.proofIntegrity[deliveryId] = verdict;
  }
  async purgeProofsBefore(cutoff: Date): Promise<{ count: number; urls: string[] }> {
    let count = 0;
    const urls: string[] = [];
    for (const r of this.rows) {
      if (r.proof && r.proof.capturedAt.getTime() < cutoff.getTime()) {
        urls.push(r.proof.photoUrl);
        if (r.proof.signatureUrl) urls.push(r.proof.signatureUrl);
        r.proof = null;
        count += 1;
      }
    }
    return { count, urls };
  }
  async slaStats(
    range: ReportRange,
    thresholdMinutes: number,
    depotIds?: string[],
  ): Promise<SlaStats> {
    const inRange = (d: Date): boolean =>
      (!range.from || d.getTime() >= range.from.getTime()) &&
      (!range.to || d.getTime() < range.to.getTime());
    const scoped = depotIds !== undefined && depotIds.length > 0;
    const inScope = (r: DeliveryRecord): boolean =>
      r.depotId !== null && (!scoped || depotIds!.includes(r.depotId));
    const delivered = this.rows.filter(
      (r) => r.deliveredAt && inRange(r.deliveredAt) && inScope(r),
    );
    let onTime = 0;
    let sumMinutes = 0;
    const all: number[] = [];
    for (const r of delivered) {
      const minutes = (r.deliveredAt!.getTime() - slaClockStart(r).getTime()) / 60000;
      sumMinutes += minutes;
      all.push(minutes);
      if (r.slaOnTime ?? minutes <= thresholdMinutes) onTime += 1;
    }
    return {
      totalDelivered: delivered.length,
      onTime,
      breached: delivered.length - onTime,
      sumMinutes,
      medianMinutes: median(all),
      storedVerdicts: delivered.filter((r) => r.slaOnTime !== null).length,
      failedCount: this.rows.filter((r) => r.failedAt && inRange(r.failedAt) && inScope(r)).length,
    };
  }
  async slaStatsByDepot(range: ReportRange, thresholdMinutes: number): Promise<DepotSlaStats[]> {
    const inRange = (d: Date): boolean =>
      (!range.from || d.getTime() >= range.from.getTime()) &&
      (!range.to || d.getTime() < range.to.getTime());
    const byDepot = new Map<string, DepotSlaStats>();
    const depotMinutes = new Map<string, number[]>();
    for (const r of this.rows) {
      if (!r.depotId || !r.deliveredAt || !inRange(r.deliveredAt)) continue;
      const cur = byDepot.get(r.depotId) ?? {
        depotId: r.depotId,
        totalDelivered: 0,
        onTime: 0,
        breached: 0,
        sumMinutes: 0,
        medianMinutes: null,
        storedVerdicts: 0,
      };
      const minutes = (r.deliveredAt.getTime() - slaClockStart(r).getTime()) / 60000;
      const bucket = (depotMinutes.get(r.depotId) ?? []).concat(minutes);
      depotMinutes.set(r.depotId, bucket);
      cur.medianMinutes = median(bucket);
      cur.totalDelivered += 1;
      if (r.slaOnTime !== null) cur.storedVerdicts += 1;
      cur.sumMinutes += minutes;
      if (r.slaOnTime ?? minutes <= thresholdMinutes) cur.onTime += 1;
      cur.breached = cur.totalDelivered - cur.onTime;
      byDepot.set(r.depotId, cur);
    }
    return [...byDepot.values()];
  }

  async findUnalertedInFlight(assignedBefore: Date, limit: number): Promise<SlaCandidate[]> {
    return this.rows
      .filter(
        (r) =>
          IN_FLIGHT.includes(r.status) &&
          !this.slaAlerted.has(r.id) &&
          slaClockStart(r).getTime() < assignedBefore.getTime(),
      )
      .sort((a, b) => slaClockStart(a).getTime() - slaClockStart(b).getTime())
      .slice(0, limit)
      .map((r) => ({
        id: r.id,
        orderId: r.orderId,
        orderNumber: r.orderNumber,
        depotId: r.depotId,
        clockStartedAt: slaClockStart(r),
      }));
  }

  async markSlaAlerted(id: string, at: Date): Promise<void> {
    this.slaAlerted.set(id, at);
  }
}

/** Linear-interpolated median, the same answer Postgres percentile_cont(0.5) gives. */
function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = (s.length - 1) / 2;
  return (s[Math.floor(mid)]! + s[Math.ceil(mid)]!) / 2;
}

export class FakeOrderCoordination implements OrderCoordinationPort {
  throwOnAdvance = false;
  /** Fail only this one status, leaving the earlier steps of a flow working. */
  throwOnStatus: OrderFulfilmentStatus | null = null;
  calls: { orderId: string; status: OrderFulfilmentStatus; meta?: OrderAdvanceMeta }[] = [];

  /**
   * Throw exactly this on the next call, then clear.
   *
   * `throwOnAdvance` cannot express the distinction that matters now: a REFUSED transition
   * carries `refused: true` and becomes a 409, a dropped connection does not and stays a
   * 422. A double that can only fail one way cannot test two answers.
   */
  failNext: Error | null = null;

  async advanceStatus(
    orderId: string,
    status: OrderFulfilmentStatus,
    _authorization?: string,
    meta?: OrderAdvanceMeta,
  ): Promise<void> {
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = null;
      throw error;
    }
    if (this.throwOnAdvance || this.throwOnStatus === status) {
      throw new Error('order-service down');
    }
    this.calls.push({ orderId, status, ...(meta ? { meta } : {}) });
  }
}

const OPEN: ShiftStatus[] = [ShiftStatus.ONLINE, ShiftStatus.BREAK, ShiftStatus.OFFLINE];

export class InMemoryShiftRepository implements ShiftRepository {
  rows: ShiftRecord[] = [];

  async open(data: OpenShiftData): Promise<ShiftRecord> {
    const rec: ShiftRecord = {
      ...data,
      id: randomUUID(),
      status: ShiftStatus.ONLINE,
      checkOutAt: null,
      checkOutLat: null,
      checkOutLng: null,
      breakSecondsUsed: 0,
      breakStartedAt: null,
    };
    this.rows.push(rec);
    return clone(rec);
  }
  async findById(id: string): Promise<ShiftRecord | null> {
    const row = this.rows.find((r) => r.id === id);
    return row ? clone(row) : null;
  }
  async findOpenByDriver(driverId: string): Promise<ShiftRecord | null> {
    const row = this.rows.find((r) => r.driverId === driverId && OPEN.includes(r.status));
    return row ? clone(row) : null;
  }
  async patchStatus(id: string, patch: ShiftStatusPatch): Promise<ShiftRecord> {
    const row = this.rows.find((r) => r.id === id)!;
    Object.assign(row, patch);
    return clone(row);
  }
  async listOpen(checkedInBefore: Date): Promise<ShiftRecord[]> {
    return this.rows
      .filter((r) => OPEN.includes(r.status) && r.checkInAt.getTime() <= checkedInBefore.getTime())
      .map((r) => clone(r));
  }
  async closeIfOpen(id: string, patch: ShiftStatusPatch): Promise<boolean> {
    const row = this.rows.find((r) => r.id === id);
    if (!row || !OPEN.includes(row.status)) return false;
    Object.assign(row, patch);
    return true;
  }
  async listByDriver(driverId: string, limit: number): Promise<ShiftRecord[]> {
    return this.rows
      .filter((r) => r.driverId === driverId)
      .sort((a, b) => b.checkInAt.getTime() - a.checkInAt.getTime())
      .slice(0, limit)
      .map((r) => clone(r));
  }
  async search(query: ShiftQuery): Promise<ShiftRecord[]> {
    return this.rows
      .filter((r) => !query.depotId || r.depotId === query.depotId)
      .filter((r) => !query.from || r.checkInAt.getTime() >= query.from.getTime())
      .filter((r) => !query.to || r.checkInAt.getTime() <= query.to.getTime())
      .map((r) => clone(r));
  }
}

export class InMemoryIncidentRepository implements IncidentRepository {
  rows: IncidentRecord[] = [];

  async create(data: CreateIncidentData): Promise<IncidentRecord> {
    const rec: IncidentRecord = { ...data, id: randomUUID(), createdAt: nextDate() };
    this.rows.push(rec);
    return clone(rec);
  }
  async listForDepot(
    depotIds: readonly string[] | undefined,
    limit: number,
  ): Promise<IncidentRecord[]> {
    return this.rows
      .filter((r) => !depotIds || (r.depotId !== null && depotIds.includes(r.depotId)))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map((r) => clone(r));
  }
  async listByDriver(driverId: string, limit: number): Promise<IncidentRecord[]> {
    return this.rows
      .filter((r) => r.driverId === driverId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map((r) => clone(r));
  }
}

export class FakeOpsNotifier implements OpsNotifierPort {
  alerts: OpsIncidentAlert[] = [];
  slaAlerts: OpsSlaBreachAlert[] = [];
  throwOnAlert = false;
  /** J8: crm reachable but refusing — the alert did not land, and the port says so. */
  slaAlertFails = false;

  async incidentReported(alert: OpsIncidentAlert): Promise<void> {
    if (this.throwOnAlert) {
      throw new Error('crm down');
    }
    this.alerts.push(alert);
  }

  async slaBreached(alert: OpsSlaBreachAlert): Promise<boolean> {
    if (this.slaAlertFails) return false;
    this.slaAlerts.push(alert);
    return true;
  }

  settlements: OpsSettlementAlert[] = [];
  async settlementSubmitted(alert: OpsSettlementAlert): Promise<void> {
    if (this.throwOnAlert) throw new Error('crm down');
    this.settlements.push(alert);
  }
}

/** Depot fixed at the Bandung coordinates the designs use. */
export class FakeDepotLocation implements DepotLocationPort {
  depot: DepotLocation | null = {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Depot Kemang',
    lat: -6.9147,
    lng: 107.6098,
  };
  throwOnFind = false;

  async find(): Promise<DepotLocation | null> {
    if (this.throwOnFind) {
      throw new Error('depot-service down');
    }
    return this.depot;
  }
}

export function buildTestConfig(
  overrides: Record<string, string> = {},
  settings: SettingRow[] = [],
): DeliveryConfigService {
  const env: Record<string, string> = {
    NODE_ENV: 'test',
    DELIVERY_SERVICE_PORT: '3006',
    DELIVERY_DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=public',
    JWT_ACCESS_SECRET: 'test-access-secret-that-is-long-enough-01',
    ORDER_SERVICE_URL: 'http://localhost:3004',
    DEPOT_SERVICE_URL: 'http://localhost:3007',
    PAYMENT_SERVICE_URL: 'http://localhost:3005',
    MAX_ACTIVE_DELIVERIES_PER_DRIVER: '1',
    SHIFT_CHECKIN_RADIUS_M: '200',
    // DLV-4: proof proximity. Enforcement ships off, same as production.
    PROOF_RADIUS_M: '500',
    PROOF_RADIUS_ENFORCED: '0',
    SHIFT_LENGTH_HOURS: '8',
    SHIFT_BREAK_QUOTA_MINUTES: '60',
    NO_SHOW_MIN_CONTACT_ATTEMPTS: '2',
    NO_SHOW_MIN_WAIT_SECONDS: '300',
    DELIVERY_SLA_MINUTES: '120',
    COURIER_WEEKLY_TARGET: '45',
    POD_RETENTION_DAYS: '365',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
    RATE_LIMIT_TTL_SECONDS: '60',
    RATE_LIMIT_MAX: '100',
    ...overrides,
  };
  const fake = {
    get: <T>(k: string, d?: T): T => (env[k] as unknown as T) ?? (d as T),
    getOrThrow: (k: string): string => {
      if (env[k] === undefined) throw new Error(`missing ${k}`);
      return env[k];
    },
  };
  /*
   * ponytail: empty-row cache by default — every business getter falls through to the env
   * value above, matching today's (pre-settings-cache) behaviour exactly.
   *
   * `settings` is for the tunables that have NO env var at all, the self-claim pair among
   * them: their default lives in the code, so the only way for a test to say "this depot
   * turned it on" is to hand the cache the row a depot would have written.
   */
  const cache = new SettingsCache({ loadAll: async () => settings });
  if (settings.length) {
    /*
     * Seeded by hand, and the cast is the honest way to do it: `refresh()` is async, every
     * config getter is synchronous, and `buildTestConfig` is called synchronously in forty
     * places — so `void cache.refresh()` leaves the first read racing a microtask and the
     * row arrives after the assertion. Same source, same rows, so a later `ensureFresh()`
     * loads exactly this.
     */
    (cache as unknown as { rows: SettingRow[] }).rows = settings;
  }
  return new DeliveryConfigService(fake as unknown as ConfigService, cache);
}

export class InMemorySettlementRepository implements SettlementRepository {
  rows: SettlementRecord[] = [];

  async create(data: CreateSettlementData): Promise<SettlementRecord> {
    const now = nextDate();
    const rec: SettlementRecord = {
      ...data,
      id: randomUUID(),
      status: SettlementStatus.SUBMITTED,
      chargedToDriver: false,
      note: null,
      chargeRequestedBy: null,
      chargeRequestedAt: null,
      verifiedBy: null,
      verifiedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.push(rec);
    return clone(rec);
  }
  async findById(id: string): Promise<SettlementRecord | null> {
    const row = this.rows.find((r) => r.id === id);
    return row ? clone(row) : null;
  }
  async findByShift(shiftId: string): Promise<SettlementRecord | null> {
    const row = this.rows.find((r) => r.shiftId === shiftId);
    return row ? clone(row) : null;
  }
  async listByDriver(driverId: string, limit: number): Promise<SettlementRecord[]> {
    return this.rows
      .filter((r) => r.driverId === driverId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map((r) => clone(r));
  }
  async search(query: SettlementQuery): Promise<SettlementRecord[]> {
    return this.rows
      .filter((r) => r.depotId === query.depotId)
      .filter((r) => !query.status || r.status === query.status)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((r) => clone(r));
  }
  async varianceInWindow(depotId: string, from: Date, to: Date) {
    const rows = this.rows.filter(
      (r) =>
        r.depotId === depotId &&
        r.status === 'VERIFIED' &&
        r.verifiedAt != null &&
        r.verifiedAt >= from &&
        r.verifiedAt < to,
    );
    const v = (r: (typeof rows)[number]) => r.depositedAmount - r.expectedAmount;
    return {
      shortfallIdr: rows.filter((r) => v(r) < 0).reduce((s, r) => s - v(r), 0),
      surplusIdr: rows.filter((r) => v(r) > 0).reduce((s, r) => s + v(r), 0),
    };
  }
  /** COD the cashier accepted in the window — what a depot's daily close counts. */
  async depositedInWindow(depotId: string, from: Date, to: Date) {
    const rows = this.rows.filter(
      (r) =>
        r.depotId === depotId &&
        r.status === 'VERIFIED' &&
        r.verifiedAt != null &&
        r.verifiedAt.getTime() >= from.getTime() &&
        r.verifiedAt.getTime() < to.getTime(),
    );
    return {
      depositedIdr: rows.reduce((s, r) => s + r.depositedAmount, 0),
      expectedIdr: rows.reduce((s, r) => s + r.expectedAmount, 0),
      settlements: rows.length,
    };
  }
  /** The same accepted deposits, one row per courier. */
  async depositedByCourier(depotId: string, from: Date, to: Date): Promise<CourierDeposit[]> {
    const by = new Map<string, CourierDeposit>();
    for (const r of this.rows) {
      if (
        r.depotId !== depotId ||
        r.status !== 'VERIFIED' ||
        r.verifiedAt == null ||
        r.verifiedAt.getTime() < from.getTime() ||
        r.verifiedAt.getTime() >= to.getTime()
      ) {
        continue;
      }
      const cur = by.get(r.driverId) ?? {
        driverId: r.driverId,
        expectedIdr: 0,
        depositedIdr: 0,
        shortfallIdr: 0,
        settlements: 0,
      };
      cur.expectedIdr += r.expectedAmount;
      cur.depositedIdr += r.depositedAmount;
      cur.shortfallIdr += Math.max(0, r.expectedAmount - r.depositedAmount);
      cur.settlements += 1;
      by.set(r.driverId, cur);
    }
    return [...by.values()];
  }

  async chargedShortfallByDriver(
    depotId: string,
    from: Date,
    to: Date,
  ): Promise<CourierShortfall[]> {
    const byDriver = new Map<string, number>();
    for (const r of this.rows) {
      if (
        r.depotId === depotId &&
        r.chargedToDriver &&
        r.createdAt.getTime() >= from.getTime() &&
        r.createdAt.getTime() < to.getTime()
      ) {
        byDriver.set(r.driverId, (byDriver.get(r.driverId) ?? 0) + Math.abs(r.variance));
      }
    }
    return [...byDriver].map(([driverId, shortfallIdr]) => ({ driverId, shortfallIdr }));
  }
  async verifiedByOperatorInWindow(
    depotId: string,
    from: Date,
    to: Date,
  ): Promise<OperatorSettlementStats[]> {
    const grouped = new Map<string, OperatorSettlementStats>();
    for (const row of this.rows) {
      if (
        row.depotId !== depotId ||
        row.status !== SettlementStatus.VERIFIED ||
        !row.verifiedBy ||
        !row.verifiedAt ||
        row.verifiedAt.getTime() < from.getTime() ||
        row.verifiedAt.getTime() >= to.getTime()
      ) {
        continue;
      }
      const stats = grouped.get(row.verifiedBy) ?? {
        operatorId: row.verifiedBy,
        verifiedSettlements: 0,
        varianceIdr: 0,
      };
      stats.verifiedSettlements += 1;
      stats.varianceIdr += Math.abs(row.variance);
      grouped.set(row.verifiedBy, stats);
    }
    return [...grouped.values()].map((row) => clone(row));
  }
  private approver = new Map<string, string>();
  async claimChargeApproval(id: string, by: string): Promise<boolean> {
    const row = this.rows.find((r) => r.id === id);
    if (!row || !canResolve(row.status) || !row.chargeRequestedBy || this.approver.has(id)) {
      return false;
    }
    this.approver.set(id, by);
    return true;
  }
  async releaseChargeApproval(id: string, by: string): Promise<void> {
    if (this.approver.get(id) === by) this.approver.delete(id);
  }
  async resolve(id: string, patch: ResolveSettlementPatch): Promise<SettlementRecord> {
    const row = this.rows.find((r) => r.id === id)!;
    if (!canResolve(row.status)) throw new SettlementNotSubmittedError();
    Object.assign(row, patch, { updatedAt: nextDate() });
    return clone(row);
  }
  async requestCharge(id: string, by: string, note: string | null): Promise<SettlementRecord> {
    const row = this.rows.find((r) => r.id === id)!;
    if (!canResolve(row.status) || row.chargeRequestedBy) throw new SettlementChargePendingError();
    Object.assign(row, {
      chargeRequestedBy: by,
      chargeRequestedAt: nextDate(),
      ...(note ? { note } : {}),
      updatedAt: nextDate(),
    });
    return clone(row);
  }
  async clearChargeRequest(id: string, note: string | null): Promise<SettlementRecord> {
    const row = this.rows.find((r) => r.id === id)!;
    if (!canResolve(row.status) || !row.chargeRequestedBy || this.approver.has(id)) {
      throw new SettlementNoChargePendingError();
    }
    Object.assign(row, {
      chargeRequestedBy: null,
      chargeRequestedAt: null,
      note,
      updatedAt: nextDate(),
    });
    return clone(row);
  }
}

export class FakeCourierPayout implements CourierPayoutPort {
  events: DeliveryCompletedEvent[] = [];
  variances: CashVarianceChargedEvent[] = [];
  /** What payout says it paid, keyed by depot. Null = payout-service could not be read. */
  earnings = new Map<string, CourierPaidEarnings[] | null>();
  async paidEarnings(depotId: string): Promise<CourierPaidEarnings[] | null> {
    return this.earnings.has(depotId) ? this.earnings.get(depotId)! : [];
  }
  async deliveryCompleted(event: DeliveryCompletedEvent): Promise<void> {
    this.events.push(event);
  }
  /** CA-2-32: flip to false to stand in for a payout-service that never took the debit. */
  variancePostAccepted = true;
  async cashVarianceCharged(event: CashVarianceChargedEvent): Promise<boolean> {
    if (!this.variancePostAccepted) return false;
    this.variances.push(event);
    return true;
  }
}

export class FakeRating implements RatingPort {
  /** rating keyed by orderId; unknown orders contribute nothing. */
  ratings = new Map<string, number>();
  calls: string[][] = [];

  async avgRating(orderIds: string[]): Promise<RatingSummary> {
    this.calls.push(orderIds);
    const found = orderIds.map((id) => this.ratings.get(id)).filter((r): r is number => r != null);
    if (found.length === 0) return { average: null, count: 0 };
    return { average: found.reduce((s, r) => s + r, 0) / found.length, count: found.length };
  }
}

export class InMemorySettingsRepository implements SettingsRepository {
  rows: (SettingRow & { updatedBy: string })[] = [];

  async loadAll(): Promise<SettingRow[]> {
    return this.rows.map(({ scope, depotId, key, value }) => ({ scope, depotId, key, value }));
  }
  async upsert(row: SettingRow & { updatedBy: string }): Promise<void> {
    const i = this.rows.findIndex(
      (r) => r.scope === row.scope && r.depotId === row.depotId && r.key === row.key,
    );
    if (i >= 0) this.rows[i] = row;
    else this.rows.push(row);
  }
  async remove(scope: 'GLOBAL' | 'DEPOT', depotId: string | null, key: string): Promise<void> {
    const i = this.rows.findIndex(
      (r) => r.scope === scope && r.depotId === depotId && r.key === key,
    );
    if (i >= 0) this.rows.splice(i, 1);
  }
}

export class FakeCashCollection implements CashCollectionPort {
  throwOnRead = false;
  result: CashCollected = { total: 0, count: 0, byOrder: [] };
  calls: { orderIds: string[]; authorization: string }[] = [];

  async sumCollected(orderIds: string[], authorization: string): Promise<CashCollected> {
    this.calls.push({ orderIds, authorization });
    if (this.throwOnRead) {
      throw new Error('payment-service down');
    }
    return this.result;
  }
}

/** payment-service stand-in for the server-side COD decision. */
/**
 * The order a courier is reaching for, as order-service would answer it.
 *
 * `statusChangedAt` defaults to an hour ago, because the wait is what the self-claim is
 * ABOUT: a fake that answers "just now" would make every claim too-soon, and one that
 * answers "long ago" would never exercise the refusal. Tests set it when they mean to.
 */
export class FakeOrderLookup implements OrderLookupPort {
  orders = new Map<string, ClaimableOrder>();
  /** Set to have the lookup behave like order-service refusing another depot's order. */
  forbid = false;
  calls: string[] = [];

  seed(order: Partial<ClaimableOrder> & { id: string }): ClaimableOrder {
    const full: ClaimableOrder = {
      orderNumber: `HM-${order.id}`,
      depotId: 'depot-1',
      status: 'PREPARING',
      statusChangedAt: new Date(Date.now() - 60 * 60_000),
      recipientName: 'Budi',
      phone: '+62800',
      addressLine: 'Jl. Air 1',
      city: 'Bandung',
      latitude: null,
      longitude: null,
      notes: null,
      deliveryWindow: null,
      customerId: 'cust-1',
      items: [{ productName: 'Galon 19L', quantity: 2 }],
      ...order,
    };
    this.orders.set(full.id, full);
    return full;
  }

  async findForClaim(orderId: string): Promise<ClaimableOrder | null> {
    this.calls.push(orderId);
    if (this.forbid) throw new ForbiddenException('Pesanan ini bukan milik depot Anda.');
    return this.orders.get(orderId) ?? null;
  }
}

export class FakeOrderPayment implements OrderPaymentPort {
  /** orderId → the payment payment-service would return. Absent = no payment row. */
  payments = new Map<string, OrderPaymentSnapshot>();
  throwOnRead = false;
  calls: string[] = [];

  /** Reversals recorded by `reverseCash`, in order — what the settlement stops asking for. */
  reversals: { orderId: string; reason: string; changedBy: string }[] = [];
  throwOnReverse = false;

  async forOrder(orderId: string): Promise<OrderPaymentSnapshot | null> {
    this.calls.push(orderId);
    if (this.throwOnRead) {
      throw new Error('payment-service down');
    }
    return this.payments.get(orderId) ?? null;
  }

  async reverseCash(orderId: string, reason: string, changedBy: string): Promise<void> {
    if (this.throwOnReverse) {
      throw new Error('payment-service down');
    }
    this.reversals.push({ orderId, reason, changedBy });
    // The real service moves the row to REFUNDED, which is what drops it out of
    // `cash-collected`. Mirrored here so a test can assert the settlement follows.
    const existing = this.payments.get(orderId);
    if (existing) this.payments.set(orderId, { ...existing, status: 'REFUNDED' });
  }
}
