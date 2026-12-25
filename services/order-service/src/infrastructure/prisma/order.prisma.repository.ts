import { randomUUID } from 'node:crypto';
import { abandonSweepEligible } from '../../domain/abandon-sweep';
import { Injectable } from '@nestjs/common';
import { depotWhere, nextCursor, pageArgs, readAllPages } from '@hydromart/platform';

import { OrderStatus as DbOrderStatus, Prisma } from '../../../prisma/generated/client';
import { ANONYMOUS_CUSTOMER_ID } from '../../domain/anonymous';
import { OrderStatus } from '../../domain/order-status';
import { galonQuantity } from '../../domain/pricing';
import {
  DuplicateCheckoutError,
  OrderAlreadyVoidedError,
  ReportRangeTooLargeError,
  StaleOrderStatusError,
} from '../../domain/errors';
import {
  CashierFirstBuyers,
  CashierSales,
  CreateOrderData,
  CreateReviewData,
  CustomerLifetime,
  CustomerSales,
  DepotCustomerAggregate,
  DepotSales,
  DepotRating,
  DepotRatingsDetail,
  DepotOrderDay,
  DepotRefund,
  DepotSalesSummary,
  DepotShipping,
  NewVsRepeatRow,
  OrderQuery,
  DeliveryAddressSnapshot,
  OrderRecord,
  OrderTableRow,
  OrderRepository,
  OrderReviewRecord,
  OrderValue,
  RatingSummary,
  ProductRevenue,
  PublicTrackingRecord,
  TrackingSubject,
  RefillSplit,
  ReportRange,
  RetentionCell,
  ReviewRequestTarget,
  SalesBucket,
  SegmentConditions,
  StatusSummaryRaw,
  TimeAreaRaw,
  RecentActivityRow,
} from '../../application/ports/order.repository';
import {
  WebhookEventRow,
  newTransitionId,
  orderCreatedEvent,
  orderStatusChangedEvent,
} from '../../domain/webhook-events';
import { OutboxWrite } from '../../application/ports/outbox.repository';
import { PrismaService } from './prisma.service';

/** Rows per keyset page when a report has to walk a whole window (audit H-46). */
const REPORT_PAGE_SIZE = 500;
/**
 * Ceiling on one report's window. ~20k orders is several months for a busy depot and
 * still fits comfortably in memory; past it the caller is asked to narrow the range
 * rather than handed a number built from part of it.
 */
const MAX_REPORT_ORDERS = 20_000;
/** Orders one stale-sweep tick will claim. The next tick picks up the rest. */
const STALE_SWEEP_BATCH = 500;

type Decimalish = { toNumber(): number };

interface ItemRow {
  id: string;
  productId: string;
  productName: string;
  sku: string;
  unit: string;
  volumeMl: number | null;
  isGallon: boolean;
  unitPrice: Decimalish;
  quantity: number;
  lineTotal: Decimalish;
}

interface HistoryRow {
  // Prisma generates a structurally-distinct enum; kept as string and narrowed
  // to the domain OrderStatus in the mapper (identical member values).
  status: string;
  changedBy: string | null;
  note: string | null;
  createdAt: Date;
}

interface ReviewRow {
  id: string;
  orderId: string;
  customerId: string;
  rating: number;
  aspects: string[];
  comment: string | null;
  tipAmount: number;
  createdAt: Date;
}

interface OrderRow {
  id: string;
  orderNumber: string;
  trackingToken: string | null;
  customerId: string;
  depotId: string | null;
  status: string;
  subtotal: Decimalish;
  deliveryFee: Decimalish;
  discount: Decimalish;
  total: Decimalish;
  recipientName: string;
  phone: string;
  addressLine: string;
  city: string;
  province: string | null;
  postalCode: string | null;
  latitude: number | null;
  longitude: number | null;
  notes: string | null;
  deliveryWindow: string | null;
  scheduledFor: Date | null;
  taxAmount: Decimalish;
  taxPercent: Decimalish | null;
  isWalkIn: boolean;
  isPickup: boolean;
  waPaymentMethod: string | null;
  voidedAt: Date | null;
  voidReason: string | null;
  cashierId?: string | null;
  subscriptionId: string | null;
  driverName: string | null;
  driverId: string | null;
  driverPhone: string | null;
  estimatedArrivalAt: Date | null;
  items: ItemRow[];
  // Absent on the report and sweep reads, which do not render a timeline (audit S-23).
  history?: HistoryRow[];
  // id-only: toRecord derives just the `reviewed` flag (INCLUDE selects id alone, DB-9).
  review: { id: string } | null;
  statusChangedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Statuses that never count as business: an order that never happened (CANCELLED) and a
 * counter sale that was reversed at the till with the money handed back (VOIDED). Every
 * revenue, customer-value and depot report filters both out through this one list.
 */
const VOID_LIKE = [DbOrderStatus.CANCELLED, DbOrderStatus.VOIDED];
/**
 * Orders still moving: placed, but not yet delivered. DELIVERED waits only for the proof-of-
 * delivery close, and a cancelled or voided order is not moving at all.
 */
const IN_FLIGHT = [
  DbOrderStatus.CREATED,
  DbOrderStatus.CONFIRMED,
  DbOrderStatus.PREPARING,
  DbOrderStatus.DRIVER_ASSIGNED,
  DbOrderStatus.PICKED_UP,
  DbOrderStatus.ON_DELIVERY,
];
/** One cashier's day of counter sales is hundreds of rows; this only bounds a runaway. */
const FIRST_BUYER_SCAN_LIMIT = 5000;
/**
 * The same exclusion for the raw-SQL reports (H-14).
 *
 * Four `$queryRaw` reports — the revenue series, the retention cohort, the audience
 * reach and the segment estimate — excluded only CANCELLED, while every Prisma-built
 * report next to them excluded VOID_LIKE. A voided counter sale is a sale that did not
 * happen; counting it inflated reported revenue and left the buyer in a retention cohort
 * they never joined. One fragment so the two can no longer drift apart.
 */
const NOT_VOID_SQL = Prisma.sql`"status" NOT IN (${Prisma.join(
  VOID_LIKE.map((status) => Prisma.sql`${status}::"OrderStatus"`),
)})`;

const INCLUDE = {
  items: true,
  history: { orderBy: { createdAt: 'asc' as const } },
  // toRecord only needs `review != null` (the `reviewed` flag) — never the review body,
  // which is fetched on demand via findReviewByOrderId. id-only keeps list/detail reads
  // from hauling the comment/aspects text for every row (DB-9). ponytail: history stays
  // full — it's bounded (status transitions) and serialized to the order card/timeline.
  review: { select: { id: true } },
};

/**
 * A Prisma unique-constraint violation (P2002) naming `field`, detected without importing
 * the client namespace. Matching the field keeps an unrelated unique from being read as the
 * one the caller can recover from.
 */
function isUniqueViolation(error: unknown, field: string): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, meta } = error as { code?: string; meta?: { target?: unknown } };
  if (code !== 'P2002') return false;
  const target = meta?.target;
  return Array.isArray(target) ? target.includes(field) : String(target ?? '').includes(field);
}

/**
 * The same row without its status history (audit S-23). The timeline is what the customer
 * and the ops console read on ONE order; a monthly depot report reads every order that depot
 * took and renders none of them, so it was hauling eight history rows per order for nothing.
 * Reads that use this must not surface `history` — `toRecord` reports it as empty, which is
 * the truth about what was fetched rather than a claim that the order has no timeline.
 */
const INCLUDE_NO_HISTORY = {
  items: INCLUDE.items,
  review: INCLUDE.review,
};

@Injectable()
export class OrderPrismaRepository implements OrderRepository {
  constructor(private readonly prisma: PrismaService) {}

  async nextOrderSequence(): Promise<number> {
    const rows = await this.prisma.$queryRaw<
      { v: bigint }[]
    >`SELECT nextval('order_number_seq') AS v`;
    return Number(rows[0]?.v ?? 0);
  }

