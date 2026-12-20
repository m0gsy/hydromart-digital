import { randomUUID } from 'node:crypto';

import { AuthenticatedUser } from '@hydromart/platform';

import { OrderService } from '../../src/application/services/order.service';
import { VoidWindowClosedError } from '../../src/domain/errors';
import { OrderStatus } from '../../src/domain/order-status';
import { OutboxService } from '../../src/application/services/outbox.service';
import {
  FakeCashierShift,
  FakeCustomerDirectory,
  FakeDepotDirectory,
  FakeDepotPricing,
  FakeForecastCoordination,
  FakeFranchiseRevenue,
  FakeGallonIssue,
  FakeInventory,
  FakeLoyaltyCoordination,
  FakeMembership,
  FakeNotification,
  FakePaymentReversal,
  FakePaymentsOfOrders,
  FakeProductCatalog,
  FakePromo,
  FakePromoAutoApply,
  FakeRecommendationCoordination,
  FakeReferralCoordination,
  FakeResellerDiscount,
  InMemoryCartRepository,
  InMemoryOrderRepository,
  InMemoryOutboxRepository,
  buildCartService,
  buildTestConfig,
} from '../support/fakes';

/*
 * C3 — a voided sale owes nothing.
 *
 * The four completion effects are written into the outbox in the same transaction as the
 * status that earns them (H-10), which is what makes them survive an outage. A void
 * reverses the sale — restocks the goods, reverses the points, backs the owner's credit out
 * — but left those rows PENDING. Ten minutes later the sweep ran them against an order that
 * no longer exists as revenue: the stock just returned was consumed again, the points just
 * reversed were awarded again, and the franchise owner was credited again for money handed
 * back over the counter.
 *
 * The cause is not the claim (see the plan's B10 correction): `deliver()` re-reads the
 * order and only asks whether it still EXISTS, never what state it is in.
 */

const DEPOT = '11111111-1111-4111-8111-111111111111';

