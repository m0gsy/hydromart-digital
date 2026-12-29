import { Inject, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import {
  AccountNameResolver,
  assertFresh,
  addLocalDays,
  localDayKey,
  Role,
  startOfLocalDay,
} from '@hydromart/platform';

import { PromotionNotFoundError } from '../../domain/errors';
import { customerNamesFor } from '../account-names';
import {
  CreatePromotionData,
  PromotionRecord,
  PromotionRepository,
  UpdatePromotionData,
} from '../ports/promotion.repository';
import { OrderValue, OrderValuePort } from '../ports/order-value.port';
import { VoucherRepository } from '../ports/voucher.repository';
import { PromoConfigService } from '../../config/promo-config.service';
import { PROMO_TOKENS } from '../tokens';

/** How many customers the analytics card shows; the database applies the limit. */
const TOP_CUSTOMERS = 10;

export interface PromotionAnalytics {
  promotionId: string;
  title: string;
  voucherCode: string | null;
  totalUses: number;
  usesLast7Days: number;
  totalSavingsIdr: number;
  affectedOrderIds: string[];
  affectedOrderCount: number;
  grossAffectedOrderValueIdr: number | null;
  dailyUses: { day: string; uses: number }[];
  /** `customerName` is null when the viewer may not see customer names or none is known. */
  topCustomers: {
    customerId: string;
    customerName: string | null;
    uses: number;
    savingsIdr: number;
  }[];
  orderValueSource: 'ok' | 'unavailable' | 'not_applicable';
}

@Injectable()
export class PromotionService {
  constructor(
    @Inject(PROMO_TOKENS.PromotionRepository) private readonly repo: PromotionRepository,
    @Inject(PROMO_TOKENS.VoucherRepository) private readonly vouchers: VoucherRepository,
    @Inject(PROMO_TOKENS.OrderValues) private readonly orderValues: OrderValuePort,
    private readonly config: PromoConfigService,
    // Last and optional so every existing construction site keeps working; absent, the top
    // customers simply carry no name.
    @Optional()
    @Inject(PROMO_TOKENS.AccountNames)
    private readonly accountNames?: AccountNameResolver,
  ) {}

  /** Live promotions for the customer Home page (active + inside date window), at the depot they shop at. */
  listActive(now: Date = new Date(), depotId?: string): Promise<PromotionRecord[]> {
    return this.repo.findActive(now, depotId);
  }

  /** All promotions incl. inactive/scheduled (admin); a franchise owner's are those of `depotIds`. */
  listAll(depotIds?: readonly string[]): Promise<PromotionRecord[]> {
    return this.repo.findAll(depotIds);
  }

  create(input: CreatePromotionData): Promise<PromotionRecord> {
    return this.repo.create(input);
  }

  /**
   * CA-2-53: refused when the caller's copy is older than the stored promotion — this row
   * decides what a customer is charged.
   */
  async update(
    id: string,
    patch: UpdatePromotionData,
    seenUpdatedAt?: string,
  ): Promise<PromotionRecord> {
    const current = await this.getById(id);
    assertFresh(current.updatedAt, seenUpdatedAt);
    return this.repo.update(id, patch, current.updatedAt);
  }

  async remove(id: string): Promise<void> {
    await this.getById(id);
    await this.repo.delete(id);
  }

  /**
   * PRM-2: `depotIds` is a depot-scoped caller's set. The voucher is network-wide (owner
   * decision PRM-1), so its analytics were too — and a kepala depot or manager read every
   * depot's customer ids, order ids and order value. A scoped caller now gets the same
   * card computed over its own depots' orders only.
   *
   * A redemption row does not record a depot; the order does. So the voucher's order ids
   * are read first, their depots asked of order-service, and the aggregates re-run over
   * the ones in scope. If order-service cannot say, the answer is refused rather than
   * falling back to the network.
   *
   * `viewerRole` decides whether the top customers carry a name: only a role that may see who
   * a customer is gets one (auth-service's name, or the masked phone of an account with none);
   * any other, or no role at all, gets null and the screen shows words.
   */
  async analytics(
    id: string,
    now: Date = new Date(),
    depotIds?: readonly string[],
    viewerRole?: string | null,
  ): Promise<PromotionAnalytics> {
    const promotion = await this.getById(id);
    // Another depot's own banner does not exist for somebody whose depots are listed, and neither does the
    // network's for a franchise owner.
    const theirs = promotion.depotId
      ? !depotIds || depotIds.includes(promotion.depotId)
      : viewerRole !== Role.FRANCHISE_OWNER;
    if (!theirs) throw new PromotionNotFoundError();
    // H-16: the 7-day strip was bucketed on UTC days, so a redemption at 02:00 WIB
    // landed on the previous bar and "today" only began at 07:00 WIB.
    const tz = this.config.businessTimeZone;
    const todayStart = startOfLocalDay(now, tz).getTime();
    const firstDayUtc = addLocalDays(new Date(todayStart), -6, tz).getTime();
    const dailyUses = Array.from({ length: 7 }, (_, index) => ({
      day: localDayKey(addLocalDays(new Date(firstDayUtc), index, tz), tz),
      uses: 0,
    }));
    const empty = (): PromotionAnalytics => ({
      promotionId: promotion.id,
      title: promotion.title,
      voucherCode: promotion.voucherCode,
      totalUses: 0,
      usesLast7Days: 0,
      totalSavingsIdr: 0,
      affectedOrderIds: [],
      affectedOrderCount: 0,
      grossAffectedOrderValueIdr: 0,
      dailyUses,
      topCustomers: [],
      orderValueSource: 'not_applicable',
    });

    if (!promotion.voucherCode) return empty();
    const voucher = await this.vouchers.findByCode(promotion.voucherCode.trim().toUpperCase());
    if (!voucher) return empty();
    // Postgres does the counting (audit S-14). This used to read the voucher's entire
    // redemption history and make five passes over it here, so the better a campaign did,
    // the slower its own analytics page got.
    // The window ends at the START of tomorrow, local — a fixed +24h divisor is the
    // H-16 defect, and the day labels the database groups by have to be the same local
    // labels `dailyUses` was built with or every bucket reads zero.
    const windowFrom = new Date(firstDayUtc);
    const windowTo = addLocalDays(new Date(todayStart), 1, tz);
    let stats = await this.vouchers.redemptionAnalytics(
      voucher.id,
      windowFrom,
      windowTo,
      TOP_CUSTOMERS,
      tz,
    );
    if (stats.totalUses === 0) return empty();

    let scopedValues: OrderValue[] | undefined;
    if (depotIds) {
      const all = await this.orderValues.findOrderValues(stats.orderIds);
      if (!all) {
        throw new ServiceUnavailableException(
          'Depot pesanan tidak bisa dipastikan; analitik promo ditahan sementara.',
        );
      }
      scopedValues = all.filter((v) => v.depotId !== null && depotIds.includes(v.depotId));
      if (scopedValues.length === 0) return empty();
      stats = await this.vouchers.redemptionAnalytics(
        voucher.id,
        windowFrom,
        windowTo,
        TOP_CUSTOMERS,
        tz,
        scopedValues.map((v) => v.orderId),
      );
    }

    // The seven-day series is dense: a day with no redemptions still has to show a zero.
    const usesByDay = new Map(stats.dailyUses.map((row) => [row.day, row.uses]));
    for (const bucket of dailyUses) bucket.uses = usesByDay.get(bucket.day) ?? 0;

    const affectedOrderIds = stats.orderIds;
    const values = scopedValues ?? (await this.orderValues.findOrderValues(affectedOrderIds));
    const names = await customerNamesFor(
      this.accountNames,
      viewerRole,
      stats.topCustomers.map((row) => row.customerId),
    );
    return {
      promotionId: promotion.id,
      title: promotion.title,
      voucherCode: promotion.voucherCode,
      totalUses: stats.totalUses,
      usesLast7Days: stats.usesInWindow,
      totalSavingsIdr: stats.totalSavingsIdr,
      affectedOrderIds,
      affectedOrderCount: affectedOrderIds.length,
      grossAffectedOrderValueIdr: values
        ? values.reduce((sum, value) => sum + value.totalIdr, 0)
        : null,
      dailyUses,
      topCustomers: stats.topCustomers.map((row) => ({
        ...row,
        customerName: names.get(row.customerId) ?? null,
      })),
      orderValueSource: values ? 'ok' : 'unavailable',
    };
  }

  async getById(id: string): Promise<PromotionRecord> {
    const promotion = await this.repo.findById(id);
    if (!promotion) throw new PromotionNotFoundError();
    return promotion;
  }
}
