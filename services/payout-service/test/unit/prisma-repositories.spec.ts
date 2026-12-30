import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { encodeCursor } from '@hydromart/platform';
import { WithdrawalPrismaRepository } from '../../src/infrastructure/prisma/withdrawal.prisma.repository';
import { CommissionSchemePrismaRepository } from '../../src/infrastructure/prisma/commission-scheme.prisma.repository';
import { LedgerPrismaRepository } from '../../src/infrastructure/prisma/ledger.prisma.repository';
import { CourierWithdrawalPrismaRepository } from '../../src/infrastructure/prisma/courier-withdrawal.prisma.repository';
import { ExpenseClaimPrismaRepository } from '../../src/infrastructure/prisma/expense-claim.prisma.repository';
import { CourierLedgerPrismaRepository } from '../../src/infrastructure/prisma/courier-ledger.prisma.repository';

// B-8: the balance check and the two writes used to be three independent statements on
// two connections, so an owner could overdraw by sending requests at once and a crash
// between the writes left a PROCESSING payout with the balance untouched. These assert the
// contract the transaction provides; only real Postgres can prove the advisory lock
// serializes, which is what the integration concurrency proofs are for.
describe('WithdrawalPrismaRepository.withdrawWithDebit', () => {
  const withdrawal = { create: jest.fn() };
  const ledgerEntry = { aggregate: jest.fn(), create: jest.fn() };
  const $executeRaw = jest.fn();
  const prisma = {
    withdrawal,
    ledgerEntry,
    $executeRaw,
    $transaction: jest.fn((fn) => fn({ withdrawal, ledgerEntry, $executeRaw })),
  } as unknown as PrismaService;
  const repo = new WithdrawalPrismaRepository(prisma);

  const input = {
    franchiseOwnerId: 'own-1',
    amount: 500,
    bankAccountRef: 'BCA',
    reference: 'WD-1',
    status: 'PROCESSING' as const,
    description: 'Pencairan saldo · WD-1',
  };

  beforeEach(() => jest.clearAllMocks());


  it('takes a lock keyed on the owner before reading the balance', async () => {
    ledgerEntry.aggregate.mockResolvedValue({ _sum: { amount: 500 } });
    withdrawal.create.mockResolvedValue({
      id: 'w',
      franchiseOwnerId: 'own-1',
      amount: '500',
      bankAccountRef: 'BCA',
      status: 'PROCESSING',
      reference: 'WD-1',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await repo.withdrawWithDebit(input);
    expect($executeRaw).toHaveBeenCalled();
    // Reading the balance before the lock is the bug; order is the whole fix.
    expect($executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      ledgerEntry.aggregate.mock.invocationCallOrder[0],
    );
  });

  it('writes the withdrawal and its debit in the same transaction', async () => {
    ledgerEntry.aggregate.mockResolvedValue({ _sum: { amount: 1000 } });
    withdrawal.create.mockResolvedValue({
      id: 'w',
      franchiseOwnerId: 'own-1',
      amount: '500',
      bankAccountRef: 'BCA',
      status: 'PROCESSING',
      reference: 'WD-1',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const out = await repo.withdrawWithDebit(input);

    expect(out.ok).toBe(true);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(ledgerEntry.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ type: 'WITHDRAWAL', amount: -500 }),
    });
  });

  it('writes nothing at all when the balance is short', async () => {
    ledgerEntry.aggregate.mockResolvedValue({ _sum: { amount: 100 } });

    const out = await repo.withdrawWithDebit(input);

    expect(out).toEqual({ ok: false, balance: 100 });
    expect(withdrawal.create).not.toHaveBeenCalled();
    expect(ledgerEntry.create).not.toHaveBeenCalled();
  });

  it('treats an empty ledger as a zero balance rather than throwing', async () => {
    ledgerEntry.aggregate.mockResolvedValue({ _sum: { amount: null } });
    const out = await repo.withdrawWithDebit(input);
    expect(out).toEqual({ ok: false, balance: 0 });
  });
});

/*
 * The way out of PROCESSING. `WithdrawalStatus` has had PAID and FAILED since the first
 * migration and nothing ever wrote either, so a released payout sat PROCESSING forever with
 * its debit already gone. FAILED is the half that moves money — the credit and the status
 * change are one transaction, and the status guard is inside it so two concurrent FAILEDs
 * cannot both read PROCESSING and both credit.
 */
describe('WithdrawalPrismaRepository.settle', () => {
  const withdrawal = { findUnique: jest.fn(), updateMany: jest.fn(), findMany: jest.fn() };
  const ledgerEntry = { create: jest.fn() };
  const prisma = {
    withdrawal,
    ledgerEntry,
    $transaction: jest.fn((fn) => fn({ withdrawal, ledgerEntry })),
  } as unknown as PrismaService;
  const repo = new WithdrawalPrismaRepository(prisma);

  const processing = {
    id: 'wd-1',
    franchiseOwnerId: 'own-1',
    amount: '200000',
    bankAccountRef: 'BCA',
    status: 'PROCESSING',
    reference: 'WD-1',
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const reversal = { sourceRef: 'withdrawal-reversal:wd-1', description: 'Pencairan gagal' };

  beforeEach(() => jest.clearAllMocks());

  it('marks PAID inside the transaction and posts no ledger row', async () => {
    withdrawal.findUnique
      .mockResolvedValueOnce(processing)
      .mockResolvedValueOnce({ ...processing, status: 'PAID' });
    withdrawal.updateMany.mockResolvedValue({ count: 1 });

    const out = await repo.settle({ id: 'wd-1', status: 'PAID', reversal });

    expect(out).toMatchObject({ ok: true, withdrawal: { status: 'PAID' } });
    // PYO-4: the PROCESSING guard is in the WHERE clause, not only in the read above.
    expect(withdrawal.updateMany).toHaveBeenCalledWith({
      where: { id: 'wd-1', status: 'PROCESSING' },
      data: { status: 'PAID' },
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // PAID is not a money movement: the debit at request time was the money leaving.
    expect(ledgerEntry.create).not.toHaveBeenCalled();
  });

  it('re-credits the owner when the transfer FAILED, keyed for idempotency', async () => {
    withdrawal.findUnique
      .mockResolvedValueOnce(processing)
      .mockResolvedValueOnce({ ...processing, status: 'FAILED' });
    withdrawal.updateMany.mockResolvedValue({ count: 1 });

    await repo.settle({ id: 'wd-1', status: 'FAILED', reversal });

    expect(ledgerEntry.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'ADJUSTMENT',
        amount: 200000,
        sourceRef: 'withdrawal-reversal:wd-1',
      }),
    });
  });

  it('refuses a row that is not PROCESSING, and writes nothing', async () => {
    withdrawal.findUnique.mockResolvedValue({ ...processing, status: 'PAID' });

    expect(await repo.settle({ id: 'wd-1', status: 'FAILED', reversal })).toEqual({
      ok: false,
      reason: 'NOT_PROCESSING',
      status: 'PAID',
    });
    expect(withdrawal.updateMany).not.toHaveBeenCalled();
    expect(ledgerEntry.create).not.toHaveBeenCalled();
  });

  // PYO-4: both settles read PROCESSING; the second loses the guarded update and must
  // neither re-credit nor report success.
  it('loses a concurrent settle cleanly: no credit, and the winning status reported', async () => {
    withdrawal.findUnique
      .mockResolvedValueOnce(processing)
      .mockResolvedValueOnce({ ...processing, status: 'PAID' });
    withdrawal.updateMany.mockResolvedValue({ count: 0 });

    expect(await repo.settle({ id: 'wd-1', status: 'FAILED', reversal })).toEqual({
      ok: false,
      reason: 'NOT_PROCESSING',
      status: 'PAID',
    });
    expect(ledgerEntry.create).not.toHaveBeenCalled();

    withdrawal.findUnique.mockResolvedValueOnce(processing).mockResolvedValueOnce(null);
    expect(await repo.settle({ id: 'wd-1', status: 'FAILED', reversal })).toMatchObject({
      status: 'PROCESSING',
    });
  });

  it('answers NOT_FOUND rather than throwing, so the caller can 404', async () => {
    withdrawal.findUnique.mockResolvedValue(null);
    expect(await repo.settle({ id: 'nope', status: 'PAID', reversal })).toEqual({
      ok: false,
      reason: 'NOT_FOUND',
    });
  });

  it('lists the processing queue oldest first', async () => {
    withdrawal.findMany.mockResolvedValue([processing]);
    const rows = await repo.listProcessing(50);
    expect(rows).toHaveLength(1);
    expect(withdrawal.findMany).toHaveBeenCalledWith({
      where: { status: 'PROCESSING' },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
  });
});

describe('CourierWithdrawalPrismaRepository.settle', () => {
  const courierWithdrawal = { findUnique: jest.fn(), updateMany: jest.fn(), findMany: jest.fn() };
  const courierLedgerEntry = { create: jest.fn() };
  const prisma = {
    courierWithdrawal,
    courierLedgerEntry,
    $transaction: jest.fn((fn) => fn({ courierWithdrawal, courierLedgerEntry })),
  } as unknown as PrismaService;
  const repo = new CourierWithdrawalPrismaRepository(prisma);

  const processing = {
    id: 'cwd-1',
    courierId: 'cou-1',
    amount: '120000',
    bankAccountRef: 'BRI',
    status: 'PROCESSING',
    reference: 'CWD-1',
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const reversal = { sourceRef: 'withdrawal-reversal:cwd-1', description: 'Penarikan gagal' };

  beforeEach(() => jest.clearAllMocks());

  it('marks PAID without touching the courier ledger', async () => {
    courierWithdrawal.findUnique
      .mockResolvedValueOnce(processing)
      .mockResolvedValueOnce({ ...processing, status: 'PAID' });
    courierWithdrawal.updateMany.mockResolvedValue({ count: 1 });

    expect(await repo.settle({ id: 'cwd-1', status: 'PAID', reversal })).toMatchObject({
      ok: true,
    });
    expect(courierLedgerEntry.create).not.toHaveBeenCalled();
  });

  it('re-credits the courier when the transfer FAILED', async () => {
    courierWithdrawal.findUnique
      .mockResolvedValueOnce(processing)
      .mockResolvedValueOnce({ ...processing, status: 'FAILED' });
    courierWithdrawal.updateMany.mockResolvedValue({ count: 1 });

    await repo.settle({ id: 'cwd-1', status: 'FAILED', reversal });

    expect(courierLedgerEntry.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'ADJUSTMENT',
        amount: 120000,
        sourceRef: 'withdrawal-reversal:cwd-1',
      }),
    });
  });

  it('refuses a settled row and a missing row', async () => {
    courierWithdrawal.findUnique.mockResolvedValue({ ...processing, status: 'FAILED' });
    expect(await repo.settle({ id: 'cwd-1', status: 'PAID', reversal })).toEqual({
      ok: false,
      reason: 'NOT_PROCESSING',
      status: 'FAILED',
    });

    courierWithdrawal.findUnique.mockResolvedValue(null);
    expect(await repo.settle({ id: 'cwd-1', status: 'PAID', reversal })).toEqual({
      ok: false,
      reason: 'NOT_FOUND',
    });
    expect(courierLedgerEntry.create).not.toHaveBeenCalled();

    // PYO-4: a lost race changes nothing.
    courierWithdrawal.findUnique
      .mockResolvedValueOnce(processing)
      .mockResolvedValueOnce({ ...processing, status: 'PAID' });
    courierWithdrawal.updateMany.mockResolvedValue({ count: 0 });
    expect(await repo.settle({ id: 'cwd-1', status: 'FAILED', reversal })).toEqual({
      ok: false,
      reason: 'NOT_PROCESSING',
      status: 'PAID',
    });
    courierWithdrawal.findUnique.mockResolvedValueOnce(processing).mockResolvedValueOnce(null);
    expect(await repo.settle({ id: 'cwd-1', status: 'FAILED', reversal })).toMatchObject({
      status: 'PROCESSING',
    });
    expect(courierLedgerEntry.create).not.toHaveBeenCalled();
  });

  it('lists the processing queue oldest first', async () => {
    courierWithdrawal.findMany.mockResolvedValue([processing]);
    expect(await repo.listProcessing(10)).toHaveLength(1);
    expect(courierWithdrawal.findMany).toHaveBeenCalledWith({
      where: { status: 'PROCESSING' },
      orderBy: { createdAt: 'asc' },
      take: 10,
    });
  });
});

describe('WithdrawalPrismaRepository', () => {
  const model = { create: jest.fn(), findMany: jest.fn() };
  const $queryRaw = jest.fn();
  const prisma = { withdrawal: model, $queryRaw } as unknown as PrismaService;
  const repo = new WithdrawalPrismaRepository(prisma);

  const row = {
    id: 'wd-1',
    franchiseOwnerId: 'own-1',
    amount: '150000.50', // Prisma Decimal-ish
    bankAccountRef: 'BCA-123',
    status: 'PENDING',
    reference: 'WD-REF-1',
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-02'),
  };

  beforeEach(() => jest.clearAllMocks());

  // H-13: both withdrawal tables share one reference counter, so both repos delegate to
  // the same `nextval`. `?? 0` is the no-row case — impossible against a real sequence,
  // but a 0 suffix is a visible wrong answer rather than a crash.
  it('reads the shared reference counter from the sequence', async () => {
    $queryRaw.mockResolvedValue([{ v: BigInt(100_042) }]);
    expect(await repo.nextReferenceSequence()).toBe(100_042);
    expect(($queryRaw.mock.calls.at(-1)?.[0] as string[]).join('')).toContain(
      "nextval('withdrawal_reference_seq')",
    );

    $queryRaw.mockResolvedValue([]);
    expect(await repo.nextReferenceSequence()).toBe(0);
  });

  it('creates a withdrawal and maps the Decimal amount to a number', async () => {
    model.create.mockResolvedValue(row);
    const data = {
      franchiseOwnerId: 'own-1',
      amount: 150000.5,
      bankAccountRef: 'BCA-123',
      reference: 'WD-REF-1',
    };
    const result = await repo.create(data as never);
    expect(model.create).toHaveBeenCalledWith({ data });
    expect(result.amount).toBe(150000.5);
    expect(typeof result.amount).toBe('number');
    expect(result.status).toBe('PENDING');
    expect(result.id).toBe('wd-1');
  });

  it('lists withdrawals for an owner ordered by createdAt desc with take limit', async () => {
    model.findMany.mockResolvedValue([row, { ...row, id: 'wd-2', amount: '0' }]);
    const results = await repo.listForOwner('own-1', 25);
    expect(model.findMany).toHaveBeenCalledWith({
      where: { franchiseOwnerId: 'own-1' },
      orderBy: { createdAt: 'desc' },
      take: 25,
    });
    expect(results).toHaveLength(2);
    expect(results[1].amount).toBe(0);
  });

  it('returns empty array when owner has no withdrawals', async () => {
    model.findMany.mockResolvedValue([]);
    expect(await repo.listForOwner('own-x', 10)).toEqual([]);
  });
});

describe('CommissionSchemePrismaRepository', () => {
  const model = { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn() };
  const $transaction = jest.fn();
  const $queryRaw = jest.fn();
  const prisma = { commissionScheme: model, $transaction, $queryRaw } as unknown as PrismaService;
  const repo = new CommissionSchemePrismaRepository(prisma);

  const row = {
    id: 'sch-1',
    depotId: 'dep-1',
    ownerName: 'Pak Budi',
    pct: '12.5',
    effectiveDate: new Date('2026-01-01'),
    createdAt: new Date('2026-01-01'),
  };

  beforeEach(() => jest.clearAllMocks());

  it('lists current schemes DISTINCT ON depotId newest first, mapping pct to number', async () => {
    $queryRaw.mockResolvedValue([row]);
    const results = await repo.listCurrent();
    // Postgres DISTINCT ON, not Prisma's `distinct`: the latter dedupes rows already
    // fetched, so a page bound over the scheme history would drop whole depots — and a
    // depot with no current pct is a commission that silently stops being paid.
    expect($queryRaw).toHaveBeenCalledTimes(1);
    expect(model.findMany).not.toHaveBeenCalled();
    expect(results[0].pct).toBe(12.5);
    expect(results[0].depotId).toBe('dep-1');
  });

  /*
   * CA-2-14. The sibling of the courier-rule boundary above, on the table beside it.
   *
   * Both scheme reads ordered by effective date descending with NO filter on the date, so a
   * scheme dated ahead was the one billing a franchise today — `payout.service.ts:183` reads
   * it on every completed order, and /hq/reconciliation shows it as the rate being charged.
   * `asOf` is a parameter so this is a plain assertion about a boundary rather than a test
   * that has to move the clock.
   */
  it('listCurrent refuses a scheme whose effective date has not arrived', async () => {
    $queryRaw.mockResolvedValue([]);
    const asOf = new Date('2026-09-02T00:00:00.000Z');
    await repo.listCurrent(asOf);
    const [fragments, ...values] = $queryRaw.mock.calls[0] as [string[], ...unknown[]];
    expect(fragments.join('?')).toContain('"effectiveDate" <= ?');
    expect(values).toEqual([asOf]);
  });

  it('currentForDepot refuses a scheme whose effective date has not arrived', async () => {
    model.findFirst.mockResolvedValue(null);
    const asOf = new Date('2026-09-02T00:00:00.000Z');
    expect(await repo.currentForDepot('dep-1', asOf)).toBeNull();
    expect(model.findFirst).toHaveBeenCalledWith({
      where: { depotId: 'dep-1', effectiveDate: { lte: asOf } },
      orderBy: { effectiveDate: 'desc' },
    });
  });

  it('currentForDepot maps pct for the scheme already in force', async () => {
    model.findFirst.mockResolvedValue(row);
    expect((await repo.currentForDepot('dep-1'))?.pct).toBe(12.5);
  });

  it('creates many schemes inside a transaction and maps pct', async () => {
    // create() is called per row to build the transaction ops; $transaction resolves the rows.
    model.create.mockReturnValue('op' as never);
    $transaction.mockResolvedValue([row, { ...row, id: 'sch-2', depotId: 'dep-2', pct: '10' }]);
    const input = [
      { depotId: 'dep-1', ownerName: 'Pak Budi', pct: 12.5, effectiveDate: row.effectiveDate },
      { depotId: 'dep-2', ownerName: null, pct: 10, effectiveDate: row.effectiveDate },
    ];
    const results = await repo.createMany(input as never);
    expect(model.create).toHaveBeenCalledTimes(2);
    expect(model.create).toHaveBeenNthCalledWith(1, { data: input[0] });
    expect(model.create).toHaveBeenNthCalledWith(2, { data: input[1] });
    expect($transaction).toHaveBeenCalledWith(['op', 'op']);
    expect(results.map((r) => r.pct)).toEqual([12.5, 10]);
  });
});

describe('LedgerPrismaRepository', () => {
  const model = {
    create: jest.fn(),
    aggregate: jest.fn(),
    groupBy: jest.fn(),
    findMany: jest.fn(),
    findUnique: jest.fn(),
    count: jest.fn(),
  };
  const $transaction = jest.fn((ops: unknown[]) => Promise.resolve(ops));
  const prisma = { ledgerEntry: model, $transaction } as unknown as PrismaService;
  const repo = new LedgerPrismaRepository(prisma);

  const row = {
    id: 'le-1',
    franchiseOwnerId: 'own-1',
    depotId: 'dep-1',
    type: 'COMMISSION',
    amount: '5000',
    description: 'commission',
    occurredAt: new Date('2026-01-01'),
    createdAt: new Date('2026-01-01'),
  };

  beforeEach(() => jest.clearAllMocks());

  // HD-6 H5: commissions are stored as debits (voids give them back as credits), so HQ's share is the negated net.
  it('sums the net commission per depot in [from, to), a row for every depot asked', async () => {
    model.groupBy.mockResolvedValue([{ depotId: 'dep-1', _sum: { amount: '-7000' } }]);
    const from = new Date('2026-11-01');
    const to = new Date('2026-12-01');
    expect(await repo.commissionByDepot(['dep-1', 'dep-2'], from, to)).toEqual([
      { depotId: 'dep-1', commissionIdr: 7000 },
      { depotId: 'dep-2', commissionIdr: 0 },
    ]);
    expect(model.groupBy).toHaveBeenCalledWith({
      by: ['depotId'],
      where: { type: 'COMMISSION', depotId: { in: ['dep-1', 'dep-2'] }, occurredAt: { gte: from, lt: to } },
      _sum: { amount: true },
    });
    model.groupBy.mockResolvedValue([{ depotId: 'dep-1', _sum: { amount: null } }]);
    expect((await repo.commissionByDepot(['dep-1'], from, to))[0].commissionIdr).toBe(0);
  });

  // A depot with several owners writes one row per owner, so a reversal finds them by order.
  it('finds every entry pushed for an order, with the key each was pushed under', async () => {
    model.findMany.mockResolvedValue([
      { ...row, sourceRef: 'order:o1:SALE:own-1' },
      { ...row, id: 'le-2', sourceRef: 'order:o1:SALE:own-2' },
    ]);
    const out = await repo.findByOrder('o1');
    expect(model.findMany).toHaveBeenCalledWith({
      where: { sourceRef: { startsWith: 'order:o1:' } },
      orderBy: { createdAt: 'asc' },
    });
    expect(out.map((e) => [e.id, e.sourceRef, e.amount])).toEqual([
      ['le-1', 'order:o1:SALE:own-1', 5000],
      ['le-2', 'order:o1:SALE:own-2', 5000],
    ]);
  });

  // H-7: a sale and the commission it owes go in as one unit, or a crash between them
  // leaves the owner credited for a sale HQ never took its cut of.
  it('writes a set of entries in one transaction', async () => {
    const entries = [
      {
        franchiseOwnerId: 'own-1',
        depotId: null,
        type: 'SALE_SETTLEMENT' as const,
        amount: 1000,
        description: 'Penjualan',
      },
      {
        franchiseOwnerId: 'own-1',
        depotId: null,
        type: 'COMMISSION' as const,
        amount: -50,
        description: 'Komisi',
      },
    ];
    await repo.createAll(entries);
    expect($transaction).toHaveBeenCalledTimes(1);
    expect(model.create).toHaveBeenCalledTimes(2);
  });

  it('creates a ledger entry and maps the amount', async () => {
    model.create.mockResolvedValue(row);
    const data = {
      franchiseOwnerId: 'own-1',
      depotId: 'dep-1',
      type: 'COMMISSION',
      amount: 5000,
      description: 'commission',
      occurredAt: row.occurredAt,
    };
    const result = await repo.create(data as never);
    expect(model.create).toHaveBeenCalledWith({ data });
    expect(result.amount).toBe(5000);
    expect(result.depotId).toBe('dep-1');
  });

  it('finds a pushed entry by source ref, and returns null when there is none', async () => {
    model.findUnique.mockResolvedValueOnce(row);
    const found = await repo.findBySourceRef('order:o1:SALE');
    expect(model.findUnique).toHaveBeenCalledWith({ where: { sourceRef: 'order:o1:SALE' } });
    expect(found?.amount).toBe(5000);

    model.findUnique.mockResolvedValueOnce(null);
    expect(await repo.findBySourceRef('order:none:SALE')).toBeNull();
  });

  it('returns balance sum, coercing null _sum to 0', async () => {
    model.aggregate.mockResolvedValue({ _sum: { amount: '7500' } });
    expect(await repo.balanceFor('own-1')).toBe(7500);
    expect(model.aggregate).toHaveBeenCalledWith({
      where: { franchiseOwnerId: 'own-1' },
      _sum: { amount: true },
    });

    model.aggregate.mockResolvedValue({ _sum: { amount: null } });
    expect(await repo.balanceFor('own-2')).toBe(0);
  });

  it('lists owners with positive balances sorted descending', async () => {
    model.groupBy.mockResolvedValue([
      { franchiseOwnerId: 'a', _sum: { amount: '100' } },
      { franchiseOwnerId: 'b', _sum: { amount: '500' } },
      { franchiseOwnerId: 'c', _sum: { amount: '0' } }, // filtered out (not > 0)
      { franchiseOwnerId: 'd', _sum: { amount: null } }, // null -> 0, filtered out
    ]);
    const owners = await repo.ownersWithBalance();
    expect(model.groupBy).toHaveBeenCalledWith({
      by: ['franchiseOwnerId'],
      _sum: { amount: true },
    });
    expect(owners).toEqual([
      { franchiseOwnerId: 'b', availableBalance: 500 },
      { franchiseOwnerId: 'a', availableBalance: 100 },
    ]);
  });

  it('sums by type since a date', async () => {
    const since = new Date('2026-01-01');
    model.aggregate.mockResolvedValue({ _sum: { amount: '250' } });
    expect(await repo.sumByType('own-1', 'WITHDRAWAL' as never, since)).toBe(250);
    expect(model.aggregate).toHaveBeenCalledWith({
      where: { franchiseOwnerId: 'own-1', type: 'WITHDRAWAL', occurredAt: { gte: since } },
      _sum: { amount: true },
    });

    model.aggregate.mockResolvedValue({ _sum: { amount: null } });
    expect(await repo.sumByType('own-1', 'WITHDRAWAL' as never, since)).toBe(0);
  });

  it('lists entries for an owner paginated with total count', async () => {
    model.findMany.mockResolvedValue([row]);
    model.count.mockResolvedValue(1);
    const result = await repo.listForOwner('own-1', 2, 20);
    expect(model.findMany).toHaveBeenCalledWith({
      where: { franchiseOwnerId: 'own-1' },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      skip: 20, // (2-1)*20
      take: 20,
    });
    expect(model.count).toHaveBeenCalledWith({ where: { franchiseOwnerId: 'own-1' } });
    expect(result.total).toBe(1);
    expect(result.items[0].amount).toBe(5000);
    // A short page ends the walk: nothing to page on to.
    expect(result.nextCursor).toBeNull();
  });

  it('seeks past a ledger cursor rather than an offset (audit Q-16)', async () => {
    model.findMany.mockResolvedValue([row]);
    model.count.mockResolvedValue(900);
    const result = await repo.listForOwner('own-1', 45, 1, encodeCursor('led-0'));
    expect(model.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: { id: 'led-0' }, skip: 1, take: 1 }),
    );
    expect(result.nextCursor).toBe(encodeCursor(row.id));
  });
});

