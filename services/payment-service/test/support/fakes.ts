import { randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';

import { PaymentConfigService } from '../../src/config/payment-config.service';
import { PaymentMethod, PaymentStatus, RefundApproval } from '../../src/domain/payment';
import {
  CashCollectedSummary,
  CreatePaymentData,
  DateRange,
  MoneyOrderRow,
  PaymentQuery,
  PaymentRecord,
  PaymentRepository,
  PaymentStatusPatch,
  UnsettledAgingCell,
  UnsettledMethodAggregate,
} from '../../src/application/ports/payment.repository';
import {
  ChargeRequest,
  ChargeResult,
  PaymentGatewayPort,
  RefundResult,
} from '../../src/application/ports/payment-gateway.port';
import {
  OrderCoordinationPort,
  TrackedOrder,
  UnknownOrdersError,
} from '../../src/application/ports/order-coordination.port';

let seq = 0;
const nextDate = (): Date => new Date(1_800_000_000_000 + (seq += 1) * 1000);

const ACTIVE: PaymentStatus[] = [PaymentStatus.PENDING, PaymentStatus.PAID];

export class InMemoryPaymentRepository implements PaymentRepository {
  rows: PaymentRecord[] = [];

  async attachProofIfFirst(
    id: string,
    proofUrl: string,
    opts: { onlyPending?: boolean } = {},
  ): Promise<{ record: PaymentRecord; attached: boolean }> {
    const row = this.rows.find((r) => r.id === id);
    if (!row) throw new Error(`no payment ${id}`);
    if (row.proofUrl) return { record: row, attached: false };
    if (opts.onlyPending && row.status !== PaymentStatus.PENDING) return { record: row, attached: false };
    row.proofUrl = proofUrl;
    return { record: row, attached: true };
  }

  async findProofsSettledBefore(
    cutoff: Date,
    limit: number,
  ): Promise<{ id: string; proofUrl: string }[]> {
    // PAY-1: mirrors the real query — a PENDING row keeps its receipt, however old.
    return this.rows
      .filter(
        (r) =>
          r.proofUrl && r.status !== PaymentStatus.PENDING && (r.paidAt ?? r.createdAt) < cutoff,
      )
      .slice(0, limit)
      .map((r) => ({ id: r.id, proofUrl: r.proofUrl as string }));
  }

  async clearProof(id: string): Promise<void> {
    const row = this.rows.find((r) => r.id === id);
    if (row) row.proofUrl = null;
  }

  async create(data: CreatePaymentData): Promise<PaymentRecord> {
    const now = nextDate();
    const rec: PaymentRecord = {
      ...data,
      id: randomUUID(),
      status: PaymentStatus.PENDING,
      paidAt: null,
      failedAt: null,
      refundedAt: null,
      refundReason: null,
      refundRequestedBy: null,
      refundDueAt: null,
      refundedAmount: null,
      refundApproval: RefundApproval.NONE,
      proofUrl: null,
      cashReceived: null,
      changeGiven: null,
      depotId: data.depotId ?? null,
      cashierShiftId: data.cashierShiftId ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.push(rec);
    return { ...rec };
  }
  async findById(id: string): Promise<PaymentRecord | null> {
    const row = this.rows.find((r) => r.id === id);
    return row ? { ...row } : null;
  }
  async findActiveByOrder(orderId: string): Promise<PaymentRecord | null> {
    const row = this.rows.find((r) => r.orderId === orderId && ACTIVE.includes(r.status));
    return row ? { ...row } : null;
  }
  async findStalePending(
    before: Date,
    methods: readonly PaymentMethod[],
    limit: number,
  ): Promise<PaymentRecord[]> {
    return this.rows
      .filter(
        (r) =>
          r.status === PaymentStatus.PENDING &&
          methods.includes(r.method) &&
          r.createdAt.getTime() < before.getTime() &&
          !r.proofUrl,
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }
  /** Ids the reminder / unconfirmed-notice claims were taken for (the "already told" markers). */
  reminded = new Set<string>();
  unconfirmedTold = new Set<string>();
  async findReminderDue(
    before: Date,
    after: Date,
    methods: readonly PaymentMethod[],
    limit: number,
  ): Promise<PaymentRecord[]> {
    return this.rows
      .filter(
        (r) =>
          r.status === PaymentStatus.PENDING &&
          methods.includes(r.method) &&
          r.createdAt.getTime() < before.getTime() &&
          r.createdAt.getTime() >= after.getTime() &&
          !this.reminded.has(r.id) &&
          !r.proofUrl,
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }
  async claimReminder(id: string): Promise<boolean> {
    const row = this.rows.find((r) => r.id === id);
    if (!row || row.status !== PaymentStatus.PENDING || this.reminded.has(id)) return false;
    this.reminded.add(id);
    return true;
  }
  async findPaidSince(after: Date, limit: number): Promise<PaymentRecord[]> {
    return this.rows
      .filter(
        (r) =>
          r.status === PaymentStatus.PAID &&
          r.paidAt !== null &&
          r.paidAt.getTime() >= after.getTime() &&
          r.refundApproval !== RefundApproval.PENDING,
      )
      .sort((a, b) => b.paidAt!.getTime() - a.paidAt!.getTime())
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }
  async findUnconfirmedCandidates(
    before: Date,
    after: Date,
    methods: readonly PaymentMethod[],
    limit: number,
  ): Promise<PaymentRecord[]> {
    return this.rows
      .filter(
        (r) =>
          r.status === PaymentStatus.PAID &&
          methods.includes(r.method) &&
          r.paidAt !== null &&
          r.paidAt.getTime() < before.getTime() &&
          r.paidAt.getTime() >= after.getTime() &&
          !this.unconfirmedTold.has(r.id),
      )
      .sort((a, b) => a.paidAt!.getTime() - b.paidAt!.getTime())
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }
  async claimUnconfirmedNotice(id: string): Promise<boolean> {
    if (!this.rows.some((r) => r.id === id) || this.unconfirmedTold.has(id)) return false;
    this.unconfirmedTold.add(id);
    return true;
  }
  async findByReference(reference: string): Promise<PaymentRecord | null> {
    const row = this.rows.find((r) => r.reference === reference);
    return row ? { ...row } : null;
  }
  async search(
    query: PaymentQuery,
  ): Promise<{ items: PaymentRecord[]; total: number; nextCursor: string | null }> {
    const all = this.rows
      .filter((r) => !query.customerId || r.customerId === query.customerId)
      .filter((r) => !query.orderId || r.orderId === query.orderId)
      .filter((r) => !query.status || r.status === query.status)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    // Models the real repository: a cursor seeks past that row and ignores `page`.
    const start = query.cursor
      ? all.findIndex((r) => r.id === query.cursor) + 1
      : (query.page - 1) * query.limit;
    const items = all.slice(start, start + query.limit);
    return {
      items: items.map((r) => ({ ...r })),
      total: all.length,
      nextCursor: items.length === query.limit ? (items[items.length - 1]?.id ?? null) : null,
    };
  }
  // PLP-13: the fake never needs per-order rows; the service test spies the repository.
  async refundedByOrder(): Promise<{ depotId: string; orderId: string; refundedIdr: number }[]> {
    return [];
  }
  // CA-2-59: sums this fake's own refunded rows, so the network P&L's arithmetic is
  // exercised against real numbers rather than a stub that always answers zero.
  async refundedTotalForOrder(orderId: string): Promise<number> {
    return this.rows
      .filter(
        (r) =>
          r.orderId === orderId &&
          r.status === PaymentStatus.REFUNDED &&
          (r as unknown as { refundSettledAt?: Date | null }).refundSettledAt,
      )
      .reduce((s, r) => s + Math.round(r.refundedAmount ?? r.amount), 0);
  }
  /** HD-6 A3 mirror of the real readers: PAID whole, REFUNDED = amount - refunded part, >= 0. */
  private kept(r: PaymentRecord): number {
    if (r.status === PaymentStatus.PAID) return r.amount;
    if (r.status === PaymentStatus.REFUNDED) return Math.max(r.amount - (r.refundedAmount ?? r.amount), 0);
    return 0;
  }
  async refundedTotalByDepot(
    depotIds: readonly string[],
    from: Date,
    to: Date,
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const p of this.rows) {
      const row = p as unknown as {
        depotId?: string | null;
        status?: string;
        refundedAt?: Date | null;
        refundedAmount?: unknown;
      };
      if (!row.depotId || row.status !== 'REFUNDED' || !row.refundedAt) continue;
      if (!depotIds.includes(row.depotId)) continue;
      if (row.refundedAt < from || row.refundedAt >= to) continue;
      out.set(row.depotId, (out.get(row.depotId) ?? 0) + Math.round(Number(row.refundedAmount ?? 0)));
    }
    return out;
  }

  async refundCountsByCustomer(
    from: Date,
    to: Date,
    minRefunds: number,
  ): Promise<{ customerId: string; refunds: number; amountIdr: number }[]> {
    const byCustomer = new Map<string, { refunds: number; amountIdr: number }>();
    for (const r of this.rows) {
      if (r.status !== PaymentStatus.REFUNDED || !r.refundedAt) continue;
      if (r.refundedAt < from || r.refundedAt > to) continue;
      const row = byCustomer.get(r.customerId) ?? { refunds: 0, amountIdr: 0 };
      row.refunds += 1;
      row.amountIdr += Math.round(r.refundedAmount ?? 0);
      byCustomer.set(r.customerId, row);
    }
    return [...byCustomer.entries()]
      .filter(([, v]) => v.refunds >= minRefunds)
      .map(([customerId, v]) => ({ customerId, ...v }))
      .sort((a, b) => b.refunds - a.refunds);
  }

  async findByOrderIds(orderIds: string[]): Promise<PaymentRecord[]> {
    return this.rows
      .filter((r) => orderIds.includes(r.orderId))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((r) => ({ ...r }));
  }
  async listPendingRefunds(query: {
    page: number;
    limit: number;
  }): Promise<{ items: PaymentRecord[]; total: number }> {
    const all = this.rows
      .filter((r) => r.refundApproval === RefundApproval.PENDING)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    const start = (query.page - 1) * query.limit;
    return {
      items: all.slice(start, start + query.limit).map((r) => ({ ...r })),
      total: all.length,
    };
  }
  /** HD-6 H2: a plain mirror of the three readers, over this fake's rows. */
  async moneyByOrder(
    kind: 'collected' | 'pending' | 'refunded',
    window: { from: Date; to: Date },
    limit: number,
    aging: { asOf: Date; tz: string; maxDays: readonly number[] },
    depotIds: readonly string[] = [],
  ): Promise<MoneyOrderRow[]> {
    const day = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: aging.tz }).format(d);
    const within = (d: Date | null) => !!d && d >= window.from && d < window.to;
    const out = new Map<string, MoneyOrderRow>();
    for (const r of this.rows) {
      let amount = 0;
      let at: Date | null = null;
      let bucket = 0;
      if (kind === 'collected' && (r.status === PaymentStatus.PAID || r.status === PaymentStatus.REFUNDED)) {
        amount = this.kept(r);
        at = r.paidAt;
      } else if (kind === 'pending' && r.status === PaymentStatus.PENDING) {
        amount = r.amount;
        at = r.createdAt;
        const age = Math.max(0, Math.round((Date.parse(day(aging.asOf)) - Date.parse(day(r.createdAt))) / 86_400_000));
        const found = aging.maxDays.findIndex((m) => age <= m);
        bucket = found === -1 ? aging.maxDays.length : found;
      } else if (kind === 'refunded' && r.status === PaymentStatus.REFUNDED) {
        amount = r.refundedAmount ?? r.amount;
        at = r.refundedAt;
      }
      if (!within(at) || (kind === 'collected' && amount <= 0)) continue;
      if (r.depotId && !depotIds.includes(r.depotId)) continue;
      const key = `${r.orderId}#${r.depotId}#${r.method}#${bucket}`;
      const row = out.get(key) ?? { orderId: r.orderId, counterDepotId: r.depotId, method: r.method, bucket, amountIdr: 0, count: 0, lastPaidAt: null };
      row.amountIdr += Math.round(amount);
      row.count += 1;
      if (kind === 'collected' && at && (!row.lastPaidAt || at > row.lastPaidAt)) row.lastPaidAt = at;
      out.set(key, row);
    }
    return [...out.values()].slice(0, limit);
  }
  async aggregateUnsettledAging(
    asOf: Date,
    tz: string,
    maxDays: readonly number[],
  ): Promise<UnsettledAgingCell[]> {
    const day = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(d);
    const cells = new Map<string, UnsettledAgingCell>();
    for (const r of this.rows) {
      if (r.status !== PaymentStatus.PENDING) continue;
      const age = Math.max(
        0,
        Math.round((Date.parse(day(asOf)) - Date.parse(day(r.createdAt))) / 86_400_000),
      );
      const found = maxDays.findIndex((limit) => age <= limit);
      const bucket = found === -1 ? maxDays.length : found;
      const key = `${r.method}#${bucket}`;
      const cell = cells.get(key) ?? { method: r.method, bucket, amount: 0, count: 0 };
      cell.amount += r.amount;
      cell.count += 1;
      cells.set(key, cell);
    }
    return [...cells.values()];
  }

  async aggregateUnsettledByMethod(range: DateRange): Promise<UnsettledMethodAggregate[]> {
    const map = new Map<PaymentMethod, { amount: number; count: number }>();
    for (const r of this.rows) {
      if (r.status !== PaymentStatus.PENDING) continue;
      if (range.from && r.createdAt < range.from) continue;
      if (range.to && r.createdAt > range.to) continue;
      const e = map.get(r.method) ?? { amount: 0, count: 0 };
      e.amount += r.amount;
      e.count += 1;
      map.set(r.method, e);
    }
    return [...map.entries()].map(([method, v]) => ({ method, ...v }));
  }

  async aggregateRevenueByMethod(range: DateRange): Promise<UnsettledMethodAggregate[]> {
    const map = new Map<PaymentMethod, { amount: number; count: number }>();
    for (const r of this.rows) {
      if (this.kept(r) <= 0) continue;
      if (range.from && r.createdAt < range.from) continue;
      if (range.to && r.createdAt > range.to) continue;
      const e = map.get(r.method) ?? { amount: 0, count: 0 };
      e.amount += this.kept(r);
      e.count += 1;
      map.set(r.method, e);
    }
    return [...map.entries()].map(([method, v]) => ({ method, ...v }));
  }

  async cashByOrder(orderIds: string[]): Promise<{ orderId: string; amountIdr: number }[]> {
    const set = new Set(orderIds);
    const by = new Map<string, number>();
    for (const r of this.rows) {
      if (!set.has(r.orderId)) continue;
      if (r.method !== PaymentMethod.CASH || this.kept(r) <= 0) continue;
      by.set(r.orderId, (by.get(r.orderId) ?? 0) + this.kept(r));
    }
    return [...by.entries()].map(([orderId, amountIdr]) => ({ orderId, amountIdr }));
  }

  async sumDepotCash(
    depotId: string,
    range: { from?: Date; to?: Date },
    cashierShiftId?: string,
  ): Promise<CashCollectedSummary> {
    // C2: mirrors the real query. Named a shift, a row belongs to it either by carrying its
    // id or by predating the column and falling in the window; named none, it is the whole
    // depot over the window as before.
    const inWindow = (r: PaymentRecord) =>
      (!range.from || (r.paidAt !== null && r.paidAt >= range.from)) &&
      (!range.to || (r.paidAt !== null && r.paidAt <= range.to));
    const matched = this.rows.filter(
      (r) =>
        r.depotId === depotId &&
        r.method === PaymentMethod.CASH &&
        this.kept(r) > 0 &&
        (cashierShiftId
          ? r.cashierShiftId === cashierShiftId || (r.cashierShiftId === null && inWindow(r))
          : inWindow(r)),
    );
    return { total: matched.reduce((s, r) => s + this.kept(r), 0), count: matched.length };
  }

  async update(id: string, patch: PaymentStatusPatch): Promise<PaymentRecord> {
    const row = this.rows.find((r) => r.id === id)!;
    Object.assign(row, patch, { updatedAt: nextDate() });
    return { ...row };
  }

  /** Compare-and-set (B-9): applies the patch only if the row is still in `expected`. */
  async updateIfStatus(
    id: string,
    expected: PaymentStatus[],
    patch: PaymentStatusPatch,
    onlyIf?: { refundApproval?: RefundApproval; noProof?: boolean },
  ): Promise<PaymentRecord | null> {
    const row = this.rows.find((r) => r.id === id);
    if (!row || !expected.includes(row.status)) return null;
    if (onlyIf?.refundApproval && row.refundApproval !== onlyIf.refundApproval) return null;
    if (onlyIf?.noProof && row.proofUrl) return null;
    Object.assign(row, patch, { updatedAt: nextDate() });
    return { ...row };
  }
}

export class FakeGateway implements PaymentGatewayPort {
  /** O5: set false to stand in for production, where no gateway URL is configured. */
  configured = true;
  throwOnCharge = false;
  throwOnRefund = false;
  charges: ChargeRequest[] = [];

  isConfigured(): boolean {
    return this.configured;
  }

  async createCharge(request: ChargeRequest): Promise<ChargeResult> {
    if (this.throwOnCharge) {
      throw new Error('gateway down');
    }
    this.charges.push(request);
    return {
      reference: `REF-${request.paymentId.slice(0, 8)}`,
      instruction: `Pay ${request.amount} via ${request.method}.`,
      raw: JSON.stringify({ ok: true }),
    };
  }
  /** Every gateway refund actually sent. Money leaves per entry, so length is the assertion. */
  refunds: { reference: string; amount: number }[] = [];
  async refund(reference: string, amount: number): Promise<RefundResult> {
    if (this.throwOnRefund) {
      throw new Error('refund gateway down');
    }
    this.refunds.push({ reference, amount });
    return { reference: `RFN-${reference}`, raw: JSON.stringify({ refunded: amount }) };
  }
}

export class FakeOrderCoordination implements OrderCoordinationPort {
  confirmedOrderIds: string[] = [];
  refunded: { orderId: string; amount: number }[] = [];
  /** null = coordination disabled (validation skipped); a number = authoritative order total. */
  orderTotal: number | null = null;
  /** PAY-4: whose order it is. Defaults to the customer every test pays as. */
  orderCustomerId: string | null = null;
  orderDepotId: string | null = null;
  /** Self-pickup ("ambil sendiri"): the order is collected at the depot, not delivered. */
  orderIsPickup = false;
  /** HD-4: tracking token -> the order behind it; an Error makes the read throw. */
  tracked = new Map<string, TrackedOrder | Error>();
  async orderByTrackingToken(token: string): Promise<TrackedOrder | null> {
    const hit = this.tracked.get(token);
    if (hit instanceof Error) throw hit;
    return hit ?? null;
  }
  async getOrderTotal(): Promise<number | null> {
    return this.orderTotal;
  }
  async getOrderForPayment(): Promise<{
    total: number;
    customerId: string | null;
    depotId: string | null;
    isPickup: boolean;
  } | null> {
    return this.orderTotal === null
      ? null
      : {
          total: this.orderTotal,
          customerId: this.orderCustomerId,
          depotId: this.orderDepotId,
          isPickup: this.orderIsPickup,
        };
  }
  async confirmPaid(orderId: string): Promise<void> {
    this.confirmedOrderIds.push(orderId);
  }
  async notifyRefunded(orderId: string, amount: number): Promise<void> {
    this.refunded.push({ orderId, amount });
  }
  notices: {
    orderId: string;
    kind: 'FAILED' | 'REMINDER' | 'PROOF_UPLOADED' | 'UNCONFIRMED';
    amount: number;
    reason?: 'REJECTED' | 'EXPIRED';
  }[] = [];
  async notifyPaymentEvent(
    orderId: string,
    kind: 'FAILED' | 'REMINDER' | 'PROOF_UPLOADED' | 'UNCONFIRMED',
    amount: number,
    reason?: 'REJECTED' | 'EXPIRED',
  ): Promise<void> {
    this.notices.push({ orderId, kind, amount, ...(reason ? { reason } : {}) });
  }
  /** orderId -> depot. Absent = order-service could not say (the caller fails closed). */
  orderDepots = new Map<string, string>();
  async getOrderDepot(orderId: string): Promise<string | null> {
    return this.orderDepots.get(orderId) ?? null;
  }
  /** Orders the fake answers as existing without a depot; ids it has never heard of are missing. */
  depotlessOrders = new Set<string>();
  strictFails = false;
  async getOrderDepotsStrict(orderIds: string[]): Promise<Map<string, string | null>> {
    if (this.strictFails) throw new Error('order-service down');
    const out = new Map<string, string | null>();
    for (const id of orderIds) {
      if (this.orderDepots.has(id)) out.set(id, this.orderDepots.get(id)!);
      else if (this.depotlessOrders.has(id)) out.set(id, null);
      else throw new UnknownOrdersError([id]);
    }
    return out;
  }
  async getOrderDepots(orderIds: string[]): Promise<Map<string, string>> {
    return new Map(
      orderIds
        .filter((id) => this.orderDepots.has(id))
        .map((id) => [id, this.orderDepots.get(id)!]),
    );
  }
  /** orderId -> HM-… number. Empty = order-service could not be read (fail-soft). */
  orderNumbers = new Map<string, string>();
  async getOrderNumbers(orderIds: string[]): Promise<Map<string, string>> {
    return new Map(
      orderIds
        .filter((id) => this.orderNumbers.has(id))
        .map((id) => [id, this.orderNumbers.get(id)!]),
    );
  }
  /*
   * CA-2-34: orderId -> status. ABSENT is the interesting case, not an oversight — the
   * rejection guard treats "order-service could not say" as a refusal, so a fake that
   * always answered would hide exactly the branch that protects the customer.
   */
  orderStatuses = new Map<string, string>();
  async getOrderStatuses(orderIds: string[]): Promise<Map<string, string>> {
    return new Map(
      orderIds
        .filter((id) => this.orderStatuses.has(id))
        .map((id) => [id, this.orderStatuses.get(id)!]),
    );
  }
  /** Empty = no imported history (or order-service unreachable) — fail-soft, like the rest. */
  historicalByMethod: { method: string; orders: number; revenue: number }[] = [];
  async getHistoricalRevenueByMethod(): Promise<
    { method: string; orders: number; revenue: number }[]
  > {
    return this.historicalByMethod;
  }
}

export const WEBHOOK_SECRET = 'test-webhook-secret-01';

export function buildTestConfig(overrides: Record<string, string> = {}): PaymentConfigService {
  const env: Record<string, string> = {
    NODE_ENV: 'test',
    PAYMENT_SERVICE_PORT: '3005',
    PAYMENT_DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=public',
    JWT_ACCESS_SECRET: 'test-access-secret-that-is-long-enough-01',
    PAYMENT_GATEWAY_BASE_URL: '',
    PAYMENT_GATEWAY_API_KEY: '',
    PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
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
  return new PaymentConfigService(fake as unknown as ConfigService);
}
