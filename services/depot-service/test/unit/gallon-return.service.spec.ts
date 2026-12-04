import { Logger } from '@nestjs/common';

import { GallonIssueService } from '../../src/application/services/gallon-issue.service';
import { GallonReturnService } from '../../src/application/services/gallon-return.service';
import { GallonCondition } from '../../src/domain/gallon-return';
import { InventoryItemType, OwnershipType } from '../../src/domain/inventory';
import { DepotNotFoundError, GallonOverReturnError } from '../../src/domain/errors';
import {
  CreateGallonReturnData,
  CreateGallonReturnFromOrderData,
  GallonReturnRecord,
  GallonReturnRepository,
  GallonReturnSummary,
} from '../../src/application/ports/gallon-return.repository';
import { DepotConfigService } from '../../src/config/depot-config.service';
import {
  ApprovalService,
  CreateApprovalInput,
} from '../../src/application/services/approval.service';
import { ApprovalType } from '../../src/domain/approval';
import { InventoryService } from '../../src/application/services/inventory.service';
import {
  FakeLowStockAlert,
  FakeProductCatalog,
  FakeUntrackedSaleAlert,
  InMemoryDepotRepository,
  InMemoryGallonIssueRepository,
  InMemoryInventoryRepository,
} from '../support/fakes';

const GALLON_DEPOSIT_IDR = 20000;
const configStub = { gallonDepositIdr: () => GALLON_DEPOSIT_IDR } as DepotConfigService;

class InMemoryGallonReturnRepository implements GallonReturnRepository {
  private rows: GallonReturnRecord[] = [];
  private seq = 0;
  private tails = new Map<string, Promise<unknown>>();

  /** Same guarantee as the advisory lock: holders of one key run one at a time, in order. */
  async serialized<T>(scopeKey: string, work: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(scopeKey) ?? Promise.resolve();
    const run = prev.then(work, work);
    this.tails.set(
      scopeKey,
      run.catch(() => undefined),
    );
    return run;
  }

