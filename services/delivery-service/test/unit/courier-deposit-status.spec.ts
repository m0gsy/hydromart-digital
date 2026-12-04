import { DeliveryStatus } from '../../src/domain/delivery-status';
import { DeliveryPrismaRepository } from '../../src/infrastructure/prisma/delivery.prisma.repository';
import { SettlementService } from '../../src/application/services/settlement.service';
import { SettlementController } from '../../src/modules/settlement.controller';
import { InternalAuthGuard } from '@hydromart/platform';

/* D1 follow-up: has the courier's deposit listed this order? */
const ORDER = '22222222-2222-4222-8222-222222222222';
const DRIVER = '33333333-3333-4333-8333-333333333333';
const T = new Date('2026-12-03T05:00:00.000Z');

function repoWith(opts: {
  listed?: boolean;
  delivery?: Record<string, unknown> | null;
  shift?: boolean;
}) {
  const $queryRaw = jest.fn().mockResolvedValue([{ listed: !!opts.listed }]);
  const findUnique = jest.fn().mockResolvedValue(opts.delivery ?? null);
  const findFirst = jest.fn().mockResolvedValue(opts.shift ? { id: 's1' } : null);
  const repo = new DeliveryPrismaRepository({
    $queryRaw,
    delivery: { findUnique },
    shift: { findFirst },
  } as never);
  return { repo, $queryRaw, findUnique, findFirst };
}
const closed = (status: DeliveryStatus, extra: object = {}) => ({
  driverId: DRIVER,
  status,
  deliveredAt: null,
  failedAt: null,
  history: [],
  ...extra,
});

describe('DeliveryPrismaRepository.courierDepositStatus', () => {
  it('is DEPOSITED when a settlement lists the order, with the GIN-served operator', async () => {
    const { repo, $queryRaw, findUnique } = repoWith({ listed: true });
    await expect(repo.courierDepositStatus(ORDER)).resolves.toBe('DEPOSITED');
    expect(($queryRaw.mock.calls[0][0] as { sql: string }).sql).toContain('s."orderIds" @> ARRAY[');
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('is AWAITING_DEPOSIT for FAILED inside a shift (open or ended is the same lookup)', async () => {
    const { repo, findFirst } = repoWith({
      delivery: closed(DeliveryStatus.FAILED, { failedAt: T }),
      shift: true,
    });
    await expect(repo.courierDepositStatus(ORDER)).resolves.toBe('AWAITING_DEPOSIT');
    expect(findFirst.mock.calls[0][0].where).toEqual({
      driverId: DRIVER,
      checkInAt: { lte: T },
      OR: [{ checkOutAt: null }, { checkOutAt: { gte: T } }],
    });
  });

  it('is AWAITING_DEPOSIT for DELIVERED inside a shift, read from deliveredAt', async () => {
    const { repo, findFirst } = repoWith({
      delivery: closed(DeliveryStatus.DELIVERED, { deliveredAt: T }),
      shift: true,
    });
    await expect(repo.courierDepositStatus(ORDER)).resolves.toBe('AWAITING_DEPOSIT');
    expect(findFirst.mock.calls[0][0].where.checkInAt).toEqual({ lte: T });
  });

  it('reads RESCHEDULED from its status-history row', async () => {
    const { repo, findFirst } = repoWith({
      delivery: closed(DeliveryStatus.RESCHEDULED, { history: [{ createdAt: T }] }),
      shift: true,
    });
    await expect(repo.courierDepositStatus(ORDER)).resolves.toBe('AWAITING_DEPOSIT');
    expect(findFirst.mock.calls[0][0].where.checkInAt).toEqual({ lte: T });
  });

  it('is NONE when closed outside every shift', async () => {
    const { repo } = repoWith({ delivery: closed(DeliveryStatus.FAILED, { failedAt: T }), shift: false });
    await expect(repo.courierDepositStatus(ORDER)).resolves.toBe('NONE');
  });

  it('is NONE with no delivery, an unfinished one, or a RESCHEDULED one with no history row', async () => {
    for (const delivery of [
      null,
      closed(DeliveryStatus.ON_DELIVERY),
      closed(DeliveryStatus.RESCHEDULED),
    ]) {
      const { repo, findFirst } = repoWith({ delivery, shift: true });
      await expect(repo.courierDepositStatus(ORDER)).resolves.toBe('NONE');
      expect(findFirst).not.toHaveBeenCalled();
    }
  });

  it('treats an empty raw result as not listed', async () => {
    const { repo, $queryRaw } = repoWith({});
    $queryRaw.mockResolvedValue([]);
    await expect(repo.courierDepositStatus(ORDER)).resolves.toBe('NONE');
  });
});

describe('SettlementController.courierDeposit', () => {
  it('answers { orderId, status } from the service and sits behind the internal key', async () => {
    const courierDepositStatus = jest.fn().mockResolvedValue({ orderId: ORDER, status: 'NONE' });
    const controller = new SettlementController({ courierDepositStatus } as never);
    await expect(controller.courierDeposit(ORDER)).resolves.toEqual({ orderId: ORDER, status: 'NONE' });
    const guards = Reflect.getMetadata('__guards__', SettlementController.prototype.courierDeposit);
    expect(guards).toContain(InternalAuthGuard);
  });

  it('SettlementService wraps the repository answer', async () => {
    const service = new SettlementService({} as never, {} as never, { courierDepositStatus: async () => 'DEPOSITED' } as never, {} as never, {} as never, {} as never);
    await expect(service.courierDepositStatus(ORDER)).resolves.toEqual({ orderId: ORDER, status: 'DEPOSITED' });
  });
});
