import { ForbiddenException } from '@nestjs/common';
import { AuthenticatedUser, Role } from '@hydromart/platform';

import { InventoryService } from '../../src/application/services/inventory.service';
import { DepotService } from '../../src/application/services/depot.service';
import {
  InventoryItemType,
  OwnershipType,
  ReservationStatus,
  StockMovementType,
} from '../../src/domain/inventory';
import {
  CatalogProductNotFoundError,
  DepotNotFoundError,
  DuplicateInventoryLineError,
  InsufficientStockError,
  InventoryItemNotFoundError,
  InventoryQuantityOutOfRangeError,
  InventoryLineHasSalesError,
  InventoryLineNotEmptyError,
  NegativeStockError,
  ProductLineRequiresProductError,
  ReservationChangedError,
} from '../../src/domain/errors';
import {
  buildTestConfig,
  FakeLowStockAlert,
  FakeProductCatalog,
  FakeUntrackedSaleAlert,
  InMemoryApprovalRepository,
  InMemoryDepotRepository,
  InMemoryInventoryRepository,
} from '../support/fakes';
import { ApprovalService } from '../../src/application/services/approval.service';
import { ApprovalType } from '../../src/domain/approval';

const ACTOR = 'staff-1';
const TOKEN = 'Bearer staff-token';
const PRODUCT_ID = '11111111-1111-1111-1111-111111111111';