// Courier twin of the B-8 fix, plus B-10: this debit was the only one of the four courier
// ledger writes with no sourceRef, so it alone had no idempotency key.
describe('CourierWithdrawalPrismaRepository.withdrawWithDebit', () => {
  const courierWithdrawal = { create: jest.fn() };
  const courierLedgerEntry = { aggregate: jest.fn(), create: jest.fn() };
  const $executeRaw = jest.fn();
  const prisma = {
    courierWithdrawal,
    courierLedgerEntry,
    $executeRaw,
    $transaction: jest.fn((fn) => fn({ courierWithdrawal, courierLedgerEntry, $executeRaw })),
  } as unknown as PrismaService;
  const repo = new CourierWithdrawalPrismaRepository(prisma);

  const input = {
    courierId: 'cou-1',
    amount: 300,
    bankAccountRef: 'BRI',
    reference: 'CWD-9',
    status: 'PROCESSING' as const,
    description: 'Penarikan saldo · CWD-9',
  };
  const created = {
    id: 'cw',
    courierId: 'cou-1',
    amount: '300',
    bankAccountRef: 'BRI',
    status: 'PROCESSING',
    reference: 'CWD-9',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => jest.clearAllMocks());

  it('debits with a sourceRef so a retry cannot debit twice', async () => {
    courierLedgerEntry.aggregate.mockResolvedValue({ _sum: { amount: 1000 } });
    courierWithdrawal.create.mockResolvedValue(created);

    await repo.withdrawWithDebit(input);

    expect(courierLedgerEntry.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ amount: -300, sourceRef: 'withdrawal:CWD-9' }),
    });
  });

  it('locks per courier before reading, and writes both rows in one transaction', async () => {
    courierLedgerEntry.aggregate.mockResolvedValue({ _sum: { amount: 1000 } });
    courierWithdrawal.create.mockResolvedValue(created);

    const out = await repo.withdrawWithDebit(input);

    expect(out.ok).toBe(true);
    expect($executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      courierLedgerEntry.aggregate.mock.invocationCallOrder[0],
    );
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('writes nothing at all when the balance is short', async () => {
    courierLedgerEntry.aggregate.mockResolvedValue({ _sum: { amount: 10 } });

    const out = await repo.withdrawWithDebit(input);

    expect(out).toEqual({ ok: false, balance: 10 });
    expect(courierWithdrawal.create).not.toHaveBeenCalled();
    expect(courierLedgerEntry.create).not.toHaveBeenCalled();
  });

  it('treats an empty ledger as a zero balance', async () => {
    courierLedgerEntry.aggregate.mockResolvedValue({ _sum: { amount: null } });
    expect(await repo.withdrawWithDebit(input)).toEqual({ ok: false, balance: 0 });
  });
});

