import { Injectable } from '@nestjs/common';
import { depotWhere, nextCursor, pageArgs, readAllPages } from '@hydromart/platform';

import { Prisma } from '../../../prisma/generated/client';
import { DeliveryStatus } from '../../domain/delivery-status';
import { ContactMethod, ContactState } from '../../domain/no-show';
import {
  CreateDeliveryData,
  CodBearing,
  UnsettledCod,
  UnfinishedDelivery,
  CodHeldRow,
  FailedDeliveryRow,
  DeliveredRow,
  DeliveryItem,
  DeliveryPingState,
  CourierDepositStatus,
  DeliveryQuery,
  DeliveryRecord,
  DeliveryRepository,
  DeliveryTimestamps,
  DepotCourierActivity,
  DepotDeliveredCount,
  DepotSlaStats,
  StoredSla,
  ProofRecord,
  ReportRange,
  SlaCandidate,
  SlaStats,
} from '../../application/ports/delivery.repository';
import {
  DeliveryAlreadyExistsError,
  DriverBusyError,
  ReportRangeTooLargeError,
  StaleDeliveryStatusError,
} from '../../domain/errors';

/**
 * DB-2 bounds for the depot team report. The page is the middleware's own cap, so a normal
 * month is one query; the ceiling is a year of a busy depot, past which the report refuses
 * rather than answering with a slice of itself.
 */
const COURIER_ACTIVITY_PAGE = 500;
const MAX_COURIER_ACTIVITY_ROWS = 20_000;
import { PrismaService } from './prisma.service';

/**
 * Turns the status guard's "no row matched" into the courier's answer (H-5).
 *
 * On these writes P2025 only ever means `status: from` did not match — the delivery moved
 * under the caller. Left raw it would be a 500 on an ordinary double tap.
 */
function rejectStaleStatus(error: unknown): never {
  if ((error as { code?: string })?.code === 'P2025') {
    throw new StaleDeliveryStatusError();
  }
  throw error;
}

interface ProofRow {
  photoUrl: string;
  signatureUrl: string | null;
  sealIntact: boolean | null;
  distanceMeters: number | null;
  recipientName: string;
  latitude: number;
  longitude: number;
  note: string | null;
  capturedAt: Date;
}

interface HistoryRow {
  status: string;
  changedBy: string | null;
  note: string | null;
  createdAt: Date;
}

interface DeliveryRow {
  id: string;
  orderId: string;
  orderNumber: string;
  driverId: string;
  depotId: string | null;
  status: string;
  destinationAddress: string;
  destinationLat: number | null;
  destinationLng: number | null;
  recipientPhone: string | null;
  customerId: string | null;
  items: Prisma.JsonValue | null;
  codAmount: number | null;
  notes: string | null;
  deliveryWindow: string | null;
  lastLat: number | null;
  lastLng: number | null;
  lastLocationAt: Date | null;
  estimatedArrivalAt: Date | null;
  assignedAt: Date;
  slaStartedAt: Date | null;
  slaThresholdMinutes: number | null;
  slaOnTime: boolean | null;
  rescheduleInitiator: string | null;
  pickedUpAt: Date | null;
  startedAt: Date | null;
  deliveredAt: Date | null;
  failedAt: Date | null;
  failureReason: string | null;
  failureReasonCode: string | null;
  rescheduledFor: Date | null;
  rescheduleSlot: string | null;
  rescheduleNote: string | null;
  proof: ProofRow | null;
  history: HistoryRow[];
  createdAt: Date;
  updatedAt: Date;
}

// Active = occupies the driver (see domain isActive); mirrored here for the query.
const ACTIVE_STATUSES: DeliveryStatus[] = [
  DeliveryStatus.ASSIGNED,
  DeliveryStatus.PICKED_UP,
  DeliveryStatus.ON_DELIVERY,
];

const INCLUDE = {
  proof: true,
  history: { orderBy: { createdAt: 'asc' as const } },
};

/**
 * One person's OWN rows, for an export: their account's, and rows made on their number
 * before the account existed. Not every row with the number: a recycled number would hand
 * over the previous owner's deliveries, address and pin included.
 */
const personMatch = (customerId: string, phone: string | null) =>
  phone ? { OR: [{ customerId }, { customerId: null, recipientPhone: phone }] } : { customerId };
/** ponytail: one person's deliveries; the cap only bounds a pathological account. */
const EXPORT_CAP = 1000;

@Injectable()
export class DeliveryPrismaRepository implements DeliveryRepository {
  constructor(private readonly prisma: PrismaService) {}

