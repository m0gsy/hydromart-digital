import {
  InsufficientBalanceError,
  InvalidRevenueAmountError,
  InvalidRevenueOwnersError,
  InvalidWithdrawalAmountError,
  PayoutByPartnerBillError,
  WithdrawalBelowMinimumError,
  PayoutDestinationNotVerifiedError,
  WithdrawalNotFoundError,
  WithdrawalNotProcessingError,
} from '../src/domain/errors';
import { PayoutService } from '../src/application/services/payout.service';
import type {
  CreateLedgerEntryData,
  LedgerRepository,
} from '../src/application/ports/ledger.repository';
import type {
  CreateWithdrawalData,
  SettleWithdrawalOutcome,
  WithdrawalOutcome,
  WithdrawalRepository,
} from '../src/application/ports/withdrawal.repository';
import type { CommissionSchemeRepository } from '../src/application/ports/commission-scheme.repository';
import type { CommissionSchemeRecord } from '../src/domain/commission';
import type { LedgerEntryRecord, WithdrawalRecord, WithdrawalStatus } from '../src/domain/ledger';
import { PayoutConfigService } from '../src/config/payout-config.service';

/**
 * The service only reads `businessTimeZone` off the config, so the test double is one
 * getter. Pinned to WIB deliberately: the month and payout-date boundaries these tests
 * assert used to come from the HOST's calendar (H-16), and a test that inherits the
 * host's zone cannot catch that regression coming back.
 */
const payoutTestConfig = (timeZone = 'Asia/Jakarta'): PayoutConfigService =>
  ({ businessTimeZone: timeZone }) as PayoutConfigService;

// In-memory fakes — the balance guard is the money-critical path worth pinning.
class FakeLedger implements LedgerRepository {
  entries: LedgerEntryRecord[] = [];
  constructor(seed: number[] = []) {
    seed.forEach((amount, i) =>
      this.entries.push({
        id: `seed-${i}`,
        franchiseOwnerId: 'owner-1',
        depotId: null,
        type: 'SALE_SETTLEMENT',
        amount,
        description: 'seed',
        occurredAt: new Date(),
        createdAt: new Date(),
      }),
    );
  }
  async create(data: CreateLedgerEntryData): Promise<LedgerEntryRecord> {
    const row: LedgerEntryRecord = {
      ...data,
      id: `e-${this.entries.length}`,
      occurredAt: data.occurredAt ?? new Date(),
      createdAt: new Date(),
    };
    this.entries.push(row);
    this.refs.set(data.sourceRef ?? `no-ref-${this.entries.length}`, row);
    return row;
  }
  /**
   * All-or-nothing, like the real transaction (H-7). `failAfter` lets a test cut the
   * write in half the way a crash would; without the transaction the first entry would
   * survive on its own.
   */
  failAfter: number | null = null;
  async createAll(entries: CreateLedgerEntryData[]): Promise<void> {
    const before = [...this.entries];
    const refsBefore = new Map(this.refs);
    for (const [i, data] of entries.entries()) {
      if (this.failAfter !== null && i >= this.failAfter) {
        this.entries = before;
        this.refs = refsBefore;
        throw new Error('ledger write interrupted');
      }
      await this.create(data);
    }
  }
  refs = new Map<string, LedgerEntryRecord>();
  async commissionByDepot(depotIds: readonly string[], from: Date, to: Date) {
    return depotIds.map((depotId) => ({
      depotId,
      commissionIdr: 0 - this.entries
        .filter((e) => e.type === 'COMMISSION' && e.depotId === depotId && e.occurredAt >= from && e.occurredAt < to)
        .reduce((sum, e) => sum + e.amount, 0),
    }));
  }
  // HD-23's reads are exercised in partner-bill.service.spec.ts with their own stub.
  async depotsWithCommission(): Promise<string[]> {
    return [];
  }
  async commissionBasis() {
    return [];
  }
  async findBySourceRef(sourceRef: string): Promise<LedgerEntryRecord | null> {
    return this.refs.get(sourceRef) ?? null;
  }
  async findByOrder(orderId: string) {
    return [...this.refs.entries()]
      .filter(([ref]) => ref.startsWith(`order:${orderId}:`))
      .map(([ref, row]) => ({ ...row, sourceRef: ref }));
  }
  async balanceFor(owner?: string): Promise<number> {
    return this.entries
      .filter((e) => !owner || e.franchiseOwnerId === owner)
      .reduce((n, e) => n + e.amount, 0);
  }
  async ownersWithBalance() {
    const byOwner = new Map<string, number>();
    for (const e of this.entries) {
      byOwner.set(e.franchiseOwnerId, (byOwner.get(e.franchiseOwnerId) ?? 0) + e.amount);
    }
    return [...byOwner.entries()]
      .map(([franchiseOwnerId, availableBalance]) => ({ franchiseOwnerId, availableBalance }))
      .filter((o) => o.availableBalance > 0)
      .sort((a, b) => b.availableBalance - a.availableBalance);
  }
  async sumByType(): Promise<number> {
    return 0;
  }
  async listForOwner(): Promise<{
    items: LedgerEntryRecord[];
    total: number;
    nextCursor: string | null;
  }> {
    return { items: this.entries, total: this.entries.length, nextCursor: null };
  }
}

class FakeSchemes implements CommissionSchemeRepository {
  // Mutable: a reversal has to prove it reverses what was CHARGED, not what the scheme
  // says today, so a test needs to move the rate between the sale and the void.
  constructor(public current: { depotId: string; pct: number }[] = []) {}
  async listCurrent(): Promise<CommissionSchemeRecord[]> {
    return this.current.map((c, i) => ({
      id: `cs-${i}`,
      depotId: c.depotId,
      ownerName: null,
      pct: c.pct,
      effectiveDate: new Date('2026-01-01'),
      createdAt: new Date('2026-01-01'),
    }));
  }
  // Audit S-15: the depot's own row, asked for by id — the service no longer reads the
  // whole table on every completed order. Counted so the baseline row has a test.
  currentForDepotCalls = 0;
  async currentForDepot(depotId: string): Promise<CommissionSchemeRecord | null> {
    this.currentForDepotCalls += 1;
    return (await this.listCurrent()).find((r) => r.depotId === depotId) ?? null;
  }
  async createMany(): Promise<CommissionSchemeRecord[]> {
    return [];
  }
}