describe('a voided counter sale owes nothing (C3)', () => {
  let orders: InMemoryOrderRepository;
  let outboxRepo: InMemoryOutboxRepository;
  let outbox: OutboxService;
  let inventory: FakeInventory;
  let loyalty: FakeLoyaltyCoordination;
  let franchiseRevenue: FakeFranchiseRevenue;
  let catalog: FakeProductCatalog;
  let service: OrderService;
  let shift: FakeCashierShift;
  let promo: FakePromo;
  let referral: FakeReferralCoordination;

  const operator: AuthenticatedUser = {
    sub: 'op-1',
    role: 'KEPALA_DEPOT' as never,
    phone: '08',
    depotId: DEPOT,
  };

  beforeEach(() => {
    orders = new InMemoryOrderRepository();
    outboxRepo = new InMemoryOutboxRepository();
    orders.outbox = outboxRepo;
    outbox = new OutboxService(outboxRepo, orders);
    const cart = new InMemoryCartRepository();
    catalog = new FakeProductCatalog();
    const depots = new FakeDepotDirectory();
    depots.owners.set(DEPOT, 'owner-1');
    inventory = new FakeInventory();
    loyalty = new FakeLoyaltyCoordination();
    franchiseRevenue = new FakeFranchiseRevenue();
    shift = new FakeCashierShift();
    promo = new FakePromo();
    referral = new FakeReferralCoordination();
    service = new OrderService(
      orders,
      cart,
      catalog,
      depots,
      new FakeDepotPricing(),
      loyalty,
      referral,
      new FakeMembership(),
      new FakeResellerDiscount(),
      new FakeCustomerDirectory(),
      new FakeNotification(),
      promo,
      new FakePromoAutoApply(),
      inventory,
      buildCartService(cart, catalog),
      buildTestConfig(),
      new FakeRecommendationCoordination(),
      new FakeForecastCoordination(),
      franchiseRevenue,
      new FakeGallonIssue(),
      shift,
      new FakePaymentReversal(),
      outbox,
      new FakePaymentsOfOrders(),
    );
  });

  /**
   * Sell over the counter with every completion effect failing, so the rows the sale owes
   * are still PENDING when the void lands — which is the whole window C3 is about. A sale
   * whose effects already landed is a different (and much rarer) problem.
   */
  const sellWithFailingEffects = async () => {
    inventory.consumeError = new Error('depot-service down');
    const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
    const order = await service.walkInSale(operator, {
      depotId: DEPOT,
      lines: [{ productId: product.id, quantity: 2 }],
      customerId: randomUUID(),
    });
    inventory.consumeError = null;
    // The fake repo runs its own clock, so "today" is pinned to the sale's own timestamp
    // — the void window is a calendar day and would otherwise be closed before it opened.
    return { order, now: new Date(order.createdAt.getTime() + 60 * 60 * 1000) };
  };

  it('cancels the rows the sale still owed rather than leaving them due', async () => {
    const { order, now } = await sellWithFailingEffects();
    expect(outboxRepo.rows.some((r) => r.status === 'PENDING')).toBe(true);

    await service.voidCounterSale(operator, order.id, 'Salah ukuran', now, 'Bearer t');

    const owed = outboxRepo.rows.filter((r) => r.status === 'PENDING');
    expect(owed).toHaveLength(0);
  });

  it('does not consume the stock it just handed back, ten minutes later', async () => {
    const { order, now } = await sellWithFailingEffects();
    await service.voidCounterSale(operator, order.id, 'Salah ukuran', now, 'Bearer t');
    const restocked = inventory.restockCalls.length;

    // The sweep, later. Nothing here is time-travel: the rows were due immediately.
    await outbox.processDue(new Date(now.getTime() + 10 * 60_000));

    expect(inventory.calls).toHaveLength(0);
    expect(inventory.restockCalls).toHaveLength(restocked);
  });

  it('does not award back the points it just reversed, or re-credit the owner', async () => {
    const { order, now } = await sellWithFailingEffects();
    await service.voidCounterSale(operator, order.id, 'Salah ukuran', now, 'Bearer t');
    // Against what stood BEFORE the sweep, not against zero: only the stock consume was
    // made to fail, so the other three effects legitimately landed at sale time. The
    // question is whether the sweep applies them a SECOND time.
    const awardsBefore = loyalty.calls.length;
    const postedBefore = franchiseRevenue.posted.length;

    await outbox.processDue(new Date(now.getTime() + 10 * 60_000));

    expect(loyalty.calls).toHaveLength(awardsBefore);
    expect(franchiseRevenue.posted).toHaveLength(postedBefore);
  });

  /*
   * The belt to the cancel's braces. A row already claimed by a sweep that was in flight
   * when the void landed cannot be cancelled — it is out of the table's hands by then — so
   * the handler itself refuses to apply a completion effect to an order that is no longer
   * completed.
   */
  it('refuses a row that escaped the cancel and reached the handler anyway', async () => {
    const { order, now } = await sellWithFailingEffects();
    await service.voidCounterSale(operator, order.id, 'Salah ukuran', now, 'Bearer t');

    const postedBefore = franchiseRevenue.posted.length;
    // A sweep already holding this row when the void landed cannot be called back — the
    // row is out of the table's hands by then. Put them all back as PENDING to stand for it.
    for (const row of outboxRepo.rows) {
      row.status = 'PENDING';
      row.nextAttemptAt = new Date(0);
    }
    await outbox.processDue(now);

    expect(inventory.calls).toHaveLength(0);
    expect(franchiseRevenue.posted).toHaveLength(postedBefore);
  });

  /*
   * The owner's ledger reversal used to be one inline call whose failure was swallowed: a
   * payout blip at the moment of the void left the owner credited for money handed back.
   * The void now writes a FRANCHISE_REVENUE_VOID row in the same transaction, which survives
   * the cancel of the completion effects and the "order is voided" skip, and retries.
   */
  it('keeps owing the owner a reversal after a payout outage, and delivers it later', async () => {
    const { order, now } = await sellWithFailingEffects();
    orders.onVoidOutbox = (rows) => outboxRepo.enqueue(rows);
    franchiseRevenue.voidError = new Error('payout down');

    await service.voidCounterSale(operator, order.id, 'Salah ukuran', now, 'Bearer t');

    const owed = outboxRepo.rows.filter((r) => r.status === 'PENDING');
    expect(owed.map((r) => r.topic)).toEqual([
      'FRANCHISE_REVENUE_VOID',
      'REFERRAL_REVERSE',
      'GALLON_ISSUE_VOID',
      'INVENTORY_RESTOCK',
      'LOYALTY_REVERSE',
    ]);
    expect(franchiseRevenue.voided).toHaveLength(0);

    franchiseRevenue.voidError = null;
    await outbox.processDue(new Date(now.getTime() + 10 * 60_000));

    expect(franchiseRevenue.voided.map((v) => v.orderId)).toEqual([order.id]);
    expect(outboxRepo.rows.find((r) => r.topic === 'FRANCHISE_REVENUE_VOID')!.status).toBe('DONE');
  });

  it('keeps the referral reversal owed when referral-service is down', async () => {
    const { order, now } = await sellWithFailingEffects();
    orders.onVoidOutbox = (rows) => outboxRepo.enqueue(rows);
    jest.spyOn(referral, 'reverse').mockRejectedValueOnce(new Error('referral down'));
    await service.voidCounterSale(operator, order.id, 'Salah ukuran', now, 'Bearer t');
    const row = outboxRepo.rows.find((r) => r.topic === 'REFERRAL_REVERSE')!;
    expect(row.status).toBe('PENDING');
    await outbox.processDue(new Date(now.getTime() + 10 * 60_000));
    expect(row.status).toBe('DONE');
    expect(referral.reversals).toContainEqual({ customerId: order.customerId, orderId: order.id });
  });

  /*
   * VOID-1: the points and the stock went back through one inline call each, behind a
   * swallowed catch. A loyalty or depot blip at the moment of the void left the voided sale's
   * points with the buyer and its units off the books for good.
   */
  it('keeps owing the points and the stock when loyalty and depot are down, and delivers both later', async () => {
    const { order, now } = await sellWithFailingEffects();
    orders.onVoidOutbox = (rows) => outboxRepo.enqueue(rows);
    loyalty.reverseError = new Error('loyalty down');
    inventory.restockError = new Error('depot down');

    await expect(
      service.voidCounterSale(operator, order.id, 'Salah ukuran', now, 'Bearer t'),
    ).resolves.toMatchObject({ status: OrderStatus.VOIDED });

    const row = (topic: string) => outboxRepo.rows.find((r) => r.topic === topic)!;
    expect(row('LOYALTY_REVERSE').status).toBe('PENDING');
    expect(row('INVENTORY_RESTOCK').status).toBe('PENDING');
    expect(loyalty.reversals).toHaveLength(0);
    expect(inventory.restockCalls).toHaveLength(0);

    loyalty.reverseError = null;
    inventory.restockError = null;
    await outbox.processDue(new Date(now.getTime() + 10 * 60_000));

    expect(row('LOYALTY_REVERSE').status).toBe('DONE');
    expect(row('INVENTORY_RESTOCK').status).toBe('DONE');
    expect(loyalty.reversals).toEqual([
      {
        customerId: order.customerId,
        orderId: order.id,
        reason: `Penjualan konter ${order.orderNumber} dibatalkan`,
      },
    ]);
    expect(inventory.restockCalls).toEqual([
      { depotId: DEPOT, orderId: order.id, items: [{ productId: order.items[0].productId, quantity: 2 }], authorization: '' },
    ]);
  });

  it('owes an anonymous sale no points back: the reversal row runs as a no-op', async () => {
    const product = catalog.seed({ id: randomUUID(), basePrice: 20000 });
    const order = await service.walkInSale(operator, {
      depotId: DEPOT,
      lines: [{ productId: product.id, quantity: 1 }],
    });
    const now = new Date(order.createdAt.getTime() + 60 * 60 * 1000);
    orders.onVoidOutbox = (rows) => outboxRepo.enqueue(rows);
    await service.voidCounterSale(operator, order.id, 'Salah ukuran', now, 'Bearer t');

    await outbox.processDue(new Date(now.getTime() + 10 * 60_000));

    expect(outboxRepo.rows.find((r) => r.topic === 'LOYALTY_REVERSE')!.status).toBe('DONE');
    expect(loyalty.reversals).toHaveLength(0);
  });

  it('the reversal handlers owe nothing for an order that is gone', async () => {
    const handlers = service as unknown as {
      reverseLoyaltyForVoid(id: string): Promise<void>;
      restockForVoid(id: string): Promise<void>;
    };
    await handlers.reverseLoyaltyForVoid(randomUUID());
    await handlers.restockForVoid(randomUUID());
    expect(loyalty.reversals).toHaveLength(0);
    expect(inventory.restockCalls).toHaveLength(0);
  });

  it('reverses a credit that landed while the sale was being voided', async () => {
    const { order, now } = await sellWithFailingEffects();
    // The push is in flight: the void lands between the sweep's guard and payout's answer.
    const realCompleted = franchiseRevenue.orderCompleted.bind(franchiseRevenue);
    jest.spyOn(franchiseRevenue, 'orderCompleted').mockImplementationOnce(async (event) => {
      await service.voidCounterSale(operator, order.id, 'Salah ukuran', now, 'Bearer t');
      franchiseRevenue.voided.length = 0;
      return realCompleted(event);
    });
    for (const row of outboxRepo.rows) {
      row.status = 'PENDING';
      row.nextAttemptAt = new Date(0);
    }
    // Reaches the handler directly, as a row the sweep was already holding does.
    await (service as unknown as { postFranchiseRevenue(id: string, a: string): Promise<void> })
      .postFranchiseRevenue(order.id, 'Bearer t')
      .catch(() => undefined);
    expect(franchiseRevenue.voided.map((v) => v.orderId)).toContain(order.id);
  });

  /**
   * C5 · the void window is the SHIFT, not the calendar day.
   *
   * The old rule's own comment claimed it prevented "voiding backwards into a shift somebody
   * already counted and signed off". It did not: two shifts happen in one day all the time.
   * The morning cashier counts, signs off and goes home, and until midnight their sales are
   * still voidable — the reversal lands in the AFTERNOON drawer while the morning's cash was
   * already booked, so the depot is overstated by the voided amount and nothing corrects it.
   *
   * The decisive test is the second one: same calendar day, different shift. It passes under
   * the old rule and must fail under it, which is the only way this cannot quietly regress.
   */
    /**
     * C4 · the buyer's voucher comes back with the goods and the money.
     *
     * `PromoPort` had no reversal method at all, so a void returned everything EXCEPT the
     * voucher: the redemption stayed burned and `usedCount` stayed incremented, so a
     * single-use voucher was spent on a sale that never happened.
     */
    describe('C4 · a void returns the voucher', () => {
      it('asks promo-service to release the redemption for that order', async () => {
        const { order, now } = await sellWithFailingEffects();

        await service.voidCounterSale(operator, order.id, 'Salah ukuran', now, 'Bearer t');

        expect(promo.releaseCalls).toEqual([order.id]);
      });

      /**
       * Fails OPEN, deliberately the opposite of the burn (B-6). A failed BURN leaves money
       * given away against a live voucher and must fail the checkout; a failed RELEASE
       * leaves one voucher un-returned on a sale that is ALREADY reversed. Blocking the
       * void over that would strand the buyer at the counter with neither goods nor refund.
       */
      it('still completes the void when promo-service cannot be reached', async () => {
        const { order, now } = await sellWithFailingEffects();
        promo.releaseError = new Error('promo-service down');

        await expect(
          service.voidCounterSale(operator, order.id, 'Salah ukuran', now, 'Bearer t'),
        ).resolves.toMatchObject({ status: OrderStatus.VOIDED });
      });
    });

    describe('C5 · voiding into a drawer that is still open', () => {
    it('allows a sale rung up during the shift that is still open', async () => {
      const { order } = await sellWithFailingEffects();
      shift.openedAt = new Date(order.createdAt.getTime() - 60 * 60 * 1000);

      await expect(
        service.voidCounterSale(operator, order.id, 'Salah ukuran', new Date(order.createdAt.getTime() + 60_000), 'Bearer t'),
      ).resolves.toMatchObject({ status: OrderStatus.VOIDED });
    });

    it('refuses a sale from an EARLIER shift on the SAME calendar day', async () => {
      const { order } = await sellWithFailingEffects();
      // The morning shift closed; this drawer opened after the sale was rung up.
      shift.openedAt = new Date(order.createdAt.getTime() + 60 * 60 * 1000);
      const now = new Date(order.createdAt.getTime() + 2 * 60 * 60 * 1000);

      await expect(
        service.voidCounterSale(operator, order.id, 'Salah ukuran', now, 'Bearer t'),
      ).rejects.toBeInstanceOf(VoidWindowClosedError);
    });

    it('refuses when no drawer is open at all — there is nothing to reverse into', async () => {
      const { order, now } = await sellWithFailingEffects();
      shift.open = false;

      await expect(
        service.voidCounterSale(operator, order.id, 'Salah ukuran', now, 'Bearer t'),
      ).rejects.toBeInstanceOf(VoidWindowClosedError);
    });
  });

});
