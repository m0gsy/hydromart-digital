export const PROMO_TOKENS = {
  VoucherRepository: Symbol('VoucherRepository'),
  PromotionRepository: Symbol('PromotionRepository'),
  PromoRuleRepository: Symbol('PromoRuleRepository'),
  OrderValues: Symbol('OrderValues'),
  /** Galon ke-6: customers who reached the app-gallon threshold (order-service). */
  AppGallonBuyers: Symbol('AppGallonBuyers'),
  /** HD-14: depots on a quality hold (depot-service). */
  HeldDepots: Symbol('HeldDepots'),
  /** Depot display name for the audit trail target. */
  DepotName: Symbol('DepotName'),
  CustomerLookup: Symbol('CustomerLookup'),
  Notification: Symbol('Notification'),
  AccountNames: Symbol('AccountNameResolver'),
  Storage: Symbol('StoragePort'),
} as const;
