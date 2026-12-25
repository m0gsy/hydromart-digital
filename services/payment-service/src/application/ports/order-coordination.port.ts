/**
 * Notifies order-service that an order's payment has settled PAID so it can confirm
 * the order (CREATED→CONFIRMED, firing the customer's ORDER_CONFIRMED WhatsApp).
 * Called over the internal service-auth path. Implementations MUST fail open: the
 * payment is already settled, so an order-confirm hiccup must never surface as a
 * payment error. Idempotent on the order side.
 */
/** `getOrderDepotsStrict` asked for orders order-service does not know (ids only, no personal data). */
export class UnknownOrdersError extends Error {
  constructor(readonly orderIds: readonly string[]) {
    super(`order-service did not know ${orderIds.length} order(s)`);
  }
}

/** HD-4: the order behind a tracking link, as order-service's internal route names it. */
export interface TrackedOrder {
  orderId: string;
  customerId: string;
  depotId: string | null;
  status: string;
  waPaymentMethod: 'CASH' | 'QRIS' | null;
  total: number;
}

export interface OrderCoordinationPort {
  /**
   * HD-4: the order a tracking link points at, for a receipt uploaded from that link. Null for a
   * link order-service does not know. Throws when order-service cannot be asked (coordination
   * off, unreachable, an unreadable answer): a receipt is never taken for an order nobody named.
   */
  orderByTrackingToken(token: string): Promise<TrackedOrder | null>;
  confirmPaid(orderId: string): Promise<void>;
  /**
   * Reads an order's authoritative total to validate a client-supplied payment amount
   * before charging (SEC-1, price-tampering). Returns null only when the coordination
   * path is not configured (dev/no order-service) — the caller then skips validation.
   * A configured-but-failing fetch MUST throw so a mispriced payment is never created.
   */
  getOrderTotal(orderId: string): Promise<number | null>;
  /**
   * Tells order-service something happened to this order's payment, so the right person
   * hears of it: the buyer (failed, still waiting) or the depot (a receipt to verify). The
   * contact details live on the order, so the words are chosen over there. Fail-open like
   * `confirmPaid`: the payment change is already committed.
   */
  notifyPaymentEvent(
    orderId: string,
    kind: 'FAILED' | 'REMINDER' | 'PROOF_UPLOADED' | 'UNCONFIRMED',
    amount: number,
    reason?: 'REJECTED' | 'EXPIRED',
  ): Promise<void>;
  /**
   * PAY-4: the order's total AND who it belongs to, for the ownership check `initiate`
   * could not make. Null with the same meaning as `getOrderTotal`: coordination is not
   * configured (dev), so the caller skips both checks rather than refusing every payment.
   *
   * `isPickup`: the customer collects it at the depot ("ambil sendiri") instead of having it
   * delivered. False when order-service does not say, so an older order-service reads as "no
   * pickup" and every payment is judged exactly as it was before the field existed.
   */
  getOrderForPayment(orderId: string): Promise<{
    total: number;
    customerId: string | null;
    depotId: string | null;
    isPickup: boolean;
  } | null>;
  /**
   * Records a settled refund amount on the order so order-service can report refunds
   * per depot (reconciliation 22a). Same fail-open contract as confirmPaid: the refund
   * is already settled, so a coordination hiccup must never surface as a payment error.
   */
  notifyRefunded(orderId: string, amount: number): Promise<void>;
  /**
   * Human-readable HM-… numbers for a batch of order ids (§G-3). The refund queue is the
   * one screen in the console that had no order number on it, because payment rows carry
   * only the id — HQ was approving refunds against eight hex characters.
   *
   * Fails SOFT: an id with no number simply stays absent from the map, and the queue
   * falls back to the short id. A refund decision must never be blocked by a decoration.
   */
  getOrderNumbers(orderIds: string[]): Promise<Map<string, string>>;
  /**
   * CA-2-34: the current status of a batch of orders, for the refund queue.
   *
   * A cancelled order that was paid gets its money back — that is the owner's rule — so a
   * REJECTION on one has to be refused. A payment row knows nothing about the order beyond
   * its id, so this is the only way to ask.
   *
   * Fails SOFT here, like `getOrderNumbers`: an id that could not be read simply stays out
   * of the map. The CALLER decides what an absent answer means, and for the rejection path
   * it means "refuse" — see `rejectRefund`. Decorating a queue and blocking a decision are
   * different jobs, and only one of them may be wrong in the customer's favour.
   */
  getOrderStatuses(orderIds: string[]): Promise<Map<string, string>>;
  /**
   * The depot an order belongs to, or null if it is unassigned, unknown, or order-service
   * could not be reached (AUTHZ-2).
   *
   * Fails CLOSED at the caller, not here: `null` means "cannot prove this money is yours",
   * and a depot-scoped caller is refused on it. Only asked when the caller IS depot-scoped,
   * so the finance/HQ settlement path costs no extra round trip.
   */
  getOrderDepot(orderId: string): Promise<string | null>;
  /**
   * PAY-2/PAY-3: the depot of each order in a batch, in one round trip. Fails SOFT — an
   * order that could not be read is simply absent — and the caller treats absent as
   * "not yours", exactly like `getOrderDepot`'s null.
   */
  getOrderDepots(orderIds: string[]): Promise<Map<string, string>>;
  /**
   * HD-6 H2: like `getOrderDepots`, but for a report that must not answer from a partial read.
   * Every id comes back as a key: a depot id, or null for an order that exists and has no depot
   * (an unassigned order: legitimately placed nowhere). THROWS when order-service is unwired,
   * cannot be reached, answers non-2xx, or leaves any asked id out of its answer (no such order).
   * Asks in batches of 500, the most `internal/values` takes.
   */
  getOrderDepotsStrict(orderIds: string[]): Promise<Map<string, string | null>>;
  /**
   * Owner decision, 2026-10-02: imported pre-Hydromart sales history counts toward the
   * revenue-by-method report. The history lives in order-service's own database, not
   * here, so this asks it the same way the depot/product groupings already do. Fails
   * SOFT (empty array) — a report that cannot be enriched still shows the live totals,
   * rather than the whole method breakdown failing over one unreachable call.
   */
  getHistoricalRevenueByMethod(
    range: { from?: Date; to?: Date },
  ): Promise<{ method: string; orders: number; revenue: number }[]>;
}
