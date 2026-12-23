import { DomainError, HTTP_STATUS } from '@hydromart/platform';

import { PaymentStatus } from './payment';

export class PaymentNotFoundError extends DomainError {
  readonly code = 'PAYMENT_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Payment not found.');
  }
}

/**
 * The order is already over (cancelled or voided), so there is nothing left to pay for.
 * Without this a payment opened in the gap between a cancel's reversal and its status move
 * sat PENDING on a dead order — and if it was then confirmed, the money was held with no
 * order to fulfil it.
 */
export class OrderNotPayableError extends DomainError {
  readonly code = 'PAYMENT_ORDER_NOT_PAYABLE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Pesanan ini sudah dibatalkan, jadi tidak bisa dibayar.');
  }
}

/** An order already has an active (PENDING/PAID) payment. */
export class PaymentAlreadyExistsError extends DomainError {
  readonly code = 'PAYMENT_ALREADY_EXISTS';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This order already has an active payment.');
  }
}

export class InvalidPaymentTransitionError extends DomainError {
  readonly code = 'PAYMENT_INVALID_TRANSITION';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(from: PaymentStatus, to: PaymentStatus) {
    super(`Cannot move a payment from ${from} to ${to}.`);
  }
}

export class PaymentNotRefundableError extends DomainError {
  readonly code = 'PAYMENT_NOT_REFUNDABLE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(status: PaymentStatus) {
    super(`A payment in status ${status} cannot be refunded.`);
  }
}

/** DEP-26: a partial refund must be a whole, positive amount no larger than the payment. */
export class InvalidRefundAmountError extends DomainError {
  readonly code = 'PAYMENT_INVALID_REFUND_AMOUNT';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor(max: number) {
    super(`The refund amount must be a whole number between 1 and ${max}.`);
  }
}

/** DEP-26 review: a cancelled order is owed its money in full; a part-refund would strand the rest. */
export class PartialRefundOnCancelledOrderError extends DomainError {
  readonly code = 'PAYMENT_PARTIAL_REFUND_CANCELLED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'Pesanan ini sudah dibatalkan, jadi refundnya harus penuh - sisanya tidak bisa dikembalikan terpisah.',
    );
  }
}

/** The gateway is unreachable or not configured for an online method. */
export class GatewayUnavailableError extends DomainError {
  readonly code = 'PAYMENT_GATEWAY_UNAVAILABLE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Could not reach the payment provider. Please try again.');
  }
}

/** PPA-04: the person who asked for a refund may not also approve it (no second pair of eyes). */
export class RefundSelfApprovalError extends DomainError {
  readonly code = 'REFUND_SELF_APPROVAL';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor() {
    super('Pengaju refund tidak boleh menyetujui refund yang diajukannya sendiri.');
  }
}

/** Approve/reject was called on a refund that is not awaiting HQ approval. */
export class RefundNotPendingError extends DomainError {
  readonly code = 'REFUND_NOT_PENDING';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This refund is not awaiting approval.');
  }
}

/**
 * CA-2-34: a cancelled order that was paid gets its money back, full stop.
 *
 * Refusing a refund used to be available on any queued row. On a CANCELLED order that
 * left the customer's money with the business with no cash back, no store credit, and
 * nothing said to them — the order was over and the money simply stayed. Rejection is now
 * for disputes on orders that are still standing; a cancelled one is not a judgement call.
 */
export class RefundOnCancelledOrderError extends DomainError {
  readonly code = 'REFUND_CANCELLED_ORDER';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'Pesanan ini sudah dibatalkan, jadi refundnya tidak bisa ditolak — uang pelanggan harus dikembalikan.',
    );
  }
}

/**
 * CA-2-34: the order behind this refund could not be read, so we cannot prove it was NOT
 * cancelled. Refusing is the answer that cannot take a customer's money by accident.
 */
export class RefundOrderUnreadableError extends DomainError {
  readonly code = 'REFUND_ORDER_UNREADABLE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Status pesanan tidak terbaca, jadi penolakan refund tidak bisa diproses. Coba lagi.');
  }
}

/**
 * WhatsApp ordering: order-service could not say whose order it is (coordination off or
 * unreachable). No payment is created without knowing the buyer and the total.
 */
export class WhatsAppOrderUnreadableError extends DomainError {
  readonly code = 'WA_ORDER_UNREADABLE';
  readonly status = HTTP_STATUS.SERVICE_UNAVAILABLE;
  constructor() {
    super('Pesanan WhatsApp tidak terbaca, pembayarannya belum dicatat. Coba lagi sebentar lagi.');
  }
}

