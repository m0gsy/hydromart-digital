import { Inject, Injectable, Logger, Optional } from '@nestjs/common';

import {
  DuplicateVoucherCodeError,
  InvalidVoucherValueError,
  MilestoneCandidatesTruncatedError,
  VoucherAppOnlyError,
  VoucherNotFoundError,
} from '../../domain/errors';
import {
  DiscountType,
  VoucherChannel,
  VoucherLine,
  VoucherStatus,
  classifyVoucherStatus,
  computeDiscount,
  eligibleSubtotal,
  validateVoucher,
} from '../../domain/voucher';
import { Page, buildPage } from '../pagination';
import { AppGallonBuyersPort } from '../ports/app-gallon-buyers.port';
import { CustomerLookupPort } from '../ports/customer-lookup.port';
import { NotificationPort } from '../ports/notification.port';
import { PromoRuleRepository } from '../ports/promo-rule.repository';
import {
  CreateVoucherData,
  UpdateVoucherData,
  VoucherListFilter,
  VoucherRecord,
  VoucherRepository,
} from '../ports/voucher.repository';
import { PROMO_TOKENS } from '../tokens';
import { BUSINESS_TIME_ZONE, assertFresh, parkAuditBefore, parkAuditBeforeOf } from '@hydromart/platform';

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export interface QuoteResult {
  code: string;
  discountType: DiscountType;
  discount: number;
  valid: true;
}

export interface RedeemResult {
  orderId: string;
  discountApplied: number;
}

/**
 * PRM-7: the public face of a voucher — what a customer needs to decide whether to type the
 * code, and nothing about how the campaign is doing.
 */
export interface PublicVoucherPreview {
  code: string;
  description: string | null;
  discountType: DiscountType;
  value: number;
  minSpend: number;
  maxDiscount: number | null;
  validUntil: Date | null;
  /** Item 5 (B): the one product / category this code is limited to; both null = whole order. */
  productId: string | null;
  categoryId: string | null;
  productIds?: string[];
  minUnits?: number | null;
}

/** HD-24: what crm-service needs to offer a voucher over WhatsApp (read with the internal key, never public). */
export interface VoucherOfferView {
  id: string;
  code: string;
  discountType: DiscountType;
  value: number;
  minSpend: number;
  maxDiscount: number | null;
  validFrom: Date | null;
  validUntil: Date | null;
  depotId: string | null;
  audience: string;
  active: boolean;
  /** "Beli N galon": the offer text must say so. */
  minUnits: number | null;
  /** The usage limit or the discount budget is used up. */
  exhausted: boolean;
}

export interface WalletVoucher {
  voucher: VoucherRecord;
  status: VoucherStatus;
}

@Injectable()
export class VoucherService {
  private static readonly MAX_LIMIT = 100;
  /** How far ahead of its end a wallet voucher is flagged. */
  private static readonly EXPIRY_LEAD_DAYS = 3;
  private static readonly EXPIRY_SWEEP_LIMIT = 500;
  private readonly logger = new Logger(VoucherService.name);

  constructor(
    @Inject(PROMO_TOKENS.VoucherRepository) private readonly repo: VoucherRepository,
    @Inject(PROMO_TOKENS.CustomerLookup) private readonly customers: CustomerLookupPort,
    @Inject(PROMO_TOKENS.Notification) private readonly notifications: NotificationPort,
    // PLP-02. Last and optional so every existing construction site keeps working; absent,
    // `release` hands back the voucher only, as before.
    @Optional()
    @Inject(PROMO_TOKENS.PromoRuleRepository)
    private readonly rules?: PromoRuleRepository,
    // Galon ke-6. Optional like `rules`, so existing construction sites keep working; absent,
    // `grantMilestones` refuses to run instead of silently reporting "0 granted".
    @Optional()
    @Inject(PROMO_TOKENS.AppGallonBuyers)
    private readonly buyers?: AppGallonBuyersPort,
  ) {}

