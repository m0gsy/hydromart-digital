import { DomainError, HTTP_STATUS } from '@hydromart/platform';

import { DeliveryStatus } from './delivery-status';

/**
 * DLV-4: the proof was captured too far from where the order was going.
 *
 * Only raised where head office has turned enforcement on for that depot — elsewhere the
 * distance is recorded and the handover proceeds, because a pinned address is often
 * hundreds of metres from the door and the refusal would land on the courier standing at it.
 */
export class ProofTooFarError extends DomainError {
  readonly code = 'PROOF_TOO_FAR';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(meters: number, allowed: number) {
    super(
      `Bukti antar diambil ${meters} m dari alamat tujuan (batas ${allowed} m). Pastikan Anda di alamat pelanggan.`,
    );
  }
}

export class DeliveryNotFoundError extends DomainError {
  readonly code = 'DELIVERY_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Delivery not found.');
  }
}

/** An order already has a delivery assignment. */
export class DeliveryAlreadyExistsError extends DomainError {
  readonly code = 'DELIVERY_ALREADY_EXISTS';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This order already has a delivery assignment.');
  }
}

/** BR: one driver = one active order (raise MAX_ACTIVE_DELIVERIES_PER_DRIVER for multi-drop). */
export class DriverBusyError extends DomainError {
  readonly code = 'DELIVERY_DRIVER_BUSY';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This driver already has the maximum number of active deliveries.');
  }
}

export class InvalidDeliveryTransitionError extends DomainError {
  readonly code = 'DELIVERY_INVALID_TRANSITION';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(from: DeliveryStatus, to: DeliveryStatus) {
    super(`Cannot move a delivery from ${from} to ${to}.`);
  }
}

/** A driver acted on a delivery that is not theirs. */
/**
 * The delivery moved on between being read and being written (H-5).
 *
 * 409, not 422: the transition was legal when the courier's phone asked for it. Somebody
 * else — a second tap, a dispatcher — got there first, and a reload shows what happened.
 */
export class StaleDeliveryStatusError extends DomainError {
  readonly code = 'DELIVERY_STATUS_STALE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This delivery was already updated. Reload and try again.');
  }
}

export class NotAssignedDriverError extends DomainError {
  readonly code = 'DELIVERY_NOT_YOUR_DELIVERY';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor() {
    super('This delivery is assigned to another driver.');
  }
}

/** A location ping was sent for a delivery that is already delivered or failed. */
export class DeliveryNotActiveError extends DomainError {
  readonly code = 'DELIVERY_NOT_ACTIVE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Location can only be reported while a delivery is in progress.');
  }
}

/** Advancing the order on order-service failed (rejected transition or unreachable). */
export class OrderCoordinationError extends DomainError {
  readonly code = 'DELIVERY_ORDER_SYNC_FAILED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Pesanan untuk pengantaran ini gagal diperbarui. Coba lagi sebentar lagi.');
  }
}


/**
 * order-service answered 403 to the courier's own token: the order belongs to a depot this
 * account is not placed at (DepotScopeGuard), or the role may not move it. Retrying cannot
 * help and the courier cannot fix it, so it must not read as "try again" — it names the
 * real cause and who can change it (HR sets the depot placement).
 */
export class OrderOutOfScopeError extends DomainError {
  readonly code = 'DELIVERY_ORDER_OUT_OF_SCOPE';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor() {
    super('Pesanan ini bukan milik depot penempatanmu, jadi tidak bisa kamu proses. Hubungi admin depot atau HR untuk mengecek penempatan depotmu.');
  }
}

/** S1: self-claim is off for this depot, which is where every depot starts. */
export class SelfClaimDisabledError extends DomainError {
  readonly code = 'DELIVERY_SELF_CLAIM_DISABLED';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor() {
    super('Ambil pesanan sendiri belum diaktifkan di depot ini.');
  }
}