describe('CourierWithdrawalPrismaRepository', () => {
  const model = { create: jest.fn(), findMany: jest.fn() };
  const $queryRaw = jest.fn();
  const prisma = { courierWithdrawal: model, $queryRaw } as unknown as PrismaService;
  const repo = new CourierWithdrawalPrismaRepository(prisma);

  const row = {
    id: 'cwd-1',
    courierId: 'cou-1',
    amount: '75000',
    bankAccountRef: 'BRI-9',
    status: 'PENDING',
    reference: 'CWD-REF-1',
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-02'),
  };

  beforeEach(() => jest.clearAllMocks());

  // H-13: both withdrawal tables share one reference counter, so both repos delegate to
  // the same `nextval`. `?? 0` is the no-row case — impossible against a real sequence,
  // but a 0 suffix is a visible wrong answer rather than a crash.
  it('reads the shared reference counter from the sequence', async () => {
    $queryRaw.mockResolvedValue([{ v: BigInt(100_042) }]);
    expect(await repo.nextReferenceSequence()).toBe(100_042);
    expect(($queryRaw.mock.calls.at(-1)?.[0] as string[]).join('')).toContain(
      "nextval('withdrawal_reference_seq')",
    );

    $queryRaw.mockResolvedValue([]);
    expect(await repo.nextReferenceSequence()).toBe(0);
  });

  it('creates a courier withdrawal and maps the amount', async () => {
    model.create.mockResolvedValue(row);
    const data = {
      courierId: 'cou-1',
      amount: 75000,
      bankAccountRef: 'BRI-9',
      reference: 'CWD-REF-1',
    };
    const result = await repo.create(data as never);
    expect(model.create).toHaveBeenCalledWith({ data });
    expect(result.amount).toBe(75000);
    expect(result.courierId).toBe('cou-1');
    expect(result.status).toBe('PENDING');
  });

  it('lists withdrawals for a courier ordered desc with take', async () => {
    model.findMany.mockResolvedValue([row]);
    const results = await repo.listForCourier('cou-1', 15);
    expect(model.findMany).toHaveBeenCalledWith({
      where: { courierId: 'cou-1' },
      orderBy: { createdAt: 'desc' },
      take: 15,
    });
    expect(results[0].reference).toBe('CWD-REF-1');
  });

  it('returns empty array when courier has no withdrawals', async () => {
    model.findMany.mockResolvedValue([]);
    expect(await repo.listForCourier('cou-x', 5)).toEqual([]);
  });
});