  /**
   * Grant an existing voucher to a specific customer's wallet (spec 5h "voucher baru").
   * Idempotent per (voucher, customer) — a repeat grant is a no-op and re-sends nothing.
   * On the first grant, fires VOUCHER_GRANTED via crm (fail-open: notification never
   * blocks the grant). PRM-9: the contact is resolved by id under the internal key, not by
   * downloading the customer directory on the acting staff member's token.
   */
  async grant(
    voucherId: string,
    customerId: string,
  ): Promise<{ voucher: VoucherRecord; granted: boolean }> {
    const voucher = await this.repo.findById(voucherId);
    if (!voucher || !voucher.active) throw new VoucherNotFoundError();

    const granted = await this.repo.grantVoucher(voucherId, customerId);
    if (granted) {
      const contact = await this.customers.resolve(customerId);
      if (contact) {
        await this.notifications.notify('VOUCHER_GRANTED', contact.phone, customerId, {
          name: contact.name,
          code: voucher.code,
          description: voucher.description ?? 'voucher hemat',
        });
      }
    }
    return { voucher, granted };
  }

  /**
   * Galon ke-6: grant each milestone voucher to every customer order-service says reached its
   * threshold. `grant` is unique per (voucher, customer) and notifies on the first grant only, so
   * running this every 15 minutes is safe and the first run backfills from validFrom.
   * Failures never hide: one voucher's failure (buyers source down, or the list truncated at its cap)
   * does not stop the others, and after the loop the sweep throws the first error plus a count, so
   * the cron reports FAILED and alerts. A truncated list is granted in full FIRST, then fails.
   * A voucher past validUntil is not swept, because its grant could not be spent.
   */
  async grantMilestones(now: Date): Promise<{ vouchers: number; candidates: number; granted: number }> {
    if (!this.buyers) throw new Error('App gallon buyers source is not configured');
    const vouchers = await this.repo.findMilestoneVouchers(now);
    let candidates = 0;
    let granted = 0;
    const failures: string[] = [];
    for (const voucher of vouchers) {
      try {
        const { customerIds, truncated } = await this.buyers.find({
          since: voucher.validFrom as Date,
          until: voucher.validUntil ?? now,
          depotId: voucher.depotId,
          minGallons: voucher.grantAfterAppGallons as number,
        });
        candidates += customerIds.length;
        // ponytail: every sweep re-runs grant() once per candidate (findById + an insert attempt);
        // fine up to the 10000 cap inside the scheduler's 600 s timeout. Upgrade path: skip
        // already-granted ids in one query.
        let failedGrants = 0;
        let firstGrantError: string | undefined;
        for (const customerId of customerIds) {
          try {
            if ((await this.grant(voucher.id, customerId)).granted) granted += 1;
          } catch (e) {
            failedGrants += 1;
            firstGrantError ??= messageOf(e);
          }
        }
        // Report both signals: a failed grant must not hide a truncated list, or the reverse.
        const problems: string[] = [];
        if (failedGrants > 0) {
          problems.push(`${voucher.code}: ${failedGrants} grant(s) failed, first: ${firstGrantError}`);
        }
        if (truncated) problems.push(new MilestoneCandidatesTruncatedError(voucher.code).message);
        if (problems.length > 0) throw new Error(problems.join('; '));
      } catch (e) {
        failures.push(messageOf(e));
      }
    }
    if (failures.length > 0) {
      throw new Error(`${failures[0]} (${failures.length} of ${vouchers.length} milestone vouchers failed)`);
    }
    return { vouchers: vouchers.length, candidates, granted };
  }