/**
 * S1: the order has not sat unclaimed long enough yet.
 *
 * The wait is the whole of the decision, not a throttle. Without it the fastest phone wins
 * every order the instant it is ready (PREPARING), and a dispatcher who was about to assign it
 * deliberately loses the race — the queue stops being a queue. With it, self-claim is what
 * happens to an order NOBODY picked up.
 */
export class SelfClaimTooSoonError extends DomainError {
  readonly code = 'DELIVERY_SELF_CLAIM_TOO_SOON';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Pesanan ini baru masuk. Tunggu sebentar sebelum bisa diambil sendiri.');
  }
}

/** S1: the order exists but is not in a state a courier may take. */
export class OrderNotClaimableError extends DomainError {
  readonly code = 'DELIVERY_ORDER_NOT_CLAIMABLE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Pesanan ini tidak bisa diambil sendiri.');
  }
}

/**
 * Somebody else claimed this order first.
 *
 * A CONFLICT, not the 422 the order-sync failure next to it raises, and the difference is
 * the whole reason this exists. `advanceOrder` swallowed every failure into
 * `OrderCoordinationError` — "Please try again", in English, on a screen that is otherwise
 * Indonesian. So the courier who lost a race by half a second was told to retry something
 * that will never succeed, while the one whose signal dropped was told the same thing about
 * something that would. Two different answers had one message.
 *
 * A network wobble still raises the 422. Only a REFUSED transition — which is what
 * order-service returns once the order has left the status the claim was built on — lands
 * here.
 */
/**
 * HD-14: the depot of this order is on a quality hold, so nobody is assigned to it and nobody takes
 * it out. Neutral text: no reason (owner decision, 26 Nov 2026). Raised from order-service's 409.
 */
export class DepotOnHoldError extends DomainError {
  readonly code = 'DELIVERY_DEPOT_ON_HOLD';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Depot ini sedang tidak melayani sementara.');
  }
}

/** `tracking` roles without `orderFulfilment` cannot cancel the order behind a delivery. */
export class StaffCannotCancelOrderError extends DomainError {
  readonly code = 'DELIVERY_STAFF_CANNOT_CANCEL_ORDER';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor() {
    super('Peran Anda tidak boleh membatalkan pesanan. Minta kepala depot atau manajer membatalkannya.');
  }
}

export class OrderAlreadyClaimedError extends DomainError {
  readonly code = 'DELIVERY_ORDER_ALREADY_CLAIMED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Pesanan ini sudah diambil orang lain.');
  }
}

/**
 * The order's payment could not be read, so whether the courier collects on delivery is
 * unknown. Refused rather than guessed — a dispatch with no COD amount hands the water over
 * and asks for nothing. 422 like the order-sync failure next to it: the request was fine,
 * the world it depends on was not.
 */
export class PaymentLookupUnavailableError extends DomainError {
  readonly code = 'DELIVERY_PAYMENT_LOOKUP_FAILED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'Metode pembayaran order ini tidak terbaca, jadi penugasan ditolak — ' +
        'kalau ini order tunai, kurir akan berangkat tanpa nominal tagihan. Coba lagi.',
    );
  }
}

export class ShiftNotFoundError extends DomainError {
  readonly code = 'SHIFT_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('No open shift found.');
  }
}

/** A courier tried to check in while a shift is still open (they must check out first). */
export class ShiftAlreadyOpenError extends DomainError {
  readonly code = 'SHIFT_ALREADY_OPEN';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('You already have an open shift. Check out before starting a new one.');
  }
}