  async create(data: CreateGallonReturnData): Promise<GallonReturnRecord> {
    const row: GallonReturnRecord = { id: `r${++this.seq}`, createdAt: new Date(), ...data };
    this.rows.push(row);
    return row;
  }
  /** HD-6: mirrors the real insert-or-read on the unique key. */
  async createKeyed(
    data: CreateGallonReturnData,
  ): Promise<{ record: GallonReturnRecord; created: boolean }> {
    const hit = data.idempotencyKey
      ? this.rows.find((r) => r.depotId === data.depotId && r.idempotencyKey === data.idempotencyKey)
      : undefined;
    if (hit) return { record: hit, created: false };
    return { record: await this.create(data), created: true };
  }
  /** DEP-07: unique(depotId, idempotencyKey); a missing key never matches. */
  async findByIdempotencyKey(depotId: string, key: string): Promise<GallonReturnRecord | null> {
    return this.rows.find((r) => r.depotId === depotId && r.idempotencyKey === key) ?? null;
  }
  /** MONEY-04: the same idempotency the real repository gets from the unique index. */
  async createFromOrder(
    data: CreateGallonReturnFromOrderData,
  ): Promise<{ record: GallonReturnRecord; created: boolean }> {
    const existing = this.rows.find((r) => r.orderId === data.orderId);
    if (existing) return { record: existing, created: false };
    return { record: await this.create(data), created: true };
  }
  async findByOrderId(orderId: string): Promise<GallonReturnRecord | null> {
    return this.rows.find((r) => r.orderId === orderId) ?? null;
  }
  /** Every row written, so a test can count them instead of trusting a summary. */
  all(): GallonReturnRecord[] {
    return this.rows;
  }
  async listForDepot(depotId: string, page: number, limit: number) {
    const all = this.rows.filter((r) => r.depotId === depotId).reverse();
    return { items: all.slice((page - 1) * limit, page * limit), total: all.length };
  }
  async summaryForDepot(depotId: string): Promise<GallonReturnSummary> {
    const all = this.rows.filter((r) => r.depotId === depotId);
    return {
      returns: all.filter((r) => r.quantity > 0).length,
      gallons: all.reduce((s, r) => s + r.quantity, 0),
      damaged: all.filter((r) => r.condition === GallonCondition.DAMAGED && r.quantity > 0).length,
      depositRefunded: all.reduce((s, r) => s + r.depositRefunded, 0),
    };
  }
  async gallonsInRange(depotId: string, from: Date, to: Date) {
    const all = this.rows.filter(
      (r) => r.depotId === depotId && r.createdAt >= from && r.createdAt < to,
    );
    return {
      gallons: all.reduce((s, r) => s + r.quantity, 0),
      // Gallons, not slips: the daily report's other columns are all gallons, and a
      // row count next to them reads as one.
      damaged: all
        .filter((r) => r.condition === GallonCondition.DAMAGED)
        .reduce((s, r) => s + r.quantity, 0),
    };
  }
  /** I5: the same totals, grouped by depot instead of scoped to one. */
  async perDepotForCustomer(customerId: string) {
    const by = new Map<string, { depotId: string; gallons: number; amountIdr: number }>();
    for (const r of this.rows.filter((x) => x.customerId === customerId)) {
      const acc = by.get(r.depotId) ?? { depotId: r.depotId, gallons: 0, amountIdr: 0 };
      acc.gallons += r.quantity;
      acc.amountIdr += r.depositRefunded;
      by.set(r.depotId, acc);
    }
    return [...by.values()];
  }
  /** I2: mirrors the real repository's targeted per-customer aggregate. */
  async summaryForCustomerAtDepot(depotId: string, customerId: string) {
    const mine = this.rows.filter((r) => r.depotId === depotId && r.customerId === customerId);
    return {
      gallons: mine.reduce((s, r) => s + r.quantity, 0),
      amountIdr: mine.reduce((s, r) => s + r.depositRefunded, 0),
    };
  }
  async perCustomerForDepot(depotId: string) {
    const by = new Map<string, { customerId: string; gallons: number; amountIdr: number }>();
    for (const r of this.rows.filter((x) => x.depotId === depotId && x.customerId)) {
      const key = r.customerId as string;
      const acc = by.get(key) ?? { customerId: key, gallons: 0, amountIdr: 0 };
      acc.gallons += r.quantity;
      acc.amountIdr += r.depositRefunded;
      by.set(key, acc);
    }
    return [...by.values()];
  }
  async listForCustomerAtDepot(depotId: string, customerId: string, limit: number) {
    return this.rows
      .filter((r) => r.depotId === depotId && r.customerId === customerId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
  }
  async networkSummary() {
    const map = new Map<string, { gallons: number; depositRefunded: number }>();
    for (const r of this.rows) {
      const e = map.get(r.depotId) ?? { gallons: 0, depositRefunded: 0 };
      e.gallons += r.quantity;
      e.depositRefunded += r.depositRefunded;
      map.set(r.depotId, e);
    }
    return [...map.entries()].map(([depotId, v]) => ({ depotId, ...v }));
  }
}

const DEPOT = {
  code: 'JKT-01',
  name: 'Depot Cikini',
  ownershipType: OwnershipType.HKP,
  address: 'Jl. Cikini Raya No. 1',
  city: 'Jakarta',
  province: 'DKI Jakarta',
  lat: -6.19,
  lng: 106.84,
  serviceRadiusKm: 5,
  deliveryFee: 5000,
  minOrderAmount: null,
  ownerId: null,
  operatingHours: {},
  holidays: [],
};

/** Records what the service pushed into the approval queue (M15-11 / M15-04). */
class SpyApprovalService {
  created: CreateApprovalInput[] = [];
  async create(input: CreateApprovalInput, _submittedBy: string): Promise<unknown> {
    this.created.push(input);
    return { id: `approval-${this.created.length}` };
  }
  async createOnce(input: CreateApprovalInput, submittedBy: string): Promise<unknown> {
    if (this.created.some((c) => c.type === input.type && c.subjectRef === input.subjectRef)) {
      return null;
    }
    return this.create(input, submittedBy);
  }
  /** DEP-05: reversals the services registered, so a test can fire one as a rejection would. */
  reversals = new Map<string, (a: never, decidedBy: string) => Promise<void>>();
  registerReversal(type: string, fn: (a: never, decidedBy: string) => Promise<void>): void {
    this.reversals.set(type, fn);
  }
  ofType(type: ApprovalType): CreateApprovalInput[] {
    return this.created.filter((c) => c.type === type);
  }
  reset(): void {
    this.created = [];
  }
}

/*
 * DEP-05 (owner decision 2026-11-09). A damaged-gallon deposit refund is RECORDED before HQ decides.
 * When HQ rejects it, the refund was not valid: the deposit goes back on the customer's books as a
 * correction entry in the issue ledger (quantity 0, deposit held = the amount refunded), so the
 * balance shows what the customer is deemed to hold again. Nothing moves in cash.
 */
describe('a rejected DEPOSIT_REFUND puts the deposit back on the books (DEP-05)', () => {
  const rejectedApproval = (payload: Record<string, unknown>) =>
    ({ id: 'ap-1', depotId: 'dep-1', type: 'DEPOSIT_REFUND', status: 'REJECTED', payload }) as never;

  function build() {
    const issues = new InMemoryGallonIssueRepository();
    const approvals = new SpyApprovalService();
    new GallonReturnService(
      new InMemoryGallonReturnRepository(),
      issues,
      new InMemoryDepotRepository(),
      configStub,
      approvals as never,
      {} as never,
    );
    return { issues, reverse: approvals.reversals.get('DEPOSIT_REFUND')! };
  }

  it('records a correction of the refunded amount for that customer', async () => {
    const { issues, reverse } = build();
    await reverse(
      rejectedApproval({ returnId: 'r-1', depositRefunded: 30000, customerId: 'cust-1', quantity: 2 }),
      'hq-1',
    );
    const rows = (await issues.listForDepot('dep-1', 1, 10)).items;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      customerId: 'cust-1',
      quantity: 0,
      depositHeld: 30000,
      actorId: 'hq-1',
    });
    expect(rows[0].note).toMatch(/ditolak HQ/);
  });

  it('still corrects when the return id is missing, and tolerates an approval with no payload', async () => {
    const { issues, reverse } = build();
    await reverse(rejectedApproval({ depositRefunded: 5000, customerId: 'cust-2' }), 'hq-1');
    const rows = (await issues.listForDepot('dep-1', 1, 10)).items;
    expect(rows[0].note).toMatch(/retur -/);
    await reverse({ id: 'ap-2', depotId: 'dep-1', type: 'DEPOSIT_REFUND', payload: null } as never, 'hq-1');
    expect((await issues.listForDepot('dep-1', 1, 10)).total).toBe(1);
  });

  it('does nothing when no deposit was refunded, or the approval predates the customer id', async () => {
    const { issues, reverse } = build();
    await reverse(rejectedApproval({ returnId: 'r-1', depositRefunded: 0, customerId: 'cust-1' }), 'hq-1');
    await reverse(rejectedApproval({ returnId: 'r-1', depositRefunded: 30000 }), 'hq-1');
    expect((await issues.listForDepot('dep-1', 1, 10)).total).toBe(0);
  });
});

