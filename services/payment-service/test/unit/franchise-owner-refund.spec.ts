import { randomUUID } from 'node:crypto';

import { ExecutionContext, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthenticatedUser, Role, RolesGuard } from '@hydromart/platform';

import { CourierDepositPort } from '../../src/application/ports/courier-deposit.port';
import { PaymentService } from '../../src/application/services/payment.service';
import {
  PartialRefundOnCancelledOrderError,
  RefundAwaitingCourierDepositError,
  RefundOnCancelledOrderError,
} from '../../src/domain/errors';
import { PaymentMethod, PaymentStatus, RefundApproval } from '../../src/domain/payment';
import { PaymentController } from '../../src/modules/payment.controller';
import {
  FakeGateway,
  FakeOrderCoordination,
  InMemoryPaymentRepository,
  buildTestConfig,
} from '../support/fakes';

// Owner decision 2026-12-29: a franchise owner decides every refund of the depots they own, alone.
// Customers pay the depot's own account, so it is their money. Another depot stays closed to them,
// and every other role keeps the threshold and the second pair of eyes.
describe('a franchise owner and the refunds of their own depot', () => {
  const OWN = randomUUID();
  const OTHER = randomUUID();
  const as = (role: Role): AuthenticatedUser =>
    ({ sub: `${role}-1`, role, phone: null, depotIds: [OWN] }) as unknown as AuthenticatedUser;
  const owner = as(Role.FRANCHISE_OWNER);

  let repo: InMemoryPaymentRepository;
  let orders: FakeOrderCoordination;
  let gateway: FakeGateway;
  let statusFor: jest.Mock;
  let service: PaymentService;

  beforeEach(() => {
    repo = new InMemoryPaymentRepository();
    orders = new FakeOrderCoordination();
    gateway = new FakeGateway();
    statusFor = jest.fn().mockResolvedValue('NONE');
    service = new PaymentService(repo, gateway, orders, buildTestConfig(), undefined, undefined, undefined, {
      statusFor,
    } as unknown as CourierDepositPort);
  });

  const paid = async (depotId: string, amount = 250_000, method = PaymentMethod.VA) => {
    const orderId = randomUUID();
    orders.orderDepots.set(orderId, depotId);
    orders.orderStatuses.set(orderId, 'DELIVERED');
    const payment = await service.initiate(randomUUID(), { orderId, method, amount });
    await service.confirm(payment.id, 'staff', amount);
    return payment;
  };
  const queued = async (depotId: string, method = PaymentMethod.VA, by = 'someone') => {
    const payment = await paid(depotId, 250_000, method);
    await service.refund(payment.id, by, 'galon bocor');
    return payment;
  };
  const row = (id: string) => repo.rows.find((r) => r.id === id)!;

  it('returns any sum at once, without the HQ queue', async () => {
    const payment = await paid(OWN);
    await expect(service.refund(payment.id, owner.sub, 'galon bocor', owner)).resolves.toMatchObject({
      status: PaymentStatus.REFUNDED,
      refundApproval: RefundApproval.NONE,
      refundedAmount: 250_000,
      refundReason: 'galon bocor',
    });
    const part = await paid(OWN);
    await expect(service.refund(part.id, owner.sub, 'sebagian', owner, 150_000)).resolves.toMatchObject({
      status: PaymentStatus.REFUNDED,
      refundedAmount: 150_000,
    });
    expect(gateway.refunds.map((r) => r.amount)).toEqual([250_000, 150_000]);
  });

  it('is refused the payment of another depot, and of an order nobody can place', async () => {
    const other = await queued(OTHER);
    const lost = await queued(OWN);
    orders.orderDepots.delete(lost.orderId);
    for (const { id } of [other, lost]) {
      await expect(service.refund(id, owner.sub, 'x', owner)).rejects.toThrow(ForbiddenException);
      await expect(service.approveRefund(id, owner.sub, { user: owner })).rejects.toThrow(ForbiddenException);
      await expect(service.rejectRefund(id, owner.sub, 'x', owner)).rejects.toThrow(ForbiddenException);
      expect(row(id)).toMatchObject({
        status: PaymentStatus.PAID,
        refundApproval: RefundApproval.PENDING,
      });
    }
    expect(gateway.refunds).toHaveLength(0);
  });

  it('settles a request somebody queued by refunding it, keeping the reason that was given', async () => {
    const payment = await queued(OWN);
    await expect(service.refund(payment.id, owner.sub, undefined, owner)).resolves.toMatchObject({
      status: PaymentStatus.REFUNDED,
      refundApproval: RefundApproval.APPROVED,
      refundReason: 'galon bocor',
    });
    expect(gateway.refunds).toHaveLength(1);
  });

  it('returns the part that was asked for, unless the owner names another sum', async () => {
    const payment = await paid(OWN);
    await service.refund(payment.id, 'someone', 'galon kurang', undefined, 150_000);
    await expect(service.refund(payment.id, owner.sub, 'ok', owner)).resolves.toMatchObject({
      status: PaymentStatus.REFUNDED,
      refundedAmount: 150_000,
    });
    const other = await paid(OWN);
    await service.refund(other.id, 'someone', 'galon kurang', undefined, 150_000);
    await expect(service.refund(other.id, owner.sub, 'ok', owner, 250_000)).resolves.toMatchObject({
      refundedAmount: 250_000,
    });
    expect(gateway.refunds.map((r) => r.amount)).toEqual([150_000, 250_000]);
  });

  it('approves and rejects what waits at their depot, even a request they made themselves', async () => {
    const mine = await queued(OWN, PaymentMethod.VA, owner.sub);
    await expect(service.approveRefund(mine.id, owner.sub, { user: owner })).resolves.toMatchObject({
      status: PaymentStatus.REFUNDED,
      refundApproval: RefundApproval.APPROVED,
    });
    const refused = await queued(OWN);
    await expect(service.rejectRefund(refused.id, owner.sub, 'sudah diganti', owner)).resolves.toMatchObject({
      status: PaymentStatus.PAID,
      refundApproval: RefundApproval.REJECTED,
    });
  });

  it('keeps the rules that protect the customer and the courier’s cash', async () => {
    const cancelled = await queued(OWN);
    orders.orderStatuses.set(cancelled.orderId, 'CANCELLED');
    await expect(service.rejectRefund(cancelled.id, owner.sub, 'x', owner)).rejects.toThrow(
      RefundOnCancelledOrderError,
    );
    await expect(service.refund(cancelled.id, owner.sub, 'x', owner, 1_000)).rejects.toThrow(
      PartialRefundOnCancelledOrderError,
    );

    statusFor.mockResolvedValue('AWAITING_DEPOSIT');
    const large = await paid(OWN, 250_000, PaymentMethod.CASH);
    const parked = await queued(OWN, PaymentMethod.CASH);
    for (const act of [
      () => service.refund(large.id, owner.sub, 'x', owner),
      () => service.refund(parked.id, owner.sub, 'x', owner),
      () => service.approveRefund(parked.id, owner.sub, { user: owner }),
    ]) {
      await expect(act()).rejects.toThrow(RefundAwaitingCourierDepositError);
    }
    expect(row(large.id).status).toBe(PaymentStatus.PAID);
    // At or below the threshold a refund never asked about the deposit, for anybody.
    const small = await paid(OWN, 50_000, PaymentMethod.CASH);
    await expect(service.refund(small.id, owner.sub, 'x', owner)).resolves.toMatchObject({
      status: PaymentStatus.REFUNDED,
    });
  });

  it('leaves a manager with the threshold and the second pair of eyes', async () => {
    const manager = as(Role.MANAGER);
    const payment = await paid(OWN);
    await expect(service.refund(payment.id, manager.sub, 'x', manager)).resolves.toMatchObject({
      status: PaymentStatus.PAID,
      refundApproval: RefundApproval.PENDING,
    });
    await expect(service.approveRefund(payment.id, manager.sub, { user: manager })).rejects.toThrow();
    expect(row(payment.id).status).toBe(PaymentStatus.PAID);
  });

  describe('the queue', () => {
    it('shows their own depots only, counter sales included, and pages over those', async () => {
      const mine = [await queued(OWN), await queued(OWN), await queued(OWN)];
      row(mine[0]!.id).depotId = OWN; // a counter sale names its depot itself
      const theirs = await queued(OTHER);
      row(theirs.id).depotId = OTHER;
      await queued(OTHER);

      const seen = await service.listRefundQueue({}, owner);
      expect(seen.total).toBe(3);
      expect(new Set(seen.items.map((i) => i.id))).toEqual(new Set(mine.map((p) => p.id)));
      const second = await service.listRefundQueue({ page: 2, limit: 2 }, owner);
      expect(second.items).toHaveLength(1);
      expect(second.total).toBe(3);

      expect((await service.listRefundQueue({}, as(Role.FINANCE))).total).toBe(5);
    });

    it('reads past the first hundred requests of the network', async () => {
      const mine = await queued(OWN);
      const template = row((await queued(OTHER)).id);
      row(mine.id).updatedAt = new Date(0); // the oldest, so it sits on the last page
      for (let i = 0; i < 120; i += 1) {
        const orderId = randomUUID();
        orders.orderDepots.set(orderId, OTHER);
        repo.rows.push({ ...template, id: randomUUID(), orderId });
      }
      const seen = await service.listRefundQueue({}, owner);
      expect(seen.items.map((i) => i.id)).toEqual([mine.id]);
    });

    it('answers without an orphan payment, and fails rather than look empty when orders cannot be read', async () => {
      const mine = await queued(OWN);
      const orphan = await queued(OWN);
      orders.orderDepots.delete(orphan.orderId);
      expect((await service.listRefundQueue({}, owner)).items.map((i) => i.id)).toEqual([mine.id]);

      orders.strictFails = true;
      await expect(service.listRefundQueue({}, owner)).rejects.toThrow(ServiceUnavailableException);
    });

    it('is refused to an owner with no depot', async () => {
      const none = { ...owner, depotIds: [] } as unknown as AuthenticatedUser;
      await expect(service.listRefundQueue({}, none)).rejects.toThrow(ForbiddenException);
    });
  });

  it('opens the five refund routes to the owner and to no depot role', () => {
    const enter = (method: keyof PaymentController, role: Role): boolean =>
      new RolesGuard(new Reflector()).canActivate({
        getHandler: () => PaymentController.prototype[method],
        getClass: () => PaymentController,
        switchToHttp: () => ({ getRequest: () => ({ params: {}, query: {}, body: {}, user: as(role) }) }),
      } as unknown as ExecutionContext) as boolean;
    for (const method of ['refund', 'approveRefund', 'rejectRefund', 'listRefundQueue', 'refundRules'] as const) {
      expect(enter(method, Role.FRANCHISE_OWNER)).toBe(true);
      for (const role of [Role.STAFF_DEPOT, Role.KEPALA_DEPOT]) {
        expect(() => enter(method, role)).toThrow(ForbiddenException);
      }
    }
    expect(() => enter('approveRefund', Role.MANAGER)).toThrow(ForbiddenException);
  });
});
