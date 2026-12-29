import { DomainError, HTTP_STATUS } from '@hydromart/platform';

import { OrderStatus } from './order-status';

export class OrderNotFoundError extends DomainError {
  readonly code = 'ORDER_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Order not found.');
  }
}

/**
 * A checkout carrying an `Idempotency-Key` this customer has already used (B-13). Raised by
 * the repository off the unique index, never surfaced to the caller: the service turns it
 * back into the order the first attempt placed, which is what the retry was asking for.
 */
/**
 * C8: the same till attempt key arrived with a different basket.
 *
 * An idempotency key promises "the same key returns the same result". The counter used to
 * honour the key alone, so a cashier who edited the basket after a failed submit got the
 * FIRST order back and a receipt for goods that were never on the counter. A key reused
 * with different content is a caller bug, not a retry, and saying so beats replaying a sale
 * nobody made.
 */
/**
 * C11: this depot does not deliver counter sales right now.
 *
 * Refused outright rather than silently downgraded to a pick-up. Taking the money and
 * handing the buyer something they did not ask for is the failure this item exists to
 * remove, not a graceful fallback.
 */
export class CounterDeliveryUnavailableError extends DomainError {
  readonly code = 'ORDER_COUNTER_DELIVERY_UNAVAILABLE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Depot ini sedang tidak melayani antar dari konter.');
  }
}

/**
 * The basket prices differently now than the total the cashier was shown and collected.
 *
 * A phone typed at the till without "Cek pelanggan" was quoted as an anonymous buyer, while
 * the sale resolves that phone and prices it as the account behind it — agen band, tier,
 * first-order promo. The cashier counted change from one number and the order recorded
 * another. Refused before anything is held or charged; the till re-quotes and asks again.
 */
export class CounterTotalChangedError extends DomainError {
  readonly code = 'ORDER_COUNTER_TOTAL_CHANGED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(total: number) {
    super(`Total penjualan berubah menjadi Rp${total.toLocaleString('id-ID')}. Periksa lalu bayar lagi.`);
  }
}

export class CounterBasketChangedError extends DomainError {
  readonly code = 'ORDER_COUNTER_BASKET_CHANGED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Keranjang berubah sejak percobaan sebelumnya. Ulangi penjualan ini.');
  }
}

/**
 * #27: the cashier typed more empties returned than galon sold in this basket — almost
 * always a typo, since a customer cannot hand over more empties than they are buying
 * filled. Refused rather than clamped: a silent clamp would record a number the cashier
 * never actually counted.
 */
export class EmptiesReturnedExceedGallonsError extends DomainError {
  readonly code = 'ORDER_EMPTIES_RETURNED_EXCEED_GALLONS';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(emptiesReturned: number, gallons: number) {
    super(`Galon kosong (${emptiesReturned}) melebihi galon isi yang dijual (${gallons}).`);
  }
}

export class DuplicateCheckoutError extends DomainError {
  readonly code = 'ORDER_DUPLICATE_CHECKOUT';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This checkout was already placed.');
  }
}

/**
 * The order moved on between being read and being written (H-4).
 *
 * 409, not 422: the transition the caller asked for was legal when they asked. Somebody
 * else got there first, and re-reading the order will show them what actually happened.
 */
export class StaleOrderStatusError extends DomainError {
  readonly code = 'ORDER_STATUS_STALE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This order was already updated by someone else. Reload and try again.');
  }
}

export class EmptyCartError extends DomainError {
  readonly code = 'ORDER_CART_EMPTY';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Your cart is empty.');
  }
}

/** The order subtotal is below the fulfilling depot's minimum order amount. */
export class BelowMinimumOrderError extends DomainError {
  readonly code = 'ORDER_BELOW_MINIMUM';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(minimum: number) {
    /*
     * CA-3-20: a customer reads this. It reached the checkout screen in English, as the
     * only warning that a minimum existed at all — the screen now says it in advance, but
     * the server's refusal is still the last word when a cart changes underneath.
     */
    super(
      `Minimum pesanan di depot ini Rp ${minimum.toLocaleString('id-ID')}. Tambah barang lagi ya.`,
    );
  }
}

/**
 * Express delivery was asked for at a depot that does not offer it. Rejecting beats
 * quietly placing a scheduled order: someone who chose "antar sekarang" wanted the next
 * hour, and a silent downgrade sells them something else at the same price.
 */
