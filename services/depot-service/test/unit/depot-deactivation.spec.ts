import { DepotClosedByHeadOfficeError, DepotDeactivationBlockedError } from '../../src/domain/errors';
import { DepotService } from '../../src/application/services/depot.service';
import { DepotDeactivationPrismaProbe } from '../../src/infrastructure/prisma/depot-deactivation.prisma.probe';
import { InMemoryDepotRepository } from '../support/fakes';

/**
 * DEP-10: DELETE /depots/:id set active=false and nothing else. A depot with a live stock
 * reservation, a purchase order out with the supplier or a transfer in flight was switched
 * off with that work still pointing at it, and nothing said so.
 */
describe('DepotService.deactivate (DEP-10)', () => {
  const create = async (probe?: { blockers: (id: string) => Promise<string[]> }) => {
    const repo = new InMemoryDepotRepository();
    const svc = new DepotService(repo, probe);
    const depot = await svc.create({
      code: 'DEP-10',
      name: 'Depot',
      ownershipType: 'COMPANY_OWNED' as never,
      address: 'Jl. A',
      city: 'Jakarta',
      province: 'DKI',
      lat: -6.2,
      lng: 106.8,
      serviceRadiusKm: 5,
      deliveryFee: 0,
    } as never);
    return { svc, depot, repo };
  };

  it('switches off a depot with nothing in flight', async () => {
    const { svc, depot } = await create({ blockers: async () => [] });
    await expect(svc.deactivate(depot.id)).resolves.toMatchObject({ active: false });
  });

  it('refuses, naming every blocker, while work is still in flight', async () => {
    const { svc, depot, repo } = await create({
      blockers: async () => ['3 reservasi stok aktif', '1 transfer stok terkirim'],
    });
    const err = await svc.deactivate(depot.id).catch((e) => e);
    expect(err).toBeInstanceOf(DepotDeactivationBlockedError);
    expect(err.message).toContain('3 reservasi stok aktif');
    expect(err.message).toContain('1 transfer stok terkirim');
    expect(repo.rows.find((r) => r.id === depot.id)?.active).toBe(true);
  });

  it('force switches it off anyway, because a closing depot cannot wait for every PO', async () => {
    const { svc, depot } = await create({ blockers: async () => ['1 PO terkirim'] });
    await expect(svc.deactivate(depot.id, { force: true })).resolves.toMatchObject({ active: false });
  });

  it('without a probe wired (older construction sites) it behaves as before', async () => {
    const { svc, depot } = await create();
    await expect(svc.deactivate(depot.id)).resolves.toMatchObject({ active: false });
  });

  // 2026-11-20: head office reopens through reactivate() — the edit route no longer can.
  it('reopens a closed depot, and leaves an open one untouched', async () => {
    const { svc, depot, repo } = await create({ blockers: async () => [] });
    await svc.deactivate(depot.id);
    await expect(svc.reactivate(depot.id)).resolves.toMatchObject({ active: true });
    const stamp = repo.rows.find((r) => r.id === depot.id)!.updatedAt;
    // A second click: no write, so nobody's open edit is refused as stale.
    await expect(svc.reactivate(depot.id)).resolves.toMatchObject({ active: true });
    expect(repo.rows.find((r) => r.id === depot.id)!.updatedAt).toBe(stamp);
  });

  // Owner, 2026-12-29: a franchise owner closes and reopens their own depot.
  it('lets an owner open again what an owner closed', async () => {
    const { svc, depot } = await create({ blockers: async () => [] });
    await expect(svc.deactivate(depot.id, { owner: 'own-1' })).resolves.toMatchObject({ active: false, closedBy: 'own-1' });
    // Any owner of the depot: it may have two.
    await expect(svc.reactivate(depot.id, { owner: 'own-2' })).resolves.toMatchObject({ active: true, closedBy: null });
  });

  it('does not let an owner open what head office closed, nor make that closing theirs', async () => {
    const { svc, depot, repo } = await create({ blockers: async () => [] });
    await svc.deactivate(depot.id);
    await svc.deactivate(depot.id, { owner: 'own-1' });
    await expect(svc.reactivate(depot.id, { owner: 'own-1' })).rejects.toThrow(DepotClosedByHeadOfficeError);
    expect(repo.rows.find((r) => r.id === depot.id)).toMatchObject({ active: false, closedBy: null });
    await expect(svc.reactivate(depot.id)).resolves.toMatchObject({ active: true });
  });

  it('head office closing a depot its owner had closed takes the reopening back', async () => {
    const { svc, depot } = await create({ blockers: async () => [] });
    await svc.deactivate(depot.id, { owner: 'own-1' });
    await svc.deactivate(depot.id);
    await expect(svc.reactivate(depot.id, { owner: 'own-1' })).rejects.toThrow(DepotClosedByHeadOfficeError);
  });
});

describe('DepotDeactivationPrismaProbe (DEP-10)', () => {
  const prisma = {
    stockReservation: { count: jest.fn() },
    purchaseOrder: { count: jest.fn() },
    stockTransfer: { count: jest.fn() },
  };
  const probe = new DepotDeactivationPrismaProbe(prisma as never);

  beforeEach(() => jest.clearAllMocks());

  it('counts live reservations, sent POs and in-flight transfers on either side', async () => {
    prisma.stockReservation.count.mockResolvedValue(2);
    prisma.purchaseOrder.count.mockResolvedValue(1);
    prisma.stockTransfer.count.mockResolvedValue(4);
    await expect(probe.blockers('d1')).resolves.toEqual([
      '2 reservasi stok aktif',
      '1 pesanan pembelian (PO) terkirim',
      '4 transfer stok terkirim',
    ]);
    expect(prisma.stockReservation.count).toHaveBeenCalledWith({
      where: { status: 'ACTIVE', item: { depotId: 'd1' } },
    });
    expect(prisma.purchaseOrder.count).toHaveBeenCalledWith({
      where: { depotId: 'd1', status: 'SENT' },
    });
    expect(prisma.stockTransfer.count).toHaveBeenCalledWith({
      where: { status: 'SENT', OR: [{ fromDepotId: 'd1' }, { toDepotId: 'd1' }] },
    });
  });

  it('says nothing when nothing is in flight', async () => {
    prisma.stockReservation.count.mockResolvedValue(0);
    prisma.purchaseOrder.count.mockResolvedValue(0);
    prisma.stockTransfer.count.mockResolvedValue(0);
    await expect(probe.blockers('d1')).resolves.toEqual([]);
  });
});