  /**
   * Nudge holders of a wallet voucher that lapses in about three days.
   *
   * Catch-up, not a window: every un-nudged grant whose voucher lapses within the next
   * `EXPIRY_LEAD_DAYS` is due, so a skipped sweep is made good by the next. The claim is taken
   * BEFORE the nudge goes out, so a holder hears it once however often this runs; ponytail: a
   * send that dies after the claim is not retried (lose rather than duplicate, as review
   * requests do). Already-redeemed vouchers are left out by the repository.
   */
  async notifyExpiring(
    now: Date,
  ): Promise<{ notified: number; skipped: number; failed: number; ok: boolean }> {
    const to = new Date(now.getTime() + VoucherService.EXPIRY_LEAD_DAYS * 86_400_000);
    const due = await this.repo.findExpiringGrants(now, to, VoucherService.EXPIRY_SWEEP_LIMIT);
    let notified = 0;
    let skipped = 0;
    let failed = 0;
    for (const grant of due) {
      try {
        const contact = await this.customers.resolve(grant.customerId);
        if (!contact) {
          skipped += 1;
          continue;
        }
        if (!(await this.repo.claimExpiryNotice(grant.voucherId, grant.customerId))) continue;
        await this.notifications.notify('VOUCHER_EXPIRING', contact.phone, grant.customerId, {
          name: contact.name,
          code: grant.code,
          // The customer reads this: "25 Oktober 2026" in WIB, never "2026-10-25".
          expires: new Intl.DateTimeFormat('id-ID', {
            day: 'numeric',
            month: 'long',
            year: 'numeric',
            timeZone: BUSINESS_TIME_ZONE,
          }).format(grant.validUntil),
        });
        notified += 1;
      } catch (error) {
        failed += 1;
        this.logger.warn(`Expiry nudge for ${grant.code} failed: ${(error as Error).message}`);
      }
    }
    return { notified, skipped, failed, ok: failed === 0 || notified > 0 };
  }

  /**
   * PRM-6: the money rules a voucher must satisfy, whichever door it came through.
   *
   * These lived inline in `create`, and `update` — the door an existing campaign is edited
   * through — checked none of them. A voucher created at a legal 20% could be PATCHed to
   * 500% afterwards, which is the same defect CA-2-65 closed on the other door.
   */
  private assertMoneySane(
    discountType: DiscountType | undefined,
    value: number | undefined,
    maxDiscount?: number | null,
  ): void {
    if (discountType === undefined || value === undefined) return;
    // FREE_SHIPPING waives the delivery fee and needs no `value`; percent/fixed/free-unit do.
    if (discountType !== DiscountType.FREE_SHIPPING && value <= 0) {
      throw new InvalidVoucherValueError();
    }
    if (discountType === DiscountType.PERCENTAGE && value > 100) {
      throw new InvalidVoucherValueError(`A percentage voucher cannot exceed 100% — got ${value}.`);
    }
    if (discountType === DiscountType.FREE_UNIT) {
      if (!Number.isInteger(value) || value > 99) {
        throw new InvalidVoucherValueError(`Jumlah gratis harus 1 sampai 99 — got ${value}.`);
      }
      if (maxDiscount != null) {
        throw new InvalidVoucherValueError('Voucher gratis galon tidak memakai maks diskon.');
      }
    }
  }

  /**
   * Item 5 (B): the item scope rules, whichever door the voucher came through. One product OR
   * one category, never both (which one would win is a question nobody should have to ask),
   * and never a FREE_SHIPPING voucher, which waives delivery and has no goods to scope.
   */
  private assertScopeSane(
    discountType: DiscountType,
    scope: {
      productId?: string | null;
      productIds?: string[];
      categoryId?: string | null;
      minUnits?: number | null;
    },
  ): void {
    const picks = [scope.productId, scope.productIds?.length, scope.categoryId].filter(Boolean);
    if (picks.length > 1) {
      throw new InvalidVoucherValueError('Pilih produk ATAU kategori, tidak keduanya.');
    }
    if (picks.length > 0 && discountType === DiscountType.FREE_SHIPPING) {
      throw new InvalidVoucherValueError('Voucher gratis ongkir tidak bisa dibatasi ke produk.');
    }
    if (discountType === DiscountType.FREE_UNIT && picks.length === 0) {
      throw new InvalidVoucherValueError('Voucher gratis galon harus dibatasi ke produk atau kategori.');
    }
    if (scope.minUnits && picks.length === 0) {
      throw new InvalidVoucherValueError('Syarat minimal galon butuh produk atau kategori.');
    }
  }

