import { Injectable } from '@nestjs/common';
import { StaleWriteError } from '@hydromart/platform';

import {
  CreatePromotionData,
  PromotionRecord,
  PromotionRepository,
  UpdatePromotionData,
} from '../../application/ports/promotion.repository';
import { PrismaService } from './prisma.service';

// Live at `now`: active AND started (startsAt null | <= now) AND not ended
// (endsAt null | >= now). Mirrors domain/isPromotionLiveAt as a Prisma filter.
// `depotId` null = shown everywhere; one depot's own banner is shown only to who shops there.
const liveWhere = (now: Date, depotId?: string) => ({
  active: true,
  ...(depotId ? { OR: [{ depotId: null }, { depotId }] } : { depotId: null }),
  AND: [
    { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
    { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
  ],
});

const ORDER_BY = [{ sortOrder: 'asc' as const }, { createdAt: 'desc' as const }];

@Injectable()
export class PromotionPrismaRepository implements PromotionRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findById(id: string): Promise<PromotionRecord | null> {
    return this.prisma.promotion.findUnique({ where: { id } });
  }

  async create(data: CreatePromotionData): Promise<PromotionRecord> {
    return this.prisma.promotion.create({ data });
  }

  async update(
    id: string,
    data: UpdatePromotionData,
    expectedUpdatedAt?: Date,
  ): Promise<PromotionRecord> {
    if (expectedUpdatedAt) {
      const { count } = await this.prisma.promotion.updateMany({
        where: { id, updatedAt: expectedUpdatedAt },
        data,
      });
      if (count === 0) throw new StaleWriteError();
      return this.prisma.promotion.findUniqueOrThrow({ where: { id } });
    }
    return this.prisma.promotion.update({ where: { id }, data });
  }

  async delete(id: string): Promise<void> {
    await this.prisma.promotion.delete({ where: { id } });
  }

  async findAll(depotIds?: readonly string[]): Promise<PromotionRecord[]> {
    return this.prisma.promotion.findMany({
      ...(depotIds ? { where: { depotId: { in: [...depotIds] } } } : {}),
      orderBy: ORDER_BY,
    });
  }

  async findActive(now: Date, depotId?: string): Promise<PromotionRecord[]> {
    return this.prisma.promotion.findMany({ where: liveWhere(now, depotId), orderBy: ORDER_BY });
  }
}