export class ExpressUnavailableError extends DomainError {
  readonly code = 'ORDER_EXPRESS_UNAVAILABLE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('This depot is not taking express deliveries right now. Please pick a time slot.');
  }
}

/**
 * "Ambil sendiri": the depot the customer picked does not take pick-up orders (the switch is
 * off for it, it is not on the active list, or an older depot-service did not say). Refused
 * outright: a pick-up is a promise that someone at THAT counter hands the goods over.
 */
export class PickupNotOfferedError extends DomainError {
  readonly code = 'ORDER_PICKUP_NOT_OFFERED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Depot ini belum melayani ambil sendiri lewat aplikasi. Pilih depot lain atau minta diantar.');
  }
}

/**
 * The depot is shut right now, so nobody is at the counter to hand the goods over. Owner
 * decision 2026-12-11: a pick-up is ordered only while the depot is open, which also keeps a
 * night-time order from being cancelled by the abandoned-order sweep before anyone saw it.
 */
export class PickupDepotClosedError extends DomainError {
  readonly code = 'ORDER_PICKUP_DEPOT_CLOSED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Depot ini sedang tutup, jadi belum bisa menerima pesanan ambil sendiri. Coba lagi saat depot buka.');
  }
}

/** A checkout is EITHER a delivery (an address) OR a pick-up (a depot) — never both, never neither. */
export class CheckoutModeError extends DomainError {
  readonly code = 'ORDER_CHECKOUT_MODE';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor() {
    super('Pilih salah satu: diantar ke alamat, atau ambil sendiri di depot.');
  }
}

/** Express, a booked slot and a delivery window all describe a delivery; a pick-up has none. */
export class PickupNoScheduleError extends DomainError {
  readonly code = 'ORDER_PICKUP_NO_SCHEDULE';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor() {
    super('Pesanan ambil sendiri tidak punya jadwal antar. Hapus pilihan antar sekarang atau jam antar.');
  }
}

/**
 * A free-shipping voucher has nothing to waive on a pick-up. Refused BEFORE it is redeemed:
 * a quote of Rp0 would otherwise be accepted and then burn one of the customer's uses.
 */
export class FreeShippingNotForPickupError extends DomainError {
  readonly code = 'ORDER_FREE_SHIPPING_NOT_FOR_PICKUP';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Voucher gratis ongkir hanya berlaku untuk pesanan yang diantar. Lepas voucher ini atau pilih diantar.');
  }
}

/** The handover endpoint was pointed at an order that is not an "ambil sendiri" order. */
export class NotAPickupOrderError extends DomainError {
  readonly code = 'ORDER_NOT_A_PICKUP';
  // Same family and status as its sibling NotACounterSaleError: the route does not fit this order.
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Ini bukan pesanan ambil sendiri.');
  }
}

/**
 * A staff status step that only a courier delivery has (preparing, assigned, picked up, on the
 * way, delivered) — or COMPLETED, which a pick-up reaches through the handover button alone.
 * The text names the way out, because an Ops app older than the handover button shows this
 * to a person standing at the counter.
 */
export class PickupNoCourierError extends DomainError {
  readonly code = 'ORDER_PICKUP_NO_COURIER';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super(
      'Pesanan ini diambil sendiri di depot, tanpa kurir. Selesaikan dengan tombol Serahkan ' +
        '(perbarui aplikasi Ops bila tombolnya belum ada).',
    );
  }
}

/** A pick-up has no delivery address, no slot and no courier route to move, and its depot is the customer's choice. */
export class PickupOrderFixedError extends DomainError {
  readonly code = 'ORDER_PICKUP_FIXED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Pesanan ambil sendiri tidak punya alamat atau jadwal antar yang bisa diubah. Batalkan lalu pesan ulang bila perlu.');
  }
}

/**
 * At the handover the cashier must say how many empties the customer gave back, even if it is
 * none (0 is an answer). Left blank, depot-service books every gallon as issued and never
 * returned, which inflates what the customer is said to owe.
 */
export class EmptiesRequiredError extends DomainError {
  readonly code = 'ORDER_EMPTIES_REQUIRED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Isi jumlah galon kosong yang diterima, isi 0 bila pelanggan tidak membawa galon kosong.');
  }
}

