import { Injectable, Logger } from '@nestjs/common';

import { Prisma } from '../../../prisma/generated/client';
import {
  APP_GALLON_BUYERS_CAP,
  AppGallonBuyers,
  AppGallonBuyersQuery,
  AppGallonBuyersRepository,
} from '../../application/ports/app-gallon-buyers.repository';
import { ANONYMOUS_CUSTOMER_ID } from '../../domain/anonymous';
import { PrismaService } from './prisma.service';

/**
 * Galon ke-6 (spec "Definition: qualifying gallons"). Raw SQL because Prisma's groupBy cannot
 * HAVING over a SUM of a joined table. App orders only (isWalkIn = false, which includes
 * subscription deliveries); paid gallon rows only (unitPrice > 0 leaves out BOGO and gift rows);
 * orders that still stand (COMPLETED, not voided, not refunded).
 */
@Injectable()
export class AppGallonBuyersPrismaRepository implements AppGallonBuyersRepository {
  private readonly logger = new Logger(AppGallonBuyersPrismaRepository.name);

  /** The module constant stays the one source of the value; a test subclass lowers it. */
  protected readonly cap: number = APP_GALLON_BUYERS_CAP;

  constructor(private readonly prisma: PrismaService) {}

  async find(q: AppGallonBuyersQuery): Promise<AppGallonBuyers> {
    if (q.depotId === '') throw new Error('depotId must be a uuid or absent');
    // A 0 would make the HAVING true for every app buyer: everyone would get a free gallon.
    if (!Number.isInteger(q.minGallons) || q.minGallons < 1) {
      throw new Error(`app-gallon-buyers: minGallons must be an integer >= 1, got ${q.minGallons}`);
    }
    const depot = q.depotId != null ? Prisma.sql`AND o."depotId" = ${q.depotId}::uuid` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<{ customerId: string }[]>(Prisma.sql`
      SELECT o."customerId"
      FROM "orders" o
      JOIN "order_items" i ON i."orderId" = o.id
      WHERE o.status = 'COMPLETED'
        AND o."isWalkIn" = false
        AND o."voidedAt" IS NULL
        AND (o."refundedAmount" IS NULL OR o."refundedAmount" = 0)
        AND o."createdAt" >= (${q.since.toISOString()}::timestamptz AT TIME ZONE 'UTC')
        AND o."createdAt" <= (${q.until.toISOString()}::timestamptz AT TIME ZONE 'UTC')
        ${depot}
        AND i."isGallon" = true
        AND i."unitPrice" > 0
        AND o."customerId" <> ${ANONYMOUS_CUSTOMER_ID}::uuid
      GROUP BY o."customerId"
      HAVING SUM(i.quantity) >= ${q.minGallons}
      ORDER BY o."customerId"
      LIMIT ${this.cap + 1}
    `);
    const truncated = rows.length > this.cap;
    if (truncated) {
      this.logger.warn(
        `app-gallon-buyers hit the ${this.cap}-id cap (since ${q.since.toISOString()}, min ${q.minGallons}); ids past the cap are NOT granted (every sweep gets the same first ${this.cap}) and promo's sweep reports FAILED until the cap is raised`,
      );
    }
    return { customerIds: rows.slice(0, this.cap).map((r) => r.customerId), truncated };
  }
}
