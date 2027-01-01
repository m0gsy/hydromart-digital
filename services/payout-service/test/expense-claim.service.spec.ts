import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';

import { AuthenticatedUser, Role } from '@hydromart/platform';

import {
  ExpenseClaimNotFoundError,
  ExpenseClaimNotPendingError,
  InvalidExpenseAmountError,
} from '../src/domain/errors';
import { AUTO_APPROVE_MAX_PER_DAY } from '../src/domain/expense-claim';
import { ExpenseClaimService } from '../src/application/services/expense-claim.service';
import type { PayoutConfigService } from '../src/config/payout-config.service';
import type {
  CourierLedgerEntryRecord,
  CourierLedgerRepository,
  CreateCourierLedgerData,
} from '../src/application/ports/courier-ledger.repository';
import type {
  CreateExpenseClaimData,
  ExpenseClaimRecord,
  ExpenseClaimRepository,
  ReviewExpenseClaimData,
} from '../src/application/ports/expense-claim.repository';

// Minimal ledger fake. Approving a claim must leave it empty: the claim is paid in cash at the depot.
class FakeLedger implements CourierLedgerRepository {
  entries: CourierLedgerEntryRecord[] = [];
  async create(data: CreateCourierLedgerData): Promise<CourierLedgerEntryRecord> {
    const row: CourierLedgerEntryRecord = {
      id: `e-${this.entries.length}`,
      courierId: data.courierId,
      depotId: data.depotId,
      type: data.type,
      amount: data.amount,
      description: data.description,
      sourceRef: data.sourceRef ?? null,
      occurredAt: data.occurredAt ?? new Date(),
      createdAt: new Date(),
    };
    this.entries.push(row);
    return row;
  }
  async findBySourceRef(sourceRef: string): Promise<CourierLedgerEntryRecord | null> {
    return this.entries.find((e) => e.sourceRef === sourceRef) ?? null;
  }
  async balanceFor(courierId: string): Promise<number> {
    return this.entries.filter((e) => e.courierId === courierId).reduce((s, e) => s + e.amount, 0);
  }
  async sumByType(): Promise<number> {
    return 0;
  }
  // CA-2-59: this fake's ledger has no rows to sum — an empty map is the honest answer.
  async commissionByDepot(): Promise<Map<string, number>> {
    return new Map();
  }

  async earningsByDepot(): Promise<
    { courierId: string; earnedIdr: number; paidDeliveries: number }[]
  > {
    return [];
  }
  async countByType(): Promise<number> {
    return 0;
  }
  async listForCourier() {
    return { items: [], total: 0 };
  }
  async currentRule() {
    return null;
  }
  async listRules() {
    return [];
  }
  async findRule() {
    return null;
  }
  async deleteRule() {
    return undefined;
  }
  createRule(): Promise<never> {
    throw new Error('not used');
  }
}

class FakeClaims implements ExpenseClaimRepository {
  rows: ExpenseClaimRecord[] = [];
  async create(data: CreateExpenseClaimData): Promise<ExpenseClaimRecord> {
    const row: ExpenseClaimRecord = {
      id: `c-${this.rows.length}`,
      courierId: data.courierId,
      depotId: data.depotId,
      category: data.category,
      amount: data.amount,
      description: data.description,
      receiptUrl: data.receiptUrl ?? null,
      status: data.status,
      reviewedBy: data.reviewedBy ?? null,
      reviewedAt: data.reviewedAt ?? null,
      reviewNote: data.reviewNote ?? null,
      ledgerEntryId: data.ledgerEntryId ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.rows.push(row);
    return row;
  }
  async findById(id: string): Promise<ExpenseClaimRecord | null> {
    return this.rows.find((r) => r.id === id) ?? null;
  }
  async markReviewed(id: string, data: ReviewExpenseClaimData): Promise<ExpenseClaimRecord | null> {
    const row = this.rows.find((r) => r.id === id)!;
    // PYO-4: mirrors the Prisma WHERE status = 'PENDING' guard.
    if (row.status !== 'PENDING') return null;
    Object.assign(row, {
      status: data.status,
      reviewedBy: data.reviewedBy,
      reviewNote: data.reviewNote,
      ledgerEntryId: data.ledgerEntryId ?? null,
      reviewedAt: new Date(),
    });
    return row;
  }
  async approvedInWindow(depotId: string, from: Date, to: Date) {
    return this.rows
      .filter(
        (r) =>
          r.depotId === depotId &&
          r.status === 'APPROVED' &&
          r.reviewedAt !== null &&
          r.reviewedAt >= from &&
          r.reviewedAt < to,
      )
      .sort((a, b) => a.reviewedAt!.getTime() - b.reviewedAt!.getTime());
  }
  async pendingForDepot(depotId: string, limit: number) {
    return this.rows
      .filter((r) => r.depotId === depotId && r.status === 'PENDING')
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit);
  }
  async countAutoApprovedSince(courierId: string, since: Date): Promise<number> {
    return this.rows.filter(
      (r) =>
        r.courierId === courierId &&
        r.status === 'APPROVED' &&
        r.reviewedBy === null &&
        r.createdAt >= since,
    ).length;
  }
  async countByReceiptUrl(receiptUrl: string): Promise<number> {
    return this.rows.filter((r) => r.receiptUrl === receiptUrl).length;
  }
  async createCheckingReceipt(data: CreateExpenseClaimData, receiptToCheck: string | null) {
    const receiptAlreadyUsed =
      receiptToCheck !== null && (await this.countByReceiptUrl(receiptToCheck)) > 0;
    return { claim: await this.create(data), receiptAlreadyUsed };
  }
  async listForCourier(courierId: string) {
    const items = this.rows.filter((r) => r.courierId === courierId);
    return { items, total: items.length };
  }
  // CA-2-59: APPROVED claims per depot. The fakes here hold few rows, so filtering in
  // memory keeps one definition of "approved in this window" rather than two.
  async approvedTotalByDepot(depotIds: readonly string[], from: Date, to: Date) {
    const out = new Map<string, number>();
    for (const row of this.rows ?? []) {
      const r = row as { depotId?: string | null; status?: string; reviewedAt?: Date | null; amount?: number };
      if (!r.depotId || r.status !== 'APPROVED' || !r.reviewedAt) continue;
      if (!depotIds.includes(r.depotId)) continue;
      if (r.reviewedAt < from || r.reviewedAt >= to) continue;
      out.set(r.depotId, (out.get(r.depotId) ?? 0) + Number(r.amount ?? 0));
    }
    return out;
  }