/**
 * The delivery address is outside every active depot's service area. Only thrown when the
 * depot directory was reachable and returned depots — an outage is DepotUnavailableError
 * (fail-closed: checkout, and since 2026-11-20 a subscription's create and move, refuse).
 */
/**
 * HD-14: the depot is on a quality hold, so it takes no new sale (online order, scheduled order,
 * counter sale) and no courier takes one of its orders out. Neutral on purpose: no reason, no
 * word about a lab test (owner decision, 26 Nov 2026). 409 so clients can tell it from "closed".
 */
export class DepotOnHoldError extends DomainError {
  readonly code = 'DEPOT_ON_HOLD';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Depot ini sedang tidak melayani sementara.');
  }
}

export class OutOfServiceAreaError extends DomainError {
  readonly code = 'ORDER_OUT_OF_SERVICE_AREA';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'Alamat pengiriman ini di luar area layanan semua depot kami, jadi belum bisa diantar. Pilih alamat lain atau perbaiki titik petanya.',
    );
  }
}

/**
 * Owner decision 2026-11-20: no order without a map pin.
 *
 * An unpinned address used to go to whichever depot the customer picked from a list, which
 * priced the order (and its vouchers) at any depot they liked and gave the courier an
 * address nobody had put on a map. The pin decides the depot now, so without one there is
 * nothing to route by.
 */
export class PinRequiredError extends DomainError {
  readonly code = 'ORDER_PIN_REQUIRED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'Alamat ini belum punya pin lokasi. Pasang pinnya di menu Alamat, atau isi alamat baru dengan pin, lalu pesan lagi.',
    );
  }
}

/** Manual depot assignment only fills a blank — an order already routed keeps its depot. */
export class OrderAlreadyRoutedError extends DomainError {
  readonly code = 'ORDER_ALREADY_ROUTED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This order already has a depot.');
  }
}

/** CA-2-56: nothing to move — this order has no depot yet, so it is an assignment. */
export class OrderNotRoutedError extends DomainError {
  readonly code = 'ORDER_NOT_ROUTED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Pesanan ini belum punya depot — tetapkan depotnya, bukan pindahkan.');
  }
}

/**
 * CA-2-56: an order can only be MOVED while nothing has physically left a depot.
 *
 * From PICKED_UP onward the goods are on a courier's bike, dispatched from the old depot;
 * changing the order's depot then would not re-route anything, it would only make the
 * record disagree with where the water actually is. DRIVER_ASSIGNED is refused for the
 * same reason one step earlier: delivery-service already holds an assignment at the old
 * depot, and a silent move would leave a courier attached to another depot's order.
 */
export class OrderNotReroutableError extends DomainError {
  readonly code = 'ORDER_NOT_REROUTABLE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(status: string) {
    super(
      `Pesanan berstatus ${status} tidak bisa dipindah depot. Batalkan penugasan kurirnya dulu, atau batalkan pesanannya.`,
    );
  }
}

/** The depot the caller picked is unknown or not active. */
export class DepotUnavailableError extends DomainError {
  readonly code = 'ORDER_DEPOT_UNAVAILABLE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Depot belum bisa dijangkau saat ini. Coba lagi sebentar lagi.');
  }
}

/** A supplied voucher could not be applied (invalid, or promo-service unreachable). */
export class VoucherRejectedError extends DomainError {
  readonly code = 'ORDER_VOUCHER_REJECTED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(message = 'This voucher could not be applied.') {
    super(message);
  }
}

/**
 * One promo per order (owner decision 2026-12-29): a voucher replaces the automatic promos. An
 * app build from before that rule still shows the two added up, so billing its order would charge
 * a total its screen never showed. It is refused instead, and the voucher stays unspent.
 */
export class VoucherWithPromoError extends DomainError {
  readonly code = 'ORDER_VOUCHER_WITH_PROMO';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'Voucher tidak bisa digabung dengan promo lain. Perbarui aplikasi untuk memakai voucher ini, ' +
        'atau hapus vouchernya dan pesan dengan promo yang ada.',
    );
  }
}

