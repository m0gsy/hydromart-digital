import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import {
  ActiveHoldRow,
  AiStockRepository,
  LabSource,
  MovementRow,
  OrderUseRow,
  PermitRow,
  PurchaseOrderRow,
  RejectedOpnameRow,
  StockLineRow,
} from '../../application/ports/ai-stock.repository';
import { InventoryItemType } from '../../domain/inventory';
import { PoLine } from '../../domain/purchase-order';
import { LabTestKind, LabTestResult, QualityHoldReason } from '../../domain/quality-hold';
import { LENT_GALLON_REASON, OPNAME_REVERSAL_REASON } from '../../domain/stock-reasons';
import { PrismaService } from './prisma.service';

/** Most rows one answer will read. Past it the answer is refused (422), never a partial sum. */
export const AI_STOCK_ROW_CAP = 20_000;
/** The newest received orders read per depot when looking for a purchase price. */
export const PRICE_ORDERS_PER_DEPOT = 200;

const guard = <T>(rows: T[]): T[] => {
  if (rows.length > AI_STOCK_ROW_CAP) {
    throw new UnprocessableEntityException(`Lebih dari ${AI_STOCK_ROW_CAP} baris; persempit depot atau periode.`);
  }
  return rows;
};

interface MovementSelect {
  id: string;
  itemId: string;
  delta: number;
  reason: string | null;
  createdAt: Date;
  item: { depotId: string; itemType: string; productId: string | null };
}

const toMovement = (r: MovementSelect): MovementRow => ({
  id: r.id,
  itemId: r.itemId,
  depotId: r.item.depotId,
  itemType: r.item.itemType as InventoryItemType,
  productId: r.item.productId,
  delta: r.delta,
  reason: r.reason,
  createdAt: r.createdAt,
});

const MOVEMENT_SELECT = {
  id: true,
  itemId: true,
  delta: true,
  reason: true,
  createdAt: true,
  item: { select: { depotId: true, itemType: true, productId: true } },
} as const;

@Injectable()
export class AiStockPrismaRepository implements AiStockRepository {
  constructor(private readonly prisma: PrismaService) {}

  async stockLines(depotIds: readonly string[]): Promise<StockLineRow[]> {
    const rows = await this.prisma.inventoryItem.findMany({
      where: { depotId: { in: [...depotIds] }, hidden: false },
      select: { depotId: true, itemType: true, quantity: true, reserved: true, minimumStock: true },
      take: AI_STOCK_ROW_CAP + 1,
    });
    return guard(rows).map((r) => ({ ...r, itemType: r.itemType as InventoryItemType }));
  }

  async lossAdjustments(depotIds: readonly string[], from: Date, to: Date): Promise<MovementRow[]> {
    const rows = await this.prisma.stockMovement.findMany({
      where: {
        type: 'ADJUSTMENT',
        delta: { lt: 0 },
        item: { depotId: { in: [...depotIds] } },
        createdAt: { gte: from, lt: to },
        // A plain NOT startsWith would drop the movements with no reason at all.
        OR: [
          { reason: null },
          { AND: [{ NOT: { reason: { startsWith: LENT_GALLON_REASON } } }, { NOT: { reason: { startsWith: OPNAME_REVERSAL_REASON } } }] },
        ],
      },
      select: MOVEMENT_SELECT,
      take: AI_STOCK_ROW_CAP + 1,
    });
    return guard(rows).map(toMovement);
  }

  async opnameMovements(depotIds: readonly string[], from: Date, to: Date): Promise<MovementRow[]> {
    const rows = await this.prisma.stockMovement.findMany({
      where: {
        type: 'OPNAME',
        item: { depotId: { in: [...depotIds] } },
        createdAt: { gte: from, lt: to },
      },
      select: MOVEMENT_SELECT,
      take: AI_STOCK_ROW_CAP + 1,
    });
    return guard(rows).map(toMovement);
  }

  async rejectedOpnames(depotIds: readonly string[], from: Date, to: Date): Promise<RejectedOpnameRow[]> {
    const rows = await this.prisma.approval.findMany({
      where: {
        type: 'OPNAME_VARIANCE',
        status: 'REJECTED',
        depotId: { in: [...depotIds] },
        createdAt: { gte: from, lt: to },
      },
      select: { depotId: true, createdAt: true, payload: true },
      take: AI_STOCK_ROW_CAP + 1,
    });
    return guard(rows).map((r) => {
      const p = (r.payload ?? {}) as { itemId?: unknown; variance?: unknown };
      return {
        depotId: r.depotId,
        createdAt: r.createdAt,
        itemId: typeof p.itemId === 'string' ? p.itemId : null,
        variance: typeof p.variance === 'number' ? p.variance : null,
      };
    });
  }

