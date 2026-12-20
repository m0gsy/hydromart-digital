/** order-service's `internal/values` refuses more ids than this in one call (its DTO's ArrayMaxSize). */
export const ORDER_STATUS_BATCH = 500;

/** What order-service says about one order that exists. */
export interface OrderState {
  status: string;
  /** The depot the order sits at now; null while it is routed to none. */
  depotId: string | null;
}

/**
 * INV-2: what order-service says about a batch of orders, for the hold sweep.
 *
 * The map has one entry per order that EXISTS. An id the map lacks is an order order-service says
 * it does not have, and only a successful, well-formed answer can say so: a wrong URL, a renamed
 * route, a timeout, a 5xx or a body of the wrong shape answers `null`, never an empty map. That
 * difference is all that stands between "no such order" and releasing every hold in the network.
 */
export interface OrderStatusPort {
  statuses(orderIds: readonly string[]): Promise<Map<string, OrderState> | null>;
}