describe('GallonReturnService', () => {
  let depots: InMemoryDepotRepository;
  let returns: InMemoryGallonReturnRepository;
  let issues: InMemoryGallonIssueRepository;
  let approvals: SpyApprovalService;
  let service: GallonReturnService;
  let depotId: string;
  // CA-2-57: a return now raises the depot's physical GALON line, so the spec carries a
  // real inventory rather than a stub — the count is the thing under test.
  let invRepo: InMemoryInventoryRepository;
  let makeInventory: () => InventoryService;

  beforeEach(async () => {
    depots = new InMemoryDepotRepository();
    returns = new InMemoryGallonReturnRepository();
    issues = new InMemoryGallonIssueRepository();
    approvals = new SpyApprovalService();
    invRepo = new InMemoryInventoryRepository();
    makeInventory = () =>
      new InventoryService(
        invRepo,
        depots,
        new FakeLowStockAlert(),
        new FakeUntrackedSaleAlert(),
        new FakeProductCatalog(),
        new (class {
          create = async (): Promise<unknown> => ({});
          registerReversal = (): void => undefined;
        })() as never,
        configStub,
      );
    service = new GallonReturnService(
      returns,
      issues,
      depots,
      configStub,
      approvals as unknown as ApprovalService,
      makeInventory(),
    );
    depotId = (await depots.create(DEPOT)).id;
    // Returns are now capped by what the depot has outstanding, so every test needs a
    // ledger to return AGAINST. Plenty of headroom: the cap itself is asserted below.
    await issues.create({
      depotId,
      customerId: null,
      quantity: 100,
      depositHeld: 100 * GALLON_DEPOSIT_IDR,
      note: null,
      actorId: 'staff-1',
    });
  });

  /**
   * A customer's OWN issue book. CA-4-47: a courier return is measured against this, never
   * against the depot's pooled book, so a courier test that wants a refund has to say whose
   * gallons these are — which is the point of the row.
   */
  const seedFor = (customerId: string, quantity = 100) =>
    issues.create({
      depotId,
      customerId,
      quantity,
      depositHeld: quantity * GALLON_DEPOSIT_IDR,
      note: null,
      actorId: 'staff-1',
    });

  /*
   * DEP-07. A manual return carried no key at all: the only guard was the balance under the lock.
   * A customer holding more than one deposited gallon who tapped "Simpan" twice booked the refund
   * twice, and both rows looked legitimate. The courier path has been idempotent on its order
   * since MONEY-04; this is the counter's equivalent.
   */
  describe('DEP-07 · the same submission is one return', () => {
    const CUST = '33333333-3333-4333-8333-333333333333';
    const submit = (key?: string) =>
      service.record(
        depotId,
        { customerId: CUST, quantity: 1, depositRefunded: GALLON_DEPOSIT_IDR, idempotencyKey: key },
        'staff-1',
      );

    it('books one row, one refund and one stock move for a repeated key', async () => {
      await seedFor(CUST, 5);
      const first = await submit('submit-0001');
      const again = await submit('submit-0001');
      expect(again.id).toBe(first.id);
      expect(returns.all().filter((r) => r.customerId === CUST)).toHaveLength(1);
    });

    it('S4: stock move throws once, the retry with the same key shelves the empty exactly once', async () => {
      await seedFor(CUST, 5);
      await invRepo.create({
        depotId,
        itemType: InventoryItemType.GALON,
        productId: null,
        label: 'Galon kosong',
        unit: 'galon',
        quantity: 10,
        minimumStock: 0,
        sellPrice: null,
      });
      jest.spyOn(invRepo, 'applyMovement').mockRejectedValueOnce(new Error('db blip'));
      await expect(submit('submit-s4')).rejects.toThrow('db blip');
      await submit('submit-s4');
      await submit('submit-s4');
      expect((await invRepo.findLine(depotId, InventoryItemType.GALON, null))?.quantity).toBe(11);
      expect(returns.all().filter((r) => r.customerId === CUST)).toHaveLength(1);
    });

    it('S4: a replay raises the damaged-refund approval the first call died before raising', async () => {
      await seedFor(CUST, 5);
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const original = approvals.create.bind(approvals);
      approvals.create = async () => {
        throw new Error('down');
      };
      const damaged = () =>
        service.record(
          depotId,
          {
            customerId: CUST,
            quantity: 1,
            condition: GallonCondition.DAMAGED,
            idempotencyKey: 'submit-dmg',
          },
          'staff-1',
        );
      await damaged();
      expect(approvals.ofType(ApprovalType.DEPOSIT_REFUND)).toHaveLength(0);
      approvals.create = original;
      await damaged();
      await damaged();
      expect(approvals.ofType(ApprovalType.DEPOSIT_REFUND)).toHaveLength(1);
      warn.mockRestore();
    });

    it('a different key, or no key, is a different return', async () => {
      await seedFor(CUST, 5);
      await submit('submit-0001');
      await submit('submit-0002');
      await submit();
      await submit();
      expect(returns.all().filter((r) => r.customerId === CUST)).toHaveLength(4);
    });

    it('answers a replay from the stored row without measuring the balance again', async () => {
      // 1 gallon on deposit, 1 returned. A second booking would be refused as an over-return,
      // so the replay must be answered from the stored row before that check runs.
      await seedFor(CUST, 1);
      const first = await submit('submit-0003');
      await expect(submit('submit-0003')).resolves.toMatchObject({ id: first.id });
    });
  });


  /*
   * Two returns for the same customer at once both measured the same outstanding deposit and
   * both refunded it. Measuring and writing now happen under one lock per balance.
   */
  it('refunds a customer deposit once when two returns race for it', async () => {
    await seedFor('cust-1', 1);
    const results = await Promise.allSettled([
      service.record(depotId, { quantity: 1, customerId: 'cust-1', depositRefunded: GALLON_DEPOSIT_IDR }, 'staff-1'),
      service.record(depotId, { quantity: 1, customerId: 'cust-1', depositRefunded: GALLON_DEPOSIT_IDR }, 'staff-2'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(GallonOverReturnError);
  });

  it('clamps a courier refund to what is left when two handovers race', async () => {
    await seedFor('cust-2', 1);
    const [a, b] = await Promise.all([
      service.recordFromCourier(depotId, { orderId: 'o-a', quantity: 1, customerId: 'cust-2', condition: GallonCondition.GOOD }, 'courier-1'),
      service.recordFromCourier(depotId, { orderId: 'o-b', quantity: 1, customerId: 'cust-2', condition: GallonCondition.GOOD }, 'courier-2'),
    ]);
    expect(a.depositRefunded + b.depositRefunded).toBe(GALLON_DEPOSIT_IDR);
  });

  it('does not let a failing return wedge the next one for the same balance', async () => {
    await seedFor('cust-3', 1);
    await expect(
      service.record(depotId, { quantity: 1, customerId: 'cust-3', depositRefunded: 10 * GALLON_DEPOSIT_IDR }, 'staff-1'),
    ).rejects.toBeInstanceOf(GallonOverReturnError);
    const ok = await service.record(depotId, { quantity: 1, customerId: 'cust-3', depositRefunded: GALLON_DEPOSIT_IDR }, 'staff-1');
    expect(ok.depositRefunded).toBe(GALLON_DEPOSIT_IDR);
  });

  it('records an over-return and queues it for review instead of rejecting it (M15-11)', async () => {
    await service.record(depotId, { quantity: 98 }, 'staff-1');
    const record = await service.record(depotId, { quantity: 5 }, 'staff-1');

    // The empties are physically there, so they are recorded...
    expect((await service.summary(depotId)).gallons).toBe(103);
    // ...and the 3 unexplained ones become a manager's problem, priced at deposit value.
    const variances = approvals.ofType(ApprovalType.GALLON_VARIANCE);
    expect(variances).toHaveLength(1);
    expect(variances[0]).toMatchObject({
      depotId,
      subjectRef: record.id,
      amountIdr: 3 * GALLON_DEPOSIT_IDR,
      payload: { excessGallons: 3, returnId: record.id },
    });
  });

  it('queues nothing when the return is within the outstanding balance (M15-11)', async () => {
    await service.record(depotId, { quantity: 10 }, 'staff-1');
    expect(approvals.ofType(ApprovalType.GALLON_VARIANCE)).toHaveLength(0);
  });

  /**
   * #592: an over-return (100000) wrote the return, moved the stock, and THEN 500'd inside
   * the approval it queued (the amount overflowed Postgres's INT4) — the caller saw an
   * error for a change that had already happened, with no way to tell so from the response.
   * The overflow is fixed elsewhere (ApprovalService clamps the amount), but a queue write
   * is still one more database call after the fact this method exists to record, and it
   * can still fail for an unrelated reason. This is what proves the NEXT such failure
   * cannot repeat #592: the return stands, and only the queue write is lost — logged, not
   * thrown.
   */
  it('keeps a return already recorded even when queuing its approval fails (#592)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    approvals.create = async () => {
      throw new Error('approvals table unreachable');
    };
    const record = await service.record(depotId, { quantity: 103 }, 'staff-1');
    // The return and its stock movement are the primary facts, and they stand.
    expect(record.quantity).toBe(103);
    expect((await service.summary(depotId)).gallons).toBe(103);
    // The queue write is not silent, but it is not the caller's problem either.
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(`variance approval for return ${record.id}`),
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('approvals table unreachable'));
    warn.mockRestore();
  });

  it('keeps a courier return already recorded even when queuing its approval fails (#592)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    approvals.create = async () => {
      throw new Error('approvals table unreachable');
    };
    const record = await service.recordFromCourier(
      depotId,
      { orderId: 'order-1', quantity: 103, condition: GallonCondition.GOOD },
      'courier-1',
    );
    expect(record.quantity).toBe(103);
    expect((await service.summary(depotId)).gallons).toBe(103);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(`variance approval for return ${record.id}`),
    );
    warn.mockRestore();
  });

  /**
   * I2. The cap used to be measured DEPOT-wide, so a person who had never left a gallon or
   * a rupiah at this depot could be refunded out of somebody else's deposit — and the
   * depot's own total still looked healthy, so nothing complained.
   *
   * Ani has 5 gallons out on deposit here. Budi has nothing.
   */
  const withAniOnDeposit = (): GallonReturnService => {
    const bareIssues = new InMemoryGallonIssueRepository();
    void bareIssues.create({
      depotId,
      customerId: 'ani',
      quantity: 5,
      depositHeld: 5 * GALLON_DEPOSIT_IDR,
      note: null,
      actorId: 'staff-1',
    });
    return new GallonReturnService(
      new InMemoryGallonReturnRepository() as never,
      bareIssues as never,
      depots,
      configStub,
      approvals as unknown as ApprovalService,
      makeInventory(),
    );
  };

  it('refuses to refund a customer out of another customer deposit (I2)', async () => {
    await expect(
      withAniOnDeposit().record(
        depotId,
        { customerId: 'budi', quantity: 2, depositRefunded: 2 * GALLON_DEPOSIT_IDR },
        'staff-1',
      ),
      // Operator-entered money above what is held is a typo, not a physical fact, so it is
      // refused rather than clamped — and the message now names WHOSE balance ran out.
    ).rejects.toThrow(/this customer still holds \(refunding 40000, 0 held\)/);
  });

  it('still refunds the customer who actually has the deposit (I2)', async () => {
    const rec = await withAniOnDeposit().record(
      depotId,
      { customerId: 'ani', quantity: 2, depositRefunded: 2 * GALLON_DEPOSIT_IDR },
      'staff-1',
    );
    expect(rec.depositRefunded).toBe(2 * GALLON_DEPOSIT_IDR);
    expect(approvals.ofType(ApprovalType.GALLON_VARIANCE)).toHaveLength(0);
  });

  // The courier path never supplies an amount, so it clamps instead of refusing — the
  // handover is physical and refusing it would lose the gallons. What I2 changes is WHOSE
  // balance it clamps against: Budi's, which is empty, not the depot's pooled one.
  it('clamps a courier refund to the customer own deposit, not the depot pool (I2)', async () => {
    const rec = await withAniOnDeposit().recordFromCourier(
      depotId,
      { orderId: '00000000-0000-4000-8000-00000000f00d', customerId: 'budi', quantity: 2 },
      'courier-1',
    );
    expect(rec.depositRefunded).toBe(0);
    expect(approvals.ofType(ApprovalType.GALLON_VARIANCE)).toHaveLength(1);
  });

  // An anonymous counter return has no person to hold a balance against, and refusing it
  // would lose a gallon that is physically on the counter. The depot total is the only
  // bound that exists for it, so it keeps the old measure — deliberately, not by omission.
  it('measures an anonymous return against the depot, as before (I2)', async () => {
    const rec = await withAniOnDeposit().record(
      depotId,
      { quantity: 2, depositRefunded: 2 * GALLON_DEPOSIT_IDR },
      'staff-1',
    );
    expect(rec.depositRefunded).toBe(2 * GALLON_DEPOSIT_IDR);
  });

  /**
   * I1, the whole bug in one test. Every OTHER test in this file gets a 100-gallon issue
   * seeded in beforeEach — "every test needs a ledger to return AGAINST" — and that seed is
   * exactly why this was invisible: in production the issue ledger was written by nobody
   * but the manual returns screen, so it was EMPTY.
   *
   * Against an empty book, depositLeft is 0, the courier refund is min(rate × qty, 0) = Rp0,
   * and gallonsLeft is negative so every single return is queued for a manager. Here
   * fulfilment writes the book first, the way it now does, and the same return behaves.
   */
  it('refunds a real deposit once fulfilment writes the issue ledger (I1)', async () => {
    // Two independent depots-worth of books, because a return written by the first arm
    // would otherwise be counted against the second — the arms are separate scenarios,
    // not two steps of one.
    const arm = (): { svc: GallonReturnService; issues: InMemoryGallonIssueRepository } => {
      const issueBook = new InMemoryGallonIssueRepository();
      return {
        issues: issueBook,
        svc: new GallonReturnService(
          new InMemoryGallonReturnRepository() as never,
          issueBook as never,
          depots,
          configStub,
          approvals as unknown as ApprovalService,
          makeInventory(),
        ),
      };
    };
    const order = (n: string): string => `00000000-0000-4000-8000-0000000000${n}`;

    // BEFORE — the production state: the issue ledger was written by nobody.
    const before = arm();
    const unbooked = await before.svc.recordFromCourier(
      depotId,
      { orderId: order('a1'), customerId: 'ani', quantity: 2 },
      'c-1',
    );
    expect(unbooked.depositRefunded).toBe(0);
    expect(approvals.ofType(ApprovalType.GALLON_VARIANCE)).toHaveLength(1);

    // AFTER — fulfilment booked the empties it carried out, which is what I1 added.
    approvals.reset();
    const after = arm();
    await after.issues.createFromOrder({
      depotId,
      orderId: order('b2'),
      customerId: 'ani',
      quantity: 2,
      depositHeld: 2 * GALLON_DEPOSIT_IDR,
      note: null,
      actorId: 'order-service',
    });
    const booked = await after.svc.recordFromCourier(
      depotId,
      { orderId: order('b2'), customerId: 'ani', quantity: 2 },
      'c-1',
    );
    expect(booked.depositRefunded).toBe(2 * GALLON_DEPOSIT_IDR);
    expect(approvals.ofType(ApprovalType.GALLON_VARIANCE)).toHaveLength(0);
  });

  // The constraint the I1a migration added, seen from the service: a completion fan-out is
  // at-least-once, and a second booking would inflate what the depot appears to hold and
  // therefore what it refunds. Twice booked, once held.
  it('books a delivery once however often the completion is delivered (I1)', async () => {
    const issueBook = new InMemoryGallonIssueRepository();
    const data = {
      depotId,
      orderId: '00000000-0000-4000-8000-00000000dead',
      customerId: null,
      quantity: 3,
      depositHeld: 3 * GALLON_DEPOSIT_IDR,
      note: null,
      actorId: 'order-service',
    };
    const first = await issueBook.createFromOrder(data);
    const replay = await issueBook.createFromOrder(data);

    expect(replay.id).toBe(first.id);
    expect(await issueBook.summaryForDepot(depotId)).toMatchObject({
      issues: 1,
      gallons: 3,
      depositHeld: 3 * GALLON_DEPOSIT_IDR,
    });
  });

  it('queues a damaged return as a deposit-refund decision (M15-04)', async () => {
    const record = await service.record(
      depotId,
      { quantity: 2, condition: GallonCondition.DAMAGED, depositRefunded: 15000, note: 'retak' },
      'staff-1',
    );

    const refunds = approvals.ofType(ApprovalType.DEPOSIT_REFUND);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({
      depotId,
      subjectRef: record.id,
      amountIdr: 15000, // the value the operator proposed
      payload: { quantity: 2, reason: 'retak' },
    });
  });

  it('prices a damaged return at the deposit at stake when the operator proposes nothing (M15-04)', async () => {
    await service.record(depotId, { quantity: 2, condition: GallonCondition.DAMAGED }, 'staff-1');
    expect(approvals.ofType(ApprovalType.DEPOSIT_REFUND)[0]).toMatchObject({
      amountIdr: 2 * GALLON_DEPOSIT_IDR,
      payload: { reason: null },
    });
  });

  it('queues a courier-reported damaged return too, refunding nothing automatically (M15-04)', async () => {
    const record = await service.recordFromCourier(
      depotId,
      {
        orderId: '00000000-0000-4000-8000-00000000000a',
        quantity: 1,
        condition: GallonCondition.DAMAGED,
        note: 'pecah di jalan',
      },
      'courier-1',
    );
    expect(record.depositRefunded).toBe(0);
    expect(approvals.ofType(ApprovalType.DEPOSIT_REFUND)[0]).toMatchObject({
      payload: { reason: 'pecah di jalan', depositRefunded: 0 },
    });
  });

  it('does not queue a deposit decision for a good return (M15-04)', async () => {
    await service.record(depotId, { quantity: 2, condition: GallonCondition.GOOD }, 'staff-1');
    expect(approvals.ofType(ApprovalType.DEPOSIT_REFUND)).toHaveLength(0);
  });

  it('never refunds more deposit than the depot still holds', async () => {
    await expect(
      service.record(
        depotId,
        { quantity: 1, depositRefunded: 100 * GALLON_DEPOSIT_IDR + 1 },
        'staff-1',
      ),
    ).rejects.toBeInstanceOf(GallonOverReturnError);
    expect((await service.summary(depotId)).depositRefunded).toBe(0);
  });

  it('caps a courier refund at the deposit held and queues the excess (M15-11)', async () => {
    await seedFor('ani');
    const record = await service.recordFromCourier(
      depotId,
      { orderId: '00000000-0000-4000-8000-00000000000a', customerId: 'ani', quantity: 101 },
      'courier-1',
    );
    // 100 gallons went out to Ani, so only 100 deposits are held — never refund the 101st.
    expect(record.depositRefunded).toBe(100 * GALLON_DEPOSIT_IDR);
    expect(record.quantity).toBe(101);
    expect(approvals.ofType(ApprovalType.GALLON_VARIANCE)[0]).toMatchObject({
      amountIdr: 1 * GALLON_DEPOSIT_IDR,
      payload: { excessGallons: 1 },
    });
  });

  it('rejects recording a return against an unknown depot', async () => {
    await expect(
      service.record('00000000-0000-4000-8000-000000000000', { quantity: 2 }, 'staff-1'),
    ).rejects.toBeInstanceOf(DepotNotFoundError);
  });

  it('records a return and rolls it into the depot summary', async () => {
    await service.record(depotId, { quantity: 3, depositRefunded: 15000 }, 'staff-1');
    await service.record(depotId, { quantity: 1, condition: GallonCondition.DAMAGED }, 'staff-1');

    const summary = await service.summary(depotId);
    expect(summary).toEqual({ returns: 2, gallons: 4, damaged: 1, depositRefunded: 15000 });

    const page = await service.list(depotId, 1, 20);
    expect(page.total).toBe(2);
    expect(page.items[0].condition).toBe(GallonCondition.DAMAGED); // newest first
  });

  /**
   * CA-4-47, the row in one test. `beforeEach` seeds the depot with 100 gallons issued to
   * NOBODY — the pooled book, which is exactly the production state for a depot with any
   * counter sales at all. A courier return that carries no customerId used to be measured
   * against that pool, so it passed the outstanding check and was paid a full deposit out
   * of money held for customers who ARE identified.
   *
   * Nothing here says the empties are fake. They are recorded, in full. What stops is
   * paying for them automatically from somebody else's deposit.
   */
  it('refunds nothing for a courier return with no customer, and queues it (CA-4-47)', async () => {
    const rec = await service.recordFromCourier(
      depotId,
      { orderId: '00000000-0000-4000-8000-00000000c447', quantity: 2 },
      'courier-1',
    );

    // The pool holds 100 × deposit and none of it is Ani's, or anybody's, to hand over.
    expect(rec.depositRefunded).toBe(0);
    // The gallons themselves are still on the books — the depot really did receive them.
    expect(rec.quantity).toBe(2);
    expect((await service.summary(depotId)).gallons).toBe(2);

    // ...and a human is told, with the exposure priced, rather than the money moving quietly.
    const queued = approvals.ofType(ApprovalType.DEPOSIT_REFUND);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      depotId,
      subjectRef: rec.id,
      amountIdr: 2 * GALLON_DEPOSIT_IDR,
      payload: { unidentified: true, depositRefunded: 0, quantity: 2 },
    });
  });

  it('queues the unidentified refund through createOnce, so a replay cannot double it (CA-4-47)', async () => {
    const once = jest.spyOn(approvals, 'createOnce');
    const rec = await service.recordFromCourier(
      depotId,
      { orderId: '00000000-0000-4000-8000-00000000c449', quantity: 2 },
      'courier-1',
    );
    expect(once).toHaveBeenCalledWith(
      expect.objectContaining({ type: ApprovalType.DEPOSIT_REFUND, subjectRef: rec.id }),
      'courier-1',
    );
    // The same subject again is swallowed, which is what the unique index does under a race.
    await approvals.createOnce(
      { depotId, type: ApprovalType.DEPOSIT_REFUND, title: 'x', subjectRef: rec.id, amountIdr: 1 },
      'courier-1',
    );
    expect(approvals.ofType(ApprovalType.DEPOSIT_REFUND)).toHaveLength(1);
  });

  /* The identified twin of the test above: same depot, same quantity — the ONE difference
   * is that these gallons have an owner, and that is what makes the refund payable. */
  it('pays the same return when it carries a customer (CA-4-47)', async () => {
    await seedFor('ani');
    const rec = await service.recordFromCourier(
      depotId,
      { orderId: '00000000-0000-4000-8000-00000000c448', customerId: 'ani', quantity: 2 },
      'courier-1',
    );

    expect(rec.depositRefunded).toBe(2 * GALLON_DEPOSIT_IDR);
    expect(approvals.ofType(ApprovalType.DEPOSIT_REFUND)).toHaveLength(0);
  });

  it('derives the deposit from config on a courier return (deposit × qty)', async () => {
    await seedFor('ani');
    const rec = await service.recordFromCourier(
      depotId,
      { orderId: '00000000-0000-4000-8000-00000000abcd', customerId: 'ani', quantity: 2 },
      'courier-1',
    );
    expect(rec.depositRefunded).toBe(GALLON_DEPOSIT_IDR * 2);
    expect(rec.orderId).toBe('00000000-0000-4000-8000-00000000abcd');
    expect(rec.actorId).toBe('courier-1');
  });

  it('refunds nothing for a DAMAGED courier return but still records the empties', async () => {
    const rec = await service.recordFromCourier(
      depotId,
      {
        orderId: '00000000-0000-4000-8000-00000000abce',
        quantity: 3,
        condition: GallonCondition.DAMAGED,
      },
      'courier-1',
    );
    expect(rec.depositRefunded).toBe(0);
    expect(rec.quantity).toBe(3);
  });

  /**
   * MONEY-04. The courier handover is queued offline (`kind: 'gallonReturn'`), and that
   * queue is at-least-once: a POST whose response is lost — 15s timeout at a customer's
   * door, a 502 mid-deploy — is re-sent on the next flush. The server had already committed
   * the first row.
   *
   * Before the fix this wrote a SECOND gallon_returns row and refunded the deposit twice,
   * while the mirror-image issue side had been idempotent on orderId since I1.
   */
  it('books a repeated courier handover once — the deposit is not refunded twice', async () => {
    const orderId = '00000000-0000-4000-8000-00000000ab01';
    await seedFor('ani');
    const handover = { orderId, customerId: 'ani', quantity: 2 };
    const first = await service.recordFromCourier(depotId, handover, 'courier-1');
    const retry = await service.recordFromCourier(depotId, handover, 'courier-1');

    expect(retry.id).toBe(first.id);
    expect(returns.all().filter((r) => r.orderId === orderId)).toHaveLength(1);
    const summary = await returns.summaryForDepot(depotId);
    expect(summary.depositRefunded).toBe(GALLON_DEPOSIT_IDR * 2);
    expect(summary.gallons).toBe(2);

    /*
     * CA-4-31: and it SAYS which of the two it was.
     *
     * The key is the ORDER — right for this replay, wrong for a genuine second return of
     * one more empty later on the same order. That second one is still swallowed, and the
     * screen used to print the FIRST return's quantity and refund as a fresh success, so a
     * courier walked away believing empties were booked that were not. Recording a second
     * return per order is a rule nobody has decided; telling the truth about what happened
     * is not.
     */
    expect(first.alreadyRecorded).toBe(false);
    expect(retry.alreadyRecorded).toBe(true);
  });

  /**
   * The side effects must not repeat either: a second GALLON_VARIANCE for one handover is a
   * manager asked to rule on the same gallons twice, and each approval carries a rupiah
   * amount that the queue then counts again.
   */
  it('queues no second approval when the same handover is re-sent', async () => {
    const orderId = '00000000-0000-4000-8000-00000000ab02';
    // 99 gallons against an empty issue ledger — guaranteed variance.
    await service.recordFromCourier(depotId, { orderId, quantity: 99 }, 'courier-1');
    const afterFirst = approvals.created.length;
    await service.recordFromCourier(depotId, { orderId, quantity: 99 }, 'courier-1');
    expect(approvals.created.length).toBe(afterFirst);
  });

  it('rejects a courier return against an unknown depot', async () => {
    await expect(
      service.recordFromCourier(
        '00000000-0000-4000-8000-000000000000',
        { orderId: '00000000-0000-4000-8000-00000000abcf', quantity: 1 },
        'courier-1',
      ),
    ).rejects.toBeInstanceOf(DepotNotFoundError);
  });

  /**
   * HD-6 (#24-A). A counter refill used to book the full gallon out and keep the empty only
   * on the order, so "galon di pelanggan" and the deposit the depot holds could only rise for
   * counter sales. The empty now comes back through the same ledger a courier handover uses.
   */
  describe('HD-6 · counter refill and counter void', () => {
    const ANI = '44444444-4444-4444-8444-444444444444';
    const O1 = '00000000-0000-4000-8000-0000000000a1';
    let issueSvc: GallonIssueService;
    const stock = async (): Promise<number> =>
      (await invRepo.findLine(depotId, InventoryItemType.GALON, null))?.quantity ?? -1;
    const net = async (customerId: string) => {
      const out = await issues.summaryForCustomerAtDepot(depotId, customerId);
      const back = await returns.summaryForCustomerAtDepot(depotId, customerId);
      return { gallons: out.gallons - back.gallons, deposit: out.amountIdr - back.amountIdr };
    };

    beforeEach(async () => {
      await invRepo.create({
        depotId,
        itemType: InventoryItemType.GALON,
        productId: null,
        label: 'Galon kosong',
        unit: 'galon',
        quantity: 10,
        minimumStock: 0,
        sellPrice: null,
      });
      issueSvc = new GallonIssueService(
        issues,
        depots,
        configStub,
        makeInventory(),
        approvals as unknown as ApprovalService,
      );
    });

    const sell = async (quantity: number, empties: number, customerId: string | null = ANI) => {
      await issueSvc.recordFromOrder(depotId, { orderId: O1, customerId, quantity }, 'os');
      if (empties > 0) {
        await service.recordFromCounter(depotId, { orderId: O1, customerId, quantity: empties }, 'os');
      }
    };

    it('a refill nets to zero gallons, zero deposit and an unchanged shelf', async () => {
      await sell(2, 2);
      expect(await net(ANI)).toEqual({ gallons: 0, deposit: 0 });
      expect(await stock()).toBe(10);
      expect(approvals.created).toHaveLength(0);
    });

    it('a new gallon (no empty back) still leaves one more out, with its deposit', async () => {
      await sell(1, 0);
      expect(await net(ANI)).toEqual({ gallons: 1, deposit: GALLON_DEPOSIT_IDR });
      expect(await stock()).toBe(9);
    });

    it('a partial exchange leaves only the gallons not exchanged out', async () => {
      await sell(3, 1);
      expect(await net(ANI)).toEqual({ gallons: 2, deposit: 2 * GALLON_DEPOSIT_IDR });
    });

    it('an anonymous refill nets zero on the depot pool and raises no approval', async () => {
      const before = await issues.summaryForDepot(depotId);
      const beforeBack = await returns.summaryForDepot(depotId);
      await sell(1, 1, null);
      const after = await issues.summaryForDepot(depotId);
      const afterBack = await returns.summaryForDepot(depotId);
      expect(after.gallons - before.gallons).toBe(afterBack.gallons - beforeBack.gallons);
      expect(after.depositHeld - before.depositHeld).toBe(
        afterBack.depositRefunded - beforeBack.depositRefunded,
      );
      expect(approvals.created).toHaveLength(0);
    });

    it('a replayed counter return is one row and one stock move', async () => {
      await sell(2, 2);
      const again = await service.recordFromCounter(
        depotId,
        { orderId: O1, customerId: ANI, quantity: 2 },
        'os',
      );
      expect(again.alreadyRecorded).toBe(true);
      expect(returns.all().filter((r) => r.orderId === O1)).toHaveLength(1);
      expect(await stock()).toBe(10);
    });

    it('voiding a refill reverses both halves exactly once', async () => {
      await sell(2, 2);
      const first = await service.reverseOrder(depotId, O1, 'os');
      expect(first).toEqual({ reversedIssue: true, reversedReturn: true });
      expect(await net(ANI)).toEqual({ gallons: 0, deposit: 0 });
      expect((await issues.summaryForCustomerAtDepot(depotId, ANI)).gallons).toBe(0);
      expect((await returns.summaryForCustomerAtDepot(depotId, ANI)).gallons).toBe(0);
      expect(await stock()).toBe(10);

      const retry = await service.reverseOrder(depotId, O1, 'os');
      expect(retry).toEqual({ reversedIssue: false, reversedReturn: false });
      expect((await issues.summaryForCustomerAtDepot(depotId, ANI)).gallons).toBe(0);
      expect(await stock()).toBe(10);
    });

    // LOW-1: the refund follows the issue's own rate, so a rate change before a retried return
    // cannot leave a deposit behind.
    it('refunds at the rate the issue was booked at, even after the rate changed', async () => {
      await sell(1, 0);
      (configStub as unknown as { gallonDepositIdr: () => number }).gallonDepositIdr = () => 50000;
      try {
        await service.recordFromCounter(depotId, { orderId: O1, customerId: ANI, quantity: 1 }, 'os');
      } finally {
        (configStub as unknown as { gallonDepositIdr: () => number }).gallonDepositIdr = () => GALLON_DEPOSIT_IDR;
      }
      expect(await net(ANI)).toEqual({ gallons: 0, deposit: 0 });
    });

    it('falls back to the current rate when the order has no issue row', async () => {
      const r = await service.recordFromCounter(depotId, { orderId: O1, customerId: ANI, quantity: 1 }, 'os');
      expect(r.depositRefunded).toBe(0); // nothing held to refund; clamped by the balance
    });

    // LOW-3: a courier return booked on a (counter-delivery) order goes back with the void.
    it('a void also reverses a courier return booked on the same order', async () => {
      await sell(2, 0);
      await service.recordFromCourier(depotId, { orderId: O1, customerId: ANI, quantity: 2 }, 'c1');
      expect(await net(ANI)).toEqual({ gallons: 0, deposit: 0 });
      const r = await service.reverseOrder(depotId, O1, 'os');
      expect(r).toEqual({ reversedIssue: true, reversedReturn: true });
      expect(await net(ANI)).toEqual({ gallons: 0, deposit: 0 });
      expect((await issues.summaryForDepot(depotId)).issues).toBe(2); // 100-seed + sale; reversal not counted
      // Same for the return ledger: courier return counted once, its reversal row not.
      expect((await returns.summaryForDepot(depotId)).returns).toBe(1);
    });

    it('voiding a new-gallon sale takes the gallon back off the customer', async () => {
      await sell(1, 0);
      const r = await service.reverseOrder(depotId, O1, 'os');
      expect(r).toEqual({ reversedIssue: true, reversedReturn: false });
      expect(await net(ANI)).toEqual({ gallons: 0, deposit: 0 });
      expect(await stock()).toBe(10);
    });

    it('voiding an order that never booked changes nothing', async () => {
      expect(await service.reverseOrder(depotId, O1, 'os')).toEqual({
        reversedIssue: false,
        reversedReturn: false,
      });
    });

    it("leaves another depot's rows alone and a damaged return off the shelf", async () => {
      await sell(1, 0);
      const other = (await depots.create({ ...DEPOT, code: 'JKT-02', name: 'Other' } as never)).id;
      expect(await service.reverseOrder(other, O1, 'os')).toEqual({
        reversedIssue: false,
        reversedReturn: false,
      });
      // A courier return on the same order that was DAMAGED never raised the shelf, so
      // reversing it must not lower it either.
      await service.recordFromCourier(
        depotId,
        { orderId: O1, customerId: ANI, quantity: 1, condition: GallonCondition.DAMAGED },
        'c1',
      );
      const before = await stock();
      await service.reverseOrder(depotId, O1, 'os');
      expect(await stock()).toBe(before + 1);
    });

    it('rejects a reversal against an unknown depot', async () => {
      await expect(
        service.reverseOrder('00000000-0000-4000-8000-000000000000', O1, 'os'),
      ).rejects.toBeInstanceOf(DepotNotFoundError);
    });
  });
});