/** D1 follow-up: delivery-service could not say whether the courier's deposit lists the order. */
export class CourierDepositUnreadableError extends DomainError {
  readonly code = 'COURIER_DEPOSIT_UNREADABLE';
  readonly status = HTTP_STATUS.SERVICE_UNAVAILABLE;
  constructor() {
    super('Status setoran kurir tidak terbaca. Coba lagi sebentar lagi.');
  }
}

/** D1 follow-up: the courier still holds this order's cash and no deposit lists it yet. */
export class RefundAwaitingCourierDepositError extends DomainError {
  readonly code = 'REFUND_AWAITING_COURIER_DEPOSIT';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super(
      'Uang tunai pesanan ini masih dipegang kurir dan belum disetor. Setujui setelah kurir menyetor, atau minta super admin.',
    );
  }
}

/** COD cash handed over is less than the amount due — cannot settle short. */
export class CashShortError extends DomainError {
  readonly code = 'PAYMENT_CASH_SHORT';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(due: number, received: number) {
    super(`Cash received (${received}) is less than the amount due (${due}).`);
  }
}

/** Client-supplied amount does not match the authoritative order total (SEC-1). */
/**
 * PAY-4: the amount does not match the order — and the answer does not say what would.
 *
 * It used to read `Payment amount (50000) does not match the order total (135000)`, which
 * an unauthenticated-in-practice caller (any signed-in customer, any order id) could use to
 * read the value of orders that were not theirs. The ownership check above closes the walk;
 * this closes what the walk was worth.
 */
export class PaymentAmountMismatchError extends DomainError {
  readonly code = 'PAYMENT_AMOUNT_MISMATCH';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Jumlah pembayaran tidak cocok dengan pesanan ini.');
  }
}

/** The `payments.cash_on_delivery` feature flag is OFF: COD is not being taken. */
export class CodDisabledError extends DomainError {
  readonly code = 'PAYMENT_COD_DISABLED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Bayar di tempat (COD) sedang tidak tersedia. Pilih metode pembayaran lain.');
  }
}

/** PAY-4: the order belongs to somebody else. Same answer as an order that does not exist. */
export class PaymentOrderNotYoursError extends DomainError {
  readonly code = 'PAYMENT_ORDER_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Pesanan tidak ditemukan.');
  }
}

/**
 * A customer tried to open a CASH payment on a self-pickup order. Cash for a pickup is taken
 * across the depot counter by staff (`POST /payments/staff`); a pending cash payment opened
 * from the app would only sit on the order and, since an order carries one active payment,
 * lock the counter's own payment out.
 */
export class PickupCashAtCounterError extends DomainError {
  readonly code = 'PAYMENT_PICKUP_CASH_AT_COUNTER';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Tunai untuk ambil sendiri dibayar di kasir depot.');
  }
}

/** Webhook signature did not verify. */
export class InvalidWebhookSignatureError extends DomainError {
  readonly code = 'PAYMENT_INVALID_SIGNATURE';
  readonly status = HTTP_STATUS.UNAUTHORIZED;
  constructor() {
    super('Invalid webhook signature.');
  }
}

/** HD-4: a receipt sent from the tracking link of a WhatsApp order whose payment is already confirmed. */
export class TrackedOrderPaidError extends DomainError {
  readonly code = 'TRACKED_ORDER_PAID';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Pembayaran pesanan ini sudah dikonfirmasi depot.');
  }
}

/** HD-4: a receipt sent from the tracking link of an order that no longer waits for its money (accepted, on its way, done). */
export class TrackedOrderNotPayableError extends DomainError {
  readonly code = 'TRACKED_ORDER_NOT_PAYABLE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Pesanan ini tidak lagi menunggu pembayaran.');
  }
}

/** HD-4: a cancelled order whose money was already refunded; a new receipt goes to CS, not to a second refund. */
export class TrackedOrderRefundedError extends DomainError {
  readonly code = 'TRACKED_ORDER_REFUNDED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super(
      'Dana pesanan ini sudah dikembalikan. Kalau ada pembayaran lain, balas chat WhatsApp Hydromart dan ketik 4 untuk CS.',
    );
  }
}

/** HD-4: the payment was settled (paid, failed, expired) while the receipt was uploading. */
export class TrackedPaymentChangedError extends DomainError {
  readonly code = 'TRACKED_PAYMENT_CHANGED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Status pembayaran baru saja berubah. Muat ulang halaman ini.');
  }
}