describe('ExpenseClaimPrismaRepository', () => {
  const model = {
    create: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
  };
  const executeRaw = jest.fn().mockResolvedValue(1);
  const prisma = {
    expenseClaim: model,
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({ expenseClaim: model, $executeRaw: executeRaw }),
  } as unknown as PrismaService;
  const repo = new ExpenseClaimPrismaRepository(prisma);

  const row = {
    id: 'ec-1',
    courierId: 'cou-1',
    depotId: 'dep-1',
    category: 'FUEL',
    amount: '30000',
    description: 'petrol',
    receiptUrl: 'https://x/receipt.jpg',
    status: 'PENDING',
    reviewedBy: null,
    reviewedAt: null,
    reviewNote: null,
    ledgerEntryId: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
  };

  beforeEach(() => jest.clearAllMocks());

  describe('createCheckingReceipt', () => {
    const data = {
      courierId: 'cou-1',
      depotId: 'dep-1',
      category: 'FUEL' as never,
      amount: 30000,
      description: 'petrol',
      receiptUrl: 'https://x/receipt.jpg',
      status: 'PENDING' as const,
    };

    it('counts and inserts under one per-receipt lock, and reports a reused receipt', async () => {
      model.count.mockResolvedValue(1);
      model.create.mockResolvedValue(row);

      const out = await repo.createCheckingReceipt(data, 'https://x/receipt.jpg');

      expect(executeRaw).toHaveBeenCalledTimes(1);
      expect(model.count).toHaveBeenCalledWith({ where: { receiptUrl: 'https://x/receipt.jpg' } });
      expect(out.receiptAlreadyUsed).toBe(true);
      expect(out.claim.id).toBe('ec-1');
    });

    it('reports a fresh receipt as unused', async () => {
      model.count.mockResolvedValue(0);
      model.create.mockResolvedValue(row);

      expect((await repo.createCheckingReceipt(data, 'https://x/receipt.jpg')).receiptAlreadyUsed).toBe(
        false,
      );
    });

    it('takes no lock and does no counting when there is no receipt to check', async () => {
      model.create.mockResolvedValue(row);

      const out = await repo.createCheckingReceipt(data, null);

      expect(executeRaw).not.toHaveBeenCalled();
      expect(model.count).not.toHaveBeenCalled();
      expect(out.receiptAlreadyUsed).toBe(false);
    });
  });

  it('creates a claim and maps the amount + category + status', async () => {
    model.create.mockResolvedValue(row);
    const data = {
      courierId: 'cou-1',
      depotId: 'dep-1',
      category: 'FUEL',
      amount: 30000,
      description: 'petrol',
      receiptUrl: 'https://x/receipt.jpg',
    };
    const result = await repo.create(data as never);
    expect(model.create).toHaveBeenCalledWith({ data });
    expect(result.amount).toBe(30000);
    expect(result.category).toBe('FUEL');
    expect(result.status).toBe('PENDING');
  });

  it('finds a claim by id', async () => {
    model.findUnique.mockResolvedValue(row);
    const result = await repo.findById('ec-1');
    expect(model.findUnique).toHaveBeenCalledWith({ where: { id: 'ec-1' } });
    expect(result?.id).toBe('ec-1');
  });

  it('returns null when claim not found', async () => {
    model.findUnique.mockResolvedValue(null);
    expect(await repo.findById('missing')).toBeNull();
  });

  it('marks a claim reviewed with approval fields and stamps reviewedAt', async () => {
    const reviewed = {
      ...row,
      status: 'APPROVED',
      reviewedBy: 'mgr-1',
      reviewNote: 'ok',
      ledgerEntryId: 'le-9',
      reviewedAt: new Date('2026-01-03'),
    };
    model.updateMany.mockResolvedValue({ count: 1 });
    model.findUnique.mockResolvedValue(reviewed);
    const result = await repo.markReviewed('ec-1', {
      status: 'APPROVED' as never,
      reviewedBy: 'mgr-1',
      reviewNote: 'ok',
      ledgerEntryId: 'le-9',
    });
    // PYO-4: the pending guard is in the WHERE clause.
    expect(model.updateMany).toHaveBeenCalledWith({
      where: { id: 'ec-1', status: 'PENDING' },
      data: {
        status: 'APPROVED',
        reviewedBy: 'mgr-1',
        reviewNote: 'ok',
        ledgerEntryId: 'le-9',
        reviewedAt: expect.any(Date),
      },
    });
    expect(result?.status).toBe('APPROVED');
    expect(result?.ledgerEntryId).toBe('le-9');
  });

  it('defaults ledgerEntryId to null when omitted, and answers null when no longer pending', async () => {
    model.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      repo.markReviewed('ec-1', {
        status: 'REJECTED' as never,
        reviewedBy: 'mgr-1',
        reviewNote: 'no receipt',
      }),
    ).resolves.toBeNull();
    expect(model.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ ledgerEntryId: null }) }),
    );
  });

  // The cash book's "Keluar": half-open on reviewedAt, so midnight belongs to one day only.
  it('reads one depot approved claims in a half-open window, oldest first', async () => {
    const from = new Date('2026-12-29T17:00:00.000Z');
    const to = new Date('2026-12-30T17:00:00.000Z');
    model.findMany.mockResolvedValue([{ ...row, status: 'APPROVED', reviewedAt: from }]);
    const out = await repo.approvedInWindow('dep-1', from, to);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: row.id, status: 'APPROVED', reviewedAt: from });
    expect(model.findMany).toHaveBeenCalledWith({
      where: { depotId: 'dep-1', status: 'APPROVED', reviewedAt: { gte: from, lt: to } },
      orderBy: { reviewedAt: 'asc' },
      take: 1000,
    });
  });

  // The closing report's "still waiting": one depot, PENDING only, oldest first, the caller's bound.
  it('reads one depot pending claims, oldest first', async () => {
    model.findMany.mockResolvedValue([{ ...row, status: 'PENDING' }]);
    const out = await repo.pendingForDepot('dep-1', 201);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: row.id, status: 'PENDING' });
    expect(model.findMany).toHaveBeenCalledWith({
      where: { depotId: 'dep-1', status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
      take: 201,
    });
  });

  it('counts a receipt', async () => {
    model.count.mockResolvedValue(2);
    await expect(repo.countByReceiptUrl('https://b/pod/x.jpg')).resolves.toBe(2);
    expect(model.count).toHaveBeenLastCalledWith({ where: { receiptUrl: 'https://b/pod/x.jpg' } });
  });

  it('counts the auto-approved claims of a courier since a time (PPA-11)', async () => {
    const since = new Date('2026-11-06T00:00:00Z');
    model.count.mockResolvedValue(4);
    await expect(repo.countAutoApprovedSince('cou-1', since)).resolves.toBe(4);
    expect(model.count).toHaveBeenLastCalledWith({
      where: { courierId: 'cou-1', status: 'APPROVED', reviewedBy: null, createdAt: { gte: since } },
    });
  });

  it('lists claims for a courier paginated with total', async () => {
    model.findMany.mockResolvedValue([row]);
    model.count.mockResolvedValue(3);
    const result = await repo.listForCourier('cou-1', 2, 10);
    expect(model.findMany).toHaveBeenCalledWith({
      where: { courierId: 'cou-1' },
      orderBy: { createdAt: 'desc' },
      skip: 10,
      take: 10,
    });
    expect(model.count).toHaveBeenCalledWith({ where: { courierId: 'cou-1' } });
    expect(result.total).toBe(3);
    expect(result.items[0].amount).toBe(30000);
  });

  it('searches for a depot with both depotId and status filters', async () => {
    model.findMany.mockResolvedValue([row]);
    model.count.mockResolvedValue(1);
    // AUTHZ-A5: the queue filters on a SET of depots now — one entry for a named depot,
    // the reviewer's own depots when they asked for "all".
    const result = await repo.searchForDepot(['dep-1'], 'PENDING' as never, 1, 50);
    const where = { depotId: { in: ['dep-1'] }, status: 'PENDING' };
    expect(model.findMany).toHaveBeenCalledWith({
      where,
      orderBy: { createdAt: 'desc' },
      skip: 0,
      take: 50,
    });
    expect(model.count).toHaveBeenCalledWith({ where });
    expect(result.total).toBe(1);
  });

  it('searches with empty where when depotId and status are null', async () => {
    model.findMany.mockResolvedValue([]);
    model.count.mockResolvedValue(0);
    const result = await repo.searchForDepot(null, null, 1, 20);
    expect(model.findMany).toHaveBeenCalledWith({
      where: {},
      orderBy: { createdAt: 'desc' },
      skip: 0,
      take: 20,
    });
    expect(model.count).toHaveBeenCalledWith({ where: {} });
    expect(result.items).toEqual([]);
    expect(result.total).toBe(0);
  });

  /*
   * CA-2-59. By `reviewedAt`, not `createdAt`: a claim filed in June and approved in July
   * is July's cost — the same rule the goods cost uses with `receivedAt`. And only
   * APPROVED: a pending claim is a request, and a rejected one never became money.
   */
  it('groups APPROVED claims per depot by when they were approved (CA-2-59)', async () => {
    const from = new Date('2026-06-30T17:00:00.000Z');
    const to = new Date('2026-07-31T17:00:00.000Z');
    (model as unknown as { groupBy: jest.Mock }).groupBy = jest.fn().mockResolvedValue([
      { depotId: 'dep-1', _sum: { amount: '50000' } },
      { depotId: 'dep-2', _sum: { amount: null } },
      { depotId: null, _sum: { amount: '77000' } },
    ]);

    const out = await repo.approvedTotalByDepot(['dep-1', 'dep-2'], from, to);

    expect((model as unknown as { groupBy: jest.Mock }).groupBy).toHaveBeenCalledWith({
      by: ['depotId'],
      where: {
        depotId: { in: ['dep-1', 'dep-2'] },
        status: 'APPROVED',
        reviewedAt: { gte: from, lt: to },
      },
      _sum: { amount: true },
    });
    expect(out.get('dep-1')).toBe(50000);
    expect(out.get('dep-2')).toBe(0);
    expect(out.size).toBe(2);
  });

  it('asks nothing for no depots (CA-2-59)', async () => {
    const groupBy = jest.fn();
    (model as unknown as { groupBy: jest.Mock }).groupBy = groupBy;
    expect((await repo.approvedTotalByDepot([], new Date(), new Date())).size).toBe(0);
    expect(groupBy).not.toHaveBeenCalled();
  });
});