/** A reseller's order already gets agen pricing — vouchers cannot stack on top of it. */
export class ResellerVoucherNotAllowedError extends DomainError {
  readonly code = 'ORDER_RESELLER_VOUCHER_FORBIDDEN';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Reseller pricing already applies — vouchers cannot be used on this order.');
  }
}

/* ---------- Counter void ---------- */

/** Only a counter sale is voided at the till; a delivery order goes through refunds. */
export class NotACounterSaleError extends DomainError {
  readonly code = 'ORDER_NOT_A_COUNTER_SALE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'Hanya penjualan konter yang bisa dibatalkan di kasir. Pesanan antar lewat proses refund.',
    );
  }
}

/** The sale belongs to a day already reconciled — reversing it would move settled money. */
export class VoidWindowClosedError extends DomainError {
  readonly code = 'ORDER_VOID_WINDOW_CLOSED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Penjualan ini dibuat sebelum shift kasir yang sedang buka, jadi tidak bisa dibatalkan di kasir. Ajukan refund.');
  }
}

/** W4: a cashier voids only a sale they rang up; `depotFinance` roles may void any. */
export class CounterSaleNotYoursError extends DomainError {
  readonly code = 'COUNTER_SALE_NOT_YOURS';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor() {
    super('Penjualan ini dibuat kasir lain. Minta manajer atau supervisor untuk membatalkannya.');
  }
}

/** W5: a counter delivery below the depot's minimum order. Pick-up is never subject to it. */
export class CounterBelowMinimumError extends DomainError {
  readonly code = 'COUNTER_BELOW_MINIMUM';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(minimum: number) {
    super(`Minimum pesanan antar di depot ini Rp${minimum.toLocaleString('id-ID')}.`);
  }
}

/** The money could not be given back, so the sale must keep standing. */
export class PaymentReversalFailedError extends DomainError {
  readonly code = 'ORDER_PAYMENT_REVERSAL_FAILED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'Pembayaran belum bisa dikembalikan, jadi penjualan tidak dibatalkan. Coba lagi sebentar.',
    );
  }
}

/** Two cashiers voiding the same sale: only the first may restock and refund it. */
/**
 * A counter delivery the courier is carrying: it ends through the courier's own flow (Gagal
 * antar), which settles the cash they may hold. Refused before any money moves.
 */
export class CounterSaleWithCourierError extends DomainError {
  readonly code = 'COUNTER_SALE_WITH_COURIER';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super(
      'Pesanan antar ini sedang dibawa kurir, jadi tidak bisa dibatalkan dari kasir. Minta kurir menandai Gagal antar di aplikasinya.',
    );
  }
}

export class OrderAlreadyVoidedError extends DomainError {
  readonly code = 'ORDER_ALREADY_VOIDED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Penjualan ini sudah dibatalkan.');
  }
}

/** No open cashier shift: the cash would enter a drawer nobody is answerable for. */
export class NoOpenShiftError extends DomainError {
  readonly code = 'ORDER_NO_OPEN_SHIFT';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Buka shift kasir dulu sebelum mencatat penjualan di konter.');
  }
}

/**
 * §I: the cashier typed a phone and customer-service could not say who it belongs to.
 *
 * Fail CLOSED, deliberately, even though every other counter coordination call fails open.
 * The replay guard (B-13) is keyed by customer id, so booking this sale to the anonymous
 * sentinel would hide a retry of a sale already recorded under the resolved buyer — and
 * the till would sell the same goods twice. Refusing is recoverable: the cashier taps
 * Bayar again, or clears the phone field and rings it up anonymously.
 */
export class CounterBuyerUnresolvedError extends DomainError {
  readonly code = 'ORDER_COUNTER_BUYER_UNRESOLVED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'Nomor pembeli belum bisa dicek sekarang. Coba lagi, atau kosongkan nomornya untuk jual tanpa nama.',
    );
  }
}

/**
 * K3.1: the same refusal, for the case where retrying can never work.
 *
 * `resolveByPhone` returns null both when customer-service is unreachable — a blip, and
 * "coba lagi" is the right advice — and when `INTERNAL_SERVICE_KEY` is simply not set, which
 * is a deployment that will answer identically for as long as it stands. The counter fails
 * CLOSED for a named buyer, so the cashier was handed "coba lagi" against a wall: they
 * retried, it failed, they retried, and nothing anywhere said the key was missing.
 *
 * Separate error, separate message, and it names the fix — because the person reading it is
 * standing at a till with a customer waiting, and the only thing they can actually do is
 * clear the phone number and sell it unnamed while somebody else fixes the deployment.
 */