  /** Auto-grant needs somebody to grant to (GRANTED) and a start to count from (D3). */
  private assertAutoGrantSane(
    grantAfter: number | null | undefined,
    audience: string | undefined,
    validFrom: Date | null | undefined,
    perCustomerLimit: number,
  ): void {
    if (grantAfter == null) return;
    if (!Number.isInteger(grantAfter) || grantAfter < 1 || grantAfter > 1000) {
      throw new InvalidVoucherValueError('Ambang galon harus bilangan bulat 1 sampai 1000.');
    }
    if (audience !== 'GRANTED') {
      throw new InvalidVoucherValueError('Pemberian otomatis hanya untuk voucher khusus pelanggan.');
    }
    if (!validFrom) {
      throw new InvalidVoucherValueError('Pemberian otomatis butuh tanggal mulai berlaku.');
    }
    // D1: the grant is once per customer, so the voucher it hands out is spendable once too.
    if (perCustomerLimit !== 1) {
      throw new InvalidVoucherValueError('Voucher hadiah otomatis hanya boleh dipakai 1 kali per pelanggan.');
    }
  }

  /** D7: an app-only voucher is never spent at the till. An absent channel is a legacy caller. */
  private assertChannel(voucher: Pick<VoucherRecord, 'appOnly'>, channel?: VoucherChannel): void {
    if (voucher.appOnly && channel === 'COUNTER') throw new VoucherAppOnlyError();
  }

  /** Create a voucher (admin). Code is stored UPPERCASE and must be unique. */
  async create(input: CreateVoucherData): Promise<VoucherRecord> {
    const code = input.code.toUpperCase();
    /*
     * CA-2-65: a PERCENTAGE voucher could be created at 500%. The bound depends on ANOTHER
     * field, so it cannot live in the DTO — a `@Max(100)` on `value` would refuse a
     * Rp 50.000 fixed voucher. PRM-6 moved it into `assertMoneySane`, which the PATCH door
     * runs too.
     */
    this.assertMoneySane(input.discountType, input.value, input.maxDiscount);
    this.assertScopeSane(input.discountType, input);
    this.assertAutoGrantSane(input.grantAfterAppGallons, input.audience, input.validFrom, input.perCustomerLimit ?? 1);
    if (await this.repo.findByCode(code)) throw new DuplicateVoucherCodeError(code);
    return this.repo.create({ ...input, code });
  }

  /**
   * Patch an existing voucher (admin).
   *
   * CA-2-53: refused when the caller's copy is older than the stored voucher — a discount
   * two people edited at once used to end up as whichever of them saved last.
   */
  async update(
    id: string,
    patch: UpdateVoucherData,
    seenUpdatedAt?: string,
  ): Promise<VoucherRecord> {
    const current = await this.getById(id);
    assertFresh(current.updatedAt, seenUpdatedAt);
    // What this replaces, for the audit trail: a voucher's value and limits are money.
    parkAuditBeforeOf(current, patch);
    // PRM-6: the same money rules `create` enforces. A patch that changes only the value
    // is judged against the type the voucher already has.
    this.assertMoneySane(
      patch.discountType ?? current.discountType,
      patch.value ?? current.value,
      patch.maxDiscount === undefined ? current.maxDiscount : patch.maxDiscount,
    );
    this.assertScopeSane(patch.discountType ?? current.discountType, {
      productId: patch.productId === undefined ? current.productId : patch.productId,
      productIds: patch.productIds ?? current.productIds,
      categoryId: patch.categoryId === undefined ? current.categoryId : patch.categoryId,
      minUnits: patch.minUnits === undefined ? current.minUnits : patch.minUnits,
    });
    this.assertAutoGrantSane(
      patch.grantAfterAppGallons === undefined ? current.grantAfterAppGallons : patch.grantAfterAppGallons,
      patch.audience ?? current.audience,
      patch.validFrom === undefined ? current.validFrom : patch.validFrom,
      patch.perCustomerLimit ?? current.perCustomerLimit,
    );
    return this.repo.update(id, patch, current.updatedAt);
  }