describe('CourierLedgerPrismaRepository', () => {
  const ledgerModel = {
    create: jest.fn(),
    findUnique: jest.fn(),
    aggregate: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    groupBy: jest.fn(),
  };
  const ruleModel = {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn(),
    findUnique: jest.fn(),
    delete: jest.fn(),
  };
  const prisma = {
    courierLedgerEntry: ledgerModel,
    courierEarningRule: ruleModel,
  } as unknown as PrismaService;
  const repo = new CourierLedgerPrismaRepository(prisma);

  const entryRow = {
    id: 'cle-1',
    courierId: 'cou-1',
    depotId: 'dep-1',
    type: 'EARNING',
    amount: '12000',
    description: 'delivery fare',
    sourceRef: 'order-1',
    occurredAt: new Date('2026-01-01'),
    createdAt: new Date('2026-01-01'),
  };

  const ruleRow = {
    id: 'rule-1',
    depotId: 'dep-1',
    effectiveDate: new Date('2026-01-01'),
    createdAt: new Date('2026-01-01'),
    baseFare: '8000',
    peakBonus: '2000',
    onTimeBonus: '1000',
    peakStartHour: 17,
    peakEndHour: 20,
    monthlyTarget: '5000000',
    tiers: [{ deliveries: 25, bonus: '25000' }],
  };

  const TIER_INCLUDE = { tiers: { orderBy: { deliveries: 'asc' } } };

  beforeEach(() => jest.clearAllMocks());

  it('creates a courier ledger entry and maps amount', async () => {
    ledgerModel.create.mockResolvedValue(entryRow);
    const data = {
      courierId: 'cou-1',
      depotId: 'dep-1',
      type: 'EARNING',
      amount: 12000,
      description: 'delivery fare',
      sourceRef: 'order-1',
      occurredAt: entryRow.occurredAt,
    };
    const result = await repo.create(data as never);
    expect(ledgerModel.create).toHaveBeenCalledWith({ data });
    expect(result.amount).toBe(12000);
    expect(result.sourceRef).toBe('order-1');
  });

  it('finds an entry by sourceRef', async () => {
    ledgerModel.findUnique.mockResolvedValue(entryRow);
    const result = await repo.findBySourceRef('order-1');
    expect(ledgerModel.findUnique).toHaveBeenCalledWith({ where: { sourceRef: 'order-1' } });
    expect(result?.id).toBe('cle-1');
  });

  it('returns null when sourceRef not found (idempotency guard)', async () => {
    ledgerModel.findUnique.mockResolvedValue(null);
    expect(await repo.findBySourceRef('nope')).toBeNull();
  });

  it('returns balance, coercing null to 0', async () => {
    ledgerModel.aggregate.mockResolvedValue({ _sum: { amount: '12000' } });
    expect(await repo.balanceFor('cou-1')).toBe(12000);
    expect(ledgerModel.aggregate).toHaveBeenCalledWith({
      where: { courierId: 'cou-1' },
      _sum: { amount: true },
    });

    ledgerModel.aggregate.mockResolvedValue({ _sum: { amount: null } });
    expect(await repo.balanceFor('cou-2')).toBe(0);
  });

  it('sums by type since a date', async () => {
    const since = new Date('2026-01-01');
    ledgerModel.aggregate.mockResolvedValue({ _sum: { amount: '9000' } });
    expect(await repo.sumByType('cou-1', 'EARNING' as never, since)).toBe(9000);
    expect(ledgerModel.aggregate).toHaveBeenCalledWith({
      where: { courierId: 'cou-1', type: 'EARNING', occurredAt: { gte: since } },
      _sum: { amount: true },
    });

    ledgerModel.aggregate.mockResolvedValue({ _sum: { amount: null } });
    expect(await repo.sumByType('cou-1', 'EARNING' as never, since)).toBe(0);
  });

  it('counts by type since a date (monthly delivery count for tiers)', async () => {
    const since = new Date('2026-01-01');
    ledgerModel.count.mockResolvedValue(26);
    expect(await repo.countByType('cou-1', 'EARNING' as never, since)).toBe(26);
    expect(ledgerModel.count).toHaveBeenCalledWith({
      where: { courierId: 'cou-1', type: 'EARNING', occurredAt: { gte: since } },
    });

    // Narrowed to one depot: the incentive ladder belongs to that depot's rule, so a
    // courier's deliveries elsewhere must not walk it up.
    await repo.countByType('cou-1', 'EARNING' as never, since, 'dep-1');
    expect(ledgerModel.count).toHaveBeenLastCalledWith({
      where: { courierId: 'cou-1', type: 'EARNING', occurredAt: { gte: since }, depotId: 'dep-1' },
    });

    // `until` is an exclusive upper bound: a late event for a past month must not count
    // the deliveries of the months after it.
    const until = new Date('2026-02-01');
    await repo.countByType('cou-1', 'EARNING' as never, since, undefined, until);
    expect(ledgerModel.count).toHaveBeenLastCalledWith({
      where: { courierId: 'cou-1', type: 'EARNING', occurredAt: { gte: since, lt: until } },
    });
  });

  /*
   * CA-2-59. The network P&L wants one number per depot, not one per courier, and asking
   * `earningsByDepot` once per depot is a query per depot for something the database can
   * group in one pass.
   *
   * The window is HALF-OPEN here where `earningsByDepot` above is inclusive, and that is
   * deliberate: a depot report names an inclusive last day, while a P&L month boundary must
   * belong to exactly one month or two months both bill the same midnight.
   */
  it('groups commission per depot over a half-open window (CA-2-59)', async () => {
    const from = new Date('2026-06-30T17:00:00.000Z');
    const to = new Date('2026-07-31T17:00:00.000Z');
    ledgerModel.groupBy.mockResolvedValue([
      { depotId: 'dep-1', _sum: { amount: '250000' } },
      // Prisma answers a null sum for a group it cannot total; that is 0 rupiah, not NaN.
      { depotId: 'dep-2', _sum: { amount: null } },
      // An entry with no depot cannot be attributed and must not crash the roll-up.
      { depotId: null, _sum: { amount: '99000' } },
    ]);

    const out = await repo.commissionByDepot(['dep-1', 'dep-2'], from, to);

    expect(ledgerModel.groupBy).toHaveBeenCalledWith({
      by: ['depotId'],
      where: {
        depotId: { in: ['dep-1', 'dep-2'] },
        type: { in: ['EARNING', 'INCENTIVE'] },
        occurredAt: { gte: from, lt: to },
      },
      _sum: { amount: true },
    });
    expect(out.get('dep-1')).toBe(250000);
    expect(out.get('dep-2')).toBe(0);
    expect(out.size).toBe(2);
  });

  it('asks nothing for no depots (CA-2-59)', async () => {
    ledgerModel.groupBy.mockClear();
    expect((await repo.commissionByDepot([], new Date(), new Date())).size).toBe(0);
    expect(ledgerModel.groupBy).not.toHaveBeenCalled();
  });

  /*
   * E-1. The depot's commission report reads this instead of multiplying its own delivery
   * count by its own flat rate — a rate configured in delivery-service, which pays nobody,
   * so the manager's report and the courier's ledger stated different amounts for the same
   * work. Credits only: a deduction or a withdrawal is not pay.
   */
  it("sums a depot's paid earnings per courier, counting only EARNING as deliveries", async () => {
    const from = new Date('2026-06-01');
    const to = new Date('2026-07-01');
    ledgerModel.groupBy.mockResolvedValue([
      { courierId: 'cou-1', type: 'EARNING', _sum: { amount: '24000' }, _count: { _all: 2 } },
      { courierId: 'cou-1', type: 'INCENTIVE', _sum: { amount: '50000' }, _count: { _all: 1 } },
      { courierId: 'cou-2', type: 'EARNING', _sum: { amount: '12000' }, _count: { _all: 1 } },
      // Paid a bonus and nothing else this window: money, but no delivery behind it.
      { courierId: 'cou-3', type: 'INCENTIVE', _sum: { amount: '30000' }, _count: { _all: 1 } },
      // Prisma answers a null sum for a group it cannot total; that is 0 rupiah, not NaN.
      { courierId: 'cou-4', type: 'EARNING', _sum: { amount: null }, _count: { _all: 1 } },
    ]);

    const rows = await repo.earningsByDepot('dep-1', from, to);

    expect(ledgerModel.groupBy).toHaveBeenCalledWith({
      by: ['courierId', 'type'],
      where: {
        depotId: 'dep-1',
        type: { in: ['EARNING', 'INCENTIVE'] },
        occurredAt: { gte: from, lte: to },
      },
      _sum: { amount: true },
      _count: { _all: true },
    });
    // The incentive is money the courier was paid, so it is in `earnedIdr` — but it is not
    // a delivery, so it must not raise `paidDeliveries`.
    expect(rows).toEqual([
      { courierId: 'cou-1', earnedIdr: 74000, paidDeliveries: 2 },
      { courierId: 'cou-2', earnedIdr: 12000, paidDeliveries: 1 },
      { courierId: 'cou-3', earnedIdr: 30000, paidDeliveries: 0 },
      { courierId: 'cou-4', earnedIdr: 0, paidDeliveries: 1 },
    ]);
  });

  it('lists entries for a courier paginated with total', async () => {
    ledgerModel.findMany.mockResolvedValue([entryRow]);
    ledgerModel.count.mockResolvedValue(1);
    const result = await repo.listForCourier('cou-1', 3, 10);
    expect(ledgerModel.findMany).toHaveBeenCalledWith({
      where: { courierId: 'cou-1' },
      orderBy: { occurredAt: 'desc' },
      skip: 20, // (3-1)*10
      take: 10,
    });
    expect(ledgerModel.count).toHaveBeenCalledWith({ where: { courierId: 'cou-1' } });
    expect(result.total).toBe(1);
    expect(result.items[0].amount).toBe(12000);
  });

  it('currentRule prefers the depot-specific newest rule', async () => {
    ruleModel.findFirst.mockResolvedValueOnce(ruleRow);
    const rule = await repo.currentRule('dep-1');
    expect(ruleModel.findFirst).toHaveBeenCalledWith({
      where: { depotId: 'dep-1', effectiveDate: { lte: expect.any(Date) } },
      orderBy: { effectiveDate: 'desc' },
      include: TIER_INCLUDE,
    });
    expect(ruleModel.findFirst).toHaveBeenCalledTimes(1); // no fallback needed
    expect(rule).toMatchObject({
      baseFare: 8000,
      peakBonus: 2000,
      onTimeBonus: 1000,
      peakStartHour: 17,
      peakEndHour: 20,
      monthlyTarget: 5000000,
      tiers: [{ deliveries: 25, bonus: 25000 }],
    });
  });

  it('currentRule falls back to the network default when depot has no rule', async () => {
    ruleModel.findFirst
      .mockResolvedValueOnce(null) // depot-specific miss
      .mockResolvedValueOnce({ ...ruleRow, depotId: null }); // network default
    const rule = await repo.currentRule('dep-1');
    expect(ruleModel.findFirst).toHaveBeenNthCalledWith(2, {
      where: { depotId: null, effectiveDate: { lte: expect.any(Date) } },
      orderBy: { effectiveDate: 'desc' },
      include: TIER_INCLUDE,
    });
    expect(rule?.baseFare).toBe(8000);
  });

  it('currentRule queries only the network default when depotId is null', async () => {
    ruleModel.findFirst.mockResolvedValueOnce({ ...ruleRow, depotId: null });
    const rule = await repo.currentRule(null);
    expect(ruleModel.findFirst).toHaveBeenCalledTimes(1);
    expect(ruleModel.findFirst).toHaveBeenCalledWith({
      where: { depotId: null, effectiveDate: { lte: expect.any(Date) } },
      orderBy: { effectiveDate: 'desc' },
      include: TIER_INCLUDE,
    });
    expect(rule?.peakEndHour).toBe(20);
  });

  /*
   * The bug, as a test. This query had no date filter, so it returned the row with the
   * LATEST effective date whether or not that date had arrived. On production there were
   * three network rules — 2026-01-01, 2026-08-20 and 2030-01-19 — and couriers were being
   * paid under the 2030 one.
   *
   * `asOf` is a parameter so this is a plain assertion about a boundary rather than a test
   * that has to move the clock.
   */
  it('currentRule refuses a rule whose effective date has not arrived', async () => {
    ruleModel.findFirst.mockResolvedValueOnce(null);
    const asOf = new Date('2026-08-31T00:00:00.000Z');
    await repo.currentRule(null, asOf);
    expect(ruleModel.findFirst).toHaveBeenCalledWith({
      where: { depotId: null, effectiveDate: { lte: asOf } },
      orderBy: { effectiveDate: 'desc' },
      include: TIER_INCLUDE,
    });
  });

  it('findRule reads one rule by id, tiers included', async () => {
    ruleModel.findUnique.mockResolvedValueOnce(ruleRow);
    const rule = await repo.findRule('rule-1');
    expect(ruleModel.findUnique).toHaveBeenCalledWith({
      where: { id: 'rule-1' },
      include: TIER_INCLUDE,
    });
    expect(rule?.baseFare).toBe(8000);
  });

  it('findRule returns null for an id that is not there', async () => {
    ruleModel.findUnique.mockResolvedValueOnce(null);
    expect(await repo.findRule('nope')).toBeNull();
  });

  it('deleteRule removes the row', async () => {
    ruleModel.delete.mockResolvedValueOnce(undefined);
    await repo.deleteRule('rule-1');
    expect(ruleModel.delete).toHaveBeenCalledWith({ where: { id: 'rule-1' } });
  });
  it('currentRule returns null when no rule exists at all', async () => {
    ruleModel.findFirst.mockResolvedValue(null);
    expect(await repo.currentRule('dep-1')).toBeNull();
    expect(await repo.currentRule(null)).toBeNull();
  });

  it('lists all rules newest first', async () => {
    ruleModel.findMany.mockResolvedValue([ruleRow]);
    const rules = await repo.listRules();
    expect(ruleModel.findMany).toHaveBeenCalledWith({
      orderBy: { effectiveDate: 'desc' },
      include: TIER_INCLUDE,
    });
    expect(rules[0]).toEqual({
      id: 'rule-1',
      depotId: 'dep-1',
      effectiveDate: ruleRow.effectiveDate,
      createdAt: ruleRow.createdAt,
      baseFare: 8000,
      peakBonus: 2000,
      onTimeBonus: 1000,
      peakStartHour: 17,
      peakEndHour: 20,
      monthlyTarget: 5000000,
      tiers: [{ deliveries: 25, bonus: 25000 }],
    });
  });

  it('creates a rule with the explicit field mapping', async () => {
    ruleModel.create.mockResolvedValue(ruleRow);
    const data = {
      depotId: 'dep-1',
      baseFare: 8000,
      peakBonus: 2000,
      onTimeBonus: 1000,
      peakStartHour: 17,
      peakEndHour: 20,
      monthlyTarget: 5000000,
      tiers: [{ deliveries: 25, bonus: 25000 }],
      effectiveDate: ruleRow.effectiveDate,
      createdBy: 'hq-1',
    };
    const result = await repo.createRule(data as never);
    expect(ruleModel.create).toHaveBeenCalledWith({
      data: {
        depotId: 'dep-1',
        baseFare: 8000,
        peakBonus: 2000,
        onTimeBonus: 1000,
        peakStartHour: 17,
        peakEndHour: 20,
        monthlyTarget: 5000000,
        effectiveDate: ruleRow.effectiveDate,
        // PYO-6: the author is stored with the rule.
        createdBy: 'hq-1',
        tiers: { create: [{ deliveries: 25, bonus: 25000 }] },
      },
      include: TIER_INCLUDE,
    });
    expect(result.baseFare).toBe(8000);
  });
});

