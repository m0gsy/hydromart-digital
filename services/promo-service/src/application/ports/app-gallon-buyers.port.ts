export interface AppGallonBuyersQuery {
  /** Inclusive: the voucher's validFrom (D3). */
  since: Date;
  /** The voucher's validUntil, or now when it is open ended. */
  until: Date;
  /** null = network-wide voucher. */
  depotId: string | null;
  minGallons: number;
}

export interface AppGallonBuyersResult {
  customerIds: string[];
  /** order-service cut the list at its cap (10000): some qualifying customers are NOT in `customerIds`. */
  truncated: boolean;
}

/** Customers whose qualifying app gallons reach `minGallons` in the window. Throws when it cannot say. */
export interface AppGallonBuyersPort {
  find(query: AppGallonBuyersQuery): Promise<AppGallonBuyersResult>;
}
