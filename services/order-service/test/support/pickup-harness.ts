import { randomUUID } from 'node:crypto';

import { CartService } from '../../src/application/services/cart.service';
import { OrderService } from '../../src/application/services/order.service';
import { OutboxService } from '../../src/application/services/outbox.service';
import {
  FakeCashierShift,
  FakeCustomerDirectory,
  FakeDepotDirectory,
  FakeDepotPricing,
  FakeForecastCoordination,
  FakeFranchiseRevenue,
  FakeGallonIssue,
  FakeInventory,
  FakeLoyaltyCoordination,
  FakeMembership,
  FakeNotification,
  FakePaymentReversal,
  FakePaymentsOfOrders,
  FakeProductCatalog,
  FakePromo,
  FakePromoAutoApply,
  FakeRecommendationCoordination,
  FakeReferralCoordination,
  FakeResellerDiscount,
  InMemoryCartRepository,
  InMemoryOrderRepository,
  buildCartService,
  buildOutbox,
  buildTestConfig,
} from './fakes';

/*
 * '24:00', not '23:59': the close time is exclusive, and a fixture shut for one minute a day
 * fails somebody else's pull request months later (see order.service.spec.ts).
 */
export const ALWAYS_OPEN = Object.fromEntries(
  ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [
    d,
    { open: '00:00', close: '24:00' },
  ]),
);

/** A depot that offers "ambil sendiri" and is open around the clock. */
export const pickupDepot = {
  id: 'depot-pickup',
  lat: -6.9,
  lng: 107.6,
  serviceRadiusKm: 10,
  deliveryFee: 5000,
  minOrderAmount: null as number | null,
  operatingHours: ALWAYS_OPEN as Record<string, { open: string; close: string }>,
  holidays: [] as { date: string }[],
  acceptsPickup: true,
  onHold: false,
};

/** Who collects it, as the checkout form sends it. */
export const collector = { recipientName: 'Budi', phone: '081234567890' };

export const CUSTOMER_AUTH = 'Bearer customer-token';

export interface PickupHarness {
  orders: InMemoryOrderRepository;
  cart: InMemoryCartRepository;
  catalog: FakeProductCatalog;
  depots: FakeDepotDirectory;
  loyalty: FakeLoyaltyCoordination;
  referral: FakeReferralCoordination;
  notification: FakeNotification;
  promo: FakePromo;
  promoAutoApply: FakePromoAutoApply;
  inventory: FakeInventory;
  customerDirectory: FakeCustomerDirectory;
  gallonIssue: FakeGallonIssue;
  franchiseRevenue: FakeFranchiseRevenue;
  shift: FakeCashierShift;
  reversal: FakePaymentReversal;
  config: ReturnType<typeof buildTestConfig>;
  cartService: CartService;
  outbox: OutboxService;
  service: OrderService;
  customer: string;
  /** Puts `quantity` of a new product in the customer's cart; a gallon unless told otherwise. */
  addToCart(basePrice: number, quantity: number, isGallon?: boolean): Promise<string>;
}

export function buildPickupHarness(configOverrides: Record<string, string> = {}): PickupHarness {
  const orders = new InMemoryOrderRepository();
  const cart = new InMemoryCartRepository();
  const catalog = new FakeProductCatalog();
  const depots = new FakeDepotDirectory();
  depots.depots = [{ ...pickupDepot }];
  depots.owners.set(pickupDepot.id, 'owner-1');
  const pricing = new FakeDepotPricing();
  const loyalty = new FakeLoyaltyCoordination();
  const referral = new FakeReferralCoordination();
  const notification = new FakeNotification();
  const promo = new FakePromo();
  const promoAutoApply = new FakePromoAutoApply();
  const inventory = new FakeInventory();
  const customerDirectory = new FakeCustomerDirectory();
  const gallonIssue = new FakeGallonIssue();
  const franchiseRevenue = new FakeFranchiseRevenue();
  const shift = new FakeCashierShift();
  const reversal = new FakePaymentReversal();
  const resellerDiscount = new FakeResellerDiscount();
  const config = buildTestConfig(configOverrides);
  const cartService = buildCartService(cart, catalog, pricing, resellerDiscount, config);
  const outbox = buildOutbox(orders);
  const service = new OrderService(
    orders,
    cart,
    catalog,
    depots,
    pricing,
    loyalty,
    referral,
    new FakeMembership(),
    resellerDiscount,
    customerDirectory,
    notification,
    promo,
    promoAutoApply,
    inventory,
    cartService,
    config,
    new FakeRecommendationCoordination(),
    new FakeForecastCoordination(),
    franchiseRevenue,
    gallonIssue,
    shift,
    reversal,
    outbox,
    new FakePaymentsOfOrders(),
  );
  const customer = randomUUID();
  return {
    orders,
    cart,
    catalog,
    depots,
    loyalty,
    referral,
    notification,
    promo,
    promoAutoApply,
    inventory,
    customerDirectory,
    gallonIssue,
    franchiseRevenue,
    shift,
    reversal,
    config,
    cartService,
    outbox,
    service,
    customer,
    async addToCart(basePrice, quantity, isGallon = true) {
      const p = catalog.seed({ id: randomUUID(), basePrice, ...(isGallon ? {} : { isGallon: false }) });
      await cartService.setItem(customer, p.id, quantity, false);
      return p.id;
    },
  };
}
