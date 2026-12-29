import { PaymentPrismaRepository } from '../../src/infrastructure/prisma/payment.prisma.repository';
import { encodeCursor } from '@hydromart/platform';
import { TaxSettingsPrismaRepository } from '../../src/infrastructure/prisma/tax-settings.prisma.repository';
import {
  EXPIRABLE_PENDING_METHODS,
  PaymentMethod,
  PaymentStatus,
  RefundApproval,
} from '../../src/domain/payment';
import { DEFAULT_TAX_ROUNDING, TaxRounding } from '@hydromart/platform';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';

// Prisma returns Decimal instances for money columns; the repos only rely on toNumber().
const dec = (n: number) => ({ toNumber: () => n });

// A fully-populated row exercises every non-null money branch of toRecord.
const fullRow = () => ({
  id: 'pay-1',
  orderId: 'order-1',
  customerId: 'cust-1',
  method: 'CASH',
  status: 'PAID',
  amount: dec(18000),
  reference: 'ref-1',
  instruction: 'pay at depot',
  gatewayData: '{"x":1}',
  paidAt: new Date('2026-01-02'),
  failedAt: null,
  refundedAt: new Date('2026-01-03'),
  refundReason: 'spoiled',
  refundedAmount: dec(5000),
  refundApproval: 'APPROVED',
  cashReceived: dec(20000),
  changeGiven: dec(2000),
  // CASH here, so no receipt: the majority case, and the one the mapper must carry as null.
  proofUrl: null,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-04'),
});

// A row where all optional money columns are null exercises the null branches.
const sparseRow = () => ({
  ...fullRow(),
  refundedAmount: null,
  cashReceived: null,
  changeGiven: null,
  refundApproval: 'NONE',
});