describe('withdrawWithDebit idempotency (owner + courier)', () => {
  const row = (extra: object = {}) => ({
    id: 'w-1',
    amount: '500',
    bankAccountRef: 'BCA',
    status: 'PROCESSING',
    reference: 'WD-1',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  });
  const make = () => {
    const withdrawal = { create: jest.fn(), findUnique: jest.fn() };
    const courierWithdrawal = { create: jest.fn(), findUnique: jest.fn() };
    const ledgerEntry = { aggregate: jest.fn(), create: jest.fn() };
    const courierLedgerEntry = { aggregate: jest.fn(), create: jest.fn() };
    const tx = { withdrawal, courierWithdrawal, ledgerEntry, courierLedgerEntry, $executeRaw: jest.fn() };
    const prisma = { $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)) };
    return { tx, prisma, withdrawal, courierWithdrawal, ledgerEntry, courierLedgerEntry };
  };
  const owner = {
    franchiseOwnerId: 'own-1',
    amount: 500,
    bankAccountRef: 'BCA',
    reference: 'WD-2',
    status: 'PROCESSING' as const,
    description: 'd',
  };
  const courier = { ...owner, courierId: 'c-1' } as never;

  it('owner: a repeat of the same key returns the first withdrawal and debits nothing', async () => {
    const m = make();
    m.withdrawal.findUnique.mockResolvedValue(row({ franchiseOwnerId: 'own-1' }));
    const repo = new WithdrawalPrismaRepository(m.prisma as never);
    const out = await repo.withdrawWithDebit({ ...owner, idempotencyKey: 'k-1' });
    expect(out).toMatchObject({ ok: true, withdrawal: { reference: 'WD-1' } });
    expect(m.withdrawal.findUnique).toHaveBeenCalledWith({
      where: { franchiseOwnerId_idempotencyKey: { franchiseOwnerId: 'own-1', idempotencyKey: 'k-1' } },
    });
    expect(m.ledgerEntry.aggregate).not.toHaveBeenCalled();
    expect(m.ledgerEntry.create).not.toHaveBeenCalled();
  });

  it('owner: a new key is stored with the withdrawal; no key skips the lookup', async () => {
    const m = make();
    m.withdrawal.findUnique.mockResolvedValue(null);
    m.ledgerEntry.aggregate.mockResolvedValue({ _sum: { amount: 1000 } });
    m.withdrawal.create.mockResolvedValue(row());
    const repo = new WithdrawalPrismaRepository(m.prisma as never);
    await repo.withdrawWithDebit({ ...owner, idempotencyKey: 'k-2' });
    expect(m.withdrawal.create.mock.calls[0][0].data.idempotencyKey).toBe('k-2');
    m.withdrawal.findUnique.mockClear();
    await repo.withdrawWithDebit(owner);
    expect(m.withdrawal.findUnique).not.toHaveBeenCalled();
    expect(m.withdrawal.create.mock.calls[1][0].data.idempotencyKey).toBeNull();
  });

  it('courier: the same two behaviours', async () => {
    const m = make();
    m.courierWithdrawal.findUnique.mockResolvedValueOnce(row({ courierId: 'c-1' }));
    const repo = new CourierWithdrawalPrismaRepository(m.prisma as never);
    const replay = await repo.withdrawWithDebit({ ...(courier as object), idempotencyKey: 'k-1' } as never);
    expect(replay).toMatchObject({ ok: true });
    expect(m.courierLedgerEntry.create).not.toHaveBeenCalled();
    expect(m.courierWithdrawal.findUnique).toHaveBeenCalledWith({
      where: { courierId_idempotencyKey: { courierId: 'c-1', idempotencyKey: 'k-1' } },
    });

    m.courierWithdrawal.findUnique.mockResolvedValue(null);
    m.courierLedgerEntry.aggregate.mockResolvedValue({ _sum: { amount: 1000 } });
    m.courierWithdrawal.create.mockResolvedValue(row());
    await repo.withdrawWithDebit({ ...(courier as object), idempotencyKey: 'k-2' } as never);
    expect(m.courierWithdrawal.create.mock.calls[0][0].data.idempotencyKey).toBe('k-2');
    await repo.withdrawWithDebit(courier);
    expect(m.courierWithdrawal.create.mock.calls[1][0].data.idempotencyKey).toBeNull();
  });
});
