import { randomUUID } from 'node:crypto';

import { DisputeService } from '../../src/application/services/dispute.service';
import {
  DisputeCategory,
  DisputeResolution,
  DisputeStatus,
  OrderDispute,
} from '../../src/domain/order-dispute';
import {
  DepotNotFoundError,
  DisputeAlreadyResolvedError,
  DisputeNotFoundError,
} from '../../src/domain/errors';
import { OwnershipType } from '../../src/domain/inventory';
import { DepotService } from '../../src/application/services/depot.service';
import {
  CreateDisputeData,
  DisputeRepository,
  UpdateDisputeData,
} from '../../src/application/ports/dispute.repository';
import { FakeDisputeRefund, InMemoryDepotRepository } from '../support/fakes';

// Local in-memory DisputeRepository (do not edit shared fakes.ts).
class InMemoryDisputeRepository implements DisputeRepository {
  /** DPT-2: the erasure fan-out. The rows stay; the person named in them does not. */
  async erasePerson(customerId: string, phone: string | null): Promise<number> {
    const mine = this.rows.filter((r) => r.customerId === customerId);
    for (const row of mine) {
      row.customerName = 'Pengguna dihapus';
      row.description = '[dihapus atas permintaan pemilik data]';
    }
    // Incidents and subscriptions live in other repositories; this fake holds disputes only.
    void phone;
    return mine.length;
  }

  rows: OrderDispute[] = [];
  private seq = 0;
  private next(): Date {
    return new Date(1_800_000_000_000 + (this.seq += 1) * 1000);
  }

  async create(data: CreateDisputeData): Promise<OrderDispute> {
    const at = this.next();
    const row: OrderDispute = {
      id: randomUUID(),
      customerId: data.customerId ?? null,
      ...data,
      status: DisputeStatus.OPEN,
      resolution: null,
      resolutionNote: null,
      resolvedBy: null,
      resolvedAt: null,
      createdAt: at,
      updatedAt: at,
    };
    this.rows.push(row);
    return { ...row };
  }
  async listForDepot(depotId: string, status?: DisputeStatus): Promise<OrderDispute[]> {
    return this.rows
      .filter((r) => r.depotId === depotId && (!status || r.status === status))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((r) => ({ ...r }));
  }
  async findById(id: string): Promise<OrderDispute | null> {
    const r = this.rows.find((x) => x.id === id);
    return r ? { ...r } : null;
  }
  async update(id: string, data: UpdateDisputeData): Promise<OrderDispute> {
    const rec = this.rows.find((x) => x.id === id)!;
    Object.assign(rec, data, { updatedAt: this.next() });
    return { ...rec };
  }
  /** Compare-and-set, like the Prisma `updateMany({ where: { id, status: OPEN } })`. */
  async claimOpen(id: string, data: UpdateDisputeData): Promise<OrderDispute | null> {
    const rec = this.rows.find((x) => x.id === id);
    if (!rec || rec.status !== DisputeStatus.OPEN) return null;
    Object.assign(rec, data, { updatedAt: this.next() });
    return { ...rec };
  }
}

const RAISER = '11111111-1111-1111-1111-111111111111';
const MANAGER = '22222222-2222-2222-2222-222222222222';
const UNKNOWN = '00000000-0000-0000-0000-000000000000';

