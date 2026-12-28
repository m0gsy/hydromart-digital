export const FORECAST_TOKENS = {
  Repository: Symbol('ForecastRepository'),
  OrderFeed: Symbol('OrderFeedPort'),
  DepotOwnership: Symbol('DepotOwnershipPort'),
  AccountNames: Symbol('AccountNameResolver'),
  RestrictedCustomers: Symbol('RestrictedCustomers'),
} as const;