  private toRecord(row: DeliveryRow): DeliveryRecord {
    return {
      id: row.id,
      orderId: row.orderId,
      orderNumber: row.orderNumber,
      driverId: row.driverId,
      depotId: row.depotId,
      status: row.status as DeliveryStatus,
      destinationAddress: row.destinationAddress,
      destinationLat: row.destinationLat,
      destinationLng: row.destinationLng,
      recipientPhone: row.recipientPhone,
      customerId: row.customerId,
      items: (row.items as DeliveryItem[] | null) ?? null,
      codAmount: row.codAmount,
      notes: row.notes,
      deliveryWindow: row.deliveryWindow,
      lastLat: row.lastLat,
      lastLng: row.lastLng,
      lastLocationAt: row.lastLocationAt,
      estimatedArrivalAt: row.estimatedArrivalAt,
      assignedAt: row.assignedAt,
      slaStartedAt: row.slaStartedAt,
      slaThresholdMinutes: row.slaThresholdMinutes,
      slaOnTime: row.slaOnTime,
      rescheduleInitiator: row.rescheduleInitiator,
      pickedUpAt: row.pickedUpAt,
      startedAt: row.startedAt,
      deliveredAt: row.deliveredAt,
      failedAt: row.failedAt,
      failureReason: row.failureReason,
      failureReasonCode: row.failureReasonCode,
      rescheduledFor: row.rescheduledFor,
      rescheduleSlot: row.rescheduleSlot,
      rescheduleNote: row.rescheduleNote,
      proof: row.proof
        ? {
            photoUrl: row.proof.photoUrl,
            signatureUrl: row.proof.signatureUrl,
            sealIntact: row.proof.sealIntact,
            distanceMeters: row.proof.distanceMeters,
            recipientName: row.proof.recipientName,
            latitude: row.proof.latitude,
            longitude: row.proof.longitude,
            note: row.proof.note,
            capturedAt: row.proof.capturedAt,
          }
        : null,
      history: row.history.map((h) => ({
        status: h.status as DeliveryStatus,
        changedBy: h.changedBy,
        note: h.note,
        createdAt: h.createdAt,
      })),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /**
   * Capacity check and write in ONE transaction, serialised per courier by an advisory lock.
   * The service's own count-then-create let two dispatchers each see "room for one more" and
   * both assign. Prefixed so the key cannot collide with another feature's advisory lock.
   */
  private async underCap<T>(
    driverId: string,
    max: number,
    write: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`drv:${driverId}`}, 0))`;
      const active = await tx.delivery.count({
        where: { driverId, status: { in: ACTIVE_STATUSES } },
      });
      if (active >= max) throw new DriverBusyError();
      return write(tx);
    });
  }

  async createIfUnderCap(data: CreateDeliveryData, max: number): Promise<DeliveryRecord> {
    return this.underCap(data.driverId, max, (tx) => this.insert(tx, data));
  }

  async reassignIfUnderCap(
    id: string,
    driverId: string,
    changedBy: string,
    note: string | null,
    max: number,
  ): Promise<DeliveryRecord> {
    return this.underCap(driverId, max, async (tx) => {
      // Only a RESCHEDULED row may be re-opened; two dispatchers re-opening the same one is a
      // conflict, not two assignments.
      // HD-6 #20: only a CUSTOMER reschedule restarts the SLA clock. A COURIER-side one, or a depot taking the
      // delivery off a courier (to swap them) keeps the start it had.
      const prev = await tx.delivery.findUnique({
        where: { id },
        select: { rescheduleInitiator: true },
      });
      const { count } = await tx.delivery.updateMany({
        where: { id, status: DeliveryStatus.RESCHEDULED },
        data: {
          driverId,
          status: DeliveryStatus.ASSIGNED,
          pickedUpAt: null,
          startedAt: null,
          estimatedArrivalAt: null,
          ...(prev?.rescheduleInitiator === 'CUSTOMER' ? { slaStartedAt: new Date() } : {}),
          // Judged afresh on the clock now running: an alert for the old attempt is spent.
          slaAlertedAt: null,
        },
      });
      if (count === 0) throw new DeliveryAlreadyExistsError();
      await tx.deliveryStatusHistory.create({
        data: { deliveryId: id, status: DeliveryStatus.ASSIGNED, changedBy, note },
      });
      const row = await tx.delivery.findUniqueOrThrow({ where: { id }, include: INCLUDE });
      return this.toRecord(row);
    });
  }

  async undoAssignment(id: string, previousDriverId: string | null): Promise<void> {
    if (previousDriverId === null) {
      await this.prisma.delivery.deleteMany({ where: { id, status: DeliveryStatus.ASSIGNED } });
      return;
    }
    await this.prisma.delivery.updateMany({
      where: { id, status: DeliveryStatus.ASSIGNED },
      data: { status: DeliveryStatus.RESCHEDULED, driverId: previousDriverId },
    });
  }

  async create(data: CreateDeliveryData): Promise<DeliveryRecord> {
    return this.insert(this.prisma, data);
  }

  private async insert(
    client: Pick<Prisma.TransactionClient, 'delivery'>,
    data: CreateDeliveryData,
  ): Promise<DeliveryRecord> {
    const { items, ...rest } = data;
    let row;
    try {
      row = await client.delivery.create({
        data: {
          ...rest,
          // Prisma Json column: a JS null must be Prisma.JsonNull, not raw null.
          items: items ? (items as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
          status: DeliveryStatus.ASSIGNED,
          history: { create: { status: DeliveryStatus.ASSIGNED } },
        },
        include: INCLUDE,
      });
    } catch (error) {
      /*
       * `orderId` is unique and always has been, and nothing caught the violation — so two
       * dispatchers assigning the same order at the same moment produced a raw Prisma
       * P2002 and a 500 for the loser. The service's own read-then-write check cannot close
       * that window; the index already does. This just names what the index said.
       *
       * Not new behaviour for the self-claim: it is a 500 that exists in production today.
       */
      if ((error as { code?: string }).code === 'P2002') {
        throw new DeliveryAlreadyExistsError();
      }
      throw error;
    }
    return this.toRecord(row);
  }

  async findById(id: string): Promise<DeliveryRecord | null> {
    const row = await this.prisma.delivery.findUnique({ where: { id }, include: INCLUDE });
    return row ? this.toRecord(row) : null;
  }

  async findByOrder(orderId: string): Promise<DeliveryRecord | null> {
    const row = await this.prisma.delivery.findUnique({ where: { orderId }, include: INCLUDE });
    return row ? this.toRecord(row) : null;
  }

  async countActiveByDriver(driverId: string): Promise<number> {
    return this.prisma.delivery.count({
      where: { driverId, status: { in: ACTIVE_STATUSES } },
    });
  }

  async countActiveByDrivers(driverIds: readonly string[]): Promise<Map<string, number>> {
    if (driverIds.length === 0) return new Map();
    const rows = await this.prisma.delivery.groupBy({
      by: ['driverId'],
      where: { driverId: { in: [...driverIds] }, status: { in: ACTIVE_STATUSES } },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.driverId, r._count._all]));
  }

  async recordContactAttempt(
    deliveryId: string,
    driverId: string,
    method: ContactMethod,
    note: string | null,
  ): Promise<ContactState> {
    await this.prisma.contactAttempt.create({ data: { deliveryId, driverId, method, note } });
    return this.contactState(deliveryId);
  }

  async contactState(deliveryId: string): Promise<ContactState> {
    const [attempts, first] = await Promise.all([
      this.prisma.contactAttempt.count({ where: { deliveryId } }),
      this.prisma.contactAttempt.findFirst({
        where: { deliveryId },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
    ]);
    return { attempts, firstAttemptAt: first?.createdAt ?? null };
  }

  async search(
    query: DeliveryQuery,
  ): Promise<{ items: DeliveryRecord[]; total: number; nextCursor: string | null }> {
    const where = {
      ...(query.driverId ? { driverId: query.driverId } : {}),
      ...(query.orderId ? { orderId: query.orderId } : {}),
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(query.depotIds ? { depotId: depotWhere(query.depotIds) } : {}),
      // `statuses` first: it is the narrower question, and a caller sending both means
      // the set, not the single value it had to send before the set existed.
      ...(query.statuses?.length
        ? { status: { in: [...query.statuses] } }
        : query.status
          ? { status: query.status }
          : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.delivery.findMany({
        where,
        include: INCLUDE,
        // `id` last so the cursor is unambiguous between rows assigned in the same tick.
        orderBy: [{ assignedAt: 'desc' }, { id: 'desc' }],
        ...pageArgs(query),
      }),
      this.prisma.delivery.count({ where }),
    ]);
    return {
      items: rows.map((r) => this.toRecord(r)),
      total,
      nextCursor: nextCursor(rows, query.limit),
    };
  }

  async unsettledCod(depotId: string, since: Date): Promise<UnsettledCod[]> {
    // The NOT EXISTS is the whole point: a delivery stops being "held" the moment any settlement
    // lists its order. `orderIds` is a uuid[] and so is the delivery's `orderId`.
    const rows = await this.prisma.$queryRaw<
      { driverId: string; deliveries: bigint; amount: bigint; oldest: Date }[]
    >(Prisma.sql`
      SELECT d."driverId",
             COUNT(*)::bigint AS "deliveries",
             COALESCE(SUM(d."codAmount"), 0)::bigint AS "amount",
             MIN(d."deliveredAt") AS "oldest"
      FROM "deliveries" d
      WHERE d."depotId" = ${depotId}::uuid
        AND d."status" = ${DeliveryStatus.DELIVERED}::"DeliveryStatus"
        AND d."codAmount" > 0
        AND d."deliveredAt" >= ${since}
        AND NOT EXISTS (
          SELECT 1 FROM "cash_settlements" s WHERE d."orderId" = ANY (s."orderIds")
        )
      GROUP BY d."driverId"
      ORDER BY "amount" DESC, d."driverId" ASC`);
    return rows.map((r) => ({
      driverId: r.driverId,
      deliveries: Number(r.deliveries),
      amountIdr: Number(r.amount),
      oldestDeliveredAt: r.oldest,
    }));
  }

  async undepositedCodInWindow(
    depotId: string,
    from: Date,
    to: Date,
  ): Promise<{ deliveries: number; amountIdr: number }> {
    const [row] = await this.prisma.$queryRaw<{ deliveries: bigint; amount: bigint }[]>(Prisma.sql`
      -- Any settlement counts, whatever its depot: a settlement belongs to the COURIER's shift depot and
      -- may list orders of another depot, so no depot test on s. @> (not ANY) is what the GIN index serves.
      SELECT COUNT(*)::bigint AS "deliveries", COALESCE(SUM(d."codAmount"), 0)::bigint AS "amount"
      FROM "deliveries" d
      WHERE d."depotId" = ${depotId}::uuid
        AND d."status" = ${DeliveryStatus.DELIVERED}::"DeliveryStatus"
        AND d."codAmount" > 0
        AND d."deliveredAt" >= ${from} AND d."deliveredAt" < ${to}
        AND NOT EXISTS (
          SELECT 1 FROM "cash_settlements" s WHERE s."orderIds" @> ARRAY[d."orderId"]
        )`);
    return { deliveries: Number(row?.deliveries ?? 0), amountIdr: Number(row?.amount ?? 0) };
  }

  async unsettledUnfinished(
    depotId: string,
    since: Date,
    limit: number,
  ): Promise<UnfinishedDelivery[]> {
    // RESCHEDULED has no completion column of its own, so `updatedAt` bounds both; a later touch
    // can keep an old row inside the window, which only makes the read slightly wider.
    const rows = await this.prisma.$queryRaw<{ driverId: string; orderId: string; at: Date }[]>(
      Prisma.sql`
      SELECT d."driverId", d."orderId", d."updatedAt" AS "at"
      FROM "deliveries" d
      WHERE d."depotId" = ${depotId}::uuid
        AND d."status" IN (${DeliveryStatus.FAILED}::"DeliveryStatus", ${DeliveryStatus.RESCHEDULED}::"DeliveryStatus")
        AND d."updatedAt" >= ${since}
        AND NOT EXISTS (
          SELECT 1 FROM "cash_settlements" s WHERE d."orderId" = ANY (s."orderIds")
        )
      ORDER BY d."updatedAt" DESC, d."orderId" ASC
      LIMIT ${limit}`,
    );
    return rows.map((r) => ({ driverId: r.driverId, orderId: r.orderId, at: r.at }));
  }

  async codHeldByCourier(since: Date, until: Date, limit: number): Promise<CodHeldRow[]> {
    const rows = await this.prisma.$queryRaw<
      { driverId: string; depotId: string | null; deliveries: bigint; amount: bigint; oldest: Date }[]
    >(Prisma.sql`
      SELECT d."driverId", d."depotId",
             COUNT(*)::bigint AS "deliveries",
             COALESCE(SUM(d."codAmount"), 0)::bigint AS "amount",
             MIN(d."deliveredAt") AS "oldest"
      FROM "deliveries" d
      WHERE d."status" = ${DeliveryStatus.DELIVERED}::"DeliveryStatus"
        AND d."codAmount" > 0
        AND d."deliveredAt" >= ${since}
        AND d."deliveredAt" < ${until}
        AND NOT EXISTS (
          SELECT 1 FROM "cash_settlements" s WHERE d."orderId" = ANY (s."orderIds")
        )
      GROUP BY d."driverId", d."depotId"
      ORDER BY "amount" DESC, d."driverId" ASC, d."depotId" ASC
      LIMIT ${limit}`);
    return rows.map((r) => ({
      driverId: r.driverId,
      depotId: r.depotId,
      deliveries: Number(r.deliveries),
      amountIdr: Number(r.amount),
      oldestDeliveredAt: r.oldest,
    }));
  }

  async failedInWindow(from: Date, to: Date, limit: number): Promise<FailedDeliveryRow[]> {
    // RESCHEDULED has no `failedAt`, so `updatedAt` stands in for it, as in unsettledUnfinished.
    return this.prisma.$queryRaw<FailedDeliveryRow[]>(Prisma.sql`
      SELECT d."orderNumber", d."driverId", d."depotId", d."status"::text AS "status",
             COALESCE(d."failedAt", d."updatedAt") AS "at",
             COALESCE(d."failureReason", d."rescheduleNote") AS "reason"
      FROM "deliveries" d
      WHERE d."status" IN (${DeliveryStatus.FAILED}::"DeliveryStatus", ${DeliveryStatus.RESCHEDULED}::"DeliveryStatus")
        AND COALESCE(d."failedAt", d."updatedAt") >= ${from}
        AND COALESCE(d."failedAt", d."updatedAt") < ${to}
      ORDER BY "at" DESC, d."orderNumber" ASC
      LIMIT ${limit}`);
  }

  async codBearingInWindow(driverId: string, from: Date, to: Date): Promise<CodBearing[]> {
    const rows = await this.prisma.delivery.findMany({
      where: {
        driverId,
        OR: [
          // The three ways a courier finishes with a delivery, each read from the timestamp
          // that ending actually writes. Only the first of these used to be here, and the
          // other two are where collected cash went missing (CA-4-03).
          { status: DeliveryStatus.DELIVERED, deliveredAt: { gte: from, lte: to } },
          { status: DeliveryStatus.FAILED, failedAt: { gte: from, lte: to } },
          {
            // RESCHEDULED has no completion column of its own — `rescheduledFor` is the
            // FUTURE slot the courier picked, not the moment they handed the job back. The
            // status-history row is the only exact record of when that happened, and
            // `updatedAt` is not a substitute: a later re-assignment moves it.
            status: DeliveryStatus.RESCHEDULED,
            history: {
              some: { status: DeliveryStatus.RESCHEDULED, createdAt: { gte: from, lte: to } },
            },
          },
        ],
      },
      select: { orderId: true, codAmount: true, status: true },
    });
    return rows.map((r) => ({
      orderId: r.orderId,
      codAmount: r.codAmount,
      status: r.status as DeliveryStatus,
    }));
  }

  async courierDepositStatus(orderId: string): Promise<CourierDepositStatus> {
    const [listed] = await this.prisma.$queryRaw<{ listed: boolean }[]>(Prisma.sql`
      SELECT EXISTS (
        SELECT 1 FROM "cash_settlements" s WHERE s."orderIds" @> ARRAY[${orderId}::uuid]
      ) AS "listed"`);
    if (listed?.listed) return 'DEPOSITED';

    const delivery = await this.prisma.delivery.findUnique({
      where: { orderId },
      select: {
        driverId: true,
        status: true,
        deliveredAt: true,
        failedAt: true,
        history: {
          where: { status: DeliveryStatus.RESCHEDULED },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { createdAt: true },
        },
      },
    });
    // The close time is read the way codBearingInWindow reads it, one column per ending.
    const closedAt =
      delivery?.status === DeliveryStatus.DELIVERED
        ? delivery.deliveredAt
        : delivery?.status === DeliveryStatus.FAILED
          ? delivery.failedAt
          : delivery?.status === DeliveryStatus.RESCHEDULED
            ? delivery.history[0]?.createdAt
            : null;
    if (!delivery || !closedAt) return 'NONE';

    // Shifts are often left ONLINE for days, so an open shift (checkOutAt null) still covers `closedAt`.
    const shift = await this.prisma.shift.findFirst({
      where: {
        driverId: delivery.driverId,
        checkInAt: { lte: closedAt },
        OR: [{ checkOutAt: null }, { checkOutAt: { gte: closedAt } }],
      },
      select: { id: true },
    });
    return shift ? 'AWAITING_DEPOSIT' : 'NONE';
  }

  async driverDeliveredInWindow(driverId: string, from: Date, to: Date): Promise<DeliveredRow[]> {
    const rows = await this.prisma.delivery.findMany({
      where: { driverId, status: DeliveryStatus.DELIVERED, deliveredAt: { gte: from, lt: to } },
      select: {
        orderId: true,
        assignedAt: true,
        deliveredAt: true,
        slaOnTime: true,
        slaStartedAt: true,
      },
    });
    return rows.map((r) => ({
      orderId: r.orderId,
      assignedAt: r.assignedAt,
      deliveredAt: r.deliveredAt!,
      slaOnTime: r.slaOnTime,
      slaStartedAt: r.slaStartedAt,
    }));
  }

  async driverFailedCountInWindow(driverId: string, from: Date, to: Date): Promise<number> {
    return this.prisma.delivery.count({
      where: { driverId, failedAt: { gte: from, lt: to } },
    });
  }

  async depotDeliveredCountsInWindow(
    depotId: string,
    from: Date,
    to: Date,
  ): Promise<DepotDeliveredCount[]> {
    const rows = await this.prisma.delivery.groupBy({
      by: ['driverId'],
      where: { depotId, status: DeliveryStatus.DELIVERED, deliveredAt: { gte: from, lt: to } },
      _count: { _all: true },
    });
    return rows.map((r) => ({ driverId: r.driverId, count: r._count._all }));
  }

  async depotCourierActivityInWindow(
    depotId: string,
    from: Date,
    to: Date,
  ): Promise<DepotCourierActivity[]> {
    /*
     * DB-2 — this query had no `take` and no `orderBy`.
     *
     * Every PrismaService installs a middleware that caps a bound-less `findMany` at 500
     * rows (platform/query-bounds.ts). A depot doing 25 deliveries a day passes that on day
     * 20, so from then on the monthly team report was built from an ARBITRARY 500 of the
     * month's deliveries — arbitrary because nothing ordered them — and published the
     * courier ranking and SLA percentages computed off that slice as the month's figures.
     * The only trace was one warning line in a container log.
     *
     * Reports own their bound (that is what the middleware's own comment says), so this
     * pages by keyset until the window is exhausted and REFUSES a window too large to hold
     * rather than answering with part of it — the same rule the depot operational report
     * already follows.
     */
    const rows = await readAllPages(
      ({ take, cursor }) =>
        this.prisma.delivery.findMany({
          where: {
            depotId,
            OR: [{ deliveredAt: { gte: from, lt: to } }, { failedAt: { gte: from, lt: to } }],
          },
          select: {
            id: true,
            driverId: true,
            orderId: true,
            assignedAt: true,
            deliveredAt: true,
            failedAt: true,
            slaOnTime: true,
            slaStartedAt: true,
          },
          orderBy: [{ id: 'asc' }],
          take,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        }),
      {
        pageSize: COURIER_ACTIVITY_PAGE,
        max: MAX_COURIER_ACTIVITY_ROWS,
        onOverflow: (): never => {
          throw new ReportRangeTooLargeError(MAX_COURIER_ACTIVITY_ROWS);
        },
      },
    );

    const grouped = new Map<string, DepotCourierActivity>();
    for (const row of rows) {
      const activity = grouped.get(row.driverId) ?? {
        driverId: row.driverId,
        delivered: [],
        failed: 0,
      };
      if (row.deliveredAt) {
        activity.delivered.push({
          orderId: row.orderId,
          assignedAt: row.assignedAt,
          deliveredAt: row.deliveredAt,
          slaOnTime: row.slaOnTime,
          slaStartedAt: row.slaStartedAt,
        });
      }
      if (row.failedAt) activity.failed += 1;
      grouped.set(row.driverId, activity);
    }
    return [...grouped.values()];
  }

  async findPingState(id: string): Promise<DeliveryPingState | null> {
    // Columns only — the ping path never renders history or proof (audit S-17).
    const row = await this.prisma.delivery.findUnique({
      where: { id },
      select: {
        id: true,
        driverId: true,
        status: true,
        depotId: true,
        destinationLat: true,
        destinationLng: true,
        lastLat: true,
        lastLng: true,
      },
    });
    return row ? { ...row, status: row.status as DeliveryStatus } : null;
  }

  async updateLocation(
    id: string,
    lat: number,
    lng: number,
    estimatedArrivalAt?: Date,
  ): Promise<DeliveryRecord> {
    const row = await this.prisma.delivery.update({
      where: { id },
      data: {
        lastLat: lat,
        lastLng: lng,
        lastLocationAt: new Date(),
        ...(estimatedArrivalAt ? { estimatedArrivalAt } : {}),
      },
      include: INCLUDE,
    });
    return this.toRecord(row);
  }

  async applyStatus(
    id: string,
    from: DeliveryStatus,
    status: DeliveryStatus,
    timestamps: DeliveryTimestamps,
    changedBy: string | null,
    note: string | null,
  ): Promise<DeliveryRecord> {
    const row = await this.prisma.delivery
      .update({
        where: { id, status: from },
        data: {
          status,
          ...timestamps,
          history: { create: { status, changedBy, note } },
        },
        include: INCLUDE,
      })
      .catch(rejectStaleStatus);
    return this.toRecord(row);
  }

  async completeWithProof(
    id: string,
    from: DeliveryStatus,
    proof: Omit<ProofRecord, 'capturedAt'>,
    changedBy: string,
    capturedAt: Date,
    event?: { event: string; eventId: string; payload: Record<string, unknown> },
    sla?: StoredSla,
  ): Promise<DeliveryRecord> {
    const update = this.prisma.delivery.update({
      where: { id, status: from },
      data: {
        status: DeliveryStatus.DELIVERED,
        deliveredAt: capturedAt,
        ...(sla
          ? {
              slaStartedAt: sla.startedAt,
              slaThresholdMinutes: sla.thresholdMinutes,
              slaOnTime: sla.onTime,
            }
          : {}),
        proof: { create: { ...proof, capturedAt } },
        history: { create: { status: DeliveryStatus.DELIVERED, changedBy } },
      },
      include: INCLUDE,
    });
    if (!event) {
      return this.toRecord(await update.catch(rejectStaleStatus));
    }
    // AAS-11: the event row commits or rolls back WITH the handover. skipDuplicates because
    // the key is the delivery id and an offline replay of the same completion must not fail.
    const [row] = await this.prisma
      .$transaction([
        update,
        this.prisma.webhookEventOutbox.createMany({
          data: [
            {
              event: event.event,
              eventId: event.eventId,
              payload: event.payload as Prisma.InputJsonValue,
              occurredAt: capturedAt,
            },
          ],
          skipDuplicates: true,
        }),
      ])
      .catch(rejectStaleStatus);
    return this.toRecord(row);
  }

  async listForPerson(
    customerId: string,
    phone: string | null,
  ): Promise<{ items: DeliveryRecord[]; truncated: boolean }> {
    const rows = await this.prisma.delivery.findMany({
      where: personMatch(customerId, phone),
      include: INCLUDE,
      orderBy: { createdAt: 'desc' },
      take: EXPORT_CAP + 1,
    });
    // Over the cap is SAID, not dropped: an export that stops early must not look complete.
    return {
      items: rows.slice(0, EXPORT_CAP).map((row) => this.toRecord(row)),
      truncated: rows.length > EXPORT_CAP,
    };
  }

  async noteProofIntegrity(deliveryId: string, verdict: string): Promise<void> {
    await this.prisma.proofOfDelivery.update({
      where: { deliveryId },
      data: { deviceIntegrity: verdict },
    });
  }

  async erasePerson(customerId: string, phone: string | null): Promise<number> {
    // OR on the phone as well as the id: a delivery created before the customer registered
    // carries the number and no id, and that is the row the audit counted.
    const match = phone ? [{ customerId }, { recipientPhone: phone }] : [{ customerId }];
    // ORDER MATTERS: every filter below reads recipientPhone, which the LAST statement clears.
    // With the phone scrub first, a row made before registration (no customerId) was never
    // matched again, and its proof kept the name.
    const [proofs, , deliveries] = await this.prisma.$transaction([
      // The proof's recipient NAME only. Photo, signature and GPS belong to the 365-day
      // retention sweep, which deletes the objects too — racing it here would leave rows
      // pointing at files nobody deleted.
      this.prisma.proofOfDelivery.updateMany({
        where: { delivery: { OR: match } },
        data: { recipientName: '' },
      }),
      // The street and the pin, where the delivery is over. A live one still has to arrive,
      // and on a shared number it can be someone else's order on the road.
      this.prisma.delivery.updateMany({
        where: { OR: match, status: { in: [DeliveryStatus.DELIVERED, DeliveryStatus.FAILED] } },
        data: { destinationAddress: '', destinationLat: null, destinationLng: null },
      }),
      this.prisma.delivery.updateMany({
        where: { OR: match },
        data: { recipientPhone: null, notes: null },
      }),
    ]);
    return deliveries.count + proofs.count;
  }
  async purgeProofsBefore(cutoff: Date): Promise<{ count: number; urls: string[] }> {
    // Read the URLs before the rows go: once they are deleted there is nothing left to say
    // which objects in the bucket belonged to them (H-22).
    const doomed = await this.prisma.proofOfDelivery.findMany({
      where: { capturedAt: { lt: cutoff } },
      select: { photoUrl: true, signatureUrl: true },
    });
    const { count } = await this.prisma.proofOfDelivery.deleteMany({
      where: { capturedAt: { lt: cutoff } },
    });
    const urls = doomed.flatMap((p) =>
      [p.photoUrl, p.signatureUrl].filter((u): u is string => !!u),
    );
    return { count, urls };
  }

  async slaStats(
    range: ReportRange,
    thresholdMinutes: number,
    depotIds?: string[],
  ): Promise<SlaStats> {
    const scoped = depotIds !== undefined && depotIds.length > 0;
    // Depot-less deliveries stay out so the network total equals the sum of the depot rows
    // (slaStatsByDepot has always excluded them).
    const conds: Prisma.Sql[] = [
      Prisma.sql`"deliveredAt" IS NOT NULL`,
      Prisma.sql`"depotId" IS NOT NULL`,
    ];
    if (range.from) conds.push(Prisma.sql`"deliveredAt" >= ${range.from}`);
    if (range.to) conds.push(Prisma.sql`"deliveredAt" < ${range.to}`);
    if (scoped) conds.push(Prisma.sql`"depotId" = ANY(${depotIds}::uuid[])`);
    const [agg] = await this.prisma.$queryRaw<
      { total: bigint; ontime: bigint; stored: bigint; summinutes: number | null; medianminutes: number | null }[]
    >(Prisma.sql`
      SELECT COUNT(*)::bigint AS total,
             COALESCE(SUM(
               CASE WHEN COALESCE("slaOnTime", EXTRACT(EPOCH FROM ("deliveredAt" - COALESCE("slaStartedAt", "assignedAt"))) / 60 <= ${thresholdMinutes})
                    THEN 1 ELSE 0 END
             ), 0)::bigint AS ontime,
             COUNT("slaOnTime")::bigint AS stored,
             COALESCE(SUM(EXTRACT(EPOCH FROM ("deliveredAt" - COALESCE("slaStartedAt", "assignedAt"))) / 60), 0) AS summinutes,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM ("deliveredAt" - COALESCE("slaStartedAt", "assignedAt"))) / 60) AS medianminutes
      FROM "deliveries"
      WHERE ${Prisma.join(conds, ' AND ')}
    `);
    const failedCount = await this.prisma.delivery.count({
      where: {
        failedAt: {
          not: null,
          ...(range.from ? { gte: range.from } : {}),
          ...(range.to ? { lt: range.to } : {}),
        },
        depotId: scoped ? { in: depotIds } : { not: null },
      },
    });
    const totalDelivered = Number(agg.total);
    const onTime = Number(agg.ontime);
    return {
      totalDelivered,
      onTime,
      breached: totalDelivered - onTime,
      sumMinutes: Number(agg.summinutes ?? 0),
      medianMinutes: agg.medianminutes == null ? null : Number(agg.medianminutes),
      failedCount,
      storedVerdicts: Number(agg.stored),
    };
  }

  async slaStatsByDepot(
    range: ReportRange,
    thresholdMinutes: number,
    depotIds?: readonly string[],
  ): Promise<DepotSlaStats[]> {
    const conds: Prisma.Sql[] = [
      Prisma.sql`"deliveredAt" IS NOT NULL`,
      Prisma.sql`"depotId" IS NOT NULL`,
    ];
    // Column is uuid, ids are text: compare as text rather than casting the parameter to
    // ::uuid, which is the mismatch PRM-3 was.
    if (depotIds) conds.push(Prisma.sql`"depotId"::text = ANY(${[...depotIds]})`);
    if (range.from) conds.push(Prisma.sql`"deliveredAt" >= ${range.from}`);
    if (range.to) conds.push(Prisma.sql`"deliveredAt" < ${range.to}`);
    const rows = await this.prisma.$queryRaw<
      {
        depotid: string;
        total: bigint;
        ontime: bigint;
        stored: bigint;
        summinutes: number | null;
        medianminutes: number | null;
      }[]
    >(Prisma.sql`
      SELECT "depotId" AS depotid,
             COUNT(*)::bigint AS total,
             COALESCE(SUM(
               CASE WHEN COALESCE("slaOnTime", EXTRACT(EPOCH FROM ("deliveredAt" - COALESCE("slaStartedAt", "assignedAt"))) / 60 <= ${thresholdMinutes})
                    THEN 1 ELSE 0 END
             ), 0)::bigint AS ontime,
             COUNT("slaOnTime")::bigint AS stored,
             COALESCE(SUM(EXTRACT(EPOCH FROM ("deliveredAt" - COALESCE("slaStartedAt", "assignedAt"))) / 60), 0) AS summinutes,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM ("deliveredAt" - COALESCE("slaStartedAt", "assignedAt"))) / 60) AS medianminutes
      FROM "deliveries"
      WHERE ${Prisma.join(conds, ' AND ')}
      GROUP BY "depotId"
    `);
    return rows.map((r) => {
      const totalDelivered = Number(r.total);
      const onTime = Number(r.ontime);
      return {
        depotId: r.depotid,
        totalDelivered,
        onTime,
        breached: totalDelivered - onTime,
        sumMinutes: Number(r.summinutes ?? 0),
        medianMinutes: r.medianminutes == null ? null : Number(r.medianminutes),
        storedVerdicts: Number(r.stored),
      };
    });
  }

  async findUnalertedInFlight(assignedBefore: Date, limit: number): Promise<SlaCandidate[]> {
    // The clock is slaStartedAt when a customer reschedule restarted it, else assignedAt.
    // Oldest clock first: when a backlog is bigger than one batch, the most overdue
    // deliveries are the ones that get called in rather than the ones that fit.
    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        orderId: string;
        orderNumber: string;
        depotId: string | null;
        clockStartedAt: Date;
      }[]
    >(Prisma.sql`
      SELECT "id", "orderId", "orderNumber", "depotId",
             COALESCE("slaStartedAt", "assignedAt") AS "clockStartedAt"
      FROM "deliveries"
      WHERE "status" IN (${DeliveryStatus.ASSIGNED}::"DeliveryStatus",
                         ${DeliveryStatus.PICKED_UP}::"DeliveryStatus",
                         ${DeliveryStatus.ON_DELIVERY}::"DeliveryStatus")
        AND "slaAlertedAt" IS NULL
        AND COALESCE("slaStartedAt", "assignedAt") < ${assignedBefore}
      ORDER BY COALESCE("slaStartedAt", "assignedAt") ASC
      LIMIT ${limit}
    `);
    return rows;
  }

  async markSlaAlerted(id: string, at: Date): Promise<void> {
    await this.prisma.delivery.update({ where: { id }, data: { slaAlertedAt: at } });
  }
}