export class CounterBuyerDirectoryUnconfiguredError extends DomainError {
  readonly code = 'ORDER_COUNTER_DIRECTORY_UNCONFIGURED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'Depot ini belum bisa mencari pembeli lewat nomor (kunci layanan internal belum diatur). ' +
        'Mencoba lagi tidak akan berhasil — kosongkan nomornya untuk jual tanpa nama, lalu laporkan ke admin.',
    );
  }
}

/** A voucher lives in one buyer's wallet — an anonymous counter sale has none to spend. */
export class AnonymousVoucherNotAllowedError extends DomainError {
  readonly code = 'ORDER_ANONYMOUS_VOUCHER_FORBIDDEN';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Enter the buyer’s phone number first — a voucher belongs to an account.');
  }
}

/** Nothing is delivered at the counter, so a free-shipping voucher would burn for nothing. */
export class ShippingVoucherAtCounterError extends DomainError {
  readonly code = 'ORDER_SHIPPING_VOUCHER_AT_COUNTER';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'This voucher only waives delivery, and a counter sale has none. Keep it for a delivery order.',
    );
  }
}

/** The fulfilling depot cannot hold enough stock for the order (oversell prevention). */
export class InsufficientStockError extends DomainError {
  readonly code = 'ORDER_INSUFFICIENT_STOCK';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(message = 'Some items are out of stock at the fulfilling depot.') {
    super(message);
  }
}

/**
 * Stock could not be reserved because depot-service could not be reached or answered
 * with something other than a verdict (B-6b).
 *
 * The same reasoning as CatalogUnavailableError, applied to stock instead of price: if we
 * cannot confirm the reservation, we do not get to assume it succeeded. Reserve used to
 * fail OPEN on everything except an explicit 422, so a depot-service outage silently
 * converted every order placed in that window into an unreserved one — the ledger and the
 * physical shelf diverged with no error anywhere, and the divergence compounded with the
 * settle race (B-5).
 */
export class StockCheckUnavailableError extends DomainError {
  readonly code = 'ORDER_STOCK_CHECK_UNAVAILABLE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Could not confirm stock right now. Please try again.');
  }
}

/** A cart item references a product that no longer exists or is inactive. */
export class ProductUnavailableError extends DomainError {
  readonly code = 'ORDER_PRODUCT_UNAVAILABLE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(productId: string) {
    super(`Product ${productId} is no longer available.`);
  }
}

/**
 * The catalog could not be reached to price the order (BR: never trust client prices).
 *
 * 503, not 422: 422 says the request was unprocessable, and this request was fine — the
 * thing it needed was busy. It was 422 here and a bare 500 everywhere the adapter threw,
 * so the same outage was described to the customer two different wrong ways. One error,
 * one status, and it says retrying is worth doing because it is.
 */
export class CatalogUnavailableError extends DomainError {
  readonly code = 'ORDER_CATALOG_UNAVAILABLE';
  readonly status = HTTP_STATUS.SERVICE_UNAVAILABLE;
  constructor() {
    super('Katalog produk sedang sibuk. Tunggu sebentar, lalu coba lagi.');
  }
}

/**
 * A water meter only counts up. A closing reading below its opening means a typo
 * or a swapped pair, and accepting it would report a negative day of production.
 */
export class MeterReadingBackwardsError extends DomainError {
  readonly code = 'ORDER_METER_READING_BACKWARDS';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(which: 'produksi' | 'air baku') {
    super(`Angka meteran ${which} akhir tidak boleh lebih kecil dari angka awal.`);
  }
}

/** Owner decision 2026-11-20: a previous day is corrected only with a reason. */
export class MeterCorrectionReasonRequiredError extends DomainError {
  readonly code = 'ORDER_METER_CORRECTION_REASON_REQUIRED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Koreksi meteran hari sebelumnya wajib menulis alasan (minimal 4 karakter).');
  }
}

/** A closing-only write for a day whose opening reading was never entered. */
export class MeterReadingNotOpenedError extends DomainError {
  readonly code = 'ORDER_METER_READING_NOT_OPENED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Meteran awal hari ini belum dicatat, jadi meteran akhir belum bisa disimpan.');
  }
}

