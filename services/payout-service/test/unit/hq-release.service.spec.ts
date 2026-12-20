import { randomUUID } from 'node:crypto';

import { HqReleaseService } from '../../src/application/services/hq-release.service';
import { PayoutService } from '../../src/application/services/payout.service';
import type {
  CreateReleaseRequestData,
  ReleaseRequestRecord,
  ReleaseRequestRepository,
} from '../../src/application/ports/release-request.repository';

/*
 * PYO-2, owner decision 2026-09-17 — maker-checker.
 *
 * One FINANCE account used to release any owner's whole balance to a destination it typed,
 * alone and irreversibly. The request and the approval are two people now, and nothing
 * leaves a balance until the second one acts.
 */
class FakeRequests implements ReleaseRequestRepository {
  rows: ReleaseRequestRecord[] = [];

  async create(data: CreateReleaseRequestData): Promise<ReleaseRequestRecord | null> {
    // Mirrors the partial unique index: one PENDING request per owner.
    const open = this.rows.find(
      (r) => r.franchiseOwnerId === data.franchiseOwnerId && r.status === 'PENDING',
    );
    if (open) return null;
    const row: ReleaseRequestRecord = {
      id: `req-${this.rows.length}`,
      ...data,
      status: 'PENDING',
      decidedBy: null,
      decidedAt: null,
      reason: null,
      withdrawalId: null,
      createdAt: new Date(),
    };
    this.rows.push(row);
    return row;
  }

  async findById(id: string): Promise<ReleaseRequestRecord | null> {
    return this.rows.find((r) => r.id === id) ?? null;
  }

  async listByStatus(status: ReleaseRequestRecord['status']): Promise<ReleaseRequestRecord[]> {
    return this.rows.filter((r) => r.status === status);
  }

  async decide(
    id: string,
    data: { status: 'APPROVED' | 'REJECTED'; decidedBy: string; reason: string | null },
  ): Promise<ReleaseRequestRecord | null> {
    const row = this.rows.find((r) => r.id === id);
    if (!row || row.status !== 'PENDING') return null;
    Object.assign(row, data, { decidedAt: new Date() });
    return row;
  }

  async attachWithdrawal(id: string, withdrawalId: string): Promise<ReleaseRequestRecord> {
    const row = this.rows.find((r) => r.id === id)!;
    row.withdrawalId = withdrawalId;
    return row;
  }

  async reopen(id: string): Promise<void> {
    const row = this.rows.find((r) => r.id === id)!;
    if (row.status === 'APPROVED' && !row.withdrawalId) {
      Object.assign(row, { status: 'PENDING', decidedBy: null, decidedAt: null, reason: null });
    }
  }
}

const OWNER = 'owner-1';
const FINANCE = 'finance-1';
const DIRECTOR = 'direktur-1';
const CONFIG = { minWithdrawalIdr: 50_000 } as never;

describe('HqReleaseService with franchise payouts closed (HD-23)', () => {
  beforeEach(() => {
    PayoutService.ledgerPayoutOpen = false;
  });
  it('refuses to queue or approve a release: royalty is collected by the monthly bill', async () => {
    const svc = new HqReleaseService({} as never, {} as never, {} as never, {} as never);
    await expect(svc.request('o', undefined, 'u')).rejects.toMatchObject({ code: 'PAYOUT_BY_PARTNER_BILL' });
    await expect(svc.approve('r', 'u')).rejects.toMatchObject({ status: 409 });
  });

  it('still lets HQ reject a request filed before the switch, so it can be closed', async () => {
    const pending = { id: 'r', status: 'PENDING', requestedBy: 'maker' };
    const requests = {
      findById: jest.fn().mockResolvedValue(pending),
      decide: jest.fn().mockResolvedValue({ ...pending, status: 'REJECTED', reason: 'Tagihan royalti' }),
    };
    const svc = new HqReleaseService(requests as never, {} as never, {} as never, {} as never);
    await expect(svc.reject('r', 'checker', ' Tagihan royalti ')).resolves.toMatchObject({ status: 'REJECTED' });
    expect(requests.decide).toHaveBeenCalledWith('r', { status: 'REJECTED', decidedBy: 'checker', reason: 'Tagihan royalti' });
  });
});

beforeEach(() => {
  PayoutService.ledgerPayoutOpen = true;
});
afterAll(() => {
  PayoutService.ledgerPayoutOpen = false;
});

