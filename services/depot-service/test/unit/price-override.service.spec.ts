import { PriceOverrideService } from '../../src/application/services/price-override.service';
import { PricingService, CreateRuleInput } from '../../src/application/services/pricing.service';
import { DraftSource } from '../../src/domain/draft-source';
import { PricingAdjustType } from '../../src/domain/pricing-rule';
import { PriceOverrideStatus } from '../../src/domain/price-override-proposal';
import {
  AiSuggestionReusedError,
  DepotNotFoundError,
  PriceOverrideProposalDecidedError,
  PriceOverrideProposalNotFoundError,
  PriceOverrideSelfApprovalError,
} from '../../src/domain/errors';
import { DepotConfigService } from '../../src/config/depot-config.service';
import {
  CreatePriceOverrideProposalData,
  ListProposalsFilter,
  PriceOverrideProposalRepository,
  UpdatePriceOverrideProposalData,
} from '../../src/application/ports/price-override-proposal.repository';
import { PriceOverrideProposalRecord } from '../../src/domain/price-override-proposal';
import { DepotRecord, DepotRepository } from '../../src/application/ports/depot.repository';

/** The queue is what these tests are about; the names decorate it. */
const noNames = async () => new Map<string, string>();

class InMemoryProposalRepository implements PriceOverrideProposalRepository {
  rows: PriceOverrideProposalRecord[] = [];
  private seq = 0;

  async create(data: CreatePriceOverrideProposalData): Promise<PriceOverrideProposalRecord> {
    const at = new Date(1_800_000_000_000 + this.seq * 1000);
    const row: PriceOverrideProposalRecord = {
      id: `p${++this.seq}`,
      source: DraftSource.STAFF,
      aiSuggestionId: null,
      aiReason: null,
      ...data,
      status: PriceOverrideStatus.PENDING,
      decidedBy: null,
      decisionReason: null,
      createdAt: at,
      updatedAt: at,
    };
    this.rows.push(row);
    return row;
  }
  async list(filter: ListProposalsFilter) {
    const all = this.rows
      .filter(
        (r) =>
          (!filter.status || r.status === filter.status) &&
          (!filter.depotId || r.depotId === filter.depotId) &&
          (!filter.productId || r.productId === filter.productId),
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const start = (filter.page - 1) * filter.limit;
    return { items: all.slice(start, start + filter.limit), total: all.length };
  }
  async countByProduct(status?: PriceOverrideStatus) {
    const map = new Map<string, number>();
    for (const r of this.rows) {
      if (status && r.status !== status) continue;
      map.set(r.productId, (map.get(r.productId) ?? 0) + 1);
    }
    return [...map.entries()].map(([productId, count]) => ({ productId, count }));
  }
  async findById(id: string) {
    return this.rows.find((r) => r.id === id) ?? null;
  }
  async findByAiSuggestionId(aiSuggestionId: string) {
    return this.rows.find((r) => r.aiSuggestionId === aiSuggestionId) ?? null;
  }
  async update(id: string, patch: UpdatePriceOverrideProposalData) {
    const row = this.rows.find((r) => r.id === id)!;
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.decidedBy !== undefined) row.decidedBy = patch.decidedBy;
    if (patch.decisionReason !== undefined) row.decisionReason = patch.decisionReason;
    return row;
  }
  /** Compare-and-set on PENDING, like the Prisma `updateMany({ where: { id, status } })`. */
  async claimPending(id: string, patch: UpdatePriceOverrideProposalData) {
    const row = this.rows.find((r) => r.id === id);
    if (!row || row.status !== PriceOverrideStatus.PENDING) return null;
    return this.update(id, patch);
  }
}

// Only findById is exercised; the rest throw if reached.
const fakeDepots = (name: string | null): DepotRepository =>
  ({
    findById: async (id: string) =>
      name === null ? null : ({ id, name } as unknown as DepotRecord),
  }) as unknown as DepotRepository;

const PROPOSE = {
  productId: '11111111-1111-1111-1111-111111111111',
  productName: 'Galon 19L isi ulang',
  currentPrice: 20000,
  adjustType: PricingAdjustType.PERCENT,
  value: -10,
  note: 'ikut harga pesaing',
};

