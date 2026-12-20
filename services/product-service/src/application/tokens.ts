export const PRODUCT_TOKENS = {
  ProductRepository: Symbol('ProductRepository'),
  CategoryRepository: Symbol('CategoryRepository'),
  Storage: Symbol('Storage'),
  StockNotifier: Symbol('StockNotifier'),
  /** Account id -> name, from auth-service. Decorates the price history; never gates it. */
  AccountNames: Symbol('AccountNameResolver'),
} as const;