  /** Soft-disable a voucher (admin). */
  async deactivate(id: string): Promise<VoucherRecord> {
    const current = await this.getById(id);
    parkAuditBefore({ active: current.active });
    return this.repo.update(id, { active: false });
  }

  /** Look up a voucher by its (case-insensitive) code. */
  async getByCode(code: string): Promise<VoucherRecord> {
    const voucher = await this.repo.findByCode(code.toUpperCase());
    if (!voucher) throw new VoucherNotFoundError();
    return voucher;
  }

  /** HD-24: a voucher as a WhatsApp campaign sees it, whatever its state; the caller (crm) decides what may go out. */
  async offerByCode(code: string): Promise<VoucherOfferView> {
    const v = await this.getByCode(code);
    const burned = v.budgetCap !== null ? await this.repo.sumRedemptionsFor(v.id) : 0;
    return {
      id: v.id,
      code: v.code,
      discountType: v.discountType,
      value: v.value,
      minSpend: v.minSpend,
      maxDiscount: v.maxDiscount,
      validFrom: v.validFrom,
      validUntil: v.validUntil,
      depotId: v.depotId,
      audience: v.audience,
      active: v.active,
      minUnits: v.minUnits ?? null,
      exhausted: (v.usageLimit !== null && v.usedCount >= v.usageLimit) || (v.budgetCap !== null && burned >= v.budgetCap),
    };
  }

  /**
   * PRM-7 — what an unauthenticated caller may learn about a code.
   *
   * `GET /vouchers/:code` was public and answered with the whole row: a draft voucher not
   * yet launched, a deactivated one, its budget cap, its usage counters, its depot. That is
   * an oracle — a script can sit on it and discover every campaign before it starts, then
   * watch `usedCount` move. It also confirmed which codes exist at all.
   *
   * A code somebody actually holds still previews. Anything else — inactive, not started,
   * expired, or addressed to specific customers — is answered exactly like a code that does
   * not exist, and only the fields a customer needs to decide come back.
   */
  async previewByCode(code: string): Promise<PublicVoucherPreview> {
    const voucher = await this.repo.findByCode(code.toUpperCase());
    const now = new Date();
    const visible =
      voucher !== null &&
      voucher.active &&
      voucher.audience !== 'GRANTED' &&
      (voucher.validFrom === null || now >= voucher.validFrom) &&
      (voucher.validUntil === null || now <= voucher.validUntil);
    if (!visible) throw new VoucherNotFoundError();
    return {
      code: voucher.code,
      description: voucher.description,
      discountType: voucher.discountType,
      value: voucher.value,
      minSpend: voucher.minSpend,
      maxDiscount: voucher.maxDiscount,
      validUntil: voucher.validUntil,
      productId: voucher.productId,
      categoryId: voucher.categoryId,
      productIds: voucher.productIds ?? [],
      minUnits: voucher.minUnits ?? null,
    };
  }

  /**
   * `depotIds` narrows the admin list to a depot-scoped caller's reach (their own depots'
   * vouchers and the network-wide ones). `voucherRead` admits MANAGER, who used to read every
   * depot's vouchers with their budget caps and usage counters.
   */
  async browse(
    page = 1,
    limit = 20,
    activeOnly = false,
    depotIds?: readonly string[],
    filter?: VoucherListFilter,
  ): Promise<Page<VoucherRecord>> {
    const p = Math.max(1, page);
    const l = Math.min(VoucherService.MAX_LIMIT, Math.max(1, limit));
    const { items, total } = await this.repo.search(p, l, activeOnly, depotIds, filter);
    return buildPage(items, total, p, l);
  }