describe('PriceOverrideService', () => {
  let repo: InMemoryProposalRepository;
  let pricingCreate: jest.Mock;
  let pricing: PricingService;

  beforeEach(() => {
    repo = new InMemoryProposalRepository();
    pricingCreate = jest.fn(async (_depotId: string, _input: CreateRuleInput) => ({}) as never);
    pricing = { create: pricingCreate } as unknown as PricingService;
  });

  // PROPOSE is -10% of 20000 = 2000 impact, well under this auto-pass limit, so the
  // existing tests keep their old behaviour; the M18-15 cases tune it per test.
  const fakeConfig = (autoPassIdr = 100000, audited = false) =>
    ({
      approvalAutoPassIdr: () => autoPassIdr,
      // Blank by default: the audit client is a no-op when unconfigured, so the tests
      // that are not about the trail make no network call at all.
      authServiceUrl: audited ? 'http://auth:3001' : '',
      internalServiceKey: audited ? 'k'.repeat(16) : '',
    }) as unknown as DepotConfigService;

  const service = (
    depotName: string | null = 'Depot Kelapa Gading',
    autoPassIdr = 100000,
    audited = false,
  ) =>
    new PriceOverrideService(
      repo,
      fakeDepots(depotName),
      pricing,
      fakeConfig(autoPassIdr, audited),
      noNames,
    );

  // Flow 6b: the accounts that may decide are told — once per proposal, once per import.
  describe('telling the deciders (flow 6b)', () => {
    const told = (fail = false) => {
      const alerts: unknown[] = [];
      const alert = {
        emit: jest.fn(async (a: unknown) => {
          if (fail) throw new Error('crm down');
          alerts.push(a);
        }),
      };
      const svc = new PriceOverrideService(repo, fakeDepots('Depot A'), pricing, fakeConfig(100000, false), noNames, alert);
      return { svc, alerts, alert };
    };

    it('tells them about one proposal', async () => {
      const { svc, alerts } = told();
      await svc.propose('d1', 'mgr-1', PROPOSE);
      expect(alerts).toEqual([{ depotId: 'd1', depotName: 'Depot A', count: 1, product: PROPOSE.productName }]);
    });

    it('tells them ONCE about a whole import, with the count', async () => {
      const { svc, alerts } = told();
      const summary = await svc.importProposals('d1', 'mgr-1', [PROPOSE, PROPOSE, PROPOSE]);
      expect(summary.created).toBe(3);
      expect(alerts).toEqual([{ depotId: 'd1', depotName: 'Depot A', count: 3, product: `${PROPOSE.productName}, …` }]);
    });

    // Owner decision 2026-12-29: at a depot they own there is nobody to ask, so nobody is woken.
    it('applies a franchise owner’s price at once, whatever its size, and tells nobody', async () => {
      const { svc, alerts } = told();
      const big = { ...PROPOSE, adjustType: PricingAdjustType.FIXED, value: -500_000 };
      const applied = await svc.propose('d1', 'owner-1', big, true);
      expect(applied).toMatchObject({ status: PriceOverrideStatus.APPROVED, decidedBy: 'owner-1' });
      const summary = await svc.importProposals('d1', 'owner-1', [big, big], true);
      expect(summary.created).toBe(2);
      expect(repo.rows.every((r) => r.status === PriceOverrideStatus.APPROVED)).toBe(true);
      expect(pricingCreate).toHaveBeenCalledTimes(3);
      expect(alerts).toEqual([]);
    });

    it('reports the row whose price could not be applied, and leaves nothing waiting at HQ', async () => {
      const { svc } = told();
      pricingCreate.mockRejectedValueOnce(new Error('rule store down'));
      const summary = await svc.importProposals('d1', 'owner-1', [PROPOSE, PROPOSE], true);
      expect(summary).toMatchObject({ created: 1, failed: 1 });
      expect(repo.rows.map((r) => r.status)).toEqual([
        PriceOverrideStatus.REJECTED,
        PriceOverrideStatus.APPROVED,
      ]);
    });

    it('closes what still waited for the same product, so a late approval cannot undo the owner’s price', async () => {
      const { svc } = told();
      const old = await svc.propose('d1', 'mgr-1', PROPOSE);
      const elsewhere = await svc.propose('d2', 'mgr-2', PROPOSE);
      const otherProduct = await svc.propose('d1', 'mgr-1', {
        ...PROPOSE,
        productId: '22222222-2222-4222-8222-222222222222',
      });
      await svc.propose('d1', 'owner-1', PROPOSE, true);
      expect(await repo.findById(old.id)).toMatchObject({
        status: PriceOverrideStatus.REJECTED,
        decidedBy: 'owner-1',
        decisionReason: 'Diganti harga dari pemilik depot',
      });
      await expect(svc.approve(old.id, 'hq-1')).rejects.toBeInstanceOf(PriceOverrideProposalDecidedError);
      for (const { id } of [elsewhere, otherProduct]) {
        expect((await repo.findById(id))?.status).toBe(PriceOverrideStatus.PENDING);
      }
    });

    it('keeps the owner’s price when the older proposals cannot be read', async () => {
      const { svc } = told();
      jest.spyOn(repo, 'list').mockRejectedValueOnce(new Error('db down'));
      await expect(svc.propose('d1', 'owner-1', PROPOSE, true)).resolves.toMatchObject({
        status: PriceOverrideStatus.APPROVED,
      });
    });

    it('keeps the proposal when the alert fails, and never waits on it', async () => {
      const { svc } = told(true);
      await expect(svc.propose('d1', 'mgr-1', PROPOSE)).resolves.toMatchObject({ depotId: 'd1' });
      const hung = { emit: jest.fn(() => new Promise<void>(() => undefined)) };
      const slow = new PriceOverrideService(repo, fakeDepots('Depot A'), pricing, fakeConfig(100000, false), noNames, hung);
      await expect(slow.propose('d1', 'mgr-1', PROPOSE)).resolves.toMatchObject({ depotId: 'd1' });
    });
  });

  // H-29: a price override is money — the comment in this service used to say outright
  // that a log line WAS the trail, because depot-service has no audit store. It has one
  // now (auth-service's, over the internal ingest route), and all three outcomes land in
  // it: approved, rejected, and a blocked self-approval.
  // D1-04: approve read PENDING, created the pricing rule, THEN wrote the status, so two
  // concurrent approvals each created a rule. The decision is claimed first now.
  it('creates ONE pricing rule when two approvals race for the same proposal', async () => {
    const svc = service();
    const created = await svc.propose('d1', 'mgr-1', PROPOSE);

    const results = await Promise.allSettled([
      svc.approve(created.id, 'hq-1'),
      svc.approve(created.id, 'hq-2'),
    ]);

    expect(pricingCreate).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('hands the claim back when applying the pricing rule fails, so it can be retried', async () => {
    const svc = service();
    const created = await svc.propose('d1', 'mgr-1', PROPOSE);
    pricingCreate.mockRejectedValueOnce(new Error('pricing down'));

    await expect(svc.approve(created.id, 'hq-1')).rejects.toThrow('pricing down');
    expect((await svc.get(created.id)).status).toBe(PriceOverrideStatus.PENDING);

    await svc.approve(created.id, 'hq-1');
    expect((await svc.get(created.id)).status).toBe(PriceOverrideStatus.APPROVED);
  });

  it('persists the rejection reason on the proposal row, trimmed and bounded', async () => {
    const svc = service();
    const created = await svc.propose('d1', 'mgr-1', PROPOSE);
    const rejected = await svc.reject(created.id, 'hq-1', `  terlalu murah ${'x'.repeat(400)}  `);
    expect(rejected.decisionReason).toHaveLength(300);
    expect(rejected.decisionReason!.startsWith('terlalu murah')).toBe(true);

    const other = await svc.propose('d1', 'mgr-1', PROPOSE);
    expect((await svc.reject(other.id, 'hq-1')).decisionReason).toBeNull();
  });

  describe('audit trail', () => {
    let fetchMock: jest.SpyInstance;
    beforeEach(() => {
      fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true } as Response);
    });
    afterEach(() => fetchMock.mockRestore());
    const entries = () =>
      fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));

    it('records an approval with who proposed it, who decided, and the impact', async () => {
      const svc = service('Depot Kelapa Gading', 100000, true);
      const created = await svc.propose('d1', 'mgr-1', PROPOSE);
      await svc.approve(created.id, 'hq-1');

      // The pricing rule it creates is audited too: the decider must reach it as the actor.
      expect(pricingCreate.mock.calls[0][2]).toBe('hq-1');
      expect(entries()).toEqual([
        expect.objectContaining({
          action: 'depot.price_override.approved',
          actorId: 'hq-1',
          success: true,
          metadata: expect.objectContaining({
            proposedBy: 'mgr-1',
            depotId: 'd1',
            proposalId: created.id,
          }),
        }),
      ]);
    });

    it('records a rejection', async () => {
      const svc = service('Depot Kelapa Gading', 100000, true);
      const created = await svc.propose('d1', 'mgr-1', PROPOSE);
      await svc.reject(created.id, 'hq-1');
      expect(entries()[0]).toMatchObject({
        action: 'depot.price_override.rejected',
        actorId: 'hq-1',
        success: false,
      });
    });

    it('keeps the reason the rejecter gave in the trail, trimmed and bounded', async () => {
      const svc = service('Depot Kelapa Gading', 100000, true);
      const created = await svc.propose('d1', 'mgr-1', PROPOSE);
      await svc.reject(created.id, 'hq-1', `  harga di bawah modal ${'x'.repeat(400)}  `);
      const reason = (entries()[0].metadata as { reason: string }).reason;
      expect(reason.startsWith('harga di bawah modal')).toBe(true);
      expect(reason).toHaveLength(300);
    });

    it('omits the reason key when none was given', async () => {
      const svc = service('Depot Kelapa Gading', 100000, true);
      const created = await svc.propose('d1', 'mgr-1', PROPOSE);
      await svc.reject(created.id, 'hq-1', '   ');
      expect(entries()[0].metadata).not.toHaveProperty('reason');
    });

    it('records a blocked self-approval — an attempt is the thing worth keeping', async () => {
      const svc = service('Depot Kelapa Gading', 0, true);
      const created = await svc.propose('d1', 'mgr-1', PROPOSE);
      await expect(svc.approve(created.id, 'mgr-1')).rejects.toBeInstanceOf(
        PriceOverrideSelfApprovalError,
      );
      expect(entries()[0]).toMatchObject({
        action: 'depot.price_override.self_approve_blocked',
        actorId: 'mgr-1',
        success: false,
      });
    });

    it('records a blank actor as a system event, not as an actor named ""', async () => {
      const svc = service('Depot Kelapa Gading', 100000, true);
      const created = await svc.propose('d1', 'mgr-1', PROPOSE);
      await svc.reject(created.id, '');
      expect(entries()[0].actorId).toBeUndefined();
    });

    // Fail-open: the pricing rule is already created by the time the trail is written.
    it('still approves when the trail is unreachable', async () => {
      fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
      const svc = service('Depot Kelapa Gading', 100000, true);
      const created = await svc.propose('d1', 'mgr-1', PROPOSE);
      await expect(svc.approve(created.id, 'hq-1')).resolves.toMatchObject({
        status: PriceOverrideStatus.APPROVED,
      });
    });
  });

  it('proposes an override, denormalizing the depot name', async () => {
    const created = await service().propose('d1', 'mgr-1', PROPOSE);
    expect(created.status).toBe(PriceOverrideStatus.PENDING);
    expect(created.depotName).toBe('Depot Kelapa Gading');
    expect(created.proposedBy).toBe('mgr-1');
  });

  it('bulk-imports proposals, failing only the rows whose depot is gone', async () => {
    const svc = service();
    const summary = await svc.importProposals('d1', 'mgr-1', [PROPOSE, PROPOSE]);
    expect(summary).toMatchObject({ created: 2, skipped: 0, failed: 0 });

    const missingDepot = await service(null).importProposals('d0', 'mgr-1', [PROPOSE]);
    expect(missingDepot).toMatchObject({ created: 0, failed: 1 });
  });

  it('rejects a proposal for an unknown depot', async () => {
    await expect(service(null).propose('d0', 'mgr-1', PROPOSE)).rejects.toBeInstanceOf(
      DepotNotFoundError,
    );
  });

  it('approving creates the winning pricing rule and marks it APPROVED', async () => {
    const svc = service();
    const created = await svc.propose('d1', 'mgr-1', PROPOSE);
    const decided = await svc.approve(created.id, 'hq-1');

    expect(decided.status).toBe(PriceOverrideStatus.APPROVED);
    expect(decided.decidedBy).toBe('hq-1');
    expect(pricingCreate).toHaveBeenCalledTimes(1);
    const [depotId, input] = pricingCreate.mock.calls[0] as [string, CreateRuleInput];
    expect(depotId).toBe('d1');
    expect(input).toMatchObject({
      productId: PROPOSE.productId,
      adjustType: PricingAdjustType.PERCENT,
      value: -10,
      priority: 100,
      active: true,
    });
  });

  it('blocks the proposer from approving their own above-threshold override (M18-15)', async () => {
    const svc = service('Depot Kelapa Gading', 1000); // impact 2000 > 1000 auto-pass
    const created = await svc.propose('d1', 'mgr-1', PROPOSE);

    await expect(svc.approve(created.id, 'mgr-1')).rejects.toBeInstanceOf(
      PriceOverrideSelfApprovalError,
    );
    expect(pricingCreate).not.toHaveBeenCalled();
    // Stays in HQ's queue rather than being closed off.
    expect((await svc.get(created.id)).status).toBe(PriceOverrideStatus.PENDING);
  });

  it('still lets the proposer approve their own override under the threshold (M18-15)', async () => {
    const svc = service('Depot Kelapa Gading', 100000); // impact 2000 <= 100000
    const created = await svc.propose('d1', 'mgr-1', PROPOSE);
    const decided = await svc.approve(created.id, 'mgr-1');
    expect(decided.status).toBe(PriceOverrideStatus.APPROVED);
  });

  it('lets a different approver decide an above-threshold override (M18-15)', async () => {
    const svc = service('Depot Kelapa Gading', 1000);
    const created = await svc.propose('d1', 'mgr-1', PROPOSE);
    const decided = await svc.approve(created.id, 'hq-1');
    expect(decided.status).toBe(PriceOverrideStatus.APPROVED);
  });

  it('a zero auto-pass limit blocks every self-approval (M18-15)', async () => {
    const svc = service('Depot Kelapa Gading', 0);
    const created = await svc.propose('d1', 'mgr-1', PROPOSE);
    await expect(svc.approve(created.id, 'mgr-1')).rejects.toBeInstanceOf(
      PriceOverrideSelfApprovalError,
    );
  });

  it('measures a FIXED override by its rupiah delta, either direction (M18-15)', async () => {
    const svc = service('Depot Kelapa Gading', 1000);
    const created = await svc.propose('d1', 'mgr-1', {
      ...PROPOSE,
      adjustType: PricingAdjustType.FIXED,
      value: -5000,
    });
    await expect(svc.approve(created.id, 'mgr-1')).rejects.toBeInstanceOf(
      PriceOverrideSelfApprovalError,
    );
  });

  it('rejecting closes the proposal without creating a rule', async () => {
    const svc = service();
    const created = await svc.propose('d1', 'mgr-1', PROPOSE);
    const decided = await svc.reject(created.id, 'hq-1');
    expect(decided.status).toBe(PriceOverrideStatus.REJECTED);
    expect(pricingCreate).not.toHaveBeenCalled();
  });

  it('refuses to re-decide a terminal proposal', async () => {
    const svc = service();
    const created = await svc.propose('d1', 'mgr-1', PROPOSE);
    await svc.approve(created.id, 'hq-1');
    await expect(svc.reject(created.id, 'hq-1')).rejects.toBeInstanceOf(
      PriceOverrideProposalDecidedError,
    );
  });

  it('rejects an unknown proposal id', async () => {
    await expect(service().approve('missing', 'hq-1')).rejects.toBeInstanceOf(
      PriceOverrideProposalNotFoundError,
    );
  });

  it('lists the pending queue newest-first', async () => {
    const svc = service();
    await svc.propose('d1', 'mgr-1', { ...PROPOSE, productName: 'Oldest' });
    await svc.propose('d1', 'mgr-1', { ...PROPOSE, productName: 'Newest' });
    const page = await svc.list({ page: 1, limit: 20, status: PriceOverrideStatus.PENDING });
    expect(page.total).toBe(2);
    expect(page.items[0].productName).toBe('Newest');
  });

  // §G-3. The four-eyes rule below turns on WHO proposed it, and the queue was showing
  // eight characters of an account id.
  it('names the manager who proposed each row, and copes when it cannot', async () => {
    const svc = new PriceOverrideService(
      repo,
      fakeDepots('Depot Kelapa Gading'),
      pricing,
      fakeConfig(100000, false),
      async () => new Map([['mgr-1', 'Budi']]),
    );
    await svc.propose('d1', 'mgr-1', PROPOSE);
    await svc.propose('d1', 'mgr-2', { ...PROPOSE, productId: 'p2' });

    const page = await svc.list({ page: 1, limit: 20, status: PriceOverrideStatus.PENDING });

    expect(page.items.map((i) => [i.proposedBy, i.proposedByName]).sort()).toEqual([
      ['mgr-1', 'Budi'],
      ['mgr-2', null],
    ]);
  });
  // HD-17: the AI web's draft is an ordinary PENDING proposal, marked AI, once per suggestion id.
  describe('draftFromAi (HD-17)', () => {
    const SUGGESTION = '5c1e2f3a-0000-4000-8000-000000000001';
    const ai = { suggestionId: SUGGESTION, reason: 'Harga pesaing turun 10%.' };

    it('makes a PENDING AI proposal carrying the suggestion id and reason, and tells the deciders', async () => {
      const alerts: unknown[] = [];
      const alert = { emit: jest.fn(async (a: unknown) => void alerts.push(a)) };
      const svc = new PriceOverrideService(repo, fakeDepots('Depot A'), pricing, fakeConfig(), noNames, alert);
      const { draft, replayed } = await svc.draftFromAi('d1', 'mgr-1', PROPOSE, ai);
      expect(replayed).toBe(false);
      expect(draft).toMatchObject({
        status: PriceOverrideStatus.PENDING,
        source: DraftSource.AI,
        aiSuggestionId: SUGGESTION,
        aiReason: ai.reason,
        proposedBy: 'mgr-1',
      });
      expect(alerts).toHaveLength(1);
    });

    it('replays a body whose float noise the column stores rounded (no spurious 409)', async () => {
      const svc = service();
      const body = { ...PROPOSE, value: 0.1 + 0.2 };
      jest.spyOn(repo, 'create').mockImplementationOnce(async (data) => {
        const row = await InMemoryProposalRepository.prototype.create.call(repo, { ...data, value: 0.3 });
        return row;
      });
      await svc.draftFromAi('d1', 'mgr-1', body, ai);
      await expect(svc.draftFromAi('d1', 'mgr-1', body, ai)).resolves.toMatchObject({ replayed: true });
    });

    it('answers the same draft for the same id and body, making no second row', async () => {
      const svc = service();
      const first = await svc.draftFromAi('d1', 'mgr-1', PROPOSE, ai);
      const again = await svc.draftFromAi('d1', 'mgr-1', PROPOSE, ai);
      expect(again).toEqual({ draft: first.draft, replayed: true });
      expect(repo.rows).toHaveLength(1);
    });

    it.each([
      ['another value', 'd1', 'mgr-1', { ...PROPOSE, value: -20 }, ai.reason],
      ['another depot', 'd2', 'mgr-1', PROPOSE, ai.reason],
      ['another person', 'd1', 'mgr-2', PROPOSE, ai.reason],
      ['another reason', 'd1', 'mgr-1', PROPOSE, 'Lain.'],
    ])('refuses the same id with %s (409)', async (_n, depot, who, input, reason) => {
      const svc = service();
      await svc.draftFromAi('d1', 'mgr-1', PROPOSE, ai);
      await expect(
        svc.draftFromAi(depot, who, input, { suggestionId: SUGGESTION, reason }),
      ).rejects.toBeInstanceOf(AiSuggestionReusedError);
      expect(repo.rows).toHaveLength(1);
    });

    it('answers the winner when two calls with one id race on the unique index', async () => {
      const svc = service();
      const winner = await svc.draftFromAi('d1', 'mgr-1', PROPOSE, ai);
      let looks = 0;
      jest.spyOn(repo, 'findByAiSuggestionId').mockImplementation(async (id) =>
        ++looks === 1 ? null : (repo.rows.find((r) => r.aiSuggestionId === id) ?? null),
      );
      jest.spyOn(repo, 'create').mockRejectedValueOnce(new Error('unique violation'));
      await expect(svc.draftFromAi('d1', 'mgr-1', PROPOSE, ai)).resolves.toEqual({
        draft: winner.draft,
        replayed: true,
      });
    });

    it('rethrows a failure that is not a lost race', async () => {
      const svc = service();
      jest.spyOn(repo, 'create').mockRejectedValueOnce(new Error('db down'));
      await expect(svc.draftFromAi('d1', 'mgr-1', PROPOSE, ai)).rejects.toThrow('db down');
    });

    it('refuses an unknown depot like the staff route', async () => {
      await expect(service(null).draftFromAi('d1', 'mgr-1', PROPOSE, ai)).rejects.toBeInstanceOf(
        DepotNotFoundError,
      );
    });
  });
});
