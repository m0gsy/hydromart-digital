import { randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import { SettingRow, SettingsCache, localDayKey } from '@hydromart/platform';

import { OrderConfigService } from '../../src/config/order-config.service';
import { SettingsRepository } from '../../src/application/ports/settings.repository';
import { OrderStatus } from '../../src/domain/order-status';
import { PriceAdjustType, galonQuantity } from '../../src/domain/pricing';
import { CartItemRecord, CartRepository } from '../../src/application/ports/cart.repository';
import {
  CashierFirstBuyers,
  CashierSales,
  CreateOrderData,
  CreateReviewData,
  CustomerLifetime,
  DepotCustomerAggregate,
  CustomerSales,
  DepotSales,
  DepotRating,
  DepotRatingsDetail,
  DepotOrderDay,
  DepotRefund,
  DepotSalesSummary,
  DepotShipping,
  OrderQuery,
  NewVsRepeatRow,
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
  DeliveryAddressSnapshot,
  StatusSummaryRaw,
  TimeAreaRaw,
  RecentActivityRow,
} from '../../src/application/ports/order.repository';
import { ANONYMOUS_CUSTOMER_ID } from '../../src/domain/anonymous';
import {
  CreateSubscriptionData,
  SubscriptionNetworkSummary,
  SubscriptionRecord,
  SubscriptionRepository,
  SubscriptionStatus,
} from '../../src/application/ports/subscription.repository';
import {
  CatalogProduct,
  ProductCatalogPort,
} from '../../src/application/ports/product-catalog.port';
import {
  DepotContact,
  DepotDirectoryPort,
  DepotGallonReturns,
  DepotLocation,
  DepotOwnerShare,
  DepotOwnership,
} from '../../src/application/ports/depot-directory.port';
import {
  FranchiseRevenuePort,
  OrderRevenueEvent,
  RevenuePostResult,
} from '../../src/application/ports/franchise-revenue.port';
import {
  GallonIssueEvent,
  GallonIssuePort,
  GallonVoidEvent,
} from '../../src/application/ports/gallon-issue.port';
import { DepotPrice, DepotPricingPort } from '../../src/application/ports/depot-pricing.port';
import { CashierShiftPort, OpenShift } from '../../src/application/ports/cashier-shift.port';
import { PaymentReversalPort } from '../../src/application/ports/payment-reversal.port';
import {
  OrderPaymentRow,
  PaymentsOfOrdersPort,
} from '../../src/application/ports/outreach-lookups.port';
import {
  LoyaltyCoordinationPort,
  PointsAward,
} from '../../src/application/ports/loyalty-coordination.port';
import { ReferralCoordinationPort } from '../../src/application/ports/referral-coordination.port';
import { RecommendationCoordinationPort } from '../../src/application/ports/recommendation-coordination.port';
import { ForecastCoordinationPort } from '../../src/application/ports/forecast-coordination.port';
import { MembershipPort, MembershipRate } from '../../src/application/ports/membership.port';
import {
  ResellerDiscount,
  ResellerLookup,
  ResellerDiscountPort,
} from '../../src/application/ports/reseller-discount.port';
import { CustomerDirectoryPort } from '../../src/application/ports/customer-directory.port';
import { NotificationPort } from '../../src/application/ports/notification.port';
import { PromoPort, VoucherChannel, VoucherLine } from '../../src/application/ports/promo.port';
import {
  AutoApplyApplyInput,
  AutoApplyCartLine,
  AutoApplyChannel,
  AutoApplyQuoteResult,
  PromoAutoApplyPort,
} from '../../src/application/ports/promo-auto-apply.port';
import { InventoryPort, SoldLine } from '../../src/application/ports/inventory.port';
import {
  OutboxMessageRecord,
  OutboxRepository,
  OutboxStatus,
  OutboxWrite,
  OWED_BY_UNDONE_ORDER,
} from '../../src/application/ports/outbox.repository';
import { OutboxService } from '../../src/application/services/outbox.service';
import { CartService } from '../../src/application/services/cart.service';
import {
  DuplicateCheckoutError,
  OrderAlreadyVoidedError,
  StaleOrderStatusError,
  VoucherRejectedError,
} from '../../src/domain/errors';

let seq = 0;
const nextDate = (): Date => new Date(1_800_000_000_000 + (seq += 1) * 1000);

export class InMemoryCartRepository implements CartRepository {
  rows: CartItemRecord[] = [];

  async findByCustomer(customerId: string): Promise<CartItemRecord[]> {
    return this.rows
      .filter((r) => r.customerId === customerId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }
  async findItem(customerId: string, productId: string): Promise<CartItemRecord | null> {
    return this.rows.find((r) => r.customerId === customerId && r.productId === productId) ?? null;
  }
  async upsert(customerId: string, productId: string, quantity: number): Promise<CartItemRecord> {
    const existing = this.rows.find(
      (r) => r.customerId === customerId && r.productId === productId,
    );
    if (existing) {
      existing.quantity = quantity;
      existing.updatedAt = nextDate();
      return { ...existing };
    }
    const now = nextDate();
    const rec: CartItemRecord = {
      id: randomUUID(),
      customerId,
      productId,
      quantity,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.push(rec);
    return { ...rec };
  }
  async remove(customerId: string, productId: string): Promise<void> {
    this.rows = this.rows.filter(
      (r) => !(r.customerId === customerId && r.productId === productId),
    );
  }
  async clear(customerId: string): Promise<void> {
    this.rows = this.rows.filter((r) => r.customerId !== customerId);
  }
}

export class InMemoryOrderRepository implements OrderRepository {
  /** ORD-08: the fake sums nothing unless a test stubs it; real refunds are a Prisma concern. */
  async refundedOnSales(): Promise<number> {
    return 0;
  }
  async findCountingIds(ids: readonly string[]): Promise<string[]> {
    return this.rows
      .filter((o) => ids.includes(o.id) && o.status !== 'CANCELLED' && o.status !== 'VOIDED')
      .map((o) => o.id);
  }

  rows: OrderRecord[] = [];
  /** Cashier notes by order id: kept apart from `rows` because they are not on the record. */
  counterNotes = new Map<string, string>();
  /**
   * The outbox the real repository writes to in the SAME transaction as the order (H-10).
   * Wired in by the tests so an order can never appear here without its effects being owed.
   */
  outbox: InMemoryOutboxRepository | null = null;
  reviews: OrderReviewRecord[] = [];
  refunds = new Map<string, number>();
  /** Stands in for the `orders_customerId_idempotencyKey_key` unique index: `cust\0key` -> orderId. */
  private readonly byIdempotencyKey = new Map<string, string>();

  /** Mirrors the Postgres sequence: strictly increasing, never repeated (H-12). */
  private orderSeq = 1_000_000;

  async nextOrderSequence(): Promise<number> {
    this.orderSeq += 1;
    return this.orderSeq;
  }

  async findReorderReminderTargets(
    cutoff: Date,
    limit: number,
  ): Promise<{ customerId: string; phone: string; recipientName: string }[]> {
    const latestByCustomer = new Map<string, OrderRecord>();
    for (const r of this.rows) {
      const cur = latestByCustomer.get(r.customerId);
      if (!cur || r.createdAt > cur.createdAt) latestByCustomer.set(r.customerId, r);
    }
    return [...latestByCustomer.values()]
      .filter((r) => r.createdAt < cutoff)
      .slice(0, limit)
      .map((r) => ({ customerId: r.customerId, phone: r.phone, recipientName: r.recipientName }));
  }

  /** orderId -> when the customer was asked; mirrors the nullable `reviewRequestedAt` column. */
  reviewRequestedAt = new Map<string, Date>();

  async findReviewRequestTargets(
    settledBefore: Date,
    notBefore: Date,
    limit: number,
  ): Promise<ReviewRequestTarget[]> {
    return this.rows
      .filter(
        (r) =>
          (r.status === OrderStatus.DELIVERED || r.status === OrderStatus.COMPLETED) &&
          r.statusChangedAt <= settledBefore &&
          r.statusChangedAt > notBefore &&
          !this.reviewRequestedAt.has(r.id) &&
          !r.reviewed &&
          !r.isWalkIn &&
          r.customerId !== ANONYMOUS_CUSTOMER_ID,
      )
      .sort((a, b) => a.statusChangedAt.getTime() - b.statusChangedAt.getTime())
      .slice(0, limit)
      .map((r) => ({
        orderId: r.id,
        orderNumber: r.orderNumber,
        customerId: r.customerId,
        phone: r.phone,
        recipientName: r.recipientName,
      }));
  }

  async claimReviewRequest(orderId: string, at: Date): Promise<boolean> {
    if (this.reviewRequestedAt.has(orderId)) return false;
    this.reviewRequestedAt.set(orderId, at);
    return true;
  }

  async createReview(data: CreateReviewData): Promise<OrderReviewRecord> {
    const rec: OrderReviewRecord = { ...data, id: randomUUID(), createdAt: nextDate() };
    this.reviews.push(rec);
    const row = this.rows.find((r) => r.id === data.orderId);
    if (row) row.reviewed = true;
    return structuredClone(rec);
  }
  async findReviewByOrderId(orderId: string): Promise<OrderReviewRecord | null> {
    const r = this.reviews.find((x) => x.orderId === orderId);
    return r ? structuredClone(r) : null;
  }
  async avgRatingForOrders(orderIds: string[]): Promise<RatingSummary> {
    const mine = this.reviews.filter((r) => orderIds.includes(r.orderId));
    if (mine.length === 0) return { average: null, count: 0 };
    return {
      average: mine.reduce((s, r) => s + r.rating, 0) / mine.length,
      count: mine.length,
    };
  }

  async create(data: CreateOrderData): Promise<OrderRecord> {
    // `outbox` is consumed below and must not land on the record — the real repository
    // destructures it out the same way.
    // `counterNote` is kept off the record, as the real repository does: it is read back only
    // through `counterNotesFor`, so a test cannot pass by leaning on it being on the order.
    const { items, outbox, counterNote, ...rest } = data;
    const now = nextDate();
    const opening = rest.status ?? OrderStatus.CREATED;
    // The unique index is the whole of B-13's in-flight guard, so the fake has to have it
    // too — without this the concurrency test would pass against a repository that lets
    // both writes through, which is exactly the bug.
    const dupeKey = rest.idempotencyKey ? `${rest.customerId}\0${rest.idempotencyKey}` : null;
    if (dupeKey && this.byIdempotencyKey.has(dupeKey)) {
      throw new DuplicateCheckoutError();
    }
    const rec: OrderRecord = {
      ...rest,
      id: rest.id ?? randomUUID(),
      status: opening,
      items: items.map((i) => ({ ...i, id: randomUUID() })),
      history: [{ status: opening, changedBy: null, note: null, createdAt: now }],
      deliveryWindow: rest.deliveryWindow ?? null,
      scheduledFor: rest.scheduledFor ?? null,
      taxAmount: rest.taxAmount ?? 0,
      taxPercent: rest.taxPercent ?? null,
      isWalkIn: rest.isWalkIn ?? false,
      isPickup: rest.isPickup ?? false,
      waPaymentMethod: rest.waPaymentMethod ?? null,
      voidedAt: null,
      voidReason: null,
      subscriptionId: rest.subscriptionId ?? null,
      driverName: null,
      driverId: null,
      driverPhone: null,
      estimatedArrivalAt: null,
      reviewed: false,
      // A fake that never moves this cannot model what it is for: `updatedAt` moves for a
      // note edit or a payment write, so "waiting since" and "written since" are different
      // clocks and only one of them answers a courier's question.
      statusChangedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.push(rec);
    if (counterNote) this.counterNotes.set(rec.id, counterNote);
    if (dupeKey) this.byIdempotencyKey.set(dupeKey, rec.id);
    if (outbox?.length) {
      this.outbox?.enqueue(outbox.map((m) => ({ ...m, orderId: rec.id })));
    }
    return structuredClone(rec);
  }
  async findByTrackingToken(token: string): Promise<PublicTrackingRecord | null> {
    const row = this.rows.find((r) => r.trackingToken === token);
    if (!row) return null;
    return {
      orderNumber: row.orderNumber,
      status: row.status,
      city: row.city,
      driverFirstName: row.driverName ? row.driverName.split(' ')[0] : null,
      estimatedArrivalAt: row.estimatedArrivalAt,
      statusHistory: row.history.map((h) => ({ status: h.status, changedAt: h.createdAt })),
    };
  }
  async findTrackingSubject(token: string): Promise<TrackingSubject | null> {
    const row = this.rows.find((r) => r.trackingToken === token);
    if (!row) return null;
    return {
      orderId: row.id,
      customerId: row.customerId,
      depotId: row.depotId,
      status: row.status,
      waPaymentMethod: row.waPaymentMethod ?? null,
      total: row.total,
    };
  }

  async findById(id: string): Promise<OrderRecord | null> {
    const row = this.rows.find((r) => r.id === id);
    return row ? structuredClone(row) : null;
  }

  async changeAddressIf(
    id: string,
    depotId: string,
    status: OrderStatus,
    address: DeliveryAddressSnapshot,
    changedBy: string,
    note: string,
  ): Promise<OrderRecord> {
    const row = this.rows.find((r) => r.id === id && r.depotId === depotId && r.status === status);
    if (!row) throw new StaleOrderStatusError();
    Object.assign(row, address, { updatedAt: nextDate() });
    row.history.push({ status, changedBy, note, createdAt: nextDate() } as never);
    return structuredClone(row);
  }

  async rescheduleSlot(
    id: string,
    scheduledFor: Date,
    deliveryWindow: string,
    allowedStatuses: OrderStatus[],
  ): Promise<OrderRecord> {
    const row = this.rows.find((r) => r.id === id && allowedStatuses.includes(r.status));
    if (!row) throw new StaleOrderStatusError();
    row.scheduledFor = scheduledFor;
    row.deliveryWindow = deliveryWindow;
    row.updatedAt = nextDate();
    return structuredClone(row);
  }
  async findByIdempotencyKey(
    customerId: string,
    idempotencyKey: string,
  ): Promise<OrderRecord | null> {
    const id = this.byIdempotencyKey.get(`${customerId}\0${idempotencyKey}`);
    return id ? this.findById(id) : null;
  }
  async findByCashierIdempotencyKey(
    cashierId: string,
    idempotencyKey: string,
  ): Promise<OrderRecord | null> {
    type Keyed = OrderRecord & { idempotencyKey?: string | null };
    const row = this.rows.find(
      (r) => r.isWalkIn && r.cashierId === cashierId && (r as Keyed).idempotencyKey === idempotencyKey,
    );
    return row ? structuredClone(row) : null;
  }
  async assignDepotIf(
    id: string,
    expectedDepotId: string | null,
    allowedStatuses: OrderStatus[] | null,
    depotId: string,
  ): Promise<OrderRecord | null> {
    const row = this.rows.find((r) => r.id === id)!;
    if ((row.depotId ?? null) !== expectedDepotId) return null;
    if (allowedStatuses && !allowedStatuses.includes(row.status)) return null;
    row.depotId = depotId;
    return structuredClone(row);
  }
  async findOrderValues(orderIds: string[]): Promise<OrderValue[]> {
    return this.rows
      .filter((row) => orderIds.includes(row.id))
      .map((row) => ({
        orderId: row.id,
        // PAY-4: whose order it is, so payment-service can refuse somebody else's.
        customerId: row.customerId ?? null,
        orderNumber: row.orderNumber,
        totalIdr: row.total,
        depotId: row.depotId ?? null,
        // CA-2-34: payment-service reads this to refuse a rejection on a cancelled order.
        status: row.status,
      }));
  }
  async sumDepotSales(depotId: string, from: Date, to: Date): Promise<number> {
    return this.rows
      .filter(
        (r) => r.depotId === depotId && (r.status === 'DELIVERED' || r.status === 'COMPLETED'),
      )
      .filter((r) => r.createdAt >= from && r.createdAt < to)
      .reduce((t, r) => t + Math.round(r.total), 0);
  }
  async completedEarlier(
    depotId: string,
    from: Date,
    before: Date,
    exceptOrderId: string,
  ): Promise<boolean> {
    return this.rows.some(
      (r) =>
        r.depotId === depotId &&
        r.status === OrderStatus.COMPLETED &&
        r.total > 0 &&
        r.statusChangedAt >= from &&
        r.statusChangedAt < before &&
        r.id !== exceptOrderId,
    );
  }
  async depotDailyGallons(
    depotId: string,
    from: Date,
    to: Date,
    tz: string,
  ): Promise<{ day: string; gallons: number }[]> {
    const byDay = new Map<string, number>();
    for (const r of this.rows) {
      if (r.depotId !== depotId) continue;
      if (r.status !== 'DELIVERED' && r.status !== 'COMPLETED') continue;
      if (r.createdAt < from || r.createdAt >= to) continue;
      const gallons = r.items.reduce((s, i) => s + (i.isGallon ? i.quantity : 0), 0);
      if (gallons === 0) continue;
      const day = localDayKey(r.createdAt, tz);
      byDay.set(day, (byDay.get(day) ?? 0) + gallons);
    }
    return [...byDay.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([day, gallons]) => ({ day, gallons }));
  }
  async search(
    query: OrderQuery,
  ): Promise<{ items: OrderRecord[]; total: number; nextCursor: string | null }> {
    const all = this.rows
      .filter((r) => !query.customerId || r.customerId === query.customerId)
      .filter((r) => !query.status || r.status === query.status)
      .filter((r) => (query.unrouted ? r.depotId == null : true))
      // Models the repository's opt-in counter-sale predicate (C6); absent = either.
      .filter((r) => (query.isWalkIn === undefined ? true : r.isWalkIn === query.isWalkIn))
      // Models the repository's orderNumber predicate, so a search test cannot pass
      // against a repository that ignores the term (audit F-12).
      .filter((r) =>
        query.orderNumber
          ? r.orderNumber.toLowerCase().includes(query.orderNumber.trim().toLowerCase())
          : true,
      )
      // The repository's createdAt window, half-open (flow 8c-1).
      .filter((r) => !query.from || r.createdAt >= query.from)
      .filter((r) => !query.to || r.createdAt < query.to)
      .filter(
        (r) =>
          query.unrouted ||
          !query.depotIds ||
          (r.depotId != null && query.depotIds.includes(r.depotId)),
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    // Models the real repository: a cursor seeks past that row and ignores `page`.
    const start = query.cursor
      ? all.findIndex((r) => r.id === query.cursor) + 1
      : (query.page - 1) * query.limit;
    const items = all.slice(start, start + query.limit);
    return {
      items: items.map((r) => structuredClone(r)),
      total: all.length,
      nextCursor: items.length === query.limit ? (items[items.length - 1]?.id ?? null) : null,
    };
  }
  async findStaleIn(
    statuses: OrderStatus[],
    before: Date,
    limit = 500,
    exemptSubscriptions = true,
  ): Promise<OrderRecord[]> {
    // Models the real repository: oldest first, capped, and subscription deliveries
    // excluded (D1) — a test that sweeps a backlog has to see what production does.
    return this.rows
      .filter(
        (r) =>
          statuses.includes(r.status) &&
          r.createdAt < before &&
          !(exemptSubscriptions && r.subscriptionId),
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit)
      .map((r) => structuredClone(r));
  }

  async findCompletedPage(
    cursor: string | null,
    limit: number,
  ): Promise<{ orders: OrderRecord[]; nextCursor: string | null }> {
    const sorted = this.rows
      .filter((r) => r.status === OrderStatus.COMPLETED)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    const start = cursor
      ? Math.max(
          0,
          sorted.findIndex((r) => r.id === cursor),
        )
      : 0;
    const slice = sorted.slice(start, start + limit + 1);
    const hasMore = slice.length > limit;
    const page = hasMore ? slice.slice(0, limit) : slice;
    return {
      orders: page.map((r) => structuredClone(r)),
      nextCursor: hasMore ? slice[limit].id : null,
    };
  }

  /** History rows written without a transition (catalog-pricing marker, design 4b). */
  notes: { id: string; status: OrderStatus; changedBy: string; note: string }[] = [];

  async appendNote(
    id: string,
    status: OrderStatus,
    changedBy: string,
    note: string,
  ): Promise<void> {
    this.notes.push({ id, status, changedBy, note });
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
    // The compare-and-set the real repository does in its WHERE (H-4): a caller writing
    // from a status the order has already left claims nothing.
    const row = this.rows.find((r) => r.id === id && r.status === from);
    if (!row) throw new StaleOrderStatusError();
    // Same transaction as the status change (H-10): only the winner writes, so only the
    // winner owes.
    if (outbox.length) this.outbox?.enqueue(outbox);
    row.status = status;
    if (driverName != null) row.driverName = driverName;
    if (driverId != null) row.driverId = driverId;
    if (driverPhone != null) row.driverPhone = driverPhone;
    if (estimatedArrivalAt != null) row.estimatedArrivalAt = estimatedArrivalAt;
    // Not on `OrderRecord` (see emptiesReturnedFor), so it rides on the row the way create() leaves it.
    if (emptiesReturned != null) {
      (row as OrderRecord & { emptiesReturned?: number | null }).emptiesReturned = emptiesReturned;
    }
    row.updatedAt = nextDate();
    row.statusChangedAt = row.updatedAt;
    row.history.push({ status, changedBy, note, createdAt: row.updatedAt });
    return structuredClone(row);
  }

  private reportRows(range: ReportRange): OrderRecord[] {
    return this.rows
      .filter((r) => r.status !== OrderStatus.CANCELLED)
      .filter((r) => !range.from || r.createdAt >= range.from)
      .filter((r) => !range.to || r.createdAt < range.to);
  }

  async salesSeries(granularity: 'daily' | 'monthly', range: ReportRange): Promise<SalesBucket[]> {
    const buckets = new Map<string, { orderCount: number; revenue: number }>();
    for (const r of this.reportRows(range)) {
      const iso = r.createdAt.toISOString();
      const period = granularity === 'monthly' ? iso.slice(0, 7) : iso.slice(0, 10);
      const b = buckets.get(period) ?? { orderCount: 0, revenue: 0 };
      b.orderCount += 1;
      b.revenue += r.total;
      buckets.set(period, b);
    }
    return [...buckets.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([period, v]) => ({ period, ...v }));
  }

  /**
   * Same contract as the real repository, from the rows held here. The fake's records carry no
   * refund amount, so its refund split is always zero; the real one is covered by the Prisma spec.
   */
  async statusSummary(range: ReportRange, depotIds?: readonly string[]): Promise<StatusSummaryRaw> {
    const inScope = (r: OrderRecord) =>
      !depotIds || (r.depotId !== null && depotIds.includes(r.depotId));
    const windowRows = this.rows.filter(
      (r) =>
        inScope(r) &&
        (!range.from || r.createdAt >= range.from) &&
        (!range.to || r.createdAt < range.to),
    );
    const byStatus = new Map<string, { count: number; revenue: number }>();
    for (const r of windowRows) {
      const cur = byStatus.get(r.status) ?? { count: 0, revenue: 0 };
      cur.count += 1;
      cur.revenue += r.total;
      byStatus.set(r.status, cur);
    }
    const sales = windowRows.filter(
      (r) => r.status !== OrderStatus.CANCELLED && r.status !== OrderStatus.VOIDED,
    );
    const inFlight = new Set<string>([
      OrderStatus.CREATED,
      OrderStatus.CONFIRMED,
      OrderStatus.PREPARING,
      OrderStatus.DRIVER_ASSIGNED,
      OrderStatus.PICKED_UP,
      OrderStatus.ON_DELIVERY,
    ]);
    const live = new Map<string, number>();
    const livePickup = new Map<string, number>();
    for (const r of this.rows.filter((x) => inScope(x) && inFlight.has(x.status))) {
      live.set(r.status, (live.get(r.status) ?? 0) + 1);
      if (r.isPickup) livePickup.set(r.status, (livePickup.get(r.status) ?? 0) + 1);
    }
    return {
      window: {
        byStatus: [...byStatus].map(([status, v]) => ({ status, ...v })),
        channel: {
          walkIn: sales.filter((r) => r.isWalkIn).length,
          app: sales.filter((r) => !r.isWalkIn).length,
        },
        refunds: { orders: 0, amount: 0 },
      },
      live: {
        byStatus: [...live].map(([status, count]) => ({ status, count })),
        pickupByStatus: [...livePickup].map(([status, count]) => ({ status, count })),
      },
    };
  }

  /**
   * In-memory stand-in: weekdays and hours are read in UTC+7 by arithmetic (the fake has no time
   * zone database), which is what Asia/Jakarta is. The real SQL is covered by the Prisma spec.
   */
  async timeArea(
    range: ReportRange,
    _tz: string,
    depotIds?: readonly string[],
  ): Promise<TimeAreaRaw> {
    const WIB_MS = 7 * 3_600_000;
    const rows = this.reportRows(range).filter(
      (r) => !depotIds || (r.depotId !== null && depotIds.includes(r.depotId)),
    );
    const heat = new Map<
      string,
      { weekday: number; hour: number; orders: number; revenue: number }
    >();
    const areas = new Map<string, { area: string; orders: number; revenue: number }>();
    for (const r of rows) {
      const local = new Date(r.createdAt.getTime() + WIB_MS);
      const weekday = local.getUTCDay() === 0 ? 7 : local.getUTCDay();
      const hour = local.getUTCHours();
      const key = `${weekday}-${hour}`;
      const cell = heat.get(key) ?? { weekday, hour, orders: 0, revenue: 0 };
      cell.orders += 1;
      cell.revenue += r.total;
      heat.set(key, cell);
      const label = r.city.trim();
      if (label === '') continue;
      const a = areas.get(label.toLowerCase()) ?? { area: label, orders: 0, revenue: 0 };
      a.orders += 1;
      a.revenue += r.total;
      areas.set(label.toLowerCase(), a);
    }
    return {
      heat: [...heat.values()],
      areas: [...areas.values()].sort(
        (a, b) => b.orders - a.orders || a.area.localeCompare(b.area),
      ),
    };
  }

  async recentActivity(limit: number, depotIds?: readonly string[]): Promise<RecentActivityRow[]> {
    return this.rows
      .filter((r) => !depotIds || (r.depotId !== null && depotIds.includes(r.depotId)))
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .slice(0, limit)
      .map((r) => ({
        id: r.id,
        orderNumber: r.orderNumber,
        status: r.status,
        total: r.total,
        isWalkIn: r.isWalkIn,
        isPickup: r.isPickup,
        depotId: r.depotId,
        updatedAt: r.updatedAt,
      }));
  }

  async topCustomers(range: ReportRange, limit: number): Promise<CustomerSales[]> {
    const agg = new Map<string, { orderCount: number; revenue: number }>();
    for (const r of this.reportRows(range)) {
      const a = agg.get(r.customerId) ?? { orderCount: 0, revenue: 0 };
      a.orderCount += 1;
      a.revenue += r.total;
      agg.set(r.customerId, a);
    }
    return [...agg.entries()]
      .map(([customerId, v]) => ({ customerId, ...v }))
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, limit);
  }

  async topDepots(range: ReportRange, limit: number): Promise<DepotSales[]> {
    const agg = new Map<string, { orderCount: number; revenue: number; commissionBase: number }>();
    for (const r of this.reportRows(range)) {
      if (!r.depotId) continue;
      const a = agg.get(r.depotId) ?? { orderCount: 0, revenue: 0, commissionBase: 0 };
      a.orderCount += 1;
      a.revenue += r.total;
      // Goods before discount — the base payout-service charges the franchise cut on.
      a.commissionBase += r.subtotal;
      agg.set(r.depotId, a);
    }
    return [...agg.entries()]
      .map(([depotId, v]) => ({ depotId, ...v }))
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, limit);
  }

  async depotSalesSummary(
    range: { from: Date; to: Date },
    depotIds: readonly string[],
  ): Promise<DepotSalesSummary[]> {
    const out = new Map<string, DepotSalesSummary>();
    for (const r of this.rows) {
      if (!r.depotId || !depotIds.includes(r.depotId)) continue;
      if (r.createdAt < range.from || r.createdAt >= range.to) continue;
      const s = out.get(r.depotId) ?? {
        depotId: r.depotId,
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
      out.set(r.depotId, s);
      if (r.status === 'CANCELLED') s.cancelledOrders += 1;
      if (r.status === 'DELIVERED' || r.status === 'COMPLETED') s.deliveredOrders += 1;
      if (r.status === 'CANCELLED' || r.status === 'VOIDED') continue;
      s.orders += 1;
      s.revenueIdr += r.total;
      s.shippingIdr += r.deliveryFee;
      if (r.isWalkIn) {
        s.counterOrders += 1;
        s.counterRevenueIdr += r.total;
      } else {
        s.appOrders += 1;
        s.appRevenueIdr += r.total;
      }
    }
    return [...out.values()];
  }

  async depotOrderDays(
    range: { from: Date; to: Date },
    depotIds: readonly string[],
    timeZone: string,
  ): Promise<DepotOrderDay[]> {
    const by = new Map<string, DepotOrderDay>();
    for (const r of this.rows) {
      if (!r.depotId || !depotIds.includes(r.depotId) || r.status === 'CANCELLED' || r.status === 'VOIDED') continue;
      if (r.createdAt < range.from || r.createdAt >= range.to) continue;
      const day = localDayKey(r.createdAt, timeZone);
      const key = `${r.depotId}|${day}`;
      const at = r.createdAt.toISOString();
      const cur = by.get(key);
      by.set(key, { depotId: r.depotId, day, firstAt: cur && cur.firstAt < at ? cur.firstAt : at, lastAt: cur && cur.lastAt > at ? cur.lastAt : at });
    }
    return [...by.values()].sort((a, b) => a.depotId.localeCompare(b.depotId) || a.day.localeCompare(b.day));
  }

  async shippingByDepot(range: ReportRange): Promise<DepotShipping[]> {
    const agg = new Map<string, number>();
    for (const r of this.reportRows(range)) {
      if (!r.depotId) continue;
      agg.set(r.depotId, (agg.get(r.depotId) ?? 0) + r.deliveryFee);
    }
    return [...agg.entries()].map(([depotId, shippingBilled]) => ({ depotId, shippingBilled }));
  }

  async refundsByDepot(range: ReportRange): Promise<DepotRefund[]> {
    // Refunds count regardless of status (a cancelled order is what triggers a refund),
    // windowed on createdAt like the sibling reports.
    const agg = new Map<string, number>();
    for (const r of this.rows) {
      if (range.from && r.createdAt < range.from) continue;
      if (range.to && r.createdAt >= range.to) continue;
      const refunded = this.refunds.get(r.id);
      if (!r.depotId || refunded == null) continue;
      agg.set(r.depotId, (agg.get(r.depotId) ?? 0) + refunded);
    }
    return [...agg.entries()].map(([depotId, refunded]) => ({ depotId, refunded }));
  }

  async recordRefund(orderId: string, amount: number): Promise<number> {
    const before = this.refunds.get(orderId) ?? 0;
    this.refunds.set(orderId, Math.max(before, amount));
    return before;
  }

  /** Receives the outbox rows a void wrote, so a test can assert them. */
  onVoidOutbox?: (rows: OutboxWrite[]) => void;
  async voidWalkIn(
    id: string,
    reason: string,
    changedBy: string,
    at: Date,
    outbox: OutboxWrite[] = [],
  ): Promise<OrderRecord> {
    const row = this.rows.find((r) => r.id === id);
    // Mirrors the guarded UPDATE: only a COMPLETED counter sale flips, so a second void
    // finds nothing to change and is rejected exactly as it is against Postgres.
    if (!row || row.status !== OrderStatus.COMPLETED || !row.isWalkIn) {
      throw new OrderAlreadyVoidedError();
    }
    row.status = OrderStatus.VOIDED;
    row.statusChangedAt = at;
    row.history.push({ status: OrderStatus.VOIDED, changedBy, note: reason, createdAt: at });
    this.onVoidOutbox?.(outbox);
    return { ...row };
  }

  async ratingByDepot(range: ReportRange): Promise<DepotRating[]> {
    const inRange = new Set(this.reportRows(range).map((r) => r.id));
    const byDepot = new Map<string, { sum: number; count: number }>();
    for (const rev of this.reviews) {
      const order = this.rows.find((o) => o.id === rev.orderId);
      if (!order?.depotId || !inRange.has(order.id)) continue;
      const a = byDepot.get(order.depotId) ?? { sum: 0, count: 0 };
      a.sum += rev.rating;
      a.count += 1;
      byDepot.set(order.depotId, a);
    }
    return [...byDepot.entries()].map(([depotId, v]) => ({
      depotId,
      rating: v.sum / v.count,
      reviewCount: v.count,
    }));
  }

  async depotRatings(depotId: string, range: ReportRange): Promise<DepotRatingsDetail> {
    const inWindow = (o: OrderRecord): boolean =>
      o.depotId === depotId &&
      (!range.from || o.createdAt >= range.from) &&
      (!range.to || o.createdAt < range.to);
    const joined = this.reviews
      .map((rev) => ({ rev, order: this.rows.find((o) => o.id === rev.orderId) }))
      .filter(
        (x): x is { rev: OrderReviewRecord; order: OrderRecord } => !!x.order && inWindow(x.order),
      );
    const distribution = { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 };
    let sum = 0;
    for (const { rev } of joined) {
      const star = String(rev.rating) as keyof typeof distribution;
      if (star in distribution) distribution[star] += 1;
      sum += rev.rating;
    }
    const count = joined.length;
    const recent = [...joined]
      .sort((a, b) => b.rev.createdAt.getTime() - a.rev.createdAt.getTime())
      .slice(0, 8)
      .map(({ rev, order }) => ({
        orderId: order.id,
        customerId: order.customerId,
        customerName: order.recipientName,
        stars: rev.rating,
        comment: rev.comment,
        createdAt: rev.createdAt,
      }));
    return { average: count === 0 ? null : sum / count, count, distribution, recent };
  }

  async revenueByProduct(range: ReportRange, limit: number): Promise<ProductRevenue[]> {
    const agg = new Map<string, ProductRevenue>();
    for (const r of this.reportRows(range)) {
      for (const i of r.items) {
        const cur = agg.get(i.productId) ?? {
          productId: i.productId,
          productName: i.productName,
          orderCount: 0,
          revenue: 0,
        };
        cur.orderCount += 1;
        cur.revenue += i.lineTotal;
        agg.set(i.productId, cur);
      }
    }
    return [...agg.values()].sort((a, b) => b.revenue - a.revenue).slice(0, limit);
  }

  async retentionCohort(range: ReportRange): Promise<RetentionCell[]> {
    const monthKey = (d: Date) => d.toISOString().slice(0, 7);
    const monthIdx = (cohort: string, active: string) => {
      const [cy, cm] = cohort.split('-').map(Number);
      const [ay, am] = active.split('-').map(Number);
      return (ay - cy) * 12 + (am - cm);
    };
    const rows = this.reportRows(range);
    const cohortOf = new Map<string, string>();
    for (const r of rows) {
      const m = monthKey(r.createdAt);
      const cur = cohortOf.get(r.customerId);
      if (!cur || m < cur) cohortOf.set(r.customerId, m);
    }
    // (cohort, monthIndex) -> set of customerIds active that month
    const cells = new Map<string, Set<string>>();
    for (const r of rows) {
      const cohort = cohortOf.get(r.customerId)!;
      const idx = monthIdx(cohort, monthKey(r.createdAt));
      const key = `${cohort}#${idx}`;
      const set = cells.get(key) ?? new Set<string>();
      set.add(r.customerId);
      cells.set(key, set);
    }
    return [...cells.entries()]
      .map(([key, set]) => {
        const [cohort, idx] = key.split('#');
        return { cohort, monthIndex: Number(idx), customers: set.size };
      })
      .sort((a, b) => a.cohort.localeCompare(b.cohort) || a.monthIndex - b.monthIndex);
  }

  async customerLifetime(customerId: string): Promise<CustomerLifetime> {
    const rows = this.rows
      .filter((r) => r.customerId === customerId && r.status !== OrderStatus.CANCELLED)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return {
      orderCount: rows.length,
      revenue: rows.reduce((s, r) => s + r.total, 0),
      firstOrderAt: rows[0]?.createdAt ?? null,
      lastOrderAt: rows[rows.length - 1]?.createdAt ?? null,
    };
  }

  async depotCustomerAggregates(depotId: string): Promise<DepotCustomerAggregate[]> {
    const byCustomer = new Map<string, OrderRecord[]>();
    for (const r of this.rows) {
      if (r.depotId !== depotId || r.status === OrderStatus.CANCELLED) continue;
      (byCustomer.get(r.customerId) ?? byCustomer.set(r.customerId, []).get(r.customerId)!).push(r);
    }
    return [...byCustomer.entries()].map(([customerId, rows]) => {
      const sorted = [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      const latest = sorted[sorted.length - 1]!;
      return {
        customerId,
        name: latest.recipientName ?? null,
        phone: latest.phone ?? null,
        orderCount: rows.length,
        totalSpent: rows.reduce((s, r) => s + r.total, 0),
        firstOrderAt: sorted[0]!.createdAt,
        lastOrderAt: latest.createdAt,
      };
    });
  }

  async audienceReach(depotId?: string): Promise<number> {
    const ids = new Set(
      this.rows
        .filter((r) => r.status !== OrderStatus.CANCELLED)
        .filter((r) => r.customerId !== ANONYMOUS_CUSTOMER_ID)
        .filter((r) => !depotId || r.depotId === depotId)
        .map((r) => r.customerId),
    );
    return ids.size;
  }

  async ordersForCustomers(customerIds: string[], range: ReportRange): Promise<OrderRecord[]> {
    const wanted = new Set(customerIds);
    return this.rows
      .filter((r) => wanted.has(r.customerId))
      .filter((r) => !range.from || r.createdAt >= range.from)
      .filter((r) => !range.to || r.createdAt < range.to)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((r) => structuredClone(r));
  }

  async ordersForDepot(depotId: string, range: ReportRange): Promise<OrderRecord[]> {
    return this.rows
      .filter((r) => r.depotId === depotId)
      .filter((r) => !range.from || r.createdAt >= range.from)
      .filter((r) => !range.to || r.createdAt < range.to)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((r) => structuredClone(r));
  }

  async cashierSalesForDepot(depotId: string, range: ReportRange): Promise<CashierSales[]> {
    type Attributed = OrderRecord & { cashierId?: string | null; cashierLabel?: string | null };
    const by = new Map<string, CashierSales>();
    for (const row of this.rows) {
      if (row.depotId !== depotId || !row.isWalkIn) continue;
      if (row.status === OrderStatus.CANCELLED || row.status === OrderStatus.VOIDED) continue;
      if (range.from && row.createdAt < range.from) continue;
      if (range.to && row.createdAt >= range.to) continue;
      const { cashierId = null, cashierLabel = null } = row as Attributed;
      const key = cashierId ?? '';
      const cur = by.get(key) ?? { cashierId, cashierLabel, orderCount: 0, revenue: 0 };
      cur.orderCount += 1;
      cur.revenue += row.total;
      by.set(key, cur);
    }
    return [...by.values()].sort((a, b) => b.revenue - a.revenue);
  }

  async counterNotesFor(orderIds: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const id of orderIds) {
      const note = this.counterNotes.get(id);
      if (note) out.set(id, note);
    }
    return out;
  }

  async emptiesReturnedFor(orderId: string): Promise<number | null> {
    const row = this.rows.find((r) => r.id === orderId) as
      | { emptiesReturned?: number | null }
      | undefined;
    return row?.emptiesReturned ?? null;
  }

  async firstTimeBuyersByCashier(
    depotId: string,
    range: ReportRange,
  ): Promise<CashierFirstBuyers[]> {
    type Attributed = OrderRecord & { cashierId?: string | null };
    const byCashier = new Map<string, number>();
    for (const row of this.rows) {
      const cashierId = (row as Attributed).cashierId ?? null;
      if (row.depotId !== depotId || !row.isWalkIn || !cashierId) continue;
      if (
        row.customerId === ANONYMOUS_CUSTOMER_ID ||
        row.status === OrderStatus.CANCELLED ||
        row.status === OrderStatus.VOIDED
      )
        continue;
      if (range.from && row.createdAt < range.from) continue;
      if (range.to && row.createdAt >= range.to) continue;
      const earlierValid = this.rows.some(
        (p) =>
          p.customerId === row.customerId &&
          p.createdAt < row.createdAt &&
          p.status !== OrderStatus.CANCELLED &&
          p.status !== OrderStatus.VOIDED,
      );
      if (earlierValid) continue;
      byCashier.set(cashierId, (byCashier.get(cashierId) ?? 0) + 1);
    }
    return [...byCashier].map(([cashierId, count]) => ({ cashierId, count }));
  }

  async refillSplitForDepot(depotId: string, range: ReportRange): Promise<RefillSplit> {
    type WithEmpties = OrderRecord & { emptiesReturned?: number | null };
    const split: RefillSplit = { refill: 0, partial: 0, beli: 0, notAsked: 0 };
    for (const row of this.rows) {
      if (row.depotId !== depotId || !row.isWalkIn) continue;
      if (row.status === OrderStatus.CANCELLED || row.status === OrderStatus.VOIDED) continue;
      if (range.from && row.createdAt < range.from) continue;
      if (range.to && row.createdAt >= range.to) continue;
      const gallons = galonQuantity(row.items);
      if (gallons === 0) continue;
      const { emptiesReturned = null } = row as WithEmpties;
      if (emptiesReturned === null) split.notAsked += 1;
      else if (emptiesReturned >= gallons) split.refill += 1;
      else if (emptiesReturned > 0) split.partial += 1;
      else split.beli += 1;
    }
    return split;
  }

  async segmentEstimate(conditions: SegmentConditions): Promise<number> {
    return this.segmentMatches(conditions).length;
  }

  async ordersForTable(range: ReportRange, limit: number): Promise<OrderTableRow[]> {
    return this.rows
      .filter((r) => !range.from || r.createdAt >= range.from)
      .filter((r) => !range.to || r.createdAt < range.to)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit)
      .map((r) => ({
        id: r.id,
        orderNumber: r.orderNumber,
        createdAt: r.createdAt,
        status: r.status,
        depotId: r.depotId,
        customerId: r.customerId,
        driverName: r.driverName,
        isWalkIn: r.isWalkIn === true,
        isPickup: r.isPickup === true,
        subtotal: r.subtotal,
        discount: r.discount,
        deliveryFee: r.deliveryFee,
        total: r.total,
      }));
  }

  async newVsRepeatByDepot(range: ReportRange, limit: number): Promise<NewVsRepeatRow[]> {
    const valid = this.rows.filter(
      (r) =>
        r.status !== OrderStatus.CANCELLED &&
        r.status !== OrderStatus.VOIDED &&
        r.customerId !== ANONYMOUS_CUSTOMER_ID,
    );
    const first = new Map<string, Date>();
    for (const r of valid) {
      const cur = first.get(r.customerId);
      if (!cur || r.createdAt < cur) first.set(r.customerId, r.createdAt);
    }
    const byDepot = new Map<
      string,
      { buyers: Map<string, boolean>; orders: number; revenue: number }
    >();
    for (const r of valid) {
      if (!r.depotId) continue;
      if (range.from && r.createdAt < range.from) continue;
      if (range.to && r.createdAt >= range.to) continue;
      const cur = byDepot.get(r.depotId) ?? { buyers: new Map(), orders: 0, revenue: 0 };
      const firstAt = first.get(r.customerId) as Date;
      cur.buyers.set(r.customerId, !range.from || firstAt >= range.from);
      cur.orders += 1;
      cur.revenue += r.total;
      byDepot.set(r.depotId, cur);
    }
    return [...byDepot]
      .map(([depotId, v]) => ({
        depotId,
        newCustomers: [...v.buyers.values()].filter(Boolean).length,
        repeatCustomers: [...v.buyers.values()].filter((n) => !n).length,
        orders: v.orders,
        revenue: v.revenue,
      }))
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, limit);
  }

  async segmentCustomerIds(conditions: SegmentConditions, limit: number): Promise<string[]> {
    return this.segmentMatches(conditions).slice(0, limit);
  }

  /** One matcher behind both segment reads, so the count and the list cannot disagree. */
  private segmentMatches(conditions: SegmentConditions): string[] {
    const byCustomer = new Map<string, { count: number; first: Date; last: Date }>();
    for (const r of this.rows) {
      if (r.status === OrderStatus.CANCELLED) continue;
      if (conditions.depotId && r.depotId !== conditions.depotId) continue;
      const cur = byCustomer.get(r.customerId) ?? {
        count: 0,
        first: r.createdAt,
        last: r.createdAt,
      };
      cur.count += 1;
      if (r.createdAt > cur.last) cur.last = r.createdAt;
      if (r.createdAt < cur.first) cur.first = r.createdAt;
      byCustomer.set(r.customerId, cur);
    }
    const matched: string[] = [];
    for (const [customerId, agg] of byCustomer) {
      if (conditions.minOrders != null && agg.count < conditions.minOrders) continue;
      if (conditions.recencyCutoff && agg.last < conditions.recencyCutoff) continue;
      if (conditions.lapsedCutoff && agg.last >= conditions.lapsedCutoff) continue;
      if (conditions.firstOrderCutoff && agg.first < conditions.firstOrderCutoff) continue;
      matched.push(customerId);
    }
    return matched.sort();
  }
}

export class InMemorySubscriptionRepository implements SubscriptionRepository {
  rows: SubscriptionRecord[] = [];

  /**
   * PDP erasure. Cancel first, then scrub — the order is the point: an ACTIVE plan with a
   * blank recipient keeps shipping to the same address under no name.
   */
  async listAllForExport(customerId: string) {
    return { items: this.rows.filter((r) => r.customerId === customerId), truncated: false };
  }

  async erasePerson(customerId: string): Promise<number> {
    const mine = this.rows.filter((r) => r.customerId === customerId);
    for (const row of mine) {
      if (row.status !== 'CANCELLED') row.status = 'CANCELLED';
      row.recipientName = '';
      row.phone = '';
      row.notes = null;
      row.addressLine = '';
      row.postalCode = null;
      row.latitude = null;
      row.longitude = null;
    }
    return mine.length;
  }

  async create(data: CreateSubscriptionData): Promise<SubscriptionRecord> {
    const now = nextDate();
    const rec: SubscriptionRecord = {
      ...data,
      id: randomUUID(),
      status: 'ACTIVE',
      failureCount: 0,
      lastFailureAt: null,
      lastFailure: null,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.push(rec);
    return structuredClone(rec);
  }
  async findById(id: string): Promise<SubscriptionRecord | null> {
    const r = this.rows.find((x) => x.id === id);
    return r ? structuredClone(r) : null;
  }
  /**
   * D4: mirrors the real repository — every live plan, but only the recent few cancelled
   * ones. A fake that returned the graveyard would prove the opposite of the bound.
   */
  async listByCustomer(customerId: string): Promise<SubscriptionRecord[]> {
    const mine = this.rows.filter((r) => r.customerId === customerId).reverse();
    const live = mine.filter((r) => r.status !== 'CANCELLED');
    const cancelled = mine.filter((r) => r.status === 'CANCELLED').slice(0, 5);
    return [...live, ...cancelled].map((r) => structuredClone(r));
  }
  /** D8: bounded and oldest-first, mirroring the real repository. */
  async findDue(now: Date, limit = 100, offset = 0): Promise<SubscriptionRecord[]> {
    return this.rows
      .filter((r) => r.status === 'ACTIVE' && r.nextDeliveryAt.getTime() <= now.getTime())
      .sort((a, b) => a.nextDeliveryAt.getTime() - b.nextDeliveryAt.getTime() || a.id.localeCompare(b.id))
      .slice(offset, offset + limit)
      .map((r) => structuredClone(r));
  }
  async setStatus(id: string, status: SubscriptionStatus): Promise<SubscriptionRecord> {
    const r = this.rows.find((x) => x.id === id)!;
    r.status = status;
    if (status === 'ACTIVE') Object.assign(r, { failureCount: 0, lastFailure: null, lastFailureAt: null });
    r.updatedAt = nextDate();
    return structuredClone(r);
  }
  /** K1.9: the one deliberate move of a snapshot that otherwise never changes. */
  async followAddress(
    id: string,
    addressId: string,
    seenUpdatedAt: Date,
    address: DeliveryAddressSnapshot,
  ): Promise<boolean> {
    const r = this.rows.find((x) => x.id === id);
    if (
      !r ||
      r.status !== 'ACTIVE' ||
      r.addressId !== addressId ||
      r.updatedAt.getTime() !== seenUpdatedAt.getTime()
    ) {
      return false;
    }
    Object.assign(r, address);
    r.updatedAt = nextDate();
    return true;
  }

  async setDeliveryAddress(
    id: string,
    address: DeliveryAddressSnapshot,
    addressId?: string | null,
  ): Promise<SubscriptionRecord | null> {
    const r = this.rows.find((x) => x.id === id)!;
    if (r.status === 'CANCELLED') return null;
    Object.assign(r, address, { failureCount: 0, lastFailure: null, lastFailureAt: null });
    if (addressId !== undefined) r.addressId = addressId;
    r.updatedAt = nextDate();
    return structuredClone(r);
  }
  /** D4: status and schedule in one write, mirroring the real repository. */
  async resume(id: string, nextDeliveryAt: Date): Promise<SubscriptionRecord> {
    const r = this.rows.find((x) => x.id === id)!;
    r.status = 'ACTIVE';
    r.nextDeliveryAt = nextDeliveryAt;
    r.updatedAt = nextDate();
    return structuredClone(r);
  }
  async advance(id: string, from: Date, to: Date): Promise<boolean> {
    // The compare-and-set the real repository does in its WHERE: a second sweep holding
    // the same row finds the schedule already moved and claims nothing.
    const r = this.rows.find(
      (x) => x.id === id && x.status === 'ACTIVE' && x.nextDeliveryAt.getTime() === from.getTime(),
    );
    if (!r) return false;
    r.nextDeliveryAt = to;
    // D2: a delivery that landed clears the failure run, in the same write.
    r.failureCount = 0;
    r.lastFailure = null;
    r.lastFailureAt = null;
    r.updatedAt = nextDate();
    return true;
  }

  /** D2: consecutive count, mirroring the real repository. */
  async recordFailure(id: string, message: string, at: Date): Promise<number> {
    const r = this.rows.find((x) => x.id === id)!;
    r.failureCount = (r.failureCount ?? 0) + 1;
    r.lastFailure = message.slice(0, 500);
    r.lastFailureAt = at;
    r.updatedAt = nextDate();
    return r.failureCount;
  }

  async listActivePins(): Promise<{ lat: number; lng: number }[]> {
    return this.rows
      .filter((r) => r.status === 'ACTIVE' && r.latitude != null && r.longitude != null)
      .map((r) => ({ lat: r.latitude as number, lng: r.longitude as number }));
  }

  async routingPins(ids: readonly string[]) {
    return this.rows
      .filter((r) => ids.includes(r.id))
      .map((r) => ({ id: r.id, latitude: r.latitude, longitude: r.longitude }));
  }

  async networkSummary(): Promise<SubscriptionNetworkSummary> {
    const active = this.rows.filter((r) => r.status === 'ACTIVE');
    const agg = new Map<string, SubscriptionNetworkSummary['plans'][number]>();
    for (const r of active) {
      const key = `${r.productName}#${r.frequency}`;
      const cur = agg.get(key) ?? {
        productName: r.productName,
        frequency: r.frequency,
        subscribers: 0,
      };
      cur.subscribers += 1;
      agg.set(key, cur);
    }
    return {
      activeSubscriptions: active.length,
      activeSubscribers: new Set(active.map((r) => r.customerId)).size,
      plans: [...agg.values()].sort((a, b) => b.subscribers - a.subscribers),
    };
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

export class FakeDepotDirectory implements DepotDirectoryPort {
  depots: DepotLocation[] = [];
  /** Simulate the directory being unreachable (fail-open null), not just empty. */
  unreachable = false;
  /** depotId -> franchise owner; unset means the depot has no owner (or lookup failed). */
  owners = new Map<string, string>();
  /** depotId -> ownership type; unset reads as the company-owned default. */
  ownershipTypes = new Map<string, 'WARALABA' | 'HKP'>();
  async listActiveDepots(): Promise<DepotLocation[] | null> {
    return this.unreachable ? null : this.depots.map((d) => ({ ...d }));
  }
  /** depotId -> its own phone; a depot absent here has none and falls back to ops. */
  contactPhones = new Map<string, string>();
  async listContacts(): Promise<DepotContact[] | null> {
    if (this.unreachable) return null;
    return this.depots.map((d) => ({
      id: d.id,
      name: d.name ?? d.id,
      contactPhone: this.contactPhones.get(d.id) ?? null,
    }));
  }
  /** depotId -> several owners; unset falls back to the single owner in `owners`. */
  splits = new Map<string, DepotOwnerShare[]>();
  /** What the caller asked: the moment whose split it wanted. */
  asOfSeen: (Date | undefined)[] = [];
  async findOwner(depotId: string, asOf?: Date): Promise<DepotOwnership | null> {
    if (this.unreachable) return null;
    this.asOfSeen.push(asOf);
    const ownerId = this.owners.get(depotId) ?? null;
    const owners =
      this.splits.get(depotId) ?? (ownerId ? [{ ownerId, sharePct: 100, isPrimary: true }] : []);
    return {
      ownerId: owners.find((o) => o.isPrimary)?.ownerId ?? ownerId,
      owners,
      ownershipType: this.ownershipTypes.get(depotId) ?? (ownerId ? 'WARALABA' : 'HKP'),
    };
  }
  /** depotId -> empties handed back; unset reads as a day with no returns recorded. */
  returns = new Map<string, DepotGallonReturns>();
  async gallonReturns(depotId: string): Promise<DepotGallonReturns | null> {
    if (this.unreachable) return null;
    return this.returns.get(depotId) ?? { gallons: 0, damaged: 0 };
  }
  /** depotId -> its QRIS image; unset reads as a depot with none. */
  qris = new Map<string, string>();
  async qrisImageUrl(depotId: string): Promise<string | null> {
    if (this.unreachable) return null;
    return this.qris.get(depotId) ?? null;
  }
}

export class FakeFranchiseRevenue implements FranchiseRevenuePort {
  posted: OrderRevenueEvent[] = [];
  voided: { orderId: string; reason: string }[] = [];
  /** When set, orderVoided throws it — payout down while a void is in flight. */
  voidError: Error | null = null;
  /** What payout "decided" for the next push. null = the push did not land (fails OPEN). */
  nextResult: RevenuePostResult | null = { commissionPct: 15, schemeSet: true };
  async orderCompleted(event: OrderRevenueEvent): Promise<RevenuePostResult | null> {
    this.posted.push(event);
    return this.nextResult;
  }
  async orderVoided(orderId: string, reason: string): Promise<void> {
    if (this.voidError) throw this.voidError;
    this.voided.push({ orderId, reason });
  }
}

/**
 * I1: the gallon-issue booking a completed delivery owes. Fails LOUD when told to — the
 * real adapter throws so the outbox retries, and a fake that swallowed would hide exactly
 * the property that keeps a deposit from being held in fact but not in the book.
 */
export class FakeGallonIssue implements GallonIssuePort {
  booked: GallonIssueEvent[] = [];
  /** HD-6: the void reversals sent to depot-service. */
  voided: GallonVoidEvent[] = [];
  error: Error | null = null;
  /** Runs inside `orderDelivered`, after the booking: lets a test void the sale mid-call. */
  afterBook?: (event: GallonIssueEvent) => Promise<void>;
  async orderDelivered(event: GallonIssueEvent): Promise<void> {
    if (this.error) throw this.error;
    this.booked.push(event);
    await this.afterBook?.(event);
  }
  async orderVoided(event: GallonVoidEvent): Promise<void> {
    if (this.error) throw this.error;
    this.voided.push(event);
  }
}

export class FakeCashierShift implements CashierShiftPort {
  /** Defaults to open: only the shift tests care, and every other counter test needs one. */
  open = true;
  /**
   * C5: when the open shift began. Far in the past by default so every existing counter
   * test still voids — the tests that care about the window set it deliberately.
   */
  openedAt = new Date('2000-01-01T00:00:00.000Z');
  calls: { depotId: string; authorization: string }[] = [];
  async hasOpenShift(depotId: string, authorization: string): Promise<boolean> {
    return (await this.openShift(depotId, authorization)) !== null;
  }
  async openShift(depotId: string, authorization: string): Promise<OpenShift | null> {
    this.calls.push({ depotId, authorization });
    return this.open ? { id: 'shift-fake', openedAt: this.openedAt } : null;
  }
}

export class FakePaymentReversal implements PaymentReversalPort {
  calls: { orderId: string; reason: string }[] = [];
  /** K2.3: recorded apart from `calls` — a cancellation is not a counter void. */
  cancels: { orderId: string; reason: string }[] = [];
  /** When set, voidForOrder throws it — payment-service down while a void is in flight. */
  error: Error | null = null;
  /** When set, cancelForOrder throws it — the same, for a cancellation in flight. */
  cancelError: Error | null = null;
  async voidForOrder(orderId: string, reason: string): Promise<void> {
    if (this.error) throw this.error;
    this.calls.push({ orderId, reason });
  }
  async cancelForOrder(orderId: string, reason: string): Promise<void> {
    if (this.cancelError) throw this.cancelError;
    this.cancels.push({ orderId, reason });
  }
  /** D1: refunds parked for HQ because the courier still holds the cash. */
  refundRequests: { orderId: string; reason: string }[] = [];
  async requestRefundForOrder(orderId: string, reason: string): Promise<void> {
    if (this.cancelError) throw this.cancelError;
    this.refundRequests.push({ orderId, reason });
  }
}

/**
 * PAY-1: the payment-service read the abandoned-order sweep makes. Empty = no order has a payment
 * row, which is what every test written before it existed assumes.
 */
export class FakePaymentsOfOrders implements PaymentsOfOrdersPort {
  /** orderId -> its newest payment. */
  rows = new Map<string, OrderPaymentRow>();
  /** When set, the read throws it — payment-service unreachable while the sweep runs. */
  error: Error | null = null;
  /** Every read made, in order, by the ids it asked about. */
  calls: string[][] = [];
  async latestByOrder(orderIds: string[]): Promise<Map<string, OrderPaymentRow>> {
    this.calls.push(orderIds);
    if (this.error) throw this.error;
    return new Map(
      orderIds.filter((id) => this.rows.has(id)).map((id) => [id, this.rows.get(id)!]),
    );
  }
}

export class FakeDepotPricing implements DepotPricingPort {
  /** depotId -> (productId -> resolved price). Empty = every line uses catalog base. */
  overrides = new Map<string, Map<string, DepotPrice>>();
  /** Records the last lookup so tests can assert it was (not) called. */
  calls: { depotId: string; productIds: string[] }[] = [];

  private forDepot(depotId: string): Map<string, DepotPrice> {
    let m = this.overrides.get(depotId);
    if (!m) {
      m = new Map<string, DepotPrice>();
      this.overrides.set(depotId, m);
    }
    return m;
  }

  setPrice(depotId: string, productId: string, sellPrice: number): void {
    const row = this.forDepot(depotId).get(productId) ?? {};
    this.forDepot(depotId).set(productId, { ...row, sellPrice });
  }

  setRule(
    depotId: string,
    productId: string,
    adjustType: PriceAdjustType,
    value: number,
  ): void {
    const row = this.forDepot(depotId).get(productId) ?? {};
    this.forDepot(depotId).set(productId, { ...row, adjustType, value });
  }

  /** A wholesale band that only kicks in from `minQty` units, like the real tiers. */
  setTier(depotId: string, productId: string, minQty: number, tierPrice: number): void {
    this.tiers.set(`${depotId}:${productId}`, { minQty, tierPrice });
  }

  private readonly tiers = new Map<string, { minQty: number; tierPrice: number }>();

  /** Set to mimic depot-service being down: prices still resolve, flagged as not the depot's. */
  unavailable = false;

  async getPrices(
    depotId: string,
    productIds: string[],
    quantities: number[] = [],
  ): Promise<{ prices: Map<string, DepotPrice>; unavailable: boolean }> {
    this.calls.push({ depotId, productIds });
    const forDepot = this.overrides.get(depotId) ?? new Map<string, DepotPrice>();
    const result = new Map<string, DepotPrice>();
    productIds.forEach((id, i) => {
      const row = forDepot.get(id);
      const band = this.tiers.get(`${depotId}:${id}`);
      const qty = quantities[i] ?? 0;
      const tiered = band && qty >= band.minQty ? { tierPrice: band.tierPrice } : {};
      const merged = { ...(row ?? {}), ...tiered };
      if (Object.keys(merged).length > 0) result.set(id, merged);
    });
    return { prices: this.unavailable ? new Map() : result, unavailable: this.unavailable };
  }
}

export interface AwardCall {
  customerId: string;
  orderId: string;
  subtotal: number;
  depotId: string | null;
  authorization: string;
}

export class FakeLoyaltyCoordination implements LoyaltyCoordinationPort {
  calls: AwardCall[] = [];
  /** What the next award reports back; null mimics loyalty being down (fail-open). */
  pointsEarned: number | null = 60;
  /** The tier the next award reports having lifted the customer into; null = no promotion. */
  tierUpgradedTo: string | null = null;
  async awardPoints(
    customerId: string,
    orderId: string,
    subtotal: number,
    depotId: string | null,
    authorization: string,
  ): Promise<PointsAward | null> {
    this.calls.push({ customerId, orderId, subtotal, depotId, authorization });
    return this.pointsEarned === null
      ? null
      : { points: this.pointsEarned, tierUpgradedTo: this.tierUpgradedTo };
  }
  reversals: { customerId: string; orderId: string; reason: string }[] = [];
  /** When set, reversePoints throws it — loyalty down while a void is in flight. */
  reverseError: Error | null = null;
  async reversePoints(customerId: string, orderId: string, reason: string): Promise<void> {
    if (this.reverseError) throw this.reverseError;
    this.reversals.push({ customerId, orderId, reason });
  }
}

export class FakeReferralCoordination implements ReferralCoordinationPort {
  calls: { customerId: string; orderId: string; authorization: string }[] = [];
  reversals: { customerId: string; orderId: string }[] = [];
  async qualify(customerId: string, orderId: string, authorization: string): Promise<void> {
    this.calls.push({ customerId, orderId, authorization });
  }
  async reverse(customerId: string, orderId: string): Promise<void> {
    this.reversals.push({ customerId, orderId });
  }
}

export class FakeRecommendationCoordination implements RecommendationCoordinationPort {
  calls: {
    orderId: string;
    customerId: string;
    depotId: string | null;
    items: { productId: string; productName: string; sku: string; unit: string }[];
  }[] = [];
  async recordCompleted(order: OrderRecord): Promise<void> {
    this.calls.push({
      orderId: order.id,
      customerId: order.customerId,
      depotId: order.depotId,
      items: order.items.map((i) => ({
        productId: i.productId,
        productName: i.productName,
        sku: i.sku,
        unit: i.unit,
      })),
    });
  }
}

export class FakeForecastCoordination implements ForecastCoordinationPort {
  calls: {
    orderId: string;
    customerId: string;
    depotId: string | null;
    total: number;
    items: {
      productId: string;
      productName: string;
      sku: string;
      unit: string;
      quantity: number;
    }[];
  }[] = [];
  async ingestCompletedOrder(order: OrderRecord): Promise<void> {
    this.calls.push({
      orderId: order.id,
      customerId: order.customerId,
      depotId: order.depotId,
      total: Math.round(order.total),
      items: order.items.map((i) => ({
        productId: i.productId,
        productName: i.productName,
        sku: i.sku,
        unit: i.unit,
        quantity: i.quantity,
      })),
    });
  }
}

export class FakeInventory implements InventoryPort {
  calls: { depotId: string; orderId: string; items: SoldLine[]; authorization: string }[] = [];
  reserveCalls: { depotId: string; orderId: string; items: SoldLine[]; authorization: string }[] =
    [];
  releaseCalls: { depotId: string; orderId: string; items: SoldLine[]; authorization: string }[] =
    [];
  /** When set, reserve() throws it (simulates a stock shortfall reject). */
  reserveError: Error | null = null;
  /** Throws only for a reserve that matches (e.g. one carrying a given product). */
  reserveErrorWhen: ((items: SoldLine[]) => Error | null) | null = null;
  /** When set, consume() throws it — depot-service down while completion effects run. */
  consumeError: Error | null = null;
  async consume(
    depotId: string,
    orderId: string,
    items: SoldLine[],
    authorization: string,
  ): Promise<void> {
    if (this.consumeError) throw this.consumeError;
    this.calls.push({ depotId, orderId, items, authorization });
  }
  async reserve(
    depotId: string,
    orderId: string,
    items: SoldLine[],
    authorization: string,
  ): Promise<void> {
    if (this.reserveError) {
      throw this.reserveError;
    }
    const conditional = this.reserveErrorWhen?.(items) ?? null;
    if (conditional) throw conditional;
    this.reserveCalls.push({ depotId, orderId, items, authorization });
  }
  async release(
    depotId: string,
    orderId: string,
    items: SoldLine[],
    authorization: string,
  ): Promise<void> {
    this.releaseCalls.push({ depotId, orderId, items, authorization });
  }
  restockCalls: { depotId: string; orderId: string; items: SoldLine[]; authorization: string }[] =
    [];
  /** When set, restock() throws it — depot-service down while a void is in flight. */
  restockError: Error | null = null;
  async restock(
    depotId: string,
    orderId: string,
    items: SoldLine[],
    authorization: string,
  ): Promise<void> {
    if (this.restockError) throw this.restockError;
    this.restockCalls.push({ depotId, orderId, items, authorization });
  }
}

export class FakeMembership implements MembershipPort {
  rate = 0;
  /** Set to make the reads answer "we could not ask" rather than "no discount" (E-5). */
  unavailable = false;
  calls: { authorization: string; depotId: string | null }[] = [];
  /** Counter-sale reads, which are by customer id rather than by token. */
  byCustomerCalls: { customerId: string; depotId: string | null }[] = [];
  async getDiscountRate(
    authorization: string,
    depotId: string | null = null,
  ): Promise<MembershipRate> {
    this.calls.push({ authorization, depotId });
    return { rate: this.rate, unavailable: this.unavailable };
  }
  async getDiscountRateFor(
    customerId: string,
    depotId: string | null = null,
  ): Promise<MembershipRate> {
    this.byCustomerCalls.push({ customerId, depotId });
    return { rate: this.rate, unavailable: this.unavailable };
  }
}

export class FakeResellerDiscount implements ResellerDiscountPort {
  result: ResellerDiscount | null = null;
  /** A6: the counter read fails CLOSED, so a test has to be able to make it throw. */
  throwOnCounterRead = false;
  /** Counter sales resolve by buyer id; recorded so a test can prove WHOSE status was read. */
  readonly byCustomerCalls: string[] = [];
  /** A5: set to make the checkout read fail open AND be recorded on the order. */
  unavailableOnCheckoutRead = false;
  async get(_authorization: string): Promise<ResellerLookup> {
    if (this.unavailableOnCheckoutRead) return { reseller: null, unavailable: true };
    return { reseller: this.result, unavailable: false };
  }
  async getFor(customerId: string): Promise<ResellerDiscount | null> {
    this.byCustomerCalls.push(customerId);
    if (this.throwOnCounterRead) throw new Error('customer-service responded 500');
    return this.result;
  }
}

/** §I: records which depot each checkout claimed, and whether it was the first. */
export class FakeCustomerDirectory implements CustomerDirectoryPort {
  readonly claims: { customerId: string; depotId: string }[] = [];
  private readonly claimed = new Set<string>();
  async claimFavoriteDepot(customerId: string, depotId: string): Promise<boolean> {
    this.claims.push({ customerId, depotId });
    if (this.claimed.has(customerId)) return false;
    this.claimed.add(customerId);
    return true;
  }

  /**
   * D10: the customer's primary address, as customer-service would answer it. `null` by
   * default — a test that wants a depot-created subscription to succeed must say where it
   * delivers, because the service refuses rather than inventing one.
   */
  primary: (DeliveryAddressSnapshot & { id?: string }) | null = null;
  async primaryAddress(): Promise<(DeliveryAddressSnapshot & { id?: string }) | null> {
    return this.primary;
  }

  /** P3-5: saved addresses by id, as customer-service has them now. */
  saved = new Map<string, DeliveryAddressSnapshot>();
  async addressById(_customerId: string, addressId: string): Promise<DeliveryAddressSnapshot | null> {
    return this.saved.get(addressId) ?? null;
  }

  /** phone -> customer id, as customer-service would resolve it. Empty = unreachable. */
  readonly byPhone = new Map<string, string>();
  readonly resolveCalls: { phone: string; fullName: string | null; depotId: string | null }[] = [];
  async resolveByPhone(
    phone: string,
    fullName: string | null,
    depotId: string | null,
  ): Promise<string | null> {
    this.resolveCalls.push({ phone, fullName, depotId });
    return this.byPhone.get(phone) ?? null;
  }
}

export class FakeNotification implements NotificationPort {
  calls: {
    event: string;
    phone: string;
    vars: Record<string, string>;
    customerId: string | null;
    authorization: string;
    depotId: string | null;
  }[] = [];
  async notify(
    event: string,
    phone: string,
    vars: Record<string, string>,
    customerId: string | null,
    authorization: string,
    depotId: string | null = null,
  ): Promise<boolean> {
    this.calls.push({ event, phone, vars, customerId, authorization, depotId });
    // D9: the fake delivers. A test that wants a failure replaces `notify` outright, and
    // a fake that quietly answered `false` would make every caller look un-notified.
    return true;
  }
  /** Whether a refused notice is worth trying again; a test for the number crm would not take sets it false. */
  reachable = true;
  canNotify(): boolean {
    return this.reachable;
  }
}

export class FakePromo implements PromoPort {
  quoteDiscount = 0;
  /** Mirrors promo-service's DiscountType; FREE_SHIPPING is capped against the fee. */
  quoteDiscountType: string | undefined = undefined;
  rejectQuote = false;
  quoteCalls: { code: string; subtotal: number; shippingFee: number; lines?: VoucherLine[] }[] = [];
  /** Counter-sale quotes, which name the buyer instead of riding the caller's token. */
  quoteForCalls: {
    code: string;
    customerId: string;
    subtotal: number;
    shippingFee: number;
    lines?: VoucherLine[];
  }[] = [];
  redeemCalls: {
    code: string;
    orderId: string;
    subtotal: number;
    shippingFee: number;
    lines?: VoucherLine[];
    channel?: VoucherChannel;
  }[] = [];
  /** C4: orders whose voucher was handed back on a void. */
  releaseCalls: string[] = [];
  /** CHK-1: the voucher each release named, in step with `releaseCalls` (undefined = a void). */
  releaseAttempts: ({ code: string; customerId: string } | undefined)[] = [];
  /** Set to make the release fail — the void must still complete (fail-open). */
  releaseError: Error | null = null;

  async quote(
    code: string,
    _customerId: string,
    subtotal: number,
    shippingFee: number,
    _authorization: string,
    _depotId?: string | null,
    lines?: VoucherLine[],
  ): Promise<{ discount: number; discountType?: string }> {
    if (this.rejectQuote) throw new VoucherRejectedError('Minimum spend not met.');
    this.quoteCalls.push({ code, subtotal, shippingFee, lines });
    return { discount: this.quoteDiscount, discountType: this.quoteDiscountType };
  }
  async quoteFor(
    code: string,
    customerId: string,
    subtotal: number,
    shippingFee: number,
    _depotId?: string | null,
    lines?: VoucherLine[],
  ): Promise<{ discount: number; discountType?: string }> {
    if (this.rejectQuote) throw new VoucherRejectedError('Minimum spend not met.');
    this.quoteForCalls.push({ code, customerId, subtotal, shippingFee, lines });
    return { discount: this.quoteDiscount, discountType: this.quoteDiscountType };
  }
  async release(orderId: string, attempt?: { code: string; customerId: string }): Promise<void> {
    if (this.releaseError) throw this.releaseError;
    this.releaseCalls.push(orderId);
    this.releaseAttempts.push(attempt);
  }

  async redeem(
    code: string,
    _customerId: string,
    orderId: string,
    subtotal: number,
    shippingFee: number,
    _authorization: string,
    _depotId?: string | null,
    lines?: VoucherLine[],
    channel?: VoucherChannel,
  ): Promise<void> {
    this.redeemCalls.push({ code, orderId, subtotal, shippingFee, lines, channel });
  }
}

/**
 * No-op by default: `quote` resolves a neutral result (`applyPromoQuote` treats it as a
 * pass-through), so every pre-existing test's pricing math is unaffected unless a test
 * explicitly sets `quoteResult`.
 */
export class FakePromoAutoApply implements PromoAutoApplyPort {
  quoteResult: AutoApplyQuoteResult = {
    lines: [],
    shippingAppliedRuleId: null,
    shippingFeeOverride: null,
  };
  quoteCalls: {
    depotId: string | null;
    channel: AutoApplyChannel;
    lines: AutoApplyCartLine[];
    firstOrder?: boolean;
  }[] = [];
  applyCalls: AutoApplyApplyInput[] = [];

  async quote(
    depotId: string | null,
    channel: AutoApplyChannel,
    lines: AutoApplyCartLine[],
    firstOrder?: boolean,
  ): Promise<AutoApplyQuoteResult> {
    this.quoteCalls.push({ depotId, channel, lines, firstOrder });
    return this.quoteResult;
  }

  async apply(input: AutoApplyApplyInput): Promise<void> {
    this.applyCalls.push(input);
  }
}

export class FakeProductCatalog implements ProductCatalogPort {
  products = new Map<string, CatalogProduct>();
  /** A product only one depot sells: product id to that depot. */
  soldOnlyAt = new Map<string, string>();
  throwOnGet = false;

  private at(product: CatalogProduct, depotId: string | null): CatalogProduct {
    const only = this.soldOnlyAt.get(product.id);
    return only && only !== depotId ? { ...product, active: false } : product;
  }

  seed(product: Partial<CatalogProduct> & { id: string }): CatalogProduct {
    const full: CatalogProduct = {
      name: 'Air Galon 19L',
      sku: 'AIR-19L',
      unit: 'Galon 19L',
      volumeMl: 19000,
      isGallon: true,
      basePrice: 20000,
      categoryId: null,
      imageUrl: null,
      active: true,
      ...product,
    };
    this.products.set(full.id, full);
    return full;
  }
  async getProduct(productId: string, depotId: string | null): Promise<CatalogProduct | null> {
    if (this.throwOnGet) {
      throw new Error('catalog down');
    }
    const product = this.products.get(productId);
    return product ? this.at(product, depotId) : null;
  }
  // WhatsApp ordering: the active products in seed order, at most `limit`.
  async listActive(limit: number, depotId: string): Promise<CatalogProduct[]> {
    if (this.throwOnGet) throw new Error('catalog down');
    return [...this.products.values()].filter((p) => this.at(p, depotId).active).slice(0, limit);
  }
  // Audit S-7: the batch the order path uses. Counted, because "one call for the whole
  // cart" is the claim the baseline makes.
  batchCalls = 0;
  async getProducts(productIds: string[], depotId: string | null): Promise<Map<string, CatalogProduct>> {
    this.batchCalls += 1;
    if (this.throwOnGet) {
      throw new Error('catalog down');
    }
    const found = new Map<string, CatalogProduct>();
    for (const id of productIds) {
      const product = this.products.get(id);
      // The real route returns ACTIVE products only; an inactive one is simply absent.
      if (product && product.active) found.set(id, this.at(product, depotId));
    }
    return found;
  }
}

/**
 * A CartService wired the way the app wires it. The cart now shares checkout's pricing
 * function, so it needs checkout's readers: pass the SAME fakes both services use, or the
 * test proves two carts rather than one price.
 */
export function buildCartService(
  cart: CartRepository,
  catalog: ProductCatalogPort,
  pricing: DepotPricingPort = new FakeDepotPricing(),
  reseller: ResellerDiscountPort = new FakeResellerDiscount(),
  config: OrderConfigService = buildTestConfig(),
  promoAutoApply: PromoAutoApplyPort = new FakePromoAutoApply(),
  orders: OrderRepository = new InMemoryOrderRepository(),
  depots: DepotDirectoryPort = new FakeDepotDirectory(),
): CartService {
  return new CartService(cart, catalog, pricing, reseller, config, promoAutoApply, orders, depots);
}

export function buildTestConfig(overrides: Record<string, string> = {}): OrderConfigService {
  const env: Record<string, string> = {
    NODE_ENV: 'test',
    ORDER_SERVICE_PORT: '3004',
    ORDER_DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=public',
    JWT_ACCESS_SECRET: 'test-access-secret-that-is-long-enough-01',
    PRODUCT_SERVICE_URL: 'http://localhost:3003',
    DEPOT_SERVICE_URL: 'http://localhost:3007',
    LOYALTY_SERVICE_URL: 'http://localhost:3009',
    PROMO_SERVICE_URL: 'http://localhost:3010',
    REFERRAL_SERVICE_URL: 'http://localhost:3011',
    CRM_SERVICE_URL: 'http://localhost:3012',
    ORDER_DELIVERY_FEE: '5000',
    ORDER_STALLED_HOURS: '24',
    ORDER_ABANDON_MINUTES: '60',
    ORDER_REVIEW_REQUEST_DELAY_MINUTES: '30',
    ORDER_REVIEW_REQUEST_WINDOW_HOURS: '72',
    ORDER_COUNTER_DELIVERY: '1',
    ORDER_WA_ORDER: '0',
    ORDER_COUNTER_FIRST_ORDER_DAILY_CAP: '5',
    ORDER_SUBSCRIPTION_DISCOUNT_PCT: '5',
    ORDER_STAFF_COMPLETE_DELIVERED: '1',
    ORDER_SUBSCRIPTION_SWEEP_EXEMPT: '1',
    ORDER_CART_DEPOT_PRICING: '1',
    ORDER_EXPRESS_ENABLED: '1',
    ORDER_EXPRESS_FEE: '5000',
    ORDER_EXPRESS_ETA_MIN_MINUTES: '30',
    ORDER_EXPRESS_ETA_MAX_MINUTES: '60',
    ORDER_DELIVERY_SLOTS: '09.00-11.00,11.00-13.00',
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
  // ponytail: empty-row cache — every business getter falls through to the env value
  // above, matching today's (pre-settings-cache) behavior exactly.
  return new OrderConfigService(
    fake as unknown as ConfigService,
    new SettingsCache({ loadAll: async () => [] }),
  );
}

/**
 * In-memory outbox (H-10). Models what the table guarantees: one row per (topic, order),
 * and a claim that only yields PENDING rows whose backoff has elapsed.
 */
export class InMemoryOutboxRepository implements OutboxRepository {
  rows: OutboxMessageRecord[] = [];

  /** Stands in for the transactional write the repositories do alongside the order. */
  enqueue(writes: OutboxWrite[]): void {
    for (const w of writes) {
      if (this.rows.some((r) => r.topic === w.topic && r.orderId === w.orderId)) continue;
      this.rows.push({
        id: randomUUID(),
        topic: w.topic,
        orderId: w.orderId,
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: new Date(0),
        lastError: null,
        createdAt: nextDate(),
        updatedAt: nextDate(),
      });
    }
  }

  async requeue(topic: OutboxMessageRecord['topic'], orderId: string): Promise<void> {
    const row = this.rows.find((r) => r.topic === topic && r.orderId === orderId);
    if (!row) return this.enqueue([{ topic, orderId }]);
    Object.assign(row, {
      status: 'PENDING',
      attempts: 0,
      nextAttemptAt: new Date(0),
      lastError: null,
      updatedAt: nextDate(),
    });
  }

  async findDue(now: Date, limit: number): Promise<OutboxMessageRecord[]> {
    return this.rows
      .filter((r) => r.status === 'PENDING' && r.nextAttemptAt.getTime() <= now.getTime())
      .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime())
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }
  async findDueForOrder(orderId: string, now: Date, limit: number): Promise<OutboxMessageRecord[]> {
    return this.rows
      .filter(
        (r) =>
          r.orderId === orderId && r.status === 'PENDING' && r.nextAttemptAt.getTime() <= now.getTime(),
      )
      .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime())
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }
  async markDone(id: string, seenUpdatedAt: Date): Promise<void> {
    const row = this.rows.find((r) => r.id === id)!;
    if (row.status !== 'PENDING' || row.updatedAt.getTime() !== seenUpdatedAt.getTime()) return;
    row.updatedAt = nextDate();
    row.status = 'DONE';
    row.lastError = null;
  }
  async markFailed(
    id: string,
    error: string,
    nextAttemptAt: Date | null,
    seenUpdatedAt: Date,
  ): Promise<void> {
    const row = this.rows.find((r) => r.id === id)!;
    if (row.status !== 'PENDING' || row.updatedAt.getTime() !== seenUpdatedAt.getTime()) return;
    row.updatedAt = nextDate();
    row.status = nextAttemptAt ? 'PENDING' : 'DEAD';
    row.attempts += 1;
    row.lastError = error;
    if (nextAttemptAt) row.nextAttemptAt = nextAttemptAt;
  }
  async cancelForOrder(orderId: string, reason: string): Promise<number> {
    const owed = this.rows.filter(
      (r) =>
        r.orderId === orderId && r.status === 'PENDING' && !OWED_BY_UNDONE_ORDER.includes(r.topic),
    );
    for (const row of owed) {
      row.status = 'CANCELLED';
      row.lastError = reason;
    }
    return owed.length;
  }
  async countByStatus(): Promise<Record<OutboxStatus, number>> {
    const counts: Record<OutboxStatus, number> = { PENDING: 0, DONE: 0, DEAD: 0, CANCELLED: 0 };
    for (const r of this.rows) counts[r.status] += 1;
    return counts;
  }

  /** The depot each order belongs to, for `countPendingRevenue`; tests fill what they need. */
  depotOfOrder = new Map<string, string>();

  async countPendingRevenue(depotId: string): Promise<number> {
    return this.rows.filter(
      (r) =>
        r.status === 'PENDING' &&
        (r.topic === 'FRANCHISE_REVENUE' || r.topic === 'FRANCHISE_REVENUE_VOID') &&
        this.depotOfOrder.get(r.orderId) === depotId,
    ).length;
  }
}

/**
 * An OutboxService wired to an in-memory outbox and hooked up to the order repository,
 * so a test's OrderService enqueues and delivers exactly as production does (H-10).
 */
export function buildOutbox(orders: InMemoryOrderRepository): OutboxService {
  const repo = new InMemoryOutboxRepository();
  orders.outbox = repo;
  return new OutboxService(repo, orders);
}
