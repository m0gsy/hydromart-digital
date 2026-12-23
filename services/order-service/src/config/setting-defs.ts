import { SettingType } from '@hydromart/platform';

export interface SettingDef {
  key: string;
  label: string;
  type: SettingType;
  unit?: string;
  min?: number;
  max?: number;
  envDefault: number | string;
  /** `string` settings only: regex the written value must match (see the platform slice). */
  pattern?: string;
  /** Global-only tunable: no per-depot override is offered (server rejects DEPOT scope). */
  global?: boolean;
}

// Business tunables ONLY. Env keys stay the boot-time fallback; values here are the
// documented defaults so the UI can show "ikut default (N)" before any override.
// envDefault must mirror this service's env.validation.ts defaults
export const SETTING_DEFS: SettingDef[] = [
  // C13: `deliveryFee` used to live here. It was declared, it had a reader, and it had
  // ZERO callers — the fee that actually bills is `depot.deliveryFee`, read through
  // DepotDirectoryPort. A settings screen that offers a lever moving nothing is worse than
  // one that offers nothing: somebody sets it, watches orders price the same, and stops
  // trusting the screen. Removed rather than wired up, because the depot already owns it.
  {
    key: 'abandonMinutes',
    // M4-18: the old label said "keranjang terbengkalai", but this threshold is measured
    // on CREATED orders that were never confirmed, not on carts. The key keeps its name
    // so no stored override is orphaned; only the human-facing label changes.
    label: 'Batas order belum dikonfirmasi',
    type: 'int',
    unit: 'menit',
    min: 5,
    max: 1440,
    envDefault: 60,
  },
  // Spec 7b's "hemat 5%" on every subscription delivery. Per-depot like every other
  // money rate: the depot funds the discount, so the depot sets it. Whole percent —
  // an operator types "5" and the getter divides. Capped at 50%: past that a
  // "discount" is a pricing decision, not a subscription perk.
  {
    key: 'subscriptionDiscountPct',
    label: 'Diskon langganan',
    type: 'number',
    unit: '%',
    min: 0,
    max: 50,
    envDefault: 5,
  },
  // Divisor that turns a water-meter variance in litres into "setara galon". Nominal
  // fill volume, not the physical one: it only exists to express a leftover in a unit
  // an operator thinks in. Per-depot because a depot that sells 15L as its main line
  // wants its leftovers counted in 15L units.
  {
    key: 'meterReferenceVolumeMl',
    label: 'Isi galon acuan (rekonsiliasi meteran)',
    type: 'int',
    unit: 'ml',
    min: 1000,
    max: 100000,
    envDefault: 19000,
  },
  // Litres, not rupiah, on purpose: the rupiah figure is null on a day with no
  // delivered galon (nothing to derive a per-galon price from), and an alert that
  // goes quiet exactly when a depot sold nothing is the wrong alert.
  {
    key: 'meterVarianceToleranceLiters',
    label: 'Ambang selisih meteran air',
    type: 'int',
    unit: 'liter',
    min: 0,
    max: 100000,
    envDefault: 200,
  },
  // #24: a tank's physical size, so a % reading off the dial can be read as litres. Per-
  // depot with no sensible shared default — tanks vary by a factor of 10 or more between
  // depots — so 0 (the env default) is read as "not configured" rather than a real tank
  // of zero litres, the same honesty rule the readings next to it already follow.
  {
    key: 'meterTankCapacityLiters',
    label: 'Kapasitas tandon air',
    type: 'int',
    unit: 'liter',
    min: 0,
    max: 1000000,
    envDefault: 0,
  },
  // Delivery timing, which used to live in the checkout page as three constants: the
  // slot list, the express surcharge and its ETA. The surcharge in particular was shown
  // to the customer and never charged — order pricing had no express component at all —
  // so this is the money path, not a preference screen.
  //
  // Per-depot on purpose: a depot with one courier does not offer the same windows, or
  // the same "now", as a depot with six.
  {
    key: 'expressEnabled',
    label: 'Antar sekarang (1 = tawarkan, 0 = jangan)',
    type: 'int',
    min: 0,
    max: 1,
    envDefault: 1,
  },
  /**
   * C11: whether this depot will deliver a sale rung up at its own counter.
   *
   * Per-depot because the answer is operational, not policy: a depot with one courier who
   * is already out cannot promise it, and the honest place to say so is per depot.
   *
   * Killing it makes the counter refuse a delivery request outright rather than take the
   * money and quietly hand the buyer a pick-up — that failure mode is exactly what C11
   * exists to remove.
   */
  {
    key: 'counterDelivery',
    label: 'Antar dari konter (1 = layani, 0 = ambil sendiri saja)',
    type: 'int',
    min: 0,
    max: 1,
    envDefault: 1,
  },
  /**
   * WhatsApp ordering (plan v3): this depot takes orders from the central WhatsApp number. Off by
   * default everywhere; head office switches it on per depot (pilot: Jatiwaringin). Off means the
   * bot answers "depot belum melayani pesanan WhatsApp" and no order is made.
   */
  {
    key: 'waOrder',
    label: 'Pesan lewat WhatsApp (1 = terima, 0 = tidak)',
    type: 'int',
    min: 0,
    max: 1,
    envDefault: 0,
  },
  /**
   * How many first-time buyers one cashier may give the "pelanggan baru" promo to in a day.
   *
   * Per depot because it is a trust decision about that depot's tills. The counter mints an
   * account for any number the cashier types, and a brand-new account is a "new customer" —
   * so without a ceiling a typed-in number is a way to hand out a first-order promo. Past the
   * ceiling the buyer is still served, at the price without that promo, and the screen says why.
   * 0 means the counter never grants it.
   */
  {
    key: 'counterFirstOrderDailyCap',
    label: 'Batas pembeli baru per kasir per hari (promo pelanggan baru)',
    type: 'int',
    unit: 'pembeli',
    min: 0,
    max: 1000,
    envDefault: 5,
  },
  {
    key: 'expressFee',
    label: 'Biaya antar sekarang',
    type: 'money',
    unit: 'Rp',
    min: 0,
    max: 1000000,
    envDefault: 5000,
  },
  {
    key: 'expressEtaMinMinutes',
    label: 'Estimasi antar sekarang (tercepat)',
    type: 'int',
    unit: 'menit',
    min: 5,
    max: 480,
    envDefault: 30,
  },
  {
    key: 'expressEtaMaxMinutes',
    label: 'Estimasi antar sekarang (terlama)',
    type: 'int',
    unit: 'menit',
    min: 5,
    max: 480,
    envDefault: 60,
  },
  // Comma-separated `HH.MM-HH.MM`, in the order they should be offered. The pattern is
  // enforced on write: this string is parsed by the checkout screen, and a typo here
  // would otherwise surface as a missing or malformed slot in front of a customer.
  {
    key: 'deliverySlots',
    label: 'Slot jam antar (pisah koma, contoh 09.00-11.00)',
    type: 'string',
    envDefault: '09.00-11.00,11.00-13.00,13.00-15.00,15.00-17.00,17.00-19.00',
    pattern: '^\\d{2}\\.\\d{2}-\\d{2}\\.\\d{2}(,\\d{2}\\.\\d{2}-\\d{2}\\.\\d{2})*$',
  },
  // A1's kill switch. `SettingType` has no boolean, so it is an int pinned to 0/1 like
  // `expressEnabled`. 1 = the cart quotes the depot's own price (what checkout bills);
  // 0 = the cart goes back to catalog base prices and says so via `pricingBasis`.
  // Per-depot, because the blast radius of a bad depot price row is one depot.
  {
    key: 'cartDepotPricing',
    label: 'Keranjang pakai harga depot (1 = ya, 0 = harga katalog)',
    type: 'int',
    min: 0,
    max: 1,
    envDefault: 1,
  },
  // B1's kill switch. Off takes the "Selesaikan" button off the depot queue and leaves
  // delivery-service's own DELIVERED->COMPLETED path exactly as it is. Int 0/1 because
  // `SettingType` has no boolean, same shape as `expressEnabled`.
  {
    key: 'staffCompleteDelivered',
    label: 'Staf boleh menyelesaikan pesanan terkirim (1 = ya, 0 = tidak)',
    type: 'int',
    min: 0,
    max: 1,
    envDefault: 1,
  },
  // D1 kill switch. GLOBAL only: the sweep is not depot-scoped, so a per-depot override
  // would be a lever that moves nothing — the same trap `deliveryFee` was removed for.
  {
    key: 'subscriptionSweepExempt',
    label: 'Pesanan langganan kebal sapuan kedaluwarsa (1 = ya, 0 = tidak)',
    type: 'int',
    min: 0,
    max: 1,
    envDefault: 1,
    global: true,
  },
  {
    key: 'stalledHours',
    label: 'Batas pesanan mandek di depot',
    type: 'int',
    unit: 'jam',
    min: 1,
    max: 168,
    envDefault: 24,
  },
  // Review request. GLOBAL only: the sweep is not depot-scoped, so a per-depot override would be
  // a lever that moves nothing — the same trap `deliveryFee` was removed for.
  {
    key: 'reviewRequestDelayMinutes',
    label: 'Jeda minta ulasan setelah pesanan sampai',
    type: 'int',
    unit: 'menit',
    min: 5,
    max: 1440,
    envDefault: 30,
    global: true,
  },
  {
    key: 'reviewRequestWindowHours',
    label: 'Batas terlambat minta ulasan',
    type: 'int',
    unit: 'jam',
    min: 1,
    max: 720,
    envDefault: 72,
    global: true,
  },
];

// Null-prototype so keys like `constructor`/`toString` don't resolve to inherited
// Object.prototype members and slip past the `if (!def) throw` unknown-key guard.
export const SETTING_DEF_BY_KEY: Record<string, SettingDef> = Object.assign(
  Object.create(null),
  Object.fromEntries(SETTING_DEFS.map((d) => [d.key, d])),
);