/** Check-in was attempted away from the depot (design 3a: "Di lokasi depot · 12 m"). */
export class NotAtDepotError extends DomainError {
  readonly code = 'SHIFT_NOT_AT_DEPOT';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(distanceMeters: number, radiusMeters: number, approximate = false) {
    super(
      approximate
        ? // 2026-11-25: Muhammad Rouf stood inside Depot Jatibening and read "1391 m" — his phone
          // held only "Perkiraan", whose fix sits on Android's 2 km grid, so the distance meant
          // nothing and "kalau sudah di sana" left him guessing. On the grid, or when the phone
          // itself rates the fix ≥ 1000 m, say so and name the switch, in the words of the HR
          // punch's own refusal — GPS included, since a loose fix can also be "Tepat" with GPS off.
          'Lokasi HP kamu masih "Perkiraan" (bisa meleset beberapa kilometer), jadi tidak bisa ' +
            'membuktikan kamu di depot. Buka Setelan HP → Aplikasi → Hydromart Ops → Izin → Lokasi, ' +
            'nyalakan "Gunakan lokasi akurat", nyalakan GPS, lalu coba lagi.'
        : // Indonesian like the HR punch's own fence message; this reaches a courier verbatim.
          // 2026-11-21: a courier at the depot read 1409 m with GPS on — Android's "Perkiraan"
          // (approximate) location permission. "Turn on GPS" sent them to fix what was already on.
          `Kamu ${Math.round(distanceMeters)} m dari depot. Check-in harus dalam ${radiusMeters} m. ` +
            'Kalau sudah di sana, lokasi HP belum akurat: di izin lokasi aplikasi pilih "Tepat" (bukan "Perkiraan"), ' +
            'nyalakan GPS, tunggu sebentar, lalu coba lagi.',
    );
  }
}

/** A queued offline capture surfaced so late that its device timestamp is no longer usable. */
export class StaleCaptureError extends DomainError {
  readonly code = 'OFFLINE_CAPTURE_STALE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(maxAgeHours: number) {
    super(`Data offline sudah lebih dari ${maxAgeHours} jam. Hubungi admin depot.`);
  }
}

export class InvalidShiftTransitionError extends DomainError {
  readonly code = 'SHIFT_INVALID_TRANSITION';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(from: string, to: string) {
    super(`Cannot move a shift from ${from} to ${to}.`);
  }
}

/**
 * A courier tried to close their shift while deliveries were still on the road.
 *
 * Closing the shift ends the settlement window: the COD on a delivery completed after
 * check-out is money the deposit no longer expects, and the courier is locked out of the
 * task list they were holding. The shift stays open until the road is clear.
 */
export class ShiftHasActiveDeliveriesError extends DomainError {
  readonly code = 'SHIFT_HAS_ACTIVE_DELIVERIES';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(count: number) {
    super(
      `Masih ada ${count} pengantaran berjalan. Selesaikan, gagalkan, atau jadwalkan ulang dulu sebelum tutup shift.`,
    );
  }
}

/** Dispatch tried to assign a courier who is not checked in and ONLINE. */
export class DriverNotOnShiftError extends DomainError {
  readonly code = 'DELIVERY_DRIVER_NOT_ON_SHIFT';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This courier is not checked in and available.');
  }
}

/** A no-show was declared before enough contact attempts / wait time (design 5a). */
export class NoShowNotEligibleError extends DomainError {
  readonly code = 'DELIVERY_NO_SHOW_NOT_ELIGIBLE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(minAttempts: number, minWaitSeconds: number) {
    super(
      `A no-show needs at least ${minAttempts} contact attempts and ${minWaitSeconds}s of waiting.`,
    );
  }
}

/** Settlement was attempted on a shift that has not been checked out yet. */
export class ShiftNotEndedError extends DomainError {
  readonly code = 'SHIFT_NOT_ENDED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Check out of the shift before settling its cash.');
  }
}

/** A shift already has a cash settlement (one per shift). */
export class SettlementAlreadyExistsError extends DomainError {
  readonly code = 'SETTLEMENT_ALREADY_EXISTS';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This shift has already been settled.');
  }
}

export class SettlementNotFoundError extends DomainError {
  readonly code = 'SETTLEMENT_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Settlement not found.');
  }
}

/** Verify/dispute was attempted on a settlement that is no longer awaiting a ruling. */
export class SettlementNotSubmittedError extends DomainError {
  readonly code = 'SETTLEMENT_NOT_SUBMITTED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This settlement has already been resolved.');
  }
}

