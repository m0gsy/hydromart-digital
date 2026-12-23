import type { WaPaymentMethod } from './order.repository';

/**
 * WhatsApp ordering: payment-service `payments/internal/for-wa-order` makes sure a WhatsApp order has its
 * active payment (PENDING CASH for the courier, PENDING QRIS for the proof) and answers it. THROWS when
 * payment-service cannot answer; the caller decides whether that blocks (accept gate) or not (place).
 */
export interface WaPaymentPort {
  ensure(orderId: string, method: WaPaymentMethod): Promise<{ method: string; status: string }>;
}

/** WhatsApp ordering: the consent records. Every method THROWS when its service cannot answer. */
export interface WaConsentPort {
  /** crm: the sentence an order summary shows, and whether this number said STOP to number 1. */
  preview(phone: string): Promise<{ text: string; stopped: boolean }>;
  /** crm: the number 1 UTILITY grant for this order (idempotent per order), unless the number said STOP. */
  recordUtility(input: { customerId: string; phone: string; orderId: string }): Promise<'RECORDED' | 'STOPPED'>;
  /** auth: the Terms/Privacy the buyer accepted by tapping pay (only what is still pending). */
  recordTerms(customerId: string): Promise<void>;
}
