import { Inject, Injectable, Logger } from '@nestjs/common';

import { DepotConfigService } from '../../config/depot-config.service';
import { InventoryRepository, StaleHoldRecord } from '../ports/inventory.repository';
import { ORDER_STATUS_BATCH, OrderStatusPort } from '../ports/order-status.port';
import { DEPOT_TOKENS } from '../tokens';

/** One round asks about this many orders at most; it is what order-service takes in one call. */
const MAX_ORDERS_PER_ROUND = ORDER_STATUS_BATCH;

/**
 * Order statuses (order-service's words) whose holds nobody will ever settle. Only these two are
 * released on a status. Any other value, including one order-service adds later, leaves the
 * hold alone: a hold kept too long costs sellable stock, a hold released too early oversells.
 */
const NEVER_SETTLED = new Set(['CANCELLED', 'VOIDED']);
/** The goods left the depot: the hold is waiting for a stock consume that has not landed. */
const GOODS_LEFT = new Set(['DELIVERED', 'COMPLETED']);

/**
 * One round of the hold sweep. Every counter but `capped` and `ok` counts ORDERS, and
 * released + kept + stuck + failed = orders. `ok` follows the other sweeps (J7): false only when
 * the round failed at something and accomplished nothing, so a round with nothing to do is ok.
 */
export interface HoldReconcileResult {
  /** Orders that hold stock past the threshold and were looked at. */
  orders: number;
  /**
   * Orders whose stale holds were all released: cancelled, voided or nonexistent, or moved to
   * another depot with no stale hold left at their own.
   */
  released: number;
  /** Orders still in flight, left alone (any holds on a depot they moved away from released). */
  kept: number;
  /** DELIVERED/COMPLETED orders still holding stock: not released, logged as an error. */
  stuck: number;
  /** Orders that could not be judged (status unreadable) or whose release failed. */
  failed: number;
  /** The round was full: older orders were looked at first, the rest wait for the next one. */
  capped: boolean;
  ok: boolean;
}

/**
 * INV-2: gives back stock holds that no order will ever settle.
 *
 * Checkout holds stock BEFORE the order row exists, and every release is fail-open, so an order
 * that was cancelled or voided with a failed release, or never written at all (the reserve
 * committed after order-service had already timed out), left its hold ACTIVE for good. Each one
 * permanently lowers sellable stock, and nothing else ever gave one back.
 *
 * Holds older than DEPOT_HOLD_RECONCILE_MINUTES are grouped by order and the orders asked about
 * in one call. Per order:
 *
 *  - CANCELLED or VOIDED, or order-service answered and does not list it: release its holds.
 *    "Does not list it" counts only because the answer was successful and well-formed (see
 *    OrderStatusPort); an unreadable answer is not that.
 *  - routed to another depot now: release its holds on every other depot. Those are the old
 *    depot's holds of a reroute whose release failed (order-service's `rerouteDepot` releases
 *    fail-open, after the move), and nothing will ever settle them there: the order is consumed
 *    at its new depot. Its holds at its own depot are then judged like any other's, below.
 *  - DELIVERED or COMPLETED: the goods left, so the hold is waiting for a consume that failed.
 *    Releasing it would count stock as free that is already gone, so it stays, is counted
 *    apart and logged as an error naming the order.
 *  - anything else: still in flight, left alone.
 *  - no verdict at all: nothing is released.
 *
 * Idempotent and safe to repeat: a hold is released by a compare-and-set on ACTIVE, so a hold
 * settled meanwhile (a late cancel, a consume) is never touched twice and never un-settled.
 *
 * ponytail: no index covers (status, createdAt), so the hourly read scans stock_reservations;
 * fine for hundreds of thousands of rows, add a partial index on ACTIVE when it stops being.
 * One round takes the 500 oldest orders: if more than that stay live past the threshold, newer
 * strays wait (`capped` says so); page through them then.
 */
@Injectable()
export class HoldReconcileService {
  private readonly logger = new Logger(HoldReconcileService.name);

  constructor(
    @Inject(DEPOT_TOKENS.InventoryRepository) private readonly inventory: InventoryRepository,
    @Inject(DEPOT_TOKENS.OrderStatus) private readonly orderStatus: OrderStatusPort,
    private readonly config: DepotConfigService,
  ) {}

  async reconcile(now: Date = new Date()): Promise<HoldReconcileResult> {
    const result: HoldReconcileResult = {
      orders: 0,
      released: 0,
      kept: 0,
      stuck: 0,
      failed: 0,
      capped: false,
      ok: true,
    };
    const cutoff = new Date(now.getTime() - this.config.holdReconcileMinutes * 60_000);
    // Not caught: a database that cannot be read is a round that did not work, and the
    // scheduler must see an error rather than a quiet {orders: 0}.
    const holds = await this.inventory.listStaleHolds(cutoff, MAX_ORDERS_PER_ROUND);

    const byOrder = new Map<string, StaleHoldRecord[]>();
    for (const hold of holds) byOrder.set(hold.orderId, [...(byOrder.get(hold.orderId) ?? []), hold]);
    result.orders = byOrder.size;
    result.capped = byOrder.size >= MAX_ORDERS_PER_ROUND;
    if (byOrder.size === 0) return result;

    const states = await this.orderStatus.statuses([...byOrder.keys()]);
    if (!states) {
      // No verdict is not "no such order": leave every hold, and say the round did nothing.
      result.failed = byOrder.size;
      result.ok = false;
      this.logger.warn(`INV-2: order statuses unreadable; left ${byOrder.size} order(s) alone`);
      return result;
    }

    for (const [orderId, orderHolds] of byOrder) {
      const order = states.get(orderId);
      if (!order || NEVER_SETTLED.has(order.status)) {
        if (await this.release(orderId, orderHolds, order?.status ?? 'no such order', result)) {
          result.released += 1;
        }
        continue;
      }
      // A hold on a depot the order no longer sits at: the old depot's, left by a reroute.
      const away =
        order.depotId === null ? [] : orderHolds.filter((h) => h.depotId !== order.depotId);
      if (away.length > 0) {
        if (!(await this.release(orderId, away, `moved to depot ${order.depotId}`, result))) continue;
        if (away.length === orderHolds.length) {
          result.released += 1;
          continue;
        }
      }
      const home = orderHolds.length - away.length;
      if (GOODS_LEFT.has(order.status)) {
        result.stuck += 1;
        this.logger.error(
          `INV-2: order ${orderId} is ${order.status} but still holds stock on ${home} line(s); ` +
            'the goods left and the stock consume has not landed. Not released.',
        );
      } else {
        result.kept += 1;
      }
    }
    result.ok = result.failed === 0 || result.released > 0;
    return result;
  }

  /** Releases `holds`. False, with the order counted as failed, when one could not be released. */
  private async release(
    orderId: string,
    holds: StaleHoldRecord[],
    why: string,
    result: HoldReconcileResult,
  ): Promise<boolean> {
    try {
      for (const hold of holds) {
        await this.inventory.releaseReservation(hold.itemId, hold.orderId);
      }
    } catch (error) {
      result.failed += 1;
      this.logger.warn(`INV-2: holds of order ${orderId} not released: ${(error as Error).message}`);
      return false;
    }
    this.logger.log(`INV-2: released ${holds.length} stale hold(s) of order ${orderId} (${why})`);
    return true;
  }
}