  /**
   * HQ voucher governance (design 14b): real rupiah discount burned per voucher plus
   * the network total. `byVoucher` is keyed by voucher id; vouchers with no redemption
   * are absent (the UI defaults them to 0). No budget cap exists as data.
   *
   * `depotIds` narrows it to the vouchers of a depot-scoped caller's own depots (omitted =
   * head office, the whole network): `voucherRead` admits MANAGER, and this used to hand a
   * manager every depot's voucher spend.
   */
  async burnSummary(
    depotIds?: readonly string[],
  ): Promise<{ totalUsed: number; byVoucher: Record<string, number> }> {
    const rows = await this.repo.sumRedemptionsByVoucher(depotIds);
    const byVoucher: Record<string, number> = {};
    let totalUsed = 0;
    for (const r of rows) {
      byVoucher[r.voucherId] = r.burned;
      totalUsed += r.burned;
    }
    return { totalUsed, byVoucher };
  }

  /**
   * Preview the discount a voucher would grant for a customer's order. Runs the
   * full validation (throws on any failing rule) but has NO side effect.
   */
  /**
   * CA-2-65: `depotId` is where the depot scope is actually enforced.
   *
   * Not `redeem` — that one fails OPEN by design, so an order already priced with the
   * discount would keep it. `quote` fails CLOSED, so this is the door.
   */
  async quote(
    code: string,
    customerId: string,
    subtotal: number,
    shippingFee = 0,
    depotId?: string | null,
    lines?: readonly VoucherLine[],
    channel?: VoucherChannel,
  ): Promise<QuoteResult> {
    const voucher = await this.getByCode(code);
    this.assertChannel(voucher, channel);
    // PRM-4: a GRANTED voucher is only spendable by the people it was given to.
    const granted = await this.repo.hasGrant(voucher.id, customerId);
    const customerRedemptionCount = await this.repo.countRedemptions(voucher.id, customerId);
    const burned = voucher.budgetCap !== null ? await this.repo.sumRedemptionsFor(voucher.id) : 0;
    // computeDiscount is pure and never throws, so it can run before validation — the
    // budget rule needs this order's own discount to enforce a hard cap.
    const discount = computeDiscount(
      voucher,
      eligibleSubtotal(voucher, subtotal, lines),
      shippingFee,
      lines,
    );
    validateVoucher(
      voucher,
      subtotal,
      new Date(),
      voucher.usedCount,
      customerRedemptionCount,
      burned + discount,
      depotId,
      granted,
    );
    return { code: voucher.code, discountType: voucher.discountType, discount, valid: true };
  }

  /**
   * Redeem a voucher for an order. Idempotent per orderId: a repeat call returns
   * the recorded redemption unchanged. Otherwise re-runs the same validation,
   * computes the discount, and atomically records the redemption + increments the
   * global usedCount.
   */
  /**
   * C4: give the voucher back when the sale it paid for is undone.
   *
   * A voided counter sale returned the goods and the money, but the buyer's voucher stayed
   * burned — the redemption row survived and `usedCount` stayed incremented, so a
   * single-use voucher was spent on a sale that never happened. `PromoPort` had no reversal
   * method at all, so nothing could even ask for this.
   *
   * IDEMPOTENT: releasing an order twice is a no-op the second time, because the row is
   * already gone. That matters — a void retried after a timeout must not decrement the
   * counter twice and hand out a use that was never taken.
   */
  async release(
    orderId: string,
    attempt?: { code: string; customerId: string },
  ): Promise<{ released: boolean; discountReturned: number }> {
    // PLP-02: the SAME void/cancel also hands back the rule-based promotions that order carried.
    // They are independent of any voucher, so this runs first and whatever the voucher says.
    await this.rules?.releaseApplications(orderId, new Date());
    /*
     * CHK-1: a checkout that gave up on its redeem (a timeout on order-service's side) releases
     * against its own fresh order id while that redeem may still be queued on the voucher lock
     * here. With nothing in the order's slot, the redeem then commits and the voucher stays
     * burned for an order that never existed. Told which code it tried, the release leaves a
     * released row in that slot instead. A code that does not exist burns nothing anyway.
     */
    const voucher = attempt ? await this.repo.findByCode(attempt.code.toUpperCase()) : null;
    const released = await this.repo.releaseAtomic(
      orderId,
      voucher && attempt
        ? { voucherId: voucher.id, voucherCode: voucher.code, customerId: attempt.customerId }
        : undefined,
    );
    if (!released) return { released: false, discountReturned: 0 };
    this.logger.log(`Voucher ${released.voucherCode} released for order ${orderId}`);
    return { released: true, discountReturned: released.discountApplied };
  }