describe('InventoryService', () => {
  let depotRepo: InMemoryDepotRepository;
  let invRepo: InMemoryInventoryRepository;
  let alerts: FakeLowStockAlert;
  let untracked: FakeUntrackedSaleAlert;
  let catalog: FakeProductCatalog;
  let inventory: InventoryService;
  let depotId: string;
  let approvalRepo: InMemoryApprovalRepository;
  let approvals: ApprovalService;

  beforeEach(async () => {
    depotRepo = new InMemoryDepotRepository();
    invRepo = new InMemoryInventoryRepository();
    alerts = new FakeLowStockAlert();
    const config = buildTestConfig();
    approvalRepo = new InMemoryApprovalRepository();
    approvals = new ApprovalService(approvalRepo, depotRepo, config);
    untracked = new FakeUntrackedSaleAlert();
    catalog = new FakeProductCatalog();
    inventory = new InventoryService(
      invRepo,
      depotRepo,
      alerts,
      untracked,
      catalog,
      approvals,
      config,
    );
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
    // The catalog knows the product these tests open PRODUK lines for. A line for a
    // product the catalog has never heard of is refused — that case is tested on its own.
    catalog.products.set(PRODUCT_ID, {
      id: PRODUCT_ID,
      name: 'Air Galon 19L',
      sku: 'AIR-19L',
      unit: 'Galon',
      active: true,
    });
  });

  const raw = () => ({
    itemType: InventoryItemType.GALON,
    label: 'Galon 19L',
    unit: 'unit',
    quantity: 100,
    minimumStock: 20,
  });

  // Every depot-scoped read and write checks the depot exists first: without it a typo'd id
  // silently reads an empty depot instead of failing, and a reservation could be booked
  // against nothing at all.
  describe('an unknown depot is refused, not treated as empty', () => {
    const UNKNOWN = '99999999-9999-4999-8999-999999999999';

    it('on every entry point that takes a depot id', async () => {
      await expect(inventory.listForDepot(UNKNOWN, {})).rejects.toBeInstanceOf(DepotNotFoundError);
      await expect(
        inventory.reserveForOrder(
          UNKNOWN,
          'ord-1',
          [{ productId: PRODUCT_ID, quantity: 1 }],
          ACTOR,
        ),
      ).rejects.toBeInstanceOf(DepotNotFoundError);
      await expect(
        inventory.releaseForOrder(UNKNOWN, 'ord-1', [{ productId: PRODUCT_ID, quantity: 1 }]),
      ).rejects.toBeInstanceOf(DepotNotFoundError);
      await expect(
        inventory.listMovementsForDepot(UNKNOWN, { page: 1, limit: 20 }),
      ).rejects.toBeInstanceOf(DepotNotFoundError);
    });
  });

  describe('lines that cannot move', () => {
    it('skips a non-positive quantity and a product this depot does not stock', async () => {
      const reserved = await inventory.reserveForOrder(
        depotId,
        'ord-1',
        [
          { productId: PRODUCT_ID, quantity: 0 },
          { productId: '22222222-2222-4222-8222-222222222222', quantity: 2 },
        ],
        ACTOR,
      );

      expect(reserved.reserved).toEqual([]);
      expect(reserved.skipped).toContain('22222222-2222-4222-8222-222222222222');
    });

    it('skips a non-positive quantity on consume too', async () => {
      const out = await inventory.consumeForOrder(
        depotId,
        'ord-1',
        [{ productId: PRODUCT_ID, quantity: 0 }],
        ACTOR,
      );
      expect(out).toMatchObject({ consumed: [], skipped: [] });
    });

    it('reports a shortfall on an item the plan no longer knows by product', async () => {
      await inventory.createLine(
        depotId,
        { ...raw(), itemType: InventoryItemType.PRODUK, productId: PRODUCT_ID, quantity: 1 },
        ACTOR,
      );
      jest
        .spyOn(invRepo, 'reserveAtomic')
        .mockResolvedValue({ shortfalls: [{ itemId: 'ghost', requested: 5, available: 0 }] });
      await expect(
        inventory.reserveForOrder(
          depotId,
          'ord-9',
          [{ productId: PRODUCT_ID, quantity: 5 }],
          ACTOR,
        ),
      ).rejects.toThrow(/ghost \(need 5, have 0\)/);
    });

    // Audit S-3 and its Q-17 baseline row. Fulfilment used to ask for the depot's line and
    // the retry check one product at a time — five round-trips per cart line before a
    // single write. The number that matters is that neither read grows with the order.
    it('reads lines and prior movements once for the whole order', async () => {
      const productIds = [
        PRODUCT_ID,
        '33333333-3333-4333-8333-333333333333',
        '44444444-4444-4444-8444-444444444444',
      ];
      for (const id of productIds) {
        catalog.products.set(id, {
          id,
          name: 'Air Galon 19L',
          sku: `SKU-${id.slice(0, 4)}`,
          unit: 'Galon',
          active: true,
        });
        await inventory.createLine(
          depotId,
          { ...raw(), itemType: InventoryItemType.PRODUK, productId: id },
          ACTOR,
        );
      }
      invRepo.findLinesCalls = 0;
      invRepo.movementLookupCalls = 0;

      const out = await inventory.consumeForOrder(
        depotId,
        'ord-batch',
        productIds.map((productId) => ({ productId, quantity: 1 })),
        ACTOR,
      );

      expect(out.consumed).toHaveLength(3);
      expect(invRepo.findLinesCalls).toBe(1);
      expect(invRepo.movementLookupCalls).toBe(1);
    });

    it('releasing a product with no line here is a no-op, not an error', async () => {
      const released = await inventory.releaseForOrder(depotId, 'ord-1', [
        { productId: '22222222-2222-4222-8222-222222222222', quantity: 1 },
      ]);

      expect(released.released).toEqual([]);
    });
  });

  it('imports many stock lines, skipping the ones already on the shelf', async () => {
    await inventory.createLine(depotId, raw(), ACTOR);

    const summary = await inventory.importLines(
      depotId,
      [
        raw(), // duplicate of the line above
        { ...raw(), itemType: InventoryItemType.TUTUP, label: 'Tutup galon', quantity: 500 },
        { ...raw(), itemType: InventoryItemType.PRODUK, label: 'Salah', quantity: 1 }, // needs productId
      ],
      ACTOR,
    );

    expect(summary).toMatchObject({ created: 1, skipped: 1, failed: 1 });
    expect(summary.results.map((r) => [r.row, r.status])).toEqual([
      [1, 'skipped'],
      [2, 'created'],
      [3, 'failed'],
    ]);
    const lines = await inventory.listForDepot(depotId, {});
    expect(lines).toHaveLength(2);
  });

  it('creates a raw stock line with an opening RECEIPT movement', async () => {
    const item = await inventory.createLine(depotId, raw(), ACTOR);
    expect(item.quantity).toBe(100);
    expect(item.lowStock).toBe(false);
    const moves = await inventory.movements(item.id);
    expect(moves).toHaveLength(1);
    expect(moves[0].type).toBe(StockMovementType.RECEIPT);
    expect(moves[0].quantityAfter).toBe(100);
  });

  it('rejects a stock line for a missing depot', async () => {
    await expect(
      inventory.createLine('22222222-2222-2222-2222-222222222222', raw(), ACTOR),
    ).rejects.toBeInstanceOf(DepotNotFoundError);
  });

  it('rejects a raw line that carries a productId, and a PRODUK line without one', async () => {
    await expect(
      inventory.createLine(depotId, { ...raw(), productId: PRODUCT_ID }, ACTOR),
    ).rejects.toBeInstanceOf(ProductLineRequiresProductError);
    await expect(
      inventory.createLine(depotId, { ...raw(), itemType: InventoryItemType.PRODUK }, ACTOR),
    ).rejects.toBeInstanceOf(ProductLineRequiresProductError);
  });

  it('rejects a duplicate raw line in the same depot', async () => {
    await inventory.createLine(depotId, raw(), ACTOR);
    await expect(inventory.createLine(depotId, raw(), ACTOR)).rejects.toBeInstanceOf(
      DuplicateInventoryLineError,
    );
  });

  it('allows distinct PRODUK lines and blocks duplicates of the same product', async () => {
    const p = {
      itemType: InventoryItemType.PRODUK,
      label: 'Air RO',
      unit: 'unit',
      quantity: 0,
      minimumStock: 0,
    };
    await inventory.createLine(depotId, { ...p, productId: PRODUCT_ID }, ACTOR);
    await expect(
      inventory.createLine(depotId, { ...p, productId: PRODUCT_ID }, ACTOR),
    ).rejects.toBeInstanceOf(DuplicateInventoryLineError);
  });

  it('adjusts stock by a signed delta and records the movement', async () => {
    const item = await inventory.createLine(depotId, raw(), ACTOR);
    const after = await inventory.adjust(item.id, -30, 'broken', ACTOR);
    expect(after.quantity).toBe(70);
    const moves = await inventory.movements(item.id);
    expect(moves[0].type).toBe(StockMovementType.ADJUSTMENT);
    expect(moves[0].delta).toBe(-30);
  });

  // CA-2-21. Two staff correcting the same line at the same time both read 100; the write
  // used to be the finished number, so whichever saved second wrote 100-30 or 100-10 over
  // the other and one correction vanished from the shelf count while both stayed in the
  // ledger. Interleaved here on purpose: they start together and land together.
  it('keeps both of two adjustments that start from the same read', async () => {
    const item = await inventory.createLine(depotId, raw(), ACTOR);
    await Promise.all([
      inventory.adjust(item.id, -30, 'pecah', ACTOR),
      inventory.adjust(item.id, -10, 'bocor', ACTOR),
    ]);
    expect((await inventory.get(item.id)).quantity).toBe(60);
    const moves = await inventory.movements(item.id);
    // And the ledger tells the same story the shelf does: 100 -> 70 -> 60, no overlap.
    const adjustments = moves.filter((m) => m.type === StockMovementType.ADJUSTMENT);
    expect(adjustments.map((m) => m.quantityAfter).sort((a, b) => a - b)).toEqual([60, 70]);
  });

  it('refuses an adjustment that would go negative', async () => {
    const item = await inventory.createLine(depotId, raw(), ACTOR);
    await expect(inventory.adjust(item.id, -200, null, ACTOR)).rejects.toBeInstanceOf(
      NegativeStockError,
    );
  });

  it('rejects an out-of-range opening count before creating a stock line', async () => {
    await expect(
      inventory.createLine(depotId, { ...raw(), quantity: 2_147_483_648 }, ACTOR),
    ).rejects.toBeInstanceOf(InventoryQuantityOutOfRangeError);
    expect(invRepo.items).toHaveLength(0);
  });

  it('reconciles to a physical count via opname, recording variance', async () => {
    const item = await inventory.createLine(depotId, raw(), ACTOR);
    const after = await inventory.opname(item.id, 95, 'monthly', ACTOR);
    expect(after.quantity).toBe(95);
    const moves = await inventory.movements(item.id);
    expect(moves[0].type).toBe(StockMovementType.OPNAME);
    expect(moves[0].delta).toBe(-5);
  });

  /*
   * CA-2-64: an opname can leave the depot owing more stock than it holds.
   *
   * The count is NOT refused, and these pin that. `reserved` is what customers have
   * already paid for or queued for; the shelf is what it is, and a service that rejected
   * "I counted 5" because the ledger promised 20 would make the ledger the authority over
   * the building — and write a movement row nobody counted.
   *
   * What was missing is that nobody was told. Reservations quietly outran the stock, the
   * shortfall surfaced when a courier reached an empty shelf, and the only trace was a
   * negative `available` on a screen that renders it as "0 tersedia".
   */
  it('lets the count stand below what is reserved, and raises the shortfall', async () => {
    const item = await inventory.createLine(depotId, raw(), ACTOR);
    // Set the hold directly: `reserveForOrder` works through PRODUK lines and a catalogue
    // lookup, and what this is about is the column, not how it came to be held.
    invRepo.items.find((i) => i.id === item.id)!.reserved = 40;

    const after = await inventory.opname(item.id, 5, 'monthly', ACTOR);

    // The count stands. Reality is not negotiable with the ledger.
    expect(after.quantity).toBe(5);
    const raised = approvalRepo.rows.filter((a) => a.title.startsWith('Stok kurang dari pesanan'));
    expect(raised).toHaveLength(1);
    expect(raised[0].payload).toMatchObject({ counted: 5, reserved: 40, shortfall: 35 });
  });

  /*
   * Side channel, so it fails open — and loudly. The count has already been written by the
   * time this runs; refusing it because the warning could not be raised would throw away a
   * physical count somebody walked the shelves for.
   */
  it('still records the count when the shortfall cannot be raised', async () => {
    const item = await inventory.createLine(depotId, raw(), ACTOR);
    invRepo.items.find((i) => i.id === item.id)!.reserved = 40;
    jest.spyOn(approvalRepo, 'create').mockRejectedValue(new Error('approvals down'));

    await expect(inventory.opname(item.id, 5, null, ACTOR)).resolves.toMatchObject({
      quantity: 5,
    });
    jest.restoreAllMocks();
  });

  it('says nothing when the count still covers what is reserved', async () => {
    const item = await inventory.createLine(depotId, raw(), ACTOR);
    invRepo.items.find((i) => i.id === item.id)!.reserved = 40;

    await inventory.opname(item.id, 40, null, ACTOR);

    expect(approvalRepo.rows.filter((a) => a.title.startsWith('Stok kurang'))).toHaveLength(0);
  });

  it('still reconciles the count when raising the variance approval fails (side channel)', async () => {
    const item = await inventory.createLine(
      depotId,
      { ...raw(), sellPrice: 50_000 } as never,
      ACTOR,
    );
    // 10 short at Rp50.000 = Rp500.000, over the auto-pass limit, so an approval is attempted.
    jest.spyOn(approvalRepo, 'create').mockRejectedValueOnce(new Error('approvals down'));

    const after = await inventory.opname(item.id, 90, 'recount', ACTOR);

    expect(after.quantity).toBe(90);
  });

  it('HD-17B: raises stock.low once when a line crosses below its minimum, without the line having to be sold twice', async () => {
    const emit = jest.fn(async () => undefined);
    const withEvents = new InventoryService(
      invRepo,
      depotRepo,
      alerts,
      untracked,
      catalog,
      approvals,
      buildTestConfig(),
      { emit } as never,
    );
    const item = await withEvents.createLine(depotId, raw(), ACTOR);
    await withEvents.adjust(item.id, -85, 'sales', ACTOR); // 100 -> 15
    await withEvents.adjust(item.id, -1, 'sales', ACTOR); // already low: no new edge
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'stock.low',
        payload: expect.objectContaining({ depotId, itemId: item.id, onHand: 15, reorderPoint: 20, unit: 'unit' }),
      }),
    );
    const id = (emit.mock.calls[0] as unknown as [{ eventId: string }])[0].eventId;
    expect(id.startsWith(`stock.low:${depotId}:${item.id}:`)).toBe(true);
    expect(id.split(":").pop()).toMatch(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);
  });

  it('flags low stock and lists it', async () => {
    const item = await inventory.createLine(depotId, raw(), ACTOR);
    await inventory.adjust(item.id, -85, 'sales', ACTOR); // 100 -> 15, below minimum 20
    const low = await inventory.listLowStock(depotId);
    expect(low).toHaveLength(1);
    expect(low[0].lowStock).toBe(true);
  });

  it('404s operating on a missing item', async () => {
    await expect(
      inventory.adjust('33333333-3333-3333-3333-333333333333', 1, null, ACTOR),
    ).rejects.toBeInstanceOf(InventoryItemNotFoundError);
  });

  const produkLine = (productId: string, quantity: number) =>
    inventory.createLine(
      depotId,
      {
        itemType: InventoryItemType.PRODUK,
        productId,
        label: 'Air RO',
        unit: 'unit',
        quantity,
        minimumStock: 0,
      },
      ACTOR,
    );

  // A PRODUK line points at a catalog product by id. Nothing used to check that the id
  // led anywhere, so a hand-typed UUID produced a line no order would ever match, and a
  // hand-typed label drifted from the catalog the moment anyone renamed the product.
  describe('a PRODUK line is validated and named by the catalog', () => {
    it('refuses a product the catalog does not have', async () => {
      const ghost = '77777777-7777-4777-8777-777777777777';
      await expect(produkLine(ghost, 5)).rejects.toBeInstanceOf(CatalogProductNotFoundError);
      expect(await invRepo.listForDepot(depotId, {})).toHaveLength(0);
    });

    it('takes the catalog name and unit over whatever was typed', async () => {
      const line = await produkLine(PRODUCT_ID, 5);
      expect(line.label).toBe('Air Galon 19L'); // typed 'Air RO'
      expect(line.unit).toBe('Galon'); // typed 'unit'
    });

    // Fail open: product-service being down must not stop a depot from registering stock.
    it('accepts the typed label when the catalog is unreachable', async () => {
      catalog.unavailable = true;
      const line = await produkLine(PRODUCT_ID, 5);
      expect(line.label).toBe('Air RO');
      expect(line.unit).toBe('unit');
    });

    // An import file identifies a product by the code printed on the shelf. Requiring a
    // UUID was why the CSV wizard was, in practice, unusable.
    it('resolves a row that carries a sku instead of an id', async () => {
      const line = await inventory.createLine(
        depotId,
        {
          itemType: InventoryItemType.PRODUK,
          sku: 'AIR-19L',
          label: 'apa saja',
          unit: 'x',
          quantity: 7,
          minimumStock: 0,
        },
        ACTOR,
      );
      expect(line.productId).toBe(PRODUCT_ID);
      expect(line.label).toBe('Air Galon 19L');
      expect(line.quantity).toBe(7);
    });

    it('refuses a sku the catalog does not have', async () => {
      await expect(
        inventory.createLine(
          depotId,
          {
            itemType: InventoryItemType.PRODUK,
            sku: 'TIDAK-ADA',
            label: 'x',
            unit: 'x',
            quantity: 0,
            minimumStock: 0,
          },
          ACTOR,
        ),
      ).rejects.toBeInstanceOf(CatalogProductNotFoundError);
    });

    // With only a SKU there is no id to fall back to, so this one cannot fail open.
    it('refuses a sku row when the catalog is unreachable', async () => {
      catalog.unavailable = true;
      await expect(
        inventory.createLine(
          depotId,
          {
            itemType: InventoryItemType.PRODUK,
            sku: 'AIR-19L',
            label: 'x',
            unit: 'x',
            quantity: 0,
            minimumStock: 0,
          },
          ACTOR,
        ),
      ).rejects.toBeInstanceOf(CatalogProductNotFoundError);
    });

    it('never asks the catalog about a raw stock line', async () => {
      catalog.unavailable = true; // would fail the lookup if one were made
      const line = await inventory.createLine(depotId, raw(), ACTOR);
      expect(line.label).toBe('Galon 19L');
    });
  });

  // A mis-created line used to be permanent: nothing in any console could remove it.
  describe('deleting a stock line', () => {
    it('removes a line that never held stock or sold anything', async () => {
      const line = await inventory.createLine(depotId, { ...raw(), quantity: 0 }, ACTOR);
      await inventory.deleteLine(line.id);
      expect(await inventory.listForDepot(depotId, {})).toHaveLength(0);
    });

    // Deleting a line with stock on it would make the discrepancy disappear rather than
    // explain it. Count it to zero first — that leaves an OPNAME movement saying so.
    it('refuses while stock is still on the line', async () => {
      const line = await inventory.createLine(depotId, raw(), ACTOR);
      await expect(inventory.deleteLine(line.id)).rejects.toBeInstanceOf(
        InventoryLineNotEmptyError,
      );
    });

    it('refuses while an order still holds units', async () => {
      const line = await produkLine(PRODUCT_ID, 5);
      await inventory.reserveForOrder(
        depotId,
        ORDER,
        [{ productId: PRODUCT_ID, quantity: 5 }],
        ACTOR,
      );
      await inventory.adjust(line.id, -0, null, ACTOR).catch(() => undefined);
      await expect(inventory.deleteLine(line.id)).rejects.toBeInstanceOf(
        InventoryLineNotEmptyError,
      );
    });

    // Movements cascade on delete, so a line that ever sold would take the depot's sales
    // record with it. Those are hidden by deactivating the product, never deleted.
    it('refuses a line that has recorded sales, even when it is empty now', async () => {
      const line = await produkLine(PRODUCT_ID, 2);
      await inventory.consumeForOrder(
        depotId,
        ORDER,
        [{ productId: PRODUCT_ID, quantity: 2 }],
        ACTOR,
      );
      expect((await inventory.get(line.id)).quantity).toBe(0);
      await expect(inventory.deleteLine(line.id)).rejects.toBeInstanceOf(
        InventoryLineHasSalesError,
      );
    });

    it('refuses an item id that does not exist', async () => {
      await expect(
        inventory.deleteLine('99999999-9999-4999-8999-999999999999'),
      ).rejects.toBeInstanceOf(InventoryItemNotFoundError);
    });
  });

  // "Dipesan" was a bare number with nothing behind it: an operator seeing 0 available on a
  // full shelf had no way to find which orders were holding it.
  describe('reservation drill-down', () => {
    it('lists the active holds on a line', async () => {
      await produkLine(PRODUCT_ID, 10);
      await inventory.reserveForOrder(
        depotId,
        ORDER,
        [{ productId: PRODUCT_ID, quantity: 3 }],
        ACTOR,
      );
      const [item] = await inventory.listForDepot(depotId, {});
      const holds = await inventory.listReservations(item.id);
      expect(holds).toHaveLength(1);
      expect(holds[0]).toMatchObject({ orderId: ORDER, quantity: 3 });
    });

    it('refuses an item id that does not exist', async () => {
      await expect(
        inventory.listReservations('99999999-9999-4999-8999-999999999999'),
      ).rejects.toBeInstanceOf(InventoryItemNotFoundError);
    });
  });

  /*
   * Staff call an order by its number, and a depot by its name. A ledger line used to read
   * "Order 4444…" and a reservation carried only the order's id.
   */
  describe('orders and depots read by number and name, not by id', () => {
    const OTHER_ORDER = '55555555-5555-4555-8555-555555555555';
    let numbers: { numbersOf: jest.Mock };
    let named: InventoryService;

    beforeEach(() => {
      numbers = { numbersOf: jest.fn(async () => new Map([[ORDER, 'HM-20261220-0001']])) };
      named = new InventoryService(
        invRepo,
        depotRepo,
        alerts,
        untracked,
        catalog,
        approvals,
        buildTestConfig(),
        undefined,
        numbers,
      );
    });

    it('gives each reservation its order number, and null where there is none', async () => {
      const line = await produkLine(PRODUCT_ID, 10);
      await named.reserveForOrder(depotId, ORDER, [{ productId: PRODUCT_ID, quantity: 3 }], ACTOR);
      await named.reserveForOrder(depotId, OTHER_ORDER, [{ productId: PRODUCT_ID, quantity: 1 }], ACTOR);
      const holds = await named.listReservations(line.id);
      expect(holds.map((h) => [h.orderId, h.orderNumber]).sort()).toEqual([
        [ORDER, 'HM-20261220-0001'],
        [OTHER_ORDER, null],
      ]);
    });

    it('asks for no numbers when nothing is reserved, and reads null without the port', async () => {
      const line = await produkLine(PRODUCT_ID, 10);
      expect(await named.listReservations(line.id)).toEqual([]);
      expect(numbers.numbersOf).not.toHaveBeenCalled();

      await inventory.reserveForOrder(depotId, ORDER, [{ productId: PRODUCT_ID, quantity: 1 }], ACTOR);
      const [hold] = await inventory.listReservations(line.id);
      expect(hold.orderNumber).toBeNull();
    });

    it('reads a ledger line in words: the order number, the depot name, Indonesian', async () => {
      const line = await produkLine(PRODUCT_ID, 10);
      await named.consumeForOrder(depotId, ORDER, [{ productId: PRODUCT_ID, quantity: 2 }], ACTOR);
      await named.restockForOrder(depotId, ORDER, [{ productId: PRODUCT_ID, quantity: 2 }], ACTOR);
      await named.adjust(line.id, 1, `Transfer TRF-1 → depot ${depotId}`, ACTOR);
      await named.adjust(line.id, 1, `Koreksi ${OTHER_ORDER}`, ACTOR);

      const reasons = (await named.movements(line.id)).map((m) => m.reason);
      expect(reasons).toEqual(
        expect.arrayContaining([
          'Saldo awal',
          'Pesanan HM-20261220-0001',
          'Pesanan dibatalkan HM-20261220-0001',
          'Transfer TRF-1 → depot Depot Cikini',
          'Koreksi (nomor tidak terbaca)',
        ]),
      );
      expect(reasons.join(' ')).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
      );
    });

    // writeMovementOnce finds a void's put-back again by its exact reason; only the reading changes.
    it('keeps the stored reason as it was written', async () => {
      const line = await produkLine(PRODUCT_ID, 10);
      await named.consumeForOrder(depotId, ORDER, [{ productId: PRODUCT_ID, quantity: 2 }], ACTOR);
      const stored = (await invRepo.listMovements(line.id)).map((m) => m.reason);
      expect(stored).toEqual(expect.arrayContaining(['Opening balance', `Order ${ORDER}`]));
    });

    it('reads the depot-wide ledger the same way', async () => {
      await produkLine(PRODUCT_ID, 10);
      await named.consumeForOrder(depotId, ORDER, [{ productId: PRODUCT_ID, quantity: 2 }], ACTOR);
      const page = await named.listMovementsForDepot(depotId, { page: 1, limit: 20 });
      expect(page.items.map((m) => m.reason)).toEqual(
        expect.arrayContaining(['Saldo awal', 'Pesanan HM-20261220-0001']),
      );
    });

    it('leaves a reason with nothing to read back untouched, and asks nobody', async () => {
      const line = await produkLine(PRODUCT_ID, 10);
      await named.adjust(line.id, 1, 'dihitung ulang', ACTOR);
      const rows = await invRepo.listMovements(line.id);
      const onlyCounted = rows.filter((r) => r.reason === 'dihitung ulang');
      jest.spyOn(invRepo, 'listMovements').mockResolvedValueOnce(onlyCounted);
      const read = await named.movements(line.id);
      expect(read).toEqual(onlyCounted);
      expect(read[0]).toBe(onlyCounted[0]);
      expect(numbers.numbersOf).not.toHaveBeenCalled();
    });

    it('puts the order number on an untracked-sale warning', async () => {
      const UNSTOCKED = '88888888-8888-4888-8888-888888888888';
      await named.consumeForOrder(depotId, ORDER, [{ productId: UNSTOCKED, quantity: 1 }], ACTOR);
      await named.reserveForOrder(depotId, OTHER_ORDER, [{ productId: UNSTOCKED, quantity: 1 }], ACTOR);
      expect(untracked.emitted.map((a) => [a.stage, a.orderNumber])).toEqual([
        ['COMPLETION', 'HM-20261220-0001'],
        ['CHECKOUT', null],
      ]);
    });
  });

  // A line copies the product's name when it is opened, so the catalog has to push its
  // edits here or every depot keeps showing a name the catalog stopped using.
  describe('a catalog change reaches the lines that copied it', () => {
    it('renames the line in every depot at once', async () => {
      const second = await new DepotService(depotRepo).create({
        code: 'JKT-02',
        name: 'Depot Menteng',
        ownershipType: OwnershipType.HKP,
        address: 'b',
        city: 'Jakarta',
        province: 'DKI Jakarta',
        lat: -6.2,
        lng: 106.8,
        serviceRadiusKm: 5,
        deliveryFee: 5000,
        minOrderAmount: null,
        ownerId: null,
        operatingHours: {},
        holidays: [],
      });
      await produkLine(PRODUCT_ID, 10);
      await inventory.createLine(
        second.id,
        {
          itemType: InventoryItemType.PRODUK,
          productId: PRODUCT_ID,
          label: 'x',
          unit: 'x',
          quantity: 1,
          minimumStock: 0,
        },
        ACTOR,
      );

      const result = await inventory.applyProductChange({
        productId: PRODUCT_ID,
        name: 'Air Galon 19,2L',
        unit: 'Galon',
        active: true,
      });

      expect(result.renamed).toBe(2);
      const labels = [
        ...(await inventory.listForDepot(depotId, {})),
        ...(await inventory.listForDepot(second.id, {})),
      ].map((i) => i.label);
      expect(labels).toEqual(['Air Galon 19,2L', 'Air Galon 19,2L']);
    });

    // Hidden, not deleted: the movement ledger is the depot's record of what it sold, and
    // an order placed before the product was switched off still has to settle.
    it('hides the line from the operator but keeps it settleable', async () => {
      const line = await produkLine(PRODUCT_ID, 10);
      await inventory.reserveForOrder(
        depotId,
        ORDER,
        [{ productId: PRODUCT_ID, quantity: 2 }],
        ACTOR,
      );

      await inventory.applyProductChange({
        productId: PRODUCT_ID,
        name: 'Air Galon 19L',
        unit: 'Galon',
        active: false,
      });

      expect(await inventory.listForDepot(depotId, {})).toHaveLength(0);
      const settled = await inventory.consumeForOrder(
        depotId,
        ORDER,
        [{ productId: PRODUCT_ID, quantity: 2 }],
        ACTOR,
      );
      expect(settled.consumed).toEqual([PRODUCT_ID]);
      expect((await inventory.get(line.id)).quantity).toBe(8);
    });

    it('brings the line back when the product is switched on again', async () => {
      await produkLine(PRODUCT_ID, 10);
      const change = { productId: PRODUCT_ID, name: 'Air Galon 19L', unit: 'Galon' };
      await inventory.applyProductChange({ ...change, active: false });
      await inventory.applyProductChange({ ...change, active: true });
      expect(await inventory.listForDepot(depotId, {})).toHaveLength(1);
    });

    // product-service pushes every change and cannot know which products a depot stocks.
    it('is a no-op for a product no depot stocks', async () => {
      await expect(
        inventory.applyProductChange({
          productId: '99999999-9999-4999-8999-999999999999',
          name: 'x',
          unit: 'x',
          active: true,
        }),
      ).resolves.toEqual({ renamed: 0, hidden: 0 });
    });
  });

  // Decision: a product with no stock line still sells — refusing a customer's order over
  // missing paperwork is worse than an untracked deduction. But it must never be silent.
  describe('an untracked sale warns the depot', () => {
    const UNSTOCKED = '88888888-8888-4888-8888-888888888888';

    it('emits one alert naming every product that had no line', async () => {
      await produkLine(PRODUCT_ID, 100);
      const result = await inventory.consumeForOrder(
        depotId,
        ORDER,
        [
          { productId: PRODUCT_ID, quantity: 2 },
          { productId: UNSTOCKED, quantity: 3 },
        ],
        ACTOR,
      );
      expect(result.consumed).toEqual([PRODUCT_ID]);
      expect(result.skipped).toEqual([UNSTOCKED]);
      expect(untracked.emitted).toHaveLength(1);
      expect(untracked.emitted[0]).toMatchObject({
        depotId,
        orderId: ORDER,
        productIds: [UNSTOCKED],
        stage: 'COMPLETION',
      });
    });

    /*
     * K2.6 — the warning arrives when the sale is PROMISED, not hours later.
     *
     * `reserveForOrder` already knew: it pushes a product with no stock line onto `skipped`
     * and lets the checkout through, which is right — a customer's order must not fail
     * because paperwork is missing. What was wrong is that the only alert fired from
     * `consumeForOrder`, at completion, with the goods already gone and nothing left for
     * the operator to decide.
     */
    it('warns at checkout, when the sale is promised and still fixable', async () => {
      await produkLine(PRODUCT_ID, 100);
      const result = await inventory.reserveForOrder(
        depotId,
        ORDER,
        [
          { productId: PRODUCT_ID, quantity: 2 },
          { productId: UNSTOCKED, quantity: 3 },
        ],
        ACTOR,
      );
      expect(result.reserved).toEqual([PRODUCT_ID]);
      expect(result.skipped).toEqual([UNSTOCKED]);
      expect(untracked.emitted).toHaveLength(1);
      expect(untracked.emitted[0]).toMatchObject({
        orderId: ORDER,
        productIds: [UNSTOCKED],
        // Named, because the same order raises this twice and the second would otherwise
        // read as a duplicate of the first. The first is the actionable one.
        stage: 'CHECKOUT',
      });
    });

    it('a reservation with every product stocked stays quiet', async () => {
      await produkLine(PRODUCT_ID, 100);
      await inventory.reserveForOrder(
        depotId,
        ORDER,
        [{ productId: PRODUCT_ID, quantity: 1 }],
        ACTOR,
      );
      expect(untracked.emitted).toHaveLength(0);
    });

    // Same contract as the completion alert: a failed warning must not fail the checkout.
    it('holds the stock even when the checkout alert throws', async () => {
      untracked.throws = true;
      await produkLine(PRODUCT_ID, 10);
      const result = await inventory.reserveForOrder(
        depotId,
        ORDER,
        [
          { productId: PRODUCT_ID, quantity: 4 },
          { productId: UNSTOCKED, quantity: 1 },
        ],
        ACTOR,
      );
      expect(result.reserved).toEqual([PRODUCT_ID]);
      expect(result.skipped).toEqual([UNSTOCKED]);
    });

    it('stays quiet when every product had a line', async () => {
      await produkLine(PRODUCT_ID, 100);
      await inventory.consumeForOrder(
        depotId,
        ORDER,
        [{ productId: PRODUCT_ID, quantity: 1 }],
        ACTOR,
      );
      expect(untracked.emitted).toHaveLength(0);
    });

    // The warning is a side-effect of the sale, not a condition of it.
    it('completes the sale even when the alert throws', async () => {
      untracked.throws = true;
      await produkLine(PRODUCT_ID, 10);
      const result = await inventory.consumeForOrder(
        depotId,
        ORDER,
        [
          { productId: PRODUCT_ID, quantity: 4 },
          { productId: UNSTOCKED, quantity: 1 },
        ],
        ACTOR,
      );
      expect(result.consumed).toEqual([PRODUCT_ID]);
      expect((await inventory.get((await invRepo.listForDepot(depotId, {}))[0].id)).quantity).toBe(
        6,
      );
    });
  });

  it('consumes sold quantities from PRODUK lines on order completion', async () => {
    const line = await produkLine(PRODUCT_ID, 100);
    const result = await inventory.consumeForOrder(
      depotId,
      'order-1',
      [{ productId: PRODUCT_ID, quantity: 3 }],
      ACTOR,
    );
    expect(result.consumed).toEqual([PRODUCT_ID]);
    expect(result.skipped).toEqual([]);
    expect((await inventory.get(line.id)).quantity).toBe(97);
    // The stored text, which the screen reads back in words (see "orders and depots read…").
    const moves = await invRepo.listMovements(line.id);
    expect(moves[0].type).toBe(StockMovementType.SALE);
    expect(moves[0].delta).toBe(-3);
    expect(moves[0].reason).toBe('Order order-1');
  });

  describe('restockForOrder', () => {
    it('puts a voided counter sale back on the shelf', async () => {
      const line = await produkLine(PRODUCT_ID, 100);
      await inventory.consumeForOrder(
        depotId,
        'order-v',
        [{ productId: PRODUCT_ID, quantity: 3 }],
        ACTOR,
      );
      expect((await inventory.get(line.id)).quantity).toBe(97);

      const result = await inventory.restockForOrder(
        depotId,
        'order-v',
        [{ productId: PRODUCT_ID, quantity: 3 }],
        ACTOR,
      );

      expect(result.restocked).toEqual([PRODUCT_ID]);
      expect((await inventory.get(line.id)).quantity).toBe(100);
    });

    // An ADJUSTMENT with no orderId: the unique (item, order) index already holds the sale's
    // own row, and reusing that key would erase the fact that the sale ever happened.
    it('leaves the original SALE movement intact beside the put-back', async () => {
      const line = await produkLine(PRODUCT_ID, 50);
      await inventory.consumeForOrder(
        depotId,
        'order-w',
        [{ productId: PRODUCT_ID, quantity: 2 }],
        ACTOR,
      );
      await inventory.restockForOrder(
        depotId,
        'order-w',
        [{ productId: PRODUCT_ID, quantity: 2 }],
        ACTOR,
      );

      // Stored, not as read: a retried void finds its put-back by this exact text.
      const moves = await invRepo.listMovements(line.id);
      const sale = moves.find((m) => m.type === StockMovementType.SALE);
      const back = moves.find((m) => m.type === StockMovementType.ADJUSTMENT);
      expect(sale?.delta).toBe(-2);
      expect(back?.delta).toBe(2);
      expect(back?.reason).toBe('Void order order-w');
    });

    it('consume then restock are both recorded: the void is not blocked by the sale row', async () => {
      const line = await produkLine(PRODUCT_ID, 20);
      const items = [{ productId: PRODUCT_ID, quantity: 4 }];
      await inventory.consumeForOrder(depotId, 'order-cr', items, ACTOR);
      await inventory.restockForOrder(depotId, 'order-cr', items, ACTOR);
      const moves = await invRepo.listMovements(line.id);
      expect(moves.filter((m) => m.type === StockMovementType.SALE)).toHaveLength(1);
      expect(moves.filter((m) => m.reason === 'Void order order-cr')).toHaveLength(1);
      expect((await inventory.get(line.id)).quantity).toBe(20);
    });

    it('a retried restock (same order) does not put the stock back twice', async () => {
      const line = await produkLine(PRODUCT_ID, 20);
      const items = [{ productId: PRODUCT_ID, quantity: 4 }];
      await inventory.consumeForOrder(depotId, 'order-rt', items, ACTOR);
      await inventory.restockForOrder(depotId, 'order-rt', items, ACTOR);
      const again = await inventory.restockForOrder(depotId, 'order-rt', items, ACTOR);
      expect((await inventory.get(line.id)).quantity).toBe(20);
      expect(again.restocked).toEqual([PRODUCT_ID]);
    });

    it('two concurrent restocks of the same order put the stock back once', async () => {
      const line = await produkLine(PRODUCT_ID, 20);
      const items = [{ productId: PRODUCT_ID, quantity: 4 }];
      await inventory.consumeForOrder(depotId, 'order-cc', items, ACTOR);
      await Promise.all([
        inventory.restockForOrder(depotId, 'order-cc', items, ACTOR),
        inventory.restockForOrder(depotId, 'order-cc', items, ACTOR),
      ]);
      expect((await inventory.get(line.id)).quantity).toBe(20);
    });

    it('two lines of the same product are put back together, not skipped as a repeat', async () => {
      const line = await produkLine(PRODUCT_ID, 20);
      await inventory.consumeForOrder(
        depotId,
        'order-dp',
        [{ productId: PRODUCT_ID, quantity: 5 }],
        ACTOR,
      );
      await inventory.restockForOrder(
        depotId,
        'order-dp',
        [
          { productId: PRODUCT_ID, quantity: 2 },
          { productId: PRODUCT_ID, quantity: 3 },
        ],
        ACTOR,
      );
      expect((await inventory.get(line.id)).quantity).toBe(20);
    });

    it('skips a product this depot does not stock and a zero line, never erroring', async () => {
      const unstocked = '99999999-9999-9999-9999-999999999999';
      await produkLine(PRODUCT_ID, 10);
      const result = await inventory.restockForOrder(
        depotId,
        'order-x',
        [
          { productId: unstocked, quantity: 1 },
          { productId: PRODUCT_ID, quantity: 0 },
        ],
        ACTOR,
      );
      expect(result.restocked).toEqual([]);
      expect(result.skipped).toEqual([unstocked]);
    });

    it('rejects a depot that does not exist', async () => {
      await expect(
        inventory.restockForOrder('11111111-1111-4111-8111-111111111119', 'o', [], ACTOR),
      ).rejects.toBeInstanceOf(DepotNotFoundError);
    });

    // INV-1. A counter sale voided while its stock consume was still owed: the void cancels the
    // consume, so no SALE is ever booked and nothing left the shelf. The put-back used to be
    // written anyway, putting units on the books that never left, and the checkout hold stayed
    // ACTIVE for good. The restock now follows what happened to each line.
    describe('a sale voided before its consume landed (INV-1)', () => {
      const SOLD = [{ productId: PRODUCT_ID, quantity: 4 }];
      const movementsOf = (itemId: string) => invRepo.moves.filter((m) => m.itemId === itemId);

      it('releases the hold, leaves the shelf count alone and marks the line for the order', async () => {
        const line = await produkLine(PRODUCT_ID, 20);
        await inventory.reserveForOrder(depotId, 'order-nc', SOLD, ACTOR);
        expect((await inventory.get(line.id)).reserved).toBe(4);

        const result = await inventory.restockForOrder(depotId, 'order-nc', SOLD, ACTOR);

        expect(result).toEqual({
          orderId: 'order-nc',
          depotId,
          restocked: [],
          released: [PRODUCT_ID],
          skipped: [],
        });
        const after = await inventory.get(line.id);
        expect(after.quantity).toBe(20); // nothing was taken, so nothing is put back
        expect(after.reserved).toBe(0);
        expect(invRepo.reservations[0].status).toBe(ReservationStatus.RELEASED);
        // The opening balance, then only the zero-delta marker: no put-back, no SALE.
        const moves = movementsOf(line.id);
        expect(moves.map((m) => m.type)).toEqual([
          StockMovementType.RECEIPT,
          StockMovementType.ADJUSTMENT,
        ]);
        expect(moves[1]).toMatchObject({
          delta: 0,
          orderId: 'order-nc',
          quantityBefore: 20,
          quantityAfter: 20,
          reason: 'Void order order-nc',
        });
      });

      it('a consume that lands after the void books no sale and takes nothing off the shelf', async () => {
        const line = await produkLine(PRODUCT_ID, 20);
        await inventory.reserveForOrder(depotId, 'order-late', SOLD, ACTOR);
        await inventory.restockForOrder(depotId, 'order-late', SOLD, ACTOR);

        // The consume that was already on its way when the cashier voided the sale.
        await inventory.consumeForOrder(depotId, 'order-late', SOLD, ACTOR);

        const after = await inventory.get(line.id);
        expect(after.quantity).toBe(20);
        expect(after.reserved).toBe(0);
        expect(movementsOf(line.id).some((m) => m.type === StockMovementType.SALE)).toBe(false);
        expect(invRepo.reservations[0].status).toBe(ReservationStatus.RELEASED);
      });

      it('a replay finds nothing left to undo and releases nothing twice', async () => {
        const line = await produkLine(PRODUCT_ID, 20);
        await inventory.reserveForOrder(depotId, 'order-nc', SOLD, ACTOR);
        await inventory.restockForOrder(depotId, 'order-nc', SOLD, ACTOR);

        const again = await inventory.restockForOrder(depotId, 'order-nc', SOLD, ACTOR);

        expect(again).toMatchObject({ restocked: [], released: [], skipped: [PRODUCT_ID] });
        const after = await inventory.get(line.id);
        expect(after.reserved).toBe(0); // not -4: the hold gave its units back once
        expect(after.quantity).toBe(20);
        expect(movementsOf(line.id)).toHaveLength(2); // the opening balance and one marker
      });

      it('with neither a sale nor a hold nothing is undone, and the line is still marked', async () => {
        const line = await produkLine(PRODUCT_ID, 20);

        const result = await inventory.restockForOrder(depotId, 'order-none', SOLD, ACTOR);

        expect(result).toMatchObject({ restocked: [], released: [], skipped: [PRODUCT_ID] });
        expect((await inventory.get(line.id)).quantity).toBe(20);
        const moves = movementsOf(line.id);
        expect(moves).toHaveLength(2);
        expect(moves[1]).toMatchObject({ delta: 0, orderId: 'order-none' });
      });

      it('a booked sale is put back and its settled hold is left alone', async () => {
        const line = await produkLine(PRODUCT_ID, 20);
        await inventory.reserveForOrder(depotId, 'order-sold', SOLD, ACTOR);
        await inventory.consumeForOrder(depotId, 'order-sold', SOLD, ACTOR);
        expect((await inventory.get(line.id)).quantity).toBe(16);

        const result = await inventory.restockForOrder(depotId, 'order-sold', SOLD, ACTOR);

        expect(result).toMatchObject({ restocked: [PRODUCT_ID], released: [], skipped: [] });
        const after = await inventory.get(line.id);
        expect(after.quantity).toBe(20);
        expect(after.reserved).toBe(0);
        expect(invRepo.reservations[0].status).toBe(ReservationStatus.CONSUMED);
      });

      it('decides every line of one order on its own', async () => {
        const other = '55555555-5555-5555-5555-555555555555';
        catalog.products.set(other, { id: other, name: 'B', sku: 'B-1', unit: 'unit', active: true });
        const sold = await produkLine(PRODUCT_ID, 20);
        const unsold = await inventory.createLine(
          depotId,
          {
            itemType: InventoryItemType.PRODUK,
            productId: other,
            label: 'B',
            unit: 'unit',
            quantity: 10,
            minimumStock: 0,
          },
          ACTOR,
        );
        const items = [
          { productId: PRODUCT_ID, quantity: 4 },
          { productId: other, quantity: 2 },
        ];
        await inventory.reserveForOrder(depotId, 'order-mix', items, ACTOR);
        // Only the first line's consume landed.
        await inventory.consumeForOrder(depotId, 'order-mix', [items[0]], ACTOR);

        const result = await inventory.restockForOrder(depotId, 'order-mix', items, ACTOR);

        expect(result).toMatchObject({ restocked: [PRODUCT_ID], released: [other], skipped: [] });
        expect((await inventory.get(sold.id)).quantity).toBe(20);
        const b = await inventory.get(unsold.id);
        expect(b.quantity).toBe(10);
        expect(b.reserved).toBe(0);
      });

      // The decision and the write have to share one lock, so the service must hand each line to
      // the repository in ONE call and never check-then-write on its own. The reason is the
      // idempotency key a replay of the SALE path depends on.
      it('hands each line to the repository as one call, keyed by the same reason as ever', async () => {
        const line = await produkLine(PRODUCT_ID, 20);
        const decide = jest.spyOn(invRepo, 'compensateVoidedLine');
        const write = jest.spyOn(invRepo, 'applyMovementOnce');

        await inventory.restockForOrder(depotId, 'order-key', SOLD, ACTOR);

        expect(decide).toHaveBeenCalledTimes(1);
        expect(decide).toHaveBeenCalledWith(
          line.id,
          'order-key',
          expect.objectContaining({
            itemId: line.id,
            type: StockMovementType.ADJUSTMENT,
            delta: 4,
            reason: 'Void order order-key',
            actorId: ACTOR,
            orderId: null,
          }),
        );
        expect(write).not.toHaveBeenCalledWith(line.id, expect.anything());
      });
    });
  });

  it('skips products the depot does not stock, never erroring', async () => {
    const unstocked = '99999999-9999-9999-9999-999999999999';
    const result = await inventory.consumeForOrder(
      depotId,
      'order-2',
      [{ productId: unstocked, quantity: 1 }],
      ACTOR,
    );
    expect(result.consumed).toEqual([]);
    expect(result.skipped).toEqual([unstocked]);
  });

  it('is idempotent per order — a retried consume does not deduct twice', async () => {
    const line = await produkLine(PRODUCT_ID, 100);
    const items = [{ productId: PRODUCT_ID, quantity: 3 }];
    await inventory.consumeForOrder(depotId, 'order-dup', items, ACTOR);
    const second = await inventory.consumeForOrder(depotId, 'order-dup', items, ACTOR);
    expect(second.consumed).toEqual([PRODUCT_ID]);
    expect((await inventory.get(line.id)).quantity).toBe(97);
    expect(await inventory.movements(line.id)).toHaveLength(2); // opening RECEIPT + 1 SALE
  });

  // DEP-03: the SALE movement and the reservation settlement are two writes. If the process
  // dies between them, the retry found the movement ("already consumed") and skipped the
  // settlement, so the units stayed reserved forever and available stock read too low.
  it('a retry after a crash completes the reservation that the first attempt left ACTIVE', async () => {
    const line = await produkLine(PRODUCT_ID, 100);
    const items = [{ productId: PRODUCT_ID, quantity: 3 }];
    await inventory.reserveForOrder(depotId, 'order-crash', items, ACTOR);
    expect((await inventory.get(line.id)).reserved).toBe(3);

    const settle = jest.spyOn(invRepo, 'consumeReservation');
    settle.mockRejectedValueOnce(new Error('crashed between the two writes'));
    await expect(inventory.consumeForOrder(depotId, 'order-crash', items, ACTOR)).rejects.toThrow();
    expect((await inventory.get(line.id)).quantity).toBe(97); // the SALE was written
    expect((await inventory.get(line.id)).reserved).toBe(3); // ...the hold was not released

    await inventory.consumeForOrder(depotId, 'order-crash', items, ACTOR);
    const after = await inventory.get(line.id);
    expect(after.quantity).toBe(97); // not deducted twice
    expect(after.reserved).toBe(0); // and the hold is finally released
  });

  it('lets a SALE drive stock negative (records reality, not silently dropped)', async () => {
    const line = await produkLine(PRODUCT_ID, 2);
    await inventory.consumeForOrder(
      depotId,
      'order-3',
      [{ productId: PRODUCT_ID, quantity: 5 }],
      ACTOR,
    );
    expect((await inventory.get(line.id)).quantity).toBe(-3);
  });

  it('rejects consume for a missing depot', async () => {
    await expect(
      inventory.consumeForOrder(
        '22222222-2222-2222-2222-222222222222',
        'order-4',
        [{ productId: PRODUCT_ID, quantity: 1 }],
        ACTOR,
      ),
    ).rejects.toBeInstanceOf(DepotNotFoundError);
  });

  it('emits a low-stock alert once when a movement crosses below minimum', async () => {
    const item = await inventory.createLine(depotId, raw(), ACTOR); // 100, min 20
    await inventory.adjust(item.id, -85, 'sales', ACTOR, TOKEN); // -> 15, crosses low
    expect(alerts.emitted).toHaveLength(1);
    expect(alerts.emitted[0].authorization).toBe(TOKEN);
    expect(alerts.emitted[0].alert).toMatchObject({
      depotName: 'Depot Cikini',
      label: 'Galon 19L',
      quantity: 15,
      minimum: 20,
    });
  });

  it('does not re-alert on further decrements while already low (edge trigger)', async () => {
    const item = await inventory.createLine(depotId, raw(), ACTOR);
    await inventory.adjust(item.id, -85, null, ACTOR, TOKEN); // 100 -> 15 (alert)
    await inventory.adjust(item.id, -5, null, ACTOR, TOKEN); // 15 -> 10 (still low, no alert)
    expect(alerts.emitted).toHaveLength(1);
  });

  it('does not alert when minimum is 0 (alerting disabled for the line)', async () => {
    await produkLine(PRODUCT_ID, 2); // minimumStock 0
    await inventory.consumeForOrder(
      depotId,
      'order-low',
      [{ productId: PRODUCT_ID, quantity: 5 }],
      ACTOR,
      TOKEN,
    );
    expect(alerts.emitted).toHaveLength(0);
  });

  it('alerts when a SALE crosses a PRODUK line below minimum', async () => {
    await inventory.createLine(
      depotId,
      {
        itemType: InventoryItemType.PRODUK,
        productId: PRODUCT_ID,
        label: 'Air RO',
        unit: 'unit',
        quantity: 12,
        minimumStock: 10,
      },
      ACTOR,
    );
    await inventory.consumeForOrder(
      depotId,
      'order-x',
      [{ productId: PRODUCT_ID, quantity: 5 }],
      ACTOR,
      TOKEN,
    ); // 12 -> 7
    expect(alerts.emitted).toHaveLength(1);
    expect(alerts.emitted[0].alert.quantity).toBe(7);
  });

  const ORDER = '44444444-4444-4444-4444-444444444444';

  it('reserves stock, reducing available without touching physical quantity', async () => {
    const line = await produkLine(PRODUCT_ID, 10);
    const result = await inventory.reserveForOrder(
      depotId,
      ORDER,
      [{ productId: PRODUCT_ID, quantity: 3 }],
      ACTOR,
    );
    expect(result.reserved).toEqual([PRODUCT_ID]);
    const view = await inventory.get(line.id);
    expect(view.quantity).toBe(10);
    expect(view.reserved).toBe(3);
    expect(view.available).toBe(7);
  });

  it('alerts when a reservation crosses a line into sellable-low, before physical stock drops', async () => {
    await inventory.createLine(
      depotId,
      {
        itemType: InventoryItemType.PRODUK,
        productId: PRODUCT_ID,
        label: 'Air RO',
        unit: 'unit',
        quantity: 10,
        minimumStock: 8,
      },
      ACTOR,
    );
    await inventory.reserveForOrder(
      depotId,
      ORDER,
      [{ productId: PRODUCT_ID, quantity: 3 }],
      ACTOR,
      TOKEN,
    );
    // available 10 -> 7 (<= 8) though physical quantity is still 10
    expect(alerts.emitted).toHaveLength(1);
    expect(alerts.emitted[0].alert.quantity).toBe(7);
  });

  it('does not re-alert when a reserved sale merely converts a hold into a deduction', async () => {
    await inventory.createLine(
      depotId,
      {
        itemType: InventoryItemType.PRODUK,
        productId: PRODUCT_ID,
        label: 'Air RO',
        unit: 'unit',
        quantity: 10,
        minimumStock: 8,
      },
      ACTOR,
    );
    const items = [{ productId: PRODUCT_ID, quantity: 3 }];
    await inventory.reserveForOrder(depotId, ORDER, items, ACTOR, TOKEN); // available 10->7, alerts once
    await inventory.consumeForOrder(depotId, ORDER, items, ACTOR, TOKEN); // available stays 7 (7-0)
    expect(alerts.emitted).toHaveLength(1); // no second alert
  });

  it('lists a line as low when reservations exhaust sellable stock (physical still on hand)', async () => {
    const line = await inventory.createLine(
      depotId,
      {
        itemType: InventoryItemType.PRODUK,
        productId: PRODUCT_ID,
        label: 'Air RO',
        unit: 'unit',
        quantity: 10,
        minimumStock: 8,
      },
      ACTOR,
    );
    await inventory.reserveForOrder(
      depotId,
      ORDER,
      [{ productId: PRODUCT_ID, quantity: 3 }],
      ACTOR,
      TOKEN,
    );
    expect((await inventory.get(line.id)).lowStock).toBe(true); // available 7 <= 8
    const low = await inventory.listLowStock(depotId);
    expect(low.map((l) => l.id)).toContain(line.id);
  });

  it('rejects a reservation exceeding available stock, holding nothing', async () => {
    const line = await produkLine(PRODUCT_ID, 2);
    await expect(
      inventory.reserveForOrder(depotId, ORDER, [{ productId: PRODUCT_ID, quantity: 5 }], ACTOR),
    ).rejects.toBeInstanceOf(InsufficientStockError);
    expect((await inventory.get(line.id)).reserved).toBe(0);
  });

  it('reserves available lines but rejects the whole order if any line is short (all-or-nothing)', async () => {
    const other = '55555555-5555-5555-5555-555555555555';
    catalog.products.set(other, {
      id: other,
      name: 'B',
      sku: 'B-1',
      unit: 'unit',
      active: true,
    });
    const a = await produkLine(PRODUCT_ID, 10);
    const b = await inventory.createLine(
      depotId,
      {
        itemType: InventoryItemType.PRODUK,
        productId: other,
        label: 'B',
        unit: 'unit',
        quantity: 1,
        minimumStock: 0,
      },
      ACTOR,
    );
    await expect(
      inventory.reserveForOrder(
        depotId,
        ORDER,
        [
          { productId: PRODUCT_ID, quantity: 3 },
          { productId: other, quantity: 5 },
        ],
        ACTOR,
      ),
    ).rejects.toBeInstanceOf(InsufficientStockError);
    expect((await inventory.get(a.id)).reserved).toBe(0);
    expect((await inventory.get(b.id)).reserved).toBe(0);
  });

  it('skips products the depot does not stock when reserving', async () => {
    const result = await inventory.reserveForOrder(
      depotId,
      ORDER,
      [{ productId: '99999999-9999-9999-9999-999999999999', quantity: 1 }],
      ACTOR,
    );
    expect(result.reserved).toEqual([]);
    expect(result.skipped).toEqual(['99999999-9999-9999-9999-999999999999']);
  });

  it('is idempotent per order — a retried reserve does not double-hold', async () => {
    const line = await produkLine(PRODUCT_ID, 10);
    const items = [{ productId: PRODUCT_ID, quantity: 3 }];
    await inventory.reserveForOrder(depotId, ORDER, items, ACTOR);
    await inventory.reserveForOrder(depotId, ORDER, items, ACTOR);
    expect((await inventory.get(line.id)).reserved).toBe(3);
  });

  it('releases a hold on cancellation, restoring available', async () => {
    const line = await produkLine(PRODUCT_ID, 10);
    const items = [{ productId: PRODUCT_ID, quantity: 4 }];
    await inventory.reserveForOrder(depotId, ORDER, items, ACTOR);
    await inventory.releaseForOrder(depotId, ORDER, items);
    const view = await inventory.get(line.id);
    expect(view.reserved).toBe(0);
    expect(view.available).toBe(10);
  });

  it('converts a hold to a real deduction on completion (quantity and reserved both drop)', async () => {
    const line = await produkLine(PRODUCT_ID, 10);
    const items = [{ productId: PRODUCT_ID, quantity: 4 }];
    await inventory.reserveForOrder(depotId, ORDER, items, ACTOR);
    await inventory.consumeForOrder(depotId, ORDER, items, ACTOR, TOKEN);
    const view = await inventory.get(line.id);
    expect(view.quantity).toBe(6);
    expect(view.reserved).toBe(0);
    expect(view.available).toBe(6);
  });

  it('stores and returns a per-depot price override for a PRODUK line', async () => {
    const line = await inventory.createLine(
      depotId,
      {
        itemType: InventoryItemType.PRODUK,
        productId: PRODUCT_ID,
        label: 'Air RO',
        unit: 'unit',
        quantity: 0,
        minimumStock: 0,
        sellPrice: 22000,
      },
      ACTOR,
    );
    expect(line.sellPrice).toBe(22000);
    const prices = await inventory.pricesForProducts(depotId, [PRODUCT_ID]);
    expect(prices).toEqual([{ productId: PRODUCT_ID, sellPrice: 22000 }]);
  });

  // DEP-05: HQ rejecting an opname variance puts the shelf count back where it was before the
  // opname moved it - the stock change is reversed, not just the approval relabelled.
  it('a rejected opname variance restores the stock the opname changed (DEP-05)', async () => {
    const line = await produkLine(PRODUCT_ID, 10);
    await inventory.opname(line.id, 4, 'hitung ulang', ACTOR);
    const queued = await approvals.create(
      {
        depotId,
        type: ApprovalType.OPNAME_VARIANCE,
        title: 'Selisih opname',
        amountIdr: 5_000_000,
        payload: { itemId: line.id, system: 10, physical: 4, variance: -6 },
      },
      ACTOR,
    );
    await approvals.decide(queued.id, 'REJECT', 'tidak wajar', 'hq-1');
    expect((await inventory.get(line.id)).quantity).toBe(10);
  });

  it('a rejected variance without an item id (raised before this change) reverses nothing', async () => {
    const line = await produkLine(PRODUCT_ID, 10);
    await inventory.opname(line.id, 4, null, ACTOR);
    const queued = await approvals.create(
      {
        depotId,
        type: ApprovalType.OPNAME_VARIANCE,
        title: 'Selisih lama',
        amountIdr: 5_000_000,
        payload: { variance: -6 },
      },
      ACTOR,
    );
    await approvals.decide(queued.id, 'REJECT', null, 'hq-1');
    expect((await inventory.get(line.id)).quantity).toBe(4);
  });

  it('a rejected variance of zero, or one whose variance is not a number, reverses nothing (DEP-05)', async () => {
    const line = await produkLine(PRODUCT_ID, 10);
    for (const payload of [
      { itemId: line.id, variance: 0 },
      { itemId: line.id, variance: 'banyak' },
    ]) {
      const queued = await approvals.create(
        {
          depotId,
          type: ApprovalType.OPNAME_VARIANCE,
          title: 'Selisih',
          amountIdr: 5_000_000,
          payload,
        },
        ACTOR,
      );
      await approvals.decide(queued.id, 'REJECT', null, 'hq-1');
    }
    expect((await inventory.get(line.id)).quantity).toBe(10);
  });

  it('omits products without an override from the price lookup', async () => {
    await produkLine(PRODUCT_ID, 5); // no sellPrice → catalog base at checkout
    const prices = await inventory.pricesForProducts(depotId, [PRODUCT_ID]);
    expect(prices).toEqual([]);
  });

  it('updates a PRODUK line price override', async () => {
    const line = await produkLine(PRODUCT_ID, 5);
    await inventory.updateMeta(line.id, { sellPrice: 18000 });
    const prices = await inventory.pricesForProducts(depotId, [PRODUCT_ID]);
    expect(prices).toEqual([{ productId: PRODUCT_ID, sellPrice: 18000 }]);
  });

  /*
   * DEP-25 (owner decision 2026-11-09). A depot owned by HQ (HKP) prices through the HQ proposal
   * queue; the pricing-rules route already enforces that, and this PATCH was the way around it.
   * Waralaba depots price independently by design and stay free to.
   */
  describe('a direct sellPrice change (DEP-25)', () => {
    const manager = () => ({ sub: 'm1', role: Role.MANAGER, depotId }) as AuthenticatedUser;
    const hq = { sub: 'hq1', role: Role.SUPER_ADMIN, depotId: null } as AuthenticatedUser;

    it('is refused for a manager of an HQ-owned depot, pointing at the proposal queue', async () => {
      const line = await produkLine(PRODUCT_ID, 5);
      await expect(inventory.updateMeta(line.id, { sellPrice: 18000 }, manager())).rejects.toThrow(
        /usulan/i,
      );
      expect(await inventory.pricesForProducts(depotId, [PRODUCT_ID])).toEqual([]);
    });

    it('leaves other edits to the line alone, and lets HQ set the price', async () => {
      const line = await produkLine(PRODUCT_ID, 5);
      await inventory.updateMeta(line.id, { label: 'Galon baru' }, manager());
      await inventory.updateMeta(line.id, { sellPrice: 18000 }, hq);
      expect(await inventory.pricesForProducts(depotId, [PRODUCT_ID])).toEqual([
        { productId: PRODUCT_ID, sellPrice: 18000 },
      ]);
    });

    it('is the franchise owner’s at a depot they own, even one HQ also holds', async () => {
      const line = await produkLine(PRODUCT_ID, 5);
      const owner = (depotIds: string[]) =>
        ({ sub: 'w1', role: Role.FRANCHISE_OWNER, depotIds }) as unknown as AuthenticatedUser;
      await inventory.updateMeta(line.id, { sellPrice: 9000 }, owner([depotId]));
      expect(await inventory.pricesForProducts(depotId, [PRODUCT_ID])).toEqual([
        { productId: PRODUCT_ID, sellPrice: 9000 },
      ]);
      await expect(
        inventory.updateMeta(line.id, { sellPrice: 1 }, owner(['another-depot'])),
      ).rejects.toThrow(/tanggung jawab/);
    });

    it('stays free for a waralaba depot', async () => {
      const waralaba = await new DepotService(depotRepo).create({
        code: 'WRL-01',
        name: 'Waralaba',
        ownershipType: OwnershipType.WARALABA,
        address: 'c',
        city: 'Bogor',
        province: 'Jabar',
        lat: -6.5,
        lng: 106.8,
        serviceRadiusKm: 5,
        deliveryFee: 5000,
        minOrderAmount: null,
        ownerId: '77777777-7777-4777-8777-777777777777',
        operatingHours: {},
        holidays: [],
      });
      const owner = { sub: 'w1', role: Role.MANAGER, depotId: waralaba.id } as AuthenticatedUser;
      // Opening the line with a price is as free as changing it later.
      const line = await inventory.createLine(
        waralaba.id,
        {
          itemType: InventoryItemType.PRODUK,
          productId: PRODUCT_ID,
          label: 'Galon',
          unit: 'botol',
          quantity: 5,
          minimumStock: 1,
          sellPrice: 20000,
        },
        ACTOR,
        owner,
      );
      expect(line.sellPrice).toBe(20000);
      await inventory.updateMeta(line.id, { sellPrice: 21000 }, owner);
      expect(await inventory.pricesForProducts(waralaba.id, [PRODUCT_ID])).toEqual([
        { productId: PRODUCT_ID, sellPrice: 21000 },
      ]);
    });

    /*
     * The other door (27 Nov 2026): only updateMeta asked, so opening a line WITH a price, from
     * the form or a CSV import, set an HKP depot's price directly and undercut the catalog at
     * checkout. Same rule now, checked before anything is written.
     */
    const kepala = () => ({ sub: 'k1', role: Role.KEPALA_DEPOT, depotId }) as AuthenticatedUser;
    const pricedLine = (sellPrice: number | null) => ({
      itemType: InventoryItemType.PRODUK,
      productId: PRODUCT_ID,
      label: 'Galon baru',
      unit: 'botol',
      quantity: 5,
      minimumStock: 0,
      sellPrice,
    });

    it('refuses a priced new line at an HQ-owned depot before writing it; an unpriced one opens', async () => {
      await expect(
        inventory.createLine(depotId, pricedLine(6000), ACTOR, kepala()),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        inventory.createLine(depotId, pricedLine(6000), ACTOR, manager()),
      ).rejects.toThrow(/usulan harga/i);
      expect(await inventory.pricesForProducts(depotId, [PRODUCT_ID])).toEqual([]);
      // Nothing was left behind: the same product still opens (no duplicate), at catalog price.
      const line = await inventory.createLine(depotId, pricedLine(null), ACTOR, kepala());
      expect(line.sellPrice).toBeNull();
      expect(line.quantity).toBe(5);
    });

    it('lets HQ open a priced line at an HQ-owned depot', async () => {
      const line = await inventory.createLine(depotId, pricedLine(45000), ACTOR, hq);
      expect(line.sellPrice).toBe(45000);
      expect(await inventory.pricesForProducts(depotId, [PRODUCT_ID])).toEqual([
        { productId: PRODUCT_ID, sellPrice: 45000 },
      ]);
    });

    it('fails only the priced row of a CSV import at an HQ-owned depot', async () => {
      const summary = await inventory.importLines(
        depotId,
        [raw(), pricedLine(6000)],
        ACTOR,
        kepala(),
      );
      expect(summary).toMatchObject({ created: 1, failed: 1 });
      expect(summary.results[1]).toMatchObject({
        row: 2,
        status: 'failed',
        message: expect.stringMatching(/usulan harga/i),
      });
      expect(await inventory.pricesForProducts(depotId, [PRODUCT_ID])).toEqual([]);
    });
  });

  it('summarizes wastage from negative ADJUSTMENT movements, valuing only priced lines', async () => {
    const produk = await inventory.createLine(
      depotId,
      {
        itemType: InventoryItemType.PRODUK,
        productId: PRODUCT_ID,
        label: 'Air RO',
        unit: 'unit',
        quantity: 100,
        minimumStock: 0,
        sellPrice: 5000,
      },
      ACTOR,
    );
    const galon = await inventory.createLine(depotId, raw(), ACTOR); // GALON 'Galon 19L', no sellPrice
    await inventory.adjust(produk.id, -4, 'pecah', ACTOR); // priced loss
    await inventory.adjust(produk.id, -1, 'pecah', ACTOR); // priced loss (5 total)
    await inventory.adjust(galon.id, -3, 'bocor', ACTOR); // unpriced loss
    await inventory.adjust(galon.id, 10, 'restock', ACTOR); // positive adjust must be ignored

    const summary = await inventory.wastageSummary(depotId);
    expect(summary.totalLossIdr).toBe(25000); // 5 units × 5000; galon has no price
    const byLabel = Object.fromEntries(summary.byItem.map((i) => [i.label, i]));
    // 'Air RO' was typed above; the catalog's own name wins on a PRODUK line, which is
    // the whole point of validating the id — the report reads the same word the catalog does.
    expect(byLabel['Air Galon 19L']).toEqual({ label: 'Air Galon 19L', qty: 5, lossIdr: 25000 });
    expect(byLabel['Galon 19L']).toEqual({ label: 'Galon 19L', qty: 3 }); // qty only, no lossIdr
    // Sorted by lost quantity, descending.
    expect(summary.byItem[0].label).toBe('Air Galon 19L');
  });

  it('returns an empty wastage summary (no priced total) when nothing was adjusted down', async () => {
    await inventory.createLine(depotId, raw(), ACTOR);
    const summary = await inventory.wastageSummary(depotId);
    expect(summary.byItem).toEqual([]);
    expect(summary.totalLossIdr).toBeUndefined();
  });

  it('windows wastage to the given range', async () => {
    const line = await produkLine(PRODUCT_ID, 100);
    await inventory.adjust(line.id, -2, 'pecah', ACTOR);
    const summary = await inventory.wastageSummary(depotId, new Date('2099-01-01T00:00:00.000Z'));
    expect(summary.byItem).toEqual([]);
  });

  it('echoes both window bounds it was given', async () => {
    const from = new Date('2026-07-01T00:00:00.000Z');
    const to = new Date('2026-08-01T00:00:00.000Z');
    const summary = await inventory.wastageSummary(depotId, from, to);
    expect(summary).toMatchObject({ from: from.toISOString(), to: to.toISOString() });
  });

  it('raises no variance approval when the physical count matches the system', async () => {
    const line = await produkLine(PRODUCT_ID, 10);
    await inventory.opname(line.id, 10, null, ACTOR, TOKEN);
    const moves = await inventory.movements(line.id);
    expect(moves[0].delta).toBe(0);
  });

  it('says the depot name could not be read, not its id, when the depot row is gone', async () => {
    const line = await inventory.createLine(
      depotId,
      { ...raw(), quantity: 30, minimumStock: 20 },
      ACTOR,
    );
    jest.spyOn(depotRepo, 'findById').mockResolvedValue(null);
    await inventory.adjust(line.id, -15, 'pecah', ACTOR, TOKEN);
    expect(alerts.emitted.at(-1)?.alert.depotName).toBe('Depot (nama tidak terbaca)');
  });

  it('returns a standard page of depot-wide movements', async () => {
    const line = await inventory.createLine(depotId, raw(), ACTOR);
    await inventory.adjust(line.id, -2, 'counted', ACTOR);

    const result = await inventory.listMovementsForDepot(depotId, {
      type: StockMovementType.ADJUSTMENT,
      page: 1,
      limit: 1,
    });

    expect(result).toMatchObject({ total: 1, page: 1, limit: 1, totalPages: 1 });
    expect(result.items[0]).toMatchObject({
      itemLabel: 'Galon 19L',
      itemType: InventoryItemType.GALON,
      type: StockMovementType.ADJUSTMENT,
    });
  });
  // AUTHZ-A1: every by-id stock operation used to load the row by UUID alone. A depot head
  // who knew another depot's line id (the movements export hands them out) could count it
  // to zero, and the shrinkage landed on that depot's books. One check inside `require`,
  // which all seven of these route through.
  describe('by-id operations refuse a line that belongs to another depot', () => {
    const outsider = {
      sub: 'kepala-depot-lain',
      role: Role.KEPALA_DEPOT,
      depotId: '99999999-9999-9999-9999-999999999999',
    } as AuthenticatedUser;

    it('refuses read, write, and count for a foreign depot head', async () => {
      const line = await inventory.createLine(depotId, raw(), ACTOR);

      await expect(inventory.get(line.id, outsider)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(inventory.movements(line.id, outsider)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(inventory.listReservations(line.id, outsider)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(
        inventory.updateMeta(line.id, { label: 'dirampas' }, outsider),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        inventory.adjust(line.id, -100, null, ACTOR, TOKEN, outsider),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        inventory.opname(line.id, 0, null, ACTOR, TOKEN, outsider),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(inventory.deleteLine(line.id, outsider)).rejects.toBeInstanceOf(
        ForbiddenException,
      );

      // and the stock is untouched by all of that
      expect((await inventory.get(line.id)).quantity).toBe(100);
    });

    it('still serves the depot head the line belongs to', async () => {
      const line = await inventory.createLine(depotId, raw(), ACTOR);
      const insider = { sub: 'kepala', role: Role.KEPALA_DEPOT, depotId } as AuthenticatedUser;

      await expect(inventory.get(line.id, insider)).resolves.toMatchObject({ quantity: 100 });
      await expect(
        inventory.opname(line.id, 90, null, ACTOR, TOKEN, insider),
      ).resolves.toMatchObject({ quantity: 90 });
    });
  });

  /*
   * Rerouted A -> B -> A, the order is back at A, whose row for it has said RELEASED since it left
   * (and a checkout attempt that gave its hold up leaves the same row for its retry). Counting that
   * row as a hold left the order holding nothing, so another buyer could take its last unit.
   */
  describe('a hold the order gave back is taken again', () => {
    const items = (quantity: number) => [{ productId: PRODUCT_ID, quantity }];

    it('re-activates the released row instead of reporting it held', async () => {
      const line = await produkLine(PRODUCT_ID, 5);
      await inventory.reserveForOrder(depotId, ORDER, items(3), ACTOR);
      await inventory.releaseForOrder(depotId, ORDER, items(3));
      expect((await inventory.get(line.id)).reserved).toBe(0);

      const again = await inventory.reserveForOrder(depotId, ORDER, items(3), ACTOR);

      expect(again.reserved).toEqual([PRODUCT_ID]);
      expect((await inventory.get(line.id)).reserved).toBe(3);
      const holds = await inventory.listReservations(line.id);
      expect(holds).toEqual([
        expect.objectContaining({ orderId: ORDER, quantity: 3, status: ReservationStatus.ACTIVE }),
      ]);
      // Still one row: the unique (item, order) slot is reused, never doubled.
      expect(invRepo.reservations.filter((r) => r.orderId === ORDER)).toHaveLength(1);
    });

    it('checks the stock again and leaves the row released when it is gone', async () => {
      const line = await produkLine(PRODUCT_ID, 3);
      await inventory.reserveForOrder(depotId, ORDER, items(3), ACTOR);
      await inventory.releaseForOrder(depotId, ORDER, items(3));
      // While the order was away, another buyer took every unit.
      await inventory.reserveForOrder(depotId, '55555555-5555-4555-8555-555555555555', items(3), ACTOR);

      await expect(
        inventory.reserveForOrder(depotId, ORDER, items(3), ACTOR),
      ).rejects.toBeInstanceOf(InsufficientStockError);
      expect((await inventory.get(line.id)).reserved).toBe(3);
      expect(invRepo.reservations.find((r) => r.orderId === ORDER)?.status).toBe(
        ReservationStatus.RELEASED,
      );
    });

    it('still answers an active or a consumed row without holding again', async () => {
      const line = await produkLine(PRODUCT_ID, 5);
      await inventory.reserveForOrder(depotId, ORDER, items(2), ACTOR);
      expect((await inventory.reserveForOrder(depotId, ORDER, items(2), ACTOR)).reserved).toEqual([
        PRODUCT_ID,
      ]);
      expect((await inventory.get(line.id)).reserved).toBe(2);

      await inventory.consumeForOrder(depotId, ORDER, items(2), ACTOR);
      expect((await inventory.reserveForOrder(depotId, ORDER, items(2), ACTOR)).reserved).toEqual([
        PRODUCT_ID,
      ]);
      expect((await inventory.get(line.id)).reserved).toBe(0);
    });

    it('refuses a retake another call already made, writing nothing', async () => {
      const line = await produkLine(PRODUCT_ID, 5);
      await inventory.reserveForOrder(depotId, ORDER, items(2), ACTOR);
      await inventory.releaseForOrder(depotId, ORDER, items(2));
      // The other call: its retake lands first.
      await inventory.reserveForOrder(depotId, ORDER, items(2), ACTOR);
      // This call read the row before that write, saw RELEASED, and plans a retake as well.
      jest.spyOn(invRepo, 'findReservation').mockResolvedValueOnce({
        ...invRepo.reservations.find((r) => r.orderId === ORDER)!,
        status: ReservationStatus.RELEASED,
      });

      await expect(
        inventory.reserveForOrder(depotId, ORDER, items(2), ACTOR),
      ).rejects.toBeInstanceOf(ReservationChangedError);
      expect((await inventory.get(line.id)).reserved).toBe(2);
    });
  });
});