  async searchForDepot(depotIds: readonly string[] | null, status: string | null) {
    const items = this.rows.filter(
      (r) =>
        (!depotIds || (r.depotId !== null && depotIds.includes(r.depotId))) &&
        (!status || r.status === status),
    );
    return { items, total: items.length };
  }
}

const COURIER = 'c-courier';
const REVIEWER = 'r-reviewer';
const RECEIPT_BASE = 'https://nos.jkt-1.neo.id/hydromart-pod';
const config = {
  expenseAutoApproveMaxIdr: () => 50000,
  receiptStorageBaseUrl: RECEIPT_BASE,
} as unknown as PayoutConfigService;

// M20-15: a receipt is part of the happy path — auto-approve requires one, so the
// default input carries one and the no-receipt cases pass null explicitly. PYO-1: shaped
// like a real upload and fresh on every call, because a receipt reused is not proof.
let receiptSeq = 0;
const uploaded = () =>
  `${RECEIPT_BASE}/uploads/pod/00000000-0000-4000-8000-${String(++receiptSeq).padStart(12, '0')}.jpg`;
/** Whose the depot is. A company depot (null) unless a test says it is somebody's franchise. */
const ownership = {
  franchiseOwnersOf: jest.fn(async (): Promise<readonly string[] | null> => null),
  /** No assistant supervisor recorded, unless a test says so. */
  assistantOf: jest.fn(async (): Promise<string | null> => null),
};
/** PYO-1: storage answers "the object is there" unless a test says otherwise. */
const photos = { signedUrl: jest.fn(async () => 'https://signed'), exists: jest.fn(async () => true) };
const input = (amount: number, receiptUrl: string | null = uploaded()) => ({
  category: 'FUEL' as const,
  amount,
  description: 'Bensin',
  depotId: 'depot-1',
  receiptUrl,
});