  private toOrder = (r: { depotId: string; status: string; createdAt: Date; receivedAt: Date | null; lines: unknown }): PurchaseOrderRow => ({
    depotId: r.depotId,
    status: r.status as 'SENT' | 'RECEIVED',
    createdAt: r.createdAt,
    receivedAt: r.receivedAt,
    lines: Array.isArray(r.lines) ? (r.lines as unknown as PoLine[]) : [],
  });

  private static readonly ORDER_SELECT = { depotId: true, status: true, createdAt: true, receivedAt: true, lines: true } as const;

  async receivedPurchaseOrders(depotIds: readonly string[], asOf: Date): Promise<PurchaseOrderRow[]> {
    const out: PurchaseOrderRow[] = [];
    // One bounded read per depot (newest first), ten at a time: no all-time load, no network-wide cap.
    for (let i = 0; i < depotIds.length; i += 10) {
      const parts = await Promise.all(
        depotIds.slice(i, i + 10).map((depotId) =>
          this.prisma.purchaseOrder.findMany({
            where: { depotId, status: 'RECEIVED', receivedAt: { lte: asOf } },
            orderBy: { receivedAt: 'desc' },
            select: AiStockPrismaRepository.ORDER_SELECT,
            take: PRICE_ORDERS_PER_DEPOT,
          }),
        ),
      );
      out.push(...parts.flat().map(this.toOrder));
    }
    return out;
  }

  async sentPurchaseOrders(depotIds: readonly string[]): Promise<PurchaseOrderRow[]> {
    const rows = await this.prisma.purchaseOrder.findMany({
      where: { depotId: { in: [...depotIds] }, status: 'SENT' },
      select: AiStockPrismaRepository.ORDER_SELECT,
      take: AI_STOCK_ROW_CAP + 1,
    });
    return guard(rows).map(this.toOrder);
  }

  async damagedGallons(depotIds: readonly string[], from: Date, to: Date): Promise<{ depotId: string; quantity: number; createdAt: Date }[]> {
    const rows = await this.prisma.gallonReturn.findMany({
      where: { depotId: { in: [...depotIds] }, condition: 'DAMAGED', createdAt: { gte: from, lt: to } },
      select: { depotId: true, quantity: true, createdAt: true },
      take: AI_STOCK_ROW_CAP + 1,
    });
    return guard(rows);
  }

  async orderUse(depotIds: readonly string[], from: Date, to: Date): Promise<OrderUseRow[]> {
    // One sum per stock line (at most a few per depot), then the line's depot and type: never a row per movement.
    const sums = await this.prisma.stockMovement.groupBy({
      by: ['itemId'],
      where: { orderId: { not: null }, delta: { lt: 0 }, item: { depotId: { in: [...depotIds] } }, createdAt: { gte: from, lt: to } },
      _sum: { delta: true },
    });
    if (sums.length === 0) return [];
    const items = await this.prisma.inventoryItem.findMany({
      where: { id: { in: sums.map((r) => r.itemId) } },
      select: { id: true, depotId: true, itemType: true },
    });
    const line = new Map(items.map((i) => [i.id, i]));
    const out = new Map<string, OrderUseRow>();
    for (const r of sums) {
      const i = line.get(r.itemId);
      if (!i) continue;
      const row = out.get(`${i.depotId}|${i.itemType}`) ?? { depotId: i.depotId, itemType: i.itemType as InventoryItemType, units: 0 };
      row.units += -(r._sum.delta ?? 0);
      out.set(`${i.depotId}|${i.itemType}`, row);
    }
    return [...out.values()];
  }

  async labSource(depotIds: readonly string[]): Promise<LabSource> {
    const [depots, tests] = await Promise.all([
      this.prisma.depot.findMany({ where: { id: { in: [...depotIds] } }, select: { id: true, createdAt: true } }),
      this.prisma.depotLabTest.findMany({
        where: { depotId: { in: [...depotIds] } },
        select: { depotId: true, kind: true, takenOn: true, resultOn: true, result: true, labName: true },
        take: AI_STOCK_ROW_CAP + 1,
      }),
    ]);
    return {
      depots,
      tests: guard(tests).map((t) => ({ ...t, kind: t.kind as LabTestKind, result: t.result as LabTestResult })),
    };
  }

  async activeHolds(depotIds: readonly string[]): Promise<ActiveHoldRow[]> {
    const rows = await this.prisma.depotQualityHold.findMany({
      where: { depotId: { in: [...depotIds] }, status: 'ACTIVE' },
      select: { depotId: true, reasonCode: true, note: true, startedAt: true },
    });
    return rows.map((r) => ({ ...r, reasonCode: r.reasonCode as QualityHoldReason }));
  }

  async permits(depotIds: readonly string[]): Promise<PermitRow[]> {
    return guard(
      await this.prisma.depotPermit.findMany({
        where: { depotId: { in: [...depotIds] } },
        select: { depotId: true, kind: true, validUntil: true },
        take: AI_STOCK_ROW_CAP + 1,
      }),
    );
  }
}
