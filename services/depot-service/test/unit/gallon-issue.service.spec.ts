import { Logger } from '@nestjs/common';
import { DepotConfigService } from '../../src/config/depot-config.service';
import { GallonIssueService } from '../../src/application/services/gallon-issue.service';
import { InventoryItemType, OwnershipType, StockMovementType } from '../../src/domain/inventory';
import { DepotNotFoundError } from '../../src/domain/errors';
import { ApprovalService } from '../../src/application/services/approval.service';
import { InventoryService } from '../../src/application/services/inventory.service';
import {
  FakeLowStockAlert,
  FakeProductCatalog,
  FakeUntrackedSaleAlert,
  InMemoryApprovalRepository,
  InMemoryDepotRepository,
  InMemoryGallonIssueRepository,
  InMemoryInventoryRepository,
} from '../support/fakes';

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

const GALLON_DEPOSIT_IDR = 20000;
/** I1: the deposit is derived here, never supplied by the caller — so the rate is a stub. */
const configStub = {
  gallonDepositIdr: () => GALLON_DEPOSIT_IDR,
  approvalAutoPassIdr: () => 0,
} as unknown as DepotConfigService;

describe('GallonIssueService', () => {
  let depots: InMemoryDepotRepository;
  let issues: InMemoryGallonIssueRepository;
  let service: GallonIssueService;
  let depotId: string;
  // CA-2-57: the ledger now moves the physical GALON line, so the spec carries a real
  // inventory and a real approval queue rather than stubs — the shortfall path IS an
  // approval, and a stub would let it pass unmeasured.
  let invRepo: InMemoryInventoryRepository;
  let approvalRepo: InMemoryApprovalRepository;

  beforeEach(async () => {
    depots = new InMemoryDepotRepository();
    issues = new InMemoryGallonIssueRepository();
    invRepo = new InMemoryInventoryRepository();
    approvalRepo = new InMemoryApprovalRepository();
    const approvals = new ApprovalService(approvalRepo, depots, configStub);
    const inventory = new InventoryService(
      invRepo,
      depots,
      new FakeLowStockAlert(),
      new FakeUntrackedSaleAlert(),
      new FakeProductCatalog(),
      approvals,
      configStub,
    );
    service = new GallonIssueService(issues, depots, configStub, inventory, approvals);
    depotId = (await depots.create(DEPOT)).id;
  });

  /**
   * I1: fulfilment books the empties a delivery carried out. The deposit is DERIVED here
   * from the depot's own rate and never supplied by the caller — a caller that could name
   * the figure could book money the depot never charged, and this ledger is what every
   * later refund is measured against.
   */
  it('derives the deposit from the depot rate when fulfilment books an issue (I1)', async () => {
    const rec = await service.recordFromOrder(
      depotId,
      { orderId: 'o-1', customerId: 'cu-1', quantity: 3 },
      'order-service',
    );
    expect(rec.depositHeld).toBe(3 * GALLON_DEPOSIT_IDR);
    expect(rec.orderId).toBe('o-1');
    expect(rec.customerId).toBe('cu-1');
    expect(rec.actorId).toBe('order-service');
  });

  // An anonymous counter sale still takes empties off the shelf, so the gallons are booked
  // with nobody named. The depot's outstanding balance has to say so either way.
  it('books an anonymous fulfilment issue with no customer (I1)', async () => {
    const rec = await service.recordFromOrder(
      depotId,
      { orderId: 'o-2', quantity: 1 },
      'order-service',
    );
    expect(rec.customerId).toBeNull();
    expect(rec.depositHeld).toBe(GALLON_DEPOSIT_IDR);
  });

  it('rejects a fulfilment issue against an unknown depot (I1)', async () => {
    await expect(
      service.recordFromOrder(
        '00000000-0000-4000-8000-000000000000',
        { orderId: 'o-3', quantity: 1 },
        'order-service',
      ),
    ).rejects.toBeInstanceOf(DepotNotFoundError);
  });

  // DEP-07: a manual issue carried no key; a double-tapped "Simpan" booked the deposit twice.
  it('the same idempotency key books one issue and moves the stock once (DEP-07)', async () => {
    const first = await service.record(depotId, { quantity: 2, depositHeld: 40000, idempotencyKey: 'key-0001' }, 'staff-1');
    const again = await service.record(depotId, { quantity: 2, depositHeld: 40000, idempotencyKey: 'key-0001' }, 'staff-1');
    expect(again.id).toBe(first.id);
    expect((await issues.listForDepot(depotId, 1, 10)).total).toBe(1);
  });

  describe('S4 · a replay finishes what the first call did not', () => {
    const galon = async (quantity: number) =>
      invRepo.create({
        depotId,
        itemType: InventoryItemType.GALON,
        productId: null,
        label: 'Galon',
        unit: 'galon',
        quantity,
        minimumStock: 0,
        sellPrice: null,
      });

    it('stock move throws once, the retry with the same key moves the stock exactly once', async () => {
      const line = await galon(10);
      jest.spyOn(invRepo, 'applyMovement').mockRejectedValueOnce(new Error('db blip'));
      const input = { quantity: 3, idempotencyKey: 'key-s4-issue' };
      await expect(service.record(depotId, input, 'staff-1')).rejects.toThrow('db blip');
      await service.record(depotId, input, 'staff-1');
      await service.record(depotId, input, 'staff-1');
      expect((await invRepo.findById(line.id))?.quantity).toBe(7);
      expect((await issues.listForDepot(depotId, 1, 10)).total).toBe(1);
    });

    it('two concurrent replays move the stock once', async () => {
      const line = await galon(10);
      const input = { quantity: 3, idempotencyKey: 'key-s4-race' };
      await Promise.all([
        service.record(depotId, input, 'staff-1'),
        service.record(depotId, input, 'staff-1'),
      ]);
      expect((await invRepo.findById(line.id))?.quantity).toBe(7);
    });

    it('a replay on an empty shelf does not raise the shortfall approval twice', async () => {
      await galon(0);
      const input = { quantity: 3, idempotencyKey: 'key-s4-zero' };
      await service.record(depotId, input, 'staff-1');
      await service.record(depotId, input, 'staff-1');
      expect(approvalRepo.rows).toHaveLength(1);
    });

    it('a replay after the shelf is refilled takes no stock and raises the approval once', async () => {
      const line = await galon(0);
      const input = { quantity: 3, idempotencyKey: 'key-s4-refill' };
      await service.record(depotId, input, 'staff-1');
      await invRepo.applyMovement(line.id, {
        itemId: line.id,
        type: StockMovementType.RECEIPT,
        delta: 10,
        quantityBefore: 0,
        quantityAfter: 10,
        reason: 'refill',
        actorId: 'staff-1',
      });
      await service.record(depotId, input, 'staff-1');
      expect((await invRepo.findById(line.id))?.quantity).toBe(10);
      expect(approvalRepo.rows).toHaveLength(1);
      expect(approvalRepo.rows[0].payload).toMatchObject({ shortfallGallons: 3 });
    });

    it('a replay raises the shortfall approval the first call died before raising', async () => {
      await galon(1);
      jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      jest.spyOn(ApprovalService.prototype, 'create').mockRejectedValueOnce(new Error('down'));
      const input = { quantity: 3, idempotencyKey: 'key-s4-lost' };
      await service.record(depotId, input, 'staff-1');
      expect(approvalRepo.rows).toHaveLength(0);
      await service.record(depotId, input, 'staff-1');
      expect(approvalRepo.rows).toHaveLength(1);
      expect(approvalRepo.rows[0].payload).toMatchObject({ shortfallGallons: 2 });
    });

    it('a failing shortfall approval is logged, not thrown', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      await galon(1);
      jest.spyOn(ApprovalService.prototype, 'create').mockRejectedValueOnce(new Error('queue down'));
      const rec = await service.record(depotId, { quantity: 3, idempotencyKey: 'key-s4-appr' }, 's');
      expect(rec.quantity).toBe(3);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('queue down'));
      warn.mockRestore();
    });
  });

  it('a different key, or none, books a new issue (DEP-07)', async () => {
    await service.record(depotId, { quantity: 1, idempotencyKey: 'key-0001' }, 'staff-1');
    await service.record(depotId, { quantity: 1, idempotencyKey: 'key-0002' }, 'staff-1');
    await service.record(depotId, { quantity: 1 }, 'staff-1');
    await service.record(depotId, { quantity: 1 }, 'staff-1');
    expect((await issues.listForDepot(depotId, 1, 10)).total).toBe(4);
  });

  it('rejects recording an issue against an unknown depot', async () => {
    await expect(
      service.record('00000000-0000-4000-8000-000000000000', { quantity: 2 }, 'staff-1'),
    ).rejects.toBeInstanceOf(DepotNotFoundError);
  });

  it('records an issue and rolls it into the depot summary', async () => {
    await service.record(depotId, { quantity: 3, depositHeld: 15000 }, 'staff-1');
    await service.record(depotId, { quantity: 1 }, 'staff-1');

    const summary = await service.summary(depotId);
    expect(summary).toEqual({ issues: 2, gallons: 4, depositHeld: 15000 });

    const page = await service.list(depotId, 1, 20);
    expect(page.total).toBe(2);
    expect(page.items[0].quantity).toBe(1); // newest first
  });
});
