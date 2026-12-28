import {
  EXPIRED_TEXT,
  PURGED_PAYLOAD,
  localPurgeExecutors,
} from '../../src/infrastructure/prisma/local-purge.executors';

const CUTOFF = new Date('2026-11-28T00:00:00.000Z');

function build() {
  const updateMany = () => jest.fn().mockResolvedValue({ count: 3 });
  const prisma = {
    exportLog: { updateMany: updateMany() },
    webhookDelivery: { updateMany: updateMany() },
    supportTicket: { findMany: jest.fn().mockResolvedValue([{ id: 't1' }, { id: 't2' }]), updateMany: updateMany() },
    ticketMessage: { updateMany: updateMany() },
    $transaction: jest.fn((steps: Promise<unknown>[]) => Promise.all(steps)),
  };
  const all = localPurgeExecutors(prisma as never);
  const run = (dataset: string) => all.find((e) => e.dataset === dataset)!.purge(CUTOFF);
  return { prisma, all, run };
}

describe('localPurgeExecutors (F-018)', () => {
  it('really deletes, for the three datasets admin-service holds itself', () => {
    expect(build().all.map((e) => [e.dataset, e.mode])).toEqual([
      ['export_files', 'DELETE'],
      ['webhook_payloads', 'DELETE'],
      ['support_tickets', 'DELETE'],
    ]);
  });

  it('empties an old export and its file name, so the screen stops offering the download', async () => {
    const { prisma, run } = build();
    await expect(run('export_files')).resolves.toBe(3);
    expect(prisma.exportLog.updateMany).toHaveBeenCalledWith({
      where: { createdAt: { lt: CUTOFF }, content: { not: null } },
      data: { content: null, fileName: null },
    });
  });

  it('empties an old webhook body once, and never leaves an emptied one queued to be sent', async () => {
    const { prisma, run } = build();
    await expect(run('webhook_payloads')).resolves.toBe(3);
    expect(prisma.webhookDelivery.updateMany).toHaveBeenNthCalledWith(1, {
      where: { createdAt: { lt: CUTOFF }, status: 'PENDING' },
      data: { status: 'DEAD', lastError: expect.any(String) },
    });
    expect(prisma.webhookDelivery.updateMany).toHaveBeenNthCalledWith(2, {
      where: { createdAt: { lt: CUTOFF }, NOT: { payload: { equals: PURGED_PAYLOAD } } },
      data: { payload: PURGED_PAYLOAD },
    });
  });

  it('empties complaints closed before the cutoff, and never an open one', async () => {
    const { prisma, run } = build();
    await expect(run('support_tickets')).resolves.toBe(2);
    expect(prisma.supportTicket.findMany).toHaveBeenCalledWith({
      where: {
        status: 'RESOLVED',
        subject: { not: EXPIRED_TEXT },
        OR: [{ resolvedAt: { lt: CUTOFF } }, { resolvedAt: null, createdAt: { lt: CUTOFF } }],
      },
      select: { id: true },
    });
    expect(prisma.supportTicket.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['t1', 't2'] } },
      data: {
        customerRef: 'Pelanggan',
        customerPhone: '-',
        subject: EXPIRED_TEXT,
        orderRef: null,
        customerId: null,
      },
    });
    expect(prisma.ticketMessage.updateMany).toHaveBeenCalledWith({
      where: { ticketId: { in: ['t1', 't2'] } },
      data: { body: EXPIRED_TEXT },
    });
  });

  it('writes nothing when no complaint is due', async () => {
    const { prisma, run } = build();
    prisma.supportTicket.findMany.mockResolvedValue([]);
    await expect(run('support_tickets')).resolves.toBe(0);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