/** BR-006: cancellation is only allowed before a driver is assigned. */
export class OrderNotCancellableError extends DomainError {
  readonly code = 'ORDER_NOT_CANCELLABLE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(status: OrderStatus) {
    super(`An order in status ${status} can no longer be cancelled.`);
  }
}

/** FR-036/FR-052: a requested delivery time is not one the depot can book. */
export class InvalidDeliveryScheduleError extends DomainError {
  readonly code = 'ORDER_SCHEDULE_INVALID';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(
    reason: 'NOT_A_DATE' | 'NOT_A_SLOT' | 'TOO_SOON' | 'BEYOND_HORIZON' | 'EXPRESS' | 'CLOSED_DAY',
  ) {
    super(
      {
        NOT_A_DATE: 'Waktu pengiriman tidak valid.',
        NOT_A_SLOT: 'Waktu pengiriman harus tepat di awal salah satu jam antar yang tersedia di depot ini.',
        TOO_SOON: 'Jam antar itu sudah terlalu dekat atau sudah lewat. Pilih jam yang lebih lambat.',
        BEYOND_HORIZON: 'Pengiriman hanya bisa dijadwalkan sampai beberapa hari ke depan.',
        EXPRESS: 'Antar sekarang (express) tidak bisa digabung dengan jadwal. Pilih salah satu.',
        CLOSED_DAY: 'Depot ini libur atau tutup pada hari itu. Pilih hari lain.',
      }[reason],
    );
  }
}

/** 2026-11-20: the customer can no longer, or not this way, change this order's address. */
export class OrderAddressNotChangeableError extends DomainError {
  readonly code = 'ORDER_ADDRESS_NOT_CHANGEABLE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(reason: 'STATUS' | 'NO_PIN' | 'OTHER_DEPOT' | 'UNROUTED') {
    super(
      {
        STATUS: 'Pesanan ini sudah mulai disiapkan, alamatnya tidak bisa diubah lagi. Hubungi depot.',
        UNROUTED: 'Pesanan ini belum terhubung ke depot. Hubungi CS untuk mengubah alamatnya.',
        NO_PIN: 'Alamat baru belum punya pin lokasi. Pasang pinnya dulu di menu Alamat.',
        OTHER_DEPOT:
          'Alamat baru ini dilayani depot lain, jadi pesanan tidak bisa dipindah. Batalkan lalu pesan ulang, atau hubungi depot.',
      }[reason],
    );
  }
}

/** FR-052: the customer can no longer move this order's delivery time. */
export class OrderNotReschedulableError extends DomainError {
  readonly code = 'ORDER_NOT_RESCHEDULABLE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(reason: 'STATUS' | 'EXPRESS' | 'TOO_LATE') {
    super(
      {
        STATUS: 'Pesanan ini sudah diproses lebih jauh, jadwalnya tidak bisa diubah lagi.',
        EXPRESS: 'Pesanan antar sekarang (express) tidak punya jadwal untuk diubah.',
        TOO_LATE: 'Jadwal tidak bisa diubah kurang dari 2 jam sebelum jam antar.',
      }[reason],
    );
  }
}

/** Spec 7b: subscription not found (or not owned by the caller). */
export class SubscriptionNotFoundError extends DomainError {
  readonly code = 'SUBSCRIPTION_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Subscription not found.');
  }
}

/** Spec 7b: the requested action is not valid for a cancelled subscription. */
export class SubscriptionNotActionableError extends DomainError {
  readonly code = 'SUBSCRIPTION_NOT_ACTIONABLE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('A cancelled subscription can no longer be changed.');
  }
}

/**
 * D3: a subscription is refused at birth when its address cannot be routed to a depot.
 *
 * The sweep resolves a depot from the saved address and has nothing to fall back on — no
 * customer to ask, no depot picker, no session. An address with no map pin therefore
 * produces a plan that is ACTIVE forever, delivers nothing, and explains nothing: the
 * customer sets it up, sees "Aktif", and waits. Refusing while somebody is still on the
 * screen to fix the address is the only moment this can be said out loud.
 */