describe('PaymentPrismaRepository', () => {
  const model = {
    create: jest.fn(),
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    groupBy: jest.fn(),
    aggregate: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    findUniqueOrThrow: jest.fn(),
  };
  const prisma = { payment: model } as unknown as PrismaService;
  const repo = new PaymentPrismaRepository(prisma);

  beforeEach(() => jest.clearAllMocks());

  const createData = {
    orderId: 'order-1',
    customerId: 'cust-1',
    method: PaymentMethod.CASH,
    amount: 18000,
    reference: null,
    instruction: null,
    gatewayData: null,
  };

  it('create passes data through and maps every money field', async () => {
    model.create.mockResolvedValue(fullRow());
    const record = await repo.create(createData);
    expect(model.create).toHaveBeenCalledWith({ data: createData });
    expect(record.amount).toBe(18000);
    expect(record.refundedAmount).toBe(5000);
    expect(record.cashReceived).toBe(20000);
    expect(record.changeGiven).toBe(2000);
    expect(record.status).toBe(PaymentStatus.PAID);
    expect(record.refundApproval).toBe(RefundApproval.APPROVED);
  });

  it('maps null money columns to null', async () => {
    model.findUnique.mockResolvedValue(sparseRow());
    const record = await repo.findById('pay-1');
    expect(record?.refundedAmount).toBeNull();
    expect(record?.cashReceived).toBeNull();
    expect(record?.changeGiven).toBeNull();
    expect(model.findUnique).toHaveBeenCalledWith({ where: { id: 'pay-1' } });
  });

  it('findById returns null when the row is missing', async () => {
    model.findUnique.mockResolvedValue(null);
    expect(await repo.findById('nope')).toBeNull();
  });

  it('findActiveByOrder filters to PENDING/PAID, newest first', async () => {
    model.findFirst.mockResolvedValue(fullRow());
    const record = await repo.findActiveByOrder('order-1');
    expect(record?.id).toBe('pay-1');
    expect(model.findFirst).toHaveBeenCalledWith({
      where: { orderId: 'order-1', status: { in: [PaymentStatus.PENDING, PaymentStatus.PAID] } },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('findActiveByOrder returns null when none active', async () => {
    model.findFirst.mockResolvedValue(null);
    expect(await repo.findActiveByOrder('order-1')).toBeNull();
  });

  // K2.2: the sweep's read. Bounded and oldest-first on purpose — the backlog on a stack
  // that never had this sweep is unbounded, and CASH must never appear in `methods`.
  // PAY-1 (2026-12 audit): and a row that carries a receipt is never a candidate.
  it('findStalePending bounds the batch, takes the oldest first, filters by method, and skips a row with a receipt', async () => {
    model.findMany.mockResolvedValue([fullRow()]);
    const before = new Date('2026-08-01T00:00:00.000Z');
    const rows = await repo.findStalePending(before, EXPIRABLE_PENDING_METHODS, 500);
    expect(rows).toHaveLength(1);
    expect(model.findMany).toHaveBeenCalledWith({
      where: {
        status: PaymentStatus.PENDING,
        method: { in: EXPIRABLE_PENDING_METHODS },
        createdAt: { lt: before },
        proofUrl: null,
      },
      orderBy: { createdAt: 'asc' },
      take: 500,
    });
    expect(EXPIRABLE_PENDING_METHODS).not.toContain(PaymentMethod.CASH);
  });

  it('findReminderDue reads un-reminded PENDING rows without a receipt between half and full lifetime, oldest first', async () => {
    model.findMany.mockResolvedValue([fullRow()]);
    const before = new Date('2026-08-01T12:00:00.000Z');
    const after = new Date('2026-08-01T00:00:00.000Z');
    const rows = await repo.findReminderDue(before, after, EXPIRABLE_PENDING_METHODS, 500);
    expect(rows).toHaveLength(1);
    expect(model.findMany).toHaveBeenCalledWith({
      where: {
        status: PaymentStatus.PENDING,
        method: { in: EXPIRABLE_PENDING_METHODS },
        createdAt: { lt: before, gte: after },
        reminderSentAt: null,
        proofUrl: null,
      },
      orderBy: { createdAt: 'asc' },
      take: 500,
    });
  });

  it('claimReminder is a compare-and-set: true for the one caller that moved the marker', async () => {
    model.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect(await repo.claimReminder('pay-1')).toBe(true);
    expect(await repo.claimReminder('pay-1')).toBe(false);
    expect(model.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay-1', status: PaymentStatus.PENDING, reminderSentAt: null },
      data: { reminderSentAt: expect.any(Date) },
    });
  });

  it('findUnconfirmedCandidates reads PAID rows nobody has been told about, oldest first', async () => {
    model.findMany.mockResolvedValue([fullRow()]);
    const before = new Date('2026-08-01T12:00:00.000Z');
    const after = new Date('2026-07-30T12:00:00.000Z');
    const rows = await repo.findUnconfirmedCandidates(before, after, EXPIRABLE_PENDING_METHODS, 500);
    expect(rows).toHaveLength(1);
    expect(model.findMany).toHaveBeenCalledWith({
      where: {
        status: PaymentStatus.PAID,
        method: { in: EXPIRABLE_PENDING_METHODS },
        paidAt: { lt: before, gte: after },
        unconfirmedNotifiedAt: null,
      },
      orderBy: { paidAt: 'asc' },
      take: 500,
    });
  });

  it('claimUnconfirmedNotice is a compare-and-set on the marker', async () => {
    model.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect(await repo.claimUnconfirmedNotice('pay-1')).toBe(true);
    expect(await repo.claimUnconfirmedNotice('pay-1')).toBe(false);
    expect(model.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay-1', unconfirmedNotifiedAt: null },
      data: { unconfirmedNotifiedAt: expect.any(Date) },
    });
  });

  it('findByReference queries by reference and maps / returns null', async () => {
    model.findFirst.mockResolvedValue(fullRow());
    expect((await repo.findByReference('ref-1'))?.id).toBe('pay-1');
    expect(model.findFirst).toHaveBeenCalledWith({ where: { reference: 'ref-1' } });
    model.findFirst.mockResolvedValue(null);
    expect(await repo.findByReference('ref-x')).toBeNull();
  });

  it('search builds the where from provided filters and paginates', async () => {
    model.findMany.mockResolvedValue([fullRow(), sparseRow()]);
    model.count.mockResolvedValue(2);
    const result = await repo.search({
      customerId: 'cust-1',
      orderId: 'order-1',
      status: PaymentStatus.PAID,
      page: 2,
      limit: 10,
    });
    expect(result.total).toBe(2);
    expect(result.items).toHaveLength(2);
    expect(model.findMany).toHaveBeenCalledWith({
      where: { customerId: 'cust-1', orderId: 'order-1', status: PaymentStatus.PAID },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: 10,
      take: 10,
    });
    expect(model.count).toHaveBeenCalledWith({
      where: { customerId: 'cust-1', orderId: 'order-1', status: PaymentStatus.PAID },
    });
  });

  it('search omits absent filters (empty where)', async () => {
    model.findMany.mockResolvedValue([]);
    model.count.mockResolvedValue(0);
    const out = await repo.search({ page: 1, limit: 20 });
    expect(model.findMany).toHaveBeenCalledWith({
      where: {},
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: 0,
      take: 20,
    });
    expect(out.nextCursor).toBeNull();
  });

  it('search seeks past a cursor rather than an offset (audit Q-16)', async () => {
    model.findMany.mockResolvedValue([fullRow()]);
    model.count.mockResolvedValue(900);
    // CORE-6: the cursor is opaque now — a raw row id is not one, and the caller gets the
    // page-number path instead of a 500 from inside Prisma.
    const out = await repo.search({ page: 30, limit: 1, cursor: encodeCursor('pay-0') });
    expect(model.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: { id: 'pay-0' }, skip: 1, take: 1 }),
    );
    // The handed-back cursor is the opaque form of that id, not the id itself (CORE-6).
    expect(out.nextCursor).toBe(encodeCursor(out.items[0].id));
  });

  it('findByOrderIds reads the id set newest-first', async () => {
    model.findMany.mockResolvedValue([fullRow()]);
    const out = await repo.findByOrderIds(['order-1', 'order-2']);
    expect(out).toHaveLength(1);
    expect(model.findMany).toHaveBeenCalledWith({
      where: { orderId: { in: ['order-1', 'order-2'] } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  });

  // A depot with no orders yet is the common case on a fresh console, and it must not cost
  // a query — same guard its neighbour `cashByOrder` already has.
  it('findByOrderIds answers an empty set without touching the table', async () => {
    expect(await repo.findByOrderIds([])).toEqual([]);
    expect(model.findMany).not.toHaveBeenCalled();
  });

  /*
   * Fraud scan (15b). Grouped on `refundedAt`, not `createdAt`: the window is about when
   * money went back, so a refund settled today on a March payment belongs to today.
   */
  it('counts settled refunds per customer over a window, above a threshold', async () => {
    const from = new Date('2026-07-01');
    const to = new Date('2026-08-01');
    model.groupBy.mockResolvedValue([
      { customerId: 'cust-1', _sum: { refundedAmount: '240000' }, _count: { _all: 4 } },
      { customerId: 'cust-2', _sum: { refundedAmount: '18000' }, _count: { _all: 1 } },
      { customerId: 'cust-3', _sum: { refundedAmount: null }, _count: { _all: 3 } },
    ]);

    const rows = await repo.refundCountsByCustomer(from, to, 3);

    expect(model.groupBy).toHaveBeenCalledWith({
      by: ['customerId'],
      where: { status: PaymentStatus.REFUNDED, refundedAt: { gte: from, lte: to } },
      _sum: { refundedAmount: true },
      _count: { _all: true },
    });
    // cust-2 is under the threshold and must not appear: the answer is a review queue, and
    // one refund is a customer, not a case.
    expect(rows).toEqual([
      { customerId: 'cust-1', refunds: 4, amountIdr: 240000 },
      { customerId: 'cust-3', refunds: 3, amountIdr: 0 },
    ]);
  });

  /*
   * CA-2-59. Half-open `[from, to)`, unlike the fraud scan above: a P&L month boundary must
   * belong to exactly one month, or two consecutive months both bill the same midnight.
   */
  it('sums refunded money per depot over a half-open window (CA-2-59)', async () => {
    const from = new Date('2026-06-30T17:00:00.000Z');
    const to = new Date('2026-07-31T17:00:00.000Z');
    model.groupBy.mockResolvedValue([
      { depotId: 'dep-1', _sum: { refundedAmount: '100000' } },
      { depotId: 'dep-2', _sum: { refundedAmount: null } },
      // A payment with no depot cannot be attributed and must not crash the roll-up.
      { depotId: null, _sum: { refundedAmount: '55000' } },
    ]);

    const out = await repo.refundedTotalByDepot(['dep-1', 'dep-2'], from, to);

    expect(model.groupBy).toHaveBeenCalledWith({
      by: ['depotId'],
      where: {
        depotId: { in: ['dep-1', 'dep-2'] },
        status: PaymentStatus.REFUNDED,
        refundedAt: { gte: from, lt: to },
      },
      _sum: { refundedAmount: true },
    });
    expect(out.get('dep-1')).toBe(100000);
    expect(out.get('dep-2')).toBe(0);
    expect(out.size).toBe(2);
  });

  // PLP-13: the P&L must subtract only refunds of orders that still count as sales, so it needs
  // the refund PER ORDER, not just per depot. Same half-open window; bounded.
  it('lists refunded money per order over a half-open window, bounded (PLP-13)', async () => {
    const from = new Date('2026-06-30T17:00:00.000Z');
    const to = new Date('2026-07-31T17:00:00.000Z');
    model.findMany.mockResolvedValue([
      { depotId: 'dep-1', orderId: 'o-1', refundedAmount: '40000' },
      { depotId: null, orderId: 'o-2', refundedAmount: '1' },
      { depotId: 'dep-1', orderId: 'o-3', refundedAmount: null },
    ]);
    const out = await repo.refundedByOrder(['dep-1'], from, to, 100);
    expect(model.findMany).toHaveBeenCalledWith({
      where: {
        depotId: { in: ['dep-1'] },
        status: PaymentStatus.REFUNDED,
        refundedAt: { gte: from, lt: to },
      },
      select: { depotId: true, orderId: true, refundedAmount: true },
      orderBy: { refundedAt: 'asc' },
      take: 100,
    });
    // A payment with no depot cannot be attributed; a null amount is a zero.
    expect(out).toEqual([
      { depotId: 'dep-1', orderId: 'o-1', refundedIdr: 40000 },
      { depotId: 'dep-1', orderId: 'o-3', refundedIdr: 0 },
    ]);
  });

  it('asks nothing for no depots (PLP-13)', async () => {
    model.findMany.mockClear();
    expect(await repo.refundedByOrder([], new Date(), new Date(), 10)).toEqual([]);
    expect(model.findMany).not.toHaveBeenCalled();
  });

  it('asks nothing for no depots (CA-2-59)', async () => {
    model.groupBy.mockClear();
    expect((await repo.refundedTotalByDepot([], new Date(), new Date())).size).toBe(0);
    expect(model.groupBy).not.toHaveBeenCalled();
  });

  it('listPendingRefunds filters on PENDING approval, newest updated first', async () => {
    model.findMany.mockResolvedValue([fullRow()]);
    model.count.mockResolvedValue(1);
    const result = await repo.listPendingRefunds({ page: 1, limit: 5 });
    expect(result.total).toBe(1);
    expect(model.findMany).toHaveBeenCalledWith({
      where: { refundApproval: RefundApproval.PENDING },
      orderBy: { updatedAt: 'desc' },
      skip: 0,
      take: 5,
    });
  });

  it('aggregateUnsettledByMethod groups PENDING with a date range and maps sums', async () => {
    model.groupBy.mockResolvedValue([
      { method: 'CASH', _sum: { amount: 30000 }, _count: { _all: 3 } },
      { method: 'QRIS', _sum: { amount: null }, _count: { _all: 0 } },
    ]);
    const from = new Date('2026-01-01');
    const to = new Date('2026-01-31');
    const out = await repo.aggregateUnsettledByMethod({ from, to });
    expect(model.groupBy).toHaveBeenCalledWith({
      by: ['method'],
      where: { status: PaymentStatus.PENDING, createdAt: { gte: from, lte: to } },
      _sum: { amount: true },
      _count: { _all: true },
    });
    expect(out).toEqual([
      { method: PaymentMethod.CASH, amount: 30000, count: 3 },
      { method: PaymentMethod.QRIS, amount: 0, count: 0 },
    ]);
  });

  it('aggregateUnsettledByMethod omits createdAt when range is empty', async () => {
    model.groupBy.mockResolvedValue([]);
    await repo.aggregateUnsettledByMethod({});
    expect(model.groupBy).toHaveBeenCalledWith({
      by: ['method'],
      where: { status: PaymentStatus.PENDING },
      _sum: { amount: true },
      _count: { _all: true },
    });
  });

  it('aggregateRevenueByMethod counts what stayed, per method', async () => {
    const raw = jest.fn().mockResolvedValue([{ method: 'CASH', amount: 90000, count: BigInt(5) }]);
    const r = new PaymentPrismaRepository({ $queryRaw: raw } as unknown as PrismaService);
    const out = await r.aggregateRevenueByMethod({ from: new Date('2026-02-01') });
    expect(out).toEqual([{ method: PaymentMethod.CASH, amount: 90000, count: 5 }]);
  });

  // S2. The daily report needs the split by courier, and the courier is on the ORDER —
  // so one summed total cannot answer it, however many times you ask.
  it('cashByOrder short-circuits on an empty order set', async () => {
    expect(await repo.cashByOrder([])).toEqual([]);
    expect(model.groupBy).not.toHaveBeenCalled();
  });

  it('cashByOrder returns the kept cash per order', async () => {
    const raw = jest.fn().mockResolvedValue([{ orderId: 'order-1', amount: 40000 }]);
    const r = new PaymentPrismaRepository({ $queryRaw: raw } as unknown as PrismaService);
    expect(await r.cashByOrder(['order-1', 'order-2'])).toEqual([
      { orderId: 'order-1', amountIdr: 40000 },
    ]);
  });

  /**
   * C2 · the drawer, not the depot.
   *
   * Concurrent shifts at one depot are supported, and this sum was scoped to a depot and a
   * time window with no cashier dimension at all. Two cashiers open at once each claimed
   * the WHOLE window: the same rupiah counted against both tills, one short by the other's
   * takings, and the counter cash posted to the cash book twice.
   *
   * A shift now asks for its own payments. Payments with no shift id — every one taken
   * before this column existed — stay attributable by the old window rule, because
   * dropping them would turn historical takings into a shortfall against a real person.
   */
  // The SQL itself (shift arm, window arm, part-refunds) is proven on real Postgres in
  // test/race/refund-readers.race.ts; here only the wiring.
  it('C2 · sumDepotCash shape: named shift adds the shift arm, no shift is the window alone', async () => {
    const from = new Date('2026-08-03T01:00:00.000Z');
    const to = new Date('2026-08-03T09:00:00.000Z');
    const raw = jest.fn().mockResolvedValue([{ total: 1_250_000, count: BigInt(9) }]);
    const r = new PaymentPrismaRepository({ $queryRaw: raw } as unknown as PrismaService);
    expect(await r.sumDepotCash('depot-1', { from, to })).toEqual({ total: 1_250_000, count: 9 });
    await r.sumDepotCash('depot-1', { from, to }, 'shift-1');
    const text = (i: number) => (raw.mock.calls[i]![0] as { strings: string[] }).strings.join('?');
    expect(text(0)).not.toContain('cashierShiftId');
    expect(text(1)).toContain('cashierShiftId');
    expect((raw.mock.calls[1]![0] as { values: unknown[] }).values).toContain('shift-1');
  });

  it('sumDepotCash with no bounds still answers', async () => {
    const raw = jest.fn().mockResolvedValue([{ total: 0, count: BigInt(0) }]);
    const r = new PaymentPrismaRepository({ $queryRaw: raw } as unknown as PrismaService);
    expect(await r.sumDepotCash('depot-1', {})).toEqual({ total: 0, count: 0 });
  });

  it('refundedTotalForOrder sums the order refunded payments', async () => {
    const raw = jest.fn().mockResolvedValueOnce([{ total: 12000.4 }]).mockResolvedValueOnce([{ total: null }]).mockResolvedValueOnce([]);
    const r = new PaymentPrismaRepository({ $queryRaw: raw } as unknown as PrismaService);
    expect(await r.refundedTotalForOrder('o1')).toBe(12000);
    expect(await r.refundedTotalForOrder('o1')).toBe(0);
    expect(await r.refundedTotalForOrder('o1')).toBe(0);
    const text = (raw.mock.calls[0]![0] as { strings: string[] }).strings.join('?');
    expect(text).toContain('refundSettledAt" IS NOT NULL OR "refundedAt" < now()');
    expect(text).toContain('COALESCE("refundedAmount", "amount")');
  });

  it('update applies the patch and returns the mapped row', async () => {
    model.update.mockResolvedValue(fullRow());
    const patch = {
      status: PaymentStatus.PAID,
      paidAt: new Date('2026-01-02'),
      cashReceived: 20000,
    };
    const record = await repo.update('pay-1', patch);
    expect(model.update).toHaveBeenCalledWith({ where: { id: 'pay-1' }, data: patch });
    expect(record.status).toBe(PaymentStatus.PAID);
    expect(record.cashReceived).toBe(20000);
  });

  /*
   * K2.1b: attaching a receipt writes ONE column. It has its own method because `update`
   * demands a status, and routing a proof upload through it would make every receipt
   * rewrite the payment's state — a PENDING transfer silently re-marked PENDING is
   * harmless, but the same call on a PAID row would not be.
   */
  it('attachProofIfFirst writes only proofUrl, and only while none is stored', async () => {
    model.updateMany.mockResolvedValue({ count: 1 });
    model.findUniqueOrThrow.mockResolvedValue({ ...fullRow(), proofUrl: 'https://cdn/b.png' });
    const out = await repo.attachProofIfFirst('pay-1', 'https://cdn/b.png');
    expect(model.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay-1', proofUrl: null },
      data: { proofUrl: 'https://cdn/b.png' },
    });
    expect(out.attached).toBe(true);
    expect(out.record.proofUrl).toBe('https://cdn/b.png');
    model.updateMany.mockResolvedValue({ count: 0 });
    expect((await repo.attachProofIfFirst('pay-1', 'https://cdn/c.png')).attached).toBe(false);
  });

  // HD-4: the tracking link attaches only while the payment still waits, in the same statement.
  it('attachProofIfFirst with onlyPending also needs the row PENDING', async () => {
    model.updateMany.mockResolvedValue({ count: 0 });
    model.findUniqueOrThrow.mockResolvedValue({ ...fullRow(), status: 'FAILED', proofUrl: null });
    const out = await repo.attachProofIfFirst('pay-1', 'https://cdn/d.png', { onlyPending: true });
    expect(model.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay-1', proofUrl: null, status: 'PENDING' },
      data: { proofUrl: 'https://cdn/d.png' },
    });
    expect(out).toMatchObject({ attached: false, record: { proofUrl: null } });
  });

  // UU PDP: the window runs from settlement, and from creation when nobody ever settled it.
  // PAY-1 (2026-12 audit): never from a PENDING row — that receipt is what a person still has to
  // check, and without it the row would fall back under the expiry sweep.
  it('finds receipts past their window by paidAt, falling back to createdAt, and never those of a PENDING payment', async () => {
    const cutoff = new Date('2026-01-01T00:00:00.000Z');
    model.findMany.mockResolvedValue([
      { id: 'pay-1', proofUrl: 'https://cdn/payment-proof/a.png' },
      { id: 'pay-2', proofUrl: null },
    ]);

    await expect(repo.findProofsSettledBefore(cutoff, 50)).resolves.toEqual([
      { id: 'pay-1', proofUrl: 'https://cdn/payment-proof/a.png' },
    ]);
    expect(model.findMany).toHaveBeenCalledWith({
      where: {
        proofUrl: { not: null },
        status: { not: PaymentStatus.PENDING },
        OR: [{ paidAt: { lt: cutoff } }, { paidAt: null, createdAt: { lt: cutoff } }],
      },
      select: { id: true, proofUrl: true },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
  });

  it('clearProof nulls the pointer and touches nothing else', async () => {
    model.update.mockResolvedValue({});
    await repo.clearProof('pay-1');
    expect(model.update).toHaveBeenCalledWith({ where: { id: 'pay-1' }, data: { proofUrl: null } });
  });
});

describe('TaxSettingsPrismaRepository', () => {
  const model = {
    findFirst: jest.fn(),
    update: jest.fn(),
    create: jest.fn(),
  };
  const depotModel = { findUnique: jest.fn(), upsert: jest.fn() };
  const prisma = { taxSettings: model, depotTaxSettings: depotModel } as unknown as PrismaService;
  const repo = new TaxSettingsPrismaRepository(prisma);

  const taxRow = (over: Record<string, unknown> = {}) => ({
    id: 'tax-1',
    ppnPercent: dec(11),
    priceIncludesTax: true,
    taxRounding: 'HALF_UP',
    invoiceFormat: 'INV-{seq}',
    companyName: 'Hydromart',
    npwp: '00.000.000.0-000.000',
    address: 'Jakarta',
    updatedAt: new Date('2026-01-01'),
    ...over,
  });

  const input = {
    ppnPercent: 11,
    priceIncludesTax: true,
    taxRounding: TaxRounding.HALF_UP,
    invoiceFormat: 'INV-{seq}',
    companyName: 'Hydromart',
    npwp: '00.000.000.0-000.000',
    address: 'Jakarta',
  };

  beforeEach(() => jest.clearAllMocks());

  it('get returns the newest row mapped, decimal to number', async () => {
    model.findFirst.mockResolvedValue(taxRow());
    const record = await repo.get(null);
    expect(record?.ppnPercent).toBe(11);
    expect(record?.depotId).toBeNull();
    expect(record?.taxRounding).toBe(TaxRounding.HALF_UP);
    expect(record?.companyName).toBe('Hydromart');
    expect(model.findFirst).toHaveBeenCalledWith({ orderBy: { updatedAt: 'desc' } });
  });

  it('get falls back to the legal default when the stored taxRounding is unknown', async () => {
    model.findFirst.mockResolvedValue(taxRow({ taxRounding: 'HAND_EDITED_GARBAGE' }));
    const record = await repo.get(null);
    expect(record?.taxRounding).toBe(DEFAULT_TAX_ROUNDING);
  });

  it('get returns null when no settings exist', async () => {
    model.findFirst.mockResolvedValue(null);
    expect(await repo.get(null)).toBeNull();
  });

  // A depot's own settings live in their own table, so "the one row there is" stays the network's.
  it('reads and writes the settings of one depot in the depot’s own row', async () => {
    depotModel.findUnique.mockResolvedValue(null);
    expect(await repo.get('d1')).toBeNull();
    expect(depotModel.findUnique).toHaveBeenCalledWith({ where: { depotId: 'd1' } });
    depotModel.upsert.mockResolvedValue(taxRow({ companyName: 'CV Pemilik' }));
    expect(await repo.upsert('d1', input)).toMatchObject({ companyName: 'CV Pemilik', depotId: 'd1' });
    expect(depotModel.upsert).toHaveBeenCalledWith({
      where: { depotId: 'd1' },
      create: { depotId: 'd1', ...input },
      update: input,
    });
    for (const network of Object.values(model)) expect(network).not.toHaveBeenCalled();
  });

  it('upsert updates the existing singleton row', async () => {
    model.findFirst.mockResolvedValue({ id: 'tax-1' });
    model.update.mockResolvedValue(taxRow());
    const record = await repo.upsert(null, input);
    expect(model.update).toHaveBeenCalledWith({ where: { id: 'tax-1' }, data: input });
    expect(model.create).not.toHaveBeenCalled();
    expect(record.ppnPercent).toBe(11);
  });

  it('upsert creates the first row when none exists', async () => {
    model.findFirst.mockResolvedValue(null);
    model.create.mockResolvedValue(taxRow());
    const record = await repo.upsert(null, input);
    expect(model.create).toHaveBeenCalledWith({ data: input });
    expect(model.update).not.toHaveBeenCalled();
    expect(record.ppnPercent).toBe(11);
  });
});