describe('HqReleaseService', () => {
  let requests: FakeRequests;
  let releaseForOwner: jest.Mock;
  let service: HqReleaseService;

  beforeEach(() => {
    requests = new FakeRequests();
    releaseForOwner = jest.fn().mockResolvedValue({ id: 'wd-1' });
    service = new HqReleaseService(
      requests,
      { balanceFor: jest.fn(async () => 250_000) } as never,
      { releaseForOwner } as unknown as PayoutService,
      CONFIG,
    );
  });

  // `requestedBy` is a FINANCE or HQ account, not a franchise owner, so the screen's list of
  // owners could never name it and printed "#3f2a9c1e".
  describe('listPending names who filed each request', () => {
    const build = (resolver?: (ids: string[]) => Promise<Map<string, string>>) =>
      new HqReleaseService(
        requests,
        { balanceFor: jest.fn(async () => 250_000) } as never,
        { releaseForOwner } as unknown as PayoutService,
        CONFIG,
        resolver,
      );

    it('carries the requester by name, and null when auth-service cannot name them', async () => {
      const budi = randomUUID();
      const stranger = randomUUID();
      const asked: string[][] = [];
      const named = build(async (ids) => {
        asked.push(ids);
        return new Map([[budi, 'Budi Fiktif']]);
      });
      await named.request('owner-1', undefined, budi);
      await named.request('owner-2', undefined, stranger);
      await named.request('owner-3', undefined, FINANCE);

      const rows = await named.listPending();

      expect(rows.map((r) => r.requestedByName)).toEqual(['Budi Fiktif', null, null]);
      // Only account ids go to auth-service: one non-UUID would make it refuse the batch.
      expect(asked).toEqual([[budi, stranger]]);
    });

    it('lists the queue with no names when no resolver is wired', async () => {
      const bare = build();
      await bare.request('owner-1', undefined, randomUUID());
      expect((await bare.listPending())[0].requestedByName).toBeNull();
    });
  });

  // Owner decision 2026-10-14: the floor is Rp50.000. It used to be enforced only when the
  // approver pressed the button, so FINANCE queued a request the director could not pay and
  // the error landed on the wrong person, a day later.
  it('refuses a request below the withdrawal minimum, before anything is queued', async () => {
    const small = new HqReleaseService(
      requests,
      { balanceFor: jest.fn(async () => 49_999) } as never,
      { releaseForOwner } as unknown as PayoutService,
      CONFIG,
    );
    await expect(small.request(OWNER, undefined, FINANCE)).rejects.toThrow(/50\.000|minimum/i);
    expect(await small.listPending()).toHaveLength(0);

    const exact = new HqReleaseService(
      requests,
      { balanceFor: jest.fn(async () => 50_000) } as never,
      { releaseForOwner } as unknown as PayoutService,
      CONFIG,
    );
    await expect(exact.request(OWNER, undefined, FINANCE)).resolves.toMatchObject({
      amountAtRequest: 50_000,
    });
  });

  it('records a request with the balance it was raised against, and moves nothing', async () => {
    const created = await service.request(OWNER, ' BCA ···· 4821 ', FINANCE);
    expect(created).toMatchObject({
      franchiseOwnerId: OWNER,
      bankAccountRef: 'BCA ···· 4821',
      amountAtRequest: 250_000,
      requestedBy: FINANCE,
      status: 'PENDING',
    });
    expect(releaseForOwner).not.toHaveBeenCalled();
    expect(await service.listPending()).toHaveLength(1);
  });

  it('refuses a second request for the same owner, and a balance of nothing', async () => {
    await service.request(OWNER, undefined, FINANCE);
    await expect(service.request(OWNER, undefined, FINANCE)).rejects.toThrow(/sudah diajukan/);

    const broke = new HqReleaseService(
      new FakeRequests(),
      { balanceFor: jest.fn(async () => 0) } as never,
      { releaseForOwner } as unknown as PayoutService,
      CONFIG,
    );
    await expect(broke.request(OWNER, undefined, FINANCE)).rejects.toThrow();
  });

  it('pays only on approval, by somebody other than the requester', async () => {
    const req = await service.request(OWNER, 'BCA ···· 4821', FINANCE);

    await expect(service.approve(req.id, FINANCE)).rejects.toThrow(/sendiri/);
    expect(releaseForOwner).not.toHaveBeenCalled();

    const approved = await service.approve(req.id, DIRECTOR);
    // PYO-3: the release reads the owner's verified account; the request carries no
    // destination of its own any more.
    expect(releaseForOwner).toHaveBeenCalledWith(OWNER);
    expect(approved).toMatchObject({
      status: 'APPROVED',
      decidedBy: DIRECTOR,
      withdrawalId: 'wd-1',
    });

    // Decided once: the second approver changes nothing and pays nothing twice.
    await expect(service.approve(req.id, 'super-1')).rejects.toThrow(/sudah diputuskan/);
    expect(releaseForOwner).toHaveBeenCalledTimes(1);
  });

  it('puts an approval back to pending when the release itself fails', async () => {
    const req = await service.request(OWNER, undefined, FINANCE);
    releaseForOwner.mockRejectedValueOnce(new Error('ledger down'));

    await expect(service.approve(req.id, DIRECTOR)).rejects.toThrow('ledger down');
    expect((await requests.findById(req.id))?.status).toBe('PENDING');

    await expect(service.approve(req.id, DIRECTOR)).resolves.toMatchObject({ status: 'APPROVED' });
  });

  // The race the WHERE clause exists for: the row is still PENDING when we read it and
  // decided by the time we write. Whoever loses moves no money and is told so.
  it('loses a decision race cleanly, on both approve and reject', async () => {
    const req = await service.request(OWNER, undefined, FINANCE);
    jest.spyOn(requests, 'decide').mockResolvedValue(null);
    await expect(service.approve(req.id, DIRECTOR)).rejects.toThrow(/sudah diputuskan/);
    await expect(service.reject(req.id, DIRECTOR, null)).rejects.toThrow(/sudah diputuskan/);
    expect(releaseForOwner).not.toHaveBeenCalled();
  });

  it('rejects with a reason, by somebody other than the requester, and moves nothing', async () => {
    const req = await service.request(OWNER, undefined, FINANCE);
    await expect(service.reject(req.id, FINANCE, 'salah')).rejects.toThrow(/sendiri/);
    const rejected = await service.reject(req.id, DIRECTOR, '  rekening salah  ');
    expect(rejected).toMatchObject({ status: 'REJECTED', decidedBy: DIRECTOR, reason: 'rekening salah' });
    expect(releaseForOwner).not.toHaveBeenCalled();
    await expect(service.reject(req.id, DIRECTOR, null)).rejects.toThrow(/sudah diputuskan/);
    await expect(service.approve('nope', DIRECTOR)).rejects.toThrow(/tidak ditemukan/);
  });
});