  async redeem(
    code: string,
    customerId: string,
    orderId: string,
    subtotal: number,
    shippingFee = 0,
    depotId?: string | null,
    lines?: readonly VoucherLine[],
    channel?: VoucherChannel,
  ): Promise<RedeemResult> {
    const existing = await this.repo.findRedemptionByOrder(orderId);
    if (existing) {
      return { orderId: existing.orderId, discountApplied: existing.discountApplied };
    }

    const voucher = await this.getByCode(code);
    const granted = await this.repo.hasGrant(voucher.id, customerId);

    // H-1: the caps are checked INSIDE the lock, not before it. Reading usedCount, the
    // per-customer count and the burned budget on a separate connection and then writing
    // meant N concurrent redemptions of one code all saw the same pre-write numbers, all
    // passed, and all committed — usageLimit, perCustomerLimit and budgetCap were each
    // bypassable by sending the requests together rather than in sequence.
    const redemption = await this.repo.redeemAtomic(
      { voucherId: voucher.id, voucherCode: voucher.code, customerId, orderId },
      ({ usedCount, customerRedemptions, burned }) => {
        this.assertChannel(voucher, channel);
        const discount = computeDiscount(
          voucher,
          eligibleSubtotal(voucher, subtotal, lines),
          shippingFee,
          lines,
        );
        // Throws on a cap violation, which rolls the transaction back — so a voucher that
        // ran out between quote and redeem burns nothing.
        validateVoucher(
          voucher,
          subtotal,
          new Date(),
          usedCount,
          customerRedemptions,
          burned + discount,
          depotId,
          granted,
        );
        return discount;
      },
    );
    return { orderId: redemption.orderId, discountApplied: redemption.discountApplied };
  }

  /**
   * The customer's voucher wallet (spec 4a): every active voucher with a
   * per-customer status (available / used / expired / upcoming / sold-out).
   */
  async myVouchers(customerId: string, hideFreeUnit = false): Promise<WalletVoucher[]> {
    const now = new Date();
    // PRM-4: the repository returns only what this customer may spend — every PUBLIC code
    // plus the GRANTED ones addressed to them. The rule lives in the query rather than in
    // this mapper, because a filter in the reader is the kind that gets missed.
    const rows = await this.repo.listForCustomer(customerId);
    return rows
      .filter(({ voucher }) => !(hideFreeUnit && voucher.discountType === DiscountType.FREE_UNIT))
      .map(({ voucher, customerRedemptions }) => ({
        voucher,
        status: classifyVoucherStatus(voucher, now, customerRedemptions),
      }));
  }

  /**
   * The vouchers a cashier can offer one identified buyer: only codes GRANTED to them (a
   * PUBLIC campaign code is typed, not listed — a list of those at every till is a list of
   * codes anyone behind the counter can spend), still spendable, and valid at this depot.
   */
  async grantedForCounter(customerId: string, depotId: string): Promise<WalletVoucher[]> {
    const now = new Date();
    const rows = await this.repo.listForCustomer(customerId);
    return rows
      .filter(
        ({ voucher, granted }) =>
          granted && !voucher.appOnly && (voucher.depotId == null || voucher.depotId === depotId),
      )
      .map(({ voucher, customerRedemptions }) => ({
        voucher,
        status: classifyVoucherStatus(voucher, now, customerRedemptions),
      }))
      .filter((w) => w.status === 'AVAILABLE');
  }

  /** For the admin routes, which check the voucher's depot against the caller before writing. */
  async getById(id: string): Promise<VoucherRecord> {
    const voucher = await this.repo.findById(id);
    if (!voucher) throw new VoucherNotFoundError();
    return voucher;
  }
}