  private toRecord(row: OrderRow): OrderRecord {
    return {
      id: row.id,
      orderNumber: row.orderNumber,
      trackingToken: row.trackingToken,
      customerId: row.customerId,
      depotId: row.depotId,
      status: row.status as OrderStatus,
      subtotal: row.subtotal.toNumber(),
      deliveryFee: row.deliveryFee.toNumber(),
      discount: row.discount.toNumber(),
      total: row.total.toNumber(),
      recipientName: row.recipientName,
      phone: row.phone,
      addressLine: row.addressLine,
      city: row.city,
      province: row.province,
      postalCode: row.postalCode,
      latitude: row.latitude,
      longitude: row.longitude,
      notes: row.notes,
      deliveryWindow: row.deliveryWindow,
      scheduledFor: row.scheduledFor,
      taxAmount: row.taxAmount.toNumber(),
      taxPercent: row.taxPercent ? row.taxPercent.toNumber() : null,
      isWalkIn: row.isWalkIn,
      isPickup: row.isPickup,
      waPaymentMethod: row.waPaymentMethod === 'CASH' || row.waPaymentMethod === 'QRIS' ? row.waPaymentMethod : null,
      voidedAt: row.voidedAt,
      voidReason: row.voidReason,
      cashierId: row.cashierId ?? null,
      subscriptionId: row.subscriptionId,
      driverName: row.driverName,
      driverId: row.driverId,
      driverPhone: row.driverPhone,
      estimatedArrivalAt: row.estimatedArrivalAt,
      items: row.items.map((i) => ({
        id: i.id,
        productId: i.productId,
        productName: i.productName,
        sku: i.sku,
        unit: i.unit,
        volumeMl: i.volumeMl,
        isGallon: i.isGallon,
        unitPrice: i.unitPrice.toNumber(),
        quantity: i.quantity,
        lineTotal: i.lineTotal.toNumber(),
      })),
      history: (row.history ?? []).map((h) => ({
        status: h.status as OrderStatus,
        changedBy: h.changedBy,
        note: h.note,
        createdAt: h.createdAt,
      })),
      reviewed: row.review != null,
      statusChangedAt: row.statusChangedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private toReview(row: ReviewRow): OrderReviewRecord {
    return {
      id: row.id,
      orderId: row.orderId,
      customerId: row.customerId,
      rating: row.rating,
      aspects: row.aspects,
      comment: row.comment,
      tipAmount: row.tipAmount,
      createdAt: row.createdAt,
    };
  }

  async findReorderReminderTargets(
    cutoff: Date,
    limit: number,
  ): Promise<{ customerId: string; phone: string; recipientName: string }[]> {
    // Customers whose LATEST order is older than the cutoff = no order since.
    //
    // The HAVING and the LIMIT are in the statement (audit S-12). Prisma's groupBy has no
    // HAVING over an aggregate it did not select, so this used to group the WHOLE order
    // table, ship every customer who has ever ordered back to Node, and throw away all but
    // `limit` of them in JavaScript — the cost of one reminder sweep was the whole customer
    // base.
    const rows = await this.prisma.$queryRaw<{ customerId: string }[]>(Prisma.sql`
      SELECT "customerId"
      FROM "orders"
      GROUP BY "customerId"
      HAVING MAX("createdAt") < ${cutoff}
      ORDER BY MAX("createdAt") ASC
      LIMIT ${limit}
    `);
    const dueIds = rows.map((r) => r.customerId);
    if (dueIds.length === 0) return [];
    return this.latestContactPerCustomer(dueIds);
  }

  async findReviewRequestTargets(
    settledBefore: Date,
    notBefore: Date,
    limit: number,
  ): Promise<ReviewRequestTarget[]> {
    const rows = await this.prisma.order.findMany({
      where: {
        status: { in: [DbOrderStatus.DELIVERED, DbOrderStatus.COMPLETED] },
        // Reads through the (status, statusChangedAt) index: the range narrows to the last few
        // days' deliveries before the never-asked / never-rated filters run on it.
        statusChangedAt: { lte: settledBefore, gt: notBefore },
        reviewRequestedAt: null,
        review: null,
        // A counter sale is handed over across the till — "how was your delivery?" does not
        // apply — and an anonymous one has nobody to ask.
        isWalkIn: false,
        customerId: { not: ANONYMOUS_CUSTOMER_ID },
      },
      select: { id: true, orderNumber: true, customerId: true, phone: true, recipientName: true },
      orderBy: { statusChangedAt: 'asc' },
      take: limit,
    });
    return rows.map((r) => ({
      orderId: r.id,
      orderNumber: r.orderNumber,
      customerId: r.customerId,
      phone: r.phone,
      recipientName: r.recipientName,
    }));
  }

  async claimReviewRequest(orderId: string, at: Date): Promise<boolean> {
    // The `reviewRequestedAt: null` guard IS the claim: two rounds racing on one order both try
    // this, and only one of them updates a row.
    const { count } = await this.prisma.order.updateMany({
      where: { id: orderId, reviewRequestedAt: null },
      data: { reviewRequestedAt: at },
    });
    return count === 1;
  }

  /**
   * The phone/name snapshot from each customer's most recent order.
   *
   * DISTINCT ON rather than Prisma's `distinct`: that option is applied to the rows the
   * query returned, so combining it with any `take` — including the default bound every
   * findMany now carries — can dedupe down to fewer customers than were asked for, and
   * the missing ones simply have no contact details. Postgres does the dedupe here, so
   * the result is exactly one row per id.
   */
  private latestContactPerCustomer(
    customerIds: string[],
    depotId?: string,
  ): Promise<{ customerId: string; phone: string; recipientName: string }[]> {
    const scope = depotId ? Prisma.sql`AND "depotId" = ${depotId}::uuid` : Prisma.empty;
    return this.prisma.$queryRaw<{ customerId: string; phone: string; recipientName: string }[]>(
      Prisma.sql`
        SELECT DISTINCT ON ("customerId") "customerId", "phone", "recipientName"
        FROM "orders"
        WHERE "customerId" IN (${Prisma.join(customerIds.map((id) => Prisma.sql`${id}::uuid`))})
        ${scope}
        ORDER BY "customerId", "createdAt" DESC
      `,
    );
  }

  async createReview(data: CreateReviewData): Promise<OrderReviewRecord> {
    const row = await this.prisma.orderReview.create({ data });
    return this.toReview(row);
  }

  async findReviewByOrderId(orderId: string): Promise<OrderReviewRecord | null> {
    const row = await this.prisma.orderReview.findUnique({ where: { orderId } });
    return row ? this.toReview(row) : null;
  }

  async avgRatingForOrders(orderIds: string[]): Promise<RatingSummary> {
    if (orderIds.length === 0) return { average: null, count: 0 };
    const agg = await this.prisma.orderReview.aggregate({
      where: { orderId: { in: orderIds } },
      _avg: { rating: true },
      _count: { _all: true },
    });
    return { average: agg._avg.rating, count: agg._count._all };
  }

  /** The outbox row for a webhook event, as a statement for the caller's transaction. */
  private webhookEvent(event: WebhookEventRow) {
    return this.prisma.webhookEventOutbox.create({
      data: { ...event, payload: event.payload as Prisma.InputJsonValue },
    });
  }

  async create(data: CreateOrderData): Promise<OrderRecord> {
    const { items, id: presetId, status, outbox = [], ...order } = data;
    // HD-17B: the id is needed before the insert, so the order.created event can name it.
    const id = presetId ?? randomUUID();
    // A walk-in sale is created already COMPLETED (the goods left with the buyer), so the
    // seed history row has to match the row's real status, not a CREATED it never was.
    const opening = status ?? OrderStatus.CREATED;
    const createdEvent = orderCreatedEvent(
      { id, depotId: order.depotId, isWalkIn: order.isWalkIn ?? false },
      opening,
      new Date(),
    );
    try {
      // H-10: a walk-in is born COMPLETED, so the effects it earns are written with it
      // rather than at a later transition. One transaction, or neither.
      const [row] = await this.prisma.$transaction([
        this.prisma.order.create({
          data: {
            id,
            ...order,
            status: opening,
            items: { create: items },
            history: { create: { status: opening } },
          },
          include: INCLUDE,
        }),
        ...outbox.map((m) => this.prisma.outboxMessage.create({ data: m })),
        this.webhookEvent(createdEvent),
      ]);
      return this.toRecord(row);
    } catch (error) {
      // B-13: the retry lost the race against the attempt that is already committing.
      // `orders_customerId_idempotencyKey_key` is the only unique this write can violate
      // that the caller can recover from — an orderNumber collision (H-12) is ours, not
      // theirs, and must keep surfacing as a failure.
      if (isUniqueViolation(error, 'idempotencyKey')) {
        throw new DuplicateCheckoutError();
      }
      throw error;
    }
  }

  async findById(id: string): Promise<OrderRecord | null> {
    const row = await this.prisma.order.findUnique({ where: { id }, include: INCLUDE });
    return row ? this.toRecord(row) : null;
  }

  /**
   * #34. Its own `select`, not `findById` plus a filter: a public route is one missed field
   * away from leaking a name, phone or address, and listing exactly the columns this is
   * allowed to answer with is what makes that impossible rather than merely unintended.
   */
  async findByTrackingToken(token: string): Promise<PublicTrackingRecord | null> {
    const row = await this.prisma.order.findUnique({
      where: { trackingToken: token },
      select: {
        orderNumber: true,
        status: true,
        city: true,
        driverName: true,
        estimatedArrivalAt: true,
        history: { select: { status: true, createdAt: true }, orderBy: { createdAt: 'asc' } },
      },
    });
    if (!row) return null;
    return {
      orderNumber: row.orderNumber,
      status: row.status as OrderStatus,
      city: row.city,
      driverFirstName: row.driverName ? row.driverName.split(' ')[0] : null,
      estimatedArrivalAt: row.estimatedArrivalAt,
      statusHistory: row.history.map((h) => ({
        status: h.status as OrderStatus,
        changedAt: h.createdAt,
      })),
    };
  }

  async findTrackingSubject(token: string): Promise<TrackingSubject | null> {
    const row = await this.prisma.order.findUnique({
      where: { trackingToken: token },
      select: {
        id: true,
        customerId: true,
        depotId: true,
        status: true,
        waPaymentMethod: true,
        total: true,
      },
    });
    if (!row) return null;
    return {
      orderId: row.id,
      customerId: row.customerId,
      depotId: row.depotId,
      status: row.status as OrderStatus,
      waPaymentMethod:
        row.waPaymentMethod === 'CASH' || row.waPaymentMethod === 'QRIS' ? row.waPaymentMethod : null,
      total: row.total.toNumber(),
    };
  }

  async findByIdempotencyKey(
    customerId: string,
    idempotencyKey: string,
  ): Promise<OrderRecord | null> {
    const row = await this.prisma.order.findUnique({
      where: { customerId_idempotencyKey: { customerId, idempotencyKey } },
      include: INCLUDE,
    });
    return row ? this.toRecord(row) : null;
  }

  async findByCashierIdempotencyKey(
    cashierId: string,
    idempotencyKey: string,
  ): Promise<OrderRecord | null> {
    const row = await this.prisma.order.findFirst({
      // No index leads with cashierId, so the createdAt bound is what keeps this off a
      // sequential scan: a till's key never outlives a shift.
      where: {
        cashierId,
        idempotencyKey,
        isWalkIn: true,
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
      include: INCLUDE,
    });
    return row ? this.toRecord(row) : null;
  }

  async rescheduleSlot(
    id: string,
    scheduledFor: Date,
    deliveryWindow: string,
    allowedStatuses: OrderStatus[],
  ): Promise<OrderRecord> {
    const { count } = await this.prisma.order.updateMany({
      where: { id, status: { in: allowedStatuses as unknown as DbOrderStatus[] } },
      data: { scheduledFor, deliveryWindow },
    });
    if (count === 0) throw new StaleOrderStatusError();
    const row = await this.prisma.order.findUniqueOrThrow({ where: { id }, include: INCLUDE });
    return this.toRecord(row);
  }

  async changeAddressIf(
    id: string,
    depotId: string,
    status: OrderStatus,
    address: DeliveryAddressSnapshot,
    changedBy: string,
    note: string,
  ): Promise<OrderRecord> {
    // The depot and the status in the WHERE are the guard: a staff reroute or a status move
    // that landed first wins, and the address is not written for a depot that never checked
    // it. The history row goes in the same write, so the change is never unexplained.
    const row = await this.prisma.order
      .update({
        where: { id, depotId, status: status as unknown as DbOrderStatus },
        data: {
          recipientName: address.recipientName,
          phone: address.phone,
          addressLine: address.addressLine,
          city: address.city,
          province: address.province ?? null,
          postalCode: address.postalCode,
          latitude: address.latitude,
          longitude: address.longitude,
          notes: address.notes,
          history: { create: { status: status as unknown as DbOrderStatus, changedBy, note } },
        },
        include: INCLUDE,
      })
      .catch((error: unknown) => {
        if ((error as { code?: string })?.code === 'P2025') throw new StaleOrderStatusError();
        throw error;
      });
    return this.toRecord(row);
  }

  async assignDepotIf(
    id: string,
    expectedDepotId: string | null,
    allowedStatuses: OrderStatus[] | null,
    depotId: string,
  ): Promise<OrderRecord | null> {
    const { count } = await this.prisma.order.updateMany({
      where: {
        id,
        depotId: expectedDepotId,
        ...(allowedStatuses ? { status: { in: allowedStatuses as unknown as DbOrderStatus[] } } : {}),
      },
      data: { depotId },
    });
    if (count === 0) return null;
    const row = await this.prisma.order.findUniqueOrThrow({ where: { id }, include: INCLUDE });
    return this.toRecord(row);
  }

  async findOrderValues(orderIds: string[]): Promise<OrderValue[]> {
    const rows = await this.prisma.order.findMany({
      where: { id: { in: orderIds } },
      select: {
        id: true,
        orderNumber: true,
        total: true,
        depotId: true,
        status: true,
        // PAY-4: payment-service has to be able to ask whose order this is.
        customerId: true,
      },
    });
    return rows.map((row) => ({
      orderId: row.id,
      customerId: row.customerId,
      orderNumber: row.orderNumber,
      totalIdr: Math.round(row.total.toNumber()),
      depotId: row.depotId,
      // CA-2-34: payment-service refuses a refund rejection on a cancelled order.
      status: row.status,
    }));
  }

  async sumDepotSales(depotId: string, from: Date, to: Date): Promise<number> {
    const agg = await this.prisma.order.aggregate({
      _sum: { total: true },
      where: {
        depotId,
        status: { in: ['DELIVERED', 'COMPLETED'] },
        createdAt: { gte: from, lt: to }, // [from, to): `to` is the next window's start
      },
    });
    return agg._sum.total ? Math.round(agg._sum.total.toNumber()) : 0;
  }

  async completedEarlier(
    depotId: string,
    from: Date,
    before: Date,
    exceptOrderId: string,
  ): Promise<boolean> {
    const hit = await this.prisma.order.findFirst({
      where: {
        depotId,
        status: 'COMPLETED',
        total: { gt: 0 },
        statusChangedAt: { gte: from, lt: before },
        id: { not: exceptOrderId },
      },
      select: { id: true },
    });
    return hit !== null;
  }

  async depotDailyGallons(
    depotId: string,
    from: Date,
    to: Date,
    tz: string,
  ): Promise<{ day: string; gallons: number }[]> {
    // The day boundary is WIB, NOT UTC — `date_trunc('day', "createdAt")` (what the revenue
    // series does) cuts at 07:00 local and would pay the daily bonus against a window that
    // does not line up with `Attendance.workDate`. Two `AT TIME ZONE` hops: the column is a
    // naive timestamp holding UTC, so label it UTC first, then read it in `tz`.
    const rows = await this.prisma.$queryRaw<{ day: string; gallons: bigint | null }[]>(
      Prisma.sql`
      SELECT to_char(
               date_trunc('day', o."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${tz}),
               'YYYY-MM-DD'
             ) AS day,
             COALESCE(SUM(i."quantity"), 0)::bigint AS gallons
      FROM "orders" o
      JOIN "order_items" i ON i."orderId" = o."id"
      WHERE o."depotId" = ${depotId}::uuid
        AND o."status" IN (${Prisma.join(
          [DbOrderStatus.DELIVERED, DbOrderStatus.COMPLETED].map(
            (status) => Prisma.sql`${status}::"OrderStatus"`,
          ),
        )})
        AND i."isGallon" = true
        AND o."createdAt" >= ${from}
        AND o."createdAt" < ${to}
      GROUP BY 1
      ORDER BY 1 ASC
    `,
    );
    return rows.map((r) => ({ day: r.day, gallons: r.gallons ? Number(r.gallons) : 0 }));
  }

  async search(
    query: OrderQuery,
  ): Promise<{ items: OrderRecord[]; total: number; nextCursor: string | null }> {
    const term = query.orderNumber?.trim();
    const where = {
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(query.status ? { status: query.status } : {}),
      // C6: counter sales only. `undefined` means "either", which is what every existing
      // caller wants — this filter is opt-in, so no current list changes shape.
      ...(query.isWalkIn === undefined ? {} : { isWalkIn: query.isWalkIn }),
      ...(query.unrouted
        ? { depotId: null }
        : query.depotIds
          ? { depotId: depotWhere(query.depotIds) }
          : {}),
      // Audit F-12: matched over the whole table, not over whatever page the browser
      // happened to hold. `orderNumber` is already indexed for its unique constraint.
      ...(term ? { orderNumber: { contains: term, mode: 'insensitive' as const } } : {}),
      // Flow 8c-1: half-open, the same as reportWhere. (depotId, createdAt) is indexed.
      ...(query.from || query.to
        ? {
            createdAt: {
              ...(query.from ? { gte: query.from } : {}),
              ...(query.to ? { lt: query.to } : {}),
            },
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        include: INCLUDE,
        // `id` last so the cursor is unambiguous: two orders created in the same
        // millisecond would otherwise be returned twice or skipped between pages.
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...pageArgs(query),
      }),
      this.prisma.order.count({ where }),
    ]);
    return {
      items: rows.map((r) => this.toRecord(r)),
      total,
      nextCursor: nextCursor(rows, query.limit),
    };
  }

  async findCountingIds(ids: readonly string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await this.prisma.order.findMany({
      where: { id: { in: [...ids] }, status: { notIn: [OrderStatus.CANCELLED, OrderStatus.VOIDED] } },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  async findStaleIn(
    statuses: OrderStatus[],
    before: Date,
    limit = STALE_SWEEP_BATCH,
    exemptSubscriptions = true,
  ): Promise<OrderRecord[]> {
    if (statuses.length === 0) return [];
    // Bounded batch, oldest first: the sweep runs on a schedule, so a backlog is drained
    // over several ticks instead of one tick trying to load every stale order at once.
    const rows = await this.prisma.order.findMany({
      // D1: a subscription delivery is never a sweep candidate, in either window. The
      // exclusion lives in the query rather than in the caller so a backlog of scheduled
      // orders cannot eat the `take` budget and starve the orders the sweep is for.
      where: {
        status: { in: statuses },
        // B3b: how long it has been STUCK, not how old it is. `createdAt` answered the
        // second question and the sweep was asking the first — see the port for what that
        // cost. The column shipped in B3a; this is the release that reads it.
        statusChangedAt: { lt: before },
        // D1 + W2b/ORD-05 (subscription deliveries and orders booked for a later slot are
        // not abandoned): one shared predicate, also read by the HD-18 unpaid reminder.
        ...abandonSweepEligible(before, exemptSubscriptions),
      },
      // The sweep cancels and releases stock; it never reads a timeline (audit S-23).
      include: INCLUDE_NO_HISTORY,
      orderBy: { statusChangedAt: 'asc' },
      take: limit,
    });
    return rows.map((r) => this.toRecord(r));
  }

  async findCompletedPage(
    cursor: string | null,
    limit: number,
  ): Promise<{ orders: OrderRecord[]; nextCursor: string | null }> {
    let from: { createdAt: Date; id: string } | null = null;
    if (cursor) {
      from = await this.prisma.order.findUnique({
        where: { id: cursor },
        select: { createdAt: true, id: true },
      });
    }
    const rows = await this.prisma.order.findMany({
      where: {
        status: OrderStatus.COMPLETED,
        ...(from
          ? {
              OR: [
                { createdAt: { gt: from.createdAt } },
                { createdAt: from.createdAt, id: { gte: from.id } },
              ],
            }
          : {}),
      },
      include: INCLUDE,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
    });
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return {
      orders: page.map((r) => this.toRecord(r)),
      nextCursor: hasMore ? rows[limit].id : null,
    };
  }

  /** A history row and nothing else — the order's status is repeated, not changed. */
  async appendNote(
    id: string,
    status: OrderStatus,
    changedBy: string,
    note: string,
  ): Promise<void> {
    await this.prisma.orderStatusHistory.create({
      data: { orderId: id, status, changedBy, note },
    });
  }

  async applyStatus(
    id: string,
    from: OrderStatus,
    status: OrderStatus,
    changedBy: string | null,
    note: string | null,
    driverName?: string | null,
    driverPhone?: string | null,
    estimatedArrivalAt?: Date | null,
    outbox: OutboxWrite[] = [],
    driverId?: string | null,
    emptiesReturned?: number | null,
  ): Promise<OrderRecord> {
    // `status: from` in the WHERE is the guard (H-4). No match means the order moved
    // under us; P2025 becomes StaleOrderStatusError so the loser is told, not ignored.
    //
    // H-10: the effects the transition earns go in the SAME transaction. The status guard
    // is what makes that safe to pair — only the winner writes, so only the winner owes.
    //
    // HD-17B: so does the order.status_changed event, written with the history row it names. This
    // is the one function every transition but a counter void goes through (see voidWalkIn).
    // The event is built from the row the update returns, inside the transaction: a depot
    // reassigned a moment earlier cannot leave it naming the old one.
    const transitionId = newTransitionId();
    const row = await this.prisma
      .$transaction(async (tx) => {
        const updated = await tx.order.update({
          where: { id, status: from },
          data: {
            status,
            // B3: the moment this order entered THIS status. The stalled sweep needs it
            // because `createdAt` answers a different question, and answering the wrong
            // one cancels orders a depot has only just picked up.
            statusChangedAt: new Date(),
            ...(driverName != null ? { driverName } : {}),
            ...(driverId != null ? { driverId } : {}),
            ...(driverPhone != null ? { driverPhone } : {}),
            ...(estimatedArrivalAt != null ? { estimatedArrivalAt } : {}),
            // 0 is an answer ("brought none"), so this is `!= null`, not truthiness.
            ...(emptiesReturned != null ? { emptiesReturned } : {}),
            history: { create: { id: transitionId, status, changedBy, note } },
          },
          include: INCLUDE,
        });
        for (const m of outbox) await tx.outboxMessage.create({ data: m });
        const event = orderStatusChangedEvent(updated, from, status, transitionId, new Date());
        await tx.webhookEventOutbox.create({
          data: { ...event, payload: event.payload as Prisma.InputJsonValue },
        });
        return updated;
      })
      .catch((error: unknown) => {
        if ((error as { code?: string })?.code === 'P2025') {
          throw new StaleOrderStatusError();
        }
        throw error;
      });
    return this.toRecord(row);
  }

  /**
   * Orders that really stand, in the window; the shared filter for every report.
   *
   * VOIDED is excluded alongside CANCELLED: a voided counter sale was reversed at the till
   * and the money handed back, so counting it would report revenue the depot does not have.
   */
  /**
   * SEC-AUDIT ORD-1. The by-depot reports had no depot dimension at all, so a MANAGER —
   * a depot-scoped role that holds `orderReports` — read every depot in the network. An
   * absent scope still means "every depot", because head office and finance legitimately
   * read the whole network; what changed is that a scoped caller now arrives with one.
   */
  private depotFilter(depotIds?: readonly string[]): Prisma.StringNullableFilter {
    return depotIds ? { in: [...depotIds] } : { not: null };
  }

  private reportWhere(range: ReportRange) {
    const createdAt = {
      ...(range.from ? { gte: range.from } : {}),
      ...(range.to ? { lt: range.to } : {}),
    };
    return {
      status: { notIn: VOID_LIKE },
      ...(range.from || range.to ? { createdAt } : {}),
    };
  }

  /**
   * Prisma `where` fragment for a depot set, or nothing when the caller is unscoped.
   *
   * An EMPTY set is not "no filter": it is a caller with no depots, and it must match no
   * rows. `{ in: [] }` is exactly that, so the empty case needs no branch of its own.
   */
  private static depotIn(depotIds?: readonly string[]) {
    return depotIds ? { depotId: { in: [...depotIds] } } : {};
  }

  async salesSeries(
    granularity: 'daily' | 'monthly',
    range: ReportRange,
    tz: string,
    depotIds?: readonly string[],
  ): Promise<SalesBucket[]> {
    // Whitelisted so the trunc unit / format are never attacker-controlled.
    const unit = granularity === 'monthly' ? 'month' : 'day';
    const fmt = granularity === 'monthly' ? 'YYYY-MM' : 'YYYY-MM-DD';
    const conds: Prisma.Sql[] = [NOT_VOID_SQL];
    if (range.from) conds.push(Prisma.sql`"createdAt" >= ${range.from}`);
    if (range.to) conds.push(Prisma.sql`"createdAt" < ${range.to}`);
    // A depot-scoped caller sends its own set here. `IN ()` is not valid SQL, so the empty
    // set — an account responsible for no depot — is written as a condition that is simply
    // false: it must report nothing, never everything.
    if (depotIds) {
      conds.push(
        depotIds.length === 0
          ? Prisma.sql`false`
          : // Each id cast to uuid: the column is `@db.Uuid` and a bound string parameter is text, so a
            // bare `IN ($1)` is "operator does not exist: uuid = text" — a 500 on the sales report for
            // every depot-scoped account (manager, supervisor). Every sibling raw query here casts.
            Prisma.sql`"depotId" IN (${Prisma.join(depotIds.map((id) => Prisma.sql`${id}::uuid`))})`,
      );
    }
    const rows = await this.prisma.$queryRaw<
      { period: string; orderCount: bigint; revenue: Prisma.Decimal | null }[]
    >(Prisma.sql`
      -- C2: the column is a naive timestamp holding UTC, so a bare date_trunc cuts the day
      -- at 07:00 WIB — every order between midnight and 7am was reported on the day before.
      -- Label it UTC, then read it in the business zone, exactly as depotDailyGallons does.
      SELECT to_char(date_trunc(${unit}, "createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${tz}), ${fmt}) AS period,
             COUNT(*)::bigint AS "orderCount",
             COALESCE(SUM("total"), 0) AS revenue
      FROM "orders"
      WHERE ${Prisma.join(conds, ' AND ')}
      GROUP BY 1
      ORDER BY 1 ASC
    `);
    return rows.map((r) => ({
      period: r.period,
      orderCount: Number(r.orderCount),
      revenue: r.revenue ? Number(r.revenue) : 0,
    }));
  }

  async topCustomers(
    range: ReportRange,
    limit: number,
    depotIds?: readonly string[],
  ): Promise<CustomerSales[]> {
    const rows = await this.prisma.order.groupBy({
      by: ['customerId'],
      where: {
        ...this.reportWhere(range),
        ...OrderPrismaRepository.depotIn(depotIds),
        // Every phone-less walk-in sale shares the anonymous sentinel, so they all grouped
        // into ONE "customer" that outranked every real one at a busy counter. It is no one.
        customerId: { not: ANONYMOUS_CUSTOMER_ID },
      },
      _sum: { total: true },
      _count: { _all: true },
      orderBy: { _sum: { total: 'desc' } },
      take: limit,
    });
    return rows.map((r) => ({
      customerId: r.customerId,
      orderCount: r._count._all,
      revenue: r._sum.total ? r._sum.total.toNumber() : 0,
    }));
  }

  async topDepots(
    range: ReportRange,
    limit: number,
    depotIds?: readonly string[],
  ): Promise<DepotSales[]> {
    const rows = await this.prisma.order.groupBy({
      by: ['depotId'],
      // CA-2-33: narrowed to the depots the caller actually reaches; unscoped callers
      // still see every depot that has one.
      where: depotIds
        ? { ...this.reportWhere(range), depotId: { in: [...depotIds] } }
        : { ...this.reportWhere(range), depotId: { not: null } },
      // CA-2-09: `subtotal` rides along in the same aggregate — it is the franchise
      // commission base (goods before discount), and the reconciliation statement was
      // recomputing HQ's cut from `total` while payout-service charges it on this.
      _sum: { total: true, subtotal: true },
      _count: { _all: true },
      orderBy: { _sum: { total: 'desc' } },
      take: limit,
    });
    return rows.map((r) => ({
      depotId: r.depotId as string,
      orderCount: r._count._all,
      revenue: r._sum.total ? r._sum.total.toNumber() : 0,
      commissionBase: r._sum.subtotal ? r._sum.subtotal.toNumber() : 0,
    }));
  }

  async statusSummary(range: ReportRange, depotIds?: readonly string[]): Promise<StatusSummaryRaw> {
    // An EMPTY depot set is a caller with no depots: `{ in: [] }` matches nothing, so every read
    // below answers zero rather than the network.
    const depot = OrderPrismaRepository.depotIn(depotIds);
    const created = {
      ...(range.from || range.to
        ? {
            createdAt: {
              ...(range.from ? { gte: range.from } : {}),
              ...(range.to ? { lt: range.to } : {}),
            },
          }
        : {}),
    };
    // Channel and refunds describe SALES: a cancelled or voided order is not one.
    const sales = { ...this.reportWhere(range), ...depot };
    const [byStatus, channel, refunds, live] = await Promise.all([
      // Every status, cancelled and voided included: that is where the cancel rate comes from.
      this.prisma.order.groupBy({
        by: ['status'],
        where: { ...created, ...depot },
        _count: { _all: true },
        _sum: { total: true },
      }),
      this.prisma.order.groupBy({ by: ['isWalkIn'], where: sales, _count: { _all: true } }),
      this.prisma.order.aggregate({
        where: { ...sales, refundedAmount: { gt: 0 } },
        _count: { _all: true },
        _sum: { refundedAmount: true },
      }),
      // What is in flight right now, whatever day it was placed: the window does not apply.
      this.prisma.order.groupBy({
        by: ['status', 'isPickup'],
        where: { status: { in: IN_FLIGHT }, ...depot },
        _count: { _all: true },
      }),
    ]);
    // Collapsed back to one row per status, with the pick-ups also reported on their own.
    const liveByStatus = new Map<string, number>();
    for (const r of live) liveByStatus.set(r.status, (liveByStatus.get(r.status) ?? 0) + r._count._all);
    return {
      window: {
        byStatus: byStatus.map((r) => ({
          status: r.status,
          count: r._count._all,
          revenue: r._sum.total ? r._sum.total.toNumber() : 0,
        })),
        channel: {
          walkIn: channel.find((r) => r.isWalkIn)?._count._all ?? 0,
          app: channel.find((r) => !r.isWalkIn)?._count._all ?? 0,
        },
        refunds: {
          orders: refunds._count._all,
          amount: refunds._sum.refundedAmount ? refunds._sum.refundedAmount.toNumber() : 0,
        },
      },
      live: {
        byStatus: [...liveByStatus].map(([status, count]) => ({ status, count })),
        pickupByStatus: live
          .filter((r) => r.isPickup)
          .map((r) => ({ status: r.status, count: r._count._all })),
      },
    };
  }

  async timeArea(
    range: ReportRange,
    tz: string,
    depotIds?: readonly string[],
  ): Promise<TimeAreaRaw> {
    const conds: Prisma.Sql[] = [NOT_VOID_SQL];
    if (range.from) conds.push(Prisma.sql`"createdAt" >= ${range.from}`);
    if (range.to) conds.push(Prisma.sql`"createdAt" < ${range.to}`);
    // The empty set is a caller with no depots: false, never "everything". Ids cast to uuid for
    // the same reason as the sales series.
    if (depotIds) {
      conds.push(
        depotIds.length === 0
          ? Prisma.sql`false`
          : Prisma.sql`"depotId" IN (${Prisma.join(depotIds.map((id) => Prisma.sql`${id}::uuid`))})`,
      );
    }
    const where = Prisma.join(conds, ' AND ');
    const [heat, areas] = await Promise.all([
      this.prisma.$queryRaw<
        { weekday: number; hour: number; orders: bigint; revenue: Prisma.Decimal | null }[]
      >(Prisma.sql`
        -- The column is a naive timestamp holding UTC: label it UTC, then read it in the business
        -- zone, so an order at 23:30 WIB on a Sunday is Sunday's and not Monday's.
        SELECT EXTRACT(ISODOW FROM "createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${tz})::int AS weekday,
               EXTRACT(HOUR FROM "createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${tz})::int AS hour,
               COUNT(*)::bigint AS orders,
               COALESCE(SUM("total"), 0) AS revenue
        FROM "orders"
        WHERE ${where}
        GROUP BY 1, 2
      `),
      this.prisma.$queryRaw<
        { area: string; orders: bigint; revenue: Prisma.Decimal | null }[]
      >(Prisma.sql`
        SELECT MIN(btrim("city")) AS area,
               COUNT(*)::bigint AS orders,
               COALESCE(SUM("total"), 0) AS revenue
        FROM "orders"
        WHERE ${where} AND btrim("city") <> ''
        GROUP BY lower(btrim("city"))
        ORDER BY orders DESC, area ASC
      `),
    ]);
    return {
      heat: heat.map((r) => ({
        weekday: r.weekday,
        hour: r.hour,
        orders: Number(r.orders),
        revenue: r.revenue ? Number(r.revenue) : 0,
      })),
      areas: areas.map((r) => ({
        area: r.area,
        orders: Number(r.orders),
        revenue: r.revenue ? Number(r.revenue) : 0,
      })),
    };
  }

  async recentActivity(limit: number, depotIds?: readonly string[]): Promise<RecentActivityRow[]> {
    const rows = await this.prisma.order.findMany({
      where: OrderPrismaRepository.depotIn(depotIds),
      select: {
        id: true,
        orderNumber: true,
        status: true,
        total: true,
        isWalkIn: true,
        isPickup: true,
        depotId: true,
        updatedAt: true,
      },
      // `id` breaks a tie, so two orders touched in the same millisecond keep their place.
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
    return rows.map((r) => ({
      id: r.id,
      orderNumber: r.orderNumber,
      status: r.status,
      total: r.total.toNumber(),
      isWalkIn: r.isWalkIn,
      isPickup: r.isPickup,
      depotId: r.depotId,
      updatedAt: r.updatedAt,
    }));
  }

  async shippingByDepot(
    range: ReportRange,
    depotIds?: readonly string[],
  ): Promise<DepotShipping[]> {
    const rows = await this.prisma.order.groupBy({
      by: ['depotId'],
      where: { ...this.reportWhere(range), depotId: this.depotFilter(depotIds) },
      _sum: { deliveryFee: true },
    });
    return rows.map((r) => ({
      depotId: r.depotId as string,
      shippingBilled: r._sum.deliveryFee ? r._sum.deliveryFee.toNumber() : 0,
    }));
  }

  async depotOrderDays(
    range: { from: Date; to: Date },
    depotIds: readonly string[],
    timeZone: string,
  ): Promise<DepotOrderDay[]> {
    if (depotIds.length === 0) return [];
    // `createdAt` is a naive timestamp holding UTC: tag it UTC, then read it in the zone for the day key.
    const rows = await this.prisma.$queryRaw<{ depotId: string; day: string; firstAt: Date; lastAt: Date }[]>(Prisma.sql`
      SELECT "depotId",
             to_char("createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${timeZone}, 'YYYY-MM-DD') AS "day",
             MIN("createdAt") AS "firstAt",
             MAX("createdAt") AS "lastAt"
      FROM "orders"
      WHERE "depotId" = ANY(${[...depotIds]}::uuid[])
        AND "createdAt" >= (${range.from.toISOString()}::timestamptz AT TIME ZONE 'UTC')
        AND "createdAt" < (${range.to.toISOString()}::timestamptz AT TIME ZONE 'UTC')
        AND "status" NOT IN (${Prisma.join(VOID_LIKE.map((s) => Prisma.sql`${s}::"OrderStatus"`))})
      GROUP BY 1, 2
      ORDER BY 1, 2
    `);
    return rows.map((r) => ({ depotId: r.depotId, day: r.day, firstAt: r.firstAt.toISOString(), lastAt: r.lastAt.toISOString() }));
  }

  async depotSalesSummary(
    range: { from: Date; to: Date },
    depotIds: readonly string[],
  ): Promise<DepotSalesSummary[]> {
    if (depotIds.length === 0) return [];
    const depotId = { in: [...depotIds] };
    const [sales, byStatus] = await Promise.all([
      this.prisma.order.groupBy({
        by: ['depotId', 'isWalkIn'],
        where: { ...this.reportWhere(range), depotId },
        _count: { _all: true },
        _sum: { total: true, deliveryFee: true },
      }),
      this.prisma.order.groupBy({
        by: ['depotId', 'status'],
        where: { createdAt: { gte: range.from, lt: range.to }, depotId },
        _count: { _all: true },
      }),
    ]);
    const out = new Map<string, DepotSalesSummary>();
    const row = (id: string): DepotSalesSummary => {
      let r = out.get(id);
      if (!r) {
        r = {
          depotId: id,
          orders: 0,
          revenueIdr: 0,
          shippingIdr: 0,
          appOrders: 0,
          appRevenueIdr: 0,
          counterOrders: 0,
          counterRevenueIdr: 0,
          cancelledOrders: 0,
          deliveredOrders: 0,
        };
        out.set(id, r);
      }
      return r;
    };
    for (const g of sales) {
      const r = row(g.depotId as string);
      const total = g._sum.total ? g._sum.total.toNumber() : 0;
      r.orders += g._count._all;
      r.revenueIdr += total;
      r.shippingIdr += g._sum.deliveryFee ? g._sum.deliveryFee.toNumber() : 0;
      if (g.isWalkIn) {
        r.counterOrders += g._count._all;
        r.counterRevenueIdr += total;
      } else {
        r.appOrders += g._count._all;
        r.appRevenueIdr += total;
      }
    }
    for (const g of byStatus) {
      const r = row(g.depotId as string);
      if (g.status === DbOrderStatus.CANCELLED) r.cancelledOrders += g._count._all;
      if (g.status === DbOrderStatus.DELIVERED || g.status === DbOrderStatus.COMPLETED) {
        r.deliveredOrders += g._count._all;
      }
    }
    return [...out.values()];
  }

  async refundsByDepot(range: ReportRange, depotIds?: readonly string[]): Promise<DepotRefund[]> {
    // Unlike the other by-depot reports, refunds must NOT exclude CANCELLED orders:
    // an online-paid order that gets cancelled is precisely what triggers a refund
    // (BR-refund). Window on the order's createdAt to match the sibling lines.
    const createdAt = {
      ...(range.from ? { gte: range.from } : {}),
      ...(range.to ? { lt: range.to } : {}),
    };
    const rows = await this.prisma.order.groupBy({
      by: ['depotId'],
      where: {
        depotId: this.depotFilter(depotIds),
        refundedAmount: { not: null },
        ...(range.from || range.to ? { createdAt } : {}),
      },
      _sum: { refundedAmount: true },
    });
    return rows.map((r) => ({
      depotId: r.depotId as string,
      refunded: r._sum.refundedAmount ? r._sum.refundedAmount.toNumber() : 0,
    }));
  }

  async refundedOnSales(depotId: string, range: { from: Date; to: Date }): Promise<number> {
    const agg = await this.prisma.order.aggregate({
      where: {
        depotId,
        status: { notIn: VOID_LIKE },
        createdAt: { gte: range.from, lt: range.to },
        refundedAmount: { gt: 0 },
      },
      _sum: { refundedAmount: true },
    });
    return agg._sum.refundedAmount ? Math.round(agg._sum.refundedAmount.toNumber()) : 0;
  }

  async voidWalkIn(
    id: string,
    reason: string,
    changedBy: string,
    at: Date,
    outbox: OutboxWrite[] = [],
  ): Promise<OrderRecord> {
    // One transaction: the status, its history and what the void now owes land together.
    await this.prisma.$transaction(async (tx) => {
      // Guarded on COMPLETED in the WHERE, not just in the service: two cashiers hitting void
      // on the same sale would otherwise both restock it. The second update matches no row.
      const { count } = await tx.order.updateMany({
        where: { id, status: DbOrderStatus.COMPLETED, isWalkIn: true },
        // B3: `statusChangedAt` here too. A void is a status transition that does not go
        // through `applyStatus`, and a column that only SOME transitions write is worse than
        // no column — it reads as fresh for exactly the rows it never touched.
        data: { status: DbOrderStatus.VOIDED, statusChangedAt: at, voidedAt: at, voidReason: reason },
      });
      if (count === 0) {
        throw new OrderAlreadyVoidedError();
      }
      const transitionId = newTransitionId();
      await tx.orderStatusHistory.create({
        data: { id: transitionId, orderId: id, status: DbOrderStatus.VOIDED, changedBy, note: reason },
      });
      for (const m of outbox) await tx.outboxMessage.create({ data: m });
      // HD-17B: a void is a transition that skips applyStatus, so it raises its own event.
      const facts = await tx.order.findUnique({ where: { id }, select: { depotId: true, isWalkIn: true } });
      const event = orderStatusChangedEvent(
        { id, depotId: facts?.depotId ?? null, isWalkIn: facts?.isWalkIn ?? true },
        OrderStatus.COMPLETED,
        OrderStatus.VOIDED,
        transitionId,
        at,
      );
      await tx.webhookEventOutbox.create({
        data: { ...event, payload: event.payload as Prisma.InputJsonValue },
      });
    });
    const row = await this.prisma.order.findUnique({ where: { id }, include: INCLUDE });
    return this.toRecord(row!);
  }

  async recordRefund(orderId: string, amount: number): Promise<number> {
    // ONE statement: the old total is read under the row lock and replaced in the same step, so two
    // identical concurrent notices cannot both see "before = 0" and both tell the customer. Only
    // raises: a late or retried notice matches no row and changes nothing.
    const rows = await this.prisma.$queryRaw<{ before: Prisma.Decimal | null }[]>(Prisma.sql`
      UPDATE "orders" o SET "refundedAmount" = ${amount}
      FROM (SELECT "id", "refundedAmount" AS before FROM "orders" WHERE "id" = ${orderId}::uuid FOR UPDATE) old
      WHERE o."id" = old."id" AND COALESCE(old.before, 0) < ${amount}
      RETURNING old.before AS before
    `);
    // No row: the total did not rise (already at least this much), so nothing is new.
    return rows.length === 0 ? amount : Number(rows[0]!.before ?? 0);
  }

  async ratingByDepot(range: ReportRange, depotIds?: readonly string[]): Promise<DepotRating[]> {
    // OrderReview has no depotId, so join through the parent order. Range filters
    // the order's createdAt to match every other by-depot report's semantics.
    const conds: Prisma.Sql[] = [Prisma.sql`o."depotId" IS NOT NULL`];
    // The column is uuid and the ids arrive as text: compare as text rather than casting
    // the parameter to ::uuid, which is the mismatch PRM-3 was.
    if (depotIds) conds.push(Prisma.sql`o."depotId"::text = ANY(${[...depotIds]})`);
    if (range.from) conds.push(Prisma.sql`o."createdAt" >= ${range.from}`);
    if (range.to) conds.push(Prisma.sql`o."createdAt" < ${range.to}`);
    const where = Prisma.join(conds, ' AND ');
    const rows = await this.prisma.$queryRaw<
      { depotId: string; rating: number; reviewCount: bigint }[]
    >(Prisma.sql`
      SELECT o."depotId" AS "depotId",
             AVG(r.rating)::float AS rating,
             COUNT(*)::bigint AS "reviewCount"
      FROM "order_reviews" r
      JOIN "orders" o ON o.id = r."orderId"
      WHERE ${where}
      GROUP BY o."depotId"
    `);
    return rows.map((r) => ({
      depotId: r.depotId,
      rating: r.rating,
      reviewCount: Number(r.reviewCount),
    }));
  }

  async depotRatings(depotId: string, range: ReportRange): Promise<DepotRatingsDetail> {
    // OrderReview has no depotId, so join through the parent order and window on the
    // order's createdAt (same semantics as ratingByDepot).
    const conds: Prisma.Sql[] = [Prisma.sql`o."depotId" = ${depotId}::uuid`];
    if (range.from) conds.push(Prisma.sql`o."createdAt" >= ${range.from}`);
    if (range.to) conds.push(Prisma.sql`o."createdAt" < ${range.to}`);
    const where = Prisma.join(conds, ' AND ');
    const [dist, recent] = await Promise.all([
      this.prisma.$queryRaw<{ rating: number; n: bigint }[]>(Prisma.sql`
        SELECT r.rating AS rating, COUNT(*)::bigint AS n
        FROM "order_reviews" r JOIN "orders" o ON o.id = r."orderId"
        WHERE ${where}
        GROUP BY r.rating
      `),
      this.prisma.$queryRaw<
        {
          orderId: string;
          customerId: string;
          customerName: string;
          stars: number;
          comment: string | null;
          createdAt: Date;
        }[]
      >(Prisma.sql`
        SELECT o.id AS "orderId", o."customerId" AS "customerId",
               o."recipientName" AS "customerName", r.rating AS stars,
               r.comment AS comment, r."createdAt" AS "createdAt"
        FROM "order_reviews" r JOIN "orders" o ON o.id = r."orderId"
        WHERE ${where}
        ORDER BY r."createdAt" DESC
        LIMIT 8
      `),
    ]);
    const distribution = { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 };
    let count = 0;
    let sum = 0;
    for (const d of dist) {
      const n = Number(d.n);
      const star = String(d.rating) as keyof typeof distribution;
      if (star in distribution) distribution[star] = n;
      count += n;
      sum += d.rating * n;
    }
    return {
      average: count === 0 ? null : sum / count,
      count,
      distribution,
      recent: recent.map((x) => ({
        orderId: x.orderId,
        customerId: x.customerId,
        customerName: x.customerName,
        stars: Number(x.stars),
        comment: x.comment,
        createdAt: x.createdAt,
      })),
    };
  }

  async revenueByProduct(
    range: ReportRange,
    limit: number,
    depotIds?: readonly string[],
  ): Promise<ProductRevenue[]> {
    // Group the line items whose parent order is non-cancelled & in-window. OrderItem
    // has no category column, so this is a per-PRODUCT breakdown (see ProductRevenue).
    const rows = await this.prisma.orderItem.groupBy({
      by: ['productId', 'productName'],
      where: { order: { ...this.reportWhere(range), ...OrderPrismaRepository.depotIn(depotIds) } },
      _sum: { lineTotal: true },
      _count: { _all: true },
      orderBy: { _sum: { lineTotal: 'desc' } },
      take: limit,
    });
    return rows.map((r) => ({
      productId: r.productId,
      productName: r.productName,
      orderCount: r._count._all,
      revenue: r._sum.lineTotal ? r._sum.lineTotal.toNumber() : 0,
    }));
  }

  async retentionCohort(
    range: ReportRange,
    tz: string,
    depotIds?: readonly string[],
  ): Promise<RetentionCell[]> {
    // An empty set is a caller with no depots: it matches nothing (and `IN ()` is not SQL).
    if (depotIds && depotIds.length === 0) return [];
    // Phone-less walk-ins all share the anonymous sentinel: left in, they count as one
    // customer who "returns" every month. It is no one, so it belongs in no cohort.
    const conds: Prisma.Sql[] = [
      NOT_VOID_SQL,
      Prisma.sql`"customerId" <> ${ANONYMOUS_CUSTOMER_ID}::uuid`,
    ];
    if (range.from) conds.push(Prisma.sql`"createdAt" >= ${range.from}`);
    if (range.to) conds.push(Prisma.sql`"createdAt" < ${range.to}`);
    // Each id cast to uuid, like `salesSeries` above: the column is `@db.Uuid` and a bound
    // string is text, so a bare `IN ($1)` is "operator does not exist: uuid = text".
    if (depotIds) {
      conds.push(
        Prisma.sql`"depotId" IN (${Prisma.join(depotIds.map((id) => Prisma.sql`${id}::uuid`))})`,
      );
    }
    const where = Prisma.join(conds, ' AND ');
    const rows = await this.prisma.$queryRaw<
      { cohort: string; monthIndex: number; customers: bigint }[]
    >(Prisma.sql`
      -- C2: both months are cut in the business zone. Cutting one of them in UTC and the
      -- other locally would file a customer's first order in one month and their first
      -- activity in the next, inventing a month-1 churn that never happened.
      WITH first_order AS (
        SELECT "customerId",
               date_trunc('month', MIN("createdAt") AT TIME ZONE 'UTC' AT TIME ZONE ${tz}) AS cohort
        FROM "orders" WHERE ${where} GROUP BY "customerId"
      ),
      activity AS (
        SELECT DISTINCT "customerId",
               date_trunc('month', "createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${tz}) AS active_month
        FROM "orders" WHERE ${where}
      )
      SELECT to_char(f.cohort, 'YYYY-MM') AS cohort,
             ((EXTRACT(YEAR FROM a.active_month) - EXTRACT(YEAR FROM f.cohort)) * 12
              + (EXTRACT(MONTH FROM a.active_month) - EXTRACT(MONTH FROM f.cohort)))::int
               AS "monthIndex",
             COUNT(DISTINCT f."customerId")::bigint AS customers
      FROM first_order f
      JOIN activity a ON a."customerId" = f."customerId"
      GROUP BY 1, 2
      ORDER BY 1, 2
    `);
    return rows.map((r) => ({
      cohort: r.cohort,
      monthIndex: Number(r.monthIndex),
      customers: Number(r.customers),
    }));
  }

  async customerLifetime(customerId: string): Promise<CustomerLifetime> {
    const agg = await this.prisma.order.aggregate({
      where: { customerId, status: { notIn: VOID_LIKE } },
      _sum: { total: true },
      _count: { _all: true },
      _min: { createdAt: true },
      _max: { createdAt: true },
    });
    return {
      orderCount: agg._count._all,
      revenue: agg._sum.total ? agg._sum.total.toNumber() : 0,
      firstOrderAt: agg._min.createdAt,
      lastOrderAt: agg._max.createdAt,
    };
  }

  async depotCustomerAggregates(depotId: string): Promise<DepotCustomerAggregate[]> {
    /*
     * One aggregate row per customer who has ordered at this depot (CANCELLED excluded).
     *
     * §I: the anonymous sentinel is excluded HERE, not in the caller. Every counter sale
     * with no phone shares `ANONYMOUS_CUSTOMER_ID`, so it grouped into one row with the
     * order count of the whole depot's walk-in trade — and `getCrmDashboard` iterates these
     * rows directly, which is how "Pelanggan walk-in / -" was being counted as a single,
     * very loyal, repeat customer in the segment totals.
     */
    const grouped = await this.prisma.order.groupBy({
      by: ['customerId'],
      where: {
        depotId,
        status: { notIn: VOID_LIKE },
        customerId: { not: ANONYMOUS_CUSTOMER_ID },
      },
      _count: { _all: true },
      _sum: { total: true },
      _min: { createdAt: true },
      _max: { createdAt: true },
    });
    if (grouped.length === 0) return [];
    // Latest order per customer for the name/phone WA-follow-up snapshot — see
    // latestContactPerCustomer for why this is DISTINCT ON and not Prisma's `distinct`.
    const ids = grouped.map((g) => g.customerId);
    const contacts = await this.latestContactPerCustomer(ids, depotId);
    const contactBy = new Map(contacts.map((c) => [c.customerId, c]));
    return grouped.map((g) => ({
      customerId: g.customerId,
      name: contactBy.get(g.customerId)?.recipientName ?? null,
      phone: contactBy.get(g.customerId)?.phone ?? null,
      orderCount: g._count._all,
      totalSpent: g._sum.total ? g._sum.total.toNumber() : 0,
      firstOrderAt: g._min.createdAt,
      lastOrderAt: g._max.createdAt,
    }));
  }

  async audienceReach(depotId?: string): Promise<number> {
    // The walk-in sentinel is one shared id, not a person, so it is not part of any reach.
    const conds: Prisma.Sql[] = [
      NOT_VOID_SQL,
      Prisma.sql`"customerId" <> ${ANONYMOUS_CUSTOMER_ID}::uuid`,
    ];
    if (depotId) conds.push(Prisma.sql`"depotId" = ${depotId}::uuid`);
    const rows = await this.prisma.$queryRaw<{ count: bigint }[]>(Prisma.sql`
      SELECT COUNT(DISTINCT "customerId")::bigint AS count
      FROM "orders"
      WHERE ${Prisma.join(conds, ' AND ')}
    `);
    return Number(rows[0]?.count ?? 0);
  }

  /**
   * Every depot report is built from this, and it used to be one unbounded `findMany`
   * with the full item/history include — the cost of a report was whatever that depot
   * had ever sold (audit H-46).
   *
   * It still returns the whole window, because a report over part of a month is wrong,
   * not slower. What changed is how: a keyset walk in fixed pages, so peak memory is one
   * page rather than the result set, and a hard ceiling that REFUSES instead of quietly
   * returning a partial month.
   */
  async ordersForCustomers(customerIds: string[], range: ReportRange): Promise<OrderRecord[]> {
    // An empty set would make `in: []` match nothing, but asking the database that at all
    // is a round trip for an answer the caller already has.
    if (customerIds.length === 0) return [];
    const createdAt = {
      ...(range.from ? { gte: range.from } : {}),
      ...(range.to ? { lt: range.to } : {}),
    };
    const where = {
      customerId: { in: customerIds },
      ...(range.from || range.to ? { createdAt } : {}),
    };

    const rows = await readAllPages(
      ({ take, cursor }) =>
        this.prisma.order.findMany({
          where,
          include: INCLUDE_NO_HISTORY,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        }),
      // The same ceiling `ordersForDepot` carries. A wider predicate must not come with a
      // weaker bound — that is how a report query becomes an unbounded scan by accident.
      {
        pageSize: REPORT_PAGE_SIZE,
        max: MAX_REPORT_ORDERS,
        onOverflow: () => {
          throw new ReportRangeTooLargeError(MAX_REPORT_ORDERS);
        },
      },
    );
    return rows.map((row) => this.toRecord(row));
  }

  async ordersForDepot(depotId: string, range: ReportRange): Promise<OrderRecord[]> {
    const createdAt = {
      ...(range.from ? { gte: range.from } : {}),
      ...(range.to ? { lt: range.to } : {}),
    };
    const where = { depotId, ...(range.from || range.to ? { createdAt } : {}) };

    const rows = await readAllPages(
      ({ take, cursor }) =>
        this.prisma.order.findMany({
          where,
          include: INCLUDE_NO_HISTORY,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        }),
      {
        pageSize: REPORT_PAGE_SIZE,
        max: MAX_REPORT_ORDERS,
        onOverflow: () => {
          throw new ReportRangeTooLargeError(MAX_REPORT_ORDERS);
        },
      },
    );
    return rows.map((r) => this.toRecord(r));
  }

  async cashierSalesForDepot(depotId: string, range: ReportRange): Promise<CashierSales[]> {
    const rows = await this.prisma.order.groupBy({
      by: ['cashierId', 'cashierLabel'],
      where: { ...this.reportWhere(range), depotId, isWalkIn: true },
      _sum: { total: true },
      _count: { _all: true },
      orderBy: { _sum: { total: 'desc' } },
    });
    return rows.map((r) => ({
      cashierId: r.cashierId,
      cashierLabel: r.cashierLabel,
      orderCount: r._count._all,
      revenue: r._sum.total ? r._sum.total.toNumber() : 0,
    }));
  }

  /**
   * #27. Not a `groupBy`: the bucket a sale falls into depends on `emptiesReturned` against
   * the gallon count on ITS OWN items, a per-row comparison Prisma cannot express as an
   * aggregate. Only the two columns a classification needs are selected, so this stays a
   * narrow read rather than `ordersForDepot` (full `OrderRecord`, every field, every item
   * column) run through a filter.
   */
  async counterNotesFor(orderIds: readonly string[]): Promise<Map<string, string>> {
    if (orderIds.length === 0) return new Map();
    const rows = await this.prisma.order.findMany({
      where: { id: { in: [...orderIds] }, counterNote: { not: null } },
      select: { id: true, counterNote: true },
    });
    return new Map(rows.map((r) => [r.id, r.counterNote as string]));
  }

  async emptiesReturnedFor(orderId: string): Promise<number | null> {
    const row = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { emptiesReturned: true },
    });
    return row?.emptiesReturned ?? null;
  }

  async firstTimeBuyersByCashier(
    depotId: string,
    range: ReportRange,
  ): Promise<CashierFirstBuyers[]> {
    const createdAt = {
      ...(range.from ? { gte: range.from } : {}),
      ...(range.to ? { lt: range.to } : {}),
    };
    // W7: cancelled and voided sales both gave the goods and the money back, so neither uses up
    // the cashier's quota (sell, void, sell again used to count twice).
    const sales = await this.prisma.order.findMany({
      where: {
        isWalkIn: true,
        depotId,
        cashierId: { not: null },
        customerId: { not: ANONYMOUS_CUSTOMER_ID },
        status: { notIn: VOID_LIKE },
        ...(range.from || range.to ? { createdAt } : {}),
      },
      select: { cashierId: true, customerId: true, createdAt: true },
      take: FIRST_BUYER_SCAN_LIMIT,
    });
    if (sales.length === 0) return [];
    const earliest = await this.prisma.order.groupBy({
      by: ['customerId'],
      where: {
        customerId: { in: [...new Set(sales.map((s) => s.customerId))] },
        status: { notIn: VOID_LIKE },
      },
      _min: { createdAt: true },
    });
    const firstValid = new Map(earliest.map((e) => [e.customerId, e._min.createdAt]));
    const byCashier = new Map<string, number>();
    for (const sale of sales) {
      const first = firstValid.get(sale.customerId);
      // Nothing valid before THIS sale: the earliest valid order is this one, or later, or none.
      if (first && first < sale.createdAt) continue;
      const id = sale.cashierId as string;
      byCashier.set(id, (byCashier.get(id) ?? 0) + 1);
    }
    return [...byCashier].map(([cashierId, count]) => ({ cashierId, count }));
  }

  async refillSplitForDepot(depotId: string, range: ReportRange): Promise<RefillSplit> {
    const rows = await this.prisma.order.findMany({
      where: { ...this.reportWhere(range), depotId, isWalkIn: true },
      select: {
        emptiesReturned: true,
        items: { where: { isGallon: true }, select: { isGallon: true, quantity: true } },
      },
    });
    const split: RefillSplit = { refill: 0, partial: 0, beli: 0, notAsked: 0 };
    for (const row of rows) {
      const gallons = galonQuantity(row.items);
      // A sale with no galon line has nothing to classify — not a galon sale at all.
      if (gallons === 0) continue;
      if (row.emptiesReturned === null) {
        split.notAsked += 1;
      } else if (row.emptiesReturned >= gallons) {
        split.refill += 1;
      } else if (row.emptiesReturned > 0) {
        split.partial += 1;
      } else {
        split.beli += 1;
      }
    }
    return split;
  }

  /**
   * The predicates behind both segment reads. They are two queries — a count must not
   * materialise ids, an id list must not be re-counted — but they are ONE segment, and a
   * campaign sized by the count then broadcast to the ids is exactly where a silent
   * disagreement would show up as customers who never got the message.
   *
   * Depot scopes WHERE (so frequency/recency are computed over that depot's orders);
   * frequency/recency are HAVING predicates over the per-customer aggregate.
   */
  private segmentPredicates(conditions: SegmentConditions): {
    where: Prisma.Sql;
    having: Prisma.Sql;
  } {
    // ORD-20: the shared anonymous customer is every phone-less counter sale at once, so it
    // grouped into a single "customer" with hundreds of orders and sat in every segment.
    const where: Prisma.Sql[] = [
      NOT_VOID_SQL,
      Prisma.sql`"customerId" <> ${ANONYMOUS_CUSTOMER_ID}::uuid`,
    ];
    if (conditions.depotId) where.push(Prisma.sql`"depotId" = ${conditions.depotId}::uuid`);
    const having: Prisma.Sql[] = [];
    if (conditions.minOrders != null) having.push(Prisma.sql`COUNT(*) >= ${conditions.minOrders}`);
    if (conditions.recencyCutoff)
      having.push(Prisma.sql`MAX("createdAt") >= ${conditions.recencyCutoff}`);
    if (conditions.lapsedCutoff)
      having.push(Prisma.sql`MAX("createdAt") < ${conditions.lapsedCutoff}`);
    if (conditions.firstOrderCutoff)
      having.push(Prisma.sql`MIN("createdAt") >= ${conditions.firstOrderCutoff}`);
    return {
      where: Prisma.join(where, ' AND '),
      having: having.length ? Prisma.sql`HAVING ${Prisma.join(having, ' AND ')}` : Prisma.empty,
    };
  }

  async segmentEstimate(conditions: SegmentConditions): Promise<number> {
    const { where, having } = this.segmentPredicates(conditions);
    const rows = await this.prisma.$queryRaw<{ count: bigint }[]>(Prisma.sql`
      SELECT COUNT(*)::bigint AS count FROM (
        SELECT "customerId"
        FROM "orders"
        WHERE ${where}
        GROUP BY "customerId"
        ${having}
      ) t
    `);
    return Number(rows[0]?.count ?? 0);
  }

  async segmentCustomerIds(conditions: SegmentConditions, limit: number): Promise<string[]> {
    const { where, having } = this.segmentPredicates(conditions);
    // Ordered by id so the page is stable, and LIMITed so one segment can never return a
    // whole customer base in a single response. The caller decides what a full page means.
    const rows = await this.prisma.$queryRaw<{ customerId: string }[]>(Prisma.sql`
      SELECT "customerId"
      FROM "orders"
      WHERE ${where}
      GROUP BY "customerId"
      ${having}
      ORDER BY "customerId"
      LIMIT ${limit}
    `);
    return rows.map((r) => r.customerId);
  }

  async ordersForTable(range: ReportRange, limit: number): Promise<OrderTableRow[]> {
    const createdAt = {
      ...(range.from ? { gte: range.from } : {}),
      ...(range.to ? { lt: range.to } : {}),
    };
    const rows = await this.prisma.order.findMany({
      where: range.from || range.to ? { createdAt } : {},
      select: {
        id: true,
        orderNumber: true,
        createdAt: true,
        status: true,
        depotId: true,
        customerId: true,
        driverName: true,
        isWalkIn: true,
        isPickup: true,
        subtotal: true,
        discount: true,
        deliveryFee: true,
        total: true,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
    return rows.map((r) => ({
      ...r,
      status: r.status as unknown as OrderStatus,
      subtotal: r.subtotal.toNumber(),
      discount: r.discount.toNumber(),
      deliveryFee: r.deliveryFee.toNumber(),
      total: r.total.toNumber(),
    }));
  }

  async newVsRepeatByDepot(range: ReportRange, limit: number): Promise<NewVsRepeatRow[]> {
    const conds: Prisma.Sql[] = [
      NOT_VOID_SQL,
      Prisma.sql`"customerId" <> ${ANONYMOUS_CUSTOMER_ID}::uuid`,
      Prisma.sql`"depotId" IS NOT NULL`,
    ];
    if (range.from) conds.push(Prisma.sql`"createdAt" >= ${range.from}`);
    if (range.to) conds.push(Prisma.sql`"createdAt" < ${range.to}`);
    // "New" = the customer's earliest valid order, anywhere in the network, is inside the
    // window. With no lower bound everyone is new, which is what a from-the-start report means.
    const isNew = range.from ? Prisma.sql`f.first_at >= ${range.from}` : Prisma.sql`TRUE`;
    const rows = await this.prisma.$queryRaw<
      {
        depotId: string;
        newCustomers: bigint;
        repeatCustomers: bigint;
        orders: bigint;
        revenue: Prisma.Decimal | null;
      }[]
    >(Prisma.sql`
      WITH win AS (
        SELECT "depotId", "customerId", COUNT(*) AS orders, SUM("total") AS revenue
        FROM "orders" WHERE ${Prisma.join(conds, ' AND ')}
        GROUP BY "depotId", "customerId"
      ),
      f AS (
        SELECT "customerId", MIN("createdAt") AS first_at
        FROM "orders"
        WHERE "customerId" IN (SELECT "customerId" FROM win) AND ${NOT_VOID_SQL}
        GROUP BY "customerId"
      )
      SELECT w."depotId" AS "depotId",
             COUNT(*) FILTER (WHERE ${isNew})::bigint AS "newCustomers",
             COUNT(*) FILTER (WHERE NOT (${isNew}))::bigint AS "repeatCustomers",
             SUM(w.orders)::bigint AS orders,
             SUM(w.revenue) AS revenue
      FROM win w JOIN f ON f."customerId" = w."customerId"
      GROUP BY w."depotId"
      ORDER BY SUM(w.revenue) DESC, w."depotId"
      LIMIT ${limit}
    `);
    return rows.map((r) => ({
      depotId: r.depotId,
      newCustomers: Number(r.newCustomers),
      repeatCustomers: Number(r.repeatCustomers),
      orders: Number(r.orders),
      revenue: r.revenue ? Number(r.revenue) : 0,
    }));
  }
}