describe('DisputeService', () => {
  let repo: InMemoryDisputeRepository;
  let service: DisputeService;
  let depotId: string;
  let refunds: FakeDisputeRefund;

  beforeEach(async () => {
    const depotRepo = new InMemoryDepotRepository();
    repo = new InMemoryDisputeRepository();
    refunds = new FakeDisputeRefund();
    service = new DisputeService(repo, depotRepo, refunds);
    const depot = await new DepotService(depotRepo).create({
      code: 'JKT-01',
      name: 'Depot Cikini',
      ownershipType: OwnershipType.HKP,
      address: 'a',
      city: 'Jakarta',
      province: 'DKI',
      lat: -6.19,
      lng: 106.84,
      serviceRadiusKm: 5,
      deliveryFee: 5000,
      minOrderAmount: null,
      ownerId: null,
      operatingHours: {},
      holidays: [],
    });
    depotId = depot.id;
  });

  const raise = () =>
    service.raise(
      {
        depotId,
        orderRef: 'HM-000476',
        customerName: 'Ibu Sari',
        category: DisputeCategory.WRONG_ITEM,
        description: 'Galon salah kirim',
      },
      RAISER,
    );

  it('creates an OPEN dispute stamping the raiser and defaulting amount to 0', async () => {
    const d = await raise();
    expect(d.status).toBe(DisputeStatus.OPEN);
    expect(d.raisedBy).toBe(RAISER);
    expect(d.amountIdr).toBe(0);
    expect(d.resolvedAt).toBeNull();
  });

  it('resolves REFUND/RESEND as RESOLVED and REJECTED as REJECTED, stamping the resolver', async () => {
    const a = await raise();
    const refunded = await service.resolve(
      a.id,
      DisputeResolution.REFUND,
      'Dana dikembalikan',
      MANAGER,
    );
    expect(refunded.status).toBe(DisputeStatus.RESOLVED);
    expect(refunded.resolution).toBe(DisputeResolution.REFUND);
    expect(refunded.resolvedBy).toBe(MANAGER);
    expect(refunded.resolvedAt).not.toBeNull();

    const b = await raise();
    const rejected = await service.resolve(b.id, DisputeResolution.REJECTED, null, MANAGER);
    expect(rejected.status).toBe(DisputeStatus.REJECTED);
  });

  it('refuses to resolve an already-resolved dispute', async () => {
    const a = await raise();
    await service.resolve(a.id, DisputeResolution.RESEND, null, MANAGER);
    await expect(
      service.resolve(a.id, DisputeResolution.REFUND, null, MANAGER),
    ).rejects.toBeInstanceOf(DisputeAlreadyResolvedError);
  });

  it('rejects an unknown id', async () => {
    await expect(
      service.resolve(UNKNOWN, DisputeResolution.REFUND, null, MANAGER),
    ).rejects.toBeInstanceOf(DisputeNotFoundError);
    await expect(service.get(UNKNOWN)).rejects.toBeInstanceOf(DisputeNotFoundError);
  });

  it('rejects raising or listing against an unknown depot', async () => {
    await expect(
      service.raise(
        {
          depotId: UNKNOWN,
          orderRef: 'HM-000477',
          customerName: 'Ibu Sari',
          category: DisputeCategory.NOT_RECEIVED,
          description: 'Telat',
        },
        RAISER,
      ),
    ).rejects.toBeInstanceOf(DepotNotFoundError);
    await expect(service.list(UNKNOWN)).rejects.toBeInstanceOf(DepotNotFoundError);
  });

  it('lists depot disputes newest-first, filters by status, and reads one by id', async () => {
    const a = await raise();
    const b = await raise();
    await service.resolve(a.id, DisputeResolution.REFUND, 'ok', MANAGER);

    expect((await service.list(depotId)).map((d) => d.id)).toEqual([b.id, a.id]);
    expect((await service.list(depotId, DisputeStatus.OPEN)).map((d) => d.id)).toEqual([b.id]);
    expect((await service.get(a.id)).status).toBe(DisputeStatus.RESOLVED);
  });

  it('keeps an explicit amount and courier name instead of the defaults', async () => {
    const d = await service.raise(
      {
        depotId,
        orderRef: 'HM-000478',
        customerName: 'Pak Budi',
        category: DisputeCategory.WRONG_ITEM,
        description: 'Salah',
        amountIdr: 45_000,
        courierName: 'Andi',
      },
      RAISER,
    );
    expect(d.amountIdr).toBe(45_000);
    expect(d.courierName).toBe('Andi');
  });
});

/** CA-2-39: the same depot every test in this block needs, without the outer beforeEach. */
async function seedDepot(depotRepo: InMemoryDepotRepository): Promise<string> {
  const depot = await new DepotService(depotRepo).create({
    code: 'JKT-09',
    name: 'Depot Refund',
    ownershipType: OwnershipType.HKP,
    address: 'a',
    city: 'Jakarta',
    province: 'DKI',
    lat: -6.19,
    lng: 106.84,
    serviceRadiusKm: 5,
    deliveryFee: 5000,
    minOrderAmount: null,
    ownerId: null,
    operatingHours: {},
    holidays: [],
  });
  return depot.id;
}

/*
 * CA-2-39: resolving a dispute as REFUND asked for the money back — or rather, it did not.
 *
 * `resolve()` wrote the dispute row and nothing else, so a manager choosing REFUND believed
 * the customer would be repaid and nothing repaid them. The only record was a status on a
 * queue nobody reconciles against the money.
 */
