export const REFERRAL_TOKENS = {
  ReferralRepository: Symbol('ReferralRepository'),
  LoyaltyReward: Symbol('LoyaltyReward'),
  CustomerDirectory: Symbol('CustomerDirectory'),
  OrderHistory: Symbol('OrderHistory'),
  /** Account id -> display name through auth-service; decoration only, absent in tests. */
  AccountNames: Symbol('AccountNameResolver'),
} as const;