/**
 * A surplus above the threshold was verified with no note (C1).
 *
 * Deliberately NOT auto-DISPUTED: DISPUTED has no writer that can move it back out (see
 * C10), so parking the money there would hang it permanently. This asks for one sentence
 * and lets the cashier through.
 */
export class SettlementSurplusNoteRequiredError extends DomainError {
  readonly code = 'SETTLEMENT_SURPLUS_NOTE_REQUIRED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Explain the surplus in the note before verifying this deposit.');
  }
}

/**
 * CA-2-32 — the shortfall charge could not be handed to payout-service, so the deposit is
 * left awaiting a ruling rather than recorded as charged.
 *
 * The push used to be fire-and-forget: `verify` wrote `chargedToDriver: true`, the debit
 * never landed, and the settlement then said the courier had been charged money nobody
 * ever took off them. 422 like its neighbours — the cashier's request was fine, the
 * service the money moves in was not, and pressing the button again is the whole remedy.
 */
/**
 * Owner decision 2026-10-14: putting a shortfall on a courier's account is a manager's call.
 * A cashier may still verify the deposit WITHOUT charging, dispute it, or hand it over —
 * what they cannot do is turn the shortfall into the courier's debt by themselves.
 */
export class SettlementChargeNeedsManagerError extends DomainError {
  readonly code = 'SETTLEMENT_CHARGE_NEEDS_MANAGER';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor() {
    super(
      'Membebankan selisih ke kurir harus disetujui manajer. Verifikasi tanpa membebankan, ' +
        'atau minta manajer yang memverifikasi.',
    );
  }
}

/** The deposit has a shortfall charge awaiting a second person; it cannot be ruled on meanwhile. */
export class SettlementChargePendingError extends DomainError {
  readonly code = 'SETTLEMENT_CHARGE_PENDING';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Pembebanan selisih setoran ini menunggu persetujuan manajer lain. Setujui atau tolak dulu.');
  }
}

/** Approve/reject on a settlement nobody asked to charge. */
export class SettlementNoChargePendingError extends DomainError {
  readonly code = 'SETTLEMENT_NO_CHARGE_PENDING';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Tidak ada pembebanan selisih yang menunggu persetujuan pada setoran ini.');
  }
}

/** Four-eyes: whoever raised the charge cannot also be the one who approves it. */
export class SettlementChargeSelfApprovalError extends DomainError {
  readonly code = 'SETTLEMENT_CHARGE_SELF_APPROVAL';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor() {
    super('Pembebanan selisih harus disetujui orang lain, bukan yang mengajukannya.');
  }
}

export class SettlementChargeUndeliverableError extends DomainError {
  readonly code = 'SETTLEMENT_CHARGE_UNDELIVERABLE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'Pembebanan selisih ke kurir belum tercatat di buku upahnya, jadi setoran ini belum ' +
        'diverifikasi. Coba lagi.',
    );
  }
}

/** The PAID-cash total could not be read from payment-service — fail closed (money). */
export class SettlementSyncError extends DomainError {
  readonly code = 'SETTLEMENT_SYNC_FAILED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Could not compute the expected cash total. Please try again.');
  }
}

/** The depot could not be read, so check-in location cannot be verified. */
export class DepotLookupError extends DomainError {
  readonly code = 'SHIFT_DEPOT_LOOKUP_FAILED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Could not verify the depot location. Please try again.');
  }
}

/**
 * DB-2 — a report window that holds more rows than a single request should carry.
 *
 * Answered instead of truncating: the team report used to take whatever 500 rows the
 * middleware bound let through and publish them as a month's totals. "Narrow the range" is a
 * worse answer for the reader and the only honest one.
 */
export class ReportRangeTooLargeError extends DomainError {
  readonly code = 'DELIVERY_REPORT_RANGE_TOO_LARGE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(max: number) {
    super(`Rentang laporan ini melebihi ${max} pengantaran. Persempit rentang tanggalnya.`);
  }
}