describe('DisputeService REFUND queues the money (CA-2-39)', () => {
  const raise = async (svc: DisputeService, depotId: string) =>
    svc.raise(
      {
        depotId,
        orderRef: 'HM-260902-001',
        customerName: 'Siti',
        category: DisputeCategory.WRONG_ITEM,
        description: 'galon bocor',
      },
      MANAGER,
    );

  it('queues a refund for the order, carrying the manager token', async () => {
    const depotRepo = new InMemoryDepotRepository();
    const refunds = new FakeDisputeRefund();
    const svc = new DisputeService(new InMemoryDisputeRepository(), depotRepo, refunds);
    const depot = await seedDepot(depotRepo);
    const d = await raise(svc, depot);

    const out = await svc.resolve(
      d.id,
      DisputeResolution.REFUND,
      'galon bocor',
      MANAGER,
      'Bearer t',
    );

    expect(out.status).toBe(DisputeStatus.RESOLVED);
    expect(refunds.calls).toEqual([
      { orderRef: 'HM-260902-001', reason: 'galon bocor', authorization: 'Bearer t' },
    ]);
  });

  // DEP-26: the claim amount travels with the refund request, so a part-justified dispute
  // returns only the part. A dispute with no amount (0) asks for the whole payment, as before.
  it('forwards the dispute amount as a part-refund, and nothing when there is none', async () => {
    const depotRepo = new InMemoryDepotRepository();
    const refunds = new FakeDisputeRefund();
    const svc = new DisputeService(new InMemoryDisputeRepository(), depotRepo, refunds);
    const depot = await seedDepot(depotRepo);
    const withAmount = await svc.raise(
      {
        depotId: depot,
        orderRef: 'HM-260902-002',
        customerName: 'Siti',
        category: DisputeCategory.OVERCHARGED,
        amountIdr: 20000,
        description: 'dipungut lebih',
      } as never,
      MANAGER,
    );
    await svc.resolve(withAmount.id, DisputeResolution.REFUND, 'lebih', MANAGER, 'Bearer t');
    expect(refunds.calls[0]).toMatchObject({ orderRef: 'HM-260902-002', amountIdr: 20000 });
  });

  it('sends no amount for a dispute that claims none, and rolls back a failed part-refund', async () => {
    const depotRepo = new InMemoryDepotRepository();
    const refunds = new FakeDisputeRefund();
    const svc = new DisputeService(new InMemoryDisputeRepository(), depotRepo, refunds);
    const depot = await seedDepot(depotRepo);
    const none = await raise(svc, depot);
    await svc.resolve(none.id, DisputeResolution.REFUND, 'x', MANAGER, 'Bearer t');
    expect(refunds.calls[0]).not.toHaveProperty('amountIdr');

    const claimed = await svc.raise(
      { depotId: depot, orderRef: 'HM-260902-003', customerName: 'Siti', category: DisputeCategory.OVERCHARGED, amountIdr: 20000, description: 'lebih' } as never,
      MANAGER,
    );
    refunds.fail = 'refund ditolak';
    await expect(svc.resolve(claimed.id, DisputeResolution.REFUND, 'x', MANAGER, 'Bearer t')).rejects.toThrow('refund ditolak');
    expect((await svc.get(claimed.id)).status).toBe(DisputeStatus.OPEN);
  });

  // A lost response: the first attempt threw (dispute back to OPEN), the refund had in fact run. On
  // the manager's retry the adapter now reports success (already refunded) and the dispute resolves.
  it('resolves as REFUND on a retry after a failed first attempt', async () => {
    const depotRepo = new InMemoryDepotRepository();
    const refunds = new FakeDisputeRefund();
    const svc = new DisputeService(new InMemoryDisputeRepository(), depotRepo, refunds);
    const d = await raise(svc, await seedDepot(depotRepo));

    refunds.fail = 'timeout';
    await expect(svc.resolve(d.id, DisputeResolution.REFUND, 'x', MANAGER, 'Bearer t')).rejects.toThrow('timeout');
    expect((await svc.get(d.id)).status).toBe(DisputeStatus.OPEN);

    refunds.fail = null;
    const out = await svc.resolve(d.id, DisputeResolution.REFUND, 'x', MANAGER, 'Bearer t');
    expect(out.status).toBe(DisputeStatus.RESOLVED);
    expect(out.resolution).toBe(DisputeResolution.REFUND);
  });

  // D1-02 / DEP-26: read-then-write let two managers (or a double click) both see OPEN, both
  // queue a refund, and both write. The status is now CLAIMED atomically before any money
  // moves, so exactly one of two concurrent resolves proceeds.
  it('queues ONE refund when two resolves race for the same dispute', async () => {
    const depotRepo = new InMemoryDepotRepository();
    const refunds = new FakeDisputeRefund();
    const svc = new DisputeService(new InMemoryDisputeRepository(), depotRepo, refunds);
    const depot = await seedDepot(depotRepo);
    const d = await raise(svc, depot);

    const results = await Promise.allSettled([
      svc.resolve(d.id, DisputeResolution.REFUND, null, MANAGER, 'Bearer a'),
      svc.resolve(d.id, DisputeResolution.REFUND, null, MANAGER, 'Bearer b'),
    ]);

    expect(refunds.calls).toHaveLength(1);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(DisputeAlreadyResolvedError);
  });

  /*
   * The heart of it. A dispute marked RESOLVED against a refund that was never queued is
   * the exact state this row is about, so the failure has to reach the manager while they
   * are still on the screen — and the dispute stays OPEN.
   */
  it('leaves the dispute OPEN when the refund could not be queued', async () => {
    const depotRepo = new InMemoryDepotRepository();
    const refunds = new FakeDisputeRefund();
    const repo = new InMemoryDisputeRepository();
    const svc = new DisputeService(repo, depotRepo, refunds);
    const depot = await seedDepot(depotRepo);
    const d = await raise(svc, depot);
    refunds.fail = 'pesanan HM-260902-001 tidak ditemukan';

    await expect(
      svc.resolve(d.id, DisputeResolution.REFUND, null, MANAGER, 'Bearer t'),
    ).rejects.toThrow(/tidak ditemukan/);

    expect((await svc.get(d.id)).status).toBe(DisputeStatus.OPEN);
  });

  /*
   * RESEND is deliberately NOT wired: creating a replacement order is a product decision,
   * not a plumbing one, and inventing one here would repeat the mistake in the other
   * direction. REJECTED moves no money by definition.
   */
  it.each([DisputeResolution.RESEND, DisputeResolution.REJECTED])(
    'moves no money for %s',
    async (resolution) => {
      const depotRepo = new InMemoryDepotRepository();
      const refunds = new FakeDisputeRefund();
      const svc = new DisputeService(new InMemoryDisputeRepository(), depotRepo, refunds);
      const depot = await seedDepot(depotRepo);
      const d = await raise(svc, depot);

      await svc.resolve(d.id, resolution, null, MANAGER, 'Bearer t');

      expect(refunds.calls).toEqual([]);
    },
  );

  it('falls back to the category when the manager left no note', async () => {
    const depotRepo = new InMemoryDepotRepository();
    const refunds = new FakeDisputeRefund();
    const svc = new DisputeService(new InMemoryDisputeRepository(), depotRepo, refunds);
    const depot = await seedDepot(depotRepo);
    const d = await raise(svc, depot);

    await svc.resolve(d.id, DisputeResolution.REFUND, '   ', MANAGER, 'Bearer t');

    // A refund with no reason at all is one nobody can review later.
    expect(refunds.calls[0]!.reason).toBe(`Sengketa ${DisputeCategory.WRONG_ITEM}`);
  });
});

