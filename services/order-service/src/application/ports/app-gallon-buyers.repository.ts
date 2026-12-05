/** Galon ke-6: who has bought enough paid gallons through app orders, for promo-service's milestone sweep. */
export interface AppGallonBuyersQuery {
  /** Inclusive. The voucher's validFrom. */
  since: Date;
  /** Inclusive. The voucher's validUntil, or now. */
  until: Date;
  /** Null reads every depot (a network-wide voucher). */
  depotId: string | null;
  minGallons: number;
}

export interface AppGallonBuyers {
  customerIds: string[];
  /** True when the answer was cut at {@link APP_GALLON_BUYERS_CAP}. */
  truncated: boolean;
}

export interface AppGallonBuyersRepository {
  find(query: AppGallonBuyersQuery): Promise<AppGallonBuyers>;
}

export const APP_GALLON_BUYERS_REPOSITORY = Symbol('AppGallonBuyersRepository');

/** Hard cap on one answer. The sweep runs every 15 minutes and grants are idempotent, so a cut answer only delays the rest. */
export const APP_GALLON_BUYERS_CAP = 10_000;