describe('ExpenseClaimService', () => {
  let ledger: FakeLedger;
  let claims: FakeClaims;
  let service: ExpenseClaimService;

  beforeEach(() => {
    ledger = new FakeLedger();
    claims = new FakeClaims();
    photos.exists.mockResolvedValue(true);
    ownership.franchiseOwnersOf.mockReset().mockResolvedValue(null);
    ownership.assistantOf.mockReset().mockResolvedValue(null);
    service = new ExpenseClaimService(claims, ledger, config, ownership, photos);
  });

  it('rejects a non-positive amount', async () => {
    await expect(service.submit(COURIER, input(0))).rejects.toBeInstanceOf(
      InvalidExpenseAmountError,
    );
  });

  // The threshold is 0 out of the box (see config.spec); this is the rule when head office raises it.
  it('auto-approves a claim under a raised threshold, and leaves the courier balance alone', async () => {
    const claim = await service.submit(COURIER, input(25000));
    expect(claim.status).toBe('APPROVED');
    expect(claim.reviewedBy).toBeNull();
    expect(claim.ledgerEntryId).toBeNull();
    expect(ledger.entries).toHaveLength(0);
    expect(await ledger.balanceFor(COURIER)).toBe(0);
  });

  // PPA-11: the receipt must now be an uploaded object, but once ANY image has been uploaded a
  // courier could file small claims all day, each a fresh upload, each auto-approved with no
  // human ever looking. Past a daily count the claim goes to a reviewer like any other.
  it('PPA-11: stops auto-approving after the daily limit; the next claim queues', async () => {
    for (let i = 0; i < AUTO_APPROVE_MAX_PER_DAY; i += 1) {
      const c = await service.submit(COURIER, input(10000));
      expect(c.status).toBe('APPROVED');
    }
    const over = await service.submit(COURIER, input(10000));
    expect(over.status).toBe('PENDING');
    expect(claims.rows.filter((r) => r.status === 'APPROVED')).toHaveLength(AUTO_APPROVE_MAX_PER_DAY);
  });

  it('PPA-11: the daily limit is per courier', async () => {
    for (let i = 0; i < AUTO_APPROVE_MAX_PER_DAY; i += 1) {
      await service.submit(COURIER, input(10000));
    }
    const other = await service.submit('00000000-0000-4000-8000-00000000c0c0', input(10000));
    expect(other.status).toBe('APPROVED');
  });

  // The create, approve and reject responses carry the receipt as an expiring link or null, never the stored key.
  describe('receipt link in the responses', () => {
    it('create: a signed link for a receipt, null without one; the stored key is never returned', async () => {
      const receipt = uploaded();
      const withReceipt = await service.submit(COURIER, input(25000, receipt));
      expect(withReceipt.receiptUrl).toBe('https://signed');
      expect(photos.signedUrl).toHaveBeenCalledWith(receipt);
      expect((await service.submit(COURIER, input(25000, null))).receiptUrl).toBeNull();
    });

    it('approve and reject: a signed link with a receipt, null without one', async () => {
      const queued = await service.submit(COURIER, input(200_000));
      expect((await service.approve(queued.id, REVIEWER)).receiptUrl).toBe('https://signed');
      const noReceipt = await service.submit(COURIER, input(200_000, null));
      expect((await service.approve(noReceipt.id, REVIEWER)).receiptUrl).toBeNull();

      const rejectWith = await service.submit(COURIER, input(200_000));
      expect((await service.reject(rejectWith.id, REVIEWER)).receiptUrl).toBe('https://signed');
      const rejectWithout = await service.submit(COURIER, input(200_000, null));
      expect((await service.reject(rejectWithout.id, REVIEWER)).receiptUrl).toBeNull();
    });
  });

  it('queues a claim with no receipt even when it is under the threshold (M20-15)', async () => {
    const claim = await service.submit(COURIER, input(25000, null));
    expect(claim.status).toBe('PENDING');
    expect(ledger.entries).toHaveLength(0);
  });

  it('treats a blank receipt url as no receipt (M20-15)', async () => {
    const claim = await service.submit(COURIER, input(25000, '   '));
    expect(claim.status).toBe('PENDING');
    expect(claim.receiptUrl).toBeNull();
    expect(ledger.entries).toHaveLength(0);
  });

  it('leaves a claim over the threshold pending with no ledger movement', async () => {
    const claim = await service.submit(COURIER, input(80000));
    expect(claim.status).toBe('PENDING');
    expect(ledger.entries).toHaveLength(0);
  });

  it('a zero threshold disables auto-approve', async () => {
    const strict = new ExpenseClaimService(claims, ledger, {
      expenseAutoApproveMaxIdr: () => 0,
    } as unknown as PayoutConfigService, ownership);
    const claim = await strict.submit(COURIER, input(1000));
    expect(claim.status).toBe('PENDING');
    expect(ledger.entries).toHaveLength(0);
  });

  /*
   * Owner decision 2026-12-30: an approved claim is paid in cash out of the depot's till. It used
   * to credit the courier's earnings balance too, which paid it a second time on withdrawal.
   */
  it('approving a pending claim marks it approved and never touches the courier ledger', async () => {
    const create = jest.spyOn(ledger, 'create');
    const find = jest.spyOn(ledger, 'findBySourceRef');
    const pending = await service.submit(COURIER, input(80000));
    const approved = await service.approve(pending.id, REVIEWER, 'ok');
    expect(approved.status).toBe('APPROVED');
    expect(approved.reviewedBy).toBe(REVIEWER);
    expect(approved.reviewNote).toBe('ok');
    expect(approved.reviewedAt).toBeInstanceOf(Date);
    expect(approved.ledgerEntryId).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
    expect(await ledger.balanceFor(COURIER)).toBe(0);
  });

  it('rejecting a pending claim moves no money', async () => {
    const pending = await service.submit(COURIER, input(80000));
    const rejected = await service.reject(pending.id, REVIEWER, 'no receipt');
    expect(rejected.status).toBe('REJECTED');
    expect(ledger.entries).toHaveLength(0);
  });

  it('cannot approve a claim that is not pending', async () => {
    const claim = await service.submit(COURIER, input(25000)); // auto-approved
    await expect(service.approve(claim.id, REVIEWER)).rejects.toBeInstanceOf(
      ExpenseClaimNotPendingError,
    );
  });

  it('throws for an unknown claim id', async () => {
    await expect(service.approve('nope', REVIEWER)).rejects.toBeInstanceOf(
      ExpenseClaimNotFoundError,
    );
  });

  it('cannot reject a claim that is not pending', async () => {
    const claim = await service.submit(COURIER, input(25000)); // auto-approved
    await expect(service.reject(claim.id, REVIEWER)).rejects.toBeInstanceOf(
      ExpenseClaimNotPendingError,
    );
  });

  it('paginates a courier own claims', async () => {
    await service.submit(COURIER, input(80000));
    await service.submit(COURIER, input(90000));
    const page = await service.listForCourier(COURIER, 1, 10);
    expect(page).toMatchObject({ page: 1, limit: 10, total: 2, totalPages: 1 });
    expect(page.items).toHaveLength(2);
  });

  it('searches depot claims filtered by status', async () => {
    const pending = await service.submit(COURIER, input(80000)); // PENDING
    await service.reject(pending.id, REVIEWER); // -> REJECTED
    await service.submit(COURIER, input(70000)); // PENDING

    const rejected = await service.searchForDepot('depot-1', 'REJECTED', 1, 10);
    expect(rejected.total).toBe(1);
    expect(rejected.items[0].status).toBe('REJECTED');

    // Null filters return everything for the depot.
    const all = await service.searchForDepot(null, null, 1, 10);
    expect(all.total).toBe(2);
  });

  /*
   * AUTHZ-A5. Approving a claim credits a courier's ledger — real money — and neither
   * approve nor reject ever looked at which depot the claim came from. `expenseApprove` is
   * held by depot leadership, so any of them could approve any depot's claims. The queue
   * they read is the other half: with no `depotId` filter it answered with every depot's
   * claims, which is where the ids come from.
   */
  /*
   * AUTHZ-B3 — the SUBMIT path, which AUTHZ-A5 left open.
   *
   * `depotId` off the request body decided two things: whose books the claim landed on,
   * and — through `expenseAutoApproveMaxIdr(depotId)` — the ceiling under which it credited
   * the courier's ledger with nobody in the loop. A courier could name any depot in the
   * network and file against whichever had the highest auto-approve threshold, on a route
   * whose sibling paths (`approve`, `reject`, the queue) had all been closed already.
   *
   * Remove the `assertDepotAccess` in `submit` and the first case below files the claim
   * instead of refusing.
   */
  describe('filing against another depot', () => {
    const courier = {
      sub: COURIER,
      role: Role.STAFF_DEPOT,
      depotId: 'depot-1',
      depotIds: ['depot-1'],
    } as unknown as AuthenticatedUser;

    it('refuses a claim aimed at a depot that is not the courier own', async () => {
      await expect(
        service.submit(COURIER, { ...input(25000), depotId: 'depot-lain' }, courier),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(claims.rows).toHaveLength(0);
      expect(ledger.entries).toHaveLength(0);
    });

    it('files against the token depot when the body names none', async () => {
      const claim = await service.submit(COURIER, { ...input(25000), depotId: null }, courier);
      expect(claim.depotId).toBe('depot-1');
    });

    it('still accepts the courier own depot', async () => {
      await expect(service.submit(COURIER, input(25000), courier)).resolves.toMatchObject({
        depotId: 'depot-1',
        status: 'APPROVED',
      });
    });
  });

  /*
   * The other half of the same route: `isAutoApproved` treats "a receipt is attached" as
   * proof enough to credit a ledger, and the only thing behind that was `!== null`. The
   * literal string `x` bought an auto-approval.
   *
   * This is a floor, not a verification — nothing here can fetch the receipt, and the
   * courier app cannot upload one at all (CA-4-21). Whether auto-approval should stand at
   * all until an upload path exists is an owner decision, recorded in the register.
   */
  /*
   * What counts as a receipt.
   *
   * `isAutoApproved` treats "a receipt is attached" as proof enough to credit a courier's
   * ledger with NO reviewer, and the only thing behind that was `receiptUrl !== null` — the
   * literal string `x` bought an auto-approval. Tightening it to "any http(s) URL" only
   * raised the bar to typing one.
   *
   * The bar is now WHERE the receipt came from: the object storage the courier app uploads
   * to. A courier cannot describe a receipt into existence; they have to photograph one.
   *
   * Widen `receiptIsOurs` back to a non-empty check and every case below flips.
   */
  describe('what counts as a receipt', () => {
    it.each([
      ['x'],
      ['receipt'],
      ['javascript:alert(1)'],
      ['ftp://host/r.jpg'],
      ['/uploads/r.jpg'],
      // An http(s) URL somebody typed. This is the one the previous fix still admitted.
      ['https://evil.example.com/r.jpg'],
      // Starts with the base but is a DIFFERENT bucket — the separator is load-bearing.
      [`${RECEIPT_BASE}-evil/r.jpg`],
    ])('does not auto-approve on %p', async (receiptUrl) => {
      const claim = await service.submit(COURIER, input(25000, receiptUrl));
      expect(claim.status).toBe('PENDING');
      expect(ledger.entries).toHaveLength(0);
    });

    it('auto-approves a receipt this platform stored', async () => {
      const receipt = uploaded();
      const claim = await service.submit(COURIER, input(25000, receipt));
      expect(claim.status).toBe('APPROVED');
      expect(photos.exists).toHaveBeenCalledWith(receipt);
    });

    /*
     * PYO-1. The prefix was still a string a courier could type, and reuse: `${base}/x`
     * was approved with no human as often as it was sent.
     */
    it('does not auto-approve a typed path, a reused receipt, or one storage cannot find', async () => {
      const typed = await service.submit(COURIER, input(25000, `${RECEIPT_BASE}/uploads/r.jpg`));
      expect(typed.status).toBe('PENDING');

      const receipt = uploaded();
      expect((await service.submit(COURIER, input(25000, receipt))).status).toBe('APPROVED');
      expect((await service.submit(COURIER, input(25000, receipt))).status).toBe('PENDING');

      photos.exists.mockResolvedValueOnce(false);
      expect((await service.submit(COURIER, input(25000))).status).toBe('PENDING');

      const blind = new ExpenseClaimService(claims, ledger, config, ownership);
      expect((await blind.submit(COURIER, input(25000))).status).toBe('PENDING');
      // One claim was approved out of the five, and that is the one counted as paid out.
      expect(claims.rows.filter((r) => r.status === 'APPROVED')).toHaveLength(1);
    });

    /*
     * PYO-5 (owner decision 2026-09-17). A manager approves up to the ceiling; above it the
     * claim waits for FINANCE, who may approve any amount. Rejecting is open to the manager.
     */
    it('holds a manager to the approval ceiling, and lets finance past it', async () => {
      const capped = new ExpenseClaimService(
        claims,
        ledger,
        { ...config, expenseManagerApproveMaxIdr: 500_000 } as unknown as PayoutConfigService, ownership,
        photos,
      );
      const manager = { sub: 'm-1', role: Role.MANAGER, depotId: 'depot-1' } as AuthenticatedUser;
      const finance = { sub: 'f-1', role: Role.FINANCE, depotId: null } as AuthenticatedUser;

      const big = await capped.submit(COURIER, input(750_000));
      await expect(capped.approve(big.id, 'm-1', undefined, manager)).rejects.toThrow('FINANCE');
      expect(ledger.entries).toHaveLength(0);
      await expect(capped.approve(big.id, 'f-1', undefined, finance)).resolves.toMatchObject({
        status: 'APPROVED',
      });

      const small = await capped.submit(COURIER, input(400_000));
      await expect(capped.approve(small.id, 'm-1', undefined, manager)).resolves.toMatchObject({
        status: 'APPROVED',
      });
      const rejected = await capped.submit(COURIER, input(900_000));
      await expect(capped.reject(rejected.id, 'm-1', 'no', manager)).resolves.toMatchObject({
        status: 'REJECTED',
      });
    });

    // The check used to be the literal MANAGER, so a custom role granted the capability approved any
    // amount. A franchise owner is excused from it (owner, 2026-12-29): the claim is paid out of the
    // depot they own, and only at that depot.
    it('holds a custom approver to the same ceiling, and not the owner of the depot', async () => {
      const capped = new ExpenseClaimService(
        claims,
        ledger,
        { ...config, expenseManagerApproveMaxIdr: 500_000 } as unknown as PayoutConfigService, ownership,
        photos,
      );
      const owner = {
        sub: 'o-1',
        role: Role.FRANCHISE_OWNER,
        depotIds: ['depot-1'],
      } as unknown as AuthenticatedUser;
      const custom = {
        sub: 'c-9',
        role: 'C_kasir',
        depotIds: ['depot-1'],
      } as unknown as AuthenticatedUser;

      const big = await capped.submit(COURIER, input(750_000));
      await expect(capped.approve(big.id, 'c-9', undefined, custom)).rejects.toThrow('FINANCE');
      const elsewhere = { ...owner, depotIds: ['depot-2'] } as unknown as AuthenticatedUser;
      await expect(capped.approve(big.id, 'o-1', undefined, elsewhere)).rejects.toThrow('tanggung jawabnya');
      expect(ledger.entries).toHaveLength(0);
      await expect(capped.approve(big.id, 'o-1', undefined, owner)).resolves.toMatchObject({
        status: 'APPROVED',
      });

      const small = await capped.submit(COURIER, input(400_000));
      await expect(capped.approve(small.id, 'c-9', undefined, custom)).resolves.toMatchObject({
        status: 'APPROVED',
      });
      // Rejecting stays open to them at any amount.
      const rejected = await capped.submit(COURIER, input(900_000));
      await expect(capped.reject(rejected.id, 'o-1', 'no', owner)).resolves.toMatchObject({
        status: 'REJECTED',
      });
    });

    /*
     * PYO-4. Two reviewers at once: the one who loses is told so and changes nothing.
     */
    it('lets only one decision win', async () => {
      const pending = await service.submit(COURIER, input(80000));
      await service.reject(pending.id, REVIEWER, 'no');
      await expect(
        (service as unknown as { approveClaim: (c: unknown, r: string, n: null) => Promise<unknown> })
          .approveClaim(pending, REVIEWER, null),
      ).rejects.toBeInstanceOf(ExpenseClaimNotPendingError);
      expect((await claims.findById(pending.id))?.status).toBe('REJECTED');
      await expect(
        claims.markReviewed(pending.id, { status: 'REJECTED', reviewedBy: 'x', reviewNote: null }),
      ).resolves.toBeNull();
    });

    // An unconfigured deployment cannot tell a real receipt from a typed one, and the safe
    // reading of "I cannot tell" is a claim that waits for a human.
    it('turns auto-approval OFF entirely when no receipt base is configured', async () => {
      const unset = new ExpenseClaimService(claims, ledger, {
        expenseAutoApproveMaxIdr: () => 50000,
        receiptStorageBaseUrl: '',
      } as unknown as PayoutConfigService, ownership);
      const claim = await unset.submit(COURIER, input(25000));
      expect(claim.status).toBe('PENDING');
      expect(ledger.entries).toHaveLength(0);
    });
  });

  describe('reviewing another depot claim', () => {
    const outsider = {
      sub: REVIEWER,
      role: Role.KEPALA_DEPOT,
      depotId: 'depot-lain',
      depotIds: ['depot-lain'],
    } as unknown as AuthenticatedUser;
    const insider = {
      sub: REVIEWER,
      role: Role.KEPALA_DEPOT,
      depotId: 'depot-1',
      depotIds: ['depot-1'],
    } as unknown as AuthenticatedUser;

    const pendingClaim = async () => service.submit(COURIER, input(200_000));

    it('refuses approve and reject, and moves no money', async () => {
      const claim = await pendingClaim();
      await expect(service.approve(claim.id, REVIEWER, 'ok', outsider)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(service.reject(claim.id, REVIEWER, 'no', outsider)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(ledger.entries).toHaveLength(0);
      expect(claims.rows[0].status).toBe('PENDING');
    });

    it('still lets the claim own depot approve it', async () => {
      const claim = await pendingClaim();
      await expect(service.approve(claim.id, REVIEWER, 'ok', insider)).resolves.toMatchObject({
        status: 'APPROVED',
      });
      expect(ledger.entries).toHaveLength(0);
    });

    // An unfiltered queue is how a reviewer learns another depot's claim ids in the first
    // place. Asked for "all depots", a depot-scoped reviewer gets their own.
    it('narrows an unfiltered queue to the reviewer own depots', async () => {
      await service.submit(COURIER, input(200_000));
      await service.submit(COURIER, { ...input(200_000), depotId: 'depot-lain' });

      const mine = await service.searchForDepot(null, null, 1, 20, insider);
      expect(mine.items.map((c) => c.depotId)).toEqual(['depot-1']);

      // ...and an unscoped reviewer (finance/HQ) still sees the network.
      const all = await service.searchForDepot(null, null, 1, 20);
      expect(all.items).toHaveLength(2);
    });

    it('refuses a depot filter that is not the reviewer own', async () => {
      await expect(
        service.searchForDepot('depot-lain', null, 1, 20, insider),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  /*
   * CA-2-59: the two payout-side cost lines of a depot's month, read together.
   *
   * Together because the caller wants them together — a BFF that asks twice for one screen
   * is two chances to render half a P&L — and a depot with nothing recorded reads as zero,
   * which is honest here: these are sums over rows that either exist or do not.
   */
  describe('costsByDepot (CA-2-59)', () => {
    it('answers one row per depot asked for, zero where nothing is recorded', async () => {
      const from = new Date('2026-06-30T17:00:00.000Z');
      const to = new Date('2026-07-31T17:00:00.000Z');
      jest
        .spyOn(ledger, 'commissionByDepot')
        .mockResolvedValue(new Map([['dep-1', 250_000]]));
      jest
        .spyOn(claims, 'approvedTotalByDepot')
        .mockResolvedValue(new Map([['dep-1', 50_000]]));

      const out = await service.costsByDepot(['dep-1', 'dep-2'], from, to);

      expect(out).toEqual([
        { depotId: 'dep-1', commissionIdr: 250_000, expenseClaimIdr: 50_000 },
        { depotId: 'dep-2', commissionIdr: 0, expenseClaimIdr: 0 },
      ]);
      expect(ledger.commissionByDepot).toHaveBeenCalledWith(['dep-1', 'dep-2'], from, to);
      expect(claims.approvedTotalByDepot).toHaveBeenCalledWith(['dep-1', 'dep-2'], from, to);
    });
  });

  /*
   * Owner decision 2026-12-30. An approved claim is paid in cash out of the depot's till, and at a
   * franchise depot that till is the franchise owner's. So there the claim is decided, approved OR
   * rejected, by the depot's own owner; head office does not decide it. A super admin stays as the
   * fallback, and a company depot is unchanged.
   */
  describe('a franchise depot is decided by its owner', () => {
    const OWNER = 'owner-of-depot-1';
    const as = (role: string, sub = REVIEWER) =>
      ({ sub, role, depotId: 'depot-1', depotIds: ['depot-1'] }) as unknown as AuthenticatedUser;
    const pending = () => service.submit(COURIER, input(200_000));

    beforeEach(() => ownership.franchiseOwnersOf.mockResolvedValue([OWNER]));

    it.each([['MANAGER'], ['FINANCE'], ['KEPALA_DEPOT'], ['C_custom_approver']])(
      'refuses %s to approve or to reject, and the claim stays pending',
      async (role) => {
        const claim = await pending();
        await expect(service.approve(claim.id, REVIEWER, 'ok', as(role))).rejects.toThrow(
          'Klaim di depot waralaba diputuskan oleh pemilik waralabanya.',
        );
        await expect(service.reject(claim.id, REVIEWER, 'no', as(role))).rejects.toBeInstanceOf(
          ForbiddenException,
        );
        expect((await claims.findById(claim.id))?.status).toBe('PENDING');
        expect(ownership.franchiseOwnersOf).toHaveBeenCalledWith('depot-1');
      },
    );

    it('lets the owner of that depot approve one claim and reject another', async () => {
      const owner = as('FRANCHISE_OWNER', OWNER);
      const first = await pending();
      await expect(service.approve(first.id, OWNER, 'ok', owner)).resolves.toMatchObject({
        status: 'APPROVED',
        reviewedBy: OWNER,
      });
      const second = await pending();
      await expect(service.reject(second.id, OWNER, 'no', owner)).resolves.toMatchObject({
        status: 'REJECTED',
      });
    });

    // Matched against the depot's recorded owners, not against the role: owning another depot
    // gives no say here, whatever set of depots the token was resolved to.
    it('refuses a franchise owner who is not an owner of this depot', async () => {
      const claim = await pending();
      await expect(
        service.approve(claim.id, 'other-owner', 'ok', as('FRANCHISE_OWNER', 'other-owner')),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect((await claims.findById(claim.id))?.status).toBe('PENDING');
    });

    it('lets one of several owners decide', async () => {
      ownership.franchiseOwnersOf.mockResolvedValue(['somebody-else', OWNER]);
      const claim = await pending();
      await expect(
        service.approve(claim.id, OWNER, 'ok', as('FRANCHISE_OWNER', OWNER)),
      ).resolves.toMatchObject({ status: 'APPROVED' });
    });

    it('keeps a super admin as the fallback, without asking whose the depot is', async () => {
      const claim = await pending();
      await expect(service.approve(claim.id, 'sa', 'ok', as('SUPER_ADMIN', 'sa'))).resolves.toMatchObject({
        status: 'APPROVED',
      });
      expect(ownership.franchiseOwnersOf).not.toHaveBeenCalled();
    });

    it('a franchise depot with no owner recorded is decided by nobody but a super admin', async () => {
      ownership.franchiseOwnersOf.mockResolvedValue([]);
      const claim = await pending();
      await expect(service.approve(claim.id, REVIEWER, 'ok', as('MANAGER'))).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(
        service.approve(claim.id, OWNER, 'ok', as('FRANCHISE_OWNER', OWNER)),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.reject(claim.id, REVIEWER, 'no', as('MANAGER'))).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect((await claims.findById(claim.id))?.status).toBe('PENDING');
      await expect(service.reject(claim.id, 'sa', 'no', as('SUPER_ADMIN', 'sa'))).resolves.toMatchObject({
        status: 'REJECTED',
        reviewedBy: 'sa',
      });
    });

    /*
     * The automatic path decides with no person at all. Where head office has raised the
     * threshold above 0, a claim at a franchise depot still waits for its owner, and so does
     * one filed while depot-service cannot say whose the depot is: the claim is filed either
     * way, it is only not approved by itself.
     */
    it('never auto-approves at a franchise depot, and files the claim for a person instead', async () => {
      const told = { submitted: jest.fn(async () => undefined), decided: jest.fn(async () => undefined) };
      const withAlert = new ExpenseClaimService(claims, ledger, config, ownership, photos, told);
      const claim = await withAlert.submit(COURIER, input(25000));
      expect(claim.status).toBe('PENDING');
      expect(told.submitted).toHaveBeenCalledWith(expect.objectContaining({ claimId: claim.id }));

      ownership.franchiseOwnersOf.mockRejectedValue(new ServiceUnavailableException('x'));
      const unsure = await withAlert.submit(COURIER, input(25000));
      expect(unsure.status).toBe('PENDING');

      // A company depot under the same threshold is approved by itself, as before.
      ownership.franchiseOwnersOf.mockResolvedValue(null);
      expect((await withAlert.submit(COURIER, input(25000))).status).toBe('APPROVED');
    });

    // A lookup that failed is not "company depot": that reading would hand a franchise owner's
    // money to head office exactly when the system cannot tell whose it is.
    it('refuses everybody but a super admin while depot-service cannot say whose the depot is', async () => {
      ownership.franchiseOwnersOf.mockRejectedValue(new ServiceUnavailableException('x'));
      const claim = await pending();
      for (const reviewer of [as('MANAGER'), as('FINANCE'), as('FRANCHISE_OWNER', OWNER)]) {
        await expect(service.approve(claim.id, reviewer.sub, 'ok', reviewer)).rejects.toBeInstanceOf(
          ServiceUnavailableException,
        );
        await expect(service.reject(claim.id, reviewer.sub, 'no', reviewer)).rejects.toBeInstanceOf(
          ServiceUnavailableException,
        );
      }
      expect((await claims.findById(claim.id))?.status).toBe('PENDING');
    });

    it('leaves a company depot to head office, as before', async () => {
      ownership.franchiseOwnersOf.mockResolvedValue(null);
      const claim = await pending();
      await expect(service.approve(claim.id, REVIEWER, 'ok', as('MANAGER'))).resolves.toMatchObject({
        status: 'APPROVED',
      });
      const other = await pending();
      await expect(service.reject(other.id, REVIEWER, 'no', as('FINANCE'))).resolves.toMatchObject({
        status: 'REJECTED',
      });
    });

    it('asks nobody for a claim of no depot, nor when the service itself decides', async () => {
      const noDepot = await claims.create({
        courierId: COURIER,
        depotId: null,
        category: 'FUEL',
        amount: 10_000,
        description: 'Bensin',
        status: 'PENDING',
      });
      await expect(service.approve(noDepot.id, REVIEWER, 'ok', as('FINANCE'))).resolves.toMatchObject({
        status: 'APPROVED',
      });
      const claim = await pending();
      await expect(service.approve(claim.id, REVIEWER)).resolves.toMatchObject({ status: 'APPROVED' });
      expect(ownership.franchiseOwnersOf).not.toHaveBeenCalled();
    });
  });

  /*
   * Owner decision 2027-01-01. At a company depot the claim is decided by the depot's assistant
   * supervisor alone, up to a small ceiling. Above it, and while they are away, a super admin.
   */
  describe('a company depot is decided by its assistant supervisor', () => {
    const ASV = 'asv-of-depot-1';
    const as = (role: string, sub = REVIEWER) =>
      ({ sub, role, depotId: null, depotIds: ['depot-1'] }) as unknown as AuthenticatedUser;
    const asv = as('ASSISTANT_SUPERVISOR', ASV);
    let capped: ExpenseClaimService;

    beforeEach(() => {
      ownership.assistantOf.mockResolvedValue(ASV);
      capped = new ExpenseClaimService(
        claims,
        ledger,
        {
          expenseAutoApproveMaxIdr: () => 0,
          receiptStorageBaseUrl: RECEIPT_BASE,
          expenseManagerApproveMaxIdr: 500_000,
          expenseAssistantApproveMaxIdr: 50_000,
        } as unknown as PayoutConfigService,
        ownership,
        photos,
      );
    });

    it('approves up to the ceiling and not a rupiah above it', async () => {
      const fits = await capped.submit(COURIER, input(50_000));
      await expect(capped.approve(fits.id, ASV, 'ok', asv)).resolves.toMatchObject({ status: 'APPROVED', reviewedBy: ASV });
      const over = await capped.submit(COURIER, input(50_001));
      await expect(capped.approve(over.id, ASV, 'ok', asv)).rejects.toThrow('super admin');
      expect((await claims.findById(over.id))?.status).toBe('PENDING');
      await expect(capped.approve(over.id, 'sa', 'ok', as('SUPER_ADMIN', 'sa'))).resolves.toMatchObject({ status: 'APPROVED' });
    });

    // The record names a person, and their role can change under it.
    it.each([['MANAGER'], ['FINANCE']])('holds the recorded assistant to that ceiling as %s too', async (role) => {
      const over = await capped.submit(COURIER, input(50_001));
      await expect(capped.approve(over.id, ASV, 'ok', as(role, ASV))).rejects.toThrow('super admin');
      const fits = await capped.submit(COURIER, input(50_000));
      await expect(capped.approve(fits.id, ASV, 'ok', as(role, ASV))).resolves.toMatchObject({ status: 'APPROVED' });
      expect(ownership.assistantOf).toHaveBeenCalledWith('depot-1');
    });

    it('says in the notice whether the amount is above what the assistant may approve', async () => {
      const told = { submitted: jest.fn(async () => undefined), decided: jest.fn(async () => undefined) };
      const withAlert = new ExpenseClaimService(
        claims,
        ledger,
        { expenseAutoApproveMaxIdr: () => 0, expenseAssistantApproveMaxIdr: 50_000, receiptStorageBaseUrl: RECEIPT_BASE } as unknown as PayoutConfigService,
        ownership,
        photos,
        told,
      );
      await withAlert.submit(COURIER, input(50_000));
      expect(told.submitted).toHaveBeenLastCalledWith(expect.objectContaining({ aboveAssistant: false }));
      await withAlert.submit(COURIER, input(50_001));
      expect(told.submitted).toHaveBeenLastCalledWith(expect.objectContaining({ aboveAssistant: true }));
    });

    it('tells the courier what was decided, and nobody twice when the claim was already decided', async () => {
      const told = { submitted: jest.fn(async () => undefined), decided: jest.fn(async () => undefined) };
      const withAlert = new ExpenseClaimService(
        claims,
        ledger,
        { expenseAutoApproveMaxIdr: () => 0, expenseAssistantApproveMaxIdr: 50_000, receiptStorageBaseUrl: RECEIPT_BASE } as unknown as PayoutConfigService,
        ownership,
        photos,
        told,
      );
      const yes = await withAlert.submit(COURIER, input(20_000));
      await withAlert.approve(yes.id, ASV, undefined, asv);
      expect(told.decided).toHaveBeenLastCalledWith(
        expect.objectContaining({ claimId: yes.id, courierId: COURIER, amount: 20_000, approved: true }),
      );
      const no = await withAlert.submit(COURIER, input(30_000));
      await withAlert.reject(no.id, ASV, 'struk buram', asv);
      expect(told.decided).toHaveBeenLastCalledWith(
        expect.objectContaining({ claimId: no.id, approved: false, reason: 'struk buram' }),
      );
      await expect(withAlert.reject(no.id, ASV, 'lagi', asv)).rejects.toThrow();
      expect(told.decided).toHaveBeenCalledTimes(2);
    });

    it('may reject at any amount', async () => {
      const claim = await capped.submit(COURIER, input(200_000));
      await expect(capped.reject(claim.id, ASV, 'bon tidak jelas', asv)).resolves.toMatchObject({ status: 'REJECTED' });
    });

    it.each([['MANAGER'], ['FINANCE'], ['ASSISTANT_SUPERVISOR'], ['C_custom_approver']])(
      'refuses %s who is not that assistant, at any amount, to approve or to reject',
      async (role) => {
        for (const amount of [10_000, 200_000]) {
          const claim = await capped.submit(COURIER, input(amount));
          await expect(capped.approve(claim.id, REVIEWER, 'ok', as(role))).rejects.toThrow(
            'Klaim ini diputuskan oleh asisten supervisor depotnya.',
          );
          await expect(capped.reject(claim.id, REVIEWER, 'no', as(role))).rejects.toBeInstanceOf(ForbiddenException);
          expect((await claims.findById(claim.id))?.status).toBe('PENDING');
        }
      },
    );

    it('gives no say at a franchise depot, whoever is recorded as its assistant', async () => {
      ownership.franchiseOwnersOf.mockResolvedValue(['owner-1']);
      const claim = await capped.submit(COURIER, input(10_000));
      await expect(capped.approve(claim.id, ASV, 'ok', asv)).rejects.toThrow('pemilik waralabanya');
    });

    it('decides nothing while depot-service cannot name the assistant', async () => {
      ownership.assistantOf.mockRejectedValue(new ServiceUnavailableException('x'));
      const claim = await capped.submit(COURIER, input(10_000));
      for (const who of [asv, as('MANAGER')]) {
        await expect(capped.approve(claim.id, who.sub, 'ok', who)).rejects.toBeInstanceOf(ServiceUnavailableException);
      }
      expect((await claims.findById(claim.id))?.status).toBe('PENDING');
    });
  });

  /*
   * The depot cash book's "Keluar". A claim counts on the day it was APPROVED (that is when the
   * cash left the till), at the depot it was filed against, and the window is half-open so a
   * claim approved on the stroke of midnight belongs to exactly one day.
   */
  describe('approvedForDepot (cash book)', () => {
    const from = new Date('2026-12-29T17:00:00.000Z');
    const to = new Date('2026-12-30T17:00:00.000Z');
    const approvedAt = async (reviewedAt: Date, over: Partial<CreateExpenseClaimData> = {}) =>
      claims.create({
        courierId: COURIER,
        depotId: 'depot-1',
        category: 'FUEL',
        amount: 40000,
        description: 'Bensin',
        status: 'APPROVED',
        reviewedBy: REVIEWER,
        reviewedAt,
        ...over,
      });

    it('answers the depot claims approved in the window, oldest first, in whole rupiah', async () => {
      const late = await approvedAt(new Date('2026-12-30T09:00:00.000Z'), {
        category: 'OTHER',
        amount: 20000.4,
        description: 'Tambal ban',
      });
      const early = await approvedAt(from);
      expect(await service.approvedForDepot('depot-1', from, to)).toEqual([
        {
          id: early.id,
          category: 'FUEL',
          amountIdr: 40000,
          description: 'Bensin',
          reviewedAt: '2026-12-29T17:00:00.000Z',
          courierId: COURIER,
          reviewedBy: REVIEWER,
        },
        {
          id: late.id,
          category: 'OTHER',
          amountIdr: 20000,
          description: 'Tambal ban',
          reviewedAt: '2026-12-30T09:00:00.000Z',
          courierId: COURIER,
          reviewedBy: REVIEWER,
        },
      ]);
    });

    it('leaves out the end of the window, other depots, and claims that are not approved', async () => {
      await approvedAt(to);
      await approvedAt(new Date(from.getTime() - 1));
      await approvedAt(new Date('2026-12-30T01:00:00.000Z'), { depotId: 'depot-lain' });
      await approvedAt(new Date('2026-12-30T01:00:00.000Z'), { status: 'REJECTED' });
      await approvedAt(new Date('2026-12-30T01:00:00.000Z'), { status: 'PENDING' });
      expect(await service.approvedForDepot('depot-1', from, to)).toEqual([]);
    });

    it('counts a claim the moment a reviewer approves it', async () => {
      const pending = await service.submit(COURIER, input(80000));
      await service.approve(pending.id, REVIEWER);
      const now = Date.now();
      const out = await service.approvedForDepot('depot-1', new Date(now - 60_000), new Date(now + 60_000));
      expect(out).toMatchObject([{ id: pending.id, category: 'FUEL', amountIdr: 80000 }]);
    });
  });

  // The closing report's "still waiting": a request nobody decided is not money out yet.
  describe('pendingForDepot (closing report)', () => {
    const filed = (over: Partial<CreateExpenseClaimData> = {}) =>
      claims.create({
        courierId: COURIER,
        depotId: 'depot-1',
        category: 'OTHER',
        amount: 9000.4,
        description: 'Plastik',
        status: 'PENDING',
        ...over,
      });

    it('answers the depot claims still waiting, in whole rupiah, with who asked and when', async () => {
      const waiting = await filed();
      await filed({ status: 'APPROVED', reviewedBy: REVIEWER, reviewedAt: new Date() });
      await filed({ status: 'REJECTED', reviewedBy: REVIEWER, reviewedAt: new Date() });
      await filed({ depotId: 'depot-lain' });
      expect(await service.pendingForDepot('depot-1')).toEqual({
        items: [
          {
            id: waiting.id,
            category: 'OTHER',
            amountIdr: 9000,
            description: 'Plastik',
            courierId: COURIER,
            createdAt: waiting.createdAt.toISOString(),
          },
        ],
        truncated: false,
      });
    });

    it('answers nothing for a depot with no open claim', async () => {
      expect(await service.pendingForDepot('depot-1')).toEqual({ items: [], truncated: false });
    });

    // A cut list must say so: read as the whole of it, today's request would look approved or absent.
    it('lists the oldest up to the cap and says when more are waiting', async () => {
      const cap = ExpenseClaimService.PENDING_CAP;
      for (let i = 0; i < cap; i += 1) await filed();
      expect((await service.pendingForDepot('depot-1')).truncated).toBe(false);
      await filed();
      const out = await service.pendingForDepot('depot-1');
      expect(out.truncated).toBe(true);
      expect(out.items).toHaveLength(cap);
    });
  });
});