export class SubscriptionAddressNotRoutableError extends DomainError {
  readonly code = 'SUBSCRIPTION_ADDRESS_NOT_ROUTABLE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'Alamat ini belum punya titik peta, jadi langganan tidak bisa dijadwalkan. ' +
        'Buka alamat itu dan tekan "Gunakan lokasi saya" dulu.',
    );
  }
}

/** The `subscriptions.galon` feature flag is OFF: no new plans are being taken. */
export class SubscriptionsDisabledError extends DomainError {
  readonly code = 'SUBSCRIPTIONS_DISABLED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Langganan galon sedang tidak dibuka. Silakan pesan satuan untuk saat ini.');
  }
}

/**
 * D10: a subscription depot staff tried to create for a customer who has no saved address.
 *
 * The engine delivers to an address, and the only honest one is the customer's own. A depot
 * operator typing one on somebody else's behalf is how the unroutable plans D3 now refuses
 * were created — so this refuses instead, and names the missing thing so the operator can
 * ask the customer to add it.
 */
export class SubscriptionCustomerAddressMissingError extends DomainError {
  readonly code = 'SUBSCRIPTION_CUSTOMER_ADDRESS_MISSING';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'Pelanggan ini belum punya alamat tersimpan, jadi langganan tidak bisa dibuat. ' +
        'Minta pelanggan menambah alamat berikut titik petanya dulu.',
    );
  }
}

/** Spec 7c: an order can only be reviewed once it has been delivered/completed. */
export class OrderNotReviewableError extends DomainError {
  readonly code = 'ORDER_NOT_REVIEWABLE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(status: OrderStatus) {
    super(`An order in status ${status} cannot be reviewed yet.`);
  }
}

/** Spec 7c: one review per order. */
export class OrderAlreadyReviewedError extends DomainError {
  readonly code = 'ORDER_ALREADY_REVIEWED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This order has already been reviewed.');
  }
}

/** BR-012: the requested status transition is not legal from the current status. */
export class InvalidStatusTransitionError extends DomainError {
  readonly code = 'ORDER_INVALID_STATUS_TRANSITION';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(from: OrderStatus, to: OrderStatus) {
    super(`Cannot move an order from ${from} to ${to}.`);
  }
}

/**
 * A report asked for more orders than one response is allowed to materialise (audit H-46).
 * The alternative is silently truncating the window, which returns a revenue number that
 * looks right and is not — a narrower range is a worse report, a wrong one is a liability.
 */
export class ReportRangeTooLargeError extends DomainError {
  readonly code = 'ORDER_REPORT_RANGE_TOO_LARGE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(maxOrders: number) {
    super(`This range covers more than ${maxOrders} orders. Narrow the date range.`);
  }
}

/** WhatsApp ordering: the accept gate could not make sure the order has its payment. Retrying is worth it. */
export class WaPaymentUnreadableError extends DomainError {
  readonly code = 'ORDER_WA_PAYMENT_UNREADABLE';
  readonly status = HTTP_STATUS.SERVICE_UNAVAILABLE;
  constructor() {
    super('Pembayaran pesanan WA belum tercatat, coba lagi sebentar.');
  }
}

/** WhatsApp ordering: a QRIS order is accepted once staff confirm its payment, not before. */
export class WaQrisNotConfirmedError extends DomainError {
  readonly code = 'ORDER_WA_QRIS_NOT_CONFIRMED';
  readonly status = HTTP_STATUS.CONFLICT;
  // A cash order lands here only when another payment (opened in the app) blocks its CASH row.
  constructor(method: 'CASH' | 'QRIS') {
    super(
      method === 'CASH'
        ? 'Pesanan bayar tunai ini punya pembayaran lain yang belum lunas. Buka menu Pembayaran untuk cek.'
        : 'QRIS belum dikonfirmasi. Buka menu Pembayaran untuk cek bukti bayar.',
    );
  }
}

/** WhatsApp ordering: a service the order needs did not answer. n8n retries, then raises its alarm. */
export class WaOrderDependencyError extends DomainError {
  readonly code = 'ORDER_WA_DEPENDENCY_UNAVAILABLE';
  readonly status = HTTP_STATUS.SERVICE_UNAVAILABLE;
  constructor(what: string) {
    super(`Sistem sedang sibuk (${what}), coba lagi beberapa menit.`);
  }
}