/*
 * DPT-2. depot-service kept customer PII in three places nobody could reach from the
 * deletion path, and `depot.order_disputes` was reported UNENFORCED while the `customerId`
 * column made its way to the live database. This is the follow-up release that column was
 * waiting for.
 */
describe('DisputeService.erasePerson (DPT-2)', () => {
  const build = () => {
    const repo = new InMemoryDisputeRepository();
    const service = new DisputeService(repo, new InMemoryDepotRepository(), new FakeDisputeRefund());
    return { repo, service };
  };
  const raise = (repo: InMemoryDisputeRepository, over: Record<string, unknown>) =>
    repo.create({
      depotId: randomUUID(),
      orderRef: 'HM-1',
      category: DisputeCategory.NOT_RECEIVED,
      amountIdr: 20000,
      courierName: 'Andi',
      raisedBy: randomUUID(),
      customerName: 'Budi Santoso',
      description: 'galon bocor di Jl. Melati 7, hub 0812',
      ...over,
    } as never);

  it('scrubs the person from their own disputes and leaves everybody else alone', async () => {
    const { repo, service } = build();
    const mine = await raise(repo, { customerId: 'cust-1' });
    const theirs = await raise(repo, { customerId: 'cust-2', customerName: 'Siti' });

    await expect(service.erasePerson('cust-1', '+628123')).resolves.toEqual({ erased: 1 });

    const after = repo.rows.find((r) => r.id === mine.id)!;
    expect(after.customerName).toBe('Pengguna dihapus');
    expect(after.description).not.toContain('Melati');
    // The row itself stays: how many disputes a depot received and how they were resolved
    // is the depot's operating record, and it belongs to nobody's identity.
    expect(after.status).toBe(mine.status);
    expect(after.amountIdr).toBe(20000);
    expect(repo.rows.find((r) => r.id === theirs.id)?.customerName).toBe('Siti');
  });

  it('touches nothing for a person with no rows here', async () => {
    const { service } = build();
    await expect(service.erasePerson('nobody', null)).resolves.toEqual({ erased: 0 });
  });
});