class FakeWithdrawals implements WithdrawalRepository {
  private seq = 100_000;
  /** Mirrors the Postgres sequence: strictly increasing, never repeated (H-13). */
  async nextReferenceSequence(): Promise<number> {
    this.seq += 1;
    return this.seq;
  }

  created: CreateWithdrawalData[] = [];
  /** Ledger debits written alongside a withdrawal — proves the pair is not split. */
  debits: { franchiseOwnerId: string; amount: number; description: string }[] = [];
  // The real implementation sums the ledger inside its own transaction, so the fake reads
  // the same ledger fake rather than tracking a second, drifting number.
  constructor(private readonly ledger?: FakeLedger) {}

  /** Written rows, by id — `settle` has to find one and refuse to settle it twice. */
  rows = new Map<string, WithdrawalRecord>();
  private nextId = 0;

  async create(data: CreateWithdrawalData): Promise<WithdrawalRecord> {
    this.created.push(data);
    this.nextId += 1;
    const row = {
      ...data,
      id: `w-${this.nextId}`,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.rows.set(row.id, row);
    return row;
  }
  /** Newest first — the release path reads [0] to find the owner's last known account. */
  async listForOwner(ownerId: string, limit: number): Promise<WithdrawalRecord[]> {
    return [...this.rows.values()]
      .filter((r) => r.franchiseOwnerId === ownerId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
  }
  async listProcessing(limit: number): Promise<WithdrawalRecord[]> {
    return [...this.rows.values()].filter((r) => r.status === 'PROCESSING').slice(0, limit);
  }

  // Same contract as the real transaction: the status guard and the compensating credit are
  // one step, so a second FAILED cannot credit again.
  async settle(input: {
    id: string;
    status: 'PAID' | 'FAILED';
    reversal: { sourceRef: string; description: string };
  }): Promise<SettleWithdrawalOutcome<WithdrawalRecord>> {
    const row = this.rows.get(input.id);
    if (!row) return { ok: false, reason: 'NOT_FOUND' };
    if (row.status !== 'PROCESSING') {
      return { ok: false, reason: 'NOT_PROCESSING', status: row.status };
    }
    const settled = { ...row, status: input.status as WithdrawalStatus, updatedAt: new Date() };
    this.rows.set(row.id, settled);
    if (input.status === 'FAILED') {
      await this.ledger?.create({
        franchiseOwnerId: row.franchiseOwnerId,
        depotId: null,
        type: 'ADJUSTMENT',
        amount: row.amount,
        description: input.reversal.description,
        sourceRef: input.reversal.sourceRef,
      });
    }
    return { ok: true, withdrawal: settled };
  }

  // Single-threaded stand-in for the advisory-locked withdraw (B-8). It cannot reproduce
  // the race, but it does hold the contract the real one guarantees: the balance check and
  // both writes are one step, and a short balance writes nothing at all.
  async withdrawWithDebit(input: {
    franchiseOwnerId: string;
    amount: number;
    bankAccountRef: string;
    reference: string;
    status: WithdrawalStatus;
    description: string;
  }): Promise<WithdrawalOutcome> {
    const balance = (await this.ledger?.balanceFor(input.franchiseOwnerId)) ?? 0;
    if (input.amount > balance) return { ok: false, balance };

    const withdrawal = await this.create({
      franchiseOwnerId: input.franchiseOwnerId,
      amount: input.amount,
      bankAccountRef: input.bankAccountRef,
      reference: input.reference,
      status: input.status,
    });
    // Written in the same step as the withdrawal, exactly as the real transaction does.
    await this.ledger?.create({
      franchiseOwnerId: input.franchiseOwnerId,
      depotId: null,
      type: 'WITHDRAWAL',
      amount: -input.amount,
      description: input.description,
    });
    this.debits.push({
      franchiseOwnerId: input.franchiseOwnerId,
      amount: -input.amount,
      description: input.description,
    });
    return { ok: true, withdrawal };
  }
}

/*
 * PYO-3: the destination is no longer a string the caller sends — it is read from the
 * VERIFIED account on file. These specs are about the ledger, so the account is present.
 */
const verifiedAccounts = () => ({ verifiedDestination: async () => 'BCA ···· 4821' }) as never;

// HD-23: the ledger is bookkeeping; the withdrawal mechanics below are exercised with the
// kill-switch open, and the refusals with it shut.
beforeEach(() => {
  PayoutService.ledgerPayoutOpen = true;
});
afterAll(() => {
  PayoutService.ledgerPayoutOpen = false;
});

describe('PayoutService franchise payouts are closed (HD-23)', () => {
  beforeEach(() => {
    PayoutService.ledgerPayoutOpen = false;
  });
  const build = () => {
    const ledger = new FakeLedger([900000]);
    const withdrawals = new FakeWithdrawals(ledger);
    const svc = new PayoutService(ledger, withdrawals, new FakeSchemes(), payoutTestConfig(), verifiedAccounts());
    return { ledger, withdrawals, svc };
  };

  it('refuses a withdrawal and a release with PAYOUT_BY_PARTNER_BILL and writes nothing', async () => {
    const { ledger, withdrawals, svc } = build();
    await expect(svc.requestWithdrawal('owner-1', 100000)).rejects.toMatchObject({
      code: 'PAYOUT_BY_PARTNER_BILL',
      status: 409,
    });
    await expect(svc.releaseForOwner('owner-1')).rejects.toBeInstanceOf(PayoutByPartnerBillError);
    expect(withdrawals.created).toHaveLength(0);
    expect(await ledger.balanceFor('owner-1')).toBe(900000);
  });

  it('offers nobody in the HQ release queue, though the balance is still bookkept', async () => {
    const { svc } = build();
    expect(await svc.pendingPayouts()).toEqual([]);
    expect((await svc.availableForOwner('owner-1')).availableBalance).toBe(900000);
  });
});

describe('PayoutService.requestWithdrawal', () => {
  // Owner decision 2026-10-14: nothing under the floor goes to the bank.
  it('refuses a withdrawal under the minimum and writes nothing', async () => {
    const ledger = new FakeLedger([100000]);
    const withdrawals = new FakeWithdrawals(ledger);
    const svc = new PayoutService(
      ledger,
      withdrawals,
      new FakeSchemes(),
      { businessTimeZone: 'Asia/Jakarta', minWithdrawalIdr: 50000 } as PayoutConfigService,
      verifiedAccounts(),
    );
    await expect(svc.requestWithdrawal('owner-1', 49999)).rejects.toBeInstanceOf(
      WithdrawalBelowMinimumError,
    );
    await expect(svc.requestWithdrawal('owner-1', 50000)).resolves.toBeDefined();
  });

  it('rejects a non-positive amount', async () => {
    const svc = new PayoutService(
      new FakeLedger([100000]),
      new FakeWithdrawals(),
      new FakeSchemes(),
      payoutTestConfig(),
      verifiedAccounts(),
    );
    await expect(svc.requestWithdrawal('owner-1', 0)).rejects.toBeInstanceOf(
      InvalidWithdrawalAmountError,
    );
  });

  it('rejects when the amount exceeds available balance', async () => {
    const ledger = new FakeLedger([100000]);
    const withdrawals = new FakeWithdrawals(ledger);
    const svc = new PayoutService(
      ledger,
      withdrawals,
      new FakeSchemes(),
      payoutTestConfig(),
      verifiedAccounts(),
    );

    await expect(svc.requestWithdrawal('owner-1', 150000)).rejects.toBeInstanceOf(
      InsufficientBalanceError,
    );
    // B-8: a refused withdrawal must leave NOTHING behind. The old code wrote the
    // withdrawal row and its debit as two independent statements, so a partial write was
    // reachable; the check and both writes are now one step.
    expect(withdrawals.created).toHaveLength(0);
    expect(withdrawals.debits).toHaveLength(0);
    expect(await ledger.balanceFor('owner-1')).toBe(100000);
  });

  it('posts a matching debit that drops the balance to zero on a full cash-out', async () => {
    const ledger = new FakeLedger([500000]);
    const withdrawals = new FakeWithdrawals(ledger);
    const svc = new PayoutService(
      ledger,
      withdrawals,
      new FakeSchemes(),
      payoutTestConfig(),
      verifiedAccounts(),
    );

    const w = await svc.requestWithdrawal('owner-1', 500000);

    expect(w.reference).toMatch(/^WD-\d{8}-\d{4,}$/);
    expect(withdrawals.created).toHaveLength(1);
    expect(await ledger.balanceFor()).toBe(0);
  });

  it('cannot be drained twice: the second cash-out sees the first one’s debit', async () => {
    const ledger = new FakeLedger([500000]);
    const withdrawals = new FakeWithdrawals(ledger);
    const svc = new PayoutService(
      ledger,
      withdrawals,
      new FakeSchemes(),
      payoutTestConfig(),
      verifiedAccounts(),
    );

    await svc.requestWithdrawal('owner-1', 500000);
    // Sequentially this always held. What B-8 changes is that the check now runs inside
    // the same serialized step as the write, so two SIMULTANEOUS requests cannot both
    // read the pre-debit balance and both pass. Only real Postgres can prove that part.
    await expect(svc.requestWithdrawal('owner-1', 500000)).rejects.toBeInstanceOf(
      InsufficientBalanceError,
    );
    expect(withdrawals.created).toHaveLength(1);
  });
});

/*
 * The way out of PROCESSING.
 *
 * `WithdrawalStatus` has had PAID and FAILED since the first migration and the schema
 * comment spells FAILED out — "a compensating credit re-posts to the ledger" — but nothing
 * in this service ever wrote either value. Every payout ever requested was still PROCESSING
 * with its debit already gone, on both the franchise and the courier side.
 *
 * Delete `settleWithdrawal` and every case below fails to compile; neuter its FAILED arm and
 * the balance assertions fail. That is the point: the money has to come back.
 */
describe('PayoutService.settleWithdrawal', () => {
  const setup = async () => {
    const ledger = new FakeLedger([500000]);
    const withdrawals = new FakeWithdrawals(ledger);
    const svc = new PayoutService(
      ledger,
      withdrawals,
      new FakeSchemes(),
      payoutTestConfig(),
      verifiedAccounts(),
    );
    const w = await svc.requestWithdrawal('owner-1', 200000);
    return { ledger, withdrawals, svc, w };
  };

  it('marks a cleared transfer PAID and leaves the balance where the debit put it', async () => {
    const { ledger, svc, w } = await setup();
    expect(await ledger.balanceFor('owner-1')).toBe(300000);

    const paid = await svc.settleWithdrawal(w.id, 'PAID', 'finance-1');
    expect(paid.status).toBe('PAID');
    // PAID is not a second money movement — the debit at request time WAS the money leaving.
    expect(await ledger.balanceFor('owner-1')).toBe(300000);
  });

  it('gives the money back when the bank rejects the transfer', async () => {
    const { ledger, svc, w } = await setup();
    const failed = await svc.settleWithdrawal(w.id, 'FAILED', 'finance-1', 'Rekening tutup');
    expect(failed.status).toBe('FAILED');
    expect(await ledger.balanceFor('owner-1')).toBe(500000);
    const credit = ledger.entries.at(-1);
    expect(credit).toMatchObject({ type: 'ADJUSTMENT', amount: 200000 });
    // The reason lands on the row that gives the money back; there is no reason column.
    expect(credit?.description).toContain('Rekening tutup');
    // Keyed on the withdrawal, so a retried settle credits once — the same idempotency
    // rule every other write in this ledger already follows.
    expect(await ledger.findBySourceRef(`withdrawal-reversal:${w.id}`)).toMatchObject({
      amount: 200000,
    });
  });

  it('refuses to settle the same withdrawal twice', async () => {
    const { ledger, svc, w } = await setup();
    await svc.settleWithdrawal(w.id, 'FAILED', 'finance-1');
    await expect(svc.settleWithdrawal(w.id, 'FAILED', 'finance-1')).rejects.toBeInstanceOf(
      WithdrawalNotProcessingError,
    );
    // And crucially the second attempt credited nothing.
    expect(await ledger.balanceFor('owner-1')).toBe(500000);
  });

  it('404s on a withdrawal that does not exist', async () => {
    const { svc } = await setup();
    await expect(svc.settleWithdrawal('w-nope', 'PAID', 'finance-1')).rejects.toBeInstanceOf(
      WithdrawalNotFoundError,
    );
  });

  it('lists what is still waiting on the bank, and drops each one as it is answered', async () => {
    const { svc, w } = await setup();
    expect(await svc.listProcessingWithdrawals()).toHaveLength(1);
    await svc.settleWithdrawal(w.id, 'PAID', 'finance-1');
    expect(await svc.listProcessingWithdrawals()).toHaveLength(0);
  });
});

describe('PayoutService.summary', () => {
  it('reports available balance, recent entries and the next payout date', async () => {
    const ledger = new FakeLedger([300000, -50000]);
    const svc = new PayoutService(
      ledger,
      new FakeWithdrawals(),
      new FakeSchemes(),
      payoutTestConfig(),
      verifiedAccounts(),
    );

    const s = await svc.summary('owner-1');
    expect(s.availableBalance).toBe(250000);
    // COMMISSION magnitude is reported unsigned.
    expect(s.monthCommission).toBeGreaterThanOrEqual(0);
    expect(s.recentEntries).toHaveLength(2);
    expect(s.nextPayoutDate).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  // Payouts land on the 15th. Which 15th depends on today, and "today" is whatever the calendar
  // says when the suite happens to run — so the branch was only ever exercised in one direction.
  it('points at this month’s 15th before it, and next month’s once it has passed', async () => {
    jest.useFakeTimers();
    try {
      const svc = new PayoutService(
        new FakeLedger([100000]),
        new FakeWithdrawals(),
        new FakeSchemes(),
        payoutTestConfig(),
        verifiedAccounts(),
      );

      // H-16 anchors the payout date to Asia/Jakarta, so the 15th is a fixed INSTANT:
      // 00:00 WIB = 17:00Z the day before. Building it from `new Date(2026, 7, 15)` used
      // the RUNNER's local midnight — the same instant only on a WIB machine, which is
      // why it passed here and failed in CI.
      const wibMidnight = (iso: string) => `${iso}T17:00:00.000Z`;

      jest.setSystemTime(new Date('2026-08-03T00:00:00Z'));
      expect((await svc.summary('owner-1')).nextPayoutDate).toBe(wibMidnight('2026-08-14'));

      jest.setSystemTime(new Date('2026-08-20T00:00:00Z'));
      expect((await svc.summary('owner-1')).nextPayoutDate).toBe(wibMidnight('2026-09-14'));
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('PayoutService.ledgerPage', () => {
  it('wraps entries in a page envelope', async () => {
    const ledger = new FakeLedger([100000, 200000]);
    const svc = new PayoutService(
      ledger,
      new FakeWithdrawals(),
      new FakeSchemes(),
      payoutTestConfig(),
      verifiedAccounts(),
    );

    const page = await svc.ledgerPage('owner-1', 1, 10);
    expect(page).toMatchObject({ page: 1, limit: 10, total: 2, totalPages: 1 });
    expect(page.items).toHaveLength(2);
  });
});

describe('PayoutService HQ release queue', () => {
  it('lists every owner with a positive balance, highest first', async () => {
    const ledger = new FakeLedger();
    await ledger.create({
      franchiseOwnerId: 'owner-a',
      depotId: null,
      type: 'SALE_SETTLEMENT',
      amount: 300000,
      description: '',
    });
    await ledger.create({
      franchiseOwnerId: 'owner-b',
      depotId: null,
      type: 'SALE_SETTLEMENT',
      amount: 900000,
      description: '',
    });
    await ledger.create({
      franchiseOwnerId: 'owner-c',
      depotId: null,
      type: 'WITHDRAWAL',
      amount: -100000,
      description: '',
    });
    const svc = new PayoutService(
      ledger,
      new FakeWithdrawals(),
      new FakeSchemes(),
      payoutTestConfig(),
      verifiedAccounts(),
    );

    const pending = await svc.pendingPayouts();
    expect(pending.map((p) => p.franchiseOwnerId)).toEqual(['owner-b', 'owner-a']);
    expect(pending[0].availableBalance).toBe(900000);
    expect(pending[0].nextPayoutDate).toMatch(/^\d{4}-/);
  });

  it('reports one owner balance for the depot-detail payout card', async () => {
    const ledger = new FakeLedger();
    await ledger.create({
      franchiseOwnerId: 'owner-a',
      depotId: null,
      type: 'SALE_SETTLEMENT',
      amount: 300000,
      description: '',
    });
    await ledger.create({
      franchiseOwnerId: 'owner-a',
      depotId: null,
      type: 'WITHDRAWAL',
      amount: -100000,
      description: '',
    });
    const svc = new PayoutService(
      ledger,
      new FakeWithdrawals(),
      new FakeSchemes(),
      payoutTestConfig(),
      verifiedAccounts(),
    );

    const bal = await svc.availableForOwner('owner-a');
    expect(bal.franchiseOwnerId).toBe('owner-a');
    expect(bal.availableBalance).toBe(200000);
    expect(bal.nextPayoutDate).toMatch(/^\d{4}-/);
    // Unknown owner → zero, never throws.
    expect((await svc.availableForOwner('nobody')).availableBalance).toBe(0);
  });

  it('releasing an owner cashes out their full balance via the withdrawal path', async () => {
    const ledger = new FakeLedger();
    await ledger.create({
      franchiseOwnerId: 'owner-a',
      depotId: null,
      type: 'SALE_SETTLEMENT',
      amount: 500000,
      description: '',
    });
    const withdrawals = new FakeWithdrawals(ledger);
    const svc = new PayoutService(
      ledger,
      withdrawals,
      new FakeSchemes(),
      payoutTestConfig(),
      verifiedAccounts(),
    );

    /*
     * CA-2-63: this used to assert `bankAccountRef === 'Rilis HQ'` — the name of the
     * BUTTON, written into the column the schema describes as the masked bank account.
     * The one field that answers "where did my money go" read identically on every HQ
     * release ever made, so an owner asking, or an accountant matching a transfer to a
     * statement, had nothing to match on. HQ names the account now.
     */
    const w = await svc.releaseForOwner('owner-a');
    expect(w.amount).toBe(500000);
    expect(w.bankAccountRef).toBe('BCA ···· 4821');
    expect(withdrawals.created).toHaveLength(1);
    expect(await ledger.balanceFor('owner-a')).toBe(0);
    // Cleared owner no longer appears in the queue.
    expect(await svc.pendingPayouts()).toHaveLength(0);
  });

  // PYO-3: the destination no longer comes from the previous withdrawal — it is the
  // account head office verified, whatever the last cash-out happened to say.
  it('pays to the verified account on file, not to the last one used', async () => {
    const ledger = new FakeLedger();
    const withdrawals = new FakeWithdrawals(ledger);
    const svc = new PayoutService(
      ledger,
      withdrawals,
      new FakeSchemes(),
      payoutTestConfig(),
      verifiedAccounts(),
    );
    await ledger.create({
      franchiseOwnerId: 'owner-a',
      depotId: null,
      type: 'SALE_SETTLEMENT',
      amount: 300000,
      description: '',
    });
    await svc.requestWithdrawal('owner-a', 100000);

    const released = await svc.releaseForOwner('owner-a');

    expect(released.bankAccountRef).toBe('BCA ···· 4821');
  });

  /*
   * The debit leaves the balance the moment a withdrawal is requested (B-8), so a record
   * whose destination is a placeholder is money gone with no answer to "where". Refusing
   * is the only honest option when nobody has named an account.
   */
  it('refuses to release when no verified account is on file', async () => {
    const ledger = new FakeLedger();
    const withdrawals = new FakeWithdrawals(ledger);
    const svc = new PayoutService(ledger, withdrawals, new FakeSchemes(), payoutTestConfig(), {
      verifiedDestination: async () => {
        throw new PayoutDestinationNotVerifiedError();
      },
    } as never);
    await ledger.create({
      franchiseOwnerId: 'owner-new',
      depotId: null,
      type: 'SALE_SETTLEMENT',
      amount: 200000,
      description: '',
    });

    await expect(svc.releaseForOwner('owner-new')).rejects.toBeInstanceOf(
      PayoutDestinationNotVerifiedError,
    );
    // And the balance is untouched: nothing left, because nothing could be sent.
    expect(await ledger.balanceFor('owner-new')).toBe(200000);
  });
});

describe('PayoutService multi-owner revenue', () => {
  const ORDER = '22222222-2222-4222-8222-222222222222';
  const A = 'owner-a';
  const B = 'owner-b';
  const C = 'owner-c';
  const split = (...pcts: number[]) =>
    [A, B, C].slice(0, pcts.length).map((ownerId, i) => ({
      ownerId,
      sharePct: pcts[i],
      isPrimary: i === 0,
    }));
  const build = (pct = 5) => {
    const ledger = new FakeLedger();
    const svc = new PayoutService(
      ledger,
      new FakeWithdrawals(),
      new FakeSchemes([{ depotId: 'depot-1', pct }]),
      payoutTestConfig(),
      verifiedAccounts(),
    );
    return { ledger, svc };
  };
  const push = (svc: PayoutService, over: Record<string, unknown> = {}) =>
    svc.recordOrderRevenue({
      orderId: ORDER,
      depotId: 'depot-1',
      amountIdr: 240_000,
      orderNumber: 'HM-1',
      ...over,
    } as never);
  const sum = (ledger: FakeLedger, type: string) =>
    ledger.entries.filter((e) => e.type === type).reduce((n, e) => n + e.amount, 0);

  it('credits each owner their share and takes HQ commission once, split the same way', async () => {
    const { ledger, svc } = build(5);
    const out = await push(svc, { owners: split(60, 40) });

    expect(out).toEqual({
      recorded: true,
      revenue: 240_000,
      commission: 12_000,
      commissionPct: 5,
      schemeSet: true,
    });
    expect(await ledger.balanceFor(A)).toBe(144_000 - 7_200);
    expect(await ledger.balanceFor(B)).toBe(96_000 - 4_800);
    expect(sum(ledger, 'SALE_SETTLEMENT')).toBe(240_000);
    expect(sum(ledger, 'COMMISSION')).toBe(-12_000);
    expect([...ledger.refs.keys()].sort()).toEqual(
      [
        `order:${ORDER}:COMMISSION:${A}`,
        `order:${ORDER}:COMMISSION:${B}`,
        `order:${ORDER}:SALE:${A}`,
        `order:${ORDER}:SALE:${B}`,
      ].sort(),
    );
  });

  // Rounding each share alone drifts from the order total by a few rupiah a sale.
  it('splits a total that does not divide evenly without losing or inventing a rupiah', async () => {
    for (const [total, pct] of [
      [100_001, 7],
      [99_999, 13],
      [1, 5],
      [37, 10],
    ]) {
      const { ledger, svc } = build(pct);
      await push(svc, { amountIdr: total, owners: split(33.34, 33.33, 33.33) });
      expect(sum(ledger, 'SALE_SETTLEMENT')).toBe(total);
      expect(0 - sum(ledger, 'COMMISSION')).toBe(Math.round((total * pct) / 100));
    }
  });

  it('gives the leftover rupiah to the primary on a tie, and never writes a zero row', async () => {
    const { ledger, svc } = build(0);
    await push(svc, { amountIdr: 1, owners: split(50, 50) });
    expect(ledger.entries.map((e) => [e.franchiseOwnerId, e.amount])).toEqual([[A, 1]]);
  });

  it('is idempotent: a retried push writes nothing, whichever shape wrote the first', async () => {
    const { ledger, svc } = build();
    await push(svc, { owners: split(60, 40) });
    const rows = ledger.entries.length;
    expect((await push(svc, { owners: split(60, 40) })).recorded).toBe(false);
    // Even a retry that now arrives as the old single-owner shape must not double-credit.
    expect((await push(svc, { franchiseOwnerId: A })).recorded).toBe(false);
    expect(ledger.entries).toHaveLength(rows);
  });

  it('keeps the original keys for a sole owner, so old and new rows look the same', async () => {
    const { ledger, svc } = build();
    await push(svc, { owners: split(100) });
    expect([...ledger.refs.keys()].sort()).toEqual(
      [`order:${ORDER}:COMMISSION`, `order:${ORDER}:SALE`].sort(),
    );
  });

  it('reverses every owner exactly as they were paid, not as the depot is owned today', async () => {
    const { ledger, svc } = build();
    await push(svc, { owners: split(60, 40) });
    expect(await svc.reverseOrderRevenue(ORDER, 'Salah input')).toEqual({ reversed: true });
    expect(await ledger.balanceFor(A)).toBe(0);
    expect(await ledger.balanceFor(B)).toBe(0);
    expect(ledger.entries).toHaveLength(8);
    // And only once.
    expect(await svc.reverseOrderRevenue(ORDER, 'Salah input')).toEqual({ reversed: false });
    expect(ledger.entries).toHaveLength(8);
  });

  it('answers "already recorded" when a concurrent push wins the unique sourceRef', async () => {
    const { ledger, svc } = build();
    jest
      .spyOn(ledger, 'createAll')
      .mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
    const out = await push(svc, { owners: split(100) });
    expect(out.recorded).toBe(false);
  });

  it('rethrows any other ledger failure on a push', async () => {
    const { ledger, svc } = build();
    jest.spyOn(ledger, 'createAll').mockRejectedValueOnce(new Error('db down'));
    await expect(push(svc, { owners: split(100) })).rejects.toThrow('db down');
  });

  it('answers "not reversed" when a concurrent void wins the unique sourceRef, and rethrows otherwise', async () => {
    const { ledger, svc } = build();
    await push(svc, { owners: split(100) });
    jest
      .spyOn(ledger, 'createAll')
      .mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
    expect(await svc.reverseOrderRevenue(ORDER, 'x')).toEqual({ reversed: false });
    jest.spyOn(ledger, 'createAll').mockRejectedValueOnce(new Error('db down'));
    await expect(svc.reverseOrderRevenue(ORDER, 'x')).rejects.toThrow('db down');
  });

  it('refuses owners that do not add up, repeat, or lack exactly one primary', async () => {
    const { svc } = build();
    const bad = [
      split(60, 30),
      [
        { ownerId: A, sharePct: 50, isPrimary: true },
        { ownerId: A, sharePct: 50, isPrimary: false },
      ],
      [
        { ownerId: A, sharePct: 50, isPrimary: false },
        { ownerId: B, sharePct: 50, isPrimary: false },
      ],
      [
        { ownerId: A, sharePct: 50, isPrimary: true },
        { ownerId: B, sharePct: 50, isPrimary: true },
      ],
      [],
    ];
    for (const owners of bad) {
      await expect(push(svc, { owners })).rejects.toBeInstanceOf(InvalidRevenueOwnersError);
    }
    await expect(push(svc, {})).rejects.toBeInstanceOf(InvalidRevenueOwnersError);
  });
});

describe('PayoutService.recordOrderRevenue', () => {
  const order = {
    orderId: '11111111-1111-4111-8111-111111111111',
    franchiseOwnerId: 'owner-a',
    depotId: 'depot-1',
    amountIdr: 240000,
    orderNumber: 'HM-20260728-000123',
  };

  /**
   * The credit and the commission base are two different numbers.
   *
   * The commission used to come off `amountIdr` — the order total, i.e. goods + ongkir −
   * discount. So HQ took a cut of the delivery fee, which is money the depot pays a courier
   * rather than margin, and forfeited its cut of every voucher HQ itself had funded. The owner
   * is still credited the full total: that is the money that actually arrived.
   */
  it('charges commission on the goods subtotal, not on the order total', async () => {
    const ledger = new FakeLedger();
    const schemes = new FakeSchemes([{ depotId: 'depot-1', pct: 10 }]);
    const svc = new PayoutService(
      ledger,
      new FakeWithdrawals(),
      schemes,
      payoutTestConfig(),
      verifiedAccounts(),
    );

    // Goods 100.000, ongkir 10.000, a 20.000 voucher → total 90.000.
    const out = await svc.recordOrderRevenue({
      ...order,
      amountIdr: 90_000,
      commissionBaseIdr: 100_000,
    });

    expect(out.commission).toBe(10_000); // 10% of the goods, not 9.000 of the total
    expect(out.revenue).toBe(90_000); // credited what was actually taken
  });

  it('falls back to the order total when no commission base is sent', async () => {
    // An order-service that predates the field must behave exactly as it did.
    const ledger = new FakeLedger();
    const schemes = new FakeSchemes([{ depotId: 'depot-1', pct: 10 }]);
    const svc = new PayoutService(
      ledger,
      new FakeWithdrawals(),
      schemes,
      payoutTestConfig(),
      verifiedAccounts(),
    );

    const out = await svc.recordOrderRevenue({ ...order, amountIdr: 90_000 });

    expect(out.commission).toBe(9_000);
  });

  it('credits the sale and debits commission at the depot scheme rate', async () => {
    const ledger = new FakeLedger();
    const schemes = new FakeSchemes([{ depotId: 'depot-1', pct: 5 }]);
    const svc = new PayoutService(
      ledger,
      new FakeWithdrawals(),
      schemes,
      payoutTestConfig(),
      verifiedAccounts(),
    );

    const out = await svc.recordOrderRevenue(order);

    // Audit S-15 + the Q-17 baseline: one read, for this depot. It used to read every
    // depot's current scheme and pick one out in JavaScript, on every completed order.
    expect(schemes.currentForDepotCalls).toBe(1);

    expect(out).toMatchObject({
      recorded: true,
      revenue: 240000,
      commission: 12000,
      commissionPct: 5,
    });
    expect(ledger.entries.map((e) => [e.type, e.amount])).toEqual([
      ['SALE_SETTLEMENT', 240000],
      ['COMMISSION', -12000],
    ]);
    // Net of both entries is what the owner can actually withdraw.
    expect(await ledger.balanceFor('owner-a')).toBe(228000);
  });

  // H-7. The two entries were separate un-transacted writes. A crash between them left
  // the owner credited for a sale HQ never took its cut of — invisible until somebody
  // reconciled a month of ledger by hand.
  it('writes neither entry when the ledger write is cut in half', async () => {
    const ledger = new FakeLedger();
    const svc = new PayoutService(
      ledger,
      new FakeWithdrawals(),
      new FakeSchemes([{ depotId: 'depot-1', pct: 5 }]),
      payoutTestConfig(),
      verifiedAccounts(),
    );
    ledger.failAfter = 1; // the sale lands, then the process dies before the commission

    await expect(svc.recordOrderRevenue(order)).rejects.toThrow('ledger write interrupted');

    expect(ledger.entries).toHaveLength(0);
    expect(await ledger.balanceFor('owner-a')).toBe(0);
  });

  it('backs out the sale and its commission together, or not at all', async () => {
    const ledger = new FakeLedger();
    const svc = new PayoutService(
      ledger,
      new FakeWithdrawals(),
      new FakeSchemes([{ depotId: 'depot-1', pct: 5 }]),
      payoutTestConfig(),
      verifiedAccounts(),
    );
    await svc.recordOrderRevenue(order);
    ledger.failAfter = 1;

    await expect(svc.reverseOrderRevenue(order.orderId, 'salah input')).rejects.toThrow();

    // Still exactly the original pair: no half-reversal that shorts the owner.
    expect(ledger.entries.map((e) => e.type)).toEqual(['SALE_SETTLEMENT', 'COMMISSION']);
  });

  it('posts the sale alone when the depot has no commission scheme', async () => {
    const ledger = new FakeLedger();
    const svc = new PayoutService(
      ledger,
      new FakeWithdrawals(),
      new FakeSchemes(),
      payoutTestConfig(),
      verifiedAccounts(),
    );

    const out = await svc.recordOrderRevenue(order);

    expect(out).toMatchObject({ recorded: true, commission: 0, commissionPct: 0, schemeSet: false });
    expect(ledger.entries).toHaveLength(1);
  });

  // 0% on purpose and "nobody entered a rate" book the same ledger; only schemeSet tells them apart.
  it('says the scheme is set when HQ entered 0% on purpose', async () => {
    const svc = new PayoutService(
      new FakeLedger(),
      new FakeWithdrawals(),
      new FakeSchemes([{ depotId: order.depotId, pct: 0 }]),
      payoutTestConfig(),
      verifiedAccounts(),
    );

    const out = await svc.recordOrderRevenue(order);
    expect(out).toMatchObject({ recorded: true, commission: 0, commissionPct: 0, schemeSet: true });
    // A retried push answers the same.
    expect(await svc.recordOrderRevenue(order)).toMatchObject({ recorded: false, schemeSet: true });
  });

  it('ignores a scheme belonging to another depot, and an order with no depot at all', async () => {
    const ledger = new FakeLedger();
    const svc = new PayoutService(
      ledger,
      new FakeWithdrawals(),
      new FakeSchemes([{ depotId: 'other', pct: 9 }]),
      payoutTestConfig(),
      verifiedAccounts(),
    );

    expect((await svc.recordOrderRevenue(order)).commissionPct).toBe(0);
    const unrouted = await svc.recordOrderRevenue({
      ...order,
      orderId: '22222222-2222-4222-8222-222222222222',
      depotId: null,
    });
    expect(unrouted.commissionPct).toBe(0);
  });

  it('is idempotent — a retried push never credits the owner twice', async () => {
    const ledger = new FakeLedger();
    const svc = new PayoutService(
      ledger,
      new FakeWithdrawals(),
      new FakeSchemes([{ depotId: 'depot-1', pct: 5 }]),
      payoutTestConfig(),
      verifiedAccounts(),
    );

    await svc.recordOrderRevenue(order);
    const replay = await svc.recordOrderRevenue(order);

    expect(replay.recorded).toBe(false);
    expect(ledger.entries).toHaveLength(2);
    expect(await ledger.balanceFor('owner-a')).toBe(228000);
  });

  it('rejects a non-positive amount', async () => {
    const svc = new PayoutService(
      new FakeLedger(),
      new FakeWithdrawals(),
      new FakeSchemes(),
      payoutTestConfig(),
      verifiedAccounts(),
    );
    await expect(svc.recordOrderRevenue({ ...order, amountIdr: 0 })).rejects.toBeInstanceOf(
      InvalidRevenueAmountError,
    );
  });

  it('falls back to the order id when no order number is given, and stamps the completion time', async () => {
    const ledger = new FakeLedger();
    const svc = new PayoutService(
      ledger,
      new FakeWithdrawals(),
      new FakeSchemes(),
      payoutTestConfig(),
      verifiedAccounts(),
    );
    const completedAt = new Date('2026-07-28T03:04:05.000Z');

    await svc.recordOrderRevenue({ ...order, orderNumber: null, occurredAt: completedAt });

    expect(ledger.entries[0].description).toContain(order.orderId);
    expect(ledger.entries[0].occurredAt).toEqual(completedAt);
  });

  describe('reverseOrderRevenue', () => {
    const build = (pct = 5) =>
      new PayoutService(
        new FakeLedger(),
        new FakeWithdrawals(),
        new FakeSchemes([{ depotId: 'depot-1', pct }]),
        payoutTestConfig(),
        verifiedAccounts(),
      );

    it('backs out both rows and leaves the owner exactly where they started', async () => {
      const ledger = new FakeLedger();
      const svc = new PayoutService(
        ledger,
        new FakeWithdrawals(),
        new FakeSchemes([{ depotId: 'depot-1', pct: 5 }]),
        payoutTestConfig(),
        verifiedAccounts(),
      );
      await svc.recordOrderRevenue(order);
      expect(await ledger.balanceFor('owner-a')).toBe(228000);

      expect(await svc.reverseOrderRevenue(order.orderId, 'Salah ukuran')).toEqual({
        reversed: true,
      });

      // Compensating rows, not deletions: the sale still shows in the ledger, undone.
      expect(ledger.entries.map((e) => [e.type, e.amount])).toEqual([
        ['SALE_SETTLEMENT', 240000],
        ['COMMISSION', -12000],
        ['SALE_SETTLEMENT', -240000],
        ['COMMISSION', 12000],
      ]);
      expect(await ledger.balanceFor('owner-a')).toBe(0);
    });

    // The reversal reads the ORIGINAL rows, so a scheme that changed after the sale cannot
    // hand back a different commission than the one actually taken.
    it('reverses what was charged, not what the current scheme would charge', async () => {
      const ledger = new FakeLedger();
      const schemes = new FakeSchemes([{ depotId: 'depot-1', pct: 5 }]);
      const svc = new PayoutService(
        ledger,
        new FakeWithdrawals(),
        schemes,
        payoutTestConfig(),
        verifiedAccounts(),
      );
      await svc.recordOrderRevenue(order);

      schemes.current = [{ depotId: 'depot-1', pct: 20 }];
      await svc.reverseOrderRevenue(order.orderId, 'Batal');

      expect(ledger.entries.at(-1)).toMatchObject({ type: 'COMMISSION', amount: 12000 });
      expect(await ledger.balanceFor('owner-a')).toBe(0);
    });

    it('is a no-op for an order that never posted, and for one already reversed', async () => {
      const svc = build();
      expect(await svc.reverseOrderRevenue('nothing-here', 'Batal')).toEqual({ reversed: false });

      const ledger = new FakeLedger();
      const live = new PayoutService(
        ledger,
        new FakeWithdrawals(),
        new FakeSchemes([{ depotId: 'depot-1', pct: 5 }]),
        payoutTestConfig(),
        verifiedAccounts(),
      );
      await live.recordOrderRevenue(order);
      await live.reverseOrderRevenue(order.orderId, 'Batal');
      expect(await live.reverseOrderRevenue(order.orderId, 'Batal')).toEqual({ reversed: false });
      expect(ledger.entries).toHaveLength(4);
    });

    it('writes no commission reversal when none was charged', async () => {
      const ledger = new FakeLedger();
      const svc = new PayoutService(
        ledger,
        new FakeWithdrawals(),
        new FakeSchemes(),
        payoutTestConfig(),
        verifiedAccounts(),
      );
      await svc.recordOrderRevenue({ ...order, depotId: null });

      await svc.reverseOrderRevenue(order.orderId, 'Batal');

      expect(ledger.entries.map((e) => e.type)).toEqual(['SALE_SETTLEMENT', 'SALE_SETTLEMENT']);
      expect(await ledger.balanceFor('owner-a')).toBe(0);
    });
  });
});

// Carried over from PR5 (H-13, H-16). Both build on the shared-ledger fake B-8 introduced:
// the balance guard reads the same ledger the withdrawal debits, so these exercise the
// merged behaviour rather than the pre-B-8 shape they were written against.
describe('PayoutService withdrawal references', () => {
  // H-13: four random digits against a UNIQUE column collide ~27% of days at this
  // volume, and the collision surfaces as a 500 on a real cash-out. A counter cannot.
  it('never issues the same reference twice across cash-outs', async () => {
    const ledger = new FakeLedger([10_000_000]);
    const withdrawals = new FakeWithdrawals(ledger);
    const svc = new PayoutService(
      ledger,
      withdrawals,
      new FakeSchemes(),
      payoutTestConfig(),
      verifiedAccounts(),
    );
    const refs = await Promise.all(
      Array.from({ length: 50 }, () => svc.requestWithdrawal('owner-1', 1000)),
    ).then((ws) => ws.map((w) => w.reference));
    expect(new Set(refs).size).toBe(refs.length);
  });

  // H-16: the date came from the HOST calendar, so a cash-out at 02:00 WIB carried the
  // previous day on a UTC container — and the reference is what finance reconciles by.
  it('stamps the WIB calendar date on the reference', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-08-03T19:00:00Z')); // 02:00 WIB, 4 Aug
    try {
      const ledger = new FakeLedger([500000]);
      const svc = new PayoutService(
        ledger,
        new FakeWithdrawals(ledger),
        new FakeSchemes(),
        payoutTestConfig(),
        verifiedAccounts(),
      );
      const w = await svc.requestWithdrawal('owner-1', 1000);
      expect(w.reference.slice(0, 11)).toBe('WD-20260804');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('PayoutService.commissionByDepot (HD-6 H5)', () => {
  it("is HQ's net commission per depot in the window, a void netting the sale out", async () => {
    const ledger = new FakeLedger();
    const svc = new PayoutService(ledger, new FakeWithdrawals(), new FakeSchemes(), payoutTestConfig(), verifiedAccounts());
    const at = new Date('2026-11-10T03:00:00Z');
    await ledger.create({ franchiseOwnerId: 'o', depotId: 'd1', type: 'COMMISSION', amount: -1000, description: 'c', occurredAt: at });
    await ledger.create({ franchiseOwnerId: 'o', depotId: 'd1', type: 'COMMISSION', amount: 400, description: 'void', occurredAt: at });
    expect(await svc.commissionByDepot(['d1', 'd2'], new Date('2026-11-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'))).toEqual([
      { depotId: 'd1', commissionIdr: 600 },
      { depotId: 'd2', commissionIdr: 0 },
    ]);
  });
});
